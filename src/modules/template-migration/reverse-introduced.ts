import type { Change } from "../spine/spine.types.js"
import { DROP_FROM_PRINT, type MigrationGroups } from "./classify.js"
import { migrationTxn } from "./apply-plan.js"
import type { OldHeading, PairingResult } from "./pair-sections.js"

const CUSTOM_ADD = /^custom_sections\[id=([^\]]+)\]$/

/**
 * Quay về mẫu trước: mục riêng do **chính lần đổi mẫu đang đảo** thêm vào (heading của mẫu chưa có cặp, vd "1.5 Tổng quan tài liệu") mà
 * BA chưa sửa. Bước áp dụng đảo Change của lần đó nên Spine không còn các mục này — chúng không được ghép cặp (giành chỗ của mục thật) và
 * không được chèn lại vào tài liệu cũ (kèm số in sẵn của mẫu kia ⇒ đánh số sai).
 */
export const introducedByMigration = (
  changes: readonly Pick<Change, "txn" | "op" | "path">[],
  migrationId: string,
  oldHeadings: readonly Pick<OldHeading, "key">[],
  editedKeys: ReadonlySet<string>
): Set<string> => {
  const txn = migrationTxn(migrationId)
  const present = new Set(oldHeadings.map((h) => h.key))
  const out = new Set<string>()
  for (const c of changes) {
    const id = c.txn === txn && c.op === "add" ? CUSTOM_ADD.exec(c.path)?.[1] : undefined
    const key = id ? `custom:${id}` : null
    if (key && present.has(key) && !editedKeys.has(key)) out.add(key)
  }
  return out
}

/** Ghép cặp đã bỏ các mục do lần đổi mẫu thêm ⇒ thêm lại chúng thành dòng không cặp, đúng thứ tự tài liệu (bước dựng file / kiểm CR vẫn thấy để bỏ). */
export const withIntroducedUnpaired = (pairing: PairingResult, introduced: ReadonlySet<string>, oldHeadings: readonly Pick<OldHeading, "key">[]): PairingResult => {
  const order = new Map(oldHeadings.map((h, i) => [h.key, i]))
  const pos = (key: string): number => order.get(key) ?? Number.MAX_SAFE_INTEGER
  const added = [...introduced].map((old_key) => ({ old_key, new_key: null, by: null, score: 0, needs_review: false }))
  return { ...pairing, pairs: [...pairing.pairs, ...added].sort((a, b) => pos(a.old_key) - pos(b.old_key)) }
}

/**
 * Nhóm của lần quay về: mục do lần đổi mẫu thêm ⇒ bỏ luôn, không hỏi (`structure_only_dropped`). Mục không cặp mà heading là heading
 * của mẫu lần trước đã đổi sang (vd "4. Kiểm chứng") và BA chưa sửa ⇒ chọn sẵn "Không in ra": tài liệu cũ không có mục đó, dữ liệu vẫn
 * giữ trong Spine. BA vẫn đổi được lựa chọn.
 */
export const settleReverseGroups = (
  groups: MigrationGroups,
  introduced: ReadonlySet<string>,
  previousTargetHeadings: readonly { heading_text: string; section_id: string }[],
  editedKeys: ReadonlySet<string>
): MigrationGroups => {
  const fromPrevious = new Set(previousTargetHeadings.map((h) => `${h.section_id}\u0000${h.heading_text.trim()}`))
  const extra = groups.extra
    .filter((e) => !introduced.has(e.old_key))
    .map((e) =>
      !editedKeys.has(e.old_key) && e.choices.includes(DROP_FROM_PRINT) && fromPrevious.has(`${e.section_id}\u0000${e.heading_text.trim()}`)
        ? { ...e, suggested: DROP_FROM_PRINT, suggested_reason: "no_place" as const, confidence: "high" as const }
        : e
    )
  const dropped = [...groups.structure_only_dropped, ...[...introduced].filter((k) => !groups.structure_only_dropped.includes(k))]
  return { ...groups, extra, structure_only_dropped: dropped }
}
