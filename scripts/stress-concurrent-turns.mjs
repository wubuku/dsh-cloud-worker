#!/usr/bin/env node
/**
 * High-concurrency & slow-stream stress test harness for `dsh-cloud-worker`.
 *
 * Scenarios:
 *   L1: 9 concurrent turns x 5 waves (45 turns), multi-step VFS + streaming LLM
 *   L2: 18 concurrent turns x 5 waves (90 turns), ephemeral + strict_read_only + final convergence
 *   L3: 36 concurrent burst against MAX_CONCURRENT_TURNS=18 (overload 503 backpressure check)
 *   L4: 18 concurrent slow turns with 50% mid-flight cancel storm + drain/leak check
 *   SLOW: single slow-stream turn (default --slow-ms=3000; pass --slow-ms=310000 for >300s undici-bypass check)
 *
 * Usage:
 *   node scripts/stress-concurrent-turns.mjs
 *   node scripts/stress-concurrent-turns.mjs --slow-ms=310000 --waves=5
 */

import http from 'node:http'
import { performance } from 'node:perf_hooks'
import { ensureRuntimeLinks } from './link-runtime.mjs'
import { startCloudWorker } from '../src/index.mjs'

ensureRuntimeLinks()

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=')
    return [k, v ?? 'true']
  }),
)

const WAVES = Math.max(1, Number(args.waves ?? 5))
const SLOW_MS = Math.max(200, Number(args['slow-ms'] ?? 3_000))
const SECRET = args.secret ?? 'stress-internal-secret'
const TARGET_URL = args['target-url'] ? args['target-url'].replace(/\/+$/, '') : ''
const UPSTREAM_HOST = args['upstream-host'] ?? '127.0.0.1'
const UPSTREAM_BIND = TARGET_URL ? '0.0.0.0' : '127.0.0.1'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(1))
}

function parseMetric(text, name) {
  const m = text.match(new RegExp(`^${name}\\s+([0-9.eE+-]+)$`, 'm'))
  return m ? Number(m[1]) : NaN
}

async function readNdjson(res) {
  const text = await res.text()
  return text.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

/**
 * Embedded real-socket mock upstream server (LLM SSE proxy + VFS HTTP server)
 * so Node's real HTTP/TCP stack, nativeLongStreamFetch, and NDJSON streaming are exercised end-to-end.
 */
async function startMockUpstream() {
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}

    if (/\/vfs\/read$/.test(req.url || '')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        path: body.path,
        content: `Mock content for ${body.path}\n` + 'line '.repeat(60),
        startLine: 1,
        endLine: 2,
        totalLines: 2,
        truncated: false,
      }))
      return
    }

    if (req.url === '/llm/v1/chat/completions') {
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? ''
      const hasToolMsg = (body.messages ?? []).some((m) => m.role === 'tool')
      const slowMatch = lastUser.match(/\[slow:(\d+)\]/)
      const delayMs = slowMatch ? Number(slowMatch[1]) : 35

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })

      let aborted = false
      req.on('close', () => { aborted = true })

      await sleep(delayMs)
      if (aborted || res.writableEnded) return

      const send = (obj) => {
        if (!aborted && !res.writableEnded) {
          res.write(`data: ${JSON.stringify(obj)}\n\n`)
        }
      }

      if (!hasToolMsg && Array.isArray(body.tools) && body.tools.length > 0 && lastUser.includes('[use-vfs]')) {
        send({
          choices: [{
            delta: {
              tool_calls: [{
                index: 0,
                id: `call_${Math.random().toString(36).slice(2, 10)}`,
                type: 'function',
                function: { name: 'vfs_read', arguments: JSON.stringify({ path: '/fork/sample.md' }) },
              }],
            },
          }],
        })
        send({ choices: [], usage: { prompt_tokens: 90, completion_tokens: 18, total_tokens: 108 } })
      } else {
        for (const chunk of ['{"status":', '"ok",', '"mode":"batch"}']) {
          send({ choices: [{ delta: { content: chunk } }] })
          await sleep(10)
          if (aborted || res.writableEnded) return
        }
        send({ choices: [], usage: { prompt_tokens: 120, completion_tokens: 24, total_tokens: 144 } })
      }
      if (!aborted && !res.writableEnded) {
        res.write('data: [DONE]\n\n')
        res.end()
      }
      return
    }

    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'not found' }))
  })
  server.requestTimeout = 0
  await new Promise((resolve) => server.listen(0, UPSTREAM_BIND, resolve))
  const addr = server.address()
  return {
    baseUrl: `http://${UPSTREAM_HOST}:${addr.port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

async function fetchMetrics(workerBaseUrl) {
  const text = await (await fetch(`${workerBaseUrl}/internal/v1/metrics`)).text()
  return {
    activeTurns: parseMetric(text, 'dsh_cloud_worker_active_turns'),
    activeHandles: parseMetric(text, 'dsh_cloud_worker_active_handles'),
    rssBytes: parseMetric(text, 'dsh_cloud_worker_rss_bytes'),
    heapUsedBytes: parseMetric(text, 'dsh_cloud_worker_heap_used_bytes'),
    elLagP50Ms: parseMetric(text, 'dsh_cloud_worker_event_loop_lag_p50_ms'),
    elLagP99Ms: parseMetric(text, 'dsh_cloud_worker_event_loop_lag_p99_ms'),
    rejectedOverload: parseMetric(text, 'dsh_cloud_worker_rejected_overload_total'),
    ephemeralEvictions: parseMetric(text, 'dsh_cloud_worker_ephemeral_evictions_total'),
    llmInflight: parseMetric(text, 'dsh_cloud_worker_llm_proxy_inflight'),
    vfsCalls: parseMetric(text, 'dsh_cloud_worker_vfs_calls_total'),
  }
}

async function runWave({ workerBaseUrl, upstreamBaseUrl, concurrency, waveIdx, tag, promptText }) {
  const latencies = []
  let ok = 0
  let failed = 0
  let overloaded = 0

  await Promise.all(Array.from({ length: concurrency }, async (_, i) => {
    const sid = `stress_${tag}_w${waveIdx}_i${i}`
    const t0 = performance.now()
    const res = await fetch(`${workerBaseUrl}/internal/v1/turns`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Worker-Secret': SECRET,
      },
      body: JSON.stringify({
        tenantId: 'stress-tenant',
        userId: 'stress-user',
        sessionId: sid,
        turnId: `trn_${sid}`,
        provider: 'cloud-proxy',
        model: 'stress-model',
        ephemeral: true,
        disableMcp: true,
        disableSkills: true,
        permissionMode: 'strict_read_only',
        vfsConfig: {
          strictReadOnly: true,
          readableRoots: ['/workspace', '/fork'],
          reminderMode: 'readonly_reasoning',
        },
        llmOptions: {
          temperature: 0.1,
          responseFormat: { type: 'json_object' },
        },
        budget: {
          maxSteps: 2,
          maxToolResultChars: 200,
          finalConvergenceOnBudgetExhausted: true,
        },
        delegatedAuth: {
          llmProxyUrl: `${upstreamBaseUrl}/llm`,
          vfsBaseUrl: `${upstreamBaseUrl}/vfs`,
        },
        prompt: { text: promptText },
      }),
    })
    if (res.status === 503) {
      overloaded += 1
      await res.text()
      return
    }
    if (res.status !== 200) {
      failed += 1
      await res.text()
      return
    }
    const frames = await readNdjson(res)
    const elapsed = performance.now() - t0
    latencies.push(elapsed)
    if (frames.some((f) => f.type === 'turn_ended' && f.reason === 'completed')) {
      ok += 1
    } else {
      failed += 1
    }
  }))

  return { ok, failed, overloaded, latencies }
}

async function main() {
  const upstream = await startMockUpstream()
  let localWorker = null
  let workerBaseUrl = TARGET_URL
  if (!workerBaseUrl) {
    localWorker = await startCloudWorker({
      port: 0,
      host: '127.0.0.1',
      internalSecret: SECRET,
      maxConcurrentTurns: 18,
      maxActiveHandles: 36,
      llmProxyBaseUrl: `${upstream.baseUrl}/llm`,
      vfsBaseUrl: `${upstream.baseUrl}/vfs`,
    })
    workerBaseUrl = `http://127.0.0.1:${localWorker.address.port}`
  }
  const report = { startedAt: new Date().toISOString(), target: TARGET_URL || 'in-process', scenarios: {}, pass: true }

  try {
    const baseline = await fetchMetrics(workerBaseUrl)

    // L1: 9 concurrent x WAVES
    {
      const allLat = []
      let ok = 0; let failed = 0; let peakRss = 0
      for (let w = 0; w < WAVES; w += 1) {
        const r = await runWave({
          workerBaseUrl,
          upstreamBaseUrl: upstream.baseUrl,
          concurrency: 9,
          waveIdx: w,
          tag: 'L1',
          promptText: '[use-vfs] L1 concurrent batch step',
        })
        ok += r.ok; failed += r.failed; allLat.push(...r.latencies)
        const m = await fetchMetrics(workerBaseUrl)
        peakRss = Math.max(peakRss, m.rssBytes)
      }
      allLat.sort((a, b) => a - b)
      const after = await fetchMetrics(workerBaseUrl)
      const pass = failed === 0 && ok === 9 * WAVES && after.activeHandles === 0 && after.activeTurns === 0
      report.scenarios.L1_9xWaves = {
        waves: WAVES, ok, failed,
        p50Ms: percentile(allLat, 50), p95Ms: percentile(allLat, 95), p99Ms: percentile(allLat, 99),
        peakRssMb: Number((peakRss / 1048576).toFixed(1)),
        elLagP99Ms: after.elLagP99Ms,
        leakedHandles: after.activeHandles,
        pass,
      }
      if (!pass) report.pass = false
    }

    // L2: 18 concurrent x WAVES
    {
      const allLat = []
      let ok = 0; let failed = 0; let peakRss = 0
      let heapAfterFirstWaveGcMb = null
      for (let w = 0; w < WAVES; w += 1) {
        const r = await runWave({
          workerBaseUrl,
          upstreamBaseUrl: upstream.baseUrl,
          concurrency: 18,
          waveIdx: w,
          tag: 'L2',
          promptText: '[use-vfs] L2 high-concurrency batch step',
        })
        ok += r.ok; failed += r.failed; allLat.push(...r.latencies)
        if (w === 0 && typeof globalThis.gc === 'function') {
          globalThis.gc()
          heapAfterFirstWaveGcMb = Number((process.memoryUsage().heapUsed / 1048576).toFixed(1))
        }
        const m = await fetchMetrics(workerBaseUrl)
        peakRss = Math.max(peakRss, m.rssBytes)
      }
      let heapAfterFinalWaveGcMb = null
      let heapGrowthAfterGcMb = null
      if (typeof globalThis.gc === 'function') {
        globalThis.gc()
        heapAfterFinalWaveGcMb = Number((process.memoryUsage().heapUsed / 1048576).toFixed(1))
        if (heapAfterFirstWaveGcMb !== null) {
          heapGrowthAfterGcMb = Number((heapAfterFinalWaveGcMb - heapAfterFirstWaveGcMb).toFixed(1))
        }
      }
      allLat.sort((a, b) => a - b)
      const after = await fetchMetrics(workerBaseUrl)
      const pass = failed === 0 && ok === 18 * WAVES && after.activeHandles === 0 && after.activeTurns === 0
      report.scenarios.L2_18xWaves = {
        waves: WAVES, ok, failed,
        p50Ms: percentile(allLat, 50), p95Ms: percentile(allLat, 95), p99Ms: percentile(allLat, 99),
        peakRssMb: Number((peakRss / 1048576).toFixed(1)),
        ...(heapAfterFirstWaveGcMb !== null ? { heapAfterFirstWaveGcMb, heapAfterFinalWaveGcMb, heapGrowthAfterGcMb } : {}),
        elLagP99Ms: after.elLagP99Ms,
        leakedHandles: after.activeHandles,
        pass,
      }
      if (!pass) report.pass = false
    }

    // L3: 36 burst against MAX_CONCURRENT_TURNS=18 (backpressure)
    {
      const r = await runWave({
        workerBaseUrl,
        upstreamBaseUrl: upstream.baseUrl,
        concurrency: 36,
        waveIdx: 0,
        tag: 'L3',
        promptText: '[slow:250] L3 overload burst',
      })
      const after = await fetchMetrics(workerBaseUrl)
      const pass = r.failed === 0 && r.ok === 18 && r.overloaded === 18 && after.rejectedOverload >= 18 && after.activeHandles === 0
      report.scenarios.L3_36BurstBackpressure = {
        ok: r.ok, overloaded503: r.overloaded, failed: r.failed,
        rejectedOverloadCounter: after.rejectedOverload,
        leakedHandles: after.activeHandles,
        pass,
      }
      if (!pass) report.pass = false
    }

    // L4: 18 concurrent cancel storm (50% cancelled mid-flight)
    {
      const sids = Array.from({ length: 18 }, (_, i) => `stress_L4_i${i}`)
      const turnPromises = sids.map((sid) => fetch(`${workerBaseUrl}/internal/v1/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': SECRET },
        body: JSON.stringify({
          tenantId: 'stress-tenant',
          sessionId: sid,
          provider: 'cloud-proxy',
          model: 'stress-model',
          ephemeral: true,
          disableMcp: true,
          delegatedAuth: { llmProxyUrl: `${upstream.baseUrl}/llm` },
          prompt: { text: '[slow:1200] L4 cancel storm' },
        }),
      }))
      await sleep(120)
      const cancelResults = await Promise.all(sids.slice(0, 9).map((sid) => fetch(
        `${workerBaseUrl}/internal/v1/sessions/${encodeURIComponent(sid)}/cancel`,
        {
          method: 'POST',
          headers: { 'X-Internal-Worker-Secret': SECRET, 'X-Tenant-Id': 'stress-tenant' },
        },
      )))
      const cancelledOk = cancelResults.filter((r) => r.status === 200).length
      const turnResponses = await Promise.all(turnPromises)
      await Promise.all(turnResponses.map((r) => r.text()))
      const after = await fetchMetrics(workerBaseUrl)
      const pass = cancelledOk === 9 && after.activeTurns === 0 && after.activeHandles === 0 && after.llmInflight === 0
      report.scenarios.L4_18CancelStorm = {
        cancelledOk,
        activeTurnsAfter: after.activeTurns,
        activeHandlesAfter: after.activeHandles,
        llmInflightAfter: after.llmInflight,
        pass,
      }
      if (!pass) report.pass = false
    }

    // SLOW: slow-stream verification (>300s when --slow-ms=310000)
    {
      const t0 = performance.now()
      const res = await fetch(`${workerBaseUrl}/internal/v1/turns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Internal-Worker-Secret': SECRET },
        body: JSON.stringify({
          tenantId: 'stress-tenant',
          sessionId: 'stress_slow_stream',
          provider: 'cloud-proxy',
          model: 'stress-model',
          ephemeral: true,
          disableMcp: true,
          delegatedAuth: { llmProxyUrl: `${upstream.baseUrl}/llm` },
          prompt: { text: `[slow:${SLOW_MS}] slow stream check` },
        }),
      })
      const frames = await readNdjson(res)
      const elapsedMs = Number((performance.now() - t0).toFixed(1))
      const after = await fetchMetrics(workerBaseUrl)
      const pass = res.status === 200
        && frames.some((f) => f.type === 'turn_ended' && f.reason === 'completed')
        && after.activeHandles === 0
        && after.llmInflight === 0
      report.scenarios.SLOW_Stream = {
        configuredSlowMs: SLOW_MS,
        elapsedMs,
        rssDeltaMb: Number(((after.rssBytes - baseline.rssBytes) / 1048576).toFixed(1)),
        pass,
      }
      if (!pass) report.pass = false
    }
  } finally {
    if (localWorker) {
      await localWorker.worker.drainAndClose()
      await localWorker.ctx.fiber.dispose()
    }
    await upstream.close()
  }

  console.log(JSON.stringify(report, null, 2))
  if (!report.pass) {
    process.exitCode = 1
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
