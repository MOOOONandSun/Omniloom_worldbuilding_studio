# 织界（Omniloom）

**OMNILOOM · 通用动态世界观构建工作台 · Dynamic Worldbuilding Studio**

> 编织世界，塑造可能。
>
> Weave Worlds. Shape Possibilities.

织界面向所有世界观创作者，目标是让作者在本地网页中记录和构建世界、关联与管理设定、追踪世界的演化，并推演不同的可能。题材、世界规模、法则和创作形式由作者决定。平台内部标识为 `omniloom`，Worldbuilding Studio 只描述产品类别。

当前版本为 **V1.1 本地 Web 稳定版**（版本 `1.1.0`，数据库 schema 10、单世界文件格式 v8，前后端已完成全量联合验收）。详见 [V1.1 后端交付](docs/releases/v1.1-backend.md) 与 [V1.1 前端交付与联合验收记录](docs/releases/v1.1-frontend.md)。在 Windows 上双击 [启动织界.cmd](启动织界.cmd)，保持启动窗口开启，浏览器中输入世界名称即可开始创作。运行时完全离线，无需外网、AI、账号或 API Key。

## 核心能力（V0.1 – V1.1）

- **世界观与结构化资料（F01–F08）**：多世界隔离、自定义实体类型/组件/字段、基础与专业双模式共享数据与草稿、自由文档与本地检索、静态与动态事实、自定义多级时间单位（默认年/月/日/时/分/秒）与并行历法/纪元更迭、反向关系与软删除回收站。
- **动态历史与知识管理（F09–F13）**：事件效果预览与事务提交、单批撤回、因果时间线与模糊时间、交互知识图谱与家族树、程序化一致性检查与有意例外、正文动态引用预览、创作修订比较与追加回滚。
- **多视角世界与小说创作（F14–F18）**：历史地图与图层、宇宙/内部世界/世界线分叉与历史快照、角色认知与观点演变、卷章场景小说工坊与导出、叙事与世界双轨故事线/伏笔/人物成长弧。
- **离线推演与数值模拟（F19–F20）**：独立沙盒实验、冻结初值、手动/规则/混合推演、安全公式编辑器与内置数值模板、固定种子确定性复算、差异预览与冲突拦截、作者确认后采纳写入目标世界线。
- **大型世界观传输、导入前检查与本地附件（F21 · V0.5–V1.0）**：单世界原始二进制流式导入导出（上限 128 MiB / 20 万业务行，兼容旧版 v1–v8，附导出预检与实时进度/取消）、无副作用的「只检查文件」演练（前端按钮与 CLI `--check`）、世界观封面、资料头像、小说封面与通用本地附件（PNG/JPEG/WebP/PDF/UTF-8 TXT，单件 1 B–10 MiB，支持两步安全换图与回收站恢复）、整库安全备份恢复与多空间代次隔离。
- **全生命周期治理与回收站清理（V1.1）**：首页世界观回收站单个彻底删除与清空、独立世界回收站（`#/world/:id/trash`）与各模块原地彻底删除（连带子项警示、引用/历史保护与跳过原因透明回执）、附件与封面/头像单删及按作用域清空、整库正常与损坏备份目录核验删除、推演实验/未采纳运行/规则集生命周期（保留已采纳收据与复算校验）、扩展组件/宇宙/内部世界/世界线/快照管理，以及主线与分支动态事实修订移除。

## 为什么叫织界

Omniloom 由 Omni（万物、全部）和 Loom（织机、编织）组合而成。「织界」取其意，表达编织世界、构建诸界。

**实体为载体、事实为基础、事件驱动变化、时间贯穿全局。**

实体是丝线，事实是编织的基本单元，关系让丝线交织。时间指向织物延伸的方向，事件是改变纹理的节点，规则决定世界如何编织和演化。不同世界线对应不同的编织路径，模拟与推演让作者探索世界发展的种种可能。最终形成的织物就是完整的世界观。

## 首个长期原创世界观

**超幻想都市（Fantasia Nexus）**，简称「超幻都」，英文品牌展示为 FANTASIA NEXUS，内部标识为 `fantasia-nexus`。

> 无限世界，于此交汇。
>
> Where Infinite Worlds Meet.

作者计划用织界长期构建这个原创世界观。已确认的核心概念是，无数平行世界与平行宇宙通过名为「超幻想都市」的中继站交流。不同世界、宇宙与文明相互接触、交流与融合，产生了奇异的文明。都市的具体设定均由作者在项目数据中独立创作，不进入织界的通用核心。当前工程目录位于 `D:\超幻想都市`，目录名称不决定平台身份或默认加载内容。

## 从源码安装与启动

已在 Windows x64、Node.js 26.13.1 和 npm 11.20.0 验证。首次安装依赖需联网，已有依赖和构建产物时可直接离线运行。

```powershell
Set-Location -LiteralPath 'D:\超幻想都市'
npm.cmd ci
npm.cmd --offline run build
npm.cmd --offline start
```

在浏览器打开 [本地工作台](http://127.0.0.1:4310/)，应看到「我的世界观」。也可直接双击 [启动织界.cmd](启动织界.cmd)，使用 Ctrl+C 停止服务。

## 本地数据、迁移与升级

- 开发版和构建版默认共用项目根目录下的 `data/omniloom.sqlite`。首次启动创建空库，未预置任何世界。请保留根目录的 `migrations/`（`001`–`010`）。
- 升级前请先停止旧服务，将整个 `data/` 目录备份到仓库外的私有位置。V1.1 首次启动时会自动无损应用增量迁移 `010` 至 schema 10（旧版 V1.0 无法直接读取升级后的 schema 10 数据库，回退需使用升级前备份）。不要改写已执行的 SQL 迁移文件或让新旧版本同时打开同一数据库。
- 在独立终端设置 `$env:OMNILOOM_DB_PATH = ':memory:'` 后运行 `npm.cmd --offline start`，可无落盘临时试跑。
- 整库备份清单格式为 1，支持 schema 3–10 的只读校验、隔离升级恢复与安全删除。单世界 JSON 导出为 v8，导入兼容 v1–v8（也可使用 `node scripts/import-project.mjs --check <文件路径>` 先检查文件，或去掉 `--check` 通过本机接口正式导入）。

## 开发与验证

| 命令 | 用途 |
|---|---|
| `npm.cmd run dev` | 同时启动 [开发页面](http://127.0.0.1:5173/) 和本地 API（4310）。 |
| `npm.cmd run typecheck` | 检查前端、后端、脚本与测试的 TypeScript 类型。 |
| `npm.cmd --offline test` | 运行 Vitest 全量自动化测试（25 个测试文件 / 210 项）。 |
| `npm.cmd --offline run build` | 类型检查并构建 `dist/client` 与 `dist/server`。 |
| `npm.cmd --offline start` | 启动生产构建版（127.0.0.1:4310 同源提供页面与 API）。 |
| `node scripts/verify-v11-backend.mjs` | 隔离临时库运行 V1.1 生命周期、回收站清理与备份删除 HTTP 验收。 |
| `node scripts/verify-v11-ui.mjs` | 隔离临时库运行 V1.1 真实 Chrome 本机 9 大流程、双空间与深色窄屏验收。 |
| `node scripts/verify-v1-backend.mjs` | 隔离临时库运行 V1.0 真实创作、检查、迁移与恢复 HTTP 验收。 |
| `node scripts/verify-v1-ui.mjs` | 隔离临时库运行 V1.0 真实 Chrome 浏览器双页与多空间端到端验收。 |
| `node scripts/verify-v05-backend.mjs` | 隔离临时库运行 V0.5 大文件、附件、恢复与重启回归验收。 |
| `node scripts/verify-v05-ui.mjs` | 隔离临时库运行 V0.5 真实 Chrome 浏览器回归验收。 |
| `node scripts/verify-v02.mjs` | 隔离临时库运行 V0.2 动态历史浏览器回归验收。 |

- 开发版与构建版共用 4310 端口，默认仅监听 `127.0.0.1`。健康检查接口 [GET /api/health](http://127.0.0.1:4310/api/health) 应返回 `{"service":"omniloom","status":"ok"}`。

## 工程结构

- `src/client/`：React + TypeScript 前端工作台（含 10 组胶片色盘浅/深 20 套主题与 `v03`/`v04`/`v05`/`v11` 模块）。
- `src/server/`：Fastify 本地服务与模块化存储（`storage`、`projects`、`time`、`documents`、`events`、`history`、`recovery`、`v03`、`v04`、`v05`）。
- `src/shared/`：前后端共享契约与历法/推演类型定义。
- `migrations/`：顺序执行的 SQLite 增量迁移脚本（`001`–`010`，固定 LF 换行以保证 SHA-256 一致）。
- `public/`：仅包含应用自带的离线静态图标资源（`compass.svg`、`weave.svg`）。
- `tests/` 与 `scripts/`：Vitest 单元测试、离线浏览器验收脚本与本机导入工具。
- `.gitignore` 已排除本地数据库、备份、创作资料目录、依赖、构建产物、测试截图与公网凭证。

## 项目资料

- 工程规范与设计：[AGENTS.md](AGENTS.md) · [决策记录](DECISIONS.md) · [模型设计](DESIGN.md) · [功能清单](FEATURES.md) · [路线图](ROADMAP.md) · [工作计划](WORKPLAN.md) · [讨论摘要](DISCUSSION.md)
- 协作与设计体系：[团队分工与派单](docs/team/README.md) · [前端设计语言](docs/frontend-design-system.md)
- 接口契约：[V0.3 后端 API](docs/v0.3-backend-api.md) · [V0.4 后端 API](docs/v0.4-backend-api.md) · [V0.5 后端 API](docs/v0.5-backend-api.md) · [V1.0 后端 API](docs/v1.0-backend-api.md) · [V1.1 后端 API](docs/v1.1-backend-api.md)
- 版本交付：[V1.1 后端交付](docs/releases/v1.1-backend.md) · [V1.1 前端交付](docs/releases/v1.1-frontend.md) · [V1.0 后端交付](docs/releases/v1.0-backend.md) · [V1.0 前端交付](docs/releases/v1.0-frontend.md) · [V0.5 后端交付](docs/releases/v0.5-backend.md) · [V0.5 前端交付](docs/releases/v0.5-frontend.md)
