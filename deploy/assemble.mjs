// Produce a source archive from a single B-Project commit, never from untracked files.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const args = process.argv.slice(2);
const archive = args.includes("--archive");
const refs = args.filter((arg) => arg !== "--archive");
const ref = refs[0] ?? "HEAD";
if (refs.length > 1 || args.length !== refs.length + Number(archive) || !/^(?:HEAD|[0-9a-f]{7,40})$/i.test(ref)) {
  throw new Error("Usage: node deploy/assemble.mjs [HEAD|commit] [--archive]");
}
const git = (...args) => execFileSync("git", ["-c", "core.autocrlf=false", ...args], {
  cwd: root, encoding: "utf8", windowsHide: true,
}).trimEnd();

if (realpathSync(git("rev-parse", "--show-toplevel")) !== root) {
  throw new Error("Run from the B-Project repository");
}
const commit = git("rev-parse", "--verify", ref + "^{commit}");
const tree = git("rev-parse", commit + "^{tree}");
for (const path of [
  "Dockerfile", "pnpm-workspace.yaml", "pnpm-lock.yaml", "ui/package.json",
  "server/package.json", "packages/shared/package.json", "packages/db/package.json",
  "desktop/build.ps1", "deploy/compose.yaml", "deploy/ops/bproject", "LICENSE",
  "THIRD_PARTY_NOTICES.md",
]) {
  git("cat-file", "-e", tree + ":" + path);
}
const result = { commit, tree };
if (archive) {
  const dir = join(root, "deploy", "artifacts");
  mkdirSync(dir, { recursive: true });
  const output = join(dir, tree + ".tar.gz");
  if (realpathSync(dir) !== dir || existsSync(output)) {
    throw new Error("Use a local artifacts directory and a new archive path");
  }
  git("archive", "--format=tar.gz", "--output=" + output, tree);
  result.archive = output;
}
console.log(JSON.stringify(result, null, 2));
