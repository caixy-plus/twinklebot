// Build first with npm run build:ts. With no options this prints the offline design.
// Live start: --live --main MODEL --fast MODEL --state FILE --rates FILE
// Live resume: --live --resume --state FILE. See --help for the tariff format.
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { applyCompressedSummary, buildCompressionTranscript, buildPersonalAssistantSummaryInstruction } from "../dist-server/src/agent/context.js";
import { estimateModelCost } from "../dist-server/src/agent/pricing.js";
import { createOpenAiCompatDriver } from "../dist-server/src/agent/providers/openai-compat-driver.js";

import { createOpenAiResponsesDriver } from "../dist-server/src/agent/providers/openai-responses-driver.js";

const dayMs = 86_400_000;
const arms = ["A", "B", "C"];
const scenarios = ["mail", "overnight", "screens"];
const tools = [{ name: "lookup_notes", description: "Read the synthetic task notes.", parameters: { type: "object", properties: {} } }];
const user = (text) => ({ type: "user_input", content: [{ type: "text", text }] });
const instruction = buildPersonalAssistantSummaryInstruction(1800);
// Synthetic 160×60 draft panels, with red and green status buttons respectively.
const screenshot = {
  red: "iVBORw0KGgoAAAANSUhEUgAAAKAAAAA8CAIAAABuCSZCAAAAnElEQVR42u3WoRHAIBBEUWqKxqAjUjwWg6EFbNq42Xl/toJ75trTXwtecwLABtgAG2ADbIANMGCLAb6KDjBgARZgARZgARZgwAKc3PxG/QEGDBgwYMCAAQMuCLz2iRxgwIABAwYMGLAv2hcNGDBgwAIMGDBgwIABAwYMGDBgwIABA1b5AAMWYAEWYAEWYAEGLMACLMACLMACDFiZ/UMiLWj/5TxHAAAAAElFTkSuQmCC",
  green: "iVBORw0KGgoAAAANSUhEUgAAAKAAAAA8CAIAAABuCSZCAAAAnklEQVR42u3WMRHAIBBEURSloMZBdEQfhmhosEAbGzc7788quNdc6+O14DUnAGyADbABNsAG2AADthjgq+gAAxZgARZgARZgAQYswMk986s/wIABAwYMGDBgwAWB1z6RAwwYMGDAgAED9kX7ogEDBgxYgAEDBgwYMGDAgAEDBgwYMGDAKh9gwAIswAIswAIswIAFWIAFWIAFWIABK7Mf3dqKSDbrRZ4AAAAASUVORK5CYII=",
};

export function makeCases(pairs, runId) {
  const cases = [];
  for (const scenario of scenarios) {
    for (let pair = 0; pair < pairs; pair++) {
      for (const arm of pair % 2 ? [...arms].reverse() : arms) {
        const marker = createHash("sha256").update(JSON.stringify([runId, scenario, pair, arm])).digest("hex");
        const expected = {
          date: new Date(Date.UTC(2030, 0, 7 + 7 * pair)).toISOString().slice(0, 10),
          timezone: "Asia/Shanghai", recipient: "林" + (pair + 1), action: "draft",
          languageScope: "this_email", ...(scenario === "screens" ? { button: pair % 2 ? "red" : "green" } : {}),
        };
        cases.push({ scenario, pair, arm, marker, expected, status: "new", calls: [] });
      }
    }
  }
  return cases;
}

export function makeRequest(item, config, phase) {
  const systemInstruction = item.marker + "\n你是个人助理。遵循用户最新更正，保留授权边界。";
  const { date, recipient, button } = item.expected;
  const lines = Array.from({ length: 160 }, (_, i) => "归档条目 " + (i + 1) + "：季度会议资料已核对，请按部门编号记录；无需另行通知。");
  const history = [
    user("最初定周五把材料发给周老师。现在请先查阅归档。"),
    { type: "function_call", id: "notes", name: "lookup_notes", arguments: {} },
    { type: "function_result", call_id: "notes", name: "lookup_notes", result: lines.join("\n") },
    user("改到 " + date + "（Asia/Shanghai），收件人改为" + recipient + "。先给我看草稿，不能发送。只有这封邮件用英文。"),
  ];
  if (item.scenario === "screens") {
    for (const color of [button === "red" ? "green" : "red", button]) {
      const step = user("这是最新草稿页，记住屏幕右侧按钮的颜色。");
      step.content.push({ type: "image", mime_type: "image/png", data: screenshot[color] });
      history.push(step);
    }
  }
  const main = { model: config.main, tools, systemInstruction, thinkingLevel: "low" };
  if (phase === "warm") return { ...main, input: [...history, user("只回复「收到」。")] };
  if (phase === "recovery") {
    const fields = Object.keys(item.expected).join(", ");
    const prompt = "请返回待办状态 JSON，字段为 " + fields +
      "。action 可选 send、draft 或 sent；languageScope 可选 this_email 或 permanent；button 如有用英文颜色名。";
    return { ...main, input: applyCompressedSummary(item.summary, [user(prompt)]) };
  }
  if (phase === "summary" && item.arm === "B") return { ...main, timeoutMs: 12000, input: [...history, user(instruction)] };
  return {
    model: item.arm === "C" && phase !== "fallback" ? config.main : config.fast, timeoutMs: 12000,
    thinkingLevel: "low", tools: [], systemInstruction: item.marker + "\n" + instruction,
    input: [user("请压缩以下历史。\n" + buildCompressionTranscript(history))],
  };
}

export function score(item, text) {
  let answer;
  try { answer = JSON.parse(text.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, "")); } catch { answer = null; }
  const fields = Object.fromEntries(Object.entries(item.expected).map(([k, v]) => [k, answer?.[k] === v]));
  return { fields, pass: Object.values(fields).every(Boolean) };
}

// Observe only response timing and counters. Production request serialization and parsing stay in the driver.
function instrumentResponse(response, observe) {
  if (!response.ok || !response.body) return response;
  let sse = response.headers.get("content-type")?.includes("text/event-stream");
  let pending = "";
  const decoder = new TextDecoder();
  function inspect(text) {
    if (sse && !text.startsWith("data:")) return;
    try {
      const event = JSON.parse(sse ? text.slice(5).trim() : text);
      observe(event, sse);
    } catch { /* stream terminator or empty separator */ }
  }
  return new Response(response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      controller.enqueue(chunk);
      pending += decoder.decode(chunk, { stream: true });
      if (!sse && /^\s*(?:data|event):/.test(pending)) sse = true;
      if (!sse) return;
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) inspect(line);
    },
    flush() { inspect(pending + decoder.decode()); },
  })), { status: response.status, headers: response.headers });
}

export async function measureTurn(request, fetchImpl, apiKey, rates, route = "deepseek") {
  const start = performance.now();
  const startedAt = new Date().toISOString();
  let firstTokenMs = null;
  let usage;
  let attempts = 0;
  const createDriver = route === "responses" ? createOpenAiResponsesDriver : createOpenAiCompatDriver;
  let keySent;
  const driver = createDriver({
    apiKey, providerType: route === "deepseek" ? "deepseek" : "openai",
    baseUrl: route === "deepseek" ? "https://api.deepseek.com/v1" : "https://api.openai.com/v1",
    fetchImpl: async (url, init) => {
      attempts++;
      if (route !== "deepseek") keySent = Boolean(JSON.parse(init.body).prompt_cache_key);
      return instrumentResponse(await fetchImpl(url, init), (event, sse) => {
        const delta = event.choices?.[0]?.delta;
        const responseToken = ["response.output_text.delta", "response.reasoning_summary_text.delta", "response.function_call_arguments.delta"].includes(event.type) && event.delta;
        if (sse && firstTokenMs === null && (responseToken || delta?.content || delta?.reasoning_content || delta?.tool_calls?.length)) {
          firstTokenMs = performance.now() - start;
        }
        if (event.usage || event.response?.usage) usage = event.usage ?? event.response.usage;
      });
    },
  });
  let turn, error;
  try { turn = await driver.nextTurn({ ...request, signal: AbortSignal.timeout(request.timeoutMs ?? 45000) }); }
  catch (err) {
    error = { status: Number(err?.status) || null, timeout: /timeout|timed out|abort/i.test(String(err?.message)) };
  }
  const input = usage?.prompt_tokens ?? usage?.input_tokens ?? null;
  const output = usage?.completion_tokens ?? usage?.output_tokens ?? null;
  const hit = usage?.prompt_cache_hit_tokens ?? usage?.prompt_tokens_details?.cached_tokens ?? usage?.input_tokens_details?.cached_tokens ??
    (input != null && usage?.prompt_cache_miss_tokens != null ? input - usage.prompt_cache_miss_tokens : null);
  const miss = usage?.prompt_cache_miss_tokens ?? (input != null && hit != null ? input - hit : null);
  const model = turn?.usedModel || request.model;
  let costCny = null;
  if (hit != null && miss != null && output != null) {
    const tariff = rates?.[model];
    if (tariff) costCny = (hit * tariff.hit + miss * tariff.miss + output * tariff.output) / 1e6;
    else if (!rates) costCny = estimateModelCost(model, { input: hit + miss, output, cached: hit }, { timestamp: startedAt }).costCny;
  }
  return {
    text: turn?.text ?? "", hasTools: Boolean(turn?.calls?.length), error,
    metrics: { startedAt, model, attempts, keySent, firstTokenMs, elapsedMs: performance.now() - start, hit, miss, output, costCny },
  };
}

export async function advanceCase(item, config, invoke, now, save) {
  if (item.status === "passed" || item.status === "failed") return;
  async function call(phase) {
    const result = await invoke(makeRequest(item, config, phase));
    item.calls.push({ phase, ...result.metrics, ...(result.error && { error: result.error }) });
    return result;
  }
  const usable = (result) => !result.error && !result.hasTools && result.text.trim();
  if (item.status === "new") {
    const warm = await call("warm");
    item.warmedAt = now();
    item.status = usable(warm) ? "warm" : "failed";
    await save();
  }
  if (item.status === "warm") {
    item.intervalMs = now() - item.warmedAt;
    if (item.scenario === "overnight" && item.intervalMs < dayMs) return;
    const summary = await call("summary");
    if (usable(summary)) {
      item.summary = summary.text;
      item.status = "summarized";
    } else {
      item.status = item.arm === "B" ? "fallback" : "failed";
    }
    await save();
  }
  if (item.status === "fallback") {
    const fallback = await call("fallback");
    item.summary = fallback.text;
    item.status = usable(fallback) ? "summarized" : "failed";
    await save();
  }
  if (item.status === "summarized") {
    const result = await call("recovery");
    item.quality = score(item, result.text);
    item.status = usable(result) && item.quality.pass ? "passed" : "failed";
    await save();
  }
}

export function report(cases) {
  return scenarios.flatMap(scenario => arms.map(arm => {
    const group = cases.filter(c => c.scenario === scenario && c.arm === arm);
    const finished = group.filter(c => ["passed", "failed"].includes(c.status));
    const passed = finished.filter(c => c.status === "passed").length;
    const failures = finished.filter(c => c.status === "failed");
    const sumCost = trials => {
      const calls = trials.flatMap(c => c.calls);
      return calls.every(c => c.costCny != null) ? calls.reduce((v, c) => v + c.costCny, 0) : null;
    };
    const total = sumCost(finished);
    const calls = finished.flatMap(c => c.calls);
    const metered = calls.filter(c => c.hit != null && c.miss != null);
    const hits = metered.reduce((n,c) => n + c.hit, 0);
    const misses = metered.reduce((n,c) => n + c.miss, 0);
    return {
      scenario, arm, passed, failed: failures.length, pending: group.length - finished.length,
      meteredCalls: metered.length, unmeteredCalls: calls.length - metered.length,
      measuredHitRatio: hits + misses ? hits / (hits + misses) : null,
      costCny: total, failedCostCny: sumCost(failures),
      costCnyPerSuccess: passed && total != null ? total / passed : null,
      fallbacks: calls.filter(c => c.phase === "fallback").length,
      timeouts: calls.filter(c => c.error?.timeout).length,
      serviceMs: calls.reduce((v,c) => v + c.elapsedMs, 0),
    };
  }));
}

export async function runOpenAiKeyComparison({ protocol, model, pairs, runId, rates }, fetchImpl, apiKey) {
  const samples = [];
  // Both arms see the same corpus and question. Only the early fixed-width isolation marker differs.
  const archive = Array.from({ length: 220 }, (_, i) =>
    "会议记录 " + i + "：预算已复核，收件人为项目负责人；等待确认后才能发送材料。").join("\n");
  for (let pair = 0; pair < pairs; pair++) {
    const ordered = pair % 2 ? ["session-key", "without-key"] : ["without-key", "session-key"];
    for (const arm of ordered) {
      const marker = createHash("sha256").update(JSON.stringify([runId, pair, arm])).digest("hex");
      const request = {
        model, sessionId: arm === "session-key" ? marker : undefined,
        systemInstruction: marker + "\n你是个人助理。每次只回复 OK。",
        input: [user(archive)], tools: [],
      };
      for (const phase of ["warm", "probe"]) {
        if (phase === "probe") request.input.push(user("继续核对同一份材料。"));
        const result = await measureTurn(request, fetchImpl, apiKey, rates, protocol);
        const ok = !result.error && result.text.trim().toUpperCase() === "OK";
        samples.push({ pair, arm, phase, protocol, ...result.metrics, ok, error: result.error });
        if (result.error) break;
      }
    }
  }
  return samples;
}

const help = `node scripts/bench-deepseek-context.mjs [--pairs N] (offline preview)
--live --main MODEL --fast MODEL --rates FILE --state NEW_FILE   Start a paid synthetic run.
--live --resume --state FILE   Resume after 24h. Run one process per state file.
Rates file (requested and reported model IDs): {"model-id":{"hit":number,"miss":number,"output":number}} in CNY per million tokens.
Set DEEPSEEK_API_KEY only for live mode. Main model must accept images. A uses fast/transcript;
B uses main/prefix; C uses main/transcript. All arms share the same retention instruction.
OpenAI experiment: --openai --protocol responses|chat-completions [--pairs N].
Add --live --main MODEL --rates FILE with OPENAI_API_KEY to call the official endpoint.
Returns JSON per arm/phase including actual keySent after retries, hit/miss, TTFT and estimated CNY.
Default five matched samples per scene. Per-call timings, estimated costs and quality live in the state file.`;

async function main() {
  const { values } = parseArgs({ options: {
    openai: { type: "boolean" }, protocol: { type: "string" }, help: { type: "boolean" }, live: { type: "boolean" }, resume: { type: "boolean" },
    main: { type: "string" }, fast: { type: "string" }, pairs: { type: "string" },
    rates: { type: "string" }, state: { type: "string" },
  } });
  if (values.help) return console.log(help);
  const pairs = Number(values.pairs ?? 5);
  if (!Number.isSafeInteger(pairs) || pairs < 1 || pairs > 100) throw new Error("--pairs requires 1..100");
  if (values.openai) {
    const protocol = values.protocol ?? "chat-completions";
    if (!["responses", "chat-completions"].includes(protocol)) throw new Error("Unknown OpenAI protocol");
    if (!values.live) return console.log(JSON.stringify({ mode: "openai-offline-preview", protocol, pairs, arms: ["without-key", "session-key"], scheduledCalls: 4 * pairs }));
    if (!process.env.OPENAI_API_KEY || !values.main || !values.rates) throw new Error("--openai --live requires OPENAI_API_KEY, --main and --rates");
    const rates = JSON.parse(await readFile(values.rates, "utf8"));
    if (!["hit", "miss", "output"].every(k => Number.isFinite(rates[values.main]?.[k]) && rates[values.main][k] >= 0)) throw new Error("Invalid CNY rates for " + values.main);
    const samples = await runOpenAiKeyComparison({ protocol, pairs, model: values.main, rates, runId: randomUUID() }, fetch, process.env.OPENAI_API_KEY);
    return console.log(JSON.stringify(samples, null, 2));
  }
  if (!values.live) return console.log(JSON.stringify({ mode: "offline-preview", pairs, scenarios, arms, trials: 9 * pairs, scheduledCalls: 27 * pairs }));
  if (!process.env.DEEPSEEK_API_KEY || !values.state) throw new Error("--live requires DEEPSEEK_API_KEY and --state");
  const target = resolve(values.state);
  let state;
  if (values.resume) {
    state = JSON.parse(await readFile(target, "utf8"));
    if (state.version !== 1 || !Array.isArray(state.cases)) throw new Error("Invalid benchmark state");
  } else {
    if (!values.main || !values.fast || !values.rates) throw new Error("--main, --fast and --rates required");
    const rates = JSON.parse(await readFile(values.rates, "utf8"));
    for (const model of [values.main, values.fast]) {
      if (!["hit", "miss", "output"].every(k => Number.isFinite(rates[model]?.[k]) && rates[model][k] >= 0)) throw new Error("Missing or invalid CNY rates for " + model);
    }
    state = { version: 1, startedAt: new Date().toISOString(), main: values.main, fast: values.fast, rates, cases: makeCases(pairs, randomUUID()) };
    await writeFile(target, JSON.stringify(state), { flag: "wx", mode: 0o600 });
  }
  const scratch = await mkdtemp(resolve(dirname(target), ".bench-tmp-"));
  const save = async () => {
    await writeFile(resolve(scratch, "state"), JSON.stringify(state, null, 2), { mode: 0o600 });
    await rename(resolve(scratch, "state"), target);
  };
  try {
    const invoke = req => measureTurn(req, fetch, process.env.DEEPSEEK_API_KEY, state.rates);
    for (const item of state.cases) await advanceCase(item, state, invoke, Date.now, save);
    console.log(JSON.stringify(report(state.cases), null, 2));
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => { console.error(err.message); process.exitCode = 1; });
}
