import {
  loadPromptDocument,
  reloadPromptRegistry,
  renderPromptSection,
} from "./prompt-registry.js";

export function loadPromptTemplate(fileName: string): string {
  return loadPromptDocument(fileName).raw;
}

export function renderPromptTemplate(
  fileName: string,
  vars: Record<string, string | number | undefined> = {}
): string {
  return renderPromptSection(fileName, undefined, vars);
}

export function clearPromptTemplateCache(): void {
  reloadPromptRegistry();
}
