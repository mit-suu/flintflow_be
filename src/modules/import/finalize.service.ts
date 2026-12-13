import { listChangesForRecord } from "../render/assemble.service.js"
import { captureTemplateSourceBinding } from "../doc-version/template-source-binding.js"
/**
 * Finalize import (nút 1.10) rồi check (1.11–1.12). FLF-171, plan §6 2C.
 *   1. Mọi field trích được ⇒ thực thể ⇒ op; áp trong **một** transaction `by: "import"`. FLF-343: field độ tin thấp (< 0.7 /
 *      đọc từ ảnh) và mapping độ tin thấp (< 0.8, tự nhận lúc tách file) **không bị bỏ** — vào baseline 0.1 kèm cờ vàng "Cần
 *      xem" (`import_needs_review`, mang đường dẫn phần tử), hiện ở trang tạo CR.
 *   2. Đổi section tạm `feature:@B…`/`function:@B…` sang id thật ở template profile + block; ghi `FieldAnchor`;
 *      quét lại mention theo tên (actor, entity, feature, screen).
 *   3. Mode 1 v2 (FLF-183): layout + mục riêng (`custom_sections`) theo file upload, kế hoạch step theo template (D6),
 *      seed `steps[]` + `progress` ⇒ workspace như mode 2 chạy tiếp từ step còn thiếu. Một txn thứ hai `by: import`.
 *   4. Mode 1 v2 (FLF-184): vẽ diagram từ Spine (PlantUML có mặt), baseline `type: imported`; `DocVersion 0.1` = bản
 *      **render** từ Spine theo layout file upload + stamp, file gốc (bookmark neo + stamp) giữ ở `original_ref`.
 *      §4.13: loại sơ đồ người dùng đã có hình (ảnh I-4 đọc được) thì bản render giữ ảnh gốc, PlantUML loại đó không in.
 *   5. `checking` ⇒ AI semantic + code rule ⇒ `gap_review` (AI lỗi/hết credit ⇒ paused, resume chạy tiếp); ghép sẵn
 *      bản làm việc (`POST /assemble`) để workspace mở được ngay.
 * Không dùng `signOff` (mode 2): baseline v0 không bị cờ đỏ chặn — cờ đi vào gap report (P0 báo cáo §3 dòng 6).
 * HTTP chạy hàm này nền qua `finalize-jobs.ts`; lần chạy dở ở `baselining` được hoàn về mốc (`rollbackPartialFinalize`).
 */

import { ApiError } from "../../shared/utils/api-error.js"
import { writeStamp } from "../docx-ooxml/index.js"
import { docFileStore } from "../doc-version/doc-file.store.js"
import { DocVersion } from "../doc-version/doc-version.model.js"
import { IMPORTED_DOC_VERSION, IMPORTED_DOC_VERSIONS } from "../doc-version/versioning.js"
import { renderVersionFile } from "../doc-version/render-version.js"
import { renderAllIfAvailable } from "../diagram/diagram.service.js"
import { Project } from "../project/project.model.js"
import { assemble } from "../render/assemble.service.js"
import { snapshotBaseline } from "../pipeline/s9/baseline.service.js"
import { Baseline } from "../spine/baseline.model.js"
import { applyTransaction, planTransaction } from "../spine/op-engine.js"
import { OWNER_DIAGRAM_KINDS, inferDiagramKind, isOriginalDiagramKind, originalDiagramValue, ownerOfSection, type DiagramExtras } from "../spine/original-diagram.js"
import { rehashSegments, segmentKeyOfPath } from "../spine/segment-hash.js"
import * as spineRepository from "../spine/spine.repository.js"
import type { Op } from "../spine/op.types.js"
import type { Baseline as BaselineEntry, OriginalDiagramKind, Spine } from "../spine/spine.types.js"
import { countOpenFlags, findingOpsInOrder, runImportCheck, stripRecord, type Finding } from "./check.service.js"
import { legacyRecordRows } from "./legacy-record.js"
import { DocBlock } from "./doc-block.model.js"
import { erdNotationOfDocument } from "./erd-notation-detect.js"
import { fillScreenDomain } from "../diagram/screen-domain.js"
import { captionOf } from "./extract.service.js"
import { CONTENT_SECTION } from "./extract-targets.js"
import { sectionsOfPath } from "../spine/section-registry.js"
import { canonicalFieldIds, collectEntities, idKey, imageOnlyGenericActors, parseFieldPath, realSectionId, resolveProvisional } from "./extracted-entities.js"
import { ExtractionDraft, type IExtractionDraft } from "./extraction-draft.model.js"
import { FieldAnchor } from "./field-anchor.model.js"
import { USER_KEPT_GUIDANCE, needsConfirm, needsConfirmGuidance } from "./import.constants.js"
import { hasOwnScreenFlow, inferScreenFlow, inferredFlowFindings, inferredFlowOps, type InferredFlowEdge } from "./inferred-screen-flow.js"
import type { FinalizeRequest, ReviewField } from "./import.dto.js"
import { assertImportStatus, loadImportFile, recomputeBlockSections, requireImport, toReviewFields, transitionImport } from "./import.service.js"
import { capitalize, elementLabel, fieldLabel, pathLabel } from "../spine/human-labels.js"
import { isContentSection } from "./section-catalog.js"
import type { FinalizeCheckpoint, IImportedDocument } from "./imported-document.model.js"
import { scanMentions, type NamedEntity } from "./mentions.js"
import { Mode1Error } from "./mode1.errors.js"
import { GUIDANCE_TARGET_PREFIX, IMPORT_IMAGE_RULE, IMPORT_NEEDS_REVIEW_RULE, IMPORT_TITLE_CONTENT_RULE, IMPORT_UNRESOLVED_RULE } from "./mode1-rule-profile.js"
import { parseDocument } from "./parse.service.js"
import { buildImportOps, droppedPermissionFindings, ruleTierOfSections, unmappedPriorityFindings, type DroppedPermission, type UnmappedPriority } from "./spine-builder.js"
import { tableRows } from "./table-rows.js"
import { buildLayout, buildStepPlan, customSectionOps, customSectionsWithContent, functionOriginals, projectFieldEntities, repeatSectionsWithContent, sectionSegments, sectionSlices, sectionsWithContent, seedStepOps, type LayoutBlock } from "./step-plan.js"
import { functionSourceHash } from "../render/layout-sections.js"
import { functionFieldValues, tagFunctionBlocks } from "../render/function-original.js"
import { applyScopeLabels, scopeLabelsOf, structureChanges, type HeadingMark } from "./structure-preview.js"
import { enterFlow2, entersFlow2 } from "./flow2.service.js"
import * as flagsService from "../spine/flags.service.js"
import { mode1RuleProfileFor } from "./mode1-guard.js"
import { sectionsNeedingAiReview } from "./review.service.js"
import { TemplateProfile, type HeadingMapEntry, type LayoutEntry, type TableMapEntry } from "./template-profile.model.js"
import { buildTemplateContext } from "./template-context.js"
import { compareTargetStructure, type TargetStructure, type TemplateIntent } from "./target-structure.js"
import { outOfScopeSectionIds } from "./out-of-scope.js"
import { titleOfSection } from "./gap-report.service.js"
import { scheduleEmbeddingSync } from "../change-request/embedding/embedding-sync.service.js"
import { stripTemplateMarks } from "./template-markers.js"
import { proposeTemplateFromBaseline } from "./template-skeleton.service.js"

export interface FinalizeResult {
  doc: IImportedDocument
  /** null khi dừng ở `incomplete` (FLF-336): chưa có v0. */
  baseline: BaselineEntry | null
  spine_version: number
  flags: { red: number; yellow: number } | null
  /** FLF-336 I-5: kết quả so cấu trúc đích (cũng lưu ở `TemplateProfile.target_structure`). */
  target_structure: TargetStructure | null
}

/**
 * Log thời gian từng bước finalize (một dòng / bước, không ghi dữ liệu): SRS ~200 trang mất nhiều phút, cần biết bước nào
 * chậm hay treo khi job không xong.
 */
const stepTimer = (importId: string) => {
  const start = Date.now()
  let last = start
  return (step: string): void => {
    const now = Date.now()
    console.log(`[finalize] import ${importId}: ${step} xong sau ${now - last} ms (tổng ${now - start} ms)`)
    last = now
  }
}

const loadSpine = async (projectId: string) => {
  const record = await spineRepository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  return record
}

/**
 * FLF-511: phần ghi thêm lên khối ảnh gốc — `members` (chỉ giữ mã CÓ trong Spine cuối; rỗng ⇒ hành vi cũ, không ghi gì),
 * `role` (`actor_hierarchy` khi chỉ gồm tác nhân và có tác nhân cha nằm trong chính danh sách) và `caption` nguyên văn.
 */
export const diagramExtras = (spine: Spine, kind: OriginalDiagramKind, members: readonly string[], caption: string | null | undefined): DiagramExtras => {
  const text = caption && caption !== "(none)" ? caption.trim() : ""
  if (kind !== "usecase") return text ? { caption: text } : {}
  const actorIds = new Set(spine.actors.map((a) => a.id))
  const useCaseIds = new Set(spine.use_cases.map((u) => u.id))
  const kept = [...new Set(members)].filter((id) => actorIds.has(id) || useCaseIds.has(id))
  if (!kept.length) return text ? { caption: text } : {}
  const inKept = new Set(kept)
  const onlyActors = kept.every((id) => actorIds.has(id))
  const hierarchy = onlyActors && spine.actors.some((a) => inKept.has(a.id) && !!a.parent_id && inKept.has(a.parent_id))
  return { members: kept, role: hierarchy ? "actor_hierarchy" : "usecase", ...(text ? { caption: text } : {}) }
}

/** Điều kiện finalize (trạng thái, `base_version`, profile) — lỗi 4xx trả ngay cho client, trước khi chạy nền. */
export const assertCanFinalize = async (projectId: string, body: Pick<FinalizeRequest, "import_id" | "base_version">) => {
  const doc = await requireImport(projectId, body.import_id)
  // FLF-336: `incomplete` chỉ đi tiếp khi người dùng bấm "Hoàn thiện" (`complete: true`)
  assertImportStatus(doc, ["baselining", "incomplete"], "checking")
  const before = await loadSpine(projectId)
  if (before.spine_version !== body.base_version) {
    throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", spineRepository.SPINE_VERSION_CONFLICT)
  }
  const profile = await TemplateProfile.findOne({ projectId })
  if (!profile) throw new Mode1Error("IMPORT_INVALID_STATE", "Chưa đọc xong bố cục tài liệu", { status: doc.status, to: "checking", allowed: [] })
  return { doc, before, profile }
}

/**
 * Lần chạy nền truyền vào (FLF-391): `guard` gọi giữa các bước / lượt AI — ném lỗi khi lần chạy đã hết giờ hoặc bị lần mới
 * thay ⇒ dừng tại đó, và cũng là mốc "còn tiến triển"; `progress` báo tiến triển trong một bước dài (từng diagram).
 */
export interface FinalizeRunOptions {
  guard?: () => Promise<void>
  progress?: () => void
}

export const finalizeImport = async (projectId: string, userId: string, body: FinalizeRequest, run: FinalizeRunOptions = {}): Promise<FinalizeResult> => {
  const { doc, before, profile } = await assertCanFinalize(projectId, body)
  const provisional = resolveProvisional(profile.heading_map)
  const mark = stepTimer(String(doc._id))
  // File đã lưu mà chưa có DocVersion trỏ tới — lần chạy bị dừng ở `guard` thì xoá, không để mồ côi trong GridFS
  const unownedRefs: string[] = []
  const step = async (name: string): Promise<void> => {
    mark(name)
    try {
      await run.guard?.()
    } catch (err) {
      await Promise.all(unownedRefs.map((ref) => docFileStore().remove(ref).catch(() => undefined)))
      throw err
    }
  }

  // 1. Thực thể ⇒ op
  const drafts = await ExtractionDraft.find({ import_id: doc._id }).lean()
  // FLF-343: không bỏ field độ tin thấp chưa xác nhận (trước đây bị bỏ im lặng) — vào baseline, cờ "Cần xem" bên dưới
  // FLF-361: mã giữ đúng dạng tài liệu; một phần tử ghi mã khác dạng ở nhiều nguồn (UC01 / UC-01) ⇒ một cách viết
  const accepted = canonicalFieldIds(drafts.flatMap((d) => d.fields.map((f) => ({ ...f, section_id: realSectionId(d.section_id, provisional) }))))
  // FLF-361: actor chung chung chỉ có trên ảnh sơ đồ ("User") không thêm khi file đã có danh sách actor
  const genericActors = imageOnlyGenericActors(accepted)
  const entities = [...collectEntities(accepted)].filter(([key]) => !genericActors.has(key)).map(([, e]) => e)
  const droppedPermissions: DroppedPermission[] = []
  // Mức ưu tiên có chữ mà không quy được về MoSCoW (vd "Gấp") ⇒ cờ "Cần xem" ở lô kế hoạch step
  const unmappedPriorities: UnmappedPriority[] = []
  // FLF-476: tên nhóm dự phòng ("General" / "Chức năng khác") theo ngôn ngữ tài liệu
  const ops = buildImportOps(
    stripRecord(before),
    entities.map((e) => ({ entity: e.entity, id: e.id, value: e.value, sections: e.sections })),
    droppedPermissions,
    unmappedPriorities,
    { language: profile.language }
  )
  // QLHS 11/11 bug #15: file không có sơ đồ / mục luồng màn, chỉ ghi vài chuyển màn ⇒ suy Đăng nhập → màn của từng vai (cùng
  // lô thực thể để dấu đoạn / hash tính trên dữ liệu đã có cạnh); cờ "Cần xem" liệt kê cạnh suy ra ở lô kế hoạch step
  const inferredFlow = hasOwnScreenFlow(drafts, profile.heading_map, provisional) ? [] : inferFlowAfter(stripRecord(before), ops)
  ops.push(...inferredFlowOps(inferredFlow))

  // 2. File gốc của bản 0.1 (ghi file trước; lô Spine hỏng thì xoá file, không để mồ côi)
  const parsed = await parseDocument(await loadImportFile(doc))
  await writeStamp(parsed.pkg, { project_id: projectId, version: IMPORTED_DOC_VERSION, source: "import" })
  const fileRef = await docFileStore().save(await parsed.pkg.toBuffer(), { projectId, kind: "version", name: IMPORTED_DOC_VERSION })
  unownedRefs.push(fileRef)
  await step("tách file gốc + lưu bản gốc")

  let spineVersion = before.spine_version
  let seqRange: { first: number | null; last: number | null } = { first: null, last: null }
  try {
    if (ops.length) {
      const applied = await applyTransaction(projectId, { base_version: before.spine_version, ops, by: "import", reason: `Import SRS ${doc.original_name}`, step_id: null })
      spineVersion = applied.spine_version
      const seqs = applied.changes.map((c) => c.seq)
      if (seqs.length) seqRange = { first: Math.min(...seqs), last: Math.max(...seqs) }
    }
  } catch (err) {
    await docFileStore().remove(fileRef)
    throw err
  }
  await step("lô thực thể vào Spine")

  // 3. Liên kết Spine ↔ block, section thật cho feature/function, mention theo tên
  const anchors = entities
    .filter((e) => e.entity !== "project" && e.id)
    .map((e) => ({ entity_path: `${e.entity}[id=${e.id}]`, block_ids: [...e.source_block_ids] }))
  if (anchors.length) {
    await FieldAnchor.bulkWrite(
      anchors.map((a) => ({
        updateOne: { filter: { projectId: doc.projectId, entity_path: a.entity_path }, update: { $set: { block_ids: a.block_ids } }, upsert: true }
      }))
    )
  }
  // Mapping tự nhận (FLF-343) đọc trước khi đổi section tạm — cờ "Cần xem" dựng sau khi biết layout
  const blockSectionsBefore = new Map((await DocBlock.find({ projectId, doc_version: { $in: IMPORTED_DOC_VERSIONS }, kind: "table" }).select("block_id section_id").lean()).map((b) => [b.block_id, b.section_id ?? null]))
  for (const h of profile.heading_map) h.section_id = realSectionId(h.section_id, provisional)
  profile.markModified("heading_map")
  await profile.save()

  const spineNow = await loadSpine(projectId)
  const names: NamedEntity[] = [
    ...spineNow.actors.map((a) => ({ entity: "actor" as const, id: a.id, name: a.name })),
    ...spineNow.entities.map((e) => ({ entity: "entity" as const, id: e.id, name: e.name })),
    ...spineNow.features.map((f) => ({ entity: "feature" as const, id: f.id, name: f.name })),
    ...spineNow.screens.map((s) => ({ entity: "screen" as const, id: s.id, name: s.name }))
  ]
  const blocks = await DocBlock.find({ projectId, doc_version: { $in: IMPORTED_DOC_VERSIONS } }).select("block_id text section_id").lean()
  const updates = blocks.map((b) => ({
    updateOne: {
      filter: { _id: b._id },
      update: { $set: { section_id: b.section_id ? realSectionId(b.section_id, provisional) : null, mentions: scanMentions(b.text, names) } }
    }
  }))
  if (updates.length) await DocBlock.bulkWrite(updates)
  await step("neo field + mention theo tên")

  // 3b. Layout + mục riêng + kế hoạch step theo template người dùng (mode 1 v2, D2/D6)
  const ordered = await DocBlock.find({ projectId, doc_version: { $in: IMPORTED_DOC_VERSIONS } }).sort({ "anchor.ordinal": 1 }).lean()
  const layoutBlocks: LayoutBlock[] = ordered.map((b) => ({
    block_id: b.block_id,
    kind: b.kind,
    level: b.level ?? null,
    text: b.text,
    section_id: b.section_id ?? null,
    // Ô thật của bảng (FLF-251) — tách `text` theo dòng làm gãy hàng khi ô có xuống dòng (Record of Changes ra 0 dòng)
    rows: b.kind === "table" ? tableRows(b, ordered) : null,
    image_ref: b.image_ref ?? null,
    ...(b.number_label ? { number_label: b.number_label } : {}),
    // FLF-462: lớp chữ hướng dẫn (1-3 chắc chắn, có thể đã nâng từ lớp 4 lúc xác nhận ở bước 1.6) - cần để `stripTemplateMarks`
    // dưới đây tính đúng mục nào còn nội dung thật (I-5), không chỉ đọc theo luật ngoặc cũ
    ...(b.guidance_layer ? { guidance_layer: b.guidance_layer } : {})
  }))
  // QLHS 11/11 bug #12b: file ghi ký pháp ERD (danh mục hình / chú thích "ký hiệu chân chim") ⇒ dự án vẽ lại ERD đúng ký
  // pháp đó; không ghi ⇒ giữ ký pháp của dự án. Ghi trước khi vẽ sơ đồ (bước 4)
  const fileNotation = erdNotationOfDocument(layoutBlocks)
  if (fileNotation) await Project.updateOne({ _id: projectId }, { $set: { erdNotation: fileNotation } })
  // FLF-410: file ghi URL sản phẩm (`https://techmart.vn/...`) ⇒ domain trên thanh địa chỉ của mockup màn (chỉ khi còn trống)
  await fillScreenDomain(projectId, layoutBlocks.map((b) => [b.text, ...(b.rows ?? []).flat()].join("\n")).join("\n"))
  // Văn xuôi I-4 không trích được ⇒ phần nối của section (FLF-184) — render từ Spine không mất nội dung file gốc
  const unmappedIds = new Set(drafts.flatMap((d) => d.unmapped_block_ids ?? []))
  // Phase 5 (T3): ảnh dưới mục FPT ⇒ giữ nguyên văn (phần nối của mục) để bản render nhúng lại ảnh gốc. Trước đây bản
  // render 0.1 mất 35/39 ảnh (T1). §4.13: sơ đồ I-4 đọc được (use case / ERD / luồng màn / ngữ cảnh) cũng **giữ y hình
  // của người dùng** — dữ liệu đọc được chỉ vào Spine; khối ảnh mang `diagram` (loại + hash dữ liệu lúc import) để bản
  // render ẩn PlantUML cùng loại, và CR chạm dữ liệu đó sau này đề xuất vẽ lại bằng PlantUML.
  const imageRead = new Map(
    drafts.flatMap((d) =>
      (d.diagram_images ?? [])
        .filter((i) => isOriginalDiagramKind(i.kind))
        .map((i) => [i.block_id, { kind: i.kind as OriginalDiagramKind, owner: i.owner_id ?? null, members: i.members ?? [] }] as const)
    )
  )
  // FLF-361: ảnh gửi đọc mà chưa đọc được (EMF / AI quá tải) ⇒ suy loại theo caption / mục để vẫn ẩn PlantUML cùng loại
  // (lưới an toàn khi FLF-360 đọc lại vẫn không được). Cờ vàng `import_image_unread` giữ nguyên — dữ liệu ảnh chưa vào Spine
  const imageUnread = new Set(drafts.flatMap((d) => (d.diagram_images ?? []).filter((i) => i.kind === "unsupported" || i.kind === "unavailable" || i.kind === "failed").map((i) => i.block_id)))
  const imported = stripRecord(spineNow)
  for (const b of layoutBlocks) {
    if (b.kind !== "image" || !b.image_ref || !b.section_id) continue
    unmappedIds.add(b.block_id)
    const readAs = imageRead.get(b.block_id)
    const inferred = !readAs && imageUnread.has(b.block_id) ? inferDiagramKind(b.section_id, captionOf(b, layoutBlocks.filter((x) => x.section_id === b.section_id))) : null
    const kind = readAs?.kind ?? inferred
    // FLF-390: sơ đồ gắn function (sequence / activity) cần chủ — đọc được ⇒ function nhận dữ liệu, chưa đọc ⇒ function của mục
    const owner = kind && OWNER_DIAGRAM_KINDS.has(kind) ? (readAs?.owner ?? ownerOfSection(b.section_id)) : null
    // FLF-511: khối ảnh đọc được mang danh sách phần tử của CHÍNH ảnh đó + vai + chú thích; ảnh chưa đọc (suy loại) giữ như cũ
    const extras = readAs ? diagramExtras(imported, readAs.kind, readAs.members, captionOf(b, layoutBlocks.filter((x) => x.section_id === b.section_id))) : {}
    if (kind && (!OWNER_DIAGRAM_KINDS.has(kind) || owner)) b.diagram = originalDiagramValue(imported, kind, owner, extras)
  }
  const project = await Project.findById(projectId).lean()
  const intentRaw = (project as { template_intent?: string | null } | null)?.template_intent ?? null
  // FLF-463 (đảo FLF-378 luồng C): nhãn "Khung mẫu" của màn đọc khung chỉ là nhãn câu tóm tắt — mục đã viết vẫn là "có", chỉ soạn
  // mục còn thiếu (cùng đường với SRS viết dở giữ khung)
  const intent: TemplateIntent = intentRaw === "fixed" ? "fixed" : "free"
  // FLF-463: mục người dùng Bỏ chữ (đã viết lại file lúc Bắt đầu) ⇒ còn trống, Luồng 2 soạn lại; còn mục Bỏ chữ ⇒ không có 0.1
  const droppedKeys = new Set(profile.dropped_text ?? [])
  const emptied = new Set(profile.heading_map.filter((h) => droppedKeys.has(h.block_id) && h.section_id !== "unmapped").map((h) => h.section_id))
  // FLF-366: file giữ khung còn mục trống là mẫu để điền (bản xuất điền vào chính file đó) ⇒ không chia đoạn nguyên văn. SRS
  // đã viết đủ khung (kể cả theo mẫu của công ty) vẫn giữ đoạn gốc như cấu trúc FlintFlow
  const previewMissing = (profile.structure_preview?.summary.missing ?? 0) > 0
  const { layout, customSections, slices, verbatimSlices, segments, entryOfHeading } = buildLayout(layoutBlocks, new Map(profile.heading_map.map((h) => [h.block_id, h.section_id])), unmappedIds, {
    segment: !(intent === "fixed" && previewMissing)
  })
  // FLF-444: ảnh trong mục đọc theo nội dung (`content:@<heading>`) ⇒ câu cờ nêu tiêu đề mục riêng của layout (`custom:CSnn`)
  const reviewDrafts = drafts.map((d) => ({ ...d, section_id: layoutSectionOf(d.section_id, entryOfHeading) }))
  // BF §3.1.1: đoạn AI không chắc là chữ hướng dẫn ⇒ cờ Cần xem nêu trích đoạn + mục của nó; đoạn người dùng đã Giữ nguyên thì không
  const keptGuidance = new Set(ordered.filter((b) => b.guidance_by?.includes(USER_KEPT_GUIDANCE)).map((b) => b.block_id))
  const layoutBlockOf = new Map(layoutBlocks.filter((b) => !keptGuidance.has(b.block_id)).map((b) => [b.block_id, { text: b.text, section_id: b.section_id }]))
  const seeded = await loadSpine(projectId)
  // Mẫu IEEE: phần tử trích từ heading lặp (Availability dưới 4.2.2) in dưới đúng heading đó của file
  const sliceItems = sectionSlices(slices, entities, verbatimSlices)
  // FLF-336 I-5: so cấu trúc đích (trước kế hoạch step) — ý định theo `Project.template_intent` (FLF-335); dự án cũ ⇒ tự do.
  // Heading lặp (vd "Business Rules" của từng chức năng) mà nội dung đã trích vào Spine qua slice vẫn là mục có nội dung
  // FLF-411: chữ của mẫu (hướng dẫn nhiều đoạn, `<<Sample … >>`, chỗ điền) không làm mục "có nội dung" — khớp màn đọc khung
  const authoredBlocks = stripTemplateMarks(layoutBlocks)
  const withContent = new Set([
    ...sectionsWithContent(authoredBlocks),
    ...customSectionsWithContent(customSections),
    ...repeatSectionsWithContent(slices, authoredBlocks),
    ...sliceItems.filter((sl) => sl.items.length).map((sl) => `custom:${sl.custom_id}`)
  ])
  // FLF-455: mục riêng mà I-4 xếp ngoài SRS theo 29148 ⇒ Ngoài phạm vi (mọi chế độ), giữ nguyên - không soạn, không kiểm
  const outOfScope = outOfScopeSectionIds(drafts, (id) => layoutSectionOf(id, entryOfHeading))
  // FLF-460 (BF §3.1.2): nhãn Ngoài phạm vi người dùng đổi ở màn đọc khung (đưa vào / ra) có hiệu lực ở cấu trúc đích cuối, khớp bản sơ bộ
  const scopeMarks = new Map<string, HeadingMark>(profile.heading_map.flatMap((h) => (h.scope_label ? [[h.block_id, { scope_label: h.scope_label }] as const] : [])))
  const structure = applyScopeLabels(compareTargetStructure(layout, withContent, stripRecord(seeded), intent, undefined, { emptied, outOfScope, scopeLabels: scopeLabelsOf(scopeMarks, entryOfHeading) }), scopeMarks, entryOfHeading, withContent, stripRecord(seeded))
  // Kế hoạch đọc Spine đã nạp dữ liệu: mục trích không ra gì thì vẫn là "thiếu", đừng đánh dấu step đã xong
  const plan = buildStepPlan(layout, sectionsWithContent(authoredBlocks), stripRecord(seeded))
  // FLF-252: quyền của ma trận không khớp màn / vai trò nào ⇒ cờ vàng (trước đây bỏ im lặng), neo vào bảng phân quyền
  const matrixBlocks = [...new Set(entities.filter((e) => e.entity === "permissions").flatMap((e) => [...e.source_block_ids]))].slice(0, 1)
  const planOps = [
    ...customSectionOps(customSections),
    // Hai nhóm cờ trong cùng lô ⇒ id cờ cấp nối tiếp (gọi riêng từng nhóm thì trùng id, cả lô bị từ chối)
    ...findingOpsInOrder(stripRecord(seeded), [
      { findings: unreadImageFindings(stripRecord(seeded), reviewDrafts, layout, provisional), rule: IMPORT_IMAGE_RULE },
      { findings: droppedPermissionFindings(droppedPermissions, matrixBlocks), rule: IMPORT_UNRESOLVED_RULE },
      {
        findings: contentFindingsHome(
          stripRecord(seeded),
          needsReviewFindings(
            stripRecord(seeded),
            drafts,
            profile,
            layout,
            provisional,
            (blockId) => {
              const s = blockSectionsBefore.get(blockId)
              return s ? realSectionId(s, provisional) : null
            },
            (blockId) => layoutBlockOf.get(blockId) ?? null
          )
        ),
        rule: IMPORT_NEEDS_REVIEW_RULE
      },
      { findings: titleContentFindings(stripRecord(seeded), profile.heading_map, layout), rule: IMPORT_TITLE_CONTENT_RULE },
      { findings: inferredFlowFindings(seeded, inferredFlow), rule: IMPORT_NEEDS_REVIEW_RULE },
      { findings: unmappedPriorityFindings(unmappedPriorities), rule: IMPORT_NEEDS_REVIEW_RULE }
    ]),
    ...seedStepOps(stripRecord(seeded), plan, { firstSeq: seqRange.first, lastSeq: seqRange.last, at: new Date().toISOString() })
  ]
  await applyTransaction(projectId, { base_version: seeded.spine_version, ops: planOps, by: "import", reason: "Import: kế hoạch step theo template", step_id: null })
  await step("layout + lô kế hoạch step")
  profile.layout = layout
  profile.step_plan = plan
  profile.section_slices = sliceItems
  // FLF-366: đoạn nguyên văn theo mục FPT — dấu tính trên Spine sau lô thực thể (lô kế hoạch step không đổi phần tử)
  profile.section_segments = sectionSegments(segments, customSections, [...entities, ...projectFieldEntities(accepted)], stripRecord(seeded), names)
  profile.markModified("section_segments")
  // T15: giữ lịch sử sửa đổi của khách (bảng dưới heading Record of Changes) — render in lên đầu bảng §I.
  // FLF-252: dòng người dùng đã xem/sửa ở wizard thắng; không gửi ⇒ đọc lại từ file
  profile.legacy_record_of_changes =
    body.record_of_changes ?? legacyRecordRows(layoutBlocks, new Map(profile.heading_map.map((h) => [h.block_id, h.section_id])))
  // FLF-252: chức năng đọc từ bảng Non-Screen Functions của file — bản in giữ đúng các dòng của bảng này
  profile.non_screen_table = nonScreenTableIds(drafts)
  // FLF-252 — in theo file gốc: nguyên văn từng mục chức năng + dấu nội dung chức năng lúc nhập (chức năng không đổi ở lô
  // kế hoạch step nên dấu tính trên Spine sau lô thực thể)
  const fnById = new Map(seeded.functions.map((f) => [`function:${f.id}`, f]))
  // FLF-361: khối nào chứa chữ của phần tử nào (đối chiếu theo chữ, không theo khối nguồn AI ghi) + chữ từng trường lúc
  // import ⇒ CR chỉ sửa khối chứa phần tử đã đổi
  profile.function_originals = [...functionOriginals(layoutBlocks, new Map(profile.heading_map.map((h) => [h.block_id, h.section_id])))].flatMap(([section_id, blocks]) => {
    const fn = fnById.get(section_id)
    if (!fn || !blocks.length) return []
    const field_values = functionFieldValues(seeded, fn)
    return [{ section_id, source_hash: functionSourceHash(fn), field_values, blocks: tagFunctionBlocks(blocks, field_values) }]
  })
  // FLF-336 I-5: cấu trúc đích lưu TRƯỚC khi chụp v0 — còn mục thiếu và người dùng chưa bấm "Hoàn thiện" ⇒ dừng ở
  // `incomplete` (không có v0 dở dang, §1).
  profile.target_structure = structure
  profile.markModified("target_structure")
  // Màn đọc khung: mục mà kết quả cuối khác bản sơ bộ ⇒ workspace báo, không dừng hỏi lại (hồ sơ trước màn đọc khung ⇒ null)
  doc.structure_changes = profile.structure_preview ? structureChanges(profile.structure_preview, structure, (id) => realSectionId(id, provisional)) : null
  doc.markModified("structure_changes")
  // FLF-382 (luồng B theo D4): file còn thiếu sang Luồng 2 ⇒ ngữ cảnh mẫu (hướng dẫn `[ ]`/`{ }` của mục) chỉ cho các mục
  // còn thiếu, để bước soạn biết mục cần viết gì; mục khách đã viết không vào (không bị soạn lại). FLF-463: tick bổ sung theo mẫu
  // chuẩn cũng vậy — heading của file còn trống là mục của đích, cần soạn
  const missingIds = new Set(structure.missing)
  profile.template_context =
    missingIds.size > 0
      ? buildTemplateContext(
          layout.filter((l) => missingIds.has(l.section_id)),
          customSections.filter((c) => missingIds.has(`custom:${c.id}`)).flatMap((c) => c.blocks.map((block) => ({ section_id: `custom:${c.id}`, block })))
        )
      : null
  profile.markModified("template_context")
  await profile.save()
  // Chỉ dự án có ý định (tạo qua picker FLF-335) mới dừng; dự án cũ không có `template_intent` giữ luồng cũ ⇒ v0 như hôm nay
  const structureGate = intentRaw === "fixed" || intentRaw === "free"
  // FLF-463 (§3.1.2 "Mục bỏ chữ"): mục Bỏ chữ tính là còn trống (`emptied`) ⇒ còn ít nhất một mục Bỏ chữ thì không ra bản gốc 0.1,
  // đi đường file còn thiếu — kể cả khi đã yêu cầu hoàn thiện
  if (structureGate && structure.missing.length > 0 && (droppedKeys.size > 0 || !doc.complete_requested)) {
    // FLF-545: chụp phần tử của file lúc này (chưa rà soát AI, chưa Luồng 2) — sơ đồ chỉ áp luật "không vẽ thêm hình file
    // không có" cho đúng các phần tử này; phần AI soạn sau đó vẽ đủ như dự án thường
    const fromFile = await loadSpine(projectId)
    const idsOf = (items: readonly { id: string }[]) => items.map((x) => x.id).sort()
    doc.file_element_ids = { use_cases: idsOf(fromFile.use_cases), entities: idsOf(fromFile.entities), functions: idsOf(fromFile.functions) }
    await transitionImport(doc, "incomplete")
    // D4: file thiếu cấu trúc đích không có bản gốc 0.1. Giữ khung (chế độ 3) lẫn bổ sung theo mẫu chuẩn (chế độ 4, FLF-416) ⇒
    // sang Luồng 2 soạn phần thiếu ngay, không chờ bấm
    // Chuyển lỗi (vd xung đột phiên bản Spine) ⇒ giữ `incomplete`: workspace có nút "Soạn phần còn thiếu"
    // (`POST /import/continue`), không chạy lại finalize
    if (entersFlow2(intent, structure.resolved_mode)) {
      // FLF-453 (business-flow §3.1.2 "Rà soát phần có sẵn"): I-5 chạy luật Code trên mọi mục có sẵn trước Luồng 2, không
      // tốn credit — dùng để chọn mục cần AI rà (mục có cờ đỏ) và để gỡ cờ đỏ Code đã bắt từ trước khi có bước nào của
      // FlintFlow kiểm phần này.
      const checked = await flagsService
        .recompute(projectId, { by: "import", ruleProfile: await mode1RuleProfileFor(projectId), atBaseline: true })
        .catch((err: unknown) => {
          console.error(`[import] Rà luật Code (I-5) cho import ${String(doc._id)} lỗi:`, err)
          return null
        })
      // Rà luật Code lỗi ⇒ không bỏ qua vòng rà soát âm thầm: mục là đầu vào của phần thiếu không cần cờ để chọn, cờ đỏ lấy từ
      // Spine hiện có (BF §3.1.2 chỉ cho bỏ qua khi không có mục nào cần AI rà)
      const reviewSections = sectionsNeedingAiReview(structure, checked ? checked.flags : (await loadSpine(projectId)).flags)
      if (reviewSections.length) {
        profile.review_sections = reviewSections
        await profile.save()
        await transitionImport(doc, "reviewing")
      } else {
        await enterFlow2(doc, userId).catch((err: unknown) => console.error(`[import] Chuyển Luồng 2 cho import ${String(doc._id)} lỗi:`, err))
      }
    }
    const stopped = await loadSpine(projectId)
    return { doc, baseline: null, spine_version: stopped.spine_version, flags: null, target_structure: structure }
  }

  // 4. Diagram từ Spine (use case, ERD, luồng màn, ngữ cảnh) ⇒ bản render có hình như mode 2 cho loại người dùng chưa có
  // hình; loại đã có sơ đồ gốc thì hình PlantUML vẫn vẽ sẵn (in ra ngay khi CR bỏ ảnh gốc) nhưng không in (§4.13)
  await renderDiagramsIfAvailable(projectId, run.progress)
  await step("vẽ diagram")

  // Baseline imported + DocVersion 0.1 — chụp Spine sau lô kế hoạch step; file 0.1 = bản render của đúng snapshot đó
  const planned = await loadSpine(projectId)
  const projectName = project?.name ?? doc.original_name
  const templateSource = await captureTemplateSourceBinding(projectId)
  const recordSnapshot = templateSource ? await listChangesForRecord(projectId) : null
  const renderedRef = await docFileStore().save(
    await renderVersionFile(projectId, projectName, stripRecord(planned), { version: IMPORTED_DOC_VERSION, stampSource: "import", templateSource, ...(recordSnapshot ? { recordChanges: recordSnapshot } : {}) }),
    { projectId, kind: "version", name: IMPORTED_DOC_VERSION }
  )
  unownedRefs.push(renderedRef)
  await step("render file 0.1")
  let baseline: BaselineEntry
  try {
    const snap = await snapshotBaseline(projectId, stripRecord(planned), {
      base_version: planned.spine_version,
      version: IMPORTED_DOC_VERSION,
      type: "imported",
      doc_version: IMPORTED_DOC_VERSION,
      by: "import",
      step_id: null
    })
    baseline = snap.baseline
    spineVersion = snap.spine_version
  } catch (err) {
    await docFileStore().remove(renderedRef)
    throw err
  }
  await DocVersion.create({
    projectId,
    version: IMPORTED_DOC_VERSION,
    kind: "imported",
    file_ref: renderedRef,
    original_ref: fileRef,
    based_on: null,
    cr_ids: [],
    baseline_ref: baseline.id,
    template_source: templateSource,
    record_snapshot: recordSnapshot,
    created_by: userId
  })
  unownedRefs.length = 0
  await step("baseline + DocVersion 0.1")
  // Index embedding cho C-3 (hybrid retrieval) từ baseline v0 — chạy nền, không chặn/không làm hỏng finalize. Gọi ngay
  // sau baseline vì bước check có thể dừng (hết credit ⇒ paused); check ghi thêm thì lượt cuối hàm đồng bộ phần đổi.
  scheduleEmbeddingSync(projectId)

  await transitionImport(doc, "checking")
  await runImportCheck(doc, userId, run.guard)
  await step("kiểm tra 1.11–1.12")
  const after = await loadSpine(projectId)
  await assembleWorkingDraft(projectId, projectName, after.spine_version)
  await step("ghép bản làm việc")
  scheduleEmbeddingSync(projectId)
  // FLF-360: còn ảnh AI chưa đọc được vì quá tải ⇒ hẹn job đọc lại nền (không tạo version mới khi đọc được). Import động:
  // reread-jobs dùng lại `refreshSegmentHashes` của file này
  const { scheduleRereadAfterFinalize } = await import("./reread-jobs.js")
  await scheduleRereadAfterFinalize(projectId, userId, String(doc._id), await ExtractionDraft.find({ import_id: doc._id }, { section_id: 1, status: 1, diagram_images: 1 }).lean())
  // FLF-395 (D12): dự án mẫu tự do có baseline ⇒ tự lưu khung (theo bản 0.1) thành mẫu tổ chức — cuối finalize, lỗi không chặn
  await proposeTemplateFromBaseline(projectId, userId, renderedRef)
  return { doc, baseline, spine_version: after.spine_version ?? spineVersion, flags: countOpenFlags(after.flags), target_structure: structure }
}

/**
 * FLF-366: tính lại dấu đoạn nguyên văn sau một lô ghi `by: import` vào Spine đã có bản 0.1 (vd FLF-360 đọc lại ảnh): đoạn
 * chứa phần tử vừa ghi nhận dấu mới để không bị coi là CR đã sửa (in nguyên văn như cũ), phần tử import mới thêm không bị
 * in thêm ở cuối mục. `paths` = đường dẫn op của lô (`business_rules[id=BR-01].statement`); không truyền ⇒ tính lại hết.
 * Project chưa có dữ liệu đoạn ⇒ không làm gì.
 */
export const refreshSegmentHashes = async (projectId: string, paths?: readonly string[]): Promise<void> => {
  const profile = await TemplateProfile.findOne({ projectId })
  if (!profile?.section_segments?.length) return
  const spine = stripRecord(await loadSpine(projectId))
  const touched = paths ? new Set(paths.flatMap((p) => segmentKeyOfPath(p) ?? [])) : undefined
  if (touched && !touched.size) return
  profile.section_segments = rehashSegments(profile.section_segments, spine, touched)
  profile.markModified("section_segments")
  await profile.save()
}

/** Id chức năng đọc từ bảng Non-Screen Functions (mục 3.1.4) của file, theo thứ tự bảng (FLF-252). */
export const nonScreenTableIds = (drafts: Pick<IExtractionDraft, "section_id" | "fields">[]): string[] => {
  const ids: string[] = []
  for (const d of drafts.filter((x) => x.section_id === "fixed:3.1.4")) {
    for (const f of d.fields) {
      const p = parseFieldPath(f.path)
      if (p?.entity === "functions" && p.id && !ids.includes(p.id)) ids.push(p.id)
    }
  }
  return ids
}

const UNREAD_REASON: Readonly<Record<string, string>> = {
  unsupported: "định dạng ảnh không hỗ trợ",
  unavailable: "AI đọc ảnh đang quá tải, chưa đọc được",
  failed: "AI không đọc được ảnh này"
}

/**
 * FLF-444: mục đọc theo nội dung `content:@B…` ⇒ mục của layout mà block heading đó mở (thường là mục riêng `custom:CSnn`);
 * mục khác giữ nguyên. Không tìm được (heading bị bỏ khỏi layout) ⇒ giữ id cũ.
 */
export const layoutSectionOf = (sectionId: string, entryOfHeading: ReadonlyMap<string, string>): string => {
  const m = CONTENT_SECTION.exec(sectionId)
  return m ? (entryOfHeading.get(m[1]) ?? sectionId) : sectionId
}

/**
 * FLF-444: cờ "Cần xem" của phần tử đọc từ mục đọc theo nội dung (`content:@B…`, không phải mục Spine — bất biến chặn, trước
 * đây rơi về `fixed:I`) ⇒ mục Spine sở hữu phần tử đó theo bảng §4 (chức năng ⇒ `function:<id>`, NFR ⇒ 4.x, thuật ngữ ⇒ 5.5…).
 */
export const contentFindingsHome = (spine: Spine, findings: Finding[]): Finding[] =>
  findings.map((f) => {
    if (!CONTENT_SECTION.test(f.section_id) || !f.target_id) return f
    const home = sectionsOfPath(spine, f.target_id).owner[0]
    return home ? { ...f, section_id: home } : f
  })

/** Ảnh ở mục diagram mà I-4 không đọc được (`other` / EMF / AI lỗi…) ⇒ cờ vàng: ảnh gốc được giữ, dữ liệu trong ảnh chưa vào Spine. */
const unreadImageFindings = (
  spine: Spine,
  drafts: Pick<IExtractionDraft, "section_id" | "diagram_images">[],
  layout: readonly LayoutEntry[],
  provisional: ReturnType<typeof resolveProvisional>
): { rule: string; section_id: string; message: string; block_ids: string[] }[] => {
  // Câu cho người đọc: nêu mục theo tiêu đề trong file, không in tên file ảnh / block id (`[image] media/x.emf`, `B0012`)
  const findings = drafts.flatMap((d) => {
    const section_id = realSectionId(d.section_id, provisional)
    const heading = layout.find((l) => l.section_id === d.section_id && l.heading_text.trim())?.heading_text.trim()
    const title = heading ?? titleOfSection(spine, section_id, layout)
    const unread = (d.diagram_images ?? []).filter((i) => !isOriginalDiagramKind(i.kind))
    return unread.map((i, n) => ({
      rule: "image",
      section_id,
      message: `${unread.length > 1 ? `Ảnh thứ ${n + 1}` : "Ảnh"} trong mục "${title}" không đọc được thành dữ liệu (${UNREAD_REASON[i.kind] ?? "không phải sơ đồ đọc được"}) - đã giữ ảnh gốc; cần thì cập nhật qua change request`,
      block_ids: [i.block_id]
    }))
  })
  return findings
}

/** Cạnh luồng màn suy ra trên Spine SAU lô thực thể (áp thử, không ghi). Lô hỏng ⇒ không suy (applyTransaction báo lỗi). */
const inferFlowAfter = (spine: Spine, ops: Op[]): InferredFlowEdge[] => {
  if (!ops.length) return []
  try {
    const planned = planTransaction(spine, { base_version: spine.spine_version, ops, by: "import", step_id: null }, { startSeq: 1 })
    return inferScreenFlow(planned.spine)
  } catch {
    return []
  }
}

const percent = (n: number): string => `${Math.round(n * 100)}%`

/**
 * FLF-343: chỗ độ tin thấp vào baseline 0.1 không qua xác nhận ⇒ mỗi chỗ một cờ vàng "Cần xem" (`import_needs_review`):
 * - field I-4 chưa xác nhận mà `needsConfirm` (độ tin < 0.7 hoặc đọc từ ảnh) — `target_id` = đường dẫn field (`actors[id=A01].kind`);
 * - heading / cột bảng I-3 tự nhận (`auto_confirmed`, độ tin < 0.8) — `target_id` = block của heading / bảng;
 * - đoạn lớp 4 mà AI không chắc là chữ hướng dẫn (BF §3.1.1, giữ là nội dung) — `target_id` = `guidance:<block>`.
 * Câu cho người đọc: tên phần tử / tiêu đề trong file, không in mã nội bộ của section.
 */
export const needsReviewFindings = (
  spine: Spine,
  drafts: (Pick<IExtractionDraft, "section_id" | "fields"> & Partial<Pick<IExtractionDraft, "guidance_blocks">>)[],
  profile: { heading_map: readonly HeadingMapEntry[]; table_map: readonly TableMapEntry[] },
  layout: readonly LayoutEntry[],
  provisional: ReturnType<typeof resolveProvisional>,
  tableSection: (blockId: string) => string | null,
  blockOf: (blockId: string) => { text: string; section_id: string | null } | null = () => null
): Finding[] => {
  // Phần tử buildImportOps không đưa vào Spine (tham chiếu không phân giải được…) ⇒ không có gì để xem / sửa bằng CR
  const inSpine = (path: string): boolean => {
    const p = parseFieldPath(path)
    if (!p || p.entity === "project") return true
    const arr = (spine as unknown as Record<string, unknown>)[p.entity]
    // FLF-361: path của bản trích có thể ghi mã khác dạng id Spine (UC-01 / UC01) ⇒ so theo idKey
    return Array.isArray(arr) && arr.some((x) => typeof (x as { id?: unknown }).id === "string" && idKey((x as { id: string }).id) === idKey(p.id ?? ""))
  }
  // FLF-361: field tham chiếu mà không giá trị nào vào Spine (UC → actor "User" chỉ có trên ảnh, đã bỏ) ⇒ không có gì để xem;
  // cấp business rule đã quyết theo mục của file (5.1 / mục 1) ⇒ không còn là chỗ model đoán
  const landed = (f: { path: string; value: unknown; section_id: string }): boolean => {
    const p = parseFieldPath(f.path)
    if (!p || p.entity === "project") return true
    if (p.entity === "business_rules" && p.field === "tier" && ruleTierOfSections([realSectionId(f.section_id, provisional)]) !== null) return false
    if (!Array.isArray(f.value) || !f.value.length || !f.value.every((v) => typeof v === "string")) return true
    const el = ((spine as unknown as Record<string, unknown>)[p.entity] as Record<string, unknown>[] | undefined)?.find((x) => typeof x.id === "string" && idKey(x.id) === idKey(p.id ?? ""))
    const now = el?.[p.field]
    if (!Array.isArray(now)) return true
    const keys = new Set(now.filter((x): x is string => typeof x === "string").map(idKey))
    return (f.value as string[]).some((v) => keys.has(idKey(v)))
  }
  const review = toReviewFields(drafts, (f) => !f.confirmed && needsConfirm(f) && inSpine(f.path)).filter((f) => landed(f))
  const fields = textReviewFindings(spine, review.filter((f) => f.origin !== "vision"), provisional)
  const images = visionReviewFindings(spine, review.filter((f) => f.origin === "vision"), layout, provisional)
  // Heading đổi mục theo nội dung đã có cờ riêng nêu cả hai mục (`titleContentFindings`)
  const headings = profile.heading_map
    .filter((h) => h.auto_confirmed && !h.content_mismatch)
    .map((h) => {
      const mapped = isContentSection(h.section_id)
      const where = mapped
        ? `xếp vào mục "${titleOfSection(spine, h.section_id, layout.filter((l) => l.heading_text.trim() !== h.heading_text.trim()))}"`
        : h.section_id.startsWith("group:")
          ? `nhận là chương ${h.section_id.slice("group:".length)} của mẫu`
          : "giữ nguyên văn, không khớp mục nào của mẫu"
      return {
        rule: "needs_review",
        section_id: mapped ? h.section_id : "fixed:I",
        message: `Cần xem: tiêu đề "${h.heading_text}" được ${where} (độ tin ${percent(h.confidence)}); sai thì sửa bằng change request`,
        block_ids: [h.block_id],
        target_id: h.block_id
      }
    })
  const columns = profile.table_map
    .filter((t) => t.auto_confirmed && t.field_path)
    .map((t) => ({
      rule: "needs_review",
      section_id: tableSection(t.block_id) ?? "fixed:I",
      message: `Cần xem: cột "${t.header || `thứ ${t.column_index + 1}`}" của bảng được đọc thành ${pathLabel(t.field_path!)} (độ tin ${percent(t.confidence)}); sai thì sửa bằng change request`,
      block_ids: [t.block_id],
      target_id: t.block_id
    }))
  const guidance = guidanceReviewFindings(spine, drafts, layout, provisional, blockOf)
  // Một chỗ một cờ: cùng đường dẫn (field trích ở hai section, cùng block heading / bảng) chỉ giữ lần đầu
  const seen = new Set<string>()
  return [...headings, ...columns, ...fields, ...images, ...guidance].filter((f) => {
    if (seen.has(f.target_id)) return false
    seen.add(f.target_id)
    return true
  })
}

/** Số ký tự tối đa của trích đoạn trong cờ đoạn nghi chữ hướng dẫn. */
const GUIDANCE_EXCERPT_CHARS = 160

/**
 * BF §3.1.1: đoạn lớp 4 AI chấm độ tin dưới ngưỡng (đoạn chắc đã áp ở `applyGuidanceVerdicts`, mang `confirmed`) ⇒ vẫn là nội
 * dung, mỗi đoạn một cờ Cần xem kèm trích đoạn; người dùng chọn Xoá đoạn này / Giữ nguyên.
 */
const guidanceReviewFindings = (
  spine: Spine,
  drafts: readonly Partial<Pick<IExtractionDraft, "section_id" | "guidance_blocks">>[],
  layout: readonly LayoutEntry[],
  provisional: ReturnType<typeof resolveProvisional>,
  blockOf: (blockId: string) => { text: string; section_id: string | null } | null
): (Finding & { target_id: string })[] =>
  drafts.flatMap((d) =>
    (d.guidance_blocks ?? [])
      .filter((g) => !g.confirmed && needsConfirmGuidance(g))
      .flatMap((g) => {
        const block = blockOf(g.block_id)
        const text = block?.text.replace(/\s+/g, " ").trim() ?? ""
        if (!text) return []
        const section_id = block?.section_id ?? realSectionId(d.section_id ?? "", provisional)
        const excerpt = text.length > GUIDANCE_EXCERPT_CHARS ? `${text.slice(0, GUIDANCE_EXCERPT_CHARS).trimEnd()}...` : text
        return [
          {
            rule: "needs_review",
            section_id,
            message: `Cần xem: đoạn "${excerpt}" trong mục "${titleOfSection(spine, section_id, layout)}" có thể là chữ hướng dẫn của mẫu; đang giữ là nội dung`,
            block_ids: [g.block_id],
            target_id: `${GUIDANCE_TARGET_PREFIX}${g.block_id}`
          }
        ]
      })
  )

/** Số phần tử tối đa nêu tên trong một cờ ảnh; còn lại ghi "và N phần tử khác". */
const VISION_NAMES_SHOWN = 6

/**
 * Phần tử Spine theo mã (so theo `idKey`: UC-01 / UC01 cùng một phần tử). Chỉ tìm trong mảng phần tử — `project` (object)
 * hay khoá lạ ⇒ `null`. FLF-429: field `project.*` độ tin thấp từng gọi `.find` trên `spine.project` ⇒ TypeError, finalize
 * lỗi lặp lại ở mọi lần "Tiếp tục".
 */
const spineElement = (spine: Spine, entity: string, id: string | null): Record<string, unknown> | null => {
  const list = (spine as unknown as Record<string, unknown>)[entity]
  if (!Array.isArray(list)) return null
  return (list as Record<string, unknown>[]).find((x) => typeof x?.id === "string" && idKey(x.id) === idKey(id ?? "")) ?? null
}

/** Tên phần tử cho người đọc: `tác nhân "Customer"`, `Tên hệ thống` — không mã nội bộ (A02), không khoá thô (flows_in). */
const visionElementName = (spine: Spine, f: Pick<ReviewField, "path" | "entity_name">): string | null => {
  const p = parseFieldPath(f.path)
  if (!p) return null
  if (p.entity === "project") return fieldLabel(p.field)
  return elementLabel(p.entity, p.id, spineElement(spine, p.entity, p.id), f.entity_name)
}

/** Số trường nêu tên trong một cờ chữ; còn lại ghi "và N trường khác". */
const TEXT_FIELDS_SHOWN = 5

/**
 * FLF-411 (U2-5): field đọc bằng chữ có độ tin thấp ⇒ **một cờ mỗi phần tử** (trước đây mỗi field một cờ: ~70 cờ
 * "Yêu cầu khác OR-02 - Loại - độ tin 69%" cho một SRS đủ). Câu nêu phần tử theo tên (`elementLabel`), liệt kê nhãn các
 * trường và độ tin thấp nhất — không mã nội bộ, không khoá thô. `target_id` = đường dẫn phần tử (`other_requirements[id=OR-02]`);
 * trường của thông tin dự án gộp một cờ, `target_id` = trường đầu.
 */
const textReviewFindings = (
  spine: Spine,
  fields: readonly ReviewField[],
  provisional: ReturnType<typeof resolveProvisional>
): (Finding & { target_id: string })[] => {
  const groups = new Map<string, { section_id: string; entity: string; id: string | null; target: string; fields: ReviewField[] }>()
  for (const f of fields) {
    const p = parseFieldPath(f.path)
    const section_id = realSectionId(f.section_id, provisional)
    // Đường dẫn không đọc được ⇒ một cờ riêng cho chính field (nhãn chung, không in path)
    const element = p ? (p.entity === "project" ? "project" : `${p.entity}[id=${idKey(p.id ?? "")}]`) : f.path
    const key = `${section_id}|${element}`
    const target = p ? (p.entity === "project" ? f.path : `${p.entity}[id=${p.id}]`) : f.path
    const group = groups.get(key) ?? { section_id, entity: p?.entity ?? "", id: p?.id ?? null, target, fields: [] }
    group.fields.push(f)
    groups.set(key, group)
  }
  return [...groups.values()].map((g) => {
    const name = g.fields.find((f) => f.entity_name)?.entity_name ?? null
    const who = g.entity ? capitalize(elementLabel(g.entity, g.id, spineElement(spine, g.entity, g.id), name)) : pathLabel(g.target)
    const labels = [...new Set(g.fields.map((f) => parseFieldPath(f.path)).filter((p) => p !== null).map((p) => fieldLabel(p.field)))]
    const rest = labels.length - TEXT_FIELDS_SHOWN
    const what = labels.length ? ` - ${labels.slice(0, TEXT_FIELDS_SHOWN).join(", ")}${rest > 0 ? ` và ${rest} trường khác` : ""}` : ""
    const lowest = Math.min(...g.fields.map((f) => f.confidence))
    return {
      rule: "needs_review",
      section_id: g.section_id,
      message: `Cần xem: ${who}${what} (độ tin ${percent(lowest)}); đã đưa vào bản 0.1, sai thì sửa bằng change request`,
      block_ids: [...new Set(g.fields.flatMap((f) => f.source_block_ids))],
      target_id: g.target
    }
  })
}

/**
 * FLF-411 (U2-1): field đọc từ ảnh sơ đồ ⇒ **một cờ mỗi ảnh** (trước đây mỗi field một cờ: 138 cờ cho một SRS đủ). Câu nêu mục
 * theo tiêu đề trong file và tên các phần tử đọc được (`human-labels`), không mã nội bộ / khoá thô. `target_id` = block ảnh.
 */
const visionReviewFindings = (
  spine: Spine,
  fields: readonly ReviewField[],
  layout: readonly LayoutEntry[],
  provisional: ReturnType<typeof resolveProvisional>
): (Finding & { target_id: string })[] => {
  const groups = new Map<string, { section_id: string; image: string | null; fields: ReviewField[] }>()
  for (const f of fields) {
    const section_id = realSectionId(f.section_id, provisional)
    const image = f.source_block_ids[0] ?? null
    const key = `${section_id}|${image ?? ""}`
    const group = groups.get(key) ?? { section_id, image, fields: [] }
    group.fields.push(f)
    groups.set(key, group)
  }
  const perSection = new Map<string, number>()
  for (const g of groups.values()) perSection.set(g.section_id, (perSection.get(g.section_id) ?? 0) + 1)
  const seenInSection = new Map<string, number>()
  return [...groups.values()].map((g) => {
    const n = (seenInSection.get(g.section_id) ?? 0) + 1
    seenInSection.set(g.section_id, n)
    const title = titleOfSection(spine, g.section_id, layout)
    const names = [...new Set(g.fields.map((f) => visionElementName(spine, f)).filter((x): x is string => x !== null))]
    const shown = names.slice(0, VISION_NAMES_SHOWN).join(", ")
    const rest = names.length - VISION_NAMES_SHOWN
    const what = names.length ? ` (${shown}${rest > 0 ? ` và ${rest} phần tử khác` : ""})` : ""
    const which = (perSection.get(g.section_id) ?? 0) > 1 ? `ảnh sơ đồ thứ ${n}` : "ảnh sơ đồ"
    return {
      rule: "needs_review",
      section_id: g.section_id,
      message: `Cần xem: dữ liệu đọc từ ${which} trong mục "${title}"${what}; đã đưa vào bản 0.1, sai thì sửa bằng change request`,
      block_ids: [...new Set(g.fields.flatMap((f) => f.source_block_ids))],
      target_id: g.image ?? `vision:${g.section_id}`
    }
  })
}

/**
 * FLF-363 (D2): heading có `content_mismatch` (tên giống mục A, nội dung là của mục B — đã xếp vào B) ⇒ mỗi heading một cờ
 * vàng "Tiêu đề và nội dung khác nhau". Câu nêu tên hai mục theo mẫu FlintFlow, không in mã nội bộ.
 */
export const titleContentFindings = (spine: Spine, headingMap: readonly HeadingMapEntry[], layout: readonly LayoutEntry[]): Finding[] =>
  headingMap.flatMap((h) => {
    if (!h.content_mismatch) return []
    // Tên mục theo mẫu, không lấy chính heading này (layout đã ghi heading vào mục theo nội dung)
    const others = layout.filter((l) => l.heading_text.trim() !== h.heading_text.trim())
    const byTitle = titleOfSection(spine, h.content_mismatch.by_title, others)
    const byContent = titleOfSection(spine, h.content_mismatch.by_content, others)
    return [
      {
        rule: "title_content_mismatch",
        section_id: h.content_mismatch.by_content,
        message: `Tiêu đề "${h.heading_text}" giống mục "${byTitle}" nhưng nội dung là của mục "${byContent}" - đã xếp vào "${byContent}"; sai thì sửa bằng change request`,
        block_ids: [h.block_id],
        target_id: h.block_id
      }
    ]
  })

/**
 * Vẽ lại mọi diagram từ Spine vừa import. PlantUML không có mặt (dev/test, sự cố) ⇒ bỏ qua thay vì ghi hàng loạt
 * `render_error`: người dùng vẽ lại sau ở workspace. Lỗi vẽ không chặn import.
 */
const renderDiagramsIfAvailable = async (projectId: string, onProgress?: () => void): Promise<void> => {
  await renderAllIfAvailable(projectId, { by: "import", step_id: null, ...(onProgress ? { onProgress } : {}) })
}

/** Ghép sẵn bản làm việc (S-8.2) — lỗi chỉ ghi log: workspace tự `POST /assemble` lại được. */
const assembleWorkingDraft = async (projectId: string, projectName: string, spineVersion: number): Promise<void> => {
  try {
    await assemble(projectId, projectName, spineVersion)
  } catch (err) {
    console.warn(`[finalize] ghép bản làm việc sau import lỗi (project ${projectId}): ${err instanceof Error ? err.message : String(err)}`)
  }
}

// ─── chạy lại sau lần finalize dở ─────────────────────────────────

/** Mốc hiện tại để hoàn về nếu lần finalize sắp chạy bị dở (ghi vào `ImportedDocument.finalize_checkpoint`). */
export const finalizeCheckpoint = async (projectId: string, recordOfChanges: FinalizeRequest["record_of_changes"] | null): Promise<FinalizeCheckpoint> => {
  const [spine, nextSeq, profile] = await Promise.all([loadSpine(projectId), spineRepository.nextSeq(projectId), TemplateProfile.findOne({ projectId }).lean()])
  return {
    spine_version: spine.spine_version,
    spine: stripRecord(spine),
    next_seq: nextSeq,
    headings: (profile?.heading_map ?? []).map((h) => ({ block_id: h.block_id, section_id: h.section_id })),
    record_of_changes: recordOfChanges
  }
}

/**
 * Hoàn lần finalize dở ở `baselining` về `finalize_checkpoint` để chạy lại sạch, như thể lần đó chưa chạy: Spine về đúng
 * nội dung mốc + bỏ change của lần đó (`restoreSnapshot` — revert bằng op không về được Spine rỗng vì bất biến "phần tử
 * cuối"), xoá bản 0.1 + snapshot baseline đã ghi, trả heading về section tạm (block đổi theo). FieldAnchor / mention /
 * layout không cần hoàn: lần chạy lại ghi đè cùng giá trị. Không có mốc ⇒ không làm gì; gọi lại nhiều lần vẫn về đúng mốc.
 */
export const rollbackPartialFinalize = async (doc: IImportedDocument): Promise<void> => {
  const checkpoint = doc.finalize_checkpoint
  if (!checkpoint || doc.status !== "baselining") return
  const projectId = String(doc.projectId)
  const spine = await loadSpine(projectId)
  const touched = spine.spine_version !== checkpoint.spine_version || (await spineRepository.nextSeq(projectId)) !== checkpoint.next_seq
  if (touched) await spineRepository.restoreSnapshot(projectId, checkpoint.spine, { baseVersion: spine.spine_version, fromSeq: checkpoint.next_seq })
  const versions = await DocVersion.find({ projectId, version: { $in: IMPORTED_DOC_VERSIONS }, kind: "imported" }).lean()
  for (const ref of versions.flatMap((v) => [v.file_ref, v.original_ref].filter((r): r is string => !!r))) {
    await docFileStore().remove(ref).catch(() => undefined)
  }
  await DocVersion.deleteMany({ projectId, version: { $in: IMPORTED_DOC_VERSIONS }, kind: "imported" })
  await Baseline.deleteMany({ projectId, version: { $in: IMPORTED_DOC_VERSIONS }, type: "imported" })

  const profile = await TemplateProfile.findOne({ projectId })
  if (profile) {
    const original = new Map(checkpoint.headings.map((h) => [h.block_id, h.section_id]))
    for (const h of profile.heading_map) h.section_id = original.get(h.block_id) ?? h.section_id
    profile.markModified("heading_map")
    await profile.save()
    await recomputeBlockSections(doc.projectId, profile)
  }
  // Mốc mới: cùng nội dung + seq, version sau khi khôi phục (lần gọi sau không khôi phục lại)
  doc.finalize_checkpoint = { ...(await finalizeCheckpoint(projectId, checkpoint.record_of_changes)), headings: checkpoint.headings }
  doc.markModified("finalize_checkpoint")
  await doc.save()
}

/** UC-61/UC-75 cho bước check: chạy lại phần còn thiếu của 1.11–1.12. */
export const resumeCheck = async (doc: IImportedDocument, userId: string, run: FinalizeRunOptions = {}): Promise<void> => {
  await run.guard?.()
  await runImportCheck(doc, userId, run.guard)
  // FLF-395: finalize dừng sau bản 0.1 (vd hết credit ở bước kiểm) ⇒ lần chạy tiếp mới tới chỗ tự lưu khung
  const v01 = await DocVersion.findOne({ projectId: doc.projectId, version: IMPORTED_DOC_VERSION }).select("file_ref").lean()
  if (v01?.file_ref) await proposeTemplateFromBaseline(String(doc.projectId), userId, v01.file_ref)
}

