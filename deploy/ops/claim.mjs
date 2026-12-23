// Run only with 'compose run' and HOST=127.0.0.1. No credential in argv,
// environment, URL, a temporary file or the parent process's log.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { request } from "node:http";
import { addAbortSignal } from "node:stream";
import { text } from "node:stream/consumers";
import { setTimeout as delay } from "node:timers/promises";

const mode = process.argv[2];
const origin = "http://127.0.0.1:17127";
if (process.env.HOST !== "127.0.0.1" || process.env.PAPERCLIP_BIND !== "loopback" ||
    process.env.PAPERCLIP_PUBLIC_URL !== origin ||
    process.env.PUQI_WORKSPACE !== "1" || process.env.BPROJECT_MANUAL_ONLY !== "1" ||
    process.env.PAPERCLIP_AUTH_DISABLE_SIGN_UP !== "false" ||
    process.env.BPROJECT_PRIVATE_CLAIM !== (mode === "enroll" ? undefined : "1") ||
    !["enroll", "signup"].includes(mode)) process.exit(2);

const cookies = new Map();
function updateCookies(headers) {
  for (const header of headers ?? []) {
    const [pair, ...attributes] = header.split(";");
    const equals = pair.indexOf("=");
    if (equals < 1) continue;
    const key = pair.slice(0, equals).trim();
    const value = pair.slice(equals + 1).trim();
    const age = attributes.find(part => /^\s*max-age=/i.test(part));
    const expires = attributes.find(part => /^\s*expires=/i.test(part));
    const expired = age ? Number(age.split("=")[1]) <= 0 : expires && Date.parse(expires.split("=")[1]) <= Date.now();
    if (!value || expired) cookies.delete(key);
    else cookies.set(key, value);
  }
}

const interrupted = new AbortController();
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM", "SIGQUIT"]) {
  process.on(signal, () => {
    process.exitCode = 1;
    interrupted.abort();
  });
}

function api(path, body, signal = interrupted.signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const cookie = Array.from(cookies, ([key, value]) => key + "=" + value).join("; ");
    const req = request({
      host: "127.0.0.1", port: 17127, path, method: body ? "POST" : "GET",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { Host: new URL(origin).host, Origin: origin, "Content-Type": "application/json",
        ...(cookie ? { Cookie: cookie } : {}) },
    }, res => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", chunk => { data += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        updateCookies(res.headers["set-cookie"]);
        if (path === "/api/auth/get-session" && res.statusCode === 401) return resolve(null);
        if (res.statusCode < 200 || res.statusCode >= 300) return reject(new Error("request rejected"));
        try { resolve(JSON.parse(data)); } catch { reject(new Error("invalid response")); }
      });
    });
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

function requireHealth(health, state) {
  if (health?.status !== "ok" || health.deploymentMode !== "authenticated" ||
      health.deploymentExposure !== "private" || health.bootstrapStatus !== state ||
      health.puqiWorkspace !== true || health.bprojectCompanyControls !== true ||
      health.bootstrapInviteActive !== false || health.signUpDisabled !== false) {
    throw new Error();
  }
}

const child = spawn(process.execPath, ["server/dist-runtime/index.mjs"], { stdio: "ignore" });
const stopped = once(child, "exit").catch(() => interrupted.abort());
let stage = "private startup";
try {
  const deadline = Date.now() + 150000;
  let health;
  while (Date.now() < deadline && child.exitCode === null && !child.signalCode) {
    health = await api("/api/health").catch(() => null);
    if (health?.status === "ok") break;
    await delay(1000, undefined, { signal: interrupted.signal });
  }
  requireHealth(health, mode === "enroll" ? "ready" : "bootstrap_pending");
  stage = "Better Auth " + mode;
  const input = await text(addAbortSignal(interrupted.signal, process.stdin));
  const [email, password, name] = input.split("\n");
  if (!email || !password || !name) throw new Error();
  // Never resume a claim by signing in to an existing workspace account.
  const registration = await api("/api/auth/sign-up/email", { email, password, name });
  stage = "session";
  const session = await api("/api/auth/get-session");
  if (!session?.user?.id || session.user.id !== registration?.user?.id ||
      session.user.email.toLowerCase() !== email.toLowerCase()) throw new Error();
  if (mode === "signup") {
    stage = "first administrator";
    const claim = await api("/api/bootstrap/claim", {});
    if (claim.claimed !== true || claim.userId !== session.user.id) throw new Error();
  }
  stage = "private health verification";
  requireHealth(await api("/api/health"), "ready");
} catch {
  console.error("Stopped at " + stage + ". Verify account state before restarting.");
  process.exitCode = 1;
} finally {
  // Give sign-out a short independent deadline even after an interrupted request.
  if (cookies.size) await api("/api/auth/sign-out", {}, AbortSignal.timeout(3000)).catch(() => {
    console.error("Could not verify private sign-out.");
    process.exitCode = 1;
  });
  if (!child.kill("SIGTERM")) process.exitCode = 1;
  const timer = setTimeout(() => {
    process.exitCode = 1;
    child.kill("SIGKILL");
  }, 80000);
  await stopped;
  clearTimeout(timer);
}
