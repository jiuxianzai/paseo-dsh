# 风险清单（自查结果）

日期：2026-11-28
范围：`paseo-plugin`（transport / import-sync / internal-session）+ `dsh-paseo-host`。

分三类：**已修复**（本次自查发现并改掉的）、**已知边界**（设计取舍，改不了或不该改）、
**待观察**（当前无影响，环境变化后可能出问题）。

---

## 一、已修复

| # | 问题 | 影响 | 修复 |
|---|---|---|---|
| 1 | host 的 `session/open` 只 `resolveByPath`，目录没有工作区时不创建 | 在 DSH 没见过的新目录里开会话，仍然落「未分组」——正是要解决的原始问题 | 解析失败时 `workspace.create(cwd)` 再 attach；实测新目录 `paseo-dsh` 自动建区并归属 |
| 2 | paseo 会话进程若误配 `ownership: true`，会和 desktop 并发写 `workspace.json`（single-layout，后写覆盖） | 归属丢失、归档状态回退 | 运行期检测「desktop socket 存在 + 本进程不是 desktop host」→ 委托给 desktop，并记一条日志 |
| 3 | `appendLog` 的超限分支写的是空字符串，不缩小文件 | `paseo-host.log` 无限增长 | 改为 `writeFileSync(file, '')` 真截断 |
| 4 | desktop 重启后旧 socket 文件仍在，`connect` 报 `ECONNREFUSED`，每轮记 `pass failed` | 日志噪音，掩盖真实错误 | 识别 `ECONNREFUSED/ENOENT/ECONNRESET/EPIPE` 为「宿主不在」，静默跳过本轮 |
| 5 | remote transport 在 socket 缺失时 `open()` 直接失败 | desktop 关掉后，Paseo 里新建会话直接报错 | 回退到 stdio 并记一条日志；会话仍可用（只是回到独立进程模式） |
| 6 | 每次事件都扫 ~500 个 agent 文件 + 解析 `workspace.json` | 流式回复期间每 8 秒一轮，纯浪费 | 两个扫描加 8 秒 TTL 缓存（与事件最小间隔一致），导入后靠 ledger 兜底 |
| 7 | `config.test.js` 的 `startSyncLoop` 测试写进了生产 `paseo-host.log` | 用测试数据污染排障日志 | 测试传临时 `logFile` |
| 8 | 同步循环下限 1 秒，误配置会把全量扫描变成每秒一次 | CPU / IO 抖动 | 下限提到 5 秒 |

验证：`paseo-plugin` 79 个测试（72 过 / 7 环境跳过）、`dsh-paseo-host` 31 个测试，`tsc --noEmit` 通过。

---

## 二、已知边界（设计取舍）

| # | 事实 | 为什么要接受 | 用户能做什么 |
|---|---|---|---|
| 1 | 一个 DSH home 只能有一个 host：desktop 与 headless 同时启动会互相 `unlink` socket | socket 路径固定、权限即认证；多写者会让 `workspace.json` 失序 | 只在一个进程里启用 `host` |
| 2 | `per-session` 模式下每个导入会话一个 Paseo workspace | 这是 Paseo 原生形态，也是新会话能在侧边栏出现的原因 | 长期使用改 `workspaceMode: "shared"`，或定期归档 |
| 3 | 在 Paseo 归档一个导入会话 → `syncArchive` 会把它同步归档到 DSH | 归档语义双向一致 | 只想在 Paseo 收起来就关 `sync.syncArchive` |
| 4 | ledger 记住处理过的 `sessionId + updatedAt`：手动删除导入的 agent 不会自动回来 | 否则删掉就会被下一轮重新导入 | 想让某个会话回来，在 DSH 里给它一条新消息（`updatedAt` 前移） |
| 5 | 导入失败 3 次后本进程内不再重试 | 避免对坏会话无限重试 | reload `dsh-paseo` 插件即重置 |
| 6 | remote 下 `permission` / `presets` / `rewind` / `usage` / `plan` 不可用；`question` 声明为 true 但 host 未实现 `session/answer` | 这些能力依赖会话进程内的服务 | 用 stdio 模式可全部恢复；`question` 是待修项（见三） |
| 7 | 历史会话的标题不会回写：`sessionTitle.rename` 只对 live 会话生效 | DSH 的限制 | 新会话正常；历史条目标题保持原样 |
| 8 | 导入依赖 desktop 存活：`paseo-remote.sock` 不在时整轮跳过 | import 要 resume 会话，没有宿主就做不到 | 启动 desktop 后下一轮自动恢复 |

---

## 三、待观察

| # | 风险 | 触发条件 | 建议 |
|---|---|---|---|
| 1 | `question` 能力位与实际不一致（transport 声明 true，host 返回 false 且无 `answer` 方法） | Paseo 打开问题卡片并尝试回答 | 发布前改成 `false`，或补齐 `session/answer` |
| 2 | `@getpaseo/client ^0.16.0` 的 RPC 形状随 Paseo 升级变化 | Paseo 大版本更新 | 已在 daemon 0.18.1 验证；升级时回归 `importAgent` / `createWorkspace` |
| 3 | `dsh-paseo-host/package.json` 仍是 `"private": true` | 发 npm | 发布前移除 |
| 4 | desktop profile 的 `dsh.profile.bundles` 由插件管理器维护 | 手改 `package.json` 加 bundle | 用 `cordis.patch.yml` 的 `insert` 装载（当前做法） |
| 5 | `fs.watch({ recursive: true })` 仅 macOS 可靠 | 在 Linux 上运行 | 代码已 catch，退回 120 秒轮询，功能不损 |
| 6 | 导入的 workspace 数量随会话线性增长（当前 386 个，7 个 active） | 长期高频使用 | 定期归档；或改 shared 模式 |
| 7 | `readImportedSessionIds` 缓存 8 秒：期间新归档的 DSH 会话可能仍被导入 | 归档后 8 秒内 | 概率低、后果轻（Paseo 多一条可归档的 agent） |
| 8 | Paseo 侧依赖 `~/.paseo/local-credential`（0600）连接 daemon；密码/凭据重建后需 reload 插件 | daemon 重置密码 | reload `dsh-paseo` |
