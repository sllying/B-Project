// Also runs on Docker restarts. Confirm both real DSNs over the private network
// and fail before opening a listener if the account state changed unexpectedly.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";

const postgres = createRequire("/app/packages/db/package.json")("postgres");
const mode = process.argv[2];
const permitted = {
  serve: ["ready", "bootstrap_pending"],
  signup: ["bootstrap_pending"],
  enroll: ["ready"],
};

const coordinationTables = [
  "bindings", "notes", "facts", "cards", "proposals", "requests", "receipts", "deliveries",
];
const migrationCount = 528;

// Restarts and rollback skip migrate.mjs. Require the complete ordered
// prefix as well as the per-domain checks below, including pre-P4 rows.
async function checkHistory(sql) {
  const dir = "/app/packages/db/src/migrations/";
  const { entries } = JSON.parse(readFileSync(dir + "meta/_journal.json", "utf8"));
  const rows = await sql`select hash from drizzle.__drizzle_migrations order by id limit ${migrationCount + 1}`;
  if (entries.length !== migrationCount || rows.length !== entries.length ||
      entries.some(({ tag }, i) => !/^\d{4}_[\w-]+$/.test(tag) ||
        rows[i].hash !== createHash("sha256").update(readFileSync(dir + tag + ".sql", "utf8")).digest("hex"))) {
    throw new Error();
  }
}

async function checkCoordination(sql, role) {
  if (role === "bproject_pricing") {
    // OIDs let us inspect effective grants without resolving names in a denied schema.
    const [access] = await sql`
      select not has_schema_privilege('coordination', 'USAGE,CREATE') and not exists (
        select from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'coordination' and c.relkind in ('r','p','v','m','f')
          and (has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
            or has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER'))
      ) and not exists (
        select from pg_proc f join pg_namespace n on n.oid = f.pronamespace
        where n.nspname = 'coordination'
          and f.proname in ('generation','issue_visible_to','visible_issue','proposal_stale',
                            'proposal_blocks','has_card','has_open_dependencies',
                            'has_pending_conflict','cleanup_pending','guard_change')
          and has_function_privilege(f.oid, 'EXECUTE')
      ) as denied`;
    if (access?.denied !== true) throw new Error();
    return;
  }

  // Probe a fresh login without installing, clearing or disclosing any actor context.
  const [context] = await sql`
    select current_setting('row_security') = 'on'
      and has_function_privilege('coordination.visible_issue(uuid,uuid)', 'EXECUTE')
      and has_function_privilege('coordination.proposal_blocks(uuid,uuid)', 'EXECUTE')
      and not has_function_privilege('coordination.issue_visible_to(uuid,uuid,text,uuid)', 'EXECUTE')
      and not has_function_privilege('coordination.proposal_stale(coordination.proposals)', 'EXECUTE')
      and has_function_privilege('coordination.has_pending_conflict(uuid,uuid,uuid)', 'EXECUTE')
      and not has_function_privilege('coordination.cleanup_pending()', 'EXECUTE')
      and not has_function_privilege('coordination.guard_change()', 'EXECUTE')
      and nullif(current_setting('bproject.company_id', true), '') is null
      and nullif(current_setting('bproject.user_id', true), '') is null
      and nullif(current_setting('bproject.session_id', true), '') is null as clean`;
  if (context?.clean !== true) throw new Error();
  // A fresh login has no tenant context. Even a misassigned owner policy
  // can hide all rows from that probe, so check the roles on restarts too.
  const policies = await sql`
    select c.relname as name, pg_catalog.row_security_active(c.oid) as active
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'coordination' and c.relkind = 'r'
      and c.relowner = 'bproject_migrator'::regrole and c.relrowsecurity and c.relforcerowsecurity
      and not exists (
        select from pg_policy p where p.polrelid = c.oid
          and p.polname in ('native_issue_guard','conflict_binding_guard','pending_conflict_guard','native_pending_cleanup')
          and p.polroles <> array[c.relowner]
      )`;
  const active = new Set(policies.filter(p => p.active === true).map(p => p.name));
  if (!coordinationTables.every(table => active.has(table))) throw new Error();
  for (const table of coordinationTables) {
    // A positive result is a failure. Never select, count or print business fields.
    const [probe] = await sql`select exists(select 1 from coordination.${sql(table)}) as visible`;
    if (probe?.visible !== false) throw new Error();
  }
}

async function checkIndustry(sql, role) {
  if (role === "bproject_pricing") {
    // This login must not even have a column grant or an executable helper
    // behind the schema denial. Resolve objects by OID, never by calling them.
    const [access] = await sql`
      select not has_schema_privilege('industry', 'USAGE,CREATE') and not exists (
        select from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'industry' and c.relkind in ('r','p','v','m','f')
          and (has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
            or has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN'))
      ) and not exists (
        select from pg_proc f join pg_namespace n on n.oid = f.pronamespace
        where n.nspname = 'industry' and has_function_privilege(f.oid, 'EXECUTE')
      ) as denied`;
    if (access?.denied !== true) throw new Error();
    return;
  }

  // Match the native migrator's UTF-8 digests, not just the number of entries.
  for (const file of ["0522_careless_kang.sql", "0523_industry.sql"]) {
    const content = readFileSync("/app/packages/db/src/migrations/" + file, "utf8");
    const hash = createHash("sha256").update(content).digest("hex");
    const [entry] = await sql`select count(*) = 1 as applied from drizzle.__drizzle_migrations where hash = ${hash}`;
    if (entry?.applied !== true) throw new Error();
  }
  const checks = readFileSync("/ops/industry.sql", "utf8");
  if (!checks.trim()) throw new Error();
  await sql.unsafe(checks);

  // checkCoordination already required an empty company/user/session on
  // this very transaction. Return no identifiers or application fields.
  const tables = await sql`
    select c.relname as name, pg_catalog.row_security_active(c.oid) as active
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'industry' and c.relkind = 'r'`;
  if (tables.length !== 8 || tables.some(table => table.active !== true)) throw new Error();
  for (const { name } of tables) {
    const [probe] = await sql`select exists(select 1 from industry.${sql(name)}) as visible`;
    if (probe?.visible !== false) throw new Error();
  }
}

async function checkExecution(sql, role) {
  if (role === "bproject_pricing") {
    const [access] = await sql`
      select not has_schema_privilege('metering', 'USAGE,CREATE') and not exists (
        select from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'metering' and c.relkind in ('r','p','v','m','f')
          and (has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
            or has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN'))
      ) and not exists (
        select from pg_proc f join pg_namespace n on n.oid = f.pronamespace
        where n.nspname = 'metering' and has_function_privilege(f.oid, 'EXECUTE')
      ) as denied`;
    if (access?.denied !== true) throw new Error();
    return;
  }

  const content = readFileSync("/app/packages/db/src/migrations/0524_execution.sql", "utf8");
  const hash = createHash("sha256").update(content).digest("hex");
  const [entry] = await sql`select count(*) = 1 as applied from drizzle.__drizzle_migrations where hash = ${hash}`;
  const checks = readFileSync("/ops/execution.sql", "utf8");
  if (entry?.applied !== true || !checks.trim()) throw new Error();
  await sql.unsafe(checks);

  // Same fresh transaction and empty company/user/session as checkCoordination.
  // No helper calls, grants, actor impersonation or returned business data.
  const tables = await sql`
    select c.relname as name, pg_catalog.row_security_active(c.oid) as active,
           has_any_column_privilege(c.oid, 'SELECT') as readable
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'metering' and c.relkind = 'r'`;
  if (tables.length !== 10 || tables.some(table => table.active !== true)) throw new Error();
  for (const { name, readable } of tables) {
    if (!readable) continue;
    const [probe] = await sql`select exists(select 1 from metering.${sql(name)}) as visible`;
    if (probe?.visible !== false) throw new Error();
  }
}

async function checkCommandDomains(sql, role) {
  // Both fresh logins must start without a P2 actor or an ingress deadline.
  // Neither session sets or resets identity, even if a probe fails.
  const [context] = await sql`
    select current_setting('server_version_num')::int / 10000 = 17
      and current_setting('transaction_read_only') = 'on'
      and current_setting('row_security') = 'on'
      and current_setting('session_replication_role') = 'origin'
      and current_setting('synchronous_commit') = 'on'
      and nullif(current_setting('bproject.company_id', true), '') is null
      and nullif(current_setting('bproject.user_id', true), '') is null
      and nullif(current_setting('bproject.session_id', true), '') is null
      and nullif(current_setting('bproject.slack_command_deadline', true), '') is null as clean`;
  if (context?.clean !== true) throw new Error();
  await checkCommandDomain(sql, role, "channels", "0525_slack_channel.sql", 4, 6, 4);
  stage = role === "bproject_app" ? "device migration or isolation" : "device pricing isolation";
  await checkCommandDomain(sql, role, "devices", "0526_devices.sql", 3, 11, 3);
  stage = role === "bproject_app" ? "assistant handoff migration or isolation" : "assistant handoff pricing isolation";
  await checkCommandDomain(sql, role, "assistant_handoffs", "0527_assistant_handoffs.sql", 2, 8, 2);
  stage = role === "bproject_app" ? "knowledge migration or isolation" : "knowledge pricing isolation";
  await checkCommandDomain(sql, role, "knowledge", "0528_knowledge.sql", 1, 17, 4);
  stage = role === "bproject_app" ? "continuity migration or isolation" : "continuity pricing isolation";
  await checkCommandDomain(sql, role, "continuity", "0529_continuity.sql", 0, 5, 2);
}

async function checkCommandDomain(sql, role, schema, file, offset, functionCount, tableCount) {
  if (role === "bproject_pricing") {
    // Schema name and public.channels (the native table) are independent.
    // Use catalog OIDs without resolving any object inside the denied schema.
    const [access] = await sql`
      select not has_schema_privilege(n.oid, 'USAGE,CREATE') and not exists (
        select from pg_class c where c.relnamespace = n.oid and c.relkind in ('r','p','v','m','f')
          and (has_any_column_privilege(c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
            or has_table_privilege(c.oid, 'DELETE,TRUNCATE,TRIGGER,MAINTAIN'))
      ) and not exists (
        select from pg_proc f where f.pronamespace = n.oid and has_function_privilege(f.oid, 'EXECUTE')
      ) as denied from pg_namespace n where n.nspname = ${schema}`;
    if (access?.denied !== true) throw new Error();
    return;
  }

  const content = readFileSync("/app/packages/db/src/migrations/" + file, "utf8");
  const hash = createHash("sha256").update(content).digest("hex");
  const [entry] = await sql`
    select count(*) = ${migrationCount} and count(*) filter (where hash = ${hash}) = 1
      and (select hash from drizzle.__drizzle_migrations order by id desc limit 1 offset ${offset}) = ${hash}
      as applied from drizzle.__drizzle_migrations`;
  const checks = readFileSync("/ops/" + schema.replaceAll("_", "-") + ".sql", "utf8");
  if (entry?.applied !== true || !checks.trim()) throw new Error();
  await sql.unsafe(checks);

  // A replaced definer body can keep its signature, grants and journal row.
  // Compare every body to the pinned migration without executing any.
  const bodies = new Map();
  const definition = /^CREATE FUNCTION (channels|devices|assistant_handoffs|knowledge|continuity)\.(\w+)\([^;]*?\bAS (\$\w+\$)([\s\S]*?)\3;/gm;
  for (const [, domain, name, , body] of content.matchAll(definition)) {
    if (domain !== schema || bodies.has(name)) throw new Error();
    bodies.set(name, createHash("sha256").update(body).digest("hex"));
  }
  const functions = await sql`
    select proname, encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') as digest
    from pg_proc where pronamespace = ${schema}::regnamespace`;
  if (functions.length !== functionCount || bodies.size !== functionCount ||
      functions.some(f => bodies.get(f.proname) !== f.digest)) throw new Error();

  const tables = await sql`
    select c.relname as name, pg_catalog.row_security_active(c.oid) as active,
           has_any_column_privilege(c.oid, 'SELECT') as readable
    from pg_class c where c.relnamespace = ${schema}::regnamespace and c.relkind = 'r'`;
  // Neither closure evidence nor suspension history is board-readable.
  if (tables.length !== tableCount ||
      tables.some(t => t.active !== true || t.readable !== (schema !== "continuity" && t.name !== "slack_inbox"))) {
    throw new Error();
  }
  for (const { name, readable } of tables) {
    if (!readable) continue;
    const [probe] = await sql`select exists(select company_id from ${sql(schema)}.${sql(name)}) as visible`;
    if (probe?.visible !== false) throw new Error();
  }
}

async function checkSession(sql, role) {
  const [identity] = await sql`
    select current_database() as db, current_user as name, session_user as login,
      rolcanlogin and not (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb or rolreplication)
      and not exists (select from pg_auth_members where member = r.oid) as safe
    from pg_roles r where rolname=current_user`;
  if (identity?.db !== "bproject" || identity.name !== role || identity.login !== role ||
      identity.safe !== true) throw new Error();
  if (role === "bproject_app") {
    // Recheck the state after the web listener stops. Existing ordinary
    // accounts do not prevent an isolated signup for the first administrator.
    const [row] = await sql.unsafe(readFileSync("/ops/admin.sql", "utf8"));
    if (!permitted[mode]?.includes(row?.state)) throw new Error();
    const active = await sql`select 1 from plugins where status not in ('disabled','uninstalled') limit 1`;
    if (active.length) throw new Error();
    stage = "migration history through 0529";
    await checkHistory(sql);
  } else {
    // Neither FORCE in the catalog nor a successful empty SELECT proves that
    // this actual pricing login is subject to row security.
    const [rls] = await sql`
      select pg_catalog.row_security_active('restricted.quote_terms'::regclass) as active
      from pg_catalog.pg_class where oid = 'restricted.quote_terms'::regclass
        and relrowsecurity and relforcerowsecurity and relowner = 'bproject_migrator'::regrole
        and current_setting('row_security') = 'on'`;
    if (rls?.active !== true) throw new Error();
    await sql`select * from restricted.quote_terms limit 0`;
  }
  stage = role === "bproject_app" ? "coordination row security" : "coordination pricing isolation";
  await checkCoordination(sql, role);
  stage = role === "bproject_app" ? "industry migrations or isolation" : "industry pricing isolation";
  await checkIndustry(sql, role);
  stage = role === "bproject_app" ? "execution migration or isolation" : "execution pricing isolation";
  await checkExecution(sql, role);
  stage = role === "bproject_app" ? "channel migration or isolation" : "channel pricing isolation";
  await checkCommandDomains(sql, role);
}

async function verify(url, role) {
  const db = postgres(url, { max: 1, connect_timeout: 8, onnotice: () => {} });
  try {
    await db.begin("read only", sql => checkSession(sql, role));
  } finally {
    await db.end({ timeout: 2 });
  }
}

let stage = "application login, administrator or plugin";
try {
  await verify(process.env.DATABASE_URL, "bproject_app");
  stage = "pricing login or row security";
  await verify(process.env.BPROJECT_PRICING_DATABASE_URL, "bproject_pricing");
} catch {
  console.error("Runtime preflight failed at " + stage + ".");
  process.exitCode = 1;
}
