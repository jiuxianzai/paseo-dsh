# paseo-dsh 扩展影响面与开源交付清单

> 统计基线：`2d18a7a Release 0.2.25`（未提交的工作区）
> 覆盖能力：会话归组、实时同步、导入同步、重复会话修复、问题卡片转发
> 本文只做归纳，不含发布动作。

## 1. 一句话结论

五项能力落在 **3 个代码单元**上：

- `paseo-plugin`（paseo-dsh 主包）：**新增源码 2,154 行**，改现有文件净 **+37 行**；
- `dsh-paseo-host`（DSH 侧合并包）：**2,103 行**，其中相对合并前的两个插件**真正新增约 377 行**；
- 文档与测试：主包 **923 行测试 + 161 行文档**，DSH 侧 **812 行测试 + 242 行文档/配置**。

主包加测试文档合计约 **3,275 行**；DSH 侧合计 **3,157 行**（含迁移）。两项合计约 **6,400 行**，其中「本次真正写出来的新逻辑」约 **2,500 行**，其余是测试、文档和从旧插件迁移的代码。

## 2. 能力 → 代码映射

| # | 能力 | 根因 / 落点 | 主包新增 | 归属 |
|---|---|---|---|---|
| 1 | 新建会话「未分组」 | host 的 `session/open` 只查已有 workspace，不创建；sync 不补归属 | **0 行** | DSH 侧 |
| 2 | paseo-dsh 会话与 DSH 实时同步 | 新增 transport 抽象 + remote unix socket 通道 | **1,129 行**（含 96 行测试 mock） | 主包 + DSH 侧 |
| 3 | DSH 会话同步到 paseo-dsh | 新增导入同步器、筛选计划、daemon 导入客户端 | **906 行** | 主包 |
| 4 | 修复 paseo-dsh 在 DSH 重复会话 | 内部辅助会话 cwd 隔离，避免被当成用户会话 | **119 行** | 主包 |
| 5 | 问题 / 审批卡片转发（本轮补齐） | host 监听 `user-questions/request`、`approval/request`，新增 `session/answer`、`session/approval`；transport 改为读 `hello` 能力位 | 主包 ~40 行 + DSH 侧 ~180 行 | 双端 |

第 1 项对主包是 **0 行**：它改的是 DSH 侧的开会话逻辑和工作区补账，paseo-plugin 只是受益方。

## 3. 主包（paseo-dsh）代码量

### 3.1 新增源码

| 模块 | 文件 | 行数 |
|---|---|---|
| 传输层 | `server/transport/contract.ts` | 182 |
| | `server/transport/index.ts` | 43 |
| | `server/transport/stdio.ts` | 111 |
| | `server/transport/remote/channel.ts` | 32 |
| | `server/transport/remote/protocol.ts` | 109 |
| | `server/transport/remote/transport.ts` | 374 |
| | `server/transport/remote/unix-socket-channel.ts` | 182 |
| | `server/transport/remote/mock-channel.ts`（测试用） | 96 |
| | `server/transport-config.ts` | 52 |
| | **小计** | **1,181** |
| 导入同步 | `server/import-sync.ts` | 553 |
| | `server/import-sync-plan.ts` | 175 |
| | `server/import-daemon.ts` | 178 |
| | **小计** | **906** |
| 会话隔离 | `server/internal-session.ts` | 119 |
| | **合计** | **2,206** |

> 扣除 96 行测试用 mock，纯运行期源码 **2,110 行**。

### 3.2 修改的现有文件

| 文件 | 增 / 删 | 说明 |
|---|---|---|
| `server/session.ts` | +44 / −21 | `#process` 从 `DshProcess` 改为 `HarnessTransport`；按能力位跳过不支持的方法 |
| `server/provider.ts` | +11 / −1 | 注册 transport、内部会话隔离 |
| `index.server.ts` | +7 / 0 | 插件加载时启动导入同步 |
| `package.json` | +4 / 0 | `files` 增加 `docs/`；`@getpaseo/client` 写入 `dependencies` |
| `package-lock.json` | +5 / −23 | 依赖形态从间接 peer 改为直接依赖 |
| `test/register-typescript.cjs` | +3 / 0 | 测试固定 `stdio`，避免本机 remote 配置干扰 |
| `README.md` | +8 / 0 | 说明新能力 |
| **合计** | **+82 / −45** | **净 +37** |

### 3.3 测试与文档

| 类型 | 文件 | 行数 |
|---|---|---|
| 测试 | `test/transport-contract.test.cjs` | 248 |
| | `test/import-sync.test.cjs` | 384 |
| | `test/transport-reconnect.test.cjs` | 133 |
| | `test/unix-socket-channel.test.cjs` | 98 |
| | `test/internal-session.test.cjs` | 60 |
| | **小计** | **923** |
| 文档 | `docs/import-sync.md` | 161 |

### 3.4 主包合计

```
新增源码  2,206
修改净增     37
测试        923
文档        161
────────────────
合计      3,327 行
```

## 4. DSH 侧（dsh-paseo-host）

合并前的两个包：`dsh-host-bridge`（590 行）与 `dsh-paseo-workspace-sync`（1,136 行），合计 1,726 行源码。

| 部分 | 行数 | 来源 |
|---|---|---|
| `lib/host.js` | 810 | 原 host 590 + **本轮问题卡片/审批转发约 220** |
| `lib/sync.js` | 500 | 原 workspace-sync |
| `lib/plan.js` | 194 | 原 workspace-sync |
| `lib/scan.js` | 209 | 原 workspace-sync |
| `lib/index.js` | 135 | 合并胶水（原两份入口合一） |
| `lib/cli.js` | 136 | 原 host |
| `lib/headers.js` | 119 | 原 workspace-sync |
| **lib 合计** | **2,103** | 相对 1,726 净增 **377** |
| `test/*.js` | 812 | 原 391 + **本轮 421**（`host.test.js` 303） |
| `README.md` + `cordis.patch.yml` + `package.json` | 242 | |

**关键结论**：DSH 侧不是「新写一个包」，而是把两个已有插件合并，再把问题卡片接上。真正新增的代码约 **377 行运行期 + 421 行测试**。

## 5. 逐项影响面

### 5.1 会话未命名分组

- **根因**：`session/open` 只调用 `workspaceRegistry.resolveByPath()`；目录没有对应 workspace 时返回空，会话以「无 workspace」创建，落进「未分组」。
- **修复**：目录存在但无 workspace 时主动 `registry.create(cwd)`，再 `attachSession`；sync 侧对漏网会话补归属。
- **对主包**：0 行。
- **风险**：会在 DSH 里为新的 cwd 创建工作区记录，长期使用会让工作区数量增长，属于预期。

### 5.2 实时同步（remote transport）

- **行为变化**：Paseo 会话不再各起一个 `dsh` 子进程，而是连 DSH 桌面进程里的 unix socket；desktop 是唯一 owner。
- **影响**：
  - 新增进程间依赖：Paseo 会话依赖 DSH desktop 存活；
  - 不配置 `paseo-dsh-transport.json` 时仍是 `stdio`，行为与升级前一致；
  - 能力位由 `hello` 协商，host 不支持的控件在 composer 里隐藏，而不是点了没反应。
- **回退**：删配置文件即回 `stdio`。

### 5.3 导入同步（DSH → Paseo）

- **触发**：`fs.watch($DSH_HOME/sessions)` 去抖 1.5 秒，兜底轮询 120 秒。
- **导入**：优先用 `@getpaseo/client/node` 直连 daemon（能带 `workspaceId`，每会话一个独立 workspace）；失败退回 CLI。
- **去重**：扫 Paseo agent 的 persistence handle + 本地账本（`sessionId + updatedAt`），删掉的 agent 不会下一轮又冒出来。
- **成本**：每轮一次 `session/list`（约 1,400 条，0.2 秒级）+ 扫 agent 文件；`maxPerRun` 默认 3。
- **可关闭**：`~/.paseo/paseo-dsh-import-sync.json` 的 `enabled`。

### 5.4 重复会话

- **根因**：Paseo 的内部辅助会话（标题生成等）用真实 cwd 创建，DSH 侧看起来和用户会话没区别，导入回 Paseo 就成了第二条。
- **修复**：`internal-session.ts` 把这些会话放到独立 cwd，并在 turn 结束后自动归档。
- **影响**：只影响内部辅助会话，用户会话不变。

### 5.5 问题 / 审批卡片

- **链路**：DSH `user-questions/request` / `approval/request` → host 推 `question` / `approval` 帧 → Paseo 原生卡片 → `session/answer` / `session/approval` 回填。
- **能力位**：host 按 `userQuestions` 服务是否存在返回 `question`；transport 以 `hello` 为准，不再写死。
- **设计取舍**：`permission` 仍为 `false`——它门控的是 composer 的权限预设读取（`session/permission` 未实现），审批卡片走事件，不受影响。
- **失败边界**：连接断开或 signal 取消会 reject 并推 `request-cancelled`，不会让 DSH 干等。

## 6. 开源源码该提供什么

### 6.1 必须提供

1. **`paseo-dsh`（npm 包）**
   - 现有 provider + 本次 transport / import-sync / internal-session；
   - 默认 `stdio`，导入同步默认开、可按文件关闭；
   - `@getpaseo/client` 已写入 `dependencies`，干净安装自带，不依赖宿主 node_modules。

2. **`dsh-paseo-host`（一个包，替代原来的两个）**
   - host（socket + 问题卡片转发）与 sync（归属 / 归档 / 标题 / 状态）合一；
   - 装一次即可，共享同一份 `workspaceRegistry` / `sessionPersistence`。

3. **文档三件**
   - `docs/REMOTE-TRANSPORT.md`：传输层设计与协议（410 行）；
   - `paseo-plugin/docs/import-sync.md`：同步开关、过滤、账本、风险（161 行）；
   - README 的安装顺序：先装 DSH 侧 → 再装 Paseo 侧 → 最后写 transport 配置。

4. **测试**
   - 主包 5 个新增测试文件（923 行），`npm test` 全绿；
   - DSH 侧 `host.test.js` 等（812 行），`npm test` 全绿。

### 6.2 不需要提供

- `.dbg/` 探针脚本、`*.bak-*`；
- 个人账本 `~/.paseo/paseo-dsh-import-sync-state.json`；
- profile 备份、launchd / frp 配置、个人路径；
- `mock-channel.ts` 可以不进运行期导出，但测试需要，建议随包保留。

### 6.3 发布前检查

- [x] `question` 能力位与实现一致（host 转发 + 双端单测）；
- [x] `@getpaseo/client` 写入 `dependencies`，干净安装副本上 esbuild 构建通过；
- [x] `dsh-paseo-host/package.json` 已去掉 `"private": true`，`npm pack --dry-run` 为 10 个文件 / 27.3 kB；
- [x] `.dbg/` 已从仓库删除；运行时账本（`~/.paseo/paseo-dsh-import-sync-state.json`）与 profile 备份（`~/.dsh/`）本就不在包内，保留以免重新导入历史会话；
- [ ] 在真实环境走一遍「新建 → 提问 → 回答 → 归档」，确认卡片交互。

## 7. 已知边界

1. **历史会话未迁移**：早期导入的会话仍在合并 workspace 里，改 per-session 只能删 agent 后重导，agent id 会变。
2. **remote 能力缺口**：`permission` 预设读取 / `presets` / `usage` / `plan` 在 remote 下不可用；`rewind` 已接通（fork 持久前缀，`session/rewind` + `session/current-seq`）。
3. **导入依赖 desktop 存活**：`paseo-remote.sock` 不存在时整轮跳过。
4. **workspace 数量**：per-session 模式下每个导入会话一个 workspace，长期会变长；`workspaceMode: "shared"` 可回到合并模式。
5. **跨平台**：非 macOS 的递归 watch 不可用，只能靠 120 秒兜底轮询。

## 8. 验证状态（本轮真实环境）

真实 daemon + 真实 DSH + 真实模型，19 项断言：

| 场景 | 结果 |
|---|---|
| 能力协商（hello） | 通过 |
| Paseo 新建 DSH 会话（cwd / workspace） | 通过 |
| 问题卡片到达 Paseo（文本 + 选项） | 通过 |
| 回答被 DSH 接受（无 `ASK_ABORTED`） | 通过 |
| Paseo 发消息到 DSH | 通过 |
| Paseo 归档传播到 DSH registry | 通过 |
| DSH 会话自动导入（cwd / provider / 标题 / workspace） | 通过 |
| stdio 回退 | 通过（7 秒一轮） |

未覆盖：工具审批卡片（当前沙箱 `danger-full-access` 不产生审批）、DSH 离线降级、真实鼠标点击（测试时机器锁屏）。
