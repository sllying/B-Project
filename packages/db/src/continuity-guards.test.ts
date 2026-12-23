import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Offline safety checks for the stopped-writer migration. Ordinary Paperclip
// databases deliberately do not have the private roles or tenant triggers.
const sql = readFileSync(new URL("./migrations/0529_continuity.sql", import.meta.url), "utf8")
  .replace(/--[^\n]*/g, "").replace(/\s+/g, " ");
const verify = sql.split("$verify$")[1]!;
const guard = sql.split("$guard$")[1]!;
const imageTables = "'environment_custom_image_setup_sessions', 'environment_custom_image_templates'";
const images = guard.split(`ELSIF TG_TABLE_NAME IN (${imageTables}) THEN`)[1]?.split("ELSIF")[0] ?? "";

describe("continuity write guards", () => {
  it("uses a fresh snapshot after draining writers and one cutover for all history checks", () => {
    expect(verify).toContain("current_setting('transaction_isolation') <> 'read committed'");
    const cutover = verify.split("NEW.created_at := clock_timestamp();");
    expect(cutover).toHaveLength(2);
    const [before = "", checks = ""] = cutover;
    expect(before).toMatch(/FROM public\.companies [^;]* FOR UPDATE; .*UPDATE public\.companies /);
    expect(before).toContain("NOT row_security_active(rel)");
    expect(before).toContain("p.polroles = ARRAY[current_user::regrole::oid]");
    expect(before).toContain("pg_get_expr(p.polqual, p.polrelid) = 'true'");
    expect(before).toContain("NOT p.polpermissive AND p.polcmd IN ('*','r')");
    expect(before).toContain("'metering.subscriptions'");
    expect(checks).toMatch(/^ IF TG_TABLE_NAME = 'closures' THEN IF EXISTS /);
    expect(checks).not.toMatch(/(?:clock|statement|transaction)_timestamp|now\(\)|FOR (?:SHARE|UPDATE)/i);
    const live = "expires_at > NEW.created_at AND (revoked_at IS NULL OR revoked_at > NEW.created_at)";
    const blockers = {
      "devices.bindings": live,
      "devices.jobs": "(status IN ('waiting','leased') OR lease_expires_at IS NOT NULL)",
      "channels.slack_groups": live,
      "channels.slack_bindings": live,
      "assistant_handoffs.handoffs": "status NOT IN ('rejected','revoked') AND expires_at > NEW.created_at",
      "metering.effects": "(settlement = 'held' OR status IN ('running','unknown') " +
        "OR (status IN ('requested','approved') AND expires_at > NEW.created_at))",
      "metering.ledger": "created_at > NEW.created_at",
      "metering.operations": "created_at > NEW.created_at",
    };
    const predicates = Object.entries(blockers).map(([table, condition]) => {
      expect(before).toContain(`'${table}'`);
      return `EXISTS (SELECT FROM ${table} WHERE company_id = NEW.company_id AND ${condition})`;
    });
    expect(checks).toContain(predicates.join(" OR "));
    expect(checks).toMatch(/THEN RAISE EXCEPTION .* ERRCODE = '42501'; END IF; END IF; RETURN NEW;/);
  });

  it("resolves both template links through the creating agent, including moves and removals", () => {
    const setup = images.split(" ELSE ")[0]!;
    expect(setup).toContain("SELECT a.company_id FROM public.environment_custom_image_templates t " +
      "JOIN public.agents a ON a.id = t.created_by_agent_id WHERE t.id IN (");
    for (const side of ["OLD", "NEW"]) {
      for (const column of ["environment_lease_id", "started_by_agent_id", "template_id", "promoted_template_id"]) {
        expect(setup).toContain(`${side}.${column}`);
      }
    }
  });

  it("checks each written image row's own RPC scope independently of its agent, lease and template references", () => {
    expect(guard).toContain(`IF TG_TABLE_NAME IN (${imageTables}, 'plugin_state', 'plugin_entities') THEN scope_whitespace :=`);
    expect(images).toContain("IF TG_TABLE_NAME = 'environment_custom_image_setup_sessions' THEN");
    expect(images).toContain("ELSE tenants := ARRAY(SELECT company_id FROM public.agents " +
      "WHERE id IN (OLD.created_by_agent_id, NEW.created_by_agent_id)); END IF;");
    expect(images).not.toContain("t.metadata");
    const rpc = images.split("END IF; tenants := tenants || ARRAY(")[1] ?? "";
    expect(rpc).toContain("CASE WHEN pg_input_is_valid(rpc.id, 'uuid') THEN rpc.id::uuid END");
    for (const side of ["OLD", "NEW"]) {
      expect(rpc).toContain(`CASE WHEN jsonb_typeof(${side}.metadata->'setupRpcCompanyId') = 'string' ` +
        `THEN btrim(${side}.metadata->>'setupRpcCompanyId', scope_whitespace) END`);
    }
  });

  it("skips only the shared runtime's usage stamp without writing to a closed template", () => {
    const closed = guard.split("IF EXISTS (SELECT FROM continuity.closures c WHERE c.company_id = ANY(tenants)) THEN")[1] ?? "";
    expect(closed).toContain("TG_TABLE_NAME = 'environment_custom_image_templates' AND TG_OP = 'UPDATE' THEN " +
      "IF NEW.last_used_at = NEW.updated_at AND NEW.last_used_at IS DISTINCT FROM OLD.last_used_at THEN " +
      "NEW.last_used_at := OLD.last_used_at; NEW.updated_at := OLD.updated_at; " +
      "IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;");
    expect(closed).toContain("RAISE EXCEPTION 'Company is read-only' USING ERRCODE = '42501'");
  });
});
