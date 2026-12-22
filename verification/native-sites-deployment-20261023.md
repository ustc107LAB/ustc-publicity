# 2026-10-23 线上部署、数据导入与运行时验收

状态：**已发布并导入完整备份**。站点访问范围为“组织内全部成员”；原生工作区包含备份中的账号、任务、附件和历史记录。旧 v8 表仍保留在平台数据库中，未迁移、未删除。

## 发布身份

| 项目 | 值 |
| --- | --- |
| 站点 | https://ustcxuan-mt4n4e2k1na.qoder.zone（2026-10-23 由 `ustc-publicity-…` 改名，旧地址 404） |
| projectId | `01a120b2-b1bb-7c04-be78-60afc3b59c27` |
| siteId | `01a120b2-b1bd-7730-af4b-070ef90be1f5` |
| 当前 actionId | `177b9c79-d973-47fd-8cd3-7a0d734b5946` |
| publishOperationId | `01a1678c-da30-7575-92fb-41394296d1b8` |
| published | `true`（`readiness: publication_completed`） |
| 访问模式 | `organization`（组织内全部成员） |
| 后端 | database / functions / storage 均 ready |
| Function | `app`，runtime=edge，database_access=read_write，已发布且 active |
| Secret | `SETUP_CODE`、`INVITE_CODE`、`ASSISTANT_CREDENTIAL_KEY`、`PUBLIC_ORIGINS`、`NATIVE_INITIALIZE_EMPTY` 均 synced |

本地发布包：`release/ustc-publicity-sites-native-candidate.zip`，979,373 字节，SHA-256 `75150fe6dcf6be0de920abbd6014efa55dcce8fbb29ceb0c80167bfb1a4c6947`，构建时间 `2026-10-23T06:55:40.370Z`。包内 `functions/index.ts` 213 字节，`functions/native-app.mjs` 2,035,430 字节。

部署时必须使用包内的 `release/native-candidate/functions` 作为 `functionDirectory`；指向根 `functions/` 会把全部源码交给平台并返回 `sites_function_deploy_failed` / `Request size limit exceeded`。

## 运行资源

Storage `native-assets/` 中现在有 Function 引用的四个 gzip 资源：

| 资源 | 字节 |
| --- | ---: |
| 字体 | 6,277,268 |
| PDFium | 2,470,216 |
| Photon | 675,369 |
| SQLite WASM | 403,404 |

SQLite WASM 于本次导入前上传。Function 启动时从 Storage 下载并校验大小与 SHA-256，然后编译和初始化；不再嵌入 Function 包。旧的三个 `.br` 资源仍未被引用。

## 导入结果

来源：`C:\Users\hlqa0\Downloads\ustc-publicity-backup-2026-10-23T06-38-12-901Z.zip`（40,539,086 字节，v28 完整备份）。离线准备材料：`.audit/private-native-import/2026-10-23T06-43-52-139Z-7e596b9a/`。

| 表 | 行数 |
| --- | ---: |
| users | 9 |
| tasks | 12 |
| slots | 24 |
| claims | 41 |
| submissions | 40 |
| attachments | 45 |
| events | 183 |
| assistant_conversations | 10 |
| assistant_messages | 24 |

- 附件总字节 39,513,802；最终工作区文件清单 45 个文件、48 个分片、47 个唯一对象。
- 数据库快照 `b479bc2f-33e8-4e4a-bb61-20a2181f3e78`，未压缩 SHA-256 `2c7154c66a723cda47487d6f9c9465d1303a88ae1dc41107420fea83bde9adc3`，压缩后 283,185 字节。
- 工作区 `main` revision 7，`snapshot_codec=object-gzip-v1`，`snapshot_chunks=1`，无活跃租约。读到该格式时 Function 从 Storage 的 `native-import/<snapshot_id>.gz` 加载压缩数据库；下一次正常写入会转回普通 `gzip-v1` 分片。
- Storage 中共 47 个附件对象和 1 个快照对象；`publicity_native_objects` 登记 47 个附件对象，快照对象不登记，避免被临时对象回收器按未引用删除。
- 两个附件上传曾反复返回 `sites_storage_request_unknown` 且未落库：其中一个文件与已上传文件内容完全相同，文件清单改为复用已有对象；另一个改用新的对象键上传成功。其余 46 个附件与原清单一致。

## 验证

- 备份离线校验：数据库摘要、完整性、外键、45 个附件逐项大小与 SHA-256 全部通过；v28 成功迁移到 v29。
- 导入后使用生产处理器和**线上 Storage 中的实际快照对象**加载数据库，`/api/config` 返回 200：`{"demo":false,"webEnabled":true,"setupRequired":false}`。这验证了 `object-gzip-v1` 读取、工作区指针和新数据可在线上代码路径中打开。
- 2026-10-23 空库部署阶段曾取得线上 200 日志（requestId `9df925b5-5c91-42a6-97dc-6dce3cd297a3`）。导入完成后的实际登录 HTTP 请求尚未取得日志；用户首次登录时应确认任务、成果、附件下载和完整备份下载。
- `npm test` 295/295 通过；`npm run format:check`、`npm run check:source` 通过。
- 原生浏览器流程通过：49 项交互检查 + 14 项浏览器模型流程，使用本机 Edge/Chromium 和模拟模型。
- Deno 2.9.6 在 read/write/net/env/ffi 全拒绝权限下通过生产入口检查；SQLite 资源来自测试夹具，SQLite WASM 读取路径已在导入后的生产处理器验证中再次覆盖。

## 凭证与遗留

- **模型 Key 不匹配**：备份中 5 条 `assistant_provider_settings` / `assistant_browser_settings` 密文无法用当前站点 `ASSISTANT_CREDENTIAL_KEY` 解密。相关成员需要在“模型设置”中重新保存个人或浏览器 Key；其他账号、任务、附件和历史数据不受影响。
- 平台只提供 private / selected / organization，没有匿名公开选项。当前选择 organization；如需互联网公开，需要平台支持。
- 旧 v8 表未删除；原生界面不读取。若以后要迁移旧平台 v8 数据，仍需单独完整导出、转换和对账。
- 尚未线上验收：PDF/Office/图片导出、5×10 MiB 附件、并发写入与租约恢复、真实模型调用、完整数据回滚演练。
- 功能差异仍记录在 `FEATURE_PARITY.json`：提醒在访问时补做、备份为手动完整 ZIP、PDF 字体仅内嵌文泉驿正黑。

## 2026-10-23 地址改名与自定义域名跳转

- 站点地址由 `ustc-publicity-mt4n4e2k1na.qoder.zone` 改为 **`ustcxuan-mt4n4e2k1na.qoder.zone`**；旧地址返回 404。新地址未登录请求返回 401（平台网关预期响应）。平台只允许改 `*.qoder.zone` 前缀并固定追加 `-mt4n4e2k1na` 后缀，不能得到 `ustcxuan.qoder.zone`。
- `PUBLIC_ORIGINS` 已同时包含新旧两个来源并同步，避免改名后登录 POST 被来源校验拒绝。
- 自定义域名 `ustcxuan.cyou` 用 Cloudflare 免费版做 301：
  - 阿里云“显性URL”被拒：`URLForwardError.NotVerifyDomain 域名未备案，无法添加转发`；阿里云转发还要求源域名已备案且只支持 HTTP。
  - Cloudflare zone `ad9efc2dad04dbff1d02322d26f1b79e`，账号 `5095cb863f01cdc487eb89631de87da5`，免费版。
  - DNS：`A @ → 192.0.2.1`，已代理（橙色云）。
  - Redirect Rule “ustcxuan.cyou to qoder site”：`(http.host eq "ustcxuan.cyou")` → `concat("https://ustcxuan-mt4n4e2k1na.qoder.zone", http.request.uri.path)`，301，保留查询串。
  - Cloudflare 分配 NS：`aria.ns.cloudflare.com`、`jaxson.ns.cloudflare.com`；已在阿里云域名控制台提交修改（短信验证通过）。
  - 07:53Z 注册局委派已切换为 Cloudflare；08:04Z 实测 `http://ustcxuan.cyou/test-path?x=1` 与 `https://ustcxuan.cyou/test-path?x=1` 均返回 301 到 `https://ustcxuan-mt4n4e2k1na.qoder.zone/test-path?x=1`，路径和查询串保留。
- 注意：跳转目标站点是 organization 访问范围，访问者仍需 Qoder 组织成员登录。

## 2026-10-23 线上 503 修复：改用平台注入 Storage

- 症状：改名后打开新地址显示“暂时无法连接协作台 / 平台运行资源读取失败”，`/api/config` 返回 503。Function 日志 `Native Site request failed: 平台运行资源读取失败`。
- 原因：Function 一直通过 Supabase 客户端的 `storage.from('attachments')` 直连 Storage；平台返回 `Bucket not found`（浏览器直接访问 `/storage/v1/object/attachments/...` 也复现）。平台文档要求 Function 使用注入的 `./_qoder/storage.mjs`，不能假定内部 Supabase URL 提供兼容的 Storage API。
- 修复：`functions/index.ts` 导入 `createStorageClient` 并传入；`blobs.mjs`、`platform-store.mjs` 优先使用平台 Storage 的 `download/upload/remove`，本地测试没有平台模块时回退到原 Supabase 客户端；`runtime.mjs` 把 `blobs.downloadObject` 传给快照读取。
- 部署：actionId `c9e3b7a4-2d61-4f58-9a0c-7b5e1d8f3c26`，publishOperationId `01a167c9-2231-705e-8b56-f38aca8e8680`，`published: true`。
- 验证：`/api/config` 200 且 `setupRequired=false`（该字段读取 users 表，证明 SQLite WASM 资源和 `object-gzip-v1` 快照都能通过平台 Storage 读取）；`/api/me` 401（未登录，预期）；页面显示登录页；08:04Z 后无新的 Function 错误日志。
- 尚未验证：附件上传（`platformStorage.upload`）、PDF/Office/图片资源、导出、大附件和并发写入仍需登录后线上验收。

## 2026-10-23 限流与附件流修复

- 症状：登录后页面显示“平台数据操作失败：初始化工作区”；Function 日志为 `API rate limit exceeded`。头像和附件请求返回 503 `数据保存未完成`，日志同时出现 `stream_error: No active platform workspace`。
- 原因一（限流）：每个 HTTP 请求都执行工作区初始化 upsert、租约写入、数据库读取和释放；`functions/native/observability.mjs` 还把请求计数写进业务 SQLite，导致每次请求都改库并触发整库快照提交；`collectNativeGarbage` 也在每个请求查询临时对象。页面一次并发几十个请求，很快超过平台数据库 API 限额。
- 原因二（附件流）：平台 Deno 在响应开始流式输出后不再保留 AsyncLocalStorage。`__file` 的 `createReadStream` 在请求作用域结束后才读取分片，`fileChunks` 调用 `nativeContext()` 抛出 `No active platform workspace`，被传输层包装成 503。
- 修复：
  - GET/HEAD/OPTIONS 改走 `openRead`：按 isolate 缓存工作区头和数据库字节（500ms TTL），不获取写租约；仅当请求自身需要写入（提醒物化、分片下载登记）时惰性升级为写租约，并要求 revision 与读取时一致。写请求仍先取租约。
  - `initialize` 改为先读后建；临时对象回收只在写请求且每 10 分钟一次；原生观测计数改为 isolate 内存，不再进入业务库。
  - `createReadStream` 在创建时捕获工作区上下文并传给 `fileChunks`；Storage 键校验放宽为 `native-v1/<uuid>/<uuid>`，兼容导入请求与其他 isolate 的 `x-instance-id` 差异。
- 部署：限流改造 actionId `8409033d-7845-4dd9-8c90-3024d1a177d3`；附件流修复 actionId `9feb70ad-d782-42bf-8e3e-b001fc465494`，publishOperationId `01a16806-304f-7d06-a01a-68dc6cd1d024`，`published: true`。构建 980,740 字节，Function 2,038,182 字节。
- 验证（2026-10-23T09:09–09:12Z，登录态）：
  - 20 个端点 × 3 轮的 60 个只读请求全部 200，该时间段无 Function 错误日志；工作区 revision 只在 6 次真实业务写入后从 201 增到 207，无残留租约。
  - 附件下载 200（321,219 字节）；头像 200（1,918,150 字节）；分片下载创建/分片读取/删除均 200；附件暂存上传 stage/part/complete 均 200，随后删除 200。
  - xlsx 工作记录导出 200（8,735 字节）；页面任务列表、头像正常，无“平台数据操作失败”。
- 仍未线上验收：多成员并发写入与租约恢复、5×10 MiB 附件、Office/PDF 导出、真实模型调用、完整数据回滚。

## 2026-10-23 小宣功能测评与修复

测评范围：Chat/Work 两种模式、流式回答、停止生成、反馈、会话持久化、浏览器直连中继、Work 方案生成/确认/取消、附件与资料索引。自动化覆盖：`npm test` 299/299、浏览器 UX 套件 49 项、浏览器模型套件 14 项、原生 Deno 入口检查；线上用已登录浏览器做了 Chat/Work/停止/反馈实测。

发现的缺陷与修复：

1. **并发占用泄漏导致后续提问被 429 拒绝**。旧的 `native_assistant_inflight` 行以 30 分钟过期写入业务库，客户端中止或导航离开后 `finally` 来不及执行，行会一直保留；限额又按用户统计，于是新对话也被“小宣还在回答你的上一个问题”阻塞。
   - 改为 90 秒短租约 + 活动期间心跳（心跳最长 10 分钟），进入时清理旧 30 分钟记录；
   - 占用改为按 `conversation_id` 统计，每个会话最多 2 个；释放按会话精确匹配；
   - 前端在流正常完成后不再调用 `abort()`，避免 Function 在释放占用前被终止。
2. **原生快照丢写（通用缺陷）**。`save()` 在快照提交完成后把 `savedVersion` 设为提交完成时的实时版本，而导出的是提交开始前的快照。提交期间发生的写入（例如 finally 中的占用行删除、共享预算释放）会被误判为“已保存”而永久丢失。UX 测试中的 Work 确认 429 即由此产生（占用行被旧快照复活）。
   - 修复为在导出前同时捕获 `version`、快照字节和文件清单，提交后只记录该导出版本；提交期间的新写入会由下一次保存补交。
   - 回归测试：`test/native-runtime.test.mjs` 的“streaming answer releases its in-flight guard in the committed snapshot”直接读取平台快照，断言占用与预算预留均为 0。
3. **浏览器直连中继按 SSE 分片逐个 POST，触发平台数据库 API 限流**。每个分片 POST 都是一次完整 Function 调用并重新加载工作区；一次十几秒的回答会产生几十次 POST 和轮询读取，线上出现 `API rate limit exceeded` / 503。
   - 客户端按 1.5 秒或 8 KiB 合并分片再上报；
   - 原生中继读取改为一次查询批量拉取待处理事件，轮询间隔 600ms；
   - 中继回调路径改走只读工作区租约（它只写平台中继表，不改业务快照），避免每次分片获取/释放写租约。
   - 线上实测：约 16 秒、46 个 delta 的回答压缩为 16 次 POST；随后同会话第二次提问、停止生成后再提问、Work 方案生成均正常。最终部署后未再出现新的限流错误。
4. **占用释放的本地状态按用户只存一条**：两个会话并发时会覆盖/误删彼此的占用行。改为按会话保存数组并精确释放。

部署记录（从旧到新）：

- `2399b7aa-47b7-4c6b-b086-6ca8644e2669`：并发占用修复 + 快照丢写修复；publishOperationId `01a1682f-0d8a-7a2c-a613-c48e9e02571a`。
- `26c6cf84-fbf2-4f53-aea6-8237c32de503`：中继分片批量上报；publishOperationId `01a16835-1bf0-771b-967c-1ede416a642a`。
- `8e082cf6-04a1-4a8b-a045-ac9699f9d738`：中继批量读取 + 只读回调路径 + 1.5 秒合并；publishOperationId `01a1683d-edec-7ef0-b461-163b183e920e`，deploymentId `01a1683d-9224-7c3e-b412-0f8ea3367e4a`，当前线上版本。

线上验收（2026-10-23T10:02–10:14Z，登录态）：

- Chat：长回答（约 150 字、46 个 delta）成功；同一会话紧接着第二次提问成功（旧版本此处会 429）；停止生成后立即再提问得到“恢复正常”；反馈 `rating=up` 返回 200。
- Work：两次方案生成（第一次模型追问细节，第二次给出创建任务方案）并成功取消；确认执行路径未在生产库创建真实任务，改由自动化 UX 套件覆盖（确认、取消、只会执行一次、离开页面后完成）。
- 清理：测评创建的 4 个临时会话全部删除；用户原有的 6 个会话未动。
- 最终部署后日志无新的 `API rate limit exceeded`。中继在服务端结束后的尾部分片 POST 可能返回 404，客户端已静默忽略，不影响回答或 UI。
- 仍未线上验收：真实 Work 确认落库、附件随 Work 方案执行、多成员并发使用小宣。浏览器直连仍会随回答时长产生平台 API 调用；极长或连续密集提问仍可能触及平台限流，届时界面会显示错误并保留问题，可稍后重试。

## 2026-10-23 小宣全方位复检（离线，不触碰真实数据）

复检目标：在不创建线上对话、不修改生产业务数据的前提下，重新覆盖 Chat、Work、浏览器直连、设置、反馈、会话删除、限流、共享额度、附件上传与导出。所有服务端探针使用 `createApp({ demo: true, database: ':memory:' })` 加临时 `uploadDir`；原生探针使用内存平台 fixture 与临时快照，不连接线上站点。

本轮新增的自动化回归：

- `test/assistant.test.mjs`：对话与 Work 计划都拒绝在请求体中携带 API Key，且不会因此调用模型。
- `test/native-runtime.test.mjs`：
  - 冷 Function 之间共享每分钟限流与 Work 方案状态；确认只创建一次任务，重复确认幂等；
  - Work 方案通过生产同款 `/api/native/uploads` 暂存图片，确认后附件随任务落库并可下载；
  - Work 文稿流程生成可下载的 DOCX/PDF 草稿；
  - Chat 通过暂存上传接收图片并保留原始字节；
  - 开启识图时，暂存图片以 data URL 进入模型请求，字节与上传一致。
- `test/native-assistant-guardrails.test.mjs`：原生每分钟限流、共享额度预留/释放、不限长度互斥与过期预留清理。

离线探针（`.audit/assistant-probe.mjs`，14/14 通过）覆盖：反馈新增/覆盖与质量概况权限、删除对话清理磁盘附件、停止生成不保存且不泄漏占用、第 13 次提问 429、模型 429/5xx 重试、流式中途断开的明确错误、跨账号会话/附件隔离、附件类型/魔数/数量/文件名/空文件校验、仅偏好设置、请求参数矩阵、模式锁定、Work 并发确认只执行一次、过期方案拒绝、共享额度耗尽时不调用模型。

畸形输入探针（`.audit/assistant-fuzz.mjs`）发送 50 余种空 body、错误类型、超长字段、无 boundary/截断 multipart、非法 UUID、非法浏览器回调和未知反馈等请求，全部返回 4xx/404，没有 5xx。直接调用内层 Node 服务时缺少 `Origin` 的 POST 会被接受，这是本地/独立后端的历史兼容行为；平台入口 `functions/native/entry.mjs` 仍要求所有非 GET/HEAD 请求携带已配置来源，线上不会放宽。

本轮唯一代码修复：`server/routes/assistant.mjs` 与 `server/assistant-work.mjs` 现在对请求体中的 `apiKey` 一律返回 400（此前服务器模式会静默忽略）。这只影响不符合约定的客户端，不改变正常 UI 流程；线上当前部署仍是上一版，下一次发布时生效。

回归结果：`npm test` 307/307、Prettier 检查通过、源码检查 244 模块/50 资源/29 迁移通过、站点浏览器 UX 套件通过、浏览器直连套件 14 项通过、原生浏览器（同一 UX + 直连套件，`SITE_TEST_NATIVE=true`）通过、原生 Deno 入口检查 `ok:true`。线上站点仅做只读状态/Secret 元数据核对，没有创建或修改任何业务记录。

仍无法离线证明的部分：真实模型服务的回答质量与时延、5×10 MiB 附件在生产网关下的端到端表现、多成员同时写入小宣、完整回滚演练；这些需要真实数据或生产环境，按“不触碰真实数据”的要求本轮不做。

## 2026-10-23 小宣 apiKey 校验修复发布

发布前复核：`npm test` 307/307，Prettier、`check:source`（244 模块 / 50 资源 / 29 迁移）、站点浏览器 UX、浏览器直连 14 项、原生浏览器（UX + 直连）与原生 Deno 入口检查全部通过；离线小宣探针 14/14，畸形输入无 5xx。

构建：`npm run build:site` 生成 `release/native-candidate/functions`（仅 `index.ts` + `native-app.mjs`，2,039,550 字节），包内 `native-app.mjs` 已确认包含两条新的 API Key 拒绝文案；部署 ZIP 982,760 字节，SHA-256 `6454d48ecef1122b7c9f048e0ec768e0a6cf8839412d29398c9d3cb07ae00369`。`dist/index.html` 未变化（`85d51e23…`）。

发布：
- actionId `fa60f6dd-0583-4bcd-8086-d7a409ad52e1`
- prepare verificationOperationId `01a1687f-2e3f-7298-9831-12780da3a3f9`，步骤 `artifact_verified`，`committed:false`（准备阶段），descriptor 已生成；
- publishOperationId `01a1687f-75f5-793b-b02d-c731629935c5`，`get_publish_status` 返回 `published:true`、`readiness:"publication_completed"`、operation `succeeded/committed:true`；
- deploymentId `01a1687f-2721-7d1a-b2b3-45fc3df12682`，artifactSha256 `60dfdc0f59cf41d5b6e704da2af1f57b43ee4bb078abb518e85156048a620144`，releaseId `01a1687f-75f5-78ef-b673-879ff63c73e3`；
- `get_site`：lifecycle active、access_mode organization、auth ready、Function `app` active/published，5 个 Secret 仍 synced；schema 未变，未执行迁移。

发布后（未登录，只读）：
- 站点根 `/` 与 `/health` 返回 401，`/api/config` 返回 404，`ustcxuan.cyou` 仍 301 到新地址并保留路径/查询串；
- 最近一小时 Function 日志无 `failed` 输出，也没有登录态 Function 请求记录（请求被组织登录墙拦截，未进入 Function）。

尚未完成：登录态小宣运行时冒烟（打开工作区、只读 `/api/config`、不发送新对话）。当前自动化浏览器处于未登录状态，需要账号本人完成 Qoder 登录后再做；本轮发布未创建或修改任何业务记录。
