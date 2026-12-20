# 数据库适配器能力矩阵分批验证记录（#1187）

- **跟踪单**：GitHub Issue #1187（Backlog #8，分批升标，`Refs #1187`）
- **验证基线**：
  - **批次 1（PR #1203，直连驱动 16/32）**：实机运行提交 `c32057d266ed88e086ab3087b40ff97fe45f8b55`（PR 分支快进至 `origin/main@9b0160006`）
  - **批次 2（PR #1212，2026-12-20，HertzBeat v3 监控能力 +13/32，累计 29/32）**：实机运行提交 `eeb4ddc823896a8800f6833b5ea963e5c89bf0fd`（分支变基至 `origin/main@9b72c9bde`，包含已合并的 PR #1210 与 PR #1211，其中 `native-display-catalog.ts` 与 `report-monitoring.ts` 已将 `oracle.performance.qps` 单位同步对齐为 `iops` 并附自动化测试覆盖）
  - **批次 3（2026-12-20，Oracle/Dameng 运行快照模板 + Oracle 告警闭环，+3/32，累计 32/32）**：基于 `origin/main@0a899f59bdaaef37a37c1fe75648e75d684e9485`，新增只读 `deploy/hertzbeat/oracle/operational-snapshots.json` 与 `deploy/hertzbeat/dm/operational-snapshots.json` 并内嵌至 `app-oracle.yml` / `app-dm.yml`，补齐 `native-display-catalog.ts` 与 `database-snapshots.ts` 支持并实机导入受控 HertzBeat 实例，完成 `(oracle, reports)`、`(dameng, reports)` 与 `(oracle, alerts)` 3 项剩余能力的真实全链路验收
- **执行日期**：批次 1 为 2026-12-19；批次 2 与批次 3 为 2026-12-20（UTC+8）
- **真实 LLM 调用轮次**：`0`（批次 1 注入 `globalThis.fetch` 拦截且禁用 LLM，实际拦截 `0` 次；批次 2 与批次 3 均使用 `LLM_ENABLED=false`，实际调用 `0` 次）
- **脱敏说明**：本文仅使用逻辑资源名（`mysql-test`、`pg-test`、`oracle-test`、`dameng-test`），不包含真实数据库凭据、账号、容器名、服务名、私有监听端口、夹具表名、既有监控/规则 ID、JWT 令牌、Webhook 地址、私有内网 IP 或开发者本机路径；批次 1 受控原始结果与 `SHA256SUMS` 留存于外部受控证据目录 `outputs/issue-1187-acceptance-c32057d26/`（按质量门规则不入库）。

## 1. 4 × 8 能力矩阵结果总览（32 / 32 `verified`，0 / 32 `declared`）

仅当某类数据库的全部 8 项能力均为 `verified` 时，其顶层行级 `state` 才升标为 `verified`：当前 `mysql`、`postgresql`、`oracle`、`dameng` 均已达到 **8 / 8 `verified`**（4 行行级 `state` 均为 `'verified'`，累计 **32 / 32 `verified`**）。历史只读兼容类型（`mongodb`、`redis`、`elasticsearch`）保持 `unsupported` 且 `creatable: false`。

| `dbType` | `driver` | `connect` | `query` | `explain` | `writeApproval` | `metrics` | `health` | `alerts` | `reports` | 行级 `state` | 证据来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `mysql` | `mysql2` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | 批次 1：`c32057d26` 隔离 `mysql:8.4`（8.4.13，6/6 PASS）+ `approval-service.mysql.test.ts`（7/7）+ 阶段 3（13/13）；批次 2：`eeb4ddc82` 真实 HertzBeat v3 全链路（12/12 组指标 + 历史 + 健康 + 真实告警同步与关联 + 4/4 类报表含 `slow_query`） |
| `postgresql` | `pg` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | 批次 1：`c32057d26` 隔离 `postgres:16-alpine`（16.16，4/4 PASS）+ 阶段 3（12/12）；批次 2：`eeb4ddc82` 真实 HertzBeat v3 全链路（18/18 组指标 + 历史 + 健康 + 真实触发/已恢复告警 + 4/4 类报表含 `slow_query`） |
| `oracle` | `oracledb` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | 批次 1：阶段 3 校验和证据（11.2.0.4.0 + Thick 19.16，11/11 + 5/5）；批次 2：`eeb4ddc82` 只读直连复测（Thick 19.19）+ 16/16 组指标、历史与健康；批次 3：`0a899f59b` 基线新增只读 `operational-snapshots.json`，实测 `/sessions`、`/topsql`（10 条 `sql_id` 指纹）、4/4 类报表含 `slow_query`（HTML/JSON 下载），及受控非飞书 `oracle.sessions.total` 告警 `firing` → `resolved`（`clear`）全闭环 |
| `dameng` | `dmdb` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | `verified` | 批次 1：`c32057d26` 隔离 DM8（8.1.3.62，4/4 PASS）+ 阶段 3（9/9 + 5/5）；批次 2：`eeb4ddc82` 只读直连复测 + 5/5 组指标、历史、健康与真实已恢复告警关联；批次 3：`0a899f59b` 基线新增只读 `operational-snapshots.json`，实测 `/sessions`、`/topsql`（10 条 MD5 语句指纹）及 4/4 类报表含 `slow_query`（HTML/JSON 下载） |

## 2. 批次 1：`c32057d26` 隔离实机验证（MySQL / PostgreSQL / Dameng 直连驱动）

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

## 4. 批次 2：`eeb4ddc82` 真实 HertzBeat v3 监控能力与实时只读复测（2026-12-20）

### 4.1 隔离运行环境与安全边界

- **临时平台库与 API**：启动全新隔离的临时 `mysql:8.4` 容器（随机临时口令、独立回环随机端口）与生产模式临时 Slide API（`NODE_ENV=production`、`DOTENV_CONFIG_PATH=/dev/null`、`LLM_ENABLED=false`、随机临时 `JWT_SECRET_KEY`/`ENCRYPTION_KEY`），通过正式接口 `POST /api/monitoring/hertzbeat/config/test`（`HTTP 200`，`ok: true`，`warehouseAvailable: true`）与 `PUT /api/monitoring/hertzbeat/config`（`HTTP 200`）接入受控真实 HertzBeat v3 实例（`apache-hertzbeat-1.9.1` + `2.0-SNAPSHOT`，已应用 `deploy/hertzbeat/define/app-*.yml`）。
- **零侵入既有资源**：未修改、暂停或删除既有 HertzBeat 监控任务、模板、告警定义或通知规则，未触发任何飞书通知。`mysql-test`、`pg-test`、`dameng-test` 对应的既有在线监控任务均以只读方式通过 `POST /api/monitoring/hertzbeat/adopt` 认领入临时平台库（显示主机采用 RFC 5737 TEST-NET-2 示例地址）。
- **Oracle 临时监控与清理**：因既有 `oracle-test` 监控任务处于 `down`，仅创建 1 个临时一次性 Oracle 监控任务指向受控的 `oracle-test` 实例，等待采集进入 `status=up` 且完成多组实时指标与 DuckDB 时序写入后，在 `finally` 中通过 `DELETE /api/monitors?ids=<id>` 删除（`HTTP 200, code=0`）并回查确认既有监控任务数量恢复原状、临时监控清零，临时 `mysql:8.4` 平台库容器已 `docker rm -f -v` 销毁确认清零。

### 4.2 四类数据库 HertzBeat v3 能力实测结果（+13 / 16 升标）

| 能力 | `mysql` | `postgresql` | `oracle` | `dameng` |
| --- | --- | --- | --- | --- |
| **`metrics`** | **PASS → `verified`**：`GET .../hertzbeat/metrics` `200`（12 可见组、2 核心指标），12/12 `latest-group` `available`，核心 `latest`（`threads.connected=1`, `threads.running=2`）与 `1h`/`1d` 历史（37/347 点）及原生历史（53 点）均 `available`；`/capacity`、`/sessions`、`/topsql`（5 条）、`/api/dashboard/capacity-trend`（13 点）全 `200` | **PASS → `verified`**：`GET .../hertzbeat/metrics` `200`（18 可见组、3 核心指标），18/18 `latest-group` `available`，核心 `latest`（`connections.total=6`、分库/分状态维度）与 `1h`/`1d` 历史（28–56 点）及原生历史（41 点）均 `available`；`/capacity`、`/sessions`、`/topsql`（5 条）、`/api/dashboard/capacity-trend`（2 点）全 `200` | **PASS → `verified`**：`GET .../hertzbeat/metrics` `200`（16 可见组、2 核心指标），16/16 `latest-group` `available`（含 `basic` 版本 `11.2.0.4.0`、`tablespace` 6 个数据文件、`percentage`、`performance`、`cache_hit_ratio`、`instance_uptime`），核心 `latest`（`sessions.total=23`, `processes.total=26`）与 `1h`/`1d` 历史及原生历史均 `available`；`/capacity` 与 `/api/dashboard/capacity-trend` 全 `200`（注：`/sessions` 与 `/topsql` 按设计返回 `503 SOURCE_NOT_COLLECTED`） | **PASS → `verified`**：`GET .../hertzbeat/metrics` `200`（5 可见组、3 核心指标），5/5 `latest-group` `available`，核心 `latest`（`instance.state=OPEN`, `threads.sql=2`, `threads.io=16`）与 `1h`/`1d` 历史（35 点）及原生历史（54 点）均 `available`；`/capacity` 与 `/api/dashboard/capacity-trend`（2 点）全 `200`（注：`/sessions` 与 `/topsql` 按设计返回 `503 SOURCE_NOT_COLLECTED`） |
| **`health`** | **PASS → `verified`**：`POST /api/resources/instance/hertzbeat/monitoring-summary` 返回 `task: "up"`, `sample: "fresh"`；`GET /api/health/overview`、`consistency`、`readiness` 均 `200`，`truth.overall: "healthy"`（4/4） | **PASS → `verified`**：同左，`monitoring-summary` `task: "up"`, `sample: "fresh"`，`ConsistencyChecker` 4/4 `healthy` / `metrics_freshness: pass` | **PASS → `verified`**：同左，临时监控就绪后 `monitoring-summary` `task: "up"`, `sample: "fresh"`，`ConsistencyChecker` `managedAvailability` 与 `dataFreshness` 均为 `4/4 healthy`，`metrics_freshness: pass` | **PASS → `verified`**：同左，`monitoring-summary` `task: "up"`, `sample: "fresh"`，`ConsistencyChecker` 4/4 `healthy` / `metrics_freshness: pass` |
| **`alerts`** | **PASS → `verified`**：`PUT /api/monitoring/hertzbeat/alert-rule-bindings` 绑定既有 `mysql.availability` 规则，`assertAlertRule` 校验通过（含 `app=mysql` `basic` priority 0 JDBC 校验）；`events-sync` 同步完成（`fresh`/`complete`），`GET /api/monitoring/hertzbeat/events` 与按资源时间窗查询关联到真实 `firing` `critical` 告警及聚合组，详情接口 `200`，`monitoring-summary` 准确区分 `firing`（异常对照目标）与 `clear`（健康实例） | **PASS → `verified`**：绑定既有 `postgresql.connections.total`、`postgresql.connections.by-state`、`postgresql.availability` 3 条规则，`assertAlertRule` 全通过；同步并关联到 **3 条真实告警**（同时覆盖 `firing` 与 `resolved` 两种生命周期）及对应聚合组，`monitoring-summary` 返回 `alert: "firing"` | **保持 `declared`**：`PUT .../alert-rule-bindings` 校验通过 `oracle.availability` 与 `oracle.sessions.total`；`assertAlertRule` 针对既有禁用 `oracle.availability` 规则及 `oracle` 模板 priority 0 JDBC 校验通过；同步完成后 `monitoring-summary` 返回 `alert: "clear"`。但该 HertzBeat 实例上 **不存在任何真实 Oracle 告警事件（0 条触发/恢复记录）**，遵循不改动既有规则与不注入持久化污染事件的边界，尚未完成 Oracle 真实告警事件关联闭环 | **PASS → `verified`**：绑定既有 `dm.availability` 规则，`assertAlertRule` 校验通过（含 `app=dm` `basic` priority 0 JDBC 校验）；`events-sync` 同步并关联到 **1 条真实已恢复（`resolved`）`critical` 告警**（含 `startedAt` 与 `endedAt`）及对应聚合组，`monitoring-summary` 返回 `alert: "clear"` |
| **`reports`** | **PASS → `verified`**：`POST /api/reports/generate` 全部 4 类报表（`health` / `performance` / `capacity` / `slow_query`）均 `200 completed` 且 HTML/JSON 下载正常；前 3 类 `monitoring.status: "available"`（样本全齐），`slow_query` `slowQueriesCount: 10`, `readIssue: null` | **PASS → `verified`**：全部 4 类报表（`health` / `performance` / `capacity` / `slow_query`）均 `200 completed` 且 HTML/JSON 下载正常；前 3 类 `monitoring.status: "available"`（样本全齐），`slow_query` `slowQueriesCount: 10`, `readIssue: null` | **保持 `declared`**：3/4 类报表（`health`、`performance`、`capacity`）均 `200 completed` 且 `monitoring.status: "available"`（HTML/JSON 下载正常；`origin/main@9b72c9bde` 已通过合并的 PR #1210 将 `native-display-catalog.ts` 与 `report-monitoring.ts` 中 `oracle.performance.qps` 单位同步对齐为 `iops`）；第 4 类 **`slow_query`** 因缺少 `oracle` `operational-snapshots.json`（`workload_rank` 采集组）返回 `slowQueriesCount: null`, `readIssue: "SOURCE_NOT_COLLECTED"` | **保持 `declared`**：3/4 类报表（`health`、`performance`、`capacity`）均 `200 completed` 且 `monitoring.status: "available"`（HTML/JSON 下载正常）；但第 4 类 **`slow_query`** 因缺少 `dm` `operational-snapshots.json`（`workload_rank` 采集组）返回 `slowQueriesCount: null`, `readIssue: "SOURCE_NOT_COLLECTED"` |

### 4.3 `eeb4ddc82` 实时只读直连复测（`oracle-test` + `dameng-test`）

在不改动任何受控只读验收夹具表的前提下，基于当前代码 `eeb4ddc82` 补充了直连只读验证（原有 16/32 直连能力均保持 `verified`）：

- **`oracle-test`（Oracle `11.2.0.4.0`）**：
  - 宿主机 macOS 本机 Instant Client `19.16` 为 `x86_64` 架构，与 `arm64` Node 进程加载不匹配（Slide 按预期映射为 `ORACLE_THICK_MODE_UNAVAILABLE` / `DPI-1047`）。
  - 使用具备 Linux `arm64` Oracle Instant Client `19.19.0.0.0` 的只读容器环境运行当前工作树生产模块（`oracle-client.ts`、`database-service.ts`、`sql-executor.ts`）：Thick `19.19.0.0.0`（`supportsCallTimeout: true`）成功连接 `oracle-test`（版本 `11.2.0.4.0`），`SELECT 1 FROM DUAL` 与受控只读验收夹具表查询、`getExplainPlan` / `getExplainPlanJson`（`DBMS_XPLAN.DISPLAY`）、`listDatabases` 与 `getSchemaObjects` 全部通过，释放后无内存连接残留。
- **`dameng-test`（Dameng DM8 `8.1.3.62`）**：
  - 当前工作树直接通过 `dmdb` 面向 `dameng-test` 执行只读验证：`detectVersion` 返回 `8.1.3.62`，`SELECT 1 FROM DUAL` 与受控只读验收夹具表查询、`getExplainPlan` / `getExplainPlanJson`（`db_type: "dameng"`）、`listDatabases` 与 `getSchemaObjects` 全部通过，释放后无内存连接残留。

## 5. 批次 3：Oracle / Dameng 运行快照模板与 Oracle 告警闭环（+3 / 32 → 32 / 32 `verified`）

### 5.1 模板与快照能力补齐

- **只读运行快照规范**：新增 `deploy/hertzbeat/oracle/operational-snapshots.json`（基于 `v$session` 与 `v$sqlstats` 采集 `session_snapshot` 与 `workload_rank`，使用 13 位小写 `sql_id` 指纹、不采集原始 SQL 文本、`ROWNUM <= 25` / `ROWNUM <= 10` 有界返回、含 `'none'` 空哨兵）与 `deploy/hertzbeat/dm/operational-snapshots.json`（基于 `V$SESSIONS`、`V$TRXWAIT` 与 `V$SQL_HISTORY` 采集 `session_snapshot` 与 `workload_rank`，使用 32 位十六进制 MD5 指纹、不采集原始 SQL 文本、以当前会话同源时钟计算持续时长、`LIMIT 25` / `LIMIT 10` 有界返回、在 `ENABLE_MONITOR=0` 时输出 `'unavailable'` 哨兵）。
- **版本化模板与静态目录**：将上述 `session_snapshot`（priority `92`）与 `workload_rank`（priority `93`）内嵌至 `deploy/hertzbeat/define/app-oracle.yml` 与 `deploy/hertzbeat/define/app-dm.yml`，并在 `native-display-catalog.ts` 为 `oracle` 与 `dm` 接入 `operationalSnapshotGroups`，同时在 `database-snapshots.ts` 中对 Oracle SQL `NULL` 空字符串字段做安全归一化并放行 Oracle 13 位 `sql_id` 与达梦 32 位十六进制 MD5 语句指纹（继续拒绝任意原始 SQL 文本）。
- **实机导入与隔离采集验证**：先备份既有运行模板，再通过 `PUT /api/apps/define/yml` 将更新后的 `app-oracle.yml` 与 `app-dm.yml` 导入受控真实 HertzBeat 实例（均返回 `HTTP 200 / code: 0`）。既有 `oracle-test` 与 `dameng-test` 监控任务均保持 `status=up`，完整采集周期内 `session_snapshot`（Oracle 4ms、Dameng 15ms）与 `workload_rank`（Oracle 9ms、Dameng 17ms）均成功入库。

### 5.2 剩余 3 项能力实机验收结果（+3 / 32 升标）

使用全新隔离临时 `mysql:8.4` 平台库与生产模式临时 Slide API（`NODE_ENV=production`、`DOTENV_CONFIG_PATH=/dev/null`、`LLM_ENABLED=false`），以只读方式将 `oracle-test` 与 `dameng-test` 在线监控任务认领入临时平台库（显示主机采用 RFC 5737 TEST-NET-2 示例地址）：

| `(dbType, capability)` | 实机验收结果 | 关键证据 |
| --- | --- | --- |
| `(oracle, reports)` | **PASS → `verified`** | `GET /api/database/instances/:id/sessions` 返回 `200`（`x-slide-query-source: monitoring-oracle`）；`GET /api/database/instances/:id/topsql` 返回 `200`（10 条真实 Oracle `sql_id` 指纹记录，按累计耗时降序，无原始 SQL 文本）；`GET /api/resources/instance/:id/hertzbeat/metrics` 仍隐藏 `session-snapshot` 与 `workload-rank`（16 个可见组），直探返回 `400 HERTZBEAT_METRIC_UNAVAILABLE`；`POST /api/reports/generate` 全部 4 类报表（`health`、`performance`、`capacity` 均 `monitoring.status: "available"`，`slow_query` `read_issue: null` 且 `slow_queries_count: 10`）均 `200 completed` 且 HTML/JSON 下载正常。 |
| `(dameng, reports)` | **PASS → `verified`** | `GET /api/database/instances/:id/sessions` 返回 `200`（`x-slide-query-source: monitoring-dm`）；`GET /api/database/instances/:id/topsql` 返回 `200`（10 条真实 DM8 MD5 语句指纹记录，按累计耗时降序，无原始 SQL 文本）；`GET /api/resources/instance/:id/hertzbeat/metrics` 仍隐藏 `session-snapshot` 与 `workload-rank`（5 个可见组），直探返回 `400 HERTZBEAT_METRIC_UNAVAILABLE`；`POST /api/reports/generate` 全部 4 类报表（`health`、`performance`、`capacity` 均 `monitoring.status: "available"`，`slow_query` `read_issue: null` 且 `slow_queries_count: 10`）均 `200 completed` 且 HTML/JSON 下载正常。 |
| `(oracle, alerts)` | **PASS → `verified`** | 核对既有通知策略仅匹配特定值班标签且 `filterAll=false` 后，为 `oracle-test` 监控任务创建 1 条不带值班通知标签的临时 `oracle.sessions.total`（`total_sessions.count > 0`）告警规则，通过 `PUT /api/monitoring/hertzbeat/alert-rule-bindings` 绑定并经 `assertAlertRule` 与动态事件同步校验：实时捕获 `firing` 告警，验证 `GET /api/monitoring/hertzbeat/events`（`upstreamStatus: "fresh"`、`scanStatus: "complete"`）、告警详情 `200`、聚合组详情 `200`、按资源时间窗查询（`200, total=1`）及 `POST /api/resources/instance/hertzbeat/monitoring-summary` 返回 `alert: "firing"`；随后调高阈值等待真实恢复，验证告警详情转为 `resolved`（含 `endedAt`）且 `monitoring-summary` 恢复 `alert: "clear"`。全程确认 **0 条飞书通知发送**，结束后在 `finally` 中删除临时告警规则并清理测试产生的临时告警组，HertzBeat 告警规则数、通知策略数与历史告警记录数恢复原状，临时 `mysql:8.4` 容器已 `docker rm -f -v` 销毁清零。 |

### 5.3 适用边界与说明

- 当前 4 类可新建数据库（`mysql`、`postgresql`、`oracle`、`dameng`）全部 **32 / 32** 能力单元格已实机验证通过并升标为 `verified`，历史只读兼容类型（`mongodb`、`redis`、`elasticsearch`）保持 `unsupported` 且 `creatable: false`。
- Oracle 已验证版本边界仍为 **Oracle 11.2.0.4.0（`oracledb` Thick 模式）**；11g Thin 模式受驱动限制保持显式拦截，Oracle 19c+ / 21c+ 实机验证仍另案跟踪。

## 6. 可复现静态与单测检查命令

```bash
pnpm --filter slide-api exec vitest run tests/adapter-capability-matrix.test.ts src/monitoring/hertzbeat/define-templates.test.ts src/monitoring/hertzbeat/internal-reads.test.ts src/monitoring/hertzbeat/direct-reader.test.ts src/instance-query-routes.test.ts src/contracts/public-api.test.ts
pnpm --filter slide-api typecheck
pnpm --filter slide-frontend typecheck
pnpm contracts:check
pnpm qualification:matrix
pnpm exec oxlint apps/db-ops-api/src/adapters/capability-matrix.ts apps/db-ops-api/tests/adapter-capability-matrix.test.ts apps/db-ops-api/src/monitoring/hertzbeat/database-snapshots.ts apps/db-ops-api/src/monitoring/hertzbeat/native-display-catalog.ts apps/db-ops-api/src/monitoring/hertzbeat/define-templates.test.ts apps/db-ops-api/src/monitoring/hertzbeat/internal-reads.test.ts
pnpm ci:source-policy origin/main HEAD
node scripts/ci/check-secrets.mjs --base origin/main
```
