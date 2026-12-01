/**
 * Hồ sơ luật cờ của mode 1 — cấu hình một chỗ (plan §6 2C, P0 báo cáo §3.1). FLF-171.
 * Spine mode 1 là chỉ mục trích từ tài liệu có sẵn: không có step, SRS thật thường thiếu mảng, viết tiếng Việt…
 * - Loại: luật gắn với quy trình sinh của mode 2 hoặc bắn hàng loạt vô nghĩa.
 * - Hạ đỏ ⇒ vàng: chỉ còn quan hệ use case (vòng include/extend của file nhập). Thiếu số đo NFR là đỏ như mọi chế độ.
 * - Mode 1 v2 (D6, FLF-183) từng giữ `section_empty` đỏ (mọi đầu mục mẫu FPT là cốt lõi). Từ 2026-10-06 bản xuất theo
 *   template người dùng upload nên mục FPT không bắt buộc ⇒ bỏ `section_empty` (FLF-312: gap report cũng không liệt kê mục FPT thiếu).
 * Giữ nguyên: `dead_reference`, `render_error`, `diagram_stale`, `unconfirmed_assumption` (đỏ) và các luật
 * cardinality vàng còn lại.
 */

import type { RuleProfile } from "../spine/deterministic-check.js"

export const MODE1_RULE_PROFILE: RuleProfile = Object.freeze({
  exclude: new Set([
    // mảng rỗng đưa vào gap report dạng "section thiếu", không chặn baseline v0 / release
    "array_empty",
    // mục FPT không bắt buộc ở mode 1 (bản xuất theo template upload)
    "section_empty",
    "section_stale_at_baseline",
    "section_awaiting_reaccept",
    "screen_pending_at_baseline",
    // luồng màn trích từ tài liệu có sẵn thường không đủ cạnh/liên kết actor — chỉ giữ cờ vàng `orphan_screen`
    "orphan_screen_at_baseline",
    // ERD trích từ tài liệu có sẵn hay thiếu quan hệ — chỉ giữ cờ vàng `orphan_entity`
    "orphan_entity_at_baseline",
    // SRS tiếng Việt là hợp lệ ở mode 1
    "non_english_content",
    // tài liệu hiếm liên kết UC ↔ function
    "usecase_no_function",
    // U1/U4/U5/U6 gắn chính tả tiếng Anh ⇒ bắn gần như mọi use case của một SRS tiếng Việt,
    // vốn hợp lệ ở mode 1. Luật ngữ nghĩa (usecase_name_semantic) vẫn chạy.
    "usecase_name_style",
    // tên hệ thống lấy từ bìa tài liệu khách — không đòi chốt tên tiếng Anh riêng
    "system_name_missing",
    // nguồn chỉ đòi với yêu cầu do AI soạn; yêu cầu trích từ file có sẵn lấy nguồn là chính file đó
    "source_missing"
  ]),
  // `release.service.ts` lọc cờ đỏ KHÔNG trừ `waived_by_user`, nên để nguyên đỏ thì một SRS nhập
  // có vòng include/extend sẽ không bao giờ release được và waive cũng vô ích.
  // NFR thiếu số đo KHÔNG còn hạ vàng (business-flow §2: tầng 3 theo luật ⇒ đỏ); lối sửa là change request (hàng việc chờ quyết).
  downgrade: new Set(["usecase_relation_invalid"]),
  // FLF-213: mode 2 chỉ soi mục trống khi bước sở hữu đã chốt (đang ở S-3 thì §4.x trống là đúng kế
  // hoạch). Mode 1 không có "chưa tới lượt": cả tài liệu vào một lượt, `steps[]` suy ra từ chính file
  // (đầu mục thiếu ⇒ `pending`), nên gác theo step sẽ giấu đúng những mục D6 cần báo là gap.
  skipOwnerStepGate: true
})

/** Rule id của cờ vàng do AI đặt ở mode 1 (không bị recompute tất định đóng — `MODEL_OWNED_RULES`). */
export const IMPORT_SEMANTIC_RULE = "import_semantic"
/** Mode 1 v3 phase 5: ảnh ở mục diagram không đọc được thành dữ liệu (loại khác / EMF…) — giữ ảnh gốc, cờ vàng. */
export const IMPORT_IMAGE_RULE = "import_image_unread"
/** FLF-252: quyền của ma trận phân quyền không khớp màn / vai trò nào ⇒ không vào Spine, cờ vàng báo phần bị bỏ. */
export const IMPORT_UNRESOLVED_RULE = "import_unresolved_ref"
/**
 * FLF-343: chỗ độ tin thấp được tự nhận vào baseline 0.1 (mode 1 một mạch) — field I-4 độ tin < 0.7 / đọc từ ảnh, heading /
 * cột bảng I-3 độ tin < 0.8. Cờ vàng "Cần xem" mang đường dẫn phần tử (`target_id`), hiện ở trang tạo CR; sai thì sửa bằng CR.
 */
export const IMPORT_NEEDS_REVIEW_RULE = "import_needs_review"
/**
 * BF §3.1.1: cờ "Cần xem" của đoạn AI không chắc là chữ hướng dẫn mang `target_id` = tiền tố này + id block. Chỉ cờ này có hai
 * hành động Xoá đoạn này / Giữ nguyên (`flags/:flagId/remove-guidance`, `keep-guidance`).
 */
export const GUIDANCE_TARGET_PREFIX = "guidance:"
/**
 * FLF-363 (D2): tên heading giống một mục mà nội dung dưới nó là của mục khác — heading đã xếp theo nội dung (độ tin ≤ 0.75).
 * Cờ vàng "Tiêu đề và nội dung khác nhau" nêu cả hai mục; sai thì sửa bằng CR. Thay cờ "Cần xem" của heading đó.
 */
export const IMPORT_TITLE_CONTENT_RULE = "import_title_content_mismatch"
export const CR_CONSISTENCY_RULE = "cr_consistency"
