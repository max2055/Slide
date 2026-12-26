import { parseFenceSpans } from "../markdown/fences.js";

export const MEDIA_TOKEN_RE = /\bMEDIA:\s*`?([^\n]+)`?/gi;

export type ParsedMediaOutputSegment = { type: "text"; text: string } | { type: "media"; url: string };

export const normalizeMediaSource = (src: string) => (src.startsWith("file://") ? src.replace("file://", "") : src);
const cleanCandidate = (raw: string) => raw.replace(/^[`"'[{(]+/, "").replace(/[`"'\\})\],]+$/, "");
const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HAS_FILE_EXT = /\.\w{1,10}$/;
const TRAVERSAL_SEGMENT_RE = /(?:^|[/\\])\.\.(?:[/\\]|$)/;

const hasTraversalOrHomeDirPrefix = (c: string) =>
  c.startsWith("../") || c === ".." || c.startsWith("~") || TRAVERSAL_SEGMENT_RE.test(c);

const looksLikeLocalFilePath = (c: string) =>
  c.startsWith("/") || c.startsWith("./") || c.startsWith("../") || c.startsWith("~") ||
  WINDOWS_DRIVE_RE.test(c) || c.startsWith("\\\\") || (!SCHEME_RE.test(c) && (c.includes("/") || c.includes("\\")));

function isValidMedia(candidate: string, opts?: { allowSpaces?: boolean; allowBareFilename?: boolean }): boolean {
  if (!candidate || candidate.length > 4096 || (!opts?.allowSpaces && /\s/.test(candidate))) return false;
  if (/^https?:\/\//i.test(candidate)) return true;
  if (hasTraversalOrHomeDirPrefix(candidate)) return false;
  if (looksLikeLocalFilePath(candidate)) return true;
  return Boolean(opts?.allowBareFilename && !SCHEME_RE.test(candidate) && HAS_FILE_EXT.test(candidate));
}

function unwrapQuoted(value: string): string | undefined {
  const trimmed = value.trim();
  const first = trimmed[0];
  return trimmed.length >= 2 && first === trimmed[trimmed.length - 1] && (first === `"` || first === "'" || first === "`")
    ? trimmed.slice(1, -1).trim()
    : undefined;
}

export function splitMediaFromOutput(raw: string): {
  text: string;
  mediaUrls?: string[];
  mediaUrl?: string;
  segments?: ParsedMediaOutputSegment[];
} {
  const trimmedRaw = raw.trimEnd();
  if (!trimmedRaw.trim()) return { text: "" };
  if (!/media:/i.test(trimmedRaw)) return { text: raw };

  const media: string[] = [];
  const segments: ParsedMediaOutputSegment[] = [];
  let foundMediaToken = false;
  const pushTextSegment = (text: string) => {
    if (!text) return;
    const last = segments[segments.length - 1];
    if (last?.type === "text") last.text = `${last.text}\n${text}`;
    else segments.push({ type: "text", text });
  };

  const hasFences = trimmedRaw.includes("```") || trimmedRaw.includes("~~~");
  const fenceSpans = hasFences ? parseFenceSpans(trimmedRaw) : [];
  const keptLines: string[] = [];
  let lineOffset = 0;

  for (const line of trimmedRaw.split("\n")) {
    const inFence = hasFences && fenceSpans.some((s) => lineOffset >= s.start && lineOffset < s.end);
    const matches = !inFence && line.trimStart().startsWith("MEDIA:") ? Array.from(line.matchAll(MEDIA_TOKEN_RE)) : [];
    lineOffset += line.length + 1;
    if (matches.length === 0) {
      keptLines.push(line);
      pushTextSegment(line);
      continue;
    }

    const pieces: string[] = [];
    const lineSegments: ParsedMediaOutputSegment[] = [];
    let cursor = 0;
    for (const match of matches) {
      const start = match.index ?? 0;
      pieces.push(line.slice(cursor, start));
      const payload = match[1];
      const unwrapped = unwrapQuoted(payload);
      const payloadValue = unwrapped ?? payload;
      const parts = unwrapped ? [unwrapped] : payload.split(/\s+/).filter(Boolean);
      const mediaStartIndex = media.length;
      let validCount = 0;
      const invalidParts: string[] = [];
      let hasValidMedia = false;

      for (const part of parts) {
        const candidate = normalizeMediaSource(cleanCandidate(part));
        if (isValidMedia(candidate, unwrapped ? { allowSpaces: true } : undefined)) {
          media.push(candidate);
          hasValidMedia = true;
          foundMediaToken = true;
          validCount += 1;
        } else {
          invalidParts.push(part);
        }
      }

      const trimmedPayload = payloadValue.trim();
      const looksLikeLocalPath = looksLikeLocalFilePath(trimmedPayload) || trimmedPayload.startsWith("file://");
      const tryFallback = (allowBareFilename: boolean, splice: boolean) => {
        const fb = normalizeMediaSource(cleanCandidate(payloadValue));
        if (!isValidMedia(fb, { allowSpaces: true, allowBareFilename })) return;
        if (splice) media.splice(mediaStartIndex, media.length - mediaStartIndex, fb);
        else media.push(fb);
        hasValidMedia = true;
        foundMediaToken = true;
        if (splice) validCount = 1;
        invalidParts.length = 0;
      };
      if (!unwrapped && validCount === 1 && invalidParts.length > 0 && /\s/.test(payloadValue) && looksLikeLocalPath) tryFallback(false, true);
      if (!hasValidMedia && !unwrapped && /\s/.test(payloadValue)) tryFallback(true, true);
      if (!hasValidMedia) tryFallback(true, false);

      if (hasValidMedia) {
        const beforeText = pieces.join("").replace(/[ \t]{2,}/g, " ").trim();
        if (beforeText) lineSegments.push({ type: "text", text: beforeText });
        pieces.length = 0;
        for (const url of media.slice(mediaStartIndex, mediaStartIndex + validCount)) lineSegments.push({ type: "media", url });
        if (invalidParts.length > 0) pieces.push(invalidParts.join(" "));
      } else if (looksLikeLocalPath) {
        foundMediaToken = true;
      } else {
        pieces.push(match[0]);
      }
      cursor = start + match[0].length;
    }

    pieces.push(line.slice(cursor));
    const cleanedLine = pieces.join("").replace(/[ \t]{2,}/g, " ").trim();
    if (cleanedLine) {
      keptLines.push(cleanedLine);
      lineSegments.push({ type: "text", text: cleanedLine });
    }
    for (const seg of lineSegments) {
      if (seg.type === "text") pushTextSegment(seg.text);
      else segments.push(seg);
    }
  }

  const cleanedText = keptLines.join("\n").replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").replace(/\n{2,}/g, "\n").trim();
  if (media.length === 0) {
    const parsedText = foundMediaToken ? cleanedText : raw;
    return { text: parsedText, segments: parsedText ? [{ type: "text", text: parsedText }] : [] };
  }
  return { text: cleanedText, mediaUrls: media, mediaUrl: media[0], segments: segments.length > 0 ? segments : [{ type: "text", text: cleanedText }] };
}
