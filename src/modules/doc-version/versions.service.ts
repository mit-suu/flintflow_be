import { spineSchema } from "../spine/spine.schema.js"
import type { Spine } from "../spine/spine.types.js"
import { DocVersion } from "./doc-version.model.js"
import { FIXED_TEMPLATE_RENDERER_REVISION, templateLayoutUnavailable } from "./template-source-binding.js"
/**
 * Đọc version tài liệu mode 1 qua API (UC-54 xem theo block, UC-55 so sánh, UC-57 tải về). FLF-171, plan §6 2F.
 * Mode 1 v2 (FLF-186): version là bản render từ Spine — block (#13) và so sánh (#15) đọc từ file của version, khớp theo
 * text (file render không mang bookmark neo); không còn Track Changes theo block.
 * Tải bản draft ⇒ file có Track Changes + watermark DRAFT (G8, chỉ bản tải về, không sửa file lưu),
 * tên theo `versionFileName` (FLF-334, `…_v1.2_DRAFT.docx`) + stamp có release gốc / CR mới nhất; bản release ⇒ bản sạch (accept-all) trừ khi xin `variant=tracked`.
 */

import { DocxPackage, addDraftWatermark, readStamp, writeStamp, type OoxmlBlock } from "../docx-ooxml/index.js"
import { ApiError } from "../../shared/utils/api-error.js"
import type { UserLocale } from "../../shared/i18n/locale.js"
import { CONVERT_STAMP_SOURCE } from "../import/convert-from-fpt.service.js"
import type { DocumentLanguageProject } from "../project/document-language.js"
import type { TemplateIntent } from "../project/project.model.js"
import { loadBaselineSpine } from "../render/assemble.service.js"
import { assertTranslationComplete, snapshotUnavailable, projectLanguages } from "../translation/translation.service.js"
import { renderVersionFile } from "./render-version.js"
import type { DocBlockDto } from "../import/import.dto.js"
import { Mode1Error } from "../import/mode1.errors.js"
import { toIso } from "../import/mode1.http.js"
import { diffBlockLists, toDiffBlocks } from "./block-diff.js"
import { docFileStore } from "./doc-file.store.js"
import type { CompareResponse, DocVersionDto } from "./doc-version.dto.js"
import type { IDocVersion } from "./doc-version.model.js"
import { fileBlocksOfVersion, listDocVersions, requireDocVersion } from "./doc-version.service.js"
import { projectCode } from "../project/project-code.js"
import { figureTableListPagesMissing } from "../render/figure-table-list-pages.js"
import { isStableDocVersion, versionFileName, versionLineage, type VersionLineage } from "./versioning.js"

/**
 * FLF-466 phase 07: mọi version có Spine của chính nó (snapshot baseline hoặc `spine_snapshot` của bản nháp) tải được theo
 * ngôn ngữ còn lại, kể cả dự án upload thật. Bản nháp cũ không snapshot ⇒ không có.
 */
const otherLanguageAvailable = (v: Pick<IDocVersion, "baseline_ref" | "spine_snapshot">): boolean => !!v.baseline_ref || !!v.spine_snapshot

/** `project` bắt buộc: thiếu thì `other_language_available` lặng lẽ sai thành `false`. */
export const toVersionDto = (v: IDocVersion, project: DocumentLanguageProject): DocVersionDto => ({
  version: v.version,
  kind: v.kind,
  based_on: v.based_on ?? null,
  cr_ids: [...v.cr_ids],
  baseline_id: v.baseline_ref ?? null,
  system_change: v.system_change ? { type: v.system_change.type, ref: v.system_change.ref, summary: v.system_change.summary } : null,
  has_clean_file: !!v.clean_file_ref,
  has_tracked_file: !!v.tracked_file_ref,
  tracked_unavailable_reason: v.tracked_unavailable_reason ?? null,
  has_original_file: !!v.original_ref,
  other_language_available: otherLanguageAvailable(v),
  project_code: projectCode(String(v.projectId)),
  created_by: String(v.created_by),
  created_at: toIso(v.createdAt)!
})

export const listVersions = async (projectId: string, project: DocumentLanguageProject, options: { viewer?: boolean } = {}): Promise<DocVersionDto[]> => {
  const all = await listDocVersions(projectId)
  if (!options.viewer) return all.map((v) => toVersionDto(v, project))
  // FLF-466: Viewer chỉ thấy bản gốc + bản phát hành; không lộ mã CR, `based_on` trỏ về bản ổn định liền trước
  const stable = all.filter(isStableDocVersion)
  return stable.map((v, i) => ({ ...toVersionDto(v, project), cr_ids: [], based_on: stable[i + 1]?.version ?? null }))
}

/** Viewer đòi version không ổn định ⇒ 404 như thể không có (không lộ sự tồn tại của bản nháp). */
export const assertViewerVersion = async (projectId: string, ...versions: string[]): Promise<void> => {
  for (const version of versions) {
    if (!isStableDocVersion(await requireDocVersion(projectId, version))) throw new Mode1Error("DOC_VERSION_NOT_FOUND", "Không tìm thấy phiên bản tài liệu này.")
  }
}

const blockId = (i: number): string => `B${String(i + 1).padStart(4, "0")}`

/** Block của file version theo thứ tự tài liệu (id theo thứ tự đọc — chỉ để hiển thị, không phải neo). */
export const versionBlocks = async (projectId: string, version: string): Promise<DocBlockDto[]> => {
  const v = await requireDocVersion(projectId, version)
  return (await fileBlocksOfVersion(v)).map((b, i) => ({
    block_id: blockId(i),
    doc_version: v.version,
    kind: b.kind,
    level: b.level ?? null,
    heading_path: [...b.heading_path],
    text: b.text,
    section_id: null,
    mentions: [],
    editable: false,
    locked_by_cr: null
  }))
}

export interface DownloadFile {
  filename: string
  data: Buffer
}

/**
 * Stamp của bản tải về (FLF-334): stamp gốc trong file (project/version/source) + release gốc, CR mới nhất, loại bản.
 * Chỉ ghi lên buffer tải về — file lưu không đổi; file không có stamp (bản cũ hỏng) ⇒ ghi stamp mới từ version.
 */
const stampDownload = async (pkg: DocxPackage, projectId: string, v: IDocVersion, lineage: VersionLineage): Promise<void> => {
  const current = await readStamp(pkg)
  await writeStamp(pkg, {
    project_id: current?.project_id ?? projectId,
    version: current?.version ?? v.version,
    source: current?.source ?? v.kind,
    base_version: lineage.base,
    latest_cr: lineage.latestCr,
    kind: lineage.release ? "release" : "draft",
    project_code: projectCode(projectId)
  })
}

/**
 * FLF-334 B: `lang` = ngôn ngữ của file (không truyền / trùng ngôn ngữ tài liệu ⇒ như trước). Có `lang` thì BẮT BUỘC có
 * `project` (đọc ngôn ngữ tài liệu) — kiểu chặn lúc biên dịch, không để `lang` bị bỏ qua lặng lẽ.
 */
type DownloadProject = DocumentLanguageProject & { template_intent?: TemplateIntent | null }
export type DownloadLanguageOptions = { project?: DownloadProject; lang?: undefined } | { project: DownloadProject; lang: UserLocale }

export const downloadVersion = async (
  projectId: string,
  projectName: string,
  version: string,
  variant: "auto" | "tracked" | "original",
  options: DownloadLanguageOptions = {}
): Promise<DownloadFile> => {
  const v = await requireDocVersion(projectId, version)
  // Đường in chọn theo từng version (binding mẫu đã ghi cùng version), không theo `template_intent` hiện tại của dự án:
  // dự án đổi mẫu về sau không làm version cũ đổi đường in hay báo thiếu nguồn mẫu.
  const fixed = !!v.template_source
  const languages = options.lang && options.project ? await projectLanguages(projectId, options.project) : null
  const otherLanguage = !!languages && options.lang !== languages.locale
  if (otherLanguage && variant !== "auto") {
    throw new ApiError(400, "Bản có đánh dấu và file gốc chỉ tải được theo ngôn ngữ tài liệu của dự án.", "VALIDATION_ERROR")
  }
  const lineage = versionLineage(await listDocVersions(projectId), v.version)
  const name = (opts: { tracked?: boolean; original?: boolean; language?: string } = {}) =>
    versionFileName({ name: projectName, release: lineage.release, base: v.version, numbered: true, code: projectCode(projectId), ...opts })
  if (otherLanguage) {
    // In theo Spine của chính version: `spine_snapshot` (bản nháp CR / thay đổi hệ thống) hoặc snapshot baseline; không có
    // cả hai (bản nháp cũ) ⇒ 409, không lấy Spine sống (sai nội dung version)
    if (!otherLanguageAvailable(v)) throw snapshotUnavailable()
    const locale = options.lang!
    const parsedSnap = v.spine_snapshot ? spineSchema.safeParse(v.spine_snapshot) : null
    const spine = parsedSnap ? (parsedSnap.success ? parsedSnap.data : (v.spine_snapshot as Spine)) : await loadBaselineSpine(projectId, v.baseline_ref!)
    if (locale !== languages!.source) await assertTranslationComplete(projectId, locale, spine)
    // Dựng mỗi lần, không ghi GridFS: file lưu của version giữ ngôn ngữ tài liệu
    const rendered = await renderVersionFile(projectId, projectName, spine, {
      version: v.version,
      stampSource: v.kind === "release" ? "release" : options.project?.converted_from === "fpt" ? CONVERT_STAMP_SOURCE : v.kind,
      languages: { locale, source: languages!.source },
      templateSource: v.template_source ?? null,
      versionCreatedAt: v.createdAt,
      ...(fixed ? { recordChanges: v.record_snapshot ?? [] } : {})
    })
    const pkg = await DocxPackage.load(rendered)
    await stampDownload(pkg, projectId, v, lineage)
    if (!lineage.release) await addDraftWatermark(pkg)
    return { filename: name({ language: locale }), data: await pkg.toBuffer() }
  }
  if (variant === "original") {
    // Bản gốc người dùng upload (có stamp) — không watermark, không đổi byte (preflight/re-upload đọc lại y như lúc upload)
    if (!v.original_ref) throw new Mode1Error("DOC_VERSION_NOT_FOUND", "Phiên bản này không có file gốc để tải về.")
    return { filename: name({ original: true }), data: await docFileStore().load(v.original_ref) }
  }
  if (fixed && variant === "auto") {
    const pkg = await DocxPackage.load(await fixedVersionFile(projectId, projectName, v))
    await stampDownload(pkg, projectId, v, lineage)
    // File lưu / cache dựng ở `source = baseline` (không watermark) ⇒ bản chưa phát hành gắn DRAFT lúc tải như mẫu FPT
    if (!lineage.release) await addDraftWatermark(pkg)
    return { filename: name(), data: await pkg.toBuffer() }
  }
  const release = lineage.release
  // BPMN 3.14 (mode 1 v3): bản có đánh dấu của CR là file riêng; version không có (0.0, dựng lỗi) ⇒ bản render như cũ
  const clean = release && variant === "auto" && !!v.clean_file_ref
  const tracked = variant === "tracked" && !!v.tracked_file_ref
  const ref = clean ? v.clean_file_ref! : tracked ? v.tracked_file_ref! : v.file_ref
  const pkg = await DocxPackage.load(await docFileStore().load(ref))
  await stampDownload(pkg, projectId, v, lineage)
  // Mẫu bắt buộc cũng gắn watermark: chỉ thêm shape DRAFT vào header, nội dung / bố cục của mẫu giữ nguyên
  if (!release) await addDraftWatermark(pkg)
  return { filename: name({ tracked }), data: await pkg.toBuffer() }
}

/** Cache regenerated output separately; the original version file and snapshot stay intact. */
const fixedVersionFile = async (projectId: string, projectName: string, v: IDocVersion): Promise<Buffer> => {
  if (!v.template_source) throw templateLayoutUnavailable()
  if (v.fixed_render_cache?.revision === FIXED_TEMPLATE_RENDERER_REVISION) {
    try { return await docFileStore().load(v.fixed_render_cache.file_ref) } catch { /* Rebuild a missing cache only. */ }
  }
  let snapshot: unknown
  try {
    snapshot = v.spine_snapshot ?? (v.baseline_ref ? await loadBaselineSpine(projectId, v.baseline_ref) : null)
  } catch { throw templateLayoutUnavailable() }
  const parsed = spineSchema.safeParse(snapshot)
  if (!parsed.success) throw templateLayoutUnavailable()
  const rendered = await renderVersionFile(projectId, projectName, parsed.data, {
    version: v.version, stampSource: v.kind, templateSource: v.template_source, recordChanges: v.record_snapshot ?? [], versionCreatedAt: v.createdAt
  })
  // Danh mục hình / bảng chưa ghi được số trang (Gotenberg không dàn trang được) ⇒ trả file nhưng không cache: lần tải sau thử lại
  if (await figureTableListPagesMissing(rendered)) return rendered
  const ref = await docFileStore().save(rendered, {
    projectId, kind: "version", name: `${v.version}_${FIXED_TEMPLATE_RENDERER_REVISION}`
  })
  try {
    await DocVersion.updateOne({ _id: v._id }, { $set: {
      fixed_render_cache: { revision: FIXED_TEMPLATE_RENDERER_REVISION, file_ref: ref }
    } })
  } catch (err) {
    await docFileStore().remove(ref)
    throw err
  }
  return rendered
}

export const compareVersions = async (projectId: string, from: string, to: string): Promise<CompareResponse> => {
  const [va, vb] = await Promise.all([requireDocVersion(projectId, from), requireDocVersion(projectId, to)])
  const [a, b] = await Promise.all([fileBlocksOfVersion(va), fileBlocksOfVersion(vb)])
  const { blocks, summary, sections } = diffBlockLists(toDiffBlocks(a), toDiffBlocks(b))
  return compareWithoutAuthors({ from, to, summary, blocks, sections })
}

/** Tiêu đề cột người thực hiện của bảng Record of Changes (en / vi, `render/labels.ts`). */
const IN_CHARGE_HEADER = /^(in charge|người thực hiện)$/i

/** Hàm thuần: chữ của một bảng (dòng `\n`, ô ` | `) mà dòng đầu có cột "In charge" ⇒ ô cột đó ở các dòng thân thành trống. */
export const blankInChargeColumn = (text: string): string => {
  const [head, ...rows] = text.split("\n")
  const col = head.split(" | ").findIndex((c) => IN_CHARGE_HEADER.test(c.trim()))
  if (col < 0 || !rows.length) return text
  return [head, ...rows.map((r) => r.split(" | ").map((c, i) => (i === col ? "" : c)).join(" | "))].join("\n")
}

/**
 * UC-47 / UC-48: bản so sánh không nói ai thực hiện thay đổi, và Viewer thấy đúng các block như Lead — FLF-411 (U2-6) in tên người
 * tạo CR vào cột "In charge" của Record of Changes, nên bản so sánh che cột đó cho mọi vai trò (tên vẫn ở trang Xem / file Word).
 */
export const compareWithoutAuthors = (res: CompareResponse): CompareResponse => {
  const blocks = res.blocks.map((b) => ({
    ...b,
    ...(typeof b.before === "string" ? { before: blankInChargeColumn(b.before) } : {}),
    ...(typeof b.after === "string" ? { after: blankInChargeColumn(b.after) } : {}),
    ...(b.table ? { table: blankInChargeTable(b.table) } : {})
  }))
  // Bảng chỉ khác ở cột người thực hiện ⇒ sau khi che không còn hàng đổi: không còn là thay đổi (bớt "sửa", tính vào khối không đổi)
  const unchangedTable = (b: (typeof blocks)[number]) => !!b.table && !b.table.header_before && b.table.rows.every((r) => r.change === "unchanged")
  const dropped = blocks.filter(unchangedTable)
  if (!dropped.length) return { ...res, blocks }
  const sections = res.sections.map((s) => ({ ...s, unchanged: s.unchanged + dropped.filter((d) => (d.section_key ?? d.section ?? "") === (s.key ?? s.title)).length }))
  return { ...res, blocks: blocks.filter((b) => !unchangedTable(b)), summary: { ...res.summary, modified: res.summary.modified - dropped.length }, sections }
}

type CompareTable = NonNullable<CompareResponse["blocks"][number]["table"]>

/** Hàm thuần: bảng diff theo hàng (FLF-447) mà hàng tiêu đề có cột "In charge" ⇒ ô cột đó thành trống ở mọi hàng thân; ô đó không tính là ô đổi. */
export const blankInChargeTable = (table: CompareTable): CompareTable => {
  const col = table.header.findIndex((c) => IN_CHARGE_HEADER.test(c.trim()))
  if (col < 0) return table
  const blank = (r?: string[]) => r?.map((c, i) => (i === col ? "" : c))
  return {
    ...table,
    rows: table.rows
      .map((r) => {
        if (r.change === "unchanged") return { ...r, rows: r.rows.map((x) => blank(x)!) }
        const before = blank(r.before)
        const after = blank(r.after)
        const cells = r.cells_changed?.filter((c) => c !== col)
        return { ...r, ...(before ? { before } : {}), ...(after ? { after } : {}), ...(cells ? { cells_changed: cells } : {}) }
      })
      // Hàng chỉ đổi ở cột người thực hiện ⇒ không còn là thay đổi
      .filter((r) => !(r.change === "modified" && r.cells_changed?.length === 0))
  }
}
