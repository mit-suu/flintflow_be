import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect, vi, beforeEach } from "vitest"

/** Store trong bộ nhớ thay model Mongoose — cùng ngữ nghĩa op-engine.test.ts. */
const db = vi.hoisted(() => {
  type Doc = Record<string, unknown>
  type Filter = Record<string, unknown>
  const spines: Doc[] = []
  const changes: Doc[] = []
  const copy = <X>(x: X): X => structuredClone(x)
  const matches = (doc: Doc, filter: Filter): boolean =>
    Object.entries(filter).every(([key, expected]) => {
      const actual = doc[key]
      if (typeof expected === "object" && expected !== null) {
        const e = expected as { $gte?: number; $lte?: number; $in?: unknown[] }
        if (e.$in) return e.$in.map(String).includes(String(actual))
        const n = Number(actual)
        return (e.$gte === undefined || n >= e.$gte) && (e.$lte === undefined || n <= e.$lte)
      }
      return String(actual) === String(expected)
    })
  const bySeq = (a: Doc, b: Doc) => Number(a.seq) - Number(b.seq)
  const Spine = {
    findOne: async (filter: Filter) => copy(spines.find((s) => matches(s, filter)) ?? null),
    exists: async (filter: Filter) => (spines.some((s) => matches(s, filter)) ? { _id: "x" } : null),
    findOneAndUpdate: async (filter: Filter, update: { $set?: Doc; $setOnInsert?: Doc }, options: { upsert?: boolean } = {}) => {
      const doc = spines.find((s) => matches(s, filter))
      if (doc) {
        Object.assign(doc, copy(update.$set ?? {}))
        return copy(doc)
      }
      if (!options.upsert) return null
      const created = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, ...filter, ...copy(update.$setOnInsert ?? {}) }
      spines.push(created)
      return copy(created)
    }
  }
  const Change = {
    findOne: async (filter: Filter, _p: unknown, options: { sort?: { seq?: number } } = {}) => {
      const rows = changes.filter((c) => matches(c, filter)).sort(bySeq)
      return copy((options.sort?.seq === -1 ? rows[rows.length - 1] : rows[0]) ?? null)
    },
    find: async (filter: Filter) => changes.filter((c) => matches(c, filter)).sort(bySeq).map(copy),
    insertMany: async (docs: Doc[]) => {
      if (docs.some((d) => changes.some((c) => String(c.projectId) === String(d.projectId) && c.seq === d.seq))) {
        throw Object.assign(new Error("E11000"), { code: 11000 })
      }
      changes.push(...docs.map(copy))
      return docs.map(copy)
    },
    deleteMany: async () => ({})
  }
  const reset = () => {
    spines.length = 0
    changes.length = 0
  }
  return { Spine, Change, spines, reset }
})

// Rào đổi mẫu đọc Mongo; bản test thuần không có DB
vi.mock("../template-migration/migration-guard.js", () => ({ assertNoMigrationRunning: async () => undefined }))
vi.mock("./spine.model.js", () => ({ Spine: db.Spine }))
vi.mock("./change.model.js", () => ({ Change: db.Change }))

import { spineSchema } from "./spine.schema.js"
import type { Change, Flag, Spine } from "./spine.types.js"
import * as repo from "./spine.repository.js"
import { applyTransaction } from "./op-engine.js"
import { filterFlags, keep, keptReasonLapsed, planFlagOps, recompute, touchesFlagForLens, waive } from "./flags.service.js"
import { countRedOpen } from "./section-status.js"
import type { FlagCandidate } from "./deterministic-check.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE: Spine = spineSchema.parse(
  JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../fixtures/spine-fixture-19-screens.json"), "utf8"))
)
const PROJECT = "650000000000000000000001"
const USER = "650000000000000000000010"
const REASON = "Khách hàng chấp nhận chưa có số liệu ở vòng một"

const candidate = (over: Partial<FlagCandidate> = {}): FlagCandidate => ({
  level: "red",
  rule_id: "diagram_stale",
  section_id: "fixed:2.2.1",
  target_id: "D02",
  message: "stale",
  remediation_step: "S-3.6",
  ...over
})

const flag = (over: Partial<Flag> = {}): Flag => ({
  id: "FL001",
  level: "red",
  rule_id: "diagram_stale",
  section_id: "fixed:2.2.1",
  target_id: "D02",
  message: "stale",
  remediation_step: "S-3.6",
  opened_at_version: 1,
  resolved_at: null,
  waived_by_user: false,
  waive_reason: null,
  waived_at_version: null,
  kept_reason: null,
  kept_by: null,
  kept_at: null,
  ...over
})

const withFlags = (flags: Flag[], version = 5): Spine => ({ ...structuredClone(FIXTURE), flags, spine_version: version })

describe("planFlagOps (thuần)", () => {
  it("mở cờ mới với id FLnnn, opened_at_version = version sau lô", () => {
    const plan = planFlagOps(withFlags([flag({ id: "FL007", resolved_at: "2026-09-01T00:00:00.000Z" })]), [candidate()])
    expect(plan.opened).toEqual(["FL008"])
    expect(plan.ops).toMatchObject([{ op: "add", path: "flags[]", value: { id: "FL008", opened_at_version: 6, resolved_at: null } }])
  })

  it("cờ còn điều kiện không đổi gì; hết điều kiện thì đóng", () => {
    expect(planFlagOps(withFlags([flag()]), [candidate()]).ops).toEqual([])
    const plan = planFlagOps(withFlags([flag()]), [], new Date("2026-09-14T10:00:00.000Z"))
    expect(plan.resolved).toEqual(["FL001"])
    expect(plan.ops).toMatchObject([{ op: "set", path: "flags[id=FL001].resolved_at", value: "2026-09-14T10:00:00.000Z" }])
  })

  it("waiver hết hạn khi version đổi mà điều kiện còn ⇒ mở lại cùng dòng", () => {
    const plan = planFlagOps(withFlags([flag({ waived_by_user: true, waive_reason: REASON, waived_at_version: 3 })], 5), [candidate()])
    expect(plan.reopened).toEqual(["FL001"])
    expect(plan.ops.map((o) => [o.path, o.value])).toEqual([
      ["flags[id=FL001].waived_by_user", false],
      ["flags[id=FL001].waive_reason", null],
      ["flags[id=FL001].waived_at_version", null]
    ])
  })

  describe("FLF-243: có changes[] thì waiver chỉ hết hạn khi đối tượng của cờ đổi sau lúc waive", () => {
    const change = (seq: number, path: string, value: unknown = "x"): Change => ({
      projectId: PROJECT, seq, txn: `t${seq}`, op: "set", path, before: null, value, reason: null, at: "2026-10-04T00:00:00.000Z", by: USER, step_id: null
    })
    const waivedSpine = () =>
      withFlags([flag({ level: "yellow", rule_id: "role_no_actor", section_id: "fixed:3.1.3", target_id: "R04", waived_by_user: true, waive_reason: REASON, waived_at_version: 3 })], 9)
    const roleCandidate = candidate({ level: "yellow", rule_id: "role_no_actor", section_id: "fixed:3.1.3", target_id: "R04" })
    const waiveRow = change(10, "flags[id=FL001].waived_by_user", true)

    it("ghi không liên quan (step runner, function khác, chính các dòng flags) ⇒ giữ waiver", () => {
      const changes = [waiveRow, change(11, "progress.current_step"), change(12, "functions[id=FN001].trigger"), change(13, "roles[id=R040].name"), change(14, "flags[id=FL001].waived_at_version", 4)]
      expect(planFlagOps(waivedSpine(), [roleCandidate], new Date(), { changes }).reopened).toEqual([])
    })

    it("change chọn đúng phần tử target (kể cả trong khoá ghép) ⇒ hết hạn", () => {
      for (const path of ["roles[id=R04].name", "permissions[screen_id=S03,role_id=R04,action=create]"]) {
        expect(planFlagOps(waivedSpine(), [roleCandidate], new Date(), { changes: [waiveRow, change(11, path)] }).reopened, path).toEqual(["FL001"])
      }
    })

    it("change trên target nhưng TRƯỚC lúc waive ⇒ không tính", () => {
      const changes = [change(9, "roles[id=R04].name"), waiveRow]
      expect(planFlagOps(waivedSpine(), [roleCandidate], new Date(), { changes }).reopened).toEqual([])
    })

    it("cờ cấp mục (target null): chỉ change thuộc mục đó mới tính", () => {
      const spine = withFlags([flag({ level: "yellow", rule_id: "section_empty", section_id: "fixed:2.1", target_id: null, waived_by_user: true, waive_reason: REASON, waived_at_version: 3 })], 9)
      const sectionCandidate = candidate({ level: "yellow", rule_id: "section_empty", section_id: "fixed:2.1", target_id: null })
      expect(planFlagOps(spine, [sectionCandidate], new Date(), { changes: [waiveRow, change(11, "nfrs[id=N05].description")] }).reopened).toEqual([])
      expect(planFlagOps(spine, [sectionCandidate], new Date(), { changes: [waiveRow, change(11, "actors[id=A01].description")] }).reopened).toEqual(["FL001"])
    })

    it("không tìm thấy dòng waive trong changes[] ⇒ rơi về quy tắc theo version", () => {
      expect(planFlagOps(waivedSpine(), [roleCandidate], new Date(), { changes: [change(11, "progress.current_step")] }).reopened).toEqual(["FL001"])
    })
  })

  it("waiver còn hiệu lực được đẩy version khi lô có ghi flag khác", () => {
    const spine = withFlags([flag({ waived_by_user: true, waive_reason: REASON, waived_at_version: 5 }), flag({ id: "FL002", target_id: "D03" })], 5)
    expect(planFlagOps(spine, [candidate(), candidate({ target_id: "D03" })]).ops).toEqual([])
    const plan = planFlagOps(spine, [candidate()])
    expect(plan.resolved).toEqual(["FL002"])
    expect(plan.ops).toContainEqual(expect.objectContaining({ path: "flags[id=FL001].waived_at_version", value: 6 }))
  })

  it("filterFlags theo level/open", () => {
    const flags = [flag(), flag({ id: "FL002", level: "yellow" }), flag({ id: "FL003", resolved_at: "2026-09-01T00:00:00.000Z" })]
    expect(filterFlags(flags, { level: "red", open: true }).map((f) => f.id)).toEqual(["FL001"])
    expect(filterFlags(flags, { open: false }).map((f) => f.id)).toEqual(["FL003"])
  })
})

const seed = async (spine: Spine) => {
  await repo.getOrCreate(PROJECT)
  db.spines[0] = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, projectId: PROJECT, ...structuredClone(spine) }
}
const nfrFlag = (flags: Flag[]) => flags.filter((f) => f.rule_id === "nfr_missing_number")
const current = async () => (await repo.get(PROJECT))!

describe("FLF-449: cờ ai_review (model-owned) không bị recompute đóng hay gộp", () => {
  const ai = (over: Partial<Flag>): Flag => flag({ level: "yellow", rule_id: "ai_review", lens: "requirement_conflict", section_id: "fixed:4.2.3", target_id: null, remediation_step: "S-9.2", ...over })

  it("planFlagOps: hai cờ ai_review mở cùng section và target ⇒ không cờ nào bị đóng / gộp, không op", () => {
    const plan = planFlagOps(withFlags([ai({ id: "FL001", message: "one" }), ai({ id: "FL002", message: "two", lens: "ambiguity" })]), [])
    expect(plan.resolved).toEqual([])
    expect(plan.reopened).toEqual([])
    expect(plan.ops).toEqual([])
  })

  it("recompute qua op engine: cả hai cờ vẫn mở sau lượt tính lại", async () => {
    db.reset()
    await seed({ ...structuredClone(FIXTURE), flags: [ai({ id: "FL901", message: "one" }), ai({ id: "FL902", message: "two", lens: "ambiguity" })] })
    const result = await recompute(PROJECT, { by: USER })
    const rows = result.flags.filter((x) => x.rule_id === "ai_review")
    expect(rows.map((x) => x.id).sort()).toEqual(["FL901", "FL902"])
    expect(rows.every((x) => x.resolved_at === null)).toBe(true)
    expect(rows.map((x) => x.lens).sort()).toEqual(["ambiguity", "requirement_conflict"])
    expect(result.resolved).not.toContain("FL901")
    expect(result.resolved).not.toContain("FL902")
  })
})

describe("cờ đỏ do AI đã giữ nguyên: lý do hết hiệu lực khi một phía đổi", () => {
  const change = (seq: number, path: string, value: unknown = "x"): Change => ({
    projectId: PROJECT, seq, txn: `t${seq}`, op: "set", path, before: null, value, reason: null, at: "2026-12-04T00:00:00.000Z", by: USER, step_id: null
  })
  const keptRed = (over: Partial<Flag> = {}): Flag =>
    flag({ level: "red", rule_id: "ai_review", lens: "requirement_conflict", section_id: "function:FN001", target_id: "FN001", remediation_step: "S-9.2", kept_reason: REASON, kept_by: USER, kept_at: "2026-12-01T00:00:00.000Z", ...over })
  const keepRow = change(10, "flags[id=FL001].kept_reason", REASON)

  it("sửa đích sau lúc giữ ⇒ bỏ kept_*, cờ chặn lại", () => {
    const plan = planFlagOps(withFlags([keptRed()]), [], new Date(), { changes: [keepRow, change(11, "functions[id=FN001].normal")] })
    expect(plan.reopened).toEqual(["FL001"])
    expect(plan.ops.map((o) => [o.path, o.value])).toEqual(
      expect.arrayContaining([["flags[id=FL001].kept_reason", null], ["flags[id=FL001].kept_by", null], ["flags[id=FL001].kept_at", null]])
    )
  })

  it("sửa phía kia theo lens (quyết định, business rule) ⇒ hết hiệu lực; sửa chỗ không liên quan ⇒ giữ", () => {
    const decision = keptRed({ lens: "decision_conflict" })
    expect(keptReasonLapsed(withFlags([decision]), decision, [keepRow, change(11, "decisions[id=D3].answer")])).toBe(true)
    const red = keptRed()
    expect(keptReasonLapsed(withFlags([red]), red, [keepRow, change(11, "business_rules[id=BR02].statement")])).toBe(true)
    expect(keptReasonLapsed(withFlags([red]), red, [keepRow, change(11, "progress.current_step"), change(12, "glossary[id=G1].definition")])).toBe(false)
  })

  it("sửa trước lúc giữ, cờ Code đỏ giữ nguyên, cờ vàng giữ nguyên, hay không có changes[] ⇒ không đụng", () => {
    const red = keptRed()
    expect(keptReasonLapsed(withFlags([red]), red, [change(9, "functions[id=FN001].normal"), keepRow])).toBe(false)
    const codeRed = keptRed({ rule_id: "diagram_stale", lens: null })
    expect(keptReasonLapsed(withFlags([codeRed]), codeRed, [keepRow, change(11, "functions[id=FN001].normal")])).toBe(false)
    const yellow = keptRed({ level: "yellow" })
    expect(keptReasonLapsed(withFlags([yellow]), yellow, [keepRow, change(11, "functions[id=FN001].normal")])).toBe(false)
    expect(planFlagOps(withFlags([red]), []).ops).toEqual([])
  })

  describe("cờ lưu câu trích: hết hiệu lực theo câu trích, không theo change", () => {
    const sideA = () => FIXTURE.business_rules[0]!.statement
    const sideB = () => FIXTURE.nfrs[0]!.statement
    const quoted = (over: Partial<Flag> = {}) => keptRed({ quotes: [sideA(), sideB()], ...over })

    it("câu trích còn nguyên ⇒ giữ, dù có change chạm đích hay ghi priority (S-9.4)", () => {
      const red = quoted()
      const spine = withFlags([red])
      spine.functions[0]!.priority = "must" as never
      expect(keptReasonLapsed(spine, red, [keepRow, change(11, "functions[id=FN001].normal"), change(12, `functions[id=${spine.functions[0]!.id}].priority`)])).toBe(false)
      expect(planFlagOps(spine, [], new Date(), { changes: [keepRow, change(11, "functions[id=FN001].normal")] }).reopened).toEqual([])
    })

    it("một phía bị sửa (câu trích không còn) ⇒ hết hiệu lực, kể cả không có changes[]", () => {
      const red = quoted()
      const spine = withFlags([red])
      spine.business_rules[0]!.statement = "A completely different rule now."
      expect(keptReasonLapsed(spine, red, undefined)).toBe(true)
      expect(planFlagOps(spine, []).reopened).toEqual(["FL001"])
    })

    it("hai cờ đỏ AI đã giữ cùng đích (khác lens) ⇒ xét cả hai", () => {
      const a = quoted({ id: "FL001" })
      const b = quoted({ id: "FL002", lens: "decision_conflict", quotes: [sideB()] })
      const spine = withFlags([a, b])
      spine.nfrs[0]!.statement = "Changed NFR statement."
      expect(planFlagOps(spine, []).reopened.sort()).toEqual(["FL001", "FL002"])
    })
  })

  it("touchesFlagForLens: dòng ghi flags[] không bao giờ tính", () => {
    const red = keptRed({ lens: "decision_conflict" })
    expect(touchesFlagForLens(withFlags([red]), red, change(11, "flags[id=FL002].message"))).toBe(false)
  })
})

describe("planFlagOps - luật chỉ chạy ở S-9", () => {
  it("check thường không đóng cờ S-9 đang mở (không chạy luật ≠ hết lỗi); check at_baseline thì đóng", () => {
    const spine = withFlags([flag({ rule_id: "unconfirmed_assumption" })])
    expect(planFlagOps(spine, []).resolved).toEqual([])
    expect(planFlagOps(spine, [], new Date(), { atBaseline: true }).resolved).toEqual(["FL001"])
  })

  const sectionFlag = (id: string, rule_id: string, section_id: string, remediation_step: string) =>
    flag({ id, rule_id, section_id, target_id: null, remediation_step })
  const sectionCandidate = (rule_id: string, section_id: string, remediation_step: string) =>
    candidate({ rule_id, section_id, target_id: null, remediation_step })

  it("check thường có điều kiện S-9 tính lại: đóng cờ đã hết lỗi, giữ cờ còn lỗi", () => {
    const spine = withFlags([
      sectionFlag("FL001", "section_stale_at_baseline", "fixed:1", "S-2.1"),
      sectionFlag("FL002", "section_stale_at_baseline", "fixed:3.1.1", "S-4.2")
    ])
    const plan = planFlagOps(spine, [], new Date(), {
      baselineCandidates: [sectionCandidate("section_stale_at_baseline", "fixed:3.1.1", "S-4.2")]
    })
    expect(plan.resolved).toEqual(["FL001"])
    expect(plan.opened).toEqual([])
  })

  it("mục hết cũ nhưng bước sở hữu chờ duyệt lại ⇒ đổi sang cờ đỏ chờ duyệt lại, không im lặng mất cờ", () => {
    const spine = withFlags([sectionFlag("FL001", "section_stale_at_baseline", "fixed:3.1.1", "S-4.2")])
    const plan = planFlagOps(spine, [], new Date(), {
      baselineCandidates: [sectionCandidate("section_awaiting_reaccept", "fixed:3.1.1", "S-4.2")]
    })
    expect(plan.resolved).toEqual(["FL001"])
    expect(plan.opened).toEqual(["FL002"])
    expect(plan.ops).toContainEqual(
      expect.objectContaining({ op: "add", value: expect.objectContaining({ level: "red", rule_id: "section_awaiting_reaccept", section_id: "fixed:3.1.1" }) })
    )
  })

  it("mục từng bị gắn cờ (đã đóng) mà lại cũ ⇒ mở lại cờ đỏ; mục chưa từng gắn cờ và luật S-9 khác thì không mở ngoài S-9", () => {
    const spine = withFlags([
      { ...sectionFlag("FL001", "section_stale_at_baseline", "fixed:3.1.1", "S-4.2"), resolved_at: "2026-09-01T00:00:00.000Z" }
    ])
    const plan = planFlagOps(spine, [], new Date(), {
      baselineCandidates: [
        sectionCandidate("section_awaiting_reaccept", "fixed:3.1.1", "S-4.2"),
        sectionCandidate("section_stale_at_baseline", "fixed:1", "S-2.1"),
        candidate({ rule_id: "unconfirmed_assumption", section_id: "fixed:1", target_id: "AS01" })
      ]
    })
    expect(plan.opened).toEqual(["FL002"])
    expect(plan.ops).toHaveLength(1)
  })
})

describe("recompute / waive qua op engine", () => {
  beforeEach(() => db.reset())

  it("vòng đời (cờ vàng - FLF-329 cờ đỏ không waive được): mở → waive → giữ → hết hạn khi nội dung đổi → đóng → tái phát là dòng mới", async () => {
    const VI = "Người sáng lập khởi nghiệp, người viết tài liệu yêu cầu phần mềm qua hệ thống."
    const EN = "Startup founder who authors the SRS through the guided pipeline."
    const a01Flag = (flags: Flag[]) => flags.filter((f) => f.rule_id === "non_english_content" && f.target_id === "A01")
    await seed({ ...structuredClone(FIXTURE), actors: FIXTURE.actors.map((a) => (a.id === "A01" ? { ...a, description: VI } : a)) })

    const first = await recompute(PROJECT, { by: USER })
    const [opened] = a01Flag(first.flags)
    expect(opened).toMatchObject({ level: "yellow", target_id: "A01", resolved_at: null, opened_at_version: 2 })
    expect(first.checked_at_version).toBe(2)

    const again = await recompute(PROJECT, { by: USER })
    expect(again).toMatchObject({ checked_at_version: 2, opened: [], resolved: [], reopened: [] })

    await expect(waive(PROJECT, opened.id, "ngắn", USER)).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" })
    const waived = await waive(PROJECT, opened.id, REASON, USER)
    expect(waived).toMatchObject({ waived_by_user: true, waive_reason: REASON, waived_at_version: 3 })

    expect((await recompute(PROJECT, { by: USER })).reopened).toEqual([])
    expect((await current()).spine_version).toBe(3)

    // FLF-243: sửa chỗ khác không đụng tới A01 ⇒ waiver giữ nguyên
    await applyTransaction(PROJECT, { base_version: 3, ops: [{ op: "set", path: "entities[id=E01].description", value: "Changed" }], by: USER })
    expect((await recompute(PROJECT, { by: USER })).reopened).toEqual([])
    expect(a01Flag((await current()).flags)[0]).toMatchObject({ id: opened.id, waived_by_user: true, waive_reason: REASON })

    // Sửa chính A01 mà mô tả vẫn tiếng Việt ⇒ waiver hết hạn
    await applyTransaction(PROJECT, { base_version: (await current()).spine_version, ops: [{ op: "set", path: "actors[id=A01].name", value: "Startup Founder" }], by: USER })
    const lapsed = await recompute(PROJECT, { by: USER })
    expect(lapsed.reopened).toEqual([opened.id])
    expect(a01Flag(lapsed.flags)[0]).toMatchObject({ id: opened.id, waived_by_user: false, waive_reason: null })

    let version = (await current()).spine_version
    await applyTransaction(PROJECT, { base_version: version, ops: [{ op: "set", path: "actors[id=A01].description", value: EN }], by: USER })
    expect((await recompute(PROJECT, { by: USER })).resolved).toEqual([opened.id])

    version = (await current()).spine_version
    await applyTransaction(PROJECT, { base_version: version, ops: [{ op: "set", path: "actors[id=A01].description", value: VI }], by: USER })
    const recurring = await recompute(PROJECT, { by: USER })
    const rows = a01Flag(recurring.flags)
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatchObject({ id: opened.id })
    expect(rows[0].resolved_at).not.toBeNull()
    expect(rows[1]).toMatchObject({ resolved_at: null, waived_by_user: false })
    expect(rows[1].id).not.toBe(opened.id)
  })

  it("FLF-329: mọi cờ đỏ ⇒ 400 FLAG_NOT_WAIVABLE; cờ không tồn tại ⇒ 404", async () => {
    await seed({ ...structuredClone(FIXTURE), common_requirements: [] })
    const { flags } = await recompute(PROJECT, { by: USER })
    const arrayEmpty = flags.find((f) => f.rule_id === "array_empty")!
    const sectionEmpty = flags.find((f) => f.rule_id === "section_empty")!

    await expect(waive(PROJECT, arrayEmpty.id, REASON, USER)).rejects.toMatchObject({ statusCode: 400, code: "FLAG_NOT_WAIVABLE" })
    await expect(waive(PROJECT, sectionEmpty.id, REASON, USER)).rejects.toMatchObject({ statusCode: 400, code: "FLAG_NOT_WAIVABLE", meta: { level: "red" } })
    await expect(waive(PROJECT, "FL999", REASON, USER)).rejects.toMatchObject({ statusCode: 404, code: "FLAG_NOT_FOUND" })
  })

  it("FLF-329: keep ghi lý do / người / thời điểm, cờ vẫn mở và vẫn tính là cờ đỏ chặn; cờ đã đóng ⇒ FLAG_NOT_KEEPABLE", async () => {
    await seed({ ...structuredClone(FIXTURE), common_requirements: [] })
    const { flags } = await recompute(PROJECT, { by: USER })
    const sectionEmpty = flags.find((f) => f.rule_id === "section_empty")!

    await expect(keep(PROJECT, sectionEmpty.id, "ngắn", USER)).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" })
    const kept = await keep(PROJECT, sectionEmpty.id, REASON, USER)
    expect(kept).toMatchObject({ kept_reason: REASON, kept_by: USER, resolved_at: null, waived_by_user: false })
    expect(kept.kept_at).toBeTruthy()
    const after = (await repo.get(PROJECT))!
    expect(countRedOpen(after)).toBe(flags.filter((f) => f.level === "red").length)

    // Cờ đã đóng thì không giữ nguyên được
    await seed({ ...structuredClone(FIXTURE) })
    const closed = (await recompute(PROJECT, { by: USER })).flags.find((f) => f.resolved_at !== null)
    if (closed) await expect(keep(PROJECT, closed.id, REASON, USER)).rejects.toMatchObject({ statusCode: 400, code: "FLAG_NOT_KEEPABLE" })
  })
})
