export type DeployEnv = "local" | "cloud";
export type RuntimeRole = "master" | "host_executor";

export type ProviderType =
  | "gemini"
  | "openai"
  | "deepseek"
  | "minimax"
  | "anthropic"
  | "openai-compatible";

export type BillingCurrency = "USD" | "CNY";
export type OpenAiAuthMode = "api-key" | "chatgpt-oauth";

export interface SanitizedChatGptOAuthStatus {
  connected: boolean;
  email?: string;
  name?: string;
  planType?: string;
  clientId?: string;
  grantedPlanUsage?: boolean;
  expiresAt?: number;
  updatedAt?: number;
  lastError?: string;
}

export interface ProviderEntry {
  id: string;
  type: ProviderType;
  name: string;
  apiKey: string;
  baseUrl: string;
  models: string[];
  imageModels: string[];
  billingCurrency?: BillingCurrency;
  authMode?: OpenAiAuthMode;
  enabled: boolean;
}

export interface SanitizedProvider extends Omit<ProviderEntry, "apiKey" | "authMode"> {
  hasApiKey: boolean;
  apiKeySource: "env" | "literal" | "";
  apiKeyEnvName?: string;
  maskedApiKey: string;
  authMode?: "ai-studio" | "gcp-vertex" | "api-key" | "chatgpt-oauth";
  gcpVertexLabel?: string;
  chatgptOauth?: SanitizedChatGptOAuthStatus;
}

export interface RoutingTierRef {
  providerId: string;
  model: string;
}

export type RoutingMode = "economy" | "balanced" | "quality";
export type ThinkingLevelSetting = "none" | "low" | "medium" | "high" | "xhigh";

export interface RoutingThinkingLevels {
  fast: ThinkingLevelSetting;
  medium: ThinkingLevelSetting;
  advanced: ThinkingLevelSetting;
  summary: ThinkingLevelSetting;
}

export interface RoutingSettings {
  smartRouter: boolean;
  mode: RoutingMode;
  /** Zero disables the per-turn budget guard. */
  maxTurnUsd: number;
  thinkingLevels?: Partial<RoutingThinkingLevels>;
  tiers?: {
    fast?: RoutingTierRef;
    medium?: RoutingTierRef;
    advanced?: RoutingTierRef;
    image?: RoutingTierRef;
    [key: string]: RoutingTierRef | undefined;
  };
}

export interface ScreenConfig {
  width: number;
  height: number;
}

export interface AppConfig {
  deployEnv: DeployEnv;
  initialRole: RuntimeRole;
  sandboxMode: string;
  host: string;
  port: number;
  lanAccess: boolean;
  geminiApiKey: string;
  useVertexAi: boolean;
  vertexProject: string;
  vertexLocation: string;
  cloudAuthToken: string;
  localControlToken: string;
  executorUrl: string;
  executorToken: string;
  novncUrl: string;
  novncProxyTarget: string;
  defaultModel: string;
  deepModel: string;
  fastModel: string;
  thinkingSummaryModel: string;
  imageModel: string;
  proImageModel: string;
  fallbackImageModel: string;
  models: string[];
  maxSteps: number;
  keepScreenshots: number;
  shellTimeoutSec: number;
  screen: ScreenConfig;
  writeRoots: string[];
  dataDir: string;
}

export interface TokenUsage {
  input: number;
  output: number;
  cached?: number;
  thoughts?: number;
  total?: number;
  costUsd?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
  parseError?: string;
}

export interface ToolResult {
  error?: string;
  [key: string]: unknown;
}

export type ModelStreamPhase = "thinking" | "content" | "tool_call";

export interface ModelStreamProgress {
  phase: ModelStreamPhase;
  toolName?: string;
  elapsedMs: number;
  reasoningChars: number;
  contentChars: number;
  toolArgChars: number;
}

export interface ModelRetryInfo {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  model: string;
  error: string;
}

export interface ModelTurnResult {
  thoughts?: string[];
  text?: string;
  calls?: ToolCall[];
  outputSteps?: unknown[];
  usage?: TokenUsage;
  usedModel?: string;
  usedProviderId?: string;
  finishReason?: string;
}

export interface ImageGenerationResult {
  images: Array<{ data: string; mimeType: string }>;
  text?: string;
  usage?: TokenUsage | null;
  usedModel: string;
  usedProviderId?: string;
}

export interface ModelAdapter {
  planTurn?(opts: Record<string, unknown>): Promise<ModelTurnResult>;
  summarizeTurn?(opts: Record<string, unknown>): Promise<ModelTurnResult>;
  nextTurn(opts: Record<string, unknown>): Promise<ModelTurnResult>;
  generateImage?(opts: Record<string, unknown>): Promise<ImageGenerationResult>;
}

export interface ExecutorClient {
  health(opts?: Record<string, unknown>): Promise<{ ok: boolean; [key: string]: unknown }>;
  call(
    route: string,
    body?: Record<string, unknown>,
    opts?: Record<string, unknown>
  ): Promise<Record<string, unknown>>;
}
