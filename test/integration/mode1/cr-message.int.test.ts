/**
 * FLF-375 (business-flow nguyên tắc 9): tin nhắn trong lúc CR mở — câu hỏi được trả lời và KHÔNG thành yêu cầu bổ sung
 * của CR; lệnh sửa vẫn gộp vào CR như trước.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import { PERF_TARGETS, crToReady, importedProject, prompts, promptsOf, resetCrMock } from "../../helpers/mode1-cr-p4.js"
import { fakeCrClarify, fakeCrPropose } from "../../helpers/mode1.js"
import { ChangeRequest } from "../../../src/modules/change-request/change-request.model.js"

const QUESTION = "không vẽ lại hình à?"
const REPLY = "Có - sơ đồ use case sẽ được vẽ lại."
/** Tin không có động từ sửa, AI chat muốn hỏi lại ⇒ thật ra là nội dung cần sửa. */
const NEEDS_ASK = "job đêm thiếu ngưỡng đo được"

beforeEach(() =>
  resetCrMock((p) => fakeCrClarify(PERF_TARGETS)(p) ?? fakeCrPropose(p) ?? (p.includes(QUESTION) ? JSON.stringify({ reply: REPLY, questions: [] }) : p.includes(NEEDS_ASK) && p.includes("Open change request") ? JSON.stringify({ reply: "Mình cần biết ngưỡng.", questions: [{ question: "Ngưỡng bao nhiêu?", options: [{ label: "60 giây" }] }] }) : undefined))
)

describe("POST /change-requests/:crId/messages", () => {
  it("câu hỏi ⇒ AI trả lời kèm tóm tắt CR; không thêm yêu cầu bổ sung, CR giữ nguyên trạng thái", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr } = await crToReady(c)
    const res = await c.post(`${cr}/messages`, { text: QUESTION })
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.message).toEqual({ kind: "answer", reply: REPLY })
    const doc = (await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!
    expect(doc.amendments).toEqual([])
    expect(doc.status).toBe("ready_to_submit")
    // FLF-529: cặp hỏi-đáp lưu theo CR và trả về trong chi tiết CR ⇒ tải lại trang vẫn thấy
    expect(doc.side_messages.map((m) => ({ question: m.question, reply: m.reply }))).toEqual([{ question: QUESTION, reply: REPLY }])
    expect(res.body.data.change_request.side_messages).toMatchObject([{ question: QUESTION, reply: REPLY }])
    const prompt = prompts.filter((p) => p.includes(QUESTION)).at(-1)!
    expect(prompt).toContain(`Open change request ${crId}`)
  })

  it("lệnh sửa ⇒ gộp vào CR như /amend (quay lại làm rõ)", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr } = await crToReady(c)
    const res = await c.post(`${cr}/messages`, { text: "Đổi luôn ngưỡng thành 800 ms" })
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.message).toEqual({ kind: "amended" })
    const doc = (await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!
    expect(doc.amendments.map((a) => a.text)).toEqual(["Đổi luôn ngưỡng thành 800 ms"])
  })

  it("AI chat muốn hỏi lại ⇒ gộp vào CR để bước Làm rõ hỏi (không có hai người cùng hỏi)", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr } = await crToReady(c)
    const res = await c.post(`${cr}/messages`, { text: NEEDS_ASK })
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.message).toEqual({ kind: "amended" })
    const doc = (await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!
    expect(doc.amendments.map((a) => a.text)).toEqual([NEEDS_ASK])
  })
})

describe("POST /change-requests/:crId/messages kèm phần đang chọn (location_id)", () => {
  it("câu không phải câu hỏi (kể cả không có động từ sửa) ⇒ soạn lại đúng phần đó, không thành yêu cầu bổ sung", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr, verified } = await crToReady(c)
    const loc = verified.locations.find((l) => l.conclusion === "edit")!
    const res = await c.post(`${cr}/messages`, { text: "Chỉ 30 giây thôi", location_id: loc.location_id })
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.message).toEqual({ kind: "redrafted", location_id: loc.location_id })
    expect(promptsOf("# CR Propose").at(-1)).toContain("Chỉ 30 giây thôi")
    const doc = (await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!
    expect(doc.amendments).toEqual([])
    expect(doc.status).toBe("verifying")
  })

  it("câu hỏi ⇒ vẫn chỉ trả lời, không soạn lại phần đang chọn", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr, verified } = await crToReady(c)
    const loc = verified.locations.find((l) => l.conclusion === "edit")!
    const before = promptsOf("# CR Propose").length
    const res = await c.post(`${cr}/messages`, { text: QUESTION, location_id: loc.location_id })
    expect(res.body.data.message).toEqual({ kind: "answer", reply: REPLY })
    expect(promptsOf("# CR Propose").length).toBe(before)
    expect((await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!.status).toBe("ready_to_submit")
  })
})

describe("C-4: câu giải thích đề xuất cho người yêu cầu (explanation)", () => {
  it("prompt nêu ngôn ngữ chat; câu model viết lưu cùng đề xuất (gạch dài thành gạch nối), chỗ không đổi không có câu", async () => {
    const { c } = await importedProject()
    const { verified } = await crToReady(c)
    expect(promptsOf("# CR Propose").at(-1)).toContain("Chat language (only for `explanation`):")
    const nfr = verified.locations.find((l) => l.conclusion === "edit")!
    expect(nfr.proposal?.explanation).toBe("Mình đổi ngưỡng thành **1 giây** - đúng như bạn yêu cầu.")
    const other = verified.locations.find((l) => l.conclusion === "not_related")
    if (other) expect(other.proposal?.explanation ?? null).toBeNull()
  })
})

describe("Bỏ đề xuất rồi \"Đưa lại\" (action restore)", () => {
  it("bỏ ⇒ không áp, giữ bản AI soạn; đưa lại ⇒ đề xuất y như trước, không gọi AI; không còn gì thì 409", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr, verified } = await crToReady(c)
    const loc = verified.locations.find((l) => l.conclusion === "edit")!
    const at = `${cr}/locations/${loc.location_id}`

    const dropped = await c.patch(at, { conclusion: "not_related", reason: "Không cần" })
    expect(dropped.status, JSON.stringify(dropped.body.error)).toBe(200)
    const afterDrop = dropped.body.data.locations.find((l: { location_id: string }) => l.location_id === loc.location_id)
    expect(afterDrop).toMatchObject({ conclusion: "not_related", can_restore: true })
    expect(afterDrop.proposal.spine_ops).toEqual([])
    // Như FE: quyết xong ⇒ kiểm lại (bỏ hết chỗ sửa ⇒ không còn gì để ghi, CR đạt)
    expect((await c.post(`${cr}/verify`)).status).toBe(200)

    const before = promptsOf("# CR Propose").length
    const restored = await c.patch(at, { action: "restore" })
    expect(restored.status, JSON.stringify(restored.body.error)).toBe(200)
    const back = restored.body.data.locations.find((l: { location_id: string }) => l.location_id === loc.location_id)
    expect(back).toMatchObject({ conclusion: "edit", can_restore: false, manual: false })
    expect(back.proposal.spine_ops).toEqual(loc.proposal!.spine_ops)
    expect(back.proposal.explanation).toBe(loc.proposal!.explanation)
    expect(promptsOf("# CR Propose").length).toBe(before)
    expect((await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!.status).toBe("verifying")

    expect((await c.post(`${cr}/verify`)).status).toBe(200)
    const again = await c.patch(at, { action: "restore" })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe("CR_NOTHING_TO_RESTORE")
  })
})
