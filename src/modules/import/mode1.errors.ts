/**
 * Mã lỗi riêng của mode 1 (upload SRS có sẵn rồi sửa) — FLF-171, plan mode 1 §5.4.
 * Tài liệu: `docs/api/import-change-contract.md` §0.3. Mã chung (VALIDATION_ERROR, UNAUTHORIZED,
 * INSUFFICIENT_CREDIT, PROJECT_NOT_FOUND, SPINE_VERSION_CONFLICT, NOT_IMPLEMENTED…) giữ nguyên như
 * `pipeline.dto.ts`, không lặp lại ở đây.
 */

import { z } from "zod"
import { ApiError } from "../../shared/utils/api-error.js"

export const MODE1_ERROR_STATUS = {
  CR_SOURCE_REQUIRED: 400,
  /** FLF-445: `flag_ids` của CR có cờ đã đóng, đã "giữ nguyên" hoặc đã bỏ qua — `meta.flag_ids`. */
  FLAG_NOT_OPEN: 400,
  /** FLF-445: nhóm cờ chạm nhiều phần tử hơn trần vị trí một CR (`MAX_LOCATIONS`) — tách nhóm nhỏ hơn. */
  CR_TOO_MANY_LOCATIONS: 400,
  IMPORT_NOT_FOUND: 404,
  DOC_VERSION_NOT_FOUND: 404,
  CR_NOT_FOUND: 404,
  STEP_NOT_IN_PLAN: 404,
  CR_LOCATION_NOT_FOUND: 404,
  CR_GROUP_NOT_FOUND: 404,
  /** FLF-524: chỗ có xung đột đã bị người khác xoá hẳn ⇒ không còn gì để "AI soạn lại", chỉ Bỏ yêu cầu. */
  CR_LOCATION_DELETED: 409,
  /** Mode 1 v3 phase 7: `material_id` không có trong CR. */
  CR_MATERIAL_NOT_FOUND: 404,
  PROJECT_MODE_MISMATCH: 409,
  IMPORT_NEEDS_LATEST_CONFIRM: 409,
  IMPORT_INVALID_STATE: 409,
  /** FLF-461 (BF 2.9a): xác nhận bố cục khi còn mục cần soạn (chưa tới 2.9a) — `meta.remaining`. */
  LAYOUT_NOT_READY: 409,
  /** FLF-461 (BF 2.10): chế độ 4 ký baseline khi chưa xác nhận bố cục mới (hoặc bố cục đã đổi sau xác nhận). */
  LAYOUT_NOT_CONFIRMED: 409,
  CR_REQUIRES_BASELINE: 409,
  CR_INVALID_TRANSITION: 409,
  /** FLF-186: phần tử Spine đang được CR khác giữ khoá (thay `BLOCK_LOCKED` theo block docx). */
  PATH_LOCKED: 409,
  CR_LOCATION_UNCONCLUDED: 409,
  /** C-3 không tìm được phần tử Spine nào (mô tả CR không trỏ vào phần tử / mục nào điền được). */
  CR_NO_LOCATIONS: 409,
  /** Nộp mà mọi vị trí đều `not_related` ⇒ không có group nào để duyệt; cho qua thì CR kẹt ở `in_review`. */
  CR_NOTHING_TO_APPROVE: 409,
  /** 3.9 sửa trong step sở hữu: vị trí thuộc mục riêng (`custom:*`), không có step sở hữu. */
  CR_NO_OWNER_STEP: 409,
  /** FLF-375: chấp nhận một chỗ mà AI chưa soạn đề xuất / ghi chú — người dùng gõ hướng sửa, không gõ thay AI. */
  CR_NO_PROPOSAL: 409,
  /** FLF-186: giá trị tại path đã đổi kể từ lúc đề xuất (thay `CR_OLD_TEXT_MISMATCH`). */
  CR_VALUE_CHANGED: 409,
  /** Mode 1 v3 phase 7: CR đã có đủ số tài liệu bổ sung tối đa (`CR_MAX_MATERIALS`). */
  CR_MATERIAL_LIMIT: 409,
  CHANGE_REQUIRES_CR: 409,
  /** FLF-330 C-7: gói thay đổi đang chờ Lead duyệt ⇒ bản nháp khoá (tạo / xác nhận / gộp CR đều chặn). */
  PACKAGE_PENDING: 409,
  /** FLF-330: gửi duyệt khi chưa có CR nào ghi vào bản nháp kể từ lần phát hành trước. */
  PACKAGE_EMPTY: 409,
  /** FLF-466: phát hành khi nội dung (không tính cờ) đã đổi kể từ lúc gửi duyệt gói ⇒ Lead duyệt không đúng bản đã gửi. */
  PACKAGE_CHANGED_AFTER_SUBMIT: 409,
  /** FLF-182: tắt bước luôn chạy (ghép / kiểm tra tài liệu) hoặc step đã có dữ liệu. */
  CORE_STEP_REQUIRED: 409,
  /** Mode 1 v3 (BPMN Flow 1): không chạy step / gate / bật-tắt step, không ký baseline v1, không waive cờ. */
  MODE1_NO_STEPS: 409,
  MODE1_NO_SIGNOFF: 409,
  MODE1_NO_WAIVE: 409,
  /** FLF-265 (#1a): dự án mode 1 dùng ngôn ngữ của file upload — `PATCH /projects/:id/document-language` không đổi được. */
  DOCUMENT_LANGUAGE_LOCKED: 409,
  IMPORT_FILE_REJECTED: 422,
  IMPORT_STAMP_FOREIGN_PROJECT: 422,
  /** Mode 1 v3 (BPMN 1.4 chỉ cho file có stamp của project): re-upload file không stamp. */
  IMPORT_REUPLOAD_NO_STAMP: 422,
  RELEASE_RED_FLAGS_OPEN: 422,
  /** Mode 1 v3 phase 7: tài liệu bổ sung của CR không phải .docx/.pdf/.txt/.md/PNG/JPEG. */
  CR_MATERIAL_UNSUPPORTED: 422,
  /** Mode 1 v3 phase 7: tài liệu bổ sung không đọc ra chữ nào. */
  CR_MATERIAL_EMPTY: 422,
  /** FLF-338 (§3.6.1): quyết định duyệt danh sách rút thiếu / sai (bỏ không lý do, câu hỏi chưa trả lời, id lạ) — `meta.item_ids`. */
  EXTRACTION_DECISION_INVALID: 400,
  /** FLF-338: tài liệu chưa đọc ra chữ (parse lỗi / rỗng). */
  EXTRACTION_DOCUMENT_UNREADABLE: 422,
  /** FLF-338: danh sách đã duyệt — không rút lại, không duyệt lại. */
  EXTRACTION_ALREADY_APPROVED: 409,
  /** FLF-338: hết credit lúc rút. */
  EXTRACTION_INSUFFICIENT_CREDIT: 402,
  /** FLF-338: AI lỗi sau khi thử lại — credit đã hoàn. */
  EXTRACTION_FAILED: 502
} as const

export type Mode1ErrorCode = keyof typeof MODE1_ERROR_STATUS

export const mode1ErrorCodeSchema = z.enum(
  Object.keys(MODE1_ERROR_STATUS) as [Mode1ErrorCode, ...Mode1ErrorCode[]]
)

/** Lỗi mode 1 kèm `meta` (vd `PATH_LOCKED` ⇒ `{ locked: [{ path, cr_id }] }`). Controller đưa `meta` vào envelope. */
export class Mode1Error extends ApiError {
  readonly meta: Record<string, unknown> | undefined

  constructor(code: Mode1ErrorCode, message: string, meta?: Record<string, unknown>) {
    super(MODE1_ERROR_STATUS[code], message, code)
    this.meta = meta
  }
}
