#!/usr/bin/env node

// Rebuilds tray_darwin_arm64, the native Apple Silicon menubar binary that
// hooks/trayRuntime.js overlays on top of systray2's x86_64-only build.
//
// Must run on macOS: getlantern/systray is cgo against AppKit, so the arm64
// slice needs a real macOS SDK. Requires Go on PATH (`mise use -g go@latest`).
//
// The release workflows publish the output using its SHA-256 and pin that
// exact build in the CLI package.

const { execFileSync, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const UPSTREAM_REPO = "https://github.com/felixhao28/systray-portable.git";
// master as of 2021-09-15, the commit systray2@2.1.4's own binary was built from.
const UPSTREAM_COMMIT = "6eddc917bf39fcc0d95b57a0741d0c065fbd1e23";

const outDir = path.join(__dirname, "..", ".tray-build");
const outFile = path.join(outDir, "tray_darwin_arm64");

function fail(msg) {
  console.error(`\n❌ ${msg}`);
  process.exit(1);
}

function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { stdio: "inherit", ...opts });
  if (res.status !== 0) fail(`${cmd} ${args.join(" ")} exited with ${res.status}`);
}

if (process.platform !== "darwin") fail("must be run on macOS (cgo needs the AppKit SDK)");

const go = spawnSync("go", ["version"], { encoding: "utf8" });
if (go.status !== 0) {
  fail("Go toolchain not found on PATH. Install it with: mise use -g go@latest");
}
console.log(`Go: ${go.stdout.trim()}`);

const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), "systray-portable-"));
// fail() exits through process.exit(), which does not unwind the stack, so a
// try/finally here would leak the clone on every failed build. An exit handler
// covers normal completion, fail(), and uncaught exceptions alike.
process.on("exit", () => {
  try { fs.rmSync(srcDir, { recursive: true, force: true }); } catch {}
});

console.log(`\nCloning ${UPSTREAM_REPO} @ ${UPSTREAM_COMMIT.slice(0, 7)}`);
run("git", ["clone", "--quiet", UPSTREAM_REPO, srcDir]);
run("git", ["-C", srcDir, "checkout", "--quiet", UPSTREAM_COMMIT]);

const head = execFileSync("git", ["-C", srcDir, "log", "-1", "--format=%H %ad %s", "--date=short"], {
  encoding: "utf8"
}).trim();
console.log(`HEAD: ${head}`);

run("go", ["mod", "download"], { cwd: srcDir });

console.log("\nBuilding darwin/arm64...");
// -trimpath strips local build paths. The Go version and macOS SDK still
// affect the resulting bytes.
run("go", ["build", "-trimpath", "-ldflags", "-s -w", "-o", outFile, "tray.go"], {
  cwd: srcDir,
  env: { ...process.env, CGO_ENABLED: "1", GOOS: "darwin", GOARCH: "arm64" }
});

// ── Verify ────────────────────────────────────────────────────────────────
const buf = Buffer.alloc(8);
const fd = fs.openSync(outFile, "r");
fs.readSync(fd, buf, 0, 8, 0);
fs.closeSync(fd);
if (buf.readUInt32LE(0) !== 0xfeedfacf || buf.readUInt32LE(4) !== 0x0100000c) {
  fail("output is not a thin arm64 Mach-O");
}

// Apple Silicon refuses to execute an unsigned binary. Go's linker applies an
// ad-hoc signature automatically; confirm it survived.
const sig = spawnSync("codesign", ["--verify", outFile], { encoding: "utf8" });
if (sig.status !== 0) fail(`ad-hoc signature invalid: ${(sig.stderr || "").trim()}`);

const sha256 = crypto.createHash("sha256").update(fs.readFileSync(outFile)).digest("hex");
const sizeMb = (fs.statSync(outFile).size / 1024 / 1024).toFixed(2);

console.log(`\n✅ ${outFile}`);
console.log(`   arch:     arm64 (ad-hoc signed, verified)`);
console.log(`   size:     ${sizeMb} MB`);
console.log(`   sha256:   ${sha256}`);
