import { afterEach, describe, expect, it } from "vitest";

import type { AlertList } from "./alert-list.js";
import "./alert-list.js";

async function settle(element: HTMLElement & { updateComplete: Promise<unknown> }) {
  await element.updateComplete;
  await new Promise((resolve) => setTimeout(resolve, 0));
  await element.updateComplete;
}

describe("alert-list network-device targets", () => {
  afterEach(() => document.body.replaceChildren());

  it("emits a device navigation event for a network-device alert target", async () => {
    const element = document.createElement("alert-list") as any;
    element.alerts = [{
      id: 1,
      instance_id: null,
      alert_type: "network_interface_down",
      severity: "critical",
      title: "Interface down",
      message: "GigabitEthernet0/0/1 is down",
      status: "acknowledged",
      acknowledged: true,
      created_at: "2026-08-26T00:00:00.000Z",
      target_type: "network_device",
      network_device_id: 9,
      network_device_name: "Huawei edge",
    }];
    element.loading = false;
    element.total = 1;
    element.stats = { total: 1, resolved: 0, unread: 0, critical: 1, warning: 0 };
    let detail: unknown;
    element.addEventListener("alert-navigate-network-device", (event: CustomEvent) => { detail = event.detail; });
    document.body.append(element);
    await settle(element);

    const target = element.shadowRoot?.querySelector(".instance-badge") as HTMLElement | null;
    expect(target).toBeTruthy();
    target?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(detail).toEqual({ id: 9 });
  });

  it("keeps pagination and the selected resource on a page with no local matches", async () => {
    const element = document.createElement("alert-list") as AlertList;
    element.total = 54;
    element.filterTargetType = "server";
    element.filterServerId = 7;
    element.servers = [{ id: 7, host: "fixture.invalid" }];
    let newPage: number | undefined;
    element.addEventListener("alert-page-change", (event) => { newPage = (event as CustomEvent<{ page: number }>).detail.page; });
    document.body.append(element);
    await settle(element);

    expect(element.shadowRoot?.querySelector('[aria-label="告警列表范围"]')?.textContent).toContain("本页匹配 0 条");
    expect(element.shadowRoot?.querySelector<HTMLSelectElement>('[aria-label="服务器"]')?.value).toBe("7");
    const next = [...(element.shadowRoot?.querySelectorAll<HTMLButtonElement>(".pagination button") ?? [])]
      .find((button) => button.textContent?.includes("下一页"));
    expect(next?.disabled).toBe(false);
    next?.click();
    expect(newPage).toBe(1);
  });

  it("navigates valid server targets and hides invalid links/acknowledge on anomalous alert targets", async () => {
    const element = document.createElement("alert-list") as any;
    element.alerts = [
      {
        id: 10,
        instance_id: null,
        server_id: 1,
        server_name: "Qualification server RCA",
        target_type: "server",
        alert_type: "availability",
        severity: "critical",
        title: "Server CPU high",
        message: "cpu 95%",
        status: "unread",
        acknowledged: false,
        created_at: "2026-11-29T00:00:00.000Z",
      },
      {
        id: 11,
        instance_id: null,
        instance_name: "实例 #null",
        server_id: null,
        target_type: "instance",
        target_anomaly: "TARGET_MISSING",
        alert_type: "availability",
        severity: "warning",
        title: "Orphan alert",
        message: "missing ref",
        status: "unread",
        acknowledged: false,
        created_at: "2026-11-29T00:00:00.000Z",
      },
      {
        id: 12,
        instance_id: 2,
        server_id: 3,
        target_type: "unknown",
        target_anomaly: "TARGET_CONFLICT",
        alert_type: "availability",
        severity: "warning",
        title: "Conflicting alert",
        message: "multiple refs",
        status: "unread",
        acknowledged: false,
        created_at: "2026-11-29T00:00:00.000Z",
      },
    ];
    element.loading = false;
    element.total = 3;
    element.stats = { total: 3, resolved: 0, unread: 3, critical: 1, warning: 2 };
    let serverDetail: unknown;
    element.addEventListener("alert-navigate-server", (event: CustomEvent) => { serverDetail = event.detail; });
    document.body.append(element);
    await settle(element);

    const rows = element.shadowRoot?.querySelectorAll("tbody tr") ?? [];
    expect(rows).toHaveLength(3);

    // Valid server row has clickable link + acknowledge button
    const serverLink = rows[0].querySelector("a.instance-badge") as HTMLElement | null;
    expect(serverLink?.textContent).toBe("Qualification server RCA");
    serverLink?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
    expect(serverDetail).toEqual({ id: 1 });
    expect(rows[0].textContent).toContain("确认");

    // Missing target row has no link, no acknowledge button, and explainable status
    expect(rows[1].querySelector("a.instance-badge")).toBeNull();
    expect(rows[1].textContent).toContain("目标缺失（历史异常）");
    expect(rows[1].textContent).not.toContain("实例 #null");
    expect(rows[1].textContent).not.toContain("确认");

    // Conflicting target row has no link, no acknowledge button, and explainable status
    expect(rows[2].querySelector("a.instance-badge")).toBeNull();
    expect(rows[2].textContent).toContain("目标冲突（历史异常）");
    expect(rows[2].textContent).not.toContain("确认");
  });
});
