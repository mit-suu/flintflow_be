/**
 * ai-review.test.ts
 * FLF-449 việc 5, 6: S-9.2 Soát chất lượng (`quality`) và S-8.4 Rà nhất quán (`consistency`) bằng AI.
 * Model giả; repository, op-engine, meter, tài liệu mock trong bộ nhớ.
 */

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { beforeEach, describe, expect, it, vi } from "vitest"

const store = vi.hoisted(() => ({ record: null as null | Record<string, any>, transactions: [] as any[], changes: [] as any[] }))
const docs = vi.hoisted(() => ({ buildDocumentContext: vi.fn(async (_req?: unknown) => ({ contextText: "" })) }))
const meterMock = vi.hoisted(() => ({
  reserveCall: vi.fn(async () => "u1"),
  finalizeCall: vi.fn(async () => undefined),
  releaseCall: vi.fn(async () => undefined)
}))

vi.mock("../../spine/spine.repository.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../spine/spine.repository.js")>()
  return {
    ...actual,
    get: vi.fn(async () => (store.record ? structuredClone(store.record) : null)),
    listChanges: vi.fn(async () => structuredClone(store.changes))
  }
})
vi.mock("../../spine/op-engine.js", () => ({
  applyTransaction: vi.fn(async (_projectId: string, txn: { base_version: number; ops: any[]; step_id?: string; reason?: string }) => {
    store.transactions.push(txn)
    for (const op of txn.ops) {
      if (op.op === "add" && op.path === "flags[]") store.record!.flags.push(structuredClone(op.value))
      else if (op.op === "set") {
        const m = /^flags\[id=(\w+)\]\.(\w+)$/.exec(op.path)!
        store.record!.flags.find((f: any) => f.id === m[1])[m[2]] = op.value
      }
    }
    store.record!.spine_version += 1
    return { spine_version: store.record!.spine_version }
  })
}))
vi.mock("../meter.service.js", () => meterMock)
vi.mock("../../../shared/ai/document-context.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/ai/document-context.service.js")>()
  return { ...actual, buildDocumentContext: docs.buildDocumentContext }
})

import { env } from "../../../config/env.js"
import { createEmptySpine } from "../../spine/spine.repository.js"
import { spineSchema } from "../../spine/spine.schema.js"
import type { Flag, Spine } from "../../spine/spine.types.js"
import type { AiActionInput, AiActionResult } from "../../../shared/ai/ai-action.types.js"
import type { ReviewOutput } from "../../../shared/ai/response-parser.js"
import { AI_REVIEW_BATCH_CHARS, AI_REVIEW_BATCH_STRETCH, AI_REVIEW_CALL_BUDGET, AI_REVIEW_MAX_AMBIGUITY_PER_BATCH, buildReviewBatches, maxReviewBatches, estimateReviewBatches, humanizeReviewMessage, runAiReview, type AiReviewExecutor } from "./ai-review.js"

const PROJECT = "650000000000000000000099"
const USER = "650000000000000000000098"

type RawFlag = ReviewOutput["flags"][number]

const answer = (flags: RawFlag[]): AiActionResult<ReviewOutput> => ({
  success: true,
  data: { flags },
  rawText: "{}",
  actionType: "review" as never,
  provider: "mock",
  aiModel: "mock",
  tokensUsed: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  latencyMs: 1,
  logId: "log",
  cost: 2
})

const executorOf = (flags: RawFlag[] | ((input: AiActionInput) => RawFlag[])) =>
  vi.fn<AiReviewExecutor>(async (input) => answer(typeof flags === "function" ? flags(input) : flags))

/** Spine nhỏ: 2 yêu cầu có câu mâu thuẫn, quyết định, giả định, NFR nhắc dịch vụ không có ở giao diện ngoài. */
const smallSpine = (): Spine => {
  const spine = createEmptySpine({ name: "Booking" })
  spine.features = [{ id: "F1", name: "Booking", order: 0 }]
  spine.actors = [{ id: "A01", name: "Guest", kind: "human", description: "Books rooms." }]
  spine.functions = [
    {
      id: "FN12",
      screen_id: null,
      feature_id: "F1",
      order: 0,
      name: "Cancel Booking",
      trigger: "Guest clicks Cancel.",
      description: "Guest cancels a booking.",
      normal: ["System cancels the booking free of charge up to 24 hours before check-in."],
      abnormal: [],
      validations: [],
      business_rule_ids: ["BR03"],
      priority: null
    }
  ]
  spine.business_rules = [{ id: "BR03", tier: "high", statement: "Free cancellation up to 4 hours before check-in.", source_validation_ids: [] }]
  spine.nfrs = [{ id: "NFR1", category: "other", statement: "The system sends receipts through the email service and keeps nightly backups.", kind: "quantitative", priority: null } as never]
  spine.sections = [
    { id: "fixed:1", asset_version: "v" },
    { id: "feature:F1", asset_version: "v" },
    { id: "function:FN12", asset_version: "v" }
  ] as never
  spine.decisions = [
    { id: "D1", topic_key: "retention", question: "What happens to expired profiles?", answer: "Expired profiles are anonymised, not deleted.", step_id: "S-2", at: "2026-11-25T00:00:00.000Z", superseded_by: null },
    { id: "D2", topic_key: "old", question: "Old question?", answer: "Replaced answer.", step_id: "S-2", at: "2026-11-25T00:00:00.000Z", superseded_by: "D1" }
  ]
  spine.assumptions = [
    { id: "AS49", path: "project.form_factor", statement: "Customers use their phones.", rationale: "", origin_step_id: "S-1", status: "confirmed", confirmed_at: null },
    { id: "AS57", path: "project.form_factor", statement: "The product is used on desktop and tablet only.", rationale: "", origin_step_id: "S-1", status: "unconfirmed", confirmed_at: null },
    { id: "AS60", path: "project.form_factor", statement: "Rejected idea about kiosks.", rationale: "", origin_step_id: "S-1", status: "rejected", confirmed_at: null }
  ]
  return spine
}

const seed = (spine: Spine, version = 5): void => {
  store.record = { projectId: PROJECT, ...structuredClone(spine), spine_version: version }
  store.transactions = []
}

const flagOf = (over: Partial<Flag>): Flag => ({
  id: "FL001",
  level: "yellow",
  rule_id: "ai_review",
  lens: "requirement_conflict",
  section_id: "function:FN12",
  target_id: "FN12",
  message: "old",
  remediation_step: "S-9.2",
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

const conflict: RawFlag = {
  level: "yellow",
  rule_id: "requirement_conflict",
  section_id: "function:FN12",
  target_id: "FN12",
  quote: "Free cancellation up to 4 hours before check-in.",
  message: "Cancel Booking says 24 hours but the cancellation rule says 4 hours. Use one value."
}

const openFlags = () => (store.record!.flags as Flag[]).filter((f) => f.resolved_at === null && f.rule_id === "ai_review")

beforeEach(() => {
  store.record = null
  store.transactions = []
  store.changes = []
  meterMock.reserveCall.mockClear()
  meterMock.finalizeCall.mockClear()
  meterMock.releaseCall.mockClear()
  docs.buildDocumentContext.mockReset()
  docs.buildDocumentContext.mockResolvedValue({ contextText: "" })
  env.QUALITY_LENS_ENABLED = true
  env.CONSISTENCY_LLM_ENABLED = true
})

describe("runAiReview - S-9.2 quality", () => {
  it("(1) 3 cờ hợp lệ có quote thật ⇒ mở 3 cờ ai_review đúng lens, yellow, remediation S-9.2", async () => {
    seed(smallSpine())
    const exec = executorOf([
      conflict,
      { level: "yellow", rule_id: "ambiguity", section_id: "function:FN12", target_id: "FN12", quote: "Guest cancels a booking.", message: "Description is vague." },
      { level: "yellow", rule_id: "fr_nfr_conflict", section_id: "fixed:1", target_id: "NFR1", quote: "nightly backups", message: "Backups conflict." }
    ])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })

    expect(result.skipped).toBe(false)
    expect(result.opened).toHaveLength(3)
    const flags = openFlags()
    expect(flags.map((f) => f.lens).sort()).toEqual(["ambiguity", "fr_nfr_conflict", "requirement_conflict"])
    expect(flags.every((f) => f.level === "yellow" && f.remediation_step === "S-9.2" && f.rule_id === "ai_review")).toBe(true)
    expect(store.transactions).toHaveLength(1)
    expect(store.transactions[0]).toMatchObject({ step_id: "S-9.2", reason: "S-9.2 Soát chất lượng" })
    // mỗi lô hai lượt (mâu thuẫn + câu chữ), mỗi lượt reserve + finalize
    expect(meterMock.reserveCall).toHaveBeenCalledTimes(result.batches * 2)
    expect(meterMock.finalizeCall).toHaveBeenCalledTimes(result.batches * 2)
  })

  it("(2) lens ngoài profile ⇒ bỏ", async () => {
    seed(smallSpine())
    const exec = executorOf([
      { ...conflict, rule_id: "term_drift" },
      { ...conflict, rule_id: "semantic_duplicate" },
      { ...conflict, rule_id: "goal_not_covered" }
    ])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(result.opened).toEqual([])
    expect(openFlags()).toHaveLength(0)
    expect(store.transactions).toHaveLength(0)
  })

  it("(3) quote bịa ⇒ bỏ, dropped_unquoted đếm đúng; thiếu quote cũng bỏ", async () => {
    seed(smallSpine())
    const exec = executorOf([
      conflict,
      { ...conflict, section_id: "fixed:1", target_id: null, quote: "A sentence that is nowhere in the document", message: "Made up." },
      { ...conflict, section_id: "fixed:1", target_id: null, quote: undefined, message: "No quote." }
    ])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(result.opened).toHaveLength(1)
    expect(result.dropped_unquoted).toBe(2)
  })

  it("(4) target_id không tồn tại ⇒ null; section_id lạ ⇒ section của phần tử, không có thì fixed:1", async () => {
    seed(smallSpine())
    const exec = executorOf([
      { ...conflict, target_id: "FN999", section_id: "weird:x", message: "Unknown target and section." },
      { ...conflict, target_id: "FN12", section_id: "weird:y", quote: "Guest cancels a booking.", message: "Known target, odd section." }
    ])
    await runAiReview(PROJECT, USER, "quality", { executor: exec })
    const byMessage = (m: string) => openFlags().find((f) => f.message === m)!
    expect(byMessage("Unknown target and section.")).toMatchObject({ target_id: null, section_id: "fixed:1" })
    expect(byMessage("Known target, odd section.")).toMatchObject({ target_id: "FN12", section_id: "function:FN12" })
  })

  it("(5) chạy lại ⇒ cờ cũ chưa giữ bị đóng, cờ mới mở, không nhân đôi", async () => {
    seed(smallSpine())
    const exec = executorOf([conflict])
    const first = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    const second = await runAiReview(PROJECT, USER, "quality", { executor: exec })

    expect(second.closed).toEqual(first.opened)
    expect(second.opened).toHaveLength(1)
    expect(openFlags()).toHaveLength(1)
    expect((store.record!.flags as Flag[]).filter((f) => f.rule_id === "ai_review")).toHaveLength(2)
  })

  it("chạy lại: cờ cũ của chính bước (sẽ đóng) không vào open_flags, cờ đã giữ và cờ bước khác vẫn vào", async () => {
    const spine = smallSpine()
    spine.flags = [
      flagOf({ id: "FL001", message: "old finding of this step" }),
      flagOf({ id: "FL002", message: "kept finding", kept_reason: "Business owner confirmed 4 hours is correct for this property.", kept_by: USER, kept_at: "2026-11-25T00:00:00.000Z" }),
      flagOf({ id: "FL003", message: "finding of S-8.4", remediation_step: "S-8.4" })
    ]
    seed(spine)
    const exec = executorOf([])
    await runAiReview(PROJECT, USER, "quality", { executor: exec })

    const sent = (exec.mock.calls[0]![0].promptVariables as { open_flags: { message: string }[] }).open_flags.map((f) => f.message)
    expect(sent).not.toContain("old finding of this step")
    expect(sent).toContain("kept finding")
    expect(sent).toContain("finding of S-8.4")
  })

  it("(5) cờ đã Giữ nguyên + lý do vẫn mở; cờ mới trùng chỗ và lens không thêm; cờ waive không đụng", async () => {
    const spine = smallSpine()
    spine.flags = [
      flagOf({ id: "FL001", kept_reason: "Business owner confirmed 4 hours is correct for this property.", kept_by: USER, kept_at: "2026-11-25T00:00:00.000Z" }),
      flagOf({ id: "FL002", lens: "ambiguity", section_id: "fixed:1", target_id: null, waived_by_user: true, waive_reason: "Accepted by the product owner today.", waived_at_version: 5 }),
      flagOf({ id: "FL003", lens: "fr_nfr_conflict", section_id: "fixed:1", target_id: null, message: "stale one" })
    ]
    seed(spine)
    const exec = executorOf([
      conflict,
      { level: "yellow", rule_id: "ambiguity", section_id: "fixed:1", quote: "Booking", message: "Name vague." }
    ])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })

    const byId = (id: string) => (store.record!.flags as Flag[]).find((f) => f.id === id)!
    expect(byId("FL001").resolved_at, "cờ đã giữ vẫn mở").toBeNull()
    expect(byId("FL002").resolved_at, "cờ waive không đụng").toBeNull()
    expect(byId("FL002").waived_by_user).toBe(true)
    expect(byId("FL003").resolved_at, "cờ cũ chưa giữ bị đóng").not.toBeNull()
    expect(result.closed).toEqual(["FL003"])
    expect(result.opened, "cả hai cờ mới trùng chỗ + lens với cờ người đã quyết").toEqual([])
  })

  it("(6) env tắt ⇒ skipped, executor không được gọi", async () => {
    seed(smallSpine())
    env.QUALITY_LENS_ENABLED = false
    const exec = executorOf([conflict])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(result).toMatchObject({ skipped: true, opened: [], batches: 0 })
    expect(exec).not.toHaveBeenCalled()
    expect(meterMock.reserveCall).not.toHaveBeenCalled()
  })

  it("(8) quality truyền decisions còn hiệu lực, assumptions bỏ rejected, documents; consistency không truyền", async () => {
    seed(smallSpine())
    docs.buildDocumentContext.mockResolvedValue({ contextText: "[Doc] Minutes list 3 roles." })
    const exec = executorOf([])
    await runAiReview(PROJECT, USER, "quality", { executor: exec })
    const vars = exec.mock.calls[0][0].promptVariables!
    expect(exec.mock.calls[0][3]).toBe("review_conflicts")
    expect(exec.mock.calls[1][3]).toBe("review")
    expect(vars.rule_digest).toContain("Free cancellation up to 4 hours before check-in.")
    expect(exec.mock.calls[1][0].promptVariables!.rule_digest).toBeUndefined()
    expect(exec.mock.calls[1][0].promptVariables!.lenses).not.toContain("decision_conflict")
    expect(vars.decisions.map((d: { id: string }) => d.id)).toEqual(["D1"])
    expect(vars.assumptions.map((a: { id: string }) => a.id)).toEqual(["AS49", "AS57"])
    expect(vars.documents).toBe("[Doc] Minutes list 3 roles.")
    expect(vars.lenses).toContain("decision_conflict")
    expect(vars.lenses).not.toContain("semantic_duplicate")
    expect(vars.call_kind).toBe("review_conflicts")
    expect(vars.step_id).toBe("S-9.2")
    expect(vars.element_index.map((e: { id: string }) => e.id)).toContain("FN12")
    expect(docs.buildDocumentContext).toHaveBeenCalledWith({ projectId: PROJECT, actionType: "review" })

    docs.buildDocumentContext.mockClear()
    const exec2 = executorOf([])
    await runAiReview(PROJECT, USER, "consistency", { executor: exec2 })
    const vars2 = exec2.mock.calls[0][0].promptVariables!
    expect(vars2.decisions).toEqual([])
    expect(vars2.assumptions).toEqual([])
    expect(vars2.documents).toBe("")
    expect(vars2.call_kind).toBe("consistency_pass")
    expect(vars2.lenses).toContain("semantic_duplicate")
    expect(vars2.lenses).not.toContain("decision_conflict")
    expect(docs.buildDocumentContext).not.toHaveBeenCalled()
  })

  it("truyền ngôn ngữ trả lời xuống prompt", async () => {
    seed(smallSpine())
    const exec = executorOf([])
    await runAiReview(PROJECT, USER, "quality", { executor: exec, replyLanguage: "en" })
    expect(exec.mock.calls[0][0].replyLanguage).toBe("en")
  })

  it("(9) FAP 16c: quyết định ẩn danh hoá + quy tắc ghi tự xoá sau 4 năm ⇒ mở cờ decision_conflict", async () => {
    const spine = smallSpine()
    spine.business_rules.push({ id: "BR09", tier: "high", statement: "Profiles are deleted automatically after 4 years of inactivity.", source_validation_ids: [] })
    seed(spine)
    const exec = executorOf([
      {
        level: "yellow",
        rule_id: "decision_conflict",
        section_id: "fixed:1",
        target_id: "BR09",
        quote: "Profiles are deleted automatically after 4 years of inactivity.",
        message: "The rule on inactive profiles says they are deleted, but you decided expired profiles are anonymised, not deleted."
      }
    ])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(result.opened).toHaveLength(1)
    expect(openFlags()[0]).toMatchObject({ lens: "decision_conflict", target_id: "BR09" })
  })

  it("(11) FLF-413 #14: hai giả định trái nhau ⇒ mở cờ assumption_conflict (quote lấy từ statement)", async () => {
    seed(smallSpine())
    const exec = executorOf([
      {
        level: "yellow",
        rule_id: "assumption_conflict",
        section_id: "fixed:1",
        quote: "The product is used on desktop and tablet only.",
        message: "One assumption says desktop and tablet only, another says customers use their phones."
      }
    ])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(result.opened).toHaveLength(1)
    expect(openFlags()[0].lens).toBe("assumption_conflict")
  })

  it("source_conflict: quote lấy từ tài liệu tải lên", async () => {
    seed(smallSpine())
    docs.buildDocumentContext.mockResolvedValue({ contextText: "The minutes define three roles: Guest, Host and Auditor." })
    const exec = executorOf([
      { level: "yellow", rule_id: "source_conflict", section_id: "fixed:1", quote: "three roles: Guest, Host and Auditor", message: "Minutes list 3 roles, SRS lists 1 actor." }
    ])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(result.opened).toHaveLength(1)
  })
})

describe("runAiReview - S-8.4 consistency", () => {
  it("(10) FAP 16d: NFR nhắc dịch vụ email không có ở giao diện ngoài ⇒ cờ cross_section_gap, remediation S-8.4", async () => {
    seed(smallSpine())
    const exec = executorOf([
      {
        level: "yellow",
        rule_id: "cross_section_gap",
        section_id: "fixed:1",
        quote: "sends receipts through the email service",
        message: "The non-functional requirements mention an email service but the external interfaces do not list it."
      }
    ])
    const result = await runAiReview(PROJECT, USER, "consistency", { executor: exec })
    expect(result.opened).toHaveLength(1)
    expect(openFlags()[0]).toMatchObject({ lens: "cross_section_gap", remediation_step: "S-8.4" })
    expect(store.transactions[0]).toMatchObject({ step_id: "S-8.4", reason: "S-8.4 Rà nhất quán" })
  })

  it("cross_section_gap về con số được phép không có quote; có quote bịa thì bỏ; lens của S-9.2 không dùng được ở S-8.4", async () => {
    seed(smallSpine())
    const exec = executorOf([
      { level: "yellow", rule_id: "cross_section_gap", section_id: "fixed:1", message: "The text says seven feature groups but only 1 exists." },
      { level: "yellow", rule_id: "cross_section_gap", section_id: "fixed:1", quote: "not in the document at all", message: "Invented." },
      { ...conflict, rule_id: "requirement_conflict" }
    ])
    const result = await runAiReview(PROJECT, USER, "consistency", { executor: exec })
    expect(result.opened).toHaveLength(1)
    expect(result.dropped_unquoted).toBe(1)
  })

  it("chạy S-8.4 không đóng cờ ai_review của S-9.2", async () => {
    const spine = smallSpine()
    spine.flags = [flagOf({ id: "FL001" })]
    seed(spine)
    await runAiReview(PROJECT, USER, "consistency", { executor: executorOf([]) })
    expect((store.record!.flags as Flag[])[0].resolved_at).toBeNull()
  })

  it("term_drift: cờ mở với lens term_drift", async () => {
    seed(smallSpine())
    const exec = executorOf([
      { level: "yellow", rule_id: "term_drift", section_id: "function:FN12", target_id: "FN12", quote: "Guest cancels a booking.", message: "Name drift." }
    ])
    await runAiReview(PROJECT, USER, "consistency", { executor: exec })
    expect(openFlags()[0].lens).toBe("term_drift")
  })

  it("env CONSISTENCY_LLM_ENABLED tắt ⇒ skipped", async () => {
    seed(smallSpine())
    env.CONSISTENCY_LLM_ENABLED = false
    const exec = executorOf([])
    expect((await runAiReview(PROJECT, USER, "consistency", { executor: exec })).skipped).toBe(true)
    expect(exec).not.toHaveBeenCalled()
  })
})

describe("FLF-449 lỗi 4: ambiguity không chiếm chỗ lens mâu thuẫn", () => {
  const ambiguity = (n: number): RawFlag => ({
    level: "yellow",
    rule_id: "ambiguity",
    section_id: "function:FN12",
    target_id: "FN12",
    quote: "Expired profiles are anonymised, not deleted.", // nằm ở quyết định, có mặt ở mọi lô
    message: `Description is vague, case ${n}.`
  })
  const decisionConflict: RawFlag = {
    level: "yellow",
    rule_id: "decision_conflict",
    section_id: "function:FN12",
    target_id: "FN12",
    quote: "Expired profiles are anonymised, not deleted.",
    message: "Cancel Booking contradicts the decision on expired profiles."
  }

  it("(a) một lô: 8 ambiguity + 1 decision_conflict => mở 5 ambiguity + 1 decision_conflict", async () => {
    seed(smallSpine())
    const exec = executorOf([...Array.from({ length: 8 }, (_, i) => ambiguity(i)), decisionConflict])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(result.batches).toBe(1)
    const lenses = openFlags().map((f) => f.lens)
    expect(lenses.filter((l) => l === "ambiguity")).toHaveLength(AI_REVIEW_MAX_AMBIGUITY_PER_BATCH)
    expect(lenses.filter((l) => l === "decision_conflict")).toHaveLength(1)
    expect(lenses).toHaveLength(6)
  })

  it("(b) hai lô, mỗi lô 6 ambiguity => tổng 10", async () => {
    const spine = smallSpine()
    spine.features.push({ id: "F2", name: "Payment", order: 1 })
    spine.functions.push({
      id: "FN13", screen_id: null, feature_id: "F2", order: 0, name: "Pay", trigger: "t", description: "y".repeat(25_000),
      normal: [], abnormal: [], validations: [], business_rule_ids: [], priority: null
    } as never)
    seed(spine)
    let call = 0
    const exec = executorOf(() => {
      const base = call * 10
      call += 1
      return Array.from({ length: 6 }, (_, i) => ambiguity(base + i))
    })
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(result.batches).toBeGreaterThanOrEqual(2)
    expect(exec).toHaveBeenCalledTimes(result.batches * 2)
    expect(openFlags().filter((f) => f.lens === "ambiguity")).toHaveLength(AI_REVIEW_MAX_AMBIGUITY_PER_BATCH * result.batches)
  })

  it("(c) danh sách lens trong prompt bắt đầu bằng decision_conflict, ambiguity đứng cuối", async () => {
    seed(smallSpine())
    const exec = executorOf([])
    await runAiReview(PROJECT, USER, "quality", { executor: exec })
    const conflictLines = String(exec.mock.calls[0][0].promptVariables!.lenses).split("\n")
    const wordingLines = String(exec.mock.calls[1][0].promptVariables!.lenses).split("\n")
    expect(conflictLines[0].startsWith("decision_conflict")).toBe(true)
    expect(wordingLines[wordingLines.length - 1].startsWith("ambiguity")).toBe(true)
  })
})

describe("buildReviewBatches (hàm thuần)", () => {
  const __dirname = path.dirname(fileURLToPath(import.meta.url))
  const big = spineSchema.parse(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../../fixtures/spine-fixture-19-screens.json"), "utf8")))

  it("(7) fixture 19 màn ⇒ nhiều lô, ≤ trần, mọi function có mặt, mỗi lô hai lần gọi model", async () => {
    const batches = buildReviewBatches(big, "quality")
    expect(batches.length).toBeGreaterThan(1)
    // 2 lượt gọi / lô ⇒ tối đa 3 lô = 6 lượt, chừa 2 lượt trong trần 8 cho cổng
    expect(maxReviewBatches("quality")).toBe(3)
    expect(maxReviewBatches("consistency")).toBe(6)
    expect(batches.length * 2).toBeLessThanOrEqual(AI_REVIEW_CALL_BUDGET)
    const text = batches.map((b) => JSON.stringify(b.projection))
    for (const fn of big.functions) expect(text.filter((t) => t.includes(`"id":"${fn.id}"`)).length, fn.id).toBeGreaterThanOrEqual(1)
    for (const f of big.features) expect(batches.filter((b) => f.id && b.section_ids.includes(`feature:${f.id}`))).toHaveLength(1)
    expect(Object.keys(batches[0].projection)).toContain("common")
    expect(estimateReviewBatches(big, "quality")).toBe(batches.length)

    store.record = { projectId: PROJECT, ...structuredClone(big), spine_version: 3 }
    store.transactions = []
    const exec = executorOf([])
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(exec).toHaveBeenCalledTimes(batches.length * 2)
    expect(result.batches).toBe(batches.length)
  })

  it("quá số lô mong muốn ⇒ gói lại với trần nới, không dồn đuôi vào một lô, không lô nào vượt trần nới, không bỏ khối nào", () => {
    const spine = createEmptySpine({ name: "Huge" })
    const filler = "x".repeat(23_000)
    spine.features = Array.from({ length: 15 }, (_, i) => ({ id: `F${i + 1}`, name: `Feature ${i + 1}`, order: i }))
    spine.functions = spine.features.map(
      (f, i) =>
        ({ id: `FN${i + 1}`, screen_id: null, feature_id: f.id, order: 0, name: `Fn ${i + 1}`, trigger: "t", description: filler, normal: [], abnormal: [], validations: [], business_rule_ids: [], priority: null }) as never
    )
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const batches = buildReviewBatches(spine, "consistency")
    expect(batches.length).toBeGreaterThan(maxReviewBatches("consistency"))
    for (const b of batches) expect(JSON.stringify(b.projection).length).toBeLessThanOrEqual(AI_REVIEW_BATCH_CHARS * AI_REVIEW_BATCH_STRETCH + 200)
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
    const keys = batches.flatMap((b) => Object.keys(b.projection))
    expect(keys).toEqual(["common", ...spine.features.map((f) => `feature:${f.id}`)])
  })

  it("FLF-449 (M1): khối chung có system_name; giao tiếp ngoài lấy từ NFR giao tiếp + actor không phải người, không từ nút triển khai", () => {
    const spine = createEmptySpine({ name: "Nha Khoa Sao Mai E2E" })
    spine.project.system_name = "Sao Mai Dental Booking"
    spine.actors = [
      { id: "A01", name: "Patient", kind: "human", description: "d" },
      { id: "A02", name: "SMS Gateway", kind: "system", description: "d" }
    ] as never
    spine.nfrs = [{ id: "N01", category: "interface", statement: "Sends SMS through a gateway.", kind: "descriptive", priority: null }] as never
    spine.deployment_nodes = []
    const common = buildReviewBatches(spine, "consistency")[0].projection.common as Record<string, unknown>
    expect(common.project).toMatchObject({ name: "Nha Khoa Sao Mai E2E", system_name: "Sao Mai Dental Booking" })
    expect(common.external_interfaces).toMatchObject({
      interface_requirements: [{ id: "N01" }],
      external_actors: [{ id: "A02", name: "SMS Gateway" }]
    })
    expect(common).not.toHaveProperty("deployment_nodes")
  })

  it("Spine rỗng ⇒ đúng một lô (khối chung)", () => {
    expect(buildReviewBatches(createEmptySpine({ name: "P" }), "quality")).toHaveLength(1)
    expect(estimateReviewBatches(createEmptySpine({ name: "P" }), "consistency")).toBe(1)
  })
})

describe("humanizeReviewMessage", () => {
  it("vi: tên trường và mã con thành chữ thường / mã cha", () => {
    const out = humanizeReviewMessage("`function_ids` chỉ có 1 mục; waiver hết hạn khi spine_version đổi; xem FN006-V2.", "vi")
    expect(out).toContain("danh sách chức năng")
    expect(out).toContain("phiên bản tài liệu")
    expect(out).toContain("FN006")
    expect(out).not.toMatch(/function_ids|spine_version|FN006-V2|`/)
  })

  it("en: dùng từ điển tiếng Anh", () => {
    const out = humanizeReviewMessage("function_ids is short and spine_version changed at FN029-V1", "en")
    expect(out).toBe("function list is short and document version changed at FN029")
  })

  it("token lạ giữ nguyên, có cảnh báo", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    expect(humanizeReviewMessage("trường foo_bar sai", "vi")).toBe("trường foo_bar sai")
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it("cờ ghi ra đã được làm sạch, cờ có token lạ vẫn mở", async () => {
    seed(smallSpine())
    const exec = executorOf([
      { ...conflict, message: "Cancel Booking: function_ids và spine_version lệch ở FN006-V2." },
      { ...conflict, message: "Cancel Booking có trường foo_bar lạ.", target_id: null, section_id: "fixed:1", quote: "Guest cancels a booking." }
    ])
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    await runAiReview(PROJECT, USER, "quality", { executor: exec })
    warn.mockRestore()
    const msgs = openFlags().map((f) => f.message)
    expect(msgs.some((m) => m.includes("danh sách chức năng") && m.includes("phiên bản tài liệu") && !m.includes("FN006"))).toBe(true)
    expect(msgs.some((m) => m.includes("foo_bar"))).toBe(true)
  })
})

describe("cờ đỏ do AI cho mâu thuẫn nghiệp vụ", () => {
  const QUOTE = "System cancels the booking free of charge up to 24 hours before check-in."
  const COUNTER = "Free cancellation up to 4 hours before check-in."
  const redConflict: RawFlag = { ...conflict, level: "red", quote: QUOTE, counter_quote: COUNTER }
  /** Chỉ lần gọi mâu thuẫn trả cờ; lần gọi câu chữ im. */
  const conflictOnly = (flags: RawFlag[]) => vi.fn<AiReviewExecutor>(async (_input, _p, _u, actionType) => answer(actionType === "review_conflicts" ? flags : []))
  const change = (seq: number, path: string, value: unknown = null) => ({ projectId: PROJECT, seq, txn: `t${seq}`, op: "set", path, before: null, value, reason: "", at: "2026-12-04T00:00:00.000Z", by: USER, step_id: null })

  it("đủ hai câu trích khớp nguồn (phía kia ở bản luật) ⇒ mở cờ đỏ", async () => {
    seed(smallSpine())
    const result = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict]) })
    expect(result.opened_red).toHaveLength(1)
    expect(openFlags()[0]).toMatchObject({ level: "red", lens: "requirement_conflict", target_id: "FN12", quotes: [QUOTE, COUNTER] })
  })

  it("phía kia là dòng quyền do code ghép trong bản luật ⇒ vẫn kiểm được, mở cờ đỏ", async () => {
    const spine = smallSpine()
    spine.roles = [{ id: "R1", name: "Guest", actor_id: "A01" } as never]
    spine.screens = [{ id: "S1", name: "Booking List", feature_id: "F1", description: "", tabs: [] } as never]
    spine.permissions = [{ screen_id: "S1", role_id: "R1", action: "delete" } as never]
    seed(spine)
    const PERMISSION = "role Guest => screen Booking List => delete"
    const result = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([{ ...redConflict, counter_quote: PERMISSION }]) })
    expect(result.opened_red).toHaveLength(1)
    expect(openFlags()[0]!.quotes).toEqual([QUOTE, PERMISSION])
  })

  it("thiếu phía kia, phía kia bịa, hai câu như nhau, câu quá ngắn, hay lens bảo mật ⇒ hạ vàng", async () => {
    seed(smallSpine())
    const exec = conflictOnly([
      { ...redConflict, counter_quote: undefined, message: "no counter" },
      { ...redConflict, rule_id: "fr_nfr_conflict", counter_quote: "Refunds are paid within 30 days of cancelling.", message: "made-up counter" },
      { ...redConflict, rule_id: "decision_conflict", counter_quote: QUOTE, message: "same sides" },
      { ...redConflict, rule_id: "assumption_conflict", counter_quote: "Booking", message: "too short" },
      { ...redConflict, rule_id: "security_risk", message: "security" }
    ])
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const result = await runAiReview(PROJECT, USER, "quality", { executor: exec })
    warn.mockRestore()
    expect(result.opened_red).toEqual([])
    expect(openFlags().every((f) => f.level === "yellow")).toBe(true)
    expect(openFlags()).toHaveLength(5)
    expect(result.downgraded_red).toBe(4)
  })

  it("lần gọi câu chữ báo đỏ ⇒ vẫn vàng (lens không phải mâu thuẫn)", async () => {
    seed(smallSpine())
    const exec = vi.fn<AiReviewExecutor>(async (_i, _p, _u, actionType) =>
      answer(actionType === "review" ? [{ level: "red", rule_id: "ambiguity", section_id: "function:FN12", target_id: "FN12", quote: QUOTE, counter_quote: COUNTER, message: "vague" }] : [])
    )
    await runAiReview(PROJECT, USER, "quality", { executor: exec })
    expect(openFlags()).toHaveLength(1)
    expect(openFlags()[0]!.level).toBe("yellow")
  })

  it("chạy lại, model báo lại ⇒ giữ id, cập nhật câu chữ, không mở thêm (kể cả model đổi lens)", async () => {
    seed(smallSpine())
    const first = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict]) })
    const second = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([{ ...redConflict, rule_id: "decision_conflict", message: "reworded" }]) })
    expect(second.kept_open).toEqual(first.opened)
    expect(second.opened).toEqual([])
    expect(openFlags()).toHaveLength(1)
    expect(openFlags()[0]).toMatchObject({ id: first.opened[0], message: "reworded", level: "red" })
  })

  it("chạy lại, model im, không ai sửa gì ⇒ cờ đỏ vẫn mở (chạy lại không gỡ được chặn)", async () => {
    seed(smallSpine())
    const first = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict]) })
    // sửa chỗ khác của cùng chức năng (không đụng câu trích) cũng không đóng
    store.record!.functions[0].description = "Guest cancels a booking from the list."
    store.changes = [change(10, "flags[]", { id: first.opened[0] }), change(11, "functions[id=FN12].description", "x")]
    const second = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([]) })
    expect(second.closed).toEqual([])
    expect(openFlags()).toHaveLength(1)
  })

  it("một phía đã sửa (câu trích không còn), model không báo lại ⇒ đóng", async () => {
    seed(smallSpine())
    const first = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict]) })
    store.record!.business_rules[0].statement = "Free cancellation up to 24 hours before check-in."
    const second = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([]) })
    expect(second.closed).toEqual(first.opened)
    expect(openFlags()).toHaveLength(0)
  })

  it("lượt 2 báo lại đúng câu cũ sau khi sửa chỗ khác, lượt 3 im ⇒ cờ vẫn mở (không dựa vào mốc change)", async () => {
    seed(smallSpine())
    const first = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict]) })
    store.record!.functions[0].trigger = "Guest presses Cancel."
    store.changes = [change(10, "flags[]", { id: first.opened[0] }), change(11, "functions[id=FN12].trigger", "x")]
    await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict]) })
    const third = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([]) })
    expect(third.closed).toEqual([])
    expect(openFlags().map((f) => f.id)).toEqual(first.opened)
  })

  it("ứng viên vàng trùng một phía của cờ đỏ chưa giữ ⇒ không làm mới, không mở cờ trùng", async () => {
    seed(smallSpine())
    const first = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict]) })
    const second = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([{ ...redConflict, counter_quote: undefined, message: "only one side" }]) })
    expect(second.kept_open).toEqual([])
    expect(second.opened).toEqual([])
    expect(openFlags()).toHaveLength(1)
    expect(openFlags()[0]).toMatchObject({ id: first.opened[0], level: "red" })
  })

  it("cờ đỏ đã giữ không nuốt mâu thuẫn khác ở cùng chỗ (câu trích khác) ⇒ mở cờ đỏ mới", async () => {
    const spine = smallSpine()
    spine.flags = [
      flagOf({ id: "FL001", level: "red", quotes: [QUOTE, COUNTER], kept_reason: "The 24 hours applies to peak season only, agreed with the owner.", kept_by: USER, kept_at: "2026-12-01T00:00:00.000Z" })
    ]
    seed(spine)
    const other: RawFlag = { ...redConflict, quote: "Guest cancels a booking.", counter_quote: "Expired profiles are anonymised, not deleted.", message: "another conflict" }
    const result = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict, other]) })
    expect(result.opened_red).toHaveLength(1)
    expect(openFlags().find((f) => f.id === result.opened_red[0])!.message).toBe("another conflict")
    expect(openFlags().find((f) => f.id === "FL001")!.message).toBe("old")
  })

  it("cờ đỏ đã giữ nguyên ⇒ không đóng, không mở bản mới cùng chỗ; cờ vàng đã giữ cùng chỗ không chặn cờ đỏ mới", async () => {
    const spine = smallSpine()
    spine.flags = [
      flagOf({ id: "FL001", level: "red", kept_reason: "The 24 hours applies to peak season only, agreed with the owner.", kept_by: USER, kept_at: "2026-12-01T00:00:00.000Z" })
    ]
    seed(spine)
    const r1 = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([]) })
    expect(r1.closed).toEqual([])
    const r2 = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict]) })
    expect(r2.opened).toEqual([])

    const spine2 = smallSpine()
    spine2.flags = [flagOf({ id: "FL001", level: "yellow", kept_reason: "Wording confirmed by the owner last week.", kept_by: USER, kept_at: "2026-12-01T00:00:00.000Z" })]
    seed(spine2)
    const r3 = await runAiReview(PROJECT, USER, "quality", { executor: conflictOnly([redConflict]) })
    expect(r3.opened_red).toHaveLength(1)
  })

  it("cờ đỏ chưa giữ không vào open_flags (model phải được nhìn lại), cờ đỏ đã giữ thì vào", async () => {
    const spine = smallSpine()
    spine.flags = [
      flagOf({ id: "FL001", level: "red", message: "unkept red" }),
      flagOf({ id: "FL002", level: "red", lens: "fr_nfr_conflict", target_id: "NFR1", section_id: "fixed:1", message: "kept red", kept_reason: "Accepted by the owner for this release.", kept_by: USER, kept_at: "2026-12-01T00:00:00.000Z" })
    ]
    seed(spine)
    const exec = conflictOnly([])
    await runAiReview(PROJECT, USER, "quality", { executor: exec })
    const sent = (exec.mock.calls[0]![0].promptVariables as { open_flags: { message: string }[] }).open_flags.map((f) => f.message)
    expect(sent).not.toContain("unkept red")
    expect(sent).toContain("kept red")
  })

  it("câu hỏi mở và bản luật chỉ vào lần gọi mâu thuẫn", async () => {
    const spine = smallSpine()
    spine.other_requirements = [{ id: "OR1", kind: "open_question", statement: "Should expired profiles be deleted?" } as never]
    seed(spine)
    const exec = conflictOnly([])
    await runAiReview(PROJECT, USER, "quality", { executor: exec })
    const conflictCall = exec.mock.calls.find((c) => c[3] === "review_conflicts")![0].promptVariables!
    expect(conflictCall.open_questions).toEqual([{ id: "OR1", statement: "Should expired profiles be deleted?" }])
    expect(conflictCall.rule_digest).toContain("[Business rule BR03]")
  })
})
