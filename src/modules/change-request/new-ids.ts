/**
 * Id của phần tử CR thêm mới (FLF-307). Model tự đánh số khi `add` (`UC-91`, `SCR-84`) rất hay trùng id đã có — danh
 * sách trong prompt bị cắt, file upload xếp id không theo thứ tự — và C-5 trượt `duplicate_id`, AI làm lại, lại trùng.
 * Code đổi id trùng sang id chưa dùng (cùng khuôn với tài liệu) thay vì bắt AI làm lại. Hàm thuần — không DB.
 */

import { ID_FORMATS, formatFor, isPlaceholderId, nextIdIn, type RetiredIds } from "../spine/id-allocator.js"
import type { Spine } from "../spine/spine.types.js"
import type { IChangeLocation } from "./change-location.model.js"

type Rec = Record<string, unknown>

const isRecord = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v)

/** Mảng cấp gốc mà op `add` nhắm tới (`screens[]` ⇒ `screens`), chỉ với collection server đánh id. */
const addCollection = (op: unknown): string | null => {
  if (!isRecord(op) || op.op !== "add" || typeof op.path !== "string") return null
  const m = /^(\w+)\[\]$/.exec(op.path)
  return m && m[1] in ID_FORMATS ? m[1] : null
}

/** Thay giá trị chuỗi **trùng khớp cả chuỗi** với id cũ (không thay chuỗi con — "SCR-8" không đụng "SCR-84"). */
const remap = (value: unknown, mapping: ReadonlyMap<string, string>): unknown => {
  if (typeof value === "string") return mapping.get(value) ?? value
  if (Array.isArray(value)) return value.map((v) => remap(v, mapping))
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, remap(v, mapping)]))
  return value
}

/**
 * Chức năng mới phải mang mã của nhóm tính năng của nó: tài liệu đánh `FR-3.6.1…FR-3.6.4` cho F-3.6 mà model đặt
 * `FR-3.9.13` (số kế tiếp của nhóm cuối) ⇒ trả `FR-3.6.5`. `null` khi đã đúng nhóm, không có nhóm, hoặc tài liệu không
 * đánh mã theo nhóm (không chức năng nào của nhóm có dạng `<tiền tố><số nhóm>.<n>`).
 */
const featureFunctionId = (spine: Spine, value: Rec, id: string, taken: ReadonlySet<string>): string | null => {
  if (typeof value.feature_id !== "string") return null
  const own = spine.functions.filter((f) => f.feature_id === value.feature_id).map((f) => f.id)
  const m = own.map((x) => /^(.*?)(\d+(?:\.\d+)*)\.(\d+)$/.exec(x)).find(Boolean)
  if (!m) return null
  const prefix = `${m[1]}${m[2]}.`
  if (!own.every((x) => x.startsWith(prefix))) return null
  if (id.startsWith(prefix) && /^\d+$/.test(id.slice(prefix.length)) && !taken.has(id)) return null
  return nextIdIn([...taken].filter((x) => x.startsWith(prefix)), { prefix, width: 1 })
}

type IdLocation = Pick<IChangeLocation, "location_id" | "conclusion" | "proposal">

/**
 * Đổi id trùng trong các op `add` của CR (theo thứ tự vị trí): trùng phần tử có sẵn hoặc trùng phần tử vị trí trước của
 * cùng CR vừa thêm ⇒ id kế tiếp chưa dùng. Tham chiếu tới id cũ trong **op `add` khác** của CR đổi theo (phần tử mới
 * nhắc phần tử mới — model tưởng id đó còn trống); op `set`/`remove` giữ nguyên vì nhắm phần tử có sẵn.
 * Ghi đè `proposal.spine_ops` của vị trí bị đổi; trả các vị trí đó (caller tính lại `new_text` rồi lưu).
 *
 * `retired` (FLF-474): mã đã từng bị xoá của dự án (`spine/change-log.ts` `retiredIds`) — model nhìn Spine hiện tại
 * nên rất hay tự đặt đúng mã vừa bị xoá (lớn nhất trong khuôn); coi mã đó cũng là "đã dùng" để không bị cấp lại.
 */
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
/** Thay mã cũ đứng riêng (không dính chữ số / dấu chấm, nên FR-3.9.1 không ăn vào FR-3.9.13) trong chuỗi JSON của op. */
const renameFreshIds = (json: string, renames: ReadonlyMap<string, string>): string => {
  let out = json
  for (const [from, to] of renames) out = out.replace(new RegExp(`(?<![\\w.])${escapeRe(from)}(?![\\d.]*\\d)`, "g"), to)
  return out
}

export const reassignDuplicateIds =<L extends IdLocation>(spine: Spine, locations: readonly L[], retired: RetiredIds = new Map()): L[] => {
  const taken = new Map<string, Set<string>>()
  const takenIn = (collection: string): Set<string> => {
    let set = taken.get(collection)
    if (!set) {
      const list = (spine as unknown as Rec)[collection]
      set = new Set(Array.isArray(list) ? list.flatMap((el) => (isRecord(el) && typeof el.id === "string" ? [el.id] : [])) : [])
      for (const id of retired.get(collection) ?? []) set.add(id)
      taken.set(collection, set)
    }
    return set
  }

  const mapping = new Map<string, string>()
  // Mã mới model tự đặt sai nhóm (chưa từng tồn tại) ⇒ đổi theo ở MỌI op của CR, kể cả set/add lồng (`use_cases[id=UC27].function_ids[]`)
  const freshRenames = new Map<string, string>()
  const edits = locations.filter((l) => l.conclusion === "edit" && l.proposal?.spine_ops.length)
  const renamed = new Set<object>()
  for (const l of edits) {
    for (const op of l.proposal!.spine_ops) {
      const collection = addCollection(op)
      const value = collection ? (op as Rec).value : undefined
      if (!collection || !isRecord(value) || typeof value.id !== "string" || !value.id) continue
      let id: string = value.id
      if (isPlaceholderId(id)) continue
      const ids = takenIn(collection)
      const grouped = collection === "functions" ? featureFunctionId(spine, value, id, ids) : null
      if (grouped) {
        freshRenames.set(id, grouped)
        mapping.set(id, grouped)
        value.id = id = grouped
        renamed.add(value)
      } else if (ids.has(id)) {
        const fresh = nextIdIn([...ids], formatFor([...ids], ID_FORMATS[collection]))
        mapping.set(id, fresh)
        value.id = id = fresh
        renamed.add(value)
      }
      ids.add(id)
    }
  }
  if (!mapping.size) return []

  const changed: L[] = []
  for (const l of edits) {
    let touched = false
    const ops = l.proposal!.spine_ops.map((op) => {
      if (freshRenames.size && isRecord(op) && !addCollection(op)) {
        // đổi cả đường dẫn (`functions[id=FR-3.9.13].validations[]`) lẫn mã con (`FR-3.9.13-V1`) theo mã mới
        const before = JSON.stringify(op)
        const after = renameFreshIds(before, freshRenames)
        if (after !== before) {
          touched = true
          return JSON.parse(after) as typeof op
        }
        return op
      }
      if (!addCollection(op) || !isRecord((op as Rec).value)) return op
      // `id` của chính phần tử không remap (phần tử khác có thể vừa được đổi *khỏi* id này); field khác (`flow_to`,
      // `screen_id`, `extends`…) nhắc phần tử mới khác thì đổi theo
      const { id, ...rest } = (op as Rec).value as Rec
      const next = remap(rest, mapping) as Rec
      if (!renamed.has((op as Rec).value as object) && JSON.stringify(next) === JSON.stringify(rest)) return op
      touched = true
      return { ...(op as Rec), value: { id, ...next } }
    })
    if (touched) {
      l.proposal!.spine_ops = ops
      changed.push(l)
    }
  }
  return changed
}
