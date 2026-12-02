import { describe, expect, it } from "vitest"
import { planWholeDiagramSlots } from "./whole-diagram-slots.js"

const slots = (...captions: string[]) => captions.map((caption, i) => ({ key: `CS06:${i}`, caption }))

describe("FLF-518 planWholeDiagramSlots", () => {
  it("ghép theo chú thích trùng tiêu đề, hình thừa in sau chỗ cuối", () => {
    const plan = planWholeDiagramSlots(slots("Screens flow (Student)", "Screens flow (Lecturer)"), [
      { id: "D1", title: "Screens flow (Lecturer)" },
      { id: "D2", title: "Screens flow (Student)" },
      { id: "D3", title: "Screens flow (Other screens)" }
    ])
    expect(plan.at).toEqual(new Map([["CS06:1", ["D1"]], ["CS06:0", ["D2"]]]))
    expect(plan.after).toEqual(new Map([["CS06:1", ["D3"]]]))
    expect([...plan.keepCaption].sort()).toEqual(["CS06:0", "CS06:1"])
  })

  it("ghép theo tên trong ngoặc khi chú thích của file viết khác", () => {
    const plan = planWholeDiagramSlots(slots("Figure 3 - Lecturer navigation", "Figure 4 - Student navigation"), [
      { id: "D1", title: "Screens flow (Student)" },
      { id: "D2", title: "Screens flow (Lecturer)" }
    ])
    expect(plan.at).toEqual(new Map([["CS06:1", ["D1"]], ["CS06:0", ["D2"]]]))
    expect(plan.after.size).toBe(0)
  })

  it("không ghép theo số thứ tự (1/3); không chỗ nào khớp ⇒ mọi hình ở chỗ đầu, không giữ chú thích", () => {
    const plan = planWholeDiagramSlots(slots("ERD (1/3)", "ERD (2/3)"), [
      { id: "E1", title: "ERD (1/4)" },
      { id: "E2", title: null }
    ])
    expect(plan.at).toEqual(new Map([["CS06:0", ["E1", "E2"]]]))
    expect(plan.after.size).toBe(0)
    expect(plan.keepCaption.size).toBe(0)
  })

  it("tên ngắn không khớp giữa chữ khác (Staff ≠ Staffing)", () => {
    const plan = planWholeDiagramSlots(slots("Staffing overview"), [{ id: "D1", title: "Screens flow (Staff)" }])
    expect(plan.keepCaption.size).toBe(0)
    expect(plan.at.get("CS06:0")).toEqual(["D1"])
  })
})
