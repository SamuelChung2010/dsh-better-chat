/**
 * Read aloud: play one finished assistant reply through DeepSeek speech
 * synthesis.
 *
 * The Host owns the API call and returns a WAV, so the page only streams the
 * text it already shows and plays the returned audio. One player exists at a
 * time: starting a reply stops whichever one is speaking.
 */

/** Only the latest request may play, even if the transport ignores abort. */
let activeReadAloud = null

function stopReadAloud(entry) {
  if (!entry || activeReadAloud !== entry) return
  activeReadAloud = null
  entry.owner.current = null
  entry.controller.abort()
  if (entry.audio) {
    entry.audio.onended = null
    entry.audio.onerror = null
    entry.audio.pause()
  }
  if (entry.url) URL.revokeObjectURL(entry.url)
  entry.setState('idle')
}

function IconSpeaker({ size = 14 }) {
  return h('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.8,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  },
    h('path', { d: 'M4.5 9.5v5h3l4.5 3.5v-12l-4.5 3.5h-3z' }),
    h('path', { d: 'M15.5 9a4.2 4.2 0 0 1 0 6' }),
    h('path', { d: 'M18 6.5a7.5 7.5 0 0 1 0 11' }),
  )
}

/**
 * The read-aloud control in one reply's action row.
 * @param text - the reply body already computed for copying.
 */
function ReadAloudButton({ text }) {
  const t = useT()
  const [state, setState] = React.useState('idle')
  const owner = React.useRef(null)
  React.useEffect(() => () => stopReadAloud(owner.current), [text])

  const toggle = async () => {
    if (owner.current) {
      stopReadAloud(owner.current)
      return
    }
    stopReadAloud(activeReadAloud)
    const entry = { owner, setState, controller: new AbortController(), audio: null, url: null }
    owner.current = entry
    activeReadAloud = entry
    const fail = (message = t('ttsFailed')) => {
      if (activeReadAloud !== entry) return
      stopReadAloud(entry)
      chatStore.toast(message, 'error')
    }
    setState('loading')
    try {
      const response = await hostFetch('/api/deepseek-chat/tts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: entry.controller.signal,
      })
      if (activeReadAloud !== entry) return
      if (!response.ok) {
        let message = `HTTP ${response.status}`
        try {
          const info = await response.json()
          if (typeof info?.error?.message === 'string' && info.error.message !== '') message = info.error.message
        } catch {
          // Keep the status fallback.
        }
        fail(message)
        return
      }
      const blob = await response.blob()
      if (activeReadAloud !== entry) return
      entry.url = URL.createObjectURL(blob)
      entry.audio = new Audio(entry.url)
      entry.audio.onended = () => stopReadAloud(entry)
      entry.audio.onerror = () => fail()
      await entry.audio.play()
      if (activeReadAloud !== entry) return
      setState('playing')
      if (response.headers.get('x-dsh-chat-tts-truncated') === '1') chatStore.toast(t('ttsTruncated'), 'info')
    } catch {
      fail()
    }
  }

  const label = state === 'playing' ? t('ttsStop') : state === 'loading' ? t('ttsLoading') : t('ttsRead')
  return h('button', {
    type: 'button',
    className: cx('dsc-msg-action', state === 'playing' && 'is-active'),
    title: state === 'loading' ? t('ttsStop') : label,
    'aria-label': state === 'loading' ? t('ttsStop') : label,
    onClick: () => { void toggle() },
  },
    state !== 'idle' ? h(Icon, { name: 'stop', size: 14 }) : h(IconSpeaker, { size: 14 }),
    h('span', null, label),
  )
}
