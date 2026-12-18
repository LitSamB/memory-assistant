import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { setImmediate as immediate } from 'node:timers/promises'

import { apply, inject, name } from '../guard.js'
import { buildRecallPresentation } from '../recall.js'

const MARKER = '[[MEMORY-HANDOFF]]'

function userMessage(id, text, kind = 'user') {
  return {
    id,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind },
  }
}

function okScan(overrides = {}) {
  return {
    status: 'ok',
    scanId: 'scan-1',
    terms: ['项目x'],
    hits: [],
    actions: [],
    currentWake: 1,
    indexRevision: 1,
    ...overrides,
  }
}

async function settle() {
  await immediate()
  await immediate()
}

function fixture(config = {}) {
  const cwd = resolve('guard-test-workspace')
  const state = { wake: 1 }
  const calls = {
    scan: [],
    markInjected: [],
    markOpened: [],
    markCited: [],
    confirm: [],
    archive: [],
    maintain: [],
    appendPending: [],
    inject: [],
    warnings: [],
    llmRequests: [],
    resolveModelInfo: [],
  }
  const behavior = {
    scan: async () => okScan(),
    maintain: async () => ({ status: 'ok', deleted: [] }),
    pressure: () => undefined,
  }
  const agent = {
    id: 'session-1',
    session: {
      id: 'session-1',
      header: { agentPreset: 'memory-assistant', cwd },
      requestHeader() {
        return { config: { provider: 'test-provider', model: 'test-model', maxTokens: 1024 } }
      },
    },
    inject(message) { calls.inject.push(message) },
  }
  const listeners = new Map()
  const included = []
  const guards = []
  const leaseState = () => ({
    wake: state.wake,
    lease: { owner: agent.id, epoch: 0, heartbeat: new Date().toISOString() },
  })
  const ctx = {
    memoryKeeper: {
      async acquire() { return { role: 'owner', reason: 'claimed', state: leaseState() } },
      async renew() { return leaseState() },
      async readState() { return leaseState() },
      async archive(_agent, options) {
        calls.archive.push(options)
        state.wake += 1
        return {
          wake: state.wake,
          at: new Date().toISOString(),
          by: agent.id,
          idempotent: false,
          marker: options.marker,
          absorb: { absorbed: 0, retained: 0, warnings: [] },
        }
      },
      async appendPending(_agent, text) { calls.appendPending.push(text); return { path: 'pending/test.md' } },
      async release() { return leaseState() },
    },
    memoryStore: {
      async scan(_agent, input) {
        calls.scan.push(input)
        return behavior.scan(input)
      },
      async markInjected(_agent, scanId, ids, actionIds) { calls.markInjected.push({ scanId, ids, actionIds }) },
      async markOpened(_agent, id) { calls.markOpened.push(id) },
      async markCited(_agent, ids) { calls.markCited.push(ids) },
      async confirmEntry(_agent, id) { calls.confirm.push(id); return { id, revision: 2, currentWake: state.wake } },
      async writeEntry(_agent, args) {
        calls.write = (calls.write ?? 0) + 1
        return { id: args.id, path: `${args.zone}/${args.id}.md`, zone: args.zone, revision: 1, currentWake: state.wake }
      },
      async maintain() { calls.maintain.push({}); return behavior.maintain() },
    },
    tokenMeter: { contextPressure: () => behavior.pressure() },
    fs: {},
    llm: {
      async resolveModelInfo(provider, model) {
        calls.resolveModelInfo.push({ provider, model })
        return { defaultMaxTokens: 1024 }
      },
      async generate() { calls.llmRequests.push('generate'); throw new Error('not allowed') },
      async stream() { calls.llmRequests.push('stream'); throw new Error('not allowed') },
    },
    agentPresets: { presetForSession: session => session.header.agentPreset },
    workingDirectory: { get: () => cwd },
    tools: {
      include(registry) { included.push(registry); return () => {} },
      guard(guard) { guards.push(guard); return () => {} },
      get() { return undefined },
    },
    logger: { warn(message) { calls.warnings.push(message) } },
    effect(callback) { return callback() },
    on(event, listener) {
      const existing = listeners.get(event) ?? []
      existing.push(listener)
      listeners.set(event, existing)
      return () => {}
    },
    get(service) {
      if (service === 'agents') return { list: () => [agent], get: id => id === agent.id ? agent : undefined }
      return undefined
    },
  }

  apply(ctx, { presetId: 'memory-assistant', ...config })

  const toolsFor = target => included.length === 0 ? [] : [...included[0].getAll(target)]

  async function preStep({ messages, turn = 1, step = 1, decision } = {}) {
    const payload = {
      agent,
      messages: messages ?? [userMessage('message-1', '项目X')],
      turn,
      step,
      signal: new AbortController().signal,
      modelSelection: {},
    }
    const next = async () => {
      if (typeof decision === 'function') return decision(payload)
      return decision ?? { kind: 'enter', messages: payload.messages, startsRequestSeries: true }
    }
    const listenersForEvent = listeners.get('agent/pre-step') ?? []
    assert.equal(listenersForEvent.length, 1)
    return listenersForEvent[0](payload, next)
  }

  async function emit(event, ...args) {
    for (const listener of listeners.get(event) ?? []) await listener(...args)
  }

  return { agent, ctx, calls, behavior, toolsFor, guards, preStep, emit }
}

function scanText(decision) {
  return decision.messages
    .filter(message => message.source?.kind === 'memory-scan')
    .map(message => message.content[0].text)
    .join('\n')
}

function assistantEvent(text, { seq = 1, blocks } = {}) {
  return {
    type: 'assistant/message',
    seq,
    time: Date.now(),
    data: {
      turn: 1,
      step: 1,
      stream: [],
      message: {
        id: `assistant-${seq}`,
        role: 'assistant',
        source: { kind: 'model', provider: 'test', model: 'test' },
        content: blocks ?? [{ type: 'text', text }],
      },
    },
  }
}

test('guard 导出与 inject 包含 memoryStore/workingDirectory', () => {
  assert.equal(name, 'memory-guard')
  assert.ok(inject.includes('memoryStore'))
  assert.ok(inject.includes('workingDirectory'))
})

test('真实用户回合只扫描一次，工具续步不重复，候选插到触发消息之前', async () => {
  const env = fixture()
  env.behavior.scan = async () => okScan({
    hits: [{ id: 'project-x', zone: 'cache', trigger: '项目X', summary: '项目背景', path: 'cache/project-x.md', score: 6 }],
  })
  const first = await env.preStep()
  assert.equal(first.kind, 'enter')
  assert.equal(first.startsRequestSeries, true)
  assert.equal(first.messages.length, 2)
  assert.equal(first.messages[0].source.kind, 'memory-scan')
  assert.equal(first.messages[1].id, 'message-1')
  assert.match(scanText(first), /status=ok hits=1 actions=0/)
  assert.match(scanText(first), /cache\/project-x\.md/)
  assert.deepEqual(env.calls.markInjected, [{ scanId: 'scan-1', ids: ['project-x'], actionIds: [] }])

  const continued = await env.preStep({ step: 2 })
  assert.equal(continued.messages.length, 1)
  assert.equal(env.calls.scan.length, 1)
  assert.equal(env.calls.markInjected.length, 1)

  await env.preStep({ turn: 2, step: 1, messages: [userMessage('message-2', '另一个问题')] })
  assert.equal(env.calls.scan.length, 2)
  assert.equal(env.calls.llmRequests.length, 0)
})

test('retry 复用同一次扫描，reject 不记 injected，enter 后只记一次', async () => {
  const env = fixture()
  const rejected = await env.preStep({ decision: { kind: 'reject' } })
  assert.deepEqual(rejected, { kind: 'reject' })
  assert.equal(env.calls.scan.length, 1)
  assert.equal(env.calls.markInjected.length, 0)

  const accepted = await env.preStep({ step: 2 })
  assert.equal(accepted.kind, 'enter')
  assert.match(scanText(accepted), /status=ok hits=0 actions=0/)
  assert.equal(env.calls.scan.length, 1)
  assert.deepEqual(env.calls.markInjected, [{ scanId: 'scan-1', ids: [], actionIds: [] }])
})

test('扫描异常与 hits=0 明确区分，二者都不阻断 enter', async () => {
  const env = fixture()
  const zero = await env.preStep()
  assert.match(scanText(zero), /^memory-scan: status=ok hits=0 actions=0 \| 账本 写入0条 距上次\d+轮$/m)

  env.behavior.scan = async () => { throw new Error('private catalog path must not leak') }
  const failed = await env.preStep({ turn: 2, messages: [userMessage('message-2', '再次扫描')] })
  assert.equal(failed.kind, 'enter')
  assert.match(scanText(failed), /^memory-scan: status=error error=MEMORY_SCAN_FAILED \| 账本 写入0条 距上次\d+轮$/m)
  assert.doesNotMatch(scanText(failed), /hits=0|private catalog path/)
  assert.equal(env.calls.scan.length, 2)
})

test('账本读数：写入后计数增加，连续三轮无写入出现提醒', async () => {
  const env = fixture()
  const tool = env.toolsFor(env.agent).find(definition => definition.name === 'memory_write')
  assert.ok(tool, 'memory_write 工具应已注册')

  const first = await env.preStep({ turn: 1 })
  assert.match(scanText(first), /账本 写入0条 距上次1轮/)

  await tool.execute(
    { zone: 'cache', id: 'ledger-probe', trigger: 't', summary: 's', body: 'b', source: 'test' },
    { agent: env.agent },
  )
  const second = await env.preStep({ turn: 2, messages: [userMessage('message-2', '第二轮')] })
  assert.match(scanText(second), /账本 写入1条 距上次1轮/)

  const later = await env.preStep({ turn: 4, messages: [userMessage('message-4', '第四轮')] })
  assert.match(scanText(later), /账本 写入1条 距上次3轮；已连续3轮无写入/)
})

test('guard 直接采用 store 按相同配置生成的有界消息', async () => {
  const env = fixture()
  env.behavior.scan = async () => okScan({ message: 'memory-scan: status=ok hits=0 actions=0\n[custom-budget]' })
  const decision = await env.preStep()
  assert.equal(scanText(decision), 'memory-scan: status=ok hits=0 actions=0\n[custom-budget]')
})

test('openActions 首个 eligible 回合独立呈现，后续仅相关时呈现并记录实际 actionIds', async () => {
  const env = fixture()
  const action = { id: 'act-test', next: '运行测试', doneWhen: '测试通过', source: 'test/guard.test.js', status: 'open' }
  env.behavior.scan = async request => {
    const show = request.includeAllActions || request.input.includes('运行测试')
    const scan = okScan({ scanId: `scan-${request.turn}`, actions: show ? [action] : [] })
    return { ...scan, ...buildRecallPresentation(scan, { includeAllActions: request.includeAllActions }) }
  }
  const first = await env.preStep({ messages: [userMessage('message-1', '无关的新任务')] })
  assert.match(scanText(first), /id=act-test/)
  assert.equal(env.calls.scan[0].includeAllActions, true)
  assert.deepEqual(env.calls.markInjected[0], { scanId: 'scan-1', ids: [], actionIds: ['act-test'] })

  const second = await env.preStep({ turn: 2, messages: [userMessage('message-2', '仍然无关')] })
  assert.doesNotMatch(scanText(second), /id=act-test/)
  assert.equal(env.calls.scan[1].includeAllActions, false)

  const third = await env.preStep({ turn: 3, messages: [userMessage('message-3', '请继续运行测试')] })
  assert.match(scanText(third), /id=act-test/)
  assert.equal(env.calls.scan[2].includeAllActions, false)
  assert.deepEqual(env.calls.markInjected[2].actionIds, ['act-test'])
})

test('预算截断和 error-with-hits 只记实际呈现的 hits，未呈现条目不记 opened/cited', async () => {
  const env = fixture()
  const hits = [
    { id: 'one', zone: 'core', trigger: '记忆租约', summary: '摘要一', path: 'core/one.md', score: 8 },
    { id: 'two', zone: 'core', trigger: '记忆租约', summary: '摘要二', path: 'core/two.md', score: 8 },
  ]
  const scan = okScan({ hits })
  const oneOnly = buildRecallPresentation({ ...scan, hits: [hits[0]] })
  const presentation = buildRecallPresentation(scan, { maxInjectChars: oneOnly.message.length })
  assert.deepEqual(presentation.presentedHitIds, ['one'])
  env.behavior.scan = async () => ({ ...scan, ...presentation })
  const decision = await env.preStep()
  assert.match(scanText(decision), /core\/one\.md/)
  assert.doesNotMatch(scanText(decision), /core\/two\.md/)
  assert.deepEqual(env.calls.markInjected[0], { scanId: 'scan-1', ids: ['one'], actionIds: [] })

  await env.emit('tools/result', {
    name: 'read', agent: env.agent, arguments: { file_path: 'my-memories/core/two.md' },
  }, { isError: false })
  await env.emit('session/event', env.agent.session, assistantEvent('引用 core/two.md 不应记到未呈现条目'))
  await settle()
  assert.deepEqual(env.calls.markOpened, [])
  assert.deepEqual(env.calls.markCited, [])

  const failed = { ...okScan({ hits }), status: 'error', error: 'E_TRACE' }
  const failedPresentation = buildRecallPresentation(failed)
  env.behavior.scan = async () => ({ ...failed, ...failedPresentation })
  const errorDecision = await env.preStep({ turn: 2, messages: [userMessage('message-2', '再次扫描')] })
  assert.match(scanText(errorDecision), /status=error/)
  assert.deepEqual(env.calls.markInjected[1], { scanId: 'scan-1', ids: [], actionIds: [] })
})

test('空文本与纯附件真实用户消息也扫描为空，不读取附件正文', async () => {
  const env = fixture()
  const empty = await env.preStep({ messages: [userMessage('empty-message', '')] })
  assert.match(scanText(empty), /status=ok hits=0 actions=0/)
  const fileMessage = {
    id: 'file-message',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'file', attachment: { attachmentId: 'secret-attachment', name: 'secret.txt', bytes: 999 } }],
  }
  const withFile = await env.preStep({ turn: 2, messages: [fileMessage] })
  assert.match(scanText(withFile), /status=ok hits=0 actions=0/)
  assert.deepEqual(env.calls.scan.map(call => call.input), ['', ''])
  assert.equal(env.calls.scan.length, 2)
})

test('read 只记 opened，最终回复 id/path 只记 cited，均不确认复用', async () => {
  const env = fixture()
  env.behavior.scan = async () => okScan({
    hits: [{ id: 'observed', zone: 'cache', trigger: '观察条目', summary: '摘要', path: 'cache/observed.md', score: 6 }],
  })
  await env.preStep({ messages: [userMessage('message-1', '观察条目')] })

  await env.emit('tools/result', {
    name: 'read',
    agent: env.agent,
    arguments: { file_path: 'my-memories/cache/observed.md' },
  }, { isError: false })
  await settle()
  assert.deepEqual(env.calls.markOpened, ['observed'])

  const event = assistantEvent('参考 `observed` 与 `my-memories\\cache\\observed.md`。', {
    blocks: [{ type: 'reasoning', text: '内部推理不应作为引用' }, { type: 'text', text: '参考 `observed` 与 `my-memories\\cache\\observed.md`。' }],
  })
  await env.emit('session/event', env.agent.session, event)
  await env.emit('session/event', env.agent.session, event)
  await settle()
  assert.deepEqual(env.calls.markCited, [['observed']])

  await env.emit('session/event', env.agent.session, assistantEvent('not-observed 与 cache/observed.md.bak 不算精确引用', { seq: 2 }))
  await settle()
  assert.equal(env.calls.markCited.length, 1)
  await env.emit('session/event', env.agent.session, assistantEvent('See observed.', { seq: 3 }))
  await env.emit('session/event', env.agent.session, assistantEvent('See cache/observed.md.', { seq: 4 }))
  await settle()
  assert.deepEqual(env.calls.markCited, [['observed'], ['observed'], ['observed']])
  assert.deepEqual(env.calls.confirm, [])
})

test('交接标记只认最后一行：前面可以写告别，后面再有一句就不算', async () => {
  const env = fixture({ fallbackSteps: 99 })
  env.behavior.pressure = () => ({ pressureTokens: 10000, contextWindow: 10000 })
  await env.preStep()

  await env.emit('session/event', env.agent.session, assistantEvent(`晚安。\n${MARKER}\n还有一句`))
  await settle()
  assert.equal(env.calls.archive.length, 0, '标记之后还有内容时不应归档')

  await env.emit('session/event', env.agent.session, assistantEvent(`晚安，这一期就到这里。\n${MARKER}\n`))
  await settle()
  assert.deepEqual(env.calls.archive.map(call => call.marker), ['verified'], '告别行 + 末行标记应归档')
})

test('标记归档成功后维护 cache，维护失败只告警且仍发送收尾提示', async () => {
  const env = fixture({ fallbackSteps: 99 })
  env.behavior.pressure = () => ({ pressureTokens: 10000, contextWindow: 10000 })
  env.behavior.maintain = async () => { throw new Error('injected maintenance failure') }
  const entered = await env.preStep()
  assert.ok(entered.messages.some(message => message.source?.kind === 'memory-guard'
    && message.content[0].text.includes(MARKER)))

  await env.emit('session/event', env.agent.session, assistantEvent(`回答完成\n${MARKER}`))
  await settle()
  assert.deepEqual(env.calls.archive.map(call => call.marker), ['verified'])
  assert.equal(env.calls.maintain.length, 1)
  assert.equal(env.calls.appendPending.length, 0)
  assert.equal(env.calls.inject.length, 1)
  assert.match(env.calls.inject[0].content[0].text, /记忆交接完成/)
  assert.ok(env.calls.warnings.some(message => message.includes('cache 到期维护失败')))
})

test('fallback 归档成功分支同样维护 cache 并写 unverified pending', async () => {
  const env = fixture({ fallbackSteps: 1 })
  env.behavior.pressure = () => ({ pressureTokens: 10000, contextWindow: 10000 })
  await env.preStep()
  const fallback = await env.preStep({ step: 2 })
  assert.deepEqual(env.calls.archive.map(call => call.marker), ['unverified'])
  assert.equal(env.calls.maintain.length, 1)
  assert.equal(env.calls.appendPending.length, 1)
  assert.match(env.calls.appendPending[0], /unverified/)
  assert.equal(env.calls.scan.length, 1)
  assert.ok(fallback.messages.some(message => message.source?.kind === 'memory-guard'
    && message.content[0].text.includes('记忆交接需要人工检查')))
  assert.equal(env.calls.inject.length, 0)
  assert.equal(env.calls.llmRequests.length, 0)
})

test('标记归档收到 maintain status=error 时记录 retained/missing 且仍完成收尾', async () => {
  const env = fixture({ fallbackSteps: 99 })
  env.behavior.pressure = () => ({ pressureTokens: 10000, contextWindow: 10000 })
  env.behavior.maintain = async () => ({
    status: 'error',
    retained: [{ id: 'cache-x', reason: 'tombstone 写入失败' }],
    missing: ['cache-y'],
  })
  await env.preStep()
  await env.emit('session/event', env.agent.session, assistantEvent(`回答完成\n${MARKER}`))
  await settle()
  assert.deepEqual(env.calls.archive.map(call => call.marker), ['verified'])
  assert.equal(env.calls.inject.length, 1)
  assert.ok(env.calls.warnings.some(message => message.includes('tombstone 写入失败') && message.includes('cache-y')))
})

test('fallback 归档收到 maintain status=error 时同样告警且不改写归档结果', async () => {
  const env = fixture({ fallbackSteps: 1 })
  env.behavior.pressure = () => ({ pressureTokens: 10000, contextWindow: 10000 })
  env.behavior.maintain = async () => ({ status: 'error', retained: [{ id: 'cache-x', reason: '正文 CAS 删除失败' }], missing: [] })
  await env.preStep()
  await env.preStep({ step: 2 })
  assert.deepEqual(env.calls.archive.map(call => call.marker), ['unverified'])
  assert.equal(env.calls.appendPending.length, 1)
  assert.ok(env.calls.warnings.some(message => message.includes('正文 CAS 删除失败')))
})

test('memory_write 只授予 Memory Assistant 顶层会话（AgentToolRegistry 按会话 set）', async () => {
  const env = fixture()
  const namesFor = target => env.toolsFor(target).map(definition => definition.name)
  assert.ok(namesFor(env.agent).includes('memory_write'), 'memory_write 应授予目标会话')
  const definition = env.toolsFor(env.agent).find(tool => tool.name === 'memory_write')
  assert.equal(definition.name, 'memory_write')
  const other = {
    id: 'other',
    session: { id: 'other', header: { agentPreset: 'standard', cwd: resolve('other') } },
  }
  const child = {
    id: 'child',
    session: { id: 'child', header: { agentPreset: 'memory-assistant', origin: 'subagent' } },
  }
  assert.equal(namesFor(other).includes('memory_write'), false)
  assert.equal(namesFor(child).includes('memory_write'), false)
  await env.emit('agent/created', { agent: other })
  await env.emit('agent/created', { agent: child })
  assert.equal(namesFor(other).includes('memory_write'), false)
  assert.equal(namesFor(child).includes('memory_write'), false)
  await assert.rejects(definition.execute({ action: 'confirm', id: 'x' }, { agent: other }), /仅在 Memory Assistant/)
  await definition.execute({ action: 'confirm', id: 'x' }, { agent: env.agent })
  assert.deepEqual(env.calls.confirm, ['x'])
})

function handoffTool(env) {
  const found = env.toolsFor(env.agent).find(definition => definition.name === 'memory_handoff')
  assert.ok(found, 'memory_handoff 工具应已注册')
  return { definition: found }
}

test('memory_handoff 与 memory_write 一样只对 Memory Assistant 顶层会话开放', async () => {
  const env = fixture()
  const { definition } = handoffTool(env)
  assert.ok(env.toolsFor(env.agent).includes(definition))
  const other = {
    id: 'other',
    session: { id: 'other', header: { agentPreset: 'standard', cwd: resolve('other') } },
  }
  const child = {
    id: 'child',
    session: { id: 'child', header: { agentPreset: 'memory-assistant', origin: 'subagent' } },
  }
  assert.equal(env.toolsFor(other).some(tool => tool.name === 'memory_handoff'), false)
  assert.equal(env.toolsFor(child).some(tool => tool.name === 'memory_handoff'), false)
  await assert.rejects(definition.execute({}, { agent: other }), /仅在 Memory Assistant/)
})

test('preset 切换时收回或重新授予记忆工具', async () => {
  const env = fixture()
  assert.ok(env.toolsFor(env.agent).some(tool => tool.name === 'memory_write'))
  env.agent.session.header.agentPreset = 'standard'
  await env.emit('session/event', env.agent.session, { type: 'agent-preset/selected' })
  assert.equal(env.toolsFor(env.agent).some(tool => tool.name === 'memory_write'), false)
  env.agent.session.header.agentPreset = 'memory-assistant'
  await env.emit('session/event', env.agent.session, { type: 'agent-preset/selected' })
  assert.ok(env.toolsFor(env.agent).some(tool => tool.name === 'memory_write'))
})

test('主动交接：请求后下一步才注入整理指令，编号只在标记后推进', async () => {
  const env = fixture({ fallbackSteps: 99 })
  const { definition } = handoffTool(env)

  const idle = await env.preStep({ turn: 1, step: 1 })
  assert.equal(idle.messages.some(message => message.source?.kind === 'memory-guard'), false)
  assert.equal(env.calls.archive.length, 0)

  const requested = await definition.execute({}, { agent: env.agent })
  assert.equal(requested.status, 'requested')
  assert.equal(requested.wake, 1)
  // 工具本身不归档、不推进编号。
  assert.equal(env.calls.archive.length, 0)

  const armed = await env.preStep({ turn: 1, step: 2 })
  const instruction = armed.messages.find(message => message.source?.kind === 'memory-guard'
    && message.content[0].text.includes('第 1 次清醒期'))
  assert.ok(instruction, '下一个模型步应注入一次性整理指令')
  assert.match(instruction.content[0].text, /归档完成后 wake 会变为 2/)

  await env.emit('session/event', env.agent.session, assistantEvent(`整理完成\n${MARKER}`))
  await settle()
  assert.deepEqual(env.calls.archive.map(call => call.marker), ['verified'])
  assert.equal(env.calls.inject.length, 1)
  assert.match(env.calls.inject[0].content[0].text, /记忆交接完成/)
})

test('主动交接超时只提示不自动归档，编号不动，之后补标记仍按 verified 归档', async () => {
  const env = fixture({ fallbackSteps: 2 })
  const { definition } = handoffTool(env)

  await env.preStep({ turn: 1, step: 1 })
  await definition.execute({}, { agent: env.agent })
  await env.preStep({ turn: 1, step: 2 })
  const one = await env.preStep({ turn: 1, step: 3 })
  assert.equal(env.calls.archive.length, 0)
  assert.equal(one.messages.some(message => message.source?.kind === 'memory-guard'
    && message.content[0].text.includes('主动交接未完成')), false)

  const two = await env.preStep({ turn: 1, step: 4 })
  assert.equal(env.calls.archive.length, 0)
  assert.equal(env.calls.appendPending.length, 0)
  assert.equal(env.calls.inject.length, 0)
  const notice = two.messages.find(message => message.source?.kind === 'memory-guard'
    && message.content[0].text.includes('主动交接未完成'))
  assert.ok(notice, '超时只给提示，不归档')
  assert.match(notice.content[0].text, /编号没有推进/)

  await env.emit('session/event', env.agent.session, assistantEvent(`补上标记\n${MARKER}`))
  await settle()
  assert.deepEqual(env.calls.archive.map(call => call.marker), ['verified'])
})

test('memory_handoff 每会话一次，归档后不再受理', async () => {
  const env = fixture({ fallbackSteps: 99 })
  const { definition } = handoffTool(env)

  await env.preStep({ turn: 1, step: 1 })
  const first = await definition.execute({}, { agent: env.agent })
  assert.equal(first.status, 'requested')
  const repeat = await definition.execute({}, { agent: env.agent })
  assert.equal(repeat.status, 'already-requested')
  assert.match(repeat.message, /已经请求过交接/)

  await env.preStep({ turn: 1, step: 2 })
  assert.equal(env.calls.archive.length, 0)
  await env.emit('session/event', env.agent.session, assistantEvent(MARKER))
  await settle()
  assert.deepEqual(env.calls.archive.map(call => call.marker), ['verified'])

  const after = await definition.execute({}, { agent: env.agent })
  assert.equal(after.status, 'archived')
  assert.equal(env.calls.archive.length, 1)
})

test('memory_handoff 只有租约 owner 能调用，访客会被拒绝', async () => {
  const env = fixture()
  const { definition } = handoffTool(env)
  await env.preStep({ turn: 1, step: 1 })
  env.ctx.memoryKeeper.readState = async () => ({ wake: 2, lease: { owner: 'session-other', epoch: 3 } })
  await assert.rejects(definition.execute({}, { agent: env.agent }), /租约的持有者/)
  assert.equal(env.calls.archive.length, 0)
})

test('allowForcedHandoff=false 时不注册主动交接工具', () => {
  const env = fixture({ allowForcedHandoff: false })
  assert.equal(env.toolsFor(env.agent).some(definition => definition.name === 'memory_handoff'), false)
  assert.ok(env.toolsFor(env.agent).some(definition => definition.name === 'memory_write'))
})
