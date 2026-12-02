import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { launchHeadlessChrome, type HeadlessChromeSession } from "../helpers/cdp-browser-harness.js";
import { createSuiteCollector, EnvSkipSignal, PROJECT_ROOT } from "../helpers/e2e-report-collector.js";
import { createE2EWorkspace } from "../helpers/e2e-workspace-harness.js";

async function startMobileDistServer() {
  const distWebDir = path.join(PROJECT_ROOT, "dist-web");
  if (!fs.existsSync(path.join(distWebDir, "index.html"))) {
    throw new EnvSkipSignal("dist-web/ not built (run npm run mobile:build:web first)");
  }
  const MIME: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
  };
  const srv = http.createServer((req, res) => {
    const p = (req.url || "/").split("?")[0];
    const rel = p === "/" ? "index.html" : p.replace(/^\/+/, "");
    const fp = path.join(distWebDir, rel);
    if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      res.writeHead(200, { "Content-Type": MIME[path.extname(fp)] || "application/octet-stream" });
      res.end(fs.readFileSync(fp));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as net.AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((done) => {
        try { (srv as any).closeAllConnections?.(); } catch {}
        const tm = setTimeout(done, 1000);
        srv.close(() => { clearTimeout(tm); done(); });
      }),
  };
}

function buildMobileCapInitScript(wsBaseUrl: string, wsPort: number, extra: { otaNewBuild?: string } = {}) {
  const accountsJson = JSON.stringify({
    activeAccountId: "cloud-e2e-mob",
    accounts: [{ id: "cloud-e2e-mob", type: "cloud", name: "E2E Node", baseUrl: wsBaseUrl, authToken: "" }],
  });
  const otaManifest = extra.otaNewBuild
    ? JSON.stringify({
        schemaVersion: 1,
        generatedAt: new Date().toISOString(),
        releaseTag: "ota-e2e-test",
        webBuild: extra.otaNewBuild,
        releaseNotes: "移动端热更新体验优化",
        shells: {
          android: {
            latestVersion: "1.0.1",
            latestBuildCode: 2,
            minVersionForOta: "1.0.0",
            minBuildCodeForOta: 1,
          },
          ios: {
            latestVersion: "1.0.1",
            latestBuildCode: 2,
            minVersionForOta: "1.0.0",
            minBuildCodeForOta: 1,
          },
        },
        backend: {
          latestVersion: "1.0.1",
          minCompatibleVersion: "1.0.0",
          apiCapabilities: ["core-v1", "vault-patch-v1", "gemini-vertex-gate-v1", "ota-v1", "multi-display-v1", "vault-secret-v1", "memory-suggest-v1"],
        },
        bundles: {
          mobile: {
            target: "mobile",
            webBuild: extra.otaNewBuild,
            bundleUrl: "https://github.com/caixy-plus/twinklebot-releases/releases/download/ota-test/twinklebot-web-mobile.tar.gz",
            sha256: "a".repeat(64),
            sizeBytes: 102400,
          },
        },
      })
    : "null";

  return `
    window.__e2eCapCalls = {
      orientation: [],
      minimizeCount: 0,
      backListeners: [],
      otaProgressListeners: [],
      otaApplyCalls: [],
      otaRollbackCalls: 0,
    };
    window.Capacitor = {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        Preferences: {
          _store: { "twinklebot.accounts.v2": ${JSON.stringify(accountsJson)} },
          async get({ key }) { return { value: this._store[key] ?? null }; },
          async set({ key, value }) { this._store[key] = value; },
          async remove({ key }) { delete this._store[key]; },
        },
        App: {
          async addListener(ev, fn) {
            if (ev === 'backButton') window.__e2eCapCalls.backListeners.push(fn);
            return { remove: () => {} };
          },
          async minimizeApp() { window.__e2eCapCalls.minimizeCount += 1; },
          async exitApp() { window.__e2eCapCalls.minimizeCount += 1; },
        },
        LanDiscovery: {
          async getNetworkInfo() { return { ip: '192.168.1.50', subnetPrefix: '192.168.1', isWifi: true }; },
          async discover() {
            return {
              devices: [{
                instanceId: 'inst-e2e-lan',
                hostname: 'E2E-MacBook',
                platform: 'darwin',
                port: ${wsPort},
                host: '127.0.0.1',
                baseUrl: ${JSON.stringify(wsBaseUrl)},
                appVersion: '1.0.1',
                lanAccessEnabled: true,
              }]
            };
          },
          async setScreenOrientation({ mode }) { window.__e2eCapCalls.orientation.push(mode); return { ok: true }; },
        },
        WebUpdater: {
          async getState() {
            return {
              usingBuiltIn: ${extra.otaNewBuild ? "false" : "true"},
              nativeVersion: '1.0.1',
              nativeBuildCode: 2,
              activeWebBuild: ${extra.otaNewBuild ? "'20260101.000000-old0000000'" : "'built-in'"},
              builtInNativeKey: '1.0.1(2)',
            };
          },
          async confirmReady() { return { ok: true }; },
          async fetchManifest() {
            const m = ${otaManifest};
            if (!m) return { ok: false, status: 404, error: 'NO_PUBLISHED_RELEASE' };
            return { ok: true, status: 200, jsonText: JSON.stringify(m) };
          },
          async downloadAndApply(args) {
            window.__e2eCapCalls.otaApplyCalls.push(args);
            for (const fn of window.__e2eCapCalls.otaProgressListeners) {
              fn({ stage: 'downloading', percent: 50 });
              fn({ stage: 'done', percent: 100 });
            }
            return { ok: true, activeBuild: args?.webBuild || 'applied' };
          },
          async rollbackToBuiltIn() {
            window.__e2eCapCalls.otaRollbackCalls += 1;
            return { ok: true };
          },
          async addListener(ev, fn) {
            if (ev === 'otaProgress') window.__e2eCapCalls.otaProgressListeners.push(fn);
            return { remove: () => {} };
          },
        }
      }
    };
    try {
      if (window === window.top) localStorage.setItem('twinklebot.accounts.v2', ${JSON.stringify(accountsJson)});
    } catch {}
  `;
}

test("P1 Suite 7: Mobile UX Regressions (PI-008 Overflow / Tap Actions / Composer), Deep Sheets, Drag Gestures & Mobile OTA", async (t) => {
  const collector = createSuiteCollector("p1-mobile-ux-and-gestures");
  let chrome: HeadlessChromeSession | null = await launchHeadlessChrome();
  t.after(async () => {
    if (chrome) await chrome.close();
  });

  const ws = await createE2EWorkspace({ smartRouter: false });
  t.after(() => ws.close());
  const mobSrv = await startMobileDistServer();
  t.after(() => mobSrv.close());

  // ---------- P1-MOB-04 ----------
  await collector.runCase(
    t,
    {
      id: "P1-MOB-04",
      priority: "P1",
      featureTier: "F2",
      difficulty: "D2",
      title: "移动端零横向溢出护栏(375/390px 长命令卡片/表格/代码)、点击消息气泡弹出操作栏、Composer Enter 换行与更多菜单",
      module: "Mobile Layout, Tap Actions & Composer",
    },
    async ({ setEvidence }) => {
      ws.store.ensureAdminBot();
      const mobBot = ws.store.createSession({ title: "MobLayoutBot" });
      // Seed long table, long code block, and max_steps card to stress mobile horizontal overflow!
      ws.store.appendEvent(mobBot.id, { type: "user", text: "测试移动端宽内容与点击操作栏" });
      ws.store.appendEvent(mobBot.id, {
        type: "answer",
        text: [
          "```bash",
          "curl -fsSL https://example.com/very/long/unbreakable/path/segment/alpha/beta/gamma/delta/epsilon?token=1234567890abcdef1234567890",
          "```",
          "",
          "| ColumnOne | ColumnTwo | ColumnThree | ColumnFour | ColumnFive |",
          "| :--- | :--- | :--- | :--- | :--- |",
          "| VeryLongCellValueWithoutSpaces_1234567890 | AlphaBetaGamma | DeltaEpsilon | ZetaEtaTheta | IotaKappa |",
          "",
          "[图片附件: 登录二维码.png](/api/screens/qr-test/qr.png)",
          "[图片附件: 登录二维码.png](/api/screens/qr-test/qr.png)",
        ].join("\n"),
      });
      ws.store.appendEvent(mobBot.id, {
        type: "approval_request",
        callId: "mob-overflow-approval-1",
        name: "host_run_shell",
        reason: "执行超长命令参数测试手机端卡片绝不横向溢出",
        args: {
          command:
            "curl -X POST https://api.example.com/v1/deploy/very_long_unbreakable_segment_1234567890_abcdefghijklmnopqrstuvwxyz --header 'X-Custom-Header: value_without_spaces_12345678901234567890'",
        },
      });
      ws.store.appendEvent(mobBot.id, {
        type: "route_notice",
        level: "max_steps",
        maxSteps: 12,
        toolCount: 12,
        text: "已达到单轮最大步数上限（12 步），当前任务已暂停。点击继续执行接续完成。",
      });

      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());
      await tab.setViewport({ width: 375, height: 667, deviceScaleFactor: 2, mobile: true, touch: true });
      await tab.addInitScript(buildMobileCapInitScript(ws.baseUrl, ws.port));
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'list'`, 10_000);

      // Wait for sessions to hydrate into list, then enter MobLayoutBot chat view
      await tab.waitFor(
        `Array.from(document.querySelectorAll('#session-list .session-item')).some(x => x.textContent?.includes('MobLayoutBot'))`,
        8000
      );
      await tab.evalJs(`(() => {
        const el = Array.from(document.querySelectorAll('#session-list .session-item')).find(x => x.textContent?.includes('MobLayoutBot'));
        el && el.click();
      })()`);
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 6000);
      await tab.waitFor(`Boolean(document.querySelector('.msg-group.is-bot .bot-bubble'))`, 6000);

      // 1. Assert ZERO horizontal page & stream overflow at 375×667 (PI-008 confirm-card + wide code/table)!
      const ov375 = await tab.evalJs<{
        docScrollW: number;
        winW: number;
        streamScrollW: number;
        streamClientW: number;
        qrImgCount: number;
        qrObjectFit: string;
      }>(`(() => {
        const stream = document.querySelector('#event-stream');
        const imgs = Array.from(document.querySelectorAll('.msg-media-grid img'));
        const fit = imgs[0] ? getComputedStyle(imgs[0]).objectFit : '';
        return {
          docScrollW: document.documentElement.scrollWidth,
          winW: window.innerWidth,
          streamScrollW: stream ? stream.scrollWidth : 0,
          streamClientW: stream ? stream.clientWidth : 0,
          qrImgCount: imgs.length,
          qrObjectFit: fit,
        };
      })()`);
      setEvidence("overflow375", ov375);
      assert.ok(
        ov375.docScrollW <= ov375.winW + 1,
        `Mobile 375px document must not overflow horizontally: scrollWidth=${ov375.docScrollW} > innerWidth=${ov375.winW}`
      );
      assert.ok(
        ov375.streamScrollW <= ov375.streamClientW + 1,
        `Mobile #event-stream with .confirm-card must not overflow horizontally: ${ov375.streamScrollW} > ${ov375.streamClientW}`
      );
      // Issue #3: Duplicate identical QR image markdown is deduplicated to 1 and uses object-fit: contain
      assert.equal(ov375.qrImgCount, 1, "Duplicate image markdown URL must be deduplicated");
      assert.equal(ov375.qrObjectFit, "contain", "Chat image attachment must use object-fit: contain (never cover-crop QR codes)");

      // Issue #9 / PI-015: Scrolling/dragging message list while composer input is focused blurs it to dismiss soft keyboard
      const blurredOnDrag = await tab.evalJs<boolean>(`(() => {
        const input = document.getElementById('message-input');
        const stream = document.getElementById('event-stream');
        if (!input || !stream) return false;
        input.focus();
        const wasFocused = document.activeElement === input;
        stream.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        stream.dispatchEvent(new Event('scroll', { bubbles: false }));
        window.dispatchEvent(new Event('pointerup'));
        return wasFocused && document.activeElement !== input;
      })()`);
      assert.equal(blurredOnDrag, true, "User scrolling #event-stream on mobile must blur #message-input to dismiss keyboard");

      // 2. Tap user message bubble -> verify .msg-group.is-actions-open .msg-hover-actions is ACTUALLY visible (regression guard for CSS !important bug!)
      await tab.click(".msg-group.is-user .user-bubble");
      await tab.waitFor(`Boolean(document.querySelector('.msg-group.is-user.is-actions-open'))`, 4000);
      const actionStyle = await tab.evalJs<{ display: string; opacity: string }>(`(() => {
        const el = document.querySelector('.msg-group.is-user.is-actions-open .msg-hover-actions');
        if (!el) return { display: 'missing', opacity: '0' };
        const cs = getComputedStyle(el);
        return { display: cs.display, opacity: cs.opacity };
      })()`);
      assert.notEqual(actionStyle.display, "none", "Mobile tap-to-reveal .msg-hover-actions must NOT be hidden by display:none !important");
      assert.equal(actionStyle.opacity, "1");

      // 3. Verify mobile composer enterKeyHint="enter" & pressing Enter inserts newline instead of sending (#send-btn sends)
      const hint = await tab.evalJs<string>(`document.querySelector('#message-input')?.getAttribute('enterkeyhint') || ''`);
      assert.equal(hint, "enter");
      await tab.typeText("#message-input", "第一行", { clear: true });
      await tab.pressKey("Enter");
      await tab.typeText("#message-input", "第二行");
      const valAfterEnter = await tab.evalJs<string>(`document.querySelector('#message-input')?.value || ''`);
      assert.ok(valAfterEnter.includes("第一行") && valAfterEnter.includes("第二行"), "Mobile Enter must NOT auto-submit");

      // Issue #21 + Issue #22: Sending preserves #message-input focus (even against spurious relatedTarget=null blur) & injects invisible mobile clientSource to LLM
      const capturedBodies: string[] = [];
      let resolveDelayedReply: any = null;
      ws.mockLlm.setHandler(async ({ body }) => {
        capturedBodies.push(JSON.stringify(body || {}));
        await new Promise<void>((resolve) => {
          resolveDelayedReply = resolve;
          setTimeout(resolve, 600);
        });
        return { text: "移动端点击发送成功" };
      });
      await tab.click("#send-btn");
      // Simulate transient WebView spurious blur with relatedTarget=null right after send tap
      await tab.evalJs(`(() => {
        const input = document.getElementById('message-input');
        if (input) input.dispatchEvent(new FocusEvent('blur', { bubbles: true, relatedTarget: null }));
      })()`);
      await tab.waitFor(`document.activeElement?.id === 'message-input'`, 2000);
      resolveDelayedReply?.();
      await tab.waitFor(
        `Array.from(document.querySelectorAll('.bot-bubble')).some(el => el.textContent?.includes('移动端点击发送成功'))`,
        8000
      );
      ws.mockLlm.setHandler(undefined);
      const focusedAfterTurn = await tab.evalJs<boolean>(`document.activeElement?.id === 'message-input'`);
      assert.equal(focusedAfterTurn, true, "Mobile #message-input must stay focused during & after send turn (#21)");
      assert.ok(
        capturedBodies.some((b) => /\[消息来源：TwinkleBot 手机端/.test(b)),
        "Mock LLM must receive invisible [消息来源：TwinkleBot 手机端...] header (#22)"
      );

      // PI-004 / Issue #22: Mobile clientSource metadata is preserved on .msg-group without rendering visible badges
      const mobSourceMeta = await tab.evalJs<{ visibleSourceTag: boolean; visibleChannelTag: boolean; attr: string }>(`(() => ({
        visibleSourceTag: Boolean(document.querySelector('.msg-source-tag')),
        visibleChannelTag: Boolean(document.querySelector('.msg-channel-source-tag')),
        attr: document.querySelector('.msg-group.is-user[data-client-source="mobile"]')?.getAttribute('data-client-source') || '',
      }))()`);
      assert.equal(mobSourceMeta.visibleSourceTag, false, "User-facing .msg-source-tag must stay hidden");
      assert.equal(mobSourceMeta.visibleChannelTag, false, "User-facing .msg-channel-source-tag must stay hidden");
      assert.equal(mobSourceMeta.attr, "mobile", "Mobile-sent message must keep data-client-source metadata");

      // Issue #10: When idle (no #live-working-bubble), --mobile-live-bubble-reserve must be 0px
      const idleLiveReserve = await tab.evalJs<string>(
        `getComputedStyle(document.querySelector('.chat-stage')).getPropertyValue('--mobile-live-bubble-reserve').trim()`
      );
      assert.equal(idleLiveReserve, "0px", "Idle mobile chat must not reserve dead 44px for hidden thinking bubble (#10)");

      // Issue #12 / PI-005: Bot Computer Overlay mounts bottom-right remote keyboard button
      const hasScreenKbBtn = await tab.evalJs<boolean>(
        `Boolean(document.querySelector('#screen-keyboard-btn'))`
      );
      assert.equal(hasScreenKbBtn, true, "BotComputerOverlay must expose #screen-keyboard-btn (#12 / PI-005)");

      // 4. Open #mobile-inspector-btn ("...") -> #mobile-more-popover shows inspector / clear / delete
      await tab.click("#mobile-inspector-btn");
      await tab.waitFor(`!document.querySelector('#mobile-more-popover')?.hidden`, 4000);
      const moreActions = await tab.evalJs<string[]>(
        `Array.from(document.querySelectorAll('#mobile-more-popover [data-mobile-more-action]')).map(b => b.getAttribute('data-mobile-more-action'))`
      );
      assert.ok(moreActions.includes("inspector") && moreActions.includes("clear") && moreActions.includes("delete"));

      // 5. OPPO O+互联 style Bot Computer portrait overlay: vertical centering, keyboard takeover prompt & auto-zoom
      await tab.click('#mobile-more-popover [data-mobile-more-action="inspector"]');
      await tab.waitFor(`!document.querySelector('#mobile-inspector-sheet')?.hidden`, 5000);
      await tab.click("#mobile-bot-computer-open-btn");
      await tab.waitFor(`!document.querySelector('#bot-screen-overlay')?.hidden`, 6000);
      await tab.waitFor(`Boolean(document.querySelector('#screen-connecting-mask')?.hidden)`, 4000);

      // 5a. Portrait stage frame is vertically centered inside .screen-stage-outer
      const centerMetrics = await tab.evalJs<{ diffPx: number; outerH: number; frameH: number }>(`(() => {
        const outer = document.querySelector('#bot-screen-overlay .screen-stage-outer').getBoundingClientRect();
        const frame = document.querySelector('#bot-screen-overlay .screen-stage-frame').getBoundingClientRect();
        return {
          diffPx: Math.abs((frame.top - outer.top) - (outer.bottom - frame.bottom)),
          outerH: outer.height,
          frameH: frame.height,
        };
      })()`);
      assert.ok(
        centerMetrics.outerH > centerMetrics.frameH && centerMetrics.diffPx <= 12,
        `Portrait desktop screen must be vertically centered (metrics=${JSON.stringify(centerMetrics)})`
      );

      // 5b. Tapping keyboard in View-Only mode shows takeover confirmation instead of silently taking over
      await tab.click("#screen-keyboard-btn");
      await tab.waitFor(`Boolean(document.querySelector('#screen-takeover-confirm'))`, 4000);
      const beforeConfirm = await tab.evalJs<{ takeover: string; barOpen: boolean }>(`({
        takeover: document.querySelector('#bot-screen-overlay')?.getAttribute('data-takeover') || '',
        barOpen: Boolean(document.querySelector('#screen-remote-input-bar')),
      })`);
      assert.equal(beforeConfirm.takeover, "false", "Keyboard press in view-only mode must ask before taking over");
      assert.equal(beforeConfirm.barOpen, false, "Remote input bar must wait for takeover confirmation");

      await tab.click("#screen-takeover-confirm-cancel");
      await tab.waitFor(`!document.querySelector('#screen-takeover-confirm')`, 4000);
      assert.equal(
        await tab.evalJs<string>(`document.querySelector('#bot-screen-overlay')?.getAttribute('data-takeover') || ''`),
        "false"
      );

      // 5c. Confirming opens keyboard, engages takeover, and auto-zooms viewport for mobile readability
      await tab.click("#screen-keyboard-btn");
      await tab.waitFor(`Boolean(document.querySelector('#screen-takeover-confirm'))`, 4000);
      await tab.click("#screen-takeover-confirm-ok");
      await tab.waitFor(
        `document.querySelector('#bot-screen-overlay')?.getAttribute('data-takeover') === 'true' && Boolean(document.querySelector('#screen-remote-input-bar'))`,
        5000
      );
      const zoomedScale = await tab.evalJs<number>(
        `Number(document.querySelector('#bot-screen-overlay .screen-stage-frame')?.getAttribute('data-zoom') || 1)`
      );
      assert.ok(zoomedScale >= 1.8, `Expected portrait keyboard auto-zoom >= 1.8, got ${zoomedScale}`);

      // 5d. Collapsing keyboard automatically restores auto-zoom back to 1x, and zoom button cycles presets
      await tab.click("#screen-remote-close-btn");
      await tab.waitFor(`!document.querySelector('#screen-remote-input-bar')`, 4000);
      assert.equal(
        await tab.evalJs<string>(`document.querySelector('#bot-screen-overlay .screen-stage-frame')?.getAttribute('data-zoom') || ''`),
        "1"
      );

      await tab.click("#screen-zoom-btn");
      assert.equal(
        await tab.evalJs<string>(`document.querySelector('#bot-screen-overlay .screen-stage-frame')?.getAttribute('data-zoom') || ''`),
        "1.8"
      );
      await tab.click("#screen-zoom-btn");
      assert.equal(
        await tab.evalJs<string>(`document.querySelector('#bot-screen-overlay .screen-stage-frame')?.getAttribute('data-zoom') || ''`),
        "2.4"
      );
      await tab.click("#screen-zoom-btn");
      assert.equal(
        await tab.evalJs<string>(`document.querySelector('#bot-screen-overlay .screen-stage-frame')?.getAttribute('data-zoom') || ''`),
        "1"
      );

      await tab.click("#exit-fullscreen-btn");
      await tab.waitFor(`document.querySelector('#bot-screen-overlay')?.hidden`, 4000);
    },
    { getChrome: () => chrome }
  );

  // ---------- P1-MOB-05 ----------
  await collector.runCase(
    t,
    {
      id: "P1-MOB-05",
      priority: "P1",
      featureTier: "F2",
      difficulty: "D2",
      title: "移动端全抽屉深入交互：检查器活动/资料库 Tab、人设弹窗编辑保存、编辑 Bot 13×11、设置 6 项独立子页返回闭环与拖拽手势",
      module: "Mobile Deep Sheets & Drag Gestures",
    },
    async () => {
      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());
      await tab.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, mobile: true, touch: true });
      await tab.addInitScript(buildMobileCapInitScript(ws.baseUrl, ws.port));
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'list'`, 10_000);

      // 1. Mobile Settings Sheet -> verify redesigned About hero entry (#15: main Bot avatar + guide + version)
      await tab.click("#mobile-settings-btn");
      await tab.waitFor(`!document.querySelector('#mobile-settings-sheet')?.hidden`, 5000);
      const aboutCheck = await tab.evalJs<{ hasAvatar: boolean; hasVerPill: boolean; hasGuide: boolean }>(`({
        hasAvatar: Boolean(document.querySelector('#mobile-settings-about-row #mobile-about-bot-avatar svg, #mobile-settings-about-row #mobile-about-bot-avatar img')),
        hasVerPill: Boolean(document.querySelector('#mobile-settings-about-row .mobile-about-ver-pill')?.textContent?.includes('v')),
        hasGuide: Boolean(document.querySelector('#mobile-settings-about-row .mobile-about-guide')?.textContent?.trim()),
      })`);
      assert.equal(aboutCheck.hasAvatar, true, "Mobile About entry must render main Bot avatar (#15)");
      assert.equal(aboutCheck.hasVerPill, true, "Mobile About entry must render version pill (#15)");
      assert.equal(aboutCheck.hasGuide, true, "Mobile About entry must render guidance text (#15)");

      for (const rowId of [
        "#mobile-settings-more-row",
        "#mobile-settings-vault-row",
        "#mobile-settings-permissions-row",
        "#mobile-settings-models-row",
        "#mobile-settings-usage-row",
        "#mobile-settings-about-row",
      ]) {
        await tab.click(rowId);
        await tab.waitFor(`!document.querySelector('#settings-modal-backdrop')?.hidden`, 4000);
        await tab.click("#close-settings-modal-btn");
        await tab.waitFor(`document.querySelector('#settings-modal-backdrop')?.hidden`, 4000);
        await tab.waitFor(`!document.querySelector('#mobile-settings-sheet')?.hidden`, 4000);
      }

      // Custom mobile <AppSelect> sheet replaces OS native select picker & respects Android Back
      await tab.click('[data-app-select-for="mobile-settings-language-select"]');
      await tab.waitFor(`Boolean(document.querySelector('#app-select-overlay .app-select-sheet'))`, 4000);
      const langOpts = await tab.evalJs<string[]>(
        `Array.from(document.querySelectorAll('#app-select-overlay .app-select-option')).map(b => b.getAttribute('data-option-value'))`
      );
      assert.deepEqual(langOpts, ["system", "zh-CN", "en"]);
      // Fire Android hardware back button -> closes ONLY the AppSelect sheet, keeping #mobile-settings-sheet open
      await tab.evalJs(`(() => {
        const ls = window.__e2eCapCalls?.backListeners || [];
        for (let i = ls.length - 1; i >= 0; i--) { ls[i](); break; }
      })()`);
      await tab.waitFor(`!document.querySelector('#app-select-overlay')`, 4000);
      assert.equal(
        await tab.evalJs<boolean>(`Boolean(document.querySelector('#mobile-settings-sheet')?.hidden)`),
        false,
        "Hardware back on AppSelect must keep #mobile-settings-sheet open"
      );

      // Select English, verify bridged <select> updates, then restore Chinese
      await tab.click('[data-app-select-for="mobile-settings-language-select"]');
      await tab.waitFor(`Boolean(document.querySelector('#app-select-overlay .app-select-sheet'))`, 4000);
      await tab.click('#app-select-overlay .app-select-option[data-option-value="en"]');
      await tab.waitFor(`!document.querySelector('#app-select-overlay')`, 4000);
      assert.equal(
        await tab.evalJs<string>(`document.querySelector('#mobile-settings-language-select')?.value || ''`),
        "en"
      );
      await tab.click('[data-app-select-for="mobile-settings-language-select"]');
      await tab.waitFor(`Boolean(document.querySelector('#app-select-overlay .app-select-sheet'))`, 4000);
      await tab.click('#app-select-overlay .app-select-option[data-option-value="zh-CN"]');
      await tab.waitFor(`!document.querySelector('#app-select-overlay')`, 4000);
      assert.equal(
        await tab.evalJs<string>(`document.querySelector('#mobile-settings-language-select')?.value || ''`),
        "zh-CN"
      );

      // Close fullscreen mobile settings sheet via back button
      await tab.click("#mobile-settings-close-btn");
      await tab.waitFor(`document.querySelector('#mobile-settings-sheet')?.hidden`, 4000);

      // 2. Enter chat -> open Mobile Inspector Sheet -> toggle Library tab & edit persona & drag-down dismiss & Edit Bot 13x11
      await tab.click("#pinned-primary-bot");
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 6000);
      await tab.click("#header-bot-pill");
      await tab.waitFor(`!document.querySelector('#mobile-inspector-sheet')?.hidden`, 5000);

      await tab.click('#mobile-inspector-sheet [data-mobile-inspector-tab="library"]');
      await tab.waitFor(`Boolean(document.querySelector('#mobile-refresh-library-btn'))`, 4000);
      await tab.click('#mobile-inspector-sheet [data-mobile-inspector-tab="activity"]');
      await tab.click("#mobile-inspector-persona-edit-btn");
      await tab.waitFor(`document.querySelector('#mobile-inspector-persona-dialog')?.open`);
      await tab.fill("#mobile-inspector-persona-input", "移动端定制人设_OK");
      await tab.click("#mobile-inspector-persona-save-btn");
      await tab.waitFor(`document.querySelector('#ui-toast')?.textContent?.includes('已保存')`, 4000);

      // Test drag-down handle gesture (>120px) on #mobile-inspector-sheet
      const handlePt = await tab.evalJs<{ x: number; y: number } | null>(`(() => {
        const h = document.querySelector('#mobile-inspector-sheet .mobile-sheet-handle');
        if (!h) return null;
        const r = h.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      assert.ok(handlePt, "Mobile inspector sheet handle must be present");
      await tab.touchSwipe(handlePt!.x, handlePt!.y, handlePt!.x, handlePt!.y + 220, 8);
      await new Promise((r) => setTimeout(r, 350));
      // Re-open inspector if dragged closed, then open Edit Bot sheet
      const inspHidden = await tab.evalJs<boolean>(`Boolean(document.querySelector('#mobile-inspector-sheet')?.hidden)`);
      if (inspHidden) {
        await tab.click("#header-bot-pill");
        await tab.waitFor(`!document.querySelector('#mobile-inspector-sheet')?.hidden`, 5000);
      }

      await tab.click("#mobile-edit-bot-btn");
      await tab.waitFor(`!document.querySelector('#mobile-bot-editor-sheet')?.hidden`, 5000);
      const gridCounts = await tab.evalJs<{ shapes: number; colors: number }>(`({
        shapes: document.querySelectorAll('#mobile-bot-shapes-grid .mobile-shape-btn').length,
        colors: document.querySelectorAll('#mobile-bot-colors-grid .mobile-color-dot').length,
      })`);
      assert.ok(gridCounts.shapes >= 13 && gridCounts.colors >= 11, `Expected 13x11 mobile avatar grid, got ${JSON.stringify(gridCounts)}`);
      await tab.click("#mobile-bot-shapes-grid .mobile-shape-btn:nth-child(3)");
      await tab.click("#mobile-bot-colors-grid .mobile-color-dot:nth-child(3)");
      await tab.click("#mobile-bot-save-btn");
      await tab.waitFor(`document.querySelector('#mobile-bot-editor-sheet')?.hidden`, 5000);
    },
    { getChrome: () => chrome }
  );

  // ---------- P1-MOB-06 ----------
  await collector.runCase(
    t,
    {
      id: "P1-MOB-06",
      priority: "P1",
      featureTier: "F2",
      difficulty: "D2",
      title: "移动端 OTA 热更新全 UI 链路(WebUpdater 检查/更新徽章 #mobile-update-btn/下载应用进度)",
      module: "Mobile OTA Updater UI",
    },
    async () => {
      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());
      await tab.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, mobile: true, touch: true });
      await tab.addInitScript(
        buildMobileCapInitScript(ws.baseUrl, ws.port, { otaNewBuild: "20991231.235959-mobile9999" })
      );
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'list'`, 10_000);

      // Open Settings -> About/Updates and click #ota-check-btn -> detects new mobile OTA build!
      await tab.click("#mobile-settings-btn");
      await tab.waitFor(`!document.querySelector('#mobile-settings-sheet')?.hidden`, 5000);
      await tab.click("#mobile-settings-about-row");
      await tab.waitFor(`!document.querySelector('#settings-modal-backdrop')?.hidden`, 5000);
      await tab.click("#ota-check-btn");
      await tab.waitFor(`Boolean(document.querySelector('#apply-web-ota-btn'))`, 8000);

      // Click Apply Web OTA -> invokes Capacitor WebUpdater.downloadAndApply!
      await tab.click("#apply-web-ota-btn");
      await tab.waitFor(`window.__e2eCapCalls.otaApplyCalls.length >= 1`, 6000);

      // Manual rollback-to-built-in button has been removed from Settings UI
      assert.equal(
        await tab.evalJs<boolean>(`Boolean(document.querySelector('#rollback-ota-builtin-btn'))`),
        false
      );
    },
    { getChrome: () => chrome }
  );

  await collector.runCase(
    t,
    {
      id: "P1-MOB-07",
      priority: "P1",
      featureTier: "F2",
      difficulty: "D2",
      title: "开启原生通知后仅在后台提醒，点击通知进入对应会话",
      module: "Mobile Native Activity Notifications",
    },
    async () => {
      ws.store.ensureAdminBot();
      const bot = ws.store.createSession({ title: "NotificationBot" });
      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());
      await tab.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, mobile: true, touch: true });
      await tab.addInitScript(buildMobileCapInitScript(ws.baseUrl, ws.port) + `
        const activity = window.__e2eActivityNotifications = {
          alerts: [], permission: 'prompt', click: null, inBackground: false,
        };
        Object.defineProperty(document, 'visibilityState', {
          configurable: true,
          get: () => activity.inBackground ? 'hidden' : 'visible',
        });
        Object.defineProperty(document, 'hidden', {
          configurable: true,
          get: () => activity.inBackground,
        });
        window.Capacitor.Plugins.LocalNotifications = {
          async checkPermissions() { return { display: activity.permission }; },
          async requestPermissions() {
            activity.permission = 'granted';
            return { display: activity.permission };
          },
          async createChannel() {},
          async schedule({ notifications }) {
            activity.alerts.push(...notifications);
            return { notifications: notifications.map(({ id }) => ({ id })) };
          },
          async addListener(event, callback) {
            if (event === 'localNotificationActionPerformed') activity.click = callback;
            return { remove: async () => { activity.click = null; } };
          },
        };
      `);
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(`document.documentElement.dataset.realtimeConnected === '1'`, 10_000);
      await tab.waitFor(`typeof window.__e2eActivityNotifications.click === 'function'`, 5000);

      await tab.click("#pinned-primary-bot");
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 5000);
      assert.notEqual(await tab.evalJs(`document.querySelector('#header-bot-name')?.textContent?.trim()`), "NotificationBot");
      await tab.click("#mobile-back-btn");
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'list'`, 5000);

      await tab.click("#mobile-settings-btn");
      await tab.waitFor(`!document.querySelector('#mobile-settings-sheet')?.hidden`, 5000);
      await tab.click("#mobile-settings-more-row");
      await tab.waitFor(`Boolean(document.querySelector('#native-activity-notifications-toggle')?.getClientRects().length)`, 5000);
      await tab.click("#native-activity-notifications-toggle");
      await tab.waitFor(`window.__e2eActivityNotifications.permission === 'granted'`, 5000);
      await tab.waitFor(`(() => {
        const toggle = document.querySelector('#native-activity-notifications-toggle');
        return toggle?.checked === true || toggle?.getAttribute('aria-checked') === 'true';
      })()`, 5000);

      const foreground = ws.store.appendEvent(bot.id, { type: "answer", text: "foreground sample" });
      ws.runner.broadcastGlobal({ sessionId: bot.id, ...foreground });
      await tab.waitFor(`document.querySelector('#session-list')?.textContent?.includes('foreground sample')`, 5000);
      assert.equal(await tab.evalJs<number>(`window.__e2eActivityNotifications.alerts.length`), 0);

      await tab.evalJs(`window.__e2eActivityNotifications.inBackground = true`);
      const background = ws.store.appendEvent(bot.id, { type: "answer", text: "private background sample" });
      ws.runner.broadcastGlobal({ sessionId: bot.id, ...background });
      ws.runner.broadcastGlobal({ sessionId: bot.id, ...background });
      await tab.waitFor(`window.__e2eActivityNotifications.alerts.length === 1`, 5000);
      assert.equal(
        await tab.evalJs<boolean>(`JSON.stringify(window.__e2eActivityNotifications.alerts).includes('private background sample')`),
        false
      );
      await tab.evalJs(`(() => {
        const activity = window.__e2eActivityNotifications;
        activity.inBackground = false;
        activity.click({ actionId: 'tap', notification: activity.alerts[0] });
      })()`);
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 5000);
      await tab.waitFor(`document.querySelector('#header-bot-name')?.textContent?.trim() === 'NotificationBot'`, 5000);
      await tab.waitFor(`document.querySelector("#settings-modal-backdrop")?.hidden`, 5000);
      assert.equal(await tab.evalJs<number>(`window.__e2eActivityNotifications.alerts.length`), 1);
    },
    { getChrome: () => chrome }
  );
});
