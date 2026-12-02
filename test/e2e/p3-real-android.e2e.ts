import test from "node:test";
import assert from "node:assert/strict";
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
  setupAdbReverse,
  type AndroidEmulatorSession,
} from "../helpers/android-emulator-harness.js";
import {
  createSuiteCollector,
  EVIDENCE_DIR,
  EnvSkipSignal,
  PROJECT_ROOT,
} from "../helpers/e2e-report-collector.js";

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
    relayToken: string;
    hits: { vncHtml: number; css: number; uiJs: number; wsUpgrades: number };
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

    const hits = { vncHtml: 0, css: 0, uiJs: 0, wsUpgrades: 0 };
    const wsUpgradeSockets = new Set<any>();
    const mockNovncSrv = http.createServer((req, res) => {
      const p = (req.url || "/").split("?")[0];
      if (p === "/vnc.html") {
        hits.vncHtml += 1;
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          `<!doctype html><html><head><link rel="stylesheet" href="app/styles/base.css"></head><body>` +
            `<div id="noVNC_status">AndroidMock</div>` +
            `<script type="module" crossorigin="anonymous" src="app/ui.js"></script>` +
            `</body></html>`
        );
        return;
      }
      if (p === "/app/styles/base.css") {
        hits.css += 1;
        res.writeHead(200, { "Content-Type": "text/css" });
        res.end("body{margin:0}");
        return;
      }
      if (p === "/app/ui.js") {
        hits.uiJs += 1;
        res.writeHead(200, { "Content-Type": "application/javascript" });
        res.end(
          `const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';` +
            `const wsPath = (new URLSearchParams(location.search).get('path') || 'novnc/websockify').replace(/^\\/+/, '');` +
            `const ws = new WebSocket(proto + '//' + location.host + '/' + wsPath);` +
            `ws.addEventListener('open', () => { window.parent && window.parent.postMessage({ type: 'e2e_novnc_connected' }, '*'); });`
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    mockNovncSrv.on("upgrade", (req, socket) => {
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

    setupAdbReverse(envInfo.sdk, envInfo.serial, mainPort);
    setupAdbReverse(envInfo.sdk, envInfo.serial, relayPort);

    sharedHarness = {
      mainPort,
      relayPort,
      relayToken,
      hits,
      mockLlm,
      close: async () => {
        removeAdbReverse(envInfo.sdk, envInfo.serial, mainPort);
        removeAdbReverse(envInfo.sdk, envInfo.serial, relayPort);
        for (const s of wsUpgradeSockets) {
          try {
            s.destroy();
          } catch {}
        }
        wsUpgradeSockets.clear();
        try {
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
    await cdp.evalJs(`(async () => {
      const val = ${JSON.stringify(accountsJson)};
      localStorage.setItem('twinklebot.accounts.v2', val);
      if (window.Capacitor?.Plugins?.Preferences) {
        await window.Capacitor.Plugins.Preferences.set({ key: 'twinklebot.accounts.v2', value: val });
      }
    })()`);
    await cdp.reload(true);
    await cdp.waitFor(
      `Boolean(document.querySelector('#app-shell')) && document.documentElement.dataset.realtimeConnected === '1'`,
      15_000
    );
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

      const attachedDevices = listConnectedAdbDevices(sdk).filter((d) => d.state === "device");
      const avds = listAvds(sdk);
      const autoCreateAvd = process.env.TWINKLEBOT_ANDROID_AUTO_CREATE_AVD === "1";
      if (attachedDevices.length === 0 && avds.length === 0 && !autoCreateAvd) {
        throw new EnvSkipSignal(
          "No attached Android device and no AVD found. Run `node scripts/android-avd-setup.mjs --create` (or set TWINKLEBOT_ANDROID_AUTO_CREATE_AVD=1)."
        );
      }

      emulatorSession = await ensureAndroidEmulator({
        sdk,
        serial: process.env.TWINKLEBOT_ANDROID_SERIAL || undefined,
        avdName: process.env.TWINKLEBOT_ANDROID_AVD || undefined,
        headed: process.env.TWINKLEBOT_E2E_HEADED === "1",
        autoCreateAvd,
      });

      installAndroidApk(sdk, emulatorSession.serial, targetApkPath);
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
              baseUrl: `http://127.0.0.1:${backend.relayPort}`,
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
                baseUrl: `http://127.0.0.1:${backend.relayPort}`,
                authToken: backend.relayToken,
              },
            ],
          })
        );
      }

      const beforeVnc = backend.hits.vncHtml;
      const beforeJs = backend.hits.uiJs;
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

      assert.ok(
        backend.hits.vncHtml > beforeVnc && backend.hits.uiJs > beforeJs && backend.hits.wsUpgrades > beforeWs,
        "Cloud-Relay noVNC + ES module + websockify upgrade must succeed inside Android WebView"
      );

      await webviewCdp.click("#exit-fullscreen-btn");
      await webviewCdp.waitFor(`document.querySelector('#bot-screen-overlay')?.hidden`, 4000);

      setEvidence("androidCloudRelayNovnc", {
        vncDelta: backend.hits.vncHtml - beforeVnc,
        jsDelta: backend.hits.uiJs - beforeJs,
        wsDelta: backend.hits.wsUpgrades - beforeWs,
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
});
