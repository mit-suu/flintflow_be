import { ChangeLocation } from "../change-request/change-location.model.js"
import { ChangeRequest } from "../change-request/change-request.model.js"
import type { CrStatus } from "../change-request/change-request.state.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { affectedSectionIds } from "./apply-plan.js"
import type { MigrationGroups } from "./classify.js"
import type { OldHeading } from "./pair-sections.js"

/** CR đã kết thúc (ghi xong / phát hành / từ chối / huỷ) không còn đích để mất. */
export const OPEN_CR_EXCLUDED: readonly CrStatus[] = ["written", "released", "rejected", "cancelled"]

export interface OpenCrConflict {
  cr_id: string
  title: string
  status: string
  /** Mục sắp bị xoá / chuyển mà CR có vị trí; `heading` là heading của tài liệu hiện tại (gồm số mục). */
  sections: { section_id: string; heading: string }[]
}

interface ConflictInput {
  decisions: readonly { id: string; choice: string }[]
  groups: MigrationGroups
  from: { headings: readonly OldHeading[] }
}

/**
 * FLF-527: CR đang mở có vị trí ở mục mà lần đổi mẫu sắp xoá / chuyển — áp dụng xong CR mất đích. Trả từng CR kèm mục bị chạm để BA
 * biết phải hoàn tất / huỷ CR nào (trước đây chỉ báo chung "dữ liệu vừa thay đổi").
 */
export const openCrConflicts = async (projectId: string, doc: ConflictInput): Promise<OpenCrConflict[]> => {
  const affected = affectedSectionIds(doc, doc.from.headings, doc.groups.structure_only_dropped)
  if (!affected.size) return []
  const open = await ChangeRequest.find({ projectId, status: { $nin: OPEN_CR_EXCLUDED } }, { cr_id: 1, title: 1, status: 1 }).lean()
  if (!open.length) return []
  const locations = await ChangeLocation.find({ projectId, cr_id: { $in: open.map((c) => c.cr_id) }, section_id: { $in: [...affected] } }, { cr_id: 1, section_id: 1 }).lean()
  if (!locations.length) return []

  const headingOf = new Map<string, string>()
  for (const h of doc.from.headings) if (h.heading_text.trim() && !headingOf.has(h.section_id)) headingOf.set(h.section_id, h.heading_text.trim())
  const sectionsOf = new Map<string, Set<string>>()
  for (const l of locations) sectionsOf.set(l.cr_id, (sectionsOf.get(l.cr_id) ?? new Set()).add(l.section_id))
  const order = doc.from.headings.map((h) => h.section_id)
  const rank = (id: string): number => (order.indexOf(id) < 0 ? order.length : order.indexOf(id))

  return open
    .filter((c) => sectionsOf.has(c.cr_id))
    .sort((a, b) => a.cr_id.localeCompare(b.cr_id))
    .map((c) => ({
      cr_id: c.cr_id,
      title: c.title,
      status: c.status,
      sections: [...sectionsOf.get(c.cr_id)!].sort((a, b) => rank(a) - rank(b)).map((id) => ({ section_id: id, heading: headingOf.get(id) ?? "" }))
    }))
}

const MAX_NAMED = 3

/** 409 `TEMPLATE_MIGRATION_OPEN_CR`: không đổi trạng thái lần đổi mẫu — dữ liệu ghim vẫn đúng, chỉ cần kết thúc CR rồi làm tiếp. */
export const openCrError = (conflicts: readonly OpenCrConflict[]): ApiError => {
  const ids = conflicts.map((c) => c.cr_id)
  const named = ids.slice(0, MAX_NAMED).join(", ") + (ids.length > MAX_NAMED ? ` và ${ids.length - MAX_NAMED} CR khác` : "")
  return new ApiError(
    409,
    `${named} đang mở và chạm vào mục sắp bị xoá hoặc chuyển. Hoàn tất hoặc huỷ CR đó rồi làm tiếp.`,
    "TEMPLATE_MIGRATION_OPEN_CR",
    { open_crs: conflicts }
  )
}
