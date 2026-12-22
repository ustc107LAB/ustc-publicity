# Qoder Sites 云端资源拆除阻塞 · 诊断记录与报障材料

诊断时间窗：**2026-10-17T04:05Z – 04:13:24Z**（UTC）
本地时间区：**UTC+08:00**，对应 2026-10-17 12:05 – 12:13
锚定读数：`2026-10-17T04:11:19Z`（恢复尝试前）、`2026-10-17T04:13:24Z`（本轮查询结束）
执行者：站点所属账号下的 agent，通过 Sites MCP 正式工具目录（47 个工具）操作
工作区：`C:\Users\hlqa0\Desktop\ustc-publicity-site`

---

## 0. 结论摘要

**未恢复。** 两个已授权删除的探针项目卡在 `deleting`，其删除任务已**终态失败**（非重试中），失败点为拆除流程的 `release_backend` 阶段，错误码 `provider_unavailable`，连续 10 次尝试后放弃，此后 11 小时无任何新增步骤。

**用户侧不存在可用的恢复入口。** 文档目录中唯一相关的协调工具 `release_backend` 与重新提交 `delete_project` 均在 API 边界被直接拒绝，且经核查**未产生任何写入副作用**。

**关键异常：后端从未成功分配，却仍占用配额且无法释放。** 两个探针的 `ensure_backend` 任务在创建后约 34 秒即 `failed`（`provider_unavailable`），`get_database` 至今返回 `disabled` / `schema_version 0`，`get_backend.capabilities` 为空数组——即数据库、函数、存储三项能力**一次都没有真正开出来**，但后端记录仍停在 `releasing`（revision 4）并阻止项目删除完成。

**名额是否已释放：无法确认。** 工具目录中不存在只读配额查询入口，当前 `backend_sites` 的 used/limit 只能通过触发写操作时的报错间接获知。最后一次实测为 2026-10-16 约 16:44Z 的 `used 3 / limit 3`。平台文档明确"仍在删除中的资源计入用量"，故不得断言已释放，也不得断言仍为 3/3。

**线上站点未受影响**（已逐项核实，见第 6 节）。

---

## 1. 当前状态核实（平台实际返回字段）

### 1.1 探针 A · WASM Probe

| 字段 | 平台返回值 |
| --- | --- |
| display_name | `WASM Probe` |
| projectId | `01a1452e-305b-704d-b859-36be78cb1ea6` |
| siteId | `01a1452e-305b-7d35-b12f-bf4c9d0b0b57` |
| slug / host | `wasm-probe` / `wasm-probe-mt4n4e2k1na.qoder.zone` |
| project.status / revision | `deleting` / `2` |
| site.lifecycle | `deleting` |
| governance_status | `normal` |
| access_mode | `private` |
| runtime_version / policy_version | `3` / `1` |
| active_release_id | `""`（空，从未发布） |
| auth_integration_status | `ready` |
| created_at | `2026-10-16T14:46:57.371016Z` |
| updated_at | `2026-10-16T16:47:23.671761Z` |
| 删除任务 operationId | `01a1459c-7424-7e6f-b132-88435ad12b53` |
| 删除任务 state / committed | `failed` / `false` |
| 删除任务 last_error_code | `provider_unavailable` |
| 后端 status / capabilities / revision | `releasing` / `[]` / `4` |
| 后端关联 operation_id | `01a1452e-3119-7c93-92ce-a2b30d505116` |
| 该后端任务 state / committed / error | `failed` / `false` / `provider_unavailable` |
| database status | `disabled` |
| schema_version / fingerprint / snapshot_revision | `0` / `""` / `0` |
| database.last_operation_id | `""` |
| storage status / management_available | `ready` / `false` |
| storage.file_size_limit / allowed_mime_types | `10485760` / `[]` |
| storage 关联 operation_id | `01a1459c-7424-7e6f-b132-88435ad12b53`（即删除任务） |
| deployment_id / state | `01a1452e-318f-74ef-9f35-8d417361d993` / `ready` |
| artifact_sha256 / artifact_size | `d91e76c86185e17393674199157449dd1189d52f1562474e0e03e3ec9a7c9133` / `1471` |
| releases 总数 | `0` |
| 本地关联文件 actionId | `e96a4706-f19a-4294-8ca7-ff214e5bd874` |

### 1.2 探针 B · WASM Probe 2

| 字段 | 平台返回值 |
| --- | --- |
| display_name | `WASM Probe 2` |
| projectId | `01a1458d-16cb-7e3f-a82f-9461dbbf0378` |
| siteId | `01a1458d-16cd-7071-a671-a6331e3e9e22` |
| slug / host | `wasm-probe-2` / `wasm-probe-2-mt4n4e2k1na.qoder.zone` |
| project.status / revision | `deleting` / `2` |
| site.lifecycle | `deleting` |
| governance_status | `normal` |
| access_mode | `private` |
| runtime_version / policy_version | `3` / `1` |
| active_release_id | `""`（空，从未发布） |
| created_at | `2026-10-16T16:30:36.747930Z` |
| updated_at | `2026-10-16T16:47:23.849893Z` |
| 删除任务 operationId | `01a1459c-750f-77a9-9a59-7a0dea7f4eab` |
| 删除任务 state / committed / error | `failed` / `false` / `provider_unavailable` |
| 后端 status / capabilities / revision | `releasing` / `[]` / `4` |
| 后端关联 operation_id | `01a1458d-1732-767e-b4b4-cd8ca9b53b54` |
| 该后端任务 state / committed / error | `failed` / `false` / `provider_unavailable` |
| database status / schema_version | `disabled` / `0` |
| storage status / management_available | `ready` / `false` |
| deployment_id / state | `01a1458d-178f-7855-b104-7dd8496e70dd` / `ready` |
| artifact_sha256 / artifact_size | `694336732c1137d4a29ed595e426b028ab37b8b708635c5a23bc7752a243e9b3` / `2373` |
| releases 总数 | `0` |
| 本地关联文件 | 无（该项目从未写入本地描述文件） |

### 1.3 平台未提供的字段（明确标注）

| 请求字段 | 状态 |
| --- | --- |
| 下次重试时间 | **未提供** — `get_operation` 不返回调度时间；任务已终态 `failed`，`list_operation_steps` 以 `afterSequence=11` 查询返回空数组，证明无后续排程 |
| 重试次数上限 / 退避策略 | **未提供** — 仅能从步骤序列观测到实际发生 10 次（sequence 2–11） |
| 完整错误信息（message 文本） | **未提供** — 工具仅返回 `last_error_code` 与步骤级 `message_code`，无 message 正文、无 Worker 原始日志（`list_operation_steps` 文档明确不暴露原始日志） |
| 当前 `backend_sites` used/limit | **无法查询** — 47 个工具的正式目录中不存在只读配额查询入口；配额仅在写操作被拒时随 `sites_quota_exceeded` 返回 |
| deleting 资源是否计入用量（实测） | **无法实测** — 仅有平台文档 `references/limits.md` 的成文规则："Site usage includes created but unpublished sites and resources still being deleted." |
| 存储桶内对象清单 | **无法查询** — `management_available: false`，`list_storage_objects` 对两站均返回 `sites_request_failed` |
| provider 租户 / 后端资源物理 ID | **未提供** — 工具设计上不暴露 provider 身份、桶名或凭据 |
| 删除任务的 provider 侧子任务 ID | **未提供** |

---

## 2. 完整时间线（审计事件，全部为 UTC）

### 探针 A（`list_audit_events`，9 条，`pages.next_page = 0`）

| created_at | action | outcome | operation_id | before→after revision |
| --- | --- | --- | --- | --- |
| 2026-10-16T14:46:57.386489Z | `create` | committed | — | 0→1 |
| 2026-10-16T14:46:57.598989Z | `ensure_backend` | committed | — | 0→1 |
| 2026-10-16T14:46:57.683532Z | `create_deployment` | committed | — | 0→1 |
| 2026-10-16T14:46:58.327737Z | `complete_upload` | accepted | `01a1452e-3404-70a9-9924-ec1b78829a7c` | 1→2 |
| 2026-10-16T14:46:59.469495Z | `artifact_verified` | succeeded | `01a1452e-3404-70a9-9924-ec1b78829a7c` | 2→3 |
| 2026-10-16T14:47:31.196120Z | **`task_failed`** | **failed** | `01a1452e-3119-7c93-92ce-a2b30d505116`（后端分配） | 15→16 |
| 2026-10-16T16:47:23.690566Z | `reclaim_started` | committed | `01a1459c-7424-7e6f-b132-88435ad12b53` | 2→3 |
| 2026-10-16T16:47:23.692312Z | `delete_project` | accepted | `01a1459c-7424-7e6f-b132-88435ad12b53` | 1→2 |
| 2026-10-16T16:53:54.815089Z | **`task_failed`** | **failed** | `01a1459c-7424-7e6f-b132-88435ad12b53`（删除任务） | 32→33 |

后端分配失败发生在提交后 **33.6 秒**；删除任务从 `reclaim_started` 到 `task_failed` 历时 **6 分 31 秒**。

### 探针 B（`list_audit_events`，9 条，`pages.next_page = 0`）

| created_at | action | outcome | operation_id | before→after revision |
| --- | --- | --- | --- | --- |
| 2026-10-16T16:30:36.757126Z | `create` | committed | — | 0→1 |
| 2026-10-16T16:30:36.854519Z | `ensure_backend` | committed | — | 0→1 |
| 2026-10-16T16:30:36.945440Z | `create_deployment` | committed | — | 0→1 |
| 2026-10-16T16:30:37.586592Z | `complete_upload` | accepted | `01a1458d-19e8-7e29-98e9-9405892eec08` | 1→2 |
| 2026-10-16T16:30:38.668344Z | `artifact_verified` | succeeded | `01a1458d-19e8-7e29-98e9-9405892eec08` | 2→3 |
| 2026-10-16T16:31:11.293377Z | **`task_failed`** | **failed** | `01a1458d-1732-767e-b4b4-cd8ca9b53b54`（后端分配） | 15→16 |
| 2026-10-16T16:47:23.959714Z | `reclaim_started` | committed | `01a1459c-750f-77a9-9a59-7a0dea7f4eab` | 2→3 |
| 2026-10-16T16:47:23.973980Z | `delete_project` | accepted | `01a1459c-750f-77a9-9a59-7a0dea7f4eab` | 1→2 |
| 2026-10-16T16:53:54.821135Z | **`task_failed`** | **failed** | `01a1459c-750f-77a9-9a59-7a0dea7f4eab`（删除任务） | 32→33 |

两个删除任务的失败时刻相差 **6 毫秒**（16:53:54.815 / .821），指向同一个下游依赖同时不可用，而非两个独立资源的偶发故障。

> 说明：审计事件中的 `before/after_revision` 存在两套计数（项目级 1→2，以及 15→16 / 32→33）。本文件按平台原样记录，不作推断。

---

## 3. 删除任务步骤轨迹（`list_operation_steps`）

两个删除任务返回的步骤序列**完全一致**：

| sequence | phase | level | message_code |
| --- | --- | --- | --- |
| 1 | `configure_storage` | info | **`task_succeeded`** |
| 2 | `release_backend` | error | `provider_unavailable` |
| 3 | `release_backend` | error | `provider_unavailable` |
| 4 | `release_backend` | error | `provider_unavailable` |
| 5 | `release_backend` | error | `provider_unavailable` |
| 6 | `release_backend` | error | `provider_unavailable` |
| 7 | `release_backend` | error | `provider_unavailable` |
| 8 | `release_backend` | error | `provider_unavailable` |
| 9 | `release_backend` | error | `provider_unavailable` |
| 10 | `release_backend` | error | `provider_unavailable` |
| 11 | `release_backend` | error | `provider_unavailable` |

`next_after_sequence = 11`；以 `afterSequence=11` 再次查询返回 `{"steps":[]}`，确认**无后续步骤、无排程中的重试**。

读法：存储侧拆除**已成功**（sequence 1），流程推进到后端释放阶段后连续 10 次拿到 `provider_unavailable`，随即整个删除任务终态失败。项目因此永久停留在 `deleting`，后端记录停留在 `releasing`。

---

## 4. 已执行的恢复尝试与结果

### 4.1 本轮（2026-10-17T04:11Z – 04:13Z）

| # | 工具 | 目标 | 参数 | 返回 |
| --- | --- | --- | --- | --- |
| 1 | `release_backend` | 探针 A siteId `01a1452e-305b-7d35-b12f-bf4c9d0b0b57` | requestId `475e9d61-934e-4afc-a981-4f151aaa62a9`，expectedRevision `4`，confirm `true` | **`sites_request_failed`** |
| 2 | `release_backend` | 探针 B siteId `01a1458d-16cd-7071-a671-a6331e3e9e22` | requestId `5f4cb757-82a0-44cd-a063-d497e991be2a`，expectedRevision `4`，confirm `true` | **`sites_request_failed`** |
| 3 | `delete_project`（重新提交以重新触发回收） | 探针 A projectId `01a1452e-305b-704d-b859-36be78cb1ea6` | requestId `8486cc6f-ee62-45cf-ba00-56518aefbea7`，confirmDisplayName `WASM Probe`，expectedRevision `2`，confirm `true` | **`sites_site_not_ready`** |

`expectedRevision` 取自尝试前的实测读数：后端 revision 来自 `get_backend`（`4`），项目 revision 来自 `get_project`（`2`）。未使用任何猜测的隐藏接口、force 参数或未文档化操作。

### 4.2 副作用核查（三次尝试均无写入）

| 核查项 | 尝试前 | 尝试后 | 判定 |
| --- | --- | --- | --- |
| 探针 A 审计事件总数 | 9 | 9（无 `release_backend` / `delete_project` 新记录） | 未产生操作记录 |
| 探针 B 审计事件总数 | 9 | 9 | 未产生操作记录 |
| 探针 A project.revision / updated_at | `2` / `2026-10-16T16:47:23.671761Z` | `2` / `2026-10-16T16:47:23.671761Z` | 未变更 |
| 探针 A backend status / revision | `releasing` / `4` | `releasing` / `4` | 未变更 |
| 探针 A backend operation_id | `01a1452e-3119-…` | `01a1452e-3119-…`（仍指向原后端任务，未生成新任务） | 未变更 |

结论：`sites_request_failed` 与 `sites_site_not_ready` 均为 **API 边界的确定性拒绝**，请求未被受理为异步操作，不存在"结果未知"，无需按未知写入流程重放。三次尝试对云端状态零影响。

### 4.3 此前会话已记录的尝试（2026-10-16）

| 工具 | 目标 | requestId | 返回 |
| --- | --- | --- | --- |
| `ensure_backend` | 探针 A（database+functions+storage） | `724dfee4-4131-4484-bb60-9f057ab2ecad` | `sites_backend_not_ready`（后端 revision 未变，无新操作生成） |
| `ensure_backend` | 新建隔离验证站点 `01a14597-3003-7823-a93c-d3739096beda` | `e532f4de-c91d-4cfe-9d9a-73d02eed86ed` | `sites_quota_exceeded`，resource `backend_sites`，used `3`，limit `3` |

### 4.4 已成功的第三项删除（对照样本）

| 项目 | projectId / siteId | 删除操作 | 结果 |
| --- | --- | --- | --- |
| 宣传部协作台·原生隔离验证 | `01a14597-2fff-7c93-bb4e-a52c75296778` / `01a14597-3003-7823-a93c-d3739096beda` | `01a1459c-75f4-7e53-87ba-d4efc380a67e` | state **`succeeded`**，项目已从 `list_sites` 消失 |

该站点**没有后端**（`get_backend` 返回 `sites_unavailable`，即无后端记录），删除流程无需调用 provider，因此在同一时间窗内一次成功。这构成一组有效对照：**同一账号、同一时刻、同一删除流程，唯一差异是"是否存在需要 provider 拆除的后端资源"，结果分别是成功与永久卡死。**

该项目及其 actionId / projectId / siteId 已随删除失效，**不可复用**；后续隔离验证必须使用全新标识重建。

---

## 5. 配额现状

- **当前 used/limit：无法查询。** 正式工具目录（47 个）中不存在只读配额查询工具；配额数值仅在写操作被拒时随 `sites_quota_exceeded` 一并返回。要触发该检查就必须提交一次 `ensure_backend` 写操作，而这需要一个站点作为载体——唯一剩余站点是线上站点，明确不在本次操作范围内，故未执行。
- **最后一次实测：`used 3 / limit 3`**，resource `backend_sites`，来自 2026-10-16 约 16:44Z 对隔离验证站点的 `ensure_backend` 拒绝（该站点引导草稿创建于 16:41:38Z）。此为历史读数，**不代表当前值**。
- **deleting 资源是否计入用量：依据平台成文规则计入。** `sites-hosting/references/limits.md` 原文："Site usage includes created but unpublished sites and resources still being deleted."（站点用量包含已创建但未发布的站点，以及仍在删除中的资源。）该规则为文档依据，非本次实测。
- **不得作出的断言：** 不能因为两个项目已从 `list_sites` 消失就认定资源已拆除或名额已释放；也不能未经查询就断言仍为 3/3。当前唯一可确证的事实是：两个后端记录仍存在于 `releasing` 状态、其 database 为 `disabled`、删除任务已终态失败。

---

## 6. 对线上站点的影响范围（已核实：无影响）

线上站点 **宣传部协作台**（projectId `01a120b2-b1bb-7c04-be78-60afc3b59c27`，siteId `01a120b2-b1bd-7730-af4b-070ef90be1f5`）在本次全部操作中**仅被只读查询**（`list_sites` / `get_site` / `get_backend`），未提交任何写操作。

| 核查项 | 本轮操作前 | 本轮操作后 | 判定 |
| --- | --- | --- | --- |
| lifecycle | `active` | `active` | 一致 |
| governance_status | `normal` | `normal` | 一致 |
| access_mode | `selected` | `selected` | 一致 |
| runtime_version / policy_version | `55` / `3` | `55` / `3` | 一致 |
| active_release_id | `01a12160-a62a-7c65-881e-db996df6bf97` | `01a12160-a62a-7c65-881e-db996df6bf97` | 一致，发布版本未变 |
| host | `ustc-publicity-mt4n4e2k1na.qoder.zone` | 同 | 一致 |
| backend status / capabilities | `ready` / `[database, functions, storage]` | `ready` / `[database, functions, storage]` | 一致 |
| backend revision / operation_id | `28` / `01a120b2-d6b5-78c0-aa28-30ae208166b8` | `28` / 同 | 一致 |

数据库、存储、发布状态与本地绑定均未变动。本地根目录关联文件 `.宣传部协作台.qoder.site` 未被修改。

本地资产同样完好：源码、候选包 `release/ustc-publicity-sites-native-candidate.zip`（62 个登记文件哈希与 manifest 一致）、`wasm-probe/` 目录及其本地关联文件 `.WASM Probe.qoder.site` 全部保留。按工作边界要求，**未以删除本地 `.qoder.site` 文件作为云端删除完成的依据**——本地关联文件指向的是一个云端仍处于 `deleting` 的项目，两者状态不一致这一点已如实记录。

---

## 7. 可提交的官方报障正文

> 以下为可直接提交的正文。不含 token、cookie、密钥或预签名 URL（脱敏说明见第 8 节）。

**标题：** 站点删除任务在 release_backend 阶段因 provider_unavailable 终态失败，项目永久卡在 deleting，后端配额无法释放

**账号与租户标识（非机密，供定位）**

- owner_org_id：`59d12bc1-e084-5fa9-bcaf-74dabd906ac0`
- owner_user_id / actor_id：`01a0cbd1-62a0-7a0c-9511-5f8f1aed3f36`
- 区域：CN（`https://qoder.cn`）
- 客户端：Qoder Desktop 0.4.8，Sites MCP 工具目录 47 个工具

**问题摘要**

两个测试用站点项目已于 2026-10-16T16:47Z 提交删除并被受理（审计 `delete_project` outcome `accepted`，`reclaim_started` outcome `committed`）。删除任务在存储拆除成功后进入 `release_backend` 阶段，连续 10 次收到 `provider_unavailable`，于 2026-10-16T16:53:54Z 终态 `failed`（`committed: false`）。此后 11 小时以上无任何新增步骤或自动重试。两个项目现永久停留在 `project.status = deleting` / `site.lifecycle = deleting`，后端记录停留在 `status = releasing`（revision 4），既未拆除完成，也无法由用户侧重新驱动。

**受影响资源**

| 项目 | projectId | siteId | 删除任务 operationId | 后端任务 operationId |
| --- | --- | --- | --- | --- |
| WASM Probe | `01a1452e-305b-704d-b859-36be78cb1ea6` | `01a1452e-305b-7d35-b12f-bf4c9d0b0b57` | `01a1459c-7424-7e6f-b132-88435ad12b53` | `01a1452e-3119-7c93-92ce-a2b30d505116` |
| WASM Probe 2 | `01a1458d-16cb-7e3f-a82f-9461dbbf0378` | `01a1458d-16cd-7071-a671-a6331e3e9e22` | `01a1459c-750f-77a9-9a59-7a0dea7f4eab` | `01a1458d-1732-767e-b4b4-cd8ca9b53b54` |

两个站点均为 private、`active_release_id` 为空、`list_releases` 返回 0 条，即从未发布过任何内容；各自仅有一个 `ready` 状态的静态部署（1471 / 2373 字节）。删除不涉及任何用户数据或线上内容。

**核心异常一：后端从未成功分配，却仍占用配额并阻塞删除**

两个站点的 `ensure_backend` 任务在提交后约 34 秒即 `failed`（`provider_unavailable`，审计 `task_failed` 分别发生在 14:47:31.196Z 与 16:31:11.293Z）。当前实测：

- `get_backend` → `status: releasing`，`capabilities: []`
- `get_database` → `status: disabled`，`schema_version: "0"`，`schema_fingerprint: ""`，`snapshot_revision: "0"`，`last_operation_id: ""`

即 database / functions / storage 三项能力从未真正开出，数据库从未创建。但这条"空后端"记录仍占据 `backend_sites` 名额，并使删除流程无法完成。

**核心异常二：用户侧无任何可用恢复入口**

在 2026-10-17T04:11Z – 04:13Z 依据工具文档尝试了全部相关入口，均被 API 边界拒绝且未产生任何写入（审计事件数、项目 revision、后端 revision 与 operation_id 全部未变）：

1. `release_backend`（探针 A，requestId `475e9d61-934e-4afc-a981-4f151aaa62a9`，expectedRevision `4`，confirm `true`）→ `sites_request_failed`
2. `release_backend`（探针 B，requestId `5f4cb757-82a0-44cd-a063-d497e991be2a`，expectedRevision `4`，confirm `true`）→ `sites_request_failed`
3. `delete_project` 重新提交（探针 A，requestId `8486cc6f-ee62-45cf-ba00-56518aefbea7`，confirmDisplayName `WASM Probe`，expectedRevision `2`，confirm `true`）→ `sites_site_not_ready`

两个站点的返回完全一致，说明这是针对 `deleting` / `releasing` 状态的系统性拒绝，而非单个资源的偶发异常。工具目录中不存在其他适用于该状态的重试、恢复或资源协调入口。

**核心异常三：配额无法自证，且无只读查询手段**

- 2026-10-16 约 16:44Z，对另一新建站点执行 `ensure_backend` 返回 `sites_quota_exceeded`，resource `backend_sites`，`used 3 / limit 3`。三个占用者为上述两个探针（后端分配失败）与一个正常运行站点。
- 换言之，**两个从未成功开出任何能力的失败后端，占满了 3 个名额中的 2 个**。
- 工具目录不提供只读配额查询，用户无法在不做写操作的前提下确认名额是否已随删除释放。

**有效对照样本**

同一账号在 2026-10-16T16:47Z 同时提交了第三个项目的删除：

- 宣传部协作台·原生隔离验证，projectId `01a14597-2fff-7c93-bb4e-a52c75296778`，siteId `01a14597-3003-7823-a93c-d3739096beda`
- 删除操作 `01a1459c-75f4-7e53-87ba-d4efc380a67e` → state `succeeded`，项目已消失

该站点没有后端记录（`get_backend` 返回 `sites_unavailable`），删除流程无需调用 provider，因此一次成功。三次删除的唯一差异是"是否存在需要 provider 拆除的后端"，结果分别为成功、失败、失败。两个失败任务的 `task_failed` 时刻相差仅 6 毫秒（16:53:54.815 / .821），指向同一下游依赖同时不可用。

**步骤轨迹原文（两个删除任务完全一致）**

```
sequence 1  phase=configure_storage  level=info   message_code=task_succeeded
sequence 2  phase=release_backend    level=error  message_code=provider_unavailable
sequence 3  phase=release_backend    level=error  message_code=provider_unavailable
sequence 4  phase=release_backend    level=error  message_code=provider_unavailable
sequence 5  phase=release_backend    level=error  message_code=provider_unavailable
sequence 6  phase=release_backend    level=error  message_code=provider_unavailable
sequence 7  phase=release_backend    level=error  message_code=provider_unavailable
sequence 8  phase=release_backend    level=error  message_code=provider_unavailable
sequence 9  phase=release_backend    level=error  message_code=provider_unavailable
sequence 10 phase=release_backend    level=error  message_code=provider_unavailable
sequence 11 phase=release_backend    level=error  message_code=provider_unavailable
next_after_sequence=11   （以 afterSequence=11 查询返回 steps: []）
```

**对现有线上站点的影响范围**

正常运行站点 宣传部协作台（projectId `01a120b2-b1bb-7c04-be78-60afc3b59c27`，siteId `01a120b2-b1bd-7730-af4b-070ef90be1f5`，host `ustc-publicity-mt4n4e2k1na.qoder.zone`）在整个过程中仅被只读查询，未提交任何写操作。实测保持：`lifecycle active`、`active_release_id 01a12160-a62a-7c65-881e-db996df6bf97`、`runtime_version 55`、`policy_version 3`、`backend ready` 且 capabilities 为 `[database, functions, storage]`、backend revision `28`。**无影响。**

但该站点是账号内唯一后端就绪的站点，配额被两个空后端占满导致无法为任何新站点开通数据库与函数，已实际阻塞一项进行中的迁移验证工作。

**请求平台处理事项**

1. 检查后端供应与拆除服务（provider）在 2026-10-16T14:47Z 起至 2026-10-17T04:13Z 期间的可用性，确认 `provider_unavailable` 的根因与当前是否已恢复。
2. 对上述两个卡在 `deleting` 的项目重新调度资源回收任务，使其从 `releasing` 推进到终态并完成项目删除。相关任务 ID：删除操作 `01a1459c-7424-7e6f-b132-88435ad12b53`、`01a1459c-750f-77a9-9a59-7a0dea7f4eab`；后端操作 `01a1452e-3119-7c93-92ce-a2b30d505116`、`01a1458d-1732-767e-b4b4-cd8ca9b53b54`。
3. 核对删除完成后的 `backend_sites` 配额一致性：确认这两个"从未成功分配任何能力"的后端记录被释放，名额计数从 3 降至 1。
4. 说明为何 `ensure_backend` 分配失败（database 始终 `disabled`、capabilities 始终为空）的后端记录仍计入 `backend_sites` 配额——若为设计行为，请提供用户侧释放该记录的支持路径。
5. 说明 `deleting` 状态下 `release_backend` 返回 `sites_request_failed`、`delete_project` 返回 `sites_site_not_ready` 是否为预期行为；若预期，请提供该状态下的官方恢复入口，否则用户无任何自助手段。
6. 建议提供只读的配额查询能力，使用户无需提交写操作即可确认 used/limit。

---

## 8. 脱敏说明

- `list_sites` 的返回中包含线上站点封面图的 OSS 预签名 URL，携带 `x-oss-credential`、`x-oss-signature`、`x-oss-expires` 等认证参数。**该 URL 已从本文件全部剔除，禁止外发或粘贴到任何工单。**
- 本文件不含 token、cookie、密码、API Key、数据库连接串（Sites 工具本身也不返回连接串、租户凭据或业务行数据）。
- 保留的 `owner_org_id` / `owner_user_id` / `actor_id` 为账号与租户定位所需的非机密标识符，平台处理报障时需要；如需对外公开本文，应先移除这三项。
- 步骤轨迹与审计事件均为工具返回的安全进度码与元数据，不含 Worker 原始日志。

---

## 9. 交接结论

**名额未释放，不得报告已释放。** 判定依据：本次要求同时满足"两个删除任务成功结束"与"实际资源用量已更新"两项才可报告释放，而实测为——删除任务两项均 `failed`（非 succeeded），资源用量无法查询。两项条件均不成立。

**阻塞环节（精确定位）**

删除流程的 `release_backend` 阶段调用下游 provider 失败（`provider_unavailable`），平台自动重试 10 次后放弃并将任务置为终态 `failed`，不再排程。项目因此永久停留在 `deleting`、后端停留在 `releasing`。用户侧两个文档化入口（`release_backend`、重新提交 `delete_project`）对该状态均返回确定性拒绝，**无自助恢复路径**。

**需平台处理的事项**

见第 7 节"请求平台处理事项"1–6 项。核心是：恢复 provider、重新调度这两个项目的资源回收、回收后核对配额一致性。

**下一次应查询的任务 ID（按优先级）**

1. `01a1459c-7424-7e6f-b132-88435ad12b53` — 探针 A 删除任务（`get_operation` + `list_operation_steps`，看是否出现 sequence ≥ 12 的新步骤）
2. `01a1459c-750f-77a9-9a59-7a0dea7f4eab` — 探针 B 删除任务（同上）
3. `01a1452e-3119-7c93-92ce-a2b30d505116` — 探针 A 后端任务
4. `01a1458d-1732-767e-b4b4-cd8ca9b53b54` — 探针 B 后端任务

配套只读核查（全部无副作用，可安全重复执行）：

- `get_project` × 2 → 期望 `status` 从 `deleting` 变为消失或终态；记录 revision 是否 > 2
- `get_backend` × 2 → 期望 `status` 从 `releasing` 变为消失；当前 `sites_unavailable` 即代表后端记录已清除
- `list_audit_events` × 2 → 期望出现新的 `reclaim_*` 或 `task_succeeded` 事件（当前各 9 条）
- `list_sites` → 期望两个探针彻底不再返回（当前已不返回，但**这不等于资源已拆除**）
- 配额确认：只有在需要一个新站点时，通过 `ensure_backend` 的返回间接读取；不再为此单独新建草稿试探

**本次未做且明确不做的事**

- 未发布候选包，未迁移任何线上数据
- 未重建隔离站点（按边界要求）
- 未对线上站点 宣传部协作台 执行任何写操作
- 未删除或修改任何本地源码、候选包、关联文件（含 `wasm-probe/.WASM Probe.qoder.site`）
- 未通过删除线上站点释放配额，未反复新建草稿试探配额
- 未自行向外发送报障材料（仅生成，见第 7 节）

**恢复后的续做顺序**

平台确认两个探针项目终态消失、且 `backend_sites` 用量下降后，再另行进行全新隔离站点的创建与完整候选包验证：全新 actionId 重建引导草稿 → `ensure_backend(database+functions+storage)` → 读 `get_database` 真实 version/fingerprint → 用 `release/native-candidate/platform-schema.sql` 追加五表与索引及完整策略 → 同一 projectId + 新 actionId 准备完整包（webDirectory `dist`、functionDirectory `functions`、databaseAccess `read_write`、requiredSchemaVersion 填实际版本）→ 发布 → 在 Sites Settings 配置 Secret 值（新站必需 `NATIVE_INITIALIZE_EMPTY=true`，否则入口按设计返回 503）。

现有本地测试（283 项单测、49 项浏览器流程、13 项模型流程、Deno 2.9.6 全拒绝权限沙箱）**不能替代真实 Qoder 平台验证**；WASM、HTTPS/DNS、网关与内存/CPU/时限仍待真实探针实测。禁止直接覆盖线上站点。

## 2026-10-24 复核与报障提交

只读复核：两个探针项目仍为 `project.status = deleting` / `site.lifecycle = deleting`，后端 `status = releasing`，自 2026-10-16T16:53Z 终态失败后无变化；`list_sites` 仍只显示线上正式站点。用户侧重试入口仍不可用（此前实测 `release_backend` → `sites_request_failed`，重新 `delete_project` → `sites_site_not_ready`）。

已通过 Qoder Desktop 主窗口右下角“问题反馈”（`Ctrl+Alt+F`）提交报障，正文包含两个项目的 projectId/siteId、删除任务 ID、`ensure_backend` 操作 ID、错误码与复现时间，并移除了自动截图；联系邮箱沿用账号邮箱。

- 反馈编号：`c6a7f25a-8aac-40ea-bcfc-0940dc13792e`
- 提交时间：2026-10-24T10:05Z 左右（界面提示“反馈已发送”）
- 报障正文副本：`.audit/sites-quota-feedback-20261024.txt`
- 平台回复前不再重复提交，也不以删除/释放操作试探配额。

提交过程中发现：Agent 正在执行时反馈弹窗会被禁用或重渲染关闭，`set_value` 后弹窗可能立即卸载；需等本轮结束、应用空闲后再操作，且填入正文后应直接触发发送。
