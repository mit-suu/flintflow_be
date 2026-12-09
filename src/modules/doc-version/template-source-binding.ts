import { createHash } from "node:crypto"
import { ApiError } from "../../shared/utils/api-error.js"
import { TemplateProfile, type ITemplateProfile } from "../import/template-profile.model.js"
import { Project } from "../project/project.model.js"
import type { TemplateLayout } from "../render/layout-sections.js"
import { docFileStore } from "./doc-file.store.js"
import mongoose from "mongoose"
import { Baseline } from "../spine/baseline.model.js"
import { spineSchema } from "../spine/spine.schema.js"
import { listBaselineRefs } from "../spine/spine.repository.js"
import { DocVersion, type IDocVersion } from "./doc-version.model.js"
import { stripTemplateTextNow } from "../render/strip-template-text.js"
import { currentFidelityAnchor, type FidelityAnchor } from "../render/source-fidelity.js"
import type { ProjectLanguages } from "../translation/translation.service.js"

/**
 * Tăng khi cách dựng bản in version đổi (bỏ cache cũ): v3 = mốc nguyên vẹn + ngôn ngữ nhãn lấy từ binding của version; v4 = đoạn
 * nguyên văn (`section_segments`) đi qua binding + bảng NFR có cột ID / mức ưu tiên theo ngôn ngữ (bug #1 FLF-447); v7 = danh mục
 * hình / bảng dựng lại từ tên hình / tên bảng của bản in (`figure-table-list-docx.ts`), số trang ghi sẵn (`figure-table-list-pages.ts`),
 * không nhờ Word cập nhật trường lúc mở.
 */
export const FIXED_TEMPLATE_RENDERER_REVISION = "fixed-template-v7"

/** Immutable source and mapping captured together when a version is written. */
export type TemplateSourceBinding = Pick<ITemplateProfile,
  "heading_map" | "table_map" | "layout" | "template_family" | "language" |
  "legacy_record_of_changes" | "non_screen_table" | "function_originals" | "section_slices"
> & Partial<Pick<ITemplateProfile, "section_segments" | "print_suppressed" | "removed_blocks">> & {
  source_file_ref: string
  source_sha256: string
  /**
   * Mốc nguyên vẹn của bản in (xem `FidelityAnchor`) và ngôn ngữ nhãn chốt lúc ghi version. Version cũ chưa có ⇒ in lại theo
   * cách tính trước đây (`sourceFidelityFor` với `versionCreatedAt`).
   */
  fidelity_anchor?: FidelityAnchor | null
  languages?: ProjectLanguages | null
  /** File nền lúc ghi version là khung mẫu (bản in bỏ chữ hướng dẫn / ví dụ của mẫu) — chốt để đổi mẫu về sau không đổi bản in cũ. */
  strip_template_text?: boolean
}

/** Mốc nguyên vẹn đã chốt trong binding của version; chưa có ⇒ `undefined` (đường cũ). */
export const anchorForBinding = (binding: Pick<TemplateSourceBinding, "fidelity_anchor"> | null | undefined): FidelityAnchor | undefined =>
  binding?.fidelity_anchor ?? undefined

export const templateLayoutUnavailable = () => new ApiError(409,
  "Không tìm thấy nguồn mẫu và snapshot phù hợp của phiên bản này.", "TEMPLATE_LAYOUT_UNAVAILABLE")

/** Ngôn ngữ nhãn của dự án chuyển từ mode 2 — chốt vào binding để đổi ngôn ngữ tài liệu về sau không đổi bản in version cũ. */
const captureLanguages = async (projectId: string): Promise<ProjectLanguages | null> => {
  const project = await Project.findById(projectId, { mode: 1, converted_from: 1, documentLanguage: 1, source_language: 1 }).lean()
  if (project?.converted_from !== "fpt") return null
  const { projectLanguages } = await import("../translation/translation.service.js")
  return projectLanguages(projectId, project)
}

export const captureTemplateSourceBinding = async (projectId: string): Promise<TemplateSourceBinding | null> => {
  const binding = await captureBinding(projectId)
  if (!binding) return null
  return { ...binding, fidelity_anchor: await currentFidelityAnchor(projectId), languages: await captureLanguages(projectId), strip_template_text: await stripTemplateTextNow(projectId) }
}

const captureBinding = async (projectId: string): Promise<TemplateSourceBinding | null> => {
  const project = await Project.findById(projectId, { template_intent: 1 }).lean()
  if (project?.template_intent !== "fixed") return null
  const profile = await TemplateProfile.findOne({ projectId }).lean()
  if (!profile?.layout?.length || !profile.heading_map?.length) throw templateLayoutUnavailable()
  if (!profile.source_file_ref) {
    // Current legacy profiles may recover a unique SHA/heading-verified source.
    // Historical versions still require their own saved binding below.
    const { loadFixedTemplateContext } = await import("../render/project-docx-writer.js")
    const { binding } = await loadFixedTemplateContext(projectId)
    return JSON.parse(JSON.stringify(binding)) as TemplateSourceBinding
  }
  let source: Buffer
  try { source = await docFileStore().load(profile.source_file_ref) } catch { throw templateLayoutUnavailable() }
  const sha = createHash("sha256").update(source).digest("hex")
  if (profile.source_sha256 && profile.source_sha256 !== sha) throw templateLayoutUnavailable()
  return JSON.parse(JSON.stringify({
    source_file_ref: profile.source_file_ref, source_sha256: sha,
    heading_map: profile.heading_map, table_map: profile.table_map, layout: profile.layout,
    template_family: profile.template_family, language: profile.language,
    legacy_record_of_changes: profile.legacy_record_of_changes ?? [], non_screen_table: profile.non_screen_table ?? [],
    function_originals: profile.function_originals ?? [], section_slices: profile.section_slices ?? [],
    // Bug #1: đoạn nguyên văn (FLF-366) chốt cùng version — thiếu thì bản in version dựng lại cả mục từ Spine (mất cột "Mã"…)
    section_segments: profile.section_segments ?? [],
    print_suppressed: profile.print_suppressed ?? [],
    // Đoạn hướng dẫn đã xoá: file nền ở trên đã bỏ chúng; chốt để bản in lại của version giữ mục nguyên vẹn so với mốc
    removed_blocks: (profile.removed_blocks ?? []).filter((r) => r.active)
  })) as TemplateSourceBinding
}

export const templateLayoutFromBinding = (binding: TemplateSourceBinding): TemplateLayout => ({
  fixedTemplate: true, layout: binding.layout, language: binding.language,
  legacyRecord: binding.legacy_record_of_changes, nonScreenTable: binding.non_screen_table,
  functionOriginals: binding.function_originals, sectionSlices: binding.section_slices,
  // Bug #1: như `loadTemplateLayout` (giao diện web) — binding cũ không có ⇒ in như trước
  ...(binding.section_segments?.length ? { sectionSegments: binding.section_segments } : {}),
  ...(binding.print_suppressed?.length ? { printSuppressed: binding.print_suppressed } : {}),
  // FLF-420: version ghi trên khung mẫu ⇒ mã use case do FlintFlow cấp, in liên tục (chốt theo snapshot của version)
  ...(binding.strip_template_text ? { relabelUseCases: true } : {})
})

/** Resolve only through the selected immutable baseline and its version, never the current profile. */
export const resolveFixedBaselineVersion = async (projectId: string, baselineId?: string): Promise<IDocVersion> => {
  const refs = await listBaselineRefs(projectId)
  const ref = baselineId && !mongoose.isValidObjectId(baselineId)
    ? refs.find((entry) => entry.id === baselineId)?.snapshot_ref
    : baselineId
  if (baselineId && !ref) throw templateLayoutUnavailable()
  const baseline = await Baseline.findOne(
    { projectId, ...(ref ? { _id: ref } : {}) }, null, { lean: true, sort: { at: -1 } }
  )
  if (!baseline || !spineSchema.safeParse(baseline.snapshot).success) throw templateLayoutUnavailable()
  const aliases = [String(baseline._id), ...refs.filter((entry) => entry.snapshot_ref === String(baseline._id)).map((entry) => entry.id)]
  const versions = await DocVersion.find({ projectId, baseline_ref: { $in: aliases } }).lean()
  if (versions.length !== 1 || !versions[0]?.template_source) throw templateLayoutUnavailable()
  return versions[0] as unknown as IDocVersion
}

export const resolveFixedBaselineBinding = async (projectId: string, baselineId?: string): Promise<TemplateSourceBinding> =>
  (await resolveFixedBaselineVersion(projectId, baselineId)).template_source!
