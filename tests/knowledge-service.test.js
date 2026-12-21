/**
 * End-to-end knowledge base wiring: the folder route, the per-conversation
 * selection, and the read-only excerpts that reach the model request.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ChatStore } from '../lib/store.js'
import { ChatService } from '../lib/service.js'
import { buildZip } from './support/export-fixture.js'

function replyEvents(text) {
  const usage = { input_tokens: 5, output_tokens: 2 }
  return [
    { type: 'message_start', message: { id: 'msg', model: 'deepseek-flash', usage } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage },
    { type: 'message_stop' },
  ]
}

function sseResponse(events) {
  const body = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
  const encoder = new TextEncoder()
  return new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(body))
      controller.close()
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

async function setup(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-kb-service-'))
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-kb-course-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const routes = new Map()
  const ctx = {
    logger: { warn() {}, info() {} },
    get(name) {
      if (name === 'credentials') {
        return {
          async resolve(ref) { return ref === 'DEEPSEEK_CHAT_API_KEY' ? { value: 'sk-test' } : undefined },
          async describe() { return { configured: true } },
          async set() {},
          async unset() {},
        }
      }
      return undefined
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return () => routes.delete(route.path)
        },
      },
    },
  }
  const service = new ChatService(ctx, { baseURL: 'https://api.deepseek.com/anthropic/v1' })
  service.registerRoutes()
  await service.ready()
  t.after(async () => {
    await service.dispose()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
    await fs.rm(folder, { recursive: true, force: true })
  })

  const slide = text => `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
  const deck = path.join(folder, 'Unit 13 Electromagnetic Induction.pptx')
  await fs.writeFile(deck, buildZip([
    { name: 'ppt/slides/slide1.xml', data: slide('Unit 13 Electromagnetic Induction') },
    { name: 'ppt/slides/slide4.xml', data: slide('Faraday law and Lenz law') },
  ]))

  const call = async (routePath, body) => {
    const route = routes.get(routePath)
    assert.equal(route !== undefined, true, `route ${routePath} is registered`)
    const response = await route.fetch(new Request(`http://127.0.0.1${routePath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))
    return { status: response.status, value: await response.json() }
  }
  const conversation = async body => {
    const result = await call('/api/deepseek-chat/conversation', body)
    assert.equal(result.status, 200, JSON.stringify(result.value))
    return result.value
  }
  const stream = async (body) => {
    const response = await routes.get('/api/deepseek-chat/stream').fetch(new Request('http://127.0.0.1/api/deepseek-chat/stream', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }))
    assert.equal(response.status, 200, `stream status ${response.status}: ${await response.clone().text()}`)
    const items = (await response.text()).split('\n').map(line => line.trim()).filter(Boolean).map(line => JSON.parse(line))
    await new Promise(resolve => setTimeout(resolve, 20))
    return items
  }
  return { home, folder, deck, service, call, conversation, stream }
}

test('knowledge selection is stored per conversation and only excerpts reach the model', async (t) => {
  const env = await setup(t)
  const created = await env.conversation({ action: 'create' })
  const firstId = created.conversation.id
  assert.deepEqual(created.conversation.knowledgeBaseIds, [])

  const added = await env.call('/api/deepseek-chat/knowledge', {
    action: 'add',
    path: env.folder,
    conversationId: firstId,
  })
  assert.equal(added.status, 200, JSON.stringify(added.value))
  const base = added.value.base
  assert.equal(base.name, path.basename(env.folder))
  assert.deepEqual(added.value.selected, [base.id])

  const before = await fs.readFile(env.deck)
  const requests = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return sseResponse(replyEvents('answered from the local deck'))
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const items = await env.stream({
    conversationId: firstId,
    text: '讲解 AP Physics 2 Unit 13 的 Faraday law',
    locale: 'zh',
    knowledgeBaseIds: [base.id],
  })
  const chatRequest = requests.find(body => Array.isArray(body.messages)
    && body.messages.some(message => message.role === 'user' && typeof message.content === 'string' && message.content.includes('Faraday')))
  assert.ok(chatRequest !== undefined)
  assert.match(chatRequest.system, /本地知识库资料/)
  assert.match(chatRequest.system, /Unit 13 Electromagnetic Induction\.pptx/)
  assert.match(chatRequest.system, /Faraday law/)
  assert.match(chatRequest.system, /幻灯片/)

  const start = items.find(item => item.type === 'start')
  const assistant = start.messages.find(message => message.role === 'assistant')
  assert.equal(assistant.knowledge.empty, false)
  assert.equal(assistant.knowledge.sources[0].name, 'Unit 13 Electromagnetic Induction.pptx')
  assert.ok(assistant.knowledge.sources[0].pages.includes(4))
  const done = items.find(item => item.type === 'done')
  assert.equal(done.message.knowledge.sources.length, 1)

  // Persisted selection, and nothing written to the courseware itself.
  const loaded = await env.conversation({ action: 'get', id: firstId })
  assert.deepEqual(loaded.conversation.knowledgeBaseIds, [base.id])
  assert.deepEqual(await fs.readFile(env.deck), before)

  // Another conversation starts with no knowledge base and sends no block.
  const second = await env.conversation({ action: 'create' })
  const secondId = second.conversation.id
  assert.deepEqual(second.conversation.knowledgeBaseIds, [])
  requests.length = 0
  await env.stream({
    conversationId: secondId,
    text: 'AP Physics 2 Unit 13',
    locale: 'zh',
    knowledgeBaseIds: [],
  })
  const secondRequest = requests.find(body => Array.isArray(body.messages)
    && body.messages.some(message => message.role === 'user' && typeof message.content === 'string' && message.content.includes('AP Physics 2')))
  assert.ok(secondRequest !== undefined)
  assert.equal(secondRequest.system.includes('本地知识库资料'), false)

  // Removing the base clears it from every stored conversation.
  const removed = await env.call('/api/deepseek-chat/knowledge', { action: 'remove', id: base.id, conversationId: firstId })
  assert.equal(removed.status, 200, JSON.stringify(removed.value))
  assert.deepEqual(removed.value.bases, [])
  const after = await env.conversation({ action: 'get', id: firstId })
  assert.deepEqual(after.conversation.knowledgeBaseIds, [])
})

test('no matching material produces an explicit no-result instruction', async (t) => {
  const env = await setup(t)
  const created = await env.conversation({ action: 'create' })
  const id = created.conversation.id
  const added = await env.call('/api/deepseek-chat/knowledge', {
    action: 'add',
    path: env.folder,
    conversationId: id,
  })
  const base = added.value.base

  const requests = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return sseResponse(replyEvents('没有找到相关资料。'))
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const items = await env.stream({
    conversationId: id,
    text: '量子场论的路径积分与重整化',
    locale: 'zh',
    knowledgeBaseIds: [base.id],
  })
  const chatRequest = requests.find(body => Array.isArray(body.messages)
    && body.messages.some(message => message.role === 'user' && typeof message.content === 'string' && message.content.includes('重整化')))
  assert.ok(chatRequest !== undefined)
  assert.match(chatRequest.system, /没有找到/)
  assert.match(chatRequest.system, /不要编造/)
  const start = items.find(item => item.type === 'start')
  assert.equal(start.messages.find(message => message.role === 'assistant').knowledge.empty, true)
})

test('a course overview keeps numbered slides through the model request and saved history', async t => {
  const env = await setup(t)
  await fs.writeFile(env.deck, buildZip(Array.from({ length: 18 }, (_, i) => ({
    name: `ppt/slides/slide${i + 1}.xml`,
    data: `<p:sld><a:p><a:r><a:t>Example ${i + 1} ${'demo '.repeat(38)}</a:t></a:r></a:p></p:sld>`,
  }))))
  await fs.writeFile(path.join(env.folder, 'Unit 130 22222222.txt'), 'wrong unit')
  const { conversation: { id } } = await env.conversation({ action: 'create' })
  const added = await env.call('/api/deepseek-chat/knowledge', {
    action: 'add', path: env.folder, conversationId: id,
  })
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body))
    return sseResponse(replyEvents('Course overview'))
  })
  const items = await env.stream({
    conversationId: id, text: '整理 Unit 13 的所有知识点和公式', locale: 'zh', knowledgeBaseIds: [added.value.base.id],
  })
  const result = items.find(item => item.type === 'done').message.knowledge
  assert.equal(result.partial, false)
  assert.equal(result.sources.length, 1)
  const system = requests.find(req => req.system?.includes('本地知识库资料')).system
  for (let i = 1; i <= 18; i++) assert.ok(system.includes(`[幻灯片 ${i}] Example ${i} `))
  assert.match(system, /本文件共 18 张幻灯片，本次提供了其中 18 页的提取文本/)
  assert.match(system, /不要混入历史对话中其他文件/)
  assert.doesNotMatch(system, /本次读取的片段未覆盖/)
  assert.doesNotMatch(system, /wrong unit/)
  const store = await new ChatStore(env.service.store.directory).load()
  const assistant = store.getConversation(id).messages.find(message => message.role === 'assistant')
  assert.deepEqual(assistant.knowledge.sources[0].pages, Array.from({ length: 18 }, (_, i) => i + 1))
})

test('partial knowledge coverage survives streaming and reopening a conversation', async t => {
  const env = await setup(t)
  const { conversation: { id } } = await env.conversation({ action: 'create' })
  const added = await env.call('/api/deepseek-chat/knowledge', {
    action: 'add', path: env.folder, conversationId: id,
  })
  t.mock.method(env.service.knowledge, 'retrieve', async () => ({
    block: 'Search incomplete', sources: [], partial: true,
  }))
  t.mock.method(globalThis, 'fetch', async () => sseResponse(replyEvents('Search incomplete')))
  const items = await env.stream({
    conversationId: id, text: 'refraction', locale: 'en', knowledgeBaseIds: [added.value.base.id],
  })
  const done = items.find(item => item.type === 'done')
  assert.equal(done.message.knowledge.partial, true)
  const store = await new ChatStore(env.service.store.directory).load()
  const assistant = store.getConversation(id).messages.find(message => message.role === 'assistant')
  assert.equal(assistant.knowledge.partial, true)
  assert.equal(assistant.knowledge.empty, true)
})
