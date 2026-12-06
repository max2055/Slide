# MAX-175 真实采集到详情页复现

准备仓库声明的 Node、pnpm 和可用的 Docker daemon。从仓库根目录安装依赖、准备 Chromium 并运行现有 Playwright 用例。

```bash
pnpm install --frozen-lockfile
pnpm --filter slide-frontend exec playwright install chromium
MAX175_LIVE_TARGET=1 PLAYWRIGHT_MANAGED_ENV=0 pnpm --filter slide-frontend exec playwright test e2e/max175-live-evidence.spec.ts --workers=1 --reporter=line
```

用例根据仓库 Dockerfile 构建 CentOS Stream 9 目标。Dockerfile 固定官方多架构镜像摘要，`dnf` 从发行版仓库安装真实 OpenSSH、journald 和 Net-SNMP。用例创建本轮独占的 Docker 网络、Linux 目标和 `mysql:8.4` 容器，动态分配目标的回环端口，从实际采集连接查询 `SELECT VERSION()`。退出时回收本轮服务、数据库 schema、容器、数据卷和 Docker 网络。

正式 API 沿用应用的监听地址并使用临时端口。启动前禁用夹具库中的其他预置账号，仅留用本次随机密码初始化的管理员。

- MySQL 和 SSH 各执行两轮真实采集。校验正式查询与采集结果的观测标识、采样时间和值一致，再核对详情页显示的 MySQL 最大连接数、Linux CPU 用户与系统使用率及采样时间。
- Net-SNMP 使用标准 IF-MIB。两轮采集之间传输 2 MiB 文件，校验同一接口的计数器增量、计数器周期和计算速率，再核对详情页显示的速率及采集发现的接口。
- 在服务器「诊断 → 日志」进入及刷新时检查请求记录，确认只有显式点击才发出采集 POST。真实 journald 日志应带事件时间且质量为 `good`。容器无 systemd PID 1，服务状态应为 `unknown`。诊断 POST 使用真实服务和回环 SSH 接入，其余应用请求走正式 Fastify 服务。
- 本用例覆盖指定包执行、正式指标存储和查询，以及浏览器页面显示。适用对象是隔离的 MySQL 8.4、CentOS Stream 9 容器及其 Net-SNMP IF-MIB。生产调度、SSH 信任确认和厂商实机另行验收。

用例打印本轮证据目录。默认保存在 `frontend/test-results-max175-live/` 的独立子目录，可通过 `MAX175_OUTPUT_DIR` 指定父目录。`live-evidence.json` 记录提交、跟踪文件修改状态、实际版本、采集和查询关联，`browser.json` 记录浏览器请求，`cleanup.json` 记录资源回收。`api.private.log` 供本地诊断。

历史环境和原验收结论见 [R5 隔离预览](isolated-preview-R5.md) 和 [R6 journald 实测](acceptance-R6.md)。
