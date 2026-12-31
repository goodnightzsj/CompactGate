# CompactGate

CompactGate 是一个给 Codex CLI 和 Claude Code 用的本地路由与协议适配代理。

近期修复、验证范围与已知限制见 [CHANGELOG.md](CHANGELOG.md)。

它的作用很简单：

- 普通请求继续发到你的主上游
- 只有 compact 请求单独分流
- 必要时自动改写 compact 模型名
- Codex Responses 与 Claude Messages 可以接入不同格式的兼容上游
- 你还能在本地页面里看配置、健康状态和最近日志

如果你现在还不清楚 “compact 请求” 是什么，也没关系。你只要记住：

> CompactGate 让 Codex 在“正常对话”和“压缩上下文”这两类请求上，可以走不同的上游。

## 这个项目解决什么问题

很多时候你会遇到下面几种情况：

1. 你的主上游能跑正常对话，但不支持 compact 模型。
2. 你想把 compact 请求单独走另一家兼容 OpenAI API 的服务。
3. 你想保留原来的 Codex 使用方式，只在中间加一层本地代理。
4. 你想在本地看最近请求都走到了哪条路由，并保留完整请求 / 响应正文方便排查。
5. 你的客户端和上游分别使用 Responses、Messages 或 Chat Completions，需要在代理层转换。

CompactGate 就是为这个场景做的。

## 30 秒理解工作方式

接入后，链路会变成这样：

```text
Codex -> CompactGate -> 你的上游服务
```

CompactGate 会按规则转发：

```text
普通 /v1/* 请求                                      -> primary 主上游
/v1/responses/compact                               -> compact 策略
/v1/responses + request_kind: "compaction"          -> compact 策略
/v1/responses + input[].type: "compaction_trigger"  -> primary 上游策略（逻辑记录为 remote_v2）
```

新版 Codex 的上下文压缩有三种线上的请求形态：专用 `/responses/compact` 的 Remote V1、带 `compaction_trigger` 且仍走普通 `/responses` 的 Remote V2，以及由 `x-codex-turn-metadata` 标记为 `request_kind: "compaction"` 的本地摘要压缩。CompactGate 会识别三种形态；Remote V2 复用 primary 模型、凭据和协议，不要求上游提供 compact 模型。Responses 上游原生转发，Anthropic Messages 转成原生 compaction，Chat 上游转成普通摘要请求并返回 CompactGate 的 `cg1_` 编码状态。没有这些精确信号的普通请求仍走 primary。

Remote V1 与 Remote V2 不是同一路径换了名字：

| 项目 | Remote V1 | Remote V2 |
|---|---|---|
| 请求入口 | `/v1/responses/compact` | `/v1/responses` |
| 真实触发信号 | 专用 compact 路径 | `input[].type: "compaction_trigger"` 或 `responses_compaction_v2` 元数据 |
| 实际上游 | `split` 时走独立 `compact.base_url` | 始终复用 Primary 上游与协议 |
| 模型策略 | 可改写为 compact 模型 | 保留 Primary 模型和 reasoning 策略 |
| 状态处理 | 支持响应归一化、桥接和短期去重 | Responses 保留 provider state；Messages/Chat 使用带版本的 `cg1_` 可移植摘要编码 |
| 日志 | `route=compact`、`compaction_mode=remote_v1` | `route=compact`、`compaction_mode=remote_v2` |

Remote V1 的原生 compaction 无论通过 JSON 还是 SSE 返回，都保留原生来源；primary 模式不会仅因 SSE 格式归一化就把它改成摘要消息。只有实际由 CompactGate 生成的 compaction 标为合成来源，split 模式的摘要桥接规则保持。

OpenAI Codex 官方 [`0.140.0` 发布说明](https://github.com/openai/codex/releases/tag/rust-v0.140.0)把 Remote Compaction V2 改为默认启用，因此 CompactGate 把 `0.140.0` 记作“V2 默认起点”，而不是“V1 被删除”的硬切换点。账号灰度、配置、桌面内置 CLI 和二开版本仍可能改变实际行为，所以 Studio 按“实际请求 > 历史观测 > 本机版本基线”的顺序展示协议；所有兼容路径始终保留。

服务启动后会在后台执行一次有 2 秒超时保护的 `codex --version`，之后每 6 小时刷新本机版本；探测不阻塞 HTTP，同一时间只运行一轮。POSIX 上为探测建立独立进程组，取消、超时或输出超限时结束包装器及组内子进程并关闭输出管道，服务排空等待探测关闭。首轮尚未完成或探测失败时，本机版本显示不可用。真实请求里的 User-Agent 更权威，例如 `codex-tui/0.144.1-cometix` 会拆成原始版本 `0.144.1-cometix`、官方数字基线 `0.144.1` 和二开变体 `cometix`；如果它实际发送 V1，Studio 仍显示 V1，不会因为数字基线较新而强制标成 V2。

你只需要把 Codex 的 `base_url` 改成 CompactGate，本地代理就会替你处理剩下的事情。

## 最短上手

### 1. 安装依赖

```bash
npm install
```

### 2. 复制配置文件

```bash
cp compactgate.example.json compactgate.json
```

### 3. 修改 `compactgate.json`

先至少改这几个值：

- `primary.base_url`：你的主上游地址
- `compact.base_url`：你的 compact 上游地址
- `primary.api_key_env`：主上游密钥环境变量名
- `compact.api_key_env`：compact 上游密钥环境变量名

如果你暂时只想走一套上游，也可以把：

```json
"upstream_mode": "primary"
```

这样 compact 请求也会走主上游。

### 4. 设置环境变量

```bash
export PRIMARY_API_KEY="你的主上游密钥"
export COMPACT_API_KEY="你的 compact 上游密钥"
```

如果你不想用环境变量，也可以先启动服务，再去 Studio 页面里直接保存 API Key，或在“档案”中添加厂商 OAuth 连接。

### 5. 启动

```bash
npm run build
npm start
```

启动后打开：

```text
http://127.0.0.1:7865/
```

这里就是 CompactGate Studio。仅监听 IPv6 回环时，配置 `"listen": "[::1]:7865"`，访问 `http://[::1]:7865/`。

保存新的 `listen` 不会热切端口：`/api/config` 返回下次启动使用的配置，`/api/health` 和 Studio 的复制按钮使用进程实际绑定的地址。

### 6.（可选）装成随登录自启的常驻服务

上面的 `npm start` 是前台进程，关掉终端就没了。要让 CompactGate 一直在，装成 macOS LaunchAgent。

这一步不是必须的：不装也能正常用，只是每次开机要手动起。

#### 1. 编译命名壳程序

```bash
npm run build:launcher
```

生成 `bin/compactgate`，一个把 node 路径 `execv` 过去的小壳（源码 `scripts/launcher.c`）。

**为什么需要它**：macOS「系统设置 → 通用 → 登录项与扩展」里显示的服务名，取自**可执行文件名**而不是 plist 的 `Label`。直接指向 `node`，那一栏就会登记成 `node` / `Node.js Foundation`——既认不出来，也容易当成无用进程被关掉。壳程序用 ad-hoc 签名即可，`npm run build:launcher` 已经代劳。

产物不在版本控制里（复制或重建都会让签名失效），克隆仓库后必须自己跑一次。

#### 2. 改 plist 里的路径

首次安装先从仓库模板创建本机文件；已有配置不要覆盖：

```bash
cp -n scripts/compactgate.plist.example scripts/compactgate.plist
```

将 `scripts/compactgate.plist` 的路径占位符替换为本机绝对路径。这个本机文件不进入版本控制：

| 键 | 改成 |
|---|---|
| `ProgramArguments[0]` | 这个仓库的 `bin/compactgate` 绝对路径 |
| `ProgramArguments[1]` | 你的 `node` 绝对路径（`which node`） |
| `ProgramArguments[2]` | 这个仓库的 `dist/server/main.js` 绝对路径 |
| `WorkingDirectory` | 仓库根目录 |
| `EnvironmentVariables` → `COMPACTGATE_CONFIG` | `compactgate.json` 绝对路径 |
| `EnvironmentVariables` → `PATH` | 至少含 node 与 `/opt/homebrew/bin` |
| `StandardOutPath` / `StandardErrorPath` | 你想让日志落到哪 |

需要代理时，在 `EnvironmentVariables` 中另加 `HTTP_PROXY` / `HTTPS_PROXY`，并设置 `NO_PROXY=localhost,127.0.0.1,::1`。

`PATH` 需包含本机 `codex` 所在目录（Homebrew 常见为 `/opt/homebrew/bin`），供后台执行 `codex --version`；找不到命令时本机版本显示不可用，不影响请求路由。

#### 3. 安装并启动

```bash
cp scripts/compactgate.plist ~/Library/LaunchAgents/
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/compactgate.plist
```

`bootstrap` 有时会返回 `Bootstrap failed: 5: Input/output error`，但服务其实已经起来了——判断成败要看下面这条，不要只看它的退出码：

```bash
launchctl list | grep compactgate
curl -s http://127.0.0.1:7865/api/health
```

#### 4. 日常命令

重启和延迟启动都校验本地健康接口及 LaunchAgent 的监听 PID。延迟启动发现已有监听时，只有目标进程独占该端口且健康检查成功才报告就绪；等待期间监听消失时，在同一时间预算内等待旧进程排空，再按需启动。持续不健康或超时则明确失败，不强杀现有进程。

重启脚本从目标工程目录构建，不依赖调用方的工作目录。在发出 `kickstart` 前，它会核对磁盘 plist 和已加载任务的启动程序、参数及工作目录；指向旧工程或无法确认时停止，不把旧版本的健康响应当作重启成功。

```bash
npm run restart    # 重新编译并重启（改完源码用这个）
npm run stop       # 停止；5 秒后检查，等待旧进程退出后按需拉起
npm run defer-start 5   # 手动臂化一次延迟启动，做危险操作前用
```

`npm run stop` 是**临时**语义：它在停止前先安排一次 5 秒后的检查。端口无人监听但旧进程仍在排空时，先等待它退出再启动；排空等待和启动健康检查共用现有时间预算，超时明确失败。要真正停住：

```bash
COMPACTGATE_STOP_AUTO_RESTART_SECONDS=0 npm run stop
```

彻底卸载（连自启定义一起删）：

```bash
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/compactgate.plist
```

#### 5. 它替你兜了什么

| 场景 | 行为 |
|---|---|
| 进程崩溃 / 被 `kill -9` | `KeepAlive` 自动拉回（约数秒） |
| 开机、登录 | `RunAtLoad` 自动启动 |
| `npm run restart` | `launchctl kickstart -k`，先杀后起，不留空窗 |
| 收到 SIGTERM / SIGINT | 结束 Studio SSE、关闭空闲连接，3 秒后强制关闭剩余 HTTP 连接；等待请求收尾、抓包清理及后台写入后关闭 SQLite，以 `exit(0)` 收尾。10 秒未排空或重复信号时非零退出；同步阻塞期间计时器无法执行 |
| 启动监听失败 | 保留端口占用等错误信息，等待版本探测、后台写入与数据库关闭后 `exit(1)`；沿用同一退出期限，不遗留失去监管的探测进程 |

不支持的 HTTP Upgrade 请求返回 426，响应写出或发送失败后立即释放连接；客户端保持发送方向半开也不会阻塞服务关停与日志排空。

`exit(0)` 与崩溃的区分正是 `KeepAlive{SuccessfulExit:false}` 的依据——正常停止不会被当成崩溃重新拉起。

## Codex 怎么接入

构建后可以直接用一次性启动器，不修改 `~/.codex/config.toml`：

```bash
node dist/server/cli.js agent codex -- --model gpt-5.5
node dist/server/cli.js agent codex --profile PROFILE_ID -- --model gpt-5.5
```

通过 npm link 或包管理器安装 bin 后，可将 `node dist/server/cli.js` 换成
`compactgate`。`--url` 可覆盖默认的 `http://127.0.0.1:7865`，`--` 后的参数
原样传给 Codex。

把 Codex 的 OpenAI 兼容 `base_url` 指向 CompactGate：

```toml
model_provider = "compactgate"
model = "gpt-5.5"

[model_providers.compactgate]
name = "OpenAI"
wire_api = "responses"
requires_openai_auth = true
base_url = "http://127.0.0.1:7865/v1"
```

这里有一个非常重要的点：

```toml
name = "OpenAI"
wire_api = "responses"
```

这两项不要随便改，尤其是 `name` 必须保持 `"OpenAI"`，否则 Codex 可能不会启用预期的 Responses 和远程压缩能力。不同 Codex 版本不一定都调用 `/v1/responses/compact`，也可能使用上面另外两种压缩请求形态。

## Claude Code 怎么接入

同一个启动器通过进程内 `--settings` 指向 CompactGate，不写
`~/.claude/settings.json`：

```bash
node dist/server/cli.js agent claude
node dist/server/cli.js agent claude --profile PROFILE_ID -- --model sonnet
```

启动器把 `ANTHROPIC_BASE_URL` 设为 `http://127.0.0.1:7865/anthropic`；指定
profile 时，再通过 `ANTHROPIC_CUSTOM_HEADERS` 注入请求级
档案选择头（非 ASCII ID 由启动器自动编码）。`--url` 与 `--` 的语义和 Codex 启动器一致。

在支持 `process.execve` 的 POSIX 系统（Node 22.15+），启动器直接由客户端替换，保留同一 PID、终端进程组及标准输入输出。终端 Ctrl-C 只交付一次；即使处于前台或标准流已重定向，向启动器 PID 发送 `SIGINT` 也能中断客户端。客户端退出状态直接交给调用方；PATH 中找不到客户端时按系统命令约定返回 127，启动器参数错误仍返回 2。`win32`、`os400` 及其他不提供 `execve` 的平台继续使用子进程启动。

## 配置文件怎么理解

启动加载、完整导入及版本恢复会先检查配置容器和已提供标量的类型：例如把档案数组写成对象、把必需配置块写成 `null`、把密钥写成数字时明确拒绝，不再静默归一化并丢失档案或凭据。合法省略字段和旧版配置仍可迁移，局部 `PATCH /api/config` 的兼容语义不变；失败的恢复不会改写当前配置。

完整导入还会拒绝同类中重复的 URL 或超过 24 条的预设，不会只保存预览的一部分。旧文件启动、版本备份恢复和日常自动记录仍按历史上限处理。跨 Codex/Claude 复制档案时，若打开确认框后配置被改动，需重新预览再复制。

旧文件在启动时发生预设去重或截断后，首次保存会备份当时生效的配置，并在该备份的 `_compactgate_legacy_source_base64` 中保留原始文件字节；Base64 不是脱敏，备份应按凭据文件保管。同目录使用不同扩展名的配置不再共享 OAuth、身份或日志侧车。对于非 `.json` 配置，如果发现只能按旧文件名匹配、不能判断归属的侧车，程序会提示旧、新路径；请停机核实归属后再迁移，程序不会自动搬动或删除旧数据。

下面是一个最常见的配置例子：

```json
{
  "listen": "127.0.0.1:7865",
  "primary": {
    "base_url": "https://primary.example/v1",
    "api_key_env": "PRIMARY_API_KEY",
    "upstream_protocol": "openai_responses",
    "model_override": "",
    "reasoning_effort": "",
    "state_domain_id": ""
  },
  "compact": {
    "base_url": "https://compact.example/v1",
    "api_key_env": "COMPACT_API_KEY",
    "upstream_protocol": "openai_responses",
    "upstream_mode": "split",
    "model_mode": "linked",
    "model_template": "{model}-openai-compact",
    "model_override": ""
  },
  "timeouts": {
    "primary_ms": 120000,
    "compact_ms": 900000
  },
  "logging": {
    "redact_body": true,
    "persist_body": false,
    "keep_recent": 200,
    "capture_dir": null,
    "capture_body_max_bytes": 1048576,
    "capture_dir_max_bytes": 21474836480,
    "max_database_bytes": 1073741824
  },
  "primary_failover": {
    "auto_schedule": true,
    "state_portability": "recover_on_error",
    "state_recovery_retention_hours": 0
  }
}
```

Codex 的 `primary.base_url` 和 `compact.base_url` 表示完整上游 API 根，例如 `https://host/v1` 或 `https://host/api/paas/v4`。CompactGate 会精确移除客户端请求开头的 `/v1`，再把剩余端点拼到该 API 根，因此不会因拼接额外生成 `/v1/v1/responses`，也不会破坏 `/v4` 这类供应商版本路径。

Claude 的 `claude.primary.base_url` 表示上游主机或供应商前缀，例如 `https://api.anthropic.com` 或 `https://host/anthropic`。`/v1/messages` 会追加到该前缀；如果 base URL 已以完整 `/v1` 段结尾，则拼接边界只保留一个 `/v1`。Claude Messages POST 返回 404 时，CompactGate 不会猜测并重试其他路径。

### `*.upstream_protocol`

主路由与压缩路由都保存明确的上游协议。可选值为：

- `openai_responses`：OpenAI Responses API
- `anthropic_messages`：Anthropic Messages API
- `openai_chat`：OpenAI Chat Completions API

旧配置不需要手工迁移：Codex 的 `primary` / `compact` 默认保持
`openai_responses`，Claude 的 `claude.primary` / `claude.compact` 默认保持
`anthropic_messages`。同协议请求继续直通，只有协议不同时才转换请求和响应。

| 客户端入口 | Responses 上游 | Messages 上游 | Chat 上游 |
|---|---|---|---|
| Codex `/v1/responses` | 直通 | 转换 | 转换 |
| Codex `/v1/responses/compact` | 直通 | 原生或可移植压缩转换 | 明确拒绝 |
| Claude `/anthropic/v1/messages` | 转换 | 直通 | 转换 |
| Claude `/anthropic/v1/messages/count_tokens` | 转换为 `/v1/responses/input_tokens` | 直通 | 返回 501 |
| 其他 agent `/v1/chat/completions` | 返回 400 | 返回 400 | 直通 |

其他 agent 不需要伪装成 Codex 或 Claude Code。请按客户端协议配置：OpenAI
Chat 使用 `http://127.0.0.1:7865/v1` 并选择 `openai_chat` 上游；Responses
使用同一 OpenAI API 根；Anthropic Messages 使用 `http://127.0.0.1:7865/anthropic`。
兼容 `POST /chat/completions` 和 `POST /anthropic/messages`（含 `/messages/count_tokens`）别名。
把 Chat/Responses 请求发到 `/anthropic`，或把 Chat 请求交给非 Chat 上游，会在出站前
返回结构化 `unsupported_protocol` 400；尚未实现 Chat 客户端到其他协议的双向转换。

模型探测支持 `GET /v1/models`、`GET /models`、`GET /anthropic/v1/models` 和
`GET /anthropic/models`，使用对应路由的上游与凭据，不进入生成协议转换。
上游目录、分页、查询参数和错误原样保留，不伪造目录、不猜测其他路径重试；
供应商专有目录格式仍由该供应商决定。成功状态的 HTML 不是模型/生成 API 响应，
会返回 502 并记录真实上游状态，提示检查 `base_url` 与协议。
400 不触发网关重试，但第三方客户端若自行重发所有错误，仍需调整其重试或连接配置。

Lexora Buddy 0.15.0 安装版已实测支持 Chat、Responses 和 Anthropic Messages。自定义 Anthropic 供应商不支持自动同步模型，需手动添加并启用；不要为了同步模型而选 Chat 再连接 `/anthropic`，目录可能获取成功，但生成仍会返回 400。默认重试上限 3 表示最多 4 次请求，实测 500、HTML/不完整流会重试，协议错配 400 不重试；上限设为 0 可用于排障，但不能修复协议错配。隔离测试通过不代表原连接已恢复，验收还须核对实际连接和真实请求。

协议转换覆盖文本、图片、自定义 function tools、tool result、JSON/SSE、usage
和错误响应。Responses 与 Messages 之间还会保留可移植的 reasoning/compaction
状态；无法安全移植的 provider-private 状态会明确失败。转换到 Chat 时，可映射的推理强度
写入 `reasoning_effort`，JSON Schema 写入 `response_format`；不承诺保留隐藏推理连续性。
Chat 没有 reasoning/compaction 密文的承载字段，这些项不会写入 Chat 请求；无法还原的压缩历史
仍受下文状态恢复规则约束。不可表达的 provider tools、多 choice 和格式约束仍明确失败。

Responses 转 Messages 不会为思考预算增加显式 `max_output_tokens`。若同时要求启用 thinking 和不超过 1024 的输出上限，网关在出站前返回 422；没有显式上限时沿用原默认预算。

Responses 的 `reasoning_text` 按 `content_index` 独立累计和校验，直到推理项完成再选择显示内容：有公开 summary 时优先 summary，否则显示原始 reasoning text。JSON/SSE 使用同一规则，续聊状态分别保留 summary 和原始 content，显示优先级不会丢弃回放内容。后续正常答复不会因空 summary 被误判为文本冲突；迟到的推理项若无法按原顺序交付，无论有无密文都会明确失败。

Remote V2 压缩使用 Chat 上游时，会把 `compaction_trigger.content` 中的摘要要求按原顺序传给模型。Responses 的 `conversation: null`、`prompt: null` 等同于没有提供引用；非空的远端会话或托管提示不能翻译到 Chat，会返回 422。Claude 文档转 Responses 时，`document.context` 作为相邻文本与文件一起传递，工具结果中的文档也一样。

Messages 上游的 `usage.output_tokens_details.thinking_tokens` 优先用于思考用量，
并兼容非标准扩展 `usage.reasoning_tokens`（例如 oc-go-cc）。普通与
compaction 的 JSON/SSE 转换会保留为 Responses 的
`usage.output_tokens_details.reasoning_tokens`，下游响应和日志使用同一转换结果。
反向转换输出官方 `output_tokens_details.thinking_tokens`，并保留已有 `reasoning_tokens` 字段。
只接收非负整数；未提供或无效时省略，明确报告的 0 保留，但后续省略或零值流帧不会抹掉
已观测的正数。它是 `output_tokens` 的拆分，不额外增加输出或总量，也不回填旧日志。
这只补齐上游已报告的用量明细，不启用额外推理能力，也不改变请求路由、模型参数或
压缩摘要与状态桥接逻辑；未提供思考用量的上游保持原有行为。

Claude Code 的手工摘要提示仍按现有规则走 `claude.primary`，CompactGate 不根据
提示词猜测压缩流量；`claude.compact` 继续作为独立配置、凭据和 profile 元数据保存。

`input_tokens_details.cache_write_tokens` 已包含在输入用量内。没有根层缓存写入计数时，即使同时提供根层 `cache_read_input_tokens`，也按内含口径记录缓存拆分，避免重复增加日志与统计总量。这不回写旧日志。

流式合并以带缓存写入的帧确定口径：后续补报 details 写入可以纠正早期读缓存别名，稀疏尾帧也不会把已确定的内含口径翻成另计。显式根层写入仍按另计处理，日志、统计与页面共用结果。

Responses 转 Messages 的 JSON/SSE 共用规范化用量：输入已含缓存时扣除读取和写入，缓存另计时保留原净输入。缓存聚合不会冒充读取量；拆分不完整时保留已知聚合，未知分项仍省略。输出另计缓存只合入一次，已含缓存的输出不再重复增加；`output_tokens_details.cached_tokens` 与 thinking 明细同时保留，Chat 转 Messages 也遵循此规则。客户端、日志和统计保持一致，不回写旧日志。

流式用量合并只在缓存读取和写入均已知时用其合计替换缓存聚合值。后续只报告输出或一个缓存分项时，保留已知聚合量；未知拆分不会当作零覆盖它，日志与统计沿用同一结果。

Messages 转 Responses 的普通和 compact JSON/SSE 也直接使用规范化计量：净输入100、缓存聚合900、仅知读取300时，输入为1000，不能降为400；写入拆分仍省略。缓存别名、显式零与更高的上游总量均保留，仅有聚合而口径未明时沿用共享解析器的下限，不猜测拆分。

Chat 转 Responses 的普通和 Remote V2 compact JSON/SSE 使用同一计量解析与投影，保留共享解析器支持的数字字符串、缓存读写和另计口径。例如净输入100、缓存读取20、写入40、输出5时，转换后输入160、总量165，缓存读写仍分别显示。

`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens` 分帧上报时，分别合并累计分项，再推导缺失的输入总量；已明确上报的输入总量优先，后续单项不覆盖它。重复分项不重复相加，零填充不抹掉正数，后续明确总量仍可更新。原生响应、协议转换、日志和统计共用规则，不回填历史记录。

统计和日志详情的含缓存输入也保留已知聚合：例如净输入 4、缓存总量 8、仅知读取 2 时，总输入为 12，缓存命中率为 16.7%；未上报的缓存写入仍为未知。完整拆分与历史缓存别名的校正规则不变，不回写数据库。

`logging.keep_recent` 控制 Studio 首屏和 `/api/logs/recent` 默认返回多少条日志，范围是 1 到 2000，不是 SQLite 日志保留上限。SQLite 请求日志默认最多占用 1 GiB；先 checkpoint 回收 WAL，重新测量仍超限才清空历史正文并保留元数据，再超限才删除最早的元数据行。

公共请求读取不再设置默认 10 MiB 上限，普通 Responses、local/Remote V1/V2 压缩、Chat 与管理 JSON 接口共用这一行为；显式限额仍有效，Claude 入口仍保留独立 100 MiB 上限。这不是所有容量限制的取消：gzip/zstd 请求解压提高到 32 MiB，Codex OAuth 单 SSE 事件与累计输出项提高到 32 MiB，完整响应及跨协议转换仍有独立预算。请求正文仍整份缓存在内存，超大或大量并发请求可能耗尽资源。

zstd 请求支持以前置可跳过帧开头，管理 JSON 解析和模型改写仍正常执行；解析前校验完整帧与校验尾部，截断或损坏的管理 JSON 返回 400，不执行修改。拼接帧全部解码并逐帧校验，累计输出仍受原解压预算约束。

zstd 流式响应按帧边界送入解码器，同一网络数据块里的多个帧也会完整处理；后续帧的校验失败不能被首帧成功终态掩盖。空帧、可跳帧、任意网络分块和叠加编码沿用同一规则，保留背压与终态后取消语义。

请求正文读取结束或失败后立即释放原始分块引用，不随长响应继续保留重复副本；完成后不再收集迟到数据，错误、断连及显式超限语义不变。合成 HTTP 验证中，64 MiB 正文读取完成后的缓冲驻留从约 128 MiB 降至 64 MiB；合并瞬时峰值及后续解码、协议转换等额外内存仍存在。

`cg1_` 是跨协议转换携带的带版本 base64url JSON，不是加密、签名或本地历史备份。它在响应中包装压缩摘要、thinking 或供应商原始密文/签名，客户端下一轮带回后由网关还原，不依赖本地保存完整会话；不解密供应商原始密文。编解码共用的原始 JSON 上限由 1 MiB 提高到 8 MiB，旧版状态兼容。base64 膨胀、重复字段与其他响应预算仍可能限制大状态，不能直接删除包装而保留跨协议续接能力。

新生成的 `cg1_` 压缩摘要包含独立实例标识，相同摘要不会关联到另一轮的完整历史。旧版无实例标识的摘要仍可续聊，但只使用其可读摘要，不再凭相同文本恢复完整检查点；不新增留存或数据库迁移。

SQLite 在线容量维护使用增量回收，每批最多释放 256 个空页，并在已提交操作之间给网络 I/O 留出 5ms 调度窗口。清正文仍先一次提交，再以每批 200 行的事务重排已清理记录，保留主键、全部元数据与分面计数，避免小正文留下的页内空洞导致过早删除历史。顺序仍为空页优先、正文优先、最后删除最旧元数据；持续无正文写入不会反复重启回收。关闭或禁用上限会取消自动维护的后续阶段，已经提交的变更仍通知 Studio。

显式 `purge-bodies` 同样分批回收，HTTP 等待完成后返回结果或明确报错；正文提交后立即刷新 Studio，关闭中断或回收失败不撤销已提交的清除，重试可继续回收。旧的非自动回收数据库首次升级需在开始接收请求前执行一次全库转换，需要额外临时磁盘空间；新库和已转换库不再重复转换。增量回收不保证与全库 `VACUUM` 相同的页密度，容量按实际 DB/WAL/SHM 占用判断。单次正文 UPDATE、元数据 DELETE、checkpoint 与磁盘同步仍可能阻塞，不保证任意负载下的尾延迟。

推荐使用分离存储：保持 `logging.persist_body = false`，再设置 `logging.capture_dir`。每个代理请求会写入一份独立 JSON，单段正文默认最多 8 MiB，受管抓包文件合计默认最多 20 GiB。目录超限时只删除最旧抓包，SQLite 元数据继续保留并把 `capture_status` 标为 `purged`。把 `capture_dir` 热更新为 `null` 可停止新抓包；`COMPACTGATE_CAPTURE_DIR` 和 `COMPACTGATE_CAPTURE_BODY_MAX_BYTES` 仍优先于配置文件。

实时 SSE 的诊断副本最多 8 MiB，不截断成功的直通交付；SQLite 正文和抓包明确标记副本截断，抓包 `byte_length` 保留实际观察字节数。SSE 中的续接 ID 独立于正文前缀保留，截断前缀不覆盖最终用量。生产代理的单事件观察预算从 64 KiB 提高为 8 MiB，以容纳携带完整输出的终态事件；超预算事件会计入 `stream_oversized_event_count`，缺失用量显示为未知，不把早期值当最终值。

成功 JSON 响应还携带续接 ID 等业务元数据，不能只保留诊断前缀：其完整缓冲、RemoteV1 完整压缩结果及协议转换累计输入各限 32 MiB，超限明确中断且不缓存不完整结果。同协议透明流的终态修复只限制待解析单帧，不限制整个流。这些均为每请求预算，并非全进程内存上限；观察预算之外的元数据无法保证可恢复。

Remote V1 compact 去重缓存保留 2 分钟、最多 128 条，并限制缓存正文合计不超过 64 MiB；超预算先淘汰最早条目，单项超限不缓存。预算不包含响应头、键和处理中暂存的副本，也不改变单次响应交付。

跨协议转换中，`previous_response_id: null`（及 camelCase 形式）与省略字段一样表示自包含请求；真实续接 ID 缺少历史时仍明确失败。Responses 转 Messages 同样拒绝无法还原远端历史的非 null `conversation`，省略或 null 仍可转换，原生 Responses 保持透传。共享 SSE 分帧按增量 UTF-8 解码与扫描处理，接受 LF、CRLF 和 CR（包括跨 chunk 的 CRLF）；帧预算不包含分隔符，EOF 留下的普通尾部仍计入预算。转换累计输入、原生单帧和 OAuth 聚合各自的预算及错误语义保持独立。

Responses 转 Messages 的自定义工具输入在 JSON/SSE 中一致：空字符串保留为 `{"input":""}`，普通 function 工具空参数仍为 `{}`。Codex OAuth 的标准顶层 SSE 错误转成失败响应时保留 `message`、`code`、`param`；已有嵌套错误优先，Messages 客户端继续使用自身错误格式并保留原始消息。

Responses 与 Messages 的工具转换保留显式 `strict: true/false`，省略时不注入。Messages 单独提供 `output_config.effort` 时也会映射到 OpenAI 的推理强度，显式 thinking 配置继续使用既有优先级。Messages 转 Responses/Chat 的 `max_tokens` 与 Responses 转 Messages/Chat 的 `max_output_tokens`，显式非 null 时必须为正整数，否则出站前返回 400；有效上限保留，计数请求不受此校验影响。Chat 压缩的非 2xx 错误以 JSON 返回真实状态和错误对象，即使请求设置了 `stream: true`。

Responses/Messages 转 Chat 时，同一助手回合中交错的工具调用和文本保留在同一条 assistant 消息，避免工具结果失去对应调用。Messages 按 Anthropic 语义将连续同角色的 user 或 assistant 消息合并为一个逻辑回合，保留内容顺序，不跨角色变化或 system 边界。普通 Responses 的消息边界规则及文本/refusal 顺序保持，不增加线路字段。

自定义工具的流式输入在首次结束事件给出完整字符串时以该值为准，不会把先前缓存的前缀当成完整参数。Chat 工具消息不能承载文件；工具结果含文件时，网关在出站前返回 422，不把附件的 Base64 当文本发送。支持文档的 Messages 上游仍保留附件。

Responses 转 Messages 时，已交付的工具名称、调用 ID、类型和参数必须与最终快照一致；参数结束后再追加内容也会返回 SSE 错误，不发送成功终态。迟到的文本、工具或推理若应排在已交付内容之前，同样明确失败，错误后不再输出内容或成功终态。合法前缀补齐、迟到的工具身份，以及尚未交付的 custom 输入由最终快照替换，仍可正常处理。Chat 工具名在参数开始前按 delta 拼接，相同片段也保留；参数开始后允许重复完整名称，但拒绝改名。参数开始前重复发送完整名称的非标准上游，无法仅凭字符串与合法相同片段区分，按增量语义处理。

function 参数在 JSON 和流式 added/delta/done/终态入口都校验类型，不把原生数组、数字或布尔值改成空对象。成功定稿时还校验 JSON 字符串必须解析为对象；残缺 JSON、字符串 `null` 或其他非对象返回协议错误。直接传入对象及既有 null/缺省/空串参数兼容保持；流式 delta 必须是文本。Responses 终态省略输出快照时，仍完成已有工具输入的校验和交付；缺少身份或输入无效不记成功。迟到的 added 快照与已有参数对齐，不重复追加。反向转换收到 Anthropic 成功终态时若仍有未结束的内容块，返回 `response.failed`，不丢弃该块后伪造成功；明确的 `max_tokens`/拒绝等 incomplete 终态允许保留未完成参数，仍按原停止原因交付。

Chat 流因 `length` 或 `content_filter` 停止时，未完成工具参数随 `response.incomplete` 交付，不提前生成表示成功定稿的工具结束事件；转为 Messages 时保留 `max_tokens`/`refusal`。Anthropic 转 Responses 的工具成功定稿同样等待消息终态；`max_tokens`/`refusal` 保留已收到的参数并标为 incomplete，即使此前已收到 `content_block_stop`，也不发送成功工具结束事件。Responses 的顶层 `output_text` 与推理或工具项并存且没有结构化正文时，JSON/SSE 转换都会保留该答复；已有结构化正文不重复输出。

Anthropic 的 `tool_use.input` 必须是 JSON 对象，非法请求历史返回400，非法上游响应明确失败，不替换为空对象。SSE 的 `partial_json` 必须是字符串，成功消息终态前统一校验累计参数；明确截断仍保留 incomplete。搜索回退的最终 Responses `function_call` 同样校验参数对象，`custom_tool_call` 继续允许自由文本。

Chat 和 Anthropic 非流式 JSON 转 Responses 同样按停止原因设置工具项状态：截断或拒绝时为 `incomplete`，保留已收到的参数，正常工具完成时才为 `completed`。

Responses 的 `output_item.done(status=incomplete)` 同样保留部分工具参数，等待响应终态后按 `max_tokens`/`refusal` 交付；若后续宣告 completed，仍必须通过完整参数校验，缺终态仍失败。搜索回退生成的 Responses SSE 在只有顶层 `output_text` 时补齐正文事件；已有结构化文本或拒绝内容不重复输出。

原生 Anthropic 的文本截流保留仍会补齐终态，但显式错误后不再追加成功；空流、仅心跳或未完成的工具回合返回 SSE 错误，避免把半截工具参数交付成成功。全局重试与账号冷却共用 `retry-after-ms`（优先）、`Retry-After` 小数秒/日期解析，继续受原有等待和总超时预算约束。

请求 deadline 包含读请求体、OAuth 准备、此前尝试与退避；慢上传和等待刷新也会在预算耗尽时结束，客户端断开会释放本次等待，不取消其他请求共享的 OAuth 刷新。尚未创建出站请求就超时不计上游健康失败，也不广播密钥活动；真实连接失败仍计入健康，重试前预算耗尽不会抹掉此前已经发生的出站尝试。

HTTP 200 不单独代表业务成功：JSON 的明确 error/failed/incomplete、SSE 的失败事件均记为失败，后续 `[DONE]` 不会清除失败，也不会把失败压缩结果放进成功缓存。Token 用量只从协议计量字段读取，不把用户 metadata 或工具内容中的同名字段计入统计；既有历史错误统计不会自动回填。

观察预算内的 SSE 完成事件若包含非法 JSON、冲突的事件类型或明确的非完成 Responses 状态，记录为协议失败，不能恢复上游健康。合法省略重复 `type`/`status` 字段及超预算命名终态的既有处理保持。

SSE 的 JSON 对象省略 `type` 时，转换、Codex OAuth 聚合、原生终态修复和完整正文读取共用 `event:` 名称。明确的 `type` 不被覆盖，非法 JSON 不会变成合法事件；原生透传保留原始字节，不重复补齐已存在的命名终态。

流式缓存写入的 5 分钟与 1 小时分项分别合并累计快照，后续部分分桶不能覆盖已知写入总量，重复分桶不重复相加；后续明确总量仍可更新。原生日志、统计及普通/compact 转换共用此规则，不回填历史统计。

Chat 生成、Chat 压缩及 Messages 输入计数的转换保留所有非 null 的顶层 `error`，包括字符串、空字符串和 false；同一正文有部分输出也不能转成成功。Anthropic JSON 转 Responses 的普通与 compact 路径遵循同一规则，保留错误消息，不生成回答或压缩项。省略或 `error: null` 保持正常语义。HTTP 状态保持原值，HTTP 200 的 Chat 压缩错误按客户端请求返回 JSON 或显式 SSE error。

候选输出用量别名 `candidate_tokens` 与 `candidatesTokenCount` 在缺少 reasoning 时仍计入输出与总量；reasoning 保持未知，不补零。候选与 reasoning 分帧到达时分别合并累计快照，再计算输出，重复帧不重复相加。日志、统计和搜索重试累计共用解析规则，搜索跨轮相加不复用单轮计数来源，不回填旧日志。

`logging.redact_body` 是为旧配置保留的兼容字段，当前不会改变 SQLite 正文或抓包正文；鉴权头、Cookie 头和常见凭据查询参数始终单独脱敏。Studio 不提供这个无效开关，保存其他日志设置时也不会重写它。

抓包四阶段及下载中的凭据脱敏包含透传的 `x-goog-api-key`、`x-anthropic-api-key`，不区分大小写。此规则只作用于新写入记录，不追溯修改已有抓包。

最重要的字段只有这些：

### `primary`

普通请求走的主上游。

`primary.model_override` 非空时覆盖请求模型；`primary.reasoning_effort` 可设为 `low`、`medium`、`high`、`xhigh` 或 `max`，仅对 Responses API 写入 `reasoning.effort`。两者留空都表示保留客户端请求。旧配置中的 `none` 仍会按原值转发，但不会出现在 Studio 下拉选项中；需要取消覆盖时应改为“跟随请求”。

`primary.state_domain_id` 用来声明该 profile 的 provider 状态域。留空时按 profile、池内 key ID、上游 origin、规范化 base path、实际出站查询串及账号/项目等资源头生成 SHA-256 指纹，不保存原始凭据。透传 Authorization、项目头、查询凭据、有效 URL Basic 鉴权或租户路径变化都会改变默认域；增删备份不会改变未更换的直填凭据域。OAuth 使用稳定账号 ID，不因刷新 token 或同账号跨档案改变域；显式相同值可声明共享域。旧默认绑定（包括已有凭据指纹的版本）与仅由当前配置推算的来源按未知处理，仍要求目标健康和两次失败证据，不能仅凭格式升级触发恢复。默认域升级后需重新积累目标健康和恢复规则，历史检查点保留。

旧对话切换 profile 后失败的根因不是路由仍指向旧 host，而是请求正文携带了旧上游签发的 provider-private state。welfare 抓包样本包含 59 个 reasoning item（其中 15 个 `encrypted_content` 为 null 或格式无效）、1 个 compaction item 和 51 组工具调用；原实现切换 host 后仍把这些状态逐字节发给新上游，而新对话没有这批外域状态，所以新对话可以成功。CPA/CLIProxyAPI 只验证 GPT reasoning 密文的外层格式，不能证明新上游可解密；sub2api 还会从不可变正文重建每次尝试、跨 passthrough 边界删除整个 reasoning，并在明确的 `400 invalid_encrypted_content` 后定向重试。CompactGate 组合这些边界，并额外处理 compaction、工具配对、状态域绑定和流式响应提交点。

### `primary_failover.state_portability`

- `off`：不做旧会话迁移。
- `recover_on_error`：默认值。未知状态原样首发。明确状态错误可触发定向修复；未分类错误需要独立证据，例如目标健康与会话来源，或下述近期已验证的同一压缩窗口。只有已验证成功的修复规则可跨轮次或重启复用；旧负向规则不拦截请求。旧配置值 `compatibility_first` 和 `domain_aware` 在加载时归一化为此模式。

统一分类器优先使用稳定错误码，也识别 `code: null` 时明确的 `The encrypted content ... could not be verified` / 解密失败语句，包括 item ID、完整或缩略密文、一层已知网关包装和压缩响应；不靠动态 ID、trace 或密文前缀匹配。按实际定位项累积修复并重新分类下一次错误。修复后仍失败时，若跨域证据成立仍可继续 strict。welfare 一类泛化失败必须同时满足：请求含 provider-owned state、目标 profile 最近 15 分钟有同模型/端点的无状态成功，以及已知状态域不匹配；来源未知时还要求 10 分钟内出现两次相同失败。恢复链为原始请求、CPA 低损清理、严格跨域清理；所有尝试固定当前 profile/host/凭据，最多发送 4 个不同 body，从不可变请求体派生。只有完整成功响应才更新持久绑定。

并发请求乱序完成时，持久绑定同时检查请求开始顺序与恢复代次：旧请求即使经历恢复，也不能覆盖更新请求的会话来源；较低代次同样不能回退已确认的恢复结果。DELETE 可以按已有绑定路由，但删除成功不创建、刷新或覆盖持久来源绑定。

`invalid_responses_request` 和通用 strict 路径不直接删除不透明 compaction；失效 continuation 和远端 item reference 也不能靠删除 ID 假装恢复。优先用实际可读摘要或完整检查点重建；有损续聊需要本轮明确解密拒绝，或下述已经验证过的同一压缩历史。不符合有损条件或尝试仍失败时，保留实际上游错误，不保存负向拦截规则；旧规则即使已经落盘也会被忽略。正向规则的恢复材料失效时退回原始请求，不产生缓存前置 `422`，也不能只凭缓存删除 compaction。split 模式下，原生 Responses 将未桥接的密文交给上游验证，遇到拒绝才进入恢复流程。转往 Chat 或 Anthropic 的请求仍需可读摘要或完整检查点才能转换。邻近输出消息不是压缩历史的证据。移除 reasoning 密文、agent 加密块或无法恢复的 compaction 标为 `degraded`，摘要替换标为 `summary`。

`invalid_encrypted_content` 的恢复也识别 `agent_message.content` 中的 `type: "encrypted_content"` 块，不依赖报错 item ID 前缀或 message 文案，适用于所有原生 Responses 上游。在同一 agent message 有非空 `input_text` 时，错误专用尝试删除加密块，保留明文、作者、接收方和其余字段；compaction 与工具调用不受此项清理影响。仅有密文而无可用明文的 agent message 保持不变，无法产生不同请求时返回原失败。移除加密块记录为 `degraded`，不承诺密文中的附加上下文可恢复；已有 strict 策略也复用此处理。`off`、响应已提交、取消、超时或错误响应截断时不重放。

所有原生 Responses 上游共用 `provider_state_compatibility` 错误族（尝试日志的 `error_family`）。明确状态错误为 `error_evidence: confirmed`；“模型服务调用失败”配合 `invalid_request_unclassified` 只归为 `candidate`，不视为解密失败。没有下述已验证窗口时，仍须满足目标健康及会话证据，才对唯一压缩块尝试去 ID；若没有 ID 或去 ID 后仍被拒，只能用完整检查点或可读摘要替换，不能直接丢弃。单独的 `30000` 不触发修复。诊断字段可在同一对方括号内，如 `[trace_id=… code=30000]`。

缩略密文只在本次出站请求的协议密文字段中核对。混合历史中唯一匹配 compaction 时，若 `store=false` 且没有存储引用，先只移除该块的 ID 重试，保留密文及工具回合。无匹配、位置冲突或多匹配时不扩大清理。缩略线索或泛化候选产生的规则不跨请求缓存；检查点留存与全局档案不变。

点分的完整 JWE 使用完整字符串精确匹配，并核对错误中的字段位置。唯一命中后沿用上述去 ID 恢复与重试预算。完整非点分密文也须与错误中的输入位置、字段层级、嵌套块和 item ID 一致；定位矛盾、指向不存在的项或无关字段时保留原错误，不执行去 ID 或清理。

普通 Responses 和 Remote V2 有一次仅限本请求的最后重试：本轮原样首发因**明确解密错误**唯一命中混合历史中的唯一压缩块，去 ID 后上游再次明确拒绝同一块，且没有可用的完整检查点或可读摘要来替换它时，可以只用可见历史重发。仍在当前 profile 上处理，不发送旧密文，不修改客户端原历史。除可读的用户消息外，至少还要有另一条用户或助手消息、可读的推理摘要或正文，或完整配对的可读工具结果；如果只剩一句“继续”、含远端引用、不支持的历史项或未闭合的工具调用，则不重发。此尝试仍算在原四正文上限内，不因缓存、单独的通用 400 或去 ID 后失去定位而触发。成功标记 `degraded`，不能还原仅存在于密文中的上下文。Remote V2 保留原压缩触发；仅最后一次压缩重试会缓冲有大小上限的响应，按客户端请求格式确认含非空的新压缩块后才交付。普通文本不能冒充压缩结果。

**已验证窗口（`confirmed_window_retry`）**：上述明确拒绝后的可见历史重试返回完整、非空的结果，且网关已向客户端提交响应、未中途断开时，才登记证据。证据指纹绑定明确的会话标识、实际 profile／凭据、模型、端点，以及从出站输入开头到唯一压缩块的有序历史；有效期 2 分钟，不新增正文留存。相同 JSON 对象的字段换序仍匹配，消息或数组元素换序会产生不同指纹。下一轮可以追加新消息，但仍原样首发。若上游返回上述中文候选错误且指纹仍有效，网关在当前目标上再试一次：优先使用完整检查点或可读摘要，否则使用本轮可见历史。单凭共享的 `prompt_cache_key`、凭据或窗口已变、已开始输出或工具仍在执行时，都不能触发这条路径。本轮错误仍记为 `candidate`；通用错误及其重试成功都不会建立或续期证据。原发送上限和 Remote V2 压缩结果校验不变。

若上游依次点名不同压缩块，只累积移除已确认的 ID，仍最多发送四次。检查点按本轮原始请求校验，再对出站正文去 ID。定向去 ID 后若新的解密错误不再指明位置，只能用覆盖刚才目标的完整检查点恢复；检查点缺失、过期或只覆盖更早历史时，保留上游错误，不再扩大清理。

有损续聊是 `recover_on_error` 的最后一种明确解密错误恢复：ID 尝试仍被拒且没有可用摘要/检查点时，允许仅从派生的出站正文移除被拒 compaction。有定位时只处理匹配项；无定位时要求只剩唯一 compaction 承载密文。必须 `store=false`、无 continuation/远端引用并有其他非 compaction 输入，保留其余消息及工具配对；仍共享四次发送上限。成功返回 `x-compactgate-context-fidelity: degraded`，日志记录 `compactionItemsRemoved`。这会丢失仅存在于该压缩块内的历史，不是无损恢复；不改客户端原历史、不新增留存、不在首发仅凭缓存删除。仅有资源冲突、普通错误或通用 strict 不能触发此删除；关闭自动恢复仍用 `off`。

通过 `POST /api/config/profiles/apply` 手动应用 Codex profile 是一次权威切换：CompactGate 会清除旧的进程内会话绑定，并强制下一次 Primary 选择新 profile，即使 `auto_schedule=true`。PATCH 配置、全量导入或备份恢复实际改变 Codex 活动档案时也遵循此规则；判断发生在串行写队列的提交点，提交前失败不切换，rename 后报错仍同步已生效选择。切换前发出的请求仍可完成，但不能把会话重新绑定到旧档案。活动档案未变的普通保存和自动调度内部同步保留绑定。候选列表清空也会清除旧的进程内绑定，同名档案恢复后重新建立绑定。

全局恢复还覆盖有明文载荷的普通消息、function/custom tool 与 web_search 的顶层密文副本；空 reasoning 会移除，有可读摘要则保留。所有载体共用 compaction 归因和成功规则指纹，工具参数内的同名字段保持原样。HTTP 200 SSE 的明确状态错误可在交付输出前进入同一恢复链：只暂存最多 64 KiB、最长 1 秒的前缀；出现输出、工具、未知事件或达到预算立即透传，此后不重放。没有可用修复时保留原 SSE 状态和正文。

同一次恢复中已确认的 continuation/compaction 历史重建要求会累积，并随成功规则保存；后续 reasoning 错误不会让已恢复历史消失或重新带回旧续接 ID。重试期间检查点失效时保留最后真实错误；其他条目的解密错误不能扩大 compaction 的有损删除资格。

### `primary_failover.state_recovery_retention_hours`

默认 `0`，不保存恢复用对话正文。显式设置为 `1`–`720` 的整数，才在现有 SQLite 日志库中保存有界检查点：单项最多 4 MiB，总量最多 64 MiB；仅记录完整成功 JSON/SSE 对应的可见历史。适用于原生 Responses local、Remote V1/V2 和 continuation；Responses 切到 Chat/Messages 上游后，完整成功的客户端响应也续存新 ID，供后续多轮恢复。保存历史取自转换前已恢复的 Responses 请求，保留工具回合和 fidelity，不保证隐藏推理等价。设置回 `0` 会逻辑删除检查点；即使随后重新开启，也只有重新开启后收到的请求才有保存资格。这不清除其他日志、抓包或备份，也不是磁盘安全擦除。

非 null 的 `conversation` 是远端历史引用，不能仅凭本轮可见输入记录完整检查点、证明目标无状态健康或执行无引用去 ID/有损清理。跨档案 strict 恢复若仍含该引用，保留真实错误，不将远端已有调用对应的本轮工具结果当孤立项删除；明确错误的安全定向修复仍可执行。只有本地完整历史可记录；合法省略 `input` 与空数组按相同规则处理，上一轮 `instructions` 不随 continuation 继承。

多账号轮选下，原生 Responses 会话按已有归属选择账号。重启后，读取或续聊在正确账号上成功，可以重新建立缺失的归属；失败、删除或仅做路由试算不会建立归属，也不会覆盖另一账号仍有效的绑定。

成功修复的规则元数据独立保存 24 小时、最多 8192 项，不含明文、原始密文、item ID 或凭据；规则按会话、目标资源与状态集合指纹隔离，不缓存失败。没有稳定会话标识时不跨请求保存恢复关联。重建长历史会增加输入 token，超限或缺少材料时明确失败，不偷偷裁剪。

V2 检查点以客户端提交的前缀建立匹配指纹，以实际成功请求保存恢复历史；自动恢复已展开旧 compaction 时，两者仍独立保留。接受已观察前缀及项目合法去 ID 后的前缀，仍校验内容、顺序和工具关联；带远端引用的请求不使用去 ID 等价匹配。新检查点补记至多三个 SHA-256 指纹，缺少这些可选指纹时仅支持原始前缀和从 compaction 开始的裁剪窗口，不补造历史证据。

升级后使用新的内部检查点键与目标健康证据键，忽略旧版本无法证明历史完整性的记录；旧行按原 TTL/容量规则清理，成功恢复规则继续复用。新检查点可跨重启恢复，但旧版本无法读取新键；此前只留在旧检查点中的历史不会自动迁移。默认关闭的正文留存及容量不变。

通用恢复的目标健康、未知来源失败计数和成功规则按实际协议、完整上游 URL、项目/组织等资源头、代理和凭据身份隔离，包括实际透传的 `api-key`、`anthropic-api-key`、`x-anthropic-api-key` 等账号头。同一 `state_domain_id` 不代表不同资源可共用证据；OAuth 使用稳定账号身份，正常刷新令牌不清空证据。旧资源身份下的证据和成功规则重新学习，不删除历史检查点；明确加密错误的恢复条件保持不变。

Primary 健康分类与通用恢复排除共用账号失败证据：明确的错误码、无效凭据或余额不足等错误短语才作为依据，`authentication`/`billing` 等裸词及边缘诊断标签不触发账号隔离。恢复只检查错误 message/code/type，不扫描 metadata 或请求回显；真实鉴权、配额、限流和资源不可用仍排除，既有 HTTP 状态优先级与恢复预算不变。

健康页每 4 秒自动刷新可通过头部“暂停自动刷新 / 恢复自动刷新”控制；暂停时 Hero 显示“已暂停自动刷新”，手动“刷新状态”仍可用，恢复会立即刷新并重新开始轮询。健康页“存储与客户端”还显示服务进程卡片：PID、Node.js 版本、启动时间、运行时长、常驻内存 (RSS)、堆内存与系统内存占用、系统负载（1/5/15 分钟与 CPU 核数）与进程 CPU 时间（来自 `/api/health` 的 `runtime` 字段，同时随 SSE 快照更新）。

### Primary 调度状态

`GET /api/health` 与 Studio 实时快照包含只读的 `primary_failover`：当前调度模式（`auto` 自动调度、`fixed` 固定档案或活动档案 `rotation_opt_out`、`pinned` 下一次请求强制指定）、`auto_schedule`、待生效的 `forced_profile_id` / `forced_profile_name`，以及每个候选的 `profile_id`、`profile_name`、`name`、`key_id`、`key_label`、`active`、`rotation_opt_out`、`key_priority`、`order`、派生状态（`healthy` / `sticky_only` / `rate_limited` / `cooling` / `quarantined`）、`in_flight`、`sticky_sessions`、成功/失败与分类失败计数、wall-clock ISO 截止时间（`cooldown_until`、`quarantine_until`、`rate_limit_until`、`sticky_only_until`，过期或未设置为 `null`）、`last_result_at`、`last_first_token_ms` 与未过期的 `model_cooldowns`（`model`、`until`、`reason`）。快照不触发候选对账、代次递增或强制选择清理，也不包含上游凭据。

Studio 健康页在“存储与客户端”与“搜索回退”之间渲染“Primary 调度”区块：调度模式、候选数、可接新流量数、冷却或隔离数摘要，待生效强制选择的提示与“取消强制选择”按钮，以及每个候选的状态徽标、成功/失败、进行中、粘性会话、优先级、首字耗时、最近结果、冷却截止时间、模型冷却与失败构成；“配置档案与路由”按钮跳到配置页的路由页签。没有候选时提示先保存 Codex 档案并设置当前档案。

每个档案的首个候选在未被强制时显示“下次强制使用”，需行内二次确认。`POST /api/primary-failover/force` 接受 `{ "profile_id": "…" | null, "confirm": true }`：字符串时要求该档案属于当前 Codex Primary 候选，强制下一次 Primary 请求使用该档案并清除现有会话粘性（未知档案返回 404），`null` 时只取消待生效的强制选择、不清粘性也不改变调度模式；成功后广播 Studio 快照并返回 `{ "forced_profile_id": …, "forced_profile_name": … }`（取消时为 `null`）。缺少 `profile_id`、`profile_id` 非字符串/非 `null` 或未带 `confirm: true` 返回 400。

候选有失败、冷却/隔离或模型冷却时显示“重置健康”，有粘性会话时显示“清除粘性会话”，均需行内二次确认。`POST /api/primary-failover/reset` 接受 `{ "candidate_id": "…", "scope": "health" | "stickiness", "confirm": true }`：`health` 原地清除该候选的成功/失败计数、冷却/隔离、模型冷却与最近结果并保留在途计数（进行中的旧预留随后完成时按新状态结算）；`stickiness` 只删除该候选的 session/continuation/compaction 绑定并返回清除条数。未知候选返回 404，缺少 `candidate_id`、非法 `scope` 或未带 `confirm: true` 返回 400；成功后广播 Studio 快照并刷新健康。

### Claude 调度状态

`GET /api/health` 与 Studio 实时快照包含只读的 `claude_scheduling`：`active_profile_id` / `active_profile_name`、`long_context_bytes`，六个场景的映射（`scene`、配置的 `profile_id` / `profile_name` / `model`，以及实际生效的 `effective_profile_id` / `effective_profile_name`），以及每个 Claude 档案（无活动档案时为 `profile_id: null` 的默认路由）的 `key_strategy`、`rotation_opt_out`、`sticky_reserve_seconds` 与启用密钥列表。每把密钥包含 `key_id`、`key_label`、`is_direct`、`priority`、派生状态（`healthy` / `sticky_only` / `rate_limited` / `cooling` / `quarantined`）、`in_flight`、`sticky_sessions`、成功/失败与分类失败计数、wall-clock ISO 截止时间、`last_result_at` 与 `last_first_token_ms`；不包含密钥值。快照只读，不清理粘性或健康记录。

Studio 健康页在“Primary 调度”与“搜索回退”之间渲染“Claude 调度”区块：当前档案、场景绑定数、密钥池总数与冷却/隔离数摘要；六个场景的实际生效档案与模型覆盖；各档案的密钥池状态、优先级、在途/粘性会话、首字耗时、最近结果、冷却截止时间与失败构成；“配置 Claude 路由”按钮跳到配置页路由页签（Claude 作用域）。

密钥有失败、冷却/隔离时显示“重置健康”，有粘性会话时显示“清除粘性会话”，均需行内二次确认。`POST /api/claude-scheduling/reset` 接受 `{ "profile_id": "…" | null, "key_id": "…", "scope": "health" | "stickiness", "confirm": true }`（`profile_id: null` 仅在无活动 Claude 档案时代表默认路由）：`health` 原地清除该密钥的成功/失败与分类计数、冷却/隔离/仅粘性截止时间、最近结果与首字并保留在途计数；`stickiness` 只删除该密钥的 session pin 并返回清除条数。未知档案/密钥返回 404，缺少 `key_id`、非法 `profile_id`/`scope` 或未带 `confirm: true` 返回 400；成功后广播 Studio 快照并刷新健康。

### 调度事件

`GET /api/health` 与 Studio 实时快照包含有界只读的 `scheduling_events`（最新在前，合并 Primary 与 Claude 两个作用域，最多 40 条；每个作用域进程内保留最近 25 条，重启清空）：记录强制选择设置/取消/消费（`force_set` / `force_cancelled` / `force_consumed`）、候选与密钥重置（`candidate_reset` / `key_reset`，含 `reset_scope`、`health_reset`、`stickiness_cleared`）以及候选/密钥派生状态迁移（`state_changed`，含 `from_state` / `to_state` 与结果类别 `reason`）。事件包含 `profile_id` / `profile_name`、`target_id` / `target_label` 与 wall-clock ISO 时间 `at`，名称按当前配置解析；不包含密钥值、请求正文或请求头。普通请求不改变派生状态时不产生事件；读取快照不会追加或消费事件。

Studio 健康页在“Claude 调度”与“搜索回退”之间渲染“最近调度事件”区块：按时间倒序列出事件的作用域徽标（Primary / Claude）、中文描述与时间，空态提示暂无记录；区块右上提供“导出 CSV”，按当前顺序导出结构化字段（`time`、`scope`、`kind`、`profile_id` / `profile_name`、`target_id` / `target_label`、`reset_scope`、`health_reset`、`stickiness_cleared`、`from_state` / `to_state`、`reason`），空列表时禁用。

### `web_search_fallback`

Codex Responses 与 Claude Messages 的原生搜索可共用自动回退，不按 host 白名单区分。默认策略（`on_error: "unsupported"`）下，客户端与上游协议一致时第一次仍发送原生搜索；只有明确的“不支持 web_search”错误才记忆该档案，并在本次请求内改用 MCP、由同一模型继续回答。以后同一连接与模型直接使用 MCP，切换档案再切回来或重启服务都保留记忆。认证、限流、配额、模糊 400 或仅拒绝 `external_web_access` 等工具参数时，后续请求仍可使用原生搜索。升级后，曾按旧规则记为不支持的连接会在下次同协议搜索时重新探测。

`on_error` 控制原生搜索失败后的替换范围：`unsupported`（默认，仅明确的“不支持 web_search”错误）、`search_failure`（任何原生失败都改走 MCP，但 401/402/403/429 仍原样返回客户端且不调用 MCP；非“不支持”类失败不写入记忆，下次仍先探测原生）或 `always`（不发送原生搜索，直接使用 MCP）。触发回退时，日志的 `native_error` 记录截断后的原生失败摘要（最多 240 字符）。

在配置文件或 `PATCH /api/config` 中设置以下全局字段；档案切换不会覆盖它。也可以在 Studio 的“配置 → 搜索回退”页签中编辑同样的字段（开关、触发策略、搜索上限与 MySearch / Tavily 端点），页签同样只保存环境变量名，令牌由运行 CompactGate 的进程环境提供。示例中的 MySearch 地址须替换为实际 Streamable HTTP MCP 地址：

```json
{
  "web_search_fallback": {
    "mysearch": {
      "url": "http://127.0.0.1:8765/mcp",
      "authorization_env": "MYSEARCH_TOKEN",
      "tool_name": "search"
    },
    "tavily": {
      "url": "https://mcp.tavily.com/mcp/",
      "authorization_env": "TAVILY_API_KEY",
      "tool_name": "tavily_search"
    },
    "on_error": "unsupported",
    "max_searches": 4
  }
}
```

`on_error` 仅接受 `unsupported` / `search_failure` / `always`；`max_searches` 为 1–16 的整数（默认 4），限制单次请求内实际执行的 MCP 搜索次数，且仍服从工具自身的更小 `max_uses`。非法值在保存配置时被拒绝；局部 PATCH 省略这两个字段时保留原值。`PATCH /api/config` 传 `web_search_fallback: null` 会移除整块配置（Studio 关闭开关并保存时发送 `null`，配置文件不残留空对象）；导入文件中的 `null` 同样视为关闭。

每次实际搜索依次尝试 MySearch、Tavily。握手失败、工具不存在、参数 schema 不兼容、工具报错或超时均进入下一家；空搜索结果是合法成功，不会无意义地再搜一次。MCP 工具必须声明 `query` 参数；配置的工具名须与该服务器 `tools/list` 一致。域名限制必须能映射到工具的 `include_domains` / `exclude_domains`，不支持时不会静默丢弃限制。每家最多 15 秒，整个请求仍受原有 deadline 与取消控制。

工具执行结束后的 MCP 会话清理错误只记录脱敏诊断，不覆盖搜索结果或原始业务错误，也不触发下一家搜索；客户端主动取消仍立即结束请求。Responses 的 `tool_choice.allowed_tools` 在回退时同步替换原生搜索引用，内部续轮继续保留允许范围；搜索额度耗尽后移除搜索项，允许集合为空时禁用工具。

调用 MCP 前会校验工具选择与调用 ID。客户端显式选择其他工具，或模型返回空调用 ID 时，拒绝内部搜索并返回明确错误。原生搜索错误超过 8 MiB 缓冲上限时，返回完整的有界 502 错误。

至少一个 URL 非空才启用；两个 URL 都清空即关闭（Studio 关闭开关并保存会发送 `null` 移除整块配置）。URL 仅接受 HTTP(S)，不能内嵌用户名、密码、query 或 fragment；鉴权使用 `authorization_env` 指定的 Bearer token，公开配置只返回环境变量名。此入口连接 HTTP MCP 服务，不自动读取 Codex/Claude 的私有 MCP 配置，也不启动 stdio MCP 子进程。

Studio 的健康页“搜索回退”区展示运行态：是否启用、触发策略、单次搜索上限、两个端点的配置状态与 `authorization_env` 对应进程环境变量是否已设置（只返回布尔值，不返回变量值）、已记住“不支持原生搜索”的连接（通道、协议、工具类型、模型、上游 Host 与时间；升级前的旧记录元数据为空）以及“清除能力记忆”按钮；配置页“搜索回退”页签为已启用的端点显示环境变量就绪徽标（已设置 / 未设置 / 变量名无效），通过 `GET /api/config/env-presence?names=A,B` 查询。清除能力记忆需 `POST /api/search-fallback/memory/clear` 带 `{ "confirm": true }`，会同时清空持久记忆与进程内已探测为支持的缓存，不删除日志或配置；清除后下次原生搜索会重新探测。

记忆按客户端、档案、上游协议、工具版本、模型及实际 URL/凭据/资源头/代理隔离，仅在日志 SQLite 中保存 SHA-256 指纹、时间和可读的作用域元数据（通道、协议、工具类型、模型、上游 Host；不保存请求、结果或凭据），健康页只展示元数据、不返回指纹。两端使用同一份账号头定义，透传 API Key、Cookie 或项目身份变化会重新探测；OAuth 正常刷新令牌保留同账号结论。升级后不复用缺少这些账号头的旧记忆。同进程并发首次请求协调探测；最多保留 8192 项，淘汰旧项后会重新学习。

跨协议原生搜索的结果与加密历史目前不能无损转换，因此该路径直接使用 MCP，日志原因是 `wire_format`，不会声称上游原生能力已验证。模型目录、计数与压缩动作不进入回退。普通客户端工具仍交给客户端执行；内部搜索使用顺序工具调用，最多 `max_searches` 次搜索（默认 4，`max_uses` 更小时服从该值），超过限额或混合并行调用明确失败。客户端显式强制使用搜索工具时，内部模型回合必须返回搜索调用，否则回退失败且不调用 MCP（无原生错误时返回 502，有原生错误时沿用其状态并附加 `Search fallback upstream ignored the forced search tool.` 摘要）。`user_location` 与离线搜索限制目前不能保真回退，仍明确报错。

原生成功保持原有流式交付。MCP 回退会先完成内部搜索和模型续答，再输出 JSON 或完整 SSE，因此首段输出可能更晚；不会把私有工具调用、原始搜索 JSON 或伪造的厂商加密搜索结果交给客户端。跨回合普通历史保留最终回答及其中的来源链接；它不是完整原生搜索历史的等价替代。两家 MCP 都不可用时返回真实错误，不承诺外部服务永久可用。

Responses 请求携带有效 `conversation`（字符串或带 `id` 的对象）时，搜索续轮只提交新的工具结果，前轮输入和输出由远端会话保存，避免重复历史。省略或 `null` 的会话继续携带显式历史，`previous_response_id` 的原有续接方式保持。

内部模型最终失败、状态恢复耗尽或原生拒绝后 MCP 不可用时，均使用客户端的既有协议转换器，覆盖 HTTP 错误、HTTP 200 错误正文和 SSE 失败。Codex OAuth 的 `response.done` 失败也按客户端请求转换为 JSON 或 SSE 错误；原始状态、错误信息与诊断正文仍保留。

Primary 健康只接受完整、无错误的 HTTP 2xx 为成功。生成请求返回 3xx 或 HTTP 200 后断流，即使没有错误摘要，也不能清空失败计数，达到既有阈值后影响后续 key 选择；模型目录的 304 透传不参与健康结算。模型完整成功而仅 MCP 不可用时，不累计模型失败；客户端取消仍单独分类。

搜索模型的非法输出、空调用 ID、无效查询或违反工具选择约束属于模型失败，两端均按现有健康阈值处理；MCP 故障及客户端搜索参数限制错误不因此惩罚模型。

首次原生搜索被明确拒绝但已报告用量时，该用量与内部模型轮次一同计入客户端、日志和统计，按既有缓存口径归一且只累计一次。未报告用量的原生拒绝不补造计数；已记忆不支持的后续请求不会重复计入首次探测。

请求日志的 `web_search_recovery` 包含触发原因（`unsupported` / `remembered` / `wire_format` / `native_error` / `always`）、原生状态、触发原因来自原生失败时的截断 `native_error` 摘要（最多 240 字符，`unsupported` 与 `native_error`）、成功使用的 provider、搜索次数、模型轮次和结果。Token 用量按实际发出的内部模型请求累计，包含失败、断流前已收到的计数和状态恢复重试。返回给客户端时，每轮先规范化缓存口径，再转换为客户端协议后合计；同协议上游也适用。Responses 输入包含缓存，Messages 输入为扣除缓存读取/写入后的新输入，缓存拆分分别累计；输出缓存归入输出总数。旧的另计别名不会再次相加，同协议的其他用量扩展继续保留。同一缓存写入以总量或按时长分项上报均计一次。日志汇总遇到不同轮次混用“缓存另计”和“缓存已含在输入/输出”的口径时，统一为包含缓存的计数，避免统计重复相加；同口径轮次保留原语义。某次尝试缺少的计数在汇总时保持未知。MCP 服务故障不作为模型档案故障。Codex 和 Claude 入口连接原生 Responses 上游时，内部模型轮次均复用现有明确加密错误恢复，遵循 `primary_failover.state_portability` 开关；OAuth 每轮复用原请求准备逻辑。搜索前后恢复产生的保真降级会传递给后续模型轮次；启用检查点留存时也会保存该等级，后续通过 `previous_response_id` 恢复不会重新标为 `exact`。

同一内部模型尝试的 Responses、Messages SSE 以及失败后重试的用量均使用共享计量规则合并，包括嵌套缓存明细。尾帧省略计数、填零或返回 `null` 时保留此前已知值；上游把全部输入折入缓存读取时也不会重复累计。被忽略的全零尾帧不会把未知缓存或推理明细补成 0，真实上报的零值与同协议其他用量扩展继续保留。Codex、Claude 的最终 JSON/SSE 用量与日志遵循同一累计口径。

内部模型轮次的早期 SSE 状态错误同样进入该恢复链，包括 Codex OAuth 的 `response.done` 失败。缓冲执行仍遵循 64 KiB、1 秒及输出/工具事件边界。MCP 执行后，状态恢复只重试含已有搜索结果的模型轮次。原本携带上游状态的 Codex 请求遇到泛化错误时，仍须满足原有证据条件才能续答重试。耗尽该轮预算后交付最后一次模型错误。

搜索回退跨协议转为 Messages 时，也保留已知缓存聚合 `cached_input_tokens`，以及明确上报或由完整输入/输出计数推导的 `total_tokens`。各轮已知聚合可相加，任一轮未知的读取/写入分项仍省略，不从聚合值反推或补零。

### `compact`

compact 请求走的上游。

CompactGate 只在以下精确信号出现时标记为压缩流量：路径是 `/v1/responses/compact`（`remote_v1`）；`/v1/responses` 的 Codex turn metadata 中 `request_kind` 是 `compaction`（`local`，实现为 `responses_compaction_v2` 时为 `remote_v2`）；或者 input 中存在 `type: "compaction_trigger"`（`remote_v2`）。body 中的 `client_metadata` 优先于兼容请求头。压缩成功后的普通 `/v1/responses` 后续 turn 即使携带 `type: "compaction"` 和 V2 beta 标记，也保持普通 `primary` 日志；Responses provider state 原样保留，CompactGate 的 `cg1_` 编码状态可还原为摘要消息。它不会根据提示词、模型名或 token 数猜测请求用途。Remote V2 的真实压缩动作仍使用 Primary 上游。

### `compact.upstream_mode`

可选值：

- `split`：local/Remote V1 compact 请求走 `compact.base_url`
- `primary`：local/Remote V1 compact 请求也走 `primary.base_url`

Remote V2 始终走 primary 上游，不受此项切换，也不会改写为 compact 模型。

### `compact.model_mode`

可选值：

- `linked`：按模板改写模型名
- `custom`：无论原模型是什么，都改成固定模型

### `compact.model_template`

当 `model_mode = "linked"` 时使用。

比如：

```text
{model}-openai-compact
```

如果原模型是：

```text
gpt-5.5
```

那么 compact 请求会被改写成：

```text
gpt-5.5-openai-compact
```

### `compact.model_override`

当 `model_mode = "custom"` 时使用。

例如你可以固定改成：

```text
my-compact-model
```

### 上游扩展头与显式代理

`primary`、`compact`、`claude.primary`、`claude.compact` 都支持：

```json
{
  "extra_headers": {
    "x-provider-feature": "enabled"
  },
  "proxy_url": "http://user:pass@127.0.0.1:8080"
}
```

`extra_headers` 会随 profile 保存，但禁止认证、Cookie、长度和 hop-by-hop 头；
值不会从 `GET /api/config` 返回，抓包也按配置头名动态脱敏。`proxy_url` 仅接受
HTTP CONNECT 代理，显式配置优先于环境代理且非法值直接失败，不会静默直连。

CONNECT 隧道的 TLS 证书按实际目标主机名或 IP 校验；IP 目标不发送 DNS SNI，也不会退回按 `localhost` 校验。

HTTPS CONNECT 隧道会复用：每个目标最多保留 2 条空闲连接，每个代理最多 8 条，
代理缓存最多 8 项，空闲 4 秒后关闭。缓存淘汰不打断在途请求，最后一个服务关闭后
释放空闲隧道；活动请求仍遵循原有总超时，不因连接复用自动重发失败的模型 POST。

成功 SSE 终态后，若客户端先于上游 HTTP EOF 断开，自有 CONNECT agent 会尝试
消费剩余响应以保留连接。业务结果、usage 和请求耗时仍按原边界结算，尾部不会
继续写入已结算结果；每次收尾最多 500 毫秒和 64 KiB（线上字节），每个代理
最多同时收尾 8 条，且不延长原请求 deadline。这些是保守资源上限，不是实测
最优参数。超限、连接异常或 agent 退役时关闭尾部；最后一个服务 owner 退出
也会取消收尾，不影响其他 owner 的在途请求。终态前取消、失败响应与非自有
agent 保持原有处理；上游要求关闭连接或不正常结束 HTTP 时不能保证复用。

成功终态后的客户端取消不会强行结束压缩解码器并制造“缺少压缩尾部”的错误；原生 Claude 压缩 SSE 的终态修复适配器遵循同一规则。先处理已收到的字节，真实压缩错误仍记为失败。正常 HTTP EOF 继续完整校验，CONNECT 收尾预算保持上述边界。

请求因终态前取消或超时失败后，源流、客户端流和状态恢复门控的观察器会停止观察并销毁解压流，不再处理排队数据或改写已结算证据。

上游发送 TCP reset 时，已观察到终态的响应继续完成转换器和观察器结算；若完整压缩字节已经收到、终态仍等待异步解码，则先严格结束源解码并校验压缩尾部，确认终态后再完成交付。缺少终态、压缩截断、坏校验及总超时仍失败，失败/incomplete 终态保留原语义，不因连接重置改成成功。

真实模型请求的传输诊断默认关闭。需要时在**获准启动的实例**环境中设置
`COMPACTGATE_TRANSPORT_DIAGNOSTICS=1`，每次出站尝试结束后会向标准输出打印
一条 `type=upstream_transport` 的 JSON，不写入数据库，也不更改 tok/s 口径。
启用或关闭它不代表已获得重启现有服务的授权。

- `request_id` 关联服务端生成的请求日志 ID，`attempt_id` 区分同一请求的多次
  出站尝试；无关联请求 ID 的内部调用为 `null`。不输出正文、路径、query、
  请求头、凭据或错误原文，仅保留上游 host、状态和有限原因分类。
- `*_ms` 均为相对本次尝试起点的单调耗时；未发生的阶段为 `null`。
  `request_elapsed_at_start_ms` 是尝试开始时原请求已耗时，可能包含前次尝试和退避。
- `reused_socket` 来自 Node 的实际请求标记；`socket_ready_ms` 对 CONNECT 包含
  隧道与 TLS 就绪时间；`request_sent_ms` 是本地写出完成，不代表上游已接收。
- `headers_ms`、`first_body_byte_ms` 分别表示收到响应头和首个正文块，不等同于
  首个可见文本 token。`terminal_observed_ms` 是识别语义终态的时刻，压缩响应
  在解码后观测；无法识别的终态保持 `null`，不能直接据此推算纯模型生成时间。
- `result_settled_ms`、`http_end_ms`、`request_closed_ms` 分别表示尝试结果结算、
  HTTP 消费完毕和 Node ClientRequest 结束。`request_closed_ms` 与 `close_reason`
  **不表示 TCP socket 已关闭**：正常完成时连接仍可能留在池中。
- `drain_started_ms`、`drain_bytes`、`drain_outcome` 标识收尾。结果包括 `complete`、
  `timeout`、`byte_limit`、`capacity`、`retired`、`closed`，未尝试为 `null`；
  `complete` 只证明 HTTP 收尾完整，不保证连接被后续请求复用。

诊断仅用于有限时段排查；输出量随实际尝试数增长，由进程日志的既有保留策略管理。
先对比同上游、同模型与相近输入/缓存样本的复用标记及建连耗时，再决定是否调整
4 秒空闲期限。连接优化无法替代上游限流、异常或大输入缓存未命中的独立排查。

排查冷/热连接耗时时，可对公开、无鉴权的 HTTPS 地址执行：

```bash
npx tsx scripts/upstream-latency.ts https://example.com/ http://127.0.0.1:7897
```

脚本连续发送 3 次 GET，输出实际复用标记及连接就绪（含 CONNECT/TLS）、发送完成、
响应头、首个正文块和结束时刻，时间单位为毫秒，均相对本次请求开始；`body_ms`
单独表示收到响应头后的耗时。每次最多 10 秒、正文最多 1 MiB，不输出正文或头，
不读项目配置，不接受带凭据的 URL 或带 query/fragment 的目标，不自动跟随重定向。
这用于定位连接成本，不代替真实模型生成吞吐，也不改变现有日志或 Token 统计口径。
失败仅输出脱敏错误码：参数非法为 `PROBE_INVALID_URL`，正文超限为
`PROBE_RESPONSE_TOO_LARGE`，总超时为 `ABORT_ERR`；其他网络错误保留其错误码。

### Claude 场景路由

`claude.scene_map` 可为 `long_context`、`background`、`web_search`、`thinking`、
`image` 和 `default` 指定 `profile_id` 与可选 `model`。`long_context_bytes` 使用
UTF-8 文本字节数判断，图片 base64 不计入。优先级固定为：显式请求 profile、
长上下文、后台任务、Web 搜索、思考、图片、默认。

Studio 配置页 Claude 作用域的“路由”页签提供“Claude 场景路由”面板：六个场景可分别选择已保存的 Claude 档案（或跟随当前档案）并填写模型覆盖，同时可编辑 `long_context_bytes`（0–104857600，0 或留空关闭）。草稿进入现有配置保存范围、脏检查与导入冲突保留（场景字段按字段合并），随 `PATCH /api/config` 或“保存到当前档案并应用”写入；保存后健康页“Claude 调度”区块同步反映生效档案与模型。

Codex 与 Claude 请求都可携带 `x-compactgate-profile: PROFILE_ID` 做单次精确选择；
非 ASCII ID 使用 `x-compactgate-profile-encoded`，值为原 ID 的 JSON 字符串按 UTF-8 转成无填充 base64url；两个选择头不能同时使用。仅 loopback 客户端可用，转发前会删除，且不会修改 active profile。Codex 显式选择绕过自动调度及其健康、粘性更新；Claude 仍在指定档案内选择密钥并结算密钥健康和会话绑定。

### Claude 思考参数适配

模型映射默认只修改 `model`，保留客户端的 `thinking` 与 `output_config`。
未知中转、自定义模型以及中转上的 Claude 同名模型，不再因为模型名未命中规则
就把 `effort` 换成 `budget_tokens`。例如 DeepSeek 自定义模型收到的
`output_config.effort: "max"` 会原样转发；字段是否生效仍取决于该中转的实际实现。

自动兼容仅在模型确实改变、最终端点为 `https://api.anthropic.com/v1/messages`、
目标 ID 已核实且不接受原 thinking 模式时启用。规则按具体 ID 匹配，
不推测未来版本、带前缀的别名或其他供应商能力：

- 已知 4.5 模型只接受手动预算；Opus 4.5 同时支持 `low`/`medium`/`high` effort，转换时保留受支持档位。
- Opus/Sonnet 4.6 与 Mythos Preview 接受两种模式，保留客户端原模式。
- 已登记的 adaptive-only 模型只在收到手动预算时转换；已有受支持 effort 优先于比例估算。
- 只调整必要字段，保留 `output_config.format` 等其他字段；不主动开启已关闭的思考。
- `count_tokens` 不做此适配；OpenAI 上游继续由已有转换器处理，`max` 映射为 `xhigh`。

兼容转换中的预算/档位比例是近似策略，不是官方等价关系；手动预算转成 effort
后不再具有相同的思考 token 硬上限，但不会扩大原 `max_tokens`。
仅在需要转换时，缺失/非法的 `max_tokens` 或预算、未知/不支持的明确 effort、
没有明确 effort 的 adaptive→预算请求、冲突的 adaptive+budget 参数会返回 422。
生成手动预算还要求 `max_tokens > 1024`；不足时不再静默关闭思考。
原样透传的请求仍由上游校验，不因本地规则未知而被拦截。

升级无需迁移配置或重填六槽位。曾依赖旧启发式的中转可能暴露参数不兼容；
应核实具体上游合同，不能恢复“所有未知模型都转预算”。能力依据见
[Anthropic thinking 支持表](https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting)、
[effort 说明](https://platform.claude.com/docs/en/build-with-claude/effort)；
[DeepSeek 官方兼容说明](https://api-docs.deepseek.com/guides/anthropic_api)不代表第三方中转已实现相同行为。

## Studio 页面能做什么

打开 `http://127.0.0.1:7865/` 后，你可以直接：

- 修改主上游和 compact 上游地址
- 为 Codex/Claude 的主路由和压缩路由选择上游协议
- 切换 `split` / `primary` 模式
- 切换 linked / custom 模型改写方式
- 从已保存的 Primary/Claude 上游按需拉取模型并选择思考强度，或保留自定义兼容模型
- Claude 模型选择后可确认同步到全部 6 个角色槽位，也可保留单槽位修改
- 直接保存 API Key，为同一档案的多把密钥设置优先级
- 预览某条请求会走哪条路由
- 查看健康状态
- 实时查看最近日志

Claude 每次成功拉取模型目录后，首次选择只修改当前槽位，并就地展示模型名称、六槽位范围与覆盖提醒。点击“应用到全部 6 个槽位”才会统一填写；选择“仅此槽位”或在确认区域按 Escape 不会覆盖其他槽位，重新拉取前不重复提示。批量操作仍只更新草稿，保存配置后生效，之后可继续逐项调整；不会修改 Codex 模型设置。

配置页六个 Tab 分别使用 `/config/profiles`、`/config/routes`、`/config/model`、`/config/search`、`/config/logging` 和 `/config/portable`，可通过浏览器前进、后退回顾切换历史。旧 `/config/preview` 入口进入路由工作区。

配置页不要求一屏放下全部内容：主内容区统一纵向滚动，表单最大宽度为 1080px。连接页依次展示基础连接、密钥池、压缩策略与高级策略；短模型表单按内容高度展示。搜索回退页签是全局设置，不显示客户端切换：开关、触发策略、搜索上限与两个 MCP 端点进入同一草稿，关闭开关保存即移除 `web_search_fallback`；面板提供“查看搜索回退日志”入口（清空其他日志筛选并按 `search_recovery=any` 打开日志页）。未修改时保存状态跟随内容，有草稿或错误时突出粘性保存栏，低高度窗口改回文档流以免遮挡字段；保存仍作用于全部配置。配置页签在包含未保存草稿字段时显示琥珀色圆点与“此页签有未保存改动”提示（连接/路由、模型、搜索回退、日志存储四个表单页签分别映射），切换页签后仍能定位改动位置。“待应用”浮层还提供“查看字段差异”，按草稿版本请求 `POST /api/config/diff`，用共享差异视图显示当前值与草稿值（只读、不含密钥明文；草稿变化后需重新查看）。备份页先选择文件，再展开摘要和覆盖确认；“备份与迁移”页还列出服务端版本备份（默认最近 3 份），支持“立即备份”手动创建当前已保存配置的备份（同样按最近 3 份轮换），并支持二次确认后恢复或删除，恢复会替换当前运行配置并丢弃未保存草稿；每份备份可展开“对比当前配置”，只读查看与当前已保存配置的公开字段差异（不显示密钥明文，恢复后使用备份值）；也可点击“下载”保存该备份的完整 JSON（文件可能包含直填 API key，请按凭据文件保管）。“连接与路由”页底部的“请求超时”折叠区可编辑 Codex 主路由 / 压缩 / Claude 三档请求超时（毫秒，1–2147483647，默认 120000 / 900000 / 900000；留空或非法值保存时保持当前值，超限值按上限保存）；“服务监听地址”折叠区可编辑 `host:port`（`#config-listen`），同时显示已保存地址与当前进程监听，保存只写入配置并在下次启动生效，不会重启当前服务，已保存与当前进程不同时提示重启后切换；“日志存储”页顶部显示最近一次健康采样得到的 SQLite 与抓包当前占用/上限及进度条。

预览或重新部署必须使用新的空闲端口，并隔离构建产物、配置和数据库；不得覆盖当前服务使用的 `dist/`，也不得停止、重启或替换现有服务。预览使用合成数据，不复制生产凭据。详见项目 `AGENTS.md`。

总览直接展示已生效的两端档案、主路由与主模型覆盖，并提供统计、用量与试算入口。总览“保留日志累计”卡的三个通道计数（Codex 主路由 / Compact 压缩 / Claude 路由）为按钮，点击清空其他日志筛选并按该通道打开日志页。总览页卡片按内容自然定高，内容超过一屏时由主内容区滚动，不再把卡片压到 120px 最小高度导致“最近请求”表格只剩一条缝、多条“最近错误”被后续卡片遮住；最近请求的 8 行完整显示。最近请求与最近错误排在“当前运行配置”之前，最近错误无数据时折叠为一行紧凑卡片（不再渲染空态块）；最近请求表端点列加宽到 13%，1280px 下 `/v1/messages` 等端点路径不再截断。总览的“最近错误”面板列出当前全局窗口内最近 5 条失败请求（时间、状态、通道、模型、耗时与错误摘要），点击在日志中打开该请求；“查看全部错误”清空其他筛选并把日志页切到错误筛选。总览的“在途请求”面板订阅 `/api/events` 的 `live` 事件实时列出正在处理的代理请求（方法、路径、路由、档案、上游 Host、阶段与已耗时），已耗时每秒在本地推进；浏览器不支持 SSE 或实时通道中断时回退为每 2 秒轮询 `/api/live`，空闲时显示明确空态；只展示运行中请求，不写入日志或数据库。“实时脉搏”按当前日志页的请求开始时间聚合最近 30 分钟（每分钟一根柱，错误占比用警示色叠在柱顶），并明确标注不代表全库统计；有请求的分钟柱可点击，按该分钟范围（`from` / `to`）下钻日志，无请求柱保持静态。按 `⌘K`（Windows/Linux 为 `Ctrl+K`）或点击侧栏“搜索或跳转”打开命令面板：可搜索并跳转全部页面与配置页签、刷新健康状态与日志、切换主题、导出配置、复制 OpenAI / Claude 端点；面板支持上下键选择、`Enter` 执行、`Esc` 关闭，复制类操作在面板底部显示结果而不关闭；输入任意关键词时还会追加“在日志中搜索“…””，执行后清空其他筛选并带着该关键词打开日志页；命令面板还提供“查看错误日志”（清空其他筛选并切到错误筛选），以及输入请求 UUID 或含 `open=<uuid>` 的日志链接时优先显示“打开请求 <uuid>”，执行后在日志页展开该请求详情。侧栏导航项在鼠标悬停或键盘聚焦时预取对应页面的懒加载 chunk，页面切换无需等待资源下载。按 `?` 或命令面板“查看键盘快捷键”可打开快捷键说明（全局与请求日志）。日志页支持键盘浏览：`J` / `K` 在可见请求行之间移动焦点，`Enter` / 空格展开详情，`Esc` 收起，`/` 聚焦搜索框；输入框内按键不受影响。日志页的筛选条件（通道、状态、上游、搜索、响应模型、凭据、档案、结果分类、端点、状态码、错误摘要、Claude 场景、耗时阈值、生成速度阈值、搜索回退与下钻范围）写入地址栏 hash 查询串（如 `#logs?route=claude&status=error&q=timeout`），展开某一行时再写入 `open=<request_id>`；刷新或分享链接可恢复同一视图并展开对应请求，日志详情的“复制链接”会复制带当前筛选与 `open` 的地址，清除筛选后回到 `#logs`；日志页头部的“复制筛选链接”把当前完整筛选（通道、状态、上游、搜索、响应模型、凭据、档案、结果分类、端点、状态码、错误摘要、Claude 场景、最小耗时、最大耗时、生成速度、搜索回退与下钻）编码为 `#logs?…` 地址复制到剪贴板。在日志页与样本概览之间切换时，当前筛选查询串会继续写入目标页面的 hash（`#logs?…` / `#samples?…`），刷新或分享样本页链接可恢复同一范围。日志页工具栏把高频控件（搜索、通道、状态、快捷时间、日期范围、只看错误）放在主行，其余 16 个筛选收进“更多筛选”浮层（来源 / 结果 / 耗时与速度三组，“来源”组的“响应模型”下拉列出全部响应模型、当前范围各有效响应模型及请求数（含“未识别模型”），选项来自响应新增的 `model_counts` 分面（忽略模型筛选本身、仍遵守其余条件，按请求数降序、同数按模型名升序，未识别模型排在最后）；已选但当前范围未出现的模型保留并标注“当前范围未出现”；已激活数量显示在按钮上；桌面浮层覆盖表格而不挤占表格高度，短视口下自动向上翻转并把最大高度限制在可用空间内，窄屏展开为流式面板，Esc、点击外部或“收起”关闭）。当前筛选 chip 仍显示在工具栏下方；命名视图（浏览器本地存储，最多 20 个，同名覆盖；点击视图恢复全部筛选，× 删除；匹配当前筛选的视图高亮，应用后继续修改筛选时该视图显示“更新”按钮可一键覆盖，同名保存保留原视图 ID）与“保存当前筛选”并入工具栏，提供方计数位于工具栏右侧，“保存当前筛选”在无筛选时禁用。命令面板还会列出浏览器本地保存的日志视图（“日志视图：名称”），可按名称或筛选摘要搜索并直接应用后跳转日志页；从命令面板应用视图后再修改筛选，该视图同样显示“更新”按钮。工具栏还提供“导出视图 / 导入视图”，通过 JSON 文件迁移视图；同名导入覆盖筛选并保留原 ID，新视图追加，最多保留 20 个。已保存视图可点击 ✎ 原地重命名，保留原 ID 与筛选；空名称或与现有视图同名时拒绝并提示。总览“最近请求”的详情可直接“在日志中打开”该请求。仪表盘与用量页的视图偏好（范围、来源、度量、日期范围、粒度、端点度量、模型用量表排序、档案用量表排序、生成速度趋势统计）写入 `#analytics?…` / `#usage?…` hash，刷新或分享链接可恢复；默认值不写入。仪表盘“档案分布”面板按路由档案（含未记录档案）展示请求量、错误、Token、缓存命中率与平均耗时，点击按该档案下钻日志；用量页“档案用量”面板按档案列出请求、错误、输入/输出、缓存读取/创建、缓存命中率、总 Token、平均耗时与生成速度，可点击表头排序（写入 `#usage?profile_sort=&profile_dir=`）、导出 CSV 并按档案下钻日志。日志详情顶部显示请求摘要条（总耗时、首响应、首响应后、Token、缓存命中、生成速度）。日志详情与桌面凭据列显示请求使用的路由档案（`profile_name`，旧行或无档案为“—”），并提供“筛同档案”按钮；日志页“档案”下拉按已配置的 Codex/Claude 档案精确筛选（`profile_id`，含“未记录档案”），摘要、chip、URL hash、保存视图、导出与样本概览同步该维度；样本概览分组明细按上游、凭据、通道、模型与档案分组，点击“在日志中查看”会同时带上该组的档案筛选。日志详情另提供“筛同上游”按钮把当前上游 Host 写入日志筛选（桌面与移动端一致）；有决策轨迹的请求在摘要条下方显示“耗时分布”条，按读取与准备、上游、结算三段比例展示时间去向并标出首响应位置。日志详情的“路由试算”按钮把该请求的方法、路径与已保留的请求正文预填到路由页试算表单并跳转。日志详情的“复制 cURL”把请求方法、客户端路径与已保留的入站正文拼成可直接执行的 `curl` 命令（流式请求带 `-N`，未持久化的请求头不会补造）。日志工具栏提供“最近 15 分钟 / 1 小时 / 24 小时”快捷时间范围，写入与统计下钻相同的时间条件并保留精确模型筛选；快捷窗口旁还提供“日期范围”日历选择器（今天 / 昨天 / 近 7 天 / 近 30 天或逐日点选，最多 31 天），应用后写入带 `tz` 的本地日历日下钻并保留精确模型，触发器显示所选范围并高亮，未限定日历范围时显示“选择日期”；筛选区的“最小耗时”下拉可只看慢请求（≥ 1 秒 / 5 秒 / 30 秒或 URL 中的自定义阈值），写入 `#logs?min_duration_ms=…` 并显示可移除的 chip；“最大耗时”下拉（全部耗时 / < 100ms / < 1 秒 / < 5 秒或 URL 中的自定义阈值）只看更快请求，写入 `#logs?max_duration_ms=…`（严格小于该阈值）并显示可移除的 chip，可与最小耗时组合为耗时区间；“最小首响应”下拉（全部首响应 / ≥ 500ms / ≥ 1 秒 / ≥ 3 秒 / ≥ 10 秒或 URL 中的自定义阈值）只看首响应更慢的请求，写入 `#logs?min_first_token_ms=…` 并显示可移除的 chip；“最大首响应”下拉（全部首响应 / < 100ms / < 500ms / < 1 秒 / < 3 秒或 URL 中的自定义阈值）只看首响应更快的请求，写入 `#logs?max_first_token_ms=…`（严格小于该阈值；无首响应样本的记录不命中任一阈值），可与最小/最大耗时组合区分首响应慢与生成慢；“最小首响应后耗时”下拉（全部首响应后耗时 / ≥ 500ms / ≥ 1 秒 / ≥ 3 秒 / ≥ 10 秒或 URL 中的自定义阈值）只看首响应后耗时（总耗时 − 首响应）更慢的请求，写入 `#logs?min_post_first_token_ms=…` 并显示可移除的 chip；“最大首响应后耗时”下拉（全部首响应后耗时 / < 100ms / < 500ms / < 1 秒 / < 3 秒或 URL 中的自定义阈值）只看首响应后耗时更快的请求，写入 `#logs?max_post_first_token_ms=…`（严格小于该阈值；只匹配总耗时与首响应都有有效样本且总耗时 ≥ 首响应的记录），可与首响应阈值组合区分首响应慢与生成尾段慢；“最小生成速度”下拉（全部生成速度 / ≥ 10 / ≥ 30 / ≥ 60 / ≥ 120 tok/s 或 URL 中的自定义阈值）只看生成速度（首个输出至终态的输出 tokens/s）不低于阈值的请求，写入 `#logs?min_generation_tps=…` 并显示可移除的 chip“生成速度 ≥ n tok/s ×”；“最大生成速度”下拉（全部生成速度 / < 10 / < 30 / < 60 / < 120 tok/s 或 URL 中的自定义阈值）只看生成速度严格小于阈值的请求，写入 `#logs?max_generation_tps=…` 并显示可移除的 chip“生成速度 < n tok/s ×”，两者可与耗时、首响应阈值组合，无有效生成样本的记录不命中任一阈值；筛选区的“结果”下拉按结果分类精确筛选（全部结果 / 成功 / 上游 HTTP 错误 / 上游流错误 / 上游流未完成 / 客户端取消 / 终态后取消 / 超时 / 上游请求错误 / 未记录结果），写入 `#logs?outcome=…`（空值选择未记录结果）并显示可移除的 chip；筛选区的“端点”下拉列出当前已加载记录中出现的端点（精确匹配，写入 `#logs?endpoint=…`），“状态码”下拉提供 200 / 400 / 401 / 403 / 404 / 429 / 500 / 502 / 503 / 504 及 URL 中的自定义值（写入 `#logs?status_code=…`），两者都显示可移除的 chip 并进入摘要、导出与保存视图；错误摘要筛选来自仪表盘“错误摘要”面板、日志详情“筛同错误”或 URL `error_summary`（写入 `#logs?error_summary=…`，显示可移除的 chip“错误：… ×”并进入摘要、导出与保存视图）；筛选区的“搜索回退”下拉按搜索回退记录筛选（全部搜索回退 / 已回退 / 回退成功 / 回退失败 / 原生不支持 / 已记忆不支持 / 跨协议 / 原生失败 / 始终 MCP），写入 `#logs?search_recovery=…` 并显示可移除的 chip“搜索回退：… ×”（畸形 JSON 或未知原因/结果的记录不命中任何回退筛选，与日志读取校验一致）；若 `open=<request_id>` 指向的请求不在已加载窗口（或已被筛选排除），日志页按请求 ID 读取并置顶显示，可收起、忽略或按 `Esc` 关闭，请求进入窗口后仍展开表格行。健康页的“存储与客户端”区展示日志库持久化状态、Codex 客户端探测与客户端身份解析结果。健康页顶部提供七个区块锚点导航（概览 / 存储与客户端 / Primary 调度 / Claude 调度 / 最近调度事件 / 搜索回退 / 详情），点击平滑滚动到对应区块，当前所在区块的锚点随工作区/页面滚动高亮（`is-active` 与 `aria-current="location"`），各区块不再重复显示“运行时”眉标。健康页的“搜索回退”区展示是否启用、触发策略与搜索上限、MySearch / Tavily 端点的配置状态与环境变量是否已设置（只显示布尔结果，不读取或返回变量值）、已记住不支持原生搜索的连接列表（通道、协议、工具、模型、上游 Host 与时间），并可在二次确认后清除能力记忆（清除后下次原生搜索重新探测，不删除日志或配置），以及跳转到搜索回退配置页签；配置页搜索回退面板同样为已启用的端点显示环境变量就绪徽标（已设置 / 未设置 / 变量名无效）。仪表盘的历史范围指标卡附带“较上一周期”变化（等长前一窗口，上一周期无请求时显示“上一周期无数据”，持平显示“持平”）；仪表盘还提供“端点分布”“状态码分布”与“凭据分布”面板，点击任一行按该端点或状态码精确筛选日志（`endpoint` / `status_code`），或按上游凭据标签精确筛选日志，并带上当前统计范围；来源、响应模型、端点、状态码与凭据分布的行说明附带该桶的平均耗时（无样本时不显示）；仪表盘另有“响应耗时趋势”面板，按小时或天展示平均总耗时（存在首响应样本时叠加平均首响应虚线，存在首响应后样本时再叠加平均首响应后点线），以及“时段分布”面板：把 UTC 小时桶折叠为本地 0–23 时的请求柱状图，错误占比以砖红色叠在柱底并标出峰值时段。“响应耗时与生成速度”区显示近 5 分钟与所选范围的首响应、总耗时、首响应后（总耗时 − 首响应）与生成速度（tok/s，输出 Token / 首个输出至成功终态）的 P50 / P95 卡（含平均值与样本数）；仪表盘另有“模型耗时”面板（请求量 Top 12 响应模型的请求数、错误数、平均、总耗时 / 首响应 / 首响应后 P50 / P95，点击在日志页按该响应模型精确筛选）；仪表盘另有“端点耗时”面板（请求量 Top 8 端点的请求数、错误数、平均总耗时 / 平均首响应 / 平均首响应后与总耗时 / 首响应 / 首响应后的 P50 / P95，共 12 列，点击表头排序、点击端点按该端点精确筛选日志）；仪表盘另有“耗时分布”面板（按总耗时分为 `<100ms`、`100–300ms`、`300ms–1s`、`1–3s`、`3–10s`、`10–30s`、`≥30s` 七档的请求柱状图，错误砖红叠底，注明 P50 / P95 / 平均与样本数；点击有请求的柱体把该档耗时区间写入 `min_duration_ms` / `max_duration_ms` 并跳转日志页）与“最慢请求”面板（所选范围总耗时 Top 5，点击在日志中打开该请求）；仪表盘另有“首响应分布”面板（按首响应耗时复用同一套 7 档边界，错误砖红叠底，注明首响应 P50 / P95 / 平均与样本数；点击有请求的柱体把该档首响应区间写入 `min_first_token_ms` / `max_first_token_ms` 并跳转日志页）与“最慢首响应”面板（所选范围首响应耗时 Top 5，主值显示首响应、副信息含总耗时，点击在日志中打开该请求）；仪表盘另有“首响应后耗时分布”面板（按总耗时 − 首响应复用同一套 7 档边界，只统计两者都有样本且总耗时 ≥ 首响应的记录，错误砖红叠底，注明首响应后 P50 / P95 / 平均与样本数；点击有请求的柱体把该档首响应后耗时区间写入 `min_post_first_token_ms` / `max_post_first_token_ms` 并跳转日志页）与“最慢首响应后耗时”面板（所选范围首响应后耗时 Top 5，主值显示首响应后耗时、副信息含总耗时与首响应，点击在日志中打开该请求），仪表盘另有“生成速度趋势”面板（与“响应耗时趋势”面板同样提供“平均 / P50 / P95”分段切换，`#analytics?speed_trend=p50|p95`，默认平均不写入深链，按所选统计读取每个小时/自然日桶的平均生成速度与生成速度 P50 / P95（tok/s），图例、读数与 aria-label 同步切换，所选分位整段无样本时显示空态）与“生成速度分布”面板（按 6 档生成速度 < 10 / 10–30 / 30–60 / 60–120 / 120–240 / ≥ 240 tok/s 统计请求数与错误数，错误砖红叠底，注明生成速度 P50 / P95 / 平均值与样本数；点击有请求的柱体把该档区间写入 `min_generation_tps` / `max_generation_tps`（首档省略最小值、末档省略最大值）并跳转日志页），仪表盘另有“模型生成速度”面板（按平均生成速度降序排列请求量 Top 12 的响应模型，条形长度按最快模型归一，主值 `x.x tok/s`，meta 含 P50 / P95 / 样本数 / 请求数，无有效生成样本的模型不参与排行，点击模型在日志页按该响应模型精确筛选）与“最慢生成”面板（生成速度最低 Top 5，主值 `x.x tok/s`，meta 含模型、总耗时与首响应，点击在日志中打开该请求），以及“结果分布”面板（按结果分类展示请求数、错误数、总 Token 与平均耗时，错误分类用砖红色条，点击在日志页按该结果筛选）、“搜索回退”面板（汇总原生搜索失败后由 MCP 接管的回退请求数、成功 / 失败数、MCP 搜索次数与最终提供方 MySearch / Tavily，并按触发原因展示请求数、失败数与 MCP 搜索次数分布，有失败的原因用砖红色条标出，点击原因在日志页按该原因筛选，点击“查看全部回退日志”按已回退筛选；没有回退记录时显示空态且隐藏“查看全部回退日志”）与“错误摘要”面板（按裁剪后的非空 `error_summary` 统计错误请求 Top 12，占比以错误请求数为分母，砖红色条，meta 含 Token 与平均耗时，点击在日志页按该错误摘要精确筛选）。用量页的“总 Token”“请求”卡同样显示较上一周期变化。用量页的“模型用量”面板按响应模型列出请求数、错误数、输入 / 输出 / 缓存读取 / 缓存创建 Token、缓存命中率、总 Token、平均耗时与生成速度（11 列，点击模型在日志页按该响应模型精确筛选），表头按钮可按任一数值列排序（默认请求降序，再点切换升序，空值始终排后，`aria-sort` 同步，写入 `#usage?model_sort=…`，升序追加 `model_dir=asc`），面板头部“导出 CSV”导出当前排序行（文件名 `compactgate-usage-models-YYYY-MM-DD.csv`，含 Token 构成与表格同款缓存命中率）；“端点分布”面板行说明附带平均耗时，点击行在日志页按该端点精确筛选。日志页的“导出 JSON”把当前已加载记录按诊断白名单序列化为 `{ version, exported_at, filters, count, entries }` 下载，不含正文、请求头、凭据与自由文本错误。“导出 CSV”把同一批记录按同一诊断白名单扁平化为 31 列（UTF-8 BOM、RFC 4180 转义，文件名 `compactgate-logs-*.csv`），与 JSON 导出共享 `src/ui/shared/csv.ts` 序列化实现；空列表时两个导出按钮均禁用。日志页另提供“导出全部 CSV”与“导出全部 JSON”：服务端还有更多匹配记录时可用，按当前筛选通过 `next_before_sequence` 游标分页读取全部匹配记录（最多 2000 条），完成后下载脱敏 CSV 或脱敏诊断 JSON（与“导出 JSON”同一白名单，`filters` 记录当前筛选）并在页面提示导出条数（达到上限时注明服务端匹配总数）；导出进行中两个按钮均禁用并在当前按钮显示进度，当前已全部加载时按钮禁用。日志详情提供“筛同模型”，把有效响应模型（含未识别模型）写入精确筛选并同步到 `#logs?response_model=…`；“筛同凭据”按上游凭据标签精确筛选（未标注凭据可单独筛选）并同步到 `#logs?key_name=…`；“筛同结果”按该请求的结果分类精确筛选（未记录结果可单独筛选）并同步到 `#logs?outcome=…`；Claude 请求在详情“路由与模型”区显示检测到的 Claude 场景（默认对话 / 长上下文 / 后台任务 / 网页搜索 / 思考 / 图片输入），详情操作区提供“筛同场景”把场景写入 `#logs?scene=…`；日志筛选区的“Claude 场景”下拉按场景精确筛选（非 Claude 请求与旧记录 `claude_scene: null` 不匹配任一场景），写入地址栏 hash、保存视图、复制筛选链接与导出 JSON；“筛同端点”按该请求的显示端点精确筛选并同步到 `#logs?endpoint=…`；“筛同状态码”按该请求的 HTTP 状态码精确筛选并同步到 `#logs?status_code=…`；“筛同错误”仅在该请求有非空错误摘要时显示，按裁剪后的摘要精确筛选并同步到 `#logs?error_summary=…`；有搜索回退记录的请求在决策时间线下方显示“搜索回退”区块（触发原因、回退结果、原生状态、MCP 提供方、MCP 搜索次数、模型轮次与原生错误摘要），并提供“筛同回退原因”按钮把触发原因写入 `#logs?search_recovery=…`。配置保存栏的“放弃更改”经两步确认后恢复为已保存配置并重置草稿版本，同时解除标题中的“● 未保存”标记与离开确认。当 `logging.persist_body` 保留正文时，日志详情在“SQLite 正文”区按需加载四段正文（入站请求 / 上游请求 / 上游响应 / 客户端响应），可切换页签并复制当前正文；抓包正文面板同样提供“复制正文”。样本概览的每个分组显示调用、失败、成功率与平均耗时，并提供“在日志中查看”，把该分组的通道、上游 Host 与模型搜索写入日志筛选并跳转到日志页。日志详情展开后显示“决策时间线”：按时间顺序列出路由判定、档案/密钥选择原因（优先级与健康评分、会话粘性、固定档案、手动切换强制、全部冷却后最早恢复等）、协议转换、上游尝试与结果，失败步骤用警示色标出；旧记录或未采集时明确显示未记录。“复制诊断摘要”把请求 ID、路由、模型映射、Token 计量、决策时间线、压缩与恢复诊断按白名单序列化为 JSON，不包含正文、请求头、User Agent、凭据标签、抓包路径或上游自由文本错误。路由试算结果也会显示调度目标：档案名称与来源/选择原因（Codex 档案选择原因、Claude 显式/场景/当前档案）、Claude 场景与场景文本字节数，以及池内调度密钥标签与选择原因；结果区提供“复制试算结果”，复制包含请求方法/路径与路由、协议、模型、档案、场景、密钥选择等字段的白名单 JSON，不包含上游 URL 原文或内嵌凭据与查询参数。配置页顶部显示当前客户端、运行档案及全部草稿的待应用范围；切换页面不会应用草稿。存在未保存草稿时，关闭或刷新标签页会触发浏览器离开确认，标签页标题以“● 未保存”提示，保存后解除。未取得健康数据时显示未知状态，不把加载中计为缺密钥或异常。

日志诊断操作补充：请求异常区提供“复制错误”；SQLite 正文各阶段提供“下载正文”（`compactgate-body-<request_id>-<stage>.txt`）；样本概览工具栏提供“导出分组 CSV”（当前检索与排序下的分组明细，不含正文）；清理历史正文完成后显示回收的 SQLite 空间。样本概览的“分组方式”可在默认的上游/凭据/通道/模型/档案、模型、档案、凭据、端点、状态码、结果分类、错误摘要、Claude 场景与搜索回退之间切换；分组内“在日志中查看”按所选维度打开对应筛选（模型维度通过日志搜索过滤，未知模型不提供下钻；错误摘要维度按裁剪后的摘要精确筛选，无摘要归“无错误摘要”且不提供下钻；Claude 场景维度按 `claude_scene` 精确筛选，未记录场景不提供下钻；搜索回退维度按有效 `web_search_recovery` 记录的触发原因筛选，畸形/未知记录归“未记录搜索回退”且不提供下钻），导出 CSV 使用所选维度的列头（档案维度为 `profile_id,profile_name` 两列，错误摘要维度为 `error_summary`，Claude 场景与搜索回退维度为 `claude_scene` / `search_recovery` 原始键）。分组方式与排序偏好保存在浏览器本地，刷新或重新进入后保持；非默认分组导出的 CSV 文件名带维度后缀。每组“最近 N 次”结果条可逐个点击，直接跳转日志页并展开对应请求。样本页范围文案包含响应模型（未识别时为“未识别模型”），页头“复制筛选链接”复制当前 `#samples?…` 地址。

总览的健康详情使用应用内导航，保留未保存草稿；修饰键打开新标签仍使用原生链接。主题偏好无法写入浏览器存储时记录警告，但继续应用主题与系统偏好，不卸载 Studio；该次选择不保证跨刷新保存。

模型目录不会在页面加载时自动联网。手动凭据按已保存的 base URL 生成 `/v1/models` 或 `/models` 候选；仅当首个目录端点返回 404/405 时尝试下一条路径。请求头按上游协议选择，与从 Codex 还是 Claude 配置页发起无关。手动配置的 Anthropic 目录和 Kimi OAuth 目录都沿同一端点的游标读取；超过 100 页、游标无效或后续页失败时会报错，不把部分目录显示为成功。其他 OAuth 连接按各自厂商的目录协议读取。修改 URL 或凭据草稿后需先保存，再拉取对应上游目录。

管理端取消模型目录请求后，会关闭该次上游请求及尚未完成的代理握手，停止后续分页，避免继续占用服务排空时间。OAuth 只取消本次凭据等待，同账号其他请求共享的刷新继续完成。

日志通过 SSE 实时刷新；持续断线时，轮询不会收起已展开的历史页，可用“返回最新日志”回到首屏。真正重连后重新读取连续首屏。仪表盘每分钟刷新并推进相对时间窗，用量页选择的固定日期不会随刷新漂移。

Studio 的合法大快照按背压分片发送，不再因单帧超过 8 MiB 立即断开；后续积压超过 8 MiB 或持续 30 秒不能继续写入时仍关闭慢连接。日志轮询恢复只会触发必要的配置重读，配置仍失败时保留错误和重试入口。

重连会取消尚未完成的断线轮询并补刷，旧请求不能清除新刷新的加载状态。完整 SSE 健康快照会清除对应的健康刷新失败提示，保存、导入、导出等操作错误继续保留。

HTTP 日志页与 SSE 插入共享 SQLite 序号，避免分页期间新增漏行、筛选统计重复计数；自动存储清理或手工正文/抓包清理后，按当前筛选重新读取连续首屏，放弃旧分页窗口。刷新失败时保留上次结果并暂停分页，可重试恢复。日志页与样本概览头部提供“暂停实时”按钮：暂停期间已加载列表保持不变，新插入事件只累计在按钮上（`恢复实时 · N 条`），配置与健康快照仍更新；恢复时清空计数并按当前筛选重新读取首屏。暂停期间顶部显示状态提示条与“恢复并刷新”按钮；日志页与样本概览可按 `P` 暂停或恢复，命令面板也提供“暂停实时日志 / 恢复实时日志”。

日志文本搜索采用 250ms 防抖，切换筛选、清空搜索和重试立即请求；替换查询或离开页面会中止过期 HTTP 请求。已加载的桌面历史行和可检索文本全部保留，离屏单元格使用轻量摘要，接近视口、获得键盘焦点或展开时恢复完整指标与 tooltip；不截断已加载历史。

未变化的日志组先比较记录引用，引用变化时保留原结构比较；移动卡片共用父层的减少动态偏好，不为每条历史记录重复订阅系统媒体事件。抓包 HTTP 200 的正文读取或 JSON 解析失败会显示错误和重试，不伪装成已加载或已清理；非成功 HTTP 状态仍按原抓包生命周期展示。关闭详情或切换记录会取消旧抓包读取。抓包标签支持左右方向键和 Home、End，Diff 将 JSON 的 `null` 作为有效值比较。

仪表盘和用量可按所展示统计的实际时间范围下钻到日志；响应模型与 Host 使用精确匹配，不用模糊搜索替代。按通道筛选统计后下钻的日志会自动带上该通道筛选（`#logs?route=…`），未限定通道的下钻清除通道条件。按 Claude 场景筛选统计后下钻的日志会自动带上该场景筛选（`#logs?scene=…`），未限定场景的下钻清除场景条件。按档案筛选统计后下钻的日志会自动带上该档案筛选（`#logs?profile_id=…`，未记录档案为 `profile_id=`），未限定档案的下钻清除档案条件。按状态筛选统计后下钻的日志会自动带上该状态筛选（`#logs?status=…`），未限定状态的下钻清除状态条件。按响应模型筛选统计后下钻的日志会自动带上该响应模型（已知模型写入 `model=<名称>`，未识别模型写入 `model_none=1`），未限定模型的下钻清除模型条件。日志筛选区直接显示响应模型与开始时间范围，窄屏同样可见；模型可切换为“全部响应模型”而保留时间，时间菜单可移除时间与模型限定并保留其他条件，也可清除全部筛选。带 `tz` 的日历日下钻在下钻菜单与样本概览中按含首尾的本地日历日显示（如 `2026-12-20 → 2026-12-26`，标注“本地日历日 · 含首尾”），滚动窗口仍按本地时间含起点不含终点显示。总览与路由始终使用全局记录。“样本概览”移至独立页面（`/#samples`），从日志页或导航进入，与请求日志共用筛选条件、实时记录和已加载分页窗口；日志页不再内联展示分组。样本页完整展示分组、调用数、失败数、成功率和最近最多十次结果，可加载更早记录，不代表全库或上游健康探测。样本概览顶部提供与请求日志同款的快速筛选栏（搜索、通道、状态、响应模型下拉带分面计数、最近 15 分钟 / 1 小时 / 24 小时快捷时间、日期范围与“只看错误”），直接写入共享筛选与 `#samples?…` 地址；更多高级筛选可返回请求日志调整。

桌面日志默认沿用完整12列，保留独立的首响应与耗时；模型差异放在响应模型列，类型下方只展示一行生成速度，例如 `235.0 tok/s`，不加“生成/平均”前缀。完整列最小表宽 1100px，1440px 下响应模型、上游 Host、上游凭据与端点均完整显示；低于 1100px 时表体横向滚动而不是压缩单元格，过长档案名在凭据列省略并通过悬停提示显示完整名称（精简列仍为 840px）。可切换精简7列，合并模型链路、上游凭据、输入/输出 Token 与首响应/总耗时；精简列与移动卡片同样只展示生成速度，无可靠样本时显示 `-`，不回退为平均速度。“响应声明不同”只比较上游明确声明与目标模型，不把目标推断当证据，也不代表模型指纹鉴定。详情保留生成速度、平均输出吞吐与采样信息：平均输出吞吐仍为输出 Token / 总耗时，包含等待；生成速度采用同一次上游源流的输出 Token / 首个有效输出至成功终态的耗时。不改变原有用量和健康统计。

正文清理已提交但 SQLite 空间回收失败时，仍通知页面刷新，并明确报告“正文已清、空间回收失败”。非 SQLite 模式下抓包目录可清空后继续编辑；留空保存将关闭抓包。日志表在中等宽度下可局部横向滚动，720px 及以下保留卡片布局；Token 明细支持键盘操作，复制失败会显示原因。

仪表盘的时间范围、来源维度与度量、三张表的排序（`sort` / `dir`、`path_sort` / `path_dir` 与 `endpoint_sort` / `endpoint_dir`）与生成速度趋势统计（`speed_trend`），用量的日期/粒度、端点度量与模型用量表排序（`model_sort` / `model_dir`），仪表盘与用量的通道筛选（`route`，默认全部通道不写入）、Claude 场景筛选（`scene`，默认全部场景不写入）、档案筛选（`profile_id`，默认全部档案不写入，未记录档案写入空值）、状态筛选（`status`，默认全部状态不写入）与响应模型筛选（`model`，默认全部模型不写入，未识别模型写入空值），以及配置客户端展示范围，在跨页返回时保留；其中仪表盘与用量偏好同时写入 `#analytics?…` / `#usage?…` 深链，刷新或分享链接可恢复（默认值不写入，非法值忽略），配置展示范围在刷新后恢复默认。仪表盘与用量页头部的“复制视图链接”把当前地址（含已同步的深链偏好）复制到剪贴板并显示“已复制”，失败时以状态文本提示。仪表盘和用量各在内存保留一份最近成功统计：相同查询在 60 秒内返回直接展示，过期先显示旧数据并后台刷新；手动刷新始终重新查询，自动轮询会等待在途查询完成。离开页面会取消请求并停止轮询，浏览器标签页隐藏时也暂停，重新可见立即刷新。更改用量日期或切换通道后若仍显示上次统计，会标明实际日期范围并禁用 CSV 导出，直到所选范围加载成功。没有请求时保留关键指标，将空图表与表格合并为一处操作提示。开启系统“减少动态效果”时实时日志立即显示，不等待逐条动画。

仪表盘页头在“24 小时 / 7 天 / 30 天”预设旁提供“自定义日期”日历选择（复用用量页日期面板，本地日历日、最多 31 天）：应用后按该自然日范围读取统计，跨度不超过 2 天按小时、否则按天聚合，指标与面板标题显示为 `MM/DD–MM/DD`（跨年带年份），点击任一预设清空自定义范围；反转或超过 31 天的范围不改变当前统计并显示错误条。`#analytics?…` 深链在自定义范围生效时写入 `from` / `to` 并省略 `preset`，读取时合法自定义范围优先于 `preset`，非法、反转、超长或只给一端的范围忽略。仪表盘“响应耗时与生成速度”区所选范围的首响应、总耗时、首响应后与生成速度四张 P50 / P95 卡在上一周期有分位样本时追加“较上一周期 P50 ±x% · P95 ±y%”（`percentChangeLabel`，基准为 0 或任一侧缺失的项省略，无 `previous` 时不显示），历史指标卡的“较上一周期”复用同一计算。“响应耗时趋势”面板提供“平均 / P50 / P95”分段切换（`#analytics?trend=p50|p95`，默认平均不写入深链），按所选统计读取每个小时/自然日桶的总耗时、首响应与首响应后序列，图例、读数与 aria-label 同步切换，所选分位整段无样本时显示空态。“请求趋势”“Token 趋势”“响应耗时趋势”“生成速度趋势”在读数列下方提供“查看该时段日志”，按选中小时或本地日历日下钻日志并保留当前统计范围的通道、场景与档案筛选（小时下钻不携带日历日时区）。仪表盘页头提供“导出趋势 CSV”，导出当前统计范围的趋势桶（请求、Token、平均与 P50/P95 耗时 / 首响应 / 首响应后 / 生成速度），文件名 `compactgate-dashboard-trend-YYYY-MM-DD.csv`。

仪表盘页头下方与用量页筛选栏提供“通道”分段筛选（全部通道 / 普通 / 压缩 / Claude，`aria-label="通道筛选"`，默认全部通道）：选择后 `/api/logs/stats` 本次请求的全部统计（完整与用量视图的汇总、趋势、分桶、直方图、最慢列表、`previous` 与 `overview` 的 1 分钟 / 5 分钟 / 今日 / 保留累计）限定到该通道，`retained_range` 仍报告全局保留区间；仪表盘在“历史范围”与“近 5 分钟”标题后追加“· {通道} 通道”，并显示“仅统计 {通道} 通道 · 下钻日志自动带上通道筛选”提示；用量页切换通道后若仍显示上次统计会标明并禁用 CSV 导出，直到所选通道加载成功。通道偏好写入 `#analytics?route=` / `#usage?route=`（全部通道不写入，非法值忽略），跨页返回与“复制视图链接”保留，统计下钻与“查看该统计范围日志”自动带入 `#logs?route=…`。仪表盘与用量筛选栏另有“状态”下拉（全部状态 / 正常 / 错误，`aria-label="状态：…"`，默认全部状态）：偏好写入 `#analytics?status=` / `#usage?status=`，仪表盘提示“仅统计 … 状态：错误 · 下钻日志自动带上筛选”并在“历史范围”标题后追加“· 状态：错误”，统计下钻自动带入 `#logs?status=error`；用量页切换状态后若仍显示上次统计会标明并禁用 CSV 导出。仪表盘与用量筛选栏另有“响应模型”下拉（全部响应模型、当前范围各有效响应模型及请求数、未识别模型，`aria-label="响应模型：…"`，默认全部模型）：偏好写入 `#analytics?model=` / `#usage?model=`（未识别模型写入空值），仪表盘提示“仅统计 … 响应模型：alpha · 下钻日志自动带上筛选”并在“历史范围”标题后追加“· 响应模型：alpha”（未识别模型显示“未识别模型”），统计下钻自动带入对应模型；下拉选项来自统计响应新增的 `model_options`（忽略模型筛选本身、仍遵守其他作用域，含请求数），已选但当前范围未出现的模型保留并标注“当前范围未出现”；用量页切换模型后若仍显示上次统计会标明并禁用 CSV 导出。

配置与健康信息独立加载，单侧响应慢或失败不会阻止另一侧展示，恢复后旧请求的成功或失败不会重新显示旧错误；迟到响应也不会覆盖更新后的配置、revision、健康信息或新的操作错误。统计 SQL 在专用只读 worker 中串行执行，同次结果使用一个数据库快照，避免占用代理主线程。手动正文清理和自动回收等待正在运行的统计事务结束，避免内部读锁阻塞空间回收；单次磁盘回收仍有同步成本。用量页只计算所需字段；原有统计 API 默认仍返回完整结果。静态资源在首次读取成功后才设置资源缓存头，首次读取超过 5 秒返回不可缓存的 `503`，客户端离开会关闭文件流；取消后迟到的文件错误记录诊断，不导致进程退出。

遇到 `Static asset did not become readable within 5 seconds.` 时，查同一时间的服务端警告 `Static asset read timed out.`。其中 `asset` 是实际资源相对路径，`wait_ms` 是已等待的毫秒数；`phase: open` 表示还未收到文件打开事件，`phase: read` 表示已打开但首次读取未就绪。用同一资源的 GET 复测，HEAD 只检查元数据。阶段本身不能区分文件系统慢、异步 I/O 排队与事件循环延迟。

搜索/下钻 facets 和统计共用各自查询内的物化中间结果，避免重复搜索或计算同一范围，不新增持久缓存、Schema 或搜索拒绝上限。统计的“24 小时 / 7 天 / 30 天”身份随成功快照保存，不按毫秒长度猜测；夏令时边界或新范围尚未加载时不会把旧数据误标成新范围。

日志 Host、正常/错误状态筛选与搜索、下钻共同使用现有只读 worker；普通及仅通道筛选保留轻量同步路径。只读 worker 按 SQLite `PRAGMA data_version` 缓存最近 8 份统计与日志页快照，数据库提交后整批失效；带 `overview` 的完整统计只缓存行聚合，每次响应重算 1 分钟 / 5 分钟时间窗与 `generated_at`。启动迁移为档案与 Claude 场景筛选建立部分索引（`profile_id, id DESC` / `claude_scene, id DESC`，`WHERE ... IS NOT NULL`），按档案或场景分页不再全表扫描。此调整隔离代理主线程，查询总耗时仍受数据量、筛选分布及 worker 排队影响。

分布图百分比以所展示统计范围的总量为分母；Host/模型为按请求量选取的 Top 12，端点为 Top 8，状态码与凭据为 Top 12，未展示项不会被重新归一化。Claude 场景面板仅在所选范围存在已记录场景的请求时显示，占比以场景请求合计为分母，点击场景下钻到日志页的 `scene` 筛选；其右侧“Claude 场景趋势”堆叠柱状图按当前小时/天粒度展示各场景请求数（固定六色分类调色板，图例含各场景合计且可点击按场景下钻日志，悬停或方向键读数显示每时段场景分布与错误数并默认定位最近有数据的时段，点击柱段按场景与该时段下钻，读数下方“查看该时段日志”按钮按选中时段下钻，可展开数据表，面板提供“导出 CSV”），同样遵守时间范围、通道与场景筛选。桌面详情区为单列布局：趋势图与两个分布面板各占一行两列，模型路径表全宽展示（1440/1280/1024 均无横向裁切），随后是延迟指标与模型/端点耗时表。模型路径可查看对应 Host 与响应模型的日志（不额外限定请求模型），并附带平均耗时列，表头按钮可按请求 / 错误 / 缓存命中率 / 总 Token / 平均耗时排序（默认请求降序，空值排后，写入 `#analytics?path_sort=…`，升序追加 `path_dir=asc`）；模型耗时表列出请求、错误、平均总耗时 / 平均首响应 / 平均首响应后与总耗时 / 首响应 / 首响应后的 P50 / P95（共 12 列），表头按钮可按任一数值列排序（默认请求降序，再点切换升序，空值始终排后，`aria-sort` 同步，写入 `#analytics?sort=…`，升序追加 `dir=asc`），P50/P95 单元格悬停显示该列有效样本数。端点耗时表与模型耗时表同构（共 12 列，首列为端点，请求量 Top 8），表头按钮可按任一数值列排序（默认请求降序，再点切换升序，空值始终排后，`aria-sort` 同步，写入 `#analytics?endpoint_sort=…`，升序追加 `endpoint_dir=asc`），P50/P95 单元格同样悬停显示该列有效样本数。仪表盘详情区先展示趋势与分布图、模型路径，再展示响应耗时与生成速度卡片（≥1181px 四列、≤1180px 两列）与模型/端点耗时表；“查看该统计范围日志”位于筛选栏末尾，页头不再换行。响应耗时与生成速度八张卡片的 meta 显示“样本 n”（各延迟与生成速度列的有效样本数），生成速度卡片另附平均 tok/s 与“首个输出至终态”说明；模型耗时、模型路径、端点耗时与时段分布面板提供“导出 CSV”（导出当前排序后的行，含原始毫秒与样本数列，UTF-8 BOM 与 RFC 4180 转义；模型耗时 CSV 末尾追加 `average_generation_tps` / `generation_samples` / `generation_p50_tps` / `generation_p95_tps` 四列；端点耗时文件名 `compactgate-endpoint-latency-YYYY-MM-DD.csv`）。各分布面板（来源分布、响应模型、端点分布、状态码分布、凭据分布、档案分布、Claude 场景、结果分布、错误摘要、搜索回退）也提供“导出 CSV”：来源分布按当前维度导出 `platform` 或 `host` 列，其余分布按 `key,requests,error_requests,total_tokens,average_duration_ms` 导出当前桶（模型分布沿用 `未识别模型`，档案分布导出 `profile_id,profile_name` 两列键，凭据/结果空值导出为空字符串），搜索回退导出 `row_type,key,requests,success_requests,failed_requests,running_requests,searches`（`summary` / `reason` / `provider` 行），文件名均为 `compactgate-<name>-YYYY-MM-DD.csv`。用量趋势支持点击图例选择 Token 系列，左轴随可见系列调整；缓存率以虚线叠加在同一绘图区，右轴固定为 0–100%，精确读数保留。时段明细每页24行，CSV始终导出全部时段；宽屏下用量页按“Token 趋势 | 时段明细”“模型用量（整行）”“端点分布（整行）”纵向滚动排布，时段明细在面板内滚动。时段明细 8 列在桌面宽度下压缩进面板完整显示（不再横向裁切“缓存创建 / 总 Token”），窄屏仍在面板内横向滚动。“Token 趋势”在读数列下方提供“查看该时段日志”，时段明细的每个时段也可点击下钻该小时或本地日历日的日志，并保留当前通道、场景与档案筛选（小时下钻不带日历日时区）。筛选栏在 981px 以上保持单行，761–980px 折为两列，≤760px 单列。样本概览支持局部检索上游、模型、凭据标签，按调用、失败或平均耗时 / 平均首响应 / 平均首响应后（降序）与平均生成速度（升序，最慢在前）排序（无样本分组排后），每个分组展示调用、失败、成功率、平均耗时、平均首响应、平均首响应后与平均生成速度（后三者只统计带有效样本的调用，无样本显示 `-`），不改变请求日志的共享筛选；日志也可通过筛选标签逐项移除条件。

“导出完整备份”仅把草稿合入同版本的已保存配置；版本冲突时拒绝导出，可改用“仅导出已保存配置”。两种备份都可能包含直填密钥，应妥善保管。

配置档案页提供统一“查找档案”输入与当前展示范围计数（`匹配 X / Y 个档案`）：查询按空白分词、大小写不敏感并全部命中，覆盖名称、ID、Host、URL、模型覆盖、Claude 模型映射、协议、压缩模式、凭据数量与 OAuth 连接；仅渲染匹配档案，无匹配显示空态提示，查找期间暂时禁用拖拽与方向键排序并在清除查找后恢复。当前运行时与选中档案仍显示在状态条和编辑控件中；从厂商连接卡“定位档案”时会清空查找并切到目标范围。每张档案卡提供“对比”按钮，调用 `GET /api/config/profiles/diff` 只读显示应用该档案后与当前已保存运行时配置的公开字段差异（含当前档案切换，不显示密钥值），再次点击收起。存在多个档案时，档案列表上方提供“对比基准”选择（默认当前运行时配置，可选其他档案）；选择档案后对比两份档案应用后的有效配置差异，切换基准时已展开的对比自动刷新，两份档案一致时显示空差异提示。

保存与草稿备份只在本次修改了对应客户端的运行配置时同步其活动档案。仅改日志、另一客户端或表单补齐默认优先级/空池，不覆盖导入后与运行配置不同的存档。保存单个客户端档案只校验该客户端的提交字段，“保存全部配置”仍完整校验。覆盖活动档案会立即应用草稿，确认框和按钮明确标出这一后果。档案操作只更新自身反馈，不清除全部配置保存的错误或冲突；旧保存回执、旧提示定时器及较早发起的导入，也不能覆盖后续保存反馈。

档案 API 仅提交名称、未提供 `config` 时只改名，即使活动档案与导入后的运行配置不同，也不应用该档案的旧地址或凭据。显式提交配置和应用档案保持原有行为。

新建或更新非活动档案时，只改主路由模型不会把当前凭据写进已有的压缩路由预设。导入配置或应用档案时，若页面已经通过实时更新显示了提交结果，随后收到的 HTTP 回执不会撤销你在这个新版本上做的编辑。未解决的跨标签页冲突仍需处理。

配置冲突覆盖先合并独立修改；若其他写入已改变隐藏连接材料，而本地还在编辑旧连接，需显式“采用已保存连接，保留其他编辑”后再修改连接，避免把旧目标与新凭据组合。覆盖失败不会提前解除 revision 冲突，保存期间新增的编辑继续保留。

导入候选以最后选择的文件为准，清除选择会使旧读取失效。已确认的导入不会因重新选文件或切换页面而取消；提交结果标明原文件，且不会清除新候选，同一时间只允许一笔导入提交。候选、进行中状态及成功/失败结果在当前 Studio 跨页保留，仅存浏览器内存；刷新或关闭页面后不保留。

草稿备份按正式保存的规则应用 URL 预设凭据；新 URL 会记录为预设；改为手动输入另一个已有预设的 URL 时，不自动绑定它，也不把原连接的凭据写入该预设。当前连接的凭据编辑仍会同步。明确选中预设后编辑或清空凭据，即使结果恰好等于当前运行值，也会保存到该预设；只同步显式编辑且实际生效的字段。独立修改或清空预设后，无关保存和导出不会用未变化的运行凭据覆盖它。导出候选也会按保存规则更新预设计数、时间和容量，但只写入导出文件，不提交运行配置、revision 或磁盘。配置元数据写回不会清除健康加载错误；日志中的 Codex 状态更新也不会丢弃完整健康刷新。

旧版扁平 `claude` 配置补丁与嵌套路由补丁遵循相同的凭据记录规则，显式替换、清空或修改环境变量绑定会同步对应的主路由和压缩路由预设；只改地址时仍保留目标预设中未编辑的凭据。草稿预览与正式保存一致，重新选择预设不会恢复旧值。

URL 预设只忽略路径末尾斜杠，查询参数仍区分大小写和末尾斜杠。公开配置、健康状态、路由试算与新抓包遮蔽 URL 用户名、密码及已知敏感查询值；未编辑保存会按当前连接或所选预设恢复原值。相同可见地址的不同认证仍可分别选择，切换认证会清除旧密钥池；改地址时若仍留有隐藏凭据占位，需填写完整 URL 或重新选择连接。完整备份保留真实 URL 凭据，已有抓包不会自动改写。

历史自动生成的预设 ID 即使在 URL 编辑后仍含旧凭据，也只向 Studio 公开为不含原文的别名；保存与完整备份保留原始 ID。地址建议用预设身份关联列表项，脱敏后同名的地址在重排和键盘选择时仍对应各自凭据。

URL 地址建议通过上下键选择时会在菜单内部滚动，保持活动项可见、输入框持焦和页面位置不变；手动滚动菜单不会自动弹回。档案与预设的旧日期为空或无法解析时保留原文显示，不让配置页因日期格式化失败而中断。

URL 预设的 ID 不能是空串或纯空白；启动加载、导入、保存和备份恢复统一拒绝此类配置，失败时保留原文件和当前状态。省略 ID 时仍自动生成；已有空 ID 配置需删除该字段以重新生成，或填写非空且同类唯一的 ID。

已确认的 SQLite 正文清理跨 Studio 页面保留执行状态及成功/失败结果，运行期间不重复提交；未确认操作离页即取消。刷新或关闭浏览器后不保留界面状态。历史抓包清理脚本支持 `--limit N` 和 `--limit=N`，`--limit 0` 不处理文件；默认只预览，加 `--apply` 才改写。改写先创建固定短前缀的私密临时文件，兼容抓包生成器的最长文件名，保留原文件权限与时间戳后原子替换，失败时清除临时文件。

选择 URL 预设后，密钥输入提示和“清空已保存密钥”按所选预设展示，Codex 主路由、压缩路由与 Claude 主路由一致。清空只移除直填密钥，仍保留该预设的环境变量绑定；取消清空恢复预设密钥，草稿备份与实际保存遵循相同规则。

Studio 加载模型目录时，HTTP 200 的错误信封或缺少模型数组会明确报错，合法空数组仍显示空目录。Anthropic 压缩能力探测复用真实压缩转换，空摘要和纯空白摘要均判为不支持，不能仅凭出现 compaction 类型就通过。

模型目录的 JSON 解析错误使用固定提示，不回显解析器附带的上游正文片段；解码失败也不回显任意 `content-encoding` 响应头原文。模型下拉框按去除首尾空白后的 ID 匹配目录和自定义值，与路由保持一致；精确模型输入框仍保留未保存的原始草稿。

OAuth 目录在提取厂商模型数组前同样检查顶层 `error`；非 null 错误不能被非空目录掩盖，三个管理入口统一返回空模型列表与安全错误提示。正常厂商过滤、`error: null` 和 OAuth 空目录提示保持原样。

默认情况下，日志会记录这些信息：

- 路由类型
- 状态码
- 模型映射
- 实际发送给 Primary Responses 上游的 `reasoning.effort`
- 上游主机
- 耗时
- request id
- 请求决策时间线（有界、只含标识/标签/主机/状态码/原因码，不含请求头、正文或凭据）
- 可选的客户端请求体
- 可选的实际上游请求体
- 可选的上游响应体

元数据始终持久化到本地 SQLite。只有 `logging.persist_body = true` 时正文才进入 SQLite；推荐保持关闭并通过有界抓包目录按需诊断。Studio 日志搜索是大小写不敏感的包含匹配，覆盖请求 ID、模型、通道、方法、路径/端点、上游 Host、档案、凭据标签、错误摘要、状态码、结果分类、压缩模式与 Claude 场景等元数据，不读取请求/响应正文。Studio 日志列表不返回正文或本机抓包路径，展开详情后也只有点击“查看抓包”/“查看 SQLite 正文”才会加载原始内容。正文查看器默认把 JSON 格式化为缩进文本（保留原始数字字面量，不经过浮点往返，避免大整数 ID 失真），把 SSE 响应解析为事件卡片，并支持正文内查找高亮与匹配定位（Enter / Shift+Enter 或上下按钮在匹配间跳转，当前匹配高亮并自动滚动到可见位置）；可随时切换“原始”查看截断或非 JSON 内容。抓包查看器会对“客户端请求 → 上游请求”和“上游响应 → 客户端响应”做最多 200 项的结构化 JSON 对比；正文截断或不是 JSON 时明确标为不可比较。压缩日志还保存实现名、请求 compaction/trigger 数和响应 compaction 数，便于定位协议漂移。

Studio 配置页存在未保存草稿时，页头状态胶囊可展开“未保存改动”面板，按页签列出具体改动字段；支持 `⌘S` / `Ctrl+S` 保存当前草稿（对话框打开或正在保存时不触发），命令面板在配置页有草稿时也提供“保存配置草稿”。

### 密钥池与优先级

在“连接与路由”的 Codex 或 Claude 主路由中，通过“API Key 使用顺序”统一排列直填密钥与池内密钥。支持拖拽、上移、下移、置顶和撤销排序；例如排成 `2→1→3→4` 后保存即可。数字优先级在展开项中编辑，为 **0–100 的整数，数值越大越优先**；旧配置或留空按 0 保存。

- 配置字段为直填密钥的 `api_key_priority` 和池条目的 `api_keys[].priority`；编辑优先级、标签或顺序不会更换条目 ID，也不会清空已保存密钥。
- 自动调度先保留健康可用的会话绑定，再为新会话选择本档案中最高可用优先级。高优先级密钥处于冷却、隔离或仅服务旧会话的保留期时，会使用下一档；全部阻塞时仍按最快解封规则回填。
- 同级使用原来的 `fill_first`（按配置顺序使用，直填密钥在前）或 `spread`（分摊新会话）；优先级不跨档案比较，不改变档案路由顺序。
- Codex 关闭 `primary_failover.auto_schedule` 时，仍沿用固定选择行为，优先级只决定首把密钥，不开启自动故障切换。退出轮转的档案不参与自动候选选择，显式指定 Codex 档案也不启用自动调度。管理端健康检查和 `/api/openai/models`、`/api/claude/models` 使用排序后的首把已配置密钥；客户端直通模型目录沿用代理既有的健康选择，但不更新生成健康或活动标记。

排序复用现有优先级字段，不新增顺序字段；撤销只恢复排序，不抹掉标签或密钥草稿。`spread` 不允许直接拖动破坏同级分摊，须先显式切换到故障转移。最多 101 把可生成严格优先顺序，停用与未填写项保留在列表但不计入候选。

Claude 默认路由与档案路由的密钥池都会根据完整流结果更新健康：HTTP 200 的错误/不完整流不算成功，客户端取消不触发冷却；未请求上游的本地结果只释放占用，不解除隔离。迟到的成功不能解除较新失败建立的限制。同 ID 更换凭据、目标或停用后重新启用会失效旧实例，旧请求不能污染新实例；单纯调序不清空健康。Primary 和 Claude 在途请求只释放自己预留的占用，不影响同 ID 新凭据的请求。

完整 JSON 和观察预算内 SSE 错误中的明确鉴权或额度 `code/type` 也参与账号隔离，覆盖普通请求与搜索内部模型请求，影响 Primary 和 Claude 池后续请求的选择；HTTP 200/503 不会使这类证据丢失，当前失败请求不因此立即换 key 重发。分类只读取源协议错误信封，不扫描用户 metadata 或输出；取消、请求格式错误与429仍按原优先级处理。

Claude 生成请求的 3xx 纳入既有三次瞬态失败冷却窗口，影响后续请求的密钥选择；当前响应原样透传，不跟随重定向或立即换 key 重发。模型目录仍不结算生成健康。

Primary 的本地准备失败以及复用 Primary 的 compact 缓存命中也只释放占用，不计上游故障或成功，不解除健康限制。

模型不兼容的计数、禁用和解除按候选最终发送的模型归属，统一应用 Primary override 与 compact primary/linked/custom 规则；压缩模型失败不会禁用其他生成模型。选中候选后没有发生新失败时，成功可清除对应健康限制，其他模型的并发成功不阻止该重置；较新失败和亲和所有权保护保持。会话绑定仍沿用请求上下文，Remote V2 使用 Primary 模型规则。

上游返回 `Unsupported model gpt-missing` 或 `Unknown model opus` 时，未加引号的名称也按实际出站模型核对。明确的参数错误仍归为请求格式问题。

“首选”仅表示草稿优先级；“Active · 最近选用”来自真实代理请求发起前的脱敏 SSE `key_activity` 事件，只包含客户端作用域、档案/密钥 ID、时间与配置版本，不保存凭据或新增持久化数据。它不是实时健康、成功标记，也不代表所有会话只用这一把。刷新页面、断线或配置变更后等待新的观察；未保存的替换密钥不继承旧标记。预览、健康检查、模型目录和缓存命中不会伪造活动记录。

池内切换不是逐请求循环：已有健康会话继续绑定原 key，调序不会重置绑定或冷却。Codex 需要有效活动档案、自动调度开启且未退出轮转；显式指定 Codex 档案绕过自动调度。Claude 在请求解析到档案且有多把候选时默认启用池内选择；退出轮转后，新旧会话都固定使用排序后的首把启用密钥，即使它正在冷却，也不会自动切换。重新启用轮转后恢复健康与粘性选择规则。401/配额、429、瞬时错误按各自隔离/冷却阈值影响**后续请求**，不是失败请求立即跨 key 重发。

内部候选身份统一转义档案/密钥 ID 中的 `%`、`#`、`:` 和 UTF-16 surrogate，避免不同组合共享健康、会话亲和或默认状态域；公开 ID 不变。普通 ID 的内部格式保持不变，含这些字符的旧内部身份/默认域会改变，不复用有歧义的旧键。请求级显式档案依旧不参与自动调度，但状态域会使用实际发送的池内密钥。

### 模型访问策略

上游路由（`primary`、`compact`、`claude.primary`、`claude.compact`）和池内密钥（`api_keys[]`）均可选配置本地模型访问策略 `model_access: { mode: "all" | "allowlist" | "denylist", models: string[] }`。缺省或 `all` 表示全部模型，且 `models` 必须为空；`allowlist` / `denylist` 要求非空、去重、精确的模型名（自动去除首尾空白，不支持 `*`、`?`、`[]` 通配符或正则，最多 128 项）。这是本地筛选，不是上游授权。

- 策略按**实际映射后的上游模型名**判断（Primary `model_override`、compact linked/custom 模板、Claude `model_map` / 场景模型）；模型目录、无模型请求不做本地拒绝。路由级与密钥级策略取交集，任何一层拒绝即拒绝，不能互相放宽。
- Codex 主路由候选选择按每个候选的映射模型与「路由策略 + 该密钥策略」过滤；被策略排除的候选不参与评分，全部排除时返回 `model_not_available`。已绑定的会话粘性候选、手动切换强制档案、固定当前档案若被策略排除，会明确报告冲突而不是自动转向其他账号；失败的请求不发送上游、不预留占用、不更新密钥健康。Primary 请求在规划阶段抛错前不会产生上游尝试；compact 独立分流按 `compact.model_access` 与当前密钥策略判断，复用主路由的 compact 按主路由策略判断。
- Claude 路由按 `claude.primary.model_access` 与池内密钥策略过滤候选；会话粘性密钥或固定首个密钥被策略排除时报告冲突；直连凭据只有路由级策略。拒绝统一返回 HTTP 400，错误体为 `{ type: "invalid_request_error", code: "model_not_available", message }`，消息包含模型名、拒绝的策略字段（如 `primary.model_access`、`primary.api_keys[备用].model_access`、`claude.primary.model_access`）及允许/禁止列表。
- 路由试算复用同一判断：主路由/Claude 预览会给出 `profile_selection_reason` / `key_selection_reason` 为 `model_not_available`，并在 `model_access_error` 中返回具体原因；`/api/openai/models`、`/api/claude/models` 目录按路由与当前首把密钥策略过滤。客户端直通 `GET /v1/models` 仍透传上游响应，不做本地过滤。
- Studio 配置页在 Codex / Claude 主路由与 Codex 压缩路由的连接区域提供“模型访问”开关（模式：全部模型 / 仅允许列表 / 禁止列表，模型名每行一个或逗号分隔），并在每个池内密钥展开项中提供同一编辑器；保存草稿写入 `model_access`，取消勾选发送 `null` 清除已存策略。公开配置、配置备份差异（路由与密钥池、档案摘要）会显示策略摘要但不含密钥；配置导入/加载会拒绝畸形策略，旧配置无需迁移。
- 策略变更不影响密钥健康、会话绑定或状态域，只影响后续请求的候选过滤与模型目录；`model_source_revision` 纳入路由与首把密钥策略，策略修改后配置页模型目录会重新读取。

### 密钥模型覆盖

池内密钥（`api_keys[]`）可选配置 `model_override` 作为该密钥的最终上游模型名。选中这把密钥时，主路由、复用主路由的 compact、独立 compact 与 Claude 请求都会把上游请求体模型改写为该值：先按路由/档案自身的模型映射计算，再用密钥覆盖取代；未设置或留空时保持原映射。公开配置与配置备份差异会显示该字段，Studio 密钥展开项提供“模型覆盖”输入框（留空保存即清除）。

- 模型访问策略按密钥覆盖后的最终模型检查：例如密钥 `alpha` 覆盖为 `gpt-key-alpha` 且仅允许 `gpt-key-alpha`，请求原始模型名不影响该密钥是否可用。会话粘性密钥或固定首个密钥若因覆盖后的模型被策略排除，仍报告冲突而不是转向其他密钥。
- `model_source_revision` 纳入首把启用密钥的 `model_override`，修改后配置页模型目录重新读取。
- 路由试算的 `target_model` / `body_rewritten` 与 Claude 预览会反映所选密钥的覆盖模型；`/api/test-route` 的 OpenAI 预览按当前首把启用密钥覆盖计算，Claude 预览按实际选中密钥覆盖计算。
- 同一密钥池内不同密钥可覆盖到不同模型，故障转移按每个候选覆盖后的模型与策略独立判断。

### 并发准入与有界等待

池内密钥（`api_keys[]`）可选配置本地并发准入 `admission: { max_in_flight, max_pending, max_wait_ms }`。缺省不限制并发、不建立队列，保持原有轻负载行为；启用后 `max_in_flight` 限制该密钥实例同时发往上游的请求数（1–1024），超出的请求按到达顺序进入 FIFO 等待队列，`max_pending` 限制等待数（0–1024），`max_wait_ms` 限制单次等待时长（0–3600000）。这是进程内本地准入，不是上游限流，也不宣称多进程全局额度。

- 等待期间请求总预算继续计时：`max_wait_ms` 与当前请求剩余超时取较小值，排队时间计入 `startedAt + timeoutMs`，后续上游连接、读取和重试不会重新计时或延长总预算。
- 队列满立即本地返回 HTTP 429 `{ type: "rate_limit_error", code: "admission_queue_full", message }`；等待超时返回 429 `code: "admission_timeout"`；服务关闭停止准入并让等待者返回 503 `code: "admission_closed"`；被拒绝的请求不发送上游、不预留占用、不更新密钥健康。429 响应带 `Retry-After: 1`，503 带 `Retry-After: 5`。客户端在排队中取消会立即移出队列，不占用后续名额。
- 决策时间线记录准入事件：`admission_waiting`（开始等待，含密钥标签与策略上限）、`admission_admitted`（获得准入与等待毫秒数）、`admission_stale`（配置/健康变化后重新选择）、`admission_rejected`（队列满/超时/关闭，含 `code`、`status` 与等待毫秒数）；日志详情把 `admission_rejected` 按失败步骤标出。
- 配置变更（换钥、删 key、修改策略等）会使排队中的等待者重新检查最新配置：Codex 重新选择候选/档案，Claude 重新解析路由与密钥；不会把旧队列发往已删除或替换的凭据。已获准的请求只释放自己的占用。
- 适用范围：Codex 档案候选（含复用主路由的 compact）、无档案运行时主路由的首把启用密钥，以及 Claude 路由与档案密钥池。健康快照候选/密钥在配置准入时携带 `admission` 策略，并在有等待者时输出 `queued`；健康页显示 `排队 N` 与 `准入 并发 X / 等待 Y / Zms`。
- Studio 配置页在每个池内密钥展开项提供“并发准入”开关与三个数值输入（默认 1 / 4 / 30000ms）；保存草稿写入 `admission`，关闭发送 `null` 清除。折叠的密钥行以摘要标签显示模型覆盖、模型访问与准入策略（如 `覆盖 gpt-key`、`模型访问 允许 2`、`准入 1/4/30000ms`）。公开配置与备份差异显示准入摘要但不含密钥明文；旧配置无需迁移。

### 本地请求速率限制

池内密钥（`api_keys[]`）可选配置本地滑动窗口速率限制 `rate_limit: { max_requests, window_ms }`。缺省不限制请求频率，保持原有行为；启用后 `max_requests`（1–100000）限制任意连续 `window_ms`（1000–3600000 毫秒）窗口内该密钥实例放行的请求数，超限请求在预留阶段直接本地拒绝。这是进程内本地限流，不是上游配额，也不宣称多进程全局共享窗口。

- 超限返回 HTTP 429 `{ type: "rate_limit_error", code: "rate_limit_exceeded", message }`，`Retry-After` 为窗口内最早请求过期所需秒数（向上取整、至少 1 秒）。被拒绝的请求不发送上游、不占用并发准入名额、不消耗强制档案选择，也不更新密钥健康。
- 适用范围：Codex 档案候选（含复用主路由的 compact）、无档案运行时主路由的首把启用密钥，以及 Claude 路由与档案密钥池。与 `admission` 同时配置时，窗口已满会立即返回 429，不会进入准入等待队列；窗口未满才进入并发准入等待与预留，准入等待超时或队列满不会额外消耗窗口额度。
- 自动选钥会跳过窗口已满的密钥：Codex 自动调度（非固定/强制档案）与 Claude 非 `rotation_opt_out` 路径优先选择同池仍有余量的密钥；粘性/会话固定密钥限流时临时改选，窗口恢复后仍按粘性/固定规则选择。固定档案、强制档案与单密钥运行时保持固定目标，超限直接返回 429；所有候选都限流时选择最早恢复的候选返回 429。
- 决策时间线记录 `rate_limit_rejected`（`credential` 阶段，detail 含 `key_id`、`key_label`、`max_requests`、`window_ms`、`retry_after_ms`），日志详情按失败步骤标出；请求日志 `result_category` 为 `rate_limit`。
- 自动选钥的 `profile_selected` / `key_selected` 轨迹 detail 在存在硬跳过候选时记录 `skipped`（如 `alpha:local_rate_limited`、`beta:cooling`、`gamma:model_access`），覆盖本地限流、模型访问、轮转退出、冷却/隔离、上游限流、粘性保留与模型冷却；未跳过候选不写入。日志决策时间线把 `skipped` 直接显示为可读行（如 `跳过候选：alpha（本地限流已满）、beta（冷却中）`）；路由试算响应与可分享摘要包含 `skipped` 候选列表，配置页试算面板显示 `跳过候选` 标签。
- 健康快照候选/密钥在配置速率限制时携带 `rate_limit` 策略与 `rate_limit_usage: { used, remaining, reset_at }` 窗口占用，健康页显示 `速率 X 次 / Yms · 窗口 U/X`（窗口满时追加 `已满`）；摘要中的“可接新流量”不计入窗口已满候选，并显示 `速率窗口已满 N 个/把`。Studio 配置页在每个池内密钥展开项提供“速率限制”开关与两个数值输入（默认 60 / 60000ms）；保存草稿写入 `rate_limit`，关闭发送 `null` 清除。折叠的密钥行以摘要标签显示 `速率 x/yms`。公开配置与备份差异显示速率摘要但不含密钥明文；旧配置无需迁移。

## 档案 OAuth

在 `/config/profiles` 添加授权连接，按厂商选择浏览器或设备码授权。授权完成后，填写模型 ID 并创建 Codex 或 Claude 档案；创建不会应用，也不会清除现有草稿。已有连接还可在“连接与路由”中绑定到四个独立槽位。绑定会清除该槽位互斥的 API key、环境变量和密钥池，URL 与上游协议由厂商连接管理。

设备码轮询遇到暂时的连接故障或可重试的服务错误，会在原有效期内延长轮询间隔再试；拒绝授权、取消或过期仍会结束会话。这个重试不用于一次性授权码兑换。

HTTP 429 的 `slow_down.interval` 与 `Retry-After` 都参与等待时间计算，取满足退避和上游要求的较长间隔。`Retry-After` 支持秒数和 HTTP 日期。等待期间授权过期就结束会话。

| 厂商 | 授权方式 | 使用边界 |
| --- | --- | --- |
| OpenAI / ChatGPT Codex | 浏览器 PKCE、设备码 | ChatGPT Codex 权限，不等同 Platform API 额度；浏览器回调需要本机 1455 端口可用 |
| Google Gemini / Vertex AI | 浏览器 PKCE | 自有 Desktop OAuth Client ID/Secret、Cloud 项目与区域；使用项目权限和账单，不接入消费者订阅 |
| Qwen Code | 设备码 | 使用账号返回的受信模型端点和权限 |
| Kimi Code | 设备码 | Coding 端点、Anthropic Messages 格式，受套餐权限限制 |
| xAI | 设备码 | 受账号授予的 API 权限限制 |
| GitHub Copilot | 设备码、服务端令牌交换 | 仅 github.com；不自动开启组织策略禁用的模型 |
| OpenRouter | 浏览器 PKCE | 生成用户控制的 API key，无自动续期令牌 |

协议参考：[OpenAI](https://developers.openai.com/codex/auth)、[Vertex AI](https://cloud.google.com/vertex-ai/generative-ai/docs/start/openai)、[Qwen Code](https://github.com/QwenLM/qwen-code)、[OpenRouter](https://openrouter.ai/docs/guides/overview/auth/oauth)。公开协议或 CLI 的实现不代表厂商承诺第三方兼容性；模型目录可读也不等于模型调用已验证。Vertex 的兼容接口不提供账号模型目录，需填写项目启用的 `google/模型ID`。

Claude.ai 订阅登录不在此范围，Anthropic API 继续使用手动密钥，参见[厂商认证使用边界](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use)。OAuth 不改变已有协议转换限制：Chat 不支持的请求、私有 provider state 和厂商未支持的端点仍会明确失败。Codex OAuth 使用厂商 SSE 约定，非流式客户端收到聚合 JSON；Platform 专属参数不等同订阅接口参数。

凭据保存在配置同目录的 `compactgate-oauth.json`（自定义配置名对应 `<配置名>-oauth.json`），以 `0600` 权限原子写入，不进入公开配置、导出或版本备份。该文件包含敏感令牌，应按密钥文件保管；不是操作系统钥匙串。导入配置只带连接 ID，另一台机器缺少对应连接时明确报错，不回退其他密钥。过期连接按需刷新，同一连接并发刷新合并；被撤销时显示需重新授权。断开保留档案引用并删除本地凭据，不自动撤销厂商端授权；重新授权会创建新连接，需重新绑定原档案。

OAuth 上游返回的过期秒数须能形成有效的最终 `Date`；越界时明确失败，不写入坏凭据。未换得新令牌的刷新失败保留旧令牌与既有过期时间。已换得新令牌但提交失败时，仅沿原写入队列重试一次本地提交，仍返回原错误；不会重新交换已消耗的刷新令牌或写回旧值。两次提交均失败时，新令牌仅暂存于进程内，后续读取凭据或手动刷新先恢复提交；断开成功后清除待提交令牌，排空会报告未保存状态。永久磁盘故障与进程硬崩溃仍可能需要重新授权。

读取凭据补交轮换结果后，会重新检查已提交 access token 的有效期；已过期或进入 60 秒刷新窗口时，用最新 refresh token 再刷新，并合并同账号的并发刷新。刷新失败明确返回错误，不把过期令牌交给本次代理请求。

服务关停和显式断开会取消尚未完成的令牌交换；已收到并入队的新令牌先提交，断开随后按队列清除凭据。断开写盘失败时保留已接受的新令牌，避免再次交换已消费的旧令牌。真实落盘失败会报告关停错误，提交前的正常取消或授权过期不算持久化失败。

授权须从 loopback Studio 地址发起；离开授权面板会取消未完成会话。OAuth 主路由默认不参与自动轮转；应用后会持续固定在该档案（包括新会话和服务重启），直到手动应用其他档案。也可使用请求级 `--profile`，仅影响当前请求，不依赖故障转移主动选择该账号。

## 日志和本地数据库

日志颜色表示完整请求结果，不只是 HTTP 状态。`status >= 400`、非空 `error_summary`、失败/未完成终止事件或非成功 `stream_outcome` 均按错误显示；Token 用量只做计量，不能证明请求成功。HTTP 200 后收到 `response.failed`、`response.incomplete` 或断流仍显示红色，并保留原始 200；真实 502 不再因有 Token 显示绿色。`response.failed` 后即使出现 `[DONE]`，也不会覆盖失败。

同一判定用于前端列表、SQLite 筛选和统计；Primary 健康判定也不再以用量覆盖错误。新版启动会在事务中重建旧版正常/错误汇总，保留原始历史日志，不修改状态码或正文。

请求结算还会写入统一语义结果类别 `result_category`（`success` / `client_cancel` / `auth` / `quota` / `rate_limit` / `model_incompatible` / `request_shape` / `transient`），由共享分类器 `src/server/result-category.ts` 根据状态码、流结果、错误正文与账号失败证据计算；Primary、Compact 与 Claude 路由共用同一分类（Claude 对未分类 4xx 保留请求形状判定），两个密钥池继续执行各自的冷却策略。日志页“更多筛选”新增“结果类别”下拉、摘要与 chip，支持 `#logs?result_category=…`、保存视图、复制筛选链接与导出；日志详情在“流结果”旁显示“结果类别”并提供“筛同结果类别”，样本页范围摘要同步。诊断 JSON 与 CSV 导出新增 `result_category` 列；仪表盘新增“结果类别”面板（含未记录类别桶、错误色条、点击下钻日志与 CSV 导出），`/api/logs/stats` 完整视图返回 `by_result_category`，用量视图不包含。旧日志没有该列时显示“未记录类别”，不影响读取。

请求元数据会持久化到 SQLite，不按页面展示数量自动删除。数据库文件、WAL 和 SHM 侧写文件合计默认上限为 1 GiB。CompactGate 先完成 checkpoint，若仍超限且存在空页则先回收并重新测量；仍超限才清空四段历史正文并把 `body_status` 标为 `purged`，回收后仍超限才删除最早的元数据行。checkpoint 未完成会报告维护失败，不继续按旧占用量清理正文。

默认文件位置是：

```text
compactgate-logs.sqlite
```

日志库路径固定由配置文件路径派生。例如 `compactgate.json` 对应同目录的 `compactgate-logs.sqlite`。

## 调试抓包

如果你需要把单次请求写成独立 JSON 文件，包含脱敏后的请求头和正文，可以临时打开调试捕获：

```bash
COMPACTGATE_CAPTURE_DIR=/path/to/captures npm start
```

也可以在 Studio 的“配置 → 日志存储”中选择“分离存储”并设置目录。默认不开启抓包。

清理在每次发起文件删除前采用该目录的最新容量上限。提高上限会保留符合新上限且尚未删除的抓包；已经发出的删除无法撤回。切换抓包目录后，旧目录的在途清理仍使用旧目录最近一次配置的上限。

## 管理 API

如果你想自己对接页面或脚本，可以用这些接口：

管理接口同时校验实际 TCP peer 与 Host 均为 loopback；远程连接不能通过伪造 Host 访问。浏览器请求还必须来自 HTTP(S) loopback Origin，`Origin: null`、空值和跨站来源会被拒绝。没有 Origin 的本机命令行调用保持可用；代理入口不受这一管理接口限定。

### `GET /api/health`

查看服务和上下游状态。`compact.effective_base_url` 和 `compact.effective_host` 是压缩路由当前使用的地址，`compact.base_url` 和 `compact.host` 保留独立压缩配置的值。`logger` 报告日志库持久化状态与占用：`database_bytes`（SQLite 主文件、WAL 与 SHM 合计）、`database_max_bytes`（当前配置上限，未设置时为 `null`）、`persist_error_count` 与最近错误；`capture` 报告抓包存储：`directory`（未启用为 `null`）、`bytes`（最近一次扫描/估算的目录占用，尚未扫描为 `null`，目录尚不存在时为 `0`）与 `max_bytes`。Studio 健康页“存储与客户端”展示数据库与抓包占用/上限及进度条，原始健康响应支持复制与下载 JSON。Studio 显示当前使用的地址。`search_fallback` 报告搜索回退运行态：`configured`、`on_error`、`max_searches`、`endpoints`（`provider`、`url`、`tool_name`、`authorization_env`、`authorization_configured`；无环境变量名时为 `null`，否则表示进程环境变量是否非空，绝不返回变量值）与 `remembered_unsupported`（`count`、`latest_observed_at` 与最近 10 条 `entries`：`route`、`protocol`、`tool_type`、`model`、`host`、`observed_at`；不包含 scope 指纹）。

### `GET /api/config/env-presence`

查询进程环境变量是否已设置：`?names=NAME_A,NAME_B`（最多 16 个合法环境变量名），返回 `{ "presence": { "NAME_A": true, "NAME_B": false } }`；只返回布尔值，不返回变量内容。非法名称或超量返回 400。

### `POST /api/search-fallback/memory/clear`

请求体必须包含 `{ "confirm": true }`。清除已记住的“不支持原生搜索”连接（持久记忆与进程内已探测为支持的缓存），返回 `{ "cleared": <删除条数> }` 并广播运行时快照；不删除日志或配置。

### `GET /api/live`

返回当前仍在处理中的代理请求快照：`{ "requests": [{ request_id, method, path, started_at, route, profile_id, upstream_host, phase, attempt, elapsed_ms }] }`。只包含内存中的有界登记（最多 64 条，超出时淘汰最早的条目），不持久化、不包含正文、请求头或凭据；`route`、`profile_id`、`upstream_host` 在请求完成路由与计划后补齐，`phase` 为 `reading` / `preparing` / `upstream` / `settling`，`attempt` 为当前上游尝试序号（0 表示尚未发出）；请求结束（包括失败或客户端断开）后立即移除。同一快照也通过 `/api/events` 的 `live` 事件实时推送（订阅时先发送一次当前快照）；Studio 总览的“在途请求”面板优先使用该事件并显示阶段标签与重试次数，仅在 SSE 不可用或中断时回退轮询该接口。

### `GET /api/config`

查看当前运行配置。

注意：这个接口不会返回明文 API Key。

### `DELETE /api/config/profiles`

传入 `scope`、`profile_id` 和可选的 `revision`。Studio 使用打开删除确认框时的版本。期间配置若被更新，服务返回 `409` 并保留档案，查看最新版本后可重新确认。省略 `revision` 的调用按当前配置执行。

### `POST /api/config/profiles/reorder`

传入 `scope`、完整的 `profile_ids` 顺序和可选的 `revision`。Studio 拖动时使用开始拖动时的版本，键盘排序使用操作时的版本。过期返回 `409` 并保留已保存的顺序。省略版本则按当前配置排序。

Studio 的应用、复制和排序操作会保留等待期间新选中的档案及名称草稿，适用于 Codex 和 Claude。复制等待期间切换后又选回原档案，或改名后改回原名，也会保留最后一次操作。新建模式下复制已有档案时按来源命名，不把新建草稿名称用于副本。复制成功且期间未更改选择或名称时，自动选中新副本；跨客户端复制遵循目标面板的同一规则。若选中档案已被删除，则按当前配置回退到可用档案。

新建或更新档案期间重新选择档案（包括切走再选回），迟到的保存确认不会抢回选择。若只继续编辑名称，新建成功仍选中新档案并保留较新的名称草稿；配置快照先于保存响应到达时也遵循这一规则，不影响实际保存结果及运行时档案。

“新建档案”意图与草稿一起保留，切换配置标签或离开配置页再返回后仍创建新档案。显式取消或选中已有档案时退出新建，当前保存成功后才确认退出；导航本身不会使保存变成覆盖活动档案。新建期间从已有档案卡点击保存时，只把配置草稿写入目标档案，保留其名称；普通选中档案仍可改名，保存期间新输入的名称继续保留。

### `GET /api/config/export`

导出完整配置。

这是本地可移植备份，会保留配置中直填的 API Key；`GET /api/config` 才是用于页面展示的脱敏配置。

可传 `?revision=<配置版本>`，服务端在同一次同步快照中校验版本；过期版本返回 409，不返回完整配置。省略版本仍导出当前已保存配置。

草稿导出使用 `POST /api/config/export?revision=<配置版本>`，请求体与 `PATCH /api/config` 的配置补丁相同。该接口按正式保存的规则生成完整备份（含新地址预设和淘汰结果），不应用配置、不写磁盘或版本备份，也不广播更新。缺少版本返回 400，过期返回 409，不覆盖编辑中的草稿。

每次配置持久化前还会在同目录创建 `0600` 版本备份，主配置成功提交后才淘汰旧备份、保留最近 3 份。提交前失败只清理本次冗余备份，保留既有历史和恢复源；提交后清理失败会明确报告“配置已提交”，暂时保留超额备份，下次成功持久化再收敛：

- `GET /api/config/backups`：列出备份元数据
- `POST /api/config/backups`：立即把当前已保存配置复制为一份新备份（0600、同名规则、保留最近 3 份），返回 `{ backup }`；不修改配置或 revision，配置文件不存在时返回 404
- `GET /api/config/backups/diff?backup_id=...`：只读对比备份与当前已保存配置，返回脱敏后的公开字段差异（`changes: [{ path, label, current, backup }]`、`truncated`），不包含密钥明文，不修改配置或备份
- `POST /api/config/backups/restore`：传 `{"backup_id":"...","confirm":true}` 恢复
- `DELETE /api/config/backups`：传相同确认结构删除

长配置文件名保存时，超过文件系统常见 255 字节预算的临时名称会收短；版本备份在原名加后缀超过该预算时改用原文件名的 SHA-256 标识。旧备份仍可列出、恢复和删除，不同配置各自保留最近 3 份；配置正文和原子提交语义不变。

恢复前会先校验 JSON 和完整配置合同；校验或提交前失败不会改变内存或当前配置文件。全量导入还会拒绝已知对象/数组容器的错误类型，不将它们静默当作省略字段。

升级前已存在的版本备份按启动加载的兼容规则恢复：重复或超过每类 24 条的 URL 预设归一化为旧版有效配置，不改写备份原文；备份仍遵循最近 3 份的保留规则。新导入继续拒绝重复或超限预设，其他类型与凭据绑定校验不放宽。

选择导入文件后，Studio 会在浏览器解析摘要的同时调用 `POST /api/config/import/preview`，按与真实导入相同的校验、默认值补齐和 OAuth 绑定检查生成导入后的有效配置，并与当前已保存配置做脱敏字段级差异对比（最多 200 项，含截断提示）。预览只读，不写入配置、不递增 revision 或创建版本备份；文件中的直填密钥只显示是否配置与尾号，不返回密钥值。预览失败会显示错误与重试，但不改变确认导入流程。

导入确认页按生效模式显示 Codex 压缩目标：复用主路由时显示主地址，独立路由时显示压缩地址。Studio 也可预览仅含 `web_search_fallback` 对象的文件。确认后仍是全量导入，省略的配置使用默认值。

`POST /api/config/import` 要求 JSON 请求体。空请求体返回 `400` 并保留当前配置及版本。显式发送 `{}` 会按默认值进行全量导入。

配置与 OAuth 文件在 rename 前设置权限并同步正文；rename 后若无法确认目录同步，返回明确的“已提交但耐久性未确认”错误。此时已保存内容和运行状态保持一致，新令牌不会被旧令牌覆盖；先检查存储，不要将 HTTP 500 直接理解为“没有保存”。

### `PATCH /api/config`

热更新配置并写回磁盘，不需要重启。

### `POST /api/test-route`

传入 `method`、`path` 及可选的 `body`、`headers`，在本地计算上游地址和模型改写。默认方法为 `POST`。Studio 也能试算 `GET /models` 和 `GET /anthropic/models`，切换至 GET 时保留 POST 草稿，试算时忽略草稿。可选传入 `draft`（与 `PATCH /api/config` 同形状的草稿补丁）与 `revision`，服务端按已保存配置应用并校验草稿但不写入，响应带 `used_draft: true`；缺少 `revision`、草稿形状错误、校验失败或 revision 过期分别返回 400 / 400 / 400 / 409。试算结果同时给出调度目标：Primary 自动选择返回 `profile_id`、`profile_name`、`profile_selection_reason` 与池内密钥 `key_id` / `key_label`（显式档案返回 `profile_name` 与 `profile_source: "explicit"`）；Claude 返回生效档案 `profile_name`、`profile_source`（`explicit` / `scene` / `active`）、场景 `claude_scene` 与 `scene_text_bytes`，并通过只读密钥预览返回池内 `key_id` / `key_label` 与 `key_selection_reason`（`rotation_opt_out` / `session_pin` / `priority_fill` / `priority_spread` / `recovering`）；不返回密钥值，不递增在途、不清理粘性、不修改健康。

试算与实际代理共用协议兼容性检查。编辑方法、路径、请求头或正文，或已保存配置版本变化后，Studio 清除上一份结果并取消进行中的试算。配置页存在未保存草稿时，路由页试算面板会显示“使用未保存草稿试算”勾选项（默认关闭）；勾选后请求附带 `draft` 与 `revision`，结果标注“未保存草稿”，草稿不会保存也不影响运行中的请求；继续编辑草稿或切换勾选会清除旧的草稿试算结果。单纯编辑配置草稿不改变已保存规则。

### OAuth 管理接口

- `GET /api/oauth/providers`、`GET /api/oauth/accounts`：厂商与公开连接状态，不返回令牌。
- `POST /api/oauth/sessions`：传 `provider`、`method`、`label`；Google 另传 `settings` 中的 `client_id`、`client_secret`、`project_id`、`location`。
- `GET /api/oauth/sessions/:id`：查看状态；设备授权用 `POST /api/oauth/sessions/:id/poll`，遵守返回的 `poll_after_ms`。
- `POST /api/oauth/sessions/:id/complete`：传完整 `callback_url`，校验回调地址、state 和一次性授权状态。
- `DELETE /api/oauth/sessions/:id`：取消待定会话，不撤回已完成授权。
- `POST /api/oauth/accounts/:id/refresh`、`GET /api/oauth/accounts/:id/models`：刷新凭据、按需读取厂商模型目录。
- `DELETE /api/oauth/accounts/:id`：传 `{"confirm":true}` 断开本地连接。
- `POST /api/oauth/profiles`：传 `account_id`、`scope`、`name`、`model`、`revision`，新建但不应用；同名档案和版本冲突明确拒绝。

### `POST /api/compact/capability-probe`

传 `{"model":"MODEL"}` 对当前 compact 路径执行一次真实、30 秒上限、512 KiB
响应上限的原生压缩探测。探测不会写日志、bridge、去重、profile 健康或故障转移
状态；Chat 上游直接返回不支持，网络/上游错误通过 `supported=false` 返回。 支持必须有可用的非空压缩内容。原生 JSON 可省略 `status`；若明确处于取消、排队或生成中，或流式终态与完成矛盾，不报告支持。路由页“Codex 压缩协议详情”内的“压缩能力探测”面板调用该接口：可填写请求模型（留空使用已配置模型覆盖），点击后展示支持/不支持、失败原因、协议、上游状态、终止事件、压缩项数与 Token 用量；显式点击才会发送，面板说明提示可能消耗少量上游 Token 且不写入请求日志。

### `GET /api/logs/recent`

分页读取日志。默认返回 `logging.keep_recent` 条；历史记录可以用 `limit` 和 `offset` 继续读取。

列表与详情的 `total_tokens` 和汇总使用同一有效总量。若历史行存储的总量低于已知分项，或当时未记录总量，读取时会纠正并用 `stored_total_tokens` 保留原值（包括 `null`），不回写旧数据库。没有任何计量证据时仍显示未知。

日志持续写入时，下一页建议传上一页返回的 `next_before_sequence` 作为 `before_sequence`（正安全整数），其他筛选保持不变。它只读取序号严格更小的记录，不改变筛选总数和分面计数；不能与非零 `offset` 混用。`has_more=false` 即已到末尾。

页面的 `latest_sequence` 是所有筛选之外的最新 SQLite 插入 ID，日志条目的 `sequence` 与 SSE 中相同，用于判断事件是否已计入快照。更新事件不增加计数；旧客户端可以忽略这两个新增字段。

`search` 使用字面子串匹配，`%`、`_` 和反斜杠不作为通配符；ASCII 字母不区分大小写，非 ASCII 字符按原文匹配。HTTP 查询与 SSE 实时筛选遵循相同规则。

`response_model` 按有效响应模型（上游声明，或 `target_fallback` 时的目标模型）精确匹配，空值 `response_model=` 选择未识别模型。它独立于统计下钻的时间范围，可与通道、状态、上游、搜索和下钻同时使用，并同样约束分面计数；带该筛选的页复用统计只读 worker。日志页响应新增 `model_counts`（`{ model, total }[]`：当前查询忽略 `response_model` 与下钻模型过滤本身、仍遵守通道 / 状态 / 上游 / 搜索 / 阈值等其余条件，按 `total` 降序、同数按模型名升序，未识别模型 `model: null` 排在最后），供“更多筛选”的响应模型下拉使用；旧服务端可省略该字段。`key_name` 按上游凭据标签精确匹配，空值 `key_name=` 选择未标注凭据，同样约束分面计数并复用统计只读 worker，可与 `response_model` 及其他筛选同时使用。`min_duration_ms` 接受正整数毫秒，只返回 `duration_ms >= 阈值` 的记录（`NULL` 或非法耗时不计入），同样约束分面计数并复用统计只读 worker；0、负数、小数或非数字返回 400。`max_duration_ms` 接受正整数毫秒，只返回 `duration_ms < 阈值`（严格小于）的记录，同样约束分面计数并复用统计只读 worker，可与 `min_duration_ms` 组合为耗时区间；非法值返回 400。`min_first_token_ms` / `max_first_token_ms` 与耗时阈值对称，分别只返回 `first_token_ms >= 阈值` / `first_token_ms < 阈值` 的记录（无首响应样本的 `NULL` 行不计入任一阈值），同样约束分面计数并复用统计只读 worker；0、负数、小数或非数字返回 400。`min_post_first_token_ms` / `max_post_first_token_ms` 按 `总耗时 − 首响应` 过滤（只匹配总耗时与首响应都有有效非负样本且 `duration_ms >= first_token_ms` 的记录，`>= 阈值` / `< 阈值`），同样约束分面计数并复用统计只读 worker；0、负数、小数或非数字返回 400。`min_generation_tps` / `max_generation_tps` 按 `generation_sample` 折算的生成速度（`output_tokens * 1000 / duration_ms`，与单条日志同一有效性规则，不足 100ms 或字段非法不命中）过滤（`>= 阈值` / `< 阈值`，无有效样本的记录不命中任一阈值），同样约束分面计数并复用统计只读 worker；0、负数、小数或非数字返回 400。`outcome` 按 `stream_outcome` 精确匹配，空值 `outcome=` 选择未记录结果的记录，其它取值必须是已知结果分类，否则返回 400；同样约束分面计数并复用统计只读 worker。`endpoint` 按与统计“端点分布”相同的显示端点（请求 path 去掉查询串，path 为空时回退 `endpoint` 列）精确匹配，空值或超过 8192 字符返回 400；`status_code` 接受 100–599 的整数 HTTP 状态码，其它取值返回 400；两者同样约束分面计数并复用统计只读 worker，可与其他筛选同时使用。`error_summary` 按裁剪后的非空 `error_summary` 精确匹配（首尾空白忽略，空摘要不匹配），空值、纯空白或超过 8192 字符返回 400；同样约束分面计数并复用统计只读 worker，可与其他筛选同时使用。`search_recovery` 按 `web_search_recovery` 记录筛选：`any`（任意有效回退记录）、`success` / `failed`（回退结果）或触发原因 `unsupported` / `remembered` / `wire_format` / `native_error` / `always`；`json_valid` 守卫的 `json_extract` 只认原因与结果都在已知集合内的对象记录，畸形 JSON、非对象或未知值不命中任何取值，其它取值或空值返回 400；同样约束分面计数并复用统计只读 worker。

`result_category` 按统一语义结果类别精确匹配（`success` / `client_cancel` / `auth` / `quota` / `rate_limit` / `model_incompatible` / `request_shape` / `transient`），空值 `result_category=` 选择未记录类别的旧行，其它取值返回 400；同样约束分面计数并复用统计只读 worker。带文本搜索或统计下钻的日志页复用统计只读 worker，分页与分面计数来自同一 SQLite 快照；无搜索的快速页仍直接读取。取消会移除排队任务，已经执行的 SQLite 查询会完成后再释放维护锁，不新增搜索请求数量上限。

统计下钻使用成对的 RFC 3339 `from` / `to`，按请求开始时间左闭右开。`/api/logs/stats` 和下钻都支持 `calendar_tz`。Studio 选择日期时传入浏览器的 IANA 时区，最多覆盖 31 个当地自然日，包括夏令时回拨多出的一小时。省略时区按 744 小时校验。可同时指定 `model` 精确匹配统计中的有效响应模型（上游声明或已标记的目标推断），空值 `model=` 选择未识别模型。时间与模型条件同样约束通道、状态和 Host 分面计数。`all_total` 仍是全库保留总数。`/api/logs/stats` 另支持 `route=primary|compact|claude`：本次请求的全部统计查询（含 `view=usage`、`compare=previous` 与 `overview` 的 1 分钟 / 5 分钟 / 今日 / 保留累计）都限定到该通道，响应 `range` 回显 `route`；`retained_range` 仍报告全局保留区间；`all`、空值或其它取值返回 400。`/api/logs/stats` 另支持 `scene=default|long_context|background|web_search|thinking|image`：本次请求的全部统计查询（含 `view=usage`、`compare=previous` 与 `overview`）同样限定到该 Claude 场景，可与 `route` 独立叠加，响应 `range` 回显 `scene`；未知或空值返回 400（`logs stats scene must be default, long_context, background, web_search, thinking or image.`）。`/api/logs/stats` 另支持 `profile_id=<id>`（空值选择未记录档案）：全部统计查询同样限定到该路由档案，可与 `route` / `scene` 叠加，响应 `range` 回显 `profile_id`（未记录档案为 `null`），超长（>8192）返回 400（`logs stats profile filter is too long.`）。`/api/logs/stats` 另支持 `status=normal|error`：全部统计查询同样限定到该请求状态（使用与日志列表相同的错误判定 SQL），可与 `route` / `scene` / `profile_id` 叠加，响应 `range` 回显 `status`；其它取值或空值返回 400（`logs stats status must be normal or error when supplied.`）。`/api/logs/stats` 另支持 `model=<有效响应模型>`（空值 `model=` 选择未识别模型）：全部统计查询同样限定到该模型，可与 `route` / `scene` / `profile_id` / `status` 叠加，响应 `range` 回显 `model`（未识别模型为 `null`），超长（>8192）返回 400（`logs stats model filter is too long.`）。统计响应新增 `model_options`（`{ model, requests }[]`：忽略模型筛选本身、仍遵守其它作用域与时间范围，按请求数降序、同数按模型名升序，未识别模型为 `null`），供仪表盘与用量页的响应模型下拉使用。

完整统计与用量视图都支持 `compare=previous`：响应附带等长前移窗口 `previous: { from, to, summary }`（完整视图含耗时与首响应分位数，用量视图含 RPM/TPM）；其它取值返回 400，未带该参数时响应结构不变。完整统计另返回 `by_status`（按 HTTP 状态码聚合的请求数、错误数与总 Token，Top 12）与 `by_credential`（按上游凭据标签聚合的请求数、错误数与总 Token，未标注凭据的 `credential` 为 `null`，Top 12），用量视图不包含这两个字段；`by_status`/`by_credential` 与 `by_endpoint`/`by_model` 桶同时带 `average_duration_ms`（无有效耗时样本时为 `null`）。完整统计还返回 `duration_histogram`（按总耗时升序的 7 个分桶，各含 `min_ms`、`max_ms`（末桶为 `null`）、`requests` 与 `error_requests`，只统计带耗时样本的记录）、`slowest_requests`（带耗时样本的总耗时 Top 5，含 `request_id`、`time`、`status`、`route`、`endpoint`、`response_model`、`duration_ms`、`first_token_ms` 与 `is_error`）、`first_token_histogram`（与 `duration_histogram` 同一套 7 档边界按首响应耗时分桶，只统计带首响应样本的记录）与 `slowest_first_token_requests`（带首响应与耗时样本的首响应 Top 5，字段同 `slowest_requests`）、`post_first_token_histogram`（同一套 7 档边界按首响应后耗时分桶，只统计两者都有样本且总耗时 ≥ 首响应的记录）与 `slowest_post_first_token_requests`（首响应后耗时 Top 5，字段同 `slowest_requests`）、`slowest_generation_requests`（带有效生成样本的生成速度最低 Top 5，升序，行内另含 `generation_tps`）、`by_outcome`（按 `stream_outcome` 聚合的请求数、错误数、总 Token 与 `average_duration_ms`，`outcome` 为 `null` 表示未记录结果，未知历史值并入该桶）、`by_scene`（按已记录的 `claude_scene` 聚合的已知场景桶，含 `scene` / `requests` / `error_requests` / `total_tokens` / `average_duration_ms`，仅统计 `default` / `long_context` / `background` / `web_search` / `thinking` / `image` 行，按请求数降序 Top 12，遵守 `route` 与时间范围）、`scene_trend`（按 UTC 小时与场景聚合的 `bucket_start` / `scene` / `requests` / `error_requests`，同样仅统计六种已知场景行并遵守 `route`/`scene` 与时间范围，按小时与场景排序，用量视图不包含）与 `by_error`（按裁剪后的非空 `error_summary` 聚合的请求数、错误数、总 Token 与 `average_duration_ms`，Top 12），用量视图不包含这些字段。完整统计的 `by_model` 桶还附带 `duration_p50_ms` / `duration_p95_ms`（按有效响应模型分组、只统计带耗时样本记录的总耗时 P50 / P95）与 `first_token_p50_ms` / `first_token_p95_ms`（按有效响应模型分组、只统计带首响应样本记录的首响应 P50 / P95）以及 `post_first_token_p50_ms` / `post_first_token_p95_ms`（按有效响应模型分组、只统计总耗时与首响应都有有效样本且 `duration_ms >= first_token_ms` 的记录的首响应后 P50 / P95）与 `generation_p50_tps` / `generation_p95_tps`（按有效响应模型分组、只统计带有效生成样本的记录，与 summary 的生成速度分位同一闭集列与排名公式），均与范围分位数同一排名公式，无样本时为 `null`；用量视图的 `by_model` 不包含这些字段。`by_model` 行的 `average_duration_ms` / `average_first_token_ms` / `average_post_first_token_ms` 在完整与用量视图都返回（与通用平均指标一致，无有效样本时为 `null`）。完整统计的 `by_model` 行还带 `duration_samples` / `first_token_samples` / `post_first_token_samples`（各延迟分位与均值背后的有效样本数，用量视图不包含）；完整统计的 `summary` 同样附带 `duration_samples` / `first_token_samples` / `post_first_token_samples`（`previous.summary` 与 `overview.recent.five_minutes` 同步携带，用量视图的 `summary` 不包含）。完整统计的 `summary` 还附带 `post_first_token_p50_ms` / `post_first_token_p95_ms`（只统计总耗时与首响应都有有效样本且 `duration_ms >= first_token_ms` 的记录，与其它分位数同一排名公式；`previous.summary` 与 `overview.recent.five_minutes` 同步携带），用量视图的 `summary` 不包含这两个分位数字段；`average_post_first_token_ms` 属于通用平均指标（与 `average_duration_ms` / `average_first_token_ms` 一致），趋势、模型、端点等桶与用量视图摘要均携带。生成速度按 `generation_sample` 与单条日志同一有效性规则折算（`output_tokens * 1000 / duration_ms`，`json_valid` 守卫，畸形 JSON 不报错，不足 100ms 或字段非法不计入）：`average_generation_tps` 属于通用平均指标（`summary`、`trend`、`by_model`、`by_route`、`by_host`、`by_status`、`by_credential`、`by_outcome`、`by_error`、`model_mappings` 与 `overview` 指标以及用量视图摘要均携带，`by_endpoint` 不携带，无有效样本时为 `null`）；完整统计的 `summary` 另带 `generation_p50_tps` / `generation_p95_tps` 与 `generation_samples`（`previous.summary` 与 `overview.recent.five_minutes` 同步携带，用量视图的 `summary` 不包含）；`by_model` 行在完整与用量视图都带 `average_generation_tps`。完整统计另返回 `generation_tps_histogram`（6 档生成速度桶：`min_tps` / `max_tps`（末档 `max_tps` 为 `null`）/ `requests` / `error_requests`，用量视图不包含）。完整统计还返回 `search_recovery`（只统计 `web_search_recovery` 为有效对象记录的行，遵守 `route` 筛选，用量视图不包含）：`requests`、`success_requests`、`failed_requests`、`running_requests`、`searches`（MCP 搜索次数合计）、`reasons`（按触发原因聚合的 `reason` / `requests` / `failed_requests` / `searches`，请求数降序、同数按原因名排序）与 `providers`（按 `providers` 最后一项即最终提供方聚合的 `provider` / `requests`，降序）；畸形 JSON、非对象或未知原因/结果不计入。

仪表盘的“今日”按 `calendar_tz` 的当地零点开始；不指定时沿用服务端时区。24 小时窗口仍是滚动的 24 小时。统计请求带 `calendar_tz` 时，响应中的 `daily_trend` 按该时区的自然日汇总，补齐范围内的零请求日期。Studio 日表与 CSV 使用同一份汇总数据，`trend` 继续提供 UTC 小时桶。`trend` 与 `daily_trend` 的每个桶还附带 `duration_p50_ms` / `duration_p95_ms`、`first_token_p50_ms` / `first_token_p95_ms` 、`post_first_token_p50_ms` / `post_first_token_p95_ms` 与 `generation_p50_tps` / `generation_p95_tps`（与 summary 分位数同一闭集列与排名公式，分别按 UTC 小时桶和 `calendar_tz` 自然日桶计算；完整与用量视图一致携带，无样本桶为 `null`）。

可以加筛选：

```text
?route=primary
?route=compact
?host=api.example.com
?limit=200&offset=200
```

### `GET /api/logs/:request_id`

按响应头 `x-compactgate-request-id` 查询单条元数据日志、正文状态与抓包生命周期状态。本机抓包路径和正文内容不会返回。不存在返回 404；旧数据库中若有重复请求 ID，返回 409 且不会删除历史日志。

日志条目与列表项包含可选的 `decision_trace`（`version: 1`，`events[]` 与 `dropped_events`）。每个事件有 `seq`、`at_ms`（相对请求开始毫秒）、`stage`（`route` / `profile` / `credential` / `protocol` / `upstream` / `recovery` / `result`）、`outcome`、`summary` 与可选 `detail`（仅原始类型字段）。最多保留 64 个事件；超出时从中间省略并累计 `dropped_events`，保留起始选择与最终结果。轨迹只记录标识、标签、主机、状态码与原因码，写入前对疑似密钥文本做脱敏；旧数据库通过启动迁移新增可空列，旧行读取为 `null`。

### `GET /api/logs/:request_id/body`

按需读取该请求持久化在 SQLite 的四段正文（`incoming_request_body`、`upstream_request_body`、`upstream_response_body`、`client_response_body`）。仅 `body_status=present` 时返回 200 与 `cache-control: no-store`；从未保存正文返回 404，正文已清理返回 410，请求不存在返回 404，重复请求 ID 返回 409。列表、SSE 与 `GET /api/logs/:request_id` 仍不返回正文。每段正文最多保留 8×1024×1024 个 UTF-16 码元，截断时附明确标记。

### `GET /api/logs/:request_id/capture`

按需读取受管抓包。写入中返回 202，从未保存返回 404，已清理或确认文件丢失返回 410，重复请求 ID 返回 409。临时 I/O、无效 JSON 或不安全文件返回 500 并保留原抓包状态，可在故障修复后重试。gzip、br、deflate 和 zstd 的显示解压上限均为 8 MiB，超限时仍可下载原始字节。合法压缩空正文显示为空字符串；无法解出可读前缀的截断正文仍有诊断，zstd 空输出还检查帧完整性。Studio 最多展示 200 项差异，另有差异时标记截断，超过比较深度的部分显示为未完整比较。

### `GET /api/logs/:request_id/capture/download`

下载同一条受管抓包的原始 JSON 文件，不派生或解压显示正文，不暴露本机路径。

### `POST /api/logs/maintenance/purge-bodies`

请求体必须包含 `{ "confirm": true }`。清空 SQLite 中四段历史正文、保留元数据行，并返回清理条数和清理前后数据库大小。

### `GET /api/events`

SSE 实时事件流。

它会推送以下事件：

- `snapshot`：当前配置、健康状态、当前日志页；维护改变日志数据时带 `logs_invalidated: true`，客户端应按当前筛选重新查询，而非合并旧窗口
- `log`：一条新完成的代理日志
- `key_activity`：一次真实代理尝试使用的档案/密钥标识（脱敏）
- `live`：在途请求快照 `{ "requests": [...] }`（字段同 `GET /api/live`）；订阅时先发送一次当前快照，此后每次在途集合变化（进入、阶段/尝试次数变化、完成或淘汰）立即推送

## 开发

启动后端开发模式：

```bash
npm run dev
```

如果你还想单独跑前端开发服务器，再开一个终端：

```bash
npx vite --host 127.0.0.1 --port 5173
```

运行检查：

有运行中服务时，下面的构建与测试须在隔离副本执行，不覆盖服务使用的根 `dist/`。

```bash
npm test
npm run build
```

Studio 的 Vite 构建先发布哈希资源，再原子替换 `dist/public/index.html`。当前和上一不同成功版本的哈希资源（含懒加载页面与 CSS）均可访问；相同构建、只更新固定名称公共文件或原样升级旧清单不会提前淘汰上一版。`public/` 下原名复制的文件会重新验证，不能缓存为永久不变；已下线且属于发布器的文件会清理，不清空无关文件。缺少或不匹配现行发布清单时，不通过扫描目录认领旧文件，无法确认归属的文件保留。缺少构建清单时静态文件仍可访问，但会重新验证缓存。更早打开的标签页不保证能继续加载，刷新前请先保留草稿。`dist/public.releases.sqlite` 只记录构建资源，不含运行配置或日志。

固定名称资源可以在文件与目录间切换。发布器只回收能确认由它创建且仍为空的目录；预建目录和旧清单无法证明归属的目录保留。遇到无归属的阻挡项或上一版仍需要的哈希资源时，本次发布会在替换前拒绝；写入或切换出错时会撤销本次已完成的文件改动。若文件系统连回滚也拒绝，错误会给出保留的备份位置。

旧清单升级时，仅增删 `public/assets/` 固定资源也会保留上一代页面包。大小写不敏感的文件系统沿用磁盘实际路径拼写，支持文件及父目录只改大小写后的连续发布、清理与回滚。

`test/ui-lifecycle.test.tsx` 使用测试专用 jsdom 与真实 React StrictMode，覆盖配置保存/SSE、模型目录 A→B→A、日志筛选/分页/重连竞态，可用 `npx vitest run test/ui-lifecycle.test.tsx` 单独运行。

`npm run test:isolated` 自动复制工程源码与依赖到系统临时目录构建，在随机空闲端口用无凭据合成档案验证健康、配置、页面入口、日志、路由试算和 Studio SSE。它不读取现有服务或配置，不再使用 `COMPACTGATE_SOURCE_URL`、`COMPACTGATE_SOURCE_CONFIG`、`COMPACTGATE_E2E_PROFILE`；默认退出时关闭临时服务并清理生成目录。`npm run test:isolated -- --keep-alive` 保留预览服务和临时目录，终端输出预览 URL 与 `data_source: synthetic`，供后续浏览器验证；按 Ctrl-C 会关停该次预览并等待退出；子服务若提前退出，监控会结束并反映实际退出状态。

`npx tsx scripts/benchmark-storage-prune.ts 1024 bodies cooperative` 创建并清理合成临时 SQLite 库及随机端口，测量回收、事件循环暂停和独立线程代理首字节延迟；不接受现有数据库或配置路径。用 `single-turn` 对照同一 SQL 的单轮执行，用 `metadata` 替换 `bodies` 测元数据压力分布。2026-10-23 本机 1.04GiB 正文库三组对照中，最大首字节延迟中位数从 382ms 降至 299ms，回收总耗时中位数从 386ms 增至 393ms；结果依赖硬件与数据分布，不能外推到生产。

2026-10-24 提交前复核：包含最新通用 agent 协议兼容的完整版本，在隔离副本通过 `npm run check`（146 个测试文件、1605 项通过、1 项因缺少本地抓包 fixture 跳过）。构建产物的合成 Primary/Claude 请求、用量落盘和 HTML/JS 资源冒烟通过；8MiB 正文/元数据库回收自检均通过。未使用生产凭据、重启现有服务或覆盖根 `dist/`；本次未重测 1GiB 性能对照。

Studio 总览随入口加载，其余页面首次打开时按需下载；React 运行时单独分包缓存。页面加载失败时仍可切换导航，也可手动刷新重试；刷新会丢失未保存的修改。

服务启动健康等待中的单次 curl 使用剩余总秒数预算；预算耗尽（包括循环判断后的时钟推进）立即失败，不以 `--max-time 0` 关闭超时。

备用档案省略密钥池时只使用自己的直填密钥或环境变量，不继承当前活动档案的池。

转换后的 compact 响应重新访问上游；检查点仍默认关闭。配置写入发生竞态时才补读最新版本，同分密钥不再被前 7 条截断。

跨协议连续续聊、CR 换行 SSE 和压缩空正文显示的修复沿用既有检查点开关、容量和原文透传；未新增依赖或留存设置。

第四轮 8 项修复包括：保留所选预设的环境凭据归属、回放 refusal 历史、约束调度落盘等待、保留 Codex 迟到失败、合并部分缓存计量、隔离导出错误、使旧路由试算失效及修正信号退出码。导出成功不会清除尚未恢复的健康错误；SIGKILL 终止的 agent 返回 137。

第五轮 14 项修复包括：数据库空页优先回收、档案保存加载基线、失败信封与单一流终态、连续加密恢复定位、逐次错误排除与压缩解码、严格导入标量、预设 ID 唯一、改名凭据隔离、关停等待自动提交、Claude 档案亲和，以及身份和抓包状态同步。

第六轮 10 项修复包括：累计检查点恢复、配置提交后淘汰备份、排空 OAuth 轮换令牌、合成隔离验证入口、正文淘汰前回收空页、Responses→Messages 失败终态、实际候选模型健康归属、源响应模型结算、UA 写入与读取顺序，以及按响应头解码模型目录。UA 补读失败会明确提示设置已写入、需要刷新状态；模型目录支持 identity/gzip/zstd/br/deflate，沿用默认 1 MiB 传输预算和 32 MiB 解码预算，坏压缩明确失败。JSON 失败信封保留既有错误分类，正常 incomplete/max_tokens/refusal 行为不变。

第七轮 6 项修复包括：仅显示能绑定真实凭据的 URL 预设、OAuth 轮换提交失败保留新令牌、检查点兼容合法普通 item ID 清理、完整 JSON 的用量/模型/错误复用 32 MiB 解码预算、原生 Chat 顶层 SSE 错误不被 `[DONE]` 覆盖，以及首次配置加载保护。SSE 诊断解码仍使用 8 MiB，工具关联/正文/顺序匹配不放宽；HTTP 成功但压缩解码失败不记为语义成功。

第八轮 10 项修复覆盖凭据复制、工具恢复、OAuth 断开竞态、手动切换、Compact 候选模型、压缩流失败、两种用量边界及两项 Studio 预览问题：

- 跨 Codex/Claude 复制保留源 `api_key_env`，包括空引用；OAuth 仍保留原连接及协议，手动凭据路由的协议与模型使用目标默认值。
- 跨域恢复按类型仅删除已知元数据 ID；local-shell 输出按 `id` 关联调用的 `call_id`，MCP 审批引用保留。主动 host 清理、检查点规则、恢复预算和留存开关保持原边界。
- 复用 Primary 的 Compact 首次选中备用档案时使用该档案的压缩模型，试算和模型健康判断一致。本次请求保持已选的复用模式；自动同步后，后续请求按新档案的 split/primary 设置分流。
- 已读到完成事件也不能覆盖后续压缩校验失败。Chat 转换流复用累计用量规则，零尾帧和省略字段不清空有效计数；Chat/Responses 转 Messages 保留推理明细。Messages 转 Responses 的普通和 compact JSON/SSE 在 usage 缺失或空对象时保持未知，真实零仍计为已观测。
- URL 建议保留路径与查询大小写，分别绑定对应预设；旧格式导入预览和实际迁移共用作用域分类，空 scope 仍展示可迁移的旧档案。

第九轮 6 项修复覆盖 V2 检查点去 ID 兼容、SSE Content-Type 大小写、延迟提交 OAuth 轮换后过期、预设密钥清除、模型目录活动事件和 Claude 显式档案预览。Codex OAuth JSON/SSE 适配与原生 Responses 检查点均按大小写不敏感的媒体类型识别 SSE。模型目录的四个 GET 入口不广播生成用 `key_activity`；目录响应、凭据选择与日志保留既有语义。Claude 预览和真实代理都先用运行配置判定场景，再应用显式 profile；保留 loopback 校验，不切换运行档案。

第九轮隔离验收：`VITEST_MAX_WORKERS=4 npm run check` 完整通过，264 个文件、3754 项测试通过，1 项既有私有抓包 fixture 缺失跳过；新增 68 项回归。七项合成 HTTP 冒烟通过，临时服务已关闭；现有 7865 服务 PID 和根 `dist/` 指纹未变。未提交、推送或部署，未验证真实上游、浏览器视觉及长期负载。

第十轮 5 项修复覆盖压缩流取消、Responses 资源账号绑定、冲突检查点、同名档案编辑和删除密钥后的焦点：

- 成功终态后的取消保留成功结果及 CONNECT 有界收尾；已收到的坏压缩数据、异常 EOF 和失败终态仍失败。
- GET/DELETE `/v1/responses/:id`、GET `input_items` 和 POST `cancel` 从路径提取资源 ID，复用已有候选绑定，路由试算与真实代理一致。绑定仍受现有有效期、健康与手动切换规则约束；不新增持久存储。
- 同一 SSE 中完整完成输出或 response ID 冲突时不保存恢复检查点；合法重复、Codex 空 output 与完整 done-item 回退保留。只影响可选检查点的保存，不新增请求拦截，留存仍默认关闭。
- 已导入的同名不同 ID 档案可按 ID 保存，省略名称或复述原名均可；真正改名仍拒绝新增重名，按名覆盖语义不变。
- 删除聚焦的密钥后，焦点依次选择下一项、上一项或“添加密钥”；二次确认保留，用户已移走的焦点不被抢回。

第十轮隔离验收：`VITEST_MAX_WORKERS=4 npm run check` 完整通过，271 个文件、3816 项测试通过，1 项既有私有抓包 fixture 缺失跳过；新增 62 项回归。七项合成 HTTP 冒烟通过，临时服务已关闭；现有 7865 服务 PID 和根 `dist/` 指纹未变。首轮严格类型检查发现并修正了新增测试的字符串/Buffer 误用，随后完整重跑通过。未提交、推送或部署，未验证真实上游、浏览器视觉及长期负载。

第十一轮 5 项修复补齐跨层边界：

- 远端 `item_reference` 及无 type 的 `{id}` 引用属于 provider state，其成功不能作为无状态健康证据；明确加密错误恢复和原有重试预算不变。
- 备用账号的请求预留不覆盖已有 response ID 的所属账号，失败资源操作或续接后，原账号解封仍可恢复原绑定；新响应继续按成功结果建立绑定。
- 原生 Claude 压缩 SSE 在终态后取消时排空已收字节再关闭解码器，真实 EOF、截断及 CRC 校验错误仍按失败处理。
- Codex/Claude 档案主保存按钮允许已导入同名档案按 ID 原名更新；真正重命名冲突及新建覆盖确认保留。
- 协议转换不把未知用量记为已观测零值。Messages 可保留协议零占位，但日志和统计先检查源侧计量；Chat 转 Responses 在未知时沿用 JSON 省略字段、SSE `usage:null` 的格式。真实零、缓存加法语义和累计尾帧保持原口径，不回填历史日志。

第十一轮隔离验收：`VITEST_MAX_WORKERS=4 npm run check` 完整通过，277 个文件、3883 项通过，1 项既有私有抓包 fixture 缺失跳过；新增 67 项回归。七项合成 HTTP 冒烟通过，另以未结束压缩帧验证 gzip/deflate/br/zstd 适配器取消。临时服务已关闭，原 7865 服务 PID 和根 `dist/` 指纹未变。未提交、推送或部署；未验证真实供应商、浏览器视觉及长期负载。

配置首次加载及失败重试期间，连接、模型和存储标签显示等待状态，不开放草稿编辑；导航、OAuth 管理与导入恢复入口保留。已有配置基线后的刷新仍可编辑并保留草稿，模型目录尚未拉取不影响手工输入。

第八轮隔离验收：`VITEST_MAX_WORKERS=4 npm run check` 完整通过差异、样式、严格类型、257文件3686项测试及构建；1项因缺少既有私有抓包 fixture 跳过。七项合成 HTTP 冒烟通过，临时服务已关闭，现有7865服务PID与根 `dist/` 哈希不变。默认高并发的前次运行曾触发既有数据库回收测试的1秒等待超时，收窄并发后的通过不代表已修复该时序波动。未验证真实供应商、浏览器视觉及长期负载；未提交、推送或部署。

第七轮隔离验收：按 `npm run check` 的顺序完成差异、样式、严格类型、全量测试与构建；245 个测试文件、3607 项通过，1 项因缺少既有抓包 fixture 跳过。七项合成 HTTP 冒烟通过，临时服务已正常关闭。现有服务 PID 和根 `dist/` 两项产物哈希保持不变；本轮未提交、推送或部署，未验证真实供应商、浏览器视觉和长期负载。

第六轮隔离验收：`npm run check` 通过，240 个测试文件、3552 项通过，1 项因缺少真实抓包 fixture 跳过；`npm run test:isolated` 的七项合成冒烟通过，正常退出和强制关停失败的目录清理回归均通过。本轮没有提交、推送或切换现有服务，未验证真实供应商、浏览器视觉或长期负载。

2026-11-20 提交验收汇总：本次包含 11 月 18–20 日的累计修复、对应回归及文档。最终隔离 `npm run check` 通过：230 个测试文件、3460 项通过，1 项因缺少既有真实抓包 fixture 跳过；构建产物 HTTP 冒烟通过。提交与推送不包含服务部署；`docs/`、`llmdoc/` 和本地任务日志均由 Git 忽略，仅在本地保留，不随新克隆分发；版本化使用说明保留在本 README 中。

第十二轮 7 项修复：

- 新建档案意图跨标签和页面保留，Codex/Claude 共用现有草稿与选择版本保护。
- OAuth 断开实际提交后才取消在途刷新；提交前写盘失败保留已轮换 grant，提交后的持久化告警仍保留已断开状态。
- Primary 迟到成功保留新响应的所属账号，但不覆盖较新的 session/compaction 绑定或解除健康限制。
- 已支持的 Responses 资源操作返回普通 404 时不惩罚密钥健康；模型不兼容、鉴权、配额、限流及真实上游故障仍按原规则结算。
- Responses 转 Messages 先合并分帧用量，再转换缓存语义，省略字段或零值尾帧不清空已知计数。
- Anthropic JSON/SSE 共用缓存写入读取规则：优先总量，缺失才合计 TTL 分桶；同桶别名只计一次，普通与 compact 路径一致。
- zstd 的 JSON 解码、SSE 观察和原生 Claude 适配在真实 EOF 检查完整帧边界，缺失校验尾部不能算成功；主动取消仍排空已收字节，保留已收到的坏校验错误。

同时修正文档中的显式 Claude 档案健康行为，以及 `rotation_opt_out` 优先于旧会话绑定的说明。

第十二轮隔离验收：`VITEST_MAX_WORKERS=4 npm run check` 完整通过，285 个文件、3973 项测试通过，新增 90 项回归；1 项因缺少既有私有抓包 fixture 跳过。7 项合成 HTTP 冒烟通过，临时服务已关闭；7865 服务 PID 与根 `dist/` 指纹保持不变。未提交、推送或部署，未验证真实供应商、浏览器视觉及长期负载。

第十三轮 6 项修复：

- 并发成功可建立缺失的 session/compaction 绑定或刷新同账号 TTL；迟到成功仍不能覆盖另一账号的有效绑定或解除较新健康限制。
- V2 检查点区分客户端前缀与恢复后的上游历史，连续压缩恢复同时支持完整和裁剪窗口，内容与工具关联冲突仍拒绝匹配。
- 新建档案期间保存已有档案时保留目标名称；Codex/Claude、活动与非活动档案及保存期间继续编辑共用同一规则。
- 跨协议失败响应采用源侧已观察的用量，避免错误信封丢失最终计数或使用开头的旧计数；成功响应继续采用客户端协议计量，未知不记为零，不回填历史。
- OAuth 断开实际提交后取消当时所有在途刷新，包括已排队提交及断开期间新启动的刷新；正常失效不造成关停排空报错，真实持久化失败仍报告。
- Primary 健康上下文保留客户端模型原文，并共用出站模型派生规则；含空白或不兼容的模型不能污染另一个模型的健康记录，override 与 compact 规则不变。

第十三轮隔离验收：`VITEST_MAX_WORKERS=4 npm run check` 首次完整通过，285 个文件、4033 项测试通过，新增 60 项回归；1 项因缺少既有私有抓包 fixture 跳过。7 项合成 HTTP 冒烟通过，临时地址 `http://127.0.0.1:58574` 使用独立合成配置与数据库，验证后服务关闭且运行目录清理。7865 服务 PID 与根 `dist/` 指纹保持不变。未提交、推送或部署，未验证真实供应商、浏览器视觉及长期负载。

第十四轮 6 项修复：

- 远端 `conversation` 参与统一引用判断，不能生成伪完整检查点或无状态健康证据；旧检查点和旧健康证据通过内部键版本隔离。
- GET/DELETE 旧响应、取消及查询输入列表仍路由到响应所属账号，但不改写当前 session/compaction 绑定；普通 404 也不会改绑，真正续接仍可迁移会话。
- Anthropic V1/V2 流式压缩的纯空白摘要返回 `response.failed`，不生成不可重放的 `cg1_`；正常摘要的空格和换行原样保留。
- 省略 `input` 的合法成功响应可建立 continuation 检查点；null、非法结构和未解析远端引用不放行。
- OAuth 后续提交前取消或无操作保留此前真实持久化错误，直到新的实际写入成功；HTTP 失败和关停排空仍报告错误。
- Codex/Claude 新建模式下复制已有档案使用来源名称，成功后正确选中新副本，等待期间的新编辑保护保持。

第十四轮隔离验收：`VITEST_MAX_WORKERS=4 npm run check` 完整通过，291 个文件、4091 项测试通过，新增 58 项回归；1 项因缺少既有私有抓包 fixture 跳过。7 项合成 HTTP 冒烟通过，临时地址 `http://127.0.0.1:62743` 使用独立合成配置与数据库，验证后服务关闭且运行目录清理。7865 服务 PID 与根 `dist/` 指纹保持不变。未提交、推送或部署，未验证真实供应商、浏览器视觉及长期负载。

第十五轮 5 项修复：

- 混合 compaction 可组合较早完整检查点与尾部可读摘要恢复；窗口冲突、未知或畸形尾项仍拒绝，fidelity 按实际使用材料标记。
- 四阶段抓包统一使用配置头名脱敏，上游回显的自定义秘密头和转换后响应也覆盖；实际网络响应头不变，已有抓包不回溯改写。
- 成功只清除本次实际模型的不兼容失败计数，其他模型继续累计；普通请求与复用 Primary 的 compact 一致。
- Chat 转 Responses 的两个文本完成事件补齐 `item_id`，与已有 added/delta 事件保持同一项身份。
- 日志筛选失败期间滚动不再锁住自动分页；重试成功后可继续加载，并保留在途重复请求保护。

第十五轮隔离验收：`VITEST_MAX_WORKERS=4 npm run check` 完整通过，297 个文件、4141 项测试通过，新增 50 项回归；1 项因缺少既有私有抓包 fixture 跳过。7 项合成 HTTP 冒烟通过，临时地址 `http://127.0.0.1:59379` 使用独立合成配置与数据库，验证后服务关闭且运行目录清理。F1 独立复核发现的畸形尾项校验退化已修复并补充回归。7865 服务 PID 与根 `dist/` 指纹保持不变；未提交、推送或部署，未验证真实供应商、浏览器视觉及长期负载。

第十六轮 6 项修复：

- 新 cg1 摘要包含压缩实例标识，重复摘要不再复用另一轮历史；旧版无实例标识的摘要仍可续聊，但不据此恢复完整检查点。
- Codex/Claude 活动档案的纯改名不应用已保存路由；显式配置更新继续应用。
- 并发成功不阻止本模型健康计数恢复，较新失败及 session/compaction 亲和保护保留。
- 导入工作流归属持续挂载的配置 action 层，跨页保留候选、提交互斥及成功/失败结果。
- Responses 转 Messages 的空 custom 工具输入保留为 `{"input":""}`，JSON/SSE 一致。
- Codex OAuth 标准顶层错误保留原始 message/code/param，嵌套错误优先，失败语义不变。

第十六轮隔离验收：完整 `npm run check` 通过，303 个文件、4207 项测试通过，新增 66 项回归；1 项因缺少既有私有抓包 fixture 跳过。首次严格类型检查发现并修正新增测试的可选字段访问，随后从头完整通过。7 项合成 HTTP 冒烟通过，临时地址 `http://127.0.0.1:53988` 使用独立合成配置与数据库，验证后服务关闭且运行目录清理。7865 服务 PID 与根 `dist/` 指纹保持不变。未提交、推送或部署，未验证真实供应商、浏览器视觉及长期负载。

第十七轮 10 项修复：

- 无关配置或默认值补齐不再覆盖活动存档；后端保存与草稿备份使用同一客户端范围比较。
- URL 身份只归一化路径末尾斜杠，保留查询参数语义；公开配置、健康、试算及新抓包隐藏 URL 凭据，保存和导出保留原认证。
- 标准顶层 SSE `error` 在 `code: null` 时也识别既有加密失败报文，保持无输出重试守卫和排除条件。
- local/remote_v1 跨协议再压缩复用已有完整检查点，成功后续存新状态；默认留存仍关闭。
- Chat 流式拒绝可转换为 Responses/消息文本，保留增量、工具混合与 usage；跨协议服务等级按 `default`/`standard_only` 对应转换，无法表达时明确失败。
- Primary 与 Claude 按请求预留时的绑定所有者判断改绑，迟到成功不能抢回已迁移会话；新响应仍记录真实 owner。
- 已确认的正文清理跨页保留状态与结果，防止重复提交；脚本两种 `--limit` 写法均生效，非法参数不写文件。

第十七轮隔离验收：最终完整 `npm run check` 通过，315 个文件、4365 项测试通过，新增 158 项回归；1 项因缺少既有私有抓包 fixture 跳过。原审查的 101 项诊断原样复跑全部通过；复核发现的 URL 首尾空白恢复差异已修正并验证。7 项合成 HTTP 冒烟通过，临时地址 `http://127.0.0.1:58618` 使用独立合成配置与数据库，验证后服务关闭且运行目录清理。7865 服务 PID 与根 `dist/` 指纹保持不变。未提交、推送或部署，未验证真实供应商、浏览器视觉及长期负载；已有抓包未修改。

2026-11-29 提交前同步第十八至二十一轮累计修复：配置预设凭据及旧 ID、长文件名与备份兼容、恢复证据隔离、跨协议参数与用量、模型目录错误、异步版本探测和 Studio 交互；最新三项修复防止旧恢复请求覆盖新绑定、终态后的 TCP reset 误记失败，以及转 Chat 时拆散同一工具回合。对应行为已同步到上面的配置、协议和恢复说明。

最终隔离 `npm run check` 通过：339 个测试文件、4640 项通过，1 项既有私有抓包 fixture 缺失跳过，类型、样式及生产构建通过。7 项合成 HTTP 冒烟通过，临时地址 `http://127.0.0.1:59502` 已关闭并清理运行目录；提交前源码、脚本、测试及构建配置与验收副本逐文件一致，后续仅更新文档。此验收不包含真实供应商、完整浏览器视觉或长期负载测试；未切换 7865 服务或覆盖根 `dist/`。`docs/` 和 `llmdoc/` 继续本地维护且由 Git 忽略，版本化说明保留在本 README。

SSE 协议转换、Codex 聚合、流观察和完整正文解析支持单个 UTF-8 流首 BOM，包括跨网络分片的 BOM；正文中的字符及后续帧内容保留，原生透传字节不变。

## 常见问题

### 1. Codex 没有调用 `/v1/responses/compact`，压缩还能分流吗

可以。新版 Codex 还可能把压缩请求发到普通 `/v1/responses`：本地压缩由 `x-codex-turn-metadata` 中的 `request_kind: "compaction"` 标识，Remote V2 由 `input[].type: "compaction_trigger"` 标识。CompactGate 会把它们记录为 `compact` 逻辑流量，但 Remote V2 实际复用 primary 上游与协议，不走 `/responses/compact`，也不需要 compact 模型。

如果日志仍显示为 `primary`，再检查 Codex 配置里是不是：

```toml
name = "OpenAI"
wire_api = "responses"
```

### 2. compact 请求走错了上游

去 Studio 页面里看：

- `compact.upstream_mode` 是不是你想要的值
- `compact.base_url` 配得对不对

也可以用 `POST /api/test-route` 预览。

### 3. 主上游已经支持 compact 模型，还需要单独 compact 上游吗

不需要。

这只影响 local/Remote V1。直接把：

```json
"upstream_mode": "primary"
```

这样 compact 请求也走主上游。

### 4. 日志会保存哪些正文

默认 `logging.persist_body = false`，SQLite 只保存可检索元数据，不保存客户端请求体、实际上游请求体、上游响应体或客户端响应体。兼容模式可打开 `persist_body`，但数据库达到容量上限时会优先清理这些正文。

需要原始请求和响应时，推荐配置有大小上限的独立抓包目录：

```bash
COMPACTGATE_CAPTURE_DIR=/path/to/captures
```

### 5. split 模式下 compact 之后下一次普通请求报错怎么办

请确认你运行的是新版 CompactGate。

这类报错通常不是超时。常见现象是 Codex 提示：

```text
Stream disconnected before completion: stream closed before response.completed
```

如果 primary 上游收到原始 `type: "compaction"`，但不能验证其中的 `encrypted_content`，上游可能会返回 `invalid_encrypted_content`，并且响应流里没有 Codex 需要的 `response.completed` 事件，最终就会显示上面的断流错误。

如果日志同时显示 `status=502` 与 `Client disconnected before upstream response completed.`，需要继续查看 `upstream_status`、`stream_terminal_event`、`client_disconnect_phase` 和 `stream_outcome`。Remote V2 或 Remote V1 在已经收到 `response.completed`/`[DONE]` 后，Codex CLI 可能先关闭连接而上游 HTTP 流尚未发出 `end`;新版会保留真实上游状态和已缓冲响应，并记录 `stream_outcome=success`、`client_disconnect_phase=after_terminal`，不再把它当作压缩失败。终止事件之前关闭仍记录为客户端取消或未完成流；真实上游 5xx 仍保留为上游错误。

日志中的 `response_model` 只表示响应中明确返回的模型。流式观察与全文解析均优先采用首次有效 `response.completed` 模型声明，否则保留最后一次有效声明。Primary/compact 结算保留完整源流观察到的模型，不因诊断正文前缀截断而丢失，也不被转换后的客户端别名覆盖；正文回退支持多行 SSE data 及重复 event 字段的最后值。Remote V2 的 `response.compaction` 可能不携带 `model`，此时 `response_model` 保持为空，`effective_response_model` 则在成功时使用 `target_model`，并由 `response_model_source=target_fallback` 标记为“目标模型推断”。没有模型声明的失败、取消或未完成流标记为 `unavailable`。超出流观察器 payload 上限的完整 `response.completed` 仍会按事件名识别，但不能据此推测未读取的模型，并记录 `stream_oversized_event_count` 供诊断。

Studio 的“首响应”表示收到上游第一个响应数据块的耗时，可能是元信息或心跳，不等于首个生成 Token。历史 API/SQLite 字段仍名为 `first_token_ms`，统计中的同名前缀字段也沿用这一口径，不重新解释历史数据。

`generation_sample` 是日志 API/SSE 与 SQLite 中新增的可空采样对象：`first_output_ms` 是相对本次请求开始的首有效输出耗时，`duration_ms` 是该源流从首有效输出到成功终态的耗时，`output_tokens` 是同一次源流结尾报告的输出计数。它只用于生成速度，不额外计费，也不与转换后的日志用量混算。采样复用有界 SSE 解压/观察器，识别已支持协议的非空文本、思考与工具调用输出，忽略信封、心跳、空增量和签名；在源协议终态冻结，不等待 HTTP 收尾、连接池 drain 或日志落盘。重试只保留最终响应的样本。

Codex OAuth 的源 `response.done` 与 `response.completed` 均可结束采样，覆盖 Responses/Messages 入口及 SSE/JSON 客户端；仍从源 SSE 计时。普通 Responses 不因此接受 `response.done`，失败、不完整及迟到失败会清除成功样本。

旧日志、源 JSON、计数端点、缓存重放、失败、终态前取消、不完整流、缺失最终输出 usage 或观察受损时不推算生成速度；成功终态后正常提前断开沿用既有成功语义，可保留完整采样。正常完整采样不足 100ms 时保留原始值，但显示 `-`，不沿用上次速度。诊断正文前缀截断不等于观察器失效：只要完整源流仍被有效观察，样本可保留。生成速度是代理观察值，仍受上游缓冲、网络、解压调度和未展示思考的影响，不是纯 GPU 解码速度，也不保证与 dsh/ccline 的不同观察点读数完全一致。

当前版本在 `compact.upstream_mode = "split"` 时，会把成功 compact 响应里的可读 summary 状态记录下来。下一次包含同一段 `encrypted_content` 的普通 `/v1/responses` 请求会继续走 primary，但 CompactGate 会先把可读 compact 状态转换成 assistant summary message，再转发给 primary。

这个修复支持英文和中文等 Unicode 可读摘要，可以避免把可读摘要误当成不可解密的 compact 加密状态发给 primary。如果 compact 上游只返回不可读的加密状态，CompactGate 不能解密它，primary 仍可能无法恢复这段压缩上下文。

更新 Git 工作区不会改变运行中的服务。请先在独立目录和空闲端口验证新版；确认需要切换现有服务时，再按前面的 LaunchAgent 流程操作。

### 6. 前进或后退时页面加载失败，网络面板显示 JS/CSS 404

先看失败的请求：页面文档返回 200，只能说明收到了 HTML。若它引用的入口 JS、CSS 或按需加载的页面模块返回 404，浏览器仍无法显示页面。前进或后退可能让旧标签页第一次请求那个文件；404 本身不能证明是路由代码出错。

发布器保留当前和上一不同成功版本的哈希资源。若标签页更旧，请先保留未保存的草稿再刷新。若新标签页也失败，应核对正在提供的 HTML 引用的文件是否存在于同一发布目录，以及反向代理是否仍返回旧 HTML；不要先清空资源目录。
