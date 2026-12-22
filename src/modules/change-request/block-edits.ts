/**
 * FLF-551: sửa theo dòng cho mục riêng dài (`custom_sections[id=…]`, vd bảng thông báo 203 dòng). Trước đây AI phải `set` lại
 * cả `blocks`: nội dung gửi đi bị cắt ở `LOCATION_VALUE_CHARS` nên AI không dám ghi, mà thấy đủ cũng không chép lại nổi trong
 * trần câu trả lời. Giờ AI đọc bản gọn (mỗi dòng bảng một dòng chữ, có số dòng) và chỉ trả các chỗ đổi; code đối chiếu chữ cũ
 * rồi ghép vào `blocks` gốc. Hàm thuần - không DB, không AI.
 */

import type { CustomBlock } from "../spine/spine.types.js"
import { LOCATION_VALUE_CHARS, LONG_SECTION_CHARS } from "./change-request.constants.js"
import { valueText } from "./spine-location.js"

/** `block` đếm từ 1; `row` đếm từ 0 (dòng tiêu đề của bảng), cả hai theo bản GỐC đã in cho AI. */
export type BlockEdit =
  | { op: "set_cell"; block: number; row: number; column: string; old: string; new: string }
  | { op: "add_row"; block: number; after_row: number; cells: string[] }
  | { op: "remove_row"; block: number; row: number; old: string }
  | { op: "set_text"; block: number; old: string; new: string }

export type BlockEditResult = { ok: true; blocks: CustomBlock[] } | { ok: false; error: string }

const SECTION_PATH = /^custom_sections\[id=[^\]]+\]$/

export const sectionBlocks = (value: unknown): CustomBlock[] | null => {
  const blocks = (value as { blocks?: unknown } | null | undefined)?.blocks
  return Array.isArray(blocks) ? (blocks as CustomBlock[]) : null
}

/** Mục riêng mà JSON dài hơn trần giá trị một vị trí ⇒ đi đường sửa theo dòng. */
export const isLongSection = (path: string, value: unknown): boolean =>
  SECTION_PATH.test(path) && sectionBlocks(value) !== null && valueText(value).length > LOCATION_VALUE_CHARS

// ─── in cho AI ───────────────────────────────────────────────────

const encode = (s: string): string => s.replace(/\\/g, "\\\\").replace(/\r?\n/g, "\\n").replace(/\|/g, "\\|")
const decode = (s: string): string => s.replace(/\\([\\n|])/g, (_, c: string) => (c === "n" ? "\n" : c))

/** Tên cột AI dùng: chữ dòng tiêu đề; trống hoặc trùng ⇒ `C1`, `C2`… */
export const columnNames = (rows: readonly (readonly string[])[]): string[] => {
  const width = Math.max(0, ...rows.map((r) => r.length))
  const header = Array.from({ length: width }, (_, i) => squash(rows[0]?.[i] ?? ""))
  return header.map((h, i) => (h && header.filter((x) => fold(x) === fold(h)).length === 1 ? h : `C${i + 1}`))
}

const rowLine = (row: readonly string[], i: number): string => `  R${i} | ${row.map(encode).join(" | ")}`

export interface BlocksPrompt {
  text: string
  shownRows: number
  totalRows: number
}

const print = (blocks: readonly CustomBlock[], keep: (block: number, row: number) => boolean): BlocksPrompt => {
  let shownRows = 0
  let totalRows = 0
  const lines: string[] = []
  blocks.forEach((b, bi) => {
    const tag = `B${bi + 1}`
    if (b.kind !== "table") {
      if (b.kind === "image") lines.push(`${tag} image (cannot be edited)`)
      else if (keep(bi, -1)) lines.push(`${tag} ${b.kind}: ${encode(b.text)}`)
      else lines.push(`${tag} ${b.kind}: (not shown)`)
      return
    }
    const rows = b.rows ?? []
    totalRows += rows.length
    lines.push(`${tag} table, ${rows.length} rows (R0 = header), columns: ${columnNames(rows).map(encode).join(" | ")}`)
    rows.forEach((r, ri) => {
      if (ri !== 0 && !keep(bi, ri)) return
      shownRows += 1
      lines.push(rowLine(r, ri))
    })
  })
  return { text: lines.join("\n"), shownRows, totalRows }
}

/**
 * Nội dung mục dạng gọn. Vừa `LONG_SECTION_CHARS` ⇒ đủ mọi dòng. Dài hơn ⇒ dòng tiêu đề + dòng liên quan (`relevant`) + một
 * dòng kề mỗi bên; không dòng nào khớp hoặc vẫn quá dài ⇒ lấy tới trần. In thiếu thì luôn nói rõ thiếu bao nhiêu.
 */
export const blocksPromptText = (blocks: readonly CustomBlock[], relevant: (text: string) => boolean = () => false, limit = LONG_SECTION_CHARS): BlocksPrompt => {
  const full = print(blocks, () => true)
  if (full.text.length <= limit) return full
  const hit = new Set<string>()
  blocks.forEach((b, bi) => {
    if (b.kind !== "table") {
      if (relevant(b.text)) hit.add(`${bi}:-1`)
      return
    }
    ;(b.rows ?? []).forEach((r, ri) => {
      if (relevant(r.join(" | "))) for (const n of [ri - 1, ri, ri + 1]) hit.add(`${bi}:${n}`)
    })
  })
  const picked = hit.size ? print(blocks, (b, r) => hit.has(`${b}:${r}`)) : full
  const text = picked.text.length > limit ? picked.text.slice(0, picked.text.lastIndexOf("\n", limit)) : picked.text
  const shownRows = text === picked.text ? picked.shownRows : (text.match(/^ {2}R\d+ \|/gm) ?? []).length
  return { text: `${text}\n(PARTIAL VIEW: showing ${shownRows} of ${full.totalRows} table rows; the others exist but are not shown)`, shownRows, totalRows: full.totalRows }
}

// ─── ghép ────────────────────────────────────────────────────────

function squash(s: string): string {
  return s.replace(/\s+/g, " ").trim()
}
function fold(s: string): string {
  return squash(s).toLowerCase()
}

/** AI chép chữ cũ từ bản in ⇒ so sau khi giải mã, bỏ khác biệt khoảng trắng. Cũng nhận chữ chép nguyên không mã hoá. */
const sameText = (given: string, actual: string): boolean => squash(decode(given)) === squash(actual) || squash(given) === squash(actual)

const quote = (s: string): string => {
  const text = squash(s)
  return `“${text.length > 80 ? `${text.slice(0, 79)}…` : text}”`
}

/** Tên dòng cho người đọc: chữ ô đầu ("ATT-003"), không nêu số dòng nội bộ. */
const rowName = (row: readonly string[] | undefined): string => (row?.[0]?.trim() ? `dòng ${quote(row[0])}` : "một dòng")

class EditError extends Error {}
const fail = (message: string): never => {
  throw new EditError(message)
}

/**
 * Áp danh sách sửa vào `blocks`: áp hết hoặc không áp gì, không đụng đầu vào. Mọi `block` / `row` tính trên bản gốc nên thứ tự
 * trong danh sách không quan trọng. `textOnly`: mục ngoài phạm vi chỉ được sửa chữ, không thêm / bớt dòng.
 * Câu lỗi hiện cho người dùng (và gửi lại AI ở lượt sau) ⇒ gọi dòng bằng chữ của nó.
 */
export const applyBlockEdits = (blocks: readonly CustomBlock[], edits: readonly BlockEdit[], options: { textOnly?: boolean } = {}): BlockEditResult => {
  try {
    if (!edits.length) fail("Đề xuất chưa nêu chỗ cần sửa")
    const out = structuredClone(blocks) as CustomBlock[]
    const removed = new Map<number, Set<number>>()
    const added = new Map<number, { after: number; cells: string[] }[]>()
    const touchedCells = new Set<string>()
    const touchedRows = new Set<string>()

    const tableOf = (n: number): string[][] => {
      const b = blocks[n - 1]
      if (!b || b.kind !== "table" || !b.rows) return fail("Đề xuất sửa một bảng không có trong mục này")
      return b.rows
    }

    for (const e of edits) {
      if (e.op === "set_text") {
        const b = out[e.block - 1]
        if (!b || (b.kind !== "paragraph" && b.kind !== "list_item")) return fail("Đề xuất sửa một đoạn văn không có trong mục này")
        const olds = [...new Set([decode(e.old), e.old])].filter((o) => o.trim() && b.text.split(o).length === 2)
        if (!olds.length) return fail(`Không tìm thấy đúng một chỗ ghi ${quote(decode(e.old))} trong đoạn văn cần sửa`)
        const next = b.text.split(olds[0]).join(decode(e.new))
        if (next === b.text) return fail(`Chữ mới giống chữ cũ ở đoạn ${quote(e.old)}`)
        b.text = next
        continue
      }
      const rows = tableOf(e.block)
      if (e.op === "add_row") {
        if (options.textOnly) return fail("Mục này chỉ được sửa chữ, không thêm dòng")
        if (e.after_row < 0 || e.after_row >= rows.length) return fail("Đề xuất thêm dòng vào vị trí không có trong bảng")
        const width = columnNames(rows).length
        if (e.cells.length !== width) return fail(`Dòng thêm mới có ${e.cells.length} ô, bảng có ${width} cột`)
        added.set(e.block, [...(added.get(e.block) ?? []), { after: e.after_row, cells: e.cells.map(decode) }])
        continue
      }
      const row = rows[e.row]
      if (!row) return fail("Đề xuất sửa một dòng không có trong bảng")
      if (e.op === "remove_row") {
        if (options.textOnly) return fail("Mục này chỉ được sửa chữ, không xoá dòng")
        if (e.row === 0) return fail("Không xoá được dòng tiêu đề của bảng")
        if (!sameText(e.old, row[0] ?? "")) return fail(`Đề xuất xoá dòng ${quote(decode(e.old))} nhưng vị trí đó là ${rowName(row)}`)
        removed.set(e.block, (removed.get(e.block) ?? new Set()).add(e.row))
        continue
      }
      const names = columnNames(rows)
      const col = names.findIndex((n) => fold(n) === fold(decode(e.column)))
      const ci = col >= 0 ? col : names.findIndex((_, i) => `c${i + 1}` === fold(e.column))
      if (ci < 0) return fail(`Bảng không có cột ${quote(decode(e.column))}`)
      const cell = row[ci] ?? ""
      if (!sameText(e.old, cell)) return fail(`Ô ${quote(names[ci])} của ${rowName(row)} đang ghi ${quote(cell)}, không phải ${quote(decode(e.old))}`)
      const next = decode(e.new)
      if (next === cell) return fail(`Chữ mới giống chữ cũ ở ô ${quote(names[ci])} của ${rowName(row)}`)
      const key = `${e.block}:${e.row}:${ci}`
      if (touchedCells.has(key)) return fail(`Ô ${quote(names[ci])} của ${rowName(row)} bị sửa hai lần`)
      touchedCells.add(key)
      touchedRows.add(`${e.block}:${e.row}`)
      const target = out[e.block - 1].rows![e.row]
      while (target.length <= ci) target.push("")
      target[ci] = next
    }

    for (const [block, set] of removed) for (const r of set) if (touchedRows.has(`${block}:${r}`)) return fail(`${rowName(blocks[block - 1].rows![r])} vừa bị sửa vừa bị xoá`)

    // Thêm / xoá dựng lại danh sách dòng một lượt theo số dòng gốc, nên không lệch chỉ số
    for (const block of new Set([...removed.keys(), ...added.keys()])) {
      const b = out[block - 1]
      b.rows = b.rows!.flatMap((row, i) => [
        ...(removed.get(block)?.has(i) ? [] : [row]),
        ...(added.get(block) ?? []).filter((a) => a.after === i).map((a) => a.cells)
      ])
    }
    return { ok: true, blocks: out }
  } catch (err) {
    if (err instanceof EditError) return { ok: false, error: err.message }
    throw err
  }
}
