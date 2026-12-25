import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Report } from './report-database-service.js';

const mocks = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), read: vi.fn(), instance: vi.fn(), snapshot: vi.fn() }));
vi.mock('./report-database-service', () => ({ reportDatabaseService: { createReport: mocks.create, updateReportStatus: mocks.update, getReportById: mocks.read } }));
vi.mock('./instance-database-service', () => ({ instanceDatabaseService: { getInstanceById: mocks.instance } }));
vi.mock('./monitoring/hertzbeat/database-snapshots.js', async importOriginal => ({
  ...await importOriginal<typeof import('./monitoring/hertzbeat/database-snapshots.js')>(),
  readDatabaseSnapshot: mocks.snapshot,
  projectDatabaseRanking: (rows: Array<Record<string, any>>) => rows.map(r => ({ id: String(r['statement-id']), sql_text: `指纹 ${r['statement-id']}`, execution_count: r.calls, avg_time_ms: r['avg-time-ms'], total_time_ms: r['total-time-ms'], min_time_ms: null, max_time_ms: null, first_seen: null, last_seen: null })),
}));
vi.mock('./resources/instance-access-lifecycle.js', () => ({ instanceAccessLifecycle: { assertAvailable: async () => {} } }));

import { reportService } from './report-service.js';
import { reportExporter } from './report-exporter.js';
import { reportAttachmentDisposition } from './report-download.js';

const payload = `</title></pre><img src=x onerror="void(0)"><script>void(0)</script>&"'中文`;
const escaped = '&lt;/title&gt;&lt;/pre&gt;&lt;img src=x onerror=&#34;void(0)&#34;&gt;&lt;script&gt;void(0)&lt;/script&gt;&amp;&#34;&#39;中文';
const obsAt = Date.parse('2026-11-16T00:00:00.000Z');
const stored: Report = { id: 91, name: payload, type: 'slow_query', format: 'html', instance_id: 7, content: null, data: { [payload]: payload }, generated_by: 1, status: 'completed', created_at: '2026-11-16' };

describe('HTML report text boundaries (#279 / #362)', () => {
  beforeEach(() => {
    mocks.create.mockResolvedValue({ ...stored, status: 'pending' });
    mocks.instance.mockResolvedValue({ id: 7, name: payload });
    mocks.snapshot.mockResolvedValue({ observedAt: obsAt, rows: [{ 'statement-id': payload, 'avg-time-ms': 2, calls: 3, 'total-time-ms': 6 }] });
    mocks.update.mockImplementation(async (_id, status, content, data) => { mocks.read.mockResolvedValue({ ...stored, status, content, data }); });
  });
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

  it('escapes generation/export/fallback fields, truncates before escaping, keeps numeric precision, and bounds attachment headers', async () => {
    const origExists = fs.existsSync.bind(fs);
    for (const missing of [false, true]) {
      vi.restoreAllMocks(); mocks.update.mockClear();
      if (missing) { vi.spyOn(fs, 'existsSync').mockImplementation(f => String(f).endsWith('/slow-query.ejs') ? false : origExists(f)); vi.spyOn(console, 'warn').mockImplementation(() => {}); }
      const res = await reportService.generateReport('slow_query', 7), html = res.content!;
      expect([res.status, html.includes('<table>'), /<(?:img|script)\b/i.test(html), html.includes('&lt;img src=x onerror='), html.includes('&amp;lt;img'), html.includes('&amp;'), res.data.top_slow_queries[0].sql_text]).toEqual(['completed', true, false, true, false, true, `指纹 ${payload}`]);
      expect(await reportExporter.export(res, 'html')).toBe(html);
      expect(mocks.update).toHaveBeenCalledExactlyOnceWith(91, 'completed', html, expect.any(Object));
    }

    const fbHtml = String(await reportExporter.export({ ...stored, type: payload as Report['type'], created_at: payload }, 'html'));
    for (const s of [`<title>${escaped}</title>`, `<h1>${escaped}</h1>`, `类型：${escaped} | 生成时间：${escaped}`, '&lt;/pre&gt;', '&#34;']) expect(fbHtml).toContain(s);
    expect([/<(?:img|script)\b/i.test(fbHtml), fbHtml.includes('</pre><img'), fbHtml.includes('&amp;lt;')]).toEqual([false, false, false]);

    for (const missing of [false, true]) {
      vi.restoreAllMocks();
      if (missing) { vi.spyOn(fs, 'existsSync').mockReturnValue(false); vi.spyOn(console, 'warn').mockImplementation(() => {}); }
      mocks.snapshot.mockResolvedValueOnce({ observedAt: obsAt, rows: [{ 'statement-id': 'x'.repeat(76) + '<img src=x>', 'avg-time-ms': 0, calls: 0, 'total-time-ms': 0 }, { 'statement-id': '&lt;img&gt; & "中文"', 'avg-time-ms': 0, calls: 0, 'total-time-ms': 0 }] });
      const trunc = await reportService.generateReport('slow_query', 7);
      expect([trunc.content!.includes(`<code>指纹 ${'x'.repeat(76)}&lt;...</code>`), trunc.content!.includes('&amp;lt;img&amp;gt; &amp;'), trunc.data.top_slow_queries[0].sql_text.length]).toEqual([true, true, 90]);

      mocks.snapshot.mockResolvedValueOnce({ observedAt: obsAt, rows: [{ 'statement-id': 'measured zero', 'avg-time-ms': 0, 'total-time-ms': 0, calls: 1 }, { 'statement-id': 'measured decimal', 'avg-time-ms': 12.34, 'total-time-ms': 24.68, calls: 2 }] });
      const prec = await reportService.generateReport('slow_query', 7);
      expect(prec.content).toMatch(/<code>指纹 measured zero<\/code><\/td>\s*<td>0\.00<\/td>/);
      expect(prec.content).toMatch(/<code>指纹 measured decimal<\/code><\/td>\s*<td>12\.34<\/td>/);
      expect(prec.data.recommendations[0]).toContain('平均执行时间 0ms');
    }

    vi.restoreAllMocks(); vi.spyOn(fs, 'existsSync').mockReturnValue(false); vi.spyOn(console, 'warn').mockImplementation(() => {});
    mocks.snapshot.mockResolvedValueOnce({ observedAt: obsAt, rows: [{ 'statement-id': payload, calls: 0, 'avg-time-ms': 0, 'total-time-ms': 0 }] });
    const cnt = await reportService.generateReport('slow_query', 7);
    expect([cnt.content!.includes(`指纹 ${escaped}`), /<(?:img|script)\b/i.test(cnt.content!)]).toEqual([true, false]);

    const cnHtml = await reportExporter.exportToHTML({ ...stored, name: '中文报表', data: { count: 3 } });
    expect([cnHtml.includes('<h1>中文报表</h1>'), cnHtml.includes('<pre>{\n  &#34;count&#34;: 3\n}</pre>'), (await reportExporter.exportToHTML({ ...stored, data: null })).includes('<pre>null</pre>')]).toEqual([true, true, true]);

    const header = reportAttachmentDisposition(`${payload}\r\nX-Injected: yes`, 'html', 91);
    expect([/^attachment; /.test(header), header.includes('filename="report-91.html"'), /[\r\n<>]/.test(header), header.includes("filename*=UTF-8''")]).toEqual([true, true, false, true]);
  });
});
