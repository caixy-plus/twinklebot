import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isTrustedGithubReleaseUrl } from "../src/lib/github-releases.js";
import { createCoreOtaManager } from "../src/electron/core-ota.js";
import { createBackendSupervisor } from "../src/electron/backend-supervisor.js";
import {
  buildMacUpdateScript,
  stageAndLaunchShellUpdate,
} from "../src/electron/shell-updater.js";
import { createTarGzFromDir } from "../src/lib/tar-gzip.js";

const _UP_ONE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.basename(_UP_ONE) === "dist-server" ? path.dirname(_UP_ONE) : _UP_ONE;

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("isTrustedGithubReleaseUrl restricts githubusercontent hosts to official release asset CDNs", () => {
  assert.equal(
    isTrustedGithubReleaseUrl("https://objects.githubusercontent.com/github-production-release-asset/123"),
    true
  );
  assert.equal(
    isTrustedGithubReleaseUrl("https://release-assets.githubusercontent.com/123/asset.dmg"),
    true
  );
  assert.equal(
    isTrustedGithubReleaseUrl("https://github-releases.githubusercontent.com/123/asset.dmg"),
    true
  );
  assert.equal(
    isTrustedGithubReleaseUrl("https://raw.githubusercontent.com/attacker/repo/main/evil.dmg"),
    false
  );
  assert.equal(
    isTrustedGithubReleaseUrl("https://gist.githubusercontent.com/attacker/123/raw/evil.tar.gz"),
    false
  );
  assert.equal(
    isTrustedGithubReleaseUrl("https://evil.githubusercontent.com/asset.tar.gz"),
    false
  );
});

test("buildOtaPackages throws explicit error when baseManifestPath contains invalid JSON", async () => {
  const { buildOtaPackages } = await import(
    pathToFileURL(path.join(ROOT, "scripts", "build-ota-packages.mjs")).href
  );
  const tmpRoot = makeTempDir("ota-invalid-base-");
  const badManifest = path.join(tmpRoot, "bad-manifest.json");
  const outDir = path.join(tmpRoot, "out");
  try {
    fs.writeFileSync(badManifest, "{not valid json", "utf8");
    await assert.rejects(
      () => buildOtaPackages({ mode: "ota-only", baseManifestPath: badManifest, outDir }),
      /Invalid JSON in base manifest/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("createCoreOtaManager rejects mismatched coreMeta.coreBuild and honors notifyRollback: false", async () => {
  const root = makeTempDir("core-ota-meta-");
  const userDataDir = path.join(root, "user");
  const builtInDir = path.join(root, "builtin");
  const badSrc = path.join(root, "bad-src");
  const badArchive = path.join(root, "bad.tar.gz");

  fs.mkdirSync(path.join(builtInDir, "public"), { recursive: true });
  fs.writeFileSync(path.join(builtInDir, "server-bundle.mjs"), "console.log('builtin');\n");
  fs.writeFileSync(path.join(builtInDir, "public", "index.html"), "<html>builtin</html>");
  fs.writeFileSync(
    path.join(builtInDir, "core-meta.json"),
    JSON.stringify({ coreBuild: "20261201.000000-builtin001", coreVersion: "1.0.3", minShellVersion: "1.0.3" })
  );

  fs.mkdirSync(path.join(badSrc, "public"), { recursive: true });
  fs.writeFileSync(path.join(badSrc, "server-bundle.mjs"), "console.log('mismatch');\n");
  fs.writeFileSync(path.join(badSrc, "public", "index.html"), "<html>mismatch</html>");
  fs.writeFileSync(
    path.join(badSrc, "core-meta.json"),
    JSON.stringify({ coreBuild: "20261202.000000-different01", coreVersion: "1.0.3", minShellVersion: "1.0.3" })
  );
  const pkg = createTarGzFromDir(badSrc, badArchive);
  const gzBytes = fs.readFileSync(badArchive);

  let rollbackCallbacks = 0;
  const mgr = createCoreOtaManager({
    userDataDir,
    appVersion: "1.0.3",
    builtInCoreDir: builtInDir,
    allowLoopbackForTest: true,
    fetchImpl: async () => new Response(gzBytes, { status: 200 }),
    onRollbackApplied: () => {
      rollbackCallbacks += 1;
    },
  });

  try {
    await assert.rejects(
      () =>
        mgr.stageFromUrl({
          bundleUrl: "http://127.0.0.1:12345/mismatch.tar.gz",
          expectedSha256: pkg.sha256,
          coreBuild: "20261202.000000-expected001",
        }),
      /元数据不匹配/
    );

    mgr.rollback("silent rollback", { notifyRollback: false });
    mgr.rollbackToBuiltIn({ notifyRollback: false });
    assert.equal(rollbackCallbacks, 0);

    mgr.rollback("notified rollback");
    assert.equal(rollbackCallbacks, 1);
  } finally {
    mgr.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createBackendSupervisor handles async spawn ENOENT, exposes stop timeout >= graceful + 1500, and defers rollback while active runs > 0", async () => {
  const root = makeTempDir("sup-sec-");
  const userDataDir = path.join(root, "user");
  const builtInDir = path.join(root, "builtin");
  fs.mkdirSync(path.join(builtInDir, "public"), { recursive: true });
  fs.writeFileSync(path.join(builtInDir, "public", "index.html"), "<html>ok</html>");
  fs.writeFileSync(
    path.join(builtInDir, "core-meta.json"),
    JSON.stringify({ coreBuild: "20261201.000000-builtin001", coreVersion: "1.0.3", minShellVersion: "1.0.3" })
  );

  // Worker that reports activeRunCount = 2 and sends ota_rollback with restart: true
  const workerScript = `
import http from "node:http";
let server = null;
const activeRunCount = 2;
process.on("message", async (msg) => {
  if (msg?.type === "bootstrap") {
    server = http.createServer((req, res) => {
      if (req.url === "/api/system/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/api/test/trigger-rollback") {
        process.send?.({ type: "ota_rollback", reqId: "rb-1", mode: "builtin", restart: true, reason: "test-rb" });
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      process.send?.({
        type: "ready",
        pid: process.pid,
        port,
        host: "127.0.0.1",
        backendUrl: "http://127.0.0.1:" + port,
        coreBuild: "20261201.000000-builtin001",
        coreVersion: "1.0.3",
        appVersion: "1.0.3",
      });
    });
    return;
  }
  if (msg?.type === "get_activity_status") {
    process.send?.({ type: "activity_status", reqId: msg.reqId, activeRunCount });
    return;
  }
  if (msg?.type === "ota_rollback_result") {
    if (server) {
      server.lastRollbackResult = msg;
    }
    return;
  }
  if (msg?.type === "graceful_shutdown") {
    server?.closeAllConnections?.();
    server?.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 100).unref();
  }
});
`;
  fs.writeFileSync(path.join(builtInDir, "server-bundle.mjs"), workerScript, "utf8");

  let rollbackCalls = 0;
  const realCoreOta = createCoreOtaManager({
    userDataDir,
    appVersion: "1.0.3",
    builtInCoreDir: builtInDir,
    onRollbackApplied: () => {
      rollbackCalls += 1;
    },
  });

  // 1. Missing nodeExecPath rejects cleanly via spawned.once("error")
  const badSup = createBackendSupervisor({
    nodeExecPath: path.join(root, "definitely-missing-node-bin"),
    coreOtaManager: realCoreOta,
    bootTimeoutMs: 2000,
    gracefulStopMs: 1200,
    getDesktopConfig: () => ({ port: 0, host: "127.0.0.1", userDataDir, dataDir: root }),
  });
  assert.ok(badSup.getStopTimeoutMs() >= 1200 + 1500);
  await assert.rejects(() => badSup.start(0), /无法启动后端子进程|ENOENT/);
  await badSup.stop();

  // 2. ota_rollback with active runs > 0 MUST NOT invoke rollbackToBuiltIn/onRollbackApplied immediately
  const sup = createBackendSupervisor({
    coreOtaManager: realCoreOta,
    bootTimeoutMs: 5000,
    gracefulStopMs: 1000,
    getDesktopConfig: () => ({ port: 0, host: "127.0.0.1", userDataDir, dataDir: root }),
  });
  try {
    const ready = await sup.start(0);
    await fetch(`${ready.url}/api/test/trigger-rollback`);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(rollbackCalls, 0, "rollback must be deferred while activeRunCount > 0");
  } finally {
    await sup.stop();
    realCoreOta.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createBackendSupervisor does not reset consecutiveCrashes immediately after health check passes", async () => {
  const root = makeTempDir("sup-crash-");
  const userDataDir = path.join(root, "user");
  const builtInDir = path.join(root, "builtin");
  const countFile = path.join(root, "starts.txt");
  fs.mkdirSync(path.join(builtInDir, "public"), { recursive: true });
  fs.writeFileSync(path.join(builtInDir, "public", "index.html"), "<html>ok</html>");
  fs.writeFileSync(
    path.join(builtInDir, "core-meta.json"),
    JSON.stringify({ coreBuild: "20261201.000000-crash00001", coreVersion: "1.0.3", minShellVersion: "1.0.3" })
  );

  // Worker passes health check, then exits unexpectedly 180ms later
  const workerScript = `
import fs from "node:fs";
import http from "node:http";
let server = null;
process.on("message", (msg) => {
  if (msg?.type === "bootstrap") {
    fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n");
    server = http.createServer((req, res) => {
      if (req.url === "/api/system/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        setTimeout(() => process.exit(42), 180);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      process.send?.({
        type: "ready",
        pid: process.pid,
        port,
        host: "127.0.0.1",
        backendUrl: "http://127.0.0.1:" + port,
        coreBuild: "20261201.000000-crash00001",
        coreVersion: "1.0.3",
        appVersion: "1.0.3",
      });
    });
    return;
  }
  if (msg?.type === "graceful_shutdown") {
    server?.closeAllConnections?.();
    server?.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 50).unref();
  }
});
`;
  fs.writeFileSync(path.join(builtInDir, "server-bundle.mjs"), workerScript, "utf8");

  const coreOta = createCoreOtaManager({
    userDataDir,
    appVersion: "1.0.3",
    builtInCoreDir: builtInDir,
  });
  const sup = createBackendSupervisor({
    coreOtaManager: coreOta,
    bootTimeoutMs: 4000,
    gracefulStopMs: 500,
    crashResetWindowMs: 30_000,
    getDesktopConfig: () => ({ port: 0, host: "127.0.0.1", userDataDir, dataDir: root }),
  });

  try {
    await sup.start(0);
    // Allow initial boot + up to 3 automatic restarts (delays 300 + 600 + 900ms + ~200ms each) to settle
    await new Promise((r) => setTimeout(r, 3800));
    const starts = fs.readFileSync(countFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    assert.equal(starts, 4, `expected 1 initial start + 3 crash restarts, got ${starts}`);
  } finally {
    await sup.stop();
    coreOta.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("createBackendSupervisor does not rollback or respawn when stop() runs during Core OTA boot", async () => {
  const root = makeTempDir("sup-stop-ota-");
  const userDataDir = path.join(root, "user");
  const builtInDir = path.join(root, "builtin");
  const countFile = path.join(root, "starts.txt");
  const healthHitFile = path.join(root, "health-hit.txt");
  fs.mkdirSync(path.join(builtInDir, "public"), { recursive: true });
  fs.writeFileSync(path.join(builtInDir, "public", "index.html"), "<html>ok</html>");
  fs.writeFileSync(
    path.join(builtInDir, "core-meta.json"),
    JSON.stringify({ coreBuild: "20261202.000000-pending001", coreVersion: "1.0.3", minShellVersion: "1.0.3" })
  );

  // Worker sends ready, then always responds 503 to /api/system/health so waitForHealth stays active until stop()
  const workerScript = `
import fs from "node:fs";
import http from "node:http";
let server = null;
process.on("message", (msg) => {
  if (msg?.type === "bootstrap") {
    fs.appendFileSync(${JSON.stringify(countFile)}, "1\\n");
    server = http.createServer((req, res) => {
      if (req.url === "/api/system/health") {
        fs.writeFileSync(${JSON.stringify(healthHitFile)}, "1");
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      process.send?.({
        type: "ready",
        pid: process.pid,
        port,
        host: "127.0.0.1",
        backendUrl: "http://127.0.0.1:" + port,
        coreBuild: "20261202.000000-pending001",
        coreVersion: "1.0.3",
        appVersion: "1.0.3",
      });
    });
    return;
  }
  if (msg?.type === "graceful_shutdown") {
    server?.closeAllConnections?.();
    server?.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 50).unref();
  }
});
`;
  fs.writeFileSync(path.join(builtInDir, "server-bundle.mjs"), workerScript, "utf8");

  const realCoreOta = createCoreOtaManager({
    userDataDir,
    appVersion: "1.0.3",
    builtInCoreDir: builtInDir,
  });
  let rollbackCalls = 0;
  const wrappedCoreOta = {
    ...realCoreOta,
    getStatus: () => ({
      ...realCoreOta.getStatus(),
      pendingBuild: "20261202.000000-pending001",
    }),
    rollback: (reason?: string, opts?: { notifyRollback?: boolean }) => {
      rollbackCalls += 1;
      return realCoreOta.rollback(reason, opts);
    },
  };

  const sup = createBackendSupervisor({
    coreOtaManager: wrappedCoreOta,
    bootTimeoutMs: 4000,
    gracefulStopMs: 500,
    getDesktopConfig: () => ({ port: 0, host: "127.0.0.1", userDataDir, dataDir: root }),
  });

  try {
    const startPromise = sup.start(0);
    const deadline = Date.now() + 3000;
    while (!fs.existsSync(healthHitFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(fs.existsSync(healthHitFile), "worker should have entered waitForHealth polling");

    await sup.stop();
    await assert.rejects(() => startPromise);
    assert.equal(rollbackCalls, 0, "stop() during Core OTA boot must not trigger rollback");

    await assert.rejects(() => sup.start(0), /已停止/);
    const starts = fs.readFileSync(countFile, "utf8").trim().split(/\r?\n/).filter(Boolean).length;
    assert.equal(starts, 1, `expected no respawn after stop(), got ${starts}`);
  } finally {
    await sup.stop();
    realCoreOta.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("shell-updater enforces codesign verification by default in mac script and creates 0700 temp work dir", () => {
  const macScript = buildMacUpdateScript();
  assert.match(macScript, /TWINKLEBOT_VERIFY_CODESIGN:-1/);
  assert.match(macScript, /codesign --verify --strict --deep "\$NEW_APP"/);

  const tmp = makeTempDir("shell-upd-sec-");
  try {
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const res = stageAndLaunchShellUpdate({
      plan: {
        mode: "auto",
        strategy: "macos-zip",
        targetPath: "/Applications/TwinkleBot.app",
        installerPath: path.join(tmp, "fake.zip"),
      },
      oldPid: 99999,
      tmpDir: tmp,
      verifyCodesign: true,
      spawnFn: ((_cmd: string, _args: string[], opts: any) => {
        capturedEnv = opts?.env;
        return { pid: 12345, unref() {} };
      }) as any,
    });
    assert.equal(capturedEnv?.TWINKLEBOT_VERIFY_CODESIGN, "1");
    if (process.platform !== "win32") {
      const workDirMode = fs.statSync(path.dirname(res.scriptPath)).mode & 0o777;
      assert.equal(workDirMode, 0o700);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("main.ts, tray.ts, and landing/app.ts contain required security and release-selection guards", () => {
  const mainSrc = fs.readFileSync(path.join(ROOT, "src", "electron", "main.ts"), "utf8");
  assert.match(mainSrc, /function isLoopbackHttpUrl\(/);
  assert.match(mainSrc, /function isSameOriginUrl\(/);
  assert.match(mainSrc, /function assertTrustedMainIpcSender\(/);
  assert.match(mainSrc, /wc\.on\("will-navigate"/);
  assert.match(mainSrc, /isTrustedGithubReleaseUrl\(finalUrl\)/);
  assert.match(mainSrc, /verifyCodesign:\s*true/);
  assert.match(mainSrc, /backendSupervisor\.getStopTimeoutMs\(\)/);
  assert.equal(/url\.startsWith\(backendUrl\)/.test(mainSrc), false);

  const traySrc = fs.readFileSync(path.join(ROOT, "src", "electron", "tray.ts"), "utf8");
  assert.match(traySrc, /function isSameTrayFileUrl\(/);
  assert.match(traySrc, /parsed\.host\.toLowerCase\(\) !== trayHtmlUrl\.host\.toLowerCase\(\)/);
  assert.match(traySrc, /function assertTrustedTraySender\(/);
  assert.match(traySrc, /win\.webContents\.setWindowOpenHandler\(\(\) => \(\{ action: "deny" \}\)\)/);
  assert.match(traySrc, /win\.webContents\.on\("will-navigate"/);
  const trayChecks = traySrc.match(/assertTrustedTraySender\(ev\);/g) || [];
  assert.equal(trayChecks.length, 6);

  const landingSrc = fs.readFileSync(path.join(ROOT, "src", "landing", "app.ts"), "utf8");
  assert.match(landingSrc, /ota-\|prompts-\|ota-channel/);
  assert.match(landingSrc, /linux\.\*\\\.tar\\\.gz\$/i);
  assert.equal(/pickAsset\(\/\\\.tar\\\.gz\$\/i\)/.test(landingSrc), false);
});
