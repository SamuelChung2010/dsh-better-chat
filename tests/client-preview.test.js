/**
 * Preview state-machine tests: the Host's framed page batches become cached page
 * renders, zoom stays inside its contract, and the official DSH preview receives
 * the previewed file's Session address. The built client bundle is loaded through
 * its test hook, like client-store.test.js; run `node tools/build-client.js` first.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const HostURL = URL
let captured = null
let definition = null
let created = []
let revoked = []
let opened = []
let requests = []
let failNext = false
let totalPages = 3

class FakeBlob {
  constructor(parts, options = {}) {
    this.parts = parts
    this.type = options.type
  }
}

class FakeURL extends HostURL {
  static createObjectURL() {
    const url = `blob:preview-${created.length + 1}`
    created.push(url)
    return url
  }

  static revokeObjectURL(url) {
    revoked.push(url)
  }
}

const React = {
  createElement(type, props) { return { type, props: { ...(props ?? {}) } } },
  Fragment: Symbol('Fragment'),
  useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
  useEffect() {},
  useLayoutEffect() {},
  useMemo(factory) { return factory() },
  useCallback(fn) { return fn },
  useRef(initial) { return { current: initial } },
  useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  memo(component) { return component },
}

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  document: {
    baseURI: 'http://127.0.0.1:52345/',
    head: { appendChild() {} },
    body: { appendChild() {} },
    documentElement: { dataset: {} },
    createElement() {
      return { setAttribute() {}, appendChild() {}, remove() {}, addEventListener() {}, removeEventListener() {}, style: {} }
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector() { return null },
    querySelectorAll() { return [] },
  },
  location: { protocol: 'http:', origin: 'http://127.0.0.1:52345' },
  navigator: { language: 'en-US', languages: ['en-US'], platform: 'Win32' },
  localStorage: { getItem() { return null }, setItem() {} },
  fetch: async input => fakePreview(input),
  URL: FakeURL,
  Blob: FakeBlob,
  addEventListener() {},
  removeEventListener() {},
  innerWidth: 1200,
  __DSC_TEST_HOOK__: value => { captured = value },
}

/** One Host framed batch, built exactly like `lib/service.js` encodes it. */
function batchBytes(images) {
  const total = images.reduce((sum, image) => sum + image.png.byteLength, 0)
  const buffer = new ArrayBuffer(8 + images.length * 16 + total)
  const view = new DataView(buffer)
  const bytes = new Uint8Array(buffer)
  view.setUint32(0, 0x44534350)
  view.setUint32(4, images.length)
  let offset = 8
  for (const image of images) {
    view.setUint32(offset, image.page ?? 0)
    view.setUint32(offset + 4, image.width ?? 0)
    view.setUint32(offset + 8, image.height ?? 0)
    view.setUint32(offset + 12, image.png.byteLength)
    bytes.set(image.png, offset + 16)
    offset += 16 + image.png.byteLength
  }
  return buffer
}

function fakeResponse(buffer, headers = {}, status = 200) {
  const fields = {}
  for (const [name, value] of Object.entries(headers)) fields[name.toLowerCase()] = value
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => (Object.hasOwn(fields, String(name).toLowerCase()) ? fields[String(name).toLowerCase()] : null) },
    async arrayBuffer() { return buffer },
  }
}

/** Serve a three-page deck: the requested run rendered at the request's page numbers. */
function fakePreview(input) {
  const params = new HostURL(String(input)).searchParams
  requests.push({
    page: params.get('page'),
    count: params.get('count'),
    dpi: params.get('dpi'),
    file: params.get('file'),
  })
  if (failNext) return fakeResponse(new ArrayBuffer(0), {}, 422)
  const page = Math.max(1, Number(params.get('page') ?? '1') || 1)
  const count = Math.max(1, Number(params.get('count') ?? '1') || 1)
  const images = Array.from({ length: count }, (_value, index) => ({
    page: page + index,
    width: 800,
    height: 1000,
    png: new Uint8Array([137, 80, 78, 71, page + index]),
  }))
  return fakeResponse(batchBytes(images), {
    'x-page-count': String(totalPages),
    'x-missing-fonts': encodeURIComponent('Courier'),
    'x-file-session': encodeURIComponent('session-1'),
    'x-file-path': encodeURIComponent('C:\\Docs\\deck.pptx'),
  })
}

sandbox.window = sandbox
sandbox.globalThis = sandbox
sandbox.window.__ModuleLoader__ = { load: value => { definition = value } }
vm.createContext(sandbox)
vm.runInContext(fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8'), sandbox, { filename: 'client.js' })
if (definition === null) throw new Error('client bundle did not register; run node tools/build-client.js')

const sidebar = {
  openResource(address, options) { opened.push({ address, options }) },
}
const plugin = definition.factory(name => {
  if (name === 'react') return React
  throw new Error(`unexpected require ${name}`)
})
plugin.apply({
  effect(callback) { callback(); return () => {} },
  get(name) { return name === 'sidebarRight' ? sidebar : undefined },
  locale: {
    register() { return () => {} },
    bind() { return key => key },
    subscribe() { return () => {} },
    getSnapshot() { return { active: 'en' } },
  },
  slots: { inject(_name, callback) { callback() }, register(_options, component) { return component } },
})
if (captured === null) throw new Error('the client bundle did not call the test hook')

const { chatStore, chatActions, sessionFileAddress, readPreviewFrames, dshPreviewAvailable } = captured
const initialState = chatStore.state
// A source checkout keeps the previously built client.js; the preview assertions
// only run once `node tools/build-client.js` has produced the matching bundle.
const skip = typeof sessionFileAddress !== 'function' || typeof readPreviewFrames !== 'function'
  ? 'run node tools/build-client.js to build the preview client'
  : false
const previewTest = (name, fn) => test(name, { skip }, fn)

function reset() {
  captured.chatStore.state = { ...initialState }
  created = []
  revoked = []
  opened = []
  requests = []
  failNext = false
  totalPages = 3
}

async function until(predicate, label) {
  for (let index = 0; index < 400; index += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function documentFile() {
  return { name: 'deck.pptx', relPath: 'files/deck.pptx', kind: 'slides' }
}

previewTest('session file addresses follow the shared dsh-resource grammar', () => {
  assert.equal(
    sessionFileAddress('session 1', 'C:\\Users\\Zhong\\文档\\a b.docx'),
    'dsh-resource://file/session/session%201/C:/Users/Zhong/%E6%96%87%E6%A1%A3/a%20b.docx',
  )
  assert.equal(
    sessionFileAddress('s1', '/tmp/notes/report.pdf'),
    'dsh-resource://file/session/s1//tmp/notes/report.pdf',
  )
})

previewTest('the framed page batch decodes page, size, and bytes', () => {
  const buffer = batchBytes([
    { page: 1, width: 800, height: 1000, png: new Uint8Array([1, 2, 3]) },
    { page: 2, width: 800, height: 1000, png: new Uint8Array([4, 5]) },
  ])
  const frames = readPreviewFrames(buffer)
  assert.equal(frames.length, 2)
  assert.deepEqual([...frames.map(frame => frame.page)], [1, 2])
  assert.deepEqual([...frames.map(frame => frame.width)], [800, 800])
  assert.deepEqual([...frames[0].bytes], [1, 2, 3])
  assert.deepEqual([...frames[1].bytes], [4, 5])
  assert.throws(() => readPreviewFrames(new ArrayBuffer(4)), /invalid preview response/)
  const truncated = buffer.slice(0, 20)
  assert.throws(() => readPreviewFrames(truncated), /preview response/)
})

previewTest('opening a preview loads the first page, then warms the next pages in one batch', async () => {
  reset()
  chatActions.openArtifactPreview(documentFile(), 'c1')
  await until(() => Object.keys(chatStore.state.preview?.pages ?? {}).length === 3, 'three rendered pages')
  const preview = chatStore.state.preview
  assert.equal(preview.pageCount, 3)
  assert.equal(preview.loading, false)
  assert.equal(preview.error, '')
  assert.equal(preview.missingFonts, 'Courier')
  assert.equal(preview.sessionId, 'session-1')
  assert.equal(preview.path, 'C:\\Docs\\deck.pptx')
  assert.deepEqual(Object.keys(preview.pages).sort(), ['1', '2', '3'])
  assert.equal(preview.pages[1].width, 800)
  assert.equal(preview.pages[1].height, 1000)
  assert.equal(preview.url, preview.pages[1].url)
  assert.equal(created.length, 3)
  // One page learns the real page count, then one batch renders pages 2 and 3.
  assert.deepEqual(requests.map(request => `${request.page}:${request.count}`), ['1:1', '2:2'])
  assert.deepEqual(requests.map(request => request.dpi), ['210', '210'])
  assert.deepEqual(requests.map(request => request.file), ['files/deck.pptx', 'files/deck.pptx'])
})

previewTest('zoom and navigation stay inside the page and zoom contracts', async () => {
  reset()
  chatActions.openArtifactPreview(documentFile(), 'c1')
  await until(() => Object.keys(chatStore.state.preview?.pages ?? {}).length === 3, 'three rendered pages')
  chatActions.zoomArtifactPreview(0.25)
  assert.equal(chatStore.state.preview.zoom, 1.25)
  chatActions.setArtifactPreviewZoom(10)
  assert.equal(chatStore.state.preview.zoom, 3, 'zoom never exceeds 300%')
  chatActions.setArtifactPreviewZoom(0)
  assert.equal(chatStore.state.preview.zoom, 0.5, 'zoom never drops below 50%')
  chatActions.setArtifactPreviewZoom(1)
  assert.equal(chatStore.state.preview.zoom, 1)
  chatActions.goToArtifactPreviewPage(3)
  assert.equal(chatStore.state.preview.page, 3)
  assert.equal(chatStore.state.preview.url, chatStore.state.preview.pages[3].url)
  chatActions.goToArtifactPreviewPage(99)
  assert.equal(chatStore.state.preview.page, 3, 'navigation clamps to the last page')
  chatActions.goToArtifactPreviewPage(1)
  assert.equal(chatStore.state.preview.page, 1)
})

previewTest('the page cache stays bounded while the current page keeps its render', async () => {
  reset()
  totalPages = 60
  chatActions.openArtifactPreview(documentFile(), 'c1')
  await until(() => chatStore.state.preview?.pages?.[1] !== undefined, 'the first page')
  for (let page = 2; page <= 60; page += 1) {
    chatActions.goToArtifactPreviewPage(page)
    await until(() => chatStore.state.preview?.pages?.[page] !== undefined, `page ${page}`)
  }
  const retained = Object.keys(chatStore.state.preview.pages)
  assert.ok(retained.length <= 32, `render cache bounded, retained ${retained.length}`)
  assert.notEqual(chatStore.state.preview.pages[60], undefined, 'the current page keeps its render')
  assert.equal(chatStore.state.preview.pages[1], undefined, 'the farthest page left the cache')
  assert.ok(revoked.includes('blob:preview-1'), 'an evicted page render is released')
})

previewTest('a failed first batch reports the failure and a page retry recovers', async () => {
  reset()
  failNext = true
  chatActions.openArtifactPreview(documentFile(), 'c1')
  await until(() => chatStore.state.preview?.loading === false, 'the failed load')
  assert.equal(chatStore.state.preview.error, 'HTTP 422')
  assert.deepEqual({ ...chatStore.state.preview.pages }, {})
  failNext = false
  chatActions.retryArtifactPreviewPage(1)
  await until(() => Object.keys(chatStore.state.preview.pages ?? {}).length > 0, 'a recovered page')
  assert.equal(chatStore.state.preview.error, '')
})

previewTest('the official preview receives the file Session address and Chat closes', async () => {
  reset()
  chatActions.openArtifactPreview(documentFile(), 'c1')
  await until(() => Object.keys(chatStore.state.preview?.pages ?? {}).length === 3, 'three rendered pages')
  assert.equal(dshPreviewAvailable(), true)
  chatActions.openArtifactInDshPreview()
  assert.equal(opened.length, 1)
  assert.equal(opened[0].address, 'dsh-resource://file/session/session-1/C:/Docs/deck.pptx')
  assert.deepEqual({ ...opened[0].options }, { destination: 'sidebar' })
  assert.equal(chatStore.state.preview, null)
  assert.equal(chatStore.state.open, false)
  assert.equal(revoked.length, 3, 'every page render is released when the dialog leaves')
})

previewTest('closing a preview releases every rendered page', async () => {
  reset()
  chatActions.openArtifactPreview(documentFile(), 'c1')
  await until(() => Object.keys(chatStore.state.preview?.pages ?? {}).length === 3, 'three rendered pages')
  chatActions.closeArtifactPreview()
  assert.equal(chatStore.state.preview, null)
  assert.deepEqual(revoked.sort(), created.sort())
})
