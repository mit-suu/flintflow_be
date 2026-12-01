/**
 * FLF-453 (business-flow §3.1.2 "Rà soát phần có sẵn") trên Mongo thật: I-5 chạy luật Code rồi chọn mục cho AI rà trước
 * khi chế độ 3/4 sang Luồng 2 — 4 nhánh của "Hoàn thành khi": có mục đầu vào cần rà; có mục cờ đỏ; không mục nào cần rà
 * (bỏ qua vòng, sang thẳng Luồng 2); nghi sai nghiệp vụ ra 2 phương án + khuyến nghị. Cộng: từ chối credit không gọi AI,
 * bấm Dừng giữ tiến độ.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"
vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())
import mongoose from "mongoose"
import request from "supertest"
import app from "../../../src/app.js"
import { authAs } from "../../setup.js"
import { mockOverrides, resetMockLlm } from "../../helpers/mock-llm.js"
import { fakeMode1 } from "../../helpers/mode1.js"
import { importAtBaselining } from "../../helpers/mode1-import-p4.js"
import { styled, p } from "../../../src/modules/docx-ooxml/testing/make-docx.js"
import { startFinalize, waitForFinalize } from "../../../src/modules/import/finalize-jobs.js"
import { ImportedDocument } from "../../../src/modules/import/imported-document.model.js"
import { TemplateProfile } from "../../../src/modules/import/template-profile.model.js"
import { Project } from "../../../src/modules/project/project.model.js"
import { User } from "../../../src/modules/user/user.model.js"
import { Usage } from "../../../src/modules/spine/usage.model.js"
import { DocBlock } from "../../../src/modules/import/doc-block.model.js"
import { IMPORTED_DOC_VERSION } from "../../../src/modules/doc-version/versioning.js"
import { CreditWallet } from "../../../src/modules/credits/credit-wallet.model.js"
import * as spineRepository from "../../../src/modules/spine/spine.repository.js"
import { sectionsNeedingAiReview } from "../../../src/modules/import/review.service.js"

beforeEach(() => {
  resetMockLlm()
  mockOverrides.next = fakeMode1
})

const version = async (projectId: string) => (await spineRepository.get(projectId))!.spine_version

const asHttp = async (projectId: string, userId: string) => {
  const user = (await User.findById(userId).lean())!
  const project = (await Project.findById(projectId).lean())!
  const token = await authAs({ _id: user._id, email: user.email, orgId: String(project.organizationId) })
  return { Authorization: `Bearer ${token}` }
}

/** Lên `incomplete`, áp ý định rồi finalize — không tự chạy vòng rà soát (khác `finishReviewIfPending` của helper chung). */
const toReviewGate = async (intent: "fixed" | "free", opts: Parameters<typeof importAtBaselining>[0] = {}) => {
  const ctx = await importAtBaselining(opts)
  await mongoose.connection.db!
    .collection("projects")
    .updateOne({ _id: new mongoose.Types.ObjectId(ctx.projectId) }, { $set: { template_intent: intent, start_kind: intent === "fixed" ? "new" : "existing" } })
  await startFinalize(ctx.projectId, ctx.userId, { import_id: ctx.importId, base_version: await version(ctx.projectId) })
  await waitForFinalize(ctx.importId)
  return ctx
}

describe("FLF-453 - nhánh 1: có mục đầu vào cần rà (Product Overview feeds Brief)", () => {
  it("file giữ khung còn thiếu, Product Overview có sẵn ⇒ dừng ở reviewing, review_sections có fixed:1, báo credit trước khi chạy", async () => {
    const { projectId, importId, userId } = await toReviewGate("fixed", {
      srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") }
    })
    const doc = (await ImportedDocument.findById(importId))!
    expect(doc.status).toBe("reviewing")
    const profile = (await TemplateProfile.findOne({ projectId }).lean())!
    expect(profile.review_sections).toContain("fixed:1")
    // Đối chiếu hàm thuần với chính target_structure + flags đã lưu
    const spine = (await spineRepository.get(projectId))!
    expect(sectionsNeedingAiReview(profile.target_structure!, spine.flags)).toEqual(expect.arrayContaining(profile.review_sections!))

    // Báo credit trước khi chạy (business-flow §2 "Báo trước khi chạy hàng loạt")
    const headers = await asHttp(projectId, userId)
    const view = await request(app).get(`/api/v1/projects/${projectId}/import`).set(headers)
    expect(view.status).toBe(200)
    expect(view.body.data.review).toMatchObject({ section_ids: profile.review_sections })
    expect(view.body.data.review.credits).toBeGreaterThan(0)

    // Xác nhận chạy ⇒ AI giả không phát hiện gì ⇒ sang Luồng 2
    const run = await request(app).post(`/api/v1/projects/${projectId}/import/review/run`).set(headers).send({ import_id: importId })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    expect(run.body.data).toMatchObject({ project_mode: "fpt", import_state: "drafting" })
    expect((await ImportedDocument.findById(importId))!.status).toBe("drafting")
  })
})

describe("FLF-453 - nhánh 2: có mục cờ đỏ (Code bắt ở I-5)", () => {
  it("function có chữ mơ hồ (vague_wording, đỏ, Tầng 3) ⇒ mục đó vào review_sections dù không phải đầu vào", async () => {
    mockOverrides.next = (prompt) => {
      if (prompt.includes("# Import Extract") && /Section \(registry id\): function:/.test(prompt)) {
        const b = /\[(B\d{4,})\]/.exec(prompt)?.[1] ?? "B0001"
        return JSON.stringify({
          section_id: /Section \(registry id\): (\S+)/.exec(prompt)![1],
          items: [
            {
              entity: "functions",
              key: null,
              value: { trigger: "The system should respond fast", normal: ["Enter email", "Submit"], abnormal: ["Wrong password"] },
              confidence: 0.9,
              field_confidence: {},
              source_block_ids: [b]
            }
          ],
          unmapped_block_ids: []
        })
      }
      return fakeMode1(prompt)
    }
    const { projectId, importId } = await toReviewGate("fixed", {
      srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") }
    })
    const doc = (await ImportedDocument.findById(importId))!
    expect(doc.status).toBe("reviewing")
    const spine = (await spineRepository.get(projectId))!
    const redFlag = spine.flags.find((f) => f.rule_id === "vague_wording" && f.level === "red" && f.resolved_at === null)
    expect(redFlag, JSON.stringify(spine.flags)).toBeTruthy()
    const profile = (await TemplateProfile.findOne({ projectId }).lean())!
    expect(profile.review_sections).toContain(redFlag!.section_id)
  })
})

describe("FLF-453 - cờ đỏ của mục được rà có đề xuất của AI (BF §3.1.2, §5.4)", () => {
  const vagueFunction = (prompt: string) => {
    const b = /\[(B\d{4,})\]/.exec(prompt)?.[1] ?? "B0001"
    return JSON.stringify({
      section_id: /Section \(registry id\): (\S+)/.exec(prompt)![1],
      items: [{ entity: "functions", key: null, value: { trigger: "The system should respond fast", normal: ["Enter email", "Submit"], abnormal: ["Wrong password"] }, confidence: 0.9, field_confidence: {}, source_block_ids: [b] }],
      unmapped_block_ids: []
    })
  }
  const redFlagsOf = (prompt: string): { ref: string; rule: string; section_id: string; message: string }[] => {
    const line = prompt.split(/\r?\n/).find((l) => l.includes("Open red flags of these sections"))!
    return JSON.parse(line.slice(line.indexOf(": [") + 2).trim())
  }

  it("prompt gửi AI chứa đúng cờ đỏ chưa gỡ của các mục đang rà; finding mang target_id của cờ ⇒ cờ vàng import_review có Đề xuất", async () => {
    const reviewPrompts: string[] = []
    let redTarget: string | null = null
    mockOverrides.next = (prompt) => {
      if (prompt.includes("# Import Extract") && /Section \(registry id\): function:/.test(prompt)) return vagueFunction(prompt)
      if (prompt.includes("# Import Review Existing")) {
        reviewPrompts.push(prompt)
        const flags = redFlagsOf(prompt)
        redTarget ??= flags[0]?.ref ?? null
        return JSON.stringify({ findings: flags.map((f) => ({ rule: "red_flag_fix", section_id: f.section_id, target_id: f.ref, message: "Câu mơ hồ. Đề xuất: viết rõ thời gian phản hồi.", block_ids: [] })) })
      }
      return fakeMode1(prompt)
    }
    const { projectId, importId, userId } = await toReviewGate("fixed", {
      srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") }
    })
    const before = (await spineRepository.get(projectId))!
    const reviewed = new Set((await TemplateProfile.findOne({ projectId }).lean())!.review_sections)
    const red = before.flags.filter((f) => f.level === "red" && f.resolved_at === null && reviewed.has(f.section_id))
    expect(red.some((f) => f.rule_id === "vague_wording")).toBe(true)
    const headers = await asHttp(projectId, userId)
    const run = await request(app).post(`/api/v1/projects/${projectId}/import/review/run`).set(headers).send({ import_id: importId })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    expect(reviewPrompts.length).toBeGreaterThan(0)
    const sent = reviewPrompts.flatMap(redFlagsOf)
    // Đủ và chỉ các cờ đỏ chưa gỡ thuộc mục đang rà
    expect(sent.every((f) => reviewed.has(f.section_id))).toBe(true)
    expect(sent.map((f) => f.message).sort()).toEqual(red.map((f) => f.message).sort())
    // Finding đề xuất ⇒ cờ vàng import_review gắn target_id của cờ đỏ
    expect(redTarget).toBeTruthy()
    const after = (await spineRepository.get(projectId))!
    const fix = after.flags.find((f) => f.rule_id === "import_review" && f.target_id === redTarget)
    expect(fix).toMatchObject({ level: "yellow" })
    expect(fix!.message).toContain("Đề xuất:")
  })

  it("mục không có cờ đỏ ⇒ red_flags rỗng", async () => {
    const { projectId, importId, userId } = await toReviewGate("fixed", {
      srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") }
    })
    await TemplateProfile.updateOne({ projectId }, { $set: { review_sections: [] } })
    const headers = await asHttp(projectId, userId)
    const prompts: string[] = []
    mockOverrides.next = (prompt) => {
      if (!prompt.includes("# Import Review Existing")) return fakeMode1(prompt)
      prompts.push(prompt)
      return JSON.stringify({ findings: [] })
    }
    const run = await request(app).post(`/api/v1/projects/${projectId}/import/review/section`).set(headers).send({ import_id: importId, section_id: "fixed:1", confirm: true })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    expect(prompts.length).toBeGreaterThan(0)
    for (const pr of prompts) expect(redFlagsOf(pr)).toEqual([])
  })
})

describe("FLF-453 - nhánh 3: không mục nào cần rà ⇒ bỏ qua vòng rà soát", () => {
  const REPORT3_TEMPLATE = new URL("../../../fixtures/fpt-report3-blank-template.docx", import.meta.url)

  it("mẫu trống, Bỏ tất cả ở màn đọc khung ⇒ không mục nào có chữ ⇒ không dừng ở reviewing, sang thẳng Luồng 2 như trước FLF-453", async () => {
    const reviewPrompts: string[] = []
    mockOverrides.next = (prompt) => {
      if (prompt.includes("# Import Review Existing")) reviewPrompts.push(prompt)
      return fakeMode1(prompt)
    }
    const seeded = await (await import("../../setup.js")).seedFixture("minimal", { balance: 1000 })
    const created = await request(app).post("/api/v1/projects").set({ Authorization: `Bearer ${seeded.token}` }).send({ name: "Khung mẫu", has_srs_file: true })
    expect(created.status, JSON.stringify(created.body.error)).toBe(201)
    const projectId = String(created.body.data._id)
    const { readFile } = await import("node:fs/promises")
    const uploaded = await request(app)
      .post(`/api/v1/projects/${projectId}/import`)
      .set({ Authorization: `Bearer ${seeded.token}` })
      .attach("file", await readFile(REPORT3_TEMPLATE), "Report3.docx")
    expect(uploaded.status, JSON.stringify(uploaded.body.error)).toBe(201)
    const importId = String(uploaded.body.data.import.id)
    const initial = (await request(app).get(`/api/v1/projects/${projectId}/import`).set({ Authorization: `Bearer ${seeded.token}` })).body.data
    const keys = (initial.text_sections as { key: string }[]).map((s) => s.key)
    const dropped = await request(app)
      .patch(`/api/v1/projects/${projectId}/import/drop-text`)
      .set({ Authorization: `Bearer ${seeded.token}` })
      .send({ import_id: importId, keys })
    expect(dropped.status, JSON.stringify(dropped.body.error)).toBe(200)
    const { applyDropText } = await import("../../../src/modules/import/import.service.js")
    await applyDropText((await ImportedDocument.findById(importId))!)
    const { acceptLatest } = await import("../../../src/modules/import/import.service.js")
    await acceptLatest((await ImportedDocument.findById(importId))!, true)
    const { runExtraction } = await import("../../../src/modules/import/extract.service.js")
    await runExtraction(projectId, seeded.userId, importId)
    await startFinalize(projectId, seeded.userId, { import_id: importId, base_version: await version(projectId) })
    await waitForFinalize(importId)
    const after = (await ImportedDocument.findById(importId))!
    // Không có mục có sẵn nào (toàn Bỏ chữ) ⇒ không có đầu vào, không có cờ đỏ ⇒ không dừng ở reviewing
    expect(after.status).not.toBe("reviewing")
    // Đã sang Luồng 2 (drafting), không có lượt AI rà soát nào và không có Usage của vòng rà soát
    expect(after.status).toBe("drafting")
    expect(reviewPrompts).toHaveLength(0)
    expect(await Usage.countDocuments({ projectId, step_id: /^I-1\.11r/ })).toBe(0)
    const profile = (await TemplateProfile.findOne({ projectId }).lean())!
    expect(profile.review_sections ?? []).toEqual([])
  })
})

describe("FLF-453 - nhánh 4: nghi sai nghiệp vụ ra 2-4 phương án, khuyến nghị chỉ khi chắc", () => {
  it("AI rà trả rule business_logic_suspicion ⇒ cờ vàng mang cả hai phương án và khuyến nghị trong message", async () => {
    const SUSPICION = "Bước duyệt bỏ qua vai trò Quản lý. Phương án A: giữ như file (rủi ro: vượt quyền), ưu điểm nhanh. Phương án B: thêm bước duyệt của Quản lý, ưu điểm đúng quy trình, nhược điểm chậm hơn. Khuyến nghị: B vì đúng quy trình đã ký kết."
    const { projectId, importId, userId } = await toReviewGate("fixed", {
      srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") }
    })
    expect((await ImportedDocument.findById(importId))!.status).toBe("reviewing")
    const reviewPrompts: string[] = []
    mockOverrides.next = (prompt) =>
      prompt.includes("# Import Review Existing")
        ? (reviewPrompts.push(prompt), JSON.stringify({ findings: [{ rule: "business_logic_suspicion", section_id: "fixed:1", message: SUSPICION, block_ids: [] }] }))
        : fakeMode1(prompt)
    const headers = await asHttp(projectId, userId)
    const run = await request(app).post(`/api/v1/projects/${projectId}/import/review/run`).set(headers).send({ import_id: importId })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    const spine = (await spineRepository.get(projectId))!
    const flag = spine.flags.find((f) => f.rule_id === "import_review")
    expect(flag).toBeTruthy()
    expect(flag!.level).toBe("yellow")
    expect(flag!.message).toContain("Phương án A")
    expect(flag!.message).toContain("Phương án B")
    expect(flag!.message).toContain("Khuyến nghị")

    // Prompt thật gửi AI buộc đúng định dạng: nghi ngờ, 2-4 phương án kèm hậu quả (ưu/nhược + rủi ro/giả định), khuyến
    // nghị chỉ khi chắc kèm căn cứ (BF nguyên tắc 10 luật (c), không còn ngoại lệ luôn khuyến nghị)
    expect(reviewPrompts.length).toBeGreaterThan(0)
    const prompt = reviewPrompts[0]
    const order = ["Phương án A:", "Phương án B:", "Khuyến nghị:"].map((k) => prompt.indexOf(k))
    expect(order.every((i) => i >= 0), JSON.stringify(order)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(prompt).toMatch(/pros\/cons and\s+risk\/assumption/)
    expect(prompt).toMatch(/2 to 4\s+options/)
    expect(prompt).toMatch(/only\s+when sure/)
    expect(prompt).not.toMatch(/always\s+come with one recommendation/)
    expect(prompt).not.toMatch(/recommend the safer option/)
    // Không còn câu cấm chọn bên mâu thuẫn với khuyến nghị (BF nguyên tắc 10)
    expect(prompt).not.toMatch(/do not pick a side/i)
  })
})

describe("FLF-453 - từ chối credit / Dừng giữa chừng", () => {
  it("ví hết credit ⇒ không gọi AI thêm, giữ nguyên reviewing; bấm Dừng ⇒ paused: user, giữ tiến độ", async () => {
    const { projectId, importId, userId } = await toReviewGate("fixed", {
      srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") }
    })
    expect((await ImportedDocument.findById(importId))!.status).toBe("reviewing")
    const headers = await asHttp(projectId, userId)

    // Bấm Dừng trước khi xác nhận ⇒ giữ reviewing, không có cờ nào được ghi (không gọi AI)
    const stop = await request(app).post(`/api/v1/projects/${projectId}/import/review/stop`).set(headers).send({ import_id: importId })
    expect(stop.status, JSON.stringify(stop.body.error)).toBe(200)
    expect(stop.body.data.import).toMatchObject({ status: "reviewing", paused: { reason: "user" } })
    const spine = (await spineRepository.get(projectId))!
    expect(spine.flags.filter((f) => f.rule_id === "import_review")).toHaveLength(0)

    // Hết ví: trừ hết credit org trước khi xác nhận chạy ⇒ hết credit, không mất gì đã có
    const project = (await Project.findById(projectId).lean())!
    await CreditWallet.updateOne({ organizationId: project.organizationId }, { $set: { balance: 0 } })
    const run = await request(app).post(`/api/v1/projects/${projectId}/import/review/run`).set(headers).send({ import_id: importId })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    expect(run.body.data.import.status).toBe("reviewing")
    expect(run.body.data.import.paused).toMatchObject({ reason: "credits" })
  })
})

describe("FLF-453 - nút Rà soát bằng AI cho từng mục chỉ được Code kiểm", () => {
  const SRS = { srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") } }
  const url = (projectId: string, tail: string) => `/api/v1/projects/${projectId}/import/${tail}`

  /** Đưa fixed:1 ra khỏi nhóm AI tự rà ⇒ thành mục chỉ Code kiểm. */
  const toOptional = async () => {
    const ctx = await toReviewGate("fixed", SRS)
    await TemplateProfile.updateOne({ projectId: ctx.projectId }, { $set: { review_sections: [] } })
    return { ...ctx, headers: await asHttp(ctx.projectId, ctx.userId) }
  }

  it("báo credit riêng của mục, chưa xác nhận thì không gọi AI và không trừ; mục Ngoài phạm vi không được đề nghị", async () => {
    const { projectId, importId, headers } = await toOptional()
    let aiCalls = 0
    mockOverrides.next = (prompt) => {
      if (prompt.includes("# Import Review Existing")) aiCalls++
      return fakeMode1(prompt)
    }
    const view = await request(app).get(url(projectId, "")).set(headers)
    const opt = view.body.data.review.optional_sections as { section_id: string; calls: number; credits: number }[]
    expect(opt.map((o) => o.section_id)).toContain("fixed:1")
    const mine = opt.find((o) => o.section_id === "fixed:1")!
    expect(mine.credits).toBeGreaterThan(0)

    const project = (await Project.findById(projectId).lean())!
    const before = (await CreditWallet.findOne({ organizationId: project.organizationId }).lean())!.balance
    const quote = await request(app).post(url(projectId, "review/section")).set(headers).send({ import_id: importId, section_id: "fixed:1" })
    expect(quote.status, JSON.stringify(quote.body.error)).toBe(200)
    expect(quote.body.data).toMatchObject({ section_id: "fixed:1", credits: mine.credits, reviewed: false })
    expect(aiCalls).toBe(0)
    expect((await CreditWallet.findOne({ organizationId: project.organizationId }).lean())!.balance).toBe(before)

    // Ngoài phạm vi ⇒ không còn đề nghị, xác nhận trực tiếp bị từ chối
    const profile = (await TemplateProfile.findOne({ projectId }).lean())!
    await TemplateProfile.updateOne(
      { projectId },
      { $set: { "target_structure.sections": profile.target_structure!.sections.map((s) => (s.section_id === "fixed:1" ? { ...s, status: "out_of_scope" } : s)) } }
    )
    const denied = await request(app).post(url(projectId, "review/section")).set(headers).send({ import_id: importId, section_id: "fixed:1", confirm: true })
    expect(denied.status).toBe(409)
    expect(aiCalls).toBe(0)
  })

  it("xác nhận ⇒ chạy, ghi cờ import_review, vẫn reviewing, prompt không có chữ hướng dẫn; chạy lại không còn đề nghị", async () => {
    const { projectId, importId, headers } = await toOptional()
    const prompts: string[] = []
    mockOverrides.next = (prompt) => {
      if (!prompt.includes("# Import Review Existing")) return fakeMode1(prompt)
      prompts.push(prompt)
      return JSON.stringify({ findings: [{ rule: "business_logic_suspicion", section_id: "fixed:1", message: "Nghi sai nghiệp vụ. Phương án A, Phương án B. Khuyến nghị: B.", block_ids: [] }] })
    }
    const run = await request(app).post(url(projectId, "review/section")).set(headers).send({ import_id: importId, section_id: "fixed:1", confirm: true })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    expect(run.body.data).toMatchObject({ reviewed: true, import: { status: "reviewing" } })
    expect(prompts.length).toBeGreaterThan(0)
    for (const pr of prompts) expect(pr).not.toContain("[Describe the conventions.]")
    const spine = (await spineRepository.get(projectId))!
    const flag = spine.flags.find((f) => f.rule_id === "import_review")
    expect(flag).toBeTruthy()
    expect(flag!.level).toBe("yellow")
    const view = await request(app).get(url(projectId, "")).set(headers)
    expect((view.body.data.review.optional_sections as { section_id: string }[]).map((o) => o.section_id)).not.toContain("fixed:1")
  })

  it("hết credit ⇒ paused credits, vẫn reviewing, không cờ nào", async () => {
    const { projectId, importId, headers } = await toOptional()
    const project = (await Project.findById(projectId).lean())!
    await CreditWallet.updateOne({ organizationId: project.organizationId }, { $set: { balance: 0 } })
    const run = await request(app).post(url(projectId, "review/section")).set(headers).send({ import_id: importId, section_id: "fixed:1", confirm: true })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    expect(run.body.data).toMatchObject({ reviewed: false, import: { status: "reviewing", paused: { reason: "credits" } } })
    expect((await spineRepository.get(projectId))!.flags.filter((f) => f.rule_id === "import_review")).toHaveLength(0)
  })

  it("mục nhiều lô, lô 1 đã trừ, lô 2 chưa ⇒ mục vẫn hiện (phần còn lại) và rà tiếp chỉ chạy lô còn lại", async () => {
    const { projectId, importId, userId, headers } = await toOptional()
    const last = (await DocBlock.findOne({ projectId, doc_version: IMPORTED_DOC_VERSION }).sort({ "anchor.ordinal": -1 }).lean())!
    await DocBlock.insertMany(
      Array.from({ length: 200 }, (_, i) => ({
        projectId: last.projectId,
        doc_version: IMPORTED_DOC_VERSION,
        block_id: `B${9000 + i}`,
        kind: "paragraph",
        anchor: { xml_path: `/extra/${i}`, ordinal: last.anchor.ordinal + 1 + i },
        text: "The system shall keep records as needed. ".repeat(48),
        text_hash: `extra-${i}`,
        section_id: "fixed:1"
      }))
    )
    const listed = async () => {
      const view = await request(app).get(url(projectId, "")).set(headers)
      return (view.body.data.review.optional_sections as { section_id: string; calls: number }[]).find((o) => o.section_id === "fixed:1")
    }
    const full = (await listed())!
    expect(full.calls).toBeGreaterThan(1)
    await Usage.create({
      projectId, userId, step_id: "I-1.11r:s:fixed:1:1", call_kind: "import_review_existing", attempt: 1, cost: 1, state: "deducted",
      expires_at: new Date(Date.now() + 60_000)
    })
    expect((await listed())!.calls).toBe(full.calls - 1)
    let calls = 0
    mockOverrides.next = (prompt) => {
      if (prompt.includes("# Import Review Existing")) calls++
      return fakeMode1(prompt)
    }
    const run = await request(app).post(url(projectId, "review/section")).set(headers).send({ import_id: importId, section_id: "fixed:1", confirm: true })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    expect(calls).toBe(full.calls - 1)
    expect(await listed()).toBeUndefined()
  })
})

describe("AI rà gặp chữ hướng dẫn của mẫu còn sót (guidance_leftover) ⇒ cờ Cần xem có Xoá đoạn này / Giữ nguyên", () => {
  it("phát hiện trỏ một đoạn văn ⇒ cờ import_needs_review target guidance:<block>; Giữ nguyên đóng cờ, đánh dấu đoạn là nội dung", async () => {
    const { projectId, importId, userId } = await toReviewGate("fixed", {
      srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") }
    })
    expect((await ImportedDocument.findById(importId))!.status).toBe("reviewing")
    const block = (await DocBlock.findOne({ projectId, doc_version: IMPORTED_DOC_VERSION, section_id: "fixed:1", kind: "paragraph" }).lean())!
    expect(block, "cần một đoạn văn ở mục được rà").toBeTruthy()
    const leftover = { rule: "guidance_leftover", section_id: "fixed:1", message: "Đoạn này là chữ hướng dẫn của mẫu. Đề xuất: xoá đoạn này", block_ids: [block.block_id] }
    mockOverrides.next = (prompt) => (prompt.includes("# Import Review Existing") ? JSON.stringify({ findings: [leftover, leftover] }) : fakeMode1(prompt))
    const headers = await asHttp(projectId, userId)
    const run = await request(app).post(`/api/v1/projects/${projectId}/import/review/run`).set(headers).send({ import_id: importId })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    const spine = (await spineRepository.get(projectId))!
    const flags = spine.flags.filter((f) => f.target_id === `guidance:${block.block_id}`)
    // Hai phát hiện trùng đoạn ⇒ một cờ; không thành cờ import_review thường
    expect(flags).toHaveLength(1)
    expect(flags[0]).toMatchObject({ rule_id: "import_needs_review", level: "yellow", resolved_at: null })
    expect(spine.flags.some((f) => f.rule_id === "import_review" && f.message.includes("chữ hướng dẫn của mẫu"))).toBe(false)

    const kept = await request(app).post(`/api/v1/projects/${projectId}/flags/${flags[0].id}/keep-guidance`).set(headers).send({})
    expect(kept.status, JSON.stringify(kept.body.error)).toBe(200)
    expect(kept.body.data.resolved_at).not.toBeNull()
    expect((await DocBlock.findOne({ _id: block._id }).lean())?.guidance_by).toContain("user-kept")
    // Bấm lại ⇒ không lỗi, cờ vẫn đóng
    expect((await request(app).post(`/api/v1/projects/${projectId}/flags/${flags[0].id}/keep-guidance`).set(headers).send({})).status).toBe(200)
    // Cờ không phải đoạn nghi hướng dẫn ⇒ từ chối
    const other = spine.flags.find((f) => f.resolved_at === null && !f.target_id?.startsWith("guidance:"))
    if (other) {
      const refused = await request(app).post(`/api/v1/projects/${projectId}/flags/${other.id}/keep-guidance`).set(headers).send({})
      expect(refused.status).toBe(400)
      expect(refused.body.error.code).toBe("FLAG_NOT_GUIDANCE")
    }
  })
})

describe("guidance_leftover trên đoạn người dùng đã Giữ nguyên", () => {
  it("bỏ hẳn phát hiện: không có cờ Cần xem của đoạn nghi hướng dẫn lẫn cờ import_review thường", async () => {
    const { projectId, importId, userId } = await toReviewGate("fixed", {
      srs: { extraBody: styled("u2", "5.10 Document Conventions") + p("[Describe the conventions.]") }
    })
    const block = (await DocBlock.findOne({ projectId, doc_version: IMPORTED_DOC_VERSION, section_id: "fixed:1", kind: "paragraph" }).lean())!
    await DocBlock.updateOne({ _id: block._id }, { $addToSet: { guidance_by: "user-kept" } })
    const leftover = { rule: "guidance_leftover", section_id: "fixed:1", message: "Đoạn này là chữ hướng dẫn của mẫu. Đề xuất: xoá đoạn này", block_ids: [block.block_id] }
    mockOverrides.next = (prompt) => (prompt.includes("# Import Review Existing") ? JSON.stringify({ findings: [leftover] }) : fakeMode1(prompt))
    const run = await request(app).post(`/api/v1/projects/${projectId}/import/review/run`).set(await asHttp(projectId, userId)).send({ import_id: importId })
    expect(run.status, JSON.stringify(run.body.error)).toBe(200)
    const spine = (await spineRepository.get(projectId))!
    expect(spine.flags.some((f) => f.target_id === `guidance:${block.block_id}`)).toBe(false)
    expect(spine.flags.some((f) => f.rule_id === "import_review" && f.message.includes("chữ hướng dẫn của mẫu"))).toBe(false)
  })
})
