# HertzBeat 只读指标查看器

Slide 的数据库、服务器和网络设备详情共用独立 Angular 构建目标 `hertzbeat-web-app:slide-viewer`。构建从 Apache HertzBeat v1.9.1 的提交 `0fe1c4c4e09cd2b08fee38969961648092d6b1cf` 读取 Web 源码和依赖锁。补丁在临时目录中适配上游 `MonitorDataTableComponent`、`MonitorDataChartComponent` 和图表 worker。构建产物附带上游许可和第三方许可说明。

## 构建

在 Slide 仓库根目录运行。将 `UPSTREAM_REPO` 替换为包含上述提交的 HertzBeat Git 检出目录。按照仓库声明使用 pnpm，并确保产物目录为空。

```bash
UPSTREAM_REPO=/path/to/hertzbeat
VIEWER_OUTPUT=$(mktemp -d "${RELEASE_OUTPUT_DIR:?}/hertzbeat-viewer.XXXXXX")
bash integrations/hertzbeat-viewer/build.sh "$UPSTREAM_REPO" "$VIEWER_OUTPUT"
```

脚本将指定提交归档到临时目录，使用 `pnpm install --frozen-lockfile --ignore-scripts` 安装依赖，再运行 Angular 静态构建。成功后产物目录含 `index.html`、样式、脚本及独立的 `worker-*.js`。原 HertzBeat 检出目录保持原有状态。

## 运行

从独立 HTTPS 来源托管完整产物。Slide 通过 `?parentOrigin=` 设置父页面的 HTTPS origin。查看器校验父来源和窗口，使用 MessagePort 接收 Slide 服务端批准的指标目录，并通过批准的采集组和数值指标 ID 读取实时数据和历史趋势。已绑定资源从详情页的一级标签进入实时数据或历史趋势。实时页按源端顺序展开监控任务信息与全部采集组，历史页按源端顺序陈列可查询的数值图表。滚动接近面板时按需读取，查看器最多同时发出三个数据请求。页面打开时同步目录，前台每 30 秒复核目录和资源访问。数据和图表可以手动刷新，默认前台每 90 秒自动刷新，可改为 10、30、60、300 秒或关闭。历史提供最近 30 分钟、1 小时、6 小时、1 天的原始点和 1、4、12 周的源端聚合。每张图可单独切换时间范围、刷新、缩放和在浏览器导出 PNG。刷新保留所选指标、时间范围和可匹配的维度。当前桥接使用协议版本 4，部署时需要同时更新 Slide 前端和查看器静态产物。

查看器的 CSP 将 `frame-ancestors` 限定为 Slide 来源，允许同源脚本和 worker，并将 `connect-src` 设为 `'none'`。Angular 和 ECharts 布局需要 `style-src 'self' 'unsafe-inline'`。Slide 也使用 HTTPS，现有 CSP 的 `frame-src` 仅放行查看器 origin。只有已授权和已关联的资源使用 HertzBeat 查看器，未关联资源继续使用 Slide 的指标浏览。

HertzBeat v1.9.1 的 DuckDB 历史仓库按 `instance`、采集类型和指标查询。为采集任务使用专属历史键，启用前确认该键的保留窗口内只含目标实例的数据。后端会检查 Slide 资源当前地址、采集任务及其目标地址，并在历史查询前后检查现有任务中的键是否唯一。换绑、重建或复用历史键前，需要先验证其储存数据的归属。查看器按绑定任务的可见采集组和模板字段自动刷新目录。目标和协议校验通过后，新增的数值字段无需更新 Slide 或重新构建查看器。既有文本和维度只在采集定义仍与审核结果相符时展示。新增字段使用指标标识和受支持的单位，原始 SQL、进程命令行、凭据字段和新增的任意文本不出现在查看器中。模板变更后，实时数据需要匹配当前定义，新增指标的历史从当前任务修订的验证边界开始。只改变既有组的采集计算、样本字段结构保持不变时，查看器隐藏该组。HertzBeat 的仓库响应不带任务版本，读取服务重启后无法从仓库独立恢复此前观察到的任务和定义组合。

实时面板沿用 HertzBeat 的两列表或多行表、分页和放大查看。点击有历史趋势的实时数值，按指标定义的维度匹配历史序列，例如数据库、连接状态、挂载点。实时行和有效历史序列都能唯一对应时，图表聚焦该序列。标签缺失、重复或无法精确匹配时，页面说明匹配结果，并显示所选时间范围内所有有数据的序列。重名和未标记的序列使用可区分的标签。实时表格显示采集时间，并按 Slide 返回的采集时效预算标记数据过期或时间未知。同一图表刷新保留缩放，实时数据刷新后保留仍有效的页码。

## 升级

更新 `build.sh` 固定的上游版本和提交，核对 `upstream.patch` 与 `target.json` 的构建配置。每次从上游源码重新构建完整产物，并保留当前可用的静态目录供独立回退。升级验收应从普通 Slide 用户的已关联资源详情验证原版表格、图表和 worker，以及 Slide 新增的数值跳转趋势、无匹配回退和权限撤销。核对新版本的历史身份与响应结构，接口变化由 Slide 服务端适配。
