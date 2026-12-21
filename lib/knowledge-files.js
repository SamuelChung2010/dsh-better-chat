/**
 * Read-only access to user-authorized knowledge folders.
 *
 * Every path used by the knowledge base goes through this module. It enforces
 * the privacy contract in code rather than in a prompt:
 *
 * - a root must be an existing absolute directory, resolved with `realpath`;
 * - a file is opened only after its resolved path is proven to be inside that
 *   root, so `..` segments and symbolic links cannot escape;
 * - directory scans never follow a symbolic link or junction;
 * - files are opened with the read-only flag, and this module imports no write,
 *   rename, or delete operation from `node:fs`.
 *
 * Parsing is local: TXT/MD are decoded directly, DOCX/PPTX are read as ZIP
 * archives with the existing import reader, and PDF uses the bundled text-layer
 * reader. No file content leaves the machine until the selected excerpts are
 * sent with a chat turn.
 */

import path from 'node:path'
import { open, readdir, realpath, stat } from 'node:fs/promises'
import { ZipArchive } from './import/zip.js'
import { extractPdfText, PdfTextError } from './knowledge-pdf.js'
import { extractDocxText, extractPptxSlideText, sanitizeExtractedText } from './knowledge-text.js'

export const KNOWLEDGE_EXTENSIONS = new Set(['pdf', 'pptx', 'docx', 'txt', 'md', 'markdown'])

/** Directories that never hold course material and can be huge. */
const SKIP_DIRECTORIES = new Set([
  'node_modules', 'bower_components', '.git', '.svn', '.hg', '__pycache__',
  'system volume information', '$recycle.bin', 'recycler', 'lost+found',
])

const MAX_DEPTH = 12
const MAX_FILES = 5000
const MAX_FILE_BYTES = 32 * 1024 * 1024
const MAX_TEXT_CHARS = 1_500_000

export class KnowledgeFileError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'KnowledgeFileError'
    this.code = code
  }
}

function extensionOf(name) {
  const value = String(name ?? '')
  const dot = value.lastIndexOf('.')
  return dot > 0 ? value.slice(dot + 1).toLowerCase() : ''
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * Validate and canonicalize a knowledge folder.
 * @param input - absolute folder path as chosen by the user.
 * @returns the real path that is stored and used for every later read.
 */
export async function verifyKnowledgeRoot(input) {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new KnowledgeFileError('PATH_REQUIRED', 'knowledge folder path is required')
  }
  const value = input.trim()
  if (value.length > 4096) throw new KnowledgeFileError('PATH_TOO_LONG', 'the folder path is too long')
  if (!path.isAbsolute(value)) throw new KnowledgeFileError('PATH_NOT_ABSOLUTE', 'the folder path must be absolute')
  let resolved
  try {
    resolved = await realpath(value)
  } catch {
    throw new KnowledgeFileError('PATH_MISSING', 'the folder does not exist or cannot be read')
  }
  let info
  try {
    info = await stat(resolved)
  } catch {
    throw new KnowledgeFileError('PATH_MISSING', 'the folder does not exist or cannot be read')
  }
  if (!info.isDirectory()) throw new KnowledgeFileError('NOT_DIRECTORY', 'the selected path is not a folder')
  return resolved
}

/**
 * Walk one folder and return the supported files in a stable order.
 * Symbolic links and junctions are skipped instead of followed.
 */
export async function scanKnowledgeFiles(root, { maxFiles = MAX_FILES, maxDepth = MAX_DEPTH, signal, expired } = {}) {
  const rootReal = await verifyKnowledgeRoot(root)
  const files = []
  const stack = [{ directory: rootReal, depth: 0 }]
  let partial = false
  const stopped = () => files.length >= maxFiles || signal?.aborted || expired?.()
  walk: while (stack.length > 0) {
    if (stopped()) {
      partial = true
      break
    }
    const { directory, depth } = stack.pop()
    let entries
    try {
      entries = await readdir(directory, { withFileTypes: true })
    } catch {
      partial = true
      continue
    }
    for (const entry of entries) {
      if (stopped()) {
        partial = true
        break walk
      }
      if (entry.name.startsWith('.') || SKIP_DIRECTORIES.has(entry.name.toLowerCase())) continue
      const absolute = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (depth >= maxDepth) {
          partial = true
          continue
        }
        try {
          const info = await stat(absolute)
          if (!info.isDirectory()) continue
          const real = await realpath(absolute)
          if (!inside(rootReal, real)) continue
          stack.push({ directory: real, depth: depth + 1 })
        } catch {
          partial = true
          continue
        }
        continue
      }
      if (!entry.isFile()) continue
      const extension = extensionOf(entry.name)
      if (!KNOWLEDGE_EXTENSIONS.has(extension)) continue
      let info
      try {
        info = await stat(absolute)
      } catch {
        partial = true
        continue
      }
      if (!info.isFile() || info.size === 0 || info.size > MAX_FILE_BYTES) continue
      files.push({
        absolutePath: absolute,
        relativePath: path.relative(rootReal, absolute).split(path.sep).join('/'),
        name: entry.name,
        extension,
        size: info.size,
        mtimeMs: info.mtimeMs,
      })
    }
  }
  files.sort((left, right) => left.relativePath.localeCompare(right.relativePath))
  return { root: rootReal, files, partial }
}

/** Resolve one file and prove it is still inside the root. */
async function resolveReadableFile(rootReal, absolutePath) {
  const candidate = path.resolve(String(absolutePath ?? ''))
  if (!inside(rootReal, candidate)) throw new KnowledgeFileError('PATH_ESCAPE', 'the file is outside the knowledge folder')
  let real
  try {
    real = await realpath(candidate)
  } catch {
    throw new KnowledgeFileError('FILE_MISSING', 'the file no longer exists')
  }
  if (!inside(rootReal, real)) throw new KnowledgeFileError('PATH_ESCAPE', 'the file resolves outside the knowledge folder')
  const info = await stat(real)
  if (!info.isFile()) throw new KnowledgeFileError('NOT_FILE', 'the path is not a file')
  if (info.size > MAX_FILE_BYTES) throw new KnowledgeFileError('FILE_TOO_LARGE', 'the file is above the knowledge base size limit')
  return { real, info }
}

/**
 * Read one authorized file with the read-only flag.
 * Exported for tests: traversal and symlink escape must fail here.
 */
export async function readKnowledgeBytes(root, absolutePath, maxBytes = MAX_FILE_BYTES) {
  const rootReal = await verifyKnowledgeRoot(root)
  const { real, info } = await resolveReadableFile(rootReal, absolutePath)
  if (info.size > maxBytes) throw new KnowledgeFileError('FILE_TOO_LARGE', 'the file is above the read limit')
  const handle = await open(real, 'r')
  try {
    const buffer = Buffer.alloc(info.size)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return { bytes: buffer.subarray(0, offset), info, real }
  } finally {
    await handle.close().catch(() => {})
  }
}

function decodeText(bytes) {
  let value = bytes.toString('utf8')
  if (value.charCodeAt(0) === 0xfeff) value = value.slice(1)
  // A binary file with a .txt extension would otherwise turn into mojibake in
  // the prompt; an occasional NUL is enough evidence to skip it.
  if (value.includes('\u0000')) return ''
  return sanitizeExtractedText(value).slice(0, MAX_TEXT_CHARS)
}

async function extractPlainText(rootReal, real) {
  const handle = await open(real, 'r')
  try {
    const info = await handle.stat()
    const length = Math.min(info.size, MAX_FILE_BYTES)
    const buffer = Buffer.alloc(length)
    let offset = 0
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return sanitizeExtractedText(decodeText(buffer.subarray(0, offset))).slice(0, MAX_TEXT_CHARS)
  } finally {
    await handle.close().catch(() => {})
  }
}

async function withArchive(real, operation) {
  const archive = await ZipArchive.open(real, {
    maxArchiveBytes: 64 * 1024 * 1024,
    maxEntryBytes: 32 * 1024 * 1024,
    maxEntries: 20_000,
  })
  try {
    return await operation(archive)
  } finally {
    await archive.close().catch(() => {})
  }
}

async function extractDocx(rootReal, real) {
  return withArchive(real, async (archive) => {
    const bytes = await archive.read('word/document.xml', 32 * 1024 * 1024)
    if (bytes === undefined) throw new KnowledgeFileError('DOCUMENT_XML_MISSING', 'the DOCX has no document body')
    const text = extractDocxText(bytes.toString('utf8')).slice(0, MAX_TEXT_CHARS)
    return { format: 'docx', text, units: text === '' ? [] : [{ page: null, kind: null, text }] }
  })
}

async function extractPptx(rootReal, real) {
  return withArchive(real, async (archive) => {
    const slides = archive.names()
      .map(name => ({ name, match: /^ppt\/slides\/slide(\d+)\.xml$/.exec(name) }))
      .filter(entry => entry.match !== null)
      .map(entry => ({ name: entry.name, page: Number(entry.match[1]) }))
      .sort((left, right) => left.page - right.page)
    const units = []
    let total = 0
    for (const slide of slides) {
      if (total >= MAX_TEXT_CHARS) break
      const bytes = await archive.read(slide.name, 16 * 1024 * 1024)
      if (bytes === undefined) continue
      const text = extractPptxSlideText(bytes.toString('utf8')).slice(0, 100_000)
      if (text === '') continue
      total += text.length
      units.push({ page: slide.page, kind: 'slide', text })
    }
    return { format: 'pptx', text: units.map(unit => unit.text).join('\n\n').slice(0, MAX_TEXT_CHARS), units, pageCount: slides.length }
  })
}

async function extractPdfFile(rootReal, real) {
  const handle = await open(real, 'r')
  let bytes
  try {
    const info = await handle.stat()
    if (info.size > MAX_FILE_BYTES) throw new KnowledgeFileError('FILE_TOO_LARGE', 'the PDF is above the knowledge base size limit')
    bytes = Buffer.alloc(info.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    bytes = bytes.subarray(0, offset)
  } finally {
    await handle.close().catch(() => {})
  }
  const result = extractPdfText(bytes)
  const units = result.pages.map(page => ({ page: page.page, kind: 'page', text: page.text.slice(0, 100_000) }))
  return { format: 'pdf', text: result.text.slice(0, MAX_TEXT_CHARS), units, pageCount: result.pageCount }
}

/**
 * Extract plain text from one scanned file.
 *
 * @returns `{ format, text, units, pageCount?, unreadable? }`; `units` keeps page or slide
 *   numbers when the format has them. Unreadable files come back empty with a
 *   reason instead of throwing, so one damaged file cannot fail a whole query.
 */
export async function extractKnowledgeFile(root, file, { signal } = {}) {
  const rootReal = await verifyKnowledgeRoot(root)
  let readable
  try {
    readable = await resolveReadableFile(rootReal, file.absolutePath)
  } catch (error) {
    return { format: file.extension, text: '', units: [], unreadable: error.code ?? 'READ_FAILED' }
  }
  if (signal?.aborted) return { format: file.extension, text: '', units: [], unreadable: 'ABORTED' }
  let result
  try {
    if (file.extension === 'txt' || file.extension === 'md' || file.extension === 'markdown') {
      const text = await extractPlainText(rootReal, readable.real)
      result = { format: 'text', text, units: text === '' ? [] : [{ page: null, kind: null, text }] }
    } else if (file.extension === 'docx') {
      result = await extractDocx(rootReal, readable.real)
    } else if (file.extension === 'pptx') {
      result = await extractPptx(rootReal, readable.real)
    } else if (file.extension === 'pdf') {
      result = await extractPdfFile(rootReal, readable.real)
    } else {
      return { format: file.extension, text: '', units: [], unreadable: 'UNSUPPORTED' }
    }
  } catch (error) {
    if (error instanceof PdfTextError) {
      return { format: 'pdf', text: '', units: [], unreadable: error.code }
    }
    if (error instanceof KnowledgeFileError) {
      return { format: file.extension, text: '', units: [], unreadable: error.code }
    }
    return { format: file.extension, text: '', units: [], unreadable: 'PARSE_FAILED' }
  }
  // A scanned PDF or an image-only deck parses successfully but yields no
  // text. Treat it as unreadable so a no-result answer can explain why instead
  // of implying the file simply had nothing relevant in it.
  if (result.text === '' && result.unreadable === undefined) result.unreadable = 'NO_TEXT'
  return result
}
