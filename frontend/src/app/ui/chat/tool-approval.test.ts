import { afterEach, describe, expect, it, vi } from "vitest";
import * as apiModule from "../../../api/index.js";
import { jsonResponse } from "../../../testing/test-harness.ts";
import {
  buildApprovalContinuePrompt, buildCredentialRefDraftMessage, canApproveAgentTools,
  collectSettledApprovalsFromCards, detectCredentialRefSuggestion, getAvailableCredentialTools,
  isApprovalExpired, isSensitiveApprovalFieldKey, issueAgentCredentialRef,
  MAX_CREDENTIAL_SECRET_LENGTH, parseToolApprovalResult, reconcileUnknownApproval,
  redactToolApprovalArgs, redactToolValueForDisplay, reviewInlineToolApproval, validateCredentialSecret,
} from "./tool-approval.ts";

afterEach(() => vi.restoreAllMocks());
const syntheticVal = (tag: string) => ["val", tag].join("-");

describe("parseToolApprovalResult & expiration", () => {
  it("parses valid payloads, rejects malformed/path-injection payloads, and evaluates expiration", () => {
    expect(parseToolApprovalResult(JSON.stringify({
      success: false, errorCode: "APPROVAL_REQUIRED", error: "Tool access requires approval",
      data: { approvalId: "42", expiresAt: "2099-01-01T00:00:00.000Z", riskLevel: "high", approvalScope: "once" },
    }))).toEqual({
      approvalId: "42", errorCode: "APPROVAL_REQUIRED", expiresAt: "2099-01-01T00:00:00.000Z",
      riskLevel: "high", approvalScope: "once", status: undefined, error: "Tool access requires approval",
    });

    expect(parseToolApprovalResult(JSON.stringify({
      success: false, errorCode: "APPROVAL_PENDING", data: { approvalId: 99, status: "pending" },
    }))).toMatchObject({ approvalId: "99", errorCode: "APPROVAL_PENDING", status: "pending" });

    for (const badId of ["", "   ", "../42", "42/review", "42?a=1", "42#hash", "a".repeat(129), -1]) {
      expect(parseToolApprovalResult(JSON.stringify({ success: false, errorCode: "APPROVAL_REQUIRED", data: { approvalId: badId } }))).toBeNull();
    }
    expect(parseToolApprovalResult("APPROVAL_REQUIRED plain text")).toBeNull();
    expect(parseToolApprovalResult(JSON.stringify({ success: false, errorCode: "APPROVAL_CONSUMED", data: { approvalId: "42" } }))).toBeNull();
    expect(parseToolApprovalResult(`{"errorCode":"APPROVAL_REQUIRED","pad":"${"x".repeat(70_000)}"}`)).toBeNull();

    expect(isApprovalExpired("2020-01-01T00:00:00.000Z", Date.parse("2026-01-01T00:00:00.000Z"))).toBe(true);
    expect(isApprovalExpired("2099-01-01T00:00:00.000Z", Date.parse("2026-01-01T00:00:00.000Z"))).toBe(false);
    expect(isApprovalExpired(undefined)).toBe(false);
    expect(isApprovalExpired("not-a-date")).toBe(false);
  });
});

describe("redactToolApprovalArgs & redactToolValueForDisplay adversarial security boundary", () => {
  it("redacts sensitive keys across encodings/nesting while preserving benign shared refs", () => {
    const keys = [
      "password", "dbPassword", "db_passwd", "dbpwd", "rootpwd", "mysqlpwd", "x-api-key", "x_subscription_key",
      "authSecret", "privPassphrase", "snmpCommunity", "sshKey", "private_key", "client_key", "clientKey",
      "tls_key", "ssl_key", "hmac_key", "shared_key", "webhook", "connectionString", "jdbcUrl", "bearer",
      "jwt", "pwd", "dsn", "db%5Fpassword", "api%252Dkey", "db%255Fpwd", "api%2Dkey%ZZ", "clientSecret", "authorization",
    ];
    for (const k of keys) expect(isSensitiveApprovalFieldKey(k), k).toBe(true);

    const dbSec = syntheticVal("db-secret"), keyVal = syntheticVal("api-key"), encSec = syntheticVal("encoded"), nestSec = syntheticVal("nested");
    const sharedMeta = { env: "prod" };
    const rawArgs: Record<string, unknown> = {
      approvalId: "42", name: "prod-mysql-01", host: "10.0.0.15", port: 3306, ssh_port: 22,
      credential_ref: "ref-uuid-1234", firstMeta: sharedMeta, secondMeta: sharedMeta,
      nested: { authSecret: nestSec, host: "10.0.0.16" },
      dbPassword: dbSec, "x-api-key": keyVal, "db%5Fpassword": encSec,
    };

    const summary = redactToolApprovalArgs(rawArgs, 20);
    const byKey = (k: string) => summary.entries.find(e => e.key === k);
    expect(byKey("approvalId")).toBeUndefined();
    expect(byKey("name")).toEqual({ key: "name", value: "prod-mysql-01", redacted: false });
    expect(byKey("ssh_port")).toEqual({ key: "ssh_port", value: "22", redacted: false });
    expect(byKey("credential_ref")).toEqual({ key: "credential_ref", value: "ref-uuid-1234", redacted: false });
    expect(byKey("firstMeta")?.value).toBe("{ env: prod }");
    expect(byKey("secondMeta")?.value).toBe("{ env: prod }");
    for (const k of ["dbPassword", "x-api-key", "db%5Fpassword"]) expect(byKey(k)).toEqual({ key: k, value: "[已脱敏]", redacted: true });
    expect(byKey("nested")?.redacted).toBe(true);
    expect(byKey("nested")?.value).toContain("authSecret: [已脱敏]");
    expect(byKey("nested")?.value).not.toContain(nestSec);

    const serialized = JSON.stringify(redactToolValueForDisplay(rawArgs));
    for (const s of [dbSec, keyVal, encSec, nestSec]) expect(serialized).not.toContain(s);
    expect(serialized).toContain("prod-mysql-01");
  });

  it("redacts adversarial sensitive values even under benign field names", () => {
    const summary = redactToolApprovalArgs({
      a: ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----\nFAKEBODY"].join(" "),
      b: ["-----BEGIN", "PGP", "PRIVATE KEY", "BLOCK-----\nFAKEBODY"].join(" "),
      c: ["mysql://", "ops", ":", "dummy123", "@10.0.0.10:3306/app"].join(""),
      d: ["redis://", ":", "dummy123", "@10.0.0.10:6379/0"].join(""),
      e: ["Bearer ", "eyJ", "hbGciOiJIUzI1NiJ9.", "eyJzdWIiOiIxIn0.", "sigvalue0001"].join(""),
      f: ["dbPassword", "dummy123"].join("="),
      g: ["https://example.internal/a?", "clientSecret", "=dummy123"].join(""),
      h: JSON.stringify({ [["pass", "word"].join("")]: "dummy123" }),
      i: ["sk", "proj", "1234567890"].join("-"),
      j: "https://open.feishu.cn/open-apis/bot/v2/hook/abc-123-hook",
      k: ["Authorization", "CustomToken999"].join(": "),
    }, 20);
    for (const e of summary.entries) {
      expect(e.redacted, e.key).toBe(true);
      expect(e.value).toBe("[已脱敏]");
    }
  });
});

describe("permissions, suggestions, and settled card tracking", () => {
  it("checks approval permissions, scopes credential tools, and detects credential_ref suggestions", () => {
    expect([canApproveAgentTools(null), canApproveAgentTools(new Set(["approval:view", "chat:view"]))]).toEqual([false, false]);
    for (const p of ["approval:approve", "approval:*", "admin:*", "*"]) expect(canApproveAgentTools(new Set([p]))).toBe(true);

    expect(getAvailableCredentialTools(null)).toEqual([]);
    expect(getAvailableCredentialTools(new Set(["chat:view"]))).toEqual([]);
    expect(getAvailableCredentialTools(new Set(["instance:create"])).map(t => t.toolName)).toEqual(["slide_add_database", "slide_batch_add_databases"]);
    expect(getAvailableCredentialTools(new Set(["servers:manage"])).map(t => t.toolName)).toEqual(["slide_add_server", "slide_update_server", "slide_bootstrap_server_readonly_user", "slide_batch_bootstrap_servers_readonly_user"]);
    expect(getAvailableCredentialTools(new Set(["*"])).map(t => t.toolName)).toEqual(["slide_add_database", "slide_batch_add_databases", "slide_update_db_config", "slide_add_server", "slide_update_server", "slide_bootstrap_server_readonly_user", "slide_batch_bootstrap_servers_readonly_user"]);

    expect(detectCredentialRefSuggestion({ name: "slide_add_database", outputText: JSON.stringify({ success: false, errorCode: "PLAINTEXT_CREDENTIAL_DENIED" }) })).toEqual({ toolName: "slide_add_database", reason: "plaintext" });
    expect(detectCredentialRefSuggestion({ name: "slide_update_db_config", outputText: JSON.stringify({ success: false, errorCode: "INVALID_CREDENTIAL_REF" }) })).toEqual({ toolName: "slide_update_db_config", reason: "invalid_ref" });
    expect(detectCredentialRefSuggestion({ name: "slide_add_server", outputText: JSON.stringify({ success: false, errorCode: "INVALID_ARGUMENTS", error: "提供 username 时必须同时提供 credential_ref，或留空以无凭据模式登记服务器" }) })).toEqual({ toolName: "slide_add_server", reason: "missing_credential" });
    expect(detectCredentialRefSuggestion({ name: "slide_add_database", outputText: JSON.stringify({ success: false, errorCode: "INVALID_ARGUMENTS", error: "通过 credential_ref 写入密码时必须提供非空 username" }) })).toBeNull();
    expect(detectCredentialRefSuggestion({ name: "slide_delete_database", outputText: JSON.stringify({ success: false, errorCode: "PLAINTEXT_CREDENTIAL_DENIED" }) })).toBeNull();
    expect(detectCredentialRefSuggestion({ name: "slide_add_database", outputText: JSON.stringify({ success: true, data: { id: 1 } }) })).toBeNull();
  });

  it("tracks consumed, rejected, expired, and unknown outcomes across combined and split messages", () => {
    const argsByCallId = new Map<string, unknown>([
      ["split-call-ok", { instance_id: 1, approvalId: "201" }],
      ["split-call-unknown", { server_id: 3, approvalId: "202" }],
    ]);
    const settled = collectSettledApprovalsFromCards([
      { kind: "call", name: "slide_delete_database", args: { instance_id: 1, approvalId: "101" }, outputText: JSON.stringify({ success: true, data: { deleted: true } }) },
      { kind: "call", name: "slide_update_server", args: { server_id: 2, approvalId: "102" }, outputText: JSON.stringify({ success: false, errorCode: "APPROVAL_REJECTED", data: { approvalId: "102" } }) },
      { kind: "result", name: "slide_add_server", outputText: JSON.stringify({ success: false, errorCode: "APPROVAL_EXPIRED", data: { approvalId: "103" } }) },
      { kind: "result", toolCallId: "split-call-ok", name: "slide_delete_database", outputText: JSON.stringify({ success: true }) },
      { kind: "result", toolCallId: "split-call-unknown", name: "slide_delete_server", outcome: "unknown", outputText: "timeout" },
    ], argsByCallId);
    expect([...settled.entries()]).toEqual([["101", "consumed"], ["102", "rejected"], ["103", "expired"], ["201", "consumed"], ["202", "unknown"]]);
  });
});

describe("review, reconcile, and issueAgentCredentialRef", () => {
  it("submits review, distinguishes 409/4xx/5xx/network, and reconciles via pending endpoint", async () => {
    const fetchSpy = vi.spyOn(apiModule, "authFetch");
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, approvalId: "55", status: "approved" }));
    expect((await reviewInlineToolApproval("55", "approve", "已核对目标实例")).status).toBe("approved");
    expect(fetchSpy).toHaveBeenCalledWith("/api/agent/approvals/55/review", expect.objectContaining({ method: "POST", body: JSON.stringify({ action: "approve", note: "已核对目标实例" }) }));

    for (const [body, status, expected] of [
      [{ reasonCode: "AGENT_APPROVAL_NOT_PENDING" }, 409, "stale"],
      [{ reasonCode: "FORBIDDEN" }, 403, "error"],
      [{ reasonCode: "AGENT_APPROVAL_REVIEW_FAILED" }, 503, "unknown"],
    ] as const) {
      fetchSpy.mockResolvedValueOnce(jsonResponse(body, status));
      expect((await reviewInlineToolApproval("55", "approve")).status).toBe(expected);
    }
    fetchSpy.mockRejectedValueOnce(new Error("network timeout"));
    expect((await reviewInlineToolApproval("55", "approve")).status).toBe("unknown");

    for (const [body, status, expected] of [
      [{ approvals: [{ id: "77", status: "pending" }] }, 200, "idle"],
      [{ approvals: [{ id: "88", status: "pending" }] }, 200, "stale"],
      [{}, 403, "unknown"],
    ] as const) {
      fetchSpy.mockResolvedValueOnce(jsonResponse(body, status));
      expect((await reconcileUnknownApproval("77")).status).toBe(expected);
    }
  });

  it("validates secret bounds, issues credential_ref, builds messages, and never leaks secret", async () => {
    const fetchSpy = vi.spyOn(apiModule, "authFetch");
    expect(validateCredentialSecret("")).toBeTruthy();
    expect(validateCredentialSecret("x".repeat(MAX_CREDENTIAL_SECRET_LENGTH + 1))).toBeTruthy();
    expect(validateCredentialSecret("x".repeat(MAX_CREDENTIAL_SECRET_LENGTH))).toBeNull();
    expect((await issueAgentCredentialRef({ toolName: "slide_add_database", secret: "" })).ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();

    const credVal = syntheticVal("never-leak-98765");
    fetchSpy.mockResolvedValueOnce(jsonResponse({ credentialRef: "ref-abc-123", toolName: "slide_add_server", expiresAt: "2099-01-01T12:00:00.000Z" }, 201));
    expect(await issueAgentCredentialRef({ toolName: "slide_add_server", secret: credVal, expiresInMs: 900_000 }))
      .toEqual({ ok: true, credentialRef: "ref-abc-123", toolName: "slide_add_server", expiresAt: "2099-01-01T12:00:00.000Z" });

    const draft = buildCredentialRefDraftMessage({ toolName: "slide_add_server", credentialRef: "ref-abc-123", expiresAt: "2099-01-01T12:00:00.000Z" });
    expect(draft).toContain('credential_ref="ref-abc-123"'); expect(draft).toContain("slide_add_server"); expect(draft).not.toContain(credVal);

    const prompt = buildApprovalContinuePrompt("slide_delete_database", "42");
    expect(prompt).toContain('approvalId="42"'); expect(prompt).toContain("slide_delete_database");

    fetchSpy.mockResolvedValueOnce(jsonResponse({ reasonCode: "CREDENTIAL_REFERENCE_CREATE_FAILED" }, 503));
    const fail = await issueAgentCredentialRef({ toolName: "slide_add_server", secret: credVal });
    expect(fail.ok).toBe(false);
    if ('error' in fail) expect(fail.error).not.toContain(credVal);
  });
});
