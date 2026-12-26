/** Chat message types for UI layer. */
export type ChatItem =
  | { kind: "message"; key: string; message: unknown }
  | { kind: "divider"; key: string; label: string; timestamp: number }
  | { kind: "stream"; key: string; text: string; startedAt: number }
  | { kind: "reading-indicator"; key: string };

export type MessageGroup = {
  kind: "group"; key: string; role: string; senderLabel?: string | null;
  messages: Array<{ message: unknown; key: string }>; timestamp: number; isStreaming: boolean;
};

type ToolPreviewShape = {
  kind?: string; surface?: string; url?: string; title?: string; preferredHeight?: number; viewId?: string; [key: string]: unknown;
};

export type MessageContentItemBase = {
  type: string; text?: string; name?: string; args?: unknown; id?: string; url?: string;
  kind?: string; label?: string; viewId?: string; rawText?: string | null; preview?: ToolPreviewShape;
  attachment?: { mimeType?: string; url: string; kind: string; label: string; [key: string]: unknown };
  [key: string]: unknown;
};

export type MessageContentItem =
  | (MessageContentItemBase & { type: 'thinking'; thinking: string })
  | (MessageContentItemBase & { type: "text" })
  | (MessageContentItemBase & { type: "tool_call" })
  | (MessageContentItemBase & { type: "tool_result" })
  | (MessageContentItemBase & { type: "attachment" })
  | (MessageContentItemBase & { type: "canvas" });

export type NormalizedMessage = {
  kind?: string; role: string; content: MessageContentItem[]; timestamp: number; id?: string;
  senderLabel?: string | null; replyTarget?: { kind: "id"; id: string } | { kind: "current" } | null;
};

export type ToolCard = {
  phase?: import("../../../../../packages/agent-core/src/tool-stream.js").ToolPhase;
  outcome?: import("../../../../../packages/agent-core/src/tool-stream.js").ToolOutcome;
  startedAt?: number; settledAt?: number; progress?: Record<string, unknown>;
  kind: "call" | "result"; name: string; args?: unknown; text?: string; id?: string;
  toolCallId?: string; outputText?: string; inputText?: string; preview?: ToolPreviewShape;
};
