import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { setImmediate } from 'node:timers/promises'
import vm from 'node:vm'

// Render the two controls once. Deliberately let aborted fetches resolve late,
// as an embedded transport may deliver responses even after cancellation.
function controls() {
  const requests = [], players = [], revoked = [], errors = []
  let current
  const context = vm.createContext({
    AbortController,
    React: {
      useRef: () => ({ current: null }),
      useEffect: effect => { current.unmount = effect() },
      useState(initial) {
        const button = current
        return [initial, state => { button.state = state }]
      },
    },
    h: (_, props) => props, cx: () => '', useT: () => key => key,
    hostFetch: (_, { signal }) => new Promise(resolve => requests.push({ resolve, signal })),
    chatStore: { toast: message => errors.push(message) },
    URL: {
      createObjectURL: () => 'blob:' + players.length,
      revokeObjectURL: url => revoked.push(url),
    },
    Audio: class {
      constructor() { players.push(this) }
      async play() { this.playing = true }
      pause() { this.playing = false }
    },
  })
  vm.runInContext(readFileSync(new URL('../client-src/49-tts.js', import.meta.url), 'utf8'), context)
  function button(text) {
    current = {}
    current.click = context.ReadAloudButton({ text }).onClick
    return current
  }
  return { a: button('A'), b: button('B'), requests, players, revoked, errors }
}

test('a late reply or unrelated unmount cannot stop a newer playback', async () => {
  const { a, b, requests, players, revoked, errors } = controls()
  a.click()
  b.click()
  assert.equal(requests[0].signal.aborted, true)
  assert.equal(a.state, 'idle')
  requests[1].resolve(new Response('B'))
  await setImmediate()
  requests[0].resolve(new Response('A'))
  await setImmediate()
  a.unmount()
  assert.equal(players.length, 1)
  assert.equal(players[0].playing, true)
  assert.equal(b.state, 'playing')
  b.unmount()
  assert.equal(players[0].playing, false)
  assert.deepEqual(revoked, ['blob:0'])
  assert.deepEqual(errors, [])
})

test('stop works during synthesis and the next request shows the Host error', async () => {
  const { a, requests, players, errors } = controls()
  a.click()
  a.click()
  assert.equal(requests[0].signal.aborted, true)
  requests[0].resolve(new Response('ignored'))
  a.click()
  requests[1].resolve(Response.json({ error: { message: 'API key required' } }, { status: 401 }))
  await setImmediate()
  assert.equal(a.state, 'idle')
  assert.equal(players.length, 0)
  assert.deepEqual(errors, ['API key required'])
})
