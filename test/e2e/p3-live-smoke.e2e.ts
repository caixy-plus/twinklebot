import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createExecutorClient } from "../../src/agent/executor-client.js";
import { createLocalCrypto } from "../../src/lib/local-crypto.js";
import { launchHeadlessChrome, type HeadlessChromeSession } from "../helpers/cdp-browser-harness.js";
import {
  createSuiteCollector,
  EnvSkipSignal,
  PROJECT_ROOT,
} from "../helpers/e2e-report-collector.js";
import { createE2EWorkspace } from "../helpers/e2e-workspace-harness.js";
import {
  readInstalledLiveProviderConfig,
  sha256FileIfExists,
} from "../helpers/real-desktop-harness.js";

function parseDotEnvFile(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key) out[key] = val;
  }
  return out;
}

interface ResolvedLiveConfig {
  source: string;
  settingsPath?: string;
  providers: Array<Record<string, any>>;
  routing: Record<string, any>;
  oauthState?: Record<string, any> | null;
  secretValues: string[];
}

async function resolveLiveProviderConfig(): Promise<ResolvedLiveConfig | null> {
  const dotEnv = parseDotEnvFile(path.join(PROJECT_ROOT, ".env"));
  const readEnv = (k: string) => String(process.env[k] || dotEnv[k] || "").trim();

  const geminiKey = readEnv("GEMINI_API_KEY");
  if (geminiKey) {
    const model = readEnv("GEMINI_MODEL") || "gemini-2.5-flash";
    const provider = {
      id: "live-gemini",
      type: "gemini",
      name: "Live Gemini",
      apiKey: geminiKey,
      models: [model],
      billingCurrency: "USD",
      enabled: true,
    };
    return {
      source: "env:GEMINI_API_KEY",
      providers: [provider],
      routing: {
        smartRouter: true,
        mode: "balanced",
        maxTurnUsd: 0.25,
        tiers: {
          fast: { providerId: provider.id, model },
          medium: { providerId: provider.id, model },
          advanced: { providerId: provider.id, model },
        },
      },
      secretValues: [geminiKey],
    };
  }

  const deepseekKey = readEnv("DEEPSEEK_API_KEY");
  if (deepseekKey) {
    const model = readEnv("DEEPSEEK_MODEL") || "deepseek-chat";
    const provider = {
      id: "live-deepseek",
      type: "deepseek",
      name: "Live DeepSeek",
      apiKey: deepseekKey,
      baseUrl: readEnv("DEEPSEEK_BASE_URL") || "https://api.deepseek.com/v1",
      models: [model],
      billingCurrency: "CNY",
      enabled: true,
    };
    return {
      source: "env:DEEPSEEK_API_KEY",
      providers: [provider],
      routing: {
        smartRouter: true,
        mode: "balanced",
        maxTurnUsd: 0.25,
        tiers: {
          fast: { providerId: provider.id, model },
          medium: { providerId: provider.id, model },
          advanced: { providerId: provider.id, model },
        },
      },
      secretValues: [deepseekKey],
    };
  }

  const openaiKey = readEnv("OPENAI_API_KEY");
  if (openaiKey) {
    const model = readEnv("OPENAI_MODEL") || "gpt-4o-mini";
    const provider = {
      id: "live-openai",
      type: "openai",
      name: "Live OpenAI",
      apiKey: openaiKey,
      baseUrl: readEnv("OPENAI_BASE_URL") || "https://api.openai.com/v1",
      models: [model],
      billingCurrency: "USD",
      enabled: true,
    };
    return {
      source: "env:OPENAI_API_KEY",
      providers: [provider],
      routing: {
        smartRouter: true,
        mode: "balanced",
        maxTurnUsd: 0.25,
        tiers: {
          fast: { providerId: provider.id, model },
          medium: { providerId: provider.id, model },
          advanced: { providerId: provider.id, model },
        },
      },
      secretValues: [openaiKey],
    };
  }

  // 1. Prefer the locally installed TwinkleBot Desktop's configured & decrypted LLM (strictly read-only, capped at $0.25)
  const installedLive = await readInstalledLiveProviderConfig({ maxTurnUsd: 0.25 }).catch(() => null);
  if (installedLive) {
    return installedLive;
  }

  // 2. Fallback: read local workspace data/settings.json enabled providers (never mutates real data/)
  const settingsPath = path.join(PROJECT_ROOT, "data", "settings.json");
  if (fs.existsSync(settingsPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
        providers?: Array<Record<string, any>>;
        routing?: Record<string, any>;
      };
      const enabledProviders = (raw.providers || []).filter(
        (p) => p && p.enabled !== false && String(p.apiKey || "").trim().length > 0
      );
      if (enabledProviders.length > 0) {
        const first = enabledProviders[0];
        const fallbackModel = (first.models || [])[0] || "";
        const baseRouting = raw.routing || {
          smartRouter: true,
          mode: "balanced",
          maxTurnUsd: 0.25,
          tiers: {
            fast: { providerId: first.id, model: fallbackModel },
            medium: { providerId: first.id, model: fallbackModel },
            advanced: { providerId: first.id, model: fallbackModel },
          },
        };
        const cappedBudget = Math.min(Number(baseRouting.maxTurnUsd || 0.25), 0.25);
        return {
          source: `data/settings.json:${first.id}`,
          providers: enabledProviders,
          routing: {
            ...baseRouting,
            maxTurnUsd: cappedBudget,
          },
          secretValues: enabledProviders
            .map((p) => String(p.apiKey || "").trim())
            .filter((k) => k.length >= 8),
        };
      }
    } catch {
      // Ignore malformed local settings.json
    }
  }

  return null;
}

function hasOrbUbuntu(): boolean {
  if (process.platform !== "darwin") return false;
  const r = spawnSync("orb", ["list"], { encoding: "utf8" });
  return r.status === 0 && /\bubuntu\b/i.test(r.stdout || "");
}

const PY_LIVE_SANDBOX_BOOTSTRAP = `
import json, os, shutil, signal, sys, tempfile
sys.path.insert(0, sys.argv[1])
import executor as ex

TOKEN = sys.argv[2]
tmp_dir = tempfile.mkdtemp(prefix="tb-live-sbox-")
actions = ex.Actions(browser="google-chrome", display=":1", cdp_port=9222, profile_dir=tmp_dir)
srv = ex.make_server(actions, TOKEN, host="0.0.0.0", port=0)
exec_port = srv.server_address[1]

def cleanup(*_):
    try: srv.shutdown()
    except Exception: pass
    shutil.rmtree(tmp_dir, ignore_errors=True)
    os._exit(0)

signal.signal(signal.SIGTERM, cleanup)
signal.signal(signal.SIGINT, cleanup)
print(json.dumps({"exec_port": exec_port, "tmp_dir": tmp_dir, "pid": os.getpid()}), flush=True)
srv.serve_forever()
`;

async function spawnLightweightSandboxExecutor(token: string) {
  const useOrb = hasOrbUbuntu();
  if (!useOrb && process.platform !== "linux") return null;

  const executorDir = path.join(PROJECT_ROOT, "executor");
  const cmd = useOrb ? "orb" : "python3";
  const args = useOrb
    ? ["-m", "ubuntu", "python3", "-u", "-c", PY_LIVE_SANDBOX_BOOTSTRAP, executorDir, token]
    : ["-u", "-c", PY_LIVE_SANDBOX_BOOTSTRAP, executorDir, token];

  const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  proc.stderr?.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  const info = await new Promise<{ exec_port: number; tmp_dir: string; pid?: number }>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(
      () => reject(new Error(`Lightweight sandbox executor boot timeout: ${stderr}`)),
      15_000
    );
    proc.stdout?.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        clearTimeout(timer);
        try {
          resolve(JSON.parse(buf.slice(0, nl)));
        } catch (err) {
          reject(err);
        }
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Lightweight sandbox executor exited (${code}): ${stderr}`));
    });
  });

  let baseUrl = `http://127.0.0.1:${info.exec_port}`;
  try {
    const r = await fetch(`${baseUrl}/health`, { headers: { Authorization: `Bearer ${token}` } });
    if (!r.ok) throw new Error("not ok");
  } catch {
    baseUrl = `http://ubuntu.orb.local:${info.exec_port}`;
  }

  return {
    baseUrl,
    close: async () => {
      if (useOrb && info.pid) {
        try {
          execFileSync("orb", ["-m", "ubuntu", "kill", "-TERM", String(info.pid)], {
            timeout: 5000,
            stdio: "ignore",
          });
        } catch {}
        await new Promise((r) => setTimeout(r, 250));
      }
      try {
        proc.kill("SIGTERM");
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
      try {
        proc.kill("SIGKILL");
      } catch {}
    },
  };
}

test("P3 Suite 12: Optional Live .env LLM & Sandbox Smoke", async (t) => {
  const collector = createSuiteCollector("p3-live-smoke");
  let chrome: HeadlessChromeSession | null = null;
  t.after(async () => {
    if (chrome) await chrome.close();
  });

  await collector.runCase(
    t,
    {
      id: "P3-LIVE-01",
      priority: "P3",
      featureTier: "F1",
      difficulty: "D3",
      title: "可选真实 .env 大模型与真实沙盒端到端冒烟(需配置 TWINKLEBOT_E2E_LIVE=1 与真实 API Key)",
      module: "Live API Smoke",
    },
    async (ctx) => {
      const wantLive = process.env.TWINKLEBOT_E2E_LIVE === "1";
      if (!wantLive) {
        throw new EnvSkipSignal(
          "未开启 TWINKLEBOT_E2E_LIVE=1（默认纯本地确定性离线模式，跳过真实公网 API 冒烟）"
        );
      }

      const liveConfig = await resolveLiveProviderConfig();
      if (!liveConfig) {
        throw new EnvSkipSignal(
          "本机未配置 .env、已安装桌面端或 data/settings.json 真实大模型 API Key，自动跳过 Live 冒烟"
        );
      }
      const sourceSettingsHashBefore = liveConfig.settingsPath
        ? sha256FileIfExists(liveConfig.settingsPath)
        : null;

      const sboxToken = `tb-live-${crypto.randomBytes(12).toString("hex")}`;
      const realSbox = await spawnLightweightSandboxExecutor(sboxToken);
      if (realSbox) {
        t.after(() => realSbox.close());
      }

      const customExecutor = realSbox
        ? createExecutorClient({ url: realSbox.baseUrl, token: sboxToken, timeoutMs: 30_000 })
        : undefined;
      if (customExecutor) {
        const health = await customExecutor.health();
        assert.equal(health.ok, true, "Real Ubuntu sandbox executor /health should return ok=true");
      }

      const ws = await createE2EWorkspace({
        seedDefaultProvider: false,
        sandboxMode: "full",
        maxSteps: 6,
        customExecutor,
      });
      t.after(() => ws.close());

      // Seed real provider config into the isolated temporary E2E store
      if (liveConfig.oauthState) {
        createLocalCrypto(ws.dataDir, { forceKeyfile: true }).writeEncryptedJsonFile(
          path.join(ws.dataDir, "openai-oauth.json"),
          liveConfig.oauthState
        );
      }
      ws.store.writeSettings({
        onboardingCompleted: true,
        providers: liveConfig.providers as any,
        routing: liveConfig.routing as any,
      });
      const admin = ws.store.ensureAdminBot();
      const smokeBot = ws.store.createSession({
        title: "LiveSmokeBot",
        role: "你是一个简洁精准的助手。收到执行命令请求时，优先使用沙盒工具 run_shell 执行命令并按要求直接返回结果。",
      });

      chrome = await launchHeadlessChrome();
      await chrome.navigate(ws.baseUrl);
      await chrome.waitFor(
        `Array.from(document.querySelectorAll('#session-list .session-item')).some(el => el.textContent?.includes('LiveSmokeBot'))`,
        10_000
      );
      await chrome.evalJs(`(() => {
        const el = Array.from(document.querySelectorAll('#session-list .session-item')).find(x => x.textContent?.includes('LiveSmokeBot'));
        if (el) el.click();
      })()`);
      await chrome.waitFor(
        `document.querySelector('#session-list .session-item.is-active')?.textContent?.includes('LiveSmokeBot') && Boolean(document.querySelector('#message-input'))`,
        5_000
      );

      const marker = "TWINKLE_LIVE_SMOKE_OK_9421";
      const prompt = `请立即调用 run_shell 工具执行命令 \`uname -s && echo ${marker}\`，拿到标准输出后只回复该命令的 stdout 原文，不要多余解释。`;
      await chrome.typeText("#message-input", prompt, { clear: true });
      await chrome.pressKey("Enter");

      // Wait for real LLM + real sandbox tool roundtrip to complete (up to 60s)
      const deadline = Date.now() + 60_000;
      let finalSession: any = null;
      while (Date.now() < deadline) {
        const cur = ws.store.getSession(smokeBot.id);
        const evs = ws.store.readEvents(smokeBot.id) as Array<Record<string, any>>;
        const hasAnswer = evs.some(
          (e) => e.type === "answer" && String(e.text || "").trim().length > 0
        );
        const hasError = evs.some((e) => e.type === "error");
        if (cur && !ws.runner.isSessionBusy(smokeBot.id) && cur.status !== "running" && (hasAnswer || hasError)) {
          finalSession = cur;
          break;
        }
        await new Promise((r) => setTimeout(r, 300));
      }

      const events = ws.store.readEvents(smokeBot.id) as Array<Record<string, any>>;
      const errEv = events.find((e) => e.type === "error");
      assert.ok(
        finalSession,
        `Live smoke session (${liveConfig.source}) did not finish within 60s`
      );
      assert.equal(
        errEv,
        undefined,
        `Live LLM returned error: ${JSON.stringify(errEv || {})}`
      );
      assert.ok(
        finalSession.status === "done" || finalSession.status === "idle",
        `Expected done/idle status, got ${finalSession.status}`
      );

      // Verify rendered assistant reply in Web UI
      await chrome.waitFor(
        `Array.from(document.querySelectorAll('#event-stream .msg-group.is-bot')).some(el => (el.textContent || '').includes('${marker}'))`,
        10_000
      );
      const chatText = await chrome.evalJs<string>(
        `document.querySelector('#event-stream')?.innerText || ''`
      );
      assert.ok(chatText.includes(marker), "Web UI event stream must render live marker");

      // Verify real run_shell tool execution on real Ubuntu sandbox
      const shellResult = events.find(
        (e) => e.type === "result" && String(e.name || "") === "run_shell"
      );
      assert.ok(shellResult, "Live LLM must have invoked run_shell tool");
      const shellPayload = JSON.stringify(shellResult.result || shellResult || {});
      assert.ok(shellPayload.includes(marker), "run_shell tool_result must contain live marker");
      if (realSbox) {
        assert.ok(
          /Linux/i.test(shellPayload),
          "Real Ubuntu OrbStack sandbox run_shell stdout must contain Linux"
        );
      }

      // Verify real token usage recorded via /api/usage
      const usageResp = await fetch(
        `${ws.baseUrl}/api/usage?sessionId=${encodeURIComponent(smokeBot.id)}`
      );
      assert.equal(usageResp.status, 200);
      const usageBody = (await usageResp.json()) as any;
      const totalTokens = Number(usageBody?.totalTokens || 0);
      assert.ok(
        totalTokens > 0,
        `Expected real LLM totalTokens > 0, got ${JSON.stringify(usageBody)}`
      );

      // Zero secret leakage across DOM and events
      const serializedEvents = JSON.stringify(events);
      for (const secret of liveConfig.secretValues) {
        assert.equal(chatText.includes(secret), false, "API key must never appear in Web UI DOM");
        assert.equal(
          serializedEvents.includes(secret),
          false,
          "API key must never appear in session events"
        );
      }

      // Sanity check admin bot unaffected & source installed settings untouched
      assert.ok(ws.store.getSession(admin.id), "Admin bot remains intact");
      if (liveConfig.settingsPath) {
        assert.equal(
          sha256FileIfExists(liveConfig.settingsPath),
          sourceSettingsHashBefore,
          "Live smoke must never alter installed settings.json"
        );
      }

      ctx.setEvidence("liveSmoke", {
        source: liveConfig.source,
        realSandbox: Boolean(realSbox),
        totalTokens,
        costUsd: usageBody?.costUsd,
        costCny: usageBody?.costCny,
        markerVerified: true,
      });
    },
    { getChrome: () => chrome }
  );

  await collector.runCase(t, {
    id: "P3-LIVE-02", priority: "P3", featureTier: "F1", difficulty: "D3",
    title: "同一主 Bot 从问候到创建两个专职 Bot，再精简第二个，验证提示词稳定和持久职责",
    module: "Specialist Bot Creation",
  }, async (ctx) => {
    if (process.env.TWINKLEBOT_E2E_LIVE !== "1") throw new EnvSkipSignal("Live LLM opt-in required");
    const config = await resolveLiveProviderConfig();
    if (!config) throw new EnvSkipSignal("No live provider configured");
    const ws = await createE2EWorkspace({seedDefaultProvider: false, maxSteps: 8});
    t.after(() => ws.close());
    if (config.oauthState) {
      createLocalCrypto(ws.dataDir, {forceKeyfile: true}).writeEncryptedJsonFile(
        path.join(ws.dataDir, "openai-oauth.json"), config.oauthState
      );
    }
    ws.store.writeSettings({onboardingCompleted: true, providers: config.providers as any, routing: config.routing as any});
    const admin = ws.store.ensureAdminBot();
    const mainCalls: Array<{
      turn: string;
      model: string;
      promptHash: string;
      chars: number;
      tools: number;
      input?: number;
      cached?: number;
    }> = [];
    const guideVisibleWhenDrafting: boolean[] = [];
    let currentTurn = "";
    const originalNextTurn = ws.model.nextTurn.bind(ws.model);
    ws.model.nextTurn = async (request: Record<string, any>) => {
      const result = await originalNextTurn(request);
      if (Array.isArray(request.tools)) {
        if (result.calls?.some((call: any) => call.name === "create_bot")) {
          const getCalls = request.input.filter((step: any) =>
            step.type === "function_call" && step.name === "custom_skill_manage" &&
            step.arguments?.action === "get" && step.arguments?.skill === "builtin/create-bot"
          );
          guideVisibleWhenDrafting.push(request.input.some((step: any) => {
            if (step.type !== "function_result" || !getCalls.some((call: any) => call.id === step.call_id)) return false;
            const skill = JSON.parse(step.result)?.skill;
            return skill?.id === "create-bot" && Boolean(skill.instructions?.trim());
          }));
        }
        mainCalls.push({
          turn: currentTurn,
          model: String(result.usedModel || request.model).split("::").pop() || "",
          promptHash: crypto.createHash("sha256").update(request.systemInstruction).digest("hex"),
          chars: request.systemInstruction.length,
          tools: request.tools.length,
          input: result.usage?.input,
          cached: result.usage?.cached,
        });
      }
      return result;
    };
    const runTurn = async (turn: string, message: string) => {
      currentTurn = turn;
      const offset = ws.store.readEvents(admin.id).length;
      ws.runner.start(admin.id, message);
      await ws.waitUntil(() => !ws.runner.isSessionBusy(admin.id), 120000, turn);
      ctx.setEvidence("mainCalls", mainCalls);
      ctx.setEvidence("guideVisibleWhenDrafting", guideVisibleWhenDrafting);
      const events = ws.store.readEvents(admin.id).slice(offset);
      assert.ok(events.some(e => e.type === "answer" && String(e.text || "").trim()), `No answer for ${turn}`);
      assert.ok(!events.some(e => e.type === "error"), `Runtime error during ${turn}`);
      return events;
    };
    const greeting = await runTurn("greeting", "你好");
    assert.ok(!greeting.some(e => e.type === "action"), "a simple greeting should require no tools");
    const events = await runTurn("creation", "请帮我创建两个专职 Bot。一个叫票据员，负责核对发票金额，遇到差额给我列出明细；另一个叫采访编辑，把采访素材整理为带引语的提纲。现在只建好，以后我再发素材。");
    const profiles = ws.store.listSessions().filter(s => s.createdByBotId === admin.id);
    ctx.setEvidence("createdRoles", profiles.map(s => ({name:s.title, role:s.rolePrompt})));
    assert.equal(profiles.length, 2);
    const roleOf = (name: string) => profiles.find(s => s.title === name)?.rolePrompt || "";
    const roles = [roleOf("票据员"), roleOf("采访编辑")];
    assert.match(roles[0], /发票/);
    assert.match(roles[0], /差[额异]|差价/);
    assert.doesNotMatch(roles[0], /原因|归因/, "listing differences does not assign responsibility for diagnosing them");
    assert.match(roles[1], /采访/);
    assert.match(roles[1], /引语|引用|引述|原话/);
    assert.match(roles[1], /提纲|大纲/);
    assert.doesNotMatch(roles[1], /标注出处|注明出处|标明出处/, "the user did not request source annotations");
    for (const r of roles) {
      assert.ok(r.length <= 150, `Expected a concise role for this simple assignment, got ${r.length} characters`);
      const clauses = r.split(/[。；！\n]/u).map(v => v.trim()).filter(Boolean);
      assert.equal(new Set(clauses).size, clauses.length);
    }
    const loaded = events.findIndex(e => e.type === "result" && e.name === "custom_skill_manage" &&
      e.result?.skill?.id === "create-bot");
    const firstCreate = events.findIndex(e => e.type === "action" && e.name === "create_bot");
    assert.ok(loaded >= 0 && firstCreate > loaded, "load the creation skill before drafting roles");
    assert.ok(guideVisibleWhenDrafting.length && guideVisibleWhenDrafting.every(Boolean),
      "each role-drafting request must already include the matching skill call's completed instructions");
    assert.ok(events.filter(e => e.type === "action" && e.name === "create_bot")
      .every(e => !String(e.args?.initial_message || "").trim()), "no one-off assignment requested");
    const edits = await runTurn("follow-up", "第二个再简洁点");
    const updated = ws.store.listSessions().filter(s => s.createdByBotId === admin.id);
    assert.deepEqual(updated.map(s => s.id).sort(), profiles.map(s => s.id).sort());
    const after = updated.find(s => s.title === "采访编辑")!.rolePrompt || "";
    ctx.setEvidence("editedRole", after);
    assert.ok(edits.some(e => e.type === "result" && e.name === "bot_manage" && e.result?.ok));
    assert.equal(updated.find(s => s.title === "票据员")?.rolePrompt, roles[0]);
    assert.ok(after.length < roles[1].length, "shorten the second Bot's saved role");
    assert.match(after, /引语|引用|引述|原话/);
    assert.match(after, /提纲|大纲/);
    assert.deepEqual([...new Set(mainCalls.map(c => c.turn))], ["greeting", "creation", "follow-up"]);
    assert.equal(new Set(mainCalls.map(c => c.promptHash)).size, 1, "same system instruction across all three turns");
  });
});
