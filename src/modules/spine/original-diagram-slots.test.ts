import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { spineSchema } from "./spine.schema.js"
import type { CustomBlock, CustomSection, Spine } from "./spine.types.js"
import { fileDiagramKinds, isOriginalStale, originalDiagramValue, originalSlots, scopeOf, slotKey } from "./original-diagram.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE: Spine = spineSchema.parse(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../fixtures/spine-fixture-19-screens.json"), "utf8")))

const clone = (): Spine => structuredClone(FIXTURE)
const [ucA, ucB] = FIXTURE.use_cases

const imageBlock = (diagram: CustomBlock["diagram"], imageRef: string | null = null): CustomBlock => ({ kind: "image", text: "", rows: null, image_ref: imageRef, diagram })
const caption = (text: string): CustomBlock => ({ kind: "paragraph", text, rows: null, image_ref: null })
const section = (id: string, blocks: CustomBlock[]): CustomSection => ({ id, heading: id, level: 3, blocks, source: "import" })

describe("FLF-511: hash của hình gốc theo từng chỗ (members)", () => {
  it("fixture có ít nhất hai use case để so", () => {
    expect(ucA).toBeDefined()
    expect(ucB).toBeDefined()
  })

  it("có members ⇒ đổi use case ngoài members không làm hình lệch, đổi use case trong members thì lệch", () => {
    const value = originalDiagramValue(FIXTURE, "usecase", null, { members: [ucA.id], role: "usecase", caption: "Use Cases - A" })
    expect(value.members).toEqual([ucA.id])
    expect(value.caption).toBe("Use Cases - A")
    expect(isOriginalStale(FIXTURE, value)).toBe(false)

    const other = clone()
    other.use_cases.find((u) => u.id === ucB.id)!.name = "Tên khác hẳn"
    expect(isOriginalStale(other, value)).toBe(false)

    const same = clone()
    same.use_cases.find((u) => u.id === ucA.id)!.name = "Tên khác hẳn"
    expect(isOriginalStale(same, value)).toBe(true)
  })

  it("include / extend tới use case ngoài members không tính; actor mà use case trong members dùng thì tính", () => {
    const value = originalDiagramValue(FIXTURE, "usecase", null, { members: [ucA.id], role: "usecase" })
    const addedOutside = clone()
    addedOutside.use_cases.find((u) => u.id === ucA.id)!.includes = [ucB.id]
    expect(isOriginalStale(addedOutside, value)).toBe(false)

    const renamedActor = clone()
    const actorId = ucA.actor_ids[0]
    renamedActor.actors.find((a) => a.id === actorId)!.name = "Actor đổi tên"
    expect(isOriginalStale(renamedActor, value)).toBe(true)
  })

  it("không có members (hình import trước FLF-511) ⇒ hash theo cả loại: đổi use case nào cũng lệch", () => {
    const value = originalDiagramValue(FIXTURE, "usecase")
    expect(value.members).toBeUndefined()
    expect(scopeOf(value)).toBeUndefined()
    const other = clone()
    other.use_cases.find((u) => u.id === ucB.id)!.name = "Tên khác hẳn"
    expect(isOriginalStale(other, value)).toBe(true)
  })

  it("hình phân cấp tác nhân: chỉ actor trong members, parent_id đổi thì lệch, use case đổi thì không", () => {
    const [actorA, actorB] = FIXTURE.actors.filter((a) => a.kind === "human")
    const value = originalDiagramValue(FIXTURE, "usecase", null, { members: [actorA.id, actorB.id], role: "actor_hierarchy", caption: "Actor Hierarchy" })
    expect(isOriginalStale(FIXTURE, value)).toBe(false)

    const useCaseChanged = clone()
    useCaseChanged.use_cases.find((u) => u.id === ucA.id)!.name = "Tên khác hẳn"
    expect(isOriginalStale(useCaseChanged, value)).toBe(false)

    const reparented = clone()
    reparented.actors.find((a) => a.id === actorA.id)!.parent_id = actorB.id
    expect(isOriginalStale(reparented, value)).toBe(true)
  })

  it("members không ép sang loại khác use case: erd vẫn hash theo cả loại", () => {
    const value = originalDiagramValue(FIXTURE, "erd", null, { members: ["E01"] })
    expect(isOriginalStale(FIXTURE, value)).toBe(false)
  })

  it("Spine schema nhận members / role / caption và vẫn nhận khối cũ không có chúng", () => {
    const spine = clone()
    spine.custom_sections = [
      section("CS01", [
        imageBlock({ kind: "usecase", source_hash: "h", members: [ucA.id], role: "usecase", caption: "Use Cases - A" }, "word/media/a.png"),
        imageBlock({ kind: "usecase", source_hash: "h2" }, "word/media/b.png")
      ])
    ]
    expect(spineSchema.safeParse(spine).success).toBe(true)
    spine.custom_sections[0].blocks[0].diagram = { kind: "usecase", source_hash: "h", role: "khác" as never }
    expect(spineSchema.safeParse(spine).success).toBe(false)
  })
})

describe("FLF-511: originalSlots", () => {
  it("liệt kê chỗ theo thứ tự, lấy chú thích ngay sau ảnh, đánh role theo chú thích với khối cũ", () => {
    const spine = clone()
    spine.custom_sections = [
      section("CS03", [imageBlock({ kind: "usecase", source_hash: "h" }), caption("Actor Hierarchy")]),
      section("CS04", [
        imageBlock({ kind: "usecase", source_hash: "h" }, "word/media/u1.png"),
        caption("Use Cases - Authentication"),
        imageBlock({ kind: "usecase", source_hash: "h" }),
        caption("Use Cases - Attendance"),
        imageBlock({ kind: "context", source_hash: "h" }, "word/media/c.png")
      ])
    ]
    const slots = originalSlots(spine)
    expect(slots.map((s) => s.key)).toEqual(["CS03:0", "CS04:0", "CS04:1"])
    expect(slots.map((s) => s.role)).toEqual(["actor_hierarchy", "usecase", "usecase"])
    expect(slots.map((s) => s.caption)).toEqual(["Actor Hierarchy", "Use Cases - Authentication", "Use Cases - Attendance"])
    expect(slots.map((s) => s.imageRef)).toEqual([null, "word/media/u1.png", null])
    expect(slots.every((s) => s.members === null)).toBe(true)
    expect(slotKey("CS04", 1)).toBe("CS04:1")
  })

  it("khối mới mang members / role / caption ưu tiên hơn suy luận; thứ tự đếm cả khối ảnh sơ đồ loại khác", () => {
    const spine = clone()
    spine.custom_sections = [
      section("CS05", [
        imageBlock({ kind: "context", source_hash: "h" }, "word/media/c.png"),
        imageBlock({ kind: "usecase", source_hash: "h", members: [ucA.id, ucB.id], role: "usecase", caption: "Use Cases - X" }),
        caption("đoạn khác không phải chú thích của khối này")
      ])
    ]
    const [slot] = originalSlots(spine)
    expect(slot.key).toBe("CS05:1")
    expect(slot.ordinal).toBe(1)
    expect(slot.caption).toBe("Use Cases - X")
    expect(slot.members).toEqual([ucA.id, ucB.id])
  })

  it("không có khối ảnh sơ đồ loại đó ⇒ danh sách rỗng", () => {
    const spine = clone()
    spine.custom_sections = [section("CS01", [caption("văn xuôi")])]
    expect(originalSlots(spine)).toEqual([])
  })
})

describe("FLF-511: fileDiagramKinds - loại sơ đồ file upload đã có, theo ảnh gốc nhận diện lúc import", () => {
  const fn = FIXTURE.functions[0].id
  const withSections = (...sections: CustomSection[]): Spine => ({ ...clone(), custom_sections: sections })

  it("không có ảnh gốc sequence / activity / class ⇒ rỗng (use case, ERD thường không tính)", () => {
    const spine = withSections(
      section("CS01", [imageBlock(originalDiagramValue(FIXTURE, "usecase", null)), caption("Figure 2 - Use Case Diagram")]),
      section("CS02", [imageBlock(originalDiagramValue(FIXTURE, "erd", null)), caption("Figure 9 - Entity Relationship Diagram")])
    )
    expect(fileDiagramKinds(spine)).toEqual([])
  })

  it("ảnh gốc sequence ⇒ sequence; ảnh ERD chú thích class diagram ⇒ class", () => {
    const spine = withSections(
      section("CS01", [imageBlock(originalDiagramValue(FIXTURE, "sequence", fn)), caption("Figure 12 - Sequence Diagram - Sign in")]),
      section("CS02", [imageBlock(originalDiagramValue(FIXTURE, "erd", null)), caption("Figure 9 - Class Diagram")])
    )
    expect(fileDiagramKinds(spine)).toEqual(["class", "sequence"])
  })
})
