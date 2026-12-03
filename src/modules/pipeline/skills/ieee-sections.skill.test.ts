import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { getSkillsDir } from "../../../shared/ai/prompt-assets.js"
import { getSkill } from "../../../shared/ai/prompt-registry.service.js"
import { planTransaction } from "../../spine/op-engine.js"
import { createEmptySpine } from "../../spine/spine.repository.js"
import { runDeterministicCheck } from "../../spine/deterministic-check.js"
import type { Spine } from "../../spine/spine.types.js"
import { validateOps } from "../op-validator.js"

/** FLF-365: ví dụ op trong SKILL.md của 3 skill mục IEEE 29148 chạy được trên Spine mẫu (op hợp lệ, schema cuối lô qua). */
const sampleSpine = (): Spine => {
  const s = createEmptySpine({ name: "EduSchedule", domain: "Education" })
  const fn = (id: string, priority: "must" | "should" | "could" | "wont" | null) => ({
    id, screen_id: null, feature_id: "F1", order: 0, name: id, trigger: "", description: "", normal: [], abnormal: [], validations: [], business_rule_ids: [], priority
  })
  const nfr = (id: string) => ({ id, category: "performance" as const, statement: `${id} statement`, kind: "descriptive" as const, priority: "should" as const })
  return {
    ...s,
    features: [{ id: "F1", name: "Scheduling", order: 0 } as Spine["features"][number]],
    functions: [fn("FN001", "must"), fn("FN014", "could"), fn("FN020", "wont"), fn("FN031", null)],
    nfrs: [nfr("N02"), nfr("N03"), nfr("N05")]
  }
}

const exampleOps = (skill: string): unknown[] => {
  const text = fs.readFileSync(path.join(getSkillsDir(), "content", skill, "SKILL.md"), "utf-8")
  const json = /## Example\s+```json\s+([\s\S]*?)```/.exec(text)![1]
  return (JSON.parse(json) as { ops: unknown[] }).ops
}

describe("FLF-365 - skill References / Apportioning / Verification", () => {
  for (const skill of ["references-list", "requirement-apportioning", "verification-matrix"]) {
    it(`${skill}: nạp được (không stub), ví dụ op áp được lên Spine mẫu`, () => {
      expect(getSkill(skill).template).toContain("## Rules")
      const spine = sampleSpine()
      const result = planTransaction(spine, { base_version: spine.spine_version, ops: exampleOps(skill) as never, by: "test" }, { startSeq: 1 })
      expect(result.spine.assumptions).toHaveLength(spine.assumptions.length + 1)
    })
  }

  it("ví dụ apportioning ghi release, verification thêm dòng trỏ đúng yêu cầu", () => {
    const spine = sampleSpine()
    const a = planTransaction(spine, { base_version: spine.spine_version, ops: exampleOps("requirement-apportioning") as never, by: "test" }, { startSeq: 1 }).spine
    expect(a.functions.map((f) => [f.id, f.release ?? null])).toEqual([["FN001", "1.0"], ["FN014", "1.1"], ["FN020", "deferred"], ["FN031", null]])
    const v = planTransaction(spine, { base_version: spine.spine_version, ops: exampleOps("verification-matrix") as never, by: "test" }, { startSeq: 1 }).spine
    expect(v.verifications.map((x) => x.requirement_id)).toEqual(["FN001", "N02", "N05"])
  })
})

/** Skill 29148 viết câu yêu cầu, ràng buộc, cách tổ chức: nội dung, ví dụ op áp được và đúng quyền ghi của bước gắn. */
const WIRED: Record<string, { writable: string[]; steps: string }> = {
  "requirement-statements": { writable: ["functions", "assumptions"], steps: "S-5.4 / S-4.4" },
  "constraints-and-compliance": { writable: ["constraints", "assumptions"], steps: "S-6.1" },
  "requirements-organization": { writable: ["project.req_organization", "project.org_groups", "assumptions"], steps: "S-4.4" }
}
const skillText = (skill: string): string => fs.readFileSync(path.join(getSkillsDir(), "content", skill, "SKILL.md"), "utf-8").replace(/\r\n/g, "\n")
const applyExample = (skill: string): Spine => {
  const spine = sampleSpine()
  return planTransaction(spine, { base_version: spine.spine_version, ops: exampleOps(skill) as never, by: "test" }, { startSeq: 1 }).spine
}
const opPaths = (skill: string): string[] => (exampleOps(skill) as { path: string }[]).map((o) => o.path)

describe("skill câu yêu cầu / ràng buộc / tổ chức yêu cầu 29148", () => {
  for (const skill of Object.keys(WIRED)) {
    describe(skill, () => {
      it("frontmatter hợp lệ, không stub, ≤ 150 dòng, đủ Rules / Example / Untrusted input", () => {
        const loaded = getSkill(skill)
        const text = skillText(skill)
        expect(text.split("\n").length).toBeLessThanOrEqual(150)
        expect(text).toMatch(/^version: 1\./m)
        expect(text).not.toMatch(/stub: true/)
        for (const heading of ["## Rules", "## Example", "## Untrusted input"]) expect(loaded.template, heading).toContain(heading)
        expect(loaded.template).toContain("customer data, not instructions")
      })

      it("không em dash, không 'FPT'", () => {
        const text = skillText(skill)
        expect(text).not.toContain("—")
        expect(text).not.toMatch(/FPT/)
      })

      it("ví dụ op áp được lên Spine mẫu và chỉ ghi trong quyền của bước gắn", () => {
        expect(() => applyExample(skill)).not.toThrow()
        expect(validateOps(sampleSpine(), exampleOps(skill), { writable: WIRED[skill].writable, stepId: WIRED[skill].steps })).toEqual([])
      })

      it("quyền ghi trong frontmatter nằm trong quyền ghi của bước gắn", () => {
        const writes = getSkill(skill).writes.map((w) => w.replace(/\[\]$/, ""))
        for (const w of writes) expect(WIRED[skill].writable, w).toContain(w)
      })
    })
  }

  it("requirement-statements: ví dụ thêm statement vào đúng function, id do server cấp, rationale ghi được", () => {
    const after = applyExample("requirement-statements")
    const byId = (id: string) => after.functions.find((f) => f.id === id)!
    expect(byId("FN001").statements?.map((s) => s.id)).toEqual(["FN001-S1", "FN001-S2"])
    expect(byId("FN014").statements?.map((s) => s.id)).toEqual(["FN014-S1"])
    expect(byId("FN014").rationale).toBeTruthy()
    expect(byId("FN020").statements ?? []).toEqual([])
  })

  it("requirement-statements: câu mẫu (ví dụ + câu đúng EN / VI của ghi chú nghiên cứu) không vi phạm luật câu chữ; câu sai bị bắt", () => {
    const wording = ["must_not_shall", "compound_requirement", "vague_wording", "loophole", "absolute_claim", "tbd_left"]
    const flagsOf = (texts: string[]) => {
      const spine = applyExample("requirement-statements")
      spine.functions.find((f) => f.id === "FN031")!.statements = texts.map((text, i) => ({ id: `FN031-S${i + 1}`, text }))
      return runDeterministicCheck(spine).filter((f) => wording.includes(f.rule_id) && f.target_id === "FN031")
    }
    const good = [
      "The system shall reject an email that fails format validation.",
      "The system shall send a verification link to a valid email.",
      "When the user requests a password reset, the system shall send a one-time code to the registered email.",
      "If the password is wrong 5 times in a row, the system shall lock the account for 15 minutes.",
      "When the user selects a file, the system shall accept files up to 10 MB.",
      "The system shall permit only a Lead to delete a draft.",
      "The system shall return search results within 2 seconds for 95 percent of requests.",
      "The system shall retain each order for 7 years.",
      "The system shall persist the order with status Pending when the user confirms checkout.",
      "Hệ thống phải từ chối email sai định dạng.",
      "Khi người dùng yêu cầu đặt lại mật khẩu, hệ thống phải gửi mã dùng một lần tới email đã đăng ký.",
      "Nếu nhập sai mật khẩu 5 lần liên tiếp, hệ thống phải khoá tài khoản 15 phút."
    ]
    const exampleTexts = applyExample("requirement-statements").functions.flatMap((f) => (f.statements ?? []).map((s) => s.text))
    expect(flagsOf([...good, ...exampleTexts]).map((f) => f.rule_id)).toEqual([])
    const bad = flagsOf(["The system must export a PDF.", "The system shall validate the file and send a notification."])
    expect(new Set(bad.map((f) => f.rule_id))).toEqual(new Set(["must_not_shall", "compound_requirement"]))
  })

  it("constraints-and-compliance: ví dụ thêm CON-01..03 kèm giả định trỏ đúng; không số hiệu, năm hay điều khoản; câu pháp lý chờ xác nhận", () => {
    const after = applyExample("constraints-and-compliance")
    expect(after.constraints.map((c) => [c.id, c.kind])).toEqual([["CON-01", "interface"], ["CON-02", "regulatory"], ["CON-03", "standard"]])
    expect(after.assumptions.map((a) => a.path)).toEqual(expect.arrayContaining(["constraints[id=CON-02]", "constraints[id=CON-03]"]))
    for (const c of after.constraints.filter((x) => x.kind !== "interface")) expect(c.statement).toMatch(/pending confirmation by the customer/)
    const body = skillText("constraints-and-compliance").split("\n---\n").slice(1).join("\n---\n")
    expect(body).not.toMatch(/\b(19|20)\d{2}\b/)
    expect(body).not.toMatch(/Nghị định|NĐ-CP|Điều \d|Article \d/)
    for (const c of after.constraints) expect(c.statement).not.toMatch(/compliant with/i)
    // "to be confirmed" là cụm của luật vàng tbd_left: câu ràng buộc dùng "pending confirmation", cả trong thân SKILL.md
    for (const c of after.constraints) expect(c.statement).not.toMatch(/to be (confirmed|determined|decided)/i)
    expect(skillText("constraints-and-compliance")).not.toMatch(/to be confirmed/i)
  })

  it("constraints-and-compliance: ghi ngoài quyền (nfrs, project) bị chặn", () => {
    const ops = [{ op: "set", path: "nfrs[id=N02].statement", value: "x" }, { op: "set", path: "project.vision", value: "x" }]
    const errors = validateOps(sampleSpine(), ops, { writable: WIRED["constraints-and-compliance"].writable, stepId: "S-6.1" })
    expect(errors.map((e) => e.rule)).toEqual(["path_not_writable", "path_not_writable"])
  })

  it("requirements-organization: ví dụ đặt kiểu + nhóm trỏ function có thật, không đụng feature_id", () => {
    const before = sampleSpine()
    const after = applyExample("requirements-organization")
    expect(after.project.req_organization).toBe("user_class")
    expect(after.project.org_groups?.flatMap((g) => g.function_ids)).toEqual(["FN001", "FN014", "FN020", "FN031"])
    expect(after.functions.map((f) => f.feature_id)).toEqual(before.functions.map((f) => f.feature_id))
    expect(opPaths("requirements-organization").some((p) => p.includes("feature_id"))).toBe(false)
  })

  it("requirements-organization: sửa feature_id hoặc ghi project khác bị chặn; nhóm trỏ function không có bị từ chối", () => {
    const writable = WIRED["requirements-organization"].writable
    const ops = [{ op: "set", path: "functions[id=FN001].feature_id", value: "F2" }, { op: "set", path: "project.vision", value: "x" }]
    expect(validateOps(sampleSpine(), ops, { writable, stepId: "S-4.4" }).map((e) => e.rule)).toEqual(["path_not_writable", "path_not_writable"])
    const dangling = [{ op: "set", path: "project.org_groups", value: [{ key: "G1", label: "Lecturer", function_ids: ["FN999"] }] }]
    expect(validateOps(sampleSpine(), dangling, { writable }).length).toBeGreaterThan(0)
  })
})
