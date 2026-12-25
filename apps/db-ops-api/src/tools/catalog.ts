import type { AnyAgentTool, ToolGroup, ToolRegistryEntry } from './types.js';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const normalizeToolName = (name: string): string =>
  name.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '').trim();
export const normalizeOptionalToolName = (name: string | undefined | null): string => name ? normalizeToolName(name) : '';
export const normalizeToolList = (names: string[]): string[] => names.map(normalizeToolName).filter(Boolean);

class ToolCatalog {
  private tools = new Map<string, ToolRegistryEntry>();
  private groups = new Map<string, ToolGroup>();

  register(tool: AnyAgentTool): void {
    const key = normalizeToolName(tool.name);
    if (this.tools.has(key)) { console.warn(`[ToolCatalog] 工具已存在，跳过注册：${key}`); return; }
    this.tools.set(key, { tool, registeredAt: new Date(), callCount: 0 });
    if (tool.group) this.addToGroup(tool.group, key);
    console.log(`[ToolCatalog] 工具注册成功：${key}`);
  }
  registerAll(tools: AnyAgentTool[]): void { for (const t of tools) this.register(t); }
  get(name: string): AnyAgentTool | undefined { return this.tools.get(normalizeToolName(name))?.tool; }
  getAll(): AnyAgentTool[] { return Array.from(this.tools.values(), (e) => e.tool); }
  getToolNames(): string[] { return Array.from(this.tools.keys()); }
  has(name: string): boolean { return this.tools.has(normalizeToolName(name)); }

  addToGroup(groupName: string, toolName: string): void {
    const gKey = normalizeToolName(groupName), tKey = normalizeToolName(toolName);
    let group = this.groups.get(gKey);
    if (!group) { group = { name: gKey, description: gKey, tools: [] }; this.groups.set(gKey, group); }
    if (!group.tools.includes(tKey)) group.tools.push(tKey);
  }
  createGroup(group: ToolGroup): void {
    const key = normalizeToolName(group.name), existing = this.groups.get(key);
    this.groups.set(key, { ...group, name: key, tools: [...new Set([...(existing?.tools ?? []), ...normalizeToolList(group.tools)])] });
  }
  getGroup(name: string): ToolGroup | undefined { return this.groups.get(normalizeToolName(name)); }
  getGroups(): ToolGroup[] { return Array.from(this.groups.values()); }

  expandGroup(name: string): string[] {
    const result: string[] = [], visited = new Set<string>();
    const expand = (gName: string) => {
      if (visited.has(gName)) return;
      visited.add(gName);
      for (const t of this.getGroup(gName)?.tools ?? []) {
        if (this.groups.has(t)) expand(t); else result.push(t);
      }
    };
    expand(normalizeToolName(name));
    return result;
  }

  recordToolCall(name: string, executionTimeMs: number): void {
    const entry = this.tools.get(normalizeToolName(name));
    if (!entry) return;
    entry.callCount++;
    entry.lastCalledAt = new Date();
    entry.avgExecutionTime = (entry.avgExecutionTime || 0) + (executionTimeMs - (entry.avgExecutionTime || 0)) / entry.callCount;
  }
  getToolStats(name: string): ToolRegistryEntry | undefined { return this.tools.get(normalizeToolName(name)); }
  clear(): void { this.tools.clear(); this.groups.clear(); }

  exportToOpenAIFormat() {
    return this.getAll().map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.parameters as unknown as Record<string, unknown> },
    }));
  }
  exportToolDescriptions(): string {
    return this.getAll().map((t) => `- **${t.name}**: ${t.description}\n  参数：${JSON.stringify(t.parameters.properties, null, 2)}`).join('\n\n');
  }
}

const isAgentTool = (v: unknown): v is AnyAgentTool => Boolean(v && typeof v === 'object' && 'name' in v && 'handler' in v);

export async function discoverToolsFromModule(modulePath: string): Promise<AnyAgentTool[]> {
  try {
    const mod = await import(modulePath);
    const tools: AnyAgentTool[] = Array.isArray(mod.generatedTools) ? [...mod.generatedTools] : [];
    for (const [k, v] of Object.entries(mod)) {
      if (k.endsWith('Tool') && typeof v === 'object' && v !== null && 'name' in v) tools.push(v as AnyAgentTool);
    }
    return tools;
  } catch (error) { console.error(`[ToolCatalog] 工具发现失败 (${modulePath}):`, error); return []; }
}

export async function discoverToolsFromDirectory(dirPath: string, pattern = '*.ts'): Promise<AnyAgentTool[]> {
  const suffix = pattern.startsWith('*.') ? pattern.slice(1) : pattern, directory = resolve(dirPath);
  const files = (await readdir(directory, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name !== 'index.ts' && e.name !== 'index.js' && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(e.name))
    .map((e) => e.name).filter((n) => suffix === '*' || n.endsWith(suffix)).sort();
  const discovered: AnyAgentTool[] = [], seen = new Set<string>();
  const add = (candidate: unknown) => {
    if (!isAgentTool(candidate)) return;
    const key = normalizeToolName(candidate.name);
    if (key && !seen.has(key)) { seen.add(key); discovered.push(candidate); }
  };
  for (const file of files) {
    const mod = await import(pathToFileURL(join(directory, file)).href);
    const vals = Object.values(mod);
    vals.forEach(add);
    vals.filter(Array.isArray).forEach((arr) => arr.forEach(add));
  }
  return discovered;
}

export const toolCatalog = new ToolCatalog();

export function registerPredefinedToolGroups(): void {
  for (const [name, description] of [
    ['slide_self_mgmt', 'Slide 自管理工具'], ['db_ops', '数据库运维工具'], ['llm_ops', 'LLM 配置管理工具'],
    ['health_check', '健康检查工具'], ['performance', '性能分析工具'], ['diagnosis', '故障诊断工具'], ['admin_only', '仅管理员可用工具'],
  ] as const) {
    toolCatalog.createGroup({ name, description, tools: [] });
  }
  console.log('[ToolCatalog] 已注册预定义工具分组');
}
