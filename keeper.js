/**
 * keeper.js —— 记忆租约与两区四类记忆目录的纯机制层（服务名 `memoryKeeper`）。
 *
 * 职责：
 * - 解析 <workspace>/my-memories 目录，读写 state.json（CAS + 租约围栏）。
 * - 租约：抢占 / 续租 / 失联接管 / 访客只写 pending。
 * - archive：owner 且租约新鲜时推进一次清醒期（wake += 1）并释放租约，
 *   按 sessionId + epoch 幂等（同一次交接重复调用不会重复 +1）；归档成功后会
 *   吸收 pending/ 里的访客待办（写入 short-term.md 的独立小节并删除已吸收文件）。
 * - appendPending：访客或兜底场景写 pending/ 待办。
 * - release：会话被 dispose 时释放租约，避免下一个会话被挡成 guest 直到 10 分钟超时。
 * 本文件不含任何阈值策略（触发点、注入、兜底步数都在 guard.js）。
 *
 * 依赖的宿主 API（逐条核对过 0.2.2-rc.5 的包源码）：
 * - ctx.fs.resolve(path, { cwd, signal }) -> FsTarget
 *   @deepseek-ai/dsh-fs src/index.ts:149；缺失路径也能解析（realpath 最近的存在
 *   祖先再拼回缺失后缀），见 @deepseek-ai/dsh-fs-local src/fsio.ts:178-227。
 * - ctx.fs.stat(target) -> FsInfo | undefined（version 即新鲜度令牌）
 *   @deepseek-ai/dsh-fs src/index.ts:198；FsInfo.version 见 src/types.ts:76-83。
 * - ctx.fs.readText(target) -> string（缺失/非普通文件抛带 code 的 FsError）
 *   @deepseek-ai/dsh-fs src/index.ts:216-222。
 * - ctx.fs.listDir(target) -> FsDirEntry[]（直接子项、按名字排序、只含元数据）
 *   @deepseek-ai/dsh-fs src/index.ts:262-269；FsDirEntry 见 src/types.ts:104-115。
 * - ctx.fs.deleteFile(target, expected?, signal?, sandboxPolicy?) -> FsDeleteOutcome
 *   @deepseek-ai/dsh-fs src/index.ts:333-350；吸收 pending 后用它删除已吸收文件。
 * - ctx.fs.writeText(target, content, expected?, signal?, sandboxPolicy?)
 *   @deepseek-ai/dsh-fs src/index.ts:283-289。
 *   expected 是 CAS/版本守卫：
 *     { kind: 'createIfAbsent' } | { kind: 'replaceIfVersion', version }
 *   @deepseek-ai/dsh-fs src/types.ts:123-125；FsWriteOutcome 见 src/types.ts:128-144。
 *   - 不传 expected = 无条件覆盖；不传 sandboxPolicy = 由后端自己的默认策略执行
 *     （"Omit to leave the backend its own default"，src/index.ts:278-281）。
 *   - 父目录不需要预建：本地/沙箱后端在 writeText 内部 mkdir -p
 *     @deepseek-ai/dsh-fs-local src/fsio.ts:616（writeFileAtomic）。
 * - ctx.workingDirectory.get(session) -> string
 *   @deepseek-ai/dsh-working-directory src/index.ts:141-143（无 IO，读投影）。
 * - ctx.agents.get(sessionId) -> Agent | undefined；ctx.agents.list() -> Agent[]
 *   @deepseek-ai/dsh-agent src/index.ts:580-590。
 * - ctx.sandboxPolicy.resolve({ session }) -> SandboxExecutionPolicy
 *   @deepseek-ai/dsh-sandbox-policy src/index.ts:208-220：mode 取 session 日志里的
 *   sandbox/mode，workspaceRoot 取 session.header.cwd。把该策略传给 writeText，
 *   让插件写入与文件工具走同一套沙箱判定；没有该服务时省略（后端默认）。
 *
 * 已知不确定点（均已按“降级行为”实现，不依赖猜测）：
 * - stat 与 readText 之间文件被删除会抛 FS_NOT_FOUND；_readState 重读一次后再抛
 *   （不把这种竞态当成数据错误）。
 * - 本地后端的 FsVersion 由 dev:ino:size:mtimeNs:ctimeNs 组成
 *   （dsh-fs-local src/fsio.ts:75-77），同一内容重写也会换版本，因此 CAS 版本号
 *   可以安全地当作“文件自读取后是否被改过”的判据。
 * - 状态文件存在但内容非法时不静默重置（避免吞掉记忆编号），抛
 *   MEMORY_STATE_INVALID，由 guard 记录警告并跳过本次交接。
 * - state.json 的 lease.takeoverReason 只在接管时写入，是租约规则“记
 *   takeoverReason”的落点；其余字段与需求给出的 state.json 形状一致。
 * - 吸收 pending 的顺序是“追加 short-term.md 成功后才删除文件”：写入失败时一个
 *   文件都不删；删除失败时文件保留（short-term.md 里的 `<!-- memory-guard:absorbed:
 *   <文件名> -->` 标记会让下一次归档跳过重复追加、只重试删除），日志与返回值的
 *   warnings 都会报告，不静默丢。
 * - 对外 writeState 默认只做“同 epoch 替换”；需要推进 epoch（接管）的调用方
 *   必须显式传 baseEpoch = 旧 epoch，并把 nextState.lease.epoch 设为旧 epoch + 1。
 *
 * 约定的错误码（guard.js 用 error.code 字符串识别，不 import 本文件）：
 *   MEMORY_NOT_OWNER / MEMORY_LEASE_EXPIRED / MEMORY_FENCED /
 *   MEMORY_CAS_CONFLICT / MEMORY_STATE_INVALID / MEMORY_NO_WORKING_DIRECTORY /
 *   MEMORY_BAD_ARGUMENT / MEMORY_SESSION_MISMATCH / MEMORY_STATE_UNREADABLE
 *
 * 并发模型：单进程内多个会话异步调用。所有 state.json 写入都是
 * “先读（state + FsVersion）→ 在旧 epoch 上规划 → writeText(CAS)”；
 * CAS 失败重读一次重试，再失败抛 MEMORY_CAS_CONFLICT。旧 epoch 的写入
 * 在 writeState 的围栏检查处被拒绝（见 writeState）。
 */

import { Service } from '@deepseek-ai/cordis'
import { isAbsolute, join } from 'node:path'

const ROOT_DIR = 'my-memories'
const STATE_FILE = 'state.json'
const PENDING_DIR = 'pending'
const STATE_SCHEMA = 1

/** 租约心跳超过 10 分钟即视为 owner 已失联（需求硬性规则）。 */
const LEASE_TIMEOUT_MS = 10 * 60 * 1000

/** 状态文件 CAS 冲突时的最大写入尝试次数（首次 + 重试一次）。 */
const MAX_WRITE_ATTEMPTS = 2

export class MemoryKeeperError extends Error {
  /**
   * @param {string} message
   * @param {string} code - 上述错误码之一。
   * @param {{ cause?: unknown }} [options]
   */
  constructor(message, code, options = {}) {
    super(message, options)
    this.name = 'MemoryKeeperError'
    this.code = code
  }
}

/** @param {unknown} value */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** @param {unknown} value */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0
}

/** ISO 时间戳；统一用 UTC，避免跨时区协作时出现“未来心跳”。 @param {number} time */
function iso(time) {
  return new Date(time).toISOString()
}

/** @param {string} value */
function parseTime(value) {
  const time = Date.parse(value)
  return Number.isFinite(time) ? time : Number.NaN
}

/** 心跳是否仍然新鲜（无效/缺失心跳按过期处理，宁可接管也不让租约永久卡死）。 */
function isHeartbeatFresh(lease, now) {
  if (!isNonEmptyString(lease.heartbeat)) return false
  const heartbeat = parseTime(lease.heartbeat)
  if (!Number.isFinite(heartbeat)) return false
  return now - heartbeat <= LEASE_TIMEOUT_MS
}

/** 与需求给出的 state.json 形状一致的初始状态。 */
function createDefaultState() {
  return {
    schema: STATE_SCHEMA,
    wake: 1,
    lease: { owner: null, epoch: 0, since: null, heartbeat: null },
    lastArchive: { wake: 0, at: null, by: null },
  }
}

/**
 * 严格校验并归一化 state.json（只保留需求列出的字段，外加 takeoverReason）。
 * @param {unknown} value
 * @returns {object}
 */
function normalizeState(value) {
  const fail = (why) => {
    throw new MemoryKeeperError(`state.json 不可用：${why}`, 'MEMORY_STATE_INVALID')
  }
  if (!isRecord(value)) fail('根值不是对象')
  if (value.schema !== STATE_SCHEMA) fail(`schema 必须为 ${STATE_SCHEMA}，实际为 ${String(value.schema)}`)
  if (!Number.isInteger(value.wake) || value.wake < 1) fail('wake 必须是 >= 1 的整数')

  const lease = value.lease
  if (!isRecord(lease)) fail('lease 不是对象')
  const owner = lease.owner ?? null
  if (owner !== null && !isNonEmptyString(owner)) fail('lease.owner 必须是 null 或非空字符串')
  if (!Number.isInteger(lease.epoch) || lease.epoch < 0) fail('lease.epoch 必须是 >= 0 的整数')
  const since = lease.since ?? null
  if (since !== null && !isNonEmptyString(since)) fail('lease.since 必须是 null 或 ISO 字符串')
  const heartbeat = lease.heartbeat ?? null
  if (heartbeat !== null && !isNonEmptyString(heartbeat)) fail('lease.heartbeat 必须是 null 或 ISO 字符串')
  if (lease.takeoverReason !== undefined && typeof lease.takeoverReason !== 'string') {
    fail('lease.takeoverReason 必须是字符串')
  }

  const lastArchive = value.lastArchive ?? { wake: 0, at: null, by: null }
  if (!isRecord(lastArchive)) fail('lastArchive 不是对象')
  if (!Number.isInteger(lastArchive.wake) || lastArchive.wake < 0) fail('lastArchive.wake 必须是 >= 0 的整数')
  const at = lastArchive.at ?? null
  if (at !== null && !isNonEmptyString(at)) fail('lastArchive.at 必须是 null 或 ISO 字符串')
  const by = lastArchive.by ?? null
  if (by !== null && !isNonEmptyString(by)) fail('lastArchive.by 必须是 null 或非空字符串')

  return {
    schema: STATE_SCHEMA,
    wake: value.wake,
    lease: {
      owner,
      epoch: lease.epoch,
      since,
      heartbeat,
      ...lease.takeoverReason === undefined ? {} : { takeoverReason: lease.takeoverReason },
    },
    lastArchive: { wake: lastArchive.wake, at, by },
  }
}

/** @param {object} state */
function serializeState(state) {
  // 2 空格缩进 + 结尾换行：便于人工审阅与 git diff。
  return `${JSON.stringify(state, null, 2)}\n`
}

/** @param {unknown} value */
function parseStateText(value) {
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch (error) {
    throw new MemoryKeeperError('state.json 不是合法 JSON', 'MEMORY_STATE_INVALID', { cause: error })
  }
  return normalizeState(parsed)
}

/** 状态文件写失败是否属于“观察过期/已存在”的可重试冲突。 @param {unknown} error */
function isConflictError(error) {
  if (!isRecord(error)) return false
  return error.code === 'FS_STALE_VERSION'
    || error.code === 'FS_NOT_OBSERVED'
    || error.code === 'FS_ALREADY_EXISTS'
}

/** @param {unknown} error */
function isNotFoundError(error) {
  return isRecord(error) && (error.code === 'FS_NOT_FOUND' || error.code === 'FS_NOT_OBSERVED')
}

/** pending 目录不存在（或不是目录）不是错误：还没有访客待办。 @param {unknown} error */
function isMissingDirectoryError(error) {
  return isRecord(error) && (error.code === 'FS_NOT_FOUND' || error.code === 'FS_NOT_DIRECTORY')
}

/** @param {number} time */
function timestampSlug(time) {
  // Windows 文件名不允许 ':'，统一把 ISO 里的 ':' 和 '.' 换成 '-'。
  return iso(time).replace(/[:.]/g, '-')
}

/** 把 sessionId 收敛为安全的文件名片段。 @param {string} sessionId */
function safeSessionId(sessionId) {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, '_')
}

/** @param {unknown} agent */
function sessionIdOf(agent) {
  const id = isRecord(agent) ? agent.id : undefined
  if (!isNonEmptyString(id)) {
    throw new MemoryKeeperError('agent.id 不是有效会话 id', 'MEMORY_BAD_ARGUMENT')
  }
  return id
}

/** 服务实现。Cordis 注册名：memoryKeeper。 */
class MemoryKeeper extends Service {
  /** 需要的宿主服务：文件、工作目录、Agent 注册表（用于判定 owner 是否失联）。 */
  static inject = ['fs', 'workingDirectory', 'agents']

  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx
   */
  constructor(ctx) {
    super(ctx, 'memoryKeeper')
  }

  /**
   * 解析 <workspace>/my-memories 的绝对路径。
   * 用 ctx.workingDirectory 取会话工作目录，再用 ctx.fs.resolve 做后端规范化
   * （来源：dsh-working-directory src/index.ts:141-143，dsh-fs src/index.ts:149）。
   * @param {object} agent
   * @returns {Promise<string>} 绝对路径（displayPath）
   */
  async dir(agent) {
    const target = await this._rootTarget(agent)
    return target.displayPath
  }

  /**
   * 读取 state.json；文件不存在时返回默认状态。
   * @param {object} agent
   * @returns {Promise<object>}
   */
  async readState(agent) {
    const { state } = await this._readState(agent)
    return state
  }

  /**
   * 写入完整状态（同 epoch 替换）。调用方必须持有本次读取时的 epoch：
   * - 默认 baseEpoch = nextState.lease.epoch；
   * - 若调用方要推进 epoch（接管），传 baseEpoch = 旧 epoch，且
   *   nextState.lease.epoch = 旧 epoch + 1。
   * 写入前会重新读取磁盘状态并校验 lease.epoch === baseEpoch；旧 epoch 的写入
   * 抛 MEMORY_FENCED。CAS 冲突时重读重试一次，再失败抛 MEMORY_CAS_CONFLICT。
   * @param {object} agent
   * @param {object} nextState
   * @param {{ baseEpoch?: number }} [options]
   * @returns {Promise<object>} 实际写入的归一化状态
   */
  async writeState(agent, nextState, options = {}) {
    const normalized = normalizeState(nextState)
    const baseEpoch = options.baseEpoch ?? normalized.lease.epoch
    if (!Number.isInteger(baseEpoch) || baseEpoch < 0) {
      throw new MemoryKeeperError('writeState: baseEpoch 必须是 >= 0 的整数', 'MEMORY_BAD_ARGUMENT')
    }
    return this._transact(agent, () => ({ kind: 'write', state: normalized, result: normalized }), baseEpoch)
  }

  /**
   * 租约抢占/续租。返回 { role, state, reason }：
   * - 无 owner -> 本会话抢占，epoch 不变；
   * - owner 是自己 -> 续租（刷新 heartbeat）；
   * - owner 是别的活跃会话（存在且非 idle）-> guest；
   * - owner 失联（agent 不存在，或 heartbeat 超过 10 分钟）-> 接管，epoch + 1，
   *   并把 takeoverReason 记进 lease。
   * 需求未覆盖的灰区，按“不抢占活着的会话”处理：owner 存在、heartbeat 新鲜但
   * 处于 idle，视为仍持有租约 -> guest；这样空闲但未交接的会话不会被他人的下一次
   * pre-step 抢走。
   * @param {object} agent
   * @returns {Promise<{ role: 'owner' | 'guest', state: object, reason: string }>}
   */
  async acquire(agent) {
    const sessionId = sessionIdOf(agent)
    const now = Date.now()
    return this._transact(agent, state => this._planAcquire(state, sessionId, now))
  }

  /**
   * 续租：只有当前 owner 能调用（刷新 heartbeat）。
   * @param {object} agent
   * @returns {Promise<object>} 更新后的状态
   */
  async renew(agent) {
    const sessionId = sessionIdOf(agent)
    const now = Date.now()
    return this._transact(agent, (state) => {
      if (state.lease.owner !== sessionId) {
        throw new MemoryKeeperError(
          `续租失败：当前 owner 是 ${String(state.lease.owner)}，不是本会话 ${sessionId}`,
          'MEMORY_NOT_OWNER',
        )
      }
      const next = { ...state, lease: { ...state.lease, heartbeat: iso(now) } }
      return { kind: 'write', state: next, result: next }
    })
  }

  /**
   * 归档一次清醒期：只有当前 owner 且租约未过期时可调用。
   * wake += 1，写 lastArchive，释放租约（owner 置 null）。幂等：同一次交接
   * （同一 session，且 wake 未被再次推进）重复调用返回上次结果，不再 +1。
   * 真正推进 wake 后，会调用 {@link _absorbPending} 吸收 pending/ 访客待办：
   * 追加到 short-term.md 的独立小节，成功写入后才删除已吸收文件；失败保留原文件，
   * 通过返回值的 `absorb.warnings` 与 logger.warn 报告，绝不静默丢。
   * @param {object} agent
   * @param {{ bySession?: string, marker?: string }} [options]
   * @returns {Promise<{ wake: number, at: string | null, by: string | null, idempotent: boolean, marker: string, absorb?: { absorbed: number, retained: number, warnings: string[] } }>}
   */
  async archive(agent, options = {}) {
    const sessionId = sessionIdOf(agent)
    const bySession = options.bySession ?? sessionId
    if (bySession !== sessionId) {
      throw new MemoryKeeperError(
        `归档失败：bySession ${bySession} 与 agent 会话 ${sessionId} 不一致`,
        'MEMORY_SESSION_MISMATCH',
      )
    }
    const marker = isNonEmptyString(options.marker) ? options.marker : 'unknown'
    const now = Date.now()
    const result = await this._transact(agent, state => this._planArchive(state, sessionId, marker, now))
    if (result.idempotent) return result
    // 先完成 state.json 的 wake 推进与租约释放，再吸收 pending。这样即使吸收失败，
    // 归档本身已经成立，且 pending 文件仍保留，不会把交接卡死在半途。
    let absorb
    try {
      absorb = await this._absorbPending(agent)
    } catch (error) {
      const message = `吸收 pending 异常（wake 已推进，原文件保留）：${String(error)}`
      this.ctx.logger?.warn?.(`[memory-keeper] ${message}`)
      absorb = { absorbed: 0, retained: 0, warnings: [message] }
    }
    return { ...result, absorb }
  }

  /**
   * 释放本会话持有的租约（agent/disposed 时调用）：owner 置 null，wake 不变。
   * 不是 owner 时是 no-op（返回当前状态），不会抢占别人的租约。
   * @param {object} agent
   * @returns {Promise<object>} 释放后的状态（或原状态）
   */
  async release(agent) {
    const sessionId = sessionIdOf(agent)
    const now = Date.now()
    return this._transact(agent, (state) => {
      if (state.lease.owner !== sessionId) return { kind: 'done', result: state }
      const next = {
        ...state,
        lease: {
          owner: null,
          epoch: state.lease.epoch,
          since: state.lease.since,
          heartbeat: iso(now),
        },
      }
      return { kind: 'write', state: next, result: next }
    })
  }

  /**
   * 访客写入 pending/<timestamp>-<sessionId>.md（只登记，不改 wake）。
   * 父目录由 ctx.fs.writeText 内部创建（dsh-fs-local src/fsio.ts:616）。
   * @param {object} agent
   * @param {string} text
   * @returns {Promise<{ path: string }>}
   */
  async appendPending(agent, text) {
    const sessionId = sessionIdOf(agent)
    const now = Date.now()
    const base = `${timestampSlug(now)}-${safeSessionId(sessionId)}`
    const body = [
      '# 记忆交接待办',
      '',
      `- 会话：${sessionId}`,
      `- 时间：${iso(now)}`,
      '',
      String(text ?? '').trim(),
      '',
    ].join('\n')
    let lastError
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const name = attempt === 0 ? `${base}.md` : `${base}-${attempt}.md`
      const target = await this._rootTarget(agent, PENDING_DIR, name)
      try {
        await this.ctx.fs.writeText(
          target,
          body,
          { kind: 'createIfAbsent' },
          undefined,
          this._sandboxPolicy(agent),
        )
        return { path: target.displayPath }
      } catch (error) {
        if (isConflictError(error)) { lastError = error; continue }
        throw error
      }
    }
    throw new MemoryKeeperError('pending 记录写入失败：同名文件持续冲突', 'MEMORY_CAS_CONFLICT', { cause: lastError })
  }

  // ---------------------------------------------------------------------------
  // 内部实现
  // ---------------------------------------------------------------------------

  /** 解析 my-memories 下的目标；缺失路径也可解析（dsh-fs-local src/fsio.ts:178-227）。 */
  async _rootTarget(agent, ...parts) {
    const session = isRecord(agent) ? agent.session : undefined
    if (!isRecord(session) || !isRecord(this.ctx.workingDirectory)) {
      throw new MemoryKeeperError('无法取得会话工作目录服务', 'MEMORY_NO_WORKING_DIRECTORY')
    }
    const cwd = this.ctx.workingDirectory.get(session)
    if (!isNonEmptyString(cwd) || !isAbsolute(cwd)) {
      throw new MemoryKeeperError(
        `无法解析工作目录下的记忆目录：cwd=${String(cwd)}`,
        'MEMORY_NO_WORKING_DIRECTORY',
      )
    }
    const target = join(cwd, ROOT_DIR, ...parts)
    return this.ctx.fs.resolve(target, { cwd })
  }

  /** 取与文件工具一致的沙箱策略（dsh-sandbox-policy src/index.ts:208-220）；取不到就让后端用自己的默认。 */
  _sandboxPolicy(agent) {
    const sandboxPolicy = this.ctx.get('sandboxPolicy')
    if (!isRecord(sandboxPolicy) || typeof sandboxPolicy.resolve !== 'function') return undefined
    try {
      return sandboxPolicy.resolve({ session: agent.session })
    } catch (error) {
      this.ctx.logger?.warn?.(`[memory-keeper] 解析沙箱策略失败，按后端默认写入：${String(error)}`)
      return undefined
    }
  }

  /**
   * 吸收 pending/ 里的访客待办：把它们追加进 short-term.md 的独立小节，
   * 并删除已吸收的文件。
   *
   * 顺序与失败语义（需求要求“吸收失败保留原文件，不能静默丢”）：
   * 1. listDir 列出 pending/*.md；
   * 2. 逐个读取内容，拼成带 `<!-- memory-guard:absorbed:<文件名> -->` 标记的小节
   *    （标记用于避免“写入成功但删除失败”后下次归档重复追加）；
   * 3. 写 short-term.md（stat 版本 + CAS；失败则一个文件都不删，全部保留）；
   * 4. 逐个 deleteFile；失败只记 warning 并保留该文件（内容已在 short-term.md 里，
   *    下次归档凭标记跳过追加、只重试删除）。
   * @param {object} agent
   * @returns {Promise<{ absorbed: number, retained: number, warnings: string[] }>}
   */
  async _absorbPending(agent) {
    const warnings = []
    let entries
    try {
      entries = await this.ctx.fs.listDir(await this._rootTarget(agent, PENDING_DIR))
    } catch (error) {
      if (isMissingDirectoryError(error)) return { absorbed: 0, retained: 0, warnings }
      const message = `列出 pending/ 失败，保留全部待办：${String(error)}`
      this.ctx.logger?.warn?.(`[memory-keeper] ${message}`)
      warnings.push(message)
      return { absorbed: 0, retained: 0, warnings }
    }
    const files = entries.filter(entry => entry.type === 'file' && entry.name.endsWith('.md'))
    if (files.length === 0) return { absorbed: 0, retained: 0, warnings }

    const shortTermTarget = await this._rootTarget(agent, 'short-term.md')
    const before = await this.ctx.fs.stat(shortTermTarget)
    let existing = ''
    if (before !== undefined) {
      try {
        existing = await this.ctx.fs.readText(shortTermTarget)
      } catch (error) {
        const message = `读取 short-term.md 失败，pending 文件全部保留：${String(error)}`
        this.ctx.logger?.warn?.(`[memory-keeper] ${message}`)
        warnings.push(message)
        return { absorbed: 0, retained: files.length, warnings }
      }
    }

    const stamp = iso(Date.now())
    const sections = []
    const claimed = []
    for (const file of files) {
      const marker = `<!-- memory-guard:absorbed:${file.name} -->`
      if (existing.includes(marker) || sections.some(section => section.includes(marker))) {
        // 上次已写入 short-term.md，只是删除失败：本次只重试删除。
        claimed.push(file)
        continue
      }
      try {
        const content = await this.ctx.fs.readText(file.target)
        sections.push([
          `### 来源：${file.name}`,
          '',
          `- 吸收时间：${stamp}`,
          marker,
          '',
          content.trim(),
          '',
        ].join('\n'))
        claimed.push(file)
      } catch (error) {
        warnings.push(`读取 ${file.name} 失败，已保留：${String(error)}`)
      }
    }

    if (sections.length > 0) {
      const block = [
        '',
        `## 已吸收的访客待办（${stamp}）`,
        '',
        '> 由 memory-guard 在归档时自动从 pending/ 吸收；请把其中有长期价值的内容并入长期记忆。',
        '',
        ...sections,
      ].join('\n')
      const expected = before === undefined
        ? { kind: 'createIfAbsent' }
        : { kind: 'replaceIfVersion', version: before.version }
      try {
        await this.ctx.fs.writeText(
          shortTermTarget,
          `${existing}${block}`,
          expected,
          undefined,
          this._sandboxPolicy(agent),
        )
      } catch (error) {
        const message = `short-term.md 写入失败，pending 文件全部保留：${String(error)}`
        this.ctx.logger?.warn?.(`[memory-keeper] ${message}`)
        warnings.push(message)
        return { absorbed: 0, retained: files.length, warnings }
      }
    }

    let absorbed = 0
    let retained = files.length - claimed.length
    for (const file of claimed) {
      try {
        await this.ctx.fs.deleteFile(
          file.target,
          file.version === undefined ? undefined : { version: file.version },
          undefined,
          this._sandboxPolicy(agent),
        )
        absorbed += 1
      } catch (error) {
        retained += 1
        const message = `删除 ${file.name} 失败，已保留原文件（内容已写入 short-term.md）：${String(error)}`
        this.ctx.logger?.warn?.(`[memory-keeper] ${message}`)
        warnings.push(message)
      }
    }
    return { absorbed, retained, warnings }
  }

  /**
   * 读取 state.json 及其 FsVersion。
   * 先 stat 拿版本、再 readText：把“版本早于读取”作为 CAS 基准，这样读取之后
   * 任何写入都会让版本变化并在写入时被 CAS 拒绝（不会把旧内容写到新版本上）。
   * @returns {Promise<{ state: object, version: unknown, target: object }>}
   */
  async _readState(agent) {
    const target = await this._rootTarget(agent, STATE_FILE)
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const info = await this.ctx.fs.stat(target)
      if (info === undefined) {
        return { state: createDefaultState(), version: undefined, target }
      }
      try {
        const text = await this.ctx.fs.readText(target)
        return { state: parseStateText(text), version: info.version, target }
      } catch (error) {
        // stat 与 read 之间被删除：重试一次，仍失败则上抛。
        if (isNotFoundError(error) && attempt === 0) continue
        throw error
      }
    }
    throw new MemoryKeeperError('读取 state.json 失败', 'MEMORY_STATE_UNREADABLE')
  }

  /**
   * 通用事务：读 -> 规划 -> CAS 写；冲突时重读并重新规划一次。
   * @param {object} agent
   * @param {(state: object) => ({ kind: 'write', state: object, result: unknown } | { kind: 'done', result: unknown })} plan
   * @param {number} [expectedEpoch] - 围栏：磁盘上的 lease.epoch 必须等于它。
   */
  async _transact(agent, plan, expectedEpoch) {
    let lastError
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
      const snapshot = await this._readState(agent)
      if (expectedEpoch !== undefined && snapshot.state.lease.epoch !== expectedEpoch) {
        throw new MemoryKeeperError(
          `写入被围栏拒绝：磁盘 epoch=${snapshot.state.lease.epoch}，调用方 epoch=${expectedEpoch}`,
          'MEMORY_FENCED',
        )
      }
      const decision = plan(snapshot.state)
      if (decision.kind === 'done') return decision.result
      const expected = snapshot.version === undefined
        ? { kind: 'createIfAbsent' }
        : { kind: 'replaceIfVersion', version: snapshot.version }
      try {
        await this.ctx.fs.writeText(
          snapshot.target,
          serializeState(decision.state),
          expected,
          undefined,
          this._sandboxPolicy(agent),
        )
        return decision.result
      } catch (error) {
        if (isConflictError(error) && attempt < MAX_WRITE_ATTEMPTS - 1) {
          lastError = error
          continue
        }
        if (isConflictError(error)) {
          throw new MemoryKeeperError('state.json CAS 冲突：重读重试后仍失败', 'MEMORY_CAS_CONFLICT', { cause: error })
        }
        throw error
      }
    }
    throw new MemoryKeeperError('state.json CAS 冲突：重读重试后仍失败', 'MEMORY_CAS_CONFLICT', { cause: lastError })
  }

  /** 规划一次 acquire。 */
  _planAcquire(state, sessionId, now) {
    const lease = state.lease
    const stamp = iso(now)

    if (lease.owner === null) {
      // 无 owner：抢占，epoch 不变（需求规则）。
      const next = {
        ...state,
        lease: { owner: sessionId, epoch: lease.epoch, since: stamp, heartbeat: stamp },
      }
      return { kind: 'write', state: next, result: { role: 'owner', state: next, reason: 'claimed' } }
    }

    if (lease.owner === sessionId) {
      // owner 是自己：续租，不推进 epoch。
      const next = { ...state, lease: { ...lease, heartbeat: stamp } }
      return { kind: 'write', state: next, result: { role: 'owner', state: next, reason: 'renewed' } }
    }

    const ownerAgent = this.ctx.agents.get(lease.owner)
    const heartbeatFresh = isHeartbeatFresh(lease, now)
    const lost = ownerAgent === undefined || !heartbeatFresh
    if (!lost) {
      // 别人持有且仍活跃/新鲜：guest，只读不写。
      return {
        kind: 'done',
        result: { role: 'guest', state, reason: ownerAgent.status === 'idle' ? 'owner-idle' : 'owner-active' },
      }
    }

    // owner 失联：接管，epoch + 1，记录 takeoverReason。
    const reason = ownerAgent === undefined
      ? `owner session ${lease.owner} 已不在 ctx.agents 中`
      : `owner session ${lease.owner} 的心跳已超过 ${Math.round(LEASE_TIMEOUT_MS / 60000)} 分钟`
    const next = {
      ...state,
      lease: {
        owner: sessionId,
        epoch: lease.epoch + 1,
        since: stamp,
        heartbeat: stamp,
        takeoverReason: reason,
      },
    }
    return {
      kind: 'write',
      state: next,
      result: { role: 'owner', state: next, reason: 'took-over', takeoverReason: reason },
    }
  }

  /** 规划一次 archive。 */
  _planArchive(state, sessionId, marker, now) {
    const { lease, lastArchive } = state

    // 幂等：上次归档正是本会话、且此后 wake 未被再次推进、租约已释放，
    // 视为同一次交接的重复调用（sessionId + epoch 的持久化投影：wake 只在
    // 归档时 +1，租约在该次归档的 epoch 上释放）。
    if (lease.owner === null && lastArchive.by === sessionId && lastArchive.wake === state.wake) {
      return {
        kind: 'done',
        result: {
          wake: state.wake,
          at: lastArchive.at,
          by: lastArchive.by,
          idempotent: true,
          marker,
        },
      }
    }

    if (lease.owner !== sessionId) {
      throw new MemoryKeeperError(
        `归档失败：本会话不是当前 owner（owner=${String(lease.owner)}）`,
        'MEMORY_NOT_OWNER',
      )
    }
    if (!isHeartbeatFresh(lease, now)) {
      throw new MemoryKeeperError('归档失败：租约心跳已过期，应先 acquire 接管或续租', 'MEMORY_LEASE_EXPIRED')
    }

    const wake = state.wake + 1
    const at = iso(now)
    const next = {
      schema: STATE_SCHEMA,
      wake,
      lease: {
        owner: null,
        epoch: lease.epoch,
        since: lease.since,
        heartbeat: lease.heartbeat ?? at,
      },
      lastArchive: { wake, at, by: sessionId },
    }
    return {
      kind: 'write',
      state: next,
      result: { wake, at, by: sessionId, idempotent: false, marker },
    }
  }
}

export default MemoryKeeper
export { MemoryKeeper }
