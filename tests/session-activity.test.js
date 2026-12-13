/**
 * Session panel activity tests: the Host facts one Chat document task reports
 * to the panel, and the client mapping that turns them into one activity item.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { ChatService } from '../lib/service.js'
import { activityStatusOf, taskTitleOf } from '../lib/artifact/activity.js'
import {
  documentsRoot, ensureConversationRoot, findConversationRootBySession, writeMeta,
} from '../lib/artifact/workspace.js'
import { openApproval, pendingApprovalFor, registerArtifactSession } from '../lib/artifact/approval-bus.js'

async function withTemp(run) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chat-session-activity-'))
  try {
    await run(base)
  } finally {
    await fs.rm(base, { recursive: true, force: true })
  }
}

/** A ChatService over a temporary DSH home, with the route registration doubles. */
async function withService(run) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chat-session-activity-route-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const ctx = {
    logger: { warn() {} },
    on() { return () => {} },
    get() { return undefined },
    connection: { fetch: { register() { return async () => {} } } },
    effect(callback) { callback(); return () => {} },
  }
  const service = new ChatService(ctx, {})
  await service.ready()
  try {
    await run(service)
  } finally {
    await service.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
}

function activityRequest(sessionId) {
  return new Request(`http://localhost/api/deepseek-chat/artifact/activity?sessionId=${encodeURIComponent(sessionId)}`)
}

test('stored task state maps onto the Session panel statuses', () => {
  assert.equal(activityStatusOf({ status: 'running' }), 'running')
  assert.equal(activityStatusOf({ status: 'done' }), 'done')
  assert.equal(activityStatusOf({ status: 'error' }), 'failed')
  assert.equal(activityStatusOf({ status: 'cancelled' }), 'canceled')
  assert.equal(activityStatusOf({ status: 'needs-approval' }), 'attention')
  assert.equal(activityStatusOf({ status: 'something-else' }), 'inactive')
  assert.equal(activityStatusOf({}), 'inactive')
  assert.equal(activityStatusOf(undefined), 'inactive')
  // A live approval outranks the stored status, which only changes when settled.
  assert.equal(activityStatusOf({ status: 'running' }, { approvalPending: true }), 'attention')
})

test('a task title comes from meta, then from the folder name', () => {
  assert.equal(taskTitleOf({ title: '  季度报告  ' }), '季度报告')
  assert.equal(taskTitleOf({}, '季度报告-abcd1234'), '季度报告')
  assert.equal(taskTitleOf({ title: '' }, 'documents-abcd1234'), 'documents')
  assert.equal(taskTitleOf({}, ''), 'Documents')
  assert.equal(taskTitleOf({}, '-abcd1234'), 'Documents')
})

test('a folder is found by the Documents Session it records', async () => {
  await withTemp(async (base) => {
    const shared = documentsRoot(base)
    const first = await ensureConversationRoot(shared, 'convA11111', '预算')
    const second = await ensureConversationRoot(shared, 'convB22222', '报告')
    assert.notEqual(first.root, second.root)
    await writeMeta(first.root, { sessionId: 'session-a' })
    await writeMeta(second.root, { sessionId: 'session-b' })
    assert.equal(await findConversationRootBySession(shared, 'session-a'), first.root)
    assert.equal(await findConversationRootBySession(shared, 'session-b'), second.root)
    assert.equal(await findConversationRootBySession(shared, 'session-unknown'), undefined)
    assert.equal(await findConversationRootBySession(shared, ''), undefined)
    assert.equal(await findConversationRootBySession(path.join(base, 'missing'), 'session-a'), undefined)
  })
})

test('the activity route reports only the task of the asked Documents Session', async () => {
  await withService(async (service) => {
    const conversation = await service.store.createConversation()
    await service.store.renameConversation(conversation.id, '季度报告')
    const root = await service.artifacts.taskRootFor(conversation.id, '季度报告')
    await fs.mkdir(path.join(root, 'files'), { recursive: true })
    await fs.writeFile(path.join(root, 'files', '季度报告.docx'), Buffer.from('docx'))
    await fs.writeFile(path.join(root, 'files', '预算.xlsx'), Buffer.from('xlsx'))
    await writeMeta(root, {
      sessionId: 'session-route',
      conversationId: conversation.id,
      title: '季度报告',
      status: 'done',
      updatedAt: 1_700_000_000_000,
    })

    const answered = await service.artifactActivity(activityRequest('session-route'))
    assert.equal(answered.task.title, '季度报告')
    assert.equal(answered.task.status, 'done')
    assert.equal(answered.task.conversationId, conversation.id)
    assert.equal(answered.task.updatedAt, 1_700_000_000_000)
    assert.deepEqual(answered.task.files.map(file => file.name).sort(), ['季度报告.docx', '预算.xlsx'].sort())
    assert.equal(answered.task.files[0].kind === 'word' || answered.task.files[0].kind === 'excel', true)

    // Any other Session, including the reader's own work, has no task here.
    assert.deepEqual(await service.artifactActivity(activityRequest('session-other')), { task: null })
    assert.deepEqual(await service.artifactActivity(activityRequest('')), { task: null })

    // A folder re-pointed at another Session stops answering for the first one.
    await writeMeta(root, { sessionId: 'session-elsewhere' })
    assert.deepEqual(await service.artifactActivity(activityRequest('session-route')), { task: null })
    await writeMeta(root, {
      sessionId: 'session-route',
      conversationId: conversation.id,
      title: '季度报告',
      status: 'done',
      updatedAt: 1_700_000_000_000,
    })

    // The stored status is `running`, but a live approval makes the panel say `attention`.
    registerArtifactSession('session-route', conversation.id)
    const pending = openApproval({ sessionId: 'session-route', toolName: 'bash', reason: 'run python' })
    assert.ok(pendingApprovalFor('session-route') !== undefined)
    const waiting = await service.artifactActivity(activityRequest('session-route'))
    assert.equal(waiting.task.status, 'attention')
    pendingApprovalFor('session-route')?.finish('cancelled')
    await pending
    assert.equal((await service.artifactActivity(activityRequest('session-route'))).task.status, 'done')
  })
})

test('the Session lookup finds a stored folder once and caches it', async () => {
  await withService(async (service) => {
    const conversation = await service.store.createConversation()
    await service.store.renameConversation(conversation.id, '季度报告')
    const root = await service.artifacts.taskRootFor(conversation.id, '季度报告')
    await service.artifacts.writeTaskState(root, {
      status: 'running',
      conversationId: conversation.id,
      title: '季度报告',
    })
    const root2 = await service.artifacts.taskRootBySession('session-stored')
    assert.equal(root2, undefined)
    await writeMeta(root, { sessionId: 'session-stored', status: 'running' })
    assert.equal(await service.artifacts.taskRootBySession('session-stored'), root)
    // The second lookup is served from the discovery cache.
    assert.equal(await service.artifacts.taskRootBySession('session-stored'), root)
  })
})

test('client mapping turns one task into one activity item', () => {
  const source = readFileSync(new URL('../client-src/68-documents-activity.js', import.meta.url), 'utf8')
  const sandbox = {}
  vm.createContext(sandbox)
  vm.runInContext(`${source}\n;globalThis.documentsActivityItems = documentsActivityItems`, sandbox, {
    filename: '68-documents-activity.js',
  })
  const t = (key, params = {}) => {
    if (key === 'documentsActivityFiles') return `files:${params.count}`
    if (key === 'documentsActivityMoreFiles') return `more:${params.count}`
    return key
  }
  // The values come from another VM realm, so compare plain JSON copies.
  const plain = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(sandbox.documentsActivityItems(null, t)), [])

  const running = plain(sandbox.documentsActivityItems({
    title: '季度报告',
    status: 'running',
    updatedAt: 1_700_000_000_000,
    files: [{ name: '季度报告.docx' }, { name: '预算.xlsx' }],
  }, t))
  assert.deepEqual(running, [{
    id: 'task',
    status: 'running',
    text: '季度报告',
    time: 1_700_000_000_000,
    details: { description: ['files:2', '季度报告.docx', '预算.xlsx'] },
  }])

  const many = sandbox.documentsActivityItems({
    title: '报告',
    status: 'done',
    updatedAt: 5,
    files: Array.from({ length: 8 }, (_, index) => ({ name: `file-${index}.docx` })),
  }, t)
  assert.equal(many[0].details.description.length, 8)
  assert.equal(many[0].details.description[0], 'files:8')
  assert.equal(many[0].details.description[7], 'more:2')

  const empty = sandbox.documentsActivityItems({ status: 'weird' }, t)
  assert.equal(empty[0].status, 'inactive')
  assert.equal(empty[0].text, 'documentsActivityFallback')
  assert.equal(empty[0].time, null)
  assert.equal(empty[0].details, undefined)
})

test('the activity snapshot asks the Host for its Session while subscribed', async () => {
  const source = readFileSync(new URL('../client-src/68-documents-activity.js', import.meta.url), 'utf8')
  const calls = []
  const sandbox = {
    hostFetch: async (url) => {
      calls.push(String(url))
      return new Response(JSON.stringify({
        task: {
          title: '季度报告',
          status: 'running',
          updatedAt: 1_700_000_000_000,
          files: [{ name: '季度报告.docx' }],
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    tr: key => key,
    setTimeout,
    clearTimeout,
    AbortController,
    Response,
  }
  vm.createContext(sandbox)
  vm.runInContext(`${source}\n;globalThis.documentsActivitySnapshot = documentsActivitySnapshot`, sandbox, {
    filename: '68-documents-activity.js',
  })
  const snapshot = sandbox.documentsActivitySnapshot('session-ui')
  assert.deepEqual([...snapshot.getSnapshot()], [])
  let notifications = 0
  const unsubscribe = snapshot.subscribe(() => { notifications += 1 })
  try {
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.deepEqual(calls, ['/api/deepseek-chat/artifact/activity?sessionId=session-ui'])
    assert.equal(notifications, 1)
    const items = JSON.parse(JSON.stringify(snapshot.getSnapshot()))
    assert.equal(items.length, 1)
    assert.equal(items[0].text, '季度报告')
    assert.equal(items[0].status, 'running')
    assert.equal(items[0].time, 1_700_000_000_000)
    assert.deepEqual(items[0].details.description, ['documentsActivityFiles', '季度报告.docx'])
  } finally {
    unsubscribe()
  }
})
