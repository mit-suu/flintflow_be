import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import { REQUIRED_FIXED_SECTION_IDS } from "../spine/section-registry.js"
import type { Spine } from "../spine/spine.types.js"
import type { LayoutEntry } from "./template-profile.model.js"
import { compareTargetStructure } from "./target-structure.js"

const entry = (order: number, section_id: string, heading_text: string, level = 1): LayoutEntry => ({ order, section_id, heading_text, level })

const spineWith = (over: Partial<Spine> = {}): Spine => ({ ...createEmptySpine({ name: "Thư viện" }), ...over })

describe("compareTargetStructure (FLF-336 I-5 - so cấu trúc đích)", () => {
  it("ý định tự do, file thiếu mục ⇒ chế độ 4: mục FPT bắt buộc có chữ / dữ liệu là present, còn lại missing; FLF-463: mục riêng trống là missing; FLF-455: heading dự toán chi phí là out_of_scope theo 29148", () => {
    const layout = [entry(0, "fixed:1", "1. Tổng quan"), entry(1, "fixed:3.1.1", "3.1.1 Luồng màn"), entry(2, "custom:CS01", "Phụ lục Dự toán"), entry(3, "custom:CS03", "Phụ lục Ghi chú")]
    const spine = spineWith({ screens: [{ id: "S01", feature_id: "F01", name: "Trang chủ", description: "", flow_to: [], is_popup: false } as never] })
    const result = compareTargetStructure(layout, new Set(["fixed:1"]), spine, "free", "2026-10-27T00:00:00.000Z")
    expect(result).toMatchObject({ target: "fpt", intent: "free", resolved_mode: 4, compared_at: "2026-10-27T00:00:00.000Z" })
    const byId = new Map(result.sections.map((s) => [s.section_id, s]))
    expect(byId.get("fixed:1")).toMatchObject({ status: "present", title: "1. Tổng quan" })
    expect(byId.get("fixed:2.1")?.status).toBe("missing")
    // FLF-463 (đảo FLF-411): heading riêng của file không tự thành Ngoài phạm vi; FLF-455: chỉ khi loại nội dung ngoài 29148 (dự toán)
    expect(byId.get("custom:CS01")).toMatchObject({ status: "out_of_scope", title: "Phụ lục Dự toán", owner_steps: [] })
    expect(byId.get("custom:CS03")).toMatchObject({ status: "missing", title: "Phụ lục Ghi chú" })
    expect(result.missing).toContain("fixed:2.1")
    expect(result.missing).not.toContain("fixed:1")
    expect(result.missing).not.toContain("custom:CS01")
    // Mỗi mục FPT bắt buộc xuất hiện đúng một lần, kèm bước sở hữu
    expect(result.sections.filter((s) => s.status === "out_of_scope").map((s) => s.section_id)).toEqual(["custom:CS01"])
    const fpt = result.sections.filter((s) => !s.section_id.startsWith("custom:")).map((s) => s.section_id)
    expect(fpt.length).toBe(new Set(fpt).size)
    expect([...fpt].sort()).toEqual([...REQUIRED_FIXED_SECTION_IDS].sort())
    expect(byId.get("fixed:2.1")?.owner_steps.length).toBeGreaterThan(0)
  })

  it("FLF-362: tiêu đề mục (bước 3 \"Đọc file & tạo bản gốc\") kèm số Word tự đánh của file; chữ đã gõ số tay giữ nguyên", () => {
    const layout = [{ ...entry(0, "fixed:1", "Tổng quan"), number_label: "1." }, { ...entry(1, "fixed:2.1", "2.1 Tác nhân", 2), number_label: "9.9" }]
    const byId = new Map(compareTargetStructure(layout, new Set(["fixed:1"]), spineWith(), "free").sections.map((s) => [s.section_id, s.title]))
    expect(byId.get("fixed:1")).toBe("1. Tổng quan")
    expect(byId.get("fixed:2.1")).toBe("2.1 Tác nhân")
  })

  it("đủ cấu trúc đích ⇒ chế độ 1, không missing", () => {
    const layout = REQUIRED_FIXED_SECTION_IDS.map((id, i) => entry(i, id, id))
    const result = compareTargetStructure(layout, new Set(REQUIRED_FIXED_SECTION_IDS), spineWith(), "free")
    expect(result.resolved_mode).toBe(1)
    expect(result.missing).toEqual([])
  })

  it("ý định theo mẫu cố định: đích là chính heading của file; heading trống ⇒ missing ⇒ chế độ 3; không có out_of_scope, không thêm mục FPT thiếu", () => {
    const layout = [entry(0, "group:2", "Chương 2", 1), entry(1, "fixed:1", "Chương 1 Giới thiệu", 1), entry(2, "custom:CS02", "Chương 3 Dự toán", 1), entry(3, "fixed:2.1", "2.1 Tác nhân", 2)]
    const result = compareTargetStructure(layout, new Set(["fixed:1", "custom:CS02"]), spineWith(), "fixed")
    expect(result).toMatchObject({ target: "template", resolved_mode: 3, missing: ["fixed:2.1"] })
    expect(result.sections.map((s) => [s.section_id, s.status])).toEqual([
      ["fixed:1", "present"],
      ["custom:CS02", "present"],
      ["fixed:2.1", "missing"]
    ])
    expect(result.sections.some((s) => s.section_id === "fixed:5.1")).toBe(false)
  })

  it("mẫu cố định: phần nối (mục riêng tiêu đề rỗng dưới heading nhóm / khối không trích) không phải mục của mẫu ⇒ không thành dòng riêng", () => {
    const layout = [entry(0, "fixed:1", "Product Overview", 1), entry(1, "group:3.1", "Product Vision", 2), entry(2, "custom:CS01", "", 3), entry(3, "custom:CS02", "Known Risks", 2)]
    const result = compareTargetStructure(layout, new Set(), spineWith(), "fixed")
    expect(result.sections.map((s) => s.section_id)).toEqual(["fixed:1", "custom:CS02"])
    expect(result.missing).toEqual(["fixed:1", "custom:CS02"])
  })

  it("mẫu cố định: heading bao (mục riêng chỉ chứa mục con) trống không phải mục cần soạn; có chữ thật thì vẫn là mục", () => {
    const layout = [entry(0, "custom:CS01", "2 Overall Description", 1), entry(1, "fixed:2.1", "2.1 User Classes", 2), entry(2, "custom:CS02", "3 Notes", 1), entry(3, "custom:CS03", "3.1 Open Issues", 2)]
    const result = compareTargetStructure(layout, new Set(["custom:CS02"]), spineWith(), "fixed")
    expect(result.sections.map((s) => [s.section_id, s.status])).toEqual([
      ["fixed:2.1", "missing"],
      ["custom:CS02", "present"],
      ["custom:CS03", "missing"]
    ])
  })

  it("FLF-463 (đảo FLF-378 luồng C): khung mẫu giữ khung ⇒ mục đã viết vẫn present, chỉ mục trống missing; bỏ Record of Changes / mục lục trống", () => {
    const layout = [
      entry(0, "fixed:I", "Record of Changes", 1),
      entry(1, "custom:TOC", "Table of Contents", 1),
      entry(2, "fixed:1", "1. Giới thiệu", 1),
      entry(3, "custom:CS02", "2 Ghi chú nhóm", 1)
    ]
    const result = compareTargetStructure(layout, new Set(["fixed:1"]), spineWith({ actors: [{ id: "A01" } as never] }), "fixed")
    expect(result).toMatchObject({ target: "template", resolved_mode: 3, missing: ["custom:CS02"] })
    expect(result.sections.map((s) => [s.section_id, s.status])).toEqual([
      ["fixed:1", "present"],
      ["custom:CS02", "missing"]
    ])
    expect(result.sections.find((s) => s.section_id === "custom:CS02")?.owner_steps.length).toBeGreaterThan(0)
  })

  it("FLF-463: mục Bỏ chữ (`emptied`) tính là còn trống dù Spine có dữ liệu của mục từ chỗ khác; file đủ ⇒ chế độ 1", () => {
    const layout = [entry(0, "fixed:1", "1. Giới thiệu", 1), entry(1, "fixed:2.1", "2.1 Tác nhân", 2)]
    const spine = spineWith({ actors: [{ id: "A01", name: "Khách", description: "x" } as never] })
    const full = compareTargetStructure(layout, new Set(["fixed:1", "fixed:2.1"]), spine, "fixed")
    expect(full).toMatchObject({ resolved_mode: 1, missing: [] })
    const dropped = compareTargetStructure(layout, new Set(["fixed:1"]), spine, "fixed", undefined, { emptied: new Set(["fixed:2.1"]) })
    expect(dropped).toMatchObject({ resolved_mode: 3, missing: ["fixed:2.1"] })
  })

  it("mẫu cố định - heading tính năng chỉ chứa chức năng con là heading bao: không xếp mục; chức năng con xếp theo nội dung", () => {
    const layout = [
      entry(0, "feature:F-3.2", "3.2 Course Registration", 2),
      entry(1, "function:FR-3.2.1", "3.2.1 Register for course sections", 3),
      entry(2, "feature:F-3.3", "3.3 Attendance", 2),
      entry(3, "function:FR-3.3.1", "3.3.1 Take attendance", 3),
      entry(4, "fixed:4.2.3", "4 Performance", 2)
    ]
    const result = compareTargetStructure(layout, new Set(["function:FR-3.2.1"]), spineWith(), "fixed")
    expect(result.sections.map((s) => [s.section_id, s.status])).toEqual([
      ["function:FR-3.2.1", "present"],
      ["function:FR-3.3.1", "missing"],
      ["fixed:4.2.3", "missing"]
    ])
  })

  it("FLF-379: mẫu cố định - Record of Changes / Revision History tự sinh, không thành mục \"Sẽ soạn\"", () => {
    const layout = [entry(0, "fixed:I", "Revision History", 1), entry(1, "fixed:1", "Introduction", 1)]
    const result = compareTargetStructure(layout, new Set(["fixed:1"]), spineWith(), "fixed")
    expect(result.sections.map((s) => s.section_id)).toEqual(["fixed:1"])
    expect(result.resolved_mode).toBe(1)
  })
})

describe("FLF-411 isNonDraftHeading - heading chỗ điền của mẫu", () => {
  it("'4.2.4 …' không phải mục cần soạn; khung tính năng / chức năng <<…>> vẫn là chỗ in tính năng thật", async () => {
    const { isNonDraftHeading } = await import("./target-structure.js")
    expect(isNonDraftHeading("custom:CS09", "4.2.4 …")).toBe(true)
    expect(isNonDraftHeading("custom:CS10", "5.3 …")).toBe(true)
    expect(isNonDraftHeading("feature:@B0141", "3.2 <<Feature Name 1>>")).toBe(false)
    expect(isNonDraftHeading("fixed:4.2.3", "4.2.3 Performance")).toBe(false)
  })
})

describe("FLF-463 bảng cấu trúc đích (business-flow §1 \"Khi tạo dự án → Cấu trúc đích\")", () => {
  // File: 1 Giới thiệu (đã viết) · 2.1 Tác nhân (trống) · Ghi chú nhóm (mục riêng, đã viết) · Phụ lục (mục riêng, trống)
  const layout = [
    entry(0, "fixed:1", "1 Giới thiệu", 1),
    entry(1, "fixed:2.1", "2.1 Tác nhân", 2),
    entry(2, "custom:CS01", "3 Ghi chú nhóm", 1),
    entry(3, "custom:CS02", "4 Phụ lục", 1)
  ]
  const written = new Set(["fixed:1", "custom:CS01"])

  it("có file, không tick (fixed): đích = khung của chính file; mục mẫu chuẩn file không có không vào đích", () => {
    const r = compareTargetStructure(layout, written, spineWith(), "fixed")
    expect(r).toMatchObject({ target: "template", resolved_mode: 3 })
    expect(r.sections.map((s) => [s.section_id, s.status])).toEqual([
      ["fixed:1", "present"],
      ["fixed:2.1", "missing"],
      ["custom:CS01", "present"],
      ["custom:CS02", "missing"]
    ])
  })

  it("có file, có tick (free): đích = khung file cộng mục mẫu chuẩn còn thiếu; heading riêng của file là có / thiếu, không Ngoài phạm vi", () => {
    const r = compareTargetStructure(layout, written, spineWith(), "free")
    expect(r).toMatchObject({ target: "fpt", resolved_mode: 4 })
    const byId = new Map(r.sections.map((s) => [s.section_id, s.status]))
    expect(r.sections.slice(0, 4).map((s) => [s.section_id, s.status])).toEqual([
      ["fixed:1", "present"],
      ["fixed:2.1", "missing"],
      ["custom:CS01", "present"],
      ["custom:CS02", "missing"]
    ])
    for (const id of REQUIRED_FIXED_SECTION_IDS) expect(byId.has(id)).toBe(true)
    expect([...byId.values()]).not.toContain("out_of_scope")
    // Áp cả khi mọi mục đã Bỏ chữ: khung file (đều trống) + mẫu chuẩn tối thiểu
    const allDropped = compareTargetStructure(layout, new Set(), spineWith(), "free", undefined, { emptied: new Set(["fixed:1"]) })
    expect(allDropped.resolved_mode).toBe(4)
    expect(allDropped.sections.filter((s) => s.section_id.startsWith("custom:")).map((s) => s.status)).toEqual(["missing", "missing"])
    for (const id of REQUIRED_FIXED_SECTION_IDS) expect(allDropped.missing).toContain(id)
  })

  it("không có file (free, khung rỗng): đích = mẫu chuẩn FlintFlow tối thiểu", () => {
    const r = compareTargetStructure([], new Set(), spineWith(), "free")
    expect(r).toMatchObject({ target: "fpt", resolved_mode: 4 })
    expect(r.sections.map((s) => s.section_id)).toEqual([...REQUIRED_FIXED_SECTION_IDS])
  })
})

describe("FLF-455 / FLF-463: nhãn Ngoài phạm vi của nhóm và mục Bỏ chữ của heading bao", () => {
  it("mục riêng nằm dưới heading bao Ngoài phạm vi (Dự toán) thừa hưởng nhãn; mục cùng cấp sau đó thì không", () => {
    const layout = [
      entry(0, "fixed:1", "1 Giới thiệu", 1),
      entry(1, "custom:CS01", "2 Dự toán chi phí", 1),
      entry(2, "custom:CS02", "2.1 Nhân sự", 2),
      entry(3, "custom:CS03", "3 Ghi chú", 1)
    ]
    const result = compareTargetStructure(layout, new Set(["fixed:1", "custom:CS03", "custom:CS02"]), spineWith(), "fixed")
    const byId = new Map(result.sections.map((s) => [s.section_id, s.status]))
    expect(byId.get("custom:CS02")).toBe("out_of_scope")
    expect(byId.get("custom:CS03")).toBe("present")
  })

  it("heading bao có đoạn dẫn riêng bị Bỏ chữ ⇒ còn trống (missing), không biến mất ⇒ không ra bản gốc 0.1", () => {
    const layout = [entry(0, "custom:CS01", "2 Mô tả chung", 1), entry(1, "custom:CS02", "2.1 Bối cảnh", 2)]
    const withContent = new Set(["custom:CS01", "custom:CS02"])
    const kept = compareTargetStructure(layout, withContent, spineWith(), "fixed")
    expect(kept.missing).toEqual([])
    const dropped = compareTargetStructure(layout, withContent, spineWith(), "fixed", undefined, { emptied: new Set(["custom:CS01"]) })
    expect(dropped.missing).toEqual(["custom:CS01"])
    expect(dropped.resolved_mode).toBe(3)
  })
})

describe("FLF-460 nhãn Ngoài phạm vi tay lan xuống mục con (cùng quy tắc nhãn tự động)", () => {
  const statuses = (layout: LayoutEntry[], labels: Record<string, "in_scope" | "out_of_scope">) =>
    Object.fromEntries(
      compareTargetStructure(layout, new Set(), spineWith(), "free", undefined, { scopeLabels: new Map(Object.entries(labels)) })
        .sections.filter((s) => s.section_id.startsWith("custom:"))
        .map((s) => [s.section_id, s.status])
    )
  it("out_of_scope tay trên heading bao ⇒ mục con ngoài phạm vi; nhãn tay in_scope của mục con thắng; mục cùng cấp sau đó không bị ảnh hưởng", () => {
    const layout = [entry(0, "custom:CS01", "3 Phụ lục", 1), entry(1, "custom:CS02", "3.1 Ghi chú", 2), entry(2, "custom:CS03", "3.2 Khác", 2), entry(3, "custom:CS04", "4 Rủi ro", 1)]
    expect(statuses(layout, { "custom:CS01": "out_of_scope", "custom:CS03": "in_scope" })).toEqual({ "custom:CS02": "out_of_scope", "custom:CS03": "missing", "custom:CS04": "missing" })
  })
  it("in_scope tay trên mục cha tự xếp Ngoài phạm vi ⇒ mục con cũng trở lại, trừ mục con có nhãn out_of_scope tay", () => {
    const layout = [entry(0, "custom:CS01", "4 Chi phí dự kiến", 1), entry(1, "custom:CS02", "4.1 Chi tiết", 2), entry(2, "custom:CS03", "4.2 Dự toán", 2), entry(3, "custom:CS04", "5 Ghi chú", 1)]
    expect(statuses(layout, {})).toMatchObject({ "custom:CS02": "out_of_scope" })
    expect(statuses(layout, { "custom:CS01": "in_scope", "custom:CS03": "out_of_scope" })).toEqual({ "custom:CS02": "missing", "custom:CS03": "out_of_scope", "custom:CS04": "missing" })
  })
})

describe("FLF-454 mục bìa / mục lục dạng chữ tổ hợp (NFD)", () => {
  it("'Mục lục' / 'Trang bìa' NFD vẫn là mục tự sinh, không phải mục cần soạn", async () => {
    const { isDerivedHeading } = await import("./target-structure.js")
    expect(isDerivedHeading("custom:CS01", "Mục lục".normalize("NFD"))).toBe(true)
    expect(isDerivedHeading("custom:CS02", "Trang bìa".normalize("NFD"))).toBe(true)
  })
})

describe("mục Security của mẫu có dữ liệu khi bảo mật chỉ ở nfrs[security]", () => {
  const layout = [entry(0, "slot:security", "3.3.2 Bảo mật", 3)]
  const nfr = { id: "N31", category: "security" as const, statement: "ASVS level met.", kind: "quantitative" as const, metric: "ASVS requirements verified", threshold: "100 %", priority: null }

  it("có nfrs[security] ⇒ present; không có ⇒ missing", () => {
    const withNfr = compareTargetStructure(layout, new Set(), spineWith({ nfrs: [nfr] }), "fixed")
    expect(withNfr.sections.find((s) => s.section_id === "slot:security")?.status).toBe("present")
    const without = compareTargetStructure(layout, new Set(), spineWith(), "fixed")
    expect(without.sections.find((s) => s.section_id === "slot:security")?.status).toBe("missing")
  })
})

describe("danh mục hình / bảng Word tự sinh (Table of Figures, Table of Tables…)", () => {
  const listHeadings = [entry(90, "custom:TOF", "Table of Figures", 1), entry(91, "custom:TOT", "Table of Tables", 1)]

  it("không tick (fixed): file đủ nội dung, danh mục hình / bảng trống ⇒ chế độ 1, danh mục không thành mục cần soạn", () => {
    const layout = [...listHeadings, ...REQUIRED_FIXED_SECTION_IDS.map((id, i) => entry(i, id, id))]
    const result = compareTargetStructure(layout, new Set(REQUIRED_FIXED_SECTION_IDS), spineWith(), "fixed")
    expect(result.resolved_mode).toBe(1)
    expect(result.sections.map((s) => s.section_id)).not.toContain("custom:TOF")
    expect(result.sections.map((s) => s.section_id)).not.toContain("custom:TOT")
  })

  it("tick (free): thiếu 5.2 / 5.4 / 5.5 ⇒ chế độ 4, missing đúng ba mục đó", () => {
    const gaps = ["fixed:5.2", "fixed:5.4", "fixed:5.5"]
    const have = REQUIRED_FIXED_SECTION_IDS.filter((id) => !gaps.includes(id))
    const layout = [...listHeadings, ...have.map((id, i) => entry(i, id, id))]
    const result = compareTargetStructure(layout, new Set(have), spineWith(), "free")
    expect(result.resolved_mode).toBe(4)
    expect([...result.missing].sort()).toEqual(gaps)
  })

  it("các cách gọi khác (EN / VI) cũng là mục tự sinh; 'Danh mục bảng' có chữ thật vẫn là mục có, và AI rà soát vẫn rà nó", async () => {
    const { isNonDraftHeading, isDerivedHeading } = await import("./target-structure.js")
    for (const t of ["List of Figures", "List of Tables", "List of Illustrations", "Danh mục hình", "Danh mục hình ảnh", "Danh mục bảng", "Danh mục bảng biểu", "Danh sách hình", "Danh sách bảng", "Danh mục hình".normalize("NFD")]) {
      expect(isNonDraftHeading("custom:X", t)).toBe(true)
    }
    expect(isDerivedHeading("custom:X", "Danh mục bảng")).toBe(false)
    const layout = [entry(0, "custom:DMB", "Danh mục bảng", 1), entry(1, "fixed:1", "Introduction", 1)]
    const result = compareTargetStructure(layout, new Set(["custom:DMB", "fixed:1"]), spineWith(), "fixed")
    expect(result.sections.find((s) => s.section_id === "custom:DMB")?.status).toBe("present")
  })
})
