/**
 * guard.js —— 记忆交接的策略层（插件名/行 id：`memory-guard`）。
 *
 * 职责：
 * - 挂 `agent/pre-step`：按“相对压缩点”的阈值计算上下文占用；本会话是租约
 *   owner、尚未交接、且达到触发点时，替换进入该步的 messages，追加一条**一次性**
 *   交接指令（要求模型整理被动/主动记忆，并在最终回复的最后一行写 [[MEMORY-HANDOFF]]）。
 * - 挂 `session/event`：只认“纯文本的助手最终消息”（assistant/message、非
 *   interrupted、content 全是 text 块、没有任何 tool-call）**最后一行**是否为 [[MEMORY-HANDOFF]]；
 *   看到后调用 memoryKeeper.archive(...)（archive 会顺带吸收 pending/），并向该
 *   会话注入一次收尾提示。
 * - 兜底：注入后经过 N 步（默认 6）仍未出现标记 -> 以 unverified 调用 archive
 *   推进一次，并写 pending/ 记录说明未确认。
 * - 若宿主存在 session_handoff 工具，指令要求模型写完后调用它；否则要求提示
 *   用户新建会话；两者都要求在 final reply 里把 pending 的要点并入长期记忆。
 * 本文件注册唯一的 memory_write 受管入口，并在每个真实用户回合注入一次有界离线扫描状态。
 *
 * 依赖的宿主 API（逐条核对过 0.2.2-rc.5 的包源码）：
 * - `agent/pre-step` 事件：payload { agent, messages, turn, step, signal,
 *   modelSelection }，waterfall，next() -> PreStepDecision
 *   @deepseek-ai/dsh-agent src/runtime-types.ts:339-351。
 *   PreStepDecision 的合法取值只有两种：
 *     { kind: 'reject' } | { kind: 'enter', messages: UserMessage[], startsRequestSeries?: true }
 *   src/runtime-types.ts:139-146。返回 { kind:'enter', messages } 即“替换进入该步
 *   的 messages”；返回 { kind:'reject' } 中止该步（对应本轮 turn/end blocked）。
 * - `session/event` 事件：(session, event)，emit；SessionEvent 形状
 *   { type, seq, time, data, surfaceOp?, sourceEventSeqs? }
 *   @deepseek-ai/dsh-session src/types.ts:506-529。
 *   助手最终消息是 `assistant/message`，data = { turn, step, message, stream,
 *   usage?, interrupted? }，文本在 data.message.content[].type === 'text'
 *   @deepseek-ai/dsh-session src/types.ts:349-357。
 * - 助手消息：宿主每个 step 都会 append 一条 `assistant/message`
 *   （@deepseek-ai/dsh-agent-loop src/agent.ts:582-589），随后才按 content 里的
 *   `tool-call` 块决定是否继续执行工具（src/agent.ts:592-593）。因此“有工具调用
 *   的中间步”同样是 assistant/message，只看 interrupted 会把 mid-step 的标记
 *   当成最终回复；本插件额外要求 content 全是 text 块（TextBlock 定义
 *   @deepseek-ai/dsh-llm src/types.ts:69-72），且消息上不存在 toolCall 字段。
 * - Session.requestHeader() -> EpochHeader | undefined，config.maxTokens 是会话
 *   请求头里的输出预留 @deepseek-ai/dsh-session src/index.ts:1007-1017。
 * - ctx.llm.resolveModelInfo(provider, model, signal?) -> LlmResolvedModelInfo，
 *   其 defaultMaxTokens 是“适配器配置的每请求输出上限”，与 compaction-basic 的
 *   reservedCompletionTokens 同源 @deepseek-ai/dsh-llm src/index.ts:775-781、
 *   LlmResolvedModelInfo 定义 src/types.ts:453-465。
 * - 会话实际运行的 preset：agentPresets.presetForSession(session) 读
 *   `agentPreset` 投影（初始值 header.agentPreset，之后由 `agent-preset/selected`
 *   事件推进）@deepseek-ai/dsh-agent-preset-registry src/index.ts:89-91；投影与事件
 *   定义见 src/session.ts:30-31,37-46；首轮前改选事件由 select() 追加
 *   @deepseek-ai/dsh-agent-preset-registry src/index.ts:364-383。
 * - Session.header.origin（'subagent' 分类）@deepseek-ai/dsh-session src/types.ts:122。
 * - ctx.tokenMeter.contextPressure(session) -> { pressureTokens?, contextWindow? }
 *   @deepseek-ai/dsh-token-meter src/index.ts:122-128（字段在首个 usage/request
 *   context 之前缺省，必须容忍 undefined）。
 * - ctx.tools.get(name, scope?) -> ToolDefinition | undefined
 *   @deepseek-ai/dsh-tools src/index.ts:229-241。
 * - UserMessage / MessageSource 是 merge-extensible 的（插件可声明自己的
 *   source.kind）@deepseek-ai/dsh-llm src/message.ts:103-148；向会话 append
 *   user/message 时的运行时校验只要求 id 非空字符串、role 正确、source.kind 是
 *   非空字符串、content 是数组（@deepseek-ai/dsh-session src/index.ts:337-386），
 *   所以本插件用 source.kind = 'memory-guard' 的合成 user 消息，不改写用户输入。
 *
 * 触发点复算（为什么不写死 88%）：
 *   压缩由 compaction-basic 按 `min(contextWindow × thresholdRatio,
 *   contextWindow − reservedCompletionTokens − headroomTokens)` 计算阈值
 *   （@deepseek-ai/dsh-compaction-basic src/config.ts:153-194，核心在 191-194）。
 *   reservedCompletionTokens 与压缩同源：
 *     reserved = requestHeader.config.maxTokens ?? llm.resolveModelInfo(provider,
 *       model).defaultMaxTokens ?? conservativeReservedTokens
 *   （compaction-basic 的取法见 src/index.ts:65-67,337-341；resolveModelInfo 见
 *   @deepseek-ai/dsh-llm src/index.ts:775-781；defaultMaxTokens 见 src/types.ts:453-465）。
 *   本插件按同一公式复算“压缩点”，再往前留 marginTokens（默认 4096）作为交接触发：
 *     messageBudget = contextWindow − reserved
 *     pressureBudget = messageBudget − headroomTokens
 *     compactionPoint = floor(min(floor(contextWindow × thresholdRatio), pressureBudget))
 *     trigger = max(0, compactionPoint − marginTokens)
 *
 *   **不变式：触发点必须 ≤ 压缩点。** 只要 reserved 与 compaction 取到同一个值
 *   （请求头有 maxTokens，或能解析到适配器 defaultMaxTokens），本插件的触发点就
 *   严格早于压缩点 marginTokens，不会出现“压缩先把压力压回去、交接永不触发”。
 *   因此当 (provider, model) 未知或 resolveModelInfo 失败时，不能再用旧的 8192：
 *   那会远小于适配器默认（例如本机 kimi-k3.1-pro 默认 131072），触发点反而被推晚。
 *   按评审要求改用 conservativeReservedTokens（默认 32768）兜底并限频告警；该兜底
 *   若仍小于某个未知适配器默认，不变式无法保证，日志会提示调大该配置。这是当前
 *   唯一无法从源码推导的降级路径（有 provider/model 时优先走同源解析）。
 *   参数取配置值（cordis.patch.yml 里显式写出）：thresholdRatio 0.9、
 *   headroomTokens 16384、conservativeReservedTokens 32768、marginTokens 4096。
 *   注：compaction-basic 自身默认是 thresholdRatio 0.8、headroomTokens 65536
 *   （config.ts:20,75）；若 profile 不覆盖那两个默认，压缩点会比这里复算的更早，
 *   本插件的触发会显得偏晚——所以这些参数是显式配置项，便于与部署对齐。
 *   若 pressureBudget <= 0（reserved/headroom 过大），退化为只按
 *   contextWindow × thresholdRatio 计算并在日志中留下警告。
 *
 * 已知不确定点 / 降级行为：
 * - tokenMeter 在首个请求之前可能没有 pressureTokens/contextWindow：本步直接
 *   跳过判定（不猜数字）。
 * - contextPressure 读的是“最近一次已记录请求的 provider 用量”，不是估算值；
 *   长工具输出还没发出请求时可能低估压力。这是宿主指标本身的语义。
 * - 注入时机在 pre-step：该消息会作为一条真实 user/message 进入转录（surface
 *   append）。若其他 pre-step waterfall 监听器（如压缩）在本监听器之后运行，
 *   注入消息会一起进入该步；若 decision 为 reject，本步不标记“已注入”，下一步
 *   会重新判定。
 * - 一次性注入只记录在进程内（WeakMap<Agent>）。进程重启/会话恢复后，同一
 *   sessionId 的新 Agent 会重新获得一次注入机会；依据是恢复后旧 Agent 已不存在，
 *   无法可靠继承“已注入”标记。
 * - 兜底的步数按“注入步之后经过的 pre-step 次数”计，跨 turn 累计；不是按模型
 *   回复次数精确计。
 * - preset 判定是严格模式：先读 agentPresets.presetForSession(session)（异常或空
 *   就回退 header.agentPreset）；两者都拿不到时返回 false，不接管。这样未标注
 *   preset 的老会话不会被误接管，代价是它们也不会获得交接服务。
 * - 只处理顶层会话：显式跳过 session.header.origin === 'subagent' 的子会话，避免
 *   子代理抢占父会话的记忆租约（preset 会继承；宿主未要求子代理参与交接）。
 * - keeper 的写入可能被沙箱拒绝（read-only 模式）：本文件捕获并只记警告，
 *   绝不回退到 node:fs 直接写（绕过沙箱会破坏宿主的安全边界）。
 * - session/event 回调发生在 Session.append 的发布临界区内，此时再 append/
 *   inject 会因重入被拒（@deepseek-ai/dsh-session src/index.ts:952-964）；
 *   因此标记后的归档与收尾注入都在 queueMicrotask 中执行；并且 handler 会先同步
 *   置 `archiveInFlight`，防止归档 await 期间的下一次 pre-step 重新抢租约。
 * - pending 吸收由 keeper.archive 完成；吸收失败只影响待办文件（保留原文件 +
 *   warn），不影响已经推进的 wake；下一次归档会凭 short-term.md 里的吸收标记
 *   跳过重复追加、只重试删除。
 * - agent/disposed 时会调用 memoryKeeper.release 释放租约，避免会话关掉后下一个
 *   会话被挡成 guest 直到 10 分钟心跳过期。
 */

import { randomUUID } from 'node:crypto'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { buildRecallPresentation, normalizeRecallText } from './recall.js'
import { canonicalToolPath, createHandoffTool, createMemorySearchTool, createMemoryWriteTool, installManagedWriteGuard } from './tooling.js'

/** 插件名（loader 诊断用）。 */
export const name = 'memory-guard'

/** 守卫要求注入的宿主服务；llm 用来与压缩同源解析 reserved，agentPresets 用来判定会话实际 preset。 */
export const inject = ['memoryKeeper', 'memoryStore', 'tokenMeter', 'tools', 'fs', 'llm', 'agentPresets', 'workingDirectory', 'agents']

/** 一次性交接指令的标记。 */
const HANDOFF_MARKER = '[[MEMORY-HANDOFF]]'

/** 默认参数；cordis.patch.yml 会显式写出同样的值，便于审阅。 */
const DEFAULT_OPTIONS = {
  presetId: 'memory-assistant',
  thresholdRatio: 0.9,
  headroomTokens: 16384,
  // 仅当 (provider, model) 未知或 resolveModelInfo 失败时使用；有模型信息时一律用
  // 适配器 defaultMaxTokens，与 compaction-basic 同源（见文件头不变式）。
  conservativeReservedTokens: 131072,
  marginTokens: 4096,
  fallbackSteps: 6,
  renewIntervalMs: 60_000,
  leasePollMs: 60_000,
  scanEnabled: true,
  // 主动交接（memory_handoff）：关掉后工具不注册，pressure 路径不受影响。
  allowForcedHandoff: true,
}

/** @param {unknown} value */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/** 数值参数收敛：非有限值/越界时回落默认值。 */
function numberOption(source, key, fallback, minimum) {
  const value = isRecord(source) ? source[key] : undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) return fallback
  return value
}

/** 归一化插件配置。 */
function resolveOptions(config) {
  const source = isRecord(config) ? config : {}
  const ratio = numberOption(source, 'thresholdRatio', DEFAULT_OPTIONS.thresholdRatio, 0.01)
  return {
    presetId: isNonEmptyString(source.presetId) ? source.presetId : DEFAULT_OPTIONS.presetId,
    thresholdRatio: Math.min(ratio, 1),
    headroomTokens: Math.floor(numberOption(source, 'headroomTokens', DEFAULT_OPTIONS.headroomTokens, 0)),
    conservativeReservedTokens: Math.floor(numberOption(source, 'conservativeReservedTokens', DEFAULT_OPTIONS.conservativeReservedTokens, 1)),
    marginTokens: Math.floor(numberOption(source, 'marginTokens', DEFAULT_OPTIONS.marginTokens, 0)),
    fallbackSteps: Math.max(1, Math.floor(numberOption(source, 'fallbackSteps', DEFAULT_OPTIONS.fallbackSteps, 1))),
    renewIntervalMs: Math.floor(numberOption(source, 'renewIntervalMs', DEFAULT_OPTIONS.renewIntervalMs, 0)),
    leasePollMs: Math.floor(numberOption(source, 'leasePollMs', DEFAULT_OPTIONS.leasePollMs, 0)),
    scanEnabled: isRecord(source) && typeof source.scanEnabled === 'boolean' ? source.scanEnabled : DEFAULT_OPTIONS.scanEnabled,
    allowForcedHandoff: isRecord(source) && typeof source.allowForcedHandoff === 'boolean'
      ? source.allowForcedHandoff
      : DEFAULT_OPTIONS.allowForcedHandoff,
  }
}

/** 合成一条 user 消息（source.kind 是插件自声明的 merge-extensible 值）。 */
function createGuardMessage(text, kind = 'memory-guard') {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  }
}

/** 领取批次里最新的真实用户文本；插件/runtime 消息不会触发扫描。 */
function latestHumanInput(messages) {
  if (!Array.isArray(messages)) return undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!isRecord(message) || message.role !== 'user' || message.source?.kind !== 'user') continue
    if (!isNonEmptyString(message.id)) continue
    // 空文本/纯附件也构成真实用户回合；扫描输入为空，不展开附件正文。
    return { message, input: messageText(message).trim() }
  }
  return undefined
}

/** 只读取 text 块；附件正文不会因此被自动展开。 */
function messageText(message) {
  if (!isRecord(message) || !Array.isArray(message.content)) return ''
  return message.content
    .filter(block => isRecord(block) && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** 把扫描结果放在触发它的真实用户消息之前；找不到锚点则不冒充已注入。 */
function insertRecallMessage(messages, messageId, text) {
  const index = messages.findIndex(message => isRecord(message) && message.id === messageId)
  if (index < 0) return undefined
  const next = [...messages]
  next.splice(index, 0, createGuardMessage(text, 'memory-scan'))
  return next
}

/** 扫描异常与零命中分开；trace 自身失败时也不能阻断用户请求。 */
function scanFailure(error) {
  return {
    status: 'error',
    scanId: randomUUID(),
    terms: [],
    hits: [],
    actions: [],
    error: 'MEMORY_SCAN_FAILED',
    cause: String(error),
  }
}

/** 从 assistant/message 的 content 中提取可见文本。 */
function assistantText(message) {
  if (!isRecord(message) || !Array.isArray(message.content)) return ''
  let text = ''
  for (const block of message.content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') text += block.text
  }
  return text
}

/**
 * 只认「最后一行」的交接标记。
 *
 * 前面可以写一句告别或收尾话（模型被要求先回答用户、再说人话、最后落标记），
 * 但标记必须是整条消息去掉尾随空行后的最后一行；标记之后再有任何内容都不算。
 * 这样既不必为了人味儿改标记本身，也不会因为正文里引用了这个标记就被误判。
 */
function hasHandoffMarker(text) {
  if (typeof text !== 'string' || text === '') return false
  const lines = text.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (line === '') continue
    return line === HANDOFF_MARKER
  }
  return false
}

/** 在回复文本中查找有边界的显式 id/path；路径前的目录分隔符允许存在。 */
function hasExplicitReference(text, value) {
  const needle = normalizeRecallText(value)
  if (!text || !needle) return false
  let offset = 0
  while (offset <= text.length - needle.length) {
    const index = text.indexOf(needle, offset)
    if (index < 0) return false
    const before = index > 0 ? text[index - 1] : ''
    const afterIndex = index + needle.length
    const after = afterIndex < text.length ? text[afterIndex] : ''
    // 允许 my-memories/<path> 与绝对路径，但不接受其它标识符/路径的片段。
    const beforeBlocked = /[a-z0-9_-]/.test(before)
    const following = afterIndex + 1 < text.length ? text[afterIndex + 1] : ''
    // 句末 ASCII 句号可接受；.bak、.md 等扩展/后缀仍视为路径片段。
    const afterBlocked = /[a-z0-9_/-]/.test(after) || (after === '.' && /[a-z0-9_-]/.test(following))
    if (!beforeBlocked && !afterBlocked) return true
    offset = index + 1
  }
  return false
}

/** 只把最终回复里实际出现的候选 id/path 记为引用证据。 */
function citedRecallIds(text, hits) {
  const normalized = normalizeRecallText(text)
  if (!normalized || !Array.isArray(hits)) return []
  return hits
    .filter(hit => isRecord(hit) && isNonEmptyString(hit.id))
    .filter(hit => hasExplicitReference(normalized, hit.id) || hasExplicitReference(normalized, hit.path))
    .map(hit => hit.id)
}

/** 引用只写 trace；不得在这里调用 confirmEntry 或刷新 lastConfirmedWake。 */
function observeCitations(ctx, agent, state, event, text) {
  if (state.lastRecallHits.length === 0 || state.lastCitationSeq === event.seq) return
  state.lastCitationSeq = event.seq
  const ids = citedRecallIds(text, state.lastRecallHits)
  if (ids.length === 0) return
  // session/event 的发布临界区内不做存储 IO；失败只告警，不影响已提交回复。
  queueMicrotask(() => {
    void ctx.memoryStore.markCited(agent, ids).catch(error => {
      warnThrottled(ctx, agent, state, `记录记忆引用失败：${String(error)}`)
    })
  })
}

/**
 * 只认“纯文本的助手最终消息”。
 *
 * 宿主每个 step 都会 append 一条 assistant/message（@deepseek-ai/dsh-agent-loop
 * src/agent.ts:582-589），随后才按 content 里的 tool-call 块决定是否继续执行工具
 * （src/agent.ts:592-593）。因此带工具调用的中间步也是 assistant/message：模型完全
 * 可能在同一轮“刚开始写文件”的 assistant 消息里就写出标记，若此时归档，记忆尚未
 * 写完而 wake 不可回退。
 *
 * 这里要求：不是 interrupted、content 非空且每个块都是 text 块
 * （TextBlock 见 @deepseek-ai/dsh-llm src/types.ts:69-72），并且消息上没有任何
 * toolCall/toolCalls 字段；tool-call 块、reasoning/image 等非 text 块一律不算。
 */
function isFinalAssistantEvent(event) {
  if (!isRecord(event) || event.type !== 'assistant/message') return false
  const data = event.data
  if (!isRecord(data) || data.interrupted === true) return false
  const message = data.message
  if (!isRecord(message) || !Array.isArray(message.content) || message.content.length === 0) return false
  if (message.toolCall !== undefined || message.toolCalls !== undefined) return false
  // 判据（第三版）：否决工具调用块，**但 `session_handoff` 例外**；必须至少一个 text 块。
  //
  // 三个约束同时存在，缺一不可：
  //  a) 推理模型的最终消息是 [reasoning, text]（dsh-llm src/assembler.ts:108-121,135-160；
  //     dsh-agent-loop src/agent.ts:572-579；message.ts:221-228 不过滤 reasoning）
  //     → 不能要求“全是 text”。
  //  b) 带工具调用的中间步也是 assistant/message（dsh-agent-loop src/agent.ts:582-593）
  //     → 必须否决普通 tool-call，否则记忆没写完就归档，而 wake 不可回退。
  //  c) 收尾时标记通常与 `session_handoff` 调用同处一条消息：纯文本消息会直接结束回合，
  //     模型之后无法再调工具（dsh-handoff-session index.js:23,1083 的 concludeTurn）
  //     → 若连 session_handoff 一并否决，唯一可行的收尾形态会被整条丢掉。
  let hasText = false
  for (const block of message.content) {
    if (!isRecord(block)) return false
    if (block.type === 'text') {
      if (typeof block.text !== 'string') return false
      hasText = true
      continue
    }
    if (block.type === 'tool-call' || block.type === 'tool_use' || block.type === 'toolCall') {
      const name = block.name ?? block.toolName ?? block.tool
      if (name !== 'session_handoff') return false
      continue
    }
    // reasoning / image 等其它块放行：它们不影响标记判定。
  }
  return hasText
}

/** 读会话实际运行的 preset：优先投影服务（含首轮前的 `agent-preset/selected`），异常/空再回退 header。 */
function presetForSession(ctx, session) {
  try {
    const registry = ctx.agentPresets
    if (isRecord(registry) && typeof registry.presetForSession === 'function') {
      const preset = registry.presetForSession(session)
      if (typeof preset === 'string' && preset.length > 0) return preset
    }
  } catch {
    // 服务未就绪/已卸载：回退 header。
  }
  const headerPreset = isRecord(session) && isRecord(session.header) ? session.header.agentPreset : undefined
  return typeof headerPreset === 'string' && headerPreset.length > 0 ? headerPreset : undefined
}

/**
 * 会话是否属于本 preset（严格匹配）。
 * 优先 agentPresets.presetForSession(session)：它读 `agentPreset` 投影，初值是
 * header.agentPreset，之后由 `agent-preset/selected` 事件推进
 * （@deepseek-ai/dsh-agent-preset-registry src/index.ts:89-91、src/session.ts:30-31,
 * 37-46；首轮前 select() 的追加点 index.ts:364-383）。这样“先建会话、后选 preset”
 * 也能被正确识别。服务异常或返回空时回退 header；两者都拿不到返回 false，不越界。
 */
function belongsToPreset(ctx, agent, presetId) {
  const preset = presetForSession(ctx, agent?.session)
  return preset === presetId
}

/** 是否参与记忆交接：跳过子代理会话（见文件头“已知不确定点”）。 */
function isHandoffSession(ctx, agent, options) {
  if (!isRecord(agent) || !isRecord(agent.session)) return false
  const header = agent.session.header
  if (isRecord(header) && header.origin === 'subagent') return false
  return belongsToPreset(ctx, agent, options.presetId)
}

/** keeper 错误按 code 识别（guard 不 import keeper.js，只依赖约定错误码）。 */
function hasCode(error, code) {
  return isRecord(error) && error.code === code
}

/** 限频日志：同一会话同一类消息每 60 秒最多一条，避免每步刷屏。 */
function warnThrottled(ctx, agent, state, message, category = 'general') {
  const now = Date.now()
  if (now - (state.lastWarningAt[category] ?? 0) < 60_000) return
  state.lastWarningAt[category] = now
  try {
    ctx.logger?.warn?.(`[memory-guard] session ${String(agent?.id)}: ${message}`)
  } catch {
    // 日志失败不能影响会话。
  }
}

/** 读当前会话路由的 (provider, model) 与请求头声明的 maxTokens；没有则返回 undefined。 */
function routedTarget(agent) {
  let header
  try {
    header = typeof agent.session.requestHeader === 'function' ? agent.session.requestHeader() : undefined
  } catch {
    header = undefined
  }
  const config = isRecord(header) ? header.config : undefined
  if (isRecord(config) && isNonEmptyString(config.provider) && isNonEmptyString(config.model)) {
    return {
      provider: config.provider,
      model: config.model,
      declaredMaxTokens: Number.isInteger(config.maxTokens) && config.maxTokens > 0 ? config.maxTokens : undefined,
    }
  }
  const options = isRecord(agent.options) ? agent.options : undefined
  if (isRecord(options) && isNonEmptyString(options.provider) && isNonEmptyString(options.model)) {
    // AgentOptions 只用来补 route；reserved 仍按 compaction 的取法
    // （header.maxTokens ?? adapter defaultMaxTokens），不把 options.maxTokens 当已声明值。
    return { provider: options.provider, model: options.model, declaredMaxTokens: undefined }
  }
  return undefined
}

/**
 * 解析 reserved：与 compaction-basic 同源
 *   header.config.maxTokens ?? llm.resolveModelInfo(provider, model).defaultMaxTokens ?? 兜底
 * 依据：@deepseek-ai/dsh-compaction-basic src/index.ts:65-67,337-341；
 * @deepseek-ai/dsh-llm src/index.ts:775-781（resolveModelInfo）与 src/types.ts:453-465
 * （LlmResolvedModelInfo.defaultMaxTokens）。
 * 解析结果按 (provider/model) 缓存在会话状态里，避免每个 pre-step 调 adapter。
 */
async function resolveReserved(ctx, options, agent, state, signal) {
  const target = routedTarget(agent)
  if (target === undefined) {
    warnReservedFallback(ctx, agent, state, '无法从请求头或 agent.options 取得 (provider, model)')
    return { reserved: options.conservativeReservedTokens, source: 'fallback-no-route' }
  }
  if (target.declaredMaxTokens !== undefined) {
    return { reserved: target.declaredMaxTokens, source: 'request-header' }
  }
  const key = `${target.provider}/${target.model}`
  if (state.reservedCache?.key === key) return state.reservedCache.value
  const llm = ctx.llm
  if (isRecord(llm) && typeof llm.resolveModelInfo === 'function') {
    try {
      const info = await llm.resolveModelInfo(target.provider, target.model, signal)
      if (isRecord(info) && Number.isInteger(info.defaultMaxTokens) && info.defaultMaxTokens > 0) {
        const value = { reserved: info.defaultMaxTokens, source: 'model-default' }
        state.reservedCache = { key, value }
        return value
      }
    } catch (error) {
      if (isRecord(signal) && signal.aborted === true) return { reserved: options.conservativeReservedTokens, source: 'aborted' }
      warnThrottled(ctx, agent, state, `resolveModelInfo(${key}) 失败，按兜底 reserved 计算：${String(error)}`)
    }
  }
  warnReservedFallback(ctx, agent, state, `适配器未提供 ${key} 的 defaultMaxTokens`)
  // 只缓存成功解析到的模型默认值：解析失败/瞬时不可用时每一步都重试（告警限频），
  // 避免一次失败把整段会话钉死在保守值上。
  return { reserved: options.conservativeReservedTokens, source: 'fallback-model-default' }
}

/** 兜底 reserved 的限频告警：该值小于未知适配器默认时，“触发点 ≤ 压缩点”无法保证。 */
function warnReservedFallback(ctx, agent, state, reason) {
  warnThrottled(
    ctx,
    agent,
    state,
    `使用 conservativeReservedTokens 兜底（${reason}）；该值可能小于适配器默认 maxTokens，`
      + '触发点可能晚于压缩点，请调大 guard 配置 conservativeReservedTokens',
  )
}

/**
 * 复算压缩点与交接触发点。
 * 返回 undefined 表示宿主指标还不可用（本步不判定）。
 * @returns {Promise<object | undefined>}
 */
async function pressureInfo(ctx, options, agent, state, signal) {
  const meter = ctx.tokenMeter
  if (!isRecord(meter) || typeof meter.contextPressure !== 'function') return undefined
  let raw
  try {
    raw = meter.contextPressure(agent.session)
  } catch {
    return undefined
  }
  const pressureTokens = isRecord(raw) ? raw.pressureTokens : undefined
  const contextWindow = isRecord(raw) ? raw.contextWindow : undefined
  if (!Number.isFinite(pressureTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) return undefined

  const resolved = await resolveReserved(ctx, options, agent, state, signal)
  if (isRecord(signal) && signal.aborted === true) return undefined
  const reserved = resolved.reserved
  if (reserved >= contextWindow) {
    // reserved 已吃掉整个窗口：触发点会变成 0，直接按“立即触发”处理。
    return {
      pressureTokens,
      contextWindow,
      reserved,
      reservedSource: resolved.source,
      ratioCap: 0,
      messageBudget: contextWindow - reserved,
      pressureBudget: -1,
      compactionPoint: 0,
      trigger: 0,
      reached: true,
    }
  }

  const ratioCap = Math.floor(contextWindow * options.thresholdRatio)
  const messageBudget = contextWindow - reserved
  const pressureBudget = messageBudget - options.headroomTokens
  // pressureBudget <= 0 时退化为只按比例上限（并在注释里说明，不抛错）。
  const compactionPoint = pressureBudget > 0 ? Math.min(ratioCap, pressureBudget) : ratioCap
  const trigger = Math.max(0, compactionPoint - options.marginTokens)
  return {
    pressureTokens,
    contextWindow,
    reserved,
    reservedSource: resolved.source,
    ratioCap,
    messageBudget,
    pressureBudget,
    compactionPoint,
    trigger,
    reached: pressureTokens >= trigger,
  }
}

/** 判断当前 pre-step 是否已经越过了注入所在的那一步（用于计“注入后经过了几步”）。 */
function isAfterInjection(payload, state) {
  const turn = payload.turn
  const step = payload.step
  if (!Number.isInteger(turn) || !Number.isInteger(step)) return true
  return turn > state.injectedTurn || (turn === state.injectedTurn && step > state.injectedStep)
}

/** session_handoff 工具是否存在（取不到就 try/catch，按不存在降级）。 */
function hasSessionHandoff(ctx, agent) {
  try {
    const tools = ctx.tools
    if (!isRecord(tools) || typeof tools.get !== 'function') return false
    return tools.get('session_handoff', agent) !== undefined
  } catch {
    return false
  }
}

/** 一次性交接指令。 */
function buildInstruction(wake, handoffAvailable) {
  const lines = [
    '【系统触发的记忆交接（一次性指令，本会话只发送这一次）】',
    '',
    `本次会话是第 ${wake} 次清醒期（my-memories/state.json 的 wake = ${wake}）；归档完成后 wake 会变为 ${wake + 1}。`,
    '',
    '在不妨碍当前用户请求的前提下完成记忆交接。记忆操作保持静默，不要在回复中叙述写入、索引、核验或编号变化：',
    `1. 把最近 3 轮写成 my-memories/short-term.md 的定稿，标注为「第 ${wake} 次清醒期」，并保留「悬空的结论」与结构化「待验证动作」（id、status、next、doneWhen、source、updatedAt）。`,
    '2. 更新 long-term 的期志：memory_write（zone=long，id=period-log），把本期「做了什么、决定了什么、悬而未决」写成一段，只保留最近 3 期，更早的压成一句；跨任务稳定的结论按 core 三问升级，不压进期志。long-term 记录多轮会话的来龙去脉，不堆放稳定规则；不要直接修改正文、索引、catalog 或 L0。',
    '3. 把 my-memories/pending/ 里（以及 short-term.md 的「已吸收的访客待办」小节里）有长期价值的要点用 memory_write 并入 long-term；不要原样堆在 short-term.md。归档时 keeper 会把 pending 自动追加进 short-term.md，你负责判断去留。',
    '4. 主动区也通过 memory_write 选择性写入：cache 可保存有复用价值的提示与关联；core 只保存跨任务稳定、会改变未来默认行为且有 evidenceType/evidence 的长期偏好或已验证事实。用户要求写入不构成 core 理由，存疑不写；不要求每次交接都写主动区。',
    '5. 记忆用自然语言，不要塞原始日志；不确定的标注「未验证」；不要伪造文献或链接。索引、trace、打开/引用记录与 cache 衰减由代码维护，不要手工执行。',
    `6. 收尾：先正常回答用户的问题（若有），不叙述记忆操作；然后写一句给人的告别或收尾话（例如「晚安」「这一期就到这里」），最后把 ${HANDOFF_MARKER} 单独写在最后一行——插件只认最后一行，标记之后不能再有任何文字。`,
  ]
  if (handoffAvailable) {
    lines.push('7. 上述写入完成后调用 session_handoff 工具把工作交给新会话（不要在写完记忆之前调用）。')
  } else {
    lines.push('7. 上述写入完成后，如需继续当前工作，提示用户新建会话继续；否则不额外输出说明（当前部署没有 session_handoff 工具）。')
  }
  lines.push('', '如果一步内写不完，优先写入 short-term.md，再写标记；其余缺项只在用户明确询问时说明。')
  return lines.join('\n')
}

/** 归档后的收尾提示（archivedWake 是刚归档的清醒期编号，nextWake 是 state.json 里新的 wake）。 */
function buildClosing(archivedWake, nextWake) {
  return [
    '【记忆交接完成】',
    `第 ${archivedWake} 次清醒期已归档（my-memories/state.json 的 wake 现为 ${nextWake}，新会话即第 ${nextWake} 次清醒期）。`,
    '本会话的交接流程已经结束：不要再执行新的任务或修改记忆；请新建会话继续。新会话开始时先读 my-memories/state.json 与 short-term.md 接续上次会话。',
  ].join('\n')
}

/** unverified 兜底归档的当前步提示；不额外唤醒模型。 */
function buildFallbackNotice(archivedWake, nextWake) {
  return [
    '【记忆交接需要人工检查】',
    `第 ${archivedWake} 次清醒期已按 unverified 兜底流程归档，state.json.wake 现为 ${nextWake}。没有观察到有效交接标记，不能确认记忆已整理完整。`,
    '请先正常回答当前用户请求，再用一句简短的话提醒用户检查 my-memories/short-term.md 与 pending/；这是唯一允许主动提及记忆维护的例外。不要声称内容已核验，也不要输出交接总结或文件清单。',
  ].join('\n')
}

/** 访客的 pending 说明。 */
function buildGuestNote(state, pressure) {
  const detail = isRecord(pressure) && Number.isFinite(pressure.trigger)
    ? `- 触发点：${pressure.trigger} tokens（占用 ${pressure.pressureTokens}/${pressure.contextWindow}）`
    : '- 触发点：未知（本次只登记待办）'
  return [
    '## 记忆交接待办（guest）',
    '',
    `- 会话：${String(state.sessionId)}`,
    `- 时间：${new Date().toISOString()}`,
    `- 当前清醒期：第 ${state.wake} 次`,
    detail,
    `- 租约持有者：${state.ownerId ?? '未知'}（${state.roleReason ?? 'unknown'}）`,
    '',
    '本会话达到记忆交接触发点，但不是租约 owner；按约定只登记待办，不修改 state.json 的 wake。由下一次成为 owner 的会话负责归档。',
  ].join('\n')
}

/** 兜底的 pending 说明。 */
function buildFallbackNote(state, result, archivedWake) {
  return [
    '## 记忆交接未确认（unverified）',
    '',
    `- 会话：${String(state.sessionId)}`,
    `- 时间：${new Date().toISOString()}`,
    `- 已归档清醒期：第 ${archivedWake} 次；state.json.wake 现为 ${result.wake}`,
    `- 说明：注入交接指令后经过 ${state.stepsAfterInject} 步，仍未在助手最终消息中看到 ${HANDOFF_MARKER}；已按 unverified 推进一次归档。请人工确认 short-term.md / long-term/ / core/ 是否写完。`,
  ].join('\n')
}

/** 主动交接超时的提示：不推进编号，也不写 unverified pending。 */
function buildForcedAbandonNotice(steps, wake) {
  return [
    '【主动交接未完成】',
    `你在 ${steps} 步前请求了记忆交接，插件已注入整理指令，但还没有在助手最终消息里看到 ${HANDOFF_MARKER}。`,
    `编号没有推进（当前仍是第 ${wake} 期）。插件不会替你自动归档，也不会再受理第二次 memory_handoff 请求。`,
    '若确实要收尾：整理完记忆后，在最终回复里单独写一行该标记，仍会按 verified 归档；否则等下一次上下文压力触发交接。',
  ].join('\n')
}

/** 每个 Agent 一份进程内状态（WeakMap：Agent 释放后自然回收）。 */
function stateOf(states, agent) {
  let state = states.get(agent)
  if (state === undefined) {
    state = {
      sessionId: String(agent.id),
      role: undefined,
      roleReason: undefined,
      ownerId: null,
      wake: 1,
      lastLeaseAt: 0,
      injected: false,
      injectedTurn: 0,
      injectedStep: 0,
      stepsAfterInject: 0,
      archived: false,
      archiveInFlight: false,
      disposed: false,
      pendingWritten: false,
      closingNotified: false,
      fallbackNotice: undefined,
      pendingWake: undefined,
      lastWarningAt: Object.create(null),
      // 每个真实用户回合至多扫描一次；pendingRecall 只在 enter 后转为注入。
      lastScanKey: undefined,
      pendingRecall: undefined,
      hasInjectedRecall: false,
      lastRecallHits: [],
      lastCitationSeq: undefined,
      // 记账读数：本轮序号、本清醒期写入次数、最近一次写入所在的轮次。
      // 由 memory_write 成功回调推进，只影响扫描状态行的附注，不改变写入语义。
      turn: 0,
      writesThisWake: 0,
      lastWriteTurn: undefined,
      // reserved 的同源解析结果缓存：{ key: 'provider/model', value: { reserved, source } }。
      reservedCache: undefined,
      // 主动交接：模型调 memory_handoff 后置 forceHandoff，注入时转为 forcedMode。
      // forcedHandoffUsed 是“每会话一次”的硬闸；forcedMode 决定兜底分支不再归档。
      forceHandoff: false,
      forcedHandoffUsed: false,
      pendingForced: false,
      forcedMode: false,
      forcedWarned: false,
      abandonNotice: undefined,
    }
    states.set(agent, state)
  }
  return state
}

/**
 * 维护租约：owner 走 renew（节流），guest/未知走 acquire（轮询，便于发现
 * owner 释放后接手）。失败时退化为“本步不注入”。
 */
async function ensureLease(ctx, options, agent, state) {
  // 已归档/归档中绝不再 acquire/renew：archive 释放租约后若本会话又抢占，
  // 下一个会话会被挡成 guest 直到 10 分钟心跳过期（keeper.acquire 无主即抢占）。
  if (state.archived || state.archiveInFlight) return
  const now = Date.now()
  if (state.role === 'owner') {
    if (now - state.lastLeaseAt < options.renewIntervalMs) return
    try {
      const renewed = await ctx.memoryKeeper.renew(agent)
      state.wake = renewed.wake
      state.ownerId = state.sessionId
      state.lastLeaseAt = now
      return
    } catch (error) {
      if (!hasCode(error, 'MEMORY_NOT_OWNER') && !hasCode(error, 'MEMORY_FENCED')) {
        warnThrottled(ctx, agent, state, `续租失败：${String(error)}`)
      }
      state.role = undefined
    }
  }
  const refresh = state.role === undefined || now - state.lastLeaseAt >= options.leasePollMs
  if (!refresh) return
  try {
    const lease = await ctx.memoryKeeper.acquire(agent)
    state.role = lease.role
    state.roleReason = lease.reason
    state.ownerId = lease.state.lease.owner
    state.wake = lease.state.wake
    state.lastLeaseAt = now
  } catch (error) {
    warnThrottled(ctx, agent, state, `租约判定失败：${String(error)}`)
  }
}

/** 归档成功后的收尾提示（只发一次；发生异常不回退到其它写入口）。 */
async function notifyClosing(ctx, agent, state, archivedWake, nextWake) {
  if (state.closingNotified) return
  state.closingNotified = true
  try {
    agent.inject(createGuardMessage(buildClosing(archivedWake, nextWake)))
  } catch (error) {
    warnThrottled(ctx, agent, state, `收尾提示注入失败：${String(error)}`)
  }
}

/**
 * 在“本会话应持有租约”的前提下归档。
 * 先直接 archive（不先 acquire）：archive 的幂等判定依赖“租约已释放 + lastArchive
 * 命中”；若先重新抢占一次租约，重复调用就会被当成一次新的归档而多 +1。
 * 只有 lease 过期/已被接管（NOT_OWNER / LEASE_EXPIRED）时才重新 acquire 再试一次。
 * @returns {Promise<{ kind: 'archived', result: object } | { kind: 'guest' }>}
 */
async function archiveWhenOwner(ctx, agent, state, marker) {
  try {
    const result = await ctx.memoryKeeper.archive(agent, { bySession: state.sessionId, marker })
    return { kind: 'archived', result }
  } catch (error) {
    if (!hasCode(error, 'MEMORY_NOT_OWNER') && !hasCode(error, 'MEMORY_LEASE_EXPIRED')) throw error
  }
  // 会话已 dispose：绝不再抢占租约（否则会把下一会话挡成 guest）；直接交给
  // disposed 分支释放租约。
  if (state.disposed === true) return { kind: 'disposed' }
  const lease = await ctx.memoryKeeper.acquire(agent)
  state.role = lease.role
  state.roleReason = lease.reason
  state.ownerId = lease.state.lease.owner
  state.wake = lease.state.wake
  if (lease.role !== 'owner') return { kind: 'guest' }
  const result = await ctx.memoryKeeper.archive(agent, { bySession: state.sessionId, marker })
  return { kind: 'archived', result }
}

/** 归档结果里的 pending 吸收告警逐条上报（保留原文件的失败不能静默）。 */
function logAbsorbWarnings(ctx, agent, state, absorb) {
  if (!isRecord(absorb) || !Array.isArray(absorb.warnings)) return
  for (const message of absorb.warnings) {
    try {
      ctx.logger?.warn?.(`[memory-guard] session ${String(state.sessionId)}: pending 吸收：${String(message)}`)
    } catch {
      // 日志失败不影响归档结果。
    }
  }
}

/**
 * 标记确认后的归档（在微任务里执行，避开 session/event 的发布重入限制）。
 */
async function archiveForMarker(ctx, options, agent, state) {
  // handler 已在调度微任务前把 archiveInFlight 置 true；这里只防已归档。
  if (state.archived) {
    state.archiveInFlight = false
    return
  }
  state.archiveInFlight = true
  try {
    const outcome = await archiveWhenOwner(ctx, agent, state, 'verified')
    if (outcome.kind !== 'archived') {
      if (outcome.kind === 'guest' && !state.pendingWritten) {
        state.pendingWritten = true
        await ctx.memoryKeeper.appendPending(agent, buildGuestNote(state))
      }
      return
    }
    const result = outcome.result
    state.archived = true
    state.wake = result.wake
    logAbsorbWarnings(ctx, agent, state, result.absorb)
    await maintainCache(ctx, agent, state)
    // result.wake 是归档后的新 wake；刚归档的是它减一。
    await notifyClosing(ctx, agent, state, result.wake - 1, result.wake)
  } catch (error) {
    warnThrottled(ctx, agent, state, `按标记归档失败：${String(error)}`)
  } finally {
    state.archiveInFlight = false
  }
}

/**
 * 兜底：注入后 N 步仍无标记 -> unverified 归档一次，并写 pending 说明。
 * 即使归档失败也不阻塞当前步骤（模型仍可自行继续）。
 */
async function runFallback(ctx, options, agent, state) {
  if (state.archived || state.archiveInFlight) return
  state.archiveInFlight = true
  try {
    const outcome = await archiveWhenOwner(ctx, agent, state, 'unverified')
    if (outcome.kind !== 'archived') {
      if (outcome.kind === 'guest' && !state.pendingWritten) {
        state.pendingWritten = true
        await ctx.memoryKeeper.appendPending(agent, buildGuestNote(state))
      }
      return
    }
    const result = outcome.result
    state.archived = true
    state.wake = result.wake
    state.fallbackNotice = { archivedWake: result.wake - 1, nextWake: result.wake }
    logAbsorbWarnings(ctx, agent, state, result.absorb)
    await maintainCache(ctx, agent, state)
    await ctx.memoryKeeper.appendPending(agent, buildFallbackNote(state, result, result.wake - 1))
  } catch (error) {
    warnThrottled(ctx, agent, state, `兜底归档失败：${String(error)}`)
  } finally {
    state.archiveInFlight = false
  }
}

/**
 * 主动交接超时：只提示、不归档。
 * 与 pressure 路径不同，这里绝不调用 runFallback——否则「调一次工具然后装死」就能白拿一期。
 * 注入标记仍然有效，模型之后补上 [[MEMORY-HANDOFF]] 时照常按 verified 归档。
 */
function warnForcedTimeout(ctx, agent, state) {
  if (state.forcedWarned) return
  state.forcedWarned = true
  state.abandonNotice = { steps: state.stepsAfterInject, wake: state.wake }
  warnThrottled(ctx, agent, state, '主动交接超时：注入整理指令后未见标记，未推进编号')
}

/**
 * 步骤前的策略判定。返回 true 表示“本步要注入一次性指令”。
 * @returns {Promise<boolean>}
 */
async function prepareStep(ctx, options, agent, state, payload) {
  // 归档成功/归档进行中：本会话不再参与租约与注入。必须在任何 await 之前返回，
  // 否则下一 pre-step 会经 ensureLease 把刚释放的租约重新判给自己。
  if (state.archived || state.archiveInFlight) return false
  if (isRecord(payload.signal) && payload.signal.aborted === true) return false

  await ensureLease(ctx, options, agent, state)

  // reserved 与 compaction-basic 同源解析（请求头 maxTokens ?? 适配器
  // defaultMaxTokens ?? 兜底）；signal 用于取消 adapter 查询。
  const pressure = await pressureInfo(ctx, options, agent, state, payload.signal)

  // 兜底：注入后已经过的步数达到阈值。
  // 主动交接（forcedMode）只提示、不自动归档；pressure 路径保留 unverified 兜底。
  if (state.injected) {
    if (isAfterInjection(payload, state)) state.stepsAfterInject += 1
    if (state.stepsAfterInject >= options.fallbackSteps && !state.archiveInFlight) {
      if (state.forcedMode) warnForcedTimeout(ctx, agent, state)
      else await runFallback(ctx, options, agent, state)
    }
    return false
  }

  const reached = pressure?.reached === true
  const forced = options.allowForcedHandoff === true
    && state.forceHandoff === true
    && state.forcedHandoffUsed === true

  if (state.role !== 'owner') {
    // 访客：只写 pending，绝不改 wake。丢失 owner 后强制请求一并作废。
    state.forceHandoff = false
    if (reached && !state.pendingWritten) {
      state.pendingWritten = true
      try {
        await ctx.memoryKeeper.appendPending(agent, buildGuestNote(state, pressure))
      } catch (error) {
        warnThrottled(ctx, agent, state, `pending 记录写入失败：${String(error)}`)
      }
    }
    return false
  }

  if (!reached && !forced) return false

  // 触发后读一次新鲜状态，拿当前清醒期编号（编号只由 state.json 决定）。
  try {
    const current = await ctx.memoryKeeper.readState(agent)
    if (current.lease.owner !== state.sessionId) {
      // 期间被接管：本步不注入，下一步按 guest 处理。
      state.role = 'guest'
      state.ownerId = current.lease.owner
      state.wake = current.wake
      return false
    }
    if (isRecord(pressure) && !pressureBudgetUsable(pressure)) {
      warnThrottled(ctx, agent, state, 'reserved/headroom 超过上下文窗口，触发点退化为只按比例上限计算')
    }
    state.pendingWake = current.wake
    state.pendingForced = forced
    state.wake = current.wake
    return true
  } catch (error) {
    warnThrottled(ctx, agent, state, `读取 state.json 失败，跳过本次交接：${String(error)}`)
    return false
  }
}

/**
 * 每回合账本读数（纯确定性，不调用 LLM）：
 * 本清醒期的写入次数与"距上次写入多少轮"，连续 N 轮无写入时补一句提醒。
 * 目的不是催促，而是把"话语替代记账"这件事变成一个每回合都可见的数字。
 */
function buildLedgerLine(state, turn) {
  const since = state.lastWriteTurn === undefined ? turn : Math.max(0, turn - state.lastWriteTurn)
  const base = `账本 写入${state.writesThisWake}条 距上次${since}轮`
  if (since < 3 || since % 3 !== 0) return base
  return `${base}；已连续${since}轮无写入：本轮若出现过可复用内容，用 memory_write 记一条即可（cache 优先，不必每轮都写）`
}

/** 每个真实用户消息执行一次扫描；结果等 next() 接受后才算注入。 */
async function scanBeforeStep(ctx, options, agent, state, payload) {
  if (!options.scanEnabled || state.disposed) return
  const human = latestHumanInput(payload.messages)
  if (human === undefined) return
  const turn = Number.isInteger(payload.turn) ? payload.turn : 0
  state.turn = turn
  const key = `${turn}:${human.message.id}`
  if (state.lastScanKey === key) return
  // 在 await 前写入去重键，避免并发 pre-step 重复扫描。
  state.lastScanKey = key
  const includeAllActions = !state.hasInjectedRecall
  const ledger = buildLedgerLine(state, turn)
  let scan
  try {
    scan = await ctx.memoryStore.scan(agent, {
      input: human.input,
      turn,
      messageId: human.message.id,
      includeAllActions,
      ledger,
    })
  } catch (error) {
    scan = scanFailure(error)
    warnThrottled(ctx, agent, state, `记忆扫描异常：${String(error)}`)
  }
  const fallbackPresentation = buildRecallPresentation({ ...(isRecord(scan) ? scan : {}), ledger }, { ...options, includeAllActions })
  state.pendingRecall = {
    scan,
    messageId: human.message.id,
    text: typeof scan.message === 'string' ? scan.message : fallbackPresentation.message,
    presentedHitIds: Array.isArray(scan.presentedHitIds)
      ? scan.presentedHitIds.filter(isNonEmptyString)
      : fallbackPresentation.presentedHitIds,
    presentedActionIds: Array.isArray(scan.presentedActionIds)
      ? scan.presentedActionIds.filter(isNonEmptyString)
      : fallbackPresentation.presentedActionIds,
  }
}

/** 归档边界上的 cache 维护失败不改变已经完成的 wake/归档结果。 */
async function maintainCache(ctx, agent, state) {
  try {
    const result = await ctx.memoryStore.maintain(agent)
    const retained = Array.isArray(result?.retained) ? result.retained : []
    const missing = Array.isArray(result?.missing) ? result.missing : []
    const details = [
      ...retained.map(item => String(item?.reason ?? item?.id ?? item)),
      ...missing.map(id => `${String(id)}: 正文缺失`),
    ]
    if (result?.status === 'error' || details.length > 0) {
      const suffix = details.length > 0 ? `：${details.join('；')}` : ''
      warnThrottled(ctx, agent, state, `cache 到期维护未完成${suffix}`, 'cache-maintenance')
    }
  } catch (error) {
    warnThrottled(ctx, agent, state, `cache 到期维护失败：${String(error)}`, 'cache-maintenance')
  }
}

/** pressureBudget 是否可用（用于降级提示）。 */
function pressureBudgetUsable(pressure) {
  return isRecord(pressure) && pressure.pressureBudget > 0
}

/**
 * 插件入口：普通 apply(ctx, config)，由 cordis 按 inject 等待服务。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} [config]
 */
export function apply(ctx, config) {
  const options = resolveOptions(config)
  const states = new WeakMap()
  const isEligible = agent => isHandoffSession(ctx, agent, options)

  // DSH 0.3.0 起 ctx.tools.register(tool, { when }) 已移除（升级指南
  // v0.2.3-alpha.2「工具执行器改为根注册表」）。改用 AgentToolRegistry：
  // 工具先登记进自己的注册表，再 include 进 ctx.tools；按会话 set() 授予，
  // 仍然只有 Memory Assistant 顶层会话能看到并调用这些工具。
  const memoryTools = new AgentToolRegistry()
  const memoryToolNames = ['memory_write', 'memory_search']
  const offerMemoryTools = (agent) => {
    if (!isRecord(agent)) return
    try {
      memoryTools.set(agent, isEligible(agent) ? memoryToolNames : [])
    } catch (error) {
      try {
        ctx.logger?.warn?.(`[memory-guard] session ${String(agent.id)}: 同步记忆工具可见性失败：${String(error)}`)
      } catch {
        // 日志失败不能影响会话。
      }
    }
  }

  // 一个受控写入口；set() 同时限制 schema 展示与实际分派。
  // 成功后推进本会话的记账读数（写入次数与最近写入轮次），供每回合扫描状态行使用。
  const onMemoryWrite = (agent) => {
    const state = states.get(agent)
    if (state === undefined || state.disposed) return
    state.writesThisWake += 1
    state.lastWriteTurn = state.turn
  }
  ctx.effect(() => memoryTools.register(createMemoryWriteTool(ctx, isEligible, { onWrite: onMemoryWrite })), 'memory-assistant: memory_write')
  // 只读检索：模型可以在回答前按问题主动查一次，不依赖每回合的自动扫描。
  ctx.effect(() => memoryTools.register(createMemorySearchTool(ctx, isEligible)), 'memory-assistant: memory_search')
  ctx.effect(() => installManagedWriteGuard(ctx, isEligible), 'memory-assistant: managed-write-guard')

  /**
   * 主动交接请求：只登记，不写记忆、不改 state.json。
   * 三道硬闸在这里：预设会话、每会话一次、必须仍是租约 owner。
   */
  const requestHandoff = async (agent) => {
    const state = stateOf(states, agent)
    if (state.disposed) {
      throw new Error('memory_handoff 不可用：会话状态已释放')
    }
    if (state.archived || state.archiveInFlight) {
      return { status: 'archived', wake: state.wake, message: '本会话已完成归档，不需要再交接；请新建会话继续。' }
    }
    if (state.forcedHandoffUsed || state.forceHandoff) {
      return {
        status: 'already-requested',
        wake: state.wake,
        message: `本会话已经请求过交接，不会再注入第二次；整理完记忆后，把 ${HANDOFF_MARKER} 写在最终回复的最后一行才会归档。`,
      }
    }
    const current = await ctx.memoryKeeper.readState(agent)
    if (current.lease.owner !== state.sessionId) {
      throw new Error('memory_handoff 只有当前记忆租约的持有者可以调用；本会话是访客，只登记待办')
    }
    state.forceHandoff = true
    state.forcedHandoffUsed = true
    state.wake = current.wake
    return {
      status: 'requested',
      wake: current.wake,
      message: `已登记交接请求：下一个模型步会注入整理指令。整理完记忆后，把 ${HANDOFF_MARKER} 写在最终回复的最后一行才会归档并推进编号。`,
    }
  }
  if (options.allowForcedHandoff) {
    ctx.effect(() => memoryTools.register(createHandoffTool(isEligible, { onRequest: requestHandoff })), 'memory-assistant: memory_handoff')
    memoryToolNames.push('memory_handoff')
  }

  // 注册完成后再 include：若有重名，会让本插件在加载时失败（与 plan-mode 同一写法）。
  ctx.effect(() => ctx.tools.include(memoryTools), 'memory-assistant: memory tools')
  const agentsService = ctx.get('agents')
  if (isRecord(agentsService) && typeof agentsService.list === 'function') {
    for (const agent of agentsService.list()) offerMemoryTools(agent)
  }
  ctx.on('agent/created', (payload) => {
    offerMemoryTools(isRecord(payload) ? payload.agent : undefined)
  })
  // 空白会话换 preset 时不产生 agent/created：跟着 preset 选择事件授予或收回。
  ctx.on('session/event', (session, event) => {
    if (!isRecord(event) || event.type !== 'agent-preset/selected') return
    const registry = ctx.get('agents')
    if (!isRecord(registry) || typeof registry.get !== 'function') return
    const agent = registry.get(isRecord(session) ? session.id : undefined)
    if (isRecord(agent)) offerMemoryTools(agent)
  })

  // ---------------------------------------------------------------------
  // 1) 步骤前：真实用户回合扫描 + 租约 + 触发点 + 兜底 + 一次性交接指令
  // ---------------------------------------------------------------------
  ctx.on('agent/pre-step', async (payload, next) => {
    const agent = isRecord(payload) ? payload.agent : undefined
    // 每步再对齐一次可见性：预选的 preset 可能刚在本次请求装配前才落定。
    offerMemoryTools(agent)
    if (!isEligible(agent)) return next()

    const state = stateOf(states, agent)
    try {
      await scanBeforeStep(ctx, options, agent, state, payload)
    } catch (error) {
      warnThrottled(ctx, agent, state, `扫描调度异常：${String(error)}`)
    }

    let shouldInject = false
    try {
      shouldInject = await prepareStep(ctx, options, agent, state, payload)
    } catch (error) {
      warnThrottled(ctx, agent, state, `pre-step 判定异常：${String(error)}`)
      shouldInject = false
    }

    // 无论是否注入都只调用一次 next()，保留下游（如压缩）对 messages 的改写。
    const decision = await next()
    if (!isRecord(decision) || decision.kind !== 'enter') {
      // 保留已完成的扫描供同一次 retry 复用；未 enter 就不写 injected trace。
      return decision
    }
    if (isRecord(payload.signal) && payload.signal.aborted === true) {
      return decision
    }

    let messages = Array.isArray(decision.messages) ? [...decision.messages] : []
    let changed = false
    const pending = state.pendingRecall
    if (pending !== undefined) {
      try {
        const inserted = insertRecallMessage(messages, pending.messageId, pending.text)
        if (inserted === undefined) {
          warnThrottled(ctx, agent, state, '扫描结果找不到本轮真实用户消息，未注入')
        } else {
          messages = inserted
          changed = true
          state.pendingRecall = undefined
          state.hasInjectedRecall = true
          const hits = Array.isArray(pending.scan.hits) ? pending.scan.hits : []
          state.lastRecallHits = hits.filter(hit => pending.presentedHitIds.includes(hit.id))
          try {
            await ctx.memoryStore.markInjected(
              agent,
              pending.scan.scanId,
              pending.presentedHitIds,
              pending.presentedActionIds,
            )
          } catch (error) {
            warnThrottled(ctx, agent, state, `写入扫描注入 trace 失败：${String(error)}`)
          }
        }
      } catch (error) {
        warnThrottled(ctx, agent, state, `注入扫描结果失败：${String(error)}`)
      }
    }

    if (shouldInject) {
      try {
        const handoffAvailable = hasSessionHandoff(ctx, agent)
        const wake = Number.isInteger(state.pendingWake) ? state.pendingWake : state.wake
        messages.push(createGuardMessage(buildInstruction(wake, handoffAvailable)))
        changed = true
        state.injected = true
        state.forcedMode = state.pendingForced === true
        state.pendingForced = false
        state.forceHandoff = false
        state.injectedTurn = Number.isInteger(payload.turn) ? payload.turn : 0
        state.injectedStep = Number.isInteger(payload.step) ? payload.step : 0
        state.stepsAfterInject = 0
      } catch (error) {
        warnThrottled(ctx, agent, state, `注入交接指令失败：${String(error)}`)
      }
    }
    if (state.fallbackNotice) {
      const { archivedWake, nextWake } = state.fallbackNotice
      // 复用当前已接受的步骤，不调用 followup，也不产生额外模型请求。
      messages.push(createGuardMessage(buildFallbackNotice(archivedWake, nextWake)))
      state.fallbackNotice = undefined
      changed = true
    }
    if (state.abandonNotice) {
      const { steps, wake } = state.abandonNotice
      // 只提示、不归档：主动交接超时不会替模型推进编号。
      messages.push(createGuardMessage(buildForcedAbandonNotice(steps, wake)))
      state.abandonNotice = undefined
      changed = true
    }
    return changed ? { ...decision, messages } : decision
  })

  // 读取全文是可观察的打开行为，不等于确认采用，也不刷新衰减基准。
  ctx.on('tools/result', (execution, result) => {
    if (execution.name !== 'read' || result.isError || !isEligible(execution.agent)) return
    const agent = execution.agent
    const state = states.get(agent)
    if (state === undefined || state.lastRecallHits.length === 0) return
    const args = isRecord(execution.arguments) ? execution.arguments : {}
    const opened = canonicalToolPath(ctx, agent, args.file_path)
    if (opened === '') return
    const hit = state.lastRecallHits.find(item => {
      if (!isNonEmptyString(item.path)) return false
      const candidate = canonicalToolPath(ctx, agent, `my-memories/${item.path}`)
      return candidate !== '' && normalizeRecallText(candidate) === normalizeRecallText(opened)
    })
    if (hit === undefined) return
    queueMicrotask(() => {
      void ctx.memoryStore.markOpened(agent, hit.id).catch(error => {
        warnThrottled(ctx, agent, state, `记录记忆全文打开失败：${String(error)}`)
      })
    })
  })

  // ---------------------------------------------------------------------
  // 2) 会话事件：记录最终回复引用，并只认助手最终消息里的交接标记
  // ---------------------------------------------------------------------
  ctx.on('session/event', (session, event) => {
    try {
      if (!isFinalAssistantEvent(event)) return
      const agents = ctx.get('agents')
      if (!isRecord(agents) || typeof agents.get !== 'function') return
      const agent = agents.get(session.id)
      if (!isRecord(agent)) return
      if (!isHandoffSession(ctx, agent, options)) return
      const state = states.get(agent)
      if (state === undefined) return
      const text = assistantText(event.data.message)
      observeCitations(ctx, agent, state, event, text)
      if (!hasHandoffMarker(text)) return
      if (!state.injected || state.archived || state.archiveInFlight) return
      // session/event 在 append 发布临界区内同步派发；此处 append/inject 会重入失败，
      // 因此把归档与收尾注入推迟到微任务。但 archiveInFlight 必须在同步段先置位：
      // 否则归档 await 期间的下一次 pre-step 会经 ensureLease 重新抢占刚释放的租约。
      state.archiveInFlight = true
      queueMicrotask(() => {
        void archiveForMarker(ctx, options, agent, state)
      })
    } catch (error) {
      // emit 监听器异常不应影响会话；宿主本身会记录监听器失败。
      try {
        ctx.logger?.warn?.(`[memory-guard] session/event 处理异常：${String(error)}`)
      } catch {
        // 忽略日志失败。
      }
    }
  })

  // ---------------------------------------------------------------------
  // 3) 会话销毁：释放租约，避免下一个会话被挡成 guest 直到 10 分钟心跳过期
  //    （@deepseek-ai/dsh-agent src/runtime-types.ts:292-300：payload { agent }）。
  // ---------------------------------------------------------------------
  ctx.on('agent/disposed', (payload) => {
    const agent = isRecord(payload) ? payload.agent : undefined
    if (!isRecord(agent)) return
    const state = states.get(agent)
    if (state === undefined) return
    // 先封住本会话的注入/抢占路径，再释放租约；释放是幂等的（owner 不是自己时 no-op）。
    state.disposed = true
    state.archived = true
    try {
      void ctx.memoryKeeper.release(agent).catch((error) => {
        try {
          ctx.logger?.warn?.(`[memory-guard] session ${String(state.sessionId)}: 释放租约失败：${String(error)}`)
        } catch {
          // 忽略日志失败。
        }
      })
    } catch (error) {
      warnThrottled(ctx, agent, state, `释放租约失败：${String(error)}`)
    }
  })
}
