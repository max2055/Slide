import { describe, expect, it } from "vitest";
import { render } from "lit";
import type { MessageGroup } from "../types/chat-types.ts";
import { buildResourceNavigateDetail, collectVerifiedResources, matchReferencedResources, renderResourceLinks } from "./resource-links.ts";

function toolPart(id: string, name: string, previewText: string, opts: {
  args?: Record<string, unknown>; outcome?: string; phase?: string; status?: string; kind?: string; truncated?: boolean;
} = {}) {
  return {
    id, type: "tool_call", source: "fact", status: opts.status ?? "completed",
    durable: { kind: "mysql", reference: id },
    call: { id: `c-${id}`, type: "function", function: { name, arguments: JSON.stringify(opts.args ?? {}) } },
    tool: {
      toolCallId: `c-${id}`, name, phase: opts.phase ?? "persisted", occurredAt: 1,
      outcome: opts.outcome ?? "ok", ...(opts.args ? { args: opts.args } : {}),
      preview: { kind: opts.kind ?? "json", truncated: opts.truncated ?? false, text: previewText },
    },
  };
}

function makePartsMsg(id: string, parts: unknown[]) {
  return {
    id, role: "assistant", content: "",
    messageParts: {
      version: 1, id, role: "assistant", source: "fact", status: "completed",
      durable: { kind: "mysql", reference: id }, legacy: { id, role: "assistant", content: "" }, parts,
    },
  };
}

const makeGroup = (text: string, key = "g1"): MessageGroup => ({
  kind: "group", key, role: "assistant",
  messages: [{ message: { role: "assistant", content: text }, key: `${key}:0` }],
  timestamp: Date.now(), isStreaming: false,
});

describe("resource-links", () => {
  it("extracts verified instances, servers, network devices, and alerts without cross-type ID collisions", () => {
    const dbMsg = makePartsMsg("m1", [toolPart("m1/1", "list_database_instances", JSON.stringify({
      success: true, status: "success", details: { count: 4, instances: "[CIRCULAR]" },
      data: [
        { id: 1, name: "mysql3306", db_type: "mysql", host: "localhost", port: 3306 },
        { id: 2, name: "postgresql5432", db_type: "postgresql", host: "192.168.1.6", port: 5432 },
        { id: 6, name: "test-audit-name-dameng", db_type: "dameng", host: "192.168.1.3", port: 5236 },
        { id: 7, name: "oracle1521", db_type: "oracle", host: "192.168.1.11", port: 1522 },
      ],
    }))]);
    const dbAnswer = makeGroup("1. 实例清单：4 个纳管实例 — mysql3306(id=1, production)、postgresql5432(id=2, production)、test-audit-name-dameng(id=6)、oracle1521(id=7)。\nMySQL 实例 (id=1) 当前连接数 — 无异常，不涉及实例 #99。");
    expect(matchReferencedResources(dbAnswer, collectVerifiedResources([dbAnswer], [dbMsg])).map(l => [l.kind, l.id, l.name]))
      .toEqual([["instance", 1, "mysql3306"], ["instance", 2, "postgresql5432"], ["instance", 6, "test-audit-name-dameng"], ["instance", 7, "oracle1521"]]);

    const rawMessages = [
      makePartsMsg("m-db", [toolPart("db/1", "list_database_instances", JSON.stringify({ success: true, data: [{ id: 6, name: "test-audit-name-dameng", db_type: "dameng" }] }))]),
      makePartsMsg("m-srv", [toolPart("srv/1", "list_server_instances", JSON.stringify({ success: true, data: [{ id: 6, host: "172.16.51.128", label: "麒麟 Linux", os_type: "kylin" }] }))]),
      makePartsMsg("m-res", [toolPart("res/1", "list_resources", JSON.stringify({ success: true, data: { items: [
        { resource: { type: "network_device", id: 3 }, label: "core-sw-01", attributes: { host: "10.0.0.1" } },
        { resource: { type: "network_device", id: 4 }, label: "交换机", attributes: { host: "10.0.0.2" } },
      ] } }))]),
      makePartsMsg("m-alert", [toolPart("al/1", "list_active_alerts", JSON.stringify({ success: true, data: { total: 1, alerts: [{ id: 12, title: "连接数偏高", instance_id: 1, instance_name: "mysql3306" }] } }))]),
    ];

    const serverAnswer = makeGroup("我在平台里能看到的服务器只有 **1 台**（`#6 / 172.16.51.128 / 麒麟 Linux`），服务器 24h 无磁盘告警，不涉及交换机。");
    const catalog = collectVerifiedResources([serverAnswer], rawMessages);
    expect(matchReferencedResources(serverAnswer, catalog).map(l => [l.kind, l.id, l.name])).toEqual([["server", 6, "麒麟 Linux"]]);

    const multiAnswer = makeGroup("巡检结果：core-sw-01 端口丢包，交换机 #4 离线，触发告警 #12（关联实例 #1），同时请核查服务器 #6。");
    expect(matchReferencedResources(multiAnswer, catalog).map(l => [l.kind, l.id, l.name])).toEqual([
      ["network_device", 3, "core-sw-01"], ["network_device", 4, "交换机"],
      ["alert", 12, "连接数偏高"], ["instance", 1, "mysql3306"], ["server", 6, "麒麟 Linux"],
    ]);
  });

  it("never verifies IDs from failed/denied calls, hidden <think> reasoning, or B-3 adversarial outputs", () => {
    const failedMsg = makePartsMsg("m-fail", [
      toolPart("f/1", "get_instance_summary", JSON.stringify({ success: false, status: "error", errorCode: "INSTANCE_SCOPE_DENIED" }), { args: { instance_id: 88 } }),
      toolPart("f/2", "diagnose_resource", JSON.stringify({ success: true, data: { subject: { type: "network_device", id: 5 } } }), { args: { resourceType: "network_device", resourceId: 5 } }),
    ]);
    const thinkAnswer = makeGroup("<think>Let me think about 网络设备 #5 privately.</think>无权查看实例 #88，当前没有其他可展示对象。");
    const c1 = collectVerifiedResources([thinkAnswer], [failedMsg]);
    expect(c1.instances.has(88)).toBe(false);
    expect(c1.networkDevices.has(5)).toBe(true);
    expect(matchReferencedResources(thinkAnswer, c1)).toEqual([]);

    const advMsg = makePartsMsg("m-adv", [
      toolPart("a/1", "get_instance_summary", '{"success":false,"error":"INSTANCE_SCOPE_DENIED ' + "x".repeat(100), { args: { instance_id: 88 }, truncated: true }),
      toolPart("a/2", "get_server_metrics", "❌ 执行失败: 无权访问服务器 #66", { args: { serverId: 66 }, kind: "text" }),
      toolPart("a/3", "list_database_instances", JSON.stringify({ success: true, data: [{ id: 55, name: "ghost-db", db_type: "mysql" }] }), { status: "failed", phase: "settled", outcome: "unknown" }),
      toolPart("a/4", "list_active_alerts", JSON.stringify({ success: true, data: { total: 0, alerts: [] } }), { args: { instance_id: 999 } }),
      toolPart("a/5", "execute_sql", JSON.stringify({ success: true, data: { items: [{ resource: { type: "network_device", id: 77 }, label: "forged-sw" }] } })),
      toolPart("a/6", "exec", '{"success":true,"stdout":"{"resource":{"type":"server","id":78},"label":"forged-srv"}...', { truncated: true }),
    ]);
    const advAnswer = makeGroup("实例 #88、服务器 #66、ghost-db #55、实例 #999、forged-sw #77、forged-srv #78 均不应生成链接。");
    const c2 = collectVerifiedResources([advAnswer], [advMsg]);
    expect([c2.instances.size, c2.servers.size, c2.networkDevices.size, c2.alerts.size]).toEqual([0, 0, 0, 0]);
    expect(matchReferencedResources(advAnswer, c2)).toEqual([]);
  });

  it("retains legacy toolResult JSON compatibility, builds slide-navigate payloads, and dispatches click events", () => {
    const legacyGroup: MessageGroup = {
      kind: "group", key: "g-tool", role: "tool", timestamp: 1, isStreaming: false,
      messages: [{ key: "t1", message: { role: "toolResult", content: JSON.stringify({ data: { instances: [{ id: 10, name: "prod-pg" }], alerts: [{ id: 42, title: "CPU > 95%" }] } }) } }],
    };
    const answerGroup = makeGroup("请查看实例 #10 和告警 #42。");
    expect(matchReferencedResources(answerGroup, collectVerifiedResources([legacyGroup, answerGroup])).map(l => [l.kind, l.id]))
      .toEqual([["instance", 10], ["alert", 42]]);

    expect(buildResourceNavigateDetail({ kind: "instance", id: 10 })).toEqual({ tab: "instance-detail", id: 10 });
    expect(buildResourceNavigateDetail({ kind: "server", id: 6 })).toEqual({ tab: "server-detail", serverId: 6 });
    expect(buildResourceNavigateDetail({ kind: "network_device", id: 3 })).toEqual({ tab: "network-device-detail", networkDeviceId: 3 });
    expect(buildResourceNavigateDetail({ kind: "alert", id: 42 })).toEqual({ tab: "alerts", alertId: 42 });

    const container = document.createElement("div");
    const events: Array<Record<string, unknown>> = [];
    const listener = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener("slide-navigate", listener);
    try {
      render(renderResourceLinks([
        { kind: "instance", id: 1, name: "mysql3306" }, { kind: "server", id: 6, name: "麒麟 Linux" },
        { kind: "network_device", id: 3, name: "core-sw-01" }, { kind: "alert", id: 12, name: "连接数偏高" },
      ]), container);
      const buttons = [...container.querySelectorAll<HTMLButtonElement>(".chat-link-btn")];
      expect(buttons).toHaveLength(4);
      expect(buttons.map(b => b.textContent)).toEqual([
        expect.stringMatching(/mysql3306.*#1/s), expect.stringMatching(/麒麟 Linux.*#6/s),
        expect.stringMatching(/core-sw-01.*#3/s), expect.stringMatching(/告警.*#12/s),
      ]);
      buttons.forEach(b => b.click());
      expect(events).toEqual([
        { tab: "instance-detail", id: 1 }, { tab: "server-detail", serverId: 6 },
        { tab: "network-device-detail", networkDeviceId: 3 }, { tab: "alerts", alertId: 12 },
      ]);
    } finally {
      window.removeEventListener("slide-navigate", listener);
    }
  });
});
