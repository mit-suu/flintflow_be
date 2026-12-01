/**
 * Hằng số dùng chung của module import (model + DTO + FE types). Không phụ thuộc mongoose. FLF-171.
 */

/** Mã vấn đề preflight (I-1, nút 1.2). Nhận diện bằng magic bytes + nội dung, không bằng đuôi file (spike P0 §4.6). */
export const PREFLIGHT_ISSUE_CODES = [
  "NOT_DOCX",
  "CORRUPT_ZIP",
  "LEGACY_DOC",
  "FILE_ENCRYPTED",
  "FILE_TOO_LARGE",
  "EMPTY_DOCUMENT",
  "FOREIGN_TRACK_CHANGE",
  "FOREIGN_COMMENT",
  /** FLF-331 (I-1): Code không thấy dấu hiệu SRS / mẫu SRS (CV, hoá đơn, test plan…) — từ chối trước khi tốn credit đọc file. */
  "NOT_SRS",
  /** FLF-343: qua preflight nhưng tách file / khớp mẫu lỗi (cấu trúc XML lạ) — import không treo ở `parsing`. */
  "PARSE_FAILED"
] as const
export type PreflightIssueCode = (typeof PREFLIGHT_ISSUE_CODES)[number]

/**
 * Giới hạn dung lượng file upload mode 1. SRS thật ~200 trang kèm ảnh chụp màn hình dễ vượt 10 MB ⇒ 40 MB; phần giải
 * nén vẫn chặn ở `MAX_UNCOMPRESSED_BYTES` (200 MB — ảnh vốn đã nén nên file 40 MB giải nén thường dưới 100 MB).
 */
export const IMPORT_MAX_FILE_MB = 40
export const IMPORT_MAX_FILE_BYTES = IMPORT_MAX_FILE_MB * 1024 * 1024

/** Byte ⇒ MB làm tròn một chữ số cho câu báo người dùng (`12.3`). */
export const toMb = (bytes: number): string => (Math.round((bytes / (1024 * 1024)) * 10) / 10).toString()

/** Câu báo file quá lớn (preflight + 413 của multer): nêu giới hạn theo MB và cách nén ảnh trong Word. */
export const fileTooLargeMessage = (bytes?: number): string =>
  `${bytes === undefined ? "File" : `File nặng ${toMb(bytes)} MB,`} vượt giới hạn ${IMPORT_MAX_FILE_MB} MB. Hãy nén ảnh trong Word (File → Compress Pictures) hoặc tách phụ lục rồi tải lại.`

/** Author Track Changes/comment do FlintFlow ghi = mã CR (plan §1 nút 3.14). Tác giả khác ⇒ preflight từ chối. */
export const CR_AUTHOR_PATTERN = /^CR-\d{3,}(?=$|[\s(:])/
// FLF-466 (BF C-6): bản nháp CR mang tác giả `CR-012 (Tên BA)` — nhận mọi tác giả BẮT ĐẦU bằng mã CR (theo sau là hết chuỗi, khoảng trắng, `(` hoặc `:`);
// `CR-1` (ít hơn 3 số) và `CR-0123abc` vẫn là tác giả lạ.

/** Custom property stamp — cùng tên với `render/docx-writer.ts` (mode 2) để đọc được file do mode 2 xuất. */
export const STAMP_PROPERTY = {
  project_id: "flintflow_project_id",
  version: "flintflow_version",
  source: "flintflow_source",
  /** FLF-334: release gốc (`2.0`; `0` = chưa release, chỉ có bản import; mode 2: baseline gốc, không có ⇒ không ghi) — file cũ không có ⇒ `null`. */
  base_version: "flintflow_base_version",
  /** FLF-334: CR mới nhất đã ghi vào bản nháp (`CR-014`); release / không có ⇒ không ghi. */
  latest_cr: "flintflow_latest_cr",
  /** FLF-334: `release` | `draft`. */
  kind: "flintflow_kind",
  /** FLF-466: mã dự án ngắn (`P77049B`) mang trong tên file; file cũ không có ⇒ không đọc ra. */
  project_code: "flintflow_project_code"
} as const

/** FLF-334: loại bản trong stamp (`flintflow_kind`). */
export const STAMP_KINDS = ["release", "draft"] as const
export type StampKind = (typeof STAMP_KINDS)[number]

export const DOC_BLOCK_KINDS = [
  "heading",
  "paragraph",
  "list_item",
  "table",
  "table_row",
  "table_cell",
  "image",
  "caption",
  /** Textbox, SmartArt, field code, bảng lồng sâu… — giữ nguyên, không cho CR sửa (plan §10). */
  "unsupported"
] as const
export type DocBlockKind = (typeof DOC_BLOCK_KINDS)[number]

/** Tiền tố bookmark ẩn làm neo chính của block (G3 chốt sau P0): `_ff_B0001`. */
export const BLOCK_BOOKMARK_PREFIX = "_ff_"
/**
 * Neo của block bảng cấp 1 (FLF-178): `_fft_B0005`, đặt ở đầu đoạn đầu tiên của ô đầu tiên — bảng không có chỗ riêng
 * cho bookmark, còn bookmark trong đoạn thì Word giữ. Tiền tố khác `_ff_` để ô đầu vẫn giữ neo riêng của nó.
 */
export const TABLE_BOOKMARK_PREFIX = "_fft_"
export const BLOCK_ID_PATTERN = /^B\d{4,}$/

/** Thực thể có mã nhận diện được trong text (quét mention, I-2). */
export const MENTION_ENTITIES = ["use_case", "function", "nfr", "business_rule", "screen", "actor", "entity", "feature"] as const
export type MentionEntity = (typeof MENTION_ENTITIES)[number]

/** Ngưỡng độ tin (plan §6 2B/2C): mapping < 0.8 ⇒ 1.7; field < 0.7 ⇒ 1.9. */
export const MAPPING_CONFIDENCE_THRESHOLD = 0.8
export const FIELD_CONFIDENCE_THRESHOLD = 0.7

/**
 * Nguồn của field trích: `deterministic` = bảng khớp đủ cột (G7), `ai` = chữ, `vision` = đọc từ ảnh diagram
 * (mode 1 v3 phase 5 — Gemini).
 */
export const FIELD_ORIGINS = ["deterministic", "ai", "vision"] as const
export type FieldOrigin = (typeof FIELD_ORIGINS)[number]

/** Field phải qua màn 1.9: độ tin < 0.7, hoặc đọc từ ảnh (độ tin ảnh ≤ 0.7 — luôn để người dùng xác nhận). */
export const needsConfirm = (f: { confidence: number; origin?: string }): boolean => f.confidence < FIELD_CONFIDENCE_THRESHOLD || f.origin === "vision"

/** Trần độ tin của thực thể đọc từ ảnh. */
export const VISION_CONFIDENCE_CAP = 0.7

/** FLF-462 (bước 1.6): đoạn lớp 4 AI phân loại ở I-4 phải qua người xác nhận khi độ tin dưới ngưỡng field. */
/** Dấu trên `DocBlock.guidance_by`: người dùng chọn Giữ nguyên ở cờ đoạn nghi hướng dẫn ⇒ đoạn là nội dung, đọc lại mục không hỏi lại. */
export const USER_KEPT_GUIDANCE = "user-kept"

export const needsConfirmGuidance = (g: { confidence: number }): boolean => g.confidence < FIELD_CONFIDENCE_THRESHOLD

export const EXTRACTION_STATUSES = ["pending", "done", "failed"] as const
export type ExtractionStatus = (typeof EXTRACTION_STATUSES)[number]

export const REUPLOAD_CHANGES = ["added", "removed", "modified", "moved"] as const
export type ReuploadChange = (typeof REUPLOAD_CHANGES)[number]

/**
 * Cách nhận heading (I-3): styleId bị Word bản địa hoá nên đi qua tên style / outlineLvl; file không dùng style ⇒ mẫu số mục.
 * FLF-343 thêm: `toc` (tiêu đề trùng một dòng mục lục), `numbering` (đoạn đánh số tự động `numPr`, in đậm / chữ to, không phải
 * style danh sách), `format` (chữ to hơn thân bài rõ rệt, ngắn, không dấu câu cuối).
 */
export const HEADING_DETECTORS = ["style", "outline_level", "numbering_pattern", "user", "toc", "numbering", "format"] as const
export type HeadingDetector = (typeof HEADING_DETECTORS)[number]

/** Tín hiệu phụ của heading (FLF-343) — nâng trần độ tin của heading nhận theo số mục / định dạng. */
export const HEADING_SIGNALS = ["bold", "large", "toc", "numpr"] as const
export type HeadingSignal = (typeof HEADING_SIGNALS)[number]

/** Heading không khớp section nào của registry — giữ nguyên văn, không trích (I-3). */
export const UNMAPPED_SECTION = "unmapped"
