/**
 * FLF-278 trên FLF-335/336 — phần nhỏ `slot:*` ở mapping review của import, Mongo thật: heading matcher chưa khớp mà tiêu
 * đề chỉ đúng một phần dữ liệu (Target Platforms) ⇒ gợi ý slot dưới ngưỡng ⇒ BA xác nhận ở 1.5; slot + mục FPT cha
 * cùng có heading ⇒ 409 (in hai lần); bản in có heading của mẫu cho phần nhỏ, không chèn lại mục cha.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"
vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())
import { mockOverrides, resetMockLlm } from "../../helpers/mock-llm.js"
import { createMode1Project, fakeMode1 } from "../../helpers/mode1.js"
import { fileOf, runExtraction } from "../../helpers/mode1-import-p4.js"
import { seedFixture } from "../../setup.js"
import { p, styled } from "../../../src/modules/docx-ooxml/testing/make-docx.js"
import { makeSrsDocx } from "../../../src/modules/import/testing/srs-fixture.js"
import { patchMapping, toProfileDto, uploadImport } from "../../../src/modules/import/import.service.js"
import { ImportedDocument } from "../../../src/modules/import/imported-document.model.js"
import { finalizeImport } from "../../../src/modules/import/finalize.service.js"
import { TemplateProfile } from "../../../src/modules/import/template-profile.model.js"
import { getDocument } from "../../../src/modules/render/assemble.service.js"
import * as spineRepository from "../../../src/modules/spine/spine.repository.js"

beforeEach(() => {
  resetMockLlm()
  mockOverrides.next = fakeMode1
})

describe("slot:* ở mapping review import", () => {
  it("gợi ý phần nhỏ cho heading lạ ⇒ BA xác nhận; chồng lấn với mục cha ⇒ 409; bản in giữ heading mẫu cho phần nhỏ", async () => {
    const seeded = await seedFixture("minimal", { balance: 1000 })
    const projectId = await createMode1Project(seeded)
    const buffer = await makeSrsDocx({ extraBody: styled("u1", "6 Target Platforms") + p("The app runs on Android 10+ and iOS 15+.") })
    const doc = await uploadImport(projectId, seeded.userId, fileOf(buffer))
    // FLF-343: không dừng ở mapping_review — gợi ý phần nhỏ độ tin thấp được tự nhận (giữ độ tin, cờ Cần xem sau baseline)
    expect(doc.status).toBe("extracting")

    const profile = (await TemplateProfile.findOne({ projectId }))!
    // FLF-363: "Operating Environment" nay khớp thẳng phần của ngân hàng (độ tin 1) — tên chỉ luật từ khoá nhận mới đi đường gợi ý
    const env = profile.heading_map.find((h) => h.heading_text.includes("Target Platforms"))!
    expect(env).toMatchObject({ section_id: "slot:platforms", confirmed: true, auto_confirmed: true })
    expect(env.confidence).toBeLessThan(0.8)
    // Bản ghi cũ còn ở mapping_review (trước FLF-343) vẫn sửa mapping được
    await ImportedDocument.updateOne({ _id: doc._id }, { $set: { status: "mapping_review" } })
    const overview = profile.heading_map.find((h) => h.section_id === "fixed:1")!

    // Phần nhỏ của chính mục đang có heading ⇒ nội dung in hai lần ⇒ từ chối, mapping giữ nguyên
    await expect(
      patchMapping(projectId, { import_id: String(doc._id), headings: [{ block_id: env.block_id, section_id: "slot:vision" }], tables: [], confirm_all: true })
    ).rejects.toMatchObject({ code: "IMPORT_INVALID_STATE", meta: { overlaps: [{ section_id: "fixed:1", slot_id: "slot:vision" }] } })
    expect((await TemplateProfile.findOne({ projectId }))!.heading_map.find((h) => h.block_id === env.block_id)!.section_id).toBe("slot:platforms")
    expect(overview.section_id).toBe("fixed:1")

    const confirmed = await patchMapping(projectId, { import_id: String(doc._id), headings: [], tables: [], confirm_all: true })
    expect(confirmed.status).toBe("extracting")
    const run = await runExtraction(projectId, seeded.userId, String(doc._id))
    expect(run.doc.status).toBe("baselining")
    const before = (await spineRepository.get(projectId))!
    await finalizeImport(projectId, seeded.userId, { import_id: String(doc._id), base_version: before.spine_version })

    const layout = (await TemplateProfile.findOne({ projectId }).lean())!.layout ?? []
    expect(layout.map((l) => l.section_id)).toContain("slot:platforms")
    const rendered = await getDocument(projectId, "Lumen", { source: "draft" })
    const slot = rendered.sections.find((s) => s.id === "slot:platforms")
    expect(slot?.heading).toBe("Target Platforms")
    expect(rendered.sections.filter((s) => s.id === "fixed:1")).toHaveLength(1)
  })

  it("màn đọc khung: một lệnh patch đổi cả lô heading (kéo cả chương), mục đang đoán được duyệt thì hết đoán; profile trả gợi ý thay thế", async () => {
    const seeded = await seedFixture("minimal", { balance: 1000 })
    const projectId = await createMode1Project(seeded)
    const buffer = await makeSrsDocx({ extraBody: styled("u1", "6 Target Platforms") + p("The app runs on Android 10+ and iOS 15+.") })
    const doc = await uploadImport(projectId, seeded.userId, fileOf(buffer))
    await ImportedDocument.updateOne({ _id: doc._id }, { $set: { status: "mapping_review" } })
    const profile = (await TemplateProfile.findOne({ projectId }))!
    const guess = profile.heading_map.find((h) => h.auto_confirmed)!
    const others = profile.heading_map.filter((h) => h.block_id !== guess.block_id && !h.section_id.startsWith("group:")).slice(0, 5)
    expect(others.length).toBe(5)

    const dto = toProfileDto(profile)
    for (const h of dto.heading_map) {
      if (!h.alternatives) continue
      expect(h.alternatives.length).toBeLessThanOrEqual(3)
      expect(h.alternatives.map((a) => a.score)).toEqual([...h.alternatives.map((a) => a.score)].sort((a, b) => b - a))
    }

    // Lô 6 heading: heading đang đoán giữ đúng mục (Approve), 5 heading khác gửi lại đúng mục của chúng
    const headings = [guess, ...others].map((h) => ({ block_id: h.block_id, section_id: h.section_id }))
    await patchMapping(projectId, { import_id: String(doc._id), headings, tables: [], confirm_all: false })
    const after = (await TemplateProfile.findOne({ projectId }))!
    for (const h of headings) {
      const e = after.heading_map.find((x) => x.block_id === h.block_id)!
      expect(e).toMatchObject({ section_id: h.section_id, confirmed: true })
      expect(e.auto_confirmed).toBeFalsy()
    }
  })

  it("cặp trùng có sẵn trong mapping (dữ liệu cũ) không chặn lần sửa heading khác; lần sửa tạo cặp mới vẫn bị chặn", async () => {
    const seeded = await seedFixture("minimal", { balance: 1000 })
    const projectId = await createMode1Project(seeded)
    const buffer = await makeSrsDocx({ extraBody: styled("u1", "6 Target Platforms") + p("The app runs on Android 10+ and iOS 15+.") })
    const doc = await uploadImport(projectId, seeded.userId, fileOf(buffer))
    await ImportedDocument.updateOne({ _id: doc._id }, { $set: { status: "mapping_review" } })
    const profile = (await TemplateProfile.findOne({ projectId }))!
    expect(profile.heading_map.some((h) => h.section_id === "fixed:1")).toBe(true)
    const env = profile.heading_map.find((h) => h.heading_text.includes("Target Platforms"))!
    // Dữ liệu cũ: một heading khác đã lỡ nhận phần nhỏ của chính fixed:1
    const legacy = profile.heading_map.find((h) => h.block_id !== env.block_id && h.section_id !== "fixed:1" && !h.section_id.startsWith("group:"))!
    legacy.section_id = "slot:goals"
    profile.markModified("heading_map")
    await profile.save()

    await patchMapping(projectId, { import_id: String(doc._id), headings: [{ block_id: env.block_id, section_id: "unmapped" }], tables: [], confirm_all: false })
    expect((await TemplateProfile.findOne({ projectId }))!.heading_map.find((h) => h.block_id === env.block_id)).toMatchObject({ section_id: "unmapped", confirmed: true })

    await expect(
      patchMapping(projectId, { import_id: String(doc._id), headings: [{ block_id: env.block_id, section_id: "slot:vision" }], tables: [], confirm_all: false })
    ).rejects.toMatchObject({ code: "IMPORT_INVALID_STATE", meta: { overlaps: [{ section_id: "fixed:1", slot_id: "slot:vision" }] } })
  })
})
