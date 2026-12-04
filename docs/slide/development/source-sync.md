# 源码同步、快照与版本访问规则

触发范围：源码同步服务、连接器、Git 网络与代理、源码扫描、快照/manifest、部署版本绑定及相关前端入口。根目录 [AGENTS.md](../../../AGENTS.md) 继续适用。

## 排查与可观测性

- 排查前按根规则核对运行进程、工作树和日志文件。
- 审计中心出现业务操作记录，说明请求已进入后端业务层；文本日志缺失时先核对日志来源、进程身份和 request ID，不能据此直接判断请求未到达。
- 同步服务的日志阶段依次为 `config → fetch → snapshot → manifest`。其中 Git 连接器单独记录 `fetch → commit → checkout → scan`：先拉取指定 ref，再解析和核对 Commit。按失败阶段、耗时和脱敏错误码定位问题。[同步服务](../../../apps/db-ops-api/src/platform/source-management-service.ts) · [Git 连接器](../../../apps/db-ops-api/src/platform/git-source-connector.ts)
- Git 代理由同步任务显式设置或清除，同时处理大小写环境变量和 Git config；重试前先验证配置的代理端口可达。
- 网络链路稳定后再启用 partial clone 等优化，不把性能优化当作网络故障修复。

## 凭据与扫描

- 同步 Token 默认仅用于当次请求。提交后清空输入，响应、日志和审计中不得回显令牌。不得把令牌写入 `.env`、Git、快照或文档。
- 管理员可在源码仓库设置中显式加密保存令牌，或选择在同步成功后保留。密文写入平台数据库，按提供方、Git 源站、仓库路径和 Git 用户绑定。仅同一绑定可留空复用，页面只显示保存状态。管理员可显式删除所存令牌，令牌能否继续使用取决于上游有效期与撤销状态。
- 正式同步入口对 GitHub、GitLab 均使用 Git 连接器。`SLIDE_SOURCE_ALLOW_UNSAFE` 是旧 GitHub API 连接器的开发验证开关，生产环境禁止启用。
- 安全扫描使用完整键名和词边界，误报与漏报均补充回归样本。manifest 的 `warnings` 记录已保留文件的提示，包括疑似敏感内容。`skippedFiles` 记录未纳入的条目，有跳过项时 `completeness` 为 `partial`。复核时区分两者，证据中只记录脱敏摘要。[快照实现](../../../apps/db-ops-api/src/platform/source-snapshot-service.ts)

## 真实验收

- **仓库同步**。涉及同步链路时，对选定的仓库和固定版本调用 `POST /api/platform/source/sync`，核对 200 和预期仓库 Commit。再调用 `GET /api/platform/source/manifest`，核对 200、`commitSha`、`releaseId` 与 `treeDigest`。用相同配置和版本再次同步并回读，核对快照标识及摘要一致。[正式路由](../../../apps/db-ops-api/src/platform/source-routes.ts)
- **部署版本绑定**。涉及绑定或其展示时，按实际部署记录核对 `verification`。仓库与部署的 Commit、树摘要一致且快照完整时，状态为 `deployment-verified`。部署信息缺失、Commit 或树摘要不符、快照不完整时，核对相应的 `repository-unbound` 与原因。报告分别记录仓库同步结果和部署核验结果。
- **源码访问**。修改读取权限、检索或模型访问时，从受影响的路由或工具核对实际读取结果及相关拒绝情形。模型读取还须符合仓库的 `allowModelContent` 配置。

按受影响的链路保存脱敏证据。健康检查、mock 和单元测试不能替代上述真实验收。环境受阻时记录具体未验证项。
