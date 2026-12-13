/**
 * Read aloud: play one finished assistant reply through DeepSeek speech
 * synthesis.
 *
 * The Host owns the API call and returns a WAV, so the page only streams the
 * text it already shows and plays the returned audio. One player exists at a
 * time: starting a reply stops whichever one is speaking.
 */

/** The reply currently speaking, or null. */
let activeReadAloud = null

function stopReadAloud(entry = activeReadAloud) {
  if (entry === null || entry === undefined) return
  if (activeReadAloud === entry) activeReadAloud = null
  try {
    entry.audio.pause()
    entry.audio.currentTime = 0
  } catch {
    // The element may already be detached.
  }
  URL.revokeObjectURL(entry.url)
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
  const mounted = React.useRef(true)
  React.useEffect(() => () => {
    mounted.current = false
    stopReadAloud()
  }, [])

  const toggle = async () => {
    if (state === 'playing' || state === 'loading') {
      stopReadAloud()
      if (mounted.current) setState('idle')
      return
    }
    setState('loading')
    try {
      const response = await hostFetch('/api/deepseek-chat/tts', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text }),
      })
      if (!response.ok) {
        let message = `HTTP ${response.status}`
        try {
          const info = await response.json()
          if (typeof info?.error?.message === 'string' && info.error.message !== '') message = info.error.message
        } catch {
          // Keep the status fallback.
        }
        throw new Error(message)
      }
      const url = URL.createObjectURL(await response.blob())
      const audio = new Audio(url)
      const entry = { audio, url }
      stopReadAloud()
      activeReadAloud = entry
      audio.onended = () => {
        if (activeReadAloud === entry) {
          activeReadAloud = null
          URL.revokeObjectURL(url)
          if (mounted.current) setState('idle')
        }
      }
      audio.onerror = () => {
        stopReadAloud(entry)
        if (mounted.current) {
          setState('idle')
          chatStore.toast(t('ttsFailed'), 'error')
        }
      }
      await audio.play()
      if (!mounted.current) {
        stopReadAloud(entry)
        return
      }
      setState('playing')
      if (response.headers.get('x-dsh-chat-tts-truncated') === '1') chatStore.toast(t('ttsTruncated'), 'info')
    } catch (error) {
      stopReadAloud()
      if (mounted.current) {
        setState('idle')
        chatStore.toast(t('ttsFailed'), 'error')
      }
    }
  }

  const label = state === 'playing' ? t('ttsStop') : state === 'loading' ? t('ttsLoading') : t('ttsRead')
  return h('button', {
    type: 'button',
    className: cx('dsc-msg-action', state === 'playing' && 'is-active'),
    title: label,
    'aria-label': label,
    disabled: state === 'loading',
    onClick: () => { void toggle() },
  },
    state === 'playing' ? h(Icon, { name: 'stop', size: 14 }) : h(IconSpeaker, { size: 14 }),
    h('span', null, label),
  )
}
