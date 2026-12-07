import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { LayoutBlock } from "./step-plan.js"
import type { LayoutEntry } from "./template-profile.model.js"
import { applyScopeLabels, EXCERPT_MAX, excerptOf, fileKindOf, isTemplateFile, previewStructure, structureChanges, toPreview, type StructurePreview } from "./structure-preview.js"
import type { TargetStructure } from "./target-structure.js"

const entry = (order: number, section_id: string, heading_text: string, level = 1): LayoutEntry => ({ order, section_id, heading_text, level })
const heading = (id: string, text: string, section: string, level = 1): LayoutBlock => ({ block_id: id, kind: "heading", level, text, section_id: section })
const para = (id: string, text: string, section: string): LayoutBlock => ({ block_id: id, kind: "paragraph", level: null, text, section_id: section })
const AT = "2026-11-08T00:00:00.000Z"

describe("fileKindOf - khung mẫu hay SRS đã viết", () => {
  const layout = [
    entry(0, "fixed:1", "1 Overview"),
    entry(1, "fixed:2.1", "2.1 Actors"),
    entry(2, "fixed:2.2", "2.2 Use cases"),
    entry(3, "fixed:3.1.1", "3.1.1 Screen flow"),
    entry(4, "fixed:5.1", "5.1 Glossary"),
    entry(5, "group:3", "3 Functional requirements"),
    entry(6, "fixed:I", "Record of Changes"),
    entry(7, "custom:CS01", "Table of Contents")
  ]

  it("dưới 20% mục có nội dung ⇒ template; bỏ nhóm bao, Record of Changes, mục lục khỏi mẫu số", () => {
    expect(fileKindOf(layout, new Set())).toBe("template")
    // 1/5 = 20% ⇒ đã là SRS đã viết (ngưỡng < 20%)
    expect(fileKindOf(layout, new Set(["fixed:1"]))).toBe("written")
    // Record of Changes / mục lục có chữ không làm file thành "đã viết"
    expect(fileKindOf([...layout, entry(8, "fixed:3.2", "3.2 Reports"), entry(9, "fixed:4", "4 NFR")], new Set(["fixed:I", "custom:CS01", "fixed:1"]))).toBe("template")
  })

  it("file không có heading nào ⇒ template", () => {
    expect(fileKindOf([], new Set())).toBe("template")
  })
})

describe("previewStructure - màn đọc khung lúc upload", () => {
  const spine = createEmptySpine({ name: "Lumen" })

  it("giữ khung, SRS đã viết ⇒ mục có chữ thật present, mục chỉ có heading missing, chế độ 3; sắp theo thứ tự file", () => {
    const blocks = [
      heading("h1", "1 Overview", "fixed:1"),
      para("p1", "Lumen is a course management SaaS for small training centres.", "fixed:1"),
      heading("h3", "2.3 Business rules", "fixed:2.3", 2),
      heading("h2", "2.2 Use cases", "fixed:2.2", 2),
      para("p2", "Learners enrol in courses; instructors publish lessons and grade quizzes.", "fixed:2.2")
    ]
    const preview = previewStructure(blocks, new Map([["h1", "fixed:1"], ["h3", "fixed:2.3"], ["h2", "fixed:2.2"]]), spine, "fixed", AT)
    expect(preview.summary).toEqual({ present: 2, missing: 1, out_of_scope: 0, kind: "written" })
    expect(preview.resolved_mode).toBe(3)
    // Thứ tự trong file: 2.3 đứng trước 2.2
    expect(preview.sections.map((s) => [s.section_id, s.status])).toEqual([
      ["fixed:1", "present"],
      ["fixed:2.3", "missing"],
      ["fixed:2.2", "present"]
    ])
    expect(preview.computed_at).toBe(AT)
    // Cây "Your document": mọi heading theo thứ tự file, kèm cấp và mục của bản đồ mục
    expect(preview.headings).toEqual([
      { block_id: "h1", title: "1 Overview", level: 1, section_id: "fixed:1" },
      { block_id: "h3", title: "2.3 Business rules", level: 2, section_id: "fixed:2.3" },
      { block_id: "h2", title: "2.2 Use cases", level: 2, section_id: "fixed:2.2" }
    ])
  })

  it("danh mục hình / bảng Word tự sinh còn trống không phải mục cần soạn ⇒ file đủ nội dung là chế độ 1", () => {
    const blocks = [
      heading("h0", "Table of Figures", "custom:CS90"),
      heading("h9", "Table of Tables", "custom:CS91"),
      heading("h1", "1 Overview", "fixed:1"),
      para("p1", "Lumen is a course management SaaS for small training centres.", "fixed:1")
    ]
    const preview = previewStructure(blocks, new Map([["h0", "custom:CS90"], ["h9", "custom:CS91"], ["h1", "fixed:1"]]), spine, "fixed", AT)
    expect(preview.resolved_mode).toBe(1)
    expect(preview.sections.map((s) => [s.section_id, s.status])).toEqual([["fixed:1", "present"]])
  })

  it("P09 (#15): mỗi mục có chữ khách viết mang trích đoạn; mục chỉ có heading / hướng dẫn không có", () => {
    const blocks = [
      heading("h1", "1 Overview", "fixed:1"),
      para("g1", "[Gives the overall description about the product]", "fixed:1"),
      para("p1", "Lumen is a course management SaaS for small training centres.", "fixed:1"),
      heading("h2", "2.2 Use cases", "fixed:2.2", 2),
      { block_id: "t1", kind: "table", level: null, text: "", section_id: "fixed:2.2", rows: [["ID", "Use case"], ["UC-01", "Enrol in a course"]] } as LayoutBlock,
      heading("h3", "2.3 Business rules", "fixed:2.3", 2),
      para("g3", "[List the business rules]", "fixed:2.3")
    ]
    const preview = previewStructure(blocks, new Map([["h1", "fixed:1"], ["h2", "fixed:2.2"], ["h3", "fixed:2.3"]]), spine, "fixed", AT)
    const excerpt = Object.fromEntries(preview.sections.map((s) => [s.section_id, s.excerpt]))
    expect(excerpt).toEqual({
      "fixed:1": "Lumen is a course management SaaS for small training centres.",
      "fixed:2.2": "ID · Use case; UC-01 · Enrol in a course",
      "fixed:2.3": undefined
    })
  })

  it("P09: trích đoạn gộp khoảng trắng, cắt ở EXCERPT_MAX ký tự kèm dấu …", () => {
    expect(excerptOf(["  a\n b ", "", "c"])).toBe("a b c")
    expect(excerptOf(["", " "])).toBeUndefined()
    const long = excerptOf(["x".repeat(500)])!
    expect(long).toHaveLength(EXCERPT_MAX)
    expect(long.endsWith("…")).toBe(true)
  })

  it("FLF-382: mẫu mà mục nào cũng có câu ví dụ / chỗ điền vẫn là khung mẫu (câu ví dụ không tính là nội dung khách viết); FLF-463: nhãn chỉ để tóm tắt, mục có chữ vẫn là có", () => {
    const ids = ["fixed:1", "fixed:2.1", "fixed:2.2", "fixed:2.3", "fixed:3.1.1"]
    const examples = [
      "e.g. The Library Management System lets librarians track borrowed books.",
      "Ví dụ: Thủ thư, Bạn đọc, Quản trị viên.",
      "Example: Register books, Borrow a book, Return a book.",
      "Hệ thống XYZ hỗ trợ tra cứu sách theo tên.",
      "Người phê duyệt: Nguyễn Văn A."
    ]
    const blocks = ids.flatMap((id, i) => [heading(`h${i}`, `${i + 1} Section ${i}`, id), para(`p${i}`, examples[i], id)])
    const preview = previewStructure(blocks, new Map(ids.map((id, i) => [`h${i}`, id])), spine, "fixed", AT)
    expect(preview.summary.kind).toBe("template")
    // FLF-463 (đảo FLF-378): ngưỡng 20% không làm mục có chữ thành "còn trống" — người dùng Bỏ chữ nếu đó là chữ của mẫu
    expect(preview.summary).toMatchObject({ present: ids.length, missing: 0 })
    // Có một mục khách viết thật trong 5 ⇒ 20% ⇒ SRS đã viết (ngưỡng không đổi)
    blocks.push(para("real", "Students register for a dormitory room each semester; staff assign rooms by building.", "fixed:2.1"))
    expect(previewStructure(blocks, new Map(ids.map((id, i) => [`h${i}`, id])), spine, "fixed", AT).summary.kind).toBe("written")
  })

  it("FLF-463 (đảo FLF-378 luồng C): giữ khung, khung mẫu (gần như trống) ⇒ mục có chữ là có, chỉ mục trống thiếu - chế độ 3", () => {
    const ids = ["fixed:1", "fixed:2.1", "fixed:2.2", "fixed:2.3", "fixed:3.1.1", "fixed:5.1"]
    const blocks = ids.flatMap((id, i) => [heading(`h${i}`, `${i + 1} Section ${i}`, id)])
    blocks.push(para("ex", "Example: The system shall allow the user to log in.", "fixed:1"))
    const preview = previewStructure(blocks, new Map(ids.map((id, i) => [`h${i}`, id])), spine, "fixed", AT)
    expect(preview.summary.kind).toBe("template")
    expect(preview.summary.present).toBe(1)
    expect(preview.summary.missing).toBe(ids.length - 1)
    expect(preview.sections.find((s) => s.section_id === "fixed:1")?.status).toBe("present")
    expect(preview.resolved_mode).toBe(3)
  })

  it("bổ sung theo mẫu chuẩn (free) ⇒ đích = khung file cộng mẫu FlintFlow; FLF-463: mục riêng của file là có / thiếu, giữ vị trí trong file; FLF-455: heading Dự toán chi phí ngoài 29148 ⇒ ngoài phạm vi", () => {
    const blocks = [heading("h1", "1 Overview", "fixed:1"), para("p1", "Lumen is a course management SaaS for small training centres.", "fixed:1"), heading("c1", "Dự toán chi phí", "custom")]
    const preview = previewStructure(blocks, new Map([["h1", "fixed:1"]]), spine, "free", AT)
    expect(preview.resolved_mode).toBe(4)
    expect(preview.summary.out_of_scope).toBe(1)
    expect(preview.sections[0]).toMatchObject({ section_id: "fixed:1", status: "present", order: 0 })
    // Heading dự toán còn trống ⇒ Ngoài phạm vi (xét theo heading), đứng ngay sau mục của file; mục mẫu chuẩn file không có xếp sau
    expect(preview.sections[1]).toMatchObject({ title: "Dự toán chi phí", status: "out_of_scope", order: 1 })
    expect(preview.sections.slice(2).every((s) => s.status === "missing" && s.order > 1)).toBe(true)
  })
})

describe("toPreview - thứ tự", () => {
  it("mục không có trong file nhận thứ tự sau mọi heading của file, giữ thứ tự mẫu", () => {
    const structure: TargetStructure = {
      target: "fpt",
      intent: "free",
      resolved_mode: 4,
      missing: ["fixed:2.1", "fixed:2.2"],
      compared_at: AT,
      sections: [
        { section_id: "fixed:2.1", title: "Actors", status: "missing", owner_steps: [] },
        { section_id: "fixed:1", title: "Overview", status: "present", owner_steps: [] },
        { section_id: "fixed:2.2", title: "Use cases", status: "missing", owner_steps: [] }
      ]
    }
    const preview = toPreview(structure, [entry(0, "fixed:1", "Overview")], "written", AT)
    expect(preview.sections.map((s) => [s.section_id, s.order])).toEqual([
      ["fixed:1", 0],
      ["fixed:2.1", 2],
      ["fixed:2.2", 3]
    ])
  })
})

describe("toPreview - after_block_id của mục chuẩn file không có", () => {
  const structure: TargetStructure = {
    target: "fpt",
    intent: "free",
    resolved_mode: 4,
    missing: ["fixed:3.1.3", "fixed:1"],
    compared_at: AT,
    sections: [
      { section_id: "fixed:2.1", title: "Actors", status: "present", owner_steps: [] },
      { section_id: "fixed:3.1.1", title: "Screens Flow", status: "present", owner_steps: [] },
      { section_id: "fixed:3.1.2", title: "Screen Descriptions", status: "present", owner_steps: [] },
      { section_id: "custom:CS01", title: "Cost", status: "present", owner_steps: [] },
      { section_id: "fixed:3.1.3", title: "Screen Authorization", status: "missing", owner_steps: [] },
      { section_id: "fixed:1", title: "Product Overview", status: "missing", owner_steps: [] }
    ]
  }
  const layout = [entry(0, "fixed:2.1", "Actors", 2), entry(1, "fixed:3.1.1", "Screens Flow", 3), entry(2, "fixed:3.1.2", "Screen Descriptions", 3), entry(3, "custom:CS01", "Cost")]
  const marks = new Map([
    ["fixed:2.1", { block_id: "h-actors" }],
    ["fixed:3.1.1", { block_id: "h-flow" }],
    ["fixed:3.1.2", { block_id: "h-desc" }],
    ["custom:CS01", { block_id: "h-cost" }]
  ])
  const preview = toPreview(structure, layout, "written", AT, new Map(), marks)
  const byId = (id: string) => preview.sections.find((s) => s.section_id === id)!

  it("file thiếu Screen Authorization ⇒ đứng sau heading đang khớp Screen Descriptions", () => {
    expect(byId("fixed:3.1.3").after_block_id).toBe("h-desc")
  })

  it("không có mục nào của mẫu đứng trước ⇒ null (đầu tài liệu)", () => {
    expect(byId("fixed:1").after_block_id).toBeNull()
  })

  it("mục có heading của file không mang after_block_id", () => {
    expect(byId("fixed:3.1.2")).not.toHaveProperty("after_block_id")
    expect(byId("custom:CS01")).not.toHaveProperty("after_block_id")
  })
})

describe("structureChanges - kết quả cuối lệch bản sơ bộ", () => {
  const preview: StructurePreview = {
    summary: { present: 3, missing: 0, out_of_scope: 0, kind: "written" },
    resolved_mode: 1,
    intent: "fixed",
    computed_at: AT,
    sections: [
      { section_id: "fixed:1", title: "Overview", status: "present", order: 0 },
      { section_id: "fixed:3.4", title: "3.4 Security", status: "present", order: 1 },
      { section_id: "feature:P01", title: "3.2 Courses", status: "present", order: 2 },
      { section_id: "custom:CS01", title: "Dự toán chi phí", status: "present", order: 3 }
    ]
  }
  const final = (status34: "present" | "missing"): TargetStructure => ({
    target: "template",
    intent: "fixed",
    resolved_mode: status34 === "missing" ? 3 : 1,
    missing: status34 === "missing" ? ["fixed:3.4"] : [],
    compared_at: AT,
    sections: [
      { section_id: "fixed:1", title: "Overview", status: "present", owner_steps: [] },
      { section_id: "fixed:3.4", title: "3.4 Security", status: status34, owner_steps: [] },
      { section_id: "feature:F01", title: "3.2 Courses", status: "present", owner_steps: [] },
      // Finalize sinh thêm phần nối ⇒ mục riêng cùng tiêu đề mang số khác
      { section_id: "custom:CS03", title: "Dự toán chi phí", status: "present", owner_steps: [] }
    ]
  })
  const realId = (id: string) => (id === "feature:P01" ? "feature:F01" : id)

  it("mục 3.4 tưởng có nội dung hoá ra chỉ là hướng dẫn ⇒ đúng một dòng", () => {
    expect(structureChanges(preview, final("missing"), realId)).toEqual([{ section_id: "fixed:3.4", title: "3.4 Security", from: "present", to: "missing" }])
  })

  it("mục ngoài phạm vi / phần nối chỉ có ở bản cuối không phải thay đổi cần báo", () => {
    const extra = final("present")
    extra.sections.push({ section_id: "custom:CS04", title: "custom:CS04", status: "out_of_scope", owner_steps: [] })
    expect(structureChanges(preview, extra, realId)).toEqual([])
  })

  it("khớp ⇒ rỗng (id tạm của tính năng đổi sang id thật, mục riêng khớp theo tiêu đề)", () => {
    expect(structureChanges(preview, final("present"), realId)).toEqual([])
  })
})

describe("isTemplateFile", () => {
  const preview = (kind: "written" | "template") => ({ structure_preview: { ...toPreview({ target: "template", intent: "fixed", resolved_mode: 3, missing: [], compared_at: AT, sections: [] }, [], kind, AT) } })

  it("chỉ giữ khung (fixed) + khung mẫu; hồ sơ cũ không có bản sơ bộ ⇒ dự án mới có mẫu bắt buộc", () => {
    expect(isTemplateFile({ template_intent: "fixed", start_kind: "existing" }, preview("template"))).toBe(true)
    expect(isTemplateFile({ template_intent: "fixed", start_kind: "existing" }, preview("written"))).toBe(false)
    expect(isTemplateFile({ template_intent: "free", start_kind: "existing" }, preview("template"))).toBe(false)
    expect(isTemplateFile({ template_intent: "fixed", start_kind: "new" }, null)).toBe(true)
    expect(isTemplateFile({ template_intent: "fixed", start_kind: "existing" }, { structure_preview: null })).toBe(false)
    expect(isTemplateFile(null, preview("template"))).toBe(false)
  })
})

describe("FLF-411 - màn đọc khung trên file thật (parse + khớp mẫu, không AI)", () => {
  const previewOfFixture = async (name: string, intent: "fixed" | "free" = "fixed") => {
    const { readFile } = await import("node:fs/promises")
    const { parseDocument } = await import("./parse.service.js")
    const { assignBlockSections, matchProfile } = await import("./profile-match.service.js")
    const { blocks } = await parseDocument(await readFile(new URL(`../../../fixtures/${name}.docx`, import.meta.url)))
    const profile = matchProfile(blocks, { fixedTemplate: intent === "fixed" })
    const sections = assignBlockSections(blocks, profile.heading_map)
    const layoutBlocks: LayoutBlock[] = blocks.map((b) => ({
      block_id: b.block_id,
      kind: b.kind,
      level: b.level ?? null,
      text: b.text,
      section_id: sections.get(b.block_id) ?? null,
      rows: b.kind === "table" ? (b.rows ?? null) : null,
      image_ref: b.image_ref ?? null
    }))
    return previewStructure(layoutBlocks, new Map(profile.heading_map.map((h) => [h.block_id, h.section_id])), createEmptySpine({}), intent, AT)
  }

  it("template FPT Capstone Report3 trống (hướng dẫn [ ] nhiều đoạn, <<Sample … >>, bảng / hình mẫu) ⇒ nhãn khung mẫu; FLF-463: mục còn bảng / hình mẫu là có (người dùng Bỏ chữ)", async () => {
    const preview = await previewOfFixture("fpt-report3-blank-template")
    expect(preview.summary.kind).toBe("template")
    // FLF-463 (đảo FLF-411): nhãn khung mẫu không làm mục có bảng / hình thành "còn trống" — Code không phân biệt chữ của mẫu với
    // chữ thật, người dùng chọn Bỏ chữ ở màn đọc khung (§3.1.2)
    expect(preview.summary.present).toBeGreaterThan(0)
    expect(preview.summary.present + preview.summary.missing).toBeGreaterThanOrEqual(20)
    expect(preview.resolved_mode).toBe(3)
    // P09 (#15): trích đoạn bỏ bảng / hình mẫu ⇒ không mục nào khoe chữ mẫu (Cafeteria) làm trích đoạn
    expect(preview.sections.some((s) => /Cafeteria|Order Meals|Menu Manage/.test(s.excerpt ?? ""))).toBe(false)
  }, 30000)

  it("SRS đã viết (FPT, mẫu công ty còn sót `]` cuối câu) vẫn là SRS đã viết, đủ mục; mẫu FU-IT trống vẫn là khung mẫu", async () => {
    const written = await previewOfFixture("existing-srs-fu-student-portal")
    expect(written.summary).toMatchObject({ kind: "written", present: 24, missing: 0 })
    // P09 (#15): SRS đã viết ⇒ mục có nội dung đều có trích đoạn ≤ 200 ký tự
    const present = written.sections.filter((s) => s.status === "present")
    expect(present.filter((s) => !s.excerpt).map((s) => s.title)).toEqual([])
    expect(present.every((s) => s.excerpt!.length <= 200)).toBe(true)
    expect((await previewOfFixture("company-template-srs-filled")).summary).toMatchObject({ kind: "written", present: 20, missing: 0 })
    expect((await previewOfFixture("fixed-template-fu-it-srs-01")).summary).toMatchObject({ kind: "template", present: 0 })
  }, 30000)

  it("U3-2…U3-4: SRS có sẵn + tick Bổ sung (tự do) ⇒ tính năng / chức năng của file là mục có / thiếu (không gộp thành một mục riêng); không phần nối không tiêu đề, không heading bao chương", async () => {
    const preview = await previewOfFixture("techmart-srs-fpt", "free")
    const functions = preview.sections.filter((s) => s.section_id.startsWith("function:"))
    // UC-01…UC-20 — mỗi chức năng một mục
    expect(functions).toHaveLength(20)
    expect(functions.every((s) => s.status === "present")).toBe(true)
    expect(preview.sections.some((s) => s.section_id.startsWith("custom:") && /^custom:/.test(s.title))).toBe(false)
    expect(preview.sections.map((s) => s.title)).not.toContain("II. Software Requirement Specification")
    expect(preview.sections.find((s) => /Security/.test(s.title))?.status).toBe("present")
    // Giữ khung (không tick): như cũ, đủ khung
    expect((await previewOfFixture("techmart-srs-fpt", "fixed")).summary).toMatchObject({ kind: "written", missing: 0 })
  }, 30000)
})

describe("FLF-460 - dấu chưa chắc và nhãn Ngoài phạm vi trên bản đồ mục", () => {
  const spine = createEmptySpine({ name: "Lumen" })
  const blocks = [
    heading("h1", "1 Overview", "fixed:1"),
    para("p1", "Lumen is a course management SaaS for small training centres.", "fixed:1"),
    heading("h2", "Những gì hệ thống làm", "fixed:3.2", 2),
    para("p2", "Learners enrol in courses; instructors publish lessons and grade quizzes.", "fixed:3.2")
  ]
  const sections = new Map([["h1", "fixed:1"], ["h2", "fixed:3.2"]])

  it("heading độ tin thấp ⇒ section gắn uncertain + matched_title + block_id", () => {
    const preview = previewStructure(blocks, sections, spine, "free", AT, new Map([["h2", { uncertain: true, matched_title: "Functional Requirements" }]]))
    expect(preview.sections.find((s) => s.block_id === "h2")).toMatchObject({ uncertain: true, matched_title: "Functional Requirements" })
    expect(preview.sections.find((s) => s.block_id === "h1")?.uncertain).toBeUndefined()
  })

  it("FLF-460: đưa vào phạm vi mục tự xếp Ngoài phạm vi ⇒ mục có owner steps (Luồng 2 mở bước, tiến độ đếm còn lại)", () => {
    const structure: TargetStructure = {
      target: "fpt",
      intent: "free",
      resolved_mode: 1,
      sections: [{ section_id: "custom:CS01", title: "Chi phí dự kiến", status: "out_of_scope", owner_steps: [] }],
      missing: [],
      compared_at: AT
    }
    const back = applyScopeLabels(structure, new Map([["c1", { scope_label: "in_scope" as const }]]), new Map([["c1", "custom:CS01"]]), new Set())
    expect(back.sections[0]).toMatchObject({ status: "missing", owner_steps: ["S-8.1"], block_id: "c1" })
    expect(back.missing).toEqual(["custom:CS01"])
    expect(back.resolved_mode).toBe(4)
  })

  it("nhãn out_of_scope đưa mục ra khỏi phạm vi; in_scope đưa mục tự xếp ngoài phạm vi trở lại", () => {
    const out = previewStructure(blocks, sections, spine, "free", AT, new Map([["h2", { scope_label: "out_of_scope" as const }]]))
    expect(out.sections.find((s) => s.block_id === "h2")).toMatchObject({ status: "out_of_scope", scope_label: "out_of_scope" })
    expect(out.summary.out_of_scope).toBe(1)

    const cost = [heading("c1", "Chi phí dự kiến", "unmapped"), ...blocks]
    const auto = previewStructure(cost, new Map([...sections, ["c1", "unmapped"]]), spine, "free", AT)
    expect(auto.sections.find((s) => s.block_id === "c1")?.status).toBe("out_of_scope")
    const back = previewStructure(cost, new Map([...sections, ["c1", "unmapped"]]), spine, "free", AT, new Map([["c1", { scope_label: "in_scope" as const }]]))
    expect(back.sections.find((s) => s.block_id === "c1")).toMatchObject({ status: "missing", scope_label: "in_scope" })
  })
})
