import test from "node:test";
import assert from "node:assert/strict";
import { createModel } from "../src/agent/model.js";
import {
  createGeminiDriver,
  isBillingQuotaModelError,
  normalizeInlineImageData,
} from "../src/agent/providers/gemini-driver.js";
import {
  createOpenAiCompatDriver,
  openAiResponseToTurn,
} from "../src/agent/providers/openai-compat-driver.js";
import { createOpenAiResponsesDriver } from "../src/agent/providers/openai-responses-driver.js";
import {
  isModelAvailable,
  resetUnavailableModels,
} from "../src/agent/router.js";

const SAMPLE_INPUT = [{ type: "user_input", content: [{ type: "text", text: "hi" }] }];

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

test("same-provider fallback marks providerId::model key unavailable with 15m 402 cooldown", async () => {
  // 1. OpenAI-compat via createModel
  resetUnavailableModels();
  const compatModel = createModel({
    providers: [
      {
        id: "oa-compat",
        type: "openai-compatible",
        name: "Compat",
        apiKey: "sk-test",
        baseUrl: "https://api.example.com/v1",
        models: ["primary-m", "backup-m"],
        imageModels: [],
        enabled: true,
      },
    ],
    fetchImpl: async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body || "{}"));
      if (body.model === "primary-m") {
        return jsonResponse({ error: { message: "insufficient balance" } }, 402);
      }
      return jsonResponse({
        model: "backup-m",
        choices: [{ message: { role: "assistant", content: "fallback ok" } }],
      });
    },
  });

  const compatTurn = await compatModel.nextTurn({
    model: "oa-compat::primary-m",
    fallbackModel: "oa-compat::backup-m",
    input: SAMPLE_INPUT,
  });
  assert.equal(compatTurn.text, "fallback ok");
  const now = Date.now();
  assert.equal(isModelAvailable("oa-compat::primary-m", now + 2 * 60_000), false);
  assert.equal(isModelAvailable("oa-compat::primary-m", now + 16 * 60_000), true);
  assert.equal(isModelAvailable("primary-m", now + 2 * 60_000), true);

  // 2. OpenAI Responses (ChatGPT OAuth) via createModel
  resetUnavailableModels();
  const respModel = createModel({
    providers: [
      {
        id: "oa-resp",
        type: "openai",
        authMode: "chatgpt-oauth",
        name: "OpenAI",
        apiKey: "",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-5", "gpt-5-mini"],
        imageModels: [],
        enabled: true,
      },
    ],
    openAiOAuth: {
      getValidAccessToken: async () => "oauth-tok",
      isConnected: () => true,
    } as any,
    fetchImpl: async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body || "{}"));
      if (body.model === "gpt-5") {
        return jsonResponse({ error: { message: "Payment Required" } }, 402);
      }
      return jsonResponse({
        model: "gpt-5-mini",
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text: "resp fallback ok" }] }],
      });
    },
  });
  const respTurn = await respModel.nextTurn({
    model: "oa-resp::gpt-5",
    fallbackModel: "oa-resp::gpt-5-mini",
    input: SAMPLE_INPUT,
  });
  assert.equal(respTurn.text, "resp fallback ok");
  const now2 = Date.now();
  assert.equal(isModelAvailable("oa-resp::gpt-5", now2 + 2 * 60_000), false);
  assert.equal(isModelAvailable("oa-resp::gpt-5", now2 + 16 * 60_000), true);
  assert.equal(isModelAvailable("gpt-5", now2 + 2 * 60_000), true);

  // 3. Gemini direct nextTurn & generateImage honor unavailableKey and 15m 402 cooldown
  resetUnavailableModels();
  const gemDriver = createGeminiDriver({
    apiKey: "test-key",
    client: {
      interactions: {
        create: async (params: any) => {
          if (params.model === "gemini-primary" || params.model === "img-primary") {
            throw Object.assign(new Error("HTTP 402 insufficient_quota"), { status: 402 });
          }
          if (params.response_modalities?.includes("image")) {
            return {
              output_image: {
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
                mime_type: "image/png",
              },
            };
          }
          return {
            status: "completed",
            steps: [{ type: "model_output", content: [{ type: "text", text: "gem fallback ok" }] }],
          };
        },
      },
    },
  });

  const gemTurn = await gemDriver.nextTurn({
    model: "gemini-primary",
    fallbackModel: "gemini-backup",
    unavailableKey: "gem-prov::gemini-primary",
    input: SAMPLE_INPUT,
  });
  assert.equal(gemTurn.text, "gem fallback ok");
  const now3 = Date.now();
  assert.equal(isModelAvailable("gem-prov::gemini-primary", now3 + 2 * 60_000), false);
  assert.equal(isModelAvailable("gem-prov::gemini-primary", now3 + 16 * 60_000), true);
  assert.equal(isModelAvailable("gemini-primary", now3 + 2 * 60_000), true);

  const imgRes = await gemDriver.generateImage({
    prompt: "cat",
    model: "img-primary",
    fallbackModel: "img-backup",
    unavailableKey: "gem-prov::img-primary",
  });
  assert.equal(imgRes.usedModel, "img-backup");
  assert.equal(isModelAvailable("gem-prov::img-primary", Date.now() + 2 * 60_000), false);
  assert.equal(isModelAvailable("img-primary", Date.now() + 2 * 60_000), true);
  assert.equal(isBillingQuotaModelError({ status: 402, message: "bad" }), true);
  assert.equal(isBillingQuotaModelError({ status: 503, message: "overloaded" }), false);
  resetUnavailableModels();
});

test("gemini driver preserves cached tokens when only one retry attempt reports total_cached_tokens", async () => {
  let calls = 0;
  const driver = createGeminiDriver({
    apiKey: "test-key",
    client: {
      interactions: {
        create: async () => {
          calls += 1;
          if (calls === 1) {
            return {
              status: "failed",
              steps: [],
              errors: [{ code: "malformed_tool_call", message: "invalid json syntax" }],
              usage: { total_input_tokens: 100, total_output_tokens: 10, total_cached_tokens: 64 },
            };
          }
          return {
            status: "completed",
            steps: [{ type: "model_output", content: [{ type: "text", text: "recovered" }] }],
            usage: { total_input_tokens: 120, total_output_tokens: 20 },
          };
        },
      },
    },
  });

  const turn = await driver.nextTurn({
    model: "gemini-4-argon",
    input: SAMPLE_INPUT,
  });
  assert.equal(turn.text, "recovered");
  assert.equal(calls, 2);
  assert.equal(turn.usage?.input, 220);
  assert.equal(turn.usage?.output, 30);
  assert.equal(turn.usage?.cached, undefined);
});

test("openAiResponseToTurn lifts unclosed trailing <think> tag into thoughts", () => {
  const turn = openAiResponseToTurn(
    {
      model: "MiniMax-M4",
      choices: [
        {
          message: {
            role: "assistant",
            content: "前缀回答<think>被截断的内部推理",
          },
        },
      ],
    },
    "MiniMax-M4",
    undefined,
    { extractThinkTags: true }
  );
  assert.deepEqual(turn.thoughts, ["被截断的内部推理"]);
  assert.equal(turn.text, "前缀回答");
});

test("openai-compat reasoning_effort 400 failure falls through to MiniMax strip-all thinking fallback", async () => {
  const seenPayloads: any[] = [];
  const driver = createOpenAiCompatDriver({
    apiKey: "sk-mm",
    baseUrl: "https://api.minimax.cn/v1",
    providerType: "minimax",
    fetchImpl: async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body || "{}"));
      seenPayloads.push(body);
      if (body.reasoning_effort !== undefined) {
        return jsonResponse({ error: { message: "unsupported parameter reasoning_effort" } }, 400);
      }
      if (body.reasoning_split !== undefined || body.thinking !== undefined) {
        return jsonResponse({ base_resp: { status_code: 2013, status_msg: "invalid params: reasoning_split" } }, 400);
      }
      return jsonResponse({
        model: "MiniMax-M4",
        choices: [{ message: { role: "assistant", content: "stripped ok" } }],
      });
    },
  });

  const turn = await driver.nextTurn({
    model: "MiniMax-M4",
    thinkingLevel: "high",
    input: SAMPLE_INPUT,
  });
  assert.equal(turn.text, "stripped ok");
  assert.equal(seenPayloads.length, 3);
  assert.ok(seenPayloads[0].reasoning_effort !== undefined);
  assert.equal(seenPayloads[1].reasoning_effort, undefined);
  assert.equal(seenPayloads[2].reasoning_effort, undefined);
  assert.equal(seenPayloads[2].reasoning_split, undefined);
  assert.equal(seenPayloads[2].thinking, undefined);
});

test("SSE readers cancel stream on abnormal mid-stream error before releasing lock", async () => {
  let compatCanceled = false;
  const compatDriver = createOpenAiCompatDriver({
    apiKey: "sk-test",
    baseUrl: "https://api.example.com/v1",
    retryDelaysMs: [1],
    fetchImpl: async () => {
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify({ error: { code: 400, message: "bad stream" } })}\n\n`)
          );
        },
        cancel() {
          compatCanceled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  await assert.rejects(() => compatDriver.nextTurn({ model: "gpt-4o", input: SAMPLE_INPUT }));
  assert.equal(compatCanceled, true);

  let respCanceled = false;
  const respDriver = createOpenAiResponsesDriver({
    apiKey: "sk-test",
    baseUrl: "https://api.openai.com/v1",
    retryDelaysMs: [1],
    fetchImpl: async () => {
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            enc.encode(`data: ${JSON.stringify({ type: "response.failed", error: { code: 400, message: "failed stream" } })}\n\n`)
          );
        },
        cancel() {
          respCanceled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  await assert.rejects(() => respDriver.nextTurn({ model: "gpt-5", input: SAMPLE_INPUT }));
  assert.equal(respCanceled, true);
});

test("silent mid-stream EOF triggers retry on Responses driver and empty SSE EOF triggers retry on Compat driver", async () => {
  let respCalls = 0;
  const respDriver = createOpenAiResponsesDriver({
    apiKey: "sk-test",
    baseUrl: "https://api.openai.com/v1",
    retryDelaysMs: [1],
    fetchImpl: async () => {
      respCalls += 1;
      if (respCalls === 1) {
        return sseResponse([
          `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "truncated" })}\n\n`,
        ]);
      }
      return sseResponse([
        `data: ${JSON.stringify({
          type: "response.completed",
          response: {
            model: "gpt-5",
            status: "completed",
            output: [{ type: "message", content: [{ type: "output_text", text: "full answer" }] }],
          },
        })}\n\n`,
      ]);
    },
  });
  const respTurn = await respDriver.nextTurn({ model: "gpt-5", input: SAMPLE_INPUT });
  assert.equal(respCalls, 2);
  assert.equal(respTurn.text, "full answer");

  let compatCalls = 0;
  const compatDriver = createOpenAiCompatDriver({
    apiKey: "sk-test",
    baseUrl: "https://api.example.com/v1",
    retryDelaysMs: [1],
    fetchImpl: async () => {
      compatCalls += 1;
      if (compatCalls === 1) {
        return sseResponse([": keep-alive\n\n"]);
      }
      return sseResponse([
        `data: ${JSON.stringify({ model: "gpt-4o", choices: [{ delta: { content: "recovered" }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    },
  });
  const compatTurn = await compatDriver.nextTurn({ model: "gpt-4o", input: SAMPLE_INPUT });
  assert.equal(compatCalls, 2);
  assert.equal(compatTurn.text, "recovered");
});

test("normalizeInlineImageData rejects non-image data URIs and preserves valid images, SVGs, and PDFs", () => {
  const jpegB64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString("base64");
  const svgB64 = Buffer.from('  <svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64");
  const pdfB64 = Buffer.from("%PDF-1.7\n").toString("base64");

  assert.equal(normalizeInlineImageData("data:image/png;base64,NOT_AN_IMAGE", "image/png"), null);
  assert.equal(normalizeInlineImageData("data:application/pdf;base64,NOT_A_PDF", "application/pdf"), null);
  assert.equal(normalizeInlineImageData("data:image/svg+xml;base64,bm90IHN2Zw==", "image/svg+xml"), null);

  assert.deepEqual(
    normalizeInlineImageData(`data:image/png;base64,${jpegB64}`, "image/png"),
    { data: jpegB64, mimeType: "image/jpeg" }
  );
  assert.deepEqual(
    normalizeInlineImageData(`data:image/svg+xml;base64,${svgB64}`, "image/svg+xml"),
    { data: svgB64, mimeType: "image/svg+xml" }
  );
  assert.deepEqual(
    normalizeInlineImageData(`data:application/pdf;base64,${pdfB64}`, "application/pdf"),
    { data: pdfB64, mimeType: "application/pdf" }
  );

  // Reject unrecognized data URI MIME types and non-SVG XML disguised as image/svg+xml
  const htmlB64 = Buffer.from("<html><body><script>alert(1)</script></body></html>").toString("base64");
  const nonSvgXmlB64 = Buffer.from('<?xml version="1.0" encoding="UTF-8"?><root><svg/></root>').toString("base64");
  const fakeSvgTagB64 = Buffer.from("<svgfoo></svgfoo>").toString("base64");
  const prologSvgB64 = Buffer.from('\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<!-- header -->\n<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString("base64");

  assert.equal(normalizeInlineImageData(`data:text/html;base64,${htmlB64}`, "text/html"), null);
  assert.equal(normalizeInlineImageData(`data:image/svg+xml;base64,${nonSvgXmlB64}`, "image/svg+xml"), null);
  assert.equal(normalizeInlineImageData(`data:image/svg+xml;base64,${fakeSvgTagB64}`, "image/svg+xml"), null);
  assert.deepEqual(
    normalizeInlineImageData(`data:image/svg+xml;base64,${prologSvgB64}`, "image/svg+xml"),
    { data: prologSvgB64, mimeType: "image/svg+xml" }
  );
});

test("openai-compat-driver throws premature close and retries on truncated <think> or partial tool_calls JSON EOF", async () => {
  // 1. Truncated <think> without finish_reason/[DONE] retries and succeeds
  let thinkCalls = 0;
  const thinkDriver = createOpenAiCompatDriver({
    fetchImpl: async () => {
      thinkCalls += 1;
      if (thinkCalls === 1) {
        return sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { content: "<think>analyzing..." } }] })}\n\n`,
        ]);
      }
      return sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "<think>done</think>final" }, finish_reason: "stop" }] })}\n\n`,
        "data: [DONE]\n\n",
      ]);
    },
  });
  const thinkTurn = await thinkDriver.nextTurn({ model: "gpt-4o", input: SAMPLE_INPUT });
  assert.equal(thinkCalls, 2);
  assert.match(thinkTurn.text || "", /final/);

  // 2. Partial/unparseable tool_calls arguments without finish_reason/[DONE] retries and succeeds
  let toolCallsAttempts = 0;
  const toolDriver = createOpenAiCompatDriver({
    fetchImpl: async () => {
      toolCallsAttempts += 1;
      if (toolCallsAttempts === 1) {
        return sseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"path":"/tmp/' } }] } }] })}\n\n`,
        ]);
      }
      return sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"path":"/tmp/ok.txt"}' } }] }, finish_reason: "tool_calls" }] })}\n\n`,
      ]);
    },
  });
  const toolTurn = await toolDriver.nextTurn({ model: "gpt-4o", input: SAMPLE_INPUT });
  assert.equal(toolCallsAttempts, 2);
  assert.equal(toolTurn.calls?.[0]?.name, "read_file");
  assert.deepEqual(toolTurn.calls?.[0]?.args, { path: "/tmp/ok.txt" });

  // 3. Complete valid tool_calls JSON without finish_reason/[DONE] stays accepted
  const completeNoDoneDriver = createOpenAiCompatDriver({
    fetchImpl: async () =>
      sseResponse([
        `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c2", function: { name: "ping", arguments: "{}" } }] } }] })}\n\n`,
      ]),
  });
  const completeTurn = await completeNoDoneDriver.nextTurn({ model: "gpt-4o", input: SAMPLE_INPUT });
  assert.equal(completeTurn.calls?.[0]?.name, "ping");
  assert.deepEqual(completeTurn.calls?.[0]?.args, {});
});
