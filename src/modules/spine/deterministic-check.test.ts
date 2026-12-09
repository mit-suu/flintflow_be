import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect } from "vitest"
import { spineSchema } from "./spine.schema.js"
import type { Change, Spine, StepStatus } from "./spine.types.js"
import { NON_WAIVABLE_RULES, RULES, checkTableStructure, checkUseCaseName, isAccountAccessUseCase, runDeterministicCheck, useCaseNameIssues, usecaseActorNoPermission, type FlagCandidate, type RuleProfile } from "./deterministic-check.js"
import { buildIdIndex, sectionKeyExists } from "./reference-fields.js"
import { segmentHash } from "./segment-hash.js"
import { renderedDiagramHash } from "./source-hash.js"
import { originalDiagramHash } from "./original-diagram.js"
import { createEmptySpine } from "./spine.repository.js"
import { MODE1_RULE_PROFILE } from "../import/mode1-rule-profile.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE: Spine = spineSchema.parse(
  JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../fixtures/spine-fixture-19-screens.json"), "utf8"))
)

const variant = (fn: (s: Spine) => void): Spine => {
  const s = structuredClone(FIXTURE)
  fn(s)
  return s
}
const red = (c: FlagCandidate[]) => c.filter((f) => f.level === "red")
const byRule = (c: FlagCandidate[], rule: string) => c.filter((f) => f.rule_id === rule)

/** Bước chốt tên hệ thống không có trong fixture; luật tiếng Anh chỉ soi tên dự án sau khi bước đó chốt. */
const withSystemNameStep = (s: Spine, status: StepStatus): void => {
  s.steps = [...s.steps, { id: "B-2.3", status, first_seq: null, last_seq: null, accepted_at: null }]
}

describe("RULES", () => {
  it("17 luật đỏ + 38 luật vàng (luật câu chữ 29148: loophole, absolute_claim, tbd_left, must_not_shall, compound_requirement, statement_stale; tầng 3 theo luật: duplicate_name, vague_wording, source_missing; tầng 2: content_type_missing; mục mẫu chuẩn thiếu: standard_section_missing; theo flow 18/11: template_section_empty và original_text_mentions_changed đỏ, section_stale_at_baseline và section_awaiting_reaccept vàng; FLF-428: screen_no_actor; FLF-418: sequence_component_missing; FLF-278: template_section_absent / _empty; FLF-365: verification_orphan; FLF-366: original_text_mentions_changed; FLF-370: actor_generalization_missing; FLF-483: actor_no_usecase); mọi luật đỏ không waive được (FLF-329)", () => {
    // FLF-528: usecase_actor_no_permission (actor use case không có quyền trên màn, chỉ lúc ký bản)
    expect(RULES.filter((r) => r.level === "red")).toHaveLength(17)
    // FLF-177: thêm screen_placeholder (BUG-03), function_without_uc (BUG-12),
    // derived_from_changed_assumption (BUG-14); mode 1 §4.13: original_diagram_stale;
    // FLF-225: orphan_entity, unresolved_many_to_many (ERD); actor_generalization_invalid, actor_generalization_children_unlisted; screen_actor_ambiguous đã bỏ cùng làn của luồng màn;
    // FLF-370: actor_generalization_missing; FLF-365: verification_orphan; FLF-366: original_text_mentions_changed; đổi mẫu: mục thiếu dùng chung template_section_empty (đỏ) + section_reference_after_migration (vàng)
    // FLF-418: sequence_component_missing
    // FLF-428: screen_no_actor; original_diagram_incomplete (ảnh use case gốc chưa vẽ đủ use case — nhắc, không tự vẽ thêm)
    expect(RULES.filter((r) => r.level === "yellow")).toHaveLength(39)
    expect([...NON_WAIVABLE_RULES].sort()).toEqual(RULES.filter((r) => r.level === "red").map((r) => r.rule_id).sort())
    expect(RULES.filter((r) => r.level === "yellow").every((r) => r.waivable)).toBe(true)
  })
})

describe("runDeterministicCheck - dữ liệu 29148", () => {
  it("mỗi category NFR một dòng: không throw, không thiếu số đo / dead_reference", () => {
    const s = variant((x) => {
      x.nfrs = [...x.nfrs, ...(["interface", "usability", "reliability", "performance", "security", "availability", "maintainability", "portability", "other"] as const).map((category, i) => ({
        id: `NFR9${i}`, category, statement: `The system shall satisfy ${category} needs of users.`, kind: "quantitative" as const, metric: "m", threshold: "1", priority: null
      }))]
    })
    expect(() => runDeterministicCheck(s)).not.toThrow()
    const flags = runDeterministicCheck(s)
    for (const rule of ["nfr_missing_number", "dead_reference", "render_error"]) expect(byRule(flags, rule), rule).toEqual([])
  })

  it("verification_orphan chấp nhận id của statement và constraint", () => {
    const s = variant((x) => {
      x.constraints = [{ id: "CON-01", kind: "design", statement: "Must use PostgreSQL" }]
      x.functions[0].statements = [{ id: `${x.functions[0].id}-S1`, text: "The system shall do X." }]
      x.verifications = [
        { id: "VER-01", requirement_id: "CON-01", method: "inspection" },
        { id: "VER-02", requirement_id: `${x.functions[0].id}-S1`, method: "test" },
        { id: "VER-03", requirement_id: "NOPE-99", method: "test" }
      ]
    })
    const orphans = byRule(runDeterministicCheck(s), "verification_orphan")
    expect(orphans).toHaveLength(1)
    expect(JSON.stringify(orphans[0])).toContain("NOPE-99")
  })
})

describe("statement_stale", () => {
  const withStatements = (): Spine =>
    variant((x) => {
      x.functions[0].statements = [{ id: `${x.functions[0].id}-S1`, text: "The system shall do X." }]
    })
  const change = (seq: number, path: string, txn = `t${seq}`) => ({ seq, path, before: null, value: null, step_id: null, txn })

  it("không phải luật không waive được", () => {
    expect(NON_WAIVABLE_RULES.has("statement_stale")).toBe(false)
    expect(RULES.find((r) => r.rule_id === "statement_stale")).toMatchObject({ level: "yellow", waivable: true })
  })

  it("trigger / luồng / validation đổi sau lần ghi statements ⇒ cờ vàng; soạn lại statements ⇒ gỡ", () => {
    const s = withStatements()
    const id = s.functions[0].id
    expect(byRule(runDeterministicCheck(s, [change(1, `functions[id=${id}].statements`)]), "statement_stale")).toEqual([])
    for (const field of ["trigger", "normal", "abnormal", "validations[statement=x]"]) {
      const flags = byRule(runDeterministicCheck(s, [change(1, `functions[id=${id}].statements`), change(2, `functions[id=${id}].${field}`)]), "statement_stale")
      expect(flags, field).toHaveLength(1)
      expect(flags[0]).toMatchObject({ level: "yellow", section_id: `function:${id}`, target_id: id })
    }
    const rewritten = runDeterministicCheck(s, [change(2, `functions[id=${id}].trigger`), change(3, `functions[id=${id}].statements`)])
    expect(byRule(rewritten, "statement_stale")).toEqual([])
    // cùng một transaction sửa cả hai ⇒ khớp
    expect(byRule(runDeterministicCheck(s, [change(5, `functions[id=${id}].statements`, "tx"), change(6, `functions[id=${id}].trigger`, "tx")]), "statement_stale")).toEqual([])
  })

  it("chức năng không có statements, hoặc sửa field khác (name, priority) ⇒ không cờ", () => {
    const s = withStatements()
    const id = s.functions[0].id
    expect(byRule(runDeterministicCheck(s, [change(1, `functions[id=${id}].priority`)]), "statement_stale")).toEqual([])
    const plain = variant((x) => void (x.functions[0].statements = []))
    expect(byRule(runDeterministicCheck(plain, [change(1, `functions[id=${plain.functions[0].id}].trigger`)]), "statement_stale")).toEqual([])
  })
})

describe("runDeterministicCheck", () => {
  it("fixture đầy đủ: 0 cờ đỏ (kể cả atBaseline); cờ vàng chỉ là screen_no_function, screen_placeholder, function_without_uc, actor_generalization_missing", () => {
    expect(red(runDeterministicCheck(FIXTURE))).toEqual([])
    expect(red(runDeterministicCheck(FIXTURE, [], { atBaseline: true }))).toEqual([])
    const yellowRules = new Set(runDeterministicCheck(FIXTURE).filter((f) => f.level === "yellow").map((f) => f.rule_id))
    for (const r of yellowRules) expect(["screen_no_function", "screen_placeholder", "function_without_uc", "actor_generalization_missing", "absolute_claim"]).toContain(r)
    // FLF-370: fixture có trước luật — Log In gắn thẳng cho 4 actor người, không có actor tổng quát ⇒ đúng một cờ, ở Log In
    expect(byRule(runDeterministicCheck(FIXTURE), "actor_generalization_missing").map((f) => f.target_id)).toEqual(["UC02"])
  })

  it("BUG-03: màn placeholder chưa qua cổng S-5.1 của nó ⇒ cờ vàng mở lại được; qua cổng rồi thì thôi", () => {
    const placeholders = FIXTURE.screens.filter((s) => s.detail_status === "placeholder").map((s) => s.id)
    expect(placeholders.length).toBeGreaterThan(0)
    const flags = byRule(runDeterministicCheck(FIXTURE), "screen_placeholder")
    expect(flags.map((f) => f.target_id).sort()).toEqual([...placeholders].sort())
    expect(flags[0]).toMatchObject({ level: "yellow", remediation_step: `S-5.1@${flags[0].target_id}` })

    // user đã chốt "để sau" ở cổng S-5.1 của màn ⇒ không còn cờ
    const decided = variant((s) =>
      s.steps.push({ id: `S-5.1@${placeholders[0]}`, status: "accepted", first_seq: null, last_seq: null, accepted_at: new Date().toISOString() })
    )
    expect(byRule(runDeterministicCheck(decided), "screen_placeholder").map((f) => f.target_id)).not.toContain(placeholders[0])
  })

  it("BUG-03: chưa qua S-5 thì chưa cảnh báo màn placeholder", () => {
    const early = variant((s) => (s.progress.current_phase = "S-4"))
    expect(byRule(runDeterministicCheck(early), "screen_placeholder")).toEqual([])
  })

  it("BUG-14: sửa giả định mà phần tử sinh ra từ nó không đổi theo ⇒ cờ vàng", () => {
    const nfr = FIXTURE.nfrs[0]
    const withAssumption = variant((s) => {
      s.assumptions.push({
        id: "AS28",
        path: `nfrs[id=${nfr.id}].statement`,
        statement: "Uptime is 99% during business hours",
        rationale: "User chốt 99%",
        origin_step_id: "S-6.3",
        status: "confirmed",
        confirmed_at: "2026-09-22T10:00:00.000Z"
      })
    })
    // Giả định được sửa ở seq 20; NFR lần cuối được ghi ở seq 10 ⇒ NFR đang lạc hậu
    const changes = [
      { seq: 10, path: `nfrs[id=${nfr.id}].statement`, before: null, value: "x", step_id: "S-6.3" },
      { seq: 20, path: "assumptions[id=AS28].statement", before: "cũ", value: "mới", step_id: null }
    ]
    const flags = byRule(runDeterministicCheck(withAssumption, changes), "derived_from_changed_assumption")
    expect(flags).toHaveLength(1)
    expect(flags[0]).toMatchObject({ level: "yellow", target_id: "AS28" })
    expect(flags[0].message).toContain(nfr.id)

    // NFR được cập nhật sau đó ⇒ cờ biến mất
    const after = [...changes, { seq: 30, path: `nfrs[id=${nfr.id}].statement`, before: "x", value: "y", step_id: "S-6.3" }]
    expect(byRule(runDeterministicCheck(withAssumption, after), "derived_from_changed_assumption")).toEqual([])
  })

  it("FLF-198: xac nhan gia dinh (khong sua noi dung) thi KHONG sinh co vang", () => {
    const nfr = FIXTURE.nfrs[0]
    const withAssumption = variant((s) => {
      s.assumptions.push({
        id: "AS29",
        path: `nfrs[id=${nfr.id}].statement`,
        statement: "Uptime is 99% during business hours",
        rationale: "User xac nhan",
        origin_step_id: "S-6.3",
        status: "confirmed",
        confirmed_at: "2026-09-22T10:00:00.000Z"
      })
    })
    // Chi co lượt ghi `status` (unconfirmed -> confirmed) sau khi NFR duoc ghi: noi dung khong doi.
    const changes = [
      { seq: 10, path: `nfrs[id=${nfr.id}].statement`, before: null, value: "x", step_id: "S-6.3" },
      { seq: 20, path: "assumptions[id=AS29].status", before: "unconfirmed", value: "confirmed", step_id: null }
    ]
    expect(byRule(runDeterministicCheck(withAssumption, changes), "derived_from_changed_assumption")).toEqual([])

    // Bac bo thi van canh bao: field dan xuat dang dua tren mot gia dinh da bi bo
    const rejected = variant((s) => {
      s.assumptions.push({ ...withAssumption.assumptions[withAssumption.assumptions.length - 1], id: "AS30", status: "rejected" })
    })
    const rejectChanges = [
      { seq: 10, path: `nfrs[id=${nfr.id}].statement`, before: null, value: "x", step_id: "S-6.3" },
      { seq: 20, path: "assumptions[id=AS30].status", before: "unconfirmed", value: "rejected", step_id: null }
    ]
    expect(byRule(runDeterministicCheck(rejected, rejectChanges), "derived_from_changed_assumption")).toHaveLength(1)
  })

  it("E2E FAP #21: câu được viết lại rồi user xác nhận ở lượt sau ⇒ không cờ; user tự sửa + xác nhận cùng txn ⇒ vẫn cờ", () => {
    const nfr = FIXTURE.nfrs[0]
    const spine = variant((s) => {
      s.assumptions.push({
        id: "AS31",
        path: `nfrs[id=${nfr.id}].statement`,
        statement: "Uptime is 99%",
        rationale: "r",
        origin_step_id: "S-6.3",
        status: "confirmed",
        confirmed_at: "2026-09-22T10:00:00.000Z"
      })
    })
    const base = { before: null, value: "x", step_id: null }
    const reworded = [
      { ...base, seq: 10, path: `nfrs[id=${nfr.id}].statement`, txn: "t1" },
      { ...base, seq: 20, path: "assumptions[id=AS31].statement", txn: "t2" },
      { ...base, seq: 30, path: "assumptions[id=AS31].status", txn: "t3" }
    ]
    expect(byRule(runDeterministicCheck(spine, reworded), "derived_from_changed_assumption")).toEqual([])

    const userEdit = [
      { ...base, seq: 10, path: `nfrs[id=${nfr.id}].statement`, txn: "t1" },
      { ...base, seq: 20, path: "assumptions[id=AS31].statement", txn: "t2" },
      { ...base, seq: 21, path: "assumptions[id=AS31].status", txn: "t2" }
    ]
    expect(byRule(runDeterministicCheck(spine, userEdit), "derived_from_changed_assumption")).toHaveLength(1)
  })

  it("BUG-12: function nền không use case nào tham chiếu ⇒ cờ vàng về S-3.2", () => {
    const withBackground = variant((s) => {
      s.functions.push({
        id: "FN900",
        screen_id: null,
        feature_id: s.features[0].id,
        order: 99,
        name: "Send Appointment Reminder",
        trigger: "24h before the appointment",
        description: "",
        normal: [],
        abnormal: [],
        validations: [],
        business_rule_ids: [],
        priority: null
      })
    })
    expect(byRule(runDeterministicCheck(withBackground), "function_without_uc")).toContainEqual(
      expect.objectContaining({ target_id: "FN900", level: "yellow", remediation_step: "S-3.2" })
    )
  })

  it("orphan_entity: ERD phải liên thông - entity đứng riêng và cụm tách rời đều bị bắt; chờ S-4.5", () => {
    const split = variant((s) => {
      s.entities.push({ id: "E90", name: "Island", description: "", relations: ["E90"] })
      s.entities.push({ id: "E91", name: "Child Only", description: "", relations: [] })
      s.entities.push({ id: "E92", name: "Parent", description: "", relations: ["E91"], relation_verbs: { E91: "owns" } })
    })
    const flags = byRule(runDeterministicCheck(split, [], { atBaseline: true }), "orphan_entity")
    expect(flags.map((f) => f.target_id).sort()).toEqual(["E90", "E91", "E92"])
    expect(flags.find((f) => f.target_id === "E90")!.message).toContain("không có quan hệ")
    expect(flags.find((f) => f.target_id === "E92")!.message).toContain("cụm 2 entity")
    expect(flags[0]).toMatchObject({ level: "yellow", section_id: "fixed:3.1.5", remediation_step: "S-4.5" })
    expect(byRule(runDeterministicCheck(variant((s) => (s.steps = []))), "orphan_entity")).toEqual([])
    const single = variant((s) => (s.entities = [{ id: "E01", name: "Only", description: "", relations: [] }]))
    expect(byRule(runDeterministicCheck(single, [], { atBaseline: true }), "orphan_entity")).toEqual([])
    // Nối cụm vào khối chính (quan hệ theo chiều con → cha vẫn tính là liên thông) ⇒ hết cờ
    const joined = variant((s) => {
      s.entities.push({ id: "E91", name: "Child Only", description: "", relations: [] })
      s.entities.push({ id: "E92", name: "Parent", description: "", relations: ["E91", "E01"] })
    })
    expect(byRule(runDeterministicCheck(joined, [], { atBaseline: true }), "orphan_entity")).toEqual([])
  })

  it("orphan_entity_at_baseline: ERD rời chặn ký baseline (đỏ, chỉ ở S-9)", () => {
    const split = variant((s) => s.entities.push({ id: "E90", name: "Island", description: "", relations: [] }))
    expect(byRule(runDeterministicCheck(split, [], { atBaseline: true }), "orphan_entity_at_baseline")).toEqual([
      expect.objectContaining({ level: "red", target_id: "E90", section_id: "fixed:3.1.5", remediation_step: "S-4.5" })
    ])
    expect(byRule(runDeterministicCheck(split), "orphan_entity_at_baseline")).toEqual([])
  })

  it("unresolved_many_to_many: cặp trỏ lẫn nhau ⇒ một cờ ở id nhỏ hơn; tự thân và một chiều thì không", () => {
    const mutual = variant((s) => {
      s.entities.push({ id: "E90", name: "Exam Paper", description: "", relations: ["E91", "E92", "E90"] })
      s.entities.push({ id: "E91", name: "Question", description: "", relations: ["E90"] })
      s.entities.push({ id: "E92", name: "Tag", description: "", relations: ["E90"] })
      s.entities.push({ id: "E93", name: "Topic", description: "", relations: ["E91"] })
    })
    const flags = byRule(runDeterministicCheck(mutual, [], { atBaseline: true }), "unresolved_many_to_many")
    expect(flags.map((f) => f.target_id)).toEqual(["E90"])
    expect(flags[0]).toMatchObject({ level: "yellow", section_id: "fixed:3.1.5", remediation_step: "S-4.5" })
    expect(flags[0].message).toContain('"Question", "Tag"')
    expect(byRule(runDeterministicCheck(FIXTURE, [], { atBaseline: true }), "unresolved_many_to_many")).toEqual([])
  })

  it("orphan_screen: màn đứng riêng trong luồng, popup không ai mở; màn không actor người nào dùng ⇒ screen_no_actor (FLF-428)", () => {
    const all = runDeterministicCheck(
        variant((s) => {
          const tpl = s.screens.find((x) => x.id === "S13")!
          s.screens.push({ ...tpl, id: "S20", name: "No Actor", flow_to: [], primary_function_id: null })
          s.permissions.push({ id: "P999", screen_id: "S21", role_id: s.roles[0].id, action: "view" })
          s.screens.push({ ...tpl, id: "S21", name: "Isolated", flow_to: [] })
          s.permissions.push({ id: "P998", screen_id: "S22", role_id: s.roles[0].id, action: "view" })
          s.screens.push({ ...tpl, id: "S22", name: "Lonely Popup", flow_to: [], is_popup: true })
        })
      )
    const flags = byRule(all, "orphan_screen")
    expect(flags.map((f) => f.target_id)).toEqual(["S20", "S21", "S22"])
    expect(flags.every((f) => f.level === "yellow" && f.section_id === "fixed:3.1.1" && f.remediation_step === "S-4.2")).toBe(true)
    const noActor = byRule(all, "screen_no_actor")
    expect(noActor).toMatchObject([{ target_id: "S20", level: "yellow", section_id: "fixed:3.1.3", remediation_step: "S-4.3" }])
    expect(noActor[0].message).toBe('Màn hình "No Actor" chưa có tác nhân nào dùng: màn không có trong bảng phân quyền và không có chức năng nào của use case trên màn')
  })

  it("FLF-428: màn có trong luồng mà không ai dùng ⇒ chỉ screen_no_actor, câu cờ không nói 'không nằm trong luồng'", () => {
    const s = variant((x) => {
      x.screens.push({ ...x.screens.find((y) => y.id === "S13")!, id: "S20", name: "Home", flow_to: [{ to: "S01" }], primary_function_id: null })
      x.screens.find((y) => y.id === "S01")!.flow_to.push({ to: "S20" })
    })
    const flags = runDeterministicCheck(s)
    expect(byRule(flags, "orphan_screen").map((f) => f.target_id)).not.toContain("S20")
    expect(byRule(flags, "screen_no_actor").map((f) => f.target_id)).toEqual(["S20"])
    const atBaseline = byRule(runDeterministicCheck(s, [], { atBaseline: true }), "orphan_screen_at_baseline").find((f) => f.target_id === "S20")
    expect(atBaseline).toMatchObject({ level: "red", section_id: "fixed:3.1.3", remediation_step: "S-4.3" })
    expect(atBaseline!.message).toContain("chưa có tác nhân nào dùng")
    expect(atBaseline!.message).not.toContain("không nằm trong luồng")
  })

  it("orphan_screen: màn thuộc actor qua use case (kể cả Guest) không mồ côi; chỉ role không gắn actor thì không đủ", () => {
    const tpl = (s: Spine) => s.screens.find((x) => x.id === "S13")!
    const withScreen = (link: (s: Spine) => void) =>
      variant((s) => {
        s.roles.push({ id: "R99", name: "Guest", actor_id: null })
        s.permissions.push({ id: "P999", screen_id: "S20", role_id: "R99", action: "view" })
        s.screens.push({ ...tpl(s), id: "S20", name: "Reset Password", flow_to: [], primary_function_id: null })
        s.screens.find((x) => x.id === "S01")!.flow_to.push({ to: "S20" })
        link(s)
      })
    const flagged = (s: Spine) => byRule(runDeterministicCheck(s, [], { atBaseline: true }), "screen_no_actor").map((f) => f.target_id)

    expect(flagged(withScreen(() => undefined))).toContain("S20")
    const linked = withScreen((s) => {
      s.functions.push({ ...s.functions[0], id: "FN900", screen_id: "S20" })
      s.use_cases.push({ id: "UC900", name: "Reset Own Password", actor_ids: ["A04"], function_ids: ["FN900"], description: "", includes: [], extends: [] })
    })
    expect(flagged(linked)).not.toContain("S20")
    expect(byRule(runDeterministicCheck(linked, [], { atBaseline: true }), "orphan_screen_at_baseline").map((f) => f.target_id)).not.toContain("S20")
  })

  it("orphan_screen_at_baseline: màn mồ côi thành cờ đỏ chỉ khi ký baseline", () => {
    const orphaned = variant((s) => {
      s.screens.push({ ...s.screens.find((x) => x.id === "S13")!, id: "S20", name: "No Actor", flow_to: [] })
    })
    expect(byRule(runDeterministicCheck(orphaned), "orphan_screen_at_baseline")).toEqual([])
    expect(byRule(runDeterministicCheck(orphaned, [], { atBaseline: true }), "orphan_screen_at_baseline")).toMatchObject([
      { level: "red", section_id: "fixed:3.1.1", target_id: "S20", remediation_step: "S-4.2" }
    ])
  })

  it("xoá actor thẳng tay ⇒ dead_reference ở §2.2.2, remediation S-3.2", () => {
    const flags = byRule(runDeterministicCheck(variant((s) => (s.actors = s.actors.filter((a) => a.id !== "A08")))), "dead_reference")
    const inUseCases = flags.filter((f) => (f.target_id ?? "").startsWith("use_cases["))
    expect(inUseCases.map((f) => f.target_id).sort()).toEqual(["use_cases[id=UC01].actor_ids[=A08]", "use_cases[id=UC03].actor_ids[=A08]"])
    expect(inUseCases.every((f) => f.section_id === "fixed:2.2.2" && f.remediation_step === "S-3.2")).toBe(true)
    // Message sơ đồ tuần tự trỏ actor đã xoá: cờ nằm ở mục của function
    expect(flags.filter((f) => (f.target_id ?? "").startsWith("functions[")).map((f) => f.section_id).sort()).toEqual(["function:FN010", "function:FN084"])
  })

  it("mảng bảo vệ rỗng ⇒ array_empty + section_empty", () => {
    const flags = runDeterministicCheck(variant((s) => (s.common_requirements = [])))
    expect(byRule(flags, "array_empty")).toMatchObject([{ section_id: "fixed:5.2", target_id: "common_requirements", remediation_step: "S-7.2" }])
    expect(byRule(flags, "section_empty")).toMatchObject([{ section_id: "fixed:5.2" }])
  })

  it("FLF-428 (AC-38.8): ảnh sơ đồ gốc của khách được giữ ⇒ mục sơ đồ có dữ liệu, không section_empty", () => {
    const originalImage = (kind: "usecase" | "screen_flow" | "erd") => ({
      id: `CS-${kind}`,
      heading: "",
      level: 5,
      blocks: [{ kind: "image" as const, text: "", rows: null, image_ref: `word/media/${kind}.png`, diagram: { kind, source_hash: "x" } }],
      source: "import" as const
    })
    const noDiagrams = (s: Spine) => {
      s.diagrams = s.diagrams.filter((d) => !["usecase", "screen_flow", "erd"].includes(d.kind))
      s.screens.forEach((x) => Object.assign(x, { flow_to: [], is_popup: false, tabs: [] }))
      s.entities = []
    }
    const without = byRule(runDeterministicCheck(variant(noDiagrams)), "section_empty").map((f) => f.section_id)
    expect(without).toEqual(expect.arrayContaining(["fixed:2.2.1", "fixed:3.1.1", "fixed:3.1.5"]))
    const kept = variant((s) => {
      noDiagrams(s)
      s.custom_sections = [originalImage("usecase"), originalImage("screen_flow"), originalImage("erd")]
    })
    const after = byRule(runDeterministicCheck(kept), "section_empty").map((f) => f.section_id)
    expect(after).not.toContain("fixed:2.2.1")
    expect(after).not.toContain("fixed:3.1.1")
    expect(after).not.toContain("fixed:3.1.5")
  })

  it("NFR reliability thiếu metric ⇒ nfr_missing_number", () => {
    const n = FIXTURE.nfrs.find((x) => x.category === "reliability")!
    const flags = byRule(runDeterministicCheck(variant((s) => delete s.nfrs.find((x) => x.id === n.id)!.metric)), "nfr_missing_number")
    expect(flags).toMatchObject([{ section_id: "fixed:4.2.2", target_id: n.id, remediation_step: "S-6.3" }])
  })

  it("render_error / diagram_stale (hash TBD bỏ qua, hash đúng không cờ)", () => {
    const d = FIXTURE.diagrams.find((x) => x.kind === "usecase")!
    const errored = runDeterministicCheck(variant((s) => Object.assign(s.diagrams.find((x) => x.id === d.id)!, { render_status: "error", error: "syntax" })))
    expect(byRule(errored, "render_error")).toMatchObject([{ section_id: "fixed:2.2.1", target_id: d.id, remediation_step: "S-3.6" }])

    const wrong = runDeterministicCheck(variant((s) => (s.diagrams.find((x) => x.id === d.id)!.source_hash = "0".repeat(64))))
    expect(byRule(wrong, "diagram_stale")).toMatchObject([{ target_id: d.id }])

    const fresh = variant((s) => (s.diagrams.find((x) => x.id === d.id)!.source_hash = renderedDiagramHash(FIXTURE, d)))
    expect(byRule(runDeterministicCheck(fresh), "diagram_stale")).toEqual([])
  })

  it("FLF-418 sequence_component_missing: chỉ khi mức component, function có sơ đồ mà thiếu dữ liệu thành phần", () => {
    const component = { renderContext: { sequenceLevel: "component" as const } }
    expect(byRule(runDeterministicCheck(FIXTURE), "sequence_component_missing")).toEqual([])
    expect(byRule(runDeterministicCheck(FIXTURE, [], { renderContext: { sequenceLevel: "system" } }), "sequence_component_missing")).toEqual([])
    const missing = byRule(runDeterministicCheck(FIXTURE, [], component), "sequence_component_missing")
    expect(missing.find((f) => f.target_id === "FN001")).toMatchObject({ level: "yellow", section_id: "function:FN001", remediation_step: "S-5.4@S01" })
    const filled = variant((s) => {
      s.functions.find((f) => f.id === "FN001")!.component_interactions = [
        { from: "A01", to: "S01", message: "Submit email and password", kind: "request", flow: "normal" },
        { from: "S01", to: "A01", message: "Open project dashboard", kind: "response", flow: "normal" }
      ]
    })
    expect(byRule(runDeterministicCheck(filled, [], component), "sequence_component_missing").map((f) => f.target_id)).not.toContain("FN001")
  })

  it("P12 (N2): sơ đồ tuần tự của chức năng lệch / lỗi ⇒ remediation_step là S-5.4 của vòng màn chứa chức năng (S-5.4@S01)", () => {
    const uc = FIXTURE.diagrams.find((x) => x.kind === "usecase")!
    const seq = { ...uc, id: "D90", kind: "sequence" as const, owner_id: "FN001", section: "function:FN001", format: "puml" as const, source_hash: "0".repeat(64) }
    const stale = runDeterministicCheck(variant((s) => s.diagrams.push(structuredClone(seq) as never)))
    expect(byRule(stale, "diagram_stale")).toMatchObject([{ target_id: "D90", remediation_step: "S-5.4@S01" }])
    const errored = runDeterministicCheck(variant((s) => s.diagrams.push({ ...structuredClone(seq), render_status: "error", error: "syntax" } as never)))
    expect(byRule(errored, "render_error")).toMatchObject([{ target_id: "D90", remediation_step: "S-5.4@S01" }])
  })

  it("hình tách phần (D02, D02-2, D02-3) cùng lệch ⇒ một cờ diagram_stale, gắn phần đầu (FLF-296)", () => {
    const d = FIXTURE.diagrams.find((x) => x.kind === "usecase")!
    const split = variant((s) => {
      const stale = { ...s.diagrams.find((x) => x.id === d.id)!, source_hash: "0".repeat(64) }
      // Thứ tự lưu không theo id: phần sau đứng trước phần đầu
      s.diagrams = [...s.diagrams.filter((x) => x.id !== d.id), { ...stale, id: `${d.id}-3` }, stale, { ...stale, id: `${d.id}-2` }]
    })
    expect(byRule(runDeterministicCheck(split), "diagram_stale")).toMatchObject([{ section_id: "fixed:2.2.1", target_id: d.id }])
  })

  it("luật S-9 chỉ chạy khi atBaseline", () => {
    const spine = variant((s) => {
      s.screens.find((x) => x.id === "S02")!.detail_status = "pending"
      s.assumptions[0].status = "unconfirmed"
      s.steps.find((x) => x.id === "S-7.2")!.status = "revision_requested"
    })
    const changes: Change[] = [
      { projectId: "p", seq: 10_000, txn: "t", op: "set", path: "entities[id=E01].name", before: "a", value: "b", reason: null, at: "2026-09-14T08:00:00.000Z", by: "u", step_id: null }
    ]
    const normal = runDeterministicCheck(spine, changes)
    for (const rule of ["screen_pending_at_baseline", "unconfirmed_assumption", "section_stale_at_baseline", "section_awaiting_reaccept"]) {
      expect(byRule(normal, rule), rule).toEqual([])
    }

    const atBaseline = runDeterministicCheck(spine, changes, { atBaseline: true })
    expect(byRule(atBaseline, "screen_pending_at_baseline")).toMatchObject([{ target_id: "S02", section_id: "function:FN006", remediation_step: "S-5.1@S02" }])
    // L11c: `remediation_step` là step XỬ LÝ được cờ (S-9.2 Assumption Sweep), không phải step đã sinh ra giả
    // định — trỏ về nơi sinh thì chạy lại bao nhiêu lần cũng không đóng được cờ, chỉ đốt trần 8 lượt gọi model.
    expect(byRule(atBaseline, "unconfirmed_assumption")).toMatchObject([
      { target_id: "AS01", section_id: "fixed:4.2.2", remediation_step: "S-9.2" }
    ])
    // Câu cho người đọc: nêu nội dung giả định, không in mã step sinh ra nó
    expect(byRule(atBaseline, "unconfirmed_assumption")[0]?.message).toContain("chưa được xác nhận")
    expect(byRule(atBaseline, "unconfirmed_assumption")[0]?.message).not.toContain("S-6.3")
    expect(byRule(atBaseline, "section_stale_at_baseline").map((f) => f.section_id)).toContain("fixed:3.1.5")
    expect(byRule(atBaseline, "section_awaiting_reaccept")).toMatchObject([{ section_id: "fixed:5.2", remediation_step: "S-7.2" }])
  })

  it("E2E FAP #18: mục nhiều bước sở hữu ⇒ 'Duyệt lại ở' trỏ bước đang chờ duyệt, không phải bước đầu đã chốt", () => {
    const spine = variant((s) => {
      s.steps.find((x) => x.id === "S-3.4")!.status = "revision_requested"
    })
    expect(byRule(runDeterministicCheck(spine, [], { atBaseline: true }), "section_awaiting_reaccept")).toMatchObject([
      { section_id: "fixed:2.2.2", remediation_step: "S-3.4" }
    ])
  })

  it("FLF-413: khung <<Feature Name>> / <<Function Name>> của mẫu không bắn empty_feature / function_without_uc", () => {
    const flags = runDeterministicCheck(
      variant((s) => {
        s.features.push({ id: "F-3.2", name: "<<Feature Name 1>>", order: s.features.length })
        s.functions.push({ ...s.functions[0], id: "FR-3.2.1", feature_id: "F-3.2", screen_id: null, order: 0, name: "<<Function Name 1>>", validations: [] })
        s.features.push({ id: "F-3.3", name: "<<Feature Name 2>>", order: s.features.length })
      })
    )
    expect(flags.filter((f) => f.target_id === "F-3.3" || f.target_id === "FR-3.2.1")).toEqual([])
  })

  it("luật vàng cardinality + non_english_content (bỏ qua addendum)", () => {
    const flags = runDeterministicCheck(
      variant((s) => {
        s.roles[0].actor_id = null
        s.actors.push({ id: "A99", name: "Auditor", kind: "human", description: "" })
        s.use_cases[0].function_ids = []
        s.features.push({ id: "F7", name: "Empty", order: 6 })
        s.screens.push({ ...s.screens[1], id: "S99", name: "Unlinked Screen", flow_to: [], primary_function_id: null })
        s.actors[1].description = "Người dùng cuối"
      })
    )
    expect(byRule(flags, "role_no_actor")).toMatchObject([{ target_id: FIXTURE.roles[0].id }])
    expect(byRule(flags, "orphan_actor")).toMatchObject([{ target_id: "A99", remediation_step: "S-3.2" }])
    expect(byRule(flags, "usecase_no_function")).toMatchObject([{ target_id: FIXTURE.use_cases[0].id }])
    expect(byRule(flags, "empty_feature")).toMatchObject([{ section_id: "feature:F7" }])
    expect(byRule(flags, "screen_no_function")).toMatchObject([{ target_id: "S99" }])
    expect(byRule(flags, "non_english_content")).toMatchObject([{ target_id: FIXTURE.actors[1].id }])
    expect(flags.every((f) => f.level === "yellow" || f.rule_id === "dead_reference")).toBe(true)
  })


  it("FLF-265: non_english_content chỉ đọc Spine - dự án mode 2 có ngôn ngữ tài liệu vi vẫn bị bắt chữ Việt; mode 1 vẫn tắt", () => {
    // Ngôn ngữ tài liệu nằm ở Project, bản dịch ở SpineTranslation — luật không nhận cả hai, Spine mode 2 vẫn phải tiếng Anh
    const vietnameseInSpine = variant((s) => {
      s.actors[1].name = "Quản trị viên"
    })
    expect(byRule(runDeterministicCheck(vietnameseInSpine), "non_english_content")).toMatchObject([{ target_id: FIXTURE.actors[1].id }])
    expect(byRule(runDeterministicCheck(vietnameseInSpine, [], { ruleProfile: MODE1_RULE_PROFILE }), "non_english_content")).toEqual([])
    // Spine tiếng Anh (bản tiếng Việt chỉ ở lớp bản dịch) ⇒ không cờ
    expect(byRule(runDeterministicCheck(FIXTURE), "non_english_content")).toEqual([])
  })

  it("BUG-11: đã có system_name tiếng Anh ⇒ không quét project.name nữa", () => {
    const viName = (s: Spine) => {
      s.project.name = "Phòng khám Minh An"
      withSystemNameStep(s, "accepted")
    }
    const withoutSystemName = variant((s) => {
      viName(s)
      s.project.system_name = null
    })
    expect(byRule(runDeterministicCheck(withoutSystemName), "non_english_content")).toMatchObject([
      { section_id: "fixed:1", remediation_step: "S-2.1" }
    ])

    const withSystemName = variant((s) => {
      viName(s)
      s.project.system_name = "Minh An Booking"
    })
    expect(byRule(runDeterministicCheck(withSystemName), "non_english_content").filter((f) => f.section_id === "fixed:1")).toEqual([])
  })

  it("quan hệ use case hỏng: tự tham chiếu, vòng, cùng cặp hai quan hệ ⇒ cờ đỏ", () => {
    const relation = (s: Spine) => byRule(runDeterministicCheck(s), "usecase_relation_invalid")
    const uc = (s: Spine, id: string) => s.use_cases.find((u) => u.id === id)!

    const self = relation(variant((s) => (uc(s, "UC01").includes = ["UC01"])))
    expect(self).toMatchObject([{ target_id: "UC01", level: "red", section_id: "fixed:2.2.2", remediation_step: "S-3.4" }])
    expect(self[0].message).toContain("tự tham chiếu")

    const cycle = relation(variant((s) => {
      uc(s, "UC01").includes = ["UC02"]
      uc(s, "UC02").includes = ["UC01"]
    }))
    // Mọi use case trên vòng đều bị cờ, không riêng use case đóng vòng
    expect(cycle.map((f) => f.target_id).sort()).toEqual(["UC01", "UC02"])
    expect(cycle.every((f) => f.message.includes("vòng"))).toBe(true)

    const cycle3 = relation(variant((s) => {
      uc(s, "UC04").extends = ["UC05"]
      uc(s, "UC05").extends = ["UC06"]
      uc(s, "UC06").extends = ["UC04"]
    }))
    expect(cycle3.map((f) => f.target_id).sort()).toEqual(["UC04", "UC05", "UC06"])

    // Vòng khép qua node đã duyệt xong (UC01→UC05→UC02→UC01 trong khi UC02 được thăm trước qua UC01→UC02)
    const crossEdge = relation(variant((s) => {
      uc(s, "UC01").includes = ["UC02", "UC05"]
      uc(s, "UC02").includes = ["UC01"]
      uc(s, "UC05").includes = ["UC02"]
    }))
    expect(crossEdge.map((f) => f.target_id).sort()).toEqual(["UC01", "UC02", "UC05"])

    const both = relation(variant((s) => {
      uc(s, "UC01").includes = ["UC02"]
      uc(s, "UC02").extends = ["UC01"]
    }))
    expect(both.map((f) => f.target_id).sort()).toEqual(["UC01", "UC02"])
    expect(both.every((f) => f.message.includes("vừa include vừa extend"))).toBe(true)
    expect(both.every((f) => f.message.includes("vòng"))).toBe(false)
  })

  it("use case không actor, không quan hệ ⇒ usecase_floating", () => {
    const flags = byRule(runDeterministicCheck(variant((s) => (s.use_cases.find((u) => u.id === "UC16")!.actor_ids = []))), "usecase_floating")
    expect(flags).toMatchObject([{ target_id: "UC16", level: "yellow", section_id: "fixed:2.2.2", remediation_step: "S-3.2" }])
    // UC14 extends UC15 và UC13 bị include ⇒ không lơ lửng dù gỡ hết actor
    for (const id of ["UC14", "UC13"]) {
      expect(byRule(runDeterministicCheck(variant((s) => (s.use_cases.find((u) => u.id === id)!.actor_ids = []))), "usecase_floating")).toEqual([])
    }
  })

  it("đặt tên: ngữ nghĩa và chính tả là hai rule_id khác nhau, cùng target vẫn ra hai cờ", () => {
    const named = (name: string, rule: string) =>
      byRule(runDeterministicCheck(variant((s) => (s.use_cases.find((u) => u.id === "UC05")!.name = name))), rule)

    expect(named("Manage Projects", "usecase_name_semantic")).toMatchObject([{ target_id: "UC05", remediation_step: "S-3.2" }])
    expect(named("Manage Projects", "usecase_name_style")).toEqual([])
    expect(named("manage projects", "usecase_name_semantic")).toHaveLength(1)
    expect(named("manage projects", "usecase_name_style")).toHaveLength(1)

    const actorFlags = byRule(runDeterministicCheck(variant((s) => (s.actors[0].name = "User"))), "actor_name_shape")
    expect(actorFlags).toMatchObject([{ target_id: FIXTURE.actors[0].id, level: "yellow", section_id: "fixed:2.1", remediation_step: "S-3.1" }])
  })

  it("FLF-483 (H1): sau khi thu hẹp phạm vi, actor con không còn use case riêng ⇒ cờ vàng actor_no_usecase; còn use case riêng thì không", () => {
    const narrowed = variant((s) => {
      s.actors.push({ id: "A10", name: "User", kind: "human", description: "Any signed-in person: a business ANALYST or an Administrator." })
      s.actors.find((a) => a.id === "A02")!.parent_id = "A10"
      s.actors.find((a) => a.id === "A03")!.parent_id = "A10"
      s.use_cases = s.use_cases.filter((u) => !["UC20", "UC21"].includes(u.id))
      for (const u of s.use_cases) u.actor_ids = u.actor_ids.filter((a) => a !== "A03")
      s.use_cases.find((u) => u.id === "UC02")!.actor_ids.push("A10")
    })
    const flags = byRule(runDeterministicCheck(narrowed), "actor_no_usecase")
    expect(flags).toMatchObject([{ target_id: "A03", level: "yellow", section_id: "fixed:2.1", remediation_step: "S-3.2" }])
    expect(flags[0].message).toContain(FIXTURE.actors.find((a) => a.id === "A03")!.name)
    // A02 vẫn còn use case riêng, A10 là tác nhân tổng quát có use case riêng ⇒ không cờ
    expect(flags.map((f) => f.target_id)).not.toContain("A02")
    expect(flags.map((f) => f.target_id)).not.toContain("A10")
    // actor không thuộc use case nào và không có cha vẫn là orphan_actor, không nhân đôi cờ
    expect(byRule(runDeterministicCheck(narrowed), "orphan_actor").map((f) => f.target_id)).not.toContain("A03")
  })

  it("FLF-483 (H1): vai trò công khai Guest không gắn tác nhân không bị cờ; vai trò khác không gắn tác nhân vẫn bị", () => {
    const flags = byRule(
      runDeterministicCheck(
        variant((s) => {
          s.roles[0].actor_id = null
          s.roles[0].name = "Guest"
          s.roles[1].actor_id = null
          s.roles[1].name = "Auditor"
          s.roles.push({ id: "R98", name: "Khách", actor_id: null }, { id: "R99", name: "Khách hàng", actor_id: null })
        })
      ),
      "role_no_actor"
    )
    expect(flags.map((f) => f.target_id).sort()).toEqual([FIXTURE.roles[1].id, "R99"].sort())
  })

  it("generalization: actor cha tên User được miễn A2, actor con thừa kế use case, parent_id sai ⇒ cờ vàng", () => {
    const general = variant((s) => {
      s.actors.push({ id: "A10", name: "User", kind: "human", description: "Any signed-in person." })
      s.actors.find((a) => a.id === "A02")!.parent_id = "A10"
      s.actors.find((a) => a.id === "A03")!.parent_id = "A10"
      // A03 không còn use case riêng nào — vẫn không mồ côi vì thừa kế từ User
      s.use_cases = s.use_cases.filter((u) => !["UC20", "UC21"].includes(u.id))
      for (const u of s.use_cases) u.actor_ids = u.actor_ids.filter((a) => a !== "A03")
      s.use_cases.find((u) => u.id === "UC02")!.actor_ids.push("A10")
    })
    const flags = runDeterministicCheck(general)
    expect(byRule(flags, "actor_name_shape").filter((f) => f.target_id === "A10")).toEqual([])
    expect(byRule(flags, "orphan_actor").map((f) => f.target_id)).not.toContain("A03")
    expect(byRule(flags, "actor_generalization_invalid")).toEqual([])
    // mô tả của User chỉ nêu Business Analyst, thiếu Administrator ⇒ cờ vàng ở actor tổng quát; nêu đủ (không phân biệt hoa thường) thì hết
    expect(byRule(flags, "actor_generalization_children_unlisted")).toMatchObject([{ target_id: "A10", level: "yellow", section_id: "fixed:2.1", remediation_step: "S-3.1" }])
    expect(byRule(flags, "actor_generalization_children_unlisted")[0].message).toContain("Business Analyst, Administrator")
    const listed = variant((s) => {
      s.actors.push({ id: "A10", name: "User", kind: "human", description: "Any signed-in person: a business ANALYST or an Administrator." })
      s.actors.find((a) => a.id === "A02")!.name = "Business Analyst"
      s.actors.find((a) => a.id === "A02")!.parent_id = "A10"
      s.actors.find((a) => a.id === "A03")!.parent_id = "A10"
    })
    expect(byRule(runDeterministicCheck(listed), "actor_generalization_children_unlisted")).toEqual([])
    expect(byRule(runDeterministicCheck(FIXTURE), "actor_generalization_children_unlisted")).toEqual([])

    const wrong = runDeterministicCheck(variant((s) => (s.actors.find((a) => a.id === "A01")!.parent_id = "A05")))
    expect(byRule(wrong, "actor_generalization_invalid")).toMatchObject([{ target_id: "A01", level: "yellow", section_id: "fixed:2.1", remediation_step: "S-3.1" }])
    expect(byRule(runDeterministicCheck(variant((s) => (s.actors[0].parent_id = "A99"))), "dead_reference")).toHaveLength(1)
  })

  describe("FLF-370 actor_generalization_missing", () => {
    const uc = (id: string, name: string, actor_ids: string[]) => ({ id, name, actor_ids, function_ids: [], description: `${name}.`, includes: [], extends: [] })
    const portal = (fn?: (s: Spine) => void): Spine =>
      variant((s) => {
        s.actors = [
          { id: "A01", name: "Student", kind: "human", description: "Studies at the university." },
          { id: "A02", name: "Lecturer", kind: "human", description: "Teaches courses." },
          { id: "A03", name: "Identity Provider", kind: "system", description: "University single sign-on." }
        ]
        s.roles = []
        s.use_cases = [uc("UC01", "Log In", ["A01", "A02"]), uc("UC02", "Reset Password", ["A02", "A01"]), uc("UC03", "View Timetable", ["A01", "A02"])]
        fn?.(s)
      })
    const missing = (s: Spine, options?: Parameters<typeof runDeterministicCheck>[2]) => byRule(runDeterministicCheck(s, [], options), "actor_generalization_missing")
    const withUser = (s: Spine) => {
      s.actors.push({ id: "A10", name: "User", kind: "human", description: "Any signed-in Student or Lecturer." })
      s.actors[0].parent_id = "A10"
      s.actors[1].parent_id = "A10"
    }

    it("use case tài khoản gắn ≥ 2 actor người, chưa có cha ⇒ một cờ cho cả nhóm, nêu tên use case và tác nhân", () => {
      const flags = missing(portal())
      expect(flags).toMatchObject([{ level: "yellow", section_id: "fixed:2.1", target_id: "UC01", remediation_step: "S-3.1" }])
      expect(flags[0].message).toContain('"Log In", "Reset Password"')
      expect(flags[0].message).toContain("Student, Lecturer")
      expect(flags[0].message).toContain("tác nhân tổng quát")
      expect(flags[0].message).not.toMatch(/(A0\d|UC0\d)/)
    })

    it("đã có User làm cha và use case tài khoản chỉ gắn User ⇒ không cờ; use case không phải tài khoản dùng chung ⇒ không cờ", () => {
      expect(missing(portal((s) => {
        withUser(s)
        s.use_cases[0].actor_ids = ["A10"]
        s.use_cases[1].actor_ids = ["A10"]
      }))).toEqual([])
    })

    it("Log In gắn 1 người + identity provider (system) ⇒ không cờ", () => {
      expect(missing(portal((s) => {
        s.use_cases = [uc("UC01", "Log In", ["A01", "A03"]), uc("UC02", "Log In with Single Sign-On", ["A02", "A03"])]
      }))).toEqual([])
    })

    it("con đã kế thừa User mà use case tài khoản vẫn gắn cho con (hoặc cả cha lẫn con) ⇒ cờ bảo chỉ gắn cho cha", () => {
      const onChildren = missing(portal(withUser))
      expect(onChildren).toHaveLength(1)
      expect(onChildren[0].message).toContain('đã kế thừa "User"')
      const parentAndChild = missing(portal((s) => {
        withUser(s)
        s.use_cases = [uc("UC01", "Log In", ["A10", "A01"])]
      }))
      expect(parentAndChild[0].message).toContain('đã kế thừa "User"')
    })

    it("hai tập actor khác nhau ⇒ hai cờ", () => {
      const flags = missing(portal((s) => {
        s.actors.push({ id: "A04", name: "Office Staff", kind: "human", description: "Runs the academic office." })
        s.use_cases.push(uc("UC04", "Register Account", ["A01", "A04"]))
      }))
      expect(flags.map((f) => f.target_id)).toEqual(["UC01", "UC04"])
    })

    it("trước khi S-3.2 chốt ⇒ chưa bắn; mode 1 vẫn bắn", () => {
      const early = portal((s) => {
        s.steps = s.steps.map((st) => (st.id === "S-3.2" ? { ...st, status: "pending" as StepStatus } : st))
      })
      expect(missing(early)).toEqual([])
      expect(missing(early, { ruleProfile: MODE1_RULE_PROFILE })).toHaveLength(1)
    })
  })

  it("U1 xét CHỮ CÁI đầu tiên, U3 bỏ dấu câu quanh từ đầu", () => {
    const codes = (name: string) => checkUseCaseName(name, ["Founder", "Scheduler"], [name])

    // Số hay dấu mở đầu từ không phải lỗi hoa thường — trước đây `/^[A-Z]/` bắn cả bốn tên này
    for (const name of ["Export 2FA Backup Codes", "Top 10 Projects", "Pay Invoice (Optional)", "e-Sign Document"]) {
      expect(codes(name).style, name).not.toContain("U1")
    }
    expect(codes("accept step at gate").style).toContain("U1")
    expect(codes("Accept Step.").style).toContain("U1")

    // Động từ thô còn bị bắt khi dính dấu câu
    for (const name of ["Manage Projects", "Manage: Projects", "Manage-Projects"]) {
      expect(codes(name).semantic, name).toContain("U3")
    }
    // `Scheduler` là actor nhưng `Scheduled` không phải ⇒ U4 khớp nguyên từ, không khớp tiền tố
    expect(codes("Run Scheduled Housekeeping").style).not.toContain("U4")
    expect(codes("Scheduled Cleanup").style).not.toContain("U4")
  })

  it("FLF-243 U4: chỉ bắt actor làm CHỦ NGỮ; actor là đối tượng nghiệp vụ thì hợp lệ", () => {
    const actors = ["Teacher", "Student", "Student Services Office Staff", "Founder"]
    const u4 = (name: string) => checkUseCaseName(name, actors, [name]).style.includes("U4")
    for (const name of ["Teacher Enters Grades", "Student Views Grades", "Founder Creates Project", "Approve Leave by Teacher", "Teacher"]) {
      expect(u4(name), name).toBe(true)
    }
    for (const name of ["Create Student Record", "Update Teacher Profile", "Enroll Student", "Notify Founder", "Create Teacher Account", "Find Studentship"]) {
      expect(u4(name), name).toBe(false)
    }
  })

  it("tên đúng chuẩn không sinh cờ: từ phụ viết hoa giữa tên, actor có định ngữ", () => {
    const naming = (s: Spine) => runDeterministicCheck(s).filter((f) => ["usecase_name_semantic", "usecase_name_style", "actor_name_shape"].includes(f.rule_id))
    expect(naming(variant((s) => (s.use_cases.find((u) => u.id === "UC10")!.name = "Accept Step At Gate")))).toEqual([])
    expect(naming(variant((s) => (s.actors[0].name = "Registered User")))).toEqual([])
  })

  it("U1 chấp nhận giới từ via/into/onto/per/vs viết thường giữa tên", () => {
    for (const name of ["Create SRS via Guided Interview", "Copy Item into Folder", "Report Usage per Branch", "Compare Plan vs Actual"]) {
      expect(checkUseCaseName(name, [], [name]).style, name).not.toContain("U1")
    }
  })

  it("FLF-243 useCaseNameIssues: chỉ báo tên mới/vừa đổi, cùng luật với cờ usecase_name_*", () => {
    const before = structuredClone(FIXTURE)
    before.use_cases = before.use_cases.map((u) => (u.id === "UC04" ? { ...u, name: "Manage Onboarding" } : u))
    const after = structuredClone(before)
    after.use_cases = after.use_cases.map((u) =>
      u.id === "UC05" ? { ...u, name: "Create, Update and Delete Projects" } : u.id === "UC06" ? { ...u, name: "Founder Creates Project" } : u)
    after.use_cases.push({ ...after.use_cases[0], id: "UC99", name: "Archive Old Data" })

    const issues = useCaseNameIssues(before, after)
    expect(issues.map((i) => i.id)).toEqual(["UC05", "UC06"])
    expect(issues[0].message).toContain('một mục tiêu duy nhất')
    expect(issues[1].message).toContain("actor không làm chủ ngữ")
  })

  it("use case truy cập tài khoản: nhận theo nguyên cụm từ, không theo chuỗi con", () => {
    for (const name of ["Log In", "Login", "Sign In with Google", "Sign Up", "Register", "Register Account", "Create an Account",
      "Reset Password", "Forgot Password", "Recover Account", "Authenticate", "Đăng nhập", "Đăng ký", "Quên mật khẩu"]) {
      expect(isAccountAccessUseCase(name), name).toBe(true)
    }
    // Chuẩn hoá NFC: tiếng Việt dạng tổ hợp (NFD) từ tài liệu nhập vẫn nhận ra
    expect(isAccountAccessUseCase("Đăng nhập".normalize("NFD"))).toBe(true)
    expect(isAccountAccessUseCase("Log In to Staff Portal")).toBe(true)
    expect(isAccountAccessUseCase("Đăng nhập bằng Google")).toBe(true)
    // Cụm phải đứng đầu tên, phần sau chỉ là bổ ngữ cách thức
    for (const name of ["Registered Book Loan", "Register Book Loan", "Change Delivery Address", "Place Order", "Blogin Feed",
      "View Login History", "Sign Up for Newsletter", "Export Login Report", "Xem lịch sử đăng nhập"]) {
      expect(isAccountAccessUseCase(name), name).toBe(false)
    }
  })

  it("use case truy cập tài khoản làm luồng con ⇒ usecase_auth_relation (vàng, S-3.4)", () => {
    const auth = (s: Spine) => byRule(runDeterministicCheck(s), "usecase_auth_relation")
    const uc = (s: Spine, id: string) => s.use_cases.find((u) => u.id === id)!

    // Log In (UC02) bị include
    const included = auth(variant((s) => (uc(s, "UC06").includes = ["UC02"])))
    expect(included).toMatchObject([{ target_id: "UC02", level: "yellow", section_id: "fixed:2.2.2", remediation_step: "S-3.4" }])
    expect(included[0].message).toContain("bị include bởi")

    // Reset Password (UC03) extend Log In
    const extending = auth(variant((s) => (uc(s, "UC03").extends = ["UC02"])))
    expect(extending).toMatchObject([{ target_id: "UC03" }])

    // Log In làm BASE của một extend là hợp lệ; include một use case thường không bắn
    expect(auth(variant((s) => (uc(s, "UC04").extends = ["UC02"])))).toEqual([])
    expect(auth(variant((s) => (uc(s, "UC06").includes = ["UC04"])))).toEqual([])
    expect(auth(FIXTURE)).toEqual([])
  })

  it("actor system/time không tham gia use case nào ⇒ orphan_actor (trước đây chỉ xét human)", () => {
    const systemActor = FIXTURE.actors.find((a) => a.kind === "system")!
    const orphan = byRule(
      runDeterministicCheck(variant((s) => s.use_cases.forEach((u) => (u.actor_ids = u.actor_ids.filter((id) => id !== systemActor.id))))),
      "orphan_actor"
    )
    expect(orphan).toMatchObject([{ target_id: systemActor.id, level: "yellow", section_id: "fixed:2.1", remediation_step: "S-3.2" }])

    const timeActor = FIXTURE.actors.find((a) => a.kind === "time")!
    const orphanTime = byRule(
      runDeterministicCheck(variant((s) => s.use_cases.forEach((u) => (u.actor_ids = u.actor_ids.filter((id) => id !== timeActor.id))))),
      "orphan_actor"
    )
    expect(orphanTime.map((f) => f.target_id)).toEqual([timeActor.id])
  })

  it("Spine rỗng: mọi cờ đỏ có remediation_step và section_id phân giải được", () => {
    for (const spine of [createEmptySpine(), variant((s) => (s.screens = []))]) {
      const flags = runDeterministicCheck(spine, [], { atBaseline: true })
      expect(red(flags).length).toBeGreaterThan(0)
      const index = buildIdIndex(spine)
      for (const f of flags) {
        expect(f.remediation_step, f.rule_id).toMatch(/^(S|B)-\d/)
        expect(sectionKeyExists(index, f.section_id), `${f.rule_id} ${f.section_id}`).toBe(true)
      }
    }
  })
})

describe("system_name_missing (FLF-177)", () => {
  const withSystemName = (name: string | null) => variant((s) => (s.project.system_name = name))

  it("đã vẽ sơ đồ ngữ cảnh/use case mà chưa có system_name ⇒ một cờ vàng, sửa ở B-2.3", () => {
    expect(byRule(runDeterministicCheck(withSystemName(null)), "system_name_missing")).toMatchObject([
      { level: "yellow", section_id: "fixed:1", target_id: null, remediation_step: "B-2.3" }
    ])
    expect(byRule(runDeterministicCheck(withSystemName("  ")), "system_name_missing")).toHaveLength(1)
  })

  it("đã có system_name, hoặc chưa tới bước vẽ sơ đồ ⇒ không cờ", () => {
    expect(byRule(runDeterministicCheck(withSystemName("FlintFlow Studio")), "system_name_missing")).toHaveLength(0)
    expect(byRule(runDeterministicCheck(createEmptySpine({ name: "Demo" })), "system_name_missing")).toHaveLength(0)
  })

  it("system_name tiếng Việt ⇒ non_english_content", () => {
    const flags = byRule(runDeterministicCheck(withSystemName("Giao hàng nhanh")), "non_english_content")
    expect(flags.some((f) => f.message.includes("Thông tin dự án - Tên hệ thống"))).toBe(true)
    expect(flags.some((f) => f.message.includes("project.system_name"))).toBe(false)
  })
})

describe("non_english_content - tên dự án chờ bước chốt tên hệ thống", () => {
  /** Chưa chốt tên hệ thống nên tên dự án sẽ lọt vào tài liệu; `systemNameStep` quyết bước đó đã chạy chưa. */
  const vietnameseProjectName = (systemNameStep: StepStatus | null): Spine =>
    variant((s) => {
      s.project.name = "Cổng dịch vụ sinh viên"
      s.project.system_name = null
      if (systemNameStep) withSystemNameStep(s, systemNameStep)
    })

  const flagsOnProjectName = (spine: Spine, atBaseline = false) =>
    byRule(runDeterministicCheck(spine, [], { atBaseline }), "non_english_content").filter((f) => f.message.includes("Thông tin dự án - Tên"))

  it("chưa chốt bước đặt tên hệ thống ⇒ không bắt tên dự án", () => {
    expect(flagsOnProjectName(vietnameseProjectName(null))).toHaveLength(0)
    expect(flagsOnProjectName(vietnameseProjectName("in_progress"))).toHaveLength(0)
  })

  it("đã chốt bước đặt tên hệ thống mà vẫn chưa có tên hệ thống ⇒ bắt tên dự án", () => {
    expect(flagsOnProjectName(vietnameseProjectName("accepted"))).toHaveLength(1)
  })

  it("lượt ký bản mở hết cổng: tên dự án tiếng Việt bị bắt dù bước đặt tên chưa chạy", () => {
    expect(flagsOnProjectName(vietnameseProjectName(null), true)).toHaveLength(1)
  })
})

describe("thông điệp cờ cho người đọc (mode 1: không in mã kỹ thuật)", () => {
  const RAW = [/fixed:/, /\bfeature:/, /\bfunction:/, /custom:/, /\[id=/, /\bS-\d/, /\bB\d{4}/, /\bU\d\b/, /\bA\d\b/, /\bNFR (reliability|performance)\b/, /metric\/threshold/]
  const check = (flags: FlagCandidate[]) => {
    for (const f of flags) for (const re of RAW) expect(f.message, `${f.rule_id}: ${f.message}`).not.toMatch(re)
  }

  it("Spine rỗng (section_empty, array_empty, nfr_missing_number) - tên mục/nhóm bằng chữ", () => {
    const flags = runDeterministicCheck(createEmptySpine(), [], { atBaseline: true })
    check(flags)
    expect(flags.find((f) => f.rule_id === "section_empty" && f.section_id === "fixed:5.3")?.message).toBe('Mục bắt buộc "5.3 Application Messages List" chưa có dữ liệu')
    expect(flags.find((f) => f.rule_id === "nfr_missing_number" && f.section_id === "fixed:4.2.3")?.message).toBe("Chưa có yêu cầu hiệu năng nào")
    expect(flags.find((f) => f.rule_id === "array_empty" && f.target_id === "actors")?.message).toBe("Danh sách tác nhân đang trống")
  })

  it("FLF-411 (#19): hồ sơ luật mang heading của mẫu ⇒ section_empty gọi mục theo heading mẫu, mục mẫu không đặt tên thì như cũ", () => {
    const templateHeadings = new Map([["fixed:2.2.1", "2.2.1 Diagram(s)"]])
    const profile = { exclude: new Set<string>(), downgrade: new Set<string>(), templateHeadings }
    const flags = runDeterministicCheck(createEmptySpine(), [], { atBaseline: true, ruleProfile: profile })
    expect(flags.find((f) => f.rule_id === "section_empty" && f.section_id === "fixed:2.2.1")?.message).toBe('Mục bắt buộc "2.2.1 Diagram(s)" chưa có dữ liệu')
    expect(flags.find((f) => f.rule_id === "section_empty" && f.section_id === "fixed:5.3")?.message).toBe('Mục bắt buộc "5.3 Application Messages List" chưa có dữ liệu')
  })

  it("Spine mẫu 19 màn, kể cả luật S-9", () => {
    check(runDeterministicCheck(FIXTURE, [], { atBaseline: true }))
  })
})

describe("FLF-213: luật \"chưa có X\" chờ bước sở hữu chốt", () => {
  /**
   * Mục của các bước từ S-4 trở đi — ở S-3.6 chúng trống là đúng kế hoạch, không phải lỗi.
   * Không có `fixed:3.1.3`: `roles[]` do S-3.1 sinh nên mục đó đã có dữ liệu từ trước S-4.
   */
  const LATER_SECTIONS = ["fixed:3.1.1", "fixed:3.1.2", "fixed:3.1.4", "fixed:3.1.5", "fixed:4.1", "fixed:4.2.1", "fixed:4.2.2", "fixed:4.2.3", "fixed:5.1", "fixed:5.2", "fixed:5.3"]
  const GATED_RULES = ["section_empty", "array_empty", "nfr_missing_number"]

  /** Dự án dừng ở S-3.6: chỉ step S-1…S-3 đã accepted, dữ liệu của S-4 trở đi chưa tồn tại. */
  const atS36 = (extra: (s: Spine) => void = () => {}): Spine =>
    variant((s) => {
      s.steps = s.steps.filter((st) => /^S-[123]\./.test(st.id))
      s.progress.current_phase = "S-3"
      s.progress.current_step = "S-3.6"
      s.features = []
      s.screens = []
      s.functions = []
      s.permissions = []
      s.entities = []
      s.nfrs = []
      s.common_requirements = []
      s.messages = []
      s.business_rules = s.business_rules.filter((b) => b.tier === "high")
      s.diagrams = s.diagrams.filter((d) => d.kind === "context" || d.kind === "usecase")
      s.use_cases.forEach((u) => (u.function_ids = []))
      s.progress.screen_cursor = null
      s.progress.screen_queue = []
      extra(s)
    })

  it("đang ở S-3.x ⇒ không cờ 'chưa có X' cho mục của S-4 trở đi", () => {
    const flags = runDeterministicCheck(atS36())
    for (const id of byRule(flags, "section_empty").map((f) => f.section_id)) expect(LATER_SECTIONS, id).not.toContain(id)
    expect(byRule(flags, "array_empty")).toEqual([])
    expect(byRule(flags, "nfr_missing_number")).toEqual([])
    // function chỉ có từ S-4.1/S-4.4 ⇒ "use case chưa gắn function" chưa phải lỗi
    expect(byRule(flags, "usecase_no_function")).toEqual([])
  })

  it("bước sở hữu đã accepted mà mục vẫn trống ⇒ vẫn có cờ", () => {
    const flags = runDeterministicCheck(
      atS36((s) => s.steps.push(
        { id: "S-4.1", status: "accepted", first_seq: null, last_seq: null, accepted_at: "2026-09-23T10:00:00.000Z" },
        { id: "S-4.5", status: "accepted", first_seq: null, last_seq: null, accepted_at: "2026-09-23T10:00:00.000Z" }
      ))
    )
    expect(byRule(flags, "section_empty").map((f) => f.section_id).sort()).toEqual(["fixed:3.1.2", "fixed:3.1.5"])
    expect(byRule(flags, "array_empty").map((f) => f.target_id).sort()).toEqual(["entities", "features", "functions", "screens"])
    // S-4.4 và S-6.x vẫn chưa chạy ⇒ cổng của chúng còn đóng
    expect(byRule(flags, "usecase_no_function")).toEqual([])
    expect(byRule(flags, "nfr_missing_number")).toEqual([])
  })

  it("orphan_screen chờ S-4.2: màn vừa lập mà chưa ai nối luồng thì chưa phải mồ côi", () => {
    const isolated = (s: Spine) => {
      s.permissions.push({ id: "P997", screen_id: "S30", role_id: s.roles[0].id, action: "view" })
      s.screens.push({ ...s.screens.find((x) => x.id === "S13")!, id: "S30", name: "Isolated", flow_to: [] })
    }
    const beforeFlow = variant((s) => {
      isolated(s)
      s.steps = s.steps.filter((st) => st.id !== "S-4.2")
    })
    expect(byRule(runDeterministicCheck(beforeFlow), "orphan_screen")).toEqual([])
    expect(byRule(runDeterministicCheck(variant(isolated)), "orphan_screen").map((f) => f.target_id)).toEqual(["S30"])
  })

  it("at_baseline ⇒ mở hết cổng, bắt đủ như trước khi có cổng", () => {
    const spine = atS36()
    const flags = runDeterministicCheck(spine, [], { atBaseline: true })
    for (const id of LATER_SECTIONS) expect(byRule(flags, "section_empty").map((f) => f.section_id), id).toContain(id)
    expect(byRule(flags, "nfr_missing_number").map((f) => f.section_id).sort()).toEqual(["fixed:4.2.2", "fixed:4.2.3"])
    expect(byRule(flags, "array_empty").map((f) => f.target_id).sort()).toEqual([
      "common_requirements", "entities", "features", "functions", "nfrs[category=performance]", "nfrs[category=reliability]", "screens"
    ])
    expect(byRule(flags, "usecase_no_function").length).toBeGreaterThan(0)
    // cùng một Spine, chỉ khác cổng: lượt thường là tập con thật sự của lượt ký bản
    const normal = runDeterministicCheck(spine).filter((f) => GATED_RULES.includes(f.rule_id))
    expect(normal.length).toBeLessThan(flags.filter((f) => GATED_RULES.includes(f.rule_id)).length)
  })

  it("mode 1 (skipOwnerStepGate) giữ nguyên cờ dù step chưa accepted - Spine import suy step từ file", () => {
    const spine = atS36()
    const profile = { exclude: new Set<string>(), downgrade: new Set<string>(), skipOwnerStepGate: true }
    const gated = byRule(runDeterministicCheck(spine), "section_empty").map((f) => f.section_id)
    const ungated = byRule(runDeterministicCheck(spine, [], { ruleProfile: profile }), "section_empty").map((f) => f.section_id)
    for (const id of LATER_SECTIONS) expect(ungated, id).toContain(id)
    expect(gated.length).toBeLessThan(ungated.length)
  })
})

describe("non_english_content - tầm nhìn/mục tiêu chỉ về S-1.1", () => {
  it("vision tiếng Việt ⇒ cờ vàng ở fixed:1 với remediation_step S-1.1", () => {
    const flags = runDeterministicCheck(variant((s) => (s.project.vision = "Giúp bệnh nhân đặt lịch khám trực tuyến")))
    expect(byRule(flags, "non_english_content").filter((f) => f.section_id === "fixed:1")).toMatchObject([{ level: "yellow", remediation_step: "S-1.1" }])
  })

  it("goals tiếng Việt cũng chỉ về S-1.1; tên dự án tiếng Việt vẫn theo luật cũ", () => {
    const goalsFlags = runDeterministicCheck(variant((s) => (s.project.goals = ["Giảm thời gian chờ"])))
    expect(byRule(goalsFlags, "non_english_content").find((f) => f.section_id === "fixed:1")).toMatchObject({ remediation_step: "S-1.1" })
    const nameFlags = runDeterministicCheck(
      variant((s) => {
        s.project.name = "Phòng khám Minh An"
        s.project.system_name = null
        withSystemNameStep(s, "accepted")
      })
    )
    expect(byRule(nameFlags, "non_english_content").find((f) => f.section_id === "fixed:1")).toMatchObject({ remediation_step: "S-2.1" })
  })
})

describe("chế độ 3 - mẫu bắt buộc (FLF-278 trên FLF-335/336)", () => {
  it("mục FlintFlow có dữ liệu mà mẫu không có ⇒ template_section_absent; mục riêng của mẫu chỉ có chữ hướng dẫn ⇒ template_section_empty", async () => {
    const { readFileSync } = await import("node:fs")
    const base = JSON.parse(readFileSync(new URL("../../../fixtures/spine-fixture-19-screens.json", import.meta.url), "utf8"))
    const block = (text: string) => ({ kind: "paragraph" as const, text, rows: null, image_ref: null })
    const spine = {
      ...base,
      custom_sections: [
        { id: "CS01", heading: "Document Conventions", level: 2, blocks: [block("[Describe the conventions used in this SRS.]")], source: "import" },
        { id: "CS02", heading: "References", level: 2, blocks: [block("IEEE 830-1998")], source: "import" },
        { id: "CS03", heading: "Chat note", level: 1, blocks: [], source: "manual" },
        // bảng mẫu: tiêu đề + hàng chỗ trống ⇒ vẫn trống
        { id: "CS04", heading: "Business Rules", level: 2, blocks: [{ kind: "table" as const, text: "", rows: [["ID", "Rule"], ["[BR-xx]", "[Describe the rule.]"]], image_ref: null }], source: "import" }
      ]
    }
    const layout = new Set(["fixed:1", "custom:CS01", "custom:CS02", "custom:CS04"])
    const flags = runDeterministicCheck(spine, [], { ruleProfile: { exclude: new Set(), downgrade: new Set(), templateLayout: layout } })
    const empty = flags.filter((f) => f.rule_id === "template_section_empty")
    expect(empty.map((f) => f.section_id)).toEqual(["custom:CS01", "custom:CS04"])
    const absent = flags.filter((f) => f.rule_id === "template_section_absent")
    expect(absent.length).toBeGreaterThan(0)
    expect(absent.every((f) => f.level === "yellow" && f.section_id !== "fixed:1")).toBe(true)
    // Không có layout ⇒ hai luật không chạy
    expect(runDeterministicCheck(spine).some((f) => f.rule_id.startsWith("template_section_"))).toBe(false)
    // Heading bao (chỉ chứa mục con) trống ⇒ không cờ
    const wrapped = runDeterministicCheck(spine, [], {
      ruleProfile: { exclude: new Set(), downgrade: new Set(), templateLayout: layout, templateWrappers: new Set(["custom:CS01"]) }
    })
    expect(wrapped.filter((f) => f.rule_id === "template_section_empty").map((f) => f.section_id)).toEqual(["custom:CS04"])
    // Heading lặp có nội dung đã trích vào Spine qua slice ⇒ không phải mục trống
    const filled = runDeterministicCheck(spine, [], {
      ruleProfile: { exclude: new Set(), downgrade: new Set(), templateLayout: layout, templateFilled: new Set(["custom:CS04"]) }
    })
    expect(filled.filter((f) => f.rule_id === "template_section_empty").map((f) => f.section_id)).toEqual(["custom:CS01"])
  })

  it("danh mục hình / bảng (Table of Figures, Table of Tables, Danh mục bảng…) còn trống ⇒ không template_section_empty, như Record of Changes", async () => {
    const { readFileSync } = await import("node:fs")
    const base = JSON.parse(readFileSync(new URL("../../../fixtures/spine-fixture-19-screens.json", import.meta.url), "utf8"))
    const spine = {
      ...base,
      custom_sections: [
        { id: "CS01", heading: "Table of Figures", level: 1, blocks: [], source: "import" },
        { id: "CS02", heading: "Table of Tables", level: 1, blocks: [], source: "import" },
        { id: "CS03", heading: "Danh mục bảng biểu", level: 1, blocks: [], source: "import" },
        { id: "CS04", heading: "Document Conventions", level: 2, blocks: [], source: "import" }
      ]
    }
    const layout = new Set(["fixed:1", "custom:CS01", "custom:CS02", "custom:CS03", "custom:CS04"])
    const empty = (missing?: Set<string>) =>
      runDeterministicCheck(spine, [], { ruleProfile: { exclude: new Set(), downgrade: new Set(), templateLayout: layout, ...(missing ? { templateMissing: missing } : {}) } })
        .filter((f) => f.rule_id === "template_section_empty")
        .map((f) => f.section_id)
    expect(empty()).toEqual(["custom:CS04"])
    // Mục thiếu sau đổi mẫu: danh mục của mẫu đích cũng không phải mục cần viết
    expect(empty(new Set(["custom:CS01", "custom:CS04"]))).toEqual(["custom:CS04"])
  })

  it("FLF-455: mục riêng Ngoài phạm vi không bị template_section_empty / original_text_mentions_changed; mục trống trong phạm vi vẫn bị; nhãn tay in_scope (không còn trong tập) lại bị kiểm", async () => {
    const { readFileSync } = await import("node:fs")
    const base = JSON.parse(readFileSync(new URL("../../../fixtures/spine-fixture-19-screens.json", import.meta.url), "utf8"))
    const block = (text: string) => ({ kind: "paragraph" as const, text, rows: null, image_ref: null })
    const uc = base.use_cases[0]
    const spine = {
      ...base,
      use_cases: base.use_cases.map((u: { id: string }) => (u.id === uc.id ? { ...u, name: "Tên mới" } : u)),
      custom_sections: [
        { id: "CS01", heading: "Dự toán chi phí", level: 2, blocks: [], source: "import" },
        { id: "CS02", heading: "Rủi ro", level: 2, blocks: [], source: "import" },
        { id: "CS03", heading: "Ghi chú", level: 2, blocks: [block(`Xem ${uc.name}`)], source: "import" }
      ]
    }
    const segments = [
      { section_id: "custom:CS03", parts: [{ kind: "original", custom_id: "CS03", diagrams: [], mentions: [{ path: `use_cases[id=${uc.id}]`, array: "use_cases", id: uc.id, name: uc.name }] }], known: [] }
    ] as never
    const profile = (outOfScope?: string[]) => ({
      ruleProfile: { exclude: new Set<string>(), downgrade: new Set<string>(), templateLayout: new Set(["custom:CS01", "custom:CS02", "custom:CS03"]), sectionSegments: segments, ...(outOfScope ? { outOfScope: new Set(outOfScope) } : {}) }
    })
    const sections = (rule: string, o?: string[]) => byRule(runDeterministicCheck(spine, [], profile(o)), rule).map((f) => f.section_id)
    // Không có Ngoài phạm vi ⇒ như cũ (đủ hai cờ đỏ)
    expect(sections("template_section_empty")).toEqual(["custom:CS01", "custom:CS02"])
    expect(sections("original_text_mentions_changed")).toEqual(["custom:CS03"])
    // CS01 và CS03 Ngoài phạm vi ⇒ không bắn; CS02 trống trong phạm vi vẫn bắn
    expect(sections("template_section_empty", ["custom:CS01", "custom:CS03"])).toEqual(["custom:CS02"])
    expect(sections("original_text_mentions_changed", ["custom:CS01", "custom:CS03"])).toEqual([])
    // Nhãn tay in_scope: mục rời tập Ngoài phạm vi ⇒ bị kiểm lại
    expect(sections("template_section_empty", ["custom:CS03"])).toEqual(["custom:CS01", "custom:CS02"])
  })

  it("mẫu cố định không có chỗ in sơ đồ (Use Case Diagram) ⇒ sơ đồ vẽ lỗi / cũ không thành cờ chặn release", () => {
    const d = FIXTURE.diagrams.find((x) => x.kind === "usecase")!
    const errored = variant((s) => Object.assign(s.diagrams.find((x) => x.id === d.id)!, { render_status: "error", error: "syntax" }))
    const profile = (layout: string[]) => ({ ruleProfile: { exclude: new Set<string>(), downgrade: new Set<string>(), templateLayout: new Set(layout) } })
    expect(byRule(runDeterministicCheck(errored, [], profile(["fixed:1"])), "render_error")).toEqual([])
    // Mẫu có mục chứa sơ đồ ⇒ vẫn báo như cũ
    expect(byRule(runDeterministicCheck(errored, [], profile(["fixed:1", "fixed:2.2.1"])), "render_error")).toHaveLength(1)
  })
})

describe("FLF-365 - verification_orphan", () => {
  it("dòng kiểm chứng trỏ yêu cầu không có ⇒ cờ vàng ở slot:verification, target = dòng; trỏ đúng ⇒ không cờ", () => {
    const spine = {
      ...createEmptySpine(),
      nfrs: [{ id: "N01", category: "performance" as const, statement: "p95 < 2 s", kind: "quantitative" as const, priority: null }],
      verifications: [
        { id: "VER-01", requirement_id: "N01", method: "test" as const },
        { id: "VER-02", requirement_id: "FR-99", method: "test" as const }
      ]
    }
    const flags = runDeterministicCheck(spine).filter((f) => f.rule_id === "verification_orphan")
    expect(flags.map((f) => [f.level, f.section_id, f.target_id])).toEqual([["yellow", "slot:verification", "VER-02"]])
    expect(flags[0].message).toContain('"FR-99"')
    expect(RULES.find((r) => r.rule_id === "verification_orphan")).toBeDefined()
  })
})

describe("tầng 3 theo luật: duplicate_name", () => {
  it("hai actor / use case / màn trùng tên ⇒ cờ đỏ không waive, mỗi phần tử một cờ; không còn lặp thành cờ vàng U8 / A7", () => {
    const flags = runDeterministicCheck(
      variant((s) => {
        s.actors.push({ ...s.actors[0], id: "A98" })
        s.use_cases.push({ ...s.use_cases[0], id: "UC98" })
        s.screens.push({ ...s.screens[0], id: "S98" })
      })
    )
    const dup = byRule(flags, "duplicate_name")
    expect(dup.every((f) => f.level === "red")).toBe(true)
    expect(NON_WAIVABLE_RULES.has("duplicate_name")).toBe(true)
    expect(dup.map((f) => f.target_id).sort()).toEqual([FIXTURE.actors[0].id, "A98", FIXTURE.use_cases[0].id, "UC98", FIXTURE.screens[0].id, "S98"].sort())
    expect(dup.find((f) => f.target_id === "A98")?.section_id).toBe("fixed:2.1")
    expect(flags.some((f) => f.rule_id === "actor_name_shape" && f.message.includes("trùng"))).toBe(false)
    expect(byRule(flags, "usecase_name_semantic").some((f) => f.message.includes("trùng"))).toBe(false)
  })

  it("hai phần tử trùng mã (Spine nhập từ file) cũng là cờ đỏ; tên khác nhau thì không cờ", () => {
    const flags = runDeterministicCheck(variant((s) => s.actors.push({ ...s.actors[0], name: "Other Name" })))
    expect(byRule(flags, "duplicate_name").map((f) => f.target_id)).toEqual([FIXTURE.actors[0].id])
    expect(byRule(flags, "duplicate_name")[0].message).toContain("mỗi phần tử cần một mã riêng")
    expect(byRule(runDeterministicCheck(FIXTURE), "duplicate_name")).toEqual([])
  })

  it("chế độ 1 vẫn chạy luật", () => {
    const flags = runDeterministicCheck(variant((s) => s.actors.push({ ...s.actors[0], id: "A98" })), [], { ruleProfile: MODE1_RULE_PROFILE })
    expect(byRule(flags, "duplicate_name")).toHaveLength(2)
  })
})

describe("tầng 3 theo luật: vague_wording", () => {
  const withText = (fn: (s: Spine) => void) => byRule(runDeterministicCheck(variant(fn), [], { ruleProfile: MODE1_RULE_PROFILE }), "vague_wording")

  it("từ mơ hồ tiếng Anh trong chức năng / NFR / quy tắc ⇒ đỏ, nêu từ và đúng phần tử", () => {
    const flags = withText((s) => {
      s.functions[0].description = "The system must respond fast and be user-friendly."
      s.nfrs[0].statement = "Pages load as soon as possible"
      s.business_rules[0].statement = "Refunds are handled quickly, etc."
    })
    expect(flags.map((f) => f.target_id).sort()).toEqual([FIXTURE.functions[0].id, FIXTURE.nfrs[0].id, FIXTURE.business_rules[0].id].sort())
    expect(flags.every((f) => f.level === "red")).toBe(true)
    expect(flags.find((f) => f.target_id === FIXTURE.functions[0].id)?.message).toContain('"fast"')
    expect(flags.find((f) => f.target_id === FIXTURE.functions[0].id)?.message).toContain('"user-friendly"')
    expect(NON_WAIVABLE_RULES.has("vague_wording")).toBe(true)
  })

  it("câu shall của chức năng cũng bị quét: 'shall respond fast' ⇒ vague_wording đỏ", () => {
    const flags = withText((s) => {
      s.functions[0].statements = [{ id: `${s.functions[0].id}-S1`, text: "The system shall respond fast." }]
    })
    const hit = flags.find((f) => f.target_id === FIXTURE.functions[0].id)
    expect(hit).toMatchObject({ level: "red", rule_id: "vague_wording" })
    expect(hit?.message).toContain('"fast"')
    // câu shall đo được thì không bị cờ
    expect(
      withText((s) => {
        s.functions[0].statements = [{ id: `${s.functions[0].id}-S1`, text: "The system shall respond within 2 seconds." }]
      }).filter((f) => f.target_id === FIXTURE.functions[0].id)
    ).toEqual([])
  })

  it("từ mơ hồ tiếng Việt (dấu dựng sẵn hay rời) và áp ở chế độ 1", () => {
    const flags = withText((s) => {
      s.functions[0].description = "Hệ thống phản hồi nhanh chóng, giao diện thân thiện."
      s.nfrs[0].statement = `He thong ${"hiệu quả".normalize("NFD")}`
    })
    expect(flags).toHaveLength(2)
    expect(flags.find((f) => f.target_id === FIXTURE.functions[0].id)?.message).toContain('"thân thiện"')
  })

  it("ranh giới từ: 'fastidious', 'uneasy', tên chế độ viết hoa giữa câu, từ trong ngoặc kép không bị cờ", () => {
    const flags = withText((s) => {
      s.functions[0].description = "A fastidious reviewer is uneasy about it."
      s.functions[1].description = "User picks Fast or Coaching mode."
      s.functions[2].description = 'Working mode is one of "fast" or "coaching".'
    })
    expect(flags).toEqual([])
    // viết hoa đầu câu vẫn là tính từ mô tả
    expect(withText((s) => (s.functions[0].description = "Fast response is required."))).toHaveLength(1)
  })

  it("chức năng hoãn (release = deferred) không bị soi", () => {
    expect(withText((s) => Object.assign(s.functions[0], { description: "must be fast", release: "deferred" }))).toEqual([])
  })

  it("FLF-507: 'khoảng' là danh từ (dải / quãng) hoặc có đủ hai cận ⇒ không cờ", () => {
    const flags = withText((s) => {
      s.functions[0].description = "Người mua đặt bộ lọc theo danh mục, khoảng giá từ 0 đến 100 000 000 VND và số sao đánh giá tối thiểu."
      s.functions[1].description = "Người bán xem doanh thu theo tuần trong khoảng thời gian đã chọn; tải theo khoảng mặc định là 12 tuần gần nhất."
      s.functions[2].description = "Khoảng thời gian đã chọn không có đơn hoàn tất: hệ thống hiển thị doanh thu bằng 0."
      s.nfrs[0].statement = "Khoảng thời gian mất dữ liệu (RPO) không quá 15 phút"
      s.business_rules[0].statement = "Thời gian giao hàng trong khoảng 3 đến 5 ngày; khoảng cách tối đa 20 km."
    })
    expect(flags).toEqual([])
  })

  it("FLF-507: 'khoảng' nghĩa xấp xỉ (trước một con số, không có cận còn lại) ⇒ vẫn đỏ", () => {
    const flags = withText((s) => {
      s.functions[0].description = "Hệ thống phản hồi trong khoảng 3 giây."
      s.functions[1].description = "Báo cáo tải xong sau khoảng vài phút."
      s.nfrs[0].statement = "Sao lưu khoảng chừng hai ngày một lần"
    })
    expect(flags.map((f) => f.target_id).sort()).toEqual([FIXTURE.functions[0].id, FIXTURE.functions[1].id, FIXTURE.nfrs[0].id].sort())
    expect(flags.every((f) => f.message.includes('"khoảng"'))).toBe(true)
  })
})

describe("tầng 3 theo luật: source_missing", () => {
  const sourceFlags = (spine: Spine, opts: Parameters<typeof runDeterministicCheck>[2] = {}) => byRule(runDeterministicCheck(spine, [], opts), "source_missing")

  it("yêu cầu do AI soạn thiếu source_ref ⇒ đỏ không waive, đúng bước sở hữu; có nguồn ⇒ không cờ", () => {
    const spine = variant((s) => {
      delete s.functions[0].source_ref
      s.nfrs[0].source_ref = "  "
      delete s.business_rules[0].source_ref
    })
    const flags = sourceFlags(spine)
    expect(flags.map((f) => f.target_id).sort()).toEqual([FIXTURE.functions[0].id, FIXTURE.nfrs[0].id, FIXTURE.business_rules[0].id].sort())
    expect(flags.every((f) => f.level === "red")).toBe(true)
    expect(NON_WAIVABLE_RULES.has("source_missing")).toBe(true)
    expect(sourceFlags(FIXTURE)).toEqual([])
  })

  it("bước sở hữu chưa chốt ⇒ chưa đòi nguồn", () => {
    const spine = variant((s) => {
      delete s.nfrs[0].source_ref
      s.steps = s.steps.filter((st) => !st.id.startsWith("S-6."))
    })
    expect(sourceFlags(spine).filter((f) => f.target_id === FIXTURE.nfrs[0].id)).toEqual([])
  })

  it("chế độ 1 (nội dung trích từ file có sẵn) không bị đòi nguồn", () => {
    const spine = variant((s) => delete s.functions[0].source_ref)
    expect(sourceFlags(spine, { ruleProfile: MODE1_RULE_PROFILE })).toEqual([])
  })
})

describe("tầng 2: content_type_missing", () => {
  const typeFlags = (spine: Spine, opts: Parameters<typeof runDeterministicCheck>[2] = {}) => byRule(runDeterministicCheck(spine, [], opts), "content_type_missing")

  it("thiếu thuật ngữ sau khi bước sở hữu đã chốt ⇒ cờ vàng waive được; chưa chốt thì chưa cờ", () => {
    const missing = variant((s) => (s.glossary = []))
    expect(typeFlags(missing)).toMatchObject([{ level: "yellow", section_id: "fixed:5.5", remediation_step: "S-8.1" }])
    expect(RULES.find((r) => r.rule_id === "content_type_missing")).toMatchObject({ level: "yellow", waivable: true })
    expect(
      typeFlags(
        variant((s) => {
          s.glossary = []
          s.steps = s.steps.filter((st) => st.id !== "S-8.1")
        })
      )
    ).toEqual([])
  })

  it("mẫu bắt buộc không có mục đó ⇒ không đòi loại nội dung của mục", () => {
    const layout = new Set(["fixed:1", "fixed:2.1"])
    const flags = typeFlags(variant((s) => (s.glossary = [])), { ruleProfile: { exclude: new Set(), downgrade: new Set(), templateLayout: layout } })
    expect(flags).toEqual([])
  })
})

describe("checkTableStructure", () => {
  const table = (...rows: string[][]) => ({ kind: "table", rows })

  it("đúng cột, khác hoa thường / khoảng trắng ⇒ đạt; có thêm bảng ngoài mẫu ⇒ vẫn đạt", () => {
    expect(checkTableStructure([table(["ID", "Rule"], ["[x]", "[y]"])], [{ kind: "paragraph", rows: null }, table([" id ", "RULE"], ["BR01", "a"]), table(["x"])])).toEqual([])
  })

  it("thiếu bảng / lệch số cột / sai tên cột ⇒ báo từng lỗi theo thứ tự bảng", () => {
    const template = [table(["ID", "Rule"]), table(["Code", "Message", "Type"]), table(["A"])]
    const draft = [table(["ID", "Description"]), table(["Code", "Message"])]
    expect(checkTableStructure(template, draft)).toEqual([
      { table: 1, reason: "header", expected: ["ID", "Rule"], actual: ["ID", "Description"] },
      { table: 2, reason: "columns", expected: ["Code", "Message", "Type"], actual: ["Code", "Message"] },
      { table: 3, reason: "missing", expected: ["A"], actual: null }
    ])
  })

  it("mẫu không có bảng ⇒ luôn đạt", () => {
    expect(checkTableStructure([{ kind: "paragraph", rows: null }], [])).toEqual([])
  })
})

describe("mức cờ theo business-flow 18/11", () => {
  const profileOf = (layout: string[], extra: Partial<RuleProfile> = {}): RuleProfile => ({ exclude: new Set(), downgrade: new Set(), templateLayout: new Set(layout), ...extra })

  it("'Cần xem lại' sau khi Lead từ chối baseline: section_stale_at_baseline và section_awaiting_reaccept chỉ là cờ vàng, waive được", () => {
    for (const id of ["section_stale_at_baseline", "section_awaiting_reaccept"]) {
      expect(RULES.find((r) => r.rule_id === id)).toMatchObject({ level: "yellow", waivable: true, at_baseline: true })
    }
    const spine = variant((s) => {
      s.steps.find((x) => x.id === "S-3.4")!.status = "revision_requested"
    })
    const flags = byRule(runDeterministicCheck(spine, [], { atBaseline: true }), "section_awaiting_reaccept")
    expect(flags).not.toHaveLength(0)
    expect(flags.every((f) => f.level === "yellow")).toBe(true)
    expect(red(runDeterministicCheck(spine, [], { atBaseline: true }))).toEqual([])
  })

  it("mục riêng của mẫu bắt buộc chưa có chữ thật ⇒ đỏ không waive; có nội dung ⇒ tự gỡ", () => {
    const block = (text: string) => ({ kind: "paragraph" as const, text, rows: null, image_ref: null })
    const section = (blocks: ReturnType<typeof block>[]) => ({ id: "CS30", heading: "Risk Summary", level: 2, blocks, source: "import" as const })
    const empty = { ...FIXTURE, custom_sections: [section([block("[Describe the risks.]")])] }
    const filled = { ...FIXTURE, custom_sections: [section([block("Payment gateway outage is the main risk.")])] }
    const profile = profileOf(["fixed:1", "custom:CS30"])
    const flags = byRule(runDeterministicCheck(empty, [], { ruleProfile: profile }), "template_section_empty")
    expect(flags).toMatchObject([{ level: "red", section_id: "custom:CS30" }])
    expect(NON_WAIVABLE_RULES.has("template_section_empty")).toBe(true)
    expect(byRule(runDeterministicCheck(filled, [], { ruleProfile: profile }), "template_section_empty")).toEqual([])
    // mục FlintFlow có dữ liệu mà mẫu không in vẫn chỉ nhắc (không có lối sửa trong tài liệu của khách)
    expect(byRule(runDeterministicCheck(empty, [], { ruleProfile: profile }), "template_section_absent").every((f) => f.level === "yellow")).toBe(true)
  })

  it("khung 29148: heading Availability riêng không trống khi đã có NFR availability; chưa có ⇒ vẫn đỏ, về bước NFR; khung khác không đổi", () => {
    const section = { id: "CS31", heading: "3.5.2 Availability", level: 3, blocks: [], source: "import" as const }
    const nfr = { id: "N91", category: "availability" as const, statement: "Monthly availability is at least 99.5 percent.", kind: "quantitative" as const, metric: "uptime", threshold: ">= 99.5 %", priority: null, source_ref: "test" }
    const without = { ...FIXTURE, nfrs: FIXTURE.nfrs.filter((n) => n.category !== "availability"), custom_sections: [section] } as Spine
    const withIt = { ...without, nfrs: [...without.nfrs, nfr] } as Spine
    const ieee = profileOf(["fixed:1", "fixed:4.2.2", "slot:constraints", "custom:CS31"])
    expect(byRule(runDeterministicCheck(without, [], { ruleProfile: ieee }), "template_section_empty")).toMatchObject([{ level: "red", section_id: "custom:CS31", remediation_step: "S-6.3" }])
    expect(byRule(runDeterministicCheck(withIt, [], { ruleProfile: ieee }), "template_section_empty")).toEqual([])
    // Khung không có ô chỉ 29148 mới có (FU, IEEE 830): mục riêng trống vẫn đỏ dù Spine có NFR availability, chủ cũ của mục riêng
    const plain = profileOf(["fixed:1", "fixed:4.2.2", "custom:CS31"])
    expect(byRule(runDeterministicCheck(withIt, [], { ruleProfile: plain }), "template_section_empty")).toMatchObject([{ section_id: "custom:CS31", remediation_step: "S-9.1" }])
  })

  it("đoạn nguyên văn nhắc phần tử đã đổi ⇒ đỏ không waive", () => {
    expect(RULES.find((r) => r.rule_id === "original_text_mentions_changed")).toMatchObject({ level: "red", waivable: false })
    expect(NON_WAIVABLE_RULES.has("original_text_mentions_changed")).toBe(true)
  })
})

describe("mục mẫu chuẩn còn thiếu (khi không chọn 'Bổ sung các mục còn thiếu')", () => {
  const standard = (spine: Spine, layout: string[], extra: Partial<RuleProfile> = {}) =>
    byRule(runDeterministicCheck(spine, [], { ruleProfile: { exclude: new Set(), downgrade: new Set(), templateLayout: new Set(layout), ...extra } }), "standard_section_missing")
  const empty = createEmptySpine({ name: "Lumen" })

  it("mỗi mục mẫu chuẩn mà khung file không có và chưa có dữ liệu ⇒ một cờ vàng waive được", () => {
    const flags = standard(empty, ["fixed:1", "fixed:2.1"])
    expect(flags.length).toBeGreaterThan(5)
    expect(flags.every((f) => f.level === "yellow")).toBe(true)
    expect(new Set(flags.map((f) => f.section_id)).size).toBe(flags.length)
    expect(flags.map((f) => f.section_id)).not.toContain("fixed:1")
    expect(flags.map((f) => f.section_id)).not.toContain("fixed:2.1")
    expect(flags[0].message).toContain("Mẫu chuẩn FlintFlow")
    expect(flags[0].message).not.toMatch(/FPT|—/)
    expect(RULES.find((r) => r.rule_id === "standard_section_missing")).toMatchObject({ level: "yellow", waivable: true })
  })

  it("mục chuẩn đã có trong khung file, đã giữ làm mục riêng, đã có dữ liệu, hoặc là mục cha / suy dẫn ⇒ không cờ", () => {
    const ids = standard(empty, []).map((f) => f.section_id)
    expect(ids).not.toContain("fixed:5.5")
    expect(ids).not.toContain("fixed:3.1")
    expect(standard(empty, ids.slice(1)).map((f) => f.section_id)).toEqual([ids[0]])
    expect(standard(empty, [], { templateKept: new Set(ids) })).toEqual([])
    expect(standard(FIXTURE, []).map((f) => f.section_id)).not.toContain("fixed:2.1")
  })

  it("không có khung mẫu (chế độ 2 / đã chọn Bổ sung) ⇒ luật không chạy", () => {
    expect(byRule(runDeterministicCheck(empty, [], { atBaseline: true }), "standard_section_missing")).toEqual([])
    expect(byRule(runDeterministicCheck(empty, [], { ruleProfile: MODE1_RULE_PROFILE, atBaseline: true }), "standard_section_missing")).toEqual([])
  })
})

describe("FLF-480: câu cờ không lộ mã yêu cầu", () => {
  it("source_missing gọi yêu cầu bằng câu trích, không bằng mã (N01 / BR07)", () => {
    const spine = variant((s) => {
      s.nfrs[0].source_ref = null
      delete s.business_rules[0].source_ref
    })
    const flags = byRule(runDeterministicCheck(spine, []), "source_missing").filter((f) => [FIXTURE.nfrs[0].id, FIXTURE.business_rules[0].id].includes(f.target_id ?? ""))
    expect(flags).toHaveLength(2)
    for (const f of flags) expect(f.message).not.toContain(f.target_id)
  })
})

describe("luật câu chữ 29148 §5.2.7 (đều vàng, waive được)", () => {
  const WORDING_RULES = ["loophole", "absolute_claim", "tbd_left", "must_not_shall", "compound_requirement"]
  const fnId = FIXTURE.functions[0].id
  /** Cờ của một luật trên chức năng đầu tiên sau khi đặt `description` (chữ tự do, không phải câu shall). */
  const onDescription = (rule: string, text: string): FlagCandidate[] =>
    byRule(runDeterministicCheck(variant((s) => (s.functions[0].description = text))), rule).filter((f) => f.target_id === fnId)
  /** Cờ của một luật khi chức năng đầu tiên có các câu shall. */
  const onStatement = (rule: string, ...texts: string[]): FlagCandidate[] =>
    byRule(
      runDeterministicCheck(variant((s) => (s.functions[0].statements = texts.map((text, i) => ({ id: `${fnId}-S${i + 1}`, text })))), []),
      rule
    ).filter((f) => f.target_id === fnId)

  it("năm luật đều vàng, waive được, không nằm trong NON_WAIVABLE_RULES; vague_wording vẫn đỏ", () => {
    for (const r of WORDING_RULES) {
      expect(RULES.find((x) => x.rule_id === r), r).toMatchObject({ level: "yellow", waivable: true, at_baseline: false })
      expect(NON_WAIVABLE_RULES.has(r), r).toBe(false)
    }
    expect(NON_WAIVABLE_RULES.has("vague_wording")).toBe(true)
  })

  it("fixture đầy đủ: dạng cấm hợp lệ ('must never', 'is never persisted', ', never from') không bị cờ; chỉ còn câu dùng always / never như khẳng định", () => {
    const flags = runDeterministicCheck(FIXTURE)
    for (const r of WORDING_RULES.filter((x) => x !== "absolute_claim")) expect(byRule(flags, r), r).toEqual([])
    expect(byRule(flags, "absolute_claim").map((f) => f.target_id).sort()).toEqual(["FN010", "N02", "N10"].sort())
  })

  it("loophole: cụm EN và VI (dấu dựng sẵn, dấu rời, tuỳ / tùy) bị cờ vàng, nêu cụm", () => {
    expect(onDescription("loophole", "The system shall export the report as appropriate.")[0]).toMatchObject({ level: "yellow", message: expect.stringContaining('"as appropriate"') })
    expect(onDescription("loophole", "Output includes charts, including but not limited to bar charts.")).toHaveLength(1)
    expect(onDescription("loophole", "Hệ thống phải xuất báo cáo khi cần.")[0].message).toContain('"khi cần"')
    expect(onDescription("loophole", "Hệ thống gửi thư nếu có thể.".normalize("NFD"))).toHaveLength(1)
    expect(onDescription("loophole", "Hạn mức tùy trường hợp")).toHaveLength(1)
    expect(onDescription("loophole", "Hạn mức tuỳ trường hợp")).toHaveLength(1)
    // cụm dài thắng cụm ngắn: một cụm một mục trong câu cờ
    expect(onDescription("loophole", "Xuất báo cáo khi cần thiết.")[0].message).toContain('"khi cần thiết"')
  })

  it("loophole: không cờ ở ranh giới từ, 'khi cần thiết lập', tên riêng, ngoặc kép, 'as required by law', 'tuỳ theo vai trò'", () => {
    expect(onDescription("loophole", "Hệ thống khi cần thiết lập kết nối thì mở cổng.")).toEqual([])
    expect(onDescription("loophole", "The unnecessary step if needless is dropped.")).toEqual([])
    expect(onDescription("loophole", 'Mode label is "If Possible".')).toEqual([])
    expect(onDescription("loophole", "User opens the If Possible tab.")).toEqual([])
    expect(onDescription("loophole", "Retention is kept as required by law.")).toEqual([])
    expect(onDescription("loophole", "Quyền hiển thị tuỳ theo vai trò của người dùng.")).toEqual([])
    // "etc." / "v.v." thuộc vague_wording (đỏ): không thành cờ loophole
    expect(onDescription("loophole", "Reports, charts, etc.")).toEqual([])
  })

  it("absolute_claim: always / never / 100% / luôn luôn / không bao giờ bị cờ", () => {
    expect(onDescription("absolute_claim", "The system shall always be available.")[0].message).toContain('"always"')
    expect(onDescription("absolute_claim", "The system never fails to send mail.")).toHaveLength(1)
    expect(onDescription("absolute_claim", "Hệ thống phải luôn luôn hoạt động.")).toHaveLength(1)
    expect(onDescription("absolute_claim", "Hệ thống chạy không bao giờ lỗi.")).toHaveLength(1)
    expect(onDescription("absolute_claim", "Delivers a 100% accurate result.")).toHaveLength(1)
  })

  it("absolute_claim: miễn trừ yêu cầu cấm ('shall never store…'), ngưỡng đo được, tên riêng, ngoặc kép; 'luôn' đơn lẻ không bị cờ", () => {
    expect(onDescription("absolute_claim", "The system shall never store card numbers.")).toEqual([])
    expect(onDescription("absolute_claim", "Hệ thống không bao giờ lưu số thẻ.")).toEqual([])
    expect(onDescription("absolute_claim", "Stock can never be negative.")).toEqual([])
    expect(onDescription("absolute_claim", "Hệ thống phải không bao giờ lưu mật khẩu.")).toEqual([])
    expect(onDescription("absolute_claim", "100% of uploads complete within 5 seconds.")).toEqual([])
    expect(onDescription("absolute_claim", "Tỉ lệ thành công phải đạt 100% khớp.")).toHaveLength(1)
    expect(onDescription("absolute_claim", "The system shall always respond within 2 seconds.")).toEqual([])
    expect(onDescription("absolute_claim", 'Mode "Always" keeps the screen on.')).toEqual([])
    expect(onDescription("absolute_claim", "User picks Always or Never mode.")).toEqual([])
    expect(onDescription("absolute_claim", "Hệ thống luôn hiển thị nút Lưu.")).toEqual([])
    expect(onDescription("absolute_claim", "Giá trị tuyệt đối của số dư; hoàn toàn miễn phí.")).toEqual([])
  })

  it("tbd_left: TBD / chưa xác định bị cờ ở chức năng, NFR, ràng buộc, đặc điểm tác nhân", () => {
    expect(onDescription("tbd_left", "Maximum file size: TBD.")[0].message).toContain('"tbd"')
    expect(onDescription("tbd_left", "Size is to be determined.")).toHaveLength(1)
    expect(onDescription("tbd_left", "Dung lượng tối đa: chưa xác định.")).toHaveLength(1)
    const spine = variant((s) => {
      s.nfrs[0].statement = "Response time is TBC"
      s.constraints = [{ id: "CON-01", kind: "design", statement: "Database engine to be decided." }]
      s.actors[0].characteristics = { expertise: "Chưa chốt nhóm trình độ" }
    })
    const flags = byRule(runDeterministicCheck(spine), "tbd_left")
    expect(flags.map((f) => f.target_id).sort()).toEqual([FIXTURE.actors[0].id, "CON-01", FIXTURE.nfrs[0].id].sort())
    expect(flags.every((f) => f.level === "yellow")).toBe(true)
  })

  it("tbd_left: không cờ ở mục TBD List (other_requirements kind=open_question), ngoặc kép, hay trạng thái hợp lệ ('chưa có tài khoản')", () => {
    const spine = variant((s) => {
      s.other_requirements = [
        { id: "OR-01", kind: "open_question", statement: "Maximum file size: TBD." },
        { id: "OR-02", kind: "risk", statement: "Vendor choice is TBD." }
      ]
      s.functions[0].description = 'Status label "TBD" is shown. Khách chưa có tài khoản thì đăng ký.'
    })
    const flags = byRule(runDeterministicCheck(spine), "tbd_left")
    expect(flags.map((f) => f.target_id)).toEqual(["OR-02"])
  })

  it("ràng buộc: constraints[].statement bị quét cả loophole, absolute_claim, tbd_left; câu pháp lý mẫu 'pending confirmation' không bị cờ tbd_left", () => {
    const flagged = (statement: string, rule: string) => {
      const spine = variant((s) => {
        s.constraints = [{ id: "CON-01", kind: "regulatory", statement }]
      })
      return byRule(runDeterministicCheck(spine), rule).filter((f) => f.target_id === "CON-01")
    }
    expect(flagged("The product complies with the data law where applicable.", "loophole")).toHaveLength(1)
    expect(flagged("The gateway always accepts every payment request.", "absolute_claim")).toHaveLength(1)
    expect(flagged("Retention period is to be determined.", "tbd_left")).toHaveLength(1)
    const legal = "Personal data processing follows Decree 13/2023/ND-CP, pending confirmation by the customer's legal advisor."
    for (const rule of ["tbd_left", "loophole", "absolute_claim"]) expect(flagged(legal, rule), rule).toEqual([])
    expect(flagged("Scope pending confirmation with the payment provider.", "tbd_left")).toEqual([])
  })

  it("must_not_shall: chỉ quét câu shall; 'must' và 'must not' bị cờ, 'shall' / tên riêng / ngoặc kép không", () => {
    expect(onStatement("must_not_shall", "The system must lock the account after 5 failed attempts.")[0]).toMatchObject({ level: "yellow", section_id: `function:${fnId}` })
    expect(onStatement("must_not_shall", "The system mustn't show the password.")).toHaveLength(1)
    expect(onStatement("must_not_shall", "The system shall lock the account after 5 failed attempts.")).toEqual([])
    expect(onStatement("must_not_shall", 'The system shall show "must" as a label.')).toEqual([])
    expect(onStatement("must_not_shall", "Items are ranked by Must, Should and Could.")).toEqual([])
    // mô tả chức năng (không phải câu shall) không bị luật này soi
    expect(onDescription("must_not_shall", "The user must confirm.")).toEqual([])
    // tiếng Việt không có "must": "phải" không bị cờ
    expect(onStatement("must_not_shall", "Hệ thống phải khoá tài khoản sau 5 lần sai.")).toEqual([])
  })

  it("compound_requirement: hai shall / phải hoặc một shall nối hai hành động bị cờ", () => {
    expect(onStatement("compound_requirement", "The system shall validate the file and send a notification.")[0].message).toContain("send a notification")
    expect(onStatement("compound_requirement", "The system shall validate the file and the system shall send a notification.")).toHaveLength(1)
    expect(onStatement("compound_requirement", "The system shall accept or reject the upload.")).toHaveLength(1)
    expect(onStatement("compound_requirement", "Hệ thống phải kiểm tra file và gửi thông báo.")).toHaveLength(1)
    expect(onStatement("compound_requirement", "Hệ thống phải kiểm tra file, hệ thống phải gửi thông báo.")).toHaveLength(1)
    expect(onStatement("compound_requirement", "Hệ thống phải lưu file đồng thời cập nhật nhật ký.")).toHaveLength(1)
  })

  it("compound_requirement: không cờ khi nối hai danh từ, lựa chọn trong một hành động, điều kiện đứng trước shall, ngoặc kép, 'phải' nghĩa khác", () => {
    expect(onStatement("compound_requirement", "The system shall store the name and address.")).toEqual([])
    expect(onStatement("compound_requirement", "The system shall accept PNG or JPG files.")).toEqual([])
    expect(onStatement("compound_requirement", "When the file is valid and the user is signed in, the system shall send a notification.")).toEqual([])
    expect(onStatement("compound_requirement", 'The system shall show "Terms and Conditions" before sign-up.')).toEqual([])
    expect(onStatement("compound_requirement", "Hệ thống phải lưu họ tên và địa chỉ.")).toEqual([])
    expect(onStatement("compound_requirement", "Khi tệp hợp lệ và người dùng đã đăng nhập, hệ thống phải gửi thông báo.")).toEqual([])
    expect(onStatement("compound_requirement", "Nút nằm bên phải; đây không phải lỗi nên hệ thống phải giữ nguyên.")).toEqual([])
  })

  it("không cờ trên chữ nguyên văn khách (đoạn còn khớp dấu); sửa đoạn rồi thì cờ trở lại", () => {
    const spine = variant((s) => (s.functions[0].description = "Export as appropriate. Status: TBD."))
    const key = `functions:${fnId}`
    const options = (hash: string) => ({
      ruleProfile: { ...MODE1_RULE_PROFILE, sectionSegments: [{ section_id: "fixed:3.1.4", parts: [{ kind: "spine" as const, items: [key], source_hash: hash, blocks: [], mentions: [] }], known: [] }] }
    })
    const verbatim = runDeterministicCheck(spine, [], options(segmentHash(spine, [key])))
    for (const r of ["loophole", "tbd_left"]) expect(byRule(verbatim, r).filter((f) => f.target_id === fnId), r).toEqual([])
    const edited = runDeterministicCheck(spine, [], options("khac"))
    for (const r of ["loophole", "tbd_left"]) expect(byRule(edited, r).filter((f) => f.target_id === fnId), r).toHaveLength(1)
  })

  it("yêu cầu hoãn (release = deferred) không bị cờ; không trùng vague_wording (một cụm một luật)", () => {
    expect(byRule(runDeterministicCheck(variant((s) => Object.assign(s.functions[0], { description: "Export as appropriate.", release: "deferred" }))), "loophole")).toEqual([])
    const flags = runDeterministicCheck(variant((s) => (s.functions[0].description = "Reports, charts etc. as soon as possible.")), [], { ruleProfile: MODE1_RULE_PROFILE })
    expect(byRule(flags, "vague_wording").filter((f) => f.target_id === fnId)).toHaveLength(1)
    for (const r of WORDING_RULES) expect(byRule(flags, r).filter((f) => f.target_id === fnId), r).toEqual([])
  })

  it("câu cờ không có 'FPT', không em dash, không lộ mã", () => {
    const flags = onDescription("loophole", "Export as appropriate.")
    expect(flags[0].message).not.toMatch(/FPT|—/)
    expect(flags[0].message).not.toContain(fnId)
  })
})

describe("usecase_actor_no_permission (đỏ, chỉ lúc ký bản)", () => {
  const base = (): Spine => {
    const s = createEmptySpine({ name: "P" })
    s.actors = [
      { id: "A01", name: "User", kind: "human", description: "d", parent_id: null },
      { id: "A02", name: "Academic Staff", kind: "human", description: "d", parent_id: "A01" },
      { id: "A03", name: "System Administrator", kind: "human", description: "d", parent_id: null },
      { id: "A04", name: "Payment Gateway", kind: "system", description: "d" }
    ] as never
    s.roles = [
      { id: "R01", name: "Staff", actor_id: "A02" },
      { id: "R02", name: "Admin", actor_id: "A03" }
    ] as never
    s.screens = [{ id: "S01", name: "Curriculum Management", feature_id: "F1", description: "d", tabs: [] }] as never
    s.functions = [{ id: "FN013", screen_id: "S01", feature_id: "F1", name: "Manage Curriculum" }, { id: "FN020", screen_id: null, feature_id: "F1", name: "Nightly Sync" }] as never
    s.permissions = [{ screen_id: "S01", role_id: "R02", action: "view" }] as never
    s.use_cases = [{ id: "UC55", name: "Update curriculum", actor_ids: ["A02"], function_ids: ["FN013"], description: "d" }] as never
    return s
  }
  const ids = (s: Spine) => usecaseActorNoPermission(s).map((c) => `${c.target_id}`)

  it("actor không có quyền trên màn của chức năng ⇒ một cờ đỏ, nêu tên actor và màn, không mã nội bộ", () => {
    const out = usecaseActorNoPermission(base())
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ level: "red", rule_id: "usecase_actor_no_permission", target_id: "UC55" })
    expect(out[0]!.message).toContain("Academic Staff")
    expect(out[0]!.message).toContain("Curriculum Management")
    expect(out[0]!.message).not.toMatch(/UC55|FN013|S01|\u2014/)
  })

  it("có quyền (trực tiếp, qua actor con, qua actor cha) ⇒ không cờ", () => {
    const direct = base()
    direct.permissions.push({ screen_id: "S01", role_id: "R01", action: "update" } as never)
    expect(ids(direct)).toEqual([])
    const viaChild = base()
    viaChild.use_cases[0]!.actor_ids = ["A01"]
    viaChild.permissions.push({ screen_id: "S01", role_id: "R01", action: "view" } as never)
    expect(ids(viaChild)).toEqual([])
    const viaParent = base()
    viaParent.roles.push({ id: "R03", name: "Member", actor_id: "A01" } as never)
    viaParent.permissions.push({ screen_id: "S01", role_id: "R03", action: "view" } as never)
    expect(ids(viaParent)).toEqual([])
  })

  it("bỏ qua: ma trận quyền trống, actor system, actor không có role, chức năng không màn", () => {
    const empty = base()
    empty.permissions = []
    expect(ids(empty)).toEqual([])
    const system = base()
    system.use_cases[0]!.actor_ids = ["A04"]
    expect(ids(system)).toEqual([])
    const noRole = base()
    noRole.roles = noRole.roles.filter((r) => r.actor_id !== "A02")
    expect(ids(noRole)).toEqual([])
    const noScreen = base()
    noScreen.use_cases[0]!.function_ids = ["FN020"]
    expect(ids(noScreen)).toEqual([])
  })

  it("chỉ chạy lúc ký bản; fixture 19 màn không phát sinh cờ", () => {
    const s = structuredClone(FIXTURE)
    const fn = s.functions.find((f) => f.screen_id)!
    const role = s.roles[0]!
    s.permissions = s.permissions.filter((p) => p.screen_id !== fn.screen_id || p.role_id !== role.id)
    s.use_cases.push({ ...s.use_cases[0]!, id: "UC99", name: "Probe use case", actor_ids: [role.actor_id!], function_ids: [fn.id], includes: [], extends: [] } as never)
    expect(runDeterministicCheck(s).some((c) => c.rule_id === "usecase_actor_no_permission")).toBe(false)
    expect(runDeterministicCheck(s, [], { atBaseline: true }).some((c) => c.rule_id === "usecase_actor_no_permission")).toBe(true)
    expect(usecaseActorNoPermission(structuredClone(FIXTURE))).toEqual([])
  })
})

describe("ảnh use case gốc không thể hiện use case của mô tả (FLF-511: cảnh báo, không tự vẽ thêm)", () => {
  type Block = Spine["custom_sections"][number]["blocks"][number]
  const slot = (members: string[], role: "usecase" | "actor_hierarchy" = "usecase"): Block => ({ kind: "image", text: "", rows: null, image_ref: "img", diagram: { kind: "usecase", source_hash: "x", members, role } })
  /** Ảnh khớp đúng dữ liệu của `members` (hash như lúc import) ⇒ không có cờ "lệch dữ liệu", chỉ còn chuyện thiếu use case. */
  const withSlots = (groups: string[][]) =>
    variant((s) => {
      s.custom_sections = [{ id: "CS06", heading: "2.2.1 Diagram(s)", level: 3, source: "import", blocks: groups.map((g) => slot(g)) }]
      for (const b of s.custom_sections[0].blocks) if (b.diagram) b.diagram.source_hash = originalDiagramHash(s, "usecase", null, { members: b.diagram.members ?? [], role: "usecase" })
    })
  const missingFlags = (s: Spine) => byRule(runDeterministicCheck(s), "original_diagram_incomplete")

  it("use case ngoài mọi ảnh ⇒ một cờ vàng ở 2.2.1, gọi tên use case (không mã), mời tạo change request", () => {
    const all = FIXTURE.use_cases
    const flags = missingFlags(withSlots([[all[2].id], all.slice(3).map((u) => u.id)]))
    expect(flags).toHaveLength(1)
    expect(flags[0]).toMatchObject({ level: "yellow", section_id: "fixed:2.2.1", target_id: "CS06" })
    expect(flags[0].message).toContain(`chưa thể hiện 2 use case có trong mô tả: "${all[0].name}", "${all[1].name}"`)
    expect(flags[0].message).not.toContain(all[0].id)
    expect(flags[0].message).toContain("tạo change request")
    // Luật riêng: không đụng cờ "Hình gốc lệch dữ liệu" (ảnh vẫn khớp dữ liệu của chính nó)
    expect(byRule(runDeterministicCheck(withSlots([[all[2].id], all.slice(3).map((u) => u.id)])), "original_diagram_stale")).toEqual([])
  })

  it("CR đã bỏ hết ảnh gốc (chỗ chỉ còn là nơi đặt hình vẽ lại) ⇒ không cảnh báo", () => {
    const all = FIXTURE.use_cases
    const redrawn = withSlots([[all[2].id]])
    for (const b of redrawn.custom_sections[0].blocks) b.image_ref = null
    expect(missingFlags(redrawn)).toEqual([])
  })

  it("mọi use case đều có trong ảnh / file không có ảnh mang members ⇒ không cảnh báo", () => {
    expect(missingFlags(withSlots([FIXTURE.use_cases.map((u) => u.id)]))).toEqual([])
    expect(missingFlags(FIXTURE)).toEqual([])
    // Ảnh phân cấp actor không tính là ảnh use case
    expect(missingFlags(variant((s) => { s.custom_sections = [{ id: "CS03", heading: "2.1", level: 2, source: "import", blocks: [slot(["A01"], "actor_hierarchy")] }] }))).toEqual([])
  })
})
