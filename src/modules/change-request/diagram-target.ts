/**
 * FLF-511 — hệ thống chọn hình đích cho phần tử mới của CR (spec mục 5.3). Người tạo CR chỉ duyệt Thay / Giữ, không chọn
 * hình đích.
 *
 * Cách chia của file suy từ `members` của các chỗ hình gốc, không đoán theo chữ trong chú thích. Hàm thuần: không đọc DB,
 * không gọi AI. Khối cũ không có `members` (`slot.members === null`) không tham gia (giữ hành vi §4.13).
 */

import { featureOfUseCase } from "../diagram/renderers/usecase.renderer.js"
import type { OriginalSlot } from "../spine/original-diagram.js"
import type { Actor, Spine, UseCase } from "../spine/spine.types.js"

/** Cách file chia hình use case. `unknown` ⇒ cần điểm chung hoặc AI chọn. */
export type FileGrouping = "feature" | "actor" | "overview" | "unknown"

/**
 * Số use case tối đa mỗi hình trước khi coi là "đầy" (mặc định 30 = trần hình của dự án import, P10). Không nhỏ hơn số use case
 * của hình lớn nhất đã có trong file. Là đối tượng để test hạ ngưỡng xuống nhỏ mà không cần dựng 30 use case.
 */
export const diagramCapacity = { max: 30 }

/** Khoá hình đích mới: `new:<khoá nhóm>`. Phần tử mới cùng nhóm dùng chung một khoá. */
export const NEW_TARGET_PREFIX = "new:"

export const isNewTarget = (target: string): boolean => target.startsWith(NEW_TARGET_PREFIX)

/** Hình đích của một phần tử mới. `target` là khoá chỗ (`OriginalSlot.key`) hoặc `new:<khoá nhóm>`; `reason` cho người duyệt. */
export interface DiagramTarget {
  element_id: string
  target: string
  reason: string
}

/** Phần tử CR thêm cần có chỗ trên sơ đồ. */
export interface NewDiagramElement {
  id: string
  entity: "use_cases" | "actors"
}

/** Khoá nhóm của hình mới dành cho actor có cha. */
export const HIERARCHY_GROUP = "hierarchy"
/** Khoá nhóm khi không xác định được tính năng / tác nhân chính. */
export const MISC_GROUP = "misc"

/** Chỗ hình use case (không tính hình phân cấp) mà ta biết `members`. */
const useCaseSlots = (slots: readonly OriginalSlot[]): OriginalSlot[] => slots.filter((s) => s.role === "usecase" && s.members !== null)
const hierarchySlots = (slots: readonly OriginalSlot[]): OriginalSlot[] => slots.filter((s) => s.role === "actor_hierarchy" && s.members !== null)

const ucById = (spine: Pick<Spine, "use_cases">): Map<string, UseCase> => new Map(spine.use_cases.map((u) => [u.id, u]))

/** Tác nhân chính của use case: actor NGƯỜI đầu tiên trong `actor_ids` (actor còn tồn tại). */
export const primaryActorOf = (uc: UseCase, spine: Pick<Spine, "actors">): string | null => {
  for (const id of uc.actor_ids) {
    const actor = spine.actors.find((a) => a.id === id)
    if (actor && actor.kind === "human") return actor.id
  }
  return null
}

/** Use case thật nằm trong `members` của chỗ. */
const membersOf = (slot: OriginalSlot, byId: Map<string, UseCase>): UseCase[] => (slot.members ?? []).flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))

/** Suy cách file chia hình từ `members` của các chỗ `role = usecase` (spec 5.2). */
export const fileGrouping = (slots: readonly OriginalSlot[], spine: Spine): FileGrouping => {
  const usable = useCaseSlots(slots)
  if (usable.length === 0) return "unknown"
  if (usable.length === 1) return "overview"
  const byId = ucById(spine)
  const distinctOneEach = (sets: readonly Set<string>[]): boolean => {
    const filled = sets.filter((s) => s.size > 0)
    if (filled.length < 2 || filled.some((s) => s.size !== 1)) return false
    const values = filled.map((s) => [...s][0])
    return new Set(values).size === values.length
  }
  const features = usable.map((s) => new Set(membersOf(s, byId).flatMap((u) => featureOfUseCase(u, spine) ?? [])))
  if (distinctOneEach(features)) return "feature"
  const actors = usable.map((s) => new Set(membersOf(s, byId).flatMap((u) => primaryActorOf(u, spine) ?? [])))
  if (distinctOneEach(actors)) return "actor"
  return "unknown"
}

const slotLabel = (slot: OriginalSlot): string => (slot.caption ? `"${slot.caption}"` : `hình thứ ${slot.ordinal + 1} của mục`)
const ucLabel = (uc: UseCase): string => `${uc.id} (${uc.name})`
const featureName = (spine: Pick<Spine, "features">, id: string): string => spine.features.find((f) => f.id === id)?.name ?? id
const actorName = (spine: Pick<Spine, "actors">, id: string): string => spine.actors.find((a) => a.id === id)?.name ?? id

/**
 * Khoá nhóm của hình MỚI cho use case: file chia theo tác nhân ⇒ tác nhân chính; còn lại ⇒ tính năng, không có tính năng ⇒ `misc`.
 * Không tách theo tác nhân khi file không chia theo tác nhân: các use case mới cùng một CR chưa biết tính năng gộp chung MỘT hình
 * (trước đây 3 use case của 3 tác nhân ra 3 hình).
 */
export const groupKeyOf = (uc: UseCase, spine: Spine, grouping: FileGrouping): string => {
  const feature = featureOfUseCase(uc, spine)
  const actor = primaryActorOf(uc, spine)
  return (grouping === "actor" ? (actor ?? feature) : feature) ?? MISC_GROUP
}

// ─── so tên (FLF-511): file không cho biết use case thuộc tính năng nào ⇒ so chữ trong tên với tên các use case của từng hình ───

/** Từ nối / từ chung không mang nghĩa nhóm (tiếng Anh + Việt) và từ của chính chú thích kiểu "Use Cases - …". */
const STOP_WORDS = new Set(["the", "and", "for", "from", "with", "after", "before", "use", "case", "cases", "diagram", "của", "cho", "các", "một", "và", "khi", "sau", "trước"])

const stem = (w: string): string => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)

/** Các từ có nghĩa của một tên (chữ thường, bỏ từ ≤ 2 ký tự và từ chung, "grades" ≡ "grade"). */
export const nameTokens = (name: string): string[] =>
  [...new Set(name.toLowerCase().normalize("NFC").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !STOP_WORDS.has(w)).map(stem))]

/** Phần tên của chú thích dạng "<tiền tố> - <tên>" (không có dấu ngăn ⇒ cả chú thích). */
const captionName = (slot: OriginalSlot): string => {
  const caption = slot.caption.trim()
  return SEPARATED.exec(caption)?.[3]?.trim() ?? caption
}

/** Số từ có nghĩa dùng chung giữa tên use case và (tên các use case của hình + chú thích của hình). */
const nameScore = (uc: UseCase, slot: OriginalSlot, byId: Map<string, UseCase>): number => {
  const own = new Set(nameTokens(uc.name))
  if (own.size === 0) return 0
  const slotTokens = new Set([...membersOf(slot, byId).flatMap((m) => nameTokens(m.name)), ...nameTokens(captionName(slot))])
  return [...own].filter((t) => slotTokens.has(t)).length
}

/**
 * Điểm chung của use case với một chỗ: tác nhân dùng chung + quan hệ include / extend với use case trong chỗ + từ chung trong
 * tên (trọng số 3, vì tác nhân thường xuất hiện ở nhiều hình cùng lúc nên hay hoà).
 */
const affinity = (uc: UseCase, slot: OriginalSlot, byId: Map<string, UseCase>): number => {
  const members = membersOf(slot, byId)
  const actors = new Set(members.flatMap((m) => m.actor_ids))
  const related = new Set([...uc.includes, ...uc.extends])
  const shared = uc.actor_ids.filter((a) => actors.has(a)).length
  const links = members.filter((m) => related.has(m.id) || m.includes.includes(uc.id) || m.extends.includes(uc.id)).length
  return shared + links + 3 * nameScore(uc, slot, byId)
}

/**
 * Hình đích cho từng phần tử mới. Cách chia `unknown` mà không chọn được theo điểm chung (hoà / không có điểm chung) ⇒ giá trị
 * `null` (để AI chọn trong lượt `cr-propose`). Ngưỡng "đầy" = `diagramCapacity.max` use case mỗi hình (cách chia
 * `overview` — file chỉ một hình — không có ngưỡng). `spine` là dữ liệu SAU CR.
 */
export const chooseTargets = (
  elements: readonly NewDiagramElement[],
  slots: readonly OriginalSlot[],
  grouping: FileGrouping,
  spine: Spine,
  /** FLF-511: có (kể cả rỗng) ⇒ không trả `null`: dùng gợi ý của AI nếu có, không thì hình trùng tên, không thì hình mới. */
  hints?: ReadonlyMap<string, DiagramTarget>
): Map<string, DiagramTarget | null> => {
  const out = new Map<string, DiagramTarget | null>()
  const byId = ucById(spine)
  const ucSlots = useCaseSlots(slots)
  const hierSlots = hierarchySlots(slots)
  // Số phần tử tính vào "đầy": hình use case chỉ đếm USE CASE (không đếm tác nhân vẽ kèm), hình phân cấp đếm tác nhân
  const countOf = (s: OriginalSlot): number => (s.members ?? []).filter((id) => s.role === "actor_hierarchy" || byId.has(id)).length
  // "Hình đầy": đạt `diagramCapacity.max` use case, hoặc bằng hình lớn nhất file đã có nếu file có hình lớn hơn ngưỡng
  const capacity = Math.max(diagramCapacity.max, ...[...ucSlots, ...hierSlots].map(countOf))
  /** Số phần tử hiện có của mỗi chỗ, tăng dần khi gán thêm. */
  const size = new Map(slots.map((s) => [s.key, countOf(s)]))
  /** Hình mới: số phần tử đã gán theo khoá gốc, để tách tiếp khi hình mới cũng đầy. */
  const fresh = new Map<string, { index: number; count: number }>()

  const isFull = (slot: OriginalSlot): boolean => {
    if (grouping === "overview" && slot.role === "usecase") return false
    return (size.get(slot.key) ?? 0) >= capacity
  }
  const toSlot = (element: string, slot: OriginalSlot, reason: string): DiagramTarget => {
    size.set(slot.key, (size.get(slot.key) ?? 0) + 1)
    return { element_id: element, target: slot.key, reason }
  }
  const toNew = (element: string, base: string, role: "usecase" | "actor_hierarchy", reason: string): DiagramTarget => {
    const cap = grouping === "overview" && role === "usecase" ? 0 : capacity
    const state = fresh.get(`${role}|${base}`) ?? { index: 0, count: 0 }
    if (cap > 0 && state.count >= cap) {
      state.index += 1
      state.count = 0
    }
    state.count += 1
    fresh.set(`${role}|${base}`, state)
    return { element_id: element, target: `${NEW_TARGET_PREFIX}${base}${state.index ? `~${state.index + 1}` : ""}`, reason }
  }
  /** Chọn trong `candidates` chỗ chưa đầy (ít phần tử nhất); đều đầy ⇒ undefined. */
  const roomy = (candidates: readonly OriginalSlot[]): OriginalSlot | undefined =>
    [...candidates].filter((s) => !isFull(s)).sort((a, b) => (size.get(a.key) ?? 0) - (size.get(b.key) ?? 0))[0]

  for (const el of [...elements].sort((a, b) => a.id.localeCompare(b.id))) {
    if (el.entity === "actors") {
      const actor: Actor | undefined = spine.actors.find((a) => a.id === el.id)
      if (!actor?.parent_id) {
        out.set(el.id, null)
        continue
      }
      const why = `Tác nhân ${actor.name} có tác nhân cha ${actorName(spine, actor.parent_id)} nên vào hình phân cấp tác nhân`
      const slot = roomy(hierSlots)
      out.set(el.id, slot ? toSlot(el.id, slot, `${why} ${slotLabel(slot)}`) : toNew(el.id, HIERARCHY_GROUP, "actor_hierarchy", hierSlots.length ? `${why}; hình phân cấp hiện có đã đầy nên thêm hình mới` : `${why}; file chưa có hình phân cấp`))
      continue
    }
    const uc = byId.get(el.id)
    if (!uc) {
      out.set(el.id, null)
      continue
    }
    const group = groupKeyOf(uc, spine, grouping)
    /**
     * Trước khi tạo hình mới: file đã có hình tên đúng tính năng / tác nhân của use case (vd chú thích "Use Cases - Dashboard"
     * cho tính năng Dashboard, "… - Academic Management Office" cho tác nhân đó) thì dùng lại hình đó, không tạo hình trùng tên.
     */
    const namedSlot = (): OriginalSlot | undefined => {
      const feature = featureOfUseCase(uc, spine)
      const actor = primaryActorOf(uc, spine)
      const names = [feature ? featureName(spine, feature) : null, actor ? actorName(spine, actor) : null].filter((n): n is string => !!n)
      for (const name of names) {
        const key = nameTokens(name).join(" ")
        const found = roomy(ucSlots.filter((s) => key && nameTokens(captionName(s)).join(" ") === key))
        if (found) return found
      }
      return undefined
    }
    const newBecause = (why: string): DiagramTarget => {
      const named = namedSlot()
      if (named) return toSlot(el.id, named, `${ucLabel(uc)} trùng tên với hình ${slotLabel(named)} của file nên thêm vào hình đó`)
      return toNew(el.id, group, "usecase", `${ucLabel(uc)} ${why}`)
    }
    const fit = (candidates: readonly OriginalSlot[], match: string, absent: string): DiagramTarget => {
      const slot = roomy(candidates)
      if (slot) return toSlot(el.id, slot, `${ucLabel(uc)} ${match} ${slotLabel(slot)}`)
      return newBecause(candidates.length ? `${match} các hình hiện có nhưng các hình đó đã đầy nên thêm hình mới` : absent)
    }
    const byAffinity = (): DiagramTarget | null | undefined => {
      const scored = ucSlots.map((s) => ({ s, score: affinity(uc, s, byId) })).sort((a, b) => b.score - a.score)
      if (!scored.length || scored[0].score === 0 || (scored[1] && scored[1].score === scored[0].score)) return undefined
      const best = scored[0].s
      return isFull(best)
        ? newBecause(`có nhiều điểm chung nhất với hình ${slotLabel(best)} nhưng hình đó đã đầy nên thêm hình mới`)
        : toSlot(el.id, best, `${ucLabel(uc)} dùng chung tác nhân hoặc có quan hệ với các use case của hình`)
    }

    if (grouping === "overview") {
      const only = ucSlots[0]
      out.set(el.id, toSlot(el.id, only, `${ucLabel(uc)} vào hình duy nhất của file ${slotLabel(only)}`))
    } else if (grouping === "feature" && featureOfUseCase(uc, spine)) {
      const feature = featureOfUseCase(uc, spine)!
      const same = ucSlots.filter((s) => membersOf(s, byId).some((m) => featureOfUseCase(m, spine) === feature))
      out.set(el.id, fit(same, `cùng tính năng ${featureName(spine, feature)} với các use case của`, `thuộc tính năng ${featureName(spine, feature)} chưa có hình nên thêm hình mới`))
    } else if (grouping === "actor" && primaryActorOf(uc, spine)) {
      const actor = primaryActorOf(uc, spine)!
      const same = ucSlots.filter((s) => membersOf(s, byId).some((m) => primaryActorOf(m, spine) === actor))
      out.set(el.id, fit(same, `cùng tác nhân chính ${actorName(spine, actor)} với các use case của`, `có tác nhân chính ${actorName(spine, actor)} chưa có hình nên thêm hình mới`))
    } else {
      // `unknown`, hoặc use case không có tính năng / tác nhân chính để theo cách chia của file: theo điểm chung
      const found = byAffinity()
      if (found !== undefined) out.set(el.id, found)
      else if (grouping === "unknown" && !hints) out.set(el.id, null)
      else {
        const hint = hints?.get(el.id)
        const hinted = hint && (isNewTarget(hint.target) || ucSlots.some((s) => s.key === hint.target)) ? hint : undefined
        out.set(el.id, hinted ?? newBecause("chưa có hình phù hợp theo cách chia của file nên thêm hình mới"))
      }
    }
  }
  return out
}

/** Tách chú thích dạng "<tiền tố><dấu ngăn><tên>": dấu ngăn là " - ", " – ", " — " hoặc ": ". */
const SEPARATED = /^(.+?)(\s[-–—]\s|:\s)(.+)$/
/** Chú thích đánh số: "Hình 3: …", "Figure 2 - …", "H4 · …". */
const NUMBERED = /^((?:Hình|Figure|Fig\.?|H)\s*)(\d+)(\s*[:.\-–—·]\s*)(.*)$/i

/** Chú thích cho hình mới, bắt chước mẫu chú thích của file (vd "Use Cases - <tên>"); file không có chú thích ⇒ "". */
export const captionLike = (slots: readonly OriginalSlot[], name: string): string => {
  // Mẫu lấy từ hình use case; không có thì từ các chỗ được đưa vào (vd hình phân cấp)
  const pool = slots.some((s) => s.role === "usecase") ? slots.filter((s) => s.role === "usecase") : slots
  const usable = pool.map((s) => s.caption.trim()).filter(Boolean)
  if (!usable.length) return ""
  const label = name.trim()
  const numbered = usable.flatMap((c) => {
    const m = NUMBERED.exec(c)
    return m ? [m] : []
  })
  if (numbered.length === usable.length) {
    const next = Math.max(...numbered.map((m) => Number(m[2]))) + 1
    const last = numbered[numbered.length - 1]
    return `${last[1]}${next}${last[3]}${label}`
  }
  // Tiền tố chung nhiều nhất của các chú thích dạng "<tiền tố> - <tên>"
  const counts = new Map<string, { n: number; sep: string }>()
  for (const c of usable) {
    const m = SEPARATED.exec(c)
    if (!m) continue
    const prev = counts.get(m[1].trim())
    counts.set(m[1].trim(), { n: (prev?.n ?? 0) + 1, sep: prev?.sep ?? m[2] })
  }
  const best = [...counts.entries()].sort((a, b) => b[1].n - a[1].n)[0]
  if (best) return `${best[0]}${best[1].sep}${label}`
  return label
}
