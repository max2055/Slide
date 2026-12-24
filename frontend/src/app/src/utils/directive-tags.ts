import { normalizeOptionalString } from "../shared/string-coerce.js";
import { findMarkdownCodeRegions } from "../markdown/code-regions.js";
import { prepareAssistantMarkdown } from "../shared/text/reasoning-tags.js";

export type InlineDirectiveParseResult = {
  text: string;
  replyToId?: string;
  replyToExplicitId?: string;
  replyToCurrent: boolean;
  hasAudioTag: boolean;
  hasReplyTag: boolean;
};

type InlineDirectiveParseOptions = {
  currentMessageId?: string;
  stripReplyTags?: boolean;
  onStripReplyTag?: (start: number, end: number, replacement: string) => void;
};

const REPLY_TAG_RE = /\[\[\s*(?:reply_to_current|reply_to\s*:\s*([^\]\n]+))\s*\]\]/gi;
// Only tidy whitespace touching a removed directive.
const REPLY_TAG_REMOVAL_RE =
  /^[ \t]*\[\[\s*(?:reply_to_current|reply_to\s*:\s*[^\]\n]+)\s*\]\][ \t]*(?:\r?\n|$)|[ \t]*\[\[\s*(?:reply_to_current|reply_to\s*:\s*[^\]\n]+)\s*\]\][ \t]*/gim;

function replacementPreservesWordBoundary(source: string, offset: number, length: number): string {
  const before = source[offset - 1];
  const after = source[offset + length];
  return before && after && !/\s/u.test(before) && !/\s/u.test(after) ? " " : "";
}

export function parseInlineDirectives(
  text?: string,
  options: InlineDirectiveParseOptions = {},
): InlineDirectiveParseResult {
  const { currentMessageId, stripReplyTags = true, onStripReplyTag } = options;
  if (!text || !text.includes("[[")) {
    return { text: text ?? "", replyToCurrent: false, hasAudioTag: false, hasReplyTag: false };
  }

  const deletions: Array<{ start: number; length: number }> = [];
  const markdown = prepareAssistantMarkdown(text, (start, end) => {
    deletions.push({ start, length: end - start });
  });
  const codeRegions = findMarkdownCodeRegions(markdown);
  const sourceOffset = (offset: number) => {
    for (let index = deletions.length - 1; index >= 0; index--) {
      const { start, length } = deletions[index];
      if (offset >= start) offset += length;
    }
    return offset;
  };

  const directiveStarts = new Set<number>();
  let sawCurrent = false;
  let lastExplicitId: string | undefined;
  for (const match of markdown.matchAll(REPLY_TAG_RE)) {
    const end = match.index + match[0].length;
    if (codeRegions.some((region) => match.index < region.end && end > region.start)) continue;
    const start = sourceOffset(match.index);
    if (sourceOffset(end - 1) - start + 1 !== match[0].length) continue;
    directiveStarts.add(start);
    if (match[1] === undefined) {
      sawCurrent = true;
    } else {
      const id = match[1].trim();
      if (id) lastExplicitId = id;
    }
  }

  const hasReplyTag = directiveStarts.size > 0;
  const cleaned =
    stripReplyTags && hasReplyTag
      ? text.replace(REPLY_TAG_REMOVAL_RE, (match, offset: number) => {
          if (!directiveStarts.has(offset + match.indexOf("[["))) return match;
          const replacement = replacementPreservesWordBoundary(text, offset, match.length);
          onStripReplyTag?.(offset, offset + match.length, replacement);
          return replacement;
        })
      : text;

  return {
    text: cleaned,
    replyToId: lastExplicitId ?? (sawCurrent ? normalizeOptionalString(currentMessageId) : undefined),
    replyToExplicitId: lastExplicitId,
    replyToCurrent: sawCurrent,
    hasAudioTag: false,
    hasReplyTag,
  };
}
