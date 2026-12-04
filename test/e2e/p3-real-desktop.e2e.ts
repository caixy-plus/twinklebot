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
import {
  createSuiteCollector,
  EnvSkipSignal,
} from "../helpers/e2e-report-collector.js";
import { startMockLlmServer } from "../helpers/e2e-protocol-fixtures.js";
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

  // ---------- P3-DESK-06 ----------
  await collector.runCase(
    t,
    {
      id: "P3-DESK-06",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D3",
      title: "真实大模型工具调用与资料库笔记落盘闭环(复用本地已安装模型/隔离克隆/$0.25上限)",
      module: "Real Desktop Live Model Tool Use",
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

      const marker = "DESK_TOOL_OK_4821";
      await cdp.typeText(
        "#message-input",
        `请立刻实际调用 library_manage 工具：action="save_note"，title="e2e-live-desk"，content="${marker}"。不要模拟或口头跳过工具调用，必须在工具真实执行并返回结果之后，最后回复 ${marker}。`,
        { clear: true }
      );
      await cdp.click("#send-btn");
      await cdp.waitFor(
        `Array.from(document.querySelectorAll('.bot-bubble')).some(el => (el.textContent || '').includes(${JSON.stringify(marker)})) && document.querySelector('#header-bot-status')?.dataset?.status !== 'running'`,
        60_000
      );

      const isoStore = createStore(liveInst.dataDir);
      const sessions = isoStore.listSessions();
      assert.ok(sessions.length >= 1, "Isolated desktop store must preserve session");

      let foundLibraryAction = false;
      let foundLibraryResult = false;
      let activeSessionId = "";
      const recordedEventSummary: Array<{ type: string; name?: string }> = [];
      for (const s of sessions) {
        const evs = isoStore.readEvents(s.id) as Array<Record<string, any>>;
        for (const e of evs) {
          recordedEventSummary.push({ type: String(e.type || ""), name: e.name ? String(e.name) : undefined });
          if (e.type === "action" && String(e.name || "") === "library_manage") {
            if (JSON.stringify(e).includes(marker)) {
              foundLibraryAction = true;
              activeSessionId = s.id;
            }
          }
          if (e.type === "result" && String(e.name || "") === "library_manage") {
            const rawRes = JSON.stringify(e);
            if (!rawRes.includes('"ok":false')) {
              foundLibraryResult = true;
              if (!activeSessionId) activeSessionId = s.id;
            }
          }
        }
      }
      assert.equal(
        foundLibraryAction && foundLibraryResult,
        true,
        `Live LLM must execute library_manage tool (events=${JSON.stringify(recordedEventSummary)})`
      );

      let savedNoteVerified = false;
      const savedPathsToClean: string[] = [];
      if (activeSessionId) {
        try {
          const libResp = await fetch(`${liveInst.baseUrl}/api/sessions/${encodeURIComponent(activeSessionId)}/library`, {
            headers: { "x-local-token": liveInst.localToken },
          });
          if (libResp.ok) {
            const libJson = (await libResp.json()) as any;
            const items: any[] = Array.isArray(libJson?.items) ? libJson.items : [];
            for (const item of items) {
              const p = String(item?.path || "").trim();
              if (p) savedPathsToClean.push(p);
              if (
                String(item?.title || item?.name || "").includes("e2e-live-desk") ||
                (p && fs.existsSync(p) && fs.readFileSync(p, "utf8").includes(marker))
              ) {
                savedNoteVerified = true;
              }
            }
          }
        } finally {
          for (const p of savedPathsToClean) {
            try {
              if (fs.existsSync(p)) fs.rmSync(p, { force: true });
            } catch {}
          }
        }
      }
      assert.equal(savedNoteVerified, true, "Saved note from live library_manage call must appear in Library");

      const domText = await cdp.evalJs<string>(`document.body ? document.body.innerText : ''`);
      assertNoSecretsLeaked(domText, discovery.secretValues, "real desktop tool-use DOM");
      assert.equal(cdp.pageErrors.length, 0, `Real Electron pageErrors: ${cdp.pageErrors.join("; ")}`);

      setEvidence("liveModelToolUse", {
        enabledProviderCount: discovery.enabledProviderCount,
        toolPersisted: true,
      });

      activeCdp = null;
      await liveInst.close();
    },
    { getChrome: () => activeCdp }
  );

  // ---------- P3-DESK-07 ----------
  await collector.runCase(
    t,
    {
      id: "P3-DESK-07",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D3",
      title: "桌面端云端中继账号切换、严格子路径对话与 Bot 电脑桌面(noVNC)建连实机校验",
      module: "Real Desktop Cloud-Relay & noVNC",
    },
    async ({ setEvidence }) => {
      if (!realDesktopEnabled || !discovery) {
        throw new EnvSkipSignal("Opt-in Layer 1 real desktop suite: run `npm run test:e2e:real-desktop`");
      }

      const inst = await ensureSharedDesktopInstance();
      activeCdp = inst.cdpSession;
      const cdp = inst.cdpSession!;

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-desk-relay-e2e-"));
      const relayToken = "e2e-desktop-relay-tok-2026";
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
            apiKey: "sk-e2e-desktop-relay-mock",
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
              `<div id="noVNC_status">DesktopRelayMock</div>` +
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
      const model = createModel({ apiKey: "", getProviders: () => store.readSettings()?.providers || [] });
      const runner = createRunner({ store, config, model, executor });
      const relayAppSrv = createServer({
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
      await new Promise<void>((r) => relayAppSrv.listen(0, "127.0.0.1", r));
      const mainPort = (relayAppSrv.address() as net.AddressInfo).port;
      let relayPort = 0;
      const dl = Date.now() + 5000;
      while (Date.now() < dl) {
        const st: any = await (await fetch(`http://127.0.0.1:${mainPort}/api/relay/status`)).json();
        relayPort = Number(st?.runtime?.relayListeningPort || 0);
        if (relayPort > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(relayPort > 0, "Relay listener must bind dynamically");

      const hasEdgeTokenAuth = (req: http.IncomingMessage, u: URL): boolean => {
        const authHdr = String(req.headers.authorization || "").trim();
        const xLocal = String(req.headers["x-local-token"] || "").trim();
        const queryTok = String(u.searchParams.get("token") || "").trim();
        return authHdr === `Bearer ${relayToken}` || xLocal === relayToken || queryTok === relayToken;
      };
      const edgeProxySrv = http.createServer((req, res) => {
        const u = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
        if (!u.pathname.startsWith("/geminibot/") && u.pathname !== "/geminibot") {
          res.writeHead(404);
          return res.end("wrong prefix");
        }
        if (req.method !== "OPTIONS" && !hasEdgeTokenAuth(req, u)) {
          deniedWithoutToken.push(u.pathname);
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
          { hostname: "127.0.0.1", port: relayPort, path: strippedPath, method: req.method, headers },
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
      edgeProxySrv.on("upgrade", (req, socket, head) => {
        const u = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
        if ((!u.pathname.startsWith("/geminibot/") && u.pathname !== "/geminibot") || !hasEdgeTokenAuth(req, u)) {
          deniedWithoutToken.push(`WS:${u.pathname}`);
          socket.write("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
          return socket.destroy();
        }
        const strippedPath = (u.pathname.slice("/geminibot".length) || "/") + u.search;
        const upReq = http.request({
          hostname: "127.0.0.1",
          port: relayPort,
          path: strippedPath,
          method: "GET",
          headers: { ...req.headers, "x-forwarded-prefix": "/geminibot", "x-forwarded-proto": "https" },
        });
        upReq.on("upgrade", (upRes, upSock, upHead) => {
          wsUpgradeSockets.add(socket);
          wsUpgradeSockets.add(upSock);
          socket.on("error", () => {
            try { upSock.destroy(); } catch {}
          });
          upSock.on("error", () => {
            try { socket.destroy(); } catch {}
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
      await new Promise<void>((r) => edgeProxySrv.listen(0, "127.0.0.1", r));
      const edgeProxyPort = (edgeProxySrv.address() as net.AddressInfo).port;

      try {
        const cloudState = {
          activeAccountId: "desktop-cloud-relay",
          accounts: [
            {
              id: "local",
              type: "local",
              name: "本地账号",
              baseUrl: inst.baseUrl,
            },
            {
              id: "desktop-cloud-relay",
              type: "cloud",
              name: "Desktop Relay Node",
              baseUrl: `http://127.0.0.1:${edgeProxyPort}/geminibot`,
              authToken: relayToken,
            },
          ],
        };
        await cdp.evalJs(`(async () => {
          const nextState = ${JSON.stringify(cloudState)};
          localStorage.setItem('twinklebot.accounts.v2', JSON.stringify(nextState));
          if (window.twinklebotDesktop?.saveAccounts) {
            await window.twinklebotDesktop.saveAccounts(nextState);
          }
        })()`);
        await cdp.reload(true);
        await cdp.waitFor(
          `Boolean(document.querySelector('#app-shell')) && document.documentElement.dataset.realtimeConnected === '1'`,
          15_000
        );
        await cdp.evalJs(`(() => {
          if (document.querySelector('#message-input')) return;
          const target = document.querySelector('#pinned-primary-bot') || document.querySelector('#session-list .session-item');
          target && target.click();
        })()`);
        await cdp.waitFor(`Boolean(document.querySelector('#message-input'))`, 8000);

        mockLlm.setHandler(async () => ({ text: "DESKTOP_RELAY_CHAT_OK" }));
        await cdp.typeText("#message-input", "桌面端云端中继对话测试", { clear: true });
        await cdp.click("#send-btn");
        await cdp.waitFor(
          `Array.from(document.querySelectorAll('.bot-bubble')).some(el => (el.textContent || '').includes('DESKTOP_RELAY_CHAT_OK'))`,
          12_000
        );
        mockLlm.setHandler(undefined);

        await cdp.waitFor(`document.querySelector('#bot-computer-card')?.dataset?.computerOnline === 'true'`, 12_000);
        await cdp.evalJs(`(() => {
          window.__e2eNovncConnected = false;
          window.__e2eNovncResult = null;
          window.addEventListener('message', (ev) => {
            if (ev?.data?.type === 'e2e_novnc_connected') {
              window.__e2eNovncConnected = true;
              window.__e2eNovncResult = ev.data;
            }
          });
        })()`);
        await cdp.click("#bot-computer-card");
        await cdp.waitFor(`!document.querySelector('#bot-screen-overlay')?.hidden`, 6000);
        await cdp.waitFor(`window.__e2eNovncConnected === true`, 12_000);

        const novncResult = await cdp.evalJs<any>(`window.__e2eNovncResult`);
        assert.deepEqual(deniedWithoutToken, [], "Strict subpath proxy must receive tokens for every noVNC asset");
        assert.ok(hits.vncHtml >= 1 && hits.css >= 1 && hits.uiJs >= 1 && hits.rfbJs >= 1 && hits.svg >= 2 && hits.wsUpgrades >= 1);
        assert.equal(novncResult?.rfbOk, true, "Nested ES module import ../core/rfb.js must resolve on Desktop Cloud-Relay");
        assert.equal(novncResult?.dlgDisplay, "none", "base.css must apply inside Desktop Cloud-Relay iframe");
        assert.equal(upstreamUrls.some((u) => u.includes("token=")), false, "Relay token must not leak upstream");

        await cdp.click("#exit-fullscreen-btn");
        await cdp.waitFor(`document.querySelector('#bot-screen-overlay')?.hidden`, 4000);

        setEvidence("desktopCloudRelayNovnc", {
          chatOk: true,
          hits,
          dlgDisplay: novncResult?.dlgDisplay,
        });
      } finally {
        // Restore local account on shared desktop instance cleanly
        await cdp
          .evalJs(
            `(async () => {
              const localOnly = { activeAccountId: 'local', accounts: [{ id: 'local', type: 'local', name: '本地账号', baseUrl: ${JSON.stringify(inst.baseUrl)} }] };
              localStorage.setItem('twinklebot.accounts.v2', JSON.stringify(localOnly));
              if (window.twinklebotDesktop?.saveAccounts) {
                await window.twinklebotDesktop.saveAccounts(localOnly);
              }
            })()`
          )
          .catch(() => {});
        for (const s of wsUpgradeSockets) {
          try {
            s.destroy();
          } catch {}
        }
        try {
          (edgeProxySrv as any).closeAllConnections?.();
          (relayAppSrv as any).closeAllConnections?.();
          (mockNovncSrv as any).closeAllConnections?.();
        } catch {}
        const closeSrv = (srv: http.Server) =>
          new Promise<void>((done) => {
            const tm = setTimeout(done, 1000);
            srv.close(() => {
              clearTimeout(tm);
              done();
            });
          });
        await Promise.all([
          closeSrv(edgeProxySrv),
          closeSrv(relayAppSrv),
          closeSrv(mockNovncSrv),
          Promise.race([mockLlm.close(), new Promise<void>((r) => setTimeout(r, 1000))]),
        ]);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    { getChrome: () => activeCdp }
  );

  // ---------- P3-DESK-08 ----------
  await collector.runCase(
    t,
    {
      id: "P3-DESK-08",
      priority: "P3",
      featureTier: "F3",
      difficulty: "D2",
      title: "桌面端已安装程序实机 Track A/B 核心流程：#composer-vault-btn 暂存/零明文发送/胶囊跳暂存区转正与 #prompt-store-skills-section / promptOtaStatus 校验(隔离实例/零费用)",
      module: "Real Desktop Track A/B Core Flows",
    },
    async ({ setEvidence }) => {
      if (!realDesktopEnabled || !discovery) {
        throw new EnvSkipSignal("Opt-in Layer 1 real desktop suite: run `npm run test:e2e:real-desktop`");
      }

      const inst = await ensureSharedDesktopInstance();
      activeCdp = inst.cdpSession;
      const cdp = inst.cdpSession!;

      // 1. Verify the real packaged Electron app backend advertises Track A/B capabilities & promptOtaStatus
      const realDiag: any = await (await fetch(`${inst.baseUrl}/api/system/diagnostics`)).json();
      assert.ok(Array.isArray(realDiag.apiCapabilities));
      assert.ok(realDiag.apiCapabilities.includes("prompt-ota-v1"), "Packaged app must advertise prompt-ota-v1");
      assert.ok(realDiag.apiCapabilities.includes("vault-inline-v1"), "Packaged app must advertise vault-inline-v1");
      assert.ok(realDiag.promptOtaStatus && typeof realDiag.promptOtaStatus.activePromptBuild === "string");

      // 2. Spin up isolated loopback mock backend ($0 API cost, zero real userData mutation)
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-desk-trackab-e2e-"));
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
            apiKey: "sk-e2e-real-desk-mock",
            baseUrl: mockLlm.openaiBaseUrl,
            models: ["e2e-fast", "e2e-medium", "e2e-advanced"],
            enabled: true,
          },
        ],
      });
      const config: Record<string, any> = {
        deployEnv: "local",
        initialRole: "master",
        sandboxMode: "full",
        host: "127.0.0.1",
        port: 0,
        defaultModel: "e2e-medium",
        fastModel: "e2e-fast",
        deepModel: "e2e-advanced",
        thinkingSummaryModel: "e2e-fast",
        models: ["e2e-fast", "e2e-medium", "e2e-advanced"],
        maxSteps: 12,
        settleMs: 0,
        writeRoots: [tmpDir],
        dataDir: tmpDir,
      };
      const executor = { health: async () => ({ ok: true }), call: async () => ({ ok: true }) };
      const model = createModel({ apiKey: "", getProviders: () => store.readSettings()?.providers || [] });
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
      const mockPort = (appSrv.address() as net.AddressInfo).port;

      try {
        const acctState = {
          activeAccountId: "desktop-track-ab-mock",
          accounts: [
            { id: "local", type: "local", name: "本地账号", baseUrl: inst.baseUrl },
            { id: "desktop-track-ab-mock", type: "cloud", name: "Desktop Track A/B Mock", baseUrl: `http://127.0.0.1:${mockPort}`, authToken: "" },
          ],
        };
        await cdp.evalJs(`(async () => {
          const st = ${JSON.stringify(acctState)};
          localStorage.setItem('twinklebot.accounts.v2', JSON.stringify(st));
          if (window.twinklebotDesktop?.saveAccounts) {
            await window.twinklebotDesktop.saveAccounts(st);
          }
        })()`);
        await cdp.reload(true);
        await cdp.waitFor(
          `Boolean(document.querySelector('#app-shell')) && document.documentElement.dataset.realtimeConnected === '1'`,
          15_000
        );
        await cdp.evalJs(`(() => {
          if (document.querySelector('#message-input')) return;
          const target = document.querySelector('#pinned-primary-bot') || document.querySelector('#session-list .session-item');
          target && target.click();
        })()`);
        await cdp.waitFor(`Boolean(document.querySelector('#composer-vault-btn'))`, 8000);

        // Spy on window.fetch for zero-plaintext POST /api/sessions/*/messages assertion
        await cdp.evalJs(`(() => {
          if (!window.__e2eDeskFetchPatched) {
            window.__e2eDeskFetchPatched = true;
            window.__e2eDeskMsgReqs = [];
            const origFetch = window.fetch.bind(window);
            window.fetch = async (input, init) => {
              try {
                const url = typeof input === 'string' ? input : (input && input.url) || '';
                const method = (init && init.method) || (input && input.method) || 'GET';
                if (url.includes('/api/sessions/') && url.includes('/messages') && String(method).toUpperCase() === 'POST') {
                  window.__e2eDeskMsgReqs.push(typeof init?.body === 'string' ? init.body : '');
                }
              } catch {}
              return origFetch(input, init);
            };
          } else {
            window.__e2eDeskMsgReqs = [];
          }
        })()`);

        // Track B: #composer-vault-btn -> stage secret -> zero plaintext send -> .vault-capsule-pill -> Settings Staging promote
        await cdp.click("#composer-vault-btn");
        await cdp.waitFor(`!document.querySelector('#composer-vault-popover')?.hidden`, 4000);
        const deskSecret = "sk-real-desk-vault-777";
        await cdp.fill("#composer-vault-secret-input", deskSecret);
        await cdp.click("#composer-vault-more-btn");
        await cdp.fill("#composer-vault-title-input", "Real Desktop Key");
        await cdp.fill("#composer-vault-env-input", "REAL_DESK_KEY");
        await cdp.click("#composer-vault-submit-btn");
        await cdp.waitFor(
          `document.querySelector('#composer-vault-popover')?.hidden && /\\{\\{vault:sec_[a-f0-9]+\\}\\}/.test(document.querySelector('#message-input')?.value || '')`,
          6000
        );

        const composerVal = await cdp.evalJs<string>(`document.querySelector('#message-input')?.value || ''`);
        const match = composerVal.match(/\{\{vault:(sec_[a-f0-9]+)\}\}/);
        assert.ok(match, `Expected {{vault:sec_...}} in desktop composer, got ${composerVal}`);
        const vaultId = match![1];

        mockLlm.setHandler(async ({ body }) => {
          if (!Array.isArray(body?.tools) || body.tools.length === 0) return { text: "思考中" };
          return { text: `REAL_DESKTOP_VAULT_OK {{vault:${vaultId}}}` };
        });
        await cdp.click("#send-btn");
        await cdp.waitFor(`Boolean(document.querySelector('.vault-capsule-pill[data-vault-id="${vaultId}"]'))`, 12_000);
        mockLlm.setHandler(undefined);

        const sentBodies = await cdp.evalJs<string[]>(`window.__e2eDeskMsgReqs || []`);
        assert.ok(sentBodies.some((b) => b.includes(`{{vault:${vaultId}}}`)));
        assert.equal(sentBodies.some((b) => b.includes(deskSecret)), false, "Real Desktop must never send plaintext");
        assert.equal(
          await cdp.evalJs<boolean>(`(document.body?.innerText || '').includes(${JSON.stringify(deskSecret)})`),
          false
        );

        await cdp.click(`.vault-capsule-pill[data-vault-id="${vaultId}"]`);
        await cdp.waitFor(
          `!document.querySelector('#settings-modal-backdrop')?.hidden && Boolean(document.querySelector('.vault-tab[data-vault-tab="staging"].is-active'))`,
          5000
        );
        await cdp.click(`button[data-vault-promote="${vaultId}"]`);
        await cdp.waitFor(`!document.querySelector('button[data-vault-promote="${vaultId}"]')`, 6000);
        assert.equal(store.readVault().find((v: any) => v.id === vaultId)?.status, "active");
        await cdp.click("#close-settings-modal-btn");
        await cdp.waitFor(`document.querySelector('#settings-modal-backdrop')?.hidden`, 4000);

        // Track A: #connect-apps-btn -> #prompt-store-skills-section install & uninstall
        await cdp.click("#connect-apps-btn");
        await cdp.waitFor(`Boolean(document.querySelector('#prompt-store-skills-section'))`, 6000);
        await cdp.click(
          `#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-pill-btn.is-primary`
        );
        await cdp.waitFor(
          `Boolean(document.querySelector('#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-added-status'))`,
          5000
        );
        assert.ok((store.readSettings().installedPromptSkills || []).includes("daily-briefing"));
        await cdp.click(
          `#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-pill-btn.is-danger-text`
        );
        await cdp.waitFor(
          `Boolean(document.querySelector('#prompt-store-skills-section .skill-remove-confirm button.is-danger'))`,
          4000
        );
        await cdp.click("#prompt-store-skills-section .skill-remove-confirm button.is-danger");
        await cdp.waitFor(
          `Boolean(document.querySelector('#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-pill-btn.is-primary'))`,
          5000
        );
        await cdp.click("#close-apps-modal-btn");

        setEvidence("realDesktopTrackAB", {
          capabilities: realDiag.apiCapabilities,
          promptBuild: realDiag.promptOtaStatus.activePromptBuild,
          vaultId,
          promotedToActive: true,
          promptStoreVerified: true,
        });
      } finally {
        await cdp
          .evalJs(
            `(async () => {
              const localOnly = { activeAccountId: 'local', accounts: [{ id: 'local', type: 'local', name: '本地账号', baseUrl: ${JSON.stringify(inst.baseUrl)} }] };
              localStorage.setItem('twinklebot.accounts.v2', JSON.stringify(localOnly));
              if (window.twinklebotDesktop?.saveAccounts) {
                await window.twinklebotDesktop.saveAccounts(localOnly);
              }
            })()`
          )
          .catch(() => {});
        try { runner.stop(); } catch {}
        try { (appSrv as any).closeAllConnections?.(); } catch {}
        await Promise.all([
          new Promise<void>((done) => {
            const tm = setTimeout(done, 1000);
            appSrv.close(() => { clearTimeout(tm); done(); });
          }),
          Promise.race([mockLlm.close(), new Promise<void>((r) => setTimeout(r, 1000))]),
        ]);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    },
    { getChrome: () => activeCdp }
  );
});
