/**
 * Dữ liệu ngoài Spine mà hình cần khi vẽ / so hash (`RenderContext`): ký pháp ERD, theme mockup màn và trạng thái mockup ảnh gốc của dự án. Nạp theo `projectId`
 * ở mọi nơi vẽ hoặc kiểm `diagram_stale` — thiếu field / chưa nối DB ⇒ mặc định (`chen`).
 */

import mongoose from "mongoose"
import { erdNotationOf, type RenderContext } from "../../shared/diagram/erd-notation.js"
import { screenMockupsOf, screenThemeOf } from "../../shared/diagram/screen-theme.js"
import { sequenceLevelOf } from "../../shared/diagram/sequence-level.js"
import { Project } from "../project/project.model.js"
import { diagramIncluded, stateMachineAllowed } from "../../shared/diagram/diagram-inclusion.js"
import { TemplateProfile } from "../import/template-profile.model.js"
import { Spine } from "../spine/spine.model.js"
import { Baseline } from "../spine/baseline.model.js"
import { fileDiagramKinds } from "../spine/original-diagram.js"
import type { Spine as SpineDoc } from "../spine/spine.types.js"
import { IMPORT_STATUSES } from "../import/import.state.js"

/** Phần tử có sẵn trong file upload: use case + entity + function. */
interface FileIds {
  useCases: string[]
  entities: string[]
  functions: string[]
}

/** Id của snapshot baseline `imported` (bất biến) — nhớ theo `snapshot_ref`, khỏi đọc lại cả Spine snapshot. */
const importedIds = new Map<string, FileIds>()

type IdList = { id: string }[] | undefined
const idsOf = (items: IdList): string[] => (items ?? []).map((x) => x.id).sort()

/**
 * Import chưa qua finalize (chế độ 1 vẽ hình trước lúc tạo 0.1, hoặc chế độ 3/4 đổi nhãn đọc lại từ `incomplete`): Spine lúc này
 * chỉ có phần tử của file — đổi nhãn bị chặn từ `reviewing` / `drafting` trở đi. `preflight_rejected` là trạng thái cuối, không tính.
 */
const RUNNING_IMPORT = new Set<string>(IMPORT_STATUSES.slice(0, IMPORT_STATUSES.indexOf("incomplete")).filter((s) => s !== "preflight_rejected"))

/**
 * Quyết định phần tử của file khi chưa có snapshot `imported` (hàm thuần, FLF-545). Thứ tự: import còn đang chạy ⇒ Spine hiện
 * tại (kể cả khi đã có danh sách cũ: đổi nhãn có thể đọc thêm phần tử của file) ⇒ danh sách chụp lúc file vào `incomplete`
 * (chế độ 3/4) ⇒ còn lại (dự án không import, dự án chế độ 3/4 từ trước khi có danh sách) ⇒ `undefined` = không lọc. Không suy
 * từ Spine hiện tại sau Luồng 2: phần AI soạn không phải của file.
 */
export const fileIdsFrom = (input: {
  importDoc: { status?: string | null; file_element_ids?: { use_cases?: string[]; entities?: string[]; functions?: string[] } | null } | null
  spine: { use_cases?: IdList; entities?: IdList; functions?: IdList }
}): FileIds | undefined => {
  const { importDoc, spine } = input
  if (!importDoc) return undefined
  if (importDoc.status && RUNNING_IMPORT.has(importDoc.status)) return { useCases: idsOf(spine.use_cases), entities: idsOf(spine.entities), functions: idsOf(spine.functions) }
  const saved = importDoc.file_element_ids
  if (saved) return { useCases: [...(saved.use_cases ?? [])].sort(), entities: [...(saved.entities ?? [])].sort(), functions: [...(saved.functions ?? [])].sort() }
  return undefined
}

/**
 * Use case + entity + function có sẵn trong file upload (`RenderContext.fileUseCaseIds` / `fileEntityIds` / `fileFunctionIds`): có baseline `imported` ⇒ của
 * snapshot đó; chưa có ⇒ theo `fileIdsFrom` với lần import mới nhất của dự án.
 */
const fileIdsOf = async (projectId: string): Promise<FileIds | undefined> => {
  const spine = (await Spine.findOne({ projectId }, { baselines: 1, "use_cases.id": 1, "entities.id": 1, "functions.id": 1 }).lean()) as
    | { baselines?: { type?: string; snapshot_ref?: string; at?: Date | string }[]; use_cases?: IdList; entities?: IdList; functions?: IdList }
    | null
  if (!spine) return undefined
  const imported = (spine.baselines ?? []).filter((b) => b.type === "imported" && b.snapshot_ref).sort((a, b) => String(a.at).localeCompare(String(b.at)))[0]
  if (imported?.snapshot_ref) {
    const cached = importedIds.get(imported.snapshot_ref)
    if (cached) return cached
    const snapshot = (await Baseline.findById(imported.snapshot_ref, { "snapshot.use_cases.id": 1, "snapshot.entities.id": 1, "snapshot.functions.id": 1 }).lean()) as
      | { snapshot?: { use_cases?: IdList; entities?: IdList; functions?: IdList } }
      | null
    if (snapshot) {
      const ids = { useCases: idsOf(snapshot.snapshot?.use_cases), entities: idsOf(snapshot.snapshot?.entities), functions: idsOf(snapshot.snapshot?.functions) }
      importedIds.set(imported.snapshot_ref, ids)
      return ids
    }
  }
  // Nạp khi cần: model kéo theo `project.model.js` (TEMPLATE_INTENTS) — module nạp render-context không phải đều có nó (mock test)
  const { ImportedDocument } = await import("../import/imported-document.model.js")
  const importDoc = (await ImportedDocument.findOne({ projectId, status: { $ne: "preflight_rejected" } }, { status: 1, file_element_ids: 1 }).sort({ createdAt: -1, _id: -1 }).lean()) as Parameters<
    typeof fileIdsFrom
  >[0]["importDoc"]
  return fileIdsFrom({ importDoc, spine })
}

/** Loại sơ đồ mỗi chủ một hình mà file upload đã có (`RenderContext.fileDiagramKinds`) — theo ảnh gốc nhận diện lúc import. */
const fileDiagramKindsFor = async (projectId: string): Promise<string[]> => {
  const spine = (await Spine.findOne({ projectId }, { custom_sections: 1 }).lean()) as Pick<SpineDoc, "custom_sections"> | null
  return spine ? fileDiagramKinds({ custom_sections: spine.custom_sections ?? [] }) : []
}

export const loadRenderContext = async (projectId: string): Promise<RenderContext> => {
  // Test đơn vị không nối Mongo: không chờ buffer của mongoose
  if (mongoose.connection.readyState !== 1 || !mongoose.isValidObjectId(projectId)) return {}
  const project = await Project.findById(projectId).select("erdNotation sequenceLevel screenTheme screenMockups classDiagram sequenceDiagram").lean()
  const profile = (await TemplateProfile.findOne({ projectId }, { template_family: 1 }).lean()) as { template_family?: string | null } | null
  const fileIds = await fileIdsOf(projectId)
  const fileDiagramKinds = fileIds ? await fileDiagramKindsFor(projectId) : []
  return {
    erdNotation: erdNotationOf(project),
    sequenceLevel: sequenceLevelOf(project),
    screenTheme: screenThemeOf(project),
    screenMockups: screenMockupsOf(project),
    // FLF-441: chỉ ghi khi dự án tắt — giữ nguyên context (và hash) của dự án cũ
    ...(diagramIncluded(project, "class") ? {} : { classDiagram: false }),
    ...(diagramIncluded(project, "sequence") ? {} : { sequenceDiagram: false }),
    // FLF-441: State Machine chỉ có ở mẫu IEEE — tạo SRS mới không tải mẫu / mẫu FPT ⇒ không vẽ
    ...(stateMachineAllowed(profile?.template_family) ? {} : { stateMachine: false }),
    // FLF-511: dự án upload — phần tử của file không sinh hình mà file không có (use case "Other", class, sequence, activity, state machine)
    ...(fileIds ? { fileUseCaseIds: fileIds.useCases, fileEntityIds: fileIds.entities, fileFunctionIds: fileIds.functions, fileDiagramKinds } : {})
  }
}
