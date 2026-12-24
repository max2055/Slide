---
name: check_health
description: 使用 Slide 实时资源与 HertzBeat 监控工具快速检查数据库实例健康状态、配置摘要与关键指标
metadata: {}
---

# Check Health

使用 Slide 当前注册的只读资源与 HertzBeat 监控工具，快速检查数据库实例的健康状态、基本配置与关键性能指标。

## Tool Flow

1. 调用 `list_resources` 或 `list_database_instances` 确认目标数据库实例的 `resourceId`（或 `instance_id`）、数据库类型与环境信息。
2. 调用 `get_instance_summary`（或 `query_metrics` 的 `mode='inventory'`）查看实例基础属性与监控绑定概况。
3. 先调用 `query_metrics` 并传入 `mode='discover'` 发现该实例在 HertzBeat 下实际可用的指标 ID；不要硬编码旧版指标名称。
4. 使用 `discover` 返回的 `metric_ids`（或省略 `metric_ids` 读取核心指标）调用 `query_metrics`（`mode='realtime'`）或 `get_resource_observations` 获取最新观测值与采样时间。
5. 调用 `list_active_alerts` 查看是否存在活跃告警；若发现异常或监控缺口，调用 `diagnose_resource` 或 `get_resource_observations` 获取更完整的只读观测证据。

## Evidence Rules

- 缺失、过期、`unknown` 或 `gap` 表示数据未知或不可用，必须明确标出采样时间与缺口原因，禁止将其推断为健康、正常或零值。
- 仅使用 `query_metrics(mode='discover')` 返回的真实指标 ID 与实测数值，不得虚构指标或阈值。

## Output Format

使用简洁清晰的中文 Markdown 回复，包含以下小节：

### 实例概览
- 实例名称、ID、数据库类型、地址与环境
- 当前监控覆盖状态与最新采样时间

### 关键监控观测
- 列出实际查询到的 HertzBeat 指标值、单位与异常项
- 标明任何数据缺失、过期或采集失败的缺口

### 活跃告警与下一步建议
- 汇总当前活跃告警（若无且采集正常则说明；若告警源不可用则标为未知）
- 给出低风险只读核查建议

## Completion

直接向运维人员输出上述中文 Markdown 健康检查结果；无需调用任何内部后台归档工具。
