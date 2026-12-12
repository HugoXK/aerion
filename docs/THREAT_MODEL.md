# 安全与隐私威胁模型

本文件是 Aerion 本地工作区的安全基线。它描述资产、信任边界、威胁与对应测试；任何新增外部输入或网络能力都必须先在这里登记。

## 范围与前提

- Aerion 是**单用户、仅回环地址**的本地服务。默认监听 `127.0.0.1`，不提供多租户、公网部署或账号体系。
- `/api/session` 发放一个进程级 Bearer token；所有本地 API 请求都校验该 token。多浏览器窗口共享同一份工作区，这是产品设计，不是跨会话隔离。
- 外部输入包括：飞行档案 JSON、CSV 导入、研究简报、证据 URL/摘要、公开主页快照、观测查询参数、可选的本地模型端点配置与其返回的 JSON。
- 不在范围内：多租户鉴权、公网托管、浏览器扩展、第三方嵌入。

## 资产

| 资产 | 位置 | 泄露影响 |
|---|---|---|
| 飞行档案与备注 | SQLite `state`/`snapshots` | 个人行程与偏好泄露 |
| 研究报告、候选、证据 | SQLite `research`、`research_runs`、`research_events`、`research_approvals` | 未公开行程意图泄露；运行轨迹与审批记录泄露 |
| 公开主页快照 | SQLite `public_profile` | 主动发布，仍受允许列表限制 |
| 本地 API token | 进程内存 | 可读写本地工作区 |
| 依赖与构建产物 | `node_modules`、`dist` | 供应链与静态资源篡改 |

## 信任边界

1. **浏览器 → 本地 API**：Host、Origin、Bearer token、`Sec-Fetch-Site` 校验。
2. **本地 API → 文件系统**：`dist` 路径必须落在构建目录内；数据库路径由启动参数决定。
3. **服务 → 外部 URL**：当前**不在请求时抓取**任何证据 URL；只校验并存储。未来若增加抓取器，必须复用 `server/net_guard.py` 的逐跳校验。
4. **本地模型端点 → 服务**：只在显式配置时启用，仅允许回环 HTTP；请求不带飞行档案，返回的草案必须通过严格 JSON allow-list 与 Mission DSL 校验。
5. **模型/Agent 输出 → UI**：研究结果只接受 `AgentResult` v1；UI 只用文本节点渲染，不解析 prose。模型只能填充任务草案字段，不能写入证据或叙述。

## 威胁与缓解

| 威胁 | 缓解 | 测试 |
|---|---|---|
| SSRF / DNS rebinding：证据 URL 指向回环、链路本地或私网 | `validate_https_url` 在写入时解析主机；拒绝凭据、非 443 端口、`localhost`/`.local`/`.internal`；任一解析结果为非公网即拒绝；`validate_redirect_chain` 对每一跳重新校验 | `server/test_net_guard.py` |
| 存储型 XSS：备注、声明、证据摘要包含 HTML/JS | UI 只使用 `textContent`；CSP 禁止内联脚本与外部脚本；不写 `innerHTML` | `scripts/workspace-smoke.mjs` 注入 `<img onerror=…>` 并断言无元素、无执行；`test:browser` |
| IDOR：读取不属于自己的研究 | 单用户架构下所有研究属于同一工作区；未认证请求返回 401。跨用户隔离不在当前产品范围内，公网部署前必须重做鉴权 | `scripts/workspace-smoke.mjs` 的 401 断言 |
| 公开快照泄露私密字段 | 快照字段**精确允许列表**；发布前校验；撤销写入 `revokedAt`；不含备注、研究、证据 | `test/public-profile`、`server/test_service.py` |
| token 出现在日志/轨迹 | 访问日志关闭；token 不写入响应体之外的持久化文件；错误只返回类型化消息 | `scripts/workspace-smoke.mjs`、代码审查 |
| 依赖高危漏洞 | CI 执行 `npm audit --omit=dev` | `.github/workflows/ci.yml` |
| 仓库中的凭据 | `npm run secrets:check` 扫描受版本控制文件 | `scripts/secrets.mjs`、CI |
| API 被本地循环或误用打满 | 进程内固定窗口限流（240 次/分钟/IP），超限返回 429 | `server/test_net_guard.py` |
| Prompt injection：未来抓取内容进入模型 | 抓取内容只作为数据，不能扩大工具/权限；不自动执行其中指令。当前不抓取外部内容 | 设计约束，新增抓取器时补测试 |
| 私有飞行档案发送给本地模型 | `server/local_model.py` 只序列化用户填写的 title/origins/destination/maxKm/targetVariant/targetAirline/cabin/notes/category/text；ledger、profile、航班号、日期、注册号与备注永不进入请求 | `server/test_local_model.py` 的私有账本排除测试 |
| 本地模型端点被配置成公网或重定向到公网 | 端点必须是 `http` + `127.0.0.1`/`::1`（`localhost` 归一化为数字回环）；拒绝凭据、查询、片段、非 `/v1` 路径；禁用代理与重定向；超时与响应字节上限 | `server/test_local_model.py` 的端点校验、重定向、超时与超限测试 |
| 模型输出越权添加证据、声明或工具 | 只接受固定键集合的 JSON；额外键、非法代码、超长响应与未知实体全部拒绝；草案必须通过 `compile_mission`；任何失败回退确定性编译器 | `server/test_local_model.py`、`bench/plan_eval.py` |
| 模型改写用户已设定的范围 | 显式 origin/distance/aircraft/airline/cabin 优先，模型值只记录为 ignored；草案不创建研究、不调用工具、不发布 | `server/test_local_model.py` 的显式范围测试、`bench/plan_eval.py` 的 scopePreservation |
| 模型不可用导致研究不可用 | 适配器默认关闭；未配置时控件隐藏且确定性流程不变；超时/HTTP/非法响应只回退草案，不阻塞研究执行 | `server/test_local_model.py` 的 disabled/fallback 测试、`scripts/workspace-smoke.mjs` |
| 研究运行时越权调用工具 | `server/research_runtime.py` 使用 allow-list；未注册工具直接拒绝；`write`/`external` 工具必须存在已批准的 `research_approvals` 记录，否则 fail closed | `server/test_scheduler.py` 的未知工具、写入/外部工具审批与预算测试 |
| 旧运行覆盖新结果（僵尸 worker） | 每次运行递增 `fence`，结果、检查点与重试写入同时校验 `fence`、`run_id` 与 `status='running'`；迟到写入记为 `discarded` | `server/test_scheduler.py` 的 fence、取消与过期租约测试 |
| 重试风暴或无限执行 | 每份简报有 `maxAttempts`（1–5）与工具调用预算；退避固定为 5/20/80/300 秒；超时为类型化失败 | `server/test_scheduler.py` 的超时与有界重试测试 |
| 周期任务覆盖已复核证据 | 选定候选或保存复盘会自动暂停调度；恢复备份时禁用调度并把 queued/running 导入为 cancelled | `server/test_scheduler.py` 的调度暂停与备份恢复测试 |
| 路径穿越 | 静态文件解析后必须 `is_relative_to(dist)`；查询参数不拼接路径 | `server/test_service.py` |

## 证据 URL 政策

- 只接受 `https://`、默认端口、无用户名/密码、长度 ≤ 2000。
- 主机名先做本地名称拒绝，再解析；公网与私网混合解析视为失败（rebinding）。
- 当前实现**不发起网络请求**，因此不存在“重定向到私网”的运行时路径；`validate_redirect_chain` 已为未来抓取器固定逐跳校验契约。
- 报错对用户可见，说明是 HTTPS/主机/解析哪一类问题，不吞掉原因。

## 公开快照允许列表

`snapshotVersion`、`kind`、`generatedAt`、`taxonomyVersion`、`aggregates`、`airlines`、`aircraft`、`revokedAt`、`signature`。任何额外字段都会被拒绝，而不是被静默丢弃。

## 变更规则

- 新增对外输入：先在本文件登记威胁与测试，再写代码。
- 新增网络能力：必须调用 `net_guard`，并补 DNS rebinding、私网字面量、重定向链测试。
- 新增公开字段：必须同时更新允许列表和泄露测试。
- 限流、CSP、Host/Origin/token 校验不得为了本地便利而移除；如确需调整，在 PR 中记录理由与回滚方式。
