// Use the native src/migrate.ts sequence with the dedicated external DSN.
// Only fd 3 reaches the operator. Never relay driver messages, SQL or values.
import { readFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

// The native inspector can fall back to timestamps or IDs and the migrator
// can reconcile history. Reject divergent or unknown history before any DDL.
async function checkHistory(state) {
  const dir = "/app/packages/db/src/migrations/";
  const { entries } = JSON.parse(readFileSync(dir + "meta/_journal.json", "utf8"));
  const files = entries.map(({ tag }) => tag + ".sql");
  const approved = [
    "0522_careless_kang.sql", "0523_industry.sql", "0524_execution.sql", "0525_slack_channel.sql", "0526_devices.sql",
    "0527_assistant_handoffs.sql", "0528_knowledge.sql", "0529_continuity.sql",
  ];
  const available = new Set(state.availableMigrations);
  if (files.length !== 528 || new Set(files).size !== files.length || files.length !== available.size ||
      files.some(name => !available.has(name)) || approved.some((name, i) => files.at(i - approved.length) !== name)) {
    throw new Error();
  }
  // A complete prefix is the only supported upgrade source. No holes,
  // timestamp substitutions or reconciling an unjournalled existing DB.
  const pending = state.pendingMigrations ?? [];
  if (state.reason === "no-migration-journal-non-empty-db" ||
      state.journalEntryCount !== state.appliedMigrations.length ||
      files.length !== state.journalEntryCount + pending.length ||
      state.appliedMigrations.some((name, i) => name !== files[i]) ||
      pending.some((name, i) => name !== files[state.journalEntryCount + i])) throw new Error();
  if (state.reason === "no-migration-journal-empty-db") return;
  const postgres = createRequire("/app/packages/db/package.json")("postgres");
  const sql = postgres(url, { max: 1, connect_timeout: 8, onnotice: () => {} });
  try {
    const rows = await sql`select hash from drizzle.__drizzle_migrations order by id`;
    if (rows.length !== state.journalEntryCount || rows.length !== state.appliedMigrations.length ||
        rows.some(({ hash }, i) => files[i] !== state.appliedMigrations[i] ||
          hash !== createHash("sha256").update(readFileSync(dir + files[i], "utf8")).digest("hex"))) {
      throw new Error();
    }
  } finally {
    await sql.end({ timeout: 2 });
  }
}

const url = process.env.DATABASE_URL;
let stage = "load";
let db;
try {
  db = await import("/app/packages/db/src/client.ts");
  stage = "inspect";
  const before = await db.inspectMigrations(url);
  stage = "history";
  await checkHistory(before);
  if (before.status !== "upToDate") {
    stage = "apply";
    await db.applyPendingMigrations(url);
    stage = "verify";
    const after = await db.inspectMigrations(url);
    if (after.status !== "upToDate") throw new Error();
    await checkHistory(after);
  }
} catch (error) {
  process.exitCode = 1;
  const code = error?.name === "PostgresError" && typeof error.code === "string" &&
    /^[0-9A-Z]{5}$/.test(error.code) ? error.code : "unknown";
  let pending = "unknown";
  if (stage === "apply" || stage === "verify") {
    // Native batches can roll back more than one file. Report only the
    // first still pending number from a fresh read of the migration journal.
    try {
      const state = await db.inspectMigrations(url);
      pending = /^([0-9]{4})_/.exec(state.pendingMigrations?.[0])?.[1] ?? "unknown";
    } catch { /* Preserve the original stage and SQLSTATE. */ }
  }
  writeSync(3, `Migration failed stage=${stage} first_pending=${pending} SQLSTATE=${code}\n`);
}
