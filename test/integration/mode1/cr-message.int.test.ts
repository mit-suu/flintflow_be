/**
 * FLF-375 (business-flow nguyên tắc 9) + FLF-546: tin nhắn trong lúc CR mở. Một lượt AI chat đọc ý định (mock trả cờ như
 * model thật): câu hỏi được trả lời và KHÔNG thành yêu cầu bổ sung; lệnh sửa (`edit_request`) gộp vào CR; lúc CR đang chờ
 * trả lời, câu trả lời / đổi ý / câu mơ hồ (`clarify_reply`) thành câu trả lời tự do của vòng hỏi rồi chạy lại C-2.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import { PERF_TARGETS, crToReady, detail, importedProject, newCr, prompts, promptsOf, resetCrMock } from "../../helpers/mode1-cr-p4.js"
import { fakeCrClarify, fakeCrPropose } from "../../helpers/mode1.js"
import { ChangeRequest } from "../../../src/modules/change-request/change-request.model.js"

const QUESTION = "không vẽ lại hình à?"
const REPLY = "Có - sơ đồ use case sẽ được vẽ lại."
const EDIT = "Đổi luôn ngưỡng thành 800 ms"
/** Lệnh không mở bằng động từ sửa quen: chỉ AI nhận ra được. */
const SOFT_EDIT = "tôi nghĩ nên gộp 2 bảng này"
const ASKS_BACK = "job đêm thiếu ngưỡng đo được"
const REDRAW = "vẽ lại sơ đồ thôi, sơ đồ hiện tại xấu"
const VAGUE = "ok"
const WITHDRAW = "thôi không sửa nữa"
const BROKEN = "câu làm AI lỗi"
/** Bỏ cả yêu cầu khi CR không còn vòng hỏi đang chờ (đã có đề xuất). */
const DROP_ALL = "bỏ yêu cầu này đi"

const json = (v: unknown) => JSON.stringify(v)
const chatPrompt = (text: string) => prompts.filter((p) => p.includes("Open change request") && !p.includes("# CR ") && p.includes(text)).at(-1)

/** AI chat giả: đọc tin user trong prompt CHAT của CR, trả cờ ý định như model thật sẽ trả. */
const fakeCrChat = (p: string): string | undefined => {
  if (!p.includes("Open change request") || p.includes("# CR ")) return undefined
  const has = (t: string) => p.includes(`**Tin nhắn mới nhất từ người dùng:**\n${t}`)
  if (has(QUESTION)) return json({ reply: REPLY, questions: [] })
  if (has(EDIT) || has(SOFT_EDIT) || has("Chỉ 30 giây thôi")) return json({ reply: "Mình dựng bản sửa.", questions: [], edit_request: true })
  if (has(ASKS_BACK)) return json({ reply: "Mình cần biết ngưỡng.", questions: [{ question: "Ngưỡng bao nhiêu?", options: [{ label: "60 giây" }] }] })
  if (has(REDRAW) || has(VAGUE) || has(WITHDRAW)) return json({ reply: "Mình đọc lại yêu cầu theo ý bạn.", questions: [], clarify_reply: true })
  if (has(BROKEN)) return json({ reply: "", questions: [] })
  if (has(DROP_ALL)) return json({ reply: "Bạn chắc muốn huỷ yêu cầu này chứ?", questions: [], withdraw: true })
  return undefined
}

/** C-2 giả cho CR mơ hồ: vòng đầu hỏi 2 câu; câu trả lời tự do rõ ⇒ đi tiếp, mơ hồ ⇒ hỏi lại, rút lại ⇒ withdraw. */
const fakeAmbiguousClarify = (p: string): string | undefined => {
  if (!p.includes("# CR Clarify")) return undefined
  const freeReply = (t: string) => p.includes(`instead of per question): "${t}"`)
  if (freeReply(REDRAW)) return json({ ambiguous: false, questions: [], targets: PERF_TARGETS })
  if (freeReply(WITHDRAW)) return json({ ambiguous: false, questions: [], withdraw: true, targets: PERF_TARGETS })
  if (freeReply(VAGUE)) return json({ ambiguous: true, questions: ["Bạn muốn đổi phần nào của sơ đồ?"], targets: { entity_paths: [], keywords: [] } })
  return json({ ambiguous: true, questions: ["What to change?", "Which part?"], targets: { entity_paths: [], keywords: [] } })
}

beforeEach(() => resetCrMock((p) => fakeCrClarify(PERF_TARGETS)(p) ?? fakeCrPropose(p) ?? fakeCrChat(p)))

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
    // Hỏi sau mọi vòng làm rõ, không có vòng đang chờ ⇒ FE xếp cặp này sau các vòng (không chen vào giữa vòng)
    expect(res.body.data.change_request.side_messages[0]).toMatchObject({ after_round: doc.clarifications.length, while_asking: false })
    const prompt = chatPrompt(QUESTION)!
    expect(prompt).toContain(`Open change request ${crId}`)
    // Không chờ trả lời ⇒ mục câu đang hỏi không hiện; mục CR luôn hiện
    expect(prompt).toContain("Đang mở một yêu cầu thay đổi")
    expect(prompt).not.toContain("đang chờ người dùng trả lời các câu hỏi làm rõ")
    // Ngoài vòng hỏi ⇒ AI được dặn nhận lời bỏ cả yêu cầu (`withdraw`)
    expect(prompt).toContain("Bỏ cả yêu cầu thay đổi")
  })

  it("muốn bỏ cả yêu cầu khi đã có đề xuất ⇒ `withdraw` để FE hỏi huỷ; CR không đổi, không lưu cặp hỏi-đáp", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr } = await crToReady(c)
    const res = await c.post(`${cr}/messages`, { text: DROP_ALL })
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.message).toEqual({ kind: "withdraw" })
    const doc = (await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!
    expect(doc.status).toBe("ready_to_submit")
    expect(doc.side_messages).toEqual([])
    expect(doc.amendments).toEqual([])
  })

  it.each([EDIT, SOFT_EDIT])("AI nhận là lệnh sửa (%s) ⇒ gộp vào CR như /amend", async (text) => {
    const { c, projectId } = await importedProject()
    const { crId, cr } = await crToReady(c)
    const res = await c.post(`${cr}/messages`, { text })
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.message).toEqual({ kind: "amended" })
    const doc = (await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!
    expect(doc.amendments.map((a) => a.text)).toEqual([text])
  })

  it("AI chat muốn hỏi lại (không phải lệnh sửa) ⇒ trả lời, câu hỏi in thành danh sách; không tự gộp vào CR", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr } = await crToReady(c)
    const res = await c.post(`${cr}/messages`, { text: ASKS_BACK })
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.message).toEqual({ kind: "answer", reply: "Mình cần biết ngưỡng.\n\n1. Ngưỡng bao nhiêu?" })
    expect((await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!.amendments).toEqual([])
  })

  it("AI không trả lời được ⇒ 502, không có luật từ khoá dự phòng (CR không đổi)", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr } = await crToReady(c)
    const res = await c.post(`${cr}/messages`, { text: BROKEN })
    expect(res.status).toBe(502)
    const doc = (await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!
    expect(doc.amendments).toEqual([])
    expect(doc.status).toBe("ready_to_submit")
  })
})

describe("POST /change-requests/:crId/messages kèm phần đang chọn (location_id)", () => {
  it("AI nhận là hướng sửa (kể cả không có động từ sửa) ⇒ soạn lại đúng phần đó, không thành yêu cầu bổ sung", async () => {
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

describe("FLF-546: gõ tự do lúc AI đang hỏi (awaiting_answers)", () => {
  beforeEach(() => resetCrMock((p) => fakeAmbiguousClarify(p) ?? fakeCrPropose(p) ?? fakeCrChat(p)))

  /** CR mơ hồ đang chờ trả lời 2 câu (như ảnh lỗi). */
  const waitingCr = async () => {
    const { c, projectId } = await importedProject()
    const crId = await newCr(c, "ERD", "AMBIGUOUS-CR: trong mục 3.1.6 ERD")
    expect(detail(await c.post(`/change-requests/${crId}/clarify`)).pending_questions).toHaveLength(2)
    const load = async () => (await ChangeRequest.findOne({ projectId, cr_id: crId }).lean())!
    return { c, crId, load, send: (text: string) => c.post(`/change-requests/${crId}/messages`, { text }) }
  }

  it("đổi ý (đúng câu trong ảnh lỗi) ⇒ câu trả lời tự do của vòng đang chờ, C-2 đọc nó và đi tiếp; vòng hỏi giữ trong lịch sử", async () => {
    const { send, load } = await waitingCr()
    const res = await send(REDRAW)
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.message).toEqual({ kind: "clarified" })
    expect(res.body.data.change_request.clarifications[0]).toMatchObject({ answers: [], free_reply: REDRAW })
    const doc = await load()
    expect(doc.status).toBe("impact_review")
    expect(doc.amendments).toEqual([])
    expect(doc.clarifications).toHaveLength(1)
    expect(promptsOf("# CR Clarify").at(-1)).toContain(`Free reply (the user answered in their own words instead of per question): "${REDRAW}"`)
    // AI chat thấy đúng các câu đang hỏi
    expect(chatPrompt(REDRAW)).toContain("1. What to change?\n2. Which part?")
  })

  it("câu mơ hồ ⇒ C-2 hỏi lại một vòng mới, vòng cũ còn nguyên với chữ đã gõ", async () => {
    const { send, load } = await waitingCr()
    const res = await send(VAGUE)
    expect(res.body.data.message).toEqual({ kind: "clarified" })
    expect(res.body.data.pending_questions).toEqual(["Bạn muốn đổi phần nào của sơ đồ?"])
    expect(res.body.data.change_request.clarify_round).toMatchObject({ n: 2, max: 3 })
    const doc = await load()
    expect(doc.status).toBe("awaiting_answers")
    expect(doc.clarifications.map((r) => r.free_reply ?? null)).toEqual([VAGUE, null])
    // FLF-551: vòng 2 chỉ có một câu ⇒ chữ gõ ở ô chat là câu trả lời của đúng câu đó
    await send(REDRAW)
    expect((await load()).clarifications[1]).toMatchObject({ answers: [REDRAW] })
  })

  it("câu hỏi lúc đang chờ ⇒ chỉ được trả lời; vòng hỏi + bộ đếm vòng không đổi", async () => {
    const { send, load } = await waitingCr()
    const res = await send(QUESTION)
    expect(res.body.data.message).toEqual({ kind: "answer", reply: REPLY })
    expect(res.body.data.pending_questions).toHaveLength(2)
    expect(res.body.data.change_request.clarify_round).toMatchObject({ n: 1 })
    const doc = await load()
    expect(doc.status).toBe("awaiting_answers")
    expect(doc.clarifications).toHaveLength(1)
    expect(doc.clarifications[0].free_reply).toBeUndefined()
    // Hỏi lúc vòng 1 đang chờ ⇒ cặp hỏi-đáp nằm giữa câu hỏi và câu trả lời của vòng 1
    expect(doc.side_messages.map((m) => ({ after_round: m.after_round, while_asking: m.while_asking }))).toEqual([{ after_round: 1, while_asking: true }])
    // Đang chờ trả lời ⇒ lời rút lại là câu trả lời tự do (mục 5e), không có mục bỏ cả yêu cầu
    expect(chatPrompt(QUESTION)).not.toContain("Bỏ cả yêu cầu thay đổi")
  })

  it("lời rút lại gõ tự do ⇒ hỏi huỷ CR (withdraw_suggested), không tự huỷ", async () => {
    const { send, load } = await waitingCr()
    const res = await send(WITHDRAW)
    expect(res.body.data.message).toEqual({ kind: "clarified" })
    expect(res.body.data.change_request.withdraw_suggested).toBe(true)
    expect((await load()).status).not.toBe("cancelled")
  })

  it("AI nhận là lệnh sửa lúc đang chờ ⇒ cũng là câu trả lời tự do (đổi ý thay vòng hỏi), không thành lệnh gộp", async () => {
    const { send, load } = await waitingCr()
    const res = await send(EDIT)
    expect(res.body.data.message).toEqual({ kind: "clarified" })
    const doc = await load()
    expect(doc.amendments).toEqual([])
    expect(doc.clarifications[0].free_reply).toBe(EDIT)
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
