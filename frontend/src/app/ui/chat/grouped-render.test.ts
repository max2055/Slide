import { render } from "lit";
import { describe, expect, it } from "vitest";
import { renderMessageGroup } from "./grouped-render.ts";
import { normalizeMessage } from "./message-normalizer.ts";
import { renderTpl } from "../../../testing/test-harness.ts";

const group = (key: string, role: string, messages: Array<{ key: string; message: unknown }>, extra: Record<string, unknown> = {}) => ({
  kind: "group" as const, key, role, timestamp: Date.now(), isStreaming: false, messages, ...extra,
});

describe("assistant streaming presentation", () => {
  it("keeps thinking and answer in one stable container across streaming, pre-answer, and completed history", async () => {
    const h1 = renderTpl(renderMessageGroup(
      group("assistant-streaming", "assistant", [{
        key: "part:stream-1",
        message: { role: "assistant", thinkingStreaming: true, content: [{ type: "thinking", thinking: "先检查数据，再给出结论。" }, { type: "text", text: "最终答案" }] },
      }], { isStreaming: true }),
      { showReasoning: true },
    ));
    await Promise.resolve();
    expect(h1.querySelector(".chat-group.assistant")).toBeTruthy();
    expect(h1.querySelector(".chat-bubble .chat-thinking-disclosure")).toBeTruthy();
    expect(h1.querySelectorAll(".chat-bubble")).toHaveLength(1);
    expect(h1.querySelector(".chat-text")?.textContent).toContain("最终答案");
    expect(h1.textContent).toContain("先检查数据，再给出结论。");
    const details = h1.querySelector<HTMLDetailsElement>(".chat-thinking-disclosure");
    expect(details?.open).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toMatch(/正在整理结论.*先检查数据，再给出结论。/s);

    const h2 = renderTpl(renderMessageGroup(
      group("assistant-thinking-only", "assistant", [{
        key: "part:stream-2",
        message: { role: "assistant", thinkingStreaming: true, content: [{ type: "thinking", thinking: "正在分析请求。" }] },
      }], { isStreaming: true }),
      { showReasoning: true },
    ));
    await Promise.resolve();
    expect(h2.querySelector(".chat-group.assistant")).toBeTruthy();
    expect(h2.querySelector(".chat-bubble .chat-thinking-disclosure")).toBeTruthy();
    expect(h2.querySelectorAll(".chat-bubble")).toHaveLength(1);
    expect(h2.querySelector(".chat-reading-indicator")).toBeNull();

    const h3 = renderTpl(renderMessageGroup(
      group("assistant-1", "assistant", [{ key: "message-1", message: { role: "assistant", content: [{ type: "thinking", thinking: "已完成分析。" }, { type: "text", text: "最终结果。" }] } }]),
      { showReasoning: true },
    ));
    await Promise.resolve();
    expect(h3.querySelector(".chat-thinking-disclosure")).toBeTruthy();
    expect(h3.querySelector(".chat-thinking")).toBeNull();
    expect(h3.querySelector(".chat-text")?.textContent).toContain("最终结果");
  });
});

describe("assistant reply directives, footer, resource links, and tool disclosure", () => {
  const example = "[[reply_to:example]]";
  const renderAssistant = (content: unknown) => {
    const message = { role: "assistant", content };
    const host = renderTpl(renderMessageGroup(group("assistant", "assistant", [{ key: "message", message }], { timestamp: 1 }), { showReasoning: false }));
    return { normalized: normalizeMessage(message), text: host.querySelector(".chat-text") };
  };

  it("extracts padded directives, preserves indented/cross-part code spans, and protects quoted fences inside final wrappers", () => {
    const body = `正文\n\n    ${example}\t  \n\n结尾`;
    const r1 = renderAssistant(`    [[reply_to:wanted]]\n${body}`);
    expect(r1.normalized.replyTarget).toEqual({ kind: "id", id: "wanted" });
    expect(r1.normalized.content).toEqual([{ type: "text", text: body }]);
    expect(r1.text?.querySelector("pre code")?.textContent).toBe(`${example}\t  \n`);
    expect(r1.text?.textContent).not.toContain("[[reply_to:wanted]]");

    const parts = [
      { type: "text", text: "说明 `上行" },
      { type: "attachment", attachment: { kind: "document", url: "https://example.com/report.pdf", label: "报告" } },
      { type: "text", text: `  ${example}\` 尾` },
    ];
    const legacy = renderAssistant(parts), single = renderAssistant(`${parts[0].text}\n${parts[2].text}`);
    expect(legacy.text?.querySelector("code")?.textContent).toBe(`上行   ${example}`);
    expect(legacy.text?.querySelector("code")?.textContent).toBe(single.text?.querySelector("code")?.textContent);
    expect([legacy.normalized.replyTarget, legacy.normalized.content]).toEqual([undefined, parts]);

    const source = `<final>\n> ~~~text\n>   ${example}\t  \n> ~~~\n</final>`;
    const onlyCode = renderAssistant(source);
    expect([onlyCode.normalized.replyTarget, onlyCode.normalized.content]).toEqual([undefined, [{ type: "text", text: source }]]);
    expect(onlyCode.text?.querySelector("blockquote pre code")?.textContent).toBe(`  ${example}\t  \n`);

    const mixed = renderAssistant(`${source}\n\n<think>[[reply_to:hidden]]</think>\n[[reply_to:wanted]]\n正文`);
    expect(mixed.normalized.replyTarget).toEqual({ kind: "id", id: "wanted" });
    expect(mixed.text?.querySelector("blockquote pre code")?.textContent).toBe(`  ${example}\t  \n`);
    expect(mixed.text?.textContent).not.toContain("[[reply_to:wanted]]");
    expect(mixed.text?.textContent).not.toContain("[[reply_to:hidden]]");
    expect(mixed.text?.textContent).toContain("正文");
  });

  it("renders bottom action row without expand chrome and places verified resource links only when settled", () => {
    const ts = new Date(2026, 11, 10, 9, 21, 5).getTime();
    const h1 = renderTpl(renderMessageGroup(
      group("assistant-footer", "assistant", [{ key: "m-footer", message: { role: "assistant", content: "升级建议正文", usage: { prompt_tokens: 280_000, completion_tokens: 11_000 } } }], { timestamp: ts }),
      { showReasoning: false, onOpenSidebar: () => {} },
    ));
    expect([h1.querySelector(".chat-expand-btn"), h1.querySelector(".chat-bubble-actions")]).toEqual([null, null]);
    const footer = h1.querySelector(".chat-group-footer--assistant");
    expect(footer?.querySelector(".chat-copy-btn")).toBeTruthy();
    expect(footer?.querySelector(".dsh-turn-usage")?.textContent).toContain("用量 291K tok");
    expect(footer?.querySelector(".chat-group-timestamp")?.textContent?.trim()).toBe("2026-12-10 09:21:05");
    expect(footer?.querySelector(".chat-sender-name")).toBeNull();

    const opts = { showReasoning: false, backLinks: [{ kind: "instance" as const, id: 1, name: "mysql3306" }] };
    const settled = renderTpl(renderMessageGroup(group("assistant-links", "assistant", [{ key: "m-link", message: { role: "assistant", content: "mysql3306 (id=1) 连接数正常" } }], { timestamp: ts }), opts));
    const linkRow = settled.querySelector(".chat-link-row"), settledFooter = settled.querySelector(".chat-group-footer--assistant");
    expect(linkRow?.nextElementSibling).toBe(settledFooter);
    expect(settled.querySelector(".chat-group-messages")?.contains(linkRow!)).toBe(true);

    const streaming = renderTpl(renderMessageGroup(group("assistant-links-streaming", "assistant", [{ key: "m-link-s", message: { role: "assistant", content: "mysql3306" } }], { timestamp: ts, isStreaming: true }), opts));
    expect(streaming.querySelector(".chat-link-row")).toBeNull();
  });

  it("keeps tool disclosure state, labels, chevron attribute, and empty-body hints aligned (#1258)", () => {
    const host = document.createElement("div");
    const expanded = new Set<string>();
    const toggle = (id: string) => { expanded.has(id) ? expanded.delete(id) : expanded.add(id); renderView(); };
    const renderView = () => render(renderMessageGroup(
      group("tool-empty-group", "tool", [
        { key: "empty-call", message: { role: "tool", toolCallId: "tc-empty-call", content: [{ type: "toolcall", id: "tc-empty-call", name: "list_active_alerts", arguments: "" }] } },
        { key: "empty-result", message: { role: "tool", name: "query_metrics", toolCallId: "tc-empty-result", content: "" } },
      ]),
      { showReasoning: false, showToolCalls: true, isToolMessageExpanded: id => expanded.has(id), onToggleToolMessageExpanded: toggle, isToolExpanded: id => expanded.has(id), onToggleToolExpanded: toggle },
    ), host);

    renderView();
    const [callCollapse, resultCollapse] = [...host.querySelectorAll<HTMLElement>(".chat-tool-msg-collapse")];
    const callBtn = callCollapse.querySelector<HTMLButtonElement>(":scope > .chat-tool-msg-summary")!;
    const resultBtn = resultCollapse.querySelector<HTMLButtonElement>(":scope > .chat-tool-msg-summary")!;
    const chevron = (btn: Element) => btn.querySelector(".dsh-row-leading__chevron")?.getAttribute("data-expanded");

    expect(callBtn.textContent).toMatch(/list_active_alerts.*调用参数/s);
    expect(resultBtn.textContent).toMatch(/query_metrics.*返回结果/s);
    expect([callBtn.getAttribute("aria-expanded"), chevron(callBtn)]).toEqual(["false", "false"]);

    callBtn.click();
    expect([callBtn.getAttribute("aria-expanded"), callCollapse.classList.contains("is-open"), chevron(callBtn), resultBtn.getAttribute("aria-expanded")]).toEqual(["true", true, "true", "false"]);
    expect(callCollapse.querySelector(".chat-tool-msg-body .chat-tool-card__block-empty")?.textContent?.trim()).toBe("无调用参数");

    resultBtn.click();
    expect([resultBtn.getAttribute("aria-expanded"), resultCollapse.classList.contains("is-open"), chevron(resultBtn)]).toEqual(["true", true, "true"]);
    expect(resultCollapse.querySelector(".chat-tool-msg-body .chat-tool-card__block-empty")?.textContent?.trim()).toBe("无返回正文");

    callBtn.click();
    expect([callBtn.getAttribute("aria-expanded"), callCollapse.classList.contains("is-open"), chevron(callBtn), callCollapse.querySelector(".chat-tool-msg-body")]).toEqual(["false", false, "false", null]);
  });
});
