# Qoder Sites 报障正文

**标题：两个测试站点删除任务在 release_backend 阶段失败，项目仍为 deleting，请协助恢复回收并核对配额**

## 环境与查询时间

- 区域：CN（qoder.cn）
- 客户端：Qoder Desktop 0.4.8；本轮 Sites MCP 操作目录含 47 个工具。
- 本轮查询：2026-10-17 12:05–12:13（北京时间，UTC+08:00），对应 04:05–04:13 UTC。
- 以下状态均为该时间窗的查询记录，不代表提交工单时已再次查询。

## 问题与受影响资源

两个测试项目此前已授权删除。删除任务已进入 `failed`（`committed: false`），项目仍为 `deleting`，后端仍为 `releasing`（revision 4）。本轮尝试的文档化入口未能恢复回收流程，目前阻塞新隔离站点的验证工作。

| 项目 | projectId | siteId |
| --- | --- | --- |
| WASM Probe | `01a1452e-305b-704d-b859-36be78cb1ea6` | `01a1452e-305b-7d35-b12f-bf4c9d0b0b57` |
| WASM Probe 2 | `01a1458d-16cb-7e3f-a82f-9461dbbf0378` | `01a1458d-16cd-7071-a671-a6331e3e9e22` |

| 项目 | 删除任务 operationId | 原后端任务 operationId |
| --- | --- | --- |
| WASM Probe | `01a1459c-7424-7e6f-b132-88435ad12b53` | `01a1452e-3119-7c93-92ce-a2b30d505116` |
| WASM Probe 2 | `01a1459c-750f-77a9-9a59-7a0dea7f4eab` | `01a1458d-1732-767e-b4b4-cd8ca9b53b54` |

## 已取得的证据

1. 两个删除任务于 2026-10-16 16:47 UTC 左右受理，于 16:53:54 UTC 失败。两者步骤均为：

   ```text
   sequence 1     phase=configure_storage  level=info   message_code=task_succeeded
   sequence 2–11  phase=release_backend    level=error  message_code=provider_unavailable
   ```

   本轮以 `afterSequence=11` 查询均返回空步骤数组。这说明查询时没有新增步骤；平台内部是否另有排程，需要平台确认。

2. 原 `ensure_backend` 任务也曾在提交后约 34 秒以 `provider_unavailable` 失败。本轮 `get_backend.capabilities` 为 `[]`；`get_database` 为 `disabled`，`schema_version` 为 `0`。这些是控制面可见状态，无法据此排除 provider 侧部分创建或遗留资源，请协助核实实际资源。

3. 本轮恢复尝试及请求标识：

   | 操作 | 目标 | requestId | expectedRevision | 返回 |
   | --- | --- | --- | --- | --- |
   | release_backend | WASM Probe | `475e9d61-934e-4afc-a981-4f151aaa62a9` | 4 | sites_request_failed |
   | release_backend | WASM Probe 2 | `5f4cb757-82a0-44cd-a063-d497e991be2a` | 4 | sites_request_failed |
   | delete_project | WASM Probe | `8486cc6f-ee62-45cf-ba00-56518aefbea7` | 2 | sites_site_not_ready |

   随后查询未观察到新增审计事件、项目 revision 或后端 revision 的变化，也未观察到新的关联操作。用户侧不能仅凭这些读数证明底层零写入，亦无法确定通用错误 `sites_request_failed` 的具体失败层，请根据上述 requestId 核查。

4. 存储管理不可用，`list_storage_objects` 返回 `sites_request_failed`，未能列举对象。`configure_storage` 步骤成功不等于已独立核实所有底层存储资源清空。

5. 配额最后一次实测为 **2026-10-16 约 16:44 UTC**：另一隔离站点执行 `ensure_backend` 返回 `sites_quota_exceeded`，`resource=backend_sites`，`used=3`、`limit=3`。当前操作目录未找到只读配额查询入口，因此**当前 used/limit、是否已经回收均未确认**。

6. 同时删除的另一个无后端测试草稿已成功删除，可供对照排查。该差异和两次相同错误提示问题与后端回收有关，但不足以确定底层根因或认定为全平台故障。

## 请求平台协助

1. 根据上述任务 ID、requestId 和时间，检查 `provider_unavailable` 以及 `sites_request_failed` 的实际根因，并确认是否存在 provider 侧遗留资源。
2. 恢复这两个已授权删除的测试项目的回收流程；若产生新任务，请提供新 operationId 及与原任务的关联。
3. 核实删除完成后的当前 `backend_sites` 用量与上限，确认不存在遗留占用。请提供实际数值，而非仅确认项目已从列表消失。
4. 说明 `deleting/releasing` 状态下用户应使用的官方恢复入口；如需平台权限处理，请直接协助处理上述两个测试项目。

## 保护范围与完成标准

正常线上站点“宣传部协作台”（siteId `01a120b2-b1bd-7730-af4b-070ef90be1f5`）不在本次删除与恢复操作范围内，请保留其数据库、存储、发布和绑定。本轮仅对其进行只读查询，所列发布与后端元数据前后一致；未据此宣称已完成全面业务可用性测试。

请以“两个目标项目的资源回收已完成，并提供当前配额核实结果”为完成依据。用户侧目前未继续新建站点试探配额，也未对正常线上站点执行写操作。

---

整理依据：本地 `sites-backend-release-blocked-20261017.md` 中的 Qoder 查询记录。本文件仅整理报障事实与请求，未再次调用云端接口，未向外发送。未包含 token、cookie、密钥或预签名 URL。
