import { describe, expect, it, vi, beforeEach } from "vitest"

const store = vi.hoisted(() => ({ crs: [] as { cr_id: string; title: string; status: string }[], locations: [] as { cr_id: string; section_id: string }[], crQuery: null as unknown }))
vi.mock("../change-request/change-request.model.js", () => ({
  ChangeRequest: {
    find: (q: { status: { $nin: string[] } }) => {
      store.crQuery = q
      return { lean: async () => store.crs.filter((c) => !q.status.$nin.includes(c.status)) }
    }
  }
}))
vi.mock("../change-request/change-location.model.js", () => ({
  ChangeLocation: {
    find: (q: { cr_id: { $in: string[] }; section_id: { $in: string[] } }) => ({
      lean: async () => store.locations.filter((l) => q.cr_id.$in.includes(l.cr_id) && q.section_id.$in.includes(l.section_id))
    })
  }
}))

import { openCrConflicts, openCrError } from "./open-cr-conflicts.js"
import type { MigrationGroups } from "./classify.js"

const extra = (old_key: string, section_id: string) => ({ id: `e:${old_key}`, old_key, heading_text: old_key, section_id, follower_keys: [], choices: ["keep_custom", "drop_from_print", "move_to:n5"], ai_choices: [], confidence: "low", suggested: null })
const groups = { extra: [extra("fixed:3.1.1", "fixed:3.1.1"), extra("fixed:2.2.2", "fixed:2.2.2"), extra("custom:CS02", "custom:CS02")], conflict: [], edited_since: [], structure_only_dropped: [] } as unknown as MigrationGroups
const from = {
  headings: [
    { key: "fixed:2.2.2", heading_text: "2.2.2 Use Case Descriptions", level: 3, section_id: "fixed:2.2.2" },
    { key: "fixed:3.1.1", heading_text: "3.1.1 Screens Flow", level: 3, section_id: "fixed:3.1.1" },
    { key: "custom:CS02", heading_text: "9 Legacy Gateway", level: 1, section_id: "custom:CS02" }
  ]
}

beforeEach(() => {
  store.crs = [
    { cr_id: "CR-003", title: "CM-001: 3.8.2 Submit Student Request", status: "manual_fix" },
    { cr_id: "CR-002", title: "Đã phát hành", status: "released" }
  ]
  store.locations = [
    { cr_id: "CR-003", section_id: "fixed:3.1.1" },
    { cr_id: "CR-003", section_id: "fixed:2.2.2" },
    { cr_id: "CR-003", section_id: "feature:F-3.8" },
    { cr_id: "CR-002", section_id: "fixed:3.1.1" }
  ]
})

describe("openCrConflicts (FLF-527)", () => {
  it("CR đang mở chạm mục được chuyển ⇒ trả CR kèm mục bị chạm theo thứ tự tài liệu, bỏ CR đã kết thúc và mục giữ nguyên", async () => {
    const decisions = [
      { id: "e:fixed:3.1.1", choice: "move_to:n5" },
      { id: "e:fixed:2.2.2", choice: "drop_from_print" }
    ]
    expect(await openCrConflicts("p1", { groups, decisions, from })).toEqual([
      {
        cr_id: "CR-003",
        title: "CM-001: 3.8.2 Submit Student Request",
        status: "manual_fix",
        sections: [
          { section_id: "fixed:2.2.2", heading: "2.2.2 Use Case Descriptions" },
          { section_id: "fixed:3.1.1", heading: "3.1.1 Screens Flow" }
        ]
      }
    ])
    expect(store.crQuery).toMatchObject({ status: { $nin: ["written", "released", "rejected", "cancelled"] } })
  })

  it("mục CR chạm tới không bị chuyển hay bỏ ⇒ không chặn", async () => {
    expect(await openCrConflicts("p1", { groups, decisions: [{ id: "e:fixed:3.1.1", choice: "keep_custom" }, { id: "e:custom:CS02", choice: "drop_from_print" }], from })).toEqual([])
  })
})

describe("openCrError", () => {
  it("409 TEMPLATE_MIGRATION_OPEN_CR, nêu tối đa 3 CR trong câu, đủ danh sách trong meta", () => {
    const conflicts = ["CR-001", "CR-002", "CR-003", "CR-004", "CR-005"].map((cr_id) => ({ cr_id, title: cr_id, status: "draft", sections: [] }))
    const err = openCrError(conflicts)
    expect(err).toMatchObject({ statusCode: 409, code: "TEMPLATE_MIGRATION_OPEN_CR", meta: { open_crs: conflicts } })
    expect(err.message).toBe("CR-001, CR-002, CR-003 và 2 CR khác đang mở và chạm vào mục sắp bị xoá hoặc chuyển. Hoàn tất hoặc huỷ CR đó rồi làm tiếp.")
  })
})
