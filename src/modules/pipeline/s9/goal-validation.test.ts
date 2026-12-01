import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Flag, Spine, SpineRecord } from "../../spine/spine.types.js"
import type { Op } from "../../spine/op.types.js"
import type { AiActionResult } from "../../../shared/ai/ai-action.types.js"
import type { ReviewOutput } from "../../../shared/ai/response-parser.js"
import { createEmptySpine } from "../../spine/spine.repository.js"

const state: { record: SpineRecord | null; ops: Op[] } = { record: null, ops: [] }

vi.mock("../../spine/spine.repository.js", async (orig) => ({
  ...(await orig<typeof import("../../spine/spine.repository.js")>()),
  get: vi.fn(async () => state.record)
}))
vi.mock("../../spine/op-engine.js", () => ({
  applyTransaction: vi.fn(async (_projectId: string, txn: { ops: Op[] }) => {
    state.ops = txn.ops
    return { spine_version: (state.record?.spine_version ?? 0) + 1 }
  })
}))

const { validateGoals, goalsWithoutKpi, GOAL_NO_KPI, FEATURE_NO_GOAL, DOMAIN_GAP, GOAL_NOT_COVERED } = await import("./goal-validation.js")

const flagsAdded = (): Flag[] => state.ops.filter((o) => o.op === "add").map((o) => o.value as Flag)

const respond = (flags: ReviewOutput["flags"], seen: { vars?: Record<string, unknown> } = {}) =>
  vi.fn(async (input: { promptVariables?: Record<string, unknown> }): Promise<AiActionResult<ReviewOutput>> => {
    seen.vars = input.promptVariables
    return { success: true, data: { flags }, rawText: "{}", actionType: "review" as never, provider: "mock", aiModel: "mock", tokensUsed: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, latencyMs: 1, logId: "x", cost: 1 }
  })

const seed = (project: Partial<Spine["project"]>, extra: Partial<Spine> = {}): void => {
  const empty = createEmptySpine()
  state.record = {
    ...empty,
    projectId: "p1",
    project: { ...empty.project, ...project },
    functions: [{ ...({} as Spine["functions"][number]), id: "FN01", name: "Export PDF report" } as Spine["functions"][number]],
    ...extra
  } as SpineRecord
  state.ops = []
}

describe("FLF-509 S-9.3 phân tích kiểu BA", () => {
  beforeEach(() => {
    state.record = null
    state.ops = []
  })

  it("goalsWithoutKpi so đúng chữ mục tiêu", () => {
    expect(goalsWithoutKpi({ goals: ["A", "B", " "], goal_kpis: [{ goal: "A", statement: "x", source: "ai" }] })).toEqual(["B"])
    expect(goalsWithoutKpi({ goals: ["A"], goal_kpis: undefined })).toEqual(["A"])
  })

  it("cờ AI giữ đúng luật / target; thiếu KPI chỉ nhận cho mục tiêu chưa có goal_kpis, mỗi mục tiêu một cờ", async () => {
    seed({ goals: ["Reduce support calls", "Faster checkout"], goal_kpis: [{ goal: "Faster checkout", statement: "Checkout under 2 min", source: "user" }] })
    const seen: { vars?: Record<string, unknown> } = {}
    await validateGoals("p1", "u1", {
      executor: respond(
        [
          { level: "yellow", rule_id: "feature_no_goal", section_id: "function:FN01", target_id: "FN01", message: "Chức năng \"Export PDF report\" không phục vụ mục tiêu nào. Đề xuất: bớt …" },
          { level: "yellow", rule_id: "goal_coverage", section_id: "fixed:1", message: "Mục tiêu \"Faster checkout\" chưa có chức năng nào." },
          { level: "yellow", rule_id: "goal_no_kpi", section_id: "fixed:1", message: "Mục tiêu \"Reduce support calls\" chưa có số đo. Đề xuất: …" },
          { level: "yellow", rule_id: "goal_no_kpi", section_id: "fixed:1", message: "Lặp: \"Reduce support calls\" vẫn chưa có số." },
          { level: "yellow", rule_id: "goal_no_kpi", section_id: "fixed:1", message: "Bỏ: \"Faster checkout\" đã có KPI rồi." },
          { level: "red", rule_id: "goal_coverage", section_id: "fixed:1", message: "bỏ: cờ đỏ" }
        ],
        seen
      )
    })
    const added = flagsAdded()
    expect(added.map((f) => f.rule_id).sort()).toEqual([FEATURE_NO_GOAL, GOAL_NOT_COVERED, GOAL_NO_KPI].sort())
    expect(added.every((f) => f.level === "yellow")).toBe(true)
    expect(added.find((f) => f.rule_id === GOAL_NO_KPI)!.message).toContain("Reduce support calls")
    expect(added.find((f) => f.rule_id === FEATURE_NO_GOAL)).toMatchObject({ target_id: "FN01" })
    // Chỗ hở 2: Code không tự báo; AI chỉ được xét mục tiêu chưa có KPI
    expect((seen.vars?.projection as Record<string, unknown>).goals_without_kpi).toEqual(["Reduce support calls"])
    expect(String(seen.vars?.lenses)).toContain("goal_no_kpi")
  })

  it("chỗ hở 2: mọi mục tiêu đã có KPI ⇒ không có lens thiếu KPI; AI im lặng ⇒ không cờ nào (dự án import ghi số trong câu)", async () => {
    seed({ goals: ["Cut no-shows from 20% to 8% within 6 months"] })
    const seen: { vars?: Record<string, unknown> } = {}
    await validateGoals("p1", "u1", { executor: respond([], seen) })
    expect(flagsAdded()).toEqual([])
    expect(String(seen.vars?.lenses)).toContain("goal_no_kpi")
    seed({ goals: ["G"], goal_kpis: [{ goal: "G", statement: "s", source: "user" }] })
    await validateGoals("p1", "u1", { executor: respond([], seen) })
    expect(String(seen.vars?.lenses)).not.toContain("goal_no_kpi")
  })

  it("không có checklist domain khớp ⇒ bỏ cờ domain_gap và prompt nói rõ không áp lens đó", async () => {
    seed({ goals: ["G"], goal_kpis: [{ goal: "G", statement: "s", source: "ai" }], domain: "Requirements engineering" })
    const seen: { vars?: Record<string, unknown> } = {}
    await validateGoals("p1", "u1", { executor: respond([{ level: "yellow", rule_id: "domain_gap", section_id: "fixed:1", message: "Thiếu Huỷ đơn" }], seen) })
    expect(flagsAdded()).toEqual([])
    expect(String(seen.vars?.lenses)).not.toContain("domain_gap")
  })

  it("có checklist domain khớp ⇒ lens domain_gap chạy, kể cả khi dự án chưa có mục tiêu", async () => {
    seed({ goals: [], domain: "Thương mại điện tử" })
    const seen: { vars?: Record<string, unknown> } = {}
    await validateGoals("p1", "u1", {
      executor: respond(
        [
          { level: "yellow", rule_id: "domain_gap", section_id: "fixed:1", message: "Có Đặt hàng nhưng thiếu Huỷ đơn." },
          { level: "yellow", rule_id: "feature_no_goal", section_id: "fixed:1", message: "bỏ: không có mục tiêu thì không xét" }
        ],
        seen
      )
    })
    expect(flagsAdded().map((f) => f.rule_id)).toEqual([DOMAIN_GAP])
    expect(String(seen.vars?.domain_checklist)).toContain("Cancel order")
    expect(String(seen.vars?.lenses)).not.toContain("feature_no_goal")
  })

  it("chạy lại khi mục tiêu đã có KPI ⇒ đóng cờ goal_no_kpi cũ; không mục tiêu, không checklist ⇒ bỏ qua", async () => {
    const old: Flag = {
      id: "FL001", level: "yellow", rule_id: GOAL_NO_KPI, section_id: "fixed:1", target_id: null,
      message: "Mục tiêu \"G\" chưa có chỉ số đo được (KPI). Đề xuất: thêm 1–2 chỉ số có đích và mốc thời gian cho mục tiêu này, vd \"… giảm …% sau … tháng\".",
      remediation_step: "S-9.3", opened_at_version: 1, resolved_at: null, waived_by_user: false, waive_reason: null, waived_at_version: null, kept_reason: null, kept_by: null, kept_at: null
    }
    seed({ goals: ["G"], goal_kpis: [{ goal: "G", statement: "s", source: "user" }] }, { flags: [old] })
    await validateGoals("p1", "u1", { executor: respond([]) })
    expect(state.ops).toMatchObject([{ op: "set", path: "flags[id=FL001].resolved_at" }])

    seed({ goals: [] })
    const exec = respond([])
    expect((await validateGoals("p1", "u1", { executor: exec })).skipped).toBe(true)
    expect(exec).not.toHaveBeenCalled()
  })
})
