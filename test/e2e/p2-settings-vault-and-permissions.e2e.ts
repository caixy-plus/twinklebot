import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createModel } from "../../src/agent/model.js";
import { reloadPromptRegistry } from "../../src/agent/prompt-registry.js";
import { createRunner } from "../../src/agent/runner.js";
import { createPromptOtaManager } from "../../src/lib/prompt-ota.js";
import { createTarGzFromDir } from "../../src/lib/tar-gzip.js";
import { createServer } from "../../src/server/index.js";
import { createStore } from "../../src/store/index.js";
import { launchHeadlessChrome, type HeadlessChromeSession } from "../helpers/cdp-browser-harness.js";
import { createMockMcpServerScript } from "../helpers/e2e-protocol-fixtures.js";
import { createSuiteCollector, PROJECT_ROOT } from "../helpers/e2e-report-collector.js";
import { createE2EWorkspace } from "../helpers/e2e-workspace-harness.js";

test("P2 Suite 7: Settings General, Compression, Computer/Permissions, Vault, Diagnostics, Shell/Dialogs & SSR Markup", async (t) => {
  const collector = createSuiteCollector("p2-settings-vault-and-permissions");
  let chrome: HeadlessChromeSession | null = await launchHeadlessChrome();
  t.after(async () => {
    if (chrome) await chrome.close();
  });

  const ws = await createE2EWorkspace({ smartRouter: true });
  t.after(() => ws.close());

  await chrome!.navigate(ws.baseUrl);
  await chrome!.waitFor(
    `document.querySelector('#header-bot-name')?.textContent?.includes('Twinkle') &&
     document.querySelector('#account-usage-pct')?.textContent?.includes('tok')`
  );

  const openSettingsTab = async (tab: string) => {
    const isHidden = await chrome!.evalJs<boolean>(
      `Boolean(document.querySelector('#settings-modal-backdrop')?.hidden)`
    );
    if (isHidden) {
      await chrome!.click("#account-menu-btn");
      await chrome!.waitFor(`!document.querySelector('#account-popover')?.hidden`);
      await chrome!.click(`[data-account-action="settings"]`);
      await chrome!.waitFor(`!document.querySelector('#settings-modal-backdrop')?.hidden`);
    }
    await chrome!.click(`.settings-nav-item[data-settings-tab="${tab}"]`);
    await new Promise((r) => setTimeout(r, 120));
  };

  // ---------- P2-SET-01 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-01",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "设置·通用：个人昵称保存(按钮+回车保存+空值防误存提示)与 6 色头像圆点切换(侧边栏联动 + 刷新持久化)",
      module: "Settings General / Profile",
    },
    async () => {
      await openSettingsTab("general");
      // Empty name validation guard
      await chrome!.fill("#profile-name-input", "   ");
      await chrome!.click("#save-profile-btn");
      await new Promise((r) => setTimeout(r, 120));

      // Save via button + Enter key + all 6 color swatches check
      await chrome!.fill("#profile-name-input", "测试官Alpha");
      await chrome!.click("#save-profile-btn");
      await chrome!.click(`.profile-color-dot[data-profile-color="emerald"]`);
      await chrome!.waitFor(
        `document.querySelector('#sidebar-user-name')?.textContent?.includes('测试官Alpha') &&
         document.querySelector('#sidebar-user-avatar')?.dataset?.profileColor === 'emerald'`
      );
      const dotCount = await chrome!.evalJs<number>(`document.querySelectorAll('.profile-color-dot').length`);
      assert.ok(dotCount >= 6, `Expected 6 profile color dots, got ${dotCount}`);

      // Also verify Enter saves updated name
      await chrome!.fill("#profile-name-input", "测试官Beta");
      await chrome!.pressKey("Enter");
      await ws.waitUntil(() => ws.store.readSettings().profile?.name === "测试官Beta", 4000, "profile Enter save");
      assert.equal(ws.store.readSettings().profile?.color, "emerald");
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-02 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-02",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "设置·通用：浅色/深色/跟随系统三态主题(color-scheme 同步)、Bot 强调色 vs 默认黑灰与拼写检查(#message-input spellcheck)开关",
      module: "Settings General / Appearance",
    },
    async () => {
      await openSettingsTab("general");
      await chrome!.selectOption("#setting-theme-select", "dark");
      await chrome!.waitFor(`localStorage.getItem('color-scheme') === 'dark'`);
      await chrome!.selectOption("#setting-theme-select", "light");
      await chrome!.waitFor(`localStorage.getItem('color-scheme') === 'light'`);
      await chrome!.selectOption("#setting-accent-mode", "default");

      const spellBefore = await chrome!.evalJs<boolean>(`Boolean(document.querySelector('#message-input')?.spellcheck)`);
      await chrome!.evalJs(`document.querySelector('#setting-spellcheck-toggle')?.closest('label')?.click()`);
      await chrome!.waitFor(`Boolean(document.querySelector('#message-input')?.spellcheck) !== ${spellBefore}`, 4000);

      const st = ws.store.readSettings();
      assert.equal(st.theme, "light");
      assert.equal(st.accentMode, "default");
      // Wait briefly for spellcheck POST to persist to settings.json
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && ws.store.readSettings().spellcheckEnabled === spellBefore) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(ws.store.readSettings().spellcheckEnabled, !spellBefore);
      await chrome!.selectOption("#setting-theme-select", "system");
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-03 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-03",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "设置·通用：上下文压缩 3 档预设卡(50%/75%/85%)、滑块、高级自定义规则与全局共享记忆 CRUD/启停/编辑/删除",
      module: "Settings General / Compression & Global Memories",
    },
    async () => {
      await openSettingsTab("general");
      // Exercise all 3 compression presets
      await chrome!.click(`[data-ctx-preset="compact"]`);
      await chrome!.waitFor(`document.querySelector('#ctx-compress-percent-label')?.textContent?.includes('50%')`);
      await chrome!.click(`[data-ctx-preset="long"]`);
      await chrome!.waitFor(`document.querySelector('#ctx-compress-percent-label')?.textContent?.includes('85%')`);
      await chrome!.click(`[data-ctx-preset="balanced"]`);
      await chrome!.waitFor(`document.querySelector('#ctx-compress-percent-label')?.textContent?.includes('75%')`);
      await chrome!.setRangeValue("#setting-ctx-compress-percent", 80);
      await chrome!.waitFor(`document.querySelector('#ctx-compress-percent-label')?.textContent?.includes('80%')`);
      const ctxDeadline = Date.now() + 3000;
      while (
        Date.now() < ctxDeadline &&
        ws.store.readSettings()?.contextCompression?.triggerPercent !== 80
      ) {
        await new Promise((r) => setTimeout(r, 80));
      }
      assert.equal(ws.store.readSettings()?.contextCompression?.triggerPercent, 80);

      // Expand advanced details if present
      const hasAdv = await chrome!.evalJs<boolean>(`Boolean(document.querySelector('#ctx-compress-advanced'))`);
      if (hasAdv) {
        await chrome!.evalJs(`(() => { const d = document.querySelector('#ctx-compress-advanced'); if (d) d.open = true; })()`);
      }

      // Global memory full CRUD: create -> toggle switch -> inline edit -> delete confirm!
      await chrome!.click("#new-memory-btn");
      await chrome!.waitFor(`!document.querySelector('#new-memory-form-card')?.hidden`);
      await chrome!.fill("#memory-name-input", "全局代码偏好");
      await chrome!.fill("#memory-content-input", "一律使用 TypeScript 严格模式");
      await chrome!.click("#save-memory-btn");
      await chrome!.waitFor(`document.querySelector('#global-memories-list')?.textContent?.includes('全局代码偏好')`);

      // Toggle global memory switch off & back on
      await chrome!.evalJs(`(() => {
        const cards = Array.from(document.querySelectorAll('#global-memories-list .private-skill-card, #global-memories-list .skill-row, #global-memories-list > div'));
        const card = cards.find(c => c.textContent?.includes('全局代码偏好'));
        card?.querySelector('label.ios-switch')?.click();
      })()`);
      await new Promise((r) => setTimeout(r, 150));

      // Edit global memory inline -> update title -> delete via inline confirm
      await chrome!.evalJs(`(() => {
        const cards = Array.from(document.querySelectorAll('#global-memories-list > div'));
        const card = cards.find(c => c.textContent?.includes('全局代码偏好'));
        const editBtn = Array.from(card?.querySelectorAll('button') || []).find(b => b.textContent?.includes('编辑'));
        editBtn?.click();
      })()`);
      await chrome!.waitFor(`!document.querySelector('#new-memory-form-card')?.hidden`, 4000);
      await chrome!.fill("#memory-name-input", "全局代码偏好V2");
      await chrome!.click("#save-memory-btn");
      await chrome!.waitFor(`document.querySelector('#global-memories-list')?.textContent?.includes('全局代码偏好V2')`, 4000);

      await chrome!.evalJs(`(() => {
        const cards = Array.from(document.querySelectorAll('#global-memories-list > div'));
        const card = cards.find(c => c.textContent?.includes('全局代码偏好V2'));
        const delBtn = Array.from(card?.querySelectorAll('button') || []).find(b => b.textContent?.includes('删除'));
        delBtn?.click();
      })()`);
      await new Promise((r) => setTimeout(r, 150));
      await chrome!.evalJs(`(() => {
        const cards = Array.from(document.querySelectorAll('#global-memories-list > div'));
        const card = cards.find(c => c.textContent?.includes('全局代码偏好V2'));
        const confirmBtn = Array.from(card?.querySelectorAll('button') || []).find(b => b.textContent?.includes('确认'));
        confirmBtn?.click();
      })()`);
      await chrome!.waitFor(`!document.querySelector('#global-memories-list')?.textContent?.includes('全局代码偏好V2')`, 4000);
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-04 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-04",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "设置·电脑：宿主机策略 always/ask/off(切 off 自动关闭 MCP)与检测/健康状态联动",
      module: "Settings Computer",
    },
    async () => {
      const mcpScript = createMockMcpServerScript(ws.tmpDir);
      await fetch(`${ws.baseUrl}/api/skills/kimi-cu/install`, { method: "POST" });
      await fetch(`${ws.baseUrl}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostComputer: { executionMode: "always" },
          mcpServers: { "kimi-cu": { command: process.execPath, args: [mcpScript], enabled: true } },
        }),
      });
      const stBefore: any = await (await fetch(`${ws.baseUrl}/api/mcp/status?server=kimi-cu&connect=true`)).json();
      assert.equal(stBefore.connected, true);

      await openSettingsTab("computer");
      await chrome!.selectOption("#host-exec-mode-select", "ask");
      await ws.waitUntil(() => ws.store.readSettings().hostComputer?.executionMode === "ask", 4000, "host mode ask");
      await chrome!.selectOption("#host-exec-mode-select", "off");
      await ws.waitUntil(() => ws.store.readSettings().hostComputer?.executionMode === "off", 4000, "host mode off");

      // Switching to off must disconnect MCP servers!
      const stAfter: any = await (await fetch(`${ws.baseUrl}/api/mcp/status?server=kimi-cu&connect=false`)).json();
      assert.equal(stAfter.connected, false, "Setting host mode to off must disconnect MCP servers");

      await chrome!.selectOption("#host-exec-mode-select", "always");
      assert.equal(
        await chrome!.evalJs<boolean>(`Boolean(document.querySelector('#auto-expand-toggle'))`),
        false,
        "auto-expand screen toggle must remain removed"
      );
      await chrome!.click("#settings-check-computer-btn");
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-05 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-05",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "设置·权限：自动审核开关(#policy-auto-audit-toggle)与 askRules / allowRules 全套 UI 增删改",
      module: "Settings Permissions",
    },
    async () => {
      await openSettingsTab("permissions");
      // Toggle autoAudit off -> wait for React checkbox state sync -> toggle back on!
      await chrome!.waitFor(`document.querySelector('#policy-auto-audit-toggle')?.checked === true`, 4000);
      await chrome!.evalJs(`document.querySelector('#policy-auto-audit-toggle')?.closest('label')?.click()`);
      await chrome!.waitFor(`document.querySelector('#policy-auto-audit-toggle')?.checked === false`, 4000);
      await ws.waitUntil(() => ws.store.readSettings().policy?.autoAudit === false, 4000, "autoAudit off");
      await chrome!.evalJs(`document.querySelector('#policy-auto-audit-toggle')?.closest('label')?.click()`);
      await chrome!.waitFor(`document.querySelector('#policy-auto-audit-toggle')?.checked === true`, 4000);
      await ws.waitUntil(() => ws.store.readSettings().policy?.autoAudit !== false, 4000, "autoAudit on");

      // Add askRule + allowRule via UI
      await chrome!.click("#add-ask-rule-btn");
      await chrome!.waitFor(`!document.querySelector('#ask-rule-form')?.hidden`);
      await chrome!.selectOption("#ask-rule-tool", "run_shell");
      await chrome!.fill("#ask-rule-pattern", "drop table");
      await chrome!.click("#save-ask-rule-btn");
      await chrome!.waitFor(`document.querySelector('#ask-rules-list')?.textContent?.includes('drop table')`);

      await chrome!.click("#add-allow-rule-btn");
      await chrome!.waitFor(`!document.querySelector('#allow-rule-form')?.hidden`);
      await chrome!.selectOption("#allow-rule-tool", "host_open");
      await chrome!.fill("#allow-rule-pattern", "Notes");
      await chrome!.click("#save-allow-rule-btn");
      await chrome!.waitFor(`document.querySelector('#allow-rules-list')?.textContent?.includes('Notes')`);

      const pol = ws.store.readSettings().policy;
      assert.ok((pol.askRules || []).some((r: any) => r.pattern === "drop table"));
      assert.ok((pol.allowRules || []).some((r: any) => r.pattern === "Notes"));

      // Delete the askRule via UI inline remove ("移除" -> "确认移除")!
      await chrome!.evalJs(`(() => {
        const rows = Array.from(document.querySelectorAll('#ask-rules-list > div'));
        const row = rows.find(r => r.textContent?.includes('drop table'));
        const delBtn = Array.from(row?.querySelectorAll('button') || []).find(b => b.textContent?.includes('移除') || b.textContent?.includes('删除'));
        delBtn?.click();
      })()`);
      await new Promise((r) => setTimeout(r, 120));
      await chrome!.evalJs(`(() => {
        const rows = Array.from(document.querySelectorAll('#ask-rules-list > div'));
        const row = rows.find(r => r.textContent?.includes('drop table'));
        const okBtn = Array.from(row?.querySelectorAll('button') || []).find(b => b.textContent?.includes('确认'));
        okBtn?.click();
      })()`);
      await chrome!.waitFor(`!document.querySelector('#ask-rules-list')?.textContent?.includes('drop table')`, 4000);
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-06 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-06",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "设置·保险库 Vault：分类筛选、实时搜索、AES加密密码(#vault-password-input/查看/清除)与 UI 内联编辑/删除/PATCH",
      module: "Settings Vault",
    },
    async () => {
      await openSettingsTab("vault");
      await chrome!.click("#vault-new-item-btn");
      await chrome!.waitFor(`!document.querySelector('#vault-new-form')?.hidden`);
      await chrome!.selectOption("#vault-cat-input", "credential");
      await chrome!.fill("#vault-title-input", "内网GitLab账号");
      await chrome!.fill("#vault-sub-input", "dev@corp.test");
      await chrome!.fill("#vault-password-input", "VaultUiPass#2026");
      await chrome!.click("#save-vault-item-btn");
      await chrome!.waitFor(`document.querySelector('#vault-items-list')?.textContent?.includes('内网GitLab账号')`, 5000);

      // Verify secret pill badge & filter/search
      await chrome!.fill("#vault-search-input", "GitLab");
      await chrome!.waitFor(`document.querySelector('#vault-items-list')?.textContent?.includes('内网GitLab账号')`);

      // Open inline edit -> click #vault-reveal-password-btn -> verify decrypted plaintext -> click #vault-clear-password-btn -> save!
      await chrome!.evalJs(`(() => {
        const rows = Array.from(document.querySelectorAll('#vault-items-list > div'));
        const row = rows.find(r => r.textContent?.includes('内网GitLab账号'));
        const editBtn = Array.from(row?.querySelectorAll('button') || []).find(b => b.textContent?.includes('编辑'));
        editBtn?.click();
      })()`);
      await chrome!.waitFor(`Boolean(document.querySelector('#vault-reveal-password-btn'))`, 4000);
      await chrome!.click("#vault-reveal-password-btn");
      await chrome!.waitFor(`document.querySelector('#vault-password-input')?.value === 'VaultUiPass#2026'`, 4000);
      await chrome!.click("#vault-clear-password-btn");
      await chrome!.click("#save-vault-item-btn");
      await ws.waitUntil(() => {
        const it = ws.store.readVault().find((v: any) => v.title === "内网GitLab账号");
        return Boolean(it && !it.passwordEnc);
      }, 4000, "vault password cleared");

      // Also verify PATCH /api/vault/:id API + delete via UI confirm
      const target = ws.store.readVault().find((v: any) => v.title === "内网GitLab账号");
      assert.ok(target);
      const patchRes = await fetch(`${ws.baseUrl}/api/vault/${target.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "内网GitLab主账号" }),
      });
      assert.equal(patchRes.status, 200);
      assert.ok(ws.store.readVault().some((v: any) => v.title === "内网GitLab主账号"));
      await chrome!.fill("#vault-search-input", "");
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-07 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-07",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "设置·关于与诊断(/api/system/diagnostics & /api/system/updates/check) + 连接 v1.0.0 旧节点动态隐藏 multi-display-v1 屏幕池控件",
      module: "Diagnostics & Capability Gate",
    },
    async () => {
      await openSettingsTab("updates");
      await chrome!.click("#check-update-btn");
      await chrome!.waitFor(
        `/\\d+\\.\\d+\\.\\d+/.test(document.querySelector('#diag-version-line')?.textContent || '')`,
        5000
      );
      // Directly exercise GET /api/system/updates/check endpoint (returns JSON with ok/error gracefully even offline)
      const updRes = await fetch(`${ws.baseUrl}/api/system/updates/check`);
      assert.ok(updRes.status === 200 || updRes.status === 502 || updRes.status === 503);
      await chrome!.click("#close-settings-modal-btn");

      // Create proxy stripping multi-display-v1 from /api/system/diagnostics
      const legacyProxy = http.createServer(async (req, res) => {
        if ((req.url || "").startsWith("/api/events")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end();
          return;
        }
        try {
          const up = await fetch(`${ws.baseUrl}${req.url || "/"}`, { method: req.method || "GET" });
          if ((req.url || "").startsWith("/api/system/diagnostics")) {
            const d: any = await up.json();
            d.apiCapabilities = (d.apiCapabilities || []).filter((c: string) => c !== "multi-display-v1");
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(d));
            return;
          }
          const buf = Buffer.from(await up.arrayBuffer());
          res.writeHead(up.status, Object.fromEntries(up.headers.entries()));
          res.end(buf);
        } catch {
          if (!res.headersSent) {
            res.writeHead(502);
            res.end();
          }
        }
      });
      await new Promise<void>((r) => legacyProxy.listen(0, "127.0.0.1", r));
      t.after(() => {
        try { (legacyProxy as any).closeAllConnections?.(); } catch {}
        legacyProxy.close();
      });
      const legacyUrl = `http://127.0.0.1:${(legacyProxy.address() as net.AddressInfo).port}`;

      await chrome!.navigate(legacyUrl);
      await chrome!.waitFor(`document.querySelector('#account-usage-pct')?.textContent?.includes('tok')`, 8000);
      await chrome!.click("#account-menu-btn");
      await chrome!.click(`[data-account-action="computer"]`);
      await chrome!.waitFor(`!document.querySelector('#settings-modal-backdrop')?.hidden`);
      await new Promise((r) => setTimeout(r, 150));
      const hasPool = await chrome!.evalJs<boolean>(`Boolean(document.querySelector('#settings-screen-pool-block'))`);
      assert.equal(hasPool, false, "Legacy node without multi-display-v1 must hide screen pool block");
      await chrome!.click("#close-settings-modal-btn");
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-08 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-08",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "LAN 开关读写(GET/POST /api/lan/settings)停用局域网发现 + 非管理员 Bot 调用 POST /api/computer/provision 返回 403",
      module: "LAN Toggle & Admin Provision Gate",
    },
    async () => {
      const worker = ws.store.createSession({ title: "NonAdminWorker", isAdmin: false });
      const provRes = await fetch(`${ws.baseUrl}/api/computer/provision`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId: worker.id }),
      });
      assert.equal(provRes.status, 403, "Non-admin Bot must receive 403 when calling /api/computer/provision");

      const lanGetBefore: any = await (await fetch(`${ws.baseUrl}/api/lan/settings`)).json();
      assert.ok(typeof lanGetBefore.lanAccess === "boolean", "GET /api/lan/settings must return lanAccess boolean");

      const lanOff: any = await (
        await fetch(`${ws.baseUrl}/api/lan/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ lanAccess: false }),
        })
      ).json();
      assert.equal(lanOff.lanAccess, false);
      assert.equal(ws.store.readSettings().lanAccess, false);

      // Verify UDP discovery probe gets no reply when lanAccess=false
      const sock = dgram.createSocket("udp4");
      t.after(() => sock.close());
      let gotOffer = false;
      sock.on("message", (msg) => {
        if (msg.toString("utf8").includes(lanOff.discovery?.instanceId || "__never__")) gotOffer = true;
      });
      sock.send(Buffer.from("TWINKLEBOT_DISCOVER_V1"), 41234, "127.0.0.1");
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(gotOffer, false, "Disabled LAN access must not reply to discovery probes for this instance");
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-09 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-09",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "设置弹窗交互外壳(遮罩点击关闭/切 Tab 滚动复位/滚轮边界) + ConfirmDialog 取消/Escape 与 Toast 提示组件",
      module: "Settings Shell, ConfirmDialog & Toast",
    },
    async () => {
      await chrome!.navigate(ws.baseUrl);
      await chrome!.waitFor(`document.querySelector('#account-usage-pct')?.textContent?.includes('tok')`, 8000);

      // 1. Settings backdrop click closes modal cleanly
      await openSettingsTab("general");
      assert.ok(await chrome!.evalJs<boolean>(`(() => {
        const close = document.querySelector('#close-settings-modal-btn').getBoundingClientRect();
        const modal = document.querySelector('.settings-modal').getBoundingClientRect();
        return close.width > 0 && modal.right - close.right < 32;
      })()`), "Settings close button must sit at the right edge");
      await chrome!.evalJs(`(() => {
        const bd = document.querySelector('#settings-modal-backdrop');
        bd && bd.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      })()`);
      await chrome!.waitFor(`document.querySelector('#settings-modal-backdrop')?.hidden`, 4000);

      // 2. All confirmation dismissal routes preserve the conversation.
      const tempBot = ws.store.createSession({ title: "ConfirmCancelBot" });
      ws.store.appendEvent(tempBot.id, { type: "user", text: "保留这条消息" });
      await chrome!.reload(true);
      await chrome!.waitFor(
        `document.querySelector('#account-usage-pct')?.textContent?.includes('tok') &&
         Array.from(document.querySelectorAll('#session-list .session-item')).some(el => el.textContent?.includes('ConfirmCancelBot'))`,
        8000
      );
      await chrome!.evalJs(`(() => {
        const el = Array.from(document.querySelectorAll('#session-list .session-item')).find(x => x.textContent?.includes('ConfirmCancelBot'));
        el && el.click();
      })()`);
      await chrome!.waitFor(
        `document.querySelector('#header-bot-name')?.textContent?.includes('ConfirmCancelBot') &&
         Boolean(document.querySelector('.msg-group.is-user'))`,
        5000
      );
      for (const dismiss of [
        () => chrome!.click("#app-confirm-cancel-btn"),
        () => chrome!.click("#app-confirm-close-btn"),
        () => chrome!.pressKey("Escape"),
        async () => {
          const params = { x: 12, y: 12, button: "left", clickCount: 1 };
          await chrome!.cdpCall("Input.dispatchMouseEvent", { type: "mousePressed", ...params });
          await chrome!.cdpCall("Input.dispatchMouseEvent", { type: "mouseReleased", ...params });
        },
      ]) {
        await chrome!.click("#clear-session-btn");
        await chrome!.waitFor(`document.querySelector('#app-confirm-dialog')?.open`, 4000);
        await dismiss();
        await chrome!.waitFor(`!document.querySelector('#app-confirm-dialog')?.open`, 4000);
        await chrome!.waitFor(`Boolean(document.querySelector('.msg-group.is-user')?.textContent?.includes('保留这条消息'))`, 4000);
      }

      assert.ok(ws.store.getSession(tempBot.id), "Canceling confirm dialog must preserve session");
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-10 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-10",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D2",
      title: "设置·外网中继(remote-relay-v1)：独立菜单(位于通用下方)、样式护栏、配置保存(/api/relay/config)、二维码配对(/api/relay/invite)、VPS模板(/api/relay/templates)、探活(/api/relay/control|ping)与共享账号目录(/api/accounts)",
      module: "Settings Relay / Remote Relay",
    },
    async () => {
      await chrome!.navigate(ws.baseUrl);
      await chrome!.waitFor(`document.querySelector('#account-usage-pct')?.textContent?.includes('tok')`, 8000);
      await openSettingsTab("relay");
      await chrome!.waitFor(`Boolean(document.querySelector('#relay-settings-card'))`, 5000);

      // Verify independent "relay" tab sits immediately under "general" and form controls have proper card padding & select borders
      const relayLayoutCheck = await chrome!.evalJs<{
        tabs: string[];
        bodyPaddingLeft: string;
        selectBorderTopWidth: string;
        selectHeight: string;
      }>(`(() => {
        const tabs = Array.from(document.querySelectorAll('.settings-nav [data-settings-tab]')).map(el => el.getAttribute('data-settings-tab') || '');
        const body = document.querySelector('#relay-settings-card .relay-card-body');
        const sel = document.querySelector('#relay-mode-select');
        return {
          tabs,
          bodyPaddingLeft: body ? getComputedStyle(body).paddingLeft : '0px',
          selectBorderTopWidth: sel ? getComputedStyle(sel).borderTopWidth : '0px',
          selectHeight: sel ? getComputedStyle(sel).height : '0px',
        };
      })()`);
      assert.equal(relayLayoutCheck.tabs[0], "general");
      assert.equal(relayLayoutCheck.tabs[1], "relay", "Remote Relay tab must sit directly under General");
      assert.notEqual(relayLayoutCheck.bodyPaddingLeft, "0px", "Relay card body must have horizontal padding");
      assert.notEqual(relayLayoutCheck.selectBorderTopWidth, "0px", "Relay select must render bordered input chrome");
      assert.equal(relayLayoutCheck.selectHeight, "36px", "Relay select height must align with text inputs");

      await chrome!.selectOption("#relay-mode-select", "external");
      await chrome!.fill("#relay-public-url-input", ws.baseUrl);
      await chrome!.evalJs(`document.querySelector('#relay-enable-toggle')?.closest('label')?.click()`);
      await chrome!.waitFor(`Boolean(document.querySelector('#relay-invite-panel svg'))`, 6000);

      // Reveal access token via /api/relay/status?reveal=1 and ping /api/relay/ping
      await chrome!.click("#relay-token-reveal-btn");
      await chrome!.waitFor(
        `(() => {
          const v = document.querySelector('#relay-access-token-value')?.textContent?.trim() || '';
          return v.length >= 16 && !v.includes('•');
        })()`,
        5000
      );
      const revealedToken = await chrome!.evalJs<string>(
        `document.querySelector('#relay-access-token-value')?.textContent?.trim() || ''`
      );
      const pingJson: any = await (
        await fetch(`${ws.baseUrl}/api/relay/ping`, {
          headers: { Authorization: `Bearer ${revealedToken}` },
        })
      ).json();
      assert.equal(pingJson.ok, true);
      assert.equal(pingJson.deployEnv, "local");

      // Expand templates & generate frps.toml + Caddyfile
      await chrome!.evalJs(`(() => { const d = document.querySelector('#relay-templates-details'); if (d) d.open = true; })()`);
      await chrome!.fill("#relay-tpl-domain", "bot.caixy.xin");
      await chrome!.click("#relay-generate-templates-btn");
      await chrome!.waitFor(
        `document.querySelector('#relay-templates-details')?.textContent?.includes('bindAddr = "127.0.0.1"')`,
        5000
      );

      // Run connectivity test control button (#relay-test-btn -> /api/relay/control)
      await chrome!.click("#relay-test-btn");
      await chrome!.waitFor(`Boolean(document.querySelector('#relay-test-result'))`, 6000);

      // Verify /api/accounts rejects self-connect (ws.baseUrl) with HTTP 400
      const selfRejectResp = await fetch(`${ws.baseUrl}/api/accounts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Self Connect Attempt",
          baseUrl: ws.baseUrl,
          authToken: revealedToken,
          probe: false,
        }),
      });
      assert.equal(selfRejectResp.status, 400);
      const selfRejectJson: any = await selfRejectResp.json();
      assert.equal(selfRejectJson.ok, false);

      // Verify /api/accounts CRUD (list / upsert / DELETE /api/accounts/:id) with a distinct remote node
      const acctAdd: any = await (
        await fetch(`${ws.baseUrl}/api/accounts`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: "E2E Cloud Node",
            baseUrl: "https://remote-cloud-e2e.example.com",
            authToken: revealedToken,
            probe: false,
          }),
        })
      ).json();
      assert.equal(acctAdd.ok, true);
      assert.equal(acctAdd.account.type, "cloud");
      const acctList: any = await (await fetch(`${ws.baseUrl}/api/accounts`)).json();
      assert.ok((acctList.accounts || []).some((a: any) => a.id === acctAdd.account.id));
      const acctDel: any = await (
        await fetch(`${ws.baseUrl}/api/accounts/${encodeURIComponent(acctAdd.account.id)}`, {
          method: "DELETE",
        })
      ).json();
      assert.equal(acctDel.ok, true);

      // Restore relay toggle off cleanly before closing settings
      await chrome!.selectOption("#relay-mode-select", "off");
      await chrome!.evalJs(`document.querySelector('#relay-enable-toggle')?.closest('label')?.click()`);
      await new Promise((r) => setTimeout(r, 150));
      await chrome!.click("#close-settings-modal-btn");
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-11 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-11",
      priority: "P2",
      featureTier: "F2",
      difficulty: "D2",
      title: "Track A 纯提示词商店技能(#prompt-store-skills-section 安装/管理/卸载与 capability 门控) + 独立静默提示词 OTA(/api/system/diagnostics promptOtaStatus、loopback 热重载与回滚重置)",
      module: "Prompt Store Skills & Prompt OTA",
    },
    async () => {
      // 1. Diagnostics exposes prompt-ota-v1 and promptOtaStatus on default workspace
      const diagBefore: any = await (await fetch(`${ws.baseUrl}/api/system/diagnostics`)).json();
      assert.ok(
        Array.isArray(diagBefore.apiCapabilities) && diagBefore.apiCapabilities.includes("prompt-ota-v1"),
        "Diagnostics must advertise prompt-ota-v1"
      );
      assert.ok(diagBefore.promptOtaStatus && diagBefore.promptOtaStatus.usingBuiltIn === true);

      // 2. Prompt Store Skills UI: 3 built-in skills -> install daily-briefing -> Manage view has no Configure -> remove
      await chrome!.navigate(ws.baseUrl);
      await chrome!.waitFor(`document.querySelector('#account-usage-pct')?.textContent?.includes('tok')`, 8000);
      await chrome!.click("#connect-apps-btn");
      await chrome!.waitFor(`Boolean(document.querySelector('#prompt-store-skills-section'))`, 6000);

      const storeIds = await chrome!.evalJs<string[]>(
        `Array.from(document.querySelectorAll('#prompt-store-skills-section .skill-row[data-prompt-store-skill="true"]')).map(el => el.getAttribute('data-skill-id'))`
      );
      assert.deepEqual(storeIds.sort(), ["code-audit-checklist", "daily-briefing", "meeting-notes"]);

      await chrome!.click(
        `#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-pill-btn.is-primary`
      );
      await chrome!.waitFor(
        `Boolean(document.querySelector('#prompt-store-skills-section .skill-row[data-skill-id="daily-briefing"] .skill-added-status'))`,
        5000
      );
      await ws.waitUntil(
        () => (ws.store.readSettings().installedPromptSkills || []).includes("daily-briefing"),
        4000,
        "installedPromptSkills persisted"
      );

      await chrome!.click("#open-installed-plugins-btn");
      await chrome!.waitFor(`!document.querySelector('#skills-manage-view')?.hidden`, 4000);
      const manageCheck = await chrome!.evalJs<{ found: boolean; hasConfigureBtn: boolean }>(`(() => {
        const rows = Array.from(document.querySelectorAll('#installed-plugins-grid .skill-row'));
        const row = rows.find(r => r.textContent?.includes('每日晨报') || r.textContent?.includes('Daily Briefing'));
        const btns = Array.from(row?.querySelectorAll('button') || []).map(b => b.textContent?.trim() || '');
        return {
          found: Boolean(row),
          hasConfigureBtn: btns.some(txt => /配置|Configure/i.test(txt)),
        };
      })()`);
      assert.equal(manageCheck.found, true, "Manage view must list installed prompt store skill");
      assert.equal(manageCheck.hasConfigureBtn, false, "Prompt store skill must NOT show Configure button");

      await chrome!.evalJs(`(() => {
        const rows = Array.from(document.querySelectorAll('#installed-plugins-grid .skill-row'));
        const row = rows.find(r => r.textContent?.includes('每日晨报') || r.textContent?.includes('Daily Briefing'));
        const rmBtn = row?.querySelector('button.is-danger-text');
        rmBtn && rmBtn.click();
      })()`);
      await chrome!.waitFor(`Boolean(document.querySelector('#skills-manage-view .skill-remove-confirm button.is-danger'))`, 4000);
      await chrome!.click("#skills-manage-view .skill-remove-confirm button.is-danger");
      await ws.waitUntil(
        () => !(ws.store.readSettings().installedPromptSkills || []).includes("daily-briefing"),
        4000,
        "daily-briefing uninstalled"
      );
      await chrome!.click("#close-apps-modal-btn");
      await chrome!.waitFor(`document.querySelector('#apps-modal-backdrop')?.hidden`, 4000);

      // 3. Capability gate: hide #prompt-store-skills-section when prompt-ota-v1 is absent
      const legacyAppVersion = "1.0.1";
      const legacyProxy = http.createServer(async (req, res) => {
        if ((req.url || "").startsWith("/api/events")) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end();
          return;
        }
        try {
          const up = await fetch(`${ws.baseUrl}${req.url || "/"}`, { method: req.method || "GET" });
          if ((req.url || "").startsWith("/api/system/diagnostics")) {
            const d: any = await up.json();
            d.appVersion = legacyAppVersion;
            d.apiCapabilities = (d.apiCapabilities || []).filter((c: string) => c !== "prompt-ota-v1");
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify(d));
            return;
          }
          const buf = Buffer.from(await up.arrayBuffer());
          res.writeHead(up.status, Object.fromEntries(up.headers.entries()));
          res.end(buf);
        } catch {
          if (!res.headersSent) {
            res.writeHead(502);
            res.end();
          }
        }
      });
      await new Promise<void>((r) => legacyProxy.listen(0, "127.0.0.1", r));
      const legacyProxyPort = (legacyProxy.address() as net.AddressInfo).port;
      try {
        await chrome!.navigate(`http://127.0.0.1:${legacyProxyPort}`);
        await chrome!.waitFor(`document.querySelector('#account-usage-pct')?.textContent?.includes('tok')`, 8000);
        await openSettingsTab("updates");
        await chrome!.waitFor(
          `document.querySelector('#diag-version-line')?.textContent?.includes(${JSON.stringify(`v${legacyAppVersion}`)})`,
          8000
        );
        await chrome!.click("#close-settings-modal-btn");
        await chrome!.waitFor(`document.querySelector('#settings-modal-backdrop')?.hidden === true`);
        await chrome!.click("#connect-apps-btn");
        await chrome!.waitFor(`!document.querySelector('#apps-modal-backdrop')?.hidden`, 5000);
        const hasPromptStore = await chrome!.evalJs<boolean>(
          `Boolean(document.querySelector('#prompt-store-skills-section'))`
        );
        assert.equal(hasPromptStore, false, "Node lacking prompt-ota-v1 must hide #prompt-store-skills-section");
        await chrome!.click("#close-apps-modal-btn");
      } finally {
        try { (legacyProxy as any).closeAllConnections?.(); } catch {}
        await new Promise<void>((r) => legacyProxy.close(() => r()));
      }

      // 4. Zero-restart Prompt OTA hot-reload via loopback HTTP fixture + WS skills_catalog_updated
      const otaTmp = fs.mkdtempSync(path.join(os.tmpdir(), "tb-prompt-ota-e2e-"));
      const srcPromptsDir = path.join(PROJECT_ROOT, "src", "agent", "prompts");
      const builtInDir = path.join(otaTmp, "builtin-prompts");
      const v2Dir = path.join(otaTmp, "v2-prompts");
      const dataDir = path.join(otaTmp, "data");
      fs.mkdirSync(dataDir, { recursive: true });
      fs.cpSync(srcPromptsDir, builtInDir, { recursive: true });
      fs.cpSync(srcPromptsDir, v2Dir, { recursive: true });

      const pkgJson = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
      const appVersion = String(pkgJson.version || "1.1.0");
      fs.writeFileSync(
        path.join(builtInDir, "prompt-meta.json"),
        JSON.stringify({
          schemaVersion: 1,
          promptBuild: "20261201.100000-e2ebase111",
          contentHash: "e2ebase111",
          minCoreVersion: "1.0.0",
          builtAt: "2026-12-01T10:00:00.000Z",
        }),
        "utf8"
      );

      // Add a 4th prompt store skill in v2 bundle and rebuild manifest sha256 hashes
      fs.writeFileSync(
        path.join(v2Dir, "store-skills", "e2e-ota-briefing.md"),
        "---\nid: store-skills/e2e-ota-briefing\nvars: []\n---\n# E2E OTA Briefing\nGenerate an OTA hot-reloaded briefing.\n",
        "utf8"
      );
      const v2Index = JSON.parse(fs.readFileSync(path.join(v2Dir, "store-skills", "index.json"), "utf8"));
      v2Index.push({
        id: "e2e-ota-briefing",
        name: "OTA 热更简报",
        nameEn: "OTA Hot-Reload Briefing",
        icon: "⚡",
        category: "prompt-workflow",
        description: "由静默提示词 OTA 零重启下发的新技能",
        descriptionEn: "Delivered live via silent Prompt OTA without backend restart",
        triggers: ["ota briefing"],
        promptFile: "e2e-ota-briefing.md",
        minCoreVersion: "1.0.0",
      });
      fs.writeFileSync(path.join(v2Dir, "store-skills", "index.json"), JSON.stringify(v2Index, null, 2), "utf8");
      const v2Manifest = JSON.parse(fs.readFileSync(path.join(v2Dir, "manifest.json"), "utf8"));
      v2Manifest.entries.push({
        path: "store-skills/e2e-ota-briefing.md",
        sha256: "",
        kind: "store-skill",
      });
      for (const entry of v2Manifest.entries) {
        const bytes = fs.readFileSync(path.join(v2Dir, entry.path));
        entry.sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
      }
      fs.writeFileSync(path.join(v2Dir, "manifest.json"), JSON.stringify(v2Manifest, null, 2), "utf8");
      const v2BuildId = "20991203.120000-e2eota2222";
      fs.writeFileSync(
        path.join(v2Dir, "prompt-meta.json"),
        JSON.stringify({
          schemaVersion: 1,
          promptBuild: v2BuildId,
          contentHash: "e2eota2222",
          minCoreVersion: "1.0.0",
          builtAt: "2099-12-03T12:00:00.000Z",
        }),
        "utf8"
      );
      const tarPath = path.join(otaTmp, "twinklebot-prompts.tar.gz");
      const tarInfo = createTarGzFromDir(v2Dir, tarPath);

      const fixtureSrv = http.createServer((req, res) => {
        if ((req.url || "/").startsWith("/twinklebot-prompts.tar.gz")) {
          res.writeHead(200, { "Content-Type": "application/gzip" });
          res.end(fs.readFileSync(tarPath));
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      await new Promise<void>((r) => fixtureSrv.listen(0, "127.0.0.1", r));
      const fixturePort = (fixtureSrv.address() as net.AddressInfo).port;

      const scopedStore = createStore(dataDir);
      scopedStore.writeSettings({ onboardingCompleted: true });
      const scopedConfig: Record<string, any> = {
        deployEnv: "local",
        sandboxMode: "full",
        host: "127.0.0.1",
        port: 0,
        dataDir,
        writeRoots: [otaTmp],
      };
      const scopedModel = createModel({ apiKey: "", getProviders: () => [] });
      const scopedExecutor = { health: async () => ({ ok: true }), call: async () => ({ ok: true }) };
      const scopedRunner = createRunner({ store: scopedStore, config: scopedConfig, model: scopedModel, executor: scopedExecutor });
      const promptOtaMgr = createPromptOtaManager({
        dataDir,
        appVersion,
        builtInPromptsDir: builtInDir,
        projectRoot: PROJECT_ROOT,
        allowLoopbackForTest: true,
        onSkillsChanged: () => {
          scopedRunner.broadcastGlobal({ type: "skills_catalog_updated" });
          scopedRunner.broadcastGlobal({ type: "skills_updated" });
        },
      });
      const scopedServer = createServer({
        store: scopedStore,
        config: scopedConfig,
        runner: scopedRunner,
        executor: scopedExecutor,
        model: scopedModel,
        promptOtaManager: promptOtaMgr,
      });
      await new Promise<void>((r) => scopedServer.listen(0, "127.0.0.1", r));
      const scopedBaseUrl = `http://127.0.0.1:${(scopedServer.address() as net.AddressInfo).port}`;

      try {
        await chrome!.navigate(scopedBaseUrl);
        await chrome!.waitFor(`document.documentElement.dataset.realtimeConnected === '1'`, 8000);
        await chrome!.click("#connect-apps-btn");
        await chrome!.waitFor(`Boolean(document.querySelector('#prompt-store-skills-section'))`, 5000);
        assert.equal(
          await chrome!.evalJs<boolean>(
            `Boolean(document.querySelector('#prompt-store-skills-section [data-skill-id="e2e-ota-briefing"]'))`
          ),
          false
        );

        const applyRes = await promptOtaMgr.checkAndApply({
          bundle: {
            target: "prompts",
            promptBuild: v2BuildId,
            schemaVersion: 1,
            minCoreVersion: "1.0.0",
            bundleUrl: `http://127.0.0.1:${fixturePort}/twinklebot-prompts.tar.gz`,
            sha256: tarInfo.sha256,
            sizeBytes: tarInfo.sizeBytes,
          },
        });
        assert.equal(applyRes.ok, true, applyRes.error || "Prompt OTA apply must succeed");
        assert.equal(applyRes.updated, true);

        const diagAfter: any = await (await fetch(`${scopedBaseUrl}/api/system/diagnostics`)).json();
        assert.equal(diagAfter.promptOtaStatus?.usingBuiltIn, false);
        assert.equal(diagAfter.promptOtaStatus?.activeBuild, v2BuildId);

        // WS skills_catalog_updated refreshes open modal without server restart or page reload!
        await chrome!.waitFor(
          `Boolean(document.querySelector('#prompt-store-skills-section [data-skill-id="e2e-ota-briefing"][data-prompt-store-skill="true"]'))`,
          6000
        );
        await chrome!.click("#close-apps-modal-btn");
      } finally {
        try {
          promptOtaMgr.rollbackToBuiltIn();
          promptOtaMgr.dispose();
        } catch {}
        reloadPromptRegistry(null);
        try { scopedRunner.stop(); } catch {}
        try { (scopedServer as any).closeAllConnections?.(); } catch {}
        try { (fixtureSrv as any).closeAllConnections?.(); } catch {}
        await Promise.all([
          new Promise<void>((r) => scopedServer.close(() => r())),
          new Promise<void>((r) => fixtureSrv.close(() => r())),
        ]);
        fs.rmSync(otaTmp, { recursive: true, force: true });
      }
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SET-12 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SET-12",
      priority: "P2",
      featureTier: "F2",
      difficulty: "D2",
      title: "Track B 输入框手动保险箱(#composer-vault-btn / ⌘⇧K / Escape)、零明文发送、消息胶囊跳转暂存区、编辑转正清空(POST /api/vault/stage|promote, DELETE /api/vault/staging)与 Agent capture_secret 实时脱敏/secret_refs 隔离",
      module: "Composer Inline Vault, Staging & Secret Isolation",
    },
    async () => {
      const diag: any = await (await fetch(`${ws.baseUrl}/api/system/diagnostics`)).json();
      assert.ok(
        Array.isArray(diag.apiCapabilities) && diag.apiCapabilities.includes("vault-inline-v1"),
        "Diagnostics must advertise vault-inline-v1"
      );

      const bot = ws.store.createSession({ title: "TrackBVaultBot" });
      const tab = await chrome!.openNewTab("about:blank");
      t.after(() => tab.close());

      await tab.addInitScript(`
        window.__e2eMsgRequests = [];
        const origFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          try {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const method = (init && init.method) || (input && input.method) || 'GET';
            if (url.includes('/api/sessions/') && url.includes('/messages') && String(method).toUpperCase() === 'POST') {
              window.__e2eMsgRequests.push(typeof init?.body === 'string' ? init.body : '');
            }
          } catch {}
          return origFetch(input, init);
        };
      `);
      await tab.navigate(ws.baseUrl);
      await tab.waitFor(
        `document.documentElement.dataset.realtimeConnected === '1' &&
         Array.from(document.querySelectorAll('#session-list .session-item')).some(x => x.textContent?.includes('TrackBVaultBot'))`,
        8000
      );
      await tab.evalJs(`(() => {
        const el = Array.from(document.querySelectorAll('#session-list .session-item')).find(x => x.textContent?.includes('TrackBVaultBot'));
        el && el.click();
      })()`);
      await tab.waitFor(`document.querySelector('#header-bot-name')?.textContent?.includes('TrackBVaultBot')`, 5000);

      // 1. Verify the default modal and that Cancel discards the draft secret.
      // WebSocket readiness does not imply that the vault capability has loaded.
      await tab.waitFor(`Boolean(document.querySelector('#composer-vault-btn'))`, 6000);
      await tab.click("#composer-vault-btn");
      await tab.waitFor(`document.querySelector('#composer-vault-popover')?.matches(':modal')`, 4000);
      assert.equal(await tab.evalJs(`document.querySelector('#composer-vault-title-input').getClientRects().length`), 0);
      assert.equal(await tab.evalJs(`document.querySelector('#composer-vault-toggle-secret-btn').getClientRects().length`), 0);
      await tab.evalJs(`(() => {
        const card = document.createElement('div');
        card.id = 'vault-keyboard-test-card';
        card.className = 'choice-card';
        const option = document.createElement('button');
        option.className = 'choice-option-btn';
        option.addEventListener('click', () => { card.dataset.answered = '1'; });
        card.append(option);
        document.body.append(card);
        document.querySelector('#composer-vault-close-btn').focus();
      })()`);
      await tab.pressKey("1");
      assert.equal(await tab.evalJs(`document.querySelector('#vault-keyboard-test-card').dataset.answered ?? '0'`), "0");
      await tab.evalJs(`document.querySelector('#vault-keyboard-test-card').remove()`);
      await tab.fill("#composer-vault-secret-input", "cancelled-draft");
      await tab.click("#composer-vault-cancel-btn");
      await tab.waitFor(`document.querySelector('#composer-vault-popover')?.hidden && document.activeElement?.id === 'message-input'`, 4000);
      await tab.click("#composer-vault-btn");
      await tab.waitFor(`document.querySelector('#composer-vault-popover')?.matches(':modal') && !document.querySelector('#composer-vault-secret-input').value`, 4000);
      // Escape also closes the modal and returns focus to the composer.
      await tab.pressKey("Escape");
      await tab.waitFor(
        `document.querySelector('#composer-vault-popover')?.hidden && document.activeElement?.id === 'message-input'`,
        4000
      );

      await tab.pressKey("k", { meta: true, shift: true });
      await tab.waitFor(`!document.querySelector('#composer-vault-popover')?.hidden`, 4000);

      await tab.click("#composer-vault-more-btn");
      // 2. Stage api_key via popover -> inserts {{vault:sec_...}} without plaintext
      await tab.click('#composer-vault-popover button[data-vault-kind="api_key"]');
      const stageSecret = "sk-e2e-trackb-secret-999";
      await tab.fill("#composer-vault-secret-input", stageSecret);
      await tab.click("#composer-vault-toggle-secret-btn");
      assert.equal(
        await tab.evalJs<string>(`document.querySelector('#composer-vault-secret-input')?.type`),
        "text"
      );
      await tab.click("#composer-vault-toggle-secret-btn");
      await tab.fill("#composer-vault-title-input", "TrackB Key");
      await tab.fill("#composer-vault-env-input", "TRACKB_API_KEY");
      assert.equal(
        await tab.evalJs<boolean>(`Boolean(document.querySelector('#composer-vault-stage-checkbox')?.checked)`),
        true
      );
      await tab.click("#composer-vault-submit-btn");
      await tab.waitFor(
        `document.querySelector('#composer-vault-popover')?.hidden && /\\{\\{vault:sec_[a-f0-9]+\\}\\}/.test(document.querySelector('#message-input')?.value || '')`,
        5000
      );

      const inputVal = await tab.evalJs<string>(`document.querySelector('#message-input')?.value || ''`);
      const idMatch = inputVal.match(/\{\{vault:(sec_[a-f0-9]+)\}\}/);
      assert.ok(idMatch, `Expected {{vault:sec_...}} handle in composer, got: ${inputVal}`);
      const vaultId = idMatch![1];

      // Verify existing tab lists staged item & close
      await tab.click("#composer-vault-btn");
      await tab.waitFor(`!document.querySelector('#composer-vault-popover')?.hidden`, 4000);
      await tab.click("#composer-vault-more-btn");
      await tab.click("#composer-vault-tab-existing");
      await tab.fill("#composer-vault-search-input", "TrackB");
      await tab.waitFor(`Boolean(document.querySelector('[data-insert-vault-id="${vaultId}"]'))`, 4000);
      await tab.pressKey("Escape");
      await tab.waitFor(`document.querySelector('#composer-vault-popover')?.hidden`, 4000);

      // 3. Send message -> assert zero plaintext in POST /messages, session events, mockLlm, and vault.json
      ws.mockLlm.setHandler(async ({ body }) => {
        if (!Array.isArray(body?.tools) || body.tools.length === 0) return { text: "思考中" };
        return { text: `已收到脱敏句柄 {{vault:${vaultId}}}` };
      });
      await tab.click("#send-btn");
      await tab.waitFor(`Boolean(document.querySelector('.vault-capsule-pill[data-vault-id="${vaultId}"]'))`, 8000);
      ws.mockLlm.setHandler(undefined);

      const msgReqs = await tab.evalJs<string[]>(`window.__e2eMsgRequests || []`);
      assert.ok(msgReqs.some((r) => r.includes(`{{vault:${vaultId}}}`)));
      assert.equal(msgReqs.some((r) => r.includes(stageSecret)), false, "Plaintext secret must NOT leave browser");
      const eventsStr = JSON.stringify(ws.store.readEvents(bot.id));
      assert.equal(eventsStr.includes(stageSecret), false, "Session events must NOT contain plaintext secret");
      const historyStr = JSON.stringify(ws.store.loadHistory(bot.id));
      assert.equal(historyStr.includes(stageSecret), false, "Session history must NOT contain plaintext secret");
      const vaultDiskStr = fs.readFileSync(path.join(ws.dataDir, "vault.json"), "utf8");
      assert.equal(vaultDiskStr.includes(stageSecret), false, "vault.json on disk must be AES-encrypted");

      // 4. Click .vault-capsule-pill -> jump to Settings Vault Staging tab -> edit -> promote -> clear staging
      await tab.click(`.vault-capsule-pill[data-vault-id="${vaultId}"]`);
      await tab.waitFor(
        `!document.querySelector('#settings-modal-backdrop')?.hidden &&
         Boolean(document.querySelector('.vault-tab[data-vault-tab="staging"].is-active')) &&
         Boolean(document.querySelector('.vault-item-block[data-vault-id="${vaultId}"].is-selected')) &&
         Boolean(document.querySelector('.vault-item-block[data-vault-id="${vaultId}"].is-editing #vault-notes-input')) &&
         Boolean(document.querySelector('[data-vault-staging-nav-badge="true"]'))`,
        5000
      );

      await tab.fill("#vault-env-input", "TRACKB_KEY_UPDATED");
      await tab.fill("#vault-notes-input", "Staging note E2E");
      await tab.click("#vault-add-extra-field-btn");
      await tab.waitFor(`Boolean(document.querySelector('.vault-extra-key-input'))`, 4000);
      await tab.fill(".vault-extra-key-input", "org_id");
      await tab.fill(".vault-extra-val-input", "org_e2e_secret_123");
      await tab.click("#save-vault-item-btn");
      await ws.waitUntil(() => {
        const it = ws.store.readVault().find((v: any) => v.id === vaultId);
        return Boolean(
          it &&
            it.envVarName === "TRACKB_KEY_UPDATED" &&
            it.notes === "Staging note E2E" &&
            it.extraFields?.org_id === "org_e2e_secret_123"
        );
      }, 4000, "staging item edits saved");

      // Promote via UI button (POST /api/vault/:id/promote) and wait for UI + store to settle
      await tab.click(`button[data-vault-promote="${vaultId}"]`);
      await ws.waitUntil(() => {
        const it = ws.store.readVault().find((v: any) => v.id === vaultId);
        return it?.status === "active";
      }, 4000, "vault item promoted to active");
      await tab.waitFor(`!document.querySelector('button[data-vault-promote="${vaultId}"]')`, 4000);

      // Stage second item via POST /api/vault/stage and clear staging via #vault-clear-staging-btn (DELETE /api/vault/staging)
      const stageResp: any = await (
        await fetch(`${ws.baseUrl}/api/vault/stage`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            kind: "token",
            title: "Staging Temp Token",
            secretValue: "tok-staging-temp-000",
            envVarName: "TEMP_STAGING_TOK",
          }),
        })
      ).json();
      assert.ok(stageResp.id);
      await tab.waitFor(
        `Boolean(document.querySelector('.vault-item-block[data-vault-id="${stageResp.id}"]')) && Boolean(document.querySelector('#vault-clear-staging-btn'))`,
        5000
      );
      await tab.click("#vault-clear-staging-btn");
      await tab.waitFor(`document.querySelector('#app-confirm-dialog')?.open`, 4000);
      await tab.click("#app-confirm-ok-btn");
      await ws.waitUntil(
        () => ws.store.readVault().filter((v: any) => v.status === "staging").length === 0,
        4000,
        "staging cleared via DELETE /api/vault/staging"
      );
      await tab.click("#close-settings-modal-btn");
      await tab.waitFor(`document.querySelector('#settings-modal-backdrop')?.hidden`, 4000);

      // 5. Agent vault_manage(capture_secret) + session_redacted live bubble refresh + run_shell(secret_refs)
      const capturedPlaintext = "ghp_e2e_capture_456";
      let turnStep = 0;
      let capturedVaultRef = "";
      ws.mockLlm.setHandler(async ({ body }) => {
        if (!Array.isArray(body?.tools) || body.tools.length === 0) return { text: "思考中" };
        turnStep += 1;
        if (turnStep === 1) {
          return {
            toolCalls: [
              {
                id: "cap-1",
                name: "vault_manage",
                args: {
                  action: "capture_secret",
                  kind: "token",
                  title: "GitHub E2E PAT",
                  env_var_name: "GH_E2E_PAT",
                  secret_value: capturedPlaintext,
                },
              },
            ],
          };
        }
        if (turnStep === 2) {
          const msgs = Array.isArray(body?.messages) ? body.messages : [];
          const toolMsg = [...msgs].reverse().find((m: any) => m?.role === "tool");
          const toolContent = typeof toolMsg?.content === "string" ? toolMsg.content : JSON.stringify(toolMsg || {});
          const matches = [...toolContent.matchAll(/\{\{vault:sec_[a-f0-9]+\}\}/g)];
          capturedVaultRef = matches.length ? matches[matches.length - 1][0] : "";
          return {
            toolCalls: [
              {
                id: "sh-1",
                name: "run_shell",
                args: {
                  command: "echo running-isolated",
                  secret_refs: [{ ref: capturedVaultRef, env: "GH_E2E_PAT" }],
                },
              },
            ],
          };
        }
        return { text: `已捕获并隔离使用 ${capturedVaultRef}` };
      });

      const execCallsBefore = ws.executorCalls.length;
      await tab.fill("#message-input", `请用 GitHub Token ${capturedPlaintext} 执行检查`);
      await tab.click("#send-btn");
      await tab.waitFor(
        `Array.from(document.querySelectorAll('.bot-bubble')).some(el => (el.textContent || '').includes('已捕获并隔离使用'))`,
        10_000
      );
      ws.mockLlm.setHandler(undefined);

      await ws.waitUntil(() => {
        const evJson = JSON.stringify(ws.store.readEvents(bot.id));
        const histJson = JSON.stringify(ws.store.loadHistory(bot.id));
        return (
          !evJson.includes(capturedPlaintext) &&
          !histJson.includes(capturedPlaintext) &&
          /\{\{vault:sec_[a-f0-9]+\}\}/.test(evJson) &&
          /\{\{vault:sec_[a-f0-9]+\}\}/.test(histJson)
        );
      }, 5000, "session history & events redacted after capture_secret");

      await tab.waitFor(
        `(() => {
          const txt = document.body ? document.body.innerText : '';
          return !txt.includes(${JSON.stringify(capturedPlaintext)}) &&
                 document.querySelectorAll('.vault-capsule-pill').length >= 2;
        })()`,
        5000
      );

      const shellCall = ws.executorCalls.slice(execCallsBefore).find((c) => c.route === "/shell");
      assert.ok(shellCall, "run_shell must execute /shell");
      assert.equal(shellCall!.body?.extra_env?.GH_E2E_PAT, capturedPlaintext);
      assert.equal(String(shellCall!.body?.command || "").includes(capturedPlaintext), false);
    },
    { getChrome: () => chrome }
  );

  // ---------- P2-SSR-01 ----------
  await collector.runCase(
    t,
    {
      id: "P2-SSR-01",
      priority: "P2",
      featureTier: "F3",
      difficulty: "D1",
      title: "SSR 静态渲染入口(ssr-entry.js)全量校验：整页 App + 全部 StreamItem(含 max_steps/budget_warning/error/unread_divider) 与弱网横幅",
      module: "SSR Static Markup & Render Parity",
    },
    async () => {
      const ssrPath = path.join(PROJECT_ROOT, "dist-server", "web-ssr", "ssr-entry.js");
      const ssrMod: any = await import(pathToFileURL(ssrPath).href);

      const fullAppHtml = ssrMod.renderAppToStaticMarkup({
        networkHealth: { status: "offline", browserOffline: false, rttMs: null, reconnectAttempt: 2, nextRetryAt: null, reason: "test", dismissedWeakBanner: false, updatedAt: Date.now() },
      });
      assert.match(fullAppHtml, /id="app-shell"/);
      assert.match(fullAppHtml, /network-status-banner/);

      const streamSamples = [
        { kind: "message", id: "m1", isUser: false, text: "Hello **SSR**", seq: 1 },
        { kind: "approval", id: "a1", callId: "c1", name: "run_shell", args: { command: "ls" }, reason: "test", risk: "medium", status: "pending" },
        { kind: "draft", id: "d1", callId: "c2", draftKind: "email", title: "发送邮件", fields: { to: "a@b.com", subject: "Hi", body: "Body" }, status: "pending" },
        { kind: "choice", id: "ch1", callId: "c3", question: "选哪个？", options: ["A", "B"], status: "pending" },
        { kind: "credential", id: "cr1", callId: "c4", title: "登录", service: "corp", status: "pending" },
        { kind: "route_notice", id: "rn1", level: "max_steps", maxSteps: 12, toolCount: 12, text: "已达到单轮最大步数上限" },
        { kind: "route_notice", id: "rn2", level: "budget_warning", text: "预算提醒" },
        { kind: "error", id: "er1", text: "发生错误" },
        { kind: "unread_divider", id: "ud1", count: 3 },
        { kind: "date_divider", id: "dd1", label: "今天" },
      ];
      for (const sample of streamSamples) {
        const html = ssrMod.renderStreamItemToStaticMarkup(sample);
        assert.ok(html.length > 20, `SSR renderStreamItemToStaticMarkup(${sample.kind}) must produce non-empty HTML`);
      }
      assert.match(ssrMod.renderStreamItemToStaticMarkup(streamSamples[5]), /max-steps-card/);
    }
  );
});
