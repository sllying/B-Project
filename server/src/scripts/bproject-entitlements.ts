// Loaded only by the private ops wrapper in the production image:
// node --import /app/packages/db/node_modules/tsx/dist/loader.mjs
//   /app/server/src/scripts/bproject-entitlements.ts 3>&2 >/dev/null 2>&1
// The wrapper verifies root, the private TTY, backup and isolated migrator.
// No arguments, defaults from local configuration, input files or app routes.
import { fstatSync, writeSync } from "node:fs";
import { isatty } from "node:tty";
import { pathToFileURL } from "node:url";

function privateSession() {
  const mode = process.env.BPROJECT_PRIVATE_ENTITLEMENTS;
  if (process.argv.length !== 2 || process.platform !== "linux" || process.getuid?.() !== 1000
    || process.env.NODE_ENV !== "production" || process.env.PAPERCLIP_TELEMETRY_DISABLED !== "1"
    || process.env.PAPERCLIP_DEPLOYMENT_MODE !== "authenticated"
    || (mode !== "check" && mode !== "1") || process.env.BPROJECT_CARD_RISK_ENABLED
    || process.env.BPROJECT_PRICING_DATABASE_URL || process.env.BETTER_AUTH_SECRET
    || process.env.PAPERCLIP_SECRETS_MASTER_KEY || process.env.PAPERCLIP_DECISION_SIGNING_SECRET
    || !process.stdin.isTTY || !isatty(3) || isatty(1) || isatty(2)
    || fstatSync(0).rdev !== fstatSync(3).rdev) throw new Error("private session");
  const url = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  if (!url || !/^postgres:\/\/bproject_migrator:[a-f0-9]{64}@db:5432\/bproject$/.test(url)) {
    throw new Error("migration login");
  }
  return { mode, url };
}

function display(text: string) {
  const buffer = Buffer.from(text + "\r\n");
  let written = 0;
  while (written < buffer.length) {
    const n = writeSync(3, buffer, written, buffer.length - written);
    if (!n) throw new Error("terminal");
    written += n;
  }
}

function hiddenLine(prompt: string, limit: number) {
  const input = process.stdin;
  display(prompt);
  return new Promise<string>((resolve, reject) => {
    const bytes = Buffer.alloc(limit);
    let used = 0;
    const timeout = setTimeout(cancel, 120_000);
    function finish() {
      clearTimeout(timeout);
      input.pause();
      input.off("data", read);
      input.off("end", cancel);
      input.off("error", cancel);
      bytes.fill(0);
    }
    function cancel() {
      finish();
      reject(new Error("cancelled"));
    }
    function read(chunk: Buffer) {
      for (let i = 0; i < chunk.length; i++) {
        const b = chunk[i];
        if (b === 10 || b === 13) {
          if (!used || i !== chunk.length - 1) return cancel();
          const line = bytes.toString("ascii", 0, used);
          finish();
          return resolve(line);
        }
        // The entire structured format is ASCII. Abort on control bytes,
        // truncated input or extra lines, including a pasted confirmation.
        if (b < 32 || b > 126 || used === limit) return cancel();
        bytes[used++] = b;
      }
    }
    input.on("data", read);
    input.once("end", cancel);
    input.once("error", cancel);
    input.resume();
  });
}

async function main() {
  const { mode, url } = privateSession();
  process.stdin.setRawMode(true);
  let stage = "load";
  try {
    const { createDb } = await import("@paperclipai/db");
    const { operatorLineLimit } = await import("../services/execution/operator-input.js");
    const { operate } = await import("../services/execution/operator.js");
    const db = createDb(url, { maxConnections: 1, connectTimeoutSeconds: 5, statementTimeoutMs: 15000,
      applicationName: "paperclip-private-entitlements" });
    try {
      stage = "input";
      const line = await hiddenLine(mode === "check"
        ? "Read-only lookup. Enter the original compact JSON (hidden)."
        : "Enter one verified compact JSON record (hidden). No credentials or source documents.", operatorLineLimit);
      stage = mode === "check" ? "lookup" : "preflight";
      const result = await operate(db, line, mode === "check" ? undefined : async (summary, challenge) => {
        stage = "confirmation";
        const answer = await hiddenLine(
          "Rolled back preview. Verify company, action, period, exact amounts and evidence.\r\n" + summary
          + "\r\nTo commit, enter APPLY " + challenge + " followed by a space and the independently approved"
          + " SHA-256 of the input line (lowercase hex, no newline).", 96);
        stage = "commit";
        return answer;
      });
      stage = "receipt";
      display("Operator receipt " + result);
    } finally {
      await db.$client.end({ timeout: 3 });
    }
  } catch {
    // Never print a driver exception, validation issue, SQL, or supplied value.
    display("Not confirmed at " + stage + ". Check the original record in read-only mode before any further action.");
    process.exitCode = 1;
  } finally {
    process.stdin.pause();
    process.stdin.setRawMode(false);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => { process.exitCode = 1; });
}
