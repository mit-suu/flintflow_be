/**
 * I-4: chạy tiếp theo từng lượt AI (section nhiều lô dừng ở lô k ⇒ không gọi / trừ lại lô trước) + ước tính credit trước
 * khi trích (`GET /import` → `credit_estimate`) khớp số lượt / credit thật. Mongo thật + provider AI giả.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import { mockOverrides, resetMockLlm } from "../../helpers/mock-llm.js"
import { createMode1Project, fakeMode1, mode1Api } from "../../helpers/mode1.js"
import { importAtExtracting, useExtractConcurrency, runExtraction } from "../../helpers/mode1-import-p4.js"
import { seedFixture } from "../../setup.js"
import { AI_BLOCK_CHARS, estimateExtraction } from "../../../src/modules/import/extract.service.js"
import { AiActionError } from "../../../src/shared/ai/ai-action.types.js"
import { ExtractionDraft } from "../../../src/modules/import/extraction-draft.model.js"
import { ImportedDocument } from "../../../src/modules/import/imported-document.model.js"
import { getImportResponseSchema } from "../../../src/modules/import/import.dto.js"
import { makeSrsDocx } from "../../../src/modules/import/testing/srs-fixture.js"
import { buildPlaceholderPng } from "../../../src/modules/render/diagram-placeholder.js"
import { CreditWallet } from "../../../src/modules/credits/credit-wallet.model.js"
import { Membership } from "../../../src/modules/organization/membership.model.js"
import { Usage } from "../../../src/modules/spine/usage.model.js"

// Khẳng định thứ tự lượt gọi / số dư ví của bản tuần tự (FLF-392: song song ở extract-parallel.int.test.ts)
useExtractConcurrency(1)

/** Lượt gọi provider (kể cả retry): section + đoạn đánh dấu lô (`P01`…) có trong prompt. */
let calls: { section: string; marks: string[]; image: boolean }[] = []
const sectionOf = (prompt: string) => /Section \(registry id\): (\S+)/.exec(prompt)?.[1] ?? "?"
const record = (fn: (prompt: string) => string | Error | undefined) => (prompt: string) => {
  if (prompt.includes("# Import Extract") || prompt.includes("# Read Diagram Image"))
    calls.push({ section: sectionOf(prompt), marks: [...prompt.matchAll(/MARK-P(\d\d)/g)].map((m) => m[1]), image: prompt.includes("# Read Diagram Image") })
  return fn(prompt)
}

beforeEach(() => {
  resetMockLlm()
  calls = []
  mockOverrides.next = record(fakeMode1)
})

/** 10 đoạn ~5,9k ký tự ở mục 1 ⇒ ngân sách 24k chia 3 lô: [mục đích, P01–P04], [P05–P08], [P09–P10]. */
const LONG_OVERVIEW = Array.from({ length: 10 }, (_, i) => {
  const mark = `MARK-P${String(i + 1).padStart(2, "0")} `
  return mark + "Lumen keeps course material organised for small centres. ".repeat(Math.floor((AI_BLOCK_CHARS - 200) / 58))
})
const LONG = { srs: { overviewParagraphs: LONG_OVERVIEW } }

const wallet = async (userId: string) => CreditWallet.findOne({ userId }).lean()
const snapshot = async (importId: string) =>
  (await ExtractionDraft.find({ import_id: importId }).sort({ section_id: 1 }).lean()).map((d) => ({
    section_id: d.section_id,
    status: d.status,
    fields: d.fields,
    unmapped: d.unmapped_block_ids,
    images: d.diagram_images,
    partial: d.partial
  }))
const deducted = async (projectId: string, step: string) => Usage.countDocuments({ projectId, step_id: step, state: "deducted" })

describe("I-4 - chạy tiếp theo từng lô", () => {
  it("mục 3 lô, lô 2 lỗi ⇒ chạy tiếp từ lô 2: lô 1 không gọi lại, không trừ hai lần, kết quả như chạy một mạch", async () => {
    // chạy một mạch làm mốc
    const ref = await importAtExtracting(LONG)
    await runExtraction(ref.projectId, ref.userId, ref.importId)
    const overviewCalls = calls.filter((c) => c.section === "fixed:1")
    expect(overviewCalls.map((c) => c.marks[0])).toEqual(["01", "05", "09"])
    const expected = await snapshot(ref.importId)
    const refBalance = (await wallet(ref.userId))!.balance

    calls = []
    mockOverrides.next = record((prompt) => (sectionOf(prompt) === "fixed:1" && prompt.includes("MARK-P05") ? new Error("provider down") : fakeMode1(prompt)))
    const ctx = await importAtExtracting(LONG)
    const first = await runExtraction(ctx.projectId, ctx.userId, ctx.importId)
    expect(first.doc.paused?.reason).toBe("resume_later")
    expect(first.doc.extract_cursor).toBe("fixed:1")
    // lô 1 thành công (trừ 2 credit) + lô 2 lỗi (hoàn) — tiến độ lưu 1 lượt
    expect(calls.map((c) => c.marks[0])).toEqual(["01", "05"])
    expect(await deducted(ctx.projectId, "I-4:fixed:1")).toBe(1)
    const paused = (await ExtractionDraft.findOne({ import_id: ctx.importId, section_id: "fixed:1" }).lean())!
    expect(paused).toMatchObject({ status: "failed", partial: { steps_done: 1 } })
    expect(paused.partial!.raw_steps).toHaveLength(1)
    expect(await wallet(ctx.userId)).toMatchObject({ balance: 998, reserved: 0 })

    // ước tính lúc dừng = phần còn lại (2 lô của mục 1 + 5 mục chữ khác + mục riêng "5.9 Team Notes", FLF-444)
    expect(await estimateExtraction(ctx.projectId, first.doc)).toMatchObject({ text_batches: 8, diagram_images: 0, ai_calls: 8, credits: 16 })

    calls = []
    mockOverrides.next = record(fakeMode1)
    await ImportedDocument.updateOne({ _id: ctx.importId }, { $set: { paused: null } })
    const resumed = await runExtraction(ctx.projectId, ctx.userId, ctx.importId)
    expect(resumed.doc.status).toBe("baselining")
    expect(calls.filter((c) => c.section === "fixed:1").map((c) => c.marks[0])).toEqual(["05", "09"])
    expect(calls).toHaveLength(8)
    expect(await deducted(ctx.projectId, "I-4:fixed:1")).toBe(3)
    expect(await Usage.countDocuments({ projectId: ctx.projectId, state: "reserved" })).toBe(0)
    // tổng tiền như chạy một mạch
    expect(await wallet(ctx.userId)).toMatchObject({ balance: refBalance, reserved: 0 })
    const after = await snapshot(ctx.importId)
    expect(after).toEqual(expected)
    expect(after.every((d) => d.partial === null && d.status === "done")).toBe(true)
  }, 60_000)

  it("hết credit giữa hai lô ⇒ section vẫn pending, chạy tiếp từ lô chưa trả tiền", async () => {
    // 3 credit: đủ lô 1 (2 credit), lô 2 thiếu
    const ctx = await importAtExtracting({ ...LONG, balance: 3 })
    const first = await runExtraction(ctx.projectId, ctx.userId, ctx.importId)
    expect(first.doc.paused?.reason).toBe("credits")
    expect(calls.map((c) => c.marks[0])).toEqual(["01"])
    expect((await ExtractionDraft.findOne({ import_id: ctx.importId, section_id: "fixed:1" }).lean())).toMatchObject({ status: "pending", partial: { steps_done: 1 } })

    await CreditWallet.updateOne({ userId: ctx.userId }, { $set: { balance: 1000 } })
    calls = []
    await runExtraction(ctx.projectId, ctx.userId, ctx.importId)
    expect(calls.filter((c) => c.section === "fixed:1").map((c) => c.marks[0])).toEqual(["05", "09"])
    expect(await deducted(ctx.projectId, "I-4:fixed:1")).toBe(3)
  }, 60_000)
})

describe("FLF-530: lô bị AI cắt ở max_tokens", () => {
  /** 10 đoạn ngắn ở mục 1 ⇒ một lô (dưới trần ký tự và trần số block). */
  const SHORT = { srs: { overviewParagraphs: Array.from({ length: 10 }, (_, i) => `MARK-P${String(i + 1).padStart(2, "0")} Lumen keeps course material organised.`) } }

  it("lô bị cắt cả sau các lượt thử ⇒ chia đôi, đọc từng nửa, mục đọc xong không dừng; nửa vẫn bị cắt ⇒ chia tiếp", async () => {
    // Đầu ra "quá dài" khi lô của mục 1 có hơn 3 đoạn đánh dấu. Lô = đoạn mục đích + P01–P10 (11 block) ⇒ 6 + 5 ⇒
    // [mục đích, P01, P02] + [P03–P05], [P06–P08] + [P09, P10]
    mockOverrides.next = record((prompt) =>
      sectionOf(prompt) === "fixed:1" && [...prompt.matchAll(/MARK-P\d\d/g)].length > 3
        ? new AiActionError(422, "Anthropic response was truncated (max_tokens=16384).", "RESPONSE_TRUNCATED")
        : fakeMode1(prompt)
    )
    const ctx = await importAtExtracting(SHORT)
    const run = await runExtraction(ctx.projectId, ctx.userId, ctx.importId)
    expect(run.doc.paused).toBeFalsy()
    expect(run.doc.status).toBe("baselining")
    // Lượt thành công của mục 1: đúng các phần đã chia, theo thứ tự, phủ đủ 10 đoạn
    const ok = calls.filter((c) => c.section === "fixed:1" && c.marks.length && c.marks.length <= 3).map((c) => c.marks)
    expect(ok).toEqual([["01", "02"], ["03", "04", "05"], ["06", "07", "08"], ["09", "10"]])
    const draft = (await ExtractionDraft.findOne({ import_id: ctx.importId, section_id: "fixed:1" }).lean())!
    expect(draft).toMatchObject({ status: "done", partial: null, error: null })
  }, 120_000)

  it("lô một block vẫn bị cắt ⇒ không chia được, dừng chờ Tiếp tục như cũ", async () => {
    mockOverrides.next = record((prompt) =>
      sectionOf(prompt) === "fixed:1" && prompt.includes("MARK-P")
        ? new AiActionError(422, "Anthropic response was truncated (max_tokens=16384).", "RESPONSE_TRUNCATED")
        : fakeMode1(prompt)
    )
    const ctx = await importAtExtracting({ srs: { overviewParagraphs: ["MARK-P01 Lumen keeps course material organised."] } })
    const run = await runExtraction(ctx.projectId, ctx.userId, ctx.importId)
    expect(run.doc.paused?.reason).toBe("resume_later")
    expect(run.doc.extract_cursor).toBe("fixed:1")
  }, 120_000)
})

describe("I-4 - ước tính credit", () => {
  const PNG = buildPlaceholderPng(12, 7, 0x40)
  const EMF = Buffer.from([0x01, 0x00, 0x00, 0x00, 0x6c, 0x00, 0x00, 0x00, 0, 0, 0, 0])
  const IMAGES = {
    srs: {
      overviewParagraphs: LONG_OVERVIEW,
      images: [
        { name: "image1.png", data: PNG, caption: "Figure 1 USECASE-IMG use case diagram" },
        // EMF không gửi được ⇒ không tính; ảnh chụp màn hình ⇒ `readsImage` bỏ
        { name: "image2.emf", data: EMF, caption: "Figure 2 Context diagram" },
        { name: "image3.png", data: PNG, caption: "Figure 3 Login screenshot" }
      ]
    }
  }

  it("ước tính = số lượt AI + trần giữ credit (quyết toán token thực tế ≤ ước tính)", async () => {
    const ctx = await importAtExtracting(IMAGES)
    const estimate = await estimateExtraction(ctx.projectId, { _id: ctx.importId } as never)
    const before = (await wallet(ctx.userId))!.balance
    await runExtraction(ctx.projectId, ctx.userId, ctx.importId)
    const charged = before - (await wallet(ctx.userId))!.balance
    expect(estimate).toEqual({
      text_batches: calls.filter((c) => !c.image).length,
      diagram_images: calls.filter((c) => c.image).length,
      ai_calls: calls.length,
      credits: 20
    })
    // FLF-444: + một lô chữ của mục riêng "5.9 Team Notes" (đọc theo nội dung)
    expect(estimate).toMatchObject({ text_batches: 9, diagram_images: 1, ai_calls: 10, credits: 20 })
    // estimate.credits là cận trên mức giữ (20 = 10 lượt × 2), còn thực trừ quyết toán theo token nên <= 20
    expect(charged).toBeGreaterThanOrEqual(calls.length)
    expect(charged).toBeLessThanOrEqual(estimate!.credits)
    expect(await Usage.countDocuments({ projectId: ctx.projectId, state: "deducted" })).toBe(calls.length)
    // xong hết ⇒ không còn gì phải chạy
    expect(await estimateExtraction(ctx.projectId, { _id: ctx.importId } as never)).toMatchObject({ ai_calls: 0, credits: 0 })
  }, 60_000)

  it("FLF-343 GET /import: ước tính một lần sau upload (I-4 + kiểm tra AI) + số dư ví org; Viewer không thấy; credit thực trừ ≤ ước tính; chạy xong ⇒ null", async () => {
    const seeded = await seedFixture("minimal", { balance: 7 })
    const projectId = await createMode1Project(seeded)
    const c = mode1Api(seeded, projectId)
    const up = await c.upload(await makeSrsDocx({ numberedOnly: true }))
    const id = up.body.data.import.id as string
    expect(up.body.data.import.status).toBe("extracting")

    const view = getImportResponseSchema.parse((await c.get("/import")).body.data)
    const est = view.credit_estimate!
    expect(est).toMatchObject({ ai_calls: expect.any(Number), available_credits: 7 })
    // I-4 2 credit / lượt; kiểm tra 3 credit / lượt (lô 1.11 + một lượt kiểm chéo)
    expect(est.check_calls).toBeGreaterThanOrEqual(2)
    expect(est.credits).toBe((est.ai_calls - est.check_calls!) * 2 + est.check_calls! * 3)

    // Viewer không đọc luồng import (dữ liệu làm việc — UC-47)
    await Membership.updateOne({ userId: seeded.userId }, { $set: { role: "viewer" } })
    expect((await c.get("/import")).status).toBe(403)
    await Membership.updateOne({ userId: seeded.userId }, { $set: { role: "lead" } })

    await CreditWallet.updateOne({ organizationId: seeded.orgId }, { $set: { balance: 1000 } })
    const ready = getImportResponseSchema.parse((await c.get("/import")).body.data)
    expect(ready.credit_estimate).toMatchObject({ credits: est.credits, available_credits: 1000 })

    const ex = await c.extractAndWait(id)
    expect(ex.res.status).toBe(200)
    expect(ex.run?.import.status).toBe("gap_review")
    expect(calls).toHaveLength(ready.credit_estimate!.ai_calls - est.check_calls!)
    const wallet = await CreditWallet.findOne({ organizationId: seeded.orgId }).lean()
    expect(1000 - wallet!.balance).toBeLessThanOrEqual(est.credits)
    const done = getImportResponseSchema.parse((await c.get("/import")).body.data)
    expect(done.credit_estimate).toBeNull()
  }, 60_000)
})
