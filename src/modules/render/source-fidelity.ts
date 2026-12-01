/**
 * Dự án "Upload SRS có sẵn": file upload là nền của mọi bản in (Word, PDF, version). Mục chưa đổi so với lúc import ⇒ giữ
 * nguyên văn OOXML gốc (đoạn, bảng, ảnh, chú thích, field); chỉ mục bị change request sửa mới dựng lại từ Spine.
 *
 * - `isSourceBasedProject`: dự án có sẵn có file nền — file không phải khung mẫu, không chuyển từ mode 2, profile có file
 *   nguồn, và (theo mẫu cố định của công ty) hoặc (cấu trúc tự do đủ mục FlintFlow — chế độ 1). Chế độ 3 / 4 từ SRS đã viết sang
 *   Luồng 2 (`mode = fpt`, sau 1.0 là `converted_from = fpt`) vẫn lấy file của khách làm nền: mục khách viết in nguyên văn, mục
 *   FlintFlow soạn dựng từ Spine. Chế độ 4 chưa vào Luồng 2 (bản ghi cũ còn `incomplete`) giữ writer FPT.
 * - FLF-416 chế độ 4 (`rearrangeOf`): bố cục sắp lại theo mẫu chuẩn — mục FPT soạn thêm chèn thành heading mới đúng vị trí mẫu
 *   chuẩn trong file khách, mục **Ngoài phạm vi** giữ nguyên nội dung và chuyển xuống cuối tài liệu (business-flow §3.1.2).
 * - Sau đổi mẫu (`migrated_base_at`): file nền là file mới do FlintFlow dựng từ mẫu đích, mọi chế độ (kể cả chế độ 2 / `converted_from = fpt`
 *   / dự án mới / chế độ 4 — trước đó không có file nền) đều lấy file này làm nền; mốc "nguyên vẹn" = Spine lúc áp dụng đổi mẫu.
 * - `pristineSectionIds`: mục nguyên vẹn = bản in của mục từ Spine hiện tại **giống hệt** bản in từ Spine mốc (cùng layout,
 *   cùng ngôn ngữ). Mốc = Spine lúc đổi mẫu gần nhất; chưa đổi mẫu thì Spine lúc import (bản gốc 0.1); chế độ 3 không có 0.1 ⇒ mốc =
 *   Spine lúc vào Luồng 2. So bản in chứ không so dữ liệu ⇒ không cần theo dõi path nào thuộc mục nào. Dự án đã đổi mẫu neo mục khung theo
 *   `section_id` (không tính chữ heading do mẫu đích đặt); dự án chưa đổi mẫu giữ khoá cũ (heading + khối).
 */

import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { DocVersion } from "../doc-version/doc-version.model.js"
import { IMPORTED_DOC_VERSIONS } from "../doc-version/versioning.js"
import { TemplateMigration } from "../template-migration/template-migration.model.js"
import { TemplateProfile, type RemovedBlock } from "../import/template-profile.model.js"
import { isTemplateContent, isTemplateFile, type StructurePreview } from "../import/structure-preview.js"
import { Project } from "../project/project.model.js"
import { listSections } from "../spine/section-registry.js"
import * as spineRepository from "../spine/spine.repository.js"
import type { Spine } from "../spine/spine.types.js"
import type { RenderedDocument } from "./rendered-document.types.js"

export interface SourceFidelity {
  /** Mục in nguyên văn từ file nền (không dựng lại). */
  keepSource: ReadonlySet<string>
  /**
   * FLF-468 (lát A): id mục có section trong bản dựng lúc import / mốc nguyên vẹn (`renderImported`). Mục `function:` /
   * `feature:` / `custom:` còn trong tập này mà bản in hiện tại không còn section ⇒ CR đã xoá phần tử — writer bỏ hẳn
   * heading + thân thay vì giữ nguyên văn file (B3). Mục cố định của mẫu (`fixed:` / `group:` / `slot:`) không bị xoá —
   * chỉ trống dữ liệu — writer vẫn giữ heading, chữ hướng dẫn.
   */
  importedSectionIds: ReadonlySet<string>
  /** FLF-416 chế độ 4: sắp lại bố cục theo mẫu chuẩn FlintFlow trong file khách. Không có ⇒ giữ đúng bố cục file. */
  rearrange?: LayoutRearrange
}

/** FLF-416 — sắp lại bố cục file khách theo mẫu chuẩn FlintFlow (chế độ 4, business-flow §3.1.2 bước 2.10). */
export interface LayoutRearrange {
  /** Mục **Ngoài phạm vi** (`custom:*` của file): giữ nguyên nội dung, chuyển xuống cuối tài liệu. */
  moveToEnd: readonly string[]
}

/**
 * Mốc "nguyên vẹn" của một version, chốt cùng lúc với binding mẫu của version đó (`TemplateSourceBinding.fidelity_anchor`):
 * bản in lại của version không đọc profile hiện tại, nên đổi mẫu sau này không làm đổi bản in version cũ.
 */
export interface FidelityAnchor {
  /** Lúc ghi version, dự án có file nền (mục nguyên vẹn in nguyên văn từ file đó). */
  source_based: boolean
  /** Neo mục khung theo `section_id` (file nền do FlintFlow dựng sau đổi mẫu) thay vì heading + khối. */
  by_id: boolean
  /** Spine mốc nhúng sẵn (binding cũ). Binding mới không nhúng Spine (mỗi version một bản sao là quá nặng): dùng `ref`. */
  spine?: Spine | null
  /**
   * Nơi lấy Spine mốc: `migration` = `TemplateMigration.anchor_spine` của lần đổi mẫu (bất biến, không xoá); `flow2` = Spine lúc vào Luồng 2
   * (ghi một lần). Không có cả `spine` lẫn `ref` ⇒ Spine lúc import (suy từ version 0.x, bất biến).
   */
  ref?: { kind: "migration"; id: string } | { kind: "flow2" } | null
}

/** Phần của một đoạn chữ hướng dẫn đã xoá mà bản in cần để giữ mục nguyên vẹn (xem `withoutRemovedBlocks`). */
export type RemovedBlockRef = Pick<RemovedBlock, "container" | "custom_id" | "block" | "active">

/**
 * Hàm thuần: Spine mốc bỏ các đoạn hướng dẫn đã xoá khỏi mục riêng (`container = custom`). Người dùng xoá đoạn là thay đổi hệ thống chứ
 * không sửa nội dung: file nền đã bỏ đoạn đó, nên mục phải vẫn "nguyên vẹn" so với mốc — nếu không, mục bị dựng lại từ Spine và mất
 * phần định dạng nguyên văn. Khối của mốc tìm theo nội dung (khối đầu tiên giống hệt); không thấy ⇒ bỏ qua.
 */
export const withoutRemovedBlocks = (spine: Spine, removed: readonly RemovedBlockRef[] | null | undefined): Spine => {
  const targets = (removed ?? []).filter((r) => r.active && r.container === "custom" && r.custom_id && r.block)
  if (!targets.length) return spine
  const sections = spine.custom_sections.map((c) => ({ ...c, blocks: [...c.blocks] }))
  for (const r of targets) {
    const section = sections.find((c) => c.id === r.custom_id)
    const at = section ? section.blocks.findIndex((b) => isDeepStrictEqual(b, r.block)) : -1
    if (section && at >= 0) section.blocks.splice(at, 1)
  }
  return { ...spine, custom_sections: sections }
}

interface ProjectFacts {
  start_kind?: string | null
  converted_from?: string | null
  template_intent?: string | null
  mode?: string | null
}

interface ProfileFacts {
  source_file_ref?: string | null
  target_structure?: { resolved_mode?: number | null; sections?: readonly { section_id: string; status: string }[] } | null
  structure_preview?: StructurePreview | null
  /** Chế độ 3 / 4 từ SRS đã viết đã vào Luồng 2 (có Spine mốc). */
  flow2_entry_at?: Date | string | null
  /** FLF-461 (bước 2.9a): người dùng đã xác nhận bố cục mới của chế độ 4. */
  layout_confirmed_at?: Date | string | null
  layout_confirmed_signature?: string | null
  /** Đã đổi mẫu: `source_file_ref` là file nền mới do FlintFlow dựng. */
  migrated_base_at?: Date | string | null
  /** Đoạn hướng dẫn đã xoá (file nền hiện tại đã bỏ các đoạn `active`). */
  removed_blocks?: readonly RemovedBlockRef[] | null
}

/** Hàm thuần: dự án có sẵn dùng file upload làm nền bản in. */
export const sourceBasedFrom = (project: ProjectFacts | null, profile: ProfileFacts | null): boolean => {
  if (!project || !profile?.source_file_ref) return false
  // Đã đổi mẫu: file nền mới là nền của bản in, bất kể chế độ ban đầu hay file có từng là khung mẫu
  if (profile.migrated_base_at) return true
  // Khung mẫu: chữ trong file là hướng dẫn / ví dụ, không phải nội dung để in lại
  if (isTemplateFile(project, profile)) return false
  if (profile.flow2_entry_at && project.template_intent === "fixed") return true
  // FLF-416 chế độ 4: SRS đã viết (không phải khung mẫu — chữ ví dụ của mẫu không in lại) đã vào Luồng 2
  if (profile.flow2_entry_at && project.template_intent === "free") return !isTemplateContent(profile)
  if (project.start_kind === "new" || project.converted_from === "fpt" || project.mode !== "import") return false
  if (project.template_intent === "fixed") return true
  return profile.target_structure?.resolved_mode === 1
}

/** FLF-461: dấu của bố cục = danh sách mục theo thứ tự (mục `feature:*` / `function:*` / riêng mới soạn thì dấu đổi). */
export const layoutSignatureOf = (spine: Spine): string =>
  createHash("sha1").update([...listSections(spine).map((d) => d.id), "|", ...spine.custom_sections.map((c) => c.id)].join("|")).digest("hex")

/** Hàm thuần: xác nhận bố cục còn hiệu lực (đã xác nhận và bố cục không đổi từ lúc xác nhận; xác nhận cũ chưa có dấu ⇒ còn hiệu lực). */
export const layoutConfirmationValid = (profile: ProfileFacts | null, spine: Spine | null): boolean => {
  if (!profile?.layout_confirmed_at) return false
  return !profile.layout_confirmed_signature || !spine || profile.layout_confirmed_signature === layoutSignatureOf(spine)
}

/**
 * Hàm thuần (FLF-416): dự án chế độ 4 đã vào Luồng 2 (tick bổ sung theo mẫu chuẩn, có Spine mốc) ⇒ sắp lại bố cục; khác ⇒ `null`
 * (chế độ 3 giữ đúng thứ tự mẫu, chế độ 1 giữ đúng file). FLF-461 (bước 2.9a): mục Ngoài phạm vi chỉ xuống cuối **sau khi người
 * dùng xác nhận** bố cục xem trước (còn hiệu lực, xem `layoutConfirmationValid`). Chưa xác nhận ⇒ bản nháp: mục FlintFlow soạn
 * thêm vẫn thành heading mới đúng vị trí (không gộp vào mục cha, không rơi về bản in FlintFlow mất file và style của khách),
 * mục Ngoài phạm vi chưa xuống cuối.
 */
export const rearrangeOf = (project: ProjectFacts | null, profile: ProfileFacts | null, spine: Spine | null = null): LayoutRearrange | null => {
  if (project?.template_intent !== "free" || !profile?.flow2_entry_at) return null
  if (!layoutConfirmationValid(profile, spine)) return { moveToEnd: [] }
  const moveToEnd = (profile.target_structure?.sections ?? []).filter((s) => s.status === "out_of_scope").map((s) => s.section_id)
  return { moveToEnd }
}

/** Nạp Spine chỉ khi cần kiểm dấu bố cục (đã xác nhận và có dấu). */
export const spineForLayoutCheck = async (projectId: string, profile: ProfileFacts | null): Promise<Spine | null> =>
  profile?.layout_confirmed_at && profile.layout_confirmed_signature ? spineRepository.get(projectId) : null

const loadFacts = async (projectId: string): Promise<[ProjectFacts | null, ProfileFacts | null]> => {
  const [project, profile] = await Promise.all([
    Project.findById(projectId, { start_kind: 1, converted_from: 1, template_intent: 1, mode: 1 }).lean(),
    TemplateProfile.findOne({ projectId }, { source_file_ref: 1, target_structure: 1, structure_preview: 1, flow2_entry_at: 1, layout_confirmed_at: 1, layout_confirmed_signature: 1, migrated_base_at: 1, removed_blocks: 1 }).lean()
  ])
  return [project as ProjectFacts | null, profile as ProfileFacts | null]
}

export const isSourceBasedProject = async (projectId: string, opts: { ignoreMigration?: boolean } = {}): Promise<boolean> => {
  const [project, profile] = await loadFacts(projectId)
  return sourceBasedFrom(project, opts.ignoreMigration && profile ? { ...profile, migrated_base_at: null } : profile)
}

/** Spine lúc import (bản gốc 0.1 / 0.0). Chưa có version ⇒ `null` (đang tạo chính bản 0.1: mọi mục nguyên vẹn). */
export const importedSpineOf = async (projectId: string): Promise<Spine | null> => {
  const version = await DocVersion.findOne({ projectId, version: { $in: IMPORTED_DOC_VERSIONS } }).sort({ createdAt: 1 }).lean()
  if (!version) return null
  if (version.spine_snapshot) return version.spine_snapshot as Spine
  if (!version.baseline_ref) return null
  const { loadBaselineSpine } = await import("./assemble.service.js")
  return loadBaselineSpine(projectId, version.baseline_ref)
}

/**
 * Dự án đã đổi mẫu: Spine lúc đổi mẫu gần nhất (mốc "nguyên vẹn" của file nền mới; `null` nếu chưa ghi — bước áp dụng phải ghi
 * cùng lúc với `migrated_base_at`). Chưa đổi mẫu ⇒ `null` (không có đối tượng).
 */
export const migratedBaseOf = async (projectId: string): Promise<{ spine: Spine | null } | null> => {
  const profile = (await TemplateProfile.findOne({ projectId, migrated_base_at: { $ne: null } }, { migrated_base_spine: 1, migrated_base_migration_id: 1 }).lean()) as { migrated_base_spine?: Spine | null; migrated_base_migration_id?: unknown } | null
  if (!profile) return null
  if (profile.migrated_base_spine) return { spine: profile.migrated_base_spine }
  // Mốc nằm ở migration (profile chỉ giữ id)
  const m = profile.migrated_base_migration_id ? ((await TemplateMigration.findById(profile.migrated_base_migration_id, { anchor_spine: 1 }).lean()) as { anchor_spine?: Spine | null } | null) : null
  return { spine: m?.anchor_spine ?? null }
}

/** Spine lúc vào Luồng 2 (chế độ 3 từ SRS đã viết — không có bản gốc 0.1). Không có ⇒ `null`. */
export const flow2EntrySpineOf = async (projectId: string): Promise<Spine | null> =>
  ((await TemplateProfile.findOne({ projectId }, { flow2_entry_spine: 1 }).lean())?.flow2_entry_spine as Spine | null | undefined) ?? null

/** Mục khung của mẫu (heading do mẫu quyết định). `feature:*` / `function:*` / `custom:*` lấy heading từ dữ liệu của người dùng. */
const isTemplateSection = (id: string): boolean => /^(fixed|group|slot):/.test(id)

/**
 * Khoá so mục. Mặc định (dự án chưa đổi mẫu) là heading + khối in như trước. `anchorById` (dự án đã đổi mẫu): mục khung được
 * neo theo `section_id` + khối, chữ heading không tính vì heading do mẫu đích quyết định; mục theo dữ liệu (`feature:*`,
 * `function:*`, `custom:*`) vẫn tính heading — đổi tên là sửa.
 */
const sectionKey = (section: RenderedDocument["sections"][number], anchorById: boolean): string =>
  JSON.stringify(anchorById && isTemplateSection(section.id) ? { blocks: section.blocks } : { heading: section.heading, blocks: section.blocks }, ignoreEntityPaths)

/** FLF-443: path phần tử chỉ để đặt chip Nguồn, không phải nội dung - bản in lúc import (chưa có path) vẫn khớp bản hiện tại. */
const ENTITY_PATH_KEYS: ReadonlySet<string> = new Set(["entity_path", "row_entity_paths", "item_entity_paths"])
const ignoreEntityPaths = (key: string, value: unknown): unknown => (ENTITY_PATH_KEYS.has(key) ? undefined : value)

/** Hàm thuần: id mục mà bản in hiện tại trùng bản in lúc import (hoặc lúc đổi mẫu khi `anchorById`). */
export const pristineSectionIds = (current: RenderedDocument, imported: RenderedDocument, opts: { anchorById?: boolean } = {}): Set<string> => {
  const anchor = !!opts.anchorById
  const before = new Map(imported.sections.map((s) => [s.id, sectionKey(s, anchor)]))
  return new Set(current.sections.filter((s) => before.get(s.id) === sectionKey(s, anchor)).map((s) => s.id))
}

/** Mốc của dự án ở thời điểm này — chốt vào binding của version mới. */
export const currentFidelityAnchor = async (projectId: string): Promise<FidelityAnchor> => {
  if (!(await isSourceBasedProject(projectId))) return { source_based: false, by_id: false, ref: null }
  const migrated = await migratedBaseOf(projectId)
  if (migrated) {
    const latest = await TemplateMigration.findOne({ projectId, state: "applied" }, { _id: 1 }).sort({ applied_at: -1 }).lean()
    // Có id migration ⇒ tham chiếu; không có (profile cũ ghi tay) ⇒ nhúng Spine như trước
    return latest ? { source_based: true, by_id: true, ref: { kind: "migration", id: String(latest._id) } } : { source_based: true, by_id: true, spine: migrated.spine }
  }
  return { source_based: true, by_id: false, ref: (await flow2EntrySpineOf(projectId)) ? { kind: "flow2" } : null }
}

/** Spine mốc của một anchor đã chốt trong binding. */
const anchorSpineOf = async (projectId: string, anchor: FidelityAnchor): Promise<Spine | null> => {
  if (anchor.spine) return anchor.spine
  if (anchor.ref?.kind === "migration") {
    const m = (await TemplateMigration.findById(anchor.ref.id, { anchor_spine: 1 }).lean()) as { anchor_spine?: Spine | null } | null
    if (m?.anchor_spine) return m.anchor_spine
  }
  if (anchor.ref?.kind === "flow2") return flow2EntrySpineOf(projectId)
  return importedSpineOf(projectId)
}

/** Đổi mẫu xảy ra sau `createdAt` ⇒ version cũ chưa có mốc phải tính như trước lần đổi mẫu đó. */
const migratedAfter = async (projectId: string, createdAt: Date): Promise<boolean> => {
  const profile = await TemplateProfile.findOne({ projectId, migrated_base_at: { $ne: null } }, { migrated_base_at: 1 }).lean()
  return !!profile?.migrated_base_at && new Date(profile.migrated_base_at).getTime() > createdAt.getTime()
}

export interface SourceFidelityOptions {
  otherLanguage?: boolean
  /** Mốc đã chốt cùng binding của version (bản in lại của version). Có ⇒ không đọc profile hiện tại. */
  anchor?: FidelityAnchor | null
  /** Version đã lưu nhưng chưa có mốc: thời điểm tạo — để bỏ qua các lần đổi mẫu xảy ra sau đó. */
  versionCreatedAt?: Date
  /** Đoạn hướng dẫn đã xoá chốt trong binding của version (bản in lại của version). Thiếu ⇒ không đoạn nào (version cũ). */
  removed?: readonly RemovedBlockRef[] | null
}

/** Hàm thuần (tiêm `renderImported`) — tách riêng để test `importedSectionIds` không cần DB (FLF-468 lát A). */
export const fidelityFrom = async (
  current: RenderedDocument,
  renderImported: (spine: Spine) => Promise<RenderedDocument>,
  imported: Spine | null,
  anchorById: boolean,
  rearrange: LayoutRearrange | null = null,
  removed: readonly RemovedBlockRef[] | null = null
): Promise<SourceFidelity> => {
  const extra = rearrange ? { rearrange } : {}
  // Đang dựng chính bản 0.1 từ Spine vừa import ⇒ mọi mục nguyên vẹn, không mục nào có thể "đã xoá so với lúc import"
  if (!imported) {
    const ids = new Set(current.sections.map((s) => s.id))
    return { keepSource: ids, importedSectionIds: ids, ...extra }
  }
  const importedDoc = await renderImported(withoutRemovedBlocks(imported, removed))
  return { keepSource: pristineSectionIds(current, importedDoc, { anchorById }), importedSectionIds: new Set(importedDoc.sections.map((s) => s.id)), ...extra }
}

/**
 * Độ trung thành với file nền cho một bản in. `renderImported` dựng Spine lúc import bằng **đúng** cách dựng `current`.
 * Không phải dự án có sẵn / khác ngôn ngữ file ⇒ `undefined` (đường cũ). In lại một version: truyền `anchor` của binding
 * (hoặc `versionCreatedAt` khi version chưa có mốc) để không phụ thuộc lần đổi mẫu về sau.
 */
export const sourceFidelityFor = async (
  projectId: string,
  current: RenderedDocument,
  renderImported: (spine: Spine) => Promise<RenderedDocument>,
  opts: SourceFidelityOptions = {}
): Promise<SourceFidelity | undefined> => {
  if (opts.otherLanguage) return undefined
  const [project, profile] = await loadFacts(projectId)
  // FLF-416 chế độ 4: sắp lại bố cục theo dữ liệu hiện tại của dự án (bố cục, không phải mốc nguyên vẹn)
  const rearrange = rearrangeOf(project, profile, await spineForLayoutCheck(projectId, profile))
  if (opts.anchor) {
    if (!opts.anchor.source_based) return undefined
    return fidelityFrom(current, renderImported, await anchorSpineOf(projectId, opts.anchor), opts.anchor.by_id, rearrange, opts.removed ?? null)
  }
  const legacy = !!opts.versionCreatedAt && (await migratedAfter(projectId, opts.versionCreatedAt))
  if (!sourceBasedFrom(project, legacy && profile ? { ...profile, migrated_base_at: null } : profile)) return undefined
  const migrated = legacy ? null : await migratedBaseOf(projectId)
  const imported = migrated?.spine ?? (await flow2EntrySpineOf(projectId)) ?? (await importedSpineOf(projectId))
  // Version cũ chưa có mốc (`versionCreatedAt`) có trước mọi lần xoá đoạn hướng dẫn gần đây ⇒ không áp; bản làm việc theo profile hiện tại
  return fidelityFrom(current, renderImported, imported, !!migrated, rearrange, opts.versionCreatedAt ? null : (profile?.removed_blocks ?? null))
}
