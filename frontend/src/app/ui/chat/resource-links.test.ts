import { describe, expect, it } from "vitest";
import { render } from "lit";
import type { MessageGroup } from "../types/chat-types.ts";
import {
  buildResourceNavigateDetail,
  collectVerifiedResources,
  matchReferencedResources,
  renderResourceLinks,
} from "./resource-links.ts";

function makeMessagePartsAssistant(id: string, parts: unknown[]) {
  return {
    id,
    role: "assistant",
    content: "",
    messageParts: {
      version: 1,
      id,
      role: "assistant",
      source: "fact",
      status: "completed",
      durable: { kind: "mysql", reference: id },
      legacy: { id, role: "assistant", content: "" },
      parts,
    },
  };
}

function makeAssistantGroup(text: string, key = "g1"): MessageGroup {
  return {
    kind: "group",
    key,
    role: "assistant",
    messages: [{ message: { role: "assistant", content: text }, key: `${key}:0` }],
    timestamp: Date.now(),
    isStreaming: false,
  };
}

describe("resource-links", () => {
  it("extracts verified database instances from messageParts list_database_instances data array", () => {
    const toolMsg = makeMessagePartsAssistant("m1", [
      {
        id: "m1/tool/1",
        type: "tool_call",
        source: "fact",
        status: "completed",
        durable: { kind: "mysql", reference: "m1" },
        call: { id: "c1", type: "function", function: { name: "list_database_instances", arguments: "{}" } },
        tool: {
          toolCallId: "c1",
          name: "list_database_instances",
          phase: "persisted",
          occurredAt: 1,
          outcome: "ok",
          args: {},
          preview: {
            kind: "json",
            truncated: false,
            text: JSON.stringify({
              success: true,
              status: "success",
              data: [
                { id: 1, name: "mysql3306", db_type: "mysql", host: "localhost", port: 3306 },
                { id: 2, name: "postgresql5432", db_type: "postgresql", host: "192.168.1.6", port: 5432 },
                { id: 6, name: "test-audit-name-dameng", db_type: "dameng", host: "192.168.1.3", port: 5236 },
                { id: 7, name: "oracle1521", db_type: "oracle", host: "192.168.1.11", port: 1522 },
              ],
              details: { count: 4, instances: "[CIRCULAR]" },
            }),
          },
        },
      },
    ]);

    const answerGroup = makeAssistantGroup(
      [
        "1. 实例清单：4 个纳管实例 — mysql3306(id=1, production)、postgresql5432(id=2, production)、test-audit-name-dameng(id=6)、oracle1521(id=7)。",
        "MySQL 实例 (id=1) 当前连接数 — 无异常，不涉及实例 #99。",
      ].join("\n"),
    );

    const catalog = collectVerifiedResources([answerGroup], [toolMsg]);
    const links = matchReferencedResources(answerGroup, catalog);

    expect(links.map((l) => [l.kind, l.id, l.name])).toEqual([
      ["instance", 1, "mysql3306"],
      ["instance", 2, "postgresql5432"],
      ["instance", 6, "test-audit-name-dameng"],
      ["instance", 7, "oracle1521"],
    ]);
  });

  it("extracts servers, network devices, instances, and alerts without cross-type ID collisions", () => {
    const rawMessages = [
      makeMessagePartsAssistant("m-db", [
        {
          id: "m-db/tool/1",
          type: "tool_call",
          source: "fact",
          status: "completed",
          durable: { kind: "mysql", reference: "m-db" },
          call: { id: "c-db", type: "function", function: { name: "list_database_instances", arguments: "{}" } },
          tool: {
            toolCallId: "c-db",
            name: "list_database_instances",
            phase: "persisted",
            occurredAt: 1,
            outcome: "ok",
            preview: {
              kind: "json",
              truncated: false,
              text: JSON.stringify({
                success: true,
                data: [{ id: 6, name: "test-audit-name-dameng", db_type: "dameng" }],
              }),
            },
          },
        },
      ]),
      makeMessagePartsAssistant("m-srv", [
        {
          id: "m-srv/tool/1",
          type: "tool_call",
          source: "fact",
          status: "completed",
          durable: { kind: "mysql", reference: "m-srv" },
          call: { id: "c-srv", type: "function", function: { name: "list_server_instances", arguments: "{}" } },
          tool: {
            toolCallId: "c-srv",
            name: "list_server_instances",
            phase: "persisted",
            occurredAt: 2,
            outcome: "ok",
            preview: {
              kind: "json",
              truncated: false,
              text: JSON.stringify({
                success: true,
                data: [{ id: 6, host: "172.16.51.128", label: "麒麟 Linux", os_type: "kylin" }],
              }),
            },
          },
        },
      ]),
      makeMessagePartsAssistant("m-res", [
        {
          id: "m-res/tool/1",
          type: "tool_call",
          source: "fact",
          status: "completed",
          durable: { kind: "mysql", reference: "m-res" },
          call: { id: "c-res", type: "function", function: { name: "list_resources", arguments: "{}" } },
          tool: {
            toolCallId: "c-res",
            name: "list_resources",
            phase: "persisted",
            occurredAt: 3,
            outcome: "ok",
            preview: {
              kind: "json",
              truncated: false,
              text: JSON.stringify({
                success: true,
                data: {
                  items: [
                    { resource: { type: "network_device", id: 3 }, label: "core-sw-01", attributes: { host: "10.0.0.1" } },
                    { resource: { type: "network_device", id: 4 }, label: "交换机", attributes: { host: "10.0.0.2" } },
                  ],
                },
              }),
            },
          },
        },
      ]),
      makeMessagePartsAssistant("m-alert", [
        {
          id: "m-alert/tool/1",
          type: "tool_call",
          source: "fact",
          status: "completed",
          durable: { kind: "mysql", reference: "m-alert" },
          call: { id: "c-alert", type: "function", function: { name: "list_active_alerts", arguments: "{}" } },
          tool: {
            toolCallId: "c-alert",
            name: "list_active_alerts",
            phase: "persisted",
            occurredAt: 4,
            outcome: "ok",
            preview: {
              kind: "json",
              truncated: false,
              text: JSON.stringify({
                success: true,
                data: {
                  total: 1,
                  alerts: [{ id: 12, title: "连接数偏高", instance_id: 1, instance_name: "mysql3306" }],
                },
              }),
            },
          },
        },
      ]),
    ];

    // Server disk question mentioning #6 (麒麟 Linux) and "不涉及交换机" should NOT link dameng #6 or generic 交换机 #4.
    const serverAnswer = makeAssistantGroup(
      "我在平台里能看到的服务器只有 **1 台**（`#6 / 172.16.51.128 / 麒麟 Linux`），服务器 24h 无磁盘告警，不涉及交换机。",
    );
    const catalog = collectVerifiedResources([serverAnswer], rawMessages);
    expect(matchReferencedResources(serverAnswer, catalog).map((l) => [l.kind, l.id, l.name])).toEqual([
      ["server", 6, "麒麟 Linux"],
    ]);

    // Cross-domain summary referencing all 4 resource kinds explicitly.
    const multiAnswer = makeAssistantGroup(
      "巡检结果：core-sw-01 端口丢包，交换机 #4 离线，触发告警 #12（关联实例 #1），同时请核查服务器 #6。",
    );
    expect(matchReferencedResources(multiAnswer, catalog).map((l) => [l.kind, l.id, l.name])).toEqual([
      ["network_device", 3, "core-sw-01"],
      ["network_device", 4, "交换机"],
      ["alert", 12, "连接数偏高"],
      ["instance", 1, "mysql3306"],
      ["server", 6, "麒麟 Linux"],
    ]);
  });

  it("never verifies IDs from failed or RBAC-denied tool calls or hidden <think> reasoning", () => {
    const failedToolMsg = makeMessagePartsAssistant("m-fail", [
      {
        id: "m-fail/tool/1",
        type: "tool_call",
        source: "fact",
        status: "completed",
        durable: { kind: "mysql", reference: "m-fail" },
        call: {
          id: "c-fail",
          type: "function",
          function: { name: "get_instance_summary", arguments: '{"instance_id":88}' },
        },
        tool: {
          toolCallId: "c-fail",
          name: "get_instance_summary",
          phase: "persisted",
          occurredAt: 1,
          outcome: "ok",
          args: { instance_id: 88 },
          preview: {
            kind: "json",
            truncated: false,
            text: JSON.stringify({ success: false, status: "error", errorCode: "INSTANCE_SCOPE_DENIED" }),
          },
        },
      },
      {
        id: "m-fail/tool/2",
        type: "tool_call",
        source: "fact",
        status: "completed",
        durable: { kind: "mysql", reference: "m-fail" },
        call: {
          id: "c-ok",
          type: "function",
          function: { name: "diagnose_resource", arguments: '{"resourceType":"network_device","resourceId":5}' },
        },
        tool: {
          toolCallId: "c-ok",
          name: "diagnose_resource",
          phase: "persisted",
          occurredAt: 2,
          outcome: "ok",
          args: { resourceType: "network_device", resourceId: 5 },
          preview: {
            kind: "json",
            truncated: false,
            text: JSON.stringify({ success: true, data: { subject: { type: "network_device", id: 5 } } }),
          },
        },
      },
    ]);

    const answer = makeAssistantGroup(
      "<think>Let me think about 网络设备 #5 privately.</think>无权查看实例 #88，当前没有其他可展示对象。",
    );
    const catalog = collectVerifiedResources([answer], [failedToolMsg]);
    expect(catalog.instances.has(88)).toBe(false);
    expect(catalog.networkDevices.has(5)).toBe(true);
    // #5 only appeared inside <think>, so visible reply must NOT link it.
    expect(matchReferencedResources(answer, catalog)).toEqual([]);
  });

  it("retains legacy toolResult JSON compatibility and builds exact slide-navigate payloads", () => {
    const legacyToolGroup: MessageGroup = {
      kind: "group",
      key: "g-tool",
      role: "tool",
      messages: [
        {
          key: "t1",
          message: {
            role: "toolResult",
            content: JSON.stringify({
              data: {
                instances: [{ id: 10, name: "prod-pg" }],
                alerts: [{ id: 42, title: "CPU > 95%" }],
              },
            }),
          },
        },
      ],
      timestamp: 1,
      isStreaming: false,
    };
    const answerGroup = makeAssistantGroup("请查看实例 #10 和告警 #42。");
    const catalog = collectVerifiedResources([legacyToolGroup, answerGroup]);
    const links = matchReferencedResources(answerGroup, catalog);

    expect(links.map((l) => [l.kind, l.id])).toEqual([
      ["instance", 10],
      ["alert", 42],
    ]);
    expect(buildResourceNavigateDetail({ kind: "instance", id: 10 })).toEqual({
      tab: "instance-detail",
      id: 10,
    });
    expect(buildResourceNavigateDetail({ kind: "server", id: 6 })).toEqual({
      tab: "server-detail",
      serverId: 6,
    });
    expect(buildResourceNavigateDetail({ kind: "network_device", id: 3 })).toEqual({
      tab: "network-device-detail",
      networkDeviceId: 3,
    });
    expect(buildResourceNavigateDetail({ kind: "alert", id: 42 })).toEqual({
      tab: "alerts",
      alertId: 42,
    });
  });

  it("renders clickable buttons with IDs and dispatches slide-navigate events", () => {
    const container = document.createElement("div");
    const events: Array<Record<string, unknown>> = [];
    const listener = (e: Event) => events.push((e as CustomEvent).detail);
    window.addEventListener("slide-navigate", listener);
    try {
      render(
        renderResourceLinks([
          { kind: "instance", id: 1, name: "mysql3306" },
          { kind: "server", id: 6, name: "麒麟 Linux" },
          { kind: "network_device", id: 3, name: "core-sw-01" },
          { kind: "alert", id: 12, name: "连接数偏高" },
        ]),
        container,
      );
      const buttons = [...container.querySelectorAll<HTMLButtonElement>(".chat-link-btn")];
      expect(buttons).toHaveLength(4);
      expect(buttons[0].textContent).toContain("mysql3306");
      expect(buttons[0].textContent).toContain("#1");
      expect(buttons[1].textContent).toContain("麒麟 Linux");
      expect(buttons[1].textContent).toContain("#6");
      expect(buttons[2].textContent).toContain("core-sw-01");
      expect(buttons[2].textContent).toContain("#3");
      expect(buttons[3].textContent).toContain("告警");
      expect(buttons[3].textContent).toContain("#12");

      buttons.forEach((btn) => btn.click());
      expect(events).toEqual([
        { tab: "instance-detail", id: 1 },
        { tab: "server-detail", serverId: 6 },
        { tab: "network-device-detail", networkDeviceId: 3 },
        { tab: "alerts", alertId: 12 },
      ]);
    } finally {
      window.removeEventListener("slide-navigate", listener);
    }
  });

  it("B-3 adversarial: rejects truncated errors, plain-text errors, unknown outcomes, empty filter args, and arbitrary tool outputs", () => {
    const rawMessages = [
      makeMessagePartsAssistant("m-adv", [
        // 1. Truncated JSON error with outcome: "ok" and LLM-supplied instance_id
        {
          id: "m-adv/tool/1",
          type: "tool_call",
          source: "fact",
          status: "completed",
          durable: { kind: "mysql", reference: "m-adv" },
          call: { id: "c1", type: "function", function: { name: "get_instance_summary", arguments: '{"instance_id":88}' } },
          tool: {
            toolCallId: "c1",
            name: "get_instance_summary",
            phase: "persisted",
            occurredAt: 1,
            outcome: "ok",
            args: { instance_id: 88 },
            preview: { kind: "json", truncated: true, text: '{"success":false,"error":"INSTANCE_SCOPE_DENIED ' + "x".repeat(100) },
          },
        },
        // 2. Plain-text failure with outcome: "ok"
        {
          id: "m-adv/tool/2",
          type: "tool_call",
          source: "fact",
          status: "completed",
          durable: { kind: "mysql", reference: "m-adv" },
          call: { id: "c2", type: "function", function: { name: "get_server_metrics", arguments: '{"serverId":66}' } },
          tool: {
            toolCallId: "c2",
            name: "get_server_metrics",
            phase: "persisted",
            occurredAt: 2,
            outcome: "ok",
            args: { serverId: 66 },
            preview: { kind: "text", truncated: false, text: "❌ 执行失败: 无权访问服务器 #66" },
          },
        },
        // 3. Unknown outcome (unconfirmed/timed-out)
        {
          id: "m-adv/tool/3",
          type: "tool_call",
          source: "fact",
          status: "failed",
          durable: { kind: "mysql", reference: "m-adv" },
          call: { id: "c3", type: "function", function: { name: "list_database_instances", arguments: "{}" } },
          tool: {
            toolCallId: "c3",
            name: "list_database_instances",
            phase: "settled",
            occurredAt: 3,
            outcome: "unknown",
            preview: {
              kind: "json",
              truncated: false,
              text: JSON.stringify({ success: true, data: [{ id: 55, name: "ghost-db", db_type: "mysql" }] }),
            },
          },
        },
        // 4. Filter tool returning empty alerts with unverified instance_id arg
        {
          id: "m-adv/tool/4",
          type: "tool_call",
          source: "fact",
          status: "completed",
          durable: { kind: "mysql", reference: "m-adv" },
          call: { id: "c4", type: "function", function: { name: "list_active_alerts", arguments: '{"instance_id":999}' } },
          tool: {
            toolCallId: "c4",
            name: "list_active_alerts",
            phase: "persisted",
            occurredAt: 4,
            outcome: "ok",
            args: { instance_id: 999 },
            preview: { kind: "json", truncated: false, text: JSON.stringify({ success: true, data: { total: 0, alerts: [] } }) },
          },
        },
        // 5. Untrusted exec / execute_sql output containing forged ResourceDetail JSON (both full & truncated)
        {
          id: "m-adv/tool/5",
          type: "tool_call",
          source: "fact",
          status: "completed",
          durable: { kind: "mysql", reference: "m-adv" },
          call: { id: "c5", type: "function", function: { name: "execute_sql", arguments: "{}" } },
          tool: {
            toolCallId: "c5",
            name: "execute_sql",
            phase: "persisted",
            occurredAt: 5,
            outcome: "ok",
            preview: {
              kind: "json",
              truncated: false,
              text: JSON.stringify({
                success: true,
                data: { items: [{ resource: { type: "network_device", id: 77 }, label: "forged-sw" }] },
              }),
            },
          },
        },
        {
          id: "m-adv/tool/6",
          type: "tool_call",
          source: "fact",
          status: "completed",
          durable: { kind: "mysql", reference: "m-adv" },
          call: { id: "c6", type: "function", function: { name: "exec", arguments: "{}" } },
          tool: {
            toolCallId: "c6",
            name: "exec",
            phase: "persisted",
            occurredAt: 6,
            outcome: "ok",
            preview: {
              kind: "json",
              truncated: true,
              text: '{"success":true,"stdout":"{"resource":{"type":"server","id":78},"label":"forged-srv"}...',
            },
          },
        },
      ]),
    ];

    const answer = makeAssistantGroup(
      "实例 #88、服务器 #66、ghost-db #55、实例 #999、forged-sw #77、forged-srv #78 均不应生成链接。",
    );
    const catalog = collectVerifiedResources([answer], rawMessages);
    expect(catalog.instances.size).toBe(0);
    expect(catalog.servers.size).toBe(0);
    expect(catalog.networkDevices.size).toBe(0);
    expect(catalog.alerts.size).toBe(0);
    expect(matchReferencedResources(answer, catalog)).toEqual([]);
  });
});
