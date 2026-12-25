import PDFDocument from 'pdfkit';
import ejs from 'ejs';
import { fileURLToPath } from 'node:url';
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5';
import type { Report, ReportFormat } from './report-database-service';

const reportFont = fileURLToPath(new URL('../assets/fonts/NotoSansCJKsc-Regular.otf', import.meta.url));
const MIME_TYPES: Record<string, string> = { pdf: 'application/pdf', html: 'text/html', json: 'application/json', md: 'text/markdown', csv: 'text/csv' };
const EXTENSIONS: Record<string, string> = { pdf: 'pdf', html: 'html', json: 'json', md: 'md', csv: 'csv' };

function markdownText(text: string): string {
  const literal = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/([\\`*_{}\[\]()#+\-.!|])/g, '\\$1');
  return String(text).split(/(https?:\/\/[^\s<>"'`]+)/gi).map((part, i) => {
    if (i % 2 === 0) return literal(part);
    let url = part.replace(/[.,!?]+$/, '');
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
      let extra = url.split(close).length - url.split(open).length, end = url.length;
      while (extra > 0 && url[end - 1] === close) { end--; extra--; }
      url = url.slice(0, end);
    }
    return `[${literal(url)}](<${url.replace(/&/g, '&amp;').replace(/\\/g, '\\\\')}>)${literal(part.slice(url.length))}`;
  }).join('');
}

function reportMarkdownContent(content: string): string {
  const parts: string[] = [];
  const visit = (node: DefaultTreeAdapterMap['node']) => {
    if (node.nodeName === '#text') { parts.push((node as DefaultTreeAdapterMap['textNode']).value); return; }
    if ('tagName' in node && ['script', 'style', 'template', 'head'].includes(node.tagName)) return;
    if ('childNodes' in node) node.childNodes.forEach(visit);
    if ('tagName' in node && /^(br|div|p|tr|li|h[1-6]|blockquote|pre|th|td)$/.test(node.tagName)) parts.push('\n');
  };
  visit(parseFragment(content));
  return markdownText(parts.join('').replace(/\n{3,}/g, '\n\n').trim());
}

class ReportExporter {
  async exportToPDF(report: Report): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const doc = new PDFDocument({ size: 'A4', margins: { top: 50, bottom: 50, left: 50, right: 50 } });
      doc.on('data', c => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.fontSize(24).font(reportFont).text(report.name, { align: 'center' }).moveDown(0.5);
      doc.fontSize(10).font(reportFont).text(`类型：${report.type} | 格式：${report.format}`, { align: 'center' }).text(`生成时间：${report.created_at}`, { align: 'center' }).moveDown(1);
      doc.moveTo(50, doc.y).lineTo(550, doc.y).stroke().moveDown(0.5);
      doc.fontSize(12).font(reportFont).text(report.content || '无内容', { align: 'left', width: 500 });
      doc.end();
    });
  }

  async exportToMarkdown(report: Report): Promise<string> {
    const lines = [
      `# ${markdownText(report.name).replace(/[\r\n]/g, c => (c === '\r' ? '&#13;' : '&#10;'))}`, '',
      `**类型**: ${markdownText(report.type)}`, `**格式**: ${markdownText(report.format)}`, `**生成时间**: ${markdownText(report.created_at)}`, '', '---', '',
    ];
    if (report.data) lines.push('## 数据摘要', '', '```json', JSON.stringify(report.data, null, 2), '```', '');
    if (report.content) lines.push('## 详细内容', '', reportMarkdownContent(report.content));
    return lines.join('\n');
  }

  async exportToHTML(report: Report): Promise<string> {
    if (report.content) return report.content;
    const esc = ejs.escapeXML;
    return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>${esc(report.name)}</title><style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:20px}h1{color:#333}.meta{color:#666;font-size:14px}table{width:100%;border-collapse:collapse}th,td{padding:10px;text-align:left;border-bottom:1px solid #ddd}</style></head><body><h1>${esc(report.name)}</h1><p class="meta">类型：${esc(report.type)} | 生成时间：${esc(report.created_at)}</p><pre>${esc(JSON.stringify(report.data, null, 2))}</pre></body></html>`;
  }

  async exportToJSON(report: Report): Promise<string> {
    const { id, name, type, format, instance_id, data, content, status, created_at } = report;
    return JSON.stringify({ id, name, type, format, instance_id, data, content, status, created_at }, null, 2);
  }

  async exportToCSV(report: Report): Promise<string> {
    const cell = (v: unknown) => {
      let t = String(v ?? '');
      if (/^\s*[=+\-@\t\r]/.test(t)) t = `'${t}`;
      return `"${t.replace(/"/g, '""')}"`;
    };
    return `id,name,type,status,created_at,data\r\n${[report.id, report.name, report.type, report.status, report.created_at, JSON.stringify(report.data ?? null)].map(cell).join(',')}\r\n`;
  }

  async export(report: Report, format: ReportFormat | 'md'): Promise<string | Buffer> {
    switch (format) {
      case 'pdf': return this.exportToPDF(report);
      case 'html': return this.exportToHTML(report);
      case 'json': return this.exportToJSON(report);
      case 'md': return this.exportToMarkdown(report);
      case 'csv': return this.exportToCSV(report);
      default: throw new Error(`不支持的导出格式：${format}`);
    }
  }

  getFormatMimeType(format: string): string { return MIME_TYPES[format] || 'text/plain'; }
  getExtension(format: string): string { return EXTENSIONS[format] || 'txt'; }
}

export const reportExporter = new ReportExporter();
