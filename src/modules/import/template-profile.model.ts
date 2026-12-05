/**
 * Template profile của tài liệu import: heading → section registry, cột bảng → field Spine (I-3, nút 1.6–1.7).
 * Một profile mỗi project. FLF-171, plan §5.2.
 * Heading nhận qua tên style/`outlineLvl` trong `styles.xml` (styleId bị Word bản địa hoá, vd `u1`) hoặc
 * theo mẫu số mục khi file không dùng style heading (spike P0 §4.2) — cách nhận ghi ở `detected_by`.
 */

import type { TemplateContextEntry } from "./template-context.js"
import mongoose, { Schema, Document } from "mongoose"
import type { RocRow } from "../render/rendered-document.types.js"
import type { CustomBlock, Spine } from "../spine/spine.types.js"
import type { SectionSegments } from "../spine/segment-hash.js"
import type { FunctionFieldValues, FunctionOriginalBlock } from "../render/function-original.js"
import { HEADING_DETECTORS, type HeadingDetector } from "./import.constants.js"
import type { TargetStructure } from "./target-structure.js"
import type { StructurePreview } from "./structure-preview.js"
import { headingAlternativeFields, type HeadingAlternative } from "./heading-alternative.js"

export type { HeadingAlternative } from "./heading-alternative.js"

export interface HeadingMapEntry {
  block_id: string
  heading_text: string
  /** Id section registry hoặc `"unmapped"`. */
  section_id: string
  confidence: number
  detected_by: HeadingDetector
  confirmed: boolean
  /**
   * FLF-343: mục độ tin thấp được tự nhận lúc tách file (mode 1 chạy một mạch, không dừng ở bước xác nhận mapping) — giữ
   * nguyên độ tin; finalize gắn cờ vàng "Cần xem" (`import_needs_review`). Người dùng xác nhận tay ⇒ không có.
   */
  auto_confirmed?: boolean
  /** FLF-460: người dùng đổi nhãn Ngoài phạm vi của heading này (màn đọc khung); không có = để hệ thống tự phân loại. */
  scope_label?: "out_of_scope" | "in_scope"
  /** FLF-460: người dùng tự chọn nhãn / phạm vi / xác nhận heading này (khác kết quả khớp tự động) - giữ lại khi tách lại file lúc Bắt đầu. */
  manual?: boolean
  /** FLF-363: phần của ngân hàng phần khớp theo tên (`part:ieee:references`) — nội bộ, không hiện cho người dùng. */
  template_section?: string | null
  /** FLF-363 (D2): mục theo tên khác mục theo nội dung — heading đã đổi theo nội dung; finalize bật cờ vàng. */
  content_mismatch?: ContentMismatch
  /**
   * FLF-278 trên FLF-336 (business-flow 1.3 / 1.5): chữ hướng dẫn của mẫu ngay dưới heading (`[Describe …]`, bỏ ngoặc,
   * ≤ 400 ký tự) — BA xem lúc xác nhận mapping; không phải nội dung. Thiếu = mẫu không ghi.
   */
  guidance?: string
  /** FLF-364: nguồn của `guidance` — chữ trong ngoặc, có / không kèm kiểu chữ hướng dẫn (màu / nghiêng / tô nền). */
  guidance_by?: "brackets" | "brackets+format"
  /** FLF-364: block chứa chữ hướng dẫn. */
  guidance_blocks?: string[]
  /** FLF-362: nhãn số Word tự đánh của heading ("2.1", "II.") — không nằm trong `heading_text`. */
  number_label?: string
  /**
   * Mục khác có điểm tên ≥ ngưỡng khớp cho heading này (tối đa 3, điểm giảm dần, không gồm `section_id` hiện tại) — gợi ý thay
   * thế ở màn đổi mẫu. Chỉ giữ ở heading `auto_confirmed` (`autoConfirmMapping`); thiếu = không có gợi ý.
   */
  alternatives?: HeadingAlternative[]
}

export interface ContentMismatch {
  by_title: string
  by_content: string
}

export interface TableMapEntry {
  block_id: string
  column_index: number
  header: string
  /** Vd `use_cases[].id`; `null` = cột không ánh xạ. */
  field_path: string | null
  confidence: number
  confirmed: boolean
  /** FLF-343: như `HeadingMapEntry.auto_confirmed` — dữ liệu đọc theo cột này giữ độ tin của cột (không coi là 1). */
  auto_confirmed?: boolean
  /** FLF-252: vai trò cột theo dữ liệu (`row_no`, `code`, `mark`…) và tối đa 3 giá trị đầu — người dùng nhìn dữ liệu khi xác nhận. */
  role?: string
  samples?: string[]
  /** FLF-364: chữ hướng dẫn trong các ô của cột (`[Tên tác nhân]`), bỏ ngoặc. */
  guidance?: string
}

/** Mục của layout tài liệu người dùng (FLF-182) — xem `layoutEntrySchema`. */
export interface LayoutEntry {
  order: number
  heading_text: string
  level: number
  /** Section FPT khớp được, hoặc `custom:<id>` (mục ngoài mẫu FPT). */
  section_id: string
  /** FLF-362: nhãn số Word tự đánh của heading gốc ("2.1") — không nằm trong `heading_text`. */
  number_label?: string
  /**
   * FLF-364 (câu 10): nguyên văn chữ hướng dẫn của mẫu (`[…]` / `{…}`, giữ ngoặc) dưới heading mục FPT / phần nhỏ — bản in
   * Mode 1 in nó khi mục chưa có dữ liệu, có dữ liệu thì không in. Mục riêng giữ hướng dẫn trong khối của chính nó.
   */
  template_guidance?: string[]
}

/** Kế hoạch step theo template (FLF-182) — xem `stepPlanEntrySchema`. */
export interface StepPlanItem {
  step_id: string
  state: "applied" | "hidden" | "enabled"
  section_ids: string[]
  reason: string
}

/**
 * Đoạn chữ hướng dẫn của mẫu mà người dùng chọn "Xoá đoạn này" ở cờ Cần xem (BF §3.1.1). File nền sau mỗi lần xoá/hoàn tác được dựng
 * lại từ **file gốc** (`base_source_file_ref`, file nền trước lần xoá đầu tiên) bỏ mọi đoạn `active`, vì `block_id` của file gốc là số
 * thứ tự theo lần tách — xoá một đoạn làm lệch id các đoạn sau nếu cộng dồn trên file đã sửa.
 */
export interface RemovedBlock {
  /** Khoá bản ghi; cũng là `ref` của thay đổi hệ thống và hậu tố của `txn` Spine. */
  id: string
  block_id: string
  /** Nơi giữ bản dữ liệu của đoạn: mục riêng của Spine, đoạn nguyên văn, nguyên văn chức năng; `docx` = chỉ có trong file. */
  container: "custom" | "segment" | "function" | "docx"
  /** `container = custom`: id mục riêng (`custom_sections[].id`). */
  custom_id?: string
  /** Mục (`SectionSegments.section_id` / `function_originals[].section_id`); `custom` ⇒ `custom:<id>`. */
  section_id: string
  /** `container = segment`: chỉ số của đoạn `spine` trong `parts`. */
  part_index?: number
  /** Vị trí trong danh sách **nguyên gốc** (chưa xoá đoạn nào) của nơi chứa — để hoàn tác đặt lại đúng chỗ khi nhiều đoạn bị xoá. */
  index: number
  /** Bản sao khối dữ liệu đã bỏ (`null` khi `container = docx`). */
  block: CustomBlock | FunctionOriginalBlock | null
  /** Trích đoạn ngắn để ghi tóm tắt thay đổi hệ thống. */
  excerpt: string
  base_source_file_ref: string
  base_source_sha256: string
  /** sha256 của file nền ngay sau lần ghi gần nhất của bản ghi này (xoá hoặc hoàn tác). */
  source_sha256_after: string
  active: boolean
  created_at: Date
  /** Lần ghi gần nhất (xoá / hoàn tác) — bản ghi mới nhất cho biết file nền hiện tại có phải do chức năng này dựng không. */
  touched_at: Date
}

export interface ITemplateProfile extends Document {
  projectId: mongoose.Types.ObjectId
  source: "imported"
  doc_version: string
  /** File upload tạo ra mapping này; dùng trực tiếp khi xuất theo mẫu bắt buộc. */
  source_sha256?: string | null
  source_file_ref?: string | null
  heading_map: HeadingMapEntry[]
  table_map: TableMapEntry[]
  /** Ngôn ngữ chính của tài liệu (`en`, `vi`…). */
  language: string
  /** FLF-363: nhãn họ mẫu — `fpt`, `ieee29148`, `mixed` (bản ghi cũ `ieee830` / `ieee_features` đọc ra `ieee29148`). */
  template_family: string
  /** FLF-182: thứ tự + tiêu đề mục của file upload, render lại từ Spine theo đây. */
  layout: LayoutEntry[]
  /** FLF-182: step nào chạy / ẩn theo template. */
  step_plan: StepPlanItem[]
  /** Mode 1 v3 (T15): dòng Record of Changes của file gốc — render in lên đầu bảng, lịch sử FlintFlow nối tiếp. */
  legacy_record_of_changes: RocRow[]
  /**
   * FLF-252: id chức năng đọc từ bảng Non-Screen Functions (3.1.4) của file. Bảng 3.1.4 của bản in theo đúng các dòng này
   * (không theo "chưa nối được màn"); chúng không được chèn mục 3.x.y riêng khi file không viết mục chi tiết cho chúng.
   */
  non_screen_table: string[]
  /**
   * FLF-252 — in theo file gốc: nguyên văn từng mục chức năng của file + dấu nội dung chức năng lúc nhập. Bản in dùng
   * nguyên văn khi chức năng chưa bị change request sửa (dấu còn khớp).
   */
  function_originals: { section_id: string; source_hash: string; blocks: FunctionOriginalBlock[]; field_values?: FunctionFieldValues }[]
  /**
   * Heading lặp lại một section FPT (mẫu IEEE: Reliability + Availability ⇒ 4.2.2) + phần tử Spine trích từ nó
   * (`nfrs:NFR-03`) — bản in đặt phần tử dưới đúng heading của file thay vì dồn hết lên lần đầu của section.
   */
  section_slices: { custom_id: string; section_id: string; items: string[] }[]
  /** Đổi mẫu: mục cũ BA chọn "Không in ra" — bản in coi như đã có chỗ (không in ngầm vào mục khác). Profile cũ không có. */
  print_suppressed?: string[]
  /**
   * Đổi mẫu: heading cũ được đánh số lại theo mẫu mới ("3.2 Tài khoản và truy cập" ⇒ "3.2.1 Tài khoản và truy cập"). Bản in thay ô bảng /
   * đoạn có chữ đúng bằng chữ cũ (cột "Chức năng" của bảng màn hình nguyên văn). Profile cũ không có.
   */
  heading_renames?: { from: string; to: string }[]
  /**
   * FLF-366: đoạn của từng mục FPT `fixed:*` theo thứ tự file (`spine/segment-hash.ts`) — đoạn còn khớp dấu in nguyên văn
   * file, lệch thì chỉ phần tử của đoạn dựng lại từ Spine. Project import trước FLF-366 không có ⇒ bản in như cũ.
   */
  section_segments: SectionSegments[]
  /** Đoạn chữ hướng dẫn đã xoá khỏi tài liệu (kể cả đã hoàn tác: `active = false`). Bản in lấy file nền hiện tại, đã bỏ các đoạn `active`. */
  removed_blocks?: RemovedBlock[]
  /** FLF-336 I-5: kết quả so cấu trúc đích lần finalize gần nhất (present / missing / out_of_scope + chế độ thật); null khi chưa so. */
  target_structure: TargetStructure | null
  /** FLF-378 (luồng C): hướng dẫn / ví dụ / ngữ cảnh của mẫu theo mục — chỉ dự án mới theo mẫu bắt buộc. */
  template_context?: TemplateContextEntry[] | null
  /**
   * Màn đọc khung: cấu trúc đích sơ bộ tính lúc upload (tất định, trước Bắt đầu) + loại file (`written` / `template`). Dự án
   * import trước màn đọc khung không có ⇒ null.
   */
  structure_preview?: StructurePreview | null
  /** FLF-412: khoá vùng heading (`block_id`) người dùng chọn Bỏ chữ ở màn đọc khung — áp vào file lúc bấm Bắt đầu rồi xoá. */
  drop_text?: string[] | null
  /**
   * FLF-456: ngôn ngữ tài liệu người dùng chọn ở màn đọc khung khi file chỉ còn khung (`skeleton-language.ts`). Chỉ có tác dụng
   * khi mọi mục có chữ đã Bỏ chữ; lúc bấm Bắt đầu, khác ngôn ngữ file ⇒ khung được dịch rồi tách lại và `language` = giá trị này.
   */
  skeleton_language?: "en" | "vi" | null
  /**
   * FLF-459 (I-3): mẫu thư viện org Code tự khớp với file khi người dùng không chọn mẫu (mapping của mẫu đã áp sẵn). `null` /
   * thiếu = không khớp mẫu nào (khớp như mẫu mới của riêng dự án) hoặc người dùng đã chọn mẫu (`ImportedDocument.org_template_id`).
   */
  org_match?: { template_id: string; version: number } | null
  /**
   * FLF-463: khoá vùng đã Bỏ chữ lúc bấm Bắt đầu (file đã viết lại). Mục của vùng tính là còn trống ở I-5 và còn vùng nào thì
   * không ra bản gốc 0.1 (§3.1.2 "Mục bỏ chữ").
   */
  dropped_text?: string[] | null
  /**
   * Chế độ 3 từ SRS đã viết: Spine lúc vào Luồng 2 — mốc so "nguyên vẹn" của bản in (mục chưa đổi so với mốc in nguyên văn
   * file gốc). Không có bản gốc 0.1 nên không dùng Spine lúc import. Khung mẫu / dự án khác ⇒ null.
   */
  flow2_entry_spine?: Spine | null
  flow2_entry_at?: Date | null
  /**
   * FLF-461 (business-flow bước 2.9a): lúc người dùng xác nhận bố cục mới của chế độ 4 (mục FlintFlow soạn thêm chèn đúng vị trí,
   * mục Ngoài phạm vi xuống cuối). Chưa xác nhận ⇒ bản in giữ nguyên bố cục file của khách, chưa sắp lại.
   */
  layout_confirmed_at?: Date | null
  /** FLF-461: dấu của bố cục lúc xác nhận (`layoutSignatureOf`). Bố cục đổi sau đó (mục mới được soạn) ⇒ xác nhận cũ hết hiệu lực. */
  layout_confirmed_signature?: string | null
  /**
   * FLF-453 (business-flow §3.1.2 "Rà soát phần có sẵn"): id mục Code chọn cho AI rà trước khi sang Luồng 2 — mục là đầu vào
   * của phần thiếu, hay mục đang mang cờ đỏ (`review.service.ts` `sectionsNeedingAiReview`). Rỗng / vắng ⇒ không mục nào cần
   * rà (import bỏ qua trạng thái `reviewing`, sang thẳng Luồng 2 như trước FLF-453).
   */
  review_sections?: string[] | null
  /** FLF-454: credit bước 1.9 đã báo lại sau finalize khi lớn hơn số báo ở màn đọc khung (BF §2 "Báo trước khi chạy hàng loạt"). */
  check_credit_notice?: { credits: number; at: string } | null
  /**
   * Sau khi đổi mẫu: `source_file_ref` là file nền mới do FlintFlow dựng (kể cả dự án chưa từng có file nền). Mốc áp dụng + Spine
   * lúc áp dụng — mốc so "nguyên vẹn" của bản in thay cho Spine lúc import. Chưa đổi mẫu ⇒ null.
   */
  migrated_base_at?: Date | null
  migrated_base_spine?: Spine | null
  /** Lần đổi mẫu mà `TemplateMigration.anchor_spine` là mốc nguyên vẹn hiện tại (không chép Spine vào profile — trần 16MB). `migrated_base_spine` chỉ còn cho dữ liệu cũ. */
  migrated_base_migration_id?: mongoose.Types.ObjectId | null
  /**
   * Sau khi đổi mẫu: `section_id` của các mục mẫu đích có nội dung mà dự án chưa có gì để đặt (mục thiếu — trống + hướng dẫn của mẫu).
   * Cờ đỏ chặn phát hành suy từ danh sách này cho tới khi BA viết xong; chỉ `template-migration` ghi.
   */
  migration_missing_sections?: string[]
  createdAt: Date
  updatedAt: Date
}

const opts = { _id: false }
const confidence = { type: Number, required: true, min: 0, max: 1 }

const templateProfileSchema = new Schema<ITemplateProfile>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true },
    source: { type: String, enum: ["imported"], default: "imported" },
    doc_version: { type: String, required: true },
    source_file_ref: { type: String, default: null },
    source_sha256: { type: String, default: null },
    heading_map: {
      type: [
        new Schema(
          {
            block_id: { type: String, required: true },
            heading_text: { type: String, required: true },
            section_id: { type: String, required: true },
            confidence,
            detected_by: { type: String, enum: HEADING_DETECTORS, required: true },
            confirmed: { type: Boolean, default: false },
            auto_confirmed: { type: Boolean, default: undefined },
            scope_label: { type: String, enum: ["out_of_scope", "in_scope"], default: undefined },
            manual: { type: Boolean, default: undefined },
            template_section: { type: String, default: null },
            content_mismatch: { type: new Schema({ by_title: String, by_content: String }, { _id: false }), default: undefined },
            guidance: { type: String, default: undefined },
            guidance_by: { type: String, enum: ["brackets", "brackets+format"], default: undefined },
            guidance_blocks: { type: [String], default: undefined },
            number_label: { type: String, default: undefined },
            alternatives: { type: [new Schema(headingAlternativeFields, opts)], default: undefined }
          },
          opts
        )
      ],
      default: []
    },
    table_map: {
      type: [
        new Schema(
          {
            block_id: { type: String, required: true },
            column_index: { type: Number, required: true, min: 0 },
            // Ô tiêu đề cột có thể trống trong SRS thật ⇒ không `required` (Mongoose coi "" là thiếu) — FLF-179
            header: { type: String, default: "" },
            field_path: { type: String, default: null },
            confidence,
            confirmed: { type: Boolean, default: false },
            auto_confirmed: { type: Boolean, default: undefined },
            role: { type: String, default: undefined },
            samples: { type: [String], default: undefined },
            guidance: { type: String, default: undefined }
          },
          opts
        )
      ],
      default: []
    },
    non_screen_table: { type: [String], default: [] },
    function_originals: {
      type: [
        new Schema(
          {
            section_id: { type: String, required: true },
            source_hash: { type: String, required: true },
            // khối nguyên văn (CustomBlock của Spine: paragraph / list_item / table / image; FLF-361: heading con + `tags`)
            blocks: { type: [Schema.Types.Mixed], default: [] },
            // FLF-361: chữ từng trường chức năng lúc import — CR chỉ sửa khối chứa phần tử đã đổi
            field_values: { type: Schema.Types.Mixed, default: undefined }
          },
          opts
        )
      ],
      default: []
    },
    target_structure: { type: Schema.Types.Mixed, default: null },
    template_context: { type: Schema.Types.Mixed, default: null },
    structure_preview: { type: Schema.Types.Mixed, default: null },
    drop_text: { type: [String], default: null },
    skeleton_language: { type: String, enum: ["en", "vi"], default: null },
    org_match: { type: new Schema({ template_id: { type: String, required: true }, version: { type: Number, required: true } }, { _id: false }), default: null },
    dropped_text: { type: [String], default: null },
    flow2_entry_spine: { type: Schema.Types.Mixed, default: null },
    flow2_entry_at: { type: Date, default: null },
    layout_confirmed_at: { type: Date, default: null },
    layout_confirmed_signature: { type: String, default: null },
    review_sections: { type: [String], default: null },
    check_credit_notice: { type: Schema.Types.Mixed, default: null },
    migrated_base_at: { type: Date, default: null },
    migrated_base_spine: { type: Schema.Types.Mixed, default: null },
    migrated_base_migration_id: { type: Schema.Types.ObjectId, ref: "TemplateMigration", default: null },
    migration_missing_sections: { type: [String], default: [] },
    print_suppressed: { type: [String], default: undefined },
    heading_renames: { type: [{ _id: false, from: { type: String, required: true }, to: { type: String, required: true } }], default: undefined },
    // FLF-366: đoạn nguyên văn theo mục (`SectionSegments` — khối gốc, phần tử, dấu) — chỉ để in lại
    section_segments: { type: Schema.Types.Mixed, default: [] },
    removed_blocks: {
      type: [
        new Schema(
          {
            id: { type: String, required: true },
            block_id: { type: String, required: true },
            container: { type: String, enum: ["custom", "segment", "function", "docx"], required: true },
            custom_id: { type: String, default: undefined },
            section_id: { type: String, default: "" },
            part_index: { type: Number, default: undefined },
            index: { type: Number, default: 0, min: 0 },
            block: { type: Schema.Types.Mixed, default: null },
            excerpt: { type: String, default: "" },
            base_source_file_ref: { type: String, required: true },
            base_source_sha256: { type: String, required: true },
            source_sha256_after: { type: String, required: true },
            active: { type: Boolean, default: true },
            created_at: { type: Date, default: Date.now },
            touched_at: { type: Date, default: Date.now }
          },
          opts
        )
      ],
      default: undefined
    },
    section_slices: {
      type: [
        new Schema(
          {
            custom_id: { type: String, required: true },
            section_id: { type: String, required: true },
            items: { type: [String], default: [] }
          },
          opts
        )
      ],
      default: []
    },
    legacy_record_of_changes: {
      type: [
        new Schema(
          {
            date: { type: String, default: "" },
            version: { type: String, default: "" },
            change_type: { type: String, enum: ["A", "M", "D"], default: "M" },
            in_charge: { type: String, default: "" },
            description: { type: String, default: "" }
          },
          opts
        )
      ],
      default: []
    },
    layout: {
      type: [
        new Schema(
          {
            order: { type: Number, required: true, min: 0 },
            heading_text: { type: String, default: "" },
            level: { type: Number, required: true, min: 1, max: 9 },
            section_id: { type: String, required: true },
            number_label: { type: String, default: undefined },
            template_guidance: { type: [String], default: undefined }
          },
          opts
        )
      ],
      default: []
    },
    step_plan: {
      type: [
        new Schema(
          {
            step_id: { type: String, required: true },
            state: { type: String, enum: ["applied", "hidden", "enabled"], required: true },
            section_ids: { type: [String], default: [] },
            reason: { type: String, default: "" }
          },
          opts
        )
      ],
      default: []
    },
    language: { type: String, default: "en" },
    template_family: { type: String, default: "fpt" }
  },
  { timestamps: true }
)

templateProfileSchema.index({ projectId: 1 }, { unique: true })

export const TemplateProfile = mongoose.model<ITemplateProfile>("TemplateProfile", templateProfileSchema)
