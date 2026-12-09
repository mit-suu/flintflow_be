/**
 * UC-93 — lượt thay đổi trước baseline qua HTTP: sửa trực tiếp, hoàn tác, chi tiết một lượt; Viewer bị chặn ở cả
 * `GET /change-turns*` và `GET /changes`; dự án org khác ⇒ 404.
 */
import { describe, it, expect, beforeEach } from "vitest"
import request from "supertest"
import app from "../../src/app.js"
import { authAs, seedFixture, type SeededFixture } from "../setup.js"
import { User } from "../../src/modules/user/user.model.js"
import { Membership } from "../../src/modules/organization/membership.model.js"

const api = (projectId: string, token: string) => {
  const auth = { Authorization: `Bearer ${token}` }
  const base = `/api/v1/projects/${projectId}`
  return {
    get: (suffix: string) => request(app).get(`${base}${suffix}`).set(auth),
    post: (suffix: string, body: object = {}) => request(app).post(`${base}${suffix}`).set(auth).send(body),
    version: async () => (await request(app).get(`${base}/spine`).set(auth)).body.data.spine_version as number
  }
}

const join = async (seeded: SeededFixture, email: string, role: "lead" | "analyst" | "viewer") => {
  const user = await User.create({ email, password: "test-password-123", emailVerified: true, name: email.split("@")[0] })
  await Membership.create({ organizationId: seeded.orgId, userId: user._id, role })
  return authAs({ _id: user._id, email, orgId: seeded.orgId })
}

let seeded: SeededFixture

beforeEach(async () => {
  seeded = await seedFixture("full")
})

describe("GET /change-turns", () => {
  it("sửa trực tiếp ⇒ một lượt edit; hoàn tác ⇒ lượt undo và lượt cũ undone; chi tiết lượt trả before → value", async () => {
    const lead = api(seeded.projectId, seeded.token)
    const applied = await lead.post("/changes", {
      base_version: await lead.version(),
      ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner", reason: "rename" }]
    })
    expect(applied.status).toBe(200)

    let res = await lead.get("/change-turns")
    expect(res.status).toBe(200)
    const [edit] = res.body.data.turns
    expect(edit).toMatchObject({ kind: "edit", undone: false, by: seeded.userId })
    expect(edit.sections.length).toBeGreaterThan(0)
    expect(res.body.data.import_seed_at).toBeNull()

    const detail = await lead.get(`/change-turns/${edit.turn_id}/changes`)
    expect(detail.status).toBe(200)
    expect(detail.body.data).toEqual([expect.objectContaining({ path: "actors[id=A01].name", value: "Product Owner" })])
    expect((await lead.get("/change-turns/t999999/changes")).body.error.code).toBe("CHANGE_TURN_NOT_FOUND")

    expect((await lead.post("/undo", { base_version: await lead.version() })).status).toBe(200)
    res = await lead.get("/change-turns")
    expect(res.body.data.turns.map((t: { kind: string; undone: boolean }) => [t.kind, t.undone])).toEqual([
      ["edit", true],
      ["undo", false]
    ])
  })

  it("Viewer 403 ở /change-turns, chi tiết lượt và /changes; Analyst đọc được; org khác 404", async () => {
    const viewer = api(seeded.projectId, await join(seeded, "viewer@flintflow.test", "viewer"))
    for (const path of ["/change-turns", "/change-turns/t1/changes", "/changes"]) {
      const res = await viewer.get(path)
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe("ORG_ROLE_FORBIDDEN")
    }
    const analyst = api(seeded.projectId, await join(seeded, "analyst@flintflow.test", "analyst"))
    expect((await analyst.get("/change-turns")).status).toBe(200)

    const stranger = await seedFixture("minimal")
    expect((await api(seeded.projectId, stranger.token).get("/change-turns")).status).toBe(404)
  })
})
