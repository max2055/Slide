import type { Tab } from "./navigation.ts";

type NavigationContext = {
  id?: unknown;
  session?: unknown;
  serverId?: unknown;
  networkDeviceId?: unknown;
  investigationId?: unknown;
  editResourceId?: unknown;
  alertId?: unknown;
  reportId?: unknown;
};

function positiveIntParam(value: unknown): string | null {
  const num = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : Number(value);
  return Number.isSafeInteger(num) && num > 0 ? String(num) : null;
}

/** Build the URL after a cross-view navigation event without dropping detail context. */
export function buildNavigationUrl(currentUrl: URL | string, tab: Tab, context: NavigationContext = {}): URL {
  const { id, session, serverId, networkDeviceId, investigationId, editResourceId, alertId, reportId } = context;
  const effectiveServerId = serverId ?? (tab === "server-detail" ? id : undefined);
  const effectiveNetworkDeviceId = networkDeviceId ?? (tab === "network-device-detail" ? id : undefined);
  const effectiveInstanceId = tab === "instance-detail" ? id : undefined;
  const effectiveAlertId = (tab === "alerts" || tab === "events") ? positiveIntParam(alertId) : null;
  const effectiveReportId = tab === "reports" ? positiveIntParam(reportId) : null;
  const url = new URL(currentUrl.toString());

  const targetId = effectiveNetworkDeviceId ?? effectiveServerId ?? effectiveInstanceId;
  if (targetId) {
    const sourceId = url.searchParams.get("networkDeviceId") ?? url.searchParams.get("id");
    if (sourceId !== String(targetId)) url.searchParams.delete("detailTab");
    url.searchParams.delete("restoreList");
  } else {
    url.searchParams.delete("detailTab");
    url.searchParams.delete("listReturn");
  }

  url.searchParams.set("tab", tab);
  if (['instances-db', 'servers', 'network-devices'].includes(tab) && Number.isSafeInteger(editResourceId) && Number(editResourceId) > 0) {
    url.searchParams.set('edit', String(editResourceId));
  } else url.searchParams.delete('edit');
  if (effectiveServerId) url.searchParams.set("id", String(effectiveServerId));
  else if (effectiveInstanceId) url.searchParams.set("id", String(effectiveInstanceId));
  else url.searchParams.delete("id");
  if (effectiveNetworkDeviceId) url.searchParams.set("networkDeviceId", String(effectiveNetworkDeviceId));
  else url.searchParams.delete("networkDeviceId");
  if (effectiveAlertId) url.searchParams.set("alertId", effectiveAlertId);
  else url.searchParams.delete("alertId");
  if (effectiveReportId) url.searchParams.set("reportId", effectiveReportId);
  else url.searchParams.delete("reportId");
  if (session) url.searchParams.set("session", String(session));
  else url.searchParams.delete("session");
  if (tab === 'investigations' && investigationId) url.searchParams.set('investigation', String(investigationId));
  else url.searchParams.delete('investigation');
  if (tab !== "docs") url.hash = "";
  return url;
}
