import { Service } from '@deepseek-ai/cordis'
import { createHash, randomUUID } from 'node:crypto'
import { isAbsolute, join, posix, win32 } from 'node:path'
import {
  DEFAULT_RECALL_OPTIONS,
  buildRecallPresentation,
  cacheRetention,
  matchRecallEntries,
  parseOpenActions,
  selectAlwaysEntries,
  selectL0Entries,
  selectRecallActions,
} from './recall.js'

const ROOT_DIR = 'my-memories'
const CATALOG_PATH = 'recall/catalog.json'
const TRACE_PATH = 'trace/memory-scan.jsonl'
const L0_PATH = 'recall/L0.md'
const TOMBSTONE_PATH = 'graveyard/cache-tombstones.jsonl'
const ZONE_DIRS = { cache: 'cache', core: 'core', long: 'long-term' }
// 情境触发器（2026-12-06 改）：封闭的是**类型**（command / path / tool），参数开放——
// 外部用户不一定用我们想得到的那几个情境，词表一封闭，覆盖不到就成了硬缺口。
// 安全性不靠"词表小"：加触发器是"无效"而不是"豁免"，真正的豁免只有删规则，那有三格闸门锁着。
export const SITUATION_KINDS = Object.freeze(['command', 'path', 'tool'])
export const SITUATION_SUGAR = Object.freeze({
  'git-commit': { kind: 'command', match: 'git commit' },
  'git-push': { kind: 'command', match: 'git push' },
  'npm-publish': { kind: 'command', match: 'npm publish' },
  'memory-write': { kind: 'tool', match: 'memory_write' },
})

function normalizeSituation(value, where) {
  if (typeof value === 'string') {
    const sugar = SITUATION_SUGAR[value.trim()]
    if (sugar === undefined) {
      throw new MemoryStoreError(
        `${where} 里的情境名 ${JSON.stringify(value)} 不认识。内置快捷名只有 ${Object.keys(SITUATION_SUGAR).join(' / ')}；`
          + '自己的情境请写成 { kind: "command" | "path" | "tool", match: "..." }',
        'MEMORY_BAD_ARGUMENT',
      )
    }
    return { ...sugar }
  }
  if (!isRecord(value)) {
    throw new MemoryStoreError(`${where} 的每一项必须是快捷名字符串或 { kind, match }`, 'MEMORY_BAD_ARGUMENT')
  }
  const kind = typeof value.kind === 'string' ? value.kind.trim() : ''
  if (!SITUATION_KINDS.includes(kind)) {
    throw new MemoryStoreError(
      `${where} 的 kind 只能是 ${SITUATION_KINDS.join(' / ')}，收到 ${JSON.stringify(value.kind)}`,
      'MEMORY_BAD_ARGUMENT',
    )
  }
  const match = typeof value.match === 'string' ? value.match.trim() : ''
  if (match === '') throw new MemoryStoreError(`${where} 的 match 不能为空`, 'MEMORY_BAD_ARGUMENT')
  if (match.length > 120) throw new MemoryStoreError(`${where} 的 match 不能超过 120 字`, 'MEMORY_BAD_ARGUMENT')
  return { kind, match }
}
const SAFE_ID = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
/** 期志正文里的「第 N 期」段落头（阿拉伯数字或中文数字）。 */
const PERIOD_SECTION = /^\s*第\s*[0-9一二三四五六七八九十百]+\s*期/
const DEFAULT_TRACE_MAX_BYTES = 10 * 1024 * 1024
const DEFAULT_TRACE_RETAIN_BYTES = 8 * 1024 * 1024
/** memory_search 每条命中在工具输出里最多带多少字摘要。 */
const SEARCH_SUMMARY_CHARS = 160

export class MemoryStoreError extends Error {
  constructor(message, code, options = {}) {
    super(message, options)
    this.name = 'MemoryStoreError'
    this.code = code
    if (options.rollbackErrors) this.rollbackErrors = options.rollbackErrors
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function errorText(error) {
  const text = isRecord(error) && typeof error.message === 'string' ? error.message : String(error)
  return text.slice(0, 1000)
}

/**
 * 末次确认的墙钟时刻（ISO 8601）。清醒期只记录到「第几期」，同一期内多次写入
 * 无法区分先后，L0 只能退化成 id 字母序；这里落一个毫秒级时间戳给排序用。
 */
function confirmedStamp() {
  return new Date().toISOString()
}

function isConflict(error) {
  return isRecord(error) && (
    error.code === 'FS_STALE_VERSION'
    || error.code === 'FS_NOT_OBSERVED'
    || error.code === 'FS_ALREADY_EXISTS'
  )
}

function jsonText(value) {
  return `${JSON.stringify(value, null, 2)}\n`
}

function charLength(value) {
  return Array.from(value).length
}

function oneLine(value) {
  return value.replace(/\s+/g, ' ').replaceAll('|', '｜').trim()
}

function slugify(value) {
  const slug = value.normalize('NFKD').toLowerCase()
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug || 'memory'
}

function sessionIdOf(agent) {
  if (nonEmpty(agent?.id)) return agent.id
  if (nonEmpty(agent?.session?.id)) return agent.session.id
  return 'unknown'
}

function expectedFor(snapshot) {
  return snapshot.version === undefined
    ? { kind: 'createIfAbsent' }
    : { kind: 'replaceIfVersion', version: snapshot.version }
}

function activeEntry(entry) {
  return entry.status !== 'deleted' && entry.status !== 'expired'
}

function numericOption(value, fallback, { integer = true, minimum = 0, maximum = Number.POSITIVE_INFINITY } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum) return fallback
  const result = integer ? Math.floor(value) : value
  return Math.min(result, maximum)
}

/**
 * 用户确认常驻的暗号：「确认常驻 <id>」。
 * 只看用户自己打的字——模型的工具调用伪造不了这一句，所以这是代码层的同意闸门。
 */
const ALWAYS_APPROVAL_TOKEN = /确认常驻[：:\s]*([a-z0-9][a-z0-9-]*)/gi
const ALWAYS_REMOVAL_TOKEN = /取消常驻[：:\s]*([a-z0-9][a-z0-9-]*)/gi

function alwaysTokens(text, pattern) {
  const found = []
  for (const match of String(text ?? '').matchAll(pattern)) found.push(match[1].toLowerCase())
  return [...new Set(found)]
}

/** Managed, workspace-local storage for the three memory zones. */
export class MemoryStore extends Service {
  static inject = ['fs', 'workingDirectory', 'memoryKeeper']

  constructor(ctx, config = {}) {
    super(ctx, 'memoryStore')
    this.config = isRecord(config) ? { ...config } : {}
    this._tail = Promise.resolve()
    this._situationIndex = new Map()
  }

  _options() {
    const source = this.config
    const options = { ...DEFAULT_RECALL_OPTIONS }
    for (const key of ['maxIndexLines', 'maxIndexBytes', 'maxCoreLines', 'maxLongLines', 'maxCacheLines', 'maxHits', 'maxSearchHits', 'maxActions', 'maxInjectChars', 'maxAlwaysChars', 'maxAlwaysSummaryChars', 'maxAlwaysEntries', 'protectedAge', 'expireAge']) {
      if (typeof source[key] === 'number' && Number.isFinite(source[key]) && source[key] >= 0) {
        options[key] = Math.floor(source[key])
      }
    }
    options.maxIndexLines = numericOption(options.maxIndexLines, 60, { maximum: 60 })
    options.maxIndexBytes = numericOption(options.maxIndexBytes, 8192, { minimum: 1, maximum: 8192 })
    // L0 的分区配额：core 只增不减，不封顶就会把整页吃满；cache 自身有衰减退场，
    // long 目前只有期志一条。没配到的区仍受字节上限兜底。
    options.maxCoreLines = numericOption(options.maxCoreLines, 4, { maximum: 200 })
    options.maxLongLines = numericOption(options.maxLongLines, 1, { maximum: 200 })
    options.maxCacheLines = numericOption(options.maxCacheLines, 12, { maximum: 200 })
    // 模型主动检索（memory_search）一轮能拿回几条；比每回合自动注入的 maxHits 宽一点。
    options.maxSearchHits = numericOption(options.maxSearchHits, 5, { minimum: 1, maximum: 20 })
    options.protectedAge = numericOption(options.protectedAge, 1)
    options.expireAge = numericOption(options.expireAge, 5)
    // 期志（long-term/period-log）的硬窗口：正文里最多允许几段「第 N 期」。
    options.maxPeriodSections = numericOption(source.maxPeriodSections, 3, { minimum: 1, maximum: 10 })
    options.traceMaxBytes = numericOption(source.traceMaxBytes, DEFAULT_TRACE_MAX_BYTES, { minimum: 1 })
    options.traceRetainBytes = Math.min(
      numericOption(source.traceRetainBytes, DEFAULT_TRACE_RETAIN_BYTES, { minimum: 1 }),
      options.traceMaxBytes,
    )
    return options
  }

  _enqueue(operation) {
    const result = this._tail.then(operation)
    this._tail = result.then(() => undefined, () => undefined)
    return result
  }

  _sandboxPolicy(agent) {
    const sandboxPolicy = this.ctx.get?.('sandboxPolicy')
    if (!sandboxPolicy || typeof sandboxPolicy.resolve !== 'function') return undefined
    try {
      return sandboxPolicy.resolve({ session: agent.session })
    } catch (error) {
      this.ctx.logger?.warn?.(`[memory-store] 解析沙箱策略失败，按后端默认写入：${errorText(error)}`)
      return undefined
    }
  }

  _relative(path) {
    if (!nonEmpty(path) || path.includes('\\') || path.includes('\0')) {
      throw new MemoryStoreError(`非法记忆相对路径：${String(path)}`, 'MEMORY_BAD_ARGUMENT')
    }
    if (posix.isAbsolute(path) || win32.isAbsolute(path) || isAbsolute(path)) {
      throw new MemoryStoreError(`记忆路径必须是相对路径：${path}`, 'MEMORY_BAD_ARGUMENT')
    }
    if (posix.normalize(path) !== path || path.split('/').some(part => part === '..' || part === '.' || part === '')) {
      throw new MemoryStoreError(`记忆路径包含逃逸或冗余片段：${path}`, 'MEMORY_BAD_ARGUMENT')
    }
    return path
  }

  async _target(agent, relative) {
    this._relative(relative)
    const cwd = this.ctx.workingDirectory?.get(agent?.session)
    if (!nonEmpty(cwd) || !isAbsolute(cwd)) {
      throw new MemoryStoreError(`无法取得有效会话工作目录：${String(cwd)}`, 'MEMORY_NO_WORKING_DIRECTORY')
    }
    const absolute = join(cwd, ROOT_DIR, ...relative.split('/'))
    return this.ctx.fs.resolve(absolute, { cwd })
  }

  async _snapshot(agent, relative) {
    const target = await this._target(agent, relative)
    return this._snapshotTarget(target, relative)
  }

  async _snapshotTarget(target, relative) {
    const info = await this.ctx.fs.stat(target)
    if (info === undefined) return { path: relative, target, version: undefined, content: undefined }
    const content = await this.ctx.fs.readText(target)
    return { path: relative, target, version: info.version, content }
  }

  async _currentWake(agent) {
    const state = await this.ctx.memoryKeeper.readState(agent)
    if (!Number.isInteger(state?.wake) || state.wake < 1) {
      throw new MemoryStoreError('memoryKeeper 返回了无效 wake', 'MEMORY_STATE_INVALID')
    }
    return state.wake
  }

  /**
   * Best-effort multi-file commit. Every write is CAS guarded; already-written files
   * are restored in reverse order and newly-created files are removed on failure.
   */
  async _commit(agent, changes, baseSnapshots = new Map()) {
    const snapshots = new Map()
    for (const change of changes) {
      this._relative(change.path)
      snapshots.set(change.path, baseSnapshots.get(change.path) ?? await this._snapshot(agent, change.path))
    }

    const completed = []
    try {
      for (const change of changes) {
        const snapshot = snapshots.get(change.path)
        const outcome = await this.ctx.fs.writeText(
          snapshot.target,
          change.text,
          expectedFor(snapshot),
          undefined,
          this._sandboxPolicy(agent),
        )
        // 回滚只能撤销“本次写入产生的这个版本”，不能碰之后的并发版本。
        completed.push({ change, writtenVersion: outcome?.version })
      }
      // 情境召回要在工具执行前同步判定（guard 是同步的），而写入路径读的是「写之前」的
      // catalog：不在这里重建索引，刚写完的规矩就得等下一次 catalog 读才生效——用户当场
      // 加完规矩、当场做那个动作会漏拦一次（2026-12-06 / 第 7 期实测复现）。
      for (const change of changes) {
        if (change.path !== CATALOG_PATH) continue
        try {
          this._indexSituations(this._parseCatalog(change.text).entries)
        } catch {
          // 坏 JSON 交给读路径报错；写入本身已经成功，不在这里改判。
        }
      }
      return snapshots
    } catch (cause) {
      const rollbackErrors = []
      for (const { change, writtenVersion } of [...completed].reverse()) {
        const before = snapshots.get(change.path)
        try {
          const info = await this.ctx.fs.stat(change.target ?? before.target)
          if (writtenVersion === undefined) {
            rollbackErrors.push(`${change.path}: 无法确认本次写入版本，为避免覆盖并发数据而跳过回滚`)
            continue
          }
          if (info === undefined) {
            rollbackErrors.push(`${change.path}: 本次写入后文件已被外部删除，跳过回滚恢复`)
            continue
          }
          if (info.version !== writtenVersion) {
            rollbackErrors.push(`${change.path}: 本次写入后检测到并发修改，跳过回滚覆盖/删除`)
            continue
          }
          if (before.content === undefined) {
            await this.ctx.fs.deleteFile(
              before.target,
              { version: writtenVersion },
              undefined,
              this._sandboxPolicy(agent),
            )
          } else {
            await this.ctx.fs.writeText(
              before.target,
              before.content,
              { kind: 'replaceIfVersion', version: writtenVersion },
              undefined,
              this._sandboxPolicy(agent),
            )
          }
        } catch (error) {
          rollbackErrors.push(`${change.path}: ${errorText(error)}`)
        }
      }
      throw new MemoryStoreError(
        `记忆多文件写入失败，已执行回滚：${errorText(cause)}`
          + (rollbackErrors.length ? `；以下文件回滚也失败：${rollbackErrors.join('；')}` : ''),
        'MEMORY_STORE_WRITE_FAILED',
        { cause, rollbackErrors },
      )
    }
  }

  _parseCatalog(text) {
    let value
    try {
      value = JSON.parse(text)
    } catch (cause) {
      throw new MemoryStoreError('recall/catalog.json 不是合法 JSON', 'MEMORY_CATALOG_INVALID', { cause })
    }
    if (!isRecord(value) || !Array.isArray(value.entries)
      || !Number.isInteger(value.indexRevision) || value.indexRevision < 0) {
      throw new MemoryStoreError('recall/catalog.json 结构无效', 'MEMORY_CATALOG_INVALID')
    }
    const ids = new Set()
    for (const entry of value.entries) {
      if (!isRecord(entry) || !nonEmpty(entry.id) || !Object.hasOwn(ZONE_DIRS, entry.zone)
        || !nonEmpty(entry.trigger) || !nonEmpty(entry.summary) || !nonEmpty(entry.path)) {
        throw new MemoryStoreError('recall/catalog.json 含无效条目', 'MEMORY_CATALOG_INVALID')
      }
      if (ids.has(entry.id)) throw new MemoryStoreError(`catalog 条目 id 重复：${entry.id}`, 'MEMORY_CATALOG_INVALID')
      ids.add(entry.id)
      this._entryPath(entry.path, entry.zone)
      if (entry.status !== undefined && !['active', 'expired', 'deleted'].includes(entry.status)) {
        throw new MemoryStoreError(`catalog 条目 status 无效：${entry.id}`, 'MEMORY_CATALOG_INVALID')
      }
    }
    return { ...value, schema: value.schema ?? 1, entries: value.entries.map(entry => ({ ...entry })) }
  }

  _entryPath(path, zone) {
    this._relative(path)
    const prefix = `${ZONE_DIRS[zone]}/`
    if (!path.startsWith(prefix) || !path.endsWith('.md') || path.length <= prefix.length + 3) {
      throw new MemoryStoreError(`条目路径不在 ${ZONE_DIRS[zone]} 内或不是 Markdown：${path}`, 'MEMORY_BAD_ARGUMENT')
    }
    return path
  }

  async _readCatalog(agent, { persist = true } = {}) {
    const snapshot = await this._snapshot(agent, CATALOG_PATH)
    if (snapshot.content !== undefined) {
      const catalog = this._parseCatalog(snapshot.content)
      this._indexSituations(catalog.entries)
      return { ...snapshot, catalog }
    }

    const entries = await this._legacyEntries(agent)
    const catalog = { schema: 1, indexRevision: 1, entries }
    this._indexSituations(catalog.entries)
    if (!persist) return { ...snapshot, catalog }
    await this._commit(agent, [{ path: CATALOG_PATH, text: jsonText(catalog) }])
    const written = await this._snapshot(agent, CATALOG_PATH)
    return { ...written, catalog }
  }

  // 情境召回要在工具执行前同步判定，而 catalog 读取是异步的，所以每次读 catalog 顺手
  // 刷一份 kind -> [{id, summary, match}] 的同步索引；写路径也会读 catalog，索引跟着更新。
  _indexSituations(entries) {
    const index = new Map(SITUATION_KINDS.map(kind => [kind, []]))
    for (const entry of entries) {
      if (entry.status !== 'active' || !Array.isArray(entry.situations)) continue
      for (const trigger of entry.situations) {
        if (!isRecord(trigger) || !SITUATION_KINDS.includes(trigger.kind)) continue
        if (typeof trigger.match !== 'string' || trigger.match === '') continue
        index.get(trigger.kind).push({ id: entry.id, summary: entry.summary, kind: trigger.kind, match: trigger.match })
      }
    }
    this._situationIndex = index
  }

  /** 同步读取某一类触发器下的规则；guard 是同步的，不能 await。 */
  situationRules(kind) {
    const found = this._situationIndex?.get(kind)
    return Array.isArray(found) ? found.map(item => ({ ...item })) : []
  }

  _legacyPath(raw, zone) {
    let path = raw.trim()
    if (path.startsWith('`') && path.endsWith('`')) path = path.slice(1, -1)
    if (path.startsWith('./')) path = path.slice(2)
    if (!path.startsWith(`${ZONE_DIRS[zone]}/`)) path = `${ZONE_DIRS[zone]}/${path}`
    return this._entryPath(path, zone)
  }

  async _legacyEntries(agent) {
    const entries = []
    const used = new Set()
    for (const zone of ['long', 'core']) {
      const indexPath = `${ZONE_DIRS[zone]}/index.md`
      const index = await this._snapshot(agent, indexPath)
      if (index.content === undefined) continue
      for (const originalLine of index.content.split(/\r?\n/)) {
        const line = originalLine.trim()
        if (!line || line.startsWith('#')) continue
        let trigger
        let summary
        let rawPath
        if (line.includes('|')) {
          const parts = line.replace(/^-\s*/, '').split('|').map(part => part.trim())
          if (parts.length !== 3 || !parts.every(nonEmpty)) {
            throw new MemoryStoreError(`legacy 索引的新格式行无效：${indexPath}: ${line}`, 'MEMORY_CATALOG_INVALID')
          }
          ;[trigger, summary, rawPath] = parts
        } else {
          const match = line.match(/^-\s*`([^`]+)`\s*(?:—|–|-)\s*(.+)$/)
          if (!match) continue
          rawPath = match[1]
          summary = match[2].trim()
        }
        const path = this._legacyPath(rawPath, zone)
        const body = await this._snapshot(agent, path)
        if (body.content === undefined) {
          throw new MemoryStoreError(`legacy 索引引用了不存在的正文：${path}`, 'MEMORY_CATALOG_INVALID')
        }
        if (!trigger) {
          const heading = body.content.match(/^#{1,6}\s+(.+?)\s*$/m)
          trigger = heading?.[1]?.trim() || posix.basename(path, '.md')
        }
        if (!nonEmpty(summary)) {
          throw new MemoryStoreError(`legacy 条目结论为空：${path}`, 'MEMORY_CATALOG_INVALID')
        }
        const base = slugify(posix.basename(path, '.md'))
        let id = base
        if (used.has(id)) id = `${base}-${createHash('sha256').update(path).digest('hex').slice(0, 8)}`
        used.add(id)
        entries.push({
          id,
          zone,
          trigger,
          summary,
          path,
          aliases: [],
          basePriority: 0.5,
          createdWake: 1,
          lastConfirmedWake: 1,
          presentCount: 0,
          openCount: 0,
          revision: 1,
          status: 'active',
          source: 'legacy-index',
          legacy: true,
        })
      }
    }
    return entries
  }

  _catalogText(catalog) {
    return jsonText({ schema: 1, indexRevision: catalog.indexRevision, entries: catalog.entries })
  }

  /**
   * L0 是「有配额的跨区概览」，不是全量索引：每个区只列前几条，其余压成一行
   * 指针指向该区的 index.md（那里才是全量）。配额按区固定，core 只增不减也
   * 挤不掉别的区；字节/行数上限仍作为兜底。
   */
  _renderL0(catalog, currentWake) {
    const options = { ...this._options(), currentWake }
    const quotas = {
      core: options.maxCoreLines,
      long: options.maxLongLines,
      cache: options.maxCacheLines,
    }
    const lines = []
    let bytes = 0
    const push = line => {
      if (lines.length >= options.maxIndexLines) return false
      const size = Buffer.byteLength(line)
      if (bytes + size > options.maxIndexBytes) return false
      lines.push(line)
      bytes += size
      return true
    }

    const active = catalog.entries.filter(entry => activeEntry(entry) && entry.l0 !== false)
    push('# 记忆索引（有界概览：每区前几条，全量见各区 index.md；每回合召回走 catalog）\n')
    for (const zone of ['core', 'long', 'cache']) {
      const candidates = active.filter(entry => entry.zone === zone)
      if (candidates.length === 0) continue
      const dir = ZONE_DIRS[zone]
      if (!push(`## ${dir} · ${candidates.length} 条 · 全量见 ${dir}/index.md\n`)) break
      const selected = selectL0Entries(candidates, { ...options, maxIndexLines: quotas[zone] ?? 0 })
      let shown = 0
      for (const entry of selected) {
        if (!push(`${oneLine(entry.trigger)} | ${oneLine(entry.summary)} | ${entry.path}\n`)) break
        shown += 1
      }
      const rest = candidates.length - shown
      if (rest > 0) push(`… 其余 ${rest} 条见 ${dir}/index.md\n`)
    }
    return lines.join('')
  }

  /**
   * zone index 是 L0 指针背后的全量表：顺序与 L0 的分区顺序完全一致
   * （core 按使用次数，cache 按衰减/新鲜度），所以 L0 里「其余 N 条」看到的
   * 正是本文件开头那几条之后的部分，而不是另一套排序。
   */
  _renderZoneIndex(catalog, zone, currentWake) {
    const dir = ZONE_DIRS[zone]
    const candidates = catalog.entries.filter(entry => entry.zone === zone && activeEntry(entry))
    const selected = selectL0Entries(candidates, {
      ...this._options(),
      currentWake,
      maxIndexLines: Math.max(candidates.length, 1),
    })
    const lines = [`# ${dir} 记忆索引（按召回顺序：常被命中的、新鲜的在前）`, '']
    for (const entry of selected) {
      lines.push(`${oneLine(entry.trigger)} | ${oneLine(entry.summary)} | ${entry.path}`)
    }
    return `${lines.join('\n')}\n`
  }

  _indexChanges(catalog, zone, currentWake) {
    return [
      { path: L0_PATH, text: this._renderL0(catalog, currentWake) },
      { path: `${ZONE_DIRS[zone]}/index.md`, text: this._renderZoneIndex(catalog, zone, currentWake) },
    ]
  }

  _lineText(existing, record, { rotate = false } = {}) {
    const line = `${JSON.stringify(record)}\n`
    const combined = `${existing ?? ''}${line}`
    const options = this._options()
    if (!rotate || Buffer.byteLength(combined) <= options.traceMaxBytes) return combined

    const buffer = Buffer.from(combined)
    let tail = buffer.subarray(Math.max(0, buffer.length - options.traceRetainBytes))
    const newline = tail.indexOf(10)
    if (newline >= 0) tail = tail.subarray(newline + 1)
    let result = tail.toString('utf8')
    if (!result || Buffer.byteLength(result) > options.traceMaxBytes) result = line
    if (!result.endsWith('\n')) result += '\n'
    return result
  }

  _traceChange(agent, record, { path = TRACE_PATH, rotate = true } = {}) {
    return this._snapshot(agent, path).then(snapshot => ({
      snapshot,
      change: { path, text: this._lineText(snapshot.content, record, { rotate }) },
    }))
  }

  async _appendJsonl(agent, record, { path = TRACE_PATH, rotate = true } = {}) {
    let lastError
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await this._snapshot(agent, path)
      try {
        await this.ctx.fs.writeText(
          snapshot.target,
          this._lineText(snapshot.content, record, { rotate }),
          expectedFor(snapshot),
          undefined,
          this._sandboxPolicy(agent),
        )
        return
      } catch (error) {
        if (!isConflict(error)) throw error
        lastError = error
      }
    }
    throw new MemoryStoreError(`JSONL 追加持续发生 CAS 冲突：${path}`, 'MEMORY_STORE_WRITE_FAILED', { cause: lastError })
  }

  async scan(agent, { input, turn, messageId, includeAllActions = false, ledger } = {}) {
    const scanId = randomUUID()
    return this._enqueue(async () => {
      let currentWake = null
      let indexRevision = null
      let terms = []
      let hits = []
      let actions = []
      let candidates = []
      let always = []
      let constraintsTruncated = false
      let alwaysPromoted = []
      let alwaysRemoved = []
      let alwaysPendingIds = []
      let alwaysRemovalIds = []
      let approvalError
      let status = 'ok'
      let error

      try {
        currentWake = await this._currentWake(agent)
        const snapshot = await this._readCatalog(agent)
        // 常驻的「同意」与「取消」都只能来自用户输入：模型无法用工具调用伪造这两句话。
        const approval = await this._applyAlwaysTokens(agent, snapshot, String(input ?? ''), currentWake)
        const entries = approval.entries
        indexRevision = approval.indexRevision
        alwaysPromoted = approval.promoted
        alwaysRemoved = approval.removed
        if (approval.error !== undefined) approvalError = approval.error
        alwaysPendingIds = entries
          .filter(entry => entry.zone === 'core' && entry.status === 'active' && entry.alwaysPending === true)
          .map(entry => entry.id)
        alwaysRemovalIds = entries
          .filter(entry => entry.zone === 'core' && entry.status === 'active' && entry.alwaysRemovalPending === true)
          .map(entry => entry.id)
        const shortTerm = await this._snapshot(agent, 'short-term.md')
        const parsed = parseOpenActions(shortTerm.content ?? '')
        if (!Array.isArray(parsed)) throw new TypeError('parseOpenActions 返回值不是数组')
        actions = selectRecallActions(parsed, String(input ?? ''), {
          ...this._options(),
          includeAllActions,
        })
        const options = { ...this._options(), currentWake }
        // 先编译常驻块：这些条目每回合固定注入，因此不再参与 hits 匹配。
        const selected = selectAlwaysEntries(entries, options)
        always = selected.entries.map(entry => ({
          id: entry.id,
          zone: entry.zone,
          trigger: entry.trigger,
          summary: entry.summary,
          path: entry.path,
        }))
        constraintsTruncated = selected.truncated
        const matched = matchRecallEntries(entries, String(input ?? ''), {
          ...options,
          excludeIds: always.map(item => item.id),
        })
        if (!isRecord(matched) || !Array.isArray(matched.terms)
          || !Array.isArray(matched.hits) || !Array.isArray(matched.candidates)) {
          throw new TypeError('matchRecallEntries 返回结构无效')
        }
        terms = matched.terms
        hits = matched.hits
        candidates = matched.candidates
      } catch (cause) {
        status = 'error'
        error = errorText(cause)
      }
      // 转正失败不该让整次扫描失败：条目留在待确认，用户下一回合再说一次即可。
      if (approvalError !== undefined && error === undefined) {
        status = 'error'
        error = `常驻转正失败：${approvalError}`
      }

      let result = {
        status,
        scanId,
        terms,
        hits,
        actions,
        currentWake,
        indexRevision,
        always,
        alwaysPendingIds,
        alwaysRemovalIds,
        constraintsTruncated,
        ...(typeof ledger === 'string' && ledger !== '' ? { ledger } : {}),
        ...(error === undefined ? {} : { error }),
      }
      // 消息与实际呈现 id 在同一配置、同一次预算截断中生成；常驻 id 也从这里回传，
      // 好让 trace 记的是「实际呈现的常驻条目」而不是「扫描选出的」。
      const presentationOptions = { ...this._options(), includeAllActions }
      let presentation = buildRecallPresentation(result, presentationOptions)

      const trace = {
        type: 'memory-scan',
        time: new Date().toISOString(),
        sessionId: sessionIdOf(agent),
        scanId,
        turn: turn ?? null,
        messageId: messageId ?? null,
        wake: currentWake,
        indexRevision,
        terms,
        candidates: candidates.map(hit => ({ id: hit.id, path: hit.path, zone: hit.zone, score: hit.score })),
        hits: hits.map(hit => ({ id: hit.id, path: hit.path, zone: hit.zone, score: hit.score })),
        actionIds: actions.map(action => action.id),
        alwaysIds: presentation.presentedAlwaysIds,
        alwaysTruncated: presentation.alwaysTruncated,
        alwaysPromoted,
        alwaysRemoved,
        alwaysPendingIds,
        alwaysRemovalIds,
        status,
        ...(error === undefined ? {} : { error }),
      }
      try {
        await this._appendJsonl(agent, trace)
      } catch (cause) {
        status = 'error'
        const traceError = `扫描 trace 写入失败：${errorText(cause)}`
        error = error === undefined ? traceError : `${error}；${traceError}`
        // 留痕失败后状态变成 error，注入文本必须按新状态重算（常驻块不再呈现）。
        result = { ...result, status, error }
        presentation = buildRecallPresentation(result, presentationOptions)
      }

      return { ...result, ...presentation }
    })
  }

  /**
   * 常驻的「同意」与「取消」都只能来自用户输入：用户这回合原文里出现
   * 「确认常驻 <id>」才转正，出现「取消常驻 <id>」才撤下。模型的工具调用伪造不了
   * 这两句话——升格与降级都得用户点头，模型只能申请。
   * 失败不影响扫描：条目保持原状，下一回合用户再说一次即可。
   */
  async _applyAlwaysTokens(agent, snapshot, input, currentWake) {
    const unchanged = {
      entries: snapshot.catalog.entries,
      indexRevision: snapshot.catalog.indexRevision,
      promoted: [],
      removed: [],
      error: undefined,
    }
    const approve = new Set(alwaysTokens(input, ALWAYS_APPROVAL_TOKEN))
    const remove = new Set(alwaysTokens(input, ALWAYS_REMOVAL_TOKEN))
    if (approve.size === 0 && remove.size === 0) return unchanged

    const toPromote = snapshot.catalog.entries.filter(entry => entry.zone === 'core'
      && entry.status === 'active' && entry.alwaysPending === true && approve.has(entry.id))
    const toRemove = snapshot.catalog.entries.filter(entry => entry.zone === 'core'
      && entry.status === 'active' && entry.always === true && remove.has(entry.id))
    if (toPromote.length === 0 && toRemove.length === 0) return unchanged

    const at = new Date().toISOString()
    const promotedIds = new Set(toPromote.map(entry => entry.id))
    const removedIds = new Set(toRemove.map(entry => entry.id))
    const entries = snapshot.catalog.entries.map(entry => {
      if (promotedIds.has(entry.id)) {
        const next = { ...entry, always: true, alwaysApprovedAt: at, alwaysApprovedWake: currentWake, revision: (entry.revision ?? 0) + 1 }
        delete next.alwaysPending
        delete next.alwaysRequestedAt
        delete next.alwaysRequestedWake
        return next
      }
      if (removedIds.has(entry.id)) {
        const next = { ...entry, revision: (entry.revision ?? 0) + 1 }
        delete next.always
        delete next.alwaysPending
        delete next.alwaysRequestedAt
        delete next.alwaysRequestedWake
        delete next.alwaysRemovalPending
        delete next.alwaysRemovalRequestedAt
        delete next.alwaysApprovedAt
        delete next.alwaysApprovedWake
        return next
      }
      return entry
    })
    const catalog = { ...snapshot.catalog, indexRevision: snapshot.catalog.indexRevision + 1, entries }
    try {
      const changed = entries.filter(item => promotedIds.has(item.id) || removedIds.has(item.id))
      const changes = []
      for (const entry of changed) {
        const body = await this._snapshot(agent, entry.path)
        if (typeof body.content !== 'string') throw new Error(`读不到正文：${entry.path}`)
        changes.push({ path: entry.path, text: this._rewriteMetadata(body.content, entry) })
      }
      changes.push({ path: CATALOG_PATH, text: this._catalogText(catalog) })
      changes.push(...this._indexChanges(catalog, 'core', currentWake))
      await this._commit(agent, changes, new Map([[CATALOG_PATH, snapshot]]))
      return {
        entries,
        indexRevision: catalog.indexRevision,
        promoted: [...promotedIds],
        removed: [...removedIds],
        error: undefined,
      }
    } catch (cause) {
      return { ...unchanged, error: errorText(cause) }
    }
  }

  /**
   * 只读检索：模型在回答前按问题主动查一次记忆，不再只依赖每回合的自动扫描。
   * 确定性匹配（不调模型），不写记忆、不动 present/open 计数——结果只是候选，
   * 正文由调用方按 path 自己读。每次调用（含未命中）都追加一条 trace。
   */
  async search(agent, { query, zone, limit } = {}) {
    const text = typeof query === 'string' ? query.trim() : ''
    if (text === '') throw new MemoryStoreError('query 必须是非空字符串', 'MEMORY_BAD_ARGUMENT')
    if (zone !== undefined && zone !== null && !Object.hasOwn(ZONE_DIRS, zone)) {
      throw new MemoryStoreError('zone 必须是 cache、core 或 long', 'MEMORY_BAD_ARGUMENT')
    }
    return this._enqueue(async () => {
      const currentWake = await this._currentWake(agent)
      const snapshot = await this._readCatalog(agent, { persist: false })
      const options = this._options()
      const capped = typeof limit === 'number' && Number.isFinite(limit) && limit > 0
        ? Math.min(Math.floor(limit), options.maxSearchHits)
        : options.maxSearchHits
      const entries = zone === undefined || zone === null
        ? snapshot.catalog.entries
        : snapshot.catalog.entries.filter(entry => entry.zone === zone)
      const matched = matchRecallEntries(entries, text, { ...options, currentWake, maxHits: capped })
      if (!isRecord(matched) || !Array.isArray(matched.hits) || !Array.isArray(matched.terms)) {
        throw new TypeError('matchRecallEntries 返回结构无效')
      }
      const hits = matched.hits.map(hit => ({
        id: hit.id,
        zone: hit.zone,
        summary: oneLine(hit.summary).slice(0, SEARCH_SUMMARY_CHARS),
        path: hit.path,
        score: hit.score,
        present: hit.presentCount,
        open: hit.openCount,
        age: hit.age,
        ...(hit.supersededBy === undefined ? {} : { supersededBy: hit.supersededBy }),
      }))
      let traceError
      try {
        await this._appendJsonl(agent, {
          type: 'memory-search',
          time: new Date().toISOString(),
          sessionId: sessionIdOf(agent),
          query: text,
          zone: zone ?? null,
          wake: currentWake,
          indexRevision: snapshot.catalog.indexRevision,
          terms: matched.terms,
          hitIds: hits.map(hit => hit.id),
          status: 'ok',
        })
      } catch (error) {
        // 留痕失败不妨碍这次查阅，但要把失败交给调用方，不能静默。
        traceError = errorText(error)
      }
      return {
        query: text,
        // zone 不传时不要回 null：工具输出 schema 里它是 string，宿主会拒绝 null。
        ...(zone === undefined || zone === null ? {} : { zone }),
        wake: currentWake,
        terms: matched.terms,
        hits,
        ...(traceError === undefined ? {} : { traceError }),
      }
    })
  }

  _validateWriteArgs(args) {
    if (!isRecord(args) || !Object.hasOwn(ZONE_DIRS, args.zone)) {
      throw new MemoryStoreError('zone 必须是 cache、core 或 long', 'MEMORY_BAD_ARGUMENT')
    }
    for (const key of ['trigger', 'summary', 'body', 'source']) {
      if (!nonEmpty(args[key])) throw new MemoryStoreError(`${key} 必须是非空字符串`, 'MEMORY_BAD_ARGUMENT')
    }
    if (charLength(args.trigger.trim()) > 200) throw new MemoryStoreError('trigger 超过 200 字', 'MEMORY_BAD_ARGUMENT')
    if (charLength(args.summary.trim()) > 200) throw new MemoryStoreError('summary 超过 200 字', 'MEMORY_BAD_ARGUMENT')
    if (charLength(args.body.trim()) > 20000) throw new MemoryStoreError('body 超过 20000 字', 'MEMORY_BAD_ARGUMENT')
    // 期志的硬窗口：long-term/period-log 的正文最多允许「第 N 期」段落数等于上限，
    // 多出来的必须由写作者先压成一句（这就是「只留最近几期」的机械闸门）。
    if (args.zone === 'long' && typeof args.id === 'string' && args.id.trim() === 'period-log') {
      const sections = String(args.body)
        .split(/\r?\n/)
        .filter(line => PERIOD_SECTION.test(line)).length
      const limit = this._options().maxPeriodSections
      if (sections > limit) {
        throw new MemoryStoreError(
          `期志正文含 ${sections} 期，超过上限 ${limit} 期：请把最老的一期压成一句、删掉其细节后再写`,
          'MEMORY_BAD_ARGUMENT',
        )
      }
    }
    if (charLength(args.source.trim()) > 2000) throw new MemoryStoreError('source 超过 2000 字', 'MEMORY_BAD_ARGUMENT')
    if (args.id !== undefined && !nonEmpty(args.id)) {
      throw new MemoryStoreError('id 必须是非空字符串', 'MEMORY_BAD_ARGUMENT')
    }
    if (args.basePriority !== undefined
      && (typeof args.basePriority !== 'number' || !Number.isFinite(args.basePriority)
        || args.basePriority < 0 || args.basePriority > 1)) {
      throw new MemoryStoreError('basePriority 必须是 0..1 的有限数值', 'MEMORY_BAD_ARGUMENT')
    }
    // 常驻约束只对 core 有意义：其它 zone 传 true 直接拒绝，不写任何文件。
    if (args.always !== undefined && typeof args.always !== 'boolean') {
      throw new MemoryStoreError('always 必须是布尔值', 'MEMORY_BAD_ARGUMENT')
    }
    if (args.always === true && args.zone !== 'core') {
      throw new MemoryStoreError('always 只允许用于 core 条目（cache/long 不能常驻）', 'MEMORY_BAD_ARGUMENT')
    }
    if (args.supersedes !== undefined) {
      if (!Array.isArray(args.supersedes)) throw new MemoryStoreError('supersedes 必须是 id 数组', 'MEMORY_BAD_ARGUMENT')
      if (args.supersedes.length > 8) throw new MemoryStoreError('supersedes 最多 8 项', 'MEMORY_BAD_ARGUMENT')
      for (const value of args.supersedes) {
        if (!nonEmpty(value) || charLength(value.trim()) > 160) {
          throw new MemoryStoreError('supersedes 的每一项必须是非空且不超过 160 字的 id', 'MEMORY_BAD_ARGUMENT')
        }
      }
    }
    if (args.zone === 'core') {
      if (!['user-explicit', 'verified-stable-fact'].includes(args.evidenceType) || !nonEmpty(args.evidence)) {
        throw new MemoryStoreError('core 条目必须提供合法 evidenceType 和非空 evidence', 'MEMORY_BAD_ARGUMENT')
      }
      if (charLength(args.evidence.trim()) > 10000) {
        throw new MemoryStoreError('evidence 超过 10000 字', 'MEMORY_BAD_ARGUMENT')
      }
    }
  }

  _aliases(value, existing) {
    if (value === undefined) return [...(existing?.aliases ?? [])]
    if (!Array.isArray(value)) throw new MemoryStoreError('aliases 必须是字符串数组', 'MEMORY_BAD_ARGUMENT')
    if (value.length > 24) throw new MemoryStoreError('aliases 最多 24 项', 'MEMORY_BAD_ARGUMENT')
    const aliases = value.map(alias => {
      if (!nonEmpty(alias) || charLength(alias.trim()) > 200) {
        throw new MemoryStoreError('alias 必须是至多 200 字的非空字符串', 'MEMORY_BAD_ARGUMENT')
      }
      return alias.trim()
    })
    const unique = [...new Set(aliases)]
    if (charLength(unique.join('\n')) > 4000) throw new MemoryStoreError('aliases 总长度超过 4000 字', 'MEMORY_BAD_ARGUMENT')
    return unique
  }

  /**
   * body 只放正文：标题、摘要与「---/来源」都由 store 自己拼。
   * 调用方常按旧文件的样子把这三样也塞进 body，落盘后就重复了；这里就地去掉。
   */
  _normalizeBody(body, entry) {
    const lines = String(body).replace(/\r\n/g, '\n').trim().split('\n')
    const title = `# ${String(entry.trigger).trim()}`
    if (lines[0]?.trim() === title) {
      lines.shift()
      while (lines.length > 0 && lines[0].trim() === '') lines.shift()
      if (lines[0]?.trim() === String(entry.summary).trim()) {
        lines.shift()
        while (lines.length > 0 && lines[0].trim() === '') lines.shift()
      }
    }
    let text = lines.join('\n').trim()
    // 去掉结尾重复的「--- / 来源：」，可能不止一份。
    for (;;) {
      const next = text
        .replace(/\n*\s*---\s*\n+\s*来源：[^\n]*\s*$/u, '')
        .replace(/\n+\s*来源：[^\n]*\s*$/u, '')
        .trim()
      if (next === text) break
      text = next
    }
    return text
  }

  _bodyText(entry, body, evidence) {
    const metadata = { ...entry }
    delete metadata.body
    const comment = JSON.stringify(metadata, null, 2).replace(/-->/g, '--\\u003e')
    const lines = [
      '<!-- memory-entry',
      comment,
      '-->',
      '',
      `# ${entry.trigger}`,
      '',
      entry.summary,
      '',
      this._normalizeBody(body, entry),
      '',
      '---',
      '',
      `来源：${entry.source}`,
    ]
    if (entry.zone === 'core') lines.push('', `证据类型：${entry.evidenceType}`, '', `证据：${evidence.trim()}`)
    return `${lines.join('\n')}\n`
  }

  async writeEntry(agent, args) {
    this._validateWriteArgs(args)
    return this._enqueue(async () => {
      const currentWake = await this._currentWake(agent)
      const snapshot = await this._readCatalog(agent, { persist: false })
      const suppliedId = args.id?.trim()
      const existing = suppliedId === undefined
        ? undefined
        : snapshot.catalog.entries.find(entry => entry.id === suppliedId && entry.status !== 'deleted')
      if (suppliedId !== undefined && !existing && !SAFE_ID.test(suppliedId)) {
        throw new MemoryStoreError(`id 不是安全 slug：${suppliedId}`, 'MEMORY_BAD_ARGUMENT')
      }
      if (existing && existing.zone !== args.zone) {
        throw new MemoryStoreError(
          `条目 ${existing.id} 已属于 ${existing.zone}，不能跨 zone 更新；迁移请用 action=move`,
          'MEMORY_BAD_ARGUMENT',
        )
      }
      // 已生效的常驻规则不能原地改摘要：升格、撤下都要用户点头，改内容同样要——
      // 否则模型可以借「改写」之名换掉一条已批准的硬规则，而账面上它一直存在。
      // 正文（body）属弱实质：允许改，但它进不了每回合的常驻块，只在展开时读到。
      if (existing?.always === true && existing.summary !== args.summary.trim()) {
        throw new MemoryStoreError(
          `已生效的常驻条目 ${existing.id} 不能原地改摘要：改一条规则的文字等于换一条规则。`
            + `要改内容，先请用户确认「取消常驻 ${existing.id}」，改完再重新申请、由用户确认「确认常驻 ${existing.id}」`,
          'MEMORY_ALWAYS_SUMMARY_LOCKED',
        )
      }

      let id = suppliedId
      if (id === undefined) {
        do {
          id = `${slugify(args.trigger).slice(0, 48)}-${randomUUID().slice(0, 8)}`
        } while (snapshot.catalog.entries.some(entry => entry.id === id))
      }
      const path = existing
        ? this._entryPath(existing.path, existing.zone)
        : `${ZONE_DIRS[args.zone]}/${id}.md`
      const entry = {
        ...(existing ?? {}),
        id,
        zone: args.zone,
        trigger: args.trigger.trim(),
        summary: args.summary.trim(),
        path,
        aliases: this._aliases(args.aliases, existing),
        basePriority: args.basePriority ?? existing?.basePriority ?? 0.5,
        createdWake: existing?.createdWake ?? currentWake,
        lastConfirmedWake: currentWake,
        confirmedAt: confirmedStamp(),
        presentCount: existing?.presentCount ?? 0,
        openCount: existing?.openCount ?? 0,
        revision: (existing?.revision ?? 0) + 1,
        status: 'active',
        source: args.source.trim(),
      }
      if (existing?.lastOpenedWake !== undefined) entry.lastOpenedWake = existing.lastOpenedWake
      if (existing?.lastPresentedWake !== undefined) entry.lastPresentedWake = existing.lastPresentedWake
      // 情境触发器：类型封闭、参数开放。不传就沿用原值（更新不该默默清掉触发器）。
      if (args.situations !== undefined) {
        if (!Array.isArray(args.situations)) {
          throw new MemoryStoreError('situations 必须是数组', 'MEMORY_BAD_ARGUMENT')
        }
        const wanted = args.situations.map(value => normalizeSituation(value, 'situations'))
        const seen = new Set()
        const unique = wanted.filter(item => {
          const key = `${item.kind}\u0000${item.match}`
          if (seen.has(key)) return false
          seen.add(key)
          return true
        })
        if (unique.length > 0) entry.situations = unique
        else delete entry.situations
      } else if (Array.isArray(existing?.situations)) {
        entry.situations = existing.situations
      }
      // 升格要用户点头；撤下也一样——模型只能申请，不能自己把硬规则撤掉。
      const wantsAlways = args.always === undefined
        ? (existing?.always === true || existing?.alwaysPending === true || existing?.alwaysRemovalPending === true)
        : args.always
      if (!wantsAlways) {
        if (existing?.always === true) {
          // 已生效的常驻：登记待取消，等用户说「取消常驻 <id>」；在此之前它继续生效。
          entry.always = true
          entry.alwaysRemovalPending = true
          entry.alwaysRemovalRequestedAt = existing?.alwaysRemovalRequestedAt ?? new Date().toISOString()
          delete entry.alwaysPending
        } else {
          delete entry.always
          delete entry.alwaysPending
          delete entry.alwaysRequestedAt
          delete entry.alwaysRequestedWake
          delete entry.alwaysRemovalPending
          delete entry.alwaysRemovalRequestedAt
        }
      } else if (existing?.always === true) {
        entry.always = true
        delete entry.alwaysPending
        delete entry.alwaysRemovalPending
        delete entry.alwaysRemovalRequestedAt
      } else {
        entry.alwaysPending = true
        entry.alwaysRequestedAt = existing?.alwaysRequestedAt ?? new Date().toISOString()
        entry.alwaysRequestedWake = existing?.alwaysRequestedWake ?? currentWake
        delete entry.always
        delete entry.alwaysRemovalPending
        delete entry.alwaysRemovalRequestedAt
      }
      // 没有 aliases 的条目永远不会被扫描命中：trigger 只有被整句复现才匹配。
      // 与其静默写进去一条死记忆，不如在这里挡住。
      if (entry.aliases.length === 0) {
        throw new MemoryStoreError(
          'aliases 不能为空：没有 aliases 的条目永远不会被扫描命中（trigger 只有被整句复现才匹配）。请至少填入一个用户可能说到的词。',
          'MEMORY_BAD_ARGUMENT',
        )
      }
      if (Array.isArray(args.supersedes)) {
        const wanted = [...new Set(args.supersedes.map(value => value.trim()))].filter(value => value !== id)
        const missing = wanted.find(candidate => !snapshot.catalog.entries.some(item => item.id === candidate && item.status !== 'deleted'))
        if (missing !== undefined) {
          throw new MemoryStoreError(`supersedes 指向不存在的条目：${missing}`, 'MEMORY_BAD_ARGUMENT')
        }
        if (wanted.length > 0) entry.supersedes = wanted
        else delete entry.supersedes
        const blocked = wanted.find(candidate => snapshot.catalog.entries
          .some(item => item.id === candidate && item.always === true))
        if (blocked !== undefined) {
          throw new MemoryStoreError(
            `supersedes 不能指向已生效的常驻条目（${blocked}）：撤下常驻要用户确认「取消常驻 ${blocked}」`,
            'MEMORY_BAD_ARGUMENT',
          )
        }
      }
      if (args.zone === 'core') {
        entry.evidenceType = args.evidenceType
        entry.evidence = args.evidence.trim()
      } else {
        delete entry.evidenceType
        delete entry.evidence
      }
      delete entry.expiredWake
      delete entry.deletedWake

      const entries = snapshot.catalog.entries.filter(item => item.id !== id)
      entries.push(entry)
      // 常驻是每回合注入的硬规则：写入口要拒绝「装不下」的写入，而不是让读取侧静默截掉末尾——
      // 被截掉的规则等于不存在，而且没人会发现。读取侧仍保留截断能力（历史数据、手工改文件）。
      const options = this._options()
      const alwaysLike = entry.always === true || entry.alwaysPending === true
      if (alwaysLike && charLength(entry.summary) > options.maxAlwaysSummaryChars) {
        throw new MemoryStoreError(
          `常驻条目的 summary 不得超过 ${options.maxAlwaysSummaryChars} 字（当前 ${charLength(entry.summary)} 字）：常驻块每回合都注入，摘要要短到能当规则读`,
          'MEMORY_BAD_ARGUMENT',
        )
      }
      // 待确认的条目按「将来会生效」计入预算与条数，免得用户点头之后才发现装不下。
      const projected = entries.map(item => (item.alwaysPending === true ? { ...item, always: true } : item))
      const effective = selectAlwaysEntries(projected, { ...options, maxAlwaysChars: Number.MAX_SAFE_INTEGER })
      if (effective.entries.length > options.maxAlwaysEntries) {
        throw new MemoryStoreError(
          `常驻条数超过上限 ${options.maxAlwaysEntries}（当前 ${effective.entries.length}）：硬规则越多越守不住，请先合并或取消一条`,
          'MEMORY_BAD_ARGUMENT',
        )
      }
      const alwaysSelection = selectAlwaysEntries(projected, options)
      if (alwaysSelection.truncated) {
        throw new MemoryStoreError(
          `常驻块超出预算：需要 ${alwaysSelection.total}/${options.maxAlwaysChars} 字符，放不下的规则会被整条丢弃，所以这里直接拒写。请合并条目或缩短 summary`,
          'MEMORY_BAD_ARGUMENT',
        )
      }
      const catalog = {
        ...snapshot.catalog,
        indexRevision: snapshot.catalog.indexRevision + 1,
        entries,
      }
      const changes = [
        { path, text: this._bodyText(entry, args.body.trim(), args.evidence ?? '') },
        { path: CATALOG_PATH, text: this._catalogText(catalog) },
        ...this._indexChanges(catalog, args.zone, currentWake),
      ]
      const bases = new Map([[CATALOG_PATH, snapshot]])
      await this._commit(agent, changes, bases)
      return {
        id,
        path,
        zone: args.zone,
        revision: entry.revision,
        currentWake,
        always: entry.always === true ? 'approved' : (entry.alwaysPending === true ? 'pending' : 'none'),
        alwaysRemoval: entry.alwaysRemovalPending === true,
      }
    })
  }

  /** 只替换正文头部的 metadata 注释，正文文字原样保留。 */
  _rewriteMetadata(content, entry) {
    const start = content.indexOf('<!-- memory-entry')
    const end = start < 0 ? -1 : content.indexOf('-->', start)
    if (start < 0 || end < 0) return content
    const metadata = { ...entry }
    delete metadata.body
    const comment = JSON.stringify(metadata, null, 2).replace(/-->/g, '--\\u003e')
    return `${content.slice(0, start)}<!-- memory-entry\n${comment}\n-->${content.slice(end + 3)}`
  }

  /**
   * 把条目降级到 cache（long → cache、core → cache）。
   * 正文原样搬过去、只重写头部 metadata；id、createdWake、呈现/打开计数和
   * core 的 evidence 都保留，旧正文在提交成功后删除。迁移后条目按 cache 的
   * 衰减规则自然退场——所以「降级」等于给它一个有限寿命，不是永久迁出。
   */
  async moveEntry(agent, args = {}) {
    const id = typeof args.id === 'string' ? args.id.trim() : ''
    const zone = args.zone
    if (id === '') throw new MemoryStoreError('id 必须是非空字符串', 'MEMORY_BAD_ARGUMENT')
    if (!Object.hasOwn(ZONE_DIRS, zone)) throw new MemoryStoreError('zone 必须是 cache、core 或 long', 'MEMORY_BAD_ARGUMENT')
    return this._enqueue(async () => {
      const currentWake = await this._currentWake(agent)
      const snapshot = await this._readCatalog(agent, { persist: false })
      const existing = snapshot.catalog.entries.find(entry => entry.id === id && entry.status !== 'deleted')
      if (existing === undefined) throw new MemoryStoreError(`记忆条目不存在：${id}`, 'MEMORY_BAD_ARGUMENT')
      if (existing.status !== undefined && existing.status !== 'active') {
        throw new MemoryStoreError(`条目 ${id} 已退场（${existing.status}），不能迁移`, 'MEMORY_BAD_ARGUMENT')
      }
      if (existing.always === true) {
        throw new MemoryStoreError(
          `条目 ${id} 是已生效的常驻规则：撤下要用户确认，请先让用户回复「取消常驻 ${id}」再迁移`,
          'MEMORY_BAD_ARGUMENT',
        )
      }
      if (existing.zone === zone) throw new MemoryStoreError(`条目 ${id} 已经在 ${zone}`, 'MEMORY_BAD_ARGUMENT')
      // 只允许「降级到 cache」：long 是到期叙事、core 是写错区的条目，两者都可以
      // 落到 cache 按衰减退场；反方向（cache → core/long）和 core ↔ long 都不允许。
      if (zone !== 'cache' || (existing.zone !== 'long' && existing.zone !== 'core')) {
        throw new MemoryStoreError('跨 zone 只支持 long → cache、core → cache 的迁移', 'MEMORY_BAD_ARGUMENT')
      }
      const body = await this._snapshot(agent, existing.path)
      if (body.content === undefined) {
        throw new MemoryStoreError(`条目正文缺失：${existing.path}`, 'MEMORY_STORE_WRITE_FAILED')
      }
      const path = `${ZONE_DIRS[zone]}/${id}.md`
      const entry = {
        ...existing,
        zone,
        path,
        lastConfirmedWake: currentWake,
        confirmedAt: confirmedStamp(),
        revision: (existing.revision ?? 0) + 1,
        status: 'active',
      }
      // 常驻只对 core 有意义：降级到 cache 后不再每回合注入，标记随之清掉，
      // 否则 catalog 里会留一条「非 core 却 always=true」的条目。
      delete entry.always
      delete entry.expiredWake
      delete entry.deletedWake
      const catalog = {
        ...snapshot.catalog,
        indexRevision: snapshot.catalog.indexRevision + 1,
        entries: snapshot.catalog.entries.map(item => item.id === id ? entry : item),
      }
      const changes = [
        { path, text: this._rewriteMetadata(body.content, entry) },
        { path: CATALOG_PATH, text: this._catalogText(catalog) },
        ...this._indexChanges(catalog, zone, currentWake),
        { path: `${ZONE_DIRS[existing.zone]}/index.md`, text: this._renderZoneIndex(catalog, existing.zone, currentWake) },
      ]
      await this._commit(agent, changes, new Map([[CATALOG_PATH, snapshot]]))
      try {
        await this.ctx.fs.deleteFile(
          body.target,
          { version: body.version },
          undefined,
          this._sandboxPolicy(agent),
        )
      } catch (error) {
        // 删除失败只留一个不再被 catalog 引用的旧文件，不影响迁移结果。
        this.ctx.logger?.warn?.(`[memory-store] 迁移后删除旧正文失败：${errorText(error)}`)
      }
      return { id, from: existing.zone, to: zone, path, revision: entry.revision, currentWake }
    })
  }

  async confirmEntry(agent, id) {
    return this._enqueue(async () => {
      const currentWake = await this._currentWake(agent)
      const snapshot = await this._readCatalog(agent, { persist: false })
      const index = snapshot.catalog.entries.findIndex(entry => entry.id === id && entry.status !== 'deleted')
      if (index < 0) return { id, currentWake, found: false }
      const previous = snapshot.catalog.entries[index]
      const body = await this._snapshot(agent, previous.path)
      if (body.content === undefined) {
        throw new MemoryStoreError(`记忆正文不存在，不能确认或复活索引条目：${previous.path}`, 'MEMORY_ENTRY_MISSING')
      }
      const next = {
        ...previous,
        lastConfirmedWake: currentWake,
        confirmedAt: confirmedStamp(),
        revision: (previous.revision ?? 0) + 1,
        status: 'active',
      }
      delete next.expiredWake
      const entries = [...snapshot.catalog.entries]
      entries[index] = next
      const catalog = { ...snapshot.catalog, indexRevision: snapshot.catalog.indexRevision + 1, entries }
      await this._commit(agent, [
        { path: CATALOG_PATH, text: this._catalogText(catalog) },
        ...this._indexChanges(catalog, previous.zone, currentWake),
      ], new Map([[CATALOG_PATH, snapshot]]))
      return { id, currentWake, revision: next.revision }
    })
  }

  async markOpened(agent, id) {
    return this._enqueue(async () => {
      const currentWake = await this._currentWake(agent)
      const snapshot = await this._readCatalog(agent, { persist: false })
      const index = snapshot.catalog.entries.findIndex(entry => entry.id === id && entry.status !== 'deleted')
      if (index < 0) return { id, currentWake, found: false }
      const previous = snapshot.catalog.entries[index]
      const next = {
        ...previous,
        lastOpenedWake: currentWake,
        openCount: (previous.openCount ?? 0) + 1,
      }
      const entries = [...snapshot.catalog.entries]
      entries[index] = next
      const catalog = { ...snapshot.catalog, indexRevision: snapshot.catalog.indexRevision + 1, entries }
      const trace = await this._traceChange(agent, {
        type: 'l2-open',
        time: new Date().toISOString(),
        sessionId: sessionIdOf(agent),
        scanId: null,
        id,
        path: previous.path,
        wake: currentWake,
      })
      await this._commit(agent, [
        { path: CATALOG_PATH, text: this._catalogText(catalog) },
        trace.change,
      ], new Map([[CATALOG_PATH, snapshot], [TRACE_PATH, trace.snapshot]]))
      return { id, currentWake, openCount: next.openCount }
    })
  }

  async markCited(agent, ids) {
    if (!Array.isArray(ids) || ids.some(id => !nonEmpty(id))) {
      throw new MemoryStoreError('ids 必须是条目 id 数组', 'MEMORY_BAD_ARGUMENT')
    }
    const cited = [...new Set(ids.map(id => id.trim()))]
    return this._enqueue(async () => {
      await this._appendJsonl(agent, {
        type: 'cited',
        time: new Date().toISOString(),
        sessionId: sessionIdOf(agent),
        scanId: null,
        ids: cited,
      })
      return { ids: cited, count: cited.length }
    })
  }

  async markInjected(agent, scanId, presentedIds, presentedActionIds = []) {
    if (!Array.isArray(presentedIds) || presentedIds.some(id => !nonEmpty(id))
      || !Array.isArray(presentedActionIds) || presentedActionIds.some(id => !nonEmpty(id))) {
      throw new MemoryStoreError('presentedIds/presentedActionIds 必须是 id 数组', 'MEMORY_BAD_ARGUMENT')
    }
    const ids = [...new Set(presentedIds.map(id => id.trim()))]
    const actionIds = [...new Set(presentedActionIds.map(id => id.trim()))]
    return this._enqueue(async () => {
      const currentWake = await this._currentWake(agent)
      const snapshot = await this._readCatalog(agent, { persist: false })
      let changed = false
      const entries = snapshot.catalog.entries.map(entry => {
        if (!ids.includes(entry.id) || entry.status === 'deleted') return entry
        changed = true
        return {
          ...entry,
          presentCount: (entry.presentCount ?? 0) + 1,
          lastPresentedWake: currentWake,
        }
      })
      const trace = await this._traceChange(agent, {
        type: 'injected',
        time: new Date().toISOString(),
        sessionId: sessionIdOf(agent),
        scanId: scanId ?? null,
        presentedIds: ids,
        presentedActionIds: actionIds,
        adoption: 'unknown',
      })
      if (changed) {
        const catalog = { ...snapshot.catalog, indexRevision: snapshot.catalog.indexRevision + 1, entries }
        await this._commit(agent, [
          { path: CATALOG_PATH, text: this._catalogText(catalog) },
          trace.change,
        ], new Map([[CATALOG_PATH, snapshot], [TRACE_PATH, trace.snapshot]]))
      } else {
        await this._commit(agent, [trace.change], new Map([[TRACE_PATH, trace.snapshot]]))
      }
      return { scanId, presentedIds: ids, presentedActionIds: actionIds, adoption: 'unknown' }
    })
  }

  /** Read and validate durable tombstones used to recover post-delete crashes. */
  async _readTombstones(agent) {
    const snapshot = await this._snapshot(agent, TOMBSTONE_PATH)
    if (snapshot.content === undefined) return []
    const records = []
    const lines = snapshot.content.split(/\r?\n/)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim()
      if (!line) continue
      let record
      try {
        record = JSON.parse(line)
      } catch (cause) {
        throw new MemoryStoreError(`cache tombstones 第 ${index + 1} 行不是合法 JSON`, 'MEMORY_TOMBSTONE_INVALID', { cause })
      }
      if (!isRecord(record) || record.type !== 'cache-tombstone' || !nonEmpty(record.id)
        || !nonEmpty(record.path) || !Number.isInteger(record.revision) || record.revision < 1) {
        throw new MemoryStoreError(`cache tombstones 第 ${index + 1} 行结构无效`, 'MEMORY_TOMBSTONE_INVALID')
      }
      records.push(record)
    }
    return records
  }

  /**
   * Archive/handoff-boundary maintenance only. Do not call this from pre-step:
   * this method deliberately performs tombstoned body deletion for expired cache entries.
   */
  async maintain(agent) {
    return this._enqueue(async () => {
      const currentWake = await this._currentWake(agent)
      const options = { ...this._options(), currentWake }
      let snapshot = await this._readCatalog(agent, { persist: false })
      let catalog = snapshot.catalog
      const newlyExpired = catalog.entries.filter(entry => entry.zone === 'cache' && entry.status !== 'expired'
        && entry.status !== 'deleted' && cacheRetention(entry, currentWake, options).expired)

      if (newlyExpired.length) {
        const ids = new Set(newlyExpired.map(entry => entry.id))
        const entries = catalog.entries.map(entry => ids.has(entry.id)
          ? { ...entry, status: 'expired', expiredWake: currentWake }
          : entry)
        catalog = { ...catalog, indexRevision: catalog.indexRevision + 1, entries }
        await this._commit(agent, [
          { path: CATALOG_PATH, text: this._catalogText(catalog) },
          ...this._indexChanges(catalog, 'cache', currentWake),
        ], new Map([[CATALOG_PATH, snapshot]]))
        snapshot = await this._snapshot(agent, CATALOG_PATH)
      }

      const expired = catalog.entries.filter(entry => entry.zone === 'cache' && entry.status === 'expired')
      const deleted = []
      const retained = []
      const missing = []
      const missingCandidates = []
      const recovered = []
      const recoveredWake = new Map()
      for (const entry of expired) {
        let body
        try {
          body = await this._snapshot(agent, entry.path)
        } catch (error) {
          retained.push({ id: entry.id, reason: `读取正文失败：${errorText(error)}` })
          continue
        }
        if (body.content === undefined) {
          missingCandidates.push(entry)
          continue
        }
        const tombstone = {
          type: 'cache-tombstone',
          time: new Date().toISOString(),
          id: entry.id,
          revision: entry.revision ?? 1,
          path: entry.path,
          trigger: entry.trigger,
          createdWake: entry.createdWake ?? 1,
          lastConfirmedWake: entry.lastConfirmedWake ?? entry.createdWake ?? 1,
          present: entry.presentCount ?? 0,
          open: entry.openCount ?? 0,
          presentCount: entry.presentCount ?? 0,
          openCount: entry.openCount ?? 0,
          deletedWake: currentWake,
          reason: 'cache-expired',
          bodyHash: createHash('sha256').update(body.content).digest('hex'),
        }
        try {
          await this._appendJsonl(agent, tombstone, { path: TOMBSTONE_PATH, rotate: false })
        } catch (error) {
          // Deletion is strictly forbidden unless the durable tombstone append succeeded.
          retained.push({ id: entry.id, reason: `tombstone 写入失败：${errorText(error)}` })
          continue
        }
        try {
          await this.ctx.fs.deleteFile(
            body.target,
            { version: body.version },
            undefined,
            this._sandboxPolicy(agent),
          )
          deleted.push(entry.id)
        } catch (error) {
          retained.push({ id: entry.id, reason: `正文 CAS 删除失败：${errorText(error)}` })
        }
      }
      if (missingCandidates.length > 0) {
        const tombstones = await this._readTombstones(agent)
        for (const entry of missingCandidates) {
          // A missing body is recoverable only when the durable tombstone proves
          // this exact id/revision/path was already deleted by this workflow.
          const tombstone = tombstones.findLast(record => record.id === entry.id
            && record.revision === (entry.revision ?? 1) && record.path === entry.path)
          if (tombstone) {
            recovered.push(entry.id)
            recoveredWake.set(entry.id, Number.isInteger(tombstone.deletedWake) ? tombstone.deletedWake : currentWake)
          } else {
            missing.push(entry.id)
          }
        }
      }
      const finalized = [...deleted, ...recovered]
      if (finalized.length > 0) {
        const ids = new Set(finalized)
        const entries = catalog.entries.map(entry => ids.has(entry.id)
          ? { ...entry, status: 'deleted', deletedWake: recoveredWake.get(entry.id) ?? currentWake }
          : entry)
        catalog = { ...catalog, indexRevision: catalog.indexRevision + 1, entries }
        await this._commit(agent, [
          { path: CATALOG_PATH, text: this._catalogText(catalog) },
          ...this._indexChanges(catalog, 'cache', currentWake),
        ], new Map([[CATALOG_PATH, snapshot]]))
      }
      return {
        status: retained.length || missing.length ? 'error' : 'ok',
        currentWake,
        expired: expired.map(entry => entry.id),
        deleted,
        recovered,
        retained,
        missing,
      }
    })
  }
}

export default MemoryStore
