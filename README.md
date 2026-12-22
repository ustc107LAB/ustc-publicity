# 宣传部协作台 · qoder Sites 原生版

业务在 qoder Deno app Function 内执行，数据保存在平台 Postgres，附件保存在平台 Storage；无需独立 Node 后端。Node.js 24 只用于本机构建和回归验证。功能基准为原 `ustc-publicity`。

**2026-10-23 已发布到 https://ustcxuan-mt4n4e2k1na.qoder.zone**（原 `ustc-publicity-…` 地址已停用），访问范围为“组织内全部成员”。线上原生工作区已从完整备份导入 9 个账号、12 个任务、45 个附件和全部历史记录；旧 v8 表仍保留在平台数据库中，但原生界面不读取。部署与导入记录见 [运行时验收记录](verification/native-sites-deployment-20261023.md)。功能一致性仍有三项平台限制（提醒、自动备份、PDF 字体），详见 [功能一致性状态](FEATURE_PARITY.json)。

Function 包约 2.0 MB（发布 ZIP 约 0.96 MiB）；SQLite WASM、PDFium、Photon 和字体放在站点 Storage 的 `native-assets/` 下，由 Function 懒加载并校验 SHA-256。平台注入的数据库地址是内部 `http://`，适配层只允许该平台来源的 `/rest/v1`；Storage 必须使用平台注入的 `./_qoder/storage.mjs`（`createStorageClient`），直接经 Supabase 客户端访问会返回 `Bucket not found`。

本轮要求为“完全交由 Qoder 站点托管，以原版为准保持功能一致”。核心业务以原业务路由为规则来源，包括账号审核、权限、任务与成果、批注、资料检索、换届、报表、Chat/Work 和 Word/PDF 导出。**尚未完全一致**：提醒仍在访问时补做，自动备份尚为手动 ZIP，PDF 字体尚限于内嵌字体。

2026-10-18 修复：覆盖导入不再提前删除旧附件，失败提交保留原库与原附件；Excel 数字、日期格式和布尔单元格按原版保留存储值，避免把 `12 items` 误读成日期；账号草稿修复与原版同步。

## 构建与预览

```powershell
npm ci
npm run build:site
npm run preview:site
```

`build:site` 生成 `release/ustc-publicity-sites-native-candidate.zip` 和解压目录。`prepare_site` 的 `functionDirectory` 必须指向包内最小的 `release/native-candidate/functions`（只含 `index.ts` 与 `native-app.mjs`），`webDirectory` 用 `dist`，`spa=false`。指向根 `functions/` 会把整个源码目录交给平台并触发 `Request size limit exceeded`。包内 `DO-NOT-PUBLISH-YET.txt` 与 `deployment.json` 的“待验收”状态是构建时的保守标记；该包已发布，保留原包是为了摘要可核对。

SQLite WASM、PDFium、Photon 和字体都不放进 Function 包：`scripts/prepare-remote-assets.mjs` 生成 `.audit/native-assets/` 下的 gzip 文件，必须上传到站点 Storage 的 `native-assets/`。Function 首次需要时下载并按大小与 SHA-256 校验；缺失时返回 503。当前四个资源约 9.8 MB。

预览使用隔离演示数据和本地平台接口模拟，不读取真实 `.env` 或工作库，不证明 qoder 线上兼容。

## 验证

```powershell
npm run format:check
npm run check:source
npm test
npm run test:native-browser
npm run test:native-deno
node scripts/check-feature-parity.mjs --reference "../ustc-publicity"
```

上述一致性检查对公共核心源码逐文件校验，并列明需要运行时测试的适配文件。加 `--require-complete` 会在仍有功能差异时以状态 2 退出；默认检查通过只证明公共核心源码未漂移，不证明完整平台等价。

浏览器验证使用本机 Edge/Chromium 和模拟模型；Deno 验证需要本机 Deno，仅授予模块加载所需的默认能力，无磁盘、网络或 FFI 权限。本地结果见 [迁移记录](verification/native-sites-worklog.md)。

2026-10-23 线上验收：空库版本发布后配置接口返回 200；随后导入完整备份，导入后的数据库通过生产处理器从线上 Storage 快照成功加载，`/api/config` 返回 200 且 `setupRequired=false`。改名后曾因 Storage 直连返回 `Bucket not found` 导致页面 503，改用平台注入的 Storage 客户端后恢复。随后又修复了两项线上问题：平台数据库接口限流（读请求改为不加写租约、按 isolate 缓存工作区头和数据库字节、观测计数不写业务库）和响应流丢失工作区上下文（`createReadStream` 显式绑定上下文）。登录态已实测任务列表、头像、附件下载、暂存上传、分片下载和 xlsx 导出；60 个连续只读请求全部 200。大附件、多成员并发写入、Office/PDF 导出和真实模型调用仍未在线上验收，详见 [线上部署记录](verification/native-sites-deployment-20261023.md)。

## 数据保留

本机 `.env`、`data/`、`uploads/`、`backup/`、私密说明和站点关联文件均保留，不能发布。导入读取的备份 ZIP 没有留在站点内；业务数据只写入站点数据库快照和私有 Storage。

线上原生工作区现为备份数据，旧 v8 表仍在平台数据库中，未迁移或删除。首次登录使用备份中的原账号和密码，不再显示“创建部长账号”。`NATIVE_INITIALIZE_EMPTY=true` 已不再需要，但保留不会影响非空工作区。

`scripts/prepare-native-import.mjs` 只读应用完整 ZIP，离线校验并准备私密迁移材料，不上传。导入须保留原 `ASSISTANT_CREDENTIAL_KEY`，核对所有记录与附件。本次备份中的 5 个个人/浏览器模型 Key 无法用当前站点密钥解密，相关成员需在“模型设置”中重新保存；其余数据不受影响。

代码结构见 [ARCHITECTURE.md](ARCHITECTURE.md)。原本机 Node 入口留作业务对照；旧代理交付资料已归档至 `.audit/hybrid-handoff-20261017/`，不是当前 Sites 部署方式。
