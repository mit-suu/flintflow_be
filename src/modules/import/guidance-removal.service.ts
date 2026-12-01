/**
 * "Xoá đoạn này" trên cờ Cần xem của đoạn nghi là chữ hướng dẫn của mẫu (business-flow §3.1.1) và hoàn tác của nó.
 *
 * Đoạn bị xoá thật khỏi tài liệu: bản làm việc, file Word xuất ra và file của version mới. Bản in không đọc `DocBlock`; chữ nguyên văn
 * đến từ file nền (`TemplateProfile.source_file_ref`) + các đoạn nguyên văn (`section_segments`, `function_originals`) + mục riêng của
 * Spine. Vì vậy một lần xoá làm ba việc:
 *   1. dựng file nền mới từ **file gốc** (file nền trước lần xoá đầu tiên) bỏ mọi đoạn đang xoá — `block_id` của file gốc là số thứ tự
 *      theo lần tách nên không cộng dồn trên file đã sửa; file cũ không bị ghi đè / xoá (version cũ in lại từ binding của nó);
 *   2. một transaction Spine do hệ thống ghi (`systemChangeActor`): bỏ khối khỏi mục riêng (nếu đoạn nằm ở đó) + đóng cờ;
 *   3. một lần `$set` profile: file nền mới, đoạn nguyên văn đã bỏ khối, bản ghi `removed_blocks`.
 * Sau baseline đây là **thay đổi hệ thống** (BF §2): một `DocVersion` `system_change` mang số phụ kế tiếp, dòng riêng trong Gói duyệt,
 * không phải change request, không có dòng Record of Changes. Trước baseline `recordSystemChange` không ghi gì — nội dung làm việc đổi thẳng.
 *
 * Hoàn tác không đảo `Change` của lần xoá (nhiều đoạn cùng mục riêng ghi đè cùng mảng `blocks`, đảo theo `before` sẽ xung đột) mà đặt lại
 * khối đúng vị trí nguyên gốc, giữ nguyên các đoạn khác đang xoá. Idempotent theo `ref` của thay đổi hệ thống.
 */

import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { ApiError } from "../../shared/utils/api-error.js"
import { docFileStore } from "../doc-version/doc-file.store.js"
import { systemChangeActor } from "../doc-version/doc-version.constants.js"
import { findSystemChange, recordSystemChange } from "../doc-version/system-change.service.js"
import { IMPORTED_DOC_VERSIONS } from "../doc-version/versioning.js"
import type { FunctionOriginalBlock } from "../render/function-original.js"
import { assertDraftUnlocked } from "../spine/draft-lock.js"
import { Change as ChangeModel } from "../spine/change.model.js"
import { applyTransaction } from "../spine/op-engine.js"
import type { Op } from "../spine/op.types.js"
import type { SectionSegments, SegmentPart } from "../spine/segment-hash.js"
import * as spineRepository from "../spine/spine.repository.js"
import type { CustomBlock, Flag, Spine, SpineRecord } from "../spine/spine.types.js"
import { assertNoMigrationRunning } from "../template-migration/migration-guard.js"
import { DocBlock } from "./doc-block.model.js"
import { applyDropToDom, cleanupDroppedPackage } from "./drop-text.js"
import { openGuidanceFlag } from "./guidance-decision.service.js"
import { IMPORT_NEEDS_REVIEW_RULE } from "./mode1-rule-profile.js"
import { parseDocument } from "./parse.service.js"
import { TemplateProfile, type RemovedBlock } from "./template-profile.model.js"

export const GUIDANCE_NOT_REMOVABLE = "GUIDANCE_NOT_REMOVABLE"
export const GUIDANCE_REMOVAL_NOT_FOUND = "GUIDANCE_REMOVAL_NOT_FOUND"
export const GUIDANCE_REMOVAL_STALE = "GUIDANCE_REMOVAL_STALE"
export const GUIDANCE_REMOVAL_CONFLICT = "GUIDANCE_REMOVAL_CONFLICT"

/** Số ký tự tối đa của trích đoạn trong tóm tắt thay đổi hệ thống. */
const EXCERPT_CHARS = 80

/** Loại khối đoạn hướng dẫn có thể xoá: đoạn văn / mục danh sách / chú thích (bảng, ô bảng, ảnh, heading đi theo luồng khác). */
const REMOVABLE_KINDS: ReadonlySet<string> = new Set(["paragraph", "list_item", "caption"])
/** Khối dữ liệu tương ứng (Spine / nguyên văn) chỉ có hai loại chữ này. */
const DATA_KINDS: ReadonlySet<string> = new Set(["paragraph", "list_item"])

export const guidanceRemovalTxn = (recordId: string, suffix?: "revert"): string => `guidance-removal:${recordId}${suffix ? `:${suffix}` : ""}`

const notRemovable = (message: string, meta?: Record<string, unknown>) => new ApiError(409, message, GUIDANCE_NOT_REMOVABLE, meta)

const norm = (s: string): string => s.replace(/\s+/g, " ").trim()

const excerptOf = (text: string): string => {
  const t = norm(text)
  return t.length > EXCERPT_CHARS ? `${t.slice(0, EXCERPT_CHARS).trimEnd()}...` : t
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

const sha256Of = (data: Buffer): string => createHash("sha256").update(data).digest("hex")

// ─── nơi giữ dữ liệu của đoạn ────────────────────────────────────

type DataBlock = CustomBlock | FunctionOriginalBlock

/** Một dãy khối dữ liệu của hồ sơ / Spine mà đoạn có thể nằm trong. */
interface Slot {
  container: "custom" | "segment" | "function"
  section_id: string
  custom_id?: string
  part_index?: number
  blocks: DataBlock[]
  /** Đoạn `spine` của đoạn nguyên văn: có phần tử trích ra từ chính các khối này. */
  items?: number
}

const slotKey = (s: { container: string; section_id: string; custom_id?: string; part_index?: number }): string => `${s.container}|${s.custom_id ?? ""}|${s.section_id}|${s.part_index ?? ""}`

const recordSlotKey = (r: RemovedBlock): string => slotKey(r)

interface DataSources {
  spine: Pick<Spine, "custom_sections">
  segments: SectionSegments[]
  functions: { section_id: string; blocks: DataBlock[] }[]
}

const customSlots = (spine: DataSources["spine"]): Slot[] =>
  spine.custom_sections.map((c) => ({ container: "custom", section_id: `custom:${c.id}`, custom_id: c.id, blocks: c.blocks }))

/** Các dãy khối có thể chứa đoạn của mục `sectionId` (theo `DocBlock.section_id`), theo thứ tự tài liệu. */
const slotsForSection = (sectionId: string | null, data: DataSources): Slot[] => {
  if (sectionId && /^fixed:/.test(sectionId)) {
    const record = data.segments.find((s) => s.section_id === sectionId)
    return (record?.parts ?? []).flatMap((part: SegmentPart, part_index): Slot[] => {
      if (part.kind === "spine") return [{ container: "segment", section_id: sectionId, part_index, blocks: part.blocks, items: part.items.length }]
      if (part.kind === "original") return customSlots(data.spine).filter((s) => s.custom_id === part.custom_id)
      return []
    })
  }
  if (sectionId && /^(function|feature):/.test(sectionId)) return data.functions.map((f) => ({ container: "function", section_id: f.section_id, blocks: f.blocks }))
  return customSlots(data.spine)
}

const sectionGroup = (sectionId: string | null): string => (sectionId && /^fixed:/.test(sectionId) ? sectionId : sectionId && /^(function|feature):/.test(sectionId) ? "function" : "custom")

interface Located {
  slot: Slot | null
  /** Vị trí hiện tại của khối trong `slot.blocks`. */
  at: number
}

interface LocateInput {
  target: { block_id: string; kind: string; text: string; section_id: string | null }
  /** Mọi khối đã lưu của lần import, theo thứ tự tài liệu. */
  blocks: readonly { block_id: string; kind: string; text: string; section_id?: string | null }[]
  data: DataSources
}

/**
 * Hàm thuần: tìm khối dữ liệu của đoạn theo loại + chữ chuẩn hoá + thứ tự lần xuất hiện trong mục (cùng nhóm `section_id` với đoạn).
 * Không thấy trong nơi chính ⇒ thử mọi mục riêng; vẫn không thấy ⇒ `slot = null` (đoạn chỉ có trong file).
 */
export const locateDataBlock = ({ target, blocks, data }: LocateInput): Located => {
  const text = norm(target.text)
  const group = sectionGroup(target.section_id)
  const nth = blocks.filter((b) => b.kind === target.kind && norm(b.text) === text && sectionGroup(b.section_id ?? null) === group).findIndex((b) => b.block_id === target.block_id)
  if (!DATA_KINDS.has(target.kind) || nth < 0) return { slot: null, at: -1 }
  const search = (slots: Slot[], skip: number): Located | null => {
    let seen = 0
    for (const slot of slots) {
      for (const [at, b] of slot.blocks.entries()) {
        if (b.kind !== target.kind || norm(b.text) !== text) continue
        if (seen === skip) return { slot, at }
        seen++
      }
    }
    return null
  }
  return search(slotsForSection(target.section_id, data), nth) ?? (group === "custom" ? null : search(customSlots(data.spine), nth)) ?? { slot: null, at: -1 }
}

/** Vị trí nguyên gốc của khối hiện ở `at` khi các đoạn `actives` (cùng dãy) chưa bị xoá. */
export const originalIndex = (at: number, actives: readonly RemovedBlock[]): number =>
  [...actives].sort((a, b) => a.index - b.index).reduce((pos, a) => (a.index <= pos ? pos + 1 : pos), at)

/** Chỗ đặt lại khối của `record` vào dãy hiện tại khi các đoạn `others` (cùng dãy) vẫn đang xoá. */
export const restoreIndex = (record: RemovedBlock, others: readonly RemovedBlock[], length: number): number =>
  Math.min(Math.max(0, record.index - others.filter((o) => o.index < record.index).length), length)

// ─── dựng file nền ───────────────────────────────────────────────

interface BaseSource {
  ref: string
  sha256: string
}

/** File nền nguyên gốc: của bản ghi xoá đầu tiên nếu đã từng xoá, không thì file nền hiện tại. */
const baseSourceOf = (profile: { source_file_ref?: string | null; source_sha256?: string | null; removed_blocks?: RemovedBlock[] }): BaseSource => {
  const first = profile.removed_blocks?.[0]
  if (first) return { ref: first.base_source_file_ref, sha256: first.base_source_sha256 }
  return { ref: profile.source_file_ref ?? "", sha256: profile.source_sha256 ?? "" }
}

/** File nền hiện tại có phải do chức năng này dựng ra (lần ghi gần nhất)? Đổi mẫu / thay file sau đó ⇒ không dựng tiếp được. */
const sourceIsOurs = (profile: { source_sha256?: string | null; migrated_base_at?: Date | null; removed_blocks?: RemovedBlock[] }): boolean => {
  if (profile.migrated_base_at) return false
  const records = profile.removed_blocks ?? []
  if (!records.length) return true
  const last = records.reduce((a, b) => (new Date(b.touched_at).getTime() >= new Date(a.touched_at).getTime() ? b : a))
  return !!profile.source_sha256 && profile.source_sha256 === last.source_sha256_after
}

/** Dựng file nền từ file gốc, bỏ các khối `blockIds`. Kiểm từng khối có đúng chữ đã lưu trước khi xoá. */
const buildSource = async (base: BaseSource, remove: readonly { block_id: string; text: string }[]): Promise<Buffer> => {
  let original: Buffer
  try {
    original = await docFileStore().load(base.ref)
  } catch {
    throw notRemovable("Không đọc được file nền gốc của tài liệu nên chưa xoá được đoạn này.")
  }
  if (base.sha256 && sha256Of(original) !== base.sha256) throw notRemovable("File nền gốc của tài liệu đã thay đổi nên chưa xoá được đoạn này.")
  const { pkg, blocks } = await parseDocument(original)
  const byId = new Map(blocks.map((b) => [b.block_id, b]))
  for (const r of remove) {
    const found = byId.get(r.block_id)
    if (!found || norm(found.text) !== norm(r.text)) throw notRemovable("File nền không còn khớp với tài liệu đã đọc nên chưa xoá được đoạn này.")
  }
  applyDropToDom(blocks, { remove: new Set(remove.map((r) => r.block_id)), blankBody: new Set() })
  await cleanupDroppedPackage(pkg)
  return pkg.toBuffer()
}

// ─── ghi Spine ───────────────────────────────────────────────────

const txnWritten = async (projectId: string, txn: string): Promise<boolean> => !!(await ChangeModel.exists({ projectId, txn }))

const writeSpine = async (projectId: string, record: SpineRecord, ops: Op[], by: string, txn: string, reason: string): Promise<void> => {
  if (!ops.length || (await txnWritten(projectId, txn))) return
  await applyTransaction(projectId, { base_version: record.spine_version, ops, by, reason, step_id: null, txn })
}

const customBlocksOf = (spine: Pick<Spine, "custom_sections">, customId: string | undefined): CustomBlock[] | null =>
  spine.custom_sections.find((c) => c.id === customId)?.blocks ?? null

const nowIso = (): string => new Date().toISOString()

const flagIdOf = (entry: Pick<RemovedBlock, "id">): string => entry.id.slice(0, entry.id.lastIndexOf("-"))

/** Op Spine của một lần xoá, tính từ Spine **hiện tại**: bỏ khối khỏi mục riêng (nếu đoạn nằm ở đó) + đóng cờ. */
const removalOps = (record: SpineRecord, entry: RemovedBlock): Op[] => {
  const ops: Op[] = []
  if (entry.container === "custom" && entry.block) {
    const blocks = customBlocksOf(record, entry.custom_id)
    const at = blocks ? blocks.findIndex((b) => isDeepStrictEqual(b, entry.block)) : -1
    if (blocks && at >= 0) ops.push({ op: "set", path: `custom_sections[id=${entry.custom_id}].blocks`, value: blocks.filter((_, i) => i !== at), reason: "Xoá đoạn chữ hướng dẫn của mẫu" })
  }
  const flagId = flagIdOf(entry)
  if (record.flags.find((f) => f.id === flagId)?.resolved_at === null) {
    ops.push({ op: "set", path: `flags[id=${flagId}].resolved_at`, value: nowIso(), reason: `Xoá đoạn nghi là chữ hướng dẫn (${IMPORT_NEEDS_REVIEW_RULE})` })
  }
  return ops
}

/** Op Spine của hoàn tác: đặt khối lại đúng chỗ (các đoạn khác vẫn đang xoá giữ nguyên) + mở lại cờ. */
const revertOps = (record: SpineRecord, entry: RemovedBlock, others: readonly RemovedBlock[]): Op[] => {
  const ops: Op[] = []
  if (entry.container === "custom" && entry.block) {
    const blocks = customBlocksOf(record, entry.custom_id)
    const sameSlot = others.filter((r) => recordSlotKey(r) === recordSlotKey(entry))
    if (blocks) ops.push({ op: "set", path: `custom_sections[id=${entry.custom_id}].blocks`, value: insertAt(blocks, restoreIndex(entry, sameSlot, blocks.length), entry.block as CustomBlock), reason: "Hoàn tác xoá đoạn chữ hướng dẫn của mẫu" })
  }
  const flagId = flagIdOf(entry)
  if (record.flags.find((f) => f.id === flagId)?.resolved_at) ops.push({ op: "set", path: `flags[id=${flagId}].resolved_at`, value: null, reason: "Hoàn tác xoá đoạn: mở lại cờ để chọn lại" })
  return ops
}

const loadRecord = async (projectId: string): Promise<SpineRecord> => {
  const record = await spineRepository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  return record
}

/**
 * Ghi phần Spine của lần xoá nếu chưa ghi (idempotent theo `txn`). Chạy **sau** khi profile đã ghi: bản dựng tài liệu (cache theo
 * `spine_version`) chỉ đọc profile mới khi Spine đã sang version mới — ghi Spine trước thì một lượt tải tài liệu chen giữa sẽ cache bản
 * cũ ở đúng version mới và đoạn đã xoá vẫn hiện.
 */
const completeRemoval = async (projectId: string, entry: RemovedBlock): Promise<void> => {
  const txn = guidanceRemovalTxn(entry.id)
  if (await txnWritten(projectId, txn)) return
  const record = await loadRecord(projectId)
  await writeSpine(projectId, record, removalOps(record, entry), systemChangeActor(entry.id), txn, `Xoá đoạn chữ hướng dẫn của mẫu (${IMPORT_NEEDS_REVIEW_RULE})`)
}

const completeRevert = async (projectId: string, entry: RemovedBlock, others: readonly RemovedBlock[]): Promise<void> => {
  const txn = guidanceRemovalTxn(entry.id, "revert")
  if (await txnWritten(projectId, txn)) return
  const record = await loadRecord(projectId)
  await writeSpine(projectId, record, revertOps(record, entry, others), systemChangeActor(`${entry.id}:revert`), txn, `Hoàn tác xoá đoạn chữ hướng dẫn của mẫu (${IMPORT_NEEDS_REVIEW_RULE})`)
}

// ─── xoá ─────────────────────────────────────────────────────────

export interface GuidanceRemovalResult {
  flag: Flag
  /** Số version của thay đổi hệ thống (sau baseline); `null` khi dự án chưa có baseline. */
  version: string | null
  /** Id bản ghi `removed_blocks` - dùng cho `POST /guidance-removals/:recordId/revert` (nút Hoàn tác). */
  record_id: string
}

const versionOf = async (projectId: string, ref: string): Promise<string | null> => (await findSystemChange(projectId, ref))?.version ?? null

/**
 * Ghi thay đổi hệ thống. Lỗi **không** bị nuốt: tài liệu đã đổi mà chưa có version thì người gọi phải biết. `recordSystemChange` idempotent theo
 * `ref`, và nhánh "đã xoá" của `removeGuidance` / "đã hoàn tác" của `revertGuidanceRemoval` gọi lại nó nên bấm lại (cờ đã đóng cũng được) ghi bù version.
 */
const recordChange = async (projectId: string, userId: string, ref: string, summary: string, type: "guidance_removal" | "guidance_restore" = "guidance_removal"): Promise<string | null> =>
  (await recordSystemChange(projectId, userId, { type, ref, summary }))?.version ?? null

const nextRecordId = (flagId: string, records: readonly RemovedBlock[]): string => `${flagId}-${records.filter((r) => r.id.startsWith(`${flagId}-`)).length + 1}`

export const removeGuidance = async (projectId: string, flagId: string, userId: string): Promise<GuidanceRemovalResult> => {
  await assertNoMigrationRunning(projectId)
  const { record, flag, blockId } = await openGuidanceFlag(projectId, flagId)
  const profile = await TemplateProfile.findOne({ projectId }).lean()
  const records = (profile?.removed_blocks ?? []) as RemovedBlock[]

  // Đã xoá (đang có hiệu lực) ⇒ trả kết quả hiện có, ghi bù version nếu lần trước lỗi ở bước đó
  const existing = records.find((r) => r.block_id === blockId && r.active)
  if (existing) {
    // Lần trước có thể dừng giữa profile và Spine: hoàn tất phần Spine còn thiếu rồi ghi bù version
    await completeRemoval(projectId, existing)
    const fresh = (await spineRepository.get(projectId))?.flags.find((f) => f.id === flagId) ?? flag
    return { flag: fresh, record_id: existing.id, version: (await versionOf(projectId, existing.id)) ?? (await recordChange(projectId, userId, existing.id, `Xoá đoạn chữ hướng dẫn của mẫu: "${existing.excerpt}"`)) }
  }

  assertDraftUnlocked(record)
  if (!profile?.source_file_ref) throw notRemovable("Dự án chưa có file nền của tài liệu nên chưa xoá được đoạn này.")
  if (!sourceIsOurs(profile)) throw notRemovable("Mẫu của tài liệu đã đổi nên chưa xoá được đoạn chữ hướng dẫn này. Hãy sửa bằng change request.")

  const recordId = nextRecordId(flagId, records)
  const txn = guidanceRemovalTxn(recordId)
  // Cờ đã đóng mà không có lần xoá nào: "Giữ nguyên" hoặc đã xử lý theo cách khác ⇒ không xoá nữa. Ngoại lệ: lần xoá trước sập giữa chừng (Spine đã ghi)
  const resumed = flag.resolved_at !== null && (await txnWritten(projectId, txn))
  if (flag.resolved_at !== null && !resumed) throw notRemovable("Đoạn này đã được xử lý nên không xoá được nữa.")

  const stored = await DocBlock.find({ projectId, doc_version: { $in: IMPORTED_DOC_VERSIONS } })
    .sort({ "anchor.ordinal": 1 })
    .select("block_id kind text section_id")
    .lean()
  const target = stored.find((b) => b.block_id === blockId)
  if (!target) throw notRemovable("Không tìm thấy đoạn này trong file đã đọc.")
  if (!REMOVABLE_KINDS.has(target.kind)) throw notRemovable("Đoạn này nằm trong bảng hoặc không phải đoạn chữ nên không xoá riêng được. Hãy sửa bằng change request.", { kind: target.kind })

  const segments = clone((profile.section_segments ?? []) as SectionSegments[])
  const functions = clone((profile.function_originals ?? []) as { section_id: string; blocks: DataBlock[] }[])
  const spineCopy = clone({ custom_sections: record.custom_sections })
  if (resumed) {
    // Lần xoá trước đã ghi Spine nhưng chưa ghi profile: khối đã mất khỏi Spine hiện tại => lấy lại dãy khối trước lô từ `before` của Change
    const written = await ChangeModel.find({ projectId, txn }).lean()
    for (const c of written) {
      const id = /^custom_sections\[id=([^\]]+)\]\.blocks$/.exec(c.path)?.[1]
      const section = id ? spineCopy.custom_sections.find((s) => s.id === id) : undefined
      if (section && Array.isArray(c.before)) section.blocks = clone(c.before as CustomBlock[])
    }
  }
  const located = locateDataBlock({
    target: { block_id: target.block_id, kind: target.kind, text: target.text, section_id: target.section_id ?? null },
    blocks: stored,
    data: { spine: spineCopy, segments, functions }
  })
  const slot = located.slot
  if (slot?.container === "segment" && slot.items && slot.blocks.length === 1) {
    throw notRemovable("Đoạn này là nguồn của các phần tử đã đọc vào tài liệu nên không xoá riêng được. Hãy sửa bằng change request.")
  }

  const actives = records.filter((r) => r.active)
  const base = baseSourceOf(profile)
  const sameSlot = slot ? actives.filter((r) => recordSlotKey(r) === slotKey(slot)) : []
  const [removedData] = slot ? slot.blocks.splice(located.at, 1) : [null]
  const entry: RemovedBlock = {
    id: recordId,
    block_id: blockId,
    container: slot?.container ?? "docx",
    ...(slot?.custom_id ? { custom_id: slot.custom_id } : {}),
    section_id: slot?.section_id ?? target.section_id ?? "",
    ...(slot?.part_index !== undefined ? { part_index: slot.part_index } : {}),
    index: slot ? originalIndex(located.at, sameSlot) : 0,
    block: removedData ? clone(removedData) : null,
    excerpt: excerptOf(target.text),
    base_source_file_ref: base.ref,
    base_source_sha256: base.sha256,
    source_sha256_after: "",
    active: true,
    created_at: new Date(),
    touched_at: new Date()
  }

  // Bước 1: file nền mới (file cũ giữ nguyên cho version cũ). Lỗi ở các bước sau ⇒ gỡ file vừa dựng
  const textOf = new Map(stored.map((b) => [b.block_id, b.text]))
  const buffer = await buildSource(base, [...actives, entry].map((r) => ({ block_id: r.block_id, text: textOf.get(r.block_id) ?? "" })))
  entry.source_sha256_after = sha256Of(buffer)
  const newRef = await docFileStore().save(buffer, { projectId, kind: "upload", name: `guidance-removal-${recordId}.docx` })
  // Bước 2: profile TRƯỚC (có điều kiện theo file nền đang dùng ⇒ hai lần xoá chạy song song không đè nhau)
  const previous = { source_file_ref: profile.source_file_ref, source_sha256: profile.source_sha256 ?? null, section_segments: profile.section_segments ?? [], function_originals: profile.function_originals ?? [] }
  try {
    const written = await TemplateProfile.updateOne(
      { _id: profile._id, source_sha256: profile.source_sha256 ?? null },
      {
        $set: { source_file_ref: newRef, source_sha256: entry.source_sha256_after, section_segments: segments, function_originals: functions },
        $push: { removed_blocks: entry }
      }
    )
    if (!written.matchedCount) throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", GUIDANCE_REMOVAL_CONFLICT)
  } catch (err) {
    await docFileStore().remove(newRef).catch(() => undefined)
    throw err
  }
  // Bước 3: Spine (khối của mục riêng + đóng cờ) - một transaction của hệ thống. Lỗi mà Spine chưa ghi gì ⇒ gỡ bản ghi + file vừa ghi
  try {
    await completeRemoval(projectId, entry)
  } catch (err) {
    if (!(await txnWritten(projectId, txn))) {
      await TemplateProfile.updateOne({ _id: profile._id, source_sha256: entry.source_sha256_after }, { $set: previous, $pull: { removed_blocks: { id: recordId } } }).catch(() => undefined)
      await docFileStore().remove(newRef).catch(() => undefined)
    }
    throw err
  }
  const version = await recordChange(projectId, userId, recordId, `Xoá đoạn chữ hướng dẫn của mẫu: "${entry.excerpt}"`)
  const after = await spineRepository.get(projectId)
  return { flag: after?.flags.find((f) => f.id === flagId) ?? flag, version, record_id: recordId }
}

// ─── hoàn tác ────────────────────────────────────────────────────

export interface GuidanceRevertResult {
  version: string | null
}

const insertAt = <T>(list: T[], at: number, value: T): T[] => [...list.slice(0, at), value, ...list.slice(at)]

export const revertGuidanceRemoval = async (projectId: string, recordId: string, userId: string): Promise<GuidanceRevertResult> => {
  await assertNoMigrationRunning(projectId)
  const profile = await TemplateProfile.findOne({ projectId }).lean()
  const records = (profile?.removed_blocks ?? []) as RemovedBlock[]
  const entry = records.find((r) => r.id === recordId)
  if (!profile || !entry) throw new ApiError(404, "Không tìm thấy lần xoá đoạn chữ hướng dẫn này.", GUIDANCE_REMOVAL_NOT_FOUND)
  const ref = `${recordId}:revert`
  // Đã hoàn tác ⇒ trả kết quả hiện có (ghi bù version nếu lần trước lỗi ở bước đó)
  const othersNow = records.filter((r) => r.active && r.id !== recordId)
  if (!entry.active) {
    await completeRevert(projectId, entry, othersNow)
    return { version: (await versionOf(projectId, ref)) ?? (await recordChange(projectId, userId, ref, `Hoàn tác xoá đoạn chữ hướng dẫn của mẫu: "${entry.excerpt}"`, "guidance_restore")) }
  }

  const record = await spineRepository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  assertDraftUnlocked(record)
  if (!sourceIsOurs(profile)) throw new ApiError(409, "Mẫu của tài liệu đã đổi sau lần xoá này nên không hoàn tác được.", GUIDANCE_REMOVAL_STALE)

  const others = records.filter((r) => r.active && r.id !== recordId)
  const stored = await DocBlock.find({ projectId, doc_version: { $in: IMPORTED_DOC_VERSIONS }, block_id: { $in: others.map((r) => r.block_id) } }).select("block_id text").lean()
  const textOf = new Map(stored.map((b) => [b.block_id, b.text]))
  const base = baseSourceOf(profile)
  const buffer = await buildSource(base, others.map((r) => ({ block_id: r.block_id, text: textOf.get(r.block_id) ?? "" })))
  const sha = sha256Of(buffer)
  const newRef = await docFileStore().save(buffer, { projectId, kind: "upload", name: `guidance-removal-${recordId}-revert.docx` })

  const segments = clone((profile.section_segments ?? []) as SectionSegments[])
  const functions = clone((profile.function_originals ?? []) as { section_id: string; blocks: DataBlock[] }[])
  const sameSlot = others.filter((r) => recordSlotKey(r) === recordSlotKey(entry))
  if (entry.block) {
    if (entry.container === "segment") {
      const part = segments.find((s) => s.section_id === entry.section_id)?.parts[entry.part_index ?? -1]
      if (part?.kind === "spine") part.blocks = insertAt(part.blocks, restoreIndex(entry, sameSlot, part.blocks.length), entry.block as CustomBlock)
    } else if (entry.container === "function") {
      const fn = functions.find((f) => f.section_id === entry.section_id)
      if (fn) fn.blocks = insertAt(fn.blocks, restoreIndex(entry, sameSlot, fn.blocks.length), entry.block as DataBlock)
    }
  }
  const touched = new Date()
  try {
    const written = await TemplateProfile.updateOne(
      { _id: profile._id, source_sha256: profile.source_sha256 ?? null },
      {
        $set: {
          source_file_ref: newRef,
          source_sha256: sha,
          section_segments: segments,
          function_originals: functions,
          "removed_blocks.$[r].active": false,
          "removed_blocks.$[r].source_sha256_after": sha,
          "removed_blocks.$[r].touched_at": touched
        }
      },
      { arrayFilters: [{ "r.id": recordId }] }
    )
    if (!written.matchedCount) throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", GUIDANCE_REMOVAL_CONFLICT)
  } catch (err) {
    await docFileStore().remove(newRef).catch(() => undefined)
    throw err
  }
  try {
    await completeRevert(projectId, entry, others)
  } catch (err) {
    if (!(await txnWritten(projectId, guidanceRemovalTxn(recordId, "revert")))) {
      await TemplateProfile.updateOne(
        { _id: profile._id, source_sha256: sha },
        { $set: { source_file_ref: profile.source_file_ref, source_sha256: profile.source_sha256 ?? null, section_segments: profile.section_segments ?? [], function_originals: profile.function_originals ?? [], "removed_blocks.$[r].active": true, "removed_blocks.$[r].source_sha256_after": entry.source_sha256_after, "removed_blocks.$[r].touched_at": entry.touched_at } },
        { arrayFilters: [{ "r.id": recordId }] }
      ).catch(() => undefined)
      await docFileStore().remove(newRef).catch(() => undefined)
    }
    throw err
  }
  return { version: await recordChange(projectId, userId, ref, `Hoàn tác xoá đoạn chữ hướng dẫn của mẫu: "${entry.excerpt}"`, "guidance_restore") }
}
