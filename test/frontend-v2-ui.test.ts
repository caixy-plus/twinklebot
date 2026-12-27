import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  PROJECT_ROOT,
  readWebSourceTs,
  renderAppHtml,
  renderFullAppHtml,
} from "./helpers/react-test-helpers.js";
import { ZH_CN_MESSAGES } from "../src/shared/i18n.js";
import {
  clampRemoteViewportPan,
  computeFocusViewportForAnchor,
  computeFocusZoomScale,
  cycleNextZoomPreset,
} from "../src/shared/computer-status.js";

const html = renderFullAppHtml();
const appJs = readWebSourceTs();
const styleCss = fs.readFileSync(path.join(PROJECT_ROOT, "public", "style.css"), "utf8");

test("public/index.html + React App contain all v2.0 UI elements (onboarding, models tab, account switcher, cloud modal)", () => {
  const requiredSelectors = [
    'id="onboarding-overlay"',
    'id="onboarding-provider-type"',
    'id="onboarding-api-key"',
    'id="onboarding-base-url"',
    'id="onboarding-models-input"',
    'id="onboarding-test-btn"',
    'id="onboarding-tier-fast"',
    'id="onboarding-tier-medium"',
    'id="onboarding-tier-advanced"',
    'id="onboarding-submit-btn"',
    'data-settings-tab="models"',
    'data-settings-pane="models"',
    'id="tier-fast-select"',
    'id="tier-medium-select"',
    'id="tier-advanced-select"',
    'id="providers-list"',
    'id="provider-form"',
    'id="account-list-section"',
    'id="add-cloud-account-btn"',
    'id="cloud-account-modal"',
    'id="cloud-account-url-input"',
    'id="cloud-account-name-input"',
    'id="cloud-account-token-input"',
    'id="save-cloud-account-btn"',
    'data-provider-preset="gemini"',
    'data-provider-preset="openai"',
    'data-provider-preset="deepseek"',
    'data-provider-preset="openai-compatible"',
    'id="cancel-vault-item-btn"',
  ];

  for (const token of requiredSelectors) {
    assert.ok(html.includes(token), `Rendered UI missing ${token}`);
  }

  for (const removedToken of [
    'value="vertex"',
    'id="onboarding-vertex-project"',
    'id="onboarding-vertex-location"',
    'id="provider-vertex-project-input"',
    'id="provider-vertex-location-input"',
  ]) {
    assert.equal(html.includes(removedToken), false, `Legacy Vertex UI field must be removed: ${removedToken}`);
  }
});

test("React web bundle implements v2.0 account switching, onboarding, multi-provider pricing, admin pin/delete lock, and Bot Computer state machine", () => {
  assert.ok(appJs.includes('from "/accounts-store.js"'), "must import /accounts-store.js");
  assert.ok(appJs.includes("async function switchAccount("), "must define switchAccount");
  assert.ok(appJs.includes("/api/system/role"), "switchAccount must toggle /api/system/role");
  assert.ok(appJs.includes("/api/providers/test"), "must wire provider connection test");
  assert.ok(appJs.includes("/api/onboarding/complete"), "must wire onboarding completion");
  assert.ok(appJs.includes("PRESET_BOT_COMPUTER_INIT_PROMPT"), "must define PRESET_BOT_COMPUTER_INIT_PROMPT");
  assert.ok(appJs.includes('compState === "uncreated"'), "must handle uncreated Bot Computer state");
  assert.ok(appJs.includes(".isAdmin"), "must bind pinned slot and RBAC checks to session.isAdmin");
  assert.ok(appJs.includes("gpt-4o") && appJs.includes("deepseek-chat"), "CLIENT_MODEL_RATES must cover OpenAI and DeepSeek models");

  // Context menu declaratively hides pin for all bots and hides delete for admin bot
  const adminCtxHtml = renderAppHtml({
    sessions: [{ id: "adm-1", title: "Admin", isAdmin: true }],
    openPopover: "ctx-menu",
    sidebarContextMenu: { x: 10, y: 10, sessionId: "adm-1" },
  });
  assert.match(adminCtxHtml, /data-ctx-action="pin"\s+hidden=""/);
  assert.match(adminCtxHtml, /data-ctx-action="delete"\s+hidden=""/);

  const normalCtxHtml = renderAppHtml({
    sessions: [{ id: "bot-2", title: "Worker", isAdmin: false }],
    openPopover: "ctx-menu",
    sidebarContextMenu: { x: 10, y: 10, sessionId: "bot-2" },
  });
  assert.match(normalCtxHtml, /data-ctx-action="pin"\s+hidden=""/);
  assert.doesNotMatch(normalCtxHtml, /data-ctx-action="delete"\s+hidden=""/);
  assert.doesNotMatch(normalCtxHtml, /data-ctx-action="unread"/);
  assert.doesNotMatch(normalCtxHtml, /data-ctx-action="mute"/);

  const shortcutsBlock = styleCss.match(/\.shortcuts-help-dialog\s*\{[^}]+\}/)?.[0] || "";
  assert.match(shortcutsBlock, /background:\s*var\(--bg-modal\)/);
  assert.equal(styleCss.includes("--bg-surface"), false);

  // Bot Computer click must jump to Admin Bot and dispatch preset prompt when uncreated
  assert.match(appJs, /handleBotComputerCardActivate/);
  assert.match(appJs, /selectSession\(adminBot\.id\)/);

  // Bot Computer status card must reflect computerStatus.online rather than defaulting idle local sessions to 休眠中
  assert.ok(appJs.includes("isCompOnline"), "RightInspector must check computerStatus?.online");
  assert.ok(appJs.includes("computer-sleep-zz"), "RightInspector must toggle sleep indicator based on online state");
  assert.ok(
    !html.includes('id="computer-card-status" class="computer-card-sub">休眠中</div>'),
    "initial HTML should not hardcode 休眠中 before status probe"
  );

  // Bot Computer fullscreen overlay must stay strictly view-only until takeover is requested
  assert.ok(
    styleCss.includes('.bot-screen-overlay[data-takeover="false"] .novnc-frame') &&
      styleCss.includes("pointer-events: none"),
    "style.css must disable pointer events on .novnc-frame when not in takeover mode"
  );
  assert.ok(
    !appJs.includes('url.searchParams.set("view_only", "0")'),
    "BotComputerOverlay must not hardcode view_only=0 unconditionally"
  );
  assert.ok(
    appJs.includes("view_only") &&
      appJs.includes("computer.viewOnly") &&
      ZH_CN_MESSAGES["computer.viewOnly"] === "仅观看",
    "BotComputerOverlay must toggle view_only based on takeover mode and display 仅观看 when read-only"
  );
});

test("public/style.css includes styles for v2.0 onboarding, provider cards, account list, and computer state badges", () => {
  for (const cls of [
    ".onboarding-overlay",
    ".provider-card",
    ".account-switch-item",
    ".computer-card[data-computer-state=",
  ]) {
    assert.ok(styleCss.includes(cls), `public/style.css missing ${cls}`);
  }
});

test("chat renderer hides auto context_compressed divider banners from chat UI", () => {
  assert.ok(!appJs.includes("上下文已自动压缩"), "context_compressed notice must not render in chat UI");
});

test("context compression settings UI exposes window percentage slider and removes 6 complex knobs", () => {
  assert.ok(html.includes('id="setting-ctx-compress-percent"'));
  assert.ok(html.includes('id="ctx-compress-percent-label"'));
  for (const legacyId of [
    "setting-ctx-compress-strategy",
    "setting-ctx-compress-max-steps",
    "setting-ctx-compress-max-chars",
    "setting-ctx-compress-keep-turns",
    "setting-ctx-compress-keep-screens",
    "setting-ctx-compress-tool-chars",
  ]) {
    assert.ok(!html.includes(legacyId), `legacy control ${legacyId} must be removed`);
  }
});

test("settings modal scroll stability avoids nested GPU RenderPass clipping and defers async DOM mutations until scrollend", () => {
  const settingsModalBlock = styleCss.match(/\.settings-modal\s*\{[^}]+\}/)?.[0] || "";
  assert.ok(settingsModalBlock.length > 0, ".settings-modal CSS block must exist");
  assert.ok(
    !settingsModalBlock.includes("translateZ(0)"),
    ".settings-modal must not force a nested rounded-corner transform RenderSurface over .settings-content"
  );

  const settingsContentBlock = styleCss.match(/\.settings-content\s*\{[^}]+\}/)?.[0] || "";
  assert.ok(
    settingsContentBlock.includes("contain: layout style paint"),
    ".settings-content must isolate layout/style/paint reflows during scroll"
  );

  const usageActiveContentBlock =
    styleCss.match(/\.settings-content\.is-usage-pane-active\s*\{[^}]+\}/)?.[0] || "";
  assert.match(
    usageActiveContentBlock,
    /padding:\s*0\s*;/,
    ".settings-content.is-usage-pane-active must clear outer padding on desktop so Usage does not double-pad"
  );

  assert.ok(
    styleCss.includes(".app-shell:has(.modal-backdrop:not([hidden])) .stage-header"),
    "style.css must suspend underlying backdrop-filter layers while a modal is open"
  );

  assert.ok(
    appJs.includes("runWhenSettingsScrollIdle"),
    "actions/SettingsModal must defer background refresh renders while scrolling"
  );
  assert.ok(
    appJs.includes("scrollend"),
    "actions/SettingsModal must listen for scrollend (with fallback) to flush deferred renders"
  );
  assert.match(
    styleCss,
    /--compact-sidebar-w:\s*92px\s*;/,
    "collapsed sidebar width must leave symmetric padding around macOS traffic-light buttons"
  );
  assert.ok(
    !styleCss.includes("78px minmax"),
    "collapsed sidebar grid rules must use --compact-sidebar-w instead of tight 78px"
  );
  assert.match(
    styleCss,
    /\.private-skills-list\s*>\s*\.skills-empty\s*\{\s*padding:\s*12px 15px\s*;\s*\}/,
    ".private-skills-list empty state must align with 12px 15px settings card padding"
  );
  assert.ok(
    styleCss.includes("@layer reset, tokens, base, primitives, layout, features, utilities, mobile;"),
    "public/style.css must declare cascade layer order"
  );
  const mobileCss = fs.readFileSync(path.join(PROJECT_ROOT, "public", "mobile.css"), "utf8");
  assert.ok(
    mobileCss.includes("@layer reset, tokens, base, primitives, layout, features, utilities, mobile;"),
    "public/mobile.css must declare matching cascade layer order"
  );
  const desktopImportantCount = (styleCss.match(/!important/g) || []).length;
  const mobileImportantCount = (mobileCss.match(/!important/g) || []).length;
  assert.ok(
    desktopImportantCount <= 10,
    `desktop style.css !important budget exceeded (${desktopImportantCount} > 10)`
  );
  assert.ok(
    mobileImportantCount <= 55,
    `mobile.css !important budget exceeded (${mobileImportantCount} > 55)`
  );
  const composerPillBlock = styleCss.match(/\.composer-pill\s*\{[^}]+\}/)?.[0] || "";
  assert.match(composerPillBlock, /background:\s*var\(--bg-popover\)/);
  assert.match(composerPillBlock, /border-radius:\s*26px/);
  const sidebarFooterBlock = styleCss.match(/\.sidebar-footer\s*\{[^}]+\}/)?.[0] || "";
  assert.equal(sidebarFooterBlock.includes("border-top:"), false);

  assert.match(settingsModalBlock, /max-width:\s*min\(1080px,\s*calc\(100vw - 48px\)\)/);
  assert.match(settingsModalBlock, /height:\s*min\(calc\(100dvh - 124px\),\s*840px\)/);
  assert.match(settingsModalBlock, /grid-template-columns:\s*204px\s+minmax\(0,\s*1fr\)/);
  assert.match(settingsContentBlock, /overflow-x:\s*hidden/);
  assert.match(settingsContentBlock, /min-width:\s*0/);
  assert.ok(
    styleCss.includes(".settings-inline-editor select:not(.sr-only)"),
    "inline editor select styling must not override hidden .sr-only select dimensions"
  );
  assert.equal(
    appJs.includes("is-continuous-scroll"),
    false,
    "SettingsModal desktop tabs must use per-tab isolated scroll containers rather than stacking all panes"
  );
  assert.ok(
    styleCss.includes(".settings-content.is-usage-pane-active"),
    "usage tab must retain its dedicated isolated vertical scroll layout"
  );
  assert.ok(
    styleCss.includes(".max-steps-card") && appJs.includes("max-steps-continue-btn"),
    "ChatStage must render actionable .max-steps-card with continue button on step limit"
  );
});

test("remote Bot Computer viewport helpers and noVNC proxy script implement OPPO-style zoom, clamping, and takeover confirmation", () => {
  // 1. Focus zoom scaling: portrait phones zoom up for readability, desktop monitors stay 1x
  assert.equal(computeFocusZoomScale({ frameWidth: 960, isPortrait: false }), 1);
  const portraitZoom = computeFocusZoomScale({ frameWidth: 370, isPortrait: true });
  assert.ok(portraitZoom >= 1.85 && portraitZoom <= 2.35, `unexpected portrait zoom: ${portraitZoom}`);
  const landscapeMobZoom = computeFocusZoomScale({ frameWidth: 520, isPortrait: false });
  assert.ok(landscapeMobZoom >= 1.45 && landscapeMobZoom <= 1.8, `unexpected mobile landscape zoom: ${landscapeMobZoom}`);

  // 2. Focus anchor calculation + boundary clamping
  const center = computeFocusViewportForAnchor({
    anchor: { nx: 0.5, ny: 0.5 },
    zoom: 2,
    stageWidth: 370,
    stageHeight: 460,
    frameWidth: 370,
    frameHeight: 231,
  });
  assert.deepEqual(center, { zoom: 2, panX: 0, panY: 0 });

  const topLeftEdge = computeFocusViewportForAnchor({
    anchor: { nx: 0, ny: 0 },
    zoom: 2,
    stageWidth: 370,
    stageHeight: 460,
    frameWidth: 370,
    frameHeight: 231,
  });
  assert.equal(topLeftEdge.zoom, 2);
  assert.equal(topLeftEdge.panX, 185);
  assert.equal(topLeftEdge.panY, 1);

  const bottomRightEdge = computeFocusViewportForAnchor({
    anchor: { nx: 1, ny: 1 },
    zoom: 2,
    stageWidth: 370,
    stageHeight: 460,
    frameWidth: 370,
    frameHeight: 231,
  });
  assert.equal(bottomRightEdge.panX, -185);
  assert.equal(bottomRightEdge.panY, -1);

  assert.deepEqual(
    clampRemoteViewportPan({
      zoom: 1,
      panX: 120,
      panY: -80,
      stageWidth: 370,
      stageHeight: 460,
      frameWidth: 370,
      frameHeight: 231,
    }),
    { zoom: 1, panX: 0, panY: 0 }
  );

  // 3. Preset zoom cycling
  assert.equal(cycleNextZoomPreset(1), 1.8);
  assert.equal(cycleNextZoomPreset(1.8), 2.4);
  assert.equal(cycleNextZoomPreset(2.4), 1);

  // 4. Proxy script & overlay wiring
  const staticTs = fs.readFileSync(path.join(PROJECT_ROOT, "src", "server", "static.ts"), "utf8");
  assert.ok(staticTs.includes("twinklebot:vnc_tap") && staticTs.includes("twinklebot:vnc_pinch"));
  assert.ok(appJs.includes("screen-takeover-confirm") && appJs.includes("screen-zoom-btn"));
});

test("no visible native <select>, native alert/confirm/prompt, or unguarded HTML5 validation remains in UI components", () => {
  const walkTsx = (dir: string): string[] => {
    const out: string[] = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walkTsx(full));
      else if (ent.isFile() && ent.name.endsWith(".tsx")) out.push(full);
    }
    return out;
  };
  const files = walkTsx(path.join(PROJECT_ROOT, "src", "web", "components"));
  const badSelects: string[] = [];
  const nativePopups: string[] = [];
  for (const file of files) {
    const rel = path.relative(PROJECT_ROOT, file);
    const src = fs.readFileSync(file, "utf8");
    if (/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(src)) {
      nativePopups.push(rel);
    }
    if (rel === path.join("src", "web", "components", "common", "AppSelect.tsx")) continue;
    for (const m of src.matchAll(/<select\b[\s\S]*?>/g)) {
      if (!/className="sr-only"/.test(m[0])) {
        badSelects.push(`${rel}: ${m[0].slice(0, 80)}`);
      }
    }
  }
  assert.deepEqual(badSelects, [], `Visible native <select> elements must use <AppSelect>: ${badSelects.join("; ")}`);
  assert.deepEqual(nativePopups, [], `Native alert/confirm/prompt calls are disallowed: ${nativePopups.join("; ")}`);

  // AppSelect UI styles & CSS !important budget integrity
  const mobileCss = fs.readFileSync(path.join(PROJECT_ROOT, "public", "mobile.css"), "utf8");
  assert.ok(styleCss.includes(".app-select-sheet") && styleCss.includes(".app-select-popover"));
  assert.ok(mobileCss.includes(".app-select-sheet"));
  const desktopImportantCount = (styleCss.match(/!important/g) || []).length;
  const mobileImportantCount = (mobileCss.match(/!important/g) || []).length;
  assert.ok(desktopImportantCount <= 10, `desktop !important budget exceeded: ${desktopImportantCount}`);
  assert.ok(mobileImportantCount <= 55, `mobile !important budget exceeded: ${mobileImportantCount}`);
});

test("desktop pane transitions are opt-in and suppressed during window resize, with memoized top-level panes", () => {
  assert.equal(
    /\.app-shell:not\(\.is-resizing\)\s*\{[^}]*transition:\s*grid-template-columns/.test(styleCss),
    false,
    ".app-shell must not run grid-template-columns transition unconditionally on window resize"
  );
  assert.match(
    styleCss,
    /\.app-shell\.is-pane-animating:not\(\.is-resizing\):not\(\.is-window-resizing\)\s*\{[^}]*transition:\s*grid-template-columns/
  );
  assert.match(
    styleCss,
    /@media\s*\(max-width:\s*919px\)\s*\{[\s\S]*?\.app-shell\.is-pane-animating:not\(\.is-resizing\):not\(\.is-window-resizing\)\s+\.inspector-right\s*\{[^}]*transition:\s*transform/
  );
  const narrowMediaStart = styleCss.indexOf("@media (max-width: 919px)");
  assert.ok(narrowMediaStart >= 0, "narrow desktop @media (max-width: 919px) block must exist");
  const narrowInspectorBlock =
    styleCss.slice(narrowMediaStart).match(/\.inspector-right\s*\{[^}]*\}/)?.[0] || "";
  assert.equal(
    narrowInspectorBlock.includes("transition:"),
    false,
    "narrow-screen .inspector-right must not apply unconditional transform/opacity transition during resize"
  );

  const appTsx = fs.readFileSync(
    path.join(PROJECT_ROOT, "src", "web", "components", "App.tsx"),
    "utf8"
  );
  assert.ok(appTsx.includes("memo(LeftSidebar)"));
  assert.ok(appTsx.includes("memo(ChatStage)"));
  assert.ok(appTsx.includes("memo(RightInspector)"));
});
