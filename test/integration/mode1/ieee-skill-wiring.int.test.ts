/**
 * Khung IEEE 29148 trống đi Luồng 2 (Mongo in-memory, AI giả): ô chỉ 29148 có được gửi đúng bước sở hữu sẵn có, prompt của bước có
 * skill của ô, đường ghi thêm hẹp; không thêm step vào registry. Khung kiểu IEEE 830 (không có ô chỉ 29148) không nhận skill 29148.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import request from "supertest"
import app from "../../../src/app.js"
import { seedFixture } from "../../setup.js"
import { mockOverrides, resetMockLlm } from "../../helpers/mock-llm.js"
import { fakeMode1 } from "../../helpers/mode1.js"
import { fileOf, finishReviewIfPending, runExtraction } from "../../helpers/mode1-import-p4.js"
import { acceptLatest, uploadImport } from "../../../src/modules/import/import.service.js"
import { VI_HEADING_STYLES, makeDocx, p, styled } from "../../../src/modules/docx-ooxml/testing/make-docx.js"
import { startFinalize, waitForFinalize } from "../../../src/modules/import/finalize-jobs.js"
import { ImportedDocument } from "../../../src/modules/import/imported-document.model.js"
import { TemplateProfile } from "../../../src/modules/import/template-profile.model.js"
import { buildStepContext } from "../../../src/modules/pipeline/context-projection.js"
import { buildTemplateStepContext, loadTemplateContext } from "../../../src/modules/pipeline/template-guidance.js"
import { loadStepRegistry } from "../../../src/modules/pipeline/step-registry.js"
import { validateOps } from "../../../src/modules/pipeline/op-validator.js"
import * as spineRepository from "../../../src/modules/spine/spine.repository.js"

beforeEach(() => {
  resetMockLlm()
  mockOverrides.next = fakeMode1
})

const H1 = (t: string) => styled("u1", t)
const H2 = (t: string) => styled("u2", t)
const H3 = (t: string) => p(t, `<w:pStyle w:val="MyH3"/>`)

/** Khung chỉ có heading + chữ hướng dẫn trong ngoặc - không mục nào đã viết. */
const ieeeFrame = async (): Promise<Buffer> =>
  makeDocx({
    styles: VI_HEADING_STYLES,
    body: [
      H1("1. Introduction"),
      H2("1.1 Purpose"),
      p("[Describe the purpose of this document.]"),
      H2("1.4 References"),
      p("[List all documents referenced in this specification.]"),
      H1("3. Specific Requirements"),
      H2("3.2 Functional Requirements"),
      p("[State each functional requirement.]"),
      H2("3.6 Design Constraints"),
      p("[Constraints that limit the design.]"),
      H3("3.6.1 Standards Compliance"),
      p("[Standards the product must follow.]"),
      H1("5. Apportioning of Requirements"),
      p("[Allocate requirements to releases.]"),
      H1("6. Verification"),
      p("[How each requirement is verified.]")
    ].join("")
  })

/** Khung kiểu IEEE 830: có ô chức năng và tham khảo nhưng không có ô nào chỉ 29148 mới có. */
const ieee830Frame = async (): Promise<Buffer> =>
  makeDocx({
    styles: VI_HEADING_STYLES,
    body: [
      H1("1. Introduction"),
      H2("1.1 Purpose"),
      p("[Describe the purpose of this document.]"),
      H2("1.4 References"),
      p("[List all documents referenced in this specification.]"),
      H1("3. Specific Requirements"),
      H2("3.2 Functional Requirements"),
      p("[State each functional requirement.]")
    ].join("")
  })

/** Dự án tạo qua picker "có file SRS, giữ khung" (`template_intent = fixed`) - upload khung ⇒ chế độ 3 ⇒ Luồng 2. */
const toFlow2 = async (buffer: Buffer) => {
  const seeded = await seedFixture("minimal", { balance: 5000 })
  const created = await request(app)
    .post("/api/v1/projects")
    .set({ Authorization: `Bearer ${seeded.token}` })
    .send({ name: "IEEE frame", has_srs_file: true, complete_to_standard: false })
  expect(created.status, JSON.stringify(created.body.error)).toBe(201)
  const projectId = String(created.body.data._id)
  const doc = await uploadImport(projectId, seeded.userId, fileOf(buffer))
  await acceptLatest(doc, true)
  const importId = String(doc._id)
  await runExtraction(projectId, seeded.userId, importId)
  const spine = (await spineRepository.get(projectId))!
  await startFinalize(projectId, seeded.userId, { import_id: importId, base_version: spine.spine_version })
  await waitForFinalize(importId)
  await finishReviewIfPending(projectId, seeded.userId, importId)
  expect((await ImportedDocument.findById(importId))!.status).toBe("drafting")
  return { projectId }
}

const skillsIn = (guidance: string | undefined): string[] => [...(guidance ?? "").matchAll(/## Skill for template section \(([^)]+)\)/g)].map((m) => m[1])

describe("Luồng 2 khung IEEE 29148 trống: skill gắn vào bước sở hữu sẵn có", () => {
  it("ô gửi đúng bước, prompt có skill của ô, đường ghi hẹp, registry không thêm step", async () => {
    const stepCountBefore = loadStepRegistry().length
    const { projectId } = await toFlow2(await ieeeFrame())
    const profile = (await TemplateProfile.findOne({ projectId }).lean())!
    const layoutIds = profile.layout.map((l) => l.section_id)
    for (const id of ["slot:references", "slot:functional_requirements", "slot:constraints", "slot:standards", "slot:apportioning", "slot:verification"]) {
      expect(layoutIds, id).toContain(id)
    }

    // Bước sở hữu theo cấu trúc đích (từ đó Luồng 2 chọn bước phải soạn)
    const owners = (id: string) => profile.target_structure!.sections.find((s) => s.section_id === id)?.owner_steps
    expect(owners("slot:constraints")).toEqual(["S-6.1"])
    expect(owners("slot:standards")).toEqual(["S-6.1"])
    expect(owners("slot:references")).toEqual(["S-8.1"])
    expect(owners("slot:verification")).toEqual(["S-8.1"])
    expect(owners("slot:apportioning")).toEqual(["S-9.4"])
    expect(owners("slot:functional_requirements")).toEqual(expect.arrayContaining(["S-4.4", "S-5.4"]))

    const spine = (await spineRepository.get(projectId))!
    const status = (id: string) => spine.steps.find((s) => s.id === id)?.status
    for (const id of ["S-6.1", "S-8.1", "S-9.4", "S-4.4"]) expect(status(id), id).toBe("pending")

    const entries = (await loadTemplateContext(projectId))!
    expect(entries.every((e) => e.ieee_29148 === true)).toBe(true)

    // Prompt thật của bước (buildStepContext): skill + đường ghi
    const ctx = async (step: string) => buildStepContext(projectId, step)
    const s61 = await ctx("S-6.1")
    expect(skillsIn(s61.templateGuidance)).toEqual(["constraints-and-compliance"])
    expect(s61.writable).toContain("constraints")
    expect(s61.writable).not.toContain("project")
    expect(skillsIn((await ctx("S-8.1")).templateGuidance).sort()).toEqual(["references-list", "verification-matrix"])
    expect(skillsIn((await ctx("S-9.4")).templateGuidance)).toEqual(["requirement-apportioning"])
    const s44 = await ctx("S-4.4")
    expect(skillsIn(s44.templateGuidance)).toEqual(["requirement-statements", "requirements-organization"])
    expect(s44.writable).toEqual(expect.arrayContaining(["project.req_organization", "project.org_groups"]))
    expect(s44.writable).not.toContain("project")
    // S-3.6 chạy trước khi có function (Luồng 2 bỏ qua) ⇒ không còn nhận skill cách tổ chức
    expect(skillsIn((await ctx("S-3.6")).templateGuidance)).toEqual([])
    // Op ngoài quyền ghi của S-4.4 (project.vision, cả khối project; feature_id do skill cấm vì S-4.4 được ghi functions) bị chặn; hai trường của project qua
    const s44Reject = (path: string, value: unknown) => validateOps(spine, [{ op: "set", path, value }], { writable: s44.writable as string[], stepId: "S-4.4" })[0]?.rule
    expect(s44Reject("project.vision", "x")).toBe("path_not_writable")
    expect(s44Reject("project", spine.project)).toBe("path_not_writable")
    expect(s44Reject("project.req_organization", "feature")).not.toBe("path_not_writable")

    // S-5.4 theo màn nhận câu yêu cầu, bước vòng không màn thì không (S-4.4 lo)
    expect(skillsIn(buildTemplateStepContext(entries, "S-5.4@S01", spine).guidance)).toEqual(["requirement-statements"])
    expect(skillsIn(buildTemplateStepContext(entries, "S-5.4@nonscreen", spine).guidance)).toEqual([])

    // Op ngoài quyền ghi bị chặn bằng chính danh sách ghi của prompt
    const reject = (path: string) => validateOps(spine, [{ op: "set", path, value: "x" }], { writable: s61.writable as string[], stepId: "S-6.1" })[0]?.rule
    expect(reject("project.vision")).toBe("path_not_writable")
    expect(reject("business_rules[id=BR01].statement")).toBe("path_not_writable")

    expect(loadStepRegistry()).toHaveLength(stepCountBefore)
  })

  it("khung kiểu IEEE 830 (không có ô chỉ 29148 có): không bước nào nhận skill 29148, ô tham khảo giữ như cũ", async () => {
    const { projectId } = await toFlow2(await ieee830Frame())
    const profile = (await TemplateProfile.findOne({ projectId }).lean())!
    expect(profile.layout.map((l) => l.section_id)).toContain("slot:functional_requirements")
    const entries = (await loadTemplateContext(projectId))!
    expect(entries.some((e) => e.ieee_29148)).toBe(false)
    const spine = (await spineRepository.get(projectId))!
    for (const step of ["S-3.6", "S-4.4", "S-5.4@S01", "S-6.1"]) {
      expect(skillsIn(buildTemplateStepContext(entries, step, spine).guidance), step).toEqual([])
    }
    expect(skillsIn((await buildStepContext(projectId, "S-8.1")).templateGuidance)).toEqual(["references-list"])
  })
})
