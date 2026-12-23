"""Read-only checks through the exact SSH/loopback origin. No proxy or redirects."""
import http.client
import json
import re
import sys
from html.parser import HTMLParser


class Entry(HTMLParser):
    script = None

    def handle_starttag(self, tag, attrs):
        source = dict(attrs).get("src", "")
        if tag == "script" and re.fullmatch(r"/assets/[\w./-]+\.js", source) and ".." not in source:
            self.script = source


def get(path, status, media, *, private=False, no_transform=False, head=False):
    client = http.client.HTTPConnection("127.0.0.1", 17127, timeout=10)
    try:
        client.request("HEAD" if head else "GET", path)
        response = client.getresponse()
        if response.status != status or media not in response.getheader("Content-Type", "").lower():
            sys.exit(f"Entry check failed for {path} (HTTP {response.status})")
        if private or no_transform:
            directives = {part.strip() for part in response.getheader("Cache-Control", "").lower().split(",")}
            if (not {"private", "no-store"}.issubset(directives) or "public" in directives or
                    (no_transform and "no-transform" not in directives) or
                    response.getheader("X-Content-Type-Options", "").lower() != "nosniff"):
                sys.exit("Missing private response protection")
        if head:
            if int(response.getheader("Content-Length", "0")) <= 0:
                sys.exit(f"Missing static file length for {path}")
            return
        data = response.read()
        if not data:
            sys.exit(f"Empty response for {path}")
        return data
    finally:
        client.close()


def check_operations(paths, base, operations):
    for suffix, method in operations:
        path = base + suffix
        if not isinstance(paths.get(path, {}).get(method), dict):
            sys.exit(f"OpenAPI missing {method.upper()} {path}")


def check_industry(paths):
    base = "/api/companies/{companyId}/industry"
    operations = (("", "get"), ("/quotes/{quoteId}", "get"), ("/commands", "post"))
    check_operations(paths, base, operations)
    for suffix, method in operations:
        operation = paths[base + suffix][method]
        headers = {p["name"].lower() for p in operation["parameters"]
                   if p.get("in") == "header" and p.get("required") is True}
        required = {"x-coordination-user-id"}
        if suffix:
            required.add("x-coordination-revision")
        responses = {"200", "401", "404", "412"}
        if method == "post":
            required.add("idempotency-key")
            responses.update({"409", "422"})
            body = operation["requestBody"]
            if body.get("required") is not True or not body["content"]["application/json"].get("schema"):
                sys.exit("OpenAPI missing required industry command body")
        if not required.issubset(headers) or not responses.issubset(operation["responses"]):
            sys.exit(f"Unexpected industry contract for {method.upper()} {base + suffix}")

    # No session, tenant lookup, command or request body. A missing route (404)
    # must not be mistaken for an authentication challenge from the real router.
    placeholder = "00000000-0000-4000-8000-000000000000"
    root = base.format(companyId=placeholder)
    for path in (root, root + "/quotes/" + placeholder):
        error = json.loads(get(path, 401, "application/json", private=True))
        if not isinstance(error, dict) or set(error) != {"error"} or not isinstance(error["error"], str):
            sys.exit("Unexpected anonymous industry response")


def check_execution(paths):
    base = "/api/companies/{companyId}/execution"
    operations = (("", "get"), ("/cards/{issueId}", "get"), ("/commands", "post"), ("/receipt", "post"))
    check_operations(paths, base, operations)
    declared = {(path[len(base):], method) for path, spec in paths.items()
                if path == base or path.startswith(base + "/")
                for method in spec if method in {"get", "post", "put", "patch", "delete", "head", "options", "trace"}}
    if declared != set(operations):
        sys.exit("Unexpected execution operation")

    for suffix, method in operations:
        op = paths[base + suffix][method]
        required = {"x-coordination-user-id"}
        responses = {"200", "401", "403", "404", "412"}
        if method == "post":
            required.update({"x-coordination-revision", "idempotency-key"})
            responses.update({"409", "422"})
            body = op["requestBody"]
            if (body.get("required") is not True or not body["content"]["application/json"].get("schema") or
                    body != paths[base + "/commands"]["post"]["requestBody"]):
                sys.exit("Execution command and receipt must require the same body")
        elif "requestBody" in op:
            sys.exit("Unexpected execution read body")
        headers = {p["name"].lower() for p in op["parameters"]
                   if p.get("in") == "header" and p.get("required") is True}
        if headers != required or not responses.issubset(op["responses"]):
            sys.exit(f"Unexpected execution contract for {method.upper()} {base + suffix}")

    # No command, receipt request, session, member identity or real object ID.
    placeholder = "00000000-0000-4000-8000-000000000000"
    root = base.format(companyId=placeholder)
    for path in (root, root + "/cards/" + placeholder):
        error = json.loads(get(path, 401, "application/json", private=True))
        if not isinstance(error, dict) or set(error) != {"error"} or not isinstance(error["error"], str):
            sys.exit("Unexpected anonymous execution response")


def check_device_contract(paths):
    # Validate the published schema only. No pairing, receipt or cap/1 POST.
    base = "/api/companies/{companyId}/devices"
    endpoint = "/api/device-commands/cap1"
    board = paths[base]["get"]
    command = paths[base + "/commands"]["post"]
    receipt = paths[base + "/receipt"]["post"]
    exchange = paths[endpoint]["post"]
    declared = {(path, method) for path, spec in paths.items()
                if any(path == root or path.startswith(root + "/") for root in (base, "/api/device-commands"))
                for method in spec if method in {"get", "post", "put", "patch", "delete", "head", "options", "trace"}}
    if declared != {(base, "get"), (base + "/commands", "post"), (base + "/receipt", "post"), (endpoint, "post")}:
        sys.exit("Unexpected device operation")
    for op in (board, command, receipt, exchange):
        codes = {"200", "401", "403", "404", "412"}
        auth = {"actor": "board", "sessionBound": True}
        security = [{"BoardSessionAuth": []}]
        params = {("path", "companyid"), ("header", "x-coordination-user-id"), ("header", "x-coordination-revision")}
        if op is not board:
            codes.update({"409", "422"})
            params.add(("header", "idempotency-key"))
            if op["requestBody"].get("required") is not True or set(op["requestBody"]["content"]) != {"application/json"}:
                sys.exit("Unexpected device request body")
        if op is exchange:
            # The signature is in the JSON envelope, never a login or bearer.
            auth = {"actor": "device", "bindingBound": True, "signature": "cap/1"}
            security, params = [], set()
            codes.update({"400", "413", "415", "429", "503"})
        actual = op.get("parameters", [])
        if (len(actual) != len(params) or {(p["in"], p["name"].lower()) for p in actual if p.get("required") is True} != params
                or op.get("security") != security or op.get("x-paperclip-authorization") != auth
                or not codes.issubset(op["responses"])):
            sys.exit("Unexpected device identity, headers or responses")

    def body(message):
        return message["content"]["application/json"]["schema"]

    def closed(schema, fields):
        if (schema.get("additionalProperties") is not False or set(schema["properties"]) != fields
                or set(schema["required"]) != fields):
            sys.exit("Unexpected device fields")
        return schema["properties"]

    def variants(schema, key, names):
        options = schema["oneOf"]
        result = {tuple(option["properties"][key]["enum"]): option for option in options}
        if len(result) != len(options) or set(result) != names:
            sys.exit("Unexpected device actions or statuses")
        return result

    def signed(schema, kind, fields):
        common = {"kind", "protocol", "capability", "scope", "issuedAt", "signature"}
        if kind != "register":
            common.update({"companyId", "bindingId", "generation", "deviceFingerprint"})
        props = closed(schema, common | fields)
        if (props["protocol"].get("enum") != ["cap/1"] or props["capability"].get("enum") != ["inspect_csv@1"]
                or props["kind"].get("enum") != [kind] or props["scope"].get("pattern") != "^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$"
                or any(props[key].get("pattern") != "^[A-Za-z0-9_-]{85}[AQgw]$"
                       for key in {"signature", "devicePublicKey", "serverPublicKey"} & props.keys())):
            sys.exit("Unexpected signed device capability")
        return props

    if ("requestBody" in board or command["requestBody"] != receipt["requestBody"]
            or command["responses"]["200"] != receipt["responses"]["200"]):
        sys.exit("Device command and receipt must share the same contract")
    view = body(board["responses"]["200"])
    fields = closed(view, {"companyId", "userId", "viewerRevision", "accessExpiresAt", "enabled", "canManage", "bindings", "jobs"})
    closed(fields["bindings"]["items"], {"id", "generation", "deviceFingerprint", "status", "expiresAt", "mine", "issueId", "cardVersion"})
    job = closed(fields["jobs"]["items"], {"id", "version", "issueId", "cardVersion", "bindingId", "status",
                                         "createdAt", "leaseExpiresAt", "result"})
    write = closed(body(command["responses"]["200"]), {"board", "receipt", "pairing"})
    if fields["enabled"].get("type") != "boolean" or write["board"] != view:
        sys.exit("Unexpected device status projection")
    closed(write["receipt"], {"id", "replayed"})
    signed(write["pairing"], "pair", {"registrationHash", "serverPublicKey", "origin", "expiresAt"})
    card, binding = {"issueId", "expectedVersion"}, {"bindingId", "generation"}
    actions = {("pair",): card | {"registration"}, ("revoke",): binding, ("start",): card | binding,
               ("cancel", "retry"): card | {"jobId", "jobVersion"}}
    for kinds, option in variants(body(command["requestBody"]), "action", set(actions)).items():
        props = closed(option, actions[kinds] | {"action"})
        if "registration" in props:
            signed(props["registration"], "register", {"devicePublicKey", "pairingCode"})

    requests = variants(body(exchange["requestBody"]), "action", {("confirm", "poll"), ("check",), ("complete",)})
    responses = variants(body(exchange["responses"]["200"]), "status", {("confirmed", "idle", "stopped"), ("leased", "accepted")})
    for kinds, option in requests.items():
        props = signed(option, "request", {"requestId", "action", "lease", "result"})
        if "confirm" not in kinds:
            closed(props["lease"], {"jobId", "issueId", "cardVersion", "fencingToken", "nonce", "expiresAt"})
    for kinds, option in responses.items():
        props = signed(option, "response", {"requestId", "requestHash", "status", "lease"})
        if "leased" in kinds and props["lease"] != requests[("complete",)]["properties"]["lease"]:
            sys.exit("Mismatched device lease")
    result = requests[("complete",)]["properties"]["result"]
    if job["result"]["oneOf"] != result["oneOf"]:
        sys.exit("Unexpected device job result")
    outcomes = variants(result, "status", {("succeeded",), ("failed", "declined")})
    closed(outcomes[("failed", "declined")], {"status"})
    summary = closed(outcomes[("succeeded",)], {"status", "bytes", "sha256", "rows", "columns"})
    if (summary["sha256"].get("pattern") != "^[a-f0-9]{64}$" or
            any(summary[k].get("maximum") != limit for k, limit in (("bytes", 10485760), ("rows", 100000), ("columns", 4096)))):
        sys.exit("Unexpected CSV bounds")


def check_handoff_contract(paths):
    # Inspect the declared operations only. Never send a package, command or receipt lookup.
    base = "/api/companies/{companyId}/assistant-handoffs"
    expected = {base: {"get"}, base + "/commands": {"post"}, base + "/receipt": {"post"}}
    if {path: set(spec) for path, spec in paths.items() if "assistant-handoffs" in path.split("/")} != expected:
        sys.exit("Unexpected assistant handoff operation")
    board = paths[base]["get"]
    command = paths[base + "/commands"]["post"]
    receipt = paths[base + "/receipt"]["post"]
    if ("requestBody" in board or command["parameters"] != receipt["parameters"] or
            command["requestBody"] != receipt["requestBody"] or
            command["responses"] != receipt["responses"] or command["requestBody"].get("required") is not True):
        sys.exit("Unexpected assistant handoff receipt contract")
    revision = {"type": "string", "pattern": "^[a-f0-9]{64}$"}
    for op in (board, command, receipt):
        params = {("path", "companyid"): {"type": "string", "format": "uuid"},
                  ("header", "x-coordination-user-id"): {"type": "string", "minLength": 1},
                  ("header", "x-coordination-revision"): revision}
        codes = {"200", "401", "403", "404", "412", "503"}
        if op is not board:
            params["header", "idempotency-key"] = {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,128}$"}
            codes.update({"400", "409", "413", "415", "422"})
        actual = op["parameters"]
        if (len(actual) != len(params)
                or {(p["in"], p["name"].lower()): p["schema"] for p in actual if p.get("required") is True} != params
                or op.get("security") != [{"BoardSessionAuth": []}]
                or op.get("x-paperclip-authorization") != {"actor": "board", "sessionBound": True}
                or set(op["responses"]) != codes):
            sys.exit("Unexpected assistant handoff identity, headers or responses")
        for code in codes - {"200"}:
            error = op["responses"][code]
            if "content" not in error and code in {"413", "415", "503"}:
                continue
            if error["content"] != {"application/json": {"schema": {"$ref": "#/components/schemas/Error"}}}:
                sys.exit("Unexpected assistant handoff error schema")

    def body(message):
        if set(message["content"]) != {"application/json"}:
            sys.exit("Assistant handoffs require JSON only")
        return message["content"]["application/json"]["schema"]

    def closed(schema, fields, optional=frozenset()):
        if (schema.get("type") != "object" or schema.get("additionalProperties") is not False
                or set(schema["properties"]) != fields | optional or set(schema["required"]) != fields):
            sys.exit("Unexpected assistant handoff fields")
        return schema["properties"]

    card, target = {"issueId", "expectedVersion"}, {"handoffId", "handoffVersion"}
    decision = card | target | {"artifactDigest"}
    actions = {"issue": card | {"selection", "ttlMinutes"}, "import": card | target | {"raw"},
               "confirm": decision, "reject": decision, "revoke": target}
    variants = body(command["requestBody"])["oneOf"]
    if len(variants) != len(actions):
        sys.exit("Unexpected assistant handoff action count")
    for variant in variants:
        action, = variant["properties"]["action"]["enum"]
        fields = closed(variant, actions.pop(action) | {"action"})
        if action == "issue":
            selection = closed(fields["selection"], {"template", "checks"})
            if (selection["template"]["enum"] != ["csv_import", "purchase_arrival"] or
                    fields["ttlMinutes"] != {"type": "integer", "minimum": 1, "maximum": 60}):
                sys.exit("Unexpected assistant handoff scope or deadline")
        if action == "import" and fields["raw"] != {"type": "string", "minLength": 1, "maxLength": 32768}:
            sys.exit("Expected a bounded raw assistant return")
        if action in {"confirm", "reject"} and fields["artifactDigest"] != revision:
            sys.exit("Assistant decision must bind the candidate digest")

    view = body(board["responses"]["200"])
    fields = closed(view, {"companyId", "userId", "viewerRevision", "accessExpiresAt", "enabled", "canManage", "handoffs"})
    private = {"issueId", "cardVersion", "selection", "delegationId", "packageDigest", "artifact", "artifactDigest"}
    item = closed(fields["handoffs"]["items"], private | {"id", "version", "mine", "status", "expiresAt"})
    if (fields["viewerRevision"] != revision or fields["accessExpiresAt"].get("nullable") is not True
            or any(fields[key]["type"] != "boolean" for key in ("enabled", "canManage"))
            or item["mine"]["type"] != "boolean" or any(item[name].get("nullable") is not True for name in private)
            or set(item["status"]["enum"]) != {"pending", "imported", "confirmed", "rejected", "revoked", "expired", "invalid"}):
        sys.exit("Unexpected assistant handoff status projection")
    write = closed(body(command["responses"]["200"]), {"board", "receipt", "package"})
    proof = closed(write["receipt"], {"id", "replayed"})
    binding = {"version", "delegationId", "packageDigest", "fileName"}
    artifact = closed(item["artifact"], binding | {"content", "toolName", "toolVersion", "evidence"}, {"diff"})
    pack = closed(write["package"], binding | {"template", "checks", "expiresAt", "directory", "task", "requirements",
                                             "acceptance", "prohibited", "returnFormat"})
    if (proof["id"].get("format") != "uuid" or proof["replayed"]["type"] != "boolean" or
            write["board"] != view or write["package"].get("nullable") is not True or
            any(pack[key] != artifact[key] for key in binding) or pack["version"]["enum"] != [1] or
            pack["directory"]["enum"] != ["output"] or pack["fileName"]["enum"] != ["candidate.txt"] or
            pack["template"]["enum"] != ["csv_import", "purchase_arrival"] or
            any(artifact[key]["type"] != "string" for key in ("content", "diff", "toolName", "toolVersion")) or
            artifact["evidence"]["items"]["type"] != "string"):
        sys.exit("Unexpected assistant package or candidate")


def check_knowledge_contract(paths):
    # Never POST a preview, a rule or a receipt lookup, even on an empty instance.
    base = "/api/companies/{companyId}/knowledge"
    quote = base + "/quotes/{quoteId}"
    expected = {base + suffix: {"post"} for suffix in ("/preview", "/commands", "/receipt")}
    expected[quote] = {"get"}
    if {path: set(spec) for path, spec in paths.items() if "knowledge" in path.split("/")} != expected:
        sys.exit("Unexpected knowledge operation")
    board = paths[quote]["get"]
    preview = paths[base + "/preview"]["post"]
    command = paths[base + "/commands"]["post"]
    receipt = paths[base + "/receipt"]["post"]
    if ("requestBody" in board or command["requestBody"] != receipt["requestBody"]
            or command["responses"] != receipt["responses"]):
        sys.exit("Unexpected knowledge receipt contract")
    uuid = {"type": "string", "format": "uuid"}
    revision = {"type": "string", "pattern": "^[a-f0-9]{64}$"}
    for op in (board, preview, command, receipt):
        params = {("path", "companyid"): uuid, ("header", "x-coordination-user-id"): {"type": "string", "minLength": 1}}
        codes = {"200", "401", "403", "404", "409", "412", "503"}
        if op is board:
            params["path", "quoteid"] = uuid
        else:
            params["header", "x-coordination-revision"] = revision
            codes.update({"400", "413", "415", "422"})
            if op["requestBody"].get("required") is not True:
                sys.exit("Missing knowledge request body")
            if op is not preview:
                params["header", "idempotency-key"] = {"type": "string", "pattern": "^[A-Za-z0-9._:-]{1,128}$"}
        actual = op["parameters"]
        if (len(actual) != len(params)
                or {(p["in"], p["name"].lower()): p["schema"] for p in actual if p.get("required") is True} != params
                or op.get("security") != [{"BoardSessionAuth": []}]
                or op.get("x-paperclip-authorization") != {"actor": "board", "sessionBound": True}
                or set(op["responses"]) != codes):
            sys.exit("Unexpected knowledge identity, headers or responses")
        for code in codes - {"200"}:
            error = op["responses"][code]
            if "content" not in error and code in {"413", "415", "503"}:
                continue
            if error["content"] != {"application/json": {"schema": {"$ref": "#/components/schemas/Error"}}}:
                sys.exit("Unexpected knowledge error schema")

    def body(message):
        if set(message["content"]) != {"application/json"}:
            sys.exit("Knowledge operations require JSON only")
        return message["content"]["application/json"]["schema"]

    def closed(schema, fields):
        if (schema.get("additionalProperties") is not False or set(schema["properties"]) != fields
                or set(schema["required"]) != fields):
            sys.exit("Unexpected knowledge fields")
        return schema["properties"]

    def variants(op, key, shapes):
        options = body(op["requestBody"])["oneOf"]
        result = {}
        for option in options:
            value, = option["properties"][key]["enum"]
            result[value] = closed(option, shapes.pop(value) | {key})
        if shapes:
            sys.exit("Missing knowledge operation variant")
        return result

    line = {"quoteId", "lineId", "lineVersion"}
    clocks = {"effectiveAt", "knownAt"}
    variants(preview, "mode", {"current": line, "historical": line | clocks})
    terms = {"customerScope", "minQuantity", "maxQuantity", "outcome", "effectiveFrom", "effectiveUntil",
             "supersedesVersionId"}
    verified = {"evidenceVerified", "boundaryVerified"}
    pending = {"quoteId", "candidateId", "expectedVersion"}
    actions = variants(command, "action", {
        "propose": line | terms | verified, "approve": pending | verified, "reject": pending, "withdraw": pending,
        "revoke": {"quoteId", "versionId", "expectedVersion"}, "confirm": line | {"previewedAt", "previewDigest"},
    })
    proposal = actions["propose"]
    digest = {"type": "string", "pattern": "^[0-9a-f]{64}$"}
    positive = {"type": "integer", "minimum": 1, "maximum": 2147483647}
    if (set(proposal["customerScope"]["enum"]) != {"source", "all"} or set(proposal["outcome"]["enum"]) != {"allow", "hold"}
            or any(proposal[k] != positive for k in ("minQuantity", "maxQuantity", "lineVersion"))
            or any(actions[a][k] != {"type": "boolean", "enum": [True]} for k in verified for a in ("propose", "approve"))
            or any(actions[a]["expectedVersion"]["enum"] != [1] for a in ("approve", "reject", "withdraw"))
            or actions["revoke"]["expectedVersion"]["enum"] != [2]
            or actions["confirm"]["previewDigest"] != digest):
        sys.exit("Unexpected knowledge rule or confirmation scope")

    proof = closed(body(receipt["responses"]["200"]), {"id", "targetId", "version", "replayed"})
    viewer = {"companyId", "viewerRevision", "accessExpiresAt"}
    fields = closed(body(board["responses"]["200"]), viewer | {
        "issueId", "quoteId", "quoteVersion", "canManage", "lines", "candidates", "versions", "decisions",
        "moreCandidates", "moreVersions", "moreDecisions",
    })
    source = {"quoteId": uuid, "lineId": uuid, "lineVersion": positive,
              "evidenceVersionDigest": digest, "evidenceDigest": digest}
    signed = closed(fields["lines"]["items"], set(source) | {"lineNo", "quantity"})
    rule = {"id", "source"} | terms
    candidate = closed(fields["candidates"]["items"], rule | {
        "status", "version", "createdAt", "decidedAt", "mine", "canReview", "canWithdraw"})
    version = closed(fields["versions"]["items"], rule | {"knownFrom", "knownUntil", "canRevoke"})
    decision = closed(fields["decisions"]["items"], clocks | {"id", "source", "versionIds", "reassessment", "impact"})
    resolution = clocks | {"status", "versionIds", "conflict"}
    result = closed(body(preview["responses"]["200"]), viewer | resolution | {"mode", "source", "previewedAt", "previewDigest"})
    replay = closed(decision["reassessment"], resolution)
    conflict = closed(result["conflict"], {"minQuantity", "maxQuantity", "versions"})
    if (proof["id"] != uuid or proof["targetId"] != uuid or proof["replayed"]["type"] != "boolean"
            or fields["viewerRevision"] != revision or result["previewDigest"] != dict(digest, nullable=True)
            or signed != dict(source, lineNo=positive, quantity=positive)
            or any(closed(item["source"], set(source)) != source for item in (candidate, version, decision, result))
            or replay != {key: result[key] for key in resolution} or conflict["versions"]["items"] != fields["versions"]["items"]
            or set(result["status"]["enum"]) != {"allow", "hold", "conflict", "none", "manual"}
            or set(decision["impact"]["enum"]) != {"unchanged", "changed", "manual"}):
        sys.exit("Unexpected knowledge evidence, resolution or history projection")


def check_continuity_contract(paths):
    # Inspect declarations only. Never submit a selection or request user files.
    base = "/api/companies/{companyId}/continuity"
    expected = {base: {"get"}, base + "/catalog": {"post"}, base + "/snapshot": {"post"}}
    if {path: set(spec) for path, spec in paths.items() if "continuity" in path.split("/")} != expected:
        sys.exit("Unexpected continuity operation")
    board = paths[base]["get"]
    catalog = paths[base + "/catalog"]["post"]
    snapshot = paths[base + "/snapshot"]["post"]
    revision = {"type": "string", "pattern": "^[a-f0-9]{64}$"}
    identity = {("path", "companyid"): {"type": "string", "format": "uuid"},
                ("header", "x-coordination-user-id"): {"type": "string", "minLength": 1},
                ("header", "x-coordination-revision"): revision}
    protection = {"Cache-Control": {"schema": {"type": "string", "enum": ["private, no-store, no-transform"]}},
                  "X-Content-Type-Options": {"schema": {"type": "string", "enum": ["nosniff"]}}}

    def body(message):
        if set(message["content"]) != {"application/json"}:
            sys.exit("Continuity requires JSON only")
        return message["content"]["application/json"]["schema"]

    def closed(schema, fields, optional=frozenset()):
        if (schema.get("additionalProperties") is not False or set(schema["properties"]) != fields | optional
                or set(schema["required"]) != fields or schema.get("type") != "object"):
            sys.exit("Unexpected continuity fields")
        return schema["properties"]

    for op in (board, catalog, snapshot):
        params = op["parameters"]
        codes = {"200", "401", "403", "404", "409", "412", "429", "503"}
        if op is not board:
            codes.update({"400", "413", "415", "422"})
            if op["requestBody"].get("required") is not True:
                sys.exit("Missing continuity request body")
            limit = closed(body(op["responses"]["413"]), {"error"}, {"code"})
            if limit["code"]["enum"] != ["CONTINUITY_VOLUME_LIMIT"]:
                sys.exit("Missing continuity volume limit")
        if ("requestBody" in board or len(params) != len(identity)
                or {(p["in"], p["name"].lower()): p["schema"] for p in params if p.get("required") is True} != identity
                or op.get("security") != [{"BoardSessionAuth": []}]
                or op.get("x-paperclip-authorization") != {"actor": "board", "sessionBound": True}
                or set(op["responses"]) != codes
                or any(response.get("headers") != protection for response in op["responses"].values())
                or any(body(op["responses"][code]) != {"$ref": "#/components/schemas/Error"}
                       for code in codes - {"200", "413"})):
            sys.exit("Unexpected continuity authentication, caching or responses")

    viewer = {"companyId", "userId", "viewerRevision", "accessExpiresAt"}
    access = closed(body(board["responses"]["200"]), viewer | {"asOf", "policy", "canExport", "ledger"})
    units = {"entryCount", "issuedUnits", "availableUnits", "heldUnits", "spentUnits", "expiredUnits", "pendingCount"}
    ledger = closed(access["ledger"], units | {"opened"})
    if (access["ledger"].get("nullable") is not True or access["canExport"]["type"] != "boolean"
            or any(ledger[key]["type"] != "string" for key in units)):
        sys.exit("Unexpected continuity ledger projection")
    policy = {"effectiveAt", "readOnlyUntil", "retainUntil", "backupRotateAt", "pointsPolicy"}
    states = {}
    for branch in access["policy"]["oneOf"]:
        fields = closed(branch, {"state"} | policy)
        state, = fields["state"]["enum"]
        states[state] = fields
    if (set(states) != {"active", "read_only"} or len(access["policy"]["oneOf"]) != 2
            or any(states["active"][key].get("enum") != [None] for key in policy)
            or states["read_only"]["pointsPolicy"]["enum"] != ["manual_review"]
            or any(states["read_only"][key].get("format") != "date-time" for key in policy - {"pointsPolicy"})):
        sys.exit("Unexpected continuity deadlines or points policy")

    page = closed(body(catalog["requestBody"]), {"kind"}, {"cursor"})
    choices = closed(body(catalog["responses"]["200"]), viewer | {"kind", "items", "nextCursor"})
    item = closed(choices["items"]["items"], {"id", "label", "version"})
    selection = closed(body(snapshot["requestBody"]), {"kind", "items"})
    selected = closed(selection["items"]["items"], {"id", "version"})
    result = closed(body(snapshot["responses"]["200"]), {"manifest", "manifestSha256", "files"})
    manifest = closed(result["manifest"], viewer | {"kind", "items", "createdAt", "expiresAt",
                                                    "fileCount", "totalBytes", "files"})
    entry = closed(manifest["files"]["items"], {"path", "bytes", "sha256"})
    text_entry, binary_entry = result["files"]["additionalProperties"]["anyOf"]
    binary = closed(binary_entry, {"encoding", "data"}, {"contentType"})
    maximum = 16 * 1024 * 1024
    if (access["companyId"].get("format") != "uuid" or access["viewerRevision"] != revision
            or access["accessExpiresAt"].get("format") != "date-time"
            or any(doc[key] != access[key] for doc in (choices, manifest) for key in viewer)
            or any(set(doc["kind"]["enum"]) != {"issue", "skill", "ledger"} for doc in (page, choices, selection, manifest))
            or page["cursor"]["maxLength"] != 1024 or choices["nextCursor"] != dict(page["cursor"], nullable=True)
            or choices["items"]["maxItems"] != 20 or selected != {"id": access["companyId"], "version": revision}
            or any(item[key] != value for key, value in selected.items())
            or selection["items"]["minItems"] != 1 or selection["items"]["maxItems"] != 5
            or manifest["items"] != selection["items"] or result["manifestSha256"] != revision
            or any(manifest[key]["format"] != "date-time" for key in ("createdAt", "expiresAt"))
            or manifest["fileCount"] != {"type": "integer", "minimum": 1, "maximum": 100}
            or manifest["files"]["minItems"] != 1 or manifest["files"]["maxItems"] != 100
            or not entry["path"].get("pattern") or entry["sha256"] != revision
            or entry["bytes"] != manifest["totalBytes"] or entry["bytes"]["maximum"] != maximum
            or text_entry != {"type": "string", "maxLength": maximum} or binary["encoding"]["enum"] != ["base64"]
            or binary["data"]["maxLength"] != 4 * ((maximum + 2) // 3)
            or binary["contentType"]["enum"] != ["application/octet-stream"]):
        sys.exit("Unexpected continuity viewer, selection, file or manifest contract")


def check_slack_contract(document):
    # Inspect the declared POSTs only. Never submit a command, signature,
    # installation identifier, session or callback during a release check.
    paths = document["paths"]
    base = "/api/companies/{companyId}/coordination/channels/slack"
    lookup = base + "/receipt"
    callback = "/api/chat-webhooks/bproject-command/slack"
    operations = {(base, "get"), (base + "/commands", "post"), (lookup, "post"), (callback, "post")}
    declared = {(path, method) for path, spec in paths.items()
                if any(path == root or path.startswith(root + "/") for root in (base, callback))
                for method in spec if method in {"get", "post", "put", "patch", "delete", "head", "options", "trace"}}
    if declared != operations:
        sys.exit("Unexpected Slack command surface")

    schemes = document["components"]["securitySchemes"]
    session = schemes["BoardSessionAuth"]
    signature = schemes["SlackCommandSignature"]
    if (session["type"] != "apiKey" or session["in"] != "cookie" or not session.get("name") or
            signature["type"] != "apiKey" or signature["in"] != "header" or
            signature["name"].lower() != "x-slack-signature"):
        sys.exit("Unexpected Slack authentication schemes")

    error = document["components"]["schemas"]["Error"]
    if (error.get("type") != "object" or error.get("required") != ["error"] or
            error.get("properties") != {"error": {"type": "string"}}):
        sys.exit("Unexpected Slack management error schema")

    error_content = {"application/json": {"schema": {"$ref": "#/components/schemas/Error"}}}
    board = paths[base]["get"]["responses"]["200"]["content"]["application/json"]["schema"]
    command_op = paths[base + "/commands"]["post"]
    for path, method in operations:
        op = paths[path][method]
        scheme = "BoardSessionAuth"
        authorization = {"actor": "board", "sessionBound": True}
        required = {"x-coordination-user-id", "x-coordination-revision"}
        responses = {"200", "401", "403", "404", "412"}
        if path == callback:
            scheme = "SlackCommandSignature"
            authorization = {"actor": "slack", "installationBound": True}
            required = {"x-slack-request-timestamp"}
            responses = {"200", "400", "401", "403", "404", "413", "415", "429", "503"}
        elif method == "post":
            required.add("idempotency-key")
            responses.update({"409", "422"})
        headers = [p for p in op["parameters"] if p.get("in") == "header"]
        names = {p["name"].lower() for p in headers if p.get("required") is True}
        if (len(headers) != len(required) or names != required or
                op.get("security") != [{scheme: []}] or op.get("x-paperclip-authorization") != authorization or
                set(op["responses"]) != responses):
            sys.exit(f"Unexpected Slack contract for {method.upper()} {path}")
        for status in responses - {"200"}:
            response = op["responses"][status]
            if (not isinstance(response, dict) or
                    (path == callback and "content" in response) or
                    (path != callback and response.get("content") != error_content)):
                sys.exit(f"Unexpected Slack error response for {status} {path}")
        result = op["responses"]["200"]["content"]["application/json"]["schema"]
        if result.get("additionalProperties") is not False:
            sys.exit("Slack response must use a closed schema")
        if method == "get":
            if "requestBody" in op or "nonce" in result["properties"]:
                sys.exit("Unexpected Slack board or binding code exposure")
            expiry = result["properties"]["installationExpiresAt"]
            if (expiry.get("type") != "string" or expiry.get("format") != "date-time" or
                    expiry.get("nullable") is not True):
                sys.exit("Unexpected Slack installation expiry")
            continue
        if path == lookup:
            if any(op[key] != command_op[key] for key in ("parameters", "requestBody", "responses")):
                sys.exit("Slack command and receipt contracts must match")
            fields = result["properties"]
            receipt = fields["receipt"]
            if (set(result["required"]) != {"board", "receipt", "nonce"} or set(fields) != set(result["required"]) or
                    fields["board"] != board or fields["nonce"].get("nullable") is not True or
                    receipt.get("additionalProperties") is not False or set(receipt["required"]) != {"id", "replayed"} or
                    set(receipt["properties"]) != {"id", "replayed"} or
                    receipt["properties"]["replayed"] != {"type": "boolean"}):
                sys.exit("Unexpected Slack receipt schema")
            # The shared result schema permits first issuance. Only the lookup
            # description declares the replay-only values. Never probe by POST.
            description = op.get("description", "")
            if (not re.search(r"\breceipt\.replayed=true\b", description) or
                    not re.search(r"\bnonce=null\b", description)):
                sys.exit("Unexpected Slack receipt replay contract")
            continue
        body = op["requestBody"]
        media = "application/x-www-form-urlencoded" if path == callback else "application/json"
        if body.get("required") is not True or set(body["content"]) != {media}:
            sys.exit("Unexpected Slack request body")
        schema = body["content"][media]["schema"]
        if path == callback:
            fields = {"api_app_id", "team_id", "channel_id", "user_id", "trigger_id", "command", "text"}
            if (set(schema["required"]) != fields or set(schema["properties"]) != fields | {"enterprise_id"} or
                    schema["properties"]["command"].get("enum") != ["/bproject"] or
                    set(result["properties"]) != set(result["required"]) or
                    set(result["properties"]) != {"response_type", "text"} or
                    len(result["properties"]["text"].get("enum", [])) != 1 or
                    result["properties"]["response_type"].get("enum") != ["ephemeral"]):
                sys.exit("Unexpected Slack form or response scope")
        else:
            # Only the operator can select the installation and signing key.
            actions = {
                "grantGroup": {"installationRevision", "direction", "messageType", "hourlyLimit",
                               "channelId", "expiresAt"},
                "grantMember": {"installationRevision", "groupId", "expectedVersion", "userId",
                                "slackUserId", "expiresAt"},
                "issueNonce": {"installationRevision", "bindingId", "expectedVersion"},
                "revokeMember": {"bindingId", "expectedVersion"},
                "revokeGroup": {"groupId", "expectedVersion"},
            }
            for command in schema["oneOf"]:
                action, = command["properties"]["action"]["enum"]
                expected = actions.pop(action) | {"action"}
                if (command.get("additionalProperties") is not False or set(command["required"]) != expected or
                        set(command["properties"]) != expected):
                    sys.exit("Unexpected Slack management fields")
                if action == "grantGroup":
                    policy = command["properties"]
                    if (policy["direction"].get("enum") != ["inbound_ephemeral"] or
                            policy["messageType"].get("enum") != ["slash_command"] or
                            policy["hourlyLimit"].get("minimum") != 1 or policy["hourlyLimit"].get("maximum") != 120):
                        sys.exit("Unexpected Slack direction, type or rate")
            if actions:
                sys.exit("Unexpected Slack management actions")


def check_health(health, expected_state=None):
    state = health.get("bootstrapStatus")
    expected = {"status": "ok", "deploymentMode": "authenticated", "deploymentExposure": "private"}
    if state not in ("ready", "bootstrap_pending") or (expected_state is not None and state != expected_state):
        sys.exit("Unexpected administrator state")
    if health.get("puqiWorkspace") is not True or health.get("bprojectCompanyControls") is not True:
        sys.exit("B-Project workspace or company controls unavailable")
    if health.get("signUpDisabled") is not False or health.get("bootstrapInviteActive") is not False:
        sys.exit("Expected registration enabled and bootstrap invitations disabled")
    if any(health.get(key) != value for key, value in expected.items()):
        sys.exit("Health, authentication or exposure not ready")
    if not {"instance.plugins", "instance.adapters"}.issubset(health.get("hiddenSettings", [])):
        sys.exit("Plugin or adapter management unexpectedly enabled")
    return state


try:
    state = check_health(json.loads(get("/api/health", 200, "application/json")),
                         sys.argv[1] if len(sys.argv) > 1 else None)
    get("/api/auth/get-session", 401, "application/json")
    get("/api/companies", 403, "application/json")
    document = json.loads(get("/api/openapi.json", 200, "application/json"))
    paths = document["paths"]
    check_operations(paths, "/api/companies/{companyId}/quotes", (
            ("", "get"), ("", "post"), ("/{quoteId}", "get"),
            ("/{quoteId}/commands", "post"), ("/{quoteId}/export", "get")))
    check_operations(paths, "/api/companies/{companyId}/coordination", (
            ("", "get"), ("/cards/{issueId}", "get"), ("/notes", "get"), ("/commands", "post")))
    check_industry(paths)
    check_execution(paths)
    check_handoff_contract(paths)
    error = json.loads(get("/api/companies/00000000-0000-4000-8000-000000000000/assistant-handoffs",
                           401, "application/json", private=True, no_transform=True))
    if not isinstance(error, dict) or set(error) != {"error"} or not isinstance(error["error"], str):
        sys.exit("Unexpected anonymous assistant handoff response")
    check_knowledge_contract(paths)
    placeholder = "00000000-0000-4000-8000-000000000000"
    error = json.loads(get(f"/api/companies/{placeholder}/knowledge/quotes/{placeholder}",
                           401, "application/json", private=True, no_transform=True))
    if not isinstance(error, dict) or set(error) != {"error"} or not isinstance(error["error"], str):
        sys.exit("Unexpected anonymous knowledge response")
    check_continuity_contract(paths)
    error = json.loads(get(f"/api/companies/{placeholder}/continuity",
                           401, "application/json", private=True, no_transform=True))
    if error != {"error": "请先登录"}:
        sys.exit("Unexpected anonymous continuity response")
    check_device_contract(paths)
    error = json.loads(get("/api/companies/00000000-0000-4000-8000-000000000000/devices",
                           401, "application/json", private=True))
    if not isinstance(error, dict) or set(error) != {"error"} or not isinstance(error["error"], str):
        sys.exit("Unexpected anonymous device management response")
    check_slack_contract(document)
    error = json.loads(get("/api/companies/00000000-0000-4000-8000-000000000000/coordination/channels/slack",
                           401, "application/json", private=True))
    if not isinstance(error, dict) or set(error) != {"error"} or not isinstance(error["error"], str):
        sys.exit("Unexpected anonymous Slack management response")
    # Validate the local SPA, independent of the product title.
    scripts = set()
    for path in ("/auth", "/"):
        page = Entry()
        page.feed(get(path, 200, "text/html").decode())
        if not page.script:
            sys.exit(f"No local UI entry script for {path}")
        if page.script not in scripts:
            get(page.script, 200, "javascript")
            scripts.add(page.script)
    # Reject the HTML fallback without transferring model weights.
    get("/puqi-model-v1/wllama.js", 200, "javascript", head=True)
    get("/puqi-model-v1/wllama.wasm", 200, "application/wasm", head=True)
    get("/puqi-model-v1/Qwen3-0.6B-Q4_K_M.gguf", 200, "application/octet-stream", head=True)
except (OSError, ValueError, AttributeError, KeyError, TypeError, http.client.HTTPException):
    sys.exit("Entry unreachable or invalid response")
print(f"127.0.0.1:17127 OK, authenticated/private, puqiWorkspace=true, bprojectCompanyControls=true, "
      f"signUpDisabled=false, bootstrapInviteActive=false, {state}, "
      "session 401, companies 403, industry, execution, assistant handoff, knowledge, continuity, device and Slack management GETs 401, "
      "UI/auth/JS, browser model headers and quote/coordination/industry/execution/assistant handoff/knowledge/continuity/device/Slack contracts OK")
