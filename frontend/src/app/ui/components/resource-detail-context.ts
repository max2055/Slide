import { generateUUID } from "../uuid.ts";

export type DetailResourceType = "instance" | "server" | "network_device";
export interface DetailWindow { from: string; to: string; }
export const detailTabs = { instance: "instance-detail", server: "server-detail", network_device: "network-device-detail" };
export const listTabs = { instance: "instances-db", server: "servers", network_device: "network-devices" };

export function detailResourceId(type: DetailResourceType): number | null {
  const { pathname, searchParams } = new URL(location.href);
  if (!pathname.replace(/\/$/, "").endsWith(`/${detailTabs[type]}`)) return null;
  const raw = type === "network_device" ? searchParams.get("networkDeviceId") ?? searchParams.get("id") : searchParams.get("id");
  const id = Number(raw);
  return raw && /^[1-9]\d*$/.test(raw) && Number.isSafeInteger(id) ? id : null;
}

export function readDetailTab<T extends string>(type: DetailResourceType, id: number, tabs: readonly T[]): T {
  if (detailResourceId(type) !== id) return tabs[0];
  const p = new URLSearchParams(location.search);
  const selected = p.get("detailTab") ?? (p.get("metricResource") === `${type}:${id}` ? "metrics" : null);
  return tabs.find((tab) => tab === selected) ?? tabs[0];
}

export function openDetailCollection(show: () => void) {
  const url = new URL(location.href);
  if (url.searchParams.get("detailTab") !== "collection") {
    url.searchParams.set("detailTab", "collection");
    history.pushState({ ...history.state, openedCollectionDialog: true }, "", url);
  }
  show();
}

export function closeDetailCollection(_host: HTMLElement, close: () => void) {
  const url = new URL(location.href);
  close();
  if (url.searchParams.get("detailTab") !== "collection") return;
  if (history.state?.openedCollectionDialog) history.back();
  else { url.searchParams.delete("detailTab"); history.replaceState(history.state, "", url); }
}

export function syncDetailFromHistory(host: HTMLElement, collectionOpen: boolean, apply: () => void) {
  if (collectionOpen) selectDetailTab(host, "collection", new URLSearchParams(location.search).get("detailTab") ?? "metrics", apply, true);
  else apply();
}

export function selectDetailTab(_host: HTMLElement, active: string, tab: string, apply: () => void, fromHistory = false) {
  if (tab === active) return;
  if (!fromHistory) {
    const dest = new URL(location.href);
    dest.searchParams.set("detailTab", tab);
    history.pushState(history.state, "", dest);
  }
  apply();
}

const windows = new Map<string, DetailWindow>();

export function detailWindow(type: string, id: number): DetailWindow {
  const p = new URL(location.href).searchParams, key = `${type}:${id}`;
  const from = p.get("metricFrom"), to = p.get("metricTo");
  if (p.get("metricResource") === key && from && to && Number.isFinite(Date.parse(from)) && Number.isFinite(Date.parse(to)) && Date.parse(from) < Date.parse(to)) {
    return { from: new Date(from).toISOString(), to: new Date(to).toISOString() };
  }
  if (!windows.has(key)) {
    const now = Date.now();
    windows.set(key, { from: new Date(now - 3600000).toISOString(), to: new Date(now).toISOString() });
  }
  return windows.get(key)!;
}

export function detailReturnUrl(type: DetailResourceType, id: number, range = detailWindow(type, id)) {
  const p = new URLSearchParams(location.search);
  for (const k of ["tab", "id", "serverId", "networkDeviceId"]) p.delete(k);
  p.set(type === "network_device" ? "networkDeviceId" : "id", String(id));
  p.set("metricResource", `${type}:${id}`);
  p.set("metricFrom", range.from);
  p.set("metricTo", range.to);
  if (!p.has("detailTab") && new URLSearchParams(location.search).get("metricResource") !== `${type}:${id}`) p.set("detailTab", "overview");
  return `/${detailTabs[type]}?${p}`;
}

export function resourceContextUrl(type: DetailResourceType, id: number, tab: string, range = detailWindow(type, id), returnRange = range) {
  const p = new URLSearchParams({ tab, resource: `${type}:${id}`, from: range.from, to: range.to, returnTo: detailReturnUrl(type, id, returnRange) });
  const base = location.pathname.replace(/\/(?:instance-detail|server-detail|network-device-detail)\/?$/, "/");
  if (tab === "events") { p.delete("tab"); return `${base.replace(/\/$/, "")}/events?${p}`; }
  return `${base}?${p}`;
}

export function detailTabKeydown(event: KeyboardEvent) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const tabs = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  const index = tabs.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  tabs[next]?.focus();
  tabs[next]?.click();
}

interface ListReturn { type: DetailResourceType; id: number; state: Record<string, string>; position: { page: number; left: number; top: number }; url: string; }

export function saveListReturn(type: DetailResourceType, id: number, state: Record<string, string>, position: ListReturn["position"]) {
  const token = generateUUID();
  const record: ListReturn = { type, id, state, position, url: `/?${new URLSearchParams({ tab: listTabs[type], restoreList: token })}` };
  try { sessionStorage.setItem(`resource-return:${token}`, JSON.stringify(record)); return token; } catch { return ""; }
}

const readStoredReturn = (param: string) => {
  const token = new URL(location.href).searchParams.get(param);
  if (!token || !/^[a-f0-9-]{36}$/.test(token)) return null;
  try { return JSON.parse(sessionStorage.getItem(`resource-return:${token}`) || "null"); } catch { return null; }
};

export function restoredListState(type: string): ListReturn | null {
  const r = readStoredReturn("restoreList");
  return r?.type === type && Number.isSafeInteger(r.id) && r.position && r.state ? r : null;
}

export function captureListReturn(host: HTMLElement, type: DetailResourceType, id: number, state: Record<string, string>) {
  const table = (host.shadowRoot ?? host).querySelector("resource-metrics-table") as HTMLElement & { capturePosition?: () => ListReturn["position"] };
  const token = saveListReturn(type, id, state, table?.capturePosition?.() ?? { page: 1, left: 0, top: 0 });
  const url = new URL(location.href);
  for (const k of ["restoreList", "listReturn", "detailTab", "metricResource", "metric", "metricFrom", "metricTo", "returnTo"]) url.searchParams.delete(k);
  if (token) { url.searchParams.set("listReturn", token); url.searchParams.set("restoreList", token); }
  history.replaceState(history.state, "", url);
  windows.delete(`${type}:${id}`);
}

function savedListUrl(type: DetailResourceType): URL | null {
  const r = readStoredReturn("listReturn");
  if (r?.type !== type || r.id !== detailResourceId(type)) return null;
  try {
    const url = new URL(r.url, location.origin);
    return url.origin === location.origin && url.pathname === "/" && url.searchParams.get("tab") === listTabs[type] ? url : null;
  } catch { return null; }
}

export function returnToResourceList(type: DetailResourceType, edit?: { id: number; section: "ssh" }): boolean {
  const url = savedListUrl(type) ?? (edit ? new URL(`/?tab=${listTabs[type]}`, location.origin) : null);
  if (!url) return false;
  url.pathname = `/${listTabs[type]}`;
  if (edit) { url.searchParams.set("edit", String(edit.id)); url.searchParams.set("editSection", edit.section); }
  history.pushState({}, "", url);
  window.dispatchEvent(new PopStateEvent("popstate"));
  return true;
}

function eraseListHistory() {
  windows.clear();
  try { for (const key of Object.keys(sessionStorage)) if (key.startsWith("resource-return:")) sessionStorage.removeItem(key); } catch {}
}
if (typeof window !== "undefined") {
  window.addEventListener("slide-session-expired", eraseListHistory);
  window.addEventListener("slide-permissions-loaded", eraseListHistory);
}
