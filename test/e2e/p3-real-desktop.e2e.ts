import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { createStore } from "../../src/store/index.js";
import type { HeadlessChromeSession } from "../helpers/cdp-browser-harness.js";
import {
  createSuiteCollector,
  EnvSkipSignal,
} from "../helpers/e2e-report-collector.js";
import {
  discoverInstalledDesktop,
  launchInstalledDesktopIsolated,
  probeDesktopHealth,
  probeLocalSandboxForDesktop,
  runOverwriteInstallIfAllowed,
  sha256FileIfExists,
  type IsolatedDesktopInstance,
} from "../helpers/real-desktop-harness.js";

function assertNoSecretsLeaked(text: string, secrets: string[], context: string): void {
  for (const s of secrets) {
    if (!s || s.length < 8) continue;
    assert.equal(text.includes(s), false, `Sensitive credential leaked into ${context}`);
  }
}

async function startLoopbackSandboxAndNovnc(executorToken: string) {
  const hits = { health: 0, displays: 0, vncHtml: 0, css: 0, uiJs: 0, wsUpgrades: 0 };

  const execSrv = http.createServer((req, res) => {
    const auth = String(req.headers.authorization || "");
    if (auth !== `Bearer ${executorToken}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
      return;
    }
    const p = (req.url || "/").split("?")[0];
    if (p === "/health") {
      hits.health += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: "ready", screen: { width: 1440, height: 900 } }));
      return;
    }
    if (p === "/displays") {
      hits.displays += 1;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, displays: [] }));
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "not found" }));
  });
  await new Promise<void>((r) => execSrv.listen(0, "127.0.0.1", r));
  const execPort = (execSrv.address() as net.AddressInfo).port;

  const novncSrv = http.createServer((req, res) => {
    const p = (req.url || "/").split("?")[0];
    if (p === "/vnc.html") {
      hits.vncHtml += 1;
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(
        `<!doctype html><html><head><link rel="stylesheet" href="app/styles/base.css"></head><body>` +
          `<div id="noVNC_status">Connected</div>` +
          `<script type="module" src="app/ui.js"></script>` +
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
          `const ws = new WebSocket(proto + '//' + location.host + '/novnc/websockify');` +
          `ws.addEventListener('open', () => { window.parent && window.parent.postMessage({ type: 'e2e_novnc_connected' }, '*'); });`
      );
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  novncSrv.on("upgrade", (req, socket) => {
    if (String(req.url || "").startsWith("/websockify")) {
      hits.wsUpgrades += 1;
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
  await new Promise<void>((r) => novncSrv.listen(0, "127.0.0.1", r));
  const novncPort = (novncSrv.address() as net.AddressInfo).port;

  return {
    hits,
    executorUrl: `http://127.0.0.1:${execPort}`,
    novncUrl: `http://127.0.0.1:${novncPort}/vnc.html?autoconnect=true`,
    close: async () => {
      try {
        (execSrv as any).closeAllConnections?.();
        (novncSrv as any).closeAllConnections?.();
      } catch {}
      await Promise.all([
        new Promise<void>((done) => execSrv.close(() => done())),
        new Promise<void>((done) => novncSrv.close(() => done())),
      ]);
    },
  };
}

test("P3 Suite: Layer 1 Real Installed Desktop Core Flows (Boot, Model Chat, Upload, Bot Computer & Overwrite)", async (t) => {
  const collector = createSuiteCollector("p3-real-desktop");
  let activeCdp: HeadlessChromeSession | null = null;
  const realDesktopEnabled = process.env.TWINKLEBOT_E2E_REAL_DESKTOP === "1";

  const discovery = realDesktopEnabled ? await discoverInstalledDesktop() : null;
  const preExistingRunning = Boolean(discovery?.runningHealth?.ok);
  const settingsHashBefore = discovery ? sha256FileIfExists(discovery.settingsPath) : null;

  let sharedInstance: IsolatedDesktopInstance | null = null;
  let sharedSandboxMode: "real_sandbox" | "loopback_novnc_on_real_desktop" = "loopback_novnc_on_real_desktop";
  let sharedLoopbackSandbox: Awaited<ReturnType<typeof startLoopbackSandboxAndNovnc>> | null = null;

  const ensureSharedDesktopInstance = async (): Promise<IsolatedDesktopInstance> => {
    if (sharedInstance) return sharedInstance;
    if (!discovery?.binaryPath) {
      throw new EnvSkipSignal(
        "Installed TwinkleBot Desktop binary not found (set TWINKLEBOT_REAL_DESKTOP_BIN)"
      );
    }

    const probe = await probeLocalSandboxForDesktop(discovery);
    let executorUrl = probe.executorUrl;
    let executorToken = probe.executorToken;
    let novncUrl = probe.novncUrl;

    if (probe.online) {
      sharedSandboxMode = "real_sandbox";
    } else {
      sharedSandboxMode = "loopback_novnc_on_real_desktop";
      executorToken = crypto.randomBytes(16).toString("hex");
      sharedLoopbackSandbox = await startLoopbackSandboxAndNovnc(executorToken);
      executorUrl = sharedLoopbackSandbox.executorUrl;
      novncUrl = sharedLoopbackSandbox.novncUrl;
    }

    sharedInstance = await launchInstalledDesktopIsolated({
      binaryPath: discovery.binaryPath,
      executorUrl,
      executorToken,
      novncUrl,
      headed: process.env.TWINKLEBOT_E2E_HEADED === "1",
    });
    return sharedInstance;
  };

  t.after(async () => {
    activeCdp = null;
    if (sharedInstance) {
      await sharedInstance.close().catch(() => {});
      sharedInstance = null;
    }
    if (sharedLoopbackSandbox) {
      await sharedLoopbackSandbox.close().catch(() => {});
      sharedLoopbackSandbox = null;
    }
    if (discovery && realDesktopEnabled) {
      const settingsHashAfter = sha256FileIfExists(discovery.settingsPath);
      assert.equal(
        settingsHashAfter,
        settingsHashBefore,
        "Layer 1 isolated real-desktop tests must never alter user's real settings.json"
      );
      if (preExistingRunning) {
        const stillUp = await probeDesktopHealth(discovery.runningUrl, 2500);
        assert.equal(
          Boolean(stillUp?.ok),
          true,
          "Existing running TwinkleBot Desktop instance must remain healthy after Layer 1 tests"
        );
      }
    }
  });

  // ---------- P3-DESK-01 ----------
  await collector.runCase(
    t,
    {
      id: "P3-DESK-01",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D1",
      title: "已安装程序启动、userData 发现与 Electron 主界面就绪校验",
      module: "Real Desktop Boot & Discovery",
    },
    async ({ setEvidence }) => {
      if (!realDesktopEnabled || !discovery) {
        throw new EnvSkipSignal(
          "Opt-in Layer 1 real desktop suite: run `npm run test:e2e:real-desktop` or set TWINKLEBOT_E2E_REAL_DESKTOP=1"
        );
      }
      if (!discovery.binaryPath) {
        throw new EnvSkipSignal(
          "No installed TwinkleBot Desktop binary found (override via TWINKLEBOT_REAL_DESKTOP_BIN)"
        );
      }

      if (discovery.runningHealth) {
        assert.equal(discovery.runningHealth.ok, true, "Running /api/system/health must return ok:true");
        assertNoSecretsLeaked(
          JSON.stringify(discovery.runningHealth),
          discovery.secretValues,
          "running /api/system/health"
        );
      }

      const inst = await ensureSharedDesktopInstance();
      activeCdp = inst.cdpSession;
      assert.equal(inst.health.ok, true, "Isolated installed desktop backend must return ok:true");
      assert.equal(
        inst.cdpAttached,
        true,
        `Installed Electron BrowserWindow must attach over CDP (${inst.cdpError || "no target"})`
      );
      const cdp = inst.cdpSession!;
      await cdp.waitFor(
        `document.documentElement.dataset.electron === 'true' && Boolean(window.twinklebotDesktop?.isElectron) && Boolean(document.querySelector('#app-shell')) && document.documentElement.dataset.realtimeConnected === '1'`,
        15_000
      );
      assert.equal(cdp.pageErrors.length, 0, `Real Electron pageErrors: ${cdp.pageErrors.join("; ")}`);

      setEvidence("desktopBoot", {
        binaryPath: discovery.binaryPath,
        isolatedPort: inst.desktopPort,
        appVersion: inst.health.appVersion,
        runningInstanceHealthy: preExistingRunning,
        enabledProviderCount: discovery.enabledProviderCount,
      });
    },
    { getChrome: () => activeCdp }
  );

  // ---------- P3-DESK-02 ----------
  await collector.runCase(
    t,
    {
      id: "P3-DESK-02",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D3",
      title: "本地账号已配置真实模型核心对话(隔离克隆/单轮$0.25上限/零密钥泄漏)",
      module: "Real Desktop Live Model Chat",
    },
    async ({ setEvidence }) => {
      if (!realDesktopEnabled || !discovery) {
        throw new EnvSkipSignal("Opt-in Layer 1 real desktop suite: run `npm run test:e2e:real-desktop`");
      }
      if (process.env.TWINKLEBOT_REAL_DESKTOP_SKIP_LIVE_MODEL === "1") {
        throw new EnvSkipSignal("Skipped because TWINKLEBOT_REAL_DESKTOP_SKIP_LIVE_MODEL=1");
      }
      if (!discovery.binaryPath) {
        throw new EnvSkipSignal("Installed TwinkleBot Desktop binary not found");
      }
      if (discovery.enabledProviderCount <= 0 || !fs.existsSync(discovery.settingsPath)) {
        throw new EnvSkipSignal(
          "No enabled model providers with API key found in installed userData data/settings.json"
        );
      }

      const liveInst = await launchInstalledDesktopIsolated({
        binaryPath: discovery.binaryPath,
        sourceSettingsPath: discovery.settingsPath,
        seedProvidersFromUserData: true,
        maxTurnUsd: 0.25,
        headed: process.env.TWINKLEBOT_E2E_HEADED === "1",
      });
      activeCdp = liveInst.cdpSession;
      t.after(async () => {
        if (activeCdp === liveInst.cdpSession) activeCdp = null;
        await liveInst.close().catch(() => {});
      });

      assert.equal(liveInst.cdpAttached, true, `CDP must attach (${liveInst.cdpError || "no session"})`);
      const cdp = liveInst.cdpSession!;
      await cdp.waitFor(
        `Boolean(document.querySelector('#app-shell')) && document.documentElement.dataset.realtimeConnected === '1'`,
        15_000
      );
      await cdp.waitFor(
        `Boolean(document.querySelector('#pinned-primary-bot') || document.querySelector('#session-list .session-item'))`,
        10_000
      );
      await cdp.evalJs(`(() => {
        if (document.querySelector('#message-input')) return;
        const target =
          document.querySelector('#pinned-primary-bot') ||
          document.querySelector('#session-list .session-item');
        target && target.click();
      })()`);
      await cdp.waitFor(`Boolean(document.querySelector('#message-input'))`, 8000);

      const marker = "DESK_LIVE_OK_7391";
      await cdp.typeText("#message-input", `Reply with exactly: ${marker}`, { clear: true });
      await cdp.click("#send-btn");
      await cdp.waitFor(
        `Array.from(document.querySelectorAll('.bot-bubble')).some(el => (el.textContent || '').includes(${JSON.stringify(marker)}))`,
        45_000
      );

      const domText = await cdp.evalJs<string>(`document.body ? document.body.innerText : ''`);
      assertNoSecretsLeaked(domText, discovery.secretValues, "real desktop DOM");

      const isoStore = createStore(liveInst.dataDir);
      assert.ok(isoStore.listSessions().length >= 1, "Isolated desktop store must preserve admin session");

      setEvidence("liveModelChat", {
        enabledProviderCount: discovery.enabledProviderCount,
        markerVerified: true,
      });

      activeCdp = null;
      await liveInst.close();
    },
    { getChrome: () => activeCdp }
  );

  // ---------- P3-DESK-03 ----------
  await collector.runCase(
    t,
    {
      id: "P3-DESK-03",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D2",
      title: "本地账号核心附件上传暂存链路(真实 Electron 窗口/零门禁误锁/零报错)",
      module: "Real Desktop File Upload",
    },
    async ({ setEvidence }) => {
      if (!realDesktopEnabled || !discovery) {
        throw new EnvSkipSignal("Opt-in Layer 1 real desktop suite: run `npm run test:e2e:real-desktop`");
      }

      const inst = await ensureSharedDesktopInstance();
      activeCdp = inst.cdpSession;
      const cdp = inst.cdpSession!;
      await cdp.waitFor(
        `Boolean(document.querySelector('#pinned-primary-bot') || document.querySelector('#session-list .session-item'))`,
        10_000
      );
      await cdp.evalJs(`(() => {
        if (document.querySelector('#attachment-file-input')) return;
        const target =
          document.querySelector('#pinned-primary-bot') ||
          document.querySelector('#session-list .session-item');
        target && target.click();
      })()`);
      await cdp.waitFor(`Boolean(document.querySelector('#attachment-file-input'))`, 8000);

      const sampleUpload = path.join(inst.userDataDir, "real-desktop-e2e-upload.txt");
      fs.writeFileSync(sampleUpload, "twinklebot layer1 desktop real binary upload", "utf8");
      await cdp.setFileInputFiles("#attachment-file-input", [sampleUpload]);
      await cdp.waitFor(
        `document.querySelectorAll('#composer-attachments-bar .attachment-chip:not(.is-uploading)').length === 1`,
        10_000
      );
      assert.equal(
        await cdp.evalJs<boolean>(`Boolean(document.querySelector('#account-disconnected-gate')?.open)`),
        false,
        "Local desktop attachment staging must not open disconnected gate"
      );
      assert.equal(cdp.pageErrors.length, 0, `Real Electron pageErrors: ${cdp.pageErrors.join("; ")}`);

      setEvidence("desktopUpload", { stagedChips: 1 });
    },
    { getChrome: () => activeCdp }
  );

  // ---------- P3-DESK-04 ----------
  await collector.runCase(
    t,
    {
      id: "P3-DESK-04",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D2",
      title: "本地账号 Bot 电脑状态探活与桌面查看(noVNC iframe 打开/建连/退出)",
      module: "Real Desktop Local Bot Computer & noVNC",
    },
    async ({ setEvidence }) => {
      if (!realDesktopEnabled || !discovery) {
        throw new EnvSkipSignal("Opt-in Layer 1 real desktop suite: run `npm run test:e2e:real-desktop`");
      }

      const inst = await ensureSharedDesktopInstance();
      activeCdp = inst.cdpSession;
      const cdp = inst.cdpSession!;

      await cdp.waitFor(
        `document.querySelector('#bot-computer-card')?.dataset?.computerOnline === 'true'`,
        15_000
      );

      if (sharedSandboxMode === "loopback_novnc_on_real_desktop") {
        await cdp.evalJs(`(() => {
          window.__e2eNovncConnected = false;
          window.addEventListener('message', (ev) => {
            if (ev?.data?.type === 'e2e_novnc_connected') window.__e2eNovncConnected = true;
          });
        })()`);
      }

      await cdp.click("#bot-computer-card");
      await cdp.waitFor(`!document.querySelector('#bot-screen-overlay')?.hidden`, 6000);
      await cdp.waitFor(
        `String(document.querySelector('#novnc-frame')?.getAttribute('src') || '').includes('/novnc/')`,
        6000
      );

      if (sharedSandboxMode === "loopback_novnc_on_real_desktop") {
        await cdp.waitFor(`window.__e2eNovncConnected === true`, 10_000);
        assert.ok(
          (sharedLoopbackSandbox?.hits.vncHtml || 0) >= 1 &&
            (sharedLoopbackSandbox?.hits.uiJs || 0) >= 1 &&
            (sharedLoopbackSandbox?.hits.wsUpgrades || 0) >= 1,
          "Installed desktop noVNC proxy + WebSocket upgrade must succeed"
        );
      }

      await cdp.click("#exit-fullscreen-btn");
      await cdp.waitFor(`document.querySelector('#bot-screen-overlay')?.hidden`, 4000);

      setEvidence("desktopBotComputer", {
        mode: sharedSandboxMode,
        hits: sharedLoopbackSandbox?.hits || null,
      });
    },
    { getChrome: () => activeCdp }
  );

  // ---------- P3-DESK-05 ----------
  await collector.runCase(
    t,
    {
      id: "P3-DESK-05",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D2",
      title: "桌面安装包覆盖安装(Overwrite-Install) userData 配置与已存模型无损保留校验",
      module: "Real Desktop Overwrite-Install Preservation",
    },
    async ({ setEvidence }) => {
      if (!realDesktopEnabled || !discovery) {
        throw new EnvSkipSignal("Opt-in Layer 1 real desktop suite: run `npm run test:e2e:real-desktop`");
      }
      if (!discovery.userDataExists) {
        throw new EnvSkipSignal(
          `Desktop userData directory does not exist yet: ${discovery.userDataDir}`
        );
      }

      assert.equal(
        fs.existsSync(discovery.desktopConfigPath) || fs.existsSync(discovery.settingsPath),
        true,
        "Installed userData must contain desktop-config.json or data/settings.json"
      );

      const overwriteResult = await runOverwriteInstallIfAllowed({
        installerPath: process.env.TWINKLEBOT_REAL_DESKTOP_INSTALLER,
        allowOverwrite: process.env.TWINKLEBOT_REAL_DESKTOP_ALLOW_OVERWRITE === "1",
        settingsPath: discovery.settingsPath,
      });

      setEvidence("overwriteInstall", overwriteResult);
    }
  );
});
