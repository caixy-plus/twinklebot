import { isCacheKeyRejection, isOfficialOpenAiEndpoint, resolveContextPolicy, sessionCacheKey } from "./context-policy.js";
import type { ModelStreamProgress, ModelTurnResult, ToolCall } from "../../shared/config.js";
import {
  isModelUnavailableError,
  isPermanentModelError,
  markModelUnavailable,
} from "../router.js";
import { isContextOverflowError, sanitizeSurrogates } from "../context.js";
import {
  inferImageMimeType,
  normalizeInlineImageData,
  parseToolArguments,
} from "./gemini-driver.js";
import {
  createStreamProgressReporter,
  isTransientProviderError,
} from "./transport-errors.js";

function mapThinkingToReasoningEffort(thinkingLevel: string, model: string, official: boolean): string {
  const lvl = String(thinkingLevel || "").trim().toLowerCase();
  const gpt6 = official && /^gpt-6(?:\.1-terra|\.2-(?:sol|astra)|-luna)(?:-\d{4}-\d{2}-\d{2})?$/i.test(model);
  if (gpt6) {
    if (lvl === "none" || lvl === "off") {
      return /^gpt-6(?:\.1-terra|-luna)/i.test(model) ? "none" : "low";
    }
    if (lvl === "minimal") return "low";
    return ["low", "medium", "high", "xhigh", "max"].includes(lvl) ? lvl : "";
  }
  if (!/^(?:o\d|gpt-5)/i.test(model)) return "";
  if (lvl === "none" || lvl === "off") return "";
  if (lvl === "minimal" || lvl === "low") return "low";
  if (lvl === "medium") return "medium";
  if (lvl === "xhigh" || lvl === "high") return "high";
  return "";
}

export function convertToolsToResponses(tools: any[] | undefined) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools
    .filter((t) => t && t.name)
    .map((t) => ({
      type: "function",
      name: t.name,
      description: t.description || "",
      parameters: t.parameters || { type: "object", properties: {} },
    }));
}

function extractInlineToolImages(result: unknown): {
  sanitizedResult: unknown;
  images: Array<{ data: string; mimeType: string }>;
} {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { sanitizedResult: result, images: [] };
  }
  const obj = result as Record<string, any>;
  const images: Array<{ data: string; mimeType: string }> = [];
  let cloned: Record<string, any> | null = null;

  if (Array.isArray(obj.images)) {
    const kept: any[] = [];
    for (const img of obj.images) {
      if (img && typeof img === "object" && typeof img.data === "string" && img.data.length > 0) {
        const norm = normalizeInlineImageData(img.data, img.mime_type || img.mimeType);
        if (norm) {
          images.push(norm);
        }
      } else {
        kept.push(img);
      }
    }
    if (images.length > 0) {
      cloned = { ...obj, images: kept.length > 0 ? kept : `[${images.length} image(s) attached]` };
    }
  }
  if (typeof obj.image === "string" && obj.image.length > 128) {
    const norm = normalizeInlineImageData(obj.image, obj.mimeType || obj.mime_type);
    if (norm) {
      images.push(norm);
    }
    cloned = { ...(cloned || obj), image: "[image attached]" };
  }

  return {
    sanitizedResult: cloned || result,
    images,
  };
}

export function canonicalToResponsesInput(inputSteps: any[] = []): any[] {
  const items: any[] = [];
  const steps = Array.isArray(inputSteps) ? inputSteps : [];

  let activeToolRound: {
    callItemIndices: number[];
    expectedCounts: Map<string, number>;
    answeredCounts: Map<string, number>;
    totalExpected: number;
    totalAnswered: number;
    deferredSteps: any[];
    followUpImages: Array<{ data: string; mimeType: string }>;
  } | null = null;

  const flushTextAssistant = (textChunks: string[]) => {
    const joined = textChunks.join("\n").trim();
    textChunks.length = 0;
    if (!joined) return;
    items.push({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: sanitizeSurrogates(joined) }],
    });
  };

  let pendingAssistantText: string[] = [];

  const closeActiveToolRound = (): any[] => {
    if (!activeToolRound) return [];
    const round = activeToolRound;
    activeToolRound = null;
    if (round.totalAnswered < round.totalExpected) {
      // Remove any unanswered function_call items in reverse order so indices stay valid
      const remainingToKeep = new Map(round.answeredCounts);
      const indicesToDelete: number[] = [];
      for (const idx of round.callItemIndices) {
        const callItem = items[idx];
        const left = remainingToKeep.get(String(callItem?.call_id || "")) || 0;
        if (left > 0) {
          remainingToKeep.set(String(callItem.call_id), left - 1);
        } else {
          indicesToDelete.push(idx);
        }
      }
      for (let i = indicesToDelete.length - 1; i >= 0; i--) {
        items.splice(indicesToDelete[i], 1);
      }
    }
    if (round.followUpImages.length > 0) {
      items.push({
        type: "message",
        role: "user",
        content: round.followUpImages.map((img) => ({
          type: "input_image",
          image_url: `data:${img.mimeType};base64,${img.data}`,
        })),
      });
    }
    return round.deferredSteps;
  };

  const startToolRoundIfNeeded = () => {
    if (!activeToolRound) {
      flushTextAssistant(pendingAssistantText);
      activeToolRound = {
        callItemIndices: [],
        expectedCounts: new Map(),
        answeredCounts: new Map(),
        totalExpected: 0,
        totalAnswered: 0,
        deferredSteps: [],
        followUpImages: [],
      };
    }
    return activeToolRound;
  };

  const processStep = (step: any) => {
    if (!step) return;

    if (activeToolRound && step.type !== "function_call") {
      if (step.type === "function_result") {
        const callId = String(step.call_id || "");
        const expected = activeToolRound.expectedCounts.get(callId) || 0;
        const answered = activeToolRound.answeredCounts.get(callId) || 0;
        if (callId && answered < expected) {
          const { sanitizedResult, images } = extractInlineToolImages(step.result);
          const outputText =
            typeof sanitizedResult === "string"
              ? sanitizedResult
              : JSON.stringify(sanitizedResult ?? {});
          items.push({
            type: "function_call_output",
            call_id: callId,
            output: sanitizeSurrogates(outputText),
          });
          if (images.length > 0) {
            activeToolRound.followUpImages.push(...images);
          }
          activeToolRound.answeredCounts.set(callId, answered + 1);
          activeToolRound.totalAnswered += 1;
          if (activeToolRound.totalAnswered >= activeToolRound.totalExpected) {
            const deferred = closeActiveToolRound();
            for (const d of deferred) {
              processStep(d);
            }
          }
        }
        return;
      }
      // Defer non-tool steps (such as interleaved screenshots) until all function_call_outputs land
      activeToolRound.deferredSteps.push(step);
      return;
    }

    if (activeToolRound && step.type === "function_call" && activeToolRound.totalAnswered > 0) {
      const deferred = closeActiveToolRound();
      for (const d of deferred) {
        processStep(d);
      }
    }

    if (step.type === "user_input") {
      flushTextAssistant(pendingAssistantText);
      const parts = Array.isArray(step.content)
        ? step.content
        : typeof step.content === "string"
          ? [{ type: "text", text: step.content }]
          : [];
      const content: any[] = [];
      for (const p of parts) {
        if (p?.type === "text") {
          const txt = String(p.text || "");
          if (txt) {
            content.push({ type: "input_text", text: sanitizeSurrogates(txt) });
          }
        } else if (p?.type === "image" && p.data) {
          const norm = normalizeInlineImageData(p.data, p.mime_type || p.mimeType);
          if (norm) {
            content.push({
              type: "input_image",
              image_url: `data:${norm.mimeType};base64,${norm.data}`,
            });
          }
        }
      }
      if (content.length > 0) {
        items.push({ type: "message", role: "user", content });
      }
      return;
    }

    if (step.type === "model_output" || step.type === "text" || step.type === "model_text") {
      let txt = "";
      if (typeof step.text === "string") {
        txt = step.text;
      } else if (Array.isArray(step.content)) {
        txt = step.content
          .filter((p: any) => p && typeof p.text === "string")
          .map((p: any) => p.text)
          .join("");
      }
      if (txt) {
        pendingAssistantText.push(txt);
      }
      return;
    }

    if (step.type === "function_call") {
      const round = startToolRoundIfNeeded();
      const rawArgs = step.arguments ?? step.args ?? {};
      const { args: parsedArgs, parseError } = parseToolArguments(rawArgs);
      const serializedArgs =
        typeof rawArgs === "string" && !parseError
          ? sanitizeSurrogates(rawArgs.trim() || "{}")
          : sanitizeSurrogates(JSON.stringify(parsedArgs));
      const callId = String(step.id || step.call_id || `call_${round.totalExpected + 1}`);
      const itemIdx = items.length;
      items.push({
        type: "function_call",
        call_id: callId,
        name: String(step.name || ""),
        arguments: serializedArgs,
      });
      round.callItemIndices.push(itemIdx);
      round.expectedCounts.set(callId, (round.expectedCounts.get(callId) || 0) + 1);
      round.totalExpected += 1;
      return;
    }

    // Ignore thoughts and orphaned function_results outside an active tool round
  };

  for (const step of steps) {
    processStep(step);
  }

  flushTextAssistant(pendingAssistantText);
  if (activeToolRound) {
    const deferred = closeActiveToolRound();
    for (const d of deferred) {
      processStep(d);
    }
    flushTextAssistant(pendingAssistantText);
    if (activeToolRound) {
      closeActiveToolRound();
    }
  }

  return items;
}

export function responsesObjectToTurn(
  resp: Record<string, any>,
  requestedModel = ""
): ModelTurnResult {
  const thoughts: string[] = [];
  const textParts: string[] = [];
  const calls: ToolCall[] = [];
  const outputSteps: any[] = [];

  const outputItems = Array.isArray(resp?.output) ? resp.output : [];
  for (const item of outputItems) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "reasoning") {
      const summaryArr = Array.isArray(item.summary) ? item.summary : [];
      const summaryText = summaryArr
        .map((s: any) => (typeof s?.text === "string" ? s.text : ""))
        .filter(Boolean)
        .join("\n")
        .trim();
      const rawText =
        summaryText ||
        (typeof item.text === "string" ? item.text.trim() : "");
      if (rawText) {
        thoughts.push(rawText);
        outputSteps.push({ type: "thought", text: rawText });
      }
      continue;
    }

    if (item.type === "message") {
      const parts = Array.isArray(item.content) ? item.content : [];
      for (const p of parts) {
        if (p && (p.type === "output_text" || p.type === "text") && typeof p.text === "string") {
          textParts.push(p.text);
        }
      }
      continue;
    }

    if (item.type === "function_call") {
      const callId = String(item.call_id || item.id || `call_${calls.length + 1}`);
      const name = String(item.name || "");
      const rawArgs = item.arguments ?? {};
      const { args, parseError } = parseToolArguments(rawArgs);
      calls.push({
        id: callId,
        name,
        args,
        ...(parseError ? { parseError } : {}),
      });
      outputSteps.push({
        type: "function_call",
        id: callId,
        name,
        arguments: args,
      });
    }
  }

  const text = (
    textParts.join("") ||
    (typeof resp?.output_text === "string" ? resp.output_text : "")
  ).trim();
  if (text) {
    outputSteps.push({
      type: "model_output",
      content: [{ type: "text", text }],
    });
  }

  const u = resp?.usage || {};
  const inputTokens = Number(u.input_tokens ?? 0) || 0;
  const outputTokens = Number(u.output_tokens ?? 0) || 0;
  const cachedTokens = Number(u.input_tokens_details?.cached_tokens ?? 0) || 0;
  const thoughtTokens = Number(u.output_tokens_details?.reasoning_tokens ?? 0) || 0;
  const totalTokens = Number(u.total_tokens ?? inputTokens + outputTokens) || 0;

  const finishReason = String(
    resp?.incomplete_details?.reason || resp?.status || ""
  )
    .trim()
    .toLowerCase();

  return {
    thoughts,
    text,
    calls,
    outputSteps,
    usage: {
      input: inputTokens,
      output: outputTokens,
      ...(u.input_tokens_details?.cached_tokens != null ? { cached: cachedTokens } : {}),
      ...(thoughtTokens > 0 ? { thoughts: thoughtTokens } : {}),
      ...(totalTokens > 0 ? { total: totalTokens } : {}),
    },
    usedModel: resp?.model || requestedModel,
    ...(finishReason ? { finishReason } : {}),
  };
}

export interface CreateOpenAiResponsesDriverOptions {
  apiKey?: string;
  getAccessToken?: (opts?: { forceRefresh?: boolean }) => Promise<string>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  streamProgressMinDelayMs?: number;
  streamProgressIntervalMs?: number;
}

export function createOpenAiResponsesDriver({
  apiKey,
  getAccessToken,
  baseUrl = "https://api.openai.com/v1",
  fetchImpl = fetch,
  timeoutMs = 120_000,
  streamProgressMinDelayMs = 2500,
  streamProgressIntervalMs = 10_000,
}: CreateOpenAiResponsesDriverOptions = {}) {
  const cleanBase = String(baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");

  function createTimeoutErr(ms: number): Error {
    return typeof DOMException === "function"
      ? new DOMException("The operation was aborted due to timeout", "TimeoutError")
      : new Error(`The operation was aborted due to timeout (${ms}ms)`);
  }

  function parseRetryAfterHeaderMs(res: Response): number | undefined {
    const msRaw = res.headers?.get?.("retry-after-ms");
    if (msRaw) {
      const val = Number.parseFloat(msRaw);
      if (Number.isFinite(val) && val >= 0) return val;
    }
    const secRaw = res.headers?.get?.("retry-after");
    if (secRaw) {
      const secs = Number.parseFloat(secRaw);
      if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    }
    return undefined;
  }

  function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason instanceof Error ? signal.reason : new Error("Aborted"));
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function parseErrorResponse(res: Response): Promise<never> {
    const rawText = await res.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = null;
    }
    const msg =
      parsed?.error?.message ||
      parsed?.message ||
      rawText ||
      `HTTP ${res.status}`;
    const err: any = new Error(msg);
    err.status = res.status;
    err.httpRequestRejected = true;
    err.rejectedCacheKey = isCacheKeyRejection(res.status, String(msg), parsed?.error?.param);
    const retryAfterMs = parseRetryAfterHeaderMs(res);
    if (retryAfterMs !== undefined) {
      err.retryAfterMs = retryAfterMs;
    }
    throw err;
  }

  function parseResponseJson(rawText: string): Record<string, any> {
    try {
      return JSON.parse(rawText || "{}");
    } catch {
      return {};
    }
  }

  async function readResponsesStream(
    res: Response,
    fallbackModelName: string,
    touchIdle: () => void,
    isSse: boolean,
    onStreamProgress?: (progress: ModelStreamProgress) => void
  ): Promise<Record<string, any>> {
    if (!res.body || typeof res.body.getReader !== "function") {
      return parseResponseJson(await res.text());
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    const progress = createStreamProgressReporter(
      onStreamProgress,
      streamProgressMinDelayMs,
      streamProgressIntervalMs
    );
    let buffer = "";
    let currentEvent = "";
    let resolvedModel = fallbackModelName;
    let completedResponse: Record<string, any> | null = null;
    let textBuffer = "";
    let reasoningBuffer = "";
    const callByIndex = new Map<number, { call_id: string; name: string; arguments: string }>();
    const callIndexByItemId = new Map<string, number>();

    const handleSseLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line) {
        currentEvent = "";
        return;
      }
      if (line.startsWith(":")) return;
      if (line.startsWith("event:")) {
        currentEvent = line.slice(6).trim();
        return;
      }
      if (!line.startsWith("data:")) return;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") return;

      let ev: any;
      try {
        ev = JSON.parse(dataStr);
      } catch {
        return;
      }

      const evType = String(ev?.type || currentEvent || "").trim();
      if (evType === "error" || ev?.error) {
        const errObj = ev?.error || ev;
        const err: any = new Error(errObj?.message || JSON.stringify(errObj));
        err.status = Number(errObj?.code || errObj?.status || 500) || 500;
        throw err;
      }
      if (ev?.response?.model) {
        resolvedModel = String(ev.response.model);
      }

      if (evType === "response.output_text.delta" && typeof ev.delta === "string") {
        textBuffer += ev.delta;
        if (ev.delta) {
          progress.record("content", { deltaChars: ev.delta.length });
        }
        return;
      }
      if (
        (evType === "response.reasoning_summary_text.delta" ||
          evType === "response.reasoning_text.delta") &&
        typeof ev.delta === "string"
      ) {
        reasoningBuffer += ev.delta;
        if (ev.delta) {
          progress.record("thinking", { deltaChars: ev.delta.length });
        }
        return;
      }
      if (evType === "response.output_item.added" && ev.item?.type === "function_call") {
        const idx = Number.isFinite(Number(ev.output_index))
          ? Number(ev.output_index)
          : callByIndex.size;
        const itemId = String(ev.item.id || "");
        if (itemId) callIndexByItemId.set(itemId, idx);
        const toolName = String(ev.item.name || "");
        callByIndex.set(idx, {
          call_id: String(ev.item.call_id || ev.item.id || `call_${idx + 1}`),
          name: toolName,
          arguments: typeof ev.item.arguments === "string" ? ev.item.arguments : "",
        });
        progress.record("tool_call", { toolName });
        return;
      }
      if (evType === "response.function_call_arguments.delta" && typeof ev.delta === "string") {
        const idx = Number.isFinite(Number(ev.output_index))
          ? Number(ev.output_index)
          : callIndexByItemId.get(String(ev.item_id || ""));
        if (idx !== undefined) {
          const entry = callByIndex.get(idx);
          if (entry) {
            entry.arguments += ev.delta;
            progress.record("tool_call", {
              deltaChars: ev.delta.length,
              toolName: entry.name,
            });
          }
        }
        return;
      }
      if (evType === "response.function_call_arguments.done" && typeof ev.arguments === "string") {
        const idx = Number.isFinite(Number(ev.output_index))
          ? Number(ev.output_index)
          : callIndexByItemId.get(String(ev.item_id || ""));
        if (idx !== undefined) {
          const entry = callByIndex.get(idx);
          if (entry && ev.arguments) entry.arguments = ev.arguments;
        }
        return;
      }
      if (evType === "response.output_item.done" && ev.item?.type === "function_call") {
        const idx = Number.isFinite(Number(ev.output_index))
          ? Number(ev.output_index)
          : callIndexByItemId.get(String(ev.item.id || ""));
        if (idx !== undefined) {
          callByIndex.set(idx, {
            call_id: String(ev.item.call_id || ev.item.id || `call_${idx + 1}`),
            name: String(ev.item.name || ""),
            arguments:
              typeof ev.item.arguments === "string"
                ? ev.item.arguments
                : callByIndex.get(idx)?.arguments || "",
          });
        }
        return;
      }
      if (evType === "response.failed") {
        const errObj = ev?.response?.error || ev?.error;
        const err: any = new Error(errObj?.message || "OpenAI Responses request failed");
        err.status = Number(errObj?.code || 500) || 500;
        throw err;
      }
      if (
        (evType === "response.completed" || evType === "response.incomplete") &&
        ev?.response &&
        typeof ev.response === "object"
      ) {
        completedResponse = ev.response;
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        touchIdle();
        buffer += decoder.decode(value, { stream: true });
        // Some Responses endpoints omit Content-Type on streams.
        if (!isSse) {
          isSse = /^\s*(?:(?:event|data|id|retry):|:)/.test(buffer);
          if (!isSse) continue;
        }
        let nl = buffer.indexOf("\n");
        while (nl !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          handleSseLine(line);
          nl = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      if (!isSse) return parseResponseJson(buffer);
      if (buffer.trim()) {
        for (const line of buffer.split("\n")) {
          handleSseLine(line);
        }
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    if (completedResponse) {
      return completedResponse;
    }

    // Fallback synthesis if stream closed without final `response.completed` envelope
    const fallbackOutput: any[] = [];
    if (reasoningBuffer) {
      fallbackOutput.push({ type: "reasoning", summary: [{ text: reasoningBuffer }] });
    }
    if (textBuffer) {
      fallbackOutput.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: textBuffer }],
      });
    }
    for (const [, fc] of Array.from(callByIndex.entries()).sort((a, b) => a[0] - b[0])) {
      fallbackOutput.push({ type: "function_call", ...fc });
    }
    return {
      model: resolvedModel,
      status: "completed",
      output: fallbackOutput,
    };
  }

  async function resolveToken(forceRefresh = false): Promise<string> {
    if (typeof getAccessToken === "function") {
      return await getAccessToken({ forceRefresh });
    }
    return String(apiKey || "").trim();
  }

  async function postResponsesJson(
    body: Record<string, any>,
    signal?: AbortSignal,
    callTimeoutMs?: number,
    forceRefresh = false,
    onStreamProgress?: (progress: ModelStreamProgress) => void
  ): Promise<Record<string, any>> {
    const token = await resolveToken(forceRefresh);
    const effectiveTimeout =
      typeof callTimeoutMs === "number" && callTimeoutMs > 0
        ? callTimeoutMs
        : timeoutMs;
    const streamEnabled = body?.stream === true;
    const reqCtrl = new AbortController();
    const onExtAbort = () => reqCtrl.abort(signal?.reason);
    if (signal) {
      if (signal.aborted) {
        reqCtrl.abort(signal.reason);
      } else {
        signal.addEventListener("abort", onExtAbort, { once: true });
      }
    }

    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let maxCapTimer: ReturnType<typeof setTimeout> | undefined;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (effectiveTimeout > 0) {
        idleTimer = setTimeout(() => {
          reqCtrl.abort(createTimeoutErr(effectiveTimeout));
        }, effectiveTimeout);
      }
    };
    resetIdleTimer();
    if (streamEnabled && effectiveTimeout > 0) {
      const hardCapMs = Math.max(effectiveTimeout * 6, 300_000);
      maxCapTimer = setTimeout(() => {
        reqCtrl.abort(createTimeoutErr(hardCapMs));
      }, hardCapMs);
    }

    try {
      const res = await fetchImpl(`${cleanBase}/responses`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
        signal: reqCtrl.signal,
      });

      if (res.status === 401 && !forceRefresh && typeof getAccessToken === "function") {
        return await postResponsesJson(body, signal, callTimeoutMs, true, onStreamProgress);
      }
      if (!res.ok) {
        await parseErrorResponse(res);
      }

      const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
      if (streamEnabled) {
        resetIdleTimer();
        return await readResponsesStream(
          res,
          String(body?.model || ""),
          resetIdleTimer,
          contentType.includes("text/event-stream"),
          onStreamProgress
        );
      }

      return parseResponseJson(await res.text());
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (maxCapTimer) clearTimeout(maxCapTimer);
      if (signal) signal.removeEventListener("abort", onExtAbort);
    }
  }

  return {
    async nextTurn({
      model,
      fallbackModel,
      prepareFallbackInput,
      thinkingLevel = "low",
      timeoutMs: callTimeoutMs,
      sessionId,
      systemInstruction,
      tools,
      input,
      signal,
      onStreamProgress,
    }: {
      model: string;
      fallbackModel?: string;
      prepareFallbackInput?: () => Promise<any[]>;
      thinkingLevel?: string;
      timeoutMs?: number;
      sessionId?: string;
      systemInstruction?: string;
      tools?: any[];
      input: any;
      signal?: AbortSignal;
      onStreamProgress?: (progress: ModelStreamProgress) => void;
    }): Promise<ModelTurnResult> {
      const respTools = convertToolsToResponses(tools);
      const cleanInstructions =
        systemInstruction && String(systemInstruction).trim()
          ? sanitizeSurrogates(String(systemInstruction))
          : "";

      const executeSingleModel = async (
        targetModel: string,
        perCallTimeoutMs?: number
      ): Promise<ModelTurnResult> => {
        const policy = resolveContextPolicy({ providerType: "openai", protocol: "responses", baseUrl: cleanBase, model: targetModel });
        const effort = mapThinkingToReasoningEffort(thinkingLevel, targetModel, isOfficialOpenAiEndpoint(cleanBase));
        const payload: Record<string, any> = {
          model: targetModel,
          ...(cleanInstructions ? { instructions: cleanInstructions } : {}),
          input: canonicalToResponsesInput(Array.isArray(input) ? input : []),
          stream: true,
          store: false,
          prompt_cache_key: sessionCacheKey(policy, sessionId),
          ...(respTools ? { tools: respTools, tool_choice: "auto" } : {}),
          ...(effort ? { reasoning: { effort } } : {}),
        };

        try {
          const json = await postResponsesJson(
            payload,
            signal,
            perCallTimeoutMs,
            false,
            onStreamProgress
          );
          return responsesObjectToTurn(json, targetModel);
        } catch (err: any) {
          if (signal?.aborted || !err?.httpRequestRejected) throw err;
          if (payload.prompt_cache_key && err.rejectedCacheKey) {
            delete payload.prompt_cache_key;
            const json = await postResponsesJson(
              payload,
              signal,
              perCallTimeoutMs,
              false,
              onStreamProgress
            );
            return responsesObjectToTurn(json, targetModel);
          }
          if (
            effort &&
            err?.status === 400 &&
            /reasoning|effort|unsupported/i.test(String(err.message || ""))
          ) {
            const retryPayload = { ...payload };
            delete retryPayload.reasoning;
            const json = await postResponsesJson(
              retryPayload,
              signal,
              perCallTimeoutMs,
              false,
              onStreamProgress
            );
            return responsesObjectToTurn(json, targetModel);
          }
          throw err;
        }
      };

      const executeWithTransientRetry = async (
        targetModel: string,
        perCallTimeoutMs: number | undefined,
        maxTransientRetries: number,
        failFastOnModelUnavailable = false
      ): Promise<ModelTurnResult> => {
        let attempt = 0;
        while (true) {
          try {
            return await executeSingleModel(targetModel, perCallTimeoutMs);
          } catch (err: any) {
            if (
              signal?.aborted ||
              attempt >= maxTransientRetries ||
              !isTransientProviderError(err) ||
              (failFastOnModelUnavailable && isModelUnavailableError(err))
            ) {
              throw err;
            }
            const baseDelay =
              typeof err?.retryAfterMs === "number" && err.retryAfterMs >= 0
                ? Math.min(10_000, err.retryAfterMs)
                : Math.min(6_000, 650 * 2 ** attempt * (0.8 + Math.random() * 0.2));
            attempt += 1;
            await abortableSleep(baseDelay, signal);
          }
        }
      };

      const hasDistinctFallback = Boolean(fallbackModel && fallbackModel !== model);
      try {
        return await executeWithTransientRetry(model, callTimeoutMs, 2, hasDistinctFallback);
      } catch (err: any) {
        if (signal?.aborted) throw err;
        if (hasDistinctFallback && fallbackModel && isModelUnavailableError(err)) {
          if (prepareFallbackInput) {
            input = await prepareFallbackInput();
            signal?.throwIfAborted();
          }
          markModelUnavailable(model, {
            permanent: isPermanentModelError(err),
          });
          return await executeWithTransientRetry(
            fallbackModel,
            Math.max(Number(callTimeoutMs) || 0, 90_000),
            1
          );
        }
        throw err;
      }
    },
  };
}
