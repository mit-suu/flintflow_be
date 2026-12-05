/**
 * Khung ISO/IEC/IEEE 29148 trống tách Reliability (3.5.1) và Availability (3.5.2) thành hai heading: mỗi nhóm NFR in dưới
 * đúng heading của nó, heading Availability không bị báo "trống" khi Spine đã có NFR availability, và khi chưa có thì cờ đỏ
 * chỉ về bước NFR (bước soạn thật sự ghi NFR availability).
 *
 * Không DB, không AI: parse khung -> layout -> `buildLayoutSections` + `runDeterministicCheck`.
 */
import { describe, expect, it } from "vitest"
import { baseSpine, templateOfDocx, type TemplateFile } from "../helpers/no-leak-print.js"
import { makeIeee29148BlankTemplateDocx } from "../../src/modules/import/testing/ieee29148-fixtures.js"
import { buildLayoutSections } from "../../src/modules/render/layout-sections.js"
import { withSlotParents } from "../../src/modules/import/content-slots.js"
import { templateSectionOwnerSteps } from "../../src/modules/import/template-step-headings.js"
import { templateWrapperIds } from "../../src/modules/import/template-wrappers.js"
import { runDeterministicCheck } from "../../src/modules/spine/deterministic-check.js"
import type { Spine } from "../../src/modules/spine/spine.types.js"

const nfr = (id: string, category: "reliability" | "availability", statement: string): Spine["nfrs"][number] =>
  ({ id, category, statement, kind: "quantitative", metric: "m", threshold: "t", priority: null, source_ref: "test" }) as Spine["nfrs"][number]

const RELIABILITY = nfr("N90", "reliability", "Recovery time objective stays within four hours.")
const AVAILABILITY = nfr("N91", "availability", "Monthly availability of the booking service is at least 99.5 percent.")

const withNfrs = (file: TemplateFile, nfrs: Spine["nfrs"]): Spine => ({
  ...baseSpine(),
  nfrs: baseSpine().nfrs.filter((n) => n.category !== "reliability" && n.category !== "availability").concat(nfrs),
  custom_sections: file.customSections
})

const availabilitySection = (file: TemplateFile) => file.customSections.find((c) => /availability/i.test(c.heading))!

const printed = (spine: Spine, file: TemplateFile) =>
  buildLayoutSections(spine, file.template, [], { diagramPng: () => undefined }).sections.map((s) => ({ id: s.id, heading: s.heading, text: JSON.stringify(s.blocks) }))

const emptyFlags = (spine: Spine, file: TemplateFile) => {
  const ids = file.template.layout.map((e) => e.section_id)
  const flags = runDeterministicCheck(spine, [], {
    ruleProfile: { exclude: new Set(), downgrade: new Set(), templateLayout: withSlotParents(ids), templateWrappers: templateWrapperIds(file.template.layout) }
  })
  return flags.filter((f) => f.rule_id === "template_section_empty")
}

describe("khung IEEE 29148 trống: mỗi nhóm NFR in dưới heading của nó", () => {
  it("heading Availability là mục riêng (Reliability giữ fixed:4.2.2)", async () => {
    const file = await templateOfDocx(await makeIeee29148BlankTemplateDocx())
    expect(file.template.layout.some((e) => e.section_id === "fixed:4.2.2")).toBe(true)
    expect(availabilitySection(file)).toBeDefined()
  })

  it("NFR availability in dưới 3.5.2, NFR reliability dưới 3.5.1, không lẫn", async () => {
    const file = await templateOfDocx(await makeIeee29148BlankTemplateDocx())
    const sections = printed(withNfrs(file, [RELIABILITY, AVAILABILITY]), file)
    const reliability = sections.find((s) => s.id === "fixed:4.2.2")!
    const availability = sections.find((s) => s.id === `custom:${availabilitySection(file).id}`)!
    expect(reliability.heading).toMatch(/Reliability/)
    expect(availability.heading).toMatch(/Availability/)
    expect(reliability.text).toContain(RELIABILITY.statement)
    expect(reliability.text).not.toContain(AVAILABILITY.statement)
    expect(availability.text).toContain(AVAILABILITY.statement)
    expect(availability.text).not.toContain(RELIABILITY.statement)
    // mỗi NFR in đúng một lần trong cả tài liệu
    const all = sections.map((s) => s.text).join("")
    expect(all.split(AVAILABILITY.statement)).toHaveLength(2)
    expect(all.split(RELIABILITY.statement)).toHaveLength(2)
  })

  it("có NFR availability ⇒ không cờ template_section_empty; chưa có ⇒ cờ đỏ chỉ về bước NFR, hết cờ khi bước đó ghi NFR", async () => {
    const file = await templateOfDocx(await makeIeee29148BlankTemplateDocx())
    const section = `custom:${availabilitySection(file).id}`
    expect(emptyFlags(withNfrs(file, [RELIABILITY, AVAILABILITY]), file).map((f) => f.section_id)).not.toContain(section)
    const missing = emptyFlags(withNfrs(file, [RELIABILITY]), file).filter((f) => f.section_id === section)
    expect(missing).toMatchObject([{ level: "red", remediation_step: "S-6.3" }])
  })

  it("chỉ khung 29148 giao heading Availability cho bước NFR; khung khác giữ chủ cũ (bước cuối của phần soạn)", async () => {
    const file = await templateOfDocx(await makeIeee29148BlankTemplateDocx())
    const spine = withNfrs(file, [RELIABILITY])
    const id = `custom:${availabilitySection(file).id}`
    const heading = availabilitySection(file).heading
    expect(templateSectionOwnerSteps(id, spine, { ieee29148: true, heading })).toEqual(["S-6.3"])
    expect(templateSectionOwnerSteps(id, spine, { ieee29148: false, heading })).toEqual(["S-8.1"])
  })
})
