# 代码结构与运行边界

生产目标：静态页面 + qoder Deno app Function + 平台 Postgres/Storage。没有独立 Node 业务进程。部分 `node:` 兼容 API 由 Deno 执行；Node.js 仅用于构建、旧入口对照和测试。

2026-10-23 已发布并导入完整备份，原生工作区包含 9 个账号、12 个任务和 45 个附件；旧 v8 表未删除但原生界面不读取。Function 包约 2.0 MB；SQLite WASM、PDFium、Photon 和字体放在站点 Storage，由 Function 懒加载。发布身份、证据与未验收项见 `verification/native-sites-deployment-20261023.md`。

## 规则与适配

`server/app.mjs` 和 19 个业务路由继续负责账号、权限、任务、成果、换届、统计、通知、资料、小宣等规则。构建器在明确断言的替换点接入平台依赖。

| 位置                                                   | 职责                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------- |
| `web/`                                                 | 原生浏览器 ES 模块、统一 Function 地址、分片上传/下载               |
| `server/fetch-transport.mjs`                           | 平台 Request/Response 直连共用处理器，无监听端口或后端转发          |
| `functions/index.ts`                                   | 唯一 Deno.serve 入口，加载 Supabase 及构建业务包                    |
| `functions/native/entry.mjs`                           | Secret、实例绑定、来源、路径和错误边界                              |
| `functions/native/runtime.mjs`                         | 请求隔离、只读写路径、租约、持久化关口、等待期间释放与刷新          |
| `sqlite.mjs`、`platform-store.mjs`                     | 内存 WASM SQL，平台 Postgres 压缩快照与版本栅栏                     |
| `fs.mjs`、`blobs.mjs`                                  | 虚拟文件与私有 Storage 对象，无主机磁盘；响应流显式绑定工作区上下文 |
| `browser-relay.mjs`                                    | 跨 Function 实例的浏览器模型响应邮箱                                |
| `guardrails.mjs`                                       | 持久模型额度与并发/频率限制                                         |
| `login-attempts.mjs`                                   | 登录限流（isolate 内存桶，上限 4096 个键）                          |
| `transfers.mjs`、`garbage.mjs`                         | 附件暂存、完整下载、核对引用后回收临时对象                          |
| `backup.mjs`                                           | 原格式的完整 SQLite + 附件 ZIP，无定时备份                          |
| `document-*`、`pdf-*`、`images.mjs`                    | 原 OOXML/分页逻辑，纯 JS 与 Photon/PDFium WASM                      |
| `office-text.mjs`、`jobs.mjs`                          | Office/PDF 文本、请求结束前完成资料索引                             |
| `observability.mjs`                                    | isolate 内存请求统计与日志，不写业务库                              |
| `assets.mjs`、`remote-assets.mjs`                      | 从 Storage 懒加载 SQLite/PDFium/Photon/字体，校验大小与 SHA-256     |
| `scripts/native-compiler.mjs`、`build-native-site.mjs` | 依赖替换、按白名单构建部署包                                        |
| `scripts/prepare-remote-assets.mjs`                    | 生成 Storage 用的 gzip 资源与校验清单，不参与 Function 打包         |

表中省略目录的文件均位于 `functions/native/`。

## 部署包与运行资产

Function 只打包 `index.ts` 和 esbuild 生成的 `native-app.mjs`（2,038,182 字节），整个发布 ZIP 为 980,740 字节。部署时必须把 `functionDirectory` 指向 `release/native-candidate/functions`；指向根 `functions/` 会把全部源码交给平台并返回 `Request size limit exceeded`。即使是最小目录，平台也可能在超出实际请求上限时给出同一错误，因此不能依赖文档写的 50 MiB 限制。

SQLite WASM、PDFium WASM、Photon WASM 和完整文泉驿正黑字体以 gzip 放在站点 Storage 的 `native-assets/`，键名带内容摘要；`scripts/prepare-remote-assets.mjs` 生成文件、`remote-assets.mjs` 清单和 Deno 探针夹具。Function 通过部署时注入的 `_qoder/storage.mjs` 访问 Storage（`index.ts` 把 `createStorageClient` 传入，`blobs.mjs`/`platform-store.mjs` 优先使用平台 Storage，本地测试无平台模块时回退到 Supabase 客户端）。**不能**假设内部 Supabase URL 提供兼容的 Storage API：2026-10-23 线上直连 `/storage/v1/object/attachments/...` 返回 `Bucket not found`。Function 绑定请求后初始化 SQLite，其他资源首次使用时下载、解压、校验原始大小和 SHA-256，再缓存为模块级 Promise；校验失败返回 503。部署新版本时，Storage 中必须已有清单引用的全部对象。

SQLite WASM 在平台运行时出现过 `cache.memory` 为 undefined 的初始化崩溃（本机 Deno 不复现）。`sqlite.mjs` 显式创建 `WebAssembly.Memory` 并传给 `sqlite3ApiConfig`，构建器同时给 sqlite-wasm 的 heap 包装注入回退补丁；升级 sqlite-wasm 时必须重新核对这段替换标记。

导入工具生成的压缩数据库大于单次平台行写入上限，因此支持 `object-gzip-v1` 快照：`publicity_native_snapshots.data` 只存短对象键 `native-import/<snapshot_id>.gz`，压缩库放在私有 Storage。`readDatabase` 校验键与快照 ID 后下载并 gunzip，仍按未压缩 SHA-256 校验；下一次正常提交会写成普通 `gzip-v1` 分片。该对象不登记到 `publicity_native_objects`，避免被临时对象回收器按未引用删除。

平台注入的 `SUPABASE_URL` 是内部 `http://` 地址，不是 HTTPS。适配层接受 http/https，但固定同源、只允许 `/rest/v1`；Storage 不走这个 Supabase 客户端，而由注入的 `_qoder/storage.mjs` 提供。平台 Storage 对象键（附件 `native-v1/<uuid>/...`、快照 `native-import/...`、资源 `native-assets/...`）保持不变；附件读取接受任一 `native-v1/<uuid>/<uuid>`，因为导入请求与其他 isolate 的 `x-instance-id` 可能不同。

## 数据与并发

业务 SQL 在 Function 内的 WASM 引擎运行，保留原同步事务、29 个迁移与 FTS5。导出的业务库压缩为不可变分片，数据库指针和文件清单通过带租约令牌及 revision 的平台行条件更新提交。**不是业务表逐行映射到 Postgres**；不使用 SQL RPC、触发器、原生 SQLite 或磁盘。

跨实例写入由平台租约串行化，内存 AsyncLocalStorage 只隔离请求。失效写者不能覆盖/释放新持有者数据；失败上传不更改上次成功指针；成功正文经过持久化提交关口。已替换快照仅按确切旧 ID 清理，避免误删新写者分片。

平台对数据库 REST 调用有未公开的限流（2026-10-23 实测返回 `API rate limit exceeded`）。GET/HEAD/OPTIONS 因此走只读路径：按 isolate 缓存工作区头（500ms）和已解压数据库字节，不获取写租约；只有在请求自身需要写入时（提醒物化、分片下载登记）才惰性升级为写租约，并要求 revision 与读取时一致。写请求仍先取租约。浏览器中继回调 `/api/assistant/browser-response/:id` 只写平台中继表、不改业务快照，也按只读路径处理，避免每个分片获取/释放写租约。`initialize` 先读后建，临时对象回收只在写请求且每 10 分钟执行一次。原生登录限流（`throttleByIp: false`）不设共享 IP 桶（所有访客经平台网关同一对端地址进入，共享桶会被单人触发成全站登录 DoS），账号桶保存在 isolate 内存而非业务 SQLite，避免每次输错密码都写库并提交整库快照、引发 Postgres REST 限流。

写入快照时必须在导出前同时冻结 `version`、快照字节和文件清单，提交后只记录该导出版本；读取提交完成时的实时版本会把提交期间产生的写入误判为已持久化，导致占用/预算释放等尾部写入丢失。

模型外部等待前保存并释放租约，收到每个上游片段后重新取锁并加载最新库。原会话/职务检查及事务仍作用于刷新后的连接。浏览器回传使用持久邮箱，不能依赖实例内 Map：浏览器按 1.5 秒或 8 KiB 合并分片上报，中继读取一次查询批量拉取事件并按 600ms 轮询，避免一次回答产生几十次 Function 调用而触及平台限流。取消、超时和失败尝试清理额度与租约；平台强制终止时依靠 90 秒短租约过期恢复。

平台 Deno 在响应开始流式输出后不再保留请求的 AsyncLocalStorage。`__file` 响应由 `createReadStream` 在创建时捕获工作区上下文并传给 `fileChunks`，分片读取不再依赖之后的 `nativeContext()`；否则头像和附件会以 `No active platform workspace` 失败。

附件对象不超过 4 MiB；网页传输分片为 512 KiB，保留一次 5×10 MiB 和单个可恢复 ZIP。临时对象在访问时核对业务附件、暂存、下载、模型图片引用后分批回收。串行工作区写入和快照导出有吞吐/内存成本，须真实平台负载测试。

## 安全与迁移

数据库请求仅到平台注入的 URL，服务端固定受信 x-instance-id 和 Key；应用 cookie 不发给数据库或模型。原账号及业务权限保留，个人模型 Key 加密存储。平台报告的策略 anonymous/public 依赖 Function 校验，必须实测网关、实例隔离及 REST/Storage 访问，不能把本地模拟当作安全证明。个人模型 HTTPS/DNS 地址固定逻辑保留，其平台兼容性待测。

新入口默认拒绝尚无导入快照的空工作区。线上站点已导入备份，`NATIVE_INITIALIZE_EMPTY=true` 不再必需；旧 v8 平台表不删除，新表不自动继承其数据。备份中的个人模型 Key 使用原环境的 `ASSISTANT_CREDENTIAL_KEY` 加密，当前站点密钥不同，5 条记录无法解密，需成员重新保存；迁移旧环境时必须沿用原密钥。真实旧 v8 数据仍需单独导出、转换、对账与恢复演练。

## 功能一致性要求与待验收条件

2026-10-18 用户要求严格只用 Sites 且以原版为准保持功能一致。当前提醒访问时补做、备份手动导出、PDF 使用内嵌文泉驿正黑；这些属于尚未对齐项，不是本轮已接受的降级。Word 保留指定字体，不可满足的 PDF 字体要求给出警告。FEATURE_PARITY.json 保留未完成要求；源码一致性检查不把适配模块排除后就声称运行行为全部等价。

覆盖导入只替换当前内存库和文件清单，随后由传输层持久化关口提交。导入路由不删除旧 Storage 对象，以保证失败或结果不明确的提交仍保留旧库引用的附件。对象在后续持有租约的请求中，经已提交引用核对后再回收。

2026-10-23 已确认 Function 启动、平台数据库绑定、SQLite WASM、静态页面与配置接口可用，并在导入后用生产处理器从线上 Storage 的实际快照成功加载数据（`setupRequired=false`）。登录后已实测任务列表、头像、附件下载与暂存上传、分片下载和 xlsx 导出；60 个连续只读请求全部 200，未再触发限流或写租约。小宣已完成 Chat 长回答、同会话连续提问、停止后再问、反馈、Work 方案生成与取消的线上实测；并发占用、快照丢写和中继限流均已修复并有回归测试。仍未线上验收：真实 Work 确认落库、多成员并发写入与租约恢复、5×10 MiB 附件、Office/PDF 导出和完整回滚演练。功能一致性仍有三项差异，见 `FEATURE_PARITY.json`。
