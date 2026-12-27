import test from 'node:test'
import assert from 'node:assert/strict'
import { ChatService } from '../lib/service.js'
import { authorizeSpeech, pcmToWav, splitSpeechText, synthesizeSpeech, TTS_CHUNK_CHARS } from '../lib/tts.js'

function contextWith({ authorization, chatKey, accountHeaders } = {}) {
  const values = { DEEPSEEK_CHAT_API_KEY: chatKey }
  return {
    get(name) {
      if (name === 'deepseekAuth') {
        return authorization === undefined
          ? undefined
          : { async authorize() { return authorization } }
      }
      if (name === 'credentials') {
        return {
          async resolve(ref) {
            const value = values[ref]
            return value ? { value } : undefined
          },
        }
      }
      if (name === 'deepseekAccount') {
        return {
          async resolveRequestCredential() {
            if (accountHeaders === undefined) return undefined
            return {
              headers: accountHeaders,
              revoked: new AbortController().signal,
              reject: async () => {},
            }
          },
        }
      }
      return undefined
    },
  }
}

test('registered TTS route takes JSON and returns WAV while ASR still validates audio', async t => {
  const routes = new Map()
  const endpoint = 'https://example.invalid/v1/tools/tts'
  const ctx = contextWith({ authorization: { endpoint, headers: {} } })
  ctx.logger = { warn() {} }
  ctx.connection = { fetch: { register(route) {
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } } }
  const service = new ChatService(ctx, {})
  t.mock.method(service, 'ready', async () => {}) // No persisted chat state needed.
  service.registerRoutes()
  t.after(() => service.dispose())
  const upstream = t.mock.method(globalThis, 'fetch', async () =>
    new Response(Buffer.from([3, 5]), { headers: { 'content-type': 'audio/pcm' } }))
  const post = (name, text) => {
    const path = '/api/deepseek-chat/' + name
    return routes.get(path).fetch(new Request('http://localhost' + path, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, voice: 'tide' }),
    }))
  }
  const response = await post('tts', 'Hello')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'audio/wav')
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), pcmToWav(Buffer.from([3, 5])))
  const [url, init] = upstream.mock.calls[0].arguments
  assert.equal(url, endpoint)
  assert.equal(JSON.parse(init.body).voice_id, 'tide')
  assert.equal(JSON.parse(init.body).text, 'Hello')
  assert.equal((await (await post('tts', '  ')).json()).error.code, 'TTS_EMPTY')
  assert.equal((await (await post('asr', 'Hello')).json()).error.code, 'ASR_INVALID_AUDIO')
  assert.equal(upstream.mock.callCount(), 1)
})

test('splits speech text on sentence boundaries', () => {
  const text = `${'甲'.repeat(8)}。${'乙'.repeat(8)}。${'丙'.repeat(8)}。`
  const chunks = splitSpeechText(text, 10)
  assert.deepEqual(chunks, [`${'甲'.repeat(8)}。`, `${'乙'.repeat(8)}。`, `${'丙'.repeat(8)}。`])
  assert.equal(splitSpeechText('', 10).length, 0)
  assert.equal(splitSpeechText('a'.repeat(TTS_CHUNK_CHARS + 10)).length, 2)
})

test('wraps PCM in a 24 kHz mono WAV container', () => {
  const wav = pcmToWav(Buffer.from([1, 2, 3, 4]))
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  assert.equal(wav.readUInt32LE(24), 24000)
  assert.equal(wav.readUInt16LE(22), 1)
  assert.equal(wav.readUInt16LE(34), 16)
  assert.equal(wav.readUInt32LE(40), 4)
  assert.deepEqual([...wav.subarray(44)], [1, 2, 3, 4])
})

test('authorizes through ctx.deepseekAuth', async () => {
  const authorization = {
    kind: 'api-key',
    endpoint: 'https://api.deepseek.com/v1/tools/tts',
    headers: { authorization: 'Bearer sk', 'x-client-platform': 'desktop' },
  }
  const auth = await authorizeSpeech(contextWith({ authorization }))
  assert.equal(auth.url, 'https://api.deepseek.com/v1/tools/tts')
  assert.deepEqual(auth.headers, { authorization: 'Bearer sk', 'x-client-platform': 'desktop' })
})

test('falls back to the Chat key when no auth service is mounted', async () => {
  const auth = await authorizeSpeech(contextWith({ chatKey: 'sk-chat' }))
  assert.equal(auth.url, 'https://api.deepseek.com/v1/tools/tts')
  assert.deepEqual(auth.headers, { authorization: 'Bearer sk-chat' })
})

test('TTS uses Host-built account request headers verbatim when no key or auth service exists', async () => {
  const headers = {
    'x-dsh-auth-token': 'account-token',
    'x-client-identity': 'desktop',
    'x-client-version': '0.4.0-rc.1',
  }
  const ctx = contextWith({ accountHeaders: headers, authorization: undefined })
  const auth = await authorizeSpeech(ctx)
  assert.equal(auth.source, 'account')
  assert.equal(auth.url, 'https://api.deepseek.com/v1/tools/tts')
  assert.deepEqual(auth.headers, headers)

  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return new Response(Buffer.from([1, 2]), { status: 200, headers: { 'content-type': 'audio/pcm' } })
  }
  await synthesizeSpeech({ ctx, text: '你好。', fetchImpl })
  assert.equal(calls.length, 1)
  assert.deepEqual(
    { ...calls[0].init.headers },
    { ...headers, 'content-type': 'application/json' },
  )
})

test('TTS keeps every Host header and reports a rejected account credential', async () => {
  let rejected = 0
  const authorization = {
    kind: 'account',
    endpoint: 'https://api.deepseek.com/v1/tools/tts',
    headers: {
      'x-dsh-auth-token': 'account-token',
      'x-client-identity': 'desktop',
    },
    revoked: new AbortController().signal,
    reject: async () => { rejected += 1 },
  }
  let captured
  const fetchImpl = async (url, init) => {
    captured = { url, init }
    return new Response(JSON.stringify({ error: { message: 'expired' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })
  }
  await assert.rejects(
    synthesizeSpeech({
      ctx: contextWith({ authorization }),
      text: '你好。',
      fetchImpl,
    }),
    error => error.code === 'TTS_AUTH_REQUIRED' && error.status === 401,
  )
  assert.equal(captured.init.headers['x-dsh-auth-token'], 'account-token')
  assert.equal(captured.init.headers['x-client-identity'], 'desktop')
  assert.equal(rejected, 1)
})

test('rejects an empty reply before contacting the service', async () => {
  let called = false
  await assert.rejects(
    synthesizeSpeech({
      ctx: contextWith({ chatKey: 'sk' }),
      text: '   ',
      fetchImpl: async () => { called = true },
    }),
    error => error.code === 'TTS_EMPTY',
  )
  assert.equal(called, false)
})

test('streams chunks and returns one WAV', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return new Response(Buffer.from([9, 9]), { status: 200, headers: { 'content-type': 'audio/pcm' } })
  }
  const result = await synthesizeSpeech({
    ctx: contextWith({
      authorization: {
        kind: 'api-key',
        endpoint: 'https://api.deepseek.com/v1/tools/tts',
        headers: { authorization: 'Bearer sk' },
      },
    }),
    text: '一。二。',
    fetchImpl,
  })
  assert.equal(result.truncated, false)
  assert.equal(result.wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.deepseek.com/v1/tools/tts')
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk')
  assert.equal(calls[0].init.headers['content-type'], 'application/json')
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.format, 'pcm')
  assert.equal(body.voice_id, 'stella')
  assert.equal(body.filter_markdown, true)
})

test('maps an unavailable endpoint to a readable error', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: 'no tts' } }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  })
  await assert.rejects(
    synthesizeSpeech({ ctx: contextWith({ chatKey: 'sk' }), text: '你好。', fetchImpl }),
    error => error.code === 'TTS_UNAVAILABLE' && error.status === 404,
  )
})
