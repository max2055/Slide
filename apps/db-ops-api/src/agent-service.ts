/**
 * DB-Ops AI Agent Service
 *
 * Trimmed for Phase 108: only getAgentGreeting() and AGENT_GREETING remain.
 * All tool definitions, intent classification, and agent request handling
 * have been removed (migrated to adapter layer and tools/catalog.ts).
 */

export const AGENT_GREETING = `我是 Slide 的基础设施运维助手。

可以帮你查看资源状态、分析告警和排查故障。`;

/**
 * getAgentGreeting — 获取问候语
 */
export function getAgentGreeting(): string {
  return AGENT_GREETING;
}
