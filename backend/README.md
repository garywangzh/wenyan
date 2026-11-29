# 文言凿空 · 后端（贡献 / 审核 / 版本存档）

前台仍是 GitHub Pages 上的单文件 `index.html`；后端只做三件事：

1. 保存**已发布**的修订（overlay），前台打开时叠加到内置数据上；
2. 保存**待审**投稿，管理员通过后才发布；
3. 每次发布都新增一条不可变的版本记录，可回滚、可追溯。

投稿失败、被驳回、网络不可达时，线上版本保持不变；前台退回内置数据 / 本机缓存。

```
用户（浏览器）
   │  GET /api/v1/overlay            读已发布版本
   │  POST /api/v1/contributions     投稿（匿名，限流）
   ▼
Cloudflare Worker 或 Pages Functions（同一份 src/index.js）
   │  D1（SQLite）
   ├─ revisions        每次发布一条完整 overlay，永不覆盖
   ├─ contributions    投稿 / 通过 / 驳回归档
   ├─ settings         current_rev 指针
   └─ rate             按 IP 的限流计数
   ▲
   │  POST /api/v1/admin/login → 短时 HMAC token
管理员（网页「管理」→「审核」）
```

## 为什么同时有 Worker 和 Pages 两个地址

`*.workers.dev` 在部分网络（尤其国内）会被阻断；`*.pages.dev` 通常可达。
同一份 `src/index.js` 既可作为 Worker 部署，也可作为 Pages Functions 的
`_worker.js` 部署，两者绑定**同一个 D1**，数据完全一致。前台会先探测可用地址。

- 主地址：<https://wenyan-api.pages.dev>
- 备用：<https://wenyan-api.garywangzh.workers.dev>（需在 Cloudflare 后台为该 Worker 启用 workers.dev）

## 目录

| 文件 | 作用 |
| --- | --- |
| `src/index.js` | Worker / Pages Functions 全部逻辑（无第三方依赖） |
| `schema.sql` | D1 建表 + 初始版次 |
| `test.mjs` | 用 `node:sqlite` 模拟 D1 的本地测试（38 项） |
| `deploy.mjs` | 用 Cloudflare REST API 建库 / 建表 / 写密钥 / 上传 Worker |
| `wrangler.toml` | 可选：用 wrangler 部署 Worker |
| `.dev.vars.example` | 本地密钥模板（复制成 `.dev.vars`，已被 gitignore） |

## 本地测试

```powershell
cd backend
node test.mjs
```

覆盖：初始版次、ETag、登录、投稿、审核发布、冲突 409、force、驳回归档、
新增凿空、按 id 修订凿空、新增实词、回滚、历史版次、输入校验、蜜罐、限流、CORS。

## 首次部署

1. 复制密钥模板并填写：

   ```powershell
   Copy-Item .dev.vars.example .dev.vars
   notepad .dev.vars
   ```

   - `CLOUDFLARE_API_TOKEN`：需要 **D1:Edit**、**Workers Scripts:Edit**、
     **Pages:Edit**、**Account Settings:Read** 权限。
   - `ADMIN_PASSWORD`：网站「管理」里输入的口令（不要用 `wyzk`，那是离线本地口令）。
   - `SESSION_SECRET`：32 字节以上随机串；`IP_SALT` 可选。

2. 建 D1、建表、写密钥、上传 Worker：

   ```powershell
   npm install
   node deploy.mjs all
   ```

   D1 数据库 id 会写入 `.deploy.json`（非机密，已 gitignore）。首次运行会自动
   选择/创建名为 `wenyan` 的库；若要换库，删掉 `.deploy.json` 里的 `d1_id` 重跑。

3. 部署 Pages Functions（可达地址）：

   ```powershell
   # 建项目（只需一次，也可以用 API / 控制台）
   # 在控制台给项目绑定 D1（变量名 DB）与环境变量 ADMIN_PASSWORD / SESSION_SECRET / IP_SALT
   Copy-Item src/index.js pages/_worker.js
   npx wrangler pages deploy pages --project-name wenyan-api --branch main
   ```

4. 在 Cloudflare 控制台给 Worker 启用 workers.dev：
   Workers & Pages → `wenyan-api` → Settings → Domains & Routes → Enable。
   当前 API token 没有该端点的权限，会返回 405；用控制台点一下即可。

5. 前台 `index.html` 里的 `BASES` 已指向上述两个地址；推送 `index.html` 后
   GitHub Pages 自动构建。

## 接口

公开：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/overlay` | 当前已发布 overlay；`?rev=N` 取历史版次；ETag |
| GET | `/api/v1/health` | 版本 / 当前版次 |
| POST | `/api/v1/contributions` | 投稿；返回 `{id,status:'pending'}` |
| GET | `/api/v1/contributions/:id` | 查自己的投稿状态 / 驳回理由 |

管理员（`Authorization: Bearer <token>`）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/v1/admin/login` | `{password}` → `{token, exp}`，7 天有效 |
| GET | `/api/v1/admin/queue?status=pending` | 待审 / 已通过 / 已驳回 / 全部；默认 200 条，`limit`≤500、`offset` 分页 |
| POST | `/api/v1/admin/contributions/:id/approve` | 通过并发布；`{force:true}` 强制覆盖 |
| POST | `/api/v1/admin/contributions/approve-batch` | 批量通过：`{ids:[...]}` 或 `{all:true}`；`amend:true` 并入当前版（版本号不变），默认只新增一个版本 |
| POST | `/api/v1/admin/contributions/:id/reject` | `{reason}` 驳回，线上不变 |
| POST | `/api/v1/admin/changes` | 管理员直接发布（凿空也走这里） |
| GET | `/api/v1/admin/revisions` | 版本列表（含 `updated_at`） |
| POST | `/api/v1/admin/rollback` | `{rev}` 回滚：复制旧版成新版，旧记录不删 |
| POST | `/api/v1/admin/renumber` | `{rev, force, clearHistory}` 手动改当前版本号；`clearHistory` 清空其他历史 |

### 投稿类型

| kind | payload | 说明 |
| --- | --- | --- |
| `edit` | `aid, key:'b12'` 或 `insert:'ins_xxx', w, m, old:{w,m}` | 改已有义项 / 改新增凿空的释义 |
| `add_blank` | `aid, pi, off, w, m, context` | 在原文某段某偏移新增凿空 |
| `add_entry` | `w, s:[{ex,d,pos}]` | 新增实词（自建词条），审核后并入「自建」篇 |
| `trans` | `aid, idx, mode:'p'|'b', text` | 改段落 / 原句译文 |

### 版本语义（“失败仍用当前版本 + 存档”）

- 投稿写入 `contributions`，状态 `pending`；不改 `current_rev`。
- 通过：在一个 D1 batch 里插入 `revisions(rev=current+1)` → 更新
  `settings.current_rev` → 标记投稿 `approved/applied_rev`。batch 失败则整体回滚。
- 批量通过：多条投稿合并成一个 payload，只新增一条 revision（不是每条一版）。
- 并入当前版（`amend:true`）：直接更新 `revisions` 当前行的 payload/summary/updated_at，
  版本号不变；前台通过 `?t=` + `no-store` 立即读到新内容。
- 驳回：只改投稿状态，保留理由；线上不变。
- 回滚：读取目标版本的 payload，复制成新版本；历史版本永远保留。
- 改版本号（`renumber`）：把当前版本改成管理员指定的号；`clearHistory` 会删除其他历史，
  适合把测试版本清掉、从 v1 重新开始。
- 前台读不到线上版本时：用本机缓存的上一版；再不行用 `index.html` 内置数据。

## 已知限制

- 新增凿空存的是「段号 + 字符偏移 + 词」。如果以后手工改动教材原文，旧凿空会
  定位失败；前台会跳过并 `console.warn`，管理员可在「审核 → 版本」里回滚或重新凿。
- 匿名投稿只做了 IP 限流（8 次/分、80 次/日）、蜜罐字段和长度校验，没有验证码；
  如被刷可在 Cloudflare 加 Turnstile。
- 审核 token 是无状态 HMAC，有效期 7 天；改 `SESSION_SECRET` 会让所有已登录
  管理员掉线。投稿记录永久保存，不会因为时间被清理。
