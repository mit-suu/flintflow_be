import mongoose, { Schema, Document, type MongooseQueryMiddleware, type Query } from "mongoose"
import { IMPORT_STATUSES, type ImportStatus } from "../import/import.state.js"
import { USER_LOCALES, type UserLocale } from "../../shared/i18n/locale.js"
import { ERD_NOTATIONS, type ErdNotation } from "../../shared/diagram/erd-notation.js"
import { SEQUENCE_LEVELS, type SequenceLevel } from "../../shared/diagram/sequence-level.js"
import { SCREEN_MOCKUP_MODES, SCREEN_PLATFORMS, type ScreenMockupState, type ScreenTheme } from "../../shared/diagram/screen-theme.js"

export type ProjectStatus = "active" | "archived"

/**
 * Cách làm SRS của project (FLF-171) — KHÁC `spine.project.working_mode` (fast/coaching là nhịp hỏi đáp
 * trong quy trình sinh SRS). Từ FLF-335 (business-flow §1) **Code suy ra** từ lựa chọn lúc tạo, client không gửi:
 * - `import` — tải file lên (SRS có sẵn, hoặc mẫu bắt buộc của dự án mới) rồi so cấu trúc đích ⇒ chế độ 1 / 3 / 4.
 * - `fpt` — dự án mới không mẫu: sinh SRS theo mẫu chuẩn FlintFlow (mẫu FPT) qua 12 phase. Project cũ không có field ⇒ `fpt`.
 * - `customer_template` — giá trị cũ (mode 3 chưa làm, từng trả 501); không còn được tạo, client cũ gửi lên được quy về `import`.
 */
export const PROJECT_MODES = ["import", "fpt", "customer_template"] as const
export type ProjectMode = (typeof PROJECT_MODES)[number]

/** FLF-335: lựa chọn duy nhất lúc tạo — dự án mới hay dự án có sẵn. */
export const PROJECT_START_KINDS = ["new", "existing"] as const
export type ProjectStartKind = (typeof PROJECT_START_KINDS)[number]
/** FLF-335: ý định với file tải lên (bước 1.2) — theo một mẫu cố định (mẫu khách / công ty) hay cấu trúc tự do. */
export const TEMPLATE_INTENTS = ["fixed", "free"] as const
export type TemplateIntent = (typeof TEMPLATE_INTENTS)[number]

export interface IProject extends Document {
  userId: mongoose.Types.ObjectId
  /** Org sở hữu dự án (task-26). null = dữ liệu có trước org, chờ migration backfill. */
  organizationId: mongoose.Types.ObjectId | null
  name: string
  domain?: string | null
  status: ProjectStatus
  mode: ProjectMode
  /** FLF-335: lựa chọn lúc tạo; dự án cũ `null`. */
  start_kind: ProjectStartKind | null
  /** FLF-335: dự án mới — khách có bắt buộc theo mẫu không; dự án có sẵn / cũ `null`. */
  has_required_template: boolean | null
  /** FLF-335: `fixed` ngay lúc tạo với dự án mới có mẫu bắt buộc; dự án có sẵn ghi lúc upload (#2 `intent`); cũ `null`. */
  template_intent: TemplateIntent | null
  /**
   * FLF-395: mẫu tổ chức + bản (version) dự án đang theo. `null` = chưa gắn mẫu (mẫu tự do / FPT). Ghi khi import từ mẫu
   * org, lưu vào thư viện, đổi mẫu xong, tự lưu khung. Bản org mới hơn ⇒ `template_update` ở chi tiết project.
   */
  template_ref: { template_id: mongoose.Types.ObjectId; version: number } | null
  /** Mode 1: bản sao rút gọn `ImportedDocument.status` để hiện danh sách (UC-14, UC-19); mode khác luôn `null`. */
  import_state: ImportStatus | null
  /**
   * Mode 1: đã đọc khung xong, chờ người dùng bấm Bắt đầu (`import_state` lúc này đã là `extracting`). Để thẻ dự án ở danh
   * sách ghi "Chờ bắt đầu" thay vì "Đang đọc nội dung". Bản ghi cũ không có ⇒ `false`.
   */
  import_awaiting_start: boolean
  /**
   * FLF-318: dự án tạo SRS (`fpt`) đã được Lead ký baseline và chuyển sang `mode = import` (quản lý thay đổi qua CR).
   * `null` = dự án import thật hoặc chưa chuyển. Chữ trong Spine vẫn là tiếng Anh như mode 2 (`document-language.ts`).
   */
  converted_from: "fpt" | null
  converted_at: Date | null
  /**
   * Ngôn ngữ xem trước + .docx (FLF-265). Không default: thiếu field là có nghĩa (dự án cũ; mode 1 theo file upload)
   * ⇒ đọc qua `documentLanguageOf` (`document-language.ts`), đừng đọc thẳng.
   */
  documentLanguage?: UserLocale
  /**
   * FLF-466: ngôn ngữ chữ trong Spine sau một lần dịch đè khi đổi mẫu (BF §3.7). Không default: thiếu field ⇒ suy như cũ ở
   * `sourceLanguageOf` (import thật = ngôn ngữ file, còn lại `en`) — đừng đọc thẳng.
   */
  source_language?: UserLocale
  /**
   * Ký pháp ERD của cả tài liệu (§3.1.5): `chen` | `crowsfoot` | `idef1x`. Không nằm trong Spine. FLF-418: không default — thiếu
   * field = chưa chọn (S-4.5 hỏi trong khung chat); khi vẽ đọc qua `erdNotationOf` (thiếu ⇒ `chen`), đừng đọc thẳng.
   */
  erdNotation?: ErdNotation
  /** FLF-418: mức Sequence Diagram `system` | `component`. Không default (thiếu = chưa chọn, S-5.4 lần đầu hỏi); đọc qua `sequenceLevelOf`. */
  sequenceLevel?: SequenceLevel
  /** FLF-441: có cần Class Diagram / Sequence Diagram. Không default (thiếu = chưa hỏi ⇒ vẫn vẽ); đọc qua `diagramIncluded`. */
  classDiagram?: boolean
  sequenceDiagram?: boolean
  /**
   * Theme mockup §3.x.y Screen Layout (FLF-410): màu chính, domain, nền tảng. Không nằm trong Spine; đọc qua `screenThemeOf`
   * (`shared/diagram/screen-theme.ts`). Field null = chưa chọn ⇒ mặc định / suy từ `form_factor`.
   */
  screenTheme?: ScreenTheme
  /** FLF-410: màn import đã vẽ lại ảnh gốc bằng mockup (kiểu, bật / tắt, ảnh bị thay). Đọc qua `screenMockupsOf`. */
  screenMockups?: ScreenMockupState[]
  /** Thư mục chứa dự án (`modules/folder`); null = ngoài thư mục. */
  folderId: mongoose.Types.ObjectId | null
  /** Lần gần nhất user mở dự án (GET /projects/:id) — sắp xếp "Mới mở" trên dashboard. */
  lastOpenedAt: Date | null
  /**
   * FLF-401: "Xoá vĩnh viễn" ở FE chỉ xoá mềm — đánh dấu thời điểm + người xoá, dữ liệu giữ nguyên. Mọi truy vấn `Project`
   * tự bỏ dự án có `deletedAt` (middleware bên dưới); cần thấy cả dự án đã xoá ⇒ `.setOptions(WITH_DELETED)`.
   */
  deletedAt?: Date | null
  deletedBy?: mongoose.Types.ObjectId | null
  // Nội dung, tiến độ, baseline đều nằm ở Spine (modules/spine) — Project chỉ giữ metadata danh sách.
  createdAt: Date
  updatedAt: Date
}

const projectSchema = new Schema<IProject>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true
    },
    /**
     * Org sở hữu (task-26 Pha 0). Nullable ở pha này để migration backfill dần và API cũ chạy y nguyên;
     * Pha 4 đổi filter sang organizationId rồi mới bỏ nullable.
     */
    organizationId: {
      type: Schema.Types.ObjectId,
      ref: "Organization",
      default: null,
      index: true
    },
    name: {
      type: String,
      required: true,
      trim: true
    },
    domain: {
      type: String,
      default: null,
      trim: true
    },
    status: {
      type: String,
      enum: ["active", "archived"],
      default: "active"
    },
    mode: {
      type: String,
      enum: PROJECT_MODES,
      default: "fpt"
    },
    start_kind: {
      type: String,
      enum: [...PROJECT_START_KINDS, null],
      default: null
    },
    has_required_template: {
      type: Boolean,
      default: null
    },
    template_intent: {
      type: String,
      enum: [...TEMPLATE_INTENTS, null],
      default: null
    },
    template_ref: {
      type: new Schema(
        {
          template_id: { type: Schema.Types.ObjectId, ref: "OrgTemplate", required: true },
          version: { type: Number, required: true, min: 1 }
        },
        { _id: false }
      ),
      default: null
    },
    import_state: {
      type: String,
      enum: [...IMPORT_STATUSES, null],
      default: null
    },
    import_awaiting_start: {
      type: Boolean,
      default: false
    },
    converted_from: {
      type: String,
      enum: ["fpt", null],
      default: null
    },
    converted_at: {
      type: Date,
      default: null
    },
    // FLF-265: KHÔNG default — dự án cũ / mode 1 không có field, giá trị suy ra ở `documentLanguageOf`
    documentLanguage: {
      type: String,
      enum: [...USER_LOCALES]
    },
    // FLF-466: KHÔNG default — thiếu field ⇒ `sourceLanguageOf` suy như trước
    source_language: {
      type: String,
      enum: [...USER_LOCALES]
    },
    // FLF-418: KHÔNG default — thiếu field = người dùng chưa chọn; giá trị khi vẽ suy ra ở `erdNotationOf`
    erdNotation: {
      type: String,
      enum: [...ERD_NOTATIONS]
    },
    sequenceLevel: {
      type: String,
      enum: [...SEQUENCE_LEVELS]
    },
    // FLF-441: KHÔNG default — thiếu = chưa hỏi (S-4.5 / S-5.4 hỏi trong khung chat)
    classDiagram: { type: Boolean },
    sequenceDiagram: { type: Boolean },
    screenTheme: {
      type: new Schema(
        {
          primaryColor: { type: String, default: null },
          domain: { type: String, default: null },
          platforms: { type: [{ type: String, enum: [...SCREEN_PLATFORMS] }], default: null }
        },
        { _id: false }
      ),
      default: () => ({ primaryColor: null, domain: null, platforms: null })
    },
    screenMockups: {
      type: [
        new Schema(
          {
            screen_id: { type: String, required: true },
            mode: { type: String, enum: [...SCREEN_MOCKUP_MODES], required: true },
            enabled: { type: Boolean, default: true },
            image_indexes: { type: [Number], default: [] }
          },
          { _id: false }
        )
      ],
      default: []
    },
    folderId: {
      type: Schema.Types.ObjectId,
      ref: "Folder",
      default: null
    },
    lastOpenedAt: {
      type: Date,
      default: null
    },
    deletedAt: {
      type: Date,
      default: null
    },
    deletedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null
    }
  },
  { timestamps: true }
)

/** FLF-401: option truy vấn để thấy cả dự án đã xoá mềm (xoá tổ chức dọn dữ liệu, tên dự án trong lịch sử thanh toán). */
export const WITH_DELETED = Object.freeze({ withDeleted: true })

/**
 * FLF-401: dự án đã xoá mềm không đọc / sửa / đếm được ở bất cứ đâu — mọi lối truy cập (`getProjectById`, danh sách, thư mục,
 * quota, thống kê, đọc theo id bên trong luồng) đi qua đây. Bộ lọc tự đặt `deletedAt` thì giữ nguyên.
 */
const QUERY_OPS = [
  "find",
  "findOne",
  "countDocuments",
  "updateOne",
  "updateMany",
  "findOneAndUpdate",
  "findOneAndDelete",
  "findOneAndReplace",
  "replaceOne",
  "deleteOne",
  "deleteMany",
  "distinct"
] as const satisfies readonly MongooseQueryMiddleware[]
// `deleteOne` có cả middleware document lẫn query — chỉ gắn vào query
projectSchema.pre([...QUERY_OPS], { document: false, query: true }, function (this: Query<unknown, unknown>) {
  if ((this.getOptions() as { withDeleted?: boolean }).withDeleted) return
  if (!Object.prototype.hasOwnProperty.call(this.getFilter(), "deletedAt")) this.where({ deletedAt: null })
})
projectSchema.pre("aggregate", function () {
  if ((this.options as { withDeleted?: boolean }).withDeleted) return
  this.pipeline().unshift({ $match: { deletedAt: null } })
})

// Compound Index for dashboard list queries (UC06)
projectSchema.index({ userId: 1, status: 1 })
// Cùng truy vấn danh sách nhưng theo org (task-26 Pha 4 sẽ thay index theo userId ở trên)
projectSchema.index({ organizationId: 1, status: 1 })
projectSchema.index({ "template_ref.template_id": 1 }, { sparse: true })

export const Project = mongoose.model<IProject>("Project", projectSchema)
