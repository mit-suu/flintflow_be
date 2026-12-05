/**
 * Import SRS mẫu IEEE 29148 có "Design Constraints" / "Standards Compliance" trên Mongo thật + provider AI giả: hai mục vào
 * phần nhỏ riêng, trích thành `constraints[]` trong Spine; sau baseline, change request đề xuất và áp một bản sửa lên
 * `constraints[id=...]`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import { seedFixture } from "../../setup.js"
import { mockOverrides, resetMockLlm } from "../../helpers/mock-llm.js"
import { createMode1Project, fakeCrClarify, fakeCrPropose, fakeMode1, mode1Api, promptLocations } from "../../helpers/mode1.js"
import { IEEE_CONSTRAINT_TEXT, IEEE_STANDARD_TEXT, makeIeeeConstraintsDocx } from "../../../src/modules/import/testing/srs-fixture.js"
import { TemplateProfile } from "../../../src/modules/import/template-profile.model.js"
import { changeRequestDetailSchema } from "../../../src/modules/change-request/change-request.dto.js"
import * as spineRepository from "../../../src/modules/spine/spine.repository.js"

const NEW_STATEMENT = "The system shall run on PostgreSQL 16 and be hosted in a Vietnamese data center."

/** I-4 giả cho hai phần nhỏ mới: mỗi mục một ràng buộc, nguồn là block đầu của mục. */
const fakeConstraintExtract = (prompt: string): string | undefined => {
  if (!prompt.includes("# Import Extract")) return undefined
  const section = /Section \(registry id\): (\S+)/.exec(prompt)?.[1]
  if (section !== "slot:constraints" && section !== "slot:standards") return undefined
  const tail = prompt.slice(prompt.indexOf("Blocks of the section"))
  const block = /\n\[(B\d{4,})\]/.exec(tail)?.[1] ?? "B0001"
  const value = section === "slot:constraints" ? { kind: "design", statement: IEEE_CONSTRAINT_TEXT } : { kind: "standard", statement: IEEE_STANDARD_TEXT, source_ref: "ISO/IEC 27001" }
  return JSON.stringify({ section_id: section, items: [{ entity: "constraints", key: null, value, confidence: 0.9, field_confidence: {}, source_block_ids: [block] }], unmapped_block_ids: [] })
}

/** C-4 giả: ràng buộc nói "PostgreSQL 15" thì sửa câu ngay trên phần tử (`constraints[id=...]`). */
const fakeConstraintPropose = (prompt: string): string | undefined => {
  if (!prompt.includes("# CR Propose")) return undefined
  const locations = promptLocations(prompt).map((l) =>
    l.path.startsWith("constraints[") && l.text.includes("PostgreSQL 15")
      ? { location_id: l.location_id, conclusion: "edit", reason: "Database version changes", spine_ops: [{ op: "set", path: `${l.path}.statement`, value: NEW_STATEMENT }] }
      : { location_id: l.location_id, conclusion: "not_related", reason: "Different meaning", spine_ops: [] }
  )
  return JSON.stringify({ locations })
}

beforeEach(() => {
  resetMockLlm()
  mockOverrides.next = (p) => fakeConstraintExtract(p) ?? fakeMode1(p) ?? fakeCrClarify({ entity_paths: [], keywords: ["PostgreSQL"] })(p) ?? fakeConstraintPropose(p) ?? fakeCrPropose(p)
})

describe("import IEEE 29148: Design Constraints / Standards Compliance", () => {
  it("heading vào phần nhỏ riêng, trích thành constraints[], rồi CR sửa được constraints[id=...]", async () => {
    const seeded = await seedFixture("minimal")
    const projectId = await createMode1Project(seeded)
    const c = mode1Api(seeded, projectId)
    const id = (await c.upload(await makeIeeeConstraintsDocx())).body.data.import.id as string
    const fin = await c.extractAndWait(id)
    expect(fin.res.status, JSON.stringify(fin.res.body.error)).toBe(200)
    expect(fin.run?.import.status).toBe("gap_review")

    const profile = (await TemplateProfile.findOne({ projectId }).lean())!
    expect(profile.template_family).toBe("ieee29148")
    const section = (text: string) => profile.heading_map.find((h) => h.heading_text === text)?.section_id
    expect(section("3.6 Design Constraints")).toBe("slot:constraints")
    expect(section("3.6.1 Standards Compliance")).toBe("slot:standards")

    const spine = (await spineRepository.get(projectId))!
    expect(spine.constraints.map((k) => [k.id, k.kind, k.statement])).toEqual([
      ["CON-01", "design", IEEE_CONSTRAINT_TEXT],
      ["CON-02", "standard", IEEE_STANDARD_TEXT]
    ])

    const created = await c.post("/change-requests", {
      title: "Upgrade database",
      description: "The database must be PostgreSQL 16 instead of 15.",
      source: { kind: "stakeholder_email", ref: "Email PM 2026-11-04" },
      requester: "PM Lan"
    })
    expect(created.status, JSON.stringify(created.body.error)).toBe(201)
    const cr = `/change-requests/${changeRequestDetailSchema.parse(created.body.data).change_request.cr_id}`
    const step = async (suffix: string) => {
      const res = await c.post(`${cr}/${suffix}`)
      expect(res.status, `${suffix}: ${JSON.stringify(res.body.error)}`).toBe(200)
      return changeRequestDetailSchema.parse(res.body.data)
    }
    await step("clarify")
    const impact = await step("impact")
    expect(impact.locations.map((l) => l.path)).toContain("constraints[id=CON-01]")
    await step("propose")
    expect((await step("verify")).change_request.status).toBe("ready_to_submit")
    expect((await step("submit")).change_request.status).toBe("written")

    const after = (await spineRepository.get(projectId))!
    expect(after.constraints.find((k) => k.id === "CON-01")?.statement).toBe(NEW_STATEMENT)
    expect(after.constraints.find((k) => k.id === "CON-02")?.statement).toBe(IEEE_STANDARD_TEXT)
  })
})
