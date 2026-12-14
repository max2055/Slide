# 全项目第一性原理重构进度与阶段门禁状态

- **主干基线**：PR [#1152](https://github.com/max2055/Slide/pull/1152) 已合并至 `main@4eb9e5d83`；阶段 2/3 缺陷修复与默认 SQL 写入授权分支 `fix/stage2-3-bugs-and-write-auth`
- **SQL 工作台写入策略**：全部 4 种已通过实机验证的可创建数据库驱动（`mysql`、`postgresql`、`oracle`、`dameng`）默认授权开放受控写入，不再依赖 `SLIDE_SQL_WORKBENCH_WRITE_DRIVERS` 环境变量手动逐项开启；被管数据库只读隔离在生产侧通过**只读数据库账号**从源头约束，并继续由 Slide RBAC（`instance_permissions: read-write`）、目标身份精确绑定、风险分级、人工审批流、实时撤权、幂等防重与审计回执全链路护航。非可创建遗留类型（`mongodb`、`redis`、`elasticsearch`）保持永久禁止；显式设置 `SLIDE_SQL_WORKBENCH_WRITE_DRIVERS`（如 `none`）仍可作为紧急收紧开关。
- **测试动作隔离**：`restart_demo_service` 保持 `NODE_ENV === 'test'` 限制
- **代码收敛口径（方案 §9.3 `loc.py`）**：自 `main@b7a7c3b5e` 的 `556,579` 行净收敛约 `25.5%`

## 分阶段跟踪单（GitHub Issues）

| 阶段 | 跟踪单 | 范围 | 当前状态 | 验收结论 |
|---|---|---|---|---|
| 阶段 1 | [#1149](https://github.com/max2055/Slide/issues/1149) | 主干合并前存量升级、正式迁移 CLI、业务级备份恢复、完整远端 CI（44/44）与桌面实页验收 | **已合并关闭** | PR [#1152](https://github.com/max2055/Slide/pull/1152) 已合并入 `main@4eb9e5d83`，全部远端 CI 与内置浏览器验收通过 |
| 阶段 2 | [#1150](https://github.com/max2055/Slide/issues/1150) | 真实模型 A–D 成组调查质量 `Q(B,T)`（E3，含 4A 无退化与 §3.1 红线）及独立系统度量 E1 / E5 | **已修复复验通过** | E1（SQL -53.3%、事务 -95.1%、FOR UPDATE -100%、锁等待 -91.5%、28/28 字节级等价）与 E5（热缓存 100%、SQL -96.7%、尾页同步不饿死）全部通过；E3 修复 `model-analysis.ts` 中文否定/多维基数/分号继承/epoch 时间戳/会话总计/锁图对象否定与 `executor.ts` 推理模型默认 `8192` 输出预算后，完成全部 A/B/C/D1/D2 真实 `deepseek-flash` 复验，严格 `modelAnalysis()` 与 §3.1 红线通过 |
| 阶段 3 | [#1151](https://github.com/max2055/Slide/issues/1151) | MySQL 8.4 / PostgreSQL 16 / Oracle 11g (Thick 19.16) / 达梦 DM8 按驱动实机验收，以及真实 HertzBeat、Linux SSH 与网络设备专项 | **四类 DB 驱动 + HertzBeat + Linux SSH 全部通过（华为 `10.12.1.1` 物理设备离线/无 SSH 凭据留档）** | 11 项首轮实机缺陷（`S3-ORA-01..05`、`S3-PG-01`、`S3-DM-01..04`、`S3-HB-01`）全部修复并在实机复验 0 缺陷通过（MySQL 13/13、PG 12/12、Oracle 11g Thick 11/11、达梦 DM8 9/9、HertzBeat/SSH/隔离策略 5/5，共 50/50）；华为 `10.12.1.1` 如实记录 SNMP/SSH 握手超时与无 SSH 凭据缺口 |

## 方案批次（1A–5C）实施与验收状态

| 批次 | 内容摘要 | 验收状态 |
|---|---|---|
| 1A / 1B | 调查与兼容基线夹具、冻结 `v1–v4` 边界 | **已验收**（#1149 + #1150） |
| 2A / 2B | HertzBeat 唯一监控真源、尾页游标、调查复测无自锁、恢复判据锁定与原子绑定（`186`/`187`）、跨 24h 历史窗口（`S3-HB-01`） | **已验收**（#1149 + #1150 E5 + #1151 真实 HertzBeat） |
| 3A / 3B | 按需短连接、SQL 目标精确绑定（含 MySQL 大小写敏感、PG 2/3 段区分、Oracle 默认用户 Schema 与 DDL 回执分类）、实时撤权、工作台回执生命周期、四类验证驱动默认开放受控写入 | **已验收**（#1149 + #1151 50/50 实机复验） |
| 3C / 4A | 调查 v5、确定性 MySQL 锁等待图、6,000 位置指标峰值 100% 命中、`model-analysis.ts` 严格核验修复与推理模型 `8192` 输出预算 | **已验收**（#1150 E3 真实 `deepseek-flash` A–D 复验） |
| 4B | 诊断并发与元数据/连接器缓存 | **已验收**（#1150 E1 / E5 独立系统实测） |
| 5A / 5B | 监控消费者迁完（含 14/28 天日周基线）、旧 V1/V2 清理、完整远端 CI（44/44）与全部浏览器分片 | **已验收**（#1149 + PR #1152） |
| 5C | 去除 `SessionManager` 磁盘写路径、有界 `InMemorySessionStore`、正式 `migrate:legacy-state` CLI、pre-185/185/186 升级与 `mysqldump` 备份恢复演练、退役 `ai_analysis`/`schema_snapshots` 写路由 | **已验收**（#1149 + PR #1152） |
