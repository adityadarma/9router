import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

// Mirrors the runner stage of the Dockerfile: Next standalone output plus the
// files that file tracing omits, and a bundled Node runtime so no install is needed.
const COPIED_PACKAGES = ["node-forge", "next", "sql.js", "node-machine-id"];
const LAZY_RUNTIME_PACKAGES = ["wreq-js", "playwright-core"];
// Keep in sync with FFMPEG_STATIC_VERSION in the Dockerfile so image and bundles ship one build.
const FFMPEG_STATIC_VERSION = process.env.FFMPEG_STATIC_VERSION || "5.3.0";

const isWindows = process.platform === "win32";

const { values } = parseArgs({
  options: {
    source: { type: "string", default: "." },
    out: { type: "string", default: "dist" },
    name: { type: "string" },
  },
});

if (!values.name) {
  console.error("Usage: node build-binary-bundle.mjs --name <bundle-name> [--source <dir>] [--out <dir>]");
  process.exit(1);
}

const source = resolve(values.source);
const stage = join(resolve(values.out), values.name);

function copy(from, to) {
  if (!existsSync(from)) throw new Error(`Missing ${from}`);
  cpSync(from, to, { recursive: true, force: true });
}

if (!existsSync(join(source, ".next", "standalone", "server.js"))) {
  throw new Error(`No standalone build in ${source}; run "npm run build" first`);
}

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

copy(join(source, ".next", "standalone"), stage);
copy(join(source, ".next", "static"), join(stage, ".next", "static"));
copy(join(source, "public"), join(stage, "public"));
copy(join(source, "custom-server.js"), join(stage, "custom-server.js"));
copy(join(source, "open-sse"), join(stage, "open-sse"));
copy(join(source, "src", "mitm"), join(stage, "src", "mitm"));
for (const pkg of COPIED_PACKAGES) {
  copy(join(source, "node_modules", pkg), join(stage, "node_modules", pkg));
}

const nodeName = isWindows ? "node.exe" : "node";
const ffmpegName = isWindows ? "ffmpeg.exe" : "ffmpeg";
copy(process.execPath, join(stage, "runtime", nodeName));

// Lazy runtime deps are loaded through createRequire, so tracing never sees them.
// ffmpeg-static downloads the binary for the host platform; only that binary is
// kept, in runtime/ next to node, which the launcher puts on PATH.
const lazyDir = mkdtempSync(join(tmpdir(), "9router-lazy-"));
try {
  writeFileSync(join(lazyDir, "package.json"), JSON.stringify({ private: true }));
  execFileSync(
    isWindows ? "npm.cmd" : "npm",
    [
      "install", "--no-save", "--no-audit", "--no-fund",
      ...LAZY_RUNTIME_PACKAGES,
      `ffmpeg-static@${FFMPEG_STATIC_VERSION}`,
    ],
    { cwd: lazyDir, stdio: "inherit", shell: isWindows },
  );

  const ffmpegSource = createRequire(join(lazyDir, "package.json"))("ffmpeg-static");
  if (!ffmpegSource || !existsSync(ffmpegSource)) {
    throw new Error("ffmpeg-static did not provide a binary for this platform");
  }
  const ffmpegPackageDir = join(lazyDir, "node_modules", "ffmpeg-static");
  copy(ffmpegSource, join(stage, "runtime", ffmpegName));
  if (!isWindows) chmodSync(join(stage, "runtime", ffmpegName), 0o755);
  // ffmpeg-static names these "<binary path>.LICENSE", so on Windows they are
  // ffmpeg.exe.LICENSE. Ship them under one name on every platform.
  for (const ext of ["LICENSE", "README"]) {
    copy(`${ffmpegSource}.${ext}`, join(stage, "runtime", `ffmpeg.${ext}`));
  }

  rmSync(ffmpegPackageDir, { recursive: true, force: true });
  copy(join(lazyDir, "node_modules"), join(stage, "node_modules"));
} finally {
  rmSync(lazyDir, { recursive: true, force: true });
}

if (isWindows) {
  const launcher = [
    "@echo off",
    "setlocal",
    "set NODE_ENV=production",
    "set NEXT_TELEMETRY_DISABLED=1",
    "if not defined PORT set PORT=20128",
    "set HOSTNAME=0.0.0.0",
    'set "PATH=%~dp0runtime;%PATH%"',
    'cd /d "%~dp0"',
    '"%~dp0runtime\\node.exe" custom-server.js %*',
    "",
  ].join("\r\n");
  writeFileSync(join(stage, "9router.cmd"), launcher);
} else {
  const launcher = [
    "#!/bin/sh",
    'SELF="$0"',
    'while [ -h "$SELF" ]; do',
    '  LINK="$(readlink "$SELF")"',
    '  case "$LINK" in /*) SELF="$LINK" ;; *) SELF="$(dirname "$SELF")/$LINK" ;; esac',
    "done",
    'DIR="$(cd "$(dirname "$SELF")" && pwd -P)"',
    "export NODE_ENV=production",
    "export NEXT_TELEMETRY_DISABLED=1",
    'export PORT="${PORT:-20128}"',
    'export HOSTNAME="0.0.0.0"',
    'export PATH="$DIR/runtime:$PATH"',
    'cd "$DIR"',
    'exec "$DIR/runtime/node" custom-server.js "$@"',
    "",
  ].join("\n");
  const launcherPath = join(stage, "9router");
  writeFileSync(launcherPath, launcher);
  chmodSync(launcherPath, 0o755);
}

console.log(`[binary-bundle] Staged ${stage}`);
