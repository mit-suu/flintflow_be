/**
 * Cờ đỏ do AI cho mâu thuẫn nghiệp vụ + Lead xác nhận nhóm nghi sai nghiệp vụ (business-flow §2) qua HTTP trên Mongo thật:
 * cờ đỏ AI chưa giữ chặn ký; giữ nguyên kèm lý do thì ký được; cờ nghi sai nghiệp vụ chưa xác nhận ⇒ 422, xác nhận từng cờ
 * (chỉ Lead) rồi ký được; lượt ký dùng hết xác nhận.
 */
import { describe, it, expect } from "vitest"
import request from "supertest"
import app from "../../src/app.js"
import { authAs, readFixtureJson, seedFixture, type SeededFixture } from "../setup.js"
import { gridFsDiagramStore } from "../../src/modules/diagram/diagram-file.store.js"
import { User } from "../../src/modules/user/user.model.js"
import { Membership } from "../../src/modules/organization/membership.model.js"
import { FlagAcknowledgement } from "../../src/modules/spine/flag-acknowledgement.model.js"

const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")

const seedDiagramPngs = async (seeded: SeededFixture): Promise<void> => {
  const spine = readFixtureJson<{ diagrams: Array<{ id: string; render_status: string }> }>("spine-fixture-19-screens.json")
  for (const d of spine.diagrams.filter((x) => x.render_status === "ok")) {
    await gridFsDiagramStore.save(seeded.projectId, d.id, "png", { data: PNG_1X1, contentType: "image/png" })
  }
}

const api = (projectId: string, token: string) => {
  const base = `/api/v1/projects/${projectId}`
  const auth = { Authorization: `Bearer ${token}` }
  return {
    get: (suffix: string) => request(app).get(`${base}${suffix}`).set(auth),
    post: (suffix: string, body: object = {}) => request(app).post(`${base}${suffix}`).set(auth).send(body)
  }
}

const aiFlag = (over: Record<string, unknown>) => ({
  id: "FL901",
  level: "red",
  rule_id: "ai_review",
  lens: "requirement_conflict",
  section_id: "fixed:1",
  target_id: null,
  message: "Hai quy tắc huỷ đặt chỗ nói hai mốc khác nhau.",
  remediation_step: "S-9.2",
  opened_at_version: 1,
  resolved_at: null,
  waived_by_user: false,
  waive_reason: null,
  waived_at_version: null,
  kept_reason: null,
  kept_by: null,
  kept_at: null,
  ...over
})

const seedWith = async (flags: Record<string, unknown>[]): Promise<SeededFixture> => {
  const seeded = await seedFixture("full", { mutate: (raw) => void (raw.flags = [...((raw.flags as unknown[]) ?? []), ...flags]) })
  await seedDiagramPngs(seeded)
  return seeded
}

describe("cờ đỏ do AI chặn ký; giữ nguyên kèm lý do thì hết chặn", () => {
  it("cờ đỏ AI chưa giữ ⇒ 422 BASELINE_BLOCKED nêu cờ; cờ đỏ AI đã giữ ⇒ ký được", async () => {
    const blocked = await seedWith([aiFlag({})])
    const res = await api(blocked.projectId, blocked.token).post("/baseline", { base_version: blocked.spineVersion })
    expect(res.status).toBe(422)
    expect(res.body.error.code).toBe("BASELINE_BLOCKED")
    expect((res.body.meta.flags as { id: string }[]).map((f) => f.id)).toContain("FL901")

    const kept = await seedWith([aiFlag({ kept_reason: "Mốc 24 giờ chỉ áp cho mùa cao điểm, chủ dự án đã xác nhận.", kept_by: "u", kept_at: "2026-12-01T00:00:00.000Z" })])
    const ok = await api(kept.projectId, kept.token).post("/baseline", { base_version: kept.spineVersion })
    expect(ok.status, JSON.stringify(ok.body.error)).toBe(201)
  })

  it("giữ nguyên qua API ⇒ readiness không còn đếm cờ đó là đỏ chặn", async () => {
    const seeded = await seedWith([aiFlag({})])
    const c = api(seeded.projectId, seeded.token)
    const keep = await c.post("/flags/FL901/keep", { reason: "Hai mốc áp cho hai loại phòng khác nhau, đã ghi ở quyết định." })
    expect(keep.status, JSON.stringify(keep.body.error)).toBe(200)
    const progress = await c.get("/progress")
    expect(progress.status).toBe(200)
    expect(progress.body.data.readiness.red_open).toBe(0)
  })
})

describe("nghi sai nghiệp vụ: Lead xác nhận từng cờ trước khi ký", () => {
  const suspected = [
    aiFlag({ id: "FL911", level: "yellow", lens: "decision_conflict", message: "Chức năng xoá hồ sơ có thể trái quyết định ẩn danh hoá." }),
    aiFlag({ id: "FL912", level: "yellow", lens: "security_risk", message: "Màn đối soát hiện số tiền mà chưa giới hạn vai trò xem." }),
    aiFlag({ id: "FL913", level: "yellow", lens: "ambiguity", message: "Mô tả còn chung chung." })
  ]

  it("chưa xác nhận ⇒ 422 nêu đúng hai cờ nhóm (không gồm cờ câu chữ); xác nhận từng cờ ⇒ ký được; lượt ký dùng hết xác nhận", async () => {
    const seeded = await seedWith(suspected)
    const c = api(seeded.projectId, seeded.token)

    const denied = await c.post("/baseline", { base_version: seeded.spineVersion })
    expect(denied.status).toBe(422)
    expect(denied.body.error.code).toBe("SUSPECTED_FLAGS_UNACKNOWLEDGED")
    expect((denied.body.meta.flags as { id: string }[]).map((f) => f.id).sort()).toEqual(["FL911", "FL912"])

    const notGroup = await c.post("/flags/FL913/acknowledge", {})
    expect(notGroup.status).toBe(400)
    expect(notGroup.body.error.code).toBe("FLAG_NOT_ACKNOWLEDGEABLE")

    expect((await c.post("/flags/FL911/acknowledge", { note: "Đã hỏi chủ dự án, xoá chỉ áp cho hồ sơ nháp." })).status).toBe(200)
    const half = await c.post("/baseline", { base_version: (await c.get("/spine")).body.data.spine_version })
    expect(half.status).toBe(422)
    expect((half.body.meta.flags as { id: string }[]).map((f) => f.id)).toEqual(["FL912"])

    expect((await c.post("/flags/FL912/acknowledge", {})).status).toBe(200)
    const listed = await c.get("/flag-acknowledgements")
    expect((listed.body.data as { flag_id: string }[]).map((a) => a.flag_id).sort()).toEqual(["FL911", "FL912"])

    const signed = await c.post("/baseline", { base_version: (await c.get("/spine")).body.data.spine_version })
    expect(signed.status, JSON.stringify(signed.body.error)).toBe(201)
    expect(await FlagAcknowledgement.countDocuments({ projectId: seeded.projectId, consumed_at: null })).toBe(0)
    expect((await c.get("/flag-acknowledgements")).body.data).toEqual([])
  })

  it("Analyst không xác nhận được (403)", async () => {
    const seeded = await seedWith(suspected)
    const user = await User.create({ email: "analyst-ack@flintflow.test", password: "test-password-123", emailVerified: true, name: "analyst" })
    await Membership.create({ organizationId: seeded.orgId, userId: user._id, role: "analyst" })
    const token = await authAs({ _id: user._id, email: user.email, orgId: seeded.orgId })
    const res = await api(seeded.projectId, token).post("/flags/FL911/acknowledge", {})
    expect(res.status).toBe(403)
  })
})
