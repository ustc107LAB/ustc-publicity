# 原生站点代码更新发布记录 — 2026-12-16

用户要求："先不修 bug，直接更新站点上的版本，确保数据兼容。" 本次只替换 Function 代码，不改动平台 Postgres/Storage 中的业务数据。

## 发布身份

| 项目 | 值 |
| --- | --- |
| projectId | `01a120b2-b1bb-7c04-be78-60afc3b59c27` |
| siteId | `01a120b2-b1bd-7730-af4b-070ef90be1f5` |
| actionId | `59983ce6-aa1e-42f1-9e57-6eef9dfcc9e0` |
| verificationOperationId | `01a27f38-d09f-741b-8c0d-b6593fe02098` |
| publishOperationId | `01a27f39-6b1d-74b9-a1ba-801340b5bcb5` |
| deploymentId | `01a27f38-cd47-76bf-b032-b099ceeb5e66` |
| 状态 | `published: true`，`readiness: publication_completed`，`operation succeeded/committed: true`，`blockers: []` |
| 访问模式 | `public`，`auth_integration_status: not_required`，lifecycle active |
| Function | `app`，runtime=edge，database_access=read_write，`is_active: true`，`functionPublicationStatus: published` |
| bundle | `native-app.mjs` 2,051,207 字节，sha256 `2895090bee87e20ddbcbf78be596fc6520c8da0eeec0753e85a2fce892343436` |
| index.ts | 299 字节，sha256 `bd02df402748438dbfe9aa33af303e6ac478f49ce7d265b672971029c66e1ff4` |
| 发布 ZIP | `release/ustc-publicity-sites-native-candidate.zip` 986,775 字节 |
| dist/index.html | sha256 `85d51e23cc130aeb4a3bd4f3767748b481e7d74468d78ed285da3102aeb327d5`（与上一版一致，前端入口未变） |

回滚锚点（上一版）：actionId `fa60f6dd-0583-4bcd-8086-d7a409ad52e1`，deploymentId `01a1687f-2721-7d1a-b2b3-45fc3df12682`，artifactSha256 `60dfdc0f59cf41d5b6e704da2af1f57b43ee4bb078abb518e85156048a620144`，Function 2,039,550 字节。平台无一键回滚；回滚需用旧 action 恢复冻结 ZIP 重新发布，未演练。

## 数据兼容性核对

线上工作区发布前：revision **333**，快照 `2bd1fdd9-dbfb-4ad1-be35-f0358ea29346`，`gzip-v1` 7 分片，sha256 `7512d54a70409ef0842f770a84af6608d5133528e4682bfac995d2348eab9315`，提交于 2026-12-16T13:16:40Z，无残留租约（12-08 导入后持续活跃使用）。

- 快照格式 `gzip-v1` 为标准格式，新代码 `platform-store.readDatabase` 直接可读。
- 迁移链 v01–v29 全部版本门控 + `IF NOT EXISTS` 增量；v29 仅重建 `assistant_material_bigrams_fts` 搜索索引，不触碰业务数据。
- 平台 schema v9（39 表，`publicity_native_*` 齐全）与代码期望一致，无需平台 DDL 迁移。
- 工作区非空（revision 333），`NATIVE_INITIALIZE_EMPTY=true` 不触发重置（initialize 读后建 + `ignoreDuplicates`）。
- 4 个 Storage 资源键与线上对象精确匹配（大小一致），无需上传：`native-assets/font-9721b1871280d775.gz`（6,277,268）、`pdfium-c2951f53d14e3610.gz`（2,470,216）、`photon-80547a874e990d0a.gz`（675,369）、`sqlite-38132a9dca7a2121.gz`（403,404）。
- 5 个 Secret 均 `synced`：SETUP_CODE、INVITE_CODE、ASSISTANT_CREDENTIAL_KEY、PUBLIC_ORIGINS、NATIVE_INITIALIZE_EMPTY。

## 发布前测试闸门

| 检查 | 结果 |
| --- | --- |
| `npm test` | 378/378 通过 |
| `npm run format:check` | 通过 |
| `npm run check:source` | 通过（250 模块 / 50 资产 / 29 迁移） |
| `npm run test:browser`（verify-browser-ux） | ok:true，56 项 |
| `npm run test:browser-model` | ok:true，14 项（providerRequests 10 / serverRequests 0） |
| `npm run test:native-browser`（verify-native-site） | ok:true，14 项 |
| `node .audit/assistant-probe.mjs` | 14/14 通过 |
| `node .audit/assistant-fuzz.mjs` | 0 失败 |
| `npm run test:native-deno` | **未验证**（本机未安装 Deno；不擅自安装系统依赖） |

构建：`npm run build:site` 成功；预检 `preflight.mjs` 通过（暂存 Function 目录扁平，仅 index.ts + native-app.mjs；根 dist 与暂存 dist 哈希一致）。

## 线上核验（三类区分）

### 未登录检查（已执行）

网关把 Function 挂在 `/functions/v1/app` 前缀下，根路径 `/api/*` 不路由（返回 `sites_gateway_route_not_found` 是预期，不是故障）；前端 `publicity-api-base` 即该前缀。

- `GET /` → 200（静态页）
- `GET /functions/v1/app/health` → 200
- `GET /functions/v1/app/api/health` → 200
- `GET /functions/v1/app/api/config` → 200，`{"demo":false,"webEnabled":true,"assistantEnabled":true,"setupRequired":false}` —— **setupRequired=false 证明新代码成功加载现有非空快照，数据兼容成立**
- `http://ustcxuan.cyou/test-path?x=1` → 301 → `https://ustcxuan-mt4n4e2k1na.qoder.zone/test-path?x=1`（路径与查询串保留）
- Function 日志 `type=output, keywords=["failed"]`（近一小时）→ 空，无失败

### 登录后只读检查（未代验）

需账号本人登录，不代填密码/验证码。任务列表、头像、附件下载、暂存上传/分片下载、xlsx 导出等留待用户登录冒烟。

### 业务写入检查（未执行）

真实 Work 确认落库、多成员并发写入与租约恢复、5×10 MiB 附件、Office/PDF 导出、完整回滚演练仍未线上验收，不标为已验证。

### 数据完整性（已执行）

发布后工作区头行与发布前**完全一致**：revision 333 / snapshot_id `2bd1fdd9` / sha256 `7512d54a` / updated_at 2026-12-16T13:16:40Z。只读探活未触发任何写入，业务数据未被改动。

## 随版上线的已知严重 bug（用户明确暂不修）

1. 并发下分片下载静默失败：只读 GET 惰性升级写租约时，若 revision 已被他人推进，`runtime.mjs:171` 把 409 当可选副作用吞掉，`transfers.mjs:241` 的 `native_downloads` 登记行未落库 → 返回 200+下载 ID 但后续分片全 404。大备份 ZIP（约 2048 分片）准备窗口长，活跃使用时易触发。无测试覆盖。
2. 登录限流 IP 桶全站共享 DoS：`entry.mjs:69` 未传 trustProxy/verifiedClientAddress → `client-address.mjs:73` 回退平台 ingress peer（全体同键），`accounts.mjs:185` 的 ip 桶经 durable-map 持久化跨 isolate 共享；未认证者约 31 次/分钟登录 POST 可致全员登录/注册 429。每账号 30/分钟桶仍防暴破，非暴破绕过。

## 环境修复记录

- 本机 `node_modules` 为指向 `node_modules(1)` 的符号链接，后者每个包目录被加 `(1)` 后缀（损坏树，无 `.bin`），导致 prettier/esbuild 无法解析。移除符号链接（保留 `node_modules(1)` 原样）后 `npm ci` 从 lock 干净重装恢复。
- 构建缺 `functions/native/vendor/font.ttf.gz`，从 `.audit/native-assets/font-9721b1871280d775.gz` 恢复；压缩 sha256 `9721b187…`、raw sha256 `e9cf41bb…`、raw 大小 11,641,316 与清单完全匹配。