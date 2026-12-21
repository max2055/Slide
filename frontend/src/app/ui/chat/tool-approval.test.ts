import { afterEach, describe, expect, it, vi } from "vitest";
import * as apiModule from "../../../api/index.js";
import {
  buildApprovalContinuePrompt,
  buildCredentialRefDraftMessage,
  canApproveAgentTools,
  collectSettledApprovalsFromCards,
  detectCredentialRefSuggestion,
  getAvailableCredentialTools,
  isApprovalExpired,
  isSensitiveApprovalFieldKey,
  issueAgentCredentialRef,
  MAX_CREDENTIAL_SECRET_LENGTH,
  parseToolApprovalResult,
  reconcileUnknownApproval,
  redactToolApprovalArgs,
  redactToolValueForDisplay,
  reviewInlineToolApproval,
  validateCredentialSecret,
} from "./tool-approval.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

const syntheticVal = (tag: string) => ["val", tag].join("-");

describe("parseToolApprovalResult & expiration", () => {
  it("parses APPROVAL_REQUIRED and APPROVAL_PENDING payloads with metadata", () => {
    const required = parseToolApprovalResult(
      JSON.stringify({
        success: false,
        errorCode: "APPROVAL_REQUIRED",
        error: "Tool access requires approval",
        data: {
          approvalId: "42",
          expiresAt: "2099-01-01T00:00:00.000Z",
          riskLevel: "high",
          approvalScope: "once",
        },
      }),
    );
    expect(required).toEqual({
      approvalId: "42",
      errorCode: "APPROVAL_REQUIRED",
      expiresAt: "2099-01-01T00:00:00.000Z",
      riskLevel: "high",
      approvalScope: "once",
      status: undefined,
      error: "Tool access requires approval",
    });

    const pending = parseToolApprovalResult(
      JSON.stringify({
        success: false,
        errorCode: "APPROVAL_PENDING",
        data: { approvalId: 99, status: "pending" },
      }),
    );
    expect(pending?.approvalId).toBe("99");
    expect(pending?.errorCode).toBe("APPROVAL_PENDING");
    expect(pending?.status).toBe("pending");
  });

  it("rejects malformed, path-injection, or non-approval payloads", () => {
    for (const badId of ["", "   ", "../42", "42/review", "42?a=1", "42#hash", "a".repeat(129), -1]) {
      expect(
        parseToolApprovalResult(
          JSON.stringify({ success: false, errorCode: "APPROVAL_REQUIRED", data: { approvalId: badId } }),
        ),
      ).toBeNull();
    }
    expect(parseToolApprovalResult("APPROVAL_REQUIRED plain text")).toBeNull();
    expect(
      parseToolApprovalResult(
        JSON.stringify({ success: false, errorCode: "APPROVAL_CONSUMED", data: { approvalId: "42" } }),
      ),
    ).toBeNull();
    expect(parseToolApprovalResult(`{"errorCode":"APPROVAL_REQUIRED","pad":"${"x".repeat(70_000)}"}`)).toBeNull();
  });

  it("evaluates approval expiration accurately", () => {
    expect(isApprovalExpired("2020-01-01T00:00:00.000Z", Date.parse("2026-01-01T00:00:00.000Z"))).toBe(true);
    expect(isApprovalExpired("2099-01-01T00:00:00.000Z", Date.parse("2026-01-01T00:00:00.000Z"))).toBe(false);
    expect(isApprovalExpired(undefined)).toBe(false);
    expect(isApprovalExpired("not-a-date")).toBe(false);
  });
});

describe("redactToolApprovalArgs & redactToolValueForDisplay adversarial security boundary", () => {
  it("redacts camelCase, snake_case, kebab-case, single/double/malformed percent-encoded, and concatenated keys", () => {
    const adversarialKeys = [
      "password",
      "dbPassword",
      "db_passwd",
      "dbpwd",
      "rootpwd",
      "mysqlpwd",
      "x-api-key",
      "x_subscription_key",
      "authSecret",
      "privPassphrase",
      "snmpCommunity",
      "sshKey",
      "private_key",
      "client_key",
      "clientKey",
      "tls_key",
      "ssl_key",
      "hmac_key",
      "shared_key",
      "webhook",
      "connectionString",
      "jdbcUrl",
      "bearer",
      "jwt",
      "pwd",
      "dsn",
      "db%5Fpassword",
      "api%252Dkey",
      "db%255Fpwd",
      "api%2Dkey%ZZ",
      "clientSecret",
      "authorization",
    ];
    for (const key of adversarialKeys) {
      expect(isSensitiveApprovalFieldKey(key), `expected ${key} to be sensitive`).toBe(true);
    }

    const dbSecret = syntheticVal("db-secret");
    const apiKeyVal = syntheticVal("api-key");
    const encodedSecret = syntheticVal("encoded");
    const nestedSecret = syntheticVal("nested");
    const sharedMeta = { env: "prod" };

    const rawArgs: Record<string, unknown> = {
      approvalId: "42",
      name: "prod-mysql-01",
      host: "10.0.0.15",
      port: 3306,
      ssh_port: 22,
      credential_ref: "ref-uuid-1234",
      firstMeta: sharedMeta,
      secondMeta: sharedMeta,
      nested: {
        authSecret: nestedSecret,
        host: "10.0.0.16",
      },
    };
    rawArgs["dbPassword"] = dbSecret;
    rawArgs["x-api-key"] = apiKeyVal;
    rawArgs["db%5Fpassword"] = encodedSecret;

    const summary = redactToolApprovalArgs(rawArgs, 20);

    expect(summary.entries.find((e) => e.key === "approvalId")).toBeUndefined();
    expect(summary.entries.find((e) => e.key === "name")).toEqual({ key: "name", value: "prod-mysql-01", redacted: false });
    expect(summary.entries.find((e) => e.key === "ssh_port")).toEqual({ key: "ssh_port", value: "22", redacted: false });
    expect(summary.entries.find((e) => e.key === "credential_ref")).toEqual({
      key: "credential_ref",
      value: "ref-uuid-1234",
      redacted: false,
    });
    // Non-circular shared sibling references must not be falsely flagged as circular.
    expect(summary.entries.find((e) => e.key === "firstMeta")?.value).toBe("{ env: prod }");
    expect(summary.entries.find((e) => e.key === "secondMeta")?.value).toBe("{ env: prod }");
    expect(summary.entries.find((e) => e.key === "dbPassword")).toEqual({
      key: "dbPassword",
      value: "[已脱敏]",
      redacted: true,
    });
    expect(summary.entries.find((e) => e.key === "x-api-key")).toEqual({
      key: "x-api-key",
      value: "[已脱敏]",
      redacted: true,
    });
    expect(summary.entries.find((e) => e.key === "db%5Fpassword")).toEqual({
      key: "db%5Fpassword",
      value: "[已脱敏]",
      redacted: true,
    });
    const nested = summary.entries.find((e) => e.key === "nested");
    expect(nested?.redacted).toBe(true);
    expect(nested?.value).toContain("authSecret: [已脱敏]");
    expect(nested?.value).not.toContain(nestedSecret);

    // Recursive redaction used by expanded tool cards and sidebar must scrub every secret too.
    const serialized = JSON.stringify(redactToolValueForDisplay(rawArgs));
    expect(serialized).not.toContain(dbSecret);
    expect(serialized).not.toContain(apiKeyVal);
    expect(serialized).not.toContain(encodedSecret);
    expect(serialized).not.toContain(nestedSecret);
    expect(serialized).toContain("prod-mysql-01");
  });

  it("redacts adversarial sensitive values even under benign field names", () => {
    const pemSample = ["-----BEGIN", "OPENSSH", "PRIVATE KEY-----\nFAKEBODY"].join(" ");
    const pgpSample = ["-----BEGIN", "PGP", "PRIVATE KEY", "BLOCK-----\nFAKEBODY"].join(" ");
    const mysqlUrl = ["mysql://", "ops", ":", "dummy123", "@10.0.0.10:3306/app"].join("");
    const redisPassOnlyUrl = ["redis://", ":", "dummy123", "@10.0.0.10:6379/0"].join("");
    const bearerJwt = ["Bearer ", "eyJ", "hbGciOiJIUzI1NiJ9.", "eyJzdWIiOiIxIn0.", "sigvalue0001"].join("");
    const prefixedKv = ["dbPassword", "dummy123"].join("=");
    const querySecret = ["https://example.internal/a?", "clientSecret", "=dummy123"].join("");
    const jsonQuoted = JSON.stringify({ [["pass", "word"].join("")]: "dummy123" });
    const apiKeyPrefix = ["sk", "proj", "1234567890"].join("-");
    const feishuHook = "https://open.feishu.cn/open-apis/bot/v2/hook/abc-123-hook";
    const authHeader = ["Authorization", "CustomToken999"].join(": ");

    const summary = redactToolApprovalArgs(
      {
        a: pemSample,
        b: pgpSample,
        c: mysqlUrl,
        d: redisPassOnlyUrl,
        e: bearerJwt,
        f: prefixedKv,
        g: querySecret,
        h: jsonQuoted,
        i: apiKeyPrefix,
        j: feishuHook,
        k: authHeader,
      },
      20,
    );

    for (const entry of summary.entries) {
      expect(entry.redacted, `expected field ${entry.key} to be redacted`).toBe(true);
      expect(entry.value).toBe("[已脱敏]");
    }
  });
});

describe("permissions & credential_ref tool suggestions", () => {
  it("checks approval:approve and wildcard permissions", () => {
    expect(canApproveAgentTools(null)).toBe(false);
    expect(canApproveAgentTools(new Set(["approval:view", "chat:view"]))).toBe(false);
    expect(canApproveAgentTools(new Set(["approval:approve"]))).toBe(true);
    expect(canApproveAgentTools(new Set(["approval:*"]))).toBe(true);
    expect(canApproveAgentTools(new Set(["admin:*"]))).toBe(true);
    expect(canApproveAgentTools(new Set(["*"]))).toBe(true);
  });

  it("filters credential_ref tools strictly by required permissions", () => {
    expect(getAvailableCredentialTools(null)).toEqual([]);
    expect(getAvailableCredentialTools(new Set(["chat:view"]))).toEqual([]);
    expect(getAvailableCredentialTools(new Set(["instance:create"])).map((t) => t.toolName)).toEqual([
      "slide_add_database",
    ]);
    expect(getAvailableCredentialTools(new Set(["servers:manage"])).map((t) => t.toolName)).toEqual([
      "slide_add_server",
      "slide_update_server",
    ]);
    expect(getAvailableCredentialTools(new Set(["*"])).map((t) => t.toolName)).toEqual([
      "slide_add_database",
      "slide_update_db_config",
      "slide_add_server",
      "slide_update_server",
    ]);
  });

  it("suggests credential dialog accurately for PLAINTEXT_CREDENTIAL_DENIED and INVALID_CREDENTIAL_REF only", () => {
    expect(
      detectCredentialRefSuggestion({
        name: "slide_add_database",
        outputText: JSON.stringify({ success: false, errorCode: "PLAINTEXT_CREDENTIAL_DENIED" }),
      }),
    ).toEqual({ toolName: "slide_add_database", reason: "plaintext" });

    expect(
      detectCredentialRefSuggestion({
        name: "slide_update_db_config",
        outputText: JSON.stringify({ success: false, errorCode: "INVALID_CREDENTIAL_REF" }),
      }),
    ).toEqual({ toolName: "slide_update_db_config", reason: "invalid_ref" });

    // Missing username error mentioning credential_ref must NOT trigger plaintext-denied shortcut.
    expect(
      detectCredentialRefSuggestion({
        name: "slide_add_database",
        outputText: JSON.stringify({
          success: false,
          errorCode: "INVALID_ARGUMENTS",
          error: "通过 credential_ref 写入密码时必须提供非空 username",
        }),
      }),
    ).toBeNull();

    expect(
      detectCredentialRefSuggestion({
        name: "slide_delete_database",
        outputText: JSON.stringify({ success: false, errorCode: "PLAINTEXT_CREDENTIAL_DENIED" }),
      }),
    ).toBeNull();

    expect(
      detectCredentialRefSuggestion({
        name: "slide_add_database",
        outputText: JSON.stringify({ success: true, data: { id: 1 } }),
      }),
    ).toBeNull();
  });
});

describe("collectSettledApprovalsFromCards", () => {
  it("tracks consumed, rejected, expired, and unknown outcomes across combined and split messages", () => {
    const toolArgsByCallId = new Map<string, unknown>([
      ["split-call-ok", { instance_id: 1, approvalId: "201" }],
      ["split-call-unknown", { server_id: 3, approvalId: "202" }],
    ]);

    const settled = collectSettledApprovalsFromCards(
      [
        {
          kind: "call",
          name: "slide_delete_database",
          args: { instance_id: 1, approvalId: "101" },
          outputText: JSON.stringify({ success: true, data: { deleted: true } }),
        },
        {
          kind: "call",
          name: "slide_update_server",
          args: { server_id: 2, approvalId: "102" },
          outputText: JSON.stringify({ success: false, errorCode: "APPROVAL_REJECTED", data: { approvalId: "102" } }),
        },
        {
          kind: "result",
          name: "slide_add_server",
          outputText: JSON.stringify({ success: false, errorCode: "APPROVAL_EXPIRED", data: { approvalId: "103" } }),
        },
        // Persisted split tool_result messages without inline args:
        {
          kind: "result",
          toolCallId: "split-call-ok",
          name: "slide_delete_database",
          outputText: JSON.stringify({ success: true }),
        },
        {
          kind: "result",
          toolCallId: "split-call-unknown",
          name: "slide_delete_server",
          outcome: "unknown",
          outputText: "timeout",
        },
      ],
      toolArgsByCallId,
    );

    expect(settled.get("101")).toBe("consumed");
    expect(settled.get("102")).toBe("rejected");
    expect(settled.get("103")).toBe("expired");
    expect(settled.get("201")).toBe("consumed");
    expect(settled.get("202")).toBe("unknown");
  });
});

describe("reviewInlineToolApproval & reconcileUnknownApproval", () => {
  it("submits approve/reject without widening scope and distinguishes 409, 4xx, and 5xx/network unknown", async () => {
    const fetchSpy = vi.spyOn(apiModule, "authFetch");

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, approvalId: "55", status: "approved" }), { status: 200 }),
    );
    const approved = await reviewInlineToolApproval("55", "approve", "已核对目标实例");
    expect(approved.status).toBe("approved");
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/agent/approvals/55/review",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ action: "approve", note: "已核对目标实例" }),
      }),
    );

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ reasonCode: "AGENT_APPROVAL_NOT_PENDING" }), { status: 409 }),
    );
    expect((await reviewInlineToolApproval("55", "approve")).status).toBe("stale");

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ reasonCode: "FORBIDDEN" }), { status: 403 }),
    );
    expect((await reviewInlineToolApproval("55", "approve")).status).toBe("error");

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ reasonCode: "AGENT_APPROVAL_REVIEW_FAILED" }), { status: 503 }),
    );
    expect((await reviewInlineToolApproval("55", "approve")).status).toBe("unknown");

    fetchSpy.mockRejectedValueOnce(new Error("network timeout"));
    expect((await reviewInlineToolApproval("55", "approve")).status).toBe("unknown");
  });

  it("reconciles unknown approval via read-only pending endpoint", async () => {
    const fetchSpy = vi.spyOn(apiModule, "authFetch");

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ approvals: [{ id: "77", status: "pending" }] }), { status: 200 }),
    );
    expect((await reconcileUnknownApproval("77")).status).toBe("idle");

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ approvals: [{ id: "88", status: "pending" }] }), { status: 200 }),
    );
    expect((await reconcileUnknownApproval("77")).status).toBe("stale");

    fetchSpy.mockResolvedValueOnce(new Response("{}", { status: 403 }));
    expect((await reconcileUnknownApproval("77")).status).toBe("unknown");
  });
});

describe("issueAgentCredentialRef & message builders", () => {
  it("validates secret bounds client-side before sending any network request", async () => {
    const fetchSpy = vi.spyOn(apiModule, "authFetch");
    expect(validateCredentialSecret("")).toBeTruthy();
    expect(validateCredentialSecret("x".repeat(MAX_CREDENTIAL_SECRET_LENGTH + 1))).toBeTruthy();
    expect(validateCredentialSecret("x".repeat(MAX_CREDENTIAL_SECRET_LENGTH))).toBeNull();

    const emptyRes = await issueAgentCredentialRef({ toolName: "slide_add_database", secret: "" });
    expect(emptyRes.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("issues credential_ref and never leaks plaintext secret on success or failure", async () => {
    const secret = syntheticVal("never-leak-98765");
    const fetchSpy = vi.spyOn(apiModule, "authFetch");

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          credentialRef: "ref-abc-123",
          toolName: "slide_add_server",
          expiresAt: "2099-01-01T12:00:00.000Z",
        }),
        { status: 201 },
      ),
    );
    const ok = await issueAgentCredentialRef({
      toolName: "slide_add_server",
      secret,
      expiresInMs: 900_000,
    });
    expect(ok).toEqual({
      ok: true,
      credentialRef: "ref-abc-123",
      toolName: "slide_add_server",
      expiresAt: "2099-01-01T12:00:00.000Z",
    });

    const draft = buildCredentialRefDraftMessage({
      toolName: "slide_add_server",
      credentialRef: "ref-abc-123",
      expiresAt: "2099-01-01T12:00:00.000Z",
    });
    expect(draft).toContain('credential_ref="ref-abc-123"');
    expect(draft).toContain("slide_add_server");
    expect(draft).not.toContain(secret);

    const continuePrompt = buildApprovalContinuePrompt("slide_delete_database", "42");
    expect(continuePrompt).toContain('approvalId="42"');
    expect(continuePrompt).toContain("slide_delete_database");

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ reasonCode: "CREDENTIAL_REFERENCE_CREATE_FAILED" }), { status: 503 }),
    );
    const fail = await issueAgentCredentialRef({ toolName: "slide_add_server", secret });
    expect(fail.ok).toBe(false);
    if (fail.ok === false) {
      expect(fail.error).not.toContain(secret);
    }
  });
});
