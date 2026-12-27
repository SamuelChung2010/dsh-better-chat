/**
 * Host side of DeepSeek Chat mode: route handlers, DeepSeek request assembly,
 * streamed reply persistence, uploads, settings, and credential status.
 */

import path from 'node:path'
import os from 'node:os'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import {
  ApiError, authSnapshot, isImageFile, resolveAuth, streamMessage, uploadFile, uploadPurpose,
} from './api.js'
import { synthesizeSpeech } from './tts.js'
import {
  ASR_MAX_BYTES, ASR_MAX_SECONDS, asrKeyConfigured, officialSpeechReady, resolveAsrKey, transcribeAsr,
  transcribeWithOfficialSpeech, validateAsrWave,
} from './asr.js'
import {
  CHAT_MODEL, DEFAULT_SYSTEM_PROMPT, applyEvent, buildContinuationMessages,
  buildHandoffRequest, buildRequestMessages, canContinueReply, createLatestReminder,
  fallbackHandoffBrief, getReplyText, normalizeTitle, serverTools, settleReply, thinkingParams,
} from './protocol.js'
import {
  DEFAULT_MODEL, MODEL_CATALOG, ModelConfigStore, findModel, resolveEffort, resolveModelId,
} from './model-config.js'
import { MemoryStore } from './memory-store.js'
import { MemoryService } from './memory.js'
import { normalizeMemoryContent } from './memory-text.js'
import { ChatStore } from './store.js'
import { KnowledgeService, KnowledgeError } from './knowledge.js'
import { ChatImportManager, ImportError } from './import/index.js'
import { ArtifactService } from './artifact/service.js'
import { activityStatusOf, taskTitleOf } from './artifact/activity.js'
import {
  answerApproval, isArtifactSession, openApproval, pendingApprovalByKey, pendingApprovalFor,
} from './artifact/approval-bus.js'
import {
  DOCUMENT_EXTENSIONS, PREVIEW_EXTENSIONS, fileExtension, fileMime, listDocuments, readMeta,
  resolveInside, saveUpload,
} from './artifact/workspace.js'
import { findWorkspaceByDirectory, workspaceMainDirectory } from './workspace-compat.js'

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

const NDJSON_HEADERS = {
  'content-type': 'application/x-ndjson; charset=utf-8',
  'cache-control': 'no-store',
  'x-accel-buffering': 'no',
}

const MAX_TEXT = 100_000
const MAX_FILES = 10
const MAX_JSON_BYTES = 1_000_000
/** Preview page rasters: bounded DPI, pixels, dimensions, and PNG bytes. */
const PREVIEW_DEFAULT_DPI = 144
const PREVIEW_MIN_DPI = 96
const PREVIEW_MAX_DPI = 280
/** A 280 DPI A4 page or 16:9 slide stays inside these limits. */
const PREVIEW_MAX_PIXELS = 16_777_216
const PREVIEW_MAX_DIMENSION = 8192
const PREVIEW_MAX_BYTES = 48 * 1024 * 1024
/** One framed batch holds at most this many pages. */
const PREVIEW_PAGE_LIMIT = 8
/** Magic of one framed preview batch: `DSCP`. */
const PREVIEW_FRAME_MAGIC = 0x44534350
/** How many imported conversations one memory-extraction batch may analyze. */
const IMPORT_MEMORY_MAX_SESSIONS = 20
const MAX_USER_DATA_BYTES = 32 * 1024 * 1024
/** How long one successful account-name read stands in for the next greeting. */
const PROFILE_TTL_MS = 60 * 1000

function json(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  })
}

function errorPayload(error) {
  if (error instanceof ApiError) {
    return {
      message: error.message,
      code: error.code,
      kind: error.kind,
      status: error.status,
    }
  }
  if (error instanceof ImportError) {
    return {
      message: error.message,
      code: error.code,
      kind: 'import',
      status: error.status,
    }
  }
  if (error instanceof KnowledgeError) {
    return {
      message: error.message,
      code: error.code,
      kind: 'knowledge',
      status: error.status,
    }
  }
  return {
    message: error instanceof Error ? error.message : String(error),
    code: 'INTERNAL',
    kind: 'internal',
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * One preview batch: magic, image count, then each image's page, width, height,
 * byte length, and PNG bytes, all big-endian. The client slices the images out
 * of a single response instead of asking the Host to convert the document once
 * per page.
 */
function encodePreviewBatch(images) {
  const total = images.reduce((sum, image) => sum + image.png.byteLength, 0)
  const buffer = new ArrayBuffer(8 + images.length * 16 + total)
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)
  view.setUint32(0, PREVIEW_FRAME_MAGIC)
  view.setUint32(4, images.length)
  let offset = 8
  for (const image of images) {
    view.setUint32(offset, Number(image.page) || 0)
    view.setUint32(offset + 4, Number(image.width) || 0)
    view.setUint32(offset + 8, Number(image.height) || 0)
    view.setUint32(offset + 12, image.png.byteLength)
    bytes.set(image.png, offset + 16)
    offset += 16 + image.png.byteLength
  }
  return bytes
}

/** The owning Session and absolute path, so the client can hand the file to the
 * official DSH document preview without a second Host lookup. */
function previewFileHeaders(sessionId, absolute) {
  return {
    'x-content-type-options': 'nosniff',
    'x-file-session': encodeURIComponent(sessionId),
    'x-file-path': encodeURIComponent(absolute),
  }
}

function errorResponse(error) {
  const payload = errorPayload(error)
  const status = error instanceof ApiError
    ? (error.code === 'AUTH_REQUIRED' ? 401 : error.status ?? (error.kind === 'network' ? 502 : 400))
    : error instanceof ImportError || error instanceof KnowledgeError ? error.status : 500
  return json({ error: payload }, status)
}

async function readJson(request) {
  const declared = Number(request.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_JSON_BYTES) {
    throw new ApiError('请求体过大。', { code: 'PAYLOAD_TOO_LARGE', status: 413 })
  }
  const text = await request.text()
  if (text.length > MAX_JSON_BYTES) {
    throw new ApiError('请求体过大。', { code: 'PAYLOAD_TOO_LARGE', status: 413 })
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError('请求体不是有效 JSON。', { code: 'INVALID_JSON', status: 400 })
  }
}

function sanitizeFiles(input) {
  if (!Array.isArray(input)) return []
  return input.slice(0, MAX_FILES).flatMap((file) => {
    if (file === null || typeof file !== 'object') return []
    const fileId = typeof file.fileId === 'string' ? file.fileId.trim() : ''
    if (fileId === '') return []
    return [{
      id: typeof file.id === 'string' && file.id !== '' ? file.id : randomUUID(),
      fileId,
      name: typeof file.name === 'string' ? file.name.slice(0, 200) : 'file',
      size: typeof file.size === 'number' && Number.isFinite(file.size) ? file.size : 0,
      mimeType: typeof file.mimeType === 'string' ? file.mimeType : '',
      isImage: file.isImage === true,
    }]
  })
}

/** A credential provider can outlive the browser request or the plugin. */
async function resolveTurnAuth(ctx, settings, signal) {
  const stopped = () => new ApiError('已停止生成。', { code: 'ABORTED', status: 499, kind: 'aborted' })
  if (signal.aborted) throw stopped()
  let onAbort
  const canceled = new Promise((_, reject) => {
    onAbort = () => reject(stopped())
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([resolveAuth(ctx, settings), canceled])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

function sanitizeSettings(input) {
  const patch = {}
  if (input === null || typeof input !== 'object') return patch
  if (input.authMode === 'auto' || input.authMode === 'account' || input.authMode === 'api-key') patch.authMode = input.authMode
  if (typeof input.thinking === 'boolean') patch.thinking = input.thinking
  if (typeof input.search === 'boolean') patch.search = input.search
  if (typeof input.systemPrompt === 'string') patch.systemPrompt = input.systemPrompt.slice(0, 8000)
  return patch
}

function resolveConfig(config) {
  const value = config !== null && typeof config === 'object' ? config : {}
  const positive = (input, fallback) => (typeof input === 'number' && Number.isFinite(input) && input > 0 ? Math.floor(input) : fallback)
  return {
    baseURL: typeof value.baseURL === 'string' && value.baseURL.trim() !== ''
      ? value.baseURL.trim()
      : 'https://api.deepseek.com/anthropic/v1',
    maxUploadBytes: positive(value.maxUploadBytes, 64 * 1024 * 1024),
    requestTimeoutMs: positive(value.requestTimeoutMs, 15 * 60 * 1000),
    heartbeatMs: positive(value.heartbeatMs, 15_000),
    handoffTimeoutMs: positive(value.handoffTimeoutMs, 90_000),
    // One document task may legitimately run several Office conversions.
    artifactTimeoutMs: positive(value.artifactTimeoutMs, 10 * 60 * 1000),
    // The import's own upload cap; everything else keeps the importer defaults.
    importLimits: positive(value.maxImportBytes, 0) > 0
      ? { maxUploadBytes: positive(value.maxImportBytes, 0) }
      : {},
    memoryTimeoutMs: positive(value.memoryTimeoutMs, 60_000),
    asrTimeoutMs: positive(value.asrTimeoutMs, 30_000),
  }
}

function dataDirectory() {
  const home = process.env.DSH_HOME
  return path.join(home !== undefined && home !== '' ? home : path.join(os.homedir(), '.dsh'), 'deepseek-chat')
}

/** Client identity reported to the Platform account API; a source launch may lack the manifest. */
let cachedAppVersion
function appVersion() {
  if (cachedAppVersion !== undefined) return cachedAppVersion
  cachedAppVersion = '0.1.0'
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir === 'string' && installDir !== '') {
    try {
      const manifest = JSON.parse(readFileSync(path.join(installDir, 'package.json'), 'utf8'))
      if (typeof manifest?.version === 'string' && manifest.version !== '') cachedAppVersion = manifest.version
    } catch {
      // The fallback still identifies the client; only display personalization depends on it.
    }
  }
  return cachedAppVersion
}

/**
 * The display name of a ready Platform profile, or null when the account has
 * none. Contact details are deliberately not substituted: a greeting handle is
 * a display name, not an email address or phone number.
 */
export function accountDisplayName(profile) {
  if (profile === null || typeof profile !== 'object' || profile.status !== 'ready') return null
  const name = typeof profile.value?.name === 'string' ? profile.value.name.trim() : ''
  return name === '' ? null : name
}

/** Locale tag for one profile read; only the two shipped UI languages reach the Platform. */
function profileLocale(request) {
  try {
    return new URL(request?.url ?? '', 'http://localhost').searchParams.get('locale') === 'en' ? 'en' : 'zh'
  } catch {
    return 'zh'
  }
}

export class ChatService {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = resolveConfig(config)
    this.logger = ctx.logger ?? console
    this.store = new ChatStore(dataDirectory(), { logger: this.logger })
    this.modelConfig = new ModelConfigStore(dataDirectory(), { logger: this.logger })
    // One importer per service: it owns the staged archive uploads, the local
    // media store, and the single running import job.
    this.importer = new ChatImportManager({
      store: this.store,
      directory: dataDirectory(),
      logger: this.logger,
      limits: this.config.importLimits,
    })
    this.memoryStore = new MemoryStore(dataDirectory(), { logger: this.logger })
    // Local read-only knowledge bases. Definitions are stored in
    // knowledge.json; the excerpts each turn uses are selected on demand.
    this.knowledge = new KnowledgeService({
      directory: dataDirectory(),
      logger: this.logger,
    })
    this.artifacts = new ArtifactService({
      ctx,
      logger: this.logger,
      baseDir: dataDirectory(),
      timeoutMs: this.config.artifactTimeoutMs,
    })
    // Root-scoped (unscoped) listener: receives every Agent approval waterfall.
    // Documents sessions park the request for their Chat card; every other
    // Session delegates unchanged to the native answerers.
    this.approvalListener = typeof ctx.on === 'function'
      ? ctx.on('approval/request', async (request, next) => {
          const sessionId = request?.agent?.id
          if (typeof sessionId !== 'string' || !isArtifactSession(sessionId)) return next()
          const outcome = await openApproval({
            sessionId,
            toolName: request.toolName,
            reason: request.reason,
            displayReason: request.displayReason,
            signal: request.signal,
          })
          return outcome ?? next()
        }, { prepend: true })
      : null
    this.memory = new MemoryService({
      store: this.memoryStore,
      logger: this.logger,
      generate: args => this.generateMemoryText(args),
      timeouts: {
        extraction: this.config.memoryTimeoutMs,
        summary: this.config.memoryTimeoutMs,
        assist: this.config.memoryTimeoutMs,
      },
    })
    this.readyPromise = null
    this.routes = []
    this.active = new Map()
    this.waiting = []
    this.rejectedTurns = new Map()
    this.acceptedTurns = new Map()
    this.executing = 0
    this.cooldownUntil = 0
    this.pending = new Set()
    /** Cancels in-flight memory model work when the plugin unloads. */
    this.memoryAbort = new AbortController()
    /** Cancels in-flight speech recognition when the plugin unloads. */
    this.asrAbort = new AbortController()
    /** Conversations with an imported-memory analysis currently in flight. */
    this.memoryExtractions = new Set()
    this.disposed = false
    this.profileCache = { at: 0, value: { name: null } }
    this.profilePending = null
  }

  ready() {
    if (this.readyPromise === null) {
      this.readyPromise = Promise.all([
        this.store.load(), this.modelConfig.load(), this.memoryStore.load(), this.knowledge.load(),
      ])
    }
    return this.readyPromise
  }

  registerRoutes() {
    const register = (route) => {
      const dispose = this.ctx.connection.fetch.register(route)
      this.routes.push(dispose)
    }
    register({
      path: '/api/deepseek-chat/bootstrap',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.bootstrap()),
    })
    register({
      path: '/api/deepseek-chat/profile',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.profile(request)),
    })
    register({
      path: '/api/deepseek-chat/conversation',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.conversation(request)),
    })
    // Local knowledge bases: list/add/remove/rename folders and save one
    // conversation's selection. Nothing here reads file content; retrieval only
    // happens while a chat turn is assembled.
    register({
      path: '/api/deepseek-chat/knowledge',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.knowledgeRoute(request)),
    })
    register({
      path: '/api/deepseek-chat/upload',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.upload(request)),
    })
    // Voice input: the browser uploads one canonical WAV, the Host validates it
    // and forwards it with the stored API key. The key never reaches the client.
    register({
      path: '/api/deepseek-chat/asr',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.recognizeSpeech(request)),
    })
    register({
      path: '/api/deepseek-chat/stream',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.stream(request),
    })
    register({
      path: '/api/deepseek-chat/settings',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.updateSettings(request)),
    })
    register({
      path: '/api/deepseek-chat/model',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.modelConfigRoute(request)),
    })
    register({
      path: '/api/deepseek-chat/memory',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.memoryRoute(request)),
    })
    register({
      path: '/api/deepseek-chat/key',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.updateKey(request)),
    })
    register({
      path: '/api/deepseek-chat/workspace',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.createWorkspace(request)),
    })
    register({
      path: '/api/deepseek-chat/handoff',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.handoffBrief(request)),
    })
    register({
      path: '/api/deepseek-chat/handoff/send',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.handoffSend(request)),
    })
    // Document mode: local copies for the Agent workspace, a PNG preview route
    // backed by Office Kit, and the file itself for download / native open.
    register({
      path: '/api/deepseek-chat/artifact/upload',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.artifactUpload(request)),
    })
    register({
      path: '/api/deepseek-chat/artifact/preview',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: request => this.artifactPreview(request),
    })
    register({
      path: '/api/deepseek-chat/artifact/file',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: request => this.artifactFile(request),
    })
    register({
      path: '/api/deepseek-chat/artifact/open',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.artifactOpen(request)),
    })
    register({
      path: '/api/deepseek-chat/artifact/approval',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.artifactApproval(request)),
    })
    register({
      path: '/api/deepseek-chat/artifact/steer',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.artifactSteer(request)),
    })
    // Session panel: the Chat document task behind one Documents Agent Session,
    // read from the conversation workspace so the Agent UI can show its title,
    // status and produced files beside that Session.
    register({
      path: '/api/deepseek-chat/artifact/activity',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.artifactActivity(request)),
    })
    // DeepSeek chat-export import: a staged upload, then a polled background job.
    // The ZIP is read locally by this Host process and never leaves it.
    register({
      path: '/api/deepseek-chat/import/upload',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.importer.ingest(
        request,
        decodeURIComponent(request.headers.get('x-file-name') ?? ''),
      )),
    })
    register({
      path: '/api/deepseek-chat/import/start',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, async () => this.importer.start(await readJson(request))),
    })
    register({
      path: '/api/deepseek-chat/import/status',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, () => this.importStatus(request)),
    })
    register({
      path: '/api/deepseek-chat/import/cancel',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, async () => {
        const body = await readJson(request)
        return this.importer.cancel(typeof body?.job === 'string' ? body.job : '')
      }),
    })
    register({
      path: '/api/deepseek-chat/import/discard',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.guard(request, async () => {
        const body = await readJson(request)
        const token = typeof body?.token === 'string' ? body.token : ''
        return { discarded: await this.importer.dropStaged(token) }
      }),
    })
    register({
      path: '/api/deepseek-chat/import/media',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: request => this.importMedia(request),
    })
    register({
      path: '/api/deepseek-chat/tts',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: request => this.readAloud(request),
    })
  }

  /** One import progress poll; `job` names the running or finished job. */
  importStatus(request) {
    let job = ''
    try {
      job = new URL(request.url, 'http://localhost').searchParams.get('job') ?? ''
    } catch {
      job = ''
    }
    const status = this.importer.status(job)
    if (status === null) {
      throw new ImportError('NOT_FOUND', 'the import job is unknown or has expired', { status: 404 })
    }
    return status
  }

  /**
   * Serve one image recovered from an import. The name is a content address, so
   * the response is immutable; an SVG is additionally served with a policy that
   * keeps an opened file from running any script it carries.
   */
  async importMedia(request) {
    try {
      await this.ready()
      let name = ''
      try {
        name = new URL(request.url, 'http://localhost').searchParams.get('f') ?? ''
      } catch {
        name = ''
      }
      const file = await this.importer.mediaFile(name)
      if (file === undefined) {
        return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } })
      }
      const bytes = await readFile(file.path)
      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': file.contentType,
          'content-length': String(bytes.length),
          'cache-control': 'private, max-age=31536000, immutable',
          'x-content-type-options': 'nosniff',
          ...(file.contentType === 'image/svg+xml'
            ? { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox" }
            : {}),
        },
      })
    } catch (error) {
      this.logger.warn?.('deepseek-chat: imported media could not be served', errorMessage(error))
      return new Response('not found', { status: 404, headers: { 'cache-control': 'no-store' } })
    }
  }

  /**
   * Synthesize one assistant reply into a WAV the browser can play. The reply
   * text is billed by DeepSeek, so the route passes it through unchanged and
   * refuses an empty body before any upstream call.
   */
  async readAloud(request) {
    try {
      await this.ready()
      if (this.disposed) throw new ApiError('Chat 插件已卸载。', { code: 'DISPOSED', status: 503 })
      const body = await readJson(request)
      const text = typeof body?.text === 'string' ? body.text : ''
      const voice = body?.voice === 'tide' ? 'tide' : 'stella'
      const { wav, truncated } = await synthesizeSpeech({
        ctx: this.ctx,
        text,
        voice,
        signal: request.signal,
      })
      return new Response(wav, {
        status: 200,
        headers: {
          'content-type': 'audio/wav',
          'content-length': String(wav.length),
          'cache-control': 'no-store',
          ...(truncated ? { 'x-dsh-chat-tts-truncated': '1' } : {}),
        },
      })
    } catch (error) {
      this.logger.warn?.('deepseek-chat: speech synthesis failed', errorMessage(error))
      return errorResponse(error)
    }
  }

  async guard(_request, handler) {
    try {
      await this.ready()
      if (this.disposed) throw new ApiError('Chat 插件已卸载。', { code: 'DISPOSED', status: 503 })
      const value = await handler()
      return json(value)
    } catch (error) {
      if (error instanceof ApiError && error.code === 'ABORTED') {
        return json({ error: errorPayload(error) }, 499)
      }
      this.logger.warn?.('deepseek-chat: request failed', error instanceof Error ? error.message : error)
      return errorResponse(error)
    }
  }

  async auth() {
    return authSnapshot(this.ctx, { ...this.store.getSettings(), baseURL: this.config.baseURL })
  }

  async bootstrap() {
    const settings = this.store.getSettings()
    const summaries = this.store.listSummaries()
    // Drop model overrides whose conversation was removed outside this route
    // (an older store, or an interrupted delete) before publishing them.
    await this.modelConfig.prune(summaries.map(item => item.id))
    const workspaces = this.listWorkspaces()
    const registry = this.hostService('workspaceRegistry')
    const defaults = this.modelConfig.getDefaults()
    const defaultModel = findModel(defaults.model) ?? findModel(DEFAULT_MODEL)
    return {
      version: 2,
      // `model` is the default-model summary for older clients; `models`
      // carries the full catalog those clients ignore.
      model: { id: defaultModel.id, name: defaultModel.name },
      models: MODEL_CATALOG,
      modelConfig: this.modelConfig.snapshot(),
      settings,
      conversations: summaries,
      turns: this.turns(),
      folders: this.store.listFolders(),
      auth: await this.auth(),
      workspaces,
      handoff: {
        enabled: this.hostService('sessionController') !== undefined,
        // Creation is a separate Host capability: the browser only offers the
        // inline form when this Host half can create the folder and register it.
        workspaceCreate: registry !== undefined && typeof registry.create === 'function',
      },
      // Document mode. An older Host omits the block, so the browser disables the
      // composer switch instead of offering a surface that cannot work.
      artifacts: {
        ...this.artifacts.capability(),
        maxBytes: this.config.maxUploadBytes,
      },
      // Chat-history import. Older Host halves omit this block and the browser
      // hides the entry instead of offering a surface that cannot work.
      import: {
        enabled: true,
        maxUploadBytes: this.importer.limits.maxUploadBytes,
      },
      // Local read-only knowledge bases. Config stays on this machine; the
      // browser only receives names, paths and file counts.
      knowledge: {
        ...this.knowledge.capability(),
        bases: await this.knowledge.list(),
      },
      // Voice input. `configured` says whether recognition can run; every
      // credential stays on the Host. Older Host halves omit the block.
      asr: {
        enabled: true,
        // A Chat API key uses the direct DeepSeek path. Without one, the
        // official Host speech service can still recognize a recording when
        // this composition mounts it (DeepSeek account sign-in or a local
        // model), so recording is available while either path is ready.
        configured: await asrKeyConfigured(this.ctx) || this.hostSpeechReady(),
        maxSeconds: ASR_MAX_SECONDS,
        maxBytes: ASR_MAX_BYTES,
      },
      limits: {
        maxFiles: MAX_FILES,
        maxUploadBytes: this.config.maxUploadBytes,
        maxUserDataBytes: MAX_USER_DATA_BYTES,
        maxText: MAX_TEXT,
      },
      dataDir: dataDirectory(),
    }
  }

  /**
   * Local knowledge base management.
   *
   * `list` and `add` may carry a conversation id so the dialog can return the
   * live selection; `select` writes only that conversation's selection.
   */
  async knowledgeRoute(request) {
    const body = await readJson(request)
    const action = typeof body?.action === 'string' ? body.action : ''
    const conversationId = typeof body?.conversationId === 'string' && body.conversationId !== ''
      ? body.conversationId
      : ''
    const conversation = conversationId === '' ? undefined : this.requireConversation(conversationId)
    const selection = () => (conversation === undefined ? [] : this.knowledge.filterIds(conversation.knowledgeBaseIds))

    if (action === 'list') {
      return {
        ...this.knowledge.capability(),
        bases: await this.knowledge.list(),
        selected: selection(),
      }
    }
    if (action === 'add') {
      const base = await this.knowledge.addBase(body?.path, body?.name, { dataDirectory: dataDirectory() })
      let selected = selection()
      if (conversation !== undefined) {
        selected = await this.store.setKnowledgeBases(conversationId, [...selected, base.id])
          .then(updated => (updated === undefined ? selected : this.knowledge.filterIds(updated.knowledgeBaseIds)))
      }
      return { base, bases: await this.knowledge.list(), selected, ...this.knowledge.capability() }
    }
    if (action === 'remove') {
      const id = typeof body?.id === 'string' ? body.id : ''
      if (id === '') throw new ApiError('缺少知识库 id。', { code: 'INVALID_REQUEST', status: 400 })
      const removed = await this.knowledge.removeBase(id)
      if (removed === null) throw new ApiError('知识库不存在。', { code: 'NOT_FOUND', status: 404 })
      // A removed folder must disappear from every stored conversation too.
      for (const item of this.store.state.conversations) {
        if (Array.isArray(item.knowledgeBaseIds) && item.knowledgeBaseIds.includes(id)) {
          await this.store.setKnowledgeBases(item.id, item.knowledgeBaseIds.filter(baseId => baseId !== id))
        }
      }
      return {
        removed: removed.id,
        bases: await this.knowledge.list(),
        selected: conversation === undefined
          ? []
          : this.knowledge.filterIds(conversation.knowledgeBaseIds),
        ...this.knowledge.capability(),
      }
    }
    if (action === 'rename') {
      const id = typeof body?.id === 'string' ? body.id : ''
      if (id === '') throw new ApiError('缺少知识库 id。', { code: 'INVALID_REQUEST', status: 400 })
      const renamed = await this.knowledge.renameBase(id, body?.name)
      if (renamed === null) throw new ApiError('知识库不存在。', { code: 'NOT_FOUND', status: 404 })
      return { base: renamed, bases: await this.knowledge.list(), selected: selection(), ...this.knowledge.capability() }
    }
    if (action === 'select') {
      if (conversation === undefined) {
        throw new ApiError('请先打开一个会话，再设置知识库。', { code: 'CONVERSATION_REQUIRED', status: 400 })
      }
      const ids = this.knowledge.filterIds(body?.ids)
      const updated = await this.store.setKnowledgeBases(conversationId, ids)
      if (updated === undefined) throw new ApiError('会话不存在。', { code: 'NOT_FOUND', status: 404 })
      return {
        bases: await this.knowledge.list(),
        selected: this.knowledge.filterIds(updated.knowledgeBaseIds),
        ...this.knowledge.capability(),
      }
    }
    throw new ApiError('未知的知识库操作。', { code: 'INVALID_REQUEST', status: 400 })
  }

  /**
   * Read or write the model preference. The browser sends `conversationId: null`
   * to change the default for new conversations, or a conversation id to pin a
   * choice to that one conversation.
   */
  async modelConfigRoute(request) {
    const body = await readJson(request)
    const action = body?.action
    if (action === 'get') {
      return {
        models: MODEL_CATALOG,
        modelConfig: this.modelConfig.snapshot(),
      }
    }
    if (action !== 'set') throw new ApiError('未知的模型操作。', { code: 'INVALID_REQUEST', status: 400 })
    if (typeof body?.model === 'string' && findModel(body.model) === undefined) {
      throw new ApiError(`不支持的模型：${body.model.slice(0, 80)}`, { code: 'INVALID_MODEL', status: 400 })
    }
    // The effort is clamped by the store to the model's real tiers, so an alias
    // or an outdated client value can never reach the request raw.
    const conversationId = typeof body?.conversationId === 'string' && body.conversationId !== ''
      ? body.conversationId
      : null
    if (conversationId !== null && this.store.getConversation(conversationId) === undefined) {
      throw new ApiError('会话不存在。', { code: 'NOT_FOUND', status: 404 })
    }
    const modelConfig = await this.modelConfig.set(conversationId, body)
    return { models: MODEL_CATALOG, modelConfig, conversationId }
  }

  /**
   * The signed-in DeepSeek account's display name for the personalized greeting.
   * Personalization is optional: a signed-out account, an absent account service,
   * or a failed Platform read all answer without an error, and the browser
   * falls back to its localized greeting. `resolved: false` tells the browser
   * that a temporary failure happened, so it keeps the last known name instead
   * of clearing it.
   */
  async profile(request) {
    const auth = await this.auth()
    if (auth.accountSignedIn !== true) return { name: null, signedIn: false, resolved: true }
    const now = Date.now()
    if (now - this.profileCache.at < PROFILE_TTL_MS) return this.profileCache.value
    if (this.profilePending !== null) return this.profilePending
    const pending = this.readProfile(profileLocale(request))
    this.profilePending = pending
    try {
      const value = await pending
      this.profileCache = { at: Date.now(), value }
      return value
    } finally {
      if (this.profilePending === pending) this.profilePending = null
    }
  }

  /**
   * Read the display name from the optional account service exactly once per
   * cache window. Any failure is an absent name, never a Chat error.
   * @param locale - UI language forwarded to the Platform request.
   * @returns `{ name, signedIn, resolved }`; `resolved` is false on a read failure.
   */
  async readProfile(locale) {
    const account = this.hostService('deepseekAccount')
    if (account === undefined || typeof account.getProfile !== 'function') {
      return { name: null, signedIn: false, resolved: true }
    }
    let profile
    try {
      profile = await account.getProfile({
        version: appVersion(),
        locale,
        // Platform wants seconds east of UTC; Date reports minutes west.
        timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
      })
    } catch (error) {
      this.logger.warn?.('deepseek-chat: account profile read failed', error instanceof Error ? error.message : error)
      return { name: null, signedIn: true, resolved: false }
    }
    return { name: accountDisplayName(profile), signedIn: true, resolved: true }
  }

  /** Optional Host service access that keeps this plugin loadable without it. */
  hostService(name) {
    try {
      return this.ctx.get?.(name) ?? this.ctx[name]
    } catch {
      return undefined
    }
  }

  /**
   * Whether DSH's official speech service can recognize a recording now.
   *
   * The experimental voice-input bundle mounts `speechToText`; shipped
   * profiles leave it disabled, so this is normally false and voice input
   * keeps using this plugin's own DeepSeek request.
   */
  hostSpeechReady() {
    return officialSpeechReady(this.hostService('speechToText'))
  }

  listWorkspaces() {
    const registry = this.hostService('workspaceRegistry')
    if (registry === undefined || typeof registry.list !== 'function') return []
    try {
      return registry.list().flatMap((workspace) => {
        try {
          return [{
            id: workspace.id,
            title: workspace.title,
            path: workspaceMainDirectory(registry, workspace),
          }]
        } catch {
          return []
        }
      })
    } catch {
      return []
    }
  }

  /**
   * Whether a request path names one fixed location instead of a spelling
   * resolved against the host process's working directory. Windows rooted,
   * drive-less forms (`\foo`) pass `path.isAbsolute` yet depend on the current
   * drive, so they are refused like relative paths.
   * @param value - caller-supplied directory path.
   * @returns true for a fully qualified POSIX or Windows path.
   */
  isFullyQualifiedPath(value) {
    if (typeof value !== 'string' || value === '' || value.includes('\0')) return false
    if (!path.isAbsolute(value)) return false
    if (process.platform !== 'win32') return true
    return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value)
  }

  /**
   * Create one local project folder when it does not exist yet, then register
   * that directory through the Host's native Workspace registry. The two steps
   * are separate on purpose: the folder is plain filesystem state, while the
   * registration is what makes Agent mode able to open a Session there.
   * Only the requested directory is created — no file inside it is touched.
   */
  async createWorkspace(request) {
    const body = await readJson(request)
    const requested = typeof body?.path === 'string' ? body.path.trim() : ''
    const title = typeof body?.title === 'string'
      ? body.title.replace(/\s+/g, ' ').trim().slice(0, 80)
      : ''
    if (requested === '') {
      throw new ApiError('缺少项目文件夹路径。', { code: 'INVALID_REQUEST', status: 400 })
    }
    if (requested.length > 4096) {
      throw new ApiError('项目文件夹路径过长。', { code: 'INVALID_REQUEST', status: 400 })
    }
    if (!this.isFullyQualifiedPath(requested)) {
      throw new ApiError('请填写完整的绝对路径（例如 C:\\Projects\\My-App）。', {
        code: 'INVALID_REQUEST', status: 400,
      })
    }
    const registry = this.hostService('workspaceRegistry')
    if (registry === undefined || typeof registry.create !== 'function') {
      throw new ApiError('当前 DSH 版本没有可用的工作区服务，无法注册工作区。', {
        code: 'WORKSPACE_UNAVAILABLE', status: 501,
      })
    }
    const target = path.normalize(requested)
    let info
    try {
      info = await stat(target)
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        throw new ApiError(`无法访问项目文件夹：${errorMessage(error)}`, { code: 'MKDIR_FAILED', status: 400 })
      }
    }
    let existingDirectory = false
    if (info !== undefined) {
      if (!info.isDirectory()) {
        throw new ApiError('该路径已存在，但不是文件夹。', { code: 'NOT_A_DIRECTORY', status: 400 })
      }
      existingDirectory = true
    } else {
      try {
        await mkdir(target, { recursive: true })
      } catch (error) {
        throw new ApiError(`无法创建项目文件夹：${errorMessage(error)}`, { code: 'MKDIR_FAILED', status: 400 })
      }
    }
    // Report whether the registration is new; the native registry returns the
    // existing entity unchanged for a directory it already owns.
    const existing = await findWorkspaceByDirectory(registry, target)
    let workspace
    try {
      workspace = await registry.create(target, title === '' ? undefined : title)
    } catch (error) {
      throw new ApiError(
        `${existingDirectory ? '' : '文件夹已创建，但'}无法注册工作区：${errorMessage(error)}`,
        { code: 'WORKSPACE_CREATE_FAILED', status: 502 },
      )
    }
    return {
      workspace: {
        id: workspace.id,
        title: workspace.title,
        path: workspaceMainDirectory(registry, workspace, target),
      },
      created: { directory: !existingDirectory, workspace: existing === undefined },
    }
  }

  /** Resolve a conversation or fail the request with a clear 404. */
  requireConversation(id) {
    const conversation = typeof id === 'string' && id !== '' ? this.store.getConversation(id) : undefined
    if (conversation === undefined) throw new ApiError('会话不存在。', { code: 'NOT_FOUND', status: 404 })
    return conversation
  }

  /**
   * Present one conversation with its knowledge selection. Ids are filtered
   * against the live base list, so a removed folder never resurfaces in the UI.
   */
  presentConversation(conversation) {
    const presented = this.store.presentConversation(conversation)
    presented.knowledgeBaseIds = this.knowledge.filterIds(presented.knowledgeBaseIds)
    return presented
  }

  /**
   * The text used to search a knowledge base for this turn.
   *
   * A short follow-up such as "第 4 页呢" carries no topic words, so the previous
   * user turn is folded in; regeneration and continuation reuse the question
   * they are answering. The query is bounded before it reaches the matcher.
   */
  knowledgeQuery(mode, body, conversation) {
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    const lastUser = [...(conversation.messages ?? [])].reverse().find(message => message.role === 'user')
    let query = text
    if (mode === 'continue' || mode === 'regenerate' || query === '') {
      query = typeof lastUser?.content === 'string' ? lastUser.content : ''
    } else if (query.length < 80 && typeof lastUser?.content === 'string') {
      query = `${lastUser.content}\n${query}`
    }
    return query.slice(0, 4000)
  }

  /** Sidebar state after any organization change. */
  organizationSnapshot() {
    return { summaries: this.store.listSummaries(), folders: this.store.listFolders() }
  }

  async conversation(request) {
    const body = await readJson(request)
    const action = typeof body?.action === 'string' ? body.action : ''
    const id = typeof body?.id === 'string' ? body.id : ''
    if (action === 'turns') {
      const jobs = Array.isArray(body.jobs) ? body.jobs.slice(0, 64) : []
      return {
        turns: this.turns(id),
        rejected: jobs.map(key => this.rejectedTurns.get(key)).filter(Boolean),
        accepted: jobs.filter(key => this.acceptedTurns.has(key)),
      }
    }
    if (action === 'stop') {
      const turn = this.active.get(id)
      if (!turn || !turn.jobId || turn.jobId !== body.jobId) return { stopped: false }
      turn.controller.abort()
      return { stopped: true }
    }
    if (action === 'list') {
      return { conversations: this.store.listSummaries(), folders: this.store.listFolders() }
    }
    if (action === 'create') {
      const conversation = await this.store.createConversation()
      if (Array.isArray(body.knowledgeBaseIds)) {
        await this.store.setKnowledgeBases(conversation.id, this.knowledge.filterIds(body.knowledgeBaseIds))
      }
      if (body.model && resolveModelId(body.model)) {
        await this.modelConfig.set(conversation.id, { model: body.model, effort: body.effort })
      }
      return { conversation: this.presentConversation(conversation), ...this.organizationSnapshot() }
    }
    if (action === 'get') {
      const conversation = this.requireConversation(id)
      // A history-search hit may live on an older branch; reopening it keeps the
      // message the user searched for on screen instead of jumping to the tip.
      const focusMessageId = typeof body?.focusMessageId === 'string' ? body.focusMessageId : ''
      if (focusMessageId !== '' && !conversation.messages.some(message => message.id === focusMessageId)) {
        this.assertIdle(id)
        const focused = await this.store.focusMessage(id, focusMessageId)
        if (focused === undefined) throw new ApiError('消息不存在。', { code: 'NOT_FOUND', status: 404 })
      }
      return {
        conversation: this.presentConversation(conversation),
        folders: this.store.listFolders(),
      }
    }
    if (action === 'rename') {
      if (id === '') throw new ApiError('缺少会话 id。', { code: 'INVALID_REQUEST', status: 400 })
      const title = normalizeTitle(body?.title)
      const conversation = await this.store.renameConversation(id, title)
      if (conversation === undefined) throw new ApiError('会话不存在。', { code: 'NOT_FOUND', status: 404 })
      return { conversation: this.presentConversation(conversation), ...this.organizationSnapshot() }
    }
    if (action === 'delete') {
      if (id === '') throw new ApiError('缺少会话 id。', { code: 'INVALID_REQUEST', status: 400 })
      this.active.get(id)?.controller.abort()
      const deleted = await this.store.deleteConversation(id)
      if (!deleted) throw new ApiError('会话不存在。', { code: 'NOT_FOUND', status: 404 })
      // The model preference is keyed by conversation id; drop it with the chat
      // so a later conversation that reuses the id never inherits it.
      await this.modelConfig.remove(id)
      return { deleted: true, ...this.organizationSnapshot() }
    }
    if (action === 'pin') {
      const conversation = await this.store.setPinned(id, body?.pinned === true)
      if (conversation === undefined) throw new ApiError('会话不存在。', { code: 'NOT_FOUND', status: 404 })
      return { conversation: this.presentConversation(conversation), ...this.organizationSnapshot() }
    }
    if (action === 'archive') {
      const archived = body?.archived === true
      const conversation = await this.store.setArchived(id, archived)
      if (conversation === undefined) throw new ApiError('会话不存在。', { code: 'NOT_FOUND', status: 404 })
      return { conversation: this.presentConversation(conversation), ...this.organizationSnapshot() }
    }
    if (action === 'move') {
      const ids = Array.isArray(body?.ids)
        ? body.ids.filter(item => typeof item === 'string' && item !== '')
        : []
      if (ids.length === 0) throw new ApiError('缺少要移动的会话。', { code: 'INVALID_REQUEST', status: 400 })
      const folderId = typeof body?.folderId === 'string' && body.folderId !== '' ? body.folderId : null
      const moved = await this.store.moveConversations(ids, folderId)
      if (moved === undefined) throw new ApiError('文件夹不存在。', { code: 'NOT_FOUND', status: 404 })
      return { moved, ...this.organizationSnapshot() }
    }
    if (action === 'search') {
      const query = typeof body?.query === 'string' ? body.query : ''
      return this.store.search(query)
    }
    if (action === 'version') {
      this.assertIdle(id)
      if (id === '') throw new ApiError('缺少会话 id。', { code: 'INVALID_REQUEST', status: 400 })
      const messageId = typeof body?.messageId === 'string' ? body.messageId : ''
      const direction = body?.direction === 'prev' ? -1 : body?.direction === 'next' ? 1 : 0
      if (messageId === '' || direction === 0) {
        throw new ApiError('缺少要切换的消息版本。', { code: 'INVALID_REQUEST', status: 400 })
      }
      this.requireConversation(id)
      const result = await this.store.selectVersion(id, messageId, direction)
      if (result === undefined) {
        throw new ApiError('这条消息没有其他版本。', { code: 'NO_VERSIONS', status: 404 })
      }
      return {
        conversation: this.presentConversation(result.conversation),
        selectedId: result.selectedId,
        ...this.organizationSnapshot(),
      }
    }
    if (action.startsWith('folder.')) return this.folderAction(action.slice('folder.'.length), body)
    throw new ApiError('未知的会话操作。', { code: 'INVALID_REQUEST', status: 400 })
  }

  async folderAction(action, body) {
    const id = typeof body?.id === 'string' ? body.id : ''
    if (action === 'create') {
      const folder = await this.store.createFolder(body?.name)
      if (folder === undefined) throw new ApiError('文件夹名称不能为空。', { code: 'INVALID_NAME', status: 400 })
      return { folder, ...this.organizationSnapshot() }
    }
    if (action === 'rename') {
      if (!this.store.listFolders().some(folder => folder.id === id)) {
        throw new ApiError('文件夹不存在。', { code: 'NOT_FOUND', status: 404 })
      }
      const folder = await this.store.renameFolder(id, body?.name)
      if (folder === undefined) throw new ApiError('文件夹名称不能为空。', { code: 'INVALID_NAME', status: 400 })
      return { folder, ...this.organizationSnapshot() }
    }
    if (action === 'delete') {
      const removed = await this.store.deleteFolder(id)
      if (removed === undefined) throw new ApiError('文件夹不存在。', { code: 'NOT_FOUND', status: 404 })
      return { moved: removed.moved, ...this.organizationSnapshot() }
    }
    if (action === 'collapse') {
      const folder = await this.store.setFolderCollapsed(id, body?.collapsed === true)
      if (folder === undefined) throw new ApiError('文件夹不存在。', { code: 'NOT_FOUND', status: 404 })
      return { folder, ...this.organizationSnapshot() }
    }
    throw new ApiError('未知的文件夹操作。', { code: 'INVALID_REQUEST', status: 400 })
  }

  async updateSettings(request) {
    const body = await readJson(request)
    const settings = await this.store.updateSettings(sanitizeSettings(body))
    return { settings, auth: await this.auth() }
  }

  /**
   * One non-streaming Host completion for memory work (summary, extraction,
   * import structuring). It uses the same credentials and transport as chat but
   * an independent abort timer, so a client disconnect never cancels it.
   */
  async generateMemoryText({ system, messages, timeoutMs = this.config.memoryTimeoutMs, signal }) {
    const settings = this.store.getSettings()
    const auth = await resolveAuth(this.ctx, { ...settings, baseURL: this.config.baseURL })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const signals = [this.memoryAbort.signal, controller.signal]
    if (signal) signals.push(signal)
    const requestSignal = AbortSignal.any(signals)
    try {
      requestSignal.throwIfAborted()
      let reply = { id: 'memory', role: 'assistant', status: 'streaming', blocks: [], prefix: true }
      const blockIndexes = new Map()
      for await (const event of streamMessage({
        baseURL: this.config.baseURL,
        auth,
        body: {
          model: CHAT_MODEL,
          system,
          messages,
          thinking: { type: 'disabled' },
        },
        signal: requestSignal,
      })) {
        if (event.type === 'error') {
          throw new ApiError(
            typeof event.error?.message === 'string' ? event.error.message : 'DeepSeek 未能完成记忆整理。',
            { code: 'STREAM_ERROR', kind: 'stream' },
          )
        }
        reply = applyEvent(reply, event, Date.now(), blockIndexes)
      }
      return getReplyText(settleReply(reply, 'done', Date.now())).trim()
    } finally {
      clearTimeout(timer)
    }
  }

  /** Normalized source metadata for the future history-import integration. */
  memorySessionSource(body) {
    const source = body?.source
    if (source === null || typeof source !== 'object') return undefined
    return {
      type: 'conversation',
      conversationId: typeof source.conversationId === 'string' ? source.conversationId : null,
      label: typeof source.label === 'string' ? source.label : null,
    }
  }

  /**
   * Long-term memory operations. The store is local; only `summary.refresh`,
   * `assist` and `extract.session` call DeepSeek, and each of those is an
   * explicit user action except summary refresh, which is only requested for a
   * stale summary.
   */
  async memoryRoute(request) {
    const body = await readJson(request)
    const action = typeof body?.action === 'string' ? body.action : ''
    const locale = body?.locale === 'en' ? 'en' : 'zh'
    if (action === 'get') return this.memoryStore.snapshot()
    if (action === 'settings') {
      const patch = {}
      if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled
      if (typeof body?.autoExtract === 'boolean') patch.autoExtract = body.autoExtract
      await this.memoryStore.updateSettings(patch)
      return this.memoryStore.snapshot()
    }
    if (action === 'add') {
      const result = await this.memoryStore.add({
        content: body?.content,
        category: body?.category,
        origin: 'manual',
        source: { type: 'manual' },
      })
      if (result.status === 'invalid') throw new ApiError('记忆内容不能为空。', { code: 'INVALID_CONTENT', status: 400 })
      if (result.status === 'limit') {
        throw new ApiError(`记忆数量已达上限（${result.limit} 条）。`, { code: 'MEMORY_LIMIT', status: 409 })
      }
      return { ...this.memoryStore.snapshot(), result }
    }
    if (action === 'update') {
      const id = typeof body?.id === 'string' ? body.id : ''
      if (id === '') throw new ApiError('缺少记忆 id。', { code: 'INVALID_REQUEST', status: 400 })
      const result = await this.memoryStore.update(id, { content: body?.content, category: body?.category })
      if (result.status === 'not-found') throw new ApiError('记忆不存在。', { code: 'NOT_FOUND', status: 404 })
      if (result.status === 'invalid') throw new ApiError('记忆内容不能为空。', { code: 'INVALID_CONTENT', status: 400 })
      return { ...this.memoryStore.snapshot(), result }
    }
    if (action === 'delete') {
      const id = typeof body?.id === 'string' ? body.id : ''
      const deleted = await this.memoryStore.remove(id)
      if (!deleted) throw new ApiError('记忆不存在。', { code: 'NOT_FOUND', status: 404 })
      return { ...this.memoryStore.snapshot(), result: { status: 'deleted', id } }
    }
    if (action === 'clear') {
      const cleared = await this.memoryStore.clear()
      return { ...this.memoryStore.snapshot(), result: { cleared } }
    }
    if (action === 'preview') {
      return this.memoryStore.previewEntries(Array.isArray(body?.entries) ? body.entries : [])
    }
    if (action === 'import') {
      const platform = ['chatgpt', 'claude', 'gemini', 'other'].includes(body?.platform) ? body.platform : null
      const entries = Array.isArray(body?.entries) ? body.entries : []
      // Imported-chat extraction passes a conversation source so the resulting
      // memories are labelled as coming from a conversation instead of from a
      // foreign-AI export. Other callers keep the platform-based behaviour.
      const conversationSource = this.memorySessionSource(body)
      const source = conversationSource ?? { type: 'import', platform }
      const result = await this.memoryStore.absorb(entries, {
        origin: conversationSource === undefined ? 'import' : 'conversation',
        source,
      })
      return { ...this.memoryStore.snapshot(), result }
    }
    if (action === 'summary.refresh') {
      try {
        await this.memory.refreshSummary(locale)
      } catch (error) {
        throw new ApiError(`记忆概述生成失败：${errorMessage(error)}`, { code: 'SUMMARY_FAILED', status: 502 })
      }
      return this.memoryStore.snapshot()
    }
    if (action === 'ask') {
      const result = await this.memory.ask({ text: typeof body?.text === 'string' ? body.text : '', locale })
      return { ...this.memoryStore.snapshot(), ...result }
    }
    if (action === 'confirm') {
      const result = await this.memory.confirm({
        id: typeof body?.id === 'string' ? body.id : '',
        accept: body?.accept === true,
        locale,
      })
      return { ...this.memoryStore.snapshot(), ...result }
    }
    if (action === 'assist') {
      if (body?.consent !== true) {
        throw new ApiError('需要先确认再将文本发送到 DeepSeek API。', { code: 'CONSENT_REQUIRED', status: 400 })
      }
      const text = typeof body?.text === 'string' ? body.text : ''
      if (text.trim() === '') throw new ApiError('没有可整理的内容。', { code: 'INVALID_REQUEST', status: 400 })
      try {
        return await this.memory.assistImport(text, locale)
      } catch (error) {
        if (error instanceof ApiError && error.code === 'AUTH_REQUIRED') {
          throw new ApiError('当前没有可用的 DeepSeek 凭证，无法使用 AI 整理。', {
            code: 'AI_UNAVAILABLE', status: 503,
          })
        }
        throw new ApiError(`AI 整理失败：${errorMessage(error)}`, { code: 'ASSIST_FAILED', status: 502 })
      }
    }
    if (action === 'extract.session') {
      // Reserved interface for the DeepSeek chat-history import branch: analyze
      // a supplied session, then merge only the accepted candidates.
      const messages = Array.isArray(body?.messages) ? body.messages.slice(0, 500) : []
      if (messages.length === 0) throw new ApiError('没有可分析的会话消息。', { code: 'INVALID_REQUEST', status: 400 })
      const result = await this.memory.extractFromMessages({
        messages,
        title: typeof body?.title === 'string' ? body.title : '',
        locale,
        save: body?.save === true,
        source: this.memorySessionSource(body),
      })
      return { ...this.memoryStore.snapshot(), ...result }
    }
    if (action === 'extract.imported') {
      // Analyze conversations that came from a chat-history import. The browser
      // selects them and confirms the extra model calls first; this action only
      // returns preview candidates and never saves a memory on its own. A failed
      // conversation is reported in `failed` and never touches the imported chat.
      if (body?.consent !== true) {
        throw new ApiError('需要先确认再将会话内容发送到 DeepSeek API。', { code: 'CONSENT_REQUIRED', status: 400 })
      }
      const requested = []
      for (const id of Array.isArray(body?.conversationIds) ? body.conversationIds : []) {
        if (typeof id !== 'string' || id === '' || requested.includes(id)) continue
        requested.push(id)
      }
      if (requested.length === 0) throw new ApiError('没有选择要分析的会话。', { code: 'INVALID_REQUEST', status: 400 })
      // The browser enforces the same cap and never sends more, but a second
      // client must still be told exactly which selected chats were left out
      // instead of silently analyzing fewer than the consent promised.
      const ids = requested.slice(0, IMPORT_MEMORY_MAX_SESSIONS)
      const overLimit = requested.slice(IMPORT_MEMORY_MAX_SESSIONS)
      const reanalyze = body?.reanalyze === true
      const analyzed = []
      const skipped = overLimit.map(id => ({ id, reason: 'over-limit' }))
      const failed = []
      const candidates = []
      for (const id of ids) {
        const conversation = this.store.getConversation(id)
        if (conversation === undefined) {
          skipped.push({ id, reason: 'missing' })
          continue
        }
        if (conversation.source === null || typeof conversation.source !== 'object') {
          skipped.push({ id, reason: 'not-imported' })
          continue
        }
        if (!reanalyze && typeof conversation.source.memoryExtractedAt === 'number') {
          skipped.push({ id, reason: 'already-extracted' })
          continue
        }
        if (this.memoryExtractions.has(id)) {
          // Another request already reserved this conversation; running it a
          // second time would double the model cost for the same history.
          skipped.push({ id, reason: 'in-flight' })
          continue
        }
        this.memoryExtractions.add(id)
        try {
          const result = await this.memory.extractFromMessages({
            messages: this.store.presentPath(conversation),
            title: conversation.title,
            locale,
            save: false,
            source: {
              type: 'conversation',
              conversationId: conversation.source.id,
              label: conversation.title,
            },
          })
          if (result.analyzed === false) {
            // No usable transcript: no request was made, so the conversation
            // must stay eligible for a later attempt.
            skipped.push({ id, reason: 'empty' })
            continue
          }
          analyzed.push(id)
          candidates.push(...result.candidates)
        } catch (error) {
          failed.push({ id, reason: errorMessage(error) })
        } finally {
          this.memoryExtractions.delete(id)
        }
      }
      // Several conversations often mention the same fact; dedupe inside the
      // batch before the browser shows one row per candidate.
      const unique = []
      const seen = new Set()
      for (const candidate of candidates) {
        const key = normalizeMemoryContent(candidate.content)
        if (key === '' || seen.has(key)) continue
        seen.add(key)
        unique.push({ content: candidate.content, category: candidate.category })
      }
      const preview = this.memoryStore.previewEntries(unique)
      if (analyzed.length > 0) await this.store.markMemoryExtracted(analyzed)
      return {
        analyzed: analyzed.length,
        analyzedIds: analyzed,
        skipped,
        failed,
        entries: preview.entries,
        limits: preview.limits,
      }
    }
    throw new ApiError('未知的记忆操作。', { code: 'INVALID_REQUEST', status: 400 })
  }

  async updateKey(request) {
    const body = await readJson(request)
    const credentials = this.ctx.get?.('credentials') ?? this.ctx.credentials
    if (credentials === undefined || typeof credentials.set !== 'function') {
      throw new ApiError('此 DSH 配置没有凭证存储，无法保存 API Key。请设置 DEEPSEEK_API_KEY 环境变量。', {
        code: 'CREDENTIAL_STORE_UNAVAILABLE', status: 501,
      })
    }
    if (body?.clear === true) {
      await credentials.unset('DEEPSEEK_CHAT_API_KEY')
      return { auth: await this.auth() }
    }
    const key = typeof body?.key === 'string' ? body.key.trim() : ''
    if (key.length < 8 || key.length > 512 || /\s/.test(key)) {
      throw new ApiError('API Key 格式无效。', { code: 'INVALID_KEY', status: 400 })
    }
    await credentials.set('DEEPSEEK_CHAT_API_KEY', key)
    return { auth: await this.auth() }
  }

  /**
   * Draft one Agent-ready task brief from a finished conversation. The reply is
   * advisory: any failure still returns the deterministic local brief.
   */
  async handoffBrief(request) {
    const body = await readJson(request)
    const id = typeof body?.conversationId === 'string' ? body.conversationId : ''
    const conversation = this.store.getConversation(id)
    if (conversation === undefined) throw new ApiError('会话不存在。', { code: 'NOT_FOUND', status: 404 })
    const locale = body?.locale === 'en' ? 'en' : 'zh'
    const instruction = typeof body?.instruction === 'string' ? body.instruction.slice(0, 4000) : ''
    const fallback = () => fallbackHandoffBrief(conversation.messages, { locale })
    const built = buildHandoffRequest(conversation.messages, { locale, instruction })
    if (built === null) return { brief: fallback(), generated: false }
    const settings = this.store.getSettings()
    let auth
    try {
      auth = await resolveAuth(this.ctx, { ...settings, baseURL: this.config.baseURL })
    } catch (error) {
      return { brief: fallback(), generated: false, warning: error instanceof Error ? error.message : String(error) }
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.config.handoffTimeoutMs)
    try {
      let reply = { id: 'handoff', role: 'assistant', status: 'streaming', blocks: [], prefix: true }
      const blockIndexes = new Map()
      for await (const event of streamMessage({
        baseURL: this.config.baseURL,
        auth,
        body: {
          model: CHAT_MODEL,
          system: built.system,
          messages: built.messages,
          thinking: { type: 'disabled' },
        },
        signal: controller.signal,
      })) {
        if (event.type === 'error') {
          throw new ApiError(
            typeof event.error?.message === 'string' ? event.error.message : 'DeepSeek 未能生成任务说明。',
            { code: 'STREAM_ERROR', kind: 'stream' },
          )
        }
        reply = applyEvent(reply, event, Date.now(), blockIndexes)
      }
      const text = getReplyText(settleReply(reply, 'done', Date.now())).trim()
      if (text === '') return { brief: fallback(), generated: false }
      return { brief: text, generated: true }
    } catch (error) {
      this.logger.warn?.('deepseek-chat: handoff draft failed', error instanceof Error ? error.message : error)
      return { brief: fallback(), generated: false, warning: error instanceof Error ? error.message : String(error) }
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Create one ordinary Agent Session in a Workspace and admit the brief as its
   * first prompt, so Agent mode opens on the task already running.
   */
  async handoffSend(request) {
    const body = await readJson(request)
    const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : ''
    if (prompt === '') throw new ApiError('任务说明为空。', { code: 'EMPTY_MESSAGE', status: 400 })
    if (prompt.length > 60_000) throw new ApiError('任务说明过长。', { code: 'MESSAGE_TOO_LONG', status: 413 })
    const controller = this.hostService('sessionController')
    if (controller === undefined) {
      throw new ApiError('当前 DSH 版本没有可用的会话服务，无法创建 Agent 会话。', {
        code: 'HANDOFF_UNAVAILABLE', status: 501,
      })
    }
    const workspaceId = typeof body?.workspaceId === 'string' && body.workspaceId !== '' ? body.workspaceId : undefined
    if (workspaceId !== undefined && this.listWorkspaces().every(workspace => workspace.id !== workspaceId)) {
      throw new ApiError('工作区不存在。', { code: 'NOT_FOUND', status: 404 })
    }
    let created
    try {
      created = await controller.create(workspaceId === undefined ? {} : { workspaceId })
    } catch (error) {
      throw new ApiError(`无法创建 Agent 会话：${error instanceof Error ? error.message : String(error)}`, {
        code: 'HANDOFF_CREATE_FAILED', status: 502,
      })
    }
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new ApiError('会话服务未返回会话 id。', { code: 'HANDOFF_CREATE_FAILED', status: 502 })
    }
    const title = typeof body?.title === 'string' ? body.title.replace(/\s+/g, ' ').trim().slice(0, 80) : ''
    if (title !== '') {
      try {
        await controller.rename({ sessionId, title })
      } catch (error) {
        this.logger.warn?.('deepseek-chat: could not rename the handed-off session', error instanceof Error ? error.message : error)
      }
    }
    const requestId = typeof body?.requestId === 'string' && body.requestId !== '' ? body.requestId : randomUUID()
    const timeZone = typeof body?.timeZone === 'string' && body.timeZone !== '' ? body.timeZone : undefined
    try {
      await controller.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
        ...(timeZone === undefined ? {} : { clientTimeZone: timeZone }),
      }, AbortSignal.timeout(this.config.handoffTimeoutMs))
    } catch (error) {
      // The Session exists, so report it instead of leaving an orphan: the
      // browser opens it and tells the user to paste the brief again.
      return {
        sessionId,
        workspaceId: workspaceId ?? null,
        warning: error instanceof Error ? error.message : String(error),
      }
    }
    return { sessionId, workspaceId: workspaceId ?? null }
  }

  /**
   * Copy one document attachment into the conversation's workspace. Chat's
   * ordinary upload goes to the remote Files API, which Agent tools cannot read,
   * so document mode writes the same bytes locally before the task starts.
   */
  async artifactUpload(request) {
    const url = new URL(request.url, 'http://localhost')
    const conversationId = url.searchParams.get('conversationId') ?? ''
    const conversation = this.requireConversation(conversationId)
    const name = decodeURIComponent(request.headers.get('x-file-name') ?? '')
    if (name.trim() === '') throw new ApiError('缺少文件名。', { code: 'INVALID_REQUEST', status: 400 })
    if (!DOCUMENT_EXTENSIONS.has(fileExtension(name))) {
      throw new ApiError('文档编辑只支持 Word、Excel、PowerPoint、PDF 与文本文件。', {
        code: 'UNSUPPORTED_FILE', status: 415,
      })
    }
    const declared = Number(request.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > this.config.maxUploadBytes) {
      throw new ApiError(`文件超过 ${Math.round(this.config.maxUploadBytes / 1024 / 1024)} MB 上限。`, {
        code: 'FILE_TOO_LARGE', status: 413,
      })
    }
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.length === 0) throw new ApiError('文件为空。', { code: 'INVALID_REQUEST', status: 400 })
    if (bytes.length > this.config.maxUploadBytes) {
      throw new ApiError(`文件超过 ${Math.round(this.config.maxUploadBytes / 1024 / 1024)} MB 上限。`, {
        code: 'FILE_TOO_LARGE', status: 413,
      })
    }
    const root = await this.artifacts.taskRootFor(conversationId, conversation.title)
    const file = await saveUpload(root, name, bytes)
    return { file }
  }

  /**
   * Image response for a workspace document, rendered through official Office Kit.
   *
   * `page` selects the first page and `count` asks for one framed batch of
   * consecutive pages (one conversion for the whole run); without `count` the
   * response stays one PNG. `dpi` is clamped, and spreadsheets always return the
   * first worksheet area as a single image.
   */
  async artifactPreview(request) {
    let fileHeaders = {}
    try {
      await this.ready()
      const url = new URL(request.url, 'http://localhost')
      const conversationId = url.searchParams.get('conversationId') ?? ''
      this.requireConversation(conversationId)
      const requested = url.searchParams.get('file') ?? ''
      const extension = fileExtension(requested)
      if (!PREVIEW_EXTENSIONS.has(extension)) return this.plainResponse('unsupported document type', 415)
      const { absolute, relPath } = await this.artifactPath(conversationId, requested)
      const info = await stat(absolute)
      if (!info.isFile()) return this.plainResponse('not found', 404)
      const root = await this.artifacts.existingTaskRoot(conversationId)
      const meta = root === undefined ? {} : await readMeta(root)
      fileHeaders = previewFileHeaders(
        typeof meta.sessionId === 'string' ? meta.sessionId : '', absolute,
      )
      const officeKit = this.hostService('officeKit')
      if (officeKit === undefined || typeof officeKit.renderImages !== 'function') {
        return this.plainResponse('preview unavailable', 501, fileHeaders)
      }
      const sheet = extension === 'xlsx' || extension === 'xls'
      const from = Math.max(1, Math.floor(Number(url.searchParams.get('page') ?? '1')) || 1)
      const framed = url.searchParams.has('count')
      const requestedCount = Math.floor(Number(url.searchParams.get('count') ?? '1'))
      const count = sheet
        ? 1
        : Math.min(PREVIEW_PAGE_LIMIT, Math.max(1, Number.isFinite(requestedCount) ? requestedCount : 1))
      const requestedDpi = Math.floor(Number(url.searchParams.get('dpi') ?? ''))
      const dpi = Number.isFinite(requestedDpi) && requestedDpi > 0
        ? Math.min(PREVIEW_MAX_DPI, Math.max(PREVIEW_MIN_DPI, requestedDpi))
        : PREVIEW_DEFAULT_DPI
      // A worksheet area is not paginated; keep its raster small enough for wide grids.
      const renderDpi = sheet ? Math.min(dpi, PREVIEW_DEFAULT_DPI) : dpi
      const version = `${info.size}:${info.mtimeMs}`
      const render = imageCount => officeKit.renderImages({
        extension,
        source: {
          key: `deepseek-chat:${conversationId}:${relPath}`,
          version,
          bytes: info.size,
          read: async (_signal, maxBytes) => {
            if (info.size > maxBytes) throw new Error('document exceeds the preview byte limit')
            return { bytes: new Uint8Array(await readFile(absolute)), version }
          },
        },
        ...(sheet ? {} : { pages: Array.from({ length: imageCount }, (_value, index) => from + index) }),
        dpi: renderDpi,
        maxImages: imageCount,
        maxPixels: PREVIEW_MAX_PIXELS,
        maxDimension: PREVIEW_MAX_DIMENSION,
        maxBytes: PREVIEW_MAX_BYTES,
      })
      let result
      try {
        result = await render(count)
      } catch (error) {
        // A run that reaches past the last page is refused as a whole; the first
        // page alone still renders, and the client learns the real page count.
        if (count === 1) throw error
        result = await render(1)
      }
      if (!Array.isArray(result?.images) || result.images.length === 0) {
        return this.plainResponse('no preview image', 500, fileHeaders)
      }
      const pageCount = sheet ? 1 : Math.max(1, Number(result.pageCount) || 1)
      const headers = {
        'x-page-count': String(pageCount),
        'x-missing-fonts': encodeURIComponent((result.missingFonts ?? []).join(', ')),
        'x-render-dpi': String(result.dpi ?? renderDpi),
        ...fileHeaders,
      }
      if (framed) {
        const body = encodePreviewBatch(result.images)
        return new Response(body, {
          status: 200,
          headers: {
            'content-type': 'application/x-dsc-preview-pages',
            'content-length': String(body.byteLength),
            'cache-control': 'no-store',
            ...headers,
          },
        })
      }
      const image = result.images[0]
      return new Response(image.png, {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'content-length': String(image.png.byteLength),
          'cache-control': 'no-store',
          ...headers,
        },
      })
    } catch (error) {
      this.logger.warn?.('deepseek-chat: document preview failed', errorMessage(error))
      return this.plainResponse(
        'preview failed',
        error instanceof ApiError && error.status === 404 ? 404 : 422,
        fileHeaders,
      )
    }
  }

  /** The document bytes themselves: a download, never a page the browser runs. */
  async artifactFile(request) {
    try {
      await this.ready()
      const url = new URL(request.url, 'http://localhost')
      const conversationId = url.searchParams.get('conversationId') ?? ''
      this.requireConversation(conversationId)
      const { absolute } = await this.artifactPath(conversationId, url.searchParams.get('file') ?? '')
      const info = await stat(absolute)
      if (!info.isFile()) return this.plainResponse('not found', 404)
      const bytes = await readFile(absolute)
      const name = path.basename(absolute)
      const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
      return new Response(bytes, {
        status: 200,
        headers: {
          'content-type': fileMime(name),
          'content-length': String(bytes.length),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'content-disposition': `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`,
        },
      })
    } catch (error) {
      this.logger.warn?.('deepseek-chat: document download failed', errorMessage(error))
      return this.plainResponse('not found', 404)
    }
  }

  /** Hand one workspace document to the desktop's default application. */
  async artifactOpen(request) {
    const body = await readJson(request)
    const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : ''
    this.requireConversation(conversationId)
    const controller = this.hostService('sessionController')
    if (controller === undefined || typeof controller.openWorkspacePath !== 'function') {
      throw new ApiError('当前环境无法用系统应用打开文件。', { code: 'OPEN_UNAVAILABLE', status: 501 })
    }
    const { absolute } = await this.artifactPath(conversationId, typeof body?.file === 'string' ? body.file : '')
    const info = await stat(absolute)
    if (!info.isFile()) throw new ApiError('文件不存在。', { code: 'NOT_FOUND', status: 404 })
    await controller.openWorkspacePath({ path: absolute }, AbortSignal.timeout(15_000))
    return { opened: true }
  }

  /** Answer one pending Documents approval from its Chat card. */
  async artifactApproval(request) {
    const body = await readJson(request)
    const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : ''
    this.requireConversation(conversationId)
    const key = typeof body?.key === 'string' ? body.key : ''
    const outcome = body?.outcome === 'allowed-once'
      ? 'allowed-once'
      : body?.outcome === 'rejected' ? 'rejected' : ''
    if (outcome === '') throw new ApiError('无效的授权结果。', { code: 'INVALID_REQUEST', status: 400 })
    const entry = pendingApprovalByKey(key)
    if (entry === undefined || entry.conversationId !== conversationId) {
      throw new ApiError('该授权请求已经结束。', { code: 'NOT_FOUND', status: 404 })
    }
    answerApproval(key, outcome)
    return { answered: true }
  }

  /** Send one supplementary requirement into a running Documents turn. */
  async artifactSteer(request) {
    const body = await readJson(request)
    const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : ''
    this.requireConversation(conversationId)
    const text = typeof body?.text === 'string' ? body.text.trim() : ''
    if (text === '') throw new ApiError('补充要求为空。', { code: 'EMPTY_MESSAGE', status: 400 })
    if (text.length > 4000) throw new ApiError('补充要求过长。', { code: 'MESSAGE_TOO_LONG', status: 413 })
    const result = await this.artifacts.steer(conversationId, text)
    return { sent: true, sessionId: result.sessionId }
  }

  /**
   * The Chat document task of one Documents Agent Session, for the Session panel.
   *
   * The Client asks only for the Session it is showing, and the Host answers
   * only for a conversation workspace that records that Session: any other
   * Session, including the reader's own work, carries no task here. The
   * response is deliberately small — the task's title, panel status, and the
   * names of its produced files.
   */
  async artifactActivity(request) {
    const url = new URL(request.url, 'http://localhost')
    const sessionId = url.searchParams.get('sessionId') ?? ''
    const root = await this.artifacts.taskRootBySession(sessionId)
    if (root === undefined) return { task: null }
    const meta = await readMeta(root)
    // A cached folder may have been removed or re-pointed since discovery.
    if (meta.sessionId !== sessionId) return { task: null }
    const files = await listDocuments(root)
    return {
      task: {
        sessionId,
        conversationId: typeof meta.conversationId === 'string' ? meta.conversationId : null,
        title: taskTitleOf(meta, path.basename(root)),
        status: activityStatusOf(meta, { approvalPending: pendingApprovalFor(sessionId) !== undefined }),
        updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : null,
        files: files.map(file => ({
          name: file.name,
          relPath: file.relPath,
          kind: file.kind,
          bytes: file.bytes,
          updatedAt: file.updatedAt,
        })),
      },
    }
  }

  plainResponse(body, status, extraHeaders = {}) {
    return new Response(body, {
      status,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        ...extraHeaders,
      },
    })
  }

  /**
   * Resolve one workspace-relative document for a binary route, also refusing a
   * symbolic link that points outside the conversation workspace.
   */
  async artifactPath(conversationId, relPath) {
    this.requireConversation(conversationId)
    const root = await this.artifacts.existingTaskRoot(conversationId)
    if (root === undefined) throw new ApiError('文件不存在。', { code: 'NOT_FOUND', status: 404 })
    const resolved = resolveInside(root, relPath)
    const [realRoot, realFile] = await Promise.all([realpath(root), realpath(resolved.absolute)])
    if (realFile !== realRoot && !realFile.startsWith(`${realRoot}${path.sep}`)) {
      throw new ApiError('文件路径无效。', { code: 'INVALID_PATH', status: 400 })
    }
    return resolved
  }

  async upload(request) {
    const declared = Number(request.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > this.config.maxUploadBytes) {
      throw new ApiError(`文件超过 ${Math.round(this.config.maxUploadBytes / 1024 / 1024)} MB 上限。`, {
        code: 'FILE_TOO_LARGE', status: 413,
      })
    }
    const name = decodeURIComponent(request.headers.get('x-file-name') ?? '')
    const mimeType = request.headers.get('x-file-mime') ?? ''
    if (name.trim() === '') throw new ApiError('缺少文件名。', { code: 'INVALID_REQUEST', status: 400 })
    const purpose = uploadPurpose(name, mimeType)
    const purposeLimit = purpose === 'user_data' ? 32 * 1024 * 1024 : this.config.maxUploadBytes
    const bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.length === 0) throw new ApiError('文件为空。', { code: 'INVALID_REQUEST', status: 400 })
    if (bytes.length > purposeLimit) {
      throw new ApiError(`该文件类型最大允许 ${Math.round(purposeLimit / 1024 / 1024)} MB。`, {
        code: 'FILE_TOO_LARGE', status: 413,
      })
    }
    const settings = this.store.getSettings()
    const auth = await resolveAuth(this.ctx, { ...settings, baseURL: this.config.baseURL })
    const file = await uploadFile({
      baseURL: this.config.baseURL,
      auth,
      name,
      mimeType,
      bytes,
      signal: request.signal,
    })
    return {
      file: {
        ...file,
        isImage: isImageFile(name, mimeType) && purpose === null,
      },
    }
  }

  /**
   * Validate one recording locally, then recognize it.
   *
   * With a Chat API key the recording goes straight to DeepSeek's ASR endpoint.
   * Without one, the official Host speech service is used when it is mounted
   * and ready, which covers DeepSeek account sign-in and a prepared local
   * model. Neither path retries or hands the same recording to a second
   * provider, because recognition is billed by audio duration.
   *
   * The audio lives only for this request: it is neither stored nor logged.
   */
  async recognizeSpeech(request) {
    const declared = Number(request.headers.get('content-length') ?? '0')
    if (Number.isFinite(declared) && declared > ASR_MAX_BYTES) {
      throw new ApiError('录音超过 8 MiB，无法识别。', { code: 'ASR_INVALID_AUDIO', status: 413 })
    }
    const audio = new Uint8Array(await request.arrayBuffer())
    if (audio.byteLength === 0) throw new ApiError('没有收到录音。', { code: 'ASR_INVALID_AUDIO', status: 400 })
    if (audio.byteLength > ASR_MAX_BYTES) {
      throw new ApiError('录音超过 8 MiB，无法识别。', { code: 'ASR_INVALID_AUDIO', status: 413 })
    }
    let seconds
    try {
      seconds = validateAsrWave(audio)
    } catch (error) {
      throw new ApiError(error instanceof Error ? error.message : String(error), {
        code: 'ASR_INVALID_AUDIO', status: 400, cause: error,
      })
    }
    const controller = new AbortController()
    const forwardAbort = () => controller.abort()
    request.signal.addEventListener('abort', forwardAbort, { once: true })
    this.asrAbort.signal.addEventListener('abort', forwardAbort, { once: true })
    if (request.signal.aborted || this.asrAbort.signal.aborted) forwardAbort()
    try {
      const official = this.hostService('speechToText')
      if (official !== undefined && !(await asrKeyConfigured(this.ctx)) && officialSpeechReady(official)) {
        const result = await transcribeWithOfficialSpeech({
          service: official,
          audio,
          signal: controller.signal,
          timeoutMs: this.config.asrTimeoutMs,
        })
        return { ...result, audioSeconds: seconds }
      }
      const key = await resolveAsrKey(this.ctx)
      const result = await transcribeAsr({
        audio,
        key,
        signal: controller.signal,
        timeoutMs: this.config.asrTimeoutMs,
      })
      return { ...result, audioSeconds: seconds }
    } finally {
      request.signal.removeEventListener('abort', forwardAbort)
      this.asrAbort.signal.removeEventListener('abort', forwardAbort)
    }
  }

  /** Hold the conversation from credential lookup through the final disk write. */
  turns(visibleId) {
    return Array.from(this.active, ([id, turn]) => ({
      id, jobId: turn.jobId, queued: !turn.executing,
      ...(id === visibleId && turn.reply
        ? { message: this.store.presentMessage(this.requireConversation(id), turn.reply) }
        : {}),
    })).filter(turn => turn.jobId)
  }

  assertIdle(id) {
    if (this.active.has(id)) throw new ApiError('此会话正在生成回复。', { code: 'BUSY', status: 409 })
  }

  drainTurns() {
    clearTimeout(this.resumeTimer)
    while (!this.disposed && this.executing < 3 && this.waiting.length) {
      const delay = this.cooldownUntil - Date.now()
      if (delay > 0) {
        this.resumeTimer = setTimeout(() => this.drainTurns(), delay)
        return
      }
      const turn = this.waiting.shift()
      turn.executing = true
      this.executing++
      turn.wake()
    }
  }

  reserveTurn(id, requestSignal, jobId) {
    this.assertIdle(id)
    if (this.active.size >= 15) {
      throw new ApiError('生成队列已满，请稍后重试。', { code: 'RATE_LIMIT', status: 429 })
    }
    const controller = new AbortController()
    const turn = { controller, jobId, id }
    turn.ready = new Promise(resolve => { turn.wake = resolve })
    let finish
    const finished = new Promise(resolve => { finish = resolve })
    this.pending.add(finished)
    this.active.set(id, turn)
    this.waiting.push(turn)
    const onAbort = () => controller.abort()
    controller.signal.addEventListener('abort', () => {
      if (!turn.executing) {
        this.waiting = this.waiting.filter(item => item !== turn)
        turn.wake()
      }
    }, { once: true })
    // Only clients with an explicit cancellation handle can detach.
    if (!jobId) {
      if (requestSignal.aborted) onAbort()
      else requestSignal.addEventListener('abort', onAbort, { once: true })
    }
    turn.release = () => {
      requestSignal.removeEventListener('abort', onAbort)
      if (!this.active.delete(id)) return
      if (turn.executing) this.executing--
      this.pending.delete(finished)
      finish()
      this.drainTurns()
    }
    this.drainTurns()
    return turn
  }

  /**
   * One streaming entry point for every turn kind:
   * - `send` appends a new user/assistant turn to the active branch;
   * - `edit` turns an edited question into a new sibling branch and drops the
   *   old replies from the active path (they stay stored as versions);
   * - `regenerate` adds a new sibling answer under the same question;
   * - `continue` resumes the existing answer from its visible-text prefix.
   */
  async stream(request) {
    // Release the browser connection while waiting. Otherwise queued requests
    // can exhaust the origin connection pool and block the stop button.
    let acknowledge
    const queued = new Promise(resolve => { acknowledge = resolve })
    const result = this.executeTurn(request, acknowledge)
    const response = await Promise.race([result, queued])
    if (response) return response
    result.then(reply => reply.body?.cancel()).catch(error => this.logger.warn?.('queued turn', error))
    return new Response(JSON.stringify({ type: 'queued' }) + '\n', { status: 202, headers: NDJSON_HEADERS })
  }

  async executeTurn(request, acknowledge) {
    let turn
    try {
      await this.ready()
      const body = await readJson(request)
      if (this.disposed) throw new ApiError('Chat 插件已卸载。', { code: 'DISPOSED', status: 503 })
      const conversationId = typeof body?.conversationId === 'string' ? body.conversationId : ''
      const conversation = this.requireConversation(conversationId)
      const jobId = typeof body.jobId === 'string' && body.jobId.length <= 100 ? body.jobId : ''
      if (jobId && this.acceptedTurns.get(jobId) === conversationId) {
        throw new ApiError('此请求已接收。', { code: 'BUSY', status: 409 })
      }
      turn = this.reserveTurn(conversationId, request.signal, jobId)
      if (jobId && !turn.executing && body.detachQueue === true) acknowledge()
      await turn.ready
      if (turn.controller.signal.aborted) throw new ApiError('已停止生成。', { code: 'ABORTED', status: 499 })
      const abortController = turn.controller
      const mode = ['send', 'edit', 'regenerate', 'continue'].includes(body?.mode) ? body.mode : 'send'
      // Document mode is its own turn kind: the Agent Runtime does the work, so
      // Chat neither needs the DeepSeek Files API nor its own model request.
      const artifactMode = body?.artifact === true && mode === 'send'
      const targetId = typeof body?.targetMessageId === 'string' ? body.targetMessageId : ''
      const settings = this.store.getSettings()
      const auth = artifactMode
        ? null
        : await resolveTurnAuth(this.ctx, { ...settings, baseURL: this.config.baseURL }, abortController.signal)
      const locale = body?.locale === 'en' ? 'en' : 'zh'
      const reminder = createLatestReminder({ locale })
      // An explicit request model is validated against the real catalog. When a
      // client omits it (older browser half), the conversation preference wins.
      const preference = this.modelConfig.resolve(conversationId)
      const requestedModel = body?.model === undefined || body?.model === null || body?.model === ''
        ? preference.model
        : resolveModelId(body.model)
      if (requestedModel === null) {
        throw new ApiError(`不支持的模型：${String(body?.model).slice(0, 80)}`, { code: 'INVALID_MODEL', status: 400 })
      }
      const model = requestedModel
      const effort = resolveEffort(body?.effort ?? preference.effort, model)
      const now = Date.now()
      let userMessageId = null
      let reply = null
      let requestMessages = null
      let requestTitle = false
      let continuation = false
      let memoryQuery = ''
      let saveTurn

      if (mode === 'continue') {
        const target = conversation.messages.find(message => message.id === targetId)
        if (target === undefined) throw new ApiError('要继续的消息不存在。', { code: 'NOT_FOUND', status: 404 })
        if (target.role !== 'assistant') {
          throw new ApiError('只能继续助手的回答。', { code: 'INVALID_REQUEST', status: 400 })
        }
        if (conversation.messages.at(-1)?.id !== target.id) {
          throw new ApiError('只能继续最后一条回答。', { code: 'INVALID_REQUEST', status: 400 })
        }
        if (!canContinueReply(target)) {
          throw new ApiError('这条回答没有可继续的正文，请选择重新生成。', { code: 'NOT_CONTINUABLE', status: 409 })
        }
        requestMessages = buildContinuationMessages(conversation.messages, target.id, { reminder })
        if (requestMessages === null) {
          throw new ApiError('这条回答没有可继续的正文，请选择重新生成。', { code: 'NOT_CONTINUABLE', status: 409 })
        }
        continuation = true
        reply = {
          ...target,
          status: 'streaming',
          updatedAt: now,
          error: undefined,
          // A continuation is a fresh request: record the model/effort that
          // actually handles it so the message footer never disagrees with the
          // request after the user switches models mid-conversation.
          model,
          effort,
          continueCount: (target.continueCount ?? 0) + 1,
        }
        // Persist the resumed state before the request starts: a crash or reload
        // then presents it as stopped and keeps whatever text already exists.
        saveTurn = () => this.store.replaceMessage(conversationId, reply)
      } else {
        const text = typeof body?.text === 'string' ? body.text.trim() : ''
        memoryQuery = text
        const files = sanitizeFiles(body?.files)
        // A regeneration reuses the stored question, so it carries no new body.
        if (mode !== 'regenerate') {
          if (text.length > MAX_TEXT) throw new ApiError('消息过长。', { code: 'MESSAGE_TOO_LONG', status: 413 })
          if (text === '' && files.length === 0) throw new ApiError('消息为空。', { code: 'EMPTY_MESSAGE', status: 400 })
        }
        const thinking = body?.thinking === true
        const search = body?.search === true
        requestTitle = mode === 'send'
          && !conversation.messages.some(message => message.role === 'assistant')
          && conversation.titleAuto !== false
        reply = {
          id: randomUUID(),
          role: 'assistant',
          createdAt: now,
          updatedAt: now,
          model,
          effort,
          thinking,
          search,
          status: 'streaming',
          blocks: [],
          prefix: true,
        }
        let requestPath = conversation.messages
        if (mode === 'edit') {
          const index = requestPath.findIndex(message => message.id === targetId)
          const target = requestPath[index]
          if (target === undefined || target.role !== 'user') {
            throw new ApiError('只能编辑当前对话中的用户消息。', { code: 'INVALID_REQUEST', status: 400 })
          }
          // The edited question becomes a sibling of the original one, under the
          // same parent, so everything before it stays shared and the old answer
          // subtree stays stored but off the active path.
          const parentId = conversation.nodes[target.id]?.parentId ?? null
          const userMessage = { id: randomUUID(), role: 'user', content: text, files, createdAt: now }
          userMessageId = userMessage.id
          requestPath = [...requestPath.slice(0, index), userMessage]
          saveTurn = async () => {
            await this.store.createUserBranch(conversationId, userMessage, parentId)
            return this.store.createAssistantBranch(conversationId, reply, userMessage.id)
          }
        } else if (mode === 'regenerate') {
          const target = conversation.messages.find(message => message.id === targetId)
          if (target === undefined || target.role !== 'assistant') {
            throw new ApiError('只能重新生成当前对话中的回答。', { code: 'INVALID_REQUEST', status: 400 })
          }
          const parentId = conversation.nodes[target.id]?.parentId ?? null
          const parent = parentId === null ? undefined : conversation.nodes[parentId]
          if (parent === undefined || parent.message.role !== 'user') {
            throw new ApiError('这条回答没有对应的提问，无法重新生成。', { code: 'INVALID_REQUEST', status: 400 })
          }
          userMessageId = parentId
          memoryQuery = parent.message.content
          saveTurn = () => this.store.createAssistantBranch(conversationId, reply, parentId)
        } else {
          const userMessage = { id: randomUUID(), role: 'user', content: text, files, createdAt: now }
          userMessageId = userMessage.id
          requestPath = [...requestPath, userMessage]
          saveTurn = () => this.store.appendTurn(conversationId, userMessage, reply)
        }
        requestMessages = buildRequestMessages(requestPath, userMessageId, { reminder })
      }
      // New clients persist selections on create/change. A delayed queued
      // request must not overwrite a more recent choice.
      if (Array.isArray(body?.knowledgeBaseIds) && !body.selectionSaved) {
        await this.store.setKnowledgeBases(conversationId, this.knowledge.filterIds(body.knowledgeBaseIds))
      }
      // Validate the exact outgoing branch, including any replayed image, before
      // writing a new turn, switching a version, or resuming a stopped reply.
      if (!artifactMode && !findModel(model).capabilities.vision && requestMessages.some(message =>
        Array.isArray(message.content) && message.content.some(block => block.type === 'image')
      )) {
        throw new ApiError('DeepSeek V4 Pro 不支持图片输入，请改用 DeepSeek V4.1 Flash。', {
          code: 'UNSUPPORTED_INPUT', status: 400,
        })
      }
      // Local knowledge retrieval is Host-side and read-only. Only the matching
      // excerpts are added to this request; the folder itself is never handed to
      // the model or to an Agent tool.
      let knowledgeBlock = ''
      // A continuation clones the previous answer; its provenance belongs to the
      // earlier request, so this turn starts without one unless retrieval runs.
      if (continuation) delete reply.knowledge
      const knowledgeBaseIds = this.knowledge.filterIds(Array.isArray(body.knowledgeBaseIds)
        ? body.knowledgeBaseIds : conversation.knowledgeBaseIds)
      if (!artifactMode && knowledgeBaseIds.length > 0) {
        const baseNames = this.knowledge.basesFor(knowledgeBaseIds).map(base => base.name)
        try {
          const retrieved = await this.knowledge.retrieve({
            query: this.knowledgeQuery(mode, body, conversation),
            // A previous request for a whole unit must not expand a short follow-up.
            question: mode === 'continue' || mode === 'regenerate' ? undefined : String(body.text ?? '').slice(0, 4000),
            baseIds: knowledgeBaseIds,
            locale,
            signal: abortController.signal,
          })
          knowledgeBlock = retrieved.block
          // An empty block means there was no topic text to search (for example
          // an attachment-only turn); no provenance row should claim a search.
          if (retrieved.block !== '' || retrieved.sources.length > 0) {
            reply.knowledge = {
              empty: retrieved.sources.length === 0,
              partial: retrieved.partial === true,
              bases: baseNames,
              sources: retrieved.sources,
            }
          }
        } catch (error) {
          this.logger.warn?.('deepseek-chat: knowledge retrieval failed', errorMessage(error))
          knowledgeBlock = this.knowledge.failureBlock(locale)
          reply.knowledge = { empty: true, failed: true, bases: baseNames, sources: [] }
        }
      }
      const memoryBlock = artifactMode || continuation ? '' : this.memory.contextFor(memoryQuery, locale).block
      const systemPrompt = settings.systemPrompt.trim() === '' ? DEFAULT_SYSTEM_PROMPT : settings.systemPrompt
      const systemSections = [systemPrompt, memoryBlock, knowledgeBlock].filter(section => section !== '')
      const requestBody = artifactMode ? null : {
        model,
        system: systemSections.join('\n\n'),
        messages: requestMessages,
        // A resumed answer is a text continuation: reasoning is not replayed and
        // the prefix is only valid for a plain assistant turn.
        ...(continuation
          ? { thinking: { type: 'disabled' } }
          : thinkingParams(reply.thinking, reply.effort ?? effort)),
        tools: serverTools(continuation ? false : reply.search),
        safety_check: { level: 'high' },
        ...(requestTitle ? { title: { enabled: true } } : {}),
      }
      if (abortController.signal.aborted) throw new ApiError('已停止生成。', { code: 'ABORTED', status: 499, kind: 'aborted' })
      if (await saveTurn() === undefined) throw new ApiError('会话不存在。', { code: 'NOT_FOUND', status: 404 })
      turn.reply = reply
      if (jobId) {
        // A transport failure before the first frame is ambiguous. Remember
        // recent acknowledgements without retaining prompts or output.
        this.acceptedTurns.set(jobId, conversationId)
        if (this.acceptedTurns.size > 64) this.acceptedTurns.delete(this.acceptedTurns.keys().next().value)
      }
      if (artifactMode) {
        // The placeholder is already persisted; the Agent's progress and files
        // arrive as `artifact` frames on the same NDJSON transport, so the
        // browser's existing streaming, stop button and reload path keep working.
        const text = typeof body?.text === 'string' ? body.text.trim() : ''
        const stream = new ReadableStream({
          start: (streamController) => this.runArtifactStream({
            upstream: streamController,
            signal: abortController.signal,
            conversationId,
            conversation,
            userMessageId,
            reply,
            text,
            locale,
            title: conversation.title,
            abort: abortController,
          }).finally(() => turn.release()),
          cancel: () => {
            if (!jobId) abortController.abort()
          },
        })
        return new Response(stream, { status: 200, headers: NDJSON_HEADERS })
      }
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        abortController.abort()
      }, this.config.requestTimeoutMs)

      const stream = new ReadableStream({
        start: (streamController) => {
          return this.runStream({
            upstream: streamController,
            signal: abortController.signal,
            conversationId,
            conversation,
            userMessageId,
            reply,
            requestBody,
            auth,
            abort: abortController,
            isTimedOut: () => timedOut,
          }).finally(() => {
            clearTimeout(timer)
            turn.release()
            // Auto extraction runs after the reply is finished and outside the
            // response stream, so it can never delay or fail the chat itself.
            if (!this.disposed && !continuation && (mode === 'send' || mode === 'edit')) {
              this.queueMemoryExtraction(conversationId, locale)
            }
          })
        },
        cancel: () => {
          if (!jobId) abortController.abort()
        },
      })
      return new Response(stream, { status: 200, headers: NDJSON_HEADERS })
    } catch (error) {
      if (turn?.jobId) {
        this.rejectedTurns.set(turn.jobId, { jobId: turn.jobId, id: turn.id, error: errorPayload(error) })
        if (this.rejectedTurns.size > 64) this.rejectedTurns.delete(this.rejectedTurns.keys().next().value)
      }
      turn?.release()
      this.logger.warn?.('deepseek-chat: stream request failed', error instanceof Error ? error.message : error)
      return errorResponse(error)
    }
  }

  /**
   * Schedule one automatic extraction attempt after a completed turn. The task
   * is tracked so plugin disposal waits for it, but nothing awaits it on the
   * chat path: a failing or slow extraction is invisible to the conversation.
   */
  queueMemoryExtraction(conversationId, locale) {
    const signal = this.memoryStore.getAutoExtractionSignal()
    if (signal === null || this.disposed) return
    const run = (async () => {
      // Yield first so the response body can close before any extra request.
      await new Promise(resolve => setTimeout(resolve, 0))
      const conversation = this.store.getConversation(conversationId)
      if (conversation === undefined) return
      await this.memory.maybeExtractConversation({
        conversationId,
        messages: conversation.messages,
        locale,
        signal,
      })
    })().catch((error) => {
      this.logger.warn?.('deepseek-chat: memory extraction task failed', errorMessage(error))
    }).finally(() => {
      this.pending.delete(run)
    })
    this.pending.add(run)
  }

  async runStream({
    upstream, signal, conversationId, conversation, userMessageId, reply, requestBody, auth,
    abort, isTimedOut,
  }) {
    const encoder = new TextEncoder()
    let closed = false
    const send = (value) => {
      if (closed) return false
      try {
        upstream.enqueue(encoder.encode(`${JSON.stringify(value)}\n`))
        return true
      } catch {
        closed = true
        if (!this.active.get(conversationId)?.jobId) abort.abort()
        return false
      }
    }
    const heartbeat = setInterval(() => {
      send({ type: 'ping' })
    }, this.config.heartbeatMs)
    const turn = this.active.get(conversationId)
    const update = (next) => {
      reply = next
      if (turn) turn.reply = next
    }
    let checkpoint = Date.now()
    const persist = async () => {
      // A mid-flight write carries the write time so a reload can close an open
      // thinking block against it instead of against the reload clock.
      const snapshot = reply.status === 'streaming' ? { ...reply, updatedAt: Date.now() } : reply
      await this.store.replaceMessage(conversationId, snapshot).catch((error) => {
        this.logger.warn?.('deepseek-chat: failed to persist reply', error)
        if (snapshot.status === 'done') throw new ApiError('回答未能保存，请检查本地存储。', { code: 'SAVE_FAILED' })
      })
    }
    const latest = () => this.store.getConversation(conversationId) ?? conversation
    const outMessage = () => this.store.presentMessage(latest(), reply)
    let sawStop = false
    const blockIndexes = new Map()
    try {
      send({
        type: 'start',
        conversationId,
        userMessageId,
        assistantMessageId: reply.id,
        title: conversation.title,
        // The authoritative active path after this turn's branch was created.
        // The browser replaces its optimistic messages with it, so an edit or a
        // regeneration never leaves a stale answer in the visible context.
        messages: this.store.presentPath(latest()),
      })
      let titleSent = false
      signal.throwIfAborted()
      for await (const event of streamMessage({
        baseURL: this.config.baseURL,
        auth,
        body: requestBody,
        signal,
      })) {
        if (event.type === 'error') {
          throw new ApiError(
            typeof event.error?.message === 'string' ? event.error.message : 'DeepSeek 生成失败，请重试。',
            { code: 'STREAM_ERROR', kind: 'stream', status: 200 },
          )
        }
        if (event.type === 'message_stop') sawStop = true
        if (event.type === 'message_delta' && event.delta?.title) {
          const title = normalizeTitle(event.delta.title)
          if (title !== '' && !titleSent) {
            const changed = await this.store.applyAutoTitle(conversationId, title)
            if (changed) {
              titleSent = true
              send({ type: 'title', title })
            }
          }
        }
        update(applyEvent(reply, event, Date.now(), blockIndexes))
        send({ type: 'event', event })
        if (event.type === 'content_block_stop' || event.type === 'message_delta' || Date.now() - checkpoint >= 3000) {
          checkpoint = Date.now()
          void persist()
        }
      }
      if (!sawStop && reply.stopReason === undefined) {
        throw new ApiError('DeepSeek 连接提前结束，请重试。', { code: 'INTERRUPTED', kind: 'interrupted' })
      }
      update(settleReply(reply, 'done', Date.now()))
      await persist()
      send({
        type: 'done',
        message: outMessage(),
        conversation: this.store.summary(latest()),
      })
    } catch (error) {
      if (abort.signal.aborted) {
        if (isTimedOut()) {
          const payload = {
            message: '生成超时，请重试。',
            code: 'TIMEOUT',
            kind: 'timeout',
          }
          update(settleReply(reply, 'error', Date.now(), payload))
          await persist()
          send({ type: 'error', error: payload, message: outMessage() })
        } else {
          update(settleReply(reply, 'stopped', Date.now()))
          await persist()
          send({ type: 'aborted', message: outMessage() })
        }
      } else {
        const payload = errorPayload(error)
        // Back off new admissions only. Never replay a billable request.
        if (payload.code === 'RATE_LIMIT') this.cooldownUntil = Date.now() + 5000
        update(settleReply(reply, 'error', Date.now(), payload))
        await persist()
        send({ type: 'error', error: payload, message: outMessage() })
      }
    } finally {
      clearInterval(heartbeat)
      closed = true
      try {
        upstream.close()
      } catch {
        // The consumer may have gone away.
      }
    }
  }

  /**
   * Stream one document turn. Progress and files travel as `artifact` frames
   * carrying the whole block list, so the browser replaces its optimistic reply
   * without inventing a second event vocabulary.
   */
  async runArtifactStream({
    upstream, signal, conversationId, conversation, userMessageId, reply, text, locale, title, abort,
  }) {
    const encoder = new TextEncoder()
    let closed = false
    const send = (value) => {
      if (closed) return false
      try {
        upstream.enqueue(encoder.encode(`${JSON.stringify(value)}\n`))
        return true
      } catch {
        closed = true
        if (!this.active.get(conversationId)?.jobId) abort.abort()
        return false
      }
    }
    const heartbeat = setInterval(() => send({ type: 'ping' }), this.config.heartbeatMs)
    const latest = () => this.store.getConversation(conversationId) ?? conversation
    const present = () => this.store.presentMessage(latest(), reply)
    let dirty = false
    let persistTimer = null
    const persist = async () => {
      dirty = false
      const snapshot = reply
      await this.store.replaceMessage(conversationId, snapshot).catch((error) => {
        this.logger.warn?.('deepseek-chat: failed to persist document reply', error)
        if (snapshot.status === 'done') throw new ApiError('文档记录未能保存，请检查本地存储。', { code: 'SAVE_FAILED' })
      })
    }
    const schedulePersist = () => {
      dirty = true
      if (persistTimer !== null) return
      persistTimer = setTimeout(() => {
        persistTimer = null
        if (dirty) void persist()
      }, 900)
    }
    const artifact = {
      taskId: randomUUID(),
      conversationId,
      status: 'running',
      steps: [{ id: 'prepare', state: 'active' }],
      files: [],
      timeline: [],
      approval: null,
      usage: { inputTokens: 0, outputTokens: 0 },
      text: '',
      error: '',
      notice: '',
    }
    const blocks = () => {
      const list = [{
        type: 'artifact',
        ...artifact,
        steps: artifact.steps.map(step => ({ ...step })),
        files: artifact.files.map(file => ({ ...file })),
        usage: { ...artifact.usage },
      }]
      if (artifact.text !== '') list.push({ type: 'text', text: artifact.text, citations: [] })
      return list
    }
    const update = (next) => {
      Object.assign(artifact, next)
      reply = { ...reply, blocks: blocks(), updatedAt: Date.now() }
      const turn = this.active.get(conversationId)
      if (turn) turn.reply = reply
      send({ type: 'event', event: { type: 'artifact', blocks: blocks() } })
      schedulePersist()
    }
    try {
      send({
        type: 'start',
        conversationId,
        userMessageId,
        assistantMessageId: reply.id,
        title,
        messages: this.store.presentPath(latest()),
      })
      const result = await this.artifacts.run({
        conversationId,
        text,
        locale,
        title,
        signal,
        onUpdate: next => update(next),
      })
      update({
        status: result.status,
        steps: result.steps,
        files: result.files.map(file => ({ ...file, conversationId })),
        timeline: result.timeline,
        approval: result.approval ?? null,
        usage: result.usage,
        text: result.text,
        error: result.error,
        notice: result.notice,
      })
      // A document turn is a complete Agent answer, never a text prefix that
      // "Continue generating" could resume through the ordinary chat model.
      reply = { ...reply, prefix: false }
      if (persistTimer !== null) {
        clearTimeout(persistTimer)
        persistTimer = null
      }
      if (result.status === 'cancelled') {
        reply = settleReply(reply, 'stopped', Date.now())
        await persist()
        send({ type: 'aborted', message: present() })
      } else if (result.status === 'done') {
        reply = settleReply(reply, 'done', Date.now())
        await persist()
        send({ type: 'done', message: present(), conversation: this.store.summary(latest()) })
      } else {
        const payload = {
          message: result.error || '文档任务失败。',
          code: result.status === 'needs-approval' ? 'APPROVAL_REQUIRED' : 'ARTIFACT_FAILED',
          kind: 'artifact',
          status: 200,
        }
        reply = settleReply(reply, 'error', Date.now(), payload)
        await persist()
        send({ type: 'error', error: payload, message: present() })
      }
    } catch (error) {
      if (signal.aborted) {
        reply = settleReply(reply, 'stopped', Date.now())
        await persist()
        send({ type: 'aborted', message: present() })
        return
      }
      const payload = errorPayload(error)
      reply = settleReply(reply, 'error', Date.now(), payload)
      await persist()
      send({ type: 'error', error: payload, message: present() })
    } finally {
      if (persistTimer !== null) clearTimeout(persistTimer)
      clearInterval(heartbeat)
      closed = true
      try {
        upstream.close()
      } catch {
        // The consumer may have gone away.
      }
    }
  }

  async dispose() {
    this.disposed = true
    clearTimeout(this.resumeTimer)
    if (typeof this.approvalListener === 'function') this.approvalListener()
    this.importer.dispose()
    this.memoryAbort.abort()
    this.asrAbort.abort()
    for (const active of this.active.values()) {
      active.controller.abort()
    }
    await Promise.allSettled([...this.pending])
    await this.store.flush().catch(() => {})
    await this.modelConfig.flush().catch(() => {})
    await this.memoryStore.flush().catch(() => {})
    for (const dispose of this.routes.reverse()) {
      try {
        await dispose()
      } catch {
        // Route already removed with its owner.
      }
    }
    this.routes = []
  }
}
