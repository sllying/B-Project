import { dedicatedDbConnectionStats, withDedicatedDbConnection, type Db } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import type { QuoteTx } from "../../quote-access.js";
import type { BprojectSlackCommand } from "../slack/bproject-command.js";

type Outcome = "accepted" | "rejected" | "unavailable";
const digest = /^[0-9a-f]{64}$/;
const signatureWindowMs = 300_000;
const maxCommandMs = 2500;

function unavailable() {
  return new Error("Command unavailable");
}

// Verification and admission share the original request deadline. Neither
// transaction has a board session, a delegated user or authority to run an Agent.
export async function withBprojectCommandDeadline<T>(
  db: Db, deadlineMs: number, run: (tx: QuoteTx, remaining: () => number) => Promise<T>,
): Promise<T> {
  const now = Date.now();
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= now) throw unavailable();
  const deadline = Math.min(deadlineMs, now + maxCommandMs);
  let expired = false;
  function remaining() {
    const ms = deadline - Date.now();
    if (expired || ms <= 0) throw unavailable();
    return ms;
  }

  // Admission takes a slot synchronously. Do not join the normal 30s wait
  // or bypass the limit, and never close the shared application pool.
  const slots = dedicatedDbConnectionStats(db);
  if (!slots || slots.waiting || slots.inUse >= slots.limit) throw unavailable();
  try {
    const result = await withDedicatedDbConnection(db, async connection => {
      // Include connection establishment and BEGIN. A timeout must also stop
      // the driver and fence continuations that resume after the caller left.
      const waitMs = remaining();
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          void connection.$client.end({ timeout: 0 }).catch(() => undefined);
          reject(unavailable());
        }, waitMs);
      });
      try {
        const transaction = connection.transaction(async tx => {
          const budget = String(remaining());
          const [role] = await tx.execute<{ trusted: boolean }>(sql`
            select current_user = 'bproject_app' and not (rolsuper or rolbypassrls) as trusted,
              set_config('lock_timeout', '250ms', true),
              set_config('statement_timeout', ${budget}, true),
              set_config('idle_in_transaction_session_timeout', ${budget}, true)
            from pg_roles where rolname = current_user
          `);
          if (role?.trusted !== true) throw unavailable();
          remaining();
          const value = await run(tx, remaining);
          remaining();
          return value;
        }, { isolationLevel: "read committed" });
        return await Promise.race([transaction, timeout]);
      } finally {
        clearTimeout(timer!);
      }
    });
    remaining();
    return result;
  } catch {
    // Driver errors can contain parameters. A lost COMMIT response is
    // ambiguous, so never retry here or claim successful receipt.
    throw unavailable();
  }
}

// Only the signature-verifying adapter supplies this normalized input.
export async function acceptBprojectSlackCommand(db: Db, input: BprojectSlackCommand): Promise<Outcome> {
  try {
    const { companyId, fingerprint, channelHash, userHash, triggerHash, requestHash, kind, revalidate } = input;
    const nonceHash = kind === "bind" ? input.nonceHash : null;
    if ((kind !== "bind" && kind !== "todo") ||
        ![fingerprint, channelHash, userHash, triggerHash, requestHash].every(hash => digest.test(hash)) ||
        (kind === "bind" && !digest.test(input.nonceHash))) return "rejected";

    const now = Date.now();
    const signedAt = input.signedAt.getTime();
    const expiresAt = input.expiresAt.getTime();
    if (!Number.isFinite(signedAt) || Math.abs(now - signedAt) >= signatureWindowMs ||
        !Number.isFinite(expiresAt) || expiresAt <= now) return "rejected";
    if (!Number.isSafeInteger(input.deadlineMs) || input.deadlineMs <= now) return "unavailable";
    const deadline = Math.min(input.deadlineMs, now + maxCommandMs, expiresAt, signedAt + signatureWindowMs);
    const cutoff = new Date(deadline).toISOString();

    return await withBprojectCommandDeadline<Outcome>(db, deadline, async (tx, remaining) => {
      // Keep the company and the installation's exact native secret version
      // locked while the restricted function locks the trigger, channel,
      // binding and current human membership generations.
      const [company] = await tx.execute(sql`
        select 1 from public.companies where id = ${companyId}::uuid and status = 'active' for share
      `);
      remaining();
      if (!company || (await revalidate(tx)) !== true) return "rejected";
      await tx.execute(sql`
        select set_config('statement_timeout', ${String(remaining())}, true),
          set_config('bproject.slack_command_deadline', ${cutoff}, true)
      `);
      remaining();
      const [receipt] = await tx.execute<{ accepted: boolean }>(sql`
        select channels.accept_slack(
          ${companyId}::uuid, ${fingerprint}, ${channelHash}, ${userHash}, ${triggerHash}, ${requestHash},
          ${kind}, ${nonceHash}::text, ${new Date(signedAt).toISOString()}::timestamptz,
          ${new Date(expiresAt).toISOString()}::timestamptz
        ) as accepted
      `);
      // A refusal can itself reserve a trigger. Commit it silently, just
      // like a replay. Only a confirmed first acceptance permits a reply.
      if (receipt?.accepted === false) return "rejected";
      if (receipt?.accepted !== true) throw unavailable();
      // The deferred receipt constraint checks again at COMMIT.
      remaining();
      const [clock] = await tx.execute<{ timely: boolean }>(sql`
        select clock_timestamp() < ${cutoff}::timestamptz as timely
      `);
      if (clock?.timely !== true) throw unavailable();
      return "accepted";
    });
  } catch {
    return "unavailable";
  }
}
