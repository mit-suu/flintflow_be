import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Spine } from "../spine/spine.types.js"
import type { TemplateContextEntry } from "../import/template-context.js"
import { buildTemplateStepContext, markIeee29148, templateEntriesForStep } from "./template-guidance.js"
import { validateOps } from "./op-validator.js"

const ctx = (section_id: string, heading: string): TemplateContextEntry => ({
  section_id,
  heading,
  guidance: [`Viết ${heading}`],
  passages: [{ text: "Ví dụ: Hệ thống quản lý thư viện", kind: "example" }],
  table_columns: []
})

const spine = (): Spine => {
  const s = createEmptySpine({ name: "Quản lý kho" })
  s.custom_sections = [{ id: "CS02", heading: "Dự toán", level: 1, blocks: [], source: "import" }]
  return s
}

const entries = [ctx("fixed:1", "1 Product Overview"), ctx("fixed:2.1", "2.1 Actors"), ctx("custom:CS02", "Dự toán")]

describe("FLF-378 template-guidance - prompt bước soạn nhận mẫu bắt buộc", () => {
  it("Brief (B-1 / S-1) đọc cả mẫu + luật dùng mẫu trong Brief; không ghi mục riêng", () => {
    expect(templateEntriesForStep(entries, "B-1.1").map((e) => e.section_id)).toEqual(["fixed:1", "fixed:2.1", "custom:CS02"])
    const brief = buildTemplateStepContext(entries, "S-1.1", spine())
    expect(brief.guidance).toContain("### Using the customer template in the Brief")
    expect(brief.customSections).toEqual([])
  })

  it("bước soạn chỉ nhận mục mẫu nó sở hữu (S-3.1 ⇒ 2.1 Actors), đủ nhãn guidance / example", () => {
    const s31 = buildTemplateStepContext(entries, "S-3.1", spine())
    expect(s31.guidance).toContain("### Template section: 2.1 Actors")
    expect(s31.guidance).not.toContain("1 Product Overview")
    expect(s31.guidance).toContain("Template guidance:")
    expect(s31.guidance).toContain("DO NOT copy")
    expect(s31.guidance).not.toContain("Using the customer template in the Brief")
  })

  it("mục riêng của mẫu ⇒ S-8.1 soạn: thấy mục + luật ghi custom_sections", () => {
    const s81 = buildTemplateStepContext(entries, "S-8.1", spine())
    expect(s81.customSections).toEqual([{ id: "CS02", heading: "Dự toán", level: 1, blocks: [] }])
    expect(s81.guidance).toContain("\"path\":\"custom_sections[id=<id>]\"")
  })

  it("không có ngữ cảnh mẫu (dự án khác) ⇒ rỗng", () => {
    expect(buildTemplateStepContext(null, "S-3.1", spine())).toEqual({ guidance: "", customSections: [], slotWrites: [], slotProjection: {} })
  })

  it("phần nhỏ IEEE không có bước pipeline: References ⇒ S-8.1 ghi references[] + skill references-list; Apportioning ⇒ S-9.4", () => {
    const withSlots = [...entries, ctx("slot:references", "1.4 References"), ctx("slot:apportioning", "5.4 Apportioning of Requirements")]
    const s81 = buildTemplateStepContext(withSlots, "S-8.1", spine())
    expect(s81.slotWrites).toEqual(["references"])
    expect(s81.slotProjection).toEqual({ references: [] })
    expect(s81.guidance).toContain("### Template section: 1.4 References")
    expect(s81.guidance).toContain("## Skill for template section (references-list)")
    const s94 = buildTemplateStepContext(withSlots, "S-9.4", spine())
    expect(s94.guidance).toContain("5.4 Apportioning of Requirements")
    expect(s94.slotWrites).toEqual([])
  })
})

describe("khung IEEE 29148: skill gắn vào bước sở hữu sẵn có, theo mục mẫu có", () => {
  const FRAME: [string, string][] = [
    ["slot:references", "1.4 References"],
    ["slot:functional_requirements", "3.2 Functional Requirements"],
    ["slot:constraints", "3.6 Design Constraints"],
    ["slot:standards", "3.6.1 Standards Compliance"],
    ["slot:apportioning", "5 Apportioning of Requirements"],
    ["slot:verification", "6 Verification"]
  ]
  const layoutOf = (pairs: readonly [string, string][]) => pairs.map(([section_id, heading_text], order) => ({ order, heading_text, level: 2, section_id }))
  const frame = markIeee29148(FRAME.map(([id, heading]) => ctx(id, heading)), layoutOf(FRAME))
  const skillsIn = (guidance: string) => [...guidance.matchAll(/## Skill for template section \(([^)]+)\)/g)].map((m) => m[1])

  it("Design constraints / Standards compliance ⇒ S-6.1 (không phải S-6.5 / S-7.4): skill constraints-and-compliance, ghi constraints", () => {
    const s61 = buildTemplateStepContext(frame, "S-6.1", spine())
    expect(skillsIn(s61.guidance)).toEqual(["constraints-and-compliance"])
    expect(s61.guidance).toContain("### Template section: 3.6 Design Constraints")
    expect(s61.guidance).toContain("### Template section: 3.6.1 Standards Compliance")
    // assumptions đã nằm trong writes của S-6.1 ⇒ không cấp lại; không bao giờ cấp cả khối project
    expect(s61.slotWrites).toEqual(["constraints"])
    expect(s61.slotProjection).toEqual({ constraints: [] })
    for (const other of ["S-6.5", "S-7.4"]) {
      const g = buildTemplateStepContext(frame, other, spine())
      expect(g.guidance, other).not.toContain("Design Constraints")
      expect(skillsIn(g.guidance), other).toEqual([])
    }
  })

  it("câu yêu cầu: S-5.4 theo màn nhận requirement-statements, S-4.4 nhận thêm requirements-organization; S-5.4@nonscreen, S-5.2, S-9.4 không", () => {
    const s54 = buildTemplateStepContext(frame, "S-5.4@S01", spine())
    expect(skillsIn(s54.guidance)).toEqual(["requirement-statements"])
    // functions và assumptions đã được registry cấp cho bước ⇒ không có đường ghi thừa
    expect(s54.slotWrites).toEqual([])
    expect(skillsIn(buildTemplateStepContext(frame, "S-4.4", spine()).guidance)).toEqual(["requirement-statements", "requirements-organization"])
    for (const step of ["S-5.4@nonscreen", "S-5.2@S01", "S-9.4"]) {
      expect(skillsIn(buildTemplateStepContext(frame, step, spine()).guidance), step).not.toContain("requirement-statements")
    }
  })

  it("cách tổ chức: S-4.4 nhận requirements-organization khi chưa chọn, ghi đúng hai trường của project, thấy mọi function; đã chọn / S-3.6 ⇒ không", () => {
    const s44 = buildTemplateStepContext(frame, "S-4.4", spine())
    expect(skillsIn(s44.guidance)).toContain("requirements-organization")
    // assumptions đã nằm trong writes của S-4.4 ⇒ chỉ còn hai đường của project
    expect(s44.slotWrites).toEqual(["project.req_organization", "project.org_groups"])
    expect(s44.slotProjection).toMatchObject({ "project.req_organization": null, "project.org_groups": null })
    expect(Object.keys(s44.slotProjection)).toEqual(
      expect.arrayContaining(["functions:id,name,screen_id,feature_id", "actors:id,name,kind", "use_cases:id,name,actor_ids,function_ids"])
    )
    const chosen = spine()
    chosen.project.req_organization = "feature"
    expect(skillsIn(buildTemplateStepContext(frame, "S-4.4", chosen).guidance)).toEqual(["requirement-statements"])
    expect(skillsIn(buildTemplateStepContext(frame, "S-3.6", spine()).guidance)).toEqual([])
  })

  it("mẫu đã có mục con theo feature (cách tổ chức đã chốt): S-4.4 không nhận requirements-organization", () => {
    const withFeatures: [string, string][] = [...FRAME, ["feature:F1", "3.2.1 Login"]]
    const entries = markIeee29148(FRAME.map(([id, heading]) => ctx(id, heading)), layoutOf(withFeatures))
    expect(entries.every((e) => e.organization_fixed === true)).toBe(true)
    const g = buildTemplateStepContext(entries, "S-4.4", spine())
    expect(skillsIn(g.guidance)).toEqual(["requirement-statements"])
    expect(g.slotWrites).toEqual([])
  })

  it("op ngoài quyền ghi của bước bị chặn (path_not_writable), op trong quyền ghi qua", () => {
    const base = spine()
    const set = (path: string, value: unknown) => [{ op: "set", path, value }]
    const s44 = buildTemplateStepContext(frame, "S-4.4", base).slotWrites
    const rule = (path: string, value: unknown, writable: string[], stepId: string) => validateOps(base, set(path, value), { writable, stepId })[0]?.rule
    expect(rule("project.vision", "x", s44, "S-4.4")).toBe("path_not_writable")
    expect(rule("project", { ...base.project, req_organization: "feature" }, s44, "S-4.4")).toBe("path_not_writable")
    expect(rule("functions[id=FN001].name", "x", s44, "S-4.4")).toBe("path_not_writable")
    expect(rule("project.req_organization", "feature", s44, "S-4.4")).not.toBe("path_not_writable")

    const s61 = buildTemplateStepContext(frame, "S-6.1", base).slotWrites
    expect(rule("project.vision", "x", s61, "S-6.1")).toBe("path_not_writable")
    expect(rule("project.org_groups", [], s61, "S-6.1")).toBe("path_not_writable")
  })

  it("khung không có ô chỉ 29148 có (IEEE 830, FU): ô chức năng không gắn skill 29148, ô khác giữ như cũ", () => {
    const plain: [string, string][] = [["slot:references", "1.4 References"], ["slot:functional_requirements", "3.2 Functional Requirements"]]
    const entries = markIeee29148(plain.map(([id, heading]) => ctx(id, heading)), layoutOf(plain))
    for (const step of ["S-5.4@S01", "S-4.4", "S-3.6", "S-6.1"]) {
      const g = buildTemplateStepContext(entries, step, spine())
      expect(skillsIn(g.guidance), step).toEqual([])
      expect(g.slotWrites, step).toEqual([])
    }
    expect(templateEntriesForStep(entries, "S-3.6", spine())).toEqual([])
    expect(skillsIn(buildTemplateStepContext(entries, "S-8.1", spine()).guidance)).toEqual(["references-list"])
  })

  it("heading Availability riêng của khung 29148: bước NFR (S-6.3) sở hữu và thấy hướng dẫn mục, không soạn chữ tự do (S-8.1 không nhận)", () => {
    const withAvailability: [string, string][] = [...FRAME, ["fixed:4.2.2", "3.5.1 Reliability"], ["custom:CS09", "3.5.2 Availability"]]
    const entries = markIeee29148(withAvailability.map(([id, heading]) => ctx(id, heading)), layoutOf(withAvailability))
    const base = spine()
    base.custom_sections = [...base.custom_sections, { id: "CS09", heading: "3.5.2 Availability", level: 3, blocks: [], source: "import" }]
    const s63 = buildTemplateStepContext(entries, "S-6.3", base)
    expect(s63.guidance).toContain("### Template section: 3.5.2 Availability")
    expect(s63.customSections).toEqual([])
    expect(s63.guidance).not.toContain("custom_sections[id=<id>]")
    const s81 = buildTemplateStepContext(entries, "S-8.1", base)
    expect(s81.guidance).not.toContain("3.5.2 Availability")
    // Khung không phải 29148: heading Availability vẫn là mục riêng soạn tự do ở S-8.1 như trước
    const plain = markIeee29148([ctx("custom:CS09", "3.5.2 Availability")], layoutOf([["custom:CS09", "3.5.2 Availability"]]))
    expect(buildTemplateStepContext(plain, "S-8.1", base).customSections.map((c) => c.id)).toEqual(["CS09"])
  })
})
