# HertzBeat 监控接入

Slide 资源详情使用独立 HTTPS 静态站。事件中心从 Slide 读取授权范围内的告警和聚合事件。Slide 的专用进程读取受限入口，由该入口持有 HertzBeat 1.9.1 服务凭据并使用固定的读取操作。

## 构建与发布

1. 用 [查看器构建命令](../../integrations/hertzbeat-viewer/README.md#构建) 生成完整静态目录。与 Slide 前端按消息协议 v4 配对部署。
2. 准备 Slide 和查看器各自的 HTTPS origin。用现有 Node 执行以下命令生成双方 CSP 配置，输出目录内的两个同名文件须可创建。

   ```bash
   node deploy/hertzbeat/configure-https.mjs "$SLIDE_ORIGIN" "$SLIDE_HERTZBEAT_VIEWER_ORIGIN" "$HERTZBEAT_DEPLOY_CONFIG_DIR"
   ```

3. 配置下面的来源和凭据环境。使用仓库现有生产部署环境及镜像准备流程，在仓库根目录合并部署模板。

   ```bash
   docker compose -f compose.production.yaml -f deploy/hertzbeat/compose.overlay.yaml config --quiet
   docker compose -f compose.production.yaml -f deploy/hertzbeat/compose.overlay.yaml up -d
   ```

查看器的目录和证书分别通过 `HERTZBEAT_STATIC_VIEWER_DIR`、`HERTZBEAT_VIEWER_TLS_CERT`、`HERTZBEAT_VIEWER_TLS_KEY` 注入。发布端口和地址由 `HERTZBEAT_VIEWER_HTTPS_PORT` 与 `HERTZBEAT_VIEWER_BIND` 指定。Slide 与查看器各自的证书都须受验收浏览器信任。若浏览器无法验证查看器证书，Slide 可以正常打开，但嵌入页无法连接。私钥应由查看器服务用户读取。受限入口通过只连接 Slide API 和读取服务的网络访问，跨主机部署时使用入口 TLS 配置 `HERTZBEAT_READER_TLS_CERT` 和 `HERTZBEAT_READER_TLS_KEY`，并将 Slide 读取地址设为相应 HTTPS origin。

## 来源、权限与凭据

- `SLIDE_HERTZBEAT_SOURCE_ID` 是运维方确认的安装实例键。恢复仓库、重装源或更换同名部署时，分别核实历史归属和绑定后再启用。
- `HERTZBEAT_READER_UPSTREAM_ORIGIN` 指向可信 HertzBeat 1.9.1。生产读取服务通过 `HERTZBEAT_UPSTREAM_TOKEN_FILE` 挂载专用、有期限的 HertzBeat API 令牌。这个版本的原生令牌具备管理权限，故仅由受限入口使用。Slide 仅持有由 `HERTZBEAT_SERVICE_TOKEN_FILE` 注入的独立随机服务令牌。轮换文件后重建读取服务和 Slide API，并在原系统撤销旧令牌。监控目标的采集凭据仍由 HertzBeat 管理，调查直连继续使用 Slide 受控凭据。
- `SLIDE_HERTZBEAT_VIEWER_ORIGIN` 指向 HTTPS 静态来源。配置独立的 HertzBeat 管理链接时，使用 `SLIDE_HERTZBEAT_ADMIN_UI_ORIGIN`。管理页继续使用 HertzBeat 管理授权。
- `HERTZBEAT_READER_WAREHOUSE=duckdb` 启用已验证的 DuckDB 路径。近期固定范围能裁剪至事件绝对时间窗。达到源端样本限制、缺失实际边界采样或维度覆盖不足时，结果标为覆盖不完整。保留范围外或其他存储类型显示不可回查。
- Slide 查看授权、调查授权以及源端受限读取各自生效。浏览器只从独立静态站加载文件，从 Slide 取得授权数据。读取服务不转发用户提交的 URL、路径、仓库表达式、写入或导出。

## 绑定与告警归属

`SLIDE_HERTZBEAT_BINDINGS` 接受 JSON 数组，每项填写 `sourceId`、`resourceKind`、`resourceId`、`resourceHost`、`resourcePort`、`app`、`monitorId`、`monitorHost`、`monitorPort`、`monitorInstance`、`monitorRevision` 和 `verifiedFromMs`。Oracle 还需明确 `database`。直连 MySQL 或 Oracle JDBC URL 只在完整地址、端口和数据库与该绑定一致时通过核验。

`monitorRevision` 填源任务当前 `gmtUpdate` 的精确值。`verifiedFromMs` 填确认目标后第一条可归属样本的 Unix 毫秒时间。仅在确认历史键在所选保留窗内专属此任务时填写 `historyFromMs`。告警和调查采信继续使用绑定中核实的任务修订。模板变更、任务编辑、暂停或恢复后，核实目标、采集定义和新样本，再更新相关证据绑定及历史起点。换目标优先新建任务和专属历史键。

只读指标查看器根据绑定任务当前的可见采集组和模板字段刷新目录。新的数值字段和采集组通过目标及协议校验后自动出现。模板重调度后，当前任务的实时样本须匹配字段定义。新定义的趋势从已验证的任务重调度时点开始，并剔除可能跨过该时点的聚合桶。已审核且采集语义未改、任务修订仍匹配绑定的字段可以使用启用时核实的历史范围。模板编写者应只将获准展示的观测数据声明为数值指标。

`SLIDE_HERTZBEAT_ALERT_RULE_BINDINGS` 每项指定 `ruleId`、`monitorId`、`metricId`、`verifiedFromMs`。批准的原生实时规则显式限定应用、指标组及任务 ID，使用如下谓词顺序。

```text
equals(__app__,"postgresql") && equals(__metrics__,"connection") && equals(__instance__,"<native-monitor-id>") && active > <threshold>
```

读取服务用规则定义和任务元数据验证关联，规则后半部分使用该指标字段的单项比较，可再限定一个已知维度。只有信任该 HertzBeat 的告警写入来源，并已隔离或关闭不受信任的外部告警上报时，才设置 `HERTZBEAT_READER_NATIVE_ALERTS_ONLY=true`。原生告警列表会保留事件标签，但不能单独证明发件来源。未确认或已变化的映射进入管理员待关联队列。可见的组成员和数量取决于查看者权限。

同步保存页进度和发生周期，源端首页、数量或重叠页发生变化后重扫。源端缺项或读失败按未知或待核对呈现，恢复以明确的源端时间为依据。HertzBeat 重触发后可能覆写同一指纹的旧记录，轮询未见到的转换只能保留未知。调查通过现有工作台、权限、审批和复测，保存冻结的源告警事实和指标时间窗。原始指标样本保留七天，随后继续保留窗口、覆盖状态和调查引用。


## 平台探活与监控边界

在 HertzBeat 1.9.1 用内置「网站监测」模板为 Slide 创建两个独立任务，分别探测 `/api/health` 和 `/api/health/ready`。选用可达的可信入口和固定地址，保持默认成功状态码，使用直接响应，不经登录或重定向。保持任务标签为空。分别创建实时指标阈值规则，模板示例如下，将 `MONITOR_ID` 换成对应任务 ID。

```text
equals(__app__,"website") && equals(__metrics__,"summary") && equals(__instance__,"MONITOR_ID") && equals(__available__,"down")
```

`SLIDE_HERTZBEAT_PLATFORM_ALERTS` 同时注入 Slide API 和读取服务。每项 JSON 填 `probe`（`liveness` 或 `readiness`）、`monitorId`、`ruleId`、`verifiedFromMs`（毫秒）、`monitorHost`、`monitorPort`、`monitorInstance`、`monitorRevision`（原始 `gmtUpdate`）和布尔值 `https`。按相应任务真实协议填写。任务或内置模板的采集定义变更后重新验收。平台告警及含平台告警的成员详情需有事件与系统配置查看权限。

Slide 常态监控采集、规则评估、告警聚合与监控通知统一由配套 HertzBeat 承担；Slide 不再内置常态采集调度、旧规则评估、告警升级或手动聚合接口。保留历史投递状态、原告警和渠道引用，以便按现有权限在事件中心「历史告警 / 聚合事件 → 历史归档」查阅只读归档记录。共享通知工作器继续处理报表等业务通知。HertzBeat 事件和调查证据继续可读。数据库详情和新报表读取已批准的监控采样，模板缺项或监控未就绪会明确显示。库端直连取证仅由获授权的正式 AI 调查工具执行。已保存的报表、SQL 审核与历史容量快照按权限查阅。

### 旧部署升级与接管检查

从包含旧版 Slide 监控采集的环境升级到本版本时，生产模式（`NODE_ENV=production`）会在打开监听端口前强制执行以下接管检查：

1. **未接入 HertzBeat 的旧基础 Compose 部署**：仅运行 `compose.production.yaml` 而不合并 `deploy/hertzbeat/compose.overlay.yaml`（缺少 `SLIDE_HERTZBEAT_SOURCE_ID`、`SLIDE_HERTZBEAT_READ_ORIGIN` 或读取令牌）时，Slide API 会直接拒绝启动（`HERTZBEAT_MONITORING_SOURCE_REQUIRED`），避免在旧采集与告警停用后静默丢失监控。
2. **显式注入旧开关的部署**：升级前环境若显式设置了 `SLIDE_HERTZBEAT_MONITORING_CUTOVER=false` 或 `METRICS_COLLECTION_ENABLED=true`，Slide API 会在启动阶段直接退出（`LEGACY_SLIDE_MONITORING_REMOVED`）。升级前须先移除这两项已退役开关（或确认不再依赖旧开关），并完成 HertzBeat 监控任务与规则迁移。
3. **升级后告警接管核对**：合并部署启动后，检查 `GET /api/platform/status` 中 `sync.state` 为 `fresh` 且 `liveness` / `readiness` 正常，确认事件中心能正常同步 HertzBeat 告警与聚合事件，同时可在「历史告警 / 聚合事件 → 历史归档」中只读查阅升级前的历史 Slide 告警记录。

## 本机 Webhook 回执试点

`receipt-pilot.mjs` 是独立的本机 Webhook 接收端。使用当前 Node 22 容器运行，和 HertzBeat 同在受控容器网络，监听 8080 且仅供该网络访问。通过 `HERTZBEAT_WEBHOOK_TOKEN_FILE` 和 `SLIDE_RECEIPT_TOKEN_FILE` 注入两个不同的随机 64 位小写十六进制令牌。设置 `SLIDE_RECEIPT_ORIGIN` 为接收端可达的受控 Slide API origin，`RECEIPT_SPOOL` 为接收端独占的可写目录。连接跨越可信本机网络时使用 HTTPS。

为 Slide API 设置 `SLIDE_HERTZBEAT_RECEIPT_TOKEN_FILE` 为第二个令牌文件，`SLIDE_HERTZBEAT_RECEIPT_CHANNELS` 为逗号分隔的 `webhook-accepted,webhook-failed,webhook-no-response`，在切换模式重启。新建 HertzBeat Webhook 通知模板时使用 `receipt-pilot-template.ftl`，创建三个使用第一个令牌作为 Bearer 的接收人，分别指向接收端的 `/accepted`、`/failed`、`/unknown`。通知策略要用独有标签限定受控告警，策略只绑定三个测试接收人。用已核对的规则和任务建立 Slide 告警关联。只读通知回执以事件和资源权限为准。

接收端观测三个本机结果后记录 HTTP 200、HTTP 503 或连接中断。观察结果采用固定字段上报，失败时保留待上报记录。同一回执上报重试沿用原投递编号。HertzBeat 发起每次通知，Slide 读取接收端观测值。回执可在告警同步后按告警发生周期关联。验收结束可关闭测试通知策略及接收端，并保留告警绑定和 Slide 回执读取配置供复查。

## 飞书渠道回执

HertzBeat 使用原生 Webhook 接收人与通知策略发起投递。独立飞书接收端连接指定机器人、签名并观察结果。Slide API 接收脱敏回执，按监控来源、原告警 ID、发生时间及指纹摘要核对归属。普通账号使用 Slide 原有告警和资源权限查看回执及原告警。

1. 将已批准的飞书机器人 URL 和签名密钥分别保存到运维凭据文件。生成两枚不同的 32 字节随机令牌，使用小写十六进制编码。第一枚用于 HertzBeat 调用接收端，第二枚用于回执上报。Slide API 的目录仅放渠道目录和上报凭据。下面是 `channels.json` 示例。

   ```json
   [{"id":"feishu-oncall","label":"飞书告警","tokenFile":"/etc/slide/receipt-channels/feishu-oncall.token"}]
   ```

   `HERTZBEAT_FEISHU_CHANNEL_ID` 与上述 ID 相同。将记录中的 token 文件与 `HERTZBEAT_FEISHU_RECEIPT_TOKEN_FILE` 指向同一份凭据。用 `HERTZBEAT_RECEIPT_CATALOG_DIR` 挂载渠道目录。分别用 `HERTZBEAT_RECEIVER_TOKEN_FILE`、`HERTZBEAT_FEISHU_WEBHOOK_URL_FILE`、`HERTZBEAT_FEISHU_SIGNING_SECRET_FILE` 提供其他文件。凭据需供容器 UID 10001 读取，单独建立可写的 `HERTZBEAT_FEISHU_SPOOL_DIR`，一个接收端实例独占一个目录。
2. 用 `HERTZBEAT_NOTIFICATION_NETWORK` 指定 HertzBeat 和接收端共用、能访问飞书 HTTPS 的受控容器网络。部署时将 [回执 Compose 文件](receipts.overlay.yaml) 加到现有生产和 HertzBeat Compose 文件之后。它新增一个接收端和专用上报网络。跨主机时为 HertzBeat 到接收端、接收端到 Slide API 配置受信的 HTTPS。
3. 在 HertzBeat 创建 Webhook 模板，使用 [飞书模板](receipt-feishu-template.ftl)。新建 Webhook 接收人，设置受控网络上的 `http://hertzbeat-feishu-receipt:8080/webhook` 和第一枚 Bearer 令牌。通知策略按核准规则标签限定范围。同一告警只保留一条通往该机器人的投递路径。告警规则关联须按前述配置核对。
4. 在 Slide「事件中心 → 通知投递」核对渠道、结果、发生时间及告警入口。HTTP 2xx 且飞书 `code=0` 表示机器人接收成功。HTTP 出错或飞书返回非零业务码表示失败。无可判定响应显示结果未知。正在投递时进程中断，启动后上报已保存的结果或未知。只有上报 Slide 的回执可以重试。待上报目录达到容量时，接收端会拒绝新的请求。Slide 拒收的记录保存在独占目录内供运维核对。
5. 凭据轮换后重建相关接收端和 API。渠道指向另一机器人时分配新渠道 ID。更换 HertzBeat 来源时使用新上报凭据和独立的待上报目录。停用写入后，保留 `SLIDE_HERTZBEAT_RECEIPTS_READ=true` 可继续查看已入库回执。

### 值班范围、重复提醒与恢复

值班通知模板使用 [回执模板](receipt-feishu-oncall-template.ftl)，为每条告警带上原生身份、状态和可读消息。保留一个启用的飞书策略，使用明确的入群标签，按资源、故障和维度分组。配置等待 30 秒、组间隔 300 秒、HertzBeat 重复间隔 0 秒。独立飞书接收端按发生周期控制首次发送、四小时重复提醒与一次恢复。HertzBeat 1.9.1 会复用已恢复组的调度时间，因此新发生周期可能等到下一次分组调度。四小时提醒从上一次实际尝试开始计算，于四小时后的首个分组通知时发送。

接收端用待上报目录中的 `notice-window.json` 记录脱敏发生周期和时间。有一次触发尝试后才发对应恢复。无可确认结果时保留回执。接收端可以重试向 Slide 上报回执。控制通知时间与回执落盘使用同一个持久目录，迁移接收端实例时一并迁移。

飞书地址解析与 TLS 握手共用 8 秒，首个握手遇到暂时性连接错误时，可在 POST 创建前再建连一次。认证 TLS 完成后，单次 POST 有独立的 15 秒响应时间。发送后缺少可判定响应时记录未知。运维日志提供投递编号及失败阶段。HertzBeat 1.9.1 在独立的 6 秒后可能先记录 Webhook 超时，接收端继续观察飞书响应并上报 Slide，使用该笔回执确认渠道结果。

资源可用性事件使用 `<app>.availability` 告警绑定。只允许已核对的优先级为 0 的采集组与任务。数据库使用 JDBC，服务器使用 SSH，目标网络设备使用 SNMP。集成按采集信号解释故障，告警可在事件中心关联到资源，可用性历史序列标记为不支持。每条挂载点或接口规则绑定明确的资源和维度。入群前验证触发和恢复分别获得渠道回执，并以普通账号打开对应发生周期。

### 数据库列表摘要

[数据库摘要定义](database-summary/metrics.json)记录四种数据库的补充采集组。合并到对应应用模板的 `metrics`，每组沿用现有 `basic` 组的 JDBC 连接参数并使用 `oneRow`。将字段声明为无维度的数值，`aliasFields` 填字段名，`calculates` 使用同名字段映射。已有 MySQL 运行时长使用 `status.uptime`，Oracle 容量使用原有 `tablespace` 数据文件明细。补充组运行在非零优先级。

保存模板后，核对相关已启用任务的新作业和实际样本，再核对 Slide 绑定的任务修订及已批准采集指纹。保留经过验证的告警归属和历史数据边界，按普通账号检查列表和已有事件。数据库大小的口径以列表列头说明为准。

### PostgreSQL 纳管试点

启用 `SLIDE_HERTZBEAT_MANAGED_POSTGRES=true`。Slide API 和受限入口分别读取同一个 `SLIDE_HERTZBEAT_WRITE_TOKEN_FILE`，写令牌独立于既有读令牌。受限入口只对写令牌开放 `POST /v1/manage-postgres`，并使用 `HERTZBEAT_BINDINGS_DB_HOST`、`HERTZBEAT_BINDINGS_DB_PORT`、`HERTZBEAT_BINDINGS_DB_NAME`、`HERTZBEAT_BINDINGS_DB_USER` 和 `HERTZBEAT_BINDINGS_DB_PASSWORD_FILE` 读取 Slide 平台库。该 MySQL 账号仅需 `hertzbeat_managed_monitors` 表的 SELECT 权限。先运行 Slide 的正常迁移，再启用受限入口。

将 [PostgreSQL 快照定义](postgresql/operational-snapshots.json) 合并到原版 PostgreSQL 模板的 `metrics`，两组 JDBC 密码字段沿用原版 `basic` 组的参数占位符。监控账号需能查看目标库的会话统计和 `public.pg_stat_statements`。新增试点使用可从采集器访问的固定 IPv4 地址。Slide 保存独立的可选调查凭据，监控凭据由 HertzBeat 保存。创建回执未知时，资源列表提供「核对监控」，按稳定任务身份回读。退役会暂停采集并留存任务绑定。监控规则仍从原生管理端维护，资源事件沿用既有规则和任务的受审核绑定。

### MySQL 8.4 纳管试点

Slide API 和受限入口同时启用 `SLIDE_HERTZBEAT_MANAGED_MYSQL84=true`。沿用同一写令牌、绑定表和读账户。MySQL 操作使用 `POST /v1/manage-mysql84`。地址使用采集器可直接访问的固定 IPv4，JDBC URL 根据端点和数据库名生成。试采确认连接可用，首次关联任务时再核对本作业采到的 MySQL 8.4 版本。已确认版本不符的任务会暂停。

将 [采集定义](mysql-8.4/operational-snapshots.json)合并至 MySQL 模板的 `metrics`，沿用 `basic` 组的 JDBC 密码参数占位符。监控账号需要查询指定库及 `performance_schema.threads`、`events_waits_current`、`events_statements_summary_by_digest` 和 `setup_consumers` 所需的权限。打开 Performance Schema 及语句摘要采集。慢 SQL 排行按当前库的语句指纹和累计耗时排序。监控统计包含所观察期间内的多次执行。Slide 正式调查使用可选的独立只读账号，现场会话查询需要 `threads` 和 `events_waits_current` 的读取权限。

保存模板后核对现有 MySQL 任务的版本、目标、采集组指纹和绑定修订，再启用新建。验收时用普通账号核对「试采」、编辑周期、两类样本、退役及历史告警。已有 MySQL 任务的接管需要另行核对关联身份。
