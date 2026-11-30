# DSH ↔ Paseo 双向联动

> 本文说明 `paseo-dsh` 0.3 起新增的「实时同步 + 会话导入 + 问题卡片」能力，
> 以及配套的 DSH 侧插件 `dsh-paseo-host`。

## 一分钟版

以前：在 Paseo 里能开 DSH 会话，但 DSH 桌面端新建的会话 Paseo 看不见，两边各说各话。

现在：

- **Paseo → DSH**：Paseo 里新建的会话直接由 DSH 桌面进程承载（不再是每次起一个 `dsh` 子进程），消息、中断、模型切换实时生效；
- **DSH → Paseo**：DSH 桌面端新建的会话会在约 2 秒内自动出现在 Paseo 侧边栏，落到对应工作区；
- **问题卡片**：DSH agent 调 `ask_user_question` 或请求工具审批时，Paseo 里直接弹原生卡片，点完 DSH 继续跑；
- **归档联动**：Paseo 归档一个会话，DSH 侧同步归档。

## 组成

```
Paseo 桌面
  └─ paseo-dsh（Paseo 插件，npm: paseo-dsh）
       ├─ remote transport ── unix socket ──┐
       └─ import-sync（DSH → Paseo 自动导入）│
                                            ▼
                              ~/.dsh/paseo-remote.sock
                                            │
                              dsh-paseo-host（DSH 插件）
                                ├─ host：会话 open/prompt/cancel/历史/问题卡片
                                └─ sync：工作区归属、归档、标题、运行状态
                                            │
                              DSH 桌面进程（唯一会话 owner）
```

关键点：**一个会话只有一个 owner**。切到 remote 模式后，DSH 桌面进程拥有会话，Paseo
只是一个客户端；切回 `stdio` 模式则和旧版完全一致（每次会话一个 `dsh` 子进程）。

## 安装顺序

1. **先装 DSH 侧**（[`dsh-paseo-host`](https://www.npmjs.com/package/dsh-paseo-host)），它负责提供 socket 和同步：
   ```bash
   npm i -g dsh-paseo-host
   ```
   然后在 DSH profile（如 `~/.dsh/profiles/desktop/package.json`）的 `dependencies` 里加：
   ```json
   "dsh-paseo-host": "^0.1.0"
   ```
   `dsh-paseo-host` 自带 `dsh.bundle.patch`，重启 DSH 桌面端即可加载。

2. **再装 Paseo 侧**（已有用户可跳过）。

   > **注意**：本分支的同步能力（remote transport、导入同步、归档联动、运行中状态）
   > **还没有发到 npm**，npm 上的 `paseo-dsh@0.2.26` 不含这些改动。在发版之前请从源码安装：
   > ```bash
   > paseo plugin add /path/to/paseo-dsh/paseo-plugin
   > ```
   > 上游发版后再改回 `paseo plugin add npm:paseo-dsh`。

3. **最后选传输方式**，写入 `~/.paseo/paseo-dsh-transport.json`：
   ```json
   { "transport": "remote", "socketPath": "~/.dsh/paseo-remote.sock" }
   ```
   不写这个文件就是 `stdio`，行为与旧版一致。

4. 重启 Paseo，让插件重新加载。

## 配置

### 传输选择（Paseo 侧）

`~/.paseo/paseo-dsh-transport.json`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `transport` | `stdio` | `remote` 走 DSH 桌面 socket；`stdio` 每次会话起子进程 |
| `socketPath` | `~/.dsh/paseo-remote.sock` | 支持 `~`；DSH 侧 `host.socketPath` 要一致 |

也可以用环境变量覆盖：`DSH_PASEO_TRANSPORT=remote`、`DSH_PASEO_SOCKET=/path/to.sock`。

### 导入同步（Paseo 侧）

`~/.paseo/paseo-dsh-import-sync.json`：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉就完全不扫描、不导入 |
| `pollMs` | `120000` | 兜底轮询；正常靠 `fs.watch` 事件触发 |
| `sinceDays` | `7` | 只导入最近 N 天有更新的会话 |
| `maxPerRun` | `3` | 每轮最多导入几个，避免一次刷屏 |
| `workspaceMode` | `per-session` | 每个会话一个独立 workspace；`shared` 复用 cwd 对应 workspace |
| `includeArchived` | `false` | 是否导入 DSH 已归档的会话 |
| `includeSubagents` | `false` | 是否导入子 agent 会话 |
| `includeBlank` | `false` | 是否导入还没发过消息的空白会话 |
| `runningFirst` | `true` | 正在跑的会话优先 |
| `syncArchive` | `true` | DSH 归档已导入会话时，把对应 Paseo agent 也归档 |
| `syncUserMessages` | `true` | DSH 侧新发的消息补进已导入的 Paseo 会话（见下） |

### DSH 侧（`dsh-paseo-host`）

在 profile 的 `cordis.patch.yml` 里配置，分成 `host` 和 `sync` 两组：

```yaml
- id: paseo-host
  config:
    host:
      enabled: true
      socketPath: ~/.dsh/paseo-remote.sock
      maxMessages: 20
      historyMessages: 1000
      debug: false
    sync:
      enabled: true
      ownership: true        # 把 Paseo 会话归到 cwd 对应工作区
      syncArchive: true      # Paseo 归档 → DSH 归档
      syncTitle: false       # Paseo 标题写回 DSH（只对 live 会话有效）
      autoCreateWorkspace: true
      intervalMs: 120000
```

## 使用场景

### 在 Paseo 里开新会话

和普通 Paseo 会话一样点「新建」。区别是它会由 DSH 桌面进程承载，DSH 里也能看到这个会话，
两边消息实时同步。

### 在 DSH 桌面端开新会话

DSH 里正常新建、发消息。约 2 秒后 Paseo 侧边栏出现同名会话，落到对应工作区；点开就是
同一条会话，历史、继续对话都可用。

**已导入的会话里再发消息也会补上。** Paseo 只接收「自己打开着」的会话事件；你在 DSH 里
发消息时 Paseo 侧通常没打开，这一轮就只有 DSH 有。导入同步会在下一轮扫描时发现「这条
会话多了一轮用户消息」，把对应 agent 重开一次，Paseo 用 DSH 的持久日志重建时间线，那条
消息和它后面的回答就都在了。识别用的是请求 id：Paseo 自己发出的消息带 `paseo-` 前缀，
不会被误补。

### 回答问题卡片

DSH agent 问「选 A 还是 B」或要执行需要审批的命令时，Paseo 里弹出卡片。点选项后 DSH
继续，不需要切回桌面端。

> 如果 DSH 侧没有挂 `userQuestions` 服务，`hello` 会返回 `question: false`，Paseo 不会
> 显示卡片，避免「声明了但收不到」的静默挂起。

### 归档（双向，事件驱动）

- **Paseo → DSH**：Paseo 归档会改写 agent 记录，`dsh-paseo-host` 用 `fs.watch` 监听 `~/.paseo/agents`，去抖 1.5 秒后同步。实测 5–20 秒内 DSH 侧归档；`sync.intervalMs`（默认 2 分钟）只做兜底。
- **DSH → Paseo**：归档会写 `~/.dsh/storages/workspace.json`，paseo-dsh 监听该文件，去抖 0.6 秒后把对应 Paseo agent 归档，实测 **0.7 秒**。只处理已导入过的会话。
- **恢复**：默认不自动恢复（`unarchiveFromPaseo` 关闭），避免误伤两边手动归档的会话。

### 运行中状态（Paseo 侧显示 spinner）

DSH 里正在跑的会话，Paseo 侧边栏和会话头部会显示「运行中」。两条来源：

- **状态变化**：host 监听 `api-session/status`，切换 running/idle 时推 `status` 帧。
- **打开时补一次**：`status` 帧只在变化时推，如果 Paseo 是在 turn 中途才打开/导入这个会话，
  它会错过那一次变化。所以 `session/open` 之后 transport 会调一次 `session/status` 读当前快照。

> 只补快照、不轮询：两个方向都由事件驱动，没有定时器。

## 故障排查

| 现象 | 先看 |
|---|---|
| Paseo 里打不开 DSH 会话 | `ls -l ~/.dsh/paseo-remote.sock` 是否存在；`~/.dsh/paseo-remote-host.log` 最后几行 |
| DSH 新会话没出现在 Paseo | `tail -f ~/.paseo/daemon.log \| grep import-sync`；确认 `enabled: true` |
| 会话堆在一个 workspace 里 | `workspaceMode` 是否为 `per-session`；旧的合并 workspace 不会自动拆分 |
| 提问卡片不弹 | host hello 的 `question` 是否为 `true`；DSH profile 是否加载了 `dsh-user-questions` |
| 归档没同步（Paseo → DSH） | `sync.syncArchive` 是否为 `true`；靠 `fs.watch` 事件触发，若 watch 失效会退回 `sync.intervalMs`（默认 2 分钟） |
| 归档没同步（DSH → Paseo） | `import-sync.syncArchive` 是否为 `true`；只对**已导入过**的会话生效；轮询最长 120 秒 |
| Paseo 里看不到「运行中」 | 宿主是否是本次更新后的版本（`session/status` 方法存在）；DSH 在 turn 中途被打开时会补一次快照，旧 host 只能等下一次状态变化 |
| 想退回旧行为 | 删掉 `paseo-dsh-transport.json`，新会话回到 `stdio` |

## 已知边界

1. **remote 模式下能力有缺口**：`permission` 预设读取、`presets`、`usage`、`plan` 不可用，composer 会隐藏对应控件；`rewind` 已支持（fork 持久前缀）。
2. **导入依赖 DSH 桌面存活**：`paseo-remote.sock` 不存在时整轮跳过，不做无效重试。
3. **per-session 模式会让侧边栏变长**：每个导入会话一个 workspace；想合并就把 `workspaceMode` 改成 `shared`。
4. **历史会话不迁移**：早期导入的会话仍在旧 workspace 里，要拆只能删 agent 后重新导入（agent id 会变）。
5. **非 macOS 的递归 watch 不可用**：Linux 上退回 120 秒兜底轮询，功能不损，只是慢一点。
6. **DSH → Paseo 的归档只对已导入会话生效**：DSH 里归档一个从未导入到 Paseo 的会话不会产生任何操作；恢复默认关闭。
7. **补消息靠重开 agent**：Paseo 的插件 API 不能直接往时间线追加一条用户消息，所以补历史只能是「重开一次会话 + replay」。重开会用 DSH 里最近 `historyMessages` 条消息重建时间线（默认 1000），更早的滚动历史在 Paseo 侧的缓存会被裁掉；DSH 里的原文不受影响。正在跑的会话不会重开。

## 验证

```bash
# 1. DSH 侧 socket 正常
ls -l ~/.dsh/paseo-remote.sock

# 2. 能力协商（应看到 question: true, permission: false）
node -e '
const net=require("net");const s=net.connect(process.env.HOME+"/.dsh/paseo-remote.sock");
s.write(JSON.stringify({id:"h",method:"hello",params:{protocolVersion:1}})+"\n");
s.on("data",c=>{console.log(String(c).trim());s.destroy();});
'

# 3. Paseo 侧插件状态
paseo plugin list

# 4. 看导入日志
tail -f ~/.paseo/daemon.log | grep import-sync
```
