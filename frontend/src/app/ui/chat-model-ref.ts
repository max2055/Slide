import type { ChatModelOverride } from "./chat-model-ref.types.ts";
import type { ModelCatalogEntry } from "./types.ts";
export type { ChatModelOverride } from "./chat-model-ref.types.ts";

export function buildQualifiedChatModelValue(model: string, provider?: string | null): string {
  const m = model.trim();
  if (!m) return "";
  const p = provider?.trim();
  if (!p) return m;
  return m.toLowerCase().startsWith(`${p.toLowerCase()}/`) ? m : `${p}/${m}`;
}

export function createChatModelOverride(value: string): ChatModelOverride | null {
  const trimmed = value.trim();
  return trimmed ? { kind: trimmed.includes("/") ? "qualified" : "raw", value: trimmed } : null;
}

export function normalizeChatModelOverrideValue(override: ChatModelOverride | null | undefined, catalog: ModelCatalogEntry[]): string {
  const trimmed = override?.value.trim();
  if (!trimmed) return "";
  return override!.kind === "qualified" ? trimmed : resolveUniqueCatalogValueById(trimmed, catalog) || trimmed;
}

export function resolveServerChatModelValue(model?: string | null, provider?: string | null): string {
  if (typeof model !== "string") return "";
  const m = model.trim();
  if (!m) return "";
  const p = provider?.trim();
  if (!p || m.toLowerCase().startsWith(`${p.toLowerCase()}/`) || m.includes("/")) return m;
  return buildQualifiedChatModelValue(m, p);
}

const createQualifiedCatalogKey = (entry: ModelCatalogEntry) => buildQualifiedChatModelValue(entry.id, entry.provider).trim().toLowerCase();
const hasCatalogQualifiedValue = (catalog: ModelCatalogEntry[], value: string) => {
  const normalized = value.trim().toLowerCase();
  return Boolean(normalized) && catalog.some((entry) => createQualifiedCatalogKey(entry) === normalized);
};

function resolveUniqueCatalogValueById(model: string, catalog: ModelCatalogEntry[]): string {
  const normalizedModel = model.trim().toLowerCase();
  if (!normalizedModel) return "";
  let matched = "";
  for (const entry of catalog) {
    if (entry.id.trim().toLowerCase() !== normalizedModel) continue;
    const candidate = buildQualifiedChatModelValue(entry.id, entry.provider);
    if (!matched) matched = candidate;
    else if (matched.toLowerCase() !== candidate.toLowerCase()) return "";
  }
  return matched;
}

export function resolvePreferredServerChatModelValue(
  model: string | null | undefined,
  provider: string | null | undefined,
  catalog: ModelCatalogEntry[],
): string {
  if (typeof model !== "string") return "";
  const m = model.trim();
  if (!m) return "";
  const p = provider?.trim();
  if (!p) return normalizeChatModelOverrideValue(createChatModelOverride(m), catalog);
  if (!m.includes("/")) {
    const normalized = normalizeChatModelOverrideValue(createChatModelOverride(m), catalog);
    return normalized !== m ? normalized : resolveServerChatModelValue(m, p);
  }
  if (hasCatalogQualifiedValue(catalog, m)) return m;
  const matched = resolveUniqueCatalogValueById(m, catalog);
  if (matched) return matched;
  const qualified = buildQualifiedChatModelValue(m, p);
  if (hasCatalogQualifiedValue(catalog, qualified)) return qualified;
  // Without catalog confirmation, preserve slash-containing server values as-is to avoid double-prefixing.
  return resolveServerChatModelValue(m, p);
}

export function formatChatModelDisplay(value: string): string {
  const trimmed = value.trim();
  const sep = trimmed.indexOf("/");
  return sep <= 0 ? trimmed : `${trimmed.slice(sep + 1)} · ${trimmed.slice(0, sep)}`;
}

const formatRawCatalogLabel = (entry: ModelCatalogEntry) => (entry.provider?.trim() ? `${entry.id} · ${entry.provider.trim()}` : entry.id);
const resolveCatalogDisplayName = (entry: ModelCatalogEntry) => entry.alias?.trim() || entry.name.trim();
const createNameProviderKey = (name: string, provider?: string | null) => `${name.toLowerCase()}\u0000${provider?.trim().toLowerCase() ?? ""}`;

export type ChatModelDisplayLookup = ReadonlyMap<string, string>;

export function buildCatalogDisplayLookup(catalog: ModelCatalogEntry[]): Map<string, string> {
  const nameToValues = new Map<string, Set<string>>();
  const nameProviderToValues = new Map<string, Set<string>>();
  const track = (map: Map<string, Set<string>>, k: string, v: string) => {
    const set = map.get(k) ?? new Set<string>();
    set.add(v);
    map.set(k, set);
  };
  for (const entry of catalog) {
    const name = resolveCatalogDisplayName(entry);
    if (!name) continue;
    const key = createQualifiedCatalogKey(entry);
    track(nameToValues, name.toLowerCase(), key);
    track(nameProviderToValues, createNameProviderKey(name, entry.provider), key);
  }
  const displayLookup = new Map<string, string>();
  for (const entry of catalog) {
    const key = createQualifiedCatalogKey(entry);
    const name = resolveCatalogDisplayName(entry);
    if (!name) { displayLookup.set(key, formatRawCatalogLabel(entry)); continue; }
    if ((nameToValues.get(name.toLowerCase())?.size ?? 0) <= 1) { displayLookup.set(key, name); continue; }
    const provider = entry.provider?.trim();
    displayLookup.set(
      key,
      (nameProviderToValues.get(createNameProviderKey(name, provider))?.size ?? 0) <= 1
        ? (provider ? `${name} · ${provider}` : `${name} · ${entry.id}`)
        : `${name} · ${formatRawCatalogLabel(entry)}`,
    );
  }
  return displayLookup;
}

export const formatCatalogEntryDisplay = (entry: ModelCatalogEntry, displayLookup: ChatModelDisplayLookup): string =>
  displayLookup.get(createQualifiedCatalogKey(entry)) ?? formatRawCatalogLabel(entry);

export function formatCatalogChatModelDisplayFromLookup(value: string, displayLookup: ChatModelDisplayLookup): string {
  const trimmed = value.trim();
  return trimmed ? (displayLookup.get(trimmed.toLowerCase()) ?? formatChatModelDisplay(trimmed)) : "";
}

export const formatCatalogChatModelDisplay = (value: string, catalog: ModelCatalogEntry[]): string =>
  formatCatalogChatModelDisplayFromLookup(value, buildCatalogDisplayLookup(catalog));

export const buildChatModelOption = (entry: ModelCatalogEntry, catalog: ModelCatalogEntry[] = [entry]) =>
  buildChatModelOptionFromLookup(entry, buildCatalogDisplayLookup(catalog));

export const buildChatModelOptionFromLookup = (entry: ModelCatalogEntry, displayLookup: ChatModelDisplayLookup) => ({
  value: buildQualifiedChatModelValue(entry.id, entry.provider?.trim()),
  label: formatCatalogEntryDisplay(entry, displayLookup),
});
