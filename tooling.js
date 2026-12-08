/** Memory Assistant 的工具入口与受管路径守卫；不调用任何 LLM。 */

import { isAbsolute, relative, resolve } from 'node:path'

const MANAGED_DIRS = new Set(['cache', 'core', 'long-term', 'recall'])
const PATCH_PATH = /^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/gim

// 情境召回（2026-12-06）：动作发生前把「这一步有规矩」摆到模型眼前。
// guard 只能拒绝、不能附注（DSH 插件作者指南原文：ctx.tools.guard() can only deny），
// 所以做法是「拒绝一次」：同一 agent + 同一条规则 + 同一个动作只拦一次，重试即放行。
//
// 触发器分三类（类型封闭、参数开放）：
//   command —— 命令位分段（&& || ; | 换行）后，pattern 的词按顺序出现即命中；
//              不用正则：灾难回溯与转义都太难查，顺序包含对用户足够直观。
//   path    —— 最小 glob（** 跨层、* 段内任意、? 单字符），只对文件类工具生效。
//   tool    —— 工具名精确匹配。
const SITUATION_SEGMENT = /[\r\n;]|&&|\|\||\|/g
const SITUATION_SEEN = new Set()

function tokensOf(text) {
  return String(text).trim().split(/\s+/).filter(Boolean)
}

export function commandMatches(segment, pattern) {
  const want = tokensOf(pattern).map(token => token.toLowerCase())
  if (want.length === 0) return false
  const have = tokensOf(segment).map(token => token.toLowerCase())
  let cursor = 0
  for (const token of have) {
    if (token === want[cursor]) {
      cursor += 1
      if (cursor === want.length) return true
    }
  }
  return false
}

export function globMatches(target, pattern) {
  const source = String(pattern).replaceAll('\\', '/')
  const text = String(target).replaceAll('\\', '/')
  const escaped = source.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  const rx = new RegExp(
    '^' + escaped
      .replace(/\*\*/g, '\u0000')
      .replace(/\*/g, '[^/]*')
      .replace(/\u0000/g, '.*')
      .replace(/\?/g, '.') + '$',
    'i',
  )
  return rx.test(text)
}

function situationalDenial(ctx, agent, execution, args) {
  const store = ctx?.memoryStore
  if (!store || typeof store.situationRules !== 'function') return undefined
  const hits = []
  if (execution.name === 'pwsh') {
    const command = typeof args.command === 'string' ? args.command : ''
    const segments = command.split(SITUATION_SEGMENT).map(item => item.trim()).filter(Boolean)
    for (const rule of store.situationRules('command')) {
      if (segments.some(segment => commandMatches(segment, rule.match))) {
        hits.push({ kind: 'command', rule, signature: command.trim() })
      }
    }
  }
  const paths = []
  if (execution.name === 'write' || execution.name === 'edit') {
    if (typeof args.file_path === 'string') paths.push(args.file_path)
  }
  if (execution.name === 'apply_patch' && typeof args.input === 'string') {
    for (const match of args.input.matchAll(PATCH_PATH)) paths.push(match[1])
  }
  if (paths.length > 0) {
    for (const rule of store.situationRules('path')) {
      if (paths.some(item => globMatches(item, rule.match))) {
        hits.push({ kind: 'path', rule, signature: paths.join('|') })
      }
    }
  }
  for (const rule of store.situationRules('tool')) {
    if (rule.match.toLowerCase() === String(execution.name).toLowerCase()) {
      hits.push({ kind: 'tool', rule, signature: String(execution.name) })
    }
  }
  if (hits.length === 0) return undefined
  if (SITUATION_SEEN.size > 500) SITUATION_SEEN.clear()
  const fresh = hits.filter(hit => {
    const key = `${agent?.id ?? ''}|${hit.rule.id}|${hit.signature}`
    if (SITUATION_SEEN.has(key)) return false
    SITUATION_SEEN.add(key)
    return true
  })
  if (fresh.length === 0) return undefined
  const body = fresh.slice(0, 5).map(hit => `- ${hit.rule.summary}`).join('\n')
  const kinds = [...new Set(fresh.map(hit => hit.kind))].join('+')
  return `[situation=${kinds}] 这一步有规矩要遵守，先读一遍，再重试同一条命令：\n${body}`
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 将文件工具输入规范化到当前会话工作区内的绝对路径。 */
export function canonicalToolPath(ctx, agent, input) {
  if (typeof input !== 'string' || input.trim() === '') return ''
  let cwd = agent?.session?.header?.cwd
  try {
    cwd = ctx.workingDirectory?.get(agent?.session) ?? cwd
  } catch {
    // 回退到创建时 cwd；守卫宁可报错也不猜测新目录。
  }
  if (typeof cwd !== 'string' || cwd === '') return ''
  try {
    return resolve(cwd, input.trim())
  } catch {
    return ''
  }
}

/** 若路径指向受管记忆文件，返回中文原因；否则 undefined。 */
export function managedWriteDenial(ctx, agent, input) {
  const target = canonicalToolPath(ctx, agent, input)
  if (target === '') return undefined
  let cwd
  try {
    cwd = ctx.workingDirectory?.get(agent?.session) ?? agent?.session?.header?.cwd
  } catch {
    cwd = agent?.session?.header?.cwd
  }
  if (typeof cwd !== 'string' || cwd === '') return undefined
  const foldCase = value => process.platform === 'win32' ? value.toLowerCase() : value
  const root = foldCase(resolve(cwd, 'my-memories'))
  const rel = relative(root, foldCase(target)).replaceAll('\\', '/')
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) return undefined
  const first = foldCase(rel.split('/')[0])
  if (!MANAGED_DIRS.has(first)) return undefined
  return `受管记忆 ${first}/ 不能由通用文件工具直接修改；请使用 memory_write，由插件校验并同步索引。`
}

/** 为 write/edit/apply_patch 安装单调拒绝守卫；其它调用原样放行。 */
export function installManagedWriteGuard(ctx, isEligible) {
  return ctx.tools.guard((execution) => {
    const agent = execution.agent
    if (!isEligible(agent)) return undefined
    const args = isRecord(execution.arguments) ? execution.arguments : {}
    if (execution.name === 'write' || execution.name === 'edit') {
      return managedWriteDenial(ctx, agent, args.file_path) ?? situationalDenial(ctx, agent, execution, args)
    }
    if (execution.name === 'pwsh') {
      return situationalDenial(ctx, agent, execution, args)
    }
    if (execution.name !== 'apply_patch') return situationalDenial(ctx, agent, execution, args)
    const input = typeof args.input === 'string' ? args.input : ''
    for (const match of input.matchAll(PATCH_PATH)) {
      const denial = managedWriteDenial(ctx, agent, match[1])
      if (denial !== undefined) return denial
    }
    return situationalDenial(ctx, agent, execution, args)
  })
}

/**
 * 仅 Memory Assistant 会话可见的主动交接请求工具。
 *
 * 零参数、零副作用：调用只登记一次请求，由 guard 在下一个模型步注入一次性整理指令；
 * 编号仍然只在「写完记忆 + 最终纯文本消息带 [[MEMORY-HANDOFF]] + 仍是租约 owner」
 * 三者同时成立时才由 keeper.archive 推进。
 */
export function createHandoffTool(isEligible, hooks = {}) {
  return {
    name: 'memory_handoff',
    description: 'Request one memory handoff for this session when the work truly reaches a stopping point. The plugin then injects a one-time instruction to finalize short-term/long-term memory; the wake number advances only after you write those memories and end a reply whose final line is [[MEMORY-HANDOFF]]. Calling this tool alone changes nothing. At most once per session, and only the lease owner may call it.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: {
        type: 'object',
        properties: {
          status: { type: 'string' },
          wake: { type: 'integer' },
          message: { type: 'string' },
        },
        required: ['status', 'wake', 'message'],
        additionalProperties: false,
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(_args, exec) {
      const agent = exec.agent
      if (!isEligible(agent)) throw new Error('memory_handoff 仅在 Memory Assistant 顶层会话中可用')
      const result = await hooks.onRequest?.(agent)
      if (!isRecord(result)) throw new Error('memory_handoff 请求未被受理')
      return result
    },
  }
}

/** 仅 Memory Assistant 会话可见的只读检索工具：回答前按问题主动查一次记忆。 */
export function createMemorySearchTool(ctx, isEligible) {
  const renderHit = hit => {
    const mark = hit.supersededBy === undefined ? '' : ` supersededBy=${hit.supersededBy}`
    return `- [${hit.zone}] ${hit.summary}（present=${hit.present} open=${hit.open} age=${hit.age}${mark}）→ ${hit.path}`
  }
  return {
    name: 'memory_search',
    description: 'Look up long-term memory on demand while answering: a deterministic keyword search over triggers and aliases, returning at most a few entries with id, summary, path and usage counts. Read the file at path for the full text. Read-only — it never writes memory, never confirms, and does not change present/open counts. Use it when the question involves earlier sessions, standing agreements, or a reference like 上次/以前/上一期; the per-turn scan only covers this turn\'s own words.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Terms to look up; Chinese and English both work. Prefer the words the user used.' },
        zone: { type: 'string', enum: ['cache', 'core', 'long'], description: 'Optional: restrict the search to one zone.' },
        limit: { type: 'integer', description: 'Optional result cap; the configured maxSearchHits still applies.' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          zone: { type: 'string', enum: ['cache', 'core', 'long'] },
          wake: { type: 'integer' },
          terms: { type: 'array', items: { type: 'string' } },
          hits: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                zone: { type: 'string' },
                summary: { type: 'string' },
                path: { type: 'string' },
                score: { type: 'integer' },
                present: { type: 'integer' },
                open: { type: 'integer' },
                age: { type: 'integer' },
                supersededBy: { type: 'string' },
              },
              required: ['id', 'zone', 'path', 'summary'],
              additionalProperties: false,
            },
          },
          traceError: { type: 'string' },
        },
        required: ['query', 'hits'],
        additionalProperties: false,
      },
      render: (_args, value) => {
        const lines = []
        const terms = Array.isArray(value.terms) ? value.terms : []
        if (!Array.isArray(value.hits) || value.hits.length === 0) {
          // 两种「没命中」要分开说：认不出词（太泛/不在词表）与认出词但没条目匹配，
          // 前者换说法就行，后者可换词或翻索引——混成一句会让人以为记忆里没有。
          lines.push(terms.length === 0
            ? `没有可检索的词：「${value.query}」里没有记忆中出现过的关键词（「记忆」「文件」「问题」这类通用词会被过滤）。换成当初记下这件事时的说法再试。`
            : `未命中：识别到 ${terms.length} 个词（${terms.join('、')}），但没有条目匹配。可换词，或直接读 recall/L0.md 看索引。`)
        } else {
          lines.push(`命中 ${value.hits.length} 条（清醒期 ${value.wake ?? '?'}）：`)
          for (const hit of value.hits) lines.push(renderHit(hit))
          lines.push('正文按 path 读；要长期留用就用 memory_write confirm（只读检索本身不刷新确认期）。')
        }
        if (typeof value.traceError === 'string' && value.traceError !== '') {
          lines.push(`（留痕失败：${value.traceError}）`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!isEligible(agent)) throw new Error('memory_search 仅在 Memory Assistant 顶层会话中可用')
      return ctx.memoryStore.search(agent, { query: args.query, zone: args.zone, limit: args.limit })
    },
  }
}

/** 仅 Memory Assistant 会话可见的受控写入/确认工具。 */
export function createMemoryWriteTool(ctx, isEligible, hooks = {}) {
  const notify = (agent, payload) => {
    try {
      hooks.onWrite?.(agent, payload)
    } catch {
      // 账本钩子失败不影响写入成功；它只影响本轮读数。
    }
  }
  return {
    name: 'memory_write',
    description: 'Write or update a managed long-term, cache, or core memory with a reuse trigger and source, or explicitly confirm reuse of an existing memory. An entry may also carry action triggers (situations) that make it fire before a matching tool call instead of waiting for a keyword: the call is denied once with this entry\'s summary and passes on retry. action=move demotes an entry into cache (only long → cache and core → cache are allowed), letting it decay with cache lifetime — a demoted entry is gone after about five wakes unless reconfirmed. The body holds only the entry text: the store prepends the title and summary and appends the source, and strips duplicated copies. period-log accepts at most 3 「第 N 期」 sections. A core entry with always=true is injected every turn as a standing constraint instead of waiting for a keyword match. The plugin validates the entry and synchronizes all indexes. Use zone=core only for an explicit durable user preference or an independently verified stable fact. Do not use this tool for routine chat or to report memory operations.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string', enum: ['write', 'confirm', 'move'],
          description: 'write creates/updates an entry; confirm records explicit reuse without changing its content; move demotes an entry into cache (only long → cache and core → cache). Omit for write.',
        },
        zone: { type: 'string', enum: ['cache', 'core', 'long'], description: 'Memory lifecycle and write-policy zone.' },
        id: { type: 'string', description: 'Stable safe slug for a new entry, or an existing id for update/confirm. Non-empty; new ids are validated as safe slugs by the store.' },
        trigger: { type: 'string', description: 'Concrete future situation and terms that should recall this entry. Required for write; non-empty, at most 200 characters.' },
        summary: { type: 'string', description: 'One bounded summary, at most 200 characters. Required for write.' },
        body: { type: 'string', description: 'Natural-language full memory, without raw logs. Required for write; non-empty, at most 20000 characters.' },
        source: { type: 'string', description: 'Observable origin, such as session id, turn range, or verified file. Required for write; non-empty, at most 2000 characters.' },
        aliases: { type: 'array', items: { type: 'string' }, description: 'Optional exact terms and aliases used by the offline matcher. At most 24 non-empty strings of 200 characters each.' },
        basePriority: { type: 'number', description: 'Optional initial cache priority from 0 to 1; defaults to 0.5. The store enforces the range.' },
        situations: {
          type: 'array',
          description: 'Optional action triggers for situational recall: each trigger fires before a matching tool call, denies that call once with this entry\'s summary, and lets the same action through on retry. kind=command matches the words of one command segment in order (not a regex); kind=path is a minimal glob (** crosses directories, * within a segment, ? one character) checked on write/edit/apply_patch paths; kind=tool matches a tool name exactly. Built-in shortcut names (git-commit, git-push, npm-publish, memory-write) expand into triggers. Omit to keep the existing triggers unchanged; pass [] to clear them.',
          items: {
            oneOf: [
              { type: 'string', enum: ['git-commit', 'git-push', 'npm-publish', 'memory-write'], description: 'Built-in shortcut name, expanded into a trigger when written.' },
              {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['command', 'path', 'tool'], description: 'Trigger family. Closed set: anything else is rejected at write time.' },
                  match: { type: 'string', description: 'Pattern for the chosen kind, 1-120 characters, non-empty. command: words matched in order; path: minimal glob; tool: exact tool name.' },
                },
                required: ['kind', 'match'],
                additionalProperties: false,
              },
            ],
          },
        },
        supersedes: { type: 'array', items: { type: 'string' }, description: 'Optional ids this entry replaces (core corrections). Superseded entries keep their file untouched but sink to the bottom of recall.' },
        evidenceType: { type: 'string', enum: ['user-explicit', 'verified-stable-fact'], description: 'Required for core: explicit user preference or verified stable fact.' },
        evidence: { type: 'string', description: 'Required for core: concrete user statement or reproducible verification evidence; non-empty, at most 10000 characters.' },
        always: { type: 'boolean', description: 'Optional, core only: request that this entry become a standing constraint injected every turn. It does NOT take effect immediately — the entry stays pending until the user themselves replies 「确认常驻 <id>」 in a real turn; only then is it promoted. Pass false to cancel. Rejected for cache/long.' },
      },
      oneOf: [
        {
          properties: { action: { enum: ['write'] } },
          required: ['zone', 'id', 'trigger', 'summary', 'body', 'source'],
        },
        {
          properties: { action: { enum: ['confirm'] } },
          required: ['action', 'id'],
        },
        {
          properties: { action: { enum: ['move'] } },
          required: ['action', 'id', 'zone'],
        },
      ],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['write', 'confirm', 'move'] },
          id: { type: 'string' },
          path: { type: 'string' },
          zone: { type: 'string', enum: ['cache', 'core', 'long'] },
          from: { type: 'string', enum: ['cache', 'core', 'long'] },
          to: { type: 'string', enum: ['cache', 'core', 'long'] },
          revision: { type: 'integer', description: 'Positive entry revision enforced by the store.' },
          currentWake: { type: 'integer', description: 'Current positive wake number enforced by the store.' },
          always: { type: 'string', enum: ['approved', 'pending', 'none'], description: 'Standing-constraint state after this write.' },
          alwaysRemoval: { type: 'boolean', description: 'True when removing a standing constraint still needs the user to confirm.' },
        },
        required: ['action', 'id', 'revision', 'currentWake'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.action === 'confirm'
          ? `已确认记忆复用：${value.id}（当前清醒期 ${value.currentWake}）。`
          : value.action === 'move'
            ? `已迁移受管记忆：${value.id}（${value.from ?? '?'} → ${value.to ?? value.zone ?? '?'}，${value.path ?? ''}）。`
            : `已写入受管记忆：${value.id}（${value.zone}，${value.path}）。${value.always === 'pending'
              ? `常驻标记还是待确认：请让用户自己回复「确认常驻 ${value.id}」，那一回合才会转正并进常驻块。`
              : value.alwaysRemoval === true
                ? `取消常驻待确认：它仍在每回合注入，请让用户回复「取消常驻 ${value.id}」才会撤下。`
                : value.always === 'approved' ? '常驻已生效。' : ''}`,
      }],
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (!isEligible(agent)) throw new Error('memory_write 仅在 Memory Assistant 顶层会话中可用')
      if (args.action !== undefined && args.action !== 'write' && args.action !== 'confirm' && args.action !== 'move') {
        throw new Error('memory_write action 仅支持 write、confirm 或 move（省略时视为 write）')
      }
      if (args.action === 'confirm') {
        const result = await ctx.memoryStore.confirmEntry(agent, args.id)
        if (result.found === false || !Number.isInteger(result.revision)) {
          throw new Error(`记忆条目不存在或已删除：${String(args.id)}`)
        }
        notify(agent, { action: 'confirm', id: args.id })
        return { action: 'confirm', ...result }
      }
      if (args.action === 'move') {
        const result = await ctx.memoryStore.moveEntry(agent, { id: args.id, zone: args.zone })
        notify(agent, { action: 'move', id: args.id, zone: args.zone })
        return { action: 'move', ...result }
      }
      const result = await ctx.memoryStore.writeEntry(agent, args)
      notify(agent, { action: 'write', id: result.id, zone: args.zone })
      return { action: 'write', ...result }
    },
  }
}
