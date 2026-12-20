import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect, vi, beforeEach } from "vitest"

/** Store trong bộ nhớ thay model Mongoose — cùng ngữ nghĩa op-engine.test.ts (T08). */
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
        throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 })
      }
      changes.push(...docs.map(copy))
      return docs.map(copy)
    },
    deleteMany: async (filter: Filter) => {
      for (let i = changes.length - 1; i >= 0; i--) if (matches(changes[i], filter)) changes.splice(i, 1)
      return {}
    }
  }
  const reset = () => {
    spines.length = 0
    changes.length = 0
  }
  return { Spine, Change, spines, changes, reset }
})

// Rào đổi mẫu đọc Mongo; bản test thuần không có DB
vi.mock("../template-migration/migration-guard.js", () => ({ assertNoMigrationRunning: async () => undefined }))
vi.mock("./spine.model.js", () => ({ Spine: db.Spine }))
vi.mock("./change.model.js", () => ({ Change: db.Change }))
// FLF-294: bộ đếm mã CR trong bộ nhớ (project `unit` không nối Mongo)
const crCounter = vi.hoisted(() => ({ seq: 0 }))
vi.mock("../change-request/change-request.model.js", () => ({
  CrCounter: { findOneAndUpdate: async () => ({ seq: ++crCounter.seq }) }
}))
// Sổ "Chưa xem" cần Mongo; test chỉ kiểm có ghi dòng cho lượt tự ghi
const autoPass = vi.hoisted(() => ({ record: vi.fn(async (_projectId: string, _stepId: string, _reason: string, _label?: string): Promise<void> => undefined) }))
vi.mock("../pipeline/auto-pass.service.js", () => ({ recordAutoPass: autoPass.record }))
// FLF-265: kho bản dịch trong bộ nhớ (project `unit` không nối Mongo)
vi.mock("../translation/translation.repository.js", async () => (await import("../translation/__tests__/translation-store.js")).fakeRepository)

import { spineSchema } from "./spine.schema.js"
import type { Spine } from "./spine.types.js"
import * as repo from "./spine.repository.js"
import { computeStatus } from "./section-status.js"
import { TransactionRejectedError } from "./op-engine.js"
import { runDeterministicCheck } from "./deterministic-check.js"
import {
  NeedsClarificationError,
  apply,
  draftUseCaseOps,
  branchOf,
  buildChangeProjection,
  clearPreviewStore,
  isChangeInstruction,
  isWithdrawal,
  preview,
  previewAndMaybeApply,
  referencedSections,
  sectionCollections,
  type ChangeDeps
} from "./change.service.js"
import { AiActionError, type AiActionResult } from "../../shared/ai/ai-action.types.js"
import type { ChangeInstructionOutput } from "../../shared/ai/response-parser.js"
import { fakeRepository, resetStore, store } from "../translation/__tests__/translation-store.js"
import { hashSource } from "../translation/translation-units.js"
import type { LayoutEntry } from "../import/template-profile.model.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE: Spine = spineSchema.parse(
  JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../fixtures/spine-fixture-19-screens.json"), "utf8"))
)

const PROJECT = "650000000000000000000001"
const USER = "650000000000000000000010"

/**
 * Fixture mô tả 68 step đã accepted với `first_seq/last_seq` tới 204, nhưng collection `changes` rỗng.
 * Gieo một change mốc ở đúng seq cuối cùng đó để `nextSeq` tiếp tục từ 205 — nếu không, change mới sẽ
 * mang seq 1 và `section-status` coi là "cũ hơn mốc accept" nên không bao giờ stale.
 */
const seed = async (spine: Spine = FIXTURE): Promise<void> => {
  await repo.getOrCreate(PROJECT)
  db.spines[0] = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, projectId: PROJECT, ...structuredClone(spine) }

  const lastSeq = Math.max(0, ...spine.steps.map((s) => s.last_seq ?? 0))
  if (lastSeq === 0) return
  const lastStep = spine.steps.find((s) => s.last_seq === lastSeq)
  db.changes.push({
    projectId: PROJECT,
    seq: lastSeq,
    txn: "seed",
    op: "set",
    // Path không ánh xạ section nào (`sectionsOfPath` trả rỗng) — change mốc không được tự làm section stale
    path: "progress.elicit_turns_this_phase",
    before: 0,
    value: 0,
    reason: "seed fixture",
    at: "2026-09-01T00:00:00.000Z",
    by: "system",
    step_id: lastStep?.id ?? null
  })
}

/** Số change đã ghi, không tính change mốc do `seed` gieo. */
const writtenChanges = async (): Promise<number> => (await repo.listChanges(PROJECT)).filter((c) => c.txn !== "seed").length

const aiResult = (data: ChangeInstructionOutput): AiActionResult<ChangeInstructionOutput> =>
  ({
    success: true,
    data,
    rawText: JSON.stringify(data),
    actionType: "change_instruction",
    provider: "mock",
    aiModel: "mock",
    tokensUsed: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    cost: 1,
    logId: null
  }) as unknown as AiActionResult<ChangeInstructionOutput>

let deps: ChangeDeps

beforeEach(() => {
  db.reset()
  clearPreviewStore()
  deps = {
    changeExecutor: vi.fn(async () => aiResult({ ops: [] })),
    recomputeFlags: vi.fn(async () => undefined)
  }
})

// ─── nhánh ───────────────────────────────────────────────────────

describe("branchOf - ba nhánh", () => {
  const empty = { fields: [], sections: [], diagrams: [], referrers: [] }

  it("không phụ thuộc gì ⇒ silent", () => {
    expect(branchOf({ baselines: [] }, empty)).toBe("silent")
  })

  it("có section đọc / hình phải vẽ lại / khoá trỏ tới ⇒ dependent", () => {
    expect(branchOf({ baselines: [] }, { ...empty, sections: [{ id: "fixed:2.2.2", relation: "reads" }] })).toBe("dependent")
    expect(branchOf({ baselines: [] }, { ...empty, diagrams: ["usecase"] })).toBe("dependent")
    expect(branchOf({ baselines: [] }, { ...empty, referrers: [{ path: "roles[id=R1].actor_id", id: "A01" }] })).toBe("dependent")
  })

  it("chỉ section sở hữu ⇒ vẫn silent", () => {
    expect(branchOf({ baselines: [] }, { ...empty, sections: [{ id: "fixed:1", relation: "owner" }] })).toBe("silent")
  })

  it("đã có baseline ⇒ post_baseline, kể cả khi không ai phụ thuộc", () => {
    const baseline = [{ id: "B1", version: "v1.0", type: "generated" as const, doc_version: null, at: "2026-09-01T00:00:00.000Z", snapshot_ref: "x", checked_at_version: 1, waived_count: 0 }]
    expect(branchOf({ baselines: baseline }, empty)).toBe("post_baseline")
  })
})

// ─── preview ─────────────────────────────────────────────────────

describe("preview - diff + impact, không ghi", () => {
  it("lô ops thuần: diff đầy đủ, branch dependent, preview_id để xác nhận", async () => {
    await seed()
    const result = await preview(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner" }] }, {}, deps)

    expect(result.ok).toBe(true)
    expect(result.branch).toBe("dependent")
    expect(result.changes).toHaveLength(1)
    expect(result.changes[0]).toMatchObject({ path: "actors[id=A01].name", before: "Founder", value: "Product Owner" })
    expect(result.impact?.sections.map((s) => s.id)).toEqual(expect.arrayContaining(["fixed:2.1", "fixed:2.2.2", "fixed:3.1.3"]))
    expect([...(result.impact?.diagrams ?? [])].sort()).toEqual(["context", "screen_flow", "usecase"])
    expect(result.preview_id).toBeTypeOf("string")

    // Không ghi gì: version giữ nguyên, changes[] rỗng
    expect((await repo.get(PROJECT))?.spine_version).toBe(1)
    expect(await writtenChanges()).toBe(0)
  })

  it("sửa field không ai đọc ⇒ branch silent", async () => {
    await seed()
    const result = await preview(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "project.vision", value: "Tầm nhìn mới" }] }, {}, deps)
    expect(result.branch).toBe("silent")
    expect(result.impact?.diagrams).toEqual([])
  })

  it("lô phá bất biến ⇒ ok=false kèm violations, không ném", async () => {
    await seed()
    const result = await preview(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "screens[id=S01].feature_id", value: "F999" }] }, {}, deps)

    expect(result.ok).toBe(false)
    expect(result.violations.map((v) => v.rule)).toContain("invariant_3_dead_reference")
    expect(result.preview_id).toBeUndefined()
  })

  it("gốc hệ thống quản lý ⇒ ok=false với path_not_writable, không gọi engine", async () => {
    await seed()
    const result = await preview(
      PROJECT,
      USER,
      { base_version: 1, ops: [{ op: "set", path: "flags[id=FL001].resolved_at", value: null }, { op: "set", path: "progress.current_step", value: "S-9.5" }] },
      {},
      deps
    )
    expect(result.ok).toBe(false)
    expect(result.violations.map((v) => [v.rule, v.op_index])).toEqual([
      ["path_not_writable", 0],
      ["path_not_writable", 1]
    ])
  })

  it("pha Brief: ghi project.vision/goals bị path_not_writable; pha S-* vẫn ghi được", async () => {
    const brief: Spine = { ...structuredClone(FIXTURE), progress: { ...FIXTURE.progress, current_phase: "B-1" } }
    await seed(brief)
    const ops = [
      { op: "set" as const, path: "project.vision", value: "x" },
      { op: "set" as const, path: "project.goals", value: ["y"] }
    ]
    const blocked = await preview(PROJECT, USER, { base_version: 1, ops }, {}, deps)
    expect(blocked.ok).toBe(false)
    expect(blocked.violations.map((v) => [v.rule, v.op_index])).toEqual([
      ["path_not_writable", 0],
      ["path_not_writable", 1]
    ])
    expect(blocked.violations[0].message).toContain("addendum")

    await seed()
    const allowed = await preview(PROJECT, USER, { base_version: 1, ops }, {}, deps)
    expect(allowed.ok).toBe(true)
  })

  it("project mới (current_phase null, chưa step nào accepted) cũng bị chặn ghi project.vision/goals; đã có step accepted thì không", async () => {
    const fresh: Spine = {
      ...structuredClone(FIXTURE),
      progress: { ...FIXTURE.progress, current_phase: null },
      steps: FIXTURE.steps.map((step) => ({ ...step, status: "pending" as const, accepted_at: null }))
    }
    await seed(fresh)
    const ops = [{ op: "set" as const, path: "project.vision", value: "x" }]
    const blocked = await preview(PROJECT, USER, { base_version: 1, ops }, {}, deps)
    expect(blocked.violations.map((v) => v.rule)).toEqual(["path_not_writable"])

    await seed({ ...fresh, steps: FIXTURE.steps.map((step, i) => (i === 0 ? { ...step, status: "accepted" as const } : { ...step, status: "pending" as const })) })
    expect((await preview(PROJECT, USER, { base_version: 1, ops }, {}, deps)).ok).toBe(true)
  })

  it("pha Brief: set nguyên object project giữ nguyên vision/goals vẫn qua; đổi vision thì bị chặn", async () => {
    const brief: Spine = { ...structuredClone(FIXTURE), project: { ...FIXTURE.project, vision: null, goals: [] }, progress: { ...FIXTURE.progress, current_phase: "B-0" } }
    await seed(brief)
    const same = [{ op: "set" as const, path: "project", value: { ...brief.project, stakes: "production" } }]
    expect((await preview(PROJECT, USER, { base_version: 1, ops: same }, {}, deps)).violations.map((v) => v.rule)).not.toContain("path_not_writable")
    const changed = [{ op: "set" as const, path: "project", value: { ...brief.project, vision: "x" } }]
    expect((await preview(PROJECT, USER, { base_version: 1, ops: changed }, {}, deps)).violations.map((v) => v.rule)).toEqual(["path_not_writable"])
  })

  it("FLF-298: thêm use case không gắn chức năng ⇒ notes báo thiếu màn hình / phân quyền, không chặn bản xem trước", async () => {
    await seed()
    const value = { name: "Send Absence Warning", actor_ids: ["A01"], function_ids: [], description: "Warn students.", includes: [], extends: [] }
    const result = await preview(PROJECT, USER, { base_version: 1, ops: [{ op: "add", path: "use_cases[]", value }] }, {}, deps)

    expect(result.ok).toBe(true)
    expect(result.notes).toMatch(/"Send Absence Warning" chưa gắn chức năng nào/)
  })

  it("FLF-311: thêm use case (đã qua S-5) ⇒ model nhận chế độ full + ngữ cảnh; lô đủ UC + chức năng + màn + luồng + phân quyền qua bất biến, vẽ lại sơ đồ sau khi áp", async () => {
    await seed()
    const fullBatch = [
      { op: "add", path: "use_cases[]", value: { name: "Send Absence Warning", actor_ids: ["A02"], function_ids: ["$newFn"], description: "The analyst warns students over the absence limit." } },
      { op: "add", path: "screens[]", value: { id: "$newScreen", name: "Absence Warning", description: "Lists students over the absence limit.", feature_id: "F3", flow_to: ["S07"], tabs: [] } },
      {
        op: "add",
        path: "functions[]",
        value: {
          id: "$newFn",
          name: "Send Absence Warning",
          screen_id: "$newScreen",
          feature_id: "F3",
          trigger: "Analyst clicks Send warning.",
          description: "Sends a warning to each student whose absence rate is above 20%.",
          normal: ["Analyst selects the students.", "System sends the warning and shows a confirmation."],
          abnormal: ["No student selected: system shows an error."],
          validations: [{ kind: "required", statement: "At least one student must be selected." }],
          business_rule_ids: []
        }
      },
      { op: "set", path: "screens[id=S07].flow_to", value: ["S08", "S09", "S10", "$newScreen"] },
      { op: "add", path: "permissions[]", value: { screen_id: "$newScreen", role_id: "R2", action: "view" } },
      { op: "add", path: "permissions[]", value: { screen_id: "$newScreen", role_id: "R2", action: "create" } },
      // Thông báo cho luồng bất thường: một mới (code cấp số), một dùng lại thông báo có sẵn
      { op: "add", path: "messages[]", value: { code: "E-WARN-001", text: "Select at least one student, then send the warning again.", function_ids: ["$newFn"] } },
      { op: "set", path: "messages[id=MSG04].function_ids", value: ["FN028", "$newFn"] }
    ]
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: fullBatch as ChangeInstructionOutput["ops"], notes: "Thêm chức năng, màn Absence Warning, luồng và phân quyền." }))
    deps.renderAfterChange = vi.fn(async () => undefined)
    const instruction = 'Thêm use case mới "Send Absence Warning": Analyst gửi cảnh báo vắng mặt, làm màn hình riêng'

    const shown = await preview(PROJECT, USER, { base_version: 1, instruction }, {}, deps)
    expect(shown.ok, JSON.stringify(shown.violations)).toBe(true)
    const vars = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as Record<string, unknown>
    expect(vars.use_case_mode).toBe("full")
    // S-7.3 đã chạy ⇒ lô phải tự thêm thông báo (luật 3f)
    expect(vars.messages_ready).toBe(true)
    expect((vars.projection as Record<string, unknown>).use_case_context).toMatchObject({ mode: "full", messages_ready: true })
    // Đủ phần liên quan ⇒ không còn cảnh báo thiếu màn / chức năng (FLF-298)
    expect(shown.notes ?? "").not.toMatch(/chưa gắn chức năng/)

    const applied = await apply(PROJECT, USER, { base_version: 1, instruction, preview_id: shown.preview_id }, {}, deps)
    const spine = applied.spine as Spine
    const uc = spine.use_cases.find((u) => u.name === "Send Absence Warning")!
    const fn = spine.functions.find((f) => f.id === uc.function_ids[0])!
    const screen = spine.screens.find((s) => s.id === fn.screen_id)!
    expect(fn).toMatchObject({ feature_id: "F3", normal: expect.arrayContaining(["Analyst selects the students."]) })
    expect(fn.validations[0].id).toMatch(new RegExp(`^${fn.id}-V\\d+$`))
    expect(screen).toMatchObject({ name: "Absence Warning", detail_status: "signed_off", primary_function_id: fn.id })
    expect(spine.screens.find((s) => s.id === "S07")?.flow_to.map((e) => e.to)).toContain(screen.id)
    expect(spine.permissions.filter((p) => p.screen_id === screen.id).map((p) => p.action).sort()).toEqual(["create", "view"])
    expect(spine.messages.find((m) => m.code === "E-WARN-001")?.function_ids).toEqual([fn.id])
    expect(spine.messages.find((m) => m.id === "MSG04")?.function_ids).toEqual(["FN028", fn.id])
    expect(deps.renderAfterChange).toHaveBeenCalledWith(PROJECT, USER, [screen.id])
  })

  it("FLF-311: lô thêm use case phá bất biến (vai trò không tồn tại) ⇒ preview ok=false kèm vi phạm, apply từ chối, không ghi, không vẽ lại", async () => {
    await seed()
    const broken = [
      { op: "add", path: "use_cases[]", value: { name: "Send Absence Warning", actor_ids: ["A02"], function_ids: ["$newFn"], description: "…" } },
      { op: "add", path: "screens[]", value: { id: "$newScreen", name: "Absence Warning", description: "…", feature_id: "F3", flow_to: [], tabs: [] } },
      { op: "add", path: "functions[]", value: { id: "$newFn", name: "Send Absence Warning", screen_id: "$newScreen", feature_id: "F3", trigger: "…", description: "…", normal: [], abnormal: [], validations: [], business_rule_ids: [] } },
      { op: "set", path: "screens[id=S07].flow_to", value: ["S08", "S09", "S10", "$newScreen"] },
      { op: "add", path: "permissions[]", value: { screen_id: "$newScreen", role_id: "R9", action: "view" } }
    ]
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: broken as ChangeInstructionOutput["ops"] }))
    deps.renderAfterChange = vi.fn(async () => undefined)
    const instruction = "Thêm use case Send Absence Warning cho Analyst, màn hình riêng"

    const shown = await preview(PROJECT, USER, { base_version: 1, instruction }, {}, deps)
    expect(shown.ok).toBe(false)
    expect(shown.violations).toContainEqual(expect.objectContaining({ rule: "invariant_3_dead_reference", path: expect.stringContaining("role_id") }))

    await expect(apply(PROJECT, USER, { base_version: 1, instruction }, {}, deps)).rejects.toBeInstanceOf(TransactionRejectedError)
    expect(await writtenChanges()).toBe(0)
    expect(deps.renderAfterChange).not.toHaveBeenCalled()
  })

  it("FLF-311: đang ở S-5 ⇒ màn mới pending và tự vào hàng đợi S-5 (bất biến 8), vòng S-5 mô tả tiếp", async () => {
    await seed({ ...FIXTURE, progress: { ...FIXTURE.progress, current_phase: "S-5", screen_queue: [] } })
    const batch = [
      { op: "add", path: "use_cases[]", value: { name: "Send Absence Warning", actor_ids: ["A02"], function_ids: ["$newFn"], description: "Warn students." } },
      { op: "add", path: "screens[]", value: { id: "$newScreen", name: "Absence Warning", description: "…", feature_id: "F3", flow_to: ["S07"], tabs: [] } },
      { op: "add", path: "functions[]", value: { id: "$newFn", name: "Send Absence Warning", screen_id: "$newScreen", feature_id: "F3", trigger: "Analyst clicks Send.", description: "Sends a warning.", normal: [], abnormal: [], validations: [], business_rule_ids: [] } },
      { op: "set", path: "screens[id=S07].flow_to", value: ["S08", "S09", "S10", "$newScreen"] },
      { op: "add", path: "permissions[]", value: { screen_id: "$newScreen", role_id: "R2", action: "view" } }
    ]
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: batch as ChangeInstructionOutput["ops"] }))
    deps.renderAfterChange = vi.fn(async () => undefined)

    const applied = await apply(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Send Absence Warning cho Analyst, màn hình riêng" }, {}, deps)
    const spine = applied.spine as Spine
    const screen = spine.screens.find((s) => s.name === "Absence Warning")!
    expect(vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables).toMatchObject({ use_case_mode: "screen_pending" })
    expect(screen.detail_status).toBe("pending")
    expect(spine.progress.screen_queue).toContain(screen.id)
  })

  it("FLF-311: use case mới chồng mục tiêu với use case có sẵn cùng actor ⇒ bản xem trước cảnh báo; model nhận use_case_ui + danh sách use case", async () => {
    await seed()
    const batch = [{ op: "add", path: "use_cases[]", value: { name: "Deactivate Project", actor_ids: ["A01"], function_ids: ["FN020"], description: "Founder hides a project." } }]
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: batch as ChangeInstructionOutput["ops"] }))

    const shown = await preview(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Deactivate Project cho Founder" }, {}, deps)

    expect(shown.ok).toBe(true)
    expect(shown.notes).toMatch(/UC24 "Archive Project"/)
    const vars = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as Record<string, unknown>
    expect(vars.use_case_ui).toBe(true)
    expect(((vars.projection as Record<string, unknown>).use_case_context as { use_cases: { id: string }[] }).use_cases.map((u) => u.id)).toContain("UC24")
  })

  describe("FLF-486: vòng soạn lại chỉ nhận lô tốt hơn", () => {
    /** Một use case hai bước (hai màn mới nối nhau), mở từ S07; `action` null ⇒ không có dòng quyền. */
    const twoStep = (action: string | null, withUseCase = true) => [
      ...(withUseCase ? [{ op: "add", path: "use_cases[]", value: { name: "Send Absence Warning", actor_ids: ["A02"], function_ids: ["$f1", "$f2"], description: "Warn." } }] : []),
      { op: "add", path: "screens[]", value: { id: "$s1", name: "Warning Form", description: "...", feature_id: "F3", flow_to: ["$s2"], tabs: [] } },
      { op: "add", path: "screens[]", value: { id: "$s2", name: "Warning Sent", description: "...", feature_id: "F3", flow_to: [], tabs: [] } },
      { op: "add", path: "functions[]", value: { id: "$f1", name: "Fill Warning", screen_id: "$s1", feature_id: "F3", trigger: "Click.", description: "d", normal: ["a"], abnormal: ["b"], validations: [], business_rule_ids: [] } },
      { op: "add", path: "functions[]", value: { id: "$f2", name: "Confirm Warning", screen_id: "$s2", feature_id: "F3", trigger: "Click.", description: "d", normal: ["a"], abnormal: ["b"], validations: [], business_rule_ids: [] } },
      { op: "set", path: "screens[id=S07].flow_to", value: ["S08", "S09", "S10", "$s1"] },
      ...(action ? [{ op: "add", path: "permissions[]", value: { screen_id: "$s1", role_id: "R2", action } }, { op: "add", path: "permissions[]", value: { screen_id: "$s2", role_id: "R2", action } }] : [])
    ]
    const ask = async () => {
      deps.changeExecutor = vi.fn(async () => aiResult({ ops: twoStep("view") as ChangeInstructionOutput["ops"] }))
      const asked = await preview(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Send Absence Warning cho Analyst" }, {}, deps)
      expect(asked.clarification_choices?.[0]).toBe("Mỗi bước một màn riêng")
      return `User: Thêm use case Send Absence Warning cho Analyst
AI: ${asked.clarification}`
    }
    const answer = (history: string) => ({ base_version: 1, instruction: "Mỗi bước một màn riêng", clarification_rounds: 1, chat_history: history })
    const addedUseCases = (shown: { changes: { op: string; path: string }[] }) => shown.changes.filter((c) => c.op === "add" && c.path.startsWith("use_cases[")).length

    beforeEach(() => {
      deps.renderAfterChange = vi.fn(async () => undefined)
    })

    it("lần gọi lại làm mất use case user đã chọn ⇒ giữ lô trước (1 use case)", async () => {
      await seed()
      const history = await ask()
      const executor = vi
        .fn()
        .mockResolvedValueOnce(aiResult({ ops: twoStep(null) as ChangeInstructionOutput["ops"] }))
        .mockResolvedValue(aiResult({ ops: twoStep("view", false) as ChangeInstructionOutput["ops"] }))
      deps.changeExecutor = executor
      const shown = await preview(PROJECT, USER, answer(history), {}, deps)
      expect(executor).toHaveBeenCalledTimes(2)
      expect(addedUseCases(shown)).toBe(1)
    })

    it("lô đầu bị từ chối, lần gọi lại áp được ⇒ nhận lần gọi lại (giữ hành vi cũ)", async () => {
      await seed()
      const history = await ask()
      const executor = vi
        .fn()
        .mockResolvedValueOnce(aiResult({ ops: [{ op: "remove", path: "use_cases[id=UC_NOPE]" }] as ChangeInstructionOutput["ops"] }))
        .mockResolvedValue(aiResult({ ops: twoStep("view") as ChangeInstructionOutput["ops"] }))
      deps.changeExecutor = executor
      const shown = await preview(PROJECT, USER, answer(history), {}, deps)
      expect(addedUseCases(shown)).toBe(1)
    })

    it("hồi quy E2E: quyền ghi access (ma trận X) ⇒ không gọi lại thêm lần nào", async () => {
      await seed()
      const history = await ask()
      const executor = vi.fn().mockResolvedValue(aiResult({ ops: twoStep("access") as ChangeInstructionOutput["ops"] }))
      deps.changeExecutor = executor
      const shown = await preview(PROJECT, USER, answer(history), {}, deps)
      expect(executor).toHaveBeenCalledTimes(1)
      expect(addedUseCases(shown)).toBe(1)
    })
  })

  describe("FLF-311: người dùng chọn màn hình riêng hay popup", () => {
    const uiBatch = () => [
      { op: "add", path: "use_cases[]", value: { name: "Send Absence Warning", actor_ids: ["A02"], function_ids: ["$newFn"], description: "Warn students." } },
      { op: "add", path: "screens[]", value: { id: "$newScreen", name: "Absence Warning", description: "…", feature_id: "F3", flow_to: [], tabs: [] } },
      { op: "add", path: "functions[]", value: { id: "$newFn", name: "Send Absence Warning", screen_id: "$newScreen", feature_id: "F3", trigger: "Analyst clicks Send.", description: "Sends a warning.", normal: ["a"], abnormal: ["b"], validations: [], business_rule_ids: [] } },
      { op: "set", path: "screens[id=S07].flow_to", value: ["S08", "S09", "S10", "$newScreen"] },
      { op: "add", path: "permissions[]", value: { screen_id: "$newScreen", role_id: "R2", action: "view" } }
    ]
    beforeEach(() => {
      deps.changeExecutor = vi.fn(async () => aiResult({ ops: uiBatch() as ChangeInstructionOutput["ops"] }))
      deps.renderAfterChange = vi.fn(async () => undefined)
    })

    it("chưa chọn, chưa hỏi lượt nào ⇒ bản xem trước là câu hỏi kèm hai lựa chọn (màn mở ra lấy từ cạnh luồng), không ghi", async () => {
      await seed()
      const shown = await preview(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Send Absence Warning cho Analyst" }, {}, deps)

      expect(shown.ok).toBe(false)
      expect(shown.clarification).toMatch(/"Absence Warning" cần giao diện: làm một màn hình riêng, hay một popup mở từ "Project Workspace"/)
      expect(shown.clarification_choices).toEqual(["Màn hình riêng", "Popup mở từ Project Workspace"])
      expect(await writtenChanges()).toBe(0)
    })

    it("model đề xuất thêm use case ⇒ hỏi giữ / bỏ (tách nhóm AI đề xuất); trả lời 'bỏ 2' ⇒ use case đó và phần chỉ của nó ra khỏi lô", async () => {
      const withProposal = () => [
        ...uiBatch(),
        { op: "add", path: "use_cases[]", value: { name: "Review Absence Warnings", actor_ids: ["A01"], function_ids: ["$newFn2"], description: "Founder reviews warnings." } },
        { op: "add", path: "screens[]", value: { id: "$newScreen2", name: "Warning Review", description: "…", feature_id: "F3", flow_to: [], tabs: [] } },
        { op: "add", path: "functions[]", value: { id: "$newFn2", name: "Review Absence Warnings", screen_id: "$newScreen2", feature_id: "F3", trigger: "Founder opens it.", description: "Lists warnings.", normal: ["a"], abnormal: ["b"], validations: [], business_rule_ids: [] } },
        { op: "set", path: "screens[id=S01].flow_to", value: [...FIXTURE.screens[0].flow_to, "$newScreen2"] },
        { op: "add", path: "permissions[]", value: { screen_id: "$newScreen2", role_id: "R1", action: "view" } }
      ]
      deps.changeExecutor = vi.fn(async () => aiResult({ ops: withProposal() as ChangeInstructionOutput["ops"], proposed_use_cases: ["Review Absence Warnings"] }))
      await seed()
      const asked = await preview(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Send Absence Warning cho Analyst, màn hình riêng" }, {}, deps)
      expect(asked.ok).toBe(false)
      expect(asked.clarification).toContain('AI đề xuất thêm để khớp dự án (giữ hay bỏ):\n2. "Review Absence Warnings" (Founder) - màn mới: "Warning Review"')
      expect(asked.clarification_choices).toContain("Bỏ các use case AI đề xuất")

      const history = `User: Thêm use case Send Absence Warning cho Analyst, màn hình riêng\nAI: ${asked.clarification}`
      const shown = await preview(PROJECT, USER, { base_version: 1, instruction: "1 màn riêng, bỏ 2", clarification_rounds: 1, chat_history: history }, {}, deps)
      expect(shown.ok).toBe(true)
      const added = shown.changes.filter((c) => c.op === "add" && /^(use_cases|screens)\[/.test(c.path)).map((c) => (c.value as { name: string }).name)
      expect(added).toEqual(expect.arrayContaining(["Send Absence Warning", "Absence Warning"]))
      expect(added).not.toContain("Review Absence Warnings")
      expect(added).not.toContain("Warning Review")
      const calls = vi.mocked(deps.changeExecutor).mock.calls
      const vars = calls[calls.length - 1][1].promptVariables as { projection: { use_case_context: { ui_plan: unknown } } }
      expect(vars.projection.use_case_context.ui_plan).toContainEqual({ use_case: "Review Absence Warnings", ui: "DROPPED by the user: do not add this use case or any of its parts" })
    })

    it("câu trả lời luật không đọc ra mà model trả ui_plan bỏ use case 2 ⇒ dùng kế hoạch của model; model nhận ui_asked đánh số", async () => {
      const withProposal = () => [
        ...uiBatch(),
        { op: "add", path: "use_cases[]", value: { name: "Review Absence Warnings", actor_ids: ["A01"], function_ids: ["$newFn2"], description: "Founder reviews warnings." } },
        { op: "add", path: "screens[]", value: { id: "$newScreen2", name: "Warning Review", description: "…", feature_id: "F3", flow_to: [], tabs: [] } },
        { op: "add", path: "functions[]", value: { id: "$newFn2", name: "Review Absence Warnings", screen_id: "$newScreen2", feature_id: "F3", trigger: "Founder opens it.", description: "Lists warnings.", normal: ["a"], abnormal: ["b"], validations: [], business_rule_ids: [] } },
        { op: "set", path: "screens[id=S01].flow_to", value: [...FIXTURE.screens[0].flow_to, "$newScreen2"] },
        { op: "add", path: "permissions[]", value: { screen_id: "$newScreen2", role_id: "R1", action: "view" } }
      ]
      deps.changeExecutor = vi.fn(async () => aiResult({ ops: withProposal() as ChangeInstructionOutput["ops"], proposed_use_cases: ["Review Absence Warnings"] }))
      await seed()
      const asked = await preview(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Send Absence Warning cho Analyst, màn hình riêng" }, {}, deps)
      const history = `User: Thêm use case Send Absence Warning cho Analyst, màn hình riêng\nAI: ${asked.clarification}`

      deps.changeExecutor = vi.fn(async () =>
        aiResult({ ops: withProposal() as ChangeInstructionOutput["ops"], ui_plan: [{ index: 1, ui: "own" }, { index: 2, drop: true }] })
      )
      const shown = await preview(PROJECT, USER, { base_version: 1, instruction: "Cái AI tự nghĩ ra thì thôi khỏi, còn lại như cũ", clarification_rounds: 1, chat_history: history }, {}, deps)

      expect(shown.ok).toBe(true)
      const added = shown.changes.filter((c) => c.op === "add" && /^(use_cases|screens)\[/.test(c.path)).map((c) => (c.value as { name: string }).name)
      expect(added).toContain("Send Absence Warning")
      expect(added).not.toContain("Review Absence Warnings")
      const vars = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as { projection: { use_case_context: { ui_asked: unknown } } }
      expect(vars.projection.use_case_context.ui_asked).toEqual([
        { index: 1, use_case: "Send Absence Warning", proposed: false },
        { index: 2, use_case: "Review Absence Warnings", proposed: true }
      ])
    })

    it("FLF-318 (luật 3e): không rõ ai xử lý yêu cầu ⇒ model hỏi kèm lựa chọn actor; bản xem trước trả câu hỏi đó, không lô nào", async () => {
      const question = "Ai xử lý yêu cầu phúc khảo điểm: Founder, Analyst, hay cả hai theo thứ tự đó?"
      deps.changeExecutor = vi.fn(async () => aiResult({ clarification_needed: question, choices: ["Founder", "Analyst", "Founder rồi Analyst duyệt"] }))
      await seed()
      const asked = await preview(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Request Grade Review cho Analyst" }, {}, deps)
      expect(asked.ok).toBe(false)
      expect(asked.clarification).toBe(question)
      expect(asked.clarification_choices).toEqual(["Founder", "Analyst", "Founder rồi Analyst duyệt"])
      expect(asked.changes ?? []).toEqual([])
      const vars = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as { projection: { use_case_context: { actors: { id: string }[] } } }
      expect(vars.projection.use_case_context.actors.map((a) => a.id)).toEqual(FIXTURE.actors.map((a) => a.id))
    })

    it("chọn popup ⇒ màn mới is_popup = true (code giữ lời người dùng dù model đặt khác)", async () => {
      await seed()
      const body = { base_version: 1, instruction: "Popup mở từ Project Workspace", clarification_rounds: 1, chat_history: "User: Thêm use case Send Absence Warning cho Analyst\nAI: …" }
      const applied = await apply(PROJECT, USER, body, {}, deps)
      expect((applied.spine as Spine).screens.find((s) => s.name === "Absence Warning")?.is_popup).toBe(true)
    })

    it("chọn màn hình riêng ⇒ is_popup = false; đã hỏi mà câu trả lời không nói ⇒ không hỏi lại, đi tiếp", async () => {
      await seed()
      const applied = await apply(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Send Absence Warning, màn hình riêng" }, {}, deps)
      expect((applied.spine as Spine).screens.find((s) => s.name === "Absence Warning")?.is_popup).toBe(false)

      await seed()
      const history = "User: Thêm use case Send Absence Warning cho Analyst\nAI: Màn hình riêng hay popup?"
      const again = await preview(PROJECT, USER, { base_version: 1, instruction: "người nhận là sinh viên", clarification_rounds: 1, chat_history: history }, {}, deps)
      expect(again.ok).toBe(true)
      expect(again.clarification).toBeUndefined()
    })

    it("model tự hỏi kèm choices ⇒ lựa chọn đi theo bản xem trước (cho thẻ chọn nhanh trong chat)", async () => {
      await seed()
      deps.changeExecutor = vi.fn(async () =>
        aiResult({ clarification_needed: "Màn hình riêng hay popup? Sinh viên nhận cảnh báo qua đâu?", choices: ["Màn hình riêng", "Popup mở từ Project Workspace"] })
      )
      const shown = await preview(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Send Absence Warning" }, {}, deps)
      expect(shown.clarification_choices).toEqual(["Màn hình riêng", "Popup mở từ Project Workspace"])
    })
  })

  it("đang trả lời câu hỏi làm rõ mà rút lại yêu cầu ('thôi không cần thêm nữa') ⇒ bỏ yêu cầu, không gọi model, không ghi", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [] }))
    const shown = await preview(PROJECT, USER, { base_version: 1, instruction: "thôi không cần thêm nữa", clarification_rounds: 1 }, {}, deps)

    expect(shown).toMatchObject({ ok: true, changes: [], notes: expect.stringContaining("Đã bỏ yêu cầu") })
    expect(shown.preview_id).toBeUndefined()
    expect(deps.changeExecutor).not.toHaveBeenCalled()
    expect(await writtenChanges()).toBe(0)
  })

  it("P08 T7: trả lời 'Đúng, …' ở câu hỏi xác nhận ⇒ model nhận cả yêu cầu gốc + câu đã hỏi, lô có thay đổi", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner" }] }))
    const pending = { request: "Đổi tên Founder cho rõ vai trò sở hữu sản phẩm", question: "Bạn muốn đổi thành Product Owner đúng không?" }
    const shown = await preview(PROJECT, USER, { base_version: 1, instruction: "Đúng, đổi thành Product Owner", clarification_rounds: 1, pending_request: pending }, {}, deps)
    const vars = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as Record<string, unknown>
    expect(vars.user_message).toContain(pending.request)
    expect(vars.user_message).toContain(pending.question)
    expect(vars.user_message).toContain("Đúng, đổi thành Product Owner")
    expect(shown.ok).toBe(true)
    expect(shown.changes.length).toBeGreaterThan(0)
    expect(shown.clarification).toBeUndefined()
  })

  it("P08 T7: lượt không phải trả lời câu hỏi ⇒ user_message giữ nguyên câu lệnh", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner" }] }))
    await preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên Founder thành Product Owner", pending_request: { request: "x", question: "y" } }, {}, deps)
    const vars = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as Record<string, unknown>
    expect(vars.user_message).toBe("Đổi tên Founder thành Product Owner")
  })

  it("FLF-439: trả lời câu hỏi làm rõ bằng 'không đổi nữa' ⇒ bỏ yêu cầu, không gọi model; 'không đổi' (trả lời có / không) vẫn gửi model", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ clarification_needed: "Màn nào?" }))
    const dropped = await preview(PROJECT, USER, { base_version: 1, instruction: "không đổi nữa", clarification_rounds: 1 }, {}, deps)
    expect(dropped).toMatchObject({ ok: true, changes: [], notes: expect.stringContaining("Đã bỏ yêu cầu") })
    expect(deps.changeExecutor).not.toHaveBeenCalled()

    await preview(PROJECT, USER, { base_version: 1, instruction: "không đổi", clarification_rounds: 1 }, {}, deps)
    expect(deps.changeExecutor).toHaveBeenCalledTimes(1)
  })

  it("isWithdrawal: chỉ câu mở đầu bằng lời rút lại; câu sửa bình thường không tính", () => {
    for (const t of ["thôi không cần thêm nữa", "Bỏ qua", "huỷ yêu cầu", "never mind", "Không cần nữa"]) expect(isWithdrawal(t), t).toBe(true)
    for (const t of ["Thêm use case X", "đổi tên A01 thành Product Owner", "chỉ thao tác xóa"]) expect(isWithdrawal(t), t).toBe(false)
  })

  it("FLF-311: lệnh sửa thường ⇒ chế độ none, không nạp ngữ cảnh use case, không vẽ lại", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner" }] }))
    deps.renderAfterChange = vi.fn(async () => undefined)
    await apply(PROJECT, USER, { base_version: 1, instruction: "Đổi tên Founder thành Product Owner" }, {}, deps)
    const vars = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as Record<string, unknown>
    expect(vars.use_case_mode).toBe("none")
    expect(vars.projection).not.toHaveProperty("use_case_context")
    expect(deps.renderAfterChange).not.toHaveBeenCalled()
  })

  it("P12: xem trước với base_version cũ ⇒ dựng trên Spine hiện tại, không 409; áp thẳng (không xem trước) vẫn 409", async () => {
    await seed()
    const shown = await preview(PROJECT, USER, { base_version: 99, ops: [{ op: "set", path: "project.vision", value: "x" }] }, {}, deps)
    expect(shown).toMatchObject({ ok: true, base_version: 1 })
    await expect(apply(PROJECT, USER, { base_version: 99, ops: [{ op: "set", path: "project.vision", value: "x" }] }, {}, deps)).rejects.toMatchObject({
      statusCode: 409,
      code: "SPINE_VERSION_CONFLICT"
    })
  })

  it("FLF-293: đang chờ Lead duyệt ⇒ preview và apply đều 409 DRAFT_LOCKED, không gọi model, không ghi", async () => {
    await seed({
      ...FIXTURE,
      baseline_submission: {
        status: "pending",
        submitted_by: USER,
        submitted_at: "2026-10-17T10:08:00.000Z",
        spine_version: 1,
        decided_by: null,
        decided_at: null,
        reason: null,
        rejection_comment_ids: []
      }
    })
    const body = { base_version: 1, instruction: "Thêm use case mới Send Absence Warning" }
    await expect(preview(PROJECT, USER, body, {}, deps)).rejects.toMatchObject({ statusCode: 409, code: "DRAFT_LOCKED" })
    await expect(apply(PROJECT, USER, body, {}, deps)).rejects.toMatchObject({ statusCode: 409, code: "DRAFT_LOCKED" })
    expect(deps.changeExecutor).not.toHaveBeenCalled()
    expect((await repo.get(PROJECT))?.spine_version).toBe(1)
    expect(await writtenChanges()).toBe(0)
  })
})

// ─── nhánh instruction ───────────────────────────────────────────

describe("instruction - câu lệnh tự nhiên qua skill apply-change-op", () => {
  it("model trả ops ⇒ preview như lô thường", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () =>
      aiResult({ ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner", reason: "đổi tên theo yêu cầu" }] })
    )

    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên actor A01 thành Product Owner" }, {}, deps)

    expect(result.ok).toBe(true)
    expect(result.changes[0]).toMatchObject({ path: "actors[id=A01].name", value: "Product Owner" })
    expect(deps.changeExecutor).toHaveBeenCalledTimes(1)
  })

  it("lệnh mơ hồ ⇒ preview trả clarification (200), apply ném 409 NEEDS_CLARIFICATION", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ clarification_needed: "Bạn muốn đổi actor nào - A01 hay A03?" }))

    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "đổi tên admin" }, {}, deps)
    expect(result.ok).toBe(false)
    // Mã actor model còn chép được đổi sang tên trước khi tới user
    expect(result.clarification).toBe("Bạn muốn đổi actor nào - 'Founder' hay 'Administrator'?")
    expect(result.changes).toHaveLength(0)

    await expect(apply(PROJECT, USER, { base_version: 1, instruction: "đổi tên admin" }, {}, deps)).rejects.toBeInstanceOf(NeedsClarificationError)
  })

  it("FLF-299: số câu đã hỏi vào prompt; đã hỏi đủ mà model vẫn hỏi ⇒ gọi lại MỘT lần, dùng lô soạn được", async () => {
    await seed()
    const ops = [{ op: "set" as const, path: "actors[id=A01].name", value: "Product Owner" }]
    deps.changeExecutor = vi
      .fn()
      .mockResolvedValueOnce(aiResult({ clarification_needed: "Áp dụng cho màn nào?" }))
      .mockResolvedValueOnce(aiResult({ ops }))
    const body = { base_version: 1, instruction: "chỉ thao tác xóa", clarification_rounds: 2 }

    const result = await preview(PROJECT, USER, body, {}, deps)

    expect(result.ok).toBe(true)
    expect(result.changes).toHaveLength(1)
    const calls = vi.mocked(deps.changeExecutor).mock.calls
    expect(calls).toHaveLength(2)
    expect(calls[0][1].promptVariables).toMatchObject({ clarification_rounds: 2 })
    expect(String(calls[1][1].promptVariables?.previous_problems)).toMatch(/Do not ask again/)
  })

  it("FLF-299: mới hỏi lần đầu ⇒ câu hỏi làm rõ đi thẳng tới user, không gọi lại", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ clarification_needed: "Thao tác nào cần xác nhận?" }))

    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "thêm popup xác nhận", clarification_rounds: 0 }, {}, deps)

    expect(result.clarification).toBe("Thao tác nào cần xác nhận?")
    expect(deps.changeExecutor).toHaveBeenCalledTimes(1)
  })

  it("trả lời câu hỏi làm rõ ⇒ model đọc đoạn hội thoại trước, projection dò cả yêu cầu gốc", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner" }] }))

    await preview(
      PROJECT,
      USER,
      {
        base_version: 1,
        instruction: "cái thứ nhất",
        chat_history: "User: đổi tên A01 thành Product Owner\nAI: Bạn muốn đổi actor nào - A01 hay A03?"
      },
      {},
      deps
    )

    const variables = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as Record<string, unknown>
    expect(variables.user_message).toBe("cái thứ nhất")
    expect(variables.chat_history).toContain("A01 hay A03")
    expect(((variables.projection as { actors?: { id: string }[] }).actors ?? []).map((a) => a.id)).toContain("A01")
  })

  it("không có lịch sử ⇒ chat_history là (none), không để placeholder trống", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "actors[id=A01].name", value: "X" }] }))
    await preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên A01 thành X" }, {}, deps)
    const variables = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as Record<string, unknown>
    expect(variables.chat_history).toBe("(none)")
  })

  it("apply với preview_id dùng lại lô đã xem, không gọi model lần hai", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner" }] }))

    const previewed = await preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên A01" }, {}, deps)
    const applied = await apply(PROJECT, USER, { base_version: 1, instruction: "Đổi tên A01", preview_id: previewed.preview_id }, {}, deps)

    expect(deps.changeExecutor).toHaveBeenCalledTimes(1)
    expect(applied.spine.actors.find((a) => a.id === "A01")?.name).toBe("Product Owner")
  })

  it("FLF-243: model tự đặt tên use case sai luật ⇒ gọi lại MỘT lần kèm lỗi, preview dùng lô sửa lại", async () => {
    await seed()
    deps.changeExecutor = vi
      .fn()
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "set", path: "use_cases[id=UC05].name", value: "Create, Update and Delete Projects" }] }))
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "set", path: "use_cases[id=UC05].name", value: "Find Project" }] }))

    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên UC05 cho cụ thể hơn" }, {}, deps)

    expect(deps.changeExecutor).toHaveBeenCalledTimes(2)
    const first = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as Record<string, unknown>
    const second = vi.mocked(deps.changeExecutor).mock.calls[1][1].promptVariables as Record<string, unknown>
    expect(first).not.toHaveProperty("previous_problems")
    expect(second.previous_problems).toContain('"Create, Update and Delete Projects"')
    expect(second.previous_problems).toContain("TÁCH")
    expect(result.changes[0]).toMatchObject({ path: "use_cases[id=UC05].name", value: "Find Project" })
  })

  it("FLF-243: lần gọi lại vẫn sai ⇒ không gọi thêm, giữ lô (cờ vàng là lưới cuối)", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "use_cases[id=UC05].name", value: "Manage Projects" }] }))
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên UC05" }, {}, deps)
    expect(deps.changeExecutor).toHaveBeenCalledTimes(2)
    expect(result.changes[0]).toMatchObject({ value: "Manage Projects" })
  })

  it("FLF-243: user gõ nguyên văn tên ⇒ dùng như user muốn, không gọi lại; tên đúng luật cũng không gọi lại", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "use_cases[id=UC05].name", value: "Manage Projects" }] }))
    await preview(PROJECT, USER, { base_version: 1, instruction: 'Đổi tên UC05 thành "Manage Projects"' }, {}, deps)
    expect(deps.changeExecutor).toHaveBeenCalledTimes(1)

    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "use_cases[id=UC05].name", value: "Find Project" }] }))
    await preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên UC05" }, {}, deps)
    expect(deps.changeExecutor).toHaveBeenCalledTimes(1)
  })

  it("FLF-260: reply_language ⇒ lời gọi model mang replyLanguage (preview lẫn apply); không có ⇒ không có field", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "actors[id=A01].name", value: "X" }] }))

    await preview(PROJECT, USER, { base_version: 1, instruction: "Rename A01 to X", reply_language: "en" }, {}, deps)
    await preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên A01 thành X" }, {}, deps)
    await apply(PROJECT, USER, { base_version: 1, instruction: "Rename A01 to X", reply_language: "en" }, {}, deps)

    const inputs = vi.mocked(deps.changeExecutor).mock.calls.map((call) => call[1])
    expect(inputs).toHaveLength(3)
    expect(inputs[0].replyLanguage).toBe("en")
    expect(inputs[1]).not.toHaveProperty("replyLanguage")
    expect(inputs[2].replyLanguage).toBe("en")
    // Ngôn ngữ đi khối "Reply language" cuối prompt (`buildPrompt`), không thêm biến template nào
    expect(Object.keys(inputs[0].promptVariables ?? {})).toEqual(Object.keys(inputs[1].promptVariables ?? {}))
  })

  it("FLF-260: output sai khuôn ở lượt tiếng Anh ⇒ câu hỏi lại tiếng Anh; không có reply_language ⇒ vẫn tiếng Việt", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => {
      throw new AiActionError(422, "Failed to parse AI response for action 'change_instruction'", "PARSE_FAILED")
    })

    const english = await preview(PROJECT, USER, { base_version: 1, instruction: "Regenerate the ERD", reply_language: "en" }, {}, deps)
    expect(english.ok).toBe(false)
    expect(english.clarification).toMatch(/^I couldn't tell what to change in the document\./)
    // Giao diện chỉ có tiếng Việt ⇒ gọi nút đúng nhãn đang hiện, kèm chú thích tiếng Anh
    expect(english.clarification).toContain('"Vẽ lại sơ đồ" (Redraw diagram)')
    // FLF-473 (B5): lỗi schema của model (không phải câu hỏi làm rõ bình thường) ⇒ đánh dấu `unclear` để controller mời
    // "Mở change request" ở dự án import sau baseline
    expect(english.unclear).toBe(true)
    await expect(
      apply(PROJECT, USER, { base_version: 1, instruction: "Regenerate the ERD", reply_language: "en" }, {}, deps)
    ).rejects.toMatchObject({ code: "NEEDS_CLARIFICATION", clarification: english.clarification })

    const vietnamese = await preview(PROJECT, USER, { base_version: 1, instruction: "Vẽ lại ERD" }, {}, deps)
    expect(vietnamese.clarification).toMatch(/^Mình chưa xác định được cần đổi gì trong tài liệu\./)
    expect(vietnamese.clarification).toContain("Vẽ lại sơ đồ")
    expect(vietnamese.unclear).toBe(true)
  })

  it("FLF-473 (B5): câu hỏi làm rõ bình thường (model hỏi lại có mục đích, không phải lỗi schema) ⇒ không gắn `unclear`", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ clarification_needed: "Bạn muốn sửa use case nào?" }))
    const asked = await preview(PROJECT, USER, { base_version: 1, instruction: "sửa UC đó" }, {}, deps)
    expect(asked.clarification).toBe("Bạn muốn sửa use case nào?")
    expect(asked.unclear).toBeUndefined()
  })

  it("preview_id đã dùng rồi ⇒ 422 PREVIEW_EXPIRED", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "actors[id=A01].name", value: "X" }] }))
    const previewed = await preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên A01" }, {}, deps)
    await apply(PROJECT, USER, { base_version: 1, preview_id: previewed.preview_id }, {}, deps)

    await expect(apply(PROJECT, USER, { base_version: 2, preview_id: previewed.preview_id }, {}, deps)).rejects.toMatchObject({
      statusCode: 422,
      code: "CHANGE_RANGE_INVALID"
    })
  })
})

describe("buildChangeProjection - brief_core ở pha Brief", () => {
  const entry = (id: string, topic: string) => ({ id, topic, content: "Nội dung", content_en: "Content", target_section: "fixed:1", captured_at: "2026-09-30T00:00:00.000Z" })
  const at = (phase: string): Spine => ({
    ...structuredClone(FIXTURE),
    addendum: [entry("AD1", "vision"), entry("AD2", "goals"), entry("AD5", "Why now")],
    progress: { ...FIXTURE.progress, current_phase: phase }
  })

  it("phase B-*: có brief_core gồm entry lõi (id, topic, content, content_en), cả khi câu lệnh nhắc thực thể lẫn không", () => {
    for (const instruction of ["làm cho tài liệu hay hơn", "Đổi tên actor A01 thành Product Owner"]) {
      expect(buildChangeProjection(at("B-1"), instruction).brief_core).toEqual([
        { id: "AD1", topic: "vision", content: "Nội dung", content_en: "Content" },
        { id: "AD2", topic: "goals", content: "Nội dung", content_en: "Content" }
      ])
    }
  })

  it("phase ngoài Brief: không có brief_core", () => {
    expect(buildChangeProjection(at("S-3"), "làm cho tài liệu hay hơn").brief_core).toBeUndefined()
  })

  it("P08 T6/T7: ngoài Brief, lệnh nhắc §1 / mục tiêu ⇒ project kèm vision + goals; lệnh khác thì không", () => {
    const spine = { ...at("S-9"), project: { ...FIXTURE.project, goals: ["Cut phone bookings by 60%.", "Keep no-show under 10%."] } }
    const p1 = buildChangeProjection(spine, "Trong §1, mục tiêu thứ hai ghi rõ 3 tháng đầu").project as Record<string, unknown>
    expect(p1.goals).toEqual(["Cut phone bookings by 60%.", "Keep no-show under 10%."])
    expect(buildChangeProjection(spine, "Đổi tên actor A01 thành Product Owner").project).not.toHaveProperty("goals")
  })

  it("P08 (E2E P07 #1): 'bổ sung loại cho toàn bộ thông báo' ⇒ projection có đủ mọi thông báo, không chỉ vài cái khớp chữ", () => {
    const projection = buildChangeProjection(FIXTURE, "Bổ sung loại và ngữ cảnh cho toàn bộ thông báo")
    expect((projection.messages as unknown[]).length).toBe(Math.min(FIXTURE.messages.length, 80))
    expect(FIXTURE.messages.length).toBeGreaterThan(2)
  })
})

describe("lệnh chỉ ra cả một mục (\"Trong §3.1.5 …\") ⇒ model thấy đủ dữ liệu của mục", () => {
  it("§3.1.5 ERD không nhắc entity nào ⇒ mọi entity kèm quan hệ, động từ, bản số", () => {
    const projection = buildChangeProjection(FIXTURE, "Trong §3.1.5 Entity Relationship Diagram: vẽ lại")
    const entities = projection.entities as { id: string; relations: string[] }[]
    expect(entities.map((e) => e.id)).toEqual(FIXTURE.entities.map((e) => e.id))
    expect(entities.some((e) => e.relations.length > 0)).toBe(true)
  })

  it("nhắc cả mục lẫn một entity ⇒ vẫn đủ mục, không chỉ entity được nhắc", () => {
    const name = FIXTURE.entities[0].name
    const projection = buildChangeProjection(FIXTURE, `Trong §3.1.5 Entity Relationship Diagram: nối ${name} với entity khác`)
    expect((projection.entities as unknown[]).length).toBe(FIXTURE.entities.length)
  })

  it("FLF-248: mục được nhắc mà còn rỗng (§5.2) ⇒ projection có collection rỗng + đường add và field, không rơi về chỉ mục", () => {
    const bare = { ...FIXTURE, common_requirements: [] }
    const projection = buildChangeProjection(bare, "Trong §5.2 Common Requirements: thêm yêu cầu phân trang 20 dòng")
    expect(projection.common_requirements).toEqual([])
    expect(projection.empty_collections).toEqual({ common_requirements: { add_path: "common_requirements[]", fields: ["category", "statement"] } })
    // Không phải chỉ mục gọn {id,label} của mọi collection
    expect(projection.nfrs).toBeUndefined()
  })

  it("mục là sơ đồ ⇒ kèm dữ liệu sinh ra sơ đồ; số mục khớp nguyên số, không khớp tiền tố", () => {
    expect(sectionCollections("fixed:3.1.5")).toEqual(["entities"])
    expect(sectionCollections("fixed:2.2.1")).toEqual(expect.arrayContaining(["actors", "use_cases"]))
    expect(sectionCollections("fixed:3.1.1")).toContain("screens")
    expect(referencedSections("trong §3.1.5 entity relationship diagram: x")).toEqual(["fixed:3.1.5"])
    expect(referencedSections("trong §3.1 x")).not.toContain("fixed:3.1.5")
    expect(referencedSections("đổi tên actor a01")).toEqual([])
  })
})

describe("sửa phân quyền màn hình (§3.1.3) và output sai khuôn", () => {
  it("nhắc tên màn ⇒ projection có dòng permissions của đúng màn đó, kèm tên vai trò", () => {
    const projection = buildChangeProjection(FIXTURE, "Login chỉ cho Analyst và Admin view, xóa Guest")
    const rows = projection.permissions as { screen_id: string }[]
    expect(rows.length).toBe(FIXTURE.permissions.filter((p) => p.screen_id === "S01").length)
    expect(rows.every((p) => p.screen_id === "S01")).toBe(true)
    expect((projection.roles as { id: string; name: string }[]).map((r) => r.name)).toContain("Guest")
    expect((projection.existing_ids as Record<string, string[]>).permissions).toContain("P001")
  })

  it("chỉ nói §3.1.3 / phân quyền ⇒ mọi dòng permissions + danh sách màn và vai trò gọn", () => {
    const projection = buildChangeProjection(FIXTURE, "Sửa §3.1.3 Screen Authorization cho đúng")
    expect((projection.permissions as unknown[]).length).toBe(FIXTURE.permissions.length)
    expect((projection.screens as { id: string; name: string }[])[0]).toEqual({ id: "S01", name: "Login" })
    expect(buildChangeProjection(FIXTURE, "làm cho tài liệu hay hơn")).not.toHaveProperty("permissions")
  })

  it("lô sai schema (field không tồn tại) ⇒ gọi lại model MỘT lần kèm lỗi và cách ghi permissions[]", async () => {
    await seed()
    deps.changeExecutor = vi
      .fn()
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "set", path: "screens[id=S01].authorized_role_ids", value: ["R1", "R2"] }] }))
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "remove", path: "permissions[id=P001]" }] }))

    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "Login xóa Guest" }, {}, deps)

    expect(deps.changeExecutor).toHaveBeenCalledTimes(2)
    const second = vi.mocked(deps.changeExecutor).mock.calls[1][1].promptVariables as Record<string, unknown>
    expect(second.previous_problems).toContain("authorized_role_ids")
    expect(second.previous_problems).toContain("permissions[]")
    expect(result.ok).toBe(true)
    expect(result.changes[0]).toMatchObject({ path: "permissions[id=P001]" })
  })

  it("model trả output sai khuôn (lỗi Zod) ⇒ preview hỏi lại bằng tiếng Việt, không ném lỗi kỹ thuật", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => {
      throw new AiActionError(422, "AI response failed Zod schema validation for action 'change_instruction'", "SCHEMA_MISMATCH")
    })
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "Trong §3.1.5 Entity Relationship Diagram: gen lại" }, {}, deps)
    expect(result.ok).toBe(false)
    expect(result.clarification).toContain("Vẽ lại")
    expect(result.clarification).not.toMatch(/Zod|schema/i)
  })

  it("lỗi không phải do output của model (hết credit) vẫn ném thẳng", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => {
      throw new AiActionError(402, "no credit", "INSUFFICIENT_CREDIT")
    })
    await expect(preview(PROJECT, USER, { base_version: 1, instruction: "Đổi tên A01" }, {}, deps)).rejects.toMatchObject({ code: "INSUFFICIENT_CREDIT" })
  })
})

describe("buildChangeProjection - chỉ thực thể được nhắc", () => {
  it("nhắc id ⇒ chỉ phần tử đó, không nạp cả Spine", () => {
    const projection = buildChangeProjection(FIXTURE, "Đổi tên actor A01 thành Product Owner")
    expect(projection.actors).toHaveLength(1)
    expect((projection.actors as { id: string }[])[0].id).toBe("A01")
    expect(projection.functions).toBeUndefined()
  })

  it("nhắc bằng tên ⇒ khớp theo name", () => {
    const projection = buildChangeProjection(FIXTURE, "Màn Login nên có tab ghi nhớ đăng nhập")
    expect((projection.screens as { id: string }[]).map((s) => s.id)).toContain("S01")
  })

  it("không nhắc ai rõ ràng ⇒ chỉ mục gọn (id + nhãn), không có mô tả", () => {
    const projection = buildChangeProjection(FIXTURE, "làm cho tài liệu hay hơn")
    const actors = projection.actors as { id: string; label: string }[]
    expect(actors.length).toBeGreaterThan(0)
    expect(Object.keys(actors[0])).toEqual(["id", "label"])
  })

  it("FLF-200 (BUG-08): luôn kèm danh sách id đang tồn tại để model không đoán id", () => {
    const focused = buildChangeProjection(FIXTURE, "Đổi tên actor A01 thành Product Owner")
    const ids = focused.existing_ids as Record<string, string[]>
    expect(ids.use_cases).toEqual(FIXTURE.use_cases.map((u) => u.id))
    expect(ids.actors).toContain("A01")

    const broad = buildChangeProjection(FIXTURE, "làm cho tài liệu hay hơn")
    expect((broad.existing_ids as Record<string, string[]>).screens).toContain("S01")
  })
})

describe("FLF-411 (#18): đổi tên hệ thống ⇒ project.system_name, không phải tên dự án", () => {
  it("projection luôn kèm project gọn { name, system_name } - cả khi khớp phần tử lẫn khi rơi về chỉ mục", () => {
    const spine: Spine = { ...FIXTURE, project: { ...FIXTURE.project, name: "Dự án thử", system_name: "Old System" } }
    const focused = buildChangeProjection(spine, "Đổi tên actor A01 thành Product Owner")
    expect(focused.project).toEqual({ name: "Dự án thử", system_name: "Old System" })
    const broad = buildChangeProjection(spine, "đổi tên hệ thống thành ShuttleBook")
    expect(broad.project).toEqual({ name: "Dự án thử", system_name: "Old System" })
    // Gọn: không mang vision / goals / release_scope
    expect(Object.keys(broad.project as object)).toEqual(["name", "system_name"])
  })

  it("preview + apply op set project.system_name (mock model): qua kiểm path, ghi vào Spine, tên dự án giữ nguyên", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () =>
      aiResult({ ops: [{ op: "set", path: "project.system_name", value: "ShuttleBook", reason: "đổi tên hệ thống theo yêu cầu" }] })
    )

    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "đổi tên hệ thống thành ShuttleBook" }, {}, deps)
    expect(result.ok).toBe(true)
    expect(result.changes[0]).toMatchObject({ path: "project.system_name", value: "ShuttleBook" })
    const variables = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as Record<string, unknown>
    expect((variables.projection as { project?: unknown }).project).toEqual({ name: FIXTURE.project.name, system_name: FIXTURE.project.system_name ?? null })

    await apply(PROJECT, USER, { base_version: 1, instruction: "đổi tên hệ thống thành ShuttleBook", preview_id: result.preview_id }, {}, deps)
    const record = await repo.get(PROJECT)
    expect(record!.project.system_name).toBe("ShuttleBook")
    expect(record!.project.name).toBe(FIXTURE.project.name)
  })
})

// ─── apply ───────────────────────────────────────────────────────

describe("apply - ghi Spine, section phụ thuộc thành stale", () => {
  it("đổi tên actor: ghi changes[], recompute cờ, fixed:2.2.2 thành stale", async () => {
    await seed()
    const applied = await apply(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner" }] }, {}, deps)

    expect(applied.spine_version).toBe(2)
    expect(applied.branch).toBe("dependent")
    expect(applied.changes).toHaveLength(1)
    expect(deps.recomputeFlags).toHaveBeenCalledWith(PROJECT, USER)

    const record = await repo.get(PROJECT)
    const changes = await repo.listChanges(PROJECT)
    expect(computeStatus({ ...record! }, changes, "fixed:2.2.2")).toBe("stale")
    expect(computeStatus({ ...record! }, changes, "fixed:3.1.3")).toBe("stale")
  })

  it("lô không đổi gì ⇒ txn null, version giữ nguyên, không recompute", async () => {
    await seed()
    const applied = await apply(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "actors[id=A01].name", value: "Founder" }] }, {}, deps)

    expect(applied.txn).toBeNull()
    expect(applied.spine_version).toBe(1)
    expect(deps.recomputeFlags).not.toHaveBeenCalled()
  })

  it("gốc hệ thống quản lý ⇒ 422 OP_INVALID path_not_writable", async () => {
    await seed()
    await expect(
      apply(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "steps[id=S-3.1].status", value: "pending" }] }, {}, deps)
    ).rejects.toBeInstanceOf(TransactionRejectedError)
  })

  it("lô phá bất biến ⇒ TransactionRejectedError, không ghi", async () => {
    await seed()
    await expect(
      apply(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "screens[id=S01].feature_id", value: "F999" }] }, {}, deps)
    ).rejects.toMatchObject({ statusCode: 422, code: "INVARIANT_VIOLATION" })
    expect(await writtenChanges()).toBe(0)
  })
})

describe("apply sau baseline - change request (FLF-294): người yêu cầu + nguồn + reason bắt buộc, impact luôn có", () => {
  const cr = { requester: "Ms. Lan", source: { kind: "meeting_minutes" as const, ref: "Biên bản 15/10" } }
  beforeEach(() => {
    crCounter.seq = 0
  })

  const withBaseline = (): Spine => {
    const spine = structuredClone(FIXTURE)
    spine.baselines = [
      { id: "B1", version: "v1.0", type: "generated", doc_version: null, at: "2026-09-10T00:00:00.000Z", snapshot_ref: "650000000000000000000099", checked_at_version: 1, waived_count: 0 }
    ]
    return spine
  }

  it("thiếu người yêu cầu / nguồn ⇒ 400 CR_FIELDS_REQUIRED, không ghi; bản xem trước còn nguyên để điền rồi áp lại", async () => {
    await seed(withBaseline())
    const ops = [{ op: "set" as const, path: "project.vision", value: "Tầm nhìn mới" }]
    await expect(apply(PROJECT, USER, { base_version: 1, ops, reason: "Khách hàng đổi mục tiêu" }, {}, deps)).rejects.toMatchObject({
      statusCode: 400,
      code: "CR_FIELDS_REQUIRED"
    })
    expect(await writtenChanges()).toBe(0)

    const shown = await preview(PROJECT, USER, { base_version: 1, ops }, {}, deps)
    await expect(apply(PROJECT, USER, { base_version: 1, ops, preview_id: shown.preview_id, reason: "x" }, {}, deps)).rejects.toMatchObject({
      code: "CR_FIELDS_REQUIRED"
    })
    const applied = await apply(PROJECT, USER, { base_version: 1, ops, preview_id: shown.preview_id, reason: "x", change_request: cr }, {}, deps)
    expect(applied.cr_id).toBe("CR-001")
  })

  it("có CR nhưng thiếu reason ⇒ 400 VALIDATION_ERROR, không ghi, không phí mã CR", async () => {
    await seed(withBaseline())
    await expect(
      apply(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "project.vision", value: "Tầm nhìn mới" }], change_request: cr }, {}, deps)
    ).rejects.toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" })
    expect(await writtenChanges()).toBe(0)
    expect(crCounter.seq).toBe(0)
  })

  it("đủ CR ⇒ áp được, cr_id, branch post_baseline, mã + người yêu cầu + nguồn vào reason (Record of Changes)", async () => {
    await seed(withBaseline())
    const applied = await apply(
      PROJECT,
      USER,
      { base_version: 1, ops: [{ op: "set", path: "project.vision", value: "Tầm nhìn mới" }], reason: "Khách hàng đổi mục tiêu", change_request: cr },
      {},
      deps
    )

    expect(applied.cr_id).toBe("CR-001")
    expect(applied.branch).toBe("post_baseline")
    expect(applied.impact.sections.map((s) => s.id)).toContain("fixed:1")
    expect(applied.changes[0].reason).toBe("CR-001 · Ms. Lan · meeting minutes: Biên bản 15/10 - Khách hàng đổi mục tiêu")
  })

  it("trước baseline ⇒ không đòi CR, cr_id null", async () => {
    await seed()
    const applied = await apply(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "actors[id=A01].name", value: "Product Owner" }] }, {}, deps)
    expect(applied.cr_id).toBeNull()
    expect(crCounter.seq).toBe(0)
  })

  it("preview sau baseline cũng báo nhánh post_baseline", async () => {
    await seed(withBaseline())
    const result = await preview(PROJECT, USER, { base_version: 1, ops: [{ op: "set", path: "project.vision", value: "x" }] }, {}, deps)
    expect(result.branch).toBe("post_baseline")
    expect(result.impact).toBeDefined()
  })
})

describe("isChangeInstruction - nhận lệnh sửa trong chat thường", () => {
  it.each([
    "Đổi tên actor A01 thành Product Owner",
    "Xoá màn hình S07",
    "Thêm một use case cho admin",
    "Cập nhật mô tả của FN001",
    "Rename the Admin actor to Administrator",
    "remove screen S07",
    // P08: chỗ cần sửa đứng trước động từ
    "Trong §1 Tổng quan sản phẩm, mục tiêu đầu tiên đổi thành: Khách nhận hàng trong 2 ngày",
    "Ở mục 5.3, thêm thông báo khi lịch hẹn bị huỷ",
    "Mục tiêu thứ hai sửa lại thành có thời hạn 3 tháng"
  ])("nhận: %s", (message) => {
    expect(isChangeInstruction(message)).toBe(true)
  })

  it.each([
    "Tài liệu này đang thiếu gì?",
    "Tại sao section 3.1.3 lại stale",
    "Use case UC02 nghĩa là gì",
    "Tôi đang nghĩ có nên đổi tên actor không",
    "What should I change next",
    ""
  ])("không nhận: %s", (message) => {
    expect(isChangeInstruction(message)).toBe(false)
  })

  it("từ hỏi ở vế sau chỉ là lời giải thích kèm lệnh ⇒ vẫn nhận; vế đầu hỏi hoặc kết bằng \"?\" ⇒ câu hỏi", () => {
    expect(isChangeInstruction("Đổi mô tả UC-03, vì sao khách hay quên pass thì ghi rõ vào")).toBe(true)
    expect(isChangeInstruction("Thêm bước xác nhận email. Thế nào cũng phải có bước này")).toBe(true)
    expect(isChangeInstruction("Rename the Admin actor, why keep the old name")).toBe(true)
    expect(isChangeInstruction("Vì sao phải đổi tên actor A01, tôi chưa hiểu")).toBe(false)
    expect(isChangeInstruction("Đổi tên actor A01 có ảnh hưởng use case nào không?")).toBe(false)
  })

  it("động từ nằm quá xa đầu câu ⇒ không nhận (tránh nhận nhầm câu kể)", () => {
    expect(isChangeInstruction("Theo tôi thì phần này có lẽ nên đổi tên lại cho gọn")).toBe(false)
  })

  it("FLF-260: từ hỏi tiếng Anh khớp nguyên từ - \"how\" trong \"showing\" không chặn lệnh; câu hỏi thật vẫn chặn", () => {
    expect(isChangeInstruction("Add a field showing the order status")).toBe(true)
    expect(isChangeInstruction("Update the dashboard so it shows overdue tasks")).toBe(true)
    expect(isChangeInstruction("How does this work?")).toBe(false)
    // Không có "?": chặn nhờ chính từ hỏi, dù "add" nằm trong cửa sổ động từ
    expect(isChangeInstruction("How do I add a new screen")).toBe(false)
    expect(isChangeInstruction("why delete UC02")).toBe(false)
  })

  it.each([
    "Create a use case for refunds",
    "Edit the description of FN001",
    "Modify screen S07 to add a search box",
    "Insert a step after login",
    "Please create a reminder screen"
  ])("FLF-260: động từ tiếng Anh create/edit/modify/insert ở đầu câu ⇒ nhận: %s", (message) => {
    expect(isChangeInstruction(message)).toBe(true)
  })

  it.each([
    "Màn Create Order có những trường nào",
    "Màn edit profile gồm những gì",
    "Có cần create account không",
    "Mình muốn hỏi: create user ở đâu"
  ])("FLF-260: câu hỏi tiếng Việt nhắc tên phần tử tiếng Anh ⇒ vẫn là chat, không tốn lượt sửa: %s", (message) => {
    expect(isChangeInstruction(message)).toBe(false)
  })
})

// ─── FLF-265 D16: lượt sửa qua chat trả kèm bản ngôn ngữ tài liệu ─────

describe("instruction ở dự án có ngôn ngữ tài liệu khác ngôn ngữ gốc (FLF-265 D16)", () => {
  const VI = { locale: "vi" as const, source: "en" as const, glossary: [{ term: "Founder", translation: "Nhà sáng lập" }] }
  const rename = { op: "set" as const, path: "actors[id=A01].name", value: "Product Owner" }
  const localized = [{ path: "actors[id=A01].name", value: "Chủ sản phẩm" }]
  const authorRow = () => store.translations.get(`${PROJECT}|vi|${hashSource("Product Owner")}`)

  beforeEach(() => {
    resetStore()
    vi.spyOn(console, "warn").mockImplementation(() => {})
  })

  it("preview mang documentLanguage vào lượt gọi; preview → apply mang localized theo preview_id; Spine vẫn tiếng Anh + bản author", async () => {
    await seed()
    deps.documentLanguage = vi.fn(async () => VI)
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename], localized }))
    const instruction = "Đổi tên Founder thành Chủ sản phẩm"

    const planned = await preview(PROJECT, USER, { base_version: 1, instruction }, {}, deps)
    expect(planned.ok).toBe(true)
    expect(planned).not.toHaveProperty("localized")
    const input = vi.mocked(deps.changeExecutor).mock.calls[0][1]
    expect(input).toMatchObject({ documentLanguage: "vi", sourceLanguage: "en", documentGlossary: VI.glossary })
    // Xem trước không ghi gì — kể cả bản dịch
    expect(store.translations.size).toBe(0)

    const applied = await apply(PROJECT, USER, { base_version: 1, instruction, preview_id: planned.preview_id }, {}, deps)
    expect(deps.changeExecutor).toHaveBeenCalledTimes(1)
    expect(applied.spine.actors.find((a) => a.id === "A01")?.name).toBe("Product Owner")
    expect(authorRow()).toMatchObject({ text: "Chủ sản phẩm", origin: "author", sourceLocale: "en" })
  })

  it("apply thẳng bằng instruction (không preview) cũng lưu bản author", async () => {
    await seed()
    deps.documentLanguage = vi.fn(async () => VI)
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename], localized }))
    await apply(PROJECT, USER, { base_version: 1, instruction: "Rename Founder to Product Owner" }, {}, deps)
    expect(authorRow()).toMatchObject({ text: "Chủ sản phẩm", origin: "author" })
  })

  it("dự án en (null) ⇒ lượt gọi không có field ngôn ngữ tài liệu, localized model tự trả cũng không được lưu", async () => {
    await seed()
    deps.documentLanguage = vi.fn(async () => null)
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename], localized }))
    const planned = await preview(PROJECT, USER, { base_version: 1, instruction: "Rename Founder to Product Owner" }, {}, deps)
    expect(vi.mocked(deps.changeExecutor).mock.calls[0][1]).not.toHaveProperty("documentLanguage")
    await apply(PROJECT, USER, { base_version: 1, preview_id: planned.preview_id }, {}, deps)
    expect(store.translations.size).toBe(0)
  })

  it("không truyền deps.documentLanguage (unit test không nối DB) ⇒ không kèm khối, như cũ", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename] }))
    await preview(PROJECT, USER, { base_version: 1, instruction: "Rename Founder to Product Owner" }, {}, deps)
    expect(vi.mocked(deps.changeExecutor).mock.calls[0][1]).not.toHaveProperty("documentLanguage")
  })

  it("lưu bản dịch lỗi ⇒ lượt ghi Spine vẫn thành công", async () => {
    await seed()
    deps.documentLanguage = vi.fn(async () => VI)
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename], localized }))
    fakeRepository.saveTranslations.mockRejectedValueOnce(new Error("mongo down"))
    const applied = await apply(PROJECT, USER, { base_version: 1, instruction: "Rename Founder to Product Owner" }, {}, deps)
    expect(applied.txn).not.toBeNull()
    expect(applied.spine.actors.find((a) => a.id === "A01")?.name).toBe("Product Owner")
    expect(store.translations.size).toBe(0)
  })
})

describe("FLF-318: xoá use case kéo theo phần chỉ thuộc nó (luật 3g), use case cùng luồng hỏi trước", () => {
  const uc = FIXTURE.use_cases.find((u) => u.function_ids.some((id) => !FIXTURE.use_cases.some((o) => o.id !== u.id && o.function_ids.includes(id))))!
  const exclusive = uc.function_ids.filter((id) => !FIXTURE.use_cases.some((o) => o.id !== uc.id && o.function_ids.includes(id)))

  it("lệnh xoá ⇒ prompt bật luật 3g kèm use_case_context; lô chỉ xoá use case ⇒ gọi lại kèm phần còn sót; lô đủ ⇒ bản xem trước ok", async () => {
    const executor = vi
      .fn()
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "remove", path: `use_cases[id=${uc.id}]` }] as ChangeInstructionOutput["ops"] }))
      .mockResolvedValueOnce(
        aiResult({ ops: [{ op: "remove", path: `use_cases[id=${uc.id}]` }, ...exclusive.map((id) => ({ op: "remove", path: `functions[id=${id}]` }))] as ChangeInstructionOutput["ops"] })
      )
    deps.changeExecutor = executor
    await seed()
    const shown = await preview(PROJECT, USER, { base_version: 1, instruction: `xoá use case ${uc.name}` }, {}, deps)
    expect(executor).toHaveBeenCalledTimes(2)
    const first = executor.mock.calls[0][1].promptVariables as { use_case_removal: boolean; projection: { use_case_context?: { use_cases: unknown[] } } }
    expect(first.use_case_removal).toBe(true)
    expect(first.projection.use_case_context?.use_cases.length).toBe(FIXTURE.use_cases.length)
    const retry = executor.mock.calls[1][1].promptVariables as { previous_problems: string }
    for (const id of exclusive) expect(retry.previous_problems).toContain(`remove functions[id=${id}]`)
    expect(shown.ok, JSON.stringify(shown.violations)).toBe(true)
    expect(shown.ops.filter((o) => o.op === "remove").map((o) => o.path)).toEqual(expect.arrayContaining(exclusive.map((id) => `functions[id=${id}]`)))
  })

  it("model hỏi về use case cùng luồng ⇒ bản xem trước trả câu hỏi + lựa chọn; câu trả lời (không nhắc 'use case') vẫn là lệnh xoá", async () => {
    const question = `Xoá "${uc.name}" sẽ làm các use case cùng luồng không còn yêu cầu nào để xử lý: …`
    const choices = ["Xoá cả luồng", `Chỉ xoá ${uc.name}`, "Chọn từng cái"]
    deps.changeExecutor = vi.fn(async () => aiResult({ clarification_needed: question, choices }))
    await seed()
    const asked = await preview(PROJECT, USER, { base_version: 1, instruction: `xoá UC ${uc.name}` }, {}, deps)
    expect(asked.ok).toBe(false)
    expect(asked.clarification).toBe(question)
    expect(asked.clarification_choices).toEqual(choices)

    const history = `User: xoá UC ${uc.name}
AI: ${question}`
    await preview(PROJECT, USER, { base_version: 1, instruction: "Xoá cả luồng", clarification_rounds: 1, chat_history: history }, {}, deps)
    const calls = vi.mocked(deps.changeExecutor).mock.calls
    expect((calls[calls.length - 1][1].promptVariables as { use_case_removal: boolean }).use_case_removal).toBe(true)
  })

  it("lệnh thêm use case không bật luật 3g", async () => {
    await seed()
    await preview(PROJECT, USER, { base_version: 1, instruction: "Thêm use case Send Absence Warning cho Analyst" }, {}, deps)
    expect((vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as { use_case_removal: boolean }).use_case_removal).toBe(false)
  })
})

describe("FLF-318: sửa use case kéo theo phần của nó (luật 3h)", () => {
  const uc = FIXTURE.use_cases.find((u) => u.id === "UC01")!
  const newActors = uc.actor_ids.map((a) => (a === "A04" ? "A03" : a))
  const screens = [...new Set(FIXTURE.functions.filter((f) => uc.function_ids.includes(f.id) && f.screen_id).map((f) => f.screen_id as string))]

  it("lệnh sửa ⇒ prompt bật luật 3h kèm edit_targets của use case được nhắc; đổi actor mà quên quyền ⇒ gọi lại kèm lỗi", async () => {
    const executor = vi
      .fn()
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "set", path: "use_cases[id=UC01].actor_ids", value: newActors }] as ChangeInstructionOutput["ops"] }))
      .mockResolvedValueOnce(
        aiResult({
          ops: [
            { op: "set", path: "use_cases[id=UC01].actor_ids", value: newActors },
            ...screens.map((screen) => ({ op: "add", path: "permissions[]", value: { screen_id: screen, role_id: "R3", action: "view" } }))
          ] as ChangeInstructionOutput["ops"]
        })
      )
    deps.changeExecutor = executor
    await seed()
    const shown = await preview(PROJECT, USER, { base_version: 1, instruction: "đổi actor của use case UC01 từ Guest sang Administrator" }, {}, deps)
    expect(executor).toHaveBeenCalledTimes(2)
    const first = executor.mock.calls[0][1].promptVariables as { use_case_edit: boolean; projection: { use_case_context: { edit_targets: { use_case: { id: string } }[] } } }
    expect(first.use_case_edit).toBe(true)
    expect(first.projection.use_case_context.edit_targets.map((t) => t.use_case.id)).toEqual(["UC01"])
    expect((executor.mock.calls[1][1].promptVariables as { previous_problems: string }).previous_problems).toContain("rule 3h")
    expect(shown.ok, JSON.stringify(shown.violations)).toBe(true)
  })

  it("không rõ sửa use case nào ⇒ model hỏi kèm lựa chọn tên use case; câu trả lời (không nhắc 'use case') vẫn là lệnh sửa", async () => {
    const question = "Bạn muốn sửa use case nào?"
    deps.changeExecutor = vi.fn(async () => aiResult({ clarification_needed: question, choices: [uc.name, FIXTURE.use_cases[1].name] }))
    await seed()
    const asked = await preview(PROJECT, USER, { base_version: 1, instruction: "sửa UC đăng ký: thêm bước xác thực email" }, {}, deps)
    expect(asked.clarification).toBe(question)
    const history = `User: sửa UC đăng ký: thêm bước xác thực email\nAI: ${question}`
    await preview(PROJECT, USER, { base_version: 1, instruction: uc.name, clarification_rounds: 1, chat_history: history }, {}, deps)
    const calls = vi.mocked(deps.changeExecutor).mock.calls
    const last = calls[calls.length - 1][1].promptVariables as { use_case_edit: boolean; projection: { use_case_context: { edit_targets: { use_case: { id: string } }[] } } }
    expect(last.use_case_edit).toBe(true)
    // Câu trả lời là đúng tên use case ⇒ lượt sau có đủ chi tiết để sửa
    expect(last.projection.use_case_context.edit_targets.map((t) => t.use_case.id)).toEqual(["UC01"])
  })
})

describe("FLF-278 - mục riêng của mẫu khách qua chat (soạn nháp từ hướng dẫn + dữ liệu dự án)", () => {
  const block = (text: string) => ({ kind: "paragraph" as const, text, rows: null, image_ref: null })
  const conventions = { id: "CS07", heading: "Document Conventions", level: 2, blocks: [block("[Describe the typographical conventions used in this SRS.]")], source: "import" as const }
  const hardware = { id: "CS08", heading: "Hardware Interfaces", level: 2, blocks: [], source: "import" as const }
  const WITH_CUSTOM: Spine = { ...FIXTURE, custom_sections: [conventions, hardware] }

  it("nhắc tiêu đề ⇒ projection có mục + hướng dẫn rút từ chữ `[…]` của mẫu + dữ kiện dự án gọn; không nhắc ⇒ chỉ mục gọn", () => {
    const projection = buildChangeProjection(WITH_CUSTOM, "Soạn nháp mục §1.2 Document Conventions theo hướng dẫn của mẫu")
    expect(projection.custom_sections).toEqual([{ ...conventions, guidance: "Describe the typographical conventions used in this SRS." }])
    const context = projection.draft_context as { project: Record<string, unknown>; features: string[] }
    expect(context.features).toEqual(FIXTURE.features.slice(0, 30).map((f) => f.name))
    expect(JSON.stringify(context)).not.toMatch(/"id"/)
    expect((projection.existing_ids as Record<string, string[]>).custom_sections).toEqual(["CS07", "CS08"])
    expect(buildChangeProjection(WITH_CUSTOM, "làm cho tài liệu hay hơn").custom_sections).toEqual([
      { id: "CS07", label: "Document Conventions" },
      { id: "CS08", label: "Hardware Interfaces" }
    ])
  })

  it("model ghi cả phần tử (bỏ chữ hướng dẫn) hoặc thêm block ⇒ áp được", async () => {
    await seed(WITH_CUSTOM)
    deps.changeExecutor = vi.fn(async () =>
      aiResult({
        ops: [
          { op: "set", path: "custom_sections[id=CS07]", value: { ...conventions, blocks: [block("Glossary terms are in bold.")] } },
          { op: "add", path: "custom_sections[id=CS08].blocks[]", value: block("The app reads the phone's fingerprint sensor.") }
        ]
      })
    )
    const applied = await apply(PROJECT, USER, { base_version: 1, instruction: "Viết mục Document Conventions và Hardware Interfaces" }, {}, deps)
    expect(applied.spine.custom_sections.map((c) => c.blocks.map((b) => b.text))).toEqual([["Glossary terms are in bold."], ["The app reads the phone's fingerprint sensor."]])
  })
})

describe("FLF-473 - đoạn văn nối (heading rỗng) qua chat (EduCampus B5)", () => {
  const block = (text: string) => ({ kind: "paragraph" as const, text, rows: null, image_ref: null })
  const continuation: Spine["custom_sections"][number] = {
    id: "CS07",
    heading: "",
    level: 3,
    blocks: [block("Hệ thống có 10 use case cho người học và giảng viên.")],
    source: "import"
  }
  const WITH_CONTINUATION: Spine = { ...FIXTURE, custom_sections: [continuation] }
  // layout thật (step-plan.ts): mục chủ ở layout trước phần nối, phần nối level = mục chủ + 1, heading rỗng
  const layoutWithNumber: LayoutEntry[] = [
    { order: 0, heading_text: "Use Case Descriptions", level: 2, section_id: "fixed:2.2.1", number_label: "2.2.1" },
    { order: 1, heading_text: "", level: 3, section_id: "custom:CS07" }
  ]
  const layoutByName: LayoutEntry[] = [
    { order: 0, heading_text: "Use Case Descriptions", level: 2, section_id: "fixed:2.2.1" },
    { order: 1, heading_text: "", level: 3, section_id: "custom:CS07" }
  ]

  it("lệnh trích nguyên văn câu trong đoạn nối ⇒ projection.custom_sections có đúng phần nối đó", () => {
    const projection = buildChangeProjection(WITH_CONTINUATION, 'Sửa câu "Hệ thống có 10 use case cho người học và giảng viên" thành 12 use case')
    expect(projection.custom_sections).toEqual([continuation])
  })

  it("lệnh nhắc cụm ≥4 từ liên tiếp không trích ngoặc (gõ không dấu) vẫn khớp được", () => {
    const projection = buildChangeProjection(WITH_CONTINUATION, "sua doan noi he thong co 10 use case cho nguoi hoc thanh 12 use case")
    expect(projection.custom_sections).toEqual([continuation])
  })

  it('lệnh nhắc mục theo số ("mục 2.2.1") kèm layout ⇒ gồm cả phần nối thuộc mục đó, dù không trích câu', () => {
    const projection = buildChangeProjection(WITH_CONTINUATION, "sửa đoạn đầu mục 2.2.1 cho rõ hơn", layoutWithNumber)
    expect(projection.custom_sections).toEqual([continuation])
  })

  it("lệnh nhắc tên mục mẫu (không số) kèm layout ⇒ vẫn khớp được qua tên mục", () => {
    const projection = buildChangeProjection(WITH_CONTINUATION, "sửa đoạn trong Use Case Descriptions cho rõ hơn", layoutByName)
    expect(projection.custom_sections).toEqual([continuation])
  })

  it("lệnh không nhắc gì liên quan tới phần nối ⇒ không đưa phần nối nào (không nạp cả tài liệu)", () => {
    const projection = buildChangeProjection(WITH_CONTINUATION, "Đổi tên actor A01 thành Product Owner", layoutWithNumber)
    expect(projection.custom_sections).toBeUndefined()
  })

  it("không có layout (dự án mode 2 / chưa có profile) ⇒ vẫn khớp được theo chữ, không lỗi", () => {
    const projection = buildChangeProjection(WITH_CONTINUATION, 'Sửa câu "Hệ thống có 10 use case cho người học và giảng viên" thành 12 use case')
    expect(projection.custom_sections).toEqual([continuation])
  })
})

describe("FLF-428 - sửa trong chat từ cờ nfr_missing_number (AC-38.2)", () => {
  const nfrId = () => FIXTURE.nfrs.find((n) => n.category === "reliability")!.id
  const flagged = (): Spine => {
    const s = structuredClone(FIXTURE)
    const n = s.nfrs.find((x) => x.id === nfrId())!
    delete n.metric
    delete n.threshold
    n.kind = "descriptive"
    s.flags = [
      {
        id: "FL900",
        level: "red",
        rule_id: "nfr_missing_number",
        section_id: "fixed:4.2.2",
        target_id: n.id,
        message: `Yêu cầu độ tin cậy ${n.id} thiếu chỉ số đo / ngưỡng`,
        remediation_step: "S-6.3",
        opened_at_version: 1,
        resolved_at: null,
        waived_by_user: false,
        waive_reason: null,
        waived_at_version: null,
        kept_reason: null,
        kept_by: null
      } as Spine["flags"][number]
    ]
    return s
  }
  const instruction = () => `Trong §4.2.2 Reliability: sửa vấn đề "Yêu cầu độ tin cậy ${nfrId()} thiếu chỉ số đo / ngưỡng"`

  it("projection có target_flags + gợi ý, và NFR đích hiện metric / threshold = null", () => {
    const projection = buildChangeProjection(flagged(), instruction())
    expect(projection.target_flags).toMatchObject([{ rule_id: "nfr_missing_number", target_id: nfrId() }])
    expect((projection.target_flags as { fix_hint: string }[])[0].fix_hint).toContain(`nfrs[id=${nfrId()}].metric`)
    const nfr = (projection.nfrs as Record<string, unknown>[]).find((n) => n.id === nfrId())!
    expect(nfr).toHaveProperty("metric", null)
    expect(nfr).toHaveProperty("threshold", null)
    // Lệnh không nhắm cờ ⇒ không có target_flags
    expect(buildChangeProjection(flagged(), "Đổi tên A01 thành Product Owner").target_flags).toBeUndefined()
  })

  it("lô chỉ viết thêm vào statement ⇒ gọi lại MỘT lần kèm lỗi 'không đóng cờ', preview dùng lô ghi metric + threshold", async () => {
    await seed(flagged())
    const id = nfrId()
    deps.changeExecutor = vi
      .fn()
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "set", path: `nfrs[id=${id}].statement`, value: "No overselling. Measure: oversold orders must be 0." }] }))
      .mockResolvedValueOnce(
        aiResult({
          ops: [
            { op: "set", path: `nfrs[id=${id}].kind`, value: "quantitative" },
            { op: "set", path: `nfrs[id=${id}].metric`, value: "Oversold orders" },
            { op: "set", path: `nfrs[id=${id}].threshold`, value: "0" }
          ]
        })
      )
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: instruction() }, {}, deps)
    expect(deps.changeExecutor).toHaveBeenCalledTimes(2)
    const second = vi.mocked(deps.changeExecutor).mock.calls[1][1].promptVariables as Record<string, unknown>
    expect(second.previous_problems).toContain("nfr_missing_number")
    expect(result.changes.map((c) => c.path)).toEqual(expect.arrayContaining([`nfrs[id=${id}].metric`, `nfrs[id=${id}].threshold`]))
  })

  it("ghi xong mà cờ vẫn mở ⇒ apply trả unresolved_flags; cờ đã đóng ⇒ không có", async () => {
    await seed(flagged())
    const id = nfrId()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: `nfrs[id=${id}].statement`, value: "No overselling. Measure: 0." }] }))
    const stillOpen = await apply(PROJECT, USER, { base_version: 1, instruction: instruction() }, {}, deps)
    expect(stillOpen.unresolved_flags).toMatchObject([{ rule_id: "nfr_missing_number", target_id: id }])

    await seed(flagged())
    deps.changeExecutor = vi.fn(async () =>
      aiResult({ ops: [{ op: "set", path: `nfrs[id=${id}].metric`, value: "Oversold orders" }, { op: "set", path: `nfrs[id=${id}].threshold`, value: "0" }] })
    )
    // recomputeFlags giả: đóng cờ như flags.service thật làm khi luật không còn bắn
    deps.recomputeFlags = vi.fn(async () => {
      const cur = db.spines[0] as unknown as Spine & { _id: string }
      db.spines[0] = { ...cur, _id: crypto.randomUUID(), flags: cur.flags.map((f: Spine["flags"][number]) => ({ ...f, resolved_at: new Date().toISOString() })) }
    })
    const fixed = await apply(PROJECT, USER, { base_version: 1, instruction: instruction() }, {}, deps)
    expect(fixed.unresolved_flags).toBeUndefined()
  })
})

// ─── P12: hai người sửa cùng lúc — kiểm theo nội dung (BF §3.2, chốt câu 8) ──────

describe("P12 - xác nhận sau người khác: kiểm từng chỗ trên nội dung hiện tại", () => {
  const OTHER = "650000000000000000000011"
  const lastEditor = vi.fn(async () => ({ name: "Bình", at: new Date("2026-11-17T09:05:00.000Z") }))
  const withEditor = (): ChangeDeps => ({ ...deps, lastEditor })
  /** Người kia ghi thẳng (đã xác nhận trước). */
  const otherWrites = async (ops: { op: "set"; path: string; value: unknown }[]) => {
    const version = (await repo.get(PROJECT))!.spine_version
    return apply(PROJECT, OTHER, { base_version: version, ops }, {}, deps)
  }
  const myPreview = async (ops: { op: "set"; path: string; value: unknown }[]) => preview(PROJECT, USER, { base_version: 1, ops }, {}, deps)

  it("người kia sửa mục khác ⇒ áp được, không 409 (TA-06 c, mục khác)", async () => {
    await seed()
    const shown = await myPreview([{ op: "set", path: "glossary[id=G01].definition", value: "Software Requirements Specification document." }])
    await otherWrites([{ op: "set", path: "actors[id=A01].name", value: "Product Owner" }])
    const applied = await apply(PROJECT, USER, { base_version: 1, preview_id: shown.preview_id }, {}, withEditor())
    expect(applied.txn).not.toBeNull()
    expect(applied.spine.glossary.find((g) => g.id === "G01")?.definition).toBe("Software Requirements Specification document.")
    expect(applied.spine.actors.find((a) => a.id === "A01")?.name).toBe("Product Owner")
  })

  it("người kia sửa phần khác trong cùng chỗ ⇒ ghép rồi ghi (mục tiêu 1 vs mục tiêu 2)", async () => {
    await seed()
    const goals = [...FIXTURE.project.goals]
    const mine = [...goals]
    mine[0] = "Produce a baseline-quality SRS within half a working day"
    const theirs = [...goals]
    theirs[1] = "Keep every statement traceable to the Spine"
    const shown = await myPreview([{ op: "set", path: "project.goals", value: mine }])
    await otherWrites([{ op: "set", path: "project.goals", value: theirs }])
    const applied = await apply(PROJECT, USER, { base_version: 1, preview_id: shown.preview_id }, {}, withEditor())
    expect(applied.spine.project.goals.slice(0, 2)).toEqual([mine[0], theirs[1]])
    expect(applied.changes.map((c) => c.path)).toEqual(["project.goals"])
  })

  it("người kia sửa giống đề xuất ⇒ không ghi lại, báo đã được Bình sửa giống", async () => {
    await seed()
    const value = "Software Requirements Specification document."
    const shown = await myPreview([{ op: "set", path: "glossary[id=G01].definition", value }])
    await otherWrites([{ op: "set", path: "glossary[id=G01].definition", value }])
    const before = await writtenChanges()
    const applied = await apply(PROJECT, USER, { base_version: 1, preview_id: shown.preview_id }, {}, withEditor())
    expect(applied.txn).toBeNull()
    expect(await writtenChanges()).toBe(before)
    expect(applied.already_applied).toEqual([expect.objectContaining({ path: "glossary[id=G01]", changed_by: "Bình", label: "SRS" })])
  })

  it("người kia sửa đúng chữ đề xuất định đổi ⇒ 409 kèm ①②③, không ghi; bản xem trước còn để Bỏ yêu cầu", async () => {
    await seed()
    const shown = await myPreview([{ op: "set", path: "glossary[id=G01].definition", value: "Bản đặc tả yêu cầu phần mềm." }])
    await otherWrites([{ op: "set", path: "glossary[id=G01].definition", value: "Tài liệu đặc tả yêu cầu." }])
    const before = await writtenChanges()
    const err = await apply(PROJECT, USER, { base_version: 1, preview_id: shown.preview_id }, {}, withEditor()).catch((e: unknown) => e)
    expect(err).toMatchObject({ statusCode: 409, code: "SPINE_VERSION_CONFLICT" })
    const meta = (err as { meta: { conflicts: Record<string, unknown>[]; preview_id: string } }).meta
    expect(meta.preview_id).toBe(shown.preview_id)
    expect(meta.conflicts).toEqual([
      expect.objectContaining({
        path: "glossary[id=G01]",
        section_id: "fixed:5.5",
        label: "SRS",
        at_proposal: FIXTURE.glossary[0].definition,
        current: "Tài liệu đặc tả yêu cầu.",
        proposal: "Bản đặc tả yêu cầu phần mềm.",
        changed_by: "Bình",
        changed_at: "2026-11-17T09:05:00.000Z"
      })
    ])
    expect(String((err as Error).message)).toContain("Bình vừa sửa đúng chỗ bạn định đổi")
    expect(await writtenChanges()).toBe(before)
    // Không có nút ghi đè: bấm lại vẫn đụng; bản xem trước vẫn còn (Bỏ yêu cầu xoá được)
    await expect(apply(PROJECT, USER, { base_version: 1, preview_id: shown.preview_id }, {}, withEditor())).rejects.toMatchObject({ statusCode: 409 })
  })

  it("chỗ khác làm gãy tham chiếu ⇒ từ chối trước khi ghi (cờ đỏ, BF dòng 4)", async () => {
    await seed()
    const roleOfA01 = FIXTURE.roles.find((r) => r.actor_id === "A01")
    expect(roleOfA01).toBeDefined()
    const shown = await myPreview([{ op: "set", path: `roles[id=${roleOfA01!.id}].actor_id`, value: "A02" }])
    // Người kia xoá actor A02 (và mọi thứ trỏ tới nó)
    const version = (await repo.get(PROJECT))!.spine_version
    await apply(PROJECT, OTHER, { base_version: version, ops: [{ op: "remove", path: "actors[id=A02]" }] }, {}, deps).catch(() => undefined)
    const after = await repo.get(PROJECT)
    expect(after!.actors.some((a) => a.id === "A02")).toBe(false)
    await expect(apply(PROJECT, USER, { base_version: 1, preview_id: shown.preview_id }, {}, withEditor())).rejects.toBeInstanceOf(TransactionRejectedError)
  })
})

describe("sửa qua chat: cảnh báo, dự báo cờ đỏ, nhiều ý, giả định", () => {
  const rename = { op: "set" as const, path: "actors[id=A01].name", value: "Product Owner" }

  it("AI cảnh báo ⇒ preview mang warning, apply bản đó là 'Vẫn làm' (kept_warning)", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename], warning: "Mục tiêu này trái điều bạn đã chốt." }))
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "đổi tên actor A01 thành Product Owner" }, {}, deps)
    expect(result.ok).toBe(true)
    expect(result.warning).toBe("Mục tiêu này trái điều bạn đã chốt.")
    const applied = await apply(PROJECT, USER, { base_version: 1, preview_id: result.preview_id }, {}, deps)
    expect(applied.kept_warning).toBe("Mục tiêu này trái điều bạn đã chốt.")
  })

  it("sổ quyết định đi vào prompt của model", async () => {
    await seed({ ...FIXTURE, decisions: [{ id: "D01", topic_key: "uptime_target", question: "Uptime?", answer: "99%", step_id: "S-6.3", at: "2026-09-01T00:00:00.000Z", superseded_by: null }] })
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename] }))
    await preview(PROJECT, USER, { base_version: 1, instruction: "đổi tên actor A01 thành Product Owner" }, {}, deps)
    const vars = vi.mocked(deps.changeExecutor).mock.calls[0][1].promptVariables as { decisions: { answer: string }[] }
    expect(vars.decisions).toEqual([{ topic_key: "uptime_target", question: "Uptime?", answer: "99%" }])
  })

  it("bản sửa mở cờ đỏ mới ⇒ predicted_red_flags + câu 'chặn baseline'; sửa an toàn ⇒ không có", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [{ op: "set", path: "nfrs[id=N07].statement", value: "Chat replies appear fast." }] }))
    const risky = await preview(PROJECT, USER, { base_version: 1, instruction: "sửa NFR N07 cho nhanh" }, {}, deps)
    expect(risky.predicted_red_flags?.map((f) => f.rule_id)).toEqual(["vague_wording"])
    expect(risky.predicted_red_flags?.[0]).toMatchObject({ target_id: "N07" })
    expect(risky.notes).toContain("chặn baseline")

    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename] }))
    const safe = await preview(PROJECT, USER, { base_version: 1, instruction: "đổi tên actor A01 thành Product Owner" }, {}, deps)
    expect(safe.predicted_red_flags).toBeUndefined()
  })

  it("lệnh nhiều ý: ý rõ ra bản xem trước, ý mơ hồ gom vào MỘT câu hỏi kèm lựa chọn", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename], clarification_needed: "Màn nào cần popup?", choices: ["Login", "Profile"], notes: "Đã đổi tên actor." }))
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "đổi tên A01 và thêm popup" }, {}, deps)
    expect(result.ok).toBe(true)
    expect(result.changes).toHaveLength(1)
    expect(result.preview_id).toBeTypeOf("string")
    expect(result.clarification).toBe("Màn nào cần popup?")
    expect(result.clarification_choices).toEqual(["Login", "Profile"])
    // còn câu hỏi ⇒ không bao giờ tự ghi, và áp bản này không khép yêu cầu
    const auto = await previewAndMaybeApply(PROJECT, USER, { base_version: 1, instruction: "đổi tên A01 và thêm popup" }, {}, deps)
    expect(auto.auto_applied).toBeUndefined()
    expect(auto.confirm_reason).toBeTypeOf("string")
    const applied = await apply(PROJECT, USER, { base_version: 1, preview_id: auto.preview_id }, {}, deps)
    expect(applied.request_open).toBe(true)
  })

  it("lô một phần không áp thử được ⇒ chỉ còn câu hỏi như trước", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () =>
      aiResult({ ops: [{ op: "set", path: "screens[id=S01].feature_id", value: "F999" }], clarification_needed: "Ý bạn là màn nào?" })
    )
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "sửa màn" }, {}, deps)
    expect(result.ok).toBe(false)
    expect(result.clarification).toBe("Ý bạn là màn nào?")
    expect(result.preview_id).toBeUndefined()
  })

  it("đã hỏi đủ 2 lượt ⇒ soạn kèm giả định: ghi vào spine.assumptions cùng lô, câu trả lời nói giả định trong lời", async () => {
    await seed()
    const assumption = { path: "nfrs[id=N07].threshold", statement: "p95 under 2 s", statement_vi: "p95 dưới 2 giây", rationale: "no figure given" }
    deps.changeExecutor = vi
      .fn()
      .mockResolvedValueOnce(aiResult({ clarification_needed: "Ngưỡng bao nhiêu?" }))
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "set", path: "nfrs[id=N07].threshold", value: "<= 2 s" }], assumptions: [assumption] }))
    const before = FIXTURE.assumptions.length
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "tuỳ bạn", clarification_rounds: 2 }, {}, deps)
    expect(result.ok).toBe(true)
    expect(result.assumptions).toEqual([{ statement: "p95 under 2 s", statement_vi: "p95 dưới 2 giây" }])
    expect(result.notes).toContain("p95 dưới 2 giây")
    // giả định là chi tiết ghi sổ, không hiện như một dòng thay đổi của tài liệu
    expect(result.changes.every((c) => !c.path.startsWith("assumptions"))).toBe(true)
    expect(String(vi.mocked(deps.changeExecutor).mock.calls[1][1].promptVariables?.previous_problems)).toContain("assumptions")

    const applied = await apply(PROJECT, USER, { base_version: 1, preview_id: result.preview_id }, {}, deps)
    const added = applied.spine.assumptions.slice(before)
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({ path: "nfrs[id=N07].threshold", status: "unconfirmed", statement_vi: "p95 dưới 2 giây", origin_step_id: "S-6.4" })
  })

  it("giả định có path chết ⇒ bỏ riêng giả định, vẫn dựng bản xem trước cho phần chính", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename], assumptions: [{ path: "actors[id=NOPE].name", statement: "x" }] }))
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "đổi tên actor A01" }, {}, deps)
    expect(result.ok).toBe(true)
    expect(result.assumptions).toBeUndefined()
  })

  it("yêu cầu (chức năng, NFR, quy tắc) thêm qua chat mang nguồn là chính người dùng", async () => {
    await seed()
    deps.changeExecutor = vi.fn(async () =>
      aiResult({ ops: [{ op: "add", path: "business_rules[]", value: { tier: "detail", statement: "Orders over 100 USD need approval.", source_validation_ids: [] } }] })
    )
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "thêm quy tắc đơn trên 100 USD cần duyệt" }, {}, deps)
    expect(result.changes[0].value).toMatchObject({ source_ref: "User request via chat" })
    expect(result.predicted_red_flags).toBeUndefined()
  })
})

describe("sửa qua chat trước baseline: mức duyệt quyết định thẻ xác nhận hay tự ghi", () => {
  const rename = { op: "set" as const, path: "actors[id=A01].name", value: "Product Owner" }
  const withProject = (patch: Partial<Spine["project"]>): Spine => ({ ...FIXTURE, project: { ...FIXTURE.project, ...patch } })
  const run = async (spine: Spine, ops: ChangeInstructionOutput["ops"], extra: Partial<ChangeInstructionOutput> = {}) => {
    await seed(spine)
    deps.changeExecutor = vi.fn(async () => aiResult({ ops, ...extra }))
    return previewAndMaybeApply(PROJECT, USER, { base_version: 1, instruction: "đổi tên actor A01 thành Product Owner" }, {}, deps)
  }

  it("Mọi bước (strict) ⇒ thẻ xác nhận như nay, chưa ghi", async () => {
    const result = await run(withProject({ review_mode: "strict" }), [rename])
    expect(result.auto_applied).toBeUndefined()
    expect(result.preview_id).toBeTypeOf("string")
    expect(result.confirm_reason).toContain("Mọi bước")
    expect(await writtenChanges()).toBe(0)
  })

  it.each(["balanced", "fast", "milestones"] as const)("%s ⇒ tự ghi sau xem trước, vẫn undo được và vào sổ Chưa xem", async (mode) => {
    autoPass.record.mockClear()
    const result = await run(withProject({ review_mode: mode }), [rename])
    expect(result.auto_applied).toBe(true)
    expect(result.preview_id).toBeUndefined()
    expect(result.applied_version).toBe(2)
    expect(result.confirm_reason).toBeUndefined()
    expect((await repo.get(PROJECT))?.actors.find((a) => a.id === "A01")?.name).toBe("Product Owner")
    expect(await writtenChanges()).toBeGreaterThan(0)
    expect(autoPass.record).toHaveBeenCalledTimes(1)
    expect(String(autoPass.record.mock.calls[0][1])).toMatch(/^chat:/)
  })

  it("người dùng đã bấm Dừng trong lúc dựng bản xem trước ⇒ không tự ghi, bản xem trước vẫn giữ (FLF-546)", async () => {
    await seed(withProject({ review_mode: "balanced" }))
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename] }))
    const stop = new AbortController()
    stop.abort()
    const result = await previewAndMaybeApply(PROJECT, USER, { base_version: 1, instruction: "đổi tên actor A01 thành Product Owner" }, {}, deps, stop.signal)
    expect(result.auto_applied).toBeUndefined()
    expect(result.preview_id).toBeTypeOf("string")
    expect(await writtenChanges()).toBe(0)
  })

  it("Spine cũ không có review_mode ⇒ coi như Cuối giai đoạn (tự ghi)", async () => {
    expect((await run(FIXTURE, [rename])).auto_applied).toBe(true)
  })

  it("cổng cứng ở mọi mức: có op xoá, có cờ đỏ dự báo, có cảnh báo của AI", async () => {
    for (const mode of ["balanced", "fast", "milestones"] as const) {
      const removal = await run(withProject({ review_mode: mode }), [{ op: "remove", path: "messages[id=MSG01]" }])
      expect(removal.auto_applied, `${mode} xoá`).toBeUndefined()
      expect(removal.confirm_reason).toContain("xoá")

      const red = await run(withProject({ review_mode: mode }), [{ op: "set", path: "nfrs[id=N07].statement", value: "Replies are fast." }])
      expect(red.auto_applied, `${mode} cờ đỏ`).toBeUndefined()
      expect(red.confirm_reason).toContain("cờ đỏ")

      const warned = await run(withProject({ review_mode: mode }), [rename], { warning: "Trái điều đã chốt." })
      expect(warned.auto_applied, `${mode} cảnh báo`).toBeUndefined()
      expect(warned.warning).toBe("Trái điều đã chốt.")
    }
    expect(await writtenChanges()).toBe(0)
  })

  it("giả định trái điều đã chốt ⇒ dừng; giả định không trái ⇒ vẫn tự ghi", async () => {
    const decided = (): Spine => ({
      ...withProject({ review_mode: "fast" }),
      decisions: [{ id: "D01", topic_key: "reliability_uptime", question: "Uptime?", answer: "99%", step_id: "S-6.3", at: "2026-09-01T00:00:00.000Z", superseded_by: null }]
    })
    const edit = [{ op: "set" as const, path: "nfrs[id=N05].threshold", value: ">= 99.5 %" }]
    const conflicting = await run(decided(), edit, { assumptions: [{ path: "nfrs[id=N05].threshold", statement: "Uptime is 99.5 percent" }] })
    expect(conflicting.auto_applied).toBeUndefined()
    expect(conflicting.confirm_reason).toContain("giả định")
    const fine = await run(decided(), edit, { assumptions: [{ path: "nfrs[id=N05].threshold", statement: "Uptime is 99% in business hours" }] })
    expect(fine.auto_applied).toBe(true)
  })

  it("section 'không hỏi lại' tự ghi ở mọi mức (kể cả strict), trừ khi dính cổng cứng", async () => {
    const skipping = withProject({ review_mode: "strict", skip_confirm_sections: ["fixed:2.1", "fixed:2.2.2", "fixed:3.1.3", "fixed:1", "fixed:3.1.2", "fixed:3.1.4", "fixed:5.3"] })
    const quiet = await run(skipping, [{ op: "set", path: "actors[id=A01].description", value: "Owns the product." }])
    expect(quiet.auto_applied).toBe(true)
    const removal = await run(skipping, [{ op: "remove", path: "messages[id=MSG01]" }])
    expect(removal.auto_applied).toBeUndefined()
  })

  it("lô op sẵn của giao diện (không phải lệnh gõ) và sau baseline không tự ghi", async () => {
    await seed(withProject({ review_mode: "fast" }))
    const byOps = await previewAndMaybeApply(PROJECT, USER, { base_version: 1, ops: [rename] }, {}, deps)
    expect(byOps.auto_applied).toBeUndefined()
    expect(byOps.preview_id).toBeTypeOf("string")

    const baselined: Spine = {
      ...withProject({ review_mode: "fast" }),
      baselines: [{ id: "B1", version: "v1.0", type: "generated", doc_version: null, at: "2026-09-10T00:00:00.000Z", snapshot_ref: "650000000000000000000099", checked_at_version: 1, waived_count: 0 }]
    }
    await seed(baselined)
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [rename] }))
    const post = await previewAndMaybeApply(PROJECT, USER, { base_version: 1, instruction: "đổi tên actor A01" }, {}, deps)
    expect(post.auto_applied).toBeUndefined()
    expect(post.branch).toBe("post_baseline")
  })
})

describe("sửa qua chat: soạn mục của mẫu chưa có step, Code kiểm bảng và từ mơ hồ trước khi cho xác nhận", () => {
  const table = (...rows: string[][]) => ({ kind: "table" as const, text: "", rows, image_ref: null })
  const section = { id: "CS20", heading: "Quality Targets", level: 2, blocks: [table(["ID", "Target"], ["[QT-xx]", "[Describe the target.]"])], source: "import" as const }
  const WITH_SECTION: Spine = { ...FIXTURE, custom_sections: [section] }
  const draft = (blocks: unknown[]) => ({ op: "set" as const, path: "custom_sections[id=CS20]", value: { ...section, blocks } })
  const profile = { exclude: new Set<string>(), downgrade: new Set<string>(), templateLayout: new Set(["fixed:1", "custom:CS20"]) }
  const emptySections = (spine: Spine) => runDeterministicCheck(spine, [], { ruleProfile: profile }).filter((f) => f.rule_id === "template_section_empty").map((f) => f.section_id)

  it("bảng đúng cột mẫu, chữ cụ thể ⇒ xem trước được, xác nhận ghi thật; cờ mục trống tự gỡ", async () => {
    await seed(WITH_SECTION)
    expect(emptySections(WITH_SECTION)).toEqual(["custom:CS20"])
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [draft([table(["ID", "Target"], ["QT-01", "Search answers in 2 s at p95."])])] }))
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "Soạn nháp mục Quality Targets" }, {}, deps)
    expect(result.ok).toBe(true)
    const applied = await apply(PROJECT, USER, { base_version: 1, preview_id: result.preview_id }, {}, deps)
    expect(emptySections(applied.spine)).toEqual([])
  })

  it("bảng sai cột ⇒ model được gọi lại kèm lỗi; vẫn sai ⇒ từ chối, không cho xác nhận", async () => {
    await seed(WITH_SECTION)
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [draft([table(["Name", "Value"], ["QT-01", "ok"])])] }))
    const result = await preview(PROJECT, USER, { base_version: 1, instruction: "Soạn nháp mục Quality Targets" }, {}, deps)
    expect(result.ok).toBe(false)
    expect(result.preview_id).toBeUndefined()
    expect(result.violations[0].message).toContain("phải đúng các cột của mẫu (ID, Target)")
    const calls = vi.mocked(deps.changeExecutor).mock.calls
    expect(calls).toHaveLength(2)
    expect(String(calls[1][1].promptVariables?.previous_problems)).toContain("Quality Targets")
  })

  it("chữ soạn có từ mơ hồ ⇒ bị chặn như luật tầng 3; từ người dùng tự gõ trong lệnh thì giữ", async () => {
    await seed(WITH_SECTION)
    deps.changeExecutor = vi.fn(async () => aiResult({ ops: [draft([table(["ID", "Target"], ["QT-01", "The system is fast and user-friendly."])])] }))
    const rejected = await preview(PROJECT, USER, { base_version: 1, instruction: "Soạn nháp mục Quality Targets" }, {}, deps)
    expect(rejected.ok).toBe(false)
    expect(rejected.violations[0].message).toContain('"fast"')
    const dictated = await preview(PROJECT, USER, { base_version: 1, instruction: 'Soạn mục Quality Targets, dòng QT-01 ghi "fast and user-friendly"' }, {}, deps)
    expect(dictated.ok).toBe(true)
  })
})

describe("FLF-469: CR thêm / xoá cả chức năng ⇒ luật 3i / 3j của lô soạn gộp", () => {
  const newFunction = (screen = "S01") => ({
    op: "add",
    path: "functions[]",
    value: { id: "$newFn", name: "Change Delivery Address", screen_id: screen, feature_id: "F1", order: 90, trigger: "Click Change", description: "Changes the address.", normal: ["a"], abnormal: ["b"], validations: [] }
  })
  const uc02 = FIXTURE.use_cases.find((u) => u.id === "UC02")!
  type Vars = { function_add: boolean; function_removal: boolean; use_case_mode: string; projection: { use_case_context?: { use_cases: { id: string; function_ids: string[] }[] } } }

  it("structural add ⇒ prompt bật function_add kèm use_case_context có function_ids; chức năng không thuộc use case ⇒ gọi lại kèm lỗi 3i", async () => {
    await seed()
    const executor = vi
      .fn()
      .mockResolvedValueOnce(aiResult({ ops: [newFunction()] as ChangeInstructionOutput["ops"] }))
      .mockResolvedValueOnce(
        aiResult({ ops: [newFunction(), { op: "set", path: "use_cases[id=UC02].function_ids", value: [...uc02.function_ids, "$newFn"] }] as ChangeInstructionOutput["ops"] })
      )
    const drafted = await draftUseCaseOps(PROJECT, USER, FIXTURE, "Cho phép người mua đổi địa chỉ giao hàng", { changeExecutor: executor, documentLanguage: async () => null }, { structural: { intent: "add", collection: "functions" } })
    expect(executor).toHaveBeenCalledTimes(2)
    const first = executor.mock.calls[0][1].promptVariables as Vars
    expect(first.function_add).toBe(true)
    expect(first.function_removal).toBe(false)
    expect(first.use_case_mode).toBe("full")
    expect(first.projection.use_case_context?.use_cases.find((u) => u.id === "UC02")?.function_ids).toEqual(uc02.function_ids)
    expect((executor.mock.calls[1][1].promptVariables as { previous_problems: string }).previous_problems).toContain("rule 3i")
    expect(drafted.ops.some((o) => o.op === "set" && o.path === "use_cases[id=UC02].function_ids")).toBe(true)
  })

  it("structural remove ⇒ bật function_removal; use case hết chức năng ⇒ gọi lại kèm lỗi 3j, lô sau xoá use case", async () => {
    await seed()
    const executor = vi
      .fn()
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "remove", path: "functions[id=FN022]" }] as ChangeInstructionOutput["ops"] }))
      .mockResolvedValueOnce(aiResult({ ops: [{ op: "remove", path: "functions[id=FN022]" }, { op: "remove", path: "use_cases[id=UC24]" }] as ChangeInstructionOutput["ops"] }))
    const drafted = await draftUseCaseOps(PROJECT, USER, FIXTURE, "Bỏ chức năng Archive Project", { changeExecutor: executor, documentLanguage: async () => null }, { structural: { intent: "remove", collection: "functions" } })
    const first = executor.mock.calls[0][1].promptVariables as Vars
    expect(first.function_removal).toBe(true)
    expect(first.projection.use_case_context?.use_cases.length).toBe(FIXTURE.use_cases.length)
    expect((executor.mock.calls[1][1].promptVariables as { previous_problems: string }).previous_problems).toContain("rule 3j")
    expect(drafted.ops.map((o) => o.path)).toContain("use_cases[id=UC24]")
  })

  it("không truyền structural (chat trước baseline, lệnh không nhắc use case) ⇒ không bật 3i / 3j, không kèm use_case_context", async () => {
    await seed()
    const executor = vi.fn().mockResolvedValue(aiResult({ ops: [newFunction()] as ChangeInstructionOutput["ops"] }))
    await draftUseCaseOps(PROJECT, USER, FIXTURE, "Cho phép người mua đổi địa chỉ giao hàng", { changeExecutor: executor, documentLanguage: async () => null })
    const vars = executor.mock.calls[0][1].promptVariables as Vars
    expect(vars.function_add).toBe(false)
    expect(vars.function_removal).toBe(false)
    expect(vars.use_case_mode).toBe("none")
    expect(vars.projection.use_case_context).toBeUndefined()
  })
})

describe("FLF-473 (L1): ngữ cảnh lệnh sửa nhặt phần tử qua tên đã dịch", () => {
  const spine = (): Spine => {
    const s = structuredClone(FIXTURE)
    s.roles = [{ id: "R03", name: "Doctor", actor_id: s.actors[0]?.id ?? "A01" }] as Spine["roles"]
    s.functions = [
      { ...s.functions[0], id: "FN90", name: "Confirm visit", description: "The doctor reviews the booking.", normal: ["Doctor confirms the slot"] }
    ] as Spine["functions"]
    return s
  }
  const names = new Map([
    ["roles:R03", "Bác sĩ"],
    ["use_cases:UC-01", "Gửi nhắc lịch"]
  ])

  it("lệnh 'Đổi tên vai Bác sĩ thành Nha sĩ' ⇒ có vai R03 và chức năng nhắc doctor, kèm mục lục", () => {
    const p = buildChangeProjection(spine(), "Đổi tên vai Bác sĩ thành Nha sĩ trong toàn tài liệu", [], names)
    expect((p.roles as { id: string }[]).map((r) => r.id)).toContain("R03")
    expect((p.functions as { id: string }[]).map((f) => f.id)).toContain("FN90")
    expect(p.old_name_mentions).toMatchObject({ old_names: expect.arrayContaining(["Doctor"]) })
    expect((p.element_index as Record<string, { id: string; name_vi?: string }[]>).roles).toEqual([{ id: "R03", name: "Doctor", name_vi: "Bác sĩ" }])
  })

  it("gõ không dấu vẫn khớp tên đã dịch", () => {
    const p = buildChangeProjection(spine(), "doi ten vai bac si thanh Nha si", [], names)
    expect((p.roles as { id: string }[]).map((r) => r.id)).toContain("R03")
  })

  it("không khớp gì vẫn có mục lục kèm name_vi; khớp vẫn có mục lục", () => {
    const s = spine()
    const none = buildChangeProjection(s, "đổi ưu tiên Gửi nhắc lịch thành Must", [], new Map([["roles:R03", "Bác sĩ"]]))
    expect(none.element_index).toBeDefined()
    const hit = buildChangeProjection(s, "Đổi tên actor A01 thành Product Owner", [], names)
    expect(hit.actors).toBeDefined()
    expect(hit.element_index).toBeDefined()
  })

  it("không có bản dịch ⇒ như trước (không name_vi)", () => {
    const p = buildChangeProjection(spine(), "Đổi tên vai Doctor thành Dentist")
    expect((p.element_index as Record<string, Record<string, unknown>[]>).roles[0]).not.toHaveProperty("name_vi")
  })
})
