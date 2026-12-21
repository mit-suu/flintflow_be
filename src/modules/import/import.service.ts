/**
 * Luồng import mode 1 phần tất định: upload + preflight (I-1, nút 1.1–1.3), tách + neo block (I-2, 1.5),
 * khớp template profile (I-3, 1.6) và xác nhận mapping (1.7). FLF-171, plan §6 2B.
 * FLF-343 (một mạch): upload ⇒ preflight ⇒ tách file ⇒ khớp mẫu (mục độ tin thấp tự nhận, giữ độ tin) ⇒ `extracting` chưa
 * chạy = màn báo credit + câu hỏi "bản mới nhất" (trả lời cùng `POST /import/extract`). `awaiting_latest_confirm` /
 * `mapping_review` chỉ còn ở bản ghi cũ.
 * Trích field (I-4) và finalize ở `extract.service.ts` / `finalize.service.ts` (2C).
 *
 * Bản ghi import mới nhất của project là bản đang hiệu lực. Trước khi có baseline, upload lại = bắt đầu lại
 * (block/profile/extraction của lần trước bị thay). Sau baseline phải dùng `/reupload` (UC-24).
 */

import { createHash } from "node:crypto"
import mongoose from "mongoose"
import { docFileStore } from "../doc-version/doc-file.store.js"
import { IMPORTED_DOC_VERSION, IMPORTED_DOC_VERSIONS } from "../doc-version/versioning.js"
import { Project, type TemplateIntent } from "../project/project.model.js"
import { DocBlock } from "./doc-block.model.js"
import { ExtractionDraft, type ExtractedField, type IExtractionDraft } from "./extraction-draft.model.js"
import { contentSectionId } from "./extract-targets.js"
import { needsConfirm, needsConfirmGuidance } from "./import.constants.js"
import { imageStatesOf, isReading, summarizeFound, summarizeFoundTotal } from "./import-live-summary.js"
import type { GetImportResponse, ImportedDocumentDto, MappingPatchRequest, ReviewField, TemplateProfileDto } from "./import.dto.js"
import { IMPORT_STATUS_LABELS, assertTransition, hasBaseline, type ImportStatus } from "./import.state.js"
import { ImportedDocument, type IImportedDocument } from "./imported-document.model.js"
import { legacyRecordRows } from "./legacy-record.js"
import { Mode1Error } from "./mode1.errors.js"
import { toIso } from "./mode1.http.js"
import { parseDocument, type ParsedBlock } from "./parse.service.js"
import { preflightDocx } from "./preflight.service.js"
import { assignBlockSections, autoConfirmMapping, classifyGuidance, matchProfile, needsMappingReview, withoutSlotOverlaps } from "./profile-match.service.js"
import { isKnownSectionId, sectionTitle } from "./section-catalog.js"
import { normalizeTemplateFamily } from "./part-bank.js"
import { slotOverlaps } from "./content-slots.js"
import { applyMatchedOrgMapping, applyOrgMapping, orgLibraryTemplates, orgTemplateHeadings, pickOrgTemplate } from "./org-mapping.js"
import { STANDARD_GUIDANCE } from "./standard-guidance.js"
import { knownGuidanceMatcher } from "../../shared/utils/instruction-text.js"
import { TemplateProfile, type HeadingMapEntry, type ITemplateProfile } from "./template-profile.model.js"
import { previewStructure } from "./structure-preview.js"
import type { HeadingAlternative } from "./heading-alternative.js"
import { applyDropToBlocks, applyDropToDom, cleanupDroppedPackage, planDrop, textRegions, validDropKeys } from "./drop-text.js"
import { fileLanguageOf, isSkeletonOnly, skeletonLanguageView, skeletonTranslationTarget, skeletonUnits, type SkeletonLanguageView } from "./skeleton-language.js"
import { skeletonTranslationCost, translateSkeleton } from "./skeleton-translate.js"
import type { UserLocale } from "../../shared/i18n/locale.js"
import * as spineRepository from "../spine/spine.repository.js"

export interface UploadedFile {
  buffer: Buffer
  originalname: string
  size: number
}

// ─── DTO ─────────────────────────────────────────────────────────

export const toImportDto = (doc: IImportedDocument): ImportedDocumentDto => ({
  id: String(doc._id),
  project_id: String(doc.projectId),
  original_name: doc.original_name,
  size: doc.size,
  sha256: doc.sha256,
  status: doc.status,
  preflight: {
    status: doc.preflight.status,
    issues: doc.preflight.issues.map((i) => ({ code: i.code, message: i.message, location: i.location ? { block_ord: i.location.block_ord, text: i.location.text } : null })),
    document_kind: doc.preflight.document_kind
      ? { kind: doc.preflight.document_kind.kind, confidence: doc.preflight.document_kind.confidence, signals: [...doc.preflight.document_kind.signals], reasons: [...doc.preflight.document_kind.reasons] }
      : null
  },
  stamp: doc.stamp
    ? {
        project_id: doc.stamp.project_id,
        version: doc.stamp.version ?? null,
        source: doc.stamp.source ?? null,
        base_version: doc.stamp.base_version ?? null,
        latest_cr: doc.stamp.latest_cr ?? null,
        kind: doc.stamp.kind ?? null
      }
    : null,
  foreign_project: doc.foreign_project ? { project_id: doc.foreign_project.project_id, name: doc.foreign_project.name ?? null } : null,
  confirmed_latest_at: toIso(doc.confirmed_latest_at),
  paused: doc.paused ? { reason: doc.paused.reason, at: toIso(doc.paused.at)! } : null,
  extract_cursor: doc.extract_cursor ?? null,
  reread: doc.reread ? { kind: doc.reread.kind, done: doc.reread.done, total: doc.reread.total, section_id: doc.reread.section_id } : null,
  intent: doc.intent ?? null,
  structure_changes: doc.structure_changes ?? null,
  created_at: toIso(doc.createdAt)!,
  updated_at: toIso(doc.updatedAt)!
})

/** Tối đa 3 gợi ý, điểm cao trước (dữ liệu cũ có thể chưa sắp). */
export const topAlternatives = (alts: readonly HeadingAlternative[]): HeadingAlternative[] =>
  [...alts]
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map((a) => ({ section_id: a.section_id, score: a.score, matched_title: a.matched_title }))

export const toProfileDto = (p: ITemplateProfile): TemplateProfileDto => ({
  doc_version: p.doc_version,
  heading_map: p.heading_map.map((h) => ({
    block_id: h.block_id,
    heading_text: h.heading_text,
    section_id: h.section_id,
    confidence: h.confidence,
    detected_by: h.detected_by,
    confirmed: h.confirmed,
    ...(h.auto_confirmed ? { auto_confirmed: true } : {}),
    ...(h.template_section ? { template_section: h.template_section } : {}),
    ...(h.content_mismatch?.by_title ? { content_mismatch: { by_title: h.content_mismatch.by_title, by_content: h.content_mismatch.by_content } } : {}),
    ...(h.guidance ? { guidance: h.guidance } : {}),
    ...(h.guidance_by ? { guidance_by: h.guidance_by } : {}),
    ...(h.guidance_blocks?.length ? { guidance_blocks: [...h.guidance_blocks] } : {}),
    ...(h.number_label ? { number_label: h.number_label } : {}),
    ...(h.alternatives?.length ? { alternatives: topAlternatives(h.alternatives) } : {})
  })),
  table_map: p.table_map.map((t) => ({
    block_id: t.block_id,
    column_index: t.column_index,
    header: t.header,
    field_path: t.field_path ?? null,
    confidence: t.confidence,
    confirmed: t.confirmed,
    ...(t.auto_confirmed ? { auto_confirmed: true } : {}),
    ...(t.role ? { role: t.role } : {}),
    ...(t.samples?.length ? { samples: [...t.samples] } : {}),
    ...(t.guidance ? { guidance: t.guidance } : {})
  })),
  language: p.language,
  layout: (p.layout ?? []).map((l) => ({
    order: l.order,
    heading_text: l.heading_text,
    level: l.level,
    section_id: l.section_id,
    ...(l.number_label ? { number_label: l.number_label } : {})
  })),
  template_family: normalizeTemplateFamily(p.template_family),
  record_of_changes: (p.legacy_record_of_changes ?? []).map((r) => ({
    date: r.date,
    version: r.version,
    change_type: r.change_type,
    in_charge: r.in_charge,
    description: r.description
  }))
})

// ─── trạng thái ──────────────────────────────────────────────────

/** Chuyển trạng thái (kiểm máy trạng thái) + đồng bộ `Project.import_state`. */
export const transitionImport = async (doc: IImportedDocument, to: ImportStatus): Promise<void> => {
  assertTransition(doc.status, to)
  doc.status = to
  await doc.save()
  await Project.updateOne({ _id: doc.projectId }, { import_state: to })
}

export const latestImport = async (projectId: string): Promise<IImportedDocument | null> =>
  ImportedDocument.findOne({ projectId }).sort({ createdAt: -1, _id: -1 })

/** Import đang hiệu lực đúng `importId`; bản ghi cũ (đã bị upload khác thay) ⇒ `IMPORT_INVALID_STATE`. */
export const requireImport = async (projectId: string, importId: string): Promise<IImportedDocument> => {
  const current = await latestImport(projectId)
  if (!mongoose.isValidObjectId(importId) || !current) throw new Mode1Error("IMPORT_NOT_FOUND", "Không tìm thấy lần import")
  if (String(current._id) !== importId) {
    const exists = await ImportedDocument.exists({ _id: importId, projectId })
    if (!exists) throw new Mode1Error("IMPORT_NOT_FOUND", "Không tìm thấy lần import")
    throw new Mode1Error("IMPORT_INVALID_STATE", "Lần import này đã bị thay bằng file upload sau", {
      status: current.status,
      to: current.status,
      allowed: []
    })
  }
  return current
}

export const assertImportStatus = (doc: IImportedDocument, allowed: readonly ImportStatus[], to: ImportStatus): void => {
  if (doc.status === "awaiting_latest_confirm" && !allowed.includes("awaiting_latest_confirm")) {
    throw new Mode1Error("IMPORT_NEEDS_LATEST_CONFIRM", "Cần xác nhận đây là bản mới nhất của tài liệu trước", { import_id: String(doc._id) })
  }
  if (!allowed.includes(doc.status)) {
    throw new Mode1Error("IMPORT_INVALID_STATE", `Không thực hiện được khi lần nhập tài liệu đang ở bước "${IMPORT_STATUS_LABELS[doc.status] ?? doc.status}"`, { status: doc.status, to, allowed })
  }
}

// ─── 1.1–1.3 upload + preflight ──────────────────────────────────

/**
 * Ý định với file (bước 1.2) **luôn lấy từ Project** — chốt ở hộp Tạo dự án (ô "Bổ sung các mục còn thiếu theo mẫu chuẩn
 * FlintFlow"), không hỏi lại lúc upload; `intent` client gửi kèm (client cũ) bị bỏ qua. Dự án không có ý định (tạo trước
 * FLF-335) ⇒ `free`, Project giữ trống ⇒ luồng cũ (bản gốc ngay, không dừng ở cấu trúc đích).
 */
const resolveUploadIntent = async (projectId: string): Promise<TemplateIntent> => {
  const project = await Project.findById(projectId, { template_intent: 1 }).lean()
  return project?.template_intent ?? "free"
}

/**
 * FLF-458: tên của project mà file vừa tải lên thực ra thuộc về (I-1), để màn đọc khung báo "File này lấy từ dự án
 * <tên>". Chỉ lộ tên khi project gốc cùng tổ chức với dự án đang tạo (tránh lộ tên dự án của tổ chức khác); project gốc
 * khác tổ chức hoặc đã bị xoá ⇒ `name: null`, FE hiện câu chung.
 */
const resolveForeignProject = async (projectId: string, foreignProjectId: string): Promise<{ project_id: string; name: string | null }> => {
  const [current, origin] = await Promise.all([
    Project.findById(projectId, { organizationId: 1 }).lean(),
    Project.findById(foreignProjectId, { organizationId: 1, name: 1 }).lean()
  ])
  const sameOrg = Boolean(current?.organizationId && origin?.organizationId && String(current.organizationId) === String(origin.organizationId))
  return { project_id: foreignProjectId, name: sameOrg ? origin!.name : null }
}

export const uploadImport = async (
  projectId: string,
  userId: string,
  file: UploadedFile,
  body: {
    /** FLF-278: import từ mẫu đã lưu của tổ chức (`org-library.service#importFromOrg`). */
    org_template_id?: string
    /** FLF-395: bản của mẫu — mapping đọc theo đúng bản này. */
    org_template_version?: number
  } = {}
): Promise<IImportedDocument> => {
  const current = await latestImport(projectId)
  if (current && hasBaseline(current.status)) {
    throw new Mode1Error("IMPORT_INVALID_STATE", "Dự án đã có bản gốc - hãy tải bản mới bằng chức năng tải lại để xem khác biệt", {
      status: current.status,
      to: "uploaded",
      allowed: []
    })
  }

  const result = await preflightDocx(file.buffer, { requireSrsSignal: true })
  // FLF-457: bản DRAFT của chính dự án khi đã có nội dung đang soạn (chưa baseline) ⇒ chỉ báo khác biệt, không đọc lại từ đầu
  if (result.stamp?.project_id === projectId && current && (["baselining", "incomplete", "reviewing", "drafting"] as ImportStatus[]).includes(current.status)) {
    throw new Mode1Error("IMPORT_INVALID_STATE", "File này tải về từ chính dự án - hãy dùng chức năng tải lại để xem khác biệt với nội dung đang soạn", {
      status: current.status,
      to: "uploaded",
      allowed: []
    })
  }
  // FLF-458 / I-1: tạo dự án bằng file mang dấu của một project FlintFlow khác ⇒ nhận như file mới (bỏ dấu cũ). Dự án đã có
  // lần import đang làm dở (đã đọc, đang soạn, đang rà…) thì đây là upload lại ⇒ từ chối, báo import vào đúng project đó.
  const foreignAllowed = !current || (["uploaded", "preflight_rejected"] as ImportStatus[]).includes(current.status)
  if (result.stamp && result.stamp.project_id !== projectId && !foreignAllowed) {
    throw new Mode1Error("IMPORT_STAMP_FOREIGN_PROJECT", "File này được xuất từ một project FlintFlow khác", { stamp: result.stamp })
  }
  const foreignProject = result.stamp && result.stamp.project_id !== projectId ? await resolveForeignProject(projectId, result.stamp.project_id) : null
  const base = {
    projectId,
    sha256: createHash("sha256").update(file.buffer).digest("hex"),
    original_name: file.originalname,
    size: file.size,
    stamp: foreignProject ? null : result.stamp,
    foreign_project: foreignProject,
    intent: await resolveUploadIntent(projectId),
    ...(body.org_template_id ? { org_template_id: body.org_template_id, org_template_version: body.org_template_version ?? null } : {}),
    created_by: userId
  }

  if (result.status === "rejected") {
    const rejected = await ImportedDocument.create({ ...base, file_ref: null, preflight: { status: "rejected", issues: result.issues, document_kind: result.document_kind }, status: "uploaded" })
    await transitionImport(rejected, "preflight_rejected")
    throw new Mode1Error("IMPORT_FILE_REJECTED", "File chưa nhập được, xem danh sách lỗi", { import_id: String(rejected._id), issues: result.issues })
  }

  const fileRef = await docFileStore().save(file.buffer, { projectId, kind: "upload", name: file.originalname })
  const doc = await ImportedDocument.create({ ...base, file_ref: fileRef, preflight: { status: "accepted", issues: [], document_kind: result.document_kind }, status: "uploaded" })
  // Mẫu của tổ chức là file mẫu, không phải một bản SRS ⇒ không hỏi "bản mới nhất"
  // Stamp đúng project (file từng xuất từ chính project này, chưa có baseline) ⇒ coi như đã xác nhận.
  // FLF-458: dấu của project khác bị bỏ (`base.stamp = null`) ⇒ xử lý như file mới, vẫn hỏi "bản mới nhất" như bình thường.
  if (base.stamp || body.org_template_id) doc.confirmed_latest_at = new Date()
  // FLF-343: tách file + khớp mẫu ngay (tất định, không gọi AI) ⇒ màn báo credit có số; câu hỏi "bản mới nhất" (file không
  // stamp) trả lời cùng nút Bắt đầu (`POST /import/extract` `confirm_latest`)
  // FLF-395: tải file riêng (không từ mẫu tổ chức) thay lần import trước ⇒ dự án không còn theo mẫu tổ chức nào
  if (!body.org_template_id) await Project.updateOne({ _id: projectId, template_ref: { $ne: null } }, { $set: { template_ref: null } })
  await transitionImport(doc, "parsing")
  await parseOrReject(doc)
  return doc
}

/**
 * FLF-343: tách file lỗi (XML lạ…) ⇒ không để import treo ở `parsing`: ghi `preflight_rejected` + issue `PARSE_FAILED` (FE hiện
 * như preflight từ chối, cho tải file khác) rồi trả `422 IMPORT_FILE_REJECTED`.
 */
const parseOrReject = async (doc: IImportedDocument): Promise<void> => {
  try {
    await runParse(doc)
  } catch (err) {
    console.error(`[import] Tách file của import ${String(doc._id)} lỗi:`, err)
    const issues = [{ code: "PARSE_FAILED" as const, message: "FlintFlow không đọc được cấu trúc tài liệu này (tách đoạn / khớp mẫu lỗi). Hãy mở bằng Word, lưu lại dạng .docx rồi tải lên lại.", location: null }]
    doc.preflight = { ...doc.preflight, status: "rejected", issues }
    doc.markModified("preflight")
    await transitionImport(doc, "preflight_rejected")
    throw new Mode1Error("IMPORT_FILE_REJECTED", "File chưa nhập được, xem danh sách lỗi", { import_id: String(doc._id), issues })
  }
}

/**
 * FLF-343: câu trả lời "đây là bản mới nhất" đi cùng nút Bắt đầu. File cần hỏi (không stamp, không phải mẫu tổ chức) mà chưa
 * xác nhận và lần này không xác nhận ⇒ `IMPORT_NEEDS_LATEST_CONFIRM` (import không chạy). Bản ghi cũ còn ở
 * `awaiting_latest_confirm` ⇒ xác nhận rồi tách file luôn (sang `extracting`).
 */
export const acceptLatest = async (doc: IImportedDocument, confirm: boolean | undefined): Promise<void> => {
  if (doc.confirmed_latest_at) return
  if (!confirm) throw new Mode1Error("IMPORT_NEEDS_LATEST_CONFIRM", "Cần xác nhận đây là bản mới nhất của tài liệu trước", { import_id: String(doc._id) })
  doc.confirmed_latest_at = new Date()
  if (doc.status === "awaiting_latest_confirm") {
    await transitionImport(doc, "parsing")
    await parseOrReject(doc)
    return
  }
  await doc.save()
}

/** FLF-343: bản ghi cũ dừng ở `mapping_review` ⇒ tự nhận mục độ tin thấp (giữ độ tin) rồi sang `extracting`. */
export const autoConfirmPendingMapping = async (doc: IImportedDocument): Promise<void> => {
  if (doc.status !== "mapping_review") return
  const profile = await TemplateProfile.findOne({ projectId: doc.projectId })
  if (profile) {
    autoConfirmMapping(profile)
    profile.markModified("heading_map")
    profile.markModified("table_map")
    await profile.save()
  }
  await transitionImport(doc, "extracting")
}

export const confirmLatest = async (projectId: string, importId: string): Promise<IImportedDocument> => {
  const doc = await requireImport(projectId, importId)
  assertImportStatus(doc, ["awaiting_latest_confirm"], "parsing")
  doc.confirmed_latest_at = new Date()
  await transitionImport(doc, "parsing")
  await runParse(doc)
  return doc
}

// ─── 1.5–1.6 parse + profile ─────────────────────────────────────

export const loadImportFile = async (doc: IImportedDocument): Promise<Buffer> => {
  if (!doc.file_ref) throw new Mode1Error("IMPORT_INVALID_STATE", "Lần import không có file", { status: doc.status, to: doc.status, allowed: [] })
  return docFileStore().load(doc.file_ref)
}

const toBlockDoc = (projectId: mongoose.Types.ObjectId, b: ParsedBlock, sectionId: string | null) => ({
  projectId,
  doc_version: IMPORTED_DOC_VERSION,
  block_id: b.block_id,
  kind: b.kind,
  level: b.level,
  heading_path: b.heading_path,
  anchor: { bookmark: b.bookmark, para_id: b.para_id, xml_path: b.xml_path, ordinal: b.ordinal },
  text: b.text,
  text_hash: b.text_hash,
  section_id: sectionId,
  mentions: b.mentions,
  editable: b.editable,
  locked_by_cr: null,
  image_ref: b.image_ref ?? null,
  ...(b.kind === "table" && b.rows ? { rows: b.rows } : {}),
  ...(b.number_label ? { number_label: b.number_label } : {}),
  ...(b.guidance_format ? { guidance_format: true } : {}),
  ...(b.guidance_layer ? { guidance_layer: b.guidance_layer, guidance_by: b.guidance_by ?? [] } : {})
})

/** Dọn dữ liệu của lần import trước (chưa có baseline nên chỉ có version `0.1`). */
const clearPreviousImportData = async (projectId: mongoose.Types.ObjectId): Promise<void> => {
  await Promise.all([
    DocBlock.deleteMany({ projectId, doc_version: { $in: IMPORTED_DOC_VERSIONS } }),
    TemplateProfile.deleteMany({ projectId }),
    ExtractionDraft.deleteMany({ projectId })
  ])
}

/** Khối tối thiểu để tính bản sơ bộ (khối vừa tách hoặc DocBlock đã lưu). */
type PreviewBlock = Pick<ParsedBlock, "block_id" | "kind" | "level" | "text"> & { rows?: string[][] | null; image_ref?: string | null; number_label?: string | null; guidance_layer?: 1 | 2 | 3 | 4 | null }

/**
 * Cấu trúc đích sơ bộ của file vừa tách (ý định theo `import.intent`, Spine hiện tại — chưa trích gì). FLF-412: vùng người dùng
 * chọn Bỏ chữ (`dropKeys`) tính như file đã bỏ chữ — đúng như file sẽ được viết lại lúc bấm Bắt đầu.
 */
const previewOf = async (
  doc: IImportedDocument,
  allBlocks: readonly PreviewBlock[],
  sections: ReadonlyMap<string, string | null>,
  headingMap: readonly HeadingMapEntry[],
  dropKeys: readonly string[] = []
) => {
  // Spine rỗng: lúc này chưa trích gì — dữ liệu của lần upload trước (chưa có bản gốc) không được làm mục "có nội dung"
  const plain = spineRepository.createEmptySpine({})
  const blocks = dropKeys.length ? applyDropToBlocks(allBlocks, planDrop(allBlocks, textRegions(allBlocks, headingMap), new Set(dropKeys))) : allBlocks
  const layoutBlocks = blocks.map((b) => ({
    block_id: b.block_id,
    kind: b.kind,
    level: b.level ?? null,
    text: b.text,
    section_id: sections.get(b.block_id) ?? null,
    rows: b.kind === "table" ? (b.rows ?? null) : null,
    image_ref: b.image_ref ?? null,
    ...(b.number_label ? { number_label: b.number_label } : {}),
    ...(b.guidance_layer ? { guidance_layer: b.guidance_layer } : {})
  }))
  // FLF-460: dấu chưa chắc (I-3 tự nhận mục độ tin thấp) và nhãn Ngoài phạm vi người dùng đã đổi
  const marks = new Map(
    headingMap.flatMap((h) =>
      h.auto_confirmed || h.scope_label
        ? [[h.block_id, { ...(h.auto_confirmed ? { uncertain: true, ...(isKnownSectionId(h.section_id) && h.section_id !== "unmapped" ? { matched_title: sectionTitle(h.section_id) } : {}) } : {}), ...(h.scope_label ? { scope_label: h.scope_label } : {}) }] as const]
        : []
    )
  )
  return previewStructure(layoutBlocks, new Map(headingMap.map((h) => [h.block_id, h.section_id])), plain, doc.intent ?? "free", undefined, marks)
}

/** Áp lại chỉnh tay (`manual`) của heading cũ lên heading vừa tách lại có cùng block_id. */
const restoreManualHeadings = (fresh: HeadingMapEntry[], previous: readonly HeadingMapEntry[]): HeadingMapEntry[] => {
  const manual = new Map(previous.filter((h) => h.manual).map((h) => [h.block_id, h]))
  return fresh.map((e) => {
    const m = manual.get(e.block_id)
    if (!m) return e
    const { auto_confirmed: _auto, scope_label: _scope, ...rest } = e
    return { ...rest, section_id: m.section_id, confidence: m.confidence, confirmed: true, manual: true, ...(m.scope_label ? { scope_label: m.scope_label } : {}) }
  })
}

/**
 * Tách file của import thành block + profile + bản sơ bộ (thay dữ liệu tách trước đó). `orgDefaultDrop`: dự án dùng mẫu của
 * tổ chức ⇒ mặc định Bỏ chữ mọi vùng có chữ (FLF-412 — mẫu không phải dữ liệu của dự án này).
 */
const parseImport = async (doc: IImportedDocument, opts: { orgDefaultDrop: boolean; keepManual?: readonly HeadingMapEntry[] }): Promise<void> => {
  const sourceFile = await loadImportFile(doc)
  const { blocks } = await parseDocument(sourceFile)
  // FLF-278: mẫu đã lưu của tổ chức ⇒ mapping BA đã xác nhận ở dự án trước áp sẵn (bỏ bước 1.5 nếu khớp đủ)
  const saved = doc.org_template_id ? await orgTemplateHeadings(doc.org_template_id, doc.org_template_version ?? null) : null
  // FLF-459 (I-3): mẫu đã biết = mẫu chuẩn + mẫu thư viện org (+ mẫu đã chọn) ⇒ lớp 2 chữ hướng dẫn; thư viện để tự khớp mẫu
  const project = await Project.findById(doc.projectId).select("organizationId").lean()
  const library = await orgLibraryTemplates(project?.organizationId ?? null)
  const known = knownGuidanceMatcher([...STANDARD_GUIDANCE, ...[...library.flatMap((t) => t.headings), ...(saved ?? [])].map((h) => h.guidance ?? "")])
  classifyGuidance(blocks, known)
  // Mẫu bắt buộc: profile lưu dùng đúng mapping của bản xuất (phần nhỏ, cha/con cùng mục) ⇒ I-5, kế hoạch step, cờ "Cần xem" khớp
  const matched = matchProfile(blocks, { fixedTemplate: doc.intent === "fixed", known })
  // FLF-459: không chọn mẫu ⇒ tự khớp với thư viện org; không khớp mẫu nào ⇒ khớp như mẫu mới riêng cho dự án (không vào thư viện)
  const auto = saved ? null : pickOrgTemplate(matched.heading_map, library)
  const profile = saved
    ? { ...matched, heading_map: applyOrgMapping(matched.heading_map, saved) }
    : auto
      ? { ...matched, heading_map: applyMatchedOrgMapping(matched.heading_map, auto), org_match: { template_id: auto.template_id, version: auto.version } }
      : matched
  // FLF-343: không dừng ở bước xác nhận mapping — mục độ tin thấp tự nhận (giữ độ tin), finalize gắn cờ "Cần xem"
  // FLF-460: tách lại lúc Bắt đầu ⇒ giữ nhãn / phạm vi / xác nhận người dùng đã chỉnh tay (theo block_id, ổn định qua bookmark)
  if (opts.keepManual?.length) profile.heading_map = restoreManualHeadings(profile.heading_map, opts.keepManual)
  // Mapping mẫu org / chỉnh tay áp sau khi khớp có thể mang lại cặp mục + phần nhỏ của chính nó ⇒ khử lần nữa
  profile.heading_map = withoutSlotOverlaps(profile.heading_map)
  autoConfirmMapping(profile)
  const sections = assignBlockSections(blocks, profile.heading_map)
  // Record of Changes đọc ngay lúc tách file (FLF-252) — finalize dùng đúng các dòng đọc từ file
  const legacy_record_of_changes = legacyRecordRows(blocks, new Map(profile.heading_map.map((h) => [h.block_id, h.section_id])))
  await clearPreviousImportData(doc.projectId)
  await DocBlock.insertMany(blocks.map((b) => toBlockDoc(doc.projectId, b, sections.get(b.block_id) ?? null)))
  // Màn đọc khung (business-flow §3.1.2): cấu trúc đích sơ bộ bằng Code, trước khi người dùng bấm Bắt đầu — không gọi AI
  // FLF-458: file lấy từ một project FlintFlow khác (I-1) ⇒ mặc định Bỏ chữ mọi mục, như mẫu của tổ chức (FLF-412)
  // Mặc định Bỏ chỉ ở lần tách đầu; tách lại lúc Bắt đầu (`orgDefaultDrop: false`) giữ lựa chọn của người dùng (§3.1.2)
  const defaultDropAll = opts.orgDefaultDrop && (doc.org_template_id || doc.foreign_project)
  const drop_text = defaultDropAll ? textRegions(blocks, profile.heading_map).filter((r) => r.has_text).map((r) => r.key) : []
  const structure_preview = await previewOf(doc, blocks, sections, profile.heading_map, drop_text)
  await TemplateProfile.create({ projectId: doc.projectId, source: "imported", doc_version: IMPORTED_DOC_VERSION, ...profile, source_file_ref: doc.file_ref, source_sha256: createHash("sha256").update(sourceFile).digest("hex"), legacy_record_of_changes, structure_preview, drop_text: drop_text.length ? drop_text : null })
}

export const runParse = async (doc: IImportedDocument): Promise<void> => {
  await parseImport(doc, { orgDefaultDrop: true })
  await transitionImport(doc, "extracting")
  // `extracting` chưa bấm Bắt đầu là điểm dừng chờ người dùng (FLF-343): danh sách dự án chỉ thấy `import_state` nên cần cờ này
  await Project.updateOne({ _id: doc.projectId }, { import_awaiting_start: true })
}

/** Người dùng đã bấm Bắt đầu (lượt đọc nội dung đã xếp hàng) ⇒ thẻ dự án hết "Chờ bắt đầu". */
export const markImportStarted = async (doc: Pick<IImportedDocument, "projectId">): Promise<void> => {
  await Project.updateOne({ _id: doc.projectId }, { import_awaiting_start: false })
}

// ─── FLF-412 Bỏ chữ theo vùng (màn đọc khung) ─────────────────────

/** Vùng heading có chữ của import (DocBlock đã lưu) — lựa chọn Giữ / Bỏ chữ của màn đọc khung. */
export interface TextSectionView {
  key: string
  title: string
  level: number
  dropped: boolean
}

const storedBlocks = async (projectId: mongoose.Types.ObjectId | string) =>
  DocBlock.find({ projectId, doc_version: { $in: IMPORTED_DOC_VERSIONS } })
    .sort({ "anchor.ordinal": 1 })
    .select("block_id kind level text rows image_ref section_id number_label guidance_layer")
    .lean()

/** Chưa bấm Bắt đầu: còn ở `extracting`, chưa có lượt đọc nào, không dừng giữa chừng. Lựa chọn chỉ đổi được lúc này. */
const extractionNotStarted = async (doc: IImportedDocument): Promise<boolean> =>
  doc.status === "extracting" && !doc.extract_cursor && !doc.paused && !(await ExtractionDraft.exists({ import_id: doc._id }))

export const textSectionsOf = async (doc: IImportedDocument, profile: Pick<ITemplateProfile, "heading_map" | "drop_text">): Promise<TextSectionView[] | null> => {
  if (!(await extractionNotStarted(doc))) return null
  const dropped = new Set(profile.drop_text ?? [])
  return textRegions(await storedBlocks(doc.projectId), profile.heading_map)
    .filter((r) => r.has_text)
    .map((r) => ({ key: r.key, title: r.title, level: r.level, dropped: dropped.has(r.key) }))
}

/** Lưu lựa chọn Bỏ chữ (cả tập) + tính lại bản sơ bộ. Không ghi file — file chỉ viết lại lúc bấm Bắt đầu. */
const NOT_BEFORE_START = (doc: IImportedDocument) =>
  new Mode1Error("IMPORT_INVALID_STATE", "Chỉ chọn Giữ / Bỏ chữ trước khi bấm Bắt đầu", { status: doc.status, to: doc.status, allowed: ["extracting"] })

/** Khoá `drop_applying` giữ quá lâu (máy chủ chết giữa lúc viết lại file) thì coi là hết hạn. Không có thời điểm (khoá cũ) ⇒ vẫn coi là đang giữ. */
export const DROP_LOCK_TTL_MS = 5 * 60_000

const dropLockActive = (doc: { drop_applying?: boolean | null; drop_applying_at?: Date | null }, now = Date.now()): boolean =>
  !!doc.drop_applying && (!doc.drop_applying_at || now - new Date(doc.drop_applying_at).getTime() < DROP_LOCK_TTL_MS)

export const setDropText = async (projectId: string, body: { import_id: string; keys: string[] }): Promise<IImportedDocument> => {
  const doc = await requireImport(projectId, body.import_id)
  // Đang viết lại file (đã bấm Bắt đầu) ⇒ lựa chọn không còn tác dụng
  if (dropLockActive(doc) || !(await extractionNotStarted(doc))) throw NOT_BEFORE_START(doc)
  const profile = await TemplateProfile.findOne({ projectId })
  if (!profile) throw new Mode1Error("IMPORT_INVALID_STATE", "Chưa đọc xong bố cục tài liệu", { status: doc.status, to: doc.status, allowed: [] })
  const blocks = await storedBlocks(doc.projectId)
  const keys = validDropKeys(textRegions(blocks, profile.heading_map), body.keys)
  const structure_preview = await previewOf(doc, blocks, new Map(blocks.map((b) => [b.block_id, b.section_id ?? null])), profile.heading_map, keys)
  // Ghi có điều kiện: Bắt đầu chen vào giữa đã tách lại (profile mới) ⇒ không ghi vào profile đã thay
  const written = await TemplateProfile.updateOne({ _id: profile._id }, { $set: { drop_text: keys.length ? keys : null, structure_preview } })
  if (!written.matchedCount) throw NOT_BEFORE_START(doc)
  return doc
}

// ─── FLF-456 Ngôn ngữ tài liệu khi file chỉ còn khung ───────────────

type SkeletonProfile = Pick<ITemplateProfile, "heading_map" | "drop_text" | "language" | "skeleton_language">

/** Ô EN / VI của màn đọc khung (chỉ trước Bắt đầu): hiện khi mọi mục có chữ đã Bỏ chữ, mặc định theo ngôn ngữ file. */
export const skeletonLanguageOf = async (doc: IImportedDocument, profile: SkeletonProfile): Promise<SkeletonLanguageView | null> => {
  const regions = await textSectionsOf(doc, profile)
  return regions ? skeletonLanguageView(profile, regions) : null
}

/** Lưu lựa chọn ngôn ngữ (trước Bắt đầu, khi file chỉ còn khung). Dịch khung chạy lúc bấm Bắt đầu. */
export const setSkeletonLanguage = async (projectId: string, body: { import_id: string; language: UserLocale }): Promise<IImportedDocument> => {
  const doc = await requireImport(projectId, body.import_id)
  if (dropLockActive(doc) || !(await extractionNotStarted(doc))) throw NOT_BEFORE_START(doc)
  const profile = await TemplateProfile.findOne({ projectId })
  if (!profile) throw new Mode1Error("IMPORT_INVALID_STATE", "Chưa đọc xong bố cục tài liệu", { status: doc.status, to: doc.status, allowed: [] })
  const regions = await textSectionsOf(doc, profile)
  if (!regions || !isSkeletonOnly(regions)) {
    throw new Mode1Error("IMPORT_INVALID_STATE", "Chỉ chọn ngôn ngữ tài liệu khi file chỉ còn khung", { status: doc.status, to: doc.status, allowed: [] })
  }
  const written = await TemplateProfile.updateOne({ _id: profile._id }, { $set: { skeleton_language: body.language } })
  if (!written.matchedCount) throw NOT_BEFORE_START(doc)
  return doc
}

/**
 * Phần dịch khung của lượt đọc sắp chạy: ngôn ngữ đích + số lô / credit; `null` khi không dịch (còn mục giữ nội dung, hoặc chọn đúng
 * ngôn ngữ file). Tính trên khối đã lưu, như file sau khi Bỏ chữ.
 */
export const skeletonTranslationEstimate = async (doc: IImportedDocument): Promise<{ target: UserLocale; batches: number; credits: number } | null> => {
  const profile = await TemplateProfile.findOne({ projectId: doc.projectId }, { heading_map: 1, drop_text: 1, language: 1, skeleton_language: 1 }).lean()
  const regions = profile ? await textSectionsOf(doc, profile) : null
  const target = profile && regions ? skeletonTranslationTarget(profile, regions) : null
  if (!profile || !target) return null
  const blocks = await storedBlocks(doc.projectId)
  const kept = applyDropToBlocks(blocks, planDrop(blocks, textRegions(blocks, profile.heading_map), new Set(profile.drop_text ?? [])))
  return { target, ...(await skeletonTranslationCost(skeletonUnits(kept))) }
}

/**
 * FLF-458: lượt Bắt đầu trả tiền cho tài liệu tham khảo đang chờ đọc + dịch khung (I-4 tự dừng được khi hết credit nên không
 * tính ở đây). Kiểm số dư đủ cho TOÀN BỘ phần đó TRƯỚC khi viết lại file / trừ credit — thiếu ⇒ 402, file và credit nguyên vẹn.
 */
export const assertStartAffordable = async (doc: IImportedDocument, userId: string): Promise<void> => {
  const projectId = String(doc.projectId)
  const { pendingSummaryCredits } = await import("../project/project-document.service.js")
  const reference = await pendingSummaryCredits(projectId)
  const translate = (await extractionNotStarted(doc)) ? await skeletonTranslationEstimate(doc) : null
  const cost = reference.credits + (translate?.credits ?? 0)
  if (!cost) return
  const { getOrCreateWallet, resolveWalletOrg } = await import("../../shared/ai/credit-reservation.service.js")
  const orgId = await resolveWalletOrg(projectId)
  if (!orgId) return
  const wallet = await getOrCreateWallet(userId, undefined, orgId)
  const available = wallet.balance - wallet.reserved
  if (available < cost) {
    const { AiActionError } = await import("../../shared/ai/ai-action.types.js")
    throw new AiActionError(402, `Không đủ credit. Yêu cầu: ${cost} credit, Khả dụng: ${available} credit.`, "INSUFFICIENT_CREDIT", { cost, available, balance: wallet.balance, reserved: wallet.reserved })
  }
}

/** Thời gian tối đa chờ lần Bắt đầu kia viết lại file xong (file lớn tách lại mất vài giây). */
const DROP_WAIT_MS = 60_000
const DROP_POLL_MS = 200

/** Lần Bắt đầu khác đang viết lại file ⇒ chờ nó xong (khoá nhả) rồi đi tiếp; quá lâu ⇒ báo thử lại. Trả `false` khi khoá hết hạn (phải giành lại). */
const waitDropApplied = async (doc: IImportedDocument): Promise<boolean> => {
  for (let waited = 0; waited < DROP_WAIT_MS; waited += DROP_POLL_MS) {
    await new Promise((resolve) => setTimeout(resolve, DROP_POLL_MS))
    const current = await ImportedDocument.findById(doc._id, { drop_applying: 1, drop_applying_at: 1 }).lean()
    if (!current?.drop_applying) return true
    if (!dropLockActive(current)) return false
  }
  throw new Mode1Error("IMPORT_INVALID_STATE", "File đang được chuẩn bị, thử lại sau giây lát", { status: doc.status, to: doc.status, allowed: ["extracting"] })
}

/**
 * Bấm Bắt đầu: còn vùng Bỏ chữ ⇒ viết lại file (vùng đó chỉ còn khung) thành file của import rồi tách lại. Mọi bước sau đọc file
 * mới — không còn chữ cũ để trích, in, hay đưa cho AI; file tải lên gốc bị xoá (không giữ chữ cũ của khách). Không có lựa chọn /
 * đã bắt đầu ⇒ không làm gì. Khoá `drop_applying` để hai lần Bắt đầu không cùng viết lại: lần sau chờ lần trước viết xong rồi đi
 * tiếp (cùng một job I-4), không báo lỗi; lỗi giữa chừng ⇒ quay về file gốc và giữ lựa chọn để bấm lại.
 */
export const applyDropText = async (doc: IImportedDocument, userId: string = String(doc.created_by)): Promise<void> => {
  if (!(await extractionNotStarted(doc))) return
  // Không có vùng Bỏ chữ và không dịch khung ⇒ không cần khoá (hai lần Bắt đầu liền tay không chặn nhau)
  const head = await TemplateProfile.findOne({ projectId: doc.projectId }, { heading_map: 1, drop_text: 1, language: 1, skeleton_language: 1 }).lean()
  if (!head) return
  const headRegions = await textSectionsOf(doc, head)
  if (!head.drop_text?.length && !(headRegions && skeletonTranslationTarget(head, headRegions))) return
  const locked = await ImportedDocument.findOneAndUpdate(
    { _id: doc._id, $or: [{ drop_applying: { $ne: true } }, { drop_applying_at: { $lt: new Date(Date.now() - DROP_LOCK_TTL_MS) } }] },
    { $set: { drop_applying: true, drop_applying_at: new Date() } }
  )
  if (!locked) return (await waitDropApplied(doc)) ? undefined : applyDropText(doc, userId)
  const originalRef = doc.file_ref
  try {
    const profile = await TemplateProfile.findOne({ projectId: doc.projectId }, { heading_map: 1, drop_text: 1, language: 1, skeleton_language: 1 }).lean()
    if (!profile) return
    const regions = await textSectionsOf(doc, profile)
    const target = regions ? skeletonTranslationTarget(profile, regions) : null
    if (!profile.drop_text?.length && !target) return
    const dropped = profile.drop_text ?? []
    const { pkg, blocks } = await parseDocument(await loadImportFile(doc))
    const plan = planDrop(blocks, textRegions(blocks, profile.heading_map), new Set(dropped))
    applyDropToDom(blocks, plan)
    // FLF-456: file chỉ còn khung + ngôn ngữ khác file ⇒ dịch khung một lần (hết credit ⇒ ném, file chưa ghi gì)
    if (target) {
      const units = skeletonUnits(applyDropToBlocks(blocks, plan))
      const translated = await translateSkeleton({ projectId: String(doc.projectId), userId, source: fileLanguageOf(profile), target, units })
      for (const u of units) {
        const text = translated.get(u.key)
        if (text) u.apply?.(text)
      }
    }
    await cleanupDroppedPackage(pkg)
    const rewrittenRef = await docFileStore().save(await pkg.toBuffer(), { projectId: String(doc.projectId), kind: "upload", name: doc.original_name })
    doc.file_ref = rewrittenRef
    await doc.save()
    try {
      await parseImport(doc, { orgDefaultDrop: false, keepManual: profile.heading_map })
    } catch (err) {
      doc.file_ref = originalRef
      await doc.save()
      await parseImport(doc, { orgDefaultDrop: false, keepManual: profile.heading_map }).catch(() => undefined)
      await TemplateProfile.updateOne({ projectId: doc.projectId }, { $set: { drop_text: dropped.length ? dropped : null, skeleton_language: profile.skeleton_language ?? null } }).catch(() => undefined)
      await docFileStore().remove(rewrittenRef).catch(() => undefined)
      throw err
    }
    // Tách lại tạo hồ sơ mới (không còn lựa chọn Bỏ chữ) ⇒ ghi lại vùng đã bỏ cho I-5 (FLF-463)
    // FLF-456: ngôn ngữ đã chọn thành ngôn ngữ của file mới (khung đã dịch), để Luồng 2 viết đúng ngôn ngữ đó
    await TemplateProfile.updateOne({ projectId: doc.projectId }, { $set: { dropped_text: dropped.length ? dropped : null, ...(target ? { language: target, skeleton_language: target } : {}) } })
    if (originalRef) await docFileStore().remove(originalRef).catch(() => undefined)
  } finally {
    await ImportedDocument.updateOne({ _id: doc._id }, { $set: { drop_applying: false, drop_applying_at: null } })
  }
}

// ─── 1.7 xác nhận mapping ────────────────────────────────────────

/** Ghi lại `section_id` của block sau khi mapping heading đổi. */
export const recomputeBlockSections = async (projectId: mongoose.Types.ObjectId, profile: ITemplateProfile): Promise<void> => {
  const blocks = await DocBlock.find({ projectId, doc_version: profile.doc_version }).sort({ "anchor.ordinal": 1 }).select("block_id kind level section_id").lean()
  const sections = assignBlockSections(
    blocks.map((b) => ({ block_id: b.block_id, kind: b.kind, level: b.level ?? null, text: "" })),
    profile.heading_map
  )
  const ops = blocks
    .filter((b) => (sections.get(b.block_id) ?? null) !== (b.section_id ?? null))
    .map((b) => ({ updateOne: { filter: { _id: b._id }, update: { $set: { section_id: sections.get(b.block_id) ?? null } } } }))
  if (ops.length) await DocBlock.bulkWrite(ops)
}

/**
 * FLF-460: đổi nhãn có hiệu lực ở ba thời điểm (business-flow §3.1 "đổi được nhãn"):
 * - trước Bắt đầu (màn đọc khung): so lại cấu trúc đích / gap report / credit theo nhãn mới, không tốn credit;
 * - sau import, trước bản gốc: mục đổi nhãn (cũ và mới) bị đọc lại ở I-4, quay về màn báo credit trước khi chạy;
 * - sau bản gốc: phải qua change request. Luồng CR chưa nhận loại thay đổi "đổi nhãn" ⇒ báo, không tự dựng cơ chế mới.
 */
const RELABEL_AFTER_BASELINE = (doc: IImportedDocument) =>
  new Mode1Error("IMPORT_INVALID_STATE", "Đã có bản gốc: đổi nhãn mục phải đi qua yêu cầu thay đổi, mà luồng này chưa nhận loại thay đổi đổi nhãn", { status: doc.status, to: "extracting", allowed: ["mapping_review", "extracting", "fields_review"] })

type RelabelWhen = "legacy" | "before_start" | "after_import"

const relabelMoment = async (doc: IImportedDocument): Promise<RelabelWhen> => {
  if (doc.status === "mapping_review") return "legacy"
  if (doc.status === "extracting") {
    const busy = () => new Mode1Error("IMPORT_INVALID_STATE", "Đang đọc tài liệu, dừng lại rồi mới đổi nhãn", { status: doc.status, to: "extracting", allowed: ["extracting"] })
    // Đang viết lại file lúc Bắt đầu, hoặc job I-4 còn sống (giữ bản đọc trong bộ nhớ) ⇒ chưa đổi nhãn được
    if (dropLockActive(doc)) throw new Mode1Error("IMPORT_INVALID_STATE", "File đang được chuẩn bị, thử lại sau giây lát", { status: doc.status, to: "extracting", allowed: ["extracting"] })
    const { isExtractionRunning } = await import("./extract-jobs.js")
    if (await isExtractionRunning(String(doc._id))) throw busy()
    if (await extractionNotStarted(doc)) return "before_start"
    // Đã bắt đầu, không có job: đổi được khi lượt đọc đang dừng, hoặc vừa đổi nhãn một lần (về màn báo credit, chưa Bắt đầu lại)
    if (doc.paused || !doc.extract_cursor) return "after_import"
    throw busy()
  }
  // Chưa có bản gốc (chế độ 3/4: chưa hoàn thiện) ⇒ vẫn đổi nhãn được, mục đổi nhãn đọc lại
  // `reviewing`: rà soát AI từng mục chạy ngay trong request, không có cờ / job để biết lượt nào đang chạy ⇒ không đổi nhãn
  if (doc.status === "reviewing") throw new Mode1Error("IMPORT_INVALID_STATE", "Đang rà soát nội dung, chưa đổi nhãn mục được", { status: doc.status, to: "extracting", allowed: [] })
  if (doc.status === "fields_review" || doc.status === "incomplete") return "after_import"
  if (doc.status === "baselining") throw new Mode1Error("IMPORT_INVALID_STATE", "Đang tạo bản gốc, chờ xong rồi mới đổi nhãn", { status: doc.status, to: "extracting", allowed: [] })
  if (!hasBaseline(doc.status)) throw new Mode1Error("IMPORT_INVALID_STATE", "Đang soạn phần còn thiếu, chờ xong rồi mới đổi nhãn", { status: doc.status, to: "extracting", allowed: [] })
  throw RELABEL_AFTER_BASELINE(doc)
}

export const patchMapping = async (projectId: string, body: MappingPatchRequest): Promise<IImportedDocument> => {
  const doc = await requireImport(projectId, body.import_id)
  const moment = await relabelMoment(doc)
  const profile = await TemplateProfile.findOne({ projectId })
  if (!profile) throw new Mode1Error("IMPORT_INVALID_STATE", "Chưa đọc xong bố cục tài liệu", { status: doc.status, to: "extracting", allowed: [] })
  /** Mục đổi nhãn (id cũ và mới) ⇒ I-4 đọc lại ở thời điểm `after_import`. */
  const relabeled = new Set<string>()
  /** Có heading đổi sang mục khác (khác với chỉ đổi nhãn phạm vi) ⇒ chắc chắn có mục phải đọc. */
  let sectionChanged = false
  /** Cặp trùng đã có trước lần sửa này (dữ liệu cũ) — không chặn lần sửa không tạo ra nó. */
  const overlapKey = ([section, slot]: [string, string]) => `${section}|${slot}`
  const priorOverlaps = new Set(slotOverlaps(profile.heading_map.map((h) => h.section_id)).map(overlapKey))

  for (const h of body.headings) {
    const entry = profile.heading_map.find((e) => e.block_id === h.block_id)
    if (!entry) throw new Mode1Error("IMPORT_INVALID_STATE", "Tiêu đề được chọn không có trong tài liệu", { status: doc.status, to: "extracting", allowed: [] })
    if (h.section_id !== undefined) {
      if (!isKnownSectionId(h.section_id)) {
        throw new Mode1Error("IMPORT_INVALID_STATE", "Mục được chọn không có trong mẫu chuẩn FlintFlow", { status: doc.status, to: "extracting", allowed: [] })
      }
      if (h.section_id !== entry.section_id) {
        relabeled.add(entry.section_id)
        relabeled.add(h.section_id)
        // Heading chưa khớp (hoặc mới khớp) được đọc theo nội dung dưới khoá `content:@<block>`
        relabeled.add(contentSectionId(entry.block_id))
        sectionChanged = true
      }
      // Người dùng tự chọn (kể cả chọn lại đúng mục đang gợi ý) ⇒ không còn là mục "chưa chắc"
      entry.auto_confirmed = undefined
      entry.section_id = h.section_id
    }
    if (h.scope !== undefined) {
      const next = h.scope === "auto" ? undefined : h.scope
      if (entry.scope_label !== next) {
        relabeled.add(entry.section_id)
        relabeled.add(contentSectionId(entry.block_id))
      }
      entry.scope_label = next
    }
    entry.confirmed = true
    // FLF-460: chỉnh tay ⇒ giữ lại khi tách lại file lúc Bắt đầu
    entry.manual = true
  }
  for (const t of body.tables) {
    const entry = profile.table_map.find((e) => e.block_id === t.block_id && e.column_index === t.column_index)
    if (!entry) throw new Mode1Error("IMPORT_INVALID_STATE", `Không tìm thấy cột thứ ${t.column_index + 1} của bảng đã chọn`, { status: doc.status, to: "extracting", allowed: [] })
    entry.field_path = t.field_path
    entry.confirmed = true
  }
  // FLF-278: một phần nhỏ và mục FPT chứa nó cùng có heading ⇒ phần dữ liệu đó in hai lần. Chỉ chặn cặp do chính lần sửa này
  // tạo ra: cặp có sẵn từ trước không được khoá mọi lần sửa khác (FE cảnh báo cố định tại hai heading đó)
  const overlaps = slotOverlaps(profile.heading_map.map((h) => h.section_id)).filter((pair) => !priorOverlaps.has(overlapKey(pair)))
  if (overlaps.length) {
    throw new Mode1Error("IMPORT_INVALID_STATE", "Một heading nhận cả mục, heading khác nhận một phần của chính mục đó - nội dung sẽ in hai lần. Chỉ giữ một bên.", {
      status: doc.status, to: "extracting", allowed: [], overlaps: overlaps.map(([section, slot]) => ({ section_id: section, slot_id: slot }))
    })
  }
  if (body.confirm_all) {
    for (const e of [...profile.heading_map, ...profile.table_map]) e.confirmed = true
  }
  // Heading đổi sang / khỏi Record of Changes ⇒ đọc lại bảng lịch sử (FLF-252)
  const recordBlocks = await DocBlock.find({ projectId: doc.projectId, doc_version: profile.doc_version, kind: { $in: ["heading", "table"] } })
    .sort({ "anchor.ordinal": 1 })
    .select("block_id kind level rows")
    .lean()
  profile.legacy_record_of_changes = legacyRecordRows(
    recordBlocks.map((b) => ({ block_id: b.block_id, kind: b.kind, level: b.level ?? null, rows: b.rows ?? null })),
    new Map(profile.heading_map.map((h) => [h.block_id, h.section_id]))
  )
  profile.markModified("heading_map")
  profile.markModified("table_map")
  await profile.save()
  await recomputeBlockSections(doc.projectId, profile)
  if (moment === "legacy") {
    if (!needsMappingReview(profile)) await transitionImport(doc, "extracting")
    return doc
  }
  // Màn đọc khung: so lại cấu trúc đích theo nhãn mới (chưa trích gì, không gọi AI, không tốn credit)
  const blocks = await storedBlocks(doc.projectId)
  const keys = validDropKeys(textRegions(blocks, profile.heading_map), profile.drop_text ?? [])
  const structure_preview = await previewOf(doc, blocks, new Map(blocks.map((b) => [b.block_id, b.section_id ?? null])), profile.heading_map, keys)
  await TemplateProfile.updateOne({ _id: profile._id }, { $set: { structure_preview } })
  if (moment === "after_import" && relabeled.size) {
    // I-4 đọc lại đúng các mục đổi nhãn: bỏ bản đọc cũ rồi về màn báo credit (`credit_estimate` chỉ tính mục chưa đọc)
    const removed = await ExtractionDraft.deleteMany({ import_id: doc._id, section_id: { $in: [...relabeled] } })
    // Chỉ đổi nhãn phạm vi mà chẳng có bản đọc nào của mục đó ⇒ không có gì để đọc lại, giữ nguyên trạng thái
    if ((removed.deletedCount || sectionChanged) && doc.status !== "extracting") {
      doc.paused = null
      await transitionImport(doc, "extracting")
    }
  }
  return doc
}

// ─── UC-19 xem trạng thái ────────────────────────────────────────

/** `actors[id=A01].kind` ⇒ `actors[id=A01]`; path không thuộc phần tử có khoá (`project.code`, `actors[]`) ⇒ null. */
const entityPrefix = (path: string): string | null => /^[a-z_]+\[[a-z_]*=[^\]]+\]/.exec(path)?.[0] ?? null

const NAME_FIELDS = [".name", ".term"] as const

/**
 * Tên phần tử theo mọi section của bản trích (`actors[id=A01]` ⇒ "Learner"). Phần tử đọc từ ảnh trùng phần tử đã có chỉ
 * giữ field mới (FLF-252 — vd `kind`), tên nằm ở draft của nguồn trước ⇒ phải tra chéo section.
 */
const entityNames = (drafts: readonly Pick<IExtractionDraft, "fields">[]): Map<string, string> => {
  const names = new Map<string, string>()
  for (const d of drafts) {
    for (const f of d.fields) {
      const prefix = entityPrefix(f.path)
      const v = f.edited_value ?? f.value
      if (!prefix || names.has(prefix) || !NAME_FIELDS.some((n) => f.path === prefix + n)) continue
      if (typeof v === "string" && v.trim()) names.set(prefix, v.trim())
    }
  }
  return names
}

/** Field cần người xác nhận (1.9 / gap report) kèm tên phần tử để nhãn nói rõ đang hỏi phần tử nào. */
export const toReviewFields = (
  drafts: readonly Pick<IExtractionDraft, "section_id" | "fields">[],
  keep: (f: ExtractedField) => boolean
): ReviewField[] => {
  const names = entityNames(drafts)
  return drafts.flatMap((d) =>
    d.fields.filter(keep).map((f) => {
      const prefix = entityPrefix(f.path)
      const name = prefix && !NAME_FIELDS.some((n) => f.path === prefix + n) ? names.get(prefix) : undefined
      return {
        section_id: d.section_id,
        path: f.path,
        value: f.value,
        confidence: f.confidence,
        source_block_ids: f.source_block_ids,
        origin: f.origin,
        confirmed: f.confirmed,
        ...(f.edited_value !== undefined ? { edited_value: f.edited_value } : {}),
        ...(name ? { entity_name: name } : {})
      }
    })
  )
}

const awaitingConfirm = (f: ExtractedField): boolean => !f.confirmed && needsConfirm(f)

export const extractionSummary = async (importId: mongoose.Types.ObjectId | string): Promise<GetImportResponse["extraction"]> => {
  const [drafts, owner] = await Promise.all([
    ExtractionDraft.find({ import_id: importId }).lean(),
    ImportedDocument.findOne({ _id: importId }, { status: 1, paused: 1, projectId: 1 }).lean()
  ])
  // Dấu "đang đọc" chỉ có nghĩa khi lần import còn chạy; dừng / lỗi / server khởi động lại ⇒ không mục nào đang đọc
  const active = owner?.status === "extracting" && !owner.paused
  const now = Date.now()
  const sections = drafts.map((d) => ({
    section_id: d.section_id,
    status: d.status,
    fields_total: d.fields.length,
    fields_needing_review: d.fields.filter(awaitingConfirm).length,
    error: d.error ?? null,
    reading: isReading(d.reading_since, active, now),
    found: summarizeFound(d),
    images: imageStatesOf(d)
  }))
  return {
    sections,
    found_total: summarizeFoundTotal(drafts),
    needs_review_count: drafts.reduce((n, d) => n + d.fields.filter(awaitingConfirm).length + (d.guidance_blocks ?? []).filter((g) => !g.confirmed && needsConfirmGuidance(g)).length, 0)
  }
}

export const getImportView = async (projectId: string): Promise<GetImportResponse> => {
  const doc = await latestImport(projectId)
  if (!doc) return { import: null, profile: null, extraction: { sections: [], found_total: [], needs_review_count: 0 }, blocks_count: 0 }
  const [profile, extraction, blocksCount] = await Promise.all([
    TemplateProfile.findOne({ projectId }),
    extractionSummary(doc._id as mongoose.Types.ObjectId),
    DocBlock.countDocuments({ projectId, doc_version: { $in: IMPORTED_DOC_VERSIONS } })
  ])
  // FLF-453: báo credit vòng rà soát trước khi người dùng xác nhận chạy (business-flow §3.1.2)
  const review =
    doc.status === "reviewing"
      ? await (async () => {
          const { estimateReviewCredit, optionalReviewSections } = await import("./review.service.js")
          const sectionIds = profile?.review_sections ?? []
          const estimate = await estimateReviewCredit(projectId, sectionIds)
          const optional_sections = await optionalReviewSections(projectId, profile?.target_structure, sectionIds)
          return { section_ids: sectionIds, calls: estimate.calls, credits: estimate.credits, optional_sections }
        })()
      : null
  return {
    import: toImportDto(doc),
    profile: profile ? toProfileDto(profile) : null,
    extraction,
    blocks_count: blocksCount,
    target_structure: profile?.target_structure ?? null,
    structure_preview: profile?.structure_preview ?? null,
    text_sections: profile ? await textSectionsOf(doc, profile) : null,
    skeleton_language: profile ? await skeletonLanguageOf(doc, profile) : null,
    review
  }
}
