# Slide AI Agent 工具矩阵与放权护栏规范

本文档以 [security-catalog.ts](../../../apps/db-ops-api/src/tools/security-catalog.ts)、[policy.ts](../../../apps/db-ops-api/src/tools/policy.ts) 与 [get-agent-engine.ts](../../../apps/db-ops-api/src/adapter/get-agent-engine.ts) 为单一真源，记录当前已落地的平台工具集合、安全护栏及 `#1186` / `#1196` 演进契约。**尚未实施的工具不按已有能力描述。**

---

## 1. 当前已注册工具总览（`#1186` + `#1196` + Agent 运维四阶段扩展后）

| 集合 | 数量 | 位置 | 说明 |
|---|---:|---|---|
| `TOOL_SECURITY_CATALOG` | **69** | `apps/db-ops-api/src/tools/security-catalog.ts` | 全部策略元数据真源（fail-closed：61 Actor + 1 internal + 7 调查专用） |
| `toolCatalog`（`loadPlatformTools()` 后） | **62** | `apps/db-ops-api/src/adapter/get-agent-engine.ts` | 61 个 Actor 可见平台工具 + 1 个活跃 internal 完成工具（`slide_complete_cron`） |
| Actor 可见 `ToolRegistry`（`loadPlatformTools()` 后） | **61** | `apps/db-ops-api/src/adapter/get-agent-engine.ts` | 运行时再按 `canActorDiscoverTool` 与 `agentSecurityPolicyService` 过滤 |
| 后台调查专用工具（不在 `toolCatalog`） | **7** | `apps/db-ops-api/src/investigations/executor.ts` | `search_case_references`、`read_mysql_activity`、`read_postgres_activity`、`read_oracle_activity`、`read_dameng_activity`、`read_linux_diagnostics`、`read_network_device_status` |

> 旧僵尸工具（`slide_add_database_batch`、`slide_test_connection` 与旧版 `slide_add_database`）已在 `#1186` PR 1 移除；`#1186` PR 2 基于共享写入编排 `inventory-mutations.ts` 与 `credential-guard.ts` 新增 8 个 Tier 1 CRUD/探活工具并加固 `slide_update_db_config` / `slide_add_network_device`；`#1186` PR 3 新增 8 个 HertzBeat 纳管生命周期与告警规则绑定工具（复用 `#1194` 孤儿删除护栏）；`#1186` PR 4 抽离共享 `tool-result-budget.ts`（`16 KiB` + `currentChatToolResultCharLimit()`），新增 6 个受控只读 SQL/数据库诊断/白名单 SSH 工具并启用摘要型直连审计；`#1186` PR 5 落地前端 Chat 内联审批与安全 `credential_ref` 签发弹框；`#1196` PR 2 新增 Tier 2 只读工具 `query_tier2_monitor`；2026-12-24 四阶段扩展新增 9 个运维闭环工具（`slide_check_hertzbeat_health`、`slide_reconcile_hertzbeat_inventory`、`slide_batch_add_databases`、`slide_bootstrap_server_readonly_user`、`slide_discover_host_databases` 及 4 个 HertzBeat 模板治理工具）；`#1315` 新增批量服务器只读引导工具 `slide_batch_bootstrap_servers_readonly_user`、将服务器引导与模板更新调整为受全局审批开关控制的 `always` 并引入可选可信内网直传凭据模式；`#1317` 新增超长工具输出分页读取工具 `slide_read_tool_output`；`#1321` 补齐明文模式下工具参数/输出/检查点全链路脱敏与扫描/沙箱安全护栏。

### 1.1 Actor 可见平台工具（61 项）

| 工具名 | `effect` | `resource` | `permissions` / `instanceLevel` | `approval` | `network` / `credentials` | `concurrencySafe` |
|---|---|---|---|---|---|---|
| `list_database_instances` | `read` | `instance` | `instance:view` | `never` | `none` / `none` | `true` |
| `get_instance_summary` | `read` | `instance` | `instance:view` | `never` | `none` / `none` | `true` |
| `get_instance_connection` | `secret` | `instance` | `instance:view` (`ownerOnly`) | `always` | `none` / `use` | `false` |
| `slide_add_database` | `write` | `database-target` | `instance:create` | `always` | `none` / `use` | `false` |
| `slide_batch_add_databases` | `write` | `database-target` | `instance:create` | `always` | `registered-database` / `use` | `false` |
| `slide_update_db_config` | `write` | `instance` | `instance:update` / `read-write` | `always` | `registered-database` / `use` | `false` |
| `slide_delete_database` | `write` | `instance` | `instance:delete` / **`admin`** | **`mandatory`** | `internal` / `none` | `false` |
| `slide_probe_database` | `execute` | `instance` | `instance:manage` / `read-write` | `never` | `registered-database` / `use` | `false` |
| `execute_sql_readonly` | `execute` | `instance` | `instance:query` / `read-only` | `never` | `registered-database` / `use` | `false` |
| `slide_explain_sql` | `execute` | `instance` | `instance:query` / `read-only` | `never` | `registered-database` / `use` | `false` |
| `slide_get_schema_objects` | `execute` | `instance` | `instance:view` / `read-only` | `never` | `registered-database` / `use` | `false` |
| `slide_get_db_snapshots` | `read` | `instance` | `instance:view` / `read-only` | `never` | `internal` / `none` | `true` |
| `slide_oracle_ash_report` | `read` | `instance` | `instance:view` | `never` | `registered-database` / `use` | `true` |
| `slide_oracle_awr_report` | `read` | `instance` | `instance:view` | `never` | `registered-database` / `use` | `true` |
| `slide_oracle_tablespace_detail` | `read` | `instance` | `instance:view` | `never` | `registered-database` / `use` | `true` |
| `list_server_instances` | `read` | `server` | `servers:view` | `never` | `none` / `none` | `true` |
| `get_server_metrics` | `read` | `server` | `servers:view` | `never` | `internal` / `none` | `true` |
| `get_server_alerts` | `read` | `server` | `servers:view` | `never` | `internal` / `none` | `true` |
| `analyze_server_health` | `read` | `server` | `servers:view` | `never` | `internal` / `none` | `true` |
| `get_server_diagnostics` | `read` | `server` | `servers:view` | `never` | `none` / `none` | `true` |
| `collect_server_diagnostics` | `execute` | `server` | `servers:manage` | `never` | `registered-server` / `use` | `false` |
| `execute_ssh_readonly` | `execute` | `server` | `servers:manage` | `never` | `registered-server` / `use` | `false` |
| `slide_discover_host_databases` | `execute` | `server` | `servers:manage` | `never` | `registered-server` / `use` | `false` |
| `slide_add_server` | `write` | `server` | `servers:manage` | `always` | `none` / `use` | `false` |
| `slide_update_server` | `write` | `server` | `servers:manage` | `always` | `none` / `use` | `false` |
| `slide_delete_server` | `write` | `server` | `servers:manage` | **`mandatory`** | `internal` / `none` | `false` |
| `slide_bootstrap_server_readonly_user` | `execute` | `server` | `servers:manage` | `always` | `restricted` / `use` | `false` |
| `slide_batch_bootstrap_servers_readonly_user` | `execute` | `server` | `servers:manage` | `always` | `restricted` / `use` | `false` |
| `slide_add_network_device` | `write` | `network_device` | `network_devices:manage` | `always` | `none` / `none` | `false` |
| `slide_update_network_device` | `write` | `network_device` | `network_devices:manage` | `always` | `none` / `none` | `false` |
| `slide_delete_network_device` | `write` | `network_device` | `network_devices:manage` | **`mandatory`** | `internal` / `none` | `false` |
| `slide_list_unclaimed_monitors` | `read` | `none` | `any(instance\|servers\|network_devices:manage)` | `never` | `internal` / `none` | `true` |
| `slide_adopt_monitor` | `write` | `none` *(跨资源)* | `any(instance\|servers\|network_devices:manage)` / `read-write` | `always` | `internal` / `none` | `false` |
| `slide_delete_unclaimed_monitor` | `write` | `none` | `any(instance\|servers\|network_devices:manage)` | **`mandatory`** | `internal` / `none` | `false` |
| `slide_sync_monitor` | `execute` | `none` *(跨资源)* | `any(instance:update, servers/net:manage)` / `read-write` | `always` | `internal` / `none` | `false` |
| `slide_rebuild_monitor` | `write` | `none` *(跨资源)* | `any(instance:update, servers/net:manage)` / `read-write` | `always` | `internal` / `none` | `false` |
| `slide_get_hertzbeat_config` | `read` | `none` | `config:view` | `never` | `none` / `none` | `true` |
| `slide_check_hertzbeat_health` | `read` | `none` | `any(config:view, metric:view, admin:*)` | `never` | `internal` / `none` | `true` |
| `slide_reconcile_hertzbeat_inventory` | `read` | `none` | `any(instance\|servers\|network_devices:manage)` | `never` | `internal` / `none` | `true` |
| `slide_get_hertzbeat_template` | `read` | `none` | `config:view` | `never` | `internal` / `none` | `true` |
| `slide_preview_hertzbeat_template_change` | `read` | `none` | `config:view` | `never` | `internal` / `none` | `true` |
| `slide_apply_hertzbeat_template` | `write` | `none` | `config:manage` | `always` | `internal` / `none` | `false` |
| `slide_rollback_hertzbeat_template` | `write` | `none` | `config:manage` | `always` | `internal` / `none` | `false` |
| `list_resources` | `read` | `none` | `[]` | `never` | `none` / `none` | `true` |
| `get_resource_observations` | `read` | `none` *(跨资源)* | `[]` | `never` | `none` / `none` | `true` |
| `get_resource_relations` | `read` | `none` *(跨资源)* | `[]` | `never` | `none` / `none` | `true` |
| `diagnose_resource` | `read` | `none` *(跨资源)* | `[]` | `never` | `none` / `none` | `true` |
| `query_metrics` | `read` | `instance` *(跨资源)* | `metric:view` | `never` | `none` / `none` | `true` |
| `query_tier2_monitor` | `read` | `none` | `anyOf(metric:view, config:view, admin:*)` | `never` | `internal` / `none` | `true` |
| `list_active_alerts` | `read` | `instance` | `alert:view` | `never` | `none` / `none` | `true` |
| `get_deployment_manifest` | `read` | `none` | `config:view` | `never` | `none` / `none` | `true` |
| `search_source` | `read` | `none` | `config:view` | `never` | `none` / `none` | `true` |
| `read_source_region` | `read` | `none` | `config:view` | `never` | `none` / `none` | `true` |
| `get_symbol_definition` | `read` | `none` | `config:view` | `never` | `none` / `none` | `true` |
| `get_platform_observations` | `read` | `none` | `config:view` | `never` | `none` / `none` | `true` |
| `slide_check_status` | `execute` | `none` | `config:view` | `on-risk` | `configured-provider` / `use` | `false` |
| `slide_record_feedback` | `write` | `none` | `[]` | `never` | `none` / `none` | `false` |
| `execute_code` | `execute` | `none` | `ai:execute` | `always` | `none` / `none` | `false` |
| `discover_database_endpoints` | `execute` | `network-scan` | `network:discover` | `always` | `restricted` / `none` | `false` |
| `slide_read_tool_output` | `read` | `none` | `[]` | `never` | `none` / `none` | `true` |
| `slide_load_skill` | `read` | `none` | `[]` | `never` | `none` / `none` | `true` |

### 1.2 内部完成与调查专用工具（8 项）

- **活跃内部完成工具（1 项，不在 Actor `ToolRegistry`）**：`slide_complete_cron`（旧 `slide_complete_analysis` 已退役）。
- **后台调查动态注册工具（7 项，不在 `toolCatalog`）**：`search_case_references`、`read_mysql_activity`、`read_postgres_activity`、`read_oracle_activity`、`read_dameng_activity`、`read_linux_diagnostics`、`read_network_device_status`。

---

## 2. 放权与护栏规则

1. **凭据边界与可信内网直传模式**：
   - 所有平台工具静态注册的 `parameters`（含嵌套字段）继续禁止暴露明文凭据参数名（由 [credential-bound-tools.test.ts](../../../apps/db-ops-api/src/tools/credential-bound-tools.test.ts) 在 `pnpm security:agent` / `pnpm security:test` 中全目录静态守卫）；单密文写入继续兼容通过 `POST /api/agent/credentials` 签发短期单次 `credential_ref`，并在 `credentialReferenceService.consumeInTransaction` 中与业务写库同事务原子提交。
   - 面向企业内网定位，`agent_plaintext_credentials_enabled` 在配置就绪时默认开启（`true`，可在「Agent 安全策略」随时关闭回退到仅 `credential_ref` 模式；数据库不可用或核心配置缺失时仍 fail-closed 为 `false`）：
     - 运行时 `createActorBoundToolRegistry` 为对应凭据工具动态放开 `password` / `private_key` 并移除工具描述中的矛盾禁令；同时工具参数层硬拦截 `[REDACTED]`、`[REDACTED_PRIVATE_KEY]`、`[已脱敏]`、`***` 等脱敏占位符（返回 `REDACTED_CREDENTIAL_PLACEHOLDER`），避免误写无效凭据到 Slide/HertzBeat。
     - 开启直传模式时，仅模型对话上下文（`agent_canonical_facts` 顶层 `tool_calls`、检查点未完成调用与内部 `session_compaction_v1` 摘要）保留明文以便多轮重试与上下文压缩连续执行；**前端展示流与历史卡片（`messageParts` / `message_projection_*`）、`/compact` 预览（`summaryPreview`）、工具输出（`role === 'tool'`）、服务端日志、审计表（`agent_tool_audit`）、审批表（`agent_tool_approvals`）、长期记忆（`agent_memories`）及所有调查链路仍全链路强制脱敏**，且关闭直传开关后历史 `tool_calls` 与压缩摘要在读取喂给模型时立即重新脱敏。
2. **审批四级分层（`ToolApproval`）与内网流畅度默认项**：
   - `never`：只读查询、无破坏性探活与受强白名单/只读事务保护的只读诊断工具。
   - `on-risk`：沿用既有参数解耦审批语义（当前仅 `slide_check_status`）。
   - `always`：资源增改、服务器只读用户引导、HertzBeat 写操作/模板热更新与代码/扫描执行，受全局开关 `agent_tool_approval_enabled` 控制（迁移 `197` 默认置为 `false` 以提升内网流畅度；已手动修改过的管理员配置保持原值，且可在 UI 随时重新开启）。
   - `mandatory`：不可逆删除类操作（`slide_delete_database`、`slide_delete_server`、`slide_delete_network_device`、`slide_delete_unclaimed_monitor`），**不可被 `agent_tool_approval_enabled = false` 绕过**，且固定锁定为高风险单次审批（`riskLevel: 'high', scope: 'once', max_uses: 1`）。
   - 所有 `approval !== 'never'` 的 Actor 工具必须在 `parameters.properties` 中声明可选 `approvalId`，且 `always` / `mandatory` 工具必须声明 `requiresApproval: true`。
   - 直连网段发现默认白名单 `agent_direct_scan_allowed_cidrs` 默认为 RFC1918 私网段（`10.0.0.0/8,172.16.0.0/12,192.168.0.0/16`，可编辑或清空关闭），`0/8`、`127/8`、`169.254/16`、云元数据 IP 及组播/保留段始终硬拦截；SSH 私钥认证未填写主机指纹且未显式指定 `pinned`/`pending` 时默认跳过指纹校验，填写指纹或显式选择 `pinned` 时仍严格校验。
3. **实例访问级别与跨资源解析**：
   - `ToolSecurityDefinition.requiredInstanceLevel` 支持 `'read-only' | 'read-write' | 'admin'`（缺省：`effect === 'write'` 为 `'read-write'`，其余为 `'read-only'`）。
   - 所有携带 `resourceType` / `resourceId` 的跨资源工具必须在 [resource-resolver.ts](../../../apps/db-ops-api/src/tools/resource-resolver.ts) 中解析出具体主体，确保 `policy.ts`、`agentSecurityPolicyService.resourceScope` 与 `agent_tool_audit` 均能精确生效。
4. **并发与后台执行隔离**：
   - `concurrencySafe` 严格限制为 `isDeclarativelyReadOnlyTool(name) && !ownerOnly`，禁止写/执行/特权工具并行批量调度。
   - 直接连接目标数据库或服务器的新增工具统一使用 `effect: 'execute'`，自动排除出 `createCronToolRegistry` 与调查 `BACKGROUND_SAFE`。

---

## 3. 演进契约与落地状态

- **`#1186` 路线图（PR 1–PR 5 已全部落地）**：
  - PR 1（`#1223`）：移除 3 个僵尸工具、新增 `mandatory` 审批分级与 `requiredInstanceLevel`、全目录零明文凭据 CI 守卫。
  - PR 2（`#1227`）：共享 `inventory-mutations.ts`、`credential-guard.ts` 及 8 个 Tier 1 CRUD/探活工具。
  - PR 3（`#1229`）：8 个 HertzBeat 纳管生命周期与告警规则绑定工具（含 `#1194` 孤儿删除护栏）。
  - PR 4（`#1232`）：共享 `tool-result-budget.ts`、6 个受控只读 SQL/数据库诊断/白名单 SSH 工具与摘要型直连审计。
  - PR 5（`#1231`）：前端 Chat 审批卡片内联操作与轻量 `credential_ref` 安全签发弹框。
- **`#1196 PR 2`（已落地，`#1230`）**：
  - 已注册 `query_tier2_monitor`（`effect: 'read'`, `resource: 'none'`, `permissions: []`, `anyPermissions: ['metric:view', 'config:view', 'admin:*']`, `approval: 'never'`, `network: 'internal'`, `credentials: 'none'`），拒绝 `service` 主体与 `resourceBoundary`，自动排除出 Cron 与 `BACKGROUND_SAFE`，严格排除 9 类 Tier 1 `app`。
  - 支持 `mode: 'summary' | 'list' | 'groups' | 'metrics'`（`realtime` / `history`），单次仅允许单个 `metricGroup`（`history` 限 1–4 数值字段并校验同 `app` `instance` 独占性），复用 `16 KiB` / `currentChatToolResultCharLimit()` 与 `representativePoints` 降采样护栏。
