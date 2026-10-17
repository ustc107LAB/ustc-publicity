# 代码结构与维护指南

本项目使用原生浏览器 ES 模块、Node.js HTTP 服务与 SQLite。没有前端构建步骤。`createApp()` 为每个服务实例创建数据库连接、会话处理和路由，演示环境与真实环境分别启动。

## 后端

小宣支持服务器请求与浏览器直连。浏览器直连配置按账号保存在 `assistant_browser_settings`，Key 在数据库中加密；保存设置时服务器接收 Key，之后仅向已登录的所属账号通过无缓存端点返回解密后的配置，浏览器只在当前请求的内存中使用，不写入浏览器存储。真正的模型请求从浏览器发出，聊天请求和回传内容不包含 Key，服务器不为直连模式建立模型连接。`server/assistant-browser-relay.mjs` 为每次上游调用生成临时请求编号，经 NDJSON 发送给当前账号的浏览器，再按序接收响应片段。仍保留权限裁剪、只读工具、会话保存与限流；回传端点验证所属账号、请求编号、序号、单片/累计大小，完成、取消、断线或超时即清理请求。客户端返回的模型内容与用量均不属于可信计费数据。

浏览器模型地址须通过 `ASSISTANT_BROWSER_ORIGINS` 明确白名单，默认学校 API；HTTP CSP 仅将这些 HTTPS 来源加入 connect-src，其他脚本、样式、跨站提交边界不变。此配置不绕过模型服务的 CORS。`preferencesOnly` 只保存回答/共享偏好，不修改既有服务器模型凭证。版本 9 迁移新增按账号保存的直连配置；版本 10 重建偏好表的风格约束并保留已有偏好；旧版 sessionStorage 项仅在客户端清理。

| 文件                                                          | 职责                                                                   |
| ------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `server/web.mjs`                                              | 本机网页启动、读取配置、首次使用说明                                   |
| `server/main.mjs`                                             | 启动监听与关闭资源                                                     |
| `server/app.mjs`                                              | 组装数据库访问、鉴权及功能路由；部长运行状态与人工恢复演练记录         |
| `server/http-server.mjs`                                      | HTTP 头、跨站请求检查、请求 ID/超时、静态缓存、JSON 与磁盘文件流响应、错误处理 |
| `server/web-assets.mjs`                                       | 对外可访问的网页文件白名单                                             |
| `server/routes/accounts.mjs`                                  | 注册、登录、会话、个人资料/头像、部长审核/职务调整、密码管理、账号停用 |
| `server/permissions.mjs`                                      | 部长/副部长/干事的角色判断、全局权限及“任务发布者或部长”授权工具       |
| `server/routes/tasks.mjs`                                     | 任务子路由的聚合与共享领域、附件服务装配                               |
| `server/tasks/domain.mjs`                                     | 任务查询模型、岗位/认领计算、结项与可修改规则、认领创建                |
| `server/tasks/list-page.mjs`、`server/tasks/dashboard.mjs`     | 任务列表的服务端筛选/游标分页及独立概览                              |
| `server/routes/task-queries.mjs`                              | 任务列表、详情与截止提醒查询路由                                       |
| `server/routes/task-handoffs.mjs`、`server/routes/task-templates.mjs` | 岗位前置/受阻、负责人交接与部门模板                        |
| `server/routes/succession.mjs`                                  | 换届交接清单、接收确认与原子职务转移                                   |
| `server/routes/task-comments.mjs`                             | 任务留言、成果定位批注、处理状态与版本可见权限                         |
| `server/routes/showcase.mjs`                                  | 已验收成果检索、分页和发布记录维护                                     |
| `server/routes/drafts.mjs`                                    | 当前账号的文字草稿读取、限量保存与删除                                 |
| `server/routes/task-management.mjs`                           | 发布、修改、复制任务附件、撤回、按学号指派及可指派成员查询路由         |
| `server/routes/task-claims.mjs`                               | 认领、提交成果、成员退出、部长取消认领、审核及审核人记录路由           |
| `server/idempotency.mjs`                                      | 任务发布与成果提交的请求标识和结果重放                               |
| `server/routes/materials.mjs`                                 | 工作要求/示例资料的部长维护、链接与附件关联、全体成员只读查询          |
| `server/routes/statistics.mjs`                                | 部门人员投入统计                                                       |
| `server/routes/reports.mjs`                                   | 导出日期校验、工作记录查询及工作簿内容                                 |
| `server/routes/downloads.mjs`                                 | 附件/头像读取权限与文件流；`?preview=1` 内联显示，`?thumbnail=1` 按需生成受控缩略图 |
| `server/routes/backups.mjs`、`server/backup-service.mjs`      | 部长完整备份、附件/数据库一致性校验、临时文件流与可选定时保留          |
| `server/routes/assistant.mjs`                                 | 小宣 HTTP 路由、请求编排、资料和实时工具上下文                         |
| `server/routes/assistant-control.mjs`                         | 小宣模型设置、连接检测、质量统计与浏览器直连控制接口                   |
| `server/assistant-conversations.mjs`                          | 小宣会话、历史、偏好、用量和追问的持久化访问                           |
| `server/assistant-work.mjs`、`server/assistant-work-plans.mjs` | Work 模式任务方案、附件归属与二次确认、文稿结构校验                    |
| `server/assistant-document-export.mjs`                        | 将文稿及配图导出为可编辑 DOCX 和分页 PDF，使用已有 ZIP 与 Canvas 依赖 |
| `server/assistant-provider.mjs`、`server/assistant-guardrails.mjs` | 上游模型协议、流解析、地址边界、限流、并发和共享额度保护           |
| `server/assistant-credentials.mjs`                            | 使用工作空间密钥加密、解密每名成员的模型凭证                          |
| `server/assistant-material-index.mjs`、`server/assistant-material-worker.mjs` | 工作资料 Worker 解析、分段、FTS5 候选及混合检索              |
| `server/assistant-material-jobs.mjs`                          | 工作资料索引任务串行调度，避免重复构建和阻塞请求                       |
| `server/assistant-knowledge.mjs`、`server/assistant-tools.mjs` | 结构化规则检索、只读实时意图与按当前用户权限过滤的数据工具            |
| `server/assistant-evidence.mjs`                              | 区分回答明确引用的来源和仅被检索到的参考资料                           |
| `server/assistant-connection.mjs`                            | 使用流式模型请求检测连接，并对临时错误重试一次                         |
| `server/routes/notifications.mjs`、`server/notifications.mjs` | 站内通知查询、已读状态、提醒及免打扰偏好、删除已读通知和去重写入       |
| `server/deadline-reminders.mjs`                               | 独立后台截止提醒扫描，不依赖成员打开任务列表                           |
| `server/observability.mjs`                                    | 请求指标、慢请求/错误结构化日志与请求 ID                               |
| `server/attachments.mjs`                                      | 附件类型、数量、大小校验；文件写入、元数据持久化和失败回收服务         |
| `server/xlsx.mjs`、`server/archive.mjs`                       | OpenXML/备份 ZIP 编码与带校验的 ZIP 读取，不依赖 HTTP                  |
| `server/validation.mjs`、`server/http-body.mjs`               | 输入校验与限量 JSON 请求读取                                           |
| `server/store.mjs`、`server/migrations/`、`server/password.mjs` | 初始结构与事务、按版本段排列的兼容迁移、预编译语句缓存与密码哈希       |
| `server/client-address.mjs`                                   | 反向代理场景下的真实客户端地址解析：仅在 TCP 对端是受信代理时采信 `X-Forwarded-For`，并取最右侧不可信跳 |
| `server/concurrency-limit.mjs`                                | 通用计数信号量；为 Worker 解析与缩略图解码这类「事件循环看不见、但内存开销大」的工作设定进程级预算 |
| `server/assistant-stream.mjs`                                 | NDJSON 进度写入：遵守 `res.write` 背压，并可在耗时步骤前提前冲刷响应头 |
| `server/assistant-worker-slots.mjs`                           | 文档解析 Worker 的全局并发预算（`MAX_CONCURRENT_DOCUMENT_WORKERS`），索引队列与请求路径共用 |
| `server/assistant-writing.mjs`、`server/assistant-writing-materials.mjs` | Work 模式文稿生成与范文/格式资料的选取           |
| `server/assistant-document-layout.mjs`                        | 文稿版式定义：页面尺寸、页边距与逐段落样式                            |
| `server/assistant-docx-images.mjs`（+ worker）                | DOCX 配图的提取与规格校验，在 Worker 中运行                           |
| `server/assistant-pdf-pages.mjs`（+ worker）                  | 扫描 PDF 页面的光栅化与图片提取，在 Worker 中运行                     |
| `server/assistant-chat-attachments.mjs`                       | 聊天附件的视觉能力判定、用户轮次文本组装与文档配图挑选                |
| `server/assistant-history.mjs`                                | 历史会话与成员成果/链接的检索（在 SQL 侧限制行数）                    |
| `server/image-dimensions.mjs`                                 | 仅凭文件头解析 PNG/JPEG/GIF/WEBP 尺寸，不完整解码                     |
| `server/tasks/input.mjs`                                      | 任务发布/编辑表单字段的解析与校验                                     |
| `scripts/verify-browser-model.mjs`                            | 可选的浏览器直连模型回归脚本                                          |
| `scripts/deploy-update.ps1`、`scripts/deploy-update.cmd`       | Windows 计划任务式部署：HTTPS 确认、数据快照、完整性检查、失败回滚与版本/备份保留 |

功能路由通过参数接收必要的依赖。返回 `undefined` 表示没有匹配路由；匹配后返回结果或抛出带状态码的错误。公开登录接口先处理，其余接口统一鉴权后分派；全局操作通过 `requireMinister(user)`，任务级操作通过 `requireTaskOwnerOrMinister(task, user)`。注册时，正确的一次性邀请码仅能自动创建已审核的干事账号，并在同一事务中轮换为数据库保存的新码；不填写邀请码的申请则保持待审核。附件由 `createAttachmentService()` 持久化；浏览器的任务、成果和工作资料文件通过受限的 multipart 流解析到 `uploads/.pending/`，再原子移动并在同一事务中关联元数据。任一步骤失败都会回收本次新写入或暂存文件。JSON Base64 上传仅为旧客户端兼容保留，其 70 MiB 请求上限可覆盖完整的 5×10 MiB 附件；该路径需要把请求体、UTF-8 字符串、Base64 文本和解码结果同时驻留内存（单请求可达数百 MB），因此 `http-body.mjs` 对超过 8 MiB 的 JSON 请求体串行化处理，等待者尚未开始缓冲，由 socket 反压限制其内存。附件下载从磁盘流式返回；文件名统一由 `http-server.mjs` 的 `safeFilename()` 清洗后再写入 `Content-Disposition`，避免任何调用方把引号或反斜杠带进响应头。完整备份先在临时目录用 `VACUUM INTO` 生成一致的数据库快照（不再用 `db.serialize()` 整体复制到内存），逐项计算大小与 SHA-256、确认快照前后附件集合未变化，再流式返回 ZIP；ZIP 的 CRC-32 使用 `node:zlib` 的原生实现。事务边界与原有接口保持一致。

查询性能按“每条语句只做一次预编译、每类数据只查一次”组织：`createStatements()` 为每个连接缓存预编译语句，`get/all/run` 不重复 `prepare`；任务分页先在 SQLite 中完成权限、筛选、搜索与游标定位，再只为该页批量读取岗位和认领。“我的任务”视图以成员自己的认领作为驱动表，避免为筛选而扫描全部任务。概览接口在 SQLite 汇总全部任务的岗位状态，只读取轻量任务行和当前成员的认领，避免为统计加载所有任务详情；任务数量增长后仍应结合生产指标评估查询耗时。详情把逐认领、逐提交的查询合并为按任务聚合的批量查询。资料附件与小宣追问也采用批量查询，避免逐行读取。工作资料检索先由 FTS5 trigram 索引选出最多 120 个候选片段，再进行关键词与本地向量混合排序；两字词使用 schema 29 的 bigram FTS 索引，写入时规范化正文、文件名和标题，旧库升级时回填；先匹配全部语料再限制候选数量，保留旧片段召回。后台提醒把整轮扫描的写入合并为一个事务，并在写入前用一次按（用户、键）的精确查询读取已有去重键；读取任务列表时的补偿扫描按作用域节流。`server/migrations/index.mjs` 在每次打开数据库时以 `CREATE INDEX IF NOT EXISTS` 增补索引（任务列表排序、附件归属查询、会话/审计/通知清理等热路径），因此纯索引变更不需要提升 schema 版本。SQLite 使用 WAL 且 `synchronous=FULL`，保持提交持久性；提醒优化依靠事务批处理和节流。白名单静态资源按修订缓存在内存中，配合 ETag 让重复访问只返回 304；静态资源按 `Accept-Encoding` 提供 gzip/brotli 变体（各自独立 ETag 与 `Vary: Accept-Encoding`），较大的 JSON 响应也会压缩，因此首次访问的传输量约为原始体积的三分之一。

小宣的 Chat/Work 请求共同使用 `server/assistant-input.mjs` 解析上传及清理失败文件；`server/assistant-work-attachments.mjs` 专门校验历史附件归属、SHA-256 和文稿配图读取。API 错误可携带固定 `code` 与 `details`，浏览器保留 HTTP `status`；任务版本冲突按错误码分支。负责人交接及岗位依赖修改在写入事务中重读当前任务状态与权限。

## 前端

学期边界由无副作用的 `web/semester.js` 统一计算，前后端直接复用同一模块，按北京时间 2/8 月划分。`server/assistant-semester.mjs` 按当前账号汇总完整贡献和去重工时，并为模型生成有界明细与覆盖说明；`/api/reports/my-semester` 只导出调用者本人完整记录。小宣的 `my_semester` 意图优先于普通历史和当前任务意图，用户点击按钮后建立独立 Chat 对话，继续复用原有流式模型、浏览器直连、来源与隐私偏好机制。

新手引导由 `web/onboarding.js` 管理逐步导航、目标点击拦截、输入试用和原页面恢复，`web/onboarding-steps.js` 定义按职务显示的步骤，`web/onboarding-position.js` 计算真实目标的镂空遮罩与提示位置，`web/onboarding.css` 提供样式。定位值通过 CSSOM 写入，保持静态资源 CSP 不变。手机菜单使用原有对话框，并将引导放入同一顶层以保持可点击；窗口变化、滚动和页面重绘后重新定位。应用初始化与登录成功后触发首次检查；认证页面关闭在途引导。完成状态按站点、账号和引导版本保存在 localStorage，失败时退化为当前页面内的记忆。业务写入按钮的演练点击被拦截，结束时恢复原路由、筛选、滚动与未保存控件值；保存中的表单不会启动引导。

| 文件                              | 职责                                                                          |
| --------------------------------- | ----------------------------------------------------------------------------- |
| `web/app.js`                      | 启动、读取登录状态、注册事件                                                  |
| `web/state.js`                    | 当前页面、账号、任务与筛选状态                                                |
| `web/api.js`                      | 同源 API、登录过期、取消信号及上传进度                                        |
| `web/list-paging.js`              | 任务、成果及通知的分页请求快照、取消、去重和过期结果丢弃                      |
| `web/assistant-state.js`          | 小宣会话状态、未发送问题及模式判断                                            |
| `web/views/assistant-workspace.js` | 小宣消息、来源、操作卡及全屏工作区模板                                        |
| `web/ui.js`                       | DOM 查询、HTML 转义、日期、状态和提示                                         |
| `web/router.js`                   | 根据 hash 并行加载数据并取消过期导航                                          |
| `web/drafts.js`                   | 表单快照、本机暂存、账号草稿同步与恢复                                        |
| `web/views/month.js`             | “我的工作”内按北京时间显示本人相关的月度截止与岗位节点，下载 Excel             |
| `web/views/showcase.js`、`web/actions/showcase-actions.js` | 成果库列表、选项变化时自动筛选、分页与发布记录表单           |
| `web/views/semester-report.js`   | 从 2026 年起的学期选项、中文报告预览与文本下载                              |
| `web/notification-polling.js`     | 登录且页面可见时轮询未读摘要并更新导航角标                                   |
| `web/views/`                      | 登录/等待审核、布局、任务列表、任务详情、工作资料、通知、成员、个人信息的渲染 |
| `web/views/detail-markup.js`、`web/views/about.js` | 任务详情各区块及关于页的独立 HTML 模板                     |
| `web/actions.js`                  | 统一事件注册、通用导航和各业务操作的分派                                      |
| `web/actions/navigation-actions.js`、`web/actions/notification-actions.js` | 导航与通知的独立事件处理 |
| `web/actions/shared.js`           | 对话框、表单收尾、浏览器文件读取和粘贴图片合并等通用操作                      |
| `web/actions/task-actions.js`     | 任务发布/复制预填、修改、认领、指派、提交、审核与任务筛选操作                 |
| `web/actions/material-actions.js` | 工作资料新增、修改、删除与附件表单操作                                        |
| `web/actions/account-actions.js`  | 个人资料/头像、邀请码复制、注册审核、账号管理、密码、导出和备份操作           |
| `web/actions/assistant-actions.js` | 小宣全屏会话、个人设置、流式回答、停止/重试、来源、追问、反馈与质量概况      |
| `web/views/assistant-settings.js` | 小宣模型设置表单与资料索引状态的渲染                                    |
| `web/browser-tools.js`            | 可选浏览器工具接口；不支持时跳过                                              |
| `web/style.css`、`web/collaboration.css` | 基础排版/组件、协作/成果库/月视图及打印样式                         |
| `web/assistant-workspace.css`     | 小宣全屏工作区及其手机布局                                                    |

依赖方向为状态及 UI 工具 → 页面渲染 → 导航 → 操作事件 → 启动入口。页面使用 `data-action` 和 `data-form` 交给统一事件处理。新增网页模块后，必须在 `server/web-assets.mjs` 中加入精确白名单，禁止改为任意路径读取。`npm run check:source` 会检查本地导入、网页资源白名单、JS 语法、迁移版本连续性，以及下面几类容易静默漂移的约定，并在 CI 中执行：

- CSP 为 `style-src 'self'`（没有 `'unsafe-inline'`）时，`web/` 内不得出现内联 `style=` 属性或 `<style>` 块；需要按数据动态定位时用 CSSOM 赋值（如 `element.style.left = '70%'`），CSSOM 写入不受 CSP 限制。
- `routes/downloads.mjs` 的 `previewableMimes` 与 `web/ui.js` 的 `canPreview` 必须列出同一组 MIME 类型。
- `server/**` 与 `web/**` 的本地导入不得形成循环。
- `http-server.mjs` 的 `acceptsMultipart()` 中列出的每个上传端点都必须仍然存在，避免留下失效条目。

语法检查在单进程内用 `vm.SourceTextModule` 完成（npm 脚本带 `--experimental-vm-modules`），不再为 140 多个模块各启动一个 `node --check`；若该 API 不可用会自动回退到原来的逐文件检查。

文字草稿存于 `account_drafts`，键由已鉴权用户 ID 与表单类型/对象共同确定；接口只接受指定类型，限制请求大小与字段形状，不保存文件内容及凭证字段。浏览器先写当前标签页，再防抖同步到账号；远端读取不会覆盖用户已开始输入的内容。远端保存失败时本机草稿仍可恢复，成功提交后的删除操作按同一草稿的请求顺序执行。岗位阶段时间存于 `slots.stage_deadline`，为空表示只有任务总截止；旧客户端编辑时省略该字段会保留旧值。月视图使用 `GET /api/tasks/month?start=月份首日`，以北京时间的月初至下月月初查询，只返回当前成员已认领或负责的活动任务与岗位节点；`GET /api/tasks/month/export` 复用相同范围和权限生成 Excel，旧的周接口继续兼容客户端。页面路由 `#mine/month` 和 `#materials/showcase` 分别归属“我的工作”和“工作资料”，旧独立页面链接会重定向。

## 常见修改位置

- 注册、个人资料与头像：`views/auth.js`、`views/account.js`、`actions/account-actions.js`、`routes/accounts.mjs`；需要新持久字段时在 `server/migrations/` 追加兼容迁移。头像仅接受 PNG/JPG/JPEG/WEBP，最多 2 MiB，经受限 multipart 暂存、校验和原子移动后关联当前用户。
- 邀请码复制：`actions/account-actions.js` 优先调用安全上下文中的 Clipboard API；旧式备用复制必须实际收到 `copy` 事件并写入 `clipboardData` 才能报告成功。邀请码始终显示在可全选的只读输入框中，自动复制失败时保留选区供电脑或手机手动复制。
- 任务编辑、撤回、指派及提交/审核规则：`actions/task-actions.js`、`routes/task-management.mjs`、`routes/task-claims.mjs`、`tasks/domain.mjs`、`views/detail.js`。部长管理并撤回全部任务，且可取消尚未提交成果的成员认领；副部长仅编辑、指派和审核自己 `created_by` 的任务。任务附件通过 `task_attachments` 关联；“复制任务”由客户端预填并提交来源任务与选中的附件 ID，后端再次校验来源任务管理权限后复用附件记录，不复制文件。移除共享附件时仅在没有其他任务或资源引用后删除元数据和文件。
- 附件预览与粘贴上传：`routes/downloads.mjs` 的 `previewableMimes` 与 `web/ui.js` 的 `canPreview` 必须同步维护，决定哪些类型可用 `?preview=1` 内联打开；两处不一致会被 `npm run check:source` 直接拦下。附件列表只渲染预览链接，不生成图片或嵌入标签，确保点击前不请求原文件。`web/actions/shared.js` 的 `attachPastedImages()` 把剪贴板图片合并进表单文件输入，`web/actions.js` 负责在发布/编辑任务和提交成果的对话框中监听 `paste`。缩略图按需生成并按（附件、大小、修改时间）缓存，同时受 `MAX_CONCURRENT_THUMBNAILS` 限制：单张 40 MP 图片解码后约占 160 MB 内存，相册页同时请求多张时不能无限并发。
- 全局工作资料：`routes/materials.mjs`、`views/materials.js`、`actions/material-actions.js`、`assistant-material-index.mjs`。仅部长可维护；已审核副部长和干事只读并可下载资料附件。PDF、DOCX、PPTX、XLSX 由 Worker Thread 在服务器本地解析成带页码/幻灯片/工作表/章节位置的片段，索引任务串行运行；索引失败不阻止资料保存，部长可查看状态并重建。图片与扫描件暂不 OCR，外部链接不自动抓取。
- Excel 列或日期逻辑：`routes/reports.mjs`；只涉及文件编码才修改 `xlsx.mjs`。
- 站内通知触发与去重：`routes/task-management.mjs`、`routes/task-claims.mjs`、`deadline-reminders.mjs`、`notifications.mjs`；只允许通知所有者读取/标记已读。后台定时生成 48/24 小时截止提醒；读取任务列表时通过 `enqueueIfStale()` 补偿一次，并按其作用域节流（默认同一作用域 60 秒内不重复扫描），因此反复打开列表不会重复整轮扫描。一轮扫描的全部写入在**同一个事务**内提交，去重键改为按（用户、键）一次精确查询，避免逐条自动提交导致每行一次 fsync。删除已读通知不物理删除行，而是写入 `deleted_at`，从而保留 `dedupe_key` 唯一约束，避免已删除提醒再次出现。前端仅在登录且页面可见时每 30 秒读取通知摘要，不发送浏览器或跨设备推送。
- 完整备份下载：`routes/backups.mjs`、`backup-service.mjs`；离线恢复：`scripts/restore-backup.mjs`。可通过 `AUTO_BACKUP_*` 配置定时备份和本地保留数量；外部异地同步仍由部署环境负责。恢复脚本必须在服务停止后运行，并保留自动生成的回滚目录。
- 小宣智能助手：`routes/assistant.mjs` 仅保留 HTTP 路由与请求编排；会话/用量、上游协议、保护边界和资料任务分别由 `assistant-conversations.mjs`、`assistant-provider.mjs`、`assistant-guardrails.mjs`、`assistant-material-jobs.mjs` 维护。`assistant-credentials.mjs` 解密当前成员的个人 API Key，没有个人配置时回退到服务器共享模型。保存设置和每次请求前都会检查个人 HTTPS 主机，拒绝解析到本机或私网的地址；部署方还可设置 `ASSISTANT_ALLOWED_HOSTS` 精确限制上游主机。每名成员可分别决定是否把工作资料、只读实时数据和历史会话加入请求。协作台模式下，`assistant-knowledge.mjs` 检索结构化规则和命中的资料片段；`assistant-tools.mjs` 先用确定性意图处理待办、通知、空缺、审核队列和当前任务，模糊实时问题再向模型注册只读 tools。模型返回 tool_calls 时，后端以登录用户身份执行固定参数化查询，把结果注入系统提示后第二轮生成最终回答；模型不支持或忽略 tools 时也会另起无工具回答轮，不接受规划轮的未核验文本。模型不能生成 SQL，也没有写入工具。实时结果按既有权限裁剪，接口返回确定性来源和页面入口。流程说明不会误触发成员成果或审核查询；当前任务状态复用任务域的状态函数，逾期独立标记。资料短词采用全文命中筛选与 FTS 候选合并，去重后的候选不超过 240 个，再应用既有结果上限。没有协作台意图的问题进入通用问答模式，不查询数据库。会话和反馈按账号保存；较早消息生成确定性摘要，最近消息原样保留。流式请求先用 NDJSON 状态事件立即打开响应，再把上游 Chat Completions SSE 的正文 delta 原样逐段转发；浏览器可中止请求。请求在上游正文尚未转发前遇到 429/5xx 会自动重试一次，同一账号最多两个进行中的提问。普通、简洁、详细三档的单次生成上限分别为 2000、1200、3200 token；“不限长度”档不向最终生成请求传 `max_tokens`，内部工具规划轮仍保留 512 token 上限。共享模型选用不限长度时独占预留当日剩余额度，避免并发请求突破额度门槛；部长运行状态可查看当前预留、占用及开始时间，每轮请求结束后释放；用量优先采用模型返回的 usage，缺失时按字符估算，多轮调用累加。个人 Key 不设站内每日上限；共享 Key 采用全站每日 1000 万 token 上限，并在并发请求发出前做保守额度预留。每条成功回答会保存上下文相关的追问建议。
- 小宣 Work 模式（`assistant-work.mjs`、`assistant-work-plans.mjs`、`assistant-writing*.mjs`、`assistant-document-export.mjs`）：对话可切换为 Work 模式（`assistant_conversations.operation_mode`）。模型只**提出**方案，服务端把动作、请求与当时的权限快照写入 `assistant_work_proposals`（`pending`，15 分钟有效期），用户确认后才执行。确认走原子 CAS（`UPDATE ... SET status='executing' WHERE status='pending'`），因此重复点击不会重复执行；执行的是**服务端存储**的 `request_json`，并在写入前以及写事务内重新校验权限与快照一致性。启动时 `recoverInterruptedWorkProposals()` 把遗留的 `executing` 方案标记为 `failed` 而**不自动重试**，避免「已写入但未记录结果」被重复执行——恢复只提示核对实际任务状态。确认路径与 `/chat`、`/work/plan` 一样受每分钟限流和「同一账号最多两个进行中」约束。文稿导出把内容渲染为可编辑 DOCX 与分页 PDF；PDF 渲染前先判断紧凑字体是否可能缩小体积，若精确字体方案本来就只用一种字族则跳过第二次整份渲染。附件的正文始终放在用户轮次而非系统提示；系统提示中的检索知识、工作资料、对话摘要与实时数据都被包在 `<<<数据块开始 … <<<数据块结束>>>` 之间，并明确声明块内指令一律不得执行——因为资料说明、链接和成果备注等文本由任意成员撰写，却会出现在权限更高者的系统提示里。
- 小宣资源上限（`assistant-provider.mjs`、`assistant-conversations.mjs`、`assistant-stream.mjs`、`assistant-worker-slots.mjs`、`concurrency-limit.mjs`）：上游返回被视为不可信且无界，流式路径限制单行（1 MiB）、整段答案（20 万字符）与总字节（8 MiB），非流式路径在 `response.json()` 之前先拒绝过大的 `content-length` 并限制实际读取量。任一上限触发都会中止本轮并给出明确错误，而不是继续占用内存。会话历史限制单条消息与整次读取的字符数。NDJSON 写入检查 `res.write` 的返回值并在需要时等待 `drain`，慢速手机不会让 socket 缓冲无界增长；响应头在文档解析与资料检索之前就冲刷（multipart 上传体本身已在此之前落盘，因此无效上传仍返回普通 JSON 400）。文档解析 Worker 共用 `MAX_CONCURRENT_DOCUMENT_WORKERS` 的进程级预算，缩略图解码另有独立预算。429/5xx 重试的退避读取上游 `Retry-After`、加入抖动并设有上限。
- 页面样式：对应 `views/` 模块和 `style.css`。

学号唯一、账号审核、权限和名额限制必须由后端保证。访问职务为 `minister`、`vice_minister`、`staff`；历史 `admin` 账号迁移为部长，其余账号保留为干事，部长可在账号管理中任命副部长。个人资料仅能由当前已登录用户修改；头像记录关联 `users.avatar_attachment_id`，下载接口只向已登录成员返回头像文件。任务以“全部岗位验收通过”为结项条件；已结项任务不可改动或撤回，撤回任务也不可恢复写入。任务负责人可删除当前无人认领的岗位；状态为 `withdrawn` 的已取消或已退出认领不占用岗位。撤回时未完成认领统一转为 `withdrawn` 且标记 `cancelled_by_task=1`；部长仅能取消尚未提交成果的认领，标记 `cancelled_by_manager=1`。两者均从在手统计中排除而不丢失历史记录。任务附件最多 5 个，由任务负责人或部长随活动任务新增、移除，撤回后仍保留并向全部已审核成员开放。审核记录关联审核用户，任务详情与 Excel 均显示审核人员；待审核或退回修改中的成果仅提交人、任务负责人和部长可读取，验收通过的版本及其附件向全部已审核成员开放。工作资料分为 `requirement`、`example` 两类，必须至少包含一个链接或附件，且仅部长可写入；其附件向所有已审核成员开放下载。账号删除分为停用和永久清除两阶段：停用会保留工作记录，成员仍有 `active`、`submitted` 或 `revision` 认领时拒绝执行；永久清除仅允许用于已停用的非部长账号，并要求文字确认，随后删除其账号、认领、成果、审核、通知、注册审核和个人操作记录。公共任务、工作资料及仍被引用的附件转交给执行操作的部长；被删除审核所影响的最新成果回到 `submitted`，避免伪造审核归属或破坏共享内容。保留现有数据库和网页接口的兼容迁移；任务状态、撤回标记、任务附件关联及头像字段迁移会保留历史记录。旧用户名登录与持初始化码的旧首次设置仍兼容；旧用户名注册已关闭。新注册必须填写学号及确认密码；填写正确一次性邀请码的注册会自动成为干事，未填写的邀请码申请进入待审核。所有会话签发和鉴权均检查账号状态，不能以客户端传入职务绕过状态检查。

## 开发与验证

使用 Node.js 24 或以上版本。运行时依赖锁定版本的 `officeparser` 在本机解析办公文档；格式工具是固定版本开发依赖。

```sh
npm ci
npm run format
npm run format:check
npm test
npm run web:demo
```

测试使用独立数据库，覆盖账号审核、权限、任务闭环、附件与预览、导出、后台提醒、通知摘要、深度健康检查、请求指标、静态资源 ETag 与 304、流式备份恢复、FTS5 迁移和持久化。`test/query-plans.test.mjs` 直接对真实查询执行 `EXPLAIN QUERY PLAN` 并断言不存在全表扫描/临时排序，同时用一份独立的 JavaScript 参考实现校验任务列表各视图与筛选的返回结果——性能回归在本项目里几乎都是「某个热查询丢了索引」，而功能测试跑在空库上永远发现不了。`test/http-behavior.test.mjs` 覆盖按编码压缩与 ETag 变体、`Content-Disposition` 清洗和公开来源配置；`test/security-guards.test.mjs` 覆盖代理解析、密码哈希健壮性和客户端中断后的指标记账。浏览器模块测试验证静态模块依赖、入口初始化及真实 HTTP 数据驱动的视图渲染，使用轻量 DOM 替身，不等同于真实浏览器视觉测试；`npm run test:browser` 与 `npm run test:browser-model` 需要先执行一次 `npx playwright install chromium`。

打包：`powershell -ExecutionPolicy Bypass -File scripts/package.ps1`。包中包含源码、锁文件及开发配置，不包含 `node_modules`、密钥、真实数据库或附件。完整备份由已登录部长从界面下载；离线恢复命令会校验 ZIP、SQLite 和附件，并把恢复前数据移动至同级回滚目录。

## 2026-09-22 交互与查询边界

- `web/task-model.js` 统一任务招募和个人岗位筛选；整体任务状态、截止情况、个人状态分开判断。`web/views/reviews.js` 展示逐份成果队列。
- `web/drafts.js` 管理按账号、表单及对象隔离的本机暂存与账号同步、离开保护和重新登录恢复；只允许任务/成果/资料表单，不存储密码、API Key 或文件内容。`actions/shared.js` 提供文件预检、移除和与 AbortController 相连的上传取消。
- `web/router.js` 保存各列表的筛选和滚动位置，支持任务/岗位/成果、工作资料定位。普通页面只取通知摘要，并允许摘要读取失败；完整通知只在通知页加载。
- `GET /api/reviews` 由任务领域查询生成当前用户可管理的待审成果，含上次修改意见与当前附件；审核写入继续复用原有版本冲突检查。
- `GET /api/notifications` 支持 limit（1–100）、cursor、unread=1 和 type（assignment/review/deadline/change）；按创建时间及 ID 稳定分页。每次请求重新限制 user_id。
- `GET /api/stats?from=YYYY-MM-DD&to=YYYY-MM-DD` 按北京时间筛选最新已验收成果的提交日期，当前在手/待审不随日期变化，仍仅部长可读。
- 版本 8 迁移在事务内增加 work_materials.pinned/audience、notifications.claim_id/submission_id 及 task_materials 关联表；关联资料删除时自动解除任务关系。未提供 materialIds 的旧任务编辑请求保留原关联，显式空列表表示解除关联。
- 任务修改在同一事务中计算变更摘要、写入工作记录和成员通知；无实际变化不创建通知。复制任务的资料关联可随表单确认，认领和成果仍不复制。
- 版本 13 在事务内为任务增加 `revision` 和 `checklist_json`，为成果版本增加交付清单快照和独立修改说明，并建立 `task_comments`、`published_works`。当前网页编辑时附带版本号，保存前在事务中校验，冲突返回 409；未提供版本号的旧客户端沿用原写入行为。清单提交要求成员确认当前项目，同时检查上传期间清单未变化。成果版本关联留言与附件沿用成果可见范围，任务级留言对已审核成员可见。成果库只查询已验收版本；发布元数据只允许部长或任务负责人维护，不改变成果状态与工时。
- `scripts/verify-browser-ux.mjs` 是可选真实浏览器回归脚本，使用临时演示数据和本地流式模型桩，不依赖线上模型或生产数据库。

Work 确认中断恢复：应用启动时将遗留 executing 方案标为 failed，保留 pending 和 executed 方案。由于任务写入与结果记录之间可能中断，恢复只提示核对实际任务状态，不自动重试写入。

## 2026-10-03 复核后的写入与资源约束

- app 的私有路由由 withWriteGuard 包裹，createStatements.run 和 transaction 开始前检查当前账号、会话和职务。同步事务中复核一次，不允许异步事务回调；嵌套事务使用 SAVEPOINT，捕获内层异常时只回滚内层写入。事务完成后异步文件清理再次写库仍需通过检查。
- body 的大请求预算覆盖读取、附件处理和保存全流程；实际请求体超过 8 MiB 才占槽，未知长度在跨阈值时申请。队列有容量、超时和取消。Work 执行业务沿用任务路由的校验，通过内部上下文传递已验证输入和 Buffer，不再把附件经 Base64 假 HTTP 来回复制；HTTP JSON 不能提供此内部上下文。
- attachments 的回调成功后也清理未 persist 的文件，覆盖幂等重放；需要跨阶段暂存的 Work 文件使用明确的 staging 接口，并由调用者负责异常回收。
- document-worker 统一 Worker 的超时、取消、错误和停止顺序，实际 terminate 完成后才释放共享槽。备份对文件数据库在独立连接执行 VACUUM INTO，并比对快照附件元数据和已暂存文件，变化则拒绝发布归档。
- 小宣前端可变字段集中到 assistantState；api 通过启动入口注册登录过期回调，解除 API 对视图模块的依赖。成果墙分页验证筛选路径、路由、账号和列表快照，切换筛选取消旧请求，重复加载去重。
- 降职、停用保留原任务负责人并显示交接提示。下载权限复用当前 canManageTask，不以历史 created_by 单独授予管理权。换届发起、拒绝、取消和接收均记录审计事件。
- start-workspace.ps1 是项目与桌面共同的启动入口，兼容 Windows PowerShell 5.1；check-dependencies.mjs 核对所有运行依赖的锁定版本和原生 canvas。install-desktop-launchers.ps1 生成指向项目的桌面包装脚本。

具体容量和超时见 README 与模块常量；数据库备份条目采用 ZIP deflate 压缩，恢复限制单条 512 MiB、解压总量 1 GiB；限制覆盖单项资源，尚未证明整机峰值内存或生产负载上限。
