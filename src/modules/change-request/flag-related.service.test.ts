import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Spine } from "../spine/spine.types.js"
import { flagRelated } from "./flag-related.service.js"

const spine = (): Spine => {
  const s = createEmptySpine({ name: "Lumen" })
  s.project.vision = "Lumen lets a Learner register and study online."
  s.actors.push({ id: "A01", name: "Learner", kind: "human", description: "A person who enrolls." } as never, { id: "A02", name: "Admin", kind: "human", description: "Manages courses." } as never)
  s.use_cases.push({ id: "UC-01", name: "Register account", actor_ids: ["A01"], function_ids: [], description: "Create an account with email.", includes: [], extends: [] } as never)
  return s
}

describe("flagRelated", () => {
  it("cờ trỏ phần tử ⇒ chính phần tử + chỗ tham chiếu / nhắc tên, đánh dấu đích", () => {
    const out = flagRelated(spine(), { id: "F1", target_id: "actors[id=A01].name" })
    expect(out.target).toBe("actors[id=A01]")
    expect(out.locations.find((l) => l.is_target)).toMatchObject({ path: "actors[id=A01]", section_id: "fixed:2.1" })
    // Nhắc tên "Learner" trong văn xuôi ⇒ liên quan; use case chỉ trỏ mã A01 thì đổi tên không phải sửa (luật của bước tìm vị trí)
    expect(out.locations.map((l) => l.path)).toEqual(expect.arrayContaining(["project"]))
    expect(out.locations.map((l) => l.path)).not.toContain("use_cases[id=UC-01]")
    expect(out.locations.filter((l) => l.is_target)).toHaveLength(1)
  })

  it("câu cờ nhắc mã phần tử (cờ AI trỏ mục) ⇒ các phần tử đó là chỗ liên quan, mã không có trong Spine bỏ qua", () => {
    const out = flagRelated(spine(), { id: "F4", target_id: "fixed:2.2", message: "UC-01 and A02 overlap; see FR-9.9.9." })
    expect(out.target).toBeNull()
    expect(out.locations.map((l) => l.path)).toEqual(expect.arrayContaining(["use_cases[id=UC-01]", "actors[id=A02]"]))
    expect(out.locations.every((l) => !l.is_target)).toBe(true)
  })

  it("câu cờ nhắc mã thông báo (code, không phải id) ⇒ thông báo đó là chỗ liên quan", () => {
    const s = spine()
    s.messages.push({ id: "MSG01", code: "ATT-003", text: "Edit window closed.", function_ids: [] } as never)
    const out = flagRelated(s, { id: "F5", target_id: "fixed:5.3", message: "ATT-003 and ATT-010 overlap." })
    expect(out.locations.map((l) => l.path)).toContain("messages[id=MSG01]")
  })

  it("cờ trỏ mục / khối ảnh / không trỏ gì ⇒ không có chỗ nào", () => {
    expect(flagRelated(spine(), { id: "F2", target_id: "B0100" })).toEqual({ flag_id: "F2", target: null, locations: [] })
    expect(flagRelated(spine(), { id: "F3", target_id: null })).toEqual({ flag_id: "F3", target: null, locations: [] })
  })
})
