/**
 * A small, read-only PDF text-layer reader.
 *
 * The knowledge base needs the text a PDF actually contains, not a picture of
 * it. No third-party package is added, so this module implements the subset of
 * PDF that text-based course material uses:
 *
 * - indirect objects, including objects kept inside compressed object streams;
 * - the page tree (with a flat fallback when the tree is damaged);
 * - FlateDecode content streams and ToUnicode CMaps (the mapping from a font's
 *   character codes to Unicode, which is what makes Chinese slides readable);
 * - the text-showing operators `Tj`, `TJ`, `'` and `"`.
 *
 * It never writes anything and never evaluates embedded JavaScript. A scanned
 * PDF has no text layer, so the caller receives pages with no text and reports
 * that the file could not be read instead of inventing content.
 */

import { inflateSync } from 'node:zlib'

export class PdfTextError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PdfTextError'
    this.code = code
  }
}

const MAX_OBJECTS = 120_000
const MAX_STREAM_BYTES = 32 * 1024 * 1024
const MAX_PAGES = 500
const MAX_PAGE_CHARS = 80_000
const MAX_TOTAL_CHARS = 2_000_000

/** Windows-1252 code points in 0x80-0x9f that differ from Latin-1. */
const WIN_ANSI = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e, 0x85: 0x2026,
  0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6, 0x89: 0x2030, 0x8a: 0x0160,
  0x8b: 0x2039, 0x8c: 0x0152, 0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019,
  0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a, 0x9c: 0x0153,
  0x9e: 0x017e, 0x9f: 0x0178,
}

function whitespace(character) {
  return character === ' ' || character === '\n' || character === '\r' || character === '\t' || character === '\f' || character === '\0'
}

function digit(character) {
  return character >= '0' && character <= '9'
}

/** One parsed indirect object: dictionary text plus optional decoded stream. */
function makeObject(dict, stream) {
  return { dict, stream }
}

const DELIMITERS = '()<>[]{}/%'

/** Read exactly one PDF value starting at `index`; return its text and end. */
function readValueAt(text, index) {
  while (index < text.length && whitespace(text[index])) index += 1
  const start = index
  const character = text[index]
  if (character === undefined) return { text: '', next: index }
  if (character === '<' && text[index + 1] === '<') {
    let depth = 0
    while (index < text.length) {
      if (text[index] === '<' && text[index + 1] === '<') {
        depth += 1
        index += 2
        continue
      }
      if (text[index] === '>' && text[index + 1] === '>') {
        depth -= 1
        index += 2
        if (depth === 0) break
        continue
      }
      index += 1
    }
    return { text: text.slice(start, index), next: index }
  }
  if (character === '[') {
    let depth = 0
    while (index < text.length) {
      const current = text[index]
      if (current === '[') depth += 1
      else if (current === ']') {
        depth -= 1
        if (depth === 0) {
          index += 1
          break
        }
      } else if (current === '(') {
        let inner = 1
        index += 1
        while (index < text.length && inner > 0) {
          if (text[index] === '\\') index += 2
          else if (text[index] === '(') { inner += 1; index += 1 }
          else if (text[index] === ')') { inner -= 1; index += 1 }
          else index += 1
        }
        continue
      }
      index += 1
    }
    return { text: text.slice(start, index), next: index }
  }
  if (character === '(') {
    let depth = 1
    index += 1
    while (index < text.length && depth > 0) {
      if (text[index] === '\\') index += 2
      else if (text[index] === '(') { depth += 1; index += 1 }
      else if (text[index] === ')') { depth -= 1; index += 1 }
      else index += 1
    }
    return { text: text.slice(start, index), next: index }
  }
  if (character === '<') {
    const close = text.indexOf('>', index + 1)
    index = close < 0 ? text.length : close + 1
    return { text: text.slice(start, index), next: index }
  }
  if (character === '/') {
    index += 1
    while (index < text.length && !whitespace(text[index]) && !DELIMITERS.includes(text[index])) index += 1
    return { text: text.slice(start, index), next: index }
  }
  if (digit(character) || character === '-' || character === '+' || character === '.') {
    index += 1
    while (index < text.length && /[0-9.+-]/.test(text[index])) index += 1
    // A reference is three tokens: `<generation> <number> R`.
    const reference = /^\s+(\d+)\s+R\b/.exec(text.slice(index))
    if (reference !== null) index += reference[0].length
    return { text: text.slice(start, index), next: index }
  }
  while (index < text.length && !whitespace(text[index]) && !DELIMITERS.includes(text[index])) index += 1
  return { text: text.slice(start, index), next: index }
}

/** Find `key` in a dictionary body and return the single value that follows. */
function rawValue(dict, key) {
  if (typeof dict !== 'string') return null
  const pattern = new RegExp(`/${key}(?![A-Za-z0-9])\\s*`, 'g')
  const match = pattern.exec(dict)
  if (match === null) return null
  const value = readValueAt(dict, match.index + match[0].length)
  return value.text.trim() === '' ? null : value.text.trim()
}

/** A reference value such as `12 0 R`, or null. */
function asReference(value) {
  if (typeof value !== 'string') return null
  const match = /^(\d+)\s+\d+\s+R$/.exec(value.trim())
  return match === null ? null : Number(match[1])
}

function asNumber(value) {
  if (typeof value !== 'string') return null
  const match = /^-?\d+(?:\.\d+)?$/.exec(value.trim())
  return match === null ? null : Number(match[0])
}

function asName(value) {
  if (typeof value !== 'string') return null
  const match = /^\/([^\s/[\]<>()]+)/.exec(value.trim())
  return match === null ? null : match[1]
}

function refsIn(value) {
  if (typeof value !== 'string') return []
  const refs = []
  const pattern = /(\d+)\s+\d+\s+R/g
  let match
  while ((match = pattern.exec(value)) !== null) refs.push(Number(match[1]))
  return refs
}

function dictionaryFor(objects, value) {
  if (typeof value !== 'string') return null
  const reference = asReference(value)
  if (reference !== null) return objects.get(reference)?.dict ?? null
  const trimmed = value.trim()
  return trimmed.startsWith('<<') ? trimmed : null
}

/** Decode one stream according to its Filter entries. */
function decodeStream(object) {
  if (object === undefined || object.stream === null) return null
  let bytes = object.stream
  const filterValue = rawValue(object.dict, 'Filter')
  const filters = filterValue === null
    ? []
    : (filterValue.match(/\/([A-Za-z0-9]+)/g) ?? []).map(name => name.slice(1))
  if (bytes.length > MAX_STREAM_BYTES) return null
  for (const filter of filters) {
    if (filter === 'FlateDecode' || filter === 'Fl') {
      try {
        bytes = inflateSync(bytes, { maxOutputLength: MAX_STREAM_BYTES })
      } catch {
        return null
      }
    } else if (filter === 'ASCIIHexDecode' || filter === 'AHx') {
      const hex = bytes.toString('latin1').replace(/[^0-9A-Fa-f]/g, '')
      const even = hex.length % 2 === 0 ? hex : `${hex}0`
      bytes = Buffer.from(even, 'hex')
    } else {
      return null
    }
  }
  return bytes
}

/** Read the object table by scanning for `N G obj` markers. */
function parseObjects(buffer) {
  const text = buffer.toString('latin1')
  const objects = new Map()
  const pattern = /(\d+)\s+(\d+)\s+obj\b/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    if (objects.size >= MAX_OBJECTS) break
    const number = Number(match[1])
    const headerEnd = pattern.lastIndex
    const endobj = text.indexOf('endobj', headerEnd)
    if (endobj < 0) break
    // PDF allows either LF or CRLF after the `stream` keyword. Consume the
    // whole line ending: leaving the LF behind would prepend 0x0a to the
    // stream and make FlateDecode fail with "incorrect header check".
    const streamPattern = /(?:^|[\r\n])stream\r?\n/g
    streamPattern.lastIndex = headerEnd
    const streamMatch = streamPattern.exec(text)
    let dictEnd = endobj
    let stream = null
    if (streamMatch !== null && streamMatch.index < endobj) {
      dictEnd = streamMatch.index
      const streamStart = streamMatch.index + streamMatch[0].length
      const endstream = text.indexOf('endstream', streamStart)
      if (endstream < 0 || endstream > endobj) {
        pattern.lastIndex = endobj + 6
        continue
      }
      const dict = text.slice(headerEnd, dictEnd)
      const declared = asNumber(rawValue(dict, 'Length'))
      let streamEnd = endstream
      if (declared !== null && declared >= 0) {
        const expected = streamStart + declared
        if (expected <= endstream + 2) streamEnd = expected
      }
      stream = buffer.subarray(streamStart, streamEnd)
      objects.set(number, makeObject(dict, stream))
      pattern.lastIndex = endobj + 6
      continue
    }
    objects.set(number, makeObject(text.slice(headerEnd, dictEnd), null))
    pattern.lastIndex = endobj + 6
  }
  return objects
}

/** Add objects kept inside `/Type /ObjStm` streams to the table. */
function expandObjectStreams(objects) {
  for (const object of [...objects.values()]) {
    if (!/\/Type\s*\/ObjStm\b/.test(object.dict)) continue
    const count = asNumber(rawValue(object.dict, 'N'))
    const first = asNumber(rawValue(object.dict, 'First'))
    const data = decodeStream(object)
    if (count === null || first === null || data === null) continue
    const body = data.toString('latin1')
    const header = body.slice(0, first).trim().split(/\s+/).map(Number).filter(Number.isFinite)
    for (let index = 0; index + 1 < header.length && index / 2 < count; index += 2) {
      const number = header[index]
      const offset = header[index + 1]
      const nextOffset = index + 3 < header.length ? header[index + 3] : body.length - first
      if (!Number.isFinite(number) || !Number.isFinite(offset)) continue
      if (objects.has(number)) continue
      const start = first + offset
      const end = Number.isFinite(nextOffset) ? Math.min(body.length, first + nextOffset) : body.length
      if (start < 0 || start >= end) continue
      objects.set(number, makeObject(body.slice(start, end), null))
    }
  }
}

/** Convert a hex string in a CMap destination to a UTF-16BE string. */
function hexToUnicode(hex) {
  const clean = hex.replace(/[^0-9A-Fa-f]/g, '')
  const even = clean.length % 2 === 0 ? clean : `${clean}0`
  const bytes = Buffer.from(even, 'hex')
  let result = ''
  for (let index = 0; index + 1 < bytes.length; index += 2) result += String.fromCharCode(bytes.readUInt16BE(index))
  return result
}

/** Parse one ToUnicode CMap into a code -> string table plus code byte width. */
function parseCMap(bytes) {
  if (bytes === null) return null
  const text = bytes.toString('latin1')
  const map = new Map()
  let codeLength = 0
  const spacePattern = /begincodespacerange([\s\S]*?)endcodespacerange/g
  let space
  while ((space = spacePattern.exec(text)) !== null) {
    const pair = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/.exec(space[1])
    if (pair !== null) codeLength = Math.max(codeLength, Math.ceil(pair[1].length / 2))
  }
  const charPattern = /beginbfchar([\s\S]*?)endbfchar/g
  let block
  while ((block = charPattern.exec(text)) !== null) {
    const pairPattern = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g
    let pair
    while ((pair = pairPattern.exec(block[1])) !== null) {
      const code = parseInt(pair[1], 16)
      if (Number.isFinite(code)) map.set(code, hexToUnicode(pair[2]))
    }
  }
  const rangePattern = /beginbfrange([\s\S]*?)endbfrange/g
  while ((block = rangePattern.exec(text)) !== null) {
    const range = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(?:<([0-9A-Fa-f]+)>|\[([\s\S]*?)\])/g
    let entry
    while ((entry = range.exec(block[1])) !== null) {
      const low = parseInt(entry[1], 16)
      const high = parseInt(entry[2], 16)
      if (!Number.isFinite(low) || !Number.isFinite(high) || high < low) continue
      if (entry[3] !== undefined) {
        const base = hexToUnicode(entry[3])
        if (base === '') continue
        for (let code = low; code <= high && code - low < 4096; code += 1) {
          const suffix = code - low
          map.set(code, suffix === 0 ? base : base.slice(0, -1) + String.fromCharCode(base.charCodeAt(base.length - 1) + suffix))
        }
      } else {
        const values = entry[4].match(/<([0-9A-Fa-f]+)>/g) ?? []
        for (let index = 0; index < values.length && low + index <= high; index += 1) {
          map.set(low + index, hexToUnicode(values[index].slice(1, -1)))
        }
      }
    }
  }
  if (map.size === 0) return null
  return { map, codeLength: codeLength === 1 || codeLength === 2 || codeLength === 4 ? codeLength : 2 }
}

/** Read the fonts of one page's resources dictionary. */
function parseFonts(objects, resources) {
  const fonts = new Map()
  if (resources === null) return fonts
  const fontValue = rawValue(resources, 'Font')
  const fontDict = dictionaryFor(objects, fontValue)
  if (fontDict === null) return fonts
  const pattern = /\/([A-Za-z0-9+._-]+)\s+(\d+)\s+\d+\s+R/g
  let match
  while ((match = pattern.exec(fontDict)) !== null) {
    const name = match[1]
    const fontObject = objects.get(Number(match[2]))
    if (fontObject === undefined) continue
    const subtype = (rawValue(fontObject.dict, 'Subtype') ?? '').trim()
    const composite = /\/Type0/.test(subtype)
    const toUnicodeRef = asReference(rawValue(fontObject.dict, 'ToUnicode'))
    const cmap = toUnicodeRef === null ? null : parseCMap(decodeStream(objects.get(toUnicodeRef)))
    fonts.set(name, {
      composite,
      cmap,
      codeLength: cmap?.codeLength ?? (composite ? 2 : 1),
    })
  }
  return fonts
}

/** Resolve the page list, preferring the real page tree. */
function collectPages(objects) {
  const pages = []
  let pageCount = null
  let catalog = null
  for (const object of objects.values()) {
    if (/\/Type\s*\/Catalog\b/.test(object.dict)) {
      catalog = object
      break
    }
  }
  const walk = (reference, inheritedResources, depth) => {
    if (pages.length >= MAX_PAGES || depth > 64) return
    const object = objects.get(reference)
    if (object === undefined) return
    const resources = rawValue(object.dict, 'Resources')
    const ownResources = dictionaryFor(objects, resources) ?? inheritedResources
    if (/\/Type\s*\/Page\b/.test(object.dict) && !/\/Type\s*\/Pages\b/.test(object.dict)) {
      pages.push({ object, resources: ownResources })
      return
    }
    if (!/\/Type\s*\/Pages\b/.test(object.dict)) return
    const kids = rawValue(object.dict, 'Kids')
    for (const kid of refsIn(kids)) walk(kid, ownResources, depth + 1)
  }
  if (catalog !== null) {
    const rootRef = asReference(rawValue(catalog.dict, 'Pages'))
    if (rootRef !== null) {
      walk(rootRef, null, 0)
      // A capped walk or a damaged tree cannot establish the last page.
      const root = objects.get(rootRef)
      if (root && pages.length && Number(rawValue(root.dict, 'Count')) === pages.length) {
        pageCount = pages.length
      }
    }
  }
  if (pages.length === 0) {
    // A damaged page tree still leaves page dictionaries behind; reading them
    // in object order is better than reporting an empty document.
    const fallback = [...objects.entries()]
      .filter(([, object]) => /\/Type\s*\/Page\b/.test(object.dict) && !/\/Type\s*\/Pages\b/.test(object.dict))
      .sort((left, right) => left[0] - right[0])
    for (const [, object] of fallback.slice(0, MAX_PAGES)) {
      pages.push({ object, resources: dictionaryFor(objects, rawValue(object.dict, 'Resources')) })
    }
  }
  return { pages, pageCount }
}

/** The decoded content streams of one page, joined with newlines. */
function pageContent(objects, page) {
  const refs = refsIn(rawValue(page.object.dict, 'Contents'))
  const parts = []
  for (const reference of refs.slice(0, 64)) {
    const bytes = decodeStream(objects.get(reference))
    if (bytes !== null) parts.push(bytes.toString('latin1'))
  }
  return parts.join('\n')
}

/** One literal PDF string, with escapes applied, as raw bytes. */
function readLiteralString(text, start) {
  const bytes = []
  let depth = 1
  let index = start + 1
  while (index < text.length) {
    const character = text[index]
    if (character === '\\') {
      const next = text[index + 1]
      index += 2
      if (next === 'n') bytes.push(10)
      else if (next === 'r') bytes.push(13)
      else if (next === 't') bytes.push(9)
      else if (next === 'b') bytes.push(8)
      else if (next === 'f') bytes.push(12)
      else if (next === '(') bytes.push(40)
      else if (next === ')') bytes.push(41)
      else if (next === '\\') bytes.push(92)
      else if (next === '\r') {
        if (text[index] === '\n') index += 1
      } else if (next === '\n') {
        // line continuation
      } else if (next >= '0' && next <= '7') {
        let value = Number(next)
        let count = 1
        while (count < 3 && text[index] >= '0' && text[index] <= '7') {
          value = value * 8 + Number(text[index])
          index += 1
          count += 1
        }
        bytes.push(value & 0xff)
      } else {
        bytes.push(next.charCodeAt(0) & 0xff)
      }
      continue
    }
    if (character === '(') {
      depth += 1
      bytes.push(40)
      index += 1
      continue
    }
    if (character === ')') {
      depth -= 1
      index += 1
      if (depth === 0) return { bytes: Buffer.from(bytes), next: index }
      bytes.push(41)
      continue
    }
    bytes.push(character.charCodeAt(0) & 0xff)
    index += 1
  }
  return { bytes: Buffer.from(bytes), next: index }
}

function readHexString(text, start) {
  let index = start + 1
  let hex = ''
  while (index < text.length && text[index] !== '>') {
    if (/[0-9A-Fa-f]/.test(text[index])) hex += text[index]
    index += 1
  }
  if (hex.length % 2 !== 0) hex += '0'
  return { bytes: Buffer.from(hex, 'hex'), next: index + 1 }
}

/** Decode one shown string with the font that was active for it. */
function decodeString(bytes, font) {
  if (font?.cmap !== null && font?.cmap !== undefined) {
    const width = font.codeLength
    let result = ''
    for (let index = 0; index < bytes.length;) {
      let code
      if (width === 1) {
        code = bytes[index]
      } else if (width === 2) {
        code = index + 1 < bytes.length ? (bytes[index] << 8) | bytes[index + 1] : bytes[index]
      } else {
        code = 0
        for (let offset = 0; offset < width && index + offset < bytes.length; offset += 1) code = (code << 8) | bytes[index + offset]
      }
      const mapped = font.cmap.map.get(code)
      if (mapped !== undefined) result += mapped
      else if (!font.composite) result += String.fromCharCode(WIN_ANSI[bytes[index]] ?? bytes[index])
      index += width
    }
    return result
  }
  if (font?.composite === true) return ''
  let result = ''
  for (const byte of bytes) result += String.fromCharCode(WIN_ANSI[byte] ?? byte)
  return result
}

/**
 * Walk a content stream and collect the shown text. The tokenizer is
 * deliberately independent of whitespace layout: PDF places each glyph run
 * with an operator, so every string operator is a piece of the text layer.
 */
function extractContentText(content, fonts) {
  let result = ''
  let currentFont = null
  let stack = []
  let index = 0
  const append = (value) => {
    if (typeof value !== 'string' || value === '') return
    // A PDF may show one glyph per Tj (common for CJK). Joining without an
    // invented space keeps a Chinese word searchable; real separators arrive as
    // spaces inside the strings, as TJ gaps, or as an explicit Td move below.
    result += value.replace(/\u0000/g, '').replace(/\s+/g, ' ')
  }
  const newline = () => {
    if (result !== '' && !result.endsWith('\n')) result += '\n'
  }
  let lastMatrixY = null
  let lastMatrixX = null
  const show = (bytes) => append(decodeString(bytes, fonts.get(currentFont)))
  const handle = (operator) => {
    if (operator === 'Tf') {
      const name = stack.find(item => item?.name !== undefined)
      if (name !== undefined) currentFont = name.name
      return
    }
    if (operator === 'Tj' || operator === "'" || operator === '"') {
      if (operator !== 'Tj') newline()
      const bytes = [...stack].reverse().find(item => item?.bytes !== undefined)
      if (bytes !== undefined) show(bytes.bytes)
      return
    }
    if (operator === 'TJ') {
      const array = [...stack].reverse().find(item => Array.isArray(item?.items))
      if (array === undefined) return
      for (const item of array.items) {
        if (item?.bytes !== undefined) show(item.bytes)
        else if (typeof item?.number === 'number' && item.number < -140) append(' ')
      }
      return
    }
    if (operator === 'Td' || operator === 'TD') {
      const numbers = stack.filter(item => typeof item?.number === 'number')
      if (numbers.length === 2) {
        if (numbers[1].number !== 0) newline()
        else if (numbers[0].number > 0) append(' ')
      }
      return
    }
    if (operator === 'T*') {
      newline()
      return
    }
    if (operator === 'Tm') {
      const numbers = stack.filter(item => typeof item?.number === 'number')
      if (numbers.length >= 6) {
        const y = numbers.at(-1).number
        const x = numbers.at(-2).number
        if (lastMatrixY !== null && y !== lastMatrixY) newline()
        else if (lastMatrixX !== null && x > lastMatrixX + 1) append(' ')
        lastMatrixY = y
        lastMatrixX = x
      }
    }
  }
  const readArray = (start) => {
    const items = []
    let cursor = start + 1
    while (cursor < content.length) {
      const character = content[cursor]
      if (whitespace(character)) {
        cursor += 1
        continue
      }
      if (character === ']') return { items, next: cursor + 1 }
      if (character === '(') {
        const literal = readLiteralString(content, cursor)
        items.push({ bytes: literal.bytes })
        cursor = literal.next
        continue
      }
      if (character === '<' && content[cursor + 1] !== '<') {
        const hex = readHexString(content, cursor)
        items.push({ bytes: hex.bytes })
        cursor = hex.next
        continue
      }
      if (character === '/' ) {
        let end = cursor + 1
        while (end < content.length && !whitespace(content[end]) && !'[]<>()'.includes(content[end])) end += 1
        items.push({ name: content.slice(cursor + 1, end) })
        cursor = end
        continue
      }
      if (digit(character) || character === '-' || character === '+' || character === '.') {
        let end = cursor + 1
        while (end < content.length && /[0-9.+-]/.test(content[end])) end += 1
        const value = Number(content.slice(cursor, end))
        if (Number.isFinite(value)) items.push({ number: value })
        cursor = end
        continue
      }
      cursor += 1
    }
    return { items, next: cursor }
  }
  while (index < content.length && result.length < MAX_PAGE_CHARS) {
    const character = content[index]
    if (whitespace(character)) {
      index += 1
      continue
    }
    if (character === '%') {
      const lineEnd = content.indexOf('\n', index)
      index = lineEnd < 0 ? content.length : lineEnd + 1
      continue
    }
    if (character === '(') {
      const literal = readLiteralString(content, index)
      stack.push({ bytes: literal.bytes })
      index = literal.next
      continue
    }
    if (character === '<' && content[index + 1] !== '<') {
      const hex = readHexString(content, index)
      stack.push({ bytes: hex.bytes })
      index = hex.next
      continue
    }
    if (character === '[') {
      const array = readArray(index)
      stack.push({ items: array.items })
      index = array.next
      continue
    }
    if (character === '/' ) {
      let end = index + 1
      while (end < content.length && !whitespace(content[end]) && !'[]<>()/%'.includes(content[end])) end += 1
      stack.push({ name: content.slice(index + 1, end) })
      index = end
      continue
    }
    if (digit(character) || character === '-' || character === '+' || character === '.') {
      let end = index + 1
      while (end < content.length && /[0-9.+-]/.test(content[end])) end += 1
      const value = Number(content.slice(index, end))
      if (Number.isFinite(value)) stack.push({ number: value })
      index = end
      continue
    }
    if (character === '<' && content[index + 1] === '<') {
      // Inline dictionaries are not text operators; skip the balanced pair.
      let depth = 0
      while (index < content.length) {
        if (content[index] === '<' && content[index + 1] === '<') {
          depth += 1
          index += 2
          continue
        }
        if (content[index] === '>' && content[index + 1] === '>') {
          depth -= 1
          index += 2
          if (depth === 0) break
          continue
        }
        index += 1
      }
      continue
    }
    if (/[A-Za-z'"]/.test(character)) {
      let end = index + 1
      while (end < content.length && /[A-Za-z*'"]/.test(content[end])) end += 1
      const operator = content.slice(index, end)
      handle(operator)
      stack = []
      index = end
      continue
    }
    index += 1
  }
  return result
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Extract the text layer of one PDF.
 *
 * @param buffer - complete PDF bytes.
 * @returns `{ pages: [{ page, text }], pageCount, text, encrypted }`.
 *   pageCount includes pages without text, or is null for an unverified tree.
 * @throws {PdfTextError} when the file cannot be parsed as a PDF at all.
 */
export function extractPdfText(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new PdfTextError('EMPTY', 'the PDF is empty')
  if (buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
    throw new PdfTextError('NOT_PDF', 'the file is not a PDF')
  }
  // The encryption dictionary lives in the trailer, not in an indirect object,
  // so the header check runs over the whole document before any stream work.
  if (/\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(buffer.toString('latin1'))) {
    throw new PdfTextError('ENCRYPTED', 'encrypted PDFs are not supported')
  }
  const objects = parseObjects(buffer)
  if (objects.size === 0) throw new PdfTextError('DAMAGED', 'the PDF has no readable objects')
  for (const object of objects.values()) {
    if (/\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(object.dict)) {
      throw new PdfTextError('ENCRYPTED', 'encrypted PDFs are not supported')
    }
  }
  expandObjectStreams(objects)
  const { pages, pageCount } = collectPages(objects)
  const units = []
  let total = 0
  for (let index = 0; index < pages.length && units.length < MAX_PAGES; index += 1) {
    const page = pages[index]
    const fonts = parseFonts(objects, page.resources)
    let text = ''
    try {
      text = extractContentText(pageContent(objects, page), fonts)
    } catch {
      text = ''
    }
    total += text.length
    if (total > MAX_TOTAL_CHARS) {
      text = text.slice(0, Math.max(0, MAX_TOTAL_CHARS - (total - text.length)))
      if (text !== '') units.push({ page: index + 1, text })
      break
    }
    if (text !== '') units.push({ page: index + 1, text })
  }
  return {
    pages: units,
    pageCount,
    text: units.map(unit => unit.text).join('\n\n'),
    encrypted: false,
  }
}
