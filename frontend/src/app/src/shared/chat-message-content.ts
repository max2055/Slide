import { readStringValue } from "./string-coerce.ts";

export function extractAssistantVisibleText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return readStringValue(content) ?? "";
  const textParts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if ((item as { type?: unknown }).type === "text") {
      const textValue = readStringValue((item as { text?: unknown }).text);
      if (textValue) textParts.push(textValue);
    }
  }
  return textParts.join("\n");
}
