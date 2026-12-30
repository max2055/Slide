import type { AnyAgentTool, ToolResult } from '../types.js';
import { toolCatalog } from '../catalog.js';
import { skillRegistry } from '../../skills/loader.js';
import { filterRuntimeSkills } from '../../skills/runtime-policy.js';
import { DEFAULT_AGENT_ID } from '../../security/agent-security-policy-service.js';

export const loadSkillTool: AnyAgentTool = {
  name: 'slide_load_skill',
  description: '按名称按需加载 Slide 已验证技能的完整操作规范（SOP），如 topsql-analysis、alert-rca、check_health、fault-diagnosis。遇到专项排查任务时先调用本工具获取详细步骤。',
  parameters: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: '要加载的技能名称（参见系统提示词 Available Skills 目录）',
      },
    },
    required: ['name'],
  },
  readOnly: true,
  pollingSafe: true,
  requiresApproval: false,
  dangerLevel: 0,
  group: 'db_ops',
  handler: async (args): Promise<ToolResult> => {
    const requested = typeof args.name === 'string' ? args.name.trim() : '';
    const allowed = filterRuntimeSkills(DEFAULT_AGENT_ID, skillRegistry.getAll());
    const availableSkills = allowed.map((entry) => ({
      name: entry.skill.name,
      description: entry.skill.description,
    }));
    if (!requested) {
      return {
        success: false,
        status: 'error',
        errorCode: 'INVALID_ARGUMENTS',
        error: '请提供要加载的技能名称（name）',
        data: { availableSkills },
      };
    }
    const lower = requested.toLowerCase();
    const match = allowed.find((entry) => entry.skill.name.toLowerCase() === lower);
    if (!match) {
      return {
        success: false,
        status: 'error',
        errorCode: 'SKILL_NOT_FOUND',
        error: `未找到可用技能「${requested}」（可能不存在、未通过信任校验或已被策略禁用）`,
        data: { availableSkills },
      };
    }
    return {
      success: true,
      status: 'success',
      data: {
        name: match.skill.name,
        description: match.skill.description,
        content: match.skill.source ?? '',
      },
      summary: `已加载技能 ${match.skill.name} 的完整操作规范`,
    };
  },
};

toolCatalog.register(loadSkillTool);
