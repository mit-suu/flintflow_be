/**
 * Bước AI của đổi mẫu (D8) — chỉ chạy cho lựa chọn BA đã chọn và đã được báo credit:
 *  - `move_to:<mục có cấu trúc>` của một **mục riêng chữ tự do**: AI đọc chữ của mục, đề xuất op `add` vào mảng Spine của mục đích; op hợp lệ
 *    (chạy khô qua op engine) ⇒ ghi qua đường CR `template_migration` kèm xoá mục riêng cũ; không hợp lệ / rỗng ⇒ vẫn đặt mục vào chỗ BA chọn,
 *    nguyên văn (không mất chữ, không đổi ngầm lựa chọn của BA), kèm cảnh báo.
 *  - `ai_resolve` của conflict:
 *    - bảng đổi cột / Record of Changes có bảng đích: AI đọc tên cột + vài dòng của bảng cũ, xếp từng cột mới ⇒ cột cũ (`column_map`);
 *    - mục bị tách: AI chia phần tử Spine (`item_targets`) hoặc các khối chữ của file nền (`block_targets`) vào các heading đích;
 *    - còn lại: AI chọn một cách ghép cụ thể.
 *    Kết quả sai hình / ngoài danh sách ⇒ bỏ cả kết quả, dùng cách an toàn nhất + cảnh báo.
 * Mục khung chuyển vào mục khác chỉ là chuyển chỗ in (dữ liệu đã có cấu trúc trong Spine) ⇒ không gọi AI.
 * Mỗi mục một lượt `executeAiAction(TEMPLATE_MIGRATION_RESOLVE)` (giữ / trừ credit như mọi lượt AI); kết quả lưu trên migration nên áp dụng lại sau lỗi
 * không gọi (không trừ) lần hai. Hết credit / lỗi provider ⇒ ném, chưa ghi gì vào bản nháp.
 */
import { createHash } from "node:crypto"
import { spineSchema } from "../spine/spine.schema.js"
import { ActionType, type AiActionInput, type AiActionResult } from "../../shared/ai/ai-action.types.js"
import { executeAiAction } from "../../shared/ai/ai-action.service.js"
import type { TemplateMigrationResolveOutput } from "../../shared/ai/response-parser.js"
import { targetsOf } from "../import/extract-targets.js"
import { schemaExcerptFor } from "../import/extract-targets.js"
import { TransactionRejectedError, planTransaction } from "../spine/op-engine.js"
import type { Op } from "../spine/op.types.js"
import type { Spine } from "../spine/spine.types.js"
import { foldText } from "../import/text-similarity.js"
import { decidableItems, isFreeTextSection, type ConflictItem, type ExtraItem } from "./classify.js"
import { sectionDataOf } from "./section-data.js"
import type { ITemplateMigration } from "./template-migration.model.js"

export type ResolveExecutor = (input: AiActionInput, projectId: string, userId: string) => Promise<AiActionResult<TemplateMigrationResolveOutput>>

export const defaultResolveExecutor: ResolveExecutor = (input, projectId, userId) =>
  executeAiAction<TemplateMigrationResolveOutput>(ActionType.TEMPLATE_MIGRATION_RESOLVE, input, projectId, userId)

/** Kết quả đã chốt cho một mục (lưu trên migration). */
export interface ResolvedItem {
  id: string
  /** Lựa chọn gốc của BA lúc gọi AI + dấu của dữ liệu đầu vào (chữ mục / mô tả conflict): chỉ dùng lại kết quả khi cả hai còn khớp. */
  original_choice: string
  source_hash: string
  /** Lựa chọn hiệu lực thay cho lựa chọn AI của BA (`move_to:…` giữ nguyên, kể cả khi AI không chuyển được — khi đó chuyển nguyên văn). */
  choice: string
  ops: Op[]
  /** Mục riêng cũ bị xoá khỏi Spine vì chữ của nó đã thành phần tử có cấu trúc. */
  removed_custom_ids: string[]
  notes: string | null
  /** Bảng: cột mới ⇒ cột cũ AI xếp theo nội dung (`choice = map_by_header`); `old_column = null` = cột mới để trống. */
  column_map?: ColumnMapEntry[]
  /** Mục bị tách theo phần tử Spine: phần tử ⇒ heading đích (`choice = distribute`). */
  item_targets?: { id: string; new_key: string }[]
  /** Mục bị tách chữ tự do: mọi khối của vùng mục trong file nền (chỉ số theo vùng) ⇒ heading đích (`choice = distribute`). */
  block_targets?: { index: number; new_key: string }[]
}

export interface ColumnMapEntry {
  new_column: string
  old_column: string | null
}

/** Chi tiết AI của một mục (theo `id` quyết định) — bước lập layout / dựng file dùng thay cách ghép tự động. */
export type AiDetail = Pick<ResolvedItem, "column_map" | "item_targets" | "block_targets">

/** Chi tiết AI của các mục đã giải (chỉ mục có chi tiết). */
export const aiDetailsOf = (items: readonly ResolvedItem[]): Map<string, AiDetail> =>
  new Map(
    items
      .filter((i) => i.column_map?.length || i.item_targets?.length || i.block_targets?.length)
      .map((i) => [
        i.id,
        {
          ...(i.column_map?.length ? { column_map: i.column_map } : {}),
          ...(i.item_targets?.length ? { item_targets: i.item_targets } : {}),
          ...(i.block_targets?.length ? { block_targets: i.block_targets } : {})
        }
      ])
  )

/**
 * Nội dung của vùng mục cũ trong file nền: chữ từng khối (bảng ⇒ các dòng nối ` | `) theo đúng thứ tự vùng mà bước dựng file chép,
 * và các bảng (dòng × ô). `null` = không có file nền / không tìm thấy vùng.
 */
export interface SourceRegion {
  blocks: string[]
  tables: string[][][]
}
export type SourceRegionLoader = (oldKey: string) => Promise<SourceRegion | null>

export interface ResolveResult {
  items: ResolvedItem[]
  /** Quyết định hiệu lực (lựa chọn AI đã thay bằng kết quả). */
  decisions: { id: string; choice: string }[]
  ops: Op[]
  warnings: string[]
  /** Chi tiết AI theo `id` quyết định (xếp cột, chia phần tử / khối). */
  details: Map<string, AiDetail>
}

const TEXT_MAX = 6000
/** Số dòng mẫu của bảng cũ gửi cho AI xếp cột. */
const SAMPLE_ROWS = 5

const fingerprint = (...parts: unknown[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)

/**
 * Op AI đề xuất đi qua cùng chuẩn hoá phần tử với dữ liệu trích từ file: bỏ khoá thừa không thuộc schema phần tử của mảng đích và bỏ `id` (op engine cấp id),
 * để lỗi hình dạng thường gặp không làm cả lô trượt chạy khô. Mảng không có schema phần tử ⇒ giữ nguyên.
 */
export const normalizeAiElement = (array: string, value: Record<string, unknown>): Record<string, unknown> => {
  const element = (spineSchema.shape as Record<string, unknown>)[array] as { element?: { shape?: Record<string, unknown> } } | undefined
  const known = element?.element?.shape ? new Set(Object.keys(element.element.shape)) : null
  return Object.fromEntries(Object.entries(value).filter(([k]) => k !== "id" && (!known || known.has(k))))
}
const ADD_PATH = /^(\w+)\[\]$/

const blocksText = (spine: Spine, customId: string): string =>
  (spine.custom_sections.find((c) => c.id === customId)?.blocks ?? [])
    .map((b) => (b.kind === "table" ? (b.rows ?? []).map((r) => r.join(" | ")).join("\n") : b.text))
    .filter(Boolean)
    .join("\n")
    .slice(0, TEXT_MAX)

/** Cách ghép an toàn nhất khi AI không chọn được: giữ nguyên chữ / bảng cũ. */
export const safeConflictChoice = (item: Pick<ConflictItem, "kind" | "choices">): string => {
  const concrete = item.choices.filter((c) => c !== "ai_resolve")
  const prefer = item.kind === "table_columns" ? ["map_by_header", "keep_old_table"] : item.kind === "split_section" ? [] : ["keep_custom"]
  return prefer.find((p) => concrete.includes(p)) ?? concrete[0] ?? "keep_custom"
}

/** Op AI đề xuất phải là `add` vào mảng đích đúng của mục, giá trị là object; còn lại bỏ cả lô (không nhận một nửa). */
const validOps = (raw: TemplateMigrationResolveOutput["ops"], allowedArrays: readonly string[]): Op[] | null => {
  const ops: Op[] = []
  for (const o of raw) {
    const array = ADD_PATH.exec(o.path)?.[1]
    if (!array || !allowedArrays.includes(array) || typeof o.value !== "object" || o.value === null || Array.isArray(o.value)) return null
    ops.push({ op: "add", path: o.path, value: normalizeAiElement(array, o.value as Record<string, unknown>), reason: "Chuyển chữ của mục riêng vào mục có cấu trúc khi đổi mẫu" })
  }
  return ops
}

export interface ResolveInput {
  doc: ITemplateMigration
  projectId: string
  userId: string
  /** Spine sau khi đảo (đổi ngược) — nơi các op sẽ được ghi. */
  spine: Spine
  executor?: ResolveExecutor
  /** Gọi sau mỗi mục xong với toàn bộ kết quả đã có — người gọi lưu lại để chạy lại không mất / không trừ credit hai lần. */
  onItem?: (items: ResolvedItem[]) => Promise<void>
  /** Vùng của mục cũ trong file nền (dòng mẫu của bảng, khối chữ của mục bị tách); thiếu ⇒ chỉ gửi tên cột, mục chữ tự do không chia được. */
  sourceRegion?: SourceRegionLoader
}

export const resolveAiChoices = async (input: ResolveInput): Promise<ResolveResult> => {
  const { doc } = input
  const executor = input.executor ?? defaultResolveExecutor
  const decidable = decidableItems(doc.groups)
  const stored = new Map((doc.resolved_items ?? []).map((i) => [i.id, i]))
  const items: ResolvedItem[] = []
  const warnings: string[] = []
  const decisions = doc.decisions.map((d) => ({ id: d.id, choice: d.choice }))
  const oldByKey = new Map(doc.from.headings.map((h) => [h.key, h]))

  for (const d of doc.decisions) {
    const meta = decidable.get(d.id)
    if (!meta?.ai_choices.includes(d.choice)) continue
    const known = stored.get(d.id)
    let resolved: ResolvedItem
    if (meta.group === "extra") {
      const extra = doc.groups.extra.find((e) => e.id === d.id) as ExtraItem
      resolved = await resolveMove(input, executor, extra, d.choice, oldByKey, warnings, known)
    } else {
      const conflict = doc.groups.conflict.find((c) => c.id === d.id) as ConflictItem
      resolved = await resolveConflict(input, executor, conflict, warnings, known)
    }
    if (resolved === known) {
      items.push(resolved)
      continue
    }
    items.push(resolved)
    stored.set(d.id, resolved)
    if (input.onItem) await input.onItem([...stored.values()])
  }
  for (const i of items) {
    const at = decisions.find((x) => x.id === i.id)
    if (at) at.choice = i.choice
  }
  return {
    items,
    decisions,
    ops: items.flatMap((i) => [...i.ops, ...i.removed_custom_ids.map((id): Op => ({ op: "remove", path: `custom_sections[id=${id}]`, reason: "Chữ đã chuyển vào mục có cấu trúc" }))]),
    warnings,
    details: aiDetailsOf(items)
  }
}

const resolveMove = async (input: ResolveInput, executor: ResolveExecutor, extra: ExtraItem, choice: string, oldByKey: Map<string, { section_id: string; heading_text: string }>, warnings: string[], known?: ResolvedItem): Promise<ResolvedItem> => {
  const { doc } = input
  const spine = input.spine
  const targetKey = choice.slice("move_to:".length)
  const target = doc.to.headings.find((h) => h.key === targetKey)
  const old = oldByKey.get(extra.old_key)
  // Dấu của đầu vào: quyết định gốc + đích + chữ hiện tại của mục (BA đổi quyết định / mục bị sửa ⇒ kết quả cũ không dùng lại)
  const customTexts = [extra.old_key, ...extra.follower_keys].map((k) => oldByKey.get(k)?.section_id).filter((s): s is string => !!s?.startsWith("custom:")).map((s) => blocksText(spine, s.slice("custom:".length)))
  const hash = fingerprint(choice, target?.section_id ?? null, customTexts)
  if (known && known.original_choice === choice && known.source_hash === hash) return known
  const base = { id: extra.id, original_choice: choice, source_hash: hash }
  // AI không chuyển được thành dữ liệu có cấu trúc: vẫn đặt mục vào chỗ BA đã chọn, giữ nguyên chữ (chép khối của file nền / khối của
  // mục riêng) — không lặng lẽ đổi lựa chọn của BA thành "Giữ thành mục riêng"
  const keep = (why: string): ResolvedItem => {
    warnings.push(`Mục "${extra.heading_text}": ${why} - đã chuyển nguyên văn vào "${target?.heading_text ?? targetKey}", chưa thành dữ liệu có cấu trúc.`)
    return { ...base, choice, ops: [], removed_custom_ids: [], notes: why }
  }
  // Mục khung đã có dữ liệu có cấu trúc: chuyển chỗ in, không cần AI
  if (!old || !isFreeTextSection(old.section_id) || !target) return { ...base, choice, ops: [], removed_custom_ids: [], notes: null }
  const customIds = [extra.old_key, ...extra.follower_keys].map((k) => oldByKey.get(k)?.section_id).filter((s): s is string => !!s?.startsWith("custom:")).map((s) => s.slice("custom:".length)).filter((id) => spine.custom_sections.some((c) => c.id === id))
  const allowed = targetsOf(target.section_id)
  const text = customIds.map((id) => blocksText(spine, id)).join("\n").trim()
  if (!allowed.length || !text) return { ...base, choice, ops: [], removed_custom_ids: [], notes: null }

  const res = await executor(
    { promptVariables: { kind: "move_structured", heading: extra.heading_text, target: `${target.section_id} → ${allowed.join(", ")}`, text, schema: schemaExcerptFor(allowed), conflict: "n/a" } },
    input.projectId,
    input.userId
  )
  const ops = validOps(res.data.ops, allowed)
  if (!ops?.length) return keep(res.data.notes ?? "AI không chuyển được chữ này vào mục có cấu trúc")
  try {
    // Chạy khô trên Spine hiện tại: op sai hình / phá bất biến ⇒ bỏ lô này, không làm hỏng cả lần đổi mẫu
    planTransaction(spine, { base_version: spine.spine_version, ops, by: "template-migration", step_id: null }, { startSeq: 1 })
  } catch (err) {
    if (err instanceof TransactionRejectedError) return keep("Đề xuất của AI không qua kiểm tra dữ liệu")
    throw err
  }
  return { ...base, choice, ops, removed_custom_ids: customIds, notes: res.data.notes }
}

const resolveConflict = async (input: ResolveInput, executor: ResolveExecutor, conflict: ConflictItem, warnings: string[], known?: ResolvedItem): Promise<ResolvedItem> => {
  const concrete = conflict.choices.filter((c) => c !== "ai_resolve")
  const isTable = (conflict.kind === "table_columns" || conflict.kind === "record_of_changes") && concrete.includes("map_by_header") && conflict.new_columns.some((t) => t.length)
  if (isTable) return resolveTableMap(input, executor, conflict, warnings, known)
  if (conflict.kind === "split_section" && conflict.candidate_keys.length > 1) return resolveSplit(input, executor, conflict, warnings, known)
  const description = [
    `kind: ${conflict.kind}`,
    conflict.old_columns.length ? `old table columns: ${JSON.stringify(conflict.old_columns)}` : "",
    conflict.new_columns.length ? `new template table columns: ${JSON.stringify(conflict.new_columns)}` : "",
    conflict.candidate_keys.length ? `candidate target sections: ${conflict.candidate_keys.join(", ")}` : "",
    `allowed choices: ${concrete.join(" | ")}`
  ].filter(Boolean).join("\n")
  const hash = fingerprint("ai_resolve", conflict.id, description)
  if (known && known.original_choice === "ai_resolve" && known.source_hash === hash) return known
  const res = await executor(
    { promptVariables: { kind: "conflict", heading: conflict.old_key, target: conflict.new_key ?? "(none)", text: "", schema: "", conflict: description } },
    input.projectId,
    input.userId
  )
  const chosen = res.data.choice && concrete.includes(res.data.choice) ? res.data.choice : null
  if (!chosen) warnings.push(`Mục ${conflict.old_key}: AI không chọn được cách ghép hợp lệ - dùng cách giữ nguyên chữ / bảng cũ.`)
  return { id: conflict.id, original_choice: "ai_resolve", source_hash: hash, choice: chosen ?? safeConflictChoice(conflict), ops: [], removed_custom_ids: [], notes: res.data.notes }
}

const unique = (xs: readonly string[]): string[] => [...new Set(xs.map((x) => x.trim()).filter(Boolean))]
const headingTextOf = (input: ResolveInput, key: string | null): string => (key ? (input.doc.to.headings.find((h) => h.key === key)?.heading_text ?? key) : "(none)")
const oldHeadingOf = (input: ResolveInput, key: string) => input.doc.from.headings.find((h) => h.key === key)

/**
 * Kết quả xếp cột hợp lệ: mọi cột nằm trong hai danh sách, mỗi cột mới tối đa một lần, mỗi cột cũ dùng tối đa một lần, ít nhất một cột
 * mới lấy từ cột cũ. Cột mới AI bỏ sót ⇒ để trống. Sai ⇒ `null` (bỏ cả kết quả).
 */
export const validColumnMap = (raw: readonly { new_column: string; old_column: string | null }[], oldColumns: readonly string[], newColumns: readonly string[]): ColumnMapEntry[] | null => {
  const oldByFold = new Map(oldColumns.map((c) => [foldText(c), c]))
  const newByFold = new Map(newColumns.map((c) => [foldText(c), c]))
  const seenNew = new Set<string>()
  const usedOld = new Set<string>()
  const out: ColumnMapEntry[] = []
  for (const m of raw) {
    const nw = newByFold.get(foldText(m.new_column))
    const old = m.old_column === null || !m.old_column.trim() ? null : oldByFold.get(foldText(m.old_column))
    if (!nw || old === undefined || seenNew.has(nw) || (old !== null && usedOld.has(old))) return null
    seenNew.add(nw)
    if (old !== null) usedOld.add(old)
    out.push({ new_column: nw, old_column: old })
  }
  if (!out.some((m) => m.old_column !== null)) return null
  for (const c of newColumns) if (!seenNew.has(c)) out.push({ new_column: c, old_column: null })
  return out
}

const resolveTableMap = async (input: ResolveInput, executor: ResolveExecutor, conflict: ConflictItem, warnings: string[], known?: ResolvedItem): Promise<ResolvedItem> => {
  const oldColumns = unique(conflict.old_columns.flat())
  const newColumns = unique(conflict.new_columns.flat())
  const region = input.sourceRegion ? await input.sourceRegion(conflict.old_key) : null
  // Dòng mẫu: bảng cũ đầu tiên có tiêu đề trùng cột cũ, hàng tiêu đề + tối đa 5 dòng, cắt TEXT_MAX
  const oldSet = new Set(oldColumns.map(foldText))
  const table = region?.tables.find((t) => (t[0] ?? []).some((h) => oldSet.has(foldText(h))))
  const samples = table ? [table[0], ...table.slice(1, 1 + SAMPLE_ROWS)].map((r) => r.join(" | ")).join("\n").slice(0, TEXT_MAX) : ""
  const concrete = conflict.choices.filter((c) => c !== "ai_resolve")
  const description = `old_columns: ${JSON.stringify(oldColumns)}
new_columns: ${JSON.stringify(newColumns)}
allowed choices: ${concrete.join(" | ")}`
  const hash = fingerprint("ai_resolve", "table_map", conflict.id, description, samples)
  if (known && known.original_choice === "ai_resolve" && known.source_hash === hash) return known
  const base = { id: conflict.id, original_choice: "ai_resolve", source_hash: hash, ops: [], removed_custom_ids: [] }
  const res = await executor(
    {
      promptVariables: {
        kind: "table_map",
        heading: oldHeadingOf(input, conflict.old_key)?.heading_text ?? conflict.old_key,
        target: headingTextOf(input, conflict.new_key),
        text: samples || "(no sample rows)",
        schema: "",
        conflict: description
      }
    },
    input.projectId,
    input.userId
  )
  const map = validColumnMap(res.data.column_map ?? [], oldColumns, newColumns)
  // Không cột cũ nào hợp bảng mới ⇒ AI được chọn thẳng một cách cụ thể (vd giữ bảng cũ)
  if (!map && res.data.choice && concrete.includes(res.data.choice)) return { ...base, choice: res.data.choice, notes: res.data.notes }
  if (!map) {
    warnings.push(`Mục ${conflict.old_key}: AI không xếp được cột của bảng - dùng cách ghép theo tên cột.`)
    return { ...base, choice: safeConflictChoice(conflict), notes: res.data.notes }
  }
  return { ...base, choice: "map_by_header", notes: res.data.notes, column_map: map }
}

/** Khối không gửi cho AI (rỗng, ngoài phần đã gửi) đi theo khối liền trước; trước mọi khối đã gán ⇒ heading đầu. */
export const expandBlockTargets = (count: number, assigned: ReadonlyMap<number, string>, first: string): { index: number; new_key: string }[] => {
  const out: { index: number; new_key: string }[] = []
  let current = first
  for (let i = 0; i < count; i++) {
    current = assigned.get(i) ?? current
    out.push({ index: i, new_key: current })
  }
  return out
}

const resolveSplit = async (input: ResolveInput, executor: ResolveExecutor, conflict: ConflictItem, warnings: string[], known?: ResolvedItem): Promise<ResolvedItem> => {
  const old = oldHeadingOf(input, conflict.old_key)
  const first = conflict.new_key ?? conflict.candidate_keys[0]
  const candidates = new Set(conflict.candidate_keys)
  const candidateText = conflict.candidate_keys.map((k) => `- ${k}: ${headingTextOf(input, k)}`).join("\n")
  const items = old ? (sectionDataOf(old.section_id, input.spine).items ?? []).filter((i): i is { id: string; text: string } => !!i.id) : []
  // Mục có phần tử Spine: chia theo phần tử. Không có: chia theo khối chữ của vùng mục trong file nền
  const region = items.length || !input.sourceRegion ? null : await input.sourceRegion(conflict.old_key)
  const blocks = region?.blocks ?? []
  let budget = TEXT_MAX
  const sent: { index: number; text: string }[] = []
  for (const [index, text] of blocks.entries()) {
    const t = text.trim()
    if (!t) continue
    if (budget - t.length < 0) break
    budget -= t.length
    sent.push({ index, text: t })
  }
  const listed = items.length ? items.map((i) => `- id: ${i.id} | ${i.text}`).join("\n").slice(0, TEXT_MAX) : sent.map((b) => `- index: ${b.index} | ${b.text}`).join("\n")
  const hash = fingerprint("ai_resolve", "split_map", conflict.id, conflict.candidate_keys, listed)
  if (known && known.original_choice === "ai_resolve" && known.source_hash === hash) return known
  const safe = (why: string, notes: string | null = null): ResolvedItem => {
    warnings.push(`Mục ${conflict.old_key}: ${why} - đặt cả mục vào một heading.`)
    return { id: conflict.id, original_choice: "ai_resolve", source_hash: hash, choice: safeConflictChoice(conflict), ops: [], removed_custom_ids: [], notes: notes ?? why }
  }
  // Không có gì để chia (dự án dựng từ Spine, mục chữ không có file nền): không gọi AI, không tốn credit
  if (!listed) return safe("Không có nội dung để chia")
  const res = await executor(
    {
      promptVariables: {
        kind: "split_map",
        heading: old?.heading_text ?? conflict.old_key,
        target: candidateText,
        text: listed,
        schema: "",
        conflict: `unit: ${items.length ? "item" : "block"}\ncandidates: ${JSON.stringify(conflict.candidate_keys)}`
      }
    },
    input.projectId,
    input.userId
  )
  const base = { id: conflict.id, original_choice: "ai_resolve", source_hash: hash, choice: "distribute", ops: [], removed_custom_ids: [], notes: res.data.notes }
  if (items.length) {
    const ids = new Set(items.map((i) => i.id))
    const raw = res.data.item_targets ?? []
    if (!raw.length || raw.some((t) => !ids.has(t.id) || !candidates.has(t.new_key))) return safe("AI không chia được các phần tử vào đúng mục", res.data.notes)
    const byId = new Map(raw.map((t) => [t.id, t.new_key]))
    return { ...base, item_targets: items.map((i) => ({ id: i.id, new_key: byId.get(i.id) ?? first })) }
  }
  const sentIdx = new Set(sent.map((b) => b.index))
  const raw = res.data.block_targets ?? []
  if (!raw.length || raw.some((t) => !sentIdx.has(t.index) || !candidates.has(t.new_key))) return safe("AI không chia được các đoạn vào đúng mục", res.data.notes)
  return { ...base, block_targets: expandBlockTargets(blocks.length, new Map(raw.map((t) => [t.index, t.new_key])), first) }
}
