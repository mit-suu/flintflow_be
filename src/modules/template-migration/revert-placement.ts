/**
 * "Trả về gợi ý ban đầu" cho mục cũ ở bước rà đổi mẫu: BA kéo thẻ về cột mục cũ / bấm × trên chip ⇒ mục cũ về đúng chỗ hệ thống gợi ý lúc
 * chuẩn bị (cặp + mục bị tách của `pairing_initial`, bỏ quyết định ghép chỗ của BA). Thuần, không đọc DB.
 */
import type { MigrationGroups } from "./classify.js"
import type { PairingResult, SectionPair } from "./pair-sections.js"

/** Bảng đổi cột / Record of Changes ở tab riêng, không phải "chỗ" của mục ⇒ trả về chỗ không đụng tới quyết định của chúng. */
const TABLE_KINDS: ReadonlySet<string> = new Set(["table_columns", "record_of_changes"])

/** Id các dòng quyết định "đặt mục ở đâu" (nhóm thừa + conflict không phải bảng) của các mục cũ cho trước. */
export const placementItemIds = (groups: MigrationGroups, oldKeys: ReadonlySet<string>): Set<string> => {
  const ids = new Set<string>()
  for (const e of groups.extra) if (oldKeys.has(e.old_key)) ids.add(e.id)
  for (const c of groups.conflict) if (oldKeys.has(c.old_key) && !TABLE_KINDS.has(c.kind)) ids.add(c.id)
  return ids
}

const unpaired = (oldKey: string): SectionPair => ({ old_key: oldKey, new_key: null, by: null, score: 0, needs_review: false })

/**
 * Cặp + mục bị tách của `oldKeys` về như `initial`. Mục mẫu mới ban đầu của nó nay đã có mục cũ khác (BA ghép vào) ⇒ không giành cặp:
 * mục đó thành chưa ghép rồi được gộp lại vào đúng heading ấy (`reclaimChoices`), nên vẫn hiện dưới chỗ ban đầu. Mục bị tách chỉ lấy lại các
 * heading còn trống (còn ≤ 1 thì thôi tách).
 */
export const revertPairs = (current: PairingResult, initial: PairingResult, oldKeys: ReadonlySet<string>): PairingResult => {
  const initialPair = new Map(initial.pairs.map((p) => [p.old_key, p]))
  const used = new Set(current.pairs.filter((p) => !oldKeys.has(p.old_key) && p.new_key).map((p) => p.new_key!))
  const pairs = current.pairs.map((p) => {
    if (!oldKeys.has(p.old_key)) return p
    const before = initialPair.get(p.old_key)
    if (!before?.new_key) return before ?? unpaired(p.old_key)
    if (used.has(before.new_key)) return unpaired(p.old_key)
    used.add(before.new_key)
    return before
  })
  const otherSplits = current.split.filter((s) => !oldKeys.has(s.old_key))
  for (const s of otherSplits) for (const k of s.new_keys) used.add(k)
  const restored = initial.split
    .filter((s) => oldKeys.has(s.old_key))
    .map((s) => {
      const own = pairs.find((p) => p.old_key === s.old_key)?.new_key
      return { ...s, new_keys: s.new_keys.filter((k) => k === own || !used.has(k)) }
    })
    .filter((s) => s.new_keys.length > 1)
  return { ...current, pairs, split: [...otherSplits, ...restored] }
}

/**
 * Mục trả về mà heading ban đầu đã có cặp khác: lựa chọn `move_to:<heading>` để gộp nó vào đúng heading đó (cùng chỗ người dùng thấy lúc
 * đầu, không bật mục khác ra).
 */
export const reclaimChoices = (initial: PairingResult, reverted: PairingResult, oldKeys: ReadonlySet<string>): Map<string, string> => {
  const initialPair = new Map(initial.pairs.map((p) => [p.old_key, p.new_key]))
  const out = new Map<string, string>()
  for (const p of reverted.pairs) {
    const before = initialPair.get(p.old_key)
    if (oldKeys.has(p.old_key) && before && !p.new_key) out.set(p.old_key, `move_to:${before}`)
  }
  return out
}

const sameKeys = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => {
  const x = [...(a ?? [])].sort()
  const y = [...(b ?? [])].sort()
  return x.length === y.length && x.every((k, i) => k === y[i])
}

/**
 * Mục cũ BA đã đổi chỗ so với gợi ý ban đầu (chip có ×, kéo về cột mục cũ được): cặp / mục bị tách khác `initial`, hoặc có quyết định đặt
 * chỗ khác lựa chọn hệ thống gợi ý. "Duyệt" gợi ý (quyết định = gợi ý) không tính là đổi chỗ.
 */
export const changedPlacements = (initial: PairingResult, current: PairingResult, groups: MigrationGroups, decisions: readonly { id: string; choice: string }[]): string[] => {
  const out = new Set<string>()
  const initialPair = new Map(initial.pairs.map((p) => [p.old_key, p.new_key]))
  const initialSplit = new Map(initial.split.map((s) => [s.old_key, s.new_keys]))
  const currentSplit = new Map(current.split.map((s) => [s.old_key, s.new_keys]))
  const choiceOf = new Map(decisions.map((d) => [d.id, d.choice]))
  const items = [...groups.extra, ...groups.conflict.filter((c) => !TABLE_KINDS.has(c.kind))]
  // Cặp ban đầu bị mục khác chiếm nhưng mục này được gộp lại đúng heading đó ⇒ vẫn là chỗ ban đầu
  const reclaimed = new Set(items.filter((i) => choiceOf.get(i.id) === `move_to:${initialPair.get(i.old_key)}`).map((i) => i.old_key))
  for (const p of current.pairs) {
    const before = initialPair.get(p.old_key) ?? null
    if (before !== p.new_key && !(p.new_key === null && reclaimed.has(p.old_key))) out.add(p.old_key)
    else if (!sameKeys(initialSplit.get(p.old_key), currentSplit.get(p.old_key))) out.add(p.old_key)
  }
  for (const item of items) {
    const choice = choiceOf.get(item.id)
    if (choice !== undefined && choice !== item.suggested && !reclaimed.has(item.old_key)) out.add(item.old_key)
  }
  return current.pairs.map((p) => p.old_key).filter((k) => out.has(k))
}
