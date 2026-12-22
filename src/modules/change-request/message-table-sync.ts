/**
 * FLF-552: bảng thông báo của file upload (mục 5.3 giữ nguyên văn ở `custom_sections`) và danh sách `messages[]` là hai bản của
 * cùng dữ liệu; tài liệu in bảng đó **vá theo `messages[]`** (`render/file-table-patch.ts`). Vì vậy đề xuất chỉ sửa bảng sẽ mất
 * khi in: dòng thêm bị bỏ, ô sửa bị ghi đè, dòng xoá hiện lại. Module này suy ra op `messages[]` còn thiếu từ chỗ bảng thay đổi
 * và gắn vào chính đề xuất của bảng, nên duyệt / so sánh / ghi / hoàn tác đi như mọi op khác. Hàm thuần - không DB, không AI.
 */

import { matchColumnOf, resolveFileTableColumns } from "../render/file-table-patch.js"
import { formatFor, ID_FORMATS, nextIdIn } from "../spine/id-allocator.js"
import { messageTypeOf } from "../spine/message-type.js"
import { planTransaction, TransactionRejectedError } from "../spine/op-engine.js"
import { userOpSchema, type Op } from "../spine/op.types.js"
import type { SectionSegments } from "../spine/segment-hash.js"
import type { CustomBlock, Spine } from "../spine/spine.types.js"
import type { IChangeLocation } from "./change-location.model.js"
import type { FoundLocation } from "./spine-location.js"

const MESSAGES_SECTION = "fixed:5.3"
const MESSAGES_SLOT = "messages[]"
/** Dấu nhận op do code suy ra - tính lại được nên lần sau bỏ đi rồi suy lại. */
export const TABLE_SYNC_REASON = "Cập nhật danh sách thông báo theo bảng"

type Message = Spine["messages"][number]
type RawOp = { op?: unknown; path?: unknown; value?: unknown; reason?: unknown }

export const isTableSyncOp = (raw: unknown): boolean => {
  const op = raw as RawOp | null
  return op?.reason === TABLE_SYNC_REASON && typeof op.path === "string" && op.path.startsWith("messages[")
}

const norm = (s: string): string => s.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim()

interface MessageTable {
  rows: readonly string[][]
  /** Field của từng cột (`code`, `text`…), `null` = cột riêng của khách. */
  fields: readonly (string | null)[]
  codeColumn: number
}

/** Bảng thông báo trong khối của mục (bảng đầu tiên, như bộ in); không phải bảng thông báo có cột mã ⇒ `null`. */
const messageTable = (blocks: readonly CustomBlock[] | undefined): MessageTable | null => {
  const rows = blocks?.find((b) => b.kind === "table" && b.rows?.length)?.rows
  if (!rows) return null
  const columns = resolveFileTableColumns(rows, MESSAGES_SECTION, null, [])
  const codeColumn = columns?.entity === "messages" ? matchColumnOf(columns) : null
  return columns && codeColumn !== null && columns.fields[codeColumn] === "code" ? { rows, fields: columns.fields, codeColumn } : null
}

const blocksOf = (spine: Spine, id: string): readonly CustomBlock[] | undefined => spine.custom_sections.find((c) => c.id === id)?.blocks

/** Mục riêng giữ bảng thông báo mà bộ in vá theo `messages[]`. */
export const messageTableSections = (spine: Spine, segments: readonly SectionSegments[]): string[] =>
  segments
    .filter((r) => r.section_id === MESSAGES_SECTION)
    .flatMap((r) => r.parts.flatMap((p) => (p.kind === "original" ? [p.custom_id] : [])))
    .filter((id) => messageTable(blocksOf(spine, id)))

/**
 * C-3: chỗ "thêm thông báo mới" là chính bảng của file nếu có - người dùng thấy dòng mới đúng chỗ trong bảng, danh sách do
 * `syncMessageTables` thêm theo. Không có bảng nào ⇒ giữ ô thêm mới của danh sách.
 */
export const messageSlotToTable = (spine: Spine, segments: readonly SectionSegments[], found: readonly FoundLocation[]): FoundLocation[] => {
  const id = found.some((f) => f.path === MESSAGES_SLOT) ? messageTableSections(spine, segments)[0] : undefined
  if (!id) return [...found]
  const path = `custom_sections[id=${id}]`
  const rest = found.filter((f) => f.path !== MESSAGES_SLOT)
  if (rest.some((f) => f.path === path)) return rest
  return [...rest, { path, section_id: `custom:${id}`, found_by: ["spine_link"], entity_paths: [MESSAGES_SECTION], owner_step: null }]
}

const cellOf = (t: MessageTable, row: readonly string[], field: string): string | undefined => {
  const at = t.fields.indexOf(field)
  return at < 0 ? undefined : (row[at] ?? "").trim()
}

/** Tên chức năng trong ô ("A, B") ⇒ id; tên có thể chứa dấu phẩy nên thử cụm dài trước. Còn chữ không khớp tên nào ⇒ `null`. */
const functionIds = (cell: string, functions: Spine["functions"]): string[] | null => {
  const byName = new Map(functions.flatMap((f) => [[norm(f.name), f.id], [norm(f.id), f.id]] as [string, string][]))
  const parts = cell.split(",").map((p) => p.trim()).filter(Boolean)
  const ids: string[] = []
  for (let i = 0; i < parts.length; ) {
    let end = parts.length
    while (end > i && !byName.has(norm(parts.slice(i, end).join(", ")))) end--
    if (end === i) return null
    ids.push(byName.get(norm(parts.slice(i, end).join(", ")))!)
    i = end
  }
  return [...new Set(ids)]
}

const FIELDS = ["text", "context", "type", "function_ids"] as const

/** Giá trị field theo ô của bảng; `undefined` = bảng không có cột này hoặc ô không đọc được ⇒ không đụng field. */
const fieldValue = (field: (typeof FIELDS)[number], cell: string | undefined, functions: Spine["functions"]): unknown => {
  if (cell === undefined) return undefined
  if (field === "type") return cell ? (messageTypeOf(cell) ?? undefined) : null
  if (field === "function_ids") return functionIds(cell, functions) ?? undefined
  return cell
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)

/** Op `messages[]` còn thiếu để danh sách khớp chỗ bảng vừa đổi. `after`: Spine sau mọi op khác của CR. */
const missingOps = (before: MessageTable, now: MessageTable, spine: Spine, after: Spine, keptIds: ReadonlyMap<string, string>, takenIds: Set<string>): Op[] => {
  const ops: Op[] = []
  const codeOf = (t: MessageTable, row: readonly string[]): string => norm(row[t.codeColumn] ?? "")
  const oldBody = before.rows.slice(1)
  const newBody = now.rows.slice(1)
  const oldByCode = new Map(oldBody.map((r) => [codeOf(before, r), r]))
  const newByCode = new Map(newBody.map((r) => [codeOf(now, r), r]))
  const messageOf = (s: Spine, code: string): Message | undefined => s.messages.find((m) => norm(m.code) === code)
  const set = (id: string, field: string, value: unknown) => ops.push({ op: "set", path: `messages[id=${id}].${field}`, value, reason: TABLE_SYNC_REASON })

  // Đổi mã của một dòng: cùng số dòng, cùng chỗ, mã cũ biến mất và mã mới chưa có ⇒ vẫn là thông báo đó
  const renamed = new Map<string, string>()
  if (oldBody.length === newBody.length) {
    oldBody.forEach((row, i) => {
      const from = codeOf(before, row)
      const to = codeOf(now, newBody[i])
      if (from && to && from !== to && !newByCode.has(from) && !oldByCode.has(to)) renamed.set(to, from)
    })
  }
  const renamedFrom = new Set(renamed.values())

  for (const [code, row] of newByCode) {
    if (!code) continue
    const oldCode = renamed.get(code) ?? code
    const oldRow = oldByCode.get(oldCode)
    if (!oldRow) {
      if (messageOf(after, code)) continue
      const id = keptIds.get(code) ?? nextIdIn([...takenIds], formatFor([...takenIds], ID_FORMATS.messages))
      takenIds.add(id)
      const value = Object.fromEntries(
        FIELDS.flatMap((f) => {
          const v = fieldValue(f, cellOf(now, row, f), after.functions)
          return v === undefined ? [] : [[f, v]]
        })
      )
      ops.push({ op: "add", path: MESSAGES_SLOT, value: { function_ids: [], ...value, id, code: (row[now.codeColumn] ?? "").trim() }, reason: TABLE_SYNC_REASON })
      continue
    }
    const original = messageOf(spine, oldCode)
    const current = original && after.messages.find((m) => m.id === original.id)
    if (!original || !current) continue
    if (oldCode !== code && norm(current.code) === oldCode) set(current.id, "code", (row[now.codeColumn] ?? "").trim())
    for (const field of FIELDS) {
      const cell = cellOf(now, row, field)
      // Chỗ khác của CR đã sửa field này của thông báo ⇒ tôn trọng bản đó
      if (cell === cellOf(before, oldRow, field) || !same(current[field], original[field])) continue
      const value = fieldValue(field, cell, after.functions)
      if (value !== undefined && !same(value, current[field])) set(current.id, field, value)
    }
  }
  for (const code of oldByCode.keys()) {
    if (!code || newByCode.has(code) || renamedFrom.has(code)) continue
    const message = messageOf(after, code)
    if (message) ops.push({ op: "remove", path: `messages[id=${message.id}]`, reason: TABLE_SYNC_REASON })
  }
  return ops
}

type SyncLocation = Pick<IChangeLocation, "path" | "conclusion" | "proposal">

/**
 * Tính lại op đồng bộ cho mọi đề xuất sửa bảng thông báo của CR (ghi đè `proposal.spine_ops`); trả các vị trí có op đổi. Gọi lại
 * nhiều lần cho cùng kết quả. Op của CR chưa chạy khô được ⇒ để nguyên, bước kiểm sẽ báo lỗi thật.
 */
export const syncMessageTables = <L extends SyncLocation>(spine: Spine, segments: readonly SectionSegments[], locations: readonly L[]): L[] => {
  const paths = new Map(messageTableSections(spine, segments).map((id) => [`custom_sections[id=${id}]`, id]))
  const targets = locations.filter((l) => paths.has(l.path) && l.conclusion === "edit" && l.proposal?.spine_ops?.length)
  if (!targets.length) return []

  const own = (l: SyncLocation): unknown[] => (l.proposal?.spine_ops ?? []).filter((o) => !isTableSyncOp(o))
  const ops: Op[] = []
  for (const l of locations) {
    if (l.conclusion !== "edit") continue
    for (const raw of own(l)) {
      const parsed = userOpSchema.safeParse(raw)
      if (!parsed.success) return []
      ops.push(parsed.data)
    }
  }
  let after: Spine
  try {
    after = planTransaction(spine, { base_version: spine.spine_version, ops, by: "message-table-sync" }, { startSeq: 1 }).spine
  } catch (err) {
    if (err instanceof TransactionRejectedError) return []
    throw err
  }

  const takenIds = new Set([...spine.messages, ...after.messages].map((m) => m.id))
  const changed: L[] = []
  for (const l of targets) {
    const id = paths.get(l.path)!
    const before = messageTable(blocksOf(spine, id))
    const now = messageTable(blocksOf(after, id))
    if (!before || !now) continue
    const previous = l.proposal!.spine_ops
    // Giữ id đã cấp ở lần trước để đề xuất không đổi giữa hai lần kiểm
    const keptIds = new Map(
      previous.filter(isTableSyncOp).flatMap((o) => {
        const v = (o as RawOp).value as { id?: unknown; code?: unknown } | undefined
        return (o as RawOp).op === "add" && typeof v?.id === "string" && typeof v.code === "string" ? [[norm(v.code), v.id] as [string, string]] : []
      })
    )
    const next = [...own(l), ...missingOps(before, now, spine, after, keptIds, takenIds)]
    if (JSON.stringify(next) === JSON.stringify(previous)) continue
    l.proposal!.spine_ops = next
    changed.push(l)
  }
  return changed
}
