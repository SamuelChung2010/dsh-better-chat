/**
 * Document workspaces for Chat.
 *
 * Every document task lives under one shared `Documents` workspace, so the
 * Agent UI shows a single group and the user finds every file in one place.
 * Each Chat conversation still gets its own subfolder inside it (readable title
 * plus a short id suffix); the task prompt confines the Agent to that subfolder.
 * `uploads/` holds read-only copies of what the user attached; `files/` holds the
 * documents the Agent produces. Every request path goes through `resolveInside`,
 * so a request can never escape the conversation folder.
 */

import path from 'node:path'
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'

/** The document formats the Chat half may send into a workspace. */
export const DOCUMENT_EXTENSIONS = new Set([
  'doc', 'docx', 'odt', 'xls', 'xlsx', 'ods', 'csv', 'ppt', 'pptx', 'odp',
  'pdf', 'txt', 'md', 'markdown',
])

/** Formats the Host can turn into a PNG preview through Office Kit. */
export const PREVIEW_EXTENSIONS = new Set(['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'pdf'])

const MIME_TYPES = {
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odp: 'application/vnd.oasis.opendocument.presentation',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
}

/** Strip anything that could steer a path or a shell, and bound the name. */
export function safeFileName(input) {
  const raw = typeof input === 'string' ? input : ''
  const base = path.basename(raw.replace(/\\/g, '/'))
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  if (cleaned === '') return 'document'
  if (cleaned.length <= 120) return cleaned
  const ext = path.extname(cleaned).slice(0, 12)
  return `${cleaned.slice(0, Math.max(1, 120 - ext.length))}${ext}`
}

export function fileKind(name) {
  const ext = path.extname(String(name)).slice(1).toLowerCase()
  if (ext === 'doc' || ext === 'docx' || ext === 'odt') return 'word'
  if (ext === 'xls' || ext === 'xlsx' || ext === 'ods' || ext === 'csv') return 'excel'
  if (ext === 'ppt' || ext === 'pptx' || ext === 'odp') return 'slides'
  if (ext === 'pdf') return 'pdf'
  if (ext === 'md' || ext === 'markdown' || ext === 'txt') return 'text'
  return 'file'
}

export function fileMime(name) {
  return MIME_TYPES[path.extname(String(name)).slice(1).toLowerCase()] ?? 'application/octet-stream'
}

export function fileExtension(name) {
  return path.extname(String(name)).slice(1).toLowerCase()
}

/** The one Documents workspace shared by every Chat document task. */
export function documentsRoot(baseDir) {
  return path.join(baseDir, 'Documents')
}

/** A readable, stable subfolder name inside Documents for one conversation. */
export function conversationFolderName(conversationId, title) {
  const compact = String(conversationId).replace(/[^a-zA-Z0-9]/g, '')
  if (compact === '') throw new Error('invalid conversation id')
  return `${folderSlug(title)}-${compact.slice(0, 8).toLowerCase()}`
}

function folderSlug(title) {
  const cleaned = String(title ?? '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, '-')
    .replace(/^[.\-\s]+|[.\-\s]+$/g, '')
    .slice(0, 40)
  return cleaned === '' ? 'documents' : cleaned
}

/** Find the conversation's existing subfolder by its id suffix. */
export async function findConversationRoot(sharedRoot, conversationId) {
  const compact = String(conversationId).replace(/[^a-zA-Z0-9]/g, '')
  if (compact === '') throw new Error('invalid conversation id')
  const suffix = `-${compact.slice(0, 8).toLowerCase()}`
  let entries
  try {
    entries = await readdir(sharedRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  const found = entries.find(entry => entry.isDirectory() && entry.name.toLowerCase().endsWith(suffix))
  return found === undefined ? undefined : path.join(sharedRoot, found.name)
}

/**
 * Find the conversation subfolder whose `meta.json` names one Documents Agent
 * Session. The Host half answers the Session panel with this folder, so the
 * lookup keeps working across a Host restart, when only the workspace remains.
 * @param sharedRoot - the shared Documents root.
 * @param sessionId - the Agent Session id to look for.
 * @returns the folder, or undefined when no conversation records that Session.
 */
export async function findConversationRootBySession(sharedRoot, sessionId) {
  const wanted = typeof sessionId === 'string' ? sessionId : ''
  if (wanted === '') return undefined
  let entries
  try {
    entries = await readdir(sharedRoot, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const root = path.join(sharedRoot, entry.name)
    const meta = await readMeta(root)
    if (typeof meta.sessionId === 'string' && meta.sessionId === wanted) return root
  }
  return undefined
}

/**
 * Ensure the conversation's subfolder exists and return it.
 * @returns the folder and whether this call created it.
 */
export async function ensureConversationRoot(sharedRoot, conversationId, title) {
  await mkdir(sharedRoot, { recursive: true })
  const existing = await findConversationRoot(sharedRoot, conversationId)
  if (existing !== undefined) return { root: existing, created: false }
  const root = path.join(sharedRoot, conversationFolderName(conversationId, title))
  await mkdir(root, { recursive: true })
  return { root, created: true }
}

/** Resolve one workspace-relative path, refusing escapes and absolute input. */
export function resolveInside(root, relPath) {
  if (typeof relPath !== 'string' || relPath === '') throw new Error('empty path')
  if (path.isAbsolute(relPath)) throw new Error('absolute paths are not accepted')
  const normalized = path.normalize(relPath.replace(/\\/g, '/'))
  if (normalized === '.' || normalized.startsWith('..')) throw new Error('path escapes the workspace')
  const absolute = path.resolve(root, normalized)
  const relative = path.relative(root, absolute)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('path escapes the workspace')
  }
  return { absolute, relPath: relative.split(path.sep).join('/') }
}

export async function ensureWorkspace(root) {
  await mkdir(path.join(root, 'files'), { recursive: true })
  await mkdir(path.join(root, 'uploads'), { recursive: true })
}

/** Store one uploaded file as a read-only copy and return its metadata. */
export async function saveUpload(root, name, bytes) {
  const safe = safeFileName(name)
  const uploads = path.join(root, 'uploads')
  await mkdir(uploads, { recursive: true })
  const stored = await uniquePath(uploads, safe)
  await writeFile(stored.absolute, bytes)
  return {
    name: path.basename(stored.absolute),
    relPath: `uploads/${path.basename(stored.absolute)}`,
    bytes: bytes.length,
    kind: fileKind(safe),
    mime: fileMime(safe),
  }
}

/** Add " (2)" before the extension until the name is free. */
async function uniquePath(dir, name) {
  const ext = path.extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let index = 1; index < 200; index += 1) {
    const candidate = index === 1 ? name : `${stem} (${index})${ext}`
    const absolute = path.join(dir, candidate)
    try {
      await stat(absolute)
    } catch {
      return { absolute, name: candidate }
    }
  }
  return { absolute: path.join(dir, `${stem} (${Date.now()})${ext}`), name }
}

/**
 * Every document currently in the workspace. `files/` is scanned recursively;
 * a file the Agent dropped at the root is included too, but uploads and control
 * files never are.
 */
export async function listDocuments(root) {
  const found = []
  await collect(path.join(root, 'files'), 'files', found, 0)
  await collectRoot(path.join(root), found)
  found.sort((left, right) => right.updatedAt - left.updatedAt)
  return found
}

/** The user's uploaded read-only copies, for the task prompt. */
export async function listUploads(root) {
  const found = []
  await collect(path.join(root, 'uploads'), 'uploads', found, 0)
  found.sort((left, right) => left.name.localeCompare(right.name))
  return found
}

async function collectRoot(root, found) {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue
    if (entry.name.startsWith('.') || entry.name === 'meta.json') continue
    await pushFile(path.join(root, entry.name), entry.name, found)
  }
}

async function collect(dir, prefix, found, depth) {
  if (depth > 2) return
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const relPath = `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name.startsWith('.')) continue
      await collect(path.join(dir, entry.name), relPath, found, depth + 1)
      continue
    }
    if (!entry.isFile() || entry.name.startsWith('.')) continue
    await pushFile(path.join(dir, entry.name), relPath, found)
  }
}

async function pushFile(absolute, relPath, found) {
  let info
  try {
    info = await stat(absolute)
  } catch {
    return
  }
  if (!info.isFile() || info.size === 0) return
  const name = path.basename(absolute)
  found.push({
    name,
    relPath: relPath.split(path.sep).join('/'),
    kind: fileKind(name),
    mime: fileMime(name),
    bytes: info.size,
    updatedAt: Math.floor(info.mtimeMs),
  })
}

export async function readMeta(root) {
  try {
    const value = JSON.parse(await readFile(path.join(root, 'meta.json'), 'utf8'))
    return value !== null && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

export async function writeMeta(root, meta) {
  await mkdir(root, { recursive: true })
  await writeFile(path.join(root, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8')
}
