# 真实资源测试

## 选择并核对资源

真实验收从执行环境私下注入的 `SLIDE_TEST_RESOURCE_MANIFEST` 选择本次任务获准使用的逻辑资源。`slide-platform` 是平台库，`mysql-test`、`pg-test`、`oracle-test`、`dameng-test` 是独立验收库，`linux-test` 是受控 VM，`model-test` 提供模型测试配置。使用前向资源负责人登记任务占用，核对目标身份和状态。公开材料只写逻辑名和脱敏结果。私有引用的格式和文件权限见[凭据治理检查点](public-repository-security.md#私有资源入口)。

在仓库根目录执行以下命令可检查所选引用是否可读。实际验收另用项目驱动验证连接和业务结果。

```bash
node scripts/qualification/test-resource-manifest.mjs --real --resource mysql-test
node scripts/qualification/test-resource-manifest.mjs --real --resource model-test
```

- 默认测试收集使用隔离夹具。真实测试显式调用 `loadTestResource({ enabled: true, resource })`。缺少私有注入时，由资源负责人私下交接配置，避免回退到默认账号或历史端点。
- 平台库保持可用。测试库按需启停，按查询、管理或故障注入选择授权，建立任务独占的测试对象，结束时仅清理本任务对象。连接 VM 前重新核对 DHCP 租约和主机身份，换主机或容器时重新验证私有注入。
- 网络设备按本次验收约定选择受控 SNMP/SSH 端点、协议样本或实机。厂商兼容性结论须有相应实测证据。

## 调试真实 LLM

**单次真实 LLM 调试任务的对话最多 20 轮，不限 token。** 每向真实模型发起一次新提问或追问计一轮，同一任务跨父子任务、会话和工作树累计。例如，先问“哪台服务器触发了告警”，再追问“它最近一次采集何时成功”，共两轮。同一提问产生的工具调用和流式分片都属于这一轮。真实模型连通性测试发出的提示也计一轮。已发出的提问即使超时也计入总数，回执未知时不自动重发。第 20 轮可以完成，之后停止本次任务的模型对话。产品运行时沿用自身限制，历史专项脚本仅用于复核对应批次的证据。

通过 `model-test` 获取运行所需的配置引用。验证业务时，从该场景的实际入口核对绑定和默认模型，由现有场景路由解析。仅验证提供商是否连通时，使用配置页的连接测试或正式 `POST /api/llm/test`，沿用已授权的提供商配置，并指定要核对的模型。API Key 只在内存中使用。工具调用或流式输出须从对应业务场景验收。[场景路由](../../../apps/db-ops-api/src/llm/scene-routing.ts) · [连接测试路由](../../../apps/db-ops-api/src/llm/connection-test-routes.ts)
