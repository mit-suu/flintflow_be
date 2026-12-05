/**
 * UC-49 Comment on SRS Content — qua HTTP trên Mongo thật: ghim comment vào section / block của bản đang đọc, Viewer
 * chỉ comment trên bản đã phát hành (BR-27), trả lời, Analyst/Lead "Resolve", thông báo in-app cho Analyst/Lead, và
 * "Create CR from comment" (mode 1, sau baseline v0) ⇒ comment `converted` kèm mã CR.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../src/shared/ai/providers/llm.router.js", async () => (await import("../helpers/mock-llm.js")).mockLlmRouterModule())

import request from "supertest"
import app from "../../src/app.js"
import { authAs, seedFixture, type SeededFixture } from "../setup.js"
import { mockOverrides, resetMockLlm } from "../helpers/mock-llm.js"
import { createMode1Project, fakeMode1, mode1Api } from "../helpers/mode1.js"
import { makeSrsDocx } from "../../src/modules/import/testing/srs-fixture.js"
import { User } from "../../src/modules/user/user.model.js"
import { Membership, type OrgRole } from "../../src/modules/organization/membership.model.js"
import { Notification } from "../../src/modules/notification/notification.model.js"
import { changeRequestDetailSchema } from "../../src/modules/change-request/change-request.dto.js"
import { changesListResponseSchema, commentSchema, commentsResponseSchema } from "../../src/modules/pipeline/pipeline.dto.js"
import { recordContentTxn } from "../helpers/comment-fix.js"
import * as commentService from "../../src/modules/comment/comment.service.js"

beforeEach(() => {
  resetMockLlm()
  mockOverrides.next = (p) => fakeMode1(p)
})

const join = async (seeded: SeededFixture, email: string, role: OrgRole) => {
  const user = await User.create({ email, password: "test-password-123", emailVerified: true, name: email.split("@")[0] })
  await Membership.create({ organizationId: seeded.orgId, userId: user._id, role })
  return { userId: String(user._id), token: await authAs({ _id: user._id, email, orgId: seeded.orgId }) }
}

const api = (projectId: string, token: string) => {
  const base = `/api/v1/projects/${projectId}`
  const auth = { Authorization: `Bearer ${token}` }
  return {
    get: (suffix: string) => request(app).get(`${base}${suffix}`).set(auth),
    post: (suffix: string, body: object = {}) => request(app).post(`${base}${suffix}`).set(auth).send(body),
    patch: (suffix: string, body: object = {}) => request(app).patch(`${base}${suffix}`).set(auth).send(body)
  }
}

/** Section đầu tiên có nội dung của bản đang đọc — làm chỗ ghim. */
const firstSection = async (c: ReturnType<typeof api>, query = "") => {
  const res = await c.get(`/document${query}`)
  expect(res.status, JSON.stringify(res.body.error)).toBe(200)
  const sections = res.body.data.sections as Array<{ id: string; number: string; heading: string; blocks: unknown[] }>
  const section = sections.find((s) => !s.id.startsWith("group:") && s.blocks.length > 0)
  expect(section).toBeDefined()
  return section!
}

describe("UC-49 - comment trên bản nháp (mode 2)", () => {
  let seeded: SeededFixture
  let lead: ReturnType<typeof api>
  let analyst: { userId: string; c: ReturnType<typeof api> }
  let viewer: ReturnType<typeof api>

  it("FLF-271 (UC-40): comment mang step_ids của bước sở hữu; sửa qua /changes kèm comment_id ⇒ comment tự fixed, meta.resolved_comment_id; comment đã đóng ⇒ lượt áp vẫn chạy, không đóng lại", async () => {
    // Dự án đủ dữ liệu (có actor A01) để lượt sửa thật sự đổi nội dung
    const full = await seedFixture("full")
    const c = api(full.projectId, full.token)
    const section = await firstSection(c)
    const created = await c.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Tên actor chưa đúng vai trò" })
    expect(created.status, JSON.stringify(created.body.error)).toBe(201)
    expect(Array.isArray(created.body.data.step_ids)).toBe(true)
    const commentId = created.body.data.comment_id as string

    const version = (await c.get("/spine")).body.data.spine_version as number
    const applied = await c.post("/changes", { base_version: version, ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner", reason: "sửa theo góp ý" }], comment_id: commentId })
    expect(applied.status, JSON.stringify(applied.body.error)).toBe(200)
    expect(applied.body.meta.resolved_comment_id).toBe(commentId)
    const after = (await c.get("/comments?status=all")).body.data.find((c: { comment_id: string }) => c.comment_id === commentId)
    expect(after).toMatchObject({
      status: "resolved",
      resolution: { kind: "fixed", reason: null, txn: applied.body.data.txn, spine_version: applied.body.data.spine_version, changed_by: { _id: full.userId } }
    })
    expect(after.resolution.changed_at).toEqual(expect.any(String))

    // Chiều ngược: op của lượt đó mang comment làm nguồn; lọc theo txn chỉ trả op của đúng lượt
    const ofTxn = await c.get(`/changes?txn=${applied.body.data.txn}`)
    expect(ofTxn.status, JSON.stringify(ofTxn.body.error)).toBe(200)
    expect(changesListResponseSchema.safeParse(ofTxn.body.data).error).toBeUndefined()
    expect(ofTxn.body.data.length).toBeGreaterThan(0)
    for (const op of ofTxn.body.data) {
      expect(op.txn).toBe(applied.body.data.txn)
      expect(op.source_comment).toMatchObject({ comment_id: commentId, author: { _id: full.userId }, excerpt: "Tên actor chưa đúng vai trò" })
    }

    // Đóng comment mở lại bước sở hữu (op riêng) ⇒ đọc lại version
    const again = await c.post("/changes", { base_version: (await c.get("/spine")).body.data.spine_version, ops: [{ op: "set", path: "actors[id=A01].name", value: "Owner", reason: "sửa tiếp" }], comment_id: commentId })
    expect(again.status).toBe(200)
    expect(again.body.meta.resolved_comment_id).toBeUndefined()
    expect((await c.post("/changes", { base_version: again.body.data.spine_version, ops: [{ op: "set", path: "actors[id=A01].name", value: "X", reason: "r" }], comment_id: "bad" })).status).toBe(400)
  })

  it("fix-candidates: chỉ lượt đổi nội dung ghi sau comment, mới trước, kèm người sửa + số thay đổi; Viewer ⇒ 403", async () => {
    const section = await firstSection(lead)
    const before = await recordContentTxn(seeded.projectId, seeded.userId, new Date(Date.now() - 60 * 60 * 1000))
    await lead.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Cần sửa tên dự án" })
    expect((await analyst.c.get("/comments/CM-001/fix-candidates")).body.data).toEqual([])

    const first = await recordContentTxn(seeded.projectId, seeded.userId)
    const second = await recordContentTxn(seeded.projectId, analyst.userId)
    const res = await analyst.c.get("/comments/CM-001/fix-candidates")
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.map((c: { txn: string }) => c.txn)).toEqual([second, first])
    expect(res.body.data.map((c: { txn: string }) => c.txn)).not.toContain(before)
    expect(res.body.data[0]).toMatchObject({ by: { _id: analyst.userId, name: "analyst" }, count: 1, changes: [{ path: "project.name", txn: second }] })

    const denied = await viewer.get("/comments/CM-001/fix-candidates")
    expect(denied.status).toBe(403)
    const missing = await analyst.c.get("/comments/CM-404/fix-candidates")
    expect(missing.status).toBe(404)
  })

  it("gói duyệt tra nguồn theo CR: CR ghi lượt sửa comment (resolution.cr_id) hoặc chuyển từ comment (cr_id) ⇒ comment đó; CR khác ⇒ không có", async () => {
    const section = await firstSection(lead)
    await lead.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Sửa tên actor" })
    await lead.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Thêm use case huỷ" })
    const actor = { projectId: seeded.projectId, projectName: "P", orgId: seeded.orgId, userId: seeded.userId, role: "lead" as const }
    const txn = await recordContentTxn(seeded.projectId, seeded.userId)
    await commentService.resolveComment(actor, "CM-001", { kind: "fixed", reason: null, txn }, { reopenSteps: false, cr_id: "CR-001" })
    expect(await commentService.markConverted(seeded.projectId, "CM-002", "CR-002", { userId: seeded.userId, role: "lead" }, seeded.orgId)).toBe(true)

    const byCr = await commentService.sourceCommentsByCr(seeded.projectId, ["CR-001", "CR-002", "CR-003"])
    expect(byCr.get("CR-001")).toMatchObject({ comment_id: "CM-001", author: { _id: seeded.userId }, excerpt: "Sửa tên actor" })
    expect(byCr.get("CR-002")).toMatchObject({ comment_id: "CM-002", excerpt: "Thêm use case huỷ" })
    expect(byCr.has("CR-003")).toBe(false)
    const byTxn = await commentService.sourceCommentsByTxn(seeded.projectId, [txn, "khac"])
    expect([...byTxn.keys()]).toEqual([txn])
  })

  beforeEach(async () => {
    seeded = await seedFixture("minimal")
    lead = api(seeded.projectId, seeded.token)
    const a = await join(seeded, "analyst@flintflow.test", "analyst")
    analyst = { userId: a.userId, c: api(seeded.projectId, a.token) }
    viewer = api(seeded.projectId, (await join(seeded, "viewer@flintflow.test", "viewer")).token)
  })

  it("Lead ghim comment vào một block ⇒ 201 CM-001, nhãn/đoạn trích do server dựng; Analyst nhận thông báo", async () => {
    const section = await firstSection(lead)
    const res = await lead.post("/comments", {
      version: { source: "draft" },
      anchor: { section_id: section.id, block_index: 0 },
      text: "  Cần nói rõ ai được huỷ đặt chỗ.  "
    })
    expect(res.status, JSON.stringify(res.body.error)).toBe(201)
    expect(commentSchema.safeParse(res.body.data).error).toBeUndefined()
    expect(res.body.data).toMatchObject({
      comment_id: "CM-001",
      version: { source: "draft", baseline_id: null, label: "draft" },
      anchor: { section_id: section.id, block_index: 0 },
      author_role: "lead",
      text: "Cần nói rõ ai được huỷ đặt chỗ.",
      status: "open",
      cr_id: null,
      replies: []
    })
    expect(res.body.data.anchor.label).toContain(section.heading)
    expect(res.body.data.anchor.label).toContain("Block 1")

    const notes = await Notification.find({ type: "comment_posted" }).lean()
    expect(notes.map((n) => String(n.userId))).toEqual([analyst.userId])
    expect(notes[0].link).toBe(`/projects/${seeded.projectId}/view?comment=CM-001`)
    expect(String(notes[0].organizationId)).toBe(seeded.orgId)

    const second = await analyst.c.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Ghim cả section" })
    expect(second.status).toBe(201)
    expect(second.body.data).toMatchObject({ comment_id: "CM-002", anchor: { block_index: null, label: `${section.number} ${section.heading}`.trim() } })
  })

  it("text trống / quá 2000 ký tự ⇒ 400; chỗ ghim không có trong bản đang đọc ⇒ 422 COMMENT_ANCHOR_NOT_FOUND", async () => {
    const section = await firstSection(lead)
    const empty = await lead.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "   " })
    expect(empty.status).toBe(400)
    expect(empty.body.error.code).toBe("VALIDATION_ERROR")

    const long = await lead.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "x".repeat(2001) })
    expect(long.status).toBe(400)

    for (const anchor of [{ section_id: "fixed:999" }, { section_id: section.id, block_index: 9999 }]) {
      const res = await lead.post("/comments", { version: { source: "draft" }, anchor, text: "Ở đâu?" })
      expect(res.status, JSON.stringify(anchor)).toBe(422)
      expect(res.body.error.code).toBe("COMMENT_ANCHOR_NOT_FOUND")
    }
  })

  it("Viewer comment trên bản nháp ⇒ 403 COMMENT_VERSION_FORBIDDEN; chưa có baseline ⇒ 404 BASELINE_NOT_FOUND", async () => {
    const section = await firstSection(lead)
    const draft = await viewer.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Góp ý" })
    expect(draft.status).toBe(403)
    expect(draft.body.error.code).toBe("COMMENT_VERSION_FORBIDDEN")

    const baseline = await viewer.post("/comments", { version: { source: "baseline" }, anchor: { section_id: section.id }, text: "Góp ý" })
    expect(baseline.status).toBe(404)
    expect(baseline.body.error.code).toBe("BASELINE_NOT_FOUND")
  })

  it("Viewer không trả lời được comment bản nháp (404); mọi vai trò soạn trả lời được; Viewer không Resolve được; Analyst Resolve ⇒ ẩn khỏi danh sách mặc định, Resolve lần hai ⇒ 409", async () => {
    const section = await firstSection(lead)
    await lead.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Câu hỏi về phạm vi" })

    const deniedReply = await viewer.post("/comments/CM-001/replies", { text: "Tôi cũng thắc mắc" })
    expect(deniedReply.status).toBe(404)
    expect(deniedReply.body.error.code).toBe("COMMENT_NOT_FOUND")

    const reply = await analyst.c.post("/comments/CM-001/replies", { text: "Tôi cũng thắc mắc" })
    expect(reply.status, JSON.stringify(reply.body.error)).toBe(201)
    expect(reply.body.data.replies).toMatchObject([{ author_role: "analyst", text: "Tôi cũng thắc mắc", author: { name: "analyst" } }])

    const viewerResolve = await viewer.post("/comments/CM-001/resolve", { kind: "fixed" })
    expect(viewerResolve.status).toBe(403)
    expect(viewerResolve.body.error.code).toBe("ORG_ROLE_FORBIDDEN")

    // §3.5: giữ nguyên thì PHẢI nêu lý do — Lead duyệt lại đọc lý do đó, nên không nhận chuỗi rỗng
    for (const body of [{ kind: "kept" }, { kind: "kept", reason: "ok" }]) {
      const bad = await analyst.c.post("/comments/CM-001/resolve", body)
      expect(bad.status, JSON.stringify(body)).toBe(400)
      expect(bad.body.error.code).toBe("VALIDATION_ERROR")
    }

    // "Đã sửa" phải gắn một lượt thay đổi thật, ghi sau lúc viết comment, của chính dự án này
    const noTxn = await analyst.c.post("/comments/CM-001/resolve", { kind: "fixed" })
    expect(noTxn.status).toBe(400)
    expect(noTxn.body.error.code).toBe("COMMENT_FIX_CHANGE_REQUIRED")
    const earlier = await recordContentTxn(seeded.projectId, seeded.userId, new Date(Date.now() - 60 * 60 * 1000))
    const other = await seedFixture("minimal")
    const elsewhere = await recordContentTxn(other.projectId, other.userId)
    for (const txn of [earlier, elsewhere, "khong-co"]) {
      const bad = await analyst.c.post("/comments/CM-001/resolve", { kind: "fixed", txn })
      expect(bad.status, txn).toBe(400)
      expect(bad.body.error.code).toBe("COMMENT_FIX_CHANGE_INVALID")
    }
    expect((await lead.get("/comments?status=all")).body.data[0].status).toBe("open")

    const txn = await recordContentTxn(seeded.projectId, seeded.userId)
    const resolved = await analyst.c.post("/comments/CM-001/resolve", { kind: "fixed", txn })
    expect(resolved.status, JSON.stringify(resolved.body.error)).toBe(200)
    expect(commentSchema.safeParse(resolved.body.data).error).toBeUndefined()
    expect(resolved.body.data).toMatchObject({
      status: "resolved",
      handled_by: { name: "analyst" },
      // Người sửa (Lead) khác người đóng comment (Analyst): Lead đọc được cả hai
      resolution: { kind: "fixed", reason: null, txn, spine_version: null, cr_id: null, changed_by: { _id: seeded.userId } }
    })

    expect((await viewer.get("/comments")).body.data).toEqual([])
    // FLF-466 (BF §3.6): Viewer không thấy comment gắn bản nháp; người có quyền soạn vẫn thấy
    expect((await viewer.get("/comments?status=all")).body.data).toEqual([])
    const all = await lead.get("/comments?status=all")
    expect(commentsResponseSchema.safeParse(all.body.data).error).toBeUndefined()
    expect(all.body.data.map((c: { comment_id: string }) => c.comment_id)).toEqual(["CM-001"])

    const again = await lead.post("/comments/CM-001/resolve", { kind: "fixed", txn })
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe("COMMENT_NOT_OPEN")

    const missing = await lead.post("/comments/CM-404/replies", { text: "?" })
    expect(missing.status).toBe(404)
    expect(missing.body.error.code).toBe("COMMENT_NOT_FOUND")
  })

  it("trả lời ⇒ báo tác giả + người đã trả lời (trừ người vừa viết); Resolve ⇒ báo tác giả, tự Resolve comment của mình thì không", async () => {
    const section = await firstSection(lead)
    const analyst2User = await join(seeded, "analyst2@flintflow.test", "analyst")
    const analyst2 = api(seeded.projectId, analyst2User.token)
    await lead.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Câu hỏi về phạm vi" })
    await Notification.deleteMany({})
    const recipients = async (type: string) =>
      (await Notification.find({ type }).lean()).map((n) => String(n.userId)).sort()

    // Thành viên thứ hai trả lời ⇒ tác giả (Lead) và người có quyền trong org (trừ người vừa viết)
    await analyst2.post("/comments/CM-001/replies", { text: "Phạm vi gồm cả huỷ?" })
    expect(await recipients("comment_replied")).toEqual([seeded.userId])

    // Analyst trả lời ⇒ Lead (tác giả) + thành viên đã trả lời, không báo chính Analyst
    await Notification.deleteMany({})
    await analyst.c.post("/comments/CM-001/replies", { text: "Có, gồm cả huỷ." })
    expect(await recipients("comment_replied")).toEqual([seeded.userId, analyst2User.userId].sort())
    const note = await Notification.findOne({ type: "comment_replied", userId: analyst2User.userId }).lean()
    expect(note?.link).toBe(`/projects/${seeded.projectId}/view?comment=CM-001`)
    expect(note?.body).toContain("Có, gồm cả huỷ.")
    expect(String(note?.organizationId)).toBe(seeded.orgId)

    // Analyst Resolve comment của Lead ⇒ báo Lead
    await analyst.c.post("/comments/CM-001/resolve", { kind: "fixed", txn: await recordContentTxn(seeded.projectId, seeded.userId) })
    expect(await recipients("comment_resolved")).toEqual([seeded.userId])

    // Lead tự Resolve comment của mình ⇒ không báo ai
    await lead.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Tự ghi chú" })
    await Notification.deleteMany({})
    const kept = await lead.post("/comments/CM-002/resolve", {
      kind: "kept",
      reason: "Khách xác nhận giữ nguyên cách gọi này trong hợp đồng."
    })
    expect(kept.status, JSON.stringify(kept.body.error)).toBe(200)
    expect(kept.body.data.resolution).toMatchObject({ kind: "kept", reason: expect.stringContaining("Khách xác nhận") })
    expect(await recipients("comment_resolved")).toEqual([])
  })

  it("thông báo comment theo ngôn ngữ giao diện của người nhận; chưa chọn ⇒ tiếng Việt", async () => {
    const section = await firstSection(lead)
    const analystEnUser = await join(seeded, "analyst-en@flintflow.test", "analyst")
    await User.updateOne({ _id: analystEnUser.userId }, { $set: { locale: "en" } })
    const analystEn = api(seeded.projectId, analystEnUser.token)
    await lead.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "Câu hỏi về phạm vi" })
    await analystEn.post("/comments/CM-001/replies", { text: "Does scope include cancel?" })
    await Notification.deleteMany({})

    await analyst.c.post("/comments/CM-001/replies", { text: "Có, gồm cả huỷ." })

    const toAnalystEn = await Notification.findOne({ type: "comment_replied", userId: analystEnUser.userId }).lean()
    expect(toAnalystEn?.title).toBe("New reply on CM-001")
    expect(toAnalystEn?.body).toMatch(/^On "/)
    const toLead = await Notification.findOne({ type: "comment_replied", userId: seeded.userId }).lean()
    expect(toLead?.title).toBe("Trả lời mới ở CM-001")
  })

  it("người ngoài org không đọc được comment của project", async () => {
    const outsider = await seedFixture("minimal", { email: "outsider@flintflow.test" })
    const res = await api(seeded.projectId, outsider.token).get("/comments")
    expect(res.status).toBe(404)
  })

  it("FLF-466: Viewer gọi POST /assemble ⇒ 403 ORG_ROLE_FORBIDDEN", async () => {
    const res = await viewer.post("/assemble", { base_version: 1 })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe("ORG_ROLE_FORBIDDEN")
  })
})

describe("UC-49 - Viewer comment trên baseline, Analyst chuyển thành change request (mode 1)", () => {
  it("Viewer ghim trên 0.0 ⇒ Analyst tạo CR từ comment ⇒ comment converted + báo tác giả; chuyển lần hai ⇒ 409", async () => {
    const seeded = await seedFixture("minimal")
    const projectId = await createMode1Project(seeded)
    const c = mode1Api(seeded, projectId)
    const id = (await c.upload(await makeSrsDocx())).body.data.import.id as string
    const fin = await c.extractAndWait(id)
    expect(fin.res.status, JSON.stringify(fin.res.body.error)).toBe(200)
    expect(fin.run?.import.status).toBe("gap_review")

    const viewerUser = await join(seeded, "viewer@flintflow.test", "viewer")
    const viewer = api(projectId, viewerUser.token)
    const analyst = api(projectId, (await join(seeded, "analyst@flintflow.test", "analyst")).token)

    const baselines = (await viewer.get("/baselines")).body.data as Array<{ id: string; version: string }>
    expect(baselines.length).toBeGreaterThan(0)
    const section = await firstSection(viewer, `?source=baseline&baseline_id=${baselines[0].id}`)

    const posted = await viewer.post("/comments", {
      version: { source: "baseline", baseline_id: baselines[0].id },
      anchor: { section_id: section.id },
      text: "Thời gian phản hồi 2 giây là quá chậm."
    })
    expect(posted.status, JSON.stringify(posted.body.error)).toBe(201)
    expect(posted.body.data.version).toMatchObject({ source: "baseline", label: baselines[0].version })

    // FLF-466: Viewer trả lời được trên comment gắn bản đã phát hành
    const baselineReply = await viewer.post("/comments/CM-001/replies", { text: "Xác nhận giúp phần này." })
    expect(baselineReply.status, JSON.stringify(baselineReply.body.error)).toBe(201)

    // Viewer không tạo CR được dù gửi comment_id
    const crBody = {
      title: "Phản hồi nhanh hơn",
      description: "Thời gian phản hồi 2 giây là quá chậm.",
      source: { kind: "viewer_comment", ref: "CM-001" },
      requester: "viewer",
      comment_id: "CM-001"
    }
    expect((await viewer.post("/change-requests", crBody)).status).toBe(403)

    const wrongSource = await analyst.post("/change-requests", { ...crBody, source: { kind: "verbal", ref: null } })
    expect(wrongSource.status).toBe(400)

    const created = await analyst.post("/change-requests", crBody)
    expect(created.status, JSON.stringify(created.body.error)).toBe(201)
    const crId = changeRequestDetailSchema.parse(created.body.data).change_request.cr_id

    const list = await viewer.get("/comments?status=all")
    expect(list.body.data[0]).toMatchObject({ comment_id: "CM-001", status: "converted", cr_id: crId })

    const note = await Notification.findOne({ type: "comment_converted" }).lean()
    expect(String(note?.userId)).toBe(viewerUser.userId)
    expect(note?.title).toContain(crId)

    const again = await analyst.post("/change-requests", crBody)
    expect(again.status).toBe(409)
    expect(again.body.error.code).toBe("COMMENT_NOT_OPEN")
  })
})

describe("Comment: tag @ và giao người xử lý", () => {
  let seeded: SeededFixture
  let lead: ReturnType<typeof api>
  let a: { userId: string; c: ReturnType<typeof api> }
  let b: { userId: string; c: ReturnType<typeof api> }
  let other: { userId: string; c: ReturnType<typeof api> }
  let viewer: { userId: string; c: ReturnType<typeof api> }
  const member = async (email: string, role: OrgRole) => {
    const m = await join(seeded, email, role)
    return { userId: m.userId, c: api(seeded.projectId, m.token) }
  }
  const recipients = async (type: string) => (await Notification.find({ type }).lean()).map((n) => String(n.userId)).sort()
  const draftComment = async (c: ReturnType<typeof api>, extra: object = {}) => {
    const section = await firstSection(lead)
    return c.post("/comments", { version: { source: "draft" }, anchor: { section_id: section.id }, text: "@Lan xem lại actor", ...extra })
  }

  beforeEach(async () => {
    seeded = await seedFixture("minimal")
    lead = api(seeded.projectId, seeded.token)
    a = await member("lan@flintflow.test", "analyst")
    b = await member("binh@flintflow.test", "analyst")
    other = await member("chi@flintflow.test", "analyst")
    viewer = await member("viewer@flintflow.test", "viewer")
  })

  it("Lead giao A, tag B ⇒ A nhận được giao, B nhận nhắc tới, C không nhận gì, không gửi cả org", async () => {
    await Notification.deleteMany({})
    const res = await draftComment(lead, { assignee_id: a.userId, mention_ids: [b.userId, b.userId.toUpperCase(), a.userId] })
    expect(res.status, JSON.stringify(res.body.error)).toBe(201)
    expect(commentSchema.safeParse(res.body.data).error).toBeUndefined()
    expect(res.body.data.assignee).toMatchObject({ _id: a.userId, name: "lan" })
    // Trùng id (khác hoa thường) chỉ còn một
    expect(res.body.data.mentions.map((m: { _id: string }) => m._id).sort()).toEqual([a.userId, b.userId].sort())

    expect(await recipients("comment_assigned")).toEqual([a.userId])
    expect(await recipients("comment_mentioned")).toEqual([b.userId])
    expect(await recipients("comment_posted")).toEqual([])
    const note = await Notification.findOne({ type: "comment_assigned" }).lean()
    expect(note?.link).toBe(`/projects/${seeded.projectId}/view?comment=CM-001`)
    expect(String(note?.organizationId)).toBe(seeded.orgId)
  })

  it("không giao, không tag ⇒ vẫn báo mọi Lead/Analyst như cũ (comment của Viewer đến tay BA)", async () => {
    await Notification.deleteMany({})
    expect((await draftComment(a.c)).status).toBe(201)
    expect(await recipients("comment_posted")).toEqual([seeded.userId, b.userId, other.userId].sort())
  })

  it("Analyst gửi assignee_id ⇒ 403; tag người ngoài org ⇒ 400; giao cho Viewer / người ngoài org ⇒ 400; quá 10 người ⇒ 400", async () => {
    const forbidden = await draftComment(a.c, { assignee_id: b.userId })
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error.code).toBe("COMMENT_ASSIGN_FORBIDDEN")

    const outsider = await seedFixture("minimal")
    const badMention = await draftComment(lead, { mention_ids: [outsider.userId] })
    expect(badMention.status).toBe(400)
    expect(badMention.body.error.code).toBe("COMMENT_MENTION_INVALID")

    for (const assignee of [viewer.userId, outsider.userId]) {
      const bad = await draftComment(lead, { assignee_id: assignee })
      expect(bad.status, assignee).toBe(400)
      expect(bad.body.error.code).toBe("COMMENT_ASSIGNEE_INVALID")
    }
    const many = await draftComment(lead, { mention_ids: Array.from({ length: 11 }, (_, i) => i.toString(16).padStart(24, "0")) })
    expect(many.status).toBe(400)
    expect(many.body.error.code).toBe("VALIDATION_ERROR")
    // Không lưu gì từ các lượt bị từ chối
    expect((await lead.get("/comments?status=all")).body.data).toEqual([])
  })

  it("đã giao A ⇒ B resolve / chuyển ⇒ 403 COMMENT_NOT_ASSIGNEE; A và Lead kết luận được", async () => {
    await draftComment(lead, { assignee_id: a.userId })
    await draftComment(lead, { assignee_id: a.userId })
    const kept = { kind: "kept", reason: "Khách xác nhận giữ nguyên cách gọi này." }

    const denied = await b.c.post("/comments/CM-001/resolve", kept)
    expect(denied.status).toBe(403)
    expect(denied.body.error.code).toBe("COMMENT_NOT_ASSIGNEE")
    const deniedFix = await b.c.post("/comments/CM-001/resolve", { kind: "fixed", txn: await recordContentTxn(seeded.projectId, seeded.userId) })
    expect(deniedFix.body.error.code).toBe("COMMENT_NOT_ASSIGNEE")

    expect((await a.c.post("/comments/CM-001/resolve", kept)).status).toBe(200)
    expect((await lead.post("/comments/CM-002/resolve", kept)).status).toBe(200)
  })

  it("PATCH assignee: chỉ Lead; đổi người ⇒ người mới nhận báo; bỏ giao ⇒ ai cũng kết luận được; comment đã đóng ⇒ 409", async () => {
    await draftComment(lead, { assignee_id: a.userId })
    await Notification.deleteMany({})

    const notLead = await a.c.patch("/comments/CM-001/assignee", { assignee_id: b.userId })
    expect(notLead.status).toBe(403)
    expect(notLead.body.error.code).toBe("ORG_ROLE_FORBIDDEN")

    const moved = await lead.patch("/comments/CM-001/assignee", { assignee_id: b.userId })
    expect(moved.status, JSON.stringify(moved.body.error)).toBe(200)
    expect(moved.body.data.assignee).toMatchObject({ _id: b.userId })
    expect(await recipients("comment_assigned")).toEqual([b.userId])

    const toViewer = await lead.patch("/comments/CM-001/assignee", { assignee_id: viewer.userId })
    expect(toViewer.body.error.code).toBe("COMMENT_ASSIGNEE_INVALID")

    expect((await lead.patch("/comments/CM-001/assignee", { assignee_id: null })).body.data.assignee).toBeNull()
    const kept = await other.c.post("/comments/CM-001/resolve", { kind: "kept", reason: "Khách xác nhận giữ nguyên cách gọi này." })
    expect(kept.status, JSON.stringify(kept.body.error)).toBe(200)

    const closed = await lead.patch("/comments/CM-001/assignee", { assignee_id: a.userId })
    expect(closed.status).toBe(409)
    expect(closed.body.error.code).toBe("COMMENT_NOT_OPEN")
  })

  it("trả lời có tag ⇒ người được tag nhận nhắc tới; người được giao là người theo dõi nên nhận trả lời; tag người ngoài org ⇒ 400", async () => {
    await draftComment(lead, { assignee_id: a.userId })
    await Notification.deleteMany({})
    const reply = await lead.post("/comments/CM-001/replies", { text: "@Binh hỗ trợ giúp", mention_ids: [b.userId] })
    expect(reply.status, JSON.stringify(reply.body.error)).toBe(201)
    expect(reply.body.data.replies[0].mentions).toMatchObject([{ _id: b.userId }])
    expect(await recipients("comment_replied")).toEqual([a.userId])
    expect(await recipients("comment_mentioned")).toEqual([b.userId])

    const outsider = await seedFixture("minimal")
    const bad = await lead.post("/comments/CM-001/replies", { text: "@X", mention_ids: [outsider.userId] })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe("COMMENT_MENTION_INVALID")
  })

  it("comment bản nháp: tag Viewer ⇒ 400 (Viewer không đọc được comment bản nháp), cả lúc viết lẫn lúc trả lời", async () => {
    const created = await draftComment(lead, { mention_ids: [viewer.userId] })
    expect(created.status).toBe(400)
    expect(created.body.error.code).toBe("COMMENT_MENTION_INVALID")
    await draftComment(lead)
    await Notification.deleteMany({})
    const reply = await lead.post("/comments/CM-001/replies", { text: "@Vy xem", mention_ids: [viewer.userId] })
    expect(reply.status).toBe(400)
    expect(reply.body.error.code).toBe("COMMENT_MENTION_INVALID")
    expect(await Notification.countDocuments({ userId: viewer.userId })).toBe(0)
  })

  it("chỉ tự tag / tự giao cho mình ⇒ không còn ai để báo ⇒ như cũ báo mọi Lead/Analyst", async () => {
    await Notification.deleteMany({})
    expect((await draftComment(lead, { assignee_id: seeded.userId, mention_ids: [seeded.userId] })).status).toBe(201)
    expect(await recipients("comment_posted")).toEqual([a.userId, b.userId, other.userId].sort())
    expect(await recipients("comment_assigned")).toEqual([])
  })

  it("Đã sửa gắn lượt chỉ có thay đổi hệ thống (mở lại bước) ⇒ 400 COMMENT_FIX_CHANGE_INVALID", async () => {
    await draftComment(lead)
    const systemOnly = await recordContentTxn(seeded.projectId, seeded.userId, new Date(), "steps[id=S-2.1].status")
    const bad = await lead.post("/comments/CM-001/resolve", { kind: "fixed", txn: systemOnly })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe("COMMENT_FIX_CHANGE_INVALID")
  })

  it("một lượt gắn cho hai comment ⇒ nguồn của lượt là comment viết trước", async () => {
    await draftComment(lead)
    await draftComment(lead)
    const txn = await recordContentTxn(seeded.projectId, seeded.userId)
    expect((await lead.post("/comments/CM-002/resolve", { kind: "fixed", txn })).status).toBe(200)
    expect((await lead.post("/comments/CM-001/resolve", { kind: "fixed", txn })).status).toBe(200)
    const changes = await lead.get(`/changes?txn=${txn}`)
    expect(changes.body.data[0].source_comment.comment_id).toBe("CM-001")
  })

  it("hai lượt kết luận cùng lúc ⇒ một lượt thắng, lượt kia 409 COMMENT_NOT_OPEN", async () => {
    await draftComment(lead)
    const txn = await recordContentTxn(seeded.projectId, seeded.userId)
    const results = await Promise.all([
      lead.post("/comments/CM-001/resolve", { kind: "fixed", txn }),
      a.c.post("/comments/CM-001/resolve", { kind: "kept", reason: "Khách xác nhận giữ nguyên cách gọi này." })
    ])
    expect(results.map((r) => r.status).sort()).toEqual([200, 409])
    expect(results.find((r) => r.status === 409)?.body.error.code).toBe("COMMENT_NOT_OPEN")
  })
})
