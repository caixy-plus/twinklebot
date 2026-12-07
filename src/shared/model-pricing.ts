export function isMiniMaxM3Model(modelId: string): boolean {
  return modelId.toLowerCase() === "minimax-m3";
}

/** MiniMax M3 charges the higher rates for the entire request above 512k input tokens. */
export function getMiniMaxM3RequestRateMultiplier(modelId: string, inputTokens: number): number {
  return inputTokens > 512_000 && isMiniMaxM3Model(modelId) ? 2 : 1;
}
