import { describe, it, expect } from 'vitest';
import '../sql-console.js';
import { EditorState } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import { MySQL } from '@codemirror/lang-sql';
import fs from 'node:fs';
import path from 'node:path';

const source = fs.readFileSync(path.resolve(__dirname, '../sql-console.ts'), 'utf-8');

describe('GAP-08 / D-04: OracleDialect PL/SQL dialect definition', () => {
  it('defines OracleDialect with expected builtins, types, and caseInsensitiveIdentifiers', () => {
    for (const token of [
      'const OracleDialect = SQLDialect.define({', 'V$SESSION', 'DBA_TABLESPACES', 'NVL', 'DECODE',
      'VARCHAR2', 'PLS_INTEGER', 'caseInsensitiveIdentifiers: true',
    ]) expect(source).toContain(token);
  });

  it('switches to OracleDialect with uppercase keywords for oracle instances', async () => {
    const Page = customElements.get('sql-console-page')!;
    const page = new Page() as any;
    page.instances = [{ id: 1, db_type: 'oracle' }]; page.selectedId = 1;
    const support = page._sqlLanguage();
    const state = EditorState.create({ extensions: [support] });
    const labels: string[] = [];
    for (const src of state.languageDataAt<any>('autocomplete', 0)) {
      const res = await src(new CompletionContext(state, 0, true));
      labels.push(...(res?.options || []).map((o: any) => o.label));
    }
    expect(support.language).not.toBe(MySQL.language);
    expect(labels).toContain('V$SESSION'); expect(labels).not.toContain('V$SESSIONS');
    expect(labels).toContain('PLS_INTEGER'); expect(labels).toContain('SELECT'); expect(labels).not.toContain('select');
  });
});
