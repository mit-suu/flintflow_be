/**
 * Sơ đồ gốc của người dùng (mode 1 v3 §4.13) trên Mongo + GridFS thật, AI giả:
 * upload SRS có hình use case vẽ sẵn ⇒ 0.1 giữ y hình ⇒ CR đổi tên use case ⇒ C-3 thêm vị trí "vẽ lại hình" (code, không
 * AI) ⇒ duyệt ⇒ 0.2 bỏ ảnh gốc (in sơ đồ FlintFlow); từ chối ⇒ giữ ảnh gốc + cờ vàng `original_diagram_stale`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import { seedFixture } from "../../setup.js"
import { CR_BODY, detail, promptsOf, resetCrMock } from "../../helpers/mode1-cr-p4.js"
import { createMode1Project, fakeCrClarify, mode1Api, promptLocations } from "../../helpers/mode1.js"
import { makeSrsDocx } from "../../../src/modules/import/testing/srs-fixture.js"
import { DocxPackage } from "../../../src/modules/docx-ooxml/index.js"
import { docFileStore } from "../../../src/modules/doc-version/doc-file.store.js"
import { DocVersion } from "../../../src/modules/doc-version/doc-version.model.js"
import { buildPlaceholderPng } from "../../../src/modules/render/diagram-placeholder.js"
import { clearImportMediaCache } from "../../../src/modules/render/import-media.js"
import * as spineRepository from "../../../src/modules/spine/spine.repository.js"
import { originalDiagramHash, scopeOf } from "../../../src/modules/spine/original-diagram.js"
import { stripRecord } from "../../../src/modules/import/check.service.js"
import { applyTransaction } from "../../../src/modules/spine/op-engine.js"

const PNG = buildPlaceholderPng(12, 7, 0x40)
const NEW_NAME = "Sign In"

/** C-2 ⇒ đích UC-02; C-4 đổi tên UC-02, còn lại không liên quan. Vị trí sơ đồ gốc không được gửi AI. */
const route = (p: string) => {
  if (p.includes("# CR Clarify")) return fakeCrClarify({ entity_paths: ["use_cases[id=UC-02]"], keywords: [] })(p)
  if (p.includes("# CR Propose"))
    return JSON.stringify({
      locations: promptLocations(p).map((l) =>
        l.path === "use_cases[id=UC-02]"
          ? { location_id: l.location_id, conclusion: "edit", reason: "Rename", spine_ops: [{ op: "set", path: `${l.path}.name`, value: NEW_NAME }] }
          : { location_id: l.location_id, conclusion: "not_related", reason: "Other", spine_ops: [] }
      )
    })
  return undefined
}

beforeEach(() => {
  resetCrMock(route)
  clearImportMediaCache()
})

const importWithDiagram = async () => {
  const seeded = await seedFixture("minimal")
  const projectId = await createMode1Project(seeded)
  const c = mode1Api(seeded, projectId)
  const id = (await c.upload(await makeSrsDocx({ images: [{ name: "image1.png", data: PNG, caption: "Figure 1 USECASE-IMG" }] }))).body.data.import.id as string
  // FLF-343: một lần Bắt đầu ⇒ I-4 ⇒ baseline 0.1 ⇒ kiểm tra
  const fin = await c.extractAndWait(id)
  expect(fin.res.status, JSON.stringify(fin.res.body.error)).toBe(200)
  expect(fin.run?.import.status).toBe("gap_review")
  return { projectId, c }
}

const mediaOf = async (projectId: string, version: string): Promise<Buffer[]> => {
  const v = (await DocVersion.findOne({ projectId, version }).lean())!
  const pkg = await DocxPackage.load(await docFileStore().load(v.file_ref))
  return Promise.all(pkg.partNames().filter((n) => n.startsWith("word/media/")).map(async (n) => (await pkg.binary(n))!))
}

const keptImages = async (projectId: string) =>
  (await spineRepository.get(projectId))!.custom_sections.flatMap((c) => c.blocks).filter((b) => b.kind === "image" && b.image_ref && b.diagram)
/** Bug #16: chỗ đặt hình vẽ lại (ảnh gốc đã bỏ, giữ vị trí) */
const redrawSlots = async (projectId: string) =>
  (await spineRepository.get(projectId))!.custom_sections.flatMap((c) => c.blocks).filter((b) => b.kind === "image" && !b.image_ref && b.diagram)

/** CR đổi tên UC-02 tới khi BA xác nhận (FLF-330: xác nhận = ghi); `keepOriginal` ⇒ BA bỏ riêng vị trí sơ đồ gốc trước. */
const renameToReview = async (c: ReturnType<typeof mode1Api>, opts: { keepOriginal?: boolean } = {}) => {
  const res = await c.post("/change-requests", { title: "Rename login", description: `Rename use case UC-02 to "${NEW_NAME}".`, ...CR_BODY })
  expect(res.status, JSON.stringify(res.body.error)).toBe(201)
  const cr = `/change-requests/${res.body.data.change_request.cr_id as string}`
  detail(await c.post(`${cr}/clarify`))
  const impact = detail(await c.post(`${cr}/impact`))
  const diagram = impact.locations.find((l) => l.found_by.includes("diagram"))
  expect(diagram, "C-3 phải thêm vị trí sơ đồ gốc").toBeTruthy()
  expect(diagram!.path).toMatch(/^custom_sections\[id=CS\d+\]$/)

  const proposed = detail(await c.post(`${cr}/propose`))
  // Vị trí sơ đồ gốc không vào prompt C-4: code tự kết luận
  expect(promptsOf("# CR Propose").flatMap(promptLocations).map((l) => l.path)).not.toContain(diagram!.path)
  const redraw = proposed.locations.find((l) => l.location_id === diagram!.location_id)!
  expect(redraw.conclusion).toBe("edit")
  // FLF-375 (B12): set cả mảng khối — bỏ ảnh gốc (và chú thích ngay sau nó nếu có), giữ văn xuôi khác
  expect(redraw.proposal?.spine_ops).toEqual([expect.objectContaining({ op: "set", path: `${diagram!.path}.blocks` })])
  const kept = (redraw.proposal!.spine_ops[0] as { value: { image_ref: string | null }[] }).value
  expect(kept.some((b) => b.image_ref === "word/media/image1.png")).toBe(false)

  // C-5: đổi tên use case + bỏ ảnh gốc không bị coi là phát sinh lỗi đỏ (hình vẽ lại ở 3.14)
  expect(detail(await c.post(`${cr}/verify`)).change_request.status).toBe("ready_to_submit")
  if (opts.keepOriginal) {
    detail(await c.patch(`${cr}/locations/${diagram!.location_id}`, { conclusion: "not_related", reason: "Giữ hình vẽ tay của khách" }))
    expect(detail(await c.post(`${cr}/verify`)).change_request.status).toBe("ready_to_submit")
  }
  const submitted = detail(await c.post(`${cr}/submit`))
  expect(submitted.change_request.status).toBe("written")
  return { cr, submitted }
}

describe("§4.13 sơ đồ gốc của người dùng", () => {
  it("0.1 giữ y hình use case của người dùng", async () => {
    const { projectId } = await importWithDiagram()
    expect(await keptImages(projectId)).toHaveLength(1)
    expect((await mediaOf(projectId, "0.1")).some((m) => m.equals(PNG))).toBe(true)
  })

  it("CR đổi tên use case ⇒ đề xuất vẽ lại; BA xác nhận ⇒ 0.2 bỏ ảnh gốc, không cờ hình lệch", async () => {
    const { projectId, c } = await importWithDiagram()
    const { submitted } = await renameToReview(c)
    expect(submitted.change_request).toMatchObject({ status: "written", result_doc_version: "0.2" })

    const spine = (await spineRepository.get(projectId))!
    expect(spine.use_cases.find((u) => u.id === "UC-02")?.name).toBe(NEW_NAME)
    expect(await keptImages(projectId)).toEqual([])
    expect((await redrawSlots(projectId)).map((b) => b.diagram?.kind)).toEqual(["usecase"])
    expect(spine.flags.filter((f) => f.rule_id === "original_diagram_stale" && !f.resolved_at)).toEqual([])
    expect((await mediaOf(projectId, "0.2")).some((m) => m.equals(PNG))).toBe(false)
  })

  it("BA chọn giữ hình gốc (not_related) ⇒ 0.2 giữ ảnh gốc, hình được đóng dấu theo dữ liệu mới, không bị hỏi lại bằng cờ lệch", async () => {
    const { projectId, c } = await importWithDiagram()
    const { submitted } = await renameToReview(c, { keepOriginal: true })
    expect(submitted.change_request.status).toBe("written")

    expect(await keptImages(projectId)).toHaveLength(1)
    const spine = (await spineRepository.get(projectId))!
    expect(spine.use_cases.find((u) => u.id === "UC-02")?.name).toBe(NEW_NAME)
    // Lựa chọn giữ được ghi nhận: hash của khối ảnh theo dữ liệu sau CR ⇒ cờ "Hình gốc lệch dữ liệu" chỉ bật lại khi dữ liệu đổi tiếp
    const kept = spine.custom_sections.flatMap((s) => s.blocks).find((b) => b.kind === "image" && b.image_ref && b.diagram)
    // FLF-511: hình có danh sách phần tử ⇒ hash theo đúng phần tử của hình đó (dữ liệu sau CR)
    expect(kept?.diagram?.source_hash).toBe(originalDiagramHash(stripRecord(spine), "usecase", null, scopeOf(kept!.diagram!)))
    expect(spine.flags.filter((f) => f.rule_id === "original_diagram_stale" && !f.resolved_at)).toEqual([])
    expect((await mediaOf(projectId, "0.2")).some((m) => m.equals(PNG))).toBe(true)
  })
})

describe("hai người sửa cùng lúc ở vị trí hình gốc (BF §3.2)", () => {
  it("người khác đổi khối hình trước ⇒ so sánh 3 cột phân biệt hình gốc / hình vẽ lại; 'AI soạn lại' tính lại trên nội dung hiện tại và hết xung đột", async () => {
    const { projectId, c } = await importWithDiagram()
    const res = await c.post("/change-requests", { title: "Rename login", description: `Rename use case UC-02 to "${NEW_NAME}".`, ...CR_BODY })
    const cr = `/change-requests/${res.body.data.change_request.cr_id as string}`
    detail(await c.post(`${cr}/clarify`))
    const diagramId = detail(await c.post(`${cr}/impact`)).locations.find((l) => l.found_by.includes("diagram"))!.location_id
    detail(await c.post(`${cr}/propose`))
    expect(detail(await c.post(`${cr}/verify`)).change_request.status).toBe("ready_to_submit")

    // Người khác (CR-099) ghi trước: bỏ hẳn khối ảnh gốc khỏi mục, đúng khối mà đề xuất định thay
    const spine = (await spineRepository.get(projectId))!
    const custom = spine.custom_sections.find((s) => s.blocks.some((b) => b.kind === "image" && b.diagram))!
    const ops = [{ op: "set" as const, path: `custom_sections[id=${custom.id}].blocks`, value: custom.blocks.filter((b) => b.kind !== "image") }]
    await applyTransaction(projectId, { base_version: spine.spine_version, ops, by: "CR-099", reason: "CR-099: sửa trước", step_id: null })

    const conflicted = detail(await c.post(`${cr}/submit`))
    expect(conflicted.change_request.status).toBe("manual_fix")
    const before = conflicted.locations.find((l) => l.location_id === diagramId)!
    expect(before.conflict).toMatchObject({ changed_by: "CR-099" })
    expect(before.conflict!.at_proposal).toContain("[hình]")
    expect(before.conflict!.proposal).toContain("[hình vẽ lại từ dữ liệu]")
    expect(before.conflict!.proposal).not.toBe(before.conflict!.at_proposal)

    // Ảnh của từng cột: lúc AI soạn = ảnh gốc theo bản chụp (Spine hiện tại đã bỏ ảnh); hiện tại = không còn hình loại đó
    const img = (variant: string) => c.get(`${cr}/locations/${diagramId}/diagram-preview.png?kind=usecase&variant=${variant}`)
    const at = await img("at_proposal")
    expect(at.status).toBe(200)
    expect(Buffer.from(at.body as Buffer).equals(PNG)).toBe(true)
    expect((await img("current")).status).toBe(404)

    const redone = detail(await c.post(`${cr}/locations/${diagramId}/owner-step-draft`, { instruction: "Áp yêu cầu gốc lên nội dung hiện tại" }))
    expect(redone.locations.find((l) => l.location_id === diagramId)!.conflict).toBeNull()
  })
})
