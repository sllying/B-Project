import type { Db } from "@paperclipai/db";
import {
  coordinationBoardSchema, coordinationCardDetailSchema, coordinationCommandSchema,
  coordinationIdempotencyKeySchema, coordinationNoteSchema, coordinationWriteResultSchema,
  type CoordinationAction, type CoordinationCommand,
} from "@paperclipai/shared";
import { unprocessable } from "../../errors.js";
import type { Principal } from "../quote-access.js";
import { withCoordination } from "./access.js";
import { bindingsCommand, releaseExpiredDoubles } from "./bindings.js";
import { invisible, type CommandResult, type CoordinationContext } from "./context.js";
import { cardDetail, dashboard } from "./dashboard.js";
import { plansCommand } from "./plans.js";
import { privateCommand, privateNotes } from "./private.js";
import { executeOnce } from "./receipts.js";
import { responsibilityCommand } from "./responsibility.js";

type Handler = (
  ctx: CoordinationContext, command: CoordinationCommand, replay?: CommandResult,
) => Promise<CommandResult | null>;

const dispatch: Record<CoordinationAction, Handler> = {
  bind: bindingsCommand, revokeBinding: bindingsCommand,
  addNote: privateCommand, proposeFact: privateCommand, reviewFact: privateCommand,
  propose: plansCommand, decideProposal: plansCommand, submit: plansCommand, review: plansCommand,
  claim: responsibilityCommand, transfer: responsibilityCommand, acceptTransfer: responsibilityCommand,
  declineTransfer: responsibilityCommand, ask: responsibilityCommand, answer: responsibilityCommand,
  verify: responsibilityCommand, resumeHelp: responsibilityCommand, wait: responsibilityCommand,
  resumeWait: responsibilityCommand, followUp: responsibilityCommand, takeover: responsibilityCommand,
  resume: responsibilityCommand,
};

// Output validation happens inside the transaction. An unexpected internal
// field must fail closed, including on replay and on a successful mutation.
export function coordinationService(db: Db, deployment?: CoordinationContext["deployment"]) {
  return {
    board: (actor: Principal) => withCoordination(db, actor, null, false, async ctx => {
      await releaseExpiredDoubles(ctx);
      return dashboard(ctx);
    }, (board, accessExpiresAt) => coordinationBoardSchema.parse({ ...board, accessExpiresAt }), deployment),
    detail: (actor: Principal, revision: string, issueId: string) =>
      withCoordination(db, actor, revision, false, (ctx) => cardDetail(ctx, issueId),
        (detail, accessExpiresAt) => coordinationCardDetailSchema.parse({ ...detail, accessExpiresAt }), deployment),
    notes: (actor: Principal, revision: string) =>
      withCoordination(db, actor, revision, false, async (ctx) =>
        coordinationNoteSchema.array().parse(await privateNotes(ctx)), undefined, deployment),
    command: (actor: Principal, revision: string, body: unknown, key?: string) =>
      withCoordination(db, actor, revision, true, async (ctx) => {
        const input = coordinationCommandSchema.safeParse(body);
        const token = coordinationIdempotencyKeySchema.safeParse(key);
        if (!token.success) throw unprocessable("请提供有效的操作编号 Idempotency-Key");
        if (!input.success) throw unprocessable("请核对操作类型、必填内容、版本和期限");
        const command = input.data;
        const mutation = ctx.fork();
        const receipt = await executeOnce(mutation, command, token.data, async (replay) => {
          const result = await dispatch[command.action](mutation, command, replay);
          if (!result) throw invisible();
          return result;
        });
        // All command permissions must hold through commit. The returned
        // board independently determines which permissions protect its data.
        mutation.accept(false);
        return { receipt, board: await dashboard(ctx) };
      }, ({ receipt, board }, accessExpiresAt) =>
        coordinationWriteResultSchema.parse({ receipt, board: { ...board, accessExpiresAt } }), deployment),
  };
}
