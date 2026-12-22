# 空库覆盖线上站点的阻塞记录：候选包 schema 未通过真实迁移校验器

记录时间：**2026-10-18T07:26Z – 07:40Z**（UTC）；本地时间区 **UTC+08:00**（15:26 – 15:40）
目标站点：**宣传部协作台**（线上运行中）
projectId `01a120b2-b1bb-7c04-be78-60afc3b59c27` / siteId `01a120b2-b1bd-7730-af4b-070ef90be1f5`
授权范围：用户明确选择"数据不要了，空库覆盖"（`NATIVE_INITIALIZE_EMPTY=true` 路线）
本次结果：**未发布、未应用任何迁移、未改动线上站点的任何运行状态**

---

## 1. 结论

空库覆盖在第一步就被卡住：`create_database_migration` 无法为候选包的五张表创建迁移计划，平台返回 `sites_migration_rejected` / `validation_reason: unsupported_ddl`，且**不指出是哪条语句、哪个列**。

没有这五张表，原生 Function 就没有任何可读写的数据结构，`prepare_site` 也无法声明 `requiredSchemaVersion: 9`，因此**整条切换路径在迁移这一步中断**。

---

## 2. 已执行的动作与结果

| # | 动作 | 参数要点 | 结果 |
| --- | --- | --- | --- |
| 1 | `refresh_database` | requestId `fc0ae7f3-7773-4cd2-930f-7e3b77e31fe8` | **succeeded**（op `01a14de6-b5fb-7478-a306-4445afa1fdde`），catalog `snapshot_revision` 4→5，`stale` true→false |
| 2 | `create_database_migration` | 行内 `PRIMARY KEY`，策略不含 `owner_column` | `sites_migration_rejected` / `unsupported_ddl` |
| 3 | `create_database_migration` | 同上 + 策略加 `owner_column: ""` | `sites_invalid_request`（输入层就被拒，未进入 DDL 校验） |
| 4 | `create_database_migration` | 改为服务端规范形式：表级 `PRIMARY KEY (id)` + `USING btree` | `sites_migration_rejected` / `unsupported_ddl` |
| 5 | `create_database_migration` | 在 4 的基础上把 `revision bigint` 降级为 `integer` | `sites_migration_rejected` / `unsupported_ddl` |

requestId 分别为 `14d12244-2353-4d83-8dc1-02d08e8f0506`、`57e025ee-8f5b-4e88-ba00-d230af7442f4`、`769925c0-6b7b-4b28-a0b5-51d9dac61ecb`、`20aef984-d764-4726-99f2-ff0cb14f2715`；clientMigrationId 相应为 `9c943eeb-…`、`9e9be921-…`、`57a55334-…`、`0e6ad950-…`。

**无残留：** 四次拒绝均未生成迁移计划，`list_database_migrations` 仍为 `total_size: 16`（8 条 applied + 8 条 2026-10-09 遗留的 validated 测试计划）。按工具 hint 要求，未继续试探性提交。

---

## 3. 线上站点未受影响（逐项核实）

| 项 | 值（本次全部操作后） |
| --- | --- |
| lifecycle | `active` |
| governance_status | `normal` |
| access_mode | `selected` |
| runtime_version / policy_version | `55` / `3` |
| active_release_id | `01a12160-a62a-7c65-881e-db996df6bf97`（未变） |
| database schema_version / fingerprint | `8` / `87b0ae535ebe34f15b885e07c472ecd45e44df8647caaa1d221177ec3a9e5669`（未变） |
| database snapshot_revision / stale | `5` / `false`（仅结构快照刷新，非 schema 变更） |
| Function | `app`，`is_active: true`，`publication_status: published`，`required_schema_version: "8"`（未变） |

本次对线上站点只执行了两类写操作：一次 `refresh_database`（只刷新结构目录快照，不动 schema、不动业务行），以及四次**被拒绝因而未生效**的迁移计划创建。没有发布、没有迁移、没有 Secret 变更。

---

## 4. 已证实可用的 DDL 构造（取自本站 5 次成功应用的迁移原始 SQL）

通过 `get_database_migration(includeSql: true)` 读取 v2/v4/v5/v6/v8 五次**已成功应用**的迁移，确认以下构造在校验器 `sites-pg17-ddl-v3` 下均可通过：

- `CREATE TABLE app.<名> (...)` —— **必须带 `app.` 前缀**
- 表级主键：`PRIMARY KEY (id)`、`PRIMARY KEY (username)`、复合 `PRIMARY KEY (showcase_entry_id, attachment_id)`
- **text 主键可用**：v2 的 `credentials (username text NOT NULL, ..., PRIMARY KEY (username))`、`workspace_settings (setting_key text NOT NULL, ..., PRIMARY KEY (setting_key))`
- 类型：`uuid`、`text`、`integer`、`timestamptz`、`jsonb`（`sources_json jsonb NOT NULL`）、`boolean`（`transfer_role boolean NOT NULL`）
- 可空列：直接省略 `NOT NULL`（`comment text`、`task_id uuid`、`responded_at timestamptz`、`conversation_id uuid`）
- 索引：`CREATE INDEX <不加限定的名> ON app.<表> USING btree (<列>)`，复合索引可用（`(user_id, updated_at, id)`、`(task_id, created_at, id)`）
- 单条迁移可含 5 表 + 8 索引（v5 实测），列数 11（v1 `users` 实测）

**`bigint` 在五次成功迁移中从未出现**，但把 `revision bigint` 改成 `integer` 后仍被拒，故 bigint 不是（唯一）原因。

访问策略形状已确认：`{table, principal: "anonymous", actions: ["select","insert","update","delete"], template: "public"}`，**不能带 `owner_column`**（带空串会在输入层被判 `sites_invalid_request`；`owner_column: ""` 只出现在服务端归一化后的存储记录里）。本站全部 8 次成功迁移都用这一形状。

---

## 5. 尚未定位的嫌疑构造

排除法之后，我的 SQL 中**未在历史成功迁移里出现过**的构造只剩：

1. **列名**：`position`、`sequence`、`data`、`bytes`、`error`、`files`、`images`、`revision`、`snapshot_id`、`snapshot_chunks`、`snapshot_sha256`、`snapshot_codec`、`lease_token`、`lease_expires`、`workspace_id`、`relay_id`、`content_type`、`started`、`done`、`expires_at`
   - 其中 `position`、`sequence` 在 PostgreSQL 中属关键字类别（非保留 / 不可作函数或类型名），最可疑
   - 旁证：2026-10-09 有一条遗留的 validated 测试计划名为 `v001-test-users-position`（"Test position column"），其列名用的是 `position_title` 而非 `position`
2. **可空 `integer`**：`status integer`（历史可空列只出现过 text / uuid / timestamptz）
3. **表名前缀 `publicity_`**：本站历史表名均无此前缀，是否存在命名规则未知
4. **`user_id` 用 `text`**：历史 `user_id` 一律为 `uuid`

`unsupported_ddl` 是笼统码，不返回语句序号、表名或列名，因此无法从返回信息直接定位。

---

## 6. 三项改变判断的发现

### 6.1 候选包的 `platform-schema.sql` 不符合真实校验器（本地预检无效）

[release/native-candidate/platform-schema.sql](../release/native-candidate/platform-schema.sql) 使用行内 `PRIMARY KEY`、不带 `app.` 前缀、索引不带 `USING btree`。项目记录称它"预检符合受限 DDL"，但那次预检对照的是**文档规则**，不是真实校验器。实测证明：即使改写成服务端自己产出的规范形式（表级主键 + `USING btree` + `app.` 前缀），仍被拒。

**这是候选包的一个真实缺陷，且是本地 283 项测试、49 项浏览器流程、Deno 沙箱都无法发现的**——因为本地模拟平台不会执行 Qoder 的 DDL 校验器。属于"只有真实平台才能暴露"的问题，正是隔离验证环节要抓的东西。

### 6.2 回滚其实能把数据找回来（此前判断偏保守）

追加迁移只新增五张 `publicity_native_*` 表，**完全不触碰 v8 业务表**（`users`、`credentials`、`tasks`、`slots`、`claims`、`submissions`、`attachments`、`notifications`、`assistant_*` 等）。原生代码也只引用 `publicity_native_*`（grep 全量确认）。

因此若发布原生版后不满意，重新发布旧 Function 即可恢复对全部旧数据的访问——"数据不要了"在代码层面**是可逆的**。

**唯一未验证的支点**：旧 Function 声明 `required_schema_version: "8"`，追加迁移后 schema 变为 9，平台是否仍允许发布/回滚到该 Function 未知。旧边缘包源码保留在 [.audit/functions](../.audit/functions)（含 `index.ts`、`handler.mjs`、`adapter.mjs`、`auth.mjs`、`lib.mjs`、`permissions.mjs`、`routes/`），必要时可把声明改为 9 重新准备。

### 6.3 线上站点当前没有任何 Secret

`list_secrets` 返回 `[]`，旧 Function 的 `required_secret_names` 也是 `[]`。原生入口需要用户在 Desktop 的 Sites Settings 中**全部新建**：

| Secret | 要求 | 缺失后果 |
| --- | --- | --- |
| `SETUP_CODE` | ≥32 字符随机 | [entry.mjs:42-47](../functions/native/entry.mjs#L42-L47) 抛错，Function 起不来 |
| `INVITE_CODE` | ≥16 字符 | 同上 |
| `ASSISTANT_CREDENTIAL_KEY` | ≥32 字符 | 同上 |
| `PUBLIC_ORIGINS` | HTTPS 来源列表 | [entry.mjs:19](../functions/native/entry.mjs#L19) 抛"必须为 HTTPS 站点地址" |
| `NATIVE_INITIALIZE_EMPTY` | 空库上线必须设为 `true` | [runtime.mjs:29-32](../functions/native/runtime.mjs#L29-L32) 抛"尚未导入原工作区数据"，返回 503 |
| `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` | 可选共享模型 | 仅共享模型不可用 |
| `ASSISTANT_ALLOWED_HOSTS` / `ASSISTANT_BROWSER_ORIGINS` | 可选白名单 | 走默认学校 API 来源 |

工具目录中**没有写入 Secret 值的能力**，这一步只能由用户在设置界面完成，且必须在发布之前完成，否则 Function 启动即失败、整站不可用。

### 6.4 数据库控制面是健康的

`refresh_database` 一次成功。说明 `provider_unavailable` 故障**只影响后端资源的分配与拆除**，不影响数据库结构管理。这对后续判断"发布 Function 会不会也卡住"有参考价值，但发布链路是否需要 provider 仍未验证。

---

## 7. 安全注意事项（发布前必须明确接受）

五张新表拟采用与本站现有全部表一致的策略：`principal: anonymous` + `template: public` + `select/insert/update/delete` 全动作。

原生架构把**整个业务库压缩成快照分片存进 `publicity_native_snapshots.data`**，其中包含账号、口令散列、加密后的个人模型 Key、附件清单。这意味着一旦授予 anonymous/public 全动作，这些内容的隔离**完全依赖**：

1. Function 内部的权限校验代码；
2. 平台"数据库访问限流到同源 `/rest/v1`"这一未实测的边界。

[ARCHITECTURE.md](../ARCHITECTURE.md) 自己写明："平台报告的策略 anonymous/public 依赖 Function 校验，必须实测网关、实例隔离及 REST/Storage 访问，不能把本地模拟当作安全证明。"该实测至今未完成（探针站点因后端供应故障从未发布成功）。

按 `database-migration.md` 的要求，把私有数据设计转成 anonymous+public CRUD **需要用户针对本站点、本授权范围明确接受**，早先的批准不自动延续。空库初始化时表内尚无真实数据，但用户一旦开始使用就会写入真实账号与附件。

---

## 8. 下一步选项

**选项 A：有界二分定位（建议）**
`create_database_migration` 只创建不可变计划、不应用，因此是**非破坏性**的（本站已存在 8 条从未应用的 validated 测试计划）。用二分法定位被拒构造：先只提交 `publicity_native_objects` 单表（结构与本站成功的 `credentials` 完全同形）→ 若通过则逐表加入，最多约 3–4 次即可锁定；若单表就被拒，则问题在表名前缀或策略等系统性因素。定位后可改写列名（如 `position`→`position_no`、`sequence`→`seq_no`）并同步修改原生代码与候选包。

**选项 B：先报障，等平台回复**
把第 5 节的嫌疑清单和 `unsupported_ddl` 缺少语句级诊断这一问题，并入 [sites-backend-release-blocked-20261017.md](sites-backend-release-blocked-20261017.md) 的报障材料一起提交，请求平台提供具体不支持的构造。

**选项 C：改设计避开可疑构造**
不等定位结果，直接把五张表的所有列名改成保守命名（避开 `position`/`sequence`/`data`/`error`/`status`/`bytes` 等），`user_id` 保持 text，`revision` 用 integer，同时修改 `functions/native/` 中所有引用处并重新构建候选包、重跑全套本地校验。工作量最大但一次到位。

---

## 9. 本次未做的事

- 未发布任何版本，线上仍是旧架构 v8（release `01a12160-a62a-7c65-881e-db996df6bf97`）
- 未应用任何迁移，schema 仍为 8
- 未创建或修改任何 Secret
- 未改动本地源码、候选包、`.qoder.site` 关联文件
- 未触碰旧 v8 业务表的任何数据
- 未在工具明确要求停止后继续试探性提交迁移计划

---

## 10. 更新（2026-10-18T07:40Z – 08:05Z）：二分定位完成，根因已确定

用户授权"有界二分定位"后执行。`create_database_migration` 只创建不可变计划、不应用，因此全过程对线上库零影响。

| 尝试 | 内容 | 结果 |
| --- | --- | --- |
| A | 仅 `publicity_native_objects` 单表（与本站成功的 `credentials` 同形） | **validated** |
| B | A + objects 索引 + `snapshots` 表（原名 `position`/`data`）+ 复合索引 | `unsupported_ddl` |
| C | B 但 `position`→`position_no`、`data`→`payload` | **validated** |
| D | B 但仅 `position`→`position_no`，保留 `data` | **validated** |
| E | 完整五表，用引号写法 `"position"`，其余保持候选包原样 | `unsupported_ddl` |
| F | 完整五表，`position`→`position_no` 且 `sequence`→`seq_no` | **validated** |
| G | 完整五表，仅 `position`→`position_no`，保留 `sequence` | **validated** |

### 结论

1. **唯一的元凶是列名 `position`。** `sequence`、`data`、`bytes`、`error`、`status`、`content_type`、`files`、`images`、`revision`、`lease_token` 等全部无罪。
2. **引号标识符 `"position"` 不被校验器接受**（尝试 E），所以无法靠引号绕过，只能改名。
3. **`bigint` 无罪**（G 的 `workspaces.revision bigint` 通过）。第 5 节对 bigint 的怀疑可以撤销；此前把 bigint 改成 integer 的那次失败，真凶也是 `position`。
4. **索引、`app.` 前缀、`publicity_` 表名前缀、text 主键、复合主键、复合索引、可空 integer、`user_id` 用 text** 全部通过。第 5 节列的 4 项嫌疑中，只有列名一项成立。
5. `sites-pg17-ddl-v3` 对 `position` 报的是笼统 `unsupported_ddl`，**不指出表名或列名**。`position` 在 PostgreSQL 中属"非保留（不可作函数或类型名）"关键字，推测校验器的解析器不接受它作裸列标识符。旁证与 2026-10-09 遗留计划 `v001-test-users-position` 把列命名为 `position_title` 而非 `position` 一致。

### 最终可用的迁移计划（尝试 G，**唯一应被应用的计划**）

| 字段 | 值 |
| --- | --- |
| migration_id | `01a14df3-fe83-75b0-9483-023ff8933467` |
| client_migration_id | `e4f23973-b81a-4e14-a7ff-f6efb6ae4697` |
| requestId | `d880351c-9373-437f-a6a4-4c135f9f77e7` |
| state | `validated`（**未应用**） |
| revision | `1` |
| sql_sha256 | `9cd1cece0e843e7f82c45ccda0738f1ab3a4832e14032678210004242247dfe6` |
| expected_schema_version → target | `8` → `9` |
| expected_schema_fingerprint | `87b0ae535ebe34f15b885e07c472ecd45e44df8647caaa1d221177ec3a9e5669` |
| 对象 | 5 表 + 3 索引，5 条 anonymous/public 全动作策略 |
| 与候选包 `platform-schema.sql` 的唯一差异 | `publicity_native_snapshots.position` → `position_no`（含索引 `publicity_native_snapshot_lookup` 的第二列） |

**本次产生的其余 validated 计划一律不得应用**（均为局部方案）：A `01a14df0-710d-7d27-af23-32334d789e68`、C `01a14df1-3f2e-796c-8735-6abece0914e1`、D `01a14df1-8999-7189-9e2b-eddc59c89eaa`、F `01a14df3-6ab4-73ad-9986-2ad09dc4aade`。加上本站 2026-10-09 遗留的 8 条 validated 测试计划，`list_database_migrations` 现应有 21 条记录、其中 8 条 applied。这些未应用的计划不影响 schema，但核对时必须认准上面的 migration_id。

### 需要的代码改动（范围已实测确认）

只有 `publicity_native_snapshots.position` 一个列名要改，引用点集中在**一个源文件的 4 处**：

- [functions/native/platform-store.mjs:75](../functions/native/platform-store.mjs#L75) `.select('position,data')`
- [functions/native/platform-store.mjs:77](../functions/native/platform-store.mjs#L77) `.order('position')`
- [functions/native/platform-store.mjs:83](../functions/native/platform-store.mjs#L83) `row.position !== index`
- [functions/native/platform-store.mjs:179](../functions/native/platform-store.mjs#L179) `position: index,`

连带需要同步的文件（引用 `publicity_native_snapshots` 的源文件，已排除生成物）：`functions/native/schema.sql`、`scripts/prepare-native-import.mjs`、`test/native-import.test.mjs`、`test/native-runtime.test.mjs`、`test/native-state.test.mjs`，以及候选包内的 `platform-schema.sql`。改完必须重建 `native-app.mjs`（16.7 MiB 生成物）并重跑全套本地校验，候选包 62 个文件的哈希与 `release/manifest.json` 会全部变化。

`functions/native/browser-relay.mjs` 中十余处 `sequence` 引用**不需要改动**（尝试 G 已证明 `sequence` 可用），这一点很关键——那是租约与序号栅栏的并发敏感代码。

注意 `.audit/functions/routes/*.mjs` 里出现的 `position:job_title` 是旧架构对 `users` 表的 PostgREST 选择别名，与本次无关，不得改动。

### 尚未获得的前置条件

1. **anonymous/public 全动作授权的明确接受**（见第 7 节）。按 `database-migration.md`，私有数据转 anonymous+public CRUD 必须针对本站点、本授权范围单独确认，早先批准不自动延续。**在获得该确认前，计划 G 保持未应用状态。**
2. **Secret 值配置**（见第 6.3 节），必须在发布之前由用户在 Sites Settings 完成。
3. 旧 Function 声明 `required_schema_version: "8"`，schema 升到 9 后能否回滚仍未验证（见第 6.2 节）。

---

## 11. 更新（2026-10-18T07:47Z – 07:52Z）：改名已完成并全量重验

按第 10 节结论执行了 `position` → `position_no` 改名。**仅改平台表列名，未触碰任何业务逻辑。**

### 实际改动（4 个文件，8 处）

| 文件 | 改动 |
| --- | --- |
| [functions/native/schema.sql](../functions/native/schema.sql) | 整文件重写为校验器实际接受的规范形式（`app.` 前缀、表级 `PRIMARY KEY`、`USING btree`），`position` → `position_no`，并加注说明为何不能用 `position`／`"position"` |
| [functions/native/platform-store.mjs](../functions/native/platform-store.mjs) | `.select('position,data')`、`.order('position')`、`row.position !== index`、`position: index` 共 4 处 |
| [scripts/prepare-native-import.mjs](../scripts/prepare-native-import.mjs) | 快照行字段 `position,` → `position_no: position,`（局部变量名保留） |
| `release/native-candidate/**`、`release/*.zip`、`release/manifest.json` | 由 `npm run build:site` 重新生成 |

**确认未改动的：** `functions/native/browser-relay.mjs` 中十余处 `sequence`（并发租约/序号栅栏，计划 G 已证明 `sequence` 可用）；`functions/native/garbage.mjs` 的 `native_gc_cursor.position`、`functions/native/fs.mjs` 的局部变量 `position`、`test/**` 中 `users.position`（岗位）与 `submission_attachments.position`／`task_attachments.position` —— 这些全部属于**内存 WASM SQLite 业务库或局部变量**，不经过平台 DDL 校验器，改名反而会引入错误。`.audit/` 为归档，未触碰。

### 重验结果（全绿）

| 检查 | 结果 |
| --- | --- |
| `format:check` | ✔（改名后有行超 100 字符，已用 `npm run format` 由 prettier 重排，未手工猜折行） |
| `check:source` | ✔ 232 个 JS 模块、45 个 web 资源、29 个迁移 |
| `npm test` | ✔ **283/283** |
| `test:native-browser` | ✔ `verify-browser-ux` 49 项 + `verify-browser-model` 13 项，两份报告 `ok: true`（providerRequests 9、serverRequests 0） |
| `test:native-deno` | ✔ Deno 2.9.6，read/write/net/env/ffi 全拒绝，`productionEntry: true`、`demo: false` |

### 新候选包标识（旧哈希全部作废）

| 项 | 值 |
| --- | --- |
| builtAt | `2026-10-18T07:47:07.719Z` |
| zip | `release/ustc-publicity-sites-native-candidate.zip` |
| zip bytes / sha256 | `11178095` / `afbe6c9844e996c2ff476a3d5739d5efdd7cb0c3a8fc0484236ee03445ac7d61` |
| native-app.mjs bytes | `16713091` |
| 登记文件哈希核对 | 62 个文件，**0 处不符** |
| 包内 `platform-schema.sql` 与源 `functions/native/schema.sql` | **逐字节一致**，且与已 validated 的计划 G 的 SQL 逐字一致 |

> 旧记录中的 zip sha256 `906c1d7f…`、functionBytes `16713079`、backupBytes `16608` 已全部作废；`verification/native-readiness.json` 等旧报告反映的是改名前的包。

### 期间一次瞬时错误（如实记录）

`get_site` 对线上站点返回过一次 `sites_unavailable`，立即重试即恢复正常，全部字段未变（`lifecycle active`、`active_release_id 01a12160-…`、`runtime_version 55`、`policy_version 3`）。`get_database` 同期确认 `schema_version` 仍为 `8`、fingerprint 未变——**本次全部 7 次 `create_database_migration` 都只创建计划、未应用，线上 schema 没有任何变化。**

---

## 12. 更新（2026-10-18T07:59Z – 08:05Z）：用户接受授权，迁移已应用，原生草稿已就绪

用户明确接受五张表的 anonymous/public 全动作授权，并授权应用不可逆的追加迁移。

### 迁移已应用并核实

| 项 | 值 |
| --- | --- |
| 应用的计划 | `01a14df3-fe83-75b0-9483-023ff8933467`（第 10 节的计划 G） |
| apply requestId | `0a402efd-6189-455d-8f2a-4aa6cd61fa8a` |
| apply 操作 | `01a14e06-454e-705c-b5dc-0709ae34d7ce` → **succeeded** |
| schema_version | `8` → **`9`** |
| 新 schema_fingerprint | `15f339c360185a4d28fc5a9f33c58e271c9b6749f6aaf7fcb9018457c33fc93f` |
| 目录快照 | `refresh_database` 操作 `01a14e06-e7fe-7ee0-a328-748a2c35f6ff` succeeded，`snapshot_revision` 5→6，`stale: false` |
| 表总数 | **39**（34 张旧表 + 5 张新表） |

新建的五张表（`list_database_tables`，snapshotRevision 6）：

| 表 | 列数 | 索引数 |
| --- | --- | --- |
| `publicity_native_workspaces` | 10 | 1 |
| `publicity_native_snapshots` | 6 | 2 |
| `publicity_native_relays` | 11 | 1 |
| `publicity_native_relay_events` | 5 | 2 |
| `publicity_native_objects` | 2 | 2 |

**旧表逐张确认在位**：`users`(11 列)、`credentials`、`sessions`、`tasks`、`slots`、`claims`、`submissions`、`attachments`、`reviews`、`notifications`、`notification_preferences`、`events`、`published_works`、`account_drafts`、`handover_proposals`、`task_comments`、`task_attachments`、`submission_attachments`、`work_materials`、`work_material_attachments`、`task_materials`、`showcase_entries`、`showcase_entry_attachments`、`showcase_favorites`、`download_items`、`download_item_attachments`、`registration_reviews`、`workspace_settings`、`assistant_conversations`、`assistant_messages`、`assistant_preferences`、`assistant_provider_settings`、`assistant_usage`、`assistant_feedback`。追加迁移未触碰任何旧表结构。

> 注：`list_database_tables` 在迁移刚完成、目录快照未刷新时返回 `sites_database_not_ready`；必须先 `refresh_database` 并用**新的** `snapshot_revision` 才能列举。

### 原生完整草稿已就绪（未发布）

| 项 | 值 |
| --- | --- |
| actionId | `ce0243f3-f9f3-4852-bbd4-697553f0bbe9` |
| projectRoot | `release/native-candidate`（子目录，根目录线上关联文件未动） |
| 输入 | webDirectory `dist`、functionDirectory `functions`、spa `false`、databaseAccess `read_write`、requiredSchemaVersion **9**、secretNames 5 项 |
| deploymentId | `01a14e07-f8e6-733a-842f-e7fb0ff2db86` |
| deployment state | **`ready`** |
| artifact_sha256 / size | `d2fedad5091954d74e88c81ba2a9ebb4654ef3895b5d8546f6f423b9802cbbb9` / `10862633` |
| 校验操作 | `01a14e08-33e7-71a1-8ca8-b6edfc6d3907` → succeeded |
| canPublish / published | **`true` / `false`** |
| site.runtime_version | 55 → **56**（草稿递增） |
| site.active_release_id | **`01a12160-a62a-7c65-881e-db996df6bf97`（未变）** |

**线上对外服务的版本仍是旧架构。** 草稿处于 ready 但未发布状态，随时可发布，也随时可搁置。

---

## 13. 重要更正：可用的回滚包**不存在**（推翻第 6.2 节的乐观判断）

第 6.2 节曾判断"旧边缘包源码完整保留在 `.audit/functions`，必要时可重新准备"，并据此在方案里承诺"额外准备一份旧版回滚草稿"。**实测后这个承诺无法兑现，现予更正。**

### 实测过程

解开 `.audit/legacy-package-after/宣传部协作台-网页版.zip`（207 条目，含 `web/index.html` 与 `functions/index.ts`），与 `.audit/functions` 逐文件比对：

| 包 | 条目数 | `functions/` 内容 | 架构判定 |
| --- | --- | --- | --- |
| `legacy-package-before` | 199 | 顶层无 .mjs | 非线上版本 |
| `legacy-package-after` | 207 | `client-address.mjs`、`handler.mjs`、`index.ts`、`protocol.mjs` | **混合代理**（需外部 Node 后端） |
| `cleanup-package` | 202 | 同上四件 | **混合代理** |
| `.audit/package-check/` | — | `handler.mjs`、`index.ts`、`protocol.mjs` | **混合代理**（其 `SITE-DEPLOY.md` 原文："Function 将同源请求转发给此工作区的独立 Node 后端"） |
| `.audit/functions/` | — | `adapter.mjs`、`auth.mjs`、`handler.mjs`、`index.ts`、`lib.mjs`、`permissions.mjs`、`routes/` | **完整后端在边缘**（与线上架构相符） |

三个 zip 的 sha256 互不相同（`76e50970…`、`8eb38489…`、`cf50a9e3…`），都不是线上部署的那一版。

### 结论

- 与线上架构相符的只有 `.audit/functions`，但它**只有 Function、没有配套前端**，且项目记录标注为"已废弃"，**无法与线上部署工件 sha256 `f7ce6b0f8bd8d69d8c4ba2ffcf1b49a605bc1db7e036e574c43c0ddc3eed0a4a` 做等价性验证**。
- 现存的三个 legacy zip 与 `package-check` 都是**代理架构**：把它们发布上去会得到一个把请求转发给"不存在的外部 Node 后端"的 Function，等于用另一种方式弄坏站点。**它们不是回滚目标。**
- 因此**当前没有一份经过验证、可直接发布的回滚草稿**。若原生 Function 在真实平台起不来，回滚需要现场从 `.audit/functions` 重建、补前端、重新验证，属于带压力的抢救工作，不是一次发布调用。
- 已解压的临时目录 `.audit/rollback-draft/`（本次为比对而创建）已删除，避免被误认为可用回滚包。

### 因此当前处于一个安全的暂停点

- 迁移是追加式的，旧 Function 只查 v8 表，**线上版本仍在正常服务**（`active_release_id` 未变）。
- 原生草稿 ready 但未发布，不产生任何运行时影响。
- 是否发布，应在知道"回滚网并不存在"之后重新决定。


---

## 14. 更新（2026-10-18T08:40Z – 09:30Z）：备份导入端点已实现，真实 40.5 MiB 备份本地全流程跑通

用户提供了本机权威备份 `ustc-publicity-backup-2026-10-18T08-11-41-056Z.zip`，并选择"我来实现导入端点"。本节记录实现、发现的一个真实阻塞性缺陷及其修复、以及本地验证结果。

### 14.1 为什么必须是端点，而不是 MCP 直接写库

| 路径 | 可行性 | 依据 |
| --- | --- | --- |
| MCP 写 `publicity_native_snapshots` 行 | **不可行** | 平台只提供 DDL 迁移工具（校验器 `sites-pg17-ddl-v3`），没有任何 DML/插入行的工具 |
| MCP `upload_storage_file` 上传附件对象 | 可行但不充分 | 对象能传，但工作区 head 与快照行仍无法写入 |
| 应用自身的 HTTP 端点 | **可行** | Function 以注入的 anon key + 访问策略自己读写 Postgres/Storage |

所以导入只能由应用自己做。`scripts/prepare-native-import.mjs`（离线准备）保持不动，它仍然产出可人工核对的材料，但不再是唯一的上线通路。

### 14.2 新增/改动的文件

| 文件 | 性质 | 作用 |
| --- | --- | --- |
| `functions/native/import.mjs` | 新增 | 部长权限导入端点：`GET/POST /api/native/import`、`POST /api/native/import/parts` |
| `scripts/import-native-backup.mjs` | 新增 | 本地驱动脚本：读 ZIP、校验摘要、分片上传、提交 |
| `test/native-import-endpoint.test.mjs` | 新增 | 端到端测试（含 v28→v29 迁移、篡改拒绝、会话替换） |
| `functions/native/sqlite.mjs` | 修改 | **WAL 头归一化**（见 14.3，这是本次唯一的缺陷修复） |
| `scripts/native-compiler.mjs` | 修改 | 把导入路由注入 `privateRoutes`，且必须排在 `createNativeTransferRoutes()` **之前** |
| `scripts/native-test-workspace.mjs` | 修改 | 测试替身补 `sha256`/`remove`，并透传 `allowEmpty` |
| `.audit/native-import-dryrun.mjs` | 新增（不发布） | 真实备份的本地试运行与再导出核对 |

路由顺序是硬约束：`transfers.mjs` 对任何未识别的 `/api/native/*` 一律 `fail(404)`，导入路由若排在其后永远不可达。

### 14.3 发现的真实缺陷：WAL 头导致 `SQLITE_CANTOPEN`（已修复）

**现象**：真实备份的业务库能上传、能通过 SQLite 魔数校验，但 `sqlite3_deserialize` 之后第一条语句就失败：

```
sqlite3_step() rc= 14 SQLITE_CANTOPEN SQL = PRAGMA user_version
```

**定位**（`.audit/native-import-dryrun-probe.mjs`，逐项二分）：

| 试法 | 结果 |
| --- | --- |
| 完整镜像 1,003,520 字节 | `SQLITE_CANTOPEN` |
| 截断到 512 KiB / 256 KiB / 100 KiB | 同样 `CANTOPEN`（截断本身应为 `CORRUPT`，说明失败发生在打开阶段） |
| 同一引擎、原生运行时自产的镜像 | **正常** |

**根因**：真实备份的 `database.sqlite` 头部第 18/19 字节（file format write/read version）为 **2 = WAL**，因为自建部署的 `openStore()` 设了 `PRAGMA journal_mode=WAL`，而 `VACUUM INTO` 会保留这两个字段。原生运行时始终在内存库里工作，`journal_mode=WAL` 是空操作，自产镜像的这两个字节是 **1**。内存连接没有 `-wal` 文件可开，反序列化 WAL 镜像后 pager 打不开 → `CANTOPEN`。

**这个缺陷同样会让离线路径失败**：`scripts/prepare-native-import.mjs` 也是把 ZIP 里的 `database.sqlite` 直接反序列化，此前只用"原生自产备份"测过，所以从未暴露。

**修复**：在唯一的反序列化入口 `DatabaseSync.replace()` 前归一化头部——仅当魔数正确且 write/read version 为 2 时，复制一份并把两字节改回 1。只改头部格式字段，页内容（也就是数据）完全不动。

修复后同一探针：完整镜像返回 `{"user_version":28}`，截断镜像正确返回 `SQLITE_CORRUPT`，重复反序列化两次均正常。

### 14.4 端点设计要点

- **不新增平台表**。分片经 `blobs.put` 直接成为不可变对象；`POST /parts` 只写 Storage 与 `publicity_native_objects`，**不改业务库**，因此不会触发整库快照重写；提交时才有一次受 revision 栅栏保护的写入。
- **分片沿用现有 512 KiB 传输尺寸**。平台网关的请求体上限至今没有公开数值，`交接说明.md` 第 5 条也明确要求实测，所以不引入更大的载荷。
- **提交前先全部校验，再动活库**。镜像在**独立连接**里完成反序列化 → 迁移 → `user_version`/`integrity_check`/`foreign_key_check` → 附件表与清单交叉核对 → 清理源实例的瞬态表；全部通过后才 `db.replace()`。原因是请求清理路径（`runtime.mjs` 的 `cleanup`）即使处理器抛错也会 `save()`，半成品镜像绝不能落到活连接上。
- **迁移在替换后用 savepoint 跑**，不能用常规 `transaction()`：替换已经抹掉了本次会话所认证的账号，写守卫再跑一次必然 403。
- **附件不重新搬运**。上传分片本身就是 ≤4 MiB 的存储对象，提交时把这些 `{key,size,sha256}` 直接写进工作区文件清单；`blobs.get` 在每次读取时都会复核对象摘要与存储范围。
- **提交后会话必然失效**（`sessions` 表整体来自备份），响应固定返回 `relogin: true`。

### 14.5 本地验证结果

| 项 | 结果 |
| --- | --- |
| `npm test` | **284 / 284 通过**（含新增端到端导入测试） |
| `npm run format:check` | 全部符合 |
| `npm run check:source` | 235 个 JS 模块、45 个网页资产、29 个迁移，通过 |
| `npm run test:native-browser` | `ok: true`，34 项检查 |
| `npm run test:native-deno` | `ok: true`（deno 2.9.6，read/write/net/env/ffi 全部 denied，productionEntry true） |

新增测试覆盖：非部长 403、缺少显式确认 400、附件摘要被篡改 409 且工作区数据不变、v28 归档导入后升到 v29 并生成 `assistant_material_bigrams_fts`、源实例会话在目标实例可用而目标原会话失效、附件按原字节可读。

**真实备份本地试运行**（`.audit/native-import-dryrun/run-3.log`，目标是全新的空工作区 + 一次性初始化部长）：

| 项 | 值 |
| --- | --- |
| 归档 | 40,539,086 字节，sha256 `07994f21…079a1`，`createdAt 2026-10-18T08:11:44.902Z` |
| 业务库 | 1,003,520 字节，sha256 `07d94cb0…c3f3`，`user_version` **28 → 29** |
| 附件 | 45 个，39,513,802 字节，最大单件 8,750,760 字节（跨多个 4 MiB 对象） |
| 上传 | 46 个文件、40,517,322 字节，512 KiB 分片 |
| 提交耗时 | **约 3 秒** |
| 导入后计数 | users 9、tasks 12、slots 24、claims 40、submissions 40、attachments 45、events **183**（原 182 + 1 条导入审计）、assistant_conversations 10、assistant_messages 24 |
| 导入后身份 | 部长 `何龙麒安 / lost / PB25331945`，`/api/me`、`/api/tasks`（12 条真实任务标题）、`/health` 均正常 |
| 再导出核对 | 39,820,654 字节、4 秒；45 个附件的 `file/bytes/sha256/mime` **与源备份逐项一致** |
| 结构核对 | `PRAGMA integrity_check = ok`，`foreign_key_check` **0 条**，`user_version = 29` |

### 14.6 顺带查明的一个已有限制（未修复，不影响浏览器）

试运行第一次用**非分片**方式下载再导出（`GET /api/admin/backups/latest`，不带 `X-Publicity-Download: chunks`）时失败：

```
{"type":"stream_error","error":"No active platform workspace"}
```

原因是 `__file` 走 `pipeline(createReadStream(...))` 流式发送，一旦发生背压，续传回调就落在请求的 `AsyncLocalStorage` 作用域之外，`nativeContext()` 取不到工作区。小备份在派发作用域内一次写完所以看不出问题（`test/native-import.test.mjs` 就是这么过的），40 MiB 必然触发背压。

- **不影响线上浏览器**：`web/api.js:183` 在原生运行时始终带 `X-Publicity-Download: chunks`，走的是 `prepareNativeDownload` 的内存分片路径，不经过这段流式代码。
- **影响面**：只有绕过浏览器、直接对原生站点做非分片大文件下载的客户端（例如脚本用 `curl` 拉备份）。
- 本次**没有修改**该路径：它属于传输层背压与上下文传递的结构问题，与导入无关，改它要动 `fetch-transport` 的流桥接，风险与本任务不匹配。已记录在此，后续若要让脚本也能直接拉备份，应改为统一走分片通道。
- 驱动脚本因此改用分片下载做校验，这也是产品实际使用的路径。

### 14.7 重建后的候选包（草稿重备未完成）

| 项 | 值 |
| --- | --- |
| `release/ustc-publicity-sites-native-candidate.zip` | **11,180,636 字节**，sha256 `6f4d4a9745b68b6e4cc1a22712f3fbb570f1963fc0976219434b237f7946d515` |
| `functions/native-app.mjs` | **16,722,442 字节**，sha256 `a9b578fa9fdcfbfa91822d88270d6c2ac34a2684aa4404840b7b8b180039896f` |
| 上一版草稿工件（对比） | 10,862,633 字节，sha256 `d2fedad5…cbbb9` |
| 平台 schema 要求 | 不变，`requiredSchemaVersion` 仍为 **9**（导入端点不新增平台表） |

`prepare_site` 连续三次返回 **`sites_unavailable`**（actionId `cba4b9b2-0fff-477e-a42c-32422630ce76`，三次输入完全一致）。已核实**零副作用**：`list_deployments` 最新一条仍是 `01a14e07-f8e6-733a-842f-e7fb0ff2db86`（`created_at 2026-10-18T08:01:47Z`，工件 `d2fedad5…`），没有产生新部署；三次尝试前后 `get_site` 读取均正常且完全一致（`runtime_version 56`、`active_release_id 01a12160-a62a-7c65-881e-db996df6bf97`、`lifecycle active`、`governance_status normal`）。这与第 2/6 节记录的写操作侧 `provider_unavailable` 是同一类现象：读路径正常、写路径不可用。按既定边界停止叠加提交，不再重试。

**因此：草稿仍是上一版（不含导入端点）。要发布带导入能力的版本，必须先成功重备一次草稿。**

### 14.8 真实上线与导入的操作顺序（尚未执行）

1. 在 Sites 设置里创建 5 个 Secret：`SETUP_CODE`（≥32）、`INVITE_CODE`（≥16）、`ASSISTANT_CREDENTIAL_KEY`（≥32，**必须沿用原密钥**，否则备份里已加密的模型凭据无法解密）、`PUBLIC_ORIGINS`=`https://ustc-publicity-mt4n4e2k1na.qoder.zone`、`NATIVE_INITIALIZE_EMPTY`=`true`。
2. 重备草稿成功后发布。发布后工作区为空库，`NATIVE_INITIALIZE_EMPTY=true` 让它能起来。
3. 打开站点，用 `SETUP_CODE` 完成首次设置，创建一个**一次性**部长账号并登录。
4. 本地跑：`node scripts/import-native-backup.mjs --input <备份.zip> --base https://ustc-publicity-mt4n4e2k1na.qoder.zone --confirm-overwrite --cookie '<会话Cookie>'`。
5. 导入成功后该会话即失效，改用备份里的真实账号重新登录，核对任务、附件、历史记录。
6. 确认无误后可把 `NATIVE_INITIALIZE_EMPTY` 改回 `false`，避免将来任何空库意外起站。

一次性部长账号在第 4 步之后会被备份内容整体覆盖，不留残余。

### 14.9 仍然成立的边界

- **原生 Function 至今没有在真实 Qoder 平台上跑过一次**。以上全部是本地验证（本地 Deno + 平台替身）。真实平台的网关请求体上限、单次调用时长/内存上限、Storage 与 Postgres 的实际延迟都还没有实测数据。
- 46 个文件、约 83 次分片请求 + 1 次提交，在本地耗时可接受；真实平台的累计耗时未知。若网关对 512 KiB 的 JSON 请求体也有限制，需要按 14.4 的 `partBytes` 单点下调。
- 第 13 节的结论不变：**没有经过验证的回滚包**。导入端点只增加了"能把数据装进去"的能力，没有增加"能把线上退回旧架构"的能力。

---

## 15. 更新（2026-10-18T09:25Z – 09:45Z）：三项新发现，其中一项影响发布内容

本节是发布前的例行核实结果。**第 15.2 项需要用户决定，草稿重备因此暂停。**

### 15.1 备份来源已确认：与 2026-10-09 的本地暂存副本同源，数据严格增长

工作区里原本就有一份 2026-10-09 解包的备份 `backup/`（`database.sqlite` 962,560 字节、`manifest.json` 的 `createdAt` 为 `2026-10-09T15:04:14.092Z`、`uploads/` 37 个文件、另有 `source-export.json`）。与用户本次提供的 ZIP 逐 ID 比对：

| 表 | 2026-10-09 | 2026-10-18 | 新增 | 消失 |
| --- | --- | --- | --- | --- |
| users | 9 | 9 | 0 | **0** |
| tasks | 8 | 12 | 4 | **0** |
| attachments | 37 | 45 | 8 | **0** |

- 两份都是 `user_version = 28`。
- `events` 最新一条：`2026-10-09T15:03:58.633Z` → **`2026-10-17T14:31:29.423Z`**。
- ZIP 文件名时间戳与 `manifest.createdAt`（`2026-10-18T08:11:44.902Z`）完全一致，说明是即时导出即时下载。

**结论**：这是同一个本地自建实例的数据集，一直用到 2026-10-17，没有任何 ID 丢失，是纯粹的增量。此前"本机这份就是权威数据"的判断得到独立证据支持。

同时更正一处：该实例的数据目录**不在这两个工作区里**（`ustc-publicity-site/data/uploads` 为空、`ustc-publicity/data/production.sqlite` 只有 4,096 字节且停在 2026-09-18）。另外 `.audit/functions`（旧边缘 Function）里没有任何 `ustc-publicity-backup-v1` 或 `backups/latest` 的痕迹，所以这份 ZIP **不是从线上站点导出的**。线上站点自身的数据不在其中——这一点用户在第 12 节前已明确接受（"数据不要了，空库覆盖"），此处只作事实登记，不再重议。

### 15.2 需要决定：只读原文件夹在 2026-10-17 发生了实质开发，本工作区没有这些改动

`node scripts/check-original-preservation.mjs` 本次返回 **`{"checked":206,"changed":29}`**（退出码 1）。逐项核对后：

- **29 个文件的 mtime 全部落在 2026-10-17（05:11Z – 15:08Z），没有任何一个是 2026-10-18**。今天这轮工作只写入 `ustc-publicity-site`，未触碰原文件夹。
- 25 个文件**内容确实变了**（不只是 mtime），`.env` 内容未变但 mtime 变了，`data/demo.sqlite-shm|-wal` 说明 2026-10-17T14:22Z 有人在那边跑过应用。
- 与"只读、禁止修改"的约束不符。是谁、通过什么途径改的，本工作区无法判定，只做事实登记。

**对发布的实际影响**：这些改动没有同步到 `ustc-publicity-site`，所以即将发布的候选包**不含**原文件夹 2026-10-17 的新功能。差异集中在两块：

| 功能 | 只存在于原文件夹的文件 | 共享文件的改动 |
| --- | --- | --- |
| **个人学期总结** | `server/assistant-semester.mjs`、`web/semester.js`、`scripts/browser-semester-summary.mjs`、`test/assistant-semester.test.mjs` | `server/routes/reports.mjs` 新增 `GET /api/reports/my-semester`；`server/assistant-tools.mjs` 新增工具 `query_my_semester`；`server/assistant-knowledge.mjs` 新增 `semesterSummary` 提示词；`server/routes/showcase.mjs` 改用共享 `semesterRange`；`web/views/semester-report.js`、`web/views/assistant-workspace.js` |
| **新手引导** | `web/onboarding.js`、`web/onboarding.css`、`web/onboarding-steps.js`、`web/onboarding-position.js`、`scripts/browser-onboarding.mjs`、`test/onboarding.test.mjs` | `web/index.html`（861 → 914 字节）、`web/app.js`、`web/actions.js`、`web/actions/navigation-actions.js`、`web/views/account.js`、`web/views/auth.js`、`web/views/shell.js`、`server/web-assets.mjs` |

两个文件夹的迁移版本一致（都是 `LATEST_SCHEMA_VERSION = 29`、同一套迁移文件），**所以这不是数据库结构分歧，只是应用功能分歧**。

线上正在服务的 `index.html` 摘要 `b48bd1cb…` 与本工作区的 861 字节版本一致，也就是说线上同样不含这两块功能。发布本候选包不会造成功能回退，但会把"原文件夹已有的功能"继续留在门外。

### 15.3 草稿重备被平台写路径拒绝（第三次，零副作用）

见 14.7：`prepare_site` 三次 `sites_unavailable`，`runtime_version` 仍为 56，`active_release_id` 仍为 `01a12160-a62a-7c65-881e-db996df6bf97`，最新部署仍是 `01a14e07-f8e6-733a-842f-e7fb0ff2db86`。读路径（`get_site`、`list_deployments`、`get_database_table` 的 schema 查询能力）正常，写路径不可用，与 2026-10-17 记录的 `provider_unavailable` 同类。已停止重试。

---

## 16. 更新（2026-10-18T09:45Z – 10:10Z）：用户选择"先移植两块功能再发布"，移植与全量重验已完成

用户对 15.2 的选择是**先把原件 2026-10-17 的「个人学期总结」与「新手引导」移植进部署工作区，再发布**。本节记录移植方式、逐项验证结果与新候选包指纹。

### 16.1 移植的分类依据

`scripts/check-original-preservation.mjs` 报出的 29 个改动文件，用 `.audit/native-sites-20261016/original-before.json`（2026-10-10 基线，含每个文件的 sha256）逐个判定部署工作区这一侧是否也改过：

| 类别 | 数量 | 处理方式 |
| --- | --- | --- |
| **COPY**：部署侧内容 == 基线 | 18 | 直接取原件新版（部署侧没有任何自有改动会丢） |
| **NEW**：原件 2026-10-17 新增 | 10 | 直接加入 |
| **MERGE**：两侧都改过 | 5 | 人工三方合并，保留部署侧的 Qoder 适配 |
| **SKIP**：`.env`、`data/demo.sqlite-shm|-wal`、`ARCHITECTURE.md`、`README.md`、`验证记录.md` | 5 | 本地状态与两边各自维护的文档，不覆盖 |

分类脚本与执行脚本留在 `.audit/port-classify.mjs`、`.audit/port-apply.mjs`；5 个 MERGE 文件的移植前版本备份在 `.audit/pre-port-20261018/`。

新增的 10 个文件：`server/assistant-semester.mjs`、`web/semester.js`、`web/onboarding.js`、`web/onboarding.css`、`web/onboarding-steps.js`、`web/onboarding-position.js`、`scripts/browser-onboarding.mjs`、`scripts/browser-semester-summary.mjs`、`test/assistant-semester.test.mjs`、`test/onboarding.test.mjs`。

### 16.2 五个人工合并，以及为什么必须合并而不是覆盖

部署工作区这一侧为 Qoder 原生运行时做过适配，原件没有，直接覆盖会破坏线上包：

| 文件 | 部署侧独有的适配（保留） | 原件新增（并入） |
| --- | --- | --- |
| `server/web-assets.mjs` | `/api-url.js`、`/native-transfers.js` 两个条目 | `onboarding.css/js/-steps.js/-position.js`、`semester.js` 五个条目 |
| `web/views/assistant-workspace.js` | `import { apiUrl }`；`safeSourceHref` 与附件 `href` 都经 `apiUrl()` 加 Function 前缀 | `currentSemester` 导入、`semesterEntry` 卡片、`semesterStarting` 三处禁用态、`/api/reports/my-semester` 进入 href 白名单 |
| `scripts/browser-write-boundaries.mjs` | `apiBase` 形参、`headers:{origin}`、草稿修订晚到读取的整段检查 | `prepareReturningUser(page)` |
| `scripts/verify-browser-model.mjs` | `SITE_TEST_NATIVE`/`SITE_TEST_PROXY` 工作区选择、请求路径去前缀、`closeProxy()` | `prepareReturningUser` 两处、一键学期总结检查、对应 check 名 |
| `scripts/verify-browser-ux.mjs` | 同上，另有图片/PDF 批注预览、模型引用预览、`apiUrl` 入口一致性等整段检查 | 三个页面各自的 `prepareReturningUser`、`verifyBrowserOnboarding`、`verifyBrowserSemesterSummary`、7 个 check 名 |

**两处必须改写的断言**（原件写法在带前缀的部署包里必然失败）：

- `scripts/browser-semester-summary.mjs`：记录 POST 路径时改为 `.replace(/^\/functions\/v1\/app/, '')`，否则 `=== '/api/assistant/chat'` 比不中。
- 同源引用选择器 `[href^="/api/reports/my-semester?"]` 改为 `[href*=…]`（`verify-browser-model.mjs` 与 `browser-semester-summary.mjs` 各一处），因为 `apiUrl()` 会把前缀写进 `href`。

移植后专门核过一遍：`web/` 下 50 个文件的全部相对导入与 `href`/`src` 静态引用，**都落在 `web-assets.mjs` 的 50 条白名单内**，白名单条目也都在 `web/` 下真实存在。新引入的 `/api/` 只出现在 `api()`/`download()` 这类已统一加前缀的辅助函数参数里，没有裸 `fetch`、裸 `href`、裸 `window.open`。

`server/assistant-semester.mjs` 只依赖 `web/semester.js`（纯 `Date` 与字符串运算），不用 `Intl`、不用 SQLite 日期函数、不用任何 Node 专有 API，可直接进 Deno/WASM 包。新接口 `/api/reports/my-semester` 返回 `__binary` + `text/plain`，走的是原生运行时已支持的分支。

### 16.3 全量重验结果（移植后）

| 项 | 结果 |
| --- | --- |
| `npm test` | **291 / 291 通过**（移植前 284，新增 7 条来自两个新测试文件） |
| `npm run format:check` | 全部符合 |
| `npm run check:source` | **244 个 JS 模块、50 个网页资产、29 个迁移**，通过 |
| `npm run test:browser` | `ok: true`，含 7 个新 check（5 引导 + 2 学期总结） |
| `npm run test:browser-model` | `ok: true`，含新 check `browser-one-click-personal-semester-summary` |
| `npm run test:site-browser` | `ok: true`，7 个新 check 全部在列 |
| `npm run test:native-browser` | `ok: true`，`verify-browser-ux` **56 项** + `verify-browser-model` **14 项**，8 个新 check 全部在原生运行时通过 |
| `npm run test:native-deno` | `ok: true`（deno 2.9.6，read/write/net/env/ffi 全 denied，productionEntry true） |

**导入能力在移植后重跑**（`.audit/native-import-dryrun/run-4.log`）：真实 40.5 MiB 备份仍然全流程通过——45 个附件摘要逐项一致、`user_version 29`、`integrity_check ok`、`foreign_key_check` 0 条、计数与提交响应一致。

### 16.4 新候选包指纹（**已被 17.1 作废，仅作历史记录**）

> 下表是 17:5x 那一版构建的指纹。此后（18:17–18:23）又做了一轮修复与重建，
> 当前磁盘上的候选包指纹见 **17.1**。发布前必须以 17.1 为准。

| 项 | 值 |
| --- | --- |
| `release/ustc-publicity-sites-native-candidate.zip` | **11,195,814 字节**，sha256 `ff9a5889a3c5b0fc560e51f9a8f07ba2a023b82e3572ca2a35f0d7fa13a5484c` |
| `functions/native-app.mjs` | **16,736,310 字节**，sha256 `3d26b55e049a45f48be90cb7876808d01d3ff08c5042a16c2e9be455e5a5934b` |
| `dist/index.html` | 1,042 字节，sha256 `85d51e23cc130aeb4a3bd4f3767748b481e7d74468d78ed285da3102aeb327d5` |
| 打包文件数 | **70**（导入端点版 65 → +5 个新网页资产） |
| 平台 schema 要求 | 不变，仍 `requiredSchemaVersion 9`（两块新功能都不加平台表，也不加业务库迁移） |
| 包内核验 | `createNativeImportRoutes`、`rollbackImage`、`query_my_semester`、`mySemesterReport`、`semesterRange`、`/api/reports/my-semester` 均在 bundle 内；`dist/` 含 `onboarding.css/js/-steps.js/-position.js`、`semester.js` |

历史指纹对比：原始上线版 `71fe69c5…`（154,884 字节）→ 原生改名版 `d2fedad5…`（10,862,633）→ 导入端点版 `6f4d4a97…`（11,180,636）→ **本版 `ff9a5889…`（11,195,814）**。

### 16.5 草稿重备仍未成功（第 4 次，零副作用）

内容已变，按工具约定换新 actionId `678098a1-22a1-4ed7-adb5-e21323c7f76d` 提交，仍返回 **`sites_unavailable`**。随后 `get_site` 读取正常且与之前完全一致：`runtime_version 56`、`active_release_id 01a12160-a62a-7c65-881e-db996df6bf97`、`lifecycle active`、`governance_status normal`。没有产生新部署，线上仍由旧版本服务。

累计：`cba4b9b2-…` 三次、`678098a1-…` 一次，全部 `sites_unavailable`，全部零副作用。已停止重试。写路径恢复后，用 `678098a1-22a1-4ed7-adb5-e21323c7f76d` 与 16.4 的完全相同输入重试即可；若届时又改过内容，则再换新 actionId。

### 16.6 待办

1. 等 `prepare_site` 写路径恢复，重备草稿并确认 `state: ready`、`canPublish: true`。
2. 用户配置 5 个 Secret（见 14.8 第 1 步）。
3. 用户明确授权后发布，再按 14.8 第 3–6 步做初始化与真实导入。

第 14.9 节的边界继续成立：**原生 Function 至今没有在真实 Qoder 平台上执行过一次**，以上全部是本地验证；**没有经过验证的回滚包**。

---

## 17. 更新（2026-10-18T10:10Z – 11:25Z）：又一轮修复与重建，以及"线上到底是哪一版"的核实

第 16 节写完后（17:58）并没有停手：18:17–18:23 又修了 5 个缺陷并重建候选包，18:26 重新落盘两份核验 JSON。**本文件此前未记录这一轮，16.4/16.5 的指纹与 actionId 计数因此过期。** 以下按当前磁盘与平台的真实状态重写。

### 17.1 当前唯一有效的候选包指纹

以 `verification/native-readiness.json` 与 `verification/repair-20261018.json`（均写于 `2026-10-18T10:26:42.071Z`，晚于构建）为准，已逐项复核：

| 项 | 值 |
| --- | --- |
| `release/ustc-publicity-sites-native-candidate.zip` | **11,196,933 字节**，sha256 `2b720876b4f350d7351d72ca95e96809129a668ec0dd01a09133c67275d5b0b9` |
| `release/native-candidate/functions/native-app.mjs` | **16,746,676 字节**，sha256 `254886a2883a62d3774de28704d07ac6e5fe9435b950b19acc29b29e657ab49a`（与仓库根 `functions/native-app.mjs` 逐字节相同） |
| `release/native-candidate/dist/index.html` | 1,042 字节，sha256 `85d51e23cc130aeb4a3bd4f3767748b481e7d74468d78ed285da3102aeb327d5`（此项未变） |
| 打包文件数 | **71**（16.4 的 70 → +1） |
| 构建时间 | `2026-10-18T10:23:24.388Z` |
| 包内核验 | `functions/native-app.mjs` 内 `native/import` 命中 4 处、`my-semester` 命中 2 处；`dist/` 含 `onboarding.css`、`onboarding.js`、`onboarding-steps.js`、`onboarding-position.js`、`semester.js`、`views/semester-report.js` |
| 敏感项 | `sensitiveEntries: []`，`hashesValid: true` |

指纹沿革：原始上线版 `71fe69c5…`（154,884）→ 原生改名版 `d2fedad5…`（10,862,633）→ 导入端点版 `6f4d4a97…`（11,180,636）→ 移植版 `ff9a5889…`（11,195,814，已作废）→ **本版 `2b720876…`（11,196,933）**。

### 17.2 18:17–18:23 那一轮修了什么

`repair-20261018.json` 的 `fixes` 字段列出 5 项，其中一项直接关系导入安全：

1. `import-failed-commit-retains-previous-attachments` —— 导入提交失败时必须保留原有附件，不能被回滚逻辑误删。配套新增测试 `test/native-import-atomicity.test.mjs`（18:19）。
2. `draft-delete-content-type` —— 与 14.6 同源的 415 问题（非 GET 请求缺 content-type）。
3. `stale-draft-read-generation` —— 草稿读取的代际判定。
4. `xlsx-preserves-original-values` —— XLSX 导出保留原值。
5. `native-source-archive-includes-schema-and-font-assets` —— 源码归档补齐 schema 与字体资产（对应 `sourceArchive.rebuildAssetsPresent/extractedRebuildVerified` 均为 true）。

### 17.3 当前核验结论（全部本地）

- 测试 **294/294** 通过（16.3 记录的是 291，新增 3 个来自上述修复）；原件基线 **253/253**。
- 浏览器套件 4 组全绿：原件 52 项、原件模型 14 项、原生站点 56 项、原生模型 14 项。
- `check:source`：246 JS 模块、50 网页资产、29 迁移；`format` 与 `dependencies` 均通过。
- Deno 2.9.6 生产入口在 read/write/net/env/ffi 全部 denied 的沙箱下通过。
- `coreParity.coreSourceMatchesOriginal: true`，核对 120 个文件，0 处不一致；13 个适配文件标注为"需运行时测试"。
- `completeParity: false`，三处已知差异不变（无人值守提醒、定时备份、PDF 字体）。

### 17.4 线上、云端草稿、本地候选是三个不同版本（核实于 11:20Z）

用户问"站点是否已更新到最新代码"。答案是**否**，且差距有三层。全部字段取自 `get_site` / `list_deployments` / `list_functions` 的实际返回：

| 层 | 标识 | 时间（UTC） | 内容 | 状态 |
| --- | --- | --- | --- | --- |
| **线上正在服务** | release `01a12160-a62a-7c65-881e-db996df6bf97` → deployment `01a1215f-f947-7807-bba8-baeb71ac0095`，artifact `88cf3284…`（157,484 字节），function `f7ce6b0f…` | 2026-10-09 15:55 | **旧架构**（完整后端在边缘），`required_schema_version 8`，`required_secret_names []` | `is_active: true`，`publication_status: published` |
| **云端最新草稿** | deployment `01a14e07-f8e6-733a-842f-e7fb0ff2db86`，artifact `d2fedad5…`（10,862,633 字节），function `62e06735…` | 2026-10-18 08:01 | 原生架构第一版，`required_schema_version 9`，5 个 Secret。**不含导入端点，不含学期总结与新手引导** | `state: ready` 但 `preparation_status: not_prepared`，`is_active: false`，`release_id: ""` —— 从未发布 |
| **本地已验证候选** | zip `2b720876…`（11,196,933 字节），bundle `254886a2…`（16,746,676 字节），71 文件 | 2026-10-18 10:23 | 原生架构 + 导入端点 + 学期总结 + 新手引导 + 17.2 的 5 项修复 | **从未上传到平台** |

也就是说：线上跑的仍是 **9 天前**的旧架构版本；今天 08:01 那个原生草稿既没发布、内容也已落后本地两代。

HTTP 探测无法作为判据：站点 `access_mode: selected`，`/onboarding.js`、`/semester.js`、`/index.html`、`/health`、`/functions/v1/app/health` 一律返回 401（69 字节 JSON），`/api/health` 返回 404。版本判定只能靠上表的平台元数据。

### 17.5 草稿重备第 5、6 次仍失败（零副作用）

`prepare_site` 又试了两次，均返回 **`sites_unavailable`**：16.5 记录的第 4 次之后，18:2x 一次（16.5 未及记录），以及 **11:20Z 一次**（本次核实）。累计 `cba4b9b2-…` 三次、`678098a1-…` 三次。

11:20Z 那次失败后立即复查，确认零副作用：`runtime_version` 仍 56、`policy_version` 3、`active_release_id` 仍 `01a12160-a62a-7c65-881e-db996df6bf97`、`lifecycle active`、`governance_status normal`、`auth_integration_status ready`；`list_deployments` 最新一条仍是 08:01:47Z 的 `01a14e07…`，`total_size` 仍 31。没有产生新部署，线上未受任何影响。

读路径全程正常，只有写路径不可用，与 10-17 的 `release_backend`/`delete_project` 表现一致。已按边界停止重试。

### 17.6 待办（取代 16.6）

1. 等 `prepare_site` 写路径恢复。**内容已再次变更，须换新 actionId**（`678098a1-…` 对应的内容已作废），输入其余部分与 16.5 完全一致：projectRoot `release/native-candidate`、webDirectory `dist`、functionDirectory `functions`、`spa false`、`databaseAccess read_write`、`requiredSchemaVersion 9`、5 个 secretNames、projectId `01a120b2-b1bb-7c04-be78-60afc3b59c27`、displayName `宣传部协作台`。成功后核对 `state: ready`、`canPublish: true`，并确认新部署的 artifact sha256 **等于 `2b720876…`**。
2. 用户配置 5 个 Secret（见 14.8 第 1 步）。
3. 用户明确授权后发布，再按 14.8 第 3–6 步做初始化与真实导入。

第 14.9 节的边界继续成立：**原生 Function 至今没有在真实 Qoder 平台上执行过一次**，以上全部是本地验证；**没有经过验证的回滚包**。
