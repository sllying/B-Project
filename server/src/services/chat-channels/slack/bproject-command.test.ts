import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import type { Db } from "@paperclipai/db";
import { drizzle } from "drizzle-orm/pg-proxy";
import express, { type Request, type Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatWebhookBodyParser } from "../../../middleware/chat-webhook-body.js";
import { isSecretSensitiveHttpRequest } from "../../../middleware/http-log-policy.js";
import { privateHostnameGuard } from "../../../middleware/private-hostname-guard.js";
import type { QuoteTx } from "../../quote-access.js";
import { createBprojectSlackCommands, type BprojectSlackCommand } from "./bproject-command.js";
import { readSlackApproval } from "./bproject-installation.js";
import {
  MAX_SLACK_COMMAND_BYTES, misroutedSlackCommand, parseVerifiedSlackCommand, SLACK_COMMAND_PATH,
} from "./bproject-protocol.js";
import { slackRequestSignatureIsValid } from "./request-signature.js";

const { resolve, accept, deadline } = vi.hoisted(() => ({
  resolve: vi.fn(), accept: vi.fn<(input: BprojectSlackCommand) => Promise<string>>(), deadline: vi.fn(),
}));
vi.mock("../../secrets.js", () => ({ secretService: () => ({ resolveSecretValue: resolve }) }));
vi.mock("../inbound/bproject-command.js", () => ({
  withBprojectCommandDeadline: deadline,
  acceptBprojectSlackCommand: (_db: Db, input: BprojectSlackCommand) => accept(input),
}));

const origin = "https://work.example.org";
const runtime = { deploymentMode: "authenticated", authReady: true, authPublicBaseUrl: origin };
const env = {
  BPROJECT_SLACK_COMMANDS_ENABLED: "1", BPROJECT_MANUAL_ONLY: "1", PAPERCLIP_ADAPTERS: "[]",
  BPROJECT_SLACK_PUBLIC_ORIGIN: origin, PAPERCLIP_PUBLIC_URL: origin, TRUST_PROXY: "loopback",
  BPROJECT_SLACK_APPROVAL_ID: randomUUID(), BPROJECT_SLACK_COMPANY_ID: randomUUID(),
  BPROJECT_SLACK_API_APP_ID: "A12345678", BPROJECT_SLACK_TEAM_ID: "T12345678",
  BPROJECT_SLACK_SIGNING_SECRET_ID: randomUUID(), BPROJECT_SLACK_SIGNING_SECRET_VERSION: "3",
  BPROJECT_SLACK_EXPIRES_AT: "2099-12-01T12:00:00Z",
};
const form = "command=%2Fbproject&api_app_id=A12345678&team_id=T12345678&channel_id=C12345678"
  + "&user_id=U12345678&trigger_id=123.456.abcdef&text=todo";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

function setup() {
  vi.useFakeTimers();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  for (const key of ["BETTER_AUTH_URL", "BETTER_AUTH_BASE_URL", "PAPERCLIP_AUTH_PUBLIC_BASE_URL",
    "PAPERCLIP_CHAT_WEBHOOK_PUBLIC_URL", "PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL", "PAPERCLIP_AUTH_BASE_URL_MODE",
    "BPROJECT_SLACK_ENTERPRISE_ID"]) vi.stubEnv(key, undefined);
  const key = randomBytes(16).toString("hex");
  resolve.mockResolvedValue(key);
  const version = { id: randomUUID(), materialHash: hash(randomUUID()), available: true };
  const lookup = vi.fn(async (query: string, params: unknown[]) => {
    expect(query).toContain("for share");
    if (query.includes("company_secret_versions")) {
      expect(params).toEqual(expect.arrayContaining([env.BPROJECT_SLACK_SIGNING_SECRET_ID, 3, "current"]));
      return { rows: version.available ? [[version.id, hash(key), version.materialHash]] : [] };
    }
    expect(params).toEqual(expect.arrayContaining([env.BPROJECT_SLACK_COMPANY_ID, env.BPROJECT_SLACK_SIGNING_SECRET_ID,
      "company", "local_encrypted", "active", 3]));
    return { rows: [["2026-01-01T00:00:00Z"]] };
  });
  const tx = drizzle(lookup) as unknown as QuoteTx;
  // pg-proxy has no savepoints. Keep the verification callback and propagate failures.
  tx.transaction = async run => run(tx);
  deadline.mockImplementation((_db, _ms, run) => run(tx, () => 2500));
  const service = createBprojectSlackCommands({} as Db, runtime);
  function request(raw = form) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = "v0=" + createHmac("sha256", key).update(`v0:${timestamp}:${raw}`).digest("hex");
    return {
      method: "POST", originalUrl: SLACK_COMMAND_PATH, secure: true, ip: "127.0.0.1",
      headers: {}, headersDistinct: { host: [new URL(origin).host], "x-slack-request-timestamp": [timestamp],
        "x-slack-signature": [signature], "content-type": ["application/x-www-form-urlencoded; charset=UTF-8"] },
      body: Buffer.from(raw), is: () => "application/x-www-form-urlencoded",
    };
  }
  function start(input = request(), streaming = false) {
    const { body, ...metadata } = input;
    const headers = { ...Object.fromEntries(Object.entries(metadata.headersDistinct).map(([k, v]) => [k, v[0]])),
      ...metadata.headers };
    const stream = Object.assign(new PassThrough(), metadata, { headers, complete: false });
    const req = stream as unknown as Request;
    const response = Object.assign(new EventEmitter(), {
      status: vi.fn().mockReturnThis(), json: vi.fn(), end: vi.fn(), set: vi.fn(), headersSent: false,
    });
    const finish = () => {
      response.headersSent = true;
      response.emit("finish");
    };
    response.end.mockImplementation(finish);
    response.json.mockImplementation(finish);
    const res = response as unknown as Response;
    const next = vi.fn();
    const parsed = Promise.resolve(service.start(req, res, next));
    function send(bytes = body) {
      stream.complete = true;
      stream.end(bytes);
    }
    if (!streaming) send();
    return { req, res, stream, send, parsed, response, next, run: () => service.webhook(req, res, vi.fn()) };
  }
  async function post(input = request()) {
    const { response, next, run, parsed } = start(input);
    await parsed;
    if (next.mock.calls.length) await run();
    return { status: response.status.mock.calls[0]?.[0], body: response.json.mock.calls[0]?.[0] };
  }
  return { service, request, start, post, version, tx, lookup, key };
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe("B-Project Slack command boundary", () => {
  it("requires one enabled, authenticated, unexpired, origin-pinned approval and an exact version", () => {
    expect(readSlackApproval(runtime, env)).toMatchObject({ version: 3, origin });
    for (const change of [
      { BPROJECT_SLACK_COMMANDS_ENABLED: undefined }, { BPROJECT_MANUAL_ONLY: "0" }, { PAPERCLIP_ADAPTERS: "" },
      { BPROJECT_SLACK_SIGNING_SECRET_ID: "env:OTHER" }, { BPROJECT_SLACK_SIGNING_SECRET_VERSION: "03" },
      { BPROJECT_SLACK_SIGNING_SECRET_FILE: "/tmp/other" }, { BPROJECT_SLACK_EXPIRES_AT: "2001-01-01T00:00:00Z" },
      { BPROJECT_SLACK_EXPIRES_AT: "2099-02-31T12:00:00Z" }, { TRUST_PROXY: "true" },
      { TRUST_PROXY: "1" }, { TRUST_PROXY: "0.0.0.0/0" }, { TRUST_PROXY: "::/0" },
      { PAPERCLIP_AUTH_BASE_URL_MODE: "auto" }, { PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL: origin + "/other" },
      { PAPERCLIP_PUBLIC_URL: "https://other.example.org" }, { BPROJECT_SLACK_ENTERPRISE_ID: "unknown" },
    ]) expect(readSlackApproval(runtime, { ...env, ...change })).toBeNull();
    for (const url of ["https://localhost", "https://127.0.0.1", "http://work.example.org", origin + "/",
      origin + "/../", origin + ":443", origin + "#", origin + "?next=evil", "https://user@work.example.org"]) {
      expect(readSlackApproval({ ...runtime, authPublicBaseUrl: url },
        { ...env, PAPERCLIP_PUBLIC_URL: url, BPROJECT_SLACK_PUBLIC_ORIGIN: url })).toBeNull();
    }
  });

  it("keeps the fixed route private and rejects other authority before the body parser", () => {
    const { request, start } = setup();
    expect(isSecretSensitiveHttpRequest("POST", SLACK_COMMAND_PATH)).toBe(true);
    for (const header of ["cookie", "authorization", "x-paperclip-run-id", "x-paperclip-cloud-tenant-token",
      "x-paperclip-cloud-runtime-identity", "forwarded", "x-forwarded-host", "x-forwarded-proto", "x-forwarded-port"]) {
      const req = request();
      Object.assign(req.headers, { [header]: "invalid" });
      Object.assign(req.headersDistinct, { [header]: ["invalid"] });
      const { response, next } = start(req);
      expect(next).not.toHaveBeenCalled();
      expect(response.status).toHaveBeenCalledWith(403);
    }
    const query = start({ ...request(), originalUrl: SLACK_COMMAND_PATH + "?other=1" });
    expect(query.next).not.toHaveBeenCalled();
    expect(query.response.status).toHaveBeenCalledWith(400);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("reserves only the command route before parsing, including encoded and case aliases", () => {
    const { request, start } = setup();
    const variants = [
      SLACK_COMMAND_PATH.replace("bproject", "%62project"),
      SLACK_COMMAND_PATH.replace("-command", "%2Dcommand").replace("slack", "sla%63k"),
      SLACK_COMMAND_PATH.replace("/slack", "%2FSLACK"),
      SLACK_COMMAND_PATH.replace("slack", "%2573lack"), SLACK_COMMAND_PATH.toUpperCase(),
      SLACK_COMMAND_PATH + "/", SLACK_COMMAND_PATH + "?x=1", origin + SLACK_COMMAND_PATH,
    ];
    for (const originalUrl of ["/api/chat-webhooks/public/slack", SLACK_COMMAND_PATH + "-other",
      "/api/chat-webhooks/bproject-command-2/slack", "/api/chat-webhooks/public/github?next=" + SLACK_COMMAND_PATH]) {
      const { next, response, stream } = start({ ...request(), originalUrl });
      expect(next).toHaveBeenCalledWith();
      expect(response.status).not.toHaveBeenCalled();
      expect(stream.readableEnded).toBe(false);
    }
    for (const status of [400, 404]) {
      if (status === 404) vi.stubEnv("BPROJECT_SLACK_COMMANDS_ENABLED", "0");
      for (const originalUrl of variants) {
        const { next, response } = start({ ...request(), originalUrl });
        expect(next).not.toHaveBeenCalled();
        expect(response.status).toHaveBeenCalledWith(status);
        expect(response.end).toHaveBeenCalledWith();
      }
    }
    expect(deadline).not.toHaveBeenCalled();
  });

  it("rejects ambiguous framing and encoding before reading any command bytes", () => {
    const { request, start } = setup();
    const cases: [Record<string, string[]>, number][] = [
      [{ "content-length": [""] }, 400], [{ "content-length": ["1.5"] }, 400],
      [{ "content-length": ["4, 4"] }, 400], [{ "content-length": ["1e2"] }, 400],
      [{ "content-length": ["1", "1"] }, 400], [{ "content-length": ["16385"] }, 413],
      [{ "content-length": ["1"], "transfer-encoding": ["chunked"] }, 400],
      [{ "transfer-encoding": ["gzip, chunked"] }, 415], [{ "content-encoding": ["gzip"] }, 415],
    ];
    for (const [headers, status] of cases) {
      const input = request();
      Object.assign(input.headersDistinct, headers);
      const { response, next, send } = start(input, true);
      expect(next).not.toHaveBeenCalled();
      expect(response.status).toHaveBeenCalledWith(status);
      expect(response.end).toHaveBeenCalledWith();
      expect(response.json).not.toHaveBeenCalled();
      send();
    }
    expect(deadline).not.toHaveBeenCalled();
  });

  it("enforces 16 KiB while streaming, rejects short reads and never forwards parser errors", async () => {
    const { request, start, post } = setup();
    const chunked = request();
    Object.assign(chunked.headersDistinct, { "transfer-encoding": ["chunked"] });
    const oversized = start(chunked, true);
    oversized.stream.write(Buffer.alloc(16 * 1024));
    await vi.advanceTimersByTimeAsync(0);
    expect(oversized.response.status).not.toHaveBeenCalled();
    oversized.stream.write(Buffer.from("x"));
    await oversized.parsed;
    expect(oversized.next).not.toHaveBeenCalled();
    expect(oversized.response.status).toHaveBeenCalledWith(413);
    expect(oversized.response.set).toHaveBeenCalledWith("Connection", "close");
    oversized.send();
    expect(oversized.response.end).toHaveBeenCalledOnce();
    expect(oversized.response.json).not.toHaveBeenCalled();
    const short = request();
    Object.assign(short.headersDistinct, { "content-length": [String(form.length + 1)] });
    expect(await post(short)).toEqual({ status: 400, body: undefined });
    expect(await post(request(""))).toEqual({ status: 400, body: undefined });
    const broken = start(request(), true);
    broken.stream.destroy(new Error("read failed"));
    await broken.parsed;
    expect(broken.next).not.toHaveBeenCalled();
    expect(broken.response.status).toHaveBeenCalledWith(400);
    expect(broken.response.end).toHaveBeenCalledWith();
    expect(deadline).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { mode: "content-length", status: 200 }, { mode: "chunked", status: 200 },
    { mode: "oversized", status: 413 }, { mode: "stalled", status: 503 },
  ])("handles $mode through the Express command and raw parser chain ($status)", async ({ mode, status }) => {
    const signal = AbortSignal.timeout(1_000); // Real bound even when the command clock is paused.
    const { service, request } = setup();
    const { body, headersDistinct } = request();
    const headers = Object.fromEntries(Object.entries(headersDistinct).map(([name, [value]]) => [name, value]));
    accept.mockResolvedValueOnce("accepted");
    const app = express();
    app.set("trust proxy", env.TRUST_PROXY);
    const start = vi.fn(service.start);
    const parse = vi.fn(chatWebhookBodyParser);
    app.use((_req, res, next) => {
      vi.spyOn(res, "end");
      next();
      if (mode === "stalled") vi.advanceTimersByTime(2_800);
    });
    app.use("/api/chat-webhooks", start, parse);
    app.post(SLACK_COMMAND_PATH, service.webhook);

    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening", { signal });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing loopback listener");
      const responses: IncomingMessage[] = [];
      let responseBytes = 0;
      const client = httpRequest({
        host: "127.0.0.1", port: address.port, path: SLACK_COMMAND_PATH, method: "POST", agent: false,
        headers: {
          ...headers, "x-forwarded-proto": "https", connection: status === 200 ? "close" : "keep-alive",
          ...(mode === "content-length" ? { "content-length": body.length } : { "transfer-encoding": "chunked" }),
        },
      }, response => {
        responses.push(response);
        response.on("data", (chunk: Buffer) => { responseBytes += chunk.length; });
      });
      try {
        // Leave rejected uploads open. The server must respond and close before client EOF.
        if (mode === "oversized") client.write(Buffer.alloc(MAX_SLACK_COMMAND_BYTES + 1));
        else if (mode === "stalled") client.flushHeaders();
        else {
          client.write(body.subarray(0, 17));
          client.end(body.subarray(17));
        }
        await once(client, "close", { signal });
      } finally {
        client.destroy();
      }
      expect(responses).toHaveLength(1);
      expect(responses[0].statusCode).toBe(status);
      expect(responses[0].complete).toBe(true);
      expect(start).toHaveBeenCalledOnce();
      const [req, res] = start.mock.calls[0];
      if (!req.socket.destroyed) await once(req.socket, "close", { signal });
      vi.advanceTimersByTime(3_000);
      expect(res.end).toHaveBeenCalledOnce();
      if (status === 200) {
        expect(parse).toHaveBeenCalledOnce();
        expect(req.complete && !req.readable).toBe(true);
        expect(req.body).toBeUndefined();
        expect(req).not.toHaveProperty("rawBody");
        expect(accept).toHaveBeenCalledOnce();
      } else {
        expect(req.complete).toBe(false);
        expect(responses[0].headers.connection).toBe("close");
        expect(responseBytes).toBe(0);
        expect(parse).not.toHaveBeenCalled();
        expect(deadline).not.toHaveBeenCalled();
      }
    } finally {
      server.closeAllConnections();
      await new Promise<void>(done => server.close(() => done()));
    }
  });

  it("forwards a finished stream without exposing bytes and retains native hostname and actor checks", async () => {
    const { request, start } = setup();
    const raw = (form + "&token=").padEnd(16 * 1024, "a");
    const input = request(raw);
    Object.assign(input.headersDistinct, { "content-length": [String(raw.length)] });
    const allowed = start(input, true);
    allowed.stream.write(input.body.subarray(0, 17));
    expect(allowed.next).not.toHaveBeenCalled();
    allowed.send(input.body.subarray(17));
    await allowed.parsed;
    expect(allowed.next).toHaveBeenCalledWith();
    expect(allowed.req.complete && !allowed.req.readable).toBe(true);
    expect(allowed.req.body).toBeUndefined();
    expect(allowed.req).not.toHaveProperty("rawBody");
    expect(resolve).not.toHaveBeenCalled();
    accept.mockResolvedValueOnce("accepted");
    await allowed.run();
    expect(allowed.response.json).toHaveBeenCalledOnce();

    const denied = start();
    await denied.parsed;
    Object.assign(denied.req, { header: (key: string) => denied.req.headers[key], path: SLACK_COMMAND_PATH });
    const afterGuard = vi.fn();
    privateHostnameGuard({ enabled: true, allowedHostnames: [], bindHost: "127.0.0.1" })(denied.req, denied.res, afterGuard);
    expect(afterGuard).not.toHaveBeenCalled();
    expect(denied.response.status).toHaveBeenCalledWith(403);
    const actor = start();
    await actor.parsed;
    Object.assign(actor.req, { actor: { type: "board" } });
    await actor.run();
    expect(actor.response.status).toHaveBeenCalledWith(403);
    expect(accept).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledOnce();
  });

  it("includes body parsing in the response deadline and never admits late input", async () => {
    const { start } = setup();
    const { response, run, next, send, parsed } = start(undefined, true);
    vi.advanceTimersByTime(2800);
    expect(response.status).toHaveBeenCalledWith(503);
    send();
    await parsed;
    expect(next).not.toHaveBeenCalled();
    await run();
    expect(response.end).toHaveBeenCalledOnce();
    expect(response.json).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
    const late = start(undefined, true);
    vi.advanceTimersByTime(2500); // acceptance expired, response timer has not run yet
    late.send();
    await late.parsed;
    expect(late.response.status).toHaveBeenCalledWith(503);
    expect(late.next).not.toHaveBeenCalled();
    const closed = start(undefined, true);
    closed.response.emit("close");
    closed.send();
    await closed.parsed;
    expect(closed.next).not.toHaveBeenCalled();
    expect(closed.response.status).not.toHaveBeenCalled();
    const aborted = start(undefined, true);
    aborted.stream.emit("aborted");
    aborted.send();
    await aborted.parsed;
    expect(aborted.next).not.toHaveBeenCalled();
    expect(aborted.response.json).not.toHaveBeenCalled();
    expect(deadline).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops before admission when disconnected during verification", async () => {
    const { start, key } = setup();
    const pending = start();
    await pending.parsed;
    resolve.mockImplementationOnce(async () => {
      pending.response.emit("close");
      return key;
    });
    await pending.run();
    expect(resolve).toHaveBeenCalledOnce();
    expect(accept).not.toHaveBeenCalled();
    expect(pending.response.status).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does no lookup while disabled or for another company and never resumes prior approval after drift", async () => {
    const { service, tx, lookup, post } = setup();
    expect(await service.installation(tx, randomUUID())).toBeNull();
    vi.stubEnv("BPROJECT_SLACK_COMMANDS_ENABLED", "0");
    expect((await post()).status).toBe(404);
    vi.stubEnv("BPROJECT_SLACK_COMMANDS_ENABLED", "1");
    expect(await service.installation(tx, env.BPROJECT_SLACK_COMPANY_ID)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("binds grants to the version and approval, keeping trigger identity stable on re-approval", async () => {
    const { service, tx, version, post } = setup();
    const read = () => service.installation(tx, env.BPROJECT_SLACK_COMPANY_ID);
    const first = await read();
    expect(first?.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    version.materialHash = hash(randomUUID());
    const updated = await read();
    expect(updated?.fingerprint).not.toBe(first?.fingerprint);
    expect(resolve).not.toHaveBeenCalled();
    const approvalChecks: boolean[] = [];
    accept.mockImplementationOnce(async input => {
      approvalChecks.push(await input.revalidate(tx));
      vi.stubEnv("BPROJECT_SLACK_APPROVAL_ID", randomUUID());
      approvalChecks.push(await input.revalidate(tx));
      return "rejected";
    });
    await post();
    const input = accept.mock.calls[0]![0];
    expect(input.fingerprint).toBe(updated?.fingerprint);
    expect(approvalChecks).toEqual([true, false]);
    const next = createBprojectSlackCommands({} as Db, runtime);
    const fresh = await next.installation(tx, env.BPROJECT_SLACK_COMPANY_ID);
    expect(fresh?.fingerprint).not.toBe(updated?.fingerprint);
    const command = parseVerifiedSlackCommand(Buffer.from(form), readSlackApproval(runtime, env)!, fresh!.fingerprint);
    expect(command).toMatchObject({ triggerHash: input.triggerHash, requestHash: expect.not.stringMatching(input.requestHash) });
  });

  it("authenticates exact bytes, discloses only hashes to admission and confirms only the first commit", async () => {
    const { service, tx, request, post, version, key } = setup();
    const nonce = randomBytes(32).toString("base64url");
    const raw = form.replace("todo", "bind+" + nonce) + "&response_url=ignored&token=discarded&team_domain=ignored";
    const altered = request(raw);
    altered.body = Buffer.from(raw.replace("+", "%20"));
    expect((await post(altered)).status).toBe(401);
    expect(accept).not.toHaveBeenCalled();
    const headers = new Headers(Object.entries(altered.headersDistinct).map(([k, v]) => [k, v[0]!]));
    expect(slackRequestSignatureIsValid({ headers }, raw, key)).toBe(true);
    accept.mockImplementationOnce(async input => (await input.revalidate(tx)) ? "accepted" : "rejected")
      .mockResolvedValueOnce("rejected").mockResolvedValueOnce("unavailable");
    expect(await post(request(raw))).toEqual({ status: 200, body: { response_type: "ephemeral", text: "请登录 B-Project 工作台查看。" } });
    expect(resolve).toHaveBeenCalledWith(env.BPROJECT_SLACK_COMPANY_ID, env.BPROJECT_SLACK_SIGNING_SECRET_ID, 3, expect.anything());
    const input = accept.mock.calls[0]![0];
    expect(input).toMatchObject({ kind: "bind", nonceHash: hash(nonce), channelHash: hash("C12345678"),
      userHash: hash("U12345678"), triggerHash: hash(JSON.stringify(["A12345678", "T12345678", "123.456.abcdef"])) });
    for (const value of [nonce, "discarded", "ignored", "C12345678", "U12345678", key, env.BPROJECT_SLACK_SIGNING_SECRET_ID]) {
      expect(JSON.stringify(input)).not.toContain(value);
    }
    expect(await service.installation(tx, env.BPROJECT_SLACK_COMPANY_ID)).toEqual({
      fingerprint: input.fingerprint, expiresAt: new Date(env.BPROJECT_SLACK_EXPIRES_AT),
    });
    expect(await input.revalidate(tx)).toBe(false); // response already finished
    expect(await post(request(raw))).toEqual({ status: 200, body: undefined });
    expect(await post()).toEqual({ status: 503, body: undefined });
    accept.mockImplementationOnce(async pending => {
      version.id = randomUUID();
      return (await pending.revalidate(tx)) ? "accepted" : "rejected";
    });
    expect(await post()).toEqual({ status: 200, body: undefined });
    version.available = false;
    resolve.mockClear();
    expect((await post()).status).toBe(503);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("excludes ambiguous forms, callbacks, bots, direct messages, bad commands and foreign installations", () => {
    const approval = readSlackApproval(runtime, env)!;
    const parse = (s: string) => parseVerifiedSlackCommand(Buffer.from(s), approval, "a".repeat(64));
    expect(parse(form)).toMatchObject({ kind: "todo" });
    for (const suffix of ["&%74ext=todo", "&token=a&token=b", "&payload=x", "&bot_id=B12345678", "&type=event_callback",
      "&subtype=bot_message", "&ssl_check=1", "&token=%FF", "&token=%XZ", "%0A", "+extra"]) expect(parse(form + suffix)).toBe(400);
    for (const value of ["bind", "bind+short", "bind+" + "x".repeat(43), "TODO", "todo+"]) expect(parse(form.replace("todo", value))).toBe(400);
    for (const value of ["USLACKBOT", "B12345678"]) expect(parse(form.replace("U12345678", value))).toBe(400);
    expect(parse(form.replace("C12345678", "D12345678"))).toBe(400);
    expect(parse(form.replace("T12345678", "T12345679"))).toBe(401);
    expect(parse(form.replace("A12345678", "A12345679"))).toBe(401);
    expect(parse(form + "&enterprise_id=E12345678")).toBe(401);
    const grid = { ...approval, enterpriseId: "E12345678" };
    expect(parseVerifiedSlackCommand(Buffer.from(form), grid, "a".repeat(64))).toBe(401);
    expect(parseVerifiedSlackCommand(Buffer.from(form + "&enterprise_id=E12345678"), grid, "a".repeat(64)))
      .toMatchObject({ kind: "todo" });
  });

  it("never confirms late admission or sends credential or driver errors back to the caller", async () => {
    const { post } = setup();
    accept.mockImplementationOnce(async input => {
      vi.advanceTimersByTime(input.deadlineMs - Date.now());
      return "accepted";
    });
    expect(await post()).toEqual({ status: 503, body: undefined });
    resolve.mockRejectedValueOnce(new Error("local provider unavailable"));
    expect(await post()).toEqual({ status: 503, body: undefined });
    expect(accept).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("charges only source-admitted attempts against 600 global slots and recovers after source churn", () => {
    const { request, start } = setup();
    const input = request();
    input.headersDistinct["x-slack-signature"].push("duplicate");
    const attempt = (ip: string) => start({ ...input, ip }).response.status.mock.calls[0]?.[0];
    for (let i = 0; i < 60; i++) expect(attempt("first")).toBe(401);
    expect(attempt("first")).toBe(429);
    vi.advanceTimersByTime(1000);
    for (let i = 0; i < 540; i++) expect(attempt(String(i))).toBe(401);
    expect(attempt("blocked")).toBe(429);
    vi.advanceTimersByTime(59_000);
    for (let i = 540; i < 600; i++) expect(attempt(String(i))).toBe(401);
    const saturated = start({ ...input, ip: "blocked" }).response;
    expect(saturated.status).toHaveBeenCalledWith(429);
    expect(saturated.set).toHaveBeenCalledWith("Retry-After", "1");
    expect(saturated.end).toHaveBeenCalledWith();
    vi.advanceTimersByTime(1000);
    expect(attempt("fresh")).toBe(401);
    expect(deadline).not.toHaveBeenCalled();
  });

  it("bounds unauthenticated work and rejects duplicate or malformed signature headers before any key read", async () => {
    const { request, post } = setup();
    const duplicate = request();
    duplicate.headersDistinct["x-slack-signature"].push("duplicate");
    expect((await post(duplicate)).status).toBe(401);
    const invalidTime = request();
    invalidTime.headersDistinct["x-slack-request-timestamp"][0] += ".0";
    expect((await post(invalidTime)).status).toBe(401);
    const wrongHost = request();
    wrongHost.headersDistinct.host = ["other.example.org"];
    expect((await post(wrongHost)).status).toBe(403);
    const json = request();
    json.headersDistinct["content-type"] = ["application/json"];
    expect((await post(json)).status).toBe(415);
    const stale = request();
    vi.advanceTimersByTime(301_000);
    expect((await post(stale)).status).toBe(401);
    expect((await post({ ...request(), secure: false })).status).toBe(403);
    for (let i = 0; i < 58; i++) await post(duplicate);
    expect((await post()).status).toBe(429);
    expect(resolve).not.toHaveBeenCalled();
    const req = request() as unknown as Request;
    expect(misroutedSlackCommand(req)).toBe(true);
    const other = request(form.replace("bproject", "unrelated")) as unknown as Request;
    expect(misroutedSlackCommand(other)).toBe(false);
    const duplicateCommand = request(form.replace("bproject", "unrelated") + "&%63ommand=%2Fbproject") as unknown as Request;
    expect(misroutedSlackCommand(duplicateCommand)).toBe(true);
    vi.stubEnv("BPROJECT_MANUAL_ONLY", undefined);
    vi.stubEnv("BPROJECT_SLACK_COMMANDS_ENABLED", "0");
    expect(misroutedSlackCommand(req)).toBe(true);
    vi.stubEnv("BPROJECT_SLACK_COMMANDS_ENABLED", undefined);
    expect(misroutedSlackCommand(req)).toBe(false);
  });
});
