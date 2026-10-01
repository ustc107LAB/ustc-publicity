# 宣传部协作台 · Sites 版本

此分支将现有协作台适配到 **Sites 托管**。发布后由 Sites 提供网站运行环境、D1 数据库、R2 附件存储及 HTTPS 访问地址，日常使用无需自行维护阿里云服务器。

正式 Sites 地址：[宣传部协作台](https://ustc-publicity-workspace.hlqa0412930855.chatgpt.site)。`.openai/hosting.json` 已保存实际站点身份。站点访问范围由 Sites 控制，业务数据仍须账号登录与权限检查；历史数据恢复和成员访问范围以实际运行状态为准。GitHub 保存源码，数据库、附件和运行密钥不进入仓库。原 Node 部署说明保存在 [docs/node-version.md](docs/node-version.md)。

## 保留的功能

- 学号与密码登录、部长初始化、一次性邀请码、注册审核、职务和账号管理、头像。
- 任务发布与修改、多人认领、指派、成果提交、退回修改、审核、岗位依赖、阻塞、评论、交接。
- 私有附件、工作资料、文档文字索引、成果展示、工时统计、Excel 报表、通知和草稿。
- 小宣 Chat / Work、个人模型设置、校园模型浏览器直连、权限过滤查询、确认后执行操作、带图中文 DOCX/PDF 导出。
- 完整备份下载、恢复演练记录、受密钥保护的后台维护与 R2 备份保留。

## 本地启动

使用 Node.js 24 或以上版本：

```powershell
npm ci
npm run web
```

打开 `http://127.0.0.1:8787`。首次启动会生成仅供本地使用的 `.dev.vars`，初始化码在该文件中。开发数据库和附件保存在被 Git 忽略的 `.wrangler/` 中，与旧版 `data/`、`uploads/` 分开。

本地预览使用 Workers、D1 和 R2 模拟环境。保留的 Node 入口是 `npm run web:node`；`web:demo` 仍为旧版隔离演示。

## 检查与构建

```powershell
npm run format:check
npm run check:source
npm test
npm run build
npm run test:sites-schema
npm run test:sites
npm run test:sites-migration
npm run test:sites-browser
```

浏览器检查在 Windows 默认使用 Edge；CI 使用 Playwright Chromium。`npm run build` 输出 `dist/server/index.js`、`dist/client` 与托管清单。源码构建不会读取 `.env`、数据库或已有附件。

## 发布到 Sites

1. 在 Sites 中创建站点，使用本分支源码。将返回的真实 `project_id` 保存到 `.openai/hosting.json`，保留 `d1: "DB"`、`r2: "BUCKET"`。
2. 在 Sites 的环境变量/密钥设置中配置初始化码、邀请码、模型密钥及加密密钥。详见 [SITES-MIGRATION.md](SITES-MIGRATION.md)。
3. 按 Sites 托管工作流执行检查、`npm run build`、源码保存、打包和部署。`db/schema.ts` 与 `drizzle/` 是数据库结构和迁移来源；初次发布先创建空库，业务请求不会运行建表脚本。
4. 需要旧数据时先保持新站受控访问，完成迁移核对；需要全新工作空间时直接初始化部长账号。
5. 验证部署成功后，再按部门需要配置站点访问范围。应用内仍要求账号登录和审核。

`wrangler.jsonc` 仅用于本地开发，不包含真实 Cloudflare 账户资源，不能用它向用户自己的 Cloudflare 账户发布。HTTPS 地址、站点身份及访问范围以 Sites 实际部署结果为准。

## 数据迁移与恢复

支持将原版 ZIP 备份转换为 Sites 导入包，并导入**全新的空网站**。所有账号、密码哈希、记录关联、附件原件和校验和均保留；旧版结构仅在解出的临时副本中升级。导入不会覆盖已初始化的网站。

```powershell
node scripts/sites-migration.mjs export --backup "原版完整备份.zip" --out ".sites-runtime/migration"
node scripts/sites-migration.mjs import --url "实际 Sites HTTPS 地址" --out ".sites-runtime/migration"
```

第二条命令从当前进程环境读取 `SITES_MIGRATION_KEY`，不要将密钥写进命令参数、Git 或聊天。源 ZIP、导入包、`.env`、`.dev.vars`、SQLite 和上传文件均不得提交。完整流程见 [SITES-MIGRATION.md](SITES-MIGRATION.md)。

## 运行方式变化

| 原 Node 服务 | Sites 版本 |
| --- | --- |
| SQLite 文件 | Sites D1；41 张业务表，另有运行状态表 |
| 本机 uploads | 私有 R2；下载仍经过成员权限检查 |
| 同步数据库事务 | 异步查询与原子批量提交；修订号防止并发覆盖 |
| 本机图片/PDF 渲染组件 | 浏览器生成图片与扫描页预览；Worker 使用纯 JS 导出 |
| 常驻定时器 | 登录后的通知刷新，以及受保护的维护入口 |
| 本机自动备份目录 | R2 备份与最近 7 份保留；定时调用需在发布后配置 |

扫描 PDF 最多检查前 40 页、发送 8 张扫描页；未读取或省略页面会注明。PDF 文字提取也限制前 40 页，防止单次请求耗尽运行内存。WebP/GIF 配图保留原件，使用浏览器生成的 JPEG 副本导出；迁移工具也会生成这些副本。

保留一次上传 5 份、每份最多 10 MiB 的附件限制；multipart 暂存按 5 MiB 分段写入私有 R2，完成或失败后清理请求暂存对象。备份下载按接收速度继续生成数据，避免将完整 ZIP 排队留在运行内存中。

资料缩略图接口目前返回经过权限校验的原图。运行统计的请求指标属于当前运行实例，业务统计来自 D1。生产域名、校园模型实际连通性、无人值守维护和真实数据切换需在 Sites 发布后验证。

## 代码结构

- `sites/worker.mjs`：Workers 请求入口、静态资源、流式响应。
- `sites/store.mjs`、`sites/io.mjs`：D1 事务与 R2/临时文件适配。
- `sites/overrides/`：需要改动读写顺序或移除本机组件的业务模块。
- `scripts/sites-port.mjs`：构建时将共享业务代码转为异步访问；生成文件位于忽略的 `.sites-runtime/source/`。
- `sites/migration.mjs`、`sites/maintenance.mjs`：受保护的空站导入与后台维护。
- `db/schema.ts`、`drizzle/`：数据库定义和版本迁移。
- `web/`：保留的界面与浏览器预览处理。

中文 PDF 使用 Google Fonts 的 Noto Sans SC，字体遵循 SIL Open Font License；来源与授权见 [sites/assets/FONT-SOURCE.md](sites/assets/FONT-SOURCE.md)。
