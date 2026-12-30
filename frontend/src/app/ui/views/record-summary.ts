import { metricDisplayName } from '../components/metric-display.js';

export function investigationSubject(title: string, entry?: { sourceEventIds?: number[]; metric?: { id: string } }) {
  const events = [...new Set(entry?.sourceEventIds ?? [])].filter(id => Number.isSafeInteger(id) && id > 0);
  return events.length === 1 && entry?.metric?.id ? `事件 #${events[0]} · ${metricDisplayName(entry.metric.id)}` : title;
}

/** Keep long evidence and qualification in the original record. The preview
 * reproduces its leading words without inferring a result or recovery state. */
export function recordExcerpt(value: string, limit = 120): string {
  const text = value.trim().replace(/\s+/g, ' ');
  const characters = Array.from(text);
  if (characters.length <= limit) return text;
  const head = characters.slice(0, limit).join('');
  const boundary = /[。！？](?!$)/.exec(head.slice(48));
  return (boundary ? head.slice(0, 49 + boundary.index) : head) + '…';
}

export function isSummaryTruncated(value: string, limit = 520): boolean {
  return Array.from(value.trim().replace(/\s+/g, ' ')).length > limit;
}

export interface SummaryPoint {
  lead?: string;
  text: string;
}

const FALLBACK_SUFFIX_RE = /\n?已保留\s*\d+\s*项检查记录；根因与业务恢复尚未验证。?\s*$/;
const NUMBERED_PREFIX_RE = /^(?:[1-9]\d?[.)、]|[(（][1-9]\d?[)）]|[①②③④⑤⑥⑦⑧⑨⑩]|[-•*])\s*/;

function splitLead(raw: string): SummaryPoint {
  const cleaned = raw.replace(NUMBERED_PREFIX_RE, '').trim();
  const match = /^([^：:，。！？；]{2,12})[：:]\s*(.+)$/.exec(cleaned);
  return match ? { lead: match[1].trim(), text: match[2].trim() } : { text: cleaned };
}

/** Formats an investigation summary into scannable numbered points without altering facts. */
export function parseSummaryPoints(raw: string): SummaryPoint[] {
  const stripped = raw.trim().replace(FALLBACK_SUFFIX_RE, '').trim();
  if (!stripped) return [];
  const lines = stripped.split(/\r?\n+/).map(l => l.trim()).filter(Boolean);
  if (lines.length >= 2) return lines.slice(0, 6).map(splitLead).filter(p => p.text.length > 0);
  const inlineNumbered = stripped.split(/(?:^|\s+)(?=[1-9]\d?[.)、]\s*|\([1-9]\)\s*|[①②③④⑤]\s*)/).map(s => s.trim()).filter(Boolean);
  if (inlineNumbered.length >= 2 && NUMBERED_PREFIX_RE.test(inlineNumbered[0])) {
    return inlineNumbered.slice(0, 6).map(splitLead).filter(p => p.text.length > 0);
  }
  if (Array.from(stripped).length >= 90) {
    const sentences = stripped.split(/(?<=[。！？；])\s*/).map(s => s.trim()).filter(Boolean);
    if (sentences.length >= 2) {
      const grouped: string[] = [];
      for (const s of sentences) {
        if (grouped.length > 0 && Array.from(grouped[grouped.length - 1]).length < 28 && grouped.length >= 3) {
          grouped[grouped.length - 1] += s;
        } else if (grouped.length >= 4) {
          grouped[grouped.length - 1] += s;
        } else {
          grouped.push(s);
        }
      }
      if (grouped.length >= 2) return grouped.map(splitLead);
    }
  }
  return [splitLead(stripped)];
}
