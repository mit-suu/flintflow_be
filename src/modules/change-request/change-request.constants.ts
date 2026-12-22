/** Hằng số change request mode 1 — không phụ thuộc mongoose (DTO, FE types dùng chung). FLF-171, plan §5.4. */

/** Nguồn của CR (UC-48): bắt buộc, để truy vết yêu cầu sửa đến từ đâu. */
/** `chat` (FLF-182): CR tự tạo từ lệnh sửa trong chat sau baseline v1 (mode 1 v2, D3). */
/** `reference_document` (FLF-338): CR tạo từ danh sách rút yêu cầu của tài liệu thô — `ref` = tên tài liệu + mã đoạn. */
/** `revert` (BF §3.2 hoàn tác): CR tạo từ "hoàn tác CR-xxx" — `source.ref` = mã CR gốc; vị trí dựng từ `before` của các Change của CR đó. */
/** `template_migration`: CR do hệ thống tạo khi áp dụng một lần đổi mẫu — chỉ đường ghi riêng của `template-migration` sinh ra, client không tạo được. */
export const CR_SOURCE_KINDS = ["stakeholder_email", "meeting_minutes", "gap_report", "reupload", "viewer_comment", "verbal", "chat", "reference_document", "template_migration", "revert"] as const
export type CrSourceKind = (typeof CR_SOURCE_KINDS)[number]

/**
 * Nguồn nhận khi **tạo** CR mới — đúng 6 nguồn của BPMN 3.1 (email stakeholder, biên bản, gap, re-upload, comment
 * Viewer, yêu cầu miệng có tên). Mode 1 v3: không tạo CR nguồn `chat` nữa (lệnh trong chat là yêu cầu miệng);
 * `chat` chỉ còn trong `CR_SOURCE_KINDS` để đọc CR cũ.
 */
export const NEW_CR_SOURCE_KINDS = ["stakeholder_email", "meeting_minutes", "gap_report", "reupload", "viewer_comment", "verbal", "reference_document"] as const satisfies readonly CrSourceKind[]

/** Cách C-3 tìm ra vị trí (nút 3.4): đích + phần tử tham chiếu tới đích (Spine), phần tử nhắc mã/tên của đích, từ khoá. */
/** `preview` (mode 1 v3): phần tử bị op của bản xem trước đính kèm CR chạm tới. */
/**
 * `diagram` (§4.13): phần nối giữ **sơ đồ gốc** của người dùng mà CR chạm tới dữ liệu (hoặc nhắm mục) của nó. Đề xuất do
 * code tính, không qua AI: dữ liệu sau CR lệch hình ⇒ `edit` bỏ ảnh gốc (bản render in sơ đồ PlantUML), không ⇒ `not_related`.
 */
/**
 * `vector` (hybrid retrieval): phần tử gần nghĩa với CR theo Atlas Vector Search (`embedding/vector-search.ts`) — thay nguồn
 * `keyword` khi index embedding dùng được; điểm nằm ở `vector_score` của vị trí.
 */
/**
 * `count` (FLF-473): phần tử mang câu đếm số phần tử trong văn xuôi ("Hệ thống có 10 use case") mà CR làm đổi đúng
 * số phần tử của loại đó (thêm/xoá) — `count-mentions.ts`. Không qua AI để tìm, số đúng do code đếm (C-4 đưa vào prompt).
 */
export const LOCATION_FOUND_BY = ["spine_link", "mention", "keyword", "preview", "diagram", "vector", "count"] as const
export type LocationFoundBy = (typeof LOCATION_FOUND_BY)[number]

/** Kết luận của C-4 cho từng vị trí (nút 3.6, UC-81). Vị trí chưa kết luận chặn nộp (CR_LOCATION_UNCONCLUDED). */
export const LOCATION_CONCLUSIONS = ["edit", "comment", "not_related"] as const
export type LocationConclusion = (typeof LOCATION_CONCLUSIONS)[number]

export const GROUP_DECISIONS = ["pending", "approved", "rejected"] as const
export type GroupDecision = (typeof GROUP_DECISIONS)[number]

/** `CR-001`, `CR-002`… theo project (C-1, atomic counter). */
export const CR_ID_PATTERN = /^CR-\d{3,}$/
export const formatCrId = (seq: number): string => `CR-${String(seq).padStart(3, "0")}`

/**
 * Tài liệu bổ sung của CR (mode 1 v3 phase 7): người dùng dán chữ / upload file để AI có dữ kiện viết nội dung.
 * `text` = chữ gõ/dán, `file` = chữ tách từ .docx/.pdf/.txt/.md, `image` = chữ + mô tả Gemini đọc từ ảnh.
 */
export const CR_MATERIAL_KINDS = ["text", "file", "image"] as const
export type CrMaterialKind = (typeof CR_MATERIAL_KINDS)[number]
export const CR_MAX_MATERIALS = 10
/** FLF-445: số cờ tối đa một CR tạo từ nhóm cờ; nhóm lớn hơn thì tách. */
export const CR_MAX_FLAG_IDS = 50
/** Chữ giữ lại mỗi tài liệu; dài hơn ⇒ cắt, `truncated = true`. */
export const CR_MATERIAL_MAX_CHARS = 20_000
export const MATERIAL_ID_PATTERN = /^M\d{2,}$/
export const formatMaterialId = (seq: number): string => `M${String(seq).padStart(2, "0")}`
/** Chuẩn hoá chữ tài liệu bổ sung: bỏ khoảng trắng thừa, cắt ở `CR_MATERIAL_MAX_CHARS`. */
export const clipMaterialText = (raw: string): { text: string; truncated: boolean } => {
  const text = raw.replace(/\r\n?/g, "\n").replace(/\n{3,}/g, "\n\n").trim()
  return text.length > CR_MATERIAL_MAX_CHARS ? { text: text.slice(0, CR_MATERIAL_MAX_CHARS), truncated: true } : { text, truncated: false }
}

/**
 * FLF-517: trần ký tự giá trị một vị trí trong prompt C-4. Cũ 2500 cắt dở hầu hết chức năng (dự án thật: 51/55 chức năng > 2500,
 * dài nhất ~4400) ⇒ model không thấy hết `normal` / `abnormal`, không dám ghi đè cả mảng nên chỉ ghi chú, vị trí "Chưa đạt".
 * Lô ≤ `PROPOSE_BATCH` vị trí nên prompt vẫn có trần. Mục riêng dài hơn trần đi đường sửa theo dòng (`block-edits.ts`).
 */
export const LOCATION_VALUE_CHARS = 6000
/** FLF-551: trần chữ của một mục riêng dài in dạng gọn (bảng thật 203 dòng ~41.000 ký tự gửi đủ); dài hơn ⇒ chỉ in dòng liên quan. */
export const LONG_SECTION_CHARS = 60_000

export const LOCATION_ID_PATTERN = /^L\d{3,}$/
export const GROUP_ID_PATTERN = /^G\d{2,}$/
