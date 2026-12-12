<h1 align="center">AERION · 飞行图鉴</h1>

<p align="center">
  <b>一本有地平线的飞行日志。</b><br>
  A logbook with a horizon.
</p>

<p align="center">
  写给飞过的航程、收藏的机场，<br>
  以及那个还没去、却一直惦记的下一站。
</p>

<p align="center">
  <a href="https://github.com/HugoXK/aerion/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/HugoXK/aerion/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=white">
  <img alt="Python" src="https://img.shields.io/badge/python-%E2%89%A53.11-3776AB?logo=python&logoColor=white">
  <img alt="Status" src="https://img.shields.io/badge/status-v1.1%20beta-2f6f5e">
</p>

<p align="center"><a href="README.md">English</a> | 中文</p>

---

> **状态：** `v1.1.0-beta.1` 已在 `main` 发布（PR-13…PR-37 已合入，最新 CI 为绿色）。
> 飞行日志、地图册、收藏、持久化研究工作区、固定观测数据智能、覆盖台、签名公开档案与体验外壳均已实现。
> 实时班表、票价、当前实际执飞机型、托管账号体系和模型驱动的智能体**尚未包含**。
> 这是 beta，不是 v1.1 稳定版；未通过的发布门槛与已知限制见 [`CHANGELOG.md`](CHANGELOG.md) 和 [`docs/plan/release-report.md`](docs/plan/release-report.md)。

Aerion 是写给航空爱好者的本地优先飞行日志。别人收藏邮票，我们收藏机场。每记录一段航程，它就加入地图、收藏夹和研究队列；每一个还没抵达的机场，也因此有了成为计划的位置。

## 目录

- [为什么做 Aerion](#为什么做-aerion)
- [它是什么，不是什么](#它是什么不是什么)
- [核心闭环](#核心闭环)
- [功能状态](#功能状态)
- [快速开始](#快速开始)
- [研究如何运行](#研究如何运行)
- [架构](#架构)
- [数据与隐私](#数据与隐私)
- [验证](#验证)
- [部署](#部署)
- [路线图](#路线图)
- [项目结构](#项目结构)
- [参与贡献](#参与贡献)
- [许可证](#许可证)
- [作者](#作者)

## 为什么做 Aerion

大多数航空应用从登机口开始：起飞、延误、登机口、改签。Aerion 从书架开始——飞过的航线、到过的机场、还想遇见的机型。它关心的是旅行之前和之后的那部分航空。

- 我飞过哪些航程？
- 我收藏了什么，还缺什么？
- 下一个值得研究的未访机场是哪个？
- 真正飞到之后，我学到了什么？

它保留一份持久、属于用户自己的记录，并把下一个问题说清楚。价值来自个人档案和研究闭环，而不是某条专有的实时数据源。大圆距离不会被包装成班期、票价或确认机型：证据缺失时，Aerion 就写 **未知**。

更完整的产品定位与竞品边界见 `docs/PRODUCT.md`。

## 它是什么，不是什么

| 它是 | 它不是 |
| --- | --- |
| 个人的飞行日志、地图册与收藏 | 实时航班追踪器 |
| 可搜索的机场、航司、机型收藏 | 订票或比价引擎 |
| 带证据边界的持久研究笔记 | 会替你订票、购买或发布的自主智能体 |
| 基于开放机场数据的确定性候选引擎 | 已确认班表或执飞信息的来源 |
| 经用户审核、刻意很小的公开档案 | 托管的多租户账号系统 |

## 核心闭环

```text
记录一次真实飞行
        │
        ▼
浏览地图册与收藏
        │
        ▼
打开研究简报  ──►  比较候选与来源笔记
        │                              │
        │                              ▼
        │                     选定一个继续研究
        │                              │
        └──────────────► 真正去飞 ◄────┘
                           │
                           ▼
                    记录这次实际飞行
                           │
                           ▼
                    写飞行后复盘
```

这个闭环是刻意闭合的：只有记录了一次真正包含所选机场的飞行，才能写飞行后复盘。

## 功能状态

| 模块 | v1.1 beta 已具备 | 边界 |
| --- | --- | --- |
| 飞行日志 | 校验后的增删改查、状态语义、按年份分组的旅程时间线、搜索、分页、CSV 导入导出、JSON 备份恢复 | 不自动导入航司订单 |
| 地图册与护照 | 估算的大圆航线、个人图层、筛选、年度统计，以及独立的观测网络叠加层 | 不是实际航迹或导航数据 |
| 收藏与目录 | 30 个计入分母的机型、26 家航司、16 个系列；四态、缺口、排除原因与每个实体的观测档案 | 精选分类目录，不声称全球完整 |
| 观测智能 | 12 个固定 T-100 月份、客运资格、类型化领域查询与机型/航司/机场报告、显式时间判定 | 历史报告，覆盖美国端点，不是班表、票价或订座 |
| 研究 | SQLite 队列、确定性有界执行器、自适应证据窗口、类型化 `AgentResult` v1、证据门槛复盘 | 不校验实时班表、票价或实际执飞 |
| 覆盖台 | 摘要指标、按能力计量条、无覆盖能力清单与数据集账本 | 声明覆盖率不是数据完整度 |
| 公开档案 | 契约版本 3 白名单、收藏覆盖、SHA-256 签名、撤销与独立 widget | 发布是人工审核步骤 |
| 体验与无障碍 | 持久化来源/时间上下文栏、显式 locale 格式化、九页无障碍门禁、明暗主题 | 界面文案仍只有 zh-CN |
| 可靠性 | 版本校验、快照、浏览器写锁、工作区备份恢复、容器与恢复演练 | 本地单用户服务，无托管账号 |
| 智能体 | 确定性规则 worker | 尚无 LLM、持久调度器或外部动作（#3） |

## 快速开始

需要 **Node 18+**（推荐 22）、**Python 3.11+** 和 npm。请从 `main` 检出：

```sh
npm ci
npm run build
npm run workspace
```

打开 **http://127.0.0.1:4174**。服务只监听回环地址，工作区保存在 `.aerion/workspace.db`。

仅档案的静态预览仍然可用，地址是 **http://127.0.0.1:4173**：

```sh
npm start
```

持久化研究需要 `npm run workspace`。静态预览和本地服务使用各自独立的数据；要把旧浏览器档案迁移到服务，请使用显式 JSON 导入。

## 研究如何运行

一份简报记录出发机场、距离上限和研究目标。当前 worker 是确定性的：

1. 读取一份飞行记录的固定快照。
2. 筛选距离内、尚未访问过的大型机场。
3. 按球面大圆距离排序。
4. 写出一份带来源标记和明确限制的报告。
5. 用户比较候选、附上 HTTPS 来源并选定一个。

worker 不调用模型，也不会编造证据。用户填写的机型和偏好文字会保留在简报里，但不会被悄悄匹配成真实航班。班表、票价和执飞机型在用户提供来源之前始终标记为 **未知**。

状态流转：

```text
queued ─► running ─► ready ─► selected ─► reviewed
   │          │
   ├─ cancel ─┤
   │          └─ fail ─► retry
   └─ cancel ──────────► retry
```

`queued`、`running`、`failed` 的任务可以取消；`failed` 和 `cancelled` 的任务可以重试。租约过期后任务回到队列；一次计算只能在自己的原始租约下写入结果。

## 架构

```text
浏览器 Studio ── 同源 JSON API ──► Python 本地服务 ──► SQLite
      │                                      ├─ 飞行档案 + 版本
      ├─ 地图册 / 收藏                       ├─ 研究队列 + 报告
      ├─ 档案表单                            └─ 快照 + 审计事件
      └─ 公开档案导出

静态数据：Natural Earth 几何 + 带版本的 OurAirports 机场快照 + BTS T-100 观测数据
```

| 层 | 职责 |
| --- | --- |
| `src/core.mjs` | 校验、schema v1、CSV 交换、距离、跨日期变更线投影、统计、任务评估、公开数据白名单 |
| `src/app.mjs` | 路由式 Studio、交互、筛选、文本安全的 SVG/DOM 渲染、导入确认 |
| `src/workspace.mjs` | 研究界面、候选比较、证据与复盘流程 |
| `src/widget.mjs` | 独立公开 widget，先校验再展示显式发布的聚合文件 |
| `server/service.py` | SQLite 工作区、版本比较并交换、任务状态、租约、快照、备份恢复 |
| `scripts/` | 无依赖构建、本地服务、机场数据更新、浏览器 smoke |
| `data/` | 带版本和来源元数据的开放地理数据 |

JavaScript 领域模块与 UI 解耦；Python 服务拥有持久状态，并且只使用标准库。运行时 **没有 npm 依赖**，Playwright 只用于开发测试。

## 数据与隐私

- **机场：** 9,054 个唯一 IATA 代码、非关闭状态的机场，来自 [OurAirports 公有领域数据](https://ourairports.com/data/)。来源 URL、获取日期和 SHA-256 记录在 `data/airports.metadata.json`。
- **观测航线：** 美国运输统计局 T-100 国际航段的 110,494 条“航线 × 月份”观测（公有领域），覆盖 2025-10 … 2026-09。它们是承运人报告的历史执行记录，不是班表或当前航班；仅包含至少一端在美国境内的航段，未识别的 BTS 机型代码保持显式未知。
- **世界几何：** Natural Earth 公有领域数据。航线是估算的大圆弧，不是实际飞行路径。
- **飞行记录：** 用户输入或用户自己的 CSV，绝不发送到外部服务。
- **研究：** 简报、候选、来源笔记和复盘都保存在本地 SQLite 工作区。
- **公开档案：** 由显式聚合白名单生成；导出前排除日期、航线、注册号和个人笔记。
- **遥测与付费 API：** 都没有。
- **备份：** 工作区导出包含私人飞行和研究数据，分享前请自行审核并保护。

数据来源与转换细节见 `docs/DATA.md`。

## 验证

CI 在 Ubuntu 24.04、Node 22、Python 3.11 上运行，`verification` 任务覆盖：

```sh
npm run test:service
npm test
npm run build
npm run test:browser
npm run test:workspace
npm audit --omit=dev
```

浏览器检查会安装 Playwright Chromium。本地运行：

```sh
npx playwright install chromium
npm run test:browser
npm run test:workspace
```

也可以通过 `CHROME_PATH` 使用本机 Chrome。`docs/VERIFY.md` 区分了已经跑过的检查和仍未完成的检查。

## 部署

Aerion 是**单用户 localhost 服务**。不要把 API 暴露在公网地址或没有认证的反向代理后面。

公开 widget 可以和私有工作区分开部署。只发布 widget 资源和审核过的 `profile.json`，绝不发布工作区备份。`docs/DEPLOY.md` 说明了审核和托管步骤。目前不声明任何生产部署。

## 路线图

| 阶段 | 目标 | 跟踪 |
| --- | --- | --- |
| v0.9 | 本地优先基础：记录、地图册、收藏、研究、公开档案 | [PR #5](https://github.com/HugoXK/aerion/pull/5) |
| v1.0 | 未打标签的基础版本：契约、数据注册表、观测包、AgentResult、容器与评测（PR-01…PR-17） | — |
| **v1.1 beta** | **`v1.1.0-beta.1`**：观测智能、覆盖台、公开档案 v2、体验外壳 | [发布说明](CHANGELOG.md) |
| v1.1 稳定版 | 未完成：双人证据准入与生产评审 | [#4](https://github.com/HugoXK/aerion/issues/4) |
| 后续 | 完整目录；持久调度器与有界本地推理 | [#2](https://github.com/HugoXK/aerion/issues/2)、[#3](https://github.com/HugoXK/aerion/issues/3) |

路线图是一组门槛，不是日期承诺。每个阶段只有在验收标准和验证记录都完成后才算发布。

## 项目结构

| 路径 | 作用 |
| --- | --- |
| `src/` | Studio 页面、交互、领域规则和公开 widget |
| `server/` | 本地 SQLite 服务、研究 worker 和服务测试 |
| `data/` | 带版本和来源元数据的开放地理数据 |
| `scripts/` | 构建、本地预览、数据更新和浏览器 smoke |
| `test/` | JavaScript 领域、存储和 worker 检查 |
| `docs/` | 产品、数据、工作区、部署和验证记录 |
| `.github/workflows/` | CI 门槛 |

## 参与贡献

Aerion 目前是公开预览。较大的改动请先开 issue，写清问题、范围和验收标准。改动应小、可验证：

- 领域不变量需要回归测试。
- 没有来源片段和通过的检查，不得把结论标成 `verified`。
- 公开档案必须独立于原始私人档案。
- 没有明确决策，不引入付费 API、遥测或运行时 npm 依赖。
- 记录实际跑过的命令和没有验证的边界。

## 许可证

本仓库已公开，但在添加 `LICENSE` 文件之前，不授予再分发许可。

## 作者

**[HugoXK](https://github.com/HugoXK)**
