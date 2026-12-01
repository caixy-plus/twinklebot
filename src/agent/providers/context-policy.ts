import { createHash } from "node:crypto";

interface ContextRoute {
  providerType: string;
  protocol: "chat-completions" | "responses" | "interactions";
  baseUrl: string;
  model: string;
}

// Summary replay remains experimental until real-model comparisons qualify a route.
interface ContextPolicy {
  readonly summaryMode: "transcript" | "replay-prefix";
  readonly promptCacheKey: "omit" | "session";
  readonly geminiToolSignatures: boolean;
}

const defaults: ContextPolicy = Object.freeze({
  summaryMode: "transcript",
  promptCacheKey: "omit",
  geminiToolSignatures: false,
});

export function isOfficialOpenAiEndpoint(baseUrl: string): boolean {
  return normalizedEndpoint(baseUrl) === "https://api.openai.com/v1";
}

function normalizedEndpoint(baseUrl: string): string | undefined {
  return URL.parse(baseUrl)?.href.replace(/\/+$/, "");
}

export function resolveContextPolicy(route: ContextRoute): ContextPolicy {
  if (route.providerType === "openai" && isOfficialOpenAiEndpoint(route.baseUrl) &&
      (route.protocol === "chat-completions" || route.protocol === "responses")) {
    return { ...defaults, promptCacheKey: "session" };
  }
  if (route.providerType === "openai-compatible" && route.protocol === "chat-completions" &&
      normalizedEndpoint(route.baseUrl) === "https://generativelanguage.googleapis.com/v1beta/openai" &&
      /^gemini-/i.test(route.model)) {
    return { ...defaults, geminiToolSignatures: true };
  }
  return defaults;
}

export function sessionCacheKey(policy: ContextPolicy, sessionId?: string): string | undefined {
  if (policy.promptCacheKey !== "session" || !sessionId) return undefined;
  return createHash("sha256").update(sessionId).digest("hex");
}

// Only an HTTP-level rejection before an accepted stream may remove this optional field.
export function isCacheKeyRejection(status: number, message: string, parameter?: string): boolean {
  return (status === 400 || status === 422) &&
    (parameter === "prompt_cache_key" || /\bprompt_cache_key\b/i.test(message)) &&
    /unsupported|unknown|unrecognized|not supported|not allowed|unexpected/i.test(message);
}
