// Checks that a running instance serves the JavaScript built from this repository.
// Usage: bun run verify https://secret.areza.digital
//
// Every page names the commit it was built from (<meta name="vk-commit">). Run this from the newest release first; if
// every page passes, check out that commit and run it again. It fetches the two landing pages and the app pages for
// one-time links, requests and their owners (where secrets are encrypted and decrypted), checks that each page arrives
// without a redirect, as UTF-8 and with exactly the policy of src/worker/csp.ts, checks every <script> tag, rebuilds
// the JS here and compares it byte for byte with what the site serves, and checks the Subresource Integrity values.
// Themes change HTML and CSS, never the JS, so this works for any instance. What it cannot check is listed in
// docs/threat-model.md.

import { execSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CSP } from "../src/worker/csp";
import { scanScripts, shown } from "./scan-scripts";

const ROOT = join(import.meta.dir, "..");
const target = (process.argv[2] ?? "").replace(/\/$/, "");
if (!/^https?:\/\//.test(target)) {
  console.error("usage: bun run verify https://secret.areza.digital");
  process.exit(1);
}

let failures = 0;
const ok = (label: string) => console.log(`ok    ${label}`);
const fail = (label: string) => {
  console.log(`FAIL  ${label}`);
  failures++;
};
const warn = (label: string) => console.log(`warn  ${label}`);
const sha = (algorithm: string, data: Uint8Array) => createHash(algorithm).update(data).digest(algorithm === "sha384" ? "base64" : "hex");

const metaOf = (html: string, name: string) => new RegExp(`<meta name="${name}" content="([^"]+)">`).exec(html)?.[1] ?? "unknown";
// Only a commit name as the build writes it is repeated: it ends up inside the `git checkout` suggested below.
const commitOf = (html: string) => /^[0-9a-f]{40,64}(-dirty)?$/.exec(metaOf(html, "vk-commit"))?.[0] ?? "unknown";

// 1. Every kind of page: same commit, exactly our CSP, and no script except our files under /assets/.
// A fresh, well-formed id per run: the Worker serves an app page for any id, and a fixed one would be easy to special-case.
const id = () => randomBytes(16).toString("base64url");
const paths = ["/", "/en", ...["s", "r", "o"].flatMap((kind) => [`/${kind}/${id()}`, `/en/${kind}/${id()}`])];
let commit = "";
const sources = new Map<string, string | null>(); // src -> integrity
for (const path of paths) {
  const label = path.replace(/[A-Za-z0-9_-]{22}$/, "<id>");
  // Not followed: a browser takes a redirect, with the key in the link, to a page this check would not be looking at.
  const page = await fetch(`${target}${path}`, { redirect: "manual" });
  const html = await page.text();
  if (!commit) {
    commit = commitOf(html);
    console.log(`${target} says: version ${shown(metaOf(html, "vk-version"))}, commit ${commit}\n`);
  }
  const problems: string[] = [];
  if (page.status !== 200) problems.push(`status ${page.status}`);
  if (commitOf(html) !== commit) problems.push(`names commit ${commitOf(html)}, the home page ${commit}`);
  // Exactly, because a directive added beside script-src (script-src-attr, script-src-elem) overrides it.
  if (page.headers.get("content-security-policy") !== CSP) problems.push("Content-Security-Policy is not exactly the one in src/worker/csp.ts");
  if (page.headers.has("refresh")) problems.push("a Refresh header, which sends the browser elsewhere");
  // Told another encoding, a browser reads other text than the one checked here. Cloudflare serves static pages as plain
  // text/html, which is enough only when the page itself starts by saying UTF-8.
  const type = page.headers.get("content-type") ?? "";
  const saysUtf8 = /^<!doctype html>\s*<html(?: [\w-]+="[\w-]*")*>\s*<head>\s*<meta charset="utf-8">/i.test(html);
  if (!/^text\/html;\s*charset=utf-8$/i.test(type) && !(/^text\/html$/i.test(type) && saysUtf8)) problems.push("Content-Type is not text/html in UTF-8");
  const scan = scanScripts(html);
  problems.push(...scan.problems);
  if (!scan.sources.length) problems.push("no script from /assets/");
  for (const { src, integrity } of scan.sources) {
    if (sources.has(src) && sources.get(src) !== integrity) problems.push(`${src} carries a different integrity value than on another page`);
    sources.set(src, integrity);
  }
  if (problems.length) for (const problem of problems) fail(`${label}: ${problem}`);
  else ok(`${label}: CSP as in src/worker/csp.ts, scripts only from /assets/`);
  if (scan.inline) warn(`${label}: ${scan.inline} inline script(s), not ours (e.g. injected by Cloudflare zone features); the CSP blocks them`);
}
console.log("");

// 2. The commit must be the one checked out here.
const local = execSync("git rev-parse HEAD", { cwd: ROOT }).toString().trim();
const dirty = execSync("git status --porcelain", { cwd: ROOT }).toString().trim() !== "";
if (commit.replace(/-dirty$/, "") !== local) {
  const named = commit.replace(/-dirty$/, "");
  // A tampered site can name an old commit whose verify checks less, so after a failed page no checkout is suggested.
  const next = failures
    ? "do not check out the commit the site names, an older verify may miss what failed above"
    : `run \`git checkout ${named}\` and try again`;
  fail(commit === "unknown" ? "the site names no commit, so there is nothing to compare with" : `this checkout is ${local.slice(0, 7)}; ${next}`);
  process.exit(1);
}
if (commit.endsWith("-dirty")) warn("the site was built from a checkout with uncommitted changes");
if (dirty) warn("this checkout has uncommitted changes");
const pinned = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).packageManager?.split("@")[1];
if (pinned && pinned !== Bun.version) warn(`Bun ${Bun.version} here, the project pins ${pinned}; bundles may differ`);

// 3. Rebuild the JS and compare it with what the site serves.
const out = mkdtempSync(join(tmpdir(), "vienkartine-verify-"));
try {
  execSync("bun run site/build.ts", { cwd: ROOT, env: { ...process.env, VK_OUT: out }, stdio: "ignore" });
  const built = readdirSync(join(out, "assets")).filter((name) => name.endsWith(".js"));
  for (const [src, integrity] of sources) {
    const served = new Uint8Array(await (await fetch(`${target}${src}`)).arrayBuffer());
    const name = src.split("/").pop() ?? "";
    if (integrity && integrity === `sha384-${sha("sha384", served)}`) ok(`${name}: integrity matches the served file`);
    else fail(`${name}: integrity attribute ${integrity ? "does not match" : "missing"}`);
    if (!built.includes(name)) {
      fail(`${name}: not produced by this build (got ${built.join(", ")})`);
      continue;
    }
    const mine = new Uint8Array(readFileSync(join(out, "assets", name)));
    if (sha("sha256", mine) === sha("sha256", served)) ok(`${name}: identical to this build (sha256 ${sha("sha256", served).slice(0, 16)}…)`);
    else fail(`${name}: differs from this build`);
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} check(s) failed` : "\nverified: every page checked runs the JavaScript of this commit");
process.exit(failures ? 1 : 0);
