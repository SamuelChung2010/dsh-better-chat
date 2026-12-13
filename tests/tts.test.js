import test from 'node:test'
import assert from 'node:assert/strict'
import { authorizeSpeech, pcmToWav, splitSpeechText, synthesizeSpeech, TTS_CHUNK_CHARS } from '../lib/tts.js'

function contextWith({ authorization, chatKey } = {}) {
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
      return undefined
    },
  }
}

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
    headers: { authorization: 'Bearer sk' },
  }
  const auth = await authorizeSpeech(contextWith({ authorization }))
  assert.equal(auth.url, 'https://api.deepseek.com/v1/tools/tts')
  assert.deepEqual(auth.headers, { authorization: 'Bearer sk' })
})

test('falls back to the Chat key when no auth service is mounted', async () => {
  const auth = await authorizeSpeech(contextWith({ chatKey: 'sk-chat' }))
  assert.equal(auth.url, 'https://api.deepseek.com/v1/tools/tts')
  assert.deepEqual(auth.headers, { authorization: 'Bearer sk-chat' })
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
