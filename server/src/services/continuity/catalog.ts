import { isDeepStrictEqual } from "node:util";
import {
  continuityCatalogInputSchema, continuityCatalogSchema,
  type ContinuityCatalog, type ContinuityCatalogInput,
} from "@paperclipai/shared";
import { badRequest } from "../../errors.js";
import { changedSelection, readContinuity } from "./access.js";
import type { ContinuityContext, ContinuityRequest } from "./context.js";
import { issueCatalog } from "./issues.js";
import { ledgerCatalog } from "./ledger.js";
import { skillCatalog } from "./skills.js";

const catalogs = { issue: issueCatalog, ledger: ledgerCatalog, skill: skillCatalog };

export async function catalog(request: ContinuityRequest, body: ContinuityCatalogInput): Promise<ContinuityCatalog> {
  const parsed = continuityCatalogInputSchema.safeParse(body);
  if (!parsed.success) throw badRequest("请核对目录类别和分页游标。");
  const input = parsed.data;
  const page = async (ctx: ContinuityContext) => {
    const { items, nextCursor } = await catalogs[input.kind](ctx, input);
    if (nextCursor !== null && nextCursor === input.cursor) throw changedSelection();
    return { items, nextCursor };
  };
  return readContinuity(request, "catalog", page,
    ({ viewer, data }) => continuityCatalogSchema.parse({ ...viewer, kind: input.kind, ...data }),
    async (ctx, data) => {
      if (!isDeepStrictEqual(await page(ctx), data)) throw changedSelection();
    });
}
