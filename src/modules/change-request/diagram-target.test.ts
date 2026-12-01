/** FLF-511: hệ thống chọn hình đích theo cách chia của file (hàm thuần). */
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { originalSlots } from "../spine/original-diagram.js"
import type { Spine } from "../spine/spine.types.js"
import { newUseCase, slotBlocks, slotted } from "./diagram-slots.fixture.js"
import { planDiagramSlots } from "./diagram-plan.js"
import { captionLike, chooseTargets, diagramCapacity, fileGrouping, isNewTarget, nameTokens } from "./diagram-target.js"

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
  // Hạ ngưỡng "đầy" xuống 6 use case (mặc định 30) để dựng được ca hình đầy từ fixture nhỏ
  beforeEach(() => {
    diagramCapacity.max = 6
  })
  afterEach(() => {
    diagramCapacity.max = 30
  })

  it("feature: use case cùng tính năng ⇒ chỗ của tính năng đó, lý do tiếng Việt có mã use case", () => {
    const s = withUc(slotted(), newUseCase("UC90", "FN014"))
    const t = targetsOf(s, ucs("UC90")).get("UC90")!
    expect(t.target).toBe("CS10:0")
    expect(t.reason).toContain("UC90")
    expect(t.reason).toContain("cùng tính năng")
  })

  it("hình đạt ngưỡng đầy (6 use case): hình Verification đầy ⇒ new:<tính năng>, nhiều use case cùng nhóm chung một khoá", () => {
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

/** Hai hình chia kiểu lạ (mỗi hình lẫn nhiều tính năng) ⇒ file không cho biết cách chia: `unknown`. */
const mixed = (extraSlots: { members: string[]; caption: string }[] = []): Spine => {
  const s = slotted()
  s.custom_sections = [
    {
      id: "CS10",
      heading: "",
      level: 3,
      source: "import",
      blocks: [
        ...slotBlocks(s, ["UC11", "UC13", "UC05"], "Use Cases - Review"),
        ...slotBlocks(s, ["UC01", "UC17"], "Use Cases - Account"),
        // hình có nhiều use case nhất (7, không có tác nhân A03), khác hai hình trên
        ...slotBlocks(s, ["UC03", "UC04", "UC06", "UC07", "UC10", "UC24", "UC08"], "Use Cases - Other"),
        ...extraSlots.flatMap((x) => slotBlocks(s, x.members, x.caption))
      ]
    }
  ]
  return s
}
const uc = (id: string, name: string, actors: string[]) => newUseCase(id, "", { name, actor_ids: actors, function_ids: [] })

describe("FLF-511: file không cho biết use case thuộc tính năng nào", () => {
  it("tên giống các use case của một hình ⇒ chèn vào hình đó (tên có chữ chung, tác nhân hoà không còn làm thua)", () => {
    const base = mixed()
    const slots = originalSlots(base)
    expect(fileGrouping(slots, base)).toBe("unknown")
    // "Request Change" + "Verify Document" của hình Review chung chữ "request", "document" với use case mới
    const s = withUc(base, uc("UC90", "Request Document Verification", ["A01"]))
    const t = chooseTargets(ucs("UC90"), slots, "unknown", s, new Map()).get("UC90")!
    expect(t.target).toBe("CS10:0")
  })

  it("nhóm từ khoá: số nhiều ≡ số ít, bỏ từ chung và từ ngắn", () => {
    expect(nameTokens("Re-enter Final Exam Grades After Review")).toEqual(["enter", "final", "exam", "grade", "review"])
    expect(nameTokens("Use Cases - Grade")).toEqual(["grade"])
  })

  it("không chung gì với hình nào mà file đã có hình tên đúng tác nhân ⇒ dùng lại hình đó, không tạo hình trùng tên", () => {
    const base = mixed([{ members: ["UC06"], caption: "Use Cases - Administrator" }])
    const slots = originalSlots(base)
    const s = withUc(base, uc("UC91", "Zebra Quokka Walrus", ["A03"]))
    const t = chooseTargets(ucs("UC91"), slots, "unknown", s, new Map()).get("UC91")!
    expect(t.target).toBe("CS10:3")
    expect(t.reason).toContain("trùng tên")
  })

  it("không có hình phù hợp ⇒ mọi use case mới của cùng CR gộp chung MỘT hình mới, dù khác tác nhân; tên hình lấy từ chữ chung", () => {
    const before = mixed()
    const after = withUc(
      before,
      uc("UC92", "Send Parking Ticket", ["A01"]),
      uc("UC93", "Cancel Parking Ticket", ["A03"]),
      uc("UC94", "Approve Parking Ticket Refund", ["A09"])
    )
    const plan = planDiagramSlots(before, after)
    expect(plan.newSlots).toHaveLength(1)
    expect(plan.newSlots[0].members.sort()).toEqual(["UC92", "UC93", "UC94"])
    expect(plan.newSlots[0].caption).toBe("Use Cases - Parking Ticket")
    expect(new Set(plan.targets.map((t) => t.target)).size).toBe(1)
  })

  it("gợi ý của AI được dùng khi code không chọn được; gợi ý sai ⇒ bỏ", () => {
    const base = mixed()
    const slots = originalSlots(base)
    const s = withUc(base, uc("UC95", "Zebra Quokka Walrus", ["A03"]))
    const hint = new Map([["UC95", { element_id: "UC95", target: "CS10:1", reason: "AI chọn" }]])
    expect(chooseTargets(ucs("UC95"), slots, "unknown", s, hint).get("UC95")!.target).toBe("CS10:1")
    const bad = new Map([["UC95", { element_id: "UC95", target: "CS99:9", reason: "sai" }]])
    expect(isNewTarget(chooseTargets(ucs("UC95"), slots, "unknown", s, bad).get("UC95")!.target)).toBe(true)
  })

  it("ca thật: 3 use case phúc khảo điểm (3 tác nhân) vào hình Grades có sẵn, không ra 3 hình", () => {
    const base = slotted()
    base.custom_sections = [
      {
        id: "CS10",
        heading: "",
        level: 3,
        source: "import",
        blocks: [
          ...slotBlocks(base, ["UC01", "UC17"], "Use Cases - Account"),
          // hình Grades: lẫn tính năng nên file không chia rõ theo tính năng
          ...slotBlocks(base, ["UC13", "UC16", "UC05"], "Use Cases - Grades"),
          // hình khác trong file; Grades (3 + 3 = 6 use case) vẫn dưới ngưỡng mặc định 30
          ...slotBlocks(base, ["UC03", "UC04", "UC06", "UC07", "UC10", "UC24", "UC08"], "Use Cases - Other")
        ]
      }
    ]
    base.use_cases.find((u) => u.id === "UC13")!.name = "Review Grade Records"
    base.use_cases.find((u) => u.id === "UC16")!.name = "Export Grade Sheet"
    const after = withUc(base, uc("UC96", "Request Grade Review", ["A02"]), uc("UC97", "Re-enter Final Exam Grade After Review", ["A01"]), uc("UC98", "Approve Grade Review", ["A03"]))
    const plan = planDiagramSlots(base, after)
    expect(plan.newSlots).toEqual([])
    expect(plan.targets.map((t) => t.target)).toEqual(["CS10:1", "CS10:1", "CS10:1"])
  })
})

describe("FLF-511: ngưỡng đầy mặc định 30 use case, chỉ đếm use case", () => {
  it("use case cùng tính năng vào hình có sẵn (6 use case + tác nhân), không tạo hình mới", () => {
    const s = withUc(slotted(), newUseCase("UC90", "FN038"), newUseCase("UC91", "FN039"), newUseCase("UC92", "FN014"))
    const m = targetsOf(s, ucs("UC90", "UC91", "UC92"))
    // FN038 / FN039 thuộc tính năng F4 (Verification, đã có 6 use case): vào chính hình đó
    expect(m.get("UC90")!.target).toBe("CS10:3")
    expect(m.get("UC91")!.target).toBe("CS10:3")
    expect(m.get("UC92")!.target).toBe("CS10:0")
  })

  it("hình đạt 30 use case ⇒ use case thứ 31 sang hình mới", () => {
    const s = slotted()
    const many = Array.from({ length: 30 }, (_, i) => `UCX${String(i).padStart(2, "0")}`)
    s.use_cases.push(...many.map((id) => newUseCase(id, "FN014")))
    // Hai hình (một hình đã 30 use case) ⇒ không phải "hình duy nhất của file", hình đầy nên sang hình mới
    s.custom_sections[1].blocks = [...slotBlocks(s, many, "Use Cases - Authentication"), ...slotBlocks(s, ["UC05"], "Use Cases - Dashboard")]
    const after = withUc(s, newUseCase("UC99", "FN014"))
    expect(targetsOf(after, ucs("UC99")).get("UC99")!.target).toBe("new:F1")
  })
})
