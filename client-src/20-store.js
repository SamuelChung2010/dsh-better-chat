let appCtx
let tr = key => key

function setClientContext(ctx) {
  appCtx = ctx
  tr = ctx.locale.bind(CHAT_NS)
}

function useT() {
  const [, force] = React.useState(0)
  React.useEffect(() => {
    if (!appCtx) return undefined
    return appCtx.locale.subscribe(() => force(value => value + 1))
  }, [])
  return tr
}

/**
 * Whether this client runs inside the macOS desktop shell. The desktop preload
 * publishes `data-platform` before the first paint; the navigator fallback
 * covers a plain browser and keeps the helper testable without a DOM.
 */
function platformIsMac() {
  if (typeof document !== 'undefined') {
    const platform = document.documentElement?.dataset?.platform
    if (typeof platform === 'string' && platform !== '') return platform === 'darwin'
  }
  if (typeof navigator !== 'undefined') {
    const platform = typeof navigator.platform === 'string' ? navigator.platform : ''
    return platform.startsWith('Mac') || /Macintosh|Mac OS X/.test(navigator.userAgent ?? '')
  }
  return false
}

const STORAGE_KEY = 'dsh-deepseek-chat:v1'
const MAX_FILES = 10
const MAX_UPLOAD_MB = 64
const MAX_USER_DATA_MB = 32
const LAYOUT_EXT = new Set(['pdf', 'doc', 'docx', 'ppt', 'pptx'])
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff'])
const ACCEPT_EXT = [
  'pdf', 'doc', 'docx', 'ppt', 'pptx', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tif', 'tiff',
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'xml', 'html', 'htm',
  'css', 'js', 'jsx', 'ts', 'tsx', 'py', 'java', 'c', 'cpp', 'h', 'hpp', 'go', 'rs', 'rb', 'php',
  'sh', 'bash', 'ps1', 'sql', 'log', 'ini', 'toml', 'conf', 'tex', 'rst', 'epub', 'mobi', 'xls', 'xlsx',
]
const ACCEPT = ACCEPT_EXT.map(ext => `.${ext}`).join(',')
/** Sidebar geometry contract, shared with the native Harness sidebar drag range. */
const SIDEBAR_MIN = 264
const SIDEBAR_MAX = 420
const SIDEBAR_DEFAULT = 280
/** The chat column never gives up more than this to the sidebar at one window width. */
const CHAT_COLUMN_MIN = 460

/**
 * Clamp one sidebar width into the contract range, also keeping the chat column
 * usable on a narrow window. The stored preference is the user's; this function
 * decides only what fits right now.
 * @param value - requested width in px.
 * @param viewport - window width in px.
 * @returns the width to render and persist.
 */
function clampSidebarWidth(value, viewport) {
  const width = typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : SIDEBAR_DEFAULT
  const max = typeof viewport === 'number' && Number.isFinite(viewport) && viewport > 0
    ? Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, viewport - CHAT_COLUMN_MIN))
    : SIDEBAR_MAX
  return Math.min(max, Math.max(SIDEBAR_MIN, width))
}

/**
 * Greeting options for a blank Chat page. A name-capable option also carries a
 * natural no-name variant, so an unavailable account name is omitted as part of
 * the sentence instead of leaving a dangling placeholder behind.
 */
const GREETINGS = [
  { named: 'greeting1Named', plain: 'greeting1Plain' },
  { named: 'greeting2Named', plain: 'greeting2Plain' },
  { plain: 'greeting3Plain' },
  { plain: 'greeting4Plain' },
  { named: 'greeting5Named', plain: 'greeting5Plain' },
  { plain: 'greeting6Plain' },
  { plain: 'greeting7Plain' },
  { plain: 'greeting8Plain' },
  { plain: 'greeting9Plain' },
  { plain: 'greeting10Plain' },
  { plain: 'greeting11Plain' },
  { plain: 'greeting12Plain' },
]

/**
 * Pick the next blank-page greeting, never the one already showing. Uniform
 * among the other options, so a second consecutive repeat is impossible.
 * @param previous - the greeting currently on screen, or an invalid index.
 * @param random - random source in [0, 1); injectable for tests.
 * @returns the chosen greeting index.
 */
function pickGreetingIndex(previous, random = Math.random) {
  const count = GREETINGS.length
  const current = Number.isInteger(previous) && previous >= 0 && previous < count ? previous : -1
  const pool = current >= 0 ? count - 1 : count
  const roll = Math.floor(random() * pool)
  const pick = Math.min(pool - 1, Math.max(0, roll))
  return current >= 0 && pick >= current ? pick + 1 : pick
}

function readStored() {
  try {
    const value = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}')
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function writeStored(patch) {
  try {
    const current = readStored()
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify({ ...current, ...patch }))
  } catch {
    // Storage can be unavailable on a file:// page; the mode still works for this session.
  }
}

const stored = readStored()

const chatStore = {
  state: {
    open: stored.open === true,
    boot: 'idle',
    bootError: '',
    bootData: null,
    auth: null,
    // Voice input capability from the Host. `configured` only says whether a
    // Bearer API key exists; the key itself never leaves the Host.
    asr: null,
    // One transient voice-input phase shared by the microphone button and the
    // recording banner. `null` means idle; nothing here is persisted.
    voice: null,
    settings: { authMode: 'auto', thinking: false, search: false, systemPrompt: '' },
    // Model catalog and preferences, filled from the Host bootstrap. The
    // fallback keeps the composer usable while an older Host half answers.
    models: [],
    modelConfig: null,
    modelChoice: { model: 'deepseek-flash', effort: 'high' },
    // Composer send key: "enter" (Enter sends) or "ctrl-enter" (Ctrl/Cmd+Enter
    // sends). A browser preference, stored next to the layout settings.
    sendKey: stored.sendKey === 'ctrl-enter' ? 'ctrl-enter' : 'enter',
    conversations: [],
    folders: [],
    workspaces: [],
    limits: { maxFiles: MAX_FILES, maxUploadBytes: MAX_UPLOAD_MB, maxUserDataBytes: MAX_USER_DATA_MB * 1024 * 1024 },
    activeId: typeof stored.activeId === 'string' ? stored.activeId : null,
    messages: [],
    conversationLoading: false,
    conversationError: '',
    streaming: null,
    stopping: false,
    failures: {},
    queued: {},
    // Running turns keyed by conversation id (in memory only). `streaming` is
    // the turn of the conversation currently on screen; a background turn keeps
    // updating its own message cache here.
    running: {},
    // Conversations whose background turn finished while another one was open.
    unread: {},
    draft: '',
    attachments: [],
    // Composer switches. Document mode is intentionally session-local and off by
    // default, so a normal chat never pays for it.
    documents: false,
    // Local read-only knowledge bases. `bases` is the machine-wide list from the
    // Host; `selected` is this conversation's own selection. Both are replaced
    // wholesale on refresh so one selector compares a small object.
    knowledge: {
      open: false,
      bases: [],
      selected: [],
      max: 8,
      loading: false,
      busy: false,
      error: '',
    },
    // The open document preview, if any.
    preview: null,
    toasts: [],
    settingsOpen: false,
    handoff: null,
    confirm: null,
    // The Harness frame auto-collapses its sidebar below 1024px; following the
    // same breakpoint keeps the shared switch's centre identical in both modes.
    sidebarOpen: typeof window !== 'undefined' ? window.innerWidth > 1024 : true,
    // One Chat-owned width preference. It follows the same 264-420px contract
    // and drag handle behaviour as the native sidebar, but Chat remembers it
    // across restarts instead of resetting to the contract default.
    sidebarWidth: clampSidebarWidth(stored.sidebarWidth, typeof window !== 'undefined' ? window.innerWidth : undefined),
    // Last known account display name for the greeting; refreshed from the Host
    // and cached here so a reload paints the personalized line immediately.
    userName: typeof stored.userName === 'string' ? stored.userName : '',
    // One greeting per blank conversation: chosen at launch and re-rolled by
    // "New chat" (never the same one twice in a row).
    greetingIndex: pickGreetingIndex(-1),
    renamingId: null,
    focusRequest: 0,
    // ---- conversation organization (sidebar) ----
    // One floating menu at a time, anchored at the pointer. `kind` selects the
    // item list; `id` is the conversation or folder it acts on.
    menu: null,
    // Create/rename folder prompt, single-chat folder picker, multi-chat folder
    // picker and the archive manager are separate surfaces.
    folderPrompt: null,
    moveChat: null,
    folderAdd: null,
    archiveOpen: false,
    // Inline editor for one historical user message.
    editingId: null,
    editDraft: '',
    // Message to bring into view after loading or switching a version.
    focusMessage: null,
    // ---- DeepSeek export import (sidebar) ----
    // Every step of the import dialog. `null` keeps the dialog unmounted, so an
    // upload never allocates state for a closed surface.
    importOpen: false,
    importView: null,
    // Optional follow-up after an import: analyze the imported chats for
    // long-term memory. Opening the dialog never starts a model call.
    importMemoryOpen: false,
    importMemoryBatch: [],
    // Bumped after the extraction dialog saves memories, so a settings pane
    // that stayed mounted underneath it reloads its snapshot.
    memoryChangedAt: 0,
  },
  listeners: new Set(),
  subscribe(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  },
  emit() {
    for (const listener of [...this.listeners]) {
      try {
        listener()
      } catch (error) {
        console.error('deepseek-chat: store listener failed', error)
      }
    }
  },
  /**
   * Replace the state with one patch.
   *
   * A patch that changes nothing must not notify subscribers: input handlers,
   * stream throttles and layout effects legitimately write the same value back
   * (the same draft, the same `stopping` flag), and an unconditional emit made
   * those writes re-render every subscriber. Keeping the old state object is
   * also what lets selector caches answer "nothing changed" without work.
   *
   * @returns whether the state actually changed.
   */
  set(patch) {
    let changed = false
    for (const key of Object.keys(patch)) {
      if (!Object.is(this.state[key], patch[key])) {
        changed = true
        break
      }
    }
    if (!changed) return false
    this.state = { ...this.state, ...patch }
    this.emit()
    return true
  },
  toast(message, kind = 'info') {
    if (!message) return
    const id = uid()
    this.set({ toasts: [...this.state.toasts, { id, message, kind }] })
    setTimeout(() => {
      this.set({ toasts: this.state.toasts.filter(item => item.id !== id) })
    }, kind === 'error' ? 6500 : 3800)
  },
}

/**
 * Shallow equality for selectors that derive a small object or array.
 *
 * A selector returning a fresh `{...}` on every call would otherwise defeat the
 * snapshot cache and re-render forever. Fields are compared with `Object.is`,
 * so nested objects and arrays keep identity semantics: rebuild them only when
 * their own reference changes.
 */
function shallowEqual(left, right) {
  if (Object.is(left, right)) return true
  if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return false
  const leftKeys = Object.keys(left)
  const rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (const key of leftKeys) {
    if (!Object.prototype.hasOwnProperty.call(right, key) || !Object.is(left[key], right[key])) return false
  }
  return true
}

/**
 * Snapshot cache behind `useChat`.
 *
 * `useSyncExternalStore` requires `getSnapshot()` to return the same value for
 * the same store state. Selectors are usually inline closures, so their identity
 * changes on every render; the cache therefore compares the selected value with
 * the caller's equality function and keeps the previous reference when the
 * selection is equivalent. That is what makes `useChat(state => state.messages)`
 * stable across a draft update, and what keeps derived objects from looping.
 */
function createChatSelectorCache() {
  let hasValue = false
  let value
  let state
  let selector
  let equal
  return function read(nextState, nextSelector, nextEqual) {
    if (hasValue && state === nextState && selector === nextSelector && equal === nextEqual) return value
    const next = nextSelector(nextState)
    if (hasValue && equal === nextEqual && nextEqual(next, value)) {
      state = nextState
      selector = nextSelector
      return value
    }
    hasValue = true
    value = next
    state = nextState
    selector = nextSelector
    equal = nextEqual
    return value
  }
}

/**
 * Subscribe one component to a slice of the Chat store.
 *
 * React 18.3's `useSyncExternalStore` (the version the Harness web client
 * bundles) provides the tear-free subscription; the selector cache provides the
 * "only re-render when my slice changed" part that the old `useState` force-update
 * implementation was missing. Components that select a primitive or a stable
 * store reference need nothing else; selectors that build an object/array must
 * pass `shallowEqual` (or memoize) so an equal selection keeps its identity.
 *
 * @param selector - maps the store state to the value this component reads.
 * @param isEqual - equality of two selections; defaults to reference equality.
 */
function useChat(selector = state => state, isEqual = Object.is) {
  const selectorRef = React.useRef(selector)
  const equalityRef = React.useRef(isEqual)
  const cacheRef = React.useRef(null)
  selectorRef.current = selector
  equalityRef.current = isEqual
  if (cacheRef.current === null) cacheRef.current = createChatSelectorCache()
  const getSnapshot = React.useCallback(
    () => cacheRef.current(chatStore.state, selectorRef.current, equalityRef.current),
    [],
  )
  const subscribe = React.useCallback(listener => chatStore.subscribe(listener), [])
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function uid() {
  try {
    return globalThis.crypto?.randomUUID?.() ?? `id-${Date.now()}-${Math.random().toString(16).slice(2)}`
  } catch {
    return `id-${Date.now()}-${Math.random().toString(16).slice(2)}`
  }
}

function endpoint(path) {
  if (typeof document !== 'undefined' && typeof location !== 'undefined'
    && (location.protocol === 'http:' || location.protocol === 'https:')) {
    // Resolve against the document base so a mounted page keeps its prefix.
    return new URL(path.replace(/^\//, ''), document.baseURI).href
  }
  return path
}

async function hostFetch(path, init = {}) {
  const carrier = globalThis.__DSH_TRANSPORT__?.fetch
  if (typeof carrier === 'function') {
    const url = typeof document !== 'undefined'
      ? new URL(path.replace(/^\//, ''), document.baseURI).href
      : path
    return carrier(url, init)
  }
  return fetch(endpoint(path), init)
}

async function hostJson(path, body) {
  const init = body === undefined
    ? { method: 'GET' }
    : {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }
  const response = await hostFetch(path, init)
  const text = await response.text()
  let value
  try {
    value = JSON.parse(text)
  } catch {
    const error = new Error(text || `HTTP ${response.status}`)
    error.status = response.status
    throw error
  }
  if (!response.ok) {
    const error = new Error(value?.error?.message || `HTTP ${response.status}`)
    error.payload = value?.error
    error.status = response.status
    throw error
  }
  return value
}

async function streamChat(payload, { signal, onItem }) {
  const response = await hostFetch('/api/deepseek-chat/stream', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
  if (!response.ok) {
    let text = ''
    try {
      text = await response.text()
    } catch {
      text = ''
    }
    let value
    try {
      value = JSON.parse(text)
    } catch {
      value = null
    }
    const error = new Error(value?.error?.message || text || `HTTP ${response.status}`)
    error.payload = value?.error
    error.status = response.status
    throw error
  }
  if (response.body === null) throw new Error(tr('emptyResponse'))
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line === '') continue
      let item
      try {
        item = JSON.parse(line)
      } catch {
        continue
      }
      onItem(item)
    }
  }
  buffer += decoder.decode()
  const tail = buffer.trim()
  if (tail !== '') {
    try {
      onItem(JSON.parse(tail))
    } catch {
      // A partial final line means the connection ended mid-frame; the Host has
      // already settled the reply, and the next bootstrap reload will reconcile it.
    }
  }
}

function friendlyError(payload, fallback) {
  const code = payload?.code
  if (code === 'AUTH' || code === 'AUTH_REQUIRED' || payload?.status === 401) {
    return { text: tr('errorAuth'), action: 'settings' }
  }
  if (code === 'NETWORK') return { text: tr('errorNetwork') }
  if (code === 'RATE_LIMIT' || payload?.status === 429) return { text: tr('errorRate') }
  if (code === 'QUOTA' || payload?.status === 402) return { text: tr('errorQuota') }
  if (code === 'TIMEOUT') return { text: tr('errorTimeout') }
  if (code === 'CONTENT_REFUSED') return { text: tr('refused') }
  if (typeof payload?.status === 'number' && payload.status >= 500) return { text: tr('errorServer') }
  const message = typeof payload?.message === 'string' && payload.message !== ''
    ? payload.message
    : typeof fallback === 'string' ? fallback : 'Unknown error'
  return { text: tr('errorGeneric', { message }) }
}

function conversationSummary(conversation) {
  return {
    id: conversation.id,
    title: conversation.title,
    titleAuto: conversation.titleAuto === true,
    createdAt: conversation.createdAt,
    updatedAt: conversation.updatedAt,
    pinned: conversation.pinned === true,
    pinnedAt: conversation.pinnedAt ?? null,
    archived: conversation.archived === true,
    archivedAt: conversation.archivedAt ?? null,
    folderId: conversation.folderId ?? null,
    messageCount: Array.isArray(conversation.messages) ? conversation.messages.length : (conversation.messageCount ?? 0),
  }
}

function sortConversations(list) {
  return [...list].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0))
}

/** Sidebar ordering: most recently active first, with a stable id tie-break. */
function byActivity(left, right) {
  const delta = (right.updatedAt ?? 0) - (left.updatedAt ?? 0)
  if (delta !== 0) return delta
  return String(left.id).localeCompare(String(right.id))
}

/**
 * Group the summaries for the sidebar: pinned chats first (always, even when
 * they also belong to a folder), then one bucket per folder, then the unfiled
 * chats. Archived chats are left to the archive manager. Every bucket keeps a
 * deterministic order, so a refresh never reshuffles equal timestamps.
 */
function organizeSidebar(conversations, folders) {
  const visible = conversations.filter(conversation => conversation.archived !== true)
  const pinned = visible.filter(conversation => conversation.pinned === true).sort(byActivity)
  const buckets = new Map(folders.map(folder => [folder.id, []]))
  const loose = []
  for (const conversation of visible) {
    if (conversation.pinned === true) continue
    const bucket = conversation.folderId !== null ? buckets.get(conversation.folderId) : undefined
    if (bucket === undefined) loose.push(conversation)
    else bucket.push(conversation)
  }
  loose.sort(byActivity)
  for (const bucket of buckets.values()) bucket.sort(byActivity)
  return {
    pinned,
    folders: folders.map(folder => ({ folder, conversations: buckets.get(folder.id) ?? [] })),
    loose,
    archivedCount: conversations.filter(conversation => conversation.archived === true).length,
  }
}

/** Replace the sidebar snapshot from a Host organization response. */
function applyOrganization(data) {
  const patch = {}
  if (Array.isArray(data?.summaries)) {
    const merged = new Map(chatStore.state.conversations.map(chat => [chat.id, chat]))
    for (const chat of data.summaries) {
      if ((merged.get(chat.id)?.updatedAt ?? 0) <= chat.updatedAt) merged.set(chat.id, chat)
    }
    patch.conversations = sortConversations([...merged.values()].filter(chat => !deletedChats.has(chat.id)))
  }
  if (Array.isArray(data?.folders)) patch.folders = data.folders
  if (Object.keys(patch).length > 0) chatStore.set(patch)
}

/** Visible answer text of one assistant reply. */
function messageBodyText(message) {
  return (message?.blocks ?? [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('')
}

/**
 * Whether an answer can be resumed from its own visible prefix. Refused and
 * tool-terminated answers cannot be continued; an empty answer has nothing to
 * continue from either.
 */
function canContinueReply(message) {
  if (!message || message.role !== 'assistant') return false
  if (message.stopReason === 'refusal' || message.prefix === false) return false
  const incomplete = message.status === 'stopped' || message.status === 'error' || message.stopReason === 'max_tokens'
  return incomplete && messageBodyText(message).trim() !== ''
}

/** Files as the Host stores them: preview URLs never leave this browser. */
function hostFiles(files) {  return (Array.isArray(files) ? files : []).flatMap((file) => {
    if (!file || typeof file.fileId !== 'string' || file.fileId === '') return []
    return [{
      id: file.id,
      fileId: file.fileId,
      name: file.name,
      size: file.size,
      mimeType: file.mimeType,
      isImage: file.isImage === true,
    }]
  })
}

/** Re-attach local image previews to the authoritative file metadata. */
function withFilePreviews(messages, previousMessages) {
  const previews = new Map()
  for (const message of Array.isArray(previousMessages) ? previousMessages : []) {
    for (const file of message?.files ?? []) {
      if (file?.fileId && file.previewUrl) previews.set(file.fileId, file.previewUrl)
    }
  }
  if (previews.size === 0) return messages
  return messages.map((message) => {
    if (!Array.isArray(message?.files) || message.files.length === 0) return message
    let changed = false
    const files = message.files.map((file) => {
      const previewUrl = file?.fileId ? previews.get(file.fileId) : undefined
      if (!previewUrl || file.previewUrl === previewUrl) return file
      changed = true
      return { ...file, previewUrl }
    })
    return changed ? { ...message, files } : message
  })
}

/**
 * Preview URLs for images recovered by a history import.
 *
 * The bytes live only on this Host, so they are read through the same Host
 * transport as every other API call and handed to the page as a blob URL. That
 * keeps the preview working no matter how the Chat surface is served (origin,
 * base path or a desktop transport) and never persists a URL in the history
 * document. Requests are made once per content address.
 */
const importedMediaUrls = new Map()

/**
 * Resolve one imported media handle, starting the read on first use.
 * @returns the blob URL when it is already loaded, otherwise ''.
 */
function importedMediaUrl(media) {
  if (typeof media !== 'string' || media === '') return ''
  const known = importedMediaUrls.get(media)
  if (known !== undefined) return known
  importedMediaUrls.set(media, '')
  hostFetch(`/api/deepseek-chat/import/media?f=${encodeURIComponent(media)}`)
    .then(response => (response.ok ? response.blob() : null))
    .then((blob) => {
      if (blob === null) {
        importedMediaUrls.delete(media)
        return
      }
      importedMediaUrls.set(media, URL.createObjectURL(blob))
      // One repaint is enough to attach the preview to every message that
      // references this image, without touching the stored history.
      chatStore.emit()
    })
    .catch(() => {
      importedMediaUrls.delete(media)
    })
  return ''
}

/**
 * Attach preview URLs to the attachments of an imported conversation.
 *
 * A file the browser uploaded carries its own object URL; a file restored from
 * an import does not, because the plugin only stores the content address of the
 * bytes next to its history.
 */
function withImportedMedia(messages) {
  return (Array.isArray(messages) ? messages : []).map((message) => {
    if (!Array.isArray(message?.files) || message.files.length === 0) return message
    let changed = false
    const files = message.files.map((file) => {
      if (file?.local !== true) return file
      const url = importedMediaUrl(file.media)
      if (url === '' || file.previewUrl === url) return file
      changed = true
      return { ...file, previewUrl: url }
    })
    return changed ? { ...message, files } : message
  })
}

/** Locale tag for one stream request. */
function streamLocale() {
  return appCtx?.locale.getSnapshot().active === 'zh' ? 'zh' : 'en'
}

/** A fresh assistant placeholder for an optimistic branch. */
function makeReplyPlaceholder(settings, choice = currentModelChoice()) {
  const now = Date.now()
  return {
    id: uid(),
    role: 'assistant',
    createdAt: now,
    updatedAt: now,
    model: choice.model.id,
    effort: choice.effort,
    thinking: settings.thinking === true,
    search: settings.search === true,
    status: 'streaming',
    blocks: [],
    prefix: true,
  }
}

/**
 * Whether the Chat page is a blank new conversation, i.e. whether the shared
 * shell switch may show. The answer comes from the message model and the
 * conversation summaries, never from the DOM:
 * - an in-flight first send counts as started immediately, before the reply;
 * - a loaded conversation with messages is not blank, and neither is a
 *   conversation whose summary already reports messages while its history is
 *   still loading (so switching to an existing conversation never flashes it);
 * - a restored session is not judged blank until bootstrap has reported the
 *   conversation list.
 */
function chatPageIsBlank(state) {
  // A generation in another conversation is a background task: it must not
  // hide the shared Chat | Agent switch on a blank page.
  if (state.streaming !== null) return false
  if (state.messages.length > 0) return false
  if (state.activeId === null) return true
  const summary = state.conversations.find(item => item.id === state.activeId)
  if (summary !== undefined) return (summary.messageCount ?? 0) === 0
  return state.boot === 'ready'
}

function upsertSummary(summary) {
  if (!summary || typeof summary.id !== 'string' || deletedChats.has(summary.id)) return
  const exists = chatStore.state.conversations.some(item => item.id === summary.id)
  const next = exists
    ? chatStore.state.conversations.map(item => (item.id === summary.id ? { ...item, ...summary } : item))
    : [summary, ...chatStore.state.conversations]
  chatStore.set({ conversations: sortConversations(next) })
}

/**
 * Live turns keyed by conversation id. The store's `streaming` is only the turn
 * of the conversation on screen; a turn keeps running in this map after the
 * user switches away, so its events update that conversation's cached branch
 * instead of the visible one.
 */
const conversationTurns = new Map()

/**
 * Knowledge selection per conversation, mirrored locally.
 *
 * The Host is authoritative, but switching back to a conversation whose turn is
 * still running skips the conversation fetch; this map keeps the composer tags
 * and the next request's selection on the right conversation in that case.
 */
const conversationKnowledge = new Map()

function replaceTurnAssistant(turn, reply) {
  turn.messages = turn.messages.map(message => (message.id === reply.id ? reply : message))
  if (chatStore.state.activeId === turn.conversationId) chatStore.set({ messages: turn.messages })
}

function setRunning(conversationId, running) {
  const current = chatStore.state.running[conversationId] === true
  if (current === running) return
  const next = { ...chatStore.state.running }
  if (running) next[conversationId] = true
  else delete next[conversationId]
  chatStore.set({ running: next })
  writeStored({ pendingChats: Object.keys(next) })
}

function markUnread(conversationId) {
  if (chatStore.state.unread[conversationId] === true) return
  chatStore.set({ unread: { ...chatStore.state.unread, [conversationId]: true } })
  writeStored({ unreadChats: Object.keys(chatStore.state.unread) })
}

function clearUnread(conversationId) {
  if (chatStore.state.unread[conversationId] !== true) return
  const next = { ...chatStore.state.unread }
  delete next[conversationId]
  chatStore.set({ unread: next })
  writeStored({ unreadChats: Object.keys(next) })
}

function patchUserMessage(id, patch) {
  chatStore.set({
    messages: chatStore.state.messages.map(message => (message.id === id ? { ...message, ...patch } : message)),
  })
}

let bootPromise = null
let handoffSequence = 0
const deletedChats = new Set()
const observed = new Map()
let observing = false

function flag(key, id, value) {
  const next = { ...chatStore.state[key] }
  if (next[id] === value) return
  if (value) next[id] = value
  else delete next[id]
  chatStore.set({ [key]: next })
}

function observeTurn(job) {
  if (deletedChats.has(job.id)) return
  observed.set(job.id, job)
  setRunning(job.id, true)
  flag('queued', job.id, job.queued)
  if (!observing) void pollTurns()
}

// Recovery only. Normal traffic stays on NDJSON, with no per-token polling.
async function pollTurns() {
  observing = true
  while (observed.size) {
    await new Promise(resolve => setTimeout(resolve, 600))
    const id = chatStore.state.open ? chatStore.state.activeId : null
    const snapshot = [...observed]
    try {
      const data = await hostJson('/api/deepseek-chat/conversation', { action: 'turns', id, jobs: snapshot.map(([, job]) => job.jobId) })
      for (const [key, job] of snapshot) {
        if (observed.get(key) !== job) continue
        const live = data.turns.find(row => row.id === key)
        if (live) {
          if (live.jobId === job.jobId) live.stopping = job.stopping
          if (live.jobId === job.jobId && !live.message) live.restore = job.restore
          observed.set(key, live)
          flag('queued', key, live.queued)
          if (live.message && chatStore.state.activeId === key && !chatStore.state.conversationLoading) {
            if (chatStore.state.messages.at(-1)?.id !== live.message.id) {
              await loadConversation(key, { quiet: true })
            } else {
              chatStore.set({
                messages: [...chatStore.state.messages.slice(0, -1), live.message],
                streaming: { ...live, conversationId: key, assistantId: live.message.id },
              })
            }
          }
          continue
        }
        const rejected = data.rejected?.find(row => row.id === key && row.jobId === job.jobId)
        const unconfirmed = job.restore && !data.accepted?.includes(job.jobId)
        if (rejected || unconfirmed) {
          observed.delete(key)
          setRunning(key, false)
          flag('queued', key, false)
          job.restore?.()
          if (key === chatStore.state.activeId) chatStore.set({ streaming: null, stopping: false })
          if (rejected?.error.code !== 'ABORTED') {
            flag('failures', key, rejected?.error.message || tr('chatUnconfirmed'))
          }
          continue
        }
        const result = await hostJson('/api/deepseek-chat/conversation', { action: 'get', id: key })
          .catch(error => { if (error.status !== 404) throw error })
        if (observed.get(key) !== job) continue
        observed.delete(key)
        setRunning(key, false)
        flag('queued', key, false)
        const chat = result?.conversation
        const last = chat?.messages?.at(-1)
        if (chat) upsertSummary(conversationSummary(chat))
        if (last?.status === 'error') flag('failures', key, last.error?.message || tr('chatFailed'))
        if (key === chatStore.state.activeId) {
          conversationLoadSequence++
          chatStore.set({ messages: withImportedMedia(chat?.messages ?? []), streaming: null,
            conversationLoading: false, stopping: false })
        }
        if ((!chatStore.state.open || key !== chatStore.state.activeId) && last?.status === 'done') markUnread(key)
      }
    } catch {
      // The Host may still be restarting. Never resend an uncertain turn.
      await new Promise(resolve => setTimeout(resolve, 2000))
    }
  }
  observing = false
}

/** Display name accepted for the greeting: trimmed; the account name is shown as-is. */
function greetingUserName(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Resolve one greeting option for the current name. Name-capable options use
 * their personalized form only with a real display name; every other case reads
 * the natural no-name form.
 * @param t - translator bound to the Chat namespace.
 * @param index - greeting index from the store.
 * @param userName - latest account display name, possibly empty.
 * @returns the greeting line.
 */
function greetingText(t, index, userName) {
  const option = GREETINGS[index] ?? GREETINGS[0]
  const name = greetingUserName(userName)
  if (name !== '' && option.named !== undefined) return t(option.named, { name })
  return t(option.plain)
}

let profileFetchedAt = 0
const PROFILE_REFRESH_MS = 60 * 1000

/**
 * Read the account display name. The Chat Host route is preferred (it keeps
 * account access on the Host and caches the answer); an older Host half that
 * does not serve it yet falls back to the account Remote the shell already
 * mounts, so the greeting personalizes without waiting for a Host reload.
 * @param locale - active UI language for the Platform request.
 * @returns `{ name, resolved }`; `resolved: false` means a temporary failure, so
 * the caller keeps the last known name instead of clearing it.
 */
async function readUserProfileName(locale) {
  try {
    const data = await hostJson(`/api/deepseek-chat/profile?locale=${locale}`)
    return { name: greetingUserName(data?.name), resolved: data?.resolved !== false }
  } catch {
    // The running Host half may predate the profile route.
  }
  try {
    const service = appCtx?.get?.('remote.account')
    if (service === undefined || typeof service.getProfile !== 'function') return { name: '', resolved: false }
    const release = globalThis.__DSH_BOOT__?.release
    const version = typeof release?.version === 'string' && release.version !== '' ? release.version : '0.1.0'
    const result = await service.getProfile({
      version,
      locale,
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    })
    if (result?.ok !== true) return { name: '', resolved: false }
    const profile = result.value
    if (profile?.status !== 'ready') return { name: '', resolved: true }
    return { name: greetingUserName(profile.value?.name), resolved: true }
  } catch {
    return { name: '', resolved: false }
  }
}

/**
 * Refresh the personalized greeting from the Host. Personalization is optional:
 * a Host without the profile route, a signed-out account, or an offline
 * Platform keeps the last known name (or the localized fallback) and never
 * interrupts the Chat surface. A resolved empty name clears a stale account
 * name after sign-out or an account switch.
 */
async function refreshUserProfile(force = false) {
  const now = Date.now()
  if (!force && profileFetchedAt !== 0 && now - profileFetchedAt < PROFILE_REFRESH_MS) return
  profileFetchedAt = now
  const locale = (appCtx?.locale.getSnapshot().active ?? '').toLowerCase().startsWith('zh') ? 'zh' : 'en'
  const { name, resolved } = await readUserProfileName(locale)
  if (!resolved) {
    // Retry on the next Chat open rather than waiting out the throttle after a
    // transient failure.
    profileFetchedAt = 0
    return
  }
  if (name !== chatStore.state.userName) {
    chatStore.set({ userName: name })
    writeStored({ userName: name })
  }
}

async function ensureBoot(force = false) {
  if (!force && (chatStore.state.boot === 'ready' || chatStore.state.boot === 'loading')) {
    return bootPromise ?? Promise.resolve()
  }
  if (bootPromise !== null && !force) return bootPromise
  chatStore.set({ boot: 'loading', bootError: '' })
  bootPromise = (async () => {
    void refreshUserProfile()
    try {
      const data = await hostJson('/api/deepseek-chat/bootstrap')
      for (const summary of data.conversations ?? []) {
        if (typeof summary?.id === 'string' && Array.isArray(summary.knowledgeBaseIds)) {
          conversationKnowledge.set(summary.id, summary.knowledgeBaseIds)
        }
      }
      chatStore.set({
        boot: 'ready',
        bootData: data,
        auth: data.auth,
        settings: data.settings,
        models: Array.isArray(data.models) && data.models.length > 0 ? data.models : chatStore.state.models,
        modelConfig: data.modelConfig ?? chatStore.state.modelConfig,
        conversations: data.conversations ?? [],
        folders: Array.isArray(data.folders) ? data.folders : [],
        workspaces: Array.isArray(data.workspaces) ? data.workspaces : [],
        asr: data.asr ?? {
          enabled: true,
          configured: data.auth?.chatKeyConfigured === true || data.auth?.dshKeyConfigured === true,
          maxSeconds: 120,
          maxBytes: 8 * 1024 * 1024,
        },
        limits: normalizeLimits(data.limits),
        knowledge: {
          ...chatStore.state.knowledge,
          bases: Array.isArray(data.knowledge?.bases) ? data.knowledge.bases : chatStore.state.knowledge.bases,
          max: typeof data.knowledge?.maxBases === 'number' ? data.knowledge.maxBases : chatStore.state.knowledge.max,
        },
      })
      // A signed-out account has no display name: stop showing the last one.
      if (data.auth?.accountSignedIn === false && chatStore.state.userName !== '') {
        chatStore.set({ userName: '' })
        writeStored({ userName: '' })
      }
      if (Array.isArray(data.turns)) {
        const prior = readStored()
        const pending = new Set(Array.isArray(prior.pendingChats) ? prior.pendingChats : [])
        const unread = new Set(Array.isArray(prior.unreadChats) ? prior.unreadChats : [])
        for (const chat of data.conversations ?? []) {
          if (unread.has(chat.id)) markUnread(chat.id)
          if (pending.has(chat.id) && !conversationTurns.has(chat.id)) observeTurn({ id: chat.id })
        }
      }
      for (const job of data.turns ?? []) {
        if (!conversationTurns.has(job.id)) observeTurn(job)
      }
      const active = chatStore.state.activeId
      const exists = active !== null && (data.conversations ?? []).some(item => item.id === active)
      if (active !== null && exists) {
        await loadConversation(active, { quiet: true })
      } else if (active !== null) {
        conversationLoadSequence += 1
        chatStore.set({ activeId: null, messages: [], conversationLoading: false })
        writeStored({ activeId: null })
      }
      applyModelConfigFor(chatStore.state.activeId)
      return data
    } catch (error) {
      chatStore.set({ boot: 'error', bootError: error instanceof Error ? error.message : String(error) })
      return null
    } finally {
      bootPromise = null
    }
  })()
  return bootPromise
}

let conversationLoadSequence = 0

async function loadConversation(id, { quiet = false, focusMessageId = '' } = {}) {
  // A conversation with a live turn is served from its own cached branch: the
  // stream keeps updating that cache even while another conversation is open.
  const turn = conversationTurns.get(id)
  // Keep the text this conversation was leaving behind, then load the target's
  // own draft instead of starting from an empty field.
  stashDraft()
  const selection = conversationKnowledge.get(id)
  const sequence = ++conversationLoadSequence
  const patch = {
    activeId: id,
    conversationLoading: turn === undefined,
    conversationError: '',
    editingId: null,
    editDraft: '',
    messages: [],
    streaming: turn ?? (observed.has(id) ? { ...observed.get(id), conversationId: id } : null),
    stopping: (turn ?? observed.get(id))?.stopping === true,
    knowledge: {
      ...chatStore.state.knowledge,
      selected: conversationKnowledge.get(id) ?? [],
    },
  }
  if (turn !== undefined) {
    if (turn.latest) turn.messages = turn.messages.map(message => message.id === turn.latest.id ? turn.latest : message)
    patch.messages = turn.messages
    patch.focusMessage = null
  }
  chatStore.set(patch)
  restoreDraft(id)
  applyModelConfigFor(id)
  writeStored({ activeId: id })
  if (chatStore.state.open) clearUnread(id)
  if (turn !== undefined) return
  try {
    const body = { action: 'get', id }
    if (typeof focusMessageId === 'string' && focusMessageId !== '') body.focusMessageId = focusMessageId
    const data = await hostJson('/api/deepseek-chat/conversation', body)
    if (sequence !== conversationLoadSequence) return
    if (conversationKnowledge.get(id) !== selection) delete data.conversation.knowledgeBaseIds
    const next = {
      messages: withImportedMedia(Array.isArray(data.conversation?.messages) ? data.conversation.messages : []),
      conversationLoading: false,
      conversationError: '',
      focusMessage: body.focusMessageId ? { id: body.focusMessageId, at: Date.now() } : null,
      knowledge: {
        ...chatStore.state.knowledge,
        selected: Array.isArray(data.conversation?.knowledgeBaseIds)
          ? data.conversation.knowledgeBaseIds
          : chatStore.state.knowledge.selected,
      },
    }
    if (Array.isArray(data.folders)) next.folders = data.folders
    if (Array.isArray(data.conversation?.knowledgeBaseIds)) {
      conversationKnowledge.set(id, data.conversation.knowledgeBaseIds)
    }
    chatStore.set(next)
  } catch (error) {
    if (sequence !== conversationLoadSequence) return
    const message = error instanceof Error ? error.message : String(error)
    chatStore.set({ conversationLoading: false, messages: [], conversationError: message })
    if (!quiet) chatStore.toast(message, 'error')
  }
}

function openChat() {
  // Chat is a full view: a native right panel painted above the frame overlay
  // would otherwise cover it. The native service owns this action, so the
  // Agent layout stays consistent when the user switches back.
  try {
    appCtx?.get?.('layout')?.closeRightbar?.()
  } catch {
    // Optional service: the mode still opens without it.
  }
  clearUnread(chatStore.state.activeId)
  const turn = conversationTurns.get(chatStore.state.activeId)
  if (turn?.latest) replaceTurnAssistant(turn, turn.latest)
  chatStore.set({ open: true, focusRequest: chatStore.state.focusRequest + 1 })
  writeStored({ open: true })
  void ensureBoot()
  void refreshUserProfile()
}

function closeChat() {
  handoffSequence += 1
  chatStore.set({
    open: false,
    settingsOpen: false,
    confirm: null,
    handoff: null,
    knowledge: { ...chatStore.state.knowledge, open: false, error: '' },
  })
  writeStored({ open: false })
}

function requestFocus() {
  chatStore.set({ focusRequest: chatStore.state.focusRequest + 1 })
}

/**
 * Set the Chat sidebar width within the shared 264-420px contract, also keeping
 * the chat column usable on a narrow window. The resizer calls this for every
 * drag frame; `saveSidebarWidth` persists the settled preference.
 */
function setSidebarWidth(width) {
  const viewport = typeof window !== 'undefined' ? window.innerWidth : undefined
  const next = clampSidebarWidth(width, viewport)
  if (next !== chatStore.state.sidebarWidth) chatStore.set({ sidebarWidth: next })
}

function saveSidebarWidth() {
  writeStored({ sidebarWidth: chatStore.state.sidebarWidth })
}

/**
 * Upload entry gate.
 *
 * A programmatic `input.click()` driven by a request counter survives a view
 * switch: the counter stayed non-zero while Chat was closed, so the next mount
 * replayed the last picker request. Uploads now go straight from the user's
 * event through this gate to a registered live input, and never queue state
 * that a later mount could replay.
 */
const filePickerInputs = new Map()
const UPLOAD_SWITCH_LOCK_MS = 320
let uploadSwitchLockUntil = 0

function currentMode() {
  return chatStore.state.open ? 'chat' : 'agent'
}

function isModeSwitchLocked() {
  return uploadSwitchLockUntil > Date.now()
}

function uploadSource(source) {
  return typeof source === 'string' && source.trim() !== '' ? source.trim() : 'unknown'
}

function uploadBlockReason() {
  if (!chatStore.state.open) return 'not-chat'
  if (isModeSwitchLocked()) return 'switching'
  return ''
}

/** Register the one hidden input a named upload surface owns right now. */
function registerFilePicker(target, input) {
  if (typeof target !== 'string' || target === '') return () => {}
  if (input === null || input === undefined || typeof input.click !== 'function') return () => {}
  filePickerInputs.set(target, input)
  return () => {
    if (filePickerInputs.get(target) === input) filePickerInputs.delete(target)
  }
}

/**
 * Open the system picker for one upload surface. This is the only place in the
 * client that calls `input.click()`.
 *
 * `source` is a short human-readable trigger name for the `[upload]` log and
 * `target` names the registered input surface ("composer" or "import").
 */
function openFilePicker(source, target = 'composer') {
  const origin = uploadSource(source)
  const mode = currentMode()
  const blocked = uploadBlockReason()
  const input = filePickerInputs.get(target)
  console.debug('[upload] open', origin, {
    mode,
    target,
    blocked: blocked === '' ? undefined : blocked,
    ready: input !== undefined,
  })
  if (blocked !== '') {
    console.debug('[upload] blocked', origin, blocked, { mode, target })
    return false
  }
  if (input === undefined || input.disabled === true || input.isConnected === false) {
    console.debug('[upload] blocked', origin, 'no-live-input', { mode, target })
    return false
  }
  try {
    input.click()
  } catch (error) {
    console.debug('[upload] failed', origin, error)
    return false
  }
  return true
}

/**
 * Files that arrive without the picker (drop, paste, a restored input) use the
 * same mode and switch gate, so no path can upload while Agent is active.
 */
function acceptFiles(source, fileList) {
  const origin = uploadSource(source)
  let files = []
  try {
    files = fileList === null || fileList === undefined ? [] : [...fileList]
  } catch {
    files = []
  }
  const mode = currentMode()
  const blocked = uploadBlockReason()
  console.debug('[upload] files', origin, files.length, {
    mode,
    blocked: blocked === '' ? undefined : blocked,
  })
  if (blocked !== '' || files.length === 0) {
    if (blocked !== '') console.debug('[upload] blocked', origin, blocked, { mode })
    return false
  }
  addFiles(files)
  return true
}

/** Drop focus and any drag paint before the next view mounts. */
function clearUploadInteractionState() {
  try {
    const active = typeof document !== 'undefined' ? document.activeElement : null
    if (active !== null && typeof active?.blur === 'function') active.blur()
  } catch {
    // A detached focus target owns nothing anyone can clean.
  }
  try {
    if (typeof document === 'undefined') return
    for (const node of document.querySelectorAll?.('.dsc-composer.is-drag, .dsc-import-drop.is-drag') ?? []) {
      node.classList?.remove('is-drag')
    }
  } catch {
    // The drag paint disappears with its view; cleanup is best-effort.
  }
}

/** Backwards-compatible action: old integrations still name the composer picker. */
function requestFilePicker(source = 'legacy-request') {
  return openFilePicker(source, 'composer')
}

/**
 * TEMPORARY diagnostic: every native click on a file input (this plugin's or a
 * foreign one) is traced with the current mode and the stack that caused it. If
 * a ghost picker ever reappears, the console says whether it came from the gate
 * or from a direct `click()` path.
 */
function installUploadDiagnostics() {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return () => {}
  const onClickCapture = (event) => {
    const target = event?.target
    if (target === null || target === undefined || typeof target.closest !== 'function') return
    let input = target.closest('input[type="file"]')
    if (input === null) {
      const label = target.closest('label')
      input = typeof label?.querySelector === 'function' ? label.querySelector('input[type="file"]') : null
    }
    if (input === null || input === undefined) return
    const owned = input.dataset?.dscUpload !== undefined
      || input.classList?.contains('dsc-file-input') === true
      || input.classList?.contains('dsc-import-input') === true
    console.trace('[upload] native file-input click', {
      mode: currentMode(),
      switching: isModeSwitchLocked(),
      owned,
      source: owned ? (input.dataset?.dscUpload ?? 'unmarked') : 'foreign',
      trusted: event.isTrusted === true,
    })
  }
  document.addEventListener('click', onClickCapture, true)
  return () => document.removeEventListener('click', onClickCapture, true)
}

async function newChat() {
  stashDraft()
  conversationLoadSequence += 1
  chatStore.set({
    activeId: null,
    messages: [],
    // The previous conversation's turn keeps running in the background; only
    // the visible streaming state belongs to the blank page now.
    streaming: null,
    stopping: false,
    conversationLoading: false,
    conversationError: '',
    renamingId: null,
    editingId: null,
    editDraft: '',
    focusMessage: null,
    menu: null,
    greetingIndex: pickGreetingIndex(chatStore.state.greetingIndex),
    focusRequest: chatStore.state.focusRequest + 1,
    knowledge: { ...chatStore.state.knowledge, selected: [] },
  })
  applyModelConfigFor(null)
  restoreDraft(null)
  writeStored({ activeId: null })
}

async function createConversation(sequence, state, choice) {
  const data = await hostJson('/api/deepseek-chat/conversation', {
    action: 'create', model: choice.model.id, effort: choice.effort, knowledgeBaseIds: state.knowledge.selected,
  })
  const id = data.conversation.id
  const config = chatStore.state.modelConfig
  chatStore.set({ modelConfig: { ...config, conversations: {
    ...config?.conversations, [id]: { model: choice.model.id, effort: choice.effort },
  } } })
  upsertSummary(conversationSummary(data.conversation))
  if (sequence === conversationLoadSequence && chatStore.state.activeId === null) {
    conversationLoadSequence++
    chatStore.set({ activeId: id, messages: [], conversationError: '', focusMessage: null })
    writeStored({ activeId: id })
  }
  return id
}

async function renameConversation(id, title) {
  try {
    const data = await hostJson('/api/deepseek-chat/conversation', { action: 'rename', id, title })
    if (Array.isArray(data.summaries)) applyOrganization(data)
    else upsertSummary(conversationSummary(data.conversation))
    chatStore.set({ renamingId: null })
  } catch (error) {
    chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
  }
}

function requestDeleteConversation(id, title) {
  const name = title || tr('newChatTitle')
  chatStore.set({
    confirm: {
      title: tr('deleteChatTitle'),
      message: tr('deleteChatMessage', { title: name }),
      confirmLabel: tr('deleteConfirm'),
      danger: true,
      onConfirm: async () => {
        try {
          const data = await hostJson('/api/deepseek-chat/conversation', { action: 'delete', id })
          deletedChats.add(id)
          threadPositions.delete(id)
          conversationKnowledge.delete(id)
          if (conversationTurns.get(id)?.preparing) conversationTurns.get(id).controller.abort()
          conversationTurns.delete(id)
          observed.delete(id)
          setRunning(id, false)
          clearUnread(id)
          flag('queued', id, false)
          flag('failures', id, false)
          clearComposer(id)
          forgetDraft(id)
          applyOrganization({
            summaries: data.summaries ?? chatStore.state.conversations.filter(item => item.id !== id),
            folders: data.folders,
          })
          if (chatStore.state.activeId === id) {
            restoreDraft(null)
            applyModelConfigFor(null)
            conversationLoadSequence += 1
            chatStore.set({
              activeId: null,
              streaming: null,
              stopping: false,
              messages: [],
              conversationLoading: false,
              conversationError: '',
              editingId: null,
              editDraft: '',
              focusMessage: null,
              greetingIndex: pickGreetingIndex(chatStore.state.greetingIndex),
              knowledge: { ...chatStore.state.knowledge, selected: [] },
            })
            writeStored({ activeId: null })
          }
        } catch (error) {
          chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
        }
      },
    },
  })
}

// ---------------------------------------------------------------------------
// Conversation organization: pin, archive, folders and the floating menu.
// ---------------------------------------------------------------------------

function openConversationMenu(conversationId, x, y) {
  chatStore.set({ menu: { kind: 'conversation', id: conversationId, x, y } })
}

function openFolderMenu(folderId, x, y) {
  chatStore.set({ menu: { kind: 'folder', id: folderId, x, y } })
}

function closeMenu() {
  if (chatStore.state.menu !== null) chatStore.set({ menu: null })
}

async function setPinned(id, pinned) {
  closeMenu()
  try {
    const data = await hostJson('/api/deepseek-chat/conversation', { action: 'pin', id, pinned })
    applyOrganization(data)
  } catch (error) {
    chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
  }
}

async function setArchived(id, archived) {
  closeMenu()
  try {
    const data = await hostJson('/api/deepseek-chat/conversation', { action: 'archive', id, archived })
    applyOrganization(data)
    chatStore.toast(archived ? tr('archivedToast') : tr('unarchivedToast'), 'success')
  } catch (error) {
    chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
  }
}

function requestFolderPrompt(mode, folder = null) {
  closeMenu()
  chatStore.set({
    folderPrompt: {
      mode: mode === 'rename' ? 'rename' : 'create',
      id: folder?.id ?? null,
      draft: mode === 'rename' ? (folder?.name ?? '') : '',
      busy: false,
    },
  })
}

function updateFolderPrompt(draft) {
  const prompt = chatStore.state.folderPrompt
  if (prompt === null) return
  chatStore.set({ folderPrompt: { ...prompt, draft } })
}

function closeFolderPrompt() {
  if (chatStore.state.folderPrompt?.busy === true) return
  chatStore.set({ folderPrompt: null })
}

async function submitFolderPrompt() {
  const prompt = chatStore.state.folderPrompt
  if (prompt === null || prompt.busy) return
  const name = typeof prompt.draft === 'string' ? prompt.draft.trim() : ''
  if (name === '') return
  chatStore.set({ folderPrompt: { ...prompt, busy: true } })
  try {
    const data = prompt.mode === 'rename'
      ? await hostJson('/api/deepseek-chat/conversation', { action: 'folder.rename', id: prompt.id, name })
      : await hostJson('/api/deepseek-chat/conversation', { action: 'folder.create', name })
    applyOrganization(data)
    chatStore.set({ folderPrompt: null })
  } catch (error) {
    const current = chatStore.state.folderPrompt
    if (current !== null) chatStore.set({ folderPrompt: { ...current, busy: false } })
    chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
  }
}

async function toggleFolder(id) {
  const folder = chatStore.state.folders.find(item => item.id === id)
  if (folder === undefined) return
  const collapsed = folder.collapsed !== true
  chatStore.set({
    folders: chatStore.state.folders.map(item => (item.id === id ? { ...item, collapsed } : item)),
  })
  try {
    const data = await hostJson('/api/deepseek-chat/conversation', { action: 'folder.collapse', id, collapsed })
    if (Array.isArray(data.folders)) chatStore.set({ folders: data.folders })
  } catch (error) {
    chatStore.set({
      folders: chatStore.state.folders.map(item => (item.id === id ? { ...item, collapsed: !collapsed } : item)),
    })
    chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
  }
}

function requestDeleteFolder(folder) {
  closeMenu()
  const count = chatStore.state.conversations.filter(item => item.folderId === folder.id).length
  chatStore.set({
    confirm: {
      title: tr('deleteFolderTitle'),
      message: tr('deleteFolderMessage', { name: folder.name, count }),
      confirmLabel: tr('deleteConfirm'),
      danger: true,
      onConfirm: async () => {
        try {
          const data = await hostJson('/api/deepseek-chat/conversation', { action: 'folder.delete', id: folder.id })
          applyOrganization(data)
        } catch (error) {
          chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
        }
      },
    },
  })
}

function openMoveChat(conversationId) {
  closeMenu()
  const conversation = chatStore.state.conversations.find(item => item.id === conversationId)
  if (conversation === undefined) return
  chatStore.set({
    moveChat: { conversationId, folderId: conversation.folderId ?? null, busy: false },
  })
}

function setMoveChatFolder(folderId) {
  const move = chatStore.state.moveChat
  if (move === null) return
  chatStore.set({ moveChat: { ...move, folderId: folderId === '' ? null : folderId } })
}

function closeMoveChat() {
  if (chatStore.state.moveChat?.busy === true) return
  chatStore.set({ moveChat: null })
}

/** One-click move used by the "remove from folder" menu item. */
async function moveConversationToFolder(conversationId, folderId) {
  closeMenu()
  try {
    const data = await hostJson('/api/deepseek-chat/conversation', {
      action: 'move',
      ids: [conversationId],
      folderId: folderId ?? null,
    })
    applyOrganization(data)
    chatStore.toast(tr('chatMoved'), 'success')
  } catch (error) {
    chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
  }
}

async function submitMoveChat() {
  const move = chatStore.state.moveChat
  if (move === null || move.busy) return
  chatStore.set({ moveChat: { ...move, busy: true } })
  try {
    const data = await hostJson('/api/deepseek-chat/conversation', {
      action: 'move',
      ids: [move.conversationId],
      folderId: move.folderId,
    })
    applyOrganization(data)
    chatStore.set({ moveChat: null })
    chatStore.toast(tr('chatMoved'), 'success')
  } catch (error) {
    const current = chatStore.state.moveChat
    if (current !== null) chatStore.set({ moveChat: { ...current, busy: false } })
    chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
  }
}

function openFolderAdd(folderId) {
  closeMenu()
  const folder = chatStore.state.folders.find(item => item.id === folderId)
  if (folder === undefined) return
  chatStore.set({ folderAdd: { folderId, name: folder.name, selected: [], busy: false } })
}

function toggleFolderAddSelection(conversationId) {
  const add = chatStore.state.folderAdd
  if (add === null) return
  const selected = add.selected.includes(conversationId)
    ? add.selected.filter(id => id !== conversationId)
    : [...add.selected, conversationId]
  chatStore.set({ folderAdd: { ...add, selected } })
}

function closeFolderAdd() {
  if (chatStore.state.folderAdd?.busy === true) return
  chatStore.set({ folderAdd: null })
}

async function submitFolderAdd() {
  const add = chatStore.state.folderAdd
  if (add === null || add.busy || add.selected.length === 0) return
  chatStore.set({ folderAdd: { ...add, busy: true } })
  try {
    const data = await hostJson('/api/deepseek-chat/conversation', {
      action: 'move',
      ids: add.selected,
      folderId: add.folderId,
    })
    applyOrganization(data)
    const count = add.selected.length
    chatStore.set({ folderAdd: null })
    chatStore.toast(tr('chatsMoved', { count }), 'success')
  } catch (error) {
    const current = chatStore.state.folderAdd
    if (current !== null) chatStore.set({ folderAdd: { ...current, busy: false } })
    chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
  }
}

function openArchive() {
  closeMenu()
  chatStore.set({ archiveOpen: true })
}

function closeArchive() {
  chatStore.set({ archiveOpen: false })
}

function searchHistory(query) {
  return hostJson('/api/deepseek-chat/conversation', { action: 'search', query })
}

/** Open a search hit, reopening the branch it lives on when necessary. */
async function openSearchResult(result) {
  if (result === null || typeof result !== 'object' || typeof result.id !== 'string') return
  const target = typeof result.messageId === 'string' ? result.messageId : ''
  if (chatStore.state.running[result.id]) return loadConversation(result.id)
  if (result.id === chatStore.state.activeId) {
    const sequence = conversationLoadSequence
    try {
      const data = await hostJson('/api/deepseek-chat/conversation', {
        action: 'get',
        id: result.id,
        ...(target === '' ? {} : { focusMessageId: target }),
      })
      if (sequence !== conversationLoadSequence) return
      if (Array.isArray(data.conversation?.messages)) {
        chatStore.set({
          messages: withImportedMedia(data.conversation.messages),
          conversationLoading: false,
          conversationError: '',
          editingId: null,
          editDraft: '',
          focusMessage: target === '' ? null : { id: target, at: Date.now() },
        })
      }
      if (Array.isArray(data.folders)) chatStore.set({ folders: data.folders })
    } catch (error) {
      if (sequence !== conversationLoadSequence) return
      chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
    }
    return
  }
  await loadConversation(result.id, { focusMessageId: target })
}

/** Step one sibling version backward or forward and reopen that branch. */
async function selectVersion(messageId, direction) {
  const state = chatStore.state
  if (state.activeId === null) return
  if (state.streaming !== null || chatStore.state.conversationLoading) {
    chatStore.toast(tr('waitStreaming'), 'warning')
    return
  }
  closeMenu()
  const sequence = conversationLoadSequence
  try {
    const data = await hostJson('/api/deepseek-chat/conversation', {
      action: 'version',
      id: state.activeId,
      messageId,
      direction: direction < 0 ? 'prev' : 'next',
    })
    if (sequence !== conversationLoadSequence) return
    if (Array.isArray(data.summaries)) applyOrganization(data)
    const messages = data.conversation?.messages
    if (Array.isArray(messages)) {
      chatStore.set({
        messages,
        conversationError: '',
        editingId: null,
        editDraft: '',
        focusMessage: { id: typeof data.selectedId === 'string' ? data.selectedId : messageId, at: Date.now() },
      })
    }
  } catch (error) {
    if (sequence !== conversationLoadSequence) return
    chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
  }
}



let settingsSequence = 0
let settingsChain = Promise.resolve()

async function saveSettings(patch, { quiet = true, rollback = null } = {}) {
  const owner = chatStore.state.activeId
  const sequence = ++settingsSequence
  const before = rollback ?? chatStore.state.settings
  chatStore.set({ settings: { ...chatStore.state.settings, ...patch } })
  const request = settingsChain.then(() => hostJson('/api/deepseek-chat/settings', patch))
  settingsChain = request.catch(() => {})
  try {
    const data = await request
    if (sequence === settingsSequence) {
      const { thinking, search } = chatStore.state.settings
      chatStore.set({ settings: { ...data.settings, thinking, search }, auth: data.auth,
        bootData: { ...chatStore.state.bootData, settings: data.settings } })
      if (!quiet) chatStore.toast(tr('settingsSaved'), 'success')
    } else {
      chatStore.set({ auth: data.auth })
    }
    return true
  } catch (error) {
    if (sequence === settingsSequence && owner === chatStore.state.activeId) chatStore.set({ settings: before })
    chatStore.toast(tr('settingsSaveFailed', { message: error instanceof Error ? error.message : String(error) }), 'error')
    return false
  }
}

function toggleThinking() {
  const before = chatStore.state.settings
  const next = !before.thinking
  chatStore.set({ settings: { ...before, thinking: next } })
  if (chatStore.state.activeId === null) void saveSettings({ thinking: next }, { rollback: before })
}

function toggleSearch() {
  const before = chatStore.state.settings
  const next = !before.search
  chatStore.set({ settings: { ...before, search: next } })
  if (chatStore.state.activeId === null) void saveSettings({ search: next }, { rollback: before })
}

function toggleDocuments() {
  chatStore.set({ documents: chatStore.state.documents !== true })
}

/* ------------------------------------------------------------------------- */
/* Document tasks: local copies, preview, open and download                   */
/* ------------------------------------------------------------------------- */

const ARTIFACT_EXT = new Set([
  'doc', 'docx', 'odt', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'odp',
  'pdf', 'txt', 'md', 'markdown',
])
const PREVIEW_EXT = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pdf'])
/** Raster resolution requested from the Host: twice the CSS page width, capped by the Host. */
const PREVIEW_DPI = 210
/** Once the page count is known, the pages after the first warm up in one batch. */
const PREVIEW_WARM_PAGES = 4
/** Page loads stay one or two pages ahead of the scroll position. */
const PREVIEW_AHEAD_PAGES = 2
const PREVIEW_ZOOM_MIN = 0.5
const PREVIEW_ZOOM_MAX = 3
const PREVIEW_ZOOM_STEP = 0.25
/** Page rasters retained per preview; pages far from the reader are released. */
const PREVIEW_PAGE_CACHE = 32
/** Pages this close to the reader are never released, whatever the page size. */
const PREVIEW_PAGE_KEEP = 6
/** Magic of the Host's framed preview batch: `DSCP`. */
const PREVIEW_FRAME_MAGIC = 0x44534350
let previewSequence = 0
/** Pages currently requested for the open preview, as `${sequence}:${page}`. */
const previewInFlight = new Set()

function artifactFileOf(name) {
  const ext = String(name).split('.').pop().toLowerCase()
  return ARTIFACT_EXT.has(ext)
}

function artifactPreviewable(file) {
  if (file === null || typeof file !== 'object') return false
  return PREVIEW_EXT.has(String(file.name).split('.').pop().toLowerCase())
}

function artifactConversationId(conversationId) {
  return typeof conversationId === 'string' && conversationId !== ''
    ? conversationId
    : chatStore.state.activeId
}

/** Store one attachment's bytes in the document workspace before the task. */
async function uploadArtifactAttachment(conversationId, item, signal) {
  const response = await hostFetch(
    `/api/deepseek-chat/artifact/upload?conversationId=${encodeURIComponent(conversationId)}`,
    {
      signal,
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(item.name),
      },
      body: item.file,
    },
  )
  const text = await response.text()
  let value = null
  try {
    value = JSON.parse(text)
  } catch {
    value = null
  }
  if (!response.ok) {
    const error = new Error(value?.error?.message || `HTTP ${response.status}`)
    error.payload = value?.error
    throw error
  }
  return value?.file
}

function releasePreviewUrl(preview) {
  if (preview?.url && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(preview.url)
    } catch {
      // The URL may already be released.
    }
  }
}

/** Release every page render held by one preview, including the compatibility `url`. */
function releasePreviewUrls(preview) {
  if (preview === null || typeof preview !== 'object') return
  const urls = new Set()
  if (typeof preview.url === 'string' && preview.url !== '') urls.add(preview.url)
  const pages = preview.pages ?? {}
  for (const entry of Object.values(pages)) {
    if (entry !== null && typeof entry === 'object' && typeof entry.url === 'string' && entry.url !== '') {
      urls.add(entry.url)
    }
  }
  for (const url of urls) releasePreviewUrl({ url })
}

/** One loaded page render, or the first page's legacy `url`, when present. */
function previewPageEntry(preview, page) {
  const entry = preview?.pages?.[page]
  if (entry !== null && typeof entry === 'object' && typeof entry.url === 'string' && entry.url !== '') return entry
  if (page === 1 && typeof preview?.url === 'string' && preview.url !== '') {
    return { url: preview.url, width: 0, height: 0 }
  }
  return undefined
}

/** Decode one URL-encoded response header, tolerating an absent or malformed value. */
function previewHeader(response, name) {
  const value = response.headers.get(name) ?? ''
  if (value === '') return ''
  try {
    return decodeURIComponent(value)
  } catch {
    return ''
  }
}

/**
 * Read the Host's framed preview batch into `{ page, width, height, bytes }`
 * entries. The layout is `DSCP`, the image count, then one fixed header and the
 * PNG bytes per image; a malformed batch fails the whole range.
 */
function readPreviewFrames(buffer) {
  const view = new DataView(buffer)
  if (buffer.byteLength < 8 || view.getUint32(0) !== PREVIEW_FRAME_MAGIC) {
    throw new Error('invalid preview response')
  }
  const count = view.getUint32(4)
  if (count < 1 || count > 64) throw new Error('invalid preview response')
  const frames = []
  let offset = 8
  for (let index = 0; index < count; index += 1) {
    if (offset + 16 > buffer.byteLength) throw new Error('truncated preview response')
    const page = view.getUint32(offset)
    const width = view.getUint32(offset + 4)
    const height = view.getUint32(offset + 8)
    const length = view.getUint32(offset + 12)
    offset += 16
    if (length === 0 || offset + length > buffer.byteLength) throw new Error('truncated preview response')
    frames.push({ page, width, height, bytes: new Uint8Array(buffer, offset, length) })
    offset += length
  }
  return frames
}

/** The `dsh-resource://file/session/…` address of one absolute path, matching
 * `@deepseek-ai/dsh-util-workspace-path`'s `sessionFileAddress` grammar. */
function sessionFileAddress(sessionId, absolutePath) {
  const encode = segment => encodeURIComponent(segment).replace(/%3A/gi, ':')
  const normalized = String(absolutePath).replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const encoded = normalized.split('/').map(encode).join('/')
  return `dsh-resource://file/session/${encode(String(sessionId))}/${encoded}`
}

function openArtifactPreview(file, conversationId) {
  if (!artifactPreviewable(file)) {
    chatStore.toast(tr('artifactPreviewUnavailable'), 'warning')
    return
  }
  const id = artifactConversationId(conversationId)
  if (id === null) return
  previewSequence += 1
  previewInFlight.clear()
  releasePreviewUrls(chatStore.state.preview)
  chatStore.set({
    preview: {
      conversationId: id,
      file,
      page: 1,
      // Unknown until the first batch reports it; the dialog treats 0 as one page.
      pageCount: 0,
      pages: {},
      sizes: {},
      pageErrors: {},
      url: '',
      loading: true,
      error: '',
      missingFonts: '',
      zoom: 1,
      sessionId: '',
      path: '',
    },
  })
  // One page first: its response carries the page count, so the warm-up batch
  // never asks the Host to render a page past the end of the document.
  void loadArtifactPreviewPages(1, 1)
}

/**
 * Fetch one consecutive run of missing pages for the open preview, as a single
 * framed response. Pages already rendered, failed, or in flight are skipped, so
 * scrolling and navigation may call this freely; the run starts at `startPage`
 * and stops at the first gap.
 */
async function loadArtifactPreviewPages(startPage, count) {
  const preview = chatStore.state.preview
  if (preview === null) return
  const sequence = previewSequence
  const knownCount = Number(preview.pageCount) > 0 ? Number(preview.pageCount) : Infinity
  const pages = []
  for (let page = Math.max(1, Math.floor(startPage)); page < startPage + count && page <= knownCount; page += 1) {
    if (previewPageEntry(preview, page) !== undefined) continue
    if (preview.pageErrors?.[page] !== undefined) continue
    if (previewInFlight.has(`${sequence}:${page}`)) continue
    if (pages.length > 0 && page !== pages[pages.length - 1] + 1) break
    pages.push(page)
  }
  if (pages.length === 0) return
  for (const page of pages) previewInFlight.add(`${sequence}:${page}`)
  const first = pages[0]
  try {
    const response = await hostFetch(
      `/api/deepseek-chat/artifact/preview?conversationId=${encodeURIComponent(preview.conversationId)}`
      + `&file=${encodeURIComponent(preview.file.relPath)}&page=${first}&count=${pages.length}`
      + `&dpi=${PREVIEW_DPI}`,
    )
    if (sequence !== previewSequence) return
    const current = chatStore.state.preview
    if (current === null) return
    const sessionId = previewHeader(response, 'x-file-session')
    const absolutePath = previewHeader(response, 'x-file-path')
    if (!response.ok) {
      const message = `HTTP ${response.status}`
      const loaded = Object.keys(current.pages ?? {}).length > 0
      const pageErrors = { ...(current.pageErrors ?? {}) }
      if (loaded) for (const page of pages) pageErrors[page] = message
      chatStore.set({
        preview: {
          ...current,
          ...(sessionId === '' ? {} : { sessionId }),
          ...(absolutePath === '' ? {} : { path: absolutePath }),
          loading: false,
          error: loaded ? current.error : message,
          pageErrors,
        },
      })
      return
    }
    const frames = readPreviewFrames(await response.arrayBuffer())
    if (sequence !== previewSequence) return
    const latest = chatStore.state.preview
    if (latest === null) return
    const nextPages = { ...(latest.pages ?? {}) }
    const nextSizes = { ...(latest.sizes ?? {}) }
    for (const [index, frame] of frames.entries()) {
      const page = frame.page > 0 ? frame.page : (pages[index] ?? first + index)
      const url = URL.createObjectURL(new Blob([frame.bytes], { type: 'image/png' }))
      nextPages[page] = { url, width: frame.width, height: frame.height }
      if (frame.width > 0 && frame.height > 0) nextSizes[page] = { width: frame.width, height: frame.height }
    }
    const fonts = previewHeader(response, 'x-missing-fonts')
    const nextPageCount = Math.max(1, Number(response.headers.get('x-page-count') ?? '0') || latest.pageCount || 1)
    const firstResponse = Number(latest.pageCount) < 1
    // Bound the retained rasters: release the pages farthest from the reader
    // first, never the current page or its two neighbours.
    const cached = Object.keys(nextPages).map(Number).filter(page => Number.isFinite(page))
    let removed = 0
    if (cached.length > PREVIEW_PAGE_CACHE) {
      const center = latest.page ?? 1
      const farthest = cached
        .filter(page => Math.abs(page - center) > PREVIEW_PAGE_KEEP)
        .sort((left, right) => Math.abs(right - center) - Math.abs(left - center))
      for (const page of farthest) {
        if (cached.length - removed <= PREVIEW_PAGE_CACHE) break
        releasePreviewUrl(nextPages[page])
        delete nextPages[page]
        removed += 1
      }
    }
    chatStore.set({
      preview: {
        ...latest,
        ...(sessionId === '' ? {} : { sessionId }),
        ...(absolutePath === '' ? {} : { path: absolutePath }),
        pages: nextPages,
        sizes: nextSizes,
        pageCount: nextPageCount,
        url: nextPages[latest.page]?.url ?? latest.url,
        loading: false,
        error: '',
        ...(fonts === '' ? {} : { missingFonts: fonts }),
      },
    })
    if (firstResponse && nextPageCount > 1) {
      void loadArtifactPreviewPages((latest.page ?? 1) + 1, PREVIEW_WARM_PAGES - 1)
    }
  } catch (error) {
    if (sequence !== previewSequence) return
    const current = chatStore.state.preview
    if (current === null) return
    const message = error instanceof Error ? error.message : String(error)
    const loaded = Object.keys(current.pages ?? {}).length > 0
    const pageErrors = { ...(current.pageErrors ?? {}) }
    if (loaded) for (const page of pages) pageErrors[page] = message
    chatStore.set({
      preview: {
        ...current,
        loading: false,
        error: loaded ? current.error : message,
        pageErrors,
      },
    })
  } finally {
    for (const page of pages) previewInFlight.delete(`${sequence}:${page}`)
  }
}

/** Render one page and the page after it, unless they are already loaded or loading. */
function ensureArtifactPreviewPage(page) {
  void loadArtifactPreviewPages(page, PREVIEW_AHEAD_PAGES)
}

/** Make one page current: remember it and render it if needed. */
function goToArtifactPreviewPage(page) {
  const preview = chatStore.state.preview
  if (preview === null) return
  const target = Math.min(Math.max(1, Math.floor(page) || 1), Math.max(1, preview.pageCount ?? 1))
  if (target !== preview.page) {
    const entry = previewPageEntry(preview, target)
    chatStore.set({ preview: { ...preview, page: target, url: entry?.url ?? '' } })
  }
  ensureArtifactPreviewPage(target)
}

/** Record the page under the reader's viewport without requesting it. */
function setArtifactPreviewPage(page) {
  const preview = chatStore.state.preview
  if (preview === null) return
  const target = Math.min(Math.max(1, Math.floor(page) || 1), Math.max(1, preview.pageCount ?? 1))
  if (target === preview.page) return
  chatStore.set({ preview: { ...preview, page: target } })
}

/** Clamp and store one zoom factor; `1` fits the page width. */
function setArtifactPreviewZoom(zoom) {
  const preview = chatStore.state.preview
  if (preview === null) return
  const value = Math.round(Number(zoom) * 100) / 100
  if (!Number.isFinite(value)) return
  const next = Math.min(PREVIEW_ZOOM_MAX, Math.max(PREVIEW_ZOOM_MIN, value))
  if (next === preview.zoom) return
  chatStore.set({ preview: { ...preview, zoom: next } })
}

/** Move the zoom by one step from the current factor. */
function zoomArtifactPreview(delta) {
  const preview = chatStore.state.preview
  if (preview === null) return
  setArtifactPreviewZoom((preview.zoom ?? 1) + delta)
}

/** Clear one page's failure and request it again. */
function retryArtifactPreviewPage(page) {
  const preview = chatStore.state.preview
  if (preview === null) return
  const pageErrors = { ...(preview.pageErrors ?? {}) }
  delete pageErrors[page]
  chatStore.set({ preview: { ...preview, pageErrors, error: '' } })
  void loadArtifactPreviewPages(page, 1)
}

function closeArtifactPreview() {
  previewSequence += 1
  previewInFlight.clear()
  releasePreviewUrls(chatStore.state.preview)
  chatStore.set({ preview: null })
}

/** The official right Sidebar navigation service, when this Client has one. */
function dshPreviewService() {
  try {
    const service = appCtx?.get?.('sidebarRight')
    return service !== undefined && service !== null && typeof service.openResource === 'function'
      ? service
      : undefined
  } catch {
    return undefined
  }
}

/** Whether this Client runs with the official right Sidebar preview available. */
function dshPreviewAvailable() {
  return dshPreviewService() !== undefined
}

/** The official DSH preview service and this file's Session address parts. */
function artifactOfficialTarget() {
  const service = dshPreviewService()
  if (service === undefined) return undefined
  const preview = chatStore.state.preview
  if (preview === null) return undefined
  const sessionId = typeof preview.sessionId === 'string' ? preview.sessionId : ''
  const absolutePath = typeof preview.path === 'string' ? preview.path : ''
  if (sessionId === '' || absolutePath === '') return undefined
  return { service, sessionId, absolutePath }
}

/**
 * Hand this file to the official Sidebar document preview, which renders PDFs
 * with the official viewer, spreadsheets with the grid, and Office files with
 * the native Desktop renderer when that bundle is enabled. The Chat view covers
 * the whole frame, so the preview is only visible after Chat closes; the panel
 * opens first so a failure leaves the dialog where it was.
 */
function openArtifactInDshPreview() {
  const target = artifactOfficialTarget()
  if (target === undefined) {
    chatStore.toast(tr('artifactOfficialUnavailable'), 'warning')
    return
  }
  try {
    target.service.openResource(sessionFileAddress(target.sessionId, target.absolutePath), {
      destination: 'sidebar',
    })
  } catch (error) {
    chatStore.toast(
      tr('artifactOfficialFailed', { message: error instanceof Error ? error.message : String(error) }),
      'error',
    )
    return
  }
  closeArtifactPreview()
  closeChat()
}

async function openArtifactFile(file, conversationId) {
  const id = artifactConversationId(conversationId)
  if (id === null) return
  try {
    await hostJson('/api/deepseek-chat/artifact/open', { conversationId: id, file: file.relPath })
  } catch (error) {
    chatStore.toast(tr('artifactOpenFailed', { message: error instanceof Error ? error.message : String(error) }), 'error')
  }
}

async function downloadArtifact(file, conversationId) {
  const id = artifactConversationId(conversationId)
  if (id === null) return
  try {
    const response = await hostFetch(
      `/api/deepseek-chat/artifact/file?conversationId=${encodeURIComponent(id)}`
      + `&file=${encodeURIComponent(file.relPath)}`,
    )
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = file.name
    document.body.appendChild(anchor)
    // A synthetic click keeps this download from being mistaken for a second
    // programmatic file-picker activation.
    anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (error) {
    chatStore.toast(tr('artifactDownloadFailed', { message: error instanceof Error ? error.message : String(error) }), 'error')
  }
}

/** Answer one pending Documents approval; the Host turn continues with it. */
async function answerArtifactApproval(conversationId, key, outcome) {
  const id = artifactConversationId(conversationId)
  if (id === null) return
  await hostJson('/api/deepseek-chat/artifact/approval', { conversationId: id, key, outcome })
  // Clear the card immediately; the Host's next progress frame confirms it.
  const clear = (message) => {
    if (!Array.isArray(message?.blocks)) return message
    let changed = false
    const blocks = message.blocks.map((block) => {
      if (block?.type !== 'artifact' || block?.approval?.key !== key) return block
      changed = true
      return { ...block, approval: null }
    })
    return changed ? { ...message, blocks } : message
  }
  const turn = conversationTurns.get(id)
  if (turn !== undefined) turn.messages = turn.messages.map(clear)
  if (chatStore.state.activeId === id) {
    chatStore.set({ messages: chatStore.state.messages.map(clear) })
  }
}

/** Send one supplementary requirement into a running Documents turn. */
async function steerArtifact(conversationId, text) {
  const id = artifactConversationId(conversationId)
  if (id === null) return
  await hostJson('/api/deepseek-chat/artifact/steer', { conversationId: id, text })
}

/* ------------------------------------------------------------------------- */
/* Model preference                                                          */
/* ------------------------------------------------------------------------- */

/**
 * Point the composer at the model configuration of one conversation.
 * `id === null` is the blank new-chat page, which uses the Host defaults.
 * The raw ids are stored; the model menu normalises them against the catalog,
 * so an id this Host no longer serves can never break the composer.
 */
const modelWrites = new Map()

function applyModelConfigFor(id) {
  const pending = modelWrites.get(id)
  if (pending) return chatStore.set({ modelChoice: pending.choice })
  const config = chatStore.state.modelConfig
  const override = id !== null && config?.conversations?.[id] !== undefined ? config.conversations[id] : null
  const model = override?.model ?? config?.defaults?.model ?? 'deepseek-flash'
  const effort = override?.effort ?? config?.defaults?.effort ?? 'high'
  chatStore.set({ modelChoice: { model, effort } })
}

/**
 * Persist one model/effort change. A blank chat updates the default for new
 * conversations; an open conversation stores its own override. The UI updates
 * first and rolls back when the Host rejects the write.
 */
async function saveModelChoice(patch) {
  const before = chatStore.state.modelChoice
  const conversationId = chatStore.state.activeId
  const choice = { ...before, ...patch }
  chatStore.set({ modelChoice: choice })
  const submit = () => hostJson('/api/deepseek-chat/model', {
    action: 'set', ...(conversationId === null ? {} : { conversationId }), ...choice,
  })
  const prior = modelWrites.get(conversationId)
  const request = prior ? prior.request.then(submit, submit) : submit()
  modelWrites.set(conversationId, { choice, request })
  try {
    const data = await request
    if (modelWrites.get(conversationId)?.request !== request || deletedChats.has(conversationId)) return true
    if (data?.modelConfig !== undefined) {
      chatStore.set({
        modelConfig: conversationId === null
          ? { ...chatStore.state.modelConfig, defaults: data.modelConfig.defaults }
          : { ...chatStore.state.modelConfig, conversations: {
              ...chatStore.state.modelConfig?.conversations,
              [conversationId]: data.modelConfig.conversations?.[conversationId] ?? choice,
            } },
        models: Array.isArray(data.models) && data.models.length > 0 ? data.models : chatStore.state.models,
      })
    }
    return true
  } catch (error) {
    if (error?.status === 404) {
      // An older Host half has no model route; keep the local choice and make
      // no promise about persistence instead of alarming the user.
      return false
    }
    if (modelWrites.get(conversationId)?.request !== request || conversationId !== chatStore.state.activeId) return false
    chatStore.set({ modelChoice: before })
    chatStore.toast(tr('modelConfigFailed', {
      message: error instanceof Error ? error.message : String(error),
    }), 'error')
    return false
  } finally {
    if (modelWrites.get(conversationId)?.request === request) modelWrites.delete(conversationId)
  }
}

function selectModel(modelId) {
  const model = modelCatalog().find(item => item.id === modelId)
  if (model === undefined) return
  const efforts = modelEfforts(model)
  const current = chatStore.state.modelChoice
  const effort = efforts.includes(current.effort) ? current.effort : (efforts.includes('high') ? 'high' : efforts[0])
  void saveModelChoice({ model: model.id, effort })
}

function selectEffort(effort) {
  const { efforts } = currentModelChoice()
  if (!efforts.includes(effort)) return
  void saveModelChoice({ effort })
}

/**
 * A request that names a model this API no longer serves is recoverable: fall
 * back to the default model so the retry button does the useful thing instead
 * of failing again.
 */
function recoverUnavailableModel(payload) {
  if (payload?.code !== 'INVALID_MODEL') return false
  const fallback = modelCatalog().find(model => model.id === 'deepseek-flash') ?? modelCatalog()[0]
  if (fallback !== undefined) void saveModelChoice({ model: fallback.id, effort: 'high' })
  chatStore.toast(tr('modelUnavailable'), 'warning')
  return true
}

/** Composer send key preference; browser-only, so it never needs the Host. */
function setSendKey(mode) {
  const next = mode === 'ctrl-enter' ? 'ctrl-enter' : 'enter'
  chatStore.set({ sendKey: next })
  writeStored({ sendKey: next })
}

/* ------------------------------------------------------------------------- */
/* Per-conversation drafts                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Keep the File, abort handle and preview URL alive until removal or deletion.
 */
const draftStash = new Map()

function stashDraft() {
  const { activeId, draft, attachments, knowledge, editingId, editDraft, documents, settings } = chatStore.state
  draftStash.set(activeId, {
    draft, attachments, editingId, editDraft, documents, selected: knowledge.selected,
    thinking: settings.thinking, search: settings.search,
  })
}

function restoreDraft(id) {
  const entry = draftStash.get(id)
  draftStash.delete(id)
  chatStore.set({
    documents: entry?.documents ?? false,
    settings: { ...chatStore.state.settings,
      thinking: entry?.thinking ?? chatStore.state.bootData?.settings?.thinking ?? false,
      search: entry?.search ?? chatStore.state.bootData?.settings?.search ?? false },
    draft: entry?.draft ?? '', attachments: entry?.attachments ?? [],
    editingId: entry?.editingId ?? null, editDraft: entry?.editDraft ?? '',
    ...(id === null ? { knowledge: { ...chatStore.state.knowledge, selected: entry?.selected ?? [] } } : {}),
  })
}

function forgetDraft(id) {
  draftStash.delete(id)
}

/** Whether a saved key makes voice input usable, without reading the key. */
function asrConfiguredFromAuth(auth) {
  return auth?.chatKeyConfigured === true || auth?.dshKeyConfigured === true
}

async function saveKey(key) {
  const data = await hostJson('/api/deepseek-chat/key', { key })
  chatStore.set({
    auth: data.auth,
    asr: chatStore.state.asr === null
      ? null
      : { ...chatStore.state.asr, configured: asrConfiguredFromAuth(data.auth) },
  })
  chatStore.toast(tr('keySaved'), 'success')
}

async function clearKey() {
  const data = await hostJson('/api/deepseek-chat/key', { clear: true })
  chatStore.set({
    auth: data.auth,
    asr: chatStore.state.asr === null
      ? null
      : { ...chatStore.state.asr, configured: asrConfiguredFromAuth(data.auth) },
  })
  chatStore.toast(tr('keyCleared'), 'success')
}

function fileExtension(name) {
  const dot = typeof name === 'string' ? name.lastIndexOf('.') : -1
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ''
}

function isImageName(name, mimeType) {
  return (typeof mimeType === 'string' && mimeType.startsWith('image/')) || IMAGE_EXT.has(fileExtension(name))
}

function formatSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

function formatTime(timestamp) {
  try {
    return new Intl.DateTimeFormat(appCtx?.locale.getSnapshot().active === 'zh' ? 'zh-CN' : 'en-US', {
      hour: '2-digit', minute: '2-digit',
    }).format(new Date(timestamp))
  } catch {
    return ''
  }
}

function attachmentFileLimit(name) {
  const limits = chatStore.state.limits
  const bytes = LAYOUT_EXT.has(fileExtension(name)) || isImageName(name, '') ? limits.maxUploadBytes : limits.maxUserDataBytes
  return bytes / 1024 / 1024
}

function normalizeLimits(input) {
  const value = input !== null && typeof input === 'object' ? input : {}
  const positive = (candidate, fallback) => (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0 ? candidate : fallback)
  return {
    maxFiles: Math.floor(positive(value.maxFiles, MAX_FILES)),
    maxUploadBytes: positive(value.maxUploadBytes, MAX_UPLOAD_MB * 1024 * 1024),
    maxUserDataBytes: positive(value.maxUserDataBytes, MAX_USER_DATA_MB * 1024 * 1024),
  }
}

let uploadActive = 0
const uploadQueue = []

function pumpUploads() {
  while (uploadActive < 3 && uploadQueue.length > 0) {
    const task = uploadQueue.shift()
    uploadActive += 1
    task().finally(() => {
      uploadActive -= 1
      pumpUploads()
    })
  }
}

function updateAttachment(id, patch) {
  for (const entry of draftStash.values()) {
    const index = entry.attachments.findIndex(item => item.id === id)
    if (index < 0) continue
    entry.attachments[index] = { ...entry.attachments[index], ...patch }
    return
  }
  chatStore.set({
    attachments: chatStore.state.attachments.map(item => (item.id === id ? { ...item, ...patch } : item)),
  })
}

async function uploadAttachment(attachment, file, signal) {
  updateAttachment(attachment.id, { status: 'uploading', error: '' })
  try {
    const response = await hostFetch('/api/deepseek-chat/upload', {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        'x-file-name': encodeURIComponent(attachment.name),
        'x-file-mime': attachment.mimeType,
      },
      body: file,
      signal,
    })
    const text = await response.text()
    let value
    try {
      value = JSON.parse(text)
    } catch {
      throw new Error(text || `HTTP ${response.status}`)
    }
    if (!response.ok) {
      const error = new Error(value?.error?.message || `HTTP ${response.status}`)
      error.payload = value?.error
      throw error
    }
    updateAttachment(attachment.id, {
      status: 'ready',
      fileId: value.file.fileId,
      name: value.file.name,
      size: value.file.bytes,
      mimeType: value.file.mimeType,
      isImage: value.file.isImage === true,
      purpose: value.file.purpose,
      error: '',
    })
  } catch (error) {
    const code = error?.payload?.code
    updateAttachment(attachment.id, {
      status: 'error',
      error: error instanceof Error ? error.message : String(error),
    })
    if ((code === 'AUTH_REQUIRED' || code === 'AUTH') && chatStore.state.attachments.some(item => item.id === attachment.id)) {
      chatStore.set({ settingsOpen: true })
      chatStore.toast(tr('noAuthBody'), 'warning')
    }
  }
}

function addFiles(fileList) {
  const files = [...fileList]
  const existing = chatStore.state.attachments.length
  const maxFiles = chatStore.state.limits.maxFiles
  if (existing + files.length > maxFiles) {
    chatStore.toast(tr('tooManyFiles', { count: maxFiles }), 'warning')
    return
  }
  const accepted = []
  for (const file of files) {
    if (file.size === 0) {
      chatStore.toast(tr('emptyFile'), 'warning')
      continue
    }
    if (!ACCEPT_EXT.includes(fileExtension(file.name))) {
      chatStore.toast(tr('unsupportedFile'), 'warning')
      continue
    }
    const limit = attachmentFileLimit(file.name)
    if (file.size > limit * 1024 * 1024) {
      chatStore.toast(tr('fileTooLarge', { size: limit }), 'warning')
      continue
    }
    const image = isImageName(file.name, file.type)
    let previewUrl = ''
    if (image && typeof URL.createObjectURL === 'function') {
      try {
        previewUrl = URL.createObjectURL(file)
      } catch {
        previewUrl = ''
      }
    }
    const attachment = {
      id: uid(),
      name: file.name || 'file',
      size: file.size,
      mimeType: file.type || '',
      isImage: image,
      status: 'uploading',
      fileId: '',
      error: '',
      previewUrl,
      file,
      controller: new AbortController(),
    }
    accepted.push(attachment)
  }
  if (accepted.length === 0) return
  chatStore.set({ attachments: [...chatStore.state.attachments, ...accepted] })
  for (const attachment of accepted) {
    const file = attachment.file
    uploadQueue.push(() => uploadAttachment(attachment, file, attachment.controller.signal))
  }
  pumpUploads()
}

function retryAttachment(id) {
  const attachment = chatStore.state.attachments.find(item => item.id === id)
  if (!attachment?.file) return
  if (attachment.controller?.signal.aborted) attachment.controller = new AbortController()
  uploadQueue.push(() => uploadAttachment(attachment, attachment.file, attachment.controller.signal))
  pumpUploads()
}

function removeAttachment(id) {
  const attachment = chatStore.state.attachments.find(item => item.id === id)
  attachment?.controller?.abort()
  if (attachment?.previewUrl && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(attachment.previewUrl)
    } catch {
      // The URL may already be released.
    }
  }
  chatStore.set({ attachments: chatStore.state.attachments.filter(item => item.id !== id) })
}

function clearComposer(id) {
  const entry = id === chatStore.state.activeId ? chatStore.state : draftStash.get(id)
  for (const attachment of entry?.attachments ?? []) {
    attachment.controller?.abort()
    if (attachment.previewUrl && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(attachment.previewUrl)
      } catch {
        // The URL may already be released.
      }
    }
  }
}

let pendingFrame = 0

/**
 * Mark any still-running document card as settled. The browser owns this only
 * when the Host never sent a final frame (a stopped or broken stream); a Host
 * message always carries the authoritative block state.
 */
function settleArtifactBlocks(message, status) {
  const blocks = Array.isArray(message.blocks) ? message.blocks : []
  let changed = false
  const next = blocks.map((block) => {
    if (block?.type !== 'artifact' || block.status !== 'running') return block
    changed = true
    return { ...block, status }
  })
  return changed ? { ...message, blocks: next } : message
}

function applyClientEvent(reply, event, indexes) {
  const next = reply.status === 'streaming' ? reply : { ...reply, status: 'streaming' }
  if (event === null || typeof event !== 'object') return next
  // Document turns carry one complete block list per frame: progress rows and the
  // final files are already host-validated, so the browser never merges deltas.
  if (event.type === 'artifact' && Array.isArray(event.blocks)) {
    return { ...next, blocks: event.blocks }
  }
  if (event.type === 'message_start') {
    return {
      ...next,
      usage: event.message?.usage ?? next.usage,
      model: typeof event.message?.model === 'string' ? event.message.model : next.model,
    }
  }
  if (event.type === 'content_block_start') {
    indexes.delete(event.index)
    const block = event.content_block
    let stored = null
    if (block?.type === 'text') stored = { type: 'text', text: block.text ?? '', citations: [] }
    else if (block?.type === 'thinking') stored = { type: 'thinking', thinking: block.thinking ?? '', signature: '', startedAt: Date.now() }
    else if (block?.type === 'server_tool_use') stored = { type: 'server_tool_use', id: block.id, name: block.name, input: block.input ?? {}, kind: block.kind ?? 'search' }
    else if (block?.type === 'web_search_tool_result') {
      stored = {
        type: 'web_search_tool_result', tool_use_id: block.tool_use_id, kind: block.kind ?? 'search',
        content: Array.isArray(block.content) ? block.content.map(item => ({
          type: item?.type, title: item?.title, url: item?.url, snippet: item?.snippet,
          site_name: item?.site_name ?? null, site_icon: item?.site_icon ?? null, page_age: item?.page_age ?? null,
          error_code: item?.error_code,
        })) : [],
      }
    } else if (block?.type === 'web_fetch_tool_result') {
      stored = {
        type: 'web_fetch_tool_result', tool_use_id: block.tool_use_id, kind: block.kind ?? 'deep_search',
        content: block.content, signature: block.signature,
      }
    }
    if (stored === null) return next
    indexes.set(event.index, next.blocks.length)
    return { ...next, blocks: [...next.blocks, stored] }
  }
  if (event.type === 'content_block_delta') {
    const index = indexes.get(event.index)
    if (index === undefined) return next
    const block = next.blocks[index]
    const delta = event.delta
    if (!block || !delta) return next
    const blocks = next.blocks.slice()
    if (block.type === 'text' && delta.type === 'text_delta') blocks[index] = { ...block, text: block.text + delta.text }
    else if (block.type === 'thinking' && delta.type === 'thinking_delta') blocks[index] = { ...block, thinking: block.thinking + delta.thinking }
    else if (block.type === 'thinking' && delta.type === 'signature_delta') blocks[index] = { ...block, signature: block.signature + delta.signature }
    else if (block.type === 'text' && delta.type === 'citations_delta' && delta.citation) {
      const citation = {
        type: delta.citation.type, url: delta.citation.url, title: delta.citation.title,
        cited_text: delta.citation.cited_text, encrypted_index: delta.citation.encrypted_index,
      }
      if (!block.citations.some(item => item.url === citation.url)) {
        blocks[index] = { ...block, citations: [...block.citations, citation] }
      }
    }
    return { ...next, blocks }
  }
  if (event.type === 'content_block_stop') {
    const index = indexes.get(event.index)
    if (index === undefined) return next
    indexes.delete(event.index)
    const block = next.blocks[index]
    if (block?.type === 'thinking' && block.endedAt === undefined) {
      const blocks = next.blocks.slice()
      blocks[index] = { ...block, endedAt: Date.now() }
      return { ...next, blocks }
    }
    return next
  }
  if (event.type === 'message_delta') {
    return {
      ...next,
      stopReason: event.delta?.stop_reason ?? next.stopReason,
      stopDetails: event.delta?.stop_details ?? next.stopDetails,
      usage: event.usage ?? next.usage,
      title: typeof event.delta?.title === 'string' ? event.delta.title.trim() : next.title,
    }
  }
  return next
}

/**
 * Consume one NDJSON turn stream.
 *
 * `initialMessages` is the optimistic branch shown immediately; the Host's
 * `start` frame replaces it with the authoritative active path (including new
 * ids, version positions and file metadata). Events are folded into
 * `assistant` and painted on the next animation frame.
 *
 * `restorePreStart` runs when the request failed or was cancelled before the
 * Host acknowledged the turn: the caller decides whether that means putting the
 * draft back in the composer (a fresh send) or restoring the previous branch
 * (an edit or regeneration).
 */
async function runTurnStream({
  conversationId, payload, assistant, initialMessages, userId = null, restorePreStart, prepare,
}) {
  const controller = new AbortController()
  if (deletedChats.has(conversationId) || chatStore.state.running[conversationId]) return
  const turn = {
    jobId: Array.isArray(chatStore.state.bootData?.turns) ? uid() : '',
    controller,
    conversationId,
    assistantId: assistant.id,
    userId,
    startedAt: Date.now(),
    messages: initialMessages,
    stopping: false,
  }
  conversationTurns.set(conversationId, turn)
  const activeAtStart = chatStore.state.activeId === conversationId
  if (activeAtStart) {
    conversationLoadSequence++
    chatStore.set({ messages: initialMessages, streaming: turn, stopping: false, conversationError: '' })
  }
  flag('failures', conversationId, false)
  setRunning(conversationId, true)
  clearUnread(conversationId)
  let current = assistant
  let started = false
  let finished = false
  const indexes = new Map()
  let frame = 0
  const isActive = () => chatStore.state.activeId === conversationId && !deletedChats.has(conversationId)
  const flush = () => {
    frame = 0
    if (!finished) replaceTurnAssistant(turn, current)
  }
  const schedule = () => {
    turn.latest = current
    if (!isActive() || !chatStore.state.open || frame !== 0) return
    frame = requestAnimationFrame(flush)
  }
  const finish = () => {
    if (deletedChats.has(conversationId)) {
      finished = true
      return
    }
    if (frame !== 0) {
      cancelAnimationFrame(frame)
      frame = 0
    }
    if (!finished) {
      finished = true
      replaceTurnAssistant(turn, current)
    }
    if (conversationTurns.get(conversationId) === turn) conversationTurns.delete(conversationId)
    setRunning(conversationId, false)
    if (isActive()) {
      chatStore.set({ streaming: null, stopping: false })
    }
    if (current.status === 'error') flag('failures', conversationId, current.error?.message || tr('chatFailed'))
    if (current.status === 'done' && (!isActive() || !chatStore.state.open)) markUnread(conversationId)
  }
  const restore = () => {
    // A pre-start failure belongs to the conversation that sent it. If the user
    // already switched away, never overwrite the newly visible conversation.
    finished = true
    if (deletedChats.has(conversationId)) return
    if (isActive() || !payload.mode) restorePreStart?.()
    else if (payload.mode === 'edit') {
      const entry = draftStash.get(conversationId)
      if (entry) Object.assign(entry, { editingId: payload.targetMessageId, editDraft: payload.text })
    }
    if (conversationTurns.get(conversationId) === turn) conversationTurns.delete(conversationId)
    setRunning(conversationId, false)
    if (isActive()) chatStore.set({ streaming: null, stopping: false })
  }
  const applyTitle = (title, titleAuto) => {
    if (typeof title !== 'string' || title === '') return
    const summary = chatStore.state.conversations.find(entry => entry.id === conversationId)
    if (summary) upsertSummary({ ...summary, title, ...(titleAuto === undefined ? {} : { titleAuto }) })
  }
  let submitted = false
  const recover = () => {
    finished = true
    conversationTurns.delete(conversationId)
    observeTurn({ id: conversationId, jobId: turn.jobId, queued: turn.queued,
      stopping: turn.stopping, restore: started ? null : restore })
  }
  try {
    if (prepare) {
      turn.preparing = true
      await prepare(controller.signal)
      turn.preparing = false
    }
    if (turn.stopping || deletedChats.has(conversationId)) return restore()
    submitted = true
    if (turn.jobId) {
      payload.jobId = turn.jobId
      payload.detachQueue = true
      payload.selectionSaved = true
    }
    await streamChat(payload, {
      signal: controller.signal,
      onItem(item) {
        if (finished || deletedChats.has(conversationId)) return
        if (item.type === 'queued') {
          turn.queued = true
          return recover()
        }
        if (item.type === 'start') {
          flag('queued', conversationId, false)
          started = true
          const hostAssistantId = typeof item.assistantMessageId === 'string' && item.assistantMessageId !== ''
            ? item.assistantMessageId
            : current.id
          current = { ...current, id: hostAssistantId }
          turn.assistantId = hostAssistantId
          let messages
          if (Array.isArray(item.messages) && item.messages.length > 0) {
            messages = withImportedMedia(withFilePreviews(item.messages, turn.messages))
          } else {
            // Older Host halves only send the ids; patch the optimistic branch.
            const hostUserId = typeof item.userMessage?.id === 'string' ? item.userMessage.id : null
            const hostFiles = Array.isArray(item.userMessage?.files) ? item.userMessage.files : null
            messages = turn.messages.map((message) => {
              if (message.id === assistant.id) return { ...message, id: hostAssistantId }
              if (hostUserId !== null && message.id === userId) {
                return { ...message, id: hostUserId, ...(hostFiles === null ? {} : { files: hostFiles }) }
              }
              return message
            })
          }
          turn.messages = messages
          turn.userId = typeof item.userMessageId === 'string' ? item.userMessageId : turn.userId
          if (isActive()) chatStore.set({ messages, streaming: turn, stopping: false })
          applyTitle(item.title)
          return
        }
        if (item.type === 'event') {
          current = applyClientEvent(current, item.event, indexes)
          schedule()
          return
        }
        if (item.type === 'title') {
          applyTitle(item.title, false)
          return
        }
        if (item.type === 'done') {
          current = item.message
            ? { ...item.message }
            : settleArtifactBlocks({ ...current, status: 'done', updatedAt: Date.now() }, 'done')
          if (item.conversation) upsertSummary(item.conversation)
          finish()
          return
        }
        if (item.type === 'error') {
          const info = friendlyError(item.error)
          current = item.message
            ? { ...item.message }
            : settleArtifactBlocks(
                { ...current, status: 'error', error: item.error ?? { message: info.text }, updatedAt: Date.now() },
                'error',
              )
          finish()
          if (!isActive() || !chatStore.state.open) return
          const recovered = recoverUnavailableModel(item.error)
          if (!recovered) chatStore.toast(info.text, 'error')
          if (info.action === 'settings') chatStore.set({ settingsOpen: true })
          return
        }
        if (item.type === 'aborted') {
          current = item.message
            ? { ...item.message }
            : settleArtifactBlocks({ ...current, status: 'stopped', updatedAt: Date.now() }, 'cancelled')
          finish()
        }
      },
    })
    if (!finished && turn.jobId && !deletedChats.has(conversationId)) return recover()
    if (!finished) {
      current = settleArtifactBlocks({ ...current, status: 'stopped', updatedAt: Date.now() }, 'cancelled')
      finish()
    }
  } catch (error) {
    if (finished || deletedChats.has(conversationId)) return
    if (turn.jobId && submitted && (!error.status || error.status === 409 && error.payload?.code === 'BUSY')) {
      return recover()
    }
    if (controller.signal.aborted || turn.stopping || error.payload?.code === 'ABORTED') {
      if (!started) {
        restore()
        return
      }
      current = settleArtifactBlocks({ ...current, status: 'stopped', updatedAt: Date.now() }, 'cancelled')
      finish()
    } else {
      const payloadInfo = error?.payload ?? { message: error instanceof Error ? error.message : String(error) }
      const info = friendlyError(payloadInfo, payloadInfo.message)
      flag('failures', conversationId, info.text)
      if (!isActive() || !chatStore.state.open) {
        if (!started) restore()
        else {
          current = { ...current, status: 'error', error: payloadInfo }
          finish()
        }
        return
      }
      const recovered = recoverUnavailableModel(payloadInfo)
      if (!started) {
        restore()
        if (!recovered) chatStore.toast(info.text, 'error')
        if (info.action === 'settings') chatStore.set({ settingsOpen: true })
        return
      }
      current = settleArtifactBlocks(
        { ...current, status: 'error', error: payloadInfo, updatedAt: Date.now() },
        'error',
      )
      finish()
      if (!recovered) chatStore.toast(info.text, 'error')
      if (info.action === 'settings') chatStore.set({ settingsOpen: true })
    }
  } finally {
    if (!finished) finish()
    if (!observed.has(conversationId)) flag('queued', conversationId, false)
  }
}

async function sendMessage() {
  const state = chatStore.state
  if (state.streaming !== null || state.conversationLoading || state.conversationError) return
  if (state.boot !== 'ready') {
    void ensureBoot()
    return
  }
  if (!state.auth?.ready) {
    chatStore.set({ settingsOpen: true })
    chatStore.toast(tr('noAuthBody'), 'warning')
    return
  }
  const uploading = state.attachments.some(item => item.status === 'uploading')
  if (uploading) {
    chatStore.toast(tr('waitUpload'), 'warning')
    return
  }
  const failed = state.attachments.find(item => item.status === 'error')
  if (failed) {
    chatStore.toast(tr('uploadFailed'), 'warning')
    return
  }
  const text = state.draft.trim()
  const readyFiles = state.attachments.filter(item => item.status === 'ready' && item.fileId)
  const sentAttachments = state.attachments.filter(item => item.status === 'ready' && item.fileId)
  if (text === '' && readyFiles.length === 0) return
  const choice = currentModelChoice()
  if (!modelCapability(choice.model, 'vision') && readyFiles.some(item => item.isImage)) {
    chatStore.toast(tr('modelUnsupportedImage'), 'warning')
    return
  }
  const sequence = conversationLoadSequence
  const artifactTurn = state.documents === true && state.bootData?.artifacts?.enabled === true
  let conversationId = state.activeId
  const restoreInput = () => {
    const visible = conversationId === chatStore.state.activeId
    const entry = visible ? chatStore.state : draftStash.get(conversationId)
    const input = {
      draft: [state.draft, entry?.draft].filter(Boolean).join('\n'),
      attachments: [...sentAttachments, ...(entry?.attachments ?? [])],
    }
    if (visible) chatStore.set(input)
    else draftStash.set(conversationId, { ...entry, ...input })
  }
  chatStore.set({ draft: '', attachments: [], editingId: null, editDraft: '',
    focusRequest: state.focusRequest + 1 })
  if (conversationId === null) {
    try {
      conversationId = await createConversation(sequence, state, choice)
    } catch (error) {
      restoreInput()
      chatStore.toast(error instanceof Error ? error.message : String(error), 'error')
      return
    }
  }
  conversationKnowledge.set(conversationId, state.knowledge.selected)
  const now = Date.now()
  const userMessage = {
    id: uid(),
    role: 'user',
    content: text,
    files: readyFiles.map(item => ({
      id: item.id,
      fileId: item.fileId,
      name: item.name,
      size: item.size,
      mimeType: item.mimeType,
      isImage: item.isImage,
      previewUrl: item.previewUrl || '',
    })),
    createdAt: now,
  }
  const reply = makeReplyPlaceholder(state.settings, choice)
  const previousMessages = state.messages
  const messages = [...previousMessages, userMessage, reply]
  await runTurnStream({
    conversationId,
    prepare: artifactTurn ? async signal => {
      for (const item of sentAttachments) {
        if (item.file && artifactFileOf(item.name)) await uploadArtifactAttachment(conversationId, item, signal)
      }
    } : undefined,
    payload: {
      conversationId,
      text,
      files: userMessage.files,
      thinking: reply.thinking,
      search: reply.search,
      model: reply.model,
      effort: reply.effort,
      locale: streamLocale(),
      ...(artifactTurn ? { artifact: true } : {}),
      knowledgeBaseIds: state.knowledge.selected,
    },
    assistant: reply,
    initialMessages: messages,
    userId: userMessage.id,
    restorePreStart: () => {
      // The Host never created the turn (auth, network or a rejected request):
      // pull the optimistic bubbles back and return text and files to the
      // composer instead of losing them.
      restoreInput()
      if (chatStore.state.activeId === conversationId) chatStore.set({ messages: previousMessages })
    },
  })
}

/** Open the inline editor for one historical user message. */
function beginEditMessage(message) {
  if (chatStore.state.streaming !== null || chatStore.state.conversationLoading) {
    chatStore.toast(tr('waitStreaming'), 'warning')
    return
  }
  if (message?.role !== 'user') return
  closeMenu()
  chatStore.set({ editingId: message.id, editDraft: typeof message.content === 'string' ? message.content : '' })
}

function cancelEditMessage() {
  chatStore.set({ editingId: null, editDraft: '' })
}

/**
 * Save the edited question and resend it. The Host turns it into a sibling
 * branch: everything before the question stays shared, the old answer subtree
 * is preserved as a version, and only the new branch is sent to the model.
 */
async function saveEditedMessage() {
  const state = chatStore.state
  const id = state.editingId
  if (id === null) return
  if (state.streaming !== null || chatStore.state.conversationLoading) {
    chatStore.toast(tr('waitStreaming'), 'warning')
    return
  }
  const message = state.messages.find(item => item.id === id)
  if (message === undefined || message.role !== 'user' || state.activeId === null) {
    chatStore.set({ editingId: null, editDraft: '' })
    return
  }
  if (!state.auth?.ready) {
    chatStore.set({ settingsOpen: true })
    chatStore.toast(tr('noAuthBody'), 'warning')
    return
  }
  const text = state.editDraft.trim()
  const files = hostFiles(message.files)
  if (text === '' && files.length === 0) return
  const index = state.messages.findIndex(item => item.id === id)
  if (index < 0) return
  const previousMessages = state.messages
  const conversationId = state.activeId
  const optimisticUser = {
    ...message,
    id: uid(),
    content: text,
    createdAt: Date.now(),
    files: (message.files ?? []).map(file => ({ ...file })),
  }
  const reply = makeReplyPlaceholder(state.settings)
  const messages = [...previousMessages.slice(0, index), optimisticUser, reply]
  chatStore.set({ editingId: null, editDraft: '', focusRequest: state.focusRequest + 1 })
  await runTurnStream({
    conversationId,
    payload: {
      conversationId,
      mode: 'edit',
      targetMessageId: id,
      text,
      files,
      thinking: reply.thinking,
      search: reply.search,
      model: reply.model,
      effort: reply.effort,
      locale: streamLocale(),
      knowledgeBaseIds: state.knowledge.selected,
    },
    assistant: reply,
    initialMessages: messages,
    userId: optimisticUser.id,
    restorePreStart: () => chatStore.set({
      messages: previousMessages,
      editingId: id,
      editDraft: text,
    }),
  })
}

/** Regenerate one answer as a new sibling version under the same question. */
async function regenerateMessage(message) {
  const state = chatStore.state
  if (state.streaming !== null || chatStore.state.conversationLoading) {
    chatStore.toast(tr('waitStreaming'), 'warning')
    return
  }
  if (state.activeId === null || !state.auth?.ready) {
    if (!state.auth?.ready) chatStore.set({ settingsOpen: true })
    return
  }
  const index = state.messages.findIndex(item => item.id === message?.id)
  if (index < 1) return
  const user = state.messages[index - 1]
  if (user?.role !== 'user' || typeof user.id !== 'string') return
  closeMenu()
  const previousMessages = state.messages
  const reply = makeReplyPlaceholder(state.settings)
  const messages = [...previousMessages.slice(0, index), reply]
  const conversationId = state.activeId
  await runTurnStream({
    conversationId,
    payload: {
      conversationId,
      mode: 'regenerate',
      targetMessageId: message.id,
      thinking: reply.thinking,
      search: reply.search,
      model: reply.model,
      effort: reply.effort,
      locale: streamLocale(),
      knowledgeBaseIds: state.knowledge.selected,
    },
    assistant: reply,
    initialMessages: messages,
    userId: user.id,
    restorePreStart: () => chatStore.set({ messages: previousMessages }),
  })
}

/** Resume a cut-off answer from its visible text prefix. */
async function continueMessage(message) {
  const state = chatStore.state
  if (state.streaming !== null || chatStore.state.conversationLoading) {
    chatStore.toast(tr('waitStreaming'), 'warning')
    return
  }
  if (state.activeId === null || !state.auth?.ready) {
    if (!state.auth?.ready) chatStore.set({ settingsOpen: true })
    return
  }
  if (!canContinueReply(message)) {
    chatStore.toast(tr('cannotContinue'), 'warning')
    return
  }
  closeMenu()
  const previousMessages = state.messages
  const index = previousMessages.findIndex(item => item.id === message.id)
  const user = index > 0 ? previousMessages[index - 1] : null
  // The continuation is a new request: show the model that will handle it and
  // send that same choice explicitly, so the footer and the Host agree.
  const choice = currentModelChoice()
  const reply = { ...message, status: 'streaming', error: undefined, model: choice.model.id, effort: choice.effort }
  const messages = previousMessages.map(item => (item.id === message.id ? reply : item))
  const conversationId = state.activeId
  await runTurnStream({
    conversationId,
    payload: {
      conversationId,
      mode: 'continue',
      targetMessageId: message.id,
      model: reply.model,
      effort: reply.effort,
      locale: streamLocale(),
      knowledgeBaseIds: state.knowledge.selected,
    },
    assistant: reply,
    initialMessages: messages,
    userId: user?.role === 'user' ? user.id : null,
    restorePreStart: () => chatStore.set({ messages: previousMessages }),
  })
}

async function stopStreaming(id = chatStore.state.activeId) {
  const turn = conversationTurns.get(id) ?? observed.get(id)
  if (!turn || turn.stopping) return
  turn.stopping = true
  if (id === chatStore.state.activeId) chatStore.set({ stopping: true })
  if (!turn.jobId || turn.preparing) return turn.controller?.abort()
  try {
    // A stop can overtake the original POST during connection setup.
    for (let attempt = 0; attempt < 4; attempt++) {
      if ((conversationTurns.get(id) ?? observed.get(id))?.jobId !== turn.jobId) return
      const result = await hostJson('/api/deepseek-chat/conversation', { action: 'stop', id, jobId: turn.jobId })
      if (result.stopped) return
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  } catch (error) {
    if (id === chatStore.state.activeId) chatStore.toast(error.message, 'error')
  }
  turn.stopping = false
  const current = observed.get(id)
  if (current?.jobId === turn.jobId) current.stopping = false
  if (chatStore.state.streaming?.jobId === turn.jobId) chatStore.set({ stopping: false })
}

function requestStop() {
  stopStreaming()
}

/** The shared Chat | Agent navigation: one mode slot, two views. */
function setMode(mode) {
  const next = mode === 'chat' ? 'chat' : 'agent'
  const current = currentMode()
  if (next === current) {
    if (next === 'chat') requestFocus()
    return
  }
  if (isModeSwitchLocked()) {
    console.debug('[upload] switch ignored', { mode: current, target: next, locked: true })
    return
  }
  uploadSwitchLockUntil = Date.now() + UPLOAD_SWITCH_LOCK_MS
  console.debug('[upload] mode-switch', { from: current, to: next })
  clearUploadInteractionState()
  if (next === 'chat') openChat()
  else closeChat()
}

function defaultWorkspaceId() {
  const workspaces = chatStore.state.workspaces
  if (typeof stored.workspaceId === 'string' && workspaces.some(item => item.id === stored.workspaceId)) {
    return stored.workspaceId
  }
  return workspaces[0]?.id ?? ''
}

/** The handoff workspace select's sentinel for the inline creation panel. */
const NEW_WORKSPACE_OPTION = '__dsc_new_workspace__'

/** Last path segment, for either separator (paths arrive from the Host as-is). */
function pathBasename(value) {
  const input = typeof value === 'string' ? value.replace(/[\\/]+$/, '') : ''
  if (input === '') return ''
  const index = Math.max(input.lastIndexOf('\\'), input.lastIndexOf('/'))
  return index < 0 ? input : input.slice(index + 1)
}

/** Directory containing `value`; used to propose where a new project folder goes. */
function pathParent(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  const input = raw.replace(/[\\/]+$/, '')
  if (input === '') return raw === '/' ? '/' : ''
  const index = Math.max(input.lastIndexOf('\\'), input.lastIndexOf('/'))
  if (index < 0) return ''
  if (index === 0) return input.startsWith('/') ? '/' : ''
  const parent = input.slice(0, index)
  return /^[A-Za-z]:$/.test(parent) ? `${parent}\\` : parent
}

/** Join a directory and one child name for display and for the Host request. */
function joinWorkspacePath(parent, name) {
  const raw = typeof parent === 'string' ? parent.trim() : ''
  const leaf = typeof name === 'string' ? name.trim() : ''
  if (raw === '') return leaf
  if (leaf === '') return raw
  const separator = /^[A-Za-z]:$/.test(raw) ? '\\' : raw.includes('\\') && !raw.includes('/') ? '\\' : '/'
  const base = raw.endsWith('/') || raw.endsWith('\\') ? raw : `${raw}${separator}`
  return `${base}${leaf}`
}

/** Whether the Host will accept this as one fixed directory location. */
function isAbsoluteWorkspacePath(value) {
  if (typeof value !== 'string') return false
  if (/^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\]/.test(value)) return true
  return value.startsWith('/')
}

/**
 * Turn a conversation title into one folder-friendly workspace name. CJK text
 * is kept; path separators and characters Windows cannot store become dashes.
 * @param title - conversation title, possibly blank.
 * @param fallback - name used when nothing usable remains.
 */
function workspaceNameFromTitle(title, fallback = 'new-project') {
  const value = typeof title === 'string' ? title : ''
  const cleaned = value
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/[\s\u3000]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[\s.-]+|[\s.-]+$/g, '')
    .slice(0, 48)
    .replace(/[\s.-]+$/g, '')
  if (cleaned === '' || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned)) return fallback
  // The Host's placeholder title names no project, so it must not become a folder.
  if (/^(新对话|新会话|new chat|new conversation|conversation)$/i.test(cleaned)) return fallback
  return cleaned
}

function workspaceWords(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(word => word.length >= 2)
}

/** Whether the conversation title shares a meaningful word with a workspace. */
function workspaceRelatesToText(text, workspace) {
  const words = workspaceWords(text)
  if (words.length === 0) return false
  const haystack = ` ${workspaceWords(`${workspace?.title ?? ''} ${workspace?.path ?? ''}`).join(' ')} `
  return words.some(word => haystack.includes(word))
}

/** Words that mark a discussion as starting something new rather than changing one. */
const NEW_PROJECT_INTENT = /(新项目|从零|新建|创建一个|开发一个|做一个|搭建一个|新插件|新游戏|新模组|新模块|模组|\bmod\b|new project|from scratch|new (?:plugin|game|mod|app|tool)|create a new|build a new)/i

/**
 * A soft hint for the handoff workspace field: the conversation reads like a
 * new project while the selected Workspace shares nothing with its title.
 * Never blocks sending; it only offers a prefilled creation shortcut.
 * @returns `{ name }` for the suggested workspace, or null when no hint applies.
 */
function handoffWorkspaceSuggestion({ title, brief, workspace, fallbackName }) {
  if (workspace === null || workspace === undefined) return null
  if (typeof title === 'string' && title.trim() !== '' && workspaceRelatesToText(title, workspace)) return null
  const intent = NEW_PROJECT_INTENT.test(`${title ?? ''}\n${brief ?? ''}`)
    || pathBasename(workspace.path ?? '') === 'default-workspace'
  if (!intent) return null
  return { name: workspaceNameFromTitle(title, fallbackName) }
}

function handoffConversationTitle() {
  const id = chatStore.state.activeId
  const conversation = chatStore.state.conversations.find(item => item.id === id)
  return typeof conversation?.title === 'string' ? conversation.title : ''
}

function handoffSelectedWorkspace() {
  const handoff = chatStore.state.handoff
  if (handoff === null) return undefined
  return chatStore.state.workspaces.find(workspace => workspace.id === handoff.workspaceId)
}

/** Whether the Host half advertises the folder-create + register capability. */
function canCreateHandoffWorkspace() {
  return chatStore.state.bootData?.handoff?.workspaceCreate === true
}

/** Strip the quotes Windows Explorer's "Copy as path" adds. */
function stripPathQuotes(value) {
  let text = typeof value === 'string' ? value.trim() : ''
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    text = text.slice(1, -1).trim()
  }
  return text
}

/**
 * The single path segment a workspace name becomes when a project folder is
 * derived from it. The display name itself stays as typed; only the folder leaf
 * is cleaned so a name like `Stardew/Mod` cannot silently create nested folders.
 */
function workspaceFolderLeaf(name) {
  const value = typeof name === 'string' ? name.trim() : ''
  const cleaned = value
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.-]+|[\s.-]+$/g, '')
    .slice(0, 120)
    .replace(/[. ]+$/g, '')
  if (cleaned === '') return ''
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned) ? `${cleaned}-` : cleaned
}

/**
 * Why the creation draft cannot be committed yet, if anything is missing.
 * @returns 'name' | 'folderName' | 'path' | 'absolute' | '' for a complete draft.
 */
function workspaceDraftIssue(draft) {
  const name = typeof draft?.name === 'string' ? draft.name.trim() : ''
  const target = stripPathQuotes(draft?.path)
  if (name === '') return 'name'
  // When the name is the new folder's leaf, it must survive path cleaning.
  if (typeof draft?.folderParent === 'string' && draft.folderParent !== ''
    && workspaceFolderLeaf(name) === '') return 'folderName'
  if (target === '') return 'path'
  if (!isAbsoluteWorkspacePath(target)) return 'absolute'
  return ''
}

/**
 * One empty creation draft. With a known Workspace, the folder is proposed next
 * to it so a new project starts where the user already keeps projects.
 */
function initialWorkspaceDraft() {
  const workspace = handoffSelectedWorkspace()
  const suggested = workspaceNameFromTitle(handoffConversationTitle(), tr('handoffWorkspaceNameFallback'))
  const base = workspace?.path ? pathParent(workspace.path) : ''
  return {
    name: suggested,
    folderParent: base,
    path: base === '' ? '' : joinWorkspacePath(base, workspaceFolderLeaf(suggested) || suggested),
    nameEdited: false,
    busy: false,
    error: '',
  }
}

function mergeWorkspaceRow(rows, row) {
  const index = rows.findIndex(item => item.id === row.id)
  if (index < 0) return [row, ...rows]
  const next = rows.slice()
  next[index] = { ...next[index], ...row }
  return next
}

function handoffPatch(patch) {
  const current = chatStore.state.handoff
  if (current === null) return
  chatStore.set({ handoff: { ...current, ...patch } })
}

function patchHandoffWorkspaceDraft(patch) {
  const draft = chatStore.state.handoff?.workspaceDraft
  if (draft === null || draft === undefined) return
  handoffPatch({ workspaceDraft: { ...draft, ...patch } })
}

/** Open the inline creation panel. */
function openHandoffWorkspaceDraft() {
  const handoff = chatStore.state.handoff
  if (handoff === null || handoff.busy === true) return
  if (handoff.workspaceDraft !== null && handoff.workspaceDraft !== undefined) return
  if (!canCreateHandoffWorkspace()) {
    handoffPatch({ error: tr('handoffWorkspaceUnavailable') })
    return
  }
  handoffPatch({ workspaceDraft: initialWorkspaceDraft(), error: '' })
}

function closeHandoffWorkspaceDraft() {
  const draft = chatStore.state.handoff?.workspaceDraft
  if (draft === null || draft === undefined || draft.busy === true) return
  handoffPatch({ workspaceDraft: null })
}

function setHandoffWorkspaceDraftName(name) {
  const draft = chatStore.state.handoff?.workspaceDraft
  if (draft === null || draft === undefined || draft.busy === true) return
  const value = typeof name === 'string' ? name.slice(0, 80) : ''
  handoffPatch({
    workspaceDraft: {
      ...draft,
      name: value,
      nameEdited: true,
      ...(draft.folderParent === ''
        ? {}
        : { path: joinWorkspacePath(draft.folderParent, workspaceFolderLeaf(value)) }),
      error: '',
    },
  })
}

function setHandoffWorkspaceDraftPath(value) {
  const draft = chatStore.state.handoff?.workspaceDraft
  if (draft === null || draft === undefined || draft.busy === true) return
  handoffPatch({
    workspaceDraft: {
      ...draft,
      path: stripPathQuotes(value),
      // A manually pinned path stops following the workspace-name field.
      folderParent: '',
      error: '',
    },
  })
}

function handoffDirectoryPicker() {
  const ui = appCtx?.get?.('uiWorkspace')
  return ui !== undefined && typeof ui.pickDirectory === 'function' ? ui : undefined
}

/**
 * Open the Host's native directory chooser.
 * @param kind - `existing` adopts the picked directory; `parent` uses it as the
 *   place where the named project folder will be created.
 */
async function pickHandoffWorkspaceDirectory(kind) {
  const draft = chatStore.state.handoff?.workspaceDraft
  if (draft === null || draft === undefined || draft.busy === true) return
  const picker = handoffDirectoryPicker()
  if (picker === undefined) {
    patchHandoffWorkspaceDraft({ error: tr('handoffWorkspacePickerUnavailable') })
    return
  }
  patchHandoffWorkspaceDraft({ busy: true, error: '' })
  let picked
  try {
    picked = await picker.pickDirectory()
  } catch (error) {
    patchHandoffWorkspaceDraft({
      busy: false,
      error: tr('handoffWorkspacePickFailed', { message: error instanceof Error ? error.message : String(error) }),
    })
    return
  }
  const current = chatStore.state.handoff?.workspaceDraft
  if (current === null || current === undefined) return
  if (typeof picked !== 'string' || picked.trim() === '') {
    patchHandoffWorkspaceDraft({ busy: false })
    return
  }
  const value = picked.trim()
  if (kind === 'parent') {
    const name = current.name.trim() === ''
      ? workspaceNameFromTitle(handoffConversationTitle(), tr('handoffWorkspaceNameFallback'))
      : current.name
    patchHandoffWorkspaceDraft({
      busy: false,
      name,
      folderParent: value,
      path: joinWorkspacePath(value, workspaceFolderLeaf(name)),
    })
    return
  }
  const name = current.nameEdited === true && current.name.trim() !== ''
    ? current.name
    : pathBasename(value)
  patchHandoffWorkspaceDraft({ busy: false, name, folderParent: '', path: value })
}

function handoffWorkspaceErrorMessage(error) {
  const code = error?.payload?.code
  if (code === 'WORKSPACE_UNAVAILABLE') return tr('handoffWorkspaceUnavailable')
  if (code === 'MKDIR_FAILED' || code === 'NOT_A_DIRECTORY') {
    return tr('handoffWorkspaceFolderFailed', { message: error instanceof Error ? error.message : String(error) })
  }
  // The Host's registration failure already says whether the folder was
  // created; wrapping it again would contradict that.
  if (code === 'WORKSPACE_CREATE_FAILED') return error instanceof Error ? error.message : String(error)
  if (error?.status === 404 || error?.status === 501) return tr('handoffRestart')
  return error instanceof Error ? error.message : String(error)
}

/**
 * Create the selected project folder (when missing) and register it through the
 * Host's native Workspace registry, then select it for the handoff. The task
 * brief, the extra requirement, and the conversation stay untouched.
 */
async function createHandoffWorkspace() {
  const handoff = chatStore.state.handoff
  const draft = handoff?.workspaceDraft
  if (handoff === null || draft === null || draft === undefined || draft.busy === true) return
  const issue = workspaceDraftIssue(draft)
  if (issue !== '') {
    const message = issue === 'name'
      ? tr('handoffWorkspaceNameRequired')
      : issue === 'folderName'
        ? tr('handoffWorkspaceNameInvalid')
        : issue === 'path' ? tr('handoffWorkspacePathRequired') : tr('handoffWorkspacePathAbsolute')
    patchHandoffWorkspaceDraft({ error: message })
    return
  }
  const name = draft.name.trim()
  const target = stripPathQuotes(draft.path)
  patchHandoffWorkspaceDraft({ busy: true, error: '' })
  let result
  try {
    result = await hostJson('/api/deepseek-chat/workspace', { title: name, path: target })
  } catch (error) {
    const latest = chatStore.state.handoff?.workspaceDraft
    if (latest !== null && latest !== undefined) {
      patchHandoffWorkspaceDraft({ busy: false, error: handoffWorkspaceErrorMessage(error) })
    }
    return
  }
  const workspace = result?.workspace
  const id = typeof workspace?.id === 'string' ? workspace.id : ''
  if (id === '') {
    patchHandoffWorkspaceDraft({
      busy: false,
      error: tr('handoffWorkspaceRegisterFailed', { message: 'missing workspace id' }),
    })
    return
  }
  const row = {
    id,
    title: typeof workspace.title === 'string' && workspace.title !== '' ? workspace.title : name,
    path: typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : target,
  }
  const created = result?.created ?? {}
  stored.workspaceId = row.id
  writeStored({ workspaceId: row.id })
  handoffPatch({ workspaceId: row.id, workspaceDraft: null, error: '' })
  chatStore.set({ workspaces: mergeWorkspaceRow(chatStore.state.workspaces, row) })
  chatStore.toast(
    created.workspace === false
      ? tr('handoffWorkspaceSelectedExisting', { name: row.title })
      : created.directory === false
        ? tr('handoffWorkspaceRegisteredExisting', { name: row.title })
        : tr('handoffWorkspaceCreated', { name: row.title }),
    'success',
  )
  // Keep the dropdown's source of truth (the Host registry) in sync; the local
  // row above already made the new workspace selectable.
  void refreshBootstrapSnapshot()
}

/** Refresh the workspace list without flashing the boot view. */
async function refreshBootstrapSnapshot() {
  try {
    const data = await hostJson('/api/deepseek-chat/bootstrap')
    const current = chatStore.state
    chatStore.set({
      workspaces: Array.isArray(data.workspaces) ? data.workspaces : current.workspaces,
      bootData: { ...(current.bootData ?? {}), ...data },
      limits: normalizeLimits(data.limits),
    })
  } catch {
    // Keep the last known snapshot; the dialog explains what is missing.
  }
}

async function openHandoff() {
  if (chatStore.state.handoff !== null) return
  if (chatStore.state.messages.length === 0 || chatStore.state.activeId === null) {
    chatStore.toast(tr('handoffEmpty'), 'warning')
    return
  }
  if (chatStore.state.streaming !== null) {
    chatStore.toast(tr('waitStreaming'), 'warning')
    return
  }
  chatStore.set({
    handoff: {
      generating: true,
      brief: '',
      generated: false,
      warning: '',
      instruction: '',
      title: handoffConversationTitle(),
      workspaceId: defaultWorkspaceId(),
      workspaceDraft: null,
      busy: false,
      error: '',
    },
  })
  await refreshBootstrapSnapshot()
  if (chatStore.state.handoff === null) return
  handoffPatch({ workspaceId: chatStore.state.handoff.workspaceId || defaultWorkspaceId() })
  // With nothing to select, the creation panel is the only way forward — when
  // this Host can create one.
  if (chatStore.state.workspaces.length === 0 && canCreateHandoffWorkspace()) openHandoffWorkspaceDraft()
  await draftHandoff()
}

function closeHandoff() {
  const handoff = chatStore.state.handoff
  if (handoff?.busy === true || handoff?.workspaceDraft?.busy === true) return
  handoffSequence += 1
  chatStore.set({ handoff: null })
}

async function draftHandoff() {
  const handoff = chatStore.state.handoff
  if (handoff === null || chatStore.state.activeId === null) return
  const sequence = ++handoffSequence
  handoffPatch({ generating: true, error: '' })
  try {
    const data = await hostJson('/api/deepseek-chat/handoff', {
      conversationId: chatStore.state.activeId,
      locale: appCtx?.locale.getSnapshot().active === 'zh' ? 'zh' : 'en',
      instruction: handoff.instruction ?? '',
    })
    if (sequence !== handoffSequence) return
    handoffPatch({
      generating: false,
      brief: typeof data.brief === 'string' ? data.brief : '',
      generated: data.generated === true,
      warning: typeof data.warning === 'string' ? data.warning : '',
      error: '',
    })
  } catch (error) {
    if (sequence !== handoffSequence) return
    const status = error?.status
    handoffPatch({
      generating: false,
      error: status === 404 || status === 501
        ? tr('handoffRestart')
        : error instanceof Error ? error.message : String(error),
    })
  }
}

function setHandoffBrief(brief) {
  handoffPatch({ brief })
}

function setHandoffInstruction(instruction) {
  handoffPatch({ instruction })
}

function setHandoffWorkspace(workspaceId) {
  if (chatStore.state.handoff?.workspaceDraft?.busy === true) return
  stored.workspaceId = workspaceId
  handoffPatch({ workspaceId, workspaceDraft: null })
  writeStored({ workspaceId })
}

const AGENT_OPEN_ATTEMPTS = 4
const AGENT_OPEN_DELAY_MS = 350

/**
 * Open the created Session through the native workspace navigation. The
 * Session was created on the Host, so the browser's session list can lag one
 * frame behind; retry briefly instead of reporting a false success.
 */
async function openAgentSession(sessionId) {
  const uiWorkspace = appCtx?.get?.('uiWorkspace')
  if (uiWorkspace === undefined || typeof uiWorkspace.openSession !== 'function') return false
  for (let attempt = 0; attempt < AGENT_OPEN_ATTEMPTS; attempt += 1) {
    try {
      uiWorkspace.openSession(sessionId)
      try {
        appCtx?.get?.('layout')?.selectPanel?.(null)
      } catch {
        // Returning to the Conversation is a convenience, not a requirement.
      }
      return true
    } catch (error) {
      if (attempt === AGENT_OPEN_ATTEMPTS - 1) {
        console.error('deepseek-chat: could not open the Agent session', error)
        return false
      }
      await new Promise(resolve => setTimeout(resolve, AGENT_OPEN_DELAY_MS))
    }
  }
  return false
}

async function submitHandoff() {
  const handoff = chatStore.state.handoff
  if (handoff === null || handoff.busy) return
  // A creation draft has not registered its workspace yet; sending would land
  // the task in whichever workspace is still selected behind it.
  if (handoff.workspaceDraft !== null && handoff.workspaceDraft !== undefined) {
    handoffPatch({ error: tr('handoffWorkspaceRequired') })
    return
  }
  const brief = typeof handoff.brief === 'string' ? handoff.brief.trim() : ''
  if (brief === '') {
    handoffPatch({ error: tr('handoffEmpty') })
    return
  }
  const sequence = ++handoffSequence
  handoffPatch({ busy: true, error: '' })
  const conversation = chatStore.state.conversations.find(item => item.id === chatStore.state.activeId)
  let result
  try {
    result = await hostJson('/api/deepseek-chat/handoff/send', {
      prompt: brief,
      ...(handoff.workspaceId === '' ? {} : { workspaceId: handoff.workspaceId }),
      ...(conversation?.title ? { title: conversation.title } : {}),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    })
  } catch (error) {
    if (sequence !== handoffSequence) return
    handoffPatch({
      busy: false,
      error: error?.status === 404 || error?.status === 501
        ? tr('handoffRestart')
        : error instanceof Error ? error.message : String(error),
    })
    return
  }
  const sessionId = typeof result?.sessionId === 'string' ? result.sessionId : ''
  // Open the Session before closing the Chat surface so a navigation failure
  // leaves the dialog (and its copy action) in place instead of stranding it.
  const opened = sessionId === '' ? false : await openAgentSession(sessionId)
  chatStore.set({ handoff: null })
  closeChat()
  if (!opened) {
    chatStore.toast(tr('handoffNoSession'), 'warning')
    return
  }
  if (typeof result?.warning === 'string' && result.warning !== '') {
    chatStore.toast(tr('handoffPromptPartial', { message: result.warning }), 'warning')
    return
  }
  chatStore.toast(tr('handoffSent'), 'success')
}

// ---- DeepSeek chat-export import -------------------------------------------------

/** Largest export this Host accepts, published by the bootstrap. */
const IMPORT_DEFAULT_MAX_BYTES = 512 * 1024 * 1024

/** Error codes the dialog can explain in the user's language. */
const IMPORT_ERROR_KEYS = {
  NOT_ZIP: 'importUnsupported',
  ARCHIVE_DAMAGED: 'importUnsupported',
  ARCHIVE_UNSUPPORTED: 'importUnsupported',
  ARCHIVE_CLOSED: 'importUnsupported',
  MISSING_MANIFEST: 'importUnsupported',
  MISSING_INDEX: 'importUnsupported',
  BAD_EXPORT: 'importUnsupported',
  BAD_SESSION: 'importUnsupported',
  UNSUPPORTED_VERSION: 'importUnsupported',
  EMPTY_UPLOAD: 'importUnsupported',
  NO_CONVERSATIONS: 'importEmpty',
  ARCHIVE_TOO_LARGE: 'importTooLarge',
}

let importPollTimer = 0
let importPollSequence = 0

function importMaxBytes() {
  const value = chatStore.state.bootData?.import?.maxUploadBytes
  return typeof value === 'number' && value > 0 ? value : IMPORT_DEFAULT_MAX_BYTES
}

/** Whether this Host half offers the import, so an older Host never shows a dead surface. */
function importAvailable() {
  return chatStore.state.bootData?.import?.enabled === true
}

function emptyImportView() {
  return {
    step: 'pick',
    fileName: '',
    fileSize: 0,
    token: '',
    conversations: [],
    selected: [],
    filter: '',
    stats: { total: 0, imported: 0, importable: 0 },
    progress: { done: 0, total: 0 },
    jobId: '',
    cancelling: false,
    result: null,
    error: '',
  }
}

/** Patch the open dialog; a closed dialog ignores every late update. */
function importPatch(patch) {
  const current = chatStore.state.importView
  if (current === null) return
  chatStore.set({ importView: { ...current, ...patch } })
}

/** One translated explanation for an import failure. */
function importErrorMessage(error) {
  const code = error?.payload?.code
  if (code === 'ARCHIVE_TOO_LARGE') return tr('importTooLarge', { size: formatSize(importMaxBytes()) })
  if (code === 'BUSY') return tr('importBusy')
  const key = code === undefined ? undefined : IMPORT_ERROR_KEYS[code]
  if (key !== undefined) return tr(key)
  return error instanceof Error ? error.message : String(error)
}

/** Drop the staged archive of a dialog that is closing without importing. */
function discardImportToken(token) {
  if (typeof token !== 'string' || token === '') return Promise.resolve()
  return hostJson('/api/deepseek-chat/import/discard', { token }).catch(() => undefined)
}

async function openImport() {
  if (chatStore.state.importOpen) return
  // The availability flag comes from the bootstrap, so a Host half that predates
  // the import answers with a clear message instead of a dead dialog.
  await ensureBoot()
  if (!importAvailable()) {
    chatStore.toast(tr('importUnavailable'), 'warning')
    return
  }
  chatStore.set({ importOpen: true, importView: emptyImportView() })
}

function closeImport() {
  const view = chatStore.state.importView
  if (view === null) return
  // Closing during an import would hide the only place progress is shown; the
  // dialog stays until the job settles or the user cancels it.
  if (view.step === 'importing') return
  importPollSequence += 1
  if (importPollTimer !== 0) {
    clearTimeout(importPollTimer)
    importPollTimer = 0
  }
  if (view.token !== '' && view.step !== 'done') void discardImportToken(view.token)
  chatStore.set({ importOpen: false, importView: null })
}

/** Read one chosen file: upload it to the Host, then show the preview. */
async function selectImportFile(file, source = 'import-input') {
  const origin = uploadSource(source)
  const mode = currentMode()
  const blocked = uploadBlockReason()
  console.debug('[upload] import-file', origin, {
    mode,
    blocked: blocked === '' ? undefined : blocked,
  })
  if (blocked !== '') {
    console.debug('[upload] blocked', origin, blocked, { mode })
    return
  }
  const view = chatStore.state.importView
  if (view === null || view.step === 'parsing' || view.step === 'importing') return
  const name = typeof file?.name === 'string' ? file.name : ''
  if (!/\.zip$/i.test(name)) {
    importPatch({ error: tr('importUnsupported') })
    return
  }
  if (typeof file.size === 'number' && file.size > importMaxBytes()) {
    importPatch({ error: tr('importTooLarge', { size: formatSize(importMaxBytes()) }) })
    return
  }
  if (view.token !== '') void discardImportToken(view.token)
  importPatch({
    step: 'parsing',
    fileName: name,
    fileSize: typeof file.size === 'number' ? file.size : 0,
    token: '',
    error: '',
    conversations: [],
    selected: [],
    result: null,
    progress: { done: 0, total: 0 },
    jobId: '',
  })
  try {
    const response = await hostFetch('/api/deepseek-chat/import/upload', {
      method: 'POST',
      headers: {
        'content-type': 'application/zip',
        'x-file-name': encodeURIComponent(name),
      },
      body: file,
    })
    const text = await response.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      throw new Error(text || `HTTP ${response.status}`)
    }
    if (!response.ok) {
      const error = new Error(data?.error?.message || `HTTP ${response.status}`)
      error.payload = data?.error
      throw error
    }
    // The dialog was closed while the file was being read.
    if (chatStore.state.importView === null) {
      void discardImportToken(data?.token)
      return
    }
    const conversations = Array.isArray(data?.conversations) ? data.conversations : []
    importPatch({
      step: 'preview',
      token: typeof data?.token === 'string' ? data.token : '',
      conversations,
      selected: conversations.filter(item => item?.imported !== true).map(item => item.sourceId),
      stats: data?.stats ?? { total: conversations.length, imported: 0, importable: conversations.length },
      error: conversations.length === 0 ? tr('importEmpty') : '',
    })
  } catch (error) {
    if (chatStore.state.importView === null) return
    importPatch({ step: 'pick', token: '', error: tr('importReadFailed', { message: importErrorMessage(error) }) })
  }
}

function setImportFilter(filter) {
  importPatch({ filter: typeof filter === 'string' ? filter : '' })
}

function toggleImportConversation(sourceId) {
  const view = chatStore.state.importView
  if (view === null || view.step !== 'preview' || typeof sourceId !== 'string') return
  const selected = view.selected.includes(sourceId)
    ? view.selected.filter(id => id !== sourceId)
    : [...view.selected, sourceId]
  importPatch({ selected })
}

/** Select or clear every conversation this export can actually import. */
function selectAllImport(select) {
  const view = chatStore.state.importView
  if (view === null || view.step !== 'preview') return
  const importable = view.conversations.filter(item => item.imported !== true).map(item => item.sourceId)
  importPatch({ selected: select === false ? [] : importable })
}

/** Start the Host-side job and follow its progress. */
async function startImport() {
  const view = chatStore.state.importView
  if (view === null || view.step !== 'preview' || view.token === '') return
  if (view.selected.length === 0) {
    chatStore.toast(tr('importNothing'), 'warning')
    return
  }
  importPatch({ step: 'importing', error: '', progress: { done: 0, total: view.selected.length }, cancelling: false })
  try {
    const data = await hostJson('/api/deepseek-chat/import/start', { token: view.token, ids: view.selected })
    const job = data?.job
    if (job === null || typeof job?.id !== 'string') throw new Error('the Host returned no import job')
    importPatch({ jobId: job.id, progress: { done: job.done ?? 0, total: job.total ?? view.selected.length } })
    followImport(job)
  } catch (error) {
    const message = importErrorMessage(error)
    importPatch({ step: 'preview', error: message })
    chatStore.toast(message, 'error')
  }
}

/** Poll one running job until it settles, then refresh the sidebar. */
function followImport(job) {
  const sequence = ++importPollSequence
  const schedule = (delay) => {
    if (importPollTimer !== 0) clearTimeout(importPollTimer)
    importPollTimer = setTimeout(() => {
      importPollTimer = 0
      void tick()
    }, delay)
  }
  const tick = async () => {
    if (sequence !== importPollSequence) return
    let data
    try {
      data = await hostJson(`/api/deepseek-chat/import/status?job=${encodeURIComponent(job.id)}`)
    } catch (error) {
      // A failed poll is not a failed import: the Host keeps the job and keeps
      // writing, so the dialog reports the read problem and tries again.
      if (sequence !== importPollSequence) return
      importPatch({ error: importErrorMessage(error) })
      schedule(900)
      return
    }
    if (sequence !== importPollSequence) return
    const latest = data?.job
    if (latest === null || latest === undefined) {
      importPatch({ error: tr('importReadFailed', { message: 'job expired' }) })
      return
    }
    if (latest.state === 'running') {
      importPatch({ progress: { done: latest.done ?? 0, total: latest.total ?? 0 } })
      schedule(350)
      return
    }
    finishImport(latest, data)
  }
  schedule(120)
}

/** Publish the result, apply the refreshed history, and toast the outcome. */
function finishImport(job, data) {
  const current = chatStore.state.importView ?? emptyImportView()
  chatStore.set({
    importView: {
      ...current,
      step: 'done',
      result: job,
      jobId: '',
      cancelling: false,
      progress: { done: job.total ?? 0, total: job.total ?? 0 },
      error: job.state === 'failed' ? String(job.error ?? '') : '',
    },
  })
  const patch = {}
  if (Array.isArray(data?.conversations)) patch.conversations = data.conversations
  if (Array.isArray(data?.folders)) patch.folders = data.folders
  if (Object.keys(patch).length > 0) chatStore.set(patch)
  if (job.state === 'failed') {
    chatStore.toast(job.error ? String(job.error) : tr('importDoneFailed', { count: job.failed ?? 0 }), 'error')
    return
  }
  if (job.state === 'cancelled') {
    chatStore.toast(tr('importCanceled'), 'warning')
    return
  }
  chatStore.toast(tr('importDoneImported', { count: job.imported ?? 0 }), 'success')
}

/** Ask the Host to stop after the conversation it is handling. */
async function cancelImport() {
  const view = chatStore.state.importView
  if (view === null || view.step !== 'importing' || view.jobId === '') return
  importPatch({ cancelling: true })
  try {
    await hostJson('/api/deepseek-chat/import/cancel', { job: view.jobId })
  } catch (error) {
    importPatch({ cancelling: false, error: importErrorMessage(error) })
  }
}

/**
 * Open the optional memory-extraction pass over imported chats. `sourceIds`
 * narrows it to the just-finished import batch; omitting it lists every
 * imported conversation. Nothing is sent anywhere until the user confirms.
 */
function openImportMemory(sourceIds = null) {
  const wanted = Array.isArray(sourceIds) ? new Set(sourceIds) : null
  const conversations = Array.isArray(chatStore.state.conversations) ? chatStore.state.conversations : []
  const batch = conversations
    .filter(conversation => conversation?.source !== null && typeof conversation?.source === 'object')
    .filter(conversation => wanted === null || wanted.has(conversation.source.id))
    .map(conversation => conversation.id)
  if (batch.length === 0) {
    chatStore.toast(tr('memoryExtractNoImports'), 'warning')
    return false
  }
  chatStore.set({ importMemoryOpen: true, importMemoryBatch: batch })
  return true
}

function closeImportMemory() {
  chatStore.set({ importMemoryOpen: false, importMemoryBatch: [] })
}

/** Reflect a finished analysis in the local list without a full bootstrap. */
function markImportMemoryAnalyzed(ids) {
  const marked = new Set(Array.isArray(ids) ? ids : [])
  if (marked.size === 0) return
  const at = Date.now()
  const conversations = (chatStore.state.conversations ?? []).map((conversation) => {
    if (!marked.has(conversation.id) || conversation.source === null || typeof conversation.source !== 'object') {
      return conversation
    }
    return { ...conversation, source: { ...conversation.source, memoryExtractedAt: at } }
  })
  chatStore.set({ conversations })
}

// ---------------------------------------------------------------------------
// Local knowledge bases
// ---------------------------------------------------------------------------

function knowledgePatch(patch) {
  return { knowledge: { ...chatStore.state.knowledge, ...patch } }
}

function knowledgeErrorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Merge one Host knowledge payload into the dialog state. */
function applyKnowledgePayload(data, expectedConversationId = chatStore.state.activeId) {
  const knowledge = chatStore.state.knowledge
  const bases = Array.isArray(data?.bases) ? data.bases : knowledge.bases
  const sameConversation = chatStore.state.activeId === expectedConversationId
  // A blank conversation has no stored row yet, so its selection must survive a
  // refresh/rename/remove round trip instead of being replaced by the Host's [].
  const available = new Set((Array.isArray(bases) ? bases : []).map(base => base.id))
  const selected = !sameConversation
    ? knowledge.selected
    : chatStore.state.activeId === null
      ? knowledge.selected.filter(id => available.has(id))
      : (Array.isArray(data?.selected) ? data.selected : knowledge.selected)
  if (sameConversation && chatStore.state.activeId !== null) {
    conversationKnowledge.set(chatStore.state.activeId, selected)
  }
  chatStore.set(knowledgePatch({
    bases,
    selected,
    max: typeof data?.maxBases === 'number' ? data.maxBases : knowledge.max,
    loading: false,
    busy: false,
    error: '',
  }))
}

async function refreshKnowledge() {
  const knowledge = chatStore.state.knowledge
  if (knowledge.loading === true) return
  chatStore.set(knowledgePatch({ loading: true, error: '' }))
  const conversationId = chatStore.state.activeId
  try {
    const data = await hostJson('/api/deepseek-chat/knowledge', {
      action: 'list',
      ...(conversationId === null ? {} : { conversationId }),
    })
    applyKnowledgePayload(data, conversationId)
  } catch (error) {
    chatStore.set(knowledgePatch({ loading: false, error: tr('knowledgeLoadFailed', { message: knowledgeErrorMessage(error) }) }))
  }
}

function openKnowledge() {
  chatStore.set(knowledgePatch({ open: true, error: '' }))
  void refreshKnowledge()
}

function closeKnowledge() {
  chatStore.set(knowledgePatch({ open: false, error: '' }))
}

/** Pick one folder with the Host-native chooser, then add it. */
async function addKnowledgeBase() {
  const knowledge = chatStore.state.knowledge
  if (knowledge.busy === true) return
  const picker = appCtx?.get?.('uiWorkspace')
  if (picker === undefined || typeof picker.pickDirectory !== 'function') {
    chatStore.set(knowledgePatch({ error: tr('knowledgePickerUnavailable') }))
    return
  }
  let picked
  try {
    picked = await picker.pickDirectory()
  } catch (error) {
    chatStore.set(knowledgePatch({ error: tr('knowledgePickFailed', { message: knowledgeErrorMessage(error) }) }))
    return
  }
  if (typeof picked !== 'string' || picked.trim() === '') return
  if (chatStore.state.knowledge.bases.length >= chatStore.state.knowledge.max) {
    chatStore.set(knowledgePatch({ error: tr('knowledgeLimit', { count: chatStore.state.knowledge.max }) }))
    return
  }
  chatStore.set(knowledgePatch({ busy: true, error: '' }))
  const conversationId = chatStore.state.activeId
  try {
    const data = await hostJson('/api/deepseek-chat/knowledge', {
      action: 'add',
      path: picked.trim(),
      ...(conversationId === null ? {} : { conversationId }),
    })
    applyKnowledgePayload(data, conversationId)
    // Adding the first base on a blank page should make it usable immediately;
    // the selection is then persisted with the first message.
    if (conversationId === null && chatStore.state.activeId === null && typeof data?.base?.id === 'string') {
      const selected = chatStore.state.knowledge.selected
      if (!selected.includes(data.base.id)) {
        chatStore.set(knowledgePatch({ selected: [...selected, data.base.id] }))
      }
    }
  } catch (error) {
    chatStore.set(knowledgePatch({ busy: false, error: tr('knowledgeAddFailed', { message: knowledgeErrorMessage(error) }) }))
  }
}

async function removeKnowledgeBase(id) {
  const knowledge = chatStore.state.knowledge
  if (knowledge.busy === true) return
  const conversationId = chatStore.state.activeId
  chatStore.set(knowledgePatch({ busy: true, error: '' }))
  try {
    const data = await hostJson('/api/deepseek-chat/knowledge', {
      action: 'remove',
      id,
      ...(conversationId === null ? {} : { conversationId }),
    })
    applyKnowledgePayload(data, conversationId)
  } catch (error) {
    chatStore.set(knowledgePatch({ busy: false, error: tr('knowledgeLoadFailed', { message: knowledgeErrorMessage(error) }) }))
  }
}

async function renameKnowledgeBase(id, name) {
  const knowledge = chatStore.state.knowledge
  if (knowledge.busy === true) return
  const value = typeof name === 'string' ? name.trim() : ''
  if (value === '') return
  chatStore.set(knowledgePatch({ busy: true, error: '' }))
  const conversationId = chatStore.state.activeId
  try {
    const data = await hostJson('/api/deepseek-chat/knowledge', {
      action: 'rename',
      id,
      name: value,
      ...(conversationId === null ? {} : { conversationId }),
    })
    applyKnowledgePayload(data, conversationId)
  } catch (error) {
    chatStore.set(knowledgePatch({ busy: false, error: tr('knowledgeLoadFailed', { message: knowledgeErrorMessage(error) }) }))
  }
}

/**
 * Enable or disable one base for the current conversation.
 *
 * A blank conversation has no stored row yet, so its selection lives in the
 * composer state and is sent with the first turn; an open conversation saves
 * immediately, which is what keeps one chat's knowledge bases out of another's.
 */
async function toggleKnowledgeBase(id) {
  const knowledge = chatStore.state.knowledge
  if (typeof id !== 'string' || id === '') return
  const active = knowledge.selected.includes(id)
  const next = active ? knowledge.selected.filter(item => item !== id) : [...knowledge.selected, id]
  chatStore.set(knowledgePatch({ selected: next, error: '' }))
  const conversationId = chatStore.state.activeId
  if (conversationId === null) return
  conversationKnowledge.set(conversationId, next)
  try {
    const data = await hostJson('/api/deepseek-chat/knowledge', {
      action: 'select',
      conversationId,
      ids: next,
    })
    if (conversationKnowledge.get(conversationId) === next) applyKnowledgePayload(data, conversationId)
  } catch (error) {
    if (conversationKnowledge.get(conversationId) !== next) return
    conversationKnowledge.set(conversationId, knowledge.selected)
    if (chatStore.state.activeId !== conversationId) return
    chatStore.set(knowledgePatch({
      selected: knowledge.selected,
      error: tr('knowledgeLoadFailed', { message: knowledgeErrorMessage(error) }),
    }))
  }
}

const chatActions = {
  openChat,
  closeChat,
  setMode,
  ensureBoot,
  newChat,
  loadConversation,
  renameConversation,
  requestDeleteConversation,
  // organization
  openConversationMenu,
  openFolderMenu,
  closeMenu,
  setPinned,
  setArchived,
  requestFolderPrompt,
  updateFolderPrompt,
  closeFolderPrompt,
  submitFolderPrompt,
  toggleFolder,
  requestDeleteFolder,
  openMoveChat,
  setMoveChatFolder,
  closeMoveChat,
  submitMoveChat,
  moveConversationToFolder,
  openFolderAdd,
  toggleFolderAddSelection,
  closeFolderAdd,
  submitFolderAdd,
  openArchive,
  closeArchive,
  searchHistory,
  openSearchResult,
  selectVersion,
  // messages
  beginEditMessage,
  cancelEditMessage,
  saveEditedMessage,
  regenerateMessage,
  continueMessage,
  // settings and composer
  saveSettings,
  toggleThinking,
  toggleSearch,
  toggleDocuments,
  // local knowledge bases
  openKnowledge,
  closeKnowledge,
  refreshKnowledge,
  addKnowledgeBase,
  removeKnowledgeBase,
  renameKnowledgeBase,
  toggleKnowledgeBase,
  openArtifactPreview,
  ensureArtifactPreviewPage,
  goToArtifactPreviewPage,
  setArtifactPreviewPage,
  retryArtifactPreviewPage,
  setArtifactPreviewZoom,
  zoomArtifactPreview,
  openArtifactInDshPreview,
  closeArtifactPreview,
  openArtifactFile,
  downloadArtifact,
  answerArtifactApproval,
  steerArtifact,
  selectModel,
  selectEffort,
  setSendKey,
  saveKey,
  clearKey,
  addFiles,
  retryAttachment,
  removeAttachment,
  sendMessage,
  stopStreaming,
  requestFocus,
  requestFilePicker,
  openFilePicker,
  acceptFiles,
  registerFilePicker,
  isModeSwitchLocked,
  currentMode,
  requestStop,
  setSidebarWidth,
  saveSidebarWidth,
  openHandoff,
  closeHandoff,
  draftHandoff,
  setHandoffBrief,
  setHandoffInstruction,
  setHandoffWorkspace,
  openHandoffWorkspaceDraft,
  closeHandoffWorkspaceDraft,
  setHandoffWorkspaceDraftName,
  setHandoffWorkspaceDraftPath,
  pickHandoffWorkspaceDirectory,
  createHandoffWorkspace,
  submitHandoff,
  // DeepSeek chat-export import
  openImport,
  closeImport,
  selectImportFile,
  setImportFilter,
  toggleImportConversation,
  selectAllImport,
  startImport,
  cancelImport,
  // Optional post-import long-term-memory extraction
  openImportMemory,
  closeImportMemory,
  markImportMemoryAnalyzed,
}
