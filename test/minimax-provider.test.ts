import test from "node:test";
import assert from "node:assert/strict";
import {
  PROVIDER_TYPES,
  fetchProviderModels,
  normalizeProvidersConfig,
} from "../src/agent/providers/registry.js";
import {
  createOpenAiCompatDriver,
  createMiniMaxBusinessError,
  openAiResponseToTurn,
} from "../src/agent/providers/openai-compat-driver.js";
import { createOpenAiResponsesDriver } from "../src/agent/providers/openai-responses-driver.js";
import { formatErrorWithCause } from "../src/agent/providers/transport-errors.js";
import { formatStreamProgressSummary } from "../src/agent/thinking-summarizer.js";
import { compactThinkingSummary, containsInternalProgressDetails } from "../src/shared/thinking-summary.js";
import {
  accumulateSessionUsagePatch,
  buildSessionCostSummary,
  estimateModelCost,
  getModelPricing,
  getProviderBillingCurrency,
  inferProviderForModel,
} from "../src/agent/pricing.js";
import { getModelContextWindow } from "../src/shared/context-compression.js";
import { isContextOverflowError } from "../src/agent/context.js";
import { isModelUnavailableError } from "../src/agent/router.js";
import { computeClientSessionSummary, estimateClientTurnCost } from "../src/web/state/helpers.js";

const TOOLS = [
  {
    name: "get_weather",
    description: "Get weather",
    parameters: {
      type: "object",
      properties: { location: { type: "string" } },
      required: ["location"],
    },
  },
];

test("MiniMax M3 prices each request by its total input, including cache hits", () => {
  const cases = [
    { model: "MiniMax-M3", input: 512_000, cached: 500_000, costCny: 0.3192 },
    { model: "mm::models/MiniMax-M3", input: 512_001, cached: 500_001, costCny: 0.63840084 },
    { model: "MiniMax-M3", input: 600_000, cached: 500_000, costCny: 1.008 },
    { model: "MiniMax-M3.1-Flash", input: 600_000, cached: 500_000, costCny: 0.19 },
  ];
  for (const { model, input, cached, costCny } of cases) {
    const usage = { input, cached, output: 10_000 };
    assert.equal(estimateModelCost(model, usage).costCny, Number(costCny.toFixed(4)), model);
    assert.ok(Math.abs(estimateClientTurnCost([], model, usage).costCny - costCny) < 1e-9, model);
  }
});

test("MiniMax M3 session totals sum request costs without applying the tier to aggregate input", () => {
  const model = "MiniMax-M3";
  let session = { model };
  for (const input of [400_000, 400_000, 600_000]) {
    session = { ...session, ...accumulateSessionUsagePatch(session, { model, input }) };
  }
  assert.equal(buildSessionCostSummary(session).estimatedCostCny, 4.2);
  assert.equal(buildSessionCostSummary({
    model,
    usage: { input: 800_000, output: 0 },
    usageByModel: { [model]: { input: 800_000, output: 0, calls: 2 } },
  }).estimatedCostCny, 1.68);
});

test("MiniMax M3 keeps a known request's charge when older aggregate usage has no request boundaries", () => {
  const model = "MiniMax-M3";
  const cases = [
    { knownInput: 400_000, totalInput: 600_000, costCny: 1.26 },
    { knownInput: 600_000, totalInput: 800_000, costCny: 2.94 },
  ];
  for (const { knownInput, totalInput, costCny } of cases) {
    const usagePatch = accumulateSessionUsagePatch({ model }, { model, input: knownInput });
    const session = { model, ...usagePatch, usage: { input: totalInput, output: 0 } };
    assert.equal(buildSessionCostSummary(session).estimatedCostCny, costCny);
  }
});

test("MiniMax M3 keeps a new long-context charge when appending to a legacy session", () => {
  const model = "MiniMax-M3";
  const legacyUsage = { input: 200_000, output: 0, calls: 1 };
  const session = { model, usage: legacyUsage, usageByModel: { [model]: legacyUsage } };
  const patch = accumulateSessionUsagePatch(session, { model, input: 600_000 });
  assert.equal(buildSessionCostSummary({ ...session, ...patch }).estimatedCostCny, 2.94);
});

test("MiniMax M3 preserves per-request charges when the provider billing currency changes", () => {
  const model = "MiniMax-M3";
  const providerId = "minimax";
  const cnyProviders = normalizeProvidersConfig([{ id: providerId, type: "minimax", models: [model] }], "");
  const usdProviders = cnyProviders.map((provider) => ({ ...provider, billingCurrency: "USD" as const }));
  let session = { model };
  for (const input of [600_000, 200_000]) {
    session = { ...session, ...accumulateSessionUsagePatch(session, { providerId, model, input }, { providers: cnyProviders }) };
  }
  assert.equal(buildSessionCostSummary(session, { providers: usdProviders }).estimatedCostCny, 2.94);
  const snapshot = session as { usageByProviderModel?: Record<string, unknown> };
  assert.equal(computeClientSessionSummary({
    providers: usdProviders,
    sessionUsageByProviderModel: snapshot.usageByProviderModel || {},
    sessionUsageByModel: {},
    usage: { input: 800_000, output: 0 },
    lastObservedModel: model,
  }).costCny, 2.94);
  const patch = accumulateSessionUsagePatch(session, { providerId, model, input: 600_000 }, { providers: usdProviders });
  assert.equal(buildSessionCostSummary({ ...session, ...patch }, { providers: usdProviders }).estimatedCostCny, 5.46);
});

const INPUT = [{ type: "user_input", content: [{ type: "text", text: "hi" }] }];

function jsonResponse(body: any, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sseResponse(chunks: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const ch of chunks) controller.enqueue(enc.encode(ch));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

test("minimax provider preset normalizes to the official CN endpoint with CNY billing", () => {
  assert.ok(PROVIDER_TYPES.includes("minimax"));
  const [entry] = normalizeProvidersConfig([{ id: "mm-1", type: "minimax", apiKey: "sk-mm" }], "");
  assert.equal(entry.type, "minimax");
  assert.equal(entry.name, "MiniMax");
  assert.equal(entry.baseUrl, "https://api.minimax.cn/v1");
  assert.equal(entry.billingCurrency, "CNY");
  assert.deepEqual(entry.models, ["MiniMax-M4", "MiniMax-M3.1-Flash"]);
});

test("fetchProviderModels keeps only MiniMax text models and falls back to presets", async () => {
  const remote = await fetchProviderModels(
    { type: "minimax", apiKey: "sk-mm" },
    {
      fetchImpl: async () =>
        jsonResponse({
          data: [
            { id: "MiniMax-M3" },
            { id: "MiniMax-H3-Image" },
            { id: "MiniMax-M3.1-Flash" },
            { id: "MiniMax-M4" },
            { id: "speech-2.8-hd" },
          ],
        }),
    }
  );
  assert.equal(remote.ok, true);
  assert.equal(remote.source, "remote");
  assert.deepEqual(remote.models, ["MiniMax-M4", "MiniMax-M3.1-Flash", "MiniMax-M3"]);

  const fallback = await fetchProviderModels(
    { type: "minimax", apiKey: "sk-mm" },
    { fetchImpl: async () => jsonResponse({ error: { message: "not found" } }, 404) }
  );
  assert.equal(fallback.ok, true);
  assert.equal(fallback.source, "fallback");
  assert.deepEqual(fallback.models, ["MiniMax-M4", "MiniMax-M3.1-Flash"]);
  assert.ok(fallback.warning);
});

test("minimax driver maps thinking levels without ever sending none / disabled", async () => {
  const requests: any[] = [];
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    fetchImpl: async (_url: any, init: any) => {
      requests.push(JSON.parse(init.body as string));
      return jsonResponse({
        model: "MiniMax-M4",
        choices: [{ message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      });
    },
  });

  await driver.nextTurn({ model: "MiniMax-M4", thinkingLevel: "none", tools: TOOLS, input: INPUT });
  assert.equal(requests[0].reasoning_effort, "low");
  assert.equal(requests[0].reasoning_split, true);
  assert.equal(requests[0].thinking, undefined);
  assert.equal(requests[0].tool_choice, undefined, "MiniMax documents no tool_choice parameter");
  assert.ok(Array.isArray(requests[0].tools));
  assert.equal(requests[0].prompt_cache_key, undefined, "MiniMax caches by prefix, not by cache key");

  await driver.nextTurn({ model: "MiniMax-M4", thinkingLevel: "xhigh", input: INPUT });
  assert.equal(requests[1].reasoning_effort, "xhigh");

  await driver.nextTurn({ model: "MiniMax-M3.1-Flash", thinkingLevel: "medium", input: INPUT });
  assert.equal(requests[2].reasoning_effort, "medium");

  // M3 ignores reasoning_effort but may disable thinking entirely
  await driver.nextTurn({ model: "MiniMax-M3", thinkingLevel: "none", input: INPUT });
  assert.equal(requests[3].reasoning_effort, undefined);
  assert.deepEqual(requests[3].thinking, { type: "disabled" });

  // Self-hosted / unknown MiniMax routes get no thinking controls at all
  await driver.nextTurn({ model: "MiniMax-M2.7", thinkingLevel: "high", input: INPUT });
  assert.equal(requests[4].reasoning_effort, undefined);
  assert.equal(requests[4].reasoning_split, undefined);
  assert.equal(requests[4].thinking, undefined);
});

test("minimax driver retries transient base_resp errors and classifies the rest", async () => {
  let calls = 0;
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ base_resp: { status_code: 1002, status_msg: "请求频率超限" } });
      }
      return jsonResponse({
        model: "MiniMax-M4",
        choices: [{ message: { role: "assistant", content: "recovered" } }],
      });
    },
  });
  const turn = await driver.nextTurn({ model: "MiniMax-M4", thinkingLevel: "low", input: INPUT });
  assert.equal(calls, 2);
  assert.equal(turn.text, "recovered");

  const overflow = createMiniMaxBusinessError({ status_code: 1039, status_msg: "Token 超出限制" });
  assert.equal(isContextOverflowError(overflow), true);

  const missing = createMiniMaxBusinessError({ status_code: 2022, status_msg: "模型不存在" });
  assert.equal(isModelUnavailableError(missing), true);

  const balance = createMiniMaxBusinessError({ status_code: 1008, status_msg: "余额不足" });
  assert.equal(isModelUnavailableError(balance), true);

  assert.equal(createMiniMaxBusinessError({ status_code: 0, status_msg: "" }), null);
  assert.equal(createMiniMaxBusinessError(undefined), null);
});

test("minimax driver falls back to the fallback model when the primary model is retired", async () => {
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    fetchImpl: async (_url: any, init: any) => {
      const body = JSON.parse(init.body as string);
      if (body.model === "MiniMax-M2.7") {
        return jsonResponse({ base_resp: { status_code: 2069, status_msg: "模型已下线" } });
      }
      return jsonResponse({
        model: "MiniMax-M4",
        choices: [{ message: { role: "assistant", content: "fallback ok" } }],
      });
    },
  });
  const turn = await driver.nextTurn({
    model: "MiniMax-M2.7",
    fallbackModel: "MiniMax-M4",
    thinkingLevel: "low",
    input: INPUT,
  });
  assert.equal(turn.text, "fallback ok");
  assert.equal(turn.usedModel, "MiniMax-M4");
});

test("minimax driver drops thinking controls once when a proxy rejects them", async () => {
  const requests: any[] = [];
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://minimax.internal.example/v1",
    providerType: "minimax",
    fetchImpl: async (_url: any, init: any) => {
      const body = JSON.parse(init.body as string);
      requests.push(body);
      if (requests.length === 1) {
        return jsonResponse({ base_resp: { status_code: 2013, status_msg: "参数错误 reasoning_split" } });
      }
      return jsonResponse({
        model: "MiniMax-M4",
        choices: [{ message: { role: "assistant", content: "ok" } }],
      });
    },
  });
  const turn = await driver.nextTurn({ model: "MiniMax-M4", thinkingLevel: "high", input: INPUT });
  assert.equal(requests.length, 2);
  assert.equal(requests[0].reasoning_split, true);
  assert.equal(requests[1].reasoning_split, undefined);
  assert.equal(requests[1].reasoning_effort, undefined);
  assert.equal(turn.text, "ok");
});

test("minimax streaming keeps reasoning_content separate and reports cache hits", async () => {
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    fetchImpl: async () =>
      sseResponse([
        `data: ${JSON.stringify({ model: "MiniMax-M4", choices: [{ delta: { reasoning_content: "先看工具" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "好的" } }] })}\n\n`,
        `data: ${JSON.stringify({
          choices: [{ delta: {}, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 300,
            total_tokens: 1500,
            prompt_tokens_details: { cached_tokens: 800 },
          },
          base_resp: { status_code: 0, status_msg: "" },
        })}\n\n`,
        "data: [DONE]\n\n",
      ]),
  });
  const turn = await driver.nextTurn({ model: "MiniMax-M4", thinkingLevel: "low", input: INPUT });
  assert.deepEqual(turn.thoughts, ["先看工具"]);
  assert.equal(turn.text, "好的");
  assert.equal(turn.usage?.input, 1200);
  assert.equal(turn.usage?.cached, 800);
  assert.equal(turn.usage?.output, 300);
});

test("minimax SSE business errors surface instead of being treated as empty turns", async () => {
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    fetchImpl: async () =>
      sseResponse([
        `data: ${JSON.stringify({ base_resp: { status_code: 1008, status_msg: "余额不足" } })}\n\n`,
        "data: [DONE]\n\n",
      ]),
  });
  await assert.rejects(
    () => driver.nextTurn({ model: "MiniMax-M4", thinkingLevel: "low", input: INPUT }),
    /1008/
  );
});

test("think tags are lifted back into thoughts for MiniMax gateways without reasoning_split", () => {
  const turn = openAiResponseToTurn(
    {
      model: "MiniMax-M4",
      choices: [
        {
          message: {
            role: "assistant",
            content: "<think>内部推理</think>最终回答",
          },
        },
      ],
    },
    "MiniMax-M4",
    undefined,
    { extractThinkTags: true }
  );
  assert.deepEqual(turn.thoughts, ["内部推理"]);
  assert.equal(turn.text, "最终回答");
});

test("minimax pricing uses CNY rates with cache-read pricing and 1M context", () => {
  const m4 = getModelPricing("MiniMax-M4");
  assert.equal(m4.currency, "CNY");
  assert.equal(m4.inputPer1M, 5.0);
  assert.equal(m4.cachedInputPer1M, 0.3);
  assert.equal(m4.outputPer1M, 20.0);
  assert.equal(getModelPricing("MiniMax-M3.1-Flash").inputPer1M, 1.0);
  assert.equal(getModelPricing("minimax-m3").outputPer1M, 8.4);

  const est = estimateModelCost(
    "MiniMax-M4",
    { input: 1_000_000, output: 100_000, cached: 900_000 },
    { providerCurrency: "CNY" }
  );
  assert.ok(Math.abs(est.costNative - 2.77) < 1e-6, `costNative=${est.costNative}`);
  assert.ok(Math.abs(est.costCny - 2.77) < 1e-6, `costCny=${est.costCny}`);

  assert.equal(getModelContextWindow("MiniMax-M4"), 1_000_000);
  assert.equal(getModelContextWindow("mm::MiniMax-M3.1-Flash"), 1_000_000);

  const providers = [
    { id: "mm-1", type: "minimax", name: "MiniMax", apiKey: "", baseUrl: "", models: ["MiniMax-M4"], imageModels: [], enabled: true },
  ] as any;
  assert.equal(getProviderBillingCurrency(providers[0]), "CNY");
  assert.equal(inferProviderForModel("MiniMax-M4", providers).providerId, "mm-1");
});

test("minimax driver retries mid-stream SSE terminated errors with UND_ERR_SOCKET cause", async () => {
  const enc = new TextEncoder();
  let calls = 0;
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              enc.encode(`data: ${JSON.stringify({ model: "MiniMax-M4", choices: [{ delta: { reasoning_content: "partial" } }] })}\n\n`)
            );
            const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
            controller.error(new TypeError("terminated", { cause }));
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return sseResponse([
        `data: ${JSON.stringify({ model: "MiniMax-M4", choices: [{ delta: { content: "stream recovered" }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    },
  });

  const turn = await driver.nextTurn({
    model: "MiniMax-M4",
    thinkingLevel: "high",
    input: INPUT,
  });
  assert.equal(calls, 2);
  assert.equal(turn.text, "stream recovered");
});

test("compat driver retries transient transport drops even with distinct fallbackModel while failing fast on 503", async () => {
  const seenModels: string[] = [];
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    fetchImpl: async (_url: any, init: any) => {
      const body = JSON.parse(init.body as string);
      seenModels.push(body.model);
      if (seenModels.length === 1) {
        const cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        throw new TypeError("fetch failed", { cause });
      }
      if (seenModels.length === 2) {
        throw new TypeError("terminated");
      }
      return jsonResponse({
        model: body.model,
        choices: [{ message: { role: "assistant", content: "primary recovered" } }],
      });
    },
  });

  const turn = await driver.nextTurn({
    model: "MiniMax-M3.1-Flash",
    fallbackModel: "MiniMax-M4",
    thinkingLevel: "low",
    input: INPUT,
  });
  assert.deepEqual(seenModels, ["MiniMax-M3.1-Flash", "MiniMax-M3.1-Flash", "MiniMax-M3.1-Flash"]);
  assert.equal(turn.text, "primary recovered");

  // 503 / 2069 availability failures still fail over immediately without retrying primary
  const failoverModels: string[] = [];
  const failoverDriver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    fetchImpl: async (_url: any, init: any) => {
      const body = JSON.parse(init.body as string);
      failoverModels.push(body.model);
      if (body.model === "MiniMax-M3.1-Flash") {
        return jsonResponse({ error: { message: "overloaded" } }, 503);
      }
      return jsonResponse({
        model: "MiniMax-M4",
        choices: [{ message: { role: "assistant", content: "fallback ok" } }],
      });
    },
  });

  const failoverTurn = await failoverDriver.nextTurn({
    model: "MiniMax-M3.1-Flash",
    fallbackModel: "MiniMax-M4",
    thinkingLevel: "low",
    input: INPUT,
  });
  assert.deepEqual(failoverModels, ["MiniMax-M3.1-Flash", "MiniMax-M4"]);
  assert.equal(failoverTurn.text, "fallback ok");
});

test("openai responses driver retries terminated and fetch failed even with distinct fallbackModel", async () => {
  const seenModels: string[] = [];
  const driver = createOpenAiResponsesDriver({
    apiKey: "sk-oa",
    baseUrl: "https://api.openai.com/v1",
    fetchImpl: async (_url: any, init: any) => {
      const body = JSON.parse(init.body as string);
      seenModels.push(body.model);
      if (seenModels.length === 1) {
        throw new TypeError("terminated");
      }
      if (seenModels.length === 2) {
        const cause = Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" });
        throw new TypeError("fetch failed", { cause });
      }
      return jsonResponse({
        model: body.model,
        output: [{ type: "message", content: [{ type: "output_text", text: "responses recovered" }] }],
        usage: { input_tokens: 10, output_tokens: 5 },
      });
    },
  });

  const turn = await driver.nextTurn({
    model: "gpt-6-luna",
    fallbackModel: "gpt-6.2-sol",
    thinkingLevel: "low",
    input: INPUT,
  });
  assert.deepEqual(seenModels, ["gpt-6-luna", "gpt-6-luna", "gpt-6-luna"]);
  assert.equal(turn.text, "responses recovered");
});

test("formatErrorWithCause surfaces nested codes/messages, deduplicates, and handles cycles", () => {
  const cause = Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" });
  const err = new TypeError("fetch failed", { cause });
  assert.equal(
    formatErrorWithCause(err),
    "fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error)"
  );

  const dupErr = new TypeError("fetch failed", { cause: new Error("fetch failed") });
  assert.equal(formatErrorWithCause(dupErr), "fetch failed");

  const plainErr = new Error("plain failure");
  assert.equal(formatErrorWithCause(plainErr), "plain failure");

  const cyclicA: any = new Error("terminated");
  const cyclicB: any = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET", cause: cyclicA });
  cyclicA.cause = cyclicB;
  assert.equal(formatErrorWithCause(cyclicA), "terminated (UND_ERR_SOCKET: other side closed)");
});

test("compat driver emits throttled onStreamProgress phases and formats valid Chinese summaries", async () => {
  const events: any[] = [];
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    streamProgressMinDelayMs: 0,
    streamProgressIntervalMs: 10_000,
    fetchImpl: async () =>
      sseResponse([
        `data: ${JSON.stringify({ model: "MiniMax-M4", choices: [{ delta: { reasoning_content: "thinking step 1" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "thinking step 2" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "write_file", arguments: '{"path":"/tmp/a.html"}' } }] } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "已写入文件" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]),
  });

  await driver.nextTurn({
    model: "MiniMax-M4",
    thinkingLevel: "high",
    input: INPUT,
    onStreamProgress: (p) => events.push(p),
  });

  assert.deepEqual(
    events.map((e) => e.phase),
    ["thinking", "tool_call", "content"]
  );
  assert.equal(events[1].toolName, "write_file");

  const samples = [
    formatStreamProgressSummary({
      phase: "thinking",
      elapsedMs: 3_000,
      reasoningChars: 120,
      contentChars: 0,
      toolArgChars: 0,
    }),
    formatStreamProgressSummary({
      phase: "thinking",
      elapsedMs: 15_000,
      reasoningChars: 5_000,
      contentChars: 0,
      toolArgChars: 0,
    }),
    formatStreamProgressSummary({
      phase: "thinking",
      elapsedMs: 390_000,
      reasoningChars: 90_000,
      contentChars: 0,
      toolArgChars: 0,
    }),
    formatStreamProgressSummary({
      phase: "tool_call",
      toolName: "write_file",
      elapsedMs: 130_000,
      reasoningChars: 20_000,
      contentChars: 0,
      toolArgChars: 40_000,
    }),
    formatStreamProgressSummary({
      phase: "tool_call",
      toolName: "run_shell",
      elapsedMs: 130_000,
      reasoningChars: 20_000,
      contentChars: 0,
      toolArgChars: 1_000,
    }),
    formatStreamProgressSummary({
      phase: "content",
      elapsedMs: 25_000,
      reasoningChars: 2_000,
      contentChars: 300,
      toolArgChars: 0,
    }),
  ];
  for (const label of samples) {
    const len = Array.from(label).length;
    assert.ok(len >= 8 && len <= 15, `expected 8..15 chars, got ${len}: "${label}"`);
    assert.equal(containsInternalProgressDetails(label), false, `leaked internal detail in "${label}"`);
    assert.equal(compactThinkingSummary(label), label);
  }
});

test("openai responses driver emits onStreamProgress phases across SSE deltas", async () => {
  const events: any[] = [];
  const driver = createOpenAiResponsesDriver({
    apiKey: "sk-oa",
    baseUrl: "https://api.openai.com/v1",
    streamProgressMinDelayMs: 0,
    streamProgressIntervalMs: 10_000,
    fetchImpl: async () =>
      sseResponse([
        `data: ${JSON.stringify({ type: "response.reasoning_summary_text.delta", delta: "plan..." })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "run_shell", arguments: "" } })}\n\n`,
        `data: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"command":"ls"}' })}\n\n`,
        `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "done" })}\n\n`,
        "data: [DONE]\n\n",
      ]),
  });

  await driver.nextTurn({
    model: "gpt-6-luna",
    thinkingLevel: "low",
    input: INPUT,
    onStreamProgress: (p) => events.push(p),
  });

  assert.deepEqual(
    events.map((e) => e.phase),
    ["thinking", "tool_call", "content"]
  );
  assert.equal(events[1].toolName, "run_shell");
});
