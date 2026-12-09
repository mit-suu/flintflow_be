/**
 * Danh mục hình / danh mục bảng (Table of Figures, Table of Tables…): mục Word tự sinh từ các dòng tên hình / tên bảng của tài liệu,
 * không phải mục yêu cầu cần soạn. Dùng chung cho so cấu trúc đích (import), luật Code (cờ mục trống) và bản in (dựng lại danh sách).
 */

export type FigureTableListKind = "figure" | "table"

const FIGURE_LIST_TITLES: ReadonlySet<string> = new Set([
  "table of figures", "list of figures", "list of illustrations", "danh mục hình", "danh mục hình ảnh", "danh sách hình"
])
const TABLE_LIST_TITLES: ReadonlySet<string> = new Set([
  "table of tables", "list of tables", "danh mục bảng", "danh mục bảng biểu", "danh sách bảng"
])

/** Bỏ số mục gõ tay ("1.", "II.") ở đầu, gộp khoảng trắng, NFC, chữ thường. */
export const normalizeHeadingTitle = (text: string): string =>
  text.trim().replace(/^[\dIVXivx]+(\.[\dIVXivx]+)*\.?\s+/, "").replace(/\s+/g, " ").normalize("NFC").toLowerCase()

/** Heading là danh mục hình hay danh mục bảng; không phải ⇒ `null`. */
export const figureTableListKind = (headingText: string): FigureTableListKind | null => {
  const title = normalizeHeadingTitle(headingText)
  return FIGURE_LIST_TITLES.has(title) ? "figure" : TABLE_LIST_TITLES.has(title) ? "table" : null
}

export const isFigureTableListHeading = (headingText: string): boolean => figureTableListKind(headingText) !== null
