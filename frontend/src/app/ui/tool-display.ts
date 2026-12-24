import type { IconName } from "../../icons.js";
import { normalizeLowercaseStringOrEmpty, normalizeOptionalString } from "./string-coerce.ts";

export type ToolDisplay = {
  name: string;
  icon: IconName;
  title: string;
  label: string;
  verb?: string;
  detail?: string;
};

function defaultTitle(name: string): string {
  const cleaned = name.replace(/_/g, " ").trim();
  if (!cleaned) return "Tool";
  return cleaned
    .split(/\s+/)
    .map((part) =>
      part.length <= 2 && part.toUpperCase() === part
        ? part
        : `${part.at(0)?.toUpperCase() ?? ""}${part.slice(1)}`,
    )
    .join(" ");
}

export function resolveToolDisplay(params: {
  name?: string;
  args?: unknown;
  meta?: string;
}): ToolDisplay {
  const name = (params.name ?? "tool").trim();
  const key = normalizeLowercaseStringOrEmpty(name);
  const title = defaultTitle(name);
  const action =
    params.args && typeof params.args === "object"
      ? normalizeOptionalString((params.args as Record<string, unknown>).action)
      : undefined;
  const verb = normalizeOptionalString(action ?? key.replace(/[_.]/g, " "))?.replace(/_/g, " ");
  const detail = params.meta?.replace(/^(?:\/(?:home|[Uu]sers)\/[^/]+|[A-Za-z]:\\[Uu]sers\\[^\\]+)(\/|\\|$)/, "~$1") || undefined;
  return { name, icon: "puzzle", title, label: title, verb, detail };
}

export function formatToolDetail(display: ToolDisplay): string | undefined {
  const detail = display.detail;
  if (!detail) return undefined;
  const normalized = detail.includes(" · ")
    ? detail.split(" · ").map((part) => part.trim()).filter(Boolean).join(", ")
    : detail;
  return normalized ? `with ${normalized}` : undefined;
}
