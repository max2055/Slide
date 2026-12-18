# 数据库适配器能力矩阵分批验证记录（#1187）

- **跟踪单**：GitHub Issue #1187（Backlog #8，部分升标，`Refs #1187`）
- **验证基线**：实机运行提交 `c32057d266ed88e086ab3087b40ff97fe45f8b55`（PR 分支随后快进至 `origin/main@9b0160006`；`c32057d26..9b0160006` 为 PR #1199，仅改动 `monitoring/hertzbeat/` 与 `frontend/`，未触及任何直连驱动、SQL 或审批路径）
- **执行日期**：2026-12-19（UTC+8，对应 UTC `2026-12-18`）
- **真实 LLM 调用轮次**：`0`（脚本注入 `globalThis.fetch` 拦截且 `llmService.isInitialized = () => false`，实际拦截 `0` 次）
- **脱敏说明**：本文不包含真实数据库凭据、密钥、私有内网 IP 或开发者本机路径；受控原始结果与 `SHA256SUMS` 留存于外部受控证据目录 `outputs/issue-1187-acceptance-c32057d26/`（按质量门规则不入库）。

## 1. 4 × 8 能力矩阵结果总览（16 / 32 `verified`，16 / 32 `declared`）

因每类数据库仍有 4 项依赖 HertzBeat v3 的能力保持 `declared`，4 类可新建数据库的行级 `state` 均保持 `declared`（不升标为 `verified`）。历史只读兼容类型（`mongodb`、`redis`、`elasticsearch`）保持 `unsupported` 且 `creatable: false`。

| `dbType` | `driver` | `connect` | `query` | `explain` | `writeApproval` | `metrics` | `health` | `alerts` | `reports` | 行级 `state` | 证据来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `mysql` | `mysql2` | `verified` | `verified` | `verified` | `verified` | `declared` | `declared` | `declared` | `declared` | `declared` | `c32057d26` 隔离 `mysql:8.4` 实测（6/6 PASS）+ `approval-service.mysql.test.ts`（7/7 PASS）+ 阶段 3（#1151 / PR #1153，13/13 PASS）+ 第 13 轮独立复核 |
| `postgresql` | `pg` | `verified` | `verified` | `verified` | `verified` | `declared` | `declared` | `declared` | `declared` | `declared` | `c32057d26` 隔离 `postgres:16-alpine` 实测（4/4 PASS）+ 阶段 3（#1151 / PR #1153，12/12 PASS）+ 第 13 轮独立复核 |
| `oracle` | `oracledb` | `verified` | `verified` | `verified` | `verified` | `declared` | `declared` | `declared` | `declared` | `declared` | 复用阶段 3 校验和证据（#1151 / PR #1153 `@cc0afea67` 11/11 PASS + 补充默认写入 `@4e183e4fc` 5/5 PASS），经代码与锁文件差异核对无变更 |
| `dameng` | `dmdb` | `verified` | `verified` | `verified` | `verified` | `declared` | `declared` | `declared` | `declared` | `declared` | `c32057d26` 隔离 `qinchz/dm8-arm64` 实测（4/4 PASS）+ 阶段 3（#1151 / PR #1153 `@cc0afea67` 9/9 PASS + 补充默认写入 `@4e183e4fc` 5/5 PASS） |

## 2. 本次 `c32057d26` 隔离实机验证（MySQL / PostgreSQL / Dameng）

使用全新隔离临时容器（随机临时密码、独立回环映射端口、独立迁移后的 `mysql:8.4` 平台库，全程未接触已有运行中容器或 `.env`），直接调用 Slide 生产模块（`dbConnection`、`MigrationRunner`、`instanceDatabaseService`、`databaseService.enableOnDemandConnections(createRegisteredInstanceLoader())`、`probeInstanceOnDemand`、`listDatabasesOnDemand`、`sqlExecutor`、`approvalService`、`schemaService`、`authorizeDatabaseTarget`、`isSqlWorkbenchWriteEnabled`、`evaluateSqlWritePolicy`、`DatabaseAuditLogStore`），并使用 `DOTENV_CONFIG_PATH=/dev/null` 与 `NODE_ENV=test` 运行。

共执行 **14 / 14 PASS**（平台库写入 `sql_execution_history` 12 条、`approval_requests` 9 条、`approval_events` 28 条；测试完成后所有临时容器与匿名卷已强制销毁确认清零）。

### 2.1 MySQL 8.4（`mysql:8.4`，`8.4.13`，`lower_case_table_names=0`）— 6 / 6 PASS

- **`connect`**：`createInstance` 默认拒绝裸回环（`DB_TARGET_ADDRESS_DENIED`）；`authorizeDatabaseTarget` 确认 `allowManagedLoopback: true` 仅在非生产放行、生产拒绝；`probeInstanceOnDemand` 连通并识别版本 `8.4.13`；`information_schema.PROCESSLIST` 前后均为 `0`，内存连接残留 `false`。
- **`query`**：`SELECT` 成功返回 1 行；`listDatabasesOnDemand` 同时识别大小写不同的双库；`getSchemaObjects` 识别 `tickets` 且可空列 `extra.nullable === true`；`schemaService.collectSchema` 采集 1 表 3 列。
- **`explain`**：`getExplainPlan` 含目标表 `tickets`；`getExplainPlanJson` 返回 `db_type: "mysql"` 且无错误；`DELETE` 被拒绝。
- **`writeApproval`**：`SLIDE_SQL_WORKBENCH_WRITE_DRIVERS` 未设置/空串/`mysql` 放行，`none`/`postgresql` 拒绝（`none` 时 `executePolicyAuthorizedWrite` 返回 `SQL_WORKBENCH_WRITE_DISABLED:mysql` 且 `SELECT` 仍成功）；`policy_low_risk`（`BOUNDED_SINGLE_INSERT`）写入并记录 `authorization_source: "policy_low_risk"`；跨大小写库名目标被拒绝（`SQL_TARGET_DATABASE_MISMATCH`）；人工审批 `UPDATE` 提交并执行成功（`executionState: "succeeded"`）；只读用户写入被拒（`INSTANCE_SCOPE_REVOKED`）；认领后 `onClaimed` 实时撤销权限阻止执行（`INSTANCE_SCOPE_REVOKED`，`executionState: "not_started"`）；独立见证连接核对目标表 2 行、大写对照库未变更、残留线程 `0`。
- **仓库既有集成测试**：`APPROVAL_TEST_MYSQL_*` 指向同一隔离 `mysql:8.4` 容器运行 `pnpm --filter slide-api exec vitest run src/approval-service.mysql.test.ts`，**7 / 7 PASS**（含 pre-151 升级与重放）。
- **版本与语义说明**：已实测版本为 `8.4.13`（MySQL 8.0 / 5.7 未纳入本批）。语句失败场景下 MySQL 执行器按保守策略返回 `executionState: "unknown"`（见证连接 0 行写入，详见阶段 3 证据 `13/13 PASS` 及 `KILL QUERY` / `max_execution_time` / >50 条幂等核实记录）。

### 2.2 PostgreSQL 16（`postgres:16-alpine`，`16.16`）— 4 / 4 PASS

- **`connect`**：`probeInstanceOnDemand` 连通并识别版本 `16.16`；`pg_stat_activity` 前后均为 `0`，内存连接残留 `false`。
- **`query`**：`SELECT` 成功返回 1 行；`listDatabasesOnDemand` 返回 `postgres`；`getSchemaObjects` 识别 `tickets` 且 `extra.nullable === true`；`schemaService.collectSchema` 成功采集。
- **`explain`**：`getExplainPlan` 含扫描节点；`getExplainPlanJson` 返回 `db_type: "postgresql"` 且无错误；跨库 `EXPLAIN` 被拒绝。
- **`writeApproval`**：`none` 拒绝（`SQL_WORKBENCH_WRITE_DISABLED:postgresql`）；2 段 `schema.table` 在显式指定 `target_database: "postgres"` 及省略 `target_database` 两种情况下均 `policy_low_risk` 成功；3 段 `other_db.schema.table` 被拒绝（`SQL_TARGET_DATABASE_MISMATCH`）；人工审批 `UPDATE` 成功；主键冲突返回确认回滚（`executionState: "rolled_back"`，`retryable: true`）；只读用户被拒（`INSTANCE_SCOPE_REVOKED`）；独立见证连接核对 3 行、残留会话 `0`。
- **既有可选集成测试说明（非本次引入）**：同步试跑历史 opt-in 测试 `src/sql-executor.pg-outcome.integration.test.ts`（`SLIDE_PG_OUTCOME_ACCEPTANCE=1`）结果为 **2 / 4 PASS、2 / 4 FAIL**。核对源码历史（`601cd2392`），`sql-executor.ts` 已将 `SET LOCAL search_path TO context.database` 替换为严格的 PostgreSQL 数据库固定校验（要求使用 `schema.table` 或角色 `search_path`），而该历史测试（最近提交 `814cf5e62`）仍传入 `database: schema` 并执行未限定表名 `INSERT INTO probe`。该测试位于本任务文件边界外，记录为待跟进 backlog，未在本 PR 修改；PostgreSQL 丢失 `COMMIT` 回执返回 `unknown` 与防重放已在阶段 3（`12/12 PASS`）及第 13 轮独立复核（`@cc0afea67`）中通过且 `sql-executor.ts` 自 `cc0afea67` 起零改动。

### 2.3 Dameng DM8（`qinchz/dm8-arm64:latest`，`Pack1` / `8.1.3.62`，`CASE_SENSITIVE=1`）— 4 / 4 PASS

使用仅授予 `RESOURCE, PUBLIC` 的非 DBA 测试账号验证：

- **`connect`**：`probeInstanceOnDemand` 连通并识别版本 `8.1.3.62`；`V$SESSIONS` 前后均为 `0`，内存连接残留 `false`。
- **`query`**：`SELECT` 成功返回 1 行；非 DBA `listDatabasesOnDemand`（5 个 Schema）、`getSchemaObjects`（`EXTRA.nullable === true`）、`schemaService.collectSchema`（1 表 3 列）均通过。
- **`explain`**：原生 DM8 `EXPLAIN` 在 `getExplainPlan` 与 `getExplainPlanJson`（`db_type: "dameng"`，无错误）均返回真实执行计划。
- **`writeApproval`**：`none` 拒绝（`SQL_WORKBENCH_WRITE_DISABLED:dameng`）；`policy_low_risk` `INSERT` 与人工审批 `UPDATE` 均成功；跨 Schema 被拒（`SQL_TARGET_DATABASE_MISMATCH`）；只读用户被拒（`INSTANCE_SCOPE_REVOKED`）；独立见证连接核对 2 行、残留会话 `0`。结合阶段 3（`9/9 PASS` + `5/5 PASS`）同时覆盖服务端 `sessionTimeout`（`-608`）超时取消、回滚失败连接隔离销毁（`DAMENG_SESSION_QUARANTINED`）与重复请求 409。

## 3. Oracle 复用阶段 3 证据核对（`cc0afea67` / `4e183e4fc` -> `c32057d26`）

本次未在本机启动已有已停止的 Oracle 容器，也未从零初始化 `amd64` 仿真 Oracle 镜像（且当前会话环境未配置宿主机 Oracle Instant Client）。按 `AGENTS.md` §5 与 `quality-gates.md` §5「复用与当前代码、配置和环境相符的证据」规则，对阶段 3 受控证据包执行了 `SHA256SUMS` 校验与提交区间差异核对：

- **校验和验证**：`outputs/stage3-reverify-fixes/SHA256SUMS`（含 `oracle11g-results.json`，**11 / 11 PASS**，0 缺陷）与 `outputs/stage3-final-default-write-4e183e4fc/SHA256SUMS`（含 `oracle11g-default-write-results.json`，**5 / 5 PASS**，0 缺陷、0 泄漏）全部 `OK`。
- **代码与依赖差异核对**：
  - `git diff 4e183e4fc..cc0afea67` 在 SQL / 审批 / 驱动路径无生产代码改动。
  - `git diff cc0afea67..c32057d26` 在 `sql*`、`approval*`、`schema*`、`query-analysis-routes.ts`、`audit/*`、`database-target-policy.ts`、`approval-execution-authorizer.ts`、`sql-target-binding.ts` 及 `pnpm-lock.yaml` 中的 `mysql2` / `pg` / `oracledb` / `dmdb` / `node-sql-parser` 版本均为 **0 行改动**。
  - `database-service.ts` 仅移动 1 处 `isManagedMysqlEndpoint` 导入并删除 1 行仅针对 `postgresql` 的 `!this.onDemandMode` 判断，不影响 Oracle。
  - `instance-database-service.ts` 新增迁移 188 的 `hertzbeat_*` 列、90 字节 UTF-8 数据库密码长度校验与统一绑定身份锁，并移除旧 `managedPostgresEnabled`/`managedMysql84Enabled` 分支，不改变 Oracle 驱动执行语义。
- **适用边界与未覆盖项**：已验证范围为 **Oracle `11.2.0.4.0` + `oracledb` Thick 模式 Instant Client `19.16.0.0.0`**（覆盖 `NJS-138` Thin 拦截、`connect`、`SELECT`/Schema、`DBMS_XPLAN.DISPLAY` 双路径、`policy_low_risk`/人工审批/默认用户 Schema 绑定、`callTimeout`/`connection.break()`、`ORA-02290` `rolled_back`、`ORA-01031` `not_executed`、默认开放与 `none`/`mysql` 收紧对照、0 `V$SESSION` 泄漏）。Oracle 11g 不支持 Thin 模式（`oracledb` 6.x 限制，Slide 已显式映射 `ORACLE_LEGACY_SERVER_REQUIRES_THICK_MODE`）；**Oracle 19c+ / 21c+（Thin/Thick）尚未实机验证**。

## 4. 保持 `declared` 的 16 项能力与后续关闭条件

| 能力 | 当前状态（4 库） | 保持 `declared` 的原因 |
| --- | --- | --- |
| `metrics` | `declared` | HertzBeat v3（PR #1177–#1183）已移除阶段 3 测试所依赖的旧版 `reader-server.ts` / `native-reader.ts` / `hertzbeat-viewer`，切换为进程内 `HertzBeatClient` / `createDirectHertzBeatReader`。本机 `127.0.0.1:1157` 需认证（`/api/monitors` 返回 `401`），本次会话未注入只读凭据，且不得改动既有监控任务或读取主工作树私有 `.env`/平台库。 |
| `health` | `declared` | v3 架构下 `databaseService.checkHealth()` 已无生产路由调用，实例健康与采集状态来自 HertzBeat `monitoringSummary()`、`consistencyChecker` 与 `readReportMonitoring(..., 'health')`，尚缺面向 4 类真实数据库的 v3 端到端实测记录。 |
| `alerts` | `declared` | 告警事件同步（`events-sync.ts`）与数据库持久化规则绑定（`hertzbeat.alert_rule_bindings`，PR #1183）已有单测与隔离 MySQL 测试，但尚缺针对 4 类真实数据库触发/恢复告警的 HertzBeat v3 实机端到端记录。 |
| `reports` | `declared` | `ReportService` 消费 `readReportMonitoring()` 与 `readDatabaseSnapshot(..., 'topsql')`，尚缺面向 4 类真实数据库的 HertzBeat v3 实机报告生成记录；另注意 `deploy/hertzbeat/` 当前仅提供 `mysql-8.4` 与 `postgresql` 的 `operational-snapshots.json` 补充模板（`oracle` 与 `dameng` 尚未提供）。 |

### 关闭 #1187 的剩余前置工作

1. 在受控隔离环境（独立 HertzBeat v3 实例 + 4 类真实数据库 + 显式授权凭据）下逐库完成 `metrics`、`health`、`alerts`、`reports` 的端到端验证并留存脱敏可复现证据，再分批将对应单元升标为 `verified`（或如实标为 `degraded`）。
2. 当具备可用 Oracle 19c+ 或配置好 Instant Client 的受控 Oracle 环境时，补充 `c32057d26` 之后的实时复测记录（含 Thin/Thick 版本边界）。
3. 待某类数据库的 8 项能力全部 `verified` 后，再将该行顶层 `state` 从 `declared` 升标为 `verified`；全部 32 项确认后再使用 `Closes #1187`。

## 5. 可复现静态与单测检查命令

```bash
pnpm --filter slide-api exec vitest run tests/adapter-capability-matrix.test.ts src/contracts/public-api.test.ts src/security/approval-execution-authorizer.test.ts src/instance-database-service.test.ts
pnpm --filter slide-api typecheck
pnpm --filter slide-frontend typecheck
pnpm contracts:check
pnpm qualification:matrix
pnpm exec oxlint apps/db-ops-api/src/adapters/capability-matrix.ts apps/db-ops-api/tests/adapter-capability-matrix.test.ts
pnpm ci:source-policy origin/main HEAD
node scripts/ci/check-secrets.mjs --base origin/main
```
