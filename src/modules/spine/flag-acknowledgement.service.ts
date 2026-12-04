/**
 * Nhóm "Nghi sai nghiệp vụ" (business-flow §2): cờ vàng do AI ở lens mâu thuẫn bị hạ vàng hoặc `security_risk`. Không chặn ký,
 * nhưng Lead phải xác nhận **từng cờ** trước khi Duyệt baseline / phát hành gói. Không có đường xác nhận tất cả.
 *
 * Xác nhận còn hiệu lực khi: chưa bị lượt ký / phát hành nào dùng, cờ vẫn mở và vẫn thuộc nhóm, và câu trích của cờ vẫn còn
 * trong nội dung (`conflictSideChanged`; cờ cũ không lưu câu trích thì: không có change sau lúc xác nhận chạm cờ).
 */

import mongoose from "mongoose"
import * as repository from "./spine.repository.js"
import { touchesFlagForLens } from "./flags.service.js"
import { conflictQuoteSources, conflictSideChanged } from "./conflict-quotes.js"
import { isSuspectedBusinessFlag, suspectedBusinessFlags } from "./flag-blocking.js"
import { FlagAcknowledgement } from "./flag-acknowledgement.model.js"
import type { Flag, Spine } from "./spine.types.js"
import { ApiError } from "../../shared/utils/api-error.js"

export const FLAG_NOT_ACKNOWLEDGEABLE = "FLAG_NOT_ACKNOWLEDGEABLE"
/** 422 khi Duyệt baseline / phát hành còn cờ nghi sai nghiệp vụ chưa xác nhận. `meta = { flags[] }`. */
export const SUSPECTED_FLAGS_UNACKNOWLEDGED = "SUSPECTED_FLAGS_UNACKNOWLEDGED"
const NOTE_MAX = 1000

export interface Acknowledgement {
  flag_id: string
  user_id: string
  note: string | null
  message: string
  at: string
}

const toDto = (a: { flagId: string; userId: mongoose.Types.ObjectId; note: string | null; message: string; createdAt: Date }): Acknowledgement => ({
  flag_id: a.flagId,
  user_id: String(a.userId),
  note: a.note,
  message: a.message,
  at: a.createdAt.toISOString()
})

/** Xác nhận còn hiệu lực theo cờ, cho Spine hiện tại. */
export const validAcknowledgements = async (projectId: string, spine: Spine): Promise<Map<string, Acknowledgement>> => {
  // Không có cờ nghi sai nghiệp vụ nào mở ⇒ không đọc DB
  if (suspectedBusinessFlags(spine.flags).length === 0) return new Map()
  const rows = await FlagAcknowledgement.find({ projectId, consumed_at: null }, null, { lean: true, sort: { createdAt: 1 } })
  if (rows.length === 0) return new Map()
  const openSuspected = new Map(suspectedBusinessFlags(spine.flags).map((f) => [f.id, f]))
  const live = rows.filter((r) => openSuspected.has(r.flagId))
  if (live.length === 0) return new Map()
  // Cờ lưu câu trích: hết hiệu lực khi câu trích không còn trong nội dung. Cờ cũ không lưu: theo change chạm cờ sau lúc xác nhận
  const sources = conflictQuoteSources(spine)
  const legacy = live.filter((r) => conflictSideChanged(openSuspected.get(r.flagId)!, sources) === null)
  const changes = legacy.length > 0 ? await repository.listChanges(projectId, { fromSeq: Math.min(...legacy.map((r) => r.at_seq)) + 1 }) : []
  const out = new Map<string, Acknowledgement>()
  for (const r of live) {
    const flag = openSuspected.get(r.flagId)!
    const sideChanged = conflictSideChanged(flag, sources) ?? changes.some((c) => c.seq > r.at_seq && touchesFlagForLens(spine, flag, c))
    if (sideChanged) continue
    out.set(r.flagId, toDto(r))
  }
  return out
}

/** Lead xác nhận một cờ. Gọi lại trên cờ đã xác nhận (còn hiệu lực) ⇒ ghi đè ghi chú, làm mới mốc. */
export const acknowledge = async (projectId: string, flagId: string, userId: string, note: string | null): Promise<Acknowledgement> => {
  const record = await repository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", repository.SPINE_NOT_FOUND)
  const flag = record.flags.find((f) => f.id === flagId)
  if (!flag) throw new ApiError(404, "Không tìm thấy cờ.", "FLAG_NOT_FOUND")
  if (!isSuspectedBusinessFlag(flag)) {
    throw new ApiError(400, "Cờ này không cần xác nhận trước khi duyệt.", FLAG_NOT_ACKNOWLEDGEABLE)
  }
  const atSeq = (await repository.nextSeq(projectId)) - 1
  const cleanNote = note?.trim() ? note.trim().slice(0, NOTE_MAX) : null
  const row = await FlagAcknowledgement.findOneAndUpdate(
    { projectId, flagId, consumed_at: null },
    { $set: { userId, note: cleanNote, at_seq: atSeq, message: flag.message, createdAt: new Date() } },
    { upsert: true, new: true, lean: true, setDefaultsOnInsert: true, timestamps: false }
  )
  return toDto(row!)
}

/** Cờ nghi sai nghiệp vụ còn mở mà chưa có xác nhận còn hiệu lực. */
export const unacknowledgedSuspected = async (projectId: string, spine: Spine): Promise<Flag[]> => {
  const suspected = suspectedBusinessFlags(spine.flags)
  if (suspected.length === 0) return []
  const valid = await validAcknowledgements(projectId, spine)
  return suspected.filter((f) => !valid.has(f.id))
}

/** Ném 422 `SUSPECTED_FLAGS_UNACKNOWLEDGED` khi còn cờ chưa xác nhận. Trả xác nhận còn hiệu lực (cho phụ lục bản ký). */
export const assertSuspectedAcknowledged = async (projectId: string, spine: Spine): Promise<Acknowledgement[]> => {
  const pending = await unacknowledgedSuspected(projectId, spine)
  if (pending.length > 0) {
    throw new ApiError(
      422,
      `Còn ${pending.length} cờ nghi sai nghiệp vụ chưa xác nhận. Đọc và xác nhận từng cờ rồi duyệt.`,
      SUSPECTED_FLAGS_UNACKNOWLEDGED,
      { flags: pending.map(({ id, lens, section_id, target_id, message }) => ({ id, lens: lens ?? null, section_id, target_id, message })) }
    )
  }
  return suspectedBusinessFlags(spine.flags).length === 0 ? [] : [...(await validAcknowledgements(projectId, spine)).values()]
}

/** Lượt ký / phát hành thành công dùng hết xác nhận của phiên: lần duyệt sau phải xác nhận lại. */
export const consumeAcknowledgements = async (projectId: string, version: string): Promise<void> => {
  await FlagAcknowledgement.updateMany({ projectId, consumed_at: null }, { $set: { consumed_at: new Date(), consumed_by_version: version } })
}

/**
 * Xác nhận in vào phụ lục bản ký `version`: bản ghi lượt ký đó đã dùng; `pending` (bản phát hành đang dựng, chưa dùng xác nhận)
 * thì lấy xác nhận còn treo. Spine không có cờ nghi sai nghiệp vụ nào ⇒ không đọc DB.
 */
export const acknowledgedForDocument = async (projectId: string, spine: Pick<Spine, "flags">, version: string, pending = false): Promise<Map<string, string | null>> => {
  const ids = suspectedBusinessFlags(spine.flags).map((f) => f.id)
  if (ids.length === 0) return new Map()
  const rows = await FlagAcknowledgement.find(
    { projectId, flagId: { $in: ids }, ...(pending ? { consumed_at: null } : { consumed_by_version: version }) },
    { flagId: 1, note: 1 },
    { lean: true }
  )
  return new Map(rows.map((r) => [r.flagId, r.note]))
}
