/**
 * figure-numbering.ts — tên hình đánh số khi xuất Word/PDF, dùng chung cho hai writer (`docx-writer.ts` mẫu chuẩn,
 * `template-docx-writer.ts` file khách / mẫu tổ chức).
 *
 * Định dạng theo Report 3 của nhóm: `Figure NN - <tên đầy đủ>` (EN) / `Hình NN - <tên đầy đủ>` (VI), ngay dưới ảnh, căn giữa,
 * đậm, màu #2E75B5. Số là trường `SEQ Figure` (Word đánh lại khi F9) kèm sẵn kết quả để LibreOffice / Gotenberg không cần cập
 * nhật trường. Style `Caption` (không phải Heading 5 như Report 3): upload lại file FlintFlow không biến dòng tên hình thành mục.
 * Table of Figures là `TOC \h \z \c "Figure"` kèm bản cache.
 * Số đánh ở writer theo thứ tự xuất, renderer chỉ đưa tên đầy đủ không số (app hiện tên hình không số).
 */

import { isW, wAll, wAttr, wEl, wKid, wKids, wText } from "../docx-ooxml/xml.js"
import { isVietnamese } from "./labels.js"

/** Định danh trường SEQ — cố định "Figure" ở mọi ngôn ngữ để `TOC \c "Figure"` gom đúng. */
export const FIGURE_SEQ_ID = "Figure"
/** `\# "00"`: Word cập nhật vẫn ra hai chữ số (`01`), từ 100 tự ba chữ số. */
export const FIGURE_SEQ_INSTR = `SEQ ${FIGURE_SEQ_ID} \\# "00"`
export const TABLE_OF_FIGURES_INSTR = `TOC \\h \\z \\c "${FIGURE_SEQ_ID}"`
export const FIGURE_CAPTION_COLOR = "2E75B5"
/** Cỡ chữ dòng tên hình (nửa point) — như Heading 5 của Report 3. */
export const FIGURE_CAPTION_SIZE = 24

export const figureLabel = (language: string | undefined): string => (isVietnamese(language) ? "Hình" : "Figure")
export const tableOfFiguresTitle = (language: string | undefined): string => (isVietnamese(language) ? "Danh mục hình" : "Table of Figures")
export const figureNumber = (n: number): string => String(n).padStart(2, "0")
/** `Figure 03 - Context Diagram` — dòng tên hình đầy đủ (cũng là chữ của dòng trong Table of Figures). */
export const figureCaptionText = (n: number, title: string, language: string | undefined): string =>
  `${figureLabel(language)} ${figureNumber(n)} - ${title}`

// ─── OOXML (writer giữ file khách) ───────────────────────────────

const SEQ_FIGURE = /^\s*SEQ\s+Figure\b/i
const FIGURE_LIST_FIELD = /\bTOC\b.*\\[ac]\s/i
const TOC_FIELD = /\bTOC\b/i

const textOf = (p: Element): string => wAll(p, "t").map((t) => t.textContent ?? "").join("")
const instructionsOf = (p: Element): string[] => [
  wAll(p, "instrText").map((t) => t.textContent ?? "").join(""),
  ...wAll(p, "fldSimple").map((f) => wAttr(f, "instr") ?? "")
]

/** Style đoạn có tên `caption` của file (styleId bị bản địa hoá nên tìm theo tên). */
const captionStyleId = (styles: Document | null): string | null =>
  (styles ? wAll(styles, "style") : []).map((s) => (wAttr(s, "type") === "paragraph" && /^caption$/i.test(wAttr(wKid(s, "name"), "val") ?? "") ? wAttr(s, "styleId") : null)).find(Boolean) ?? null

const captionRun = (xml: Document, text: string): Element => {
  const r = wEl(xml, "r")
  const rPr = wEl(xml, "rPr")
  rPr.appendChild(wEl(xml, "b"))
  rPr.appendChild(wEl(xml, "i", { val: "0" }))
  rPr.appendChild(wEl(xml, "color", { val: FIGURE_CAPTION_COLOR }))
  rPr.appendChild(wEl(xml, "sz", { val: String(FIGURE_CAPTION_SIZE) }))
  r.appendChild(rPr)
  r.appendChild(wText(xml, "t", text))
  return r
}

/**
 * Đoạn tên hình FlintFlow trong file khách: `<nhãn> ` + trường `SEQ Figure` (số tạm, `numberFigureCaptions` ghi số thật theo thứ
 * tự tài liệu) + ` - <tên>`. Style `caption` của file nếu có, cộng định dạng trực tiếp để nhìn như Report 3 ở mọi file.
 */
export const figureCaptionParagraph = (xml: Document, title: string, language: string | undefined, styles: Document | null): Element => {
  const p = wEl(xml, "p")
  const pPr = wEl(xml, "pPr")
  const styleId = captionStyleId(styles)
  if (styleId) pPr.appendChild(wEl(xml, "pStyle", { val: styleId }))
  pPr.appendChild(wEl(xml, "spacing", { before: "0", after: "160" }))
  pPr.appendChild(wEl(xml, "jc", { val: "center" }))
  p.appendChild(pPr)
  p.appendChild(captionRun(xml, `${figureLabel(language)} `))
  const field = wEl(xml, "fldSimple", { instr: FIGURE_SEQ_INSTR })
  field.appendChild(captionRun(xml, figureNumber(0)))
  p.appendChild(field)
  p.appendChild(captionRun(xml, ` - ${title}`))
  return p
}

/** Đoạn ảnh đi liền đoạn tên hình ngay sau nó (không tách trang giữa ảnh và tên). */
export const keepWithNext = (xml: Document, p: Element): void => {
  let pPr = wKid(p, "pPr")
  if (!pPr) {
    pPr = wEl(xml, "pPr")
    p.insertBefore(pPr, p.firstChild)
  }
  if (!wKid(pPr, "keepNext")) pPr.insertBefore(wEl(xml, "keepNext"), wKid(pPr, "pStyle")?.nextSibling ?? pPr.firstChild)
}

/**
 * Đánh số theo thứ tự tài liệu: mọi đoạn có trường `SEQ Figure` (của khách lẫn FlintFlow) đều đếm — đúng như Word tính khi F9 —
 * nhưng chỉ ghi số vào trường FlintFlow (`FIGURE_SEQ_INSTR`); tên hình của khách giữ nguyên chữ. Trả chữ từng dòng tên hình
 * (cache của Table of Figures) và số tên hình FlintFlow.
 */
export const numberFigureCaptions = (xml: Document): { entries: string[]; ours: number } => {
  const body = wKid(xml.documentElement, "body")
  if (!body) return { entries: [], ours: 0 }
  let n = 0
  let ours = 0
  const entries: string[] = []
  for (const p of wAll(body, "p")) {
    if (!instructionsOf(p).some((i) => SEQ_FIGURE.test(i))) continue
    n += 1
    for (const field of wAll(p, "fldSimple")) {
      if (wAttr(field, "instr") !== FIGURE_SEQ_INSTR) continue
      ours += 1
      const texts = wAll(field, "t")
      if (texts[0]) texts[0].textContent = figureNumber(n)
      for (const t of texts.slice(1)) t.textContent = ""
    }
    entries.push(textOf(p).trim())
  }
  return { entries, ours }
}

export const hasTableOfFigures = (xml: Document): boolean => wAll(xml, "p").some((p) => instructionsOf(p).some((i) => FIGURE_LIST_FIELD.test(i)))

/** Phần tử cấp body chứa mục lục (`TOC \o …`): khối `sdt` bao nó, hoặc đoạn kết thúc trường; không có mục lục ⇒ `null`. */
const tableOfContentsEnd = (body: Element): { start: Element; end: Element } | null => {
  const kids = wKids(body)
  const startIndex = kids.findIndex((k) => wAll(k, "p").concat(isW(k, "p") ? [k] : []).some((p) => instructionsOf(p).some((i) => TOC_FIELD.test(i) && !FIGURE_LIST_FIELD.test(i))))
  if (startIndex < 0) return null
  const start = kids[startIndex]
  if (isW(start, "sdt")) return { start, end: start }
  // Trường phức trải nhiều đoạn: đi tới fldChar end cân bằng với begin
  let depth = 0
  for (let i = startIndex; i < kids.length; i++) {
    for (const c of wAll(kids[i], "fldChar")) depth += wAttr(c, "fldCharType") === "begin" ? 1 : wAttr(c, "fldCharType") === "end" ? -1 : 0
    if (depth <= 0) return { start, end: kids[i] }
  }
  return { start, end: start }
}

/**
 * Chèn Table of Figures ngay sau mục lục của file khách (tiêu đề chép kiểu đoạn tiêu đề mục lục nếu có). File đã có danh mục hình,
 * không có mục lục, hoặc không có tên hình nào ⇒ không chèn. Trả `true` khi đã chèn (bên gọi yêu cầu Word cập nhật trường).
 */
export const insertTableOfFigures = (xml: Document, entries: readonly string[], language: string | undefined): boolean => {
  const body = wKid(xml.documentElement, "body")
  if (!body || !entries.length || hasTableOfFigures(xml)) return false
  const toc = tableOfContentsEnd(body)
  if (!toc) return false
  const before = toc.start.previousSibling
  const titleSample = isW(before, "p") && textOf(before).trim() && textOf(before).length <= 60 && !wAll(before, "fldChar").length ? before : null
  const title = titleSample ? (titleSample.cloneNode(true) as Element) : wEl(xml, "p")
  for (const r of wKids(title, "r").concat(wKids(title, "hyperlink"))) title.removeChild(r)
  for (const b of wAll(title, "bookmarkStart").concat(wAll(title, "bookmarkEnd"))) b.parentNode?.removeChild(b)
  const titleRun = wEl(xml, "r")
  if (!titleSample) {
    const rPr = wEl(xml, "rPr")
    rPr.appendChild(wEl(xml, "b"))
    titleRun.appendChild(rPr)
  }
  titleRun.appendChild(wText(xml, "t", tableOfFiguresTitle(language)))
  title.appendChild(titleRun)

  const fieldChar = (type: "begin" | "separate" | "end"): Element => {
    const r = wEl(xml, "r")
    r.appendChild(wEl(xml, "fldChar", { fldCharType: type, ...(type === "begin" ? { dirty: "true" } : {}) }))
    return r
  }
  const lines = entries.map((text, i) => {
    const p = wEl(xml, "p")
    if (i === 0) {
      p.appendChild(fieldChar("begin"))
      const r = wEl(xml, "r")
      const instr = wEl(xml, "instrText")
      instr.setAttribute("xml:space", "preserve")
      instr.appendChild(xml.createTextNode(` ${TABLE_OF_FIGURES_INSTR} `))
      r.appendChild(instr)
      p.appendChild(r)
      p.appendChild(fieldChar("separate"))
    }
    const r = wEl(xml, "r")
    r.appendChild(wText(xml, "t", text))
    p.appendChild(r)
    if (i === entries.length - 1) p.appendChild(fieldChar("end"))
    return p
  })
  const anchor = toc.end.nextSibling
  for (const node of [title, ...lines]) body.insertBefore(node, anchor)
  return true
}

