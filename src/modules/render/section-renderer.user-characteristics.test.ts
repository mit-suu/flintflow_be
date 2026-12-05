import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Spine } from "../spine/spine.types.js"
import type { Block } from "./rendered-document.types.js"
import { renderSection, type SectionRenderContext } from "./section-renderer.js"

const spine = (): Spine => {
  const s = createEmptySpine({ name: "Demo" })
  s.actors.push(
    { id: "A01", name: "Receptionist", kind: "human", description: "Books visits.", characteristics: { expertise: "expert", tech_proficiency: "medium", frequency: "daily" } },
    { id: "A02", name: "Patient", kind: "human", description: "Books a slot." },
    { id: "A03", name: "Payment Gateway", kind: "system", description: "Takes payment." }
  )
  s.project.limitations = ["One clinic location only.", "  "]
  return s
}

const ctx = (over: Partial<SectionRenderContext> = {}): SectionRenderContext => ({ number: "0", diagramPng: () => undefined, numberOf: () => undefined, ...over })
const tables = (blocks: readonly Block[]) => blocks.filter((b): b is Extract<Block, { type: "table" }> => b.type === "table")
const cells = (row: Extract<Block, { type: "table" }>["header"]) => row.map((c) => c.map((r) => r.text).join(""))

describe("đặc điểm người dùng (fixed:2.1)", () => {
  it("heading mẫu 'User Characteristics' ⇒ thêm bảng đặc điểm cho actor người đã có dữ liệu", () => {
    const blocks = renderSection(spine(), "fixed:2.1", ctx({ fixedTemplate: true, headingTitle: "User Characteristics", language: "en" })).blocks
    const [actors, characteristics] = tables(blocks)
    expect(actors.header).toHaveLength(4)
    expect(characteristics.rows.map(cells)).toEqual([["Receptionist", "Expert", "Medium", "Daily", ""]])
  })

  it("heading tiếng Việt 'Đặc điểm người dùng' ⇒ nhãn và giá trị tiếng Việt", () => {
    const blocks = renderSection(spine(), "fixed:2.1", ctx({ fixedTemplate: true, headingTitle: "Đặc điểm người dùng", language: "vi" })).blocks
    const characteristics = tables(blocks)[1]
    expect(cells(characteristics.header)[0]).toBe("Nhóm người dùng")
    expect(cells(characteristics.rows[0])).toEqual(["Receptionist", "Thành thạo", "Trung bình", "Hằng ngày", ""])
  })

  it("heading 'Actors' của mẫu FPT, hoặc không phải mẫu bắt buộc ⇒ không thêm bảng", () => {
    for (const over of [{ fixedTemplate: true, headingTitle: "Actors" }, { headingTitle: "User Characteristics" }, { fixedTemplate: true }]) {
      expect(tables(renderSection(spine(), "fixed:2.1", ctx(over)).blocks)).toHaveLength(1)
    }
  })

  it("không actor nào có characteristics ⇒ không in bảng rỗng", () => {
    const s = spine()
    s.actors[0].characteristics = undefined
    expect(tables(renderSection(s, "fixed:2.1", ctx({ fixedTemplate: true, headingTitle: "User Characteristics" })).blocks)).toHaveLength(1)
  })
})

describe("giới hạn sản phẩm (fixed:4.2.4)", () => {
  const texts = (blocks: readonly Block[]) => blocks.flatMap((b) => (b.type === "bullet_list" ? b.items.map((i) => i.map((r) => r.text).join("")) : []))

  it("heading mẫu giới hạn / ràng buộc chung ⇒ in danh sách giới hạn", () => {
    for (const headingTitle of ["Product Constraints", "Ràng buộc sản phẩm", "Limitations"]) {
      const blocks = renderSection(spine(), "fixed:4.2.4", ctx({ fixedTemplate: true, headingTitle, language: "en" })).blocks
      expect(texts(blocks), headingTitle).toEqual(["One clinic location only."])
    }
  })

  it("heading khác (Maintainability) hoặc mẫu FPT ⇒ không in", () => {
    for (const over of [{ fixedTemplate: true, headingTitle: "Maintainability" }, { headingTitle: "Product Constraints" }, {}]) {
      expect(texts(renderSection(spine(), "fixed:4.2.4", ctx(over)).blocks)).toEqual([])
    }
  })
})
