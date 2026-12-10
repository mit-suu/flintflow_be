/**
 * FLF-545: chế độ 3/4 (file giữ khung còn thiếu mục) không bao giờ có bản gốc 0.1 ⇒ phần tử "của file" (luật FLF-511: không vẽ
 * thêm loại hình file không có) phải là danh sách chụp lúc file vào `incomplete`, không phải mọi phần tử đang có trong Spine.
 * Phần tử thêm sau đó (Luồng 2, op-engine) vẽ đủ class / sequence / activity; dự án chế độ 3/4 cũ (chưa có danh sách) không lọc.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"
vi.mock("../../src/shared/ai/providers/llm.router.js", async () => (await import("../helpers/mock-llm.js")).mockLlmRouterModule())
import mongoose from "mongoose"
import { mockOverrides, resetMockLlm } from "../helpers/mock-llm.js"
import { fakeMode1 } from "../helpers/mode1.js"
import { finishReviewIfPending, importAtBaselining } from "../helpers/mode1-import-p4.js"
import { p, styled } from "../../src/modules/docx-ooxml/testing/make-docx.js"
import { startFinalize, waitForFinalize } from "../../src/modules/import/finalize-jobs.js"
import { ImportedDocument } from "../../src/modules/import/imported-document.model.js"
import { applyTransaction } from "../../src/modules/spine/op-engine.js"
import { loadRenderContext } from "../../src/modules/diagram/render-context.js"
import { notFromFile } from "../../src/shared/diagram/erd-notation.js"
import { renderClass } from "../../src/modules/diagram/renderers/class.renderer.js"
import * as spineRepository from "../../src/modules/spine/spine.repository.js"
import { stripRecord } from "../../src/modules/import/check.service.js"

beforeEach(() => {
  resetMockLlm()
  mockOverrides.next = fakeMode1
})

const version = async (projectId: string) => (await spineRepository.get(projectId))!.spine_version

/** File giữ khung (`template_intent = fixed`) còn thiếu một mục ⇒ finalize dừng `incomplete` ⇒ Luồng 2. */
const toFlow2 = async () => {
  const ctx = await importAtBaselining({ srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") } })
  await mongoose.connection.db!
    .collection("projects")
    .updateOne({ _id: new mongoose.Types.ObjectId(ctx.projectId) }, { $set: { template_intent: "fixed", start_kind: "new" } })
  await startFinalize(ctx.projectId, ctx.userId, { import_id: ctx.importId, base_version: await version(ctx.projectId) })
  await waitForFinalize(ctx.importId)
  await finishReviewIfPending(ctx.projectId, ctx.userId, ctx.importId)
  expect((await ImportedDocument.findById(ctx.importId))!.status).toBe("drafting")
  return ctx
}

describe("FLF-545 phần tử của file ở chế độ 3/4", () => {
  it("chụp danh sách lúc vào incomplete; phần tử thêm sau Luồng 2 không bị coi là của file và có class / sequence", async () => {
    const { projectId, userId, importId } = await toFlow2()
    const saved = (await ImportedDocument.findById(importId).lean())!.file_element_ids!
    const atFlow2 = stripRecord((await spineRepository.get(projectId))!)
    expect(saved.use_cases).toEqual(atFlow2.use_cases.map((u) => u.id).sort())
    expect(saved.entities).toEqual(atFlow2.entities.map((e) => e.id).sort())
    expect(saved.functions).toEqual(atFlow2.functions.map((f) => f.id).sort())

    // Luồng 2 soạn thêm: một entity mới gắn feature đã có, một function mới — qua op-engine như step của pipeline
    const feature = atFlow2.features[0]
    expect(feature, "file mẫu phải có feature").toBeDefined()
    const fn = atFlow2.functions[0]
    expect(fn, "file mẫu phải có function").toBeDefined()
    await applyTransaction(projectId, {
      base_version: await version(projectId),
      by: userId,
      reason: "test: Luồng 2 soạn thêm",
      step_id: null,
      ops: [
        {
          op: "add",
          path: "entities[]",
          value: { id: "E90", name: "Drafted Ledger", description: "Drafted in Flow 2.", relations: [], root: true, feature_ids: [feature!.id], attributes: [{ name: "ledgerId", kind: "key", required: true }] }
        },
        { op: "add", path: "functions[]", value: { ...fn!, id: "F90", name: "Drafted function", order: Math.max(...atFlow2.functions.map((f) => f.order ?? 0)) + 1 } }
      ]
    })

    const context = await loadRenderContext(projectId)
    expect(context.fileEntityIds).toEqual(saved.entities)
    expect(context.fileFunctionIds).toEqual(saved.functions)
    expect(context.fileUseCaseIds).toEqual(saved.use_cases)
    expect(context.fileEntityIds).not.toContain("E90")
    expect(context.fileFunctionIds).not.toContain("F90")

    // Sequence: function mới được vẽ, function của file vẫn theo luật FLF-511
    expect(notFromFile("sequence", context)("F90")).toBe(true)
    expect(notFromFile("sequence", context)(fn!.id)).toBe(context.fileDiagramKinds?.includes("sequence") ?? false)
    // Class: feature có entity mới có hình
    const spine = stripRecord((await spineRepository.get(projectId))!)
    const classParts = renderClass(spine, null, undefined, context)
    expect(classParts.map((part) => part.owner_id)).toContain(feature!.id)
  })

  it("dự án chế độ 3/4 từ trước khi có danh sách ⇒ không lọc phần tử nào", async () => {
    const { projectId, importId } = await toFlow2()
    await ImportedDocument.updateOne({ _id: importId }, { $set: { file_element_ids: null } })
    const context = await loadRenderContext(projectId)
    expect(context.fileUseCaseIds).toBeUndefined()
    expect(context.fileEntityIds).toBeUndefined()
    expect(context.fileFunctionIds).toBeUndefined()
  })
})
