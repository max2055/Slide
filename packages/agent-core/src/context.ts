import { SkillsLoader } from './skills.js';
import type { SessionEntry } from './session.js';
import type { Message } from './types.js';
import { currentTime, projectContextBlocks, runtimeBlock, type ContextBlock } from './context-block.js';
import type { MemoryScope } from './memory-record.js';
import { emptyRetrieval, memoryReferenceBlock, memoryReferenceTokens, retrievalLimits, type MemoryReference, type MemoryRetrievalLimits, type MemoryRetrievalResult } from './memory-retrieval.js';

export interface ContextRequest { memoryScope?: MemoryScope; memory?: MemoryRetrievalResult; }

export class ContextBuilder {
  private workspace: string;
  private skillsLoader: SkillsLoader;
  private disabledSkills: Set<string>;
  private systemPrompt?: string;
  private memoryRetrieval?: (scope: MemoryScope, query: string) => Promise<MemoryRetrievalResult>;
  private memoryLimits: MemoryRetrievalLimits;

  constructor(
    workspace: string,
    options?: {
      systemPrompt?: string; skillsLoader?: SkillsLoader; disabledSkills?: string[];
      memoryRetrieval?: (scope: MemoryScope, query: string) => Promise<MemoryRetrievalResult>;
      memoryRetrievalLimits?: Partial<MemoryRetrievalLimits>;
    },
  ) {
    this.workspace = workspace;
    this.systemPrompt = options?.systemPrompt?.trim() || undefined;
    this.memoryRetrieval = options?.memoryRetrieval;
    this.memoryLimits = retrievalLimits(options?.memoryRetrievalLimits);
    this.skillsLoader = options?.skillsLoader ?? new SkillsLoader(workspace, { disabledSkills: options?.disabledSkills });
    this.disabledSkills = new Set(options?.disabledSkills ?? []);
  }

  async buildSystemPrompt(skillNames?: string[]): Promise<string> {
    const parts: string[] = [];
    if (this.systemPrompt) parts.push(this.systemPrompt);
    if (skillNames?.length) {
      const skillParts = this.skillsLoader.loadSkillsForContext(skillNames);
      if (skillParts.length) parts.push(skillParts.join('\n\n'));
    } else {
      const alwaysNames = this.skillsLoader.getAlwaysSkills();
      if (alwaysNames.length) {
        const alwaysParts = this.skillsLoader.loadSkillsForContext(alwaysNames);
        if (alwaysParts.length) parts.push(alwaysParts.join('\n\n'));
      }
      const optionalSkills = this.skillsLoader.listSkills().filter(s => !s.always);
      if (optionalSkills.length) {
        parts.push([
          '## Available Skills',
          '调用 `slide_load_skill(name)` 按需加载对应技能的完整操作规范（无需一次性猜测）：',
          ...optionalSkills.map(s => `- ${s.name}: ${s.description || 'No description'}`),
        ].join('\n'));
      }
    }
    return parts.join('\n\n') || 'You are a helpful database operations assistant.';
  }

  async buildBlocks(history: SessionEntry[], userMessage: string, skillNames?: string[], request?: ContextRequest): Promise<ContextBlock[]> {
    const policy = await this.buildSystemPrompt(skillNames);
    let memory = emptyRetrieval(this.memoryLimits);
    if (request?.memoryScope) {
      try {
        if (request.memory) memory = request.memory;
        else if (this.memoryRetrieval) memory = await this.memoryRetrieval(request.memoryScope, userMessage);
      } catch { memory = emptyRetrieval(this.memoryLimits, 'degraded', 'MEMORY_RETRIEVAL_FAILED'); }
    }
    const selected: MemoryReference[] = [];
    if (memory.status === 'ok') for (const item of memory.items) {
      if (selected.length >= this.memoryLimits.maxCount) break;
      if (memoryReferenceTokens([...selected, item]) <= this.memoryLimits.maxTokens) selected.push(item);
    }
    // Place stable policy + conversation history first so memory retrieval variance
    // and throttled runtime time never invalidate the historical KV prefix cache.
    return [
      { kind: 'policy', sourceIds: this.systemPrompt ? ['configured-system-prompt'] : [], authority: 'policy', lifetime: 'session', priority: 100, tokenPolicy: 'protected', messages: [{ role: 'system', content: policy }] },
      { kind: 'history', sourceIds: history.flatMap(m => (m.id ? [m.id] : [])), authority: 'user', lifetime: 'session', priority: 50, tokenPolicy: 'bounded', messages: history as Message[] },
      ...(selected.length ? [memoryReferenceBlock(selected)] : []),
      runtimeBlock('runtime', currentTime(new Date(), { bucketMinutes: 10 })),
      { kind: 'current_user', sourceIds: [], authority: 'user', lifetime: 'session', priority: 100, tokenPolicy: 'protected', messages: [{ role: 'user', content: userMessage }] },
    ];
  }

  async buildMessages(history: SessionEntry[], userMessage: string, skillNames?: string[], request?: ContextRequest): Promise<Message[]> {
    return projectContextBlocks(await this.buildBlocks(history, userMessage, skillNames, request));
  }
  getWorkspace(): string { return this.workspace; }
  getDisabledSkills(): string[] { return [...this.disabledSkills]; }
  invalidateSkillsCache(): void { this.skillsLoader.invalidateCache(); }
  async buildMinimalSystemPrompt(): Promise<string> { return ContextBuilder._buildRuntimeContext(); }
  static _buildRuntimeContext(): string { return currentTime(); }
}
