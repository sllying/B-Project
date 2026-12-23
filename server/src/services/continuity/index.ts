import { isDeepStrictEqual } from "node:util";
import type { Db } from "@paperclipai/db";
import {
  continuityBoardSchema, type ContinuityBoard, type ContinuityCatalogInput, type ContinuitySnapshotInput,
} from "@paperclipai/shared";
import type { StorageService } from "../../storage/types.js";
import type { Principal } from "../quote-access.js";
import { changedSelection, readContinuity } from "./access.js";
import { catalog } from "./catalog.js";
import type { ContinuityContext } from "./context.js";
import { ledgerSummary } from "./ledger.js";
import { snapshotForDelivery } from "./snapshot.js";

function summary(ctx: ContinuityContext) {
  return ctx.role === "owner" ? ledgerSummary(ctx) : Promise.resolve(null);
}

export function continuityService(db: Db, storage: StorageService) {
  // The HTTP admission slot covers both assembly and the subsequent send.
  function deliver(actor: Principal, revision: string, input: ContinuitySnapshotInput, signal?: AbortSignal) {
    return snapshotForDelivery({ db, storage, actor, revision, signal }, input);
  }

  return {
    board: (actor: Principal, revision: string, signal?: AbortSignal): Promise<ContinuityBoard> =>
      readContinuity({ db, storage, actor, revision, signal }, "board", summary,
        ({ viewer, policy, asOf, canExport, data }) =>
          continuityBoardSchema.parse({ ...viewer, policy, asOf: new Date(asOf).toISOString(), canExport, ledger: data }),
        async (ctx, data) => {
          if (!isDeepStrictEqual(await summary(ctx), data)) throw changedSelection();
        }),
    catalog: (actor: Principal, revision: string, input: ContinuityCatalogInput, signal?: AbortSignal) =>
      catalog({ db, storage, actor, revision, signal }, input),
    snapshot: async (actor: Principal, revision: string, input: ContinuitySnapshotInput, signal?: AbortSignal) =>
      (await deliver(actor, revision, input, signal)).value,
    snapshotForDelivery: deliver,
  };
}
