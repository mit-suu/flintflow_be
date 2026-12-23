/**
 * FLF-198 WP-4 — khoá step, trạng thái lượt chạy và huỷ lượt, qua HTTP trên Mongo thật.
 *
 * Ba chỗ mà lượt test UI gãy và không unit test nào bắt được, vì chúng là hành vi của **collection thật**
 * (`step_runs`) chứ không phải của hàm thuần: khoá hết hạn được, `GET /run-state` dựng lại đúng chỗ sau
 * reload, và `POST /cancel` nhả khoá ngay để chạy lại (BUG-05, BUG-07).
 */
import { describe, it, expect } from "vitest"
import request from "supertest"
import app from "../../src/app.js"
import { seedFixture, type SeededFixture } from "../setup.js"
import { acquireRun, finishRun, LOCK_TTL_MS, touchRun } from "../../src/modules/pipeline/run-state.service.js"
import { StepRun } from "../../src/modules/pipeline/run-state.model.js"
import { CreditWallet } from "../../src/modules/credits/credit-wallet.model.js"

const api = (seeded: SeededFixture) => {
  const auth = { Authorization: `Bearer ${seeded.token}` }
  const base = `/api/v1/projects/${seeded.projectId}`
  return {
    get: (suffix: string) => request(app).get(`${base}${suffix}`).set(auth),
    post: (suffix: string, body: object = {}) => request(app).post(`${base}${suffix}`).set(auth).send(body)
  }
}

describe("run-state qua HTTP (BUG-05, BUG-07)", () => {
  it("step chưa chạy lần nào ⇒ run-state null; lượt đang chạy trả đúng stage và câu hỏi", async () => {
    const seeded = await seedFixture("minimal")
    const client = api(seeded)

    expect((await client.get("/steps/S-3.1/run-state")).body.data).toBeNull()

    const run = await acquireRun(seeded.projectId, "S-3.1", { sessionId: seeded.sessionId, by: seeded.userId })
    await touchRun(seeded.projectId, "S-3.1", run.run_id, {
      status: "waiting_answer",
      stage: "ask",
      detail_vi: "Chờ bạn trả lời 2 câu",
      questions: [
        { id: "Q1", text: "Actor chính là ai?" },
        { id: "Q2", text: "Ai duyệt?" }
      ]
    })

    const state = (await client.get("/steps/S-3.1/run-state")).body.data
    expect(state).toMatchObject({ step_id: "S-3.1", status: "waiting_answer", stage: "ask", alive: true })
    expect(state.questions).toHaveLength(2)

    const active = (await client.get("/run-state/active")).body.data
    expect(active.step_id).toBe("S-3.1")
  })

  it("huỷ xong thì lượt bị ngắt ghi trạng thái cuối trễ không đè được ⇒ mở lại trang không thấy lỗi", async () => {
    const seeded = await seedFixture("minimal")
    const client = api(seeded)
    const run = await acquireRun(seeded.projectId, "S-3.1", { sessionId: seeded.sessionId, by: seeded.userId })
    expect((await client.post("/steps/S-3.1/cancel")).body.data).toMatchObject({ cancelled: true })

    await finishRun(seeded.projectId, "S-3.1", run.run_id, "interrupted", { error: { code: "AI_PROVIDER_ERROR", message: "Lượt chạy đã bị huỷ." } })
    expect(await touchRun(seeded.projectId, "S-3.1", run.run_id, { status: "gate", stage: "gate" })).toBe(false)

    expect((await client.get("/steps/S-3.1/run-state")).body.data).toMatchObject({ status: "cancelled", error: null })
    expect((await client.get("/run-state/active")).body.data).toBeNull()
  })

  it("BF §3.2: câu hỏi đang chờ treo ở người khởi động lượt — run-state trả by/by_name; người khác /answer ⇒ 403 STEP_NOT_REQUESTER", async () => {
    const seeded = await seedFixture("minimal")
    const run = await acquireRun(seeded.projectId, "S-3.1", { sessionId: seeded.sessionId, by: seeded.userId })
    await touchRun(seeded.projectId, "S-3.1", run.run_id, { status: "waiting_answer", stage: "ask", questions: [{ id: "Q1", text: "Actor chính là ai?" }], release: true })

    const state = (await api(seeded).get("/steps/S-3.1/run-state")).body.data
    expect(state).toMatchObject({ by: seeded.userId, by_name: expect.any(String) })

    const { User } = await import("../../src/modules/user/user.model.js")
    const { Membership } = await import("../../src/modules/organization/membership.model.js")
    const { authAs } = await import("../setup.js")
    const email = `analyst-${Date.now()}@flintflow.test`
    const other = await User.create({ email, name: "Bình", password: "test-password-123", emailVerified: true })
    await Membership.create({ organizationId: seeded.orgId, userId: other._id, role: "analyst" })
    const token = await authAs({ _id: other._id, email, orgId: seeded.orgId })

    const res = await api({ ...seeded, token }).post("/steps/S-3.1/answer", { session_id: seeded.sessionId, answers: [{ question_id: "Q1", answer: "Khách đặt sân" }] })
    expect(res.status, JSON.stringify(res.body)).toBe(403)
    expect(res.body.error.code).toBe("STEP_NOT_REQUESTER")
    expect(res.body.error.message).toContain("treo ở")
  })

  it("FLF-222: lượt chờ lưu pending_answer ở DB nhưng GET /run-state không trả field nội bộ đó", async () => {
    const seeded = await seedFixture("minimal")
    const run = await acquireRun(seeded.projectId, "S-3.1", { sessionId: seeded.sessionId, by: seeded.userId })
    await touchRun(seeded.projectId, "S-3.1", run.run_id, {
      status: "waiting_answer",
      stage: "ask",
      questions: [{ id: "Q1", text: "Actor chính là ai?" }],
      pending_answer: {
        kind: "step",
        unit: "S-3.1",
        session_id: seeded.sessionId,
        asked: [{ question: "Actor chính là ai?", options: [], topic_key: "primary_actor" }],
        base_answers_text: ""
      },
      release: true
    })

    const stored = await StepRun.findOne({ step_id: "S-3.1" }).lean()
    expect(stored?.pending_answer).toMatchObject({ kind: "step", asked: [{ topic_key: "primary_actor" }] })
    expect(new Date(stored!.locked_until).getTime()).toBeLessThanOrEqual(Date.now())

    const state = (await api(seeded).get("/steps/S-3.1/run-state")).body.data
    // Lượt chờ nhả khoá nhưng vẫn trả lời được (còn pending_answer) ⇒ còn sống — FE không được báo "bị gián đoạn"
    expect(state).toMatchObject({ status: "waiting_answer", alive: true })
    expect(state).not.toHaveProperty("pending_answer")
  })

  it("FLF-332: lượt gãy vì AI lỗi ⇒ run-state paused_reason ai_error và /run-state/active vẫn trả lượt đó sau khi mở lại", async () => {
    const seeded = await seedFixture("minimal")
    const client = api(seeded)
    const run = await acquireRun(seeded.projectId, "S-3.1", { sessionId: seeded.sessionId, by: seeded.userId })
    await finishRun(seeded.projectId, "S-3.1", run.run_id, "interrupted", { error: { code: "AI_PROVIDER_ERROR", message: "Dịch vụ AI đang gặp sự cố." } })

    const state = (await client.get("/steps/S-3.1/run-state")).body.data
    expect(state).toMatchObject({ status: "interrupted", paused_reason: "ai_error", error: { code: "AI_PROVIDER_ERROR" } })
    expect((await client.get("/run-state/active")).body.data).toMatchObject({ step_id: "S-3.1", paused_reason: "ai_error" })

    // Gián đoạn vì lý do khác thì không phải tạm dừng
    const other = await acquireRun(seeded.projectId, "S-3.1", { sessionId: seeded.sessionId, by: seeded.userId })
    await finishRun(seeded.projectId, "S-3.1", other.run_id, "interrupted", { error: { code: "SPINE_VERSION_CONFLICT", message: "Tài liệu vừa đổi." } })
    expect((await client.get("/steps/S-3.1/run-state")).body.data.paused_reason).toBeNull()
    expect((await client.get("/run-state/active")).body.data).toBeNull()
  })

  it("FLF-537: lượt gãy vì hết credit ⇒ paused_reason credits, vẫn là lượt active; mở lại trang (POST /resume) không đưa bước về pending", async () => {
    const inProgress = (spine: Record<string, unknown>) => {
      spine.steps = [{ id: "S-3.1", status: "in_progress", first_seq: null, last_seq: null, accepted_at: null }]
      ;(spine.progress as Record<string, unknown>).current_step = "S-3.1"
    }
    const seeded = await seedFixture("minimal", { mutate: inProgress })
    const client = api(seeded)
    await CreditWallet.updateOne({ organizationId: seeded.orgId }, { $set: { balance: 3, reserved: 0 } })
    const run = await acquireRun(seeded.projectId, "S-3.1", { sessionId: seeded.sessionId, by: seeded.userId })
    await finishRun(seeded.projectId, "S-3.1", run.run_id, "interrupted", { error: { code: "INSUFFICIENT_CREDIT", message: "Không đủ credit.", meta: { cost: 10, available: 3 } } })

    expect((await client.get("/steps/S-3.1/run-state")).body.data).toMatchObject({ status: "interrupted", paused_reason: "credits" })
    expect((await client.get("/run-state/active")).body.data).toMatchObject({ step_id: "S-3.1", paused_reason: "credits", error: { meta: { cost: 10 } } })
    // Bước đang dừng không phải "đang chạy" trong danh sách bước
    expect((await client.get("/steps")).body.data.steps.find((s: { id: string }) => s.id === "S-3.1").running).toBe(false)
    // Nạp đủ credit ⇒ thôi coi là lượt dừng (mở lại trang không bật lại hộp hết credit), resume vẫn không revert
    await CreditWallet.updateOne({ organizationId: seeded.orgId }, { $set: { balance: 50 } })
    expect((await client.get("/run-state/active")).body.data).toBeNull()
    const resumed = await client.post("/resume")
    expect(resumed.status).toBe(200)
    expect(resumed.body.data.reverted_step).toBeNull()

    // Gãy vì lý do khác ⇒ mở lại vẫn đưa bước bỏ dở về pending như cũ
    const other = await acquireRun(seeded.projectId, "S-3.1", { sessionId: seeded.sessionId, by: seeded.userId })
    await finishRun(seeded.projectId, "S-3.1", other.run_id, "interrupted", { error: { code: "SPINE_VERSION_CONFLICT", message: "Tài liệu vừa đổi." } })
    expect((await client.post("/resume")).body.data.reverted_step).toBe("S-3.1")
  })

  it("FLF-332: GET /run-estimate ước tính credit lượt chạy liền kèm credit khả dụng; `from` lạ ⇒ 404", async () => {
    const seeded = await seedFixture("minimal")
    const client = api(seeded)
    const res = await client.get("/run-estimate?scope=unit")
    expect(res.status).toBe(200)
    const est = res.body.data
    expect(est.scope).toBe("unit")
    expect(est.units).toHaveLength(1)
    expect(est.units[0]).toMatchObject({ unit: est.from_step.replace(/\.\d+$/, "") })
    expect(est.credits_total).toBeGreaterThan(0)
    expect(est.steps_total).toBe(est.units[0].steps)
    expect(typeof est.available_credits).toBe("number")

    const all = (await client.get("/run-estimate")).body.data
    expect(all.scope).toBe("all")
    expect(all.credits_total).toBeGreaterThanOrEqual(est.credits_total)
    expect(all.units.length).toBeGreaterThan(est.units.length)

    expect((await client.get("/run-estimate?from=S-5@S99")).status).toBe(404)
  })

  it("huỷ lượt nhả khoá ngay: lượt mới chiếm được, và run-state báo cancelled", async () => {
    const seeded = await seedFixture("minimal")
    const client = api(seeded)
    const run = await acquireRun(seeded.projectId, "S-3.1", { by: seeded.userId })

    // Khoá đang giữ ⇒ lượt thứ hai bị từ chối
    await expect(acquireRun(seeded.projectId, "S-3.1", { by: seeded.userId })).rejects.toMatchObject({ code: "STEP_NOT_RUNNABLE" })

    const cancelled = await client.post("/steps/S-3.1/cancel")
    expect(cancelled.status).toBe(200)
    expect(cancelled.body.data).toMatchObject({ cancelled: true, run_id: run.run_id })
    expect((await client.get("/steps/S-3.1/run-state")).body.data.status).toBe("cancelled")

    await expect(acquireRun(seeded.projectId, "S-3.1", { by: seeded.userId })).resolves.toMatchObject({ status: "running" })
  })

  it("lượt chết giữa chừng (hết heartbeat) ⇒ khoá tự hết hạn, run-state báo không còn sống", async () => {
    const seeded = await seedFixture("minimal")
    const client = api(seeded)
    const run = await acquireRun(seeded.projectId, "S-3.1", { by: seeded.userId })

    // Giả lập tiến trình chết: khoá quá hạn mà status vẫn "running"
    await StepRun.updateOne({ step_id: "S-3.1", run_id: run.run_id }, { $set: { locked_until: new Date(Date.now() - LOCK_TTL_MS) } })

    const state = (await client.get("/steps/S-3.1/run-state")).body.data
    expect(state).toMatchObject({ status: "running", alive: false })
    await expect(acquireRun(seeded.projectId, "S-3.1", { by: seeded.userId })).resolves.toMatchObject({ status: "running" })
  })

  it("giai đoạn không còn bước nào ⇒ luồng SSE đóng ngay, không treo client", async () => {
    const seeded = await seedFixture("minimal")
    // `S-9` không phải giai đoạn đang tới lượt ⇒ runner trả về ngay, không phát sự kiện nào. Trước đây
    // response chỉ được đóng khi đã phát ít nhất một sự kiện, nên client chờ mãi ở trạng thái "đang chạy".
    const spine = await request(app).get(`/api/v1/projects/${seeded.projectId}/spine`).set({ Authorization: `Bearer ${seeded.token}` })
    const res = await api(seeded)
      .post("/phases/S-9/run", { session_id: seeded.sessionId, base_version: spine.body.data.spine_version })
      .timeout(10_000)
    expect(res.status).toBe(200)
    expect(res.text).toBe("")
  })

  it("FLF-264: đọc tài liệu lần đầu đã có nội dung - BE tự dựng, không trả not_assembled", async () => {
    const seeded = await seedFixture("minimal")
    const doc = await api(seeded).get("/document?source=draft")
    expect(doc.status).toBe(200)
    expect(doc.body.data.sections.length).toBeGreaterThan(0)
    expect(doc.body.meta.stale).toBe(false)
  })
})
