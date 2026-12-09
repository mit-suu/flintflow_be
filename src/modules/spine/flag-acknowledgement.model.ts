/**
 * Lead xác nhận đã đọc một cờ nhóm "Nghi sai nghiệp vụ" (business-flow §2) trước khi Duyệt baseline / phát hành gói.
 * Tách khỏi Spine vì `spine.schema.ts` đóng băng. Một bản ghi mỗi (dự án, cờ) còn hiệu lực; lượt ký / phát hành dùng xong thì
 * đóng dấu `consumed_at` (xác nhận chỉ có giá trị cho lần duyệt đó) và giữ lại cho phụ lục bản ký.
 */

import mongoose, { Schema, Document } from "mongoose"

export interface IFlagAcknowledgement extends Document {
  projectId: mongoose.Types.ObjectId
  flagId: string
  userId: mongoose.Types.ObjectId
  note: string | null
  /** seq của change cuối cùng lúc xác nhận: change sau mốc này chạm cờ ⇒ xác nhận hết hiệu lực. */
  at_seq: number
  /** Chép lại câu cờ lúc xác nhận (cờ có thể đổi câu khi AI báo lại). */
  message: string
  /** Lượt ký / phát hành đã dùng xác nhận này (null = còn trong phiên duyệt hiện tại). */
  consumed_at: Date | null
  consumed_by_version: string | null
  createdAt: Date
}

const flagAcknowledgementSchema = new Schema<IFlagAcknowledgement>(
  {
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true },
    flagId: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, ref: "User", required: true },
    note: { type: String, default: null },
    at_seq: { type: Number, required: true },
    message: { type: String, required: true },
    consumed_at: { type: Date, default: null },
    consumed_by_version: { type: String, default: null }
  },
  { timestamps: true, collection: "flag_acknowledgements" }
)

flagAcknowledgementSchema.index({ projectId: 1, consumed_at: 1, flagId: 1 })
// Một xác nhận còn hiệu lực mỗi (dự án, cờ): hai lần bấm cùng lúc không tạo hai bản ghi
flagAcknowledgementSchema.index({ projectId: 1, flagId: 1 }, { unique: true, partialFilterExpression: { consumed_at: { $type: "null" } } })

export const FlagAcknowledgement = mongoose.model<IFlagAcknowledgement>("FlagAcknowledgement", flagAcknowledgementSchema)
