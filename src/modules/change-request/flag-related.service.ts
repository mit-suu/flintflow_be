/**
 * Chỗ liên quan của một cờ — trước khi tạo change request. Cùng cách tìm với bước tìm vị trí của CR (`findSpineLocations`,
 * tất định, không gọi AI, không tốn credit): phần tử bị cờ + phần tử câu cờ nhắc mã (vd "ATT-003 and ATT-010") + chỗ tham
 * chiếu / nhắc tên của chúng. Tính theo ý định "đổi tên" (mọi chỗ nhắc tên đều tính) nên là số tối đa.
 * FE bôi các chỗ này trên tài liệu khi bấm cờ và ghi "nhắc ở N chỗ".
 */

import type { Flag, Spine } from "../spine/spine.types.js"
import { buildIdIndex, normalizeTarget } from "../spine/pending-queue.service.js"
import { findSpineLocations } from "./spine-location.js"

export interface FlagRelatedLocation {
  /** Phần tử Spine (`actors[id=A03]`), cùng dạng `entity_path` của tài liệu dựng. */
  path: string
  section_id: string
  /** `true` = chính phần tử bị cờ. */
  is_target: boolean
}

export interface FlagRelated {
  flag_id: string
  /** Phần tử bị cờ; `null` khi cờ trỏ mục / khối ảnh chứ không trỏ phần tử. */
  target: string | null
  locations: FlagRelatedLocation[]
}

/** Mã có dạng chữ-số (ATT-003, UC-01, FN3, FR-3.7.2) trong câu cờ, chỉ giữ mã có thật trong Spine. */
const ID_TOKEN = /[A-Za-z][A-Za-z0-9]*(?:[-.][A-Za-z0-9]+)*/g

/** Mã hiển thị → path: thông báo in theo `code` (REG-001, ATT-003), không theo `id` nội bộ. */
const codeIndex = (spine: Spine): Map<string, string> => new Map(spine.messages.filter((m) => m.code).map((m) => [m.code, `messages[id=${m.id}]`]))

const mentionedPaths = (message: string, idIndex: ReadonlyMap<string, string>, codes: ReadonlyMap<string, string>): string[] =>
  [...new Set(message.match(ID_TOKEN) ?? [])].flatMap((token) => {
    const collection = idIndex.get(token)
    if (collection) return [`${collection}[id=${token}]`]
    const byCode = codes.get(token)
    return byCode ? [byCode] : []
  })

export const flagRelated = (spine: Spine, flag: Pick<Flag, "id" | "target_id"> & { message?: string }): FlagRelated => {
  const idIndex = buildIdIndex(spine)
  const target = normalizeTarget(flag.target_id, idIndex)
  const targets = [...new Set([...(target ? [target] : []), ...mentionedPaths(flag.message ?? "", idIndex, codeIndex(spine))])]
  if (targets.length === 0) return { flag_id: flag.id, target, locations: [] }
  const found = findSpineLocations(spine, targets, [], [], { intent: "rename" })
  return {
    flag_id: flag.id,
    target,
    locations: found.map((l) => ({ path: l.path, section_id: l.section_id, is_target: l.path === target }))
  }
}
