import { describe, it, expect, beforeEach } from 'vitest';
import { toolCatalog, normalizeToolName, registerPredefinedToolGroups } from './catalog.js';
import { isToolAllowed, resolveToolPolicy, applyToolPolicy } from './policy.js';
import type { AnyAgentTool } from './types.js';

const mockTool: AnyAgentTool = {
  name: 'test_tool', description: '测试工具',
  parameters: { type: 'object', properties: { name: { type: 'string', description: '名称' } } },
  handler: async (args) => ({ success: true, data: { executed: true, args }, summary: '测试工具执行成功' }),
};
const adminOnlyTool: AnyAgentTool = {
  name: 'admin_only_tool', description: '仅管理员可用', parameters: { type: 'object', properties: {} },
  ownerOnly: true, handler: async () => ({ success: true, data: { admin: true } }),
};

describe('ToolCatalog', () => {
  beforeEach(() => { toolCatalog.clear(); registerPredefinedToolGroups(); });

  describe('normalizeToolName', () => {
    it('应该规范化工具名称为小写', () => {
      expect(normalizeToolName('Test_Tool')).toBe('test_tool');
      expect(normalizeToolName('TEST-TOOL')).toBe('test_tool');
    });
    it('应该替换特殊字符为下划线', () => {
      expect(normalizeToolName('test tool')).toBe('test_tool');
      expect(normalizeToolName('test@tool#')).toBe('test_tool');
    });
    it('应该去除首尾下划线', () => {
      expect(normalizeToolName('__test_tool__')).toBe('test_tool');
    });
  });

  describe('register', () => {
    it('应该成功注册工具', () => {
      toolCatalog.register(mockTool);
      expect(toolCatalog.has('test_tool')).toBe(true);
    });
    it('应该返回已注册的工具', () => {
      toolCatalog.register(mockTool);
      const tool = toolCatalog.get('test_tool');
      expect(tool).toBeDefined();
      expect(tool?.name).toBe('test_tool');
    });
    it('应该跳过重复的工具', () => {
      toolCatalog.register(mockTool);
      toolCatalog.register(mockTool);
      expect(toolCatalog.getAll().length).toBe(1);
    });
    it('应该处理不同大小写的名称', () => {
      toolCatalog.register(mockTool);
      expect(toolCatalog.get('TEST_TOOL')).toBeDefined();
      expect(toolCatalog.get('test_tool')).toBeDefined();
    });
  });

  describe('registerAll', () => {
    it('应该批量注册工具', () => {
      toolCatalog.registerAll([mockTool, adminOnlyTool]);
      expect(toolCatalog.getAll().length).toBe(2);
    });
  });

  describe('groups', () => {
    it('应该创建工具分组', () => {
      toolCatalog.createGroup({ name: 'test_group', description: '测试分组', tools: ['tool1', 'tool2'] });
      const group = toolCatalog.getGroup('test_group');
      expect(group).toBeDefined();
      expect(group?.tools).toEqual(['tool1', 'tool2']);
    });
    it('应该将工具添加到分组', () => {
      toolCatalog.register(mockTool);
      toolCatalog.addToGroup('test_group', 'test_tool');
      expect(toolCatalog.getGroup('test_group')?.tools).toContain('test_tool');
    });
    it('应该展开分组', () => {
      toolCatalog.createGroup({ name: 'group1', description: '分组 1', tools: ['tool1', 'tool2'] });
      expect(toolCatalog.expandGroup('group1')).toEqual(['tool1', 'tool2']);
    });
  });

  describe('exportToOpenAIFormat', () => {
    it('应该导出 OpenAI 兼容格式', () => {
      toolCatalog.register(mockTool);
      const exported = toolCatalog.exportToOpenAIFormat();
      expect(exported).toHaveLength(1);
      expect(exported[0]).toEqual({ type: 'function', function: { name: 'test_tool', description: '测试工具', parameters: mockTool.parameters } });
    });
  });
});

describe('ToolPolicy', () => {
  describe('isToolAllowed', () => {
    it.each([
      ['应该允许 * 通配符', 'any_tool', { allow: ['*'], deny: [] }, true],
      ['应该允许指定工具', 'test_tool', { allow: ['test_tool'], deny: [] }, true],
      ['应该拒绝不在允许列表的工具', 'other_tool', { allow: ['test_tool'], deny: [] }, false],
      ['应该拒绝拒绝列表的工具', 'test_tool', { allow: ['*'], deny: ['test_tool'] }, false],
    ] as const)('%s', (_label, name, policy, expected) => {
      expect(isToolAllowed(name, { allow: [...policy.allow], deny: [...policy.deny] })).toBe(expected);
    });
  });

  describe('resolveToolPolicy', () => {
    it('应该解析策略', () => {
      const result = resolveToolPolicy({ allow: ['tool1', 'tool2'], deny: ['tool3'] });
      expect(result.allowAll).toBe(false);
      expect(result.allowed.has('tool1')).toBe(true);
      expect(result.denied.has('tool3')).toBe(true);
    });
  });

  describe('applyToolPolicy', () => {
    beforeEach(() => { toolCatalog.clear(); toolCatalog.registerAll([mockTool, adminOnlyTool]); });

    it('应该过滤掉 owner-only 工具对非管理员', () => {
      expect(applyToolPolicy([mockTool, adminOnlyTool], 'developer', false).length).toBeLessThanOrEqual(1);
    });
    it('应该保留所有工具对管理员', () => {
      expect(applyToolPolicy([mockTool, adminOnlyTool], 'admin', true).length).toBe(2);
    });
    it('应该通过 ownerOnly 属性过滤工具', () => {
      const ownerOnlyTool: AnyAgentTool = { name: 'delete_something', description: '删除操作', parameters: { type: 'object', properties: {} }, ownerOnly: true, handler: async () => ({ success: true, data: {} }) };
      expect(applyToolPolicy([mockTool, ownerOnlyTool], 'admin', true).length).toBe(2);
      expect(applyToolPolicy([mockTool, ownerOnlyTool], 'developer', false).some((t) => t.name === 'delete_something')).toBe(false);
    });
  });
});

describe('Tool Execution', () => {
  beforeEach(() => { toolCatalog.clear(); });

  it('应该执行工具并返回结果', async () => {
    toolCatalog.register(mockTool);
    const result = await mockTool.handler({ name: 'test' });
    expect(result.success).toBe(true);
    expect(result.data).toEqual({ executed: true, args: { name: 'test' } });
  });
  it('应该处理执行错误', async () => {
    const errorTool: AnyAgentTool = { ...mockTool, name: 'error_tool', handler: async () => ({ success: false, error: '模拟错误' }) };
    const result = await errorTool.handler({});
    expect(result.success).toBe(false);
    expect(result.error).toBe('模拟错误');
  });
});
