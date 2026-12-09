import { ApiError } from "../../shared/utils/api-error.js"
import { DocxPackage, MAIN_PART, readBlocks, writeStamp } from "../docx-ooxml/index.js"
import { NS, isW, wAll, wAttr, wEl, wKid, wKids, wText } from "../docx-ooxml/xml.js"
import { assignBlockIds, parseDocument } from "../import/parse.service.js"
import { projectCode } from "../project/project-code.js"
import { exportLineage, writeDocx } from "./docx-writer.js"
import type { Block, InlineRun, RenderedDocument, RenderedSection } from "./rendered-document.types.js"
import { isInstructionText } from "../../shared/utils/instruction-text.js"
import { TABLE_ENTITIES } from "../import/table-header-dictionary.js"
import { recordColumnOfHeader } from "../import/legacy-record.js"
import type { TableMapEntry } from "../import/template-profile.model.js"
import { isPlaceholderText } from "../import/template-markers.js"
import { requestFieldUpdate } from "../template-migration/ooxml-transplant.js"
import { SOURCE_GROUP } from "./layout-sections.js"
import { WRITER_TEXT, type DocumentLanguage } from "./labels.js"
import { figureCaptionParagraph, insertTableOfFigures, keepWithNext, numberFigureCaptions } from "./figure-numbering.js"
import { refreshFigureTableLists } from "./figure-table-list-docx.js"

const TEMPLATE_LAYOUT_UNAVAILABLE = "TEMPLATE_LAYOUT_UNAVAILABLE"

const unavailable = (reason: string): never => {
  throw new ApiError(422, "Không thể điền nội dung vào bố cục mẫu gốc.", TEMPLATE_LAYOUT_UNAVAILABLE, { reason })
}

/** Lý do kỹ thuật của lỗi điền mục (`meta.reason`), không chỉ câu thông báo chung cho người dùng. */
export const layoutFailureReason = (err: unknown): string => {
  const reason = err instanceof ApiError ? err.meta?.reason : undefined
  return typeof reason === "string" && reason ? reason : err instanceof Error ? err.message : String(err)
}

const isSlotFailure = (err: unknown): boolean => err instanceof ApiError && (err.code === TEMPLATE_LAYOUT_UNAVAILABLE || err.code === "RENDER_IMAGE_INVALID")

/** Mục không điền được ở chế độ chịu lỗi (`SourceWriteOptions.failures`): slot giữ nguyên như trong file nền. */
export interface SlotFailure {
  section_id: string
  reason: string
}

/**
 * Dự án "Upload SRS có sẵn" (`render/source-fidelity.ts`): file upload là bản gốc đã viết, không phải mẫu để điền.
 * - `keepSource`: mục nguyên vẹn so với lúc import ⇒ slot giữ nguyên node gốc (đoạn, bảng, ảnh, field, chú thích).
 * - `legacyRecordCount`: số dòng lịch sử đọc từ file ⇒ bảng lịch sử gốc giữ nguyên, chỉ thêm dòng mới vào cuối.
 * - Mục phải dựng lại mà có field / bookmark / công thức ⇒ giữ các đoạn đó tại chỗ; slot không ghi an toàn được ⇒ giữ
 *   nguyên slot (cảnh báo) thay vì hỏng cả file.
 */
const GROUP_OF_CUSTOM = "group:custom:"

export interface SourceWriteOptions {
  keepSource?: ReadonlySet<string>
  /**
   * FLF-468 (lát A): id mục có section lúc import / mốc nguyên vẹn. Slot không còn section nào trong bản in hiện tại mà
   * id của nó nằm trong tập này ⇒ CR đã xoá hẳn phần tử — mục của phần tử (`function:` / `feature:` / `custom:`) bỏ cả
   * heading lẫn thân; mục cố định của mẫu giữ heading, thân về chữ hướng dẫn.
   */
  importedSectionIds?: ReadonlySet<string>
  legacyRecordCount?: number
  /** Ngôn ngữ chữ cố định của bản in (nhãn `Figure` / `Hình` của tên hình FlintFlow, tiêu đề Table of Figures). Mặc định `en`. */
  language?: DocumentLanguage
  /**
   * FLF-378 (luồng C, C2.5): file là **mẫu** của dự án mới — hướng dẫn, ví dụ, ngữ cảnh của mẫu không lọt vào bản in: mục
   * chưa có nội dung bỏ đoạn thân của mẫu; bảng mẫu không được điền giữ hàng tiêu đề + style, bỏ dòng mẫu.
   */
  stripTemplateText?: boolean
  /**
   * FLF-416 chế độ 4 (business-flow §3.1.2 bước 2.10): sắp lại bố cục file khách theo mẫu chuẩn FlintFlow — mục không có heading
   * trong file (mục FPT soạn thêm) ⇒ heading mới (style của heading cùng cấp trong file) + nội dung, chèn đúng vị trí trong bản
   * in (trước heading kế tiếp của file); `moveToEnd` (mục Ngoài phạm vi) ⇒ cả heading lẫn nội dung chuyển xuống cuối tài liệu.
   */
  rearrange?: { moveToEnd: readonly string[] }
  /**
   * Chế độ chịu lỗi (dựng file nền khi đổi mẫu): mục không điền được (heading không định vị được, bảng / ảnh / field không thay
   * an toàn được…) ghi vào mảng này và giữ nguyên slot, các mục khác vẫn điền. Không truyền ⇒ ném như cũ (bản xuất).
   */
  failures?: SlotFailure[]
}

/** Populate the imported package in place: its styles, sections and ancillary parts remain authoritative. */
export async function writeTemplateDocx(
  doc: RenderedDocument,
  template: Buffer,
  headingMap: readonly { block_id: string; section_id: string }[],
  tableMap: readonly TableMapEntry[] = [],
  sourceOptions: SourceWriteOptions = {}
): Promise<Buffer> {
  const keep = sourceOptions.keepSource
  const sourceMode = !!keep
  const pkg = await DocxPackage.load(template)
  const xml = await pkg.requireXml(MAIN_PART)
  const originalBookmarkIds = new Set(wAll(xml, "bookmarkStart").map((b) => wAttr(b, "id")))
  const blocks = assignBlockIds(await readBlocks(pkg))
  const headings = blocks.filter((b) => b.kind === "heading")
  const failures = sourceOptions.failures
  /** Chế độ chịu lỗi: lỗi điền của một mục ghi vào `failures` (mọi `sectionIds`), trả `undefined`; không thì ném như cũ. */
  const tolerate = async <T>(sectionIds: readonly string[], fn: () => T | Promise<T>): Promise<T | undefined> => {
    try {
      return await fn()
    } catch (err) {
      if (!failures || !isSlotFailure(err)) throw err
      const reason = layoutFailureReason(err)
      for (const id of new Set(sectionIds)) failures.push({ section_id: id, reason })
      return undefined
    }
  }
  if (!headingMap.length) unavailable("No mapped headings")
  const slotOfEntry = (entry: (typeof headingMap)[number]) => {
    const heading = headings.find((b) => b.block_id === entry.block_id)
    if (!heading || heading.tail || !heading.element.parentNode) return unavailable(`Missing heading ${entry.block_id}`)
    // A heading sharing its paragraph with body text cannot be safely replaced as a slot.
    if (blocks.some((b) => b.tail && b.element === heading.element)) return unavailable(`Shared heading paragraph ${entry.block_id}`)
    const nodes: Element[] = []
    for (let n = heading.element.nextSibling; n; n = n.nextSibling) {
      if (headings.some((h) => h.element === n) || isW(n, "sectPr")) break
      if (n.nodeType === 1) nodes.push(n as Element)
    }
    return { ...entry, heading, nodes, sections: [] as RenderedSection[] }
  }
  type Slot = ReturnType<typeof slotOfEntry>
  const slots: Slot[] = []
  for (const entry of headingMap) {
    const slot = await tolerate([entry.section_id], () => {
      // Hai mục trỏ cùng một heading: chế độ chịu lỗi giữ mục đầu, mục sau báo lỗi
      if (failures && slots.some((s) => s.block_id === entry.block_id)) unavailable(`Duplicate mapped heading ${entry.block_id}`)
      return slotOfEntry(entry)
    })
    if (slot) slots.push(slot)
  }
  if (new Set(slots.map((s) => s.block_id)).size !== slots.length) unavailable("Duplicate mapped heading")
  // FLF-413: heading khung của mẫu (`3.2 <<Feature Name 1>>`) — tính năng / chức năng thật lấp vào, phần dư lặp theo khung
  const frameSlots = slots.filter((s) => isFrameHeading(s.section_id, s.heading.text))
  const frameMode = frameSlots.length > 0
  const ancestors: { level: number; slot: typeof slots[number] }[] = []
  const rearrange = sourceOptions.rearrange
  const moveToEnd = new Set(rearrange?.moveToEnd ?? [])
  /** FLF-416: mục chèn thành heading mới — `index` trong `doc.sections` để tìm heading kế tiếp của file làm mốc chèn. */
  const inserted: { section: RenderedSection; index: number }[] = []
  for (const [index, raw] of doc.sections.entries()) {
    // FLF-411 (U2-2): dòng chia phần của mẫu dựng thành heading nhóm `group:custom:X` cho màn Xem — trong file nó vẫn là slot
    // `custom:X` của chính heading đó (ghi như trước)
    const section = raw.id.startsWith(`${GROUP_OF_CUSTOM}`) ? { ...raw, id: raw.id.slice("group:".length) } : raw
    while (ancestors.length && ancestors[ancestors.length - 1].level >= section.level) ancestors.pop()
    const own = slots.find((s) => s.section_id === section.id)
    const slot = own ?? ancestors[ancestors.length - 1]?.slot
    // Mục nguyên vẹn không có chỗ trong file nền (FlintFlow tự thêm khi dựng) ⇒ không in: file gốc vốn không có
    if (!own && keep?.has(section.id) && (rearrange || !slot)) continue
    // FLF-416 chế độ 4: mục không có heading trong file ⇒ heading mới đúng vị trí bản in, không gộp vào mục cha.
    // FLF-413: tính năng / chức năng dư của mẫu có khung ⇒ heading mới lặp theo định dạng khung (không thành đoạn chữ đậm)
    // FLF-468 (E2E-1): dự án có sẵn (giữ file gốc) — tính năng / chức năng CR thêm không có slot ⇒ heading mới đúng vị trí bản in
    // (sau mục cuối của file), không gộp vào thân mục cha (trước "3.1") thành chữ đậm
    if (!own && (rearrange || ((frameMode || sourceMode) && REPEATING_SECTION.test(section.id)))) {
      inserted.push({ section, index })
      continue
    }
    if (!slot) {
      if (section.blocks.length || !section.id.startsWith("group:")) await tolerate([section.id], () => unavailable(`No template parent for ${section.id}`))
      continue
    }
    slot.sections.push(section)
    ancestors.push({ level: section.level, slot })
  }
  const DATA_DRIVEN_SECTION = /^(feature|function|custom):/
  let sectionsRemoved = false
  /**
   * FLF-530: dự án có sẵn mà mục chức năng / tính năng của file có tiêu đề con ("Function trigger", "Screen layout"…) — lúc
   * import cả mục lẫn tiêu đề con gán cùng một `function:<id>`, nguyên văn chức năng gồm luôn tiêu đề con; khi xuất,
   * `repairFixedTemplateLayout` đổi tiêu đề con thành slot `group:source:<block>` riêng (chỉ nhận section nhóm rỗng). Mục bị dựng
   * lại / bị xoá mà giữ các slot này ⇒ in thêm bản cũ ngay sau bản mới. Slot con = heading `group:source:*` liền sau, cấp sâu
   * hơn, tới heading cùng cấp / cấp trên.
   */
  const subSlots = new Map<Slot, Slot[]>()
  if (sourceMode) {
    for (const slot of slots) {
      if (!/^(feature|function):/.test(slot.section_id)) continue
      const level = slot.heading.level ?? 1
      const subs: Slot[] = []
      for (let i = headings.indexOf(slot.heading) + 1; i > 0 && i < headings.length; i++) {
        if ((headings[i].level ?? 1) <= level) break
        const sub = slots.find((s) => s.heading === headings[i])
        if (!sub || !sub.section_id.startsWith(SOURCE_GROUP) || sub.sections.some((s) => s.blocks.length)) break
        subs.push(sub)
      }
      if (subs.length) subSlots.set(slot, subs)
    }
  }
  const subSlotSet = new Set([...subSlots.values()].flat())
  /**
   * FLF-530: tiêu đề con của mục chức năng / tính năng dựng lại (hoặc CR thêm) in thành heading theo đúng heading con của file
   * (style, cấp) thay vì đoạn chữ đậm — file vốn có heading ở cấp đó nên không phải "bịa" cấp heading. Mẫu của chính mục trước,
   * không có thì heading con đầu tiên cùng cấp trong file.
   */
  const samplesOf = (subs: readonly Slot[]): Map<number, Element> => {
    const out = new Map<number, Element>()
    for (const sub of subs) if (!out.has(sub.heading.level ?? 1)) out.set(sub.heading.level ?? 1, sub.heading.element)
    return out
  }
  const fileSubHeadings = samplesOf([...subSlotSet])
  const subHeadingSamples = (slot: Slot | undefined): ReadonlyMap<number, Element> | undefined => {
    if (!fileSubHeadings.size) return undefined
    const own = slot ? samplesOf(subSlots.get(slot) ?? []) : new Map<number, Element>()
    return new Map([...fileSubHeadings, ...own])
  }
  /** Bỏ heading + thân (trừ ngắt trang / section) của slot con khi mục chủ đã dựng lại hoặc bị xoá. */
  const removeSubSlots = (slot: Slot): void => {
    for (const sub of subSlots.get(slot) ?? []) {
      for (const node of [sub.heading.element, ...sub.nodes]) {
        if (node === sub.heading.element || isW(node, "tbl") || (isW(node, "p") && !isLayoutParagraph(node))) node.parentNode?.removeChild(node)
      }
      sectionsRemoved = true
    }
  }
  const history = slots.find((s) => s.section_id === "fixed:I")
  const records = doc.recordOfChanges.filter((row) => !isInstructionText(row.version) && !isInstructionText(row.description))
  const handledSlots = new Set<typeof slots[number]>()
  if (sourceMode && history) {
    // Bảng lịch sử của file là nguồn: giữ nguyên (kể cả chú thích dưới bảng), chỉ thêm dòng của CR / phát hành vào cuối
    const added = records.slice(sourceOptions.legacyRecordCount ?? 0)
    const sourceHistory = history.nodes.find((n) => isW(n, "tbl"))
    if (sourceHistory && added.length) appendRecordRows(sourceHistory, added)
    if (sourceHistory || !added.length) handledSlots.add(history)
  }
  if (history && records.length && !handledSlots.has(history)) {
    const ok = await tolerate([history.section_id], () => {
      const sourceHistory = history.nodes.find((n) => isW(n, "tbl"))
      if (!sourceHistory) unavailable("Revision history has no source table")
      const headers = wKids(wKids(sourceHistory!, "tr")[0], "tc").map((cell) => wAll(cell, "t").map((t) => t.textContent ?? "").join(""))
      const fieldOf = recordFieldOf
      if (headers.some((h) => !fieldOf(h))) unavailable("Revision history column has no mapping")
      const section: RenderedSection = {
        id: history.section_id, number: "", heading: history.heading.text, level: history.heading.level ?? 1,
        blocks: [{ type: "table", header: headers.map((text) => [{ text }]), rows: records.map((row) => headers.map((h) => [{ text: row[fieldOf(h)!] }])) }]
      }
      const index = history.sections.findIndex((s) => s.id === history.section_id)
      if (index >= 0) history.sections[index] = section
      else history.sections.unshift(section)
      return true
    })
    if (!ok) handledSlots.add(history)
  }

  const drawingIds = { next: Math.max(0, ...Array.from(xml.getElementsByTagNameNS("http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing", "docPr")).map((e) => Number(e.getAttribute("id")) || 0)) + 1 }
  const styles = await pkg.xml("word/styles.xml")
  const defaultBodyStyle = (styles ? wAll(styles, "style") : []).find((s) => wAttr(s, "type") === "paragraph" && (wAttr(s, "default") === "1" || /^(normal|body text)$/i.test(wAttr(wKid(s, "name"), "val") ?? "")))
  const bodyStyleId = wAttr(defaultBodyStyle, "styleId") ?? undefined
  // FLF-530: đoạn mẫu thân bài không được là đoạn phụ (chú giải bảng lịch sử "*A - Added…", chú thích hình): chép kiểu chữ của nó
  // làm mọi đoạn dựng lại in nghiêng / cỡ nhỏ, và import lại file đó thì đoạn để cỡ mặc định bị coi là heading
  const captionElements = new Set(blocks.filter((b) => b.kind === "caption").map((b) => b.element))
  const bodySize = runSize(wKid(defaultBodyStyle ?? xml, "rPr")) ?? runSize(wKid(wAll(styles ?? xml, "rPrDefault")[0] ?? xml, "rPr")) ?? 22
  // Chữ hướng dẫn của mẫu (nghiêng / xám) vẫn là mẫu được: `bodyPatternFor` gỡ kiểu chữ riêng của nó, dùng style thân bài
  const bodyLike = (p: Element): boolean =>
    !captionElements.has(p) && (isInstructionText(wAll(p, "t").map((t) => t.textContent ?? "").join("")) || !isMinorParagraph(p, bodySize))
  const bodyPattern = blocks.find((b) => b.kind === "paragraph" && !b.cell && b.ordinal > (headings[0]?.ordinal ?? Infinity) && bodyLike(b.element))?.element
    ?? blocks.find((b) => b.kind === "paragraph" && !b.cell && b.ordinal > (headings[0]?.ordinal ?? Infinity))?.element
  /** Đoạn mẫu cho heading cấp `level` khi file chưa có heading cấp đó: style "heading N" / outlineLvl N-1 của mẫu, hoặc heading sâu nhất + outlineLvl. */
  const headingSampleOfLevel = (level: number): { element: Element; text: string } | undefined => {
    const style = (styles ? wAll(styles, "style") : []).find(
      (s) => wAttr(s, "type") === "paragraph" && (new RegExp(`^heading\\s*${level}$`, "i").test(wAttr(wKid(s, "name"), "val") ?? "") || wAttr(wKid(wKid(s, "pPr") ?? s, "outlineLvl"), "val") === String(level - 1))
    )
    const p = wEl(xml, "p")
    const pPr = wEl(xml, "pPr")
    p.appendChild(pPr)
    const styleId = wAttr(style, "styleId")
    if (styleId) {
      pPr.appendChild(wEl(xml, "pStyle", { val: styleId }))
      return { element: p, text: "" }
    }
    const deepest = [...headings].filter((h) => (h.level ?? 1) < level).sort((a, b) => (b.level ?? 1) - (a.level ?? 1))[0]
    if (!deepest) return undefined
    const own = wKid(deepest.element, "pPr")
    const clone = own ? (own.cloneNode(true) as Element) : pPr
    for (const old of wKids(clone, "outlineLvl")) clone.removeChild(old)
    // Thứ tự con của pPr theo schema: outlineLvl đứng trước rPr / sectPr / pPrChange
    const tail = wKids(clone).find((k) => ["rPr", "sectPr", "pPrChange"].includes(k.localName))
    clone.insertBefore(wEl(xml, "outlineLvl", { val: String(level - 1) }), tail ?? null)
    if (clone !== pPr) p.replaceChild(clone, pPr)
    return { element: p, text: "" }
  }
  const numbering = await pkg.xml("word/numbering.xml")
  const listFormat = (p: Element): string | null => {
    if (!numbering) return null
    const pr = wKid(wKid(p, "pPr") ?? p, "numPr")
    if (!pr) return null
    const numId = wAttr(wKid(pr, "numId"), "val")
    const level = wAttr(wKid(pr, "ilvl"), "val") ?? "0"
    const num = wAll(numbering, "num").find((n) => wAttr(n, "numId") === numId)
    const abstractId = num && wAttr(wKid(num, "abstractNumId"), "val")
    const abstract = wAll(numbering, "abstractNum").find((n) => wAttr(n, "abstractNumId") === abstractId)
    const lvl = abstract && wKids(abstract, "lvl").find((n) => wAttr(n, "ilvl") === level)
    return lvl ? wAttr(wKid(lvl, "numFmt"), "val") : null
  }
  interface BlockContext {
    paragraphs: readonly Element[]
    tables: readonly Element[]
    pattern?: Element
    cursor: { table: number }
    /** FLF-416: mục chèn mới không có bảng nguồn ⇒ in bảng FlintFlow thật, không trải thành đoạn. */
    freeTables?: boolean
    /** FLF-530: cấp heading ⇒ heading con mẫu của file (mục chức năng / tính năng có tiêu đề con). */
    headingSamples?: ReadonlyMap<number, Element>
  }
  const writeBlocks = async (section: RenderedSection, ctx: BlockContext, out: Element[]): Promise<void> => {
    for (const block of section.blocks) {
      switch (block.type) {
        case "paragraph":
          if (!isInstructionText(block.runs.map((r) => r.text).join(""))) out.push(paragraph(xml, block.runs, ctx.pattern))
          break
        case "heading": {
          const sample = ctx.headingSamples?.get(block.level)
          if (!sample) { out.push(paragraph(xml, [{ text: block.text, bold: true }], ctx.pattern)); break }
          const heading = paragraph(xml, [{ text: block.text }], sample)
          for (const pr of wAll(heading, "sectPr")) pr.parentNode?.removeChild(pr)
          out.push(heading)
          break
        }
        case "bullet_list":
        case "numbered_list":
          out.push(...listParagraphs(xml, ctx, listFormat, block.items, block.type === "bullet_list"))
          break
        case "table": {
          const sourceTable = ctx.tables[ctx.cursor.table++]
          if (sourceTable) {
            const sourceBlock = blocks.find((b) => b.kind === "table" && b.element === sourceTable)
            const columns = tableMap.filter((entry) => entry.block_id === sourceBlock?.block_id)
            // FLF-372: bảng không ghép được cột với bảng mẫu ⇒ in bảng riêng theo cột FlintFlow tại chỗ của mục (không đoán
            // cột, không dồn ô cuối) thay vì hỏng cả lượt tạo bản; lỗi khác vẫn ném
            try {
              out.push(table(xml, projectMappedTable(block, sourceTable, columns), sourceTable, ctx.pattern, bodyStyleId))
            } catch (err) {
              if ((err as { code?: string }).code !== TEMPLATE_LAYOUT_UNAVAILABLE) throw err
              console.warn(`[template-docx] Bảng của ${section.id} không ghép được với bảng mẫu (${String((err as { meta?: { reason?: string } }).meta?.reason ?? "")}) ⇒ in bảng FlintFlow`)
              out.push(table(xml, block, undefined, ctx.pattern, bodyStyleId))
            }
          }
          // FLF-468 (lát D, "Cần chốt" #1): mục của mẫu cố định không có bảng nguồn (chưa có bảng, hoặc section có nhiều
          // bảng hơn bảng nguồn — lưới an toàn của lát B) ⇒ không trải thành đoạn "Nhãn: giá trị" nữa. Bảng từ 3 cột
          // (thông báo, NFR, rủi ro…) in bảng thật theo kiểu bảng FlintFlow (như mục chèn mới — `freeTables`); bảng 2 cột
          // (quy tắc, yêu cầu chung) gọn hơn dưới dạng danh sách "<mã> – <nội dung>" theo đúng khuôn danh sách của mẫu.
          else if (ctx.freeTables || block.header.length >= 3) out.push(table(xml, block, undefined, ctx.pattern, bodyStyleId))
          else out.push(...listParagraphs(xml, ctx, listFormat, tableRowsAsListItems(block), true))
          break
        }
        case "image": out.push(...await image(pkg, xml, doc, block, drawingIds, sourceOptions.language, styles)); break
        case "page_break": break // Source page/section breaks are authoritative.
      }
    }
  }
  const skipSlot = (slot: typeof slots[number], reason: string): void => {
    console.warn(`[template-docx] Giữ nguyên mục "${slot.heading.text}" của file nền: ${reason}`)
  }
  // FLF-468 (lát A): mục của phần tử (chức năng / tính năng / mục riêng) ⇒ xoá cả heading lẫn thân khi CR đã xoá phần
  // tử đó. Mục cố định của mẫu không bị xoá — chỉ trống dữ liệu, giữ heading + chữ hướng dẫn.
  const removeDeletedSlot = (slot: typeof slots[number]): void => {
    if (DATA_DRIVEN_SECTION.test(slot.section_id)) {
      for (const node of [slot.heading.element, ...slot.nodes]) node.parentNode?.removeChild(node)
      removeSubSlots(slot)
      sectionsRemoved = true
    } else {
      clearToGuidance(xml, slot.heading.element, slot.nodes, [], bodyPatternFor(bodyPattern, bodyStyleId))
    }
  }
  for (const slot of slots) {
    // FLF-530: slot con theo số phận của mục chủ (giữ nguyên văn cùng mục chủ, hoặc bỏ khi mục chủ dựng lại / bị xoá)
    if (handledSlots.has(slot) || subSlotSet.has(slot)) continue
    // FLF-411 #25: dự án có sẵn — mục đã đổi so với lúc import (không nguyên trạng) mà bản in mới không còn dữ liệu (xoá qua CR) ⇒
    // bỏ thân gốc, giữ heading + chữ hướng dẫn của mẫu (BF §3.1.1: hướng dẫn chỉ xoá khi mục được điền). Trước đây slot trống bị
    // bỏ qua ⇒ dữ liệu đã xoá in lại nguyên văn từ file gốc. Mục nguyên trạng (kể cả vốn trống) vẫn giữ nguyên văn.
    if (keep && slot.section_id !== "fixed:I" && slot.sections.length && !slot.sections.every((s) => keep.has(s.id)) && guidanceOnly(slot.sections, slot.section_id)) {
      const guidance = slot.sections.flatMap((s) => s.blocks.flatMap((b) => (b.type === "paragraph" ? [b.runs] : [])))
      clearToGuidance(xml, slot.heading.element, slot.nodes, guidance, bodyPatternFor(bodyPattern, bodyStyleId))
      removeSubSlots(slot)
      continue
    }
    if (!slot.sections.some((s) => s.blocks.length || s.id !== slot.section_id)) {
      if (!slot.sections.length && slot.section_id !== "fixed:I" && sourceOptions.importedSectionIds?.has(slot.section_id)) {
        removeDeletedSlot(slot)
        continue
      }
      if (sourceOptions.stripTemplateText && slot.section_id !== "fixed:I") stripTemplateBody(slot.nodes)
      continue
    }
    // Mục nguyên vẹn so với lúc import ⇒ không đụng node nào của file gốc
    if (keep && slot.sections.every((s) => keep.has(s.id))) continue
    // Chế độ chịu lỗi: mục không ghi được giữ nguyên slot (chưa chèn gì: output chỉ chèn sau khi mọi khối dựng xong)
    const filling = slot.sections.filter((s) => !keep?.has(s.id)).map((s) => s.id)
    await tolerate(filling.length ? filling : [slot.section_id], async () => {
      if (slot.nodes.some((n) => isW(n, "p") && isLayoutParagraph(n) && wAll(n, "t").some((t) => t.textContent?.trim()))) {
        if (sourceMode) { skipSlot(slot, "chữ chung đoạn với ngắt trang / section"); return }
        unavailable(`Body text shares a layout break below ${slot.block_id}`)
      }
      // FLF-372: đoạn chỉ chứa ảnh (sơ đồ ngữ cảnh, use case… của file gốc) thay được khi bản in của mục mang lại đủ số ảnh —
      // bản in Mode 1 giữ ảnh gốc thành khối ảnh; field / sdt / công thức / bookmark lạ vẫn không xoá
      const opaque = slot.nodes.filter((n) => isW(n, "p") && hasOpaqueContent(n))
      const pictures = opaque.filter(isPictureOnly)
      const printedImages = slot.sections.reduce((n, s) => n + s.blocks.filter((b) => b.type === "image").length, 0)
      // Dự án có sẵn: đoạn có field / bookmark / công thức (chú thích hình "Figure {SEQ}", tham chiếu chéo…) giữ nguyên tại chỗ
      const preserved = new Set<Element>(sourceMode ? (pictures.length > printedImages ? opaque : opaque.filter((n) => !isPictureOnly(n))) : [])
      // FLF-419: file là khung mẫu (dự án mới) ⇒ ảnh / OLE nhúng dưới heading là hình mẫu (ERD mẫu của Report3 là OLE) — bỏ khi mục có
      // nội dung thật; field / sdt / công thức / bookmark lạ vẫn không xoá
      const templateSamples = sourceOptions.stripTemplateText && !sourceMode
      if (templateSamples ? opaque.some((n) => !isSampleObject(n)) : !sourceMode && (opaque.length > pictures.length || pictures.length > printedImages)) unavailable(`Source objects or fields cannot be safely replaced below ${slot.block_id}`)
      const replaceable = slot.nodes.map((node, index) => isW(node, "tbl") || (isW(node, "p") && !isLayoutParagraph(node)) ? index : -1).filter((index) => index >= 0)
      if (slot.nodes.some((node, index) => isW(node, "p") && isLayoutParagraph(node) && index > replaceable[0] && index < replaceable[replaceable.length - 1])) {
        if (sourceMode) { skipSlot(slot, "nội dung vắt qua ngắt section"); return }
        unavailable(`Source content spans an internal layout boundary below ${slot.block_id}`)
      }
      const paragraphs = slot.nodes.filter((n) => isW(n, "p") && !isLayoutParagraph(n) && !preserved.has(n))
      const tables = slot.nodes.filter((n) => isW(n, "tbl"))
      // FLF-530: mục chức năng có tiêu đề con ⇒ vùng riêng của mục (heading tới tiêu đề con đầu) không có thân; đoạn mẫu lấy ở thân
      // dưới tiêu đề con của chính mục, không rơi về mẫu chung của cả file
      const subParagraphs = (subSlots.get(slot) ?? []).flatMap((sub) => sub.nodes.filter((n) => isW(n, "p") && !isLayoutParagraph(n)))
      const ownPattern = [...paragraphs, ...subParagraphs].find((p) => !wKid(wKid(p, "pPr") ?? p, "numPr") && bodyLike(p))
      const pattern = bodyPatternFor(ownPattern ?? bodyPattern, bodyStyleId)
      const cursor = { table: 0 }
      const output: Element[] = []
      for (const section of slot.sections) {
        // Descendant data belongs inside the source region, never in invented heading levels.
        if (section.id !== slot.section_id) output.push(paragraph(xml, [{ text: section.heading, bold: true }], pattern))
        await writeBlocks(section, { paragraphs, tables, pattern, cursor, headingSamples: REPEATING_SECTION.test(section.id) ? subHeadingSamples(slot) : undefined }, output)
      }
      const parent = slot.heading.element.parentNode!
      // A leading page/section break belongs before the slot's generated content.
      const ref = slot.nodes.find((node) => isW(node, "tbl") || (isW(node, "p") && !isLayoutParagraph(node) && !preserved.has(node)))
        ?? (slot.nodes.length ? slot.nodes[slot.nodes.length - 1].nextSibling : slot.heading.element.nextSibling)
      for (const node of output) parent.insertBefore(node, ref)
      const replacedTables = new Set(tables.slice(0, cursor.table))
      for (const node of slot.nodes) {
        // Breaks and paragraph section properties are layout, even inside a body slot.
        // An unfilled source table remains part of the template, including its sample rows (FLF-378: trừ mẫu của dự án mới —
        // bỏ dòng mẫu, giữ hàng tiêu đề).
        if (preserved.has(node)) continue
        if (replacedTables.has(node) || (isW(node, "p") && !isLayoutParagraph(node))) parent.removeChild(node)
        else if (sourceOptions.stripTemplateText && isW(node, "tbl")) stripSampleRows(node)
      }
      // FLF-530: bản dựng lại đã gồm nội dung của tiêu đề con ⇒ bỏ tiêu đề con nguyên văn của file
      removeSubSlots(slot)
    })
  }
  /**
   * FLF-416 chế độ 4: chèn mục FPT soạn thêm thành heading mới trước heading kế tiếp của file (theo thứ tự bản in), rồi chuyển
   * mục Ngoài phạm vi (heading + nội dung + mục con) xuống cuối tài liệu, trước `sectPr` của thân.
   */
  const rearrangeLayout = async (): Promise<void> => {
    const body = wKid(xml.documentElement, "body")
    if (!body) return
    const bodySectPr = wKids(body, "sectPr")[0] ?? null
    // Vùng của từng mục Ngoài phạm vi (tính trước khi chèn): từ heading tới heading gốc cùng cấp / cấp trên kế tiếp
    const levelOf = new Map(headings.map((h) => [h.element, h.level ?? 1]))
    const moved = new Set<Element>()
    const regions: Element[][] = []
    for (const slot of slots) {
      if (!moveToEnd.has(slot.section_id) || moved.has(slot.heading.element)) continue
      const level = slot.heading.level ?? 1
      const region: Element[] = []
      for (let n: Node | null = slot.heading.element; n; n = n.nextSibling) {
        if (n !== slot.heading.element) {
          if (isW(n, "sectPr")) break
          const other = levelOf.get(n as Element)
          if (other !== undefined && other <= level) break
        }
        if (n.nodeType === 1) region.push(n as Element)
      }
      for (const node of region) moved.add(node)
      regions.push(region)
    }
    await insertSections(body, bodySectPr, moved)
    for (const node of regions.flat()) body.insertBefore(node, bodySectPr)
  }

  /** Mốc chèn: heading kế tiếp của file theo thứ tự bản in, bỏ heading nằm trong vùng sẽ chuyển xuống cuối / khung đã bỏ. */
  const insertSections = async (body: Element, bodySectPr: Element | null, skip: ReadonlySet<Element>): Promise<void> => {
    const slotOf = new Map(slots.map((s) => [s.section_id, s]))
    const pattern = bodyPatternFor(bodyPattern, bodyStyleId)
    const slotIdOf = (id: string) => (id.startsWith(GROUP_OF_CUSTOM) ? id.slice("group:".length) : id)
    for (const { section, index } of inserted) {
      const next = doc.sections.slice(index + 1).map((s) => slotOf.get(slotIdOf(s.id))).find((s) => s && !skip.has(s.heading.element) && s.heading.element.parentNode)
      const ref = next?.heading.element ?? bodySectPr
      const parent = next?.heading.element.parentNode ?? body
      await tolerate([section.id], async () => {
        const output: Element[] = [insertedHeading(section)]
        await writeBlocks(section, { paragraphs: [], tables: [], pattern, cursor: { table: 0 }, freeTables: true, headingSamples: REPEATING_SECTION.test(section.id) ? subHeadingSamples(undefined) : undefined }, output)
        for (const node of output) parent.insertBefore(node, ref)
      })
    }
  }

  /**
   * FLF-413: heading khung đã có phần tử thật ⇒ đổi chữ chỗ điền thành tên thật trên chính heading (giữ số gõ tay, style, rPr);
   * khung không còn phần tử ở Spine ⇒ bỏ heading + thân (ngắt trang / section giữ); phần dư chèn thành heading lặp theo khung.
   * Trả `true` khi đã đổi heading ⇒ mục lục của mẫu (còn dòng chỗ điền) được đánh dấu cập nhật khi mở file.
   */
  const fillTemplateFrames = async (): Promise<boolean> => {
    const body = wKid(xml.documentElement, "body")
    if (!body) return false
    const printed = new Map(doc.sections.map((s) => [s.id, s]))
    let changed = inserted.length > 0
    const dropped = new Set<Element>()
    for (const slot of frameSlots) {
      const section = printed.get(slot.section_id)
      if (!section) {
        for (const node of [slot.heading.element, ...slot.nodes]) {
          if (node !== slot.heading.element && isW(node, "p") && isLayoutParagraph(node)) continue
          node.parentNode?.removeChild(node)
        }
        dropped.add(slot.heading.element)
        changed = true
        continue
      }
      const name = section.heading.trim()
      const placeholder = PLACEHOLDER_IN_HEADING.exec(slot.heading.text)?.[0]
      if (!placeholder || !name || isPlaceholderText(name)) continue
      replaceInParagraph(slot.heading.element, placeholder, name)
      changed = true
    }
    await insertSections(body, wKids(body, "sectPr")[0] ?? null, dropped)
    return changed
  }

  /**
   * Heading mới theo heading cùng cấp cuối cùng trong file (style, đánh số tự động); file gõ số tay ⇒ thêm số của bản in.
   * FLF-413: mục lặp (tính năng / chức năng) theo heading khung cùng loại, cùng cấp gần nhất của mẫu.
   */
  const insertedHeading = (section: RenderedSection): Element => {
    const kind = REPEATING_SECTION.exec(section.id)?.[1]
    const frameSample = kind ? frameSlots.filter((s) => s.section_id.startsWith(`${kind}:`) && (s.heading.level ?? 1) === section.level).pop()?.heading : undefined
    // FLF-468: ưu tiên heading cùng loại (tính năng / chức năng) cùng cấp của file hơn heading cùng cấp bất kỳ ("5.5 Glossary")
    const kindSample = kind ? slots.filter((s) => s.section_id.startsWith(`${kind}:`) && (s.heading.level ?? 1) === section.level).pop()?.heading : undefined
    const sameLevel = headings.filter((h) => (h.level ?? 1) === section.level)
    const found = frameSample ?? kindSample ?? sameLevel[sameLevel.length - 1]
    // File chưa có heading nào ở cấp này (mẫu chỉ dùng Heading 1–3): heading theo style "heading N" của mẫu; mẫu không có style đó ⇒
    // theo heading sâu nhất của file + outlineLvl — vẫn là heading (vào mục lục), không rơi về đoạn thường in đậm
    const sample = found ?? headingSampleOfLevel(section.level)
    if (!sample) return paragraph(xml, [{ text: section.heading, bold: true }], bodyPatternFor(bodyPattern, bodyStyleId))
    const typed = /^\s*(\d+(\.\d+)*\.?|[IVXLC]+\.)\s+/.test(found ? sample.text : (headings.find((h) => h.text.trim())?.text ?? ""))
    const text = typed && section.number ? `${section.number} ${section.heading}` : section.heading
    const heading = paragraph(xml, [{ text }], sample.element)
    for (const pr of wAll(heading, "sectPr")) pr.parentNode?.removeChild(pr)
    return heading
  }
  if (rearrange) await rearrangeLayout()
  else if (frameMode) { if (await fillTemplateFrames()) await requestFieldUpdate(pkg) }
  else if (inserted.length) {
    // FLF-468 (E2E-1): heading mới của mục lặp ở chế độ giữ file gốc ⇒ mục lục tính lại khi mở file (FLF-413: chèn thì cập nhật)
    const body = wKid(xml.documentElement, "body")
    if (body) {
      await insertSections(body, wKids(body, "sectPr")[0] ?? null, new Set())
      await requestFieldUpdate(pkg)
    }
  }
  // FLF-468 (lát A): heading bị xoá mang theo bookmark `_Toc` của nó — mục lục field phải tính lại khi mở để không còn
  // dòng trỏ vào mục đã mất.
  const renumbered = renumberKeptHeadings(xml, slots)
  if ((sectionsRemoved || renumbered) && !(rearrange || frameMode)) await requestFieldUpdate(pkg)
  // Mẫu để điền: thay chữ giữ chỗ của bìa. Dự án có sẵn: bìa là của file đã viết ⇒ giữ nguyên
  if (!sourceMode) replacePlaceholders(xml, { "[Project name]": doc.projectName, "[Version]": doc.version, "[Date]": doc.generatedAt.slice(0, 10) })
  // FLF-530: bìa của file đã viết giữ nguyên, trừ dòng phiên bản / ngày / nhãn bản — phải là của bản đang xuất, không phải của file gốc
  else refreshSourceCover(xml, headings[0]?.element, doc)
  // Import-only anchors are useful while resolving slots, but untouched source
  // paragraphs must not acquire extra bookmarks in the exported package.
  const addedIds = new Set(wAll(xml, "bookmarkStart").filter((b) => !originalBookmarkIds.has(wAttr(b, "id"))).map((b) => wAttr(b, "id")))
  for (const local of ["bookmarkStart", "bookmarkEnd"]) for (const bookmark of wAll(xml, local)) if (addedIds.has(wAttr(bookmark, "id"))) bookmark.parentNode?.removeChild(bookmark)
  // Tên hình FlintFlow đánh số theo thứ tự tài liệu (đếm cả tên hình SEQ của khách như Word); có hình FlintFlow mà file chưa có
  // danh mục hình ⇒ thêm Table of Figures sau mục lục
  const figures = numberFigureCaptions(xml)
  if (figures.ours > 0 && insertTableOfFigures(xml, figures.entries, sourceOptions.language)) await requestFieldUpdate(pkg)
  // Danh mục hình / bảng của file (Table of Figures, Table of Tables): dựng lại từ tên hình / tên bảng của bản đang xuất, bấm tới đúng
  // chỗ — gọi sau bước gỡ bookmark tạm ở trên vì bookmark của tên hình / tên bảng phải ở lại. Số trang ghi sẵn ở `writeProjectDocx`
  // (`figure-table-list-pages.ts`), không nhờ Word cập nhật trường lúc mở: mục lục file Google Docs sẽ bị dựng lại thành rỗng
  refreshFigureTableLists(xml)
  const lineage = exportLineage(doc)
  await writeStamp(pkg, { project_id: doc.projectId, version: doc.version, source: doc.source, base_version: lineage.base, kind: lineage.release ? "release" : "draft", project_code: projectCode(doc.projectId) })
  return pkg.toBuffer()
}

const REPEATING_SECTION = /^(feature|function):/
const PLACEHOLDER_IN_HEADING = /<<[^<>]*>>/
const HEADING_NUMBER = /^\s*(\d+(\.\d+)*\.?|[IVXLC]+\.)\s*/

/** FLF-413: heading của mục lặp mà chữ (bỏ số gõ tay) là chỗ điền của mẫu — `3.2 <<Feature Name 1>>`. */
export const isFrameHeading = (sectionId: string, text: string): boolean =>
  REPEATING_SECTION.test(sectionId) && isPlaceholderText(text.replace(HEADING_NUMBER, ""))

/** Thay `needle` trong chữ của một đoạn (vắt nhiều run) bằng `value`, giữ `rPr` của run đầu chứa nó. */
const replaceInParagraph = (p: Element, needle: string, value: string): void => {
  const texts = wAll(p, "t")
  const joined = texts.map((t) => t.textContent ?? "").join("")
  const start = joined.indexOf(needle)
  if (start < 0) return
  const end = start + needle.length
  let offset = 0
  for (const t of texts) {
    const text = t.textContent ?? "", from = offset, to = offset + text.length
    offset = to
    if (to <= start || from >= end) continue
    t.textContent = text.slice(0, Math.max(0, start - from)) + (from <= start ? value : "") + text.slice(Math.min(text.length, end - from))
    t.setAttribute("xml:space", "preserve")
  }
}

const TYPED_DECIMAL = /^(\d{1,2}(?:\.\d{1,2})*)\.?\s/
const DECIMAL_NUMBER = /^\d+(\.\d+)*$/

/**
 * Heading giữ từ file nền mang số gõ tay cũ: số của bản in khác (xoá / chèn mục ở file đánh số đều ⇒ anh em phía sau dồn số,
 * "3.3" ⇒ "3.2") thì ghi số mới lên heading; đoạn / ô có chữ đúng bằng nguyên chữ heading cũ (cột "Chức năng" của bảng mô tả
 * màn hình) đổi theo — chữ cũ trùng giữa nhiều heading thì không đổi ô. Chỉ số thập phân; heading Word tự đánh số không có số
 * trong chữ nên không đụng. Trả `true` khi có heading đổi số (mục lục cần tính lại).
 */
const renumberKeptHeadings = (xml: Document, slots: readonly { section_id: string; heading: { element: Element }; sections: readonly RenderedSection[] }[]): boolean => {
  const changed = new Map<string, string>()
  const dup = new Set<string>()
  const headingEls = new Set(slots.map((s) => s.heading.element))
  for (const slot of slots) {
    const el = slot.heading.element
    if (!el.parentNode) continue
    const number = slot.sections.find((s) => s.id === slot.section_id)?.number ?? ""
    if (!DECIMAL_NUMBER.test(number)) continue
    const before = paragraphText(el)
    const typed = TYPED_DECIMAL.exec(before)?.[1]
    if (!typed || typed === number) continue
    replaceInParagraph(el, typed, number)
    const after = paragraphText(el)
    if (changed.has(before) && changed.get(before) !== after) dup.add(before)
    changed.set(before, after)
  }
  for (const d of dup) changed.delete(d)
  if (!changed.size) return false
  for (const p of wAll(xml, "p")) {
    if (headingEls.has(p)) continue
    const text = paragraphText(p)
    const next = changed.get(text)
    if (next) replaceInParagraph(p, text, next)
  }
  return true
}

/** FLF-378: bảng mẫu giữ hàng tiêu đề (+ style), bỏ dòng mẫu / ví dụ bên dưới. */
const stripSampleRows = (tbl: Element): void => {
  for (const row of wKids(tbl, "tr").slice(1)) tbl.removeChild(row)
}

/**
 * FLF-378: mục của mẫu chưa có nội dung soạn — bỏ đoạn thân (hướng dẫn, ví dụ, ngữ cảnh) và dòng mẫu của bảng. Ngắt trang /
 * section, field (mục lục), đối tượng lạ giữ nguyên.
 * P09 (#25): hình mẫu (ảnh / OLE: sơ đồ ngữ cảnh, UC, luồng màn, ERD, mockup của mẫu) cũng bỏ — mục chưa có dữ liệu (vd bảng
 * thực thể rỗng) không in hình ví dụ của mẫu; màn Xem không có hình đó.
 */
const stripTemplateBody = (nodes: readonly Element[]): void => {
  for (const node of nodes) {
    const parent = node.parentNode
    if (isW(node, "tbl")) stripSampleRows(node)
    else if (isW(node, "p") && !isLayoutParagraph(node) && (!hasOpaqueContent(node) || isSampleObject(node))) parent?.removeChild(node)
  }
}

/** Bản in của slot không có dữ liệu: không có mục con, mọi khối (nếu có) là đoạn hướng dẫn của mẫu (`[…]` / `{…}`). */
const guidanceOnly = (sections: readonly RenderedSection[], slotId: string): boolean =>
  sections.every((s) => s.id === slotId && s.blocks.every((b) => b.type === "paragraph" && isInstructionText(b.runs.map((r) => r.text).join(""))))

const paragraphText = (p: Element): string => wAll(p, "t").map((t) => t.textContent ?? "").join("").trim()

/**
 * Đoạn hướng dẫn của mẫu trong thân gốc: đoạn chữ thuần nằm trọn trong ngoặc, kể cả khối hướng dẫn nhiều đoạn (đoạn đầu mở
 * `[` / `{`, đoạn cuối đóng `]` / `}`).
 */
const guidanceNodes = (nodes: readonly Element[]): Set<Element> => {
  const out = new Set<Element>()
  let open: Element[] | null = null
  for (const node of nodes) {
    const text = isW(node, "p") && !isLayoutParagraph(node) && !hasOpaqueContent(node) ? paragraphText(node) : null
    if (open) {
      if (text === null) { open = null; continue }
      open.push(node)
      if (/[\]}]$/.test(text)) { open.forEach((n) => out.add(n)); open = null }
      continue
    }
    if (!text) continue
    if (isInstructionText(text)) out.add(node)
    else if (/^[[{]/.test(text)) open = [node]
  }
  return out
}

/**
 * FLF-411 #25: thân gốc của mục bị xoá hết dữ liệu ⇒ bỏ đoạn, ảnh, field; bảng giữ hàng tiêu đề (bảng một hàng bỏ hẳn); giữ ngắt
 * trang / section và đoạn hướng dẫn của mẫu. File gốc không có hướng dẫn mà bản in mang hướng dẫn (`template_guidance`) ⇒ in
 * hướng dẫn đó sau heading.
 */
const clearToGuidance = (xml: Document, heading: Element, nodes: readonly Element[], guidance: readonly InlineRun[][], pattern?: Element): void => {
  const kept = guidanceNodes(nodes)
  for (const node of nodes) {
    if (kept.has(node) || (isW(node, "p") && isLayoutParagraph(node))) continue
    if (isW(node, "tbl") && wKids(node, "tr").length > 1) stripSampleRows(node)
    else node.parentNode?.removeChild(node)
  }
  if (kept.size || !guidance.length) return
  const parent = heading.parentNode!
  const remaining = nodes.filter((n) => n.parentNode === parent)
  // Trước bảng còn lại (nếu có), không thì ngay sau heading — ngắt trang cuối mục vẫn đứng sau hướng dẫn
  const ref = remaining.find((n) => !(isW(n, "p") && isLayoutParagraph(n))) ?? heading.nextSibling
  for (const runs of guidance) parent.insertBefore(paragraph(xml, runs, pattern), ref)
}

type RecordRow = RenderedDocument["recordOfChanges"][number]

const RECORD_FIELDS: Record<string, keyof RecordRow> = {
  version: "version", date: "date", author: "in_charge", "in charge": "in_charge",
  description: "description", "change description": "description", "change type": "change_type", "a*, m, d": "change_type"
}

// FLF-372: tiêu đề tiếng Việt / biến thể ("Người thực hiện", "Lý do thay đổi") ⇒ cùng bảng nhận cột của bộ đọc lịch sử
const recordFieldOf = (header: string): keyof RecordRow | null => RECORD_FIELDS[columnKey(header)] ?? recordColumnOfHeader(header) ?? null

/**
 * Thêm dòng lịch sử vào bảng gốc: điền trước các dòng trống cuối bảng (bảng mẫu thường kẻ sẵn nhiều dòng trống — FLF-411
 * #26: dòng mới không được nằm dưới 13 dòng trống), hết dòng trống mới nhân bản dòng cuối (giữ định dạng ô) thêm vào cuối.
 * Ghi chữ theo cột của bảng, cột lạ ("No.", "Approved by"…) để trống.
 */
function appendRecordRows(sourceTable: Element, rows: readonly RecordRow[]): void {
  const trs = wKids(sourceTable, "tr")
  if (trs.length < 2) return
  const headers = wKids(trs[0], "tc").map((cell) => wAll(cell, "t").map((t) => t.textContent ?? "").join(""))
  const model = trs[trs.length - 1]
  // Dòng trống = sau dòng có chữ cuối cùng (không điền vào khoảng trống xen giữa các dòng lịch sử cũ)
  const isBlank = (tr: Element) => !wAll(tr, "t").some((t) => t.textContent?.trim())
  const body = trs.slice(1)
  const lastFilled = body.reduce((last, tr, i) => (isBlank(tr) ? last : i), -1)
  const blanks = body.slice(lastFilled + 1)
  for (const row of rows) {
    const blank = blanks.shift()
    const tr = blank ?? model.cloneNode(true) as Element
    wKids(tr, "tc").forEach((cell, i) => {
      const field = recordFieldOf(headers[i] ?? "")
      setCellText(cell, field ? String(row[field] ?? "") : "")
    })
    if (!blank) sourceTable.appendChild(tr)
  }
}

/** Ghi chữ vào ô: giữ đoạn + run đầu (định dạng của ô gốc), bỏ phần còn lại. */
function setCellText(cell: Element, text: string): void {
  const paragraphs = wKids(cell, "p")
  paragraphs.slice(1).forEach((p) => cell.removeChild(p))
  const p = paragraphs[0]
  if (!p) return
  const runs = wKids(p, "r")
  runs.slice(1).forEach((r) => p.removeChild(r))
  const run = runs[0] ?? p.appendChild(wEl(p.ownerDocument, "r"))
  const ts = wAll(run, "t")
  ts.slice(1).forEach((t) => t.parentNode?.removeChild(t))
  const t = ts[0] ?? run.appendChild(wEl(p.ownerDocument, "t"))
  t.textContent = text
  t.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve")
}

const isLayoutParagraph = (p: Element): boolean => wAll(p, "sectPr").length > 0 || wAll(p, "br").some((b) => wAttr(b, "type") === "page")
/** Đoạn chỉ chứa hình (`drawing` / `pict`), không field, sdt, đối tượng nhúng, công thức hay bookmark lạ. */
const isPictureOnly = (p: Element): boolean =>
  (wAll(p, "drawing").length > 0 || wAll(p, "pict").length > 0)
  && !["object", "fldSimple", "fldChar", "instrText", "sdt"].some((name) => wAll(p, name).length > 0)
  && p.getElementsByTagNameNS("http://schemas.openxmlformats.org/officeDocument/2006/math", "oMath").length === 0
  && !wAll(p, "bookmarkStart").some((b) => !/^_ff(?:t)?_B\d+$/.test(wAttr(b, "name") ?? ""))

/** FLF-419: đoạn chỉ chứa ảnh / đối tượng nhúng (OLE) — không field, sdt, công thức, bookmark lạ. */
const isSampleObject = (p: Element): boolean =>
  ["drawing", "pict", "object"].some((name) => wAll(p, name).length > 0)
  && !["fldSimple", "fldChar", "instrText", "sdt"].some((name) => wAll(p, name).length > 0)
  && p.getElementsByTagNameNS("http://schemas.openxmlformats.org/officeDocument/2006/math", "oMath").length === 0
  && !wAll(p, "bookmarkStart").some((b) => !/^_ff(?:t)?_B\d+$/.test(wAttr(b, "name") ?? ""))

const hasOpaqueContent = (p: Element): boolean =>
  ["drawing", "pict", "object", "fldSimple", "fldChar", "instrText", "sdt"].some((name) => wAll(p, name).length > 0)
  || p.getElementsByTagNameNS("http://schemas.openxmlformats.org/officeDocument/2006/math", "oMath").length > 0
  || wAll(p, "bookmarkStart").some((b) => !/^_ff(?:t)?_B\d+$/.test(wAttr(b, "name") ?? ""))

/** `w:sz` của một `rPr` (nửa point); không đặt ⇒ `null`. */
function runSize(rPr: Element | undefined): number | null {
  const size = Number(wAttr(rPr ? wKid(rPr, "sz") : undefined, "val"))
  return Number.isFinite(size) && size > 0 ? size : null
}

/** Run bật thuộc tính bật/tắt (`w:i`, `w:b`) — có phần tử mà `val` không phải 0 / false / off. */
const runFlag = (rPr: Element | undefined, name: string): boolean => {
  const el = rPr ? wKid(rPr, name) : undefined
  return !!el && !/^(0|false|off)$/i.test(wAttr(el, "val") ?? "")
}

/**
 * FLF-530: đoạn phụ — mọi run có chữ đều in nghiêng, hoặc đều đặt cứng cỡ nhỏ hơn cỡ thân bài mặc định (chú giải bảng lịch sử
 * "*A - Added, M - Modified, D - Deleted", chú thích hình gõ tay). Không dùng làm mẫu kiểu chữ cho đoạn thân bài.
 */
function isMinorParagraph(p: Element, bodySize: number): boolean {
  const runs = wAll(p, "r").filter((r) => wAll(r, "t").some((t) => (t.textContent ?? "").trim()))
  if (!runs.length) return false
  const props = runs.map((r) => wKid(r, "rPr"))
  return props.every((pr) => runFlag(pr, "i")) || props.every((pr) => (runSize(pr) ?? bodySize) < bodySize)
}

function bodyPatternFor(source?: Element, defaultStyleId?: string): Element | undefined {
  if (!source || !isInstructionText(wAll(source, "t").map((t) => t.textContent ?? "").join(""))) return source
  const clean = source.cloneNode(true) as Element
  for (const pr of wAll(clean, "rPr")) pr.parentNode?.removeChild(pr)
  const pPr = wKid(clean, "pPr")
  const style = pPr && wKid(pPr, "pStyle")
  if (style) pPr!.removeChild(style)
  if (pPr && defaultStyleId) pPr.insertBefore(wEl(clean.ownerDocument, "pStyle", { val: defaultStyleId }), pPr.firstChild)
  return clean
}

function paragraph(xml: Document, runs: InlineRun[], source?: Element): Element {
  const p = wEl(xml, "p")
  const sourcePr = source && wKid(source, "pPr")
  if (sourcePr) p.appendChild(sourcePr.cloneNode(true))
  // Guidance carries authoring-only gray/italic overrides. Its replacement inherits
  // the template's default body style instead of copying those overrides.
  const guidance = source && isInstructionText(wAll(source, "t").map((t) => t.textContent ?? "").join(""))
  const rPr = source && !guidance && wAll(source, "rPr")[0]
  for (const run of runs) {
    const r = wEl(xml, "r")
    const pr = rPr ? rPr.cloneNode(true) as Element : wEl(xml, "rPr")
    for (const [name, value] of [["b", run.bold], ["i", run.italic]] as const) {
      if (value === undefined) continue
      const existing = wKid(pr, name)
      if (existing) pr.removeChild(existing)
      pr.appendChild(wEl(xml, name, { val: value ? "1" : "0" }))
    }
    if (run.code) pr.appendChild(wEl(xml, "rFonts", { ascii: "Consolas", hAnsi: "Consolas" }))
    if (pr.childNodes.length) r.appendChild(pr)
    run.text.split(/\r?\n/).forEach((line, i) => { if (i) r.appendChild(wEl(xml, "br")); r.appendChild(wText(xml, "t", line)) })
    p.appendChild(r)
  }
  return p
}

/**
 * Khối danh sách / số thứ tự theo đúng khuôn danh sách của mẫu (kiểu đánh số của một đoạn trong `ctx.paragraphs`), không
 * có thì tự thêm dấu đầu dòng / số thứ tự — dùng chung cho `bullet_list`/`numbered_list` và danh sách dựng từ bảng
 * (FLF-468 lát D).
 */
function listParagraphs(
  xml: Document,
  ctx: { paragraphs: readonly Element[]; pattern?: Element },
  listFormat: (p: Element) => string | null,
  items: readonly InlineRun[][],
  bullet: boolean
): Element[] {
  const listPattern = ctx.paragraphs.find((p) => {
    const format = listFormat(p)
    return bullet ? format === "bullet" : !!format && format !== "bullet"
  })
  return items.map((runs, i) => paragraph(xml, listPattern ? runs : [{ text: bullet ? "• " : `${i + 1}. ` }, ...runs], listPattern ?? ctx.pattern))
}

/**
 * FLF-468 (lát D): bảng 2 cột (mã + nội dung — quy tắc nghiệp vụ, yêu cầu chung) mà mẫu không có bảng nguồn ⇒ mỗi hàng
 * một dòng danh sách "<mã> – <nội dung>" (cột đầu làm mã/nhãn đậm); bảng 1 cột ⇒ chỉ nội dung, không thêm dấu "–".
 */
function tableRowsAsListItems(block: Extract<Block, { type: "table" }>): InlineRun[][] {
  return block.rows.map((cells) => {
    const [first, ...rest] = cells
    const label = (first ?? []).map((r) => r.text).join("").trim()
    const content = rest.flatMap((runs, i) => (i > 0 && runs.some((r) => r.text.trim()) ? [{ text: " " }] : []).concat(runs))
    return label && content.length ? [{ text: `${label} – `, bold: true }, ...content] : label ? [{ text: label, bold: true }] : content
  })
}

/** Reuse the import's explicit field paths; no fuzzy header matching or overflow cells. */
function projectMappedTable(block: Extract<Block, { type: "table" }>, source: Element, mappings: readonly TableMapEntry[]): Extract<Block, { type: "table" }> {
  const headers = wKids(wKids(source, "tr")[0], "tc").map((cell) => wAll(cell, "t").map((t) => t.textContent ?? "").join(""))
  return projectTableColumns(block, headers, mappings)
}

/**
 * Bảng FlintFlow ⇒ đúng cột của bảng mẫu (`headers` = hàng tiêu đề của bảng trong file upload): cột mẫu không có dữ liệu để
 * trống, cột FlintFlow mẫu không có thì bỏ. FLF-379: bản xem trước của dự án mẫu cố định dùng chung hàm này để hiện đúng cột
 * như bản xuất. Không ghép được ⇒ ném `TEMPLATE_LAYOUT_UNAVAILABLE`.
 */
export function projectTableColumns(block: Extract<Block, { type: "table" }>, headers: readonly string[], mappings: readonly TableMapEntry[]): Extract<Block, { type: "table" }> {
  if (!mappings.length || headers.every((h) => block.header.some((c) => columnKey(c.map((r) => r.text).join("")) === columnKey(h)))) return block
  const entities = new Set(mappings.flatMap((m) => m.field_path ? [m.field_path.split("[].")[0]] : []))
  const fieldOf = (definition: (typeof TABLE_ENTITIES)[number], text: string) =>
    definition.columns.find((col) => col.headers.some((h) => columnKey(h) === columnKey(text)))?.field
  // FLF-372: bảng của bản ghi import trước khi từ điển có thực thể này (table_map không mang field) ⇒ ghép theo tên cột của
  // từ điển: thực thể mà mọi cột FlintFlow in ra và ít nhất một cột của mẫu đều có tên trong từ điển
  const byDictionary = entities.size === 0
    ? TABLE_ENTITIES.find((def) => block.header.every((cell) => fieldOf(def, cell.map((r) => r.text).join(""))) && headers.some((h) => fieldOf(def, h)))
    : undefined
  if (entities.size !== 1 && !byDictionary) unavailable("Source table field mapping is ambiguous")
  const [entity] = entities
  const definition = byDictionary ?? TABLE_ENTITIES.find((entry) => entry.entity === entity)
  if (!definition) unavailable("Source table entity has no renderer")
  const generated = block.header.map((cell) => fieldOf(definition!, cell.map((r) => r.text).join("")))
  const claimed = new Set(mappings.flatMap((m) => (m.field_path ? [m.field_path.split("[].")[1]] : [])))
  const indexes = headers.map((header, column) => {
    const mapping = mappings.find((m) => m.column_index === column)
    // P07: cột của mẫu mà bản ghi import chưa gán field (từ điển lúc đó chưa có "Message Type" / "Context") ⇒ nhận theo tên
    // cột của từ điển cùng thực thể, để dữ liệu mới của Spine vào đúng cột thay vì ô trống
    const unmapped = () => {
      const guess = fieldOf(definition!, header)
      return guess && !claimed.has(guess) ? guess : undefined
    }
    const field = byDictionary ? fieldOf(byDictionary, header) : (mapping?.field_path?.split("[].")[1] ?? unmapped())
    if (mapping?.role === "row_no") return -2
    // FLF-372: cột của mẫu mà FlintFlow không có dữ liệu ("Thuộc tính chính", "Yêu cầu liên quan") ⇒ để trống, giữ bố cục mẫu
    return field ? generated.indexOf(field) : -1
  })
  if (!indexes.some((index) => index >= 0)) unavailable("Source table has no column with a generated field")
  return {
    type: "table",
    header: headers.map((text) => [{ text }]),
    rows: block.rows.map((row, i) => indexes.map((index) => (index === -2 ? [{ text: String(i + 1) }] : index >= 0 ? (row[index] ?? []) : [])))
  }
}

function table(xml: Document, block: Extract<Block, { type: "table" }>, source?: Element, pattern?: Element, bodyStyleId?: string): Element {
  const tbl = source ? source.cloneNode(true) as Element : wEl(xml, "tbl")
  const rows = wKids(tbl, "tr")
  if (source && !rows.length) unavailable("Template table has no row pattern")
  if (source && wAll(source, "tbl").length) unavailable("Nested source tables require an explicit nested binding")
  if (source && wAll(source, "p").some(hasOpaqueContent)) unavailable("Source table objects or fields cannot be safely replaced")
  const spanOf = (cell: Element) => Math.max(1, Number(wAttr(wKid(wKid(cell, "tcPr") ?? cell, "gridSpan"), "val")) || 1)
  const headerCells = rows[0] ? wKids(rows[0], "tc") : []
  const headerPositions: number[] = []
  let gridWidth = 0
  for (const cell of headerCells) { headerPositions.push(gridWidth); gridWidth += spanOf(cell) }
  if (source && wAll(source, "vMerge").length && block.rows.length !== rows.length - 1) unavailable("A vertically merged row group cannot be repeated as independent records")
  for (const row of rows) tbl.removeChild(row)
  let content = [block.header, ...block.rows]
  const columns = Math.max(0, ...content.map((r) => r.length))
  const sourceColumns = rows[0] ? wKids(rows[0], "tc").length : columns
  if (source && sourceColumns) {
    // Word tách một chữ thành nhiều run (dấu tiếng Việt, sửa chính tả) ⇒ ghép không chèn dấu cách ("Thu"+"ật ng"+"ữ")
    const sourceHeaders = wKids(rows[0], "tc").map((cell) => wAll(cell, "t").map((t) => t.textContent ?? "").join("").trim())
    const generatedHeaders = block.header.map((cell) => cell.map((run) => run.text).join("").trim())
    // Exact header binding only. Ambiguous/missing columns must never be dumped
    // into the last cell or matched by generic words like "name" or "id".
    const mapping = generatedHeaders.map((header) => {
      const matches = sourceHeaders.map((text, i) => columnKey(text) === columnKey(header) ? i : -1).filter((i) => i >= 0)
      return matches.length === 1 ? headerPositions[matches[0]] : -1
    })
    // FLF-372: cột FlintFlow mà mẫu không có (Thuật ngữ thêm "Tiếng Việt") ⇒ mẫu bắt buộc không in cột đó (dữ liệu vẫn ở
    // Spine) thay vì hỏng cả lượt tạo bản; không khớp cột nào / hai cột cùng một cột gốc mới là lỗi
    const bound = mapping.filter((i) => i >= 0)
    if (!bound.length || new Set(bound).size !== bound.length) unavailable("Generated table columns do not match the source table")
    content = [sourceHeaders.map((text) => [{ text }]), ...block.rows.map((cells) => {
      const projected: InlineRun[][] = Array.from({ length: gridWidth }, () => [])
      cells.forEach((runs, index) => {
        const target = mapping[index] ?? -1
        if (target < 0) return // cột mẫu không có — không in (xem trên)
        const dest = projected[target]
        if (dest.length) dest.push({ text: "\n" })
        dest.push(...runs)
      })
      return projected
    })]
  }
  content.forEach((cells, i) => {
    const rowPattern = rows[Math.min(i, rows.length - 1)]
    const row = rowPattern ? rowPattern.cloneNode(true) as Element : wEl(xml, "tr")
    if (source && i === 0) { tbl.appendChild(row); return }
    const originalCells = wKids(row, "tc")
    for (const cell of originalCells) row.removeChild(cell)
    let logicalColumn = Number(wAttr(wKid(wKid(row, "trPr") ?? row, "gridBefore"), "val")) || 0
    for (let col = 0; col < (source ? originalCells.length : columns); col++) {
      const sourceCell = originalCells[col] ?? originalCells[originalCells.length - 1]
      const cell = sourceCell ? sourceCell.cloneNode(true) as Element : wEl(xml, "tc")
      const span = sourceCell ? spanOf(sourceCell) : 1
      const runs = cells.slice(logicalColumn, logicalColumn + span).flatMap((value, j) => [...(j && value.length ? [{ text: "\n" }] : []), ...value])
      logicalColumn += span
      const merge = wKid(wKid(cell, "tcPr") ?? cell, "vMerge")
      if (merge && wAttr(merge, "val") !== "restart" && runs.some((r) => r.text.trim())) unavailable("A vertical merge continuation cannot hide an independent value")
      const cellPattern = bodyPatternFor(wKids(cell, "p")[0], bodyStyleId) ?? pattern
      for (const child of wKids(cell)) if (!isW(child, "tcPr")) cell.removeChild(child)
      cell.appendChild(paragraph(xml, runs, cellPattern)); row.appendChild(cell)
    }
    if (source && logicalColumn + (Number(wAttr(wKid(wKid(row, "trPr") ?? row, "gridAfter"), "val")) || 0) !== gridWidth) unavailable("Source table row does not align with its logical grid")
    tbl.appendChild(row)
  })
  return tbl
}

/**
 * FLF-379: bước đặt cột của `table()` (ghép đúng tên cột, cột FlintFlow mẫu không có thì bỏ) ở dạng thuần cho bản xem trước —
 * một ô mỗi cột mẫu (không tính gộp ô). Không khớp cột nào / hai cột cùng một cột mẫu ⇒ ném như `table()`.
 */
export function fitTableToHeaders(block: Extract<Block, { type: "table" }>, headers: readonly string[]): Extract<Block, { type: "table" }> {
  const sourceHeaders = headers.map((h) => h.trim())
  const mapping = block.header.map((cell) => {
    const header = cell.map((run) => run.text).join("").trim()
    const matches = sourceHeaders.map((text, i) => (columnKey(text) === columnKey(header) ? i : -1)).filter((i) => i >= 0)
    return matches.length === 1 ? matches[0] : -1
  })
  const bound = mapping.filter((i) => i >= 0)
  if (!bound.length || new Set(bound).size !== bound.length) unavailable("Generated table columns do not match the source table")
  return {
    ...block,
    header: sourceHeaders.map((text) => [{ text }]),
    rows: block.rows.map((cells) => {
      const projected: InlineRun[][] = sourceHeaders.map(() => [])
      cells.forEach((runs, index) => {
        const target = mapping[index] ?? -1
        if (target < 0) return
        if (projected[target].length) projected[target].push({ text: "\n" })
        projected[target].push(...runs)
      })
      return projected
    })
  }
}

function columnKey(header: string): string {
  return header.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim()
}

async function image(pkg: DocxPackage, xml: Document, doc: RenderedDocument, block: Extract<Block, { type: "image" }>, drawingIds: { next: number }, language: DocumentLanguage | undefined, styles: Document | null): Promise<Element[]> {
  const scratch = await parseDocument(await writeDocx({ ...doc, flagsAppendix: undefined, sections: [{ id: "image", number: "", heading: "Image", level: 1, blocks: [block] }] }))
  const imageBlock = scratch.blocks.find((b) => b.kind === "image")
  if (!imageBlock) return unavailable("Image drawing could not be generated")
  const p = xml.importNode(imageBlock.element, true) as Element
  // Scratch import assigns block bookmarks; those IDs belong to the scratch package only.
  for (const local of ["bookmarkStart", "bookmarkEnd"]) for (const bookmark of wAll(p, local)) bookmark.parentNode?.removeChild(bookmark)
  const blips = Array.from(p.getElementsByTagNameNS("http://schemas.openxmlformats.org/drawingml/2006/main", "blip"))
  for (const blip of blips) {
    const oldId = blip.getAttributeNS(NS.r, "embed") ?? ""
    const target = await scratch.pkg.resolveRelationship(MAIN_PART, oldId)
    const bytes = target && await scratch.pkg.binary(target)
    if (!target || !bytes) return unavailable("Image media missing")
    const extension = target.split(".").pop() ?? "png"
    let i = 1
    while (pkg.has(`word/media/flintflow${i}.${extension}`)) i++
    const name = `word/media/flintflow${i}.${extension}`
    await pkg.addBinaryPart(name, bytes, extension === "jpg" || extension === "jpeg" ? "image/jpeg" : "image/png")
    const id = await pkg.addRelationship(MAIN_PART, `${NS.r}/image`, name.slice(5))
    blip.setAttributeNS(NS.r, "r:embed", id)
  }
  const wp = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
  for (const prop of Array.from(p.getElementsByTagNameNS(wp, "docPr"))) prop.setAttribute("id", String(drawingIds.next++))
  if (!block.caption) return [p]
  // Tên hình FlintFlow `Figure NN - <tên>` dưới ảnh; số ghi ở `numberFigureCaptions` theo thứ tự tài liệu khi xong mọi mục
  keepWithNext(xml, p)
  return [p, figureCaptionParagraph(xml, block.caption, language, styles)]
}

/** Replace across split runs while preserving every run's properties and surrounding text. */
const COVER_VERSION = /^(\s*(?:version|phiên bản)\s*:\s*)\S.*$/i
const COVER_DATE = /^(\s*(?:date|ngày)\s*:\s*)\S.*$/i
const COVER_BANNERS = new Set(Object.values(WRITER_TEXT).flatMap((t) => [t.baselineBanner, t.draftBanner]).concat("DRAFT").map((t) => t.toUpperCase()))

/** Đặt chữ của đoạn: chữ vào run đầu (giữ định dạng run đó), các run sau để trống. */
function setParagraphText(p: Element, text: string): void {
  const texts = wAll(p, "t")
  if (!texts.length) return
  texts[0].textContent = text
  texts[0].setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve")
  for (const t of texts.slice(1)) t.textContent = ""
}

/**
 * FLF-530: bìa (đoạn đứng trước heading đầu tiên) của dự án có sẵn — chỉ dòng đúng dạng "Version: …" / "Phiên bản: …", "Date: …" /
 * "Ngày: …" và nhãn bản ("BASELINE", "WORKING DRAFT - NOT BASELINED"…) được cập nhật theo bản đang xuất; chữ khác của bìa giữ nguyên.
 */
function refreshSourceCover(xml: Document, firstHeading: Element | undefined, doc: RenderedDocument): void {
  const body = wKid(xml.documentElement, "body")
  if (!body || !firstHeading) return
  const isDraft = doc.source === "draft" || doc.watermark === "DRAFT"
  for (const p of wKids(body)) {
    if (p === firstHeading) break
    if (!isW(p, "p")) continue
    const text = wAll(p, "t").map((t) => t.textContent ?? "").join("")
    const version = COVER_VERSION.exec(text)
    const date = COVER_DATE.exec(text)
    let next: string | null = null
    if (version) next = `${version[1]}${doc.version}`
    else if (date) next = `${date[1]}${doc.generatedAt.slice(0, 10)}`
    else if (COVER_BANNERS.has(text.trim().toUpperCase())) {
      const vi = /[À-ỹ]/.test(text)
      next = isDraft ? WRITER_TEXT[vi ? "vi" : "en"].draftBanner : WRITER_TEXT.en.baselineBanner
    }
    if (next !== null && next !== text) setParagraphText(p, next)
  }
}

function replacePlaceholders(xml: Document, replacements: Record<string, string>): void {
  for (const p of wAll(xml, "p")) {
    const texts = wAll(p, "t")
    for (const [needle, value] of Object.entries(replacements)) {
      let joined = texts.map((t) => t.textContent ?? "").join("")
      let start: number
      while ((start = joined.indexOf(needle)) >= 0) {
        let offset = 0
        const end = start + needle.length
        for (const t of texts) {
          const text = t.textContent ?? "", from = offset, to = offset + text.length
          offset = to
          if (to <= start || from >= end) continue
          t.textContent = text.slice(0, Math.max(0, start - from)) + (from <= start ? value : "") + text.slice(Math.min(text.length, end - from))
          t.setAttribute("xml:space", "preserve")
        }
        joined = texts.map((t) => t.textContent ?? "").join("")
        if (value.includes(needle)) break
      }
    }
  }
}
