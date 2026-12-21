# 真实资源测试

## 选择并核对资源

默认自动测试使用合成夹具或临时容器，不读取宿主机私有环境。需要使用真实资源（数据库如 MySQL / PostgreSQL / Oracle / 达梦、受控 Linux VM、SNMP 模拟设备、HertzBeat 或真实模型）时，必须先取得当次任务授权，并按资源类型选用以下两种私有接入方式之一（详见[公开仓库安全与凭据门禁](public-repository-security.md#私有资源入口)）：

1. **本地交互真实验收**：由资源负责人当次私下提供仓库外私有资源记录或受限凭据文件，在本地内存中读取并连接。公开代码、文档、Issue、提交记录和日志中只写资源类型/逻辑名与脱敏结果，禁止写入私有文件路径、真实地址、账号、口令、私钥或 Webhook。
2. **显式 Manifest 自动化入口**：需要由脚本（如 `apps/db-ops-api/src/sql-executor.oracle-dml.integration.test.ts`）通过 `loadTestResource({ enabled: true, resource })` 读取私有配置时，按需在当次命令前注入仓库外 `0600` JSON 文件的绝对路径 `SLIDE_TEST_RESOURCE_MANIFEST`，可用以下命令做零网络可读性检查：

```bash
node scripts/qualification/test-resource-manifest.mjs --real --resource mysql-test
node scripts/qualification/test-resource-manifest.mjs --real --resource model-test
```

使用真实资源的基本边界：

- 缺少显式私有提供或未获授权时，直接说明缺口，不回退到默认账号、历史端点，也不扫描宿主机未授权目录。
- 平台库保持可用；验收测试优先使用独立临时平台库或专用只读/隔离验收账号，不改动长期保留的样本表与数据。需要写操作验证时，建立任务独占对象并在结束时只清理本任务对象。
- 连接 Linux VM 前核对目标身份与 SSH 主机公钥指纹；切换主机或容器时重新核对指纹。
- 网络设备与监控集成按本次验收约定选择受控 SNMP/SSH 端点、HertzBeat 实例或实机，兼容性结论须有对应实测证据。

## 调试真实 LLM

**单次真实 LLM 调试任务的对话最多 20 轮，不限 token。** 每向真实模型发起一次新提问或追问计一轮，同一任务跨父子任务、会话和工作树累计。例如，先问“哪台服务器触发了告警”，再追问“它最近一次采集何时成功”，共两轮。同一提问产生的工具调用和流式分片都属于这一轮。真实模型连通性测试发出的提示也计一轮。已发出的提问即使超时也计入总数，回执未知时不自动重发。第 20 轮可以完成，之后停止本次任务的模型对话。产品运行时沿用自身限制，历史专项脚本仅用于复核对应批次的证据。

真实模型配置由当次受控运行环境或私有配置提供（脚本入口可使用 `model-test`）。验证业务时，从该场景的实际入口核对绑定和默认模型，由现有场景路由解析。仅验证提供商是否连通时，使用配置页的连接测试或正式 `POST /api/llm/test`，沿用已授权的提供商配置，并指定要核对的模型。API Key 只在内存中使用。工具调用或流式输出须从对应业务场景验收。[场景路由](../../../apps/db-ops-api/src/llm/scene-routing.ts) · [连接测试路由](../../../apps/db-ops-api/src/llm/connection-test-routes.ts)
