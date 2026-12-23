import { agents, coordinationBindings, type Db } from "@paperclipai/db";
import { and, eq, ne, not, or, sql, type SQLWrapper } from "drizzle-orm";
import { deriveAgentUrlKey } from "@paperclipai/shared";
import { conflict, notFound } from "../errors.js";

// Native readers usually run outside a coordination session. Keep the durable
// marker on the agent itself, and check the original grant wherever RLS permits
// it. Neither expiry nor revocation turns a private double into a native agent.
export function ordinaryAgent(agent: { metadata: SQLWrapper; companyId: SQLWrapper; id: SQLWrapper } = agents) {
  return sql`(${agent.metadata} -> 'puqiDouble' is distinct from 'true'::jsonb and not exists (
    select 1 from ${coordinationBindings} d where d.company_id = ${agent.companyId}
      and d.id = ${agent.id} and d.agent_id = ${agent.id}
  ))`;
}

export async function isDedicatedAgent(db: Pick<Db, "select">, id: string) {
  const [row] = await db.select({ id: agents.id }).from(agents).where(and(
    eq(agents.id, id), not(ordinaryAgent()),
  )).limit(1);
  return !!row;
}

// Both connection flows create an agent on a miss. Simply filtering a
// reserved name out of the lookup would silently issue a new credential.
export async function assertConnectableName(db: Pick<Db, "select">, companyId: string, name: string) {
  const target = name.trim().toLowerCase();
  // Termination releases the name and URL key, never the identity itself.
  const reserved = await db.select({ id: agents.id, name: agents.name }).from(agents)
    .where(and(eq(agents.companyId, companyId), not(ordinaryAgent()),
      or(ne(agents.status, "terminated"), sql`${agents.id}::text = ${target}`)));
  if (reserved.some(row => row.id === target)) throw notFound("Agent not found");
  const matches = (row: { name: string; id: string }) =>
    row.name.trim().toLowerCase() === target || deriveAgentUrlKey(row.name, row.id) === target;
  if (!reserved.some(matches)) return;
  // An existing ordinary agent may share a display name with a private grant.
  const visible = await db.select({ id: agents.id, name: agents.name }).from(agents)
    .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated"), ordinaryAgent()));
  if (!visible.some(matches)) throw notFound("Agent not found");
}

export function retainedBindingConflict() {
  return conflict("Coordination history requires this agent record. Keep the agent terminated instead of deleting it.", {
    code: "agent_coordination_history_retained",
  });
}
