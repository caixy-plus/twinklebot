import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { htmlToReadableText } from "../src/lib/mail-client.js";
import { upsertMailAccount } from "../src/lib/mail-accounts.js";
import { createLocalCrypto } from "../src/lib/local-crypto.js";
import { estimateModelCost } from "../src/agent/pricing.js";
import { fetchDeepSeekBalance } from "../src/lib/provider-billing.js";
import { createOpenAiOAuthManager } from "../src/lib/openai-oauth.js";
import {
  createRelayManager,
  generateServerTemplates,
} from "../src/lib/relay-manager.js";
import { createHostBridge } from "../src/lib/host-bridge.js";
import { createProxiedFetch } from "../src/lib/channel-integrations.js";
import { LocalChromeManager } from "../src/lib/local-chrome-cdp.js";
import { createPromptOtaManager } from "../src/lib/prompt-ota.js";

test("htmlToReadableText drops out-of-range numeric HTML entities without throwing RangeError", () => {
  assert.equal(htmlToReadableText("<p>ok &#65; &#9999999999; &#1114112; &#128512;</p>"), "ok A   😀");
});

test("createLocalCrypto rejects invalid AES-GCM IV and auth tag lengths", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-crypto-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cryptoMgr = createLocalCrypto(dir);
  const env = cryptoMgr.encryptJson({ ok: true });
  assert.deepEqual(cryptoMgr.decryptJson(env), { ok: true });

  assert.throws(
    () =>
      cryptoMgr.decryptJson({
        ...env,
        iv: Buffer.alloc(16).toString("base64"),
      }),
    /IV length/i
  );
  assert.throws(
    () =>
      cryptoMgr.decryptJson({
        ...env,
        tag: Buffer.alloc(8).toString("base64"),
      }),
    /auth tag length/i
  );
});

test("estimateModelCost and fetchDeepSeekBalance guard non-finite numbers", async () => {
  const cost = estimateModelCost("gemini-2.5-flash", {
    input: Number.POSITIVE_INFINITY,
    output: Number.NEGATIVE_INFINITY,
    cached: Number.NaN,
    thoughts: Number.POSITIVE_INFINITY,
  });
  assert.equal(Number.isFinite(cost.costNative), true);
  assert.equal(cost.costNative, 0);

  const bal = await fetchDeepSeekBalance(
    {
      id: "ds",
      name: "DeepSeek",
      type: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiKey: "sk-test",
    } as any,
    {
      resolveApiKeyFn: () => "sk-test",
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: "CNY",
                total_balance: "Infinity",
                granted_balance: "-5",
                topped_up_balance: "NaN",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        )) as typeof fetch,
    }
  );
  assert.equal(bal.totalNative, 0);
  assert.equal(bal.grantedNative, 0);
  assert.equal(bal.toppedUpNative, 0);
});

test("createOpenAiOAuthManager refresh does not resurrect disconnected account or clobber concurrent login", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-oauth-race-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const cryptoMgr = createLocalCrypto(dir);
  const storePath = path.join(dir, "openai-oauth.json");
  const writeAccount = (refreshToken: string, accessToken: string) => {
    cryptoMgr.writeEncryptedJsonFile(storePath, {
      hostId: "host-test",
      accounts: {
        openai: {
          providerId: "openai",
          accessToken,
          refreshToken,
          expiresAt: 0,
          grantedPlanUsage: true,
          updatedAt: Date.now(),
        },
      },
    });
  };

  let releaseRefresh!: () => void;
  const refreshStarted = new Promise<void>((res) => {
    releaseRefresh = res;
  });
  let finishRefresh!: () => void;
  const refreshGate = new Promise<void>((res) => {
    finishRefresh = res;
  });

  const mgr = createOpenAiOAuthManager({
    dataDir: dir,
    fetchImpl: (async (url: any) => {
      if (String(url).includes("/oauth/token")) {
        releaseRefresh();
        await refreshGate;
        return new Response(
          JSON.stringify({
            access_token: "stale-refreshed-access",
            refresh_token: "stale-refreshed-refresh",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
  });

  // Case 1: disconnected during refresh
  writeAccount("rt-old", "at-old");
  const p1 = mgr.getValidAccessToken("openai", { forceRefresh: true });
  await refreshStarted;
  await mgr.disconnect("openai");
  finishRefresh();
  await assert.rejects(p1);
  assert.equal(mgr.hasConnectedAccount("openai"), false);

  // Case 2: replaced by concurrent login during refresh
  let signalRefresh2Started!: () => void;
  const refresh2Started = new Promise<void>((res) => {
    signalRefresh2Started = res;
  });
  let finishRefresh2!: () => void;
  const gate2 = new Promise<void>((res) => {
    finishRefresh2 = res;
  });
  const mgr2 = createOpenAiOAuthManager({
    dataDir: dir,
    fetchImpl: (async () => {
      signalRefresh2Started();
      await gate2;
      return new Response(
        JSON.stringify({
          access_token: "old-login-refreshed",
          refresh_token: "old-login-rt-new",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch,
  });
  writeAccount("rt-login-1", "at-login-1");
  const p2 = mgr2.getValidAccessToken("openai", { forceRefresh: true });
  await refresh2Started;
  writeAccount("rt-login-2", "at-login-2");
  finishRefresh2();
  await assert.rejects(p2);
  const stored = cryptoMgr.readEncryptedJsonFile<any>(storePath, {});
  assert.equal(stored.accounts.openai.refreshToken, "rt-login-2");
  assert.equal(stored.accounts.openai.accessToken, "at-login-2");
  assert.equal(stored.accounts.openai.lastError, undefined);
});

test("upsertMailAccount re-reads accounts after async verifyFn to avoid lost updates and resurrection", async () => {
  let state: { accounts: any[] } = {
    accounts: [
      {
        id: "acc-1",
        provider: "custom-mail",
        email: "a@example.com",
        password: "secret",
        inboundHost: "imap.example.com",
        smtpHost: "smtp.example.com",
        enabled: true,
        isDefault: false,
      },
    ],
  };
  const store = {
    readMailAuth: () => structuredClone(state),
    writeMailAuth: (next: any) => {
      state = structuredClone(next);
    },
  };

  // Concurrent add while updating acc-1
  const resAdd = await upsertMailAccount(
    store,
    { id: "acc-1", label: "updated" },
    {
      verify: true,
      verifyFn: async () => {
        state.accounts.push({
          id: "acc-2",
          provider: "custom-mail",
          email: "b@example.com",
          password: "secret",
          inboundHost: "imap.example.com",
          smtpHost: "smtp.example.com",
          enabled: true,
          isDefault: false,
        });
        return { messages: 1, latencyMs: 5 } as any;
      },
    }
  );
  assert.equal(resAdd.ok, true);
  assert.equal(state.accounts.length, 2);
  assert.ok(state.accounts.some((a) => a.id === "acc-2"));

  // Concurrent delete while updating acc-1 returns 404
  const resDel = await upsertMailAccount(
    store,
    { id: "acc-1", label: "should-not-resurrect" },
    {
      verify: true,
      verifyFn: async () => {
        state.accounts = state.accounts.filter((a) => a.id !== "acc-1");
        return { messages: 0, latencyMs: 5 } as any;
      },
    }
  );
  assert.equal(resDel.ok, false);
  assert.equal(resDel.status, 404);
  assert.equal(state.accounts.some((a) => a.id === "acc-1"), false);
});

test("relay-manager escapes TOML token, requires non-404 authed response for authEnforced, buffers split lines, and queues start after stop", async (t) => {
  const templates = generateServerTemplates({
    frpAuthToken: 'abc"def\\ghi',
  });
  assert.match(templates.frpsToml, /auth\.token = "abc\\"def\\\\ghi"/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-relay-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const spawned: any[] = [];
  let relayCfg: any = {
    mode: "frpc",
    enabled: true,
    publicUrl: "https://relay.example.com",
    accessToken: "super-secret-relay-token-123456",
    relayLocalPort: 3231,
    enforceAuthOnRelayPort: true,
    preventIdleSleep: false,
    frpc: {
      binaryPath: "/usr/bin/true",
      serverAddr: "relay.example.com",
      serverPort: 443,
      transportProtocol: "wss",
      wsPath: "/~!frp",
      tlsEnable: false,
      authToken: "frp-secret-token-abcdef",
      proxyName: "tb",
      remotePort: 13230,
    },
  };

  const mgr = createRelayManager({
    dataDir: dir,
    store: {
      dataDir: dir,
      readRelayAuth: () => relayCfg,
      writeRelayAuth: (next: any) => {
        relayCfg = next;
      },
    },
    execSyncFn: (() => "0.60.0") as any,
    fetchImpl: (async () => new Response("Not found", { status: 404 })) as typeof fetch,
    spawnFn: (() => {
      const child: any = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.pid = 1000 + spawned.length;
      child.kill = () => {
        child.killed = true;
        setTimeout(() => child.emit("exit", 0, "SIGTERM"), 20);
      };
      spawned.push(child);
      return child;
    }) as any,
  });

  // 404 for both authed & unauthed must NOT report authEnforced = true
  const testRes = await mgr.testPublicEndpoint();
  assert.equal(testRes.withTokenStatus, 404);
  assert.equal(testRes.withoutTokenStatus, 404);
  assert.equal(testRes.authEnforced, false);

  // Split line carryover across chunks matches status and redacts secret
  const s1 = mgr.start();
  assert.equal(s1.ok, true);
  spawned[0].stdout.write("frp-secret-");
  spawned[0].stdout.write("token-abcdef login to server ");
  spawned[0].stdout.write("success\n");
  assert.equal(mgr.getStatus().runtime.status, "connected");
  const joinedLogs = mgr.getStatus().logs.join("\n");
  assert.equal(joinedLogs.includes("frp-secret-token-abcdef"), false);
  assert.equal(joinedLogs.includes("***REDACTED***"), true);

  // Calling start() while stop() is still waiting must defer spawn until old child exits
  const stopP = mgr.stop();
  const s2 = mgr.start();
  assert.equal(s2.status, "starting");
  assert.equal(spawned.length, 1);
  await stopP;
  assert.equal(spawned.length, 2);
  await mgr.stop();
});

test("createHostBridge deletes snake_case extra_env and extra_files after normalizing", async () => {
  let sentPayload: any = null;
  const bridge = createHostBridge({
    wsServer: {
      getClients: () => [{ id: "c1" }],
      sendToClient: (_id: string, payload: any) => {
        sentPayload = payload;
        queueMicrotask(() => bridge.resolveRpc(payload.rpcId, { ok: true, result: { ok: true } }));
        return true;
      },
    },
  });
  bridge.registerHostMeta("c1", { hostId: "h1", platform: "darwin" });

  await bridge.execute({
    name: "host_run_shell",
    args: {
      command: "echo $MY_VAR",
      extra_env: { MY_VAR: "hello" },
      extra_files: [{ env_var: "MY_FILE", content: "secret-content" }],
    },
  });
  assert.ok(sentPayload);
  assert.equal("extra_env" in sentPayload.args, false);
  assert.equal("extra_files" in sentPayload.args, false);
  assert.deepEqual(sentPayload.args.extraEnv, { MY_VAR: "hello" });
  assert.equal(sentPayload.args.extraFiles[0].envVar, "MY_FILE");
});

test("createProxiedFetch brackets IPv6 target hosts in HTTP CONNECT", async (t) => {
  let receivedReqLine = "";
  let receivedHost = "";
  const proxy = http.createServer();
  proxy.on("connect", (req, socket) => {
    receivedReqLine = `CONNECT ${req.url}`;
    receivedHost = String(req.headers.host || "");
    socket.write("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    socket.end();
  });
  await new Promise<void>((res) => proxy.listen(0, "127.0.0.1", res));
  t.after(() => proxy.close());
  const addr = proxy.address() as { port: number };

  const pFetch = createProxiedFetch(`http://127.0.0.1:${addr.port}`);
  await assert.rejects(() => pFetch("https://[::1]:8443/bot/getMe"));
  assert.equal(receivedReqLine, "CONNECT [::1]:8443");
  assert.equal(receivedHost, "[::1]:8443");
});

test("LocalChromeManager blocks symlink upload bypass, IPv6 loopback SSRF, and pre-aborted WS connect", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-cdp-sec-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const envFile = path.join(dir, ".env");
  const symlinkPath = path.join(dir, "innocent.txt");
  fs.writeFileSync(envFile, "SECRET=1\n");
  fs.symlinkSync(envFile, symlinkPath);

  const server = http.createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/json/version") {
      res.end(JSON.stringify({ Browser: "MockChrome" }));
      return;
    }
    if (req.url === "/json/list" || req.url === "/json") {
      res.end(
        JSON.stringify([
          { id: "tab1", type: "page", url: "about:blank", webSocketDebuggerUrl: "ws://127.0.0.1:1/devtools/page/1" },
        ])
      );
      return;
    }
    res.end("{}");
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const port = (server.address() as { port: number }).port;

  const mgr = new LocalChromeManager();
  t.after(async () => {
    await mgr.closeAll();
    server.close();
  });

  // Symlink pointing to .env must be denied
  const uploadRes = await mgr.executeTool(
    "browser_upload_file",
    { ref: "e1", paths: [symlinkPath] },
    { mode: "local_debug", sessionKey: "s1", settings: { debugPort: port } }
  );
  assert.equal(uploadRes.ok, false);
  assert.match(String(uploadRes.error || ""), /denied uploading sensitive local path/i);

  // Unspecified/expanded IPv6 loopback SSRF check
  for (const blockedUrl of [
    "http://[::]:3230/api/status",
    "http://[0:0:0:0:0:0:0:1]:3230/api/status",
    "http://[0:0:0:0:0:0:0:0]:3230/api/status",
  ]) {
    await assert.rejects(
      () =>
        mgr.executeTool(
          "browser_snapshot",
          { url: blockedUrl },
          { mode: "local_debug", sessionKey: "s1", settings: { debugPort: port }, blockedLocalPorts: [3230] }
        ),
      /blocked internal service port/i
    );
  }

  // Pre-aborted signal must not instantiate WebSocket
  const origWs = globalThis.WebSocket;
  let wsConstructed = 0;
  (globalThis as any).WebSocket = class {
    constructor() {
      wsConstructed += 1;
      throw new Error("should not be constructed");
    }
  };
  try {
    const ctrl = new AbortController();
    ctrl.abort();
    await assert.rejects(
      () =>
        mgr.executeTool(
          "browser_snapshot",
          { url: "https://example.com" },
          { mode: "local_debug", sessionKey: "s1", settings: { debugPort: port }, signal: ctrl.signal }
        ),
      /aborted/i
    );
    assert.equal(wsConstructed, 0);
  } finally {
    globalThis.WebSocket = origWs;
  }
});

test("createPromptOtaManager rejects oversized bundle and guards rollback against in-flight download", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-pota-test-"));
  const builtInDir = path.join(dir, "builtin-prompts");
  fs.mkdirSync(builtInDir, { recursive: true });
  fs.writeFileSync(path.join(builtInDir, "prompt-meta.json"), JSON.stringify({ promptBuild: "20260101.1" }));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const oversizedMgr = createPromptOtaManager({
    dataDir: path.join(dir, "d1"),
    appVersion: "1.0.0",
    builtInPromptsDir: builtInDir,
    allowLoopbackForTest: true,
    fetchImpl: (async () =>
      new Response("tiny", {
        status: 200,
        headers: { "content-length": String(25 * 1024 * 1024) },
      })) as typeof fetch,
  });
  t.after(() => oversizedMgr.dispose());

  const ovRes = await oversizedMgr.checkAndApply({
    bundle: {
      target: "prompts",
      schemaVersion: 1,
      minCoreVersion: "1.0.0",
      promptBuild: "20260201.1",
      sha256: "a".repeat(64),
      sizeBytes: 25 * 1024 * 1024,
      bundleUrl: "http://127.0.0.1:9999/prompts.tar.gz",
    },
  });
  assert.equal(ovRes.ok, false);
  assert.match(String(ovRes.error || ""), /max size/i);

  let releaseDownload!: () => void;
  const downloadGate = new Promise<void>((res) => {
    releaseDownload = res;
  });
  const raceMgr = createPromptOtaManager({
    dataDir: path.join(dir, "d2"),
    appVersion: "1.0.0",
    builtInPromptsDir: builtInDir,
    allowLoopbackForTest: true,
    fetchImpl: (async () => {
      await downloadGate;
      return new Response("payload", { status: 200 });
    }) as typeof fetch,
  });
  t.after(() => raceMgr.dispose());

  const checkPromise = raceMgr.checkAndApply({
    bundle: {
      target: "prompts",
      schemaVersion: 1,
      minCoreVersion: "1.0.0",
      promptBuild: "20260201.2",
      sha256: "b".repeat(64),
      sizeBytes: 7,
      bundleUrl: "http://127.0.0.1:9999/prompts.tar.gz",
    },
  });
  raceMgr.rollbackToBuiltIn("user-rollback");

  // Immediate retry after rollback must start a fresh check instead of returning the stale inFlightCheck
  const retryRes = await raceMgr.checkAndApply({ manifest: { bundles: {} } as any });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.reason, "no-prompt-bundle");

  releaseDownload();
  const raceRes = await checkPromise;
  assert.equal(raceRes.ok, false);
  assert.equal(raceRes.reason, "superseded-by-rollback");
  assert.equal(raceMgr.getStatus().lastRollbackReason, "user-rollback");
});

test("relay-manager guards stale child events, skips transient stopped state on queued start, and cleans ephemeral temp dir", async (t) => {
  const spawned: any[] = [];
  const spawnedDirs: string[] = [];
  const observedStates: string[] = [];
  let relayCfg: any = {
    mode: "frpc",
    enabled: true,
    publicUrl: "https://relay.example.com",
    accessToken: "super-secret-relay-token-123456",
    relayLocalPort: 3231,
    enforceAuthOnRelayPort: true,
    preventIdleSleep: false,
    frpc: {
      binaryPath: "/usr/bin/true",
      serverAddr: "relay.example.com",
      serverPort: 443,
      transportProtocol: "wss",
      wsPath: "/~!frp",
      tlsEnable: false,
      authToken: "frp-secret-token-abcdef",
      proxyName: "tb",
      remotePort: 13230,
    },
  };

  let mgr!: ReturnType<typeof createRelayManager>;
  mgr = createRelayManager({
    store: {
      readRelayAuth: () => relayCfg,
      writeRelayAuth: (next: any) => {
        relayCfg = next;
      },
    },
    execSyncFn: (() => "0.60.0") as any,
    onStateChange: () => {
      observedStates.push(mgr.getStatus().runtime.status);
    },
    spawnFn: ((_bin: string, args: string[]) => {
      spawnedDirs.push(path.dirname(args[1]));
      const child: any = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.pid = 2000 + spawned.length;
      child.kill = () => {
        child.killed = true;
        setTimeout(() => child.emit("exit", 0, "SIGTERM"), 20);
      };
      spawned.push(child);
      return child;
    }) as any,
  });

  t.after(async () => {
    await mgr.stop();
    for (const d of spawnedDirs) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });

  assert.equal(mgr.start().ok, true);
  assert.equal(spawnedDirs.length, 1);
  assert.ok(path.basename(spawnedDirs[0]).startsWith("tb-relay-"));
  assert.equal(fs.existsSync(spawnedDirs[0]), true);

  // Stop + queued start must not emit transient "stopped" state and must clean up first temp dir
  observedStates.length = 0;
  const stopP = mgr.stop();
  const s2 = mgr.start();
  assert.equal(s2.status, "starting");
  await stopP;

  assert.equal(spawned.length, 2);
  assert.equal(fs.existsSync(spawnedDirs[0]), false);
  assert.equal(fs.existsSync(spawnedDirs[1]), true);
  assert.equal(observedStates.includes("stopped"), false);

  // Stale stdout and error events from child1 must be ignored while child2 is active
  spawned[0].stdout.write("login to server success\n");
  spawned[0].emit("error", new Error("stale-frpc-err"));
  assert.equal(mgr.getStatus().runtime.status, "starting");
  assert.equal(mgr.getStatus().runtime.lastError, "");

  // Stopping child2 must clean up its ephemeral temp dir
  await mgr.stop();
  assert.equal(fs.existsSync(spawnedDirs[1]), false);
  assert.equal(mgr.getStatus().runtime.status, "stopped");
});

test("LocalChromeManager reference-counts inflight launches and checks abort before mkdirSync/spawn", async (t) => {
  const mgr = new LocalChromeManager();
  t.after(() => mgr.closeAll());

  // Pre-aborted signal must reject immediately in both helpers
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => (mgr as any).spawnChromeAndWaitReady("/nonexistent/chrome", [], 1, preAborted.signal),
    /aborted/i
  );
  await assert.rejects(
    () =>
      (mgr as any).launchSessionInternal(
        "headless:pre",
        { debugPort: 9222, executablePath: process.execPath },
        { mode: "local_headless", sessionKey: "pre", signal: preAborted.signal }
      ),
    /aborted/i
  );

  // Refcounted inflight launches: aborting one caller must not abort shared launch while another waits
  const origLaunch = (mgr as any).launchSessionInternal.bind(mgr);
  let launchCalls = 0;
  let capturedSignals: AbortSignal[] = [];
  let resolveDeferred!: (sess: any) => void;
  let createDeferred = (signal: AbortSignal) => {
    launchCalls += 1;
    return new Promise<any>((res, rej) => {
      resolveDeferred = res;
      signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
    });
  };
  (mgr as any).launchSessionInternal = (_key: string, _norm: any, opts: any) => {
    capturedSignals.push(opts.signal);
    return createDeferred(opts.signal);
  };
  t.after(() => {
    (mgr as any).launchSessionInternal = origLaunch;
  });

  const c1 = new AbortController();
  const c2 = new AbortController();
  const p1 = (mgr as any).ensureSession({
    mode: "local_headless",
    sessionKey: "shared-1",
    signal: c1.signal,
  });
  const p2 = (mgr as any).ensureSession({
    mode: "local_headless",
    sessionKey: "shared-1",
    signal: c2.signal,
  });
  assert.equal(launchCalls, 1);

  c1.abort();
  await assert.rejects(p1, /aborted/i);
  assert.equal(capturedSignals[0].aborted, false);

  const fakeSession = { key: "headless:shared-1", port: 9222 };
  resolveDeferred(fakeSession);
  assert.equal(await p2, fakeSession);

  // Aborting all waiters must abort the shared launch signal
  const c3 = new AbortController();
  const c4 = new AbortController();
  const p3 = (mgr as any).ensureSession({
    mode: "local_headless",
    sessionKey: "shared-2",
    signal: c3.signal,
  });
  const p4 = (mgr as any).ensureSession({
    mode: "local_headless",
    sessionKey: "shared-2",
    signal: c4.signal,
  });
  assert.equal(launchCalls, 2);

  c3.abort();
  await assert.rejects(p3, /aborted/i);
  assert.equal(capturedSignals[1].aborted, false);

  c4.abort();
  await assert.rejects(p4, /aborted/i);
  assert.equal(capturedSignals[1].aborted, true);
});
