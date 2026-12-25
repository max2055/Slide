import { isMap, parseDocument } from 'yaml';
import type { ParsedSkillFrontmatter, Skill } from './types.js';

function parseYaml(yaml: string): ParsedSkillFrontmatter {
  const doc = parseDocument(yaml);
  const issue = doc.errors[0] ?? doc.warnings[0];
  if (issue) throw issue;
  if (!isMap(doc.contents)) throw new Error('frontmatter 必须是 YAML 映射');
  return doc.toJS({ maxAliasCount: 100 }) as ParsedSkillFrontmatter;
}

export function parseSkillFrontmatter(content: string): { frontmatter: ParsedSkillFrontmatter; body: string; valid: boolean; error?: string } {
  const match = content.match(/^---\s*\n([\s\S]*?)\n---\s*\n([\s\S]*)$/);
  if (!match) return { frontmatter: {}, body: content, valid: false, error: '未找到有效的 frontmatter（--- 包裹的 YAML）' };
  const [, frontmatterStr, body] = match;
  let frontmatter: ParsedSkillFrontmatter;
  try { frontmatter = parseYaml(frontmatterStr); }
  catch (error) { return { frontmatter: {}, body, valid: false, error: `YAML 解析失败：${error instanceof Error ? error.message : String(error)}` }; }
  if (!frontmatter.name) return { frontmatter, body, valid: false, error: '缺少必要字段：name' };
  if (!frontmatter.description) return { frontmatter, body, valid: false, error: '缺少必要字段：description' };
  return { frontmatter, body, valid: true };
}

const STRING_ALIASES = [['command-dispatch', 'command_dispatch'], ['command-tool', 'command_tool'], ['command-arg-mode', 'command_arg_mode'], ['primary-env', 'primary_env']] as const;

export function normalizeFrontmatter(frontmatter: ParsedSkillFrontmatter): ParsedSkillFrontmatter {
  const normalized: ParsedSkillFrontmatter = { ...frontmatter };
  for (const [kebab, snake] of STRING_ALIASES) {
    if (frontmatter[kebab] && !frontmatter[snake]) normalized[snake] = frontmatter[kebab];
    if (frontmatter[snake] && !frontmatter[kebab]) normalized[kebab] = frontmatter[snake];
  }
  if (typeof frontmatter['user-invocable'] === 'boolean' && typeof frontmatter.user_invocable !== 'boolean') normalized.user_invocable = frontmatter['user-invocable'];
  if (typeof frontmatter.user_invocable === 'boolean' && typeof frontmatter['user-invocable'] !== 'boolean') normalized['user-invocable'] = frontmatter.user_invocable;
  return normalized;
}

export function extractSlideSkillMetadata(fm: ParsedSkillFrontmatter) {
  return {
    always: fm.always === true || fm.always === 'true',
    skillKey: fm.skillKey?.toString(),
    primaryEnv: fm.primary_env?.toString() || fm['primary-env']?.toString(),
    emoji: fm.emoji?.toString(),
    homepage: fm.homepage?.toString(),
    os: Array.isArray(fm.os) ? fm.os : [],
    requires: fm.requires as { bins?: string[]; anyBins?: string[]; env?: string[]; config?: string[] } | undefined,
  };
}

export function extractInvocationPolicy(fm: ParsedSkillFrontmatter): { userInvocable: boolean; disableModelInvocation: boolean } {
  return {
    userInvocable: Boolean(fm.user_invocable ?? fm['user-invocable'] ?? true),
    disableModelInvocation: Boolean(fm.disable_model_invocation ?? fm['disable-model-invocation'] ?? false),
  };
}

export function extractExposure(fm: ParsedSkillFrontmatter): { includeInRuntimeRegistry: boolean; includeInAvailableSkillsPrompt: boolean; userInvocable: boolean } {
  return {
    includeInRuntimeRegistry: fm.include_in_runtime_registry !== false,
    includeInAvailableSkillsPrompt: fm.include_in_available_skills_prompt !== false,
    userInvocable: extractInvocationPolicy(fm).userInvocable,
  };
}

export function extractCommandDispatch(fm: ParsedSkillFrontmatter): { kind?: 'tool' | 'prompt'; toolName?: string; argMode?: 'raw'; promptTemplate?: string } {
  const dispatchType = fm.command_dispatch?.toString() || fm['command-dispatch']?.toString();
  if (dispatchType === 'tool') {
    const toolName = fm.command_tool?.toString() || fm['command-tool']?.toString();
    const argMode = (fm.command_arg_mode?.toString() || fm['command-arg-mode']?.toString()) as 'raw' | undefined;
    return { kind: 'tool', toolName: toolName || undefined, argMode: argMode === 'raw' ? 'raw' : undefined };
  }
  if (dispatchType === 'prompt') {
    const promptTemplate = fm.prompt_template?.toString() || fm['prompt-template']?.toString();
    return { kind: 'prompt', promptTemplate: promptTemplate || undefined };
  }
  return {};
}

export function buildSkillEntry(filePath: string, frontmatter: ParsedSkillFrontmatter, body: string) {
  const normalizedFrontmatter = normalizeFrontmatter(frontmatter);
  const skill: Skill = {
    name: normalizedFrontmatter.name?.toString() || 'unknown',
    description: normalizedFrontmatter.description?.toString() || 'No description',
    filePath, source: body,
  };
  return {
    skill, frontmatter: normalizedFrontmatter,
    metadata: extractSlideSkillMetadata(normalizedFrontmatter),
    invocation: extractInvocationPolicy(normalizedFrontmatter),
    exposure: extractExposure(normalizedFrontmatter),
  };
}
