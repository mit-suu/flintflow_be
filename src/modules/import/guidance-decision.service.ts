/**
 * Quyết định trên cờ "Cần xem" của đoạn AI không chắc là chữ hướng dẫn của mẫu (business-flow §3.1.1): **Giữ nguyên** (đoạn là
 * nội dung, không hỏi lý do, đóng cờ) hoặc **Xoá đoạn này**. Cờ do finalize dựng (`guidanceReviewFindings`), `target_id` =
 * `guidance:<block>`. Không qua change request.
 */
import { ApiError } from "../../shared/utils/api-error.js"
import { assertDraftUnlocked } from "../spine/draft-lock.js"
import { IMPORTED_DOC_VERSIONS } from "../doc-version/versioning.js"
import { applyTransaction } from "../spine/op-engine.js"
import * as spineRepository from "../spine/spine.repository.js"
import type { Flag } from "../spine/spine.types.js"
import { DocBlock } from "./doc-block.model.js"
import { ExtractionDraft } from "./extraction-draft.model.js"
import { USER_KEPT_GUIDANCE } from "./import.constants.js"
import { GUIDANCE_TARGET_PREFIX, IMPORT_NEEDS_REVIEW_RULE } from "./mode1-rule-profile.js"
import { TemplateProfile } from "./template-profile.model.js"

export const FLAG_NOT_GUIDANCE = "FLAG_NOT_GUIDANCE"
export const FLAG_NOT_FOUND = "FLAG_NOT_FOUND"
export const FLAG_ALREADY_DECIDED = "FLAG_ALREADY_DECIDED"

/** Id block của cờ đoạn nghi hướng dẫn; cờ loại khác ⇒ `null`. */
export const guidanceBlockOf = (flag: Pick<Flag, "rule_id" | "target_id">): string | null =>
  flag.rule_id === IMPORT_NEEDS_REVIEW_RULE && flag.target_id?.startsWith(GUIDANCE_TARGET_PREFIX) ? flag.target_id.slice(GUIDANCE_TARGET_PREFIX.length) : null

/** Cờ còn mở của đoạn nghi hướng dẫn, kèm id block; cờ khác / đã đóng ⇒ lỗi rõ ràng. */
export const openGuidanceFlag = async (projectId: string, flagId: string) => {
  const record = await spineRepository.get(projectId)
  const flag = record?.flags.find((f) => f.id === flagId)
  if (!record || !flag) throw new ApiError(404, "Không tìm thấy cờ này.", FLAG_NOT_FOUND)
  const blockId = guidanceBlockOf(flag)
  if (!blockId) throw new ApiError(400, "Cờ này không phải đoạn nghi là chữ hướng dẫn của mẫu.", FLAG_NOT_GUIDANCE, { rule_id: flag.rule_id })
  return { record, flag, blockId }
}

/**
 * Giữ nguyên: không lý do, đóng cờ; đoạn được đánh dấu là nội dung (`guidance_by` thêm `user-kept`, bản trích ghi đã quyết) để
 * đọc lại mục (đổi nhãn, đọc lại I-4) không tạo lại cờ. Bấm lại trên cờ đã đóng ⇒ trả cờ hiện tại (idempotent).
 */
export const keepGuidance = async (projectId: string, flagId: string, userId: string): Promise<Flag> => {
  const { record, flag, blockId } = await openGuidanceFlag(projectId, flagId)
  // Đoạn đã bị "Xoá đoạn này" (còn hiệu lực) => không đánh dấu giữ nguyên trên đoạn không còn nữa
  const removal = await TemplateProfile.exists({ projectId, removed_blocks: { $elemMatch: { block_id: blockId, active: true } } })
  if (removal) throw new ApiError(409, "Đoạn này đã được xoá khỏi tài liệu nên không giữ nguyên được nữa. Hãy hoàn tác việc xoá nếu muốn giữ lại.", FLAG_ALREADY_DECIDED)
  assertDraftUnlocked(record)
  await DocBlock.updateMany({ projectId, doc_version: { $in: IMPORTED_DOC_VERSIONS }, block_id: blockId }, { $addToSet: { guidance_by: USER_KEPT_GUIDANCE } })
  await ExtractionDraft.updateMany({ projectId, "guidance_blocks.block_id": blockId }, { $set: { "guidance_blocks.$[g].confirmed": true, "guidance_blocks.$[g].is_guidance": false } }, { arrayFilters: [{ "g.block_id": blockId }] })
  if (flag.resolved_at !== null) return flag
  const result = await applyTransaction(projectId, {
    base_version: record.spine_version,
    ops: [{ op: "set", path: `flags[id=${flagId}].resolved_at`, value: new Date().toISOString() }],
    by: userId,
    reason: `Giữ nguyên đoạn nghi là chữ hướng dẫn (${IMPORT_NEEDS_REVIEW_RULE})`,
    step_id: null
  })
  return result.spine.flags.find((f) => f.id === flagId) ?? flag
}
