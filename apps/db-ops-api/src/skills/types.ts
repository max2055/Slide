import type { AnyAgentTool } from '../tools/types.js';

export interface Skill { name: string; description: string; filePath: string; source?: string; }
export type SourceScope = 'user' | 'project' | 'temporary';
export type SourceOrigin = 'package' | 'top-level';
export interface SourceInfo { path: string; source: string; scope?: SourceScope; origin?: SourceOrigin; baseDir?: string; }

export function createSyntheticSourceInfo(path: string, options: { source: string; scope?: SourceScope; origin?: SourceOrigin; baseDir?: string }): SourceInfo {
  return { path, source: options.source, scope: options.scope ?? 'temporary', origin: options.origin ?? 'top-level', baseDir: options.baseDir };
}

export interface ParsedSkillFrontmatter {
  name?: string; description?: string;
  'command-dispatch'?: string; command_dispatch?: string;
  'command-tool'?: string; command_tool?: string;
  'command-arg-mode'?: string; command_arg_mode?: string;
  'user-invocable'?: boolean; user_invocable?: boolean;
  'disable-model-invocation'?: boolean; disable_model_invocation?: boolean;
  'include-in-runtime-registry'?: boolean; include_in_runtime_registry?: boolean;
  'include-in-available-skills-prompt'?: boolean; include_in_available_skills_prompt?: boolean;
  'primary-env'?: string; primary_env?: string;
  emoji?: string; homepage?: string; os?: string[];
  requires?: { bins?: string[]; anyBins?: string[]; env?: string[]; config?: string[] };
  always?: boolean | string; skillKey?: string;
  'prompt-template'?: string; prompt_template?: string; version?: number | string;
}

export interface SlideSkillMetadata {
  always?: boolean; skillKey?: string; primaryEnv?: string; emoji?: string; homepage?: string; os?: string[];
  requires?: { bins?: string[]; anyBins?: string[]; env?: string[]; config?: string[] };
  install?: SkillInstallSpec[];
}

export type SkillInstallSpec = {
  id?: string; kind: 'brew' | 'node' | 'go' | 'uv' | 'download'; label?: string;
  bins?: string[]; os?: string[]; formula?: string; package?: string; module?: string;
  url?: string; archive?: string; extract?: boolean; stripComponents?: number; targetDir?: string;
};

export type SkillInvocationPolicy = { userInvocable: boolean; disableModelInvocation: boolean };
export type SkillExposure = { includeInRuntimeRegistry: boolean; includeInAvailableSkillsPrompt: boolean; userInvocable: boolean };
export type SkillCommandDispatchSpec = { kind: 'tool'; toolName: string; argMode?: 'raw' } | { kind: 'prompt'; promptTemplate: string };
export type SkillCommandSpec = { name: string; skillName: string; description: string; dispatch?: SkillCommandDispatchSpec; promptTemplate?: string; sourceFilePath?: string };
export type SkillEntry = {
  skill: Skill; frontmatter: ParsedSkillFrontmatter; metadata?: SlideSkillMetadata;
  invocation?: SkillInvocationPolicy; exposure?: SkillExposure;
  security?: { source: 'bundled' | 'operator' | 'temporary'; digest: string; trusted: boolean; root: string };
};
export type SkillEligibilityContext = { remote?: { platforms: string[]; hasBin: (bin: string) => boolean; hasAnyBin: (bins: string[]) => boolean; note?: string } };
export type SkillSnapshot = { prompt: string; skills: Array<{ name: string; primaryEnv?: string; requiredEnv?: string[] }>; skillFilter?: string[]; resolvedSkills?: Skill[]; version?: number };
export interface SkillToolModule { generatedTools: AnyAgentTool[]; }
export interface SkillWorkflowResult<T = unknown> { success: boolean; steps: Array<{ name: string; result: unknown; success: boolean; error?: string }>; summary: string; data?: T; }

const escapeXml = (str: string) => str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');

export function formatSkillsForPrompt(skills: Skill[]): string {
  if (skills.length === 0) return '';
  const lines = [
    '',
    'The following skills provide specialized instructions for specific tasks.',
    "Use the read tool to load a skill's file when the task matches its description.",
    'When a skill file references a relative path, resolve it against the skill directory',
    '(parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.',
    '',
    '<available_skills>',
  ];
  for (const s of skills) lines.push('  <skill>', `    <name>${escapeXml(s.name)}</name>`, `    <description>${escapeXml(s.description)}</description>`, `    <location>${escapeXml(s.filePath)}</location>`, '  </skill>');
  lines.push('</available_skills>');
  return lines.join('\n');
}

export const SKILL_FILE_MAX_LENGTH = 50 * 1024;
export const SKILL_NAME_MAX_LENGTH = 64;
export const SKILL_DESCRIPTION_MAX_LENGTH = 200;
export const SKILL_FILENAME = 'SKILL.md';
