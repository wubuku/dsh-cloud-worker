/**
 * Control-Plane HTTP Session Persistence Plugin (`dsh-cloud-session-http`).
 *
 * Implements `@deepseek-ai/dsh-session-persistence`'s `SessionPersistence`
 * over HTTP with fencing generations, 3s lease renewal heartbeat, cooperative
 * remote cancellation, and fail-closed tenant scoping.
 */

import {
  SessionPersistence,
  SessionPersistenceRevision,
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  SessionOwnershipLostError,
  SessionPersistenceNotFoundError,
  SessionReadOnlyError,
  assertContiguous,
  materializeAppendBatch,
  materializeCreateHeader,
  validateStoredEvents,
} from '@deepseek-ai/dsh-session-persistence'
import { SessionLogOffset } from '@deepseek-ai/dsh-session'

const LIVE_WRITE_BATCH_DELAY_MS = 150
const DEFAULT_LEASE_RENEW_INTERVAL_MS = 3_000
const MAX_CONSECUTIVE_RENEW_FAILURES = 2

class HttpSessionHandle {
  // Soft-private fields (Cordis proxies fail ECMAScript `#private` brand checks).
  _chain = Promise.resolve()
  _closing
  _buffered = []
  _batchTimer
  _renewTimer
  _drainPaused = false
  _draining
  _cursor
  _materialized
  _generation
  _tenantId
  _consecutiveRenewFailures = 0

  constructor(storage, id, header, access, state) {
    this.storage = storage
    this.id = id
    this.header = header
    this.access = access
    this.inheritedEventCount = SessionLogOffset(state.inheritedEventCount ?? 0)
    this._cursor = state.cursor ?? 0
    this._materialized = Boolean(state.materialized)
    this._generation = state.generation ?? 1
    this._tenantId = state.tenantId
    if (this.access === 'write') {
      this._startLeaseHeartbeat(state.leaseRenewIntervalMs ?? DEFAULT_LEASE_RENEW_INTERVAL_MS)
    }
  }

  get generation() {
    return this._generation
  }

  _startLeaseHeartbeat(intervalMs) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return
    this._renewTimer = setInterval(() => {
      if (this._closing !== undefined) return
      this.storage.renewLease(this.id, this._tenantId, this._generation).then((res) => {
        this._consecutiveRenewFailures = 0
        if (res?.cancelRequested === true) {
          this._stopLeaseHeartbeat()
          this.storage.notifyOwnershipAbort(this.id, 'cancelled_remotely')
        }
      }).catch((err) => {
        if (err instanceof SessionOwnershipLostError) {
          this._stopLeaseHeartbeat()
          this.storage.notifyOwnershipAbort(this.id, 'lease_lost')
          return
        }
        this._consecutiveRenewFailures += 1
        if (this._consecutiveRenewFailures >= MAX_CONSECUTIVE_RENEW_FAILURES) {
          this._stopLeaseHeartbeat()
          this.storage.notifyOwnershipAbort(this.id, 'lease_lost')
        }
      })
    }, intervalMs)
    this._renewTimer.unref?.()
  }

  _stopLeaseHeartbeat() {
    if (this._renewTimer !== undefined) {
      clearInterval(this._renewTimer)
      this._renewTimer = undefined
    }
  }

  async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options) {
    this._assertOpen('read')
    options?.signal?.throwIfAborted()
    if (!this._materialized && this.access === 'write') {
      return { eventState: 'detached', events: [] }
    }
    const events = await this.storage.fetchEvents(this.id, this._tenantId, offset, length, options?.signal)
    validateStoredEvents(this.header, events)
    return { eventState: 'detached', events }
  }

  async append(events, options) {
    this._assertOpen('append')
    const batch = materializeAppendBatch(events)
    return this._run('append', async () => {
      options?.signal?.throwIfAborted()
      await this._persistContiguous(batch)
    })
  }

  flush(options) {
    return this._run('flush', async () => {
      options?.signal?.throwIfAborted()
      if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'flush')
      if (!this._materialized) {
        await this.storage.materializeHeader({
          id: this.id,
          tenantId: this._tenantId,
          generation: this._generation,
        })
        this._materialized = true
      }
    })
  }

  close() {
    return (this._closing ??= (async () => {
      this._stopLeaseHeartbeat()
      let drainFailure
      for (;;) {
        try {
          await this.drainLive()
        } catch (err) {
          drainFailure = err
          break
        }
        await this._chain
        if (this._buffered.length === 0) break
      }
      await this._chain
      let releaseFailure
      if (this.access === 'write') {
        try {
          await this.storage.releaseLease(this.id, this._tenantId, this._generation)
        } catch (err) {
          releaseFailure = err
        }
      }
      this.storage.releaseHandle(this)
      if (drainFailure && releaseFailure) {
        throw new AggregateError([drainFailure, releaseFailure], `session "${this.id}": close failed`)
      }
      if (drainFailure) throw drainFailure
      if (releaseFailure) throw releaseFailure
    })())
  }

  [Symbol.asyncDispose]() {
    return this.close()
  }

  enqueueLive(event, onError) {
    this._buffered.push(structuredClone(event))
    if (this._batchTimer !== undefined || this._drainPaused) return
    this._batchTimer = setTimeout(() => {
      this._batchTimer = undefined
      this.drainLive().catch(onError)
    }, LIVE_WRITE_BATCH_DELAY_MS)
    this._batchTimer.unref?.()
  }

  drainLive() {
    return (this._draining ??= this._drainBuffered().finally(() => {
      this._draining = undefined
    }))
  }

  async _drainBuffered() {
    if (this._batchTimer !== undefined) {
      clearTimeout(this._batchTimer)
      this._batchTimer = undefined
    }
    this._drainPaused = false
    while (this._buffered.length > 0) {
      await this._enqueueChain(async () => {
        const batch = this._buffered.splice(0)
        try {
          await this._persistContiguous(materializeAppendBatch(batch))
        } catch (err) {
          this._buffered = batch.concat(this._buffered)
          this._drainPaused = true
          throw err
        }
      })
    }
  }

  async _persistContiguous(batch) {
    if (this.access !== 'write') throw new SessionReadOnlyError(this.id, 'append')
    if (batch.length === 0) return
    assertContiguous(this.id, batch, this._cursor)
    await this.storage.appendEvents({
      id: this.id,
      tenantId: this._tenantId,
      generation: this._generation,
      events: batch,
    })
    this._materialized = true
    this._cursor += batch.length
  }

  _enqueueChain(op) {
    const next = this._chain.then(op)
    this._chain = next.catch(() => {})
    return next
  }

  _run(operation, op) {
    this._assertOpen(operation)
    return this._enqueueChain(async () => {
      this._assertOpen(operation)
      return op()
    })
  }

  _assertOpen(operation) {
    if (this._closing !== undefined) throw new SessionHandleClosedError(this.id, operation)
  }
}

class EphemeralMemorySessionHandle {
  _closed = false
  _events = []
  _cursor = 0

  constructor(storage, id, header, inheritedEventCount = 0) {
    this.storage = storage
    this.id = id
    this.header = header
    this.access = 'write'
    this.inheritedEventCount = SessionLogOffset(inheritedEventCount)
    this.generation = 1
  }

  async read(offset = 0, length = Number.MAX_SAFE_INTEGER, options) {
    if (this._closed) throw new SessionHandleClosedError(this.id, 'read')
    options?.signal?.throwIfAborted()
    const start = Math.max(0, offset)
    const end = Math.min(this._events.length, start + Math.max(0, length))
    return { eventState: 'detached', events: this._events.slice(start, end) }
  }

  async append(events, options) {
    if (this._closed) throw new SessionHandleClosedError(this.id, 'append')
    options?.signal?.throwIfAborted()
    const batch = materializeAppendBatch(events)
    if (batch.length === 0) return
    assertContiguous(this.id, batch, this._cursor)
    this._events.push(...batch)
    this._cursor += batch.length
  }

  async flush(options) {
    if (this._closed) throw new SessionHandleClosedError(this.id, 'flush')
    options?.signal?.throwIfAborted()
  }

  enqueueLive(event) {
    if (this._closed) return
    this._events.push(structuredClone(event))
    this._cursor = Math.max(this._cursor, this._events.length)
  }

  async drainLive() {
    // Ephemeral in-memory sessions require no remote flush.
  }

  async close() {
    if (this._closed) return
    this._closed = true
    this._events.length = 0
    this.storage.releaseHandle(this)
  }

  [Symbol.asyncDispose]() {
    return this.close()
  }
}

export class HttpSessionPersistence extends SessionPersistence {
  _writers = new Map()
  _openHandles = new Set()
  _sessionScopes = new Map()
  _onOwnershipAbort

  constructor(ctx, config) {
    super(ctx)
    this.baseUrl = config.baseUrl.replace(/\/+$/, '')
    this.workerAuthKey = config.internalSecret
    this.workerId = config.workerId
    this.leaseRenewIntervalMs = config.leaseRenewIntervalMs ?? DEFAULT_LEASE_RENEW_INTERVAL_MS
    this.fetchImpl = config.fetchImpl ?? globalThis.fetch
  }

  setOwnershipAbortHandler(handler) {
    this._onOwnershipAbort = handler
  }

  notifyOwnershipAbort(sessionId, reason) {
    try {
      this._onOwnershipAbort?.(sessionId, reason)
    } catch (err) {
      this.ctx.logger?.warn(`session-http: ownership abort handler error for ${sessionId}: ${String(err)}`)
    }
  }

  bindTurnScope(sessionId, scope) {
    if (!scope || typeof scope.tenantId !== 'string' || scope.tenantId.trim().length === 0) {
      throw new Error(`session-http: tenantId is required when binding scope for session "${sessionId}" (fail-closed)`)
    }
    this._sessionScopes.set(sessionId, scope)
  }

  clearTurnScope(sessionId) {
    this._sessionScopes.delete(sessionId)
  }

  _requireScope(sessionId) {
    const scope = this._sessionScopes.get(sessionId)
    if (!scope || typeof scope.tenantId !== 'string' || scope.tenantId.trim().length === 0) {
      throw new Error(`session-http: missing bound tenant scope for session "${sessionId}" (fail-closed)`)
    }
    return scope
  }

  async create(header, options) {
    options?.signal?.throwIfAborted()
    const snapshot = materializeCreateHeader(header)
    if (this._writers.has(snapshot.id)) {
      throw new SessionAlreadyExistsError(snapshot.id)
    }
    const scope = this._requireScope(snapshot.id)
    if (scope.ephemeral === true) {
      const handle = new EphemeralMemorySessionHandle(
        this,
        snapshot.id,
        snapshot,
        options?.inheritedEventCount ?? 0,
      )
      this._adopt(handle)
      return handle
    }
    const res = await this._request('POST', '/sessions', scope.tenantId, {
      sessionId: snapshot.id,
      projectId: scope.projectId,
      ownerUserId: scope.ownerUserId,
      preset: scope.preset,
      header: snapshot,
      inheritedEventCount: options?.inheritedEventCount ?? 0,
      workerId: this.workerId,
      expectedGeneration: scope.ownerGeneration,
    }, options?.signal, scope.requestId)

    if (res.status === 409) throw new SessionAlreadyExistsError(snapshot.id)
    if (!res.ok) throw new Error(`persistence create failed (${res.status}): ${await res.text()}`)
    const data = await res.json()

    const handle = new HttpSessionHandle(this, snapshot.id, snapshot, 'write', {
      cursor: 0,
      materialized: true,
      inheritedEventCount: options?.inheritedEventCount ?? 0,
      generation: data.generation,
      tenantId: scope.tenantId,
      leaseRenewIntervalMs: this.leaseRenewIntervalMs,
    })
    this._adopt(handle)
    return handle
  }

  async open(id, access, options) {
    options?.signal?.throwIfAborted()
    if (access === 'write' && this._writers.has(id)) {
      throw new SessionAlreadyOwnedError(id)
    }
    const scope = this._requireScope(id)
    if (scope.ephemeral === true) {
      throw new SessionPersistenceNotFoundError(id)
    }
    const res = await this._request('POST', `/sessions/${encodeURIComponent(id)}/open`, scope.tenantId, {
      access,
      workerId: this.workerId,
      expectedGeneration: scope.ownerGeneration,
    }, options?.signal, scope.requestId)

    if (res.status === 404) throw new SessionPersistenceNotFoundError(id)
    if (res.status === 409) throw new SessionAlreadyOwnedError(id)
    if (!res.ok) throw new Error(`persistence open failed (${res.status}): ${await res.text()}`)
    const data = await res.json()

    const handle = new HttpSessionHandle(this, id, data.header, access, {
      cursor: (data.lastSeq ?? -1) + 1,
      materialized: true,
      inheritedEventCount: data.inheritedEventCount ?? 0,
      generation: data.generation,
      tenantId: scope.tenantId,
      leaseRenewIntervalMs: this.leaseRenewIntervalMs,
    })
    this._adopt(handle)
    return handle
  }

  async flush() {
    const errors = []
    for (const writer of [...this._writers.values()]) {
      try {
        await writer.drainLive()
        await writer.flush()
      } catch (err) {
        if (err instanceof SessionHandleClosedError) continue
        errors.push(err)
      }
    }
    if (errors.length > 0) throw new AggregateError(errors, 'session-persistence-http flush failed')
  }

  async stat(id, options) {
    options?.signal?.throwIfAborted()
    const scope = this._requireScope(id)
    if (scope.ephemeral === true) return undefined
    const res = await this._request('GET', `/sessions/${encodeURIComponent(id)}`, scope.tenantId, undefined, options?.signal, scope.requestId)
    if (res.status === 404) return undefined
    if (!res.ok) throw new Error(`persistence stat failed (${res.status}): ${await res.text()}`)
    const data = await res.json()
    return {
      header: data.header,
      formatStatus: 'current',
      revision: SessionPersistenceRevision(String(data.revision ?? 0)),
      eventCount: (data.lastSeq ?? -1) + 1,
    }
  }

  async list() {
    throw new Error('session-http: unscoped cross-tenant list() is forbidden (fail-closed)')
  }

  async fetchEvents(id, tenantId, offset, length, signal) {
    const scope = this._sessionScopes.get(id)
    const qs = `?offset=${encodeURIComponent(offset)}&limit=${encodeURIComponent(Math.min(length, 10000))}`
    const res = await this._request('GET', `/sessions/${encodeURIComponent(id)}/events${qs}`, tenantId, undefined, signal, scope?.requestId)
    if (res.status === 404) throw new SessionPersistenceNotFoundError(id)
    if (!res.ok) throw new Error(`persistence read failed (${res.status}): ${await res.text()}`)
    const data = await res.json()
    return data.events ?? []
  }

  async materializeHeader(payload) {
    const scope = this._sessionScopes.get(payload.id)
    const res = await this._request('POST', `/sessions/${encodeURIComponent(payload.id)}/flush`, payload.tenantId, {
      workerId: this.workerId,
      generation: payload.generation,
    }, undefined, scope?.requestId)
    if (res.status === 409 || res.status === 412) {
      throw new SessionOwnershipLostError(payload.id, `fencing rejected at generation ${payload.generation}`)
    }
    if (!res.ok) throw new Error(`persistence flush failed (${res.status}): ${await res.text()}`)
  }

  async renewLease(id, tenantId, generation) {
    const scope = this._sessionScopes.get(id)
    const res = await this._request('POST', `/sessions/${encodeURIComponent(id)}/renew`, tenantId, {
      workerId: this.workerId,
      generation,
    }, undefined, scope?.requestId)
    if (res.status === 409 || res.status === 412) {
      throw new SessionOwnershipLostError(id, `lease renew rejected at stale generation ${generation}`)
    }
    if (!res.ok) throw new Error(`persistence renew failed (${res.status}): ${await res.text()}`)
    try {
      const data = await res.json()
      return { cancelRequested: Boolean(data?.cancelRequested) }
    } catch {
      return { cancelRequested: false }
    }
  }

  async appendEvents(payload) {
    const scope = this._sessionScopes.get(payload.id)
    const res = await this._request('POST', `/sessions/${encodeURIComponent(payload.id)}/events`, payload.tenantId, {
      workerId: this.workerId,
      generation: payload.generation,
      events: payload.events,
    }, undefined, scope?.requestId)
    if (res.status === 409 || res.status === 412) {
      throw new SessionOwnershipLostError(payload.id, `fencing rejected at generation ${payload.generation}`)
    }
    if (!res.ok) throw new Error(`persistence append failed (${res.status}): ${await res.text()}`)
  }

  async releaseLease(id, tenantId, generation) {
    const scope = this._sessionScopes.get(id)
    const res = await this._request('POST', `/sessions/${encodeURIComponent(id)}/release`, tenantId, {
      workerId: this.workerId,
      generation,
    }, undefined, scope?.requestId)
    if (!res.ok && res.status !== 404 && res.status !== 409) {
      throw new Error(`persistence release failed (${res.status}): ${await res.text()}`)
    }
  }

  _adopt(handle) {
    this._openHandles.add(handle)
    if (handle.access === 'write') this._writers.set(handle.id, handle)
  }

  releaseHandle(handle) {
    this._openHandles.delete(handle)
    if (handle.access === 'write' && this._writers.get(handle.id) === handle) {
      this._writers.delete(handle.id)
    }
  }

  installLiveRouting(ctx) {
    return ctx.effect(() => {
      const offEvent = ctx.on('session/event', (session, event) => {
        this._writers.get(session.id)?.enqueueLive(event, (err) => {
          ctx.logger.warn(`session-http: background write failed for ${session.id}: ${String(err)}`)
        })
      })
      const offFlush = ctx.on('session/flush', (session) => {
        const writer = this._writers.get(session.id)
        if (!writer) return undefined
        return (async () => {
          await writer.drainLive()
          await writer.flush()
        })()
      })
      const offDisposed = ctx.on('session/disposed', (session) => {
        const writer = this._writers.get(session.id)
        if (!writer) return
        writer.close().catch((err) => {
          ctx.logger.warn(`session-http: close drain failed for ${session.id}: ${String(err)}`)
        })
      })
      return async () => {
        offEvent()
        offFlush()
        offDisposed()
        for (const handle of [...this._openHandles]) {
          await handle.close().catch(() => {})
        }
      }
    }, 'dsh-cloud-session-http live routing')
  }

  async _request(method, path, tenantId, body, signal, requestId) {
    const headers = {
      'Content-Type': 'application/json',
      'X-Internal-Worker-Secret': this.workerAuthKey,
      'X-Tenant-Id': tenantId,
      'X-Worker-Id': this.workerId,
    }
    if (requestId) {
      headers['X-Request-Id'] = requestId
    }
    return this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  }
}

export const name = 'dsh-cloud-session-http'

export function apply(ctx, config = {}) {
  const service = new HttpSessionPersistence(ctx, {
    baseUrl: config.baseUrl || process.env.PERSISTENCE_BASE_URL || 'http://localhost:18080/internal/v1/persistence',
    internalSecret: config.internalSecret || process.env.WORKER_INTERNAL_SECRET || '',
    workerId: config.workerId || process.env.WORKER_ID || 'dsh-cloud-worker-1',
    leaseRenewIntervalMs: config.leaseRenewIntervalMs ?? Number(process.env.LEASE_RENEW_INTERVAL_MS ?? DEFAULT_LEASE_RENEW_INTERVAL_MS),
    fetchImpl: config.fetchImpl,
  })
  service.installLiveRouting(ctx)
  return service
}
