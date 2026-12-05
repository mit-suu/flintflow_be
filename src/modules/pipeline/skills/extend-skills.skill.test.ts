import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { getSkillsDir } from "../../../shared/ai/prompt-assets.js"
import { getSkill } from "../../../shared/ai/prompt-registry.service.js"
import { planTransaction } from "../../spine/op-engine.js"
import { createEmptySpine } from "../../spine/spine.repository.js"
import type { Op } from "../../spine/op.types.js"

/** Skill NFR / actors / product overview / appendix: ví dụ op áp được lên Spine mẫu, luật về bảo mật và WCAG nằm đúng chỗ. */
const skillText = (skill: string): string => fs.readFileSync(path.join(getSkillsDir(), "content", skill, "SKILL.md"), "utf-8")

const exampleOps = (skill: string): Op[] => {
  const json = /## Example[^\n]*\s+```json\s+([\s\S]*?)```/.exec(skillText(skill))![1]
  return (JSON.parse(json) as { ops: Op[] }).ops
}

const apply = (spine: ReturnType<typeof createEmptySpine>, ops: Op[]) => planTransaction(spine, { base_version: spine.spine_version, ops, by: "test" }, { startSeq: 1 }).spine

describe("ví dụ op áp được", () => {
  it("nfr-quality-attributes S-6.5: security + maintainability vào nfrs, security không vào other, kèm giả định", () => {
    const spine = createEmptySpine({ name: "Wallet", domain: "Fintech" })
    const next = apply(spine, exampleOps("nfr-quality-attributes"))
    expect(next.nfrs.map((n) => n.category)).toEqual(["security", "maintainability"])
    expect(next.nfrs.every((n) => n.kind === "quantitative" && n.metric && n.threshold)).toBe(true)
    expect(next.assumptions).toHaveLength(1)
  })

  it("actors-and-usecases S-3.1: actor người có characteristics", () => {
    const next = apply(createEmptySpine({ name: "Shop" }), exampleOps("actors-and-usecases"))
    expect(next.actors[0].characteristics).toEqual({ expertise: "expert", tech_proficiency: "medium", frequency: "daily" })
  })

  it("product-overview S-2.2: set project.limitations", () => {
    const op: Op = { op: "set", path: "project.limitations", value: ["One clinic location only."], reason: "S-2.2 limitation stated in the Brief" }
    expect(apply(createEmptySpine({ name: "Clinic" }), [op]).project.limitations).toEqual(["One clinic location only."])
  })
})

describe("nội dung skill", () => {
  const skills = ["nfr-quality-attributes", "appendix-content", "product-overview", "actors-and-usecases"]

  it("nạp được, có mục Untrusted input, không em dash, không FPT, không quá 150 dòng", () => {
    for (const id of skills) {
      const text = skillText(id)
      expect(getSkill(id).template, id).toContain("## Untrusted input")
      expect(text, id).not.toContain("—")
      expect(text, id).not.toMatch(/\bFPT\b/)
      expect(text.trimEnd().split("\n").length, id).toBeLessThanOrEqual(150)
    }
  })

  it("WCAG 2.2 ở cả ba nơi từng ghi 2.1; không còn 'WCAG 2.1'", () => {
    for (const file of ["content/nfr-quality-attributes/SKILL.md", "content/nfr-quality-attributes/references/thresholds.md", "content/references-list/SKILL.md"]) {
      const text = fs.readFileSync(path.join(getSkillsDir(), file), "utf-8")
      expect(text, file).toContain("2.2")
      expect(text, file).not.toContain("WCAG 2.1")
    }
  })

  it("nfr-quality-attributes: đủ 4 nhóm mới, availability có metric + threshold, không ghi id chương ASVS", () => {
    const text = skillText("nfr-quality-attributes")
    for (const c of ["security", "availability", "maintainability", "portability"]) expect(text).toContain(`\`${c}\``)
    expect(text).toContain("`reliability`, `availability` and `performance`")
    expect(text).not.toMatch(/\bV\d+\.\d+(\.\d+)?\b/)
  })

  it("appendix-content không sinh security / session / audit trong common_requirements", () => {
    const text = skillText("appendix-content")
    expect(text).toContain("Security is not written here")
    expect(text).not.toContain("**session**")
  })
})
