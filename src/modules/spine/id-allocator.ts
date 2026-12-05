/**
 * id-allocator.ts
 * ─────────────────────────────────────────────────────────────────
 * Id của phần tử mới do SERVER cấp, không do model tự đánh (FLF-177 fix-plan WP-2 — BUG-02, BUG-08, BUG-35).
 *
 * Model tự đặt id dễ trùng id đã có (`A03`, `FN005`) ⇒ `set` đè lên phần tử khác thay vì `add`; hoặc đặt id
 * không có thật (`UC18`) rồi `set` vào đó ⇒ `path_not_resolved`. Từ nay op `add` vào collection có id được
 * phép **bỏ trống `id`** hoặc gửi id tạm `$new1`, `$newReminder`…; op engine cấp id kế tiếp theo đúng định
 * dạng của collection, và thay mọi tham chiếu tới id tạm ở các op sau trong cùng lô.
 *
 * Định dạng: tiền tố + số, độ rộng = max(độ rộng mặc định, độ rộng dài nhất đang có) — `FN01..FN04` (S-4.4
 * cũ) cùng tồn tại với `FN001..` thì phần tử mới vẫn là `FN005`, không sinh thêm kiểu thứ ba.
 * `validations` lồng trong function: `<function id>-V<n>`, duy nhất trên toàn Spine (bất biến 3 coi id
 * validation là một không gian chung). `statements` (29148) cùng cách: `<function id>-S<n>`.
 */

import type { Spine } from "./spine.types.js"

export interface IdFormat {
  prefix: string
  width: number
}

/** Định dạng mặc định theo fixture 19 màn (`fixtures/spine-fixture-19-screens.json`) và skill content. */
export const ID_FORMATS: Readonly<Record<string, IdFormat>> = Object.freeze({
  features: { prefix: "F", width: 1 },
  actors: { prefix: "A", width: 2 },
  roles: { prefix: "R", width: 1 },
  use_cases: { prefix: "UC", width: 2 },
  screens: { prefix: "S", width: 2 },
  permissions: { prefix: "P", width: 3 },
  entities: { prefix: "E", width: 2 },
  functions: { prefix: "FN", width: 3 },
  nfrs: { prefix: "N", width: 2 },
  business_rules: { prefix: "BR", width: 2 },
  common_requirements: { prefix: "CR", width: 2 },
  messages: { prefix: "MSG", width: 2 },
  other_requirements: { prefix: "OR", width: 2 },
  glossary: { prefix: "G", width: 2 },
  // FLF-365: mẫu IEEE 29148
  references: { prefix: "REF-", width: 2 },
  verifications: { prefix: "VER-", width: 2 },
  // 29148: ràng buộc thiết kế / chuẩn / pháp lý
  constraints: { prefix: "CON-", width: 2 },
  // FLF-390: sơ đồ triển khai
  deployment_nodes: { prefix: "DN", width: 2 },
  addendum: { prefix: "AD", width: 2 },
  custom_sections: { prefix: "CS", width: 2 },
  diagrams: { prefix: "D", width: 2 },
  assumptions: { prefix: "AS", width: 2 },
  decisions: { prefix: "DC", width: 2 },
  flags: { prefix: "FL", width: 3 },
  baselines: { prefix: "BL", width: 3 }
})

/** Id tạm do model đặt: `$new1`, `$newReminder`. Chữ cái sau `$` — "$50" trong văn bản không phải id tạm. */
export const PLACEHOLDER_ID_RE = /\$[A-Za-z][A-Za-z0-9_]*/g

export const isPlaceholderId = (value: unknown): value is string => typeof value === "string" && /^\$[A-Za-z][A-Za-z0-9_]*$/.test(value)

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

/**
 * Id đã từng bị xoá của dự án, nhóm theo collection — khoá đúng như tham số `collection` của `allocateId`
 * (`"use_cases"`, `"validations"`, `"states"`, `"activity_nodes"`, …). FLF-474 (plan fix #7, phần 7c):
 * mã đã xoá tính "đã dùng" để không bị cấp lại cho phần tử khác. Chỉ dùng khi **cấp mã mới**; xem
 * `spine/change-log.ts` `retiredIds` để tính tập này từ lịch sử `changes`.
 */
export type RetiredIds = ReadonlyMap<string, readonly string[]>

/** Id kế tiếp cho danh sách `existing` theo `format`; `retired` (mã đã xoá, FLF-474) cũng bị coi là đã dùng. */
export const nextIdIn = (existing: readonly string[], format: IdFormat, retired: readonly string[] = []): string => {
  const re = new RegExp(`^${escapeRe(format.prefix)}(\\d+)$`)
  let max = 0
  let width = format.width
  for (const id of existing) {
    const m = re.exec(id)
    if (!m) continue
    max = Math.max(max, Number(m[1]))
    width = Math.max(width, m[1].length)
  }
  for (const id of retired) {
    const m = re.exec(id)
    if (!m) continue
    max = Math.max(max, Number(m[1]))
    width = Math.max(width, m[1].length)
  }
  const taken = new Set(existing)
  for (let n = max + 1; ; n++) {
    const candidate = `${format.prefix}${String(n).padStart(width, "0")}`
    if (!taken.has(candidate)) return candidate
  }
}

/**
 * Khuôn id dùng cho `existing`: khuôn mặc định nếu tài liệu đang dùng nó (hoặc chưa có phần tử), ngược lại tiền tố
 * phổ biến nhất của các id `<tiền tố><số>` đang có. FLF-307: tài liệu upload đánh `UC-125`, `SCR-84` ⇒ phần tử mới
 * là `UC-126`, `SCR-85` thay vì `UC01`, `S01` lạc khuôn.
 */
export const formatFor = (existing: readonly string[], fallback: IdFormat): IdFormat => {
  const own = new RegExp(`^${escapeRe(fallback.prefix)}\\d+$`)
  if (existing.some((id) => own.test(id))) return fallback
  const counts = new Map<string, number>()
  for (const id of existing) {
    const m = /^(.*\D)\d+$/.exec(id)
    if (m) counts.set(m[1], (counts.get(m[1]) ?? 0) + 1)
  }
  const [prefix] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? []
  return prefix ? { prefix, width: 1 } : fallback
}

/** Collection này có được server cấp id không. */
export const allocatesIds = (collection: string): boolean => collection === "validations" || collection === "statements" || collection === "states" || collection === "activity_nodes" || collection in ID_FORMATS

/**
 * Id mới cho một phần tử thêm vào `collection`. `parentId` chỉ dùng cho `validations` (id function cha), `activity_nodes` (id use case) và `states` (id entity).
 * `null` ⇒ collection không do allocator quản lý (vd `steps`, `sections` — khoá có nghĩa, không đánh số).
 * `retired` (FLF-474): mã đã từng bị xoá của dự án, cũng bị coi là đã dùng — không cấp lại cho phần tử khác.
 */
export const allocateId = (spine: Spine, collection: string, parentId: string | null = null, retired?: RetiredIds): string | null => {
  const retiredFor = (key: string): readonly string[] => retired?.get(key) ?? []
  if (collection === "validations") {
    if (!parentId) return null
    const all = spine.functions.flatMap((f) => f.validations.map((v) => v.id))
    return nextIdIn(all, { prefix: `${parentId}-V`, width: 1 }, retiredFor("validations"))
  }
  if (collection === "statements") {
    // 29148: câu yêu cầu lồng trong function: `<function id>-S<n>`, duy nhất trên toàn Spine (verification trỏ tới bằng id)
    if (!parentId) return null
    return nextIdIn(spine.functions.flatMap((f) => (f.statements ?? []).map((s) => s.id)), { prefix: `${parentId}-S`, width: 1 }, retiredFor("statements"))
  }
  if (collection === "states") {
    // Trạng thái lồng trong entity: `<entity id>-ST<n>`, duy nhất trên toàn Spine (transition tham chiếu bằng id)
    if (!parentId) return null
    return nextIdIn(spine.entities.flatMap((e) => (e.states ?? []).map((s) => s.id)), { prefix: `${parentId}-ST`, width: 1 }, retiredFor("states"))
  }
  if (collection === "activity_nodes") {
    // FLF-390: nút activity lồng trong use case: `<use case id>-AN<n>`, duy nhất trên toàn Spine (flow tham chiếu bằng id)
    if (!parentId) return null
    return nextIdIn(spine.use_cases.flatMap((u) => (u.activity_nodes ?? []).map((n) => n.id)), { prefix: `${parentId}-AN`, width: 1 }, retiredFor("activity_nodes"))
  }
  const format = ID_FORMATS[collection]
  if (!format) return null
  const list = (spine as unknown as Record<string, unknown>)[collection]
  const ids = Array.isArray(list)
    ? list.map((el) => (typeof el === "object" && el !== null ? (el as { id?: unknown }).id : undefined)).filter((id): id is string => typeof id === "string")
    : []
  return nextIdIn(ids, formatFor(ids, format), retiredFor(collection))
}

/** Thay id tạm đã được cấp trong chuỗi (path, hoặc giá trị như `assumptions[].path`). */
export const substitutePlaceholders = (text: string, mapping: ReadonlyMap<string, string>): string =>
  mapping.size === 0 ? text : text.replace(PLACEHOLDER_ID_RE, (token) => mapping.get(token) ?? token)

/** Như `substitutePlaceholders` nhưng đi sâu vào object/mảng — không đụng key, chỉ giá trị chuỗi. */
export const substituteDeep = (value: unknown, mapping: ReadonlyMap<string, string>): unknown => {
  if (mapping.size === 0) return value
  if (typeof value === "string") return substitutePlaceholders(value, mapping)
  if (Array.isArray(value)) return value.map((v) => substituteDeep(v, mapping))
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteDeep(v, mapping)]))
  }
  return value
}
