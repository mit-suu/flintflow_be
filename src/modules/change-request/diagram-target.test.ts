/** FLF-511: hệ thống chọn hình đích theo cách chia của file (hàm thuần). */
import { describe, expect, it } from "vitest"
import { originalSlots } from "../spine/original-diagram.js"
import type { Spine } from "../spine/spine.types.js"
import { newUseCase, slotBlocks, slotted } from "./diagram-slots.fixture.js"
import { captionLike, chooseTargets, fileGrouping, isNewTarget } from "./diagram-target.js"

const withUc = (s: Spine, ...ucs: Spine["use_cases"]): Spine => ({ ...s, use_cases: [...s.use_cases, ...ucs] })
const ucs = (...ids: string[]) => ids.map((id) => ({ id, entity: "use_cases" as const }))
const targetsOf = (s: Spine, el: { id: string; entity: "use_cases" | "actors" }[]) => {
  const slots = originalSlots(s)
  return chooseTargets(el, slots, fileGrouping(slots, s), s)
}

describe("fileGrouping", () => {
  it("mỗi hình một tính năng khác nhau ⇒ feature", () => {
    const s = slotted()
    expect(fileGrouping(originalSlots(s), s)).toBe("feature")
  })

  it("mỗi hình một tác nhân chính khác nhau (cùng tính năng) ⇒ actor", () => {
    const s = slotted()
    // UC01 (A04), UC02 (A01), UC20 / UC21 (A03): ba tác nhân chính, tính năng không tách được hình
    s.custom_sections = [{ id: "CS10", heading: "", level: 3, source: "import", blocks: [...slotBlocks(s, ["UC01"], "A"), ...slotBlocks(s, ["UC02"], "B"), ...slotBlocks(s, ["UC20", "UC21"], "C")] }]
    expect(fileGrouping(originalSlots(s), s)).toBe("actor")
  })

  it("một hình use case ⇒ overview (hình phân cấp không tính)", () => {
    const s = slotted()
    s.custom_sections[1].blocks = slotBlocks(s, ["UC01", "UC02", "UC05"], "Use Cases")
    expect(fileGrouping(originalSlots(s), s)).toBe("overview")
  })

  it("chia kiểu lạ hoặc khối cũ không members ⇒ unknown", () => {
    const s = slotted()
    s.custom_sections[1].blocks = [...slotBlocks(s, ["UC02", "UC20"], "X"), ...slotBlocks(s, ["UC01", "UC21"], "Y")]
    expect(fileGrouping(originalSlots(s), s)).toBe("unknown")
    s.custom_sections[1].blocks = slotBlocks(s, [], "Z", "usecase", false)
    expect(fileGrouping(originalSlots(s), s)).toBe("unknown")
  })
})

describe("chooseTargets", () => {
  it("feature: use case cùng tính năng ⇒ chỗ của tính năng đó, lý do tiếng Việt có mã use case", () => {
    const s = withUc(slotted(), newUseCase("UC90", "FN014"))
    const t = targetsOf(s, ucs("UC90")).get("UC90")!
    expect(t.target).toBe("CS10:0")
    expect(t.reason).toContain("UC90")
    expect(t.reason).toContain("cùng tính năng")
  })

  it("ngưỡng đầy = hình lớn nhất của file: hình Verification (6) đầy ⇒ new:<tính năng>, nhiều use case cùng nhóm chung một khoá", () => {
    const s = withUc(slotted(), newUseCase("UC90", "FN038"), newUseCase("UC91", "FN039"), newUseCase("UC92", "FN014"))
    const m = targetsOf(s, ucs("UC90", "UC91", "UC92"))
    expect(m.get("UC90")!.target).toBe("new:F4")
    expect(m.get("UC91")!.target).toBe("new:F4")
    expect(isNewTarget(m.get("UC91")!.target)).toBe(true)
    expect(m.get("UC92")!.target).toBe("CS10:0")
  })

  it("thêm nhiều phần tử vào hình cũ tới ngưỡng thì phần dư sang hình mới", () => {
    // Authentication có 4, ngưỡng 6 ⇒ nhận 2 use case, use case thứ 3 sang hình mới
    const s = withUc(slotted(), newUseCase("UC90", "FN014"), newUseCase("UC91", "FN014"), newUseCase("UC92", "FN014"))
    const m = targetsOf(s, ucs("UC90", "UC91", "UC92"))
    expect([m.get("UC90")!.target, m.get("UC91")!.target, m.get("UC92")!.target]).toEqual(["CS10:0", "CS10:0", "new:F1"])
  })

  it("tính năng chưa có hình ⇒ hình mới theo khoá tính năng, hai use case chung một hình", () => {
    const s = withUc(slotted(), newUseCase("UC90", "FN900"), newUseCase("UC91", "FN900"))
    s.features.push({ id: "F7", name: "Exam", order: 7 })
    s.functions.push({ ...s.functions[0], id: "FN900", feature_id: "F7" })
    const m = targetsOf(s, ucs("UC90", "UC91"))
    expect(m.get("UC90")!.target).toBe("new:F7")
    expect(m.get("UC91")!.target).toBe("new:F7")
    expect(m.get("UC90")!.reason).toContain("Exam")
  })

  it("overview: vào chính hình duy nhất, không ngưỡng", () => {
    const base = slotted()
    base.custom_sections[1].blocks = slotBlocks(base, ["UC01", "UC02"], "Use Cases")
    const s = withUc(base, newUseCase("UC90", "FN900"), newUseCase("UC91", "FN900"), newUseCase("UC92", "FN900"))
    const m = targetsOf(s, ucs("UC90", "UC91", "UC92"))
    expect([...m.values()].map((t) => t!.target)).toEqual(["CS10:0", "CS10:0", "CS10:0"])
  })

  it("actor: use case của tác nhân X ⇒ hình của X", () => {
    const base = slotted()
    base.custom_sections = [{ id: "CS10", heading: "", level: 3, source: "import", blocks: [...slotBlocks(base, ["UC01"], "A"), ...slotBlocks(base, ["UC02", "UC13", "UC16"], "B"), ...slotBlocks(base, ["UC20", "UC21"], "C")] }]
    const s = withUc(base, newUseCase("UC90", "FN900", { actor_ids: ["A03"] }))
    const slots = originalSlots(s)
    expect(fileGrouping(slots, s)).toBe("actor")
    expect(chooseTargets(ucs("UC90"), slots, "actor", s).get("UC90")!.target).toBe("CS10:2")
  })

  it("unknown: theo điểm chung (quan hệ include); hoà hoặc không có điểm chung ⇒ null", () => {
    const base = slotted()
    base.custom_sections[1].blocks = [...slotBlocks(base, ["UC02", "UC20"], "X"), ...slotBlocks(base, ["UC01", "UC21"], "Y")]
    const s = withUc(
      base,
      newUseCase("UC91", "FN900", { actor_ids: ["A03"] }), // A03 có ở cả hai chỗ: hoà
      newUseCase("UC93", "FN900", { actor_ids: ["A09"] }), // không điểm chung
      newUseCase("UC94", "FN900", { actor_ids: ["A09"], includes: ["UC01"] })
    )
    const m = targetsOf(s, ucs("UC91", "UC93", "UC94"))
    expect(m.get("UC91")).toBeNull()
    expect(m.get("UC93")).toBeNull()
    expect(m.get("UC94")!.target).toBe("CS10:1")
  })

  it("actor mới có cha ⇒ chỗ phân cấp (chưa đầy); không có chỗ phân cấp ⇒ new:hierarchy", () => {
    const base = slotted()
    base.actors.push({ id: "A10", name: "Teaching Assistant", kind: "human", description: "", parent_id: "A01" })
    const el = [{ id: "A10", entity: "actors" as const }]
    expect(targetsOf(base, el).get("A10")!.target).toBe("CS09:0")
    base.custom_sections = base.custom_sections.filter((c) => c.id !== "CS09")
    expect(targetsOf(base, el).get("A10")!.target).toBe("new:hierarchy")
  })
})

describe("captionLike", () => {
  it("bắt chước mẫu '<tiền tố> - <tên>' của file", () => {
    expect(captionLike(originalSlots(slotted()), "Exam")).toBe("Use Cases - Exam")
  })
  it("chú thích đánh số ⇒ số tiếp theo", () => {
    const s = slotted()
    s.custom_sections[1].blocks = [...slotBlocks(s, ["UC01"], "Hình 1: Auth"), ...slotBlocks(s, ["UC05"], "Hình 2: Dash")]
    expect(captionLike(originalSlots(s), "Exam")).toBe("Hình 3: Exam")
  })
  it("file không có chú thích ⇒ rỗng", () => {
    const s = slotted()
    s.custom_sections[1].blocks = slotBlocks(s, ["UC01"], "")
    expect(captionLike(originalSlots(s).filter((x) => x.role === "usecase"), "Exam")).toBe("")
  })
})
