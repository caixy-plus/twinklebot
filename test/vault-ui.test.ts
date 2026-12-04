import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  PROJECT_ROOT,
  readWebSourceTs,
  renderAppHtml,
  renderFullAppHtml,
  ssr,
} from "./helpers/react-test-helpers.js";

const VAULT_CAP_DIAGNOSTICS = {
  apiCapabilities: ["core-v1", "vault-patch-v1", "vault-secret-v1", "vault-inline-v1"],
};

const LEGACY_DIAGNOSTICS = {
  apiCapabilities: ["core-v1", "vault-patch-v1", "vault-secret-v1"],
};

test("secure composer dialog defaults to a masked secret field and collapsed options", () => {
  const html = renderAppHtml({
    diagnostics: VAULT_CAP_DIAGNOSTICS,
    openPopover: "vault",
  });
  assert.match(html, /<dialog[^>]*id="composer-vault-popover"[^>]*aria-modal="true"/);
  assert.match(html, /<dialog[^>]*id="composer-vault-popover"[^>]*aria-labelledby="composer-vault-title"/);
  assert.match(html, /<h2[^>]*id="composer-vault-title"[^>]*>安全输入<\/h2>/);
  assert.match(html, /<button[^>]*id="composer-vault-close-btn"[^>]*aria-label="关闭"/);
  assert.match(html, /id="composer-vault-secret-input"[^>]*type="password"[^>]*placeholder="请输入密码\/密钥"/);
  assert.match(html, /id="composer-vault-more-btn"[^>]*aria-expanded="false"/);
  assert.match(html, /id="composer-vault-advanced-options"[^>]*hidden=""/);
  assert.match(html, /id="composer-vault-cancel-btn"[^>]*>取消<\/button>/);
  assert.match(html, /id="composer-vault-submit-btn"[^>]*>插入<\/button>/);
  assert.match(html, /id="composer-vault-submit-btn"[^>]*disabled=""/);
});

test("ComposerVaultPopover & Composer gate strictly on vault-inline-v1 and preserve manual-only entry", () => {
  const unsupportedHtml = renderAppHtml({
    diagnostics: LEGACY_DIAGNOSTICS,
    openPopover: "vault",
  });
  assert.equal(
    unsupportedHtml.includes('id="composer-vault-btn"'),
    false,
    "composer-vault-btn must not render when vault-inline-v1 is missing"
  );
  assert.equal(
    unsupportedHtml.includes('id="composer-vault-popover"'),
    false,
    "composer-vault-popover must not render when vault-inline-v1 is missing"
  );

  const nullDiagHtml = renderAppHtml({
    diagnostics: null,
    openPopover: "vault",
  });
  assert.equal(
    nullDiagHtml.includes('id="composer-vault-btn"'),
    false,
    "composer-vault-btn must fail closed when diagnostics is null"
  );

  const supportedClosedHtml = renderAppHtml({
    diagnostics: VAULT_CAP_DIAGNOSTICS,
    openPopover: null,
  });
  assert.ok(supportedClosedHtml.includes('id="composer-vault-btn"'));
  assert.ok(supportedClosedHtml.includes('id="composer-vault-popover"'));
  assert.match(supportedClosedHtml, /id="composer-vault-popover"[^>]*hidden=""/);

  const supportedOpenHtml = renderAppHtml({
    diagnostics: VAULT_CAP_DIAGNOSTICS,
    openPopover: "vault",
    vaultItems: [
      {
        id: "sec_exist1",
        kind: "api_key",
        category: "credential",
        status: "staging",
        title: "OpenAI Staging Key",
        subtitle: "Dev",
        envVarName: "OPENAI_API_KEY",
        notes: "",
        hasPassword: true,
        hasSecret: true,
        secretMask: "••••8f2a",
        extraFieldKeys: ["org_id"],
      },
    ],
  });
  assert.doesNotMatch(supportedOpenHtml, /id="composer-vault-popover"[^>]*hidden=""/);
  assert.ok(supportedOpenHtml.includes('id="composer-vault-secret-input"'));
  assert.ok(supportedOpenHtml.includes('id="composer-vault-stage-checkbox"'));
  assert.ok(supportedOpenHtml.includes('data-vault-kind="ssh_key"'));
  assert.ok(supportedOpenHtml.includes("OpenAI Staging Key"));
  assert.ok(supportedOpenHtml.includes("OPENAI_API_KEY"));
  assert.ok(supportedOpenHtml.includes(".org_id"));

  const webSrc = readWebSourceTs();
  assert.ok(
    webSrc.includes('hasConnectedNodeCapability("vault-inline-v1"'),
    "frontend must gate on vault-inline-v1"
  );
  // Ensure no auto-detection heuristics auto-open vault popover on typing
  assert.equal(
    /onChange[\s\S]{0,200}sk-|AKIA|ghp_/.test(webSrc),
    false,
    "composer must remain strictly manual-triggered without key auto-guessing"
  );
});

test("insertTextAtComposerCursor splices handle at exact range and stageVaultItem/createActiveVaultItemFromComposer keep plaintext out of composerText", async () => {
  ssr.resetStoreForTest({
    composerText: "Use  to call the API",
    vaultItems: [],
  });
  const spliced = ssr.insertTextAtComposerCursor("{{vault:sec_abc123}}", {
    start: 4,
    end: 4,
  });
  assert.equal(spliced.nextText, "Use {{vault:sec_abc123}} to call the API");
  assert.equal(spliced.nextCursor, 4 + "{{vault:sec_abc123}}".length);
  assert.equal(ssr.getState().composerText, "Use {{vault:sec_abc123}} to call the API");

  // Range replacement
  const replaced = ssr.spliceTextAtRange("hello secret world", "{{vault:sec_xyz}}", {
    start: 6,
    end: 12,
  });
  assert.equal(replaced.nextText, "hello {{vault:sec_xyz}} world");

  // Mock fetch for stageVaultItem and createActiveVaultItemFromComposer
  const origFetch = globalThis.fetch;
  const requests: Array<{ url: string; method: string; body: any }> = [];
  try {
    globalThis.fetch = (async (url: string, init?: any) => {
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url: String(url), method: init?.method || "GET", body: parsedBody });
      if (String(url).endsWith("/api/vault/stage")) {
        return new Response(
          JSON.stringify({
            id: "sec_staged1",
            kind: "api_key",
            category: "credential",
            status: "staging",
            title: "Staging Token",
            envVarName: "STAGING_TOKEN",
            hasPassword: true,
            hasSecret: true,
            item: {
              id: "sec_staged1",
              kind: "api_key",
              category: "credential",
              status: "staging",
              title: "Staging Token",
              envVarName: "STAGING_TOKEN",
              hasPassword: true,
              hasSecret: true,
            },
            token: "{{vault:sec_staged1}}",
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }
      if (String(url).endsWith("/api/vault") && init?.method === "POST") {
        return new Response(
          JSON.stringify({
            id: "sec_active1",
            kind: "token",
            category: "credential",
            status: "active",
            title: parsedBody.title,
            hasPassword: true,
            hasSecret: true,
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;

    const secretRaw = "sk-test-plaintext-99887766";
    const staged = await ssr.stageVaultItem({
      kind: "api_key",
      title: "Staging Token",
      secretValue: secretRaw,
    });
    assert.equal(staged.token, "{{vault:sec_staged1}}");
    assert.equal(requests[0].body.status, "staging");
    assert.equal(requests[0].body.origin, "composer_inline");

    // Insert returned token and confirm composerText NEVER holds plaintext secret
    ssr.resetStoreForTest({ composerText: "Run curl with " });
    ssr.insertTextAtComposerCursor(staged.token);
    assert.equal(ssr.getState().composerText, "Run curl with {{vault:sec_staged1}}");
    assert.equal(ssr.getState().composerText.includes(secretRaw), false);

    // Unchecked staging checkbox -> POST /api/vault with auto-generated title if omitted
    const created = await ssr.createActiveVaultItemFromComposer({
      kind: "token",
      secretValue: secretRaw,
    });
    assert.equal(created.token, "{{vault:sec_active1}}");
    assert.equal(requests[2].body.status, "active");
    assert.equal(requests[2].body.origin, "composer_inline");
    assert.ok(String(requests[2].body.title || "").length > 0);
  } finally {
    ssr.setState({ accountEpoch: 8 });
    ssr.disconnectRealtimeTransport();
    ssr.clearNetworkMonitorTimers();
    globalThis.fetch = origFetch;
  }
});

test("useGlobalShortcuts separates Cmd/Ctrl+Shift+K from Cmd/Ctrl+K and Escape closes vault popover without clearing replyTarget or modals", () => {
  let searchOpened = 0;
  const actions = {
    openPaletteSearch: () => {
      searchOpened += 1;
      ssr.setState({ searchModalOpen: true });
    },
    toggleCompactSidebar: () => {},
    toggleInspector: () => {},
  };

  // 1. Unsupported capability: Cmd+Shift+K does NOT open vault AND does NOT open search palette
  ssr.resetStoreForTest({
    diagnostics: LEGACY_DIAGNOSTICS,
    openPopover: null,
    searchModalOpen: false,
  });
  let prevented = false;
  const handledLegacy = ssr.handleGlobalShortcutKeyDown(
    {
      key: "K",
      metaKey: true,
      shiftKey: true,
      preventDefault: () => {
        prevented = true;
      },
    },
    actions
  );
  assert.equal(handledLegacy, true);
  assert.equal(prevented, true);
  assert.equal(searchOpened, 0);
  assert.equal(ssr.getState().searchModalOpen, false);
  assert.equal(ssr.getState().openPopover, null);

  // 2. Supported capability: Cmd+Shift+K toggles vault popover open & closed without opening search
  ssr.resetStoreForTest({
    diagnostics: VAULT_CAP_DIAGNOSTICS,
    openPopover: null,
    searchModalOpen: false,
  });
  ssr.handleGlobalShortcutKeyDown(
    { key: "k", metaKey: true, shiftKey: true, preventDefault: () => {} },
    actions
  );
  assert.equal(ssr.getState().openPopover, "vault");
  assert.equal(searchOpened, 0);

  // Escape closes ONLY vault popover and preserves replyTarget & settingsModal
  ssr.setState({
    replyTarget: { seq: 1, author: "Twinkle", botId: null, snippet: "keep me" },
    settingsModal: {
      open: true,
      tab: "general",
      standaloneBotSessionId: null,
      openNewMemoryOnMount: false,
    },
  });
  ssr.handleGlobalShortcutKeyDown({ key: "Escape" }, actions);
  assert.equal(ssr.getState().openPopover, null);
  assert.ok(ssr.getState().replyTarget, "Escape on vault popover must preserve replyTarget");
  assert.equal(
    ssr.getState().settingsModal.open,
    true,
    "Escape on vault popover must not close underlying modal"
  );

  // Ctrl+Shift+K also toggles vault
  ssr.handleGlobalShortcutKeyDown(
    { key: "K", ctrlKey: true, shiftKey: true, preventDefault: () => {} },
    actions
  );
  assert.equal(ssr.getState().openPopover, "vault");

  // Second Ctrl+Shift+K toggles vault closed
  ssr.handleGlobalShortcutKeyDown(
    { key: "k", ctrlKey: true, shiftKey: true, preventDefault: () => {} },
    actions
  );
  assert.equal(ssr.getState().openPopover, null);

  // Cmd+K (without Shift) opens Search Palette
  ssr.handleGlobalShortcutKeyDown(
    { key: "k", metaKey: true, shiftKey: false, preventDefault: () => {} },
    actions
  );
  assert.equal(searchOpened, 1);
  assert.equal(ssr.getState().searchModalOpen, true);
});

test("tokenizeInlineMarkdown & MarkdownRenderer render vault capsules while keeping code blocks, inline backticks, and escaped handles literal", () => {
  const proseTokens = ssr.tokenizeInlineMarkdown(
    "Use {{vault:sec_1}} and {{vault:sec_2.api_key}} in _italic_ prose"
  );
  const capsules = proseTokens.filter((t) => t.type === "vault_capsule");
  assert.equal(capsules.length, 2);
  assert.equal(capsules[0].vaultId, "sec_1");
  assert.equal(capsules[0].field, "");
  assert.equal(capsules[1].vaultId, "sec_2");
  assert.equal(capsules[1].field, "api_key");
  // Underscore inside .api_key must not trigger <em>
  const emTokens = proseTokens.filter((t) => t.type === "em");
  assert.equal(emTokens.length, 1);
  assert.equal(emTokens[0].text, "italic");

  // Inline code & escaped syntax stay literal
  const literalTokens = ssr.tokenizeInlineMarkdown(
    "Code `{{vault:sec_1}}` and escaped \\{{vault:sec_1}}"
  );
  assert.equal(
    literalTokens.some((t) => t.type === "vault_capsule"),
    false,
    "inline backticks and escaped handles must not become vault_capsule tokens"
  );
  assert.ok(literalTokens.some((t) => t.type === "code" && t.text === "{{vault:sec_1}}"));

  // SSR rendering with vaultItems populated
  ssr.resetStoreForTest({
    vaultItems: [
      {
        id: "sec_stage_1",
        kind: "api_key",
        category: "credential",
        status: "staging",
        title: "Anthropic Staging",
        subtitle: "",
        hasPassword: true,
        hasSecret: true,
      },
      {
        id: "sec_act_2",
        kind: "token",
        category: "credential",
        status: "active",
        title: "GitHub PAT",
        subtitle: "",
        hasPassword: true,
        hasSecret: true,
      },
    ],
  });

  const msgHtml = ssr.renderStreamItemToStaticMarkup(
    {
      kind: "message",
      id: "m1",
      seq: 1,
      isUser: true,
      text: "Check {{vault:sec_stage_1}} and {{vault:sec_act_2.token_val}} and {{vault:sec_missing}}",
    },
    {
      vaultItems: ssr.getState().vaultItems,
    }
  );
  assert.ok(msgHtml.includes('class="vault-capsule-pill is-staging"'));
  assert.ok(msgHtml.includes('data-vault-id="sec_stage_1"'));
  assert.ok(msgHtml.includes("Anthropic Staging"));
  assert.ok(msgHtml.includes("暂存"));

  assert.ok(msgHtml.includes('class="vault-capsule-pill is-active"'));
  assert.ok(msgHtml.includes('data-vault-id="sec_act_2"'));
  assert.ok(msgHtml.includes('data-vault-field="token_val"'));
  assert.ok(msgHtml.includes("GitHub PAT"));
  assert.ok(msgHtml.includes(".token_val"));
  assert.ok(msgHtml.includes("保险箱"));

  assert.ok(msgHtml.includes('class="vault-capsule-pill is-active is-missing"'));
  assert.ok(msgHtml.includes("未知凭据"));

  // Fenced code blocks & inline code stay raw in MarkdownRenderer
  const fencedHtml = ssr.renderMarkdownToStaticMarkup(
    "```bash\necho {{vault:sec_stage_1}}\n```\n\nInline `{{vault:sec_act_2}}` and \\{{vault:sec_stage_1}}"
  );
  assert.equal(
    fencedHtml.includes("vault-capsule-pill"),
    false,
    "fenced code blocks, inline code, and escaped handles must render literally"
  );
  assert.ok(fencedHtml.includes("{{vault:sec_stage_1}}"));
  assert.ok(fencedHtml.includes("{{vault:sec_act_2}}"));
});

test("session_redacted updates streamItems in-place and strictly preserves running turn state", async () => {
  const pendingApproval = {
    kind: "approval" as const,
    id: "appr-1",
    callId: "call-1",
    name: "run_shell",
    args: { command: "echo ok" },
    resolved: false,
  };
  const runningTrace = [
    {
      kind: "tool" as const,
      id: "tr-1",
      callId: "call-0",
      name: "vault_manage",
      argSummary: "capture_secret",
      argsJson: "{}",
      at: 1700000000,
      status: "ok" as const,
      summaryText: "captured",
    },
  ];
  const renderedSeqs = new Set([1, 2]);

  ssr.resetStoreForTest({
    activeSessionId: "sess-1",
    sessionStatus: "running",
    activeMap: { "sess-1": "running" },
    liveThinkingSummary: "正在保存密钥并继续执行",
    queuedCount: 2,
    traceItems: runningTrace,
    renderedSeqs,
    streamItems: [
      {
        kind: "message",
        id: "msg-1",
        seq: 1,
        isUser: true,
        text: "我的 key 是 sk-live-secret-12345678",
      },
      pendingApproval,
      {
        kind: "message",
        id: "msg-2",
        seq: 2,
        isUser: false,
        text: "收到，正在处理",
      },
    ],
  });

  // 1) Pure state transition with direct events
  const redactedState = ssr.applySessionRedactedToState(ssr.getState(), "sess-1", {
    events: [
      { seq: 1, type: "user_message", text: "我的 key 是 {{vault:sec_cap1}}" },
      { seq: 2, type: "answer", text: "收到，已保存为 {{vault:sec_cap1}}" },
    ],
  });
  assert.equal(redactedState.streamItems[0].text, "我的 key 是 {{vault:sec_cap1}}");
  assert.equal(redactedState.streamItems[1], pendingApproval);
  assert.equal(redactedState.streamItems[2].text, "收到，已保存为 {{vault:sec_cap1}}");
  assert.equal(redactedState.sessionStatus, "running");
  assert.deepEqual(redactedState.activeMap, { "sess-1": "running" });
  assert.equal(redactedState.liveThinkingSummary, "正在保存密钥并继续执行");
  assert.equal(redactedState.queuedCount, 2);
  assert.deepEqual(redactedState.traceItems, runningTrace);
  assert.equal(redactedState.renderedSeqs.has(1), true);
  assert.equal(redactedState.renderedSeqs.has(2), true);

  // 2) Realtime session_redacted without inline events fetches /api/sessions/:id + refreshes vault when vaultItemId present
  const origFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];
  try {
    globalThis.fetch = (async (url: string) => {
      fetchedUrls.push(String(url));
      if (String(url).includes("/api/sessions/sess-1")) {
        return new Response(
          JSON.stringify({
            session: { id: "sess-1", title: "Twinkle" },
            events: [
              { seq: 1, type: "user_message", text: "我的 key 是 {{vault:sec_cap2}}" },
              { seq: 2, type: "answer", text: "收到，正在处理" },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (String(url).includes("/api/vault")) {
        return new Response(
          JSON.stringify({
            items: [{ id: "sec_cap2", kind: "api_key", status: "staging", title: "Captured Key" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("{}", { status: 200 });
    }) as any;

    ssr.handleRealtimePayload({
      type: "session_redacted",
      sessionId: "sess-1",
      vaultItemId: "sec_cap2",
      token: "{{vault:sec_cap2}}",
    });
    await new Promise((r) => setTimeout(r, 40));

    assert.ok(fetchedUrls.some((u) => u.includes("/api/sessions/sess-1")));
    assert.ok(fetchedUrls.some((u) => u.includes("/api/vault")));
    const st = ssr.getState();
    assert.equal((st.streamItems[0] as any).text, "我的 key 是 {{vault:sec_cap2}}");
    assert.equal(st.sessionStatus, "running");
    assert.equal(st.liveThinkingSummary, "正在保存密钥并继续执行");
    assert.equal(st.queuedCount, 2);
    assert.equal(st.traceItems.length, 1);
    assert.equal((st.streamItems[1] as any).resolved, false);
  } finally {
    ssr.setState({ accountEpoch: 8 });
    ssr.disconnectRealtimeTransport();
    ssr.clearNetworkMonitorTimers();
    globalThis.fetch = origFetch;
  }
});

test("SettingsModal renders Vault Staging tab, badges, actions, and preserves all P2-SET-06 selectors", () => {
  const stagingItem = {
    id: "sec_stg1",
    kind: "api_key",
    category: "credential",
    status: "staging",
    title: "Temp Anthropic Key",
    subtitle: "For testing",
    envVarName: "ANTHROPIC_API_KEY",
    notes: "Staging note",
    hasPassword: true,
    hasSecret: true,
    secretMask: "••••1234",
  };
  const activeItem = {
    id: "sec_act1",
    kind: "login",
    category: "credential",
    status: "active",
    title: "内网GitLab账号",
    subtitle: "dev@example.com",
    hasPassword: true,
    hasSecret: true,
    secretMask: "••••9999",
  };

  // 1) With vault-inline-v1 supported & staging tab active
  const stagingHtml = renderFullAppHtml({
    diagnostics: VAULT_CAP_DIAGNOSTICS,
    settingsModal: {
      open: true,
      tab: "vault",
      standaloneBotSessionId: null,
      openNewMemoryOnMount: false,
    },
    vaultTab: "staging",
    vaultItems: [stagingItem, activeItem],
  });
  assert.ok(stagingHtml.includes('data-vault-tab="staging"'));
  assert.ok(stagingHtml.includes('data-vault-tab="api_key"'));
  assert.ok(stagingHtml.includes('data-vault-staging-nav-badge="true"'));
  assert.ok(stagingHtml.includes('class="vault-staging-badge"'));
  assert.ok(stagingHtml.includes('id="vault-clear-staging-btn"'));
  assert.ok(stagingHtml.includes('id="vault-kind-filter"'));
  assert.ok(stagingHtml.includes('data-vault-promote="sec_stg1"'));
  assert.ok(stagingHtml.includes('data-vault-copy-handle="sec_stg1"'));
  assert.ok(stagingHtml.includes('data-vault-copy-secret="sec_stg1"'));
  assert.ok(stagingHtml.includes("Temp Anthropic Key"));
  assert.ok(stagingHtml.includes("ANTHROPIC_API_KEY"));
  const vaultListSlice = stagingHtml.slice(
    stagingHtml.indexOf('id="vault-items-list"'),
    stagingHtml.indexOf('class="vault-footnote"')
  );
  assert.ok(vaultListSlice.includes("Temp Anthropic Key"));
  assert.equal(
    vaultListSlice.includes("内网GitLab账号"),
    false,
    "staging tab should hide active items inside #vault-items-list"
  );

  // 2) Backward-compatibility selectors required by P2-SET-06 & frontend-v2-ui
  const allHtml = renderFullAppHtml({
    diagnostics: VAULT_CAP_DIAGNOSTICS,
    settingsModal: {
      open: true,
      tab: "vault",
      standaloneBotSessionId: null,
      openNewMemoryOnMount: false,
    },
    vaultTab: "all",
    vaultItems: [stagingItem, activeItem],
  });
  for (const sel of [
    'id="vault-new-item-btn"',
    'id="vault-new-form"',
    'id="vault-cat-input"',
    'value="contact"',
    'value="credential"',
    'value="login"',
    'id="vault-title-input"',
    'id="vault-sub-input"',
    'id="vault-password-input"',
    'id="cancel-vault-item-btn"',
    'id="save-vault-item-btn"',
    'id="vault-search-input"',
    'id="vault-items-list"',
    'id="vault-kind-input"',
    'id="vault-env-input"',
    'id="vault-notes-input"',
  ]) {
    assert.ok(allHtml.includes(sel), `missing required vault selector ${sel}`);
  }
  // #vault-items-list > div direct child contract + '编辑' button text
  assert.match(allHtml, /id="vault-items-list"[^>]*>(?:<!--.*?-->|\s|<div class="settings-divider"><\/div>)*<div class="vault-item-block"/);
  assert.ok(allHtml.includes("查看 / 编辑"));

  // 3) Legacy diagnostics hides vault-inline-v1 enhancements cleanly
  const legacyHtml = renderFullAppHtml({
    diagnostics: LEGACY_DIAGNOSTICS,
    settingsModal: {
      open: true,
      tab: "vault",
      standaloneBotSessionId: null,
      openNewMemoryOnMount: false,
    },
    vaultTab: "all",
    vaultItems: [activeItem],
  });
  assert.equal(legacyHtml.includes('data-vault-tab="staging"'), false);
  assert.equal(legacyHtml.includes('id="vault-kind-input"'), false);
  assert.ok(legacyHtml.includes('id="vault-cat-input"'));
  assert.ok(legacyHtml.includes("查看 / 编辑"));

  // 4) openVaultItemInSettings deep-link selects staging tab for staging items and all for active items
  ssr.resetStoreForTest({
    vaultItems: [stagingItem, activeItem],
  });
  ssr.openVaultItemInSettings("sec_stg1");
  assert.equal(ssr.getState().settingsModal.open, true);
  assert.equal(ssr.getState().settingsModal.tab, "vault");
  assert.equal(ssr.getState().vaultTab, "staging");
  assert.equal(ssr.getState().selectedVaultItemId, "sec_stg1");

  ssr.openVaultItemInSettings("sec_act1");
  assert.equal(ssr.getState().vaultTab, "all");
  assert.equal(ssr.getState().selectedVaultItemId, "sec_act1");
});

test("reloadWorkspaceForActiveAccount hydrates vaultItems on online workspace boot", async () => {
  ssr.resetStoreForTest({
    accountEpoch: 7,
    vaultItems: [],
  });
  const origFetch = globalThis.fetch;
  const fetchedUrls: string[] = [];
  try {
    globalThis.fetch = (async (url: string) => {
      const u = String(url);
      fetchedUrls.push(u);
      if (u.endsWith("/api/config")) {
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/api/settings")) {
        return new Response(JSON.stringify({ language: "zh-CN" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (u.endsWith("/api/sessions")) {
        return new Response(
          JSON.stringify({
            sessions: [{ id: "bot-1", title: "Twinkle", isAdmin: true }],
            activeSessions: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.includes("/api/sessions/bot-1")) {
        return new Response(
          JSON.stringify({
            session: { id: "bot-1", title: "Twinkle", isAdmin: true },
            events: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (u.endsWith("/api/vault")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "sec_boot1",
                kind: "api_key",
                category: "credential",
                status: "staging",
                title: "Boot Hydrated Key",
                hasPassword: true,
                hasSecret: true,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ items: [], schedules: [], hosts: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as any;

    await ssr.reloadWorkspaceForActiveAccount(7);
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(
      fetchedUrls.some((u) => u.endsWith("/api/vault")),
      "online reloadWorkspaceForActiveAccount must hydrate /api/vault"
    );
    assert.equal(ssr.getState().vaultItems[0]?.id, "sec_boot1");
  } finally {
    ssr.setState({ accountEpoch: 8 });
    ssr.disconnectRealtimeTransport();
    ssr.clearNetworkMonitorTimers();
    globalThis.fetch = origFetch;
  }
});

test("SettingsModal selectedVaultItemId deep-link is one-shot and does not re-open on save or snap vaultKindFilter back", () => {
  const stagingItem = {
    id: "sec_dl1",
    kind: "api_key",
    category: "credential",
    status: "staging",
    title: "DeepLink Key",
  };
  const otherItem = {
    id: "sec_dl2",
    kind: "login",
    category: "login",
    status: "active",
    title: "Other Login",
  };

  // 1. Initial deep-link switches tab & filter and returns target once
  const first = ssr.resolveVaultDeepLinkTransition({
    open: true,
    activeTab: "vault",
    selectedVaultItemId: "sec_dl1",
    handledVaultItemId: null,
    vaultItems: [stagingItem, otherItem],
    vaultTab: "login",
    vaultKindFilter: "login",
  });
  assert.equal(first.resetHandled, false);
  assert.equal(first.nextHandledId, "sec_dl1");
  assert.equal(first.target?.id, "sec_dl1");
  assert.deepEqual(first.statePatch, { vaultTab: "staging", vaultKindFilter: "all" });

  // 2. Subsequent vaultItems refresh or manual filter change while handledVaultItemId matches must NOT re-open or reset filter
  const afterFilterChange = ssr.resolveVaultDeepLinkTransition({
    open: true,
    activeTab: "vault",
    selectedVaultItemId: "sec_dl1",
    handledVaultItemId: first.nextHandledId,
    vaultItems: [{ ...stagingItem }, { ...otherItem }],
    vaultTab: "staging",
    vaultKindFilter: "ssh_key",
  });
  assert.equal(afterFilterChange.target, null);
  assert.equal(afterFilterChange.statePatch, null);

  // 3. Clearing selectedVaultItemId (on Save / Cancel / Collapse / + New / Filter change) resets handled state
  const afterClear = ssr.resolveVaultDeepLinkTransition({
    open: true,
    activeTab: "vault",
    selectedVaultItemId: null,
    handledVaultItemId: first.nextHandledId,
    vaultItems: [{ ...stagingItem }, { ...otherItem }],
    vaultTab: "all",
    vaultKindFilter: "login",
  });
  assert.equal(afterClear.resetHandled, true);
  assert.equal(afterClear.nextHandledId, null);
  assert.equal(afterClear.target, null);

  // 4. Subsequent fresh deep-link to the same item works again
  const secondOpen = ssr.resolveVaultDeepLinkTransition({
    open: true,
    activeTab: "vault",
    selectedVaultItemId: "sec_dl1",
    handledVaultItemId: afterClear.nextHandledId,
    vaultItems: [stagingItem, otherItem],
    vaultTab: "all",
    vaultKindFilter: "all",
  });
  assert.equal(secondOpen.target?.id, "sec_dl1");

  // 5. Source wiring checks in SettingsModal.tsx
  const settingsSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, "src", "web", "components", "modals", "SettingsModal.tsx"),
    "utf8"
  );
  assert.ok(settingsSrc.includes("handledSelectedVaultRef"));
  assert.match(
    settingsSrc,
    /\}, \[settingsModal\.open, activeTab, selectedVaultItemId, vaultItems\]\);/
  );
  assert.ok(settingsSrc.includes('setState({ vaultTab: vKey, selectedVaultItemId: null })'));
  assert.ok(settingsSrc.includes('setState({ vaultKindFilter: e.target.value as any, selectedVaultItemId: null })'));
});

test("SettingsModal revealVaultSecretForEditor returns boolean, preserves vaultPasswordTouched, and aborts extraFields mutation on reveal error", async () => {
  // 1. Null editingVaultId returns false
  const noId = await ssr.revealVaultSecretForEditor({
    editingVaultId: null,
    vaultPasswordTouched: false,
    revealFn: async () => ({ secretValue: "x" }),
    setVaultPassword: () => {},
    setVaultPasswordVisible: () => {},
    setVaultExtraFields: () => {},
    setVaultExtraFieldsRevealed: () => {},
    setVaultRevealing: () => {},
    onError: () => {},
  });
  assert.equal(noId, false);

  // 2. Successful reveal preserves unsaved user password when vaultPasswordTouched === true
  let passwordState = "unsaved-user-edit";
  let extraRows: Array<{ key: string; value: string }> = [];
  let extraRevealed = false;
  let visibleState = false;
  const revealingTrace: boolean[] = [];

  const okTouched = await ssr.revealVaultSecretForEditor({
    editingVaultId: "sec_1",
    vaultPasswordTouched: true,
    revealFn: async () => ({
      secretValue: "server-secret",
      extraFields: { org_id: "org_42" },
    }),
    setVaultPassword: (v) => {
      passwordState = v;
    },
    setVaultPasswordVisible: (v) => {
      visibleState = v;
    },
    setVaultExtraFields: (rows) => {
      extraRows = rows;
    },
    setVaultExtraFieldsRevealed: (v) => {
      extraRevealed = v;
    },
    setVaultRevealing: (v) => {
      revealingTrace.push(v);
    },
    onError: () => {
      assert.fail("should not invoke onError on success");
    },
  });
  assert.equal(okTouched, true);
  assert.equal(passwordState, "unsaved-user-edit", "must not overwrite touched password");
  assert.equal(visibleState, true);
  assert.deepEqual(extraRows, [{ key: "org_id", value: "org_42" }]);
  assert.equal(extraRevealed, true);
  assert.deepEqual(revealingTrace, [true, false]);

  // 3. Successful reveal populates password when vaultPasswordTouched === false
  let untouchedPassword = "";
  const okUntouched = await ssr.revealVaultSecretForEditor({
    editingVaultId: "sec_1",
    vaultPasswordTouched: false,
    revealFn: async () => ({ secretValue: "server-secret" }),
    setVaultPassword: (v) => {
      untouchedPassword = v;
    },
    setVaultPasswordVisible: () => {},
    setVaultExtraFields: () => {},
    setVaultExtraFieldsRevealed: () => {},
    setVaultRevealing: () => {},
    onError: () => {},
  });
  assert.equal(okUntouched, true);
  assert.equal(untouchedPassword, "server-secret");

  // 4. Failed reveal returns false, leaves extraFieldsRevealed false, and clears revealing flag
  let errorCalled = false;
  let failedRevealedFlag = false;
  const failedTrace: boolean[] = [];
  const failed = await ssr.revealVaultSecretForEditor({
    editingVaultId: "sec_1",
    vaultPasswordTouched: false,
    revealFn: async () => {
      throw new Error("500 reveal failed");
    },
    setVaultPassword: () => {
      assert.fail("must not set password on reveal error");
    },
    setVaultPasswordVisible: () => {
      assert.fail("must not toggle visibility on reveal error");
    },
    setVaultExtraFields: () => {
      assert.fail("must not overwrite extraFields on reveal error");
    },
    setVaultExtraFieldsRevealed: (v) => {
      failedRevealedFlag = v;
    },
    setVaultRevealing: (v) => {
      failedTrace.push(v);
    },
    onError: () => {
      errorCalled = true;
    },
  });
  assert.equal(failed, false);
  assert.equal(errorCalled, true);
  assert.equal(failedRevealedFlag, false);
  assert.deepEqual(failedTrace, [true, false]);

  // 5. Verify both Add and Remove extra-field handlers abort if reveal returns false
  const settingsSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, "src", "web", "components", "modals", "SettingsModal.tsx"),
    "utf8"
  );
  const abortMatches = settingsSrc.match(
    /if \(editingVaultId && !vaultExtraFieldsRevealed\) \{\s*const ok = await revealEditingVaultSecret\(\);\s*if \(!ok\) return;\s*\}/g
  );
  assert.equal(
    abortMatches?.length,
    2,
    "both add and remove extra-field handlers must abort when revealEditingVaultSecret returns false"
  );
});

test("ComposerVaultPopover resets tab/search on close, isolates Escape, and guards Enter during IME composition", () => {
  // 1. IME & Enter behavior checks
  assert.equal(
    ssr.shouldSubmitComposerVaultOnEnter(
      { key: "Enter", nativeEvent: { isComposing: true }, timeStamp: 500 },
      "api_key",
      null
    ),
    false,
    "must ignore Enter while nativeEvent.isComposing is true"
  );
  assert.equal(
    ssr.shouldSubmitComposerVaultOnEnter(
      { key: "Enter", keyCode: 229, timeStamp: 500 },
      "api_key",
      null
    ),
    false,
    "must ignore Enter with IME keyCode 229"
  );
  assert.equal(
    ssr.shouldSubmitComposerVaultOnEnter(
      { key: "Enter", timeStamp: 1020 },
      "api_key",
      1000
    ),
    false,
    "must ignore Enter immediately following compositionend"
  );
  assert.equal(
    ssr.shouldSubmitComposerVaultOnEnter(
      { key: "Enter", shiftKey: true, timeStamp: 2000 },
      "api_key",
      1000
    ),
    false,
    "must ignore Shift+Enter"
  );
  assert.equal(
    ssr.shouldSubmitComposerVaultOnEnter(
      { key: "Enter", timeStamp: 2000 },
      "ssh_key",
      1000
    ),
    false,
    "must ignore Enter on multiline ssh_key textarea"
  );
  assert.equal(
    ssr.shouldSubmitComposerVaultOnEnter(
      { key: "Enter", timeStamp: 2000 },
      "api_key",
      1000
    ),
    true,
    "normal Enter outside IME composition should submit"
  );

  // 2. Source checks for !open tab/search reset, Escape isolation, and IME guard
  const popoverSrc = fs.readFileSync(
    path.join(PROJECT_ROOT, "src", "web", "components", "chat", "ComposerVaultPopover.tsx"),
    "utf8"
  );
  assert.match(
    popoverSrc,
    /if \(!open\) \{[\s\S]*?setTab\("new"\);[\s\S]*?setSearchQuery\(""\);[\s\S]*?setSecretValue\(""\);/
  );
  assert.match(
    popoverSrc,
    /id="composer-vault-popover"[\s\S]*?onKeyDown=\{\(e\) => \{[\s\S]*?e\.key === "Escape"[\s\S]*?e\.stopPropagation\(\);[\s\S]*?onClose\(\);/
  );
  assert.ok(popoverSrc.includes("!(e.nativeEvent as any)?.isComposing"));
  assert.ok(popoverSrc.includes("e.keyCode !== 229"));
});

test("Composer handleComposerEscapeKey closes open vault popover before clearing replyTarget/quotes", () => {
  const reply = { seq: 4, author: "Twinkle", botId: null, snippet: "keep reply" };
  ssr.resetStoreForTest({
    openPopover: "vault",
    replyTarget: reply,
    replyQuote: "keep quote",
    pendingQuotes: ["q1"],
  });

  let prevented = false;
  let stopped = false;
  const handledVault = ssr.handleComposerEscapeKey({
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => {
      stopped = true;
    },
  });
  assert.equal(handledVault, true);
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(ssr.getState().openPopover, null);
  assert.deepEqual(ssr.getState().replyTarget, reply);
  assert.equal(ssr.getState().replyQuote, "keep quote");
  assert.deepEqual(ssr.getState().pendingQuotes, ["q1"]);

  // Second Escape (vault now closed) clears replyTarget & quotes
  const handledReply = ssr.handleComposerEscapeKey();
  assert.equal(handledReply, true);
  assert.equal(ssr.getState().replyTarget, null);
  assert.equal(ssr.getState().replyQuote, null);
  assert.deepEqual(ssr.getState().pendingQuotes, []);
});
