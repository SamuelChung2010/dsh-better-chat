/**
 * Text extraction for the knowledge base: PDF text layers, DOCX paragraphs and
 * PPTX slide order. Fixtures are generated here, never copied from real course
 * material.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { deflateSync } from 'node:zlib'
import { extractPdfText, PdfTextError } from '../lib/knowledge-pdf.js'
import { extractKnowledgeFile, scanKnowledgeFiles } from '../lib/knowledge-files.js'
import { buildZip } from './support/export-fixture.js'

function pdfObject(number, body) {
  return `${number} 0 obj\n${body}\nendobj\n`
}

function buildPdf({ pages, encrypt = false }) {
  const objects = []
  const kids = pages.map((_, index) => `${3 + index * 2} 0 R`).join(' ')
  objects.push(pdfObject(1, '<< /Type /Catalog /Pages 2 0 R >>'))
  objects.push(pdfObject(2, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`))
  const font = 3 + pages.length * 2
  pages.forEach((page, index) => {
    const pageNumber = 3 + index * 2
    const content = pageNumber + 1
    objects.push(pdfObject(pageNumber, `<< /Type /Page /Parent 2 0 R /Contents ${content} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`))
    const stream = page
    objects.push(pdfObject(content, `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`))
  })
  objects.push(pdfObject(font, `<< /Type /Font /Subtype /Type0 /BaseFont /Test /ToUnicode ${font + 1} 0 R >>`))
  const cmap = [
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
    '/CMapName /Test def',
    '1 begincodespacerange <0000> <FFFF> endcodespacerange',
    '3 beginbfchar <0001> <7535> <0002> <78C1> <0003> <611F> endbfchar',
    'endcmap end end',
  ].join('\n')
  objects.push(pdfObject(font + 1, `<< /Length ${Buffer.byteLength(cmap, 'latin1')} >>\nstream\n${cmap}\nendstream`))
  if (encrypt) objects.push(pdfObject(font + 2, '<< /Filter /Standard /V 2 /R 3 >>'))
  const header = '%PDF-1.4\n'
  const trailer = encrypt
    ? `trailer\n<< /Root 1 0 R /Encrypt ${font + 2} 0 R >>\n%%EOF\n`
    : 'trailer\n<< /Root 1 0 R >>\n%%EOF\n'
  return Buffer.from(header + objects.join('') + trailer, 'latin1')
}

test('reads CID/ToUnicode text from a PDF, page by page', () => {
  const pdf = buildPdf({
    pages: [
      'BT /F1 12 Tf 72 720 Td <00010002> Tj ET',
      'BT /F1 12 Tf 72 720 Td <00010002> Tj <0003> Tj ET',
    ],
  })
  const result = extractPdfText(pdf)
  assert.equal(result.pages.length, 2)
  assert.equal(result.pages[0].page, 1)
  assert.equal(result.pages[0].text, '电磁')
  assert.equal(result.pages[1].page, 2)
  assert.match(result.pages[1].text, /电磁感/)
})

test('reads the text layer of a simple-font PDF', () => {
  const stream = 'BT /F1 12 Tf 72 720 Td (Faraday law) Tj ET'
  const pdf = Buffer.from([
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Length ${stream.length} >>\nstream\n${stream}\nendstream endobj`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    'trailer << /Root 1 0 R >>',
    '%%EOF',
  ].join('\n'), 'latin1')
  const result = extractPdfText(pdf)
  assert.equal(result.pages.length, 1)
  assert.match(result.pages[0].text, /Faraday law/)
})

test('PDF page counts include image-only pages and reject inconsistent page trees', () => {
  const pdf = buildPdf({ pages: ['BT /F1 12 Tf <0001> Tj ET', 'q /Image1 Do Q'] })
  const result = extractPdfText(pdf)
  assert.equal(result.pageCount, 2)
  assert.deepEqual(result.pages.map(page => page.page), [1])
  const damaged = Buffer.from(pdf.toString('latin1').replace('/Count 2', '/Count 3'), 'latin1')
  assert.equal(extractPdfText(damaged).pageCount, null)
})

test('reads a FlateDecode stream that follows a CRLF line ending', () => {
  const content = 'BT /F1 12 Tf 72 720 Td (CRLF text layer) Tj ET'
  const compressed = deflateSync(Buffer.from(content, 'latin1'))
  const before = Buffer.from([
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj',
    `4 0 obj << /Filter /FlateDecode /Length ${compressed.length} >>\r\nstream\r\n`,
  ].join('\n'), 'latin1')
  const after = Buffer.from([
    '\r\nendstream endobj',
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    'trailer << /Root 1 0 R >>',
    '%%EOF',
  ].join('\n'), 'latin1')
  const result = extractPdfText(Buffer.concat([before, compressed, after]))
  assert.equal(result.pages.length, 1)
  assert.match(result.pages[0].text, /CRLF text layer/)
})

test('refuses an encrypted PDF instead of guessing its text', () => {
  const pdf = buildPdf({ pages: ['BT /F1 12 Tf (secret) Tj ET'], encrypt: true })
  assert.throws(() => extractPdfText(pdf), error => error instanceof PdfTextError && error.code === 'ENCRYPTED')
})

test('rejects a file without a PDF header', () => {
  assert.throws(
    () => extractPdfText(Buffer.from('not a pdf at all')),
    error => error instanceof PdfTextError && error.code === 'NOT_PDF',
  )
})

test('reads a page tree kept inside a compressed object stream', () => {
  const content = 'BT /F1 12 Tf (Compressed objects) Tj ET'
  const entries = [
    [1, '<< /Type /Catalog /Pages 2 0 R >>'],
    [2, '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'],
    [3, '<< /Type /Page /Parent 2 0 R /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>'],
    [5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
  ]
  let offset = 0
  const header = entries.map(([number, text]) => {
    const pair = `${number} ${offset}`
    offset += text.length + 1
    return pair
  }).join(' ')
  const body = entries.map(([, text]) => text).join('\n')
  const first = header.length + 1
  const compressed = deflateSync(Buffer.from(`${header}\n${body}`, 'latin1'))
  const pdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n', 'latin1'),
    Buffer.from(
      `10 0 obj\n<< /Type /ObjStm /N ${entries.length} /First ${first} /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
      'latin1',
    ),
    compressed,
    Buffer.from(
      `\nendstream\nendobj\n4 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`,
      'latin1',
    ),
  ])
  const result = extractPdfText(pdf)
  assert.equal(result.pages.length, 1)
  assert.match(result.pages[0].text, /Compressed objects/)
})

test('extracts DOCX headings and paragraphs and PPTX slides in numeric order', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-kb-extract-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))

  const documentXml = [
    '<w:document><w:body>',
    '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Unit 13</w:t></w:r></w:p>',
    '<w:p><w:r><w:t>Electromagnetic</w:t></w:r><w:r><w:t xml:space="preserve"> induction &amp; flux</w:t></w:r></w:p>',
    '</w:body></w:document>',
  ].join('')
  await fs.writeFile(
    path.join(root, 'Unit 13 Notes.docx'),
    buildZip([{ name: 'word/document.xml', data: documentXml }]),
  )
  const slide = text => `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`
  await fs.writeFile(
    path.join(root, 'Unit 13 Deck.pptx'),
    buildZip([
      { name: 'ppt/slides/slide10.xml', data: slide('Slide ten') },
      { name: 'ppt/slides/slide2.xml', data: slide('Slide two') },
      { name: 'ppt/slides/slide1.xml', data: slide('Slide one') },
    ]),
  )
  const scan = await scanKnowledgeFiles(root)
  const docx = scan.files.find(file => file.extension === 'docx')
  const pptx = scan.files.find(file => file.extension === 'pptx')
  const docxText = await extractKnowledgeFile(root, docx)
  assert.equal(docxText.format, 'docx')
  assert.match(docxText.text, /^# Unit 13/)
  assert.match(docxText.text, /Electromagnetic induction & flux/)
  assert.equal(docxText.units.length, 1)
  assert.equal(docxText.units[0].page, null)

  const pptxText = await extractKnowledgeFile(root, pptx)
  assert.equal(pptxText.format, 'pptx')
  assert.deepEqual(pptxText.units.map(unit => unit.page), [1, 2, 10])
  assert.equal(pptxText.units[0].kind, 'slide')
  assert.match(pptxText.units[1].text, /Slide two/)
})

test('marks an image-only PDF as unreadable instead of silently empty', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-kb-no-text-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.writeFile(path.join(root, 'scan.pdf'), buildPdf({ pages: [''] }))
  const scan = await scanKnowledgeFiles(root)
  const result = await extractKnowledgeFile(root, scan.files[0])
  assert.equal(result.text, '')
  assert.equal(result.units.length, 0)
  assert.equal(result.unreadable, 'NO_TEXT')
})

test('reports a damaged DOCX as unreadable instead of throwing', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-kb-damaged-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  await fs.writeFile(path.join(root, 'broken.docx'), Buffer.from('not a zip'))
  const scan = await scanKnowledgeFiles(root)
  const result = await extractKnowledgeFile(root, scan.files[0])
  assert.equal(result.text, '')
  assert.equal(result.units.length, 0)
  assert.equal(typeof result.unreadable, 'string')
})
