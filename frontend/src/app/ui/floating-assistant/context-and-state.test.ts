import { describe, expect, it } from "vitest";
import {
  composeContextualMessage,
  findPendingInlineApproval,
  resolveFloatingVisualState,
  resolvePageContext,
  sanitizeSelectionSnippet,
} from "./context-and-state.ts";

describe("floating assistant context and S2 state machine", () => {
  it("enforces strict S2 5-state priority matrix", () => {
    const base = {
      connected: true,
      hasUnknownChatReceipt: false,
      hasPendingInlineApproval: false,
      chatRuntimePhase: null,
      hasActionableWorkbenchAttention: false,
      isAnySessionRunning: false,
      pageContextFocusable: false,
    };

    expect(resolveFloatingVisualState(base)).toBe("standby");
    expect(resolveFloatingVisualState({ ...base, pageContextFocusable: true })).toBe("focused");
    expect(resolveFloatingVisualState({ ...base, pageContextFocusable: true, isAnySessionRunning: true })).toBe("running");
    expect(
      resolveFloatingVisualState({
        ...base,
        pageContextFocusable: true,
        isAnySessionRunning: true,
        hasActionableWorkbenchAttention: true,
      }),
    ).toBe("attention");
    expect(resolveFloatingVisualState({ ...base, chatRuntimePhase: "approval" })).toBe("attention");
    expect(resolveFloatingVisualState({ ...base, hasPendingInlineApproval: true })).toBe("attention");
    expect(
      resolveFloatingVisualState({
        ...base,
        hasPendingInlineApproval: true,
        hasActionableWorkbenchAttention: true,
        isAnySessionRunning: true,
        connected: false,
      }),
    ).toBe("unknown");
    expect(resolveFloatingVisualState({ ...base, hasUnknownChatReceipt: true, isAnySessionRunning: true })).toBe("unknown");
  });

  it("identifies focusable asset/SQL/alert contexts and standby pages", () => {
    const inst = resolvePageContext({
      tab: "instance-detail",
      search: "?id=12&metricFrom=2027-01-01T00:00Z&metricTo=2027-01-01T01:00Z",
    });
    expect(inst.focusable).toBe(true);
    expect(inst.resourceType).toBe("instance");
    expect(inst.resourceId).toBe(12);
    expect(inst.summary).toContain("数据库实例 #12");
    expect(inst.summary).toContain("2027-01-01T00:00Z");
    expect(inst.quickPrompts.length).toBe(2);

    const srv = resolvePageContext({ tab: "server-detail", serverId: 9 });
    expect(srv.focusable).toBe(true);
    expect(srv.resourceId).toBe(9);

    const net = resolvePageContext({ tab: "network-device-detail", networkDeviceId: 5 });
    expect(net.focusable).toBe(true);
    expect(net.resourceId).toBe(5);

    const sql = resolvePageContext({ tab: "sql-console", search: "?id=7" });
    expect(sql.focusable).toBe(true);
    expect(sql.label).toContain("SQL 工作台");

    const ev = resolvePageContext({ tab: "events", search: "?alertId=42" });
    expect(ev.focusable).toBe(true);
    expect(ev.resourceType).toBe("alert");
    expect(ev.resourceId).toBe(42);

    for (const standbyTab of ["settings", "docs", "chat", "investigations", "users"] as const) {
      expect(resolvePageContext({ tab: standbyTab }).focusable).toBe(false);
    }
  });

  it("redacts sensitive credentials from selected page snippets", () => {
    const bearerFixture = ["Authorization:", "Bearer", `${["eyJhbGciOiJIUzI1NiJ9", "abcdefghijkl", "mnopqrstuvwx"].join(".")}`].join(" ");
    const pwdFixture = ["password", "super_secret_value"].join("=");
    const pemFixture = ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" ");
    const apiKeyFixture = ["api_key", ["sk", "1234567890abcdef"].join("-")].join("=");

    expect(sanitizeSelectionSnippet(bearerFixture)).toEqual({
      text: "[已脱敏片段]",
      redacted: true,
    });
    expect(sanitizeSelectionSnippet(pwdFixture)).toEqual({
      text: "[已脱敏片段]",
      redacted: true,
    });
    expect(sanitizeSelectionSnippet(pemFixture)).toEqual({
      text: "[已脱敏片段]",
      redacted: true,
    });

    const ctx = resolvePageContext({
      tab: "sql-console",
      selectionText: "ERROR 1205 (HY000): Lock wait timeout exceeded",
    });
    expect(ctx.selectionRedacted).toBe(false);
    expect(composeContextualMessage("帮我排查", ctx, true, true)).toContain("Lock wait timeout exceeded");
    expect(composeContextualMessage("帮我排查", ctx, false, false)).toBe("帮我排查");

    const secretCtx = resolvePageContext({
      tab: "sql-console",
      selectionText: apiKeyFixture,
    });
    expect(secretCtx.selectionRedacted).toBe(true);
    expect(composeContextualMessage("帮我排查", secretCtx, true, true)).not.toContain(apiKeyFixture.split("=")[1]);
  });

  it("finds active pending inline approvals and ignores settled/expired ones", () => {
    const expiresFuture = new Date(Date.now() + 60_000).toISOString();
    const expiresPast = new Date(Date.now() - 60_000).toISOString();
    const pendingMsg = [
      {
        role: "assistant",
        content: [{ type: "tool_call", id: "c1", name: "slide_update_db_config", args: { instanceId: 12, password: "secret" } }],
      },
      {
        role: "tool",
        toolCallId: "c1",
        toolName: "slide_update_db_config",
        content: JSON.stringify({
          errorCode: "APPROVAL_REQUIRED",
          data: { approvalId: "ap-100", riskLevel: "high", expiresAt: expiresFuture },
        }),
      },
    ];
    const found = findPendingInlineApproval(pendingMsg);
    expect(found?.approvalId).toBe("ap-100");
    expect(found?.toolName).toBe("slide_update_db_config");

    const expiredMsg = [
      {
        role: "tool",
        toolCallId: "c2",
        toolName: "slide_update_db_config",
        content: JSON.stringify({
          errorCode: "APPROVAL_REQUIRED",
          data: { approvalId: "ap-old", expiresAt: expiresPast },
        }),
      },
    ];
    expect(findPendingInlineApproval(expiredMsg)).toBeNull();

    const settledMsg = [
      ...pendingMsg,
      {
        role: "tool",
        toolCallId: "c3",
        toolName: "slide_update_db_config",
        content: JSON.stringify({
          errorCode: "APPROVAL_CONSUMED",
          data: { approvalId: "ap-100" },
        }),
      },
    ];
    expect(findPendingInlineApproval(settledMsg)).toBeNull();
  });
});
