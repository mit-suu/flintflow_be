import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import { locationPromptText, matchProposals } from "./propose.service.js"

describe("matchProposals - ghép output C-4 với vị trí của lô", () => {
  const batch = [
    { location_id: "L005", path: "actors[id=A01]" },
    { location_id: "L006", path: "use_cases[id=UC-01]" }
  ]
  const out = (location_id: string) => ({ location_id, conclusion: "edit" as const, reason: "r", spine_ops: [], assumptions: [] })

  it("khớp đúng location_id", () => {
    const m = matchProposals(batch, [out("L006"), out("L005")])
    expect(m.get(batch[0])?.location_id).toBe("L005")
    expect(m.get(batch[1])?.location_id).toBe("L006")
  })

  it("model trả path thay location_id vẫn khớp", () => {
    expect(matchProposals(batch, [out("use_cases[id=UC-01]")]).get(batch[1])).toBeDefined()
  })

  it("model đánh số lại (L001, L002 cho lô L005, L006) ⇒ ghép theo thứ tự khi số lượng bằng nhau (lỗi thấy khi e2e P3)", () => {
    const m = matchProposals(batch, [out("L001"), out("L002")])
    expect(m.size).toBe(2)
    expect(m.get(batch[0])?.location_id).toBe("L001")
  })

  it("số output lạ khác số vị trí thiếu ⇒ không đoán, để thiếu", () => {
    const m = matchProposals(batch, [out("L005"), out("L009"), out("L010")])
    expect(m.size).toBe(1)
    expect(m.has(batch[1])).toBe(false)
  })
})

describe("locationPromptText - FLF-517: chức năng dài gửi trọn cho AI", () => {
  it("phần tử ~4.400 ký tự (cỡ chức năng dài nhất của dự án thật) ⇒ không cắt; chỗ nhắc tên ở cuối luồng chính vẫn có trong prompt", () => {
    const s = createEmptySpine({ name: "FAP" })
    const normal = Array.from({ length: 40 }, (_, i) => `Step ${i + 1}: the staff member reviews the tuition record and confirms the next action on the screen.`)
    normal.push("The staff member returns to UniPortal home.")
    s.functions.push({ id: "FN011", name: "Open Finance Staff Home", normal } as never)
    const text = locationPromptText(s, { location_id: "L003", path: "functions[id=FN011]", section_id: "function:FN011", found_by: ["mention"], entity_paths: ["project"], verify: null })
    expect(text.length).toBeGreaterThan(4000)
    expect(text).not.toContain("(truncated)")
    expect(text).toContain("returns to UniPortal home")
  })

  it("phần tử quá lớn vẫn cắt (không nhét nguyên văn khổng lồ vào prompt)", () => {
    const s = createEmptySpine({ name: "FAP" })
    s.functions.push({ id: "FN099", name: "Huge", normal: Array.from({ length: 200 }, (_, i) => `Step ${i}: ${"x".repeat(60)}`) } as never)
    const text = locationPromptText(s, { location_id: "L004", path: "functions[id=FN099]", section_id: "function:FN099", found_by: ["mention"], entity_paths: [], verify: null })
    expect(text).toContain("(truncated)")
  })
})

describe("locationPromptText - vị trí trong prompt C-4", () => {
  it("mã vị trí + path + section + lý do tìm thấy + giá trị hiện tại (JSON); lần làm lại kèm lỗi trước", () => {
    const s = createEmptySpine({ name: "Lumen" })
    s.actors.push({ id: "A01", name: "Learner", kind: "human", description: "" } as never)
    const text = locationPromptText(s, {
      location_id: "L001",
      path: "actors[id=A01]",
      section_id: "fixed:2.1",
      found_by: ["spine_link"],
      entity_paths: ["actors[id=A01]"],
      verify: { code_ok: false, violations: [{ rule: "edit_no_change", message: "Op không đổi gì" }], ai_flags: [], at: new Date() }
    })
    expect(text.split("\n")[0]).toBe("[L001] actors[id=A01] (section: Actors; found by spine_link; about actors[id=A01])")
    expect(text).toContain('"name": "Learner"')
    expect(text).toContain("Previous proposal failed checks: Op không đổi gì")
  })

  it("FLF-480: khoá ảnh word/media không lọt vào prompt", () => {
    const s = createEmptySpine({ name: "Lumen" })
    s.custom_sections.push({
      id: "CS01",
      heading: "Phụ lục",
      blocks: [{ kind: "image", text: "", rows: null, image_ref: "word/media/image1.png", diagram: null }]
    } as never)
    const text = locationPromptText(s, {
      location_id: "L002",
      path: "custom_sections[id=CS01]",
      section_id: "custom:CS01",
      found_by: ["bm25"],
      entity_paths: [],
      verify: null
    } as never)
    expect(text).not.toContain("word/media")
    expect(text).toContain("[hình]")
  })
})
