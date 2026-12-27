import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ArtifactService } from '../lib/artifact/service.js'
import { buildArtifactPrompt } from '../lib/artifact/prompt.js'
import {
  documentsRoot, ensureConversationRoot, ensureWorkspace, listDocuments, listUploads, resolveInside,
  safeFileName, saveUpload, writeMeta,
} from '../lib/artifact/workspace.js'

async function withTemp(run) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chat-artifact-'))
  try {
    await run(base)
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
}

function fakeAgent({ events, onCreate, onPrompt, withRegistry = true, workspaceShape = 'environment-0.4' }) {
  const calls = { created: 0, prompted: 0, cancelled: 0 }
  let createdWorkspace = null
  const controller = {
    async state() {
      return { cursor: 0, active: true, running: false, queue: [], pendingInput: [] }
    },
    async create(request) {
      calls.created += 1
      onCreate?.(request)
      return { sessionId: 'session-1', agentPreset: 'artifacts' }
    },
    async rename() {
      return { title: 'Documents', seq: 1 }
    },
    async prompt(request) {
      calls.prompted += 1
      await onPrompt?.(request)
      return { accepted: true }
    },
    cancel() {
      calls.cancelled += 1
      return { accepted: true }
    },
    async *follow() {
      yield { type: 'snapshot', header: {}, cursor: 0, records: [], hasMore: false }
      for (const item of events) {
        if (item?.frame !== undefined) yield { type: 'assistant-stream', frame: item.frame }
        else yield { type: 'event', event: item }
      }
    },
  }
  const presets = { resolve: async id => ({ id }) }
  const registry = {
    async create(workspacePath, title) {
      createdWorkspace = { path: workspacePath, title }
      if (workspaceShape === 'legacy') return { id: 'ws-1', path: workspacePath, title }
      return { id: 'ws-1', title, defaultEnvironmentId: 'env-1' }
    },
  }
  if (workspaceShape !== 'legacy') {
    registry.environments = {
      mainDirectory() {
        if (workspaceShape === 'broken-environment') throw new Error('environment missing')
        return createdWorkspace?.path ?? ''
      },
    }
  }
  const ctx = {
    get(name) {
      if (name === 'sessionController') return controller
      if (name === 'agentPresets') return presets
      if (name === 'workspaceRegistry' && withRegistry) return registry
      return undefined
    },
  }
  return { ctx, calls, workspace: () => createdWorkspace }
}

const event = (type, data) => ({ type, seq: 1, time: Date.now(), data })

test('workspace rejects escapes and stores read-only upload copies', async () => {
  await withTemp(async (base) => {
    const shared = documentsRoot(base)
    const { root, created } = await ensureConversationRoot(shared, 'conversation-1', '报表')
    assert.equal(created, true)
    assert.ok(path.basename(root).startsWith('报表-'))
    const again = await ensureConversationRoot(shared, 'conversation-1', '另一个标题')
    assert.equal(again.root, root)
    assert.equal(again.created, false)

    await ensureWorkspace(root)
    assert.equal(safeFileName('../../报表.docx'), '报表.docx')
    assert.equal(safeFileName('a<b>:c?.xlsx'), 'a_b__c_.xlsx')
    assert.throws(() => resolveInside(root, '../escape.docx'))
    assert.throws(() => resolveInside(root, '/abs.docx'))
    await saveUpload(root, '报告.docx', Buffer.from('copy'))
    await saveUpload(root, '报告.docx', Buffer.from('copy-2'))
    const uploads = await listUploads(root)
    assert.deepEqual(uploads.map(file => file.name), ['报告 (2).docx', '报告.docx'])
    assert.equal(uploads[0].relPath, 'uploads/报告 (2).docx')
  })
})

test('document prompt carries the task folder, uploads and hard rules', () => {
  const zh = buildArtifactPrompt({
    text: '把预算改成 20 万',
    taskDir: '预算-abcd1234',
    uploads: [{ name: '预算.xlsx', relPath: 'uploads/预算.xlsx', bytes: 2048 }],
    files: [{ name: '报告.docx', relPath: 'files/报告.docx', bytes: 1024 }],
    locale: 'zh',
  })
  assert.match(zh, /把预算改成 20 万/)
  assert.match(zh, /预算-abcd1234\/uploads\/预算\.xlsx/)
  assert.match(zh, /预算-abcd1234\/files\/报告\.docx/)
  assert.match(zh, /只操作 `预算-abcd1234\/` 子目录/)
  assert.match(zh, /绝不修改、覆盖或删除 `预算-abcd1234\/uploads\/`/)
  assert.match(zh, /present/)
  const en = buildArtifactPrompt({ text: 'Make a deck', taskDir: 'deck-abcd1234', locale: 'en' })
  assert.match(en, /Document task/)
  assert.match(en, /deck-abcd1234\/files\//)
  assert.match(en, /Do not call ask_user_question/)
})

test('a document task creates a Session, follows it and reports files', async () => {
  await withTemp(async (base) => {
    const shared = documentsRoot(base)
    const { root: taskRoot } = await ensureConversationRoot(shared, 'conversation-1', '季度报告')
    const taskDir = path.basename(taskRoot)
    const events = [
      event('turn/start', { turn: 1 }),
      { frame: { type: 'start', attemptId: 'att-1', turn: 1, step: 1 } },
      { frame: { type: 'chunk', chunk: { type: 'reasoning-delta', index: 0, text: '先规划幻灯片结构。' } } },
      { frame: { type: 'end' } },
      event('tool/call', { turn: 1, step: 1, callId: 'c1', name: 'skill', arguments: '{"name":"office-pptx"}' }),
      event('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', isError: false } }),
      event('tool/call', { turn: 1, step: 1, callId: 'c2', name: 'write', arguments: `{"path":"${taskDir}/files/季度报告.pptx"}` }),
      event('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c2', isError: false } }),
      event('assistant/message', {
        turn: 1,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '已生成报告。' }] },
        usage: { inputTokens: 1200, outputTokens: 300 },
      }),
      event('tool/call', {
        turn: 1, step: 1, callId: 'c3', name: 'present',
        arguments: JSON.stringify({ files: [{ path: `${taskDir}/files/季度报告.docx` }] }),
      }),
      event('deliverables/presented', {
        turn: 1,
        callId: 'c3',
        files: [{ path: `${taskDir}/files/季度报告.docx` }],
      }),
      event('tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c3', isError: false } }),
      event('turn/end', { turn: 1, reason: { kind: 'completed' } }),
    ]
    const progress = []
    const { ctx, calls, workspace } = fakeAgent({
      events,
      onCreate: (request) => {
        assert.equal(request.workspaceId, 'ws-1')
        assert.equal(request.cwd, undefined)
        assert.equal(request.agentPreset, 'artifacts')
      },
      onPrompt: async (request) => {
        assert.equal(request.content[0].type, 'text')
        assert.match(request.content[0].text, /季度报告/)
        assert.match(request.content[0].text, new RegExp(`${taskDir}/files/`))
        // Simulate the Agent writing its deliverable before the turn closes.
        await fs.mkdir(path.join(taskRoot, 'files'), { recursive: true })
        await fs.writeFile(path.join(taskRoot, 'files', '季度报告.docx'), Buffer.from('docx-bytes'))
      },
    })
    const service = new ArtifactService({ ctx, logger: { warn() {} }, baseDir: base, timeoutMs: 10_000 })
    assert.deepEqual(service.capability(), { enabled: true, preview: false })
    const result = await service.run({
      conversationId: 'conversation-1',
      text: '做一个季度报告',
      locale: 'zh',
      title: '季度报告',
      signal: new AbortController().signal,
      onUpdate: update => progress.push(update),
    })
    assert.equal(result.status, 'done')
    assert.equal(result.text, '已生成报告。')
    assert.equal(result.usage.inputTokens, 1200)
    assert.equal(result.files.length, 1)
    assert.equal(result.files[0].name, '季度报告.docx')
    assert.equal(result.files[0].kind, 'word')
    assert.equal(result.files[0].presented, true)
    assert.ok(result.steps.some(step => step.id === 'skills' && step.state === 'done'))
    assert.ok(result.timeline.some(entry => entry.kind === 'thinking' && entry.state === 'done' && entry.detail.includes('规划')))
    assert.ok(result.timeline.some(entry => entry.kind === 'skill' && entry.detail === 'office-pptx' && entry.state === 'done'))
    assert.ok(result.timeline.some(entry => entry.kind === 'write' && entry.detail.includes('季度报告.pptx')))
    assert.ok(result.timeline.some(entry => entry.kind === 'deliver' && entry.detail.includes('季度报告.docx')))
    assert.ok(progress.length > 0)
    assert.equal(calls.created, 1)
    assert.equal(calls.prompted, 1)
    assert.equal(workspace().title, 'Documents')
    assert.equal(workspace().path, shared)
    const meta = JSON.parse(await fs.readFile(path.join(taskRoot, 'meta.json'), 'utf8'))
    assert.equal(meta.workspace, 'ws-1')
    // The Session panel facts are stored beside the workspace.
    assert.equal(meta.sessionId, 'session-1')
    assert.equal(meta.conversationId, 'conversation-1')
    assert.equal(meta.title, '季度报告')
    assert.equal(meta.status, 'done')

    // A second turn reuses the same Session and the same task folder.
    let reused = null
    const second = fakeAgent({
      events: [event('turn/end', { turn: 1, reason: { kind: 'completed' } })],
      onCreate: () => { reused = false },
    })
    const secondService = new ArtifactService({
      ctx: second.ctx, logger: { warn() {} }, baseDir: base, timeoutMs: 10_000,
    })
    const again = await secondService.run({
      conversationId: 'conversation-1',
      text: '再加一页',
      signal: new AbortController().signal,
    })
    assert.equal(again.status, 'done')
    assert.equal(second.calls.created, 0)
    assert.equal(second.calls.prompted, 1)
    assert.equal(reused, null)
  })
})

test('without a workspace registry the Session still uses the shared root', async () => {
  await withTemp(async (base) => {
    let created = null
    const { ctx, workspace } = fakeAgent({
      events: [event('turn/end', { turn: 1, reason: { kind: 'completed' } })],
      withRegistry: false,
      onCreate: (request) => { created = request },
    })
    const service = new ArtifactService({ ctx, logger: { warn() {} }, baseDir: base, timeoutMs: 10_000 })
    const result = await service.run({
      conversationId: 'conversation-fallback',
      text: '生成文档',
      title: '回退',
      signal: new AbortController().signal,
    })
    assert.equal(result.status, 'done')
    assert.equal(created.workspaceId, undefined)
    assert.equal(created.cwd, documentsRoot(base))
    assert.equal(workspace(), null)
  })
})

for (const [label, workspaceShape] of [
  ['DSH 0.3 legacy workspace.path', 'legacy'],
  ['an unreadable environment', 'broken-environment'],
]) {
  test(`Documents workspace falls back to the shared root with ${label}`, async () => {
    await withTemp(async (base) => {
      let created = null
      const { ctx } = fakeAgent({
        events: [event('turn/end', { turn: 1, reason: { kind: 'completed' } })],
        workspaceShape,
        onCreate: (request) => { created = request },
      })
      const service = new ArtifactService({ ctx, logger: { warn() {} }, baseDir: base, timeoutMs: 10_000 })
      const result = await service.run({
        conversationId: `conversation-${workspaceShape}`,
        text: '生成文档',
        signal: new AbortController().signal,
      })
      assert.equal(result.status, 'done')
      assert.equal(created.workspaceId, 'ws-1')
      assert.equal(created.cwd, undefined)
      assert.equal(service.sessionRoot(), documentsRoot(base))
    })
  })
}

test('a supplementary requirement steers the running session', async () => {
  await withTemp(async (base) => {
    const shared = documentsRoot(base)
    const { root: taskRoot } = await ensureConversationRoot(shared, 'conversation-steer', '补充')
    await writeMeta(taskRoot, { sessionId: 'session-steer' })
    let prompted = null
    const { ctx } = fakeAgent({
      events: [],
      onPrompt: (request) => { prompted = request },
    })
    const service = new ArtifactService({ ctx, logger: { warn() {} }, baseDir: base, timeoutMs: 10_000 })
    const result = await service.steer('conversation-steer', '再加一页预算')
    assert.equal(result.sessionId, 'session-steer')
    assert.equal(prompted.mode, 'steer')
    assert.equal(prompted.sessionId, 'session-steer')
    assert.equal(prompted.content[0].text, '再加一页预算')
  })
})

test('a cancelled client stops the task without prompting', async () => {
  await withTemp(async (base) => {
    const { ctx, calls } = fakeAgent({ events: [] })
    const service = new ArtifactService({ ctx, logger: { warn() {} }, baseDir: base, timeoutMs: 10_000 })
    const controller = new AbortController()
    controller.abort()
    const result = await service.run({
      conversationId: 'conversation-2',
      text: '生成文档',
      signal: controller.signal,
    })
    assert.equal(result.status, 'cancelled')
    assert.equal(calls.prompted, 0)
  })
})

test('an Agent failure becomes a readable artifact error', async () => {
  await withTemp(async (base) => {
    const { ctx } = fakeAgent({
      events: [
        event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: '模型不可用' } } }),
      ],
    })
    const service = new ArtifactService({ ctx, logger: { warn() {} }, baseDir: base, timeoutMs: 10_000 })
    const result = await service.run({
      conversationId: 'conversation-3',
      text: '生成文档',
      signal: new AbortController().signal,
    })
    assert.equal(result.status, 'error')
    assert.equal(result.error, '模型不可用')
  })
})
