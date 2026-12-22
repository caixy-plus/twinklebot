import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createServer } from "../../src/server/index.js";
import { createStore } from "../../src/store/index.js";
import { launchHeadlessChrome, type HeadlessChromeSession } from "../helpers/cdp-browser-harness.js";
import { SAMPLE_PNG_BUFFER } from "../helpers/e2e-protocol-fixtures.js";
import { createSuiteCollector, EnvSkipSignal, PROJECT_ROOT } from "../helpers/e2e-report-collector.js";
import { createE2EWorkspace, mintE2EDeviceToken } from "../helpers/e2e-workspace-harness.js";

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

function buildMobileCapInitScript(
  wsBaseUrl: string,
  wsPort: number,
  extra: { otaNewBuild?: string; authToken?: string } = {}
) {
  const accountsJson = JSON.stringify({
    activeAccountId: "cloud-e2e-mob",
    accounts: [{ id: "cloud-e2e-mob", type: "cloud", name: "E2E Node", baseUrl: wsBaseUrl, authToken: extra.authToken || "" }],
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
          apiCapabilities: ["core-v1", "vault-patch-v1", "gemini-vertex-gate-v1", "ota-v1", "multi-display-v1", "vault-secret-v1", "memory-suggest-v1", "prompt-ota-v1", "vault-inline-v1"],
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
      otaConfirmReadyCalls: [],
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
          async confirmReady(args) {
            window.__e2eCapCalls.otaConfirmReadyCalls.push({ args: args ?? null, ts: Date.now() });
            return { ok: true };
          },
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
  const mobDeviceToken = mintE2EDeviceToken(ws.dataDir, { deviceName: "E2E Mobile UX" });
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
      const shortNameBot = ws.store.createSession({ title: "维斯" });
      const longNameBot = ws.store.createSession({ title: "移动端占位符宽度回归测试长名称 Bot" });
      const group = ws.store.createSession({
        title: "移动端输入栏群聊测试",
        type: "group",
        memberBotIds: [shortNameBot.id, longNameBot.id],
      });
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
      await tab.addInitScript(buildMobileCapInitScript(ws.baseUrl, ws.port, { authToken: mobDeviceToken }));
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

      // Keep the hint and empty composer height consistent when switching Bots.
      await tab.setViewport({ width: 360, height: 667, deviceScaleFactor: 2, mobile: true, touch: true });
      const heightExpr = `document.querySelector('#message-form').getBoundingClientRect().height`;
      const selectChat = async (id: string, title: string) => {
        await tab.selectOption("#session-select", id);
        await tab.waitFor(
          `document.querySelector('#header-bot-name')?.textContent.trim() === ${JSON.stringify(title)}`,
          4000
        );
      };
      const placeholder = () => tab.evalJs<string>(`document.querySelector('#message-input').placeholder`);
      await selectChat(shortNameBot.id, shortNameBot.title);
      assert.equal(await placeholder(), "发消息…");
      await tab.fill("#message-input", "一行");
      await tab.fill("#message-input", "");
      const emptyHeight = await tab.evalJs<number>(heightExpr);
      await selectChat(longNameBot.id, longNameBot.title);
      assert.equal(await placeholder(), "发消息…");
      await tab.fill("#message-input", "第一行\n第二行\n第三行");
      await tab.waitFor(`${heightExpr} > ${emptyHeight}`, 4000);
      await tab.fill("#message-input", "");
      await tab.waitFor(`${heightExpr} === ${emptyHeight}`, 4000);
      await selectChat(shortNameBot.id, shortNameBot.title);
      assert.equal(await tab.evalJs<number>(heightExpr), emptyHeight, "switching chats must not retain an empty draft's height");

      await tab.setViewport({ width: 320, height: 667, deviceScaleFactor: 2, mobile: true, touch: true });
      await selectChat(group.id, group.title);
      assert.equal(await placeholder(), "发消息 · @Bot");
      assert.equal(await tab.evalJs<number>(heightExpr), emptyHeight);
      assert.ok(await tab.evalJs<boolean>(`(() => {
        const input = document.querySelector('#message-input');
        const style = getComputedStyle(input);
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.font = style.fontSize + ' ' + style.fontFamily;
        const availableWidth = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        return ctx.measureText(input.placeholder).width <= availableWidth;
      })()`), "the group mention hint must fit at 320px");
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
      title: "移动端设置和抽屉：账号图标对齐、设置子页返回、记忆表单保存和取消、检查器和人设编辑、Bot 头像修改与上传草稿取消",
      module: "Mobile Deep Sheets & Drag Gestures",
    },
    async () => {
      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());
      await tab.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, mobile: true, touch: true });
      await tab.addInitScript(buildMobileCapInitScript(ws.baseUrl, ws.port, { authToken: mobDeviceToken }));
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
      const accountIconCenterOffset = await tab.evalJs<number>(`(() => {
        const name = document.querySelector('#mobile-active-node-name');
        const title = name.getBoundingClientRect();
        const icon = name.querySelector('svg').getBoundingClientRect();
        return Math.abs(icon.top + icon.height / 2 - (title.top + title.height / 2));
      })()`);
      assert.ok(accountIconCenterOffset <= 0.5, "Account icon must be vertically centered in the name row");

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

      // Global memory uses the same inline editor in More Settings on mobile.
      const memoryTitles = () =>
        (ws.store.readSettings().globalMemories ?? []).map((memory: { name: string }) => memory.name);
      await tab.click("#mobile-settings-more-row");
      await tab.waitFor(`document.querySelector('#settings-modal-backdrop')?.hidden === false`);
      await tab.click("#new-memory-btn");
      await tab.fill("#memory-name-input", "取消的移动端记忆");
      await tab.fill("#memory-content-input", "此草稿不应保存");
      await tab.click("#cancel-memory-btn");
      await tab.waitFor(`document.querySelector('#new-memory-form-card')?.hidden === true`);
      assert.ok(!memoryTitles().includes("取消的移动端记忆"));

      await tab.click("#new-memory-btn");
      await tab.fill("#memory-name-input", "移动端回归记忆");
      await tab.fill("#memory-content-input", "使用现有设置编辑器保存");
      await tab.click("#save-memory-btn");
      await tab.waitFor(`document.querySelector('#global-memories-list')?.textContent?.includes('移动端回归记忆')`);
      assert.ok(memoryTitles().includes("移动端回归记忆"));
      await tab.click("#mobile-settings-modal-back-btn");
      await tab.waitFor(`document.querySelector('#settings-modal-backdrop')?.hidden === true`);

      // Custom mobile <AppSelect> sheet replaces OS native select picker & respects Android Back
      await tab.click('[data-app-select-for="mobile-settings-language-select"]');
      await tab.waitFor(`Boolean(document.querySelector('#app-select-overlay .app-select-sheet'))`, 4000);
      const langOpts = await tab.evalJs<string[]>(
        `Array.from(document.querySelectorAll('#app-select-overlay .app-select-option')).map(b => b.getAttribute('data-option-value'))`
      );
      assert.deepEqual(langOpts, ["system", "zh-CN", "en"]);
      const assertSettingsStillOpen = async () => {
        await tab.waitFor(`!document.querySelector('#app-select-overlay')`, 4000);
        assert.equal(
          await tab.evalJs<boolean>(`Boolean(document.querySelector('#mobile-settings-sheet')?.hidden)`),
          false,
          "Dismissing AppSelect must keep the underlying Mobile Settings sheet open"
        );
      };
      await tab.click("#app-select-overlay [data-dialog-close]");
      await assertSettingsStillOpen();
      await tab.click('[data-app-select-for="mobile-settings-language-select"]');
      await tab.waitFor(`Boolean(document.querySelector('#app-select-overlay .app-select-sheet'))`, 4000);
      await tab.evalJs(`document.querySelector('#app-select-overlay').click()`);
      await assertSettingsStillOpen();
      await tab.click('[data-app-select-for="mobile-settings-language-select"]');
      await tab.waitFor(`Boolean(document.querySelector('#app-select-overlay .app-select-sheet'))`, 4000);
      // Fire Android hardware back button -> closes ONLY the AppSelect sheet, keeping #mobile-settings-sheet open
      await tab.evalJs(`(() => {
        const ls = window.__e2eCapCalls?.backListeners || [];
        for (let i = ls.length - 1; i >= 0; i--) { ls[i](); break; }
      })()`);
      await assertSettingsStillOpen();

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

      assert.ok(await tab.evalJs<boolean>(`(() => {
        const close = document.querySelector('#mobile-settings-close-btn').getBoundingClientRect();
        const title = document.querySelector('#mobile-settings-sheet .mobile-sheet-title').getBoundingClientRect();
        return close.width > 0 && close.left >= title.right;
      })()`), "Mobile settings close button must sit to the right of its title");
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
      const primaryAvatar = () => ws.store.listSessions().find((session) => session.isAdmin)?.avatar;
      await ws.waitUntil(
        () => primaryAvatar()?.shape === "square" && primaryAvatar()?.color === "red",
        4000,
        "mobile avatar preset persisted"
      );

      await tab.click("#header-bot-pill");
      await tab.waitFor(`document.querySelector('#mobile-inspector-sheet')?.hidden === false`);
      await tab.click("#mobile-edit-bot-btn");
      await tab.waitFor(`document.querySelector('#mobile-bot-editor-sheet')?.hidden === false`);
      await tab.click("#mobile-bot-shapes-grid .mobile-shape-btn:nth-child(1)");
      await tab.click("#mobile-bot-colors-grid .mobile-color-dot:nth-child(1)");
      await tab.click('[data-mobile-avatar-tab="upload"]');
      const avatarPath = path.join(ws.tmpDir, "mobile-avatar-draft.png");
      fs.writeFileSync(avatarPath, SAMPLE_PNG_BUFFER);
      await tab.setFileInputFiles("#mobile-bot-avatar-file-input", [avatarPath]);
      await tab.waitFor(`(() => {
        const preview = document.querySelector('#mobile-bot-upload-preview-img');
        return preview?.naturalWidth === 128 && preview.naturalHeight === 128;
      })()`);
      await tab.click("#mobile-bot-editor-close-btn");
      await tab.waitFor(`document.querySelector('#mobile-bot-editor-sheet')?.hidden === true`);
      assert.equal(primaryAvatar()?.shape, "square");
      assert.equal(primaryAvatar()?.color, "red");
      assert.ok(!primaryAvatar()?.imageDataUrl);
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
        buildMobileCapInitScript(ws.baseUrl, ws.port, {
          otaNewBuild: "20991231.235959-mobile9999",
          authToken: mobDeviceToken,
        })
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

      // Slow Cloud-Relay (>5s /api/config stall) must NOT delay native confirmReady past the 5s watchdog
      const slowTimers = new Set<ReturnType<typeof setTimeout>>();
      let configRequestedAt = 0;
      let slowConfigDone = false;
      const slowCloudSrv = http.createServer((req, res) => {
        const p = (req.url || "/").split("?")[0];
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Headers", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
        if (req.method === "OPTIONS") {
          res.writeHead(204);
          return res.end();
        }
        if (p === "/api/config") {
          configRequestedAt = Date.now();
          const tm = setTimeout(() => {
            slowTimers.delete(tm);
            slowConfigDone = true;
            if (!res.writableEnded) {
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(JSON.stringify({ novncUrl: "", models: [], deployEnv: "cloud" }));
            }
          }, 6000);
          slowTimers.add(tm);
          res.on("close", () => {
            clearTimeout(tm);
            slowTimers.delete(tm);
          });
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, sessions: [] }));
      });
      await new Promise<void>((r) => slowCloudSrv.listen(0, "127.0.0.1", r));
      const slowPort = (slowCloudSrv.address() as net.AddressInfo).port;
      const slowBaseUrl = `http://127.0.0.1:${slowPort}`;

      const slowTab = await chrome!.openNewTab("about:blank");
      try {
        await slowTab.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, mobile: true, touch: true });
        await slowTab.addInitScript(
          buildMobileCapInitScript(slowBaseUrl, slowPort, { otaNewBuild: "20991231.235959-mobile9999" })
        );
        const navStart = Date.now();
        await slowTab.navigate(mobSrv.origin);
        await slowTab.waitFor(`window.__e2eCapCalls.otaConfirmReadyCalls.length >= 1`, 2500);
        const confirmElapsedMs = Date.now() - navStart;
        assert.ok(
          confirmElapsedMs < 2500,
          `confirmReady must fire immediately without waiting for slow Cloud-Relay (${confirmElapsedMs}ms)`
        );
        assert.equal(
          slowConfigDone,
          false,
          "confirmReady must resolve while slow /api/config (6s) is still pending"
        );
        void configRequestedAt;
      } finally {
        for (const tm of slowTimers) clearTimeout(tm);
        slowTimers.clear();
        await slowTab.close().catch(() => {});
        try { (slowCloudSrv as any).closeAllConnections?.(); } catch {}
        await new Promise<void>((done) => {
          const tm = setTimeout(done, 1000);
          slowCloudSrv.close(() => { clearTimeout(tm); done(); });
        });
      }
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
      title: "首次通知授权、自动化实时活动引导、拒绝后不重复申请与后台通知跳转",
      module: "Mobile Native Activity Notifications",
    },
    async () => {
      ws.store.ensureAdminBot();
      const bot = ws.store.createSession({ title: "NotificationBot" });
      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());
      await tab.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, mobile: true, touch: true });
      await tab.addInitScript(buildMobileCapInitScript(ws.baseUrl, ws.port, { authToken: mobDeviceToken }) + `
        const activity = window.__e2eActivityNotifications = {
          alerts: [], permission: 'prompt', click: null, inBackground: false,
          permissionRequests: 0, liveUpdateNeeded: false, liveUpdateListener: null, settingsOpened: 0,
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
            activity.permissionRequests++;
            activity.permission = sessionStorage.getItem('e2e-deny-notifications') ? 'denied' : 'granted';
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
        window.Capacitor.Plugins.MobileAutomationActivity = {
          async getCapabilities() {
            return { surface: 'android-notification', enabled: true, automatic: true,
              needsLiveUpdatePermission: activity.liveUpdateNeeded };
          },
          async addListener(name, callback) {
            if (name === 'liveUpdatePermissionNeeded') activity.liveUpdateListener = callback;
          },
          async respondToLiveUpdatePermission({ openSettings }) {
            activity.liveUpdateNeeded = false;
            if (openSettings) activity.settingsOpened++;
          },
        };
      `);
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(`document.documentElement.dataset.realtimeConnected === '1'`, 10_000);
      await tab.waitFor(`typeof window.__e2eActivityNotifications.click === 'function'`, 5000);
      await tab.waitFor(`window.__e2eActivityNotifications.permissionRequests === 1`, 5000);
      await tab.waitFor(`typeof window.__e2eActivityNotifications.liveUpdateListener === 'function'`, 5000);
      assert.equal(await tab.evalJs(`window.__e2eActivityNotifications.settingsOpened`), 0);
      await tab.evalJs(`(() => {
        const activity = window.__e2eActivityNotifications;
        activity.liveUpdateNeeded = true;
        activity.liveUpdateListener();
        activity.liveUpdateListener();
      })()`);
      await tab.waitFor(`Array.from(document.querySelectorAll('button')).some(button =>
        button.textContent.trim() === '打开系统设置' && button.getClientRects().length)`, 5000);
      await tab.evalJs(`Array.from(document.querySelectorAll('button')).find(button =>
        button.textContent.trim() === '打开系统设置' && button.getClientRects().length).click()`);
      await tab.waitFor(`window.__e2eActivityNotifications.settingsOpened === 1`, 5000);

      await tab.click("#pinned-primary-bot");
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 5000);
      assert.notEqual(await tab.evalJs(`document.querySelector('#header-bot-name')?.textContent?.trim()`), "NotificationBot");
      await tab.click("#mobile-back-btn");
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'list'`, 5000);

      await tab.click("#mobile-settings-btn");
      await tab.waitFor(`!document.querySelector('#mobile-settings-sheet')?.hidden`, 5000);
      await tab.click("#mobile-settings-more-row");
      await tab.waitFor(`Boolean(document.querySelector('#native-activity-notifications-toggle')?.getClientRects().length)`, 5000);
      await tab.waitFor(`window.__e2eActivityNotifications.permission === 'granted'`, 5000);
      await tab.waitFor(`(() => {
        const toggle = document.querySelector('#native-activity-notifications-toggle');
        return toggle?.checked === true || toggle?.getAttribute('aria-checked') === 'true';
      })()`, 5000);
      assert.equal(await tab.evalJs(`Array.from(document.querySelectorAll('input[type="checkbox"]')).some(input =>
        input.parentElement?.getAttribute('aria-label') === '手机自动化进度' && input.getClientRects().length)`), false);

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

      ws.runner.broadcastGlobal({ sessionId: bot.id, ...ws.store.appendEvent(bot.id, { type: "status", status: "running" }) });
      ws.runner.broadcastGlobal({ sessionId: bot.id, ...ws.store.appendEvent(bot.id, { type: "task_progress", steps: [
        { id: "inspect", title: "查看手机当前页面和应用状态", activeForm: "查看手机", status: "in_progress" },
        { id: "verify", title: "验证目标页面并检查结果", activeForm: "核对结果", status: "pending" },
      ] }) });
      await tab.waitFor(`document.querySelector('.live-working-text')?.textContent === '查看手机'`, 5000);
      await tab.click("#live-task-list > summary");
      await tab.waitFor(`(() => {
        const list = document.querySelector('#live-task-list[open]');
        const stop = document.querySelector('#live-working-stop-btn');
        return Boolean(list && stop && list.getBoundingClientRect().right <= innerWidth &&
          stop.getBoundingClientRect().right <= innerWidth && list.scrollWidth <= list.clientWidth);
      })()`, 5000);
      ws.runner.broadcastGlobal({ sessionId: bot.id, ...ws.store.appendEvent(bot.id, { type: "status", status: "done" }) });
      await tab.waitFor(`!document.querySelector('#live-task-list')`, 5000);

      await tab.evalJs(`(() => {
        localStorage.removeItem('twinklebot.uiPrefs.v1');
        sessionStorage.setItem('e2e-deny-notifications', '1');
      })()`);
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(`window.__e2eActivityNotifications.permission === 'denied' &&
        JSON.parse(localStorage.getItem('twinklebot.uiPrefs.v1') ?? '{}').nativeActivityNotificationsEnabled === false`, 5000);
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(`typeof window.__e2eActivityNotifications.click === 'function'`, 5000);
      assert.equal(await tab.evalJs<number>(`window.__e2eActivityNotifications.permissionRequests`), 0);
    },
    { getChrome: () => chrome }
  );

  // ---------- P1-MOB-08 ----------
  await collector.runCase(
    t,
    {
      id: "P1-MOB-08",
      priority: "P1",
      featureTier: "F2",
      difficulty: "D2",
      title: "移动端(390×844 dist-web)云端中继慢上传防误锁门禁、上传中占位芯片、前后台切换与失败恢复后完整发送附件，阶段回复和可下载附件同气泡送达",
      module: "Mobile Cloud-Relay File Upload",
    },
    async () => {
      const relayToken = "e2e-mob-relay-upload-tok";
      const cloudWs = await createE2EWorkspace({
        deployEnv: "cloud",
        cloudAuthToken: relayToken,
        smartRouter: false,
      });
      t.after(() => cloudWs.close());
      cloudWs.store.ensureAdminBot();
      const mobRelayBot = cloudWs.store.createSession({ title: "RelayUploadBot" });

      let uploadDelayMs = 3400; // > slowRequestMs (2500ms) to verify slow warning & gate suppression
      let failNextUpload = false;
      const relayProxy = http.createServer((req, res) => {
        const isAttachmentPost =
          req.method === "POST" && (req.url || "").startsWith("/api/attachments");
        const forward = () => {
          if (isAttachmentPost && failNextUpload) {
            failNextUpload = false;
            const origin = req.headers.origin;
            res.writeHead(500, {
              "Content-Type": "application/json",
              ...(origin ? { "Access-Control-Allow-Origin": origin } : {}),
            });
            res.end(JSON.stringify({ error: "simulated relay upload failure" }));
            return;
          }
          const upstream = http.request(
            `${cloudWs.baseUrl}${req.url || "/"}`,
            { method: req.method, headers: { ...req.headers, host: `127.0.0.1:${cloudWs.port}` } },
            (uRes) => {
              res.writeHead(uRes.statusCode || 200, uRes.headers);
              uRes.pipe(res);
            }
          );
          upstream.on("error", () => {
            if (!res.headersSent) res.writeHead(502);
            res.end();
          });
          req.pipe(upstream);
        };
        if (isAttachmentPost && uploadDelayMs > 0) {
          setTimeout(forward, uploadDelayMs);
          return;
        }
        forward();
      });
      relayProxy.on("upgrade", (req, socket, head) => {
        const upstreamSock = net.connect(cloudWs.port, "127.0.0.1", () => {
          const hdrs = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
          for (let i = 0; i < req.rawHeaders.length; i += 2) {
            hdrs.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
          }
          upstreamSock.write(hdrs.join("\r\n") + "\r\n\r\n");
          if (head?.length) upstreamSock.write(head);
          socket.pipe(upstreamSock);
          upstreamSock.pipe(socket);
        });
        upstreamSock.on("error", () => {
          try {
            socket.destroy();
          } catch {}
        });
        socket.on("error", () => {
          try {
            upstreamSock.destroy();
          } catch {}
        });
      });
      await new Promise<void>((r) => relayProxy.listen(0, "127.0.0.1", r));
      const relayPort = (relayProxy.address() as net.AddressInfo).port;
      const relayBaseUrl = `http://127.0.0.1:${relayPort}`;
      t.after(
        () =>
          new Promise<void>((done) => {
            try {
              (relayProxy as any).closeAllConnections?.();
            } catch {}
            const tm = setTimeout(done, 1000);
            relayProxy.close(() => {
              clearTimeout(tm);
              done();
            });
          })
      );

      const accountsJson = JSON.stringify({
        activeAccountId: "cloud-relay-mob",
        accounts: [
          {
            id: "cloud-relay-mob",
            type: "cloud",
            name: "Relay Test Node",
            baseUrl: relayBaseUrl,
            authToken: relayToken,
          },
        ],
      });

      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());
      await tab.setViewport({
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
        touch: true,
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36",
      });
      await tab.addInitScript(`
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
              async addListener() { return { remove: () => {} }; },
              async minimizeApp() {},
            },
            LanDiscovery: {
              async discover() { return { devices: [] }; },
              async setScreenOrientation() { return { ok: true }; },
            },
          },
        };
        try { if (window === window.top) localStorage.setItem("twinklebot.accounts.v2", ${JSON.stringify(accountsJson)}); } catch {}
      `);
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'list'`, 10_000);
      await tab.waitFor(`document.documentElement.dataset.realtimeConnected === '1'`, 10_000);
      await tab.waitFor(
        `Array.from(document.querySelectorAll('#session-list .session-item')).some(x => x.textContent?.includes('RelayUploadBot'))`,
        8000
      );
      await tab.evalJs(`(() => {
        const el = Array.from(document.querySelectorAll('#session-list .session-item')).find(x => x.textContent?.includes('RelayUploadBot'));
        el && el.click();
      })()`);
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 6000);

      // 1. Slow cloud-relay upload (PNG + txt) + visibilitychange resume -> uploading chip shows immediately, no weak banner / gate lock, then stages cleanly
      const imgFile = path.join(cloudWs.tmpDir, "mob-relay-photo.png");
      const txtFile = path.join(cloudWs.tmpDir, "mob-relay-doc.txt");
      fs.writeFileSync(imgFile, SAMPLE_PNG_BUFFER);
      fs.writeFileSync(txtFile, "mobile cloud relay attachment content", "utf8");

      await tab.evalJs(`document.dispatchEvent(new Event('visibilitychange'))`);
      await tab.setFileInputFiles("#attachment-file-input", [imgFile, txtFile]);
      await tab.waitFor(
        `document.querySelectorAll('#composer-attachments-bar .attachment-chip.is-uploading').length >= 1`,
        4000
      );
      assert.equal(
        await tab.evalJs<boolean>(`Boolean(document.querySelector('#account-disconnected-gate')?.open)`),
        false,
        "Slow relay upload must not open AccountDisconnectedGate"
      );

      // Wait for both delayed uploads to finish staging
      await tab.waitFor(
        `document.querySelectorAll('#composer-attachments-bar .attachment-chip:not(.is-uploading)').length === 2`,
        15_000
      );
      await tab.waitFor(
        `document.querySelectorAll('#composer-attachments-bar .attachment-chip.is-uploading').length === 0`,
        4000
      );
      const previewOk = await tab.evalJs<boolean>(`(() => {
        const img = document.querySelector('#composer-attachments-bar .attachment-chip.is-media img');
        return Boolean(img && img.getAttribute('src')?.includes('token=${relayToken}') && img.complete && img.naturalWidth > 0);
      })()`);
      assert.equal(previewOk, true, "Staged image preview must load via authenticated cloud-relay URL");
      assert.equal(
        await tab.evalJs<string>(
          `document.querySelector('[data-network-banner-placement="stage"] .network-status-banner')?.dataset?.networkStatus || ''`
        ),
        "",
        "Slow attachment upload must suppress transient weak-network banner"
      );

      // Deliver a file while the next model step remains in progress over the relay.
      const deliverable = path.join(cloudWs.workspaceDir, "relay-delivery.txt");
      fs.writeFileSync(deliverable, "deliverable ready before final answer");
      let releaseFinal!: () => void;
      const finalGate = new Promise<void>(resolve => { releaseFinal = resolve; });
      let continued = false;
      const cardSelector = '.msg-file-card:has(.msg-file-title[title="relay-delivery.txt"])';
      const stageReply = "附件已核对。我继续处理剩下的任务。";
      let issuedSendFile = false;
      cloudWs.mockLlm.setHandler(async ({ body }) => {
        if (!Array.isArray(body?.tools) || body.tools.length === 0) {
          return { text: "正在处理附件" };
        }
        if (!issuedSendFile) {
          issuedSendFile = true;
          return { toolCalls: [{
            id: "relay-send-file", name: "send_file", args: { path: deliverable, caption: stageReply },
          }] };
        }
        continued = true;
        await finalGate;
        return { text: "后续任务已完成" };
      });
      try {
        await tab.typeText("#message-input", "处理附件并在其他任务完成前发给我", { clear: true });
        await tab.click("#send-btn");
        await tab.waitFor(
          `document.querySelector(${JSON.stringify(cardSelector)})?.closest('.bot-bubble')?.textContent.includes(${JSON.stringify(stageReply)})`,
          10_000
        );
        const downloadUrl = await tab.evalJs<string>(
          `document.querySelector(${JSON.stringify(cardSelector + " .msg-file-btn")})?.href`
        );
        const response = await fetch(downloadUrl);
        assert.equal(response.status, 200);
        assert.equal(await response.text(), "deliverable ready before final answer");
        await cloudWs.waitUntil(() => cloudWs.store.readEvents(mobRelayBot.id)
          .some(event => event.type === "file_delivered"), 5000, "delivery persisted");
        assert.ok(!cloudWs.store.readEvents(mobRelayBot.id).some(event => event.type === "answer"));
        await cloudWs.waitUntil(() => continued, 5000, "next model step started");
        releaseFinal();
        await tab.waitFor(`document.querySelector('#event-stream')?.textContent.includes('后续任务已完成')`, 10_000);
        assert.equal(await tab.evalJs(`document.querySelectorAll(${JSON.stringify(cardSelector)}).length`), 1);
      } finally {
        releaseFinal();
        cloudWs.mockLlm.setHandler(undefined);
      }

      // 2. Upload error recovery: HTTP 500 clears uploading placeholder, shows toast, keeps gate closed, and allows subsequent retry
      uploadDelayMs = 100;
      failNextUpload = true;
      await tab.setFileInputFiles("#attachment-file-input", [txtFile]);
      await tab.waitFor(
        `document.querySelector('#ui-toast')?.textContent?.includes('mob-relay-doc.txt')`,
        6000
      );
      await tab.waitFor(
        `document.querySelectorAll('#composer-attachments-bar .attachment-chip.is-uploading').length === 0`,
        4000
      );
      assert.equal(
        await tab.evalJs<boolean>(`Boolean(document.querySelector('#account-disconnected-gate')?.open)`),
        false,
        "Upload failure must not lock AccountDisconnectedGate"
      );

      // Retry succeeds cleanly without stuck input
      await tab.setFileInputFiles("#attachment-file-input", [txtFile]);
      await tab.waitFor(
        `document.querySelectorAll('#composer-attachments-bar .attachment-chip:not(.is-uploading)').length === 1`,
        6000
      );
    },
    { getChrome: () => chrome }
  );

  // ---------- P1-MOB-09 ----------
  await collector.runCase(
    t,
    {
      id: "P1-MOB-09",
      priority: "P1",
      featureTier: "F2",
      difficulty: "D2",
      title: "移动端(390×844 dist-web)云端中继账号(:3231 __twinkleRelayIngress)跨源打开 Bot 电脑桌面(noVNC 子资源免 Cookie 401 + WebSocket 鉴权建连)",
      module: "Mobile Cloud-Relay Bot Computer noVNC",
    },
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tb-e2e-relay-novnc-"));
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

      const relayToken = "e2e-relay-novnc-tok-2026";
      const store = createStore(tmpDir);
      store.ensureAdminBot();
      store.writeRelayAuth({
        mode: "external",
        enabled: true,
        publicUrl: "https://bot.example.com",
        accessToken: relayToken,
        relayLocalPort: 0,
        enforceAuthOnRelayPort: true,
      });

      const hits = { vncHtml: 0, css: 0, uiJs: 0, subJs: 0, wsUpgrades: 0 };
      const mockNovncSrv = http.createServer((req, res) => {
        const p = (req.url || "/").split("?")[0];
        if (p === "/vnc.html") {
          hits.vncHtml += 1;
          res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
          res.end(
            '<!doctype html><html><head><title>noVNC</title><link rel="stylesheet" href="app/styles/base.css"><script type="module" crossorigin="anonymous" src="app/ui.js"></script></head><body><div id="noVNC_control_bar">Bar</div><div id="vnc-boot-state">booting</div></body></html>'
          );
          return;
        }
        if (p === "/app/styles/base.css") {
          hits.css += 1;
          res.writeHead(200, { "Content-Type": "text/css; charset=utf-8" });
          res.end("body { margin: 0; background: #111; color: #fff; }");
          return;
        }
        if (p === "/app/ui.js") {
          hits.uiJs += 1;
          res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
          res.end(`
            import { VNC_SUB_OK } from "./sub.js";
            const params = new URLSearchParams(window.location.search);
            const wsPath = params.get("path") || "novnc/websockify";
            const wsUrl = (window.location.protocol === "https:" ? "wss://" : "ws://") + window.location.host + "/" + wsPath.replace(/^\\/+/, "");
            const sock = new WebSocket(wsUrl);
            sock.onopen = () => {
              if (VNC_SUB_OK) {
                const el = document.getElementById("vnc-boot-state");
                if (el) el.textContent = "VNC_CONNECTED";
                window.parent?.postMessage({ type: "e2e_novnc_connected" }, "*");
              }
            };
          `);
          return;
        }
        if (p === "/app/sub.js") {
          hits.subJs += 1;
          res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" });
          res.end("export const VNC_SUB_OK = true;");
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      mockNovncSrv.on("upgrade", (req, socket) => {
        hits.wsUpgrades += 1;
        const key = String(req.headers["sec-websocket-key"] || "");
        const accept = crypto
          .createHash("sha1")
          .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
          .digest("base64");
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
        );
      });
      await new Promise<void>((r) => mockNovncSrv.listen(0, "127.0.0.1", r));
      const mockNovncPort = (mockNovncSrv.address() as net.AddressInfo).port;
      t.after(
        () =>
          new Promise<void>((done) => {
            try {
              (mockNovncSrv as any).closeAllConnections?.();
            } catch {}
            const tm = setTimeout(done, 1000);
            mockNovncSrv.close(() => {
              clearTimeout(tm);
              done();
            });
          })
      );

      const srv = createServer({
        store,
        runner: {
          status: () => ({ sessionId: null, state: "idle" }),
          activeSessions: () => ({}),
          subscribe: () => () => {},
          stop: () => {},
          broadcastGlobal: () => {},
        },
        executor: { health: async () => ({ ok: true }) },
        probeBotComputerFn: async () => ({
          state: "ready",
          online: true,
          provider: "orbstack",
          platform: process.platform,
          detail: "ready",
        }),
        config: {
          port: 0,
          relayListenPort: 0,
          forceRelayListener: true,
          novncUrl: `http://127.0.0.1:${mockNovncPort}/vnc.html`,
          defaultModel: "gemini-4-argon",
          models: ["gemini-4-argon"],
          writeRoots: [tmpDir],
        },
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const mainPort = (srv.address() as net.AddressInfo).port;
      t.after(
        () =>
          new Promise<void>((done) => {
            try {
              (srv as any).closeAllConnections?.();
            } catch {}
            const tm = setTimeout(done, 1000);
            srv.close(() => {
              clearTimeout(tm);
              done();
            });
          })
      );

      let relayPort = 0;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const st: any = await (await fetch(`http://127.0.0.1:${mainPort}/api/relay/status`)).json();
        relayPort = Number(st?.runtime?.relayListeningPort || 0);
        if (relayPort > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(relayPort > 0, "Relay listener port must bind dynamically");
      const relayBaseUrl = `http://127.0.0.1:${relayPort}`;

      const accountsJson = JSON.stringify({
        activeAccountId: "cloud-relay-novnc",
        accounts: [
          {
            id: "cloud-relay-novnc",
            type: "cloud",
            name: "Relay Computer Node",
            baseUrl: relayBaseUrl,
            authToken: relayToken,
          },
        ],
      });

      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());
      await tab.setViewport({
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        mobile: true,
        touch: true,
        userAgent:
          "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36",
      });
      await tab.addInitScript(`
        window.__e2eNovncConnected = false;
        window.addEventListener("message", (ev) => {
          if (ev?.data?.type === "e2e_novnc_connected") {
            window.__e2eNovncConnected = true;
          }
        });
        window.Capacitor = {
          isNativePlatform: () => true,
          getPlatform: () => "android",
          Plugins: {
            Preferences: {
              _store: { "twinklebot.accounts.v2": ${JSON.stringify(accountsJson)} },
              async get({ key }) { return { value: this._store[key] ?? null }; },
              async set({ key, value }) { this._store[key] = value; },
              async remove({ key }) { delete this._store[key]; },
            },
            App: {
              async addListener() { return { remove: () => {} }; },
              async minimizeApp() {},
            },
            LanDiscovery: {
              async discover() { return { devices: [] }; },
              async setScreenOrientation() { return { ok: true }; },
            },
          },
        };
        try { if (window === window.top) localStorage.setItem("twinklebot.accounts.v2", ${JSON.stringify(accountsJson)}); } catch {}
      `);
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'list'`, 10_000);
      await tab.waitFor(`document.documentElement.dataset.realtimeConnected === '1'`, 10_000);
      await tab.click("#pinned-primary-bot");
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 6000);

      // Open Mobile Inspector -> open Bot Computer Desktop over cross-origin relay ingress
      await tab.click("#header-bot-pill");
      await tab.waitFor(`!document.querySelector('#mobile-inspector-sheet')?.hidden`, 5000);
      await tab.click("#mobile-bot-computer-open-btn");
      await tab.waitFor(`!document.querySelector('#bot-screen-overlay')?.hidden`, 6000);

      // Verify cross-origin iframe loaded vnc.html + CSS + module scripts + transitive import + authenticated WS!
      await tab.waitFor(`window.__e2eNovncConnected === true`, 10_000);
      assert.ok(hits.vncHtml >= 1, "Relay must proxy /novnc/vnc.html");
      assert.ok(hits.css >= 1, "Cross-origin noVNC CSS must load without 401");
      assert.ok(hits.uiJs >= 1, "Cross-origin noVNC module app/ui.js must load without 401");
      assert.ok(hits.subJs >= 1, "Transitive ES module import ./sub.js must load without 401");
      assert.ok(hits.wsUpgrades >= 1, "Authenticated /novnc/websockify must connect over relay");

      await tab.click("#exit-fullscreen-btn");
      await tab.waitFor(`document.querySelector('#bot-screen-overlay')?.hidden`, 4000);
    },
    { getChrome: () => chrome }
  );

  // ---------- P1-MOB-10 ----------
  await collector.runCase(
    t,
    {
      id: "P1-MOB-10",
      priority: "P1",
      featureTier: "F2",
      difficulty: "D2",
      title: "移动端 dist-web (375×667) Track A/B：#composer-vault-btn 断线恢复、零溢出暂存、零明文发送、.vault-capsule-pill 跳设置暂存区转正与 #mobile-tools-btn 纯提示词商店技能安装卸载",
      module: "Mobile Track A/B Composer Vault & Prompt Store",
    },
    async ({ setEvidence }) => {
      ws.store.ensureAdminBot();
      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());
      await tab.setViewport({ width: 375, height: 667, deviceScaleFactor: 2, mobile: true, touch: true });
      await tab.addInitScript(`
        ${buildMobileCapInitScript(ws.baseUrl, ws.port, { authToken: mobDeviceToken })}
        window.__e2eMobMsgReqs = [];
        window.__e2eDiagnosticsUnavailable = true;
        window.__e2eFailedDiagnosticsRequests = 0;
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const method = (init && init.method) || (input && input.method) || 'GET';
            if (url.endsWith('/api/system/diagnostics') && window.__e2eDiagnosticsUnavailable) {
              window.__e2eFailedDiagnosticsRequests += 1;
              return new Response('{}', { status: 500 });
            }
            if (url.includes('/api/sessions/') && url.includes('/messages') && String(method).toUpperCase() === 'POST') {
              window.__e2eMobMsgReqs.push(typeof init?.body === 'string' ? init.body : '');
            }
          } catch {}
          return origFetch(input, init);
        };
      `);
      await tab.navigate(mobSrv.origin);
      await tab.waitFor(
        `document.querySelector('#app-shell')?.dataset?.mobileView === 'list' && document.documentElement.dataset.realtimeConnected === '1'`,
        10_000
      );
      await tab.click("#pinned-primary-bot");
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'chat'`, 6000);

      await tab.waitFor(`window.__e2eFailedDiagnosticsRequests >= 2`, 4000);
      assert.equal(await tab.evalJs(`Boolean(document.querySelector('#composer-vault-btn'))`), false);
      await tab.evalJs(`(() => {
        window.__e2eDiagnosticsUnavailable = false;
        window.dispatchEvent(new Event('online'));
      })()`);
      await tab.waitFor(`Boolean(document.querySelector('#composer-vault-btn'))`, 6000);

      // Exercise the fallback on WebViews without native dialog support.
      const legacyTab = await chrome!.openNewTab("about:blank");
      try {
        await legacyTab.setViewport({ width: 375, height: 667, deviceScaleFactor: 2, mobile: true, touch: true });
        await legacyTab.addInitScript(`
          ${buildMobileCapInitScript(ws.baseUrl, ws.port, { authToken: mobDeviceToken })}
          HTMLDialogElement.prototype.showModal = undefined;
        `);
        await legacyTab.navigate(mobSrv.origin);
        await legacyTab.waitFor(`document.documentElement.dataset.realtimeConnected === '1'`, 10_000);
        if (await legacyTab.evalJs(`document.querySelector('#app-shell')?.dataset.mobileView === 'list'`)) {
          await legacyTab.click("#pinned-primary-bot");
        }
        await legacyTab.click("#composer-vault-btn");
        await legacyTab.waitFor(`Boolean(document.querySelector('.composer-vault-legacy-backdrop [role="dialog"][open]')) && document.activeElement.id === 'composer-vault-secret-input'`, 4000);
        await legacyTab.pressKey("Tab", { shift: true });
        assert.equal(await legacyTab.evalJs(`document.activeElement.id`), "composer-vault-close-btn");
        await legacyTab.evalJs(`document.querySelector('#message-input').focus()`);
        assert.equal(await legacyTab.evalJs(`document.activeElement.id`), "composer-vault-close-btn");
        await legacyTab.click("#composer-vault-close-btn");
        await legacyTab.waitFor(`document.querySelector('#composer-vault-popover')?.hidden`, 4000);
      } finally {
        await legacyTab.close();
      }

      // 1. Mobile #composer-vault-btn -> open #composer-vault-popover with zero horizontal overflow -> stage token
      await tab.waitFor(`Boolean(document.querySelector('#composer-vault-btn'))`, 6000);
      await tab.click("#composer-vault-btn");
      await tab.waitFor(`!document.querySelector('#composer-vault-popover')?.hidden`, 4000);

      const popoverOverflow = await tab.evalJs<{ scrollW: number; winW: number }>(
        `({ scrollW: document.documentElement.scrollWidth, winW: window.innerWidth })`
      );
      assert.ok(
        popoverOverflow.scrollW <= popoverOverflow.winW + 1,
        `Mobile vault popover must not cause horizontal overflow (${popoverOverflow.scrollW} > ${popoverOverflow.winW})`
      );

      assert.equal(await tab.evalJs(`document.querySelector('#composer-vault-popover')?.matches(':modal')`), true);
      assert.equal(await tab.evalJs(`document.querySelector('#composer-vault-env-input').getClientRects().length`), 0);
      await tab.click("#composer-vault-more-btn");
      const mobSecret = "tok-mobile-e2e-888";
      await tab.click('#composer-vault-popover button[data-vault-kind="token"]');
      await tab.fill("#composer-vault-secret-input", mobSecret);
      await tab.fill("#composer-vault-title-input", "Mobile Token");
      await tab.fill("#composer-vault-env-input", "MOB_TOKEN");
      await tab.click("#composer-vault-submit-btn");
      await tab.waitFor(
        `document.querySelector('#composer-vault-popover')?.hidden && /\\{\\{vault:sec_[a-f0-9]+\\}\\}/.test(document.querySelector('#message-input')?.value || '')`,
        5000
      );

      const mobInput = await tab.evalJs<string>(`document.querySelector('#message-input')?.value || ''`);
      const idMatch = mobInput.match(/\{\{vault:(sec_[a-f0-9]+)\}\}/);
      assert.ok(idMatch, `Expected {{vault:sec_...}} handle in mobile composer, got: ${mobInput}`);
      const vaultId = idMatch![1];
      assert.equal(mobInput.includes(mobSecret), false);

      // 2. Send zero-plaintext message -> render .vault-capsule-pill -> tap to jump to Vault Staging -> promote
      ws.mockLlm.setHandler(async ({ body }) => {
        if (!Array.isArray(body?.tools) || body.tools.length === 0) return { text: "思考中" };
        return { text: `移动端安全句柄回执 {{vault:${vaultId}}}` };
      });
      await tab.click("#send-btn");
      await tab.waitFor(`Boolean(document.querySelector('.vault-capsule-pill[data-vault-id="${vaultId}"]'))`, 8000);
      ws.mockLlm.setHandler(undefined);

      const msgReqs = await tab.evalJs<string[]>(`window.__e2eMobMsgReqs || []`);
      assert.ok(msgReqs.some((r) => r.includes(`{{vault:${vaultId}}}`)));
      assert.equal(msgReqs.some((r) => r.includes(mobSecret)), false, "Mobile client must never send plaintext secret");
      assert.equal(
        await tab.evalJs<boolean>(`(document.body?.innerText || '').includes(${JSON.stringify(mobSecret)})`),
        false
      );

      await tab.click(`.vault-capsule-pill[data-vault-id="${vaultId}"]`);
      await tab.waitFor(
        `!document.querySelector('#settings-modal-backdrop')?.hidden && Boolean(document.querySelector('.vault-tab[data-vault-tab="staging"].is-active'))`,
        5000
      );
      const vaultModalOverflow = await tab.evalJs<{ scrollW: number; winW: number }>(
        `({ scrollW: document.documentElement.scrollWidth, winW: window.innerWidth })`
      );
      assert.ok(
        vaultModalOverflow.scrollW <= vaultModalOverflow.winW + 1,
        `Mobile vault staging subpage must not overflow (${vaultModalOverflow.scrollW} > ${vaultModalOverflow.winW})`
      );
      await tab.click(`button[data-vault-promote="${vaultId}"]`);
      await ws.waitUntil(
        () => ws.store.readVault().find((v: any) => v.id === vaultId)?.status === "active",
        4000,
        "mobile vault item promoted"
      );
      await tab.click("#close-settings-modal-btn");
      await tab.waitFor(`document.querySelector('#settings-modal-backdrop')?.hidden`, 4000);

      // 3. Return to list -> #mobile-tools-btn -> #prompt-store-skills-section install & uninstall
      await tab.click("#mobile-back-btn");
      await tab.waitFor(`document.querySelector('#app-shell')?.dataset?.mobileView === 'list'`, 5000);
      await tab.click("#mobile-tools-btn");
      await tab.waitFor(`Boolean(document.querySelector('#prompt-store-skills-section'))`, 6000);

      const storeOverflow = await tab.evalJs<{ scrollW: number; winW: number }>(
        `({ scrollW: document.documentElement.scrollWidth, winW: window.innerWidth })`
      );
      assert.ok(
        storeOverflow.scrollW <= storeOverflow.winW + 1,
        `Mobile prompt store section must not overflow (${storeOverflow.scrollW} > ${storeOverflow.winW})`
      );

      await tab.click(
        `#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-pill-btn.is-primary`
      );
      await ws.waitUntil(
        () => (ws.store.readSettings().installedPromptSkills || []).includes("daily-briefing"),
        4000,
        "mobile installed prompt store skill"
      );
      const removeDailyBriefing = `#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-pill-btn.is-danger-text`;
      await tab.waitFor(`Boolean(document.querySelector(${JSON.stringify(removeDailyBriefing)}))`, 4000);
      await tab.click(removeDailyBriefing);
      await tab.waitFor(
        `Boolean(document.querySelector('#prompt-store-skills-section .skill-remove-confirm button.is-danger'))`,
        4000
      );
      await tab.click("#prompt-store-skills-section .skill-remove-confirm button.is-danger");
      await ws.waitUntil(
        () => !(ws.store.readSettings().installedPromptSkills || []).includes("daily-briefing"),
        4000,
        "mobile uninstalled prompt store skill"
      );
      await tab.click("#close-apps-modal-btn");
      await tab.waitFor(`document.querySelector('#apps-modal-backdrop')?.hidden`, 4000);

      setEvidence("mobileTrackAB", {
        vaultId,
        popoverOverflow,
        vaultModalOverflow,
        storeOverflow,
      });
    },
    { getChrome: () => chrome }
  );
});
