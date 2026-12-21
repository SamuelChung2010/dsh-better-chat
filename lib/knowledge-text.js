/**
 * Pure text helpers shared by the knowledge index.
 *
 * Matching is deliberately lexical rather than vector-based: the first version
 * ranks files by how many query terms appear in the path and in the extracted
 * text. Chinese has no word separators, so CJK runs are indexed as overlapping
 * bigrams; Latin words are split on punctuation. Nothing here talks to the
 * network or the filesystem.
 */

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

/** Very small stop-word list; content words and numbers are never dropped. */
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'these', 'those',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'of', 'to', 'in', 'on', 'at', 'for', 'from',
  'by', 'with', 'about', 'as', 'into', 'over', 'after', 'before', 'between', 'do', 'does', 'did',
  'can', 'could', 'should', 'would', 'will', 'may', 'might', 'must', 'please', 'help', 'explain',
  'how', 'what', 'why', 'when', 'where', 'which', 'who', 'me', 'my', 'i', 'you', 'your', 'we',
  'our', 'it', 'its', 'not', 'no', 'yes', 'all', 'any', 'some', 'more', 'most', 'also', 'using',
  'use', 'based', 'according', 'order', 'organize', 'summarize', 'summarise', 'tell', 'give',
  'file', 'files', 'document', 'documents',
])

/** Query words that only carry instruction, not topic. */
const CJK_STOP_BIGRAMS = new Set([
  '帮我', '我的', '你的', '讲解', '解释', '整理', '知识', '知识点', '一下', '课件', '老师', '按照',
  '顺序', '概念', '容易', '混淆', '请帮', '告诉', '什么', '怎么', '如何', '为什', '哪些', '这个',
  '那个', '可以', '需要', '根据', '资料', '内容', '文件', '文档', '期中', '期末', '复习',
])

export function normalizeForSearch(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

/**
 * Split one query into unique search terms.
 * @returns terms ordered as they first appear, capped at 64.
 */
export function searchTokens(value) {
  const normalized = normalizeForSearch(value)
  const terms = []
  const seen = new Set()
  const push = (term) => {
    if (term === '' || seen.has(term)) return
    seen.add(term)
    terms.push(term)
  }
  const pushLatin = (word) => {
    if (word.length === 1 && !/[0-9]/.test(word)) return
    if (STOP_WORDS.has(word)) return
    push(word)
    // "Unit12" and "Unit 12" are the same course label to a reader, but not
    // to a substring search. Index both the joined form and its parts so a
    // space or hyphen typed by the user cannot hide a file name.
    for (const part of word.split(/[-_]+/)) {
      if (part !== word) pushLatin(part)
    }
    const letterDigit = /^([a-z]+)([0-9]+)$/.exec(word)
    if (letterDigit !== null) {
      push(letterDigit[1])
      push(letterDigit[2])
    }
    const digitLetter = /^([0-9]+)([a-z]+)$/.exec(word)
    if (digitLetter !== null) {
      push(digitLetter[1])
      push(digitLetter[2])
    }
    // A run-together label can contain several letter/digit groups, such as
    // "Physics2unit12". Split every boundary, not just the last one, so the
    // path "Physics 2/Unit 12" still matches.
    if (/^[a-z0-9]+$/.test(word)) {
      const parts = word.match(/[a-z]+|[0-9]+/g) ?? []
      if (parts.length > 1 && parts.length <= 16) {
        for (const part of parts) {
          if (part !== word) pushLatin(part)
        }
      }
    }
  }
  for (const word of normalized.match(/[a-z0-9][a-z0-9._+-]*/g) ?? []) pushLatin(word)
  for (const run of normalized.match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/g) ?? []) {
    if (run.length === 1) {
      push(run)
      continue
    }
    for (let index = 0; index + 1 < run.length; index += 1) {
      const bigram = run.slice(index, index + 2)
      if (CJK_STOP_BIGRAMS.has(bigram)) continue
      push(bigram)
    }
  }
  return terms.slice(0, 64)
}

function occurrences(haystack, needle, cap) {
  if (needle === '') return 0
  let count = 0
  let index = 0
  while (count < cap) {
    const found = haystack.indexOf(needle, index)
    if (found < 0) break
    count += 1
    index = found + needle.length
  }
  return count
}

/** How strongly one file's extracted text matches the query terms. */
export function scoreContent(text, tokens) {
  if (typeof text !== 'string' || text === '') return 0
  const haystack = normalizeForSearch(text)
  let score = 0
  for (const token of tokens) {
    const hits = occurrences(haystack, token, 40)
    if (hits === 0) continue
    score += Math.min(hits, 30) * (token.length > 1 ? 1 : 0.5)
  }
  return score
}

/** A path match is a strong signal, so it outranks a single body hit. */
export function scorePath(relativePath, tokens) {
  const haystack = normalizeForSearch(String(relativePath).replace(/[\\/]+/g, ' '))
  let score = 0
  let matched = 0
  for (const token of tokens) {
    const hits = occurrences(haystack, token, 8)
    if (hits === 0) continue
    matched += 1
    score += hits * 3
  }
  if (matched >= 2) score += matched
  return score
}

/** Collapse control characters that would confuse either the model or the UI. */
export function sanitizeExtractedText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
}

/** Decode the five predefined XML entities plus numeric references. */
export function decodeXmlEntities(value) {
  return String(value ?? '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, number) => String.fromCodePoint(Number(number)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function headingPrefix(style) {
  const match = /^Heading(\d)$/i.exec(style)
  if (match !== null) return `${'#'.repeat(Math.min(6, Math.max(1, Number(match[1]))))} `
  if (/^(Title|Subtitle)$/i.test(style)) return '# '
  return ''
}

/**
 * Extract readable text from `word/document.xml`.
 * Paragraph boundaries are kept; Word headings become Markdown headings so the
 * model sees the outline the teacher wrote.
 */
export function extractDocxText(xml) {
  const paragraphs = String(xml ?? '').match(/<w:p\b[\s\S]*?<\/w:p>/g) ?? []
  const lines = []
  for (const paragraph of paragraphs) {
    const style = /<w:pStyle\b[^>]*\bw:val="([^"]+)"/.exec(paragraph)?.[1] ?? ''
    let text = ''
    const token = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>/g
    let match
    while ((match = token.exec(paragraph)) !== null) {
      if (match[1] !== undefined) text += decodeXmlEntities(match[1])
      else if (match[0].startsWith('<w:tab')) text += ' '
      else text += '\n'
    }
    const trimmed = text.split('\n').map(line => line.trim()).filter(Boolean).join('\n')
    if (trimmed === '') continue
    lines.push(`${headingPrefix(style)}${trimmed}`)
  }
  return sanitizeExtractedText(lines.join('\n'))
}

/** Extract readable text from one `ppt/slides/slideN.xml`. */
export function extractPptxSlideText(xml) {
  const value = String(xml ?? '')
  const paragraphs = value.split(/<\/a:p>/)
  const lines = []
  for (const paragraph of paragraphs) {
    let text = ''
    const token = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>/g
    let match
    while ((match = token.exec(paragraph)) !== null) {
      if (match[1] !== undefined) text += decodeXmlEntities(match[1])
      else text += '\n'
    }
    const trimmed = text.split('\n').map(line => line.trim()).filter(Boolean).join(' ')
    if (trimmed !== '') lines.push(trimmed)
  }
  return sanitizeExtractedText(lines.join('\n'))
}

/** Break a long body into paragraph-sized chunks for passage scoring. */
export function paragraphChunks(text, maxChars = 1400) {
  const paragraphs = sanitizeExtractedText(text).split(/\n{2,}|\n(?=#)/)
  const chunks = []
  let current = ''
  for (const paragraph of paragraphs) {
    if (paragraph === '') continue
    if (current !== '' && current.length + paragraph.length + 1 > maxChars) {
      chunks.push(current)
      current = paragraph
      continue
    }
    current = current === '' ? paragraph : `${current}\n${paragraph}`
  }
  if (current !== '') chunks.push(current)
  return chunks
}

/**
 * Take a window around the best query match so one huge page cannot crowd the
 * other sources out of the prompt.
 */
export function excerptAround(text, tokens, maxChars = 1800) {
  const value = sanitizeExtractedText(text)
  if (value.length <= maxChars) return value
  const haystack = normalizeForSearch(value)
  let best = -1
  let bestScore = 0
  for (const token of tokens) {
    const found = haystack.indexOf(token)
    if (found < 0) continue
    const density = occurrences(haystack, token, 40)
    if (density > bestScore) {
      bestScore = density
      best = found
    }
  }
  if (best < 0) return `${value.slice(0, maxChars - 1)}…`
  // Reserve both ellipses inside the caller's budget. Expanding to nearby
  // paragraph breaks can otherwise consume another page's entire allowance.
  const window = Math.max(1, maxChars - 2)
  const half = Math.floor(window / 2)
  let start = Math.max(0, best - half)
  const end = Math.min(value.length, start + window)
  start = Math.max(0, end - window)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < value.length ? '…' : ''
  return `${prefix}${value.slice(start, end).trim()}${suffix}`
}

/** Whether a CJK string is present; used only for display decisions. */
export function containsCjk(value) {
  return CJK.test(String(value ?? ''))
}
