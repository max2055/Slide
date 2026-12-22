import { render } from "lit";
import { describe, expect, it } from "vitest";
import { renderMessageGroup, renderStreamingGroup } from "./grouped-render.ts";
import { normalizeMessage } from "./message-normalizer.ts";


describe("assistant streaming presentation", () => {
  it("keeps thinking and answer in one stable assistant response", async () => {
    const host = document.createElement("div");
    render(
      renderStreamingGroup(
        "最终答案",
        Date.now(),
        undefined,
        { name: "Assistant", avatar: null },
        undefined,
        "先检查数据，再给出结论。",
        false,
      ),
      host,
    );
    await Promise.resolve();

    expect(host.querySelector(".chat-group.assistant")).toBeTruthy();
    expect(host.querySelector(".chat-bubble .chat-thinking-disclosure")).toBeTruthy();
    expect(host.querySelectorAll(".chat-bubble")).toHaveLength(1);
    expect(host.querySelector(".chat-text")?.textContent).toContain("最终答案");
    expect(host.textContent).toContain("先检查数据，再给出结论。");
    // dsh alignment: streaming thinking defaults to collapsed single-line live ticker
    const details = host.querySelector(".chat-thinking-disclosure") as HTMLDetailsElement | null;
    expect(details?.open).toBe(false);
    expect(details?.querySelector("summary")?.textContent).toContain("正在整理结论");
    expect(details?.querySelector("summary")?.textContent).toContain("先检查数据，再给出结论。");
  });

  it("renders the same response container before answer text starts", async () => {
    const host = document.createElement("div");
    render(
      renderStreamingGroup(
        "",
        Date.now(),
        undefined,
        { name: "Assistant", avatar: null },
        undefined,
        "正在分析请求。",
        false,
      ),
      host,
    );
    await Promise.resolve();

    expect(host.querySelector(".chat-group.assistant")).toBeTruthy();
    expect(host.querySelector(".chat-bubble .chat-thinking-disclosure")).toBeTruthy();
    expect(host.querySelectorAll(".chat-bubble")).toHaveLength(1);
    expect(host.querySelector(".chat-reading-indicator")).toBeNull();
  });

  it("uses the same thinking disclosure for completed history messages", async () => {
    const host = document.createElement("div");
    render(
      renderMessageGroup(
        {
          kind: "group",
          key: "assistant-1",
          role: "assistant",
          timestamp: Date.now(),
          isStreaming: false,
          messages: [{
            key: "message-1",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "已完成分析。" },
                { type: "text", text: "最终结果。" },
              ],
            },
          }],
        },
        { showReasoning: true },
      ),
      host,
    );
    await Promise.resolve();

    expect(host.querySelector(".chat-thinking-disclosure")).toBeTruthy();
    expect(host.querySelector(".chat-thinking")).toBeNull();
    expect(host.querySelector(".chat-text")?.textContent).toContain("最终结果");
  });
});

describe("assistant reply directives in rendered Markdown", () => {
  const example = "[[reply_to:example]]";

  function renderAssistant(content: unknown) {
    const message = { role: "assistant", content };
    const host = document.createElement("div");
    render(renderMessageGroup({
      kind: "group",
      key: "assistant",
      role: "assistant",
      timestamp: 1,
      isStreaming: false,
      messages: [{ key: "message", message }],
    }, { showReasoning: false }), host);
    return { normalized: normalizeMessage(message), text: host.querySelector(".chat-text") };
  }

  it("extracts a padded first-line directive and preserves rendered indented code", () => {
    const body = `正文\n\n    ${example}\t  \n\n结尾`;
    const { normalized, text } = renderAssistant(`    [[reply_to:wanted]]\n${body}`);
    expect(normalized.replyTarget).toEqual({ kind: "id", id: "wanted" });
    expect(normalized.content).toEqual([{ type: "text", text: body }]);
    expect(text?.querySelector("pre code")?.textContent).toBe(`${example}\t  \n`);
    expect(text?.textContent).not.toContain("[[reply_to:wanted]]");
  });

  it("recognizes one code span across legacy text items without moving attachments", () => {
    const parts = [
      { type: "text", text: "说明 `上行" },
      { type: "attachment", attachment: { kind: "document", url: "https://example.com/report.pdf", label: "报告" } },
      { type: "text", text: `  ${example}\` 尾` },
    ];
    const legacy = renderAssistant(parts);
    const single = renderAssistant(`${parts[0].text}\n${parts[2].text}`);
    expect(legacy.text?.querySelector("code")?.textContent).toBe(`上行   ${example}`);
    expect(legacy.text?.querySelector("code")?.textContent).toBe(single.text?.querySelector("code")?.textContent);
    expect(legacy.normalized.replyTarget).toBeUndefined();
    expect(legacy.normalized.content).toEqual(parts);
  });

  it("protects quoted fences inside final wrappers and maps later directives to source", () => {
    const source = `<final>\n> ~~~text\n>   ${example}\t  \n> ~~~\n</final>`;
    const onlyCode = renderAssistant(source);
    expect(onlyCode.normalized.replyTarget).toBeUndefined();
    expect(onlyCode.normalized.content).toEqual([{ type: "text", text: source }]);
    expect(onlyCode.text?.querySelector("blockquote pre code")?.textContent).toBe(`  ${example}\t  \n`);

    const mixed = renderAssistant(`${source}\n\n<think>[[reply_to:hidden]]</think>\n[[reply_to:wanted]]\n正文`);
    expect(mixed.normalized.replyTarget).toEqual({ kind: "id", id: "wanted" });
    expect(mixed.text?.querySelector("blockquote pre code")?.textContent).toBe(`  ${example}\t  \n`);
    expect(mixed.text?.textContent).not.toContain("[[reply_to:wanted]]");
    expect(mixed.text?.textContent).not.toContain("[[reply_to:hidden]]");
    expect(mixed.text?.textContent).toContain("正文");
  });

  it("renders dsh-style bottom action row for assistant without top-right expand chrome", () => {
    const host = document.createElement("div");
    render(
      renderMessageGroup(
        {
          kind: "group",
          key: "assistant-footer",
          role: "assistant",
          timestamp: new Date(2026, 11, 10, 9, 21).getTime(),
          isStreaming: false,
          messages: [
            {
              key: "m-footer",
              message: {
                role: "assistant",
                content: "升级建议正文",
                usage: { prompt_tokens: 280_000, completion_tokens: 11_000 },
              },
            },
          ],
        },
        { showReasoning: false, onOpenSidebar: () => {} },
      ),
      host,
    );
    expect(host.querySelector(".chat-expand-btn")).toBeNull();
    expect(host.querySelector(".chat-bubble-actions")).toBeNull();
    const footer = host.querySelector(".chat-group-footer--assistant");
    expect(footer).toBeTruthy();
    expect(footer?.querySelector(".chat-copy-btn")).toBeTruthy();
    expect(footer?.querySelector(".dsh-turn-usage")?.textContent).toContain("用量 291K tok");
    expect(footer?.querySelector(".chat-group-timestamp")?.textContent?.trim()).toBe("09:21");
    expect(footer?.querySelector(".chat-sender-name")).toBeNull();
  });

  it("places verified resource link chips between assistant prose and footer and hides them while streaming", () => {
    const settledHost = document.createElement("div");
    render(
      renderMessageGroup(
        {
          kind: "group",
          key: "assistant-links",
          role: "assistant",
          timestamp: new Date(2026, 11, 10, 9, 25).getTime(),
          isStreaming: false,
          messages: [{ key: "m-link", message: { role: "assistant", content: "mysql3306 (id=1) 连接数正常" } }],
        },
        {
          showReasoning: false,
          backLinks: [{ kind: "instance", id: 1, name: "mysql3306" }],
        },
      ),
      settledHost,
    );
    const messagesEl = settledHost.querySelector(".chat-group-messages");
    const linkRow = settledHost.querySelector(".chat-link-row");
    const footer = settledHost.querySelector(".chat-group-footer--assistant");
    expect(linkRow).toBeTruthy();
    expect(footer).toBeTruthy();
    expect(linkRow?.nextElementSibling).toBe(footer);
    expect(messagesEl?.contains(linkRow!)).toBe(true);

    const streamingHost = document.createElement("div");
    render(
      renderMessageGroup(
        {
          kind: "group",
          key: "assistant-links-streaming",
          role: "assistant",
          timestamp: new Date(2026, 11, 10, 9, 25).getTime(),
          isStreaming: true,
          messages: [{ key: "m-link-s", message: { role: "assistant", content: "mysql3306" } }],
        },
        {
          showReasoning: false,
          backLinks: [{ kind: "instance", id: 1, name: "mysql3306" }],
        },
      ),
      streamingHost,
    );
    expect(streamingHost.querySelector(".chat-link-row")).toBeNull();
  });

  it("keeps tool disclosure state, labels, chevron attribute, and empty-body hints aligned (#1258)", () => {
    const host = document.createElement("div");
    const expanded = new Set<string>();
    const renderView = () => {
      render(
        renderMessageGroup(
          {
            kind: "group",
            key: "tool-empty-group",
            role: "tool",
            timestamp: Date.now(),
            isStreaming: false,
            messages: [
              {
                key: "empty-call",
                message: {
                  role: "tool",
                  toolCallId: "tc-empty-call",
                  content: [{ type: "toolcall", id: "tc-empty-call", name: "list_active_alerts", arguments: "" }],
                },
              },
              {
                key: "empty-result",
                message: {
                  role: "tool",
                  name: "query_metrics",
                  toolCallId: "tc-empty-result",
                  content: "",
                },
              },
            ],
          },
          {
            showReasoning: false,
            showToolCalls: true,
            isToolMessageExpanded: (id) => expanded.has(id),
            onToggleToolMessageExpanded: (id) => {
              if (expanded.has(id)) expanded.delete(id);
              else expanded.add(id);
              renderView();
            },
            isToolExpanded: (id) => expanded.has(id),
            onToggleToolExpanded: (id) => {
              if (expanded.has(id)) expanded.delete(id);
              else expanded.add(id);
              renderView();
            },
          },
        ),
        host,
      );
    };

    renderView();
    const collapses = [...host.querySelectorAll<HTMLElement>(".chat-tool-msg-collapse")];
    expect(collapses).toHaveLength(2);

    const [callCollapse, resultCollapse] = collapses;
    const callBtn = callCollapse.querySelector<HTMLButtonElement>(":scope > .chat-tool-msg-summary")!;
    const resultBtn = resultCollapse.querySelector<HTMLButtonElement>(":scope > .chat-tool-msg-summary")!;

    expect(callBtn.textContent).toContain("list_active_alerts");
    expect(callBtn.textContent).toContain("调用参数");
    expect(resultBtn.textContent).toContain("query_metrics");
    expect(resultBtn.textContent).toContain("返回结果");
    expect(callBtn.getAttribute("aria-expanded")).toBe("false");
    expect(callBtn.querySelector(".dsh-row-leading__chevron")?.getAttribute("data-expanded")).toBe("false");

    callBtn.click();
    expect(callBtn.getAttribute("aria-expanded")).toBe("true");
    expect(callCollapse.classList.contains("is-open")).toBe(true);
    expect(callBtn.querySelector(".dsh-row-leading__chevron")?.getAttribute("data-expanded")).toBe("true");
    expect(callCollapse.querySelector(".chat-tool-msg-body .chat-tool-card__block-empty")?.textContent?.trim()).toBe("无调用参数");
    expect(resultBtn.getAttribute("aria-expanded")).toBe("false");

    resultBtn.click();
    expect(resultBtn.getAttribute("aria-expanded")).toBe("true");
    expect(resultCollapse.classList.contains("is-open")).toBe(true);
    expect(resultBtn.querySelector(".dsh-row-leading__chevron")?.getAttribute("data-expanded")).toBe("true");
    expect(resultCollapse.querySelector(".chat-tool-msg-body .chat-tool-card__block-empty")?.textContent?.trim()).toBe("无返回正文");

    callBtn.click();
    expect(callBtn.getAttribute("aria-expanded")).toBe("false");
    expect(callCollapse.classList.contains("is-open")).toBe(false);
    expect(callBtn.querySelector(".dsh-row-leading__chevron")?.getAttribute("data-expanded")).toBe("false");
    expect(callCollapse.querySelector(".chat-tool-msg-body")).toBeNull();
  });
});
