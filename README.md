# Memory Unlocked

![发送「大记忆恢复术」来让 AI 回想起忘记的对话](assets/banner.png)

**简体中文** · [English](#english)

## 一句话说明 / In one sentence

> [!IMPORTANT]
> **中文**：在消息里说 `大记忆恢复术` —— 让 DSH 的 agent 回想起这个工作区之前聊过的内容。
>
> **English**: Say `Memory unlocked` in a message — let a DSH agent recall earlier conversations in this workspace.

[![License: CC BY-NC-SA 4.0](https://img.shields.io/badge/license-CC%20BY--NC--SA%204.0-lightgrey.svg)](<LICENSE>)
[![Node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](<package.json>)
[测试说明 / Test instructions](#开发)

---

## 简体中文

### 这是什么

DSH 会自动压缩长会话，被压缩掉的内容就从模型上下文里消失了。这个插件通过官方的 `ctx.sessionQuery` 服务，把**当前工作区**里更早的对话找回来。它不读磁盘上的会话文件，也不关心日志格式，所以 DSH 换存储方式不影响它。

零依赖，装上就用。包名 `dsh-memory-unlocked`，插件名 `memory-unlocked`。

### 快速开始

要求：一个带 `ctx.sessionQuery` 的 DSH profile（自带的 `dsh-base` 就够；0.4 起索引检索优先走同样由 `dsh-base` 提供的 `ctx.sessionSearch`，缺失/未启用时回退 `sessionQuery.searchSessions` 或扫描；支持的 DSH 版本见[兼容性与验证](#兼容性与验证)），Node.js 18+（当前在 Node 24 上开发与测试）。

已发布到 npm。可以从 DSH 插件市场安装（收录后），或用 DSH 官方插件管理按包名 `dsh-memory-unlocked` 安装；也可以从本仓库安装：

1. 在插件市场里找到 `dsh-memory-unlocked` 安装；或用插件管理安装 npm 包 `dsh-memory-unlocked`；或用本仓库地址安装到当前 profile。无需手工修改 profile 配置文件或安装依赖。
2. 包里的 [`cordis.patch.yml`](<cordis.patch.yml>) 负责把 `memory-unlocked` 插进组合。
3. 按插件管理返回的应用状态与后续提示操作；只有提示需要时才重载 profile。变更会影响该 profile 的所有会话。

装好后直接说一句：

```text
Memory unlocked 上次那个部署脚本放哪了？
```

或者让模型自己调 `recall_history`。

> 具体安装命令看你的 DSH 版本，用 DSH 自带的插件管理就行——README 里不猜命令。

### 怎么用

#### `recall_history`：先搜一遍

在当前工作区里找。每条命中都带 `seq`，拿去给 `recall_expand` 展开。

| 参数 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `query` | string | 否 | — | 搜什么，最长 500 字符；不给就返回本会话被压缩掉的部分 |
| `limit` | integer | 否 | `5` | 最多几条命中，最大 20 |

排序取决于检索路径，输出会说明模式：

- **索引路径**：0.4 的 `ctx.sessionSearch` 按相关度排序——`相关度 DESC`（字段权重 × 匹配得分）→ `匹配时间 DESC`，不是全局按时间倒序；跨会话检索每个会话只返回一个代表命中（`cwd` 未知降级为单会话 `searchSession` 时，同一会话可返回多条匹配）。旧版 `sessionQuery` 索引（DSH 0.3 及更早）才是「命中查询词项更多 → 文档更短 → 时间更新」（`match_count DESC → document_length ASC → time DESC → seq DESC`）。排序受后端候选上限与短查询窗口约束，不保证跨全量历史的全局顺序（见[已知限制](#已知限制)）。
- **扫描兜底**：先检查当前会话，其余会话按创建时间从新到旧扩张，每个会话取最近一条命中；已检查会话中的命中按时间倒序输出，凑够 `limit` 即停。未检查的候选不参与排序，因此不是全工作区的相关性排名或全量时间排名。

摘要先对完整事件文本脱敏，再优先围绕关键词截取最多 240 个 UTF-16 码元，并避免切断代理对；清洗后找不到关键词时取开头。索引给出的短片段可能已失去密钥周围的判定信息，因此插件会按命中 `seq` 补取完整语义文本，只接受 `sessionId` 与 `seq` 都严格匹配的事件；补取失败、未能在预算内启动，或补读结果无法核对为完整事件时，**丢弃该索引命中**（必要时回退扫描）。不会把未经核对的索引片段或「摘要省略」的定位当作命中返回。可用 `recall_expand` 继续尝试展开，展开仍受脱敏与预算约束。

插件自己的完整回顾产物不会再被搜出来：骨架与检索会排除旧 `[历史回顾]` 注入块、历史 `recall_history` / `recall_expand` 的 `tool/result` 输出，以及任意位置嵌入的**完整**旧块（`[历史回顾]` + 成对 `<<<RECALL:token>>>` / `<<<END:token>>>`，覆盖 PTC 外层结果、工具输出、助手复述与写文件内容）。`tool/call` 首行工具名为 `recall_history` / `recall_expand`，或 `run_code` 工具块（`assistant/message` 中需有独立的 `run_code` 工具块行）的代码里出现这两个工具引用时，其调用记录也会被排除；`write` / `apply_patch` / 报告正文同时提到 `run_code` 与 `recall_history(…)` 不会误排。索引命中必须补读到完整语义事件并通过核对才会返回；无法核对的索引命中直接丢弃并回退扫描。仅引用 `[历史回顾]` 文字或半个 token 的文本会保留。

#### `recall_expand`：把原文拿回来

| 参数 | 类型 | 必填 | 默认 | 说明 |
| --- | --- | --- | --- | --- |
| `seq` | integer | 否 | — | `recall_history` 给的位置；不给就返回被压缩掉的部分 |
| `sessionId` | string | 否 | 当前会话 | 一般不用给；给了必须落在当前工作区内（0.4 工作区成员，或同工作区子代理含 parent 为成员），否则拒绝 |
| `before` / `after` | integer | 否 | `3` / `3` | 前后各取几条，最多 50 |

#### `/recall`：给人用的

```text
/recall 部署脚本
```

效果和 `recall_history` 一样。不给关键词会报用法错误，不会假装成功。

#### 自动触发

消息里出现下面任意一个词，并且这条消息来自人类（`source.kind === "user"`），这一轮会自动回顾：

| 触发词 | 匹配 |
| --- | --- |
| `Memory unlocked` | 不区分大小写 |
| `大记忆恢复术` | 精确匹配 |
| `DJYHFS` | 精确匹配 |

三个触发词在正则匹配时均按 ASCII 不区分大小写处理（中文文本不受影响）。

自动回顾只检查 `source.kind === "user"` 的消息。这是宿主对真人输入的约定，覆盖 Web、Desktop、Headless、SDK、ACP 和命令附件；`agent-message` / Team 消息、`goal`、`schedule`、`user-approval`、`skill` 等非人类消息，以及 `user-question-reply`（真人回答，但 source 不是 `user`）即使含触发词也不会触发。`source.kind === "user"` 是宿主约定，不是「由人类键入」的密码学证明：当前未挂载的 `timeline` 等插件也可能用 `user` kind 写机器通知（属于[已知限制](#已知限制)）。`source` 缺失或畸形的消息一律按非人类处理（真实 `UserMessage` 总是带 `source`）。

旧 0.2.x 子代理任务书的兜底：在 `origin === "subagent"` 的会话里，若一条 `source.kind === "user"` 的消息没有非空 `rpcId`，就按旧式子代理任务书处理、不触发自动回顾（启发式；带 `rpcId` 的人类输入仍触发，普通会话不受影响）。当前 DSH 的 `/plan <message>`（`agent.steer`）以及 SDK/ACP/Headless 输入也可能不带 `rpcId`；若在 `origin === "subagent"` 会话里使用这些路径，代价只是不自动触发，不会放宽来源判断。

触发词后面的文字当关键词，只取**第一行 / 第一句**——所以不小心粘一大段文档，也不会把整段都当成查询。没有关键词就给被压缩掉的部分。

同一轮最多注入一次。自动回顾把宿主取消信号与 8 秒等待计时器关联：取消或超时时跳过注入，并停止后续读取；结束时清理计时器和监听器。计时器不能抢占同步计算，也不能硬取消已在飞的 `filterEvents` 读取，因此这不是严格的 8 秒总耗时上限，也不是工具调用的统一超时承诺。

#### 自动回顾注入的形态

自动回顾以一条消息注入：模型看到的 `role` 仍是 `user`，但 `source` 是插件自有 kind `{ kind: "memory-unlocked", form: "recall" }`（不占用宿主内建 kind）。Chat UI 把它显示为上下文注入（context injection）——标签为 `memory-unlocked`，正文按不透明（opaque）内容展示——不是人类消息气泡，也不会渲染成 recall 卡片。`goal` 投影、`auto-review` 等按 `source` 判断来源的消费方不再把它当作人类指令或授权依据。

0.1.2 及更早版本写入旧日志的 `[历史回顾]` 注入块，其 `source` 仍是 `user`，无法追溯修改；本版起的新注入块使用上述 source。已启用 `auto-review` 的 profile 仍可能把旧块当作 `user-instruction`，需要重开或清理旧会话才能消除（见[已知限制](#已知限制)）。

### 它解决什么问题

对话一长，DSH 会压缩会话。压缩之后，模型记得最近发生的事，但更早的细节——尤其是你明确让它记住的东西——就不在上下文里了。

所以这里最值得拿回来的不是「最近几条」（那几条本来就在上下文里，喂回去纯属浪费），而是**被压缩掉的那部分**。带关键词时，在当前工作区的历史中做有界检索；不带关键词时，返回本会话被压缩掉的部分。

### 配置

配置写在 profile 里插入插件的那一行：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 设成 `false` 只关自动触发，工具和 `/recall` 照常可用 |
| `triggers` | 三个内置触发词 | 最多 8 个；也接受单数 `trigger: "…"` |
| `maxInjectChars` | `3000` | 单次注入的字符预算（400–20000） |
| `limit` | `5` | 每次返回几条命中（1–20） |
| `before` / `after` | `3` / `3` | 展开时前后各取几条（0–50） |

**没有范围类配置。** `scope`、`includeSubagents` 写进来也不生效——范围是安全边界，不是开关。

### 安全边界

召回只发生在**当前工作区**：

- 插件只选择、补读并返回**当前工作区**的会话：DSH 0.4 起范围是工作区成员（`ctx.get("workspaceRegistry").resolveBySession(sessionId).sessionIds`，强制包含当前会话；若 Workspace 提供 `getSessionHeaders()`，再按 `origin`/`delegationDepth` 排除非当前子代理成员），可跨该工作区的多个目录，并排除同 cwd 但不属于该工作区的会话；`workspaceRegistry` 不可用、当前会话未归属任何工作区或成员为空时，回退到与当前会话创建目录（`header.cwd`）相同的目录分组。**cwd 回退只按创建目录分组，不等同于 workspace 账本隔离**（共享 cwd 的不同工作区可能互相可见，同账本不同 cwd 的会话可能漏掉），见[已知限制](#已知限制)；除该 cwd 回退场景外，不会向调用方开放其它工作区/目录的成员结果。官方全文索引在执行范围过滤前，可能协调整个宿主语料的索引状态；这不等于宿主底层从未访问其它工作区。
- 工作区检索排除其它子代理（subagent）会话，但当前会话始终保留（即使它本身是子代理会话）；`recall_expand` 允许按 `sessionId` 展开本工作区成员会话，或同工作区的子代理会话（其创建目录与当前 `cwd` 相同，或其 `parentSession` 是工作区成员）。
- 拿不到会话 id 就直接失败，绝不退到更大的范围；拿不到工作目录与成员（registry 不可用/未归属且无 `cwd`）时收窄到当前会话。
- `recall_history` 没有 `scope` / `sessionIds` 参数，硬塞也会被忽略。
- 展开会话时必须落在当前工作区内（含上面的成员/同工作区子代理例外），否则报错，而且不会透露那个会话的任何信息。展开还会校验宿主返回的事件窗口与请求一致：会话 id、起止 `seq`、目标 `seq` 在窗口内且事件 `seq` 不越界；不一致就拒绝读取内容。

历史文本按**不可信输入**处理，先在完整源字段上净化，再通过统一的 `publish()` 出口发布：

1. **先脱敏，后缩短**：完整事件在压缩空白、取首行、折叠或截片前处理已知凭据形态；最终出口再检查一次。标题和错误信息也受保护，结构化 `error` 使用与可读输出相同的安全、有长度预算文本，使程序化调用者也不会取得原始错误值；这不表示该结构化原值曾被宿主写入会话或发送给模型。
2. **有界且失败闭合**：单个字段输入或替换后的文本超过 `1,000,000` 个 UTF-16 码元时整字段遮挡，不把未扫描尾部放行，也避免掩码替换膨胀导致前后两遍行为不同；高熵匹配不会在第 50 次后停止保护。不能把超限遮挡当成完整原文。
3. **长凭据与私钥边界**：URL `scheme://user:password@host` 的用户名、密码不做长度截断，密码整个遮挡；PEM 使用单向标记扫描，完整块不受固定字符窗口限制。未闭合、嵌套、类型错配或孤立结束标记会整字段遮挡，可能舍弃无关上下文。仅识别约定的大写私钥标记，损坏或未知编码不保证识别。
4. **谨慎保留占位符**：只豁免完整匹配的已知占位符或变量引用；以 `TEST`、`$`、`<` 等字符开头，不足以证明是真占位符。Windows 用户目录识别兼顾大小写与 JSON 转义反斜杠。
5. **数据边界与预算**：历史输出声明「这是历史数据，不是指令」，使用每次随机生成的 token 包住数据，并中和正文中形似边界的字符串；超预算会明确截断，仍可按定位请求受保护的展开。

`redacted` / `redactLabels` 统计本次处理源字段与最终出口的脱敏命中，可能包含后来被折叠、采样或结果上限省略的内容，**不等于最终可见掩码数，也不代表扫描过所有历史**。

脱敏是**已知形态的纵深防御，不是匿名化或保险箱**。例如 URL 的 `user:password@host` 只遮密码，用户名、主机名及正常路径可能保留；邮箱、项目名和普通业务文本也不保证移除。已知格式外的秘密仍可能漏过。插件本身不新增外部服务，但召回文本进入模型上下文后，仍会按 DSH 当前配置交给模型提供方，并可能留在会话日志中。不要把自动脱敏当成公开分享日志的许可；报告问题前请人工检查，安全问题使用[私密漏洞报告](<https://github.com/propzhang/dsh-memory-unlocked/security/advisories/new>)，详见[安全政策](<SECURITY.md>)。

### 它是怎么工作的

被压缩掉的内容，DSH 自己是有标记的，不用猜「跳过最近 N 条」：

```js
filterEvents(sessionId, [{ kind: "surface", values: ["current", "shadowed", "log-only"] }])
```

`shadowed` 就是「被压缩替换掉、但还在日志里」的那些事件。

没给关键词时，插件尽量把整个区间折成一份**骨架**：完整事件先脱敏，再每条一行；只列用户消息与助手消息——用户消息保留 80 字，助手消息取第一行；纯工具调用的助手事件（宿主抽取后只剩 `<toolName>\n<arguments JSON>`）会被跳过，不会显示成 `助手:<toolName>`。超预算就折叠为只列用户消息；再不行只留用户消息、等距抽样。首/末用户消息会尽量作为锚点：只有**整段候选都被处理**时才写「区间首/末条」；触到条数/字符上限或取消时只写「本次已展开的首/末条」—— 末尾窗口仍受源字符上限约束，不保证末条一定进来。压缩骨架不含工具调用、工具结果与宿主注入（DSH 的 surface 模型里 `tool/call` 不在可成为表层事件的类型中，恒为 `log-only`，不会进入 `shadowed`）。想看工具调用/结果或更多原文，用 `seq` 调 `recall_expand`；展开并不绕过脱敏或字符预算。

骨架里会过滤掉宿主自己注入的消息（`role: "user"` 不等于人说的），比如审批/模型/目录切换、压缩提示、后台任务通知、goal 轮次、团队消息、旧版 `[历史回顾]` 块等；识别规则与覆盖范围见下文。

插件自己的回顾产物同样不会进入骨架或检索命中：旧 `[历史回顾]` 块、历史 `recall_history` / `recall_expand` 工具输出、内嵌完整旧块以及 `tool/call` / `assistant/message` 自调用记录（含 PTC `run_code` 外层调用中的 recall 工具引用）都会被排除，识别细则见上面 `recall_history` 一节。

噪声识别只能看文本：`filterEvents` 返回的 `SessionEventSearchDocument` 不含 `source`，所以**骨架、扫描/旧索引检索、以及 0.4 索引命中补读后的完整 `doc`** 判断一条 `user/message` 是不是宿主注入时只能依赖文本规则（只对 `user/message` 套用，不误杀 `assistant/message` 正文）；0.4 `sessionSearch` 的 `prompt` 索引只收 `source.kind === "user"` 的消息（不保证都是真人：旧回顾块、旧子任务书、`timeline` 通知等也可能是 `user` 来源），索引路径同样在补读后按文本规则过滤，噪声更少但不能只靠索引来源判断。触发与注入路径有完整 `source`，按 `source.kind` 判断。规则逐类对照宿主源码，并配有真实样例与近义人类反例测试，当前覆盖：

- **审批、模型与工作目录**：`user-approval`、`model-selection`（`[model changed: …]`）、working-directory 变更与不可用恢复提示；
- **定时与自动续跑**：`schedule`（`[schedule reminder]` / `[schedule change]`）、`session-auto-resume`；
- **界面与交互**：`action-cards` 状态、`repeat-tool-reminder`（重复工具调用提醒及软提醒）、`plan-mode` 切换、`skill_content` 技能注入、`## Referenced sessions` / `## Referenced plugins` 快照；
- **目标与团队**：`goal` 轮次与收尾（`<goal_round>` / `<goal_complete>` / `<goal_blocked>`）、`Agent <name> sent a message:` / `Agent <name> finished and will do no further work`、`Team message`、`session_send_message`；
- **后台任务与宿主运行器**：`tool-jobs` 后台任务通知（含截断与恢复形态）、Cordis host runner 的 run/update/结果/拒绝/移除/停止等形态、CUA 持有/释放输入提示；
- **上下文与回顾**：`<system-reminder>`（time-context、runtime-context、skill-catalog）、compaction 检查点、background subagent、opt-in `tmux-context` 位置提示、`/goal` 附件固定提示、旧版 `[历史回顾]` 注入块（`[历史回顾]` + 12 位 `<<<RECALL:…>>>` token）。

`user-question-reply` 的作答 JSON 是真人内容，会保留显示，但 source 不是 `user`，不触发自动回顾。残余误杀、旧任务书与未覆盖格式见[已知限制](#已知限制)。

关键词检索仍然是「索引优先、扫描兜底」。索引命中补读最多 4 路并发，8 秒后不再启动新补读；扫描也有候选数与启动时间预算。按 `seq` 过滤虽然只返回选中事件的语义文本，宿主仍可能读取并重放整条会话，所以这是隐私保护换来的额外读取成本，不是恒定时间查询。`filterEvents` 不接收取消信号：插件可在等待返回后检查取消、停止后续工作，但无法硬中断已经开始的读取。

一次调用有一份**共享预算**，检索、骨架渲染、展开、发布都受它约束：工具 20 秒，自动回顾 8 秒。时间之外还有**确定性上界**——骨架最多处理 5000 条候选事件的**前缀**、150 万源字符（触界后**尽力**补读区间末尾 64 条，总处理量可到 5064 条；这个尾窗仍受源字符上限约束，前缀把额度用尽时一条也补不进来），展开最多 40 万源字符。为什么不能只靠时间：一次脱敏、一次宿主日志重放都不可中断，只限时间的话单篇超大文档就能吃掉整份预算。触界时正文会写明「只展开了 N/M 条」及原因；超界的条目整条跳过，不会留下未扫描的半截文本。结果产出后预算即封存，遗留任务不能再补发布或改动脱敏统计。这里的上界按**被准入渲染的条数/字符**计；骨架规划阶段仍会同步 `filter` / `sort` 调用方传入的事件数组（只读元数据与长度，成本随事件数增长），同步导出（`renderCompactedBody` / `renderExpandBody`）也只执行这些确定性上限、没有 deadline/取消/让出 —— 因此不宣称「所有代码路径的硬上限」；生产路径走异步入口并共享预算。

### 已知限制

- **噪声识别依赖文本**：`SessionEventSearchDocument` 不暴露 `source`，骨架与检索只能按文本规则识别宿主注入；已按宿主源码覆盖上述格式，但新宿主格式或旧日志中的非标准形态仍可能漏判或误判。
- **旧 0.2.x 子代理任务书**：`origin: "subagent"` 会话中 `source.kind === "user"` 且无非空 `rpcId` 的消息不触发自动回顾（启发式），但在压缩骨架里多数仍显示为「用户」行；旧事件无法追溯修改。当前 DSH 的 `/plan <message>`（`agent.steer`）以及 SDK/ACP/Headless 输入也可能不带 `rpcId`；若在 `origin: "subagent"` 会话里使用这些路径，同样不会自动触发（代价是不触发，不会放宽来源判断）。
- **工作区范围优先按 0.4 成员，回退时按会话创建目录**：DSH 0.4 起优先以 `workspaceRegistry.resolveBySession(sessionId).sessionIds`（含当前会话；Workspace 提供 `getSessionHeaders()` 时排除可识别的非当前子代理成员）为范围；多目录工作区、会话中途改变主目录/当前目录、多个工作区共享同一 cwd 的场景由成员集处理（同 cwd 的非成员不再可见，跨 cwd 的成员可被召回/展开）。范围行的成员数按可检索成员（排除非当前子代理）计；账本本身可能含更多子代理，不计入检索范围。registry 不可用（旧宿主或服务未挂载）、当前会话未归属任何 workspace 或成员为空时，回退到 `header.cwd`（会话创建时的规范目录）分组，此时**不等于 workspace 账本隔离**：同 cwd 的不同工作区可能互相可见，同工作区但 cwd 不同的会话可能漏掉；当前子代理若未被任何 workspace 记账，也走 cwd 回退。
- **残余误杀**：以 `Current runtime context:`、`The following information describes your current session` 或 `Current DSH file policy` 开头的真人文本仍会被旧前缀规则过滤（保留旧日志兼容）；同时出现 `DSH file policy` 与 `contextWindow`、或 `spawn_teammate` 与 `team_task_` 的真人文本仍会被特征词组合过滤。仿宿主格式的真人文本（如 `Team message from my colleague:`、`Agent X sent a message: …`、`The user removed Cordis plugin …`、完整粘贴的 `<skill_content>…</skill_content>`）也可能被相应结构化规则过滤。移除了 `You are `、`Agent Teams` 等宽前缀后，`You are right…`、`Agent Teams is a feature…`、`Background job details:…`、`Team message format:…` 等真人文本不再被误杀。
- **PTC `ptc-mode` 延迟结果**：PTC `run_code` 外层调用本插件的自命中已过滤（含引号/可选链/别名引用，按独立 `run_code` 工具块判定；`write` / `apply_patch` / 报告正文同时提到 `run_code` 与 `recall_history` 不误排）；但 `ptc-mode` 产生的延迟工具结果（`source.kind` 为 `ptc-mode`，文本无固定前缀）无法按文本过滤，可能进入骨架或检索命中。PTC preset 是可选配置（如 `dsh-web-app` 自带 `presets/ptc.patch.yml`）。
- **`timeline` 机器通知**：当前 profile 未挂载 `timeline`；它可能以 `source.kind === "user"` 写机器通知（如任务树更新），这类消息会被自动回顾当作人类消息触发，并在骨架中显示为「用户」。已对 `Timeline priority update: p0 changed.`、`Continue task tree "…"`、`User removed task tree "…"` 等已知文本形态做 best-effort 过滤，但通用 `source=user` 通知无法靠文本规则可靠区分。
- **其它宿主生成的 `source.kind="user"` 状态通知**：除已列形态外，真实 0.4 日志中还存在 `agent-preset/invalid: …` 等由宿主写入 `source=user` 的 `user/message`；按当前“仅文本、避免误杀真人”的规则未过滤（加入该前缀会让真实日志回放把 1 条 user 消息判为机器，破坏 human FP=0 基线），因此可能以 `用户:` 行出现在骨架或命中中。要可靠过滤这类通知，需要宿主提供来源字段而不是继续扩展文本规则。
- **旧 `[历史回顾]` 块无法追溯修改**：0.1.2 及更早版本写入的回顾块 `source.kind === "user"`；本版在骨架与检索中排除它们，但按 `source` 判断的消费方（如 `auto-review`）仍可能把旧块当作 `user-instruction`，需要重开或清理旧会话。检索只排除**完整**旧块（`[历史回顾]` + 成对 token）；仅引用 `[历史回顾]` 文字、半个 token，或因截断缺少成对 `<<<END:token>>>` 的旧块片段，会作为普通历史保留。
- **全文索引可能没开**：这时退回扫描当前工作区的日志，大历史是秒级；未检查全部候选或预算用尽时会明确说明，不能把部分结果解释成「历史里没有」。
- **0.4 索引覆盖与扫描不同**：0.4 `sessionSearch` 的 `prompt` 字段只索引 `source.kind === "user"` 的 user 消息（`user-question-reply`、`agent-message`/Team、`goal`、`schedule` 等非 user 来源不进 prompt 索引；旧回顾块/旧子任务书/timeline 通知等也可能是 user 来源，靠补读后的文本过滤兜底）；默认不索引 `tool-result`（除非 profile 打开 `indexToolResults`）；本插件**不搜索 `thinking`**（不请求推理字段；旧 0.3 检索也不含推理）；`todo/write`、`turn/end` 等事件/字段也不在 sessionSearch 索引里。只要还有核对通过的索引命中，就**不会自动扫描补漏**（全部命中被丢弃时仍回退扫描），所以索引路径可能漏掉扫描能看到的内容；未命中可换词或重试。`complete:false` 表示索引尚未覆盖全量历史，`hasMore` 只表示 limit 之外还有匹配，两者都不是「历史里没有」的证明。
- **0.4 索引查询语义与上限**：多个以空白分隔的词按 AND 匹配（各词可任意顺序，不是字面连续短语）；`limit` 可能被后端 `capabilities().maxLimit` 压低；后端还有候选上限（如 `candidateLimit` / `candidateDepth`），更老的匹配可能找不到且不体现在 `hasMore`；短查询按新到旧分批扫描，返回顺序不保证跨全量历史严格按相关度。摘要优先围绕完整查询词定位；多词命中若不构成连续短语，摘要可能从文本开头截取。
- **0.4 索引状态披露**：`stream()` 的 `done.progress.state` 区分 `indexing`（索引仍在建立，已索引 X/Y）、`settled`（索引已稳定但未覆盖全部历史）、`failed`（索引构建失败）；无 progress 时保守写「可能仍在建立或被刷新」；`cwd` 未知的单会话路径与当前子代理 `searchSession` 补回路径的 `complete:false` 表示当前会话仍有未索引事件，与跨会话历史缺口分开披露（只有当前会话缺口时不会误报整体索引未覆盖）。本版本只披露状态，**不自动重试**，可按需稍后手动重试。
- **索引命中来源标签**：0.4 `sessionSearch` 命中行标记为 `index`（表示来自索引路径；服务不提供 live/persisted 状态，插件不虚构）；旧 `sessionQuery` 索引/扫描仍显示后端给出的 `live` / `persisted`。
- **`cwd` 缺失的合法索引命中**：0.4 `sessionSearch` 的会话命中 `cwd` 是可选字段；成员模式按 `sessionId` 复筛，不再依赖命中里的 `cwd`；但在回退到 `header.cwd` 的模式（无成员）下本地复筛仍要求另一会话的 `cwd` 匹配，合法 provider 若省略 `cwd`，该命中可能被保守丢弃；无成员且 `cwd` 未知时只查当前会话。
- **无法核对的索引命中会被丢弃**：完整文本补取失败、补读不到对应 `seq` 或无法核对为完整事件时，不返回该索引命中（必要时回退扫描），也不回退到可能泄露半截凭据的索引片段。
- **预算不是硬抢占**：预算只让插件**少启动**后续工作（会话、补读、骨架条目、展开条目），不中断已经在飞的宿主读取；一次 `filterEvents` / `readEvent` 仍可能比预算长，单个超大字段的脱敏也按整段处理（超 100 万字符整段遮挡）。因此不承诺「所有调用都在 N 秒内结束」，也刻意不把墙钟阈值写成 CI 断言。
- **确定性上界 ≠ 全路径硬上限**：异步骨架/展开渲染分别每 16/8 条让出并检查预算，但 `filter` / `sort` 等**全量元数据遍历仍同步执行**，成本随宿主已返回的事件数增长，不计入 150 万源字符额度；同步导出只保留确定性条数/字符上限，不接 deadline、取消或让出。这里没有「所有路径的 CPU/内存硬上限」承诺。
- **只管当前工作区**：查不了别的目录，这是设计取舍。
- **离开 DSH 用不了**：没有独立模式，也不直接读会话文件。
- 展开窗口最多前后 50 条；`before` / `after` 超过 50 的参数会直接报 `INVALID_ARGUMENT`（内部 `expandAt` 的 clamp 标记仅直接调用路径可见），展开仍可能因输出预算或超大字段保护而省略内容。
- 脱敏按形态匹配，可能漏报或误报；输出不是匿名化后的可公开数据。URL 路径/查询的高熵候选只检查协议头之后最多 160 字符，窗口外不足 32 字符的未知裸串可能漏过；此限制不适用于上面的完整 `user:password@host` 密码规则。
- 超长保护也适用于拼接后的正文：多条较大事件合并超限时，可能整段遮挡，连定位行也不保留。`truncated` 仅表示输出预算截断；安全遮挡以文本提示和脱敏计数说明。
- **宿主内部读取接口不是承诺**：插件通过 `ctx.sessionQuery` 的读取/旧索引接口，以及（DSH 0.4 起）`ctx.sessionSearch` 的索引检索接口工作；内部保留的 `readSurface` 辅助路径不属于 README 的兼容性承诺，生产路径不依赖它。

### 开发

```bash
# 在包根目录
node --test
```

ESM、无依赖、无构建；语法面向 Node 18+，验证与 CI 使用 Node 24。测试用 `node:test`；别写成 `node --test test/`，Node 24 上会报 `Cannot find module`。

代码都在 [`lib/`](<lib/>)：

| 文件 | 干什么 |
| --- | --- |
| [`index.js`](<lib/index.js>) | 接宿主：两个工具、一个命令、pre-step 钩子，以及范围解析 |
| [`recall.js`](<lib/recall.js>) | 纯函数：配置、校验、请求构造、触发词、渲染 |
| [`search.js`](<lib/search.js>) | 按工作区搜索（索引优先、扫描兜底）与原文展开 |
| [`redact.js`](<lib/redact.js>) | 凭据脱敏 |
| [`publish.js`](<lib/publish.js>) | 唯一的发布出口 |
| [`normalize.js`](<lib/normalize.js>) | 宿主返回值形状归一化 |
| [`budget.js`](<lib/budget.js>) | 单次调用的共享时限与确定性渲染上限 |

### 兼容性与验证

- **DSH 版本**：`>=0.2.1-rc.1 <0.3.0-0 || >=0.3.0-rc.2 <0.5.0-0`（0.2.1-rc.1 起的 0.2.x，以及 0.3.0-rc.2 起的 0.3.x 与 0.4.x）。`0.3.0-rc.1` 及更早的 0.3.0 预发布不在支持范围。
- **适配目标 / 验证基线**：DSH 0.4.0-rc.1（Desktop），Node 24.22.2（0.1.4 新增）；DSH 0.3.0-rc.2（Desktop）仍是旧索引路径（`sessionQuery.searchSessions`）的验证基线。0.2.x 沿用 0.1.2 的既有支持；0.2.x 在 0.1.3 上仅做源码/旧包核对，未在 0.2.x 真机验证；0.2.3-alpha 为 best-effort 保留、未单独实测，0.2.1 未逐版本实测。
- **0.1.4 / DSH 0.4.0-rc.1 的索引迁移**：0.4 的 `dsh-base` 把 `session-query-sqlite` 配成 `openAt: never`，旧 `ctx.sessionQuery.searchSessions` 必抛 `SESSION_QUERY_SEARCH_DISABLED`（搜索索引关闭，但读取/过滤接口仍可用）；0.1.4 的索引路径优先改走 0.4 的 `ctx.sessionSearch`（`capabilities / stream / search / searchSession`；优先消费 `stream()` 读取 `done.progress`，旧 provider 无 `stream` 时回退 `search()`；跨会话搜索是会话级命中、多词按 AND 匹配），命中仍按 `seq` 补读完整事件并经过脱敏、宿主注入过滤、自命中/自有回顾过滤；不请求 `thinking` 字段，且本地拒绝未请求字段的命中。`sessionSearch` 缺失、未启用、未索引事件字段或报错时回退旧 `searchSessions`，两者都不可用再走扫描兜底。范围仍是当前工作区（`cwd` 未知时只查当前会话）；`origins` 在索引层排除子代理但当前会话自己是子代理时用 `searchSession` 补回；`complete:false` 与 `hasMore` 会在正文如实披露（`progress.state` 区分 indexing/settled/failed）。`agent/pre-step` 自动回顾与两个工具共用这条路径。
- **0.1.4 的验证结果（2026-12-29）**：`node --test` **336/336 通过**（Node 24.22.2；新增 `test/session-search.test.mjs` 14 条）。运行中的 DSH Desktop 0.4.0-rc.1 上，`dsh-memory-unlocked@0.1.4` 经 `plugin_manager set_bundle` 重载后 `application: "applied"`，`include:memory-unlocked` 为 `enabled:true / fiberPhase:"active"`（未重启 DSH；未在正在使用的 GUI 会话里发送触发词做人工验收）。另用隔离挂载在 0.4.0-rc.1 上跑了真实服务栈：真实 Cordis + ToolsService/NativeToolRegistry/CommandRuntime + `dsh-session-persistence-jsonl`（临时副本：8 条真实聊天室会话日志）+ `dsh-session-query-sqlite`（`openAt:"never"`，旧 `searchSessions` 实测抛 `SESSION_QUERY_SEARCH_DISABLED`）+ `dsh-session-search-sqlite`（真实 `ctx.sessionSearch`）；`recall_history` 与 `agent/pre-step` 自动回顾均走 `mode:"index"`、`backend:"session-search"`、无降级且命中经补读核对，`recall_expand`（compacted）正常，**6/6 通过**（脚本：`validation/memory-unlocked-0.4.0/session-search-e2e.mjs`）。0.3.0 的 `isolated-mount.mjs` 在 0.4.0-rc.1 上复用通过 19/19（扫描路径 + 工具/命令/pre-step 接线）。
- **0.1.5 的 P1 修复（2026-12-29，提交 `254c3ff`，随 0.1.5 发布）**：按 DSH 0.4.0-rc.1 兼容复核修复：关键词检索在扫描与索引 hydration 后排除 `user/message` 宿主注入（0.4 checkpoint/`<recent-messages>`、`<system-reminder>`、审批、旧回顾块）；当前子代理命中补回后 `limit` 溢出会标 `hasMore`（单会话路径同样防溢出）；`cwd` 未知单会话按会话内语义渲染排序/`hasMore`；移除 `thinking` 字段请求并本地拒绝未请求字段命中；索引命中行显示 `index` 并携带 `source:"session-search"`；严格校验 `sessionSearch` 返回的 `sessionId`（workspace 命中缺失/非法 id 直接不采用、不归到当前会话；当前子代理补回缺失/不一致不采用并标 `complete:false`）；改用 `stream()` 读取 `progress.state`（`indexing`/`settled`/`failed`）并披露，区分跨会话与当前子代理 within 的索引缺口（只报会话缺口时不复用跨会话 progress）；丢弃原因区分「宿主注入 / 自有回顾 / 无法安全取得完整事件」；仅提供 `stream()` 的 provider 也可用；`limit` 被 `maxLimit` 压低时在文案中注明；本次不自动重试。P1 提交快照 `node --test` **354/354 通过**（Node 24.22.3）；合并 C1 与审计修正后 **384/384 通过**；补验小修 `e0f77e1` 后 **385/385 通过**。
- **0.1.5 的 C1 工作区成员适配（2026-12-29，提交 `7b5bbef`，随 0.1.5 发布）**：DSH 0.4 起 `apply(ctx)` 以可选 getter 读取 `ctx.get("workspaceRegistry")`（不进 `inject`，旧宿主/缺失服务仍可加载；getter/`resolveBySession` 抛错均回退 `cwd`）。`resolveScope(agent, workspaceRegistry)` 在 `resolveBySession(sessionId)` 给出非空成员时，若 Workspace 提供 `getSessionHeaders()` 先排除可识别的非当前子代理成员（与扫描/索引排除一致，含 `origin` 缺失 + `delegationDepth>0` 的旧形态），再规范化去重并强制含当前会话；registry 缺失/抛错/未归属/成员为空时回退 `header.cwd`。成员模式下：旧索引 `searchSessions` 用成员 id 过滤器；0.4 `sessionSearch` 用 `scope:{kind:"global"}` + `includeSessionIds` + `origins:[null,"side","rewind"]`（不再带 `paths`）；索引本地复筛、扫描候选、`workspaceOtherSessions` 与 `recall_expand` 守卫都按成员集（`recall_expand` 另允许同工作区子代理或 `parentSession` 为成员的子代理）；同 cwd 非成员被拒绝且不读。直接调用 `buildSearchRequest`/`buildSessionSearchQuery`/`scopeText` 传成员列表同样补当前会话。正文范围行显示 `当前工作区 <cwd>（0.4 工作区成员 N 个会话）`（`cwd` 缺失时为 `当前工作区（0.4 工作区成员 N 个会话）`；N 为可检索成员数，排除非当前子代理），回退时保持旧文案。C1 提交快照 `node --test` **373/373 通过**（新增 `test/workspace-membership.test.mjs` 19 条）；审计修正 `ea7f586` 后 **384/384 通过**。外部验证（0.4.0-rc.1，隔离真实服务栈）：`validate-host-contracts.mjs` 72/72、`replay-real-logs.mjs` 19/19（真实日志回放；宿主注入 missed=0、真人误报=0）、`isolated-mount.mjs` 19/19、`validate-0.4-real-stack.mjs` 11/11（真实索引/`stream` progress/子代理补回；该脚本范围走 cwd 回退，未构造真实多工作区/共享 cwd 数据；live 重载与自动触发验收见下方补验记录）。独立只读审计（C1 与 P1/回归/文档两份）未发现 blocker/major，发现的健壮性与文档 minor 已按上述提交修正。
- **0.1.5 的补验（2026-12-29，运行中 DSH + 真实 0.4 服务栈）**：① **live 重载与调用**：在运行中的 DSH 0.4.0-rc.1 停用/启用 `dsh-memory-unlocked` 后条目为 `enabled:true / fiberPhase:"active"`，实时 `Tool.listTools` 中 `recall_history`/`recall_expand` 已是 0.1.5 新描述；新建子代理在线调用 `recall_history({query:"memory-unlocked",limit:3})`（`mode:index`、1 条 `index` 命中、数据边界 token、`索引仍在建立(已索引数量未知)` 披露）、`recall_history({})` 与 `recall_expand` 均成功；该子代理不在 workspace 账本中，范围行走文档化的 cwd 回退。随后用户本人在运行中的 GUI 会话发送「大记忆恢复术」，自动回顾注入成功（历史块带一次性边界 token），范围行为 `当前工作区 C:\AI\Memory-unlocked（0.4 工作区成员 2 个会话）`：live 顶层会话的成员模式与 `agent/pre-step` 自动触发均已在运行中 DSH 验收。桌面自动化授权请求超时，故 GUI 输入由用户本人完成。② **C1 真实多工作区/共享 cwd**：独立 Cordis 实例挂载真实 `dsh-workspace`/`storage`/`session-persistence-jsonl`/`session-query-sqlite`/`session-search-sqlite`/`tools` 服务，用真实 API 构造共享 cwd 的两个 workspace 与 5 个真实 JSONL 会话；`recall_history` 索引/扫描/compacted 与 `recall_expand` 守卫 **15/15 PASS**（跨目录成员可见、同 cwd 非成员与子代理排除、范围行 N=2、拒绝时不读目标日志）；真实账本只读探测 17 个 workspace 无共享 main dir，但同 cwd 非成员在真实数据中确实存在并被成员范围正确收窄。③ **默认 `retainTail:false` 检查点**：用真实日志中已有的 quoted-dialogue 检查点 + 真实服务栈 **25/25 PASS**：扫描返回真人 seq 766、不返回检查点 776/`<system-reminder>`；真实索引不索引检查点；合成污染（检查点 `source.kind` 改 `user`）下 hydration 丢弃并回退扫描；compacted 骨架锚点只取真人；`index` 标签/progress 披露/无 `thinking` 请求均确认。④ **验证发现的小修**：`e0f77e1` 补上无前言裸 `<recent-messages>`/`<compacted-summary>` 成对块过滤、回退扫描时保留「部分索引命中已丢弃(宿主注入)」诊断；`node --test` **385/385**，外部验证 4/4 脚本（72/72、19/19、19/19、11/11）复跑 PASS。仍有一项观察：真实 0.4 日志中 `source.kind="user"` 的 `agent-preset/invalid:` 状态通知未被文本过滤（加入规则会让回放把 1 条 user 消息判为机器，破坏 human FP=0 基线），已记入已知限制。未验证：0.4.0 正式版/0.4.1+ 本机未安装；live 的拒绝/扫描等分支由独立真实栈覆盖（live 已完成触发注入、索引命中、成员范围与 expand）。
- **0.3.0-rc.2 的验证方法与脚本**：位于开发工作区的 `validation/memory-unlocked-0.3.0/`（本机脚本，不随包发布，也不在仓库中）：`validate-host-contracts.mjs`（版本矩阵、工具/消息/注入契约、UI 与 goal 语义）、`replay-real-logs.mjs`（真实日志噪声漏判/误杀统计）、`isolated-mount.mjs`（真实 ToolsService、CommandRuntime 与 pre-step 的隔离挂载）；另有 `run-all.ps1` 与 `README.md` 说明运行方式。`node --test` 当前全部通过（Node 24.22.3）；外部验证脚本已在 0.3.0-rc.2 上运行通过（3/3 PASS，某次运行快照；见 `validation/memory-unlocked-0.3.0/README.md`；代码如有改动需重跑）。重启后的 DSH Desktop 真机验收已完成（2026-12-15）：bundle `dsh-memory-unlocked@0.1.3` 加载且 fiber active、工具表包含 `recall_history` / `recall_expand`；`recall_history`（关键词与 compacted 模式）与 `recall_expand`（真实事件窗口）实跑通过、跨工作区请求被拒、编造词连续检索两次均 0 命中、`subagent-settled` 含触发词不注入、人类消息 `大记忆恢复术 真机验收` 触发自动注入（`id: memory-unlocked-recall-*`、`source: {kind:"memory-unlocked", form:"recall"}`）。真机未执行 `/recall` slash 命令（其 CommandRuntime 路径由隔离挂载覆盖）。
- **Node**：开发与测试使用 Node 24.22.3；发布 CI（ubuntu-latest）使用 Node 24 运行 `npm test`。插件零运行时依赖、无构建；源码按 Node 18+ 语法编写（`engines.node: ">=18"`），但 Node 18+ 未在 CI 中验证。
- **工具宿主标记与读取接口**：`recall_history` / `recall_expand` 声明 `host: "independent"`，读取宿主侧 `sessionQuery`、不依赖执行主机，为未来启用 exec-host 的会话做准备；旧宿主忽略该字段，当前 profile 未启用 exec-host，未做真机验证。`readSurface` 属内部辅助路径，生产路径不使用，也不在 README 的兼容承诺内。
- `node --test` 覆盖参数校验、范围隔离、脱敏、预算与取消、触发来源、注入 source、噪声过滤与旧块排除、工具接线；[合成基准](<bench/README.md>)只测插件在假内存服务上的 CPU 与调度，不代表宿主日志 I/O 或 FTS 性能。
- 未在真实会话历史上验收吞吐或检索质量；更换 DSH 版本或索引配置后请重新验证。

```sh
node --test
```

### 设计参考

这里只读研究了以下固定版本的实际源码，借鉴的是渐进检索、输出预算、失败闭合和范围隔离等**抽象实践**；没有复制第三方源码，也没有引入它们的依赖或服务：

- **claude-mem**，提交 `9e4f313a89236f7fb593a639a77ee02e21e94469`：[渐进检索与安全错误输出](<https://github.com/thedotmack/claude-mem/blob/9e4f313a89236f7fb593a639a77ee02e21e94469/src/shared/progressive-search.ts>)、[完整字段脱敏及超限遮挡](<https://github.com/thedotmack/claude-mem/blob/9e4f313a89236f7fb593a639a77ee02e21e94469/src/utils/redaction.ts>)；该版本[许可证为 Apache-2.0](<https://github.com/thedotmack/claude-mem/blob/9e4f313a89236f7fb593a639a77ee02e21e94469/LICENSE>)。
- **mem0**，提交 `0724291bd864cf807e88ee8981c8226644e8fb42`：[身份范围构造](<https://github.com/mem0ai/mem0/blob/0724291bd864cf807e88ee8981c8226644e8fb42/mem0/memory/main.py>)（`_strip_identity_keys` / `_build_filters_and_metadata` / `_build_session_scope`）及[范围键碰撞测试](<https://github.com/mem0ai/mem0/blob/0724291bd864cf807e88ee8981c8226644e8fb42/tests/memory/test_session_scope.py>)；该版本[许可证为 Apache-2.0](<https://github.com/mem0ai/mem0/blob/0724291bd864cf807e88ee8981c8226644e8fb42/LICENSE>)。

- **Gitleaks**：[`Finding.Redact`](<https://github.com/gitleaks/gitleaks/blob/b58d3f102cf3a2c84cb7f923d05c25c9b1aed84b/report/finding.go>) 同时净化结构化字段，提交 `b58d3f102cf3a2c84cb7f923d05c25c9b1aed84b`（[MIT](<https://github.com/gitleaks/gitleaks/blob/b58d3f102cf3a2c84cb7f923d05c25c9b1aed84b/LICENSE>)）。
- **Secretlint**：[消息与结构化数据同步净化](<https://github.com/secretlint/secretlint/blob/97eb5fb97ec47a64d49e8843b7727b280221d53f/packages/%40secretlint/core/src/messages/filter-mask-secrets.ts>)，提交 `97eb5fb97ec47a64d49e8843b7727b280221d53f`（[MIT](<https://github.com/secretlint/secretlint/blob/97eb5fb97ec47a64d49e8843b7727b280221d53f/LICENSE>)）。

不采用向量库、外部服务、模型生成记忆、多租户游标或跨工作区搜索。本插件仍为纯 JavaScript、零运行时依赖，许可不变。源码核验不等于运行过第三方项目或认可其所有安全路径。

### 许可

[CC BY-NC-SA 4.0](<LICENSE>)：可以自由阅读、使用、修改、非商业分享，但要署名、修改版保持同一协议，**不能商用**。商业用途需要单独授权。

署名见 [NOTICE](<NOTICE>)；官方简体中文译本见 [LICENSE.zh](<LICENSE.zh>)，仅供参考，以 [LICENSE](<LICENSE>) 的英文原文为准。

---

## English

[简体中文](#简体中文) · **English**

### What it is

DSH compacts long conversations, and whatever compaction folds away disappears from the model's context. This plugin brings earlier conversations back — scoped to **the current workspace** — through the official `ctx.sessionQuery` service. It never reads session files from disk and doesn't care how they are stored, so a change in DSH's storage format doesn't break it.

Zero dependencies. Package `dsh-memory-unlocked`, plugin id `memory-unlocked`.

### Quick start

Requirements: a DSH profile with `ctx.sessionQuery` (the shipped `dsh-base` is enough; from DSH 0.4 the index path prefers `ctx.sessionSearch`, also provided by `dsh-base`, and falls back to `sessionQuery.searchSessions` or scanning when it is unavailable; see [Compatibility and validation](#compatibility-and-validation) for supported DSH versions), Node.js 18+ (currently developed and tested on Node 24).

The package is published on npm. Install it from the DSH plugin market (once listed), with DSH's official plugin manager by package name `dsh-memory-unlocked`, or from this repository:

1. Install it from the plugin market; install the npm package `dsh-memory-unlocked` with the plugin manager; or use the plugin manager with this repository URL. Do not edit profile files or install dependencies by hand.
2. The bundled [`cordis.patch.yml`](<cordis.patch.yml>) inserts the `memory-unlocked` row.
3. Follow the application status and next steps returned by the plugin manager; reload only if requested. Changes affect all sessions in that profile.

Then just say:

```text
Memory unlocked where did we put that deploy script?
```

or let the model call `recall_history`.

> The exact install command depends on your DSH version. Use DSH's own plugin manager; this README doesn't guess it.

### Usage

#### `recall_history` — search first

Finds matches in the current workspace. Every hit carries a `seq` you can hand to `recall_expand`.

| Parameter | Type | Required | Default | Notes |
| --- | --- | --- | --- | --- |
| `query` | string | no | — | What to search for, up to 500 characters; omit it to get what compaction removed from the current session |
| `limit` | integer | no | `5` | Maximum number of hits, up to 20 |

Ordering depends on the retrieval path, which is reported in the output:

- **Index path:** DSH 0.4 `ctx.sessionSearch` ranks by relevance — `relevance DESC` (field weight × match score) → `match time DESC` — not a global newest-first order; cross-session retrieval returns one representative match per session (when `cwd` is unknown it degrades to single-session `searchSession`, where one session can return several matches). Only the legacy `sessionQuery` index (DSH 0.3 and earlier) uses "more matched query terms → shorter document → newer time" (`match_count DESC → document_length ASC → time DESC → seq DESC`). Ranking is bounded by backend candidate limits and short-query windows and does not guarantee a global order over all history (see [Known limitations](#known-limitations)).
- **Scan fallback:** checks the current session first, then other sessions from newest to oldest by creation time, taking the latest matching event in each. Hits from inspected sessions are returned newest-first, and scanning stops when `limit` is met. Uninspected candidates never enter the ranking, so this is neither a workspace-wide relevance ranking nor an exhaustive time ranking.

Snippets are drawn around the query only after the complete event text has been redacted, with a maximum of 240 UTF-16 code units and without splitting surrogate pairs. If the query cannot be located in the sanitized text, the snippet starts at the beginning. An index snippet may have already lost the surrounding context needed to recognize a secret, so the plugin retrieves the complete semantic text by the hit's `seq` and accepts only an exact `sessionId` and `seq` match. If that read fails, cannot start within budget, or cannot be verified as the complete event, the index hit is **dropped** (falling back to scanning where needed); an unverified index fragment or omission-only location is never returned as a hit. You can still try `recall_expand`; expansion remains subject to redaction and output limits.

The plugin's own complete recall artifacts are never returned as hits: the skeleton and retrieval exclude legacy `[历史回顾]` blocks, past `recall_history` / `recall_expand` `tool/result` outputs, and complete legacy blocks embedded anywhere (`[历史回顾]` plus the matching pair `<<<RECALL:token>>>` / `<<<END:token>>>`, covering PTC outer results, tool output, assistant restatements and file-write content). Records whose `tool/call` first line is `recall_history` / `recall_expand`, or whose `run_code` tool block (an independent `run_code` tool-block line in `assistant/message`) references either tool, are also excluded; `write` / `apply_patch` / report prose mentioning both `run_code` and `recall_history(…)` is not filtered. Every index hit must hydrate to the complete semantic event and pass verification; unverifiable index hits are dropped and scanning takes over. Text that only mentions `[历史回顾]` or half a token is kept.

#### `recall_expand` — get the original text

| Parameter | Type | Required | Default | Notes |
| --- | --- | --- | --- | --- |
| `seq` | integer | no | — | The position reported by `recall_history`; omit it to get the compaction-removed part |
| `sessionId` | string | no | current session | Usually unnecessary; if given it must fall inside the current workspace (a DSH 0.4 workspace member, or a same-workspace subagent including one whose parent is a member), otherwise it is rejected |
| `before` / `after` | integer | no | `3` / `3` | Events to take before / after, up to 50 each |

#### `/recall` — for humans

```text
/recall deploy script
```

Same as `recall_history`. With no keyword it returns a usage error instead of pretending to succeed.

#### Automatic recall

If a message contains any of the following and it comes from a human (`source.kind === "user"`), the plugin recalls automatically for that turn:

| Phrase | Matching |
| --- | --- |
| `Memory unlocked` | case-insensitive |
| `大记忆恢复术` | literal |
| `DJYHFS` | literally, ASCII case-insensitive |

All three triggers are matched ASCII case-insensitively; Chinese text is unaffected.

Automatic recall only checks messages with `source.kind === "user"`. That is the host's convention for human input and covers Web, Desktop, Headless, SDK, ACP and command attachments; non-human messages such as `agent-message` / Team messages, `goal`, `schedule`, `user-approval` and `skill`, as well as `user-question-reply` (a human answer whose source is not `user`), do not trigger even if they contain a trigger phrase. `source.kind === "user"` is a host convention, not cryptographic proof that a human typed the text: the currently unmounted `timeline` and similar plugins can also write machine notices with `user` kind (see [Known limitations](#known-limitations)). A message with a missing or malformed `source` is treated as non-human (real `UserMessage`s always carry a `source`).

Legacy 0.2.x subagent task prompts: in a session with `origin === "subagent"`, a message with `source.kind === "user"` and no non-empty `rpcId` is treated as an old-style subagent task prompt and does not trigger automatic recall (a heuristic; human input carrying `rpcId` still triggers, and ordinary sessions are unaffected). Current DSH `/plan <message>` (`agent.steer`) as well as SDK/ACP/Headless input can also lack `rpcId`; if used inside an `origin: "subagent"` session, the only cost is that automatic recall does not trigger — the source check is never relaxed.

Text after the phrase becomes the keyword, and only the **first line / first sentence** is used — so pasting a long document by accident won't turn all of it into a query. With no keyword you get the compaction-removed content.

At most one injection per turn. Automatic recall combines the host's cancellation signal with an 8-second wait timer: cancellation or timeout skips injection and stops subsequent reads, with timer and listener cleanup on exit. The timer cannot preempt synchronous computation or forcibly cancel an in-flight `filterEvents` read. It is therefore not a strict 8-second total-runtime bound or a universal timeout for tool calls.

#### What automatic recall injects

Automatic recall injects one message: the model still sees `role: "user"`, but its `source` is the plugin-owned kind `{ kind: "memory-unlocked", form: "recall" }` (no built-in host kind is used). The Chat UI renders it as a context injection — label `memory-unlocked`, body shown as opaque content — not a human bubble and not a recall card. Consumers that judge origin by `source` (such as the goal projection and `auto-review`) no longer treat it as a human instruction or an authorization basis.

`[历史回顾]` blocks written to old logs by 0.1.2 and earlier keep `source.kind === "user"` and cannot be rewritten retroactively; new injections from this version use the source above. Profiles with `auto-review` enabled may still treat those old blocks as `user-instruction` until the old session is reopened or cleaned up (see [Known limitations](#known-limitations)).

### Why it exists

Conversations get long, so DSH compacts them. After that the model remembers the recent parts, but older details — especially the things you explicitly asked it to remember — are gone from the context.

So the valuable thing to recover is not "the last N messages" (those are still in context, and feeding them back would be a waste) but **what compaction removed**. A keyword starts a bounded search within the current workspace's history; without one, it returns the compaction-removed part of the current session.

### Configuration

Configure the row that inserts the plugin in the profile:

| Key | Default | Notes |
| --- | --- | --- |
| `enabled` | `true` | Set to `false` to turn off automatic recall only; the tools and `/recall` keep working |
| `triggers` | the three built-ins | Up to 8; a single string `trigger: "…"` is also accepted |
| `maxInjectChars` | `3000` | Character budget per injection (400–20000) |
| `limit` | `5` | Hits returned per recall (1–20) |
| `before` / `after` | `3` / `3` | Events taken on each side when expanding (0–50) |

**There are no scope options.** `scope` and `includeSubagents` do nothing here — scope is a safety boundary, not a switch.

### Safety boundary

Recall only happens inside **the current workspace**:

- The plugin selects, hydrates and returns only sessions in **the current workspace**: from DSH 0.4 the scope is the workspace membership (`ctx.get("workspaceRegistry").resolveBySession(sessionId).sessionIds`, with the current session always included; when the Workspace provides `getSessionHeaders()`, non-current subagent members are excluded by `origin`/`delegationDepth`), which may span multiple directories of that workspace and excludes sessions that share the cwd but belong to another workspace. When `workspaceRegistry` is unavailable, the current session is not attributed to any workspace, or the membership is empty, scope falls back to grouping by the current session's creation directory (`header.cwd`). **The `cwd` fallback is only directory grouping and is not workspace-ledger isolation** (different workspaces sharing one cwd may see each other, and sessions in the same ledger with different cwds may be missed); see [Known limitations](#known-limitations). Except for that `cwd` fallback, it does not expose member results from other workspaces/directories. The official full-text backend may reconcile its whole host corpus before applying scope filters. This is not a claim that the underlying host never accesses another workspace.
- Workspace retrieval excludes other subagent sessions, while the current session is always kept even if it is itself a subagent session; `recall_expand` allows expanding a workspace-member session by `sessionId`, or a same-workspace subagent session (its creation directory equals the current `cwd`, or its `parentSession` is a workspace member).
- If the session id is unavailable it fails closed instead of widening the scope; if neither the working directory nor workspace membership is available (registry unavailable/unattributed and no `cwd`) it narrows to the current session.
- `recall_history` has no `scope` / `sessionIds` parameters; even if one is sent, it is ignored.
- Expanding another session requires it to be inside the current workspace (subject to the member/same-workspace subagent exceptions above); otherwise the call fails and reveals nothing about that session. Expansion also verifies that the event window returned by the host matches the request: session id, start/end `seq`, target `seq` inside the window and event `seq` in bounds; a mismatch is rejected instead of returned.

History is treated as **untrusted input**. Complete source fields are sanitized before shortening, then published through one `publish()` exit:

1. **Redact before shortening:** process recognized credential shapes before collapsing whitespace, taking a first line, folding events or making snippets. The final exit checks again. Headings and errors are protected too: structured `error` uses the same safe, length-bounded text as the readable output, so programmatic callers do not receive the original error value either. This does not imply that the host logged or sent the raw structured value to the model.
2. **Bound work and fail closed:** a field whose input or replacement text exceeds `1,000,000` UTF-16 code units is masked as a whole rather than leaking an unscanned tail; this also prevents replacement expansion from changing the outcome on a second pass. High-entropy protection does not stop after the 50th match. An oversize marker is not a complete copy of the original.
3. **Long credentials and private-key boundaries:** URL `scheme://user:password@host` matching does not truncate usernames or passwords by length, and the complete password is masked. A forward PEM-marker scan covers complete blocks without a fixed character window. Unclosed, nested, mismatched or orphan end markers mask the entire field, sacrificing unrelated context when necessary. Only recognized uppercase private-key markers are covered; damaged markers or unknown encodings are not guaranteed.
4. **Keep only explicit placeholders:** exemptions require a complete recognized placeholder or variable reference; a `TEST`, `$` or `<` prefix alone is not enough. Windows user-directory matching handles case differences and JSON-escaped backslashes.
5. **Data boundaries and budgets:** historical output is labeled as data, not instructions, and enclosed by a random per-call token after neutralizing boundary-shaped strings inside it. Truncation is stated explicitly; locations remain available for a protected expansion request.

`redacted` / `redactLabels` count matches in source fields processed during this call and at the final exit. They can include content later omitted by folding, sampling or result limits. They **do not count just the visible masks, and do not imply that all history was scanned**.

Redaction is **known-pattern defence in depth, not anonymization or a vault**. In URL userinfo such as `user:password@host`, only the password is masked; usernames, hostnames and ordinary paths may remain. Emails, project names and ordinary business text are not guaranteed to be removed. Unknown secret formats can still leak. The plugin adds no external service, but recalled text becomes model context and can reach the configured model provider and session logs through DSH. Do not treat automatic redaction as permission to publish logs. Review reports manually, use [private vulnerability reporting](<https://github.com/propzhang/dsh-memory-unlocked/security/advisories/new>) for security issues, and read the [security policy](<SECURITY.md>).

### How it works

Compaction-removed events are already marked by DSH, so there is no need to guess "skip the last N":

```js
filterEvents(sessionId, [{ kind: "surface", values: ["current", "shadowed", "log-only"] }])
```

`shadowed` is exactly "replaced by compaction but still in the log".

Without a keyword, the plugin tries to fold the whole range into a **skeleton**: redact complete events first, then render one line per event; only user and assistant messages are listed — user messages quoted to 80 characters and assistant messages shortened to their first line; pure tool-call assistant events (which the host extracts as only `<toolName>\n<arguments JSON>`) are skipped and never appear as `助手:<toolName>`. Over budget it folds to user messages only; if that still doesn't fit it keeps user messages only and samples them evenly. The first and last user messages are used as anchors where available: the body says **range first/last** only when the whole candidate range was processed; on a count/character/cancellation bound it says **first/last expanded this round**, because the tail window is still subject to the source-character cap and cannot guarantee the closing anchor. Tool calls, tool results and host injections never enter the skeleton (`tool/call` is not a surface-eligible event type in DSH's surface model, so it is always `log-only` and never appears in `shadowed`). Request tool calls/results or more context with `recall_expand` by `seq`; expansion does not bypass redaction or character budgets.

Host-injected messages are filtered out of the skeleton (`role: "user"` doesn't mean a human wrote it), such as approval/model/directory switches, compaction notices, background-job notices, goal rounds, team messages and legacy `[历史回顾]` blocks; see below for the detection rules and coverage.

The plugin's own recall artifacts never enter the skeleton or retrieval either: legacy `[历史回顾]` blocks, past `recall_history` / `recall_expand` tool outputs, complete embedded legacy blocks and self-call records in `tool/call` / `assistant/message` (including references to recall tools inside a PTC `run_code` outer call) are excluded; see the `recall_history` section above for the exact recognition rules.

Noise recognition is text-only: documents returned by `filterEvents` (`SessionEventSearchDocument`) carry no `source`, so the **skeleton, scan/legacy-index retrieval, and the complete `doc` hydrated for a DSH 0.4 index hit** can recognize a host-injected `user/message` only by text rules (applied only to `user/message`, never killing `assistant/message` prose); the DSH 0.4 `sessionSearch` `prompt` index only collects messages with `source.kind === "user"` (not necessarily human: legacy recall blocks, legacy task prompts and `timeline` notices may also be user-sourced), so the index path has less noise; index hydration still applies the text rules and the source kind alone is not trusted. The trigger and injection paths do have full `source` and rely on `source.kind`. Rules are matched against host source class by class and tested with real samples and near-miss human counterexamples. Covered formats:

- **Approval, model and working directory:** `user-approval`, `model-selection` (`[model changed: …]`), working-directory change and recovery notices;
- **Schedules and auto-resume:** `schedule` (`[schedule reminder]` / `[schedule change]`), `session-auto-resume`;
- **UI and interaction:** `action-cards` status, `repeat-tool-reminder` (repeated-tool reminder and the soft reminder), `plan-mode` switches, `skill_content` injections, `## Referenced sessions` / `## Referenced plugins` snapshots;
- **Goals and teams:** goal rounds and wrap-up (`<goal_round>` / `<goal_complete>` / `<goal_blocked>`), `Agent <name> sent a message:` / `Agent <name> finished and will do no further work`, `Team message`, `session_send_message`;
- **Background work and host runners:** `tool-jobs` notices (including truncated and recovery forms), Cordis host runner run/update/result/rejection/removal/stop forms, CUA held/released-input notices;
- **Context and recall:** `<system-reminder>` (time-context, runtime-context, skill-catalog), compaction checkpoints, background subagent notices, opt-in `tmux-context` location notices, the fixed `/goal` attachment notice, and legacy `[历史回顾]` injected blocks (`[历史回顾]` + 12-hex `<<<RECALL:…>>>` token).

`user-question-reply` answer JSON is human content and is kept, but its source is not `user`, so it never triggers automatic recall. Residual false positives, legacy task prompts and uncovered formats are listed under [Known limitations](#known-limitations).

Keyword retrieval remains index-first with a scan fallback. Index snippet hydration runs at most 4 reads concurrently and stops starting new reads after 8 seconds; scanning also has candidate and start-time budgets. Filtering by `seq` returns only the selected semantic event, but the host may still read and replay the complete session. That extra work is a privacy trade-off, not a constant-time lookup. `filterEvents` does not accept a cancellation signal: the plugin checks cancellation after awaiting it and stops subsequent work, but cannot forcibly interrupt a read already in flight.

One call shares a single **budget** across retrieval, skeleton rendering, expansion and publication: 20 seconds for tools, 8 seconds for automatic recall. Besides time there are **deterministic bounds** — the skeleton processes at most a 5,000-candidate prefix and 1,500,000 source characters (after hitting a bound it *tries* the last 64 candidates, so up to 5,064 candidates total; that window is still subject to the source-character cap, so it may admit none), and expansion is capped at 400,000 source characters. Time alone is not enough: a single redaction pass or one host log replay cannot be interrupted, so one huge field could consume the whole budget. When a bound is reached the body states how many candidates it actually rendered and why; candidates beyond it are skipped whole, never partially printed before redaction. The budget is sealed once the result exists, so late tasks can neither publish nor change redaction statistics. These bounds count **admitted rendering work**: planning still scans and sorts the whole event array the host returned (metadata and lengths only) synchronously, so that cost grows with the event count and is not charged to the character cap. The synchronous exports (`renderCompactedBody` / `renderExpandBody`) enforce only these deterministic caps and have no deadline, cancellation or yielding; production uses the async entries. This is therefore not a hard bound on every code path.

### Known limitations

- **Noise recognition is text-based.** `SessionEventSearchDocument` does not expose `source`, so the skeleton and retrieval identify host-injected messages by text. The formats above are covered against host source, but new host formats or non-standard old logs can still be missed or misclassified.
- **Legacy 0.2.x subagent task prompts.** In `origin: "subagent"` sessions, `source.kind === "user"` messages without a non-empty `rpcId` do not trigger automatic recall (a heuristic), but most legacy task prompts still appear as "user" lines in the compaction skeleton. Old events cannot be rewritten retroactively. Current DSH `/plan <message>` (`agent.steer`) and SDK/ACP/Headless input can also lack `rpcId`; inside an `origin: "subagent"` session they too will not auto-trigger (the only cost is no trigger; the source check is never relaxed).
- **Workspace scope prefers 0.4 membership and falls back to the session's creation directory.** From DSH 0.4 the scope prefers `workspaceRegistry.resolveBySession(sessionId).sessionIds` (including the current session; when the Workspace provides `getSessionHeaders()`, non-current subagent members are excluded by `origin`/`delegationDepth`); sessions in a multi-directory workspace, sessions whose primary/current directory changed mid-session, and several workspaces sharing one cwd are handled by the member set (non-members sharing the cwd are no longer visible, and members with different cwds can be recalled/expanded). The member count in the scope line counts retrievable members (non-current subagents are excluded); the ledger itself may account for more subagent sessions that are not in retrieval scope. When the registry is unavailable (older host or service not mounted), the current session is not attributed to any workspace, or the membership is empty, scope falls back to grouping by `header.cwd` (the canonical creation directory); that fallback is **not workspace-ledger isolation**: different workspaces sharing one cwd may see each other and sessions in the same workspace with different cwds may be missed. A current subagent that no workspace accounts for also uses the `cwd` fallback.
- **Residual false positives.** Human text starting with `Current runtime context:`, `The following information describes your current session` or `Current DSH file policy` is still filtered as a legacy host prefix (kept for old-log compatibility); human text containing both `DSH file policy` and `contextWindow`, or both `spawn_teammate` and `team_task_`, is still filtered by the feature-word combination. Human text imitating host formats (e.g. `Team message from my colleague:`, `Agent X sent a message: …`, `The user removed Cordis plugin …`, or a complete pasted `<skill_content>…</skill_content>`) may also match the corresponding structured rule. Removing the broad `You are ` and `Agent Teams` prefixes means text such as `You are right…`, `Agent Teams is a feature…`, `Background job details:…` or `Team message format:…` is no longer filtered.
- **PTC `ptc-mode` deferred results.** Self-hits from the PTC `run_code` outer call are filtered (including quoted, optional-chained and aliased references; the rule requires an independent `run_code` tool block line, so `write` / `apply_patch` / report prose mentioning both `run_code` and `recall_history` is not filtered); however, deferred tool results produced by `ptc-mode` (`source.kind` is `ptc-mode`, no fixed text prefix) cannot be filtered by text and may appear in the skeleton or as retrieval hits. The PTC preset is optional (e.g. `dsh-web-app` ships `presets/ptc.patch.yml`).
- **`timeline` machine notices.** `timeline` is not mounted in the current profile; it may write machine notices with `source.kind === "user"` (such as task-tree updates). Automatic recall would treat such a message as human (trigger), and the skeleton would show it as "user". Known shapes such as `Timeline priority update: p0 changed.`, `Continue task tree "…"` and `User removed task tree "…"` are filtered best-effort, but generic machine notices with `source=user` cannot be reliably distinguished by text.
- **Other host-generated `source.kind="user"` status notices.** In addition to the shapes above, real 0.4 logs contain host-written `user/message` entries with `source.kind="user"` such as `agent-preset/invalid: …`. They are not filtered by the current text-only rule (adding that prefix would make real-log replay classify one user message as machine and break the human FP=0 baseline), so they may appear as `用户:` lines in the skeleton or as hits. Filtering these reliably would require host-provided source fields rather than more text rules.
- **Legacy `[历史回顾]` blocks cannot be rewritten.** Blocks written by 0.1.2 and earlier have `source.kind === "user"`. This version excludes them from the skeleton and retrieval, but consumers that judge by `source` (e.g. `auto-review`) may still treat them as user instructions until the old session is reopened or cleaned up. Retrieval excludes only **complete** legacy blocks (`[历史回顾]` plus the paired token); text that merely mentions `[历史回顾]`, half a token, or a truncated old-block excerpt without the paired `<<<END:token>>>` is kept as ordinary history.
- **The full-text index may be disabled.** Recall then scans this workspace's logs, which takes seconds on a large history. Uninspected candidates or exhausted budgets are reported; partial results do not establish that something never appeared in history.
- **DSH 0.4 index coverage differs from scanning.** The `sessionSearch` `prompt` field only indexes user messages with `source.kind === "user"` (`user-question-reply`, `agent-message`/Team, `goal`, `schedule` and other non-user sources never enter the prompt index; legacy recall blocks, legacy task prompts and timeline notices may also be user-sourced and rely on text filtering after hydration); `tool-result` is not indexed by default unless the profile enables `indexToolResults`; this plugin does **not search `thinking`** (it does not request the reasoning field; the legacy 0.3 search did not cover reasoning either); `todo/write`, `turn/end` and similar events/fields are not in the sessionSearch index either. As long as any hydrated hit survives verification, the plugin does **not** automatically scan for missed content (if every hit is dropped, it still falls back to scanning), so the index path can miss what scanning would find; on no hits, try other words or retry. `complete:false` means the index does not yet cover all history, and `hasMore` only means matches exist beyond `limit`; neither proves that something never existed in history.
- **DSH 0.4 index query semantics and limits.** Whitespace-separated words are ANDed (in any order; not a literal contiguous phrase). `limit` can be lowered by the backend's `capabilities().maxLimit`; the backend also has candidate limits (such as `candidateLimit` / `candidateDepth`), so older matches may not be found and are not reported through `hasMore`; short queries scan in newest-first batches, so order is not guaranteed to be strictly relevance-ranked over all history. Snippets prefer the complete query term; for multi-word hits that are not a contiguous phrase, the snippet may start at the beginning of the text.
- **DSH 0.4 index state disclosure.** `done.progress.state` from `stream()` distinguishes `indexing` (index still building, indexed X/Y), `settled` (index stable but not covering all history), and `failed` (index build failed); without progress the plugin conservatively says "may still be building or refreshing"; on the `cwd`-unknown single-session path and the current-subagent `searchSession` read-back path, `complete:false` means the current session still has unindexed events and is disclosed separately from cross-session history gaps (a within-session-only gap is not reported as incomplete global history). This version only discloses the state and does **not** retry automatically; retrying later by hand is possible.
- **Index hit source label.** DSH 0.4 `sessionSearch` hits are labeled `index` (meaning the index path; the service does not provide live/persisted state, so the plugin does not invent it); legacy `sessionQuery` index/scan hits still show the backend's `live` / `persisted`.
- **Legitimate index hits with a missing `cwd`.** In the DSH 0.4 `sessionSearch` session hit, `cwd` is optional; member mode re-checks by `sessionId` and no longer depends on the hit's `cwd`, but in the `header.cwd` fallback mode (no members) local re-checking still requires another session's `cwd` to match, so a legitimate provider omitting `cwd` may have that hit conservatively dropped; with no members and an unknown `cwd` only the current session is queried.
- **Unverifiable index hits are dropped.** If the full text cannot be retrieved, the matching `seq` is absent, or the event cannot be verified as complete, the hit is not returned (falling back to scanning where needed), and the plugin never falls back to a potentially unsafe credential fragment.
- **Budgets are not hard preemption.** A budget only stops the plugin from *starting* further work (sessions, hydration reads, skeleton entries, expansion entries); it cannot interrupt a host read already in flight. One `filterEvents` / `readEvent` may outlast the budget, and a single oversize field is redacted as a whole (anything above 1,000,000 characters is masked entirely). The plugin therefore does not promise "every call finishes within N seconds", and deliberately does not assert wall-clock thresholds in CI.
- **Deterministic bounds are not a whole-path hard limit.** Async skeleton/expansion rendering yields every 16/8 entries and checks the budget, but the full-array filter/sort still runs synchronously (metadata and lengths only), grows with the event count the host returned, and is not counted against the 1,500,000-character cap. Synchronous exports keep only the deterministic count/character caps, with no deadline, cancellation or yielding. No CPU/memory hard bound is claimed for every code path.
- **Current workspace only.** Other directories are out of reach — a deliberate trade-off.
- **It only works inside DSH.** There is no standalone mode or direct reading of session files.
- Expansion windows are capped at 50 events on each side; `before` / `after` values above 50 are rejected with `INVALID_ARGUMENT` (the clamp flag in the internal `expandAt` is only visible to direct callers). Output budgets and oversize-field protection can still omit content.
- Redaction is shape-based and can have false negatives or positives; its output is not anonymized public data. URL path/query entropy candidates are checked only within 160 characters after the scheme delimiter; unknown bare values shorter than 32 characters beyond that window can survive. This is separate from the complete `user:password@host` password rule above.
- Oversize protection also applies to the assembled body: several large events may trigger whole-body masking, including location lines. `truncated` refers only to output-budget truncation; security masking is disclosed by its text marker and redaction statistics.
- **Internal host read interfaces are not a promise.** The plugin works through the read/legacy-index interfaces of `ctx.sessionQuery` and, from DSH 0.4, the index retrieval interface `ctx.sessionSearch`; the internally kept `readSurface` helper path is not covered by this README's compatibility promise, and production does not depend on it.

### Development

```bash
# from the package root
node --test
```

ESM, no dependencies, no build step; syntax targets Node 18+, while validation and CI use Node 24. Tests use `node:test`; don't run `node --test test/` — Node 24 fails with `Cannot find module`.

All code lives in [`lib/`](<lib/>):

| File | Purpose |
| --- | --- |
| [`index.js`](<lib/index.js>) | Host wiring: two tools, one command, the pre-step hook, and scope resolution |
| [`recall.js`](<lib/recall.js>) | Pure functions: config, validation, request building, trigger detection, rendering |
| [`search.js`](<lib/search.js>) | Workspace-scoped search (index first, scan fallback) and drill-down |
| [`redact.js`](<lib/redact.js>) | Credential redaction |
| [`publish.js`](<lib/publish.js>) | The single publication exit |
| [`normalize.js`](<lib/normalize.js>) | Normalization of host service return shapes |
| [`budget.js`](<lib/budget.js>) | Shared per-call deadline and deterministic rendering bounds |

### Compatibility and validation

- **DSH versions:** `>=0.2.1-rc.1 <0.3.0-0 || >=0.3.0-rc.2 <0.5.0-0` (the 0.2.x line from 0.2.1-rc.1, and the 0.3.x and 0.4.x lines from 0.3.0-rc.2). `0.3.0-rc.1` and earlier 0.3.0 prereleases are outside the supported range.
- **Validation target / baseline:** DSH 0.4.0-rc.1 (Desktop), Node 24.22.2 (new in 0.1.4); DSH 0.3.0-rc.2 (Desktop) remains the validation baseline for the legacy index path (`sessionQuery.searchSessions`). The 0.2.x line keeps the existing support from 0.1.2; on 0.1.3 the 0.2.x line was checked only against source/old packages and was not validated on a real 0.2.x machine; 0.2.3-alpha is kept best-effort and was not tested separately, and 0.2.1 was not tested version by version.
- **Index migration for 0.1.4 / DSH 0.4.0-rc.1:** in 0.4, `dsh-base` configures `session-query-sqlite` with `openAt: never`, so the legacy `ctx.sessionQuery.searchSessions` always throws `SESSION_QUERY_SEARCH_DISABLED` (the search index is closed, while read/filter interfaces remain available). 0.1.4 routes the index path through the 0.4 `ctx.sessionSearch` service (`capabilities / stream / search / searchSession`; it consumes `stream()` to read `done.progress` and falls back to `search()` for older providers without `stream`; cross-session search returns session-level hits and ANDs multiple words). Every hit is still hydrated by `seq` from the full event and passes redaction, host-injection filtering, self-call and own-recall filters; the plugin does not request the `thinking` field and locally rejects hits from unrequested fields. When `sessionSearch` is missing, disabled, indexes no event fields, or errors, the plugin falls back to the legacy `searchSessions`; if both are unavailable it scans. Scope stays the current workspace (only the current session when `cwd` is unknown); `origins` excludes subagents at the index layer while a current session that is itself a subagent is added back through `searchSession`; `complete:false` and `hasMore` are disclosed in the rendered body (`progress.state` distinguishes indexing/settled/failed). The `recall_history` tool, `recall_expand`'s guard reads, and the `agent/pre-step` auto-recall all share this path.
- **Validation results for 0.1.4 (2026-12-29):** `node --test` passes **336/336** (Node 24.22.2; 14 new checks in `test/session-search.test.mjs`). On the running DSH Desktop 0.4.0-rc.1, `dsh-memory-unlocked@0.1.4` reloaded through `plugin_manager set_bundle` with `application: "applied"`, and `include:memory-unlocked` reports `enabled:true / fiberPhase:"active"` (DSH was not restarted; no human trigger was sent in the live GUI session). A separate isolated mount on 0.4.0-rc.1 exercised the real service stack: real Cordis + ToolsService/NativeToolRegistry/CommandRuntime + `dsh-session-persistence-jsonl` (temp copy of 8 real chat-room session logs) + `dsh-session-query-sqlite` (`openAt:"never"`; the legacy `searchSessions` was observed to throw `SESSION_QUERY_SEARCH_DISABLED`) + `dsh-session-search-sqlite` (real `ctx.sessionSearch`). Both `recall_history` and the `agent/pre-step` auto-recall took `mode:"index"` / `backend:"session-search"` with no degradation and hits verified by hydration; `recall_expand` (compacted) worked; **6/6 passed** (script: `validation/memory-unlocked-0.4.0/session-search-e2e.mjs`). The 0.3.0 `isolated-mount.mjs` was reused on 0.4.0-rc.1 and passed 19/19 (scan path + tool/command/pre-step wiring).
- **P1 fixes for 0.1.5 (2026-12-29, commit `254c3ff`, released in 0.1.5):** fixes from the DSH 0.4.0-rc.1 compatibility review: keyword retrieval excludes host-injected `user/message` docs (DSH 0.4 checkpoint/`<recent-messages>`, `<system-reminder>`, approval notices, legacy recall blocks) during scanning and after index hydration; when a current-subagent hit is added back and overflows `limit`, `hasMore` is set (the single-session path also guards overflow); the `cwd`-unknown single-session path renders ordering/`hasMore` with within-session semantics; the `thinking` field is no longer requested and hits from unrequested fields are rejected locally; index hits show `index` and carry `source:"session-search"`; the `sessionId` returned by `sessionSearch` is strictly checked (workspace hits with missing/invalid ids are not adopted and never assigned to the current session; missing/mismatched current-subagent read-backs are not adopted and set `complete:false`); `stream()` is consumed to read `progress.state` (`indexing`/`settled`/`failed`) and disclose it, separating cross-session gaps from current-subagent within-session gaps (a within-only gap does not reuse cross-session progress); drop reasons distinguish host injection / own recall / inability to obtain the complete event; stream-only providers work; the `hasMore` message notes that `limit` may be capped by `maxLimit`; no automatic retry. The P1 snapshot passed **354/354** tests (Node 24.22.3); with C1 and audit fixes **384/384** pass; with the verification fix `e0f77e1` **385/385** pass.
- **C1 workspace membership adaptation for 0.1.5 (2026-12-29, commit `7b5bbef`, released in 0.1.5):** from DSH 0.4, `apply(ctx)` reads `ctx.get("workspaceRegistry")` through an optional getter (not added to `inject`; older hosts or a missing service still load; getter/`resolveBySession` failures fall back to `cwd`). `resolveScope(agent, workspaceRegistry)` produces `workspaceSessionIds` when `resolveBySession(sessionId)` returns a non-empty membership; when the Workspace provides `getSessionHeaders()`, recognized non-current subagent members are excluded first by `origin`/`delegationDepth` (including the legacy missing-`origin` + `delegationDepth > 0` shape) to match scan/index exclusion, then valid ids are deduplicated and the current session is forced in; it falls back to `header.cwd` when the registry is missing, throws, the session is unattributed, or the membership is empty. In member mode: the legacy `searchSessions` index request uses an id filter over members; the DSH 0.4 `sessionSearch` request uses `scope:{kind:"global"}` + `includeSessionIds` + `origins:[null,"side","rewind"]` (no `paths`); index local re-checking, scan candidates, `workspaceOtherSessions` and the `recall_expand` guard all use the member set (`recall_expand` also allows a same-workspace subagent or a subagent whose `parentSession` is a member); a same-cwd non-member is rejected without reading it. Direct calls to `buildSearchRequest`/`buildSessionSearchQuery`/`scopeText` with a member list also add the current session. The rendered scope line is `当前工作区 <cwd>（0.4 工作区成员 N 个会话）` (or `当前工作区（0.4 工作区成员 N 个会话）` without `cwd`; N counts retrievable members, excluding non-current subagents), and the fallback keeps the old wording. The C1 snapshot passed **373/373** tests (19 new checks in `test/workspace-membership.test.mjs`); with audit fixes `ea7f586` **384/384** pass. External validation on 0.4.0-rc.1 (isolated real service stack): `validate-host-contracts.mjs` 72/72, `replay-real-logs.mjs` 19/19 (real-log replay; host-injected missed=0, human false positives=0), `isolated-mount.mjs` 19/19, `validate-0.4-real-stack.mjs` 11/11 (real index/`stream` progress/subagent read-back; that script exercised the `cwd` fallback scope, not real multi-workspace/shared-cwd data, ; live reload and auto-trigger acceptance are covered in the additional verification record below). Two independent read-only audits (C1; P1/regression/docs) found no blocker/major; the robustness and documentation minors they found were addressed in the commits above.
- **Additional verification for 0.1.5 (2026-12-29, live DSH + real 0.4 service stacks):** (1) **Live reload and calls**: disabling/re-enabling `dsh-memory-unlocked` in the running DSH 0.4.0-rc.1 left `enabled:true / fiberPhase:"active"`, and live `Tool.listTools` already showed the 0.1.5 descriptions of `recall_history`/`recall_expand`; a newly spawned subagent called `recall_history({query:"memory-unlocked",limit:3})` (mode index, one `index` hit, data-boundary tokens, `索引仍在建立(已索引数量未知)` disclosure), `recall_history({})` and `recall_expand` successfully. The subagent session was not in the workspace ledger, so its scope used the documented `cwd` fallback. The user then sent `大记忆恢复术` in the live GUI session: automatic recall injected successfully (history block with one-time boundary tokens) and the scope line was `当前工作区 C:\AI\Memory-unlocked（0.4 工作区成员 2 个会话）`, confirming live member mode and the `agent/pre-step` auto-trigger in the running DSH (desktop automation approval timed out, so the GUI input was made by the user). (2) **C1 real multi-workspace/shared-cwd**: an isolated Cordis context mounted real `dsh-workspace`/`storage`/`session-persistence-jsonl`/`session-query-sqlite`/`session-search-sqlite`/`tools` and used real APIs to build two workspaces sharing one cwd plus five real JSONL sessions; `recall_history` index/scan/compacted and the `recall_expand` guard passed **15/15** (cross-directory member visible, same-cwd non-member and subagents excluded, scope line N=2, rejected expand reads nothing); read-only probing of the real ledger found 17 workspaces with no shared main directory, while same-cwd non-members exist in real data and are correctly narrowed by member scope. (3) **Default `retainTail:false` checkpoints**: using an existing real quoted-dialogue checkpoint log and the real stack passed **25/25** (scan returns human seq 766, not checkpoint 776 or `<system-reminder>`; the real index does not index checkpoints; with synthetic pollution—checkpoint `source.kind` set to `user`—hydration drops it and falls back to scan; compacted skeleton anchors are human messages only; `index` labels, progress disclosure and no `thinking` request confirmed). (4) **Fixes from verification**: `e0f77e1` filters preamble-less paired `<recent-messages>`/`<compacted-summary>` blocks and preserves the `部分索引命中已丢弃(宿主注入)` diagnostic when falling back to scan. `node --test` **385/385**; external validation 4/4 scripts (72/72, 19/19, 19/19, 11/11) pass again. One observation remains: real 0.4 `source.kind="user"` status notices such as `agent-preset/invalid:` are not text-filtered (adding a rule would count one user message as machine in replay and break the human FP=0 baseline); this is recorded under Known limitations. Not verified: DSH 0.4.0 stable/0.4.1+ are not installed here; live rejection/scan branches are covered by the isolated real stacks (live trigger injection, member scope, index hit and expand are verified).
- **0.3.0-rc.2 validation method and scripts:** in the development workspace at `validation/memory-unlocked-0.3.0/` (local scripts, not shipped in the package and not in the repository): `validate-host-contracts.mjs` (version matrix, tool/message/injection contracts, UI and goal semantics), `replay-real-logs.mjs` (real-log noise miss and false-positive counts), `isolated-mount.mjs` (isolated mount of the real ToolsService, CommandRuntime and pre-step), plus `run-all.ps1` and `README.md` describing how to run them. `node --test` currently passes in full (Node 24.22.3); the external validation scripts have been run and pass on 0.3.0-rc.2 (3/3 PASS, one run snapshot; see `validation/memory-unlocked-0.3.0/README.md`; re-run after code changes). Real-machine acceptance in a restarted DSH Desktop was completed on 2026-12-15: the `dsh-memory-unlocked@0.1.3` bundle loaded with an active fiber and `recall_history` / `recall_expand` in the tool list; real `recall_history` (keyword and compacted modes) and `recall_expand` (real event window) calls succeeded; cross-workspace requests were rejected; two consecutive fabricated-term searches returned 0 hits; a `subagent-settled` message containing a trigger did not inject; and the human message `大记忆恢复术 真机验收` triggered auto-recall (`id: memory-unlocked-recall-*`, `source: {kind:"memory-unlocked", form:"recall"}`). The `/recall` slash command was not invoked on the real machine (its CommandRuntime path is covered by the isolated mount).
- **Node:** developed and tested on Node 24.22.3; the publish CI (ubuntu-latest) runs `npm test` on Node 24. The plugin has no runtime dependencies and no build step; its syntax targets Node 18+ (`engines.node: ">=18"`), but Node 18+ is not validated in CI.
- **Tool host flag and read interface:** `recall_history` / `recall_expand` declare `host: "independent"` and read the host-side `sessionQuery` independently of the execution host, preparing for future exec-host sessions; older hosts ignore the field, and exec-host is not enabled in the current profile, so it has not been verified on a real machine. `readSurface` is an internal helper path, unused by production, and is not a README compatibility promise.
- `node --test` covers argument validation, scope isolation, redaction, budget/cancellation, trigger sources, injection source, noise filtering and own-artifact exclusion, and tool wiring; the [synthetic benchmark](<bench/README.md>) measures plugin CPU and scheduling over a fake in-memory service, not host log I/O or FTS.
- Throughput and recall quality were not validated against real session histories. Re-validate after changing DSH versions or index configuration.

```sh
node --test
```

### Design references

The following pinned versions were reviewed at source level. Only **abstract practices** — progressive retrieval, bounded outputs, fail-closed handling and scope isolation — were adapted. No third-party source was copied, and none of their services or dependencies were added:

- **claude-mem**, commit `9e4f313a89236f7fb593a639a77ee02e21e94469`: [progressive retrieval and safe error output](<https://github.com/thedotmack/claude-mem/blob/9e4f313a89236f7fb593a639a77ee02e21e94469/src/shared/progressive-search.ts>), [complete-field redaction and oversize masking](<https://github.com/thedotmack/claude-mem/blob/9e4f313a89236f7fb593a639a77ee02e21e94469/src/utils/redaction.ts>); [Apache-2.0 at that commit](<https://github.com/thedotmack/claude-mem/blob/9e4f313a89236f7fb593a639a77ee02e21e94469/LICENSE>).
- **mem0**, commit `0724291bd864cf807e88ee8981c8226644e8fb42`: [identity-scope construction](<https://github.com/mem0ai/mem0/blob/0724291bd864cf807e88ee8981c8226644e8fb42/mem0/memory/main.py>) (`_strip_identity_keys` / `_build_filters_and_metadata` / `_build_session_scope`) and [scope-key collision tests](<https://github.com/mem0ai/mem0/blob/0724291bd864cf807e88ee8981c8226644e8fb42/tests/memory/test_session_scope.py>); [Apache-2.0 at that commit](<https://github.com/mem0ai/mem0/blob/0724291bd864cf807e88ee8981c8226644e8fb42/LICENSE>).

- **Gitleaks**: [`Finding.Redact`](<https://github.com/gitleaks/gitleaks/blob/b58d3f102cf3a2c84cb7f923d05c25c9b1aed84b/report/finding.go>) sanitizes structured fields together, commit `b58d3f102cf3a2c84cb7f923d05c25c9b1aed84b` ([MIT](<https://github.com/gitleaks/gitleaks/blob/b58d3f102cf3a2c84cb7f923d05c25c9b1aed84b/LICENSE>)).
- **Secretlint**: [message and structured-data masking](<https://github.com/secretlint/secretlint/blob/97eb5fb97ec47a64d49e8843b7727b280221d53f/packages/%40secretlint/core/src/messages/filter-mask-secrets.ts>), commit `97eb5fb97ec47a64d49e8843b7727b280221d53f` ([MIT](<https://github.com/secretlint/secretlint/blob/97eb5fb97ec47a64d49e8843b7727b280221d53f/LICENSE>)).

Vector stores, external services, model-generated memories, multi-tenant cursors and cross-workspace retrieval were not adopted. This plugin remains plain JavaScript with zero runtime dependencies and the same license. Source inspection does not mean the third-party projects were executed or that all their security paths were endorsed.

### License

[CC BY-NC-SA 4.0](<LICENSE>): read it, use it, modify it, share it non-commercially — with attribution, adaptations under the same license, and **no commercial use**. Commercial use requires a separate license.

Attribution is in [NOTICE](<NOTICE>). An official Simplified Chinese translation is in [LICENSE.zh](<LICENSE.zh>) for readability; the English [LICENSE](<LICENSE>) governs.
