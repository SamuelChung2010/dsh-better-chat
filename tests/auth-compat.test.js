import test from 'node:test'
import assert from 'node:assert/strict'
import { ApiError, authSnapshot, resolveAuth, streamMessage } from '../lib/api.js'

const settings = (patch = {}) => ({
  baseURL: 'https://api.deepseek.com/anthropic/v1',
  authMode: 'auto',
  ...patch,
})

function contextWith({
  chatKey,
  dshKey,
  accountConfigured = false,
  accountState,
  accountHeaders,
  deepseekAuth,
} = {}) {
  const values = { DEEPSEEK_CHAT_API_KEY: chatKey, DEEPSEEK_API_KEY: dshKey }
  return {
    get(name) {
      if (name === 'credentials') {
        return {
          async resolve(ref) {
            const value = values[ref]
            return typeof value === 'string' && value !== '' ? { value, source: 'stored' } : undefined
          },
          async describe(ref) {
            return { configured: typeof values[ref] === 'string' && values[ref] !== '' }
          },
          async set() {},
          async unset() {},
        }
      }
      if (name === 'deepseekAuth') {
        if (deepseekAuth !== undefined) return deepseekAuth
        return {
          candidates() {
            return [{
              kind: 'account',
              configured: async () => accountConfigured,
            }]
          },
          async authorize() {
            throw new Error('authorize must not run during a snapshot')
          },
        }
      }
      if (name === 'deepseekAccount') {
        return {
          async getState() {
            if (accountState === undefined) throw new Error('no state interface')
            return { status: accountState }
          },
          async resolveRequestCredential() {
            if (accountHeaders === undefined) return undefined
            return {
              headers: accountHeaders,
              revoked: new AbortController().signal,
              reject: async () => {},
            }
          },
        }
      }
      return undefined
    },
  }
}

test('authSnapshot reads account availability from deepseekAuth.candidates without exposing secrets', async () => {
  const cases = [
    {
      name: 'account only',
      input: { accountConfigured: true },
      expected: { ready: true, source: 'account', accountSignedIn: true },
    },
    {
      name: 'API key only',
      input: { chatKey: 'sk-chat-secret', accountConfigured: false },
      expected: { ready: true, source: 'chat-key', accountSignedIn: false },
    },
    {
      name: 'account and Chat key',
      input: { chatKey: 'sk-chat-secret', accountConfigured: true },
      expected: { ready: true, source: 'chat-key', accountSignedIn: true },
    },
    {
      name: 'DSH key only',
      input: { dshKey: 'sk-dsh-secret', accountConfigured: false },
      expected: { ready: true, source: 'dsh-key', accountSignedIn: false },
    },
    {
      name: 'signed out',
      input: { accountConfigured: false },
      expected: { ready: false, source: null, accountSignedIn: false },
    },
  ]
  for (const item of cases) {
    const ctx = contextWith(item.input)
    const snapshot = await authSnapshot(ctx, settings())
    for (const [key, value] of Object.entries(item.expected)) {
      assert.equal(snapshot[key], value, `${item.name}: ${key}`)
    }
    const serialized = JSON.stringify(snapshot)
    assert.equal(serialized.includes('sk-chat-secret'), false)
    assert.equal(serialized.includes('sk-dsh-secret'), false)
    assert.equal(serialized.includes('x-dsh-auth-token'), false)
  }
})

test('authSnapshot keeps explicit account and API-key modes authoritative', async () => {
  const ctx = contextWith({ chatKey: 'sk-chat', dshKey: 'sk-dsh', accountConfigured: true })
  const accountMode = await authSnapshot(ctx, settings({ authMode: 'account' }))
  assert.equal(accountMode.ready, true)
  assert.equal(accountMode.source, 'account')
  assert.equal(accountMode.accountSignedIn, true)

  const keyMode = await authSnapshot(ctx, settings({ authMode: 'api-key' }))
  assert.equal(keyMode.ready, true)
  assert.equal(keyMode.source, 'chat-key')
  assert.equal(keyMode.accountSignedIn, true)

  const accountOnly = await authSnapshot(
    contextWith({ accountConfigured: true }),
    settings({ authMode: 'api-key' }),
  )
  assert.equal(accountOnly.ready, false)
  assert.equal(accountOnly.source, null)
  assert.equal(accountOnly.accountSignedIn, true)
})

test('account availability falls back to new account interfaces and never calls resolveToken', async () => {
  const stored = await authSnapshot(
    contextWith({ deepseekAuth: {}, accountState: 'credential-stored' }),
    settings(),
  )
  assert.equal(stored.accountSignedIn, true)
  assert.equal(stored.ready, true)
  assert.equal(stored.source, 'account')

  let legacyCalled = false
  const legacyOnly = await authSnapshot({
    get(name) {
      if (name === 'credentials') return { async describe() { return { configured: false } } }
      if (name === 'deepseekAccount') {
        return {
          async resolveToken() {
            legacyCalled = true
            throw new Error('legacy interface must not be called')
          },
        }
      }
      return undefined
    },
  }, settings())
  assert.equal(legacyOnly.accountSignedIn, false)
  assert.equal(legacyOnly.ready, false)
  assert.equal(legacyCalled, false)
})

test('direct account authorization uses resolveRequestCredential headers verbatim', async () => {
  const calls = []
  const fullHeaders = {
    'x-dsh-auth-token': 'account-token',
    'x-client-identity': 'desktop',
    'x-client-version': '0.4.0-rc.1',
  }
  const ctx = contextWith({
    chatKey: 'sk-chat',
    dshKey: 'sk-dsh',
    deepseekAuth: undefined,
  })
  const originalGet = ctx.get
  ctx.get = (name) => {
    if (name === 'deepseekAccount') {
      return {
        async resolveRequestCredential(url) {
          calls.push(url)
          return {
            headers: fullHeaders,
            credentialHeaders: { 'x-dsh-auth-token': 'account-token' },
            revoked: new AbortController().signal,
            reject: async () => {},
          }
        },
      }
    }
    return originalGet(name)
  }
  // Remove deepseekAuth so the direct Host-built credential path is exercised.
  const directCtx = {
    get(name) {
      if (name === 'deepseekAuth') return undefined
      return ctx.get(name)
    },
  }
  const auth = await resolveAuth(directCtx, settings({ authMode: 'account' }))
  assert.equal(auth.source, 'account')
  assert.equal(auth.url, 'https://api.deepseek.com/anthropic/v1/messages')
  assert.deepEqual(auth.headers, fullHeaders)
  assert.deepEqual(calls, ['https://api.deepseek.com/anthropic/v1/messages'])
})

test('deepseekAuth authorization keeps every Host header and reports a rejected credential', async () => {
  const revocation = new AbortController()
  let rejected = 0
  const fullHeaders = {
    authorization: 'Bearer service-token',
    'x-client-platform': 'desktop',
  }
  let capturedInit
  const fetchImpl = async (url, init) => {
    capturedInit = init
    return new Response(JSON.stringify({ error: { message: 'expired' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' },
    })
  }
  const ctx = {
    get(name) {
      if (name !== 'deepseekAuth') return undefined
      return {
        candidates() { return [] },
        async authorize() {
          return {
            kind: 'account',
            endpoint: 'https://api.deepseek.com/anthropic/v1/messages',
            headers: fullHeaders,
            revoked: revocation.signal,
            reject: async () => { rejected += 1 },
          }
        },
      }
    },
  }
  const auth = await resolveAuth(ctx, settings({ authMode: 'account' }))
  assert.deepEqual(auth.headers, fullHeaders)
  await assert.rejects(
    (async () => {
      for await (const _event of streamMessage({
        baseURL: settings().baseURL,
        auth,
        body: { model: 'deepseek-flash', messages: [] },
        fetchImpl,
      })) { /* consume */ }
    })(),
    error => error instanceof ApiError && error.status === 401,
  )
  assert.equal(capturedInit.headers.authorization, 'Bearer service-token')
  assert.equal(capturedInit.headers['x-client-platform'], 'desktop')
  assert.equal(rejected, 1)
})

test('a missing deepseekAuth still falls back to local credentials in priority order', async () => {
  const unavailable = { async authorize() { return undefined } }
  const chat = await resolveAuth(contextWith({
    chatKey: 'sk-chat',
    dshKey: 'sk-dsh',
    accountHeaders: { 'x-dsh-auth-token': 'account-token' },
    deepseekAuth: unavailable,
  }), settings())
  assert.equal(chat.source, 'chat-key')

  const dsh = await resolveAuth(contextWith({
    dshKey: 'sk-dsh',
    accountHeaders: { 'x-dsh-auth-token': 'account-token' },
    deepseekAuth: unavailable,
  }), settings())
  assert.equal(dsh.source, 'dsh-key')

  const account = await resolveAuth(contextWith({
    accountHeaders: { 'x-dsh-auth-token': 'account-token' },
    deepseekAuth: unavailable,
  }), settings())
  assert.equal(account.source, 'account')
})
