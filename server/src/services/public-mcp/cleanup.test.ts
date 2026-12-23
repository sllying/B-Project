import { randomUUID } from "node:crypto";
import { getTableColumns } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pg-proxy";
import { mcpAttachmentUploads, mcpOauthClients, type Db } from "@paperclipai/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StorageService } from "../../storage/types.js";
import { createPublicMcpOAuth, DEVICE_GRANT, publicMcpConfig, type McpPrincipal } from "./oauth.js";
import { createPublicMcpEvents } from "./events.js";
import { createPublicMcpTransfers } from "./file-transfers.js";

vi.mock("./client-mirror-mutations.js", () => ({ prepareMcpClientMutation: async () => {}, recordMcpClientChange: async () => {} }));
vi.mock("./device-cutover.js", () => ({ requiresMcpDeviceBroker: async () => false }));
vi.mock("../issues.js", () => ({ issueService: () => ({}) }));
vi.mock("./event-webhooks.js", async importOriginal => ({
  ...await importOriginal<typeof import("./event-webhooks.js")>(), signingKey: () => {},
}));

const config = publicMcpConfig({ PAPERCLIP_PUBLIC_URL: "http://127.0.0.1:3100" })!;
const redirect = config.origin + "/callback";
const companyId = randomUUID(), taskId = randomUUID();
const principal = {
  grant: { companyId, id: randomUUID(), purpose: "personal", scopes: ["paperclip:read", "paperclip:write"] },
  actor: { type: "board", source: "mcp_oauth" },
} as McpPrincipal;
const api = async () => ({ companyId });

// Capture the service's actual Drizzle statements. No database, file or callback.
function fixture(manual: boolean, uploads: Record<string, unknown>[] = [], unlocked: string[] = []) {
  vi.stubEnv("BPROJECT_MANUAL_ONLY", manual ? "1" : "0");
  const statements: string[] = [];
  const proxy = drizzle(async raw => {
    const query = raw.replaceAll('"', "").replace(/\s+/g, " ").toLowerCase();
    statements.push(query);
    if (query.startsWith("select count(")) {
      if (query.includes("from mcp_attachment_uploads")) return { rows: [[100]] };
      return { rows: [[0, 0, 0, 0]] };
    }
    if (query.startsWith("select ") && query.includes(" from mcp_oauth_clients ")) {
      const client: Record<string, unknown> = {
        id: "local", redirectUris: [redirect], grantTypes: ["authorization_code", DEVICE_GRANT],
      };
      return { rows: [Object.keys(getTableColumns(mcpOauthClients)).map(key => client[key] ?? null)] };
    }
    if (query.includes("from mcp_attachment_uploads") && query.includes("skip locked")) {
      return { rows: uploads.map(row => Object.keys(getTableColumns(mcpAttachmentUploads)).map(key => row[key] ?? null)) };
    }
    if (query.includes("for key share")) return { rows: unlocked.map(id => [id]) };
    // Reach the verification quota, then stop before reserving any external work.
    if (query.startsWith("select ") && query.includes(" from mcp_event_admissions") && !query.includes("finished_at is null")) {
      return { rows: Array.from({ length: 32 }, () => []) };
    }
    return { rows: [] };
  });
  const db = Object.assign(proxy, { transaction: (work: (tx: typeof proxy) => unknown) => work(proxy) }) as unknown as Db;
  const oauth = createPublicMcpOAuth(db, config);
  return { db, oauth, statements };
}

afterEach(() => vi.unstubAllEnvs());

describe("public MCP cleanup after company closure", () => {
  it.each([true, false])("preserves both OAuth owners and every client reference (manual=%s)", async manual => {
    const { oauth, statements } = fixture(manual);
    await oauth.register({ client_name: "local", redirect_uris: [redirect] });
    await oauth.authorize({ client_id: "local", resource: config.resource, response_type: "code",
      redirect_uri: redirect, code_challenge_method: "S256", code_challenge: "a".repeat(43) });
    await oauth.deviceAuthorize({ client_id: "local", resource: config.resource });
    const parent = statements.find(s => s.startsWith("delete from mcp_oauth_clients"))!;
    for (const table of ["mcp_oauth_grants", "mcp_oauth_requests", "mcp_oauth_device_requests"]) {
      expect(parent).toContain(`not exists (select id from ${table} where ${table}.client_id = mcp_oauth_clients.id)`);
    }
    expect(parent).not.toContain("is_closed");
    const registration = statements.find(s => s.startsWith("select count(") && s.includes(" from mcp_oauth_clients"))!;
    expect(registration.includes("mcp_oauth_clients.created_at >=")).toBe(manual);
    for (const table of ["mcp_oauth_requests", "mcp_oauth_device_requests"]) {
      const deletes = statements.filter(s => s.startsWith("delete from " + table));
      expect(deletes).toHaveLength(2);
      for (const query of deletes) {
        expect(query).toContain("expires_at <");
        if (!manual) continue;
        expect(query).toContain(`${table}.requested_company_id is null or continuity.is_closed(${table}.requested_company_id) is false`);
        expect(query).toContain(`${table}.requested_company_id) is false) and (${table}.grant_id is null or exists`);
        expect(query).toContain(`mcp_oauth_grants.id = ${table}.grant_id`);
        expect(query).toContain("continuity.is_closed(mcp_oauth_grants.company_id) is false");
        expect(query).not.toContain("revoked_at");
      }
      expect(registration.includes(`${table}.expires_at >=`)).toBe(manual);
      const count = statements.find(s => s.startsWith("select count(") && s !== registration && s.includes(" from " + table))!;
      if (manual) expect(count).toContain("continuity.is_closed");
    }
    if (!manual) expect(statements.join(" ")).not.toContain("continuity.");
  });

  it.each([true, false])("scopes reservation, quota, cascades and background maintenance (manual=%s)", async manual => {
    const { db, oauth, statements } = fixture(manual);
    const events = createPublicMcpEvents(db, oauth, api, { cloudOrigin: "", fetch: async () => { throw new Error("unexpected callback"); } });
    await expect(events.subscribe(principal, { name: "paperclip.task.status_changed", arguments: { companyId, taskId },
      delivery: { mode: "webhook", url: "https://example.invalid", secret: "unused" } })).rejects.toThrow("verification capacity");
    await events.tick();
    for (const table of ["mcp_event_admissions", "mcp_event_subscriptions"]) {
      const queries = statements.filter(s => s.includes("from " + table));
      expect(queries.filter(s => s.startsWith("delete"))).toHaveLength(2);
      for (const query of queries) expect(query.includes(`continuity.is_closed(${table}.company_id)`)).toBe(manual);
    }
    expect(statements.some(s => s.includes("expires_at <=") && s.includes("stopped_at is not null"))).toBe(true);
    expect(statements.some(s => s.startsWith("delete from mcp_event_subscriptions") && s.includes("expires_at < "))).toBe(true);
  });

  it.each([true, false])("checks ownership before touching abandoned storage (manual=%s)", async manual => {
    const owners = [randomUUID(), companyId];
    const uploads = owners.map(companyId => {
      const id = randomUUID();
      return { id, companyId, objectKey: `${companyId}/mcp-transfers/${id}` };
    });
    const { db, oauth, statements } = fixture(manual, uploads, [companyId]);
    const deleteObject = vi.fn(), headObject = vi.fn(async () => ({ exists: false }));
    const storage = { provider: "local_disk", deleteObject, headObject } as unknown as StorageService;
    const transfers = createPublicMcpTransfers(db, oauth, api, storage);
    await expect(transfers.getUploadUrl(principal, { companyId, taskId, requestId: randomUUID(),
      filename: "file.txt", byteSize: 1, contentType: "text/plain", sha256: "0".repeat(64) })).rejects.toThrow("Too many pending");
    for (const table of ["mcp_file_tickets", "mcp_attachment_uploads"]) {
      const sweep = statements.find(s => s.includes("from " + table) && s.includes("expires_at <"))!;
      expect(sweep.includes(`continuity.is_closed(${table}.company_id)`)).toBe(manual);
    }
    const expected = (manual ? uploads.slice(1) : uploads).map(row => [row.companyId, row.objectKey]);
    const fence = statements.find(s => s.includes("for key share"));
    if (manual) expect(fence).toContain("for key share skip locked) locked where (locked.id is null or continuity.is_closed(locked.id) is false)");
    else expect(fence).toBeUndefined();
    expect(deleteObject.mock.calls).toEqual(expected);
    expect(headObject.mock.calls).toEqual(expected);
    const updates = statements.filter(s => s.startsWith("update mcp_attachment_uploads"));
    expect(updates).toHaveLength(expected.length);
    for (const update of updates) expect(update.includes("continuity.is_closed(mcp_attachment_uploads.company_id)")).toBe(manual);
  });
});
