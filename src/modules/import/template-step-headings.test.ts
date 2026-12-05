import { readFileSync } from "node:fs"
import { beforeAll, describe, expect, it } from "vitest"
import { parseDocument } from "./parse.service.js"
import { assignBlockSections, matchProfile } from "./profile-match.service.js"
import { buildLayout } from "./step-plan.js"
import type { LayoutEntry } from "./template-profile.model.js"
import { SLOT_FALLBACK_OWNER, headingsOfStep, isIeee29148Layout, sectionsOfStep, slotOwnerSteps, templateSectionOwnerSteps, templateSectionsByStep } from "./template-step-headings.js"
import { buildTemplateContext } from "./template-context.js"
import { buildTemplateStepContext, markIeee29148 } from "../pipeline/template-guidance.js"
import { createEmptySpine } from "../spine/spine.repository.js"

let layout: LayoutEntry[] = []

beforeAll(async () => {
  const parsed = await parseDocument(readFileSync(new URL("../../../fixtures/fixed-template-fu-it-srs-01.docx", import.meta.url)))
  const profile = matchProfile(parsed.blocks, { fixedTemplate: true })
  const sections = assignBlockSections(parsed.blocks, profile.heading_map)
  layout = buildLayout(
    parsed.blocks.map((b) => ({ ...b, section_id: sections.get(b.block_id) ?? null })),
    new Map(profile.heading_map.map((h) => [h.block_id, h.section_id]))
  ).layout
})

describe("slotOwnerSteps (FLF-278)", () => {
  it("phần nhỏ có mục cha ⇒ chỉ bước của mục cha ghi đúng loại dữ liệu", () => {
    expect(slotOwnerSteps("slot:vision")).toEqual(["S-2.1", "S-2.2"])
    expect(slotOwnerSteps("slot:context")).toEqual(["S-2.3"])
    expect(slotOwnerSteps("slot:business_rules")).toEqual(["S-7.1"])
  })

  it("phần nhỏ không có mục cha ⇒ bước soạn tài liệu (S-2…S-9) ghi loại dữ liệu đó, không gồm Brief / phân tích", () => {
    const owners = slotOwnerSteps("slot:functional_requirements")
    expect(owners).toEqual(expect.arrayContaining(["S-4.1", "S-5.2"]))
    expect(owners.some((id) => id.startsWith("B-") || id.startsWith("S-1."))).toBe(false)
    expect(slotOwnerSteps("slot:unknown")).toEqual([])
  })

  it("mục thường giữ bảng sở hữu của section registry", () => {
    expect(templateSectionOwnerSteps("fixed:4.1")).toEqual(["S-6.1"])
  })
})

describe("templateSectionsByStep - mẫu FU-IT-SRS-01", () => {
  it("mỗi bước kèm heading nguyên văn của mẫu mà bước đó soạn, theo thứ tự mẫu", () => {
    const byStep = templateSectionsByStep(layout)
    expect(byStep.get("S-2.1")).toEqual(["1.1 Purpose", "1.2 Scope"])
    expect(byStep.get("S-6.1")).toEqual(["3.1.2 Software Interfaces"])
    expect(byStep.get("S-7.1")).toEqual(["5.1 Business Rules"])
    expect(byStep.get("S-7.3")).toEqual(["5.2 Messages"])
    expect(byStep.get("S-4.1")).toContain("3.2 Functional Requirements")
  })

  it("heading bao không gắn vào bước nào; FLF-378: mục riêng của mẫu do S-8.1 soạn", () => {
    const byStep = templateSectionsByStep(layout)
    const all = [...byStep.values()].flat()
    for (const title of ["1. Introduction", "3. Specific Requirements", "3.1 External Interface Requirements"]) {
      expect(all).not.toContain(title)
    }
    expect(byStep.get("S-8.1")).toContain("5.3 Sign-off")
  })

  it("bước vòng S-5 theo màn nhận cả mục chung của bước mẫu; bước không soạn mục nào ⇒ rỗng", () => {
    const byStep = new Map([["S-5.2", ["3.2 Functional Requirements"]], ["S-5.2@S01", ["3.2.1 Login"]]])
    expect(headingsOfStep(byStep, "S-5.2@S01")).toEqual(["3.2.1 Login", "3.2 Functional Requirements"])
    expect(headingsOfStep(byStep, "S-5.2@S02")).toEqual(["3.2 Functional Requirements"])
    expect(headingsOfStep(templateSectionsByStep(layout), "S-9.1")).toEqual([])
  })
})

describe("templateSectionsByStep - FLF-413 khung của mẫu", () => {
  const layout: LayoutEntry[] = [
    { order: 0, heading_text: "3.2 <<Feature Name 1>>", level: 2, section_id: "feature:F-3.2" },
    { order: 1, heading_text: "3.3 <<Feature Name 2>>", level: 2, section_id: "feature:F-3.3" }
  ]
  it("khung đã lấp ⇒ tên thật giữ số mục; khung đã bỏ ⇒ không liệt kê", () => {
    const spine = { features: [{ id: "F-3.2", name: "Booking and Deposit", order: 0 }], functions: [] } as unknown as Parameters<typeof templateSectionsByStep>[1]
    const titles = [...templateSectionsByStep(layout, spine).values()].flat()
    expect(titles).toContain("3.2 Booking and Deposit")
    expect(titles.some((t) => t.includes("<<"))).toBe(false)
  })
})

describe("ô chỉ 29148 mới có: bước sở hữu và nhận khung", () => {
  it("Design constraints / Standards compliance do S-6.1 soạn, không theo bước của mục cha (S-6.5 / S-7.4)", () => {
    expect(templateSectionOwnerSteps("slot:constraints")).toEqual(["S-6.1"])
    expect(templateSectionOwnerSteps("slot:standards")).toEqual(["S-6.1"])
    expect(SLOT_FALLBACK_OWNER["slot:constraints"].writes).not.toContain("project")
    expect(SLOT_FALLBACK_OWNER["slot:standards"].writes).not.toContain("project")
  })

  it("mẫu FU-IT-SRS-01 (khung kiểu IEEE 830) không phải khung 29148: ô chức năng không nhận skill câu yêu cầu ở S-5.4 / S-4.4", () => {
    expect(isIeee29148Layout(layout.map((l) => l.section_id))).toBe(false)
    // Ô chức năng có thật trong layout của FU nên đây là đúng ca cần chặn
    expect(layout.some((l) => l.section_id === "slot:functional_requirements")).toBe(true)
    const entries = markIeee29148(buildTemplateContext(layout, []), layout)
    const spine = createEmptySpine({ name: "FU" })
    for (const step of ["S-5.4@S01", "S-4.4", "S-3.6"]) {
      const ctx = buildTemplateStepContext(entries, step, spine)
      expect(ctx.guidance, step).not.toContain("requirement-statements")
      expect(ctx.guidance, step).not.toContain("requirements-organization")
      expect(ctx.slotWrites, step).toEqual([])
    }
    expect(buildTemplateStepContext(entries, "S-6.1", spine).guidance).not.toContain("constraints-and-compliance")
  })

  it("layout có ô chỉ 29148 có (Verification, Apportioning, Constraints, Standards) là khung 29148", () => {
    expect(isIeee29148Layout(["fixed:1", "slot:references", "slot:verification"])).toBe(true)
    expect(isIeee29148Layout(["slot:constraints"])).toBe(true)
    expect(isIeee29148Layout(["fixed:1", "slot:references", "slot:functional_requirements"])).toBe(false)
  })
})

describe("sectionsOfStep", () => {
  const spine = {
    features: [{ id: "F-3.2" }],
    functions: [{ id: "FN-1", screen_id: "S01" }, { id: "FN-2", screen_id: "S02" }, { id: "FN-3", screen_id: null }],
    custom_sections: [{ id: "budget" }]
  } as unknown as Parameters<typeof sectionsOfStep>[1]

  it("mục cố định + feature của bước", () => {
    expect(sectionsOfStep("S-7.1", spine)).toEqual(["fixed:5.1"])
    expect(sectionsOfStep("S-4.1", spine)).toEqual(expect.arrayContaining(["fixed:3.1.2", "feature:F-3.2"]))
  })

  it("bước vòng S-5 chỉ nhận function của đúng màn", () => {
    expect(sectionsOfStep("S-5.2@S01", spine)).toEqual(["function:FN-1"])
    expect(sectionsOfStep("S-5.4@nonscreen", spine)).toEqual(["function:FN-3"])
  })

  it("mục riêng của mẫu thuộc S-8.1; bước không sở hữu mục nào ⇒ rỗng", () => {
    expect(sectionsOfStep("S-8.1", spine)).toContain("custom:budget")
    expect(sectionsOfStep("S-9.1", spine)).toEqual([])
  })

  it("có layout ⇒ thêm phần nhỏ slot:* của mẫu, bỏ nhóm bao", () => {
    const entries: LayoutEntry[] = [
      { order: 0, heading_text: "1.1 Purpose", level: 2, section_id: "slot:vision" },
      { order: 1, heading_text: "Part", level: 1, section_id: "group:x" }
    ]
    const ids = sectionsOfStep("S-2.1", spine, entries)
    expect(ids).toContain("slot:vision")
    expect(ids.some((id) => id.startsWith("group:"))).toBe(false)
  })
})

describe("slot:security: mẫu chỉ có Common Requirements vẫn soạn security qua S-6.5", () => {
  const spine = createEmptySpine({ name: "Sec" })
  const common: LayoutEntry[] = [
    { order: 0, heading_text: "5.2 Common Requirements", level: 2, section_id: "fixed:5.2" },
    { order: 1, heading_text: "Security", level: 3, section_id: "slot:security" }
  ]

  it("S-7.2 (appendix-content) cấm ghi security vào common_requirements nên không thể là chủ của ô; S-6.5 là chủ", () => {
    // Mẫu không có mục NFR nào: Luồng 2 chỉ chạy bước sở hữu mục của mẫu. Mục cha 5.2 thuộc S-7.2 (bị cấm ghi security) ⇒ ô
    // security theo cha sẽ không bao giờ được soạn
    expect(templateSectionOwnerSteps("fixed:5.2")).toEqual(["S-7.2"])
    expect(templateSectionOwnerSteps("slot:security")).toEqual(["S-6.5"])
    expect(sectionsOfStep("S-6.5", spine, common)).toContain("slot:security")
    expect(sectionsOfStep("S-7.2", spine, common)).not.toContain("slot:security")
  })

  it("S-6.5 nhận ô security, không nạp lặp skill của chính bước, không cấp thêm quyền ghi", () => {
    const entries = markIeee29148([{ section_id: "slot:security", heading: "Security", guidance: ["Write Security"], passages: [], table_columns: [] }], common)
    const ctx = buildTemplateStepContext(entries, "S-6.5", spine)
    expect(ctx.guidance).toContain("Security")
    expect(ctx.guidance).not.toContain("## Skill for template section")
    expect(ctx.slotWrites).toEqual([])
    expect(buildTemplateStepContext(entries, "S-7.2", spine).guidance).not.toContain("Security")
  })
})
