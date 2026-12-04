# Slide 插件架构与渐进迁移方案

建议把 Slide 改造成**按发布清单装配的模块化单体**。产品团队用插件交付业务能力，同一份清单驱动 API、Agent 和浏览器。宿主负责身份、授权、生命周期和数据恢复。第一期以“问题反馈”跑通跨层装配，第二期用已有 MySQL 监控指标验证模板、真实采集和版本绑定。两个试点都通过，再逐域迁移。

**判断改造是否值得的标准**是接入第二个同类能力时，开发者只需提交实现、受审声明和一条发行清单记录，原有宿主启动函数、页面分支和 Agent 装载器均无需增加业务名称。接入新特权仍需单独修改平台授权策略并通过复核，这是刻意保留的成本。

分析基线为 2026-11-29 的本地主工作树，HEAD 为 `a9ca6b27c84165dba15a021d7c4d654956a77633`，其中前端渲染与指标注册等文件有在途修改。下列本地链接指向工作树，行号辅以符号名。上游资料固定到 DeepSeek Harness 提交 `841f76d3c51966375ebed9b25512ebce4ac02079`。以下接口、目录和里程碑均为提案。

## 1. 从 DeepSeek Harness 具体借什么

| 上游源码中的机制 | 在 Slide 中的取舍 |
|---|---|
| Cordis 让服务声明依赖。profile 选择 bundle，bundle 的配置行有稳定 ID；服务是否就绪决定激活，配置文件的书写顺序不表示启动先后。[架构说明](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/architecture.md) · [基础 bundle](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/bundle/base/cordis.patch.yml) | 采用稳定 ID、显式依赖、可打印的最终配置。Slide 首版只提供默认完整发行配置和测试配置。部署方可从随包受审的插件中选择启用集合，配置只含数据。 |
| 工具注册返回仅撤销本次注册的 disposer，作用域持有注册资源；同一作用域的重名可以报错。[工具注册契约](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/tools/src/registry.ts) · [注册与作用域实现](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/tools/src/index.ts) | 每项贡献记录所有者，计时器、订阅、任务和连接要有明确清理方。Fastify 路由在启动时挂载，切换进程版本通过排空和重启完成。资源回收与数据库回滚是两件事。 |
| `ToolStep.capture()` 固定一次模型决策所见的工具定义，`declares()` 比对定义身份，工具撤回后可拒绝尚未开始的调用。[ToolStep 源码](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/core/tools/src/step.ts) | 固定本次调用的工具名、版本和实现身份，执行前仍检查当前启用状态、Actor 和资源权限。恢复历史记录时可以解释当时用的版本，同名新版不能承接旧批准。 |
| 模型适配、session 和 agent loop 都可由配置组合，持久 session 事件与运行中的观察事件有明确区分。[核心包与事件语义](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/docs/architecture.md#core-packages) | 对外先开放工具、模型协议、业务页面和域服务等明确贡献点。运维写入、审批、模型调用预算、持久审计和恢复由相应权威服务裁决。观察插件可接收脱敏的已提交事实，不能靠监听顺序决定业务结果。 |

**框架选择。** 首版用 TypeScript 类型、确定性的启动清单和 Fastify 现有封装即可完成。只用 Fastify 插件解决不了 Vite 视图、Agent 工具和独立 Worker 的一致装配。直接把全仓切到 Cordis，又会同时引入第二套宿主生命周期，需要证明它与现有租约恢复、会话和浏览器构建能配合。将来出现真实的运行时依赖重绑定或多种部署组合需求时，可用同一套试点验收对比 Cordis 与当前装配器；不把采用上游框架设为立项前提。

## 2. 代码已经有哪些边界

| 范围 | 当前调用路径或代码事实 | 对改造的直接影响 |
|---|---|---|
| API 和启动 | 5,382 行的 `server.ts` 同时含 MySQL 迁移、认证、直接注册的路由、Fastify 子作用域和后台装配。已有 `createOperationsComposition()` 可以借鉴。[迁移与启动](../../../apps/db-ops-api/server.ts#L270) · [路由注册位置](../../../apps/db-ops-api/server.ts#L485) · [业务装配函数](../../../apps/db-ops-api/src/operations/composition.ts#L65) | 从一个 `registerXxxRoutes` 调用替换起。逐步给模块显式传依赖，避免一次搬动整份启动文件、改变 hook 的作用范围。 |
| Agent 工具 | `loadPlatformTools()` 扫描两个随包目录，同时加载 index、显式模块和有注册副作用的模块，再校验工具安全目录。业务 `ToolCatalog.register()` 重名告警并跳过，core 的 `ToolRegistry.register()` 会覆盖同名值。Actor 和 Cron 又各自构造受限工具集。[装载](../../../apps/db-ops-api/src/adapter/get-agent-engine.ts#L70) · [业务目录](../../../apps/db-ops-api/src/tools/catalog.ts#L67) · [core 注册](../../../packages/agent-core/src/tool-registry.ts#L20) · [Cron](../../../apps/db-ops-api/src/adapter/get-agent-engine.ts#L171) | 发布装配层先判所有者和冲突，再向现有注册表提供唯一实现。已迁移工具须同时退出旧扫描、旧索引和显式装载路径；跨插件重复注册直接使候选启动失败。 |
| Agent 运行时与模型 | HTTP 聊天经 `getAgentEngine()` 到自管 WebSocket 的 `DirectAdapter` 和 `@slide/agent-core`。接口 `IAgentEngine.chat` 声明三参，实际 HTTP 调用经 `as any` 传 Actor 和运行标识。模型先走场景解析，再走 Provider 工厂。[聊天调用](../../../apps/db-ops-api/src/chat-handler.ts#L88) · [接口](../../../apps/db-ops-api/src/adapter/types.ts#L187) · [工厂](../../../apps/db-ops-api/src/adapter/get-agent-engine.ts#L313) · [模型选择](../../../apps/db-ops-api/src/llm/scene-routing.ts#L25) · [Provider 创建](../../../apps/db-ops-api/src/adapter/llm-provider-factory.ts#L64) | 保留真实入口和现有流协议。新增兼容模型继续使用配置；新模型协议才需要适配器。要替换 loop，先使 Actor、取消、恢复标识和流式结果成为类型可验证的正式契约。 |
| Skill 与扩展管理 | 运行时 loader 校验 Skill 来源与摘要，再按启用状态和 Agent 范围过滤。管理服务中的 `agent_extensions` 允许 tool/skill 声明，拒绝工具 handler/code，发布写数据库状态。两者有独立装配路径。[Skill 来源](../../../apps/db-ops-api/src/skills/loader.ts#L154) · [运行策略](../../../apps/db-ops-api/src/skills/runtime-policy.ts#L16) · [声明校验](../../../apps/db-ops-api/src/agent-management-service.ts#L74) · [发布状态](../../../apps/db-ops-api/src/agent-management-service.ts#L226) | 已发布的声明、可加载的构件、实际生效的插件分开记录。现有进程内 Skill 启停开关也不能代表一个集群已切换。 |
| 资源、引擎和采集 | 矩阵将 MySQL、PostgreSQL、Oracle、达梦列为可创建、能力已声明；MongoDB、Redis、Elasticsearch 当前为 unsupported。资源级 verified 有证据和有效期。建连、SQL 执行、前端默认端口和方言仍各有引擎分支。[引擎矩阵](../../../apps/db-ops-api/src/adapters/capability-matrix.ts#L6) · [资源证据](../../../apps/db-ops-api/src/resources/capability-service.ts#L47) · [数据库连接](../../../apps/db-ops-api/src/database-service.ts#L248) · [前端实例表单](../../../frontend/src/app/ui/views/instances-db.ts#L1332) · [SQL 控制台](../../../frontend/src/app/ui/views/sql-console.ts#L954) | 分别描述 connect、只读 query、explain、metrics、写执行。展示条件为实现、部署配置、当前资源证据及用户授权的交集；安装插件不会自动产生实测证据。 |
| 指标包与执行 | `createConfigurationRegistry()` 显式拼接实现和 release。现有 `PackageRegistry` 已校验 digest、依赖与字段映射，按 id/version/digest 查包。固定实现才可到达 SQL/SSH/SNMP 传输。模板 UI 已读取能力候选。[装配列表](../../../apps/db-ops-api/src/metrics/config/registry.ts#L10) · [包注册与固定版本](../../../apps/db-ops-api/src/metrics/packages/model.ts#L72) · [传输边界](../../../apps/db-ops-api/src/metrics/packages/adapters.ts#L149) · [模板 UI](../../../frontend/src/app/ui/components/template-library.ts#L277) | 插件把实现规格和带内容摘要的 release 交给原 registry。继续使用该域的版本、单位、质量、历史绑定和调度校验，避免建立第二套指标系统。 |
| 作业与数据 | API 进程初始化、租约持有者启动、旧任务排空各有入口。作业按 type 在 `JobRegistry` 分发，心跳和完成受 fencing token 限制。行动执行还有独立进程。MySQL 迁移由单一账本和锁执行。[API 初始化](../../../apps/db-ops-api/server.ts#L384) · [租约启动](../../../apps/db-ops-api/server.ts#L5203) · [排空](../../../apps/db-ops-api/server.ts#L320) · [作业表](../../../apps/db-ops-api/src/workflows/job-registry.ts#L6) · [心跳与完成](../../../apps/db-ops-api/src/workflows/worker-runtime.ts#L280) · [独立进程](../../../apps/db-ops-api/src/operations/actions/worker-main.ts#L12) · [迁移执行](../../../apps/db-ops-api/src/migrations/runner.ts#L163) | `api`、`leader`、独立 action worker 必须按角色使用同一发行清单。HTTP 注册可在每个 API 进程进行，具有外部副作用的消费仍按原归属运行。 |
| 前端与契约 | 菜单组、Tab 联合、路径映射、默认首页和权限在导航文件维护；懒加载与页面渲染另有两处，设置页还有自己的路由。当前重页面加载在最终权限渲染判断前。公开契约脚本生成 OpenAPI 和前端类型。[导航](../../../frontend/src/app/ui/navigation.ts#L25) · [懒加载](../../../frontend/src/app/ui/app-render.ts#L225) · [设置路由](../../../frontend/src/app/ui/settings-navigation.ts#L135) · [契约生成](../../../apps/db-ops-api/src/contracts/generate-public-api.ts) | 每项页面贡献一次声明路径、菜单位置、授权要求和本地 loader。宿主统一解析 URL 与权限，结合服务端实际装配后再加载。契约片段仍走原生成入口。 |

## 3. 建议的宿主和插件契约

首期只新增解决首个切片所需的三类贡献，即 HTTP 路由、Agent 工具、Web 页面。插件可以只实现其中一种。第二期才给已有指标 registry 增加适配入口。以下为建议目录，首个插件的后端和前端实现仍放在各自应用内，避免新包反向依赖 `apps/db-ops-api/src`。

```text
packages/plugin-contracts/                  浏览器和 Node 均可引用的纯类型与清单校验
apps/db-ops-api/src/plugins/host.ts         解析清单，校验依赖，按角色装配
apps/db-ops-api/src/plugins/builtins.ts     受审的一方 Node 入口，静态 import
apps/db-ops-api/src/plugins/feedback/       反馈的后端装配函数和工具工厂
frontend/src/app/ui/plugins/builtins.ts     同源 Vite 懒加载入口
frontend/src/app/ui/plugins/feedback.ts     贡献既有反馈视图与导航信息
distribution/profiles/full.json            受审默认配置，列出插件 ID
distribution/plugin-lock.json              构建生成，API、Worker 和 Web 共用版本身份
```

**最小接口示意。** `manifest` 可序列化，无实现路径执行权。Node 与浏览器分别导入本端的代码。下面的 `feedbackRoutes`、`feedbackTool`、`feedbackPage` 是随发行构建的入口键，宿主按白名单绑定；入口键拼写错误在构建或启动预检暴露。

```ts
interface PluginManifestV1 {
  id: string
  version: string
  hostApi: 1
  requires: readonly { service: string; major: number }[]
  provides: readonly { service: string; major: number }[]
  entries: {
    http?: string
    tools?: string
    web?: string
  }
}

const feedback = {
  id: 'slide.feedback',
  version: '1.0.0',
  hostApi: 1,
  requires: [
    { service: 'host.actor', major: 1 },
    { service: 'host.domainStorage', major: 1 }
  ],
  provides: [],
  entries: { http: 'feedbackRoutes', tools: 'feedbackTool', web: 'feedbackPage' }
} satisfies PluginManifestV1
```

现有代码可以用这样的后端桥接函数接入。下面的类型和函数名沿用反馈模块现有签名，`bindFeedback` 为拟新增函数。宿主依发行声明为该域构造 service，组装函数返回路由安装器和工具定义，安装动作由宿主在校验后执行。

```ts
function bindFeedback(service: FeedbackService) {
  return {
    mountHttp(app: FastifyInstance, verify: preHandlerHookHandler) {
      return registerFeedbackRoutes(app, verify, service)
    },
    tools: [createRecordFeedbackTool(service)]
  }
}
```

在构建时分别把 Node 入口键解析到这个函数，把 `feedbackPage` 解析到一个静态 `import('./views/feedback-page.ts')` 对应的本地模块。实际相对路径由入口文件所在目录决定。宿主分开消费 `mountHttp` 和 `tools`，后者进入 `createActorBoundToolRegistry` 的策略包装。Web 模块只依赖前端的 API 客户端与共享组件。

```mermaid
flowchart TB
    P["发行清单 + 部署配置"] --> H["预检依赖、版本和所有者"]
    H --> A["API 进程"]
    H --> W["持租约的调度器 / 对应独立 Worker"]
    H --> V["当前可用页面清单"]
    V --> L["Lit 壳层 · 现有用户权限 · 本地 loader"]
    L --> A
    A --> F["反馈路由"]
    A --> G["DirectAdapter · Actor 工具策略"]
    G --> T["slide_record_feedback"]
    T --> S["FeedbackService"]
    F --> S
    S --> D["problem_feedback"]
```

| 决定 | 实施约定 |
|---|---|
| 谁可以注册什么 | 用发行方维护的所有权表限定插件可注册的服务、HTTP method/path、工具名、前端 tab/path 和使用的宿主服务。迁移已有名字时显式转移所有者，包括历史别名。清单声明是申请，授权来自宿主。 |
| 如何注入服务 | 反馈模块的可信装配函数构造一次 `FeedbackService`，向路由传其 CRUD 接口，向工具只传 `Pick<FeedbackService,'create'>`。插件内部可持有该域专用存储适配器。通用插件上下文只含需要的窄接口；原始连接池、明文 Key、JWT 签发器和无限制 Fastify 实例不属于通用 SDK。可信桥接代码可在受控 Fastify 子作用域复用原 route registrar。 |
| 如何解析与诊断 | 由构建锁定插件精确版本、实现构件摘要与宿主契约主版本。启动把启用集合解析成依赖图，拒绝缺依赖、版本不符、循环、多个单例 provider、规范化名称或路径冲突。禁用依赖仍有启用消费者时，列出整条链并拒绝新配置。用 Fastify 的路由注册钩子核对实际 method/path 与声明，纳入框架自动生成的路由约定；最终注册集与受审清单不符则禁止接流量。预检输出插件、版本、owner、启用原因和进程角色，排除配置秘密。 |
| 何时允许副作用 | 模块 import 和 manifest 解析保持纯。先构造临时的贡献集合并校验，再挂路由，最后在原启动钩子里开启已就绪进程的资源。装配失败时逆序清理本次已取得的句柄，关闭候选进程，继续由旧版本服务。数据库迁移已提交的结果按账本处理。 |
| 如何决定前端可见性 | 从发行清单生成浏览器本地 loader 表。由认证后的只读宿主接口返回当前部署的 `compositionId` 与可用页面 ID，和本地表、当前权限、菜单偏好取交集。菜单偏好只影响展示，授权的深链可直接进入。若版本不兼容或查询失败，保留登录及壳层，提示刷新或重试，避免先加载错误页面或默认放行。 |
| 谁承担信任 | 同进程 Node 插件和同源浏览器脚本具有宿主进程或页面权限。首版限定仓库内审查、锁定并随平台发布的代码。外部作者现在可提供经原规则校验的数据包与提示内容。未来如需执行外部代码，应单独设计隔离进程、窄 RPC、来源验证与资源配额。现有 sandbox-controller 的存在不能证明通用插件隔离已实现。 |

对清单的生命周期建议采用**部署级配置、重启生效**。发行清单描述有哪些构件，部署配置选择哪些启用，进程观测报告实际生效的组成摘要。首期以发布物及其部署配置为权威，不再维护一张可在线切换的 MySQL 开关表。开发者可用测试配置在新进程中省略单个插件。操作员只有在所有旧进程退出服务后，才应把禁用标记为已生效。

启用清单同时承担依赖方向约束。共享 contracts 不能导入 Fastify、Lit、数据库驱动或应用源码；各业务插件只引用自己的域实现、共享契约和声明依赖的端口；只有应用装配入口可以知道具体插件全集。CI 对新目录检查反向导入和浏览器包中的 Node 依赖。认证、审批、凭据、审计等可按相同生命周期组织为平台必选模块，部署清单不能关闭或覆盖这些强制服务。

## 4. 首个纵向试点选问题反馈

现有菜单入口为 `/feedback`，页面调用 `/api/feedback`。四个路由已接受注入的 service，工具工厂也已接受 writer。表与用户有关联，普通用户只能访问本人的记录，管理员范围更广。这个切片同时验证业务完整性、工具写入和权限撤回，无需接触纳管数据库或向外发送通知。[反馈页面](../../../frontend/src/app/ui/views/feedback-page.ts#L44) · [四个路由](../../../apps/db-ops-api/src/feedback-routes.ts#L58) · [存储与可见性](../../../apps/db-ops-api/src/feedback-service.ts#L89) · [工具工厂](../../../apps/db-ops-api/src/tools/generated/slide-self-mgmt/record_feedback.ts#L7)

| 改动点 | 可直接执行的做法 | 必须保住的行为 |
|---|---|---|
| 启动与路由 | 用 `slide.feedback` 条目替换 `server.ts` 的 `registerFeedbackRoutes(fastify, verifyToken)` 单一调用。宿主在已安装全局安全 hook 的作用域挂载，沿用原 actor 中间件和 service。 | 已启用时保持 GET/POST `/api/feedback` 和 PUT/DELETE `/api/feedback/:id` 的 HTTP 状态、请求字段和时间序列化方式。登录即能使用原有范围；不能给普通用户额外加一道管理员权限。调查反馈 `/api/investigations/:id/feedback` 有独立语义和注册入口。 |
| 工具装配 | 将 `createRecordFeedbackTool` 的生产导出迁出扫描目录，同时移除 generated index 中的数组项和旧导出。若需旧导入兼容，把兼容导出放在扫描树外；过渡期的旧聚合数组也排除已移交的工具名。清单只贡献一个 `slide_record_feedback`，安全元数据仍由平台安全目录提供。 | Actor 缺失拒绝；经策略包装与审计后调用 writer；保留参数、结果、`source='agent'` 和现有幂等键计算。保留原有策略的写操作、无需交互审批属性，以及 Cron 工具集对该工具的排除。[旧索引](../../../apps/db-ops-api/src/tools/generated/slide-self-mgmt/index.ts#L34) · [安全目录](../../../apps/db-ops-api/src/tools/security-catalog.ts#L27) · [执行前复核](../../../apps/db-ops-api/src/adapter/get-agent-engine.ts#L251) |
| 页面与兼容 URL | 在 utility 位置贡献现有 `feedback-page`，把现有本地 import 和 Lit render 分支交给通用入口。兼容 `?tab=feedback`，保留用户菜单顺序、默认首页和浏览器后退。 | 当前有一条隐性依赖：用户无权访问所选首页时，代码会退回 `feedback`。启用时保留原顺序与反馈回退；禁用时先选真实可访问页，若一个都没有就在已登录壳层显示无可用页面。不得循环重定向或擅自覆盖已存偏好。[旧 query 参数](../../../frontend/src/app/ui/app.ts#L554) · [首页回退](../../../frontend/src/app/ui/app-lifecycle.ts#L112) |
| 持久化与 API 契约 | 延用 `problem_feedback`、既有 084/085 迁移、所有者和唯一键，沿用同一个 `FeedbackService`。默认发行的 OpenAPI 可补入缺失的四条反馈契约并由原生成器生成类型，配套检查 schema 与真实路由一致。OpenAPI 描述完整发行支持的契约，当前部署是否启用由宿主只读接口表达。 | 手工提交与 Agent 提交保留不同来源，已有 ID、创建人、状态及时间可读；同一 Actor/来源/有效幂等键重试只对应一条记录。当前公开文档中的 investigation feedback 不能用作这个接口的基线。[建表与唯一键](../../../apps/db-ops-api/sql/migrations/084_problem_feedback.sql) · [状态迁移](../../../apps/db-ops-api/sql/migrations/085_problem_feedback_status.sql) · [写入语义](../../../apps/db-ops-api/src/feedback-service.ts#L104) |
| 启用、禁用和回滚 | 默认发行启用。测试部署禁用后，路由不挂载，直接调用按未注册路由处理；菜单和模型 schema 中移除入口，历史工具调用由已有聊天记录供回看。重新启用时读取同一张表。 | 两个 Actor 交叉查询、更新、删除时保留隐蔽性 404。旧页面已打开再切换部署，API 返回不可用时应退出编辑并告知用户；模型未执行的旧调用要拒绝。测试一次禁用、一次重新启用，再向旧发布物回滚一次，核对行数、ID、所有者与状态。 |

这里的难点在于**移交所有权**。如果只新增一个插件入口，旧工具扫描仍会生效；如果只隐藏菜单，无权限首页仍会回退到反馈页。两个问题都可能在“新入口能打开”的演示中被遗漏，必须用禁用配置单独验收。

## 5. 第二个试点与后续模块

**第二试点选已有指标包 `mysql-representative@1.0.0` 的一条真实读取路径。** 用稳定的 `mysql.connections.limit` 做贯穿样本，它来自读取全局连接上限的已有实现。迁移单位选择完整的既有 MySQL release 及其必要实现规格，保持输入顺序、版本、digest 和全套映射；测量时只挑该指标代表性地走完整链。不要从已发布包中抽掉一个指标再复用旧版本号。[指标定义](../../../apps/db-ops-api/src/metrics/database/catalog.ts#L16) · [release 组合](../../../apps/db-ops-api/src/metrics/database/catalog.ts#L60)

1. 给 `createConfigurationRegistry()` 增加接收受审指标贡献的入口，把这一组注册从原拼装移至发行清单。该 release 还引用 `builtinReleases()[0]` 的 collectors、extensions 和 derived，必须保留其原 owner 与顺序。原 `PackageRegistry.install/get`、固定 collector、调度器、传输适配器继续承担原职责。比较迁移前后整个包序列、每个包 pin、实现引用和 UI 可选项。
2. 在独占的 `mysql-test` 对象上，用已有授权模板绑定旧 pin，从正常页面触发一次采集或等一个到期批次。对照同一时刻数据库的连接上限与平台样本，核对资源身份、指标键、单位、质量、时间、来源和调度次数。一次原始采集可复用来比较新旧明细，生产环境只允许一个发布样本的所有者。
3. 模拟已绑定模板但实现缺失、证据过期、无权限、采集失败。保留历史观察与绑定，明确当前不可采，禁止以零或其他包自动替代。新一代绑定的功能失效时回退到上一发行中的同一 pin。具备历史引用的包在移除前须先通过引用检查。

| 后续顺序 | 候选与前置条件 | 独立验收点 |
|---|---|---|
| 低副作用的提供方 | 将报告的一种导出格式抽成 formatter，或将已有只读 Agent 工具 `get_instance_summary` 迁成显式贡献。两者各自沿用原下载授权、文件名或按实例授权过滤。[导出分派](../../../apps/db-ops-api/src/report-exporter.ts#L205) · [只读工具](../../../apps/db-ops-api/src/tools/ops/get_instance_summary.ts#L13) | 新增第二个同类贡献时无需修改中心分支；报告下载内容、媒体类型和文件名一致；只读工具在聊天与授权 Cron 均保持原结果。 |
| 引擎、服务器、网络 | 先抽一个已支持引擎的只读能力，用显式 driver 接口管理连接/释放、超时与结果类型，再迁 metadata、explain、指标。SQL 方言、实例表单、公共类型与连接能力一并核对。服务器 SSH、网络设备 SNMP/SSH 各按其凭据和目标校验实现同样的注入。[数据库种类契约](../../../apps/db-ops-api/src/contracts/public-api.ts#L58) · [执行器](../../../apps/db-ops-api/src/sql-executor.ts#L902) | 只对已声明的引擎、版本和能力出具实测结论。网络按项目约定使用受控协议端点；未支持的三种库继续显示真实状态。目标侧维持无采集 Agent。 |
| Provider、Skill 与运行时策略 | 在 `resolveSceneModel → createConfiguredAgentProvider` 之间保留场景选择、可用性与能力检查，将已选协议映射至构造器。Skill 贡献引用经校验的内容。运行时策略只开放有明确输入输出、错误与时限的接口。 | 兼容既有 Anthropic / OpenAI 兼容 / Ollama 和停用配置；流式、工具调用、取消、用量与故障恢复按所选能力验收。真实模型调试遵循[真实资源测试手册](../development/real-resource-testing.md#调试真实-llm)。 |
| 通知、定时任务、调查、行动 | 域插件贡献受限 handler 或既有业务组合，宿主继续持有调度、租约、fencing 和持久状态机。跨事务流程沿用已有 workflow 或已提交事件。严格要求同一事务的审计、审批、证据关系通过显式事务接口写入。[作业分派](../../../apps/db-ops-api/src/workflows/job-registry.ts#L8) · [行动装配](../../../apps/db-ops-api/src/operations/composition.ts#L65) | 两副本单次副作用，失租后旧 worker 无法完成提交。通知未知回执、已审批动作和调查特定版本可恢复或进入人工核对；后续安装不能重复发送、执行或改写旧记录。 |
| 替换 Agent loop 或持久化实现 | 另行评估真实替换需求。先纠正 chat 接口签名，锁定 WS/HTTP/工具事件契约，明确 Actor 的 MySQL canonical checkpoint 与兼容文件的恢复边界，再把原运行时包装成默认实现。[Actor 恢复路径](../../../apps/db-ops-api/src/adapter/direct-adapter.ts#L1300) · [JSONL 会话存储](../../../packages/agent-core/src/session.ts#L446) | 旧会话与在途工具恢复，原用户/原请求绑定，重复请求不触发第二次写入；验证 DirectAdapter 的 WS 连接、事件顺序与优雅关闭。 |

## 6. 发布、故障与回退

- **版本与数据所有权。** 发行锁记录插件 ID、精确版本、宿主 API 版本、构件摘要及贡献键，据此生成组成摘要 `compositionId`。指标 release digest 独立保留。后续出现持久任务或批准时，把插件身份与现有业务版本、工具输入摘要和幂等标识绑定。旧记录缺字段时只按经过验证的旧实现兼容映射解析；无法确定则可查看历史、暂停执行并对账。
- **迁移。** 使用平台现有 MySQL 迁移账本、全局锁和 checksum。已应用的文件留在原路径，不改内容，首个试点无需新表。以后插件声明所需 schema 水位，新迁移统一进入全局有序发布计划。先做兼容性的增量结构变更，再上线新读写；经过旧版回滚窗口才考虑收缩结构。禁用或卸载保留业务数据和审计。
- **滚动发布。** 先在隔离实例上构造新清单，比较它与旧版本的路由、权限、工具、包 pin 和 job type。部署期间为匹配的 Web/API 提供同一 release 的静态资源或流量分组，浏览器对关键操作检测类型与版本兼容。功能禁用或有副作用的协议变更先停止新请求/入队、排空旧进程，再切流。单副本可接受短暂停机时，优先用排空后重启。旧页签、旧队列和独立 worker 都纳入演练。
- **停用有任务的插件。** 先列出待审批、排队、运行中、结果未知及绑定引用；阻止新增，保留旧处理器直到可证明排空或任务被显式移交。尚未派发的作业留队或按原状态机暂停，不能交给任意同名 handler；回执未知的外部操作不自动重放。执行和恢复时都重验授权、业务对象和租约。旧进程未退出时不能宣布全局停用完成。
- **失败策略。** 清单不一致、安全目录缺项、必需依赖失败，候选不进入就绪；仅配置为禁用的可选域可缺席。单次业务采集失败使用域内的失败/降级状态。注册失败保留插件 ID、阶段、依赖链和原因；诊断展示期望与实际组成摘要、活跃资源与排空状态。未知提交结果由原业务对账。
- **构建产物。** 当前两个 Dockerfile 有显式 COPY，前端还单独复制 agent-core 源码。增加 workspace 包时，既要在 install 前复制 package.json，也要在运行/构建阶段复制必要源码与 workspace 链接目标。现有源码包由 `git archive HEAD` 组装，构建生成的锁文件须显式复制到 staging，再将其摘要写入 `RELEASE.json`，并从最终 tar 读取校验。CI 覆盖新目录，比较前后端清单及打包内容，维持同源 CSP。发布包显式使用仓库规定的 `outputs`，逐个核对 300,000,000 字节上限与校验和。若变更触及源码版本绑定，复用其现有同步和 manifest 验收。[API 镜像](../../../apps/db-ops-api/Dockerfile#L5) · [Web 镜像](../../../frontend/Dockerfile#L5) · [打包脚本](../../../scripts/release/build-artifact.sh#L15) · [CI 分流](../../../scripts/ci/plan.mjs) · [源码同步规则](../development/source-sync.md)

## 7. 实施拆分和验收门

下表为工程量估算，单位为有效人日。假设两名熟悉 Slide 的全栈/后端工程师可协作，已有 CI 和隔离 MySQL 可用。估算包含对应测试与修复，外部评审等待、完整数据库厂商矩阵和后续全部领域迁移另计。工期以第一个切片的实测更新。

| 交付批次 | 主要修改与交付 | 依赖 | 估算 |
|---|---|---|---|
| A. 固定现状 | 从生产装配路径记录反馈四个路由、工具 schema/安全策略、页面路径/别名、默认页与数据基线，保存匿名/普通/管理员三类结果。确认当前工作树与集成候选差异。 | 无 | 1–2 |
| B. 最小宿主 | 增加清单类型、纯解析器、发行锁、预检和角色区分；只接三类入口。默认发行继续通过。覆盖重名、缺依赖、循环、构件版本不符和候选初始化失败。 | A | 3–5 |
| C. 反馈纵切 | 后端接一项路由与一个工具，前端接原页面、别名与回退；移除对应旧注册，接入浏览器所需最小部署信息、契约与打包。前后端可在 B 的接口确定后并行。 | B | 4–6 |
| D. 正常入口与回滚 | 两 Actor 登录、CRUD、Agent 工具写、幂等、撤权与旧书签；开/关/重启/回退，Docker 冒烟，独立复核和最终 gate。 | C | 3–5 |
| E. 指标试点 | 迁移一份已有 MySQL release，验证旧 pin、真实受控采集、缺能力表现、历史证据与单次发布；复盘第二次接入的改动面。 | D，指标在途修改已整合 | 4–7 |

**投入门。** A–D 合计 11–18 人日，足以决定是否扩大；含 E 共 15–25 人日。对于下一批通知、引擎写操作和运行时替换，等第一个同类扩展和真实依赖清单明确后再估算。

| 验收维度 | 通过条件 |
|---|---|
| 宿主与贡献所有权 | 重复工具、规范化别名或路由冲突、依赖环、有消费者的禁用依赖均在接流量前失败。重复初始化、关停和失败清理后，活跃注册和计时器数量回到基线。用测试专用的第二个同类提供方证明宿主无需增加业务条件分支。 |
| API、数据与安全 | 实际登录获取主体，普通用户仅见自己的反馈，管理员看到允许记录，降权后下一次请求与工具执行都遵守新权限；隐蔽 404、幂等唯一键和审计可对应。对已迁移工具校验聊天与 Cron 的可见集合，生产标准策略不因模块迁出而放宽。 |
| 浏览器与兼容 | 从菜单、`/feedback`、旧 query、偏好首页和前进/后退进入。验证启用、已禁用、无可用页、权限变化、加载失败和重试；回归 `/workbench` 及历史链接。按既有桌面、中文、浅色和 Chrome/Edge 范围检查。[当前范围](../requirements/current-version-scope.md) |
| 指标、任务与版本 | 有效样本保持原 metric ID、单位、资源与 pin；失败状态可区分。新增候选不能重复调度。迁移到任务贡献时，用双进程验证失租、排空、未知回执与恢复；已有进行中的写入保留其授权、版本和执行记录。 |
| 分层检查 | 改动模块的单测先行，随后运行 API/前端 typecheck、前端 build、`pnpm contracts:check` 和 `pnpm ci:source-policy`。触达 Agent、权限、发布时运行相应安全、构建与候选完整 gate。真实测试通过私有 manifest 选择任务独占对象，模型测试使用同一预算账本；不以 mock 或就绪探针替代。 |
| 证据与停止条件 | 比对默认发行迁移前后的接口、权限、旧数据、工具清单、构建和回滚记录，留存 commit、组成摘要、退出码与脱敏审计。记录启动至就绪时间、反馈接口延迟、Web 初始加载量、一次采集的逻辑读取与调度次数，采用 A 阶段的同环境基线设容差。权限放宽、历史不可读、重复副作用或回滚无法恢复即停止扩面；若第二个同类插件仍要改中心分支，先修契约再迁下一域。[质量门与证据包规则](../development/quality-gates.md) |

这个方案把首次投入控制在一个完整业务和一条实际采集链。第一个试点回答“业务能否独立装配并退出”，第二个试点回答“版本化实现能否在真实资源上保持原有语义”。这两个结果决定 Slide 是否值得继续把更多领域交付为插件。

### 本次可复核的基线

用 Node 24.16.0、仓库声明的 pnpm 11.19.0 和已安装的 Vitest 4.1.8 运行下列三个现有测试文件，退出码 0，合计 13 个用例通过。测试使用注入的路由服务、存储或工具 writer，未连接真实数据库、调用模型或启停平台。

```sh
DOTENV_CONFIG_PATH=/dev/null pnpm --filter slide-api exec vitest run \
  src/feedback-routes.test.ts \
  src/feedback-service.test.ts \
  src/tools/generated/slide-self-mgmt/record_feedback.test.ts
```

另有反馈的 MySQL 用例和真实浏览器脚本可以作为后续分层验收入口。其中浏览器脚本运行生产反馈路由和真实 MySQL，但使用独立 JWT 测试夹具；D 批仍须走正常应用登录、真实插件装配和回滚。插件宿主、停用和两个试点的效果均待实施验证。[反馈 MySQL 测试](../../../apps/db-ops-api/src/feedback-service.mysql.test.ts) · [浏览器真实数据脚本](../../../frontend/e2e/feedback-page-real.spec.ts#L35)
