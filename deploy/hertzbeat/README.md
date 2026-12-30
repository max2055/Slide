# HertzBeat 监控接入

Slide 作为数据库、服务器与网络设备的单一写入入口；HertzBeat 作为独立内网监控组件，通过 Slide 进程内直连客户端（`HertzBeatClient` / `createDirectHertzBeatReader`）承担无 Agent 持续采集、时序存储（如 DuckDB）与告警评估。

Slide 详情页原生渲染核心 KPI 摘要，并提供跳转链接在新标签页打开 HertzBeat 原生 UI 查看完整图表与规则；不再部署独立的 `hertzbeat-reader` 进程或 `hertzbeat-viewer` HTTPS 静态站。

## 配置与接入

1. 部署并启动可从 Slide API 访问的 HertzBeat 实例（如内网 `http://<hertzbeat-host>:1157`），并确保平台已正常设置 `ENCRYPTION_KEY`、`JWT_SECRET_KEY` 等基础环境变量。
2. 使用管理员账号（具备 `config:manage` 或 `*` 权限）登录 Slide，进入 **「系统设置 → HertzBeat 集成」**：
   - 填写 **API 地址**（`apiOrigin`，Slide API 服务端访问）与可选的 **浏览器访问地址**（`uiOrigin`，用于详情页「在 HertzBeat 中查看完整图表 ↗」外链）。
   - 填写 **实例标识**（`sourceId`，用于关联历史告警与回执归属；首次从旧版本迁移时请沿用原 `sourceId`）。
   - 选择 **账号密码** 或 **Bearer Token** 认证方式（凭据使用 `ENCRYPTION_KEY` 加密持久化在 `system_config` 的 `hertzbeat.integration` 键中，与 `apiOrigin` 绑定）。
   - 若采集器需通过 `host.docker.internal` 等非 IP 主机名访问目标，按需将其加入 **允许的采集主机名** 白名单。
3. 点击 **「测试连接」** 校验连通性与时序仓库状态，再点击 **「保存」**。配置热生效，无需重启 Slide API。
4. 旧版环境变量（`SLIDE_HERTZBEAT_READ_*`、`SLIDE_HERTZBEAT_VIEWER_*`、`SLIDE_HERTZBEAT_BINDINGS`、`SLIDE_HERTZBEAT_MANAGED_*`、`SLIDE_HERTZBEAT_WRITE_TOKEN*`）与 `compose.overlay.yaml`、`configure-https.mjs` 已退役移除。

## 纳管与绑定

- 在 Slide 新建、编辑或删除数据库、服务器、网络设备时，绑定元数据（`hertzbeat_monitor_id`、`hertzbeat_app`、`hertzbeat_owner_key`、`hertzbeat_sync_status` 等）直接保存在对应资源表，并同步推送到 HertzBeat。
- 已存在于 HertzBeat 的监控任务可在 **「系统设置 → HertzBeat 集成 → 未纳管监控导入」** 进行新建认领、关联认领（关联瞬间不覆盖远端密码）或清理远端残留任务。
- 支持的 9 类 HertzBeat 应用模板：`mysql`、`postgresql`、`oracle`、`dm`、`linux`、`ubuntu`、`centos`、`huawei_switch`、`snmp_if_mib`。

## Oracle 驱动与 ZHS16GBK 字符集打包（`ojdbc8` + `orai18n`）

HertzBeat 上游镜像默认不内置 Oracle JDBC 驱动；当目标 Oracle 库使用 `ZHS16GBK` 等非 Unicode 字符集时，仅放入 `ojdbc8.jar` 会报错 `Query Error: Non supported character set (add orai18n.jar in your classpath): ZHS16GBK (Code: 17056)`。

打包 HertzBeat 发行目录或为现有 HertzBeat 容器补齐驱动时，**必须成对安装同版本的 `ojdbc8` 与 `orai18n`** 到 `/opt/hertzbeat/ext-lib/`：

```bash
# 为镜像构建目录（如 distribution/ext-lib）或宿主机挂载目录下载匹配版本的 ojdbc8 + orai18n
bash deploy/hertzbeat/install-oracle-drivers.sh ./distribution/ext-lib 19.33.0.0
```

若测试环境已有运行中的 HertzBeat 容器仅含 `ojdbc8-19.33.0.0.jar`，可将下载出的 `orai18n-19.33.0.0.jar` 复制或只读挂载到容器 `/opt/hertzbeat/ext-lib/` 并重启 HertzBeat 容器即可生效。

Slide API 自身的内置 Oracle 11g JDBC 桥接（`apps/db-ops-api/Dockerfile` 与 `apps/db-ops-api/src/oracle-jdbc-bridge.ts`）同样要求在 `/opt/oracle-bridge/` 中配对打包 `ojdbc8.jar` 与 `orai18n.jar`（已通过 `SLIDE_ORACLE_JDBC_I18N_JAR` 自动加入 classpath）。

## 告警自动关联

Slide 自动将 HertzBeat 同步过来的告警关联到已纳管或已认领的资源，无需再手工维护告警规则绑定（旧版 `hertzbeat.alert_rule_bindings` 接口、配置页与 `SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS` 环境变量已退役移除）：

- **匹配顺序**：同步服务先通过监控任务与告警标签中的 `slide_owner` 唯一归属键精确匹配，其次回退到 `__monitor_id__`，最后对多目标全局规则或 PromQL 周期规则回退到唯一的 `(app, instance)` 映射（仅当能唯一命中受检的 Slide 已绑定资源时才入库为已关联告警；多资源歧义、来源规则校验不通过或非纳管资源的告警进入「待关联告警」或按异常隔离）。
- **支持的原生规则**：支持 HertzBeat 实时规则（`realtime_metric`，含单任务规则及跨同类资源的多目标全局规则）与周期规则（`periodic_metric`，PromQL，拒绝含标签重写/注入或 `vector()` 的规则）。
- **历史回填**：升级或认领资源后，既有未关联告警会在下一轮同步（默认 30 秒，或通过下方 Webhook 唤醒）自动回填到对应资源的活动告警与事件视图；被安全校验隔离的告警不会自动提升。

同步保存页进度和发生周期，源端缺项或读失败按未知或待核对呈现。

## 告警同步 Webhook 唤醒（可选，降低同步延迟）

默认情况下，Slide 每 30 秒通过受检 `HertzBeatReader` 定时 Pull 拉取 HertzBeat 告警与告警组（平均延迟 15–30 秒）。如需将新告警与恢复通知在 Slide 事件中心的可见延迟降至秒级，可启用内部唤醒端点 `POST /api/monitoring/hertzbeat/events/sync-trigger`：

### 1. 生成并配置 32 字节静态密钥

1. 使用加密安全随机源生成 64 位小写十六进制（32 字节）静态密钥（严禁复用 `JWT_SECRET_KEY`、`ENCRYPTION_KEY` 或飞书回执令牌）：

   ```bash
   umask 077
   openssl rand -hex 32 > /etc/slide/hertzbeat-sync-webhook.token
   ```

2. 在 Slide API 运行环境中配置以下任一环境变量（生产推荐使用只读密钥文件）：
   - `SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN_FILE`：绝对路径密钥文件（读取时自动去除首尾空白；支持 Kubernetes/Docker Secret 符号链接）。
   - `SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN`：直接注入 64 位小写十六进制密钥（读取时自动去除首尾空白）。
   - **优先级与 fail-closed 规则**：
     - 两者均未设置（或为空串）时端点默认关闭，所有请求返回 `404 HERTZBEAT_SYNC_TRIGGER_DISABLED`。
     - 若同时设置 `*_FILE` 与直填环境变量，严格以 `*_FILE` 为准且**绝不回退**到环境变量；当 `*_FILE` 路径非绝对路径、不可读或密钥不满足 `^[a-f0-9]{64}$` 时，服务端记录脱敏诊断码（不输出密钥或路径）并 fail-closed 拒绝全部请求（`503 HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE`）。

### 2. 在 HertzBeat 配置 Webhook 通知策略

1. 登录 HertzBeat Web UI，进入 **「告警中心 → 告警通知 → 通知媒介/接收人」**，新增 **WebHook** 接收人：
   - **WebHook URL**：`http://<slide-api-host>:3000/api/monitoring/hertzbeat/events/sync-trigger`（不要在 URL 中拼接任何查询参数，带查询参数的请求会返回 `400` 以防敏感信息落入访问日志）。
   - **自定义请求头**：添加 `Authorization: Bearer <64-char-lowercase-hex-token>`（方案名区分大小写且与密钥之间仅允许单个空格）。
   - **模板内容**：可保持精简 JSON（例如 `{"event":"wake"}`）或默认告警通知模板（单次请求体须 ≤ `4096` 字节，超限将返回 `413`）。
2. 在 **「通知策略」** 中绑定上述 WebHook 接收人（建议覆盖全部告警级别，或按需覆盖需要秒级同步的规则）并启用策略。
3. 可通过以下只读探活方式验证唤醒链路（使用实际密钥替代占位变量）：

   ```bash
   curl -i -X POST \
     -H "Authorization: Bearer ${SLIDE_HERTZBEAT_SYNC_WEBHOOK_TOKEN}" \
     "http://<slide-api-host>:3000/api/monitoring/hertzbeat/events/sync-trigger"
   # 预期返回 HTTP/1.1 202 Accepted 与 {"status":"triggered"} 或 {"status":"coalesced"}
   ```

### 3. 安全边界与 30 秒 Pull 对账兜底

- **仅唤醒、不信 Body 写库**：Slide 在校验请求体不超过 `4096` 字节后直接丢弃原始报文，不执行 `JSON.parse`，也绝不将 Webhook 请求体中的任何字段写入 `hertzbeat_alert_occurrences` / `hertzbeat_alert_groups`；所有告警数据仍严格通过既有 `HertzBeatReader` + `createDynamicHertzBeatEventSync.run()` 向 HertzBeat 主动拉取并校验规则绑定。
- **防抖合并与单飞防风暴**：
  - 空闲且处于冷却窗口（默认 3 秒）外时立即触发一次拉取并返回 `202 {"status":"triggered"}`；
  - 同步正在进行中或处于冷却窗口内时，合并唤醒并记录单次待补跑标志，返回 `202 {"status":"coalesced"}`，在本轮结束且冷却到期后仅补跑 1 次，防止告警风暴放大上游压力同时不丢失最新告警；
  - 端点独立启用速率限制（默认 `30 req/min/IP`）与 `Cache-Control: private, no-store`，且同步任务纳入 Slide 优雅关闭 `drainWorkers` 跟踪。
- **状态码约定**：HertzBeat 集成未启用时返回 `409 HERTZBEAT_NOT_ENABLED`；Slide 处于 standby 节点、数据库不可用、凭据不可用或密钥配置非法时返回 `503 HERTZBEAT_SYNC_TRIGGER_UNAVAILABLE`（不泄露内部主机地址或凭据）。
- **保留 30 秒 Pull 兜底**：Webhook 唤醒是低延迟加速通道而非唯一数据源；既有 30 秒定时 Pull 持续运行，负责全量分页对账、缺失补扫与 Webhook 偶发丢包兜底。

## 平台探活与升级检查

- 在 HertzBeat 中可用内置「网站监测」模板为 Slide 创建两个独立任务，分别探测 `/api/health` 和 `/api/health/ready`（保持直接响应、不经重定向、标签为空），并按需通过 `SLIDE_HERTZBEAT_PLATFORM_ALERTS` 注入（每项含 `probe`、`monitorId`、`ruleId`、`verifiedFromMs`、`monitorHost`、`monitorPort`、`monitorInstance`、`monitorRevision`、`https`）。
- 显式注入已退役开关 `SLIDE_HERTZBEAT_MONITORING_CUTOVER=false` 或 `METRICS_COLLECTION_ENABLED=true` 时，Slide API 仍会在启动阶段拒绝启动（`LEGACY_SLIDE_MONITORING_REMOVED`）。
- 未配置 HertzBeat 时允许 Slide API 正常启动，待管理员在设置页完成配置后立即生效。

## 从 Slide 免登跳转至 HertzBeat（可选）

如果希望在资源详情页点击「在 HertzBeat 中查看完整图表」时自动携带认证（无需再次登录 HertzBeat），且 Slide 中 HertzBeat 认证方式为**账号密码（`password`）**，可将 [slide-sso.html](slide-sso.html) 放入或只读挂载到 HertzBeat 容器的 `/opt/hertzbeat/dist/slide-sso.html`（无需重启容器，无需修改 `sureness.yml`，该文件已命中默认放行规则 `/**/*.html===get`）：

```yaml
volumes:
  - ./deploy/hertzbeat/slide-sso.html:/opt/hertzbeat/dist/slide-sso.html:ro
```

- 点击跳转时，前端通过原生 `<a target="_blank" rel="noopener noreferrer">` 在新标签页打开同源轻量中转页 `/hertzbeat-jump?monitorId=<id>&expectedOrigin=<uiOrigin>` 或通用监控管理白名单目标 `/hertzbeat-jump?target=monitors&expectedOrigin=<uiOrigin>`（`monitorId` 与 `target` 严格互斥，绝不接受任意 `next` 路径；避免 `window.open` 在嵌入式 WebView 中被打开为独立弹窗，且不启动主应用壳与 WebSocket）。中转页调用 `POST /api/monitoring/hertzbeat/sso-session`：后端先检测 `slide-sso.html` 是否存在（含标记 `<!-- slide-hb-sso -->`），再以密码模式向 HertzBeat 签发新会话并返回 `uiOrigin`；中转页核对 `expectedOrigin` 一致后，通过 `location.replace` 将 URL fragment（`#t=...&r=...&u=...`，不会发送给 HTTP 服务端）交由 `slide-sso.html` 写入 `localStorage` 后跳转至目标 `/monitors/<id>` 或 `/monitors`。
- 若未放置 `slide-sso.html`、处于静态 `token` 模式或 `sso-session` 返回其他可回退错误，中转页会查询 `GET /api/monitoring/hertzbeat/capabilities` 获取服务端 `uiOrigin` 并自动回退至 `<uiOrigin>/monitors/<id>` 或 `<uiOrigin>/monitors`；但若 `sso-session` 返回 `401`（未登录或会话过期）、`403`（无权访问）、`409` `HERTZBEAT_NOT_ENABLED`（未启用集成）或 `503` `SESSION_REFRESH_UNCONFIRMED`（会话刷新结果待确认），中转页会直接停留在错误页提示用户，**不会**调用 `capabilities` 或回退至直链；若 `expectedOrigin` 与服务端最新 `uiOrigin` 不一致，同样停止跳转并提示返回 Slide 刷新。
- **适用边界**：
  - 浏览器会拿到当前已配置 HertzBeat 账号的真实 JWT（若为 `admin` 账号则具备对应完整权限），仅建议用于互信的内网小团队。
  - `POST /api/monitoring/hertzbeat/sso-session` 会拒绝服务主体（`principalKind === 'service'`）与带 `resourceBoundary` 的委托上下文；但实例级 `instanceScopes` 不触发 `resourceBoundary`，因此任意持有查看权限（`metric:view` / `instance:view` / `servers:view` / `network_devices:view` / `config:view` / `admin:*`）的人类用户均可获取该共享 HertzBeat JWT。
  - 后端探测的是 `apiOrigin/slide-sso.html`；在内外网分流（`uiOrigin !== apiOrigin`）部署时，`uiOrigin` 对应的反向代理也必须暴露 `/slide-sso.html`，否则浏览器会直接跳转至 `uiOrigin/slide-sso.html` 而不会自动回退。
  - `slide-sso.html` 依赖默认规则 `/**/*.html===get` 免认证访问，会接受任意链接携带的 fragment 令牌（`#t=...`）；脚本仅保留 `user` 中的白名单字段（`name` / `avatar` / `email` / `role`），并将 `next` 严格限制为同源非自身路径。

## 飞书渠道回执

独立飞书接收端（`receipt-feishu.ts`）与 [回执 Compose 文件](receipts.overlay.yaml) 保持可用：

1. 将飞书机器人 URL、签名密钥与两枚独立的 32 字节小写十六进制令牌保存到凭据文件，准备 `channels.json`（如 `[{"id":"feishu-oncall","label":"飞书告警","tokenFile":"/etc/slide/receipt-channels/feishu-oncall.token"}]`）。
2. 在生产 Compose 命令后叠加 `-f deploy/hertzbeat/receipts.overlay.yaml` 启动接收端；停用写入后保留 `SLIDE_HERTZBEAT_RECEIPTS_READ=true` 仍可只读查阅已入库回执。
3. 在 HertzBeat 中使用 [飞书模板](receipt-feishu-template.ftl)（或值班分组场景使用 [值班回执模板](receipt-feishu-oncall-template.ftl)）配置 Webhook 通知策略，并在 Slide **「事件中心 → 通知投递」** 查看回执状态。

## 模板优化与版本化（`define/`）

[define/](define/) 目录基于 Apache HertzBeat 1.9.1 / 2.0-SNAPSHOT 内置模板（保留原 Apache-2.0 许可证头）保存了 8 份版本化覆盖文件，供 Slide 详情页动态模板读取（`#1195`）与容器重建/升级后可重复导入使用：

- 数据库：[app-mysql.yml](define/app-mysql.yml)、[app-postgresql.yml](define/app-postgresql.yml)、[app-oracle.yml](define/app-oracle.yml)、[app-dm.yml](define/app-dm.yml)
- 服务器：[app-linux.yml](define/app-linux.yml)、[app-ubuntu.yml](define/app-ubuntu.yml)、[app-centos.yml](define/app-centos.yml)
- 网络设备：[app-huawei_switch.yml](define/app-huawei_switch.yml)

> **未纳入模板说明**：`snmp_if_mib` 不在 Apache HertzBeat 1.9.1 / 2.0-SNAPSHOT 发行版内置 `define/` 目录中，本仓库不凭记忆伪造；若运行中的 HertzBeat 实例已存在自定义 `snmp_if_mib` 模板且需要版本化，请先通过 `GET /api/apps/snmp_if_mib/define/yml` 导出后再补充。

### 主要调整摘要

所有覆盖文件均**保留原有 `params`、组名（`name`）、字段名（`field`）、字段类型（`type`）与 `priority: 0` 可用性组**，不破坏既有监控任务、16 项核心指标目录与告警规则引用：

| 模板 | 关键修复与调整 |
|---|---|
| `mysql` | 修复 `performance.qps` 与 `status.qps` 的反转公式 `uptime / questions` 为 `(uptime != null && uptime > 0 && questions != null) ? (questions / uptime) : null`（`uptime <= 0` 或缺失时返回空值而非除零或伪造 `0`），中文标注为「平均每秒查询数（开机至今均值）」（并修正 `status.qps` 原 `en-US` 误写 `Com Insert`）；修正 `innodb_buffer_hit_rate` 中文「命中数」→「InnoDB 缓冲池命中率（累计）」；将 MySQL 8+ 已移除的 `cache`（`priority: 80`）与底层 `handler`（`priority: 81`）设为 `visible: false`；为累计计数器补充「（累计）」；整理可见组 `priority`；内嵌 `database_size`（90）、`session_snapshot`（92）、`workload_rank`（93）。 |
| `postgresql` | 修正 `state.blks_read` / `state.blks_hit` 单位 `blocks per second` → `blocks`；移除 `activity.running` 误标单位 `sbc`；修正 `buffer.written_directly_by_backend` 中文「后台写入到数据文件」→「后端进程直接写入（累计）」；为累计计数器与累计命中率补充「（累计）」；整理可见组 `priority`；内嵌 `database_size`（90）、`instance_uptime`（91）、`session_snapshot`（92）、`workload_rank`（93）。 |
| `oracle` | `performance.qps` 实际查询 `gv$sysmetric` 的 `I/O Requests per Second`，保持字段名 `qps` 兼容并将中文/单位修正为「每秒 I/O 请求数」/ `iops`；`performance.mbps`（`I/O Megabytes per Second`）单位 `mbps` → `MB/s`；`cache_hit_ratio` 两项补充单位 `%`；`tablespace.bytes` 中文「字节数」→「大小」（保持 `unit: MB`）；`wait.*`（`v$active_session_history.time_waited`）单位 `ms` → `us` 并标注「（累计）」；`slow_query.per_secs` 中文「每秒执行数」→「平均执行耗时」，`cpu_secs` →「CPU 耗时（累计）」，其余累计列补充「（累计）」；修正 `users` 原 `ja-JP` 误写；整理 `priority`；内嵌 `instance_uptime`（91）、`session_snapshot`（92）、`workload_rank`（93）。 |
| `dm` | 原生 `basic` 补充 `VERSION`（经 `SYS."V$VERSION"` 首行 `BANNER` 采集数据库版本）；`status` / `thread` 无公式或单位错误；内嵌 `database_size`（90）、`instance_uptime`（91）、`session_snapshot`（92）、`workload_rank`（93），避免全量导入时丢失摘要与运行快照组。 |
| `linux` / `ubuntu` / `centos` | `basic` 改用 `parseType: oneRow` 并优先读取 `/etc/os-release` 发行版名称（回退 `/etc/redhat-release` 与 `uname -r`）作为 `version`；修正 `memory`、`disk_free`、`interface` 容量/流量单位 `Mb` → `MB`；修正 `disk.write_rate`（`vmstat 1 1` 第 16 列实为 CPU `wa`）中文/单位为「I/O 等待占比（开机至今均值）」/ `%`；为 `cpu.interrupt` / `context_switch`、`disk.block_read` / `block_write`（`vmstat 1 1` 首行开机均值）标注「（开机至今均值）」；为 `interface.receive_bytes` / `transmit_bytes` 标注「（累计）」；将 `disk_free` 调至 `priority: 3`（位于 `disk` 与 `interface` 之前）。 |
| `huawei_switch` | **仅**修正 `interfaces.speed`（`ifSpeed / 1000 / 1000`）单位 `MB/s` → `Mbps`，并为 `in_octets` / `out_octets` / `in_discards` / `in_errors` / `out_discards` / `out_errors` 补充「（累计）」。**未修改 `params`**（保留 `community` / `authPassphrase` / `privPassphrase` 的 `type=1` 文本定义）；请与 `#1192` 第 6 项（`huawei_switch` `PUT /api/monitor` 复验）分开应用与验证。 |

其他说明：

- **瞬时速率边界**：HertzBeat 模板 `calculates`（JEXL）仅支持单次采样行内计算，无法跨采样点做 `(v2 - v1) / (t2 - t1)` 差分；因此 MySQL `qps` 明确标为开机至今均值，累计计数器统一标注「（累计）」。真实瞬时速率依赖 `#1193` `#10` / `#11`。
- **内部快照与报表组不停采**：`PUT /api/apps/define/yml` 会整份替换模板，因此 4 份数据库模板已直接内嵌 `database_size`、`instance_uptime`、`session_snapshot`、`workload_rank`（非零优先级 `90–93`，沿用各模板 `basic` 组的 JDBC 连接与 `^_^password^_^` 占位符）。在 Slide 详情页中，`session_snapshot` / `workload_rank` 仍由 `HIDDEN_DISPLAY_GROUP_IDS` 默认隐藏，而 `database-snapshots.ts` 与 `report-monitoring.ts` 通过 `approvedOnly: true` 读取静态 `native-display-catalog.ts` 并按字段名映射（不受 `visible` 与展示标签影响）。
- **SSH 私钥输入提示占位符**：为通过公开仓库秘密扫描（`scripts/ci/check-secrets.mjs`），`mysql`、`postgresql`、`linux`、`ubuntu`、`centos` 的私钥 textarea UI `placeholder` 已替换为 `'Paste PEM private key'`（仅影响 HertzBeat 表单提示文字）。
- **保留未改动的上游 SQL 差异**（待真实库实测再另行评估）：Oracle `wait` 组上游 `calculates` 将 `scheduler_wait_time` 映射到 `Idle`、`network_wait_time` 映射到 `Other`，且 `tablespace` SQL 中 `from dba_data_files` 前含全角空格；本次未改动 SQL。

### 导入与持久化方式

> **注意**：在 HertzBeat 1.9.1 / 2.0-SNAPSHOT 中，`AppServiceImpl.refreshStore()` 在未显式配置对象存储时**默认使用数据库存储（`DatabaseAppDefineStoreImpl`，持久化在 `/opt/hertzbeat/data` 内的 `hzb_define` 表）**，启动时会先加载 JAR 内置模板再以 `hzb_define` 覆盖。若仅挂载 `/opt/hertzbeat/define/app-*.yml` 而在默认 `DATABASE` 模式下未导入，新文件不会覆盖已有 `hzb_define` 记录，也不会在运行时热更新。

#### 方式一：通过 Web UI 或 REST API 导入（推荐，适用于默认 `DATABASE` 存储）

1. 导入前先备份当前运行中的模板 YAML（请先通过管理员登录获取临时令牌，勿将凭据写入仓库或日志）：

   ```bash
   export HERTZBEAT_ORIGIN="http://<hertzbeat-host>:1157"
   # 通过 HertzBeat 登录后导出 HERTZBEAT_TOKEN（仅驻留当前 Shell）
   curl -fsS -H "Authorization: Bearer ${HERTZBEAT_TOKEN}" \
     "${HERTZBEAT_ORIGIN}/api/apps/mysql/define/yml" > /tmp/app-mysql.backup.json
   ```

2. 通过 **HertzBeat Web UI**（「监控模板 → 选择对应应用 → 编辑 → 粘贴 `deploy/hertzbeat/define/app-<app>.yml` 全文 → 保存」），或调用 **`PUT /api/apps/define/yml`** 批量导入（`applyMonitorDefineYml` 会校验 YAML、写入 `hzb_define` 并立即刷新同 `app` 现有任务的采集定义，**无需重启 HertzBeat**）：

   ```bash
   for file in deploy/hertzbeat/define/app-*.yml; do
     echo "Applying ${file}..."
     node -e 'const fs = require("node:fs"); process.stdout.write(JSON.stringify({ define: fs.readFileSync(process.argv[1], "utf8") }));' "${file}" \
       | curl -fsS -X PUT \
         -H "Authorization: Bearer ${HERTZBEAT_TOKEN}" \
         -H "Content-Type: application/json" \
         --data-binary @- \
         "${HERTZBEAT_ORIGIN}/api/apps/define/yml"
     echo
   done
   ```

   > 若只需分批导入（例如暂缓 `app-huawei_switch.yml`），请将循环中的通配符替换为具体文件列表。

3. **持久化与生效**：
   - 只要 HertzBeat 容器的 `/opt/hertzbeat/data`（或外部元数据库）持久化保留，容器重建/升级后 `hzb_define` 中的覆盖记录不会丢失；若从空数据卷重建，重新执行步骤 2 即可。
   - Slide 后端对 `GET /api/apps/:app/define` 做了最长 60 秒内存缓存，等待 ≤60 秒后刷新详情页（或在「系统设置 → HertzBeat 集成」重新保存一次以立即清空缓存）即可生效。
   - **回退方式**：推荐通过 HertzBeat Web UI 或 `PUT /api/apps/define/yml` 重新导入步骤 1 备份 JSON（`Message<String>`）中 `data` 字段里的原始 YAML（或直接导入上游 JAR 内的 `define/app-<app>.yml`），以在保留现有监控任务的前提下热恢复定义：

     ```bash
     node -e 'const fs = require("node:fs"); const { data } = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); if (typeof data !== "string" || !data) throw new Error("Missing define YAML in backup data field"); process.stdout.write(JSON.stringify({ define: data }));' /tmp/app-mysql.backup.json \
       | curl -fsS -X PUT \
         -H "Authorization: Bearer ${HERTZBEAT_TOKEN}" \
         -H "Content-Type: application/json" \
         --data-binary @- \
         "${HERTZBEAT_ORIGIN}/api/apps/define/yml"
     ```

     > 注意：`DELETE /api/apps/<app>/define/yml` 在该 `<app>` 存在任意监控任务时会直接报错拒绝（`Can not delete define which has monitoring instances.`）；即使 `<app>` 下没有监控任务，`DatabaseAppDefineStoreImpl.delete` 与 `LocalFileAppDefineStoreImpl.delete` 也不会自动重新加载 `jarAppDefineStore`，`getAppDefine(app)` 会持续抛出 `IllegalArgumentException`，直到重启 HertzBeat 才会重新加载 JAR 默认模板。

#### 方式二：单文件只读挂载（仅当 HertzBeat 模板存储显式切换为 `FILE` 时）

若已将 HertzBeat 对象存储切换为本地文件模式（`ObjectStoreDTO.Type.FILE`），可按**单个文件**只读挂载至 `/opt/hertzbeat/define/` 并重启 HertzBeat（虽然 `AppServiceImpl.refreshStore()` 会先加载 `jarAppDefineStore` 再加载 `appDefineStore`，但仍建议按单文件只读挂载，避免挂载整个 `define/` 目录而遮蔽该目录下其余本地自定义文件）：

```yaml
volumes:
  - ./deploy/hertzbeat/define/app-mysql.yml:/opt/hertzbeat/define/app-mysql.yml:ro
  - ./deploy/hertzbeat/define/app-postgresql.yml:/opt/hertzbeat/define/app-postgresql.yml:ro
  - ./deploy/hertzbeat/define/app-oracle.yml:/opt/hertzbeat/define/app-oracle.yml:ro
  - ./deploy/hertzbeat/define/app-dm.yml:/opt/hertzbeat/define/app-dm.yml:ro
  - ./deploy/hertzbeat/define/app-linux.yml:/opt/hertzbeat/define/app-linux.yml:ro
  - ./deploy/hertzbeat/define/app-ubuntu.yml:/opt/hertzbeat/define/app-ubuntu.yml:ro
  - ./deploy/hertzbeat/define/app-centos.yml:/opt/hertzbeat/define/app-centos.yml:ro
  - ./deploy/hertzbeat/define/app-huawei_switch.yml:/opt/hertzbeat/define/app-huawei_switch.yml:ro
```

## 补充采集模板（JSON）

以下 JSON 定义是数据库补充采集组的规范来源，并已按需合并入 [define/](define/) 中对应的 4 份数据库覆盖模板（由 `apps/db-ops-api/src/monitoring/hertzbeat/define-templates.test.ts` 校验 SQL 与字段一致性）；如手工维护原版模板，也可继续按需合并到对应 `metrics` 段落中：

- **数据库列表摘要**：[database-summary/metrics.json](database-summary/metrics.json)（四种数据库的补充摘要组，使用 `oneRow` 与非零优先级）。
- **PostgreSQL 运行快照**：[postgresql/operational-snapshots.json](postgresql/operational-snapshots.json)（活跃会话与高耗时 SQL 排行）。
- **MySQL 8.4 运行快照**：[mysql-8.4/operational-snapshots.json](mysql-8.4/operational-snapshots.json)（依赖 `performance_schema` 与语句摘要采集）。
- **Oracle 运行快照**：[oracle/operational-snapshots.json](oracle/operational-snapshots.json)（基于 `v$session` 与 `v$sqlstats` 的只读会话快照及 `sql_id` 指纹排行）。
- **达梦 DM8 运行快照**：[dm/operational-snapshots.json](dm/operational-snapshots.json)（基于 `V$SESSIONS`、`V$TRXWAIT` 与 `V$SQL_HISTORY` 的只读会话快照及 MD5 语句指纹排行，依赖 `ENABLE_MONITOR=1`）。
