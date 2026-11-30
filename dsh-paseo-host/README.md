# dsh-paseo-host

`paseo-dsh` 的 DSH 侧配套插件。**一个包做两件事**，替代原先分开安装的
`dsh-paseo-remote-host` 与 `dsh-paseo-workspace-sync`。

| 能力 | 作用 | 装在哪 |
|---|---|---|
| `host` | 本机 unix socket（0600），把 session controller 的 create / resolve / prompt / cancel / follow / list / archive 暴露给 `paseo-dsh` 的 remote transport | desktop / headless |
| `sync.ownership` | 把 Paseo 的 `paseo-dsh` 会话按 cwd 归到 DSH 工作区（缺失则按需新建） | desktop |
| `sync.syncArchive` | Paseo 已归档 → DSH 也归档 | desktop |
| `sync.syncTitle` | 把 Paseo 标题写回 DSH（只能改 live 会话） | paseo |
| `liveStatusWrite` / `liveStatusRelay` | stdio 模式下跨进程转发 running 状态（remote 模式下不需要，留作兜底） | paseo / desktop |

## 为什么合并

两块共享同一个 `workspaceRegistry` / `sessionPersistence`，分开装只是多一份
`package.json`、多一份 `cordis.patch.yml`、升级时多同步一次。合并后：

- 一个包、一次安装、一份版本号；
- `host` 与 `sync` 各自 `inject` 自己需要的服务，缺服务只少一块能力；
- remote transport 落地后，状态转发退化为 stdio 兜底，不用再维护两个包的开关矩阵。

## 安装

两个 profile 都要装，配置不同。

> **desktop profile 注意**：它的 `dsh.profile.bundles` 由 DSH 的插件管理器维护，手改
> `package.json` 会被同步回去。所以 `dsh-paseo-host` 在 desktop 上用
> `cordis.patch.yml` 的 `insert` 装载，不要加进 `bundles`。paseo profile 没有这个限制，
> 但用同一种方式更一致。

### desktop profile

```json
// ~/.dsh/profiles/desktop/package.json —— 只加依赖，bundles 不动
{
  "dependencies": {
    "dsh-paseo-host": "link:/path/to/paseo-dsh/dsh-paseo-host"
  }
}
```

```yaml
# ~/.dsh/profiles/desktop/cordis.patch.yml
- insert:
    - id: paseo-host
      name: dsh-paseo-host
      config:
        enabled: true
        host:
          enabled: true
          socketPath: ''
        sync:
          ownership: true
          syncTitle: false
          syncArchive: true
          intervalMs: 30000
        liveStatusWrite: false
        liveStatusRelay: true
```

### paseo profile

```json
// ~/.dsh/profiles/paseo/package.json
{
  "dependencies": {
    "dsh-paseo-host": "link:/path/to/paseo-dsh/dsh-paseo-host"
  }
}
```

```yaml
# ~/.dsh/profiles/paseo/cordis.patch.yml
- insert:
    - id: paseo-host
      name: dsh-paseo-host
      config:
        enabled: true
        host:
          enabled: false
        sync:
          ownership: false
          syncArchive: false
          syncTitle: true
          intervalMs: 10000
        liveStatusWrite: true
        liveStatusRelay: false
```

装完在 profile 目录执行一次 `pnpm install`，然后重启 DSH。

> `ownership` 必须只在 desktop 打开：`workspace.json` 是 single-layout，多进程
> 写会互相覆盖。

## 配置

分组写法（推荐）

```yaml
config:
  enabled: true
  host:
    enabled: true
    socketPath: ''        # 空 = <DSH_HOME>/paseo-remote.sock
    maxMessages: 20
    historyMessages: 1000   # 重开 agent 时重建时间线的窗口（条消息）
    debug: false
  sync:
    paseoRoot: ''         # 空 = ~/.paseo
    intervalMs: 30000
    initialDelayMs: 4000
    ownership: true
    syncTitle: false
    syncArchive: true
    unarchiveFromPaseo: false
    autoCreateWorkspace: true
    workspaceTitle: dirname      # dirname | display-name
    uuidOnlyFallback: true
    dryRun: false
    logFile: ''           # 空 = <DSH_HOME>/paseo-host.log
  liveStatusWrite: false
  liveStatusRelay: true
  statusIntervalMs: 5000
  statusTtlMs: 30000
  statusResendMs: 30000
```

扁平写法也接受（旧配置可直接迁移）：顶层 `socketPath` / `maxMessages` / `debug`
会进入 `host`，`ownership` / `syncTitle` / `syncArchive` / `intervalMs` 等会进入
`sync`。分组里显式写过的键优先，不会被顶层旧值覆盖。

## 诊断

两个日志文件，职责分开（合并后没有改名，避免丢掉升级前的排查历史）：

| 文件 | 内容 | 格式 |
|---|---|---|
| `~/.dsh/paseo-host.log` | 同步循环、归属、归档、标题、状态转发 | JSONL，单行 `{at, level, message, detail}` |
| `~/.dsh/paseo-remote-host.log` | socket 启动与请求诊断：`listening on ...`、`history replay:`、`slash menu:`、`created workspace for ...` | 纯文本，超过 256KB 自动重建 |

同步相关的关键行：

```
同步循环已启动            { pid, intervalMs, ownership, syncTitle }
桌面宿主在线，归属交由它负责  ← paseo 会话进程检测到 desktop 在写 workspace.json
已加入工作区：<title>
已归档：<sessionId>
已同步标题：<title>
```

预览不写入：

```bash
node lib/cli.js
```

## 与 `paseo-dsh` 的关系

`paseo-dsh`（Paseo 侧插件）通过 `~/.paseo/paseo-dsh-transport.json` 选择传输：

```json
{ "transport": "remote", "socketPath": "~/.dsh/paseo-remote.sock" }
```

不写这个文件就是 `stdio`，行为与只装 `paseo-dsh` 时一致；本插件的 `host` 部分
不会生效，`sync` 与 `liveStatus` 仍可用。

## 测试

```bash
node --test test/*.test.js
```

覆盖：同步计划（归属/归档/标题/内部会话/纯 uuid 兜底）、同步执行（attach /
archive / relabel）、状态读写与转发、配置归一化。
