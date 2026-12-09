/**
 * Số trang của danh mục hình / bảng (`figure-table-list-docx.ts`) ghi sẵn trong file Word: Word không tự tính `PAGEREF` khi mở file
 * nên kết quả rỗng là dòng không có số. Dàn trang một bản sao đã đánh dấu qua LibreOffice (Gotenberg — cùng bộ chuyển của xuất PDF),
 * đọc số trang LibreOffice tính cho từng dòng rồi ghi vào kết quả trường của file thật. Không dàn trang được (Gotenberg tắt / lỗi) ⇒
 * trả nguyên file: link vẫn đúng, chỉ thiếu số như trước.
 */

import { DocxPackage, MAIN_PART } from "../docx-ooxml/index.js"
import { docxToPdf } from "../../shared/pdf/gotenberg.client.js"
import { readPdfPages } from "../../shared/utils/pdf-text.js"
import { fillListPages, hasFigureTableListEntries, listPagesAllMissing, listPagesFromText, markListEntriesForPaging } from "./figure-table-list-docx.js"

export interface ListPagesDeps {
  toPdf?: (docx: Buffer) => Promise<Buffer>
  pageTexts?: (pdf: Buffer) => Promise<string[]>
}

export const withFigureTableListPages = async (docx: Buffer, deps: ListPagesDeps = {}): Promise<Buffer> => {
  try {
    const pkg = await DocxPackage.load(docx)
    const xml = await pkg.requireXml(MAIN_PART)
    if (!hasFigureTableListEntries(xml)) return docx
    const probe = await DocxPackage.load(docx)
    if (markListEntriesForPaging(await probe.requireXml(MAIN_PART)) === 0) return docx
    const toPdf = deps.toPdf ?? ((file: Buffer) => docxToPdf(file, "figure-table-lists.docx"))
    const pdf = await toPdf(await probe.toBuffer())
    const pages = listPagesFromText(await (deps.pageTexts ?? readPdfPages)(pdf))
    if (fillListPages(xml, pages) === 0) return docx
    return await pkg.toBuffer()
  } catch (err) {
    console.warn(`[figure-table-lists] không dàn trang được để ghi số trang danh mục hình / bảng: ${err instanceof Error ? err.message : String(err)}`)
    return docx
  }
}

/**
 * File có danh mục hình / bảng mà không dòng nào có số trang ⇒ lượt dàn trang đã không chạy (Gotenberg tắt / quá hạn). Cache file
 * version không giữ bản này để lần tải sau dựng lại có số.
 */
export const figureTableListPagesMissing = async (docx: Buffer): Promise<boolean> => {
  try {
    return listPagesAllMissing(await (await DocxPackage.load(docx)).requireXml(MAIN_PART))
  } catch {
    return false
  }
}
