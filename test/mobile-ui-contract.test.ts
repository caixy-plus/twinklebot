import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  PROJECT_ROOT,
  readWebSourceTs,
  renderFullAppHtml,
} from "./helpers/react-test-helpers.js";
import { ZH_CN_MESSAGES, type I18nKey } from "../src/shared/i18n.js";

test("public/index.html, React App & mobile.css provide 2-level stack navigation, Bottom Sheets, and preserve forbidden-string rules", () => {
  const html = renderFullAppHtml();
  const mobileCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/mobile.css"), "utf8");

  assert.ok(html.includes("viewport-fit=cover"));
  assert.ok(html.includes('href="./mobile.css') || html.includes('href="/mobile.css'));
  for (const id of [
    "mobile-back-btn",
    "mobile-inspector-btn",
    "mobile-search-input",
    "mobile-tools-btn",
    "mobile-settings-btn",
    "mobile-new-bot-btn",
    "mobile-node-switcher-card",
    "mobile-node-sheet",
    "mobile-lan-scan-btn",
    "mobile-lan-list",
    "mobile-cloud-list",
    "mobile-pair-modal",
    "mobile-pair-code-input",
    "mobile-lan-offline-modal",
    "mobile-bot-editor-sheet",
    "mobile-bot-name-input",
    "mobile-bot-save-btn",
    "mobile-inspector-sheet",
    "mobile-settings-sheet",
    "mobile-settings-more-row",
    "mobile-settings-modal-back-btn",
    "mobile-apps-back-btn",
    "mobile-host-control-card",
    "mobile-host-status-badge",
    "mobile-cloud-hosts-list",
    "mobile-lan-manual-ip-input",
    "mobile-lan-manual-pair-btn",
    "desktop-pairing-modal",
    "desktop-pairing-code-display",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }

  assert.ok(mobileCss.includes("env(safe-area-inset-top)"));
  assert.ok(mobileCss.includes("env(safe-area-inset-bottom)"));
  assert.ok(mobileCss.includes("@media (max-width: 768px)"));
  assert.ok(mobileCss.includes(".mobile-sheet.is-open"));
  assert.ok(mobileCss.includes("@keyframes mobileMsgEnter"));
  assert.ok(mobileCss.includes("z-index: 400"));

  const renderedHtml = html.replace(/<!--[\s\S]*?-->/g, "");
  for (const bad of ["Grok Bot", "管理订阅", "1Password", "连接应用", "语音通话", "经此电脑转发流量"]) {
    assert.equal(renderedHtml.includes(bad), false, `forbidden mobile placeholder found in rendered HTML: ${bad}`);
  }

  const mobileUiJs = fs.readFileSync(path.join(PROJECT_ROOT, "src/web/mobile-ui.ts"), "utf8");
  const appJs = readWebSourceTs();
  const styleCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/style.css"), "utf8");
  assert.ok(mobileUiJs.includes("onKeyboardOpen"), "initKeyboardViewportSync must notify onKeyboardOpen");
  assert.ok(appJs.includes("scrollChatStreamToBottom"), "app must scroll chat stream to bottom when keyboard opens");
  assert.ok(appJs.includes("syncBotScreenLandscapeState"), "app must toggle landscape desktop mode only for Bot screen");
  assert.ok(mobileCss.includes('data-landscape-desktop="true"'), "mobile.css must define landscape fullscreen desktop mode");
  assert.match(styleCss, /\.live-activity-row\s*\{[^}]*align-self:\s*flex-start/s, "thinking bubble must align left");

  assert.ok(html.includes('data-mobile-inspector-tab="activity"'));
  assert.ok(html.includes('data-mobile-inspector-tab="library"'));
  assert.equal(html.includes('data-mobile-inspector-tab="computer"'), false);
  assert.ok(html.includes('class="mobile-node-card-left"'));
  assert.ok(mobileCss.includes(".mobile-node-card-left"));
  assert.ok(mobileCss.includes("#mobile-active-node-name"));

  // Mobile Settings sheet removes timezone/computer/skills rows, groups primary items together, and pins standalone 关于 card to bottom
  assert.equal(html.includes('id="mobile-auto-timezone-toggle"'), false);
  assert.equal(html.includes('id="mobile-timezone-value"'), false);
  assert.equal(html.includes('id="mobile-settings-computer-row"'), false);
  assert.equal(html.includes('id="mobile-settings-skills-row"'), false);
  assert.equal(html.includes('<div class="mobile-section-caption">Bot</div>'), false);
  assert.equal(html.includes('<div class="mobile-section-caption">更多</div>'), false);
  const moreIdx = html.indexOf('id="mobile-settings-more-row"');
  const aboutCardIdx = html.indexOf('class="mobile-grouped-card mobile-settings-about-card"');
  const aboutIdx = html.indexOf('id="mobile-settings-about-row"');
  assert.ok(
    moreIdx > 0 && aboutCardIdx > moreIdx && aboutIdx > aboutCardIdx,
    "更多设置 must sit inside main grouped card above standalone bottom-pinned 关于 card"
  );
  assert.match(mobileCss, /#mobile-settings-sheet\s+\.mobile-settings-about-card\s*\{[^}]*margin-top:\s*auto/);
  assert.ok(html.includes("更多设置"));

  // Chat navigation keeps its back button. Mobile dialogs use the shared close control.
  assert.ok(html.includes('id="mobile-back-btn"'));
  for (const closeBtnId of [
    "mobile-inspector-close-btn",
    "mobile-settings-close-btn",
    "mobile-bot-editor-close-btn",
    "mobile-node-close-btn",
    "mobile-settings-modal-back-btn",
    "mobile-apps-back-btn",
  ]) {
    assert.match(html, new RegExp(`<button[^>]*id="${closeBtnId}"[^>]*data-dialog-close="true"`));
  }
  assert.match(mobileCss, /\.apps-modal\s+\.modal-close-btn,\s*\.settings-modal\s+\.modal-close-btn\s*\{[^}]*display:\s*none\s*!important/s);

  assert.ok(html.includes('id="mobile-apps-back-btn"') || html.includes("mobile-apps-back-btn"));
  assert.equal(appJs.includes("settings-mobile-editor-sheet"), false, "list editing must stay inline instead of opening mobile popup sheet");
  assert.equal(mobileCss.includes("settings-mobile-editor-sheet"), false);
  assert.ok(styleCss.includes(".is-inline-row-editor"), "style.css must define .is-inline-row-editor for inline row editing");
  assert.ok(appJs.includes("isEditingThisProv") && appJs.includes("isEditingThisMem") && appJs.includes("isEditingThisVault"));
  assert.ok(appJs.includes("isEditingThisSkill") && appJs.includes("isEditingThisAcct"));
  assert.ok(html.includes('id="bot-memory-modal-backdrop"') && html.includes('id="schedule-modal-backdrop"'));
  assert.equal(html.includes('id="new-bot-memory-form-card"'), false);
  assert.equal(html.includes('id="mobile-new-bot-memory-form-card"'), false);
  assert.ok(appJs.includes("editingScheduleId") && appJs.includes("botMemoryModal"));
  const webSrc = readWebSourceTs();
  assert.ok(webSrc.includes("BotMemoriesList"));
  assert.ok(webSrc.includes("SchedulesList"));
  assert.ok(webSrc.includes("LibraryItemsPanel"));
  assert.equal(appJs.includes("memDst.innerHTML = memSrc.innerHTML"), false);
  assert.equal(appJs.includes("schedDst.innerHTML = schedSrc.innerHTML"), false);
  assert.equal(appJs.includes("libDst.innerHTML = libSrc.innerHTML"), false);
});

test("Confirmation prompts use branded native <dialog> (#app-confirm-dialog) with no native window.confirm/alert/prompt", () => {
  const html = renderFullAppHtml();
  const styleCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/style.css"), "utf8");
  const mobileCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/mobile.css"), "utf8");
  const bundleJs = readWebSourceTs();

  for (const id of [
    "app-confirm-dialog",
    "app-confirm-icon",
    "app-confirm-title",
    "app-confirm-message",
    "app-confirm-detail",
    "app-confirm-cancel-btn",
    "app-confirm-ok-btn",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing #${id}`);
  }
  assert.match(html, /<dialog[^>]*id="app-confirm-dialog"[^>]*closedby="any"/s);
  assert.ok(styleCss.includes(".app-confirm-dialog"));
  assert.ok(styleCss.includes("overscroll-behavior: contain"));
  assert.ok(mobileCss.includes(".app-confirm-dialog"));
  assert.ok(html.includes('class="icon-svg clear-session-icon"'));
  assert.ok(mobileCss.includes(".clear-session-label"));
  assert.ok(mobileCss.includes(".clear-session-icon"));
  assert.ok(bundleJs.includes("showConfirmDialog"));
  assert.equal(/\bwindow\.(?:confirm|alert|prompt)\s*\(/.test(bundleJs), false, "native window.confirm/alert/prompt must not be used");
  for (const [key, title] of [
    ["sidebar.ctxClear", "清空对话记录"],
    ["sidebar.ctxDelete", "删除 Bot"],
    ["sidebar.ctxDeleteGroup", "删除群聊"],
    ["settings.provDeleteTitle", "删除模型供应商"],
    ["schedule.deleteConfirmTitle", "删除例行任务"],
    ["settings.vaultRemoveTitle", "移除保险库条目"],
    ["settings.memDeleteTitle", "删除全局记忆"],
    ["memory.deleteConfirmTitle", "删除专属记忆"],
    ["settings.permRemoveTitle", "移除权限规则"],
    ["inspector.removeMemberTitle", "移除群聊成员"],
    ["actions.removeCloudTitle", "移除云端账号"],
    ["skills.mailRemoveTitle", "移除邮箱账号"],
  ] as ReadonlyArray<[I18nKey, string]>) {
    assert.ok(
      bundleJs.includes(key) && ZH_CN_MESSAGES[key] === title,
      `missing confirmation prompt for ${title}`
    );
  }
});

test("Hardware back button minimizes or exits mobile app when already on root list view", async () => {
  const appJs = readWebSourceTs();
  assert.ok(appJs.includes("minimizeOrExitMobileApp"), "useMobileViewport must delegate root back press to minimizeOrExitMobileApp");
  assert.ok(appJs.includes("is-closing"), "animated sheet transitions must track is-closing state");
  assert.ok(appJs.includes("lanOfflineModalShown") && appJs.includes("mobile-lan-offline-modal"), "hardware back must dismiss mobile-lan-offline-modal");

  const bridgeMod = await import(pathToFileURL(path.join(PROJECT_ROOT, "public/dist/mobile-bridge.js")).href);
  const prevWindow = (globalThis as any).window;
  try {
    let minimized = 0;
    let exited = 0;
    (globalThis as any).window = {
      Capacitor: {
        Plugins: {
          App: {
            minimizeApp: async () => {
              minimized += 1;
            },
            exitApp: async () => {
              exited += 1;
            },
          },
        },
      },
    };
    assert.equal(await bridgeMod.minimizeOrExitMobileApp(), true);
    assert.equal(minimized, 1);
    assert.equal(exited, 0);

    (globalThis as any).window.Capacitor.Plugins.App.minimizeApp = async () => {
      throw new Error("unsupported");
    };
    assert.equal(await bridgeMod.minimizeOrExitMobileApp(), true);
    assert.equal(exited, 1);

    delete (globalThis as any).window.Capacitor.Plugins.App;
    assert.equal(await bridgeMod.minimizeOrExitMobileApp(), false);
  } finally {
    if (prevWindow === undefined) delete (globalThis as any).window;
    else (globalThis as any).window = prevWindow;
  }
});

test("Native status bar icons contrast with the app theme, including system appearance", async () => {
  const bridge = await import(pathToFileURL(path.join(PROJECT_ROOT, "public/dist/mobile-bridge.js")).href);
  const previousWindow = globalThis.window;
  const calls: unknown[] = [];
  let systemDark = true;
  let native = true;
  let hasNativeAppearance = true;
  const capacitor = {
    isNativePlatform: () => native,
    isPluginAvailable: (name: string) => name === "SystemBarAppearance" && hasNativeAppearance,
    Plugins: {
      SystemBarAppearance: { set: async (options: unknown) => { calls.push(options); } },
      SystemBars: { setStyle: async (options: unknown) => { calls.push(options); } },
    },
  };

  try {
    Object.assign(globalThis, {
      window: { Capacitor: capacitor, matchMedia: () => ({ matches: systemDark }) },
    });
    assert.equal(typeof bridge.syncMobileStatusBarStyle, "function");
    await bridge.syncMobileStatusBarStyle("light");
    await bridge.syncMobileStatusBarStyle("dark");
    hasNativeAppearance = false;
    await bridge.syncMobileStatusBarStyle("system");
    systemDark = false;
    await bridge.syncMobileStatusBarStyle("system");
    native = false;
    await bridge.syncMobileStatusBarStyle("dark");
    assert.deepEqual(calls, [
      { dark: false },
      { dark: true },
      { bar: "StatusBar", style: "DARK" },
      { bar: "StatusBar", style: "LIGHT" },
    ]);
  } finally {
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, "window");
    else globalThis.window = previousWindow;
  }
});

test("Mobile composer keeps keyboard open on send and pins scroll cleanly on enter and send", () => {
  const mobileCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/mobile.css"), "utf8");
  const appJs = readWebSourceTs();
  const mobileUiJs = fs.readFileSync(path.join(PROJECT_ROOT, "src/web/mobile-ui.ts"), "utf8");
  const styleCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/style.css"), "utf8");

  assert.equal(/messageInput\?\.\s*blur/.test(appJs), false, "sendUserMessage must not blur messageInput on mobile");
  assert.ok(appJs.includes("keepInputFocusedOnSend"), "sendBtn pointer/mouse handlers must retain composer focus");
  assert.ok(appJs.includes("e.preventDefault()") && appJs.includes("onPointerDown={preserveComposerFocusOnSend}"), "Composer must prevent default on both pointerdown and mousedown");
  assert.ok(appJs.includes('window.addEventListener("pointerup"') && appJs.includes('window.addEventListener("touchend"'), "useChatScrollPin must bind release listeners on window");
  assert.ok(appJs.includes("preventScroll: true"), "sendUserMessage must preserve composer focus without scroll jump");
  assert.ok(appJs.includes("selectSessionSeq"), "selectSession must ignore stale async fetches");
  assert.ok(mobileCss.includes(".event-stream:not(.is-replaying) > *"), "mobile CSS must suppress enter animation during history replay");
  assert.ok(appJs.includes("is-replaying"), "ChatStage must toggle is-replaying around replay render");
  assert.ok(appJs.includes("scrollChatStreamToBottom({ guardMs: 500, settle: true })"), "sendUserMessage must immediately snap scroll to bottom even after scrolling up");
  assert.ok(appJs.includes("scrollChatStreamToBottom({ guardMs: 450, settle: true })"), "selectSession must settle scroll at bottom after replay");
  assert.ok(appJs.includes("ResizeObserver"), "useChatScrollPin must observe eventStream resizes to keep pinned bottom intact");
  assert.ok(appJs.includes('case "user_message"') && appJs.includes("autoScrollPinned = true"), "new user_message SSE event must re-pin scroll to bottom");
  assert.equal(mobileUiJs.includes('if (shrank || document.activeElement?.id === "message-input")'), false, "minor viewport resizes must not hijack scroll when user intentionally scrolled up");

  // Soft keyboard Enter / newline + multiline auto-grow contracts
  assert.ok(
    /if\s*\(\s*isMobileViewport\(\)\s*\)\s*return/.test(appJs),
    "mobile Enter keydown must insert newline instead of submitting"
  );
  assert.match(
    appJs,
    /enterKeyHint\s*[:=]\s*\{?\s*mobileMode\s*\?\s*"enter"\s*:\s*"send"/,
    "Composer must set enterKeyHint=enter on mobile and send on desktop"
  );
  assert.ok(
    appJs.includes("syncComposerInputHeight"),
    "composer must sync multiline textarea height cleanly on input and send reset"
  );
  assert.ok(styleCss.includes("overflow-y: auto;"), ".composer-input must allow scrolling past max-height");
});

test("Desktop popover/inspector rows & mobile custom-skills/settings layouts prevent text crushing and tab overlap", () => {
  const html = renderFullAppHtml();
  const styleCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/style.css"), "utf8");
  const mobileCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/mobile.css"), "utf8");
  const appJs = readWebSourceTs();

  // 1. Account popover & inspector kv-row keep labels single-line and chevron inline
  assert.match(styleCss, /\.account-popover\s*\{[^}]*width:\s*284px/s);
  assert.match(styleCss, /\.menu-item-leading\s*\{[^}]*white-space:\s*nowrap[^}]*flex-shrink:\s*0/s);
  assert.match(styleCss, /\.kv-label\s*\{[^}]*white-space:\s*nowrap;\s*flex-shrink:\s*0/s);
  assert.ok(html.includes('class="kv-value kv-value-trailing"'));
  assert.ok(html.includes('class="kv-value-summary"'));
  assert.match(styleCss, /\.kv-value-summary\s*\{[^}]*min-width:\s*0;[^}]*text-overflow:\s*ellipsis/s);
  assert.match(
    html,
    /<span class="kv-value-summary">[\s\S]*?<\/span><span id="session-cost-badge" class="session-cost-inline"/
  );
  assert.match(styleCss, /\.session-cost-inline\s*\{[^}]*flex-shrink:\s*0;/s);

  // 2. Mobile Settings nav sits inside .settings-nav-wrap with centered active tab, left/right blur, and swipeable content
  assert.match(mobileCss, /\.settings-mobile-topbar\s*\{[^}]*display:\s*flex/s);
  assert.match(mobileCss, /\.settings-nav-wrap::before,[\s\S]*?backdrop-filter:\s*blur\(5px\)/s);
  assert.match(mobileCss, /\.settings-nav\s*\{[^}]*scroll-snap-type:\s*x\s+proximity/s);
  assert.match(mobileCss, /\.settings-nav-item\s*\{[^}]*scroll-snap-align:\s*center/s);
  assert.ok(appJs.includes("handleContentTouchStart") && appJs.includes("handleContentTouchEnd"));
  assert.match(styleCss, /\.perm-rule-chip\s*>\s*span\s*\{[^}]*min-width:\s*0;[^}]*flex:\s*1/s);
  assert.match(styleCss, /\.section-action-link\s*\{[^}]*white-space:\s*nowrap;\s*flex-shrink:\s*0/s);

  // 3. Mobile Custom Skills header count pill and cards do not collapse text vertically
  assert.match(styleCss, /\.custom-skills-count-badge\s*\{[^}]*white-space:\s*nowrap;\s*flex-shrink:\s*0/s);
  assert.match(styleCss, /\.custom-skill-slug-chip\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(styleCss, /\.custom-skill-shared-tag\s*\{[^}]*white-space:\s*nowrap/s);
  assert.match(mobileCss, /\.custom-skill-card-main\s*\{[^}]*flex-direction:\s*column\s*!important/s);
  assert.match(mobileCss, /\.custom-skill-card-actions\s*\{[^}]*width:\s*100%\s*!important/s);

  // 4. Desktop narrow-window responsiveness stays 100% pure Desktop UI and never turns into Mobile UI
  const electronMainTs = fs.readFileSync(path.join(PROJECT_ROOT, "src/electron/main.ts"), "utf8");
  const mobileUiJs = fs.readFileSync(path.join(PROJECT_ROOT, "src/web/mobile-ui.ts"), "utf8");
  const minWMatch = electronMainTs.match(/minWidth:\s*(\d+)/);
  assert.ok(minWMatch && Number(minWMatch[1]) === 560, "Electron minWidth must be 560px for split-screen desktop");
  assert.ok(
    mobileCss.includes("@media (max-width: 768px) and (hover: none) and (pointer: coarse)"),
    "mobile.css must require coarse touch pointer so shrinking desktop window never triggers mobile UI"
  );
  assert.ok(
    html.includes('id="mobile-stylesheet"') && html.includes('mLink.media = "not all"'),
    "index.html must disable mobile.css in Electron desktop shell"
  );
  assert.match(
    styleCss,
    /\.mobile-only[\s\S]*?display:\s*none\s*!important/,
    "style.css must itself hide .mobile-only elements when mobile.css is disabled in Electron"
  );
  assert.ok(
    mobileUiJs.includes("twinklebotDesktop?.isElectron") && !mobileUiJs.includes("(max-width: 768px)"),
    "isMobileViewport must always return false on desktop"
  );
  assert.ok(
    appJs.includes("syncDesktopResponsivePanes") &&
      appJs.includes("DESKTOP_INSPECTOR_COLLAPSE_W = 920") &&
      appJs.includes("DESKTOP_SIDEBAR_COMPACT_W = 720"),
    "desktop resize must auto-collapse right inspector (<920px) and compact left icon rail (<720px)"
  );
  assert.match(styleCss, /@media\s*\(max-width:\s*919px\)\s*\{[\s\S]*?\.inspector-right\s*\{[\s\S]*?position:\s*absolute/);

  // 5. Mobile .event-stream pads below floating stage header and above floating composer using --mobile-composer-bottom and horizontal safe areas
  assert.match(
    mobileCss,
    /\.event-stream\s*\{[^}]*padding:\s*calc\(var\(--stage-header-height\)\s*\+\s*10px\)\s+calc\(14px\s*\+\s*var\(--safe-right\)\)\s+calc\(var\(--mobile-composer-bottom\)\s*\+\s*10px\)\s+calc\(14px\s*\+\s*var\(--safe-left\)\)\s*!important/s
  );
  assert.equal(/\.event-stream\s*\{[^}]*padding:[^;]*--mobile-composer-bottom/s.test(mobileCss), true);
});

test("Mobile stage-header & composer-wrap share the conversation glass treatment across mobile controls", () => {
  const mobileCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/mobile.css"), "utf8");
  const webSrc = readWebSourceTs();

  assert.ok(mobileCss.includes("--glass-tint-strong:"));
  assert.ok(mobileCss.includes("--glass-pill-bg:"));
  assert.ok(mobileCss.includes("--glass-pill-border:"));
  assert.ok(mobileCss.includes("--glass-specular-top:"));
  assert.ok(mobileCss.includes("--glass-surface-gradient:"));
  assert.ok(mobileCss.includes("--glass-shadow-pill:"));
  assert.ok(mobileCss.includes("--mobile-ease-spring:"));
  assert.ok(mobileCss.includes("--safe-left: env(safe-area-inset-left, 0px)"));
  assert.ok(mobileCss.includes("--safe-right: env(safe-area-inset-right, 0px)"));
  assert.match(
    mobileCss,
    /--glass-pill-bg:\s*light-dark\(rgba\(255, 255, 255, 0\.62\), rgba\(34, 34, 40, 0\.56\)\)/
  );
  const styleCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/style.css"), "utf8");
  for (const theme of ["light", "dark"]) {
    assert.ok(styleCss.includes(`meta[name="color-scheme"][content="${theme}"]) {\n      color-scheme: ${theme};`));
  }

  assert.equal(/\.stage-header\s*\{[^}]*background:\s*var\(--bg-bar-glass\)/s.test(mobileCss), false);
  assert.equal(/\.stage-header\s*\{[^}]*border-bottom:\s*1px/s.test(mobileCss), false);
  assert.equal(/\.composer-wrap\s*\{[^}]*background:\s*var\(--bg-bar-glass\)/s.test(mobileCss), false);
  assert.equal(/\.composer-wrap\s*\{[^}]*border-top:\s*1px/s.test(mobileCss), false);

  assert.match(mobileCss, /\.stage-header\s*\{[^}]*background:\s*transparent;[^}]*border-bottom:\s*none;/s);
  assert.match(mobileCss, /\.composer-wrap\s*\{[^}]*background:\s*transparent;[^}]*border-top:\s*none;/s);
  assert.match(
    mobileCss,
    /\.stage-header::before\s*\{[^}]*backdrop-filter:\s*blur\(24px\)\s+saturate\(210%\)[^}]*mask-image:\s*linear-gradient\(to bottom,\s*#000\s+50%,\s*transparent\s+100%\)/s
  );
  assert.match(
    mobileCss,
    /\.composer-wrap::before\s*\{[^}]*backdrop-filter:\s*blur\(24px\)\s+saturate\(210%\)[^}]*mask-image:\s*linear-gradient\(to top,\s*#000\s+55%,\s*transparent\s+100%\)/s
  );

  assert.match(
    mobileCss,
    /\.mobile-circle-btn[^,{]*,\s*\.clear-session-btn,\s*\.modal-back-btn,\s*\.modal-close-btn,\s*\.stage-bot-pill[\s\S]*?\{[^}]*background:\s*var\(--glass-control-surface\)[^}]*border:\s*0\.5px\s+solid\s+var\(--glass-pill-border\)[^}]*box-shadow:\s*var\(--glass-shadow-pill\)/s
  );
  assert.match(
    mobileCss,
    /\.mobile-list-topbar\s+\.mobile-circle-btn[^,{]*,\s*\.chat-stage\s+\.mobile-circle-btn[^,{]*,\s*\.clear-session-btn,\s*\.stage-bot-pill,\s*\.mobile-search-pill,\s*\.scroll-bottom-btn[\s\S]*?\{[^}]*backdrop-filter:\s*blur\(28px\)\s+saturate\(210%\)/s
  );
  const pillBlurBlock =
    mobileCss.match(/\.mobile-list-topbar\s+\.mobile-circle-btn[\s\S]*?\}/s)?.[0] || "";
  assert.equal(pillBlurBlock.includes(".settings-pill-btn"), false, "list .settings-pill-btn must not apply backdrop-filter");
  assert.equal(pillBlurBlock.includes(".skill-pill-btn"), false, "list .skill-pill-btn must not apply backdrop-filter");
  assert.equal(pillBlurBlock.includes(".modal-back-btn"), false, "topbar .modal-back-btn must not apply backdrop-filter");
  assert.equal(pillBlurBlock.includes(".modal-close-btn"), false, "topbar .modal-close-btn must not apply backdrop-filter");
  assert.match(mobileCss, /--mobile-icon-control-size:\s*44px/);
  assert.match(
    mobileCss,
    /\.mobile-circle-btn,\s*\.clear-session-btn,\s*\.modal-back-btn,\s*\.modal-close-btn\s*\{[^}]*width:\s*var\(--mobile-icon-control-size\)[^}]*height:\s*var\(--mobile-icon-control-size\)[^}]*border-radius:\s*50%/s
  );
  const pillMatch = mobileCss.match(/\.composer-pill\s*\{[^}]*\}/s);
  assert.ok(pillMatch, "mobile.css must style .composer-pill");
  assert.ok(pillMatch[0].includes("backdrop-filter:"), ".composer-pill must include backdrop-filter");
  const radiusMatch = pillMatch[0].match(/border-radius:\s*(\d+)px/);
  assert.ok(radiusMatch && Number(radiusMatch[1]) >= 24, ".composer-pill border-radius must be >= 24px");

  // Unified page push & bottom drawer transitions (#11)
  assert.ok(mobileCss.includes("@keyframes mobilePagePush"), "fullscreen mobile modals must use unified mobilePagePush");
  assert.match(mobileCss, /\.mobile-sheet\.is-fullscreen\s+\.mobile-sheet-panel\s*\{[^}]*transform:\s*translateX\(100%\)/s);
  assert.match(mobileCss, /#settings-modal-backdrop\.is-closing\s+\.settings-modal,[\s\S]*?#apps-modal-backdrop\.is-closing\s+\.apps-modal\.skills-modal\s*\{[^}]*transform:\s*translateX\(100%\)/s);
  assert.match(mobileCss, /\.bot-exchange-sheet\s+\.exchange-sheet-panel\s*\{[^}]*transform:\s*translateY\(100%\)/s);
  assert.ok(webSrc.includes("useIsomorphicLayoutEffect"), "SettingsModal must run mobile tab slide synchronously before paint");
  assert.ok(mobileCss.includes("@media (orientation: landscape) and (max-height: 460px)"), "mobile.css must adapt landscape iPhones");
  assert.ok(webSrc.includes("is-opening"), "useAnimatedSheet must stage an opening frame before entering is-open");
  assert.ok(webSrc.includes("occludeWorkspace"), "useAnimatedSheet must coordinate workspace occlusion only when settled open");
  assert.ok(webSrc.includes("settledOccludingTokens"), "useAnimatedSheet must ref-count occluding fullscreen sheets");
  assert.ok(webSrc.includes("data-mobile-orientation") || webSrc.includes("mobileOrientation"), "mobile-ui must track mobile orientation on viewport sync");

  assert.match(
    mobileCss,
    /@supports\s+not\s+\(\(backdrop-filter:\s*blur\(1px\)\)\s+or\s+\(-webkit-backdrop-filter:\s*blur\(1px\)\)\)\s*\{[\s\S]*?rgba\(255,\s*255,\s*255,\s*0\.92\)[\s\S]*?rgba\(28,\s*28,\s*30,\s*0\.92\)[^}]*--glass-control-surface:\s*var\(--glass-pill-bg\)/
  );
});

test("Mobile topbar consolidates actions into #mobile-more-popover and prevents status text wrapping", () => {
  const html = renderFullAppHtml();
  const mobileCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/mobile.css"), "utf8");
  const bundleJs = readWebSourceTs();

  assert.ok(html.includes('id="mobile-more-popover"'));
  assert.ok(html.includes('data-mobile-more-action="inspector"'));
  assert.ok(html.includes('data-mobile-more-action="clear"'));
  assert.ok(html.includes('data-mobile-more-action="delete"'));
  assert.ok(html.includes("能力与电脑面板"));
  assert.ok(html.includes("清空会话"));
  assert.ok(html.includes("删除 Bot"));
  assert.ok(html.includes('id="clear-session-btn"'));

  assert.match(mobileCss, /#clear-session-btn,[\s\S]*?display:\s*none\s*!important/);
  assert.match(mobileCss, /\.stage-bot-pill\s*\{[^}]*max-width:\s*calc\(100vw\s*-\s*84px(?:\s*-\s*var\(--safe-left\)\s*-\s*var\(--safe-right\))?\)/s);
  assert.match(mobileCss, /\.status-state\s*\{[^}]*white-space:\s*nowrap/s);
  assert.ok(mobileCss.includes(".mobile-more-popover"));

  assert.ok(bundleJs.includes("deleteSessionWithConfirm"));
  assert.ok(bundleJs.includes('"mobile-more"') || bundleJs.includes('"mobile-more-popover"'));
  assert.ok(bundleJs.includes('"mobile-more-popover"'));
});

test("SE3 small-screen, keyboard viewport lock, and direct-attach composer contracts stay intact", () => {
  const html = renderFullAppHtml();
  const mobileCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/mobile.css"), "utf8");
  const styleCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/style.css"), "utf8");
  const mobileUiTs = fs.readFileSync(path.join(PROJECT_ROOT, "src/web/mobile-ui.ts"), "utf8");
  const webSrc = readWebSourceTs();
  const sceneSwift = fs.readFileSync(path.join(PROJECT_ROOT, "ios/App/App/SceneDelegate.swift"), "utf8");

  assert.ok(mobileCss.includes(".mobile-sheet-panel > *:not(.mobile-inspector-scroll)"));
  assert.ok(mobileCss.includes(".mobile-sheet.is-fullscreen.is-open::before"));
  assert.ok(mobileCss.includes(".mobile-sheet-header.is-dialog-header"));
  assert.match(html, /<h2[^>]*id="mobile-bot-editor-title"[^>]*>[^<]*<\/h2><button[^>]*id="mobile-bot-editor-close-btn"/);
  assert.ok(mobileCss.includes("grid-template-columns: minmax(var(--mobile-icon-control-size), 1fr) minmax(0, auto) minmax(var(--mobile-icon-control-size), 1fr)"));
  assert.ok(mobileCss.includes(".msg-reply-anchor"));
  assert.ok(mobileCss.includes("font-size: 16px !important"));
  assert.ok(mobileCss.includes("height: 100% !important"));
  assert.ok(mobileCss.includes("var(--mobile-vv-height, 100dvh)"));
  assert.ok(mobileCss.includes(".skills-search-box"));

  assert.ok(!html.includes("composer-ops-popover"));
  assert.ok(!html.includes("slash-popover"));
  assert.ok(!styleCss.includes(".slash-cmd-row"));
  assert.ok(!webSrc.includes("renderSlashPopover"));
  assert.ok(!webSrc.includes("longPressTimer"));

  assert.ok(mobileUiTs.includes("--mobile-vv-height"));
  assert.ok(mobileUiTs.includes('shell.classList.toggle("is-keyboard-open"'));
  assert.ok(mobileUiTs.includes("window.scrollTo(0, 0)"));
  assert.ok(html.includes('id="composer-ops-btn"'));
  assert.ok(webSrc.includes("fileInputRef.current?.click()"));

  assert.ok(mobileCss.includes("-webkit-overflow-scrolling: touch"));
  assert.ok(mobileCss.includes("touch-action: pan-y"));
  assert.ok(mobileCss.includes(".session-list::after"));
  assert.ok(mobileCss.includes(".event-stream::after"));
  assert.ok(sceneSwift.includes("scrollView.alwaysBounceVertical = false"));
  assert.ok(!sceneSwift.includes("scrollView.isScrollEnabled = false"));
  assert.ok(sceneSwift.includes("scrollView.contentInsetAdjustmentBehavior = .never"));
  assert.ok(sceneSwift.includes("observe(\\.contentOffset"));
  assert.ok(sceneSwift.includes("WKAccessoryBarHider"));
  assert.ok(sceneSwift.includes("inputAccessoryView"));
  assert.ok(sceneSwift.includes("scrollView.maximumZoomScale = 1.0"));
  assert.ok(sceneSwift.includes("viewForZooming"));
  assert.ok(html.includes("maximum-scale=1"));
  assert.ok(html.includes("user-scalable=no"));
  assert.ok(mobileCss.includes("touch-action: manipulation"));
  assert.ok(mobileUiTs.includes("gesturestart"));

  // Usage & Billing pane on mobile must not stack inner 28px padding on top of .settings-content's 16px padding
  assert.match(
    mobileCss,
    /\.settings-pane\[data-settings-pane="usage"\]\s+\.vault-header-row\s*\{[^}]*padding:\s*0\s*!important/s
  );
  assert.match(
    mobileCss,
    /\.settings-pane\[data-settings-pane="usage"\]\s+#usage-main-view:not\(\[hidden\]\),[\s\S]*?padding:\s*0\s*!important/
  );

  // Mobile Bot & custom avatar editor parity with Desktop (Bot/Generate/Upload tabs + light-mode-safe selection ring + multiline persona textarea)
  for (const needle of [
    'data-mobile-avatar-tab="bot"',
    'data-mobile-avatar-tab="generate"',
    'data-mobile-avatar-tab="upload"',
    'id="mobile-bot-reset-avatar-btn"',
    'id="mobile-avatar-prompt-input"',
    'id="mobile-avatar-generate-submit"',
  ]) {
    assert.ok(html.includes(needle), `missing mobile avatar editor parity marker: ${needle}`);
  }
  assert.match(html, /<textarea[^>]*id="mobile-bot-role-input"/);
  assert.match(
    mobileCss,
    /\.mobile-color-dot\.is-active,\s*\.mobile-color-custom-wrap\.is-active\s*\{[^}]*border-color:\s*var\(--text-primary\)/s
  );
  assert.equal(mobileCss.includes("rgba(255, 255, 255, 0.7)"), false);

  // bootstrapApp must confirm OTA bundle readiness before awaiting remote/cloud account hydration
  const actionsTs = fs.readFileSync(
    path.join(PROJECT_ROOT, "src/web/services/actions.ts"),
    "utf8"
  );
  const bootStart = actionsTs.indexOf("export async function bootstrapApp");
  assert.ok(bootStart >= 0, "bootstrapApp must exist in src/web/services/actions.ts");
  const bootSlice = actionsTs.slice(bootStart);
  const confirmIdx = bootSlice.indexOf("confirmBootedWebBundleReady(");
  const loadAcctsIdx = bootSlice.indexOf("await loadAccountsDirectory(");
  const switchAcctIdx = bootSlice.indexOf("await switchAccount(");
  assert.ok(
    confirmIdx > 0 && loadAcctsIdx > confirmIdx && switchAcctIdx > confirmIdx,
    "confirmBootedWebBundleReady must run before awaiting loadAccountsDirectory/switchAccount in bootstrapApp"
  );
});

test("window traffic dots are hidden on Windows/Web and only reserved as invisible macOS Electron spacer", () => {
  const styleCss = fs.readFileSync(path.join(PROJECT_ROOT, "public/style.css"), "utf8");
  assert.match(styleCss, /\.window-traffic-dots\s*\{[^}]*display:\s*none;/s);
  assert.match(
    styleCss,
    /html\[data-electron="true"\]\[data-platform="darwin"\]\s*\.window-traffic-dots\s*\{[^}]*display:\s*flex;[^}]*visibility:\s*hidden;/s
  );
  assert.match(styleCss, /\.sidebar-top-actions\s*\{[^}]*margin-left:\s*auto;/s);
});
