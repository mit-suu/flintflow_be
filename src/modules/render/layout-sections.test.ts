/**
 * Mode 1 v2 — render theo layout file người dùng (FLF-184, plan v2 §6). Hàm thuần: không DB.
 */
import { describe, expect, it } from "vitest"
import { readFile } from "node:fs/promises"
import { parseDocument } from "../import/parse.service.js"
import { assignBlockSections, matchProfile } from "../import/profile-match.service.js"
import { buildLayout } from "../import/step-plan.js"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { SectionSegments } from "../spine/segment-hash.js"
import type { Spine } from "../spine/spine.types.js"
import type { Block, RenderedSection } from "./rendered-document.types.js"
import { buildLayoutSections, customBlocks, mergeAdjacentTables, functionSourceHash, moveSectionsToEnd, numberSections, placeSections, renameHeadingRefs, repairFixedTemplateLayout, romanValue, type TemplateLayout, type TemplateLayoutEntry } from "./layout-sections.js"

const entry = (order: number, heading_text: string, level: number, section_id: string): TemplateLayoutEntry => ({ order, heading_text, level, section_id })

/** File kiểu "SRS_Lumen" (plan v2 §2.1): 1 Giới thiệu · 2 Actors · 3 Use Cases · 4 Chức năng › 4.1 Đăng ký · 5 NFR › 5.3 Bảo mật · Phụ lục A. */
const spine = (): Spine => ({
  ...createEmptySpine({ name: "Lumen" }),
  project: { ...createEmptySpine({ name: "Lumen" }).project, vision: "Lumen là nền tảng học trực tuyến." },
  actors: [{ id: "A01", name: "Học viên", kind: "human", description: "Người học." }],
  features: [{ id: "F-4", name: "Chức năng", order: 0 }],
  functions: [
    {
      id: "FN01",
      screen_id: null,
      feature_id: "F-4",
      order: 0,
      name: "Đăng ký",
      trigger: "Học viên bấm Đăng ký.",
      description: "Tạo tài khoản.",
      normal: ["Nhập email."],
      abnormal: [],
      validations: [],
      business_rule_ids: [],
      priority: null
    }
  ],
  nfrs: [{ id: "NFR-01", category: "performance", kind: "quantitative", statement: "Trang tải nhanh", metric: "p95", threshold: "2 s", priority: null }],
  custom_sections: [
    { id: "CS01", heading: "", level: 2, source: "import", blocks: [{ kind: "paragraph", text: "Tài liệu này mô tả Lumen.", rows: null, image_ref: null }] },
    {
      id: "CS02",
      heading: "Phụ lục A Biên bản họp",
      level: 1,
      source: "import",
      blocks: [
        { kind: "list_item", text: "Họp 12/09", rows: null, image_ref: null },
        { kind: "list_item", text: "Họp 19/09", rows: null, image_ref: null },
        { kind: "table", text: "", rows: [["Ngày", "Nội dung", "Người"], ["12/09", "Kick-off"]], image_ref: null }
      ]
    }
  ]
})

const LAYOUT: TemplateLayout = {
  language: "vi",
  layout: [
    entry(0, "1 Giới thiệu", 1, "fixed:1"),
    entry(1, "", 2, "custom:CS01"),
    entry(2, "2 Actors", 1, "fixed:2.1"),
    entry(3, "4 Chức năng", 1, "feature:F-4"),
    entry(4, "4.1 Đăng ký", 2, "function:FN01"),
    entry(5, "4.2 Đăng nhập", 2, "function:FN99"), // function đã xoá khỏi Spine
    entry(6, "5 NFR", 1, "group:4"),
    entry(7, "5.2 Hiệu năng", 2, "fixed:4.2.3"),
    entry(8, "Phụ lục A Biên bản họp", 1, "custom:CS02")
  ]
}

describe("placeSections - thứ tự theo file, chèn đầu mục FPT thiếu", () => {
  it("mục layout giữ thứ tự + tiêu đề gốc (bỏ số gõ tay); mục đã xoá khỏi Spine bị bỏ; mục FPT thiếu chèn sau section FPT gần nhất đứng trước", () => {
    const placed = placeSections(spine(), LAYOUT)
    const ids = placed.map((p) => p.section_id)
    expect(ids).not.toContain("function:FN99")
    // Mục của file đúng thứ tự tương đối
    const fileOrder = ["fixed:1", "custom:CS01", "fixed:2.1", "feature:F-4", "function:FN01", "group:4", "fixed:4.2.3", "custom:CS02"]
    expect(ids.filter((id) => fileOrder.includes(id))).toEqual(fileOrder)
    // Use case diagram/descriptions (thiếu) ngay sau Actors, trước chương chức năng
    expect(ids.slice(ids.indexOf("fixed:2.1"), ids.indexOf("feature:F-4"))).toEqual(["fixed:2.1", "fixed:2.2.1", "fixed:2.2.2", "fixed:3.1.1", "fixed:3.1.2", "fixed:3.1.3", "fixed:3.1.4", "fixed:3.1.5"])
    // 4.2.4 thiếu ⇒ ngay sau 5.2 Hiệu năng, cùng cấp; §5 (Business Rules…) chèn sau đó
    const perf = placed.find((p) => p.section_id === "fixed:4.2.3")!
    const other = placed.find((p) => p.section_id === "fixed:4.2.4")!
    expect(ids.indexOf("fixed:4.2.4")).toBe(ids.indexOf("fixed:4.2.3") + 1)
    expect(other.level).toBe(perf.level)
    expect(ids.indexOf("fixed:5.1")).toBeGreaterThan(ids.indexOf("fixed:4.2.4"))
    // Tiêu đề: gốc bỏ số; chèn thêm ⇒ tiêu đề FPT tiếng Việt
    expect(placed.find((p) => p.section_id === "fixed:1")?.title).toBe("Giới thiệu")
    expect(placed.find((p) => p.section_id === "fixed:5.1")?.title).toBe("Quy tắc nghiệp vụ")
    expect(placed.find((p) => p.section_id === "custom:CS01")?.kind).toBe("continuation")
  })

  it("layout cũ (chưa có phần nhỏ ràng buộc / chuẩn) trên Spine có constraints[]: vẫn dựng được, mục của file giữ thứ tự", () => {
    const s = spine()
    s.constraints = [{ id: "CON-01", kind: "design", statement: "Must run on PostgreSQL" }]
    const placed = placeSections(s, LAYOUT)
    const ids = placed.map((p) => p.section_id)
    const fileOrder = ["fixed:1", "custom:CS01", "fixed:2.1", "feature:F-4", "function:FN01", "group:4", "fixed:4.2.3", "custom:CS02"]
    expect(ids.filter((id) => fileOrder.includes(id))).toEqual(fileOrder)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it("mẫu bắt buộc (chế độ 3): không chèn heading ngoài mẫu - trừ chức năng mới dưới feature của nó (TechMart 11/11, user chốt)", () => {
    const s = spine()
    s.functions.push({ ...s.functions[0], id: "FN02", order: 1, name: "Quên mật khẩu" })
    const ids = placeSections(s, { ...LAYOUT, fixedTemplate: true }).map((p) => p.section_id)
    const fileOrder = ["fixed:1", "custom:CS01", "fixed:2.1", "feature:F-4", "function:FN01", "function:FN02", "group:4", "fixed:4.2.3", "custom:CS02"]
    expect(ids).toEqual(fileOrder)
  })

  it("mẫu bắt buộc: phần nối (heading rỗng) mà mục riêng không còn ⇒ bỏ, không dựng mục trống \"—\" (test tay 11/11)", () => {
    const s = spine()
    const layout = [entry(0, "1 Introduction", 1, "fixed:1"), entry(1, "", 2, "custom:CSGONE"), entry(2, "Phạm vi", 2, "custom:CSNEW")]
    const { sections } = buildLayoutSections(s, { language: "en", fixedTemplate: true, layout }, [], { diagramPng: () => undefined })
    expect(sections.map((x) => x.id)).not.toContain("custom:CSGONE")
    expect(sections.some((x) => x.heading === "—")).toBe(false)
  })

  it("function mới của feature (chưa có trong layout) ⇒ mục con của feature, sau function cũ", () => {
    const s = spine()
    s.functions.push({ ...s.functions[0], id: "FN02", order: 1, name: "Quên mật khẩu" })
    const placed = placeSections(s, LAYOUT)
    const ids = placed.map((p) => p.section_id)
    expect(ids.indexOf("function:FN02")).toBe(ids.indexOf("function:FN01") + 1)
    expect(placed.find((p) => p.section_id === "function:FN02")).toMatchObject({ level: 2, title: "Quên mật khẩu", fromLayout: false })
  })

  it("mục thiếu có anh em cùng nhóm trong file ⇒ chèn cạnh anh em: trước anh em đứng sau, sau anh em đứng trước (sau cả mục con)", () => {
    const layout: TemplateLayout = {
      language: "en",
      layout: [
        entry(0, "2.1 Actors", 2, "fixed:2.1"),
        entry(1, "3.1.2 Screen Descriptions", 3, "fixed:3.1.2"),
        entry(2, "5.1 Business Rules", 2, "fixed:5.1"),
        entry(3, "5.1.1 Notes", 3, "custom:N"),
        entry(4, "5.9 Team Notes", 2, "custom:T")
      ]
    }
    const s: Spine = {
      ...createEmptySpine({ name: "x" }),
      custom_sections: [
        { id: "N", heading: "5.1.1 Notes", level: 3, source: "import", blocks: [] },
        { id: "T", heading: "5.9 Team Notes", level: 2, source: "import", blocks: [] }
      ]
    }
    const placed = placeSections(s, layout)
    const ids = placed.map((p) => p.section_id)
    expect(ids.indexOf("fixed:3.1.1")).toBe(ids.indexOf("fixed:3.1.2") - 1)
    expect(placed.find((p) => p.section_id === "fixed:3.1.1")?.level).toBe(3)
    expect(ids.slice(ids.indexOf("fixed:5.1"), ids.indexOf("custom:T"))).toEqual(["fixed:5.1", "custom:N", "fixed:5.2", "fixed:5.3", "fixed:5.4", "fixed:5.5"])
  })

  it("mục riêng thêm tay (chưa có trong layout) ⇒ cuối tài liệu", () => {
    const s = spine()
    s.custom_sections.push({ id: "CS09", heading: "Ghi chú thêm", level: 1, source: "manual", blocks: [] })
    const ids = placeSections(s, LAYOUT).map((p) => p.section_id)
    expect(ids.indexOf("custom:CS09")).toBeGreaterThan(ids.indexOf("custom:CS02"))
  })
})

describe("numberSections", () => {
  it("file gõ số tay: số đánh lại theo cấp (khớp số gốc khi không chèn gì); heading không gõ số (Phụ lục) giữ không số", () => {
    const layout: TemplateLayout = {
      language: "en",
      layout: [entry(0, "1 Intro", 1, "fixed:1"), entry(1, "1.1 Scope", 2, "custom:A"), entry(2, "2 Actors", 1, "fixed:2.1"), entry(3, "Appendix A", 1, "custom:B")]
    }
    const s: Spine = {
      ...createEmptySpine({ name: "x" }),
      custom_sections: [
        { id: "A", heading: "1.1 Scope", level: 2, source: "import", blocks: [] },
        { id: "B", heading: "Appendix A", level: 1, source: "import", blocks: [] }
      ]
    }
    const numbered = numberSections(placeSections(s, layout))
    const numberOf = (id: string) => numbered.find((n) => n.section_id === id)?.number
    expect(numberOf("fixed:1")).toBe("1")
    expect(numberOf("custom:A")).toBe("1.1")
    expect(numberOf("fixed:2.1")).toBe("2")
    expect(numberOf("fixed:2.2.1")).toBe("3") // chèn sau Actors, cùng cấp ⇒ các mục sau dịch số
    expect(numberOf("custom:B")).toBe("")
  })

  it("FLF-362: file không đánh số (không gõ số, không số Word) ⇒ không mục nào có số, kể cả mục FlintFlow chèn thêm; cấp giữ như file", () => {
    const layout: TemplateLayout = { language: "en", layout: [entry(0, "Intro", 1, "fixed:1"), entry(1, "Deep", 3, "custom:A")] }
    const s: Spine = { ...createEmptySpine({ name: "x" }), custom_sections: [{ id: "A", heading: "Deep", level: 3, source: "import", blocks: [] }] }
    const numbered = numberSections(placeSections(s, layout))
    expect(numbered.slice(0, 2).map((n) => [n.section_id, n.number, n.renderLevel])).toEqual([
      ["fixed:1", "", 1],
      ["custom:A", "", 3]
    ])
    expect(numbered.every((n) => n.number === "")).toBe(true)
  })

  it("FLF-362: số Word tự đánh (`number_label`) in đúng số của file (bỏ dấu kết: `1.` ⇒ `1`); chữ heading không bị cắt", () => {
    const layout: TemplateLayout = {
      language: "en",
      layout: [{ ...entry(0, "Intro", 1, "fixed:1"), number_label: "1." }, { ...entry(1, "Scope", 2, "custom:A"), number_label: "1.1." }]
    }
    const s: Spine = { ...createEmptySpine({ name: "x" }), custom_sections: [{ id: "A", heading: "Scope", level: 2, source: "import", blocks: [] }] }
    const numbered = numberSections(placeSections(s, layout))
    expect(numbered.slice(0, 2).map((n) => [n.section_id, n.number, n.title])).toEqual([
      ["fixed:1", "1", "Intro"],
      ["custom:A", "1.1", "Scope"]
    ])
  })

  it("FLF-362: file đánh số đều + mục FlintFlow chèn thêm ⇒ mục chèn nhận số theo thứ tự, anh em đứng sau cùng nhánh dịch số (kể cả mục con)", () => {
    const placed = [
      { section_id: "fixed:1", kind: "fpt" as const, title: "Intro", level: 1, fromLayout: true, typed: true, label: "1" },
      { section_id: "fixed:2.1", kind: "fpt" as const, title: "Actors", level: 2, fromLayout: true, typed: true, label: "1.1" },
      { section_id: "fixed:2.2.1", kind: "fpt" as const, title: "Use Case Diagram", level: 2, fromLayout: false, typed: false },
      { section_id: "custom:B", kind: "custom" as const, title: "Notes", level: 2, fromLayout: true, typed: true, label: "1.2" },
      { section_id: "custom:C", kind: "custom" as const, title: "Detail", level: 3, fromLayout: true, typed: true, label: "1.2.1" },
      { section_id: "custom:D", kind: "custom" as const, title: "Next chapter", level: 1, fromLayout: true, typed: true, label: "2" }
    ]
    expect(numberSections(placed).map((n) => n.number)).toEqual(["1", "1.1", "1.2", "1.3", "1.3.1", "2"])
  })

  it("FLF-362: file đánh số không đều (nhảy số, chữ cái) ⇒ giữ nguyên văn số của file; mục chèn thêm lấy số kế tiếp của anh em đứng trước", () => {
    const placed = [
      { section_id: "fixed:1", kind: "fpt" as const, title: "Intro", level: 1, fromLayout: true, typed: true, label: "1" },
      { section_id: "custom:A", kind: "custom" as const, title: "Scope", level: 2, fromLayout: true, typed: true, label: "1.3" },
      { section_id: "fixed:2.2.1", kind: "fpt" as const, title: "Use Case Diagram", level: 2, fromLayout: false, typed: false },
      { section_id: "custom:B", kind: "custom" as const, title: "Annex", level: 1, fromLayout: true, typed: true, label: "A." },
      { section_id: "fixed:5.5", kind: "fpt" as const, title: "Glossary", level: 2, fromLayout: false, typed: false }
    ]
    expect(numberSections(placed).map((n) => n.number)).toEqual(["1", "1.3", "1.4", "A", ""])
  })
})

describe("numberSections - xoá mục ở file đánh số gõ tay đều", () => {
  const layout: TemplateLayout = {
    language: "vi",
    layout: [
      entry(0, "3 Yêu cầu chức năng", 1, "group:functional"),
      entry(1, "3.1 Tài khoản", 2, "feature:F1"),
      entry(2, "3.2 Thanh toán", 2, "feature:F2"),
      entry(3, "3.2.1 Trả tiền", 3, "function:FN2"),
      entry(4, "3.3 Khám phá", 2, "feature:F3"),
      entry(5, "3.3.1 Tìm kiếm", 3, "function:FN3"),
      entry(6, "3.4 Giỏ hàng", 2, "custom:CART")
    ]
  }
  const fn = (id: string, feature_id: string, name: string): Spine["functions"][number] => ({
    id, screen_id: null, feature_id, order: 0, name, trigger: "", description: "", normal: [], abnormal: [], validations: [], business_rule_ids: [], priority: null
  })
  const withAll = (): Spine => ({
    ...createEmptySpine({ name: "x" }),
    features: [{ id: "F1", name: "Tài khoản", order: 0 }, { id: "F2", name: "Thanh toán", order: 1 }, { id: "F3", name: "Khám phá", order: 2 }],
    functions: [fn("FN2", "F2", "Trả tiền"), fn("FN3", "F3", "Tìm kiếm")],
    custom_sections: [{ id: "CART", heading: "3.4 Giỏ hàng", level: 2, source: "import", blocks: [] }]
  })
  it("placeSections: tính năng / chức năng / mục riêng đã xoá không in, gắn vào mục layout kế tiếp (`droppedBefore`)", () => {
    const s = withAll()
    s.features = s.features.filter((f) => f.id !== "F2")
    s.functions = s.functions.filter((f) => f.feature_id !== "F2")
    const placed = placeSections(s, layout)
    expect(placed.some((p) => p.section_id === "feature:F2" || p.section_id === "function:FN2")).toBe(false)
    expect(placed.find((p) => p.section_id === "feature:F3")?.droppedBefore?.map((d) => [d.section_id, d.label])).toEqual([["feature:F2", "3.2"], ["function:FN2", "3.2.1"]])
    expect(placed.find((p) => p.section_id === "feature:F1")?.droppedBefore).toBeUndefined()
  })

  type Row = Parameters<typeof numberSections>[0][number]
  const row = (section_id: string, label: string, level: number): Row => ({ section_id, kind: "custom", title: section_id, level, fromLayout: true, typed: true, label })

  it("file đánh số đều, xoá 3.2 (kèm 3.2.1) ⇒ 3.3 dồn thành 3.2, mục con và anh em phía sau dồn theo", () => {
    const placed = [
      row("ch1", "1", 1),
      row("ch3", "2", 1),
      row("F1", "2.1", 2),
      { ...row("F3", "2.3", 2), droppedBefore: [row("F2", "2.2", 2), row("FN2", "2.2.1", 3)] },
      row("FN3", "2.3.1", 3),
      row("CART", "2.4", 2)
    ]
    expect(numberSections(placed).map((n) => n.number)).toEqual(["1", "2", "2.1", "2.2", "2.2.1", "2.3"])
  })

  it("file đánh số không đều (nhảy số) ⇒ xoá mục vẫn giữ nguyên văn số của file", () => {
    const placed = [row("ch1", "1", 1), row("F1", "1.1", 2), { ...row("F3", "1.5", 2), droppedBefore: [row("F2", "1.2", 2)] }, row("CART", "1.6", 2)]
    expect(numberSections(placed).map((n) => n.number)).toEqual(["1", "1.1", "1.5", "1.6"])
  })
})

describe("numberSections - phần đánh số La Mã (nợ T14)", () => {
  const placed = (rows: [string, string, number, string][]) =>
    rows.map(([section_id, title, level, label]) => ({ section_id, kind: "fpt" as const, title, level, fromLayout: true, typed: label !== "", label }))

  it("file SRS thật: `I. Record of Changes` + `II. SRS` › chương 1..3 ⇒ II giữ nhãn, chương không bị đẩy sâu (3.1.2 vẫn là 3.1.2)", () => {
    const numbered = numberSections(
      placed([
        ["custom:W", "Software Requirement Specification", 1, "II"],
        ["fixed:1", "Product Overview", 2, "1"],
        ["group:2", "User Requirements", 2, "2"],
        ["fixed:2.1", "Actors", 3, "2.1"],
        ["group:3", "Functional Requirements", 2, "3"],
        ["group:3.1", "System Functional Overview", 3, "3.1"],
        ["fixed:3.1.1", "Screens Flow", 4, "3.1.1"],
        ["fixed:3.1.2", "Screen Descriptions", 4, "3.1.2"],
        ["custom:APP", "Appendix", 1, ""]
      ])
    )
    expect(numbered.map((n) => [n.section_id, n.number, n.renderLevel])).toEqual([
      ["custom:W", "II", 1],
      ["fixed:1", "1", 2],
      ["group:2", "2", 2],
      ["fixed:2.1", "2.1", 3],
      ["group:3", "3", 2],
      ["group:3.1", "3.1", 3],
      ["fixed:3.1.1", "3.1.1", 4],
      ["fixed:3.1.2", "3.1.2", 4],
      ["custom:APP", "", 1] // ra khỏi phần; file gõ số tay nên heading không gõ số giữ không số
    ])
  })

  it("La Mã làm chính số chương (`I.` › `1.1`) ⇒ không phải phần; FLF-362: số in đúng như file (`I`, `II`), không đổi sang 1, 2", () => {
    const numbered = numberSections(
      placed([
        ["fixed:1", "Introduction", 1, "I"],
        ["custom:P", "Purpose", 2, "1.1"],
        ["group:2", "Overall Description", 1, "II"],
        ["fixed:2.1", "Actors", 2, "2.1"]
      ])
    )
    expect(numbered.map((n) => n.number)).toEqual(["I", "1.1", "II", "2.1"])
  })

  it("romanValue", () => {
    expect([romanValue("I"), romanValue("II"), romanValue("IV"), romanValue("IX"), romanValue("XII"), romanValue("2.1")]).toEqual([1, 2, 4, 9, 12, null])
  })
})

describe("buildLayoutSections", () => {
  const build = (s: Spine = spine()) => buildLayoutSections(s, LAYOUT, [], { diagramPng: (id) => `ref:${id}` })

  it("FLF-362 (B6): file không đánh số ⇒ không mục nào có số, dẫn chiếu tính năng trong bảng mô tả màn hình ghi theo tên", () => {
    const plain: TemplateLayout = { ...LAYOUT, layout: LAYOUT.layout.map((l) => ({ ...l, heading_text: l.heading_text.replace(/^[\d.]+\s+/, "") })) }
    const s = spine()
    s.screens = [{ id: "S01", feature_id: "F-4", name: "Đăng ký", description: "Form đăng ký", flow_to: [], is_popup: false } as never]
    const { sections, numbers } = buildLayoutSections(s, plain, [], { diagramPng: (id) => `ref:${id}` })
    expect(sections.every((x) => !x.number)).toBe(true)
    expect(numbers.size).toBe(0)
    const screensTable = sections.find((x) => x.id === "fixed:3.1.2")?.blocks.find((b) => b.type === "table")
    expect(JSON.stringify(screensTable)).toContain('"text":"Chức năng"')
  })

  it("section FPT: nội dung từ Spine, tiêu đề + cấp theo file, heading con dời cấp theo; nhãn cố định tiếng Việt", () => {
    const { sections } = build()
    const fn = sections.find((s) => s.id === "function:FN01")!
    expect(fn).toMatchObject({ heading: "Đăng ký", level: 2 })
    // FLF-361: mục chức năng dựng từ Spine theo khung FPT (4 tiêu đề con), heading con dời cấp theo mục (function cấp 2 ⇒ 3)
    expect(fn.blocks.filter((b) => b.type === "heading")).toEqual(
      ["Kích hoạt chức năng", "Mô tả chức năng", "Bố cục màn hình", "Chi tiết chức năng"].map((text) => ({ type: "heading", level: 3, text }))
    )
    expect(fn.blocks[1]).toMatchObject({ type: "bullet_list", items: [expect.anything(), [{ text: "Thời điểm / tần suất: ", bold: true }, { text: "Học viên bấm Đăng ký." }]] })
    const perf = sections.find((s) => s.id === "fixed:4.2.3")!
    expect(perf.heading).toBe("Hiệu năng")
    expect(perf.blocks[0]).toMatchObject({ type: "table", header: [[{ text: "Yêu cầu" }], [{ text: "Chỉ số" }], [{ text: "Ngưỡng" }], [{ text: "Ưu tiên" }]] })
  })

  it("phần nối (văn xuôi không trích được) gộp vào đầu section chủ, không thành section riêng; group chỉ heading", () => {
    const { sections } = build()
    expect(sections.map((s) => s.id)).not.toContain("custom:CS01")
    const intro = sections.find((s) => s.id === "fixed:1")!
    expect(intro.blocks[0]).toEqual({ type: "paragraph", runs: [{ text: "Tài liệu này mô tả Lumen." }] })
    expect(intro.blocks[1]).toEqual({ type: "paragraph", runs: [{ text: "Lumen là nền tảng học trực tuyến." }] })
    expect(sections.find((s) => s.id === "group:4")).toMatchObject({ heading: "NFR", blocks: [] })
  })

  it("mục riêng render nguyên văn: danh sách gộp, bảng đệm đủ cột; số hiệu + tiêu đề cho phụ lục cờ", () => {
    const { sections, numbers, titles } = build()
    const appendix = sections.find((s) => s.id === "custom:CS02")!
    expect(appendix.heading).toBe("Phụ lục A Biên bản họp")
    expect(appendix.number).toBe("")
    expect(appendix.blocks[0]).toEqual({ type: "bullet_list", items: [[{ text: "Họp 12/09" }], [{ text: "Họp 19/09" }]] })
    expect(appendix.blocks[1]).toMatchObject({ type: "table", rows: [[[{ text: "12/09" }], [{ text: "Kick-off" }], [{ text: "" }]]] })
    expect(numbers.get("fixed:1")).toBe("1")
    expect(titles.get("custom:CS02")).toBe("Phụ lục A Biên bản họp")
  })

  it("section rỗng vẫn có mặt (FE hiện 'chưa có nội dung - chạy step'); partial bỏ section FPT rỗng", () => {
    expect(build().sections.find((s) => s.id === "fixed:5.1")).toMatchObject({ heading: "Quy tắc nghiệp vụ", blocks: [] })
    const partial = buildLayoutSections(spine(), LAYOUT, [], { partial: true, diagramPng: () => undefined })
    expect(partial.sections.map((s) => s.id)).not.toContain("fixed:5.1")
  })

  it("ngôn ngữ en ⇒ nhãn tiếng Anh như mode 2", () => {
    const { sections } = buildLayoutSections(spine(), { ...LAYOUT, language: "en" }, [], { diagramPng: () => undefined })
    expect(sections.find((s) => s.id === "fixed:5.1")?.heading).toBe("Business Rules")
    const fn = sections.find((s) => s.id === "function:FN01")!
    expect(fn.blocks[0]).toEqual({ type: "heading", level: 3, text: "Function trigger" })
    expect(JSON.stringify(fn.blocks)).toContain('"text":"Timing frequency: "')
  })
})

describe("FLF-252 - bảng Non-Screen Functions + chức năng chỉ có ở bảng (SRS WDP301)", () => {
  const fn = (id: string, name: string, feature_id: string, screen_id: string | null, order: number, detailed: boolean): Spine["functions"][number] => ({
    id,
    screen_id,
    feature_id,
    order,
    name,
    trigger: detailed ? "On demand" : "",
    description: `${name} description`,
    normal: detailed ? ["Step 1"] : [],
    abnormal: [],
    validations: [],
    business_rule_ids: [],
    priority: null
  })
  // 3.8 có trong file; "GitHub Integration" / "Dashboard" chỉ là tên ở cột Feature của bảng 3.1.4 / bảng màn
  const wdp = (): Spine => ({
    ...createEmptySpine({ name: "Smell" }),
    features: [
      { id: "F-3.8", name: "Subscription Management", order: 0 },
      { id: "F-01", name: "GitHub Integration", order: 1 },
      { id: "F-02", name: "Dashboard", order: 2 }
    ],
    screens: [
      {
        id: "SCR-19",
        feature_id: "F-3.8",
        name: "Subscription Plans",
        description: "",
        flow_to: [],
        is_popup: false,
        tabs: [],
        primary_function_id: null,
        queue_order: null,
        detail_status: "signed_off"
      },
      { id: "SCR-02", feature_id: "F-02", name: "Dashboard", description: "", flow_to: [], is_popup: false, tabs: [], primary_function_id: null, queue_order: null, detail_status: "placeholder" }
    ],
    functions: [
      fn("FR-3.8.1", "View Pricing Plans", "F-3.8", "SCR-19", 0, true),
      // có mục riêng trong file + ảnh màn hình, nhưng đặc tả không ghi tên màn khớp bảng màn ⇒ không màn trong dữ liệu
      fn("FR-3.8.2", "View Subscription Status", "F-3.8", null, 0, true),
      // dòng của bảng 3.1.4
      fn("FR-08", "Usage Tracking Service", "F-3.8", null, 1, false),
      fn("FR-05", "Publish PR Comment", "F-01", null, 0, false),
      // chức năng không màn thêm sau qua change request, có chi tiết
      fn("FR-99", "Nightly Cleanup Job", "F-3.8", null, 2, true)
    ]
  })
  const layout = (nonScreenTable?: string[]): TemplateLayout => ({
    language: "en",
    layout: [
      entry(0, "3.1.4 Non-Screen Functions", 3, "fixed:3.1.4"),
      entry(1, "3.8 Subscription Management", 2, "feature:F-3.8"),
      entry(2, "3.8.1 View Pricing Plans", 3, "function:FR-3.8.1"),
      entry(3, "3.8.2 View Subscription Status", 3, "function:FR-3.8.2")
    ],
    ...(nonScreenTable ? { nonScreenTable } : {})
  })
  const cells = (row: { text: string }[][]) => row.map((c) => c.map((r) => r.text).join(""))

  it("chức năng chỉ có ở bảng 3.1.4 không thành mục 3.x.y; tính năng chỉ gom chức năng đó / chỉ có màn không thành heading; số mục gốc giữ nguyên", () => {
    const placed = placeSections(wdp(), layout(["FR-08", "FR-05"])).map((p) => p.section_id)
    expect(placed).not.toContain("function:FR-08")
    expect(placed).not.toContain("function:FR-05")
    expect(placed).not.toContain("feature:F-01")
    expect(placed).not.toContain("feature:F-02")
    // chức năng thêm sau có chi tiết ⇒ vẫn chèn, sau các mục của file
    expect(placed).toContain("function:FR-99")
    // trong mục 3.8: hai mục của file giữ thứ tự 1, 2 (trước đây chức năng của bảng chèn vào giữa đẩy số); mục thêm sau là 3
    const numbers = new Map(numberSections(placeSections(wdp(), layout(["FR-08", "FR-05"]))).map((n) => [n.section_id, n.number]))
    const feature = numbers.get("feature:F-3.8")!
    expect(["function:FR-3.8.1", "function:FR-3.8.2", "function:FR-99"].map((id) => numbers.get(id))).toEqual([`${feature}.1`, `${feature}.2`, `${feature}.3`])
  })

  it("bảng 3.1.4 = đúng các dòng bảng của file + chức năng không màn thêm sau; chức năng có mục riêng không vào bảng; cột như mẫu FPT", () => {
    const { sections } = buildLayoutSections(wdp(), layout(["FR-08", "FR-05"]), [], { diagramPng: () => undefined })
    const table = sections.find((s) => s.id === "fixed:3.1.4")!.blocks[0] as { header: { text: string }[][]; rows: { text: string }[][][] }
    expect(cells(table.header)).toEqual(["#", "Feature", "System Function", "Description"])
    expect(table.rows.map(cells)).toEqual([
      ["1", "Subscription Management", "Usage Tracking Service", "Usage Tracking Service description"],
      ["2", "GitHub Integration", "Publish PR Comment", "Publish PR Comment description"],
      ["3", "Subscription Management", "Nightly Cleanup Job", "Nightly Cleanup Job description"]
    ])
  })

  it("tài liệu nhập trước khi có danh sách bảng 3.1.4 ⇒ bản in giữ cách cũ", () => {
    const placed = placeSections(wdp(), layout()).map((p) => p.section_id)
    expect(placed).toContain("function:FR-08")
    const { sections } = buildLayoutSections(wdp(), layout(), [], { diagramPng: () => undefined })
    const table = sections.find((s) => s.id === "fixed:3.1.4")!.blocks[0] as { header: { text: string }[][] }
    expect(cells(table.header)).toEqual(["Name", "Trigger", "Description"])
  })
})

describe("FLF-252 - mục chức năng in theo file gốc", () => {
  const original = (s: Spine) => ({
    section_id: "function:FN01",
    source_hash: functionSourceHash(s.functions[0]),
    blocks: [
      { kind: "paragraph" as const, text: "Function Trigger", rows: null, image_ref: null },
      { kind: "list_item" as const, text: "Navigation path: Trang chủ → Đăng ký", rows: null, image_ref: null },
      { kind: "paragraph" as const, text: "Screen layout:", rows: null, image_ref: null },
      { kind: "image" as const, text: "", rows: null, image_ref: "word/media/image5.png" },
      { kind: "paragraph" as const, text: "Normal Case", rows: null, image_ref: null },
      { kind: "list_item" as const, text: "Học viên đăng ký thành công.", rows: null, image_ref: null }
    ]
  })
  // phần nối của mục chức năng (văn xuôi I-4 giữ nguyên văn) — đã có sẵn trong nguyên văn
  const withContinuation = (s: Spine): Spine => ({
    ...s,
    custom_sections: [...s.custom_sections, { id: "CS09", heading: "", level: 3, source: "import", blocks: [{ kind: "paragraph", text: "Screen layout:", rows: null, image_ref: null }] }]
  })
  const template = (s: Spine): TemplateLayout => ({
    ...LAYOUT,
    layout: [...LAYOUT.layout.slice(0, 5), entry(5, "", 3, "custom:CS09"), ...LAYOUT.layout.slice(5).map((e) => ({ ...e, order: e.order + 1 }))],
    functionOriginals: [original(s)]
  })
  const text = (blocks: readonly unknown[]) => JSON.stringify(blocks)

  it("chức năng chưa bị sửa ⇒ mục in đúng nguyên văn file (nhãn, gạch đầu dòng, ảnh, đúng thứ tự); phần nối không gộp lần nữa", () => {
    const s = withContinuation(spine())
    const { sections } = buildLayoutSections(s, template(s), [], { diagramPng: (id) => `ref:${id}` })
    const fn = sections.find((x) => x.id === "function:FN01")!
    expect(fn.blocks).toEqual([
      { type: "paragraph", runs: [{ text: "Function Trigger" }] },
      { type: "bullet_list", items: [[{ text: "Navigation path: Trang chủ → Đăng ký" }]] },
      { type: "paragraph", runs: [{ text: "Screen layout:" }] },
      { type: "image", png: "ref:media:word/media/image5.png" },
      { type: "paragraph", runs: [{ text: "Normal Case" }] },
      { type: "bullet_list", items: [[{ text: "Học viên đăng ký thành công." }]] }
    ])
    // khung dựng từ Spine không in kèm
    expect(text(fn.blocks)).not.toContain("Kích hoạt")
  })

  it("change request đã sửa chức năng (dấu nội dung lệch) ⇒ mục in từ Spine như cũ, có cả phần nối", () => {
    const s = withContinuation(spine())
    const tpl = template(s)
    const edited: Spine = { ...s, functions: [{ ...s.functions[0], trigger: "Học viên bấm Tạo tài khoản." }] }
    const { sections } = buildLayoutSections(edited, tpl, [], { diagramPng: (id) => `ref:${id}` })
    const fn = sections.find((x) => x.id === "function:FN01")!
    expect(text(fn.blocks)).toContain("Học viên bấm Tạo tài khoản.")
    expect(text(fn.blocks)).not.toContain("Function Trigger")
    expect(fn.blocks[0]).toEqual({ type: "paragraph", runs: [{ text: "Screen layout:" }] })
  })

  it("FLF-373: SRS có sẵn ⇒ câu có ký hiệu wireframe `{ … }` / `[ … ]` của file giữ nguyên; đoạn trọn trong ngoặc vẫn bỏ", () => {
    const s = withContinuation(spine())
    const INTERFACE = 'Interface: Student List screen: "{ Search" text, ""Search by name or email " | [ Search ] }" text, "{ Status filter" text, "^All statuses ^ }" text, Show inactive students checkbox'
    const base = original(s)
    const withInterface = { ...base, blocks: [...base.blocks, { kind: "list_item" as const, text: INTERFACE, rows: null, image_ref: null }, { kind: "paragraph" as const, text: "[Describe the alternative flows of the function.]", rows: null, image_ref: null }] }
    const tpl: TemplateLayout = { ...template(s), functionOriginals: [withInterface] }

    const kept = text(buildLayoutSections(s, { ...tpl, existingSrs: true }, [], { diagramPng: (id) => `ref:${id}` }).sections.find((x) => x.id === "function:FN01")!.blocks)
    expect(kept).toContain(JSON.stringify(INTERFACE).slice(1, -1))
    expect(kept).not.toContain("Describe the alternative flows")

    // dự án theo mẫu (không phải SRS có sẵn) ⇒ luật FLF-364 như cũ: đoạn ngoặc trong câu là hướng dẫn
    const stripped = text(buildLayoutSections(s, tpl, [], { diagramPng: (id) => `ref:${id}` }).sections.find((x) => x.id === "function:FN01")!.blocks)
    expect(stripped).not.toContain("[ Search ]")
  })
})

describe("mẫu IEEE - nhiều heading cùng một section FPT (Reliability + Availability ⇒ 4.2.2)", () => {
  const nfr = (id: string, statement: string): Spine["nfrs"][number] => ({ id, category: "reliability", kind: "descriptive", statement, priority: null })
  const ieee = (): Spine => ({
    ...createEmptySpine({ name: "Lumen" }),
    nfrs: [nfr("NFR-01", "Uptime 99.5% per month"), nfr("NFR-02", "Available 24/7"), nfr("NFR-03", "Added later by a change request")],
    custom_sections: [
      { id: "CS01", heading: "3.5.2 Availability", level: 2, source: "import", blocks: [{ kind: "paragraph", text: "See the vendor SLA.", rows: null, image_ref: null }] }
    ]
  })
  const layout = (slices: TemplateLayout["sectionSlices"]): TemplateLayout => ({
    language: "en",
    layout: [entry(0, "3.5 Software System Attributes", 1, "group:4.2"), entry(1, "3.5.1 Reliability", 2, "fixed:4.2.2"), entry(2, "3.5.2 Availability", 2, "custom:CS01")],
    ...(slices ? { sectionSlices: slices } : {})
  })
  const text = (blocks: unknown[]) => JSON.stringify(blocks)

  it("phần tử trích từ heading lặp in dưới heading đó; lần đầu của section in phần còn lại (kể cả phần tử thêm sau)", () => {
    const { sections } = buildLayoutSections(ieee(), layout([{ custom_id: "CS01", section_id: "fixed:4.2.2", items: ["nfrs:NFR-02"] }]), [], { diagramPng: () => undefined })
    const reliability = sections.find((x) => x.id === "fixed:4.2.2")!
    const availability = sections.find((x) => x.id === "custom:CS01")!
    expect(text(reliability.blocks)).toContain("Uptime 99.5% per month")
    expect(text(reliability.blocks)).toContain("Added later by a change request")
    expect(text(reliability.blocks)).not.toContain("Available 24/7")
    // Spine trước, nguyên văn không trích được sau
    expect(text(availability.blocks)).toContain("Available 24/7")
    expect(text(availability.blocks).indexOf("Available 24/7")).toBeLessThan(text(availability.blocks).indexOf("See the vendor SLA."))
  })

  it("đổi mẫu chia theo từng phần tử: đoạn nguyên văn của mục chính còn chứa phần tử đã chia ⇒ mục dựng từ Spine, không in lặp", () => {
    const sp: Spine = {
      ...ieee(),
      custom_sections: [
        ...ieee().custom_sections,
        { id: "CS-REL", heading: "", level: 3, source: "import", blocks: [{ kind: "table", text: "", rows: [["Yêu cầu"], ["Uptime 99.5% per month"], ["Available 24/7"]], image_ref: null }] }
      ]
    }
    const original: SectionSegments = { section_id: "fixed:4.2.2", parts: [{ kind: "original", custom_id: "CS-REL", diagrams: [], mentions: [] }], known: [] }
    const asSpinePart: SectionSegments = {
      section_id: "fixed:4.2.2",
      parts: [{ kind: "spine", items: ["nfrs:NFR-01", "nfrs:NFR-02"], source_hash: "h", blocks: [{ kind: "table", text: "", rows: [["Yêu cầu"], ["Uptime 99.5% per month"], ["Available 24/7"]], image_ref: null }], mentions: [] }],
      known: []
    }
    for (const record of [original, asSpinePart]) {
      const template = { ...layout([{ custom_id: "CS01", section_id: "fixed:4.2.2", items: ["nfrs:NFR-02"] }]), sectionSegments: [record] }
      const { sections } = buildLayoutSections(sp, template, [], { diagramPng: () => undefined })
      expect(text(sections.find((x) => x.id === "fixed:4.2.2")!.blocks)).toContain("Uptime 99.5% per month")
      expect(text(sections.find((x) => x.id === "fixed:4.2.2")!.blocks)).not.toContain("Available 24/7")
      expect(text(sections.find((x) => x.id === "custom:CS01")!.blocks)).toContain("Available 24/7")
    }
  })

  it("phần tử đã xoá ⇒ heading lặp chỉ còn nguyên văn; import cũ chưa có slice ⇒ như trước (dồn lên lần đầu)", () => {
    const deleted = { ...ieee(), nfrs: ieee().nfrs.filter((n) => n.id !== "NFR-02") }
    const after = buildLayoutSections(deleted, layout([{ custom_id: "CS01", section_id: "fixed:4.2.2", items: ["nfrs:NFR-02"] }]), [], { diagramPng: () => undefined })
    expect(after.sections.find((x) => x.id === "custom:CS01")!.blocks).toEqual([{ type: "paragraph", runs: [{ text: "See the vendor SLA." }] }])
    const legacy = buildLayoutSections(ieee(), layout(undefined), [], { diagramPng: () => undefined })
    expect(text(legacy.sections.find((x) => x.id === "fixed:4.2.2")!.blocks)).toContain("Available 24/7")
  })
})

describe("customBlocks", () => {
  it("bỏ đoạn rỗng, bảng rỗng; ảnh chưa đọc được (V5) ⇒ dòng chú thích nghiêng", () => {
    expect(
      customBlocks([
        { kind: "paragraph", text: "  ", rows: null, image_ref: null },
        { kind: "table", text: "", rows: [["", ""]], image_ref: null },
        { kind: "image", text: "Sơ đồ use case", rows: null, image_ref: null }
      ])
    ).toEqual([{ type: "paragraph", runs: [{ text: "[Image: Sơ đồ use case]", italic: true }] }])
  })

  it("phase 5 (T3): ảnh có image_ref + ảnh tải được ⇒ khối ảnh thật (kèm chú thích); tải không được ⇒ dòng chú thích", () => {
    const png = (ref: string) => (ref === "word/media/a.png" ? "QUJD" : undefined)
    expect(
      customBlocks(
        [
          { kind: "image", text: "Hình 1", rows: null, image_ref: "word/media/a.png" },
          { kind: "image", text: "", rows: null, image_ref: "word/media/b.png" },
          { kind: "image", text: "", rows: null, image_ref: "word/media/a.png" }
        ],
        png
      )
    ).toEqual([
      { type: "image", png: "QUJD", caption: "Hình 1" },
      { type: "paragraph", runs: [{ text: "[Image]", italic: true }] },
      { type: "image", png: "QUJD" }
    ])
  })
})

describe("phần nhỏ slot:* của mẫu khách (FLF-278 trên FLF-335/336)", () => {
  it("fixed source Scope owns goals, Business Rules owns all tiers, and Messages retains its source columns", () => {
    const s = spine()
    s.project.goals = ["Increase club participation"]
    s.project.release_scope.in = ["Club registration"]
    s.business_rules = [
      { id: "BR-H", tier: "high", statement: "Only enrolled students may join", source_validation_ids: [] },
      { id: "BR-D", tier: "detail", statement: "An application needs approval", source_validation_ids: [] }
    ]
    s.messages = [
      { id: "M1", code: "APPROVED", text: "Your application was approved", function_ids: [], type: "success", context: "After a club approves the application" },
      // Spine cũ không có loại / ngữ cảnh ⇒ ô trống
      { id: "M2", code: "PENDING", text: "Your application is waiting for review", function_ids: [] }
    ]
    const layout = [entry(0, "1 Introduction", 1, "fixed:1"), entry(1, "1.2 Scope", 2, "custom:OLD-SCOPE"),
      entry(2, "5.1 Business Rules", 2, "custom:OLD-RULES"), entry(3, "5.2 Messages", 2, "fixed:5.2")]
    const { sections } = buildLayoutSections(s, { language: "en", fixedTemplate: true, layout }, [], { diagramPng: () => undefined })
    expect(JSON.stringify(sections[0].blocks)).not.toContain("Increase club participation")
    expect(JSON.stringify(sections[0].blocks)).not.toContain("Only enrolled students")
    expect(JSON.stringify(sections[1].blocks)).toContain("Increase club participation")
    expect(sections[2].blocks).toEqual([{ type: "table", header: [[{ text: "ID" }], [{ text: "Rule" }]], rows: [
      [[{ text: "BR-H" }], [{ text: "Only enrolled students may join" }]],
      [[{ text: "BR-D" }], [{ text: "An application needs approval" }]]
    ] }])
    // P07: cột Type / Context lấy từ Spine
    expect(sections[3].blocks).toEqual([{ type: "table", header: [[{ text: "Code" }], [{ text: "Type" }], [{ text: "Context" }], [{ text: "Content" }]], rows: [
      [[{ text: "APPROVED" }], [{ text: "Success" }], [{ text: "After a club approves the application" }], [{ text: "Your application was approved" }]],
      [[{ text: "PENDING" }], [{ text: "" }], [{ text: "" }], [{ text: "Your application is waiting for review" }]]
    ] }])
    const withSeparateGoals = buildLayoutSections(s, { language: "en", fixedTemplate: true, layout: [...layout, entry(4, "Goals", 2, "slot:goals")] }, [], { diagramPng: () => undefined })
    expect(JSON.stringify(withSeparateGoals.sections.find((x) => x.id === "slot:scope")!.blocks)).not.toContain("Increase club participation")
    // Đổi mẫu: BA chọn "Không in ra" cho mục Mục tiêu ⇒ Phạm vi không in ngầm mục tiêu
    const suppressed = buildLayoutSections(s, { language: "en", fixedTemplate: true, layout, printSuppressed: ["slot:goals"] }, [], { diagramPng: () => undefined })
    expect(JSON.stringify(suppressed.sections.find((x) => x.id === "slot:scope")!.blocks)).not.toContain("Increase club participation")
    s.messages = []
    const empty = buildLayoutSections(s, { language: "en", fixedTemplate: true, layout }, [], { diagramPng: () => undefined })
    expect(empty.sections.find((x) => x.id === "slot:messages")!.blocks).toEqual([])
  })

  it("29148: câu yêu cầu và ràng buộc chỉ in khi khung có ô riêng của 29148; khung khác in như cũ", () => {
    const s = spine()
    s.functions[0].statements = [{ id: `${s.functions[0].id}-S1`, text: "The system shall verify the credentials." }]
    s.constraints = [{ id: "CON-01", kind: "design", statement: "Runs in a web browser." }]
    const base = [entry(0, "3 Functional requirements", 1, "slot:functional_requirements")]
    const text = (layout: ReturnType<typeof entry>[], id: string, language = "en") => {
      const { sections } = buildLayoutSections(s, { language, fixedTemplate: true, layout }, [], { diagramPng: () => undefined })
      return JSON.stringify(sections.find((x) => x.id === id)?.blocks ?? "absent")
    }
    const ieee = [...base, entry(1, "6 Design constraints", 1, "slot:constraints")]
    expect(text(ieee, "slot:functional_requirements")).toContain("The system shall verify the credentials.")
    expect(text(ieee, "slot:constraints")).toContain("Runs in a web browser.")
    expect(text(ieee, "slot:functional_requirements", "vi")).toContain("Câu yêu cầu")
    // khung không có ô chỉ-29148: không in câu yêu cầu; slot:constraints vắng ⇒ không in
    expect(text(base, "slot:functional_requirements")).not.toContain("The system shall verify")
    expect(text(base, "slot:constraints")).toBe(JSON.stringify("absent"))
  })

  describe("29148 §9.6: nhóm yêu cầu lúc in theo project.org_groups", () => {
    const grouped = (kind: "feature" | "user_class" | "mode" | "stimulus" | undefined, layoutExtra: ReturnType<typeof entry>[] = [entry(2, "3.2 Design constraints", 2, "slot:constraints")], language = "en") => {
      const s = spine()
      const base = s.functions[0]
      s.functions = ["FN01", "FN02", "FN03", "FN04"].map((id, i) => ({ ...base, id, order: i, name: `Fn ${id}`, statements: id === "FN03" ? [{ id: "FN03-S1", text: "The system shall alert the operator." }] : undefined }))
      if (kind) s.project.req_organization = kind
      if (kind && kind !== "feature") {
        s.project.org_groups = [
          { key: "G1", label: "Lecturer", function_ids: ["FN01", "FN02"] },
          { key: "G2", label: "Training Office", function_ids: ["FN03", "FN01"] }
        ]
      }
      const before = s.functions.map((fn) => fn.feature_id)
      const layout = [entry(0, "3 Requirements", 1, "group:req"), entry(1, "3.1 Functional requirements", 2, "slot:functional_requirements"), ...layoutExtra]
      const built = buildLayoutSections(s, { language, fixedTemplate: true, layout }, [], { diagramPng: () => undefined })
      expect(s.functions.map((fn) => fn.feature_id)).toEqual(before)
      return built
    }
    // Mẫu bắt buộc: heading con trong thân thành dòng đậm (chỉ heading của mẫu vào mục lục); số vẫn nằm trong chữ
    const headings = (blocks: Block[]) =>
      blocks.flatMap((b) => (b.type === "heading" ? [b.text] : b.type === "paragraph" && b.runs.length === 1 && b.runs[0].bold ? [b.runs[0].text] : []))
    const functionTables = (blocks: Block[]) =>
      blocks
        .filter((b): b is Extract<Block, { type: "table" }> => b.type === "table" && b.header[0][0].text === "ID" && b.header[1][0].text === "Requirement")
        .map((t) => t.rows.map((r) => r[0][0].text))

    for (const kind of ["user_class", "mode", "stimulus"] as const) {
      it(`${kind}: mỗi nhóm một mục con đánh số tiếp, chức năng chưa vào nhóm nào ở nhóm "Other" cuối, không in lặp`, () => {
        const { sections, numbers } = grouped(kind)
        const fr = sections.find((x) => x.id === "slot:functional_requirements")!
        expect(numbers.get("slot:functional_requirements")).toBe("3.1")
        expect(headings(fr.blocks)).toEqual(["3.1.1 Lecturer", "3.1.2 Training Office", "3.1.3 Other"])
        expect(functionTables(fr.blocks)).toEqual([["FN01", "FN02"], ["FN03"], ["FN04"]])
        // câu yêu cầu đi theo nhóm của chức năng; mục sau (3.2) giữ số của nó
        const tablesAfterTraining = JSON.stringify(fr.blocks.slice(fr.blocks.findIndex((b) => (b.type === "heading" && b.text === "3.1.2 Training Office") || (b.type === "paragraph" && b.runs[0]?.text === "3.1.2 Training Office"))))
        expect(tablesAfterTraining).toContain("The system shall alert the operator.")
        expect(JSON.stringify(fr.blocks.slice(0, fr.blocks.findIndex((b) => (b.type === "heading" && b.text === "3.1.2 Training Office") || (b.type === "paragraph" && b.runs[0]?.text === "3.1.2 Training Office"))))).not.toContain("alert the operator")
        expect(numbers.get("slot:constraints")).toBe("3.2")
      })
    }

    it("khung không phải mẫu bắt buộc: nhóm là heading thật cấp dưới mục chức năng", () => {
      const s = spine()
      s.project.req_organization = "mode"
      s.project.org_groups = [{ key: "G1", label: "Online", function_ids: ["FN01"] }]
      const layout = [entry(0, "3 Requirements", 1, "group:req"), entry(1, "3.1 Functional requirements", 2, "slot:functional_requirements"), entry(2, "3.2 Design constraints", 2, "slot:constraints")]
      const fr = buildLayoutSections(s, { language: "en", layout }, [], { diagramPng: () => undefined }).sections.find((x) => x.id === "slot:functional_requirements")!
      expect(fr.blocks.find((b) => b.type === "heading")).toEqual({ type: "heading", level: fr.level + 1, text: "3.1.1 Online" })
    })

    it("tiếng Việt: nhóm cuối là Khác", () => {
      const { sections } = grouped("user_class", undefined, "vi")
      expect(headings(sections.find((x) => x.id === "slot:functional_requirements")!.blocks).slice(-1)[0]).toBe("3.1.3 Khác")
    })

    it("feature hoặc chưa chọn: một bảng phẳng như cũ, không heading con", () => {
      for (const kind of ["feature", undefined] as const) {
        const { sections } = grouped(kind)
        const fr = sections.find((x) => x.id === "slot:functional_requirements")!
        expect(headings(fr.blocks)).toEqual([])
        expect(functionTables(fr.blocks)).toEqual([["FN01", "FN02", "FN03", "FN04"]])
      }
    })

    it("khung không phải 29148 (không có ô chỉ-29148): bỏ qua nhóm, in phẳng", () => {
      const { sections } = grouped("user_class", [])
      const fr = sections.find((x) => x.id === "slot:functional_requirements")!
      expect(headings(fr.blocks)).toEqual([])
      expect(functionTables(fr.blocks)).toEqual([["FN01", "FN02", "FN03", "FN04"]])
    })

    it("nhóm toàn id không còn trong Spine: in phẳng; mọi chức năng đã có nhóm: không có nhóm Other", () => {
      const s = spine()
      s.project.req_organization = "mode"
      s.project.org_groups = [{ key: "G1", label: "Online", function_ids: ["FN99"] }]
      const layout = [entry(0, "3 Requirements", 1, "group:req"), entry(1, "3.1 Functional requirements", 2, "slot:functional_requirements"), entry(2, "3.2 Design constraints", 2, "slot:constraints")]
      const run = () => buildLayoutSections(s, { language: "en", fixedTemplate: true, layout }, [], { diagramPng: () => undefined }).sections.find((x) => x.id === "slot:functional_requirements")!.blocks
      expect(headings(run())).toEqual([])
      s.project.org_groups = [{ key: "G1", label: "Online", function_ids: ["FN01", "FN99"] }]
      expect(headings(run())).toEqual(["3.1.1 Online"])
    })
  })

  it("real FU template projects populated data into source Purpose, Scope and FR table", async () => {
    const { blocks } = await parseDocument(await readFile(new URL("../../../fixtures/fixed-template-fu-it-srs-01.docx", import.meta.url)))
    const profile = matchProfile(blocks)
    const sectionMap = assignBlockSections(blocks, profile.heading_map)
    const built = buildLayout(blocks.map((b) => ({ ...b, section_id: sectionMap.get(b.block_id) ?? null })), new Map(profile.heading_map.map((h) => [h.block_id, h.section_id])))
    const s = spine()
    s.project.release_scope = { in: ["Manage clubs"], out: ["Process payments"] }
    s.custom_sections = built.customSections
    const repaired = repairFixedTemplateLayout(built.layout, profile.heading_map.map((h) => ({ ...h, level: blocks.find((b) => b.block_id === h.block_id)!.level! })))
    expect(repaired.filter((e) => e.heading_text.trim()).map((e) => e.heading_text)).toEqual(profile.heading_map.map((h) => h.heading_text))
    const { sections } = buildLayoutSections(s, { layout: repaired, language: "en", fixedTemplate: true }, [], { diagramPng: () => undefined })
    const purpose = sections.find((x) => /\bPurpose\b/.test(x.heading))!
    const scope = sections.find((x) => /\bScope\b/.test(x.heading))!
    expect(JSON.stringify(purpose.blocks)).toContain(s.project.vision)
    expect(JSON.stringify(scope.blocks)).toContain("Manage clubs")
    expect(JSON.stringify(scope.blocks)).toContain("Process payments")
    const intro = sections.find((x) => /Introduction/.test(x.heading))!
    expect(JSON.stringify(intro.blocks)).not.toContain(s.project.vision)
    expect(JSON.stringify(intro.blocks)).not.toContain("Manage clubs")
    const functional = sections.find((x) => /Functional Requirements/.test(x.heading))!
    expect(functional.blocks[0]).toMatchObject({ type: "table", header: [[{ text: "ID" }], [{ text: "Requirement" }], [{ text: "Priority" }]] })
    expect(JSON.stringify(functional.blocks)).toContain(s.functions[0].name)
    expect(sections.flatMap((x) => x.blocks).some((b) => b.type === "heading")).toBe(false)
    expect(sections.some((x) => x.id === "function:FN01")).toBe(false)
    expect(JSON.stringify(purpose.blocks)).not.toContain("[Describe")
  })

  it("retains dependency prose when a cached custom assumptions heading is rebound", () => {
    const s = spine()
    s.assumptions = [{ id: "A01", statement: "Staff have accounts", status: "confirmed" } as Spine["assumptions"][number]]
    s.custom_sections = [{ id: "DEP", heading: "2.5 Assumptions and Dependencies", level: 2, source: "import", blocks: [
      { kind: "paragraph", text: "Depends on university identity service", rows: null, image_ref: null },
      { kind: "paragraph", text: "[Describe assumptions and dependencies]", rows: null, image_ref: null }
    ] }]
    const repaired = repairFixedTemplateLayout([entry(0, "2.5 Assumptions and Dependencies", 2, "custom:DEP")], [
      { block_id: "B1", heading_text: "2.5 Assumptions and Dependencies", level: 2, section_id: "fixed:5.4" }
    ])
    const { sections } = buildLayoutSections(s, { language: "en", fixedTemplate: true, layout: repaired }, [], { diagramPng: () => undefined })
    expect(JSON.stringify(sections[0].blocks)).toContain("Staff have accounts")
    expect(JSON.stringify(sections[0].blocks)).toContain("Depends on university identity service")
    expect(JSON.stringify(sections[0].blocks)).not.toContain("[Describe")
  })

  it("source repair preserves repeated headings and attaches continuations to the original owner", () => {
    const repaired = repairFixedTemplateLayout([
      entry(0, "1 Introduction", 1, "fixed:1"), entry(1, "", 2, "custom:BODY"), entry(2, "2 Introduction", 1, "fixed:1")
    ], [
      { block_id: "B1", heading_text: "1 Introduction", level: 1, section_id: "fixed:1" },
      { block_id: "B2", heading_text: "1.1 Purpose", level: 2, section_id: "fixed:1" },
      { block_id: "B3", heading_text: "2 Introduction", level: 1, section_id: "fixed:1" }
    ])
    expect(repaired.map((x) => [x.heading_text, x.section_id, x.level])).toEqual([
      ["1 Introduction", "fixed:1", 1], ["", "custom:BODY", 2], ["1.1 Purpose", "slot:vision", 2], ["2 Introduction", "group:source:B3", 1]
    ])
  })

  const slotLayout: TemplateLayout = {
    language: "en",
    fixedTemplate: true,
    layout: [entry(0, "1 Introduction", 1, "group:intro"), entry(1, "1.1 Purpose", 2, "slot:vision"), entry(2, "1.2 Product Scope", 2, "slot:scope"), entry(3, "2 Actors", 1, "fixed:2.1")]
  }
  const withScope = (): Spine => {
    const s = spine()
    s.project.release_scope = { in: ["Online courses"], out: ["Payments"] }
    return s
  }

  it("heading nhận đúng một phần dữ liệu; mục FPT cha không bị chèn lại", () => {
    const ids = placeSections(withScope(), { ...slotLayout, fixedTemplate: false }).map((p) => p.section_id)
    expect(ids).toContain("slot:vision")
    expect(ids).not.toContain("fixed:1")
    const { sections } = buildLayoutSections(withScope(), slotLayout, [], { diagramPng: () => undefined })
    const purpose = sections.find((s) => s.id === "slot:vision")!
    expect(purpose.heading).toBe("Purpose")
    expect(JSON.stringify(purpose.blocks)).toContain("Lumen là nền tảng học trực tuyến.")
    const scope = sections.find((s) => s.id === "slot:scope")!
    const text = JSON.stringify(scope.blocks)
    expect(text).toContain("Online courses")
    expect(text).toContain("Payments")
    expect(scope.blocks.some((b) => b.type === "heading")).toBe(false)
    // Mẫu bắt buộc: nhãn là dòng thường, không phải đoạn đậm giống heading
    expect(scope.blocks).toContainEqual({ type: "paragraph", runs: [{ text: "In Scope:" }] })
  })

  it("repairs cached child bindings, preserves repeated and empty source headings, and reports absent data", () => {
    const s = withScope()
    s.project.goals = ["Increase access"]
    s.custom_sections.push({ id: "NEW", heading: "New appendix", level: 1, source: "import", blocks: [] })
    const template: TemplateLayout = { language: "en", fixedTemplate: true, layout: [
      entry(0, "1 Introduction", 1, "fixed:1"),
      entry(1, "1.1 Purpose", 2, "custom:OLD"),
      entry(2, "1.2 Scope", 2, "fixed:1"),
      entry(3, "2 Actors", 1, "fixed:2.1"),
      entry(4, "3 Additional Actors", 1, "fixed:2.1"),
      entry(5, "4 Notes", 1, "custom:MISSING")
    ] }
    const { sections, omittedSectionIds } = buildLayoutSections(s, template, [], { partial: true, diagramPng: () => undefined })
    expect(sections.map((x) => x.heading)).toEqual(["Introduction", "Purpose", "Scope", "Actors", "Additional Actors", "Notes"])
    expect(JSON.stringify(sections[0].blocks)).not.toContain(s.project.vision)
    expect(JSON.stringify(sections[0].blocks)).not.toContain("Online courses")
    expect(JSON.stringify(sections[1].blocks)).toContain(s.project.vision)
    expect(JSON.stringify(sections[2].blocks)).toContain("Online courses")
    expect(sections.flatMap((x) => x.blocks).some((b) => b.type === "heading")).toBe(false)
    expect(sections[4].blocks).toEqual([])
    expect(omittedSectionIds).toContain("function:FN01")
    expect(omittedSectionIds).toContain("custom:NEW")
  })
})

describe("FLF-468 (E2E-1) - mục CR thêm ở mẫu cố định giữ heading con", () => {
  const spineWithNew = (): Spine => {
    const s = spine()
    s.functions.push({ ...s.functions[0], id: "FN02", order: 1, name: "Quên mật khẩu" })
    return s
  }
  const sub = (section_id: string) => ({
    section_id,
    source_hash: "x",
    blocks: [
      { kind: "heading" as const, text: "Function trigger", level: 1 },
      { kind: "paragraph" as const, text: "Học viên bấm Quên mật khẩu.", rows: null, image_ref: null }
    ]
  })
  const fixed: TemplateLayout = { ...LAYOUT, fixedTemplate: true }

  it("mục chức năng mới (không có slot) giữ heading con; mục có slot của mẫu vẫn thành đoạn đậm", () => {
    const s = spineWithNew()
    const fn01 = { ...sub("function:FN01"), source_hash: functionSourceHash(s.functions[0]) }
    const fn02 = { ...sub("function:FN02"), source_hash: functionSourceHash(s.functions[1]) }
    const { sections } = buildLayoutSections(s, { ...fixed, functionOriginals: [fn01, fn02] }, [], { diagramPng: () => undefined })
    const heads = (id: string) => sections.find((x) => x.id === id)!.blocks.filter((b) => b.type === "heading")
    expect(heads("function:FN02")).toEqual([{ type: "heading", level: 3, text: "Function trigger" }])
    expect(heads("function:FN01")).toEqual([])
    expect(JSON.stringify(sections.find((x) => x.id === "function:FN01")!.blocks)).toContain('"bold":true')
  })

  it("mẫu không có mục lặp ⇒ không đổi: heading con vẫn thành đoạn đậm", () => {
    const s = spineWithNew()
    const layout = [entry(0, "1 Giới thiệu", 1, "fixed:1")]
    const { sections } = buildLayoutSections(s, { language: "vi", fixedTemplate: true, layout, functionOriginals: [{ ...sub("function:FN02"), source_hash: functionSourceHash(s.functions[1]) }] }, [], { diagramPng: () => undefined })
    expect(sections.flatMap((x) => x.blocks).some((b) => b.type === "heading")).toBe(false)
  })
})

describe("FLF-468 (E2E-1) - chức năng / tính năng CR thêm ở mẫu cố định theo khuôn của file", () => {
  const withNew = (): Spine => {
    const s = spine()
    s.functions[0] = { ...s.functions[0], trigger: "Học viên mở màn Đăng ký.", description: "Hệ thống tạo tài khoản.", normal: ["Nhập email."], validations: [{ id: "V1", kind: "required", statement: "Email không được trống." }] as never }
    s.features.push({ id: "F-9", name: "Xác thực", order: 1 })
    s.functions.push(
      { ...s.functions[0], id: "FN02", order: 1, name: "Quên mật khẩu", trigger: "Người dùng bấm Quên mật khẩu.", description: "Gửi liên kết đặt lại.", normal: ["Nhập email."], validations: [{ id: "V2", kind: "business", statement: "Liên kết hết hạn sau 30 phút." }] as never },
      { ...s.functions[0], id: "FN03", feature_id: "F-9", order: 0, name: "Đổi mật khẩu", trigger: "Người dùng bấm Đổi.", description: "Cập nhật mật khẩu.", normal: ["Nhập mật khẩu mới."], validations: [{ id: "V3", kind: "business", statement: "Tối thiểu 8 ký tự." }] as never }
    )
    return s
  }
  const para = (text: string) => ({ kind: "paragraph" as const, text, rows: null, image_ref: null, tags: undefined as never })
  const tagged = (s: Spine): TemplateLayout => {
    const fn = s.functions[0]
    const values = { trigger: [fn.trigger], description: [fn.description], normal: fn.normal, abnormal: [], validations: [fn.validations[0].statement], business_rule_ids: [] }
    const blocks = [
      { ...para("Kích hoạt: Học viên mở màn Đăng ký."), tags: [{ field: "trigger" as const, index: 0 }] },
      { ...para("Mô tả: Hệ thống tạo tài khoản."), tags: [{ field: "description" as const, index: 0 }] },
      para("Luồng chính:"),
      { kind: "list_item" as const, text: "Nhập email.", rows: null, image_ref: null, tags: [{ field: "normal" as const, index: 0 }] },
      { ...para("Email không được trống."), tags: [{ field: "validations" as const, index: 0 }] }
    ]
    return { ...LAYOUT, fixedTemplate: true, functionOriginals: [{ section_id: "function:FN01", source_hash: functionSourceHash(fn), blocks, field_values: values }] }
  }
  const find = (sections: { id: string; blocks: unknown[] }[], id: string) => JSON.stringify(sections.find((x) => x.id === id)!.blocks)

  it("chức năng mới cùng tính năng với chức năng của file ⇒ nhãn và kiểu khối của file, không thẻ thô, không khuôn cũ", () => {
    const s = withNew()
    const { sections } = buildLayoutSections(s, tagged(s), [], { diagramPng: () => undefined })
    const json = find(sections, "function:FN02")
    expect(json).toContain("Kích hoạt: Người dùng bấm Quên mật khẩu.")
    expect(json).toContain("Mô tả: Gửi liên kết đặt lại.")
    expect(json).toContain("Luồng chính:")
    expect(json).toContain("Liên kết hết hạn sau 30 phút.")
    for (const raw of ["[business]", "[required]", "[format]", "[undefined]", "Screens", "Trigger:", "Description:", "Validations"]) expect(json).not.toContain(raw)
    // mục của file vẫn in nguyên văn file
    expect(find(sections, "function:FN01")).not.toContain("Quên mật khẩu")
  })

  it("chức năng mới thuộc tính năng mới (không có chức năng anh em cùng tính năng) ⇒ vẫn theo khuôn chức năng gần nhất của file", () => {
    const s = withNew()
    const { sections } = buildLayoutSections(s, tagged(s), [], { diagramPng: () => undefined })
    expect(find(sections, "function:FN03")).toContain("Kích hoạt: Người dùng bấm Đổi.")
  })

  it("file không có chức năng nào dùng được làm khuôn ⇒ khung FPT (tiêu đề con Kích hoạt chức năng / Mô tả chức năng), tính năng mới không dòng Screens", () => {
    const s = withNew()
    const { sections } = buildLayoutSections(s, { ...LAYOUT, fixedTemplate: true }, [], { diagramPng: () => undefined })
    const fn = sections.find((x) => x.id === "function:FN02")!
    expect(fn.blocks.filter((b) => b.type === "heading").map((b) => (b as { text: string }).text)).toEqual(expect.arrayContaining(["Kích hoạt chức năng", "Mô tả chức năng"]))
    const json = JSON.stringify(fn.blocks)
    for (const raw of ["[business]", "[required]", "[undefined]", "Screens", "Kích hoạt: "]) expect(json).not.toContain(raw)
    expect(find(sections, "feature:F-9")).not.toContain("Screens")
  })
})

describe("FLF-364 (câu 10) - chữ hướng dẫn của mẫu in khi mục trống, có dữ liệu thì bỏ", () => {
  // Mẫu thường (không bắt buộc); mẫu bắt buộc (FLF-371) xuất vào chính file mẫu nên luôn bỏ hướng dẫn
  const guideLayout: TemplateLayout = {
    language: "vi",
    fixedTemplate: false,
    layout: [
      { ...entry(0, "1 Mục đích", 1, "slot:vision"), template_guidance: ["[Mô tả mục đích của tài liệu]"] },
      { ...entry(1, "2 Tác nhân", 1, "fixed:2.1"), template_guidance: ["[Liệt kê các tác nhân và vai trò]"] },
      entry(2, "3 Ghi chú nhóm", 1, "custom:CS01")
    ]
  }
  const empty = (custom: Spine["custom_sections"][number]["blocks"]): Spine => ({
    ...createEmptySpine({ name: "Lumen", domain: "E-learning" }),
    custom_sections: [{ id: "CS01", heading: "3 Ghi chú nhóm", level: 1, blocks: custom, source: "import" }]
  })
  const textOf = (sections: { id: string; blocks: unknown[] }[], id: string) => JSON.stringify(sections.find((s) => s.id === id)?.blocks ?? [])
  const para = (text: string) => ({ kind: "paragraph" as const, text, rows: null, image_ref: null })

  it("mục FPT / phần nhỏ / mục riêng chưa có dữ liệu ⇒ in nguyên văn hướng dẫn (giữ ngoặc)", () => {
    const { sections } = buildLayoutSections(empty([para("[Ghi lịch họp, người tham gia]")]), guideLayout, [], { diagramPng: () => undefined })
    expect(textOf(sections, "slot:vision")).toContain("[Mô tả mục đích của tài liệu]")
    expect(textOf(sections, "fixed:2.1")).toContain("[Liệt kê các tác nhân và vai trò]")
    expect(textOf(sections, "custom:CS01")).toContain("[Ghi lịch họp, người tham gia]")
  })

  it("mẫu bắt buộc (FLF-371) ⇒ không in hướng dẫn ở mục riêng / phần nhỏ", () => {
    const { sections } = buildLayoutSections(empty([para("[Ghi lịch họp, người tham gia]")]), { ...guideLayout, fixedTemplate: true }, [], { diagramPng: () => undefined })
    expect(textOf(sections, "custom:CS01")).not.toContain("[Ghi lịch họp")
    expect(textOf(sections, "slot:vision")).not.toContain("[Mô tả mục đích")
  })

  it("có dữ liệu (kể cả thêm qua CR) ⇒ không in hướng dẫn; đoạn ngoặc hướng dẫn trong câu cũng bỏ", () => {
    const s = empty([para("[Ghi lịch họp, người tham gia]"), para("Họp thứ Hai hằng tuần {ghi rõ giờ họp nếu có}.")])
    s.project.vision = "Lumen là nền tảng học trực tuyến."
    s.actors = [{ id: "A01", name: "Học viên", kind: "human", description: "Người học" } as never]
    const { sections } = buildLayoutSections(s, guideLayout, [], { diagramPng: () => undefined })
    expect(textOf(sections, "slot:vision")).not.toContain("[Mô tả mục đích")
    expect(textOf(sections, "fixed:2.1")).not.toContain("[Liệt kê")
    const custom = textOf(sections, "custom:CS01")
    expect(custom).toContain("Họp thứ Hai hằng tuần.")
    expect(custom).not.toContain("[Ghi lịch họp")
    expect(custom).not.toContain("ghi rõ giờ họp")
  })

  it("FLF-373: SRS có sẵn ⇒ mục riêng có dữ liệu chỉ bỏ đoạn trọn trong ngoặc, đoạn ngoặc trong câu là chữ của file", () => {
    const s = empty([para("[Ghi lịch họp, người tham gia]"), para("Họp thứ Hai hằng tuần {ghi rõ giờ họp nếu có}."), para('Màn tìm kiếm: "{ Search" text | [ Search ] }"')])
    const custom = textOf(buildLayoutSections(s, { ...guideLayout, existingSrs: true }, [], { diagramPng: () => undefined }).sections, "custom:CS01")
    expect(custom).not.toContain("[Ghi lịch họp")
    expect(custom).toContain("Họp thứ Hai hằng tuần {ghi rõ giờ họp nếu có}.")
    expect(custom).toContain("[ Search ] }")
  })
})

describe("FLF-390 - sơ đồ triển khai ở mục Phân tán (mẫu IEEE), activity của use case ở phần chức năng", () => {
  const withDeployment = (): Spine => ({
    ...spine(),
    use_cases: [
      {
        id: "UC01",
        name: "Đăng ký",
        actor_ids: ["A01"],
        function_ids: ["FN01"],
        description: "",
        includes: [],
        extends: [],
        activity_nodes: [
          { id: "UC01-AN1", kind: "initial" },
          { id: "UC01-AN2", kind: "action", name: "Nhập email", lane: "A01" },
          { id: "UC01-AN3", kind: "final" }
        ],
        activity_flows: [
          { from: "UC01-AN1", to: "UC01-AN2" },
          { from: "UC01-AN2", to: "UC01-AN3" }
        ]
      }
    ],
    deployment_nodes: [{ id: "DN01", name: "Máy chủ web", kind: "device", parent_id: null, artifacts: [], components: ["Web App"] }],
    deployment_links: []
  })
  const DESIGN: TemplateLayout = { ...LAYOUT, family: "ieee29148", layout: [...LAYOUT.layout.slice(0, 8), entry(8, "6 Thiết kế và triển khai", 1, "fixed:5.4"), entry(9, "Phụ lục A Biên bản họp", 1, "custom:CS02")] }

  it("mẫu IEEE có 'Thiết kế và triển khai' mà chưa có 'Phân tán' ⇒ chèn mục Phân tán cuối nhóm đó, cấp con", () => {
    const placed = placeSections(withDeployment(), DESIGN)
    const at = placed.findIndex((p) => p.section_id === "slot:distribution")
    const design = placed.findIndex((p) => p.title === "Thiết kế và triển khai")
    expect(at).toBe(design + 1)
    expect(placed[at]).toMatchObject({ kind: "slot", title: "Phân tán", level: placed[design].level + 1, fromLayout: false })
  })

  it("mẫu IEEE chưa có cả nhóm ⇒ chèn nhóm 'Thiết kế và triển khai' + 'Phân tán' trước Phụ lục", () => {
    const placed = placeSections(withDeployment(), { ...LAYOUT, family: "ieee29148" })
    const ids = placed.map((p) => p.section_id)
    const group = ids.indexOf("group:design_implementation")
    expect(group).toBeGreaterThan(-1)
    expect(ids[group + 1]).toBe("slot:distribution")
    expect(ids.indexOf("custom:CS02")).toBe(group + 2)
  })

  it("mẫu IEEE đã có heading Phân tán ⇒ không chèn thêm; không có dữ liệu triển khai ⇒ không chèn", () => {
    const own: TemplateLayout = { ...DESIGN, layout: [...DESIGN.layout.slice(0, 9), entry(9, "6.1 Phân tán", 2, "slot:distribution"), entry(10, "Phụ lục A Biên bản họp", 1, "custom:CS02")] }
    expect(placeSections(withDeployment(), own).filter((p) => p.section_id === "slot:distribution")).toHaveLength(1)
    expect(placeSections({ ...withDeployment(), deployment_nodes: [] }, DESIGN).some((p) => p.section_id === "slot:distribution")).toBe(false)
  })

  it("mẫu FPT không chèn mục Phân tán (sơ đồ triển khai ở §4.1 khi người dùng yêu cầu)", () => {
    expect(placeSections(withDeployment(), { ...LAYOUT, family: "fpt" }).some((p) => p.section_id === "slot:distribution")).toBe(false)
    expect(placeSections(withDeployment(), LAYOUT).some((p) => p.section_id === "slot:distribution")).toBe(false)
  })

  it("bản in: sơ đồ triển khai dưới Phân tán, không lặp ở §4.1; activity của use case trong mục tính năng chứa nó", () => {
    const s = withDeployment()
    s.diagrams = [
      { id: "D01", kind: "deployment", format: "puml", source: "@startuml\n@enduml\n", section: "fixed:4.1", owner_kind: null, owner_id: null, render_status: "ok", source_hash: "h", rendered_at: "2026-11-10T00:00:00.000Z" },
      { id: "D02", kind: "activity", format: "svg", source: "<svg><title>Activity Diagram - Đăng ký</title></svg>", section: "feature:F-4", owner_kind: "use_case", owner_id: "UC01", render_status: "ok", source_hash: "h", rendered_at: "2026-11-10T00:00:00.000Z" }
    ]
    const { sections } = buildLayoutSections(s, DESIGN, [], { diagramPng: (id: string) => `PNG:${id}` })
    const pngsOf = (id: string) => sections.filter((x) => x.id === id).flatMap((x) => x.blocks.flatMap((b) => (b.type === "image" ? [String(b.png)] : [])))
    expect(pngsOf("slot:distribution")).toEqual(["PNG:D01"])
    expect(pngsOf("fixed:4.1")).toEqual([])
    expect(pngsOf("feature:F-4")).toEqual(["PNG:D02"])
  })
})


describe("TechMart 11/11 - chức năng mới trong mẫu cố định", () => {
  it("đứng sau mọi chức năng của file trong feature (không đổi số mục của file) và ghi mã use case như file", () => {
    const s = spine()
    s.functions.push({ ...s.functions[0], id: "FN09", order: 0, name: "So sánh" })
    s.use_cases.push({ id: "UC-21", name: "So sánh", actor_ids: [], function_ids: ["FN09"], description: "", includes: [], extends: [] } as never)
    const layout = { ...LAYOUT, fixedTemplate: true, layout: LAYOUT.layout.map((e) => (e.section_id === "function:FN01" ? { ...e, heading_text: "4.1 Đăng nhập (UC-01)" } : e)) }
    const placed = placeSections(s, layout)
    const ids = placed.map((p) => p.section_id)
    expect(ids.indexOf("function:FN09")).toBe(ids.indexOf("function:FN01") + 1)
    expect(placed.find((p) => p.section_id === "function:FN09")?.title).toBe("So sánh (UC-21)")
  })
})

describe("FLF-411 (U2-2) - dòng chia phần của mẫu", () => {
  it("'II. Software Requirement Specification' (heading bao, không chữ) ⇒ heading nhóm, không phải mục còn trống; heading bao có chữ vẫn là mục", () => {
    const layout: TemplateLayout = {
      language: "en",
      layout: [entry(0, "I. Record of Changes", 1, "fixed:I"), entry(1, "II. Software Requirement Specification", 1, "custom:A"), entry(2, "1. Product Overview", 2, "fixed:1")]
    }
    const s: Spine = { ...createEmptySpine({ name: "x" }), custom_sections: [{ id: "A", heading: "II. Software Requirement Specification", level: 1, source: "import", blocks: [] }] }
    const { sections } = buildLayoutSections(s, layout, [], { diagramPng: () => undefined })
    const divider = sections.find((x) => x.heading.includes("Software Requirement Specification"))!
    expect(divider.id).toBe("group:custom:A")
    expect(divider.blocks).toEqual([])
    const withText: Spine = {
      ...s,
      custom_sections: [{ id: "A", heading: "II. Software Requirement Specification", level: 1, source: "import", blocks: [{ kind: "paragraph", text: "This part specifies the system.", rows: null, image_ref: null }] }]
    }
    expect(buildLayoutSections(withText, layout, [], { diagramPng: () => undefined }).sections.find((x) => x.heading.includes("Software Requirement"))!.id).toBe("custom:A")
  })
})

describe("FLF-416 chế độ 4: mục Ngoài phạm vi xuống cuối (moveToEnd)", () => {
  it("moveSectionsToEnd: mục + mục con / phần nối đi cùng, thứ tự tương đối giữ nguyên", () => {
    const list = [
      { section_id: "fixed:1", level: 1 },
      { section_id: "custom:A", level: 1 },
      { section_id: "custom:A1", level: 2 },
      { section_id: "custom:N", level: 1, kind: "continuation" },
      { section_id: "fixed:2", level: 1 },
      { section_id: "custom:B", level: 2 },
      { section_id: "fixed:3", level: 2 }
    ]
    expect(moveSectionsToEnd(list, new Set(["custom:A", "custom:B"])).map((p) => p.section_id)).toEqual(
      ["fixed:1", "fixed:2", "fixed:3", "custom:A", "custom:A1", "custom:N", "custom:B"]
    )
  })

  it("placeSections: mục Ngoài phạm vi giữa file chuyển xuống cuối, mục FPT chèn thêm vẫn đúng chỗ", () => {
    const layout: TemplateLayout = { ...LAYOUT, layout: [entry(0, "1 Giới thiệu", 1, "fixed:1"), entry(1, "Phụ lục A Biên bản họp", 1, "custom:CS02"), entry(2, "2 Actors", 1, "fixed:2.1")] }
    const before = placeSections(spine(), layout).map((p) => p.section_id)
    const after = placeSections(spine(), { ...layout, moveToEnd: ["custom:CS02"] }).map((p) => p.section_id)
    expect(before.indexOf("custom:CS02")).toBeLessThan(before.indexOf("fixed:2.1"))
    expect(after[after.length - 1]).toBe("custom:CS02")
    expect(after.filter((id) => id !== "custom:CS02")).toEqual(before.filter((id) => id !== "custom:CS02"))
  })
})

describe("mergeAdjacentTables - đường dẫn phần tử (FLF-443)", () => {
  const t = (rows: string[], paths?: (string | null)[]): Block => ({
    type: "table",
    header: [[{ text: "ID" }]],
    rows: rows.map((r) => [[{ text: r }]]),
    ...(paths ? { row_entity_paths: paths } : {})
  })

  it("ghép hai bảng liền kề: path ghép song song với dòng, bảng thiếu path điền null", () => {
    const a = t(["A1"], ["actors[id=A1]"])
    const b = t(["A2", "A3"])
    const blocks: Block[] = [a, b]
    mergeAdjacentTables(blocks, new WeakSet<Block>([a, b]))
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ rows: [[[{ text: "A1" }]], [[{ text: "A2" }]], [[{ text: "A3" }]]], row_entity_paths: ["actors[id=A1]", null, null] })
  })

  it("không bảng nào có path ⇒ bảng ghép không có field", () => {
    const a = t(["A1"])
    const b = t(["A2"])
    const blocks: Block[] = [a, b]
    mergeAdjacentTables(blocks, new WeakSet<Block>([a, b]))
    expect(blocks[0]).not.toHaveProperty("row_entity_paths")
  })
})

describe("FLF-468 (lát B) — vá bảng nguyên văn của file theo hàng, thay dựng lại từ Spine", () => {
  const spine468 = (): Spine => ({
    ...createEmptySpine({ name: "P" }),
    roles: [{ id: "R01", name: "Admin", actor_id: null }, { id: "R02", name: "Editor", actor_id: null }],
    screens: [
      { id: "SC01", feature_id: "", name: "Dashboard", description: "Trang tổng quan.", flow_to: [], is_popup: false, tabs: [], primary_function_id: null, queue_order: null, detail_status: "signed_off" },
      { id: "SC03", feature_id: "", name: "Reports", description: "Báo cáo.", flow_to: [], is_popup: false, tabs: [], primary_function_id: null, queue_order: null, detail_status: "signed_off" }
    ],
    permissions: [
      { id: "P1", screen_id: "SC01", role_id: "R01", action: "view" },
      { id: "P2", screen_id: "SC01", role_id: "R02", action: "view" },
      { id: "P3", screen_id: "SC03", role_id: "R01", action: "view" }
    ],
    messages: [
      { id: "MSG70", code: "PAY-010", text: "Số dư không đủ để thanh toán.", function_ids: [], type: "error", context: "Payment" }
    ]
  })

  const tableRowsOf = (blocks: readonly Block[]): string[][] | undefined => {
    const t = blocks.find((b) => b.type === "table")
    if (t?.type !== "table") return undefined
    return [t.header, ...t.rows].map((r) => r.map((c) => c.map((x) => x.text).join("")))
  }

  const layoutOf = (sectionId: string): TemplateLayout["layout"] => [entry(0, "Heading", 1, sectionId)]

  it("ma trận phân quyền (fixed:3.1.3): giữ dấu X cũ, chỉ bật ô mới; màn đã xoá bỏ hàng, màn mới thêm hàng", () => {
    const matrixRows = [
      ["Screen", "Admin", "Editor"],
      ["Dashboard", "X", ""], // CR thêm quyền Editor cho Dashboard
      ["Legacy", "X", "X"] // Legacy đã bị xoá khỏi Spine (cột Editor cần ≥ 1 ô X ở hàng khác để nhận ra là ma trận)
    ]
    const record: SectionSegments = {
      section_id: "fixed:3.1.3",
      parts: [{ kind: "spine", items: ["permissions:P1", "permissions:P2"], source_hash: "stale-hash", blocks: [{ kind: "table", text: "", rows: matrixRows, image_ref: null }], mentions: [] }],
      known: [{ key: "permissions:P1", hash: "h1" }, { key: "permissions:P2", hash: "h2" }]
    }
    const template: TemplateLayout = { layout: layoutOf("fixed:3.1.3"), language: "en", sectionSegments: [record] }
    const { sections } = buildLayoutSections(spine468(), template, [], { diagramPng: () => undefined })
    const rows = tableRowsOf(sections.find((s) => s.id === "fixed:3.1.3")!.blocks)
    expect(rows).toEqual([
      ["Screen", "Admin", "Editor"],
      ["Dashboard", "X", "X"],
      ["Reports", "X", ""]
    ])
  })

  it("bảng thông báo (fixed:5.3, phần nối nguyên văn — không phần tử nào gắn vào đoạn nào lúc import): sửa PAY-010, xoá CHAT-001, thêm PAY-020", () => {
    const fileRows = [
      ["Mã", "Kiểu", "Ngữ cảnh", "Nội dung"],
      ["CHAT-001", "error", "Chat", "Không gửi được tin nhắn."],
      ["PAY-010", "error", "Payment", "Không đủ số dư."]
    ]
    const sp: Spine = {
      ...spine468(),
      messages: [
        { id: "MSG70", code: "PAY-010", text: "Số dư không đủ để thanh toán.", function_ids: [], type: "error", context: "Payment" },
        { id: "MSG71", code: "PAY-020", text: "Giao dịch đang xử lý.", function_ids: [], type: "info", context: "Payment" }
        // CHAT-001 (MSG-xx) đã bị CR xoá khỏi Spine
      ],
      custom_sections: [{ id: "CS-MSG", heading: "", level: 2, source: "import", blocks: [{ kind: "table", text: "", rows: fileRows, image_ref: null }] }]
    }
    const record: SectionSegments = {
      section_id: "fixed:5.3",
      parts: [{ kind: "original", custom_id: "CS-MSG", diagrams: [], mentions: [] }],
      // 184 thông báo "nằm trong known, không thông báo nào gắn vào phần nào" (ChoViet #5/#11) — known chỉ ghi lại
      // dấu, không ảnh hưởng đường "original" (vá theo toàn bộ phần tử hiện tại của thực thể)
      known: [{ key: "messages:MSG70", hash: "old" }, { key: "messages:old-chat", hash: "old" }]
    }
    const template: TemplateLayout = { layout: layoutOf("fixed:5.3"), language: "en", sectionSegments: [record] }
    const { sections } = buildLayoutSections(sp, template, [], { diagramPng: () => undefined })
    const rows = tableRowsOf(sections.find((s) => s.id === "fixed:5.3")!.blocks)
    expect(rows).toEqual([
      ["Mã", "Kiểu", "Ngữ cảnh", "Nội dung"],
      ["PAY-010", "error", "Payment", "Số dư không đủ để thanh toán."],
      ["PAY-020", "info", "Payment", "Giao dịch đang xử lý."]
    ])
  })

  it("bảng use case (fixed:2.2.2): sửa mô tả UC-01 ⇒ đúng hàng đổi, Includes/Extends vẫn ra tên use case khác", () => {
    const fileRows = [
      ["ID", "Use Case", "Actor", "Description", "Includes", "Extends"],
      ["UC-01", "Login", "User", "User logs in.", "", ""],
      ["UC-02", "View Dashboard", "User", "User views dashboard.", "UC-01", ""]
    ]
    const sp: Spine = {
      ...spine468(),
      actors: [{ id: "A01", name: "User", kind: "human", description: "" }],
      use_cases: [
        { id: "UC-01", name: "Login", actor_ids: ["A01"], description: "User logs in with email + OTP.", includes: [], extends: [], function_ids: [] },
        { id: "UC-02", name: "View Dashboard", actor_ids: ["A01"], description: "User views dashboard.", includes: ["UC-01"], extends: [], function_ids: [] }
      ]
    }
    const record: SectionSegments = {
      section_id: "fixed:2.2.2",
      parts: [{ kind: "spine", items: ["use_cases:UC-01", "use_cases:UC-02"], source_hash: "stale-hash", blocks: [{ kind: "table", text: "", rows: fileRows, image_ref: null }], mentions: [] }],
      known: [{ key: "use_cases:UC-01", hash: "h1" }, { key: "use_cases:UC-02", hash: "h2" }]
    }
    const template: TemplateLayout = { layout: layoutOf("fixed:2.2.2"), language: "en", sectionSegments: [record] }
    const { sections } = buildLayoutSections(sp, template, [], { diagramPng: () => undefined })
    const rows = tableRowsOf(sections.find((s) => s.id === "fixed:2.2.2")!.blocks)
    expect(rows).toEqual([
      ["ID", "Use Case", "Actor", "Description", "Includes", "Extends"],
      ["UC-01", "Login", "User", "User logs in with email + OTP.", "", ""],
      ["UC-02", "View Dashboard", "User", "User views dashboard.", "Login", ""]
    ])
    // Không nhân đôi use case: đúng 2 hàng dữ liệu + 1 hàng tiêu đề
    expect(rows).toHaveLength(3)
  })
})

describe("renameHeadingRefs — đổi mẫu đánh số lại heading", () => {
  it("ô bảng / đoạn đúng bằng chữ heading cũ ⇒ chữ mới; chuỗi con không đổi", () => {
    const sections: RenderedSection[] = [
      {
        id: "fixed:3.1.2",
        number: "3.1.1",
        heading: "Giao diện người dùng",
        level: 3,
        blocks: [
          { type: "table", header: [[{ text: "Màn hình" }], [{ text: "Chức năng" }]], rows: [[[{ text: "SCR-01" }], [{ text: "3.2 Tài khoản và truy cập" }]], [[{ text: "SCR-02" }], [{ text: "Xem 3.2 Tài khoản và truy cập" }]]] },
          { type: "paragraph", runs: [{ text: "3.3 Khám phá sản phẩm" }] }
        ]
      }
    ]
    renameHeadingRefs(sections, [{ from: "3.2 Tài khoản và truy cập", to: "3.2.1 Tài khoản và truy cập" }, { from: "3.3 Khám phá sản phẩm", to: "3.2.2 Khám phá sản phẩm" }])
    const [table, para] = sections[0].blocks as [Extract<Block, { type: "table" }>, Extract<Block, { type: "paragraph" }>]
    expect(table.rows[0][1]).toEqual([{ text: "3.2.1 Tài khoản và truy cập" }])
    expect(table.rows[1][1]).toEqual([{ text: "Xem 3.2 Tài khoản và truy cập" }])
    expect(para.runs).toEqual([{ text: "3.2.2 Khám phá sản phẩm" }])
  })
})

describe("FLF-511 — mỗi hình use case / phân cấp in đúng chỗ, đúng một lần", () => {
  type CBlock = Spine["custom_sections"][number]["blocks"][number]
  const slot = (diagram: NonNullable<CBlock["diagram"]>): CBlock => ({ kind: "image", text: "", rows: null, image_ref: null, diagram })
  const cap = (text: string): CBlock => ({ kind: "paragraph", text, rows: null, image_ref: null })
  const dg = (id: string, section: string, owner_id: string | null = null): Spine["diagrams"][number] => ({
    id,
    kind: "usecase",
    format: "svg",
    source: `<svg xmlns="http://www.w3.org/2000/svg"><title>FF ${id}</title></svg>`,
    section,
    owner_kind: owner_id ? "original_slot" : null,
    owner_id,
    render_status: "ok",
    source_hash: "h",
    rendered_at: null
  })
  const build = (blocks03: CBlock[], blocks04: CBlock[], diagrams: Spine["diagrams"]) => {
    const s: Spine = {
      ...createEmptySpine({ name: "FAP" }),
      custom_sections: [
        { id: "CS03", heading: "2.1 Actors", level: 1, source: "import", blocks: blocks03 },
        { id: "CS04", heading: "2.2.1 Use Case Diagram", level: 1, source: "import", blocks: blocks04 }
      ],
      diagrams
    }
    const layout: TemplateLayout = { language: "en", layout: [entry(0, "2.1 Actors", 1, "custom:CS03"), entry(1, "2.2.1 Use Case Diagram", 1, "custom:CS04")] }
    const { sections } = buildLayoutSections(s, layout, [], { diagramPng: (id) => `ref:${id}` })
    const of = (id: string): Block[] => sections.find((x) => x.id === id)?.blocks ?? []
    return { sections, cs03: of("custom:CS03"), cs04: of("custom:CS04") }
  }
  const imgs = (blocks: Block[]): string[] => blocks.flatMap((b) => (b.type === "image" ? [String(b.png)] : []))
  const paras = (blocks: Block[]): string[] => blocks.flatMap((b) => (b.type === "paragraph" ? [b.runs.map((r) => r.text).join("")] : []))
  const allImages = (sections: RenderedSection[]): string[] => sections.flatMap((x) => imgs(x.blocks))

  it("(a) khối có members: mỗi hình đúng chỗ của nó, đúng một lần, không in hình của chỗ khác", () => {
    const { sections, cs03, cs04 } = build(
      [slot({ kind: "usecase", source_hash: "x", members: ["A10"], role: "actor_hierarchy" }), cap("Actor Hierarchy")],
      [slot({ kind: "usecase", source_hash: "x", members: ["UC1"], role: "usecase" }), cap("Use Cases - A"), slot({ kind: "usecase", source_hash: "x", members: ["UC2"], role: "usecase" }), cap("Use Cases - B")],
      // thứ tự trong diagrams[] cố tình đảo: in theo chỗ, không theo thứ tự mảng
      [dg("D3", "fixed:2.2.1", "CS04:1"), dg("D1", "fixed:2.1", "CS03:0"), dg("D2", "fixed:2.2.1", "CS04:0")]
    )
    expect(imgs(cs03)).toEqual(["ref:D1"])
    expect(imgs(cs04)).toEqual(["ref:D2", "ref:D3"])
    expect(allImages(sections).sort()).toEqual(["ref:D1", "ref:D2", "ref:D3"])
    expect(paras(cs03)).toEqual(["Actor Hierarchy"])
    expect(paras(cs04)).toEqual(["Use Cases - A", "Use Cases - B"])
  })

  it("(b) khối cũ không members: hình phân cấp ở chỗ Actor Hierarchy, hình use case in một lần, chỗ hết hình không còn chú thích mồ côi", () => {
    const { sections, cs03, cs04 } = build(
      [slot({ kind: "usecase", source_hash: "x" }), cap("Actor Hierarchy")],
      [slot({ kind: "usecase", source_hash: "x" }), cap("Use Cases - A"), slot({ kind: "usecase", source_hash: "x" }), cap("Use Cases - B"), slot({ kind: "usecase", source_hash: "x" }), cap("Use Cases - C")],
      [dg("D02", "fixed:2.2.1"), dg("D02-2", "fixed:2.2.1"), dg("D02-4", "fixed:2.1")]
    )
    expect(imgs(cs03)).toEqual(["ref:D02-4"])
    expect(paras(cs03)).toEqual(["Actor Hierarchy"])
    // chỗ use case đầu nhận mọi hình use case chưa in; hai chỗ sau hết hình ⇒ bỏ cả chú thích
    expect(imgs(cs04)).toEqual(["ref:D02", "ref:D02-2"])
    expect(paras(cs04)).toEqual(["Use Cases - A"])
    expect(allImages(sections).sort()).toEqual(["ref:D02", "ref:D02-2", "ref:D02-4"])
  })

  it("(b) khối cũ không thấy hình phân cấp thì không lấy hình use case thay; chỗ phân cấp trống bỏ chú thích", () => {
    const { cs03, cs04 } = build([slot({ kind: "usecase", source_hash: "x" }), cap("Actor Hierarchy")], [slot({ kind: "usecase", source_hash: "x" }), cap("Use Cases - A")], [dg("D02", "fixed:2.2.1")])
    expect(imgs(cs03)).toEqual([])
    expect(paras(cs03)).toEqual([])
    expect(imgs(cs04)).toEqual(["ref:D02"])
  })

  it("(c) hình orphan in ngay sau chỗ use case cuối cùng (sau chú thích của chỗ), đúng một lần", () => {
    const { sections, cs04 } = build(
      [slot({ kind: "usecase", source_hash: "x", members: ["A10"], role: "actor_hierarchy" }), cap("Actor Hierarchy")],
      [slot({ kind: "usecase", source_hash: "x", members: ["UC1"], role: "usecase" }), cap("Use Cases - A"), slot({ kind: "usecase", source_hash: "x", members: ["UC2"], role: "usecase" }), cap("Use Cases - B")],
      [dg("D1", "fixed:2.1", "CS03:0"), dg("D2", "fixed:2.2.1", "CS04:0"), dg("D3", "fixed:2.2.1", "CS04:1"), dg("D9", "fixed:2.2.1", "orphan")]
    )
    expect(cs04.map((b) => (b.type === "image" ? b.png : b.type === "paragraph" ? b.runs[0].text : b.type))).toEqual(["ref:D2", "Use Cases - A", "ref:D3", "Use Cases - B", "ref:D9"])
    expect(allImages(sections).filter((p) => p === "ref:D9")).toHaveLength(1)
  })
})

describe("FLF-518 — chỗ hình luồng màn / ERD gốc đã bỏ: mỗi hình FlintFlow in đúng một chỗ", () => {
  type CBlock = Spine["custom_sections"][number]["blocks"][number]
  const DESC = "Rectangles are screens."
  const slot = (kind: "screen_flow" | "erd"): CBlock => ({ kind: "image", text: "", rows: null, image_ref: null, diagram: { kind, source_hash: "old" } })
  const para = (text: string): CBlock => ({ kind: "paragraph", text, rows: null, image_ref: null })
  const dg = (id: string, kind: "screen_flow" | "erd", title: string): Spine["diagrams"][number] => ({
    id,
    kind,
    format: "svg",
    source: `<svg xmlns="http://www.w3.org/2000/svg"><title>${title}</title></svg>`,
    section: kind === "erd" ? "fixed:3.1.5" : "fixed:3.1.1",
    owner_kind: null,
    owner_id: null,
    render_status: "ok",
    source_hash: "new",
    rendered_at: null
  })
  const build = (blocks: CBlock[], diagrams: Spine["diagrams"]) => {
    const s: Spine = { ...createEmptySpine({ name: "FAP" }), custom_sections: [{ id: "CS06", heading: "3.1.1 Screens Flow", level: 1, source: "import", blocks }], diagrams }
    const layout: TemplateLayout = { language: "en", layout: [entry(0, "3.1.1 Screens Flow", 1, "custom:CS06")] }
    const { sections } = buildLayoutSections(s, layout, [], { diagramPng: (id) => `ref:${id}` })
    return (sections.find((x) => x.id === "custom:CS06")?.blocks ?? []).map((b) =>
      b.type === "image" ? `${String(b.png)}${b.caption ? ` [${b.caption}]` : ""}` : b.type === "paragraph" ? b.runs.map((r) => r.text).join("") : b.type
    )
  }
  const actorSlots = (...actors: string[]): CBlock[] => actors.flatMap((a) => [slot("screen_flow"), para(`Screens flow (${a})`), para(DESC)])

  it("mỗi chỗ actor nhận đúng hình của actor đó; hình mới không khớp chỗ nào in sau chỗ cuối", () => {
    const out = build(actorSlots("Student", "Lecturer"), [
      dg("D11", "screen_flow", "Screens flow (Student)"),
      dg("D11-2", "screen_flow", "Screens flow (Lecturer)"),
      dg("D11-3", "screen_flow", "Screens flow (Other screens)")
    ])
    expect(out).toEqual(["ref:D11", "Screens flow (Student)", DESC, "ref:D11-2", "Screens flow (Lecturer)", "ref:D11-3 [Screens flow (Other screens)]", DESC])
  })

  it("chú thích file không khớp tiêu đề hình (ERD tách lại 3 ⇒ 4 hình): mọi hình ở chỗ đầu, bỏ chú thích (i/3) của file", () => {
    const out = build(
      [slot("erd"), para("Entity Relationship Diagram (1/3)"), slot("erd"), para("Entity Relationship Diagram (2/3)"), slot("erd"), para("Entity Relationship Diagram (3/3)")],
      [1, 2, 3, 4].map((i) => dg(`D12-${i}`, "erd", `Entity Relationship Diagram (${i}/4)`))
    )
    expect(out).toEqual([1, 2, 3, 4].map((i) => `ref:D12-${i} [Entity Relationship Diagram (${i}/4)]`))
  })
})

describe("FLF-513 — bảng màn hình của file (fixed:3.1.2) giữ chữ cột Feature khi CR thêm màn", () => {
  const scr = (id: string, feature_id: string, name: string): Spine["screens"][number] => ({ id, feature_id, name, description: `${name} desc.`, flow_to: [], is_popup: false, tabs: [], primary_function_id: null, queue_order: null, detail_status: "placeholder" })
  const features: Spine["features"] = [{ id: "F-3.2", name: "Authentication", order: 0 }, { id: "F-3.7", name: "Grades", order: 1 }]
  const layout = [entry(0, "3 Functional", 1, "fixed:3"), entry(1, "3.1.2 Screen Descriptions", 3, "fixed:3.1.2"), entry(2, "3.2 Authentication", 2, "feature:F-3.2"), entry(3, "3.7 Grades", 2, "feature:F-3.7")]
  const rowsOf = (fileRows: string[][], screens: Spine["screens"]): string[][] => {
    const sp: Spine = { ...createEmptySpine({ name: "P" }), features, screens }
    const record: SectionSegments = {
      section_id: "fixed:3.1.2",
      parts: [{ kind: "spine", items: ["screens:SCR-01", "screens:SCR-16"], source_hash: "stale", blocks: [{ kind: "table", text: "", rows: fileRows, image_ref: null }], mentions: [] }],
      known: [{ key: "screens:SCR-01", hash: "h" }, { key: "screens:SCR-16", hash: "h" }]
    }
    const { sections } = buildLayoutSections(sp, { layout, language: "en", sectionSegments: [record] }, [], { diagramPng: () => undefined })
    const t = sections.find((s) => s.id === "fixed:3.1.2")!.blocks.find((b) => b.type === "table")
    if (t?.type !== "table") throw new Error("không có bảng")
    return [t.header, ...t.rows].map((r) => r.map((c) => c.map((x) => x.text).join("")))
  }
  const fileRows = [["Feature", "Screen", "Description"], ["3.2 Authentication", "Login", "Login desc."], ["3.7 Grades", "My Grades", "My Grades desc."]]

  it("hàng cũ giữ nguyên chữ của file (không thành mã F-3.2); màn mới ra cùng kiểu \"3.7 Grades\"", () => {
    expect(rowsOf(fileRows, [scr("SCR-01", "F-3.2", "Login"), scr("SCR-16", "F-3.7", "My Grades"), scr("SCR-18", "F-3.7", "Grade Review Request")]).map((r) => r[0]))
      .toEqual(["Feature", "3.2 Authentication", "3.7 Grades", "3.7 Grades"])
  })

  it("file chỉ ghi tên tính năng ⇒ giữ tên, không tự thêm số", () => {
    const nameOnly = [fileRows[0], ["Authentication", "Login", "Login desc."], ["Grades", "My Grades", "My Grades desc."]]
    expect(rowsOf(nameOnly, [scr("SCR-01", "F-3.2", "Login"), scr("SCR-16", "F-3.7", "My Grades")]).map((r) => r[0])).toEqual(["Feature", "Authentication", "Grades"])
  })

  it("CR chuyển màn sang tính năng khác ⇒ ô ghi lại theo nhãn mới, không ra mã", () => {
    expect(rowsOf(fileRows, [scr("SCR-01", "F-3.7", "Login"), scr("SCR-16", "F-3.7", "My Grades")]).map((r) => r[0])).toEqual(["Feature", "3.7 Grades", "3.7 Grades"])
  })
})
