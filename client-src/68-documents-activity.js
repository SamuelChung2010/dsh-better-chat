/**
 * Session panel activity: one Chat document task, shown against the Documents
 * Agent Session it runs in.
 *
 * A Chat document task is not the Session the Chat UI is drawn in: it is a
 * separate Agent Session created inside the shared `Documents` workspace, and
 * its conversation workspace records the title, status and produced files. This
 * activity asks the Host for exactly that Session, so opening the Documents
 * Session in Agent mode lists the task in the Session panel and counts it on the
 * Session island while it runs. Every other Session answers with no task, so the
 * section stays hidden there.
 */

const DOCUMENTS_ACTIVITY_ID = 'deepseek-chat-documents'

/** Refresh cadence while the task runs or waits for approval. */
const DOCUMENTS_ACTIVITY_LIVE_MS = 5000

/** Refresh cadence for a settled or not-yet-recorded task. */
const DOCUMENTS_ACTIVITY_IDLE_MS = 20000

/** Produced files listed in the hover card before it summarizes the rest. */
const DOCUMENTS_ACTIVITY_FILE_LINES = 6

/** Every status the panel understands; the Host may report `inactive` for an unknown task. */
const DOCUMENTS_ACTIVITY_STATUSES = new Set([
  'running', 'attention', 'waiting', 'done', 'failed', 'canceled', 'inactive',
])

/**
 * Map one Host task payload onto the panel's activity item list.
 * @param task - `{ title, status, updatedAt, files }` from the Host, or null.
 * @param t - the Chat dictionary translator.
 * @returns one task item, or an empty list when this Session has no task.
 */
function documentsActivityItems(task, t = tr) {
  if (task === null || typeof task !== 'object') return []
  const rawStatus = typeof task.status === 'string' ? task.status : ''
  const status = DOCUMENTS_ACTIVITY_STATUSES.has(rawStatus) ? rawStatus : 'inactive'
  const title = typeof task.title === 'string' ? task.title.trim() : ''
  const files = Array.isArray(task.files) ? task.files : []
  const lines = []
  if (files.length > 0) {
    lines.push(t('documentsActivityFiles', { count: files.length }))
    for (const file of files.slice(0, DOCUMENTS_ACTIVITY_FILE_LINES)) {
      const name = file !== null && typeof file === 'object' && typeof file.name === 'string' ? file.name : ''
      if (name !== '') lines.push(name)
    }
    if (files.length > DOCUMENTS_ACTIVITY_FILE_LINES) {
      lines.push(t('documentsActivityMoreFiles', { count: files.length - DOCUMENTS_ACTIVITY_FILE_LINES }))
    }
  }
  return [{
    id: 'task',
    status,
    text: title !== '' ? title : t('documentsActivityFallback'),
    // Numeric: the panel ticks elapsed time while running and relative time once settled.
    time: typeof task.updatedAt === 'number' ? task.updatedAt : null,
    details: lines.length > 0 ? { description: lines } : undefined,
  }]
}

/**
 * The observable snapshot the Session panel subscribes to for one Session.
 *
 * It polls the Host only while subscribed, aborts an in-flight read when the
 * panel closes, and keeps its item array identity between equal reads so the
 * panel repaints nothing it already shows.
 * @param sessionId - the Session whose document task to report.
 * @returns the activity item snapshot for that Session.
 */
function documentsActivitySnapshot(sessionId) {
  let items = []
  let raw = null
  let timer = null
  let loading = false
  let controller = null
  let active = false
  const listeners = new Set()

  const notify = () => {
    for (const listener of [...listeners]) listener()
  }

  const schedule = (delayMs) => {
    if (!active) return
    if (timer !== null) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = null
      void load()
    }, delayMs)
  }

  const load = async () => {
    if (!active || loading) return
    loading = true
    controller = typeof AbortController === 'function' ? new AbortController() : null
    let task = null
    try {
      const response = await hostFetch(
        `/api/deepseek-chat/artifact/activity?sessionId=${encodeURIComponent(sessionId)}`,
        {
          method: 'GET',
          ...(controller === null ? {} : { signal: controller.signal }),
        },
      )
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      if (data !== null && typeof data === 'object' && data.task !== null && typeof data.task === 'object') {
        task = data.task
      }
    } catch {
      // A closed panel or a Host that is still starting: keep the last list and retry later.
    } finally {
      loading = false
      controller = null
    }
    if (!active) return
    const next = task === null ? null : JSON.stringify(task)
    if (next !== raw) {
      raw = next
      items = task === null ? [] : documentsActivityItems(task)
      notify()
    }
    schedule(task !== null && (task.status === 'running' || task.status === 'attention')
      ? DOCUMENTS_ACTIVITY_LIVE_MS
      : DOCUMENTS_ACTIVITY_IDLE_MS)
  }

  return {
    getSnapshot: () => items,
    subscribe: (listener) => {
      listeners.add(listener)
      if (active) return () => { listeners.delete(listener) }
      active = true
      void load()
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        active = false
        if (timer !== null) {
          clearTimeout(timer)
          timer = null
        }
        controller?.abort()
      }
    },
  }
}

/** 16px document glyph for the keyed Session island icon slot. */
function DocumentsActivityIcon() {
  return h('svg', {
    width: 16,
    height: 16,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
  },
  h('path', { d: 'M4.25 1.75h4.5L12 5v9.25H4.25z' }),
  h('path', { d: 'M8.5 2v3.25H11.8' }))
}

/**
 * Register the Chat documents activity, its Session island glyph, and their
 * disposal with the plugin. The Session panel service is optional: without it
 * (another composition, or an older Host) the Chat mode still runs untouched.
 * @param ctx - the plugin's client root context.
 */
function registerDocumentsActivity(ctx) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['sessionPanelActivities'], (scope) => {
    scope.effect(() => scope.sessionPanelActivities.register({
      id: DOCUMENTS_ACTIVITY_ID,
      // After change requests (100) and before subagents (200): Chat's own work.
      order: 150,
      title: () => tr('documentsActivityTitle'),
      observe: sessionId => documentsActivitySnapshot(String(sessionId)),
    }), 'deepseek-chat-mode: documents session activity')
  })
  if (typeof ctx.slots?.inject === 'function') {
    ctx.slots.inject('conversation.session.panel.activity.icon', () => ctx.slots.register({
      name: 'conversation.session.panel.activity.icon',
      key: DOCUMENTS_ACTIVITY_ID,
    }, DocumentsActivityIcon))
  }
}
