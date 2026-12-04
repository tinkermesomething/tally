// Stages everything the desktop app ships into src-tauri/resources/:
//   app/   the Next.js standalone server (+ static assets, public, drizzle)
//   node/  an official Node binary for THIS platform
// Run after `npm run build`. Tauri bundles that folder as-is. The server is
// spawned as `node app/desktop-run.cjs` - an untouched standalone tree, so
// the native sqlite binding resolves exactly as it does in the Docker image.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// Must match the Node major the native sqlite addon was compiled against
// (npm ci on the same runner) - the standalone build and this binary have
// to agree on the ABI, so bump both together.
const NODE_VERSION = "24.23.0"; // must match the PINNED checksums below

const root = path.resolve(import.meta.dirname, "..");
const out = path.join(root, "src-tauri", "resources");
const cache = path.join(root, ".desktop-cache");

function fail(msg) {
  console.error(`stage-desktop: ${msg}`);
  process.exit(1);
}

const standalone = path.join(root, ".next", "standalone");
if (!fs.existsSync(path.join(standalone, "server.js"))) fail("no .next/standalone - run `npm run build` first.");

fs.rmSync(out, { recursive: true, force: true });
const app = path.join(out, "app");
// `config/` holds the throwaway database `next build` opened - never ship it.
fs.cpSync(standalone, app, { recursive: true, filter: (src) => path.relative(standalone, src) !== "config" });
fs.cpSync(path.join(root, ".next", "static"), path.join(app, ".next", "static"), { recursive: true });
fs.cpSync(path.join(root, "public"), path.join(app, "public"), { recursive: true });
fs.cpSync(path.join(root, "drizzle"), path.join(app, "drizzle"), { recursive: true });

// A server-side fs call on a runtime path makes Next trace the WHOLE repo into
// standalone (5.2.0 shipped 380 MB installers and a macOS DMG that timed out).
// Source folders have no business in the app, so fail the build if they appear.
for (const stray of ["src-tauri", "tests", "docs", "components", "lib"]) {
  if (fs.existsSync(path.join(app, stray))) fail(`standalone contains ${stray}/ - a file trace grew too broad. Mark runtime fs paths with /* turbopackIgnore: true */.`);
}

// Next's optional image library (sharp) installs a native package per OS/CPU
// (and a musl-Linux one on Linux). Only this platform's can load, and the
// foreign ones break the Linux AppImage bundler, which tries to resolve every
// binary's libc. Names end in -<os>-<cpu>, e.g. sharp-libvips-linuxmusl-x64.
const mine = `-${process.platform}-${process.arch}`;
const nativeImgPackage = /-(darwin|linux|linuxmusl|win32)-(x64|arm64|arm|ppc64|s390x|riscv64)$/;
const imgDir = path.join(app, "node_modules", "@img");
for (const name of fs.existsSync(imgDir) ? fs.readdirSync(imgDir) : []) {
  if (nativeImgPackage.test(name) && !name.endsWith(mine)) fs.rmSync(path.join(imgDir, name), { recursive: true, force: true });
}

// The launcher keeps a pipe open to this process's stdin. If the app is
// force-quit (or crashes) the pipe closes and the server exits with it, so
// no orphaned Node process is left holding the database.
fs.writeFileSync(
  path.join(app, "desktop-run.cjs"),
  `process.chdir(__dirname);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
require("./server.js");
`
);

const platforms = { darwin: "darwin", linux: "linux", win32: "win" };
const arches = { arm64: "arm64", x64: "x64" };
const plat = platforms[process.platform];
const arch = arches[process.arch];
if (!plat || !arch) fail(`unsupported platform ${process.platform}/${process.arch}`);

const ext = plat === "win" ? "zip" : plat === "linux" ? "tar.xz" : "tar.gz";
const base = `node-v${NODE_VERSION}-${plat}-${arch}`;
const archive = path.join(cache, `${base}.${ext}`);
fs.mkdirSync(cache, { recursive: true });

if (!fs.existsSync(archive)) {
  const res = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${base}.${ext}`);
  if (!res.ok) fail(`download failed: ${res.status}`);
  fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
}

// Checksums committed here, so a compromised download host can't vouch for its own
// file. A version bump means replacing this table from that version's
// https://nodejs.org/dist/v<version>/SHASUMS256.txt.
const PINNED = {
  "node-v24.23.0-darwin-arm64.tar.gz": "fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6",
  "node-v24.23.0-darwin-x64.tar.gz": "fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666",
  "node-v24.23.0-linux-arm64.tar.xz": "2887a787e600588c0bac69748f8544b5627aff1e6957634225e6f59940297d7b",
  "node-v24.23.0-linux-x64.tar.xz": "2fc22187ff0f84142061112bb34fa8e1f5161172f0735b8aa98ba45917fa2369",
  "node-v24.23.0-win-x64.zip": "7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772",
};
const expected = PINNED[`${base}.${ext}`];
if (!expected) fail(`no pinned checksum for ${base}.${ext} - add it to PINNED`);
const actual = createHash("sha256").update(fs.readFileSync(archive)).digest("hex");
if (actual !== expected) {
  fs.rmSync(archive);
  fail(`checksum mismatch for ${base}.${ext}`);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tally-node-"));
execFileSync("tar", ["-xf", archive, "-C", tmp]);
const nodeDir = path.join(out, "node");
fs.mkdirSync(nodeDir, { recursive: true });
const exe = plat === "win" ? "node.exe" : "node";
fs.copyFileSync(path.join(tmp, base, plat === "win" ? exe : path.join("bin", exe)), path.join(nodeDir, exe));
fs.chmodSync(path.join(nodeDir, exe), 0o755);
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`stage-desktop: staged app + node ${NODE_VERSION} (${plat}-${arch}) into src-tauri/resources`);
