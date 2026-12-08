import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'

import {
  canonicalToolPath,
  createMemorySearchTool,
  createMemoryWriteTool,
  installManagedWriteGuard,
  managedWriteDenial,
} from '../tooling.js'

function fixture() {
  const cwd = resolve('tooling-test-workspace')
  const agent = { id: 'eligible', session: { id: 'eligible', header: { cwd } } }
  const other = { id: 'other', session: { id: 'other', header: { cwd } } }
  const calls = { write: [], confirm: [], move: [] }
  const ctx = {
    workingDirectory: { get: session => session.header.cwd },
    memoryStore: {
      async writeEntry(_agent, args) {
        calls.write.push(args)
        return { id: args.id, path: `${args.zone === 'long' ? 'long-term' : args.zone}/${args.id}.md`, zone: args.zone, revision: 1, currentWake: 2 }
      },
      async confirmEntry(_agent, id) {
        calls.confirm.push(id)
        if (id === 'missing') return { id, currentWake: 2, found: false }
        return { id, revision: 3, currentWake: 2 }
      },
      async moveEntry(_agent, args) {
        calls.move.push(args)
        return { id: args.id, from: 'long', to: args.zone, path: `${args.zone}/${args.id}.md`, revision: 2, currentWake: 2 }
      },
    },
  }
  return { cwd, agent, other, calls, ctx }
}

function writeArgs(id = 'cache-entry') {
  return {
    action: 'write',
    zone: 'cache',
    id,
    trigger: '缓存触发',
    summary: '缓存摘要',
    body: '缓存正文',
    source: 'node:test',
  }
}

function guardFixture() {
  const values = fixture()
  let guard
  const registrationCtx = {
    ...values.ctx,
    tools: { registerGuard(callback) { guard = callback; return () => {} } },
  }
  registrationCtx.tools.guard = registrationCtx.tools.registerGuard
  installManagedWriteGuard(registrationCtx, candidate => candidate?.id === 'eligible')
  assert.equal(typeof guard, 'function')
  return { ...values, guard }
}

function guardExecution(name, filePath, agent) {
  if (name === 'apply_patch') {
    return { name, agent, arguments: { input: `*** Begin Patch\n*** Update File: ${filePath}\n*** End Patch` } }
  }
  return { name, agent, arguments: { file_path: filePath } }
}

/**
 * 按宿主支持的 schema 子集校验一个实际输出值。
 * 这条断言是为了拦「execute 返回了合法结果、却被宿主以 invalid output 拒掉」这类错：
 * 例如可选字段回了 null，而 schema 声明的是 string。
 */
function assertMatchesSchema(schema, value, path = 'value') {
  if (schema.type === 'object') {
    assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value), `${path} 应为对象`)
    for (const key of schema.required ?? []) assert.ok(Object.hasOwn(value, key), `${path}.${key} 缺失`)
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (!Object.hasOwn(value, key)) continue
      assertMatchesSchema(child, value[key], `${path}.${key}`)
    }
    if (schema.additionalProperties === false) {
      const allowed = new Set(Object.keys(schema.properties ?? {}))
      for (const key of Object.keys(value)) assert.ok(allowed.has(key), `${path}.${key} 不在 schema 里`)
    }
    return
  }
  if (schema.type === 'array') {
    assert.ok(Array.isArray(value), `${path} 应为数组`)
    for (const [index, item] of value.entries()) assertMatchesSchema(schema.items, item, `${path}[${index}]`)
    return
  }
  if (schema.type === 'string') assert.equal(typeof value, 'string', `${path} 应为 string`)
  if (schema.type === 'integer') assert.ok(Number.isInteger(value), `${path} 应为整数`)
  if (schema.type === 'number') assert.ok(Number.isFinite(value), `${path} 应为数字`)
  if (Array.isArray(schema.enum)) assert.ok(schema.enum.includes(value), `${path} 不在 enum 里`)
}

function assertHostSchemaSubset(schema, path = 'schema') {
  const supported = new Set([
    'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
    'description', 'title', 'default', 'examples',
  ])
  for (const key of Object.keys(schema)) {
    assert.ok(supported.has(key), `${path}.${key} 不是宿主支持的 schema 关键字`)
  }
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    assertHostSchemaSubset(child, `${path}.properties.${key}`)
  }
  for (const [index, child] of (schema.oneOf ?? []).entries()) {
    assertHostSchemaSubset(child, `${path}.oneOf[${index}]`)
  }
  if (schema.items) assertHostSchemaSubset(schema.items, `${path}.items`)
}

test('canonicalToolPath 解析相对路径，managedWriteDenial 只拒绝受管目录', () => {
  const { cwd, agent, ctx } = fixture()
  assert.equal(canonicalToolPath(ctx, agent, 'my-memories/cache/a.md'), resolve(cwd, 'my-memories/cache/a.md'))
  for (const path of [
    'my-memories/cache/a.md',
    'my-memories/core/a.md',
    'my-memories/long-term/a.md',
    'my-memories/recall/L0.md',
    'my-memories/recall/catalog.json',
  ]) {
    assert.match(managedWriteDenial(ctx, agent, path) ?? '', /memory_write/, path)
  }
  for (const path of [
    'my-memories/short-term.md',
    'my-memories/state.json',
    'my-memories/pending/note.md',
    'my-memories-cache/a.md',
    'src/cache/a.md',
  ]) {
    assert.equal(managedWriteDenial(ctx, agent, path), undefined, path)
  }
})

test('write/edit/apply_patch 守卫拒绝受管写入，其它工具和合格路径放行', () => {
  const { agent, other, guard } = guardFixture()

  assert.match(guard({ name: 'write', agent, arguments: { file_path: 'my-memories/cache/a.md' } }), /memory_write/)
  assert.match(guard({ name: 'edit', agent, arguments: { file_path: 'my-memories/core/a.md' } }), /memory_write/)
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/safe.js',
    '*** Delete File: my-memories/long-term/old.md',
    '*** End Patch',
  ].join('\n')
  assert.match(guard({ name: 'apply_patch', agent, arguments: { input: patch } }), /memory_write/)
  const movePatch = '*** Begin Patch\n*** Update File: my-memories/cache/a.md\n*** Move to: my-memories/cache/b.md\n*** End Patch'
  assert.match(guard({ name: 'apply_patch', agent, arguments: { input: movePatch } }), /memory_write/)
  for (const name of ['write', 'edit', 'apply_patch']) {
    for (const path of [
      'my-memories/short-term.md',
      'my-memories/short-term/a.md',
      'my-memories/state.json',
      'my-memories/state/a.md',
      'my-memories/pending/a.md',
      'my-memories-cache/cache/a.md',
      'src/cache/a.md',
    ]) {
      assert.equal(guard(guardExecution(name, path, agent)), undefined, `${name}: ${path}`)
    }
  }
  assert.equal(guard({ name: 'read', agent, arguments: { file_path: 'my-memories/cache/a.md' } }), undefined)
  assert.equal(guard({ name: 'write', agent: other, arguments: { file_path: 'my-memories/cache/a.md' } }), undefined)
})

test('Windows 下 write/edit/apply_patch 拒绝根目录、受管首段及驱动器大小写变体', { skip: process.platform !== 'win32' }, () => {
  const { cwd, agent, guard } = guardFixture()
  const absolute = resolve(cwd, 'my-memories/cache/a.md')
  const driveVariant = absolute.replace(/^([a-z]):/i, (_match, drive) => {
    const swapped = drive === drive.toLowerCase() ? drive.toUpperCase() : drive.toLowerCase()
    return `${swapped}:`
  })
  assert.notEqual(driveVariant, absolute)

  for (const name of ['write', 'edit', 'apply_patch']) {
    for (const path of [
      'MY-MEMORIES/cache/a.md',
      'my-memories/CACHE/a.md',
      'My-Memories/Core/a.md',
      driveVariant,
    ]) {
      assert.match(guard(guardExecution(name, path, agent)) ?? '', /memory_write/, `${name}: ${path}`)
    }
    for (const path of [
      'MY-MEMORIES/SHORT-TERM/a.md',
      'My-Memories/STATE/a.md',
      'my-memories/PENDING/a.md',
      'MY-MEMORIES-CACHE/CACHE/a.md',
    ]) {
      assert.equal(guard(guardExecution(name, path, agent)), undefined, `${name}: ${path}`)
    }
  }
})

test('POSIX 下路径与受管首段仍区分大小写', { skip: process.platform === 'win32' }, () => {
  const { agent, guard } = guardFixture()
  for (const name of ['write', 'edit', 'apply_patch']) {
    for (const path of ['MY-MEMORIES/cache/a.md', 'my-memories/CACHE/a.md', 'My-Memories/Core/a.md']) {
      assert.equal(guard(guardExecution(name, path, agent)), undefined, `${name}: ${path}`)
    }
  }
})

test('memory_write parameters/output 按 action 声明必填字段且仅使用宿主 schema 子集', () => {
  const { ctx } = fixture()
  const tool = createMemoryWriteTool(ctx, () => true)
  const { oneOf } = tool.parameters

  assert.equal(oneOf.length, 3)
  const [write, confirm, move] = oneOf
  assert.deepEqual(write.properties.action.enum, ['write'])
  assert.deepEqual(write.required, ['zone', 'id', 'trigger', 'summary', 'body', 'source'])
  assert.equal(write.required.includes('action'), false)
  assert.deepEqual(confirm.properties.action.enum, ['confirm'])
  assert.deepEqual(confirm.required, ['action', 'id'])
  assert.deepEqual(move.properties.action.enum, ['move'])
  assert.deepEqual(move.required, ['action', 'id', 'zone'])
  const { situations } = tool.parameters.properties
  assert.equal(situations.type, 'array')
  assert.deepEqual(situations.items.oneOf[0].enum, ['git-commit', 'git-push', 'npm-publish', 'memory-write'])
  assert.deepEqual(situations.items.oneOf[1].properties.kind.enum, ['command', 'path', 'tool'])
  assert.deepEqual(situations.items.oneOf[1].required, ['kind', 'match'])
  assertHostSchemaSubset(tool.parameters, 'parameters')
  assertHostSchemaSubset(tool.output.schema, 'output.schema')
})

test('memory_write write/confirm/move 路由到受管存储，非目标会话不能执行', async () => {
  const { agent, other, calls, ctx } = fixture()
  const tool = createMemoryWriteTool(ctx, candidate => candidate?.id === 'eligible')
  assert.equal(tool.name, 'memory_write')
  assert.equal(tool.parameters.additionalProperties, false)

  const written = await tool.execute(writeArgs(), { agent })
  assert.equal(written.action, 'write')
  assert.equal(written.id, 'cache-entry')
  assert.equal(written.zone, 'cache')
  assert.equal(written.revision, 1)
  assert.equal(calls.write.length, 1)

  const confirmed = await tool.execute({ action: 'confirm', id: 'cache-entry' }, { agent })
  assert.deepEqual(confirmed, { action: 'confirm', id: 'cache-entry', revision: 3, currentWake: 2 })
  assert.deepEqual(calls.confirm, ['cache-entry'])
  await assert.rejects(tool.execute({ action: 'confirm', id: 'missing' }, { agent }), /不存在/)
  const moved = await tool.execute({ action: 'move', id: 'cache-entry', zone: 'cache' }, { agent })
  assert.deepEqual(moved, {
    action: 'move', id: 'cache-entry', from: 'long', to: 'cache', path: 'cache/cache-entry.md', revision: 2, currentWake: 2,
  })
  assert.deepEqual(calls.move, [{ id: 'cache-entry', zone: 'cache' }])
  await assert.rejects(tool.execute(writeArgs(), { agent: other }), /仅在 Memory Assistant/)
  assert.equal(calls.write.length, 1)
})

test('memory_write execute 省略 action 时写入，并拒绝所有非 write/confirm/move action', async () => {
  const { agent, calls, ctx } = fixture()
  const tool = createMemoryWriteTool(ctx, () => true)
  const implicitWrite = writeArgs()
  delete implicitWrite.action

  const written = await tool.execute(implicitWrite, { agent })
  assert.equal(written.action, 'write')
  assert.equal(calls.write.length, 1)

  for (const action of ['delete', 'WRITE', '', null, 0, false]) {
    await assert.rejects(
      tool.execute({ ...writeArgs(), action }, { agent }),
      /action.*write.*confirm/,
      `action=${String(action)}`,
    )
  }
  assert.equal(calls.write.length, 1)
  assert.equal(calls.confirm.length, 0)
})

test('memory_write 把 situations 原样交给存储：快捷名/触发器/空数组清空都透传', async () => {
  const { agent, calls, ctx } = fixture()
  const tool = createMemoryWriteTool(ctx, () => true)

  await tool.execute({ ...writeArgs('with-trigger'), situations: [{ kind: 'command', match: 'git commit' }] }, { agent })
  assert.deepEqual(calls.write.at(-1).situations, [{ kind: 'command', match: 'git commit' }])

  await tool.execute({ ...writeArgs('with-sugar'), situations: ['git-commit', 'memory-write'] }, { agent })
  assert.deepEqual(calls.write.at(-1).situations, ['git-commit', 'memory-write'])

  await tool.execute({ ...writeArgs('clear'), situations: [] }, { agent })
  assert.deepEqual(calls.write.at(-1).situations, [])

  await tool.execute(writeArgs('keep'), { agent })
  assert.equal(Object.hasOwn(calls.write.at(-1), 'situations'), false)
})

test('memory_search 只读路由、schema 合法、非目标会话拒绝，空命中也有提示', async () => {
  const { ctx, agent, other } = fixture()
  const searches = []
  ctx.memoryStore.search = async (_agent, args) => {
    searches.push(args)
    return { query: args.query, ...(args.zone ? { zone: args.zone } : {}), wake: 2, terms: ['旧事'], hits: [] }
  }
  const tool = createMemorySearchTool(ctx, candidate => candidate?.id === 'eligible')
  assert.equal(tool.name, 'memory_search')
  assert.deepEqual(tool.parameters.required, ['query'])
  assert.equal(tool.parameters.additionalProperties, false)
  assertHostSchemaSubset(tool.parameters, 'parameters')
  assertHostSchemaSubset(tool.output.schema, 'output.schema')

  const value = await tool.execute({ query: '旧事' }, { agent })
  assert.deepEqual(searches, [{ query: '旧事', zone: undefined, limit: undefined }])
  assertMatchesSchema(tool.output.schema, value)
  const rendered = tool.output.render({}, value)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].type, 'text')
  // 认出词但没命中：说清「识别到哪些词」，别让人以为记忆里没有。
  assert.match(rendered[0].text, /识别到 1 个词/)
  assert.match(rendered[0].text, /旧事/)
  // 认不出词（太泛或不在词表）：与上一种空结果分开说。
  const noTerms = tool.output.render({}, { query: '记忆', wake: 2, terms: [], hits: [] })
  assert.match(noTerms[0].text, /没有可检索的词/)
  assert.match(noTerms[0].text, /通用词/)
  assert.doesNotMatch(noTerms[0].text, /识别到 \d+ 个词/)

  const withHit = tool.output.render({}, {
    query: '旧事',
    wake: 2,
    hits: [{ id: 'a', zone: 'core', summary: '摘要', path: 'core/a.md', score: 4, present: 1, open: 0, age: 1, supersededBy: 'b' }],
  })
  assert.match(withHit[0].text, /core\/a\.md/)
  assert.match(withHit[0].text, /supersededBy=b/)

  // 线上踩过：不传 zone 时回了 null，宿主以 invalid output 拒绝整个工具调用。
  const withHitValue = {
    query: '旧事',
    wake: 2,
    terms: ['旧事'],
    hits: [{ id: 'a', zone: 'core', summary: '摘要', path: 'core/a.md', score: 4, present: 1, open: 0, age: 1 }],
  }
  assertMatchesSchema(tool.output.schema, withHitValue)
  assert.throws(
    () => assertMatchesSchema(tool.output.schema, { query: '旧事', zone: null, hits: [] }),
    /zone 应为 string/,
  )

  await assert.rejects(tool.execute({ query: '旧事' }, { agent: other }), /仅在 Memory Assistant/)
  assert.equal(searches.length, 1)
})

test('memory_write output.render 不额外调用模型，只渲染机器结果', async () => {
  const { agent, ctx } = fixture()
  const tool = createMemoryWriteTool(ctx, () => true)
  const value = await tool.execute(writeArgs(), { agent })
  const rendered = tool.output.render({}, value)
  assert.equal(rendered.length, 1)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /cache-entry/)
})

test('情境召回：命令/路径/工具三类触发器各拦一次，重试即放行', () => {
  const env = guardFixture()
  const rules = {
    command: [
      { id: 'ask-before-commit', summary: '提交前先问注释怎么写', match: 'git commit' },
      { id: 'custom-publish', summary: '用 pnpm 发布也要先问', match: 'pnpm publish' },
    ],
    path: [{ id: 'env-guard', summary: '改 .env 之前先确认', match: '**/.env*' }],
    tool: [{ id: 'plugin-careful', summary: '装插件前先看源码', match: 'plugin_manager' }],
  }
  env.ctx.memoryStore.situationRules = kind => rules[kind] ?? []
  const run = (name, args) => env.guard({ name, agent: env.agent, arguments: args })

  // 命令：顺序包含即命中（中间夹 flag 也算），同一条命令第二次放行。
  const commit = 'git -C repo commit -m "situations-probe"'
  assert.match(run('pwsh', { command: commit }), /situation=command/)
  assert.equal(run('pwsh', { command: commit }), undefined, '同一条命令第二次应放行')
  assert.equal(run('pwsh', { command: 'echo npm publish' }), undefined, '子串误伤：echo 里提到不该拦')

  // 自定义命令（用户自己的包管理器）也能命中。
  assert.match(run('pwsh', { command: 'pnpm -w publish --tag next' }), /用 pnpm 发布也要先问/)

  // 路径：文件类工具按 glob 命中；不相干的路径不管。
  assert.match(run('write', { file_path: '/x/app/.env.local' }), /改 \.env 之前先确认/)
  assert.equal(run('write', { file_path: '/x/app/src/index.js' }), undefined)

  // 工具名：精确匹配。
  assert.match(run('plugin_manager', { action: 'list_plugins' }), /装插件前先看源码/)

  // 与情境无关的工具不受影响。
  assert.equal(run('session_handoff', {}), undefined)
})
