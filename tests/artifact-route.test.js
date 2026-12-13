import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatService } from '../lib/service.js'
import { pendingApprovalFor, registerArtifactSession } from '../lib/artifact/approval-bus.js'

async function withService(run) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-chat-artifact-route-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  let previewRequest = null
  const waterfall = new Map()
  const ctx = {
    logger: { warn() {} },
    on(name, listener, options) {
      waterfall.set(name, { listener, options })
      return () => {}
    },
    get(name) {
      if (name === 'officeKit') {
        return {
          async renderImages(request) {
            previewRequest = request
            const pages = Array.isArray(request.pages) ? request.pages : [1]
            if (pages.some(page => page > 3)) throw new Error('page outside the 3-page document')
            return {
              images: pages.map(page => ({
                png: new Uint8Array([137, 80, 78, 71, page]), width: 800, height: 1000, page,
              })),
              pageCount: 3,
              dpi: request.dpi ?? 144,
              missingFonts: ['Courier'],
            }
          },
        }
      }
      return undefined
    },
    connection: { fetch: { register() { return async () => {} } } },
    effect(callback) { callback(); return () => {} },
  }
  const service = new ChatService(ctx, {})
  await service.ready()
  try {
    await run({ service, home, preview: () => previewRequest, waterfall })
  } finally {
    await service.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
}

function uploadUrl(conversationId) {
  return `http://localhost/api/deepseek-chat/artifact/upload?conversationId=${conversationId}`
}

test('document routes copy, serve and preview within the conversation workspace', async () => {
  await withService(async ({ service, preview }) => {
    const conversation = await service.store.createConversation()
    const uploaded = await service.artifactUpload(new Request(uploadUrl(conversation.id), {
      method: 'POST',
      headers: { 'x-file-name': encodeURIComponent('预算.xlsx') },
      body: new Uint8Array([1, 2, 3, 4]),
    }))
    assert.equal(uploaded.file.name, '预算.xlsx')
    assert.equal(uploaded.file.relPath, 'uploads/预算.xlsx')
    assert.equal(uploaded.file.kind, 'excel')
    const taskRoot = await service.artifacts.taskRootFor(conversation.id, conversation.title)
    assert.equal(path.basename(path.dirname(taskRoot)), 'Documents')
    assert.ok(path.basename(taskRoot).startsWith('documents-'))
    assert.deepEqual(
      [...await fs.readFile(path.join(taskRoot, 'uploads', '预算.xlsx'))],
      [1, 2, 3, 4],
    )

    // A document in files/ can be downloaded and previewed as page 2.
    const files = path.join(taskRoot, 'files')
    await fs.mkdir(files, { recursive: true })
    await fs.writeFile(path.join(files, '报告.docx'), Buffer.from('docx-bytes'))
    const download = await service.artifactFile(new Request(
      `http://localhost/api/deepseek-chat/artifact/file?conversationId=${conversation.id}&file=${encodeURIComponent('files/报告.docx')}`,
    ))
    assert.equal(download.status, 200)
    assert.match(download.headers.get('content-type'), /wordprocessingml/)
    assert.equal(Buffer.from(await download.arrayBuffer()).toString(), 'docx-bytes')

    const image = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}&file=${encodeURIComponent('files/报告.docx')}&page=2`,
    ))
    assert.equal(image.status, 200)
    assert.equal(image.headers.get('content-type'), 'image/png')
    assert.equal(image.headers.get('x-page-count'), '3')
    assert.equal(decodeURIComponent(image.headers.get('x-missing-fonts')), 'Courier')
    assert.deepEqual([...new Uint8Array(await image.arrayBuffer())], [137, 80, 78, 71, 2])
    assert.equal(preview().extension, 'docx')
    assert.deepEqual(preview().pages, [2])
    assert.equal(preview().source.version.includes(':'), true)
    assert.equal(decodeURIComponent(image.headers.get('x-file-path')), path.join(files, '报告.docx'))
    // The owning Session is absent until a task created one, but the path is always named.
    assert.equal(image.headers.get('x-file-session'), '')

    // Escaping paths and unsupported types never reach Office Kit.
    const escaped = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}&file=${encodeURIComponent('../secret.docx')}`,
    ))
    assert.equal(escaped.status, 422)
    const unsupported = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}&file=${encodeURIComponent('files/报告.png')}`,
    ))
    assert.equal(unsupported.status, 415)

    // xlsx preview asks the engine for the workbook, not a page list.
    await fs.writeFile(path.join(files, '预算.xlsx'), Buffer.from('xlsx-bytes'))
    const sheet = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}&file=${encodeURIComponent('files/预算.xlsx')}`,
    ))
    assert.equal(sheet.status, 200)
    assert.equal(preview().extension, 'xlsx')
    assert.equal(preview().pages, undefined)
    // A worksheet is one area image, not one page per sheet.
    assert.equal(sheet.headers.get('x-page-count'), '1')
  })
})

test('preview batches render a page run and name the file for the official preview', async () => {
  await withService(async ({ service, preview }) => {
    const conversation = await service.store.createConversation()
    const taskRoot = await service.artifacts.taskRootFor(conversation.id, conversation.title)
    await fs.mkdir(path.join(taskRoot, 'files'), { recursive: true })
    const docPath = path.join(taskRoot, 'files', '季度汇报.pptx')
    await fs.writeFile(docPath, Buffer.from('pptx-bytes'))
    await fs.writeFile(path.join(taskRoot, 'meta.json'), JSON.stringify({ sessionId: 'session-preview' }))

    const response = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}`
      + `&file=${encodeURIComponent('files/季度汇报.pptx')}&page=2&count=2&dpi=900`,
    ))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/x-dsc-preview-pages')
    assert.equal(response.headers.get('x-page-count'), '3')
    // The Host clamps a request above its own raster ceiling.
    assert.equal(response.headers.get('x-render-dpi'), '280')
    assert.equal(decodeURIComponent(response.headers.get('x-file-session')), 'session-preview')
    assert.equal(decodeURIComponent(response.headers.get('x-file-path')), docPath)
    assert.deepEqual(preview().pages, [2, 3])
    assert.equal(preview().dpi, 280)

    const body = new Uint8Array(await response.arrayBuffer())
    assert.deepEqual([...body.subarray(0, 4)], [0x44, 0x53, 0x43, 0x50])
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
    assert.equal(view.getUint32(4), 2, 'the batch carries both pages')
    assert.equal(view.getUint32(8), 2, 'first page number')
    assert.equal(view.getUint32(12), 800, 'first page width')
    assert.equal(view.getUint32(16), 1000, 'first page height')
    assert.equal(view.getUint32(20), 5, 'first page PNG bytes')
    const second = 8 + 16 + 5
    assert.equal(view.getUint32(second), 3, 'second page number')
    assert.deepEqual([...body.subarray(second + 16)], [137, 80, 78, 71, 3])

    // A low resolution request is raised to the Host floor.
    const floor = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}`
      + `&file=${encodeURIComponent('files/季度汇报.pptx')}&page=1&count=1&dpi=10`,
    ))
    assert.equal(floor.headers.get('x-render-dpi'), '96')

    // A run past the last page retries as its first page alone instead of failing.
    const overshoot = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}`
      + `&file=${encodeURIComponent('files/季度汇报.pptx')}&page=3&count=3`,
    ))
    assert.equal(overshoot.status, 200)
    assert.deepEqual(preview().pages, [3])
    const only = new Uint8Array(await overshoot.arrayBuffer())
    const onlyView = new DataView(only.buffer, only.byteOffset, only.byteLength)
    assert.equal(onlyView.getUint32(4), 1, 'the retried batch holds the first page alone')
    assert.equal(onlyView.getUint32(8), 3)

    // A failed render still names the file, so the official preview stays reachable.
    const failed = await service.artifactPreview(new Request(
      `http://localhost/api/deepseek-chat/artifact/preview?conversationId=${conversation.id}`
      + `&file=${encodeURIComponent('files/季度汇报.pptx')}&page=4&count=1`,
    ))
    assert.equal(failed.status, 422)
    assert.equal(decodeURIComponent(failed.headers.get('x-file-session')), 'session-preview')
    assert.equal(decodeURIComponent(failed.headers.get('x-file-path')), docPath)
  })
})

test('the Host routes Documents approvals to the Chat card and delegates the rest', async () => {
  await withService(async ({ service, waterfall }) => {
    const conversation = await service.store.createConversation()
    const flow = waterfall.get('approval/request')
    assert.ok(flow !== undefined)
    assert.deepEqual(flow.options, { prepend: true })
    registerArtifactSession('session-approval', conversation.id)
    const outcome = flow.listener({
      agent: { id: 'session-approval' },
      toolName: 'bash',
      reason: 'run python',
      signal: new AbortController().signal,
    }, () => 'unavailable')
    await new Promise(resolve => setTimeout(resolve, 0))
    const pending = pendingApprovalFor('session-approval')
    assert.equal(pending.toolName, 'bash')
    const answered = await service.artifactApproval(new Request('http://localhost/api/deepseek-chat/artifact/approval', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversationId: conversation.id, key: pending.key, outcome: 'allowed-once' }),
    }))
    assert.deepEqual(answered, { answered: true })
    assert.equal(await outcome, 'allowed-once')

    // An ordinary Session keeps the native waterfall.
    assert.equal(await flow.listener({ agent: { id: 'other-session' }, toolName: 'bash' }, () => 'unavailable'), 'unavailable')
  })
})
