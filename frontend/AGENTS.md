# 前端开发规则

本文件适用于 `frontend/`，以及其他目录中复用这些组件的产品原型。根目录 [AGENTS.md](../AGENTS.md) 的范围、授权和验证规则继续适用。

## 共享组件与样式分层规范

新增 UI 前先检查下方已有组件与共享样式层，遵循**「CSS 优先、三次复用触发抽离、不为假设扩展提前造壳」**的分层原则：
- **样式层能统一的优先走共享 CSS**：页头、按钮、原生表单控件、通用表格样式与骨架屏直接复用共享样式模块，避免为纯排版包裹多余的 Shadow DOM。
- **高频交互控件必用共享组件**：下列已存在的 `<app-*>` 组件覆盖弹窗、确认框、下拉、开关、通知、徽标与标准数据表；消费时不另造同类 `.card`、`.modal-overlay`、`.badge`、自绘开关、自绘下拉黑框、toast 或 `window.confirm()` / `alert()`。
- **三次复用触发新组件抽离（Rule of Three）**：没有适用组件时，第 1–2 个独立场景可局部实现；当同模式交互在第 3 个独立业务场景出现并看清共性与差异边界时，再提炼为共享 `<app-*>` 组件。抽离时须指出直接受益调用方，不要为低频或强定制场景（如仅 1–2 处的抽屉、操作菜单、复制按钮、自定义 Tooltip，或 `sql-console` / `cron-jobs-settings` / `instance-detail` 等强定制 `<table>`）强行套用或提前建设通用框架。不要为遵循本规则重写未触达的旧界面。

### 共享 UI 组件清单

| 元素 | 优先使用 | 封装 | 实现位置 |
|---|---|---|---|
| 卡片容器 | `<app-card>` | Shadow DOM | [app-card.ts](src/app/ui/components/app-card.ts) |
| 模态弹窗 | `<app-dialog>` | Shadow DOM | [app-dialog.ts](src/app/ui/components/app-dialog.ts) |
| 二次确认弹窗 | `<app-confirm-dialog>` / `renderConfirmDialog()` | Light DOM / 辅助函数 | [app-confirm-dialog.ts](src/app/ui/components/app-confirm-dialog.ts) |
| 定制下拉（需搜索/富内容/向上弹出） | `<app-select>` | Shadow DOM | [app-select.ts](src/app/ui/components/app-select.ts) |
| 开关（Switch） | `<app-toggle>` | Shadow DOM | [app-toggle.ts](src/app/ui/components/app-toggle.ts) |
| 表单字段包装 | `<app-form-field>` | Shadow DOM | [app-form-field.ts](src/app/ui/components/app-form-field.ts) |
| 标准数据表格（桌面端操作列默认单行） | `<app-data-table>` | Light DOM | [app-data-table.ts](src/app/ui/components/app-data-table.ts) |
| 空状态 | `<app-empty-state>` | Light DOM | [app-empty-state.ts](src/app/ui/components/app-empty-state.ts) |
| 标准页签栏 | `<app-tabs>` / `renderAppTabs()` | Light DOM / 辅助函数 | [app-tabs.ts](src/app/ui/components/app-tabs.ts) |
| 状态/类型徽章（支持 `size="sm"` / `no-dot`） | `<app-badge>` | Light DOM | [app-badge.ts](src/app/ui/components/app-badge.ts) |
| 页内提示条 | `<app-notice>` | Light DOM | [app-notice.ts](src/app/ui/components/app-notice.ts) |
| 全局 Toast 通知 | `showToast()` / `<app-toast-container>` | Shadow DOM | [app-toast-container.ts](src/app/ui/components/app-toast-container.ts) |
| 统计卡片 | `<stat-card>` | Shadow DOM | [stat-card.ts](src/components/stat-card.ts) |
| 列表检索与分页辅助 | `ListBrowser` / `renderListBrowser()` | 辅助函数 | [list-browser.ts](src/app/ui/components/list-browser.ts) |

### 共享样式模块清单

| 场景 | 优先复用 | 实现位置 |
|---|---|---|
| Primary / 次要 / Ghost / 刷新 / 危险按钮 | `sharedBtnStyles`（`btn-primary` / `btn` / `btn-ghost` / `btn-refresh` / `btn-sm` / `danger`） | [shared-btn-styles.ts](src/app/styles/shared-btn-styles.ts) |
| 原生 `<select>`（`base-select`）、`checkbox`、`radio`、日期/搜索输入、`<details>/<summary>` | `sharedFieldStyles` | [shared-field-styles.ts](src/app/styles/shared-field-styles.ts) |
| 全站页头、页面容器、定制表格（`.table`）、资源表单、页面标签页与中心列表 | `sharedPageHeaderStyles` / `sharedPageHostStyles` / `sharedTableStyles` / `sharedResourceFormStyles` / `sharedPageTabStyles` / `sharedCenterListStyles` | [shared-view-styles.ts](src/app/styles/shared-view-styles.ts) |
| 设置页统一宽度档位、表单控件与吸顶保存栏 | `sharedSettingsPageStyles` / `settingsFormPageStyles` / `settingsWidePageStyles` / `settingsControlStyles` | [shared-settings-page-styles.ts](src/app/styles/shared-settings-page-styles.ts) |
| 资源列表工具栏与搜索筛选条 | `sharedResourceToolbarStyles` | [shared-resource-toolbar-styles.ts](src/app/styles/shared-resource-toolbar-styles.ts) |
| 骨架屏加载态 | `sharedSkeletonStyles`（`.skeleton`） | [shared-skeleton-styles.ts](src/app/styles/shared-skeleton-styles.ts) |

共享组件确实缺少所需能力时，先评估最小扩展（例如为 `<app-badge>` 补 `size`/`no-dot` 而非重造 `.tag`）；专用实现须说明原因，不为一次性需求创建通用框架。

按钮按场景统一：页面/列表刷新使用 `btn btn-refresh`（标准次要按钮底色与边框＋共享 16px 单向环形箭头与文字）；创建/保存使用 `btn-primary`；行内操作使用 `btn-sm` / `btn-ghost`，删除保留 danger 语义；局部图标操作提供可访问名称。普通 DOM 与 Shadow DOM 共用 `shared-btn-styles.css`，页面不得重复定义通用 `.btn` 配色/尺寸。尺寸、字号、圆角与颜色消费现有外观 token；同场景一致，不要求聊天图标与页面工具栏相同。各类按钮的选择依据见 [MAX-186 按场景执行的规范](../docs/slide/development/MAX-186/visual-controls-2026-10-16.md#按场景执行的规范)。其中的明暗、密度和窄屏组合记录当次回归，现行验收按下文执行。

## 样式与 Lit

- 使用主题 token：颜色 `--accent`、`--text`、`--text-strong`、`--muted`、`--border`；圆角 `--radius-sm/md/lg`；间距 `--space-xs` 至 `--space-xl`。业务组件不硬编码同类颜色、圆角和间距。
- 当前版本只设计和验收浅色蓝色主题，消费 [tokens.css](src/app/styles/tokens.css)；不新增深色、换肤或用户配色适配。保留既有 token 机制，不自行硬编码同类色值或更换品牌色，也不为本次范围收敛清理未触达的旧主题代码。
- 保持组件现有 DOM 封装。`app-card`、`app-dialog` 等使用 Shadow DOM；`app-badge`、`app-data-table`、`app-empty-state` 使用 Light DOM，不为统一形式迁移现有组件。
- Shadow DOM 组件沿用已有样式机制（如 render 内 `<style>` 或 `static styles`）。Light DOM 组件不能依赖 Lit 的 `static styles` 自动应用；视图子组件按现有模式在 render 开头注入 `<style>`，选择器限定组件范围。
- 自定义组件 Boolean property 用 `.open=${value}` 等 property binding；布尔 attribute 用 `?disabled=${value}` 等 boolean attribute binding。不要用 `open=${false}` 生成字符串属性；原生 `disabled` 也可通过 `.disabled` 绑定 DOM property。
- 异步提交中的 `<app-dialog>` 须绑定 `.closable=${!busy}` 防止中途误关，并在每次打开或关闭时重置局部报错状态，避免残留上次失败提示。
- Flex/Grid 子容器展示长路径、SQL、指标 ID 或错误堆栈时显式设置 `min-width: 0; overflow-wrap: anywhere`，防止撑爆水平布局；跨页签共享设置变更时通过既有状态刷新同步。
- 表单字段需提供可访问名称；保留弹窗焦点管理、键盘操作与关闭后焦点恢复。检查实际语义，不仅检查属性是否有 `.` 前缀。

## 验证

沿用已确认页面范式时，复用共享组件和设计 token，按本次差异检查。检查受影响控件的 Boolean 语义、表单名称、键盘操作、弹窗关闭后的焦点，以及空、加载、失败等状态反馈。样式断言用于发现回归。功能原型标明演示数据及未接入能力；业务后端通过正式入口另行验收。[当前版本项目范围](../docs/slide/requirements/current-version-scope.md)

### 桌面视觉验收

首次建立页面范式、改变主要操作路径或出现视觉分歧时：

1. 选一条代表性值班任务，带入典型数据，从实际桌面页面的正常入口走到可核对的结果。例如从事件列表找出需要处理的告警，进入详情确认对象并找到下一步操作。
2. 由人查看 1440×900 浅色实页，观察哪里需要来回查找、关键状态和主操作是否容易发现，确认信息密度、留白和视觉主次。在 1366×768 检查主操作可达和弹窗遮挡，在 1920×1080 检查空间利用；按风险选择代表状态。
3. 出现分歧时，在实际截图或参考图上直接标出有问题的位置、对任务的影响和期望变化。修改后复走相应步骤，记录仍有的分歧或限制。
