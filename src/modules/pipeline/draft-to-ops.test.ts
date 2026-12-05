import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect, vi } from "vitest"

vi.mock("../../shared/ai/ai-action.service.js", () => ({ executeAiAction: vi.fn() }))
vi.mock("../spine/spine.repository.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../spine/spine.repository.js")>()
  return { ...actual, get: vi.fn(), applyAndSave: vi.fn(), saveWithVersion: vi.fn() }
})

import { spineSchema } from "../spine/spine.schema.js"
import type { Spine } from "../spine/spine.types.js"
import { applyAndSave, get, saveWithVersion } from "../spine/spine.repository.js"
import { planTransaction } from "../spine/op-engine.js"
import { AiActionError, type AiActionResult } from "../../shared/ai/ai-action.types.js"
import type { OpTransaction } from "../../shared/ai/response-parser.js"
import { projectStep, type StepContext } from "./context-projection.js"
import { DraftRejectedError, contentGuidance, draftOps, type DraftExecutor } from "./draft-to-ops.js"
import { getSkill } from "../../shared/ai/prompt-registry.service.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(__dirname, "../../../fixtures")
const readJson = (...s: string[]): unknown => JSON.parse(fs.readFileSync(path.join(FIXTURES, ...s), "utf8"))
const FIXTURE: Spine = spineSchema.parse(readJson("spine-fixture-19-screens.json"))

interface OpCase {
  name: string
  step_id: string
  spine_before_overrides?: Record<string, unknown>
  expected_ops: OpTransaction["ops"]
  must_reject?: string
}

const baseOf = (c: OpCase): Spine => {
  const spine = structuredClone(FIXTURE)
  for (const [dotted, value] of Object.entries(c.spine_before_overrides ?? {})) {
    const keys = dotted.split(".")
    let node = spine as unknown as Record<string, unknown>
    for (const k of keys.slice(0, -1)) node = node[k] as Record<string, unknown>
    node[keys[keys.length - 1]] = value
  }
  return spine
}

const ctxFor = (spine: Spine, stepId: string): StepContext => ({
  ...projectStep(spine, stepId),
  documents: "",
  documentTokens: 0,
  transcriptTail: "User: answer",
  contextTokens: 123
})

const reply = (ops: unknown[], extra: Partial<OpTransaction> = {}): AiActionResult<OpTransaction> => ({
  success: true,
  data: { ops: ops as OpTransaction["ops"], ...extra },
  rawText: "{}",
  actionType: "draft" as never,
  provider: "mock",
  aiModel: "mock",
  tokensUsed: { promptTokens: 1000, completionTokens: 200, totalTokens: 1200 },
  latencyMs: 1,
  logId: "log-1",
  cost: 2
})

/**
 * FLF-177 WP-2 (BUG-02): ca op sửa phần tử step KHÔNG thấy trong projection nay bị chặn sớm bằng
 * `op_out_of_scope` — case-10 ở S-4.4 (chỉ đọc function không thuộc màn) sửa FN001 của màn S01. Bất biến 6
 * vẫn được kiểm ở step thấy FN001 (ca riêng bên dưới).
 */
const SCOPE_REJECTS: Readonly<Record<string, string>> = { "case-10.json": "op_out_of_scope" }

describe("draftOps × 10 ca op T02 (mock provider trả expected_ops)", () => {
  for (let i = 1; i <= 10; i++) {
    const file = `case-${String(i).padStart(2, "0")}.json`
    const opCase = readJson("op-cases", file) as OpCase

    it(`${file} - ${opCase.name}`, async () => {
      const spine = baseOf(opCase)
      // Fixture T02 ghi id template (`S-5.1`); step registry đòi id vòng đầy đủ `S-5.1@<màn>`
      const stepId = opCase.step_id.startsWith("S-5.") && !opCase.step_id.includes("@") ? `${opCase.step_id}@${spine.progress.screen_cursor ?? "nonscreen"}` : opCase.step_id
      const executor = vi.fn<DraftExecutor>(async () => reply(opCase.expected_ops))
      const run = draftOps("p", stepId, ctxFor(spine, stepId), { userId: "u", spine, executor })

      if (opCase.must_reject) {
        const err = await run.then(
          () => null,
          (e: unknown) => e
        )
        expect(err).toBeInstanceOf(DraftRejectedError)
        const rejected = err as DraftRejectedError
        expect(rejected).toMatchObject({ statusCode: 422, code: "NEEDS_USER_INPUT" })
        // FLF-247: câu cho user không mang text op/Zod; lỗi thô ở `errors` và `meta.errors`
        expect(rejected.message).toBe("AI chưa tạo được nội dung hợp lệ sau 3 lần thử. Bạn có thể chạy lại, hoặc nói rõ hơn yêu cầu ở ô chat.")
        expect(rejected.meta).toMatchObject({ attempts: 3, errors: rejected.errors.slice(0, 10) })
        expect(rejected.errors.map((e) => e.rule)).toContain(SCOPE_REJECTS[file] ?? opCase.must_reject)
        expect(executor).toHaveBeenCalledTimes(3)
        return
      }

      const result = await run
      expect(result.attempts).toHaveLength(1)
      expect(result.txn).toMatchObject({ base_version: spine.spine_version, step_id: stepId, by: "u" })
      expect(() => planTransaction(spine, result.txn!, { startSeq: 1 })).not.toThrow()
      expect(result.usage).toEqual([{ attempt: 1, call_kind: "draft", tokens_in: 1000, tokens_out: 200, cost: 2, logId: "log-1" }])
    })
  }
})

describe("draftOps - luật phạm vi (BUG-02)", () => {
  it("bất biến 6 vẫn chặn khi step thấy function (case-10 chạy ở S-4.1)", async () => {
    const spine = structuredClone(FIXTURE)
    const opCase = readJson("op-cases", "case-10.json") as OpCase
    const executor = vi.fn<DraftExecutor>(async () => reply(opCase.expected_ops))
    const err = await draftOps("p", "S-4.1", ctxFor(spine, "S-4.1"), { userId: "u", spine, executor }).catch((e: unknown) => e)
    expect((err as DraftRejectedError).errors.map((e) => e.rule)).toContain("invariant_6_feature_mismatch")
  })

  it("S-5.4 của màn S01 không được set function của màn khác; lỗi gợi ý add không id", async () => {
    const spine = structuredClone(FIXTURE)
    const other = spine.functions.find((f) => f.screen_id !== null && f.screen_id !== "S01")!
    const executor = vi.fn<DraftExecutor>(async () => reply([{ op: "set", path: `functions[id=${other.id}].name`, value: "Reschedule Appointment" }]))
    const err = await draftOps("p", "S-5.4@S01", ctxFor(spine, "S-5.4@S01"), { userId: "u", spine, executor }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DraftRejectedError)
    const [first] = (err as DraftRejectedError).errors
    expect(first).toMatchObject({ rule: "op_out_of_scope", op_index: 0 })
    expect(first.message).toContain("bỏ trống")
  })

  it("add function không id ⇒ server cấp FN kế tiếp, không đè phần tử cũ", async () => {
    const spine = structuredClone(FIXTURE)
    const s01 = spine.screens.find((s) => s.id === "S01")!
    const executor = vi.fn<DraftExecutor>(async () =>
      reply([
        { op: "add", path: "functions[]", value: { id: "$new1", screen_id: "S01", feature_id: s01.feature_id, order: 99, name: "Reschedule Appointment", trigger: "", description: "", normal: [], abnormal: [], validations: [], priority: null } },
        { op: "set", path: "functions[id=$new1].description", value: "Move an appointment to another slot." }
      ])
    )
    const result = await draftOps("p", "S-5.4@S01", ctxFor(spine, "S-5.4@S01"), { userId: "u", spine, executor })
    const plan = planTransaction(spine, result.txn!, { startSeq: 1 })
    const added = plan.spine.functions.filter((f) => !spine.functions.some((x) => x.id === f.id))
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({ name: "Reschedule Appointment", description: "Move an appointment to another slot.", business_rule_ids: [] })
    expect(added[0].id).toMatch(/^FN\d{3}$/)
    for (const f of spine.functions) expect(plan.spine.functions.find((x) => x.id === f.id)?.name).toBe(f.name)
  })
})

describe("draftOps - chuẩn hoá op của model (BUG-03, BUG-29)", () => {
  it("model không tự để trống màn và không bịa confirmed_at", async () => {
    const spine = structuredClone(FIXTURE)
    const s = spine.screens[0]
    const executor = vi.fn<DraftExecutor>(async () =>
      reply([
        { op: "add", path: "screens[]", value: { ...s, id: "S99", name: "Admin Console", queue_order: 99, detail_status: "placeholder" } },
        { op: "add", path: "assumptions[]", value: { path: "screens[id=S99]", statement: "x", rationale: "y", origin_step_id: "S-4.1", status: "confirmed", confirmed_at: "2025-01-15T00:00:00.000Z" } }
      ])
    )
    const result = await draftOps("p", "S-4.1", ctxFor(spine, "S-4.1"), { userId: "u", spine, executor })
    const plan = planTransaction(spine, result.txn!, { startSeq: 1 })
    expect(plan.spine.screens.find((x) => x.id === "S99")?.detail_status).toBe("pending")
    const added = plan.spine.assumptions[plan.spine.assumptions.length - 1]
    expect(added).toMatchObject({ status: "unconfirmed", confirmed_at: null })
  })

  it("lượt draft mang maxTokens của skill nội dung của step (screens-and-flow cho S-4.1), không chỉ của draft-to-ops", async () => {
    const spine = structuredClone(FIXTURE)
    const executor = vi.fn<DraftExecutor>(async () => reply([]))
    await draftOps("p", "S-4.1", ctxFor(spine, "S-4.1"), { userId: "u", spine, executor })
    expect(executor.mock.calls[0][4]).toEqual({ minMaxTokens: getSkill("screens-and-flow").providerConfig.maxTokens })
    expect(getSkill("screens-and-flow").providerConfig.maxTokens).toBeGreaterThan(getSkill("draft-to-ops").providerConfig.maxTokens!)
  })

  it("set detail_status bị từ chối để model hỏi user", async () => {
    const spine = structuredClone(FIXTURE)
    const executor = vi.fn<DraftExecutor>(async () => reply([{ op: "set", path: "screens[id=S01].detail_status", value: "placeholder" }]))
    const err = await draftOps("p", "S-4.1", ctxFor(spine, "S-4.1"), { userId: "u", spine, executor }).catch((e: unknown) => e)
    expect((err as DraftRejectedError).errors[0]).toMatchObject({ rule: "op_not_allowed" })
  })
})

describe("draftOps retry", () => {
  const spine = structuredClone(FIXTURE)
  const ctx = ctxFor(spine, "S-3.1")

  it("lần 1 sai path, lần 2 đúng ⇒ trả txn; lỗi lần 1 được gửi lại cho model", async () => {
    const executor = vi
      .fn<DraftExecutor>()
      .mockResolvedValueOnce(reply([{ op: "set", path: "actors[id=A99].name", value: "Ghost" }]))
      .mockResolvedValueOnce(reply([{ op: "set", path: "actors[id=A01].name", value: "Owner" }], { notes: "renamed" }))

    const result = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor })
    expect(result.attempts.map((a) => a.errors.length)).toEqual([1, 0])
    expect(result.notes).toBe("renamed")
    expect(result.usage).toHaveLength(2)

    const secondVars = executor.mock.calls[1][1].promptVariables as Record<string, unknown>
    expect(secondVars.validation_errors).toMatchObject([{ rule: "path_not_resolved" }])
    expect(secondVars.previous_ops).toEqual([{ op: "set", path: "actors[id=A99].name", value: "Ghost" }])
    const firstVars = executor.mock.calls[0][1].promptVariables as Record<string, unknown>
    expect(firstVars).toMatchObject({ step_id: "S-3.1", call_kind: "draft", validation_errors: "(none)", previous_ops: "(none)", answers: "User: answer" })
    expect(executor.mock.calls[0][0]).toBe("draft")
  })

  it("txn id luôn do server sinh (bỏ txn model trả); ops rỗng ⇒ txn null kèm notes", async () => {
    const withTxn = vi.fn<DraftExecutor>().mockResolvedValue(reply([{ op: "set", path: "actors[id=A01].name", value: "Owner" }], { txn: "model-txn" }))
    const a = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor: withTxn })
    const b = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor: withTxn })
    expect(a.txn?.txn).not.toBe("model-txn")
    expect(a.txn?.txn).not.toBe(b.txn?.txn)

    const empty = vi.fn<DraftExecutor>().mockResolvedValue(reply([], { notes: "Nothing to change" }))
    const none = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor: empty })
    expect(none).toMatchObject({ txn: null, notes: "Nothing to change" })
  })

  it("ghi ngoài quyền của step bị từ chối; parse lỗi được retry; hết 3 lượt ⇒ 422, không ghi Spine", async () => {
    const executor = vi
      .fn<DraftExecutor>()
      .mockRejectedValueOnce(new AiActionError(422, "not json", "PARSE_FAILED"))
      .mockResolvedValueOnce(reply([{ op: "set", path: "nfrs[id=N05].metric", value: "x" }]))
      .mockResolvedValueOnce(reply([{ op: "set", path: "actors[id=A01].id", value: "A77" }]))

    const err = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor, callKind: "regenerate" }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DraftRejectedError)
    const rejected = err as DraftRejectedError
    expect(rejected.attempts.map((a) => a.errors[0]?.rule)).toEqual(["schema_invalid", "path_not_writable", "key_change_forbidden"])
    expect(rejected.lastOps).toEqual([{ op: "set", path: "actors[id=A01].id", value: "A77" }])
    expect(executor.mock.calls.every((c) => c[0] === "regenerate")).toBe(true)
    // FLF-477: lượt parse lỗi không có usage (executor ném trước khi trả); hai lượt có kết quả mang logId
    expect(rejected.usage.map((u) => u.attempt)).toEqual([2, 3])
    expect(applyAndSave).not.toHaveBeenCalled()
    expect(saveWithVersion).not.toHaveBeenCalled()
  })

  it("FLF-477: hết lượt vì sai luật ở cả 3 lượt ⇒ DraftRejectedError có usage 3 lượt và summary() đủ rule/path", async () => {
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([{ op: "set", path: "actors[id=A99].name", value: "Ghost" }]))
    const err = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DraftRejectedError)
    const rejected = err as DraftRejectedError
    expect(rejected.usage).toHaveLength(3)
    expect(rejected.usage.map((u) => u.attempt)).toEqual([1, 2, 3])
    const summary = rejected.summary()
    expect(summary).toHaveLength(3)
    for (const a of summary) {
      expect(a.ops_count).toBe(1)
      expect(a.errors[0]).toMatchObject({ rule: "path_not_resolved", path: "actors[id=A99].name" })
      expect(a.errors[0].message.length).toBeLessThanOrEqual(200)
    }
  })

  it("FLF-243: tên use case sai luật cờ vàng ⇒ gửi lại model kèm lỗi; lượt sau đúng thì qua", async () => {
    const executor = vi
      .fn<DraftExecutor>()
      .mockResolvedValueOnce(reply([{ op: "set", path: "use_cases[id=UC05].name", value: "Manage Projects" }]))
      .mockResolvedValueOnce(reply([{ op: "set", path: "use_cases[id=UC05].name", value: "Find Project" }]))

    const result = await draftOps("p", "S-3.2", ctxFor(spine, "S-3.2"), { userId: "u", spine, executor })
    expect(result.attempts.map((a) => a.errors.map((e) => e.rule))).toEqual([["usecase_name_invalid"], []])
    expect(result.txn?.ops).toEqual([{ op: "set", path: "use_cases[id=UC05].name", value: "Find Project" }])
    const secondVars = executor.mock.calls[1][1].promptVariables as Record<string, unknown>
    expect(secondVars.validation_errors).toMatchObject([{ rule: "usecase_name_invalid", path: "use_cases[id=UC05].name" }])
  })

  it("FLF-243: hết lượt mà tên vẫn sai ⇒ lượt cuối vẫn nhận lô, không 422 (lỗi đặt tên là lỗi mềm)", async () => {
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([{ op: "set", path: "use_cases[id=UC05].name", value: "Create, Update and Delete Projects" }]))
    const result = await draftOps("p", "S-3.2", ctxFor(spine, "S-3.2"), { userId: "u", spine, executor })
    expect(executor).toHaveBeenCalledTimes(3)
    expect(result.txn?.ops).toHaveLength(1)
  })

  it("FLF-243: tên đã có từ trước (không đụng tới trong lô) không chặn step", async () => {
    const legacy = structuredClone(FIXTURE)
    legacy.use_cases = legacy.use_cases.map((u) => (u.id === "UC05" ? { ...u, name: "Manage Projects" } : u))
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([{ op: "set", path: "actors[id=A01].name", value: "Owner" }]))
    const result = await draftOps("p", "S-3.2", ctxFor(legacy, "S-3.2"), { userId: "u", spine: legacy, executor })
    expect(executor).toHaveBeenCalledTimes(1)
    expect(result.attempts[0].errors).toEqual([])
  })

  it("FLF-370: lô S-3.2 gắn use case tài khoản cho ≥ 2 actor người ⇒ gửi lại model; lượt sau thêm User + parent_id thì qua", async () => {
    const shared = [{ op: "set", path: "use_cases[id=UC03].actor_ids", value: ["A01", "A02", "A08"] }]
    const fixed = [
      { op: "add", path: "actors[]", value: { id: "A10", name: "User", kind: "human", description: "Any signed-in Founder, Business Analyst or Administrator.", flows_in: ["Login Credentials"], flows_out: ["Session Token"] } },
      ...["A01", "A02", "A03"].map((id) => ({ op: "set", path: `actors[id=${id}].parent_id`, value: "A10" })),
      { op: "set", path: "use_cases[id=UC02].actor_ids", value: ["A10"] },
      { op: "set", path: "use_cases[id=UC03].actor_ids", value: ["A10", "A08"] }
    ]
    const executor = vi.fn<DraftExecutor>().mockResolvedValueOnce(reply(shared)).mockResolvedValueOnce(reply(fixed))

    const result = await draftOps("p", "S-3.2", ctxFor(spine, "S-3.2"), { userId: "u", spine, executor })
    expect(result.attempts.map((a) => a.errors.map((e) => e.rule))).toEqual([["actor_generalization_missing"], []])
    expect(result.txn?.ops).toHaveLength(fixed.length)
    const secondVars = executor.mock.calls[1][1].promptVariables as Record<string, unknown>
    expect(secondVars.validation_errors).toMatchObject([{ rule: "actor_generalization_missing", path: "use_cases[id=UC03].actor_ids" }])
  })

  it("FLF-370: hết lượt mà vẫn dùng chung ⇒ lượt cuối vẫn nhận lô (lỗi mềm, cờ vàng là lưới cuối)", async () => {
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([{ op: "set", path: "use_cases[id=UC03].actor_ids", value: ["A01", "A02", "A08"] }]))
    const result = await draftOps("p", "S-3.2", ctxFor(spine, "S-3.2"), { userId: "u", spine, executor })
    expect(executor).toHaveBeenCalledTimes(3)
    expect(result.txn?.ops).toHaveLength(1)
  })

  it("FLF-248: lô để trống danh sách bắt buộc của step (S-7.2 · common_requirements) ⇒ gửi lại model kèm lỗi", async () => {
    const bare = structuredClone(FIXTURE)
    bare.common_requirements = []
    const cr = { id: "CR01", category: "pagination", statement: "All list screens paginate server-side with a default page size of 20." }
    const executor = vi
      .fn<DraftExecutor>()
      .mockResolvedValueOnce(reply([]))
      .mockResolvedValueOnce(reply([{ op: "add", path: "common_requirements[]", value: cr }]))

    const result = await draftOps("p", "S-7.2", ctxFor(bare, "S-7.2"), { userId: "u", spine: bare, executor })
    expect(result.attempts.map((a) => a.errors.map((e) => e.rule))).toEqual([["required_array_empty"], []])
    expect(result.txn?.ops).toHaveLength(1)
    const secondVars = executor.mock.calls[1][1].promptVariables as Record<string, unknown>
    expect(secondVars.validation_errors).toMatchObject([{ rule: "required_array_empty", path: "common_requirements" }])
  })

  it("FLF-248: hết lượt mà danh sách vẫn trống ⇒ lượt cuối vẫn nhận lô rỗng (cờ array_empty là lưới cuối)", async () => {
    const bare = structuredClone(FIXTURE)
    bare.common_requirements = []
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([]))
    const result = await draftOps("p", "S-7.2", ctxFor(bare, "S-7.2"), { userId: "u", spine: bare, executor })
    expect(executor).toHaveBeenCalledTimes(3)
    expect(result.txn).toBeNull()
  })

  it("FLF-248: danh sách bắt buộc đã có phần tử ⇒ lô rỗng vẫn hợp lệ, không retry", async () => {
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([]))
    const result = await draftOps("p", "S-7.2", ctxFor(spine, "S-7.2"), { userId: "u", spine, executor })
    expect(executor).toHaveBeenCalledTimes(1)
    expect(result.txn).toBeNull()
  })

  it("lỗi không phải schema (hết credit) ném thẳng, không retry", async () => {
    const executor = vi.fn<DraftExecutor>().mockRejectedValue(new AiActionError(402, "no credit", "INSUFFICIENT_CREDIT"))
    await expect(draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor })).rejects.toMatchObject({ code: "INSUFFICIENT_CREDIT" })
    expect(executor).toHaveBeenCalledTimes(1)
  })

  it("FLF-260: replyLanguage ⇒ mọi lượt gọi (kể cả retry) mang nó; không truyền ⇒ input không có field (prompt như cũ)", async () => {
    const executor = vi
      .fn<DraftExecutor>()
      .mockResolvedValueOnce(reply([{ op: "set", path: "actors[id=A99].name", value: "Ghost" }]))
      .mockResolvedValueOnce(reply([{ op: "set", path: "actors[id=A01].name", value: "Owner" }]))
    await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor, replyLanguage: "en" })
    expect(executor.mock.calls.map((c) => c[1].replyLanguage)).toEqual(["en", "en"])

    const plain = vi.fn<DraftExecutor>().mockResolvedValue(reply([{ op: "set", path: "actors[id=A01].name", value: "Owner" }]))
    await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor: plain })
    expect(plain.mock.calls[0][1]).not.toHaveProperty("replyLanguage")
  })

  it("FLF-265 D16: documentLanguage ⇒ mọi lượt gọi mang ngôn ngữ + glossary; localized của lô được nhận đi kèm txn, ops vẫn tiếng Anh", async () => {
    const language = { locale: "vi" as const, source: "en" as const, glossary: [{ term: "Owner", translation: "Chủ sở hữu" }] }
    const localized = [{ path: "actors[id=A01].name", value: "Chủ sở hữu" }]
    const executor = vi
      .fn<DraftExecutor>()
      .mockResolvedValueOnce(reply([{ op: "set", path: "actors[id=A99].name", value: "Ghost" }], { localized: [{ path: "actors[id=A99].name", value: "Ma" }] }))
      .mockResolvedValueOnce(reply([{ op: "set", path: "actors[id=A01].name", value: "Owner" }], { localized }))
    const result = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor, documentLanguage: language })

    expect(executor.mock.calls.map((c) => [c[1].documentLanguage, c[1].sourceLanguage])).toEqual([["vi", "en"], ["vi", "en"]])
    expect(executor.mock.calls[0][1].documentGlossary).toEqual(language.glossary)
    expect(result.txn?.ops).toEqual([{ op: "set", path: "actors[id=A01].name", value: "Owner" }])
    // Chỉ localized của lô được nhận — lô hỏng lượt 1 không lọt ra
    expect(result.localized).toEqual(localized)
  })

  describe("FLF-479 12b-1: chữ model viết mà thiếu localized ⇒ gửi lại model", () => {
    const language = { locale: "vi" as const, source: "en" as const, glossary: [] }
    const desc = "Owns the shop and manages bookings every day"
    const op = { op: "set", path: "actors[id=A01].description", value: desc }
    const okLocalized = [{ path: "actors[id=A01].description", value: "Chủ cửa hàng và quản lý lịch đặt mỗi ngày" }]

    it("lượt 1 không có localized ⇒ lượt 2 nhận lỗi localized_missing; lượt 2 đủ thì qua", async () => {
      const executor = vi.fn<DraftExecutor>().mockResolvedValueOnce(reply([op])).mockResolvedValueOnce(reply([op], { localized: okLocalized }))
      const result = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor, documentLanguage: language })
      expect(result.attempts.map((a) => a.errors[0]?.rule)).toEqual(["localized_missing", undefined])
      expect(result.attempts[0].errors[0]).toMatchObject({ path: "actors[id=A01].description", op_index: 0 })
      expect(executor.mock.calls[1][1].promptVariables).toMatchObject({ validation_errors: [{ rule: "localized_missing" }] })
      expect(result.localized).toEqual(okLocalized)
    })

    it("model chép nguyên câu Anh vẫn bị coi là thiếu", async () => {
      const copied = [{ path: "actors[id=A01].description", value: desc }]
      const executor = vi.fn<DraftExecutor>().mockResolvedValueOnce(reply([op], { localized: copied })).mockResolvedValueOnce(reply([op], { localized: okLocalized }))
      const result = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor, documentLanguage: language })
      expect(result.attempts[0].errors[0]?.rule).toBe("localized_missing")
    })

    it("lượt cuối vẫn nhận lô dù thiếu localized; tên ngắn không bị bắt", async () => {
      const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([op]))
      const result = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor, documentLanguage: language })
      expect(executor).toHaveBeenCalledTimes(3)
      expect(result.txn?.ops).toEqual([op])
      expect(result.attempts.map((a) => a.errors.length)).toEqual([1, 1, 0])

      const short = vi.fn<DraftExecutor>().mockResolvedValue(reply([{ op: "set", path: "actors[id=A01].name", value: "Owner" }]))
      await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor: short, documentLanguage: language })
      expect(short).toHaveBeenCalledTimes(1)
    })

    it("không có documentLanguage ⇒ không kiểm", async () => {
      const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([op]))
      await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor })
      expect(executor).toHaveBeenCalledTimes(1)
    })
  })

  it("FLF-265 D16: documentLanguage null / thiếu ⇒ input không có field (prompt như cũ), kết quả không có localized", async () => {
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([{ op: "set", path: "actors[id=A01].name", value: "Owner" }]))
    const a = await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor, documentLanguage: null })
    await draftOps("p", "S-3.1", ctx, { userId: "u", spine, executor })
    for (const call of executor.mock.calls) {
      expect(call[1]).not.toHaveProperty("documentLanguage")
      expect(call[1]).not.toHaveProperty("documentGlossary")
    }
    expect(a).not.toHaveProperty("localized")
  })

  it("không truyền spine ⇒ đọc repository và chặn khi version lệch ctx", async () => {
    vi.mocked(get).mockResolvedValue({ projectId: "p", ...structuredClone(FIXTURE), spine_version: 5 })
    const executor = vi.fn<DraftExecutor>()
    await expect(draftOps("p", "S-3.1", ctx, { userId: "u", executor })).rejects.toMatchObject({ statusCode: 409, code: "SPINE_VERSION_CONFLICT" })
    expect(executor).not.toHaveBeenCalled()
  })
})

describe("draftOps - S-1.1 dựng lại tầm nhìn/mục tiêu từ addendum lõi", () => {
  const core = (id: string, topic: string) => ({ id, topic, content: "Nội dung", content_en: "Content", target_section: "fixed:1", captured_at: "2026-09-30T00:00:00.000Z" })
  const briefSpine = (): Spine => ({
    ...structuredClone(FIXTURE),
    addendum: [core("AD1", "vision"), core("AD2", "goals"), core("AD3", "goals")],
    steps: FIXTURE.steps.map((s) => (s.id === "S-1.1" ? { ...s, status: "in_progress" as const } : s))
  })
  const vision = { op: "set", path: "project.vision", value: "Patients book visits online." }
  const goals = { op: "set", path: "project.goals", value: ["Reduce phone calls", "Cut booking time"] }

  it("lô thiếu set project.goals bị trả lại kèm lỗi, lượt sau đủ thì qua", async () => {
    const spine = briefSpine()
    const ctx = ctxFor(spine, "S-1.1")
    const executor = vi.fn<DraftExecutor>().mockResolvedValueOnce(reply([vision])).mockResolvedValueOnce(reply([vision, goals]))
    const result = await draftOps("p", "S-1.1", ctx, { userId: "u", spine, executor })
    expect(result.attempts.map((a) => a.errors.map((e) => e.rule))).toEqual([["brief_extraction_incomplete"], []])
    expect(result.txn?.ops).toHaveLength(2)
    const retryVars = executor.mock.calls[1][1].promptVariables as Record<string, unknown>
    expect(retryVars.validation_errors).toMatchObject([{ path: "project.goals" }])
  })

  it("ops rỗng khi có addendum lõi vẫn bị từ chối (không được im lặng bỏ qua); hết lượt ⇒ DraftRejectedError", async () => {
    const spine = briefSpine()
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([], { notes: "nothing" }))
    await expect(draftOps("p", "S-1.1", ctxFor(spine, "S-1.1"), { userId: "u", spine, executor, callKind: "regenerate" })).rejects.toBeInstanceOf(DraftRejectedError)
  })

  it("dự án cũ không có addendum lõi ⇒ ops rỗng vẫn hợp lệ (hành vi cũ)", async () => {
    const spine = { ...briefSpine(), addendum: [] }
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([], { notes: "nothing" }))
    const result = await draftOps("p", "S-1.1", ctxFor(spine, "S-1.1"), { userId: "u", spine, executor })
    expect(result.txn).toBeNull()
  })
})

describe("draftOps - S-1.4 chỗ thiếu của Brief phải có câu trích thật (FLF-449 việc 16)", () => {
  const gapSpine = (): Spine => ({
    ...structuredClone(FIXTURE),
    addendum: [
      { id: "AD1", topic: "scope", content: "Khách thanh toán online qua ví điện tử.", content_en: "Customers pay online with an e-wallet.", target_section: "fixed:1", captured_at: "2026-11-23T00:00:00.000Z" }
    ],
    steps: FIXTURE.steps.map((s) => (s.id === "S-1.4" ? { ...s, status: "in_progress" as const } : s))
  })
  const gap = (id: string, statement: string, source_quote?: string) => ({
    op: "add",
    path: "other_requirements[]",
    value: { id, kind: "open_question", statement, ...(source_quote !== undefined ? { source_quote } : {}) },
    reason: "S-1.4 gap"
  })

  it("giữ chỗ thiếu trích đúng Brief (lời gốc) hoặc tài liệu; bỏ chỗ thiếu trích bịa hoặc không trích, không tốn lượt thử", async () => {
    const spine = gapSpine()
    const ctx = { ...ctxFor(spine, "S-1.4"), documents: "[D1-P02] Refunds above 2,000,000 VND need the manager's approval." }
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(
      reply([
        gap("OR06", "Which payment gateway is used, and what happens when a payment fails?", "thanh toán online qua ví điện tử"),
        gap("OR07", "Who approves refunds below the manager threshold?", "Refunds above 2,000,000 VND need the manager's approval"),
        gap("OR08", "How long are booking records kept?", "Customers must be able to export their data"),
        gap("OR09", "What runs on a schedule?")
      ])
    )
    const result = await draftOps("p", "S-1.4", ctx, { userId: "u", spine, executor })
    expect(executor).toHaveBeenCalledTimes(1)
    const values = (result.txn?.ops ?? []).map((op) => op.value as { id: string; source_quote?: string })
    expect(values.map((v) => v.id)).toEqual(["OR06", "OR07"])
    expect(values[0].source_quote).toBe("thanh toán online qua ví điện tử")
  })

  it("mọi chỗ thiếu đều trích bịa ⇒ không ghi gì (txn null), không lỗi", async () => {
    const spine = gapSpine()
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([gap("OR06", "Which payment gateway?", "customers pay by credit card")]))
    const result = await draftOps("p", "S-1.4", ctxFor(spine, "S-1.4"), { userId: "u", spine, executor })
    expect(result.txn).toBeNull()
  })

  it("lượt sửa: câu trích lấy từ yêu cầu sửa của user được nhận", async () => {
    const spine = gapSpine()
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([gap("OR06", "Which languages must the receipts support?", "hoá đơn cần cả tiếng Anh")]))
    const result = await draftOps("p", "S-1.4", ctxFor(spine, "S-1.4"), { userId: "u", spine, executor, callKind: "revision", revisionRequest: "Thêm câu hỏi: hoá đơn cần cả tiếng Anh không?" })
    expect(result.txn?.ops).toHaveLength(1)
  })

  it("prompt S-1.4 thấy lời gốc của addendum (content) bên cạnh content_en", async () => {
    const spine = gapSpine()
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([]))
    await draftOps("p", "S-1.4", ctxFor(spine, "S-1.4"), { userId: "u", spine, executor })
    const vars = executor.mock.calls[0][1].promptVariables as { addendum: { content?: string; content_en: string }[] }
    expect(vars.addendum[0]).toMatchObject({ content: "Khách thanh toán online qua ví điện tử.", content_en: "Customers pay online with an e-wallet." })
  })

  it("bước khác (S-1.3) không bị lọc: open_question không trích vẫn ghi", async () => {
    const spine = { ...gapSpine(), steps: FIXTURE.steps.map((s) => (s.id === "S-1.3" ? { ...s, status: "in_progress" as const } : s)) }
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([gap("OR06", "Mobile first or a desktop dashboard?")]))
    const result = await draftOps("p", "S-1.3", ctxFor(spine, "S-1.3"), { userId: "u", spine, executor })
    expect(result.txn?.ops).toHaveLength(1)
  })
})

describe("contentGuidance - FLF-370 reference khai ở prompt_references vào prompt", () => {
  it("S-3.x (actors-and-usecases) kèm nguyên actor-rules sau thân skill", () => {
    const guidance = contentGuidance({ skill: "actors-and-usecases" })
    expect(guidance).toContain("## S-3.1 - Actors")
    expect(guidance).toContain("## Reference: actor-rules")
    expect(guidance).toContain("university")
    expect(guidance.indexOf("## Reference: actor-rules")).toBeGreaterThan(guidance.indexOf("## Self-check"))
  })

  it("skill không khai prompt_references ⇒ chỉ thân skill", () => {
    expect(contentGuidance({ skill: "screens-and-flow" })).not.toContain("## Reference:")
    expect(contentGuidance({ skill: null })).toBe("")
  })
})

describe("draftOps - trả lời câu hỏi mở ở cổng (FLF-472)", () => {
  const openSpine = (): Spine => ({
    ...structuredClone(FIXTURE),
    other_requirements: [
      { id: "OR10", kind: "open_question", statement: "How long are patient records kept before they are anonymised?", statement_vi: "Hồ sơ bệnh nhân giữ bao lâu thì ẩn danh?", source_quote: "x" },
      { id: "OR11", kind: "open_question", statement: "How many hours ahead may a patient reschedule?", statement_vi: "Đổi lịch trước tối thiểu mấy giờ?", source_quote: "y" }
    ],
    steps: FIXTURE.steps.map((s) => (s.id === "S-1.4" ? { ...s, status: "in_progress" as const } : s))
  })
  const remove = (id: string) => ({ op: "remove", path: `other_requirements[id=${id}]`, reason: "User trả lời" })
  const aq = (id: string, answer: string) => ({ id, answer, question: undefined, topic_key: undefined })

  it("đóng câu hỏi kèm answered_questions ⇒ có op add decisions[] mang đúng câu trả lời (khoá open_question:*)", async () => {
    const spine = openSpine()
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(
      reply([remove("OR10"), remove("OR11")], { answered_questions: [aq("OR10", "10 năm rồi ẩn danh họ tên, SĐT"), aq("OR11", "Đổi lịch trước ít nhất 4 tiếng")] })
    )
    const result = await draftOps("p", "S-1.4", ctxFor(spine, "S-1.4"), { userId: "u", spine, executor, callKind: "revision", revisionRequest: "OR10: 10 năm ..." })
    const decisions = (result.txn?.ops ?? []).filter((op) => op.op === "add" && op.path === "decisions[]").map((op) => op.value as { topic_key: string; question: string; answer: string; step_id: string })
    expect(decisions).toHaveLength(2)
    expect(decisions[0]).toMatchObject({ topic_key: "open_question:how_long_are_patient_records_kept_before_they_are_anonymised", question: "Hồ sơ bệnh nhân giữ bao lâu thì ẩn danh?", answer: "10 năm rồi ẩn danh họ tên, SĐT", step_id: "S-1.4" })
    expect(decisions[1].answer).toBe("Đổi lịch trước ít nhất 4 tiếng")
    expect(() => planTransaction(spine, result.txn!, { startSeq: 1 })).not.toThrow()
  })

  it("revision xoá câu hỏi mở mà không kèm câu trả lời ⇒ open_question_closed_without_answer (3 lượt rồi từ chối)", async () => {
    const spine = openSpine()
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([remove("OR10")]))
    const err = await draftOps("p", "S-1.4", ctxFor(spine, "S-1.4"), { userId: "u", spine, executor, callKind: "revision", revisionRequest: "10 năm" }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(DraftRejectedError)
    expect((err as DraftRejectedError).errors.map((e) => e.rule)).toContain("open_question_closed_without_answer")
  })

  it("thiếu câu trả lời cho một trong hai câu ⇒ lượt sau gửi lại thì nhận", async () => {
    const spine = openSpine()
    const executor = vi
      .fn<DraftExecutor>()
      .mockResolvedValueOnce(reply([remove("OR10"), remove("OR11")], { answered_questions: [aq("OR10", "10 năm")] }))
      .mockResolvedValueOnce(reply([remove("OR10"), remove("OR11")], { answered_questions: [aq("OR10", "10 năm"), aq("OR11", "4 tiếng")] }))
    const result = await draftOps("p", "S-1.4", ctxFor(spine, "S-1.4"), { userId: "u", spine, executor, callKind: "revision", revisionRequest: "x" })
    expect(result.attempts).toHaveLength(2)
    expect(result.txn?.ops.filter((op) => op.path === "decisions[]")).toHaveLength(2)
  })

  it("câu trả lời tự do (id null) lưu theo khoá chuẩn, kể cả khi lô không có op nào khác", async () => {
    const spine = openSpine()
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([], { answered_questions: [{ id: null, question: "Còn ai khác dùng hệ thống không?", topic_key: "roles", answer: "Đủ rồi, như mình kể" }] }))
    const result = await draftOps("p", "S-1.4", ctxFor(spine, "S-1.4"), { userId: "u", spine, executor, callKind: "revision", revisionRequest: "đủ rồi" })
    expect(result.txn?.ops).toHaveLength(1)
    expect(result.txn?.ops[0].value).toMatchObject({ topic_key: "roles", answer: "Đủ rồi, như mình kể", step_id: "S-1.4" })
  })

  it("câu hỏi mới không dùng lại mã đã xoá ở lượt trước ⇒ đổi sang mã tạm, server cấp mã kế tiếp", async () => {
    const spine = { ...openSpine(), other_requirements: [] }
    const add = (id: string) => ({ op: "add", path: "other_requirements[]", value: { id, kind: "open_question", statement: "Which reports does the branch manager need?", source_quote: "branch manager reports weekly" }, reason: "gap" })
    const executor = vi.fn<DraftExecutor>().mockResolvedValue(reply([add("OR10")]))
    const retiredLoader = vi.fn(async () => new Map([["other_requirements", ["OR10"]]]))
    const result = await draftOps("p", "S-1.4", { ...ctxFor(spine, "S-1.4"), documents: "[D1-P01] The branch manager reports weekly." }, { userId: "u", spine, executor, retiredLoader })
    const added = (result.txn?.ops ?? []).filter((op) => op.path === "other_requirements[]")
    expect(retiredLoader).toHaveBeenCalledTimes(1)
    expect(added).toHaveLength(1)
    expect((added[0].value as { id: string }).id).toBe("$new_OR10")
  })

  it("chạy thử cấp mã né mã đã xoá như lượt ghi: [thêm không id, thêm OR04] khi OR03 đã xoá ⇒ duplicate_id ở lượt kiểm, model sửa", async () => {
    // Dữ liệu e2e: OR01, OR02 còn; OR03 thêm rồi xoá ⇒ lượt ghi cấp OR04 cho phần tử không id, đụng OR04 model tự đặt
    const base = openSpine()
    const spine = { ...base, other_requirements: base.other_requirements.map((q, i) => ({ ...q, id: `OR0${i + 1}` })) }
    const add = (statement: string, id?: string) => ({ op: "add", path: "other_requirements[]", value: { ...(id ? { id } : {}), kind: "open_question", statement, source_quote: "branch manager reports weekly" }, reason: "gap" })
    const executor = vi
      .fn<DraftExecutor>()
      .mockResolvedValueOnce(reply([add("Which reports does the branch manager need?"), add("How often are reports sent?", "OR04")]))
      .mockResolvedValueOnce(reply([add("Which reports does the branch manager need?"), add("How often are reports sent?")]))
    const retired = new Map([["other_requirements", ["OR03"]]])
    const retiredLoader = vi.fn(async () => retired)
    const result = await draftOps("p", "S-1.4", { ...ctxFor(spine, "S-1.4"), documents: "[D1-P01] The branch manager reports weekly." }, { userId: "u", spine, executor, retiredLoader })

    expect(result.attempts).toHaveLength(2)
    expect(result.attempts[0].errors.map((e) => e.rule)).toContain("duplicate_id")
    // Sổ mã đã xoá tải một lần cho cả lượt soạn
    expect(retiredLoader).toHaveBeenCalledTimes(1)
    // Lô đã qua kiểm thì lượt ghi (cùng sổ mã đã xoá) cũng qua, mã mới bỏ qua OR03
    const plan = planTransaction(spine, result.txn!, { startSeq: 1, retired })
    expect(plan.spine.other_requirements.map((q) => q.id)).toEqual(["OR01", "OR02", "OR04", "OR05"])
  })
})
