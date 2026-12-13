/**
 * DeepSeek speech recognition transport for voice input.
 *
 * Audio is validated and forwarded by the Host only: the browser never sees
 * the API key, and a recording is never written to disk or logged.
 *
 * Two transports exist. The direct one below sends the recording to DeepSeek
 * with this plugin's own key. The second, appended at the end of this module,
 * hands the recording to the official Host speech service when DSH mounts it;
 * see {@link transcribeWithOfficialSpeech}.
 */

import { randomUUID } from 'node:crypto'
import { ApiError } from './api.js'

export const ASR_ENDPOINT = 'https://api.deepseek.com/v1/tools/asr'
export const ASR_MAX_SECONDS = 120
export const ASR_MAX_BYTES = 8 * 1024 * 1024
const ASR_RESPONSE_BYTES = 65_536

function envValue(name) {
  const value = process.env[name]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** Read one credential, falling back to its environment variable. */
async function readCredential(ctx, ref) {
  const credentials = ctx.get?.('credentials') ?? ctx.credentials
  if (credentials !== undefined && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve(ref)
      const value = hit?.value
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    } catch {
      // Fall through to the environment variable.
    }
  }
  return envValue(ref)
}

/**
 * The API key used for speech recognition.
 *
 * Speech recognition accepts only a Bearer API key. It deliberately does not
 * accept the DSH account token that Chat may use for model requests.
 */
export async function resolveAsrKey(ctx) {
  const chatKey = await readCredential(ctx, 'DEEPSEEK_CHAT_API_KEY')
  if (chatKey !== undefined) return chatKey
  const dshKey = await readCredential(ctx, 'DEEPSEEK_API_KEY')
  if (dshKey !== undefined) return dshKey
  throw new ApiError(
    '未配置 DeepSeek API Key。语音输入需要 API Key，无法使用 DSH 账号登录令牌。请在 Chat 设置中填写 API Key，或设置 DEEPSEEK_API_KEY 环境变量。',
    { code: 'ASR_NOT_CONFIGURED', status: 401 },
  )
}

/** Whether speech recognition has a usable API key; never exposes it. */
export async function asrKeyConfigured(ctx) {
  if (await readCredential(ctx, 'DEEPSEEK_CHAT_API_KEY') !== undefined) return true
  return await readCredential(ctx, 'DEEPSEEK_API_KEY') !== undefined
}

/**
 * Validate the canonical WAV the browser produces before forwarding it.
 * @param audio - 16 kHz mono PCM16 WAV bytes.
 * @param maxSeconds - longest accepted recording.
 * @returns recording duration in seconds.
 */
export function validateAsrWave(audio, maxSeconds = ASR_MAX_SECONDS) {
  const data = Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength)
  if (data.length < 46 || data.toString('ascii', 0, 4) !== 'RIFF'
    || data.toString('ascii', 8, 12) !== 'WAVE' || data.toString('ascii', 12, 16) !== 'fmt '
    || data.readUInt32LE(16) !== 16 || data.readUInt16LE(20) !== 1 || data.readUInt16LE(22) !== 1
    || data.readUInt32LE(24) !== 16000 || data.readUInt32LE(28) !== 32000
    || data.readUInt16LE(32) !== 2 || data.readUInt16LE(34) !== 16
    || data.toString('ascii', 36, 40) !== 'data' || data.readUInt32LE(4) !== data.length - 8
    || data.readUInt32LE(40) !== data.length - 44 || (data.length - 44) % 2 !== 0) {
    throw new Error('音频格式无效，需要 16 kHz 单声道 PCM16 WAV。')
  }
  const seconds = (data.length - 44) / 32000
  if (seconds > maxSeconds) throw new Error(`录音超过 ${maxSeconds} 秒上限。`)
  return seconds
}

/** Encode one WAV as the service's single multipart `file` field. */
export function encodeAsrMultipart(recording) {
  const boundary = `dsh-voice-${randomUUID()}`
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="recording.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
    Buffer.from(recording.buffer, recording.byteOffset, recording.byteLength),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

async function readBounded(response, limit) {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel()
        throw new ApiError('语音识别服务返回了过大的响应。', { code: 'ASR_RESPONSE_TOO_LARGE', status: 502 })
      }
      chunks.push(value)
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // The stream already ended or was cancelled.
    }
  }
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function failureDetail(payload) {
  const message = payload?.error?.message
  return typeof message === 'string' ? message.slice(0, 200) : ''
}

const FAILURES = new Map([
  [400, ['ASR_INVALID_AUDIO', '录音格式或大小不符合要求，请重试。']],
  [413, ['ASR_INVALID_AUDIO', '录音超过 8 MiB，无法识别。']],
  [404, ['ASR_UNAVAILABLE', '当前 DeepSeek 服务未提供语音识别。']],
  [408, ['ASR_TIMEOUT', '语音识别超时，请稍后重试。']],
  [429, ['ASR_BUSY', '语音识别服务繁忙，请稍后重试。']],
  [503, ['ASR_BUSY', '语音识别服务繁忙，请稍后重试。']],
  [504, ['ASR_TIMEOUT', '语音识别超时，请稍后重试。']],
])

/**
 * Send one recording to DeepSeek and return its transcript.
 *
 * The service bills by audio duration and offers no idempotency key, so one
 * call performs exactly one request and never retries.
 */
export async function transcribeAsr({
  audio, key, signal, timeoutMs = 30_000, endpoint = ASR_ENDPOINT, fetchImpl = fetch,
}) {
  const seconds = validateAsrWave(audio)
  if (audio.byteLength > ASR_MAX_BYTES) {
    throw new ApiError('录音超过 8 MiB，无法识别。', { code: 'ASR_INVALID_AUDIO', status: 413 })
  }
  const { body, contentType } = encodeAsrMultipart(audio)
  const timeout = AbortSignal.timeout(timeoutMs)
  const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let response
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        'content-type': contentType,
        accept: 'application/json',
      },
      body,
      redirect: 'error',
      signal: requestSignal,
    })
  } catch (error) {
    if (signal?.aborted === true) {
      throw new ApiError('语音识别已取消。', { code: 'ABORTED', status: 499, kind: 'aborted', cause: error })
    }
    if (timeout.aborted) {
      throw new ApiError('语音识别超时，请稍后重试。', { code: 'ASR_TIMEOUT', status: 504, cause: error })
    }
    throw new ApiError(`无法连接语音识别服务：${error instanceof Error ? error.message : String(error)}`, {
      code: 'ASR_NETWORK', status: 502, kind: 'network', cause: error,
    })
  }
  if (response.status === 401) {
    try { await response.body?.cancel() } catch { /* The status already decided the outcome. */ }
    throw new ApiError('DeepSeek API Key 无效或已过期，请在 Chat 设置中检查。', { code: 'ASR_AUTH', status: 401 })
  }
  if (response.status === 402) {
    try { await response.body?.cancel() } catch { /* The status already decided the outcome. */ }
    throw new ApiError('DeepSeek 账户余额不足，无法完成语音识别。', { code: 'ASR_BALANCE', status: 402 })
  }
  let text
  try {
    text = await readBounded(response, ASR_RESPONSE_BYTES)
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (signal?.aborted === true) {
      throw new ApiError('语音识别已取消。', { code: 'ABORTED', status: 499, kind: 'aborted', cause: error })
    }
    if (timeout.aborted) {
      throw new ApiError('语音识别超时，请稍后重试。', { code: 'ASR_TIMEOUT', status: 504, cause: error })
    }
    throw new ApiError('读取语音识别结果失败。', { code: 'ASR_NETWORK', status: 502, kind: 'network', cause: error })
  }
  const payload = parseJson(text)
  if (!response.ok) {
    const known = FAILURES.get(response.status)
    if (known !== undefined) throw new ApiError(known[1], { code: known[0], status: response.status })
    const detail = failureDetail(payload)
    throw new ApiError(
      detail === '' ? `语音识别失败（HTTP ${response.status}）。` : `语音识别失败：${detail}`,
      { code: 'ASR_FAILED', status: response.status },
    )
  }
  if (typeof payload?.text !== 'string') {
    throw new ApiError('语音识别服务返回了无效结果。', { code: 'ASR_PROTOCOL', status: 502 })
  }
  const transcript = payload.text.trim()
  if (transcript === '') {
    throw new ApiError('没有识别到语音内容，请重试。', { code: 'ASR_EMPTY', status: 422 })
  }
  return {
    text: transcript,
    durationMs: typeof payload.duration_ms === 'number' && Number.isFinite(payload.duration_ms)
      ? Math.max(0, Math.round(payload.duration_ms))
      : Math.round(seconds * 1000),
    audioSeconds: seconds,
  }
}

/**
 * Preparation phases of the official speech service in which a recording can
 * start now. `unprepared`, `downloading`, `checking` and `unavailable` cannot,
 * and `failed` refuses until the user acts.
 */
const OFFICIAL_RECORDABLE = new Set(['ready', 'standby', 'waking'])

/** `SpeechFailureCode` classes the official service reports, mapped to our codes. */
const OFFICIAL_FAILURES = new Map([
  ['sign-in-required', ['ASR_NOT_CONFIGURED', '语音识别需要 DeepSeek 账号登录或 API Key。', 401]],
  ['api-key-invalid', ['ASR_AUTH', 'DeepSeek API Key 无效或已过期，请在设置中检查。', 401]],
  ['quota-exceeded', ['ASR_BALANCE', 'DeepSeek 账户余额不足，无法完成语音识别。', 402]],
  ['rate-limited', ['ASR_BUSY', '语音识别服务繁忙，请稍后重试。', 429]],
  ['timeout', ['ASR_TIMEOUT', '语音识别超时，请稍后重试。', 504]],
  ['service-unavailable', ['ASR_UNAVAILABLE', '当前 DeepSeek 服务未提供语音识别。', 404]],
  ['invalid-audio', ['ASR_INVALID_AUDIO', '录音格式或大小不符合要求，请重试。', 400]],
  ['service-error', ['ASR_FAILED', '语音识别失败，请稍后重试。', 502]],
])

/**
 * Whether the official Host speech service can recognize a recording now.
 *
 * DSH 0.3.0 registers `ctx.speechToText` from its experimental voice-input
 * bundle, which shipped profiles leave disabled. Every member this module
 * calls is checked, so an absent, older, or differently shaped service simply
 * reports "not ready" instead of failing a request.
 *
 * @param service - value of the optional `speechToText` Host service.
 * @returns true while the selected provider is in a phase that records now.
 */
export function officialSpeechReady(service) {
  if (service === null || typeof service !== 'object') return false
  if (typeof service.snapshot !== 'function' || typeof service.resolve !== 'function'
    || typeof service.transcribe !== 'function') return false
  let snapshot
  try {
    snapshot = service.snapshot()
  } catch {
    return false
  }
  const providers = Array.isArray(snapshot?.providers) ? snapshot.providers : []
  const selected = providers.find(provider => provider?.id === snapshot?.selection?.providerId)
  return selected !== undefined && OFFICIAL_RECORDABLE.has(selected.preparation?.phase)
}

/** Map one official recognition failure onto this plugin's localized error. */
function officialFailure(error, { signal, timeout }) {
  if (signal?.aborted === true) {
    return new ApiError('语音识别已取消。', { code: 'ABORTED', status: 499, kind: 'aborted', cause: error })
  }
  if (timeout.aborted) {
    return new ApiError('语音识别超时，请稍后重试。', { code: 'ASR_TIMEOUT', status: 504, cause: error })
  }
  const known = typeof error?.code === 'string' ? OFFICIAL_FAILURES.get(error.code) : undefined
  if (known !== undefined) {
    return new ApiError(known[1], { code: known[0], status: known[2], cause: error })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new ApiError(
    message === '' ? '语音识别失败，请稍后重试。' : `语音识别失败：${message}`,
    { code: 'ASR_FAILED', status: 502, cause: error },
  )
}

/**
 * Recognize one recording through DSH's official speech service.
 *
 * The service authenticates with the DeepSeek account sign-in or the API key
 * of this deployment's model route, so voice input also works without this
 * plugin's own Chat API key. It accepts exactly the canonical WAV the browser
 * produces. Like the direct transport it is one-shot: one recording becomes
 * one request that is never retried or sent to a second provider.
 *
 * @param service - a service for which `officialSpeechReady` returned true.
 * @param audio - 16 kHz mono PCM16 WAV bytes.
 * @param signal - caller cancellation.
 * @param timeoutMs - deadline for the request including its response.
 * @returns the transcript in the direct transport's shape, so one route serves both.
 */
export async function transcribeWithOfficialSpeech({
  service, audio, signal, timeoutMs = 30_000,
}) {
  if (!officialSpeechReady(service)) {
    throw new ApiError('官方语音识别尚未就绪。', { code: 'ASR_UNAVAILABLE', status: 404 })
  }
  const seconds = validateAsrWave(audio)
  if (audio.byteLength > ASR_MAX_BYTES) {
    throw new ApiError('录音超过 8 MiB，无法识别。', { code: 'ASR_INVALID_AUDIO', status: 413 })
  }
  const snapshot = service.snapshot()
  const providerId = snapshot.selection.providerId
  const timeout = AbortSignal.timeout(timeoutMs)
  const requestSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let spec
  try {
    spec = service.resolve({ audio, providerId })
  } catch (error) {
    throw officialFailure(error, { signal, timeout })
  }
  let transcript
  try {
    transcript = await service.transcribe(spec, requestSignal)
  } catch (error) {
    throw officialFailure(error, { signal, timeout })
  }
  if (signal?.aborted === true) {
    throw new ApiError('语音识别已取消。', { code: 'ABORTED', status: 499, kind: 'aborted' })
  }
  const text = typeof transcript?.text === 'string' ? transcript.text.trim() : ''
  if (text === '') {
    throw new ApiError('没有识别到语音内容，请重试。', { code: 'ASR_EMPTY', status: 422 })
  }
  const measured = Number(transcript?.audioSeconds)
  const audioSeconds = Number.isFinite(measured) && measured > 0 ? measured : seconds
  return {
    text,
    durationMs: Math.round(audioSeconds * 1000),
    audioSeconds: seconds,
  }
}
