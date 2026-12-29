/**
 * Controlled HertzBeat Monitoring Template Read / Preview / Apply / Rollback Agent Tools (Phase 4)
 *
 * Intentionally NEVER exposes template DELETE (`DELETE /api/apps/:app/define/yml`).
 */

import { isSafeHertzBeatAppName } from '../../../monitoring/hertzbeat/client.js';
import { InventoryActionError } from '../../../monitoring/hertzbeat/inventory-service.js';
import { hertzBeatTemplateService, type TemplateYamlEdit } from '../../../monitoring/hertzbeat/template-service.js';
import { redactSensitiveData } from '../../../security/sensitive-data.js';
import { toolCatalog } from '../../catalog.js';
import type { AnyAgentTool, ToolExecutionContext, ToolResult } from '../../types.js';
import { guardCrudActor, invalidArg, isIntInRange, toolError } from './crud-tool-helpers.js';

const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,64}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const SNAPSHOT_ID_RE = /^[a-z0-9][a-z0-9_.-]{4,96}$/i;
const MAX_TOOL_TEMPLATE_EDITS = 20;
const MAX_TOOL_EDIT_CHARS = 32_768;

function parseTemplateEdits(raw: unknown): { edits: TemplateYamlEdit[] } | { error: ToolResult } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_TOOL_TEMPLATE_EDITS) {
    return { error: invalidArg(`edits 必须为 1-${MAX_TOOL_TEMPLATE_EDITS} 项的数组`) };
  }
  const edits: TemplateYamlEdit[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: invalidArg(`edits[${i}] 必须为包含 target 和 replacement 的对象`) };
    }
    const obj = item as Record<string, unknown>;
    const extraKeys = Object.keys(obj).filter((k) => k !== 'target' && k !== 'replacement');
    if (extraKeys.length > 0) {
      return { error: invalidArg(`edits[${i}] 包含未知字段：${extraKeys.slice(0, 5).join(', ')}`) };
    }
    if (!Object.prototype.hasOwnProperty.call(obj, 'target') || typeof obj.target !== 'string' || obj.target.length === 0 || obj.target.length > MAX_TOOL_EDIT_CHARS) {
      return { error: invalidArg(`edits[${i}].target 必须为非空字符串（<= ${MAX_TOOL_EDIT_CHARS} 字符）`) };
    }
    if (!Object.prototype.hasOwnProperty.call(obj, 'replacement') || typeof obj.replacement !== 'string' || obj.replacement.length > MAX_TOOL_EDIT_CHARS) {
      return { error: invalidArg(`edits[${i}].replacement 必须为字符串（<= ${MAX_TOOL_EDIT_CHARS} 字符）`) };
    }
    edits.push({ target: obj.target, replacement: obj.replacement });
  }
  return { edits };
}

const guardTemplateActor = (args: Record<string, unknown>, context: ToolExecutionContext | undefined) =>
  guardCrudActor(args, context, {
    allowCredentialRef: false,
    credentialMessage: '禁止向 HertzBeat 模板工具传递任何凭据或敏感参数',
    credentialNextActions: ['模板中必须使用 ^_^password^_^ 等占位符，严禁写入明文凭据'],
    serviceDeniedMessage: '服务主体禁止直接读取或修改 HertzBeat 监控模板',
    boundaryDeniedMessage: '受限委派会话禁止调用 HertzBeat 监控模板工具',
  });

function mapTemplateError(error: unknown, operationLabel: string): ToolResult {
  if (error instanceof InventoryActionError) {
    const code = typeof error.code === 'string' && SAFE_ERROR_CODE_RE.test(error.code)
      ? error.code
      : 'HERTZBEAT_TEMPLATE_OPERATION_FAILED';
    const safeExtra = error.status < 500 && error.extra && typeof error.extra === 'object' && !Array.isArray(error.extra)
      ? (redactSensitiveData(error.extra) as Record<string, unknown>)
      : {};
    const nextActions: string[] = [];
    if (code === 'TEMPLATE_CONTRACT_VIOLATION') {
      nextActions.push('请先修复违反 Slide 核心指标/凭据占位符契约的错误，再调用 slide_preview_hertzbeat_template_change 验证');
    } else if (code === 'TEMPLATE_HASH_MISMATCH') {
      nextActions.push('传入的 yaml/edits 生成结果与 expected_yaml_hash 不一致（可能存在远端模板漂移），请先重新调用 slide_preview_hertzbeat_template_change 获取最新 proposedHash');
    } else if (code === 'TEMPLATE_CONCURRENT_MODIFICATION') {
      nextActions.push('远端模板已被其他操作更新，请先重新读取最新模板并预览 Diff');
    } else if (code === 'TEMPLATE_EDIT_NOT_FOUND') {
      nextActions.push('edits 中的 target 未在当前远端模板中精确匹配，请先用 slide_get_hertzbeat_template 读取对应片段后重试');
    } else if (code === 'TEMPLATE_EDIT_AMBIGUOUS') {
      nextActions.push('edits 中的 target 在模板中命中多处，请补充更多上下文行使其唯一匹配');
    } else if (code === 'HERTZBEAT_NOT_ENABLED') {
      nextActions.push('请先在监控集成页面启用并配置 HertzBeat');
    }
    return toolError(`${operationLabel}失败：${code}`, code, {
      details: { ...safeExtra, statusCode: error.status },
      next_actions: nextActions,
    });
  }
  return toolError(`${operationLabel}失败：HERTZBEAT_TEMPLATE_UNAVAILABLE`, 'HERTZBEAT_TEMPLATE_UNAVAILABLE', {
    details: { statusCode: 503 },
    next_actions: ['检查 HertzBeat 服务与平台数据库连接后重试'],
  });
}

export const getHertzBeatTemplateTool: AnyAgentTool = {
  name: 'slide_get_hertzbeat_template',
  description: '只读获取 HertzBeat 指定应用的监控模板元数据、指标组列表、最近回滚快照及可选分页 YAML 源码（免审批，零凭据泄露）',
  parameters: {
    type: 'object',
    properties: {
      app: { type: 'string', description: 'HertzBeat 应用模板标识，例如 mysql、postgresql、oracle、dm、linux、centos' },
      include_yaml: { type: 'boolean', description: '是否返回分页 YAML 正文，默认 false（仅返回指标组目录与哈希）', default: false },
      offset_line: { type: 'number', description: 'include_yaml=true 时的起始行号（从 1 开始），默认 1', default: 1 },
      max_lines: { type: 'number', description: 'include_yaml=true 时最多返回行数（1-400），默认 200', default: 200 },
    },
    required: ['app'],
  },
  group: 'db_ops',
  requiresApproval: false,
  dangerLevel: 1,
  requiredPermissions: ['config:view'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardTemplateActor(args, context);
    if ('error' in guarded) return guarded.error;
    const app = typeof args.app === 'string' ? args.app.trim() : '';
    if (!isSafeHertzBeatAppName(app)) return invalidArg('app 必须为合法的 HertzBeat 模板标识');
    if (args.include_yaml !== undefined && typeof args.include_yaml !== 'boolean') return invalidArg('include_yaml 必须为布尔值');
    if (args.offset_line !== undefined && !isIntInRange(args.offset_line, 1, 100_000)) return invalidArg('offset_line 必须为正整数');
    if (args.max_lines !== undefined && !isIntInRange(args.max_lines, 1, 400)) return invalidArg('max_lines 必须为 1-400 之间的整数');

    try {
      const data = await hertzBeatTemplateService.getTemplate(app, {
        includeYaml: args.include_yaml === true,
        offsetLine: args.offset_line as number | undefined,
        maxLines: args.max_lines as number | undefined,
      });
      return {
        success: true,
        status: data.contractValid ? 'success' : 'warning',
        data,
        summary: `已读取 HertzBeat 模板 ${app}（共 ${data.metricGroups.length} 个指标组、${data.totalLines} 行，hash=${data.yamlHash.slice(0, 12)}…，历史快照 ${data.recentSnapshots.length} 份）`,
        details: { app, yamlHash: data.yamlHash, totalLines: data.totalLines, metricGroupCount: data.metricGroups.length },
        next_actions: [],
      };
    } catch (error) {
      return mapTemplateError(error, '读取 HertzBeat 监控模板');
    }
  },
};

export const previewHertzBeatTemplateChangeTool: AnyAgentTool = {
  name: 'slide_preview_hertzbeat_template_change',
  description: '只读预览并校验拟修改的 HertzBeat 监控模板 YAML：支持传入局部精确替换 edits（大模板如 mysql/postgresql/oracle 强烈推荐，仅需读取修改处上下文无需输出整份 YAML）或完整 yaml，执行 YAML 语法、明文凭据拦截、Slide 核心指标/快照契约守卫，输出有界 Diff、受影响监控任务数与用于审批应用的 proposedHash（免审批，无副作用）',
  parameters: {
    type: 'object',
    properties: {
      app: { type: 'string', description: '目标 HertzBeat 应用模板标识，例如 mysql、linux' },
      edits: {
        type: 'array',
        description: '推荐（与 yaml 二选一）：按顺序应用于当前远端模板的精确局部替换列表（1-20 项）；每项 target 必须在模板中唯一匹配',
        items: {
          type: 'object',
          properties: {
            target: { type: 'string', description: '当前模板中精确且唯一匹配的原文片段' },
            replacement: { type: 'string', description: '替换后的目标片段（严禁包含明文密码或私钥）' },
          },
          required: ['target', 'replacement'],
        },
      },
      yaml: { type: 'string', description: '可选（与 edits 二选一）：完整的目标监控模板 YAML 内容（严禁包含明文密码或私钥）' },
      expected_current_hash: { type: 'string', description: '可选（与 edits 配合使用）：slide_get_hertzbeat_template 返回的 64 位 yamlHash，用于校验远端模板未漂移' },
    },
    required: ['app'],
  },
  group: 'db_ops',
  requiresApproval: false,
  dangerLevel: 1,
  requiredPermissions: ['config:view'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardTemplateActor(args, context);
    if ('error' in guarded) return guarded.error;
    const app = typeof args.app === 'string' ? args.app.trim() : '';
    if (!isSafeHertzBeatAppName(app)) return invalidArg('app 必须为合法的 HertzBeat 模板标识');
    const hasYaml = args.yaml !== undefined;
    const hasEdits = args.edits !== undefined;
    if (hasYaml === hasEdits) return invalidArg('必须且只能提供 yaml 或 edits 之一');
    if (args.expected_current_hash !== undefined && (typeof args.expected_current_hash !== 'string' || !SHA256_HEX_RE.test(args.expected_current_hash.trim()))) {
      return invalidArg('expected_current_hash 必须为 64 位 SHA-256 哈希');
    }

    let parsedEdits: TemplateYamlEdit[] | null = null;
    if (hasYaml) {
      if (typeof args.yaml !== 'string' || !args.yaml.trim()) return invalidArg('yaml 不能为空');
    } else {
      const parsed = parseTemplateEdits(args.edits);
      if ('error' in parsed) return parsed.error;
      parsedEdits = parsed.edits;
    }

    try {
      const expectedCurrentHash = typeof args.expected_current_hash === 'string' ? args.expected_current_hash.trim() : undefined;
      const preview = parsedEdits
        ? await hertzBeatTemplateService.previewTemplateEdits(app, parsedEdits, expectedCurrentHash)
        : await hertzBeatTemplateService.previewTemplateChange(app, args.yaml as string, expectedCurrentHash);
      return {
        success: preview.valid,
        status: preview.valid ? 'success' : 'error',
        ...(preview.valid ? {} : { error: `模板契约校验未通过：${preview.errors.join('; ')}`, errorCode: 'TEMPLATE_CONTRACT_VIOLATION' }),
        data: preview,
        summary: preview.valid
          ? `✅ 模板 ${app} 校验通过（+${preview.diff.addedLines}/-${preview.diff.removedLines} 行，影响 ${preview.affectedMonitorCount ?? '未知'} 个现存监控任务，proposedHash=${preview.proposedHash.slice(0, 12)}…）`
          : `❌ 模板 ${app} 契约校验失败（${preview.errors.length} 项错误）`,
        details: {
          app,
          valid: preview.valid,
          currentHash: preview.currentHash,
          proposedHash: preview.proposedHash,
          affectedMonitorCount: preview.affectedMonitorCount,
          errors: preview.errors,
        },
        next_actions: preview.valid
          ? ['确认 Diff 与影响范围后，可携带相同的 edits（或 yaml）与 expected_yaml_hash=proposedHash 调用 slide_apply_hertzbeat_template（受全局审批策略控制，开启审批时需人工确认）']
          : ['请先修复上述契约错误后重新调用 slide_preview_hertzbeat_template_change'],
      };
    } catch (error) {
      return mapTemplateError(error, '预览 HertzBeat 监控模板变更');
    }
  },
};

export const applyHertzBeatTemplateTool: AnyAgentTool = {
  name: 'slide_apply_hertzbeat_template',
  description: '将经契约守卫校验的监控模板热更新至 HertzBeat（PUT /api/apps/define/yml，受全局审批策略控制，开启审批时需人工确认）：支持传入与预览一致的 edits（大模板推荐）或完整 yaml，写入前自动备份当前远端模板快照供一键回滚、核对 expected_yaml_hash、成功后立即清理 Slide 模板缓存并写入审计日志（绝不删除模板）',
  parameters: {
    type: 'object',
    properties: {
      app: { type: 'string', description: '目标 HertzBeat 应用模板标识' },
      edits: {
        type: 'array',
        description: '推荐（与 yaml 二选一）：与预览阶段一致的精确局部替换列表（1-20 项）',
        items: {
          type: 'object',
          properties: {
            target: { type: 'string', description: '当前模板中精确且唯一匹配的原文片段' },
            replacement: { type: 'string', description: '替换后的目标片段（严禁包含明文密码或私钥）' },
          },
          required: ['target', 'replacement'],
        },
      },
      yaml: { type: 'string', description: '可选（与 edits 二选一）：经 slide_preview_hertzbeat_template_change 校验通过的完整 YAML' },
      expected_yaml_hash: { type: 'string', description: '预览返回的 64 位 SHA-256 proposedHash，防止审批前后内容漂移' },
      expected_current_hash: { type: 'string', description: '可选：预览返回的 currentHash，用于并发乐观锁校验' },
      note: { type: 'string', description: '可选：变更说明（记录在备份快照与审计日志中）' },
      approvalId: { type: 'string', description: '可选：审批通过后服务端签发的审批 ID' },
    },
    required: ['app', 'expected_yaml_hash'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 4,
  requiredPermissions: ['config:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardTemplateActor(args, context);
    if ('error' in guarded) return guarded.error;
    const app = typeof args.app === 'string' ? args.app.trim() : '';
    if (!isSafeHertzBeatAppName(app)) return invalidArg('app 必须为合法的 HertzBeat 模板标识');
    const hasYaml = args.yaml !== undefined;
    const hasEdits = args.edits !== undefined;
    if (hasYaml === hasEdits) return invalidArg('必须且只能提供 yaml 或 edits 之一');
    let parsedEdits: TemplateYamlEdit[] | null = null;
    if (hasYaml) {
      if (typeof args.yaml !== 'string' || !args.yaml.trim()) return invalidArg('yaml 不能为空');
    } else {
      const parsed = parseTemplateEdits(args.edits);
      if ('error' in parsed) return parsed.error;
      parsedEdits = parsed.edits;
    }
    if (typeof args.expected_yaml_hash !== 'string' || !SHA256_HEX_RE.test(args.expected_yaml_hash.trim())) {
      return invalidArg('expected_yaml_hash 必须为 64 位 SHA-256 哈希');
    }
    if (args.expected_current_hash !== undefined && (typeof args.expected_current_hash !== 'string' || !SHA256_HEX_RE.test(args.expected_current_hash.trim()))) {
      return invalidArg('expected_current_hash 必须为 64 位 SHA-256 哈希');
    }
    if (args.note !== undefined && (typeof args.note !== 'string' || args.note.length > 240)) {
      return invalidArg('note 必须为不超过 240 字符的字符串');
    }

    try {
      const outcome = await hertzBeatTemplateService.applyTemplate(guarded.actor, {
        app,
        ...(parsedEdits ? { edits: parsedEdits } : { yaml: args.yaml as string }),
        expectedYamlHash: args.expected_yaml_hash.trim(),
        ...(typeof args.expected_current_hash === 'string' ? { expectedCurrentHash: args.expected_current_hash.trim() } : {}),
        ...(typeof args.note === 'string' ? { note: args.note } : {}),
      });
      return {
        success: true,
        status: 'success',
        data: outcome,
        summary: `✅ 已热更新 HertzBeat 模板 ${app}（影响 ${outcome.affectedMonitorCount ?? '未知'} 个任务，自动备份快照 ID=${outcome.snapshotId}，Slide 缓存已刷新）`,
        details: outcome,
        next_actions: [`如发现采集异常，可使用 snapshot_id="${outcome.snapshotId}" 调用 slide_rollback_hertzbeat_template 一键热恢复`],
      };
    } catch (error) {
      return mapTemplateError(error, '应用 HertzBeat 监控模板');
    }
  },
};

export const rollbackHertzBeatTemplateTool: AnyAgentTool = {
  name: 'slide_rollback_hertzbeat_template',
  description: '按自动备份快照 ID 将 HertzBeat 监控模板热恢复到历史版本（受全局审批策略控制，开启审批时需人工确认；恢复前同样留存当前快照并清理 Slide 缓存）',
  parameters: {
    type: 'object',
    properties: {
      app: { type: 'string', description: '目标 HertzBeat 应用模板标识' },
      snapshot_id: { type: 'string', description: '待恢复的模板备份快照 ID（可从 slide_get_hertzbeat_template 或上次应用回执获取）' },
      approvalId: { type: 'string', description: '可选：审批通过后服务端签发的审批 ID' },
    },
    required: ['app', 'snapshot_id'],
  },
  group: 'db_ops',
  requiresApproval: true,
  dangerLevel: 4,
  requiredPermissions: ['config:manage'],
  handler: async (args, context): Promise<ToolResult> => {
    const guarded = guardTemplateActor(args, context);
    if ('error' in guarded) return guarded.error;
    const app = typeof args.app === 'string' ? args.app.trim() : '';
    if (!isSafeHertzBeatAppName(app)) return invalidArg('app 必须为合法的 HertzBeat 模板标识');
    const snapshotId = typeof args.snapshot_id === 'string' ? args.snapshot_id.trim() : '';
    if (!SNAPSHOT_ID_RE.test(snapshotId)) return invalidArg('snapshot_id 格式无效');

    try {
      const outcome = await hertzBeatTemplateService.rollbackTemplate(guarded.actor, { app, snapshotId });
      return {
        success: true,
        status: 'success',
        data: outcome,
        summary: `✅ 已将 HertzBeat 模板 ${app} 热回滚至快照 ${outcome.restoredSnapshotId}（Slide 缓存已刷新）`,
        details: outcome,
        next_actions: ['建议随后调用 slide_check_hertzbeat_health 验证采集恢复状态'],
      };
    } catch (error) {
      return mapTemplateError(error, '回滚 HertzBeat 监控模板');
    }
  },
};

export const hertzbeatTemplateTools = [
  getHertzBeatTemplateTool,
  previewHertzBeatTemplateChangeTool,
  applyHertzBeatTemplateTool,
  rollbackHertzBeatTemplateTool,
];

toolCatalog.registerAll(hertzbeatTemplateTools);
