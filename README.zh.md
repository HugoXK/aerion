<p align="center">
  <img src="brand/logo.svg" alt="Aerion" width="340">
</p>

<h3 align="center">一本有地平线的飞行日志。</h3>

<p align="center">
  一个社交飞行图鉴的开源内核：<br>
  为记得住机型的人而做，以证据为先的飞行档案、航空地图与收藏。
</p>

<p align="center">
  <a href="README.md">English</a> | 简体中文
</p>

<p align="center">
  <a href="https://github.com/HugoXK/aerion/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HugoXK/aerion/actions/workflows/ci.yml/badge.svg?branch=main">
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=white">
  <img alt="Python" src="https://img.shields.io/badge/python-%E2%89%A53.11-3776AB?logo=python&logoColor=white">
  <img alt="Status" src="https://img.shields.io/badge/status-v1.2.0-339933">
  <img alt="Licence" src="https://img.shields.io/badge/licence-Apache--2.0-101613">
</p>

---

> **当前状态。** 当前发布为 `v1.2.0`，是第一个正式（非 beta）版本
> （[ADR-0033](docs/adr/0033-official-release-v1-2-0.md)）。产品包含两套界面：
> 根路径 `/` 的原生 **Atelier** 壳与 `classic.html` 的经典文档，绑定同一份
> 档案（schema v8）。飞行档案、航空地图、图鉴、核验工作台、数据覆盖台、
> Ed25519 签名护照 v4、本机身份/多工作区（邀请与吊销、所有权转移）、
> 基于文件的设备同步、本机圈子、云端订阅记账、航段附件、个人记忆、
> 可安装的离线壳，以及运营者可自建的多租户托管节点（GitHub 登录、租户、
> 运营控制台，套件在 [`deploy/hosted/`](deploy/hosted)）均已实现。
> 由项目方运营的服务、托管同步、后台同步、托管发现与支付处理**尚未实现**；
> 设计见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，排期见
> [`docs/ROADMAP.md`](docs/ROADMAP.md)。#4 的双人证据准入与生产评审仍是
> 未关闭项——"正式版"是发布决定，不等于宣称它们已通过。
>
> 目前 Aerion 默认是单用户的本机服务：只监听回环地址，不调用付费航班接口，
> 不提供实时航班，也不发送遥测。

## 为什么是 Aerion

航司 App 在飞机停稳时就结束了。Aerion 从那一刻开始。

它服务的是旅行之后、下一次出发之前的那部分航空：你飞过的航线、到过的机场、
还想遇见的机型，以及值得比较的朋友的航图。每一条记录都会进入地图、图鉴与
研究队列；每一个空白，都会变成下一个目的地。本地档案今天已经完整；托管账号、
同步服务与社交层是下一段地平线。

- 我飞过什么？坐的是哪种机型？
- 还缺哪些机场、航司与机型家族？
- 下一个值得研究的未到访机场是哪一个？
- 真正飞到之后，我学到了什么？

大圆估算永远不会被包装成班期、票价或已确认的机型。证据不足时，Aerion 会
明确写出**未知**。

## 产品

| 界面 | 作用 | 边界 |
| --- | --- | --- |
| **Atelier** | 根路径的原生壳：飞行客厅、下一班卡片、地球仪、录入器、探索检查器、年度回顾、护照与账户设置 | 航段编辑、附件与导入仍在注册的经典出口之后；台账逐项记录 |
| **飞行档案** | 校验后的增删改查、状态语义、如所记录的时刻、按年份分组的旅程、搜索、CSV 导入导出、JSON 备份、图片/PDF 附件（25 MB 上限） | 不自动导入订单 |
| **航空地图** | 大圆航线、个人图层、筛选、年度指标、历史观测网络叠加 | 不是实际航迹或导航数据 |
| **航空图鉴** | 34 个机型（30 个收录）、27 家航司（26 家收录）、16 个家族，四种状态、缺口与排除；实体注册表 136 家航司、47 种机型 | 策展数据集，不是全球注册表 |
| **核验** | 引擎、工作台与工作流运行时：先身份后事实，按来源核验一条飞行，复核后才准入 | 不核验实时班期或票价 |
| **研究** | 持久运行、检查点、围栏令牌、候选、观测证据、定时简报、复盘门禁 | 确定性执行器，无 LLM 智能体 |
| **记忆** | 个人偏好与带日期的实体事实，随档案同步与备份；智能体分级路由按需加载 | 旅行者自己的授权存储，不是用户画像 |
| **数据覆盖** | 由数据清单推导的区域 × 能力矩阵 | 声明覆盖不等于数据完整 |
| **航空主页** | Ed25519 签名护照 v4（设备本地密钥、显式钉住、轮换、撤销），以内容一致性哈希封存的 v3 文档仍被接受，可嵌入的公开主页 | 发布是手动且需复核的步骤 |
| **圈子** | 护照 v4、双向关注、逐段共享日志、旅行手记、同航班的人、屏蔽与审核队列 | 本机 JSON 文件；无私信、无档案访问、无排行榜 |
| **订阅记账** | 云租户订阅、套餐配额、用量读数、按月无价发票与对账、回环模型密钥 | 供应商中立；暂无支付处理、价格与币种；自建节点不是云租户 |
| **权限复核** | 所有者/编辑/只读角色、一次性邀请、邀请吊销、活动会话复核与吊销、显式所有权转移、有界审计 | 一台机器的本机工作流边界；无密码、OIDC 或托管身份 |
| **应用壳** | 可安装 PWA、缓存界面（v44）、单用户节点的离线只读档案；首访 144.7 KB gzip，预算 200 KB | 无离线写队列与后台同步；共享工作区永不镜像进浏览器 |

完整的循环是封闭的：只有当档案里存在一条涉及所选机场的真实航班时，
才能写下复盘。

```text
记录一次真实飞行
        │
        ▼
探索地图与图鉴
        │
        ▼
创建研究简报  ──► 比较候选与来源
        │                        │
        │                        ▼
        │                选定一个去调查
        │                        │
        └──────────► 去飞 ◄──────┘
                     │
                     ▼
              记录真实航班
                     │
                     ▼
                写下飞行复盘
```

## 快速开始

需要 **Node 18+**（推荐 22）、**Python 3.11+** 与 npm。

```sh
npm ci
npm run build
npm run workspace
```

打开 **http://127.0.0.1:4174** —— Atelier 壳；经典文档仍在 `classic.html`。
服务只绑定回环地址，工作区保存在 `.aerion/workspace.db`。

若要在同一台机器上供多人使用，可启用本机身份层：

```sh
python3 server/service.py --tenancy   # 或：AERION_TENANCY=1 npm run workspace
```

首个所有者只能在回环地址创建；工作区、角色、一次性邀请、审计与“先导出再删除”
见 [`docs/WORKSPACE.md`](docs/WORKSPACE.md)。这是本机工作流边界，不是认证系统；
默认单用户服务保持不变。

另有纯静态、仅归档的预览：

```sh
npm start          # http://127.0.0.1:4173
```

研究功能需要工作区服务。预览与服务使用各自独立的存储；旧浏览器档案需通过
显式 JSON 导入迁移。

## 架构

```text
浏览器（Atelier + 经典） ── 同源 JSON ──► Python 服务 ──► SQLite
    │                                       ├─ 飞行档案 + 修订
    ├─ 地图 / 图鉴                          ├─ 研究运行 + 证据
    ├─ 表单 / 导入 / 附件                    └─ 快照 + 审计 + 记忆
    └─ 主页导出

静态数据：Natural Earth 几何 · OurAirports 快照 · BTS T-100 历史月份
```

浏览器从不直接请求第三方（托管节点上唯一的出站是两台 GitHub OAuth
主机的白名单）。Python 服务持有持久状态，只使用标准库。运行时
**零 npm 依赖**；静态构建本身就是完整的归档应用，Atelier 的壳外模块
全部按需加载。完整模块图与规划中的多租户拓扑见
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

## 数据与隐私

- **机场。** 9,054 个带 IATA 代码且未关闭的机场，来自
  [OurAirports 公有领域数据集](https://ourairports.com/data/)；来源、抓取日期
  与 SHA-256 记录在 `data/airports.metadata.json`。
- **历史航线。** 110,494 条航线-月份记录（12 个月，2025-10 至 2026-09；
  1,790,657 班已执行离港），来自美国交通统计局 T-100 International Segment
  （公有领域）。它们是已执行的历史运营，不是班期、票价或当前机型。
- **实体注册表。** 136 家航司与 47 种机型实体，由策展核心与固定 T-100 窗口、
  固定的 Wikidata 身份提取（2026.12.11）合并而来；合并规则、排除项与校验和
  在 `data/registry/`。
- **世界几何。** Natural Earth 公有领域数据。航线为大圆估算，不是实际航迹。
- **航司标志与机型侧视图。** `assets/` 收录 593 个客运航司标志与 12 张制造商
  侧视图（共 605 个素材、两个来源归档），仅用于识别。它们是各自权利人的商标，
  可能同时受著作权保护，不代表任何背书。逐项来源、署名与许可说明在
  `assets/manifest.json`，校验和在 `assets/manifest.sha256.json`，移除路径见
  [`ATTRIBUTION.md`](ATTRIBUTION.md)。缺少图片不会隐藏任何实体，也不会阻止
  收藏。纯货运承运人不收录、不随包分发：素材目录是客运目录，被排除的条目
  与理由记录在目录的 `exclusions` 中。
- **你的档案。** 用户录入或用户自有的 CSV，以及附件——其字节只留在设备本地或
  节点的租户隔离存储中，不会发送到外部服务。单用户节点仅为离线只读渲染把最后
  一份档案镜像进浏览器；共享工作区的档案永不复制进浏览器。
- **主页。** 由显式聚合白名单生成；日期、航线、注册号与私人笔记永不进入。
- **遥测与付费接口。** 均无。可选的本地模型草案接口只接受回环地址的
  OpenAI 兼容服务，且默认关闭。

数据策略与转换细节见 [`docs/DATA.md`](docs/DATA.md)。

## 验证

CI 运行于 Ubuntu 24.04、Node 22 与 Python 3.11：`verification` 作业
（静态契约、单元与服务测试、全部浏览器门禁）与 `container` 作业
（镜像构建、就绪探针、恢复演练、托管节点启动、备份/核验/恢复、隐私日志扫描）。

```sh
npm run schema:check      # 档案 schema v8 与生成契约一致
npm run parity:check      # 经典 ↔ Atelier 能力对等台账
npm run action-ledger:check  # 经典出口的路由所有权棘轮
npm run taxonomy:check    # 34 机型 / 27 航司 / 16 家族
npm run data:check        # 来源、校验和与署名
npm run observations:verify && npm run observations:check
npm run entities:verify && npm run entities:check
npm run registry:check    # 实体包与其来源一致
npm run tokens:check      # 生成的 token 与 design/tokens.json 一致
npm run brand:check       # 品牌资产与生成器、token 一致
npm run secrets:check     # 无凭证模式
npm run bench:check && npm run agent:eval:check
npm run aviation:eval:check && npm run plan:eval:check && npm run verify:eval:check
npm run test:bench
npm test                  # 领域、存储、运行时与设计契约
npm run test:service      # SQLite、研究运行时、备份、恢复、身份层与圈子
npm run drill:restore
npm run build
npm run test:a11y         # 经典 + Atelier 页面 × 视口 × 主题 × 语言
npm run test:visual       # 页面快照 + 变更自检
npm run test:perf         # 包体、DOM 与首屏预算
npm run test:browser      # 增删改查、持久化、探索、移动端
node scripts/next-smoke.mjs   # 真实节点上的 Atelier 旅程
npm run test:locale       # 语言与格式门禁
npm run test:workspace    # 运行时、证据、覆盖、认证、移动端
npm run test:tenancy      # 领取、角色、吊销、隔离、先导出再删除
npm run test:admin        # 运营控制台路由与审计
npm run test:sync         # 两台设备的同步包、冲突与配对令牌
npm run test:circle       # 护照、关注、共享、同航班的人与审核
npm run test:billing      # 云套餐、配额、发票、密钥轮换
npm run test:pwa          # 清单、Service Worker、离线只读壳
npm audit --omit=dev
```

[`docs/VERIFY.md`](docs/VERIFY.md) 区分“已运行的检查”与“仍未关闭的检查”。

## 部署

Aerion 默认是**单用户本机服务**，不要把这种模式的 API 暴露在公网地址或未经
认证的代理之后。你可以自己运营一个多租户节点（GitHub 登录、租户、运营控制台），
套件在 [`deploy/hosted/`](deploy/hosted)，手册见
[`docs/DEPLOY.md`](docs/DEPLOY.md)。本项目不替你运行任何服务。真实的 GitHub
登录尚未在本仓库中对着 GitHub 跑过，第一次线上登录就是验证步骤；维护者自己的
线上节点（`aerion.hugoxk.online`）仍运行旧版构建、等待重新部署，这是运营步骤，
不属于本发布。只有公开组件与经复核的 `profile.json` 适合单独托管。

## 路线图

| 阶段 | 目标 | 状态 |
| --- | --- | --- |
| v1.1.0-beta.1 | 以证据为先的本机工作区、Horizon 界面 | 被 v1.2.0 取代 |
| **v1.2.0** | Atelier 壳、托管节点套件、核验栈、附件、记忆、schema v8 | **已发布** |
| v1.1.0 稳定版门槛 | 双人证据准入与生产评审 | 作为 [#4](https://github.com/HugoXK/aerion/issues/4) 保持开放；不再作为版本门槛（[ADR-0033](docs/adr/0033-official-release-v1-2-0.md)） |
| H1 · 可用 | 托管账号、同步服务、后台同步、上手流程、云端部署 | 部分交付 |
| H2 · 社交 | 本机圈子已交付；托管发现、嵌入与透明度报告 | 部分交付 |
| H3 · 智能 | 更广的开源数据、带引用的研究助手 | 规划中 |

细节、门禁与终止标准见 [`docs/ROADMAP.md`](docs/ROADMAP.md)。

## 目录结构

| 路径 | 作用 |
| --- | --- |
| `src/` | Atelier 与经典页面、交互、领域规则、公开组件 |
| `server/` | 本机 SQLite 服务、研究运行时、可选本地模型 |
| `data/` | 版本化的开源数据与来源清单 |
| `assets/` | 生成的实体素材包：航司标志、机型侧视图、来源清单与校验和 |
| `design/` | Token、组件契约、描边字标 |
| `brand/` | 生成的标志、符号、应用图标、favicon 与社交卡片 |
| `deploy/hosted/` | 托管节点启动套件：compose 文件、nginx 示例、备份脚本 |
| `scripts/` | 构建、数据、品牌与质量门禁 |
| `test/` | 领域、存储、运行时与设计契约 |
| `docs/` | 产品、架构、品牌、数据、工作区、部署、验证；优先级见 [`docs/plan/README.md`](docs/plan/README.md#0-precedence) |

## 品牌

名字、标志与界面是一套系统：纸面、墨轨、一处朱红信号，以及一条落向地平线
的航线画成的字母 A。主标志是带朱红句点的字标；符号只用于应用图标、头像与
水印。构造、留白、配色与误用见 [`docs/BRAND.md`](docs/BRAND.md)，界面语言见
[`docs/DESIGN.md`](docs/DESIGN.md)。

修改几何或 token 后重新生成全部品牌资产：

```sh
npm run brand
```

## 贡献

改动前先读 [`CONTRIBUTING.md`](CONTRIBUTING.md)；智能体另读
[`AGENTS.md`](AGENTS.md)。两份文档不一致时，以
[`docs/plan/README.md`](docs/plan/README.md#0-precedence) 的优先级为准。
定位、受众、竞争框架与商业模式见 [`docs/PRODUCT.md`](docs/PRODUCT.md)；
带日期的能力快照见 [`docs/AUDIT.md`](docs/AUDIT.md)。

## 许可

源代码：**Apache-2.0**（见 [`LICENSE`](LICENSE) 与 [`NOTICE`](NOTICE)）。
文档：**CC BY 4.0**。数据：各来源清单声明的许可。Aerion 的名称、标志与品牌
资产**不在**源代码许可之内，见 [`TRADEMARK.md`](TRADEMARK.md)；`assets/` 中的
第三方标志同样不在源代码许可之内，见 [`ATTRIBUTION.md`](ATTRIBUTION.md)。

## 作者

**[HugoXK](https://github.com/HugoXK)**
