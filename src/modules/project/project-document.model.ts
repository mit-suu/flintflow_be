import mongoose, { Schema, Document } from "mongoose"

/** FLF-509: loại tài liệu đính kèm của dự án — tham khảo (mặc định) hay Phản hồi (BF §3.6). */
export const PROJECT_DOCUMENT_KINDS = ["reference", "feedback"] as const
export type ProjectDocumentKind = (typeof PROJECT_DOCUMENT_KINDS)[number]

export interface IProjectDocument extends Document {
  projectId: mongoose.Types.ObjectId
  uploadedBy: mongoose.Types.ObjectId
  fileName: string
  originalName: string
  mimeType: string
  size: number
  cloudinaryPublicId: string
  url: string
  extension?: string | null
  // Document parsing fields (Task 2a)
  extractedText?: string | null
  parseStatus: "pending" | "success" | "failed"
  parseError?: string | null
  /**
   * FLF-449 việc 27: điều Code biết chắc đã mất khi trích chữ - `images_skipped` (hình / sơ đồ trong .docx không được đọc),
   * `pdf_no_text` (PDF không có lớp chữ, đi kèm `parseStatus: "failed"`). Tài liệu tải trước FLF-449 đọc ra `[]`.
   */
  parseWarnings?: string[]
  tokenCount?: number | null
  // AI summary fields (Task 2b)
  summary?: string | null
  /** `running`: một lượt đọc đang giữ tài liệu (FLF-458, chống đọc / trừ credit hai lần); quá hạn `summaryClaimedAt` coi như `pending`. */
  summaryStatus: "pending" | "running" | "success" | "failed"
  summaryClaimedAt?: Date | null
  /** Số tài liệu trong project (FLF-292) — phần `D<n>` của mã đoạn `D1-P03`; gán một lần, không đổi khi xoá tài liệu khác. */
  docCode?: number | null
  /**
   * FLF-393: heading thật của file .docx, đã khớp về chỉ số đoạn của `splitParagraphs` — `p` là đoạn, `level` là cấp.
   * Chữ phẳng mất style heading nên phải chụp lúc upload; file khác / tài liệu cũ không có ⇒ chunker dò heading trên chữ.
   */
  outline?: { p: number; level: number }[] | null
  /** FLF-398: SHA-256 của bytes file — nhận diện tải trùng. Tài liệu upload trước FLF-398 chưa có (so chữ đã đọc thay). */
  contentHash?: string | null
  /**
   * FLF-398: tài liệu này đã được bản mới thay (người dùng chọn "Thay bản cũ"). Không xoá, không đổi mã — trích dẫn cũ `D<n>-P…`
   * còn mở được — nhưng không còn trong danh sách mặc định và ngữ cảnh model. Xoá bản mới ⇒ bản này dùng lại.
   */
  supersededBy?: mongoose.Types.ObjectId | null
  supersededAt?: Date | null
  /**
   * FLF-509 (BF §3.6): `feedback` = tài liệu Phản hồi (kết quả UAT, ticket hỗ trợ, review người dùng) — rút yêu cầu thêm kết
   * luận viết sai / còn thiếu / mục tiêu chưa đạt. Tài liệu cũ / mặc định: `reference` (tài liệu tham khảo).
   */
  kind?: ProjectDocumentKind
  createdAt: Date
  updatedAt: Date
}

const projectDocumentSchema = new Schema<IProjectDocument>(
  {
    kind: {
      type: String,
      enum: PROJECT_DOCUMENT_KINDS,
      default: "reference"
    },
    projectId: {
      type: Schema.Types.ObjectId,
      ref: "Project",
      required: true,
      index: true
    },
    uploadedBy: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true
    },
    fileName: {
      type: String,
      required: true,
      trim: true
    },
    originalName: {
      type: String,
      required: true,
      trim: true
    },
    mimeType: {
      type: String,
      required: true,
      trim: true
    },
    size: {
      type: Number,
      required: true,
      min: 0
    },
    cloudinaryPublicId: {
      type: String,
      required: true,
      trim: true
    },
    url: {
      type: String,
      required: true,
      trim: true
    },
    extension: {
      type: String,
      default: null,
      trim: true
    },
    // Document parsing fields (Task 2a)
    extractedText: {
      type: String,
      default: null
    },
    parseStatus: {
      type: String,
      enum: ["pending", "success", "failed"],
      default: "pending"
    },
    parseError: {
      type: String,
      default: null
    },
    parseWarnings: {
      type: [String],
      enum: ["pdf_no_text", "images_skipped"],
      default: []
    },
    tokenCount: {
      type: Number,
      default: null
    },
    // AI summary fields (Task 2b)
    summary: {
      type: String,
      default: null
    },
    summaryStatus: {
      type: String,
      enum: ["pending", "running", "success", "failed"],
      default: "pending"
    },
    summaryClaimedAt: { type: Date, default: null },
    docCode: {
      type: Number,
      default: null,
      min: 1
    },
    outline: {
      type: [new Schema({ p: { type: Number, required: true, min: 0 }, level: { type: Number, required: true, min: 1 } }, { _id: false })],
      default: undefined
    },
    contentHash: {
      type: String,
      default: null
    },
    supersededBy: {
      type: Schema.Types.ObjectId,
      ref: "ProjectDocument",
      default: null
    },
    supersededAt: {
      type: Date,
      default: null
    }
  },
  {
    timestamps: true,
    toJSON: {
      // FLF-443: response API (upload, danh sách) không lộ khoá / URL kho file và toàn bộ chữ đã trích — đọc chữ qua
      // `GET /documents/:docId/text`, tải file qua `GET /documents/:docId/download`. `fileName` = public id của kho.
      transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.url
        delete ret.cloudinaryPublicId
        delete ret.fileName
        delete ret.extractedText
        return ret
      }
    }
  }
)

projectDocumentSchema.index({ projectId: 1, createdAt: -1 })
projectDocumentSchema.index({ projectId: 1, contentHash: 1 })

export const ProjectDocument = mongoose.model<IProjectDocument>("ProjectDocument", projectDocumentSchema)
