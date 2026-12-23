// From an isolated obj directory run this file after compiling CapWireOffline.exe there.
// This peer exchanges only ephemeral protocol messages over anonymous pipes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify } from "node:crypto";
import { once } from "node:events";
import { resolve } from "node:path";
import { createInterface } from "node:readline";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const text = ({ signature, ...rest }) => Buffer.from(JSON.stringify(rest, (_, value) =>
  value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value));
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const { x, y } = publicKey.export({ format: "jwk" });
const point = Buffer.concat([Buffer.from(x, "base64url"), Buffer.from(y, "base64url")]);
const child = spawn(resolve("CapWireOffline.exe"), [], {
  windowsHide: true, stdio: ["pipe", "pipe", "inherit"], timeout: 15000,
  env: { SystemRoot: process.env.SystemRoot, TEMP: process.cwd(), TMP: process.cwd() },
});
const closed = once(child, "close");
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await lines.next()).value);
function send(message) {
  const signature = sign("sha256", text(message), { key: privateKey, dsaEncoding: "ieee-p1363" });
  child.stdin.write(JSON.stringify({ ...message, signature: signature.toString("base64url") }) + "\n");
}

try {
  const registration = await receive();
  const raw = Buffer.from(registration.devicePublicKey, "base64url");
  assert.equal(raw.length, 64);
  const key = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256",
    x: raw.subarray(0, 32).toString("base64url"), y: raw.subarray(32).toString("base64url") } });
  const check = (m) => assert(verify("sha256", text(m), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(m.signature, "base64url")));
  check(registration);
  assert.equal(registration.kind, "register");
  assert.equal(Buffer.from(registration.pairingCode, "base64url").length, 32);
  assert.equal(Buffer.from(registration.scope, "base64url").length, 32);
  const binding = { protocol: "cap/1", capability: "inspect_csv@1", scope: registration.scope,
    companyId: randomUUID(), bindingId: randomUUID(), generation: 1, deviceFingerprint: hash(raw) };
  send({ ...binding, kind: "pair", origin: "https://work.example", serverPublicKey: point.toString("base64url"),
    registrationHash: hash(text(registration)), issuedAt: Date.now(), expiresAt: Date.now() + 600000 });
  child.stdin.write(hash(point) + "\n");

  const lease = { jobId: randomUUID(), issueId: randomUUID(), cardVersion: 4, fencingToken: 2,
    nonce: randomBytes(32).toString("base64url"), expiresAt: Date.now() + 60000 };
  const seen = new Set();
  async function respond(action, status, changes = {}) {
    const m = await receive();
    check(m);
    assert.equal(m.action, action);
    assert.equal(m.kind, "request");
    assert(!seen.has(m.requestId));
    seen.add(m.requestId);
    assert.deepEqual(m.lease, action === "check" || action === "complete" ? lease : null);
    assert.deepEqual(m.result, action === "complete"
      ? { status: "succeeded", rows: 3, columns: 4, bytes: 11, sha256: hash("") } : null);
    send({ ...binding, kind: "response", status, issuedAt: Date.now(), requestId: m.requestId, requestHash: hash(text(m)),
      lease: status === "confirmed" ? null : lease, ...changes });
  }
  await respond("confirm", "confirmed");
  await respond("poll", "leased");
  for (const change of [{ generation: 2 }, { requestId: randomUUID() }, { requestHash: hash("") },
    { issuedAt: Date.now() - 31000 }, { lease: { ...lease, nonce: randomBytes(32).toString("base64url") } },
    { lease: { ...lease, fencingToken: 3 } }, { lease: { ...lease, cardVersion: 5 } }])
    await respond("check", "leased", change);
  await respond("check", "leased");
  await respond("complete", "accepted", { requestId: randomUUID() });
  await respond("confirm", "confirmed");
  await respond("check", "accepted");
  await respond("check", "accepted");
  await respond("poll", "leased"); // Old nonce and fence cannot become a fresh lease.
  child.stdin.end();
  assert.equal((await closed)[0], 0);
  console.log("cap/1 offline CNG / Node checks passed");
} finally {
  if (child.exitCode === null) child.kill();
}
