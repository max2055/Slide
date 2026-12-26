import { describe, it, expect } from 'vitest';
import '../sql-console.js';
import { EditorState } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import { MySQL } from '@codemirror/lang-sql';
import fs from 'node:fs';
import path from 'node:path';

async function keywordLabels(dbType: string) {
  const Page = customElements.get('sql-console-page')!;
  const page = new Page() as any;
  page.instances = [{ id: 1, db_type: dbType }];
  page.selectedId = 1;
  const support = page._sqlLanguage();
  const state = EditorState.create({ extensions: [support] });
  const labels: string[] = [];
  for (const src of state.languageDataAt<any>('autocomplete', 0)) {
    const res = await src(new CompletionContext(state, 0, true));
    labels.push(...(res?.options || []).map((o: any) => o.label));
  }
  return { labels, language: support.language };
}

const source = fs.readFileSync(path.resolve(__dirname, '../sql-console.ts'), 'utf-8');

describe('DamengDialect definition & switching', () => {
  it('defines DamengDialect with expected SQLDialect options, builtins, types, and keywords', () => {
    expect(source).toMatch(/import\s*\{[^}]*\bSQLDialect\b[^}]*\}\s+from ["']@codemirror\/lang-sql["']/);
    for (const token of [
      'const DamengDialect = SQLDialect.define({', 'caseInsensitiveIdentifiers: true', 'plsqlQuotingMechanism: true',
      "identifierQuotes: '\"'", 'V$SESSIONS', 'V$LOCK', 'DBA_DATA_FILES', 'ALL_TAB_COLUMNS',
    ]) expect(source).toContain(token);
    expect(source).toMatch(/types:[\s\S]*?VARCHAR2/);
    expect(source).toMatch(/keywords:[\s\S]*?TABLESPACE/);
  });

  it('switches between DamengDialect (uppercase keywords) and MySQL (lowercase keywords)', async () => {
    const dm = await keywordLabels('dameng');
    expect(dm.language).not.toBe(MySQL.language);
    expect(dm.labels).toContain('DM_SQL_CREATE_HUGE_TABLE');
    expect(dm.labels).not.toContain('PLS_INTEGER');
    expect(dm.labels).toContain('SELECT');
    expect(dm.labels).not.toContain('select');

    const my = await keywordLabels('mysql');
    expect(my.language).toBe(MySQL.language);
    expect(my.labels).toContain('select');
    expect(my.labels).not.toContain('SELECT');
  });
});
