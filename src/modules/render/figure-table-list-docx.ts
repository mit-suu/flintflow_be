/**
 * Danh mục hình / danh mục bảng trong bản in (Table of Figures, Table of Tables…): dựng lại từ các dòng tên hình / tên bảng thật của
 * tài liệu đang xuất, mỗi dòng bấm tới đúng tên hình / tên bảng (bookmark) và có số trang là trường `PAGEREF`.
 *
 * Số trang phải ghi sẵn trong kết quả của trường: Word không tự tính `PAGEREF` khi mở file (Protected View, người dùng không cập nhật
 * trường) — kết quả rỗng ⇒ dòng không có số. Không nhờ Word cập nhật mọi trường lúc mở (`updateFields` / `w:dirty`): mục lục của file
 * Google Docs bị dựng lại thành "No table of contents entries found". Số trang lấy từ một lượt dàn trang LibreOffice
 * (`figure-table-list-pages.ts`): `markListEntriesForPaging` → PDF → `listPagesFromText` → `fillListPages`. Word in / xuất PDF thì tự
 * tính lại `PAGEREF` theo trang của chính nó.
 *
 * Vì sao không giữ danh sách của file gốc: danh sách đó là chữ tĩnh — file xuất từ Google Docs có link trỏ vào bookmark không tồn tại
 * (`_heading=`, `bookmark=id.…`), số trang ghi cứng, và thiếu hình / bảng thêm về sau (Report 3: 85 hình, danh sách chỉ có 7). Tên
 * hình / tên bảng thì giữ nguyên chữ của tài liệu (số do người viết đánh). Danh mục là trường Word (`TOC \c` …) thì để nguyên cho Word.
 */

import { hasAncestor, isW, maxWId, wAll, wAttr, wEl, wKid, wText } from "../docx-ooxml/xml.js"
import { figureTableListKind, type FigureTableListKind } from "../../shared/utils/figure-table-lists.js"

/** `Figure 1 - …`, `Figure 01: …`, `Hình 2.1 – …`, `Table 3. …`, `Bảng 4 - …` — nhãn + số + dấu ngăn + tên. */
const CAPTION_RE: Record<FigureTableListKind, RegExp> = {
  figure: /^(figure|fig\.|hình)\s*\d+(?:[.-]\d+)*\s*[-–—:.]\s*\S/i,
  table: /^(table|bảng)\s*\d+(?:[.-]\d+)*\s*[-–—:.]\s*\S/i
}
/** Tên hình / tên bảng là một dòng ngắn; đoạn văn dài bắt đầu bằng "Table 1 - …" không phải tên bảng. */
const CAPTION_MAX_LENGTH = 150
/** Bề rộng chữ của trang A4 lề 2,54 cm (twip) — vị trí tab phải có dấu chấm dẫn khi file không có dòng mẫu. */
const DEFAULT_RIGHT_TAB = "9016"
const BOOKMARK_PREFIX = "_Ref_ff"

const textOf = (p: Element): string => wAll(p, "t").map((t) => t.textContent ?? "").join("").normalize("NFC")
const instructionsOf = (p: Element): string =>
  [...wAll(p, "instrText").map((t) => t.textContent ?? ""), ...wAll(p, "fldSimple").map((f) => wAttr(f, "instr") ?? "")].join(" ")
const styleOf = (p: Element): string => wAttr(wKid(wKid(p, "pPr") ?? p, "pStyle"), "val") ?? ""

/** Đoạn trong khối mục lục (`sdt` chứa trường TOC) — dòng mục lục nhắc "Table of Figures" không phải heading của danh mục. */
const inTableOfContents = (p: Element): boolean => {
  for (let x = p.parentNode; x; x = x.parentNode) if (isW(x, "sdt") && /\bTOC\b/.test(instructionsOf(x as Element))) return true
  return false
}
const isTocLine = (p: Element): boolean =>
  /^toc\s*\d|^tableoffigures$/i.test(styleOf(p)) || wAll(p, "hyperlink").some((h) => /^_Toc/.test(wAttr(h, "anchor") ?? ""))

const kindOfText = (raw: string): FigureTableListKind | null => {
  const text = raw.replace(/\s+/g, " ").trim()
  if (!text || text.length > CAPTION_MAX_LENGTH) return null
  return CAPTION_RE.figure.test(text) ? "figure" : CAPTION_RE.table.test(text) ? "table" : null
}
const captionKind = (p: Element): FigureTableListKind | null => kindOfText(textOf(p))

/** Một dòng chữ của đoạn (ngắt bởi `w:br` / `w:cr` không phải ngắt trang) và run đầu tiên mang chữ của dòng. */
interface Line {
  text: string
  firstRun: Element | null
}
/** Đoạn chứa nhiều ảnh + tên hình ngăn bằng xuống dòng (file Google Docs) ⇒ mỗi dòng một tên. */
const linesOf = (p: Element): Line[] => {
  const lines: Line[] = [{ text: "", firstRun: null }]
  for (const r of wAll(p, "r")) {
    for (const el of Array.from(r.childNodes)) {
      if (!isW(el)) continue
      const current = lines[lines.length - 1]
      if (el.localName === "t") {
        const text = el.textContent ?? ""
        if (text && !current.firstRun) current.firstRun = r
        current.text += text
      } else if (el.localName === "tab") current.text += " "
      else if ((el.localName === "br" && wAttr(el, "type") !== "page") || el.localName === "cr") lines.push({ text: "", firstRun: null })
    }
  }
  return lines.map((l) => ({ text: l.text.normalize("NFC").replace(/\s+/g, " ").trim(), firstRun: l.firstRun })).filter((l) => l.text)
}

const isBlank = (p: Element): boolean =>
  !textOf(p).trim() && !wAll(p, "drawing").length && !wAll(p, "pict").length && !wAll(p, "sectPr").length &&
  !wAll(p, "br").some((b) => wAttr(b, "type") === "page")

interface ListSlot {
  kind: FigureTableListKind
  heading: Element
  /** Dòng của danh sách hiện có (link / chữ dạng tên hình) — bị thay. */
  entries: Element[]
}

/** Heading danh mục + các dòng ngay sau nó (bỏ qua đoạn trống, dừng ở đoạn đầu tiên không phải dòng danh mục). */
const listSlots = (paragraphs: readonly Element[]): ListSlot[] => {
  const slots: ListSlot[] = []
  for (const p of paragraphs) {
    if (wAll(p, "hyperlink").length || isTocLine(p)) continue
    const kind = figureTableListKind(textOf(p))
    if (!kind) continue
    const entries: Element[] = []
    let fieldList = false
    for (let n = p.nextSibling; n; n = n.nextSibling) {
      if (n.nodeType !== 1) continue
      if (!isW(n, "p")) break
      if (/\bTOC\b/.test(instructionsOf(n))) {
        fieldList = true
        break
      }
      if (wAll(n, "hyperlink").length || captionKind(n) === kind) entries.push(n)
      else if (!isBlank(n)) break
    }
    // Danh mục là trường Word: Word tự dựng lại, không đụng
    if (!fieldList) slots.push({ kind, heading: p, entries })
  }
  return slots
}

/** Số trang cuối dòng của danh sách cũ ứng với tên này (cache của PAGEREF tới khi Word tính lại); không khớp ⇒ rỗng. */
const oldPageOf = (entries: readonly Element[], caption: string): string => {
  const key = caption.replace(/\s+/g, " ").trim()
  for (const e of entries) {
    const m = /^(.*?)(\d+)$/.exec(textOf(e).replace(/\s+/g, " ").trim())
    if (m && m[1].trim() === key) return m[2]
  }
  return ""
}

const rightTabOf = (pPr: Element): boolean => wAll(pPr, "tab").some((t) => wAttr(t, "val") === "right")

/** Đoạn mẫu của dòng danh mục: `pPr` của dòng cũ đầu tiên (giữ thụt lề / tab chấm dẫn của file); không có ⇒ tab phải chấm dẫn. */
const entryProperties = (xml: Document, sample: Element | undefined): { pPr: Element; rPr: Element | null } => {
  const samplePPr = sample ? wKid(sample, "pPr") : undefined
  const pPr = samplePPr ? (samplePPr.cloneNode(true) as Element) : wEl(xml, "pPr")
  for (const pr of wAll(pPr, "sectPr")) pr.parentNode?.removeChild(pr)
  if (!rightTabOf(pPr)) {
    let tabs = wKid(pPr, "tabs")
    if (!tabs) {
      tabs = wEl(xml, "tabs")
      const after = wKid(pPr, "pStyle") ?? wKid(pPr, "keepNext") ?? null
      pPr.insertBefore(tabs, after ? after.nextSibling : pPr.firstChild)
    }
    tabs.appendChild(wEl(xml, "tab", { val: "right", leader: "dot", pos: DEFAULT_RIGHT_TAB }))
  }
  const firstRun = sample ? wAll(sample, "r").find((r) => wAll(r, "t").length) : undefined
  const rPr = firstRun ? wKid(firstRun, "rPr") : undefined
  return { pPr, rPr: rPr ? (rPr.cloneNode(true) as Element) : null }
}

const run = (xml: Document, rPr: Element | null, child: Element): Element => {
  const r = wEl(xml, "r")
  if (rPr) r.appendChild(rPr.cloneNode(true))
  r.appendChild(child)
  return r
}

const entryParagraph = (xml: Document, props: { pPr: Element; rPr: Element | null }, caption: string, bookmark: string, page: string): Element => {
  const p = wEl(xml, "p")
  p.appendChild(props.pPr.cloneNode(true))
  const link = wEl(xml, "hyperlink", { anchor: bookmark, history: "1" })
  link.appendChild(run(xml, props.rPr, wText(xml, "t", caption)))
  link.appendChild(run(xml, props.rPr, wEl(xml, "tab")))
  link.appendChild(run(xml, props.rPr, wEl(xml, "fldChar", { fldCharType: "begin" })))
  const instr = wEl(xml, "instrText")
  instr.setAttribute("xml:space", "preserve")
  instr.appendChild(xml.createTextNode(` PAGEREF ${bookmark} \\h `))
  link.appendChild(run(xml, props.rPr, instr))
  link.appendChild(run(xml, props.rPr, wEl(xml, "fldChar", { fldCharType: "separate" })))
  link.appendChild(run(xml, props.rPr, wText(xml, "t", page)))
  link.appendChild(run(xml, props.rPr, wEl(xml, "fldChar", { fldCharType: "end" })))
  p.appendChild(link)
  return p
}

/**
 * Dựng lại mọi danh mục hình / bảng (heading theo `figureTableListKind`) của thân tài liệu. Trả số danh mục đã dựng. Số trang tạm là số
 * của dòng cũ cùng tên (nếu có) — `fillListPages` ghi số thật sau.
 */
export const refreshFigureTableLists = (xml: Document): number => {
  const body = wKid(xml.documentElement, "body")
  if (!body) return 0
  const paragraphs = wAll(body, "p").filter((p) => !hasAncestor(p, "tc", body) && !inTableOfContents(p))
  const slots = listSlots(paragraphs)
  if (!slots.length) return 0
  const listLines = new Set(slots.flatMap((s) => [s.heading, ...s.entries]))
  const captions = paragraphs.flatMap((p) => {
    if (listLines.has(p) || isTocLine(p)) return []
    return linesOf(p).flatMap((line) => {
      const kind = kindOfText(line.text)
      return kind && line.firstRun ? [{ run: line.firstRun, kind, text: line.text }] : []
    })
  })
  const names = new Set(wAll(xml, "bookmarkStart").map((b) => wAttr(b, "name") ?? ""))
  let nextId = maxWId(xml, ["bookmarkStart", "bookmarkEnd"]) + 1
  const bookmarkOf = new Map<Element, string>()
  const counters: Record<FigureTableListKind, number> = { figure: 0, table: 0 }
  /** Bookmark điểm ngay trước run đầu của tên hình / tên bảng — đích của link và của `PAGEREF`. */
  const ensureBookmark = (firstRun: Element, kind: FigureTableListKind): string => {
    const existing = bookmarkOf.get(firstRun)
    if (existing) return existing
    const n = ++counters[kind]
    let name = `${BOOKMARK_PREFIX}_${kind}_${n}`
    for (let i = 2; names.has(name); i++) name = `${BOOKMARK_PREFIX}_${kind}_${n}_${i}`
    names.add(name)
    const id = String(nextId++)
    firstRun.parentNode!.insertBefore(wEl(xml, "bookmarkStart", { id, name }), firstRun)
    firstRun.parentNode!.insertBefore(wEl(xml, "bookmarkEnd", { id }), firstRun)
    bookmarkOf.set(firstRun, name)
    return name
  }

  let refreshed = 0
  for (const slot of slots) {
    const own = captions.filter((c) => c.kind === slot.kind)
    // Tài liệu không có tên hình / tên bảng nào ⇒ không có gì để dựng, giữ nguyên
    if (!own.length) continue
    const props = entryProperties(xml, slot.entries[0])
    const lines = own.map((c) => entryParagraph(xml, props, c.text, ensureBookmark(c.run, c.kind), oldPageOf(slot.entries, c.text)))
    const lastOld = slot.entries[slot.entries.length - 1]
    const anchor = lastOld ? lastOld.nextSibling : slot.heading.nextSibling
    for (const line of lines) slot.heading.parentNode!.insertBefore(line, anchor)
    for (const old of slot.entries) {
      // Dòng cũ mang ngắt section (`w:sectPr` trong pPr — trang danh mục là section riêng): ngắt ở lại. Dòng cuối ⇒ chuyển sang dòng
      // mới cuối; dòng giữa ⇒ còn đoạn rỗng chỉ mang ngắt đó
      const sectPr = wKid(wKid(old, "pPr") ?? old, "sectPr")
      if (sectPr && old === lastOld) wKid(lines[lines.length - 1], "pPr")!.appendChild(sectPr)
      else if (sectPr) {
        const holder = wEl(xml, "p")
        const pPr = wEl(xml, "pPr")
        pPr.appendChild(sectPr)
        holder.appendChild(pPr)
        old.parentNode!.insertBefore(holder, old)
      }
      old.parentNode?.removeChild(old)
    }
    refreshed++
  }
  return refreshed
}

const LIST_ANCHOR = /^_Ref_ff_(figure|table)_(\d+(?:_\d+)?)$/
/** Dòng danh mục do `refreshFigureTableLists` dựng: link tới bookmark `_Ref_ff_*` (số trang là `PAGEREF` bên trong link). */
const listLinks = (xml: Document): Element[] => wAll(xml, "hyperlink").filter((h) => LIST_ANCHOR.test(wAttr(h, "anchor") ?? ""))

export const hasFigureTableListEntries = (xml: Document): boolean => listLinks(xml).length > 0

/** Dấu của dòng trong bản dàn trang: chỉ chữ + số (không bị PDF tách), tên bookmark gỡ được từ dấu. */
const pageMarker = (anchor: string): string => `FFQ${anchor.slice(BOOKMARK_PREFIX.length + 1).replace(/_/g, "x")}Q`
const MARKER_RE = /FFQ((?:figure|table)x\d+(?:x\d+)?)Q\s*(\d+|[ivxlcdm]+)(?=\s|$)/gi

/**
 * Bản sao chỉ dùng để dàn trang: chèn dấu chữ 1pt ngay trước tab của mỗi dòng ⇒ trong PDF dấu đứng sát số trang `PAGEREF` mà
 * LibreOffice vừa tính (đúng kiểu số trang của section). Chữ 1pt không làm dòng xuống hàng ⇒ không đổi dàn trang.
 */
export const markListEntriesForPaging = (xml: Document): number => {
  let marked = 0
  for (const link of listLinks(xml)) {
    const tabRun = wAll(link, "r").find((r) => wKid(r, "tab"))
    if (!tabRun) continue
    const rPr = wEl(xml, "rPr")
    rPr.appendChild(wEl(xml, "sz", { val: "2" }))
    rPr.appendChild(wEl(xml, "szCs", { val: "2" }))
    const r = wEl(xml, "r")
    r.appendChild(rPr)
    r.appendChild(wText(xml, "t", pageMarker(wAttr(link, "anchor")!)))
    link.insertBefore(r, tabRun)
    marked++
  }
  return marked
}

/** Số trang theo bookmark, đọc từ chữ từng trang PDF của bản đã đánh dấu. */
export const listPagesFromText = (pages: readonly string[]): Map<string, string> => {
  const found = new Map<string, string>()
  for (const text of pages) {
    for (const m of text.matchAll(MARKER_RE)) found.set(`${BOOKMARK_PREFIX}_${m[1].toLowerCase().replace(/x/g, "_")}`, m[2])
  }
  return found
}

/** Ghi số trang vào kết quả `PAGEREF` của từng dòng (giữ nguyên trường). Trả số dòng đã ghi. */
export const fillListPages = (xml: Document, pages: ReadonlyMap<string, string>): number => {
  let filled = 0
  for (const link of listLinks(xml)) {
    const page = pages.get(wAttr(link, "anchor")!)
    if (!page) continue
    let inResult = false
    let result: Element | undefined
    for (const r of wAll(link, "r")) {
      const type = wAttr(wKid(r, "fldChar"), "fldCharType")
      if (type === "separate") inResult = true
      else if (type === "end") break
      else if (inResult && !result) result = wKid(r, "t")
    }
    if (!result) continue
    result.textContent = page
    filled++
  }
  return filled
}

/** Dòng danh mục chưa có số trang nào (lượt dàn trang không chạy được) — bên cache file không nên giữ bản này. */
export const listPagesAllMissing = (xml: Document): boolean => {
  const links = listLinks(xml)
  return links.length > 0 && links.every((link) => {
    const runs = wAll(link, "r")
    const sep = runs.findIndex((r) => wAttr(wKid(r, "fldChar"), "fldCharType") === "separate")
    return !(sep >= 0 && runs[sep + 1] && wAll(runs[sep + 1], "t").some((t) => (t.textContent ?? "").trim()))
  })
}
