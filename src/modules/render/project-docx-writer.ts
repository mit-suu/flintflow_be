import { ApiError } from "../../shared/utils/api-error.js"
import { docFileStore } from "../doc-version/doc-file.store.js"
import { ImportedDocument } from "../import/imported-document.model.js"
import { TemplateProfile } from "../import/template-profile.model.js"
import { Project } from "../project/project.model.js"
import type { TemplateIntent } from "../project/project.model.js"
import { writeDocx, type WriteDocxOptions } from "./docx-writer.js"
import type { RenderedDocument } from "./rendered-document.types.js"
import { writeTemplateDocx } from "./template-docx-writer.js"
import type { HeadingMapEntry, LayoutEntry } from "../import/template-profile.model.js"
import { createHash } from "node:crypto"
import { parseDocument } from "../import/parse.service.js"
import { bindFixedTemplateHeadings } from "../import/content-slots.js"
import { repairFixedTemplateLayout, type TemplateLayout } from "./layout-sections.js"
import { templateLayoutFromBinding, type TemplateSourceBinding } from "../doc-version/template-source-binding.js"
import { DocxPackage, MAIN_PART, addDraftWatermark } from "../docx-ooxml/index.js"
import { figureTableListKind } from "../../shared/utils/figure-table-lists.js"
import { refreshFigureTableLists } from "./figure-table-list-docx.js"
import { withFigureTableListPages } from "./figure-table-list-pages.js"
import type { SourceFidelity } from "./source-fidelity.js"
import { stripTemplateTextLegacy, stripTemplateTextNow } from "./strip-template-text.js"

const unavailable = () => new ApiError(
  409,
  "Chưa tìm thấy file mẫu gốc để giữ đúng định dạng. Vui lòng tải lại mẫu trước khi xuất tài liệu.",
  "TEMPLATE_LAYOUT_UNAVAILABLE"
)

/** buildLayout cấp custom:* cho heading chưa map/lặp; dùng id cuối cùng của layout để điền đúng chỗ. */
export const templateHeadingMap = (
  headings: readonly Pick<HeadingMapEntry, "block_id" | "heading_text" | "section_id">[],
  layout: readonly LayoutEntry[]
): { block_id: string; section_id: string }[] => {
  const mapped = headings.map((h) => ({ block_id: h.block_id, section_id: h.section_id }))
  const used = new Set<number>()
  for (const entry of [...layout].sort((a, b) => a.order - b.order)) {
    if (!entry.heading_text.trim()) continue // phần nối đã được assemble gộp vào mục cha
    const index = headings.findIndex((h, i) => !used.has(i) && h.heading_text.trim() === entry.heading_text.trim())
    if (index < 0) throw unavailable()
    mapped[index].section_id = entry.section_id
    used.add(index)
  }
  return mapped
}

const isTemplateContext = (source: unknown): source is FixedTemplateContext =>
  !!source && typeof source === "object" && Buffer.isBuffer((source as { template?: unknown }).template)

/** Bản làm việc mang watermark DRAFT (cùng điều kiện `writeDocx`): chỉ thêm shape chữ mờ vào header, file nền giữ nguyên. */
const withDraftWatermark = async (doc: RenderedDocument, filled: Buffer): Promise<Buffer> => {
  if (doc.source !== "draft" && doc.watermark !== "DRAFT") return filled
  const pkg = await DocxPackage.load(filled)
  await addDraftWatermark(pkg)
  return pkg.toBuffer()
}

/**
 * Bản in mẫu chuẩn (`writeDocx`) của dự án có mục danh mục hình / bảng (heading của file upload): writer dựng mục đó thành heading
 * rỗng ⇒ dựng danh sách từ tên hình / tên bảng của bản in như writer theo file gốc. Không có mục đó ⇒ trả nguyên, không mở lại gói.
 */
const withFigureTableLists = async (doc: RenderedDocument, written: Buffer): Promise<Buffer> => {
  if (!doc.sections.some((s) => figureTableListKind(s.heading))) return written
  const pkg = await DocxPackage.load(written)
  const xml = await pkg.requireXml(MAIN_PART)
  if (refreshFigureTableLists(xml) === 0) return written
  return pkg.toBuffer()
}

const writeStandardDocx = async (doc: RenderedDocument, options: WriteDocxOptions): Promise<Buffer> =>
  withFigureTableLists(doc, await writeDocx(doc, options))

/**
 * Cùng một đường xuất cho Word, PDF và file version: mẫu bắt buộc luôn lấy DOCX upload làm nền.
 * `fidelity` (dự án "Upload SRS có sẵn", `source-fidelity.ts`): file upload là nền, mục nguyên vẹn in nguyên văn.
 * - theo mẫu cố định ⇒ writer mẫu + `keepSource`;
 * - cấu trúc FlintFlow (chế độ 1) ⇒ writer mẫu với mapping của profile (không gán lại kiểu mẫu bắt buộc); file nền
 *   không điền an toàn được ⇒ writer FPT như trước.
 */
export interface ProjectDocxOptions extends WriteDocxOptions {
  /**
   * Ghi sẵn số trang của danh mục hình / bảng (một lượt dàn trang qua Gotenberg, `figure-table-list-pages.ts`). Mặc định bật; xuất PDF
   * tắt — LibreOffice tự tính `PAGEREF` khi chuyển, khỏi dàn trang hai lần.
   */
  listPageNumbers?: boolean
}

export const writeProjectDocx = async (
  doc: RenderedDocument,
  { listPageNumbers = true, ...options }: ProjectDocxOptions = {},
  templateIntent?: TemplateIntent | null,
  source?: TemplateSourceBinding | FixedTemplateContext | null,
  fidelity?: SourceFidelity
): Promise<Buffer> => {
  const written = await writeProjectDocxFile(doc, options, templateIntent, source, fidelity)
  return listPageNumbers ? withFigureTableListPages(written) : written
}

const writeProjectDocxFile = async (
  doc: RenderedDocument,
  options: WriteDocxOptions = {},
  templateIntent?: TemplateIntent | null,
  /** FLF-377: bên gọi đã nạp `loadFixedTemplateContext` (dựng tài liệu cần layout của mẫu) thì truyền nguyên context — không tải lại file mẫu. */
  source?: TemplateSourceBinding | FixedTemplateContext | null,
  fidelity?: SourceFidelity
): Promise<Buffer> => {
  const intent = templateIntent === undefined
    ? (await Project.findById(doc.projectId, { template_intent: 1 }).lean())?.template_intent
    : templateIntent
  if (intent !== "fixed") {
    if (!fidelity) return writeStandardDocx(doc, options)
    try {
      const context = await loadFixedTemplateContext(doc.projectId, undefined, { rebind: false })
      const filled = await writeTemplateDocx(doc, context.template, context.headingMap, context.binding.table_map, { ...sourceWriteOptions(fidelity, context.binding), language: options.language })
      return await withDraftWatermark(doc, filled)
    } catch (err) {
      if ((err as { code?: string }).code !== "TEMPLATE_LAYOUT_UNAVAILABLE") throw err
      console.warn(`[project-docx] Dự án ${doc.projectId}: không dùng được file upload làm nền (${String((err as { meta?: { reason?: string } }).meta?.reason ?? (err as Error).message)}) ⇒ bản in FPT`)
      return writeStandardDocx(doc, options)
    }
  }

  const context = isTemplateContext(source) ? source : await loadFixedTemplateContext(doc.projectId, source)
  // FLF-378 (luồng C): file upload là khung mẫu (`isTemplateFile`) — chữ hướng dẫn / ví dụ của mẫu không vào bản in.
  // Version đã ghi mang cờ này trong binding (chốt lúc ghi) nên đổi mẫu về sau không đổi bản in của nó
  const strip = context.binding.strip_template_text ?? (await stripTemplateTextLegacy(doc.projectId))
  const filled = await writeTemplateDocx(doc, context.template, context.headingMap, context.binding.table_map, {
    ...(fidelity ? sourceWriteOptions(fidelity, context.binding) : {}),
    language: options.language,
    stripTemplateText: strip
  })
  return withDraftWatermark(doc, filled)
}

const sourceWriteOptions = (fidelity: SourceFidelity, binding: Pick<TemplateSourceBinding, "legacy_record_of_changes">) => ({
  keepSource: fidelity.keepSource,
  importedSectionIds: fidelity.importedSectionIds,
  legacyRecordCount: binding.legacy_record_of_changes?.length ?? 0,
  // FLF-416 chế độ 4: chèn mục FPT soạn thêm thành heading mới, mục Ngoài phạm vi xuống cuối
  ...(fidelity.rearrange ? { rearrange: fidelity.rearrange } : {})
})

export interface FixedTemplateContext {
  template: Buffer
  binding: TemplateSourceBinding
  layout: TemplateLayout
  headingMap: { block_id: string; section_id: string }[]
}

/**
 * Bug #1 (FLF-447 test): đoạn nguyên văn (`section_segments`) của binding version. Binding ghi trước khi có field này (`undefined`)
 * ⇒ mượn đoạn của profile hiện tại **chỉ khi** profile vẫn trỏ đúng file nguồn của version (cùng sha256 nguồn) — đổi mẫu / tải lại
 * file khác thì không mượn (in như cũ). Binding mới luôn mang mảng (có thể rỗng) ⇒ dùng nguyên.
 */
export const bindingSegments = async (
  projectId: string,
  binding: Pick<TemplateSourceBinding, "section_segments">,
  sourceSha: string
): Promise<TemplateSourceBinding["section_segments"]> => {
  if (binding.section_segments !== undefined) return binding.section_segments
  const current = (await TemplateProfile.findOne({ projectId }, { section_segments: 1, source_sha256: 1 }).lean()) as
    | { section_segments?: TemplateSourceBinding["section_segments"]; source_sha256?: string | null }
    | null
  if (!current?.section_segments?.length || !current.source_sha256 || current.source_sha256 !== sourceSha) return undefined
  return current.section_segments
}

/** Repair legacy heading/layout omissions from the retained source before assembly, never from cached rendered text. */
export const loadFixedTemplateContext = async (
  projectId: string,
  sourceBinding?: TemplateSourceBinding | null,
  opts: { rebind?: boolean } = {}
): Promise<FixedTemplateContext> => {
  if (sourceBinding === null) throw unavailable()
  const profile = sourceBinding ?? await TemplateProfile.findOne({ projectId }).lean()
  if (!profile?.layout?.length || !profile.heading_map?.length) throw unavailable()
  let ref = profile.source_file_ref
  let recoveredTemplate: Buffer | undefined
  // Legacy profiles: prove the source by its raw hash AND every recorded heading anchor.
  // Multiple different matching sources are ambiguous; never pick the latest upload.
  if (!ref) {
    const imports = await ImportedDocument.find({
      projectId,
      file_ref: { $ne: null },
      "preflight.status": "accepted",
      status: { $in: ["baselining", "incomplete", "drafting", "checking", "gap_review", "delivered", "change_requested"] }
    }, { file_ref: 1, sha256: 1 }).lean()
    const matches = new Map<string, { ref: string; data: Buffer }>()
    for (const imported of imports) {
      if (!imported.file_ref) continue
      try {
        const data = await docFileStore().load(imported.file_ref)
        const hash = createHash("sha256").update(data).digest("hex")
        if (imported.sha256 !== hash) continue
        const { blocks } = await parseDocument(data)
        if (!profile.heading_map.every((h) => blocks.some((b) => b.kind === "heading" && b.block_id === h.block_id && b.text.trim() === h.heading_text.trim()))) continue
        matches.set(hash, { ref: imported.file_ref, data })
      } catch { /* Invalid candidates cannot be the source authority. */ }
    }
    if (matches.size !== 1) throw unavailable()
    const [match] = matches.values()
    ref = match.ref
    recoveredTemplate = match.data
  }
  if (!ref) throw unavailable()
  let template: Buffer
  try {
    template = recoveredTemplate ?? await docFileStore().load(ref)
  } catch {
    throw unavailable()
  }
  const sha = createHash("sha256").update(template).digest("hex")
  if (profile.source_sha256 && profile.source_sha256 !== sha) throw unavailable()
  const parsed = await parseDocument(template)
  const sourceHeadings = parsed.blocks.filter((b) => b.kind === "heading")
  const entries = sourceHeadings.map((heading) => {
    const mapped = profile.heading_map.find((h) => h.block_id === heading.block_id && h.heading_text.trim() === heading.text.trim())
    if (!mapped) throw unavailable()
    return { ...mapped, heading_text: heading.text, level: heading.level ?? 1 }
  })
  // Dự án có sẵn theo cấu trúc FlintFlow (`rebind: false`): giữ đúng mapping lúc import, không gán lại kiểu mẫu bắt buộc
  const rebind = opts.rebind ?? true
  const bound = rebind ? bindFixedTemplateHeadings(entries) : entries
  const repaired = rebind ? repairFixedTemplateLayout(profile.layout, bound) : profile.layout
  // Bản in hiện tại (không truyền binding đã lưu): chốt cờ theo trạng thái hiện tại; binding đã lưu mà thiếu cờ ⇒ đường snapshot (`stripTemplateTextLegacy`)
  const strip_template_text = sourceBinding ? undefined : await stripTemplateTextNow(projectId)
  const section_segments = sourceBinding ? await bindingSegments(projectId, sourceBinding, sha) : undefined
  const binding = {
    ...profile, source_file_ref: ref, source_sha256: sha, layout: repaired,
    ...(strip_template_text === undefined ? {} : { strip_template_text }),
    ...(section_segments ? { section_segments } : {})
  } as TemplateSourceBinding
  return {
    template, binding, layout: templateLayoutFromBinding(binding),
    headingMap: templateHeadingMap(bound, repaired)
  }
}
