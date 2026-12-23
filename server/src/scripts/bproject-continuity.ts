// Private ops/bproject only. The wrapper checks the root SSH TTY and release,
// stops writers, verifies backups and starts the isolated migration container.
// Run without arguments, 3>&2 >/dev/null 2>&1. No logging or app imports.
import { fstatSync, statSync, writeSync } from "node:fs";
import { isatty } from "node:tty";
import { pathToFileURL } from "node:url";
import { UnresolvedObligation } from "../services/continuity/obligations.js";

function privateSession() {
  const mode = process.env.BPROJECT_PRIVATE_CONTINUITY;
  const device = fstatSync(0).rdev;
  const sink = statSync("/dev/null").rdev;
  function verify() {
    if (process.argv.length !== 2 || process.platform !== "linux" || process.getuid?.() !== 1000
      || process.env.NODE_ENV !== "production" || process.env.PAPERCLIP_TELEMETRY_DISABLED !== "1"
      || process.env.PAPERCLIP_DEPLOYMENT_MODE !== "authenticated" || process.env.PAPERCLIP_DEPLOYMENT_EXPOSURE !== "private"
      || process.env.BPROJECT_MANUAL_ONLY !== "1" || process.env.BPROJECT_PRIVATE_CONTINUITY !== mode
      || (mode !== "check" && mode !== "1") || Object.keys(process.env).some(key =>
        key.startsWith("BPROJECT_") && key !== "BPROJECT_MANUAL_ONLY" && key !== "BPROJECT_PRIVATE_CONTINUITY")
      || ["DATABASE_MIGRATION_URL", "BETTER_AUTH_SECRET", "PAPERCLIP_SECRETS_MASTER_KEY",
        "PAPERCLIP_SECRETS_MASTER_KEY_FILE", "PAPERCLIP_DECISION_SIGNING_SECRET"].some(key => key in process.env)
      || !process.stdin.isTTY || !process.stdin.readable || process.stdin.readableEnded || process.stdin.destroyed
      || !isatty(0) || !isatty(3) || fstatSync(0).rdev !== device || fstatSync(3).rdev !== device
      || fstatSync(1).rdev !== sink || fstatSync(2).rdev !== sink) throw new Error("private session");
  }
  verify();
  const url = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  if (!url || !/^postgres:\/\/bproject_migrator:[a-f0-9]{64}@db:5432\/bproject$/.test(url)) {
    throw new Error("migration login");
  }
  return { mode, url, assertLive() {
    verify();
    if (!process.stdin.isRaw || process.stdin.readableLength !== 0) throw new Error("terminal");
  } };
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

// Follow the P3 terminal protocol. Reject control characters, CRLF, multiple
// pasted lines and overlong input. Never echo even a partially read record.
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
  const { mode, url, assertLive } = privateSession();
  process.stdin.setRawMode(true);
  let stage = "load";
  try {
    const { createDb } = await import("@paperclipai/db");
    const { operatorLineLimit } = await import("../services/continuity/operator-input.js");
    const { operate } = await import("../services/continuity/operator.js");
    const db = createDb(url, { maxConnections: 1, connectTimeoutSeconds: 5, statementTimeoutMs: 15000,
      applicationName: "paperclip-private-continuity" });
    try {
      assertLive();
      stage = "input";
      const line = await hiddenLine(mode === "check"
        ? "Read-only lookup. Enter the original compact JSON (hidden)."
        : "Verify the signed evidence, independent owner approval and handoff. Enter one compact record (hidden)."
          + " No credentials or source documents.", operatorLineLimit);
      stage = mode === "check" ? "lookup" : "preflight";
      const result = await operate(db, line, {
        assertLive,
        confirm: mode === "check" ? undefined : async (summary, challenge) => {
          stage = "confirmation";
          const answer = await hiddenLine(
            "Preview rolled back. Verify the company, action, identities, evidence and all deadlines.\r\n"
            + summary + "\r\nTo commit, enter APPLY " + challenge + " followed by a space and the independently approved"
            + " SHA-256 of the input line (lowercase hex, no newline).", 96);
          stage = "commit";
          return answer;
        },
      });
      stage = "receipt";
      assertLive();
      display("Continuity receipt " + result);
    } finally {
      await db.$client.end({ timeout: 3 });
    }
  } catch (error) {
    // Errors can include raw SQL, arguments or supplied data. Reveal only a
    // fixed stage and an allowlisted direction for the authorized operator.
    assertLive();
    if (error instanceof UnresolvedObligation) display(error.guidance);
    display("Not confirmed at " + stage + ". Keep stopped. Check the original record before any further action.");
    process.exitCode = 1;
  } finally {
    process.stdin.pause();
    process.stdin.setRawMode(false);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(() => { process.exitCode = 1; });
}
