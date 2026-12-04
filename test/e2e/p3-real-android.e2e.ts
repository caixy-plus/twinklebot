import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createModel } from "../../src/agent/model.js";
import { createRunner } from "../../src/agent/runner.js";
import { createServer } from "../../src/server/index.js";
import { createStore } from "../../src/store/index.js";
import type { HeadlessChromeSession } from "../helpers/cdp-browser-harness.js";
import { startMockLlmServer } from "../helpers/e2e-protocol-fixtures.js";
import {
  attachAndroidWebViewCdp,
  buildDebugApkIfRequested,
  captureAndroidScreenshot,
  discoverAndroidSdk,
  ensureAndroidEmulator,
  findAndroidAppPid,
  forceStopTwinkleBotAndroid,
  installAndroidApk,
  launchTwinkleBotAndroid,
  listAvds,
  listConnectedAdbDevices,
  removeAdbReverse,
  resolveApkPath,
  selectReusableAdbDevice,
  setupAdbReverse,
  type AndroidEmulatorSession,
} from "../helpers/android-emulator-harness.js";
import {
  createSuiteCollector,
  EVIDENCE_DIR,
  EnvSkipSignal,
  PROJECT_ROOT,
} from "../helpers/e2e-report-collector.js";
import {
  cloneSettingsForIsolatedDesktop,
  readInstalledLiveProviderConfig,
  sha256FileIfExists,
} from "../helpers/real-desktop-harness.js";

test("P3 Suite: Layer 3 Android Emulator Real-APK Core Flows (Boot, Local & Cloud Relay Chat/Upload/noVNC, Overwrite)", async (t) => {
  const collector = createSuiteCollector("p3-real-android");
  const realAndroidEnabled = process.env.TWINKLEBOT_E2E_REAL_ANDROID === "1";

  const sdk = realAndroidEnabled ? discoverAndroidSdk() : null;
  let emulatorSession: AndroidEmulatorSession | null = null;
  let webviewCdp: HeadlessChromeSession | null = null;
  let targetApkPath: string | null = null;

  let sharedHarness: {
    mainPort: number;
    relayPort: number;
    edgeProxyPort: number;
    relayToken: string;
    hits: {
      vncHtml: number;
      css: number;
      uiJs: number;
      rfbJs: number;
      svg: number;
      wsUpgrades: number;
    };
    deniedWithoutToken: string[];
    edgeLogs: string[];
    upstreamHasTokenLeak: () => boolean;
    mockLlm: Awaited<ReturnType<typeof startMockLlmServer>>;
    close: () => Promise<void>;
  } | null = null;

  async function ensureAndroidRelayAndLocalBackend() {
    if (sharedHarness) return sharedHarness;
    const envInfo = requireReadyAndroidSession();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-and-core-e2e-"));
    const relayToken = "e2e-android-relay-tok-2026";
    const mockLlm = await startMockLlmServer();

    const store = createStore(tmpDir);
    store.ensureAdminBot();
    store.writeSettings({
      onboardingCompleted: true,
      routing: {
        smartRouter: true,
        mode: "balanced",
        tiers: {
          fast: { providerId: "openai-compat-e2e", model: "e2e-fast" },
          medium: { providerId: "openai-compat-e2e", model: "e2e-medium" },
          advanced: { providerId: "openai-compat-e2e", model: "e2e-advanced" },
        },
      },
      providers: [
        {
          id: "openai-compat-e2e",
          type: "openai-compatible",
          name: "E2E Mock OpenAI",
          apiKey: "sk-e2e-android-mock",
          baseUrl: mockLlm.openaiBaseUrl,
          models: ["e2e-fast", "e2e-medium", "e2e-advanced"],
          enabled: true,
        },
      ],
    });
    store.writeRelayAuth({
      mode: "external",
      enabled: true,
      publicUrl: "https://bot.example.com",
      accessToken: relayToken,
      relayLocalPort: 0,
      enforceAuthOnRelayPort: true,
    });

    const hits = { vncHtml: 0, css: 0, uiJs: 0, rfbJs: 0, svg: 0, wsUpgrades: 0 };
    const upstreamUrls: string[] = [];
    const deniedWithoutToken: string[] = [];
    const edgeLogs: string[] = [];
    const pushEdgeLog = (entry: string) => {
      edgeLogs.push(entry);
      if (edgeLogs.length > 40) edgeLogs.shift();
    };
    const wsUpgradeSockets = new Set<any>();
    const mockNovncSrv = http.createServer((req, res) => {
      const reqUrl = String(req.url || "/");
      upstreamUrls.push(reqUrl);
      const p = reqUrl.split("?")[0];
      if (p === "/vnc.html") {
        hits.vncHtml += 1;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><head><link rel="stylesheet" href="app/styles/base.css"></head><body>` +
            `<input type="image" src="app/images/drag.svg">` +
            `<div id="noVNC_credentials_dlg">creds</div>` +
            `<div id="noVNC_status">AndroidMock</div>` +
            `<script type="module" crossorigin="anonymous" src="app/ui.js"></script>` +
            `</body></html>`
        );
        return;
      }
      if (p === "/app/styles/base.css") {
        hits.css += 1;
        res.writeHead(200, { "Content-Type": "text/css" });
        res.end(`body{margin:0;background:url("../images/info.svg")}#noVNC_credentials_dlg{display:none}`);
        return;
      }
      if (p === "/app/images/drag.svg" || p === "/app/images/info.svg") {
        hits.svg += 1;
        res.writeHead(200, { "Content-Type": "image/svg+xml" });
        res.end(`<svg xmlns="http://www.w3.org/2000/svg"></svg>`);
        return;
      }
      if (p === "/core/rfb.js") {
        hits.rfbJs += 1;
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end(`export const RFB_OK = true;`);
        return;
      }
      if (p === "/app/ui.js") {
        hits.uiJs += 1;
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end(
          `import { RFB_OK } from '../core/rfb.js';\n` +
            `const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';\n` +
            `const wsPath = (new URLSearchParams(location.search).get('path') || 'novnc/websockify').replace(/^\\/+/, '');\n` +
            `const ws = new WebSocket(proto + '//' + location.host + '/' + wsPath);\n` +
            `ws.addEventListener('open', () => {\n` +
            `  const dlg = document.getElementById('noVNC_credentials_dlg');\n` +
            `  const dlgDisplay = dlg ? getComputedStyle(dlg).display : '';\n` +
            `  window.parent && window.parent.postMessage({ type: 'e2e_novnc_connected', rfbOk: RFB_OK, dlgDisplay }, '*');\n` +
            `});`
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    mockNovncSrv.on("upgrade", (req, socket) => {
      upstreamUrls.push(String(req.url || ""));
      if (String(req.url || "").startsWith("/websockify")) {
        hits.wsUpgrades += 1;
        wsUpgradeSockets.add(socket);
        socket.on("close", () => wsUpgradeSockets.delete(socket));
        const key = String(req.headers["sec-websocket-key"] || "");
        const accept = crypto
          .createHash("sha1")
          .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
          .digest("base64");
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
        );
      } else {
        socket.destroy();
      }
    });
    await new Promise<void>((r) => mockNovncSrv.listen(0, "127.0.0.1", r));
    const novncPort = (mockNovncSrv.address() as net.AddressInfo).port;

    const config: Record<string, any> = {
      deployEnv: "local",
      initialRole: "master",
      sandboxMode: "full",
      host: "127.0.0.1",
      port: 0,
      relayListenPort: 0,
      forceRelayListener: true,
      executorUrl: "http://127.0.0.1:19999",
      executorToken: "e2e-exec-tok",
      novncUrl: `http://127.0.0.1:${novncPort}/vnc.html?autoconnect=true`,
      novncProxyTarget: `http://127.0.0.1:${novncPort}`,
      defaultModel: "e2e-medium",
      fastModel: "e2e-fast",
      deepModel: "e2e-advanced",
      thinkingSummaryModel: "e2e-fast",
      models: ["e2e-fast", "e2e-medium", "e2e-advanced"],
      maxSteps: 12,
      settleMs: 0,
      screen: { width: 1440, height: 900 },
      writeRoots: [tmpDir],
      dataDir: tmpDir,
    };

    const executor = {
      health: async () => ({ ok: true, screen: { width: 1440, height: 900 } }),
      call: async (route: string) => {
        if (route === "/displays") {
          return {
            ok: true,
            displays: [{ display_num: 1, display: ":1", novnc_online: true, cdp_online: true }],
          };
        }
        return { ok: true };
      },
    };
    const model = createModel({
      apiKey: "",
      getProviders: () => store.readSettings()?.providers || [],
    });
    const runner = createRunner({ store, config, model, executor });

    const appSrv = createServer({
      store,
      config,
      runner,
      executor,
      model,
      probeBotComputerFn: async () => ({
        state: "ready",
        online: true,
        provider: "orbstack",
        platform: process.platform,
        detail: "ready",
      }),
    });
    await new Promise<void>((r) => appSrv.listen(0, "127.0.0.1", r));
    const mainPort = (appSrv.address() as net.AddressInfo).port;

    let relayPort = 0;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const st: any = await (await fetch(`http://127.0.0.1:${mainPort}/api/relay/status`)).json();
      relayPort = Number(st?.runtime?.relayListeningPort || 0);
      if (relayPort > 0) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(relayPort > 0, "Relay listener port must bind dynamically");

    const hasEdgeTokenAuth = (req: http.IncomingMessage, u: URL): boolean => {
      const authHdr = String(req.headers.authorization || "").trim();
      const xLocal = String(req.headers["x-local-token"] || "").trim();
      const queryTok = String(u.searchParams.get("token") || "").trim();
      return (
        authHdr === `Bearer ${relayToken}` ||
        xLocal === relayToken ||
        queryTok === relayToken
      );
    };

    const edgeProxySrv = http.createServer((req, res) => {
      const u = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      if (!u.pathname.startsWith("/geminibot/") && u.pathname !== "/geminibot") {
        pushEdgeLog(`${req.method} ${u.pathname} -> 404`);
        res.writeHead(404);
        return res.end("wrong prefix");
      }
      if (req.method !== "OPTIONS" && !hasEdgeTokenAuth(req, u)) {
        deniedWithoutToken.push(u.pathname);
        pushEdgeLog(`${req.method} ${u.pathname} -> [DENIED]`);
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": "0" });
        return res.end();
      }
      const strippedPath = (u.pathname.slice("/geminibot".length) || "/") + u.search;
      const forwardHeaders: http.OutgoingHttpHeaders = {
        ...req.headers,
        "x-forwarded-prefix": "/geminibot",
        "x-forwarded-proto": "https",
      };
      delete forwardHeaders["proxy-connection"];
      const pReq = http.request(
        {
          hostname: "127.0.0.1",
          port: relayPort,
          path: strippedPath,
          method: req.method,
          headers: forwardHeaders,
        },
        (pRes) => {
          pushEdgeLog(`${req.method} ${u.pathname} -> ${pRes.statusCode || 502}`);
          res.writeHead(pRes.statusCode || 502, pRes.headers);
          pRes.pipe(res);
        }
      );
      pReq.on("error", (err) => {
        pushEdgeLog(`${req.method} ${u.pathname} -> ERR:${err.message}`);
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(pReq);
    });
    edgeProxySrv.on("upgrade", (req, socket, head) => {
      socket.on("error", () => {});
      const u = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      if (
        (!u.pathname.startsWith("/geminibot/") && u.pathname !== "/geminibot") ||
        !hasEdgeTokenAuth(req, u)
      ) {
        deniedWithoutToken.push(`WS:${u.pathname}`);
        pushEdgeLog(`UPGRADE ${u.pathname} -> [DENIED]`);
        socket.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
        return socket.destroy();
      }
      const strippedPath = (u.pathname.slice("/geminibot".length) || "/") + u.search;
      const upReq = http.request({
        hostname: "127.0.0.1",
        port: relayPort,
        path: strippedPath,
        method: "GET",
        headers: {
          ...req.headers,
          "x-forwarded-prefix": "/geminibot",
          "x-forwarded-proto": "https",
        },
      });
      upReq.on("upgrade", (upRes, upSock, upHead) => {
        upSock.on("error", () => {
          try {
            socket.destroy();
          } catch {}
        });
        socket.on("error", () => {
          try {
            upSock.destroy();
          } catch {}
        });
        pushEdgeLog(`UPGRADE ${u.pathname} -> 101`);
        const hdrLines = Object.entries(upRes.headers)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
          .join("\r\n");
        socket.write(`HTTP/1.1 101 Switching Protocols\r\n${hdrLines}\r\n\r\n`);
        if (upHead?.length) socket.write(upHead);
        if (head?.length) upSock.write(head);
        upSock.pipe(socket);
        socket.pipe(upSock);
      });
      upReq.on("response", (upRes) => {
        pushEdgeLog(`UPGRADE ${u.pathname} -> HTTP ${upRes.statusCode}`);
        socket.destroy();
      });
      upReq.on("error", (err) => {
        pushEdgeLog(`UPGRADE ${u.pathname} -> ERR:${err.message}`);
        socket.destroy();
      });
      upReq.end();
    });
    await new Promise<void>((r) => edgeProxySrv.listen(0, "127.0.0.1", r));
    const edgeProxyPort = (edgeProxySrv.address() as net.AddressInfo).port;

    setupAdbReverse(envInfo.sdk, envInfo.serial, mainPort);
    setupAdbReverse(envInfo.sdk, envInfo.serial, relayPort);
    setupAdbReverse(envInfo.sdk, envInfo.serial, edgeProxyPort);

    sharedHarness = {
      mainPort,
      relayPort,
      edgeProxyPort,
      relayToken,
      hits,
      deniedWithoutToken,
      edgeLogs,
      upstreamHasTokenLeak: () => upstreamUrls.some((u) => u.includes("token=")),
      mockLlm,
      close: async () => {
        removeAdbReverse(envInfo.sdk, envInfo.serial, mainPort);
        removeAdbReverse(envInfo.sdk, envInfo.serial, relayPort);
        removeAdbReverse(envInfo.sdk, envInfo.serial, edgeProxyPort);
        for (const s of wsUpgradeSockets) {
          try {
            s.destroy();
          } catch {}
        }
        wsUpgradeSockets.clear();
        try {
          (edgeProxySrv as any).closeAllConnections?.();
          (appSrv as any).closeAllConnections?.();
          (mockNovncSrv as any).closeAllConnections?.();
        } catch {}
        const closeSrvWithTimeout = (srv: http.Server) =>
          new Promise<void>((done) => {
            const tm = setTimeout(done, 1000);
            srv.close(() => {
              clearTimeout(tm);
              done();
            });
          });
        await Promise.all([
          closeSrvWithTimeout(edgeProxySrv),
          closeSrvWithTimeout(appSrv),
          closeSrvWithTimeout(mockNovncSrv),
          Promise.race([mockLlm.close(), new Promise<void>((r) => setTimeout(r, 1000))]),
        ]);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      },
    };
    return sharedHarness;
  }

  async function applyAccountInAndroidWebView(
    cdp: HeadlessChromeSession,
    accountsJson: string
  ): Promise<void> {
    const verifyWrite = await cdp.evalJs<{
      prefMatched: boolean;
      hasPreferences: boolean;
      actual: string | null;
      attempts: number;
    }>(`(async () => {
      const val = ${JSON.stringify(accountsJson)};
      localStorage.setItem('twinklebot.accounts.v2', val);
      let prefMatched = false;
      let actual = null;
      let attempts = 0;
      const hasPreferences = Boolean(window.Capacitor?.Plugins?.Preferences);
      if (hasPreferences) {
        for (let i = 0; i < 6; i++) {
          attempts = i + 1;
          await window.Capacitor.Plugins.Preferences.set({ key: 'twinklebot.accounts.v2', value: val });
          const check = await window.Capacitor.Plugins.Preferences.get({ key: 'twinklebot.accounts.v2' });
          actual = check?.value ?? null;
          if (actual === val) {
            prefMatched = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      return { prefMatched, hasPreferences, actual, attempts };
    })()`);
    assert.equal(
      verifyWrite.prefMatched,
      true,
      `Capacitor Preferences must persist injected accountsJson before reload (diag=${JSON.stringify(verifyWrite)})`
    );
    await cdp.reload(true);
    try {
      await cdp.waitFor(
        `Boolean(document.querySelector('#app-shell')) && document.documentElement.dataset.realtimeConnected === '1'`,
        15_000
      );
    } catch (err: any) {
      const diag = await cdp.evalJs<Record<string, any>>(`(async () => {
        const ls = localStorage.getItem('twinklebot.accounts.v2') || '';
        const pref = window.Capacitor?.Plugins?.Preferences
          ? (await window.Capacitor.Plugins.Preferences.get({ key: 'twinklebot.accounts.v2' }))?.value || ''
          : '';
        let activeBaseUrl = '';
        let activeAuthToken = '';
        try {
          const parsed = JSON.parse(pref || ls || '{}');
          const active = (parsed.accounts || []).find((a) => a.id === parsed.activeAccountId) || parsed.accounts?.[0];
          activeBaseUrl = String(active?.baseUrl || '').replace(/\\/+$/, '');
          activeAuthToken = String(active?.authToken || '');
        } catch {}
        let probe: Record<string, any> = { skipped: !activeBaseUrl };
        if (activeBaseUrl) {
          try {
            const headers: Record<string, string> = {};
            if (activeAuthToken) headers.Authorization = 'Bearer ' + activeAuthToken;
            const r = await fetch(activeBaseUrl + '/api/config', { headers });
            const txt = await r.text();
            probe = { status: r.status, ok: r.ok, snippet: txt.slice(0, 180) };
          } catch (e: any) {
            probe = { error: String(e?.message || e) };
          }
        }
        return {
          realtimeConnected: document.documentElement.dataset.realtimeConnected || '',
          lsActive: ls.slice(0, 220),
          prefActive: pref.slice(0, 220),
          probe,
        };
      })()`).catch((e: any) => ({ diagError: String(e?.message || e) }));
      throw new Error(
        `${err?.message || err} | webviewDiag=${JSON.stringify(diag)} | edgeLogs=${JSON.stringify(sharedHarness?.edgeLogs || [])} | denied=${JSON.stringify(sharedHarness?.deniedWithoutToken || [])}`
      );
    }
    const mobileView = await cdp.evalJs<string>(
      `document.querySelector('#app-shell')?.dataset?.mobileView || ''`
    );
    if (mobileView !== "chat") {
      await cdp.waitFor(`Boolean(document.querySelector('#pinned-primary-bot'))`, 8000);
      await cdp.click("#pinned-primary-bot");
      await cdp.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 8000);
    }
  }

  t.after(async () => {
    try {
      await webviewCdp?.close();
    } catch {}
    webviewCdp = null;
    if (sharedHarness) {
      await sharedHarness.close().catch(() => {});
      sharedHarness = null;
    }
    if (emulatorSession && sdk) {
      forceStopTwinkleBotAndroid(sdk, emulatorSession.serial);
      await emulatorSession.stop();
    }
    emulatorSession = null;
  });

  function requireReadyAndroidSession(): {
    sdk: ReturnType<typeof discoverAndroidSdk>;
    serial: string;
    apkPath: string;
  } {
    if (!realAndroidEnabled || !sdk) {
      throw new EnvSkipSignal(
        "Opt-in Layer 3 Android emulator suite: run `npm run test:e2e:real-android` or set TWINKLEBOT_E2E_REAL_ANDROID=1"
      );
    }
    if (!sdk.sdkRoot || !sdk.adbPath) {
      throw new EnvSkipSignal(
        "Android SDK / adb not found on host (set ANDROID_HOME or install Android SDK platform-tools)"
      );
    }
    if (!targetApkPath) {
      throw new EnvSkipSignal(
        "No TwinkleBot Android APK found (build debug APK via TWINKLEBOT_ANDROID_BUILD_APK=1 or set TWINKLEBOT_ANDROID_APK)"
      );
    }
    if (!emulatorSession) {
      throw new EnvSkipSignal(
        "No running Android emulator/device or AVD available (create one via `node scripts/android-avd-setup.mjs --create`)"
      );
    }
    return { sdk, serial: emulatorSession.serial, apkPath: targetApkPath };
  }

  // ---------- P3-AND-01 ----------
  await collector.runCase(
    t,
    {
      id: "P3-AND-01",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D2",
      title: "APK 安装、冷启动 MainActivity 与 Capacitor WebView CDP 就绪校验",
      module: "Android Emulator Boot & WebView CDP",
    },
    async ({ setEvidence }) => {
      if (!realAndroidEnabled || !sdk) {
        throw new EnvSkipSignal("Opt-in Layer 3 Android emulator suite: run `npm run test:e2e:real-android`");
      }
      if (!sdk.sdkRoot || !sdk.adbPath) {
        throw new EnvSkipSignal("Android SDK / adb not found (set ANDROID_HOME or install Android SDK)");
      }

      if (process.env.TWINKLEBOT_ANDROID_BUILD_APK === "1") {
        targetApkPath = buildDebugApkIfRequested(PROJECT_ROOT);
      } else {
        targetApkPath = resolveApkPath(PROJECT_ROOT);
      }
      if (!targetApkPath) {
        throw new EnvSkipSignal(
          "No Android APK found at android/app/build/outputs/apk/... (set TWINKLEBOT_ANDROID_BUILD_APK=1 or TWINKLEBOT_ANDROID_APK)"
        );
      }

      const requestedSerial = process.env.TWINKLEBOT_ANDROID_SERIAL || undefined;
      const reusableDevice = selectReusableAdbDevice(listConnectedAdbDevices(sdk), requestedSerial);
      const avds = listAvds(sdk);
      const autoCreateAvd = process.env.TWINKLEBOT_ANDROID_AUTO_CREATE_AVD === "1";
      if (!reusableDevice && avds.length === 0 && !autoCreateAvd) {
        throw new EnvSkipSignal(
          "No attached Android device and no AVD found. Run `node scripts/android-avd-setup.mjs --create` (or set TWINKLEBOT_ANDROID_AUTO_CREATE_AVD=1)."
        );
      }

      emulatorSession = await ensureAndroidEmulator({
        sdk,
        serial: requestedSerial,
        avdName: process.env.TWINKLEBOT_ANDROID_AVD || undefined,
        headed: process.env.TWINKLEBOT_E2E_HEADED === "1",
        autoCreateAvd,
      });

      installAndroidApk(sdk, emulatorSession.serial, targetApkPath);
      try {
        execFileSync(
          sdk.adbPath,
          ["-s", emulatorSession.serial, "shell", "pm", "clear", "com.twinklebot.mobile"],
          {
            env: { ...process.env, ...(sdk.adbEnv || {}) },
            stdio: "pipe",
            timeout: 10_000,
          }
        );
      } catch {}
      forceStopTwinkleBotAndroid(sdk, emulatorSession.serial);
      launchTwinkleBotAndroid(sdk, emulatorSession.serial);

      const pid = findAndroidAppPid(sdk, emulatorSession.serial);
      assert.ok(pid && pid > 0, "TwinkleBot Android PID must be alive after cold launch");

      webviewCdp = await attachAndroidWebViewCdp(sdk, emulatorSession.serial, {
        timeoutMs: 25_000,
        headed: process.env.TWINKLEBOT_E2E_HEADED === "1",
      });
      await webviewCdp.waitFor(
        `Boolean(document.querySelector('#app-shell')) && Boolean(window.Capacitor)`,
        15_000
      );

      const capInfo = await webviewCdp.evalJs<Record<string, any>>(`(() => ({
        isNative: Boolean(window.Capacitor?.isNativePlatform?.()),
        platform: window.Capacitor?.getPlatform?.() || '',
        hasPreferences: Boolean(window.Capacitor?.Plugins?.Preferences),
      }))()`);
      assert.equal(capInfo.isNative, true, "Capacitor.isNativePlatform() must be true");
      assert.equal(capInfo.platform, "android", "Capacitor.getPlatform() must be 'android'");
      assert.equal(capInfo.hasPreferences, true, "Capacitor Preferences plugin must be registered");
      assert.equal(webviewCdp.pageErrors.length, 0, `Android WebView pageErrors: ${webviewCdp.pageErrors.join("; ")}`);

      const shotPath = path.join(EVIDENCE_DIR, "P3-AND-01", "android-cold-launch.png");
      captureAndroidScreenshot(sdk, emulatorSession.serial, shotPath);

      setEvidence("androidBoot", {
        serial: emulatorSession.serial,
        apkPath: targetApkPath,
        pid,
        ...capInfo,
        screenshotPath: shotPath,
      });
    },
    { getChrome: () => webviewCdp }
  );

  // ---------- P3-AND-02 ----------
  await collector.runCase(
    t,
    {
      id: "P3-AND-02",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D3",
      title: "本地账号(直连)核心链路：连通、对话、发文件与 Bot 电脑桌面(noVNC)实机校验",
      module: "Android Real-APK Local Account Core Flows",
    },
    async ({ setEvidence }) => {
      const envInfo = requireReadyAndroidSession();
      if (!webviewCdp) {
        webviewCdp = await attachAndroidWebViewCdp(envInfo.sdk, envInfo.serial, { timeoutMs: 20_000 });
      }
      const backend = await ensureAndroidRelayAndLocalBackend();

      await applyAccountInAndroidWebView(
        webviewCdp,
        JSON.stringify({
          activeAccountId: "android-local-lan",
          accounts: [
            {
              id: "android-local-lan",
              type: "lan",
              name: "Android Local Host",
              baseUrl: `http://127.0.0.1:${backend.mainPort}`,
            },
          ],
        })
      );

      // 1. Chat message roundtrip
      backend.mockLlm.setHandler(async () => ({ text: "ANDROID_LOCAL_CHAT_OK" }));
      await webviewCdp.typeText("#message-input", "本地账号核心对话测试", { clear: true });
      await webviewCdp.click("#send-btn");
      await webviewCdp.waitFor(
        `Array.from(document.querySelectorAll('.bot-bubble')).some(el => (el.textContent || '').includes('ANDROID_LOCAL_CHAT_OK'))`,
        12_000
      );
      backend.mockLlm.setHandler(undefined);

      // 2. File upload in real Android WebView
      await webviewCdp.evalJs(`(() => {
        const input = document.querySelector('#attachment-file-input');
        const dt = new DataTransfer();
        dt.items.add(new File(['android local upload'], 'android-local.txt', { type: 'text/plain' }));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await webviewCdp.waitFor(
        `document.querySelectorAll('#composer-attachments-bar .attachment-chip:not(.is-uploading)').length === 1`,
        10_000
      );

      // 3. Bot Computer Desktop (noVNC) on Local Account
      const beforeVnc = backend.hits.vncHtml;
      const beforeWs = backend.hits.wsUpgrades;
      await webviewCdp.evalJs(`(() => {
        window.__e2eNovncConnected = false;
        window.addEventListener('message', (ev) => {
          if (ev?.data?.type === 'e2e_novnc_connected') window.__e2eNovncConnected = true;
        });
      })()`);
      await webviewCdp.click("#header-bot-pill");
      await webviewCdp.waitFor(`!document.querySelector('#mobile-inspector-sheet')?.hidden`, 5000);
      await webviewCdp.click("#mobile-bot-computer-open-btn");
      await webviewCdp.waitFor(`!document.querySelector('#bot-screen-overlay')?.hidden`, 6000);
      await webviewCdp.waitFor(`window.__e2eNovncConnected === true`, 12_000);
      assert.ok(backend.hits.vncHtml > beforeVnc && backend.hits.wsUpgrades > beforeWs);

      await webviewCdp.click("#exit-fullscreen-btn");
      await webviewCdp.waitFor(`document.querySelector('#bot-screen-overlay')?.hidden`, 4000);

      setEvidence("androidLocalCore", {
        chatOk: true,
        uploadOk: true,
        novncVncDelta: backend.hits.vncHtml - beforeVnc,
        novncWsDelta: backend.hits.wsUpgrades - beforeWs,
      });
    },
    { getChrome: () => webviewCdp }
  );

  // ---------- P3-AND-03 ----------
  await collector.runCase(
    t,
    {
      id: "P3-AND-03",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D3",
      title: "云端中继账号核心链路：连通、对话与发送文件不卡死实机校验",
      module: "Android Real-APK Cloud-Relay Chat & Upload",
    },
    async ({ setEvidence }) => {
      const envInfo = requireReadyAndroidSession();
      if (!webviewCdp) {
        webviewCdp = await attachAndroidWebViewCdp(envInfo.sdk, envInfo.serial, { timeoutMs: 20_000 });
      }
      const backend = await ensureAndroidRelayAndLocalBackend();

      await applyAccountInAndroidWebView(
        webviewCdp,
        JSON.stringify({
          activeAccountId: "android-cloud-relay",
          accounts: [
            {
              id: "android-cloud-relay",
              type: "cloud",
              name: "Android Relay Node",
              baseUrl: `http://127.0.0.1:${backend.edgeProxyPort}/geminibot`,
              authToken: backend.relayToken,
            },
          ],
        })
      );

      // 1. File upload via Cloud-Relay
      await webviewCdp.evalJs(`(() => {
        const input = document.querySelector('#attachment-file-input');
        const dt = new DataTransfer();
        dt.items.add(new File(['android relay file'], 'android-relay.txt', { type: 'text/plain' }));
        input.files = dt.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await webviewCdp.waitFor(
        `document.querySelectorAll('#composer-attachments-bar .attachment-chip:not(.is-uploading)').length === 1`,
        12_000
      );
      assert.equal(
        await webviewCdp.evalJs<boolean>(`Boolean(document.querySelector('#account-disconnected-gate')?.open)`),
        false,
        "Android Cloud-Relay upload must not lock AccountDisconnectedGate"
      );

      // 2. Chat roundtrip via Cloud-Relay with attachment
      backend.mockLlm.setHandler(async () => ({ text: "ANDROID_RELAY_CHAT_OK" }));
      await webviewCdp.typeText("#message-input", "云端中继带附件消息", { clear: true });
      await webviewCdp.click("#send-btn");
      await webviewCdp.waitFor(
        `Array.from(document.querySelectorAll('.bot-bubble')).some(el => (el.textContent || '').includes('ANDROID_RELAY_CHAT_OK'))`,
        12_000
      );
      backend.mockLlm.setHandler(undefined);

      setEvidence("androidCloudRelayChatUpload", { uploadStaged: true, chatVerified: true });
    },
    { getChrome: () => webviewCdp }
  );

  // ---------- P3-AND-04 ----------
  await collector.runCase(
    t,
    {
      id: "P3-AND-04",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D3",
      title: "云端中继账号查看 Bot 电脑桌面(noVNC 跨源免401与WebSocket鉴权建连)实机校验",
      module: "Android Real-APK Cloud-Relay Bot Computer noVNC",
    },
    async ({ setEvidence }) => {
      const envInfo = requireReadyAndroidSession();
      if (!webviewCdp) {
        webviewCdp = await attachAndroidWebViewCdp(envInfo.sdk, envInfo.serial, { timeoutMs: 20_000 });
      }
      const backend = await ensureAndroidRelayAndLocalBackend();
      const currentActiveId = await webviewCdp.evalJs<string>(`(() => {
        try { return JSON.parse(localStorage.getItem('twinklebot.accounts.v2') || '{}')?.activeAccountId || ''; } catch { return ''; }
      })()`);
      if (currentActiveId !== "android-cloud-relay") {
        await applyAccountInAndroidWebView(
          webviewCdp,
          JSON.stringify({
            activeAccountId: "android-cloud-relay",
            accounts: [
              {
                id: "android-cloud-relay",
                type: "cloud",
                name: "Android Relay Node",
                baseUrl: `http://127.0.0.1:${backend.edgeProxyPort}/geminibot`,
                authToken: backend.relayToken,
              },
            ],
          })
        );
      }

      const beforeVnc = backend.hits.vncHtml;
      const beforeCss = backend.hits.css;
      const beforeJs = backend.hits.uiJs;
      const beforeRfb = backend.hits.rfbJs;
      const beforeSvg = backend.hits.svg;
      const beforeWs = backend.hits.wsUpgrades;
      const beforeDenied = backend.deniedWithoutToken.length;

      await webviewCdp.evalJs(`(() => {
        window.__e2eNovncConnected = false;
        window.__e2eNovncResult = null;
        window.addEventListener('message', (ev) => {
          if (ev?.data?.type === 'e2e_novnc_connected') {
            window.__e2eNovncConnected = true;
            window.__e2eNovncResult = ev.data;
          }
        });
      })()`);
      await webviewCdp.click("#header-bot-pill");
      await webviewCdp.waitFor(`!document.querySelector('#mobile-inspector-sheet')?.hidden`, 5000);
      await webviewCdp.click("#mobile-bot-computer-open-btn");
      await webviewCdp.waitFor(`!document.querySelector('#bot-screen-overlay')?.hidden`, 6000);
      await webviewCdp.waitFor(`window.__e2eNovncConnected === true`, 12_000);

      const novncResult = await webviewCdp.evalJs<any>(`window.__e2eNovncResult`);
      assert.equal(
        backend.deniedWithoutToken.length,
        beforeDenied,
        `Strict subpath proxy rejected unauthenticated assets: ${JSON.stringify(backend.deniedWithoutToken.slice(beforeDenied))}`
      );
      assert.ok(
        backend.hits.vncHtml > beforeVnc &&
          backend.hits.css > beforeCss &&
          backend.hits.uiJs > beforeJs &&
          backend.hits.rfbJs > beforeRfb &&
          backend.hits.svg > beforeSvg &&
          backend.hits.wsUpgrades > beforeWs,
        "Cloud-Relay noVNC + CSS + ES modules + SVG + websockify upgrade must succeed inside Android WebView"
      );
      assert.equal(novncResult?.rfbOk, true, "Nested ES module import ../core/rfb.js must resolve");
      assert.equal(novncResult?.dlgDisplay, "none", "base.css must apply inside Android WebView iframe");
      assert.equal(backend.upstreamHasTokenLeak(), false, "Relay token must not leak upstream");

      await webviewCdp.click("#exit-fullscreen-btn");
      await webviewCdp.waitFor(`document.querySelector('#bot-screen-overlay')?.hidden`, 4000);

      setEvidence("androidCloudRelayNovnc", {
        vncDelta: backend.hits.vncHtml - beforeVnc,
        cssDelta: backend.hits.css - beforeCss,
        jsDelta: backend.hits.uiJs - beforeJs,
        rfbDelta: backend.hits.rfbJs - beforeRfb,
        svgDelta: backend.hits.svg - beforeSvg,
        wsDelta: backend.hits.wsUpgrades - beforeWs,
        dlgDisplay: novncResult?.dlgDisplay,
      });
    },
    { getChrome: () => webviewCdp }
  );

  // ---------- P3-AND-05 ----------
  await collector.runCase(
    t,
    {
      id: "P3-AND-05",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D2",
      title: "覆盖安装(adb install -r)本地/云端账号与 WebView 存储持久化保留校验",
      module: "Android APK Overwrite-Install Persistence",
    },
    async ({ setEvidence }) => {
      const envInfo = requireReadyAndroidSession();
      if (!webviewCdp) {
        webviewCdp = await attachAndroidWebViewCdp(envInfo.sdk, envInfo.serial, {
          timeoutMs: 20_000,
        });
      }

      const markerKey = "twinklebot.e2e.overwrite_marker";
      const markerValue = `and-overwrite-${Date.now()}`;
      await webviewCdp.evalJs(`(async () => {
        localStorage.setItem(${JSON.stringify(markerKey)}, ${JSON.stringify(markerValue)});
        if (window.Capacitor?.Plugins?.Preferences) {
          await window.Capacitor.Plugins.Preferences.set({ key: ${JSON.stringify(markerKey)}, value: ${JSON.stringify(markerValue)} });
        }
      })()`);
      // Trigger a navigation + wait briefly so Chromium WebView commits localStorage to LevelDB before adb install -r kills the process
      await webviewCdp.reload(true);
      await webviewCdp.waitFor(
        `Boolean(document.querySelector('#app-shell')) && localStorage.getItem(${JSON.stringify(markerKey)}) === ${JSON.stringify(markerValue)}`,
        15_000
      );
      await new Promise((r) => setTimeout(r, 1000));

      await webviewCdp.close();
      webviewCdp = null;

      installAndroidApk(envInfo.sdk, envInfo.serial, envInfo.apkPath);
      launchTwinkleBotAndroid(envInfo.sdk, envInfo.serial);

      webviewCdp = await attachAndroidWebViewCdp(envInfo.sdk, envInfo.serial, {
        timeoutMs: 25_000,
      });
      await webviewCdp.waitFor(`Boolean(document.querySelector('#app-shell'))`, 15_000);

      const persisted = await webviewCdp.evalJs<{ ls: string | null; pref: string | null }>(`(async () => {
        const ls = localStorage.getItem(${JSON.stringify(markerKey)});
        let pref = null;
        if (window.Capacitor?.Plugins?.Preferences) {
          const r = await window.Capacitor.Plugins.Preferences.get({ key: ${JSON.stringify(markerKey)} });
          pref = r?.value ?? null;
          await window.Capacitor.Plugins.Preferences.remove({ key: ${JSON.stringify(markerKey)} });
        }
        localStorage.removeItem(${JSON.stringify(markerKey)});
        return { ls, pref };
      })()`);

      assert.equal(persisted.ls, markerValue, "WebView localStorage must survive adb install -r");
      assert.equal(persisted.pref, markerValue, "Capacitor Preferences must survive adb install -r");

      setEvidence("androidOverwritePersist", { markerSurvived: true });
    },
    { getChrome: () => webviewCdp }
  );

  // ---------- P3-AND-06 ----------
  await collector.runCase(
    t,
    {
      id: "P3-AND-06",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D3",
      title: "Android 真机云端中继真实大模型对话(复用本地已安装模型/严格子路径/$0.25上限/零密钥泄漏)",
      module: "Android Real-APK Live LLM Cloud-Relay",
    },
    async ({ setEvidence }) => {
      const envInfo = requireReadyAndroidSession();
      if (process.env.TWINKLEBOT_REAL_ANDROID_SKIP_LIVE_MODEL === "1") {
        throw new EnvSkipSignal("Skipped because TWINKLEBOT_REAL_ANDROID_SKIP_LIVE_MODEL=1");
      }
      const installedCfg = await readInstalledLiveProviderConfig({ maxTurnUsd: 0.25 }).catch(() => null);
      if (!installedCfg) {
        throw new EnvSkipSignal(
          "No enabled model providers found in installed TwinkleBot Desktop settings.json"
        );
      }
      if (!webviewCdp) {
        webviewCdp = await attachAndroidWebViewCdp(envInfo.sdk, envInfo.serial, { timeoutMs: 20_000 });
      }

      const settingsHashBefore = sha256FileIfExists(installedCfg.settingsPath);
      const liveTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-and-live-relay-"));
      const liveRelayToken = "e2e-android-live-relay-tok-2026";
      const liveStore = createStore(liveTmpDir);
      liveStore.ensureAdminBot();
      const cloned = cloneSettingsForIsolatedDesktop(installedCfg.settingsPath, liveTmpDir, 0.25);
      assert.equal(cloned.cloned, true, "Cloned settings must include at least one enabled provider");
      liveStore.writeRelayAuth({
        mode: "external",
        enabled: true,
        publicUrl: "https://bot.example.com",
        accessToken: liveRelayToken,
        relayLocalPort: 0,
        enforceAuthOnRelayPort: true,
      });

      const liveConfig: Record<string, any> = {
        deployEnv: "local",
        initialRole: "master",
        sandboxMode: "full",
        host: "127.0.0.1",
        port: 0,
        relayListenPort: 0,
        forceRelayListener: true,
        executorUrl: "http://127.0.0.1:19999",
        executorToken: "e2e-exec-tok",
        defaultModel: "e2e-medium",
        fastModel: "e2e-fast",
        deepModel: "e2e-advanced",
        thinkingSummaryModel: "e2e-fast",
        models: [],
        maxSteps: 6,
        settleMs: 0,
        screen: { width: 1440, height: 900 },
        writeRoots: [liveTmpDir],
        dataDir: liveTmpDir,
      };
      const liveExecutor = {
        health: async () => ({ ok: true, screen: { width: 1440, height: 900 } }),
        call: async () => ({ ok: true }),
      };
      const liveModel = createModel({
        apiKey: "",
        getProviders: () => liveStore.readSettings()?.providers || [],
      });
      const liveRunner = createRunner({
        store: liveStore,
        config: liveConfig,
        model: liveModel,
        executor: liveExecutor,
      });
      const liveAppSrv = createServer({
        store: liveStore,
        config: liveConfig,
        runner: liveRunner,
        executor: liveExecutor,
        model: liveModel,
      });
      await new Promise<void>((r) => liveAppSrv.listen(0, "127.0.0.1", r));
      const liveMainPort = (liveAppSrv.address() as net.AddressInfo).port;

      let liveRelayPort = 0;
      const dl = Date.now() + 5000;
      while (Date.now() < dl) {
        const st: any = await (await fetch(`http://127.0.0.1:${liveMainPort}/api/relay/status`)).json();
        liveRelayPort = Number(st?.runtime?.relayListeningPort || 0);
        if (liveRelayPort > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(liveRelayPort > 0, "Live relay listener port must bind dynamically");

      const liveDeniedWithoutToken: string[] = [];
      const hasLiveEdgeAuth = (req: http.IncomingMessage, u: URL): boolean => {
        const authHdr = String(req.headers.authorization || "").trim();
        const xLocal = String(req.headers["x-local-token"] || "").trim();
        const queryTok = String(u.searchParams.get("token") || "").trim();
        return (
          authHdr === `Bearer ${liveRelayToken}` ||
          xLocal === liveRelayToken ||
          queryTok === liveRelayToken
        );
      };
      const liveEdgeProxy = http.createServer((req, res) => {
        const u = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
        if (!u.pathname.startsWith("/geminibot/") && u.pathname !== "/geminibot") {
          res.writeHead(404);
          return res.end("wrong prefix");
        }
        if (req.method !== "OPTIONS" && !hasLiveEdgeAuth(req, u)) {
          liveDeniedWithoutToken.push(u.pathname);
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": "0" });
          return res.end();
        }
        const strippedPath = (u.pathname.slice("/geminibot".length) || "/") + u.search;
        const headers: http.OutgoingHttpHeaders = {
          ...req.headers,
          "x-forwarded-prefix": "/geminibot",
          "x-forwarded-proto": "https",
        };
        delete headers["proxy-connection"];
        const pReq = http.request(
          { hostname: "127.0.0.1", port: liveRelayPort, path: strippedPath, method: req.method, headers },
          (pRes) => {
            res.writeHead(pRes.statusCode || 502, pRes.headers);
            pRes.pipe(res);
          }
        );
        pReq.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        req.pipe(pReq);
      });
      liveEdgeProxy.on("upgrade", (req, socket, head) => {
        socket.on("error", () => {});
        const u = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
        if ((!u.pathname.startsWith("/geminibot/") && u.pathname !== "/geminibot") || !hasLiveEdgeAuth(req, u)) {
          liveDeniedWithoutToken.push(`WS:${u.pathname}`);
          socket.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
          return socket.destroy();
        }
        const strippedPath = (u.pathname.slice("/geminibot".length) || "/") + u.search;
        const upReq = http.request({
          hostname: "127.0.0.1",
          port: liveRelayPort,
          path: strippedPath,
          method: "GET",
          headers: { ...req.headers, "x-forwarded-prefix": "/geminibot", "x-forwarded-proto": "https" },
        });
        upReq.on("upgrade", (upRes, upSock, upHead) => {
          upSock.on("error", () => {
            try {
              socket.destroy();
            } catch {}
          });
          socket.on("error", () => {
            try {
              upSock.destroy();
            } catch {}
          });
          const hdrLines = Object.entries(upRes.headers)
            .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : v}`)
            .join("\r\n");
          socket.write(`HTTP/1.1 101 Switching Protocols\r\n${hdrLines}\r\n\r\n`);
          if (upHead?.length) socket.write(upHead);
          if (head?.length) upSock.write(head);
          upSock.pipe(socket);
          socket.pipe(upSock);
        });
        upReq.on("error", () => socket.destroy());
        upReq.end();
      });
      await new Promise<void>((r) => liveEdgeProxy.listen(0, "127.0.0.1", r));
      const liveEdgePort = (liveEdgeProxy.address() as net.AddressInfo).port;
      setupAdbReverse(envInfo.sdk, envInfo.serial, liveEdgePort);

      try {
        await applyAccountInAndroidWebView(
          webviewCdp,
          JSON.stringify({
            activeAccountId: "android-live-relay",
            accounts: [
              {
                id: "android-live-relay",
                type: "cloud",
                name: "Android Live Relay",
                baseUrl: `http://127.0.0.1:${liveEdgePort}/geminibot`,
                authToken: liveRelayToken,
              },
            ],
          })
        );

        const marker = "AND_LIVE_RELAY_OK_9153";
        await webviewCdp.typeText("#message-input", `Reply with exactly: ${marker}`, { clear: true });
        await webviewCdp.click("#send-btn");
        await webviewCdp.waitFor(
          `Array.from(document.querySelectorAll('.bot-bubble')).some(el => (el.textContent || '').includes(${JSON.stringify(marker)}))`,
          45_000
        );

        assert.deepEqual(
          liveDeniedWithoutToken,
          [],
          `Live Android Cloud-Relay hit strict proxy without auth: ${JSON.stringify(liveDeniedWithoutToken)}`
        );
        const domText = await webviewCdp.evalJs<string>(`document.body ? document.body.innerText : ''`);
        for (const sec of installedCfg.secretValues) {
          assert.equal(domText.includes(sec), false, "API key must never appear in Android WebView DOM");
        }
        const usageRes = await (await fetch(`http://127.0.0.1:${liveMainPort}/api/usage`)).json() as any;
        const totalTokens = Number(usageRes?.totalTokens || 0);
        assert.ok(totalTokens > 0, `Expected real LLM totalTokens > 0, got ${JSON.stringify(usageRes)}`);
        assert.equal(
          sha256FileIfExists(installedCfg.settingsPath),
          settingsHashBefore,
          "Installed settings.json must remain untouched"
        );

        setEvidence("androidLiveCloudRelay", {
          source: installedCfg.source,
          totalTokens,
          markerVerified: true,
        });
      } finally {
        removeAdbReverse(envInfo.sdk, envInfo.serial, liveEdgePort);
        try {
          (liveEdgeProxy as any).closeAllConnections?.();
          (liveAppSrv as any).closeAllConnections?.();
        } catch {}
        const closeSrv = (srv: http.Server) =>
          new Promise<void>((done) => {
            const tm = setTimeout(done, 1000);
            srv.close(() => {
              clearTimeout(tm);
              done();
            });
          });
        await Promise.all([closeSrv(liveEdgeProxy), closeSrv(liveAppSrv)]);
        fs.rmSync(liveTmpDir, { recursive: true, force: true });
      }
    },
    { getChrome: () => webviewCdp }
  );

  // ---------- P3-AND-07 ----------
  await collector.runCase(
    t,
    {
      id: "P3-AND-07",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D3",
      title: "Android 真机多账号断线门禁拦截(AccountDisconnectedGate)与一键切换云端中继恢复校验",
      module: "Android Real-APK Multi-Account & Offline Gate Recovery",
    },
    async ({ setEvidence }) => {
      const envInfo = requireReadyAndroidSession();
      if (!webviewCdp) {
        webviewCdp = await attachAndroidWebViewCdp(envInfo.sdk, envInfo.serial, { timeoutMs: 20_000 });
      }
      const backend = await ensureAndroidRelayAndLocalBackend();

      const multiAccountsJson = JSON.stringify({
        activeAccountId: "android-dead-cloud",
        accounts: [
          {
            id: "android-dead-cloud",
            type: "cloud",
            name: "Dead Cloud Node",
            baseUrl: "http://127.0.0.1:1/dead",
            authToken: "dead-tok",
          },
          {
            id: "android-cloud-relay",
            type: "cloud",
            name: "Android Relay Node",
            baseUrl: `http://127.0.0.1:${backend.edgeProxyPort}/geminibot`,
            authToken: backend.relayToken,
          },
          {
            id: "android-local-lan",
            type: "lan",
            name: "Android Local Host",
            baseUrl: `http://127.0.0.1:${backend.mainPort}`,
          },
        ],
      });

      const persisted = await webviewCdp.evalJs<boolean>(`(async () => {
        const val = ${JSON.stringify(multiAccountsJson)};
        localStorage.setItem('twinklebot.accounts.v2', val);
        if (window.Capacitor?.Plugins?.Preferences) {
          for (let i = 0; i < 6; i++) {
            await window.Capacitor.Plugins.Preferences.set({ key: 'twinklebot.accounts.v2', value: val });
            const r = await window.Capacitor.Plugins.Preferences.get({ key: 'twinklebot.accounts.v2' });
            if (r?.value === val) return true;
            await new Promise((res) => setTimeout(res, 100));
          }
          return false;
        }
        return true;
      })()`);
      assert.equal(persisted, true, "Multi-account JSON must persist to Capacitor Preferences");

      await webviewCdp.reload(true);
      await webviewCdp.waitFor(
        `Boolean(document.querySelector('#account-disconnected-gate')?.open) && Boolean(document.querySelector('[data-account-gate-switch-id="android-cloud-relay"]'))`,
        15_000
      );

      await webviewCdp.click('[data-account-gate-switch-id="android-cloud-relay"]');
      await webviewCdp.waitFor(
        `!document.querySelector('#account-disconnected-gate')?.open && document.documentElement.dataset.realtimeConnected === '1'`,
        15_000
      );

      const mobileView = await webviewCdp.evalJs<string>(
        `document.querySelector('#app-shell')?.dataset?.mobileView || ''`
      );
      if (mobileView !== "chat") {
        await webviewCdp.waitFor(`Boolean(document.querySelector('#pinned-primary-bot'))`, 8000);
        await webviewCdp.click("#pinned-primary-bot");
        await webviewCdp.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 8000);
      }

      backend.mockLlm.setHandler(async () => ({ text: "ANDROID_SWITCH_RECOVERY_OK" }));
      await webviewCdp.typeText("#message-input", "断线切换云端中继恢复测试", { clear: true });
      await webviewCdp.click("#send-btn");
      await webviewCdp.waitFor(
        `Array.from(document.querySelectorAll('.bot-bubble')).some(el => (el.textContent || '').includes('ANDROID_SWITCH_RECOVERY_OK'))`,
        12_000
      );
      backend.mockLlm.setHandler(undefined);

      setEvidence("androidGateSwitchRecovery", {
        gateOpenedForDeadNode: true,
        switchedToRelay: true,
        chatVerified: true,
      });
    },
    { getChrome: () => webviewCdp }
  );

  // ---------- P3-AND-08 ----------
  await collector.runCase(
    t,
    {
      id: "P3-AND-08",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D3",
      title: "Android 真机 APK WebView Track A/B 核心流程：#composer-vault-btn 暂存/零明文发送/胶囊跳暂存区转正与 #mobile-tools-btn 纯提示词商店技能安装卸载",
      module: "Android Real-APK Track A/B Core Flows",
    },
    async ({ setEvidence }) => {
      const envInfo = requireReadyAndroidSession();
      if (!webviewCdp) {
        webviewCdp = await attachAndroidWebViewCdp(envInfo.sdk, envInfo.serial, { timeoutMs: 20_000 });
      }
      const backend = await ensureAndroidRelayAndLocalBackend();

      const diag: any = await (await fetch(`http://127.0.0.1:${backend.mainPort}/api/system/diagnostics`)).json();
      assert.ok(Array.isArray(diag.apiCapabilities));
      assert.ok(diag.apiCapabilities.includes("prompt-ota-v1"));
      assert.ok(diag.apiCapabilities.includes("vault-inline-v1"));

      await applyAccountInAndroidWebView(
        webviewCdp,
        JSON.stringify({
          activeAccountId: "android-local-lan",
          accounts: [
            {
              id: "android-local-lan",
              type: "lan",
              name: "Android Local Host",
              baseUrl: `http://127.0.0.1:${backend.mainPort}`,
            },
          ],
        })
      );

      // Spy on window.fetch in Android WebView for zero-plaintext assertion
      await webviewCdp.evalJs(`(() => {
        if (!window.__e2eAndFetchPatched) {
          window.__e2eAndFetchPatched = true;
          window.__e2eAndMsgReqs = [];
          const origFetch = window.fetch.bind(window);
          window.fetch = async (input, init) => {
            try {
              const url = typeof input === 'string' ? input : (input && input.url) || '';
              const method = (init && init.method) || (input && input.method) || 'GET';
              if (url.includes('/api/sessions/') && url.includes('/messages') && String(method).toUpperCase() === 'POST') {
                window.__e2eAndMsgReqs.push(typeof init?.body === 'string' ? init.body : '');
              }
            } catch {}
            return origFetch(input, init);
          };
        } else {
          window.__e2eAndMsgReqs = [];
        }
      })()`);

      // 1. Track B: #composer-vault-btn -> stage secret -> zero plaintext send -> .vault-capsule-pill -> Staging promote
      await webviewCdp.waitFor(`Boolean(document.querySelector('#composer-vault-btn'))`, 8000);
      await webviewCdp.click("#composer-vault-btn");
      await webviewCdp.waitFor(`!document.querySelector('#composer-vault-popover')?.hidden`, 5000);
      const andSecret = "sk-real-and-vault-666";
      await webviewCdp.fill("#composer-vault-secret-input", andSecret);
      await webviewCdp.click("#composer-vault-more-btn");
      await webviewCdp.fill("#composer-vault-title-input", "Android Real Key");
      await webviewCdp.fill("#composer-vault-env-input", "REAL_AND_KEY");
      await webviewCdp.click("#composer-vault-submit-btn");
      await webviewCdp.waitFor(
        `document.querySelector('#composer-vault-popover')?.hidden && /\\{\\{vault:sec_[a-f0-9]+\\}\\}/.test(document.querySelector('#message-input')?.value || '')`,
        6000
      );

      const inputVal = await webviewCdp.evalJs<string>(`document.querySelector('#message-input')?.value || ''`);
      const match = inputVal.match(/\{\{vault:(sec_[a-f0-9]+)\}\}/);
      assert.ok(match, `Expected {{vault:sec_...}} in Android composer, got: ${inputVal}`);
      const vaultId = match![1];
      assert.equal(inputVal.includes(andSecret), false);

      backend.mockLlm.setHandler(async ({ body }) => {
        if (!Array.isArray(body?.tools) || body.tools.length === 0) return { text: "思考中" };
        return { text: `ANDROID_REAL_VAULT_OK {{vault:${vaultId}}}` };
      });
      await webviewCdp.click("#send-btn");
      await webviewCdp.waitFor(`Boolean(document.querySelector('.vault-capsule-pill[data-vault-id="${vaultId}"]'))`, 12_000);
      backend.mockLlm.setHandler(undefined);

      const msgReqs = await webviewCdp.evalJs<string[]>(`window.__e2eAndMsgReqs || []`);
      assert.ok(msgReqs.some((r) => r.includes(`{{vault:${vaultId}}}`)));
      assert.equal(msgReqs.some((r) => r.includes(andSecret)), false, "Android APK must never send plaintext");
      assert.equal(
        await webviewCdp.evalJs<boolean>(`(document.body?.innerText || '').includes(${JSON.stringify(andSecret)})`),
        false
      );

      await webviewCdp.click(`.vault-capsule-pill[data-vault-id="${vaultId}"]`);
      await webviewCdp.waitFor(
        `!document.querySelector('#settings-modal-backdrop')?.hidden && Boolean(document.querySelector('.vault-tab[data-vault-tab="staging"].is-active'))`,
        6000
      );
      await webviewCdp.click(`button[data-vault-promote="${vaultId}"]`);
      await webviewCdp.waitFor(
        `!document.querySelector('button[data-vault-promote="${vaultId}"]')`,
        6000
      );
      await webviewCdp.click("#close-settings-modal-btn");
      await webviewCdp.waitFor(`document.querySelector('#settings-modal-backdrop')?.hidden`, 5000);

      // 2. Track A: #mobile-back-btn -> #mobile-tools-btn -> #prompt-store-skills-section install & uninstall
      await webviewCdp.click("#mobile-back-btn");
      await webviewCdp.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'list'`, 6000);
      await webviewCdp.click("#mobile-tools-btn");
      await webviewCdp.waitFor(`Boolean(document.querySelector('#prompt-store-skills-section'))`, 8000);
      await webviewCdp.click(
        `#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-pill-btn.is-primary`
      );
      await webviewCdp.waitFor(
        `Boolean(document.querySelector('#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-added-status'))`,
        6000
      );

      const shotDir = path.join(EVIDENCE_DIR, "P3-AND-08");
      const shotPath = path.join(shotDir, "android-track-ab.png");
      captureAndroidScreenshot(envInfo.sdk, envInfo.serial, shotPath);

      await webviewCdp.click(
        `#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-pill-btn.is-danger-text`
      );
      await webviewCdp.waitFor(
        `Boolean(document.querySelector('#prompt-store-skills-section .skill-remove-confirm button.is-danger'))`,
        5000
      );
      await webviewCdp.click("#prompt-store-skills-section .skill-remove-confirm button.is-danger");
      await webviewCdp.waitFor(
        `Boolean(document.querySelector('#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-pill-btn.is-primary'))`,
        6000
      );
      await webviewCdp.click("#close-apps-modal-btn");
      await webviewCdp.waitFor(`document.querySelector('#apps-modal-backdrop')?.hidden`, 5000);

      setEvidence("androidTrackAB", {
        capabilities: diag.apiCapabilities,
        vaultId,
        promotedToActive: true,
        promptStoreVerified: true,
        screenshotPath: shotPath,
      });
    },
    { getChrome: () => webviewCdp }
  );
});
