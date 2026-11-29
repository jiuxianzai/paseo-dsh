# Import sync: DSH → Paseo

Paseo 里看到的「工作区 + 会话」原本只有一个来源：在 Paseo 里新建的会话。
反过来，在 **DSH 桌面端 / 手机端 / CLI** 建的会话，Paseo 之前看不到。

这个模块把那个方向补上：定期从 DSH 宿主列出会话，把**还没出现在 Paseo 的**会话
用 `paseo import` 导进来。导入后：

- 会话出现在 Paseo 的会话列表里，标题取 DSH 的会话标题；
- 落到 **其 cwd 对应的 Paseo workspace**（没有就创建），所以「工作区」也一起同步了；
- 历史消息从 DSH 会话回放，和 Paseo 原生会话一样可以继续发消息。

> 一句话：Paseo 和 DSH 看到的是**同一个会话**，不是两份拷贝。

## 什么时候跑

两套触发，一起用：

1. **事件触发**（主路径）：`fs.watch` 监听 `$DSH_HOME/sessions`。DSH 每落一个会话事件
   都会写 session 日志，所以「新建会话」和「发出第一条消息」都会以文件事件的形式
   到达。事件去抖 1.5 秒，且两次实际运行至少间隔 8 秒，实测新会话约 **2 秒**内进入
   Paseo。
2. **兜底轮询**：插件加载后 20 秒跑一次，之后每 `pollMs`（默认 **120 秒**）一次。
   用来覆盖漏掉的事件（宿主重启、插件重载、watch 失效、在别的机器上建的会话）。

其它规则：

- 每轮最多导入 `maxPerRun` 个（默认 3），避免一次回填把 daemon 拖住；
- DSH 桌面宿主没启动（`paseo-remote.sock` 不存在）、或 transport 还是 `stdio`
  时，整轮直接跳过——没有宿主就没法 resume 会话，重试也没意义；
- 某一轮失败只记日志，不影响 provider，也不会让插件崩掉；
- 空白会话（`blank`）不会导入：新建了会话但还没发消息时，那一轮会跳过它，
  等第一条消息落盘后再导入。

## 配置

文件：`~/.paseo/paseo-dsh-import-sync.json`（不存在时用默认值）。

```json
{
  "enabled": true,
  "pollMs": 120000,
  "sinceDays": 7,
  "maxPerRun": 3,
  "workspaceMode": "per-session",
  "includeArchived": false,
  "includeSubagents": false,
  "includeBlank": false,
  "runningFirst": true,
  "syncArchive": true
}
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关。设为 `false` 后下一轮开始什么都不做 |
| `pollMs` | `120000` | 兜底轮询间隔，最小 5000；正常情况靠文件事件，不用等它 |
| `sinceDays` | `7` | 只看最近 N 天有更新的会话；`0` = 不限（首次回填可能很长） |
| `maxPerRun` | `3` | 每轮最多导入几个；`0` = 不限（不推荐） |
| `workspaceMode` | `"per-session"` | `per-session`：每个会话建一个独立 workspace（标题=会话标题），侧边栏直接可见，和 Paseo 原生行为一致；`shared`：复用 cwd 所属的 workspace，同目录会话堆在一行里 |
| `includeArchived` | `false` | 是否也导入已归档的 DSH 会话 |
| `includeSubagents` | `false` | 是否也导入子会话（subagent） |
| `includeBlank` | `false` | 是否也导入空白会话 |
| `runningFirst` | `true` | 正在运行的会话排在前面优先导入 |
| `syncArchive` | `true` | DSH 归档一个已导入的会话时，把对应 Paseo agent 也归档（反向由 `dsh-paseo-host` 的 sync 负责） |

配置在每轮开始时重新读取，改完不用重启 Paseo。

## 去重与账本

两个机制一起用：

1. **已导入检测**：扫 `~/.paseo/agents/*/*.json`，看有没有这个 DSH 会话的
   persistence handle。有就跳过。
2. **账本**：`~/.paseo/paseo-dsh-import-sync-state.json` 记录每个处理过的
   sessionId 和当时的 `updatedAt`。

账本解决的是「你在 Paseo 里删掉一个导入的会话，下一轮它又冒出来」这件事：
只要 DSH 会话的 `updatedAt` 没往前走，就不再导入。会话有了新活动（时间戳变大）
才会重新评估，这通常正是你想要的。

## 过滤规则

一个 DSH 会话要满足全部条件才会被导入：

- 不在 `archivedSessionIds` 里（除非 `includeArchived`）；
- 不是 subagent 子会话（除非 `includeSubagents`）；
- 不是空白会话（除非 `includeBlank`）；
- 有 cwd；
- 在 `sinceDays` 窗口内；
- Paseo 里目前没有它的 agent 记录；
- 账本里没有「同样或更新的 updatedAt」记录。

## 和 workspace-sync 的关系

另一个组件 `dsh-paseo-host` 的 sync 部分是**反方向**的（Paseo → DSH）：把 Paseo
会话挂到 DSH 的工作区里，并同步归档状态。

两个一起用时注意一条链路：

```
在 Paseo 归档一个（由本模块导入的）会话
  → workspace-sync 把它同步归档到 DSH
```

如果你只想在 Paseo 里「收起来」而不希望 DSH 也归档，把
`dsh-paseo-host` 的 `sync.syncArchive` 关掉。

DSH → Paseo 方向是**单向**的：这里不会因为 DSH 归档就把 Paseo 的 agent 归档。

## 日志与排查

插件日志里带 `[dsh-paseo] import-sync` 前缀：

```bash
tail -f ~/.paseo/daemon.log | grep import-sync
```

常见输出：

```
import-sync picked 3 of 1375 sessions
import-sync imported 9ae0504b-... -> 7674cafa-...      # 成功
import-sync already imported session-...                # 已有记录，记账后跳过
import-sync import failed <id> (1/3): <原因>            # 同一会话最多重试 3 次
```

失败常见原因：

| 现象 | 原因 |
|---|---|
| `connect ENOENT .../paseo-remote.sock` | DSH 桌面端没启动；启动后下一轮自动恢复 |
| `Invalid plugin provider persistence handle` | 调用方式不对（正常走 CLI 不会出现） |
| `Provider session is already imported` | 正常，已记入账本 |
| `paseo CLI not found` | 插件找不到 CLI；设 `PASEO_CLI=/path/to/paseo` |

## 关闭

```json
{ "enabled": false }
```

或者删掉配置文件并把 `enabled` 设成 `false`。已经导入的 agent 不会自动回滚——
它们是 Paseo 里正常的 agent，按普通方式归档或删除即可（注意上面 workspace-sync
联动归档那条）。

## 为什么默认走 daemon，CLI 作为 fallback

`import_agent_request` 是 daemon RPC，但插件 SDK（`PaseoApi`）只暴露
agents / workspaces / terminals，没有 import。所以同步器直接用
`@getpaseo/client/node` 开一条本地 daemon 连接（读同一份 `~/.paseo/local-credential`），
既能导入，也能带 `workspaceId` 落进独立 workspace：

- 不用绕过 SDK 私自拼协议；
- 导入的 workspace 选取、resume、历史回放全部由 daemon 自己完成；
- 客户端已作为 `dependencies` 内置，随插件一起打包，不依赖宿主环境。

`paseo import` CLI 保留为 fallback：daemon 连不上、凭据缺失，或客户端模块
加载失败时自动退回 CLI。代价是退回合并 workspace（同目录会话堆在一起），
每个会话多一个短命进程，已用 `maxPerRun` 限流。

CLI 定位顺序：`PASEO_CLI` → 从当前可执行文件推出 app bundle 内的
`Contents/Resources/bin/paseo` → `PATH`。
