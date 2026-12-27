/**
 * Document tasks executed by the official Agent Runtime.
 *
 * The Chat Host owns only the wiring: it creates (or resumes) one Agent Session
 * inside the shared `Documents` workspace, sends one prompt confined to the
 * conversation's subfolder, follows the durable session events for progress, and
 * reports the files that landed there. Document creation, editing, conversion and
 * rendering stay in the official Office skills, Office tools and Office Kit.
 */

import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { buildArtifactPrompt } from './prompt.js'
import { pendingApprovalFor, registerArtifactSession } from './approval-bus.js'
import {
  documentsRoot, ensureConversationRoot, ensureWorkspace, findConversationRoot,
  findConversationRootBySession, listDocuments, listUploads, readMeta, writeMeta,
} from './workspace.js'
import { workspaceMainDirectory } from '../workspace-compat.js'

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
/** How long an unanswered approval may hold the task before Chat gives up. */
const APPROVAL_WAIT_MS = 5 * 60 * 1000
const PRESET_ID = 'artifacts'
/** The single Harness workspace every document Session is grouped under. */
const WORKSPACE_TITLE = 'Documents'

class ArtifactError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Map one Agent tool name to the progress row it advances. */
function stepForTool(name) {
  if (name === 'skill') return 'skills'
  if (name === 'present') return 'deliver'
  if (name === 'document_convert' || name === 'document_recalculate') return 'convert'
  if (name === 'document_render') return 'check'
  if (name === 'write' || name === 'edit' || name === 'apply_patch' || name === 'bash'
    || name === 'pwsh' || name === 'run_code') return 'write'
  return null
}

function textOfMessage(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
    .trim()
}

function addUsage(total, usage) {
  if (usage === null || typeof usage !== 'object') return total
  total.inputTokens += Number(usage.inputTokens) || 0
  total.outputTokens += Number(usage.outputTokens) || 0
  return total
}

/** One concise execution line; details are clipped, never raw tool arguments. */
const TIMELINE_LIMIT = 40

function clipText(value, max = 240) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

function parseToolArgs(raw) {
  try {
    const value = JSON.parse(raw)
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function timelineKindOfTool(name) {
  if (name === 'skill') return 'skill'
  if (name === 'write' || name === 'edit' || name === 'apply_patch') return 'write'
  if (name === 'bash' || name === 'pwsh') return 'shell'
  if (name === 'document_convert' || name === 'document_recalculate') return 'convert'
  if (name === 'document_render') return 'render'
  if (name === 'present') return 'deliver'
  return 'tool'
}

function timelineDetailOfTool(name, args) {
  const file = typeof args.path === 'string'
    ? args.path
    : typeof args.file_path === 'string'
      ? args.file_path
      : typeof args.input === 'string' ? args.input : ''
  if (name === 'skill') return clipText(args.name ?? '')
  if (name === 'write' || name === 'edit' || name === 'apply_patch') return clipText(file)
  if (name === 'bash' || name === 'pwsh') return clipText(args.command ?? '', 160)
  if (name === 'document_convert') return clipText([file, args.format].filter(Boolean).join(' · '))
  if (name === 'document_render') {
    const pages = Array.isArray(args.pages) ? args.pages.join(',') : args.pages
    return clipText([file, pages === undefined ? '' : `p.${pages}`].filter(Boolean).join(' · '))
  }
  if (name === 'document_recalculate') return clipText(file)
  if (name === 'present') {
    const files = Array.isArray(args.files) ? args.files : []
    const names = files.map((item) => {
      const value = typeof item === 'string' ? item : (typeof item?.path === 'string' ? item.path : '')
      return value === '' ? '' : path.basename(value)
    }).filter(Boolean)
    return clipText(names.join(', '))
  }
  return ''
}

function presentedRelPath(sessionRoot, taskRoot, value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(sessionRoot, value)
    const relative = path.relative(taskRoot, absolute)
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null
    return relative.split(path.sep).join('/')
  } catch {
    return null
  }
}

export class ArtifactService {
  constructor({ ctx, logger, baseDir, timeoutMs }) {
    this.ctx = ctx
    this.logger = logger
    this.baseDir = baseDir
    this.timeoutMs = timeoutMs ?? DEFAULT_TIMEOUT_MS
    /** Conversation folders already found for a Documents Session id. */
    this.rootsBySession = new Map()
  }

  hostService(name) {
    try {
      return this.ctx.get?.(name) ?? this.ctx[name]
    } catch {
      return undefined
    }
  }

  /** Whether this Host can run a document task at all. */
  capability() {
    return {
      enabled: this.hostService('sessionController') !== undefined,
      preview: this.hostService('officeKit') !== undefined,
    }
  }

  /** The shared Documents workspace root (the Agent Session cwd). */
  sessionRoot() {
    return documentsRoot(this.baseDir)
  }

  /** The conversation's existing subfolder, for read-only routes. */
  async existingTaskRoot(conversationId) {
    return findConversationRoot(this.sessionRoot(), conversationId)
  }

  /** Ensure and return this conversation's subfolder inside Documents. */
  async taskRootFor(conversationId, title) {
    const { root } = await ensureConversationRoot(this.sessionRoot(), conversationId, title)
    return root
  }

  /**
   * The conversation folder whose task runs in one Documents Session.
   *
   * The in-memory approval bridge only knows Sessions this process created, so
   * the workspace's own `meta.json` files are the durable source: one scan of
   * the shared Documents root finds the folder after a Host restart too.
   * @param sessionId - the Documents Agent Session id.
   * @returns the conversation folder, or undefined when this Session is not a Chat document task.
   */
  async taskRootBySession(sessionId) {
    const key = typeof sessionId === 'string' ? sessionId : ''
    if (key === '') return undefined
    const known = this.rootsBySession.get(key)
    if (known !== undefined) return known
    const root = await findConversationRootBySession(this.sessionRoot(), key)
    if (root === undefined) return undefined
    this.rootsBySession.set(key, root)
    return root
  }

  /**
   * Merge one state patch into a conversation's `meta.json`.
   * @param taskRoot - the conversation folder.
   * @param patch - fields to write; `updatedAt` is stamped here.
   */
  async writeTaskState(taskRoot, patch) {
    const meta = await readMeta(taskRoot)
    await writeMeta(taskRoot, { ...meta, ...patch, updatedAt: Date.now() })
  }

  /** Send one supplementary requirement into the conversation's running turn. */
  async steer(conversationId, text) {
    const controller = this.hostService('sessionController')
    if (controller === undefined) throw new ArtifactError('UNAVAILABLE', 'Host 没有可用的 Agent 会话服务。')
    const taskRoot = await this.existingTaskRoot(conversationId)
    if (taskRoot === undefined) throw new ArtifactError('NO_TASK', '这个会话还没有文档任务。')
    const meta = await readMeta(taskRoot)
    if (typeof meta.sessionId !== 'string' || meta.sessionId === '') {
      throw new ArtifactError('NO_TASK', '这个会话还没有文档任务。')
    }
    await controller.prompt({
      requestId: randomUUID(),
      sessionId: meta.sessionId,
      mode: 'steer',
      content: [{ type: 'text', text }],
    }, AbortSignal.timeout(30_000))
    return { sessionId: meta.sessionId }
  }

  /**
   * Register the shared `Documents` Harness workspace on first use. A Host
   * without a workspace registry still gets the shared directory, just without
   * the Agent-side grouping.
   */
  async ensureDocumentsWorkspace() {
    const root = this.sessionRoot()
    await mkdir(root, { recursive: true })
    const registry = this.hostService('workspaceRegistry')
    if (registry === undefined || typeof registry.create !== 'function') return { root }
    try {
      const workspace = await registry.create(root, WORKSPACE_TITLE)
      return { root: workspaceMainDirectory(registry, workspace, root), workspace }
    } catch (error) {
      this.logger.warn?.(
        'deepseek-chat: could not register the Documents workspace',
        error instanceof Error ? error.message : error,
      )
      return { root }
    }
  }

  /** Resolve the dedicated preset, falling back to the ordinary Agent preset. */
  async presetId() {
    const presets = this.hostService('agentPresets')
    if (presets === undefined || typeof presets.resolve !== 'function') return undefined
    for (const id of [PRESET_ID, 'standard']) {
      try {
        const preset = await presets.resolve(id)
        if (preset?.broken === undefined || preset.broken === null) return id
      } catch {
        // Try the next identity.
      }
    }
    return undefined
  }

  /** Reuse the conversation's Session, or create one inside Documents. */
  async ensureSession({ conversationId, root, taskRoot, title, locale, workspace }) {
    const controller = this.hostService('sessionController')
    if (controller === undefined) throw new ArtifactError('UNAVAILABLE', 'Host 没有可用的 Agent 会话服务。')
    const meta = await readMeta(taskRoot)
    if (typeof meta.sessionId === 'string' && meta.sessionId !== '') {
      try {
        await controller.state({ sessionId: meta.sessionId })
        registerArtifactSession(meta.sessionId, conversationId)
        return { sessionId: meta.sessionId, reused: true }
      } catch {
        // The Session is gone; create a fresh one below.
      }
    }
    const preset = await this.presetId()
    let created
    try {
      created = await controller.create({
        ...(workspace === undefined ? { cwd: root } : { workspaceId: workspace.id }),
        ...(preset === undefined ? {} : { agentPreset: preset }),
      })
    } catch (error) {
      throw new ArtifactError(
        'CREATE_FAILED',
        `无法创建文档 Agent 会话：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const sessionId = created?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new ArtifactError('CREATE_FAILED', 'Agent 会话服务没有返回会话 id。')
    }
    registerArtifactSession(sessionId, conversationId)
    await writeMeta(taskRoot, {
      ...meta,
      sessionId,
      conversationId,
      ...(typeof title === 'string' && title.trim() !== '' ? { title: title.trim() } : {}),
      preset: created.agentPreset ?? null,
      workspace: workspace?.id ?? null,
      updatedAt: Date.now(),
    })
    if (typeof title === 'string' && title.trim() !== '') {
      const label = (locale === 'en' ? 'Documents · ' : '文档 · ') + title.trim()
      try {
        await controller.rename({ sessionId, title: label.slice(0, 80) })
      } catch (error) {
        this.logger.warn?.(
          'deepseek-chat: could not rename the document session',
          error instanceof Error ? error.message : error,
        )
      }
    }
    return { sessionId, reused: false }
  }

  /**
   * Run one document task to completion.
   *
   * @param request - conversation, user text, locale, optional title and signal.
   * @param onUpdate - progress callback receiving the current artifact state.
   * @returns status, final text, workspace files and token usage.
   */
  async run({ conversationId, text, locale = 'zh', title, signal, onUpdate = () => {} }) {
    const controller = this.hostService('sessionController')
    if (controller === undefined) throw new ArtifactError('UNAVAILABLE', 'Host 没有可用的 Agent 会话服务。')
    const sessionRoot = this.sessionRoot()
    const taskRoot = await this.taskRootFor(conversationId, title)
    await ensureWorkspace(taskRoot)
    const uploads = await listUploads(taskRoot)
    const files = await listDocuments(taskRoot)
    const documents = await this.ensureDocumentsWorkspace()
    const { sessionId, reused } = await this.ensureSession({
      conversationId,
      root: documents.root,
      taskRoot,
      title,
      locale,
      workspace: documents.workspace,
    })
    // Record where the task is: the Session panel reads these stored facts when
    // the reader opens its Documents Agent Session, including after a restart.
    await this.writeTaskState(taskRoot, {
      status: 'running',
      conversationId,
      ...(typeof title === 'string' && title.trim() !== '' ? { title: title.trim() } : {}),
    })
    const prompt = buildArtifactPrompt({
      text,
      taskDir: path.basename(taskRoot),
      uploads,
      files,
      locale,
    })
    const task = {
      status: 'running',
      steps: [{ id: 'prepare', state: 'done' }, { id: 'write', state: 'active' }],
      files: [],
      usage: { inputTokens: 0, outputTokens: 0 },
      text: '',
      timeline: [],
      sessionId,
    }
    if (!reused) task.steps = [{ id: 'prepare', state: 'active' }]
    const emit = () => {
      const pending = pendingApprovalFor(sessionId)
      task.approval = pending === undefined
        ? null
        : { key: pending.key, toolName: pending.toolName, reason: pending.reason }
      onUpdate({
        status: task.status,
        steps: task.steps.map(step => ({ ...step })),
        files: task.files.map(file => ({ ...file })),
        usage: { ...task.usage },
        text: task.text,
        timeline: task.timeline.map(entry => ({ ...entry })),
        approval: task.approval,
      })
    }
    const complete = async (status, options = {}) => {
      task.text = options.text ?? task.text
      const produced = await listDocuments(taskRoot)
      const presented = options.presented ?? []
      task.files = produced.map((file) => ({
        ...file,
        presented: presented.some(value => presentedRelPath(sessionRoot, taskRoot, value) === file.relPath),
      }))
      const result = await this.finish(task, status, { locale, ...options })
      // Settle the stored state the Session panel reads. A failed write leaves
      // the task `running` there; the task's own result is unaffected.
      try {
        await this.writeTaskState(taskRoot, { status })
      } catch (error) {
        this.logger.warn?.(
          'deepseek-chat: could not record the document task status',
          error instanceof Error ? error.message : error,
        )
      }
      return result
    }

    const followAbort = new AbortController()
    let externalAbort = false
    let timedOut = false
    let approvalBlocked = false
    let endReason = null
    let lastText = ''
    const presented = []
    const callSteps = new Map()
    let approvalTimer = null
    let thinkingId = null
    let thinkingText = ''
    let lastTimelineEmit = 0
    const emitTimeline = (force = false) => {
      const now = Date.now()
      if (!force && now - lastTimelineEmit < 250) return
      lastTimelineEmit = now
      emit()
    }
    const pushTimeline = (entry) => {
      task.timeline.push(entry)
      if (task.timeline.length > TIMELINE_LIMIT) task.timeline.shift()
    }
    const updateTimeline = (id, patch) => {
      const entry = task.timeline.find(item => item.id === id)
      if (entry) Object.assign(entry, patch)
    }

    const cancelTurn = () => {
      Promise.resolve(controller.cancel({ sessionId })).catch(() => {})
    }
    const onAbort = () => {
      externalAbort = true
      followAbort.abort()
      cancelTurn()
    }
    if (signal.aborted) externalAbort = true
    else signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => {
      timedOut = true
      followAbort.abort()
      cancelTurn()
    }, this.timeoutMs)

    const nextStep = (id, state) => {
      if (id === null) return
      for (const step of task.steps) {
        if (step.state === 'active') step.state = 'done'
      }
      const existing = task.steps.find(step => step.id === id)
      if (existing) existing.state = state
      else task.steps.push({ id, state })
    }

    try {
      const iterator = controller.follow(
        { address: { kind: 'session', sessionId }, activate: true, assistantStream: true },
        followAbort.signal,
      )[Symbol.asyncIterator]()
      const opening = await iterator.next()
      if (opening.done || opening.value?.type !== 'snapshot') {
        throw new ArtifactError('FOLLOW_FAILED', '无法订阅文档 Agent 会话。')
      }
      if (externalAbort) {
        await iterator.return?.()
        return await complete('cancelled')
      }
      await controller.prompt({
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: prompt }],
      }, AbortSignal.timeout(60_000))
      nextStep('write', 'active')
      emit()
      for (;;) {
        const next = await iterator.next()
        if (next.done) break
        const frame = next.value
        if (frame?.type === 'assistant-stream') {
          const streamFrame = frame.frame
          if (streamFrame?.type === 'start') {
            thinkingId = `think-${streamFrame.attemptId ?? `${streamFrame.turn}-${streamFrame.step}`}`
            thinkingText = ''
            pushTimeline({ id: thinkingId, kind: 'thinking', state: 'active', detail: '', at: Date.now() })
            emitTimeline(true)
          } else if (streamFrame?.type === 'chunk') {
            const chunk = streamFrame.chunk
            if (chunk?.type === 'reasoning-delta' && typeof chunk.text === 'string' && thinkingId !== null) {
              thinkingText += chunk.text
              updateTimeline(thinkingId, { detail: clipText(thinkingText.slice(-280), 240) })
              emitTimeline()
            }
          } else if (streamFrame?.type === 'end') {
            if (thinkingId !== null) {
              updateTimeline(thinkingId, { state: 'done', detail: clipText(thinkingText.slice(-280), 240) })
              emitTimeline(true)
            }
            thinkingId = null
            thinkingText = ''
          }
          continue
        }
        if (frame?.type !== 'event') continue
        const event = frame.event
        const data = event?.data ?? {}
        if (event.type === 'turn/start') {
          nextStep('write', 'active')
          emit()
        } else if (event.type === 'tool/call') {
          const step = stepForTool(data.name)
          if (step !== null) {
            nextStep(step, 'active')
            callSteps.set(data.callId, step)
          }
          const args = parseToolArgs(data.arguments)
          pushTimeline({
            id: data.callId,
            kind: timelineKindOfTool(data.name),
            tool: data.name,
            state: 'active',
            detail: timelineDetailOfTool(data.name, args),
            at: Date.now(),
          })
          emit()
        } else if (event.type === 'tool/result') {
          const step = callSteps.get(data.message?.toolCallId)
          if (step !== undefined && data.message?.isError === true) {
            const existing = task.steps.find(item => item.id === step)
            if (existing) existing.state = 'error'
          }
          updateTimeline(data.message?.toolCallId, {
            state: data.message?.isError === true ? 'error' : 'done',
          })
          emit()
        } else if (event.type === 'assistant/message') {
          const messageText = textOfMessage(data.message)
          if (messageText !== '') lastText = messageText
          addUsage(task.usage, data.usage)
          task.text = lastText
          emit()
        } else if (event.type === 'deliverables/presented') {
          const files = Array.isArray(data.files) ? data.files : []
          for (const file of files) presented.push(file?.path)
          const delivery = [...task.timeline].reverse().find(entry => entry.kind === 'deliver')
          const names = files.map(file => path.basename(String(file?.path ?? ''))).filter(Boolean).join(', ')
          if (delivery !== undefined && names !== '') {
            delivery.state = 'done'
            delivery.detail = clipText(names)
          }
          emit()
        } else if (event.type === 'approval/asked') {
          nextStep('approve', 'active')
          pushTimeline({
            id: `approval-${data.id ?? 'pending'}`,
            kind: 'approve',
            tool: data.toolName,
            state: 'active',
            detail: clipText(data.reason ?? ''),
            at: Date.now(),
          })
          emit()
          if (approvalTimer === null) {
            approvalTimer = setTimeout(() => {
              approvalBlocked = true
              followAbort.abort()
              cancelTurn()
            }, APPROVAL_WAIT_MS)
          }
          // The approval service appends `approval/asked` before it dispatches
          // the waterfall; the bridge entry exists one microtask later.
          setTimeout(() => { if (pendingApprovalFor(sessionId) !== undefined) emit() }, 60)
        } else if (event.type === 'approval/decided') {
          if (approvalTimer !== null) {
            clearTimeout(approvalTimer)
            approvalTimer = null
          }
          const approveStep = task.steps.find(step => step.id === 'approve')
          if (approveStep !== undefined && approveStep.state === 'active') approveStep.state = 'done'
          updateTimeline(`approval-${data.id ?? 'pending'}`, {
            state: data.outcome === 'allowed-once' ? 'done' : 'error',
          })
          emit()
        } else if (event.type === 'turn/end') {
          endReason = data.reason ?? null
          break
        }
      }
      await iterator.return?.()
    } catch (error) {
      if (timedOut) {
        return await complete('error', { error: locale === 'en' ? 'The task timed out.' : '文档任务超时。' })
      }
      if (externalAbort) return await complete('cancelled')
      return await complete('error', {
        error: error instanceof ArtifactError ? error.message : (error instanceof Error ? error.message : String(error)),
      })
    } finally {
      clearTimeout(timer)
      if (approvalTimer !== null) clearTimeout(approvalTimer)
      signal.removeEventListener('abort', onAbort)
      followAbort.abort()
    }

    if (approvalBlocked) return await complete('needs-approval')
    if (externalAbort) return await complete('cancelled')
    if (timedOut) {
      return await complete('error', { error: locale === 'en' ? 'The task timed out.' : '文档任务超时。' })
    }
    const kind = endReason?.kind ?? 'interrupted'
    if (kind !== 'completed') {
      const reason = kind === 'error'
        ? (endReason?.error?.message ?? (locale === 'en' ? 'The document agent failed.' : '文档 Agent 执行失败。'))
        : kind === 'max-tokens'
          ? (locale === 'en' ? 'The task hit the output limit.' : '文档任务达到输出上限。')
          : (locale === 'en' ? 'The document agent stopped before finishing.' : '文档 Agent 提前结束。')
      return await complete(kind === 'aborted' ? 'cancelled' : 'error', { error: reason, presented })
    }
    for (const step of task.steps) step.state = 'done'
    task.text = lastText
    return await complete('done', { presented })
  }

  finish(task, status, { locale = 'zh', error = '' }) {
    task.status = status
    if (error !== '') task.error = error
    // No progress row may keep spinning after the task has settled.
    for (const step of task.steps) {
      if (step.state !== 'active') continue
      step.state = status === 'error' || status === 'needs-approval'
        ? 'error'
        : status === 'cancelled' ? 'pending' : 'done'
    }
    for (const entry of task.timeline) {
      if (entry.state !== 'active') continue
      entry.state = status === 'error' || status === 'needs-approval'
        ? 'error'
        : status === 'cancelled' ? 'pending' : 'done'
    }
    if (status === 'done' && task.files.length === 0) {
      task.notice = locale === 'en' ? 'The task finished without a file.' : '任务结束，但没有生成文件。'
    }
    task.approval = null
    if (status === 'needs-approval') {
      task.error = locale === 'en'
        ? 'Waiting for approval timed out. Retry the task or handle the approval in Agent mode.'
        : '等待授权超时。请重新发起任务，或在 Agent 模式处理授权。'
    }
    return {
      status,
      steps: task.steps.map(step => ({ ...step })),
      files: task.files.map(file => ({ ...file })),
      timeline: task.timeline.map(entry => ({ ...entry })),
      approval: task.approval,
      usage: task.usage,
      text: task.text,
      notice: task.notice ?? '',
      error: task.error ?? '',
      sessionId: task.sessionId,
    }
  }
}
