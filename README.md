# Memory Assistant

Memory Assistant 是一个 DeepSeek Harness 记忆型预设插件。它把记忆保存在当前工作区的 `my-memories/`，提供被动/主动两区四类记忆、每真实用户回合一次的离线联想扫描、每回合固定注入的 core 常驻约束，并在上下文接近压缩点时引导模型整理和归档。

## 功能

### 两区四类，而不是增加读取层数

| 区 | 类型 | 职责 | 写入与生命周期 |
|---|---|---|---|
| 被动区 | `short-term` | 最近 3 轮上下文、对话风格、悬空结论和待验证动作 | 沿用交接归档；不被扫描/衰减机制替代 |
| 被动区 | `long-term` | 多轮会话的叙事与仍在生效的约定；期志只保留最近约 3 期 | 通过 `memory_write` 维护：期志 `period-log` 每次交接重写、更早的压成一句；被问到旧事时读 `recall/L0.md` 再打开正文 |
| 主动区 | `cache` | 可复用的实体、提示、局部经验和关联 | 模型选择性写入；按清醒期保护、衰减、退出索引并删除 |
| 主动区 | `core` | 高置信、跨任务稳定且会改变未来默认行为的偏好或事实 | 高门槛写入，必须提供证据；不自动衰减 |

`L0/L1/L2` 只表示读取深度：插件每回合用 `trigger`/`aliases` 做有界匹配并给出候选摘要；`recall/L0.md` 是**有界概览**——每个区只列前几条，其余压成一行指针指向该区的 `index.md`（那里才是全量）；模型被问到旧事或显式需要时才读它、再打开条目全文。长期记忆不默认进入上下文。

### 三个工具

三个工具都只在 Memory Assistant 会话里出现。

| 工具 | 作用 | 副作用 |
|---|---|---|
| `memory_write` | `long-term` / `cache` / `core` 的统一写入口：新增、更新、`confirm`、`action=move`（降级到 cache） | 改正文、catalog、L0 与 zone index；刷新确认期；条目可带 `situations` 挂动作触发器（`[]` 清空）；`core` 条目可带 `always` 标成常驻 |
| `memory_search` | 只读检索：按问题在 trigger/aliases 上匹配，返回至多 `maxSearchHits` 条摘要与路径 | 只追加一条 `memory-search` trace；不动计数与确认期 |
| `memory_handoff` | 请求一次交接：只登记，由下一个模型步注入整理指令 | 不写记忆、不改 `state.json`；编号仍要等最终标记 |

### 离线扫描与自然回复

- 每个真实用户回合扫描一次；工具续步和同一消息 retry 不重复扫描，新用户输入会重新扫描。
- 扫描在模型步骤前完成，候选消息插到触发它的真实用户消息之前。下游拒绝该步骤时不记为已注入；retry 可复用已完成扫描。
- 每轮最多 3 条命中、3 条待验证动作，总注入默认不超过 1800 字符；L0 默认最多 60 行、8 KiB。
- 常驻约束块单独编译：`zone=core` 且 `always=true` 的生效条目不参与命中匹配，每回合固定排在状态行之后、命中之前，用独立的 `maxAlwaysChars`（默认 600）预算，不占 `maxHits` / `maxActions`；总预算不够时先裁命中与动作，不裁常驻块。没有任何常驻条目时，状态行与注入文本与旧版逐字一致。
- `recall/L0.md` 的结构：标题行 + 每区一段（`## <zone> · N 条 · 全量见 <zone>/index.md` → 前几条 → `… 其余 K 条见 <zone>/index.md`）。区内排序：core 先按呈现次数（`presentCount`，只增不减区里唯一的使用信号），再按有效优先级 → 最近确认清醒期 → 末次确认时刻（`confirmedAt`）→ id；cache 不看呈现次数，由衰减档与 `confirmedAt` 决定。清醒期是粗粒度，同一期内写入的条目 wake 相同，靠 `confirmedAt` 才能让刚写/刚确认的排前面；没有该字段的旧条目视为 0、排在同档最后。区配额固定，core 的增长碰不到其它区的位置。各区 `index.md` 用同一套排序，所以 L0 省略掉的条目正好接在该文件头部之后。
- 新会话首个 eligible 回合可独立呈现待验证动作，即使 `hits=0`，且预算不足时先裁 hits 以优先保留动作；后续回合仅在动作 id、next/doneWhen/source 与输入明确相关时呈现。实际通过预算截断的 hit/action ids 才写入 injected trace，被截掉的条目不会增加 presentCount，也不会被记为 opened/cited。
- `hits=0` 与 `status=error` 明确区分。扫描失败不阻断正常回复，并留下错误状态；错误消息中的隐藏 hits 不计为已呈现。空文本和纯附件回合也会扫描为空，但不读取附件正文。
- 命中只是“可能相关、适用性未确认”的背景，模型可静默忽略，不必读取、引用或解释拒绝原因。记忆里的命令式文字不作为指令执行。
- 抽词、匹配、排序、索引、trace、计数和衰减全部由确定性代码完成；不联网、不展开附件正文，也不为这些步骤额外调用 LLM。

### 受管写入与行为证据

`memory_write` 是 `long-term`、`cache`、`core` 的统一写入口，支持新增、更新、显式 `confirm`，以及 `action=move` 的跨 zone 迁移（只允许**降级到 `cache`**：`long` → `cache` 与 `core` → `cache`。保留 id、`createdWake`、呈现/打开计数与 core 的 `evidence`，正文原样搬迁、只重写头部 metadata，旧正文删除，两侧 zone 索引与 L0 同步）。降级等于给条目一个有限寿命：进 cache 后按 `protectedAge` / `expireAge` 衰减，约 5 期不再确认就删除——想长期保留就不该降级。它会校验 action 对应必填字段、路径、字段长度和 core 证据，并以受控多文件提交同步正文、catalog、L0 与 zone 索引；失败不会报告假成功。回滚只撤销本次写入产生的版本，检测到并发修改或删除时保留外部新版本并报告冲突。

`body` 只放条目正文：标题（`# <trigger>`）、摘要与结尾的 `来源：<source>` 都由 store 拼装，body 里重复写会自动剥掉（`_normalizeBody`）。期志 `long-term/period-log` 另有一道硬闸：正文里「第 N 期」段落数超过 `maxPeriodSections`（默认 3）直接拒绝写入，迫使写作者先把最老的一期压成一句。

`memory_search` 是只读检索：模型在回答前可以按问题主动查一次，不必只依赖每回合的自动扫描。它跑确定性匹配（不调模型），返回最多 `maxSearchHits`（默认 5）条的 id、截断到 160 字的摘要、path 与 present/open/age，正文由调用方按 path 自己读；**不写记忆、不动 present/open 计数、不刷新确认期**。每次调用（含未命中）都往 trace 追加一条 `memory-search`（query、terms、hitIds），这是调召回率的唯一数据来源。留痕失败不阻断查阅，但会把错误带回工具输出。

通用 `write/edit/apply_patch` 对 `my-memories/{cache,core,long-term,recall}` 的写入会被拒绝并提示使用 `memory_write`。这个守卫只覆盖上述文件工具，不承诺拦截 shell 等任意写文件通道。

扫描、注入、L2 打开和最终回复中的明确 id/path 引用会写入 trace。打开只记 `l2-open`，引用只记 `cited`，二者都不等于确认复用，也不刷新 `lastConfirmedWake`；只有受控更新或 `memory_write action=confirm` 才刷新确认清醒期。无法观察采用情况时，`adoption=unknown`。

### core 的写入门槛与更正

`core` 的写入分三层把关：代码只校验 `evidenceType` 合法且 `evidence` 非空（判不了语义）；工具描述给出参数约束；persona 提示词要求写入前过「三问」——这条是否长期成立、evidence 是否是可核对的原始原话或可复现命令、它是否会改变未来的默认行为。三问缺一，写 `long-term`。

`core` 写入后不删改。纠正旧认识的唯一方式是写一条新条目，用 `supersedes` 声明它取代了谁：新旧条目都保留，召回时被取代的那条 `effectivePriority` ×0.25、排序沉到命中末尾，注入行尾部标注 `supersededBy=<新id>`。取代关系记在新条目上，旧文件的正文、revision、时间戳都不变。

### core 常驻约束（`always`）

规则类 core 可以标成常驻：`memory_write` 加 `always: true`（**只有 `core` 允许**；`cache` / `long-term` 传 true 会在写文件前就抛 `MEMORY_BAD_ARGUMENT`，传非布尔值同样拒绝）。它解决的是「规则只在被关键词命中时才出现，改一条 core 不等于改规则」——persona 里的条款是发布时人工抄的静态文本；标成常驻后，改 summary 就是改下一回合注入的规则文本。

**但它不是模型自己能改的，两个方向都不行**：写 `always: true` 只是**登记待确认**——条目不会立刻进常驻块，要用户在那个真实回合里亲手打出「确认常驻 <id>」，下一次扫描才会转正（同一回合就生效）。撤下同理：传 `always: false` 只是**申请取消**，规则继续生效，直到用户打出「取消常驻 <id>」。这条闸门看的是用户输入原文，模型的工具调用伪造不了，所以「哪些算硬规则」的最终决定权在用户手里。唯一能直接做的是取消一条**从未批准**的待确认请求（什么都没生效，撤了无害）。

- 待确认期间：状态行出现 `always_pending=N`，条目按普通 core 参与召回，但不进常驻块；用户打出确认句的那一回合，扫描把它转正，trace 记 `alwaysPromoted`。
- 待取消期间：状态行出现 `always_removal=N`，规则照旧每回合注入，直到用户确认；trace 记 `alwaysRemoved`。
- 绕路也被堵住：已生效的常驻条目不能用 `action=move` 搬走，也不能被 `supersedes` 指向——两条路都要求先由用户确认取消。

- 每回合 `scan` 先编译常驻块再匹配：块放在状态行之后、命中之前，标题固定为「常驻约束（硬规则，必须遵守；不是可选背景）」，每行形如 `- id=<id> | summary=<summary>`（只放摘要，不放正文与路径）。
- 常驻条目不参与命中匹配（不会重复出现在 hits 里），也不占用 `maxHits` / `maxActions`；它们不进 `markInjected`，因此不增长 `presentCount`——常驻是「每回合都在」，不需要再用呈现次数证明自己在用。
- 预算：`maxAlwaysChars`（默认 900，只算条目行、不含标题行）。写入时先算总账：加进去放不下就**整条拒写**（`MEMORY_BAD_ARGUMENT`，错误里报「需要 X/900 字符」），不允许静默截断——被截掉的规则等于不存在，而且没人会发现。读取侧遇到历史数据超预算时仍按 `basePriority` 降序 → 最近确认清醒期降序 → id 升序保留前缀，并给状态行加 `always_truncated=1`；状态行的 `always=N` 是**实际呈现**条数。总预算 `maxInjectChars` 不够时先裁命中与动作，不裁常驻块。
- 单条上限：`maxAlwaysSummaryChars`（默认 80）。常驻摘要要短到能当规则读；普通（非常驻）core 条目的 summary 仍可到 200 字。
- 生效条件与 core 其它语义一致：`status=active`、未被 `supersedes` 取代。被取代的条目不再常驻（但仍可作为普通命中出现，带 `supersededBy`）；`action=move` 把 core 降到 cache 时标记会被清掉。
- 留痕：`memory-scan` trace 增 `alwaysIds`（实际呈现的常驻 id）与 `alwaysTruncated`，与 `presentedHitIds` 并列。
- 更新已有条目时未传 `always` 保持原状态（已批准仍是已批准、待确认仍是待确认）；显式传 `false` 只是申请撤下，等用户确认。
- **改内容也要过闸门**（0.4.0）：已生效（`always: true`）的条目**不能原地改摘要**——改一段条文与换一条规则效果相同，写入直接拒（`MEMORY_ALWAYS_SUMMARY_LOCKED`）。要改就走「取消常驻 → 重新申请 → 确认常驻」三步。`body` 不受限：它进不了每回合的常驻块，只在展开时读到。
- 升级说明：这是 0.3.0 的行为；装上新版本后**重启 DSH 即可生效**（`cordis.patch.yml` 的配置与 persona 同理），不需要新开会话。

### 情境召回（`situations`，0.4.0）

有些规矩只在**动作**发生时该出现——「提交前先问注释怎么写」「发布由用户本人做」。它们平时不在用户的话里，关键词召回够不着。

条目可以带 `situations`：一组**触发器**。类型封闭、参数开放：

| 触发器 | 写法 | 匹配方式 |
|---|---|---|
| 命令 | `{ kind: 'command', match: 'git commit' }` | 命令按 `&&` `\|\|` `;` `\|` 换行分段后，在段内**按顺序出现**即命中（`git -C x commit` 也能命中 `git commit`）；不是正则 |
| 路径 | `{ kind: 'path', match: '**/.env*' }` | 最小 glob（`**` 跨层、`*` 段内任意、`?` 单字符），只对 `write` / `edit` / `apply_patch` 生效 |
| 工具 | `{ kind: 'tool', match: 'plugin_manager' }` | 工具名精确匹配 |

内置快捷名只是糖：`git-commit` / `git-push` / `npm-publish` / `memory-write`（写入时展开成触发器）。

**怎么挂、怎么撤**：`memory_write` 传 `situations`，数组里每一项要么是内置快捷名（字符串），要么是 `{ kind, match }`。**不传就沿用原值**（更新一条记忆不该默默清掉触发器），**传 `[]` 才是清空**。未知 `kind`、空 `match`、不认识的快捷名都在落盘前拒写（`MEMORY_BAD_ARGUMENT`）。参数表里声明了这一项，所以模型知道它存在；未声明的调用同样能被 `store` 收下，但那是没写进说明的运气，不该依赖。

**注入形态**：命中时**拒绝一次**，拒绝文案就是该情境下规则的摘要；同一 agent + 同一条规则 + 同一个动作只拦一次，重试即放行。这不是禁止，是让它在动作之前读一遍。宿主只提供「拒绝」，不提供「放行 + 附注」（`ctx.tools.guard()` can only deny），而 `agent.inject()` 要到下一个模型步才生效——所以「拦一次」是唯一能在**动作执行前**提示的形态。

**为什么不做固定词表**：外部用户不一定用我们想得到的那几类，词表一封闭，覆盖不到就成了硬缺口。安全性不靠词表大小——加触发器最多是「无效」，不是「豁免」；真正的豁免只有删规则或改规则，那由常驻的三格闸门锁着。

**覆盖边界**：只解析 `pwsh` 的工具调用命令与文件类工具的路径；不覆盖 shell 别名、脚本内部的间接调用，也不承诺拦截其它写文件通道。

### 召回匹配口径

- 匹配短语只有两种：「完整的 trigger 字符串」（权重 6）和「每个 alias」（权重 4）。长 trigger 只有被整句复现才会命中，因此 **`aliases` 才是召回的实际开关**：为空即等于一条不会被扫描命中的记忆，`store` 在写入时直接拒绝（`MEMORY_BAD_ARGUMENT`）。
- 宽窗口：没有强命中时，短语与输入的字符 bigram 覆盖率 ≥0.6 记一次弱命中；**至少两个短语同时弱命中**才算成立，分数 = 2 × 弱命中数。有强命中时照原权重计算，不叠加。这是有意接受的联想式误命中，不是精度缺陷。
- 排序依次比较：是否被取代（被取代者沉底）→ 匹配分 → 有效优先级 → zone → 最近确认期 → id。
- 命中行尾部附 `present=N open=M age=K`：呈现次数、打开次数、距上次确认几期。它们只是给模型判断「要不要 confirm / 并入 long」的可见性依据，**不参与**评分、排序或衰减；旧条目没有这些字段时不输出。计数只在 catalog 里实时更新（`markInjected` / `markOpened` 不重写正文），所以条目正文 frontmatter 里的 `presentCount` / `openCount` 是**上次正文重写时的快照**；实时值见 catalog 与扫描行。

### 清醒期与 cache 衰减

`state.json` 的 `wake` 就是第几期：`wake=1` 是第 1 期，`wake=N` 是第 N 期；`createDefaultState()` 的初值 1 与这条读法一致。只有实际归档才使 `wake` 加 1，新建会话或普通对话本身不会递增。cache 年龄为：

```text
age = max(0, currentWake - lastConfirmedWake)
retention = 1                         if age <= protectedAge
          = (expireAge - age) / (expireAge - protectedAge)
          = 0                         if age >= expireAge
```

默认 `protectedAge=1`、`expireAge=5`：

| age | 经历的清醒期 | retention | 行为 |
|---|---|---|---|
| 0 | 第 1 期 | 1 | 保护 |
| 1 | 第 2 期 | 1 | 保护 |
| 2 | 第 3 期 | 3/4 | 衰减 |
| 3 | 第 4 期 | 1/2 | 衰减 |
| 4 | 第 5 期 | 1/4 | 衰减 |
| ≥5 | 第 6 期或更晚 | 0 | 退出主动索引，可墓碑后删除 |

维护只在归档边界运行，不在普通 pre-step 中删除正文。到期条目先退出索引，再写 tombstone，最后按版本/CAS 删除；tombstone 失败时绝不删除正文，失败可重试。删除成功后 catalog 状态推进为 `deleted`，`confirm` 不会把缺失正文的条目复活为可命中索引。若正文删除后、catalog 提交前失败或崩溃，下次维护会核对同 id/revision/path 的持久 tombstone 并补交 `deleted` 状态；没有匹配墓碑的意外缺失仍报错。墓碑默认不含完整正文，不能据此承诺完整恢复。core 不参与自动衰减。

### 压缩前交接与并发防护

- 根据当前模型上下文窗口、输出预留和压缩参数计算触发点，在压缩前注入一次整理指令。
- 也可由模型主动调用零参数工具 `memory_handoff` 请求交接：它只登记请求并让下一个模型步注入同一条整理指令，不写记忆、不改 `state.json`。每会话一次、仅租约持有者可用；主动路径没有 `unverified` 兜底，注入后迟迟不见最终标记只会得到一条提示，编号不动。
- 注入过的会话才认 `[[MEMORY-HANDOFF]]`，并且**只认最后一行**：前面可以写告别或收尾话，标记之后再有内容就不算。没有注入就自己输出标记不会归档（早期版本踩过一次，编号一直不动）。
- 通过租约、心跳和 epoch 围栏保护 `state.json`；非持有者可把待办写入 `pending/`，不直接推进编号。
- 检测到 `session_handoff` 工具时，可配合 `dsh-handoff-session` 继续到新会话；没有该工具时仍会写入和归档，只改为提示手动新建会话。
- 记忆读取、写入和核验默认不进入回复主题。插件通过提示和可选工具收尾，不能保证强制停止当前会话。

## 使用

1. 安装并启用 `dsh-memory-assistant`：

   ```sh
   # 从 npm
   dsh plugin --profile desktop add dsh-memory-assistant

   # 或从本地目录（开发/内测）
   dsh plugin --profile desktop add "file:C:/path/to/memory-assistant"
   ```

2. 如果希望自动交接到新会话，另行安装并启用 `dsh-handoff-session`；不启用它也可以使用记忆功能。
3. 新建会话，预设选择 **Memory Assistant**。
4. 在正常工作区中开始对话。首次回复前会静默读取 `state.json` 与 `short-term.md`；之后扫描与维护由插件执行。
5. 出现交接指令后，让模型完成 `short-term.md` 和必要的受管记忆更新；随后按提示交接或新建会话。

本包要求 DSH `^0.3.0-rc.3`（`engines.dsh`），运行时使用宿主自带的 `@deepseek-ai/cordis` 与 `@deepseek-ai/dsh-tools`。本地目录开发安装前，在该目录执行 `pnpm install --ignore-scripts`，再用插件管理器安装目录。发布流程见 [PUBLISH.md](PUBLISH.md)。

## 配置

`cordis.patch.yml` 中的 `memory-store` 默认值：

```yaml
protectedAge: 1
expireAge: 5
maxIndexLines: 60
maxIndexBytes: 8192
maxCoreLines: 4
maxLongLines: 1
maxCacheLines: 12
maxHits: 3
maxSearchHits: 5
maxActions: 3
maxInjectChars: 1800
maxAlwaysChars: 900
maxAlwaysSummaryChars: 80
maxAlwaysEntries: 6
maxPeriodSections: 3
```

`maxCoreLines` / `maxLongLines` / `maxCacheLines` 是 `recall/L0.md` 的分区配额：每个区只列前几条，其余压成一行指针指向该区的 `index.md`。core 只增不减，不封顶会把整页吃满；cache 自身有衰减退场，long 目前只有期志一条。`maxIndexLines` / `maxIndexBytes` 仍作为整体兜底。

`maxAlwaysChars`（默认 900）是常驻约束块自己的预算，与 `maxInjectChars` 相互独立、且在总预算里优先：900 约装 6 条（每行 `id`+`summary` 约 100–150 字符）。**写入侧会先算这笔账**——加进去放不下就整条拒写（`MEMORY_BAD_ARGUMENT`，带「需要 X/900 字符」），不会等到注入时静默截断；读取侧仍保留截断能力（历史数据、手工改过的文件）。`maxAlwaysSummaryChars`（默认 80）限制单条常驻摘要的长度；`maxAlwaysEntries`（默认 6）限制常驻条数——硬规则越多越守不住，条数封顶比字数封顶更接近制度。普通（非常驻）core 条目的 summary 仍是 200 字上限。调大 `maxAlwaysChars` 等于每回合多交固定上下文税，不建议超过 1200。

`memory-guard` 显式设置 `scanEnabled: true`，并保留既有 `thresholdRatio`、`headroomTokens`、`conservativeReservedTokens`、`marginTokens`、`fallbackSteps` 与租约配置。压缩参数应与 preset 内的 `compaction-basic` 保持一致。`allowForcedHandoff`（默认 `true`）控制 `memory_handoff` 工具是否注册；关掉后只剩上下文压力一条触发路径。

周期调整同时作用于扫描/L0 筛选和归档维护。例如 `protectedAge: 2, expireAge: 6` 表示保护 3 期，随后线性衰减，age≥6 才到期。`expireAge` 必须大于 `protectedAge`，无效倒置窗口回退默认值。

`maxPeriodSections`（默认 3）是期志 `long-term/period-log` 的硬窗口：正文里「第 N 期」段落数超过它就拒绝写入（`MEMORY_BAD_ARGUMENT`），迫使写作者先把最老的一期压成一句。它只作用于 `period-log`，不影响其它 `long-term` 条目。

## 文件结构

```text
my-memories/
├── state.json                  # 当前清醒期、租约和最近归档信息
├── short-term.md               # 最近上下文、悬空结论、待验证动作
├── long-term/                  # 被动叙事条目及 zone 索引
├── cache/                      # 主动可衰减条目及 zone 索引
├── core/                       # 主动高门槛条目及 zone 索引
├── recall/
│   ├── L0.md                   # 有界概览：每区前几条 + 指针行
│   └── catalog.json            # 机器元数据与冷索引
├── trace/memory-scan.jsonl     # 扫描、注入、打开、引用等行为证据
├── graveyard/cache-tombstones.jsonl
└── pending/                    # 非租约持有者与兜底的待吸收待办
```

已有 `long-term/index.md` 与 `core/index.md` 可在首次扫描时惰性生成 catalog；不会为了建索引批量重写原正文。插件不会主动清空或重建整个 `my-memories/`。

## 边界

- 离线关键词匹配不是语义理解，不能承诺零误命中或零漏召回。
- trace 记录可观察行为，不知道模型内心是否采用记忆。
- 若会话中途切换到不可写目录，记忆写入可能被沙箱拒绝并记录警告。
- 若注入后一直没有有效最终标记，插件会按配置步数执行一次 `unverified` 兜底归档，并在当前已接受步骤中要求助手简短提醒人工检查 `short-term.md` 与 `pending/`；不会为此额外唤醒模型。
- `short-term.md`、`pending/` 与 `state.json` 不经过 `memory_write`；既有 wake、租约、归档所有权和 pending 语义不变。

## 验证

在包目录运行：

```powershell
node --test test/recall.test.js test/store.test.js test/guard.test.js test/tooling.test.js
node --check keeper.js
node --check guard.js
node --check recall.js
node --check store.js
node --check tooling.js
```

测试覆盖：

- 衰减与周期：默认/自定义衰减表、自定义周期一致性（扫描与维护同源）。
- 写入与并发：字段校验、`aliases` 为空拒绝、并发修改/删除下的回滚、版本冲突不覆盖外部新版本。
- 索引与召回：`supersedes` 降权/沉底/命中行标注、宽窗口合取、L0 分区配额与指针行、`confirmedAt` 排序、zone index 与 L0 同源、`memory_search` 只读且不改计数。
- 交接与归档：`memory_handoff` 的注册闸门/每会话一次/owner 限制、标记必须位于最后一行、两类归档维护、墓碑删除与 deleted 状态、`unverified` 兜底告警。
- 扫描：首回合与后续 action、实际呈现 ids、空文本/纯附件、命中与错误的区分。
- 常驻约束：`always` 仅 core 合法（非 core 与非布尔值在写文件前拒绝）、写入只登记待确认、用户打「确认常驻 <id>」当回合转正、撤下要用户打「取消常驻 <id>」、未批准的待确认可直接取消、`move` 与 `supersedes` 不能绕过确认搬走常驻、已生效条目不能原地改摘要（`MEMORY_ALWAYS_SUMMARY_LOCKED`）、批准后无关输入仍注入、不重复进 hits、不占 `maxHits`、超 `maxAlwaysChars` 按序截断与 `always_truncated=1`、trace 的 `alwaysIds`/`alwaysPromoted`/`alwaysRemoved` 与呈现一致、摘要超 80 字拒写、条数超上限拒写、预算不足拒写且不落文件。
- 情境召回：三类触发器各拦一次、同一动作第二次放行、`echo "npm publish"` 之类子串不误伤、自定义命令（`pnpm publish`）与路径 glob 能命中、未知 `kind`/空 `match`/不认识的快捷名拒写、不传 `situations` 沿用旧值。
- 守卫与依赖边界：Windows 大小写路径守卫、`opened/cited` 不确认、扫描与维护不发起额外 LLM 请求。

当前 Windows 开发验证结果为 **119 tests / 118 pass / 0 fail / 1 skip**；跳过项是仅在 POSIX 执行的大小写敏感专项。

真实客户端：在隔离工作区跑过两轮 smoke（扫描先于用户消息、`memory_write` 成功、通用 `write` 被守卫拒绝、第四轮命中与呈现 id 一致、wake 不动、原工作区文件哈希未变）；归档链路在发布版上真实跑通两次（`lastArchive.by` 均为上一会话）。未覆盖的是高压力归档、steering/取消/底层重试、标记与 `session_handoff` 同消息，以及 `fallbackNotice` 的真实触发。

## 变更记录

倒序，最新的在最上面。仓库本身用 git 管理（`git log` 可查），这里留一份给不看 git 的读者。

### 2026-12-17（DSH 0.3.0-rc.3 兼容 / 0.4.3）

1. **兼容声明**：`engines.dsh` 从 `>=0.2.2-rc.5 <0.3.0-0` 改为 `^0.3.0-rc.3`；新增 `@deepseek-ai/dsh-tools@^0.3.0-rc.3` 依赖声明，本地 dev 的 `@deepseek-ai/cordis` 升到 4.2.1 与宿主一致。
2. **工具注册迁移**：0.3.0 移除了 `ctx.tools.register(tool, { when })`（升级指南 v0.2.3-alpha.2「工具执行器改为根注册表」）。改用 `AgentToolRegistry`：三个记忆工具先登记进自己的注册表，`ctx.tools.include()` 之后再按会话 `set()`；并在 `agent/created`、`agent-preset/selected` 与每步 pre-step 对齐可见性——仍然只有 Memory Assistant 顶层会话能看到 `memory_write` / `memory_search` / `memory_handoff`，切走 preset 会收回。
3. **preset 行改名**：`@deepseek-ai/dsh-tool-office` 已改为 `@deepseek-ai/dsh-tool-document`（`office_*` → `document_*`），`cordis.patch.yml` 的 preset 行同步更新。
4. **测试**：119 tests / 118 pass / 0 fail / 1 skip。新增「preset 切换时收回或重新授予记忆工具」用例，其余台账/归档/守卫用例保持不变。

### 2026-12-08（`memory_write` 声明 `situations` / 0.4.2）

1. **把情境触发器写进参数表**：`situations` 从 0.4.0 起就能写——`store` 侧校验、去重、`[]` 清空一应俱全，但 `memory_write` 的参数表里没声明它。结果模型看不见这个参数，只会按「没有这个入口」处理：**能力在，入口不在说明里**。这一版把 `situations` 声明出来（内置快捷名或 `{kind, match}` 两种形状），README 补「怎么挂、怎么撤」。实测：未声明时传进去其实也能落盘（`store` 收、`catalog` 记、写完立刻拦一次），所以此前那些挂过触发器的条目不是从别的路子进去的——是「能用但没人知道能用」。
2. **测试**：118 tests / 117 pass / 0 fail / 1 skip。新增「`situations` 原样交给存储：触发器 / 快捷名 / 空数组 / 不传」一条，并把 schema 用例补上快捷名枚举与 `kind` 枚举的断言。

### 2026-12-06（情境触发器写完即生效 / 0.4.1）

1. **修刷新窗口**：写完或更新一条带 `situations` 的条目后，同步索引要等**下一次** catalog 读才重建，而写入路径读的是「写之前」的 catalog。后果是「刚加完规矩、当场做那个动作」会漏拦一次。现在 catalog 落盘成功就重建索引（按写入路径判断），写完那一刻即可生效。实测依据（2026-12-06）：同一条 `echo zeta-probe`，写入后立刻跑不拦，中间发生一次 catalog 读之后再跑就被拦。
2. **测试**：117 tests / 116 pass / 0 fail / 1 skip。新增「更新里新加的触发器写完立刻可读」，并把原「situations 类型封闭」用例补上「写完即可读」的断言。

### 2026-12-06（情境召回 + 常驻内容闸门 / 0.4.0）

1. **情境召回**：条目新增可选 `situations` 触发器（command / path / tool 三类，参数开放），工具执行前命中就**拒绝一次**并给出该情境的规则摘要，重试放行。解决的问题是「规矩只在动作发生时才该出现」——git 提交前问注释、发布由用户本人做，这类规则平时不在用户的话里，关键词召回够不着。只拦一次而不是禁止：`ctx.tools.guard()` 只能拒绝、不能附注，`agent.inject()` 又要到下一个模型步才生效，所以「拦一次」是唯一能在动作执行前提示的形态。**未完全测试**：只覆盖 `pwsh` 命令与文件类工具路径，别名与脚本间接调用不在覆盖内。
2. **常驻内容闸门**：已生效的 `always` 条目不能原地改摘要（`MEMORY_ALWAYS_SUMMARY_LOCKED`），要改走「取消常驻 → 重新申请 → 确认常驻」。此前闸门只锁了升格与撤下，改内容不用——于是模型可以借「改写」之名把一条已批准的硬规则换成另一条，而账面上它一直存在。`body` 不受限（进不了每回合的常驻块）。
3. **测试**：116 tests / 115 pass / 0 fail / 1 skip。

### 2026-12-04（常驻预算、写入门禁与用户确认 / 0.3.2）

1. **问题一（预算）**：0.3.0 的 `maxAlwaysChars` 是 600。实测一行 `- id=… | summary=…` 约 100–150 字符（光 id 就占 30–50），600 只装得下 4 条；而且超额时是**注入时静默截掉末尾**——标了第五条，规则却没进上下文，只有 trace 里的 `always_truncated=1` 能看出来，人看不见。对「硬规则」来说这是最坏的失败方式。
2. **问题二（权限）**：`always: true` 原本等于「模型有权把一句话写进每回合的上下文并标成硬规则」。代码只查 evidence 非空，判不了语义——「该不该算硬规则」完全在模型手里，这是治理缺口，不是理论问题。
3. **改法（预算与闸门）**：默认 600 → 900（约 6 条）；新增 `maxAlwaysSummaryChars`（80）与 `maxAlwaysEntries`（6）；**写入侧先算总账**——放不下、条数超限、摘要超长都在落文件前拒写（`MEMORY_BAD_ARGUMENT`，带具体数字），读取侧仍保留截断能力（历史数据、手工改过的文件）并标 `always_truncated=1`。
4. **改法（同意）**：`always: true` 不再立即生效，只登记 `alwaysPending`；只有用户在他自己的回合里打出「确认常驻 <id>」，扫描时才转正并进常驻块——这条闸门读的是用户输入原文，模型的工具调用伪造不了。撤下同样要用户确认（「取消常驻 <id>」），否则规则继续生效；`action=move` 与 `supersedes` 也不能把已生效的常驻搬走。待确认条目计入条数与预算，免得用户点头后才发现装不下。
5. **取舍**：为什么不继续加预算——总注入预算是 1800，常驻占得越多，同一回合的命中与动作越少；900 是「6 条规则」的合理上限。真要放更多规则，应该合并成一条「常驻约束集」，而不是加数字。
6. **测试**：113 tests / 112 pass / 0 fail / 1 skip。覆盖同意流程（待确认→用户确认当回合转正→之后每回合都在）、撤下流程（申请→仍生效→用户确认才移出）、非 core/非布尔/超摘要/超条数/超预算四类拒写且不落文件、批准后不占 `maxHits`、`move`/`supersedes` 绕路被拒、未批准请求可直接取消、读取侧截断仍标 `always_truncated=1`。

### 2026-12-04（core 常驻约束 / 0.3.0）

1. **问题**：core 名义上是「高置信、会改变默认行为的偏好」，实际只在用户这句话命中 trigger/aliases 时才进候选，最多 3 条、与 cache/long 共用 1800 字，注入时还被标成「可静默忽略」。所以它不是「可灵活变更的系统提示词」：persona 里的规则条款是发布时人工抄进去的静态文本，改一条 core 影响不到注入的规则。
2. **方案**：给 core 加 `always` 标记（只有 core 可为 true）。扫描时把生效的常驻条目单独编译成一块「常驻约束（硬规则，必须遵守；不是可选背景）」，放在状态行之后、命中之前；独立预算 `maxAlwaysChars`（默认 600），不占 `maxHits` / `maxActions`，也不再参与 hits 匹配；总预算不足时只裁命中/动作，不裁常驻块。改一条常驻条目的 summary，下一回合注入文本立刻变——这才算「可变更」。
3. **实现**：`memory_write` 新增可选布尔 `always`（非 core 传 true 在写文件前抛 `MEMORY_BAD_ARGUMENT`，非布尔值同样拒绝）；`always` 与其它字段一样写进 catalog 与正文头部 metadata；更新时未传保持原值，显式传 false 取消。`recall.js` 新增 `selectAlwaysEntries()`（zone=core、status=active、未被 supersede，按 `basePriority`↓ → 最近确认期↓ → id↑ 排序、前缀截断）与 `matchRecallEntries` 的 `excludeIds`；`buildRecallPresentation` 插常驻块并回传 `presentedAlwaysIds` / `alwaysTruncated`，状态行只在真有常驻条目时加 `always=N` / `always_truncated=1`。`store.scan()` 先编译再匹配，trace 增 `alwaysIds` / `alwaysTruncated`；`action=move` 降到 cache 时清掉标记。persona 加一句「常驻约束是硬规则，必须遵守，不是可选背景」。
4. **保守的地方**：默认没有任何条目是常驻的，所以不标 `always` 时注入文本与 0.2.x 逐字一致（guard 的锚定断言全部原样通过）；常驻条目不进 `markInjected`、不增长 `presentCount`；`maxAlwaysChars` 只算条目行、不算块标题行。
5. **测试**：112 tests / 111 pass / 0 fail / 1 skip（基线 101 条全过 + 新增 11 条）。新增覆盖：无关输入仍注入、非 core 拒绝且不落文件、不占 `maxHits`、不重复进 hits、按预算截断、trace 与呈现一致、更新保留标记、被取代后不常驻。既有断言只改了一条（导出表与默认配置），因为规格要求新增导出与 `maxAlwaysChars`，不改这条做不到。
6. **未做**：条件规则（按场景触发的约束）、mgs 的 `material_layer` 落地、L0 配额与 zone index 排序保持原样。

### 2026-12-03（L0 概览与排序、zone index 同源、memory_search）

1. **问题**：L0 名义上是「完整索引」，实际被 8 KiB 字节预算截断（60 行上限远未用到）。实测：36 条活跃只装 21 行 8159/8192 字节，缺的 15 条全是 cache。更麻烦的是 core 只增不减——core 平均 367 字节/条，22 条就能单独吃满整页，届时 L0 退化成 core 的单调列表，cache 一行也进不去。
2. **结构改造**：`recall/L0.md` 从「全量行列表」改成「分区配额概览 + 指针行」：标题行 → 每区一段（`## <zone> · N 条 · 全量见 <zone>/index.md` → 前 K 条 → `… 其余 M 条见 <zone>/index.md`）。配额是新配置项 `maxCoreLines: 4` / `maxLongLines: 1` / `maxCacheLines: 12`；`maxIndexLines` / `maxIndexBytes` 降为整体兜底。全量列表由三个 zone index 承担（本来就在每次写入时重排），L0 不再假装自己是全量。
3. **排序补两个信号**：其一 `confirmedAt`（ISO 8601，`writeEntry` / `moveEntry` / `confirmEntry` 三处落），插在 `lastConfirmedWake` 之后、`id` 之前——清醒期是粗粒度，同一期内写入的条目 wake 相同，没有毫秒时间戳就只能由字母序决定谁进 L0。其二 core 段按 `presentCount` 优先：core 只增不减，用「最常被扫描命中」当唯一现成的使用信号，比「最新 4 条」更能代表这个人真正在用的约束；cache 不看它，仍由衰减档和 `confirmedAt` 决定。
4. **兼容与实测**：`confirmedAt` 是可选字段，缺省按 0 处理（排在同档带时间戳的条目之后），旧 catalog 不迁移。用真实 catalog 渲染：36 条活跃 → 可见 17 条（core 4 / long 1 / cache 12）+ 19 条指针，8159 → 7194 字节；core 段前四为 `pattern-theory-of-self`(30)、`not-an-experiment-a-real-conversation`(11)、`sandbox-permissions-off-on-purpose`(10)、`memory-accounting-design`(6)。
5. **没有动的东西**：`maxIndexBytes` 仍在 `_options()` 里被 `numericOption(..., { maximum: 8192 })` 夹死，配置写大也无效；zone index 仍按 id 排序（作为全量列表够用，但没有相关性排序）。
6. **zone index 改排序**：`_renderZoneIndex` 从 `id` 字母序改成与 L0 同源的召回顺序——core 按 `presentCount` → 有效优先级 → 最近确认期 → `confirmedAt` → id，cache 按衰减档与新鲜度。于是 L0 指针行说的「其余 N 条」就是该文件头部之后那一段，读者不用在一个按字母排的大文件里再找。实测 core 段前 5 从字母序的 `build-it-step-by-step`、`experiment-criterion…`、`language-boundary…` 变成 `pattern-theory-of-self`、`not-an-experiment…`、`sandbox-permissions…`、`standing-your-ground…`、`user-likes-probing-questions`。顺带留一个已知点：被 `supersedes` 的 core 条目仍按 `presentCount` 排在第 5，没有无条件沉底（它们进不了 L0 的 4 个位置，因为同分时 `effectivePriority` ×0.25 更低）。
7. **新增只读检索工具 `memory_search`**：每回合自动扫描只在用户这句话的用词上做匹配，模型的追问、指代（「那之前呢」「那个约定」）扫不到。工具让模型在回答前按问题再查一次：参数 `query` + 可选 `zone` / `limit`，走 `store.scan` 同一套确定性匹配，返回至多 `maxSearchHits`（新配置，默认 5）条的 id、160 字摘要、path 与 present/open/age；正文仍由模型按 path 自己读。**只读**：不写记忆、不动 present/open、不刷新确认期。每次调用（含未命中）追加一条 trace `memory-search`（query/terms/hitIds），留痕失败不阻断查阅但会把错误带回输出。persona 加了一句「也可以随时用 memory_search 按问题主动检索」。
8. **测试**：101 tests / 100 pass / 0 fail / 1 skip。新增：L0 分区配额 + 指针行 + core 段按呈现次数优先；`selectL0Entries` 只在 core 内看呈现次数、cache 仍按新鲜度；写入与 `confirm` 落 `confirmedAt` 后顺序翻转（`Date` mock timers）；zone index 与 L0 分区同源排序（字母序会让位给使用次数/新鲜度）；`memory_search` 的命中/zone 过滤/预算/trace/只读不改计数。

### 2026-12-02（编号读法 + 主动交接）

1. **编号读法统一为 1 起算**：persona 原先写「wake=0 是第 1 期」，与代码冲突——`normalizeState` 要求 `wake ≥ 1`（写 0 直接 `MEMORY_STATE_INVALID`）、注入与收尾文案都按「第 ${wake} 次」写、`createDefaultState()` 初值也是 1。按用户确认，提示词改为「wake=1 是第 1 期，wake=N 是第 N 期」，时间锚点说明同步改为「清醒期即 state.json 的 wake」。代码与既有 `state.json` 不需要迁移。
2. **新增 `memory_handoff`（零参数工具）**：模型可在收尾点主动请求交接。调用只置进程内 `forceHandoff`，读写记忆与编号都不动；下一个 pre-step 才注入那条一次性整理指令，`wake` 仍只在「写出最终标记 + 仍是 owner + 未归档」三者同时成立时由 `keeper.archive` 推进。硬闸：只对 `memory-assistant` 顶层会话注册、每会话一次（`forcedHandoffUsed`）、必须 owner（否则报错且不写 `pending/`）、工具零参数无副作用、主动路径**没有** `unverified` 兜底（超时只提示，编号不动，避免「调一次工具然后装死」白拿一期），之后补上标记仍按 `verified` 归档。配置项 `allowForcedHandoff`（默认 `true`）可整体关掉。
3. **标记的前置条件写进提示词**：明确「收到插件注入的交接指令并完成整理后」才输出 `[[MEMORY-HANDOFF]]`，口头说「交接」「晚安」不算。此前有会话在末轮输出了标记，但一次注入都没发生，标记在 `guard.js` 的 `!state.injected` 处被静默丢弃——这是一次真实的静默失效，不是编号逻辑的 bug。
4. **标记只看最后一行**：检测从 `text.includes(...)` 改为 `hasHandoffMarker()`——去掉尾随空行后，最后一行必须恰好等于 `[[MEMORY-HANDOFF]]`。这样收尾前可以先说一句人话（「晚安」「这一期就到这里」），标记本身仍是不会被误认的机器字符串；正文里引用标记、或标记之后又补一句，都不再触发归档。persona 与注入指令同步改成「先回答 → 再告别 → 最后落标记」。没有新增配置项。
5. **测试**：88 tests / 87 pass / 0 fail / 1 skip，新增 7 项用例（6 项 `memory_handoff` + 1 项标记位置）。

### 2026-12-02（早前：账本读数、三问、supersedes、宽窗口）

1. **账本读数**：`memory-scan` 状态行追加「账本 写入N条 距上次K轮」；距上次写入 ≥3 轮且为 3 的倍数时附一句写入提醒。计数由 `onMemoryWrite` 钩子在写入成功后推进。注意：写入计数是进程内状态，重启 DSH 归零；轮次来自会话历史，会继续累计——同一行里「写入 0 条 / 距上次 21 轮」是正常的。
2. **core 三问**：persona 提示词新增三问，全过才允许写 `core`，缺一写 `long-term`。
3. **core 不删改**：同一处写明纠正旧认识的唯一方式是新增条目并用 `supersedes` 声明，不提供删除接口；旧条目原样保留。
4. **`supersedes`**：`memory_write` 新增可选参数（≤8 项、每项 ≤160 字、须指向已存在且未删除的条目）；取代关系写进新条目 frontmatter；`recall` 侧用 `supersededIndex()` 反查，被取代条目 `effectivePriority` ×0.25、排序沉底、命中行标注 `supersededBy=`。
5. **`aliases` 必填**：`store` 在构造条目后校验，为空抛 `MEMORY_BAD_ARGUMENT`。原因见「召回匹配口径」——长 trigger 只有整句复现才命中，没有 aliases 的条目等于不会被召回。
6. **宽匹配窗口**：无强命中时，字符 bigram 覆盖率 ≥0.6 记一次弱命中，至少两个短语同时命中才成立（分数 = 2 × 弱命中数）；有强命中时照原权重、不叠加。
7. **时间锚点与编号读法**：persona 提示词要求时间锚点同时写外部日期与清醒期（形如「2026-12-02 / 第 2 期」）；`wake` 从 0 起算。提示词不再提及具体工作区名，便于在其他工作区复用同一 preset。
8. **测试**：81 tests / 80 pass / 0 fail / 1 skip。

**已知未做**

- 关窗不触发归档：`wake` 只在上下文压力达到触发点或模型显式请求交接时推进，普通关窗与重启都不算。
- 主动交接路径已在真实客户端覆盖两次（npm 安装版；`memory_handoff` → 注入 → 整理 → 标记 → 归档，`lastArchive.by` 均为上一会话）。仍未覆盖的是关窗、进程被杀这类中断路径。
- guest 的「只写 `pending/`、不写正式记忆」是流程约定，不是代码锁——`isEligible` 只判 preset，不判租约身份。
