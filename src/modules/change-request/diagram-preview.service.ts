/**
 * Hình xem trước cho vị trí "sơ đồ gốc" của CR (§4.13): sơ đồ FlintFlow sẽ thay ảnh gốc, vẽ từ dữ liệu SAU CR (chạy khô các
 * đề xuất của CR, không ghi Spine, không lưu file, không gọi AI), và ảnh gốc đang giữ ở chỗ đó. Người duyệt so hai hình trước
 * khi chọn "Thay hình" hay "Giữ hình gốc" — trước đây thẻ chỉ có một dòng chữ "thay bằng sơ đồ FlintFlow vẽ lại".
 */

import type { LlmImage } from "../../shared/ai/providers/provider.types.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { compileSvg, compileWithFix, defaultDeps, type DiagramServiceDeps } from "../diagram/diagram.service.js"
import { renderKind } from "../diagram/renderers/index.js"
import { stripRecord } from "../import/check.service.js"
import { Mode1Error } from "../import/mode1.errors.js"
import { loadImportImage } from "../render/import-media.js"
import { OWNER_KIND_ORIGINAL_SLOT, originalDiagramOf, originalSlots } from "../spine/original-diagram.js"
import * as spineRepository from "../spine/spine.repository.js"
import type { CustomBlock, CustomSection, OriginalDiagramKind, Spine } from "../spine/spine.types.js"
import { ChangeLocation } from "./change-location.model.js"
import type { IChangeRequest } from "./change-request.model.js"
import { isDiagramLocation, spineAfterAllLocations, spineAfterCr } from "./diagram-location.js"
import { elementValue } from "./spine-location.js"

export const DIAGRAM_PREVIEW_FAILED = "DIAGRAM_PREVIEW_FAILED"

/**
 * `after` = sơ đồ FlintFlow vẽ từ dữ liệu sau CR; `original` = ảnh gốc của file đang giữ ở chỗ đó.
 * So sánh 3 cột của "hai người sửa cùng lúc" (BF §3.2) — mỗi cột là đúng hình người dùng thấy ở bản đó:
 * `at_proposal` = hình của chỗ đó lúc AI soạn (ảnh gốc theo bản chụp trong xung đột), `current` = hình hiện tại (ảnh gốc nếu
 * còn, đã thành chỗ vẽ lại thì sơ đồ FlintFlow vẽ từ dữ liệu hiện tại). `slot` của hai variant này đếm theo khối của chính bản đó.
 */
export type DiagramPreviewVariant = "after" | "original" | "at_proposal" | "current"

export interface DiagramPreview {
  image: Buffer
  mime: "image/png" | "image/jpeg"
  /** Số phần của loại sơ đồ (use case tách theo feature ⇒ nhiều hình); FE lấy lần lượt theo `part`. Ảnh gốc luôn 1. */
  parts: number
}

export interface DiagramPreviewDeps extends DiagramServiceDeps {
  loadOriginalImage: (projectId: string, part: string) => Promise<LlmImage | null>
}

/**
 * FLF-511: khối của MỘT chỗ theo khoá `slot` (`<custom_id>:<thứ tự>`) trong phần nối `custom`; không có `slot` ⇒ khối đầu tiên
 * khớp (loại, chủ) giữ ảnh gốc như §4.13. Hàm thuần.
 */
export const findPreviewBlock = (spine: Pick<Spine, "custom_sections">, custom: CustomSection, kind: OriginalDiagramKind, ownerId: string | null, slot?: string): CustomBlock | undefined => {
  if (slot) {
    const found = originalSlots({ custom_sections: spine.custom_sections.filter((c) => c.id === custom.id) }, kind).find((s) => s.key === slot)
    return found ? custom.blocks[found.blockIndex] : undefined
  }
  return custom.blocks.find((b) => {
    const d = originalDiagramOf(b)
    return !!d && d.kind === kind && (d.owner_id ?? null) === ownerId
  })
}

/**
 * FLF-511: phần của đúng chỗ `slot` trong kết quả renderer (phần mang `owner_kind = original_slot`, `owner_id = slot`, theo
 * thứ tự của chỗ). Không có `slot` ⇒ mọi phần như cũ.
 */
export const partsOfSlot = <T extends { owner_kind?: string | null; owner_id?: string | null }>(rendered: readonly T[], slot?: string): T[] =>
  slot ? rendered.filter((d) => d.owner_kind === OWNER_KIND_ORIGINAL_SLOT && d.owner_id === slot) : [...rendered]

const previewDeps = (): DiagramPreviewDeps => ({ ...defaultDeps(), loadOriginalImage: loadImportImage })

/**
 * Hình của vị trí `locationId` cho sơ đồ loại `kind` (chủ `ownerId` với loại gắn phần tử). `after`: phần `part` của sơ đồ
 * FlintFlow sau CR. Vị trí không phải sơ đồ gốc / không giữ ảnh loại đó ⇒ 404; vẽ lỗi (máy chủ vẽ hình, lỗi bố cục) ⇒ 422.
 */
export const diagramPreview = async (
  cr: Pick<IChangeRequest, "projectId" | "cr_id">,
  locationId: string,
  kind: OriginalDiagramKind,
  ownerId: string | null,
  options: { part?: number; variant?: DiagramPreviewVariant; slot?: string } = {},
  deps: DiagramPreviewDeps = previewDeps()
): Promise<DiagramPreview> => {
  const projectId = String(cr.projectId)
  const record = await spineRepository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  const spine = stripRecord(record)
  const locations = await ChangeLocation.find({ projectId: cr.projectId, cr_id: cr.cr_id })
  const loc = locations.find((l) => l.location_id === locationId)
  const custom = loc && isDiagramLocation(loc) ? (elementValue(spine, loc.path) as CustomSection | undefined) : undefined

  if (options.variant === "at_proposal") {
    const snapshot = loc && isDiagramLocation(loc) ? parseSection(loc.conflict?.at_proposal_text) : undefined
    const block = snapshot ? findPreviewBlock({ custom_sections: [snapshot] }, snapshot, kind, ownerId, options.slot) : undefined
    // Lúc AI soạn chỗ này đã là chỗ vẽ lại (không còn ảnh gốc): dữ liệu lúc đó không còn để vẽ lại ⇒ FE in chữ thay ảnh
    return originalImage(projectId, block, deps)
  }
  if (options.variant === "current") {
    // Không có `slot`: chỗ đã thành chỗ vẽ lại (bỏ ảnh) không còn là "hình gốc" ⇒ tìm theo khối hình cùng loại, cùng chủ
    const block = custom
      ? (findPreviewBlock(spine, custom, kind, ownerId, options.slot) ??
        (options.slot ? undefined : custom.blocks.find((b) => b.kind === "image" && b.diagram?.kind === kind && (b.diagram.owner_id ?? null) === ownerId)))
      : undefined
    if (!block) throw new Mode1Error("CR_LOCATION_NOT_FOUND", "Chỗ này không giữ hình gốc loại sơ đồ đó")
    if (block.image_ref) return originalImage(projectId, block, deps)
    return renderPreview(projectId, spine, kind, ownerId, options.part, options.slot, deps)
  }

  const block = custom ? findPreviewBlock(spine, custom, kind, ownerId, options.slot) : undefined
  // Chỗ mới chèn (hoặc chỗ chỉ còn là giữ chỗ) chưa có trong Spine hiện tại: chỉ xem được hình sau CR
  const slotInAfter = options.slot && options.variant !== "original" && custom ? originalSlots(spineAfterAllLocations(spine, locations), kind).some((s) => s.key === options.slot && s.customId === custom.id) : false
  if (!block && !slotInAfter) throw new Mode1Error("CR_LOCATION_NOT_FOUND", "Chỗ này không giữ hình gốc loại sơ đồ đó")

  if (options.variant === "original") return originalImage(projectId, block, deps)

  // Có `slot`: áp cả đề xuất của vị trí sơ đồ (khối giữ chỗ / chỗ mới) rồi lấy đúng phần của chỗ đó
  const after = options.slot ? spineAfterAllLocations(spine, locations) : spineAfterCr(spine, locations)
  return renderPreview(projectId, after, kind, ownerId, options.part, options.slot, deps)
}

const parseSection = (text: string | null | undefined): CustomSection | undefined => {
  if (!text) return undefined
  try {
    const value = JSON.parse(text) as CustomSection
    return Array.isArray(value?.blocks) ? value : undefined
  } catch {
    return undefined
  }
}

/** Ảnh gốc của file ở khối `block` (không có ảnh / không đọc được ⇒ 404). */
const originalImage = async (projectId: string, block: CustomBlock | undefined, deps: DiagramPreviewDeps): Promise<DiagramPreview> => {
  const image = block?.image_ref ? await deps.loadOriginalImage(projectId, block.image_ref) : null
  if (!image) throw new ApiError(404, "Không đọc được ảnh gốc của tài liệu", DIAGRAM_PREVIEW_FAILED)
  return { image: Buffer.from(image.data, "base64"), mime: image.mime === "image/jpeg" ? "image/jpeg" : "image/png", parts: 1 }
}

/** Sơ đồ FlintFlow vẽ từ `source` (phần `part`, chỉ phần của chỗ `slot` khi có). */
const renderPreview = async (
  projectId: string,
  source: Spine,
  kind: OriginalDiagramKind,
  ownerId: string | null,
  part: number | undefined,
  slot: string | undefined,
  deps: DiagramPreviewDeps
): Promise<DiagramPreview> => {
  const rendered = partsOfSlot(renderKind(source, kind, ownerId, await deps.renderContext(projectId)), slot)
  const chosen = rendered[part ?? 0]
  if (!chosen) throw new ApiError(404, "Sơ đồ này không có dữ liệu để vẽ", DIAGRAM_PREVIEW_FAILED)
  const compiled = chosen.format === "svg" ? await compileSvg(chosen, deps) : await compileWithFix(kind, chosen.source, deps)
  if (!compiled.ok) throw new ApiError(422, "Chưa vẽ được hình xem trước - máy chủ vẽ hình chưa sẵn sàng hoặc sơ đồ lỗi bố cục", DIAGRAM_PREVIEW_FAILED)
  try {
    return { image: compiled.png ?? (await deps.renderPng(compiled.source)), mime: "image/png", parts: rendered.length }
  } catch {
    throw new ApiError(422, "Chưa vẽ được hình xem trước - máy chủ vẽ hình chưa sẵn sàng", DIAGRAM_PREVIEW_FAILED)
  }
}
