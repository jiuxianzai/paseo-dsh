# Remote transport：模块化与标准化设计

状态：设计 + spike（不接主路径）
目标：让 paseo-dsh 的会话可以跑在**共享的 DSH Host**里（desktop / headless），而不是每个会话 spawn 一个 `dsh --profile paseo` 子进程。

---

## 1. 为什么需要这一层

现状（每个 Paseo agent 一个子进程）：

```
Paseo daemon ──stdio JSON-RPC── dsh --profile paseo（每个会话一个）
```

这带来三个结构性问题：

1. **DSH 看不到实时流**：`session/follow` 只订阅本进程的 `session/event`，Paseo 进程写的日志不会推给 desktop。
2. **写锁冲突**：`session.lock` 是跨进程 `flock`，Paseo 进程持有期间 desktop 不能接管。
3. **资源成本**：每个会话一个 Node 进程。

目标（Paseo 作为 Host 的另一个客户端）：

```
Paseo daemon ──transport──┐
                          ├─→ DSH Host（唯一会话宿主）
Phone / Web ──remote──────┘
```

要改的不是 Paseo Provider，而是它下面的**传输层**。所以先把传输层抽成契约，stdio 和 remote 都实现同一组接口。

---

## 2. 分层与依赖方向

```
paseo-plugin/
  server/
    provider.ts          # Paseo Provider：模型/模式/权限/问题 的协议适配
      ↓ 只依赖 DshSession
    session.ts           # DshSession：Paseo 语义 ↔ transport 事件
      ↓ 只依赖 HarnessTransport
    transport/
      contract.ts        # 契约：接口、能力位、错误、帧类型
      index.ts           # createTransport(kind)
      stdio.ts           # HarnessTransport 的 stdio 实现（包装 DshProcess）
      remote/
        protocol.ts      # remote 协议：方法名、帧、版本
        channel.ts       # RemoteChannel 抽象（可替换：HTTP/WS、relay、mock）
        transport.ts     # HarnessTransport 的 remote 实现
        mock-channel.ts  # spike / 契约测试用的内存通道
```

依赖规则：

- `contract.ts` **不依赖** `@getpaseo/plugin`，只依赖 DSH 的帧类型（从 `dsh-process.ts` 复用/下沉）。
- `stdio.ts` 和 `remote/*` 互不引用。
- `session.ts` 只认 `HarnessTransport`，不知道 stdio 还是 remote。
- 未来把 `transport/` 拆成独立 npm 包（`@paseo/dsh-transport`）时，不用改上面的依赖方向。

---

## 3. 契约（`server/transport/contract.ts`）

### 3.1 能力位

不同 transport 能提供的能力不同，不能假装都支持：

```ts
export interface HarnessCapabilities {
  catalog: boolean;
  commands: boolean;
  permission: boolean;
  presets: boolean;
  history: boolean;
  rewind: boolean;
  closeChild: boolean;
  usage: boolean;
  question: boolean;
  steering: boolean;
  images: boolean;
  plan: boolean;
}
```

- stdio：全 `true`（现有 bridge 都支持）。
- remote：`hello` 返回的位为准，transport 只保留保守基线（`history`、`commands`、`steering`、`question` 为 `true`，其余 `false`），连上后按 host 的答复合并。host 的 `question` 取决于 `userQuestions` 服务是否挂载，所以两边不会出现「声明了但收不到帧」。
- 调用一个能力位为 `false` 的方法 → 抛 `UnsupportedTransportCapabilityError`，由 `session.ts` 决定降级（隐藏菜单项/回退默认值），而不是运行时才炸。

### 3.2 接口

```ts
export interface HarnessTransport {
  readonly kind: 'stdio' | 'remote';
  readonly capabilities: HarnessCapabilities;

  start(): Promise<void>;
  catalog(): Promise<DshCatalog>;
  commands(): Promise<DshCommand[]>;
  permission(): Promise<DshPermissionCatalog>;
  presets(): Promise<DshPresetCatalog>;
  sessions(options?: DshSessionQuery): Promise<DshSessionSummary[]>;
  history(): Promise<DshHistoryEvent[]>;
  prompt(text: string, blocks: DshPromptBlock[], delivery: string, sessionId?: string): Promise<DshPromptResult>;
  cancel(sessionId?: string): Promise<void>;
  rewind(seq: number): Promise<{ sessionId: string }>;
  closeChild(sessionId: string): Promise<void>;
  usage(): Promise<DshUsage>;
  shutdown(): Promise<void>;
  kill(): void;
}
```

方法集合与 `DshProcess` 的公共 API 一一对应，这样 stdio 只是转发，行为零变化。

### 3.3 事件

沿用现有 `DshProcessHandlers` 的形状（`onEvent` / `onStatus` / `onQuestion` / `onApproval` / `onAssistantStream` / `onChild` / `onLog` / `onExit` / `onProtocolError`），下沉到 `contract.ts`。remote 实现负责把远程帧还原成同一组回调。

这样 `session.ts` 不需要改事件处理逻辑。

---

## 4. remote 协议（`remote/protocol.ts`）

### 4.1 版本与协商

```ts
export const REMOTE_PROTOCOL_VERSION = 1;
```

`start()` 第一步 `hello`，返回：

```ts
{
  protocolVersion: number;
  capabilities: Partial<HarnessCapabilities>;
  host: { id: string; version: string };
}
```

- 版本不匹配 → 明确报错（`REMOTE_PROTOCOL_MISMATCH`），不静默降级。
- 能力取服务端声明与客户端支持的**交集**。

### 4.2 RPC 方法

| 方法 | 说明 |
|---|---|
| `hello` | 版本/能力协商 |
| `session/open` | 创建或恢复会话（cwd、model、thinking、preset、workspaceId） |
| `session/prompt` | 发送消息（文本/图片/技能） |
| `session/cancel` | 中断当前 turn |
| `session/history` | 读历史（打开时 replay） |
| `session/events` | 订阅事件流（assistant、tool、status、question、approval） |
| `session/close` | 释放订阅（**不杀宿主会话**） |
| `session/list` | 导入列表 |
| `session/select-model` | 模型/思考档位 |
| `session/answer` | 回填提问卡片（`requestId` + `{ answers }`） |
| `session/approval` | 回填审批卡片（`requestId` + `{ behavior: allow\|deny }`） |
| `session/rewind` | 回退：fork 到指定 seq 之前的持久前缀，返回新 sessionId |
| `session/current-seq` | 当前事件 seq，用于给用户消息附加回退 token |
| `session/status` | 当前 running/idle 快照：`status` 帧只在状态变化时推，连接发生在 turn 中途时要靠它补一次（打开后读两次：注册前一次、注册后强制再发一次） |
| `session/command` | 斜杠命令（**未实现**：会让 `runCommand` 抛 `UNSUPPORTED_CAPABILITY`） |

斜杠菜单里的 skill **不单独走 RPC**：`session/open` 的回包带 `commands`，装的是本会话可见的
user-invocable skills（`skills.list({ cwd, scope: agent })` 过滤 `invocation.userInvocable`）。
skill 选中后按 DSH 的既有语义当 `/name` 文本发下去，由 DSH 的 skill 工具注入，所以 remote 通道
不需要实现 `session/command`。宿主侧读失败或超过 4 秒回空数组——菜单是增强项，不能让 open 失败。

### 4.3 重连语义

已实现（`RemoteTransport.#call` + `UnixSocketChannel.disconnect`）：

- 连接断开或请求超时 → 断开 channel，重连一次，重放 `session/open`（幂等），再重发原请求。
- 只有「连接形状」的错误会重试（`timed out` / `socket closed` / `EPIPE` / `ECONNREFUSED`…）；协议版本不匹配、能力不支持直接抛出，不掩盖。
- 重连时的 `session/open` **不再携带 provider/model**，避免把用户在输入框里选的模型重置回开session 时的路由。
- `prompt` 的 `requestId` 由客户端生成并在重试间保持不变，宿主按它去重，所以重发不会把同一条消息入队两次。
- 断线期间的事件不会补（`session/history` 尚未实现），重连后从新事件继续。

为什么必须这样：DSH 桌面端重启会杀掉 unix socket 的宿主进程，但旧 socket 在半开状态下仍能接受写入，
请求就会一直挂到 60 秒超时。表现是「旧会话发消息没反应，新建会话正常」。

- 宿主会话不随连接关闭：`close` 只退订。
- 宿主重启 → 重连后 `session/open` 恢复同一会话；会话文件仍在时不会丢历史。

### 4.4 错误模型

```ts
type RemoteErrorCode =
  | 'REMOTE_UNREACHABLE'
  | 'REMOTE_AUTH_REQUIRED'
  | 'REMOTE_PROTOCOL_MISMATCH'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_LOCKED'
  | 'UNSUPPORTED_CAPABILITY'
  | 'HOST_UNAVAILABLE';
```

`SessionLocked` 对应宿主上的 `flock` 冲突，直接告诉 Paseo「会话被另一个宿主持有」，而不是笼统失败。

---

## 5. 两条 remote 通道（实现可替换）

`RemoteChannel` 是唯一与网络相关的抽象，`RemoteTransport` 不关心底层是 HTTP/WS、relay 还是 IPC。

### R1：复用 `ds-harness-remote` 的 client 栈（跨机）

- 优点：协议成熟、支持多客户端、P2P/relay、手机端已经在用。
- 成本：`@dsh-remote/client-core` 依赖 `protocol` + `webrtc`，目前都是 workspace 包（未发布），需要 vendor 或跟随上游；WebRTC + 端到端加密的调试成本高。

### R2：桌面端额外开一个 loopback gateway（本机，推荐先做）

- 事实：DSH Desktop 是 Electron，**不监听 HTTP**，`dsh-host-webserver` 说明里明确「Electron loads dist over file:// and carries fetch over an IPC bridge」。
- 做法：在 desktop profile 额外插入一个 `dsh-host-webserver` 行（`127.0.0.1` + `port: 0` 或固定端口）+ `api-remotes`，只对本机暴露 typert gateway；Paseo 用 `RemoteChannel` 直连。
- 优点：无 relay、无 WebRTC、低延迟，正好覆盖「Paseo 和 DSH 在同一台 Mac」的主场景。
- 成本：需要验证 Electron 下能否安全地额外挂一个 loopback listener，以及认证方式（本机 token / 仅 loopback + 一次性 secret）。

**建议**：spike 先做 R2；R1 作为后续跨机方案，接口不变。

**实测结论（2026-11-28）**：R2 在 desktop 上不可行，已回滚实验。

- 在 `~/.dsh/profiles/desktop/cordis.patch.yml` 额外插入一个 `dsh-host-webserver` 行（`127.0.0.1:3081`）后，loader 报告该行 `active`，但端口不监听，`GET /api` 连不上。
- 原因与 `dsh-client-connection` 的说明一致：Electron 版用 **IPC carrier**，`webStartup` 走 shell-owned carrier，不启动 Web 栈；单独插一个 `host-webserver` 行不会得到可用的 HTTP/WS gateway。
- 要强行在 Electron 里开 Web carrier，需要替换 desktop 的 connection carrier，侵入性高、容易影响现有 UI 和远程访问，性价比低。
- 因此 remote 通道回到 **R1：复用 `ds-harness-remote` 的 client 栈**。它本来就是「多个 client 连同一个 Host」的产品，手机端已经在用同一条链路。

**R1 调研后的修正（2026-11-28）**：`ds-harness-remote` 的公开出口（`public.d.ts` / `./client`）只提供 DSH 插件入口和浏览器 bundle，不含 Node 侧的 `ClientConnection` / identity / pairing / Noise / WebRTC 栈。直接复用它需要 vendor `client-core` + `protocol` + `webrtc` 再加 identity 与配对，成本高于收益。

因此实际采用 **R1'：本地 unix socket host bridge**：

```
Paseo daemon ── unix socket（0600）── DSH desktop Host
                                        └─ sessionController.create / prompt / cancel / follow
```

- Host 侧新增 `dsh-paseo-host` 包（cordis bundle），只监听 `~/.dsh/paseo-remote.sock`，文件权限即认证。
- Paseo 侧新增 `UnixSocketChannel`，实现既有的 `RemoteChannel` 契约；`RemoteTransport` 不变。
- 不引入 HTTP、WebRTC、relay、配对，也不碰 Electron 的 IPC carrier。

**端到端实测（2026-11-28）**：

- `session/open` → 在 desktop 进程里创建会话并归入该 cwd 对应的工作区；
- `session/prompt` → 收到完整的 `turn/start`、`user/message`、`assistant/message`、`turn/end` 事件流；
- assistant stream 的 `start` / `chunk` / `end` 正常；
- `status` 从 `running` 回到 `idle`；
- `session/archive` 能清理测试会话。

会话归属、实时事件、运行状态都不再依赖补偿逻辑。

**如何切到 remote（spike 现状）**：

```bash
# 1. desktop 装 dsh-paseo-host（见 dsh-paseo-host/README.md）
# 2. Paseo 侧写传输选择（socketPath 支持 ~，默认就是 ~/.dsh/paseo-remote.sock）
cat > ~/.paseo/paseo-dsh-transport.json <<'EOF'
{ "transport": "remote", "socketPath": "~/.dsh/paseo-remote.sock" }
EOF
# 3. 重启 Paseo，让插件重新加载
```

- `DshSession.open()` 已经通过 `createTransport()` 选择 stdio / remote；不写这个文件时默认仍是 stdio。
- remote 模式下会话在 desktop 进程里 live，DSH 手机端能看到实时输出和「运行中」，不再需要 workspace-sync 的补偿。
- 回退：删掉 `~/.paseo/paseo-dsh-transport.json`，重启 Paseo。

---

## 6. 配置

provider 配置新增（全部可选，默认保持现状）：

```json
{
  "transport": {
    "kind": "stdio",
    "remote": {
      "url": "http://127.0.0.1:3081",
      "token": "…",
      "workspaceId": "…",
      "reconnect": { "enabled": true, "maxDelayMs": 15000 }
    }
  }
}
```

规则：

- 不写 `transport` → `stdio`，行为与现在完全一致。
- `kind: "remote"` 但 `url` 缺失 → 启动时报明确错误，不静默回退（避免用户以为在用 remote）。
- 全局开关保留：环境变量 `DSH_PASEO_TRANSPORT=stdio|remote` 优先级低于显式配置。

### 6.1 内部插件会话固定走 stdio（不进 Host）

Paseo 自己的插件会在后台跑短对话，例如 better-paseo 的 `title-helper`：

```
cwd = ~/.paseo/plugin-data/better-paseo/title-helper
```

它们不是用户会话。如果走 remote，就会在 DSH 的会话列表里多出一条几乎和真实会话一样的记录，
并且每轮结束都会触发宿主的 `turn/end` 通知（Bark 等），造成「一次提问两条会话、两次通知」。

所以 `provider.ts` 在建会话前先判断 cwd：

```ts
const internal = isPaseoInternalCwd(config.cwd);
const env = internal
  ? { ...(config.env ?? {}), DSH_HOME: prepareInternalDshHome() }
  : (config.env ?? {});
```

- 传输固定 `stdio`，不会在 desktop 里创建 agent；
- `DSH_HOME` 指向 `<DSH_HOME>/paseo-internal`，会话文件、工作区注册表、通知事件全部隔离；
- 隔离 home 用软链接共享主 home 的 `profiles`、`.credentials.yaml`、`.env`、`.agent-presets`、`skills`，
  不需要第二份模型配置；
- 隔离 home 里的会话日志保留 7 天，过期自动清理。

判断规则在 `server/internal-session.ts`，工作区同步逻辑 `dsh-paseo-host/lib/plan.js` 里有一份同样的
cwd 判断：desktop 侧看到属于内部 cwd 的遗留会话只归档、不建项目。

---

## 7. 分发

- 仍然只发布一个 npm 包 `paseo-dsh`（`files` 已包含 `server/`），transport 作为子目录随包发布，用户升级无感。
- `transport/contract.ts` 不引用 Paseo 类型，未来可以原样抽成独立包；抽包时 `session.ts` 的 import 换一行即可。
- remote 通道作为**可选能力**：不配置不加载，不增加现有用户的启动成本。
- 文档：`OVERVIEW.md` 增加「Transport」一节；README 增加配置示例和故障排查（`REMOTE_*` 错误码）。

---

## 8. 迁移与回退

1. 新增 `transport/` 目录，**不动** `session.ts` / `provider.ts`。
2. 用 `test/transport-contract.test.cjs` 对 stdio 和 remote（mock channel）跑同一套契约测试。
3. 通过一个开关把 `DshSession.open()` 里的 `new DshProcess(...)` 换成 `createTransport(...)`：
   - 默认 `stdio`；
   - 出问题改配置即可回退，不需要改代码。
4. remote 通过验收后，再改默认值。

---

## 9. 测试策略

- **契约测试**：同一组用例分别跑 `StdioTransport`（fixture 子进程）和 `RemoteTransport`（mock channel），断言方法调用、事件顺序、错误码一致。
- **能力降级**：能力位为 false 的方法必须抛 `UnsupportedTransportCapabilityError`，且 `session.ts` 的降级路径有单测。
- **重连**：mock channel 主动断开 → 重连 → `session/open` 幂等 → 事件从 `lastSeq` 续订。
- **锁冲突**：mock `SESSION_LOCKED` → 映射到 Paseo 的可读错误。
- **回归**：现有 `test/process.test.cjs`（stdio）必须保持全绿。

---

## 10. 分阶段与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| S0 | 本设计 + contract + stdio 适配 + mock remote + 契约测试 | 现有测试全绿；契约测试双跑通过 |
| S1 | R2 loopback gateway 原型：desktop 额外监听；`RemoteChannel` 实现 hello/open/prompt/events/cancel | Paseo 里跑通一条消息，DSH 手机端实时看到同一会话 |
| S2 | 权限、问题、模型/思考、steering、图片 | 双向权限卡片/问题卡片；模型切换生效 |
| S3 | preset、plan、命令/技能菜单、统计 | 与 stdio 功能对齐 |
| S4 | 旧会话导入、重连、错误码、文档 | 293 个历史 paseo 会话可导入；故障可读 |
| S5 | 默认切 remote（stdio 保留） | 无感升级，配置回退可用 |

---

## 11. 开放问题

1. **R2 的认证**：仅 loopback + 一次性 secret，还是复用 DSH 的设备 token？
2. **Desktop 生命周期**：remote 模式下 desktop 重启会中断 Paseo 会话，是否接受？（手机端本来也依赖 desktop。）
3. **标题归属**：remote 会话由宿主生成标题，Paseo 是沿用还是覆盖？建议沿用宿主标题，Paseo 只做展示。
4. **旧会话映射**：Paseo 的 `pluginProviderPersistence.sessionId` 直接作为宿主 sessionId 复用，还是新建映射表？
5. **是否保留 `dsh-paseo-bridge`**：stdio 模式继续用；remote 模式不加载，包里保留但文档标注 legacy。

---

## 12. Spike 状态（本次）

已落地，全部新增文件，未改 `session.ts` / `provider.ts` 主路径：

```
paseo-plugin/server/transport/
  contract.ts              # HarnessTransport / 能力位 / UnsupportedTransportCapabilityError
  stdio.ts                 # StdioTransport：DshProcess 的纯转发
  index.ts                 # createTransport(kind, options, { channel })
  remote/
    protocol.ts            # 协议版本、方法名、帧、错误码
    channel.ts             # RemoteChannel 抽象
    mock-channel.ts        # 契约测试 / spike 用内存通道
    unix-socket-channel.ts # R1' 本地 unix socket 客户端
    transport.ts           # RemoteTransport（hello/open/prompt/cancel/history/select-model/close）
dsh-paseo-host/            # R1' Host 侧 + 工作区同步：unix socket → sessionController
paseo-plugin/test/transport-contract.test.cjs
paseo-plugin/test/unix-socket-channel.test.cjs
docs/REMOTE-TRANSPORT.md
```

验证：

- `node --test test/transport-contract.test.cjs`：8/8
- `node --test test/unix-socket-channel.test.cjs`：3/3
- `npm test`：全绿
- `npx tsc --noEmit`：通过
- **真实端到端**：desktop 上 `session/open + prompt` 跑通，事件流、assistant stream、status、archive 全部正常

尚未做（S2 及以后）：

- `DshSession.open()` 换成 `createTransport()`
- 权限请求 / 问题卡片转发
- `session/history`（打开会话时的历史 replay）
- 能力降级 UI
- 旧会话导入、重连、锁冲突映射

