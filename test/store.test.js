import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import MemoryStore, { MemoryStore as NamedMemoryStore } from '../store.js'

const ROOT = 'my-memories'
const ALWAYS_HEADER = '常驻约束（硬规则，必须遵守；不是可选背景）：'

class MemoryFs {
  constructor(cwd) {
    this.cwd = cwd
    this.files = new Map()
    this.clock = 0
    this.failWrites = []
    this.afterWrite = undefined
  }

  key(target) {
    return resolve(typeof target === 'string' ? target : target.displayPath)
  }

  async resolve(absolute) {
    return { displayPath: resolve(absolute) }
  }

  async stat(target) {
    const file = this.files.get(this.key(target))
    return file === undefined ? undefined : { version: file.version }
  }

  async readText(target) {
    const file = this.files.get(this.key(target))
    if (file === undefined) throw Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' })
    return file.content
  }

  async writeText(target, content, expected) {
    const key = this.key(target)
    const failure = this.failWrites.find(item => key.includes(item.includes))
    if (failure) {
      if (failure.once) this.failWrites.splice(this.failWrites.indexOf(failure), 1)
      throw Object.assign(new Error(`injected write failure: ${key}`), { code: 'FS_INJECTED' })
    }
    const before = this.files.get(key)
    if (expected?.kind === 'createIfAbsent' && before !== undefined) {
      throw Object.assign(new Error('already exists'), { code: 'FS_ALREADY_EXISTS' })
    }
    if (expected?.kind === 'replaceIfVersion'
      && (before === undefined || before.version !== expected.version)) {
      throw Object.assign(new Error('stale version'), { code: 'FS_STALE_VERSION' })
    }
    const version = `v${++this.clock}`
    this.files.set(key, { content, version })
    if (this.afterWrite) await this.afterWrite({ key, content, version })
    return { version }
  }

  async deleteFile(target, expected) {
    const key = this.key(target)
    const before = this.files.get(key)
    if (before === undefined) throw Object.assign(new Error('not found'), { code: 'FS_NOT_FOUND' })
    const version = expected?.version ?? expected?.version?.version
    if (expected?.kind === 'replaceIfVersion') {
      throw Object.assign(new Error('unsupported expected shape'), { code: 'FS_STALE_VERSION' })
    }
    if (version !== undefined && before.version !== version) {
      throw Object.assign(new Error('stale version'), { code: 'FS_STALE_VERSION' })
    }
    this.files.delete(key)
  }

  async listDir() {
    return []
  }

  seed(cwd, relative, content) {
    const target = join(cwd, ROOT, ...relative.split('/'))
    const version = `v${++this.clock}`
    this.files.set(resolve(target), { content, version })
  }
}

async function fixture(t, config = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'memory-store-test-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const fs = new MemoryFs(cwd)
  const state = { wake: 1, lease: { owner: 'agent-1' } }
  const agent = { id: 'agent-1', session: { id: 'agent-1', cwd } }
  const ctx = {
    fs,
    workingDirectory: { get: session => session.cwd },
    memoryKeeper: { readState: async () => ({ ...state }) },
    reflect: { provide() {} },
    get() { return undefined },
    logger: { warn() {} },
  }
  const store = new MemoryStore(ctx, config)
  const target = relative => ({ displayPath: resolve(join(cwd, ROOT, ...relative.split('/'))) })
  const read = relative => fs.readText(target(relative))
  const seed = (relative, content) => fs.seed(cwd, relative, content)
  const catalog = async () => JSON.parse(await read('recall/catalog.json'))
  const exists = async relative => (await fs.stat(target(relative))) !== undefined
  const traces = async (path = 'trace/memory-scan.jsonl') => (await read(path))
    .trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  return { cwd, fs, state, agent, ctx, store, read, seed, catalog, exists, traces, target }
}

function args(zone, id = `${zone}-entry`) {
  return {
    id,
    zone,
    trigger: `${zone} trigger`,
    summary: `${zone} summary`,
    body: `${zone} body`,
    source: 'node:test',
    aliases: [`${zone} 别名`],
    ...(zone === 'core' ? { evidenceType: 'user-explicit', evidence: '用户明确说明' } : {}),
  }
}

test('导出 MemoryStore/default，静态 inject 与服务名正确', async t => {
  const env = await fixture(t)
  assert.equal(MemoryStore, NamedMemoryStore)
  assert.deepEqual(MemoryStore.inject, ['fs', 'workingDirectory', 'memoryKeeper'])
  assert.equal(env.store.name, 'memoryStore')
})

test('缺 trigger 与 core 缺 evidence/evidenceType 均在写文件前拒绝', async t => {
  const { store, agent, fs } = await fixture(t)
  await assert.rejects(store.writeEntry(agent, { ...args('cache'), trigger: '' }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(store.writeEntry(agent, { ...args('core'), evidence: '' }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(store.writeEntry(agent, { ...args('core'), evidenceType: 'guess' }), { code: 'MEMORY_BAD_ARGUMENT' })
  // aliases 为空等于写了一条永远不会被扫描命中的死记忆，写入前就拒绝。
  await assert.rejects(store.writeEntry(agent, { ...args('cache'), aliases: [] }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(store.writeEntry(agent, { ...args('core'), aliases: [] }), { code: 'MEMORY_BAD_ARGUMENT' })
  assert.equal(fs.files.size, 0)
})

test('cache/core/long 合法写入自动生成正文、catalog、L0 与各 zone index', async t => {
  const env = await fixture(t)
  for (const zone of ['cache', 'core', 'long']) {
    const result = await env.store.writeEntry(env.agent, args(zone))
    assert.equal(result.zone, zone)
    assert.equal(result.revision, 1)
    assert.equal(result.currentWake, 1)
    const dir = zone === 'long' ? 'long-term' : zone
    assert.equal(result.path, `${dir}/${zone}-entry.md`)
    const body = await env.read(result.path)
    assert.ok(body.includes('<!-- memory-entry'))
    assert.ok(body.includes(`${zone} body`))
    assert.ok(body.includes('来源：node:test'))
    const zoneIndex = await env.read(`${dir}/index.md`)
    assert.ok(zoneIndex.includes(`${zone} trigger | ${zone} summary | ${result.path}`))
  }
  const catalog = await env.catalog()
  assert.equal(catalog.entries.length, 3)
  assert.ok(catalog.entries.every(entry => entry.createdWake === 1 && entry.lastConfirmedWake === 1))
  assert.ok(catalog.entries.every(entry => entry.presentCount === 0 && entry.openCount === 0))
  const l0 = await env.read('recall/L0.md')
  assert.ok(l0.includes('cache/cache-entry.md'))
  assert.ok(l0.includes('core/core-entry.md'))
  assert.ok(l0.includes('long-term/long-entry.md'))
})

test('zone index 与 L0 分区同源：按召回顺序而不是 id 字母序', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-03T10:00:00.000Z') })
  const env = await fixture(t, { maxCacheLines: 1 })
  // cache：后写的更新鲜；字母序会给出 alpha 在前，正确顺序相反。
  await env.store.writeEntry(env.agent, args('cache', 'alpha-entry'))
  t.mock.timers.tick(60_000)
  await env.store.writeEntry(env.agent, args('cache', 'zulu-entry'))
  // core：字母序 alpha 在前，但 zulu 被命中两次，应排前面。
  await env.store.writeEntry(env.agent, args('core', 'alpha-quiet'))
  await env.store.writeEntry(env.agent, args('core', 'zulu-loud'))
  for (let index = 0; index < 2; index += 1) {
    await env.store.markInjected(env.agent, `scan-${index}`, ['zulu-loud'])
  }
  // markInjected 不重写索引，用一次受管写入触发 core 侧重排。
  await env.store.writeEntry(env.agent, { ...args('core', 'alpha-quiet') })

  const paths = text => text.split('\n').filter(line => line.includes(' | ')).map(line => line.split(' | ').pop().trim())
  assert.deepEqual(paths(await env.read('cache/index.md')), ['cache/zulu-entry.md', 'cache/alpha-entry.md'])
  assert.deepEqual(paths(await env.read('core/index.md')), ['core/zulu-loud.md', 'core/alpha-quiet.md'])

  const cacheSection = (await env.read('recall/L0.md')).split(/^## /m).find(section => section.startsWith('cache ·'))
  assert.ok(cacheSection.includes('cache/zulu-entry.md'))
  assert.ok(!cacheSection.includes('cache/alpha-entry.md'))
})

test('search 只读检索：命中、zone 过滤、预算、留痕，且不改计数与修订', async t => {
  const env = await fixture(t, { maxSearchHits: 2 })
  await env.store.writeEntry(env.agent, { ...args('cache', 'search-a'), trigger: '季度复盘', aliases: ['季度复盘'] })
  await env.store.writeEntry(env.agent, { ...args('core', 'search-b'), trigger: '季度复盘', aliases: ['季度复盘'], evidenceType: 'user-explicit', evidence: '用户明确说明' })
  await env.store.writeEntry(env.agent, { ...args('long', 'search-c'), trigger: '无关条目', aliases: ['无关词'] })
  const snapshot = async () => (await env.catalog()).entries
    .map(entry => [entry.id, entry.revision, entry.presentCount, entry.openCount])
  const before = await snapshot()

  const both = await env.store.search(env.agent, { query: '季度复盘' })
  assert.equal(both.hits.length, 2)
  // 不传 zone 时不能回 null：工具输出 schema 把它声明成 string。
  assert.equal(Object.hasOwn(both, 'zone'), false)
  assert.deepEqual(both.hits.map(hit => hit.id).sort(), ['search-a', 'search-b'])
  for (const hit of both.hits) {
    assert.ok(hit.summary.length > 0 && hit.path.startsWith(`${hit.zone === 'long' ? 'long-term' : hit.zone}/`))
    assert.equal(typeof hit.present, 'number')
  }

  const scoped = await env.store.search(env.agent, { query: '季度复盘', zone: 'core', limit: 1 })
  assert.deepEqual(scoped.hits.map(hit => hit.id), ['search-b'])
  assert.equal(scoped.zone, 'core')

  // 预算：maxSearchHits=2 时 limit 也不能突破上限。
  const capped = await env.store.search(env.agent, { query: '季度复盘', limit: 9 })
  assert.equal(capped.hits.length, 2)

  const empty = await env.store.search(env.agent, { query: '完全无关的词' })
  assert.deepEqual(empty.hits, [])

  const searches = (await env.traces()).filter(record => record.type === 'memory-search')
  assert.equal(searches.length, 4)
  assert.deepEqual(searches[0].hitIds.slice().sort(), ['search-a', 'search-b'])
  assert.deepEqual(searches[3].hitIds, [])
  assert.equal(searches[0].query, '季度复盘')

  // 只读：不写记忆、不动 present/open、不推进修订。
  assert.deepEqual(await snapshot(), before)
  await assert.rejects(env.store.search(env.agent, { query: '   ' }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(env.store.search(env.agent, { query: '季度复盘', zone: 'nope' }), { code: 'MEMORY_BAD_ARGUMENT' })
})

test('已有 id 更新保留 created/present/open，刷新 lastConfirmedWake 并 revision+1', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'stable-id'))
  await env.store.markInjected(env.agent, 'scan-1', ['stable-id'])
  await env.store.markOpened(env.agent, 'stable-id')
  env.state.wake = 4
  const result = await env.store.writeEntry(env.agent, { ...args('cache', 'stable-id'), body: 'updated body' })
  assert.equal(result.revision, 2)
  const entry = (await env.catalog()).entries.find(item => item.id === 'stable-id')
  assert.equal(entry.createdWake, 1)
  assert.equal(entry.presentCount, 1)
  assert.equal(entry.openCount, 1)
  assert.equal(entry.lastConfirmedWake, 4)
  assert.equal(entry.lastOpenedWake, 1)
})

test('moveEntry：long → cache 保留 id 与计数，旧正文删除、两侧索引与 L0 同步', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('long', 'move-me'))
  await env.store.markInjected(env.agent, 'scan-1', ['move-me'])
  assert.ok(await env.exists('long-term/move-me.md'))
  const moved = await env.store.moveEntry(env.agent, { id: 'move-me', zone: 'cache' })
  assert.equal(moved.from, 'long')
  assert.equal(moved.to, 'cache')
  assert.equal(moved.path, 'cache/move-me.md')
  assert.equal(moved.revision, 2)
  const entry = (await env.catalog()).entries.find(item => item.id === 'move-me')
  assert.equal(entry.zone, 'cache')
  assert.equal(entry.path, 'cache/move-me.md')
  assert.equal(entry.createdWake, 1)
  assert.equal(entry.presentCount, 1)
  assert.equal(await env.exists('long-term/move-me.md'), false)
  const body = await env.read('cache/move-me.md')
  assert.ok(body.includes('long body'))
  assert.ok(body.includes('"zone": "cache"'))
  assert.ok((await env.read('cache/index.md')).includes('cache/move-me.md'))
  assert.ok(!(await env.read('long-term/index.md')).includes('move-me'))
  assert.ok((await env.read('recall/L0.md')).includes('cache/move-me.md'))
})

test('moveEntry：core → cache 降级保留正文与 evidence，core 计数下降', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('core', 'wrong-zone'))
  const before = (await env.catalog()).entries.find(item => item.id === 'wrong-zone')
  assert.equal(before.zone, 'core')
  assert.ok(before.evidence.includes('用户明确说明'))
  assert.ok((await env.read('core/index.md')).includes('wrong-zone'))

  const moved = await env.store.moveEntry(env.agent, { id: 'wrong-zone', zone: 'cache' })
  assert.equal(moved.from, 'core')
  assert.equal(moved.to, 'cache')
  assert.equal(moved.path, 'cache/wrong-zone.md')

  const entry = (await env.catalog()).entries.find(item => item.id === 'wrong-zone')
  assert.equal(entry.zone, 'cache')
  assert.equal(entry.evidence, '用户明确说明')
  assert.equal(await env.exists('core/wrong-zone.md'), false)
  const body = await env.read('cache/wrong-zone.md')
  assert.ok(body.includes('core body'))
  assert.ok(body.includes('"zone": "cache"'))
  assert.ok(!(await env.read('core/index.md')).includes('wrong-zone'))
  assert.ok((await env.read('cache/index.md')).includes('cache/wrong-zone.md'))
  assert.ok((await env.read('recall/L0.md')).includes('cache/wrong-zone.md'))
})

test('moveEntry 只允许降级到 cache；cache → core/long、core → long 与同 zone 都拒绝', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'stay'))
  await env.store.writeEntry(env.agent, args('core', 'core-stay'))
  await assert.rejects(env.store.moveEntry(env.agent, { id: 'stay', zone: 'long' }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(env.store.moveEntry(env.agent, { id: 'stay', zone: 'core' }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(env.store.moveEntry(env.agent, { id: 'stay', zone: 'cache' }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(env.store.moveEntry(env.agent, { id: 'core-stay', zone: 'long' }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(env.store.writeEntry(env.agent, { ...args('long', 'stay') }), { code: 'MEMORY_BAD_ARGUMENT' })
})

test('body 里重复写的标题、摘要与来源在落盘时被去掉', async t => {
  const env = await fixture(t)
  const body = '# long trigger\n\nlong summary\n\n正文第一段。\n\n---\n\n来源：自己抄的'
  await env.store.writeEntry(env.agent, { ...args('long', 'dup-body'), body })
  const text = await env.read('long-term/dup-body.md')
  const lines = text.split('\n')
  assert.equal(lines.filter(line => line.trim() === '# long trigger').length, 1)
  assert.equal(lines.filter(line => line.trim() === 'long summary').length, 1)
  assert.equal(lines.filter(line => line.startsWith('来源：')).length, 1)
  assert.ok(text.includes('正文第一段。'))
})

test('期志正文最多 3 段「第 N 期」，多一段就拒绝写入', async t => {
  const env = await fixture(t)
  const three = '第 1 期：a\n\n第 2 期：b\n\n第 3 期：c'
  await env.store.writeEntry(env.agent, { ...args('long', 'period-log'), body: three })
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('long', 'period-log'), body: `${three}\n\n第 4 期：d` }),
    { code: 'MEMORY_BAD_ARGUMENT' },
  )
})

test('confirm 刷新 wake/revision；markOpened 只增加打开计数且不确认', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('long', 'confirm-me'))
  env.state.wake = 3
  assert.deepEqual(await env.store.confirmEntry(env.agent, 'confirm-me'), {
    id: 'confirm-me', currentWake: 3, revision: 2,
  })
  env.state.wake = 4
  await env.store.markOpened(env.agent, 'confirm-me')
  const entry = (await env.catalog()).entries[0]
  assert.equal(entry.lastConfirmedWake, 3)
  assert.equal(entry.lastOpenedWake, 4)
  assert.equal(entry.openCount, 1)
  assert.equal(entry.revision, 2)
  const traces = await env.traces()
  assert.equal(traces.at(-1).type, 'l2-open')
  assert.equal(traces.at(-1).scanId, null)
})

test('legacy 新旧索引自动重建 catalog，原正文和索引完全不改', async t => {
  const env = await fixture(t)
  env.seed('long-term/index.md', '# long\nProjectX | 使用 pnpm | long-term/project.md\n')
  env.seed('long-term/project.md', '# 项目约定\n正文原样。\n')
  env.seed('core/index.md', '# core\n- `core/theme.md` — 用户偏好深色主题\n')
  env.seed('core/theme.md', '# 深色主题\n核心正文原样。\n')
  const before = [...env.fs.files.entries()].map(([key, value]) => [key, value.content])
  const result = await env.store.scan(env.agent, { input: 'ProjectX', turn: 1, messageId: 'm-1' })
  assert.equal(result.status, 'ok')
  assert.ok(result.hits.some(hit => hit.id === 'project' && hit.path === 'long-term/project.md'))
  const catalog = await env.catalog()
  const theme = catalog.entries.find(entry => entry.path === 'core/theme.md')
  assert.equal(theme.legacy, true)
  assert.equal(theme.trigger, '深色主题')
  assert.equal(theme.summary, '用户偏好深色主题')
  const after = [...env.fs.files.entries()].filter(([key]) => !key.endsWith('catalog.json') && !key.endsWith('memory-scan.jsonl'))
  assert.deepEqual(after.map(([key, value]) => [key, value.content]), before)
})

test('scan 零命中、open actions、格式错误均如实返回，trace 不含完整用户输入', async t => {
  const env = await fixture(t)
  env.seed('short-term.md', '## 待验证动作\n- [open] act-1 | 运行测试 | 全部通过 | test/store.test.js\n')
  const secret = 'complete raw user sentence that must not be copied wholesale'
  const ok = await env.store.scan(env.agent, { input: secret, turn: 2, messageId: 'msg-2', includeAllActions: true })
  assert.equal(ok.status, 'ok')
  assert.deepEqual(ok.hits, [])
  assert.deepEqual(ok.actions.map(action => action.id), ['act-1'])
  const traceText = await env.read('trace/memory-scan.jsonl')
  assert.ok(!traceText.includes(secret))
  const traces = await env.traces()
  assert.equal(traces[0].type, 'memory-scan')
  assert.equal(traces[0].sessionId, 'agent-1')
  assert.deepEqual(traces[0].actionIds, ['act-1'])
  assert.equal(traces[0].turn, 2)

  env.seed('recall/catalog.json', '{broken json')
  const bad = await env.store.scan(env.agent, { input: secret, turn: 3, messageId: 'msg-3' })
  assert.equal(bad.status, 'error')
  assert.deepEqual(bad.hits, [])
  assert.ok(bad.error)
  const all = await env.traces()
  assert.equal(all.at(-1).status, 'error')
  assert.ok(!all.at(-1).error.includes(secret))
})

test('scan.message 使用 store 的 maxActions/maxInjectChars 配置', async t => {
  const env = await fixture(t, { maxActions: 1, maxInjectChars: 120 })
  await env.store.writeEntry(env.agent, args('cache', 'budget-entry'))
  env.seed('short-term.md', [
    '## 待验证动作',
    '- [open] act-1 | 第一项 | 完成 | test/store.test.js',
    '- [open] act-2 | 第二项 | 完成 | test/store.test.js',
  ].join('\n'))
  const scan = await env.store.scan(env.agent, {
    input: 'cache trigger', turn: 1, messageId: 'budget-message', includeAllActions: true,
  })
  assert.equal(scan.status, 'ok')
  assert.equal(scan.hits.length, 1)
  assert.equal(scan.actions.length, 1)
  assert.equal(typeof scan.message, 'string')
  assert.ok(scan.message.length <= 120, `actual length: ${scan.message.length}`)
  assert.match(scan.message, /^memory-scan: status=ok hits=1 actions=1/)
  const traces = await env.traces()
  assert.equal(traces[0].indexRevision, scan.indexRevision)
  assert.equal(traces[0].hits[0].zone, 'cache')
  assert.equal(traces[0].candidates[0].zone, 'cache')
})

test('cache 在 age 0..4 保留、age 5 墓碑后删除；core 同 age 不删除', async t => {
  for (let age = 0; age <= 5; age += 1) {
    await t.test(`age=${age}`, async t => {
      const env = await fixture(t)
      await env.store.writeEntry(env.agent, args('cache', 'cache-age'))
      await env.store.writeEntry(env.agent, args('core', 'core-safe'))
      env.state.wake = 1 + age
      const result = await env.store.maintain(env.agent)
      assert.equal(result.status, 'ok')
      assert.equal(await env.exists('cache/cache-age.md'), age < 5)
      assert.equal(await env.exists('core/core-safe.md'), true)
      const catalog = await env.catalog()
      assert.equal(catalog.entries.find(entry => entry.id === 'cache-age').status, age === 5 ? 'deleted' : 'active')
      assert.equal(catalog.entries.find(entry => entry.id === 'core-safe').status, 'active')
      if (age === 5) {
        const tombstones = await env.traces('graveyard/cache-tombstones.jsonl')
        const tombstone = tombstones.find(item => item.id === 'cache-age')
        assert.equal(tombstone.deletedWake, 6)
        assert.equal(tombstone.reason, 'cache-expired')
        assert.match(tombstone.bodyHash, /^[a-f0-9]{64}$/)
        assert.ok(!(await env.read('recall/L0.md')).includes('cache-age'))
      }
    })
  }
})

test('维护删除后 catalog 为 deleted，confirm 不能复活悬空条目', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'deleted-cache'))
  env.state.wake = 6
  const maintained = await env.store.maintain(env.agent)
  assert.equal(maintained.status, 'ok')
  assert.deepEqual(maintained.deleted, ['deleted-cache'])
  assert.equal((await env.catalog()).entries[0].status, 'deleted')
  const confirmation = await env.store.confirmEntry(env.agent, 'deleted-cache')
  assert.equal(confirmation.found, false)
  const scan = await env.store.scan(env.agent, { input: 'cache trigger', turn: 1, messageId: 'deleted-cache-scan' })
  assert.deepEqual(scan.hits, [])

  await env.store.writeEntry(env.agent, args('long', 'missing-long'))
  env.fs.files.delete(env.target('long-term/missing-long.md').displayPath)
  await assert.rejects(env.store.confirmEntry(env.agent, 'missing-long'), { code: 'MEMORY_ENTRY_MISSING' })
})

test('自定义周期同时作用于 scan 筛选与 maintain 删除边界', async t => {
  const env = await fixture(t, { protectedAge: 2, expireAge: 6 })
  await env.store.writeEntry(env.agent, args('cache', 'custom-cycle'))

  // 默认周期在 age=5 已到期；自定义周期仍应扫描命中且维护不删除。
  env.state.wake = 6
  const scan = await env.store.scan(env.agent, {
    input: 'cache trigger', turn: 1, messageId: 'custom-cycle-message',
  })
  assert.equal(scan.status, 'ok')
  assert.deepEqual(scan.hits.map(hit => hit.id), ['custom-cycle'])
  assert.equal(scan.hits[0].effectivePriority, 0.125)
  const retained = await env.store.maintain(env.agent)
  assert.equal(retained.status, 'ok')
  assert.deepEqual(retained.deleted, [])
  assert.equal(await env.exists('cache/custom-cycle.md'), true)
  assert.equal((await env.catalog()).entries[0].status, 'active')

  env.state.wake = 7
  const expired = await env.store.maintain(env.agent)
  assert.equal(expired.status, 'ok')
  assert.deepEqual(expired.deleted, ['custom-cycle'])
  assert.equal(await env.exists('cache/custom-cycle.md'), false)
  const after = await env.store.scan(env.agent, {
    input: 'cache trigger', turn: 2, messageId: 'custom-cycle-expired',
  })
  assert.deepEqual(after.hits, [])
})

test('tombstone 写入失败时正文绝不删除，catalog 已退出主动索引且可重试', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'doomed-cache'))
  env.state.wake = 6
  env.fs.failWrites.push({ includes: 'cache-tombstones.jsonl' })
  const failed = await env.store.maintain(env.agent)
  assert.equal(failed.status, 'error')
  assert.equal(failed.retained[0].id, 'doomed-cache')
  assert.equal(await env.exists('cache/doomed-cache.md'), true)
  assert.equal((await env.catalog()).entries[0].status, 'expired')
  assert.ok(!(await env.read('recall/L0.md')).includes('doomed-cache'))
  env.fs.failWrites.length = 0
  const retried = await env.store.maintain(env.agent)
  assert.equal(retried.status, 'ok')
  assert.equal(await env.exists('cache/doomed-cache.md'), false)
})

test('正文删除后 deleted-state 提交失败，重启维护凭 tombstone 恢复 catalog', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'doomed'))
  env.state.wake = 6
  env.fs.afterWrite = ({ key, content }) => {
    if (key !== env.target('recall/catalog.json').displayPath || !content.includes('"status": "expired"')) return
    env.fs.afterWrite = undefined
    // 第一次 expired 提交已经成功；只让删除正文后的 deleted 提交失败。
    env.fs.failWrites.push({ includes: join('recall', 'catalog.json'), once: true })
  }
  await assert.rejects(env.store.maintain(env.agent), { code: 'MEMORY_STORE_WRITE_FAILED' })
  assert.equal(await env.exists('cache/doomed.md'), false)
  assert.equal((await env.catalog()).entries[0].status, 'expired')
  assert.equal((await env.traces('graveyard/cache-tombstones.jsonl')).length, 1)

  // 新实例模拟进程重启：只能凭持久 tombstone 恢复，不能永久 missing。
  const restarted = new MemoryStore(env.ctx)
  const recovered = await restarted.maintain(env.agent)
  assert.equal(recovered.status, 'ok')
  assert.deepEqual(recovered.recovered, ['doomed'])
  assert.deepEqual(recovered.missing, [])
  assert.equal((await env.catalog()).entries[0].status, 'deleted')
  const again = await restarted.maintain(env.agent)
  assert.equal(again.status, 'ok')
  assert.deepEqual(again.missing, [])
})

test('expired 正文意外缺失且无匹配 tombstone 时保持错误，不静默恢复', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'missing-without-proof'))
  env.state.wake = 6
  env.fs.afterWrite = ({ key, content }) => {
    if (key !== env.target('recall/catalog.json').displayPath || !content.includes('"status": "expired"')) return
    env.fs.afterWrite = undefined
    env.fs.files.delete(env.target('cache/missing-without-proof.md').displayPath)
  }
  const first = await env.store.maintain(env.agent)
  assert.equal(first.status, 'error')
  assert.deepEqual(first.missing, ['missing-without-proof'])
  assert.deepEqual(first.recovered, [])
  assert.equal(await env.exists('graveyard/cache-tombstones.jsonl'), false)
  const second = await env.store.maintain(env.agent)
  assert.equal(second.status, 'error')
  assert.deepEqual(second.missing, ['missing-without-proof'])
  assert.equal((await env.catalog()).entries[0].status, 'expired')
})

test('路径逃逸、非法 id、非法 zone 均拒绝且不产生文件', async t => {
  const env = await fixture(t)
  for (const id of ['../escape', '/absolute', 'a/b', '..', 'bad id', 'a\\b']) {
    await assert.rejects(env.store.writeEntry(env.agent, args('cache', id)), { code: 'MEMORY_BAD_ARGUMENT' })
  }
  await assert.rejects(env.store.writeEntry(env.agent, { ...args('cache'), zone: 'other' }), { code: 'MEMORY_BAD_ARGUMENT' })
  assert.equal(env.fs.files.size, 0)
})

test('source/evidence/aliases 超长均在写入前拒绝', async t => {
  const env = await fixture(t)
  await assert.rejects(env.store.writeEntry(env.agent, {
    ...args('cache'), source: 'x'.repeat(2001),
  }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(env.store.writeEntry(env.agent, {
    ...args('core'), evidence: 'x'.repeat(10001),
  }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(env.store.writeEntry(env.agent, {
    ...args('cache'), aliases: Array.from({ length: 25 }, (_, index) => `alias-${index}`),
  }), { code: 'MEMORY_BAD_ARGUMENT' })
  await assert.rejects(env.store.writeEntry(env.agent, {
    ...args('cache'), aliases: Array.from({ length: 21 }, (_, index) => `${index}-${'x'.repeat(189)}`),
  }), { code: 'MEMORY_BAD_ARGUMENT' })
  assert.equal(env.fs.files.size, 0)
})

test('trace 超过阈值后保留完整尾部 JSONL，所有行均可解析', async t => {
  const env = await fixture(t, { traceMaxBytes: 900, traceRetainBytes: 450 })
  for (let index = 0; index < 30; index += 1) {
    await env.store.markCited(env.agent, [`entry-${index}`, `padding-${'x'.repeat(20)}`])
  }
  const text = await env.read('trace/memory-scan.jsonl')
  assert.ok(Buffer.byteLength(text) <= 900)
  const lines = text.trim().split('\n')
  assert.ok(lines.length > 1)
  for (const line of lines) {
    const record = JSON.parse(line)
    assert.equal(record.type, 'cited')
  }
})

test('L0 序列化同时遵守 maxIndexLines 与 UTF-8 maxIndexBytes', async t => {
  const env = await fixture(t, { maxIndexLines: 60, maxIndexBytes: 160 })
  for (let index = 0; index < 5; index += 1) {
    await env.store.writeEntry(env.agent, {
      ...args('long', `long-${index}`),
      trigger: `触发-${index}`,
      summary: `总结-${'汉'.repeat(20)}`,
    })
  }
  const l0 = await env.read('recall/L0.md')
  assert.ok(Buffer.byteLength(l0) <= 160)
  assert.ok(l0.trim().split('\n').length <= 60)
  // 分区标题与指针行不含 ' | '；条目行必须恰好三段。
  for (const line of l0.trim().split('\n').filter(line => line.includes(' | '))) {
    assert.equal(line.split('|').length, 3)
  }
})

test('L0 每区按配额截断并给指针行，core 段优先列常被命中的条目', async t => {
  const env = await fixture(t, { maxCoreLines: 2, maxCacheLines: 1, maxLongLines: 1 })
  for (const id of ['core-quiet', 'core-loud', 'core-other']) {
    await env.store.writeEntry(env.agent, args('core', id))
  }
  await env.store.writeEntry(env.agent, args('cache', 'cache-a'))
  await env.store.writeEntry(env.agent, args('cache', 'cache-b'))
  // core-loud 连续三轮被扫描命中，presentCount 最高，应排在 core 段第一位。
  for (let index = 0; index < 3; index += 1) {
    await env.store.markInjected(env.agent, `scan-${index}`, ['core-loud'])
  }
  await env.store.writeEntry(env.agent, args('long', 'long-entry'))

  const l0 = await env.read('recall/L0.md')
  const sections = l0.split(/^## /m).filter(Boolean)
  const core = sections.find(section => section.startsWith('core ·'))
  const cache = sections.find(section => section.startsWith('cache ·'))
  assert.ok(core !== undefined && cache !== undefined)

  const coreLines = core.trim().split('\n').slice(1).filter(line => line.includes(' | '))
  assert.equal(coreLines.length, 2)
  assert.ok(coreLines[0].includes('core/core-loud.md'))
  assert.match(core, /… 其余 1 条见 core\/index\.md/)

  const cacheLines = cache.trim().split('\n').slice(1).filter(line => line.includes(' | '))
  assert.equal(cacheLines.length, 1)
  assert.match(cache, /… 其余 1 条见 cache\/index\.md/)
  assert.match(cache, /## cache · 2 条 · 全量见 cache\/index\.md|^cache · 2 条 · 全量见 cache\/index\.md/)
})

test('写入与 confirm 落 confirmedAt：同一期内后确认的条目排在 L0 前面', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-03T10:00:00.000Z') })
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'alpha-entry'))
  t.mock.timers.tick(60_000)
  await env.store.writeEntry(env.agent, args('cache', 'zulu-entry'))
  t.mock.timers.tick(60_000)
  await env.store.writeEntry(env.agent, args('long', 'long-entry'))

  const entries = (await env.catalog()).entries
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  assert.equal(byId.get('alpha-entry').confirmedAt, '2026-12-03T10:00:00.000Z')
  assert.equal(byId.get('zulu-entry').confirmedAt, '2026-12-03T10:01:00.000Z')
  assert.ok(Date.parse(byId.get('zulu-entry').confirmedAt) > Date.parse(byId.get('alpha-entry').confirmedAt))

  // 同一期（wake 1）内写入：字母序靠后的 zulu 因为确认更晚，应排在 L0 里更靠前。
  const l0 = await env.read('recall/L0.md')
  assert.ok(l0.indexOf('cache/zulu-entry.md') >= 0 && l0.indexOf('cache/alpha-entry.md') >= 0)
  assert.ok(l0.indexOf('cache/zulu-entry.md') < l0.indexOf('cache/alpha-entry.md'))

  // confirm 刷新确认时刻，排序随之翻转。
  t.mock.timers.tick(60_000)
  await env.store.confirmEntry(env.agent, 'alpha-entry')
  const confirmed = (await env.catalog()).entries.find(entry => entry.id === 'alpha-entry')
  assert.equal(confirmed.confirmedAt, '2026-12-03T10:03:00.000Z')
  const after = await env.read('recall/L0.md')
  assert.ok(after.indexOf('cache/alpha-entry.md') < after.indexOf('cache/zulu-entry.md'))
})

test('中途写失败抛出明确错误并逆序回滚，绝不假成功或留下半提交', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'before-failure'))
  const before = new Map([...env.fs.files].map(([key, value]) => [key, value.content]))
  env.fs.failWrites.push({ includes: join('recall', 'L0.md'), once: true })
  await assert.rejects(env.store.writeEntry(env.agent, args('long', 'half-commit')), error => {
    assert.equal(error.code, 'MEMORY_STORE_WRITE_FAILED')
    assert.match(error.message, /回滚/)
    return true
  })
  const after = new Map([...env.fs.files].map(([key, value]) => [key, value.content]))
  assert.deepEqual(after, before)
  assert.equal(await env.exists('long-term/half-commit.md'), false)
  assert.equal((await env.catalog()).entries.some(entry => entry.id === 'half-commit'), false)
})

test('回滚检测到并发修改时保留外部新正文，不用旧内容覆盖', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'stable'))
  env.fs.failWrites.push({ includes: join('recall', 'L0.md'), once: true })
  env.fs.afterWrite = ({ key, content }) => {
    if (key !== env.target('cache/stable.md').displayPath || !content.includes('updated body')) return
    env.fs.afterWrite = undefined
    env.seed('cache/stable.md', 'EXTERNAL-CONCURRENT-WRITE')
  }
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('cache', 'stable'), body: 'updated body' }),
    error => error.code === 'MEMORY_STORE_WRITE_FAILED'
      && error.rollbackErrors.some(message => message.includes('并发修改')),
  )
  assert.equal(await env.read('cache/stable.md'), 'EXTERNAL-CONCURRENT-WRITE')
})

test('回滚检测到并发删除时不重新创建正文', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'deleted-externally'))
  env.fs.failWrites.push({ includes: join('recall', 'L0.md'), once: true })
  env.fs.afterWrite = ({ key, content }) => {
    if (key !== env.target('cache/deleted-externally.md').displayPath || !content.includes('updated body')) return
    env.fs.afterWrite = undefined
    env.fs.files.delete(env.target('cache/deleted-externally.md').displayPath)
  }
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('cache', 'deleted-externally'), body: 'updated body' }),
    error => error.code === 'MEMORY_STORE_WRITE_FAILED'
      && error.rollbackErrors.some(message => message.includes('外部删除')),
  )
  assert.equal(await env.exists('cache/deleted-externally.md'), false)
})

test('新建文件在回滚前被并发更新时不被删除', async t => {
  const env = await fixture(t)
  env.fs.failWrites.push({ includes: join('recall', 'L0.md'), once: true })
  env.fs.afterWrite = ({ key, content }) => {
    if (key !== env.target('cache/new-entry.md').displayPath || !content.includes('cache body')) return
    env.fs.afterWrite = undefined
    env.seed('cache/new-entry.md', 'EXTERNAL-NEW-CONTENT')
  }
  await assert.rejects(
    env.store.writeEntry(env.agent, args('cache', 'new-entry')),
    error => error.code === 'MEMORY_STORE_WRITE_FAILED'
      && error.rollbackErrors.some(message => message.includes('并发修改')),
  )
  assert.equal(await env.read('cache/new-entry.md'), 'EXTERNAL-NEW-CONTENT')
})

test('markCited 只写明确引用 trace；markInjected 记录 unknown 且不刷新确认 wake', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'observed'))
  env.state.wake = 3
  await env.store.markCited(env.agent, ['observed'])
  await env.store.markInjected(env.agent, 'scan-observed', ['observed'], ['act-observed'])
  const entry = (await env.catalog()).entries[0]
  assert.equal(entry.lastConfirmedWake, 1)
  assert.equal(entry.presentCount, 1)
  const traces = await env.traces()
  assert.equal(traces.at(-2).type, 'cited')
  assert.deepEqual(traces.at(-2).ids, ['observed'])
  assert.equal(traces.at(-1).type, 'injected')
  assert.equal(traces.at(-1).scanId, 'scan-observed')
  assert.deepEqual(traces.at(-1).presentedActionIds, ['act-observed'])
  assert.equal(traces.at(-1).adoption, 'unknown')
})

test('常驻要用户确认才生效：写入只是待确认，用户打出「确认常驻 <id>」当回合转正', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, {
    ...args('core', 'build-it-step-by-step'),
    always: true,
    trigger: '分步实现',
    aliases: ['一部分一部分'],
    summary: '用户要一部分一部分来',
  })

  // 写完之后还没生效：不进常驻块，只在状态行挂一个 always_pending。
  const pendingScan = await env.store.scan(env.agent, { input: '今天天气不错', turn: 1, messageId: 'm-1' })
  assert.deepEqual(pendingScan.presentedAlwaysIds, [])
  assert.deepEqual(pendingScan.alwaysPendingIds, ['build-it-step-by-step'])
  assert.match(pendingScan.message, /always_pending=1/)
  assert.ok(!pendingScan.message.includes('常驻约束'))

  // 别的 id、或者模型自己说一句都不算同意。
  const wrong = await env.store.scan(env.agent, { input: '确认常驻 别的条目', turn: 2, messageId: 'm-2' })
  assert.deepEqual(wrong.presentedAlwaysIds, [])

  // 用户真打了这一句：同一回合就转正并进块。
  const approved = await env.store.scan(env.agent, { input: '确认常驻 build-it-step-by-step', turn: 3, messageId: 'm-3' })
  assert.deepEqual(approved.presentedAlwaysIds, ['build-it-step-by-step'])
  assert.deepEqual(approved.alwaysPendingIds, [])
  assert.ok(approved.message.includes('常驻约束（硬规则，必须遵守；不是可选背景）：'))

  const trace = (await env.traces()).find(item => item.type === 'memory-scan' && item.turn === 3)
  assert.deepEqual(trace.alwaysPromoted, ['build-it-step-by-step'])
  assert.deepEqual(trace.alwaysIds, ['build-it-step-by-step'])

  // 转正之后每回合都在，而且不重复进 hits。
  const later = await env.store.scan(env.agent, { input: '分步实现，一部分一部分来', turn: 4, messageId: 'm-4' })
  assert.deepEqual(later.presentedAlwaysIds, ['build-it-step-by-step'])
  assert.deepEqual(later.hits, [])
})

test('已生效的常驻规则不能原地改摘要：改内容要走「撤下 + 重新申请」', async t => {
  const env = await fixture(t)
  const base = {
    ...args('core', 'frozen-rule'),
    always: true,
    trigger: '冻结的规则',
    aliases: ['冻结'],
    summary: '第一条规则',
  }
  await env.store.writeEntry(env.agent, base)
  await env.store.scan(env.agent, { input: '确认常驻 frozen-rule', turn: 2, messageId: 'm-2' })
  const before = await env.read('core/frozen-rule.md')

  // 改摘要 → 拒写，文件一字未动（闸门锁的正是「借改写之名换掉已批准的规则」）。
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...base, summary: '第二条规则' }),
    /不能原地改摘要/,
  )
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...base, summary: '第二条规则' }),
    error => error.code === 'MEMORY_ALWAYS_SUMMARY_LOCKED',
  )
  assert.equal(await env.read('core/frozen-rule.md'), before)

  // 摘要不变、只改正文与别名 → 允许：正文进不了常驻块，属弱实质。
  await env.store.writeEntry(env.agent, { ...base, body: '正文改了', aliases: ['冻结', '冻住'] })
  const after = await env.read('core/frozen-rule.md')
  assert.notEqual(after, before)
  assert.ok(after.includes('第一条规则'))

  // 传 always:false 只是登记待撤下：规则继续生效，摘要仍不可改。
  const requested = await env.store.writeEntry(env.agent, { ...base })
  assert.equal(requested.always, 'approved')
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...base, summary: '第三条规则' }),
    /不能原地改摘要/,
  )
})

test('situations：类型封闭参数开放、不传沿用旧值、可按 kind 同步取规则', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, {
    ...args('core', 'sit-rule'),
    situations: ['git-commit', { kind: 'path', match: '**/.env*' }, { kind: 'command', match: 'pnpm publish' }],
  })
  const stored = (await env.catalog()).entries.find(item => item.id === 'sit-rule').situations
  // 快捷名在写入时就展开成触发器；重复的按 kind+match 去重。
  assert.deepEqual(stored, [
    { kind: 'command', match: 'git commit' },
    { kind: 'path', match: '**/.env*' },
    { kind: 'command', match: 'pnpm publish' },
  ])

  // 写完就该有：不等下一次 catalog 读（0.4.1 修的就是这个窗口）。
  assert.deepEqual(env.store.situationRules('command'), [
    { id: 'sit-rule', summary: 'core summary', kind: 'command', match: 'git commit' },
    { id: 'sit-rule', summary: 'core summary', kind: 'command', match: 'pnpm publish' },
  ])
  assert.deepEqual(env.store.situationRules('path'), [
    { id: 'sit-rule', summary: 'core summary', kind: 'path', match: '**/.env*' },
  ])

  // 再读一次 catalog 也不该变（幂等）。
  await env.store.scan(env.agent, { input: '无关输入', turn: 1, messageId: 'm-1' })
  assert.deepEqual(env.store.situationRules('command'), [
    { id: 'sit-rule', summary: 'core summary', kind: 'command', match: 'git commit' },
    { id: 'sit-rule', summary: 'core summary', kind: 'command', match: 'pnpm publish' },
  ])
  assert.deepEqual(env.store.situationRules('path'), [
    { id: 'sit-rule', summary: 'core summary', kind: 'path', match: '**/.env*' },
  ])

  // 类型封闭：未知 kind、空 match、不认识的快捷名都被拒。
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'sit-bad'), situations: [{ kind: 'regex', match: 'x' }] }),
    /kind 只能是/,
  )
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'sit-bad'), situations: [{ kind: 'command', match: '  ' }] }),
    /match 不能为空/,
  )
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'sit-bad'), situations: ['rm-rf'] }),
    /不认识/,
  )
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'sit-bad'), situations: 'git-commit' }),
    /必须是数组/,
  )

  // 不传 situations 时沿用旧值（更新不该默默清掉触发器）。
  await env.store.writeEntry(env.agent, { ...args('core', 'sit-rule'), body: '新正文' })
  assert.equal(
    (await env.catalog()).entries.find(item => item.id === 'sit-rule').situations.length,
    3,
  )
})

test('situations：更新里新加的触发器，写完立刻能被同步索引读到（0.4.1 刷新窗口）', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, args('cache', 'sit-live'))
  assert.deepEqual(env.store.situationRules('tool'), [])

  await env.store.writeEntry(env.agent, {
    ...args('cache', 'sit-live'),
    situations: [{ kind: 'tool', match: 'pwsh' }],
  })
  // 关键：没有 scan()、没有第二次读 catalog——写完这一刻就该生效，
  // 否则「用户刚加完规矩、当场做那个动作」会漏拦一次。
  assert.deepEqual(env.store.situationRules('tool'), [
    { id: 'sit-live', summary: 'cache summary', kind: 'tool', match: 'pwsh' },
  ])
})

test('always 只在 core 合法，摘要超 80 字拒写，失败不落文件', async t => {
  const env = await fixture(t)
  for (const zone of ['cache', 'long']) {
    await assert.rejects(
      env.store.writeEntry(env.agent, { ...args(zone, `${zone}-always`), always: true }),
      { code: 'MEMORY_BAD_ARGUMENT' },
    )
  }
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'bool-always'), always: 'yes' }),
    { code: 'MEMORY_BAD_ARGUMENT' },
  )
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'long-summary'), always: true, summary: '规'.repeat(81) }),
    { code: 'MEMORY_BAD_ARGUMENT' },
  )
  assert.equal(env.fs.files.size, 0)

  const edge = await env.store.writeEntry(env.agent, { ...args('core', 'edge-summary'), always: true, summary: '规'.repeat(80) })
  assert.equal(edge.always, 'pending')
  const entry = (await env.catalog()).entries.find(item => item.id === 'edge-summary')
  assert.equal(entry.alwaysPending, true)
  assert.equal(Object.hasOwn(entry, 'always'), false)
  assert.ok((await env.read('core/edge-summary.md')).includes('"alwaysPending": true'))
})

test('待确认也计入条数与预算：超上限或装不下都拒写，不落文件', async t => {
  const env = await fixture(t, { maxAlwaysEntries: 2, maxAlwaysChars: 120 })
  await env.store.writeEntry(env.agent, { ...args('core', 'rule-a'), always: true, summary: 'A'.repeat(20) })
  await env.store.writeEntry(env.agent, { ...args('core', 'rule-b'), always: true, summary: 'B'.repeat(20) })
  const before = (await env.catalog()).entries.length

  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'rule-c'), always: true, summary: 'C'.repeat(10) }),
    { code: 'MEMORY_BAD_ARGUMENT', message: /常驻条数超过上限 2/ },
  )
  assert.equal((await env.catalog()).entries.length, before)

  const tight = await fixture(t, { maxAlwaysChars: 120 })
  await tight.store.writeEntry(tight.agent, { ...args('core', 'rule-a'), always: true, summary: 'A'.repeat(20) })
  await assert.rejects(
    tight.store.writeEntry(tight.agent, { ...args('core', 'rule-b'), always: true, summary: 'B'.repeat(60) }),
    { code: 'MEMORY_BAD_ARGUMENT', message: /常驻块超出预算：需要 126\/120 字符/ },
  )
  const catalog = await tight.catalog()
  assert.equal(catalog.entries.some(entry => entry.id === 'rule-b'), false)
})

test('批准后的常驻块不占 maxHits，也不因总预算被裁', async t => {
  const env = await fixture(t, { maxHits: 1 })
  await env.store.writeEntry(env.agent, {
    ...args('core', 'standing-rule'), always: true, trigger: '常驻规则', aliases: ['硬规则'], summary: '硬规则摘要',
  })
  await env.store.writeEntry(env.agent, { ...args('cache', 'hit-a'), trigger: '季度复盘', aliases: ['季度复盘'] })
  const approved = await env.store.scan(env.agent, { input: '确认常驻 standing-rule', turn: 1, messageId: 'm-1' })
  assert.deepEqual(approved.presentedAlwaysIds, ['standing-rule'])

  const scan = await env.store.scan(env.agent, { input: '季度复盘', turn: 2, messageId: 'm-2' })
  assert.deepEqual(scan.presentedAlwaysIds, ['standing-rule'])
  assert.deepEqual(scan.presentedHitIds, ['hit-a'])
  assert.match(scan.message, /^memory-scan: status=ok hits=1 actions=0 always=1$/m)
})

test('更新不传 always 保持原状态；撤下已生效的常驻要用户确认，待确认的可以直接取消', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, { ...args('core', 'keep-always'), always: true, summary: '第一版约束' })
  await env.store.scan(env.agent, { input: '确认常驻 keep-always', turn: 1, messageId: 'm-1' })

  // 只改正文、不传 always：仍是已批准；正文不是常驻块的内容，注入文本不变。
  await env.store.writeEntry(env.agent, { ...args('core', 'keep-always'), body: '更新后的正文', summary: '第一版约束' })
  assert.equal((await env.catalog()).entries.find(item => item.id === 'keep-always').always, true)
  const kept = await env.store.scan(env.agent, { input: '无关输入', turn: 2, messageId: 'm-2' })
  assert.deepEqual(kept.presentedAlwaysIds, ['keep-always'])
  assert.ok(kept.message.includes('summary=第一版约束'))

  // 改摘要要被拒：改一条规则的文字等于换一条规则（用户得先撤下再重新申请）。
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'keep-always'), summary: '第二版约束' }),
    { code: 'MEMORY_ALWAYS_SUMMARY_LOCKED' },
  )

  // 模型传 always:false 只是申请撤下：规则继续生效，状态行标 always_removal=1。
  const requested = await env.store.writeEntry(env.agent, { ...args('core', 'keep-always'), always: false, summary: '第一版约束' })
  assert.equal(requested.alwaysRemoval, true)
  const still = await env.store.scan(env.agent, { input: '无关输入', turn: 3, messageId: 'm-3' })
  assert.deepEqual(still.presentedAlwaysIds, ['keep-always'])
  assert.match(still.message, /always_removal=1/)

  // 用户确认取消，才真的撤下。
  const removed = await env.store.scan(env.agent, { input: '取消常驻 keep-always', turn: 4, messageId: 'm-4' })
  assert.deepEqual(removed.presentedAlwaysIds, [])
  assert.equal(Object.hasOwn((await env.catalog()).entries.find(item => item.id === 'keep-always'), 'always'), false)

  // 从未批准的待确认条目可以直接取消，不必等用户。
  await env.store.writeEntry(env.agent, { ...args('core', 'pending-rule'), always: true })
  await env.store.writeEntry(env.agent, { ...args('core', 'pending-rule'), always: false })
  const after = await env.store.scan(env.agent, { input: '无关输入', turn: 5, messageId: 'm-5' })
  assert.deepEqual(after.alwaysPendingIds, [])
})

test('常驻不能绕过确认搬走或取代：move 与 supersedes 都被拒', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, { ...args('core', 'keep-always'), always: true, summary: '约束' })
  await env.store.scan(env.agent, { input: '确认常驻 keep-always', turn: 1, messageId: 'm-1' })

  await assert.rejects(
    env.store.moveEntry(env.agent, { id: 'keep-always', zone: 'cache' }),
    { code: 'MEMORY_BAD_ARGUMENT', message: /常驻规则/ },
  )
  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'new-rule'), supersedes: ['keep-always'] }),
    { code: 'MEMORY_BAD_ARGUMENT', message: /supersedes 不能指向已生效的常驻条目/ },
  )
})

test('撤下后新条目接替：supersede 常驻前必须先让用户取消', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, { ...args('core', 'old-rule'), always: true, summary: '旧约束' })
  await env.store.scan(env.agent, { input: '确认常驻 old-rule', turn: 1, messageId: 'm-1' })

  await assert.rejects(
    env.store.writeEntry(env.agent, { ...args('core', 'new-rule'), always: true, summary: '新约束', supersedes: ['old-rule'] }),
    { code: 'MEMORY_BAD_ARGUMENT', message: /supersedes 不能指向已生效的常驻条目/ },
  )

  await env.store.scan(env.agent, { input: '取消常驻 old-rule', turn: 2, messageId: 'm-2' })
  await env.store.writeEntry(env.agent, {
    ...args('core', 'new-rule'), always: true, summary: '新约束', supersedes: ['old-rule'],
  })
  await env.store.scan(env.agent, { input: '确认常驻 new-rule', turn: 3, messageId: 'm-3' })

  const scan = await env.store.scan(env.agent, { input: '无关输入', turn: 4, messageId: 'm-4' })
  assert.deepEqual(scan.presentedAlwaysIds, ['new-rule'])
  assert.ok(!scan.message.includes('id=old-rule'))
})
test('读取侧仍会截断：配置改小后老数据标 always_truncated=1', async t => {
  const env = await fixture(t)
  await env.store.writeEntry(env.agent, { ...args('core', 'rule-a'), always: true, summary: 'A'.repeat(20) })
  await env.store.writeEntry(env.agent, { ...args('core', 'rule-b'), always: true, summary: 'B'.repeat(20) })
  await env.store.scan(env.agent, { input: '确认常驻 rule-a 确认常驻 rule-b', turn: 1, messageId: 'm-1' })

  const tight = new MemoryStore(env.ctx, { maxAlwaysChars: 60 })
  const scan = await tight.scan(env.agent, { input: '无关输入', turn: 2, messageId: 'm-2' })
  assert.equal(scan.constraintsTruncated, true)
  assert.equal(scan.alwaysTruncated, true)
  assert.match(scan.message, /always=1 always_truncated=1/)
  assert.deepEqual(scan.presentedAlwaysIds, ['rule-a'])
})
