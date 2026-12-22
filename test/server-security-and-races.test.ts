import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createStore } from "../src/store/index.js";
import { createServer } from "../src/server/index.js";
import {
  appendTokenToRelativeAssetUrl,
  extractNovncRoutingParams,
  rewriteNovncCssAssets,
  serializeJsonForInlineScript,
  createNovncUpgradeHandler,
  handleStaticAndNoVnc,
} from "../src/server/static.js";
import {
  canonicalizePathSync,
  isInsideAllowedRoots,
  parseJsonBody,
} from "../src/server/http-utils.js";
import {
  createDeviceAuthManager,
  isLoopbackHostHeader,
  isSameOriginRequest,
  isTrustedCorsOrigin,
  safeTokenMatch,
} from "../src/lib/device-auth.js";
import {
  createAccountDirectoryActions,
  isLocalDesktopControlRequest,
} from "../src/server/routes/relay.js";
import {
  handleSystemRoutes,
  runDueLiveBalanceRefreshes,
} from "../src/server/routes/system.js";
import { handleSessionRoutes } from "../src/server/routes/sessions.js";
import { createRuntimeState } from "../src/lib/runtime-state.js";

function makeTempDir(prefix = "tb-sec-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function listenHttp(server: http.Server): Promise<{ port: number; baseUrl: string }> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as net.AddressInfo;
  return { port: addr.port, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function closeHttp(server: http.Server): Promise<void> {
  (server as any).closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

test("noVNC routing params allowlist keys, escape script JSON, and fix CSS @import", async (t) => {
  const params = new URLSearchParams();
  params.set("source", "mac");
  params.set("tenant_1", "ok");
  params.set("</script><script>alert(1)//", "xss");
  params.set("__proto__", "pollute");
  params.set("constructor", "bad");
  params.set("a".repeat(65), "too-long");
  params.set("token", "builtin-ignored");

  const extracted = extractNovncRoutingParams(params);
  assert.deepEqual(extracted, { source: "mac", tenant_1: "ok" });

  const serialized = serializeJsonForInlineScript(["a</script>b\u2028c\u2029d"]);
  assert.equal(serialized.includes("</script>"), false);
  assert.equal(serialized.includes("\u2028"), false);
  assert.equal(serialized.includes("\u2029"), false);
  assert.ok(serialized.includes("\\u003c/script\\u003e"));
  assert.ok(serialized.includes("\\u2028"));
  assert.ok(serialized.includes("\\u2029"));

  const rewrittenCss = rewriteNovncCssAssets('@import "base.css";', "tok123");
  assert.equal(rewrittenCss, '@import "base.css?token=tok123";');
  assert.equal(rewrittenCss.includes(");"), false);

  // Verify live /novnc/vnc.html proxy escapes/drops malicious key and enforces response byte cap + proxyRes error handling
  const upstream = http.createServer((req, res) => {
    if (req.url?.startsWith("/vnc.html")) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><head></head><body>ok</body></html>");
      return;
    }
    if (req.url?.startsWith("/huge.js")) {
      res.writeHead(200, { "Content-Type": "text/javascript" });
      res.end("x".repeat(9 * 1024 * 1024));
      return;
    }
    if (req.url?.startsWith("/hang")) {
      // intentionally never respond
      return;
    }
    res.writeHead(404);
    res.end("missing");
  });
  const up = await listenHttp(upstream);
  t.after(() => closeHttp(upstream));

  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const srv = createServer({
    config: {
      port: 0,
      host: "127.0.0.1",
      dataDir: tmpDir,
      writeRoots: [tmpDir],
      novncProxyTarget: up.baseUrl,
      novncUrl: `${up.baseUrl}/vnc.html`,
    },
    store,
    executor: { async health() { return { ok: true }; }, async call() { return {}; } },
  });
  const app = await listenHttp(srv);
  t.after(() => closeHttp(srv));

  const xssKey = encodeURIComponent("</script><script>alert(1)//");
  const vncRes = await fetch(`${app.baseUrl}/novnc/vnc.html?source=mac&${xssKey}=1`);
  assert.equal(vncRes.status, 200);
  const vncHtml = await vncRes.text();
  assert.equal(vncHtml.includes("alert(1)"), false);
  assert.ok(vncHtml.includes('"source"'));

  const hugeRes = await fetch(`${app.baseUrl}/novnc/huge.js?source=mac`);
  assert.equal(hugeRes.status, 502);
  const hugeJson: any = await hugeRes.json();
  assert.match(String(hugeJson.error || ""), /too large/i);
});

test("noVNC WS upgrade strips auth headers before forwarding upstream", async (t) => {
  let receivedHeaders = "";
  const upstream = net.createServer((socket) => {
    socket.once("data", (buf) => {
      receivedHeaders = buf.toString("utf8");
      socket.end("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const upPort = (upstream.address() as net.AddressInfo).port;
  t.after(() => upstream.close());

  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const ctx: any = {
    effectiveNovncProxyTarget: `http://127.0.0.1:${upPort}`,
    runtimeState: createRuntimeState({ deployEnv: "local" }),
    deviceAuth: createDeviceAuthManager(store),
    finalConfig: {},
    store,
  };

  const clientSide = new net.Socket();
  const serverSide = new EventEmitter() as any;
  serverSide.destroyed = false;
  serverSide.write = () => true;
  serverSide.end = () => {};
  serverSide.destroy = () => {
    serverSide.destroyed = true;
  };
  serverSide.pipe = () => serverSide;
  clientSide.destroy();

  const req: any = {
    headers: {
      host: `127.0.0.1:${upPort}`,
      upgrade: "websocket",
      connection: "Upgrade",
      authorization: `Bearer ${["test", "device", "tok"].join("-")}`,
      cookie: "tb_relay_auth=secret-relay-tok",
      "x-local-token": "secret-local-tok",
      "x-local-control-token": "secret-ctrl-tok",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
      "sec-websocket-version": "13",
    },
    socket: { remoteAddress: "127.0.0.1" },
  };
  const handler = createNovncUpgradeHandler(ctx);
  handler(req, serverSide, Buffer.alloc(0), new URL(`http://127.0.0.1:${upPort}/novnc/websockify?token=qtok`));

  await new Promise((r) => setTimeout(r, 80));
  assert.match(receivedHeaders, /GET \/websockify HTTP\/1\.1/);
  const lower = receivedHeaders.toLowerCase();
  assert.equal(lower.includes("authorization:"), false);
  assert.equal(lower.includes("cookie:"), false);
  assert.equal(lower.includes("x-local-token:"), false);
  assert.equal(lower.includes("x-local-control-token:"), false);
  assert.equal(lower.includes("qtok"), false);
});

test("CORS origin reflection and loopback auth bypass reject untrusted cross-origin and null origins", async (t) => {
  assert.equal(
    isSameOriginRequest({ headers: { host: "127.0.0.1:3230", origin: "http://127.0.0.1:3230" } }),
    true
  );
  assert.equal(
    isSameOriginRequest({ headers: { host: "127.0.0.1:3230", origin: "https://evil.example" } }),
    false
  );
  assert.equal(
    isSameOriginRequest({ headers: { host: "127.0.0.1:3230", origin: "null" } }),
    false
  );
  assert.equal(
    isTrustedCorsOrigin({ headers: { host: "127.0.0.1:3230", origin: "https://evil.example" } }),
    false
  );
  assert.equal(
    isTrustedCorsOrigin({ headers: { host: "127.0.0.1:3230", origin: "capacitor://localhost" } }),
    true
  );
  assert.equal(
    isTrustedCorsOrigin({ headers: { host: "127.0.0.1:3230", origin: "http://127.0.0.1:9999" } }),
    true
  );

  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const srv = createServer({
    config: { port: 0, host: "127.0.0.1", dataDir: tmpDir, writeRoots: [tmpDir] },
    store,
    executor: { async health() { return { ok: true }; }, async call() { return {}; } },
  });
  const app = await listenHttp(srv);
  t.after(() => closeHttp(srv));

  // Cross-origin loopback request must NOT bypass auth or reflect ACAO
  const evilRes = await fetch(`${app.baseUrl}/api/sessions`, {
    headers: { Origin: "https://evil.example" },
  });
  assert.equal(evilRes.status, 401);
  assert.equal(evilRes.headers.get("access-control-allow-origin"), null);

  // Opaque null origin (sandboxed iframe / data URL) must NOT bypass auth
  const nullRes = await fetch(`${app.baseUrl}/api/sessions`, {
    headers: { Origin: "null" },
  });
  assert.equal(nullRes.status, 401);
  assert.equal(nullRes.headers.get("access-control-allow-origin"), null);

  // Cross-port loopback origin also cannot bypass auth without a token
  const crossPortRes = await fetch(`${app.baseUrl}/api/sessions`, {
    headers: { Origin: "http://127.0.0.1:9999" },
  });
  assert.equal(crossPortRes.status, 401);

  // Trusted local/app OPTIONS preflight succeeds with ACAO
  const capPreflight = await fetch(`${app.baseUrl}/api/sessions`, {
    method: "OPTIONS",
    headers: { Origin: "capacitor://localhost" },
  });
  assert.equal(capPreflight.status, 204);
  assert.equal(capPreflight.headers.get("access-control-allow-origin"), "capacitor://localhost");

  // Bearer preflight works for remote web clients
  const bearerPreflight = await fetch(`${app.baseUrl}/api/sessions`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://remote-client.example",
      "Access-Control-Request-Headers": "authorization, content-type",
    },
  });
  assert.equal(bearerPreflight.status, 204);
  assert.equal(bearerPreflight.headers.get("access-control-allow-origin"), "https://remote-client.example");

  // Same-origin loopback works normally
  const sameOriginRes = await fetch(`${app.baseUrl}/api/sessions`, {
    headers: { Origin: app.baseUrl },
  });
  assert.equal(sameOriginRes.status, 200);
  assert.equal(sameOriginRes.headers.get("access-control-allow-origin"), app.baseUrl);
});

test("GET /api/accounts?sync=1 hides secrets from paired non-loopback LAN devices and relay.ts extracts access_token", async (t) => {
  const tmpDir = makeTempDir();
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const store = createStore(tmpDir);
  const actions = createAccountDirectoryActions({
    store,
    getOwnDeployEnv: () => "local",
  });
  const added = await actions.upsert({
    name: "CloudNode",
    baseUrl: "https://cloud.example.com?access_token=inline-acc-tok-999",
    probe: false,
  });
  assert.equal(added.ok, true);
  if (added.ok && "account" in added) {
    assert.equal(added.account?.baseUrl, "https://cloud.example.com");
  } else {
    assert.fail("expected account property on successful upsert");
  }
  const secretEntry = actions.list({ includeSecrets: true })[0] as { authToken?: string };
  assert.equal(secretEntry.authToken, "inline-acc-tok-999");

  assert.equal(
    isLocalDesktopControlRequest({
      socket: { remoteAddress: "192.168.1.50" },
      headers: {},
    }),
    false
  );
  assert.equal(
    isLocalDesktopControlRequest({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:3230", origin: "https://evil.example" },
    }),
    false
  );

  // Use real server with a paired LAN token and send a spoofed non-loopback/cross-origin sync=1 call
  const srv = createServer({
    config: { port: 0, host: "127.0.0.1", dataDir: tmpDir, writeRoots: [tmpDir] },
    store,
    executor: { async health() { return { ok: true }; }, async call() { return {}; } },
  });
  const app = await listenHttp(srv);
  t.after(() => closeHttp(srv));

  // Local desktop gets plaintext authToken for sync
  const localSync = await fetch(`${app.baseUrl}/api/accounts?sync=1`).then((r) => r.json());
  assert.equal(localSync.accounts[0].authToken, "inline-acc-tok-999");

  // Cross-origin request with paired device token must NOT get plaintext secrets
  const devAuth = createDeviceAuthManager(store);
  const pr = devAuth.createPairingRequest({ deviceName: "Phone", platform: "ios" });
  const verified = devAuth.verifyPairing({ pairingId: pr.pairingId, code: pr.code });
  const remoteSync = await fetch(`${app.baseUrl}/api/accounts?sync=1`, {
    headers: {
      Authorization: `Bearer ${verified.deviceToken}`,
      Origin: "capacitor://localhost",
    },
  }).then((r) => r.json());
  assert.equal(remoteSync.accounts[0].authToken, undefined);
  assert.equal(remoteSync.accounts[0].hasAuthToken, true);
});

test("symlink escapes are blocked in isInsideAllowedRoots, workspace/file, files/meta, files/open, and static serving", async (t) => {
  const rootDir = makeTempDir("tb-sym-");
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const allowedDir = path.join(rootDir, "workspace");
  const outsideDir = path.join(rootDir, "outside");
  const publicDir = path.join(rootDir, "public");
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(publicDir, { recursive: true });

  const outsideSecret = path.join(outsideDir, "secret.txt");
  const envFile = path.join(outsideDir, ".env");
  fs.writeFileSync(outsideSecret, "TOP_SECRET");
  fs.writeFileSync(envFile, "API_KEY=leak");

  const escapeLink = path.join(allowedDir, "escape.txt");
  const envLink = path.join(allowedDir, "innocent.txt");
  const staticEscapeLink = path.join(publicDir, "leak.txt");
  fs.symlinkSync(outsideSecret, escapeLink);
  fs.symlinkSync(envFile, envLink);
  fs.symlinkSync(outsideSecret, staticEscapeLink);

  assert.equal(isInsideAllowedRoots(escapeLink, [allowedDir]), false);
  assert.equal(isInsideAllowedRoots(envLink, [allowedDir]), false);
  assert.equal(canonicalizePathSync(escapeLink), canonicalizePathSync(outsideSecret));

  const store = createStore(path.join(rootDir, "data"));
  const srv = createServer({
    config: {
      port: 0,
      host: "127.0.0.1",
      dataDir: path.join(rootDir, "data"),
      writeRoots: [allowedDir],
    },
    store,
    executor: { async health() { return { ok: true }; }, async call() { return {}; } },
  });
  const app = await listenHttp(srv);
  t.after(() => closeHttp(srv));

  assert.equal(
    (await fetch(`${app.baseUrl}/api/workspace/file?path=${encodeURIComponent(escapeLink)}`)).status,
    403
  );
  assert.equal(
    (await fetch(`${app.baseUrl}/api/files/meta?path=${encodeURIComponent(envLink)}`)).status,
    403
  );
  assert.equal(
    (
      await fetch(`${app.baseUrl}/api/files/open`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: envLink }),
      })
    ).status,
    403
  );

  // Non-local paired client is blocked from /api/files/meta and /api/files/open
  const devAuth = createDeviceAuthManager(store);
  const pr = devAuth.createPairingRequest({ deviceName: "Tablet", platform: "android" });
  const verified = devAuth.verifyPairing({ pairingId: pr.pairingId, code: pr.code });
  assert.equal(
    (
      await fetch(`${app.baseUrl}/api/files/meta?path=${encodeURIComponent(escapeLink)}`, {
        headers: {
          Authorization: `Bearer ${verified.deviceToken}`,
          Origin: "capacitor://localhost",
        },
      })
    ).status,
    403
  );
  assert.equal(
    (
      await fetch(`${app.baseUrl}/api/files/open`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${verified.deviceToken}`,
          Origin: "capacitor://localhost",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ path: outsideSecret }),
      })
    ).status,
    403
  );

  // Direct test of static containment blocking symlink escape
  let statusCode = 0;
  let body = "";
  const mockRes: any = {
    writeHead(code: number) {
      statusCode = code;
    },
    end(chunk?: any) {
      body = chunk ? chunk.toString("utf8") : "";
    },
  };
  handleStaticAndNoVnc(
    {} as any,
    mockRes,
    new URL("http://127.0.0.1/leak.txt"),
    "/leak.txt",
    "GET",
    {
      publicDir,
      projectRoot: rootDir,
      runtimeState: createRuntimeState({ deployEnv: "local" }),
    } as any
  );
  assert.equal(statusCode, 404);
  assert.equal(body.includes("TOP_SECRET"), false);
});

test("deleteSession cleans matching schedules and prevents appendEvent/saveHistory from recreating orphans", () => {
  const tmpDir = makeTempDir("tb-del-");
  try {
    const store = createStore(tmpDir);
    const botA = store.createSession({ title: "Bot A" });
    const botB = store.createSession({ title: "Bot B" });
    store.appendEvent(botA.id, { type: "user", text: "hi" });
    store.saveHistory(botA.id, [{ type: "user_input", content: [{ type: "text", text: "hi" }] }]);
    store.writeSchedules([
      { id: "sched-a", sessionId: botA.id, title: "A job", prompt: "go", cron: "0 9 * * *", enabled: true },
      { id: "sched-b", sessionId: botB.id, title: "B job", prompt: "go", cron: "0 9 * * *", enabled: true },
    ]);

    assert.equal(store.deleteSession(botA.id), true);

    const remainingSchedules = store.readSchedules();
    assert.deepEqual(remainingSchedules.map((s) => s.id), ["sched-b"]);

    // Unwinding writes after deletion must NOT recreate orphaned .ndjson / .history.json
    const orphanEv = store.appendEvent(botA.id, { type: "assistant", text: "late write" });
    assert.equal(orphanEv.seq, 0);
    store.saveHistory(botA.id, [{ type: "text", text: "late history" }]);

    const sessionsDir = path.join(tmpDir, "sessions");
    assert.equal(fs.existsSync(path.join(sessionsDir, `${botA.id}.json`)), false);
    assert.equal(fs.existsSync(path.join(sessionsDir, `${botA.id}.ndjson`)), false);
    assert.equal(fs.existsSync(path.join(sessionsDir, `${botA.id}.history.json`)), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("async providerBilling live refresh preserves concurrent edits and does not resurrect deleted providers", async () => {
  const tmpDir = makeTempDir("tb-bill-");
  try {
    const store = createStore(tmpDir);
    let providers = [
      {
        id: "ds-keep",
        name: "DeepSeek Keep",
        type: "deepseek",
        baseUrl: "https://api.deepseek.com",
        apiKey: "sk-keep",
        enabled: true,
        models: ["deepseek-chat"],
      },
      {
        id: "ds-del",
        name: "DeepSeek Deleted",
        type: "deepseek",
        baseUrl: "https://api.deepseek.com",
        apiKey: "sk-del",
        enabled: true,
        models: ["deepseek-chat"],
      },
    ];
    store.writeSettings({
      providerBilling: {
        "ds-keep": { currency: "CNY", autoRefreshMinutes: 15 },
        "ds-del": { currency: "CNY", autoRefreshMinutes: 15 },
      },
    });

    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const ctx: any = {
      store,
      finalConfig: { defaultModel: "deepseek-chat" },
      resolveRawProviders: () => providers,
      broadcastEvent: () => {},
      billingFetchImpl: async () => {
        await gate;
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              { currency: "CNY", total_balance: "88.50", granted_balance: "0", topped_up_balance: "88.50" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      },
    };

    const refreshPromise = runDueLiveBalanceRefreshes(ctx, Date.now());
    // While fetch is in flight: edit ds-keep's autoRefreshMinutes AND delete ds-del
    providers = [providers[0]];
    store.writeSettings({
      providerBilling: {
        "ds-keep": { currency: "CNY", autoRefreshMinutes: 60 },
      },
    });
    releaseFetch();
    await refreshPromise;

    const after = store.readSettings().providerBilling;
    assert.equal(after["ds-keep"].autoRefreshMinutes, 60);
    assert.equal(after["ds-keep"].liveTotalNative, 88.5);
    assert.equal("ds-del" in after, false);

    // Also verify single-provider POST /api/billing/providers/:id/refresh doesn't resurrect
    let releaseSingle!: () => void;
    const singleGate = new Promise<void>((resolve) => {
      releaseSingle = resolve;
    });
    ctx.billingFetchImpl = async () => {
      await singleGate;
      return new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: "CNY", total_balance: "12.00", granted_balance: "0", topped_up_balance: "12.00" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };
    const mockRes: any = {
      writeHead() {},
      end() {},
    };
    const singlePromise = handleSystemRoutes(
      {} as any,
      mockRes,
      new URL("http://127.0.0.1/api/billing/providers/ds-keep/refresh"),
      "/api/billing/providers/ds-keep/refresh",
      "POST",
      ctx
    );
    providers = [];
    store.writeSettings({ providerBilling: {} });
    releaseSingle();
    await singlePromise;
    assert.deepEqual(store.readSettings().providerBilling, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SSE /api/events cleans up idempotently on write failure and res close/error", async () => {
  let subscriber: ((ev: any) => void) | null = null;
  let unsubCount = 0;
  const req = new EventEmitter() as any;
  const res = new EventEmitter() as any;
  res.destroyed = false;
  res.writableEnded = false;
  res.writeHead = () => {};
  let shouldThrow = false;
  res.write = () => {
    if (shouldThrow) throw new Error("broken pipe");
    return true;
  };

  const ctx: any = {
    runner: {
      subscribe(fn: (ev: any) => void) {
        subscriber = fn;
        return () => {
          unsubCount += 1;
          subscriber = null;
        };
      },
    },
  };

  await handleSessionRoutes(
    req,
    res,
    new URL("http://127.0.0.1/api/events"),
    "/api/events",
    "GET",
    ctx
  );
  assert.ok(subscriber);

  shouldThrow = true;
  assert.doesNotThrow(() => subscriber!({ type: "ping" }));
  res.emit("close");
  res.emit("error", new Error("late"));
  assert.equal(unsubCount, 1);
});

test("device-auth caps pendingPairings, rate-limits per IP, and does not resurrect revoked devices", async (t) => {
  const tmpDir = makeTempDir("tb-devauth-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let now = 1_000_000;
  const auth = createDeviceAuthManager(null, { dataDir: tmpDir, nowFn: () => now });

  // Distinct IPs: pendingPairings capped at 20 evicting oldest
  const first = auth.createPairingRequest({ deviceName: "Oldest", remoteAddress: "10.0.0.1" });
  for (let i = 0; i < 20; i++) {
    auth.createPairingRequest({ deviceName: `Dev-${i}`, remoteAddress: `10.0.0.${i + 2}` });
  }
  assert.throws(() => auth.verifyPairing({ pairingId: first.pairingId, code: first.code }));

  // Per-IP rate limit blocks >10 requests in 60s
  for (let i = 0; i < 10; i++) {
    auth.createPairingRequest({ deviceName: `LAN-${i}`, remoteAddress: "192.168.1.99" });
  }
  assert.throws(
    () => auth.createPairingRequest({ deviceName: "Flood", remoteAddress: "192.168.1.99" }),
    (err: any) => err?.statusCode === 429
  );
  // Different IP still succeeds
  assert.ok(auth.createPairingRequest({ deviceName: "Other", remoteAddress: "192.168.1.100" }).pairingId);

  // Also verify rate limit resets after window expires
  now += 61_000;
  assert.ok(auth.createPairingRequest({ deviceName: "AfterWindow", remoteAddress: "192.168.1.99" }).pairingId);

  // Revoke race: once revoked, token is rejected and file does not resurrect it
  const pair = auth.createPairingRequest({ deviceName: "RaceDev", remoteAddress: "192.168.1.101" });
  const verified = auth.verifyPairing({ pairingId: pair.pairingId, code: pair.code });
  assert.equal(auth.revokeDevice(verified.device.id), true);
  assert.equal(
    auth.isAuthorized(
      { headers: { authorization: `Bearer ${verified.deviceToken}` }, socket: { remoteAddress: "192.168.1.101" } },
      new URL("http://127.0.0.1/api/sessions")
    ),
    false
  );
  assert.equal(auth.listDevices().length, 0);

  // HTTP /api/lan/pair/request returns 429 when rate-limited
  const store = createStore(tmpDir);
  const srv = createServer({
    config: { port: 0, host: "127.0.0.1", dataDir: tmpDir, writeRoots: [tmpDir] },
    store,
    executor: { async health() { return { ok: true }; }, async call() { return {}; } },
  });
  const app = await listenHttp(srv);
  t.after(() => closeHttp(srv));
  let saw429 = false;
  for (let i = 0; i < 12; i++) {
    const r = await fetch(`${app.baseUrl}/api/lan/pair/request`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceName: `H-${i}` }),
    });
    if (r.status === 429) {
      saw429 = true;
      break;
    }
  }
  assert.equal(saw429, true);
});

test("parseJsonBody rejects on aborted and oversized Content-Length, POST /api/sessions rejects JSON null, and safeTokenMatch works", async () => {
  // aborted request rejects
  const abortedReq = new EventEmitter() as any;
  abortedReq.headers = {};
  abortedReq.setEncoding = () => {};
  const abortPromise = parseJsonBody(abortedReq);
  abortedReq.emit("aborted");
  await assert.rejects(abortPromise, /aborted/i);

  // wildly oversized Content-Length fast-rejects immediately
  const hugeReq = new EventEmitter() as any;
  hugeReq.headers = { "content-length": String(200 * 1024 * 1024) };
  hugeReq.resume = () => {};
  hugeReq.setEncoding = () => {};
  await assert.rejects(parseJsonBody(hugeReq, 1024), (err: any) => err?.statusCode === 413);

  // POST /api/sessions rejects JSON null cleanly with 400
  const nullReq = new EventEmitter() as any;
  nullReq.headers = { "content-type": "application/json" };
  nullReq.setEncoding = () => {};
  let resStatus = 0;
  let resBody = "";
  const mockRes: any = {
    writeHead(code: number) {
      resStatus = code;
    },
    end(chunk?: any) {
      resBody = chunk ? chunk.toString("utf8") : "";
    },
  };
  const routePromise = handleSessionRoutes(
    nullReq,
    mockRes,
    new URL("http://127.0.0.1/api/sessions"),
    "/api/sessions",
    "POST",
    { store: { createSession() { throw new Error("should not be called"); } } } as any
  );
  queueMicrotask(() => {
    nullReq.emit("data", "null");
    nullReq.emit("end");
  });
  await routePromise;
  assert.equal(resStatus, 400);
  assert.match(resBody, /invalid json object/i);

  assert.equal(safeTokenMatch("abc", "abc"), true);
  assert.equal(safeTokenMatch("abc", "abd"), false);
  assert.equal(safeTokenMatch("", ""), false);
});

test("Round 2 security regressions: symlinked writeRoots, RFC3986 URLs, DNS rebinding, dangling symlinks, billing freshness, IP normalization, CORS exact headers, and novnc prefix validation", async (t) => {
  // 1. Symlinked writeRoots[0] isolation in GET /api/workspace/file and POST /api/images/convert
  const baseTmp = makeTempDir("tb-r2-ws-");
  t.after(() => fs.rmSync(baseTmp, { recursive: true, force: true }));
  const realRoot = path.join(baseTmp, "real-ws");
  const linkRoot = path.join(baseTmp, "link-ws");
  fs.mkdirSync(realRoot, { recursive: true });
  fs.symlinkSync(realRoot, linkRoot);
  const store = createStore(path.join(baseTmp, "data"));
  const botA = store.createSession({ title: "Bot A" });
  const botB = store.createSession({ title: "Bot B" });
  const botBDir = path.join(realRoot, "bots", botB.id);
  fs.mkdirSync(botBDir, { recursive: true });
  const botBSvg = path.join(botBDir, "secret.svg");
  fs.writeFileSync(botBSvg, '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>');

  const srv = createServer({
    config: {
      port: 0,
      host: "127.0.0.1",
      dataDir: path.join(baseTmp, "data"),
      writeRoots: [linkRoot],
      novncProxyTarget: "http://127.0.0.1:6080",
      novncUrl: "http://127.0.0.1:6080/vnc.html",
    },
    store,
    executor: { async health() { return { ok: true }; }, async call() { return {}; } },
  });
  const app = await listenHttp(srv);
  t.after(() => closeHttp(srv));

  // Requesting botB's canonical path as botA must return 403 even though writeRoots[0] is a symlink
  const realBotBPath = fs.realpathSync(botBSvg);
  assert.equal(
    (
      await fetch(
        `${app.baseUrl}/api/workspace/file?path=${encodeURIComponent(realBotBPath)}&sessionId=${encodeURIComponent(botA.id)}`
      )
    ).status,
    403
  );
  assert.equal(
    (
      await fetch(`${app.baseUrl}/api/images/convert`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: realBotBPath, format: "png", sessionId: botA.id }),
      })
    ).status,
    403
  );

  // 2. RFC 3986 encoding in appendTokenToRelativeAssetUrl
  const encodedUrl = appendTokenToRelativeAssetUrl("app/ui.js", "a'b(c)d!e*f", {
    "k'()!*": "v'()!*",
  });
  assert.equal(encodedUrl.includes("'"), false);
  assert.equal(encodedUrl.includes("("), false);
  assert.equal(encodedUrl.includes(")"), false);
  assert.equal(encodedUrl.includes("!"), false);
  assert.equal(encodedUrl.includes("*"), false);
  assert.equal(encodedUrl, "app/ui.js?token=a%27b%28c%29d%21e%2Af&k%27%28%29%21%2A=v%27%28%29%21%2A");

  // 3. DNS rebinding protection & X-Forwarded-Host restriction
  assert.equal(isLoopbackHostHeader({ headers: { host: "127.0.0.1:3230" } }), true);
  assert.equal(isLoopbackHostHeader({ headers: { host: "localhost:3230" } }), true);
  assert.equal(isLoopbackHostHeader({ headers: { host: "[::1]:3230" } }), true);
  assert.equal(isLoopbackHostHeader({ headers: { host: "evil.com:3230" } }), false);
  assert.equal(isLoopbackHostHeader({ headers: { host: "127.0.0.1.evil.com:3230" } }), false);
  assert.equal(isLoopbackHostHeader({ headers: {} }), false);

  assert.equal(
    isLocalDesktopControlRequest({
      socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "evil.com:3230" },
    }),
    false
  );
  const devAuth = createDeviceAuthManager(store);
  assert.equal(
    devAuth.isAuthorized(
      { socket: { remoteAddress: "127.0.0.1" }, headers: { host: "evil.com:3230" } },
      new URL("http://evil.com:3230/api/sessions")
    ),
    false
  );
  // X-Forwarded-Host must NOT be trusted on non-relay requests
  assert.equal(
    isTrustedCorsOrigin({
      headers: {
        host: "127.0.0.1:3230",
        "x-forwarded-host": "evil.example",
        origin: "https://evil.example",
      },
    }),
    false
  );
  assert.equal(
    isTrustedCorsOrigin(
      {
        headers: {
          host: "127.0.0.1:3230",
          "x-forwarded-host": "relay.example",
          origin: "https://relay.example",
        },
      },
      { trustForwardedHost: true }
    ),
    true
  );

  // Live HTTP DNS rebinding Host header rejected with 401
  const rebindStatus = await new Promise<number>((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: new URL(app.baseUrl).port,
        path: "/api/sessions",
        method: "GET",
        headers: { Host: "evil.com:3230" },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode || 0);
      }
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(rebindStatus, 401);

  // 4. Dangling symlink and symlink loop fail closed via resolveCanonicalPath
  const outsideMissing = path.join(baseTmp, "outside-missing.txt");
  const danglingLink = path.join(realRoot, "dangling.txt");
  fs.symlinkSync(outsideMissing, danglingLink);
  assert.equal(isInsideAllowedRoots(danglingLink, [realRoot]), false);

  const loopA = path.join(realRoot, "loopA");
  const loopB = path.join(realRoot, "loopB");
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  assert.equal(canonicalizePathSync(loopA), null);
  assert.equal(isInsideAllowedRoots(loopA, [realRoot]), false);

  const pubDir = path.join(baseTmp, "pub-loop");
  fs.mkdirSync(pubDir, { recursive: true });
  const pubLoop = path.join(pubDir, "bad");
  fs.symlinkSync(loopA, pubLoop);
  let staticStatus = 0;
  handleStaticAndNoVnc(
    {} as any,
    {
      writeHead(code: number) { staticStatus = code; },
      end() {},
    } as any,
    new URL("http://127.0.0.1/bad"),
    "/bad",
    "GET",
    {
      publicDir: pubDir,
      projectRoot: baseTmp,
      runtimeState: createRuntimeState({ deployEnv: "local" }),
    } as any
  );
  assert.equal(staticStatus, 404);

  // 5. Stale live balance refresh does NOT overwrite newer lastRefreshedAt / lastUpdatedAt
  const billDir = makeTempDir("tb-r2-bill-");
  t.after(() => fs.rmSync(billDir, { recursive: true, force: true }));
  const billStore = createStore(billDir);
  const billProviders = [
    {
      id: "ds-race",
      name: "DeepSeek Race",
      type: "deepseek",
      baseUrl: "https://api.deepseek.com",
      apiKey: "sk-race",
      enabled: true,
      models: ["deepseek-chat"],
    },
  ];
  const tOld = Date.now() - 10_000;
  const tNew = tOld + 5_000;
  billStore.writeSettings({
    providerBilling: {
      "ds-race": { currency: "CNY", autoRefreshMinutes: 15 },
    },
  });
  let releaseStale!: () => void;
  const staleGate = new Promise<void>((resolve) => {
    releaseStale = resolve;
  });
  const billCtx: any = {
    store: billStore,
    finalConfig: { defaultModel: "deepseek-chat" },
    resolveRawProviders: () => billProviders,
    broadcastEvent: () => {},
    billingFetchImpl: async () => {
      await staleGate;
      return new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: "CNY", total_balance: "11.00", granted_balance: "0", topped_up_balance: "11.00" }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    },
  };
  const stalePromise = runDueLiveBalanceRefreshes(billCtx, tOld);
  // Newer refresh completes before stale refresh resolves
  billStore.writeSettings({
    providerBilling: {
      "ds-race": {
        currency: "CNY",
        autoRefreshMinutes: 15,
        liveTotalNative: 99.5,
        lastRefreshedAt: tNew,
        lastUpdatedAt: tNew,
      },
    },
  });
  releaseStale();
  await stalePromise;
  assert.equal(billStore.readSettings().providerBilling["ds-race"].liveTotalNative, 99.5);
  assert.equal(billStore.readSettings().providerBilling["ds-race"].lastRefreshedAt, tNew);

  // 6. Pairing rate limiter normalizes ::ffff: + case and limits empty remoteAddress under __unknown__
  const rateAuth = createDeviceAuthManager(null, { dataDir: billDir, nowFn: () => 5_000_000 });
  for (let i = 0; i < 5; i++) {
    rateAuth.createPairingRequest({ deviceName: `v4-${i}`, remoteAddress: "192.168.10.5" });
  }
  for (let i = 0; i < 5; i++) {
    rateAuth.createPairingRequest({ deviceName: `v6-${i}`, remoteAddress: "::FFFF:192.168.10.5" });
  }
  assert.throws(
    () => rateAuth.createPairingRequest({ deviceName: "over", remoteAddress: "::ffff:192.168.10.5" }),
    (err: any) => err?.statusCode === 429
  );
  for (let i = 0; i < 10; i++) {
    rateAuth.createPairingRequest({ deviceName: `unk-${i}`, remoteAddress: "" });
  }
  assert.throws(
    () => rateAuth.createPairingRequest({ deviceName: "unk-over", remoteAddress: "" }),
    (err: any) => err?.statusCode === 429
  );

  // 7. Exact CORS header matching & no arbitrary Origin reflection on discovery/pairing endpoints
  const fakeHeaderPreflight = await fetch(`${app.baseUrl}/api/sessions`, {
    method: "OPTIONS",
    headers: {
      Origin: "https://evil.example",
      "Access-Control-Request-Headers": "x-my-authorization-fake, content-type",
    },
  });
  assert.equal(fakeHeaderPreflight.status, 204);
  assert.equal(fakeHeaderPreflight.headers.get("access-control-allow-origin"), null);

  for (const pubPath of ["/api/discovery/info", "/api/lan/pair/request", "/api/lan/pair/verify"]) {
    const pubCors = await fetch(`${app.baseUrl}${pubPath}`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
    assert.equal(pubCors.status, 204);
    assert.equal(pubCors.headers.get("access-control-allow-origin"), null);
  }
  const discWithTok = await fetch(`${app.baseUrl}/api/discovery/info`, {
    headers: {
      Origin: "https://evil.example",
      Authorization: `Bearer ${["dummy", "pub", "tok"].join("-")}`,
    },
  });
  assert.equal(discWithTok.headers.get("access-control-allow-origin"), null);

  // Trusted mobile Capacitor origin still receives ACAO on discovery
  const discCap = await fetch(`${app.baseUrl}/api/discovery/info`, {
    headers: { Origin: "capacitor://localhost" },
  });
  assert.equal(discCap.headers.get("access-control-allow-origin"), "capacitor://localhost");

  // 8. /novnc x-forwarded-prefix validation
  const checkNovncPrefix = (prefix: string) => {
    let loc = "";
    handleStaticAndNoVnc(
      { headers: { "x-forwarded-prefix": prefix } } as any,
      {
        writeHead(_code: number, headers: Record<string, string>) {
          loc = headers.Location || "";
        },
        end() {},
      } as any,
      new URL("http://127.0.0.1/novnc?autoconnect=1"),
      "/novnc",
      "GET",
      {
        effectiveNovncProxyTarget: "http://127.0.0.1:6080",
        runtimeState: createRuntimeState({ deployEnv: "local" }),
      } as any
    );
    return loc;
  };
  assert.equal(checkNovncPrefix("/geminibot/"), "/geminibot/novnc/vnc.html?autoconnect=1");
  assert.equal(checkNovncPrefix("//evil.com"), "novnc/vnc.html?autoconnect=1");
  assert.equal(checkNovncPrefix("/https://evil.com"), "novnc/vnc.html?autoconnect=1");
  assert.equal(checkNovncPrefix("/\\evil.com"), "novnc/vnc.html?autoconnect=1");
  assert.equal(checkNovncPrefix("/bad\r\nheader"), "novnc/vnc.html?autoconnect=1");

  // 9. relay.ts still strips token query parameter via normalizeBaseUrl
  const relayStore = createStore(path.join(baseTmp, "relay-data"));
  const relayActions = createAccountDirectoryActions({
    store: relayStore,
    getOwnDeployEnv: () => "local",
  });
  const tokRes = await relayActions.upsert({
    name: "TokNode",
    baseUrl: "https://relay.example.com?token=inline-tok-123&foo=bar",
    probe: false,
  });
  assert.equal(tokRes.ok, true);
  if (tokRes.ok && "account" in tokRes) {
    assert.equal(tokRes.account?.baseUrl, "https://relay.example.com?foo=bar");
  }
});
