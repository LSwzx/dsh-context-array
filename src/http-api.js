/**
 * Host HTTP API for the M4 sidebar panel.
 *
 * One prefix route (`/api/context-array`) owned by the plugin. Reads answer local
 * store state; writes are refused unless the request is loopback **and** carries
 * `x-context-array-ui: 1`, the same guard the shipped plugins use, so another page
 * cannot drive the actions.
 */

import {
  acknowledgeInbox,
  deliverInbox,
  listInbox,
  sendInbox,
} from './inbox.js'
import { getQueueItem, listQueueItems, queueStats, QUEUE_STATUSES } from './queue.js'
import { listMemoryHistory } from './db-memories.js'
import { getPersonaProfile, setPersonaProfile } from './db.js'
import {
  exportBundle,
  exportMemoriesJson,
  exportMemoriesMarkdown,
  exportPersonaJson,
  exportPersonaMarkdown,
} from './export.js'
import { commitMemories, commitPersona, previewMemories, previewPersona } from './importer.js'
import {
  getEffectivePersona,
  getSessionPersonaProfile,
  setSessionPersonaProfile,
} from './db.js'
import {
  bindSessionToSpace,
  countActiveMemories,
  createSpace,
  deleteSpace,
  listBindings,
  listKnownSessions,
  listMemories,
  listSpacesDetailed,
  unbindSessionFromSpace,
  updateSpace,
} from './spaces.js'

/** The five allowed dimensions; also the only accepted `dimension` filter values. */
const MEMORY_DIMENSIONS = ['working', 'recent', 'fact', 'reflection', 'personality']

export const API_PREFIX = '/api/context-array'

/** Send one JSON response. */
function json(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** Loopback-only, and writes additionally require the UI header. */
function localRequest(req) {
  const address = req.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Read and parse a bounded JSON body. */
async function readJson(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 256 * 1024) throw new Error('BODY_TOO_LARGE')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/**
 * Register one route on whatever web server this fiber eventually gets.
 *
 * `ctx.get('webServer')` can legitimately be empty while the plugin activates (the web
 * carrier may mount later), so the old silent-noop path could leave the panel without a
 * route forever. `ctx.inject` runs now when the service exists and later when it
 * appears; the outcome is always recorded as an `http-api/*` event.
 *
 * @param {any} ctx
 * @param {object} route
 * @param {{ events?: { append: (record: object) => void } | null, warn?: (error: unknown) => void }} [options]
 * @returns {() => void}
 */
export function registerRoute(ctx, route, { events = null, warn = () => {} } = {}) {
  const announce = (status, extra = {}) => {
    try {
      events?.append({ type: `http-api/${status}`, at: new Date().toISOString(), ...extra })
    } catch {
      // Observability must never block registration.
    }
  }
  const attach = (web) => {
    if (!web || typeof web.register !== 'function') {
      announce('unavailable')
      return () => {}
    }
    try {
      const dispose = web.register(route)
      announce('registered')
      return typeof dispose === 'function' ? dispose : () => {}
    } catch (error) {
      warn(error)
      announce('failed', { message: String(error?.message ?? error) })
      return () => {}
    }
  }

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], (webCtx) => {
      const dispose = attach(webCtx?.webServer)
      if (typeof webCtx?.effect === 'function') webCtx.effect(() => dispose, 'context-array:http-api-route')
    })
    return () => {}
  }

  const web = ctx?.get?.('webServer')
  if (!web) {
    announce('unavailable')
    return () => {}
  }
  return attach(web)
}

/**
 * Sessions for the panel pickers.
 *
 * The corpus comes from the host's `sessionQuery.listSessions()` (live + persisted), so the
 * picker lists every session instead of only bound or currently-live ones. Titles are folded
 * with `readTitleSnapshots()`; a live title service is the fallback. Bindings are attached
 * from `session_space_links` so the picker can show which space a session reads.
 */
async function listSessionsForPicker(ctx, db) {
  const bindings = new Map(listKnownSessions(db).map((row) => [row.sessionId, row.links]))
  const entries = new Map()
  let records = []
  try {
    records = (await ctx.get?.('sessionQuery')?.listSessions?.()) ?? []
  } catch {
    records = []
  }
  for (const record of records) {
    const id = record?.header?.id ?? record?.id
    if (!id) continue
    // The panel is a human surface: subagent/delegated sessions are not user sessions.
    if (record?.header?.origin === 'subagent' || record?.header?.parentSession) continue
    entries.set(id, {
      sessionId: id,
      links: bindings.get(id) ?? [],
      live: record.live === true,
      title: null,
      createdAt: typeof record?.header?.createdAt === 'number' ? record.header.createdAt : null,
      subagent: record?.header?.origin === 'subagent' || Boolean(record?.header?.parentSession),
    })
  }
  // Anything bound but absent from the corpus still has to be selectable.
  for (const [id, links] of bindings) {
    if (!entries.has(id)) entries.set(id, { sessionId: id, links, live: false, title: null, titleSource: null, createdAt: null, subagent: false })
  }
  // Live agents that the corpus does not know yet (a session created in this turn).
  let live = []
  try {
    live = ctx.get?.('agents')?.list?.() ?? []
  } catch {
    live = []
  }
  for (const agent of live) {
    if (!agent?.id) continue
    const entry = entries.get(agent.id)
    if (entry) entry.live = true
    else entries.set(agent.id, { sessionId: agent.id, links: [], live: true, title: null, titleSource: null, createdAt: null, subagent: false })
  }

  const ids = [...entries.keys()]
  const query = (() => {
    try {
      return ctx.get?.('sessionQuery') ?? null
    } catch {
      return null
    }
  })()
  if (query && typeof query.readTitleSnapshots === 'function' && ids.length > 0) {
    try {
      const results = await query.readTitleSnapshots(ids)
      for (const result of results ?? []) {
        if (result?.status !== 'fulfilled') continue
        const snapshot = result.value?.title
        const title = snapshot?.title
        const entry = entries.get(result.sessionId)
        if (entry && typeof title === 'string' && title !== '') {
          entry.title = title
          entry.titleSource = snapshot?.source?.kind ?? null
        }
      }
    } catch {
      // Titles are decoration; the picker still works with ids.
    }
  }
  if (ids.some((id) => entries.get(id).title === null)) {
    const liveAgents = new Map(live.filter((agent) => agent?.id).map((agent) => [agent.id, agent]))
    const titleService = (() => {
      try {
        return ctx.get?.('sessionTitle') ?? null
      } catch {
        return null
      }
    })()
    for (const [id, entry] of entries) {
      if (entry.title !== null) continue
      const agent = liveAgents.get(id)
      if (!agent) continue
      try {
        const title = titleService?.get?.(agent.session)?.title
        if (typeof title === 'string' && title !== '') entry.title = title
      } catch {
        // Ignore a title failure for one session.
      }
    }
  }

  return [...entries.values()].sort((left, right) => {
    if (left.live !== right.live) return left.live ? -1 : 1
    const leftTime = left.createdAt ?? 0
    const rightTime = right.createdAt ?? 0
    return rightTime - leftTime || left.sessionId.localeCompare(right.sessionId)
  })
}

/**
 * Who is the memory manager right now, ignoring stale ids.
 *
 * A configured id (`adminSessionIds`) or a `role='admin'` binding only counts while the
 * session still exists in the host corpus; a deleted session therefore unlocks the
 * one-time claim instead of locking the instance out forever.
 */
function adminStateFrom({ sessions, db, config }) {
  const known = new Set(sessions.map((row) => row.sessionId))
  const configured = [...new Set(Array.isArray(config.adminSessionIds) ? config.adminSessionIds : [])].filter((id) =>
    known.has(id),
  )
  const bound = db
    .prepare("SELECT DISTINCT session_id FROM session_space_links WHERE role = 'admin'")
    .all()
    .map((row) => row.session_id)
    .filter((id) => known.has(id))
  const adminSessionId = configured[0] ?? bound[0] ?? null
  return {
    adminSessionId,
    configuredCount: configured.length,
    boundCount: bound.length,
    canClaim: adminSessionId === null,
  }
}

/**
 * Register the API route.
 *
 * @param {{ ctx: any, db: any, config: object, warn: (error: unknown) => void,
 *           events?: object | null, persona?: object | null }} input
 * @returns {() => void} disposer
 */
export function registerContextArrayApi({ ctx, db, config, warn, events = null, persona = null, inboxTracker = null, updateChecker = null, compat = null, onAdminClaimed = null }) {
  const route = {
    kind: 'prefix',
    path: API_PREFIX,
    async handler(req, res) {
      try {
        if (!localRequest(req)) return json(res, 403, { error: 'LOCAL_ONLY' })
        const url = new URL(req.url ?? '/', 'http://localhost')
        const path = url.pathname.replace(/^\/api\/context-array/, '').replace(/\/+$/, '') || '/'
        const method = (req.method ?? 'GET').toUpperCase()
        const write = method !== 'GET' && method !== 'HEAD'
        if (write && req.headers['x-context-array-ui'] !== '1') {
          return json(res, 403, { error: 'UI_HEADER_REQUIRED' })
        }
        const body = write ? await readJson(req) : {}

        if (method === 'GET' && path === '/persona') {
          const memories = db
            .prepare(
              `SELECT m.id, m.content, m.space_id, s.name AS space_name, m.timestamp
                 FROM memories AS m
                 LEFT JOIN memory_spaces AS s ON s.id = m.space_id
                WHERE m.dimension = 'personality' AND m.superseded_by IS NULL
                ORDER BY m.seq DESC
                LIMIT 50`,
            )
            .all()
          const sessionId = url.searchParams.get('sessionId') || ''
          return json(res, 200, {
            mode: persona?.mode ?? 'off',
            tools: persona?.tools ?? [],
            traits: persona?.traits ?? [],
            sessionId: sessionId === '' ? null : sessionId,
            profile: sessionId === '' ? { ...getPersonaProfile(db), scope: 'global' } : getEffectivePersona(db, sessionId),
            own: sessionId === '' ? null : getSessionPersonaProfile(db, sessionId),
            global: getPersonaProfile(db),
            memories,
            alerts: persona?.alerts ?? [],
          })
        }
        if (method === 'POST' && path === '/persona') {
          const text = String(body.text ?? '')
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
          if (text.length > 4000) return json(res, 400, { error: 'PERSONA_TOO_LONG' })
          const profile =
            sessionId === ''
              ? { ...setPersonaProfile(db, { text, updatedBy: 'human' }), scope: 'global' }
              : { ...setSessionPersonaProfile(db, { sessionId, text, updatedBy: 'human' }), scope: 'session' }
          try {
            events?.append({
              type: 'persona/updated',
              by: 'human',
              scope: profile.scope,
              sessionId: sessionId === '' ? null : sessionId,
              length: text.length,
              at: new Date().toISOString(),
            })
          } catch {
            // Observability only.
          }
          return json(res, 200, { profile })
        }
        if (method === 'GET' && path === '/update') {
          if (!updateChecker) return json(res, 200, { name: 'dsh-context-array', current: null, error: 'update-checker-unavailable' })
          const wanted = url.searchParams.get('check')
          const status = wanted === '1' ? await updateChecker.check({ auto: false }) : updateChecker.status()
          return json(res, 200, status)
        }
        if (method === 'POST' && path === '/update') {
          if (!updateChecker) return json(res, 503, { error: 'update-checker-unavailable' })
          const version = typeof body.version === 'string' && body.version !== '' ? body.version : undefined
          return json(res, 200, await updateChecker.install(version))
        }
        if (method === 'GET' && path === '/export') {
          const kind = url.searchParams.get('kind') || 'all'
          const format = (url.searchParams.get('format') || 'json') === 'markdown' ? 'markdown' : 'json'
          const sessionId = url.searchParams.get('sessionId') || ''
          if (kind === 'all') {
            return json(res, 200, { ok: true, ...exportBundle(db, { sessionId }) })
          }
          if (kind === 'persona') {
            return json(
              res,
              200,
              {
                ok: true,
                ...(format === 'markdown'
                  ? exportPersonaMarkdown(db, { sessionId })
                  : exportPersonaJson(db, { sessionId })),
              },
            )
          }
          if (kind === 'memories') {
            const spaceId = url.searchParams.get('spaceId') || ''
            const includeSuperseded = url.searchParams.get('includeSuperseded') === '1'
            if (spaceId !== '' && !listSpacesDetailed(db).some((space) => space.id === spaceId)) {
              return json(res, 404, { ok: false, error: 'SPACE_NOT_FOUND' })
            }
            const options = { spaceId: spaceId === '' ? null : spaceId, includeSuperseded }
            return json(
              res,
              200,
              { ok: true, ...(format === 'markdown' ? exportMemoriesMarkdown(db, options) : exportMemoriesJson(db, options)) },
            )
          }
          return json(res, 400, { ok: false, error: 'INVALID_KIND' })
        }
        if (method === 'POST' && path === '/import/preview') {
          const kind = String(body.kind ?? '')
          if (kind === 'persona') {
            return json(res, 200, previewPersona(db, {
              content: String(body.content ?? ''),
              sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
              mode: body.mode === 'append' ? 'append' : 'replace',
            }))
          }
          if (kind !== 'memories') return json(res, 400, { ok: false, error: 'INVALID_KIND' })
          const spaceId = String(body.spaceId ?? config.spaceId)
          if (!listSpacesDetailed(db).some((space) => space.id === spaceId)) {
            return json(res, 404, { ok: false, error: 'SPACE_NOT_FOUND' })
          }
          return json(res, 200, previewMemories(db, {
            content: String(body.content ?? ''),
            format: body.format === 'json' ? 'json' : 'markdown',
            spaceId,
          }))
        }
        if (method === 'POST' && path === '/import/commit') {
          if (body.confirm !== true) return json(res, 400, { ok: false, error: 'CONFIRM_REQUIRED' })
          const kind = String(body.kind ?? '')
          let result
          if (kind === 'persona') {
            result = commitPersona(db, {
              content: String(body.content ?? ''),
              sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
              mode: body.mode === 'append' ? 'append' : 'replace',
              confirm: true,
            })
          } else if (kind === 'memories') {
            const spaceId = String(body.spaceId ?? config.spaceId)
            if (!listSpacesDetailed(db).some((space) => space.id === spaceId)) {
              return json(res, 404, { ok: false, error: 'SPACE_NOT_FOUND' })
            }
            result = commitMemories(db, {
              content: String(body.content ?? ''),
              format: body.format === 'json' ? 'json' : 'markdown',
              spaceId,
              confirm: true,
            })
          } else {
            return json(res, 400, { ok: false, error: 'INVALID_KIND' })
          }
          try {
            events?.append({
              type: kind === 'persona' ? 'persona/imported' : 'memory/import-queued',
              at: new Date().toISOString(),
              ...(kind === 'persona'
                ? { sessionId: result.sessionId ?? null, length: result.profile?.text?.length ?? 0 }
                : { queued: result.queued ?? 0, deduped: result.deduped ?? 0, batchId: result.batchId ?? null }),
            })
          } catch {
            // Observability only.
          }
          return json(res, result.ok === false ? 400 : 200, result)
        }
        if (method === 'GET' && path === '/compat') {
          if (!compat) {
            return json(res, 200, {
              checkedAt: new Date().toISOString(),
              conflicts: [],
              hard: 0,
              warn: 0,
              unavailable: true,
              note: '兼容检测不可用（插件管理器未就绪）；本插件不会自动关闭任何插件。',
            })
          }
          const report = await compat.scan()
          try {
            events?.append({
              type: 'compat/checked',
              at: report.checkedAt,
              plugins: report.plugins.length,
              hard: report.hard,
              warn: report.warn,
            })
            if (report.hard > 0) {
              events?.append({
                type: 'compat/conflict-detected',
                at: report.checkedAt,
                ids: report.conflicts.filter((item) => item.severity === 'hard').map((item) => item.id),
              })
            }
          } catch {
            // Observability only.
          }
          return json(res, 200, report)
        }
        if (method === 'GET' && path === '/health') {
          return json(res, 200, { ok: true, spaces: listSpacesDetailed(db).length, queue: queueStats(db) })
        }
        if (method === 'GET' && path === '/overview') {
          const sessions = await listSessionsForPicker(ctx, db)
          return json(res, 200, {
            spaces: listSpacesDetailed(db),
            bindings: listBindings(db),
            sessions,
            queue: queueStats(db),
            wakeMaxPerHour: config.wakeMaxPerHour,
            defaultSpaceId: config.spaceId,
            admin: adminStateFrom({ sessions, db, config }),
          })
        }
        if (method === 'POST' && path === '/admin/claim') {
          // One-time onboarding: a human may appoint one existing (main) session as the
          // memory manager. Once an admin exists this endpoint stays closed forever; later
          // changes are deployment config only.
          const sessions = await listSessionsForPicker(ctx, db)
          const current = adminStateFrom({ sessions, db, config })
          if (!current.canClaim) {
            return json(res, 409, { claimed: false, error: 'ADMIN_ALREADY_EXISTS', admin: current })
          }
          const sessionId = String(body.sessionId ?? '').trim()
          if (sessionId === '') return json(res, 400, { claimed: false, error: 'SESSION_ID_REQUIRED' })
          const target = sessions.find((row) => row.sessionId === sessionId)
          if (!target) return json(res, 404, { claimed: false, error: 'SESSION_NOT_FOUND' })
          db.exec('BEGIN IMMEDIATE')
          try {
            db.prepare("DELETE FROM session_space_links WHERE role = 'admin'").run()
            db.prepare(
              `INSERT INTO session_space_links (session_id, space_id, role) VALUES (?, ?, 'admin')
               ON CONFLICT(session_id, space_id) DO UPDATE SET role = 'admin'`,
            ).run(sessionId, config.spaceId)
            db.exec('COMMIT')
          } catch (error) {
            try {
              db.exec('ROLLBACK')
            } catch {
              // The original failure is the useful one.
            }
            throw error
          }
          try {
            events?.append({ type: 'admin/claimed', sessionId, spaceId: config.spaceId, at: new Date().toISOString() })
          } catch {
            // Observability only.
          }
          try {
            onAdminClaimed?.(sessionId)
          } catch (error) {
            warn(error)
          }
          return json(res, 200, {
            claimed: true,
            admin: {
              adminSessionId: sessionId,
              session: { sessionId, title: target.title ?? null, live: target.live === true },
            },
          })
        }
        if (method === 'POST' && path === '/spaces/create') {
          const name = String(body.name ?? '').trim()
          if (name === '') return json(res, 400, { error: 'SPACE_NAME_REQUIRED' })
          return json(res, 200, { space: createSpace(db, { ...body, name }) })
        }
        if (method === 'POST' && path === '/spaces/update') {
          const space = updateSpace(db, body)
          return space ? json(res, 200, { space }) : json(res, 404, { space: null, error: 'SPACE_NOT_FOUND' })
        }
        if (method === 'POST' && path === '/spaces/delete') {
          const result = deleteSpace(db, String(body.id ?? ''), { defaultSpaceId: config.spaceId })
          return json(res, result.deleted ? 200 : 409, result.deleted ? result : { ...result, error: result.reason })
        }
        const historyMatch = path.match(/^\/memories\/([^/]+)\/history$/)
        if (method === 'GET' && historyMatch !== null) {
          const memoryId = decodeURIComponent(historyMatch[1])
          const versions = listMemoryHistory(db, memoryId)
          if (versions.length === 0) return json(res, 404, { error: 'MEMORY_NOT_FOUND', memoryId, versions: [] })
          return json(res, 200, {
            memoryId,
            currentId: versions.find((version) => version.current)?.id ?? null,
            versions,
          })
        }
        if (method === 'GET' && path === '/queue/stats') {
          return json(res, 200, { stats: queueStats(db) })
        }
        if (method === 'GET' && path === '/memories') {          const spaceId = url.searchParams.get('spaceId') ?? ''
          if (spaceId === '') return json(res, 400, { error: 'SPACE_ID_REQUIRED', memories: [], total: 0 })
          const dimension = url.searchParams.get('dimension') || undefined
          if (dimension !== undefined && !MEMORY_DIMENSIONS.includes(dimension)) {
            return json(res, 400, { error: 'INVALID_DIMENSION', memories: [], total: 0 })
          }
          const limit = Number(url.searchParams.get('limit') ?? 100)
          const offset = Number(url.searchParams.get('offset') ?? 0)
          const memories = listMemories(db, { spaceId, dimension, limit, offset })
          return json(res, 200, {
            memories,
            total: countActiveMemories(db, spaceId, dimension),
            limit: Math.min(Math.max(Number(limit) || 100, 1), 200),
            offset: Math.max(Number(offset) || 0, 0),
            dimension: dimension ?? null,
          })
        }
        if (method === 'POST' && path === '/memories/delete') {
          // Human callers may never modify memory: writes are the central memory
          // manager's job and go through the admin tools only.
          return json(res, 403, { deleted: false, error: 'MEMORY_READ_ONLY' })
        }
        if (method === 'POST' && path === '/bind') {
          const role = String(body.role ?? 'main')
          // Admin identity is deployment config (adminSessionIds) or an existing bound
          // role. The unauthenticated loopback UI must not be able to mint an admin.
          if (role === 'admin') return json(res, 403, { bound: false, error: 'ADMIN_ROLE_IS_CONFIG_ONLY' })
          if (!['main', 'sub'].includes(role)) return json(res, 400, { bound: false, error: 'INVALID_ROLE' })
          const result = bindSessionToSpace(db, { sessionId: body.sessionId, spaceId: body.spaceId, role })
          return json(res, result.bound ? 200 : 404, result.bound ? result : { ...result, error: result.reason })
        }
        if (method === 'POST' && path === '/unbind') {
          const result = unbindSessionFromSpace(db, body)
          return json(res, result.unbound ? 200 : 404, result.unbound ? result : { ...result, error: 'BINDING_NOT_FOUND' })
        }
        if (method === 'GET' && path === '/queue') {
          const status = url.searchParams.get('status') || undefined
          if (status !== undefined && status !== '' && !QUEUE_STATUSES.includes(status)) {
            return json(res, 400, { error: 'INVALID_STATUS', stats: queueStats(db), items: [] })
          }
          const sourceSessionId = url.searchParams.get('sourceSessionId') || undefined
          const limit = Number(url.searchParams.get('limit') ?? 50)
          const offset = Number(url.searchParams.get('offset') ?? 0)
          const listing = listQueueItems(db, {
            status: status || undefined,
            sourceSessionId,
            limit,
            offset,
            staleMinutes: config.queueStaleMinutes,
            maxRetries: config.queueMaxRetries,
          })
          return json(res, 200, {
            stats: queueStats(db),
            ...listing,
            limit: Math.min(Math.max(Number(limit) || 50, 1), 200),
            offset: Math.max(Number(offset) || 0, 0),
          })
        }
        if (method === 'GET' && path.startsWith('/queue/')) {
          const item = getQueueItem(db, decodeURIComponent(path.slice('/queue/'.length)))
          return item === null ? json(res, 404, { error: 'QUEUE_ITEM_NOT_FOUND' }) : json(res, 200, { item })
        }
        if (method === 'GET' && path === '/inbox') {
          const targetSessionId = url.searchParams.get('targetSessionId') ?? undefined
          const status = url.searchParams.get('status') || 'pending'
          if (!['pending', 'read', 'failed', 'all'].includes(status)) {
            return json(res, 400, { error: 'INVALID_STATUS', messages: [] })
          }
          return json(res, 200, { messages: listInbox(db, { targetSessionId, status }) })
        }
        if (method === 'POST' && path === '/inbox/send') {
          const targetSessionId = String(body.targetSessionId ?? '').trim()
          const content = String(body.content ?? '').trim()
          if (targetSessionId === '' || content === '') return json(res, 400, { error: 'TARGET_AND_CONTENT_REQUIRED' })
          const known = listKnownSessions(db).find((row) => row.sessionId === body.sourceSessionId)
          const inbox = sendInbox(db, {
            spaceId: String(body.spaceId || known?.links[0]?.spaceId || config.spaceId),
            sourceSessionId: body.sourceSessionId ?? null,
            targetSessionId,
            content,
          })
          // A duplicate row must not be delivered twice: the first send already took
          // effect, so report it instead of injecting the same text again.
          if (inbox.deduped) {
            return json(res, 200, {
              inboxId: inbox.id,
              deduped: true,
              delivery: { mode: 'duplicate', targetSessionId },
            })
          }
          const delivery = deliverInbox(ctx, {
            db,
            targetSessionId,
            content,
            wake: body.wake === true,
            maxPerHour: config.wakeMaxPerHour,
            globalMaxPerHour: config.wakeGlobalMaxPerHour,
            cooldownMinutes: config.wakeCooldownMinutes,
            inboxId: inbox.id,
            sourceSessionId: body.sourceSessionId ?? null,
            tracker: inboxTracker,
            hop: 0,
          })
          return json(res, 200, { inboxId: inbox.id, deduped: false, delivery })
        }
        if (method === 'POST' && path === '/inbox/ack') {
          const result = acknowledgeInbox(db, String(body.id ?? ''))
          return json(res, result.acknowledged ? 200 : 409, result.acknowledged ? result : { ...result, error: 'NOT_PENDING' })
        }
        return json(res, 404, { error: 'UNKNOWN_ROUTE', method, path })
      } catch (error) {
        warn(error)
        return json(res, 500, { error: String(error?.message ?? error) })
      }
    },
  }
  return registerRoute(ctx, route, { events, warn })
}
