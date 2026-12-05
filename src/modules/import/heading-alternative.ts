/**
 * Gợi ý mục thay thế cho heading của file mẫu (đổi mẫu / rà mapping). Tách khỏi model để model khác (bản mẫu org) dùng schema
 * mà không kéo theo `TemplateProfile` (test hay mock nguyên module model).
 */

/** Một gợi ý mục thay thế cho heading: `matched_title` là tên chuẩn của mục khớp với chữ heading (FE dựng câu lý do từ đây). */
export interface HeadingAlternative {
  section_id: string
  score: number
  matched_title: string
}

/** Field schema của `HeadingAlternative` — dùng chung cho heading_map của profile và heading của bản mẫu org. */
export const headingAlternativeFields = {
  section_id: { type: String, required: true },
  score: { type: Number, required: true },
  matched_title: { type: String, required: true }
}
