import { render } from "lit";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderChatComposerSelectors } from "./app-render.helpers.ts";
import type { AppViewState } from "./app-view-state.ts";
import { createChatModelOverride } from "./chat-model-ref.ts";
import { resolveChatModelSelectState } from "./chat-model-select-state.ts";
import { loadSessions } from "./controllers/sessions.ts";
import { renderTpl } from "../../testing/test-harness.ts";

vi.mock("./controllers/sessions.ts", () => ({ loadSessions: vi.fn() }));
afterEach(() => { vi.clearAllMocks(); document.body.replaceChildren(); });

describe("configured chat default", () => {
  it.each(["shared", "family/shared"])("preserves the configured provider for %s", model => {
    const state = {
      connected: true, chatModelOverrides: {}, sessionKey: "agent:main:main",
      chatModelCatalog: [
        { id: "other-default", name: "Scene provider catalog default", provider: "scene-team" },
        { id: model, name: "Other Provider Alias", provider: "catalog-company" },
      ],
      sessionsResult: { defaults: { model, modelProvider: "scene-team" }, sessions: [] },
    } as unknown as AppViewState;
    const select = renderTpl(renderChatComposerSelectors(state)).querySelector<HTMLSelectElement>("[data-chat-model-select]")!;
    expect([select.options[0].text, select.value]).toEqual([`默认模型（${model} · scene-team）`, ""]);
    expect([...select.options].map(o => o.value)).toContain(`scene-team/${model}`);
  });

  it("still infers the provider for legacy default and historical session values", () => {
    const state = {
      chatModelOverrides: {}, sessionKey: "agent:main:main",
      chatModelCatalog: [{ id: "legacy", name: "Legacy alias", provider: "listed-provider" }],
      sessionsResult: { defaults: { model: "legacy" }, sessions: [{ key: "agent:main:main", model: "legacy", modelProvider: "old-provider" }] },
    } as unknown as AppViewState;
    expect(resolveChatModelSelectState(state)).toMatchObject({
      currentOverride: "listed-provider/legacy", defaultModel: "listed-provider/legacy", defaultLabel: "默认模型（Legacy alias）",
    });
  });
});

// #641 / OCR-1629: use the real Lit selector/change handler with controlled RPC replies.
describe.each([
  { field: "model", first: "alpha", second: "beta", original: "original", key: "model" },
  { field: "thinking", first: "low", second: "high", original: "off", key: "thinkingLevel" },
] as const)("chat $field switching", ({ field, first, second, original, key }) => {
  function setup() {
    vi.clearAllMocks();
    const pending: { params: Record<string, unknown>; resolve(): void; reject(): void }[] = [];
    const state = {
      connected: true, sessionKey: "agent:main:main", chatLoading: false, chatSending: false, chatStream: null,
      chatThinkingLevel: original, chatModelOverrides: {},
      chatModelCatalog: ["original", "alpha", "beta"].map(id => ({ id, name: id })),
      sessionsResult: { sessions: [{ key: "agent:main:main", model: "original", thinkingLevel: "off" }, { key: "agent:main:other", model: "original", thinkingLevel: "off" }], defaults: {} },
      client: { request: vi.fn((method: string, params: Record<string, unknown>) => { expect(method).toBe("sessions.patch"); return new Promise<void>((resolve, reject) => pending.push({ params, resolve, reject: () => reject(new Error("patch failed")) })); }) },
    } as unknown as AppViewState;
    vi.mocked(loadSessions).mockResolvedValue(undefined);
    const container = document.createElement("div"); document.body.append(container);
    const picker = () => { render(renderChatComposerSelectors(state), container); return container.querySelector<HTMLSelectElement>(`[data-chat-${field}-select]`)!; };
    const choose = (value: string) => {
      const sel = picker();
      expect([sel.disabled, Boolean(sel.getAttribute("aria-label"))]).toEqual([false, true]);
      sel.focus(); if (sel.value !== value) sel.value = value;
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      expect(document.activeElement).toBe(sel);
      picker();
    };
    const succeed = async (i: number) => { pending[i].resolve(); await vi.waitFor(() => expect(loadSessions).toHaveBeenCalled()); };
    const fail = async (i: number) => { pending[i].reject(); await vi.waitFor(() => expect(state.lastError).toContain("patch failed")); };
    return { state, pending, picker, choose, succeed, fail, cleanup: () => container.remove() };
  }

  it("handles rollback, refresh, optimistic ordering, ABA, unchanged no-op, and default resets", async () => {
    // Later success beats earlier failure
    const h1 = setup(); h1.choose(first); h1.choose(second); await h1.succeed(1); await h1.fail(0);
    expect(h1.picker().value).toBe(second);
    if (field === "thinking") expect(h1.state.chatThinkingLevel).toBe(second);
    expect(h1.pending.map(p => p.params)).toEqual([{ key: h1.state.sessionKey, [key]: first }, { key: h1.state.sessionKey, [key]: second }]);
    h1.cleanup();

    // Single failure restores previous choice & unchanged selection sends no request
    const h2 = setup(); h2.choose(original); expect(h2.pending).toHaveLength(0);
    h2.choose(first); h2.choose(first); expect([h2.pending.length, h2.picker().value]).toEqual([1, first]);
    await h2.fail(0); expect(h2.picker().value).toBe(original);
    if (field === "thinking") expect(h2.state.chatThinkingLevel).toBe(original);
    h2.cleanup();

    // Success refreshes sessions
    const h3 = setup();
    vi.mocked(loadSessions).mockImplementation(async () => {
      h3.state.sessionsResult = { ...h3.state.sessionsResult!, sessions: h3.state.sessionsResult!.sessions.map(r => ({ ...r, [key]: first })) };
    });
    h3.choose(first); await h3.succeed(0);
    expect([h3.picker().value, h3.state.lastError]).toEqual([first, null]);
    expect(loadSessions).toHaveBeenCalledWith(h3.state, { activeMinutes: 0, limit: 0, includeGlobal: true, includeUnknown: true });
    h3.cleanup();

    // Pending newer optimistic choice survives older failure + ABA
    const h4 = setup(); h4.choose(first); h4.choose(second); await h4.fail(0); expect(h4.picker().value).toBe(second);
    await h4.succeed(1); expect(h4.picker().value).toBe(second); h4.cleanup();

    const h5 = setup(); h5.choose(first); h5.choose(second); h5.choose(first);
    await h5.succeed(2); await h5.succeed(1); await h5.fail(0); expect(h5.picker().value).toBe(first); h5.cleanup();

    // Default resets (rollback vs later success) & inherited default rollback
    const h6 = setup(); h6.choose(""); expect(h6.pending[0].params[key]).toBeNull(); await h6.fail(0); expect(h6.picker().value).toBe(original); h6.cleanup();
    const h7 = setup(); h7.choose(first); h7.choose(""); await h7.succeed(1); await h7.fail(0); expect(h7.picker().value).toBe(""); h7.cleanup();

    const h8 = setup();
    if (field === "model") h8.state.chatModelOverrides[h8.state.sessionKey] = null;
    else { h8.state.sessionsResult!.sessions[0].thinkingLevel = undefined; h8.state.chatThinkingLevel = null; }
    h8.choose(first); await h8.fail(0); expect(h8.picker().value).toBe("");
    expect(field === "model" ? h8.state.chatModelOverrides[h8.state.sessionKey] : h8.state.chatThinkingLevel).toBeNull();
    h8.cleanup();
  });

  it("isolates request ownership across fields, external overrides, and session switches", async () => {
    const h1 = setup(); h1.choose(first);
    const otherField = field === "model" ? "thinking" : "model", otherVal = field === "model" ? "high" : "beta";
    const other = h1.picker().parentElement!.parentElement!.querySelector<HTMLSelectElement>(`[data-chat-${otherField}-select]`)!;
    other.value = otherVal; other.dispatchEvent(new Event("change", { bubbles: true }));
    await h1.succeed(1); await h1.fail(0);
    expect(h1.picker().value).toBe(original);
    expect(h1.picker().parentElement!.parentElement!.querySelector<HTMLSelectElement>(`[data-chat-${otherField}-select]`)!.value).toBe(otherVal);
    h1.cleanup();

    const h2 = setup(); h2.choose(first);
    if (field === "model") h2.state.chatModelOverrides[h2.state.sessionKey] = createChatModelOverride(second);
    else { h2.state.sessionsResult!.sessions[0].thinkingLevel = second; h2.state.chatThinkingLevel = second; }
    await h2.fail(0); expect(h2.picker().value).toBe(second); h2.cleanup();

    const h3 = setup(); h3.choose(first); h3.state.sessionKey = "agent:main:other"; h3.choose(second);
    await h3.succeed(1); await h3.fail(0); expect(h3.picker().value).toBe(second);
    if (field === "thinking") expect(h3.state.chatThinkingLevel).toBe(second);
    h3.state.sessionKey = "agent:main:main"; expect(h3.picker().value).toBe(original); h3.cleanup();
  });
});

describe("new-chat draft selectors and dynamic per-model reasoning options", () => {
  it("stages thinking level and model locally on a brand-new chat without calling sessions.patch (no 404)", () => {
    const request = vi.fn();
    const state = {
      connected: true, sessionKey: "", chatLoading: false, chatSending: false, chatStream: null,
      chatThinkingLevel: null, chatModelOverrides: {}, lastError: "stale error",
      chatModelCatalog: [
        {
          id: "deepseek-flash", name: "DeepSeek-V4.1-Flash", provider: "deepseek", reasoning: true,
          reasoningConfig: { protocol: "deepseek_thinking", levels: ["none", "low", "high", "max"], defaultLevel: "low" },
        },
        { id: "gpt-4o", name: "GPT-4o", provider: "openai", reasoning: false },
      ],
      sessionsResult: {
        defaults: { model: "deepseek-flash", modelProvider: "deepseek", reasoningProtocol: "deepseek_thinking", thinkingLevels: ["none", "low", "high", "max"], thinkingDefault: "low" },
        sessions: [],
      },
      client: { request },
    } as unknown as AppViewState;

    const container = document.createElement("div"); document.body.append(container);
    const rerender = () => render(renderChatComposerSelectors(state), container);
    rerender();

    const thinkingSel = container.querySelector<HTMLSelectElement>("[data-chat-thinking-select]")!;
    expect(thinkingSel).not.toBeNull();
    expect([...thinkingSel.options].map(o => [o.value, o.text])).toEqual([
      ["", "默认（low）"],
      ["none", "None（关闭）"],
      ["low", "Low"],
      ["high", "High"],
      ["max", "Max"],
    ]);

    thinkingSel.value = "none";
    thinkingSel.dispatchEvent(new Event("change", { bubbles: true }));
    rerender();
    expect(request).not.toHaveBeenCalled();
    expect(state.chatThinkingLevel).toBe("none");
    expect(state.lastError).toBeNull();
    expect(container.querySelector<HTMLSelectElement>("[data-chat-thinking-select]")!.value).toBe("none");

    // Switching to a non-reasoning model on a new chat without thinking override hides the thinking selector
    state.chatThinkingLevel = null;
    const modelSel = container.querySelector<HTMLSelectElement>("[data-chat-model-select]")!;
    modelSel.value = "openai/gpt-4o";
    modelSel.dispatchEvent(new Event("change", { bubbles: true }));
    rerender();
    expect(request).not.toHaveBeenCalled();
    expect(container.querySelector("[data-chat-thinking-select]")).toBeNull();
    container.remove();
  });
});
