import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import { bindFixedTemplateHeadings, bindFixedTemplateSlots, isContentSlot, overlapsOf, slotHasData, slotOverlaps, suggestSlot, withSlotParents } from "./content-slots.js"

describe("content-slots (FLF-278 trên FLF-335/336)", () => {
  it("gợi ý theo tiêu đề mẫu IEEE; luật chặn cho mục Spine không có dữ liệu", () => {
    expect(suggestSlot("1.1 Purpose")).toBe("slot:vision")
    expect(suggestSlot("1.4 Product Scope")).toBe("slot:scope")
    expect(suggestSlot("2.5 Assumptions and Dependencies")).toBe("slot:assumptions")
    expect(suggestSlot("2.4 Operating Environment")).toBe("slot:platforms")
    expect(suggestSlot("1.6 References")).toBeNull()
    expect(suggestSlot("3.2 Hardware Interfaces")).toBeNull()
    expect(suggestSlot("Phạm vi dự án")).toBe("slot:scope")
    // QLHS 11/11: mục chỉ ghi "3.5.3 Triển khai" chứa sơ đồ triển khai; "3.5 Thiết kế và triển khai" thì không
    expect(suggestSlot("3.5.3 Triển khai")).toBe("slot:distribution")
    expect(suggestSlot("4.3 Deployment")).toBe("slot:distribution")
    expect(suggestSlot("3.5 Thiết kế và triển khai")).toBeNull()
  })

  it("chồng lấn với mục FPT cha; mục cha có mặt qua phần nhỏ", () => {
    expect(isContentSlot("slot:vision")).toBe(true)
    expect(overlapsOf("fixed:1")).toContain("slot:scope")
    expect(slotOverlaps(["fixed:1", "slot:scope", "fixed:2.1"])).toEqual([["fixed:1", "slot:scope"]])
    expect(slotOverlaps(["slot:vision", "slot:scope"])).toEqual([])
    // ràng buộc thiết kế có dữ liệu riêng (constraints[]), 4.2.4 không in nó
    expect(slotOverlaps(["fixed:4.2.4", "slot:constraints"])).toEqual([])
    expect(withSlotParents(["slot:risks"])).toEqual(new Set(["slot:risks", "fixed:5.4"]))
  })

  it("dữ liệu của từng phần nhỏ", () => {
    const spine = createEmptySpine({ name: "X" })
    expect(slotHasData(spine, "slot:vision")).toBe(false)
    spine.project.vision = "A bank app"
    spine.project.release_scope = { in: ["Transfers"], out: [] }
    expect(slotHasData(spine, "slot:vision")).toBe(true)
    expect(slotHasData(spine, "slot:scope")).toBe(true)
    expect(slotHasData(spine, "slot:risks")).toBe(false)
  })

  it("bindFixedTemplateHeadings: cha cùng mục / cùng mục cha của phần nhỏ với con ⇒ heading bao; anh em cùng mục không đổi", () => {
    const h = (heading_text: string, section_id: string, level: number) => ({ heading_text, section_id, level })
    const out = bindFixedTemplateHeadings([
      h("1. Introduction", "fixed:1", 1),
      h("1.1 Purpose", "fixed:1", 2),
      h("1.3 Definitions", "fixed:5.5", 2),
      h("3.1 External Interface Requirements", "fixed:4.1", 2),
      h("3.1.2 Software Interfaces", "fixed:4.1", 3),
      h("3.5.1 Reliability", "fixed:4.2.2", 3),
      h("3.5.2 Availability", "fixed:4.2.2", 3)
    ])
    expect(out.map((e) => e.section_id)).toEqual(["unmapped", "slot:vision", "fixed:5.5", "unmapped", "fixed:4.1", "fixed:4.2.2", "fixed:4.2.2"])
    // Thiếu cấp heading ⇒ chỉ gán phần nhỏ
    expect(bindFixedTemplateHeadings([{ heading_text: "1. Introduction", section_id: "fixed:1" }, { heading_text: "1.1 Purpose", section_id: "fixed:1" }]).map((e) => e.section_id)).toEqual(["fixed:1", "slot:vision"])
  })

  it("SRS mẫu công ty đã điền: tên chức năng / tính năng không bị gán phần nhỏ theo từ khoá; heading con của chức năng thuộc chức năng đó", () => {
    const out = bindFixedTemplateHeadings([
      { heading_text: "3. Functional Requirements", section_id: "group:3", level: 1 },
      { heading_text: "3.1 Risk Assessment", section_id: "feature:@B0040", level: 2 },
      { heading_text: "3.1.1 Manage Security Questions", section_id: "function:@B0041", level: 3 },
      { heading_text: "Business Rules", section_id: "unmapped", level: 4 },
      { heading_text: "Messages", section_id: "unmapped", level: 4 },
      { heading_text: "4. Security", section_id: "unmapped", level: 1 },
      { heading_text: "5.1 Business Rules", section_id: "unmapped", level: 2 }
    ])
    expect(out.map((e) => e.section_id)).toEqual(["group:3", "feature:@B0040", "function:@B0041", "unmapped", "unmapped", "slot:security", "slot:business_rules"])
  })

  it("'Functional Requirements' chứa heading của từng chức năng ⇒ heading bao (mỗi chức năng in một lần, không thêm bảng tổng hợp)", () => {
    const out = bindFixedTemplateHeadings([
      { heading_text: "3.2 Functional Requirements", section_id: "unmapped", level: 2 },
      { heading_text: "3.2.1 Join a club", section_id: "function:@B0050", level: 3 },
      { heading_text: "3.3 Performance", section_id: "fixed:4.2.3", level: 2 }
    ])
    expect(out.map((e) => e.section_id)).toEqual(["unmapped", "function:@B0050", "fixed:4.2.3"])
    // Mẫu trống (chỉ có bảng FR, không heading chức năng) ⇒ vẫn là phần nhỏ
    expect(bindFixedTemplateHeadings([{ heading_text: "3.2 Functional Requirements", section_id: "unmapped", level: 2 }])[0].section_id).toBe("slot:functional_requirements")
  })
})

describe("slotHasData - loại yêu cầu chung ghi tự do (bug #3 FLF-447)", () => {
  it("'Bảo mật' (dữ liệu cũ) ⇒ phần nhỏ bảo mật có nội dung", () => {
    const spine = { ...createEmptySpine(), common_requirements: [{ id: "COM-01", category: "Bảo mật", statement: "Argon2" }] }
    expect(slotHasData(spine, "slot:security")).toBe(true)
    expect(slotHasData(spine, "slot:localization")).toBe(false)
  })
})

describe("slot:security đọc cả nfrs[security] (dự án mới)", () => {
  const spine = {
    ...createEmptySpine(),
    nfrs: [{ id: "N31", category: "security" as const, statement: "ASVS level met.", kind: "quantitative" as const, metric: "ASVS requirements verified", threshold: "100 %", priority: null }]
  }

  it("security chỉ ở nfrs ⇒ phần nhỏ bảo mật có nội dung; NFR khác không tính", () => {
    expect(slotHasData(spine, "slot:security")).toBe(true)
    expect(slotHasData({ ...spine, nfrs: [{ ...spine.nfrs[0], category: "performance" as const }] }, "slot:security")).toBe(false)
  })

  it("heading Security / Bảo mật của mẫu bắt buộc vẫn gắn vào slot:security", () => {
    const out = bindFixedTemplateSlots([
      { heading_text: "3.3.1 Security", section_id: "unmapped", level: 3 },
      { heading_text: "3.3.2 Bảo mật", section_id: "unmapped", level: 3 }
    ])
    expect(out.map((e) => e.section_id)).toEqual(["slot:security", "slot:security"])
  })
})
