import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ContextBuilder } from '../context.js';
import { ToolRegistry, suggestSimilarNames } from '../tool-registry.js';
import { makeTool } from './test-helpers.js';

describe('DSH Wave 3: progressive skill disclosure & tool validation typo hints', () => {
  it('inlines only always-on skills in default system prompt and exposes optional skills as a compact catalog', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wave3-skills-'));
    try {
      const writeSkill = (name: string, fm: string, body: string) => {
        const dir = path.join(tmp, '.agents', 'skills', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${fm}\n---\n\n${body}`, 'utf8');
      };
      writeSkill('core-safety', 'name: core-safety\ndescription: Always active policy\nalways: true', 'ALWAYS_BODY_MARKER');
      writeSkill('topsql-analysis', 'name: topsql-analysis\ndescription: Slow SQL tuning SOP', 'OPTIONAL_TOPSQL_LONG_BODY_MARKER');
      writeSkill('alert-rca', 'name: alert-rca\ndescription: Alert root cause SOP', 'OPTIONAL_ALERT_LONG_BODY_MARKER');

      const builder = new ContextBuilder(tmp, { systemPrompt: 'Base Slide system prompt.' });
      const prompt = await builder.buildSystemPrompt();
      expect(prompt).toContain('Base Slide system prompt.');
      expect(prompt).toContain('ALWAYS_BODY_MARKER');
      expect(prompt).toContain('## Available Skills');
      expect(prompt).toContain('slide_load_skill');
      expect(prompt).toContain('topsql-analysis: Slow SQL tuning SOP');
      expect(prompt).toContain('alert-rca: Alert root cause SOP');
      expect(prompt).not.toContain('OPTIONAL_TOPSQL_LONG_BODY_MARKER');
      expect(prompt).not.toContain('OPTIONAL_ALERT_LONG_BODY_MARKER');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('suggests top-3 similar tools instead of dumping all tool names and gives parameter typo hints', () => {
    const reg = new ToolRegistry();
    for (const name of [
      'execute_sql_readonly', 'slide_explain_sql', 'slide_get_schema_objects', 'slide_get_db_snapshots',
      'list_database_instances', 'list_server_instances', 'get_server_metrics', 'query_metrics',
      'slide_load_skill', 'slide_read_tool_output',
    ]) {
      reg.register(makeTool(name, async () => 'ok', {
        parameters: {
          type: 'object',
          properties: {
            instance_id: { type: 'integer' },
            sql: { type: 'string' },
          },
          required: ['instance_id'],
        },
      }));
    }

    // Unknown tool returns top-3 similar names rather than dumping the entire registry
    const missing = reg.prepareCall('execute_sql_read', {});
    expect(missing.error).toContain("Tool 'execute_sql_read' not found.");
    expect(missing.error).toContain('Did you mean:');
    expect(missing.error).toContain('execute_sql_readonly');
    expect(missing.error).not.toContain('list_server_instances');

    // Misspelled required parameter gets direct suggestion (`instanceId` -> `instance_id`)
    const badParam = reg.prepareCall('execute_sql_readonly', { instanceId: 12, sql: 'SELECT 1' });
    expect(badParam.error).toContain('missing required instance_id');
    expect(badParam.error).toContain("unexpected parameter 'instanceId' (did you mean 'instance_id'?)");

    // Permissive extra fields still pass when required parameters are satisfied and additionalProperties is not false
    const permissive = reg.prepareCall('execute_sql_readonly', { instance_id: 12, extra_note: 'ok' });
    expect(permissive.error).toBeNull();

    // Strict schema with additionalProperties: false flags unknown params with typo hint
    reg.register({
      ...makeTool('strict_tool', async () => 'ok'),
      parameters: {
        type: 'object',
        properties: { server_id: { type: 'integer' } },
        required: ['server_id'],
        additionalProperties: false,
      } as any,
    });
    const strictErr = reg.prepareCall('strict_tool', { server_id: 1, serverId: 1 });
    expect(strictErr.error).toContain("unexpected parameter 'serverId' (did you mean 'server_id'?)");

    expect(suggestSimilarNames('slide_load_skil', ['slide_load_skill', 'query_metrics', 'execute_code'])[0]).toBe('slide_load_skill');
  });
});
