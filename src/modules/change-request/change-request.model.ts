/**
 * Change request mode 1 (C-1, nút 3.1, UC-48). FLF-171, plan §5.4.
 * BR-03: đã có baseline thì mọi sửa phải qua CR. G1: chưa có role ⇒ người tạo tự duyệt, nhưng vẫn ghi
 * `submitted_at`, `decided_by` để khi có E5 chỉ thêm nhánh Analyst → Lead.
 */

import mongoose, { Schema, Document } from "mongoose"
import { CR_PAUSE_REASONS, CR_STATUSES, type CrPauseReason, type CrStatus } from "./change-request.state.js"
import { CR_ID_PATTERN, CR_MATERIAL_KINDS, CR_SOURCE_KINDS, MATERIAL_ID_PATTERN, type CrMaterialKind, type CrSourceKind } from "./change-request.constants.js"

export interface CrSource {
  kind: CrSourceKind
  /** Tham chiếu: tiêu đề email, số biên bản, id ReuploadDiff, id comment… */
  ref: string | null
  note: string | null
}

export interface CrClarification {
  round: number
  questions: string[]
  answers: string[]
  /** Phase 7: đáp án AI gợi ý cho từng câu hỏi (cùng thứ tự `questions`); CR cũ không có. */
  suggestions?: string[][]
  /** Chỉ số các câu là cảnh báo "yêu cầu không hợp lý" (BF §3.2 C-4); gợi ý đầu của chúng là "Vẫn làm". CR cũ không có. */
  warning_questions?: number[]
  /** FLF-474: loại từng câu (song song `questions`): mâu thuẫn / cảnh báo hỏi cả khi hết vòng, hay câu mơ hồ. CR cũ không có. */
  kinds?: ("contradiction" | "ambiguous")[]
  /**
   * FLF-519: khoá quyết định của câu mâu thuẫn (song song `questions`): mã phần tử hai bên (`["FR-3.7.5","NFR-27"]`). Câu
   * khác cùng phần tử là cùng quyết định, không hỏi lại dù diễn đạt khác. Câu mơ hồ `[]`; CR cũ không có.
   */
  contradiction_refs?: string[][]
  /**
   * FLF-555: mã phần tử phải sửa theo từng lựa chọn: `suggestion_edits[câu][lựa chọn]`, song song `suggestions`. Người dùng bấm
   * lựa chọn nào thì các phần tử đó phải vào CR và được sửa (`answer-edits.ts`). Rỗng = không biết; CR cũ không có.
   */
  suggestion_edits?: string[][][]
  /**
   * FLF-546: người dùng gõ tự do trong ô chat thay cho trả lời từng câu (đổi ý, trả lời gộp, câu mơ hồ). Có thì `answers` để
   * `[]`; vòng vẫn tính là đã trả lời, C-2 đọc chữ này để quyết đi tiếp hay hỏi lại.
   */
  free_reply?: string
}

/** Vòng hỏi đã được trả lời (bấm / gõ từng câu, hoặc gõ tự do trong ô chat). */
export const roundAnswered = (c: Pick<CrClarification, "answers" | "free_reply">): boolean => c.answers.length > 0 || !!c.free_reply?.trim()

/** Mọi chữ người yêu cầu đã trả lời trong một vòng hỏi (câu trả lời từng câu + câu trả lời tự do). */
export const roundReplies = (c: Pick<CrClarification, "answers" | "free_reply">): string[] => (c.free_reply?.trim() ? [...c.answers, c.free_reply] : c.answers)

/**
 * Tài liệu bổ sung (mode 1 v3 phase 7): dữ kiện người dùng đưa vào để AI viết nội dung (3.1 hoặc khi trả lời 3.3).
 * Chỉ lưu chữ đã tách (file gốc không giữ). Đi vào ngữ cảnh C-2, C-4 và 3.9.
 */
export interface CrMaterial {
  material_id: string
  kind: CrMaterialKind
  /** Tên file, hoặc tên người dùng đặt cho đoạn dán. */
  name: string
  text: string
  /** Chữ dài hơn `CR_MATERIAL_MAX_CHARS` đã bị cắt. */
  truncated: boolean
  /** 0 = đính kèm ở 3.1; n = đính kèm khi trả lời vòng làm rõ n. */
  round: number
  added_at: Date
}

/**
 * Câu người dùng hỏi giữa chừng khi CR đang mở + câu AI trả lời (BF nguyên tắc 9: không thành yêu cầu bổ sung). Lưu theo CR để
 * tải lại trang hay mở lại CR vẫn thấy cặp hỏi-đáp; không đưa vào prompt của các bước CR.
 */
export interface CrSideMessage {
  question: string
  reply: string
  at: Date
  /**
   * Vị trí trong luồng làm rõ để FE xếp đúng thứ tự: số vòng hỏi đã có lúc hỏi, và vòng cuối đang chờ trả lời hay không
   * (đang chờ ⇒ cặp hỏi-đáp nằm giữa câu hỏi và câu trả lời của vòng đó). CR cũ không có.
   */
  after_round?: number
  while_asking?: boolean
}

/** Lệnh sửa gộp thêm vào CR chưa nộp (mode 1 v3 phase 8 — chat). `after_round`: số vòng làm rõ đã có lúc gộp. */
export interface CrAmendment {
  text: string
  at: Date
  after_round: number
}

/**
 * FLF-492 (BF §3.2, M4-02): mô tả "AI viết gọn" của một dòng CR trong Record of Changes. Lưu theo (loại A / M / D, ngôn ngữ);
 * `changes_hash` là dấu vân tay các thay đổi của dòng lúc viết gọn — thay đổi lệch ⇒ bỏ mô tả này, dùng câu dựng sẵn.
 */
export interface CrRecordSummary {
  kind: "A" | "M" | "D"
  text: string
  language: "vi" | "en"
  changes_hash: string
}

export interface IChangeRequest extends Document {
  projectId: mongoose.Types.ObjectId
  cr_id: string
  title: string
  description: string
  source: CrSource
  requester: string
  status: CrStatus
  paused: { reason: CrPauseReason; at: Date } | null
  clarifications: CrClarification[]
  /** Đích C-2 trả về khi CR đã rõ — C-3 tìm vị trí theo đó. Nội bộ, không có trong DTO. */
  targets: { entity_paths: string[]; keywords: string[] }
  /**
   * Mode 1 v3 (BPMN 3.1): bản xem trước người yêu cầu đính kèm khi tạo CR từ panel "Sửa tài liệu có xem trước".
   * Chỉ là **gợi ý**: C-2 đọc lệnh, C-3 thêm `targets` vào đích, C-4 thấy op đề xuất của vị trí — mọi nút vẫn chạy.
   */
  seed: CrSeed | null
  /** FLF-445: cờ mà CR này sửa (tạo từ một nhóm cờ ở hàng việc chờ quyết). CR mở giữ các cờ này khỏi hàng đợi. */
  flag_ids: string[]
  /** FLF-492: mô tả dòng Record of Changes do AI viết gọn khi phát hành (tuỳ chọn). CR cũ: không có. */
  record_summaries?: CrRecordSummary[]
  materials: CrMaterial[]
  /**
   * Mode 1 v3 phase 7: dữ kiện C-2 báo vẫn thiếu khi buộc đi tiếp (hết vòng hỏi) ⇒ C-4 viết nhưng ghi giả định.
   * Rỗng khi CR + câu trả lời + tài liệu đã đủ.
   */
  missing_info: string[]
  /**
   * C-2 đã cảnh báo yêu cầu không hợp lý và người yêu cầu chọn làm tiếp ⇒ C-3 tạo mọi vị trí với `kept_intent`, C-4 không
   * cảnh báo lại cùng chuyện đó. Nội bộ, không có trong DTO.
   */
  proceed_after_warning: boolean
  /** C-2 đọc câu trả lời vòng vừa rồi là lời rút lại yêu cầu ⇒ FE hỏi có huỷ CR không. Tính lại mỗi lượt C-2. */
  withdraw_suggested: boolean
  amendments: CrAmendment[]
  side_messages: CrSideMessage[]
  /** Version tài liệu lúc tạo CR; ghi Track Changes lên version mới nhất lúc write. */
  base_doc_version: string
  result_doc_version: string | null
  created_by: mongoose.Types.ObjectId
  submitted_at: Date | null
  decided_by: mongoose.Types.ObjectId | null
  /** Lý do khi `rejected` (đóng) hoặc `cancelled` (huỷ). */
  closed_reason: string | null
  createdAt: Date
  updatedAt: Date
}

export interface CrSeed {
  instruction: string | null
  ops: Record<string, unknown>[]
  /** Phần tử Spine bị op chạm (`actors[id=A01]`, `project`). */
  targets: string[]
  /**
   * FLF-449 (BF §3.6.1): CR tạo từ danh sách rút mà BA đã trả lời câu hỏi ở thẻ hỏi ⇒ bỏ bước làm rõ (C-2), đi thẳng phân
   * tích ảnh hưởng với `targets` (câu trả lời đã nằm trong `clarifications`). CR cũ: không có.
   */
  skip_clarify?: boolean
}

const opts = { _id: false }

const changeRequestSchema = new Schema<IChangeRequest>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true },
    cr_id: { type: String, required: true, match: CR_ID_PATTERN },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    description: { type: String, required: true, trim: true, maxlength: 5000 },
    source: {
      type: new Schema(
        {
          kind: { type: String, enum: CR_SOURCE_KINDS, required: true },
          ref: { type: String, default: null },
          note: { type: String, default: null }
        },
        opts
      ),
      required: true
    },
    requester: { type: String, required: true, trim: true },
    status: { type: String, enum: CR_STATUSES, default: "draft" },
    paused: {
      type: new Schema({ reason: { type: String, enum: CR_PAUSE_REASONS, required: true }, at: { type: Date, required: true } }, opts),
      default: null
    },
    clarifications: {
      type: [
        new Schema(
          {
            round: { type: Number, required: true, min: 1 },
            questions: [String],
            answers: [String],
            suggestions: { type: [[String]], default: [] },
            warning_questions: { type: [Number], default: [] },
            kinds: { type: [String], default: [] },
            contradiction_refs: { type: [[String]], default: [] },
            suggestion_edits: { type: [[[String]]], default: [] },
            free_reply: { type: String, maxlength: 5000 }
          },
          opts
        )
      ],
      default: []
    },
    targets: {
      type: new Schema({ entity_paths: { type: [String], default: [] }, keywords: { type: [String], default: [] } }, opts),
      default: () => ({ entity_paths: [], keywords: [] })
    },
    seed: {
      type: new Schema(
        { instruction: { type: String, default: null }, ops: { type: [Schema.Types.Mixed], default: [] }, targets: { type: [String], default: [] }, skip_clarify: { type: Boolean, default: false } },
        opts
      ),
      default: null
    },
    flag_ids: { type: [String], default: [] },
    record_summaries: {
      type: [
        new Schema(
          {
            kind: { type: String, enum: ["A", "M", "D"], required: true },
            text: { type: String, required: true, maxlength: 400 },
            language: { type: String, enum: ["vi", "en"], required: true },
            changes_hash: { type: String, required: true }
          },
          opts
        )
      ],
      default: []
    },
    proceed_after_warning: { type: Boolean, default: false },
    withdraw_suggested: { type: Boolean, default: false },
    materials: {
      type: [
        new Schema(
          {
            material_id: { type: String, required: true, match: MATERIAL_ID_PATTERN },
            kind: { type: String, enum: CR_MATERIAL_KINDS, required: true },
            name: { type: String, required: true, trim: true, maxlength: 200 },
            text: { type: String, required: true },
            truncated: { type: Boolean, default: false },
            round: { type: Number, required: true, min: 0 },
            added_at: { type: Date, required: true }
          },
          opts
        )
      ],
      default: []
    },
    missing_info: { type: [String], default: [] },
    amendments: {
      type: [new Schema({ text: { type: String, required: true, maxlength: 4000 }, at: { type: Date, required: true }, after_round: { type: Number, required: true, min: 0 } }, opts)],
      default: []
    },
    side_messages: {
      type: [
        new Schema(
          {
            question: { type: String, required: true, maxlength: 5000 },
            reply: { type: String, required: true, maxlength: 20000 },
            at: { type: Date, required: true },
            after_round: { type: Number, min: 0 },
            while_asking: { type: Boolean }
          },
          opts
        )
      ],
      default: []
    },
    base_doc_version: { type: String, required: true },
    result_doc_version: { type: String, default: null },
    created_by: { type: Schema.Types.ObjectId, ref: "User", required: true },
    submitted_at: { type: Date, default: null },
    decided_by: { type: Schema.Types.ObjectId, ref: "User", default: null },
    closed_reason: { type: String, default: null }
  },
  { timestamps: true }
)

changeRequestSchema.index({ projectId: 1, cr_id: 1 }, { unique: true })
changeRequestSchema.index({ projectId: 1, status: 1 })

export const ChangeRequest = mongoose.model<IChangeRequest>("ChangeRequest", changeRequestSchema)

/** Bộ đếm `cr_id` theo project — `findOneAndUpdate({$inc: {seq: 1}}, {upsert, new})` là nguyên tử. */
export interface ICrCounter extends Document {
  projectId: mongoose.Types.ObjectId
  seq: number
}

const crCounterSchema = new Schema<ICrCounter>({
  projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true },
  seq: { type: Number, default: 0, min: 0 }
})

crCounterSchema.index({ projectId: 1 }, { unique: true })

export const CrCounter = mongoose.model<ICrCounter>("CrCounter", crCounterSchema)
