# T04a · 项目与实体接口

**T08 补充**　工作台首次读取项目列表时保存响应头 `X-Omniloom-Generation`，浏览器写入时原样带回。成功恢复后以该响应的新值为准。服务重启或其他窗口恢复后，旧页面写入会收到 409。请另存未提交的输入再刷新。详见[恢复说明](T08.md)。

所有路径从同源 `/api` 起算。请求和响应类型见 [src/shared/projects.ts](../src/shared/projects.ts)。读请求可直接调用，所有写请求需要 `Content-Type: application/json` 和 `X-Omniloom-Write: 1`。导航与草稿按项目和实体 UUID 保存。归档记录仍会返回，以 `archivedAt` 区分。

| 方法与路径 | 请求或结果 |
|---|---|
| GET /project-templates | `TemplatePreview[]`，含空白和通用起步 |
| GET /project-templates/:templateId | `TemplatePreview`，只读预览 |
| GET /projects | `Project[]` |
| POST /projects | `CreateProject` → `Project`。可省略 `templateId`，默认空白；模板只复制类型、组件和字段 |
| GET /projects/:projectId | `ProjectOverview`，含项目、定义和实体目录 |
| PATCH /projects/:projectId | `UpdateProject` → `Project`，可部分提交名称和简介；时间单位创建后锁定 |
| POST /projects/:projectId/types 或 /components | `{ name }` → `NamedDefinition` |
| POST /projects/:projectId/fields | `DefineField` → `FieldDefinition`。字段归属使用 `owner: { kind: "type" 或 "component", id }` |
| POST /projects/:projectId/entities | `CreateEntity` → `EntityDetail`；可同时提交组件和静态字段 |
| GET /projects/:projectId/entities/:entityId | `EntityDetail`，含静态事实的 ID、值、来源和创建修订 |
| PATCH /projects/:projectId/entities/:entityId | `UpdateEntity` → `EntityDetail`；可独立提交标签、主类型、绑定变更和静态字段 |
| PATCH /projects/:projectId/entities/:entityId/archive | `{ archived: true }` 归档，`false` 恢复；返回 `EntityDetail` |
| POST /projects/:projectId/entries | `CreateEntry` → `EntryResult`，按类别名称快捷新建条目 |
| PATCH /projects/:projectId/entries/:entityId | `UpdateEntry` → `EntryResult`，可只提交新增属性 |

## 快捷新建与补录

新建提交 `{ typeName, label, attributes?, componentIds?, staticFields? }`。类别在当前项目按去除首尾空白后的名称精确查找，缺少时创建。补录接受普通实体 PATCH 的键以及 `attributes`，按保存后的主类型处理。两个接口都返回 `{ detail, overview }`，包含本次保存后的实体和项目总览。

`attributes` 接收 `{ key, value }` 列表。键去除首尾空白后须唯一，文本值须含非空白内容，原有换行和空白会保留。每项按需在主类型创建静态单值文本字段。已有兼容定义可复用，同名不兼容定义返回 409。补录要求目标字段没有尚未退出修订可见性的事实。已有值的更正通过 `staticFields` 与 `expectedFactIds` 提交。同一字段只能通过一个入口提交。归档条目须先恢复再编辑。

类别、字段、组件绑定、实体和事实一起提交，任一环节失败时全部回滚。

## 普通实体编辑

实体 PATCH 只提交改动。组件使用 `attachComponentIds` 和 `detachComponentIds`；解绑和换类型保留已录入事实。界面按主类型和当前绑定决定可编辑字段。

静态字段更正以字段为单位提交：`{ fieldId, expectedFactIds, values, source? }`。`expectedFactIds` 取该字段上次载入的所有静态事实 ID，初次录入传空数组，创建实体时省略。单值字段最多传一个值，多值字段传更正后的整组值。空数组结束该字段当前静态事实的修订可见性；`{ kind: "unknown" }` 和 `{ kind: "null" }` 分别保存未知和显式空值。更正生成独立修订，世界有效期保持双无界。实体详情的静态事实只包含主分支当前修订中双无界的正史。带时间的事实和其他设定状态由后续流程处理。

创建成功返回 201，其他成功返回 200。错误正文通常包含 `code`、`message`，输入校验可带 `issues`。400 表示输入格式错误，404 表示当前项目下找不到资源，409 表示重复定义或静态事实已变更，422 表示字段值或项目内关联不合法。409 `STATIC_FACTS_CHANGED` 时应保留草稿并重新载入已保存值，由作者决定如何提交。请求失败时，实体、绑定和事实更正一起回滚。

服务器后续模块可从 `request.server.db` 复用服务管理的连接。项目与实体接口通过 Fastify 注入在内存库验证；重开与恢复使用临时磁盘库。
