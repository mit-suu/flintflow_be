/**
 * FLF-511 — kế hoạch đặt phần tử mới của CR lên các chỗ hình gốc (spec 5.3). Hàm thuần: nhận Spine TRƯỚC và SAU CR (chạy khô),
 * trả hình đích của từng phần tử mới, `members` sau CR của từng chỗ và các chỗ mới cần chèn. Dùng chung cho C-3
 * (`spine-location.ts`) và C-4 (`diagram-location.ts`), nên không import hai file đó.
 */

import { originalSlots, type OriginalSlot } from "../spine/original-diagram.js"
import type { Spine } from "../spine/spine.types.js"
import {
  HIERARCHY_GROUP,
  MISC_GROUP,
  NEW_TARGET_PREFIX,
  captionLike,
  chooseTargets,
  fileGrouping,
  groupKeyOf,
  isNewTarget,
  nameTokens,
  type DiagramTarget,
  type FileGrouping,
  type NewDiagramElement
} from "./diagram-target.js"

/** Chỗ mới cần chèn: các phần tử cùng nhóm dùng chung một chỗ. */
export interface NewSlotPlan {
  /** `new:<khoá nhóm>` như trong `DiagramTarget.target`. */
  target: string
  role: "usecase" | "actor_hierarchy"
  members: string[]
  caption: string
  /** Chỗ cuối cùng cùng `role` (chèn ngay sau nó); `null` ⇒ file chưa có chỗ cùng loại, không tạo được. */
  host: OriginalSlot | null
}

export interface DiagramPlan {
  slots: OriginalSlot[]
  grouping: FileGrouping
  /** Hình đích của mọi phần tử mới (kể cả phần tử chưa đặt được). */
  targets: DiagramTarget[]
  /** `members` sau CR của chỗ có `members`: cũ − phần tử bị xoá + phần tử được gán. */
  membersAfter: Map<string, string[]>
  /** Phần tử được gán thêm vào từng chỗ cũ. */
  assigned: Map<string, string[]>
  newSlots: NewSlotPlan[]
  /** Phần tử cần hình mới mà file không có chỗ cùng loại để đặt. */
  unplaced: string[]
}

export const EMPTY_PLAN: DiagramPlan = { slots: [], grouping: "unknown", targets: [], membersAfter: new Map(), assigned: new Map(), newSlots: [], unplaced: [] }

/**
 * Lọc hình đích do AI (hoặc lượt trước) gợi ý: phần tử phải là phần tử mới, `target` phải là khoá chỗ có thật cùng `role` với
 * phần tử (use case ↔ `usecase`, actor ↔ `actor_hierarchy`) hoặc `new:*`. Sai ⇒ bỏ (rơi về điểm chung).
 */
export const sanitizeTargets = (raw: readonly DiagramTarget[] | undefined, slots: readonly OriginalSlot[], elements: readonly NewDiagramElement[]): Map<string, DiagramTarget> => {
  const out = new Map<string, DiagramTarget>()
  for (const t of raw ?? []) {
    const el = elements.find((e) => e.id === t.element_id)
    if (!el || out.has(el.id) || typeof t.target !== "string") continue
    const role = el.entity === "actors" ? "actor_hierarchy" : "usecase"
    const slot = slots.find((s) => s.key === t.target)
    const valid = isNewTarget(t.target) ? t.target.length > NEW_TARGET_PREFIX.length : !!slot && slot.role === role && slot.members !== null
    if (valid) out.set(el.id, { element_id: el.id, target: t.target, reason: (t.reason ?? "").trim() })
  }
  return out
}

const idsOf = (spine: Pick<Spine, "use_cases" | "actors">): Set<string> => new Set([...spine.use_cases.map((u) => u.id), ...spine.actors.map((a) => a.id)])

/**
 * Tên nhóm hiển thị trên chú thích hình mới: tên tính năng / tác nhân; nhóm chưa biết tính năng (`misc`) lấy các từ chung của
 * tên các use case trong nhóm (vd "Request Grade Review" + "Approve Grade Review" ⇒ "Grade Review"), không có từ chung thì
 * tên use case đầu của nhóm.
 */
const groupName = (after: Spine, base: string, members: readonly string[]): string => {
  const named = after.features.find((f) => f.id === base)?.name ?? after.actors.find((a) => a.id === base)?.name
  if (named) return named
  if (base === HIERARCHY_GROUP) return "Actor Hierarchy"
  const names = members.flatMap((m) => after.use_cases.find((u) => u.id === m)?.name ?? [])
  if (!names.length) return base
  const common = names.map(nameTokens).reduce((acc, tokens) => acc.filter((t) => tokens.includes(t)))
  const words = names[0].split(/[^\p{L}\p{N}]+/u).filter((w) => common.includes(nameTokens(w)[0] ?? ""))
  return words.length ? words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") : names[0]
}

export const planDiagramSlots = (before: Spine, after: Spine, hints: readonly DiagramTarget[] = []): DiagramPlan => {
  const slots = originalSlots(before, "usecase")
  const withMembers = slots.filter((s) => s.members !== null)
  if (!withMembers.length) return { ...EMPTY_PLAN, slots }

  const known = new Set(withMembers.flatMap((s) => s.members!))
  const existedBefore = idsOf(before)
  const alive = idsOf(after)
  // Phần tử MỚI do CR thêm (không có trong Spine trước CR) mà chưa thuộc chỗ nào. Actor không có cha không vào hình nào
  // (xuất hiện qua use case của nó).
  const elements: NewDiagramElement[] = [
    ...after.use_cases.filter((u) => !existedBefore.has(u.id) && !known.has(u.id)).map((u): NewDiagramElement => ({ id: u.id, entity: "use_cases" })),
    ...after.actors.filter((a) => !existedBefore.has(a.id) && !known.has(a.id) && a.parent_id).map((a): NewDiagramElement => ({ id: a.id, entity: "actors" }))
  ]

  const membersAfter = new Map<string, string[]>(withMembers.map((s) => [s.key, s.members!.filter((m) => alive.has(m))]))
  const assigned = new Map<string, string[]>()
  const grouping = fileGrouping(slots, after)
  const given = sanitizeTargets(hints, slots, elements)
  const chosen = chooseTargets(elements, slots, grouping, after, given)

  const targets: DiagramTarget[] = []
  const groups = new Map<string, { role: "usecase" | "actor_hierarchy"; members: string[] }>()
  for (const el of elements) {
    const role = el.entity === "actors" ? "actor_hierarchy" : "usecase"
    let target = chosen.get(el.id) ?? null
    if (!target) {
      const hint = given.get(el.id)
      const uc = after.use_cases.find((u) => u.id === el.id)
      const label = uc ? `${uc.id} (${uc.name})` : el.id
      target = hint
        ? { ...hint, reason: hint.reason || `${label} được chọn vào hình này theo nội dung gần nhất` }
        : { element_id: el.id, target: `${NEW_TARGET_PREFIX}${uc ? groupKeyOf(uc, after, grouping) : MISC_GROUP}`, reason: `${label} chưa xác định được hình phù hợp trong file nên thêm hình mới` }
    }
    targets.push(target)
    if (isNewTarget(target.target)) {
      const g = groups.get(target.target) ?? { role, members: [] }
      g.members.push(el.id)
      groups.set(target.target, g)
    } else {
      assigned.set(target.target, [...(assigned.get(target.target) ?? []), el.id])
      membersAfter.set(target.target, [...(membersAfter.get(target.target) ?? []), el.id])
    }
  }

  const newSlots: NewSlotPlan[] = []
  const unplaced = new Set<string>()
  for (const [target, g] of groups) {
    const sameRole = slots.filter((s) => s.role === g.role)
    const host = sameRole[sameRole.length - 1] ?? null
    const base = target.slice(NEW_TARGET_PREFIX.length).replace(/~\d+$/, "")
    const caption = captionLike(sameRole, groupName(after, base, g.members))
    newSlots.push({ target, role: g.role, members: g.members, caption, host })
    if (!host) g.members.forEach((m) => unplaced.add(m))
  }
  const finalTargets = targets.map((t) => (unplaced.has(t.element_id) ? { ...t, reason: `${t.reason}; file chưa có hình cùng loại để đặt hình mới nên phần tử chưa có trên sơ đồ` } : t))
  return { slots, grouping, targets: finalTargets, membersAfter, assigned, newSlots, unplaced: [...unplaced] }
}

/**
 * FLF-511: danh sách chỗ hình gốc đưa vào input `cr-propose` để AI chọn hình đích cho phần tử mới. CHỈ khi cách chia của file là
 * `unknown` (còn lại code tự chọn, không tốn credit). Mỗi dòng: `khoá | chú thích | loại | phần tử (mã tên)`.
 */
export const diagramSlotsText = (spine: Spine): string => {
  const slots = originalSlots(spine, "usecase")
  if (fileGrouping(slots, spine) !== "unknown") return ""
  const members = slots.filter((s) => s.members !== null)
  if (!members.length) return ""
  const names = new Map<string, string>([...spine.use_cases.map((u): [string, string] => [u.id, u.name]), ...spine.actors.map((a): [string, string] => [a.id, a.name])])
  return members
    .map((s) => {
      const list = s.members!.slice(0, 12).map((m) => `${m} ${names.get(m) ?? ""}`.trim())
      return `- ${s.key} | ${s.caption || "(no caption)"} | ${s.role} | ${list.join(", ")}${s.members!.length > 12 ? ", ..." : ""}`
    })
    .join("\n")
}
