/**
 * Chuẩn bị đổi mẫu (xuôi hoặc ngược) cho dự án đã có baseline: chọn mẫu đích → mapping → ghép mục → phân nhóm → quyết định của
 * BA → `ready`. Chưa đụng bản nháp / Spine / file nền (dựng file nền là bước sau, áp dụng là bước sau nữa). Phân nhóm không gọi AI.
 *
 * Ràng buộc: chỉ Lead / Analyst (route), mẫu phải thuộc đúng org của dự án (`findOne({ _id, orgId })`), dự án phải có baseline,
 * bản nháp không bị khoá chờ Lead duyệt, và mỗi dự án chỉ một lần đổi mẫu đang mở (index duy nhất từng phần).
 */
import { createHash } from "node:crypto"
import mongoose from "mongoose"
import { docFileStore } from "../doc-version/doc-file.store.js"
import { DocBlock } from "../import/doc-block.model.js"
import { OrgTemplate, OrgTemplateVersion, type IOrgTemplate, type IOrgTemplateVersion } from "../import/org-library.model.js"
import {
  analyzeTemplateFile,
  assertCanPublish,
  createDraftVersion,
  createProjectVersion,
  deleteFamily,
  discardProjectVersion,
  findFamily,
  findFamilyAny,
  findVersion,
  materializeLegacyVersion,
  publishVersion,
  type AnalyzedTemplate,
  type TemplateActor,
  type TemplateFile
} from "../import/org-template-versions.service.js"
import { headingStylesOfDocx, type HeadingStyle } from "../import/heading-styles.js"
import { parseDocument } from "../import/parse.service.js"
import { assignBlockSections } from "../import/profile-match.service.js"
import { isKnownSectionId, SECTION_CANDIDATES } from "../import/section-catalog.js"
import { TemplateProfile, type HeadingMapEntry, type ITemplateProfile } from "../import/template-profile.model.js"
import { foldText } from "../import/text-similarity.js"
import { documentLanguageOf, hasBaseFile, sourceLanguageOf } from "../project/document-language.js"
import { getProjectById } from "../project/project.service.js"
import type { IProject } from "../project/project.model.js"
import { assertDraftUnlocked } from "../spine/draft-lock.js"
import * as spineRepository from "../spine/spine.repository.js"
import { sectionsOfPath } from "../spine/section-registry.js"
import type { Spine } from "../spine/spine.types.js"
import { translationUnits } from "../translation/translation-units.js"
import { toUserLocale, type UserLocale } from "../../shared/i18n/locale.js"
import { ApiError } from "../../shared/utils/api-error.js"
import {
  classify,
  decidableItems,
  missingAfterMoves,
  readChoice,
  settleDecisions,
  tableShapesBySection,
  withSuggestedDecisions,
  RECORD_OF_CHANGES,
  type ClassifyInput,
  type MigrationGroups,
  type TableShape
} from "./classify.js"
import { sectionDataOf, spineFilled } from "./section-data.js"
import { recordColumnOfHeader } from "../import/legacy-record.js"
import { numberingOfHeadings, type HeadingNumbering } from "./numbering.js"
import { buildOutline, type OutlineEntry } from "./outline.js"
import { alignTargetHeadings } from "./build-base-file.js"
import { introducedByMigration, settleReverseGroups, withIntroducedUnpaired } from "./reverse-introduced.js"
import { loadStandardTemplate, STANDARD_TEMPLATE_NAME } from "./standard-template.js"
import { brokenLinks, revertability, type BrokenLink, type RevertBlockReason } from "./precheck.js"
import { editedSince, sectionKeyResolver, type EditedSection } from "./edited-since.js"
import { aiChoiceCounts, estimateMigrationCredits, loadMigrationUnitCosts, type MigrationCreditEstimate } from "./migration-credit.js"
import { openCrConflicts, openCrError } from "./open-cr-conflicts.js"
import {
  applyPairEdits,
  normalizeElementId,
  pairSections,
  PairEditError,
  type NewHeading,
  type OldHeading,
  type PairEdit,
  type PairOptions,
  type PairingResult
} from "./pair-sections.js"
import { changedPlacements, placementItemIds, reclaimChoices, revertPairs } from "./revert-placement.js"
import {
  TemplateMigration,
  stateUpdate,
  type ITemplateMigration,
  type MigrationAnalysis,
  type MigrationFrom,
  type MigrationState,
  type MigrationTo
} from "./template-migration.model.js"

export interface MigrationContext {
  projectId: string
  orgId: string
  actor: TemplateActor
}

export type StartInput =
  | { kind: "template"; template_id: string; version: number }
  /** FLF-466: đích là mẫu chuẩn FlintFlow (đổi sang và đổi ngược về). `language` bỏ trống ⇒ ngôn ngữ tài liệu hiện tại của dự án. */
  | { kind: "standard"; language?: UserLocale }
  | { kind: "file"; file: TemplateFile; publish_to_org: boolean; name?: string; template_id?: string }

export const MIGRATION_NOT_FOUND = () => new ApiError(404, "Không tìm thấy lần đổi mẫu này.", "TEMPLATE_MIGRATION_NOT_FOUND")
export const invalidState = (state: MigrationState, allowed: readonly MigrationState[]) =>
  new ApiError(409, `Lần đổi mẫu đang ở bước "${state}", không thực hiện được thao tác này.`, "TEMPLATE_MIGRATION_INVALID_STATE", { state, allowed })
/** Bước "Xem lại thay đổi": rà ghép và quyết định chung một màn — sửa cặp, ghi quyết định, sẵn sàng chạy được ở cả hai trạng thái. */
export const REVIEW_STATES: readonly MigrationState[] = ["mapping_review", "decisions"]
export const stale = (reason: string) => new ApiError(409, `${reason} Hãy huỷ và chuẩn bị lại lần đổi mẫu.`, "TEMPLATE_MIGRATION_STALE")

// ─── kiểm tra điều kiện bắt đầu ──────────────────────────────────

/** D5: chỉ đổi mẫu sau baseline; bản nháp đang chờ Lead duyệt thì khoá (UC-45). */
export const loadReadySpine = async (projectId: string): Promise<Spine> => {
  const spine = await spineRepository.get(projectId)
  if (!spine) throw new ApiError(404, "Không tìm thấy dữ liệu dự án.", "SPINE_NOT_FOUND")
  if (!spine.baselines.length) {
    throw new ApiError(409, "Chỉ đổi được mẫu sau khi tài liệu đã có baseline. Trước baseline, hãy tải lại file hoặc tạo lại dự án theo mẫu đúng.", "TEMPLATE_MIGRATION_NO_BASELINE")
  }
  assertDraftUnlocked(spine)
  return spine
}

const isDuplicateKey = (err: unknown): boolean => err instanceof mongoose.mongo.MongoServerError && err.code === 11000

// ─── dữ liệu hiện tại của dự án (phía "cũ") ─────────────────────

const levelOfNumber = (number: string): number => number.split(".").length

const numberOrder = (number: string): number[] => (number === "I" ? [0] : number.split(".").map(Number))
const compareNumbers = (a: number[], b: number[]): number => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? -1) !== (b[i] ?? -1)) return (a[i] ?? -1) - (b[i] ?? -1)
  return 0
}

/** Dự án chưa có layout (mẫu FPT sinh từ Spine): heading là các mục của mẫu FPT + mục riêng của Spine. */
const fptHeadings = (spine: Spine): OldHeading[] => {
  const framework = [...SECTION_CANDIDATES]
    .sort((a, b) => compareNumbers(numberOrder(a.number), numberOrder(b.number)))
    .map((c) => ({ key: c.id, heading_text: `${c.number} ${c.titles[0]}`, level: levelOfNumber(c.number), section_id: c.id }))
  const custom = spine.custom_sections.filter((c) => c.heading.trim()).map((c) => ({ key: `custom:${c.id}`, heading_text: c.heading, level: c.level, section_id: `custom:${c.id}` }))
  return [...framework, ...custom]
}

/** `key` duy nhất: `section_id` của layout (mỗi mục xuất hiện một lần); trùng thì thêm hậu tố. */
const uniqueKeys = <T extends { section_id: string }>(items: readonly T[]): (T & { key: string })[] => {
  const seen = new Map<string, number>()
  return items.map((i) => {
    const n = (seen.get(i.section_id) ?? 0) + 1
    seen.set(i.section_id, n)
    return { ...i, key: n === 1 ? i.section_id : `${i.section_id}#${n}` }
  })
}

const oldHeadingsOf = (profile: ITemplateProfile | null, spine: Spine): OldHeading[] => {
  if (!profile?.layout?.length) return fptHeadings(spine)
  const ordered = [...profile.layout].sort((a, b) => a.order - b.order)
  return uniqueKeys(ordered.map((l) => ({ heading_text: l.heading_text, level: l.level, section_id: l.section_id }))).map((l) => ({
    key: l.key,
    heading_text: l.heading_text,
    level: l.level,
    section_id: l.section_id
  }))
}

/** Tên + mã UC / tính năng / chức năng / màn của Spine: heading trùng ⇒ phần tử, đi theo mục cha. */
const elementOptions = (spine: Spine): PairOptions => {
  const named = [...spine.use_cases, ...spine.features, ...spine.functions, ...spine.screens]
  return {
    elementNames: new Set(named.map((e) => foldText(e.name)).filter(Boolean)),
    elementIds: new Set(named.map((e) => normalizeElementId(e.id)))
  }
}

export const sha256Of = (buffer: Buffer): string => createHash("sha256").update(buffer).digest("hex")

/**
 * Dự án đang theo mẫu chuẩn FlintFlow: chưa gắn mẫu org nào và (chưa có file nền riêng — mẫu FPT sinh từ Spine — hoặc lần đổi mẫu áp dụng gần nhất
 * có đích là mẫu chuẩn).
 */
const followsStandard = async (projectId: string, project: Pick<IProject, "template_ref">, profile: Pick<ITemplateProfile, "source_file_ref"> | null): Promise<boolean> => {
  if (project.template_ref) return false
  const latest = (await TemplateMigration.findOne({ projectId, state: "applied", applied_at: { $ne: null } }, { "to.standard": 1 }).sort({ applied_at: -1 }).lean()) as { to?: { standard?: boolean } } | null
  if (latest) return latest.to?.standard === true
  return !profile?.source_file_ref
}

/** Binding hiện tại của dự án — để biết đổi từ đâu và để bước sau biết dữ liệu có đổi giữa chừng không. */
export const currentBinding = async (project: IProject, profile: ITemplateProfile | null, spine: Spine): Promise<MigrationFrom> => {
  let sha = profile?.source_sha256 ?? null
  if (!sha && profile?.source_file_ref) {
    try {
      sha = sha256Of(await docFileStore().load(profile.source_file_ref))
    } catch (error) {
      // Không băm buffer rỗng: không đọc được file nền thì không có dấu để so, báo rõ thay vì ghim dấu rác
      console.error(`[TemplateMigration] không đọc được file nền của dự án ${String(project._id)}:`, error instanceof Error ? error.message : error)
      throw new ApiError(503, "Không đọc được file nền của dự án lúc này. Thử lại sau.", "TEMPLATE_MIGRATION_SOURCE_UNAVAILABLE")
    }
  }
  return {
    template_ref: project.template_ref ? { template_id: project.template_ref.template_id, version: project.template_ref.version } : null,
    standard: await followsStandard(String(project._id), project, profile),
    source_file_ref: profile?.source_file_ref ?? null,
    source_sha256: sha,
    doc_version: profile?.doc_version ?? null,
    language: sourceLanguageOf(project, profile?.language, profile),
    template_family: profile?.template_family ?? null,
    headings: oldHeadingsOf(profile, spine)
  }
}

// ─── bảng của hai phía ───────────────────────────────────────────

const oldTablesOf = async (projectId: string, profile: ITemplateProfile | null): Promise<Map<string, TableShape[]>> => {
  if (!profile?.doc_version) return new Map()
  const blocks = await DocBlock.find({ projectId, doc_version: profile.doc_version, kind: "table" }).select("block_id section_id rows").lean()
  const paths = new Map((profile.table_map ?? []).map((t) => [`${t.block_id}#${t.column_index}`, t.field_path]))
  return tableShapesBySection(blocks, paths)
}

/**
 * Bảng của mẫu đích theo mục: đọc lại file mẫu (cùng file ⇒ cùng `block_id` như lúc phân tích) và gán mục theo mapping đã rà
 * của bản. Không đọc được ⇒ bỏ qua so bảng và báo trong `warnings` (không lặng lẽ).
 */
const newTablesOf = async (buffer: Buffer, version: Pick<IOrgTemplateVersion, "headings" | "table_map">): Promise<{ tables: Map<string, TableShape[]>; warning: string | null; levels: number[] | null; preHeadingRecord: boolean; numbering: HeadingNumbering | null }> => {
  try {
    const { blocks } = await parseDocument(buffer)
    const fileHeadings = blocks.filter((b) => b.kind === "heading" && b.level !== null)
    // Bản chụp file import gốc (đổi ngược) còn heading con mà mapping đã gộp vào mục cha ⇒ khớp theo chữ, đủ mọi heading mới nhận
    const headingBlocks =
      fileHeadings.length === version.headings.length ? fileHeadings : alignTargetHeadings(fileHeadings, version.headings.map((h, i) => ({ key: `n${i}`, heading_text: h.heading_text })))
    if (!headingBlocks) return { tables: new Map(), levels: null, preHeadingRecord: false, numbering: null, warning: "Không đối chiếu được bảng của mẫu mới (số heading của file không khớp mapping), nên chưa phát hiện được bảng đổi cột." }
    const headingMap: HeadingMapEntry[] = headingBlocks.map((b, i) => ({
      block_id: b.block_id,
      heading_text: version.headings[i].heading_text,
      section_id: version.headings[i].section_id,
      confidence: 1,
      detected_by: "user",
      confirmed: true
    }))
    const sections = assignBlockSections(blocks, headingMap)
    const paths = new Map(version.table_map.map((t) => [`${t.block_id}#${t.column_index}`, t.field_path]))
    const tables = blocks.filter((b) => b.kind === "table").map((b) => ({ block_id: b.block_id, section_id: sections.get(b.block_id) ?? null, rows: b.rows }))
    // Bảng lịch sử sửa đổi đứng trước heading đầu (trang bìa của mẫu, không thuộc mục nào) — mẫu không có heading Record of Changes riêng
    const firstHeading = blocks.findIndex((b) => b.kind === "heading" && b.level !== null)
    const record = version.headings.some((h) => h.section_id === RECORD_OF_CHANGES)
      ? undefined
      : blocks.slice(0, Math.max(0, firstHeading)).find((b) => b.kind === "table" && (b.rows?.[0] ?? []).filter((h) => recordColumnOfHeader(h)).length >= 2)
    const withRecord = record ? tables.map((t) => (t.block_id === record.block_id ? { ...t, section_id: RECORD_OF_CHANGES } : t)) : tables
    return { tables: tableShapesBySection(withRecord, paths), warning: null, levels: headingBlocks.map((b) => b.level as number), preHeadingRecord: !!record, numbering: numberingOfBlocks(headingBlocks) }
  } catch (error) {
    console.error("[TemplateMigration] đọc bảng của mẫu đích lỗi:", error instanceof Error ? error.message : error)
    return { tables: new Map(), levels: null, preHeadingRecord: false, numbering: null, warning: "Không đọc được bảng của mẫu mới nên chưa phát hiện được bảng đổi cột." }
  }
}

/** Kiểu đánh số heading của mẫu: ≥ một nửa heading có nhãn số Word tự đánh ⇒ `auto`; không thì suy từ chữ heading. */
const numberingOfBlocks = (headings: readonly { text: string; number_label?: string | null }[]): HeadingNumbering =>
  headings.length && headings.filter((h) => h.number_label).length * 2 >= headings.length ? "auto" : numberingOfHeadings(headings.map((h) => ({ heading_text: h.text })))

/**
 * Dữ liệu Spine cho phân nhóm: tóm tắt từng mục cũ (chấm chỗ đặt) + mục mẫu đích in được từ Spine dù không có cặp. Mục mẫu mang id mà
 * tài liệu hiện tại đã có heading riêng thì không tính (dữ liệu đó đã in ở mục cũ ghép vào đâu đó — tính nữa sẽ in hai lần).
 */
const spineInputsOf = (spine: Spine, old: readonly OldHeading[], neu: readonly NewHeading[]): Pick<MigrationAnalysis, "old_data" | "new_filled"> => {
  const oldIds = new Set(old.map((o) => o.section_id))
  return {
    old_data: Object.fromEntries(old.filter((o) => o.heading_text.trim()).map((o) => [o.key, sectionDataOf(o.section_id, spine)])),
    new_filled: neu.filter((n) => !oldIds.has(n.section_id) && spineFilled(n.section_id, spine)).map((n) => n.key)
  }
}

/** Phần đầu vào của `classify` lưu trên `analysis` (bản ghi cũ thiếu ⇒ phân nhóm như trước). */
const classifyExtras = (analysis: MigrationAnalysis): Pick<ClassifyInput, "oldData" | "newFilled" | "preHeadingRecord"> => ({
  ...(analysis.old_data ? { oldData: new Map(Object.entries(analysis.old_data)) } : {}),
  ...(analysis.new_filled ? { newFilled: new Set(analysis.new_filled) } : {}),
  ...(analysis.pre_heading_record ? { preHeadingRecord: true } : {})
})

// ─── mẫu đích ────────────────────────────────────────────────────

const newHeadingsOf = (v: Pick<IOrgTemplateVersion, "headings">): NewHeading[] =>
  v.headings.map((h, i) => ({
    key: `n${i}`,
    heading_text: h.heading_text,
    section_id: h.section_id,
    ...(h.auto_confirmed ? { auto_confirmed: true } : {}),
    ...(h.auto_confirmed && h.alternatives?.length ? { alternatives: h.alternatives.map((a) => ({ section_id: a.section_id, score: a.score, matched_title: a.matched_title })) } : {}),
    ...(h.guidance ? { guidance: h.guidance } : {})
  }))

const toSideOf = (family: Pick<IOrgTemplate, "_id" | "name">, v: IOrgTemplateVersion): MigrationTo => ({
  standard: false,
  template_id: family._id as mongoose.Types.ObjectId,
  version: v.version,
  name: family.name,
  visibility: v.visibility,
  file_ref: v.file_ref,
  sha256: v.source_file.sha256,
  language: v.language,
  template_family: v.template_family ?? null,
  headings: newHeadingsOf(v)
})

/** Bản mẫu org chọn được: mọi bản đã đăng của họ mẫu thuộc org (kể cả cũ hơn), hoặc bản riêng của chính dự án này. */
const resolveOrgTarget = async (orgId: string, projectId: string, templateId: string, version: number): Promise<{ family: IOrgTemplate; version: IOrgTemplateVersion }> => {
  const family = await findFamilyAny(orgId, templateId)
  // Họ ẩn chỉ nhận khi là của chính dự án này
  if (family.project_id && String(family.project_id) !== projectId) throw new ApiError(404, "Không tìm thấy mẫu của tổ chức.", "ORG_TEMPLATE_NOT_FOUND")
  await materializeLegacyVersion(family)
  const v = await findVersion(orgId, templateId, version)
  const visible = v.status === "published" && (v.visibility === "org" || (v.visibility === "project" && String(v.project_id) === projectId))
  if (!visible) throw new ApiError(404, "Không tìm thấy bản này của mẫu.", "ORG_TEMPLATE_VERSION_NOT_FOUND")
  return { family, version: v }
}

/** File mẫu tải lên: Lead có thể đăng lên org (`publishVersion`), còn lại là bản riêng của dự án. Trả cả cách dọn khi bước sau lỗi. */
const persistUploadedTarget = async (
  ctx: MigrationContext,
  project: IProject,
  input: Extract<StartInput, { kind: "file" }>,
  analyzed: AnalyzedTemplate
): Promise<{ family: IOrgTemplate; version: IOrgTemplateVersion; rollback: () => Promise<void> }> => {
  const { orgId, actor } = ctx
  if (!input.publish_to_org) {
    const created = await createProjectVersion(orgId, ctx.projectId, project.name, actor, input.file, analyzed)
    return { ...created, rollback: () => discardProjectVersion(created.version) }
  }
  const existing = input.template_id ? await findFamily(orgId, input.template_id) : null
  const name = input.name?.trim() || input.file.originalname.replace(/\.docx$/i, "").slice(0, 120) || "Mẫu mới"
  const family = existing ?? (await OrgTemplate.create({ orgId, name, created_by: actor.userId, latest_version: 0 }))
  let draftRef: IOrgTemplateVersion | null = null
  try {
    const draft = await createDraftVersion(orgId, actor, family, input.file, analyzed)
    draftRef = draft
    await publishVersion(orgId, actor, String(family._id), draft.version)
    // Đã đăng lên thư viện là việc người dùng chủ động chọn — lần đổi mẫu lỗi sau đó không gỡ bản này
    return { family, version: (await findVersion(orgId, String(family._id), draft.version)), rollback: async () => undefined }
  } catch (err) {
    const log = (e: unknown) => console.error("[TemplateMigration] dọn mẫu vừa tạo sau lỗi thất bại:", e instanceof Error ? e.message : e)
    if (!existing) await deleteFamily(orgId, String(family._id)).catch(log)
    else if (draftRef) {
      // Bản nháp chưa đăng của họ có sẵn không được ở lại thư viện
      const dropped = await OrgTemplateVersion.findOneAndDelete({ _id: draftRef._id, status: "draft" }).catch((e: unknown) => (log(e), null))
      if (dropped) await docFileStore().remove(dropped.file_ref).catch(log)
    }
    throw err
  }
}

// ─── bắt đầu ─────────────────────────────────────────────────────

/** Đổi ngược (D15): đích chính là mẫu trước của lần đổi gần nhất đã áp dụng (cùng bản mẫu hoặc cùng file nguồn). */
const reverseTargetOf = async (projectId: string, to: MigrationTo): Promise<ITemplateMigration | null> => {
  const latest = await TemplateMigration.findOne({ projectId, state: "applied", applied_at: { $ne: null } }).sort({ applied_at: -1 })
  if (!latest) return null
  // Đích là mẫu chuẩn: mẫu trước của lần gần nhất là mẫu chuẩn (và lần đó không phải chính đổi sang mẫu chuẩn)
  if (to.standard) return latest.from.standard === true && !latest.to.standard ? latest : null
  const ref = latest.from.template_ref
  const sameRef = !!ref && String(ref.template_id) === String(to.template_id) && ref.version === to.version
  const sameFile = !!latest.from.source_sha256 && latest.from.source_sha256 === to.sha256
  return sameRef || sameFile ? latest : null
}

export const sameRef = (a: MigrationFrom["template_ref"], b: MigrationFrom["template_ref"]): boolean =>
  (!a && !b) || (!!a && !!b && String(a.template_id) === String(b.template_id) && a.version === b.version)

/** Mẫu chuẩn: "cùng mẫu" chỉ khi dự án đang theo mẫu chuẩn **và** ngôn ngữ tài liệu đã đúng ngôn ngữ đích (khác ngôn ngữ ⇒ vẫn đổi được). */
const sameAsCurrent = (from: MigrationFrom, to: MigrationTo, documentLanguage: UserLocale): boolean =>
  to.standard ? from.standard === true && toUserLocale(to.language) === documentLanguage : sameAsCurrentTemplate(from, to)

const sameAsCurrentTemplate = (from: MigrationFrom, to: MigrationTo): boolean =>
  (!!from.template_ref && String(from.template_ref.template_id) === String(to.template_id) && from.template_ref.version === to.version) || (!!from.source_sha256 && from.source_sha256 === to.sha256)

const toRecord = (m: ReadonlyMap<string, TableShape[]>): Record<string, TableShape[]> => Object.fromEntries(m)
const toMap = (r: Record<string, TableShape[]>): Map<string, TableShape[]> => new Map(Object.entries(r))

interface Prepared {
  /** Mẫu đích kèm cấp heading đọc từ file (để nhận heading ví dụ lồng dưới mục chứa phần tử). */
  to: MigrationTo
  pairing: PairingResult
  analysis: MigrationAnalysis
  groups: MigrationGroups
  warnings: string[]
  direction: "forward" | "reverse"
  reverse_of: mongoose.Types.ObjectId | null
}

/**
 * Đổi ngược có bản chụp file nền của lần đổi mẫu trước: đích thật là **chính bản chụp đó** (đúng file + heading + bảng của nó),
 * không phải file sạch của mẫu — bước dựng chép lại nguyên khối từ bản chụp. Không đọc được bản chụp ⇒ dùng mẫu đã chọn.
 */
const snapshotTarget = async (previous: ITemplateMigration | null, to: MigrationTo, buffer: Buffer, version: Pick<IOrgTemplateVersion, "headings" | "table_map">): Promise<{ to: MigrationTo; buffer: Buffer; version: Pick<IOrgTemplateVersion, "headings" | "table_map"> }> => {
  const ref = previous?.snapshot?.source_file_ref
  if (!previous || !ref) return { to, buffer, version }
  try {
    const snapBuffer = await docFileStore().load(ref)
    const headings = previous.from.headings.filter((h) => h.heading_text.trim()).map((h) => ({ heading_text: h.heading_text, section_id: h.section_id }))
    const table_map = ((previous.snapshot?.profile?.table_map as IOrgTemplateVersion["table_map"] | undefined) ?? []).map((t) => ({ block_id: t.block_id, column_index: t.column_index, header: t.header, field_path: t.field_path }))
    return {
      to: { ...to, file_ref: ref, sha256: previous.from.source_sha256 ?? to.sha256, headings: headings.map((h, i) => ({ key: `n${i}`, ...h })) },
      buffer: snapBuffer,
      version: { headings, table_map }
    }
  } catch (error) {
    console.error("[TemplateMigration] không đọc được bản chụp file nền của lần đổi mẫu trước, dùng file mẫu đã chọn:", error instanceof Error ? error.message : error)
    return { to, buffer, version }
  }
}

const prepare = async (projectId: string, spine: Spine, profile: ITemplateProfile | null, from: MigrationFrom, target: MigrationTo, targetBuffer: Buffer, targetVersion: Pick<IOrgTemplateVersion, "headings" | "table_map">): Promise<Prepared> => {
  const previous = await reverseTargetOf(projectId, target)
  const { to, buffer, version } = await snapshotTarget(previous, target, targetBuffer, targetVersion)
  const [oldTables, newSide, headingStyles] = await Promise.all([oldTablesOf(projectId, profile), newTablesOf(buffer, version), headingStylesOfDocx(buffer)])
  const neu = newSide.levels ? to.headings.map((h, i) => ({ ...h, level: newSide.levels![i] })) : to.headings
  let pairing = pairSections(from.headings, neu, elementOptions(spine))
  let edited: EditedSection[] | null = null
  let introduced = new Set<string>()
  const warnings = newSide.warning ? [newSide.warning] : []
  if (previous?.applied_at) {
    const result = await editedSince(projectId, previous.applied_at, sectionKeyResolver(from.headings, pairing.followers))
    edited = result.sections
    if (result.unattributed) warnings.push(`${result.unattributed} thay đổi sau lần đổi mẫu trước không gắn được vào mục nào của tài liệu - kiểm tra lại khi áp dụng.`)
    // Mục do chính lần đổi mẫu đang đảo thêm vào (BA chưa sửa): ghép lại không có chúng, rồi bỏ khỏi tài liệu cũ
    introduced = introducedByMigration(await spineRepository.listChanges(projectId), String(previous._id), from.headings, new Set(edited.map((e) => e.key)))
    if (introduced.size) pairing = withIntroducedUnpaired(pairSections(from.headings.filter((h) => !introduced.has(h.key)), neu, elementOptions(spine)), introduced, from.headings)
  }
  const analysis: MigrationAnalysis = { old_tables: toRecord(oldTables), new_tables: toRecord(newSide.tables), edited, ...spineInputsOf(spine, from.headings, neu), ...(newSide.preHeadingRecord ? { pre_heading_record: true } : {}), ...(newSide.numbering ? { target_numbering: newSide.numbering } : {}) }
  const classified = classify({ old: from.headings, neu, pairing, oldTables, newTables: newSide.tables, edited, ...classifyExtras(analysis) })
  const groups = previous ? settleReverseGroups(classified, introduced, previous.to.headings, new Set((edited ?? []).map((e) => e.key))) : classified
  return { to: { ...to, headings: neu, ...(headingStyles.length ? { heading_styles: headingStyles } : {}) }, pairing, analysis, groups, warnings, direction: previous ? "reverse" : "forward", reverse_of: previous ? (previous._id as mongoose.Types.ObjectId) : null }
}

/**
 * Dự án có file nền (FLF-466, `hasBaseFile`): chữ trong Spine là của khách ⇒ đổi mẫu khác ngôn ngữ dịch đè vào Spine. Dự án tạo SRS / chuyển từ FPT chưa áp
 * mẫu nào (Spine tiếng Anh, lớp bản dịch lo phần in) chỉ đổi ngôn ngữ tài liệu.
 */
export const keepsCustomerText = (
  project: Pick<IProject, "mode" | "converted_from" | "template_ref">,
  profile?: Pick<ITemplateProfile, "source_file_ref" | "migrated_base_at"> | null
): boolean => hasBaseFile(project, profile)

export const startMigration = async (ctx: MigrationContext, input: StartInput): Promise<MigrationDto> => {
  const project = await getProjectById(ctx.projectId, ctx.orgId)
  const spine = await loadReadySpine(ctx.projectId)
  const open = await TemplateMigration.findOne({ projectId: ctx.projectId, open: true }).select("_id state").lean()
  if (open) throw new ApiError(409, "Dự án đang có một lần đổi mẫu chưa xong. Hoàn tất hoặc huỷ lần đó trước.", "TEMPLATE_MIGRATION_OPEN", { migration_id: String(open._id), state: open.state })

  const profile = await TemplateProfile.findOne({ projectId: ctx.projectId })
  const from = await currentBinding(project, profile, spine)

  let family: IOrgTemplate | null = null
  let version: IOrgTemplateVersion | null = null
  let rollback: () => Promise<void> = async () => undefined
  const documentLanguage = documentLanguageOf(project, profile?.language)
  if (input.kind === "standard") {
    // Không có họ mẫu: file + mapping của mẫu chuẩn theo ngôn ngữ đích dựng sẵn
  } else if (input.kind === "template") {
    ;({ family, version } = await resolveOrgTarget(ctx.orgId, ctx.projectId, input.template_id, input.version))
  } else {
    // Lead mới đăng được lên thư viện: chặn trước khi đọc / lưu file
    if (input.publish_to_org) assertCanPublish(ctx.actor)
    const analyzed = await analyzeTemplateFile(input.file.buffer)
    if (from.source_sha256 && from.source_sha256 === sha256Of(input.file.buffer)) {
      throw new ApiError(409, "File này chính là mẫu dự án đang theo.", "TEMPLATE_MIGRATION_SAME_TEMPLATE")
    }
    ;({ family, version, rollback } = await persistUploadedTarget(ctx, project, input, analyzed))
  }

  try {
    const standard = input.kind === "standard" ? await loadStandardTemplate(input.language ?? documentLanguage) : null
    const to: MigrationTo = standard
      ? {
          standard: true,
          template_id: null,
          version: 0,
          name: STANDARD_TEMPLATE_NAME,
          visibility: "org",
          file_ref: standard.file_ref,
          sha256: standard.sha256,
          language: standard.language,
          template_family: standard.analyzed.template_family,
          headings: standard.headings
        }
      : toSideOf(family!, version!)
    if (sameAsCurrent(from, to, documentLanguage)) throw new ApiError(409, "Dự án đang theo đúng mẫu này.", "TEMPLATE_MIGRATION_SAME_TEMPLATE")
    const buffer = standard ? await docFileStore().load(standard.file_ref) : input.kind === "file" ? input.file.buffer : await docFileStore().load(version!.file_ref)
    const prepared = await prepare(ctx.projectId, spine, profile, from, to, buffer, standard ? { headings: standard.analyzed.headings, table_map: standard.analyzed.table_map } : version!)
    const head = await spineRepository.versionHead(ctx.projectId)
    const translateTo = toUserLocale(to.language)
    if (!translateTo) prepared.warnings.push("Không xác định được ngôn ngữ của mẫu mới nên chưa tính việc dịch - kiểm tra lại ngôn ngữ trước khi áp dụng.")
    const doc = await TemplateMigration.create({
      projectId: ctx.projectId,
      orgId: ctx.orgId,
      state: "mapping_review",
      open: true,
      direction: prepared.direction,
      reverse_of: prepared.reverse_of,
      from,
      to: prepared.to,
      pairing: prepared.pairing,
      pairing_initial: prepared.pairing,
      analysis: prepared.analysis,
      groups: prepared.groups,
      decisions: [],
      // D9: chỉ dự án có file của khách (import) mới dịch đè Spine. Dự án tạo SRS (mode 2) / chuyển từ FPT: Spine luôn tiếng Anh, lớp bản dịch
      // ngoài Spine lo phần in ⇒ đổi mẫu khác ngôn ngữ chỉ đổi ngôn ngữ tài liệu (không dịch Spine, không credit)
      needs_translation: !!translateTo && translateTo !== from.language && keepsCustomerText(project, profile),
      language_switch_only: !!translateTo && translateTo !== from.language && !keepsCustomerText(project, profile),
      warnings: prepared.warnings,
      base_spine_version: spine.spine_version,
      base_content_seq: head?.content_seq ?? 0,
      created_by: ctx.actor.userId
    })
    return await toDto(doc, spine)
  } catch (err) {
    await rollback().catch((e: unknown) => console.error("[TemplateMigration] dọn bản mẫu riêng sau lỗi thất bại:", e instanceof Error ? e.message : e))
    if (isDuplicateKey(err)) throw new ApiError(409, "Dự án vừa có một lần đổi mẫu khác được mở.", "TEMPLATE_MIGRATION_OPEN")
    throw err
  }
}

// ─── đọc ─────────────────────────────────────────────────────────

export const load = async (ctx: Pick<MigrationContext, "projectId" | "orgId">, id: string): Promise<ITemplateMigration> => {
  await getProjectById(ctx.projectId, ctx.orgId)
  const doc = mongoose.isValidObjectId(id) ? await TemplateMigration.findOne({ _id: id, projectId: ctx.projectId, orgId: ctx.orgId }) : null
  if (!doc) throw MIGRATION_NOT_FOUND()
  return doc
}

const effectiveChoice = (doc: Pick<ITemplateMigration, "decisions" | "groups">, id: string): string | null => {
  const stored = doc.decisions.find((d) => d.id === id)?.choice
  return stored !== undefined ? readChoice(doc.groups, id, stored) : (decidableItems(doc.groups).get(id)?.default ?? null)
}

const estimateOf = async (doc: ITemplateMigration, spine: Spine | null): Promise<MigrationCreditEstimate> => {
  let chars = 0
  if (doc.needs_translation) {
    // Đổi ngược chỉ dịch mục đã sửa mà BA giữ; đổi xuôi dịch cả tài liệu
    chars =
      doc.direction === "reverse"
        ? doc.groups.edited_since.filter((e) => effectiveChoice(doc, e.id) === "keep").reduce((n, e) => n + e.chars, 0)
        : spine
          ? translationUnits(spine).reduce((n, u) => n + JSON.stringify(u.value).length, 0)
          : 0
  }
  return estimateMigrationCredits({ translation_chars: chars, ...aiChoiceCounts(doc.groups, doc.decisions) }, await loadMigrationUnitCosts())
}

/** Mẫu trước của lần đổi mẫu đã áp dụng — đích của "Quay về mẫu trước" (mẫu org hoặc bản riêng đăng ký cho file nền cũ khi dự án từng theo mẫu tự do / FPT). */
export interface PreviousTemplate {
  template_id: string
  version: number
  name: string
  visibility: "org" | "project"
}

export interface MigrationDto {
  id: string
  project_id: string
  state: MigrationState
  direction: "forward" | "reverse"
  reverse_of: string | null
  from: { template_ref: { template_id: string; version: number } | null; language: string; template_family: string | null; standard: boolean; headings: OldHeading[] }
  /** `standard = true` (mẫu chuẩn FlintFlow) ⇒ `template_id = null`. */
  to: { standard: boolean; template_id: string | null; version: number; name: string; visibility: "org" | "project"; language: string; template_family: string | null; headings: NewHeading[]; /** Style heading cấp 1–3 của mẫu đích; bản ghi cũ không có. */ heading_styles?: HeadingStyle[] }
  pairing: PairingResult
  groups: MigrationGroups
  decisions: { id: string; choice: string }[]
  /** Mục bắt buộc chọn mà chưa có quyết định — phải rỗng mới `ready` được. */
  undecided: string[]
  /** Mục cũ (old_key) BA đã đổi chỗ so với gợi ý ban đầu — chỉ các mục này "trả về gợi ý ban đầu" được (`POST …/placements/revert`). */
  placement_changed: string[]
  language: { source: string; target: string; needs_translation: boolean; /** Chỉ đổi ngôn ngữ tài liệu (dự án mode 2 / chuyển từ FPT): không dịch Spine, không credit. */ switches_document_language: boolean }
  /** D9 (FLF-471): đơn vị dịch không ra chữ hợp lệ dù đã thử lại — tài liệu giữ chữ gốc ở đúng các mục này. `null` = chưa áp dụng / không cần dịch. */
  translation_summary: { translated: number; untranslated: number; sections: { section_id: string; title: string }[] } | null
  credit_estimate: MigrationCreditEstimate
  warnings: string[]
  /** Đổi ngược: liên kết sẽ gãy nếu áp dụng ngay (chạy khô như bước áp dụng) — hiện trước khi bấm Áp dụng; rỗng = ổn. */
  broken_links: BrokenLink[]
  /** Dàn tiêu đề của tài liệu sau khi đổi (bước Áp dụng), theo thứ tự mẫu đích. */
  outline: OutlineEntry[]
  /** Lần đổi mẫu đã áp dụng: hoàn tác được không (cùng luật với `revert`); `null` khi chưa áp dụng. */
  revertable: boolean | null
  revert_blocked_reason: RevertBlockReason | null
  previous_template: PreviousTemplate | null
  /** FLF-466: mẫu trước là mẫu chuẩn FlintFlow ("Quay về mẫu trước" ⇒ bắt đầu với `{ kind: "standard" }`). */
  previous_standard: boolean
  prepared_spine_version: number | null
  prepared_source_sha256: string | null
  applied_at: string | null
  created_by: string
  created_at: string
  updated_at: string
}

/** D9 (FLF-471): mục nào còn chữ gốc chưa dịch — `untranslated_keys` là path Spine, quy về mục khung qua `sectionKeyResolver`. */
const translationSummaryOf = (doc: ITemplateMigration, spine: Spine | null): MigrationDto["translation_summary"] => {
  if (!doc.translated || !spine) return null
  const resolve = sectionKeyResolver(doc.from.headings, doc.pairing.followers)
  const titleOf = new Map(doc.from.headings.map((h) => [h.key, h.heading_text]))
  const sectionIds = new Set<string>()
  for (const key of doc.untranslated_keys ?? []) {
    for (const owner of sectionsOfPath(spine, key).owner) {
      const resolved = resolve(owner)
      if (resolved) sectionIds.add(resolved)
    }
  }
  const sections = [...sectionIds].map((id) => ({ section_id: id, title: titleOf.get(id) ?? id })).filter((s) => s.title.trim() !== "")
  return { translated: doc.translated_units.length, untranslated: (doc.untranslated_keys ?? []).length, sections }
}

const revertFields = async (doc: ITemplateMigration): Promise<{ revertable: boolean | null; revert_blocked_reason: RevertBlockReason | null }> => {
  if (doc.state !== "applied") return { revertable: null, revert_blocked_reason: null }
  const r = await revertability(doc)
  return { revertable: r.revertable, revert_blocked_reason: r.reason }
}

/** FLF-466: mẫu trước của lần đổi mẫu này là mẫu chuẩn FlintFlow ⇒ "Quay về mẫu trước" bắt đầu với `{ kind: "standard" }`. */
export const previousIsStandard = (doc: Pick<ITemplateMigration, "state" | "from">): boolean => (doc.state === "applied" || doc.state === "reverting") && doc.from.standard === true

export const previousTemplateOf = async (doc: Pick<ITemplateMigration, "state" | "from" | "snapshot" | "orgId">): Promise<PreviousTemplate | null> => {
  if (doc.state !== "applied" && doc.state !== "reverting") return null
  const ref = doc.from.template_ref ?? doc.snapshot?.registered_ref ?? null
  if (!ref) return null
  const [family, version] = await Promise.all([OrgTemplate.findOne({ _id: ref.template_id, orgId: doc.orgId }, { name: 1 }).lean(), OrgTemplateVersion.findOne({ template_id: ref.template_id, version: ref.version }, { visibility: 1 }).lean()])
  if (!family || !version) return null
  return { template_id: String(ref.template_id), version: ref.version, name: family.name, visibility: version.visibility }
}

export const toDto = async (doc: ITemplateMigration, spineHint?: Spine | null): Promise<MigrationDto> => {
  const spine = doc.needs_translation && doc.direction === "forward" ? (spineHint ?? (await spineRepository.get(String(doc.projectId)))) : null
  // Mục không in ra cần tóm tắt nội dung từ Spine
  const outlineSpine = doc.groups.extra.length || doc.groups.conflict.length ? (spine ?? spineHint ?? (await spineRepository.get(String(doc.projectId)))) : null
  return {
    id: String(doc._id),
    project_id: String(doc.projectId),
    state: doc.state,
    direction: doc.direction,
    reverse_of: doc.reverse_of ? String(doc.reverse_of) : null,
    from: {
      template_ref: doc.from.template_ref ? { template_id: String(doc.from.template_ref.template_id), version: doc.from.template_ref.version } : null,
      language: doc.from.language,
      template_family: doc.from.template_family,
      standard: doc.from.standard === true,
      headings: doc.from.headings
    },
    to: {
      standard: doc.to.standard === true,
      template_id: doc.to.template_id ? String(doc.to.template_id) : null,
      version: doc.to.version,
      name: doc.to.name,
      visibility: doc.to.visibility,
      language: doc.to.language,
      template_family: doc.to.template_family,
      headings: doc.to.headings,
      ...(doc.to.heading_styles?.length ? { heading_styles: doc.to.heading_styles } : {})
    },
    pairing: doc.pairing,
    // Mục nhận nội dung "chuyển vào" không còn là mục phải viết (nhóm lưu trên migration là kết quả lúc ghép, chưa theo quyết định)
    groups: missingAfterMoves(doc.groups, doc.decisions),
    decisions: doc.decisions.map((d) => ({ id: d.id, choice: readChoice(doc.groups, d.id, d.choice) })),
    undecided: settleDecisions(doc.groups, doc.decisions).undecided,
    placement_changed: changedPlacements(doc.pairing_initial ?? doc.pairing, doc.pairing, doc.groups, doc.decisions),
    language: { source: doc.from.language, target: toUserLocale(doc.to.language) ?? "en", needs_translation: doc.needs_translation, switches_document_language: doc.language_switch_only },
    translation_summary: translationSummaryOf(doc, spine),
    credit_estimate: await estimateOf(doc, spine),
    warnings: doc.warnings,
    broken_links: await brokenLinks(doc),
    outline: buildOutline({ old: doc.from.headings, neu: doc.to.headings, pairing: doc.pairing, groups: doc.groups, decisions: doc.decisions, spine: outlineSpine, targetIsSnapshot: doc.direction === "reverse" && !!doc.reverse_of, direction: doc.direction, needsTranslation: doc.needs_translation, ...(doc.analysis?.target_numbering ? { numbering: doc.analysis.target_numbering } : {}) }),
    ...(await revertFields(doc)),
    previous_template: await previousTemplateOf(doc),
    previous_standard: previousIsStandard(doc),
    prepared_spine_version: doc.prepared_spine_version,
    prepared_source_sha256: doc.prepared_source_sha256,
    applied_at: doc.applied_at ? doc.applied_at.toISOString() : null,
    created_by: String(doc.created_by),
    created_at: doc.createdAt.toISOString(),
    updated_at: doc.updatedAt.toISOString()
  }
}

export interface MigrationSummary {
  id: string
  state: MigrationState
  direction: "forward" | "reverse"
  /** Chỉ lần đổi mẫu đã áp dụng mới nhất: hoàn tác được không + mẫu trước để "Quay về mẫu trước". */
  revertable: boolean | null
  revert_blocked_reason: RevertBlockReason | null
  previous_template: PreviousTemplate | null
  /** FLF-466: mẫu trước là mẫu chuẩn FlintFlow (chỉ lần đổi mẫu đã áp dụng mới nhất). */
  previous_standard: boolean
  to: { template_id: string | null; standard: boolean; version: number; name: string }
  created_at: string
  applied_at: string | null
}

export const listMigrations = async (ctx: Pick<MigrationContext, "projectId" | "orgId">): Promise<MigrationSummary[]> => {
  await getProjectById(ctx.projectId, ctx.orgId)
  const docs = await TemplateMigration.find({ projectId: ctx.projectId, orgId: ctx.orgId }).select("state direction to.template_id to.standard to.version to.name createdAt applied_at projectId orgId from snapshot.registered_ref").sort({ createdAt: -1 }).limit(20)
  const latestApplied = docs.filter((d) => d.state === "applied").sort((a, b) => (b.applied_at?.getTime() ?? 0) - (a.applied_at?.getTime() ?? 0))[0]
  const latest = latestApplied ? { fields: await revertFields(latestApplied), previous: await previousTemplateOf(latestApplied) } : null
  return docs.map((d) => ({
    id: String(d._id),
    state: d.state,
    direction: d.direction,
    revertable: d === latestApplied && latest ? latest.fields.revertable : null,
    revert_blocked_reason: d === latestApplied && latest ? latest.fields.revert_blocked_reason : null,
    previous_template: d === latestApplied && latest ? latest.previous : null,
    previous_standard: d === latestApplied && previousIsStandard(d),
    to: { template_id: d.to.template_id ? String(d.to.template_id) : null, standard: d.to.standard === true, version: d.to.version, name: d.to.name },
    created_at: d.createdAt.toISOString(),
    applied_at: d.applied_at ? d.applied_at.toISOString() : null
  }))
}

export const getMigration = async (ctx: Pick<MigrationContext, "projectId" | "orgId">, id: string): Promise<MigrationDto> => toDto(await load(ctx, id))

// ─── sửa cặp / quyết định ────────────────────────────────────────

/** Chuyển trạng thái nguyên tử: chỉ khi đang ở một trong `from` (hai người thao tác cùng lúc không đạp nhau). */
export const transition = async (
  ctx: Pick<MigrationContext, "projectId" | "orgId">,
  id: string,
  from: readonly MigrationState[],
  next: MigrationState,
  fields: Record<string, unknown> = {},
  /** Chỉ chuyển nếu bản ghi chưa đổi kể từ lúc đọc (kiểm điều kiện trên đúng dữ liệu đã đọc). */
  expectUpdatedAt?: Date
): Promise<ITemplateMigration> => {
  const doc = await TemplateMigration.findOneAndUpdate(
    { _id: id, projectId: ctx.projectId, orgId: ctx.orgId, state: { $in: from }, ...(expectUpdatedAt ? { updatedAt: expectUpdatedAt } : {}) },
    { $set: stateUpdate(next, fields) },
    { returnDocument: "after" }
  )
  if (doc) return doc
  const current = await load(ctx, id)
  throw invalidState(current.state, from)
}

const badRequest = (message: string, field: string, ids?: string[]) => new ApiError(400, message, "VALIDATION_ERROR", { field, ...(ids ? { ids } : {}) })

/** BA sửa cặp: id phải thuộc `pairing` đã lưu, mẫu đích phải thuộc mẫu của lần này. Phân nhóm lại (không AI); quyết định còn hợp lệ được giữ. */
export const patchPairs = async (ctx: MigrationContext, id: string, edits: readonly PairEdit[]): Promise<MigrationDto> => {
  const doc = await load(ctx, id)
  if (doc.state !== "mapping_review" && doc.state !== "decisions") throw invalidState(doc.state, ["mapping_review", "decisions"])
  let pairing: PairingResult
  try {
    pairing = applyPairEdits(doc.pairing, doc.to.headings, edits)
  } catch (err) {
    if (err instanceof PairEditError) throw badRequest(err.message, "pairs", edits.map((e) => e.old_key))
    throw err
  }
  return savePairing(doc, pairing, new Set())
}

/**
 * Trả các mục cũ về chỗ hệ thống gợi ý lúc chuẩn bị: cặp / mục bị tách của `pairing_initial` (mục mẫu mới đã có mục khác thì không giành
 * lại), bỏ quyết định đặt chỗ của chúng (dòng đoán lại thành chưa chắc). Bản ghi cũ không có `pairing_initial` ⇒ chỉ bỏ quyết định.
 */
export const revertPlacements = async (ctx: MigrationContext, id: string, oldKeys: readonly string[]): Promise<MigrationDto> => {
  const doc = await load(ctx, id)
  if (!REVIEW_STATES.includes(doc.state)) throw invalidState(doc.state, REVIEW_STATES)
  const known = new Set(doc.pairing.pairs.map((p) => p.old_key))
  const unknown = oldKeys.filter((k) => !known.has(k))
  if (unknown.length) throw badRequest("Có mục không thuộc danh sách ghép của lần đổi mẫu này.", "old_keys", unknown)
  const keys = new Set(oldKeys)
  const initial = doc.pairing_initial ?? doc.pairing
  const pairing = revertPairs(doc.pairing, initial, keys)
  return savePairing(doc, pairing, keys, { choices: reclaimChoices(initial, pairing, keys), by: new mongoose.Types.ObjectId(ctx.actor.userId) })
}

/**
 * Ghi cặp mới + phân nhóm lại (không AI); quyết định còn hợp lệ được giữ, trừ quyết định đặt chỗ của `clearFor`. `seed`: quyết định đặt sẵn
 * theo mục cũ (old_key ⇒ lựa chọn), chỉ khi lựa chọn có trong nhóm mới. Về `mapping_review`.
 */
const savePairing = async (
  doc: ITemplateMigration,
  pairing: PairingResult,
  clearFor: ReadonlySet<string>,
  seed?: { choices: ReadonlyMap<string, string>; by: mongoose.Types.ObjectId }
): Promise<MigrationDto> => {
  const groups = classify({
    old: doc.from.headings,
    neu: doc.to.headings,
    pairing,
    oldTables: toMap(doc.analysis.old_tables),
    newTables: toMap(doc.analysis.new_tables),
    edited: doc.analysis.edited,
    ...classifyExtras(doc.analysis)
  })
  const cleared = new Set([...placementItemIds(doc.groups, clearFor), ...placementItemIds(groups, clearFor)])
  const kept = doc.decisions.filter((d) => !cleared.has(d.id))
  if (seed?.choices.size) {
    const now = new Date()
    for (const e of groups.extra) {
      const choice = seed.choices.get(e.old_key)
      if (choice && e.choices.includes(choice)) kept.push({ id: e.id, choice, at: now, by: seed.by })
    }
  }
  const decisions = settleDecisions(groups, kept).decisions.map((d) => ({ id: d.id, choice: d.choice, at: d.at, by: d.by }))
  const updated = await TemplateMigration.findOneAndUpdate(
    { _id: doc._id, state: { $in: ["mapping_review", "decisions"] }, updatedAt: doc.updatedAt },
    { $set: stateUpdate("mapping_review", { pairing, groups, decisions, resolved_items: [] }) },
    { returnDocument: "after" }
  )
  if (!updated) throw new ApiError(409, "Lần đổi mẫu vừa được người khác cập nhật. Tải lại rồi thử lại.", "TEMPLATE_MIGRATION_CONFLICT")
  return toDto(updated)
}

/**
 * BA sửa mapping heading → mục của **file mẫu tải lên** (bản riêng của dự án) lúc `mapping_review`: mapping tự nhận có thể sai, mà mẫu org đã được Lead rà
 * lúc đăng nên không sửa ở đây. `section_id` phải là mục của FlintFlow (`isKnownSectionId`) hoặc `unmapped`. Ghi lại cả bản mẫu riêng (dự án dùng lại
 * đúng mapping đã sửa) rồi ghép lại + phân nhóm lại; quyết định còn hợp lệ được giữ.
 */
export const patchMapping = async (ctx: MigrationContext, id: string, edits: readonly { key: string; section_id: string }[]): Promise<MigrationDto> => {
  const doc = await load(ctx, id)
  if (doc.state !== "mapping_review") throw invalidState(doc.state, ["mapping_review"])
  if (doc.direction !== "forward" || doc.to.visibility !== "project") {
    throw new ApiError(409, "Chỉ sửa được mapping của file mẫu bạn vừa tải lên. Mẫu của tổ chức đã được Lead rà khi đăng bản.", "TEMPLATE_MIGRATION_MAPPING_LOCKED")
  }
  const keys = new Set(doc.to.headings.map((h) => h.key))
  const unknownKeys = edits.filter((e) => !keys.has(e.key)).map((e) => e.key)
  if (unknownKeys.length) throw badRequest("Có heading không thuộc file mẫu này.", "edits", unknownKeys)
  const badSections = edits.filter((e) => e.section_id !== "unmapped" && !isKnownSectionId(e.section_id)).map((e) => e.key)
  if (badSections.length) throw badRequest("Có mục không thuộc danh mục mục của FlintFlow.", "edits", badSections)

  const next = new Map(edits.map((e) => [e.key, e.section_id]))
  // Mọi edit (kể cả giữ nguyên mục — "Duyệt") là BA đã xác nhận: bỏ cờ chưa chắc và gợi ý thay thế của heading đó
  const headings = doc.to.headings.map((h) => {
    if (!next.has(h.key)) return h
    const { auto_confirmed: _auto, alternatives: _alts, ...rest } = h
    return { ...rest, section_id: next.get(h.key)! }
  })
  const version = await findVersion(ctx.orgId, String(doc.to.template_id), doc.to.version)
  const [project, spine, profile] = await Promise.all([getProjectById(ctx.projectId, ctx.orgId), loadReadySpine(ctx.projectId), TemplateProfile.findOne({ projectId: ctx.projectId })])
  const from = await currentBinding(project, profile, spine)
  const buffer = await docFileStore().load(doc.to.file_ref)
  const mapped = {
    ...version.toObject(),
    headings: headings.map((h) => ({
      heading_text: h.heading_text,
      section_id: h.section_id,
      ...(h.auto_confirmed ? { auto_confirmed: true } : {}),
      ...(h.alternatives?.length ? { alternatives: h.alternatives } : {}),
      ...(h.guidance ? { guidance: h.guidance } : {})
    }))
  } as IOrgTemplateVersion
  const prepared = await prepare(ctx.projectId, spine, profile, from, { ...doc.toObject().to, headings }, buffer, mapped)
  const decisions = settleDecisions(prepared.groups, doc.decisions).decisions.map((d) => ({ id: d.id, choice: d.choice, at: d.at, by: d.by }))
  const updated = await TemplateMigration.findOneAndUpdate(
    { _id: doc._id, state: "mapping_review", updatedAt: doc.updatedAt },
    { $set: { to: prepared.to, pairing: prepared.pairing, pairing_initial: prepared.pairing, analysis: prepared.analysis, groups: prepared.groups, warnings: prepared.warnings, decisions, resolved_items: [] } },
    { returnDocument: "after" }
  )
  if (!updated) throw new ApiError(409, "Lần đổi mẫu vừa được người khác cập nhật. Tải lại rồi thử lại.", "TEMPLATE_MIGRATION_CONFLICT")
  // Bản riêng của dự án nhớ mapping đã sửa (mẫu org thì không bao giờ vào nhánh này)
  await OrgTemplateVersion.updateOne({ _id: version._id, visibility: "project" }, { $set: { headings: mapped.headings } })
  return toDto(updated)
}

export const confirmMapping = async (ctx: MigrationContext, id: string): Promise<MigrationDto> => {
  await load(ctx, id)
  return toDto(await transition(ctx, id, ["mapping_review"], "decisions"))
}

export type BatchAction = "keep_all" | "discard_all"

/**
 * Ghi quyết định. Mọi `id` phải là mục nhận quyết định của chính lần đổi mẫu này (extra / conflict / đã sửa sau lần đổi mẫu) và
 * `choice` phải thuộc lựa chọn của đúng mục đó; sai ⇒ 400, không ghi gì. `batch` (chỉ đổi ngược) đặt cùng lúc cho mọi mục đã sửa.
 */
export const patchDecisions = async (ctx: MigrationContext, id: string, input: { decisions: { id: string; choice: string }[]; batch?: BatchAction }): Promise<MigrationDto> => {
  const doc = await load(ctx, id)
  // Ghép cặp và quyết định chung một màn: quyết định ghi được ngay ở bước rà ghép (không đổi trạng thái)
  if (!REVIEW_STATES.includes(doc.state)) throw invalidState(doc.state, REVIEW_STATES)
  const items = decidableItems(doc.groups)
  const unknown = input.decisions.filter((d) => !items.has(d.id)).map((d) => d.id)
  if (unknown.length) throw badRequest("Có mục không thuộc lần đổi mẫu này.", "decisions", unknown)
  const wrong = input.decisions.filter((d) => !items.get(d.id)!.choices.includes(d.choice)).map((d) => d.id)
  if (wrong.length) throw badRequest("Có lựa chọn không hợp lệ cho mục tương ứng.", "decisions", wrong)
  if (input.batch && !doc.groups.edited_since.length) throw badRequest("Lần đổi mẫu này không có mục đã sửa sau lần đổi mẫu trước.", "batch")

  const now = new Date()
  const by = new mongoose.Types.ObjectId(ctx.actor.userId)
  const next = new Map(doc.decisions.map((d) => [d.id, { id: d.id, choice: d.choice, at: d.at, by: d.by }]))
  if (input.batch) {
    const choice = input.batch === "keep_all" ? "keep" : "discard"
    for (const e of doc.groups.edited_since) next.set(e.id, { id: e.id, choice, at: now, by })
  }
  for (const d of input.decisions) next.set(d.id, { id: d.id, choice: d.choice, at: now, by })
  const updated = await TemplateMigration.findOneAndUpdate(
    { _id: doc._id, state: doc.state, updatedAt: doc.updatedAt },
    { $set: { decisions: [...next.values()], resolved_items: [] } },
    { returnDocument: "after" }
  )
  if (!updated) throw new ApiError(409, "Lần đổi mẫu vừa được người khác cập nhật. Tải lại rồi thử lại.", "TEMPLATE_MIGRATION_CONFLICT")
  return toDto(updated)
}

// ─── sẵn sàng / huỷ ──────────────────────────────────────────────

/**
 * `mapping_review | decisions → ready` (từ `mapping_review` coi như xác nhận ghép luôn): không còn dòng đoán chưa xác nhận; dữ liệu
 * chưa đổi so với lúc chuẩn bị (file nền / mẫu hiện tại; đổi ngược: không có sửa mới); bản nháp vẫn mở. Lựa chọn chọn sẵn của mục BA
 * không chạm được ghi thành quyết định, bước áp dụng chỉ đọc `decisions`. Ghim `prepared_spine_version` + `prepared_source_sha256`.
 */
export const markReady = async (ctx: MigrationContext, id: string): Promise<MigrationDto> => {
  const doc = await load(ctx, id)
  if (!REVIEW_STATES.includes(doc.state)) throw invalidState(doc.state, REVIEW_STATES)
  const spine = await loadReadySpine(ctx.projectId)
  const { undecided } = settleDecisions(doc.groups, doc.decisions)
  if (undecided.length) throw new ApiError(409, `Còn ${undecided.length} mục chưa chọn cách xử lý.`, "TEMPLATE_MIGRATION_UNDECIDED", { undecided })

  const [project, profile, head] = await Promise.all([getProjectById(ctx.projectId, ctx.orgId), TemplateProfile.findOne({ projectId: ctx.projectId }), spineRepository.versionHead(ctx.projectId)])
  const current = await currentBinding(project, profile, spine)
  if (current.source_sha256 !== doc.from.source_sha256 || !sameRef(current.template_ref, doc.from.template_ref)) {
    throw stale("Mẫu hoặc file nền của dự án đã đổi kể từ lúc chuẩn bị.")
  }
  if (doc.direction === "reverse" && (head?.content_seq ?? 0) !== doc.base_content_seq) throw stale("Tài liệu có thay đổi mới kể từ lúc chuẩn bị nên danh sách mục đã sửa không còn đúng.")

  const by = new mongoose.Types.ObjectId(ctx.actor.userId)
  const now = new Date()
  const decisions = withSuggestedDecisions(
    doc.groups,
    settleDecisions(doc.groups, doc.decisions).decisions.map((d) => ({ id: d.id, choice: d.choice, at: d.at, by: d.by })),
    (itemId, choice) => ({ id: itemId, choice, at: now, by })
  )
  // FLF-527: CR đang mở chạm mục sắp xoá / chuyển ⇒ chặn ngay ở đây (trước chỉ kiểm lúc áp dụng, BA đi hết các bước mới bị đẩy về)
  const conflicts = await openCrConflicts(ctx.projectId, { groups: doc.groups, decisions, from: doc.from })
  if (conflicts.length) throw openCrError(conflicts)
  return toDto(await transition(ctx, id, REVIEW_STATES, "ready", { decisions, ready_at: now, prepared_spine_version: spine.spine_version, prepared_source_sha256: current.source_sha256 }, doc.updatedAt), spine)
}

/** Huỷ trước `applying`; giải phóng chỗ của dự án để mở lần đổi mẫu khác. */
export const cancelMigration = async (ctx: MigrationContext, id: string): Promise<MigrationDto> => {
  const doc = await load(ctx, id)
  if (doc.state === "applying") throw new ApiError(409, "Lần đổi mẫu đang áp dụng nên không huỷ được.", "TEMPLATE_MIGRATION_APPLYING")
  return toDto(await transition(ctx, id, ["mapping_review", "decisions", "ready"], "cancelled", { cancelled_at: new Date() }))
}
