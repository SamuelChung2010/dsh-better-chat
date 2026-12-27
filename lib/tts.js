/**
 * DeepSeek speech synthesis for Chat replies.
 *
 * The Host owns the API call: the browser sends the reply text and receives one
 * WAV file, so the credential never reaches the page. DeepSeek's `/v1/tools/tts`
 * endpoint returns raw 24 kHz 16-bit mono PCM, which this module wraps into a
 * WAV container the browser can play without a decoder.
 */

import { ApiError, accountRequestAuth } from './api.js'

/** DeepSeek speech synthesis endpoint path under the credential's deployment. */
export const TTS_PATH = '/v1/tools/tts'
/** The request is billed by characters, so one batch stays well under the limit. */
export const TTS_CHUNK_CHARS = 1500
/** Longest reply read aloud in one request; the rest is dropped with a header. */
export const TTS_MAX_CHARS = 6000
export const TTS_SAMPLE_RATE = 24000

function envValue(name) {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

async function readCredential(ctx, ref) {
  const credentials = ctx.get?.('credentials') ?? ctx.credentials
  if (credentials !== undefined && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(ref)
      const value = hit?.value
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    } catch {
      // Fall through to the launch environment.
    }
  }
  return envValue(ref)
}

/**
 * Resolve the endpoint and headers for one synthesis request.
 *
 * `ctx.deepseekAuth` owns the choice when this Host mounts it: it picks the
 * account sign-in or the API key, binds the credential to its deployment, and
 * answers the absolute endpoint. Older Hosts fall back to the same credential
 * order Chat uses for model requests.
 */
export async function authorizeSpeech(ctx, signal) {
  const service = ctx.get?.('deepseekAuth') ?? ctx.deepseekAuth
  if (service !== undefined && typeof service.authorize === 'function') {
    try {
      const authorization = await service.authorize({
        consumer: 'dsh-better-chat',
        accepts: ['account', 'api-key'],
        billing: 'auto',
        destination: { path: TTS_PATH },
        apiKeyHeaders: ['authorization'],
      }, signal)
      if (authorization !== undefined) {
        const auth = { url: authorization.endpoint, headers: { ...(authorization.headers ?? {}) } }
        if (typeof authorization.reject === 'function') auth.reject = () => authorization.reject()
        if (authorization.revoked !== undefined && authorization.revoked !== null) {
          auth.revoked = authorization.revoked
        }
        return auth
      }
    } catch {
      // A missing service or credential falls through to the local order.
    }
  }
  const url = `https://api.deepseek.com${TTS_PATH}`
  const chatKey = await readCredential(ctx, 'DEEPSEEK_CHAT_API_KEY')
  if (chatKey !== undefined) return { url, headers: { authorization: `Bearer ${chatKey}` } }
  const dshKey = await readCredential(ctx, 'DEEPSEEK_API_KEY')
  if (dshKey !== undefined) return { url, headers: { authorization: `Bearer ${dshKey}` } }
  const account = await accountRequestAuth(ctx, url)
  if (account !== undefined) return account
  throw new ApiError(
    '朗读需要 DeepSeek 账号登录或 API Key。请在 DSH 设置中登录账号，或在 Chat 设置中填写 API Key。',
    { code: 'TTS_AUTH_REQUIRED', status: 401 },
  )
}

/**
 * Split one reply into synthesis-sized chunks on sentence boundaries.
 * @param text - plain text of the reply.
 * @param max - longest chunk in characters.
 * @returns the chunks in reading order.
 */
export function splitSpeechText(text, max = TTS_CHUNK_CHARS) {
  const source = typeof text === 'string' ? text.trim() : ''
  if (source === '') return []
  const chunks = []
  let rest = source
  while (rest.length > max) {
    let cut = -1
    for (let index = max; index > Math.floor(max / 2); index -= 1) {
      if (/[。！？!?；;\n]/.test(rest[index - 1])) {
        cut = index
        break
      }
    }
    if (cut < 0) cut = max
    chunks.push(rest.slice(0, cut))
    rest = rest.slice(cut).trimStart()
  }
  if (rest !== '') chunks.push(rest)
  return chunks
}

/**
 * Wrap little-endian 16-bit mono PCM in a WAV container.
 * @param pcm - raw PCM bytes.
 * @param sampleRate - samples per second.
 * @returns WAV bytes.
 */
export function pcmToWav(pcm, sampleRate = TTS_SAMPLE_RATE) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm)
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

const FAILURE_CODES = new Map([
  [400, ['TTS_TEXT_REJECTED', '这段内容无法朗读，已跳过。']],
  [413, ['TTS_TEXT_REJECTED', '这段内容太长，无法朗读。']],
  [401, ['TTS_AUTH_REQUIRED', '朗读需要 DeepSeek 账号登录或 API Key。']],
  [402, ['TTS_QUOTA', 'DeepSeek 账户余额不足，无法朗读。']],
  [404, ['TTS_UNAVAILABLE', '当前 DeepSeek 服务未提供语音合成。']],
  [408, ['TTS_TIMEOUT', '语音合成超时，请稍后重试。']],
  [429, ['TTS_BUSY', '语音合成服务繁忙，请稍后重试。']],
  [503, ['TTS_BUSY', '语音合成服务繁忙，请稍后重试。']],
  [504, ['TTS_TIMEOUT', '语音合成超时，请稍后重试。']],
])

function failureFor(status, detail) {
  const [code, message] = FAILURE_CODES.get(status) ?? ['TTS_ERROR', 'DeepSeek 未能合成语音。']
  return new ApiError(detail === '' ? message : `${message}（${detail}）`, { code, status: status === 200 ? 502 : status })
}

function detailOf(value) {
  const message = value?.error?.message
  return typeof message === 'string' ? message.slice(0, 200) : ''
}

/**
 * Synthesize one reply and return playable WAV bytes.
 *
 * Each chunk is billed, so nothing is retried; an empty or fractional reply is
 * rejected before any request is sent. Text beyond `TTS_MAX_CHARS` is dropped
 * and reported through `truncated`.
 *
 * @param options - Host context, reply text, voice and fetch/timeout hooks.
 * @returns WAV bytes and whether the text was truncated.
 */
export async function synthesizeSpeech({
  ctx, text, voice = 'stella', signal, timeoutMs = 60_000, fetchImpl = fetch, maxChars = TTS_MAX_CHARS,
}) {
  const source = typeof text === 'string' ? text : ''
  if (source.trim() === '') throw new ApiError('没有可朗读的文本。', { code: 'TTS_EMPTY', status: 400 })
  const truncated = source.length > maxChars
  const chunks = splitSpeechText(truncated ? source.slice(0, maxChars) : source)
  if (chunks.length === 0) throw new ApiError('没有可朗读的文本。', { code: 'TTS_EMPTY', status: 400 })
  const authorization = await authorizeSpeech(ctx, signal)
  const timeout = AbortSignal.timeout(timeoutMs)
  const signals = [timeout]
  if (signal !== undefined) signals.push(signal)
  if (authorization.revoked !== undefined && authorization.revoked !== null) signals.push(authorization.revoked)
  const requestSignal = AbortSignal.any(signals)
  const parts = []
  for (const chunk of chunks) {
    let response
    try {
      response = await fetchImpl(authorization.url, {
        method: 'POST',
        headers: {
          ...authorization.headers,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ text: chunk, voice_id: voice, format: 'pcm', filter_markdown: true }),
        redirect: 'error',
        signal: requestSignal,
      })
    } catch (error) {
      if (requestSignal.aborted) {
        throw new ApiError('朗读已停止。', { code: 'ABORTED', status: 499, cause: error })
      }
      throw new ApiError('无法连接 DeepSeek 语音合成服务。', { code: 'TTS_NETWORK', status: 502, cause: error })
    }
    const contentType = response.headers.get('content-type') ?? ''
    if (!response.ok || contentType.includes('application/json')) {
      if (response.status === 401 && typeof authorization.reject === 'function') {
        try {
          await authorization.reject()
        } catch {
          // The destination's rejection is the error to report.
        }
      }
      let detail = ''
      try {
        const body = await response.text()
        detail = detailOf(JSON.parse(body))
      } catch {
        detail = ''
      }
      throw failureFor(response.status, detail)
    }
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length === 0) throw new ApiError('语音合成没有返回音频。', { code: 'TTS_EMPTY_AUDIO', status: 502 })
    parts.push(bytes)
  }
  return { wav: pcmToWav(Buffer.concat(parts)), truncated }
}
