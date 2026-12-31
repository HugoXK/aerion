# 安全与隐私威胁模型

Status: current for `v1.2.0`（本文件正文为中文）. Precedence: [plan/README.md](plan/README.md#0-precedence).

本文件是 Aerion 本地工作区的安全基线。它描述资产、信任边界、威胁与对应测试；任何新增外部输入或网络能力都必须先在这里登记。

## 范围与前提

- Aerion 默认是**单用户、仅回环地址**的本地服务：监听 `127.0.0.1`，`/api/session` 发放一个进程级 Bearer token，所有 `/api/*` 请求校验该 token。
- 可选启用**本机身份层**（`--tenancy` 或 `AERION_TENANCY=1`）。此时控制库保存工作区、成员、会话、邀请与审计；每个工作区是独立 SQLite 文件。浏览器用 HttpOnly `SameSite=Strict` cookie，CLI/脚本可用 Bearer token。
- 本机身份层是**共享同一操作系统账号时的协作/工作流边界**，不是对抗操作系统用户的沙箱。能读取仓库目录的人可以直接打开 SQLite 文件；这不是本层试图防御的威胁。托管版 OIDC、passkey、Postgres + RLS 仍未实现。
- 可选配置**公网来源**（`AERION_PUBLIC_ORIGIN`，必须是 `https://` 源，不含路径、查询或凭据）。此时节点按**托管节点**运行：必须同时启用身份层，否则拒绝启动；会话 cookie 带 `Secure`，响应带 HSTS；`reenter` 一律拒绝，`claim` 只有在节点还没有 owner 且请求带对运维方的引导令牌（`AERION_BOOTSTRAP_TOKEN`，至少 32 字符，只存在于进程环境变量）时才放行，认领完成后即可撤掉；本地会话不能跨工作区切换、不能删除别的 workspace，只有 GitHub 身份可以。服务本身仍只监听回环地址，TLS 由前置反向代理终止；代理必须保留原始 `Host`、覆盖 `X-Forwarded-For`，并且只经过一跳可信代理。
- 托管节点可**自助注册**（`AERION_SIGNUP=open`，默认 `invite`）：未绑定的 GitHub 账号会得到一个自己的个人工作区并直接登录。节点没有 owner 时一律拒绝（`node_unclaimed`）；`AERION_MAX_WORKSPACES`（默认 5，按账号）与 `AERION_MAX_TENANTS`（默认 0 即不限，按节点）在 `POST /api/workspaces` 与注册两条路径上都强制；成员地址是账号自己的 noreply 地址（`<id>+<login>@users.noreply.github.com`），不读取 profile 里的邮箱。运营方用 `AERION_ADMIN_TOKEN`（至少 32 字符，环境变量回退）或 `AERION_ADMIN_TOKEN_FILE`（权限不宽于 `0600` 的令牌文件，逐请求重读，可双令牌无重启轮换、多标签身份）经 `/api/admin/*` 管理租户：查看元数据、暂停、恢复、导出后删除；未配置任一来源时这些路由不存在（404），配置不可用时失败关闭（启动拒绝或 503）。每个 `admin.request` 日志行和运营方审计条目携带标签（未认证为 `unidentified`），不含令牌值；失败尝试在本进程计数并经 `/api/admin/overview` 的 `admin` 字段与日志暴露；可选 `AERION_ADMIN_FAILURE_THRESHOLD`（≥1）在连续失败达到该值时打一条阈值日志，未设置时不触发阈值日志（无内置数值），无新增外发。
- 外部输入包括：飞行档案 JSON、CSV 导入、**同步包 JSON**、**圈子护照/关注/共享包 JSON**、研究简报、证据 URL/摘要、公开主页快照、观测查询参数、可选的本地模型端点配置/访问 key 与其返回的 JSON，以及身份层的姓名/邮箱/工作区名/邀请令牌、**认领表单提交的引导令牌**、**运营控制台提交的运营令牌（`Authorization: Bearer`）**、**GitHub OAuth 回调参数（`code`、`state`、`error`）与 GitHub 令牌端点/用户端点返回的 JSON（含账号数字 id 与登录名）**。
- 不在范围内：浏览器扩展、第三方嵌入、对恶意本机管理员或运营方的数据保密（能读取数据目录的人可以直接打开 SQLite 文件）。运营控制台只返回元数据（名称、数量、体积、时间），不返回航段、备注、座位、注册号或成员邮箱。

## 资产

| 资产 | 位置 | 泄露影响 |
|---|---|---|
| 飞行档案与备注 | SQLite `state`/`snapshots`（每个工作区一个文件） | 个人行程与偏好泄露 |
| 研究报告、候选、证据 | SQLite `research`、`research_runs`、`research_events`、`research_approvals` | 未公开行程意图泄露；运行轨迹与审批记录泄露 |
| 公开主页快照 | SQLite `public_profile` | 主动发布，仍受允许列表限制 |
| 本地 API token（单用户模式） | 进程内存 | 可读写本地工作区 |
| 会话/邀请令牌 | 浏览器 cookie、CLI 变量；控制库只存 SHA-256 digest | 可代表某成员读写该工作区 |
| 同步操作与冲突 | SQLite `sync_ops`/`sync_fields`/`sync_entities`/`sync_conflicts`（每个工作区一个文件） | 与档案同级的行程、备注与冲突取值 |
| 同步配对令牌 | 一次性显示；工作区库只存 SHA-256 digest | 只可读取该工作区的同步包 |
| 同步包文件 | 用户选择的本机路径 | 包含档案差异，交给另一台设备前由用户负责保管 |
| 圈子护照与共享包 | SQLite `circle_*` 表、`/passport.json`、用户导出的 JSON | 主动公开的聚合、用户名、头像与逐段勾选的航段；不包含私人字段 |
| 圈子关注/屏蔽/举报 | SQLite `circle_follows`/`circle_blocks`/`circle_reports` | 社交关系、被屏蔽对象与本机审核记录 |
| 关注与通知 | SQLite `watch_specs`/`watch_runs`/`watch_events`/`sentinel_notifications`/`sentinel_push_subscriptions`/`sentinel_vapid` | 关注目标、通知内容与推送端点可泄露行程意图或触发浏览器通知；VAPID 私钥只留在节点 SQLite 中，API 只返回公钥 |
| 圈子内容一致性哈希 | 文档内 SHA-256 内容一致性哈希 | 只证明完整性/撤销，不证明真实身份 |
| 本地模型访问 key | `<db-parent>/<db-stem>.model.key`（`0600`） | 可代表本机向回环模型网关鉴权；不进入 SQLite、备份、日志或 API 响应 |
| 身份控制库 | `<db>.control.db` | 成员邮箱、角色、会话与审计元数据泄露 |
| 身份绑定 | 控制库 `identities`（provider、GitHub 数字 id、成员 id、登录名）与 `sessions.auth_subject`（该会话证明过的 provider + 数字 id） | 可代表该成员进入其工作区 |
| 托管引导令牌 | 进程环境变量 `AERION_BOOTSTRAP_TOKEN`；认领时由浏览器在请求体里提交一次（密码输入框，不写入 storage，失败即清空）；不写入 SQLite、日志、审计或响应 | 节点尚无 owner 时可抢先认领第一个 owner |
| 运营令牌 | `AERION_ADMIN_TOKEN` 环境变量或权限不宽于 `0600` 的 `AERION_ADMIN_TOKEN_FILE`（逐请求重读；不满足权限/格式/可读性即失败关闭）；控制台只在页面内存里保存，不写入 storage、cookie、地址栏、SQLite、日志、审计或响应 | 可查看本节点租户元数据，并暂停、恢复、导出后删除任何租户 |
| GitHub OAuth 客户端密钥 | 进程环境变量 `AERION_GITHUB_CLIENT_SECRET`；不写入 SQLite、日志、审计或响应 | 可冒充本节点用授权码换取 GitHub 令牌 |
| GitHub 访问令牌 | 只在一次回调的内存中存在；不落盘、不入日志、不进审计、不返回浏览器 | 可代表该 GitHub 账号读取其授权范围（`read:user`）内的资料 |
| 工作区导出 | `<db-parent>/exports/*.private.json`（`0600`） | 与完整备份同级的私密数据 |
| 依赖与构建产物 | `node_modules`、`dist` | 供应链与静态资源篡改 |

## 信任边界

1. **浏览器 → 本地 API**：Host、Origin、`Sec-Fetch-Site`、会话 cookie；单用户模式仍是 Bearer token。
2. **会话 → 工作区**：每个请求只解析出一个 `workspace_id`；角色矩阵在服务端强制执行，前端只做提示。
3. **本地 API → 文件系统**：`dist` 路径必须落在构建目录内；数据库、控制库与导出目录由启动参数决定。
4. **服务 → 外部 URL**：当前**不在请求时抓取**任何证据 URL；只校验并存储。未来若增加抓取器，必须复用 `server/net_guard.py` 的逐跳校验。
5. **同步包/配对令牌 → 工作区**：合并只接受 `aerion-sync-v1`、校验 epoch、操作 id、设备 id、字段名与字段值上限；配对令牌只能读取 `GET /api/sync/changes`，不能读写档案。
6. **圈子文档 → 工作区**：护照接受 `aerion-passport-v4` 与 `aerion-passport-v3`，关注和共享包分别只接受 `aerion-follow-v1`、`aerion-logbook-v1`；校验固定格式、允许列表、尺寸/数量上限、收件人与撤销状态。v4 护照用设备密钥 Ed25519 签名校验内容，未知或轮换的密钥 ID/指纹必须先经用户明确确认才会固定，篡改、未知签发者与撤销分别返回类型化错误；v3 护照仍按未签名的内容一致性哈希文档校验并如实标注。关注与共享包保持内容一致性哈希校验。共享包导入只写 `circle_*`，永不修改 `state`。
7. **公网/局域网 → `/passport.json`**：只返回用户已发布且未撤销的护照文档；未发布返回 `404`；多工作区节点必须显式指定 `?workspace=`。该端点是主动公开面，不能返回档案、备注或成员信息。
8. **服务 → 回环模型网关**：只允许 `http` + `127.0.0.1`/`::1`，禁用代理与重定向；访问 key 只从数据库旁的 `0600` 文件读取，作为 Bearer 头发送，绝不回显、写库、写日志或进入备份。轮换后旧 key 立即不再使用。
9. **本地模型端点 → 服务**：只在显式配置时启用，仅允许回环 HTTP；请求不带飞行档案，返回的草案必须通过严格 JSON allow-list 与 Mission DSL 校验。
10. **模型/Agent 输出 → UI**：研究结果只接受 `AgentResult` v1；UI 只用文本节点渲染，不解析 prose。模型只能填充任务草案字段，不能写入证据或叙述。
11. **服务 → GitHub**：只有两处出站请求——`POST https://github.com/login/oauth/access_token`（用授权码换取访问令牌）与 `GET https://api.github.com/user`（读取账号数字 id 与登录名）。每次请求前用 `net_guard.validate_allowed_url` 校验：HTTPS、默认端口、无凭据、主机在两主机白名单内（先比白名单再解析，白名单外不发起 DNS）、所有解析地址为公网；禁用代理与重定向；5 秒超时，响应上限 64 KB。访问令牌只在这一次回调里存在，用完即弃。
12. **GitHub → 回调端点**：`GET /api/auth/github/callback` 是跨站顶层导航，`SameSite=Strict` 的会话 cookie 不会被发送，所以回调不依赖会话。它依赖一次性 `state` 与 HttpOnly `SameSite=Lax` 的 nonce cookie（`state.nonce`）：两者必须同时匹配，取出即销毁。cookie 名是 `aerion_oauth_` 加该 `state` 的 SHA-256 前 32 位十六进制，所以同一个浏览器的每个标签页各持有一份 nonce，回调只清除它自己回答的那一份。待定 `state` 存在控制库的 `oauth_states` 表里（`state` 与 nonce 只存 SHA-256 摘要），所以共享同一个控制库的进程都能完成它。
13. **浏览器 → 身份绑定端点**：`GET /api/session/identity` 只读本人绑定（provider、GitHub 数字 id、登录名、绑定与最近使用时间）与当前会话的认证方式；`POST /api/session/identity/github/unlink` 只解绑本人。两者都要求有效会话、校验 Origin，不接受任何回调参数；托管节点上最后一个 owner 解绑返回 409。
14. **运营控制台 → `/api/admin/*`**：只接受 `Authorization: Bearer <运营令牌>`，常量时间比较，不接受会话或 cookie；跨站请求 403；每个客户端 IP 每分钟 60 次；响应只含元数据，不含航段、备注、座位、注册号、成员邮箱或令牌。
15. **服务 → 航空数据供应商**：产品**不携带任何供应商适配器**，所以今天这条边界上没有出站请求，节点的出站主机仍然只有 GitHub 的两个。只有 `server/aviation_tools.py` 里的工具可以发起出站请求，且必须同时满足：工具在十二个工具的契约内；供应商已注册；该旅行者已对该供应商开启（默认关闭，可按工具收窄，可撤销）；请求只含该工具输入契约里的字段，未知字段在出站前被拒绝；主机在该供应商的白名单内（先比白名单再解析，禁用代理与重定向，10 秒超时，响应上限 1 MB）。返回的一切都变成档案里的证据：一条 `artifact`（链接、SHA-256、字节数、留存期）与一条 `evidence`（声明、URL、时间、`pending`、来源）；请求头从不存储，凭据形状的查询参数在写入档案前脱敏。节点只暴露能力发现与开关（`GET /api/tools`、`POST /api/tools/enable|revoke`，后者仅 owner 并写审计），**没有任何调用工具的 HTTP 路由**。
16. **本地核验报告文件 → 浏览器核验工作台**：报告只由旅行者在本机通过文件选择器读取（JSON），工作台不发起任何 HTTP 请求、不调用供应商或模型，也没有触发核验或出站的 HTTP 路由；报告字段经过结构校验，证据只以文本节点渲染，不渲染链接、图片或 HTML。加载或切换页面不写入；接受、编辑、拒绝和批量决定都只经现有 `proposeChangeSet`/`approveAndCommit` 路径写为变更集，携带证据 id、基础 revision 与审计；证据类型不一致时拒绝批量决定。
17. **服务 → 浏览器推送端点**：只向用户在本机注册的 Web Push 订阅端点发送（默认禁止代理与重定向，10 秒超时，响应上限 64 KB）；每次发送前用 `net_guard.validate_https_url` 校验 HTTPS、无凭据与所有解析地址为公网；推送载荷用订阅密钥按 RFC 8291（aes128gcm）加密，并用节点自生成的 VAPID 密钥（RFC 8292）签名。浏览器选择推送服务，没有邮件或固定新增出站主机；`AERION_VAPID_SUBJECT` 可选的只是 JWT `sub` 声明。API 只返回 VAPID 公钥，私钥不出节点、不入日志或响应；全局仅生成一对密钥并持久化在 `sentinel_vapid`。

## 威胁与缓解

| 威胁 | 缓解 | 测试 |
|---|---|---|
| SSRF / DNS rebinding：证据 URL 指向回环、链路本地或私网 | `validate_https_url` 在写入时解析主机；拒绝凭据、非 443 端口、`localhost`/`.local`/`.internal`；任一解析结果为非公网即拒绝；`validate_redirect_chain` 对每一跳重新校验 | `server/test_net_guard.py` |
| 存储型 XSS：备注、声明、证据摘要包含 HTML/JS | UI 只使用 `textContent`；CSP 禁止内联脚本与外部脚本；不写 `innerHTML` | `scripts/workspace-smoke.mjs` 注入 `<img onerror=…>` 并断言无元素、无执行；`test:browser` |
| 跨工作区读取/写入（token 指错租户） | 会话只解析到一个工作区；每个工作区是独立数据库文件，没有共享表；`switch` 只允许本人已是成员的工作区 | `server/test_tenancy.py`、`scripts/tenancy-smoke.mjs` |
| 角色越权：viewer 写业务数据、成员自我提权、最后一个 owner 被移除 | 服务端 `require(principal, role)`：`GET` 需 `viewer`，写需 `editor`，成员/工作区管理需 `owner`；最后 owner 不可降级、移除或退出；不能修改自己的角色 | `server/test_tenancy.py` 的角色矩阵、`scripts/tenancy-smoke.mjs` 的 403/409 断言 |
| 伪造或重放会话令牌 | 令牌为 `aer1s_<id>.<secret>`，控制库只存 SHA-256 digest；`authenticate` 常量时间比较；过期与撤销都拒绝；`rotate`/`switch`/`logout` 立即撤销旧会话 | `server/test_tenancy.py` 的伪造、过期、轮换测试 |
| 邀请令牌重复使用或过期 | 一次性 `aer1i_…`；接受时原子标记 `used`；24 小时过期；同邮箱再次邀请视为重新加入 | `server/test_tenancy.py`、`scripts/tenancy-smoke.mjs` |
| 已发出的邀请在过期前无法撤回 | 所有者可在接受前撤销邀请；撤销写入 `revoked` 并立即令令牌失效 | `server/test_tenancy.py`、`scripts/tenancy-smoke.mjs` |
| 设备丢失后会话仍有效，或成员越权查看他人会话 | 会话列表对 owner 展示本工作区全部、对成员只展示自己；成员可撤销自己的其他会话，owner 可撤销本工作区任意会话；当前会话必须用 logout；列表不含 token 或 digest | `server/test_tenancy.py`、`scripts/tenancy-smoke.mjs` |
| 所有权交接留下两个 owner 或工作区失去 owner | 显式 `transfer` 在一个事务内提升目标并降级操作者；最后 owner 仍不可被移除或退出 | `server/test_tenancy.py`、`scripts/tenancy-smoke.mjs` |
| CSRF：第三方页面驱动本地写操作 | 会话 cookie 为 `SameSite=Strict`；写请求校验 `Origin`；`GET /api/session` 拒绝 `Sec-Fetch-Site: cross-site`；跨站请求既无 cookie 也会被 Origin 拒绝 | `scripts/tenancy-smoke.mjs` 的伪造 Origin 断言 |
| 畸形或伪造的同步包 | 只接受 `aerion-sync-v1`；校验 epoch、`opId`/设备 id 的固定格式、ISO 时间、已知字段名、字段值 4 KB 上限、单包 1,000 个操作与 5 MB；未知字段或坏值整包拒绝并在事务中回滚 | `server/test_sync.py` 的非法包矩阵；`scripts/sync-smoke.mjs` |
| 把另一个工作区的数据合并进来 | 每个工作区有独立 epoch；本地已有数据时接受异 epoch 包返回 `409`；全新空节点才采纳该 epoch | `server/test_sync.py`、`scripts/sync-smoke.mjs` 的 epoch 断言 |
| 同步静默覆盖本地编辑 | 字段级 LWW 只在 `(at, deviceId)` 更新时生效；落选值写入 `sync_conflicts`，UI 可保留或恢复；恢复是一次新的本地修改 | `server/test_sync.py` 的冲突与恢复测试 |
| 用旧同步包复活已删除航段 | 删除是 tombstone，并带时间与设备 id；比删除旧的编辑只记为冲突，不重建记录 | `server/test_sync.py` 的 tombstone 测试、`scripts/sync-smoke.mjs` |
| 两台设备离线创建同一航班（自然身份相同、id 不同） | 合并按自然身份归并，并确定性收敛到较小 id；物化后仍校验重复自然身份，冲突则整包回滚 | `server/test_sync.py` 的离线重复身份测试 |
| 同步配对令牌越权或长期有效 | 令牌为 `aer1p_<id>.<secret>`，只存 SHA-256 digest，只能 `GET /api/sync/changes`；读写档案返回 `401`；owner 才能创建/撤销，撤销立即生效 | `server/test_sync.py` 的 digest/作用域/撤销测试、`scripts/sync-smoke.mjs` |
| 拿一个无效配对令牌让节点逐个打开所有工作区 | 配对令牌请求在打开任何工作区之前先扣 `sync_peer` 预算（默认不启用，0 次/分钟即不限）；`/api/sync/merge` 与 `/api/sync/peers*` 各有自己的预算类别 | `server/test_rate_limits.py` |
| 伪造/篡改圈子护照、关注或共享包 | 每种文档固定 `format` 与精确允许列表；字段类型、长度、id/句柄/日期/机场/航司格式全部校验；SHA-256 内容一致性哈希不匹配即整包拒绝 | `server/test_circle.py` 的篡改矩阵、`scripts/circle-smoke.mjs` |
| 已撤销护照或共享包被重放 | 撤销会重新计算内容一致性哈希并写入 `revokedAt`；导入已撤销护照/共享包返回 `410`；撤销护照立即使现有双向关注失效，撤销共享立即让旧文件失效 | `server/test_circle.py` 的撤销/重放测试、`scripts/circle-smoke.mjs` |
| 单向请求被当成已关注 | 关注是两次带内容一致性哈希的文档的握手；请求只产生 `pending`，未接受前不能共享航段；接受文件必须引用请求 nonce、目标护照和本地护照 | `server/test_circle.py` 的 pending/nonce/伪造接受测试 |
| 共享包泄露座位、注册号或备注 | 共享文档只允许航段日期、机场、承运人、航班号、实际机型、状态与用户显式手记；导入端再次执行允许列表，出现额外字段整包拒绝 | `server/test_circle.py` 的私有字段拒绝测试、`scripts/circle-smoke.mjs` 的 `12A`/`B-2022`/备注断言 |
| 导入共享包修改本机档案 | `import_share` 只写 `circle_shares`/`circle_passports`；导入前后对 `/api/state` 做深比较 | `server/test_circle.py` 的 no-ledger-access 测试、`scripts/circle-smoke.mjs` |
| 屏蔽后仍能看到对方或继续共享 | 屏蔽删除关注、拒绝该护照的所有新文档、撤销收到的共享与发给该对象的出站共享；双生计算跳过被屏蔽/撤销/未接受对象 | `server/test_circle.py` 的 block/twin 测试 |
| 举报内容或审核队列越权 | 举报原因固定枚举，说明 ≤500 字符且拒绝控制字符；队列仅 owner 可读/处理；`remove` 只在本地屏蔽，不对外发布 | `server/test_circle.py` 的举报/角色测试 |
| 圈子内容一致性哈希被冒充为真实身份 | 内容一致性哈希是 SHA-256 内容哈希，不是非对称身份证明；本机没有证书或账号体系，信任来自线下交换。文档只展示“内容一致性哈希/已发布”，不声明已认证 | `docs/THREAT_MODEL.md`、`server/test_circle.py`、`scripts/circle-smoke.mjs` |
| 超大或畸形圈子文件耗尽资源 | 单文档 ≤512 KB；护照/航段/关注/屏蔽/举报/共享均有数量上限；字段长度与月份范围受限 | `server/test_circle.py` 的边界测试 |
| 公开护照端点泄露工作区信息 | `/passport.json` 只返回已发布护照；未发布 `404`；多工作区必须显式 `?workspace=`；不返回成员、成员邮箱或档案 | `server/test_circle.py`、`scripts/circle-smoke.mjs` |
| 浏览器脚本读取会话令牌 | 浏览器只收到 HttpOnly cookie；只有不带 Fetch Metadata 的请求（CLI/测试）才在 JSON 返回 token | `scripts/tenancy-smoke.mjs` 断言带 `Sec-Fetch-Site` 的响应无 `token` |
| 首次所有者被远端抢先注册 | `claim` 只允许本机回环且节点无 owner；带 `X-Forwarded-For` 直接拒绝 | `server/test_tenancy.py`、`scripts/tenancy-smoke.mjs` |
| 删除工作区导致不可恢复的数据丢失 | 删除前强制导出完整备份到 `exports/`（`0600`），要求输入工作区名称确认，不能删除当前或最后一个工作区；导出成功后才撤销会话并删除文件 | `server/test_tenancy.py` 的删除导出与文件清理测试 |
| 审计日志泄露令牌或私密数据 | 审计只写动作、行为者/目标/结果的固定词表、成员 id、请求 id 与结构化小字段；工作区行的 `detail` 走允许列表（标量、≤80 字符、≤12 键），形状像令牌的值整条丢弃；不写航段、备注、座位、注册号、成员邮箱或令牌；查询上限 200 条、导出上限 5000 条且不解析姓名 | `server/test_tenancy.py` 的“审计不含 token”测试、`server/test_audit.py` |
| token 出现在日志/轨迹 | 访问日志关闭；token 不写入持久化文件；错误只返回类型化消息 | `scripts/workspace-smoke.mjs`、`scripts/tenancy-smoke.mjs`、代码审查 |
| 公开快照泄露私密字段 | 快照字段**精确允许列表**；发布前校验；撤销写入 `revokedAt`；不含备注、研究、证据 | `test/public-profile`、`server/test_service.py` |
| 依赖高危漏洞 | CI 执行 `npm audit --omit=dev` | `.github/workflows/ci.yml` |
| 仓库中的凭据 | `npm run secrets:check` 扫描受版本控制文件 | `scripts/secrets.mjs`、CI |
| API 被本地循环或误用打满 | 每个 `/api/*` 请求先扣节点级每地址预算（240 次/分钟）；超限返回 429 与 `Retry-After` | `server/test_net_guard.py`、`server/test_rate_limits.py` |
| 重启或换进程就白拿一整个预算 | 预算计数写在控制库的 `rate_limit_hits` 表里，一次扣费是一个 `BEGIN IMMEDIATE` 事务；重启后窗口仍在，两个打开同一控制库的进程不能各花一份预算；被拒的请求不写任何行，过期行按分钟清扫 | `server/test_rate_limits.py`（边界、重启、两个连接、第二个进程） |
| 一个工作区花掉别人（或自己所有地址）的预算 | 第二个维度按工作区计数：认证之后才知道是哪个工作区，所以工作区预算在认证之后扣；计数键是节点自己签发的工作区 id，地址键是地址的 SHA-256 摘要，库里不存原始地址（摘要不是秘密：能读控制库的人可以枚举还原 IPv4 地址，所以这张表与控制库其余部分同等对待） | `server/test_rate_limits.py` |
| 拒绝响应泄露路径、令牌或地址 | 429 只说明被限的维度与预算类别（`dimension`、`budget`）和 `retryAfter`，不含路径、令牌、密钥、地址或工作区 id；GitHub 起止端点的拒绝仍是 302 并带上 `Retry-After` | `server/test_rate_limits.py` |
| 核验报告注入 HTML、链接或图片触发外连或污染档案 | 报告只在浏览器本地读取且不发网络请求；字段结构校验；证据与建议只用 `textContent` 文本渲染，不解析链接/图片；动作只经现有变更集路径 | `test/verification-workbench.test.mjs`、`scripts/smoke.mjs` |
| Prompt injection：未来抓取内容进入模型 | 抓取内容只作为数据，不能扩大工具/权限；不自动执行其中指令。当前不抓取外部内容 | 设计约束，新增抓取器时补测试 |
| 私有飞行档案发送给本地模型 | `server/local_model.py` 只序列化用户填写的 title/origins/destination/maxKm/targetVariant/targetAirline/cabin/notes/category/text；ledger、profile、航班号、日期、注册号与备注永不进入请求 | `server/test_local_model.py` 的私有账本排除测试 |
| 本地模型端点被配置成公网或重定向到公网 | 端点必须是 `http` + `127.0.0.1`/`::1`（`localhost` 归一化为数字回环）；拒绝凭据、查询、片段、非 `/v1` 路径；禁用代理与重定向；超时与响应字节上限 | `server/test_local_model.py` 的端点校验、重定向、超时与超限测试 |
| 模型输出越权添加证据、声明或工具 | 只接受固定键集合的 JSON；额外键、非法代码、超长响应与未知实体全部拒绝；草案必须通过 `compile_mission`；任何失败回退确定性编译器 | `server/test_local_model.py`、`bench/plan_eval.py` |
| 模型改写用户已设定的范围 | 显式 origin/distance/aircraft/airline/cabin 优先，模型值只记录为 ignored；草案不创建研究、不调用工具、不发布 | `server/test_local_model.py` 的显式范围测试、`bench/plan_eval.py` 的 scopePreservation |
| 模型不可用导致研究不可用 | 适配器默认关闭；未配置时控件隐藏且确定性流程不变；超时/HTTP/非法响应只回退草案，不阻塞研究执行 | `server/test_local_model.py` 的 disabled/fallback 测试、`scripts/workspace-smoke.mjs` |
| 本地模型 key 泄露或轮换后旧 key 仍可用 | key 只存于工作区旁 `0600` 文件，API 只返回指纹；发送仅限回环 Bearer 头；轮换原子替换文件，撤销删除文件；401/403 回退确定性草案 | `server/test_billing.py` 的权限、轮换、撤销与无回显测试、`server/test_local_model.py` 的 Bearer/401 测试 |
| 账单被改写或把用量伪装成收费 | 每月只签发一次，正文含 SHA-256 内容哈希、计划快照、用量快照与固定行项目；`charge` 必须为 `none` 且金额为空；对账同时校验哈希、数量与总额，篡改即失败 | `server/test_billing.py` 的不可变、篡改与对账测试、`scripts/billing-smoke.mjs` |
| 计划配额或自限把档案锁死 | 云端计划配额只拦截“新建研究任务”；自限只能收紧且默认关闭；已有研究、周期运行、档案、地图与护照不受影响；owner 才能修改计划或自限 | `server/test_billing.py` 的 0/计划配额/自限/关闭测试、`scripts/tenancy-smoke.mjs` |
| 未接入支付却假装已订阅或已收款 | 默认 provider 为 `none`，付费计划变更返回 `409 payment_provider_unavailable`；账单固定 `pricing: unpublished`、`collection: not_collected`、金额为空 | `server/test_billing.py` 的 provider 拒绝与降级测试、`scripts/billing-smoke.mjs` |
| 关注通知重复打扰或形成通知风暴 | 稳定去重键保证一次实质变化只通知一次，重复相同结果不再通知；静默时段 22:00–08:00、6 小时冷却、每关注每本地日最多 3 条（摘要计 1 条）、24 小时 TTL；超出额度或被冷却的变更合并等待下一允许时段 | `server/test_sentinel.py` 的去重、静默时段、摘要、冷却、TTL 与预算测试 |
| 过期、下架或未重新核验的报价被通知 | 过期或不可用报价不生成通知；投递前再次调用报价网关重新核验，过期、下架、价格变化或提供方缺失时丢弃并记录原因 | `server/test_sentinel.py` 的报价关注与投递前重核测试 |
| 推送订阅端点被替换成私网或重定向（SSRF） | 注册时拒绝非 HTTPS、带凭据、私有 IP 与非法密钥；每次发送前重新解析并校验公网地址，禁用代理与重定向，限制超时与响应字节；端点失效（404/410）立即移除订阅 | `server/test_sentinel.py` 的端点/订阅校验、推送发送与失效移除测试、`server/test_net_guard.py` |
| 向第三方推送服务或邮件泄露关注内容 | 仅自托管 Web Push：节点自生成 VAPID 密钥、本地加密并直连订阅端点；由浏览器选择推送服务，不发送邮件，只有工作区所有者可以管理订阅 | `server/test_sentinel.py` 的 RFC 8291/8292 向量与 VAPID 测试、`scripts/pwa-smoke.mjs` 的无第三方请求断言、`server/test_tool_routes.py` |
| 推送订阅元数据长期留存或泄露通知历史 | 订阅表只保存端点、密钥、创建/最近成功/最近失败时间与失败次数，不保存通知历史；端点失效立即移除，90 天无成功投递自动清理，用户可随时移除；订阅列表 API 不返回端点或密钥 | `server/test_sentinel.py` 的元数据、移除与 90 天清理测试 |
| VAPID 私钥外泄或被伪造推送 | 密钥只由节点在本地生成并保存在工作区 SQLite；API 只返回公钥与主体；JWT 由节点签名，浏览器订阅时只拿到公钥；私钥不进入日志或响应 | `server/test_sentinel.py` 的密钥稳定与 VAPID 声明/签名测试 |
| 未配置报价提供方仍发起出站请求 | 报价关注在 `registry_provider` 未配置时返回 `not_configured`，不生成通知、不调用工具、不出站 | `server/test_sentinel.py` 的无提供方测试、`server/test_aviation_tools.py` |
| 研究运行时越权调用工具 | `server/research_runtime.py` 使用 allow-list；未注册工具直接拒绝；`write`/`external` 工具必须存在已批准的 `research_approvals` 记录，否则 fail closed | `server/test_scheduler.py` 的未知工具、写入/外部工具审批与预算测试 |
| 旧运行覆盖新结果（僵尸 worker） | 每次运行递增 `fence`，结果、检查点与重试写入同时校验 `fence`、`run_id` 与 `status='running'`；迟到写入记为 `discarded` | `server/test_scheduler.py` 的 fence、取消与过期租约测试 |
| 重试风暴或无限执行 | 每份简报有 `maxAttempts`（1–5）与工具调用预算；退避固定为 5/20/80/300 秒；超时为类型化失败 | `server/test_scheduler.py` 的超时与有界重试测试 |
| 周期任务覆盖已复核证据 | 选定候选或保存复盘会自动暂停调度；恢复备份时禁用调度并把 queued/running 导入为 cancelled | `server/test_scheduler.py` 的调度暂停与备份恢复测试 |
| 路径穿越 | 静态文件解析后必须 `is_relative_to(dist)`；查询参数不拼接路径；工作区路径只来自控制库，不接受客户端路径 | `server/test_service.py`、`server/test_tenancy.py` |
| 登录 CSRF：攻击者把自己的授权码塞给受害者浏览器，让受害者登录到攻击者账号 | `state` 是一次性随机值并与浏览器绑定：回调必须同时携带 query `state` 与 HttpOnly `SameSite=Lax` 的 nonce cookie（cookie 名是 `aerion_oauth_` 加该 `state` 摘要的前 32 位，每个标签页各一份），常量时间比较，10 分钟过期，取出即销毁；读取与删除在控制库的一个写事务里完成，所以两个进程不能同时取走同一个 `state` | `server/test_github_routes.py` 的无 cookie、错 state、重放、双标签页与双进程测试、`server/test_oauth_state.py` |
| 授权码被截获或重放 | PKCE（S256）：授权请求带 `code_challenge`，换码时带 `code_verifier`；state 单次使用；授权码由 GitHub 单次有效 | `server/test_github_auth.py`、`server/test_github_routes.py` |
| 未绑定的 GitHub 账号取得别人的会话 | 登录只解析**已存在**的绑定；不按邮箱自动建成员、不自动绑定；未绑定的账号在 `invite` 节点上返回类型化 `identity_unbound` 且不签发会话，在 `open` 节点上只得到它自己新建的工作区 | `server/test_github_routes.py` |
| 跨租户切换：邮箱相同就被当成同一个人 | GitHub 会话只能切到同一 GitHub 身份已绑定的工作区；托管节点上本地会话不能切换，只列出当前工作区 | `server/test_tenancy.py`、`server/test_github_routes.py` |
| 托管节点上通过回环便利接口接管 owner | 配置公网来源后 `reenter` 一律 403；`claim` 只有在节点无 owner 且 `bootstrapToken` 与环境变量常量时间相等时才成功，否则 403：代理之后的客户端地址不再代表操作员 | `server/test_tenancy.py`、`server/test_github_routes.py` |
| 陌生人用自助注册抢走新节点的第一个工作区 | 节点没有 owner 时 `sign_up` 一律 403 `node_unclaimed`，不建工作区、不建成员、不发会话；`claim` 仍需要引导令牌 | `server/test_tenancy.py` 的 `SignUpTests`、`server/test_github_routes.py` 的 `HostedSignUpTests` |
| 自助注册被滥用：一个账号或整个节点无限建工作区 | `POST /api/workspaces` 与 `sign_up` 两条路径都执行 `AERION_MAX_WORKSPACES`（按账号）与 `AERION_MAX_TENANTS`（按节点），超限 403 且不留下任何行；接受邀请不建工作区，不受限 | `server/test_tenancy.py`、`server/test_github_routes.py`、`scripts/tenancy-smoke.mjs` |
| 注册时编造、借用或偷取一个邮箱 | 成员地址由不可变账号 id 与登录名推导成账号自己的 noreply 地址；不读取 profile 邮箱、不按邮箱匹配已有成员、不发邮件 | `server/test_tenancy.py` 的地址与"控制库不含秘密"测试 |
| 引导令牌在浏览器或日志里留下痕迹 | 令牌字段是 `type=password`，只在"托管且无 owner"时启用，不写入 storage，任何失败都从页面清空；服务端常量时间比较，不回显、不入日志与审计 | `src/session-gate.mjs`、`scripts/tenancy-smoke.mjs` 的两个浏览器上下文、`server/test_github_routes.py` |
| 身份会话因绑定被删而悄悄降级成邮箱会话 | 会话记录自己证明过的 `provider + subject`，不指向某一行绑定；绑定没了以后只会"无处可切"，不会退回按邮箱匹配 | `server/test_tenancy.py` |
| GitHub 访问令牌或客户端密钥泄露 | 令牌不落盘、不入日志、不进审计、不返回浏览器；客户端密钥只出现在换码请求体里；`oplog` 字段白名单 | `server/test_github_auth.py`、`server/test_github_routes.py` 的"响应与审计不含令牌"断言 |
| GitHub 端点被替换或重定向到私网（SSRF / DNS rebinding） | `validate_allowed_url` 先比白名单再解析，任一解析地址非公网即拒绝；禁用代理与重定向 | `server/test_net_guard.py`、`server/test_github_auth.py` |
| 回调参数反射或开放重定向 | 回调只重定向到本机固定路径 `/?github=…` 或 `/?github_error=<固定枚举>`；不回显 `code`、`state`、`error_description` | `server/test_github_routes.py` |
| 畸形或恶意的 GitHub 响应 | 严格 JSON 结构校验（数字 id、登录名格式、令牌类型），64 KB 上限与 5 秒超时；失败是类型化错误且不签发会话 | `server/test_github_auth.py` |
| 授权端点被滥用（暴力、状态堆积） | 起止端点每 IP 每分钟 20 次（在 240 次/分钟之上）；有控制库的节点把预算记在控制库里，重启不丢、共享同一个控制库的进程看到同一个已花掉的窗口，没有控制库的节点仍在进程内计数；超限仍是 302 并带 `Retry-After`；每个客户端 IP 最多同时持有 8 个待定 state，超出即拒绝；全局上限 256，到顶时淘汰最早的一条而不是拒绝新的；两个上限都在控制库的一个写事务里计数，过期行在下一次发起时被删除；托管节点用 `X-Forwarded-For` 最右一跳作限流键 | `server/test_github_routes.py`、`server/test_github_auth.py`、`server/test_oauth_state.py`、`server/test_rate_limits.py` |
| 成员被移除后旧绑定复活 | 移除成员、退出工作区时删除其身份绑定；删除或丢弃工作区时删除该工作区的绑定 | `server/test_tenancy.py` |
| 托管节点最后一个 owner 解绑后无人可进 | 托管节点上最后一个 owner 不能解绑（409 `last_owner_identity`） | `server/test_tenancy.py` |
| 解绑后旧的 GitHub 会话继续有效 | 解绑时撤销该成员由该绑定签发的其他会话，当前会话降级为本地会话；切换后的会话指向所在 workspace 的绑定，所以在一个 workspace 解绑不会撤销另一个 workspace 的会话 | `server/test_tenancy.py` |
| 托管节点以明文 HTTP 暴露单用户 Bearer 令牌 | 配置公网来源时必须启用身份层，否则拒绝启动；cookie 带 `Secure`，响应带 HSTS；部署文档要求前置 TLS 代理 | `server/test_github_routes.py`、`docs/DEPLOY.md` |
| 运营令牌被猜中、暴力尝试，或被成员会话冒充 | 未配置令牌时路由不存在（404）；令牌至少 32 字符并常量时间比较；成员会话与 cookie 一律 401 `admin_unauthorized`；跨站请求 403；每个客户端 IP 每分钟 60 次，超限 429 与 `Retry-After` | `server/test_admin_routes.py`、`scripts/admin-smoke.mjs` |
| 运营令牌在浏览器、日志或缓存里留下痕迹 | 控制台只在模块内存里保存令牌，每次提交都清空输入框，不写入 storage、cookie、地址栏或 DOM；`oplog` 只写固定路由标签与状态；`admin.html`/`admin.mjs`/`admin.css` 与 `/api/admin/*` 永不进入 service worker 缓存 | `scripts/admin-smoke.mjs`、`scripts/pwa-smoke.mjs`、容器日志扫描 |
| 被暂停的租户继续读写、登录、被切换进入或继续对外发布 | 暂停在一个事务里撤销该工作区全部会话；`authenticate`、`switch`、`sign_in`/`sign_up`、邀请、接受、重新进入、配对令牌与已发布的 `/profile.json`、`/passport.json` 全部拒绝（403 `workspace_suspended`）；暂停的工作区仍计入账号与节点配额 | `server/test_tenancy.py` 的 `SuspensionTests`、`server/test_admin_routes.py`、`scripts/admin-smoke.mjs` |
| 运营方删除导致数据丢失 | 删除必须输入工作区全名；先写完整导出到 `exports/`（`0600`），成功后才撤销会话并删除文件；最后一个工作区拒绝（409），且拒绝时不写导出 | `server/test_admin_routes.py`、`server/test_tenancy.py` 的 `OperatorTests` |
| 运营视图泄露租户私密数据 | 运营接口只返回名称、数量、体积、时间与审计动作；不返回航段、备注、座位、注册号、成员邮箱或任何令牌 | `scripts/admin-smoke.mjs` 的"页面不含私密标记"断言、`server/test_admin_routes.py` |
| 供应商适配器把档案里的东西发出去，或把凭据写进档案 | 适配器只拿到通过输入契约校验的请求：未知字段在出站前被拒绝，备注、姓名、PNR、常旅客号不在任何工具的契约里；请求头从不存储，凭据形状的查询参数写入档案前脱敏；每个结果都带 `sentFields` | `server/test_aviation_tools.py` 的契约、未知字段、脱敏与"供应商未被调用"断言 |
| 旅行者没同意就出站，或撤销后仍在用缓存 | 开关按（工作区、旅行者、供应商）记录并可按工具收窄，未开启即 `not_enabled`；撤销同时删除该供应商的缓存；预算与缓存同样按旅行者隔离；进程重启后一切回到关闭 | `server/test_aviation_tools.py` 的撤销、跨旅行者缓存与预算隔离测试；`server/test_tool_routes.py` 的角色矩阵 |
| 供应商返回脏数据被当成事实 | 输出契约校验（未知字段、类型、枚举、长度）；覆盖不足（字段、历史深度、区域）时回答 `unsupported`；任何失败都是十二类错误之一，调用方必须弃权；断言必须引用证据记录，`commit` 用档案自己的规范化器把关 | `server/test_aviation_tools.py` 的输出契约、覆盖、断言与提交门禁测试 |
| Agent 幻觉出一个工具名，或适配器自身崩溃，把节点带下线 | `call` 永远返回分类答案（`unknown_tool`、`invalid_input`、`invalid_output` 等），不抛异常；适配器的异常被映射成答案并记录阶段 | `server/test_aviation_tools.py` 的未知工具与适配器异常测试 |
| 预算或限流被并发绕过 | 预算在出站前在同一把锁内预留，20 个并发调用者无法超支；每个（供应商、工具）固定窗口限流；退避有界（5/20/80/300 秒）；看不懂的预算（未知作用域、没有任务 id 的任务预算、不是整数的上限）在出站前按 `invalid_input` 拒绝，绝不静默忽略 | `server/test_aviation_tools.py` 的并发、限流、退避与预算形状测试 |

## 已知限制（本机身份层）

- 本机身份层不设密码。所有者重新进入只需要邮箱；任何能访问回环端口的人都可以用同邮箱取得会话。这是有意的本地便利，托管版必须换成真正的认证。
- 所有工作区文件都属于启动服务的操作系统账号；同一账号下的其他进程可以直接读取。要防住这一点需要操作系统级隔离或加密，当前不做承诺。
- 容器内启用身份层时，连接来源不是 `127.0.0.1`，`claim` 会被拒绝；当前版本只支持在宿主机以回环方式启用。
- 会话 cookie 没有 `Secure` 标志，因为默认是 `http://127.0.0.1`；配置 `AERION_PUBLIC_ORIGIN` 后自动加上 `Secure`，托管版必须只在 HTTPS 下签发。

## 已知限制（GitHub 登录与托管节点）

- 待定 `state` 存在控制库的 `oauth_states` 表里：共享同一个控制库的进程（含重启后的新进程）可以完成彼此发起的登录，但各有自己控制库的多副本节点之间仍然不行。
- 待定 `state` 的 PKCE verifier 以明文存在控制库文件（`0600`）里，存活到该行被取出或被清理为止：过期后一律拒绝，并在下一次发起时被删除（默认 TTL 600 秒）。能读取控制库文件的人可以完成一次尚未过期的换码。`state` 与 nonce 只存 SHA-256 摘要，所以库里没有出现在 URL 或 cookie 里的值。
- 起止端点的每 IP 每分钟 20 次限流仍在进程内存里：跑 N 个进程的节点对每个客户端放宽到 N × 20 次/分钟。
- 过期行只在发起新 `state` 时清理：一个不再发起登录的节点最多保留上限条数的过期行，直到下一次发起；`consume` 对过期行一律拒绝。
- 同一个浏览器里开多个标签页同时发起登录时，每个标签页各有自己的 nonce cookie，都可能完成；浏览器同时持有多少个待定 cookie 取决于它自己的 cookie 上限。
- 引导令牌只在节点没有 owner 时有用；节点一旦有 owner，它不会带来任何权限，但建议认领后从环境里移除。
- 访问令牌用完即弃，不刷新。2027-01-05 起新注册的 OAuth App 只签发 8 小时有效的令牌；本产品每次登录都重新走一遍授权流程，所以不受影响，响应里的 `refresh_token` 被忽略且不存储。
- 绑定的是不可变的 GitHub 数字 id；登录名可以被用户改写，只用于显示。
- GitHub 账号本身的安全性由 GitHub 负责，本层不提供二次验证。
- 邮箱仍然不是身份：邀请仍以一次性令牌为凭据，托管节点上的本地会话不能切换工作区。
- 自助注册的速率边界只有授权端点的每 IP 每分钟 20 次；节点能积累多少租户只由 `AERION_MAX_TENANTS` 决定，默认不限。
- 运营令牌仍是持久凭据：没有过期时间、作用域或多因素认证。`AERION_ADMIN_TOKEN_FILE` 逐请求重读，支持双令牌即时轮换与多个带标签的运营者，`AERION_ADMIN_TOKEN` 仅在未配置文件时作为回退；泄露后替换令牌文件即可立即停用旧令牌。控制台本身没有二次验证，建议只在运营方自己的网络边界内暴露 `/admin.html`。
- 运营方看得到租户的元数据（工作区与成员姓名、登录名、数量、体积、时间、审计动作），看不到档案内容。这不是对运营方的保密承诺：能读取数据目录的人可以直接打开 SQLite 文件。
- 被暂停的工作区仍计入账号与节点配额；暂停不是删除，也不释放名额。
- 运营控制台是独立页面，与应用共用同一个来源；它不依赖会话，但也没有独立的来源隔离。
- 注册时写入的 noreply 地址没有验证，也不可投递；本产品不发邮件。
- 服务本身不终止 TLS。反向代理必须保留原始 `Host`、覆盖 `X-Forwarded-For`，并且只经过一跳可信代理；否则 Host 校验与限流会失效。

## 已知限制（航空工具网关）

- 产品不携带任何供应商适配器，十二个工具今天全部回答 `not_configured`；真实数据要等供应商接入（#68），本文件为它预留了边界与威胁行。
- 开关、预算、缓存与追踪都在进程内存里：节点重启后所有供应商回到关闭状态（失败方向是安全的）。第一个适配器上线前必须补持久化的开关记录与审计测试。
- 覆盖范围里的"区域"只在工具层面强制；只覆盖部分世界的供应商必须实现 `covers(request)`，否则一律 `unsupported`。
- 同一工具由多个供应商实现时没有回退，也没有按工具的偏好：按 id 第一个已开启的供应商回答，它不覆盖的请求是 `unsupported`；发现接口会列出实现该工具的全部供应商。
- 出站预算由进程内调用方给出，节点没有为 HTTP 调用设置预算策略——这也是没有调用路由的原因。
- 追踪记录只保留最近 500 条，不落盘。

## 已知限制（体验目标规划与报价适配）

- 规划器只读取固定 BTS T-100 历史月度观测包，不提供实时班表、可订座位或当前执飞；月度覆盖不等于具体日期的航班时刻。连接时间在观测包没有时刻字段时保持 `unknown`，不会被当作已验证可行。
- 产品不携带任何报价供应商；`POST /api/plan` 不调用工具网关、不产生出站，只返回本地观测候选与 `offers.status = not_configured` 的空报价列表。按照 ADR-0026，没有任何 HTTP 路由可以触发报价工具或出站。
- 报价适配器只通过既有 `search_flight_offers` / `reprice_offer` 契约工作；搜索返回的报价必须重新核价后才可能标记 `available`，每条报价带来源、检索时间与有效期，缺少来源/检索时间或已过期/不可用的报价不展示金额。价格或供应商不会被编造。
- 预算硬约束在有可用且币种一致的重新核价报价时才判定；没有供应商时预算保持 `unknown`，不会把未知当作满足或 0。Pareto 前沿仍返回多个候选，不返回唯一“最佳”。
- 只有 #76 的长期记忆可影响偏好，单次行程记忆被忽略；偏好只在本机归档与节点内使用，不发送给模型或第三方；没有新增付费 API、遥测或 egress 主机。

## 已知限制（本地同步）

- 时钟是墙钟，不是因果时钟：一台系统时间严重偏移的设备可能赢得字段；落选值仍会保留，但顺序不代表真实因果。
- 同步包是明文 JSON 文件，不加密；把它复制到哪里由用户决定。配对令牌只保护回环 API 的读取路径，不保护文件本身。
- 同步是用户主动触发的文件交换：没有后台推送、PWA 同步、在线状态或自动重试。
- 每包上限 1,000 个操作 / 5 MB；更大的档案需要分段导出。
- 合并会重建 `revision`、`updatedAt` 和合并日志，因此同一档案在两台设备上的 revision 不保证相等；内容收敛才是一致性目标。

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
- 新增供应商适配器：必须先在本文件登记该供应商的条款（覆盖范围、留存、缓存、再分发）与威胁，再写代码；条款禁止长生命周期个人档案的供应商不接入。
- 新增公开字段：必须同时更新允许列表和泄露测试。
- 限流、CSP、Host/Origin/token 校验不得为了本地便利而移除；如确需调整，在 PR 中记录理由与回滚方式。

## Workflow runtime boundary (PR-71)

`server/workflow_runtime.py` is a tenant-scoped durable execution kernel and
`server/verification_workflow.py` is its verification adapter. No new external
input or egress host is added: the adapter reaches only the injected tool
registry, whose existing egress rules are unchanged (ADR-0015). Boundaries
registered here:

- **Tenant scope from the authenticated principal.** `Workspace.workflow(principal)`
  derives the tenant from `principal["workspace"]["id"]`; a principal without a
  workspace raises `unauthenticated`; single-user local mode uses tenant `local`.
  Every run/task/event/approval/budget read and write is filtered by tenant and
  cross-tenant access returns `not_found`. Test:
  `ApprovalAndTenantTests.test_tenant_scope_is_derived_from_the_principal_and_blocks_cross_tenant_writes`.
- **Fence on every mutation.** `start`, `claim`, `cancel`, `finish`, `checkpoint`,
  `complete_task`, `fail_task`, `request_approval`, `decide_approval`, `spend`,
  `refund` and `event` require the current tenant; owner mutations also require
  the current fence. Cancellation, approval pause and lease takeover advance the
  fence, so a late worker cannot overwrite a newer result. Tests:
  `RestartAndFencingTests.test_stale_worker_cannot_overwrite_a_newer_result`,
  `RestartAndFencingTests.test_100_leg_verification_survives_restart_without_duplicate_writes`,
  `CancellationAndBudgetTests.test_cancel_stops_spending_within_one_step`.
- **Bounded fan-out and no duplicate writes.** Verification batches are bounded
  by `max_concurrency`; each leg is checkpointed and completed with an
  idempotency key; a replay returns recorded results without new tool calls and
  a repeated commit returns `changed: False`. Tests:
  `ConcurrencyAndMigrationTests.test_fan_out_is_bounded_by_max_concurrency`,
  `RestartAndFencingTests.test_100_leg_verification_survives_restart_without_duplicate_writes`,
  `ApprovalAndTenantTests.test_commit_waits_for_traveller_approval_and_is_idempotent`.
- **Atomic budget, unset means no spend.** Per-task and per-traveller budget is
  reserved under the kernel lock before every tool call; allowed scopes are
  `task` and `traveller`, limits are non-negative `maxCalls`/`maxUnits`. An
  unset budget refuses spending and the adapter makes 0 registry calls; an
  exhausted budget records `budget.exhausted` and yields a `partial` run, not a
  failure. Tests:
  `CancellationAndBudgetTests.test_unset_budget_means_agents_cannot_spend`,
  `CancellationAndBudgetTests.test_task_budget_exhaustion_yields_partial_not_failure`,
  `CancellationAndBudgetTests.test_traveller_budget_stops_fan_out_and_returns_partial`.
- **Approval fails closed.** A run that reaches the verification commit stage
  pauses (`paused`, fence advanced) until a traveller decision for action
  `verification.commit` is approved; change sets remain unapplied and no archive
  write happens while paused or after denial. A denied approval cancels the run
  and advances the fence. Tests:
  `ApprovalAndTenantTests.test_commit_waits_for_traveller_approval_and_is_idempotent`,
  `RestartAndFencingTests.test_100_leg_verification_survives_restart_without_duplicate_writes`.
- **Additive schema.** Start-up creates the five `workflow_*` tables on old and
  new databases without changing `research*` tables or rows. Test:
  `ConcurrencyAndMigrationTests.test_old_database_gains_workflow_tables_without_losing_rows`.

## Hosted artefact uploads (PR-73)

`server/artefacts.py` stores uploaded artefact bytes under a per-tenant prefix
with an additive `uploads` table in each workspace database; `server/service.py`
exposes the routes. No new egress host or runtime dependency is added, and no
public URL exists: bytes leave only through an authenticated same-origin route.
The upload routes accept new external input, so their boundaries are registered
here:

- **Tenant scope comes from the authenticated principal.** The tenant is
  `principal["workspace"]["id"]` in a shared node and `local` in single-user
  mode; no id, query or path selects a tenant. Every list/get/content/delete
  query filters by tenant and returns 401 without a session or 404 for another
  workspace's opaque id. Tests:
  `ArtefactTenancyTests.test_every_upload_route_refuses_another_workspace`,
  `StoreTests.test_round_trip_metadata_shape_hash_mode_and_tenant_prefix`.
- **Opaque storage layout.** Files live at `<root>/<tenant>/<art_...>`; tenant
  and id are validated against fixed patterns, directories are `0700` and files
  are `0600`, and no route or operator response returns a storage path, public
  URL or another tenant's id or hash. Tests:
  `StoreTests.test_purge_and_bad_tenant_never_escape_the_root`,
  `ArtefactTenancyTests.test_operator_metadata_never_exposes_upload_bytes_ids_hashes_or_paths`,
  `UploadRouteTests.test_upload_metadata_content_and_delete_round_trip`.
- **Active content is refused.** Kinds come from `schema/archive.json`; a new
  upload is bounded by the 25,000,000-byte product cap and the schema's
  100,000,000-byte record ceiling, a kind/type pair must match, and HTML, XHTML,
  SVG and script media types are rejected. Downloads are `attachment`,
  `no-store`, `nosniff`, carry the node CSP and send no `Location`. Tests:
  `StoreTests.test_content_type_and_kind_validation`,
  `StoreTests.test_product_cap_refuses_a_larger_upload_and_accepts_exactly_the_cap`,
  `StoreTests.test_a_record_written_before_the_cap_is_still_listed_read_and_downloaded`,
  `UploadRouteTests.test_validation_errors_and_body_limit`,
  `UploadRouteTests.test_upload_metadata_content_and_delete_round_trip`.
- **Size and partial writes fail closed.** `Content-Length` is required, a body
  over the schema bound returns 413, and a short body or failed insert removes
  the temporary file and leaves no row. Tests:
  `StoreTests.test_size_bound_is_the_schema_bound_and_partial_upload_cleans_up`,
  `UploadRouteTests.test_validation_errors_and_body_limit`.
- **Cross-site writes are refused.** Upload and delete accept only the node's
  allowed origins and refuse `Sec-Fetch-Site: cross-site`. Test:
  `UploadRouteTests.test_validation_errors_and_body_limit`.
- **Retention is explicit.** `session` expires at the uploading session's
  `expiresAt`; `workspace` lives for the workspace lifetime; `device` is
  refused because device bytes stay local; expired records and bytes are
  removed lazily on list/read. Deleting a workspace purges its tenant prefix.
  Tests: `StoreTests.test_retention_and_expiry_remove_bytes_and_metadata`,
  `StoreTests.test_purge_and_bad_tenant_never_escape_the_root`,
  `ArtefactTenancyTests.test_deleting_a_workspace_purges_its_artefacts_and_keeps_another_tenant`.
- **No browser copy.** The service worker treats `/api/` as network-only and
  the browser gates assert that upload metadata and bytes never enter a cache;
  a shared workspace never mirrors its archive into `localStorage`. Tests:
  `scripts/pwa-smoke.mjs`, `scripts/tenancy-smoke.mjs`.

## Agent inference boundary (PR-165)

`server/inference_adapter.py`, `server/agent_policy.py` and
`server/agent_history.py` add an optional loopback model, single-use approvals
and an owner-only event history to the boundary `server/research_runtime.py`
enforces. No new external input or egress host is added: the adapter reaches
only the loopback endpoint `server/local_model.py` already allows (ADR-0015),
and no runtime dependency is added. Boundaries registered here:

- **The model proposes; it never acts.** One call sends the text of the
  research request and the names and descriptions of the read-only tools. The
  adapter receives a JSON object, accepts only known, read-only, distinct
  tools, at most 12 steps by default, and returns the list of steps. It has no
  tool access and never receives the captured ledger. The proposal is written
  to the event history and is not carried out: with a model and without one the
  worker runs the same tools in the same order (default signed off by Chief
  acting for Owner, 2026-12-30:
  [record](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205084138),
  [appendix](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205260180),
  [decision](https://github.com/HugoXK/aerion/pull/318#issuecomment-8194424781)). Any other output is refused with its code, and the raw
  output is kept, bounded, for the event history. Tests:
  `InferenceAdapterPlanTests.test_a_call_sends_only_the_brief_and_the_read_only_tool_names`,
  `InferenceAdapterPlanTests.test_every_plan_is_checked_against_the_catalog`,
  `AgentWiringTests.test_an_enabled_adapter_records_its_proposal_and_changes_nothing_else`,
  `AgentWiringTests.test_a_failing_model_call_is_recorded_and_the_run_still_finishes`.
- **Loopback only, and off unless asked for.** The adapter is in use only when
  `AERION_AGENT_ADAPTER` is exactly `1`; it then uses the endpoint
  `LocalModel.from_env()` reads, which accepts loopback hosts only, and a
  remote host is refused before any request is made (default signed off by
  Chief acting for Owner, 2026-12-30:
  [record](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205084138),
  [appendix](https://github.com/HugoXK/aerion/issues/165#issuecomment-8205260180),
  [decision](https://github.com/HugoXK/aerion/pull/318#issuecomment-8194424781)). Tests:
  `InferenceAdapterEnvTests.test_a_non_loopback_host_never_receives_a_request`,
  `InferenceAdapterEnvTests.test_the_switch_accepts_only_1`,
  `InferenceAdapterEnvTests.test_nothing_configured_keeps_the_adapter_off`,
  `AgentWiringTests.test_no_adapter_configured_keeps_the_worker_deterministic`.
- **Every tool call is checked and recorded.** `ToolRegistry` reports one
  allow-list decision per call before anything runs: an unknown tool as
  `not_in_allowlist`, a read tool as `read_tool`. The decision and the call
  record (tool, outcome, duration, error) are written to the event history.
  Tests:
  `RegistryDecisionTests.test_every_call_is_checked_against_the_allow_list_and_reported`,
  `RegistryDecisionTests.test_an_unknown_tool_is_refused_before_it_runs`,
  `RegistryDecisionTests.test_the_history_receives_decisions_and_calls_in_order`,
  `AgentWiringTests.test_every_tool_call_is_preceded_by_an_allow_list_decision`.
- **A write or external action fails closed.** A non-read tool runs only
  through an approval record that a human decided, that is bound to the
  SHA-256 hash of the exact tool and inputs, and that has not been used. No
  record (`approval_required`), an undecided record (`approval_pending`), a
  refusal (`approval_denied`), a changed proposal or inputs (`approval_stale`)
  and a second use (`approval_used`) all refuse: the action does not run and
  the refusal is written to the history. A resolver that fails for any other
  reason refuses as well. Tests:
  `RegistryDecisionTests.test_a_write_tool_fails_closed_without_a_hook_or_a_legacy_approval`,
  `RegistryDecisionTests.test_a_write_runs_once_with_an_approval_bound_to_its_content`,
  `RegistryDecisionTests.test_changed_inputs_fail_closed`,
  `RegistryDecisionTests.test_any_hook_failure_fails_closed`,
  `ApprovalPolicyTests.test_an_approval_is_single_use`,
  `ApprovalPolicyTests.test_changed_proposal_or_inputs_expire_the_approval`.
- **The history is owner-only and carries no ledger.** `agent_events` and
  `agent_approvals` are additive tables. Every read and delete is filtered by
  the tenant (`local` on a personal node). Each event kind may carry only its
  own keys, so a `ledger` or `request` key is dropped before the row is
  written; text, lists, nesting and the total payload are bounded, and a
  payload that stays too large is refused. No route exports, syncs or
  publishes the history, and rows are kept until the owner deletes them. Every
  read and delete is filtered by the tenant: the id of the workspace on a
  hosted node, also for the workspace a node is adopted as at start-up, and
  `local` on a personal node. Tests:
  `AgentHistoryTests.test_keys_outside_the_event_kind_are_dropped_before_writing`,
  `AgentHistoryTests.test_a_payload_that_stays_too_large_is_refused_not_stored_whole`,
  `AgentHistoryTests.test_events_are_tenant_scoped_and_paged`,
  `AgentHistoryTests.test_history_is_kept_until_the_owner_deletes_it`,
  `AgentHistoryTests.test_history_survives_a_restart`,
  `AgentHistoryTests.test_schema_is_additive_and_repeatable`,
  `AgentWiringTests.test_a_new_database_gets_the_agent_tables`,
  `AgentWiringTests.test_a_failed_attempt_records_its_reason`,
  `AgentWiringTests.test_history_rows_carry_the_workspace_tenant`,
  `HistoryDeletionTenancyTests.test_the_owner_deletes_the_history_of_the_workspace`.
- **Deleting the history is the owner's decision.** `POST /api/agent/history/delete`
  removes every event and approval record of the caller's workspace, or of one
  run when the body names `runId`. On a personal node the call needs the
  session token that every `/api/` call needs. On a hosted node the route
  requires the owner role through the handler's `require` — the same role
  matrix, which now records the refusal: a viewer or an editor receives 403,
  nothing is removed and the refusal is written as `role.denied`. Because the
  store is filtered by the tenant, the call reaches the rows of the caller's
  workspace only. The deletion and the `audit` row that records it
  (`agent.history.deleted` or `agent.history.run.deleted`) are one transaction:
  when the row cannot be written the deletion is undone, so the history is
  never removed without its record. That `audit` row is written through the
  workspace's own audit writer, so it names the event, the time, the actor of
  the request (the member id on a hosted node, `local` on a personal one), the
  target kind `history`, the outcome and the request id. On a hosted node the
  registry's audit log also records the deletion against the owner who asked,
  with the scope, the rows removed and the same target kind. The registry's
  database is not the workspace database, so that record is written after the
  deletion and the workspace's `audit` row have committed, not in their
  transaction: when it cannot be written the route answers 500, the deletion
  stays in effect and the workspace keeps its `audit` row without a record of
  the owner. Nothing reads the history over HTTP. Tests:
  `HistoryDeletionLocalTests.test_the_owner_deletes_the_whole_history`,
  `HistoryDeletionLocalTests.test_one_run_can_be_deleted_on_its_own`,
  `HistoryDeletionLocalTests.test_a_bad_run_id_changes_nothing`,
  `HistoryDeletionLocalTests.test_a_post_without_the_session_token_is_refused`,
  `HistoryDeletionLocalTests.test_a_get_does_not_reach_the_route`,
  `HistoryDeletionLocalTests.test_an_audit_row_that_cannot_be_written_undoes_the_deletion`,
  `HistoryDeletionTenancyTests.test_a_viewer_cannot_delete_the_history`,
  `HistoryDeletionTenancyTests.test_an_editor_cannot_delete_the_history_either`,
  `HistoryDeletionTenancyTests.test_without_a_session_the_route_refuses`,
  `HistoryDeletionTenancyTests.test_the_deletion_is_recorded_against_the_owner_who_asked`,
  `HistoryDeletionTenancyTests.test_an_audit_row_that_cannot_be_written_undoes_the_deletion`,
  `HistoryDeletionTenancyTests.test_a_record_that_cannot_name_the_owner_leaves_the_deletion_audited_in_the_workspace`
  in `server/test_agent_history_routes.py`, and `AgentHistoryDeletionTests` in
  `server/test_agent_wiring.py`, in particular
  `AgentHistoryDeletionTests.test_the_note_is_written_once_the_deletion_has_committed`.
  The columns of the row are asserted by
  `AuditRouteTests.test_the_history_deletion_row_names_the_actor_the_target_and_the_request`
  and `AuditRouteTests.test_a_refused_history_deletion_is_recorded_and_leaves_no_history_row`
  in `server/test_audit.py`.

## Conditional agent team boundary (PR-75)

`server/agent_team.py` adds the L0-L4 level router, the skill-file loader and
the additive `agent_runs` table; `skills/*.json` holds one skill per level.
This implements ADR-0014 rule 6 without widening the model or egress boundary:
no new external input, provider, paid API or egress host is added. Boundaries
registered here:

- **Skill definitions are data.** Each skill file is strict JSON with input and
  output schema, allowed tools, coverage constraints, a budget reference, an
  error policy and an eval reference. Unknown top-level keys (for example an
  `instructions` field), tools outside the declared catalog and numeric budget
  defaults are rejected at load. A string in a skill description is never
  interpreted as an instruction. Tests:
  `SkillFilesTests.test_skill_extras_and_unknown_tools_are_rejected`,
  `SkillFilesTests.test_injection_inside_a_skill_description_is_inert_data`,
  `SkillFilesTests.test_five_structured_skill_files_load`.
- **Tool results are untrusted data.** `sanitize_observation` strips
  control-looking top-level keys (`level`, `reason`, `budget`, `allowedTools`,
  `permissions`, `actions`, `approval`, `approved`, `instructions`, `writes`,
  `tools`) and stores the rest as data under `trust: data`. A result never
  changes the run's level, reason, budget, permissions or approval state and
  never triggers an action. Test:
  `BudgetAndTrustTests.test_injected_instruction_in_tool_result_changes_nothing`
  and the adversarial bench case `RT-13`.
- **Level and reason are recorded.** Every route persists its chosen level and
  non-empty reason in `agent_runs`; the table's CHECK rejects an L2, L3 or L4
  row with an empty reason or reason code. Tests:
  `LevelRouterTests.test_route_cases_choose_level_and_persist_reason`,
  `LevelRouterTests.test_l2_or_higher_cannot_be_stored_without_a_reason`.
- **Per-level budgets are optional and fail closed.** Budgets come only from
  explicit configuration (`levelBudgets`); there are no default caps. A level
  with no configured budget refuses every tool call without invoking the
  executor, and a configured budget is spent atomically per call/unit. Tests:
  `LevelRouterTests.test_budget_configuration_has_no_default_caps`,
  `BudgetAndTrustTests.test_unset_budget_means_agents_cannot_spend`,
  `BudgetAndTrustTests.test_per_level_budget_is_atomic_and_only_from_config`.
- **Tenant and approval boundaries.** The tenant is derived from the
  authenticated principal as in `Workspace.workflow` (single-user mode is
  `local`); cross-tenant reads and writes are `not_found`. L4 has no tools and
  hands conflicts or coverage gaps to human confirmation or `unknown`; no
  external or write tool is exposed by the skill files. Test:
  `BudgetAndTrustTests.test_tenant_is_derived_from_the_principal` and the route
  cases `RT-09`..`RT-12`.
- **Additive storage.** Start-up creates only the `agent_runs` table; existing
  tables and rows (including `research*` and `workflow_*`) are unchanged. Test:
  `LevelRouterTests.test_agent_schema_is_additive_and_keeps_old_rows`.

The model remains a drafter/explainer, never the authority for evidence, claims
or writes (ADR-0014). Routing is deterministic and does not call a model.


## Private attachment files in the browser (#116)

A leg attachment adds one new external input in the browser: a local image or
PDF chosen through the attach input, and a zip chosen through import. The
attach input accepts only `image/jpeg`, `image/png`, `image/webp`, `image/gif`
and `application/pdf`; the media type is taken from the file type or a known
extension, active web content such as HTML or SVG is refused, and only the
schema `artifact.bytes.max` bound is enforced. Bytes never enter the archive,
`localStorage`, the service-worker cache, or any outbound request: static and
local modes keep them in device-local IndexedDB keyed by artefact id, hosted
workspaces upload them to the tenant's `/api/uploads` store, and a hosted
browser writes no artefact bytes to `localStorage`, IndexedDB or the cache.
Every read recomputes SHA-256 against `contentSha256`; a missing or corrupted
blob is shown as `文件缺失` with its hash, never as an empty image, and a
thumbnail is painted from a same-origin `blob:` URL only after that check
(`img-src` allows `blob:` for this preview, no `script-src` change). The
export-with-files zip is parsed with bounds checks, STORE-only entries, CRC
verification and a manifest SHA-256 per file; a tampered file is refused
before restore, and hosted import re-uploads bytes to the tenant store rather
than writing browser storage. Deletion removes bytes and metadata together
and records `artifact.delete`; no new egress host, telemetry or runtime
dependency is added. Tests: `test/artefacts.test.mjs`,
`test/import.test.mjs`, the static attach/list/download/corrupt/delete/zip
round trip in `scripts/smoke.mjs`, and the hosted no-browser-storage checks in
`scripts/pwa-smoke.mjs`.

## Bounded request-metric history (#310)

The node mirrors its own request counters into `metrics-history.jsonl` beside
the database, so an operator can ask about a window after a restart. The file
is the node's own arithmetic and nothing else: a request count, five status
classes, seventeen latency buckets, a total and a maximum, for the API group and
for the whole node, under one stamp — the moment the interval was harvested. No
route label, no workspace id, no member id, no path and no stamp of any request
is written to the file or returned by `GET /api/admin/metrics/history`, so the
history cannot become a record of who used the node or of what they sent.

The file is created `0600`, complete before it has its final name, and is
rewritten from the ring on every interval, so it never exceeds the configured
count or byte cap. A line that is not exactly that shape, or whose classes and
buckets do not add up to its count, is skipped when the file is read. A file
that cannot be read or written leaves the ring in memory and is reported as
`persisted: false` with a reason code — never a path — and the node keeps
serving. The route is operator-only: it exists only when an operator token
source is configured, a session or a cookie is refused with 401
`admin_unauthorized`, a cross-site request with 403, and one client address is
limited to 60 requests per minute. The verdict is `met`, `unmet` or `unknown`
and never turns an unmeasured window into a number.

No new egress host, telemetry destination or runtime dependency is added: the
history stays on the node and is read by the operator or by a directory backup.
Tests: `server/test_metrics.py`, `server/test_metrics_history.py` and the two
operator-route tests in `server/test_admin_routes.py`.

## Audit trail: what a row may say, how long it stays, who may read it (#371)

Two tables record what happened on a node: the control database's `audit`
(identity, sessions, invites, operator actions) and each workspace database's
`audit` (saves, merges, publishes, shares, billing, the agent history). Both
gain the same additive columns — `actor_kind`, `actor_id`, `target_kind`,
`target_id`, `outcome`, `request_id`, and `detail` on the workspace table —
added at start-up behind `PRAGMA table_info`. Nothing is rewritten: a row
written before them carries no outcome, and a reader shows `NULL` as unknown,
never as `ok`. No archive version changes, and an older build keeps writing
rows with the new columns at their defaults.

- **A closed vocabulary.** An actor is `member`, `operator`, `session`,
  `system` or `local` with an opaque id; a target is one of twenty-four fixed
  kinds with an opaque id; an outcome is `ok`, `denied` or `failed`. An id must
  match `^[A-Za-z0-9_.:@+-]{1,80}$` and must not contain `aer1` or
  `bootstrap-`: a value shaped like one of the node's secrets is refused
  whole, because a truncated token is still a token. A kind that is not in the
  vocabulary is not stored, and what cannot be cleaned is stored as `NULL`. A
  control-database identity row still names its object in the `detail` keys the
  node already wrote; its target columns stay `NULL` (unknown) except for the
  operator rows and the notes this change adds.
- **No ledger content.** The workspace `detail` is allow-listed: twenty-two
  known keys, scalar values only, 80 characters and 12 keys at most. A key that
  is not on the list, a value that is not a scalar and a token-shaped value are
  dropped before the row is written, so a row can never become a copy of a
  leg, a note, a seat, a registration or a secret. The control database's
  `detail` keeps the semantics it had: the node's own identifiers and the
  operator label. No row carries a path; the request id is the node's own
  sixteen hex characters, the one it also sends as `X-Request-Id`.
- **Who may read.** `GET /api/audit` is viewer-only and answers one page of
  the caller's own workspace (1..200 rows, newest first, a `before` cursor and
  `nextBefore`); `GET /api/audit/export` is viewer-only and answers the same
  rows as one attachment of at most 5000 rows, with `truncated` saying when
  the table holds more, and resolves no name for an actor.
  `/api/admin/audit` stays behind the operator token and answers metadata
  only. Nothing is cached by the service worker, nothing is mirrored into
  browser storage, and no row leaves the node.
- **Attempts that did not happen.** A 403 for a principal the node
  authenticated writes `role.denied` with the node's own route label, the
  required role and the caller's role; an unauthenticated caller writes
  nothing, because the node does not know who it is. A refused or failed
  operator action writes `workspace.suspend.refused`,
  `workspace.resume.refused`, `workspace.delete.refused` or the `.failed` form,
  and its workspace column names a workspace only when the node's own lookup
  serves one — an id the node does not know, or one it has deleted, stays out
  of that column, while the attempted id is named by the row's target. A
  refused workspace write (a save that lost its revision check, a share the
  node refused) writes the same event with `denied`. Every such row is written
  after the refused transaction rolled back, never inside it, and a row that
  cannot be written is logged as `audit.write_failed` and never replaces the
  error the caller receives.
- **Bounded by construction.** Rows that record a refusal are capped at 1000
  per scope (per workspace in the control database, and for the rows that
  belong to no workspace; table-wide in a workspace database), so a refused
  caller cannot become the growth of a table. Rows that record what happened
  are never touched by that cap.
- **Retention.** `AERION_AUDIT_MAX_ROWS` and `AERION_AUDIT_MAX_AGE_DAYS`
  default to `0`, which deletes nothing: a retention period is a maintainer
  decision, and until it is taken a node keeps every row. When a policy is
  configured, a prune keeps the newest rows and runs every 256 writes; a
  workspace prune that deleted rows records `auditOldestRetained` in
  `workspace_meta`, and the activation metric answers `unknown` — never
  `not_activated` — for an archive whose activation window it can no longer
  see. A value that is not a whole number of at least 0 refuses to start.
  Whether an export should carry actor names is the other open decision; today
  it carries ids only.

No new external input, egress host, telemetry destination or runtime
dependency is added. Tests: `server/test_audit.py`, the audit assertions in
`server/test_tenancy.py`, `server/test_admin_routes.py`,
`server/test_tool_routes.py` and `server/test_reports.py`, and the
history-deletion tests in `server/test_agent_history_routes.py`.

## Pending sign-in state in the control database (#380)

The pending OAuth state of the GitHub flow moved from process memory into the
control database, in one new additive table `oauth_states`, so a node may run
more than one process and a restart no longer strands a sign-in that is in
flight. `server/oauth_state.py` holds the store; `server/github_auth.py` keeps
its in-memory `StateStore` for a node with no control database.

- **What a row holds.** The SHA-256 digest of the `state` (the primary key),
  the SHA-256 digest of the browser nonce, the PKCE verifier, the issuing
  client, the issue and expiry times, and the flow's own fields as JSON
  (`intent`, and the workspace, member and session a link was started from).
  The state and the nonce are never stored as they are: the state travels in a
  URL and the nonce is a cookie value, so the database holds no value that
  appears in either. The verifier has to be recoverable — it is what the code
  exchange needs — so it lives in the row until the row is consumed or swept:
  refused once the row's own expiry has passed, and deleted by the next
  `issue`. No access token, client secret, authorization code or traveller data
  is written, and a pending sign-in writes no audit row.
- **Single use across processes.** `consume` reads and deletes the row inside
  one `BEGIN IMMEDIATE` transaction and compares the nonce digest in constant
  time. A replay, a wrong nonce, an unknown state and an expired row are all
  refused, and an attempt that named a real state destroys it, exactly as the
  in-memory store did. Two processes racing for one state cannot both win it.
- **Bounded.** A client may hold `owner_capacity` (8) pending states and the
  node `capacity` (256); both are counted inside the same write transaction as
  the insert, so they hold across every process that shares the database. At
  the node-wide cap the oldest state loses its place instead of the newest
  being refused. Expired rows are deleted by the next `issue`; a node that
  issues nothing keeps at most the cap in expired rows, and `consume` refuses
  them meanwhile. A row carries its own expiry, so a process configured with a
  different TTL still honours the deadline the issuing process wrote.
- **One nonce per tab.** The nonce cookie is named for a digest of its state
  (`aerion_oauth_` plus the first 32 hex characters of SHA-256), so two tabs of
  one browser each keep their own nonce and both can finish; a callback clears
  the cookie of the attempt it answered and leaves another tab's alone. The
  name is a digest, so a state a caller sent is never echoed into a header.
- **What did not change.** The per-IP limit of 20 requests a minute on the two
  endpoints stays in process memory, the GitHub flow itself is unchanged, and
  no new environment variable, egress host, telemetry destination or runtime
  dependency is added.

Known limits: processes that do not share one control database still cannot
complete each other's sign-ins, and the verifier of a pending sign-in is in the
control database file (mode `0600`) until the row is consumed or swept. Tests:
`server/test_oauth_state.py`, `DurableStateRouteTests` and
`LoopbackFlowTests.test_two_tabs_signing_in_at_once_both_complete` in
`server/test_github_routes.py`.

## Operator credentials (amendment, #381)

The hosted-node limit above that says an operator token is a persistent
credential with no expiry and no scope is amended by
[#381](https://github.com/HugoXK/aerion/issues/381). The rest of that bullet
still holds: there is still no second factor, and a leaked credential is still
replaced by rewriting the token file.

- **At rest.** The node keeps the SHA-256 digest of a credential, its label and
  the moments of its life, and never the secret: every value of every control
  table, every byte of every file the node wrote, every log line and the answer
  it returned were read back and hold none of it. A digest is not a secret, but
  it is also not a password hash with a work factor: whoever can read the
  control database can test candidate secrets against it at the speed of
  SHA-256.
- **Scope.** A token-file line may limit a credential to a scope set; a line
  that names none, and `AERION_ADMIN_TOKEN`, hold every scope, which is what a
  node did before. An out-of-scope request is refused with `403
  admin_forbidden` and recorded. A path the node does not serve answers `404`
  whatever the credential holds, so a limited credential learns nothing of it.
- **Expiry and revocation.** `AERION_ADMIN_CREDENTIAL_TTL_DAYS` fixes a
  deadline when the node first records a credential. Removing a line revokes
  its secret for good, so adding the same secret again does not bring it back;
  a rotation records the new secret and revokes the old one with reason
  `rotated`. Creation, rotation, revocation and expiry each write one audit row.
- **Lockout.** `AERION_ADMIN_LOCKOUT_SECONDS` closes the console — node-wide,
  in memory — when a consecutive run of failures reaches
  `AERION_ADMIN_FAILURE_THRESHOLD`. It refuses before anything is
  authenticated, counts no failure, and ends when the cooldown elapses or the
  process restarts. It is not shared between processes and it does not survive
  a restart.
- **Every operator request is recorded.** Exactly one audit row names the
  credential as actor: an action writes its own row, and every path that wrote
  none — a read, a refused credential, a path the node does not serve — writes
  `admin.request` before the answer leaves. A request the node could not
  authenticate names no actor, because the node does not know which credential
  was offered; a request refused before the operator's routes (a bad `Host`,
  the node-wide rate limit, a node that is not ready) writes no row. One row
  per request grows the control database, and the audit retention variables
  still default to deleting nothing.
- **Unchanged.** The operator still sees metadata and never archive content,
  the routes still fail closed when the credential source is unusable, and
  nothing new leaves the node: no new egress host, no telemetry, no new runtime
  dependency.

Tests: `server/test_operator_credentials.py`, the `CredentialTests` cases in
`server/test_admin_routes.py`, and the operator-route cases in
`server/test_reports.py`, `server/test_audit.py` and
`server/test_hosted_ops.py`.
