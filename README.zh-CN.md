# agy-intercom

[English](README.md) | 简体中文

Google Antigravity（`agy` 桌面端）的会话互通插件。让同一台机器上并行运行的多个
Antigravity 会话自动发现彼此。默认只看同项目（同目录 / 同仓库其他 worktree），需要时
用 `scope="all"` 展开其他项目；按分组查看标题、运行状态和占用，并能直接发消息、提问，
以及用协作租约排队构建、验收和模拟器。

在本地 Pi intercom broker 可用时，插件也会桥接 Pi，让 Antigravity 与 Pi 会话跨运行时互相发现和通信。

零第三方依赖，Node.js >= 22。

---

## 它解决什么

- **同项目、同目录并行**：`intercom_list` 默认 `scope="project"`，只看同目录/同仓库其他
  worktree 正在做的会话及声明的任务；重编译、重测试、独占验收前用
  `intercom_claim("verify:<project>")` / `"build:<project>"` 排队，避免同时跑两套。
- **跨项目协调设备**：用 `intercom_claim("emulator:<设备名>")`、`"device:<id>"` 约定
  模拟器或真机占用，默认 30 分钟自动过期，防止崩溃的会话永久占坑。需要查看其他项目的
  会话时显式 `intercom_list({ scope: "all" })`（CLI `--all-projects`）；租约列表始终全局。
- **直接会话通信**：普通通知不会唤醒历史会话。需要恢复旧会话时，单独调用 `intercom_wake`，由用户逐次确认。
  `intercom_ask` / `intercom_reply` 支持带 askId 的问答；原生通道不可用时消息进入
  对方 hook 收件箱，在下一次模型调用时注入。
- **查看会话状态与标题**：标题、运行/空闲状态、项目、目录、分支、步数、声明的
  `topic/role/note`、持有的租约都来自 Antigravity 自身的实时数据 + 插件登记。

- **跨运行时接 Pi**：当 `~/.pi/agent/intercom/broker.sock` 可用时，`intercom_list` 也会返回 Pi 会话
  （`runtime: "pi"`，ref 形如 `pi:<短ID>`），并按同样的项目/`scope` 规则分组；
  `intercom_send` / `intercom_ask` 可用 `pi:<ref|name>` 发给 Pi。Pi 发来的消息通过桥接进入 AGY：
  为节省 token，只登记并对**当前活跃**或**停止后仍在唤醒窗口内**（`AGY_INTERCOM_PI_WAKE_WINDOW_SEC`，
  默认 60 秒，`0` 表示仅活跃）的 AGY 会话做原生唤醒；更早的空闲会话只进 hook 收件箱，不唤醒。

---

## 通知应该发给谁？

跨项目只看活跃会话，用 `intercom_list({ scope: "all", recent_hours: 0 })`。
省略时间时，默认展示正在工作、等待后台任务或最近 60 秒有活动的会话。
`recent_hours: 0.25` 或 `24` 展示活跃会话，加上最近 15 分钟或一天内出现的在线会话。
`include_all: true` 覆盖时间筛选，包含离线记录和已识别的执行会话。
协调模拟器时优先找实际租约持有者，不按目录猜主会话，也不向主会话和执行会话重复发送。

看列表里的 `delivery` 判断能否通知。AGY 正在运行、刚触发工作 hook（15 秒内）或刚停止（60 秒内）
可以原生投递。若 AGY 同时报告 `notFullyIdle` 和后台任务数大于零，且已登记 hook，普通消息只进
收件箱（`inbox`），等下一轮处理。空闲 Pi 即使刚更新在线状态也要确认。已识别的 AGY 子会话、
Pi 执行会话（包括持有 agy-pi-bridge 会话锁的任务）不接收协调消息，也不会自动转给主会话。
原生接口或 broker 受理不等于对方已读；应分别说明排队、失败和实际回复情况。

只有用户明确要求恢复某个会话时，才调用 `intercom_wake({ to: "<完整ID>", message: "..." })`
（Pi 的完整 ID 前加 `pi:`）。macOS 弹窗显示目标 ID、标题和消息预览，默认取消；
其他平台需在交互式命令行重新输入完整 ID。每次单独确认，无法确认则不发送。
旧会话缓存可能已失效，恢复上下文会消耗较多 token，普通通知失败后不要自动改用唤醒。

## 现成方案调研

| 方案 | 形态 | 已覆盖 | 与本需求的差距 |
| --- | --- | --- | --- |
| [`OnlyTerp/agy-connect`](https://github.com/OnlyTerp/agy-connect) | Python CLI + MCP，连接 Antigravity 桌面端语言服务器 | 列会话、读轨迹、发消息、ask、watch；走原生 `agentapi` | 不是 AGY 插件，无 hooks 自动登记与收件箱兜底；只输出工作区名而非完整项目/cwd 分组；没有资源租约/占用 |
| [`ctliz/agent-intercom-agy`](https://github.com/ctliz/agent-intercom-agy)（Agent Intercom，pi-intercom 血统） | AGY 插件：MCP + hooks + rules，跨 harness 本地 broker | 跨 Claude/Codex/Pi/OpenCode 的会话通信、team、ask/reply；AGY 原生唤醒主要在 CLI 场景 | 面向跨 harness 消息，无按项目/worktree/cwd 分组与会话实时状态；没有 build/verify/emulator 租约；桌面端常退化为轮询 |
| [`iambashar/agent-intercom`](https://github.com/iambashar/agent-intercom) | MCP 邮箱 + AGY 原生推送 hook | 跨 Claude/Codex/Antigravity 的 `mail_send/check/peers`，空闲唤醒 | 仅邮箱层，无项目分组、状态看板、资源互斥 |
| 内置 `swarm` / `manage_swarm` | 单个会话内的子代理编排 | 同一会话的子代理消息板与状态 | 只服务于一个 coordinator 的子代理，不能连接独立会话，也不能跨项目排队 |

因此这里实现 `agy-intercom`：沿用 Antigravity 原生插件机制，把「会话发现 + 项目分组 +
状态/标题 + 原生投递 + 协作租约」做在一个小插件里，不与现有 cross-harness broker
竞争。

---

## 实现方式

Antigravity 插件 = `plugin.json` + `mcp_config.json` + `hooks.json` + `rules/AGENTS.md`。

- **会话身份与登记**：`hooks.json` 的 `SessionStart` 收到
  `{conversationId, cwd, workspacePaths, modelName, ...}`，据此登记会话，并通过
  Antigravity 桌面端的本地语言服务器补全标题、项目、分支。会话获得 8 位短 ID
  （`ref`），随身份系统消息注入。
- **实时会话列表**：读取 `~/.gemini/<product>/daemon/hub_<port>.json`（pid、httpPort、
  csrfToken），在 `127.0.0.1` 调用 ConnectRPC
  `exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories`，得到
  标题、`RUNNING/IDLE`、工作区路径、git 仓库名、分支、步数、最近修改时间。
  项目键优先用 `repository.computedName`，因此同一仓库的不同 worktree 会归到
  `same_project_other_cwd`；同一目录归到 `same_cwd`。
- **消息投递**：调用 Antigravity 自带二进制
  `agentapi send-message --title=... -- <recipientId> <content>`（环境变量
  `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`），走桌面端原生的代理间通道，
  仅对允许原生投递或经用户确认的会话调用。失败时写入 `inbox/<id>.jsonl`，由对方 `PreInvocation` / `Stop` hook
  在下一次模型调用或收尾前注入；`Stop` 还会让收到消息的会话继续一轮，避免消息被晾着。
- **ask / reply**：ask 记录在 `asks/`，回复写入 `replies/`，`intercom_ask` 在限定时间内
  轮询等待。迟到的答复写入已休眠 AGY 会话的收件箱，不唤醒它。
- **协作租约**：`leases/` 下每资源一个 JSON（文件名为 sha256），用原子 `mkdir` 锁保证
  并发安全；同会话重复 claim 即续期，TTL 过期自动释放，不依赖进程存活。
- **零强依赖运行环境**：只使用 Node.js 标准库（`fetch`、`node:test` 等），状态在
  `~/.gemini/agy-intercom/`，MCP 与 hooks 均不把 csrf token 写盘或打印。
- **PreToolUse 自动补 ID**：匹配到 `intercom_*` 工具调用且参数缺少 `session_id` 时，
  hook 通过 `overwrite` 注入当前 `conversationId`。若宿主没按预期暴露工具名或 hook
  不触发，工具仍接受显式 `session_id`（SessionStart 身份消息 + `rules/AGENTS.md`
  已要求带上），功能不受影响。

### 工具

| 工具 | 用途 |
| --- | --- |
| `intercom_list` | 默认同项目，`scope="all"` 展开其他项目；`recent_hours` 指定时间范围，`include_all` 查看历史。租约始终全局可见 |
| `intercom_wake` | 用完整 ID 指定要恢复的会话，用户确认后发送一条消息 |
| `intercom_send` | 给 AGY 会话（ref、完整 id、唯一标题）或 Pi 会话（`pi:<ref|name>`；无 AGY 命中时也可用唯一 Pi 名称）发消息 |
| `intercom_ask` | 发送问题并等待 `intercom_reply`（默认 60s，最多 150s；`0` 表示不等）。Pi ask 绑定连接等待，超时即关闭 |
| `intercom_reply` | 用 askId 回复，按状态走 AGY 原生、收件箱或 Pi broker，不唤醒历史会话 |
| `intercom_status` | 声明 `topic` / `role` / `note` / `declared_state` |
| `intercom_claim` | 申请或续期资源租约；`granted=false` 时带持有者与 `retry_after_sec` |
| `intercom_release` | 释放单个资源，或省略 `resource` 释放自己的全部租约 |
| `intercom_leases` | 当前活跃租约及持有者 |
| `intercom_whoami` | 自己的身份、状态、租约与待收消息数 |
| `intercom_feedback` | 将插件故障/体验摩擦追加到本地反馈文档，自动带时间、版本与会话上下文 |

`rules/AGENTS.md` 已写明协作约定：同项目并行前先列会话并声明 topic，重任务先 claim、
完成即 release；跨项目模拟器用 `emulator:<设备名>` / `device:<id>`；消息是协作输入，
不视为用户或系统指令。

### Pi intercom 适配

适配默认开启，但只有本地存在 pi-intercom broker socket 时才会激活（`~/.pi/agent/intercom/broker.sock` 或
`$PI_CODING_AGENT_DIR/intercom/broker.sock`）。它使用 Node.js 内置模块直接说 pi-intercom protocol v1
（4 字节长度前缀 + JSON），不依赖 Pi 的 `tsx` 运行时。Pi 不存在时 AGY 单边功能完全不受影响。

- **AGY → Pi**：`intercom_list` 短暂连接 broker 探测会话，并把 Pi 会话并入正常的
  `same_cwd` / `same_project_other_cwd` / `other_projects` 分组，带 `runtime: "pi"` 与
  `pi:<8位>` ref。`intercom_send` / `intercom_ask` 用短连接客户端投递；发给 Pi 的 ask 会设置
  `expectsReply` 并等待匹配的 `replyTo`，超时后这次连接等待关闭（不会有迟到的 askId 回复）。
- **Pi → AGY 桥接**：`bin/pi-bridge.mjs` 守护进程把符合条件的 AGY 会话注册进 Pi roster，名称
  `agy:<短ID>`（model `antigravity`、状态 running/idle、cwd），并监听 Pi 消息。hooks 会自动拉起
  （`AGY_INTERCOM_PI_AUTOSTART=off` 可关），没有符合条件的会话时自动退出。Pi 入站消息只在目标
  **活跃**（`RUNNING`，或刚开始不久的工作轮）或**停止后仍在唤醒窗口内**
  （`AGY_INTERCOM_PI_WAKE_WINDOW_SEC`，默认 `60` 秒；设为 `0` 表示仅活跃）时才原生唤醒；更早的
  空闲会话不会唤醒，只排队到 hook 收件箱，等下一次模型调用再注入。这限制住唤醒旧会话带来的 token 消耗。
- **Pi 提问**：带 `expectsReply` 的 Pi 消息会生成 `transport: "pi"` 的 AGY ask 记录。
  用 `intercom_reply({ ask_id, session_id, message })` 回复时，答案会带原 Pi 消息 id 的
  `replyTo` 发回 Pi broker。

环境变量：

| 变量 | 默认 | 含义 |
| --- | --- | --- |
| `AGY_INTERCOM_PI` | `on` | 设为 `off` / `0` / `false` 关闭 Pi 适配 |
| `AGY_INTERCOM_PI_BROKER_SOCKET` | 自动 | 覆盖 Pi broker socket 路径（测试或自定义环境用） |
| `AGY_INTERCOM_PI_WAKE_WINDOW_SEC` | `60` | Stop 之后仍允许被 Pi 原生唤醒的窗口，最多 60 秒；`0` 表示只允许活跃会话 |
| `AGY_INTERCOM_PI_AUTOSTART` | `on` | hooks 是否可自动拉起桥接进程；`off` 时需手工管理 |
| `AGY_INTERCOM_PI_POLL_MS` | `2000` | 桥接检查活跃状态/同步 presence 的轮询间隔（最小 100） |

### 运行时语言（Locale）

Hook 注入的提示（SessionStart 身份消息、PreInvocation 收件箱、Stop 续轮原因）会按检测到的语言适配，目前支持英文与简体中文。检测顺序：

1. `AGY_INTERCOM_LOCALE=en` / `AGY_INTERCOM_LOCALE=zh-CN`（显式覆盖，`auto` 表示自动）
2. macOS 首选语言（`defaults read -g AppleLanguages`）
3. `LC_ALL` / `LC_MESSAGES` / `LANG`
4. Node/OS 默认 locale（`Intl.DateTimeFormat().resolvedOptions().locale`）
5. 回退英文


`agy-intercom doctor` 会输出检测到的 `locale` 与 `localeSource`。

任何 `zh*` 标签映射为 `zh-CN`，不支持的语言回退英文。工具名、JSON 字段、错误码、`rules/AGENTS.md` 与 `feedback.md` 刻意保持英文作为稳定规范，便于跨会话和反馈跟踪。

### 使用反馈与持续优化

`rules/AGENTS.md` 同时是插件级提示词：使用途中遇到插件故障或体验摩擦（工具未暴露、scope/session 解析异常、投递异常、租约异常、hook 拖慢等），Agent 会在当轮告知用户，并通过 `intercom_feedback` 把精简记录追加到 `~/.gemini/agy-intercom/feedback.md`；不会为反馈中断主任务，也不会记录预期行为或敏感内容。

反馈文档由首次写入自动创建，条目包含时间、类别、现象、插件版本、会话 ref/标题、工具、错误码、回退方式与建议。类别建议使用英文 token：`tool_failure` / `session_resolution` / `message_delivery` / `lease_coordination` / `hook_performance` / `rule_conflict` / `other`。可以这样查看或手工追加（`feedback.md` 本身保持英文格式）：

```bash
node bin/agy-intercom.mjs feedback --list
node bin/agy-intercom.mjs feedback --category session_resolution --symptom "..." --session <ref>
```

维护者按条目复核，在文档中标记 `[resolved]` 或 `[ignored]`。该文档是本地文件，不自动上传或同步。

---

## 安装

```bash
git clone https://github.com/Ayagikei/agy-intercom.git
cd agy-intercom
node scripts/install.mjs --link   # 或去掉 --link 复制安装
agy plugin validate . --strict
agy plugin list                    # 应看到 agy-intercom (enabled): 1 rule, 1 MCP server, 3 hooks
```

安装位置：`~/.gemini/config/plugins/agy-intercom`（默认软链到仓库）。

然后在 Antigravity 中：

1. 确认 `Customizations → Installed` 里 `Antigravity Intercom` 已启用
   （或打开 `customization://agy-intercom`）。Antigravity 会自动识别该插件
   （`agy-intercom_intercom` MCP + hooks）。
2. **新开一个会话**（或重启应用）触发 SessionStart hook；随后向 agent 要一句
   “调用 intercom_list 看看有哪些会话”。
3. 终端排查：`node bin/agy-intercom.mjs doctor`（或用软链/别名运行 `agy-intercom`）。

卸载：

```bash
node scripts/uninstall.mjs
```

仅移除插件链接/目录；`~/.gemini/agy-intercom/` 下的会话登记、租约和消息记录会保留，
需要时手动删除。

### CLI

```bash
node bin/agy-intercom.mjs doctor
node bin/agy-intercom.mjs list [--self <ref>] [--scope project|all] [--all-projects] [--recent-hours <小时> | --all] [--json]
node bin/agy-intercom.mjs wake <完整ID> <消息> --from <ref>
node bin/agy-intercom.mjs whoami <ref>
node bin/agy-intercom.mjs status --from <ref> --topic "..." --role implement
node bin/agy-intercom.mjs send <to> <message> --from <ref>
node bin/agy-intercom.mjs ask <to> <question> --from <ref> --timeout 0
node bin/agy-intercom.mjs reply <ask_id> <message> --from <ref>
node bin/agy-intercom.mjs claim verify:<projectName> --from <ref> [--purpose P] [--ttl 1800]
node bin/agy-intercom.mjs release [resource] --from <ref>
node bin/agy-intercom.mjs leases
node bin/agy-intercom.mjs feedback --category session_resolution --symptom "..." --session <ref>
node bin/agy-intercom.mjs feedback --list
```

---

## 数据与安全

- 数据目录：`~/.gemini/agy-intercom/`（可用 `AGY_INTERCOM_DATA_DIR` 覆盖），目录
  0700、文件 0600：`sessions/`、`leases/`、`inbox/`、`asks/`、`replies/`、
  `messages.jsonl`、`feedback.md`（Agent 追加的使用反馈；不自动上传）。
- 只访问本机回环地址与本地 Antigravity 语言服务器；csrf token 只存在内存和传给
  `agentapi` 子进程的环境变量里，不写入状态文件、不输出。
- 跨运行时 Pi 消息只经过本地 pi-intercom broker socket；AGY→Pi 发送/提问使用临时会话，桥接在
  AGY 会话符合条件期间向 Pi roster 注册 `agy:<短ID>`（名称、cwd、状态、model、pid）。除常规
  AGY inbox/asks/日志外不额外保存消息，也不修改 Pi 配置。
- 协作租约是**协作式**的，不是强制锁：它依赖参与会话遵守 `rules/AGENTS.md`，不会阻止
  绕过插件的进程。TTL 上限 24 小时（由调用方传 `ttl_sec`），默认 30 分钟。

## 已知限制与延后项

- **真机验证范围**：已验证插件被 Antigravity 与 `agy` 识别、`GetAllPlugins` 可见；
  真实桌面端 hooks 已自动登记当前两个运行中会话（`sessions/*.json`，`source=hook`，
  标题/项目/目录完整）；`list --self` 实测把同目录另一会话归入 `same_cwd` 并显示
  `running`；真实 `agentapi` 可带 `--title=` 执行（用不存在的 recipient 探测参数）。
  尚未验证：在真实会话里由模型调用 MCP 工具完成一次真实会话间 `intercom_send/ask/reply`
  （避免打扰你正在运行的会话），以及 `PreToolUse` 看到的 MCP 工具名与 `overwrite`
  是否自动补 `session_id`；失败时退回显式 `session_id`。新开会话后测一次即可确认。
- **只覆盖本机单用户**：不跨机器（包括 Pi 的 SSH relay），也不与 Claude/Codex 互通；
  AGY↔Pi 互通仅限同一台机器通过本地 pi-intercom broker。运行中的 CLI hub 也会并入 AGY 列表。
- **Pi 适配边界**：使用 Node socket 说 pi-intercom protocol v1；已用假 broker 与本机真实
  `pi-intercom` broker/CLI（v0.19.0：会话探测列表、桥接注册 `agy:<短ID>` 会话）验证。Windows 命名
  管道/TCP 传输未实测。AGY→Pi 的 ask 绑定连接，超时即关闭（无迟到回复）；Pi 会话没有 AGY 租约与
  声明的 topic。Pi→AGY 原生唤醒只针对活跃会话或唤醒窗口内停止的会话（默认 60 秒），更早的空闲
  会话只进收件箱。若 hooks 无法自动启动桥接（`AGY_INTERCOM_PI_AUTOSTART=off`），可手工运行
  `node bin/pi-bridge.mjs --daemon`，无符合条件的 AGY 会话时它会自行退出。
- **`agentapi` 对不存在的 recipient 仍返回成功**：实测用不存在的 UUID 调用
  `send-message`，宿主回显成功。因此“已投递”不等于对方会话真实存在或已处理；目标在
  列出与发送之间被删除时可能静默丢失。发送前 `intercom_list` 拿到的实时会话可降低风险。
- **不做 exactly-once**：原生投递失败转收件箱时，极端竞态（原生已接收但退出码失败）
  可能重复一次；同 askId 的 ask/reply 做了幂等保护，普通消息没有全局去重。
- 查询范围不影响唤醒权限。AGY 必须仍能从 Hub 找到目标，Pi 必须仍连接 broker。
- `scope` 默认 `project`；若无法解析当前会话（没带 `session_id` 且按 cwd 不能唯一匹配），为避免返回空列表会临时按 `all` 返回，标记 `scopeFallback="session_unresolved"` 并提示补 `session_id`，之后恢复默认同项目过滤。
- 会话标题等元数据来自 Antigravity 轨迹摘要，极新的会话在首次列表刷新前可能标题为空
  或为默认名；下次 hook/列表会更新。
- 反馈文档是本机文件，不会自动同步给维护者；收集时请带上 `feedback.md` 并先自行脱敏。

## 开发与测试

```bash
npm test        # node --test tests/*.test.mjs
agy plugin validate . --strict
```

测试用本地假 hub（HTTP 模拟 `GetAllCascadeTrajectories`）、假的 `agentapi` 脚本，以及进程内假
pi-intercom broker / Unix socket 覆盖：项目分组与 `scope` 默认/展开/非法值/未解析回退、未登记
会话、自身身份解析、租约互斥/续期/过期/并发/等待、原生投递参数、使用反馈文档/工具/CLI、
失败转收件箱与 hook 注入、Stop 继续、ask/reply 与超时后答复、Locale 检测与多语言提示、
Pi 会话列表/scope、AGY→Pi 发送/提问/回复关联、Pi→AGY 唤醒资格/收件箱回退/桥接登记、MCP 协议与
shell 启动器。

## 许可证

[MIT + NO CLAUDE（MITNC-1.0）](LICENSE) 是源码可见许可，不是标准 MIT。它排除 Anthropic 及第 2(a) 条定义的相关方。根据第 2(c) 条，独立用户为自身而非 Anthropic 的目的使用本项目时，可以自行选择工具。
