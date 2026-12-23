import { describe, expect, it } from "vitest";
import {
  industryLineSchema,
  type IndustryBatch,
  type IndustryDocument,
  type IndustryLine,
} from "@paperclipai/shared";
import {
  assigned, reconciliationCommand, reconciliationDuties, reconciliationIndex, type ReconciliationDraft,
} from "./reconciliation-model";

function document(number: string, position = "1"): IndustryDocument {
  return { system: "REF", number, position, evidence: { source: "SRC-" + number, version: "1" } };
}

function purchase(index = 1): IndustryLine {
  const actor = { actorUserId: "member", createdAt: "2026-01-01T10:00:00Z" };
  return industryLineSchema.parse({
    lineId: crypto.randomUUID(), lineNo: index, lineVersion: 2, originalSku: "A", sku: "B", unit: "pc",
    source: { source: "source", version: "1" }, acceptedQuantity: 20, quantity: 11,
    batchVersion: 1, updatedAt: actor.createdAt, actorUserId: actor.actorUserId, document: document("P" + index),
    outcome: "verified", status: "registered", reason: null, evidence: null, history: [],
    reconciliation: {
      received: 7, outstanding: 4, pending: 5, qualified: 1, rejected: 1,
      arrivals: [
        {
          id: crypto.randomUUID(), ...actor, batchVersion: 2, document: document("A" + index), quantity: 4, pending: 2,
          inspections: [{
            id: crypto.randomUUID(), ...actor, batchVersion: 3, document: document("I" + index), qualified: 1, rejected: 1,
          }],
        },
        {
          id: crypto.randomUUID(), ...actor, batchVersion: 4, document: document("B" + index),
          quantity: 3, pending: 3, inspections: [],
        },
      ],
    },
  });
}

function setup() {
  const line = purchase();
  const lines = [line, purchase(2)];
  const { rows, documents } = reconciliationIndex(lines);
  const batch: Pick<IndustryBatch, "id" | "version" | "quoteId" | "roles" | "assignments" | "lines"> = {
    id: crypto.randomUUID(), quoteId: crypto.randomUUID(), version: 5, roles: ["receive", "inspect"], lines,
    assignments: (["receive", "inspect"] as const).map(role => ({
      role, userId: "member", expiresAt: "2099-01-01T00:00:00Z",
    })),
  };
  const draft: ReconciliationDraft = {
    version: batch.version, quantity: "4", qualified: "1", rejected: "1", document: document("C"),
  };
  const command = (arrivalId: string | null, edit: Partial<ReconciliationDraft> = {}) =>
    reconciliationCommand("member", batch, rows[0], arrivalId, documents, { ...draft, ...edit });
  return { command, line, batch, arrival: line.reconciliation!.arrivals[0] };
}

describe("industry three-way reconciliation", () => {
  it("uses the registered quantity and the selected arrival, never the quote or whole-line capacity", () => {
    const { command, line, batch, arrival } = setup();
    const ref = { quoteId: batch.quoteId, batchId: batch.id, lineId: line.lineId, expectedVersion: 5, document: document("C") };
    expect(command(null)).toEqual({ ...ref, action: "receive", quantity: 4 });
    expect(command(arrival.id)).toEqual({ ...ref, action: "inspect", arrivalId: arrival.id, qualified: 1, rejected: 1 });
    expect(command(arrival.id, { qualified: "0" })).toMatchObject({ qualified: 0, rejected: 1 });
    expect(command(arrival.id, { rejected: "0" })).toMatchObject({ qualified: 1, rejected: 0 });
    expect(command(arrival.id, { qualified: "2" })).toBeTypeOf("string");
    expect(command(batch.lines[1].reconciliation!.arrivals[0].id)).toBeTypeOf("string");
    expect(command(null, { quantity: "5" })).toBeTypeOf("string");
  });

  it("rejects empty, non-integral, signed and zero-total entries", () => {
    const { command, arrival } = setup();
    for (const invalid of ["", " ", "0", "-1", "+1", "1.0", "1e0", "0x1", "2147483648"]) {
      expect(command(null, { quantity: invalid })).toBeTypeOf("string");
      expect(command(arrival.id, { qualified: "0", rejected: invalid })).toBeTypeOf("string");
    }
  });

  it("keeps rejected quantities consumed after split checks, even when the line still has pending units", () => {
    const { line, batch, arrival } = setup();
    arrival.inspections.push({
      ...arrival.inspections[0], id: crypto.randomUUID(), batchVersion: 5, document: document("I3"),
      qualified: 0, rejected: 2,
    });
    arrival.pending = 0;
    const ledger = line.reconciliation!;
    ledger.pending -= 2;
    ledger.rejected += 2;
    const { rows, documents } = reconciliationIndex(batch.lines);
    expect(rows[0].problem).toBeNull();
    const submit = (arrivalId: string | null) => reconciliationCommand("member", batch, rows[0], arrivalId, documents, {
      version: batch.version, quantity: "5", qualified: "1", rejected: "0", document: document("C"),
    });
    expect(submit(null)).toBeTypeOf("string");
    expect(submit(arrival.id)).toBeTypeOf("string");
    expect(submit(ledger.arrivals[1].id)).toMatchObject({ action: "inspect", qualified: 1, rejected: 0 });
  });

  it("checks normalized positions across visible lines per ledger, independent of evidence revision", () => {
    const { command, arrival } = setup();
    const repeated = { ...document("a2", "001"), system: "ref", evidence: { source: "OTHER", version: "2" } };
    expect(command(null, { document: repeated })).toBeTypeOf("string");
    expect(command(arrival.id, { document: repeated })).toMatchObject({ action: "inspect" });
    expect(command(arrival.id, { document: document("i1") })).toBeTypeOf("string");
    expect(command(null, { document: document("A2", "2") })).toMatchObject({ action: "receive" });
  });

  it("requires independent, concrete evidence including earlier manual verification", () => {
    const { command, arrival, line } = setup();
    line.evidence = { source: "CHECK", version: "1" };
    for (const evidence of [line.source, line.document.evidence, line.evidence, { source: "TBD", version: "1" }]) {
      expect(command(null, { document: { ...document("C"), evidence } })).toBeTypeOf("string");
    }
    expect(command(arrival.id, { document: { ...document("C"), evidence: arrival.document.evidence } })).toBeTypeOf("string");
    expect(command(null, { document: document("https://invalid") })).toBeTypeOf("string");
  });

  it("rejects zero-padded copies at each evidence boundary while preserving independent references", () => {
    const { command, line, arrival } = setup();
    line.source = { source: "０\u200b０７", version: "０ １" };
    line.evidence = { source: "Check", version: "000" };
    const proof = (source: string, version: string) => ({ document: { ...document("C"), evidence: { source, version } } });
    for (const id of [null, arrival.id]) {
      expect(command(id, proof("SRC-P1", "01"))).toBeTypeOf("string");
      expect(command(id, proof("7", "1"))).toBeTypeOf("string");
      expect(command(id, proof("CHECK", "0"))).toBeTypeOf("string");
    }
    expect(command(arrival.id, proof("SRC-A1", "001"))).toBeTypeOf("string");
    expect(command(arrival.id, proof("sRc-A1", "002"))).toMatchObject(proof("sRc-A1", "002"));
    expect(command(null, proof("SRC-P01", "01"))).toMatchObject(proof("SRC-P01", "01"));
    expect(command(null, proof("08", "01"))).toMatchObject(proof("08", "01"));
  });

  it("distinguishes an owner's expired, no-longer-selectable and vacant roles without leaking old IDs", () => {
    const { batch } = setup();
    const now = Date.parse("2026-01-01T10:00:00Z");
    batch.roles = [];
    batch.assignments[0].userId = "departed";
    batch.assignments[1].expiresAt = new Date(now).toISOString();
    const names = new Map([["member", "值班员"]]);
    const duties = reconciliationDuties(batch, "owner", names, now);
    expect(duties.follow).toEqual({ status: "vacant" });
    expect(duties.receive).toEqual({ status: "unavailable", expiresAt: batch.assignments[0].expiresAt });
    expect(duties.inspect).toEqual({ status: "expired", expiresAt: new Date(now).toISOString() });
    names.set("departed", " ");
    expect(reconciliationDuties(batch, "owner", names, now).receive).toMatchObject({ name: "未命名成员" });
    names.set("departed", "收货员");
    expect(reconciliationDuties(batch, "owner", names, now).receive).toMatchObject({
      status: "active", name: "收货员", mine: false,
    });
  });

  it("does not infer unavailability from a restricted directory or grant one role through another", () => {
    const { batch, command, arrival } = setup();
    const duties = reconciliationDuties(batch, "member", null);
    expect(duties.follow).toBeNull();
    for (const role of ["receive", "inspect"] as const) {
      expect(duties[role]).toMatchObject({ status: "active", mine: true, name: "本人" });
    }
    expect(reconciliationDuties(batch, "other", null).receive).toBeNull();
    expect(reconciliationDuties(batch, "member", new Map()).receive?.status).toBe("unavailable");
    expect(command(null)).toMatchObject({ action: "receive" });
    expect(command(arrival.id)).toMatchObject({ action: "inspect" });
    batch.roles = ["receive"];
    expect(reconciliationDuties(batch, "member", null).inspect?.status).toBe("unavailable");
    expect(command(arrival.id)).toBeTypeOf("string");
  });

  it("does not retarget a stale draft, substitute another member or fall back to an old assignment", () => {
    const { command, batch, arrival } = setup();
    expect(command(null, { version: 4 })).toBeTypeOf("string");
    expect(assigned(batch, "other", "receive")).toBe(false);
    batch.roles = ["inspect"];
    expect(command(null)).toBeTypeOf("string");
    batch.assignments[1].expiresAt = "2001-01-01T00:00:00Z";
    expect(command(arrival.id)).toBeTypeOf("string");
    batch.roles = ["receive"];
    batch.lines = [];
    expect(command(null)).toBeTypeOf("string");
  });

  it("denies only the inactive role even when the owner is a candidate again under the same ID", () => {
    const { command, batch, arrival } = setup();
    const names = new Map([["member", "经办人"]]);
    batch.assignments[0].inactive = true;
    const duties = reconciliationDuties(batch, "member", names);
    expect(duties.receive).toEqual({ status: "unavailable", expiresAt: batch.assignments[0].expiresAt });
    expect(reconciliationDuties(batch, "owner", names).receive).toEqual(duties.receive);
    expect(duties.inspect).toMatchObject({ status: "active", mine: true });
    expect(assigned(batch, "member", "receive")).toBe(false);
    expect(command(null)).toBeTypeOf("string");
    expect(command(arrival.id)).toMatchObject({ action: "inspect" });
    batch.assignments[1].inactive = true;
    expect(command(arrival.id)).toBeTypeOf("string");
  });

  it("does not restore an inactive follow assignment through another permission or a new candidate entry", () => {
    const { batch } = setup();
    batch.roles.push("follow");
    batch.assignments.push({ ...batch.assignments[0], role: "follow", inactive: true });
    expect(assigned(batch, "member", "follow")).toBe(false);
    const names = new Map([["member", "经办人"]]);
    expect(reconciliationDuties(batch, "owner", names).follow?.status).toBe("unavailable");
    expect(assigned(batch, "member", "receive")).toBe(true);
  });

  it("isolates missing, inconsistent and duplicate evidence without admitting unregistered purchases", () => {
    const one = purchase();
    const two = purchase(2);
    two.reconciliation!.arrivals[0].document = one.reconciliation!.arrivals[0].document;
    const inconsistent = purchase(3);
    inconsistent.reconciliation!.arrivals[1].pending = 2;
    const { rows } = reconciliationIndex([
      one, two, inconsistent, { ...purchase(4), reconciliation: null }, purchase(5),
      { ...purchase(6), status: "unknown" }, { ...purchase(7), status: "failed" },
      { ...purchase(8), outcome: "unknown", evidence: null },
    ]);
    expect(rows.map(row => !!row.problem)).toEqual([true, true, true, true, false, true]);
  });

  it("visits a full 500-line batch in one pass", () => {
    let reads = 0;
    const lines = Array.from({ length: 500 }, (_, i) => {
      const line = purchase(i + 1);
      return { ...line, get reconciliation() {
        if (++reads > 1000) throw new Error("Repeated scan");
        return line.reconciliation;
      } };
    });
    const index = reconciliationIndex(lines);
    expect(index.rows).toHaveLength(500);
    expect(index.documents.receive.size).toBe(1000);
    expect(index.documents.inspect.size).toBe(500);
    expect(reads).toBe(500);
  });
});
