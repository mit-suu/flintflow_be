import { describe, expect, it } from "vitest"
import { readFile } from "node:fs/promises"
import { parseDocument } from "./parse.service.js"
import {
  assignBlockSections,
  autoConfirmMapping,
  classifyGuidance,
  detectorCap,
  detectTemplateFamily,
  guidanceByHeading,
  matchHeadings,
  matchProfile,
  matchTables,
  needsMappingReview,
  withoutSlotOverlaps,
  type ProfileBlock
} from "./profile-match.service.js"
import { MAPPING_CONFIDENCE_THRESHOLD } from "./import.constants.js"
import type { HeadingMapEntry, TableMapEntry } from "./template-profile.model.js"
import { makeSrsDocx } from "./testing/srs-fixture.js"
import { splitHeadingNumber, titleSimilarity } from "./text-similarity.js"
import { matchTable, matchTableHeader } from "./table-header-dictionary.js"
import { knownGuidanceMatcher } from "../../shared/utils/instruction-text.js"

it("fixed source template binds Purpose and Scope despite the aggregate Introduction", async () => {
  const { blocks } = await parseDocument(await readFile(new URL("../../../fixtures/fixed-template-fu-it-srs-01.docx", import.meta.url)))
  const profile = matchProfile(blocks, { fixedTemplate: true })
  expect(profile.heading_map.find((h) => /\bPurpose\b/.test(h.heading_text))?.section_id).toBe("slot:vision")
  expect(profile.heading_map.find((h) => /\bScope\b/.test(h.heading_text))?.section_id).toBe("slot:scope")
  expect(profile.heading_map.find((h) => /\bBusiness Rules\b/.test(h.heading_text))?.section_id).toBe("slot:business_rules")
  expect(profile.heading_map.find((h) => /\bMessages\b/.test(h.heading_text))?.section_id).toBe("slot:messages")
})

it("mẫu bắt buộc: cha và con cùng mục ⇒ cha thành heading bao, con mang dữ liệu (Introduction, External Interface)", async () => {
  const { blocks } = await parseDocument(await readFile(new URL("../../../fixtures/fixed-template-fu-it-srs-01.docx", import.meta.url)))
  const section = (re: RegExp) => matchProfile(blocks, { fixedTemplate: true }).heading_map.find((h) => re.test(h.heading_text))?.section_id
  expect(section(/^1\.\s*Introduction$/)).toBe("unmapped")
  expect(section(/External Interface Requirements/)).toBe("unmapped")
  expect(section(/Software Interfaces/)).toBe("fixed:4.1")
  expect(section(/User Interfaces/)).toBe("fixed:3.1.2")
  // Không phải mẫu bắt buộc ⇒ giữ mapping cũ
  expect(matchProfile(blocks).heading_map.find((h) => /^1\.\s*Introduction$/.test(h.heading_text))?.section_id).toBe("fixed:1")
})

const headingSections = async (numberedOnly = false) => {
  const { blocks } = await parseDocument(await makeSrsDocx({ numberedOnly }))
  const profile = matchProfile(blocks)
  return { blocks, profile, map: Object.fromEntries(profile.heading_map.map((h) => [h.heading_text, h])) }
}

describe("text-similarity", () => {
  it("bỏ dấu, không phân biệt hoa thường, số nhiều đơn giản", () => {
    expect(titleSimilarity("Đặc tả Use Case", "dac ta use case")).toBe(1)
    expect(titleSimilarity("Use Case Descriptions", "Use Case Description")).toBe(1)
    expect(titleSimilarity("Actors", "Glossary")).toBe(0)
  })

  it("tách số mục", () => {
    expect(splitHeadingNumber("3.2.1  Register account")).toEqual({ number: "3.2.1", title: "Register account" })
    expect(splitHeadingNumber("II. Software Requirement Specification")).toEqual({ number: "II", title: "Software Requirement Specification" })
    expect(splitHeadingNumber("Introduction")).toEqual({ number: null, title: "Introduction" })
  })
})

describe("matchTableHeader", () => {
  it("bảng UC trong section use case ⇒ độ tin cao; ngoài section ⇒ giảm độ tin", () => {
    const inSection = matchTableHeader(["Use Case ID", "Use Case Name", "Actor", "No."], "fixed:2.2.2")
    expect(inSection.entity).toBe("use_cases")
    expect(inSection.columns.map((c) => [c.field_path, c.confidence])).toEqual([
      ["use_cases[].id", 0.95],
      ["use_cases[].name", 0.95],
      ["use_cases[].actor_ids", 0.95],
      [null, 0.9]
    ])
    expect(matchTableHeader(["Use Case ID", "Use Case Name"], null).columns[0].confidence).toBe(0.7)
  })

  it("không đủ cột bắt buộc ⇒ không thực thể", () => {
    expect(matchTableHeader(["Step", "Action"], "fixed:2.2.2")).toMatchObject({ entity: null })
  })

  const fields = (headers: string[], section: string | null) => matchTableHeader(headers, section).columns.map((c) => c.field_path)

  it("FLF-251: gán cột theo điểm cao nhất cả bảng - khớp đúng tên thắng khớp gần; cột ký hiệu # không khớp", () => {
    // trước đây "Message Type" (khớp gần "message") giành mất nội dung, cột "Content" thật bị bỏ
    // P07: "Message Type" / "Context" nay có field riêng trong Spine
    expect(fields(["#", "Message Code", "Message Type", "Context", "Content"], "fixed:5.3")).toEqual([null, "messages[].code", "messages[].type", "messages[].context", "messages[].text"])
  })

  it("FLF-251: đủ các cột FlintFlow xuất ra ⇒ file xuất ra import lại không mất dữ liệu bảng", () => {
    expect(fields(["ID", "Name", "Kind", "Description"], "fixed:2.1")).toEqual(["actors[].id", "actors[].name", "actors[].kind", "actors[].description"])
    expect(fields(["ID", "Use Case", "Actors", "Use Case Description", "Includes", "Extends"], "fixed:2.2.2")).toEqual([
      "use_cases[].id",
      "use_cases[].name",
      "use_cases[].actor_ids",
      "use_cases[].description",
      "use_cases[].includes",
      "use_cases[].extends"
    ])
    expect(fields(["Feature", "Screen", "Description"], "fixed:3.1.2")).toEqual(["screens[].feature_id", "screens[].name", "screens[].description"])
    expect(fields(["Entity", "Description", "Relations"], "fixed:3.1.5")).toEqual(["entities[].name", "entities[].description", "entities[].relations"])
    expect(fields(["Statement", "Metric", "Threshold", "Priority"], "fixed:4.2.3")).toEqual(["nfrs[].statement", "nfrs[].metric", "nfrs[].threshold", "nfrs[].priority"])
    expect(fields(["Code", "Text", "Functions"], "fixed:5.3")).toEqual(["messages[].code", "messages[].text", "messages[].function_ids"])
    expect(fields(["Term", "Native", "Definition"], "fixed:5.5")).toEqual(["glossary[].term", "glossary[].term_native", "glossary[].definition"])
  })

  it("FLF-251: bảng chức năng không màn hình (3.1.4) ⇒ functions, không còn bị hiểu thành tác nhân / NFR", () => {
    expect(matchTableHeader(["Name", "Trigger", "Description"], "fixed:3.1.4")).toMatchObject({ entity: "functions" })
    expect(fields(["#", "Feature", "System Function", "Description"], "fixed:3.1.4")).toEqual([
      null,
      "functions[].feature_id",
      "functions[].name",
      "functions[].description"
    ])
  })

  it("FLF-251: section đã biết nhưng không phải section của thực thể ⇒ không đoán (để AI đọc)", () => {
    // ma trận phân quyền trông như bảng màn hình; bảng lịch sử thay đổi trông như NFR; bảng field trong mục chức năng trông như tác nhân
    expect(matchTableHeader(["Screen", "Guest", "User", "Admin"], "fixed:3.1.3").entity).toBeNull()
    expect(matchTableHeader(["Date", "Version", "A*, M, D", "In charge", "Change Description"], "fixed:I").entity).toBeNull()
    expect(matchTableHeader(["Field Name", "Type", "Description"], "function:@B0042").entity).toBeNull()
  })
})

describe("matchTable - khớp theo cả dữ liệu dưới tiêu đề (FLF-252)", () => {
  const paths = (rows: string[][], section: string | null) => matchTable(rows, section).columns.map((c) => c.field_path)

  it("cột '#' chứa mã ⇒ cột mã; cột 'ID' chỉ chứa số thứ tự ⇒ không dùng làm mã", () => {
    expect(paths([["#", "Business Rule"], ["BR-01", "Password ≥ 8 chars"], ["BR-02", "Lock after 5 tries"]], "fixed:5.1")).toEqual(["business_rules[].id", "business_rules[].statement"])
    expect(paths([["ID", "Actor", "Description"], ["1", "Guest", "Visitor"], ["2", "Admin", "Manager"]], "fixed:2.1")).toEqual([null, "actors[].name", "actors[].description"])
  })

  it("ma trận màn hình × vai trò ở mục phân quyền ⇒ permissions; cột ghi vai trò, độ tin đủ cao", () => {
    const m = matchTable([["Screen", "Guest", "User", "Admin"], ["PUBLIC SCREENS"], ["Landing Page", "X", "X", "X"], ["Sign Up", "X", "", ""]], "fixed:3.1.3")
    expect(m.entity).toBe("permissions")
    expect(m.columns.map((c) => [c.field_path, c.confidence])).toEqual([
      ["permissions[].screen_id", 0.9],
      ["permissions[].role_id", 0.9],
      ["permissions[].role_id", 0.9],
      ["permissions[].role_id", 0.9]
    ])
    // ma trận ở mục khác không phải phân quyền ⇒ không đoán
    expect(matchTable([["Screen", "Guest", "User"], ["Login", "X", "X"]], "fixed:3.1.2").entity).not.toBe("permissions")
    // cột "#" đứng trước tên màn (SRS thật) ⇒ bỏ cột số thứ tự
    expect(paths([["#", "Screen / Function", "Developer", "Admin"], ["1", "Login with GitHub", "X", "X"], ["2", "Repository List", "X", ""]], "fixed:3.1.3")).toEqual([
      null,
      "permissions[].screen_id",
      "permissions[].role_id",
      "permissions[].role_id"
    ])
  })

  it("bảng yêu cầu dưới mục tính năng (mẫu IEEE) ⇒ chức năng; bảng field trong mục chức năng vẫn không đoán", () => {
    expect(paths([["ID", "Requirement", "Priority", "Verification"], ["FR-001", "The system shall …", "Must", "Test"]], "feature:@B0099")).toEqual([
      "functions[].id",
      "functions[].description",
      "functions[].priority",
      null
    ])
    expect(matchTable([["Field Name", "Type", "Description"], ["Email", "text", "Login email"]], "function:@B0100").entity).toBeNull()
  })

  it("cột mang vai trò theo dữ liệu + giá trị mẫu cho bước xác nhận; chỉ có tiêu đề ⇒ không có", () => {
    const m = matchTable([["#", "Actor", "Description"], ["1", "Guest", "Visitor"], ["2", "Admin", "Manager"]], "fixed:2.1")
    expect(m.columns.map((c) => [c.role, c.samples])).toEqual([
      ["row_no", ["1", "2"]],
      ["name", ["Guest", "Admin"]],
      ["name", ["Visitor", "Manager"]]
    ])
    expect(matchTableHeader(["Actor", "Description"], "fixed:2.1").columns.every((c) => c.role === undefined && c.samples === undefined)).toBe(true)
  })
})

describe("matchTables (FLF-251)", () => {
  it("chỉ bảng ở section có trích mới cần map cột - bỏ bảng Record of Changes, bảng dưới heading nhóm / không khớp", () => {
    const tbl = (block_id: string, rows: string[][]): ProfileBlock => ({ block_id, kind: "table", level: null, text: "", rows })
    const blocks = [
      tbl("B0002", [["Date", "A*\nM, D", "In charge", "Change Description"], ["29/07/2026", "A", "QuynhTTN", "Added"]]),
      tbl("B0004", [["#", "Actor", "Description"], ["1", "Guest", "Visitor"]]),
      tbl("B0006", [["Project Name", "[Project Name]"]]),
      tbl("B0008", [["Feature", "Notes"]])
    ]
    const sections = new Map<string, string | null>([
      ["B0002", "fixed:I"],
      ["B0004", "fixed:2.1"],
      ["B0006", null],
      ["B0008", "feature:@B0007"]
    ])
    const map = matchTables(blocks, sections)
    // FLF-252: mục tính năng có trích (danh sách yêu cầu) ⇒ bảng của nó vào bước map, nhưng không đủ cột ⇒ không gán field
    expect([...new Set(map.map((t) => t.block_id))]).toEqual(["B0004", "B0008"])
    expect(map.filter((t) => t.block_id === "B0004").map((t) => t.field_path)).toEqual([null, "actors[].name", "actors[].description"])
    expect(map.filter((t) => t.block_id === "B0008").every((t) => t.field_path === null)).toBe(true)
  })
})

describe("matchProfile", () => {
  it("heading style: khớp section cố định, nhóm, feature/function tạm, heading lạ unmapped", async () => {
    const { map, profile } = await headingSections()
    expect(map["1 Product Overview"]).toMatchObject({ section_id: "fixed:1", detected_by: "style" })
    expect(map["2 User Requirements"].section_id).toBe("group:2")
    expect(map["2.1 Actors"].section_id).toBe("fixed:2.1")
    expect(map["2.2.2 Use Case Descriptions"].section_id).toBe("fixed:2.2.2")
    expect(map["3.1.2 Screen Descriptions"].section_id).toBe("fixed:3.1.2")
    expect(map["3.2 Authentication"].section_id).toMatch(/^feature:@B\d{4}$/)
    expect(map["3.2.1 Register account"].section_id).toMatch(/^function:@B\d{4}$/)
    expect(map["3.2.1 Register account"].confidence).toBe(0.85)
    expect(map["4.2.3 Performance"].section_id).toBe("fixed:4.2.3")
    expect(map["5.1 Business Rules"].section_id).toBe("fixed:5.1")
    expect(map["5.9 Team Notes"]).toMatchObject({ section_id: "unmapped", confidence: 0.9 })
    expect(profile.language).toBe("en")
    // FLF-312: mẫu FPT không bắt buộc — profile không còn danh sách đầu mục FPT thiếu
    expect(profile).not.toHaveProperty("required_sections")
    expect(needsMappingReview(profile)).toBe(false)
  })

  it("bảng: cột khớp field theo section chứa bảng", async () => {
    const { profile, blocks } = await headingSections()
    const actorTable = blocks.find((b) => b.kind === "table" && b.text.startsWith("Actor"))!
    expect(profile.table_map.filter((t) => t.block_id === actorTable.block_id).map((t) => t.field_path)).toEqual(["actors[].name", "actors[].description"])
    const brTable = blocks.find((b) => b.kind === "table" && b.text.startsWith("BR ID"))!
    expect(profile.table_map.filter((t) => t.block_id === brTable.block_id).map((t) => t.field_path)).toEqual([
      "business_rules[].id",
      "business_rules[].statement"
    ])
  })

  it("heading theo mẫu số mục (không style) ⇒ độ tin ≤ 0.75, cần xác nhận mapping", async () => {
    const { map, profile } = await headingSections(true)
    expect(map["2.1 Actors"]).toMatchObject({ section_id: "fixed:2.1", detected_by: "numbering_pattern", confidence: 0.75 })
    expect(needsMappingReview(profile)).toBe(true)
  })

  it("gán section cho block theo heading gần nhất; nhóm/unmapped ⇒ null", async () => {
    const { blocks, profile } = await headingSections()
    const sections = assignBlockSections(blocks, profile.heading_map)
    const of = (text: string) => sections.get(blocks.find((b) => b.text === text)!.block_id)
    expect(of("Lumen is an online learning platform for small training centers.")).toBe("fixed:1")
    expect(of("The system shall respond within 2 seconds for 95% of requests.")).toBe("fixed:4.2.3")
    expect(of("Show an error when the password is wrong.")).toMatch(/^function:@/)
    expect(of("Internal notes that do not belong to the template.")).toBeNull()
    expect(of("2 User Requirements")).toBeNull()
  })
})

const heading = (n: number, level: number, text: string, detector: ProfileBlock["heading_detector"] = "style"): ProfileBlock => ({
  block_id: `B${String(n).padStart(4, "0")}`,
  kind: "heading",
  level,
  text,
  heading_detector: detector
})
const mapOf = (blocks: ProfileBlock[]) => Object.fromEntries(matchHeadings(blocks).map((h) => [h.heading_text, h]))

describe("matchHeadings - khớp gần, unmapped, ngưỡng 0.8", () => {
  it("heading tiếng Việt khớp alias của section cố định", () => {
    const map = mapOf([heading(1, 1, "2 Yêu cầu người dùng"), heading(2, 2, "2.1 Tác nhân"), heading(3, 1, "5 Phụ lục"), heading(4, 2, "5.5 Thuật ngữ")])
    expect(map["2 Yêu cầu người dùng"].section_id).toBe("group:2")
    expect(map["2.1 Tác nhân"]).toMatchObject({ section_id: "fixed:2.1", confidence: 1 })
    expect(map["5.5 Thuật ngữ"]).toMatchObject({ section_id: "fixed:5.5", confidence: 1 })
  })

  it("FLF-455: phụ lục mà tên chỉ loại nội dung ngoài SRS (Phụ lục A Dự toán) không khớp nhóm Phụ lục; phụ lục thường vẫn khớp", () => {
    const map = mapOf([heading(1, 1, "Phụ lục A Dự toán"), heading(2, 1, "Phụ lục")])
    expect(map["Phụ lục A Dự toán"].section_id).not.toBe("group:5")
    expect(map["Phụ lục"].section_id).toBe("group:5")
  })

  it("sai chính tả ⇒ vẫn khớp đúng section nhưng độ tin < 0.8 (cần xác nhận)", () => {
    const blocks = [heading(1, 1, "2 User Requirements"), heading(2, 2, "2.2 Use Cases"), heading(3, 3, "2.2.2 Use Case Descripton")]
    const h = mapOf(blocks)["2.2.2 Use Case Descripton"]
    expect(h.section_id).toBe("fixed:2.2.2")
    expect(h.confidence).toBeLessThan(MAPPING_CONFIDENCE_THRESHOLD)
    expect(h.confidence).toBeGreaterThanOrEqual(0.5)
    expect(needsMappingReview({ heading_map: matchHeadings(blocks), table_map: [] })).toBe(true)
  })

  it("FLF-363: số mục không tham gia khớp - số lệch mẫu, không số hay số Word đều khớp theo tên, độ tin như nhau", () => {
    const map = mapOf([heading(1, 1, "4 Non-Functional Requirements"), heading(2, 2, "4.7 Quality Attributes"), heading(3, 3, "4.7.9 Performance")])
    expect(map["4.7.9 Performance"]).toMatchObject({ section_id: "fixed:4.2.3", confidence: 1 })
    expect(map["4.7 Quality Attributes"]).toMatchObject({ section_id: "group:4.2", confidence: 1 })
    expect(mapOf([heading(1, 1, "Performance")]).Performance).toMatchObject({ section_id: "fixed:4.2.3", confidence: 1 })
  })

  it("FLF-363: trong mục có nội dung, heading con chỉ nhận phần khác khi tên khớp chắc (không thì thuộc mục cha)", () => {
    const map = mapOf([heading(1, 1, "Product Overview"), heading(2, 2, "Mục tiêu"), heading(3, 1, "Other Requirements"), heading(4, 2, "Đặc tả mô hình")])
    // "Mục tiêu" giống yếu "Mục lục", "Đặc tả mô hình" giống yếu "Đặc tả use case" — trước đây số mục chặn
    expect(map["Mục tiêu"]).toMatchObject({ section_id: "fixed:1", confidence: 0.8 })
    expect(map["Đặc tả mô hình"]).toMatchObject({ section_id: "fixed:5.4", confidence: 0.8 })
  })

  it("FLF-363: trong chương chức năng, tính năng trùng tên một phần khác (Change Management) vẫn là tính năng", () => {
    const map = mapOf([
      heading(1, 1, "3 Functional Requirements"), heading(2, 2, "3.1 System Functional Overview"), heading(3, 3, "3.1.1 Screens Flow"),
      heading(4, 2, "3.8 Change Management"), heading(5, 3, "3.8.1 Log change request")
    ])
    expect(map["3.1.1 Screens Flow"].section_id).toBe("fixed:3.1.1")
    expect(map["3.8 Change Management"]).toMatchObject({ section_id: expect.stringMatching(/^feature:@/), confidence: 0.85 })
    expect(map["3.8.1 Log change request"]).toMatchObject({ section_id: expect.stringMatching(/^function:@/), confidence: 0.85 })
  })

  it("FLF-363: tên tài liệu dùng làm heading ⇒ giữ nguyên văn, không hỏi lại", () => {
    expect(mapOf([heading(1, 1, "II. Software Requirement Specification")])["II. Software Requirement Specification"]).toMatchObject({
      section_id: "unmapped",
      confidence: 1
    })
  })

  it("heading lạ ⇒ unmapped: không giống gì ⇒ độ tin 0.9 (không hỏi lại); giống yếu ⇒ 0.5 (hỏi lại)", () => {
    const map = mapOf([heading(1, 1, "9 Team Notes"), heading(2, 1, "Business Notes Draft")])
    expect(map["9 Team Notes"]).toMatchObject({ section_id: "unmapped", confidence: 0.9 })
    expect(map["Business Notes Draft"]).toMatchObject({ section_id: "unmapped", confidence: 0.5 })
  })

  it("mỗi section cố định nhận tối đa một heading: heading trùng thứ hai rơi về section cha/unmapped", () => {
    const hm = matchHeadings([heading(1, 1, "5.5 Glossary"), heading(2, 1, "Glossary")])
    expect(hm.filter((h) => h.section_id === "fixed:5.5")).toHaveLength(1)
    expect(hm.find((h) => h.heading_text === "5.5 Glossary")?.section_id).toBe("fixed:5.5")
  })

  it("con của section có nội dung ⇒ thuộc section cha, độ tin 0.8 (không cần xác nhận)", () => {
    const map = mapOf([heading(1, 1, "5 Requirement Appendix"), heading(2, 2, "5.1 Business Rules"), heading(3, 3, "5.1.1 Payment rules")])
    expect(map["5.1.1 Payment rules"]).toMatchObject({ section_id: "fixed:5.1", confidence: 0.8 })
  })

  it("ngưỡng 0.8: đúng 0.8 không cần xác nhận, dưới 0.8 cần, mục đã xác nhận thì bỏ qua", () => {
    const entry = (confidence: number, confirmed = false) => ({
      block_id: "B0001",
      heading_text: "x",
      section_id: "fixed:1",
      confidence,
      detected_by: "style" as const,
      confirmed
    })
    expect(needsMappingReview({ heading_map: [entry(0.8)], table_map: [] })).toBe(false)
    expect(needsMappingReview({ heading_map: [entry(0.79)], table_map: [] })).toBe(true)
    expect(needsMappingReview({ heading_map: [entry(0.3, true)], table_map: [] })).toBe(false)
    const column = { block_id: "B0002", column_index: 0, header: "Use Case ID", field_path: "use_cases[].id", confidence: 0.7, confirmed: false }
    expect(needsMappingReview({ heading_map: [], table_map: [column] })).toBe(true)
  })
})

describe("mẫu IEEE 830 + D6 (FLF-183) - FLF-363 khớp theo ngân hàng phần chung", () => {
  it("heading IEEE khớp section FPT, độ tin đủ; chương Specific Requirements chứa cả phi chức năng ⇒ chỉ là heading", () => {
    const map = mapOf([
      heading(1, 1, "1. Introduction"),
      heading(2, 2, "1.3 Definitions, acronyms & abbreviations"),
      heading(3, 1, "2. Overall description"),
      heading(4, 2, "2.3 User characteristics"),
      heading(5, 1, "3. Specific Requirements"),
      heading(6, 2, "3.3 Performance requirements"),
      heading(7, 2, "3.1 External interface requirements")
    ])
    expect(map["1.3 Definitions, acronyms & abbreviations"].section_id).toBe("fixed:5.5")
    expect(map["2.3 User characteristics"].section_id).toBe("fixed:2.1")
    expect(map["3. Specific Requirements"]).toMatchObject({ section_id: "unmapped", template_section: "part:ieee:requirements" })
    expect(map["3.3 Performance requirements"].section_id).toBe("fixed:4.2.3")
    expect(map["3.3 Performance requirements"].confidence).toBeGreaterThanOrEqual(MAPPING_CONFIDENCE_THRESHOLD)
    expect(map["3.1 External interface requirements"].section_id).toBe("fixed:4.1")
  })

  it("dàn mục IEEE 830 ⇒ nhãn IEEE, mỗi mục trích vào đúng section FPT, mục chỉ có ở IEEE giữ nguyên văn - không còn dòng sai độ tin cao", () => {
    const outline = [
      "1. Introduction", "1.1. Purpose", "1.3. Definitions, acronyms & abbreviations", "1.4. References",
      "2. Overall description", "2.1. Product perspective", "2.1.3. Hardware interfaces", "2.3. User characteristics", "2.4. Constraints",
      "3. Specific Requirements", "3.1. External interface requirements", "3.1.1. User interfaces", "3.1.2. Hardware interfaces",
      "3.2. Specific requirements", "3.2.1. Sequence diagrams", "3.2.3. Register account", "3.3. Performance requirements",
      "3.4. Design constraints", "3.5. Software system attributes", "3.5.1. Reliability", "3.5.2. Availability", "3.5.4. Maintainability",
      "3.6. Other requirements", "4. Supporting information", "4.2. Appendixes"
    ]
    const blocks = outline.map((text, i) => heading(i + 1, text.split(" ")[0].replace(/\.$/, "").split(".").length, text))
    expect(detectTemplateFamily(blocks)).toBe("ieee29148")
    const map = mapOf(blocks)
    const at = (t: string) => [map[t].section_id, map[t].confidence]
    expect(at("1.3. Definitions, acronyms & abbreviations")).toEqual(["fixed:5.5", 1])
    expect(at("1.4. References")).toEqual(["slot:references", 1])
    expect(map["1.4. References"].template_section).toBe("part:ieee:references")
    expect(at("2.1.3. Hardware interfaces")).toEqual(["fixed:4.1", 1])
    expect(at("2.3. User characteristics")).toEqual(["fixed:2.1", 1])
    expect(at("3.1. External interface requirements")).toEqual(["fixed:4.1", 1])
    expect(at("3.1.1. User interfaces")).toEqual(["fixed:3.1.2", 1])
    expect(at("3.4. Design constraints")).toEqual(["slot:constraints", 1])
    // nhiều mục IEEE cùng một section FPT
    expect(at("3.5.1. Reliability")).toEqual(["fixed:4.2.2", 1])
    expect(at("3.5.2. Availability")).toEqual(["fixed:4.2.2", 1])
    expect(at("3.5.4. Maintainability")).toEqual(["fixed:4.2.4", 1])
    expect(at("3.6. Other requirements")).toEqual(["fixed:5.4", 1])
    // "Specific requirements" trong chương Specific Requirements ⇒ tính năng; mục con lạ ⇒ chức năng
    expect(map["3.2. Specific requirements"].section_id).toMatch(/^feature:@B\d{4}$/)
    // sơ đồ tuần tự: Spine không có loại này ⇒ giữ nguyên văn (trước đây trích thành mô tả use case)
    expect(map["3.2.1. Sequence diagrams"].section_id).toBe("unmapped")
    expect(map["3.2.3. Register account"]).toMatchObject({ section_id: expect.stringMatching(/^function:@/), confidence: 0.85 })
    // không heading nào ngoài tính năng bị gán thành tính năng / chức năng (trước FLF-252: interface ⇒ function, Design
    // constraints ⇒ feature)
    expect(Object.values(map).filter((h) => /^(feature|function):@/.test(h.section_id)).map((h) => h.heading_text)).toEqual([
      "3.2. Specific requirements",
      "3.2.3. Register account"
    ])
  })

  it("IEEE 830 rút gọn: 3.2.2 Classes for classification chứa tính năng (không phải ERD) ⇒ 3.2 chỉ là heading", () => {
    const outline: [number, string][] = [
      [1, "1. Introduction"], [2, "1.1. Purpose"], [2, "1.4. References"],
      [1, "3. Specific Requirements"], [2, "3.2. Specific requirements"], [3, "3.2.1. Sequence diagrams"],
      [3, "3.2.2. Classes for classification of specific requirements"], [4, "3.2.2.1. Account management"], [5, "3.2.2.1.1. Register account"],
      [2, "3.3. Performance requirements"]
    ]
    const blocks = outline.map(([level, text], i) => heading(i + 1, level, text))
    expect(detectTemplateFamily(blocks)).toBe("ieee29148")
    const map = mapOf(blocks)
    expect(map["3.2. Specific requirements"].section_id).toBe("unmapped")
    expect(map["3.2.1. Sequence diagrams"].section_id).toBe("unmapped")
    expect(map["3.2.2. Classes for classification of specific requirements"]).toMatchObject({ section_id: "unmapped", template_section: "part:ieee:classes" })
    expect(map["3.2.2.1. Account management"].section_id).toMatch(/^feature:@/)
    expect(map["3.2.2.1.1. Register account"].section_id).toMatch(/^function:@/)
    // tên "Class Model" / "Use Cases" vẫn vào ERD / mô tả use case
    const named = mapOf([...blocks, heading(20, 2, "Data Model"), heading(21, 2, "Use Case Descriptions")])
    expect(named["Data Model"].section_id).toBe("fixed:3.1.5")
    expect(named["Use Case Descriptions"].section_id).toBe("fixed:2.2.2")
  })

  it("tên trùng ở hai chỗ (User Interfaces trong Product Perspective / External Interfaces) ⇒ cả hai vào giao diện; file không số vẫn là IEEE", () => {
    const outline: [number, string][] = [
      [1, "Introduction"], [2, "Purpose"], [2, "Scope"],
      [1, "Overall Description"], [2, "Product Perspective"], [3, "User Interfaces"], [3, "Hardware Interfaces"],
      [1, "Specific Requirements"], [2, "External Interface Requirements"], [3, "User Interfaces"]
    ]
    const blocks = outline.map(([level, text], i) => heading(i + 1, level, text))
    expect(detectTemplateFamily(blocks)).toBe("ieee29148")
    const map = matchHeadings(blocks)
    // khác mục cha ⇒ phần lặp lại nhận cả hai (cùng tên cùng chỗ mới là heading in hai lần)
    expect(map.filter((h) => h.heading_text === "User Interfaces").map((h) => [h.section_id, h.confidence])).toEqual([
      ["fixed:3.1.2", 1],
      ["fixed:3.1.2", 1]
    ])
    const shifted = matchHeadings([
      heading(1, 1, "1 Introduction"), heading(2, 2, "1.1 Purpose"), heading(3, 2, "1.2 Scope"),
      heading(4, 1, "4 External Interface Requirements"), heading(5, 2, "4.1 User Interfaces"), heading(6, 2, "4.2 Hardware Interfaces")
    ])
    expect(shifted.find((h) => h.heading_text === "4.1 User Interfaces")?.section_id).toBe("fixed:3.1.2")
    expect(shifted.find((h) => h.heading_text === "4.2 Hardware Interfaces")?.section_id).toBe("fixed:4.1")
  })

  it("FLF-252: mẫu IEEE dạng System Features ⇒ chương tính năng, mục mô tả dưới tính năng thuộc tính năng (không thành chức năng)", () => {
    const outline: [number, string][] = [
      [1, "1 Introduction"], [2, "1.2 Document Conventions"], [2, "1.4 Product Scope"],
      [1, "2 Overall Description"], [2, "2.3 User Classes and Characteristics"], [2, "2.5 Design and Implementation Constraints"],
      [1, "3 External Interface Requirements"], [2, "3.1 User Interfaces"],
      [1, "4 System Features"], [2, "4.1 Course Enrollment"], [3, "4.1.1 Description and Priority"], [3, "4.1.3 Functional Requirements"],
      [2, "4.2 Grade Reports"], [3, "4.2.1 Description and Priority"],
      [1, "5 Other Nonfunctional Requirements"], [2, "5.1 Performance Requirements"], [2, "5.3 Security Requirements"]
    ]
    const blocks = outline.map(([level, text], i) => heading(i + 1, level, text))
    expect(detectTemplateFamily(blocks)).toBe("ieee29148")
    const map = mapOf(blocks)
    const enrollment = map["4.1 Course Enrollment"].section_id
    expect(enrollment).toMatch(/^feature:@/)
    expect(map["4.1.1 Description and Priority"].section_id).toBe(enrollment)
    expect(map["4.1.3 Functional Requirements"].section_id).toBe(enrollment)
    expect(map["4.2.1 Description and Priority"].section_id).toBe(map["4.2 Grade Reports"].section_id)
    expect(map["1.2 Document Conventions"].section_id).toBe("unmapped")
    expect(map["2.5 Design and Implementation Constraints"].section_id).toBe("fixed:4.2.4")
    expect(map["3.1 User Interfaces"].section_id).toBe("fixed:3.1.2")
    expect(map["5.3 Security Requirements"].section_id).toBe("fixed:4.2.4")
  })

  it("tài liệu FPT có nhãn FPT; ít heading ⇒ nhãn FPT", async () => {
    const { blocks } = await parseDocument(await makeSrsDocx())
    expect(detectTemplateFamily(blocks)).toBe("fpt")
    expect(detectTemplateFamily([heading(1, 1, "1. Introduction"), heading(2, 2, "1.1 Purpose")])).toBe("fpt")
  })
})

describe("FLF-363 - ngân hàng phần chung FPT + IEEE 29148", () => {
  const outline = (rows: [number, string][]) => rows.map(([level, text], i) => heading(i + 1, level, text))
  const sections = (rows: [number, string][]) =>
    Object.fromEntries(matchHeadings(outline(rows)).map((h) => [h.heading_text, h.section_id.replace(/@B\d+/, "@")]))

  it("mẫu 29148 (jam01) không đánh số ⇒ mỗi mục vào đúng phần, mục chỉ có ở IEEE giữ nguyên văn", () => {
    const rows: [number, string][] = [
      [1, "Introduction"], [2, "Document Purpose"], [2, "Product Scope"], [2, "Definitions, Acronyms and Abbreviations"], [2, "References"],
      [2, "Document Overview"],
      [1, "Product Overview"], [2, "Product Perspective"], [2, "Product Functions"], [2, "Product Constraints"], [2, "User Characteristics"],
      [2, "Assumptions and Dependencies"], [2, "Apportioning of Requirements"],
      [1, "Requirements"], [2, "External Interfaces"], [3, "User Interfaces"], [3, "Hardware Interfaces"], [2, "Functional"], [3, "Course enrollment"],
      [2, "Quality of Service"], [3, "Performance"], [3, "Security"], [3, "Reliability"], [3, "Availability"], [2, "Compliance"],
      [2, "Design and Implementation"], [3, "Installation"], [3, "Maintainability"], [2, "Logical Database Requirements"],
      [1, "Verification"], [1, "Appendixes"]
    ]
    expect(detectTemplateFamily(outline(rows))).toBe("ieee29148")
    expect(sections(rows)).toMatchObject({
      "Document Purpose": "fixed:1",
      "Definitions, Acronyms and Abbreviations": "fixed:5.5",
      References: "slot:references",
      "Document Overview": "unmapped",
      "Product Functions": "fixed:2.2.1",
      "Product Constraints": "fixed:4.2.4",
      "User Characteristics": "fixed:2.1",
      "Assumptions and Dependencies": "fixed:5.4",
      "Apportioning of Requirements": "slot:apportioning",
      Requirements: "unmapped",
      "External Interfaces": "fixed:4.1",
      "User Interfaces": "fixed:3.1.2",
      Functional: "group:3",
      "Course enrollment": "feature:@",
      "Quality of Service": "group:4.2",
      Performance: "fixed:4.2.3",
      Reliability: "fixed:4.2.2",
      Availability: "fixed:4.2.2",
      Compliance: "fixed:5.4",
      "Design and Implementation": "fixed:5.4",
      Installation: "fixed:5.4",
      Maintainability: "fixed:4.2.4",
      "Logical Database Requirements": "fixed:3.1.5",
      Verification: "slot:verification",
      Appendixes: "group:5"
    })
  })

  it("Design Constraints / Standards Compliance dưới chương Requirements của mẫu 29148 ⇒ phần nhỏ riêng; không có mục khác nhận 4.2.4 / 5.4", () => {
    const rows: [number, string][] = [
      [1, "Introduction"], [2, "Document Purpose"], [2, "References"],
      [1, "Product Overview"], [2, "Product Functions"], [2, "User Characteristics"],
      [1, "Requirements"], [2, "External Interfaces"], [2, "Functional"], [3, "Course enrollment"],
      [2, "Quality of Service"], [3, "Performance"],
      [2, "Design Constraints"], [2, "Standards Compliance"],
      [1, "Verification"], [1, "Appendixes"]
    ]
    expect(detectTemplateFamily(outline(rows))).toBe("ieee29148")
    expect(sections(rows)).toMatchObject({
      "Design Constraints": "slot:constraints",
      "Standards Compliance": "slot:standards",
      Performance: "fixed:4.2.3",
      Verification: "slot:verification"
    })
  })

  it("mục 4.2.4 đã có Product Constraints ⇒ Design Constraints vẫn có ô ràng buộc riêng (dữ liệu khác nhau)", () => {
    const rows: [number, string][] = [
      [1, "Introduction"], [2, "Document Purpose"], [2, "References"],
      [1, "Product Overview"], [2, "Product Functions"], [2, "Product Constraints"], [2, "User Characteristics"],
      [1, "Requirements"], [2, "External Interfaces"], [2, "Functional"], [3, "Course enrollment"],
      [2, "Quality of Service"], [3, "Performance"],
      [2, "Design Constraints"], [2, "Standards Compliance"],
      [1, "Verification"], [1, "Appendixes"]
    ]
    const map = sections(rows)
    expect(map["Product Constraints"]).toBe("fixed:4.2.4")
    expect(map["Design Constraints"]).toBe("slot:constraints")
  })

  it("tên FPT gốc không đổi đích: Compliance giữ fixed:5.4; Design and Implementation giữ fixed:5.4; Maintainability giữ fixed:4.2.4", () => {
    const rows: [number, string][] = [
      [1, "Introduction"], [2, "Document Purpose"], [2, "References"],
      [1, "Product Overview"], [2, "Product Functions"], [2, "User Characteristics"],
      [1, "Requirements"], [2, "External Interfaces"], [2, "Quality of Service"], [3, "Performance"], [2, "Compliance"],
      [2, "Design and Implementation"], [3, "Maintainability"],
      [1, "Verification"], [1, "Appendixes"]
    ]
    expect(sections(rows)).toMatchObject({ Compliance: "fixed:5.4", "Design and Implementation": "fixed:5.4", Maintainability: "fixed:4.2.4" })
  })

  it("file trộn FPT + IEEE ⇒ khớp từng heading theo cả ngân hàng, nhãn mixed", () => {
    const rows: [number, string][] = [
      [1, "Record of Changes"], [1, "Introduction"], [2, "Document Purpose"], [2, "References"], [2, "Document Conventions"],
      [1, "User Requirements"], [2, "Actors"], [2, "Use Cases"], [3, "Use Case Diagram"], [3, "Use Case Descriptions"],
      [1, "Functional Requirements"], [2, "System Functional Overview"], [3, "Screens Flow"], [3, "Screen Authorization"], [2, "Course enrollment"],
      [1, "Quality of Service"], [2, "Observability"], [2, "Availability"], [1, "Verification"]
    ]
    expect(detectTemplateFamily(outline(rows))).toBe("mixed")
    expect(sections(rows)).toMatchObject({
      "Record of Changes": "fixed:I",
      "Document Purpose": "fixed:1",
      References: "slot:references",
      Actors: "fixed:2.1",
      "Use Case Descriptions": "fixed:2.2.2",
      "Screen Authorization": "fixed:3.1.3",
      "Course enrollment": "feature:@",
      "Quality of Service": "group:4.2",
      Observability: "fixed:4.2.4",
      Availability: "fixed:4.2.2",
      Verification: "slot:verification"
    })
  })

  it("plan §2.5: Purpose / Scope / Operating Environment ưu tiên phần nhỏ; file có heading nhận Tổng quan ⇒ về Tổng quan (không in hai lần)", () => {
    expect(sections([[1, "Purpose"], [1, "Scope"], [1, "Operating Environment"], [1, "Actors"]])).toMatchObject({
      Purpose: "slot:vision",
      Scope: "slot:scope",
      "Operating Environment": "slot:platforms"
    })
    expect(sections([[1, "Introduction"], [2, "Purpose"], [2, "Scope"], [1, "Operating Environment"]])).toMatchObject({
      Introduction: "fixed:1",
      Purpose: "fixed:1",
      Scope: "fixed:1",
      "Operating Environment": "slot:platforms"
    })
  })

  it("tên trùng tách theo mục cha: Overview trong Introduction = tổng quan tài liệu (giữ nguyên), đứng riêng = tổng quan sản phẩm", () => {
    expect(sections([[1, "Introduction"], [2, "Purpose"], [2, "Overview"]]).Overview).toBe("unmapped")
    expect(sections([[1, "Overview"], [1, "Actors"]]).Overview).toBe("fixed:1")
  })
})

describe("FLF-363 - nội dung dưới heading (D1–D2)", () => {
  const table = (n: number, rows: string[][]): ProfileBlock => ({ block_id: `B${String(n).padStart(4, "0")}`, kind: "table", level: null, text: "", rows })
  const para = (n: number, text: string): ProfileBlock => ({ block_id: `B${String(n).padStart(4, "0")}`, kind: "paragraph", level: null, text })
  const actors = [["Actor", "Description"], ["Student", "Đăng ký môn học"], ["Admin", "Quản trị"]]
  const byId = (blocks: ProfileBlock[]) => Object.fromEntries(matchProfile(blocks).heading_map.map((h) => [h.block_id, h]))

  it("Product Perspective chứa bảng tác nhân, file không có mục Tác nhân ⇒ vào Tác nhân, độ tin 0.75, ghi content_mismatch", () => {
    const map = byId([heading(1, 1, "Introduction"), heading(2, 2, "Product Perspective"), table(3, actors), heading(4, 1, "Glossary")])
    expect(map.B0002).toMatchObject({
      section_id: "fixed:2.1",
      confidence: 0.75,
      content_mismatch: { by_title: "fixed:1", by_content: "fixed:2.1" }
    })
  })

  it("file đã có mục Tác nhân ⇒ bảng tác nhân trong Product Perspective chỉ là ngữ cảnh, không đổi", () => {
    const map = byId([heading(1, 1, "Product Perspective"), table(2, actors), heading(3, 1, "Actors"), table(4, actors)])
    expect(map.B0001).toMatchObject({ section_id: "slot:context", confidence: 1 })
    expect(map.B0001.content_mismatch).toBeUndefined()
  })

  it("bảng chỉ có Name / Description không đủ để đổi mục", () => {
    const map = byId([heading(1, 1, "Product Perspective"), table(2, [["Name", "Description"], ["Payment gateway", "VNPay"]])])
    expect(map.B0001.section_id).toBe("slot:context")
  })

  it("heading không khớp tên mà nội dung rõ (bảng thuật ngữ, mã BR) ⇒ đề xuất mục đó, độ tin 0.75, không content_mismatch", () => {
    const map = byId([
      heading(1, 1, "Words we use"), table(2, [["Term", "Definition"], ["SRS", "Software Requirements Specification"]]),
      heading(3, 1, "Team notes"), para(4, "BR-01: Học viên chỉ đăng ký tối đa 5 môn."), para(5, "BR-02: Hạn đăng ký là thứ Sáu.")
    ])
    expect(map.B0001).toMatchObject({ section_id: "fixed:5.5", confidence: 0.75 })
    expect(map.B0003).toMatchObject({ section_id: "fixed:5.1", confidence: 0.75 })
    expect(map.B0001.content_mismatch).toBeUndefined()
  })

  // Lỗi #2 test FLF-447: "3.1.3 Phân quyền màn hình" với ô tiếng Việt bị đổi sang 3.1.2 (bảng màn hình) ⇒ mất phân quyền
  const permissionRows = [
    ["Màn hình", "Người mua", "Người bán", "Quản trị viên"],
    ["Danh sách sản phẩm", "Xem", "Xem / Sửa", "Xem / Ẩn"],
    ["Quản lý đơn hàng", "Xem đơn của mình", "Xác nhận / Giao", "Xem tất cả"],
    ["Duyệt hồ sơ HTX", "Không", "Nộp hồ sơ", "Duyệt / Từ chối"]
  ]

  it("3.1.3 Phân quyền màn hình + ma trận ô tiếng Việt ⇒ giữ fixed:3.1.3, cột vai trò map vào permissions", () => {
    const blocks = [heading(1, 1, "3. Yêu cầu chức năng"), heading(2, 2, "3.1.3 Phân quyền màn hình"), table(3, permissionRows), heading(4, 2, "3.2 Chi tiết Use Case")]
    const result = matchProfile(blocks)
    const map = Object.fromEntries(result.heading_map.map((h) => [h.block_id, h]))
    expect(map.B0002).toMatchObject({ section_id: "fixed:3.1.3" })
    expect(map.B0002.content_mismatch).toBeUndefined()
    expect(result.table_map.filter((c) => c.block_id === "B0003").map((c) => c.field_path)).toEqual([
      "permissions[].screen_id",
      "permissions[].role_id",
      "permissions[].role_id",
      "permissions[].role_id"
    ])
  })

  it("bảng dưới 3.1.3 trông như bảng màn hình (ô vai trò không nhận ra) vẫn không kéo heading sang 3.1.2", () => {
    const rows = [["Màn hình", "Người mua", "Người bán"], ["Danh sách sản phẩm", "Được phép", "Hạn chế"], ["Giỏ hàng", "Được phép", "Hạn chế"]]
    const map = byId([heading(1, 1, "3. Yêu cầu chức năng"), heading(2, 2, "3.1.3 Phân quyền màn hình"), table(3, rows), heading(4, 2, "3.2 Chi tiết Use Case")])
    expect(map.B0002).toMatchObject({ section_id: "fixed:3.1.3" })
    expect(map.B0002.content_mismatch).toBeUndefined()
  })

  it("nội dung khớp mục theo tên (bảng use case dưới Use Case Diagram) ⇒ giữ nguyên", () => {
    const map = byId([heading(1, 1, "Use Case Diagram"), table(2, [["Use Case ID", "Use Case Name", "Actor"], ["UC-01", "Login", "User"]])])
    expect(map.B0001).toMatchObject({ section_id: "fixed:2.2.1", confidence: 1 })
  })
})

describe("FLF-364 → FLF-459 - chữ hướng dẫn của mẫu theo lớp (ngoặc một mình chưa đủ)", () => {
  const block = (n: number, kind: ProfileBlock["kind"], text: string, extra: Partial<ProfileBlock> = {}): ProfileBlock => ({
    block_id: `B${String(n).padStart(4, "0")}`,
    kind,
    level: null,
    text,
    ...extra
  })

  it("giữ nguyên văn (không cắt 400); chỉ đoạn / ô từ 2 dấu hiệu; ngoặc trong câu, ngoặc một mình, câu mô tả một mình là nội dung", () => {
    const long = `[${"Mô tả chi tiết phạm vi. ".repeat(40).trim()}]`
    const blocks: ProfileBlock[] = [
      heading(1, 1, "Product Scope"),
      block(2, "paragraph", long, { guidance_format: true, guidance_signals: ["italic"] }),
      block(3, "paragraph", "Hệ thống quản lý học sinh {ghi rõ trường áp dụng}."),
      block(4, "paragraph", "This section describes the scope (phiên bản 1)."),
      block(5, "paragraph", "[Mục này mô tả phạm vi áp dụng của hệ thống]"),
      heading(6, 1, "Actors"),
      block(7, "table", "", { rows: [["Actor", "Description"], ["[Tên tác nhân]", "[This section describes the role of the actor]"]] })
    ]
    const g = guidanceByHeading(blocks)
    expect(g.get("B0001")?.text.length).toBeGreaterThan(400)
    // FLF-459 (đảo FLF-364): ngoặc trong câu có chữ thật chỉ là một dấu hiệu ⇒ nội dung thật
    expect(g.get("B0001")?.text).not.toContain("ghi rõ trường áp dụng")
    expect(g.get("B0001")?.text).not.toContain("This section describes")
    expect(g.get("B0001")?.text).toContain("Mục này mô tả phạm vi áp dụng của hệ thống")
    expect(g.get("B0001")).toMatchObject({ by: "brackets+format", blocks: ["B0002", "B0005"] })
    // Ô "[Tên tác nhân]" chỉ có ngoặc ⇒ lớp 4, không phải hướng dẫn; ngoặc + câu mô tả ⇒ hướng dẫn
    expect(g.get("B0006")).toMatchObject({ text: "This section describes the role of the actor", by: "brackets", blocks: ["B0007"] })

    const profile = matchProfile(blocks)
    const scope = profile.heading_map.find((h) => h.block_id === "B0001")!
    expect(scope).toMatchObject({ guidance_by: "brackets+format", guidance_blocks: ["B0002", "B0005"] })
    expect(profile.table_map.filter((t) => t.block_id === "B0007").map((t) => [t.header, t.guidance ?? null])).toEqual([
      ["Actor", null],
      ["Description", "This section describes the role of the actor"]
    ])
  })

  it("FLF-459: chỉ có ngoặc ⇒ không là hướng dẫn (chuyển lớp 4); ngoặc + in nghiêng ⇒ hướng dẫn; kiểu chữ một mình ⇒ nội dung", () => {
    const only = guidanceByHeading([heading(1, 1, "Purpose"), block(2, "paragraph", "[Describe the purpose of the document]")])
    expect(only.has("B0001")).toBe(false)
    const italic = guidanceByHeading([
      heading(1, 1, "Purpose"),
      block(2, "paragraph", "[Describe the purpose of the document]", { guidance_format: true, guidance_signals: ["italic"] })
    ])
    expect(italic.get("B0001")).toMatchObject({ text: "Describe the purpose of the document", blocks: ["B0002"] })
    const g = guidanceByHeading([heading(1, 1, "Purpose"), block(2, "paragraph", "Tài liệu dành cho giáo viên.", { guidance_format: true, guidance_signals: ["italic"] })])
    expect(g.has("B0001")).toBe(false)
  })

  it("FLF-459: file mẫu (đăng thư viện / mẫu đích đổi mẫu) giữ luật ngoặc — nguồn câu hướng dẫn của mẫu đã biết", () => {
    const blocks = [heading(1, 1, "Actors"), block(2, "table", "", { rows: [["Actor", "Description"], ["[Tên tác nhân]", "x"]] }), block(3, "paragraph", "[Describe the actors]")]
    expect(guidanceByHeading(blocks, { templateFile: true }).get("B0001")).toMatchObject({ text: "Tên tác nhân Describe the actors", blocks: ["B0002", "B0003"] })
    expect(guidanceByHeading(blocks).has("B0001")).toBe(false)
    expect(matchProfile(blocks, { templateFile: true }).table_map.find((t) => t.column_index === 0)?.guidance).toBe("Tên tác nhân")
  })

  it("FLF-459: bản ghi cũ chỉ có guidance_format (trước khi tách từng kiểu chữ) ⇒ kiểu chữ tính là một dấu hiệu", () => {
    const g = guidanceByHeading([heading(1, 1, "Purpose"), block(2, "paragraph", "[Describe the purpose of the document]", { guidance_format: true })])
    expect(g.get("B0001")?.blocks).toEqual(["B0002"])
  })

  it("FLF-459: màu khác xám / xanh (đỏ) ⇒ guidance_format nhưng không có dấu hiệu màu ⇒ ngoặc vẫn một mình", () => {
    const g = guidanceByHeading([heading(1, 1, "Purpose"), block(2, "paragraph", "[Describe the purpose of the document]", { guidance_format: true, guidance_signals: [] })])
    expect(g.has("B0001")).toBe(false)
  })
})

describe("FLF-362 - nhãn số Word đi theo heading_map", () => {
  it("heading có number_label ⇒ heading_map mang number_label, heading_text giữ nguyên chữ; heading không nhãn ⇒ không có field", () => {
    const blocks: ProfileBlock[] = [
      { block_id: "B0001", kind: "heading", level: 1, text: "Product Overview", number_label: "1." },
      { block_id: "B0002", kind: "heading", level: 2, text: "2.1 Actors" }
    ]
    const map = Object.fromEntries(matchProfile(blocks).heading_map.map((h) => [h.block_id, h]))
    expect(map.B0001).toMatchObject({ heading_text: "Product Overview", number_label: "1." })
    expect(map.B0002.number_label).toBeUndefined()
  })
})

describe("FLF-343 - tín hiệu heading, tự nhận mapping độ tin thấp", () => {
  it("detectorCap: style / outline không giới hạn; số mục gõ tay 0.75, có in đậm 0.9, trùng mục lục 0.95; numPr / format in đậm 0.85", () => {
    expect(detectorCap("style")).toBe(1)
    expect(detectorCap("numbering_pattern")).toBe(0.75)
    expect(detectorCap("numbering_pattern", ["bold"])).toBe(0.9)
    expect(detectorCap("numbering_pattern", ["toc"])).toBe(0.95)
    expect(detectorCap("toc")).toBe(0.95)
    expect(detectorCap("numbering", ["bold", "numpr"])).toBe(0.85)
    expect(detectorCap("format", ["large"])).toBe(0.75)
    expect(detectorCap("format", ["bold", "large"])).toBe(0.85)
  })

  it("FLF-363: auto_number (số Word tự sinh) không tham gia chấm - heading vào đúng mục theo tên, heading_text giữ nguyên chữ", () => {
    const blocks = [
      { block_id: "B0001", kind: "heading" as const, level: 1, text: "Functional Requirements", heading_detector: "numbering" as const, heading_signals: ["bold", "numpr"] as const, auto_number: "3" },
      { block_id: "B0002", kind: "heading" as const, level: 2, text: "Authentication", heading_detector: "numbering" as const, heading_signals: ["bold", "numpr"] as const, auto_number: "3.2" },
      { block_id: "B0003", kind: "heading" as const, level: 1, text: "Requirement Appendix", heading_detector: "numbering" as const, heading_signals: ["bold", "numpr"] as const, auto_number: "5" },
      { block_id: "B0004", kind: "heading" as const, level: 2, text: "Business Rules", heading_detector: "numbering" as const, heading_signals: ["bold", "numpr"] as const, auto_number: "5.1" }
    ]
    const map = matchHeadings(blocks.map((b) => ({ ...b, heading_signals: [...b.heading_signals] })))
    expect(map.map((h) => [h.heading_text, h.section_id.replace(/@B\d+/, "@")])).toEqual([
      ["Functional Requirements", "group:3"],
      ["Authentication", "feature:@"],
      ["Requirement Appendix", "group:5"],
      ["Business Rules", "fixed:5.1"]
    ])
    expect(Math.max(...map.map((h) => h.confidence))).toBeLessThanOrEqual(0.85)
  })

  it("autoConfirmMapping: mục độ tin < 0.8 chưa xác nhận ⇒ confirmed + auto_confirmed, giữ độ tin; mục chắc / đã xác nhận không đổi", () => {
    const profile: { heading_map: HeadingMapEntry[]; table_map: TableMapEntry[] } = {
      heading_map: [
        { block_id: "B0001", heading_text: "x", section_id: "fixed:1", confidence: 0.6, detected_by: "numbering_pattern", confirmed: false },
        { block_id: "B0002", heading_text: "y", section_id: "fixed:2.1", confidence: 0.95, detected_by: "style" as const, confirmed: false },
        { block_id: "B0003", heading_text: "z", section_id: "fixed:5.1", confidence: 0.5, detected_by: "user" as const, confirmed: true }
      ],
      table_map: [{ block_id: "B0009", column_index: 0, header: "ID", field_path: "use_cases[].id", confidence: 0.7, confirmed: false }]
    }
    expect(autoConfirmMapping(profile)).toBe(2)
    expect(profile.heading_map.map((h) => [h.confirmed, h.auto_confirmed ?? false, h.confidence])).toEqual([
      [true, true, 0.6],
      [false, false, 0.95],
      [true, false, 0.5]
    ])
    expect(profile.table_map[0]).toMatchObject({ confirmed: true, auto_confirmed: true, confidence: 0.7 })
    expect(needsMappingReview(profile)).toBe(false)
  })
})

describe("FLF-364 - nhận phần theo chữ hướng dẫn (sau tên, trước nội dung)", () => {
  // FLF-459: chữ hướng dẫn phải đủ 2 dấu hiệu (ngoặc + in nghiêng) — ngoặc một mình là lớp 4, không dùng để nhận phần
  const para = (n: number, text: string, extra: Partial<ProfileBlock> = { guidance_format: true, guidance_signals: ["italic"] }): ProfileBlock => ({
    block_id: `B${String(n).padStart(4, "0")}`,
    kind: "paragraph",
    level: null,
    text,
    ...extra
  })

  it("FLF-459: hướng dẫn chỉ có ngoặc (lớp 4) ⇒ không dùng để nhận phần", () => {
    const map = matchHeadings([heading(1, 1, "Nguồn trích dẫn"), para(2, "[Liệt kê mọi tài liệu tham khảo: tên, mã, ngày phát hành]", {})])
    expect(map[0].template_section ?? null).toBeNull()
  })

  it("heading lạ, hướng dẫn nhắc đúng một phần ⇒ nhận phần đó, độ tin 0.7; nhắc nhiều phần / không nhắc ⇒ giữ nguyên", () => {
    const map = Object.fromEntries(
      matchHeadings([
        heading(1, 1, "Nguồn trích dẫn"), para(2, "[Liệt kê mọi tài liệu tham khảo: tên, mã, ngày phát hành]"),
        heading(3, 1, "Kế hoạch đào tạo"), para(4, "[Mô tả user characteristics và business rules của hệ thống]"),
        heading(5, 1, "Ghi chú"), para(6, "[Ghi chú tự do]")
      ]).map((h) => [h.heading_text, h])
    )
    expect(map["Nguồn trích dẫn"]).toMatchObject({ section_id: "slot:references", confidence: 0.7, template_section: "part:ieee:references" })
    expect(map["Kế hoạch đào tạo"].template_section ?? null).toBeNull()
    expect(map["Ghi chú"].template_section ?? null).toBeNull()
  })

  it("tên khớp chắc thắng hướng dẫn", () => {
    const map = matchHeadings([heading(1, 1, "Glossary"), para(2, "[Liệt kê tài liệu tham khảo dùng thuật ngữ]")])
    expect(map[0]).toMatchObject({ section_id: "fixed:5.5", confidence: 1 })
  })
})

describe("FLF-459 - gắn lớp chữ hướng dẫn cho block lúc import", () => {
  const b = (n: number, kind: ProfileBlock["kind"], text: string, extra: Partial<ProfileBlock> = {}): ProfileBlock => ({
    block_id: `B${String(n).padStart(4, "0")}`,
    kind,
    level: kind === "heading" ? 1 : null,
    text,
    ...extra
  })

  it("lớp 1 / 2 / 3 / 4 theo dấu hiệu; heading, bảng, đoạn không dấu hiệu không gắn; chữ giữ nguyên", () => {
    const known = knownGuidanceMatcher(["[Provide the descriptions for the screens in the Screens Flow above]"])
    const blocks = classifyGuidance(
      [
        b(1, "heading", "[Screen Descriptions]"),
        b(2, "paragraph", "Bấm để nhập", { guidance_certain: "placeholder" }),
        b(3, "paragraph", "Provide the descriptions for the screens in the Screens Flow above"),
        b(4, "paragraph", "[Describe the screens]", { guidance_format: true, guidance_signals: ["italic"] }),
        b(5, "paragraph", "[Describe the screens]"),
        b(6, "table_cell", "[Tên màn hình]"),
        b(7, "paragraph", "Màn hình đăng nhập cho giáo viên."),
        b(8, "table", "[x] | [y]", { rows: [["[x]", "[y]"]] })
      ],
      known
    )
    expect(blocks.map((x) => [x.block_id, x.guidance_layer ?? null, x.guidance_by ?? null])).toEqual([
      ["B0001", null, null],
      ["B0002", 1, ["placeholder"]],
      ["B0003", 2, ["known"]],
      ["B0004", 3, ["italic", "brackets"]],
      ["B0005", 4, ["brackets"]],
      ["B0006", 4, ["brackets"]],
      ["B0007", null, null],
      ["B0008", null, null]
    ])
    expect(blocks[4].text).toBe("[Describe the screens]")
  })

  it("lớp 2 nhận câu của mẫu đã biết làm chữ hướng dẫn của heading dù không ngoặc, không kiểu chữ", () => {
    const known = knownGuidanceMatcher(["Liệt kê mọi tác nhân của hệ thống và vai trò của từng tác nhân"])
    const blocks = classifyGuidance([b(1, "heading", "Actors"), b(2, "paragraph", "Liệt kê mọi tác nhân của hệ thống và vai trò của từng tác nhân")], known)
    expect(guidanceByHeading(blocks).get("B0001")?.blocks).toEqual(["B0002"])
    expect(guidanceByHeading([b(1, "heading", "Actors"), b(2, "paragraph", "Liệt kê mọi tác nhân của hệ thống và vai trò của từng tác nhân")]).has("B0001")).toBe(false)
  })
})

describe("gợi ý mục thay thế cho heading chưa chắc (đổi mẫu, tab Mục điền)", () => {
  it("heading độ tin thấp ⇒ tối đa 3 gợi ý khác mục hiện tại, điểm giảm dần, kèm tên chuẩn khớp; autoConfirm giữ gợi ý", () => {
    const profile = matchProfile([heading(1, 1, "Users and Actors")], { fixedTemplate: true })
    autoConfirmMapping(profile)
    const h = profile.heading_map[0]
    expect(h).toMatchObject({ section_id: "fixed:2.1", auto_confirmed: true })
    expect(h.alternatives!.length).toBeGreaterThanOrEqual(1)
    expect(h.alternatives!.length).toBeLessThanOrEqual(3)
    expect(h.alternatives!.map((a) => a.section_id)).not.toContain("fixed:2.1")
    expect(h.alternatives![0]).toMatchObject({ section_id: "fixed:3.1.2", matched_title: "User Interfaces" })
    const scores = h.alternatives!.map((a) => a.score)
    expect([...scores].sort((a, b) => b - a)).toEqual(scores)
  })

  it("heading chắc chắn (không tự nhận) ⇒ autoConfirm bỏ gợi ý", () => {
    const profile = matchProfile([heading(1, 1, "Overview"), heading(2, 1, "Quality Requirements")])
    autoConfirmMapping(profile)
    expect(profile.heading_map.every((h) => h.alternatives === undefined)).toBe(true)
  })
})

describe("withoutSlotOverlaps - một phần dữ liệu chỉ in một lần", () => {
  const entry = (block_id: string, heading_text: string, section_id: string, confidence = 1): HeadingMapEntry => ({
    block_id, heading_text, section_id, confidence, detected_by: "style", confirmed: false, template_section: null
  })

  it("heading nhận phần nhỏ của mục mà heading khác đã nhận cả mục ⇒ về không khớp, phần nhỏ thành gợi ý", () => {
    const out = withoutSlotOverlaps([entry("B1", "1 Product Overview", "fixed:1"), entry("B2", "2 Product Goals", "slot:goals", 0.9), entry("B3", "3 Assumptions", "slot:assumptions")])
    expect(out[0].section_id).toBe("fixed:1")
    expect(out[1]).toMatchObject({ section_id: "unmapped", template_section: null })
    expect(out[1].alternatives?.[0]).toMatchObject({ section_id: "slot:goals" })
    expect(out[2].section_id).toBe("slot:assumptions")
  })

  it("không có cặp trùng (hoặc ô có dữ liệu riêng) ⇒ giữ nguyên", () => {
    const entries = [entry("B1", "Design Constraints", "slot:constraints"), entry("B2", "Other NFR", "fixed:4.2.4"), entry("B3", "Purpose", "slot:vision")]
    expect(withoutSlotOverlaps(entries)).toBe(entries)
  })

  it("mẫu bắt buộc: Product Overview và Product Goals ngang cấp ⇒ mapping không còn cặp trùng", () => {
    const blocks = [heading(1, 1, "1 Introduction"), heading(2, 1, "2 Purpose"), heading(3, 1, "3 User Requirements")]
    // Như `parseImport`: khớp xong mới khử cặp trùng
    const matched = matchProfile(blocks, { fixedTemplate: true })
    expect(matched.heading_map.map((h) => h.section_id)).toEqual(expect.arrayContaining(["fixed:1", "slot:vision"]))
    const profile = { ...matched, heading_map: withoutSlotOverlaps(matched.heading_map) }
    const ids = profile.heading_map.map((h) => h.section_id)
    expect(ids.includes("fixed:1") && ids.includes("slot:vision")).toBe(false)
    // Heading bị gỡ thành mục "được đề xuất", vẫn giữ phần nhỏ làm gợi ý sau khi tự nhận
    autoConfirmMapping(profile)
    const purpose = profile.heading_map.find((h) => h.heading_text === "2 Purpose")!
    expect(purpose).toMatchObject({ section_id: "unmapped", auto_confirmed: true })
    expect(purpose.alternatives?.map((a) => a.section_id)).toContain("slot:vision")
  })
})
