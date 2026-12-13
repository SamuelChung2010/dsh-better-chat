/**
 * The optional official Host speech service (DSH 0.3.0 `ctx.speechToText`).
 *
 * The direct DeepSeek transport stays first whenever a Chat API key exists, so
 * these tests pin the extra path: no key plus a ready official service, and
 * the fallbacks that keep older Hosts working.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatService } from '../lib/service.js'
import {
  officialSpeechReady, transcribeWithOfficialSpeech,
} from '../lib/asr.js'

function wav(seconds = 1) {
  const samples = Math.round(16000 * seconds) * 2
  const bytes = Buffer.alloc(44 + samples)
  bytes.write('RIFF', 0, 'ascii')
  bytes.writeUInt32LE(36 + samples, 4)
  bytes.write('WAVE', 8, 'ascii')
  bytes.write('fmt ', 12, 'ascii')
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(1, 22)
  bytes.writeUInt32LE(16000, 24)
  bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36, 'ascii')
  bytes.writeUInt32LE(samples, 40)
  return new Uint8Array(bytes)
}

/** One `SpeechTranscriptionError` stand-in: the class identity lives in the Host service. */
function speechFailure(code, message = 'host diagnostic') {
  return Object.assign(new Error(message), { name: 'SpeechTranscriptionError', code })
}

/**
 * A double of `ctx.speechToText` shaped like 0.3.0: one provider view, a
 * resolved selection, `resolve()` pinning it, and `transcribe()`.
 */
function officialService({
  phase = 'ready', providerId = 'deepseek-asr', text = '通过官方服务识别', fail = null, providers,
} = {}) {
  const calls = { resolve: [], transcribe: [] }
  const view = {
    id: providerId,
    name: 'DeepSeek',
    location: 'cloud',
    languages: ['auto'],
    preparation: { phase },
  }
  const service = {
    calls,
    snapshot() {
      return { providers: providers ?? [view], selection: { mode: 'auto', providerId, language: 'auto' } }
    },
    resolve(request) {
      calls.resolve.push(request)
      return { provider: { info: view }, audio: request.audio, language: 'auto' }
    },
    async transcribe(spec, signal) {
      if (signal?.aborted === true) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
      calls.transcribe.push(spec)
      if (fail !== null) throw fail
      return { text, audioSeconds: 0.5, inferenceSeconds: 0.1 }
    },
  }
  return service
}

function credentialContext({ key, service } = {}) {
  return {
    logger: { warn() {}, info() {} },
    get(name) {
      if (name === 'credentials') {
        return {
          async resolve(ref) {
            if (key === undefined) return undefined
            return ref === 'DEEPSEEK_CHAT_API_KEY' ? { value: key } : undefined
          },
          async describe() { return { configured: key !== undefined } },
        }
      }
      if (name === 'speechToText') return service
      return undefined
    },
  }
}

/**
 * Run without the key environment variables, so "no Chat key" really means no
 * credential at all and the official service is the only possible source.
 */
async function withoutKeyEnvironment(run) {
  const saved = {
    chat: process.env.DEEPSEEK_CHAT_API_KEY,
    dsh: process.env.DEEPSEEK_API_KEY,
  }
  delete process.env.DEEPSEEK_CHAT_API_KEY
  delete process.env.DEEPSEEK_API_KEY
  try {
    return await run()
  } finally {
    if (saved.chat === undefined) delete process.env.DEEPSEEK_CHAT_API_KEY
    else process.env.DEEPSEEK_CHAT_API_KEY = saved.chat
    if (saved.dsh === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = saved.dsh
  }
}

async function routeService(ctx) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chat-asr-official-'))
  process.env.DSH_HOME = dir
  const routes = new Map()
  ctx.connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }
  const service = new ChatService(ctx, {})
  service.registerRoutes()
  await service.ready()
  return {
    service,
    post: audio => routes.get('/api/deepseek-chat/asr').fetch(new Request('http://127.0.0.1/api/deepseek-chat/asr', {
      method: 'POST',
      headers: { 'content-type': 'audio/wav' },
      body: audio,
    })),
    async done() {
      await service.dispose()
      delete process.env.DSH_HOME
      await fs.rm(dir, { recursive: true, force: true })
    },
  }
}

test('an absent or unprepared official service is not ready', () => {
  assert.equal(officialSpeechReady(undefined), false)
  assert.equal(officialSpeechReady(null), false)
  assert.equal(officialSpeechReady({}), false)
  assert.equal(officialSpeechReady(officialService({ phase: 'unprepared' })), false)
  assert.equal(officialSpeechReady(officialService({ phase: 'unavailable' })), false)
  assert.equal(officialSpeechReady(officialService({ phase: 'failed' })), false)
  assert.equal(officialSpeechReady(officialService({ phase: 'downloading' })), false)
  assert.equal(officialSpeechReady(officialService({ phase: 'ready' })), true)
  assert.equal(officialSpeechReady(officialService({ phase: 'standby' })), true)
  // A selection naming a provider that is not registered is not ready either.
  assert.equal(officialSpeechReady(officialService({ providerId: 'removed', providers: [] })), false)
})

test('the official service receives the selected provider and the canonical recording', async () => {
  const service = officialService({ text: ' 你好，世界 ' })
  const result = await transcribeWithOfficialSpeech({ service, audio: wav(1) })
  assert.equal(service.calls.resolve.length, 1)
  assert.equal(service.calls.resolve[0].providerId, 'deepseek-asr')
  assert.equal(service.calls.transcribe.length, 1)
  assert.equal(result.text, '你好，世界')
  assert.equal(result.audioSeconds, 1)
  assert.equal(result.durationMs, 500)
})

test('official failures keep this plugin\'s localized codes and never retry', async () => {
  const cases = [
    ['sign-in-required', 'ASR_NOT_CONFIGURED'],
    ['api-key-invalid', 'ASR_AUTH'],
    ['quota-exceeded', 'ASR_BALANCE'],
    ['rate-limited', 'ASR_BUSY'],
    ['timeout', 'ASR_TIMEOUT'],
    ['service-unavailable', 'ASR_UNAVAILABLE'],
    ['invalid-audio', 'ASR_INVALID_AUDIO'],
    ['service-error', 'ASR_FAILED'],
  ]
  for (const [failure, code] of cases) {
    const service = officialService({ fail: speechFailure(failure) })
    await assert.rejects(
      transcribeWithOfficialSpeech({ service, audio: wav(1) }),
      error => error.code === code,
      failure,
    )
    assert.equal(service.calls.transcribe.length, 1, `${failure} is not retried`)
  }
})

test('an empty official transcript is the same friendly failure as the direct path', async () => {
  const service = officialService({ text: '   ' })
  await assert.rejects(
    transcribeWithOfficialSpeech({ service, audio: wav(1) }),
    error => error.code === 'ASR_EMPTY',
  )
})

test('a Chat API key keeps the direct transport even when the official service is ready', async () => {
  const official = officialService()
  const previous = globalThis.fetch
  let seen
  globalThis.fetch = async (url) => {
    seen = url
    return new Response(JSON.stringify({ text: '直连', duration_ms: 500 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const ctx = credentialContext({ key: 'sk-chat', service: official })
  const harness = await routeService(ctx)
  try {
    const response = await harness.post(wav(0.5))
    assert.equal(response.status, 200)
    assert.equal((await response.json()).text, '直连')
    assert.equal(seen, 'https://api.deepseek.com/v1/tools/asr')
    assert.equal(official.calls.transcribe.length, 0)
  } finally {
    globalThis.fetch = previous
    await harness.done()
  }
})

test('without a Chat key the route recognizes through the official service', async () => {
  await withoutKeyEnvironment(async () => {
    const official = officialService({ text: '账号登录' })
    const previous = globalThis.fetch
    let fetched = false
    globalThis.fetch = async () => {
      fetched = true
      throw new Error('the direct endpoint must not be used')
    }
    const ctx = credentialContext({ service: official })
    const harness = await routeService(ctx)
    try {
      const response = await harness.post(wav(0.5))
      assert.equal(response.status, 200)
      assert.equal((await response.json()).text, '账号登录')
      assert.equal(fetched, false)
      assert.equal(official.calls.transcribe.length, 1)
      const capability = await harness.service.bootstrap()
      assert.equal(capability.asr.configured, true)
    } finally {
      globalThis.fetch = previous
      await harness.done()
    }
  })
})

test('no key and no ready official service still reports the API-key requirement', async () => {
  await withoutKeyEnvironment(async () => {
    const previous = globalThis.fetch
    let fetched = false
    globalThis.fetch = async () => {
      fetched = true
      throw new Error('no request may be sent without a credential')
    }
    const ctx = credentialContext({ service: officialService({ phase: 'unprepared' }) })
    const harness = await routeService(ctx)
    try {
      const response = await harness.post(wav(0.5))
      assert.equal(response.status, 401)
      assert.equal((await response.json()).error.code, 'ASR_NOT_CONFIGURED')
      assert.equal(fetched, false)
      const capability = await harness.service.bootstrap()
      assert.equal(capability.asr.configured, false)
    } finally {
      globalThis.fetch = previous
      await harness.done()
    }
  })
})
