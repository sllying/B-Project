import { agents, type Db } from "@paperclipai/db";
import { and, eq, inArray } from "drizzle-orm";
import { conflict } from "../../../errors.js";
import { agentRecordQueries } from "../../../lib/agent-records.js";
import { ordinaryAgent, retainedBindingConflict } from "../../../lib/ordinary-agent.js";
import { readBuiltInAgentMarker } from "../../../lib/built-in-agent-metadata.js";
import { assertAgentPurgeAllowed } from "../domain/policy.js";
import type { LifecycleEffects } from "./effects.js";

export async function purgeAgent(db: Db, effects: LifecycleEffects, id: string) {
  const { getById, normalizeAgentRow } = agentRecordQueries(db);
  const existing = await getById(id);
  if (!existing) return null;
  return effects.transaction(db, existing.companyId, async tx => {
    const [agent] = await tx.select().from(agents).where(and(eq(agents.id, id), ordinaryAgent())).for("update");
    if (!agent) return null;
    const marker = readBuiltInAgentMarker(agent.metadata);
    if (marker) throw conflict("Built-in agents cannot be deleted; pause them instead", {
      code: "built_in_agent_undeletable", key: marker.key, featureKeys: marker.featureKeys,
    });
    assertAgentPurgeAllowed(agent);
    await effects.deleteDependencies(tx, agent.companyId, id);
    const [deleted] = await tx.delete(agents).where(and(
      eq(agents.id, id), inArray(agents.lifecycleState, ["terminated", "rejected"]),
    )).returning().catch((error: unknown) => {
      // The application role may not see an issue-scoped grant through RLS.
      // The composite FK still protects it. Abort the whole cleanup transaction.
      let cause = error;
      for (let depth = 0; cause && typeof cause === "object" && depth < 4; depth++) {
        const pg = cause as { code?: string; constraint_name?: string; constraint?: string; cause?: unknown };
        if (pg.code === "23503" &&
          (pg.constraint_name ?? pg.constraint) === "bindings_company_id_agent_id_agents_company_id_id_fk") {
          throw retainedBindingConflict();
        }
        cause = pg.cause;
      }
      throw error;
    });
    return deleted ? normalizeAgentRow(deleted) : null;
  });
}
