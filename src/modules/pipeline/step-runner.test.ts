import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect, vi, beforeEach } from "vitest"

/** Store trong bộ nhớ thay model Mongoose Spine/Change — cùng ngữ nghĩa diagram.service.test.ts. */
const db = vi.hoisted(() => {
  type Doc = Record<string, unknown>
  type Filter = Record<string, unknown>
  const spines: Doc[] = []
  const changes: Doc[] = []
  const usages: Doc[] = []
  const sessions: Doc[] = []
  let usageSeq = 0
  const copy = <X>(x: X): X => structuredClone(x)
  const matches = (doc: Doc, filter: Filter): boolean =>
    Object.entries(filter).every(([key, expected]) => {
      const actual = doc[key]
      if (typeof expected === "object" && expected !== null) {
        const e = expected as { $gte?: number | string | Date; $lte?: number; $in?: unknown[]; $ne?: unknown }
        if (e.$in) return e.$in.map(String).includes(String(actual))
        if ("$ne" in e) return actual !== e.$ne
        if (e.$gte instanceof Date || typeof e.$gte === "string") return new Date(actual as string) >= new Date(e.$gte as string | Date)
        const n = Number(actual)
        return (e.$gte === undefined || n >= Number(e.$gte)) && (e.$lte === undefined || n <= e.$lte)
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
    find: async (filter: Filter, _p: unknown, options: { sort?: { seq?: number } } = {}) => {
      const rows = changes.filter((c) => matches(c, filter)).sort(bySeq)
      return (options?.sort?.seq === -1 ? rows.slice().reverse() : rows).map(copy)
    },
    insertMany: async (docs: Doc[]) => {
      if (docs.some((d) => changes.some((c) => String(c.projectId) === String(d.projectId) && c.seq === d.seq))) {
        throw Object.assign(new Error("E11000"), { code: 11000 })
      }
      changes.push(...docs.map(copy))
      return docs.map(copy)
    },
    deleteMany: async () => ({})
  }
  const Usage = {
    insertMany: async (docs: Doc[]) => {
      const created = docs.map((d) => ({ _id: `u${++usageSeq}`, createdAt: new Date().toISOString(), ...copy(d) }))
      usages.push(...created)
      return created.map(copy)
    },
    updateMany: async (filter: Filter, update: { $set: Doc }) => {
      const matched = usages.filter((r) => matches(r, filter))
      for (const r of matched) Object.assign(r, copy(update.$set))
      return { modifiedCount: matched.length }
    },
    findOneAndUpdate: async (filter: Filter, update: { $set: Doc }) => {
      const row = usages.find((r) => matches(r, filter))
      if (!row) return null
      const before = copy(row)
      Object.assign(row, copy(update.$set))
      return before
    },
    countDocuments: async (filter: Filter) => usages.filter((r) => matches(r, filter)).length,
    // `meter.roundCost` (gate hiện "x credit") đọc thô các dòng usage của vòng
    find: (filter: Filter) => ({ lean: async () => usages.filter((r) => matches(r, filter)).map((r) => ({ cost: r.cost })) })
  }
  const withMethods = (doc: Doc | null) =>
    doc
      ? {
          ...copy(doc),
          save: async function (this: Doc) {
            Object.assign(sessions.find((s) => s._id === this._id)!, this)
          }
        }
      : null
  const ChatSession = {
    /** Trả object vừa await được trực tiếp, vừa hỗ trợ `.lean()` (context-projection dùng `.lean()`). */
    findById: (id: string, _proj?: unknown) => {
      const promise = Promise.resolve(withMethods(sessions.find((s) => s._id === id) ?? null)) as Promise<Doc | null> & { lean: () => Promise<Doc | null> }
      promise.lean = async () => copy(sessions.find((s) => s._id === id) ?? null)
      return promise
    },
    updateOne: async (filter: { _id: string }, update: Doc | { $push: { messages: unknown } }) => {
      const row = sessions.find((s) => s._id === filter._id)
      if (row) {
        if ("$push" in update) {
          const pushed = (update as { $push: { messages: unknown } }).$push.messages
          const each = (pushed as { $each?: unknown[] }).$each
          ;(row.messages as unknown[]).push(...(Array.isArray(each) ? each : [pushed]))
        }
        else Object.assign(row, update)
      }
      return { modifiedCount: row ? 1 : 0 }
    }
  }

  const reset = () => {
    spines.length = 0
    changes.length = 0
    usages.length = 0
    sessions.length = 0
    usageSeq = 0
  }
  return { Spine, Change, Usage, ChatSession, spines, changes, usages, sessions, reset }
})

vi.mock("../spine/spine.model.js", () => ({ Spine: db.Spine }))
vi.mock("../spine/change.model.js", () => ({ Change: db.Change }))
vi.mock("../spine/usage.model.js", () => ({ Usage: db.Usage }))
const { aiActionLogUpdateOne } = vi.hoisted(() => ({ aiActionLogUpdateOne: vi.fn(async () => ({ modifiedCount: 1 })) }))
vi.mock("../admin/ai-action-log.model.js", () => ({ AiActionLog: { updateOne: aiActionLogUpdateOne } }))
vi.mock("../project/chat-session.model.js", () => ({ ChatSession: db.ChatSession }))
vi.mock("../spine/op-engine.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../spine/op-engine.js")>()
  return { ...actual, applyTransaction: vi.fn(actual.applyTransaction) }
})
vi.mock("../../shared/ai/document-context.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/ai/document-context.service.js")>()
  return { ...actual, buildDocumentContext: vi.fn(async () => ({ contextText: "", tokenCount: 0, documentsUsed: 0, usedSummary: false, mode: "none" as const, chunksUsed: 0, fullTokens: 0 })) }
})
vi.mock("../project/project-document.service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../project/project-document.service.js")>()),
  pendingSummaryCredits: async () => ({ documents: 0, credits: 0 })
}))
vi.mock("../notification/notification.service.js", () => ({ notify: vi.fn(async () => null), notifyAdmins: vi.fn(async () => 0) }))
vi.mock("../../shared/ai/credit-reservation.service.js", () => ({ refundDeductedCredit: vi.fn(async () => undefined) }))
// FLF-265: kho bản dịch trong bộ nhớ (project `unit` không nối Mongo)
vi.mock("../translation/translation.repository.js", async () => (await import("../translation/__tests__/translation-store.js")).fakeRepository)
// FLF-265 D16: đường thật của lượt (deps không cắm ngôn ngữ) — mặc định gọi hàm thật (không nối Mongo ⇒ null), test bật riêng
vi.mock("../translation/turn-language.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../translation/turn-language.js")>()
  return { ...actual, documentLanguageForTurn: vi.fn(actual.documentLanguageForTurn) }
})

import { refundDeductedCredit } from "../../shared/ai/credit-reservation.service.js"
import { spineSchema } from "../spine/spine.schema.js"
import type { Spine as SpineT } from "../spine/spine.types.js"
import * as repo from "../spine/spine.repository.js"
import { applyTransaction } from "../spine/op-engine.js"
import { createMemoryDiagramStore } from "../diagram/diagram-file.store.js"
import type { DiagramServiceDeps } from "../diagram/diagram.service.js"
import type { CompileCheckResult } from "../../shared/diagram/compile-check.js"
import { orderedSteps } from "./step-registry.js"
import { AiActionError, type AiActionInput, type AiActionResult } from "../../shared/ai/ai-action.types.js"
import type { OpTransaction, ElicitOutput } from "../../shared/ai/response-parser.js"
import { buildDocumentContext } from "../../shared/ai/document-context.service.js"
import { runRenderReviewPhase, defaultStepRunnerDeps } from "./step-runner.service.js"
import { runStep, runDraftPhase, submitAnswer, dropPendingAnswers, pendingAnswerFor, resumeWaitingStep, settleFromChat, settleRepeatedAnswer, settleWithoutModel, askTranscript, recordUserMessage, recordAiMessage, nextPendingAfterChat, isSubstantiveAnswer, isBareAgreement, noChangeReason, replyLanguageAfterMessage, CALL_LIMIT, CHAT_BUDGET_REPLY, CHAT_BUDGET_REPLY_EN, STEP_NOT_RUNNABLE, type StepRunnerDeps } from "./step-runner.service.js"
import { cancelRun, getRunState, resetMemoryRuns } from "./run-state.service.js"
import { gate } from "./gate.service.js"
import { resumePhaseInterview, runPhase } from "./phase-runner.service.js"
import { NO_QUESTION_ACK_EN } from "./fast-path.js"
import { resumeProject } from "./resume.service.js"
import { stepEventSchema, type StepEvent } from "./pipeline.dto.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { fakeRepository, resetStore, store as translationStore } from "../translation/__tests__/translation-store.js"
import { hashSource } from "../translation/translation-units.js"
import { documentLanguageForTurn } from "../translation/turn-language.js"
import { buildStepContext } from "./context-projection.js"
import { resetUserMessageClaims } from "../project/user-message-dedupe.js"
import { getPromptTemplate, interpolatePrompt } from "../../shared/ai/prompt-registry.service.js"
import { ActionType } from "../../shared/ai/ai-action.types.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURES = path.resolve(__dirname, "../../../fixtures")
const readJson = (...s: string[]): unknown => JSON.parse(fs.readFileSync(path.join(FIXTURES, ...s), "utf8"))
const MINIMAL: SpineT = spineSchema.parse(readJson("spine-fixture-minimal.json"))

const PROJECT = "650000000000000000000001"
const USER = "650000000000000000000010"
const SESSION = "sess-1"

/** Mọi step trước S-3 đánh dấu accepted, để `nextStep()` trả về S-3.1 mà không cần chạy B-0…S-2. */
const stepsBeforeS3 = () => {
  const all = orderedSteps({ screens: [], functions: [] })
  const idx = all.findIndex((s) => s.phase === "S-3")
  return all.slice(0, idx).map((s) => ({ id: s.id, status: "accepted" as const, first_seq: 1, last_seq: 1, accepted_at: "2026-01-01T00:00:00.000Z" }))
}

const seedSpine = () => {
  const spine = structuredClone(MINIMAL)
  spine.actors = [{ id: "A01", name: "Requester", kind: "human", description: "Người tạo yêu cầu" }]
  spine.progress.current_phase = "S-2"
  spine.progress.current_step = "S-2.4"
  spine.steps = stepsBeforeS3()
  db.spines[0] = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, projectId: PROJECT, ...spine }
}

const seedSession = (isPipeline: boolean) => {
  db.sessions.push({ _id: SESSION, projectId: PROJECT, messages: [], isActive: true, is_pipeline: isPipeline })
}

const elicitReply = (reply = "ok", questions: ElicitOutput["questions"] = []): AiActionResult<ElicitOutput> => ({
  success: true,
  data: { reply, questions },
  rawText: "{}",
  actionType: "elicit" as never,
  provider: "mock",
  aiModel: "mock",
  tokensUsed: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  latencyMs: 1,
  logId: "elicit-log",
  cost: 1
})

const draftReply = (ops: OpTransaction["ops"], notes?: string): AiActionResult<OpTransaction> => ({
  success: true,
  data: { ops, ...(notes ? { notes } : {}) },
  rawText: "{}",
  actionType: "draft" as never,
  provider: "mock",
  aiModel: "mock",
  tokensUsed: { promptTokens: 100, completionTokens: 40, totalTokens: 140 },
  latencyMs: 1,
  logId: "draft-log",
  cost: 4
})

const renderStub = (): Partial<DiagramServiceDeps> => {
  const store = createMemoryDiagramStore()
  const check: DiagramServiceDeps["check"] = async () =>
    ({ ok: true, method: "svg-scan", render: { format: "svg", data: Buffer.from("<svg/>"), contentType: "image/svg+xml", transport: "post", status: 200, diagnostics: {} } }) as CompileCheckResult
  return { check, renderPng: async () => Buffer.from("png"), store, now: () => new Date("2026-09-14T09:00:00.000Z") }
}

/** F20: mọi sự kiện `emit` phải khớp đúng `stepEventSchema` (hợp đồng SSE, pipeline-contract.md §2). */
const collectEvents = () => {
  const events: StepEvent[] = []
  const emit = (e: StepEvent) => {
    events.push(stepEventSchema.parse(e))
  }
  return { events, emit }
}

let actualApplyTransaction: typeof applyTransaction

beforeEach(async () => {
  resetUserMessageClaims()
  resetMemoryRuns()
  db.reset()
  const actual = await vi.importActual<typeof import("../spine/op-engine.js")>("../spine/op-engine.js")
  actualApplyTransaction = actual.applyTransaction
  vi.mocked(applyTransaction).mockImplementation(actualApplyTransaction)
})

describe("step-runner: S-3.1 → S-3.6 qua runStep + gate accept (mock provider)", () => {
  it("chạy trọn 6 step; steps[]/changes[]/usage[] đúng", async () => {
    seedSpine()
    seedSession(true)
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async (actionType, input) => {
        const stepId = (input.promptVariables as { step_id: string }).step_id
        if (stepId === "S-3.1") {
          return draftReply([{ op: "add", path: "actors[]", value: { id: "A02", name: "Approver", kind: "human", description: "Người duyệt" } }])
        }
        return draftReply([])
      },
      renderDeps: renderStub()
    }

    for (const stepId of ["S-3.1", "S-3.2", "S-3.3", "S-3.4", "S-3.5", "S-3.6"]) {
      const { events, emit } = collectEvents()
      await runStep(PROJECT, stepId, SESSION, USER, emit, deps)
      const gateReady = events.find((e) => e.type === "gate_ready")
      expect(gateReady, `${stepId} phải phát gate_ready`).toBeTruthy()

      const record = await repo.get(PROJECT)
      const gateResult = await gate(PROJECT, stepId, USER, { action: "accept", base_version: record!.spine_version })
      expect(gateResult.step.status).toBe("accepted")
    }

    const final = await repo.get(PROJECT)
    expect(final!.steps.filter((s) => s.id.startsWith("S-3.")).every((s) => s.status === "accepted")).toBe(true)
    expect(final!.actors.map((a) => a.id)).toContain("A02")

    // usage[]: elicit + draft mỗi step S-3.1..S-3.5 (S-3.6 không skill ⇒ không Elicit/Draft)
    const usageForS31 = db.usages.filter((u) => u.step_id === "S-3.1")
    expect(usageForS31.map((u) => u.call_kind).sort()).toEqual(["draft", "elicit"])
    expect(usageForS31.every((u) => u.state === "deducted")).toBe(true)
    const usageForS36 = db.usages.filter((u) => u.step_id === "S-3.6")
    expect(usageForS36).toHaveLength(0)

    // changes[]: step_id gắn đúng cho lô add actor
    const actorChange = db.changes.find((c) => c.path === "actors[]" || c.path === "actors[id=A02]")
    expect(actorChange?.step_id).toBe("S-3.1")
  })

  it("session không phải pipeline ⇒ 403 NOT_PIPELINE_SESSION, không gọi model", async () => {
    seedSpine()
    seedSession(false)
    const draftExecutor = vi.fn()
    const { emit } = collectEvents()

    const err = await runStep(PROJECT, "S-3.1", SESSION, USER, emit, { draftExecutor }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).statusCode).toBe(403)
    expect((err as ApiError).code).toBe("NOT_PIPELINE_SESSION")
    expect(draftExecutor).not.toHaveBeenCalled()
  })
})

describe("step-runner: lượt Draft trả kèm bản ngôn ngữ tài liệu (FLF-265 D16)", () => {
  const VI = { locale: "vi" as const, source: "en" as const, glossary: [{ term: "Requester", translation: "Người yêu cầu" }] }
  const approver = { op: "add" as const, path: "actors[]", value: { id: "A02", name: "Approver", kind: "human", description: "Approves requests." } }

  beforeEach(() => resetStore())

  it("dự án vi: Draft mang ngôn ngữ + glossary; Spine ghi tiếng Anh như cũ; localized ⇒ bản author theo hash câu Anh", async () => {
    seedSpine()
    seedSession(true)
    const inputs: AiActionInput[] = []
    const { emit } = collectEvents()
    await runStep(PROJECT, "S-3.1", SESSION, USER, emit, {
      elicitExecutor: async () => elicitReply(),
      documentLanguage: VI,
      draftExecutor: async (_type, input) => {
        inputs.push(input)
        const reply = draftReply([approver])
        return { ...reply, data: { ...reply.data, localized: [{ path: "actors[]", value: { id: "A02", name: "Người phê duyệt", description: "Phê duyệt yêu cầu." } }] } }
      },
      renderDeps: renderStub()
    })

    expect(inputs).toHaveLength(1)
    expect(inputs[0]).toMatchObject({ documentLanguage: "vi", sourceLanguage: "en", documentGlossary: VI.glossary })
    const record = await repo.get(PROJECT)
    expect(record!.actors.find((a) => a.id === "A02")).toMatchObject({ name: "Approver", description: "Approves requests." })
    expect(translationStore.translations.get(`${PROJECT}|vi|${hashSource("Approver")}`)).toMatchObject({ text: "Người phê duyệt", origin: "author", sourceLocale: "en" })
    expect(translationStore.translations.get(`${PROJECT}|vi|${hashSource("Approves requests.")}`)).toMatchObject({ text: "Phê duyệt yêu cầu.", origin: "author" })
  })

  it("lưu bản dịch lỗi ⇒ lượt ghi Spine vẫn xong, step tới cổng", async () => {
    seedSpine()
    seedSession(true)
    vi.spyOn(console, "warn").mockImplementation(() => {})
    fakeRepository.saveTranslations.mockRejectedValueOnce(new Error("mongo down"))
    const { events, emit } = collectEvents()
    await runStep(PROJECT, "S-3.1", SESSION, USER, emit, {
      elicitExecutor: async () => elicitReply(),
      documentLanguage: VI,
      draftExecutor: async () => {
        const reply = draftReply([approver])
        return { ...reply, data: { ...reply.data, localized: [{ path: "actors[]", value: { id: "A02", name: "Người phê duyệt" } }] } }
      },
      renderDeps: renderStub()
    })
    expect(events.some((e) => e.type === "gate_ready")).toBe(true)
    expect((await repo.get(PROJECT))!.actors.map((a) => a.id)).toContain("A02")
    expect(translationStore.translations.size).toBe(0)
  })

  it("deps không cắm ngôn ngữ ⇒ runStep tự đọc documentLanguageForTurn (dự án vi) ⇒ Draft kèm khối, lưu bản author", async () => {
    seedSpine()
    seedSession(true)
    const actual = vi.mocked(documentLanguageForTurn).getMockImplementation()
    vi.mocked(documentLanguageForTurn).mockClear().mockImplementation(async () => VI)
    try {
      const inputs: AiActionInput[] = []
      const { emit } = collectEvents()
      await runStep(PROJECT, "S-3.1", SESSION, USER, emit, {
        elicitExecutor: async () => elicitReply(),
        draftExecutor: async (_type, input) => {
          inputs.push(input)
          const reply = draftReply([approver])
          return { ...reply, data: { ...reply.data, localized: [{ path: "actors[]", value: { id: "A02", name: "Người phê duyệt" } }] } }
        },
        renderDeps: renderStub()
      })
      expect(documentLanguageForTurn).toHaveBeenCalledTimes(1)
      expect(documentLanguageForTurn).toHaveBeenCalledWith(PROJECT)
      expect(inputs[0]).toMatchObject({ documentLanguage: "vi", sourceLanguage: "en" })
      expect(translationStore.translations.get(`${PROJECT}|vi|${hashSource("Approver")}`)).toMatchObject({ text: "Người phê duyệt", origin: "author" })
    } finally {
      vi.mocked(documentLanguageForTurn).mockClear().mockImplementation(actual!)
    }
  })

  it("nhiều lô cùng deps của lượt (như vòng lô S-5) ⇒ đọc ngôn ngữ đúng MỘT lần, mọi lô mang ngôn ngữ", async () => {
    seedSpine()
    seedSession(true)
    const actual = vi.mocked(documentLanguageForTurn).getMockImplementation()
    vi.mocked(documentLanguageForTurn).mockClear().mockImplementation(async () => VI)
    try {
      const inputs: AiActionInput[] = []
      const deps: Partial<StepRunnerDeps> = {
        draftExecutor: async (_type, input) => {
          inputs.push(input)
          // Mỗi lô một actor mới (lô rỗng ở S-3.1 bị gửi lại model ⇒ nhiều lượt gọi cho một lô)
          return draftReply([{ op: "add", path: "actors[]", value: { id: `A0${inputs.length + 1}`, name: ["Approver", "Auditor", "Reviewer"][inputs.length - 1], kind: "human", description: "Does things." } }])
        },
        renderDeps: renderStub()
      }
      const noop = (): void => {}
      for (let batch = 0; batch < 3; batch++) {
        const { projectId: _projectId, ...spine } = (await repo.get(PROJECT))!
        const ctx = await buildStepContext(PROJECT, "S-3.1")
        await runDraftPhase(PROJECT, "S-3.1", ctx, spine, USER, "draft", noop, deps as StepRunnerDeps)
      }
      expect(documentLanguageForTurn).toHaveBeenCalledTimes(1)
      expect(inputs).toHaveLength(3)
      for (const input of inputs) expect(input).toMatchObject({ documentLanguage: "vi", sourceLanguage: "en" })
      expect(deps.documentLanguage).toEqual(VI)
    } finally {
      vi.mocked(documentLanguageForTurn).mockClear().mockImplementation(actual!)
    }
  })

  it("FLF-477: lô bị từ chối sau 3 lượt ⇒ một dòng [draft-rejected], log AI 2 retried + 1 failed, lỗi vẫn ném ra", async () => {
    seedSpine()
    aiActionLogUpdateOne.mockClear()
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    try {
      let n = 0
      const deps: Partial<StepRunnerDeps> = {
        draftExecutor: async () => ({ ...draftReply([{ op: "set", path: "actors[id=A99].name", value: "Ghost" }]), logId: `log-${++n}` }),
        renderDeps: renderStub()
      }
      const { projectId: _projectId, ...spine } = (await repo.get(PROJECT))!
      const ctx = await buildStepContext(PROJECT, "S-3.1")
      await expect(runDraftPhase(PROJECT, "S-3.1", ctx, spine, USER, "draft", () => {}, deps as StepRunnerDeps)).rejects.toMatchObject({ statusCode: 422 })
      expect(aiActionLogUpdateOne).toHaveBeenCalledTimes(3)
      const calls = aiActionLogUpdateOne.mock.calls as unknown as Array<[{ _id: string }, { $set: { status: string; errorMessage: string } }]>
      expect(calls.map((c) => [c[0]._id, c[1].$set.status])).toEqual([["log-1", "retried"], ["log-2", "retried"], ["log-3", "failed"]])
      expect(calls[2][1].$set.errorMessage).toContain("path_not_resolved @ actors[id=A99].name")
      const line = errorSpy.mock.calls.find((c) => c[0] === "[draft-rejected]")
      expect(line).toBeDefined()
      expect(JSON.parse(line![1] as string)).toMatchObject({ projectId: PROJECT, stepId: "S-3.1", callKind: "draft" })
    } finally {
      errorSpy.mockRestore()
    }
  })

  it("không truyền documentLanguage (unit test không nối DB) ⇒ Draft không có field ngôn ngữ tài liệu, không lưu gì", async () => {
    seedSpine()
    seedSession(true)
    const inputs: AiActionInput[] = []
    const { emit } = collectEvents()
    await runStep(PROJECT, "S-3.1", SESSION, USER, emit, {
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async (_type, input) => {
        inputs.push(input)
        const reply = draftReply([approver])
        return { ...reply, data: { ...reply.data, localized: [{ path: "actors[]", value: { id: "A02", name: "Người phê duyệt" } }] } }
      },
      renderDeps: renderStub()
    })
    expect(inputs[0]).not.toHaveProperty("documentLanguage")
    expect(translationStore.translations.size).toBe(0)
  })
})

describe("step-runner: CALL_LIMIT", () => {
  it("calls_used ≥ 8 ⇒ 409 CALL_LIMIT trước khi gọi model, không tiêu thêm lượt", async () => {
    seedSpine()
    seedSession(true)
    // Step đã in_progress với first_seq=2 (vòng hiện tại: mốc vòng = change TRƯỚC first_seq đặt
    // steps[id=S-3.1].status=in_progress — F1) + 8 usage đã deducted cho vòng đó, ghi SAU mốc vòng.
    db.spines[0].steps = [...(db.spines[0].steps as unknown[]), { id: "S-3.1", status: "in_progress", first_seq: 2, last_seq: 2, accepted_at: null }]
    db.changes.push({ projectId: PROJECT, seq: 1, txn: "t0", op: "set", path: "steps[id=S-3.1].status", before: "pending", value: "in_progress", reason: null, at: "2026-01-01T00:00:00.000Z", by: "system", step_id: "S-3.1" })
    for (let i = 1; i <= 8; i++) {
      db.usages.push({ _id: `pre${i}`, projectId: PROJECT, userId: USER, step_id: "S-3.1", call_kind: "draft", attempt: 1, tokens_in: 1, tokens_out: 1, cost: 1, state: "deducted", expires_at: "2099-01-01T00:00:00.000Z", logId: null, createdAt: "2026-01-01T00:01:00.000Z" })
    }

    const draftExecutor = vi.fn()
    const elicitExecutor = vi.fn()
    const { emit } = collectEvents()

    const err = await runStep(PROJECT, "S-3.1", SESSION, USER, emit, { draftExecutor, elicitExecutor }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe(CALL_LIMIT)
    expect(draftExecutor).not.toHaveBeenCalled()
    expect(elicitExecutor).not.toHaveBeenCalled()
  })

  it("P08 (BarberGo #9): hết lượt mà user nhắn kèm ⇒ vẫn 409 CALL_LIMIT nhưng tin nằm trong transcript, không bị nuốt", async () => {
    seedSpine()
    seedSession(true)
    db.spines[0].steps = [...(db.spines[0].steps as unknown[]), { id: "S-3.1", status: "in_progress", first_seq: 2, last_seq: 2, accepted_at: null }]
    db.changes.push({ projectId: PROJECT, seq: 1, txn: "t0", op: "set", path: "steps[id=S-3.1].status", before: "pending", value: "in_progress", reason: null, at: "2026-01-01T00:00:00.000Z", by: "system", step_id: "S-3.1" })
    for (let i = 1; i <= 8; i++) {
      db.usages.push({ _id: `pre${i}`, projectId: PROJECT, userId: USER, step_id: "S-3.1", call_kind: "draft", attempt: 1, tokens_in: 1, tokens_out: 1, cost: 1, state: "deducted", expires_at: "2099-01-01T00:00:00.000Z", logId: null, createdAt: "2026-01-01T00:01:00.000Z" })
    }
    const { emit } = collectEvents()
    const err = await runStep(PROJECT, "S-3.1", SESSION, USER, emit, { draftExecutor: vi.fn(), elicitExecutor: vi.fn(), message: "Gộp hai actor thợ cắt và thợ phụ thành Barber" }).catch((e: unknown) => e)
    expect((err as ApiError).code).toBe(CALL_LIMIT)
    const messages = db.sessions.find((s) => s._id === SESSION)!.messages as Array<{ role: string; content: string }>
    expect(messages.some((m) => m.role === "user" && m.content === "Gộp hai actor thợ cắt và thợ phụ thành Barber")).toBe(true)
  })
})

describe("step-runner: 2 tab - SPINE_VERSION_CONFLICT hoàn usage, không tiêu trần", () => {
  it("applyTransaction 409 khi ghi ops Draft ⇒ usage của lượt đó refunded, không tính calls_used", async () => {
    seedSpine()
    seedSession(true)

    vi.mocked(applyTransaction).mockImplementation(async (projectId, txn) => {
      if (txn.ops.some((op) => op.path.startsWith("actors["))) {
        throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác.", repo.SPINE_VERSION_CONFLICT)
      }
      return actualApplyTransaction(projectId, txn)
    })

    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async () => draftReply([{ op: "add", path: "actors[]", value: { id: "A03", name: "Conflicted", kind: "human", description: "x" } }]),
      renderDeps: renderStub()
    }
    const { emit } = collectEvents()

    const err = await runStep(PROJECT, "S-3.1", SESSION, USER, emit, deps).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe(repo.SPINE_VERSION_CONFLICT)

    const draftUsage = db.usages.filter((u) => u.step_id === "S-3.1" && u.call_kind === "draft")
    expect(draftUsage).toHaveLength(1)
    expect(draftUsage[0].state).toBe("refunded")
    const elicitUsage = db.usages.filter((u) => u.step_id === "S-3.1" && u.call_kind === "elicit")
    expect(elicitUsage[0]?.state).toBe("deducted")
    // Credit của lượt Draft được hoàn về ví (XREQ-local-1), lượt Elicit thì không.
    expect(refundDeductedCredit).toHaveBeenCalledTimes(1)
    expect(refundDeductedCredit).toHaveBeenCalledWith(expect.objectContaining({ userId: USER, actionType: "draft", amount: draftUsage[0].cost }))
  })
})

describe("step-runner: POST /answer", () => {
  it("submitAnswer resolves lượt chờ answer_needed đang treo; không có lượt chờ ⇒ false", () => {
    expect(submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q1", answer: "x" }] })).toBe(false)
  })

  it("F18: waitForAnswer/submitAnswer - elicit trả questions ⇒ answer_needed, submitAnswer từ ngoài đưa luồng tới gate_ready", async () => {
    seedSpine()
    seedSession(true)
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply("Bạn muốn actor nào?", [{ question: "Actor chính là ai?", header: undefined, options: [], multiple: false }]),
      draftExecutor: async () => draftReply([]),
      renderDeps: renderStub()
    }
    const { events, emit } = collectEvents()

    const runPromise = runStep(PROJECT, "S-3.1", SESSION, USER, emit, deps)

    // Chờ tới khi answer_needed thực sự được emit (không đoán độ trễ bằng setTimeout cố định).
    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) {
      await new Promise((r) => setTimeout(r, 0))
    }
    const answerNeeded = events.find((e) => e.type === "answer_needed")
    expect(answerNeeded).toBeTruthy()
    const questionId = (answerNeeded as Extract<StepEvent, { type: "answer_needed" }>).questions[0]!.id

    const accepted = submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: questionId, answer: "Người quản trị" }] })
    expect(accepted).toBe(true)

    await runPromise
    expect(events.some((e) => e.type === "gate_ready")).toBe(true)

    const session = db.sessions.find((s) => s._id === SESSION)!
    const userMsgs = (session.messages as { role: string; content: string }[]).filter((m) => m.role === "user")
    // Câu trả lời trên thẻ vào lịch sử chỉ có lựa chọn — câu hỏi đã nằm ở tin AI ngay trên
    expect(userMsgs.map((m) => m.content)).toContain("Người quản trị")
  })

  it("trả lời ngay khi answer_needed vừa phát (run-state chưa kịp lưu) ⇒ vẫn về đúng luồng đang chạy, không rơi sang lượt nền", async () => {
    seedSpine()
    seedSession(true)
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply("Bạn muốn actor nào?", [{ question: "Actor chính là ai?", header: undefined, options: [], multiple: false }]),
      draftExecutor: async () => draftReply([]),
      renderDeps: renderStub()
    }
    const events: StepEvent[] = []
    let acceptedAtEmit: boolean | null = null
    // FE trả lời ngay từ sự kiện SSE — trước khi runner kịp ghi `waiting_answer` và quay lại nghe
    const emit = (event: StepEvent): void => {
      events.push(event)
      if (event.type === "answer_needed" && acceptedAtEmit === null) {
        acceptedAtEmit = submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: event.questions[0]!.id, answer: "Người quản trị" }] })
      }
    }

    await runStep(PROJECT, "S-3.1", SESSION, USER, emit, deps)
    expect(acceptedAtEmit).toBe(true)
    expect(events[events.length - 1]?.type).toBe("gate_ready")
  })
})

describe("gate thất bại không xoá thẻ cổng (E2E FAP #2, #3)", () => {
  it("accept với base_version cũ ⇒ 409, run-state vẫn là gate kèm payload để reload còn chip duyệt", async () => {
    seedSpine()
    seedSession(true)
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async () => draftReply([{ op: "add", path: "actors[]", value: { id: "A90", name: "Z", kind: "human", description: "d" } }]),
      renderDeps: renderStub()
    }
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, deps)
    const before = await getRunState(PROJECT, "S-3.1")
    expect(before?.status).toBe("gate")

    const stale = (await repo.get(PROJECT))!.spine_version - 1
    await expect(gate(PROJECT, "S-3.1", USER, { action: "accept", base_version: stale })).rejects.toMatchObject({ code: repo.SPINE_VERSION_CONFLICT })

    const after = await getRunState(PROJECT, "S-3.1")
    expect(after?.status).toBe("gate")
    expect(after?.gate_payload).toEqual(before?.gate_payload)

    // Gate thành công thì lượt kết thúc như cũ
    await gate(PROJECT, "S-3.1", USER, { action: "accept", base_version: (await repo.get(PROJECT))!.spine_version })
    expect((await getRunState(PROJECT, "S-3.1"))?.status).toBe("done")
  })
})

describe("step-runner: mở lại bước đã accepted kèm tin chat (B7 reopen)", () => {
  it("soạn như gate revision (call kind revision + revision_request), không dựng lại từ đầu bằng draft", async () => {
    seedSpine()
    seedSession(true)
    const calls: { actionType: string; vars: Record<string, unknown> }[] = []
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async (actionType, input) => {
        calls.push({ actionType: String(actionType), vars: input.promptVariables as Record<string, unknown> })
        return draftReply([{ op: "add", path: "actors[]", value: { id: `A${70 + calls.length}`, name: `X${calls.length}`, kind: "human", description: "d" } }])
      },
      renderDeps: renderStub()
    }
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, deps)
    const record = await repo.get(PROJECT)
    await gate(PROJECT, "S-3.1", USER, { action: "accept", base_version: record!.spine_version })

    const message = "Chỉ đổi tên actor X1 thành Reviewer"
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, { ...deps, reopen: true, message })

    expect(calls[0].vars.call_kind).toBe("draft")
    expect(calls[1].vars.call_kind).toBe("revision")
    expect(calls[1].vars.revision_request).toBe(message)
  })

  it("lượt mở lại trước chết giữa chừng (bước còn in_progress) ⇒ chạy tiếp kèm tin chat vẫn là revision", async () => {
    seedSpine()
    seedSession(true)
    const kinds: unknown[] = []
    let failNext = false
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async (_actionType, input) => {
        kinds.push((input.promptVariables as Record<string, unknown>).call_kind)
        if (failNext) throw new AiActionError(402, "no credit", "INSUFFICIENT_CREDIT")
        return draftReply([{ op: "add", path: "actors[]", value: { id: `A${80 + kinds.length}`, name: `Y${kinds.length}`, kind: "human", description: "d" } }])
      },
      renderDeps: renderStub()
    }
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, deps)
    const record = await repo.get(PROJECT)
    await gate(PROJECT, "S-3.1", USER, { action: "accept", base_version: record!.spine_version })

    failNext = true
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, { ...deps, reopen: true, message: "sửa A" }).catch(() => undefined)
    expect((await repo.get(PROJECT))!.steps.find((s) => s.id === "S-3.1")?.status).not.toBe("accepted")

    failNext = false
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, { ...deps, message: "sửa A lần nữa" })
    expect(kinds).toEqual(["draft", "revision", "revision"])
  })
})

describe("step-runner: F1 - usage Elicit ghi TRƯỚC change nội dung đầu tiên vẫn được tính vào calls_used", () => {
  it("gate_ready.calls_used đếm cả elicit lẫn draft (bug cũ: mốc vòng = change first_seq, loại mất elicit)", async () => {
    seedSpine()
    seedSession(true)
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async () => draftReply([{ op: "add", path: "actors[]", value: { id: "A09", name: "X", kind: "human", description: "d" } }]),
      renderDeps: renderStub()
    }
    const { events, emit } = collectEvents()

    await runStep(PROJECT, "S-3.1", SESSION, USER, emit, deps)

    const gateReady = events.find((e) => e.type === "gate_ready") as Extract<StepEvent, { type: "gate_ready" }>
    expect(gateReady.calls_used).toBe(2) // elicit + draft — cả hai đều phải tính, không riêng draft
  })
})

describe("step-runner: FLF-449 cổng step vừa soạn chỉ còn Chấp nhận (chưa ưng thì chat)", () => {
  it("gate_ready.actions = accept + revision; không mời regenerate / accept_as_is, kể cả khi đã dùng hết lượt soạn lại", async () => {
    seedSpine()
    seedSession(true)
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async () => draftReply([{ op: "add", path: "actors[]", value: { id: "A09", name: "X", kind: "human", description: "d" } }]),
      renderDeps: renderStub()
    }
    const { events, emit } = collectEvents()
    await runStep(PROJECT, "S-3.1", SESSION, USER, emit, deps)
    const gateReady = events.find((e) => e.type === "gate_ready") as Extract<StepEvent, { type: "gate_ready" }>
    expect(gateReady.actions).toEqual(["accept", "revision"])
    // Client cũ vẫn gửi được `regenerate` / `accept_as_is` (giữ API, xem gate.service.test.ts); chỉ cổng không mời nữa
    const record = await repo.get(PROJECT)
    const accepted = await gate(PROJECT, "S-3.1", USER, { action: "accept_as_is", note: "client cũ", base_version: record!.spine_version })
    expect(accepted.step.status).toBe("accepted")
  })
})

describe("step-runner: khoá step theo lượt chạy (F2 + FLF-177 WP-4)", () => {
  it("hai runStep đồng thời cùng step ⇒ request thứ hai 409 STEP_NOT_RUNNABLE, không đụng model; request đầu chạy trọn vẹn", async () => {
    seedSpine()
    seedSession(true)
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async () => draftReply([]),
      renderDeps: renderStub()
    }
    const { events: events1, emit: emit1 } = collectEvents()
    const { emit: emit2 } = collectEvents()

    const p1 = runStep(PROJECT, "S-3.1", SESSION, USER, emit1, deps)
    const err2 = await runStep(PROJECT, "S-3.1", SESSION, USER, emit2, deps).catch((e: unknown) => e)

    expect(err2).toBeInstanceOf(ApiError)
    expect((err2 as ApiError).statusCode).toBe(409)
    expect((err2 as ApiError).code).toBe(STEP_NOT_RUNNABLE)

    await p1 // không ném — request đầu (giữ khoá) chạy trọn vẹn
    expect(events1.some((e) => e.type === "gate_ready")).toBe(true)
  })
})

describe("step-runner: trạng thái lượt chạy (FLF-177 BUG-05, BUG-07, BUG-32)", () => {
  it("phát stage theo từng giai đoạn và answer_received ngay khi nhận trả lời", async () => {
    seedSpine()
    seedSession(true)
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply("Hỏi", [{ question: "Actor chính là ai?", header: undefined, options: [], multiple: false }]),
      draftExecutor: async () => draftReply([]),
      renderDeps: renderStub()
    }
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, deps)

    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))
    // Đang chờ trả lời: run-state giữ câu hỏi để reload dựng lại đúng form (BUG-07)
    const waiting = await getRunState(PROJECT, "S-3.1")
    expect(waiting).toMatchObject({ status: "waiting_answer", stage: "ask" })
    expect(waiting?.questions).toHaveLength(1)

    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q1", answer: "Quản trị viên" }] })
    await run

    const stages = events.filter((e) => e.type === "stage").map((e) => (e as Extract<StepEvent, { type: "stage" }>).stage)
    expect(stages).toContain("intake")
    expect(stages).toContain("ask")
    expect(stages).toContain("draft")
    expect(stages).toContain("gate")
    // Stage soạn / kiểm kèm mục tài liệu step sở hữu; stage khác thì không có field
    const stageEvents = events.filter((e): e is Extract<StepEvent, { type: "stage" }> => e.type === "stage")
    expect(stageEvents.find((e) => e.stage === "draft")?.section_ids).toContain("fixed:2.1")
    expect(stageEvents.find((e) => e.stage === "check")?.section_ids).toContain("fixed:2.1")
    expect(stageEvents.find((e) => e.stage === "intake")?.section_ids).toBeUndefined()
    // BUG-32: trạng thái đổi ngay khi nhận trả lời, không đợi tới lượt draft
    const answerReceived = events.findIndex((e) => e.type === "answer_received")
    const firstDraft = events.findIndex((e) => e.type === "draft")
    expect(answerReceived).toBeGreaterThan(-1)
    expect(answerReceived).toBeLessThan(firstDraft)

    // Tới gate: khoá đã nhả, gate payload giữ lại để reload dựng lại thẻ duyệt
    const atGate = await getRunState(PROJECT, "S-3.1")
    expect(atGate).toMatchObject({ status: "gate", stage: "gate" })
    expect(atGate?.gate_payload).toMatchObject({ type: "gate_ready" })
    expect((atGate?.gate_payload as { no_change_reason?: string }).no_change_reason).toBeTruthy()
  })

  it("huỷ lượt đang chờ trả lời ⇒ nhả khoá, chạy lại được ngay (BUG-05)", async () => {
    seedSpine()
    seedSession(true)
    const controller = new AbortController()
    const deps: Partial<StepRunnerDeps> = {
      elicitExecutor: async () => elicitReply("Hỏi", [{ question: "Actor chính là ai?", header: undefined, options: [], multiple: false }]),
      draftExecutor: async () => draftReply([]),
      renderDeps: renderStub(),
      signal: controller.signal,
      abort: controller
    }
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, deps).catch((e: unknown) => e)
    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))

    const cancelled = await cancelRun(PROJECT, "S-3.1")
    expect(cancelled.cancelled).toBe(true)
    expect(controller.signal.aborted).toBe(true)
    expect(await run).toBeInstanceOf(ApiError)
    expect(await getRunState(PROJECT, "S-3.1")).toMatchObject({ status: "cancelled", error: null })

    // Chạy lại ngay, không phải chờ hết thời gian chờ trả lời
    const { events: events2, emit: emit2 } = collectEvents()
    await runStep(PROJECT, "S-3.1", SESSION, USER, emit2, { ...deps, signal: undefined, abort: undefined, elicitExecutor: async () => elicitReply() })
    expect(events2.some((e) => e.type === "gate_ready")).toBe(true)
  })
})

describe("step-runner: sổ quyết định (FLF-208 R4 - BUG-21)", () => {
  const askUptime = (topic = "uptime") =>
    elicitReply("Hỏi", [{ question: "Mức uptime mong muốn?", options: [], multiple: false, topic_key: topic } as never])

  const runAndAnswer = async (stepId: string, answer: string, elicit: () => ReturnType<typeof elicitReply>) => {
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, stepId, SESSION, USER, emit, {
      elicitExecutor: async () => elicit(),
      draftExecutor: async () => draftReply([]),
      renderDeps: renderStub()
    })
    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))
    if (events.some((e) => e.type === "answer_needed")) submitAnswer(PROJECT, stepId, SESSION, { answers: [{ question_id: "Q1", answer }] })
    await run
    return events
  }

  it("câu trả lời được ghi vào sổ; step sau hỏi lại cùng chủ đề thì câu hỏi bị bỏ", async () => {
    seedSpine()
    seedSession(true)

    await runAndAnswer("S-3.1", "99%", () => askUptime())
    const afterFirst = (await repo.get(PROJECT))!
    expect(afterFirst.decisions).toHaveLength(1)
    expect(afterFirst.decisions[0]).toMatchObject({ topic_key: "uptime", answer: "99%", step_id: "S-3.1" })

    // Step sau hỏi lại đúng chủ đề đó (kể cả dưới tên khác) ⇒ user không bị hỏi lần hai
    await gate(PROJECT, "S-3.1", USER, { action: "accept", base_version: afterFirst.spine_version })
    const events = await runAndAnswer("S-3.2", "99%", () => askUptime("availability"))
    expect(events.some((e) => e.type === "answer_needed")).toBe(false)
    expect(events.some((e) => e.type === "gate_ready")).toBe(true)
    expect((await repo.get(PROJECT))!.decisions).toHaveLength(1)
  })

  it("Spine đổi ở nơi khác trong lúc chờ user trả lời ⇒ vẫn ghi sổ và tới gate, không 409", async () => {
    seedSpine()
    seedSession(true)
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, {
      elicitExecutor: async () => askUptime(),
      draftExecutor: async () => draftReply([]),
      renderDeps: renderStub()
    })
    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))

    // User đổi chế độ duyệt ở menu AI trong lúc thẻ hỏi đang mở
    const current = (await repo.get(PROJECT))!
    await applyTransaction(PROJECT, { base_version: current.spine_version, ops: [{ op: "set", path: "project.review_mode", value: "strict" }], by: USER, step_id: null, reason: "đổi cách duyệt" })

    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q1", answer: "99%" }] })
    await run
    expect(events.some((e) => e.type === "error")).toBe(false)
    expect(events.some((e) => e.type === "gate_ready")).toBe(true)
    expect((await repo.get(PROJECT))!.decisions[0]).toMatchObject({ topic_key: "uptime", answer: "99%" })
  })
})

describe("step-runner: F8 - client đóng kết nối (AbortSignal)", () => {
  it("signal đã abort TRƯỚC khi gọi model ⇒ dừng ngay, không gọi elicit/draft", async () => {
    seedSpine()
    seedSession(true)
    const controller = new AbortController()
    controller.abort()
    const elicitExecutor = vi.fn()
    const draftExecutor = vi.fn()
    const { emit } = collectEvents()

    const err = await runStep(PROJECT, "S-3.1", SESSION, USER, emit, { elicitExecutor, draftExecutor, signal: controller.signal }).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe(STEP_NOT_RUNNABLE)
    expect(elicitExecutor).not.toHaveBeenCalled()
    expect(draftExecutor).not.toHaveBeenCalled()
  })
})

describe("step-runner: S-8.2 Document Assembly ghép tài liệu", () => {
  /** Mọi step đứng trước `stepId` accepted, để `nextStep()` trả đúng `stepId`. */
  const seedUpTo = (stepId: string) => {
    seedSpine()
    const spine = db.spines[0] as unknown as SpineT
    const all = orderedSteps(spine)
    spine.steps = all
      .slice(0, all.findIndex((s) => s.id === stepId))
      .map((s) => ({ id: s.id, status: "accepted" as const, first_seq: 1, last_seq: 1, accepted_at: "2026-01-01T00:00:00.000Z" }))
    spine.progress.current_phase = "S-8"
  }

  it("S-8.2 gọi assembleDocument ở spine_version hiện tại rồi mới phát gate_ready; không gọi model", async () => {
    seedUpTo("S-8.2")
    seedSession(true)
    const order: string[] = []
    const assembleDocument = vi.fn(async () => {
      order.push("assemble")
    })
    const draftExecutor = vi.fn()
    const elicitExecutor = vi.fn()
    const { events, emit } = collectEvents()

    await runStep(PROJECT, "S-8.2", SESSION, USER, (e) => {
      if (e.type === "gate_ready") order.push("gate_ready")
      emit(e)
    }, { assembleDocument, draftExecutor, elicitExecutor, renderDeps: renderStub() })

    const record = await repo.get(PROJECT)
    expect(assembleDocument).toHaveBeenCalledTimes(1)
    expect(assembleDocument).toHaveBeenCalledWith(PROJECT, record!.spine_version)
    expect(order).toEqual(["assemble", "gate_ready"])
    expect(events[events.length - 1]?.type).toBe("gate_ready")
    expect(draftExecutor).not.toHaveBeenCalled()
    expect(elicitExecutor).not.toHaveBeenCalled()
  })

  it("assemble lỗi ⇒ runStep ném lỗi, không phát gate_ready", async () => {
    seedUpTo("S-8.2")
    seedSession(true)
    const { events, emit } = collectEvents()
    const assembleDocument = vi.fn(async () => {
      throw new ApiError(404, "Không tìm thấy Spine của dự án", "SPINE_NOT_FOUND")
    })

    const err = await runStep(PROJECT, "S-8.2", SESSION, USER, emit, { assembleDocument, renderDeps: renderStub() }).catch((e: unknown) => e)
    expect((err as ApiError).code).toBe("SPINE_NOT_FOUND")
    expect(events.some((e) => e.type === "gate_ready")).toBe(false)
  })

  it("Screens Flow đã có mà cũ (vd quyền S-4.3 đổi actor của màn) ⇒ step đang chạy tự vẽ lại; không cũ ⇒ không vẽ", async () => {
    seedUpTo("S-8.3")
    seedSession(true)
    const spine = db.spines[0] as unknown as SpineT
    spine.screens.push({ id: "S01", feature_id: "F1", name: "Login", description: "", flow_to: [], is_popup: false, tabs: [], primary_function_id: null, queue_order: 1, detail_status: "placeholder" })
    spine.diagrams = spine.diagrams.filter((d) => d.kind !== "screen_flow")
    spine.diagrams.push({
      id: "D90", kind: "screen_flow", section: "fixed:3.1.1", owner_kind: null, owner_id: null,
      format: "puml", source: "@startuml\n@enduml\n", render_status: "ok", source_hash: "hash-truoc-khi-doi-quyen", rendered_at: "2026-01-01T00:00:00.000Z"
    })
    const { events, emit } = collectEvents()
    await runStep(PROJECT, "S-8.3", SESSION, USER, emit, { assembleDocument: vi.fn(async () => undefined), renderDeps: renderStub() })

    const renders = events.filter((e) => e.type === "render")
    expect(renders.length).toBeGreaterThan(0)
    const after = (await repo.get(PROJECT))!
    const { staleDiagrams } = await import("../diagram/diagram.service.js")
    expect(staleDiagrams(after).filter((d) => d.kind === "screen_flow")).toEqual([])
    expect(after.diagrams.some((d) => d.id === "D90" || d.id.startsWith("D90-"))).toBe(true)

    // Hình không cũ ⇒ không vẽ lại
    db.reset()
    seedUpTo("S-8.3")
    seedSession(true)
    const fresh = db.spines[0] as unknown as SpineT
    fresh.screens.push({ id: "S01", feature_id: "F1", name: "Login", description: "", flow_to: [], is_popup: false, tabs: [], primary_function_id: null, queue_order: 1, detail_status: "placeholder" })
    const { renderedDiagramHash } = await import("../spine/source-hash.js")
    fresh.diagrams = fresh.diagrams.filter((d) => d.kind !== "screen_flow")
    fresh.diagrams.push({
      id: "D90", kind: "screen_flow", section: "fixed:3.1.1", owner_kind: null, owner_id: null,
      format: "puml", source: "@startuml\n@enduml\n", render_status: "ok", source_hash: renderedDiagramHash(fresh, { kind: "screen_flow", owner_id: null }), rendered_at: "2026-01-01T00:00:00.000Z"
    })
    const again = collectEvents()
    await runStep(PROJECT, "S-8.3", SESSION, USER, again.emit, { assembleDocument: vi.fn(async () => undefined), renderDeps: renderStub() })
    expect(again.events.some((e) => e.type === "gate_ready")).toBe(true)
    expect(again.events.filter((e) => e.type === "render")).toEqual([])
  })

  it("FLF-247: vẽ hỏng ⇒ sự kiện render mang câu thường; Spine vẫn giữ lỗi gốc để debug", async () => {
    seedUpTo("S-8.3")
    seedSession(true)
    const spine = db.spines[0] as unknown as SpineT
    spine.screens.push({ id: "S01", feature_id: "F1", name: "Login", description: "", flow_to: [], is_popup: false, tabs: [], primary_function_id: null, queue_order: 1, detail_status: "placeholder" })
    spine.diagrams = spine.diagrams.filter((d) => d.kind !== "screen_flow")
    spine.diagrams.push({
      id: "D90", kind: "screen_flow", section: "fixed:3.1.1", owner_kind: null, owner_id: null,
      format: "puml", source: "@startuml\n@enduml\n", render_status: "ok", source_hash: "hash-truoc-khi-doi-quyen", rendered_at: "2026-01-01T00:00:00.000Z"
    })
    const { events, emit } = collectEvents()
    const renderDeps: Partial<DiagramServiceDeps> = {
      ...renderStub(),
      renderSvgPng: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:8080")
      }
    }
    await runStep(PROJECT, "S-8.3", SESSION, USER, emit, { assembleDocument: vi.fn(async () => undefined), renderDeps }).catch(() => undefined)

    const failed = events.filter((e) => e.type === "render" && e.render_status === "error")
    expect(failed.length).toBeGreaterThan(0)
    for (const event of failed) expect(event).toMatchObject({ error: "Chưa vẽ được sơ đồ này." })
    const after = (await repo.get(PROJECT))!
    expect(after.diagrams.some((d) => d.render_status === "error" && (d.error ?? "").includes("ECONNREFUSED"))).toBe(true)
  })

  it("step tất định khác (S-8.3) không ghép", async () => {
    seedUpTo("S-8.3")
    seedSession(true)
    const assembleDocument = vi.fn(async () => undefined)
    const { emit } = collectEvents()

    await runStep(PROJECT, "S-8.3", SESSION, USER, emit, { assembleDocument, renderDeps: renderStub() })
    expect(assembleDocument).not.toHaveBeenCalled()
  })
})

describe("step-runner: lượt chờ trả lời sống qua reload / rớt kết nối (FLF-222)", () => {
  const askTwo = () =>
    elicitReply("Hỏi", [
      { question: "Actor chính là ai?", options: [], multiple: false, topic_key: "primary_actor" } as never,
      { question: "Ai duyệt yêu cầu?", options: [], multiple: false, topic_key: "approver" } as never
    ])

  const waitFor = async (events: StepEvent[], type: StepEvent["type"]) => {
    for (let i = 0; i < 50 && !events.some((e) => e.type === type); i++) await new Promise((r) => setTimeout(r, 0))
  }

  it("đóng kết nối khi đang chờ ⇒ step không bị huỷ: run-state giữ waiting_answer + pending_answer, khoá đã nhả", async () => {
    seedSpine()
    seedSession(true)
    const controller = new AbortController()
    const draftExecutor = vi.fn(async () => draftReply([]))
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, {
      elicitExecutor: async () => askTwo(),
      draftExecutor,
      renderDeps: renderStub(),
      signal: controller.signal,
      abort: controller
    })
    await waitFor(events, "answer_needed")

    controller.abort() // reload / đóng tab: không kèm lý do huỷ
    await expect(run).resolves.toBeUndefined()

    const state = await getRunState(PROJECT, "S-3.1")
    expect(state).toMatchObject({ status: "waiting_answer", stage: "ask", error: null })
    expect(state?.questions).toHaveLength(2)
    expect(state?.pending_answer).toMatchObject({ kind: "step", unit: "S-3.1", session_id: SESSION })
    expect(state?.pending_answer?.asked.map((q) => q.topic_key)).toEqual(["primary_actor", "approver"])
    expect(new Date(state!.locked_until).getTime()).toBeLessThanOrEqual(Date.now())
    expect((await repo.get(PROJECT))!.steps.find((s) => s.id === "S-3.1")?.status).toBe("in_progress")
    expect(events.some((e) => e.type === "error" || e.type === "gate_ready")).toBe(false)
    expect(draftExecutor).not.toHaveBeenCalled()
    // Không còn Promise chờ trong bộ nhớ ⇒ lượt sống không nhận câu trả lời nữa, `/answer` phải đi đường run-state
    expect(submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q1", answer: "x" }] })).toBe(false)
  })

  it("đóng kết nối lúc AI đang soạn ⇒ vẫn huỷ như cũ (F8): interrupted, không để lại lượt chờ", async () => {
    seedSpine()
    seedSession(true)
    const controller = new AbortController()
    const draftExecutor = vi.fn(async () => draftReply([]))
    const { emit } = collectEvents()

    // Không hỏi gì ⇒ đi thẳng tới Draft; kết nối đóng ngay sau lượt elicit
    const err = await runStep(PROJECT, "S-3.1", SESSION, USER, emit, {
      elicitExecutor: async () => {
        controller.abort()
        return elicitReply()
      },
      draftExecutor,
      renderDeps: renderStub(),
      signal: controller.signal,
      abort: controller
    }).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe(STEP_NOT_RUNNABLE)
    expect(draftExecutor).not.toHaveBeenCalled()
    const state = await getRunState(PROJECT, "S-3.1")
    expect(state).toMatchObject({ status: "interrupted", pending_answer: null })
  })
})

describe("step-runner: /answer chạy tiếp lượt chờ đã tách, từ sau Elicit (FLF-222)", () => {
  const askTwo = () =>
    elicitReply("Hỏi", [
      { question: "Actor chính là ai?", options: [], multiple: false, topic_key: "primary_actor" } as never,
      { question: "Mức uptime mong muốn?", options: [{ label: "99%" }, { label: "99.9%" }], multiple: false, topic_key: "uptime" } as never
    ])
  const addActor = () => draftReply([{ op: "add", path: "actors[]", value: { id: "A09", name: "Quản trị viên", kind: "human", description: "d" } }])

  /** Chạy S-3.1 tới lúc hỏi; `leave` giả lập cách kết nối mất: reload (abort) hoặc BE restart (mất bộ nhớ). */
  const runUntilAsked = async (leave: "reload" | "restart") => {
    const controller = new AbortController()
    const elicitExecutor = vi.fn(async () => askTwo())
    const draftExecutor = vi.fn<StepRunnerDeps["draftExecutor"]>(async () => addActor())
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, { elicitExecutor, draftExecutor, renderDeps: renderStub(), signal: controller.signal, abort: controller })
    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))
    if (leave === "reload") {
      controller.abort()
      await run
    } else {
      dropPendingAnswers() // tiến trình chết: Promise chờ biến mất, run-state ở DB còn nguyên
    }
    return { elicitExecutor, draftExecutor }
  }

  const answerAndFinish = async (draftExecutor: StepRunnerDeps["draftExecutor"]) => {
    const answers = [
      { question_id: "Q1", answer: "Quản trị viên" },
      { question_id: "Q2", answer: "99.9%" }
    ]
    expect(submitAnswer(PROJECT, "S-3.1", SESSION, { answers }), "không còn lượt đang nghe").toBe(false)
    const pending = await pendingAnswerFor(PROJECT, "S-3.1", SESSION, { answers })
    const { done } = await resumeWaitingStep(PROJECT, "S-3.1", USER, pending, { answers }, { draftExecutor, renderDeps: renderStub() })
    // `/answer` trả ngay: lượt nền đang giữ khoá
    expect((await getRunState(PROJECT, "S-3.1"))?.status).toBe("running")
    await done
  }

  it.each(["reload", "restart"] as const)("%s giữa lúc chờ ⇒ trả lời được, tới gate, không gọi elicit lần 2", async (leave) => {
    seedSpine()
    seedSession(true)
    const { elicitExecutor, draftExecutor } = await runUntilAsked(leave)

    await answerAndFinish(draftExecutor)

    const state = await getRunState(PROJECT, "S-3.1")
    expect(state).toMatchObject({ status: "gate", stage: "gate", pending_answer: null, questions: null, error: null })
    expect(state?.gate_payload).toMatchObject({ type: "gate_ready", step_id: "S-3.1", wrote_ops: true })
    const kinds = (state?.events as StepEvent[]).map((e) => e.type)
    expect(kinds).toContain("answer_received")
    expect(kinds).toContain("ops_applied")

    expect(elicitExecutor).toHaveBeenCalledTimes(1)
    expect(db.usages.filter((u) => u.call_kind === "elicit")).toHaveLength(1)
    // Lượt soạn thấy đủ câu hỏi + câu trả lời
    const draftInput = draftExecutor.mock.calls[0]![1] as { promptVariables: Record<string, unknown> }
    expect(JSON.stringify(draftInput.promptVariables)).toContain("Actor chính là ai? → Quản trị viên")

    const spine = (await repo.get(PROJECT))!
    expect(spine.actors.map((a) => a.id)).toContain("A09")
    expect(spine.decisions.map((d) => d.topic_key)).toContain("uptime")
    const userMsgs = (db.sessions[0].messages as { role: string; content: string }[]).filter((m) => m.role === "user").map((m) => m.content)
    expect(userMsgs).toEqual(["Quản trị viên\n99.9%"])
  })

  it("question_id lạ, session khác, hay step không đang chờ ⇒ 409 STEP_NOT_RUNNABLE, không chạy gì", async () => {
    seedSpine()
    seedSession(true)
    await expect(pendingAnswerFor(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q1", answer: "x" }] })).rejects.toMatchObject({ statusCode: 409, code: STEP_NOT_RUNNABLE })

    await runUntilAsked("reload")
    await expect(pendingAnswerFor(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q9", answer: "x" }] })).rejects.toMatchObject({ code: STEP_NOT_RUNNABLE })
    await expect(pendingAnswerFor(PROJECT, "S-3.1", "sess-khac", { answers: [{ question_id: "Q1", answer: "x" }] })).rejects.toMatchObject({ code: STEP_NOT_RUNNABLE })
    await expect(pendingAnswerFor(PROJECT, "S-3.1", SESSION, { answers: [] })).rejects.toMatchObject({ code: STEP_NOT_RUNNABLE })
    expect((await getRunState(PROJECT, "S-3.1"))?.status).toBe("waiting_answer")
  })

  it("hai /answer cùng lúc ⇒ chỉ một lượt chạy tiếp, lượt sau 409", async () => {
    seedSpine()
    seedSession(true)
    const { draftExecutor } = await runUntilAsked("reload")
    const answers = [
      { question_id: "Q1", answer: "Quản trị viên" },
      { question_id: "Q2", answer: "99%" }
    ]
    const pending = await pendingAnswerFor(PROJECT, "S-3.1", SESSION, { answers })

    const first = await resumeWaitingStep(PROJECT, "S-3.1", USER, pending, { answers }, { draftExecutor, renderDeps: renderStub() })
    await expect(resumeWaitingStep(PROJECT, "S-3.1", USER, pending, { answers }, { draftExecutor, renderDeps: renderStub() })).rejects.toMatchObject({ code: STEP_NOT_RUNNABLE })
    await first.done
    expect(draftExecutor).toHaveBeenCalledTimes(1)
  })

  it("lượt nền lỗi ⇒ run-state interrupted kèm lỗi, không ném ra ngoài request", async () => {
    seedSpine()
    seedSession(true)
    await runUntilAsked("reload")
    const answers = [
      { question_id: "Q1", answer: "Quản trị viên" },
      { question_id: "Q2", answer: "99%" }
    ]
    const pending = await pendingAnswerFor(PROJECT, "S-3.1", SESSION, { answers })
    const failing = vi.fn(async () => {
      throw new ApiError(502, "provider chết", "AI_PROVIDER_ERROR")
    })

    const { done } = await resumeWaitingStep(PROJECT, "S-3.1", USER, pending, { answers }, { draftExecutor: failing, renderDeps: renderStub() })
    await expect(done).resolves.toBeUndefined()
    expect(await getRunState(PROJECT, "S-3.1")).toMatchObject({ status: "interrupted", error: { code: "AI_PROVIDER_ERROR" } })
  })
})

describe("resume sau khi step chết giữa chừng / đang chờ trả lời (FLF-222)", () => {
  const addActor = (id: string) => draftReply([{ op: "add", path: "actors[]", value: { id, name: `Actor ${id}`, kind: "human", description: "d" } }])
  const actorIds = async () => (await repo.get(PROJECT))!.actors.map((a) => a.id)

  /** Lượt chạy lại ghi xong nội dung rồi chết (mất kết nối / tiến trình) TRƯỚC khi kịp ghi dải seq của vòng. */
  const runRoundThatDies = (deps: Partial<StepRunnerDeps>) => {
    vi.mocked(applyTransaction).mockImplementation(async (projectId, txn) => {
      if (txn.reason === "step-runner: cập nhật dải seq") throw new Error("tiến trình chết giữa chừng")
      return actualApplyTransaction(projectId, txn)
    })
    return runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, deps)
      .catch((e: unknown) => e)
      .finally(() => vi.mocked(applyTransaction).mockImplementation(actualApplyTransaction))
  }

  it("đang ở cổng chốt rồi reload ⇒ /resume không revert, nội dung còn nguyên và Duyệt được ngay", async () => {
    seedSpine()
    seedSession(true)
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, { elicitExecutor: async () => elicitReply(), draftExecutor: async () => addActor("A09"), renderDeps: renderStub() })
    expect((await getRunState(PROJECT, "S-3.1"))?.status).toBe("gate")

    const result = await resumeProject(PROJECT, USER)

    expect(result.reverted_step).toBeNull()
    expect(await actorIds()).toContain("A09")
    const accepted = await gate(PROJECT, "S-3.1", USER, { action: "accept", base_version: (await repo.get(PROJECT))!.spine_version })
    expect(accepted.step.status).toBe("accepted")
  })

  it("tới gate rồi chạy lại step, lượt mới chết lúc soạn ⇒ /resume revert sạch cả hai lượt (trước: 422 revert_conflict ở elicit_turns)", async () => {
    seedSpine()
    seedSession(true)
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, { elicitExecutor: async () => elicitReply(), draftExecutor: async () => addActor("A09"), renderDeps: renderStub() })
    // Lượt 2 ghi thêm nội dung rồi mất kết nối trước khi tới gate: phần nó ghi nằm SAU last_seq của lượt 1
    let drafted = 0
    const err = await runRoundThatDies({
      elicitExecutor: async () => elicitReply(),
      draftExecutor: async () => {
        drafted++
        return addActor("A10")
      },
      renderDeps: renderStub()
    })
    expect(err).toBeInstanceOf(Error)
    expect(drafted).toBe(1)
    expect(await actorIds()).toEqual(expect.arrayContaining(["A09", "A10"]))

    const result = await resumeProject(PROJECT, USER)

    expect(result.reverted_step).toBe("S-3.1")
    expect(await actorIds()).toEqual(["A01"])
    expect((await repo.get(PROJECT))!.steps.find((s) => s.id === "S-3.1")).toMatchObject({ status: "pending", first_seq: null, last_seq: null })
  })

  it("gate revision nới dải qua cờ recompute + sổ sách ⇒ /resume revert sạch (trước: 422 CHANGE_RANGE_INVALID)", async () => {
    seedSpine()
    seedSession(true)
    const deps = { elicitExecutor: async () => elicitReply(), draftExecutor: async () => addActor("A09"), renderDeps: renderStub() }
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, deps)
    await gate(PROJECT, "S-3.1", USER, { action: "revision", note: "thêm actor", base_version: (await repo.get(PROJECT))!.spine_version }, { ...deps, draftExecutor: async () => addActor("A10") })
    expect(db.changes.some((c) => c.step_id === null && String(c.path).startsWith("flags["))).toBe(true)

    const result = await resumeProject(PROJECT, USER)

    expect(result.reverted_step).toBe("S-3.1")
    expect(await actorIds()).toEqual(["A01"])
  })

  it("user sửa tay nội dung xen giữa lượt chạy lại ⇒ vẫn 422 CHANGE_RANGE_INVALID, không revert (F13)", async () => {
    seedSpine()
    seedSession(true)
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, { elicitExecutor: async () => elicitReply(), draftExecutor: async () => addActor("A09"), renderDeps: renderStub() })
    const current = (await repo.get(PROJECT))!
    await applyTransaction(PROJECT, { base_version: current.spine_version, ops: [{ op: "add", path: "actors[]", value: { id: "A77", name: "Sửa tay", kind: "human", description: "ngoài step" } }], by: USER, step_id: null, reason: "user /changes" })
    await runRoundThatDies({ elicitExecutor: async () => elicitReply(), draftExecutor: async () => addActor("A10"), renderDeps: renderStub() })

    const err = await resumeProject(PROJECT, USER).catch((e: unknown) => e)
    expect(err).toMatchObject({ statusCode: 422, code: "CHANGE_RANGE_INVALID" })
    expect(await actorIds()).toEqual(expect.arrayContaining(["A09", "A10", "A77"]))
  })

  it("step đang chờ trả lời (đã tách) ⇒ /resume không revert, /answer sau đó vẫn chạy tiếp tới gate", async () => {
    seedSpine()
    seedSession(true)
    // Lượt 1 tới gate để step có dải seq — đúng cảnh reload của ticket: chạy lại, hỏi, rồi F5
    await runStep(PROJECT, "S-3.1", SESSION, USER, collectEvents().emit, { elicitExecutor: async () => elicitReply(), draftExecutor: async () => addActor("A09"), renderDeps: renderStub() })
    const controller = new AbortController()
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, {
      elicitExecutor: async () => elicitReply("Hỏi", [{ question: "Thêm actor nào?", options: [], multiple: false, topic_key: "extra_actor" } as never]),
      draftExecutor: async () => addActor("A10"),
      renderDeps: renderStub(),
      signal: controller.signal,
      abort: controller
    })
    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))
    controller.abort()
    await run

    const result = await resumeProject(PROJECT, USER)
    expect(result.reverted_step).toBeNull()
    expect(await actorIds()).toContain("A09")
    expect((await repo.get(PROJECT))!.steps.find((s) => s.id === "S-3.1")?.status).toBe("in_progress")

    const answers = [{ question_id: "Q1", answer: "Kế toán" }]
    const pending = await pendingAnswerFor(PROJECT, "S-3.1", SESSION, { answers })
    const { done } = await resumeWaitingStep(PROJECT, "S-3.1", USER, pending, { answers }, { draftExecutor: async () => addActor("A10"), renderDeps: renderStub() })
    await done
    expect(await getRunState(PROJECT, "S-3.1")).toMatchObject({ status: "gate" })
    expect(await actorIds()).toEqual(expect.arrayContaining(["A09", "A10"]))
  })
})

describe("step-runner: chat tự do khi đang chờ trả lời (FLF-221)", () => {
  const ASK = [
    { question: "Actor chính là ai?", options: [], multiple: false, topic_key: "primary_actor" },
    { question: "Mức uptime mong muốn?", options: [{ label: "99.9% (Khuyến nghị)" }, { label: "99%" }], multiple: false, topic_key: "uptime" }
  ] as never as ElicitOutput["questions"]

  const chatReply = (reply: string, settled: { topic_key: string; answer: string }[]): AiActionResult<ElicitOutput> => ({
    ...elicitReply(reply),
    data: { reply, questions: [], settled }
  })

  const waitCount = async (events: StepEvent[], type: StepEvent["type"], n: number) => {
    for (let i = 0; i < 200 && events.filter((e) => e.type === type).length < n; i++) await new Promise((r) => setTimeout(r, 0))
  }

  /** Chạy S-3.1 tới lượt hỏi đầu; `chat` là lời AI cho mỗi lượt chat tự do theo thứ tự. */
  const start = (chat: AiActionResult<ElicitOutput>[], extra: Partial<StepRunnerDeps> = {}) => {
    const turns = [...chat]
    const chatPrompts: Record<string, unknown>[] = []
    const elicitExecutor = vi.fn(async (input: { promptVariables?: Record<string, unknown> }) => {
      if (input.promptVariables?.chat_turn) {
        chatPrompts.push(input.promptVariables)
        return turns.shift() ?? chatReply("ok", [])
      }
      return elicitReply("Hỏi", ASK)
    })
    const draftExecutor = vi.fn<StepRunnerDeps["draftExecutor"]>(async () => draftReply([]))
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, { elicitExecutor: elicitExecutor as never, draftExecutor, renderDeps: renderStub(), ...extra })
    return { run, events, elicitExecutor, draftExecutor, chatPrompts }
  }

  const decisionsOf = async () => (await repo.get(PROJECT))!.decisions.filter((d) => d.superseded_by === null)

  it("tin nhắn trả lời 1/2 câu ⇒ 1 decision, hỏi lại đúng câu còn chờ (id ổn định), AI nhắc câu còn chờ", async () => {
    seedSpine()
    seedSession(true)
    const s = start([chatReply("Đã ghi uptime 99%. Còn câu về actor chính nhé.", [{ topic_key: "uptime", answer: "99%" }])])
    await waitCount(s.events, "answer_needed", 1)
    expect(submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "Uptime 99% là đủ cho tụi mình" })).toBe(true)
    await waitCount(s.events, "answer_needed", 2)

    const again = s.events.filter((e) => e.type === "answer_needed")[1] as Extract<StepEvent, { type: "answer_needed" }>
    expect(again.questions.map((q) => q.id)).toEqual(["Q_primary_actor"])
    expect((await decisionsOf()).map((d) => [d.topic_key, d.answer])).toEqual([["uptime", "99%"]])
    expect(s.events.some((e) => e.type === "elicit" && e.delta.includes("Còn câu về actor"))).toBe(true)
    // Lượt chat thấy câu đang chờ và tin nhắn của user
    expect(s.chatPrompts[0]).toMatchObject({ user_message: "Uptime 99% là đủ cho tụi mình" })
    expect(JSON.stringify(s.chatPrompts[0].pending_questions)).toContain("Q_uptime")

    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q_primary_actor", answer: "Quản trị viên" }] })
    await s.run
    expect(s.events.some((e) => e.type === "gate_ready")).toBe(true)
    const userMsgs = (db.sessions[0].messages as { role: string; content: string }[]).filter((m) => m.role === "user").map((m) => m.content)
    expect(userMsgs).toEqual(["Uptime 99% là đủ cho tụi mình", "Quản trị viên"])
  })

  it("FLF-472 (phần D): model chốt câu uptime nhưng vẫn viết lại câu đó trong questions ⇒ không hỏi lại, chỉ còn câu actor", async () => {
    seedSpine()
    seedSession(true)
    const rewrittenUptime = {
      question: "Mức uptime mong muốn là bao nhiêu phần trăm?",
      options: [{ label: "99.9% (Khuyến nghị)" }, { label: "99%" }],
      multiple: false,
      topic_key: "uptime"
    } as never as ElicitOutput["questions"][number]
    const s = start([
      {
        ...elicitReply("Đã ghi uptime 99%."),
        data: { reply: "Đã ghi uptime 99%.", questions: [rewrittenUptime], settled: [{ topic_key: "uptime", answer: "99%" }] }
      }
    ])
    await waitCount(s.events, "answer_needed", 1)
    expect(submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "Uptime 99% là đủ cho tụi mình" })).toBe(true)
    await waitCount(s.events, "answer_needed", 2)

    const again = s.events.filter((e) => e.type === "answer_needed")[1] as Extract<StepEvent, { type: "answer_needed" }>
    expect(again.questions.map((q) => q.id)).toEqual(["Q_primary_actor"])
  })

  it("B-0.1 chưa có ý tưởng: tin nhắn kể ý tưởng đóng mọi câu gợi mở, không hỏi lại, đi soạn luôn", async () => {
    const spine = structuredClone(MINIMAL)
    spine.steps = []
    spine.addendum = []
    spine.project.vision = null
    spine.progress.current_phase = "B-0"
    spine.progress.current_step = "B-0.1"
    db.spines[0] = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, projectId: PROJECT, ...spine }
    seedSession(true)
    const IDEA_ASK = [
      { question: "Việc gì hay làm bạn mất thời gian?", options: [], multiple: false, topic_key: "pain_point" },
      { question: "Ai gặp vấn đề đó?", options: [], multiple: false, topic_key: "who_and_today" }
    ] as never as ElicitOutput["questions"]
    const elicitExecutor = vi.fn(async (input: { promptVariables?: Record<string, unknown> }) =>
      input.promptVariables?.chat_turn ? chatReply("ok", []) : elicitReply("Mình gợi ý vài câu", IDEA_ASK)
    )
    const draftExecutor = vi.fn<StepRunnerDeps["draftExecutor"]>(async () => draftReply([]))
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "B-0.1", SESSION, USER, emit, { elicitExecutor: elicitExecutor as never, draftExecutor, renderDeps: renderStub(), intent: "no_idea" })
    await waitCount(events, "answer_needed", 1)
    submitAnswer(PROJECT, "B-0.1", SESSION, { answers: [], message: "Tôi cần một web tạo tài liệu SRS thay vì trao đổi trên chat" })
    await run

    expect(events.filter((e) => e.type === "answer_needed")).toHaveLength(1)
    expect(elicitExecutor.mock.calls.some(([input]) => (input as { promptVariables?: { chat_turn?: boolean } }).promptVariables?.chat_turn)).toBe(false)
    expect(JSON.stringify(draftExecutor.mock.calls[0])).toContain("Tôi cần một web tạo tài liệu SRS")
    expect(events.some((e) => e.type === "gate_ready")).toBe(true)
  })

  it("B-0.1 chạy bằng tin kể ý tưởng: câu trả lời sau đó đi qua lượt chat, không gán nguyên tin cho mọi câu", async () => {
    const spine = structuredClone(MINIMAL)
    spine.steps = []
    spine.addendum = []
    spine.project.vision = null
    spine.progress.current_phase = "B-0"
    spine.progress.current_step = "B-0.1"
    db.spines[0] = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, projectId: PROJECT, ...spine }
    seedSession(true)
    const ASK = [
      { question: "Hiện quy trình đặt lịch đang làm thế nào?", options: [], multiple: false, topic_key: "current_process" },
      { question: "Khó khăn lớn nhất là gì?", options: [], multiple: false, topic_key: "pain_point" }
    ] as never as ElicitOutput["questions"]
    const elicitExecutor = vi.fn(async (input: { promptVariables?: Record<string, unknown> }) =>
      input.promptVariables?.chat_turn ? chatReply("Rõ", []) : elicitReply("Mình hỏi thêm chút", ASK)
    )
    const draftExecutor = vi.fn<StepRunnerDeps["draftExecutor"]>(async () => draftReply([]))
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "B-0.1", SESSION, USER, emit, {
      elicitExecutor: elicitExecutor as never,
      draftExecutor,
      renderDeps: renderStub(),
      message: "Bệnh viện tỉnh cần phần mềm quản lý khám ngoại trú"
    })
    await waitCount(events, "answer_needed", 1)
    submitAnswer(PROJECT, "B-0.1", SESSION, { answers: [], message: "bn xếp hàng từ sáng sớm lấy số" })
    await waitCount(events, "answer_needed", 2)
    expect(elicitExecutor.mock.calls.some(([input]) => (input as { promptVariables?: { chat_turn?: boolean } }).promptVariables?.chat_turn)).toBe(true)
    const again = events.filter((e) => e.type === "answer_needed")[1] as Extract<StepEvent, { type: "answer_needed" }>
    submitAnswer(PROJECT, "B-0.1", SESSION, { answers: again.questions.map((q) => ({ question_id: q.id, answer: "ok" })) })
    await run
  })

  it("FLF-398: tệp đính kèm cùng câu trả lời (tải sau lượt hỏi) ⇒ lượt chat nhận nội dung tài liệu mới, không phải (none)", async () => {
    const spine = structuredClone(MINIMAL)
    spine.steps = []
    spine.addendum = []
    spine.project.vision = null
    spine.progress.current_phase = "B-0"
    spine.progress.current_step = "B-0.1"
    db.spines[0] = { _id: crypto.randomUUID(), projectId: PROJECT, ...spine }
    seedSession(true)
    // Chỉ lượt chat (có `since`) mới thấy tài liệu mới; lượt hỏi đầu không có tài liệu
    vi.mocked(buildDocumentContext).mockClear()
    vi.mocked(buildDocumentContext).mockImplementation(async (request) =>
      request.since
        ? { contextText: "[D3-P01] Quy trình khám ngoại trú: bệnh nhân lấy số từ 5 giờ sáng.", tokenCount: 20, documentsUsed: 1, usedSummary: false, mode: "none" as const, chunksUsed: 0, fullTokens: 0 }
        : { contextText: "", tokenCount: 0, documentsUsed: 0, usedSummary: false, mode: "none" as const, chunksUsed: 0, fullTokens: 0 }
    )
    const ASK = [{ question: "Hiện quy trình đang làm thế nào?", options: [], multiple: false, topic_key: "current_process" }] as never as ElicitOutput["questions"]
    const elicitExecutor = vi.fn(async (input: { promptVariables?: Record<string, unknown> }) =>
      input.promptVariables?.chat_turn ? chatReply("Đã đọc tài liệu", []) : elicitReply("Mình hỏi thêm chút", ASK)
    )
    const { events, emit } = collectEvents()
    const before = Date.now()
    const run = runStep(PROJECT, "B-0.1", SESSION, USER, emit, {
      elicitExecutor: elicitExecutor as never,
      draftExecutor: vi.fn<StepRunnerDeps["draftExecutor"]>(async () => draftReply([])),
      renderDeps: renderStub(),
      message: "Bệnh viện tỉnh cần phần mềm quản lý khám ngoại trú"
    })
    await waitCount(events, "answer_needed", 1)
    submitAnswer(PROJECT, "B-0.1", SESSION, { answers: [], message: "[Đính kèm tài liệu]" })
    await waitCount(events, "answer_needed", 2)

    const chat = elicitExecutor.mock.calls.map(([input]) => (input as { promptVariables: Record<string, unknown> }).promptVariables).find((v) => v.chat_turn)
    expect(chat?.documents).toContain("bệnh nhân lấy số từ 5 giờ sáng")
    const sinceCall = vi.mocked(buildDocumentContext).mock.calls.find((c) => c[0].since)
    expect(sinceCall?.[0].stepId).toBe("B-0.1")
    expect(sinceCall![0].since!.getTime()).toBeGreaterThanOrEqual(before)

    const again = events.filter((e) => e.type === "answer_needed")[1] as Extract<StepEvent, { type: "answer_needed" }>
    submitAnswer(PROJECT, "B-0.1", SESSION, { answers: again.questions.map((q) => ({ question_id: q.id, answer: "ok" })) })
    await run
    vi.mocked(buildDocumentContext).mockImplementation(async () => ({ contextText: "", tokenCount: 0, documentsUsed: 0, usedSummary: false, mode: "none" as const, chunksUsed: 0, fullTokens: 0 }))
  })

  it("AI viết lại câu còn chờ theo tin nhắn ⇒ hỏi bản mới, không hỏi lại nguyên văn", async () => {
    seedSpine()
    seedSession(true)
    const revised = [{ question: "Lễ tân hay quản lý là người dùng chính?", options: [], multiple: false, topic_key: "primary_actor" }] as never as ElicitOutput["questions"]
    const s = start([{ ...chatReply("Đã ghi uptime 99%.", [{ topic_key: "uptime", answer: "99%" }]), data: { reply: "Đã ghi uptime 99%.", questions: revised, settled: [{ topic_key: "uptime", answer: "99%" }] } }])
    await waitCount(s.events, "answer_needed", 1)
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "Uptime 99%, người dùng là nhân viên quầy" })
    await waitCount(s.events, "answer_needed", 2)
    const again = s.events.filter((e) => e.type === "answer_needed")[1] as Extract<StepEvent, { type: "answer_needed" }>
    expect(again.questions.map((q) => q.text)).toEqual(["Lễ tân hay quản lý là người dùng chính?"])
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: again.questions[0].id, answer: "Lễ tân" }] })
    await s.run
  })

  it("tin nhắn lạc đề ⇒ 0 decision, vẫn chờ đủ 2 câu", async () => {
    seedSpine()
    seedSession(true)
    const s = start([chatReply("Câu hỏi hay! Nhưng mình vẫn cần biết actor chính và uptime.", [])])
    await waitCount(s.events, "answer_needed", 1)
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "Phần mềm này có chạy trên iPad không?" })
    await waitCount(s.events, "answer_needed", 2)
    const again = s.events.filter((e) => e.type === "answer_needed")[1] as Extract<StepEvent, { type: "answer_needed" }>
    // Cả hai câu vẫn chờ; thẻ chỉ mang nhóm cùng loại với câu đầu (FLF-355)
    expect(again.questions.map((q) => q.id)).toEqual(["Q_primary_actor"])
    expect(await decisionsOf()).toEqual([])
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q_primary_actor", answer: "Lễ tân" }, { question_id: "Q_uptime", answer: "99%" }] })
    await s.run
  })

  it("FLF-355: lượt trộn ⇒ hỏi câu mở trước, trả lời xong mới hỏi câu chọn (không gọi model), rồi tới gate", async () => {
    seedSpine()
    seedSession(true)
    const s = start([])
    await waitCount(s.events, "answer_needed", 1)
    const first = s.events.find((e) => e.type === "answer_needed") as Extract<StepEvent, { type: "answer_needed" }>
    expect(first.questions.map((q) => q.id)).toEqual(["Q_primary_actor"])

    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q_primary_actor", answer: "Lễ tân" }] })
    await waitCount(s.events, "answer_needed", 2)
    const second = s.events.filter((e) => e.type === "answer_needed")[1] as Extract<StepEvent, { type: "answer_needed" }>
    expect(second.questions.map((q) => q.id)).toEqual(["Q_uptime"])
    expect(second.questions[0].options?.length).toBe(2)
    expect(s.events.some((e) => e.type === "elicit" && e.delta === "Cảm ơn bạn. Mình hỏi thêm mấy câu nữa nhé:")).toBe(true)
    expect(s.chatPrompts).toEqual([])

    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q_uptime", answer: "99%" }] })
    await s.run
    expect(s.events.some((e) => e.type === "gate_ready")).toBe(true)
    expect((await decisionsOf()).map((d) => d.topic_key)).toContain("uptime")
    // Lịch sử: mỗi lượt hỏi một tin AI chỉ chứa nhóm câu của lượt đó
    const aiAsks = (db.sessions[0].messages as { role: string; content: string }[])
      .filter((m) => m.role === "ai" && m.content.startsWith("{"))
      .map((m) => (JSON.parse(m.content) as { questions: { question: string }[] }).questions.map((q) => q.question))
    expect(aiAsks).toEqual([["Actor chính là ai?"], ["Mức uptime mong muốn?"]])
  })

  it("settled không khớp nhãn option ⇒ bỏ; câu mở chỉ ghi trích đoạn đã kiểm của tin user, câu model diễn lại ⇒ vẫn chờ", async () => {
    seedSpine()
    seedSession(true)
    const s = start([
      chatReply("Ghi nhận.", [
        { topic_key: "uptime", answer: "99.5%" },
        { topic_key: "primary_actor", answer: "Receptionist (model paraphrase)" },
        { topic_key: "not_asked", answer: "x" }
      ]),
      chatReply("Rõ.", [{ topic_key: "primary_actor", answer: "lễ tân" }])
    ])
    await waitCount(s.events, "answer_needed", 1)
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "Người dùng chính là lễ tân" })
    await waitCount(s.events, "answer_needed", 2)
    expect(await decisionsOf()).toEqual([])
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "Người dùng chính là lễ tân" })
    await waitCount(s.events, "answer_needed", 3)
    expect((await decisionsOf()).map((d) => [d.topic_key, d.answer])).toEqual([["primary_actor", "lễ tân"]])
    const askedEvents = s.events.filter((e) => e.type === "answer_needed") as Extract<StepEvent, { type: "answer_needed" }>[]
    expect(askedEvents[1].questions.map((q) => q.id)).toEqual(["Q_primary_actor"])
    expect(askedEvents[2].questions.map((q) => q.id)).toEqual(["Q_uptime"])
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: "Q_uptime", answer: "99.9% (Khuyến nghị)" }] })
    await s.run
  })

  it("ngân sách sát trần ⇒ không gọi thêm lượt chat, đi thẳng tới lượt soạn, không lỗi CALL_LIMIT", async () => {
    seedSpine()
    seedSession(true)
    let seeded = false
    const s = start([], {
      elicitExecutor: (async (input: { promptVariables?: Record<string, unknown> }) => {
        if (input.promptVariables?.chat_turn) throw new Error("không được gọi lượt chat khi hết ngân sách")
        if (!seeded) {
          seeded = true
          // Ba lượt đã tiêu trong vòng này ⇒ còn 8 - 4 = 4 < 1 + draft (3) + review (1)
          for (let i = 0; i < 3; i++) {
            db.usages.push({ _id: `burn${i}`, projectId: PROJECT, userId: USER, step_id: "S-3.1", call_kind: "draft", attempt: 1, tokens_in: 1, tokens_out: 1, cost: 1, state: "deducted", expires_at: "2099-01-01T00:00:00.000Z", logId: null, createdAt: new Date().toISOString() })
          }
        }
        return elicitReply("Hỏi", ASK)
      }) as never
    })
    await waitCount(s.events, "answer_needed", 1)
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "Tuỳ bạn quyết" })
    await s.run
    expect(s.events.some((e) => e.type === "gate_ready")).toBe(true)
    expect(s.events.some((e) => e.type === "elicit" && e.delta === CHAT_BUDGET_REPLY)).toBe(true)
    const draftInput = s.draftExecutor.mock.calls[0]![1] as { promptVariables: Record<string, unknown> }
    expect(JSON.stringify(draftInput.promptVariables)).toContain("tự giả định")
  })

  it("hết ngân sách chat mà tin lạc đề (không đánh số, không nhắc nhãn) ⇒ KHÔNG chốt câu mở nào; mọi câu chờ, tin đi vào ghi chú soạn", async () => {
    seedSpine()
    seedSession(true)
    let seeded = false
    const s = start([], {
      elicitExecutor: (async (input: { promptVariables?: Record<string, unknown> }) => {
        if (input.promptVariables?.chat_turn) throw new Error("không được gọi lượt chat khi hết ngân sách")
        if (!seeded) {
          seeded = true
          for (let i = 0; i < 3; i++) {
            db.usages.push({ _id: `burn${i}`, projectId: PROJECT, userId: USER, step_id: "S-3.1", call_kind: "draft", attempt: 1, tokens_in: 1, tokens_out: 1, cost: 1, state: "deducted", expires_at: "2099-01-01T00:00:00.000Z", logId: null, createdAt: new Date().toISOString() })
          }
        }
        return elicitReply("Hỏi", ASK)
      }) as never
    })
    await waitCount(s.events, "answer_needed", 1)
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "có, tiếp đón phải kiểm tra thẻ bhyt trước khi vào khám" })
    await s.run

    expect(await decisionsOf()).toEqual([])
    const draftText = JSON.stringify((s.draftExecutor.mock.calls[0]![1] as { promptVariables: Record<string, unknown> }).promptVariables)
    expect(draftText).toContain("Chưa trả lời - tự giả định và ghi assumptions[]: Actor chính là ai?")
    expect(draftText).toContain("User nhắn: có, tiếp đón phải kiểm tra thẻ bhyt")
  })

  it("hết ngân sách chat mà tin nhắc đúng nhãn của thẻ ⇒ chốt thẻ đó, câu mở vẫn chờ", async () => {
    seedSpine()
    seedSession(true)
    let seeded = false
    const s = start([], {
      elicitExecutor: (async (input: { promptVariables?: Record<string, unknown> }) => {
        if (input.promptVariables?.chat_turn) throw new Error("không được gọi lượt chat khi hết ngân sách")
        if (!seeded) {
          seeded = true
          for (let i = 0; i < 3; i++) {
            db.usages.push({ _id: `burn${i}`, projectId: PROJECT, userId: USER, step_id: "S-3.1", call_kind: "draft", attempt: 1, tokens_in: 1, tokens_out: 1, cost: 1, state: "deducted", expires_at: "2099-01-01T00:00:00.000Z", logId: null, createdAt: new Date().toISOString() })
          }
        }
        return elicitReply("Hỏi", ASK)
      }) as never
    })
    await waitCount(s.events, "answer_needed", 1)
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "chắc 99% là đủ" })
    await s.run

    expect((await decisionsOf()).map((d) => [d.topic_key, d.answer])).toEqual([["uptime", "99%"]])
    const draftText = JSON.stringify((s.draftExecutor.mock.calls[0]![1] as { promptVariables: Record<string, unknown> }).promptVariables)
    expect(draftText).toContain("Chưa trả lời - tự giả định và ghi assumptions[]: Actor chính là ai?")
    expect(draftText).not.toContain("Chưa trả lời - tự giả định và ghi assumptions[]: Mức uptime mong muốn?")
  })

  it("askTranscript giữ inline của câu mở (không liệt kê lại sau reload), bỏ inline của câu có lựa chọn", () => {
    const raw = askTranscript("Bạn dùng web hay app?", [
      { question: "Ai là người dùng chính?", inline: true },
      { question: "Nền tảng?", inline: true, options: [{ label: "Web" }, { label: "App" }] },
      { question: "Có tên chưa?" }
    ])
    expect(JSON.parse(raw)).toEqual({
      reply: "Bạn dùng web hay app?",
      questions: [{ question: "Ai là người dùng chính?", inline: true }, { question: "Nền tảng?" }, { question: "Có tên chưa?" }]
    })
    expect(askTranscript("Xong", [])).toBe("Xong")
  })

  it("sau reload: /answer chỉ có message ⇒ chạy lượt chat (không nhảy thẳng tới lượt soạn), hỏi lại câu còn chờ", async () => {
    seedSpine()
    seedSession(true)
    const controller = new AbortController()
    const s = start([], { signal: controller.signal, abort: controller })
    await waitCount(s.events, "answer_needed", 1)
    controller.abort()
    await s.run

    const payload = { answers: [], message: "Uptime 99% nhé" }
    expect(submitAnswer(PROJECT, "S-3.1", SESSION, payload)).toBe(false)
    const pending = await pendingAnswerFor(PROJECT, "S-3.1", SESSION, payload)
    const elicitExecutor = vi.fn(async () => chatReply("Đã ghi 99%.", [{ topic_key: "uptime", answer: "99%" }]))
    const draftExecutor = vi.fn<StepRunnerDeps["draftExecutor"]>(async () => draftReply([]))
    await resumeWaitingStep(PROJECT, "S-3.1", USER, pending, payload, { elicitExecutor: elicitExecutor as never, draftExecutor, renderDeps: renderStub() })
    for (let i = 0; i < 200 && (await getRunState(PROJECT, "S-3.1"))?.status !== "waiting_answer"; i++) await new Promise((r) => setTimeout(r, 0))

    expect(elicitExecutor).toHaveBeenCalledTimes(1)
    expect(draftExecutor).not.toHaveBeenCalled()
    const state = await getRunState(PROJECT, "S-3.1")
    expect(state).toMatchObject({ status: "waiting_answer" })
    expect((state?.questions as { id: string }[]).map((q) => q.id)).toEqual(["Q_primary_actor"])
    expect(state?.pending_answer?.asked.map((q) => q.topic_key)).toEqual(["primary_actor"])
    dropPendingAnswers() // lượt nền đang chờ câu còn lại — dọn như tiến trình kết thúc
  })

  it("/answer thiếu cả answers lẫn message ⇒ không nhận", async () => {
    seedSpine()
    seedSession(true)
    const controller = new AbortController()
    const s = start([], { signal: controller.signal, abort: controller })
    await waitCount(s.events, "answer_needed", 1)
    controller.abort()
    await s.run
    await expect(pendingAnswerFor(PROJECT, "S-3.1", SESSION, { answers: [] })).rejects.toMatchObject({ code: STEP_NOT_RUNNABLE })
  })
})

describe("E2E FAP S17: 'Đúng rồi, đi tiếp' sau khi AI đề xuất mặc định cho câu mở", () => {
  const asked = [
    { topic_key: "semester_structure", question: "Mỗi năm trường bạn tổ chức mấy học kỳ?", options: [] },
    { topic_key: "notification_set", question: "Bộ thông báo mặc định đã đủ chưa?", options: [] }
  ]
  const proposal =
    "Tôi lấy hai mặc định hợp lý cho phần còn lại: mỗi năm hai học kỳ, mỗi kỳ khoảng 15 tuần. Bộ thông báo tôi giữ đúng bảy tình huống đã liệt kê."
  const settled = [
    { topic_key: "semester_structure", answer: "mỗi năm hai học kỳ, mỗi kỳ khoảng 15 tuần" },
    { topic_key: "notification_set", answer: "giữ đúng bảy tình huống đã liệt kê" }
  ]

  it("chip 'Đúng rồi, đi tiếp' là đồng ý suông, không phải nội dung trả lời", () => {
    for (const text of ["Đúng rồi, đi tiếp", "ok nhé", "Đồng ý, tiếp tục", "sounds good, go ahead"]) {
      expect(isBareAgreement(text), text).toBe(true)
      expect(isSubstantiveAnswer(text), text).toBe(false)
    }
    expect(isBareAgreement("Đúng rồi, nhưng mỗi kỳ 18 tuần")).toBe(false)
  })

  it("đáp án trích từ đề xuất AI user vừa đồng ý ⇒ chốt; không có đề xuất ⇒ vẫn bỏ như cũ", () => {
    expect(settleFromChat(asked, settled, "Đúng rồi, đi tiếp", proposal)).toEqual([
      { question_id: "Q_semester_structure", answer: "mỗi năm hai học kỳ, mỗi kỳ khoảng 15 tuần" },
      { question_id: "Q_notification_set", answer: "giữ đúng bảy tình huống đã liệt kê" }
    ])
    expect(settleFromChat(asked, settled, "Đúng rồi, đi tiếp")).toEqual([])
    // Model bịa giá trị không có trong đề xuất ⇒ không chốt
    expect(settleFromChat(asked, [{ topic_key: "semester_structure", answer: "ba học kỳ" }], "Đúng rồi, đi tiếp", proposal)).toEqual([])
  })
})

describe("settleFromChat: ghép câu trả lời đúng câu hỏi", () => {
  const open = (topic_key: string, question: string) => ({ topic_key, question, options: [] })
  const asked = [
    open("appointment_goal", "Mục tiêu chính của việc đặt lịch online là gì?"),
    open("wait_time_target", "Bạn muốn giảm thời gian chờ xuống bao nhiêu?"),
    { topic_key: "platform", question: "Nền tảng?", options: [{ label: "Web (Khuyến nghị)" }, { label: "Ứng dụng di động" }] },
    open("payment", "Có thu phí đặt lịch không?")
  ]
  const settledAll = [
    { topic_key: "appointment_goal", answer: "(model diễn lại mục tiêu)" },
    { topic_key: "wait_time_target", answer: "(model diễn lại thời gian chờ)" },
    { topic_key: "payment", answer: "(model diễn lại thu phí)" }
  ]

  it("tin nhắn đánh số trả lời 3 câu mở ⇒ 3 đoạn khác nhau theo thứ tự câu mở", () => {
    const message = "1. Giảm tải cho quầy lễ tân,\nbệnh nhân tự chọn giờ\n2. Càng sớm càng tốt\n3. Không thu phí\n4. Thêm nhắc lịch qua SMS"
    expect(settleFromChat(asked, settledAll, message)).toEqual([
      { question_id: "Q_appointment_goal", answer: "Giảm tải cho quầy lễ tân, bệnh nhân tự chọn giờ" },
      { question_id: "Q_wait_time_target", answer: "Càng sớm càng tốt" },
      { question_id: "Q_payment", answer: "Không thu phí" }
    ])
  })

  it("danh sách đánh số nằm trong MỘT câu trả lời ⇒ theo trích đoạn model, không tách sang câu khác", () => {
    const message = "Tính năng:\n1. Đặt lịch\n2. Nhắc lịch\nNgười dùng là bệnh nhân"
    const out = settleFromChat(asked, [
      { topic_key: "appointment_goal", answer: "1. Đặt lịch\n2. Nhắc lịch" },
      { topic_key: "wait_time_target", answer: "Người dùng là bệnh nhân" }
    ], message)
    expect(out).toEqual([
      { question_id: "Q_appointment_goal", answer: "1. Đặt lịch\n2. Nhắc lịch" },
      { question_id: "Q_wait_time_target", answer: "Người dùng là bệnh nhân" }
    ])
  })

  it("không đánh số: trích đoạn đúng chuỗi con ⇒ nhận; trích bịa ⇒ câu đó vẫn chờ", () => {
    const message = "Mục tiêu là giảm hàng chờ ở quầy. Thời gian chờ thì càng ngắn càng tốt"
    const out = settleFromChat(asked, [
      { topic_key: "appointment_goal", answer: "giảm hàng chờ ở quầy" },
      { topic_key: "wait_time_target", answer: "dưới 15 phút" }
    ], message)
    expect(out).toEqual([{ question_id: "Q_appointment_goal", answer: "giảm hàng chờ ở quầy" }])
  })

  it("model trả nguyên văn cho nhiều câu ⇒ không tách được, không câu nào chốt (không ghi trùng)", () => {
    const message = "Giảm tải lễ tân và càng sớm càng tốt"
    const out = settleFromChat(asked, [
      { topic_key: "appointment_goal", answer: message },
      { topic_key: "wait_time_target", answer: message }
    ], message)
    expect(out).toEqual([])
  })

  it("một câu mở được chốt nhưng model diễn lại (không phải chuỗi con) ⇒ không lấy nguyên văn tin, câu vẫn chờ", () => {
    expect(settleFromChat(asked, [{ topic_key: "payment", answer: "model diễn lại" }], "Không, miễn phí hoàn toàn")).toEqual([])
    expect(settleFromChat(asked, [], "Không, miễn phí hoàn toàn")).toEqual([])
  })

  it("một câu mở, trích đoạn đúng chuỗi con (kể cả nguyên tin) ⇒ chốt đúng trích đoạn", () => {
    expect(settleFromChat(asked, [{ topic_key: "payment", answer: "miễn phí hoàn toàn" }], "Không, miễn phí hoàn toàn")).toEqual([
      { question_id: "Q_payment", answer: "miễn phí hoàn toàn" }
    ])
    expect(settleFromChat(asked, [{ topic_key: "payment", answer: "Không thu phí" }], "Không thu phí")).toEqual([
      { question_id: "Q_payment", answer: "Không thu phí" }
    ])
  })

  it("một câu mở, tin nhắn trả lời cả câu khác ⇒ lấy trích đoạn của câu đó, không nguyên văn", () => {
    expect(settleFromChat(asked, [{ topic_key: "payment", answer: "2, tôi nghĩ có" }], "1 theo khuyến nghị của bạn\n2, tôi nghĩ có")).toEqual([
      { question_id: "Q_payment", answer: "2, tôi nghĩ có" }
    ])
  })

  it("câu lựa chọn giữ luật khớp nhãn", () => {
    expect(settleFromChat(asked, [{ topic_key: "platform", answer: "web" }], "Làm web thôi")).toEqual([{ question_id: "Q_platform", answer: "Web" }])
    // FLF-472 (B): lời riêng là trích đoạn nguyên văn của tin ⇒ nhận dù còn nhiều thẻ chờ; diễn lại thì không
    expect(settleFromChat(asked, [{ topic_key: "platform", answer: "Desktop" }], "Desktop")).toEqual([{ question_id: "Q_platform", answer: "Desktop" }])
    expect(settleFromChat(asked, [{ topic_key: "platform", answer: "Máy tính" }], "Desktop")).toEqual([])
  })
})

describe("settleFromChat: câu có lựa chọn trả lời bằng lời riêng (P05)", () => {
  const goals = { topic_key: "project_goals", question: "Bản đầu cần đạt được điều gì?", multiple: true, options: [{ label: "Khách tự đặt lịch (Khuyến nghị)" }, { label: "Ít bỏ sót đơn" }] }
  const card = { topic_key: "platform", question: "Nền tảng?", options: [{ label: "Web (Khuyến nghị)" }, { label: "Ứng dụng di động" }] }
  const message = "Cả ba đều đúng. Đặt số luôn: sau 3 tháng ít nhất 60% đơn là khách tự đặt trên web"

  it("model chốt bằng trích đoạn nguyên văn ⇒ ghi trích đoạn", () => {
    expect(settleFromChat([goals], [{ topic_key: "project_goals", answer: "sau 3 tháng ít nhất 60% đơn là khách tự đặt trên web" }], message)).toEqual([
      { question_id: "Q_project_goals", answer: "sau 3 tháng ít nhất 60% đơn là khách tự đặt trên web" }
    ])
  })

  it("model diễn lại, đây là câu duy nhất đang chờ ⇒ ghi cả tin; còn câu khác chờ ⇒ không đoán", () => {
    const paraphrase = [{ topic_key: "project_goals", answer: "60% đơn tự đặt sau 3 tháng" }]
    expect(settleFromChat([goals], paraphrase, message)).toEqual([{ question_id: "Q_project_goals", answer: message }])
    expect(settleFromChat([goals, card], paraphrase, message)).toEqual([])
    expect(settleFromChat([goals], paraphrase, "oke")).toEqual([])
  })

  it("nhãn đúng vẫn chốt bằng nhãn như cũ", () => {
    expect(settleFromChat([goals], [{ topic_key: "project_goals", answer: "Ít bỏ sót đơn" }], "ít bỏ sót đơn")).toEqual([
      { question_id: "Q_project_goals", answer: ["Ít bỏ sót đơn"] }
    ])
  })
})

describe("settleFromChat: khớp theo id / topic_key chuẩn hoá (FLF-472, C)", () => {
  const asked = [{ topic_key: "order_completion", question: "Đơn hoàn tất tính khi nào?", options: [{ label: "Người mua bấm đã nhận" }, { label: "Sau 7 ngày" }] }]
  const message = "khi người mua bấm đã nhận hàng, hoặc 7 ngày sau khi giao"

  it("topic_key viết hoa / gạch nối khác khoá câu chờ ⇒ vẫn khớp", () => {
    for (const key of ["Order Completion", "order-completion"]) {
      expect(settleFromChat(asked, [{ topic_key: key, answer: message }], message)).toEqual([{ question_id: "Q_order_completion", answer: message }])
    }
  })

  it("alias của khoá chuẩn ⇒ khớp câu chờ mang khoá chuẩn", () => {
    const uptime = [{ topic_key: "uptime", question: "Cần sẵn sàng tới mức nào?", options: [{ label: "99%" }, { label: "99.9%" }] }]
    expect(settleFromChat(uptime, [{ topic_key: "availability", answer: "99.9%" }], "chọn 99.9%")).toEqual([{ question_id: "Q_uptime", answer: "99.9%" }])
  })

  it("id đúng nhưng topic_key sai ⇒ vẫn chốt theo id; không có gì khớp ⇒ bỏ và log lý do", () => {
    expect(settleFromChat(asked, [{ id: "Q_order_completion", topic_key: "completely_wrong", answer: message }], message)).toEqual([
      { question_id: "Q_order_completion", answer: message }
    ])
    const info = vi.spyOn(console, "info").mockImplementation(() => {})
    expect(settleFromChat(asked, [{ topic_key: "completely_wrong", answer: message }], message)).toEqual([])
    expect(info).toHaveBeenCalledWith("[settle] bỏ", expect.objectContaining({ topic_key: "completely_wrong" }))
    info.mockRestore()
  })
})

describe("settleFromChat: lời riêng cho câu có lựa chọn khi có nhiều thẻ chờ (FLF-472, B)", () => {
  const completion = { topic_key: "order_completion", question: "Đơn hoàn tất tính khi nào?", options: [{ label: "Người mua bấm đã nhận" }, { label: "Sau 7 ngày" }] }
  const platform = { topic_key: "platform", question: "Nền tảng?", options: [{ label: "Web" }, { label: "Ứng dụng di động" }] }
  const message = "khi người mua bấm đã nhận hàng, hoặc 7 ngày sau khi giao"

  it("hai thẻ chờ, model chốt thẻ X bằng trích đoạn nguyên văn không trùng nhãn ⇒ ghi trích đoạn", () => {
    expect(settleFromChat([completion, platform], [{ topic_key: "order_completion", answer: message }], message)).toEqual([
      { question_id: "Q_order_completion", answer: message }
    ])
  })

  it("hai thẻ chờ, model diễn lại (không phải trích đoạn) ⇒ không chốt", () => {
    expect(settleFromChat([completion, platform], [{ topic_key: "order_completion", answer: "đã nhận hoặc 7 ngày" }], message)).toEqual([])
  })

  it("một thẻ chờ, model diễn lại ⇒ lấy cả tin (luật P05 cũ)", () => {
    expect(settleFromChat([completion], [{ topic_key: "order_completion", answer: "đã nhận hoặc 7 ngày" }], message)).toEqual([
      { question_id: "Q_order_completion", answer: message }
    ])
  })

  it("một đoạn không được ghi cho hai thẻ", () => {
    expect(
      settleFromChat(
        [completion, platform],
        [{ topic_key: "order_completion", answer: message }, { topic_key: "platform", answer: message }],
        message
      )
    ).toEqual([{ question_id: "Q_order_completion", answer: message }])
  })
})

describe("settleRepeatedAnswer: không hỏi lại điều user đã trả lời", () => {
  const goal = { topic_key: "success_goal", question: "Mục tiêu nào quan trọng nhất để coi dự án thành công?", options: [] }
  const card = { topic_key: "platform", question: "Nền tảng?", options: [{ label: "Web (Khuyến nghị)" }, { label: "Ứng dụng di động" }] }
  const idea = "bác sĩ khám xong bấm nút là báo bệnh nhân kế tiếp đến sớm"

  it("câu mở đã được trả lời một lần mà AI vẫn hỏi lại ⇒ lần trả lời kế tiếp chốt nguyên văn", () => {
    expect(settleRepeatedAnswer([{ ...goal, replied: 1 }, card], [], idea)).toEqual([{ question_id: "Q_success_goal", answer: idea }])
  })

  it("lần đầu được hỏi, hỏi ngược / uỷ quyền / đồng ý suông, hoặc còn nhiều câu mở ⇒ để AI quyết", () => {
    expect(settleRepeatedAnswer([goal], [], idea)).toEqual([])
    for (const text of ["tôi chưa biết nữa bạn nghĩ sao", "ban nghi sao", "vậy nên đo bằng gì?", "oke", "Ừ", "được"]) {
      expect(settleRepeatedAnswer([{ ...goal, replied: 1 }], [], text)).toEqual([])
    }
    const other = { topic_key: "scope", question: "Phạm vi?", options: [], replied: 1 }
    expect(settleRepeatedAnswer([{ ...goal, replied: 1 }, other], [], idea)).toEqual([])
  })

  it("tin đã chốt được câu khác ⇒ không gán thêm cho câu mở (một tin không bao giờ cho hai câu)", () => {
    const wait = { topic_key: "wait_time_target", question: "Chờ tối đa bao lâu?", options: [], replied: 1 }
    const settled = [{ question_id: "Q_wait_time_target", answer: "Khoảng 30 phút là được" }]
    expect(settleRepeatedAnswer([wait, { ...goal, replied: 1 }], settled, "Khoảng 30 phút là được")).toEqual(settled)
    const picked = [{ question_id: "Q_platform", answer: "Ứng dụng di động" }]
    expect(settleRepeatedAnswer([card, { ...goal, replied: 1 }], picked, "làm ứng dụng di động nhé")).toEqual(picked)
  })

  it("tin nhắc tới một lựa chọn của câu có lựa chọn đang chờ ⇒ không chốt câu mở", () => {
    expect(settleRepeatedAnswer([card, { ...goal, replied: 1 }], [], "web thôi")).toEqual([])
  })

  it("model báo câu đó còn chờ (still_open) ⇒ tin lạc đề, không chốt; không báo ⇒ chốt như cũ", () => {
    expect(settleRepeatedAnswer([{ ...goal, replied: 1 }, card], [], idea, ["success_goal"])).toEqual([])
    expect(settleRepeatedAnswer([{ ...goal, replied: 1 }, card], [], idea, ["platform"])).toEqual([{ question_id: "Q_success_goal", answer: idea }])
  })

  it("P05: câu có lựa chọn là câu duy nhất đang chờ, trả lời bằng lời riêng lần hai ⇒ chốt nguyên văn", () => {
    const goals = { topic_key: "project_goals", question: "Bản đầu cần đạt được điều gì?", multiple: true, options: [{ label: "Khách tự đặt lịch (Khuyến nghị)" }, { label: "Ít bỏ sót đơn" }] }
    const text = "Cả ba đều đúng, sau 3 tháng ít nhất 60% đơn là khách tự đặt trên web"
    expect(settleRepeatedAnswer([{ ...goals, replied: 1 }], [], text)).toEqual([{ question_id: "Q_project_goals", answer: text }])
    expect(settleRepeatedAnswer([goals], [], text)).toEqual([])
    expect(settleRepeatedAnswer([{ ...goals, replied: 1 }], [], "ít bỏ sót đơn thôi")).toEqual([])
  })

  it("nextPendingAfterChat chỉ đếm tin trả lời thật", () => {
    const once = nextPendingAfterChat({} as never, [goal], [], idea)
    expect(once[0].replied).toBe(1)
    expect(nextPendingAfterChat({} as never, once, [], idea)[0].replied).toBe(2)
    expect(nextPendingAfterChat({} as never, [goal], [], "bạn nghĩ sao")[0].replied).toBeUndefined()
    expect(nextPendingAfterChat({} as never, [goal], [], "oke")[0].replied).toBeUndefined()
  })
})

describe("nextPendingAfterChat: dùng sổ quyết định sau khi ghi đáp án thẻ", () => {
  const server = { topic_key: "hosting", question: "Hệ thống đặt ở đâu?", options: [{ label: "Máy chủ tại bệnh viện" }, { label: "Đám mây" }] }
  const his = { topic_key: "his_link", question: "Có kết nối HIS sẵn có không?", options: [] }
  const decided = { decisions: [{ topic_key: "hosting", answer: "Máy chủ tại bệnh viện", superseded_by: null }] } as never

  it("AI viết lại hỏi lại câu vừa chốt bằng thẻ ⇒ bị bỏ, chỉ còn câu chưa trả lời", () => {
    expect(nextPendingAfterChat(decided, [his], [server, his] as never, "cái này tôi chưa biết")).toEqual([expect.objectContaining({ topic_key: "his_link" })])
  })

  it("AI chỉ viết lại câu đã chốt ⇒ hỏi lại nguyên văn câu còn chờ, không kết thúc im lặng", () => {
    expect(nextPendingAfterChat(decided, [his], [server] as never, "")).toEqual([his])
  })

  it("FLF-393: AI hỏi thêm câu mới mà không viết lại câu đang chờ ⇒ câu đang chờ (kèm lựa chọn) vẫn còn, sau câu mới", () => {
    const stakes = { topic_key: "stakes", question: "Yếu tố tuân thủ, pháp lý thế nào?", options: [{ label: "Có quy định pháp luật" }, { label: "Chỉ quy định nội bộ" }] }
    const credit = { topic_key: "credit_topup", question: "Người dùng nạp credit bằng cách nào?", options: [], inline: true }
    const next = nextPendingAfterChat({ decisions: [] } as never, [stakes] as never, [credit] as never, "Tài liệu có nói cổng thanh toán nào không?")
    expect(next.map((q) => q.topic_key)).toEqual(["credit_topup", "stakes"])
    expect(next[1]).toMatchObject({ options: stakes.options })
  })

  it("AI viết lại chính câu đang chờ (cùng topic_key) ⇒ không bị lặp", () => {
    const stakes = { topic_key: "stakes", question: "Tuân thủ?", options: [{ label: "A" }, { label: "B" }] }
    const rewritten = { topic_key: "stakes", question: "Dự án có chịu quy định pháp luật nào không?", options: [{ label: "A" }, { label: "B" }] }
    expect(nextPendingAfterChat({ decisions: [] } as never, [stakes] as never, [rewritten] as never, "")).toHaveLength(1)
  })
})

describe("phỏng vấn đầu giai đoạn: transcript", () => {
  const asked = [
    { topic_key: "uptime", question: "Hệ thống cần sẵn sàng tới mức nào?", options: [{ label: "99%" }, { label: "99.9%" }] },
    { topic_key: "concurrent_users", question: "Bao nhiêu người dùng cùng lúc?", options: [{ label: "50" }, { label: "500" }] }
  ]
  const pending = { kind: "phase_interview" as const, unit: "S-6", session_id: SESSION, asked, base_answers_text: "", reply: "Mình cần chốt vài con số." }
  const answers = [
    { question_id: "Q_uptime", answer: "99.9%" },
    { question_id: "Q_concurrent_users", answer: "50" }
  ]
  const messagesOf = () => (db.sessions[0].messages as { role: string; content: string; step: string }[]).filter((m) => m.step === "S-6")

  it("trả lời trên thẻ ⇒ đúng 1 tin AI (JSON lời đáp + câu hỏi) và 1 tin user chỉ có đáp án", async () => {
    seedSpine()
    seedSession(true)
    await resumePhaseInterview(PROJECT, "S-6", USER, pending, { answers })
    const messages = messagesOf()
    expect(messages.filter((m) => m.role === "ai")).toHaveLength(1)
    expect(JSON.parse(messages[0].content)).toEqual({ reply: "Mình cần chốt vài con số.", questions: asked.map((q) => ({ question: q.question })) })
    expect(messages[1]).toMatchObject({ role: "user", content: "99.9%\n50" })
  })

  it("lượt hỏi đã có trong lịch sử (sau lượt chat) ⇒ không ghi thêm bản thứ hai", async () => {
    seedSpine()
    seedSession(true)
    ;(db.sessions[0].messages as unknown[]).push({ role: "ai", content: JSON.stringify({ reply: "x", questions: [] }), step: "S-6", createdAt: new Date() })
    await resumePhaseInterview(PROJECT, "S-6", USER, pending, { answers })
    expect(messagesOf().filter((m) => m.role === "ai")).toHaveLength(1)
  })

  it("FLF-355: lượt trộn trả lời nhóm câu chọn trên thẻ ⇒ quay lại chờ với nhóm câu mở, lịch sử mỗi lượt một nhóm", async () => {
    seedSpine()
    seedSession(true)
    const open = { topic_key: "peak_hours", question: "Giờ cao điểm thường là khi nào?", options: [] }
    const mixed = { ...pending, asked: [...asked, open] }
    await resumePhaseInterview(PROJECT, "S-6", USER, mixed, { answers }, { replyLanguage: "vi" })

    const state = await getRunState(PROJECT, "S-6")
    expect(state).toMatchObject({ status: "waiting_answer", questions: [{ id: "Q_peak_hours", text: open.question }] })
    expect(state?.pending_answer?.asked.map((q) => q.topic_key)).toEqual(["peak_hours"])
    const ais = messagesOf().filter((m) => m.role === "ai").map((m) => JSON.parse(m.content) as { reply: string; questions: { question: string }[] })
    expect(ais.map((m) => m.questions.map((q) => q.question))).toEqual([asked.map((q) => q.question), [open.question]])
    expect(ais[1].reply).toBe("Cảm ơn bạn. Mình hỏi thêm mấy câu nữa nhé:")
    expect((await repo.get(PROJECT))!.decisions.map((d) => d.topic_key)).toEqual(expect.arrayContaining(["uptime", "concurrent_users"]))
  })
})

describe("settleWithoutModel: chốt tất định khi hết ngân sách chat", () => {
  const who = { topic_key: "who", question: "Ai dùng chính?", options: [] }
  const where = { topic_key: "where", question: "Đặt ở đâu?", options: [] }
  const card = { topic_key: "uptime", question: "Uptime?", options: [{ label: "99.9% (Khuyến nghị)" }, { label: "99%" }] }

  it("tin đánh số đủ đoạn cho mọi câu mở ⇒ chốt từng câu bằng đúng đoạn của nó", () => {
    const message = "1. bác sĩ bấm nút gọi bệnh nhân\n2. màn hình và loa ở hành lang"
    expect(settleWithoutModel([who, where], message)).toEqual([
      { question_id: "Q_who", answer: "bác sĩ bấm nút gọi bệnh nhân" },
      { question_id: "Q_where", answer: "màn hình và loa ở hành lang" }
    ])
  })

  it("nhiều câu mở mà tin không đánh số ⇒ không chốt câu nào (không gán một tin cho hai câu)", () => {
    expect(settleWithoutModel([who, where], "bác sĩ bấm nút, màn hình ở hành lang")).toEqual([])
  })

  it("một câu mở duy nhất + tin tự do không đánh số ⇒ KHÔNG chốt (tin có thể lạc đề, câu để chờ)", () => {
    expect(settleWithoutModel([who, card], "Người dùng chính là lễ tân")).toEqual([])
    expect(settleWithoutModel([who], "có, tiếp đón phải kiểm tra thẻ bhyt trước khi vào khám")).toEqual([])
  })

  it("câu mở đã được trả lời một lần mà vẫn hỏi lại ⇒ luật câu-trả-lời-lặp chốt nguyên văn", () => {
    expect(settleWithoutModel([{ ...who, replied: 1 }], "lễ tân và bác sĩ")).toEqual([{ question_id: "Q_who", answer: "lễ tân và bác sĩ" }])
  })

  it("tin nhắc tới nhãn lựa chọn ⇒ chốt câu lựa chọn, không gán cả tin cho câu mở", () => {
    expect(settleWithoutModel([who, card], "chắc 99% là đủ")).toEqual([{ question_id: "Q_uptime", answer: "99%" }])
  })

  it("hỏi ngược / uỷ quyền / đồng ý suông ⇒ không chốt gì", () => {
    expect(settleWithoutModel([who, card], "bạn nghĩ sao?")).toEqual([])
    expect(settleWithoutModel([who], "oke")).toEqual([])
  })

  it("FLF-260: gõ đúng nhãn một lựa chọn trông như đồng ý suông ('Right', 'Fine') ⇒ vẫn chốt thẻ đó", () => {
    const side = { topic_key: "side", question: "Menu on which side?", options: [{ label: "Left (Recommended)" }, { label: "Right" }] }
    const alert = { topic_key: "alert", question: "Alert level?", options: [{ label: "Fine" }, { label: "Warning only" }] }
    expect(settleWithoutModel([side], "Right")).toEqual([{ question_id: "Q_side", answer: "Right" }])
    expect(settleWithoutModel([alert], "fine.")).toEqual([{ question_id: "Q_alert", answer: "Fine" }])
    // Không có thẻ mang nhãn đó ⇒ vẫn là đồng ý suông
    expect(settleWithoutModel([who], "Right")).toEqual([])
  })

  // Thẻ tuân thủ: nhãn sau chứa hiển ngôn nhãn trước, nên tin nhắc nhãn dài cũng khớp nhãn ngắn. Không giữ nhãn dài nhất
  // thì câu một-lựa-chọn thấy hai nhãn khớp và bị bỏ qua ⇒ thẻ không bao giờ chốt được.
  it("nhãn lồng nhau ⇒ chốt nhãn dài nhất, không bỏ qua câu", () => {
    const compliance = {
      topic_key: "stakes",
      question: "Yếu tố tuân thủ, pháp lý của dự án này như thế nào?",
      options: [{ label: "Tuân thủ quy định nội bộ" }, { label: "Tuân thủ quy định nội bộ và pháp luật" }]
    }
    expect(settleWithoutModel([compliance], "Tuân thủ quy định nội bộ và pháp luật")).toEqual([
      { question_id: "Q_stakes", answer: "Tuân thủ quy định nội bộ và pháp luật" }
    ])
    expect(settleWithoutModel([compliance], "Tuân thủ quy định nội bộ")).toEqual([
      { question_id: "Q_stakes", answer: "Tuân thủ quy định nội bộ" }
    ])
  })

  it("nhãn không lồng nhau mà tin nhắc cả hai ⇒ vẫn không chốt câu một-lựa-chọn", () => {
    expect(settleWithoutModel([card], "99% hay 99.9% đều được")).toEqual([])
  })

  // Nhãn ngắn được nhắc ĐỘC LẬP với nhãn dài ⇒ tin đang phân biệt hai lựa chọn, không phải nhắc một cái. Chốt nhãn dài ở
  // đây là chốt đúng thứ user vừa từ chối; để câu chờ thì an toàn.
  it("tin đối lập nhắc cả nhãn ngắn lẫn nhãn dài ⇒ không chốt", () => {
    const compliance = {
      topic_key: "stakes",
      question: "Yếu tố tuân thủ, pháp lý của dự án này như thế nào?",
      options: [{ label: "Tuân thủ quy định nội bộ" }, { label: "Tuân thủ quy định nội bộ và pháp luật" }]
    }
    expect(settleWithoutModel([compliance], "chỉ tuân thủ quy định nội bộ thôi, không cần tuân thủ quy định nội bộ và pháp luật")).toEqual([])
  })
})

describe("step-runner: fast path Brief - bước B-1.x không tự hỏi sau lượt hỏi gộp", () => {
  /** Project đứng trước B-1.2: B-0 và B-1.1 đã accepted, sổ quyết định có sẵn `uptime = 99%`. */
  const seedBrief = () => {
    seedSpine()
    seedSession(true)
    const spine = db.spines[0] as { steps: unknown[]; decisions: unknown[]; progress: Record<string, unknown> }
    spine.steps = ["B-0.1", "B-0.2", "B-0.3", "B-1.1"].map((id) => ({ id, status: "accepted", first_seq: 1, last_seq: 1, accepted_at: "2026-01-01T00:00:00.000Z" }))
    spine.progress.current_phase = "B-1"
    spine.progress.current_step = "B-1.1"
    spine.decisions = [{ id: "DC01", topic_key: "uptime", question: "Uptime?", answer: "99%", step_id: "B-1", at: "2026-09-30T00:00:00.000Z", superseded_by: null }]
  }
  const normalQuestion = { question: "Bạn lưu hồ sơ bao lâu?", options: [], topic_key: "data_retention" } as never
  const conflictQuestion = { question: "Bạn vừa nói 99.9% - đổi uptime nhé?", options: [], topic_key: "uptime", conflict: "user nói 99.9%, sổ ghi 99%" } as never

  it("không có tin user ⇒ không gọi Elicit (0 usage, 0 tin AI), đi thẳng Draft với sổ quyết định", async () => {
    seedBrief()
    const elicitExecutor = vi.fn(async () => elicitReply("thừa", [normalQuestion]))
    const draftExecutor = vi.fn<StepRunnerDeps["draftExecutor"]>(async () => draftReply([]))
    const { events, emit } = collectEvents()

    await runStep(PROJECT, "B-1.2", SESSION, USER, emit, { elicitExecutor, draftExecutor })

    expect(elicitExecutor).not.toHaveBeenCalled()
    expect(events.map((e) => e.type)).not.toContain("elicit")
    expect(events.map((e) => e.type)).not.toContain("answer_needed")
    expect(events.some((e) => e.type === "gate_ready")).toBe(true)
    expect(db.usages.filter((u) => u.call_kind === "elicit")).toHaveLength(0)
    expect((db.sessions[0].messages as unknown[]).length).toBe(0)
    expect((await repo.get(PROJECT))!.progress.elicit_turns_this_phase).toBe(0)
    const draftInput = draftExecutor.mock.calls[0]![1] as { promptVariables: Record<string, unknown> }
    expect(JSON.stringify(draftInput.promptVariables)).toContain("99%")
  })

  it("có tin user mới ⇒ Elicit chạy nhưng chỉ câu mâu thuẫn với điều đã chốt tới user", async () => {
    seedBrief()
    const elicitExecutor = vi.fn(async () => elicitReply("Tôi đã đọc.", [normalQuestion, conflictQuestion]))
    const draftExecutor = vi.fn<StepRunnerDeps["draftExecutor"]>(async () => draftReply([]))
    const { events, emit } = collectEvents()

    const run = runStep(PROJECT, "B-1.2", SESSION, USER, emit, { elicitExecutor, draftExecutor, message: "Uptime phải 99.9%" })
    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))
    const asked = events.find((e) => e.type === "answer_needed") as Extract<StepEvent, { type: "answer_needed" }>
    expect(asked.questions.map((x) => x.text)).toEqual(["Bạn vừa nói 99.9% - đổi uptime nhé?"])
    expect(submitAnswer(PROJECT, "B-1.2", SESSION, { answers: [{ question_id: asked.questions[0].id, answer: "99.9%" }] })).toBe(true)
    await run

    expect(elicitExecutor).toHaveBeenCalledTimes(1)
    expect(events.some((e) => e.type === "gate_ready")).toBe(true)
    expect((await repo.get(PROJECT))!.decisions.find((d) => d.topic_key === "uptime" && d.superseded_by === null)?.answer).toBe("99.9%")
  })

  it("có tin user nhưng model chỉ hỏi câu thường ⇒ không câu nào tới user, bước tới thẳng cổng", async () => {
    seedBrief()
    const elicitExecutor = vi.fn(async () => elicitReply("Tôi đã đọc.", [normalQuestion]))
    const { events, emit } = collectEvents()
    await runStep(PROJECT, "B-1.2", SESSION, USER, emit, { elicitExecutor, draftExecutor: async () => draftReply([]), message: "Bệnh nhân đặt lịch qua web" })
    expect(events.map((e) => e.type)).not.toContain("answer_needed")
    expect(events.some((e) => e.type === "gate_ready")).toBe(true)
  })

  it("elicit_policy vào prompt của bước B-1.x có tin mới là conflict_only", async () => {
    seedBrief()
    const seen: unknown[] = []
    const spy = async (input: { promptVariables: unknown }) => {
      seen.push((input.promptVariables as { elicit_policy: unknown }).elicit_policy)
      return elicitReply("Tôi đã đọc.", [])
    }
    await runStep(PROJECT, "B-1.2", SESSION, USER, collectEvents().emit, { elicitExecutor: spy as never, draftExecutor: async () => draftReply([]), message: "Bệnh nhân đặt lịch qua web" })
    expect(seen).toEqual(["conflict_only"])
  })

  it("model hỏi thường ngay trong lời AI mà server bỏ ⇒ lời AI không còn câu hỏi đó (phát và ghi transcript)", async () => {
    seedBrief()
    const elicitExecutor = vi.fn(async () => elicitReply("Mình đã ghi lại. Bạn lưu hồ sơ bao lâu?", [{ ...(normalQuestion as object), inline: true } as never]))
    const { events, emit } = collectEvents()
    await runStep(PROJECT, "B-1.2", SESSION, USER, emit, { elicitExecutor, draftExecutor: async () => draftReply([]), message: "Bệnh nhân đặt lịch qua web" })
    const said = events.filter((e) => e.type === "elicit").map((e) => (e as { delta: string }).delta)
    expect(said).toHaveLength(1)
    expect(said[0]).not.toContain("?")
    const ai = (db.sessions[0].messages as { role: string; content: string }[]).filter((m) => m.role === "ai")
    expect(ai.map((m) => m.content)).toEqual(said)
  })

  it("còn câu mâu thuẫn được hỏi ⇒ lời AI giữ, chỉ cắt câu hỏi thường đã bị bỏ", async () => {
    seedBrief()
    const elicitExecutor = vi.fn(async () => elicitReply("Mình đã ghi lại. Bạn lưu hồ sơ bao lâu? Bạn vừa nói 99.9% - đổi uptime nhé?", [{ ...(normalQuestion as object), inline: true } as never, conflictQuestion]))
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "B-1.2", SESSION, USER, emit, { elicitExecutor, draftExecutor: async () => draftReply([]), message: "Uptime phải 99.9%" })
    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))
    const asked = events.find((e) => e.type === "answer_needed") as Extract<StepEvent, { type: "answer_needed" }>
    const said = events.find((e) => e.type === "elicit") as { delta: string }
    expect(said.delta).toBe("Mình đã ghi lại. Bạn vừa nói 99.9% - đổi uptime nhé?")
    submitAnswer(PROJECT, "B-1.2", SESSION, { answers: [{ question_id: asked.questions[0].id, answer: "99.9%" }] })
    await run
  })

  it("project cũ đang chờ trả lời giữa B-1.x: /answer vẫn chạy tiếp tới gate, không gọi Elicit lần 2", async () => {
    seedBrief()
    const controller = new AbortController()
    const elicitExecutor = vi.fn(async () => elicitReply("Tôi đã đọc.", [conflictQuestion]))
    const draftExecutor = vi.fn<StepRunnerDeps["draftExecutor"]>(async () => draftReply([]))
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "B-1.2", SESSION, USER, emit, { elicitExecutor, draftExecutor, message: "Uptime phải 99.9%", signal: controller.signal, abort: controller })
    for (let i = 0; i < 50 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))
    controller.abort()
    await run

    const answers = [{ question_id: "Q1", answer: "99.9%" }]
    const pending = await pendingAnswerFor(PROJECT, "B-1.2", SESSION, { answers })
    const { done } = await resumeWaitingStep(PROJECT, "B-1.2", USER, pending, { answers }, { elicitExecutor, draftExecutor })
    await done

    expect(elicitExecutor).toHaveBeenCalledTimes(1)
    expect(draftExecutor).toHaveBeenCalledTimes(1)
    expect(await getRunState(PROJECT, "B-1.2")).toMatchObject({ status: "gate", error: null })
  })
})

describe("đóng phỏng vấn fast path: không chốt câu mở bằng cả tin nhắn", () => {
  const metric = { topic_key: "success_metrics", question: "Bạn đo thành công bằng gì?", options: [] }
  const retention = { topic_key: "data_retention", question: "Hồ sơ lưu bao lâu?", options: [] }
  const offTopic = "bác sĩ bấm nút để gọi số tiếp theo"

  it("một câu mở duy nhất: trích đoạn model báo không phải chuỗi con ⇒ không chốt; không dự phòng nguyên văn tin", () => {
    expect(settleFromChat([metric], [{ topic_key: "success_metrics", answer: "diễn lại" }], offTopic)).toEqual([])
    expect(settleFromChat([metric], [], offTopic)).toEqual([])
  })

  it("trích đoạn đã kiểm (chuỗi con của tin) và đoạn đánh số vẫn chốt được", () => {
    expect(settleFromChat([metric], [{ topic_key: "success_metrics", answer: "gọi số tiếp theo" }], offTopic)).toEqual([
      { question_id: "Q_success_metrics", answer: "gọi số tiếp theo" }
    ])
    const numbered = "1. giảm 30% lượt bỏ hẹn\n2. lưu 5 năm"
    const settled = [
      { topic_key: "success_metrics", answer: "diễn lại" },
      { topic_key: "data_retention", answer: "diễn lại" }
    ]
    expect(settleFromChat([metric, retention], settled, numbered)).toEqual([
      { question_id: "Q_success_metrics", answer: "giảm 30% lượt bỏ hẹn" },
      { question_id: "Q_data_retention", answer: "lưu 5 năm" }
    ])
  })

  it("settleWithoutModel strict: câu trả lời lặp không kéo nguyên tin vào câu mở", () => {
    expect(settleWithoutModel([{ ...metric, replied: 1 }], "bác sĩ bấm nút và lễ tân xác nhận")).toEqual([{ question_id: "Q_success_metrics", answer: "bác sĩ bấm nút và lễ tân xác nhận" }])
    expect(settleWithoutModel([{ ...metric, replied: 1 }], "bác sĩ bấm nút và lễ tân xác nhận", false)).toEqual([])
  })
})

const waitForCount = async (events: StepEvent[], type: StepEvent["type"], n: number) => {
  for (let i = 0; i < 200 && events.filter((e) => e.type === type).length < n; i++) await new Promise((r) => setTimeout(r, 0))
}

/** Lời của một lượt chat tự do (không chốt câu nào, không viết lại câu hỏi). */
const chatTurnReply = (reply: string): AiActionResult<ElicitOutput> => ({ ...elicitReply(reply), data: { reply, questions: [], settled: [] } })

describe("FLF-260: ngôn ngữ trả lời của một bước", () => {
  const ASK_ONE = [{ question: "Who uses the system first?", options: [], multiple: false, topic_key: "primary_actor" }] as never as ElicitOutput["questions"]

  /** Ngôn ngữ của các lượt soạn (lô rỗng ở S-3.1 bị gửi lại model nên có thể nhiều lượt). */
  const draftLanguages = (calls: { kind: string; language: AiActionInput["replyLanguage"] }[]) =>
    new Set(calls.filter((c) => c.kind === "draft").map((c) => c.language))

  /** Ghi ngôn ngữ của từng lượt gọi model theo thứ tự: lượt hỏi đầu bước, lượt chat, lượt soạn. */
  const tracked = () => {
    const calls: { kind: "elicit" | "chat" | "draft"; language: AiActionInput["replyLanguage"] }[] = []
    const elicitExecutor = async (input: AiActionInput) => {
      const chat = (input.promptVariables as Record<string, unknown>).chat_turn === true
      calls.push({ kind: chat ? "chat" : "elicit", language: input.replyLanguage })
      return chat ? chatTurnReply("Noted.") : elicitReply("One question first.", ASK_ONE)
    }
    const draftExecutor: StepRunnerDeps["draftExecutor"] = async (_type, input) => {
      calls.push({ kind: "draft", language: input.replyLanguage })
      return draftReply([])
    }
    return { calls, deps: { elicitExecutor: elicitExecutor as never, draftExecutor, renderDeps: renderStub() } }
  }

  it("tin mở lượt tiếng Anh ⇒ lượt hỏi, lượt chat, lượt soạn và cổng đều en; 'ok' giữa chừng giữ en; lý do không đổi bằng tiếng Anh", async () => {
    seedSpine()
    seedSession(true)
    const { calls, deps } = tracked()
    const gateLanguages: string[] = []
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, {
      ...deps,
      message: "We need to describe who uses the booking system",
      resolveGate: async (_gate, language) => {
        gateLanguages.push(language)
        return { quiet: false as const }
      }
    })
    await waitForCount(events, "answer_needed", 1)
    // "ok" mơ hồ: giữ ngôn ngữ của lượt, và không phải câu trả lời ⇒ câu vẫn chờ, hỏi lại
    expect(submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "ok" })).toBe(true)
    await waitForCount(events, "answer_needed", 2)
    const again = events.filter((e) => e.type === "answer_needed")[1] as Extract<StepEvent, { type: "answer_needed" }>
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: again.questions[0].id, answer: "Receptionists" }] })
    await run

    expect(calls.filter((c) => c.kind !== "draft")).toEqual([
      { kind: "elicit", language: "en" },
      { kind: "chat", language: "en" }
    ])
    expect(draftLanguages(calls)).toEqual(new Set(["en"]))
    expect(gateLanguages).toEqual(["en"])
    const gateReady = events.find((e) => e.type === "gate_ready") as Extract<StepEvent, { type: "gate_ready" }>
    expect(gateReady.no_change_reason).toBe("The AI found nothing to add or change in this step.")
  })

  it("lượt reopen (nút chạy lại bước đã cũ): câu FE tự viết không quyết định ngôn ngữ trả lời", async () => {
    const languageOf = async (extra: Partial<StepRunnerDeps>) => {
      seedSpine()
      seedSession(true)
      const { calls, deps } = tracked()
      const { events, emit } = collectEvents()
      const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, { ...deps, message: "Update this step with the new data", ...extra })
      await waitForCount(events, "answer_needed", 1)
      const asked = events.find((e) => e.type === "answer_needed") as Extract<StepEvent, { type: "answer_needed" }>
      submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: asked.questions[0].id, answer: "Receptionists" }] })
      await run
      return calls[0].language
    }

    expect(await languageOf({})).toBe("en")
    // Không Mongo trong unit test ⇒ phiên/tài khoản trống ⇒ mặc định vi: câu FE không được đoán
    expect(await languageOf({ reopen: true })).toBe("vi")
  })

  it("tin mở lượt tiếng Việt ⇒ mọi lượt gọi mang vi, lý do không đổi giữ nguyên câu tiếng Việt cũ", async () => {
    seedSpine()
    seedSession(true)
    const { calls, deps } = tracked()
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, { ...deps, message: "Mô tả giúp mình các tác nhân của hệ thống" })
    await waitForCount(events, "answer_needed", 1)
    const asked = events.find((e) => e.type === "answer_needed") as Extract<StepEvent, { type: "answer_needed" }>
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: asked.questions[0].id, answer: "Lễ tân" }] })
    await run

    expect(calls.filter((c) => c.kind !== "draft")).toEqual([{ kind: "elicit", language: "vi" }])
    expect(draftLanguages(calls)).toEqual(new Set(["vi"]))
    const gateReady = events.find((e) => e.type === "gate_ready") as Extract<StepEvent, { type: "gate_ready" }>
    expect(gateReady.no_change_reason).toBe("AI không tìm thấy gì cần thêm hoặc sửa ở bước này.")
    expect(noChangeReason("S-3.1", true)).toBe(gateReady.no_change_reason)
  })

  it("deps.replyLanguage chỉ thay cho ngôn ngữ lúc mở lượt: tin chat rõ tiếng Việt giữa chừng đổi lượt chat và lượt soạn sang vi", async () => {
    seedSpine()
    seedSession(true)
    const { calls, deps } = tracked()
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, { ...deps, replyLanguage: "en" })
    await waitForCount(events, "answer_needed", 1)
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "Người dùng chính là lễ tân và bác sĩ" })
    await waitForCount(events, "answer_needed", 2)
    const again = events.filter((e) => e.type === "answer_needed")[1] as Extract<StepEvent, { type: "answer_needed" }>
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [{ question_id: again.questions[0].id, answer: "Lễ tân" }] })
    await run

    expect(calls.filter((c) => c.kind !== "draft").map((c) => [c.kind, c.language])).toEqual([
      ["elicit", "en"],
      ["chat", "vi"]
    ])
    expect(draftLanguages(calls)).toEqual(new Set(["vi"]))
  })

  it("hết ngân sách chat ⇒ câu cố định theo ngôn ngữ của lượt (tiếng Anh), ở cả bong bóng lẫn transcript", async () => {
    seedSpine()
    seedSession(true)
    let seeded = false
    const elicitExecutor = async (input: AiActionInput) => {
      if ((input.promptVariables as Record<string, unknown>).chat_turn) throw new Error("không được gọi lượt chat khi hết ngân sách")
      if (!seeded) {
        seeded = true
        // Ba lượt đã tiêu trong vòng này ⇒ còn 8 - 4 = 4 < 1 + draft (3) + review (1)
        for (let i = 0; i < 3; i++) {
          db.usages.push({ _id: `burn${i}`, projectId: PROJECT, userId: USER, step_id: "S-3.1", call_kind: "draft", attempt: 1, tokens_in: 1, tokens_out: 1, cost: 1, state: "deducted", expires_at: "2099-01-01T00:00:00.000Z", logId: null, createdAt: new Date().toISOString() })
        }
      }
      return elicitReply("One question first.", ASK_ONE)
    }
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-3.1", SESSION, USER, emit, { elicitExecutor: elicitExecutor as never, draftExecutor: async () => draftReply([]), renderDeps: renderStub(), replyLanguage: "en" })
    await waitForCount(events, "answer_needed", 1)
    // "You decide": mơ hồ về ngôn ngữ (giữ en) và là lời uỷ quyền, không phải câu trả lời
    submitAnswer(PROJECT, "S-3.1", SESSION, { answers: [], message: "You decide" })
    await run

    const said = events.filter((e) => e.type === "elicit").map((e) => (e as { delta: string }).delta)
    expect(said).toContain(CHAT_BUDGET_REPLY_EN)
    expect(said).not.toContain(CHAT_BUDGET_REPLY)
    const ai = (db.sessions[0].messages as { role: string; content: string }[]).filter((m) => m.role === "ai").map((m) => m.content)
    expect(ai).toContain(CHAT_BUDGET_REPLY_EN)
  })

  it("no_idea: đoán trên tin FE gửi kèm chip ⇒ câu thay thế trong prompt bằng tiếng Anh, vẫn mở đầu bằng [no_idea]", async () => {
    const spine = structuredClone(MINIMAL)
    spine.steps = []
    spine.addendum = []
    spine.project.vision = null
    spine.progress.current_phase = "B-0"
    spine.progress.current_step = "B-0.1"
    db.spines[0] = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, projectId: PROJECT, ...spine }
    seedSession(true)
    const prompts: { language: AiActionInput["replyLanguage"]; userMessage: unknown }[] = []
    const elicitExecutor = async (input: AiActionInput) => {
      prompts.push({ language: input.replyLanguage, userMessage: (input.promptVariables as Record<string, unknown>).user_message })
      return elicitReply("Let's find one together.", [])
    }
    await runStep(PROJECT, "B-0.1", SESSION, USER, collectEvents().emit, {
      elicitExecutor: elicitExecutor as never,
      draftExecutor: async () => draftReply([]),
      renderDeps: renderStub(),
      intent: "no_idea",
      message: "I don't have an idea yet"
    })

    expect(prompts).toEqual([{ language: "en", userMessage: "[no_idea] I don't have a concrete idea yet - suggest where I could start." }])
    // Tin FE gửi kèm chip vẫn vào lịch sử như lời user, câu thay thế thì không
    const userMsgs = (db.sessions[0].messages as { role: string; content: string }[]).filter((m) => m.role === "user").map((m) => m.content)
    expect(userMsgs).toEqual(["I don't have an idea yet"])
  })

  it("B-0.2 bỏ qua vì nền tảng đã chốt ⇒ lý do ở cổng theo ngôn ngữ của lượt; không có ngôn ngữ nào khác ⇒ câu tiếng Việt cũ", async () => {
    const reasonOf = async (extra: Partial<StepRunnerDeps>) => {
      db.reset()
      resetMemoryRuns()
      const spine = repo.createEmptySpine({ name: "Clinic", domain: null })
      spine.project.form_factor = ["mobile_app"]
      spine.steps = [{ id: "B-0.1", status: "accepted", first_seq: null, last_seq: null, accepted_at: "2026-09-28T00:00:00.000Z" }]
      db.spines[0] = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, projectId: PROJECT, ...spine }
      seedSession(true)
      const elicitExecutor = vi.fn()
      const { events, emit } = collectEvents()
      await runStep(PROJECT, "B-0.2", SESSION, USER, emit, { elicitExecutor, draftExecutor: vi.fn(), ...extra })
      // Field đã có ⇒ không gọi model: câu lý do là câu cố định của server
      expect(elicitExecutor).not.toHaveBeenCalled()
      return (events.find((e) => e.type === "gate_ready") as Extract<StepEvent, { type: "gate_ready" }>).no_change_reason
    }
    expect(await reasonOf({ replyLanguage: "en" })).toBe("The platform is already clear from what you told me - no need to ask again. To change it, just tell me what to fix.")
    expect(await reasonOf({})).toBe("Nền tảng đã rõ từ những gì bạn kể - không cần hỏi lại. Muốn đổi thì nhắn điều cần sửa.")
  })

  it("isSubstantiveAnswer: uỷ quyền, chưa biết và đồng ý suông bằng tiếng Anh không phải câu trả lời", () => {
    for (const text of ["you decide", "Up to you.", "your call", "What do you think", "I don't know", "i dont know", "I do not know", "not sure", "No idea!", "sure", "Fine.", "agreed", "yep", "Yeah", "sounds good", "Got it", "right", "okay"]) {
      expect(isSubstantiveAnswer(text), text).toBe(false)
    }
    for (const text of ["Receptionists confirm bookings by phone", "Right now we use paper forms", "Patients book online, staff approve"]) {
      expect(isSubstantiveAnswer(text), text).toBe(true)
    }
  })

  it("replyLanguageAfterMessage: tin rõ ⇒ theo tin; mơ hồ ⇒ giữ ngôn ngữ đang dùng; không có ⇒ phiên ⇒ tài khoản ⇒ vi", async () => {
    const at = { projectId: PROJECT, sessionId: SESSION, userId: USER }
    expect(await replyLanguageAfterMessage({ ...at, message: "ok" }, "en")).toBe("en")
    expect(await replyLanguageAfterMessage({ ...at, message: "UC-03" }, "en")).toBe("en")
    expect(await replyLanguageAfterMessage({ ...at, message: "Người dùng chính là lễ tân" }, "en")).toBe("vi")
    expect(await replyLanguageAfterMessage({ ...at, message: "Thanks, that is what we need" }, "vi")).toBe("en")
    // Unit test không nối Mongo: không đọc được phiên, tài khoản chưa chọn ⇒ tiếng Việt
    expect(await replyLanguageAfterMessage({ ...at, message: "ok" })).toBe("vi")
  })
})

describe("FLF-260: runPhase - ngôn ngữ đi qua phỏng vấn đầu giai đoạn, các bước và câu đếm của cổng cuối", () => {
  const B1_STEPS = ["B-1.1", "B-1.2", "B-1.3", "B-1.4", "B-1.5", "B-1.6"]
  const SUMMARY_EN = "This is a booking system for a small clinic."

  /** Project đứng trước B-1 (fast path), duyệt nhanh: B-1.1…B-1.5 tự Accept, B-1.6 là cổng cuối. */
  const seedB1 = () => {
    const spine = repo.createEmptySpine({ name: "Clinic", domain: null })
    spine.project.review_mode = "fast"
    spine.steps = ["B-0.1", "B-0.2", "B-0.3"].map((id) => ({ id, status: "accepted" as const, first_seq: null, last_seq: null, accepted_at: "2026-09-28T00:00:00.000Z" }))
    db.spines[0] = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, projectId: PROJECT, ...spine }
    seedSession(true)
  }

  /** Mỗi bước B-1.x ghi một điều tạm hiểu; B-1.6 kèm `notes`. Ghi ngôn ngữ của từng lượt gọi model. */
  const tracked = (interview: { reply: string; questions: ElicitOutput["questions"] } = { reply: "", questions: [] }, chatReply = "") => {
    const calls: { unit: string; kind: "interview" | "chat" | "elicit" | "draft"; language: AiActionInput["replyLanguage"] }[] = []
    const elicitExecutor = async (input: AiActionInput) => {
      const vars = input.promptVariables as Record<string, unknown>
      const kind = vars.chat_turn ? "chat" : vars.phase_interview ? "interview" : "elicit"
      calls.push({ unit: String(vars.step_id), kind, language: input.replyLanguage })
      if (kind === "chat") return chatTurnReply(chatReply)
      return kind === "interview" ? elicitReply(interview.reply, interview.questions) : elicitReply("", [])
    }
    const draftExecutor: StepRunnerDeps["draftExecutor"] = async (_type, input) => {
      const stepId = (input.promptVariables as { step_id: string }).step_id
      calls.push({ unit: stepId, kind: "draft", language: input.replyLanguage })
      const n = B1_STEPS.indexOf(stepId) + 1
      return draftReply(
        [{ op: "add", path: "assumptions[]", value: { id: `AS0${n}`, path: "project.vision", statement: `Assumption ${stepId}`, statement_vi: `Clinic detail number ${n}`, rationale: "r", origin_step_id: stepId, status: "unconfirmed", confirmed_at: null } }],
        stepId === "B-1.6" ? SUMMARY_EN : undefined
      )
    }
    return { calls, elicitExecutor: elicitExecutor as never, draftExecutor }
  }

  it("deps.replyLanguage en (đi theo laterDeps) ⇒ phỏng vấn và mọi bước nhận en; lời nhận tin và câu đếm của cổng cuối bằng tiếng Anh", async () => {
    seedB1()
    const t = tracked()
    const { events, emit } = collectEvents()
    const result = await runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: t.elicitExecutor, draftExecutor: t.draftExecutor, replyLanguage: "en", message: "Online booking for a small clinic" })

    expect(result.stopped_at).toBe("B-1.6")
    expect(t.calls.filter((c) => c.kind === "interview").map((c) => c.language)).toEqual(["en"])
    const drafts = t.calls.filter((c) => c.kind === "draft")
    expect([...new Set(drafts.map((c) => c.unit))]).toEqual(B1_STEPS)
    expect(drafts.every((c) => c.language === "en")).toBe(true)
    // Lượt hỏi gộp không hỏi gì và model không viết lời ⇒ lời nhận tin cố định bằng tiếng Anh
    expect(events.filter((e) => e.type === "elicit")).toEqual([{ type: "elicit", step_id: "B-1", delta: NO_QUESTION_ACK_EN }])
    const phaseGate = events.find((e) => e.type === "phase_gate") as Extract<StepEvent, { type: "phase_gate" }>
    expect(phaseGate.message_vi).toBe(`${SUMMARY_EN} There are 6 more things I'm assuming; we'll go over them in the summary.`)
  })

  it("FLF-480 (P13 #5): chạy cả giai đoạn ⇒ chỉ bước cuối không mang mid_phase_run; chạy một bước riêng ⇒ không mang", async () => {
    seedB1()
    const t = tracked()
    const midByStep = new Map<string, unknown>()
    const draftExecutor: StepRunnerDeps["draftExecutor"] = async (type, input, ...rest) => {
      const vars = input.promptVariables as { step_id: string; mid_phase_run?: unknown }
      midByStep.set(vars.step_id, vars.mid_phase_run)
      return t.draftExecutor(type, input, ...rest)
    }
    const { emit } = collectEvents()
    await runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: t.elicitExecutor, draftExecutor, replyLanguage: "en", message: "Online booking for a small clinic" })
    expect([...midByStep]).toEqual(B1_STEPS.map((id) => [id, id !== "B-1.6"]))

    // Lời chốt theo luật 15: khối chỉ có khi mid_phase_run
    const { template } = await getPromptTemplate(ActionType.DRAFT)
    const base = { step_id: "B-1.1", call_kind: "draft" }
    expect(interpolatePrompt(template, { ...base, mid_phase_run: true })).toContain("Mid-phase run")
    expect(interpolatePrompt(template, { ...base, mid_phase_run: false })).not.toContain("Mid-phase run")
  })

  it("tin mở giai đoạn tiếng Anh (đoán thật) ⇒ lượt hỏi gộp nhận en và lời nhận tin bằng tiếng Anh", async () => {
    seedB1()
    const t = tracked()
    const { events, emit } = collectEvents()
    await runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: t.elicitExecutor, draftExecutor: t.draftExecutor, message: "We want patients to book their visits online" })

    // Các bước tự đọc ngôn ngữ phiên ở cửa vào — cần Mongo, xem test/integration/reply-language-pipeline.int.test.ts
    expect(t.calls.filter((c) => c.kind === "interview").map((c) => c.language)).toEqual(["en"])
    expect(events.filter((e) => e.type === "elicit")).toEqual([{ type: "elicit", step_id: "B-1", delta: NO_QUESTION_ACK_EN }])
  })

  it("tin chat tiếng Anh trong lượt hỏi gộp ⇒ lượt chat nhận en, lời đóng phỏng vấn dự phòng bằng tiếng Anh", async () => {
    seedB1()
    const question = [{ question: "Bệnh nhân đặt lịch thế nào?", options: [], topic_key: "current_booking" }] as never as ElicitOutput["questions"]
    const t = tracked({ reply: "Mình hỏi nhanh một câu.", questions: question }, "Which phones do patients use?")
    const { events, emit } = collectEvents()
    const run = runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: t.elicitExecutor, draftExecutor: t.draftExecutor })
    await waitForCount(events, "answer_needed", 1)
    expect(submitAnswer(PROJECT, "B-1", SESSION, { answers: [], message: "Patients should book their visits online" })).toBe(true)
    await run

    // Không tin mở giai đoạn, không nối Mongo ⇒ lượt hỏi gộp tiếng Việt; tin chat rõ tiếng Anh đổi lượt chat sang en
    expect(t.calls.filter((c) => c.kind === "interview" || c.kind === "chat").map((c) => [c.kind, c.language])).toEqual([
      ["interview", "vi"],
      ["chat", "en"]
    ])
    // Fast path đóng phỏng vấn: lời AI chỉ có câu hỏi ⇒ bỏ câu hỏi, còn lại lời nhận tin tiếng Anh
    const said = events.filter((e) => e.type === "elicit" && e.step_id === "B-1").map((e) => (e as { delta: string }).delta)
    expect(said).toEqual(["Mình hỏi nhanh một câu.", NO_QUESTION_ACK_EN])
  })

  it("lượt hỏi gộp báo việc đang làm: stage intake, stage ask, rồi answer_needed; run-state giữ đúng chuỗi đó", async () => {
    seedB1()
    const question = [{ question: "Bệnh nhân đặt lịch thế nào?", options: [], topic_key: "current_booking" }] as never as ElicitOutput["questions"]
    const t = tracked({ reply: "Mình hỏi nhanh một câu.", questions: question }, "Đã rõ.")
    let duringChat: Awaited<ReturnType<typeof getRunState>> = null
    const elicitExecutor = async (input: AiActionInput) => {
      if ((input.promptVariables as Record<string, unknown>).chat_turn) duringChat = await getRunState(PROJECT, "B-1")
      return (t.elicitExecutor as unknown as (i: AiActionInput) => Promise<AiActionResult<ElicitOutput>>)(input)
    }
    const { events, emit } = collectEvents()
    const run = runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: elicitExecutor as never, draftExecutor: t.draftExecutor })
    await waitForCount(events, "answer_needed", 1)
    const kinds = events.filter((e) => "step_id" in e && e.step_id === "B-1").map((e) => (e.type === "stage" ? `stage ${e.stage}` : e.type))
    expect(kinds).toEqual(["stage intake", "stage ask", "elicit", "answer_needed"])
    submitAnswer(PROJECT, "B-1", SESSION, { answers: [], message: "Qua điện thoại" })
    await run

    // Tải lại trang lúc AI đang đọc tin: lượt đang chạy, không còn thẻ hỏi cũ, việc cuối là đã nhận câu trả lời
    const state = duringChat as Awaited<ReturnType<typeof getRunState>>
    expect(state).toMatchObject({ status: "running", stage: "ask", questions: null })
    expect((state?.events as StepEvent[]).map((e) => (e.type === "stage" ? `stage ${e.stage}` : e.type))).toEqual(["stage intake", "stage ask", "answer_needed", "answer_received"])
    expect(t.calls.filter((c) => c.kind === "interview" || c.kind === "chat")).toHaveLength(2)
  })

  it("giai đoạn bỏ qua lượt hỏi gộp ⇒ không có stage nào mang mã giai đoạn", async () => {
    seedB1()
    db.sessions[0]!.messages = [{ role: "ai", content: "Đã hỏi", step: "B-1", createdAt: new Date() }]
    const t = tracked()
    const { events, emit } = collectEvents()
    await runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: t.elicitExecutor, draftExecutor: t.draftExecutor })
    expect(t.calls.some((c) => c.kind === "interview")).toBe(false)
    expect(events.filter((e) => e.type === "stage" && e.step_id === "B-1")).toEqual([])
  })

  it("FLF-398: đính kèm tệp khi trả lời lượt hỏi gộp B-1 ⇒ lượt chat nhận tài liệu tải sau lúc hỏi", async () => {
    seedB1()
    vi.mocked(buildDocumentContext).mockClear()
    vi.mocked(buildDocumentContext).mockImplementation(async (request) =>
      request.since
        ? { contextText: "[D3-P01] Bệnh nhân đặt lịch qua Zalo của phòng khám.", tokenCount: 15, documentsUsed: 1, usedSummary: false, mode: "none" as const, chunksUsed: 0, fullTokens: 0 }
        : { contextText: "", tokenCount: 0, documentsUsed: 0, usedSummary: false, mode: "none" as const, chunksUsed: 0, fullTokens: 0 }
    )
    const question = [{ question: "Bệnh nhân đặt lịch thế nào?", options: [], topic_key: "current_booking" }] as never as ElicitOutput["questions"]
    const t = tracked({ reply: "Mình hỏi nhanh một câu.", questions: question }, "Đã đọc tài liệu.")
    const seen: Record<string, unknown>[] = []
    const elicitExecutor = async (input: AiActionInput) => {
      seen.push(input.promptVariables as Record<string, unknown>)
      return (t.elicitExecutor as unknown as (i: AiActionInput) => Promise<AiActionResult<ElicitOutput>>)(input)
    }
    const { events, emit } = collectEvents()
    const before = Date.now()
    const run = runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: elicitExecutor as never, draftExecutor: t.draftExecutor })
    await waitForCount(events, "answer_needed", 1)
    expect(submitAnswer(PROJECT, "B-1", SESSION, { answers: [], message: "[Đính kèm tài liệu]" })).toBe(true)
    await run

    const chat = seen.find((v) => v.chat_turn)
    expect(chat?.documents).toContain("Bệnh nhân đặt lịch qua Zalo")
    const since = vi.mocked(buildDocumentContext).mock.calls.map((c) => c[0].since).find(Boolean)
    expect(since!.getTime()).toBeGreaterThanOrEqual(before)
    vi.mocked(buildDocumentContext).mockImplementation(async () => ({ contextText: "", tokenCount: 0, documentsUsed: 0, usedSummary: false, mode: "none" as const, chunksUsed: 0, fullTokens: 0 }))
  })

  it("/answer chạy tiếp lượt hỏi gộp đã tách kèm tin tiếng Anh ⇒ lượt chat nhận en", async () => {
    seedSpine()
    seedSession(true)
    const asked = [
      { topic_key: "uptime", question: "Hệ thống cần sẵn sàng tới mức nào?", options: [{ label: "99%" }, { label: "99.9%" }] },
      { topic_key: "concurrent_users", question: "Bao nhiêu người dùng cùng lúc?", options: [{ label: "50" }, { label: "500" }] }
    ]
    const pending = { kind: "phase_interview" as const, unit: "S-6", session_id: SESSION, asked, base_answers_text: "", reply: "Mình cần chốt vài con số." }
    const languages: AiActionInput["replyLanguage"][] = []
    const elicitExecutor = async (input: AiActionInput) => {
      languages.push(input.replyLanguage)
      return chatTurnReply("Noted.")
    }
    await resumePhaseInterview(PROJECT, "S-6", USER, pending, { answers: [], message: "We expect about 500 users at the same time" }, { elicitExecutor: elicitExecutor as never })
    expect(languages).toEqual(["en"])
  })

  it("phỏng vấn đầu giai đoạn lỗi INSUFFICIENT_CREDIT ⇒ run-state ghi error.code = INSUFFICIENT_CREDIT", async () => {
    seedB1()
    const { emit } = collectEvents()
    const elicitExecutor = async () => {
      throw new AiActionError(402, "Hết credit", "INSUFFICIENT_CREDIT")
    }
    await expect(
      runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: elicitExecutor as never, draftExecutor: async () => draftReply([]) })
    ).rejects.toMatchObject({ code: "INSUFFICIENT_CREDIT" })

    const runState = await getRunState(PROJECT, "B-1")
    expect(runState?.status).toBe("interrupted")
    expect(runState?.error?.code).toBe("INSUFFICIENT_CREDIT")
  })
})

describe("FLF-358: prompt elicit-loop đã render không còn {{assumptions}} ở cả 3 lượt gọi", () => {
  const openAssumption = (id: string, origin: string, path: string) => ({
    id, path, statement: `Open assumption ${id}`, rationale: "r", origin_step_id: origin, status: "unconfirmed" as const, confirmed_at: null
  })

  /** Gọi model nào cũng ghi lại prompt đã render đúng như `buildPrompt` (template elicit + promptVariables). */
  const rendering = (answer: (kind: "interview" | "chat" | "elicit") => AiActionResult<ElicitOutput>) => {
    const prompts: { kind: "interview" | "chat" | "elicit"; unit: string; prompt: string }[] = []
    const elicitExecutor = async (input: AiActionInput) => {
      const vars = input.promptVariables as Record<string, unknown>
      const kind = vars.chat_turn ? "chat" : vars.phase_interview ? "interview" : "elicit"
      const { template } = await getPromptTemplate(ActionType.ELICIT)
      prompts.push({ kind, unit: String(vars.step_id), prompt: interpolatePrompt(template, vars) })
      return answer(kind)
    }
    return { prompts, elicitExecutor: elicitExecutor as never }
  }

  it("lượt elicit đầu step (runStep) ⇒ giả định còn mở của step vào prompt", async () => {
    seedSpine()
    const record = db.spines[0] as unknown as SpineT
    record.assumptions = [openAssumption("AS90", "S-3.1", "actors[id=A01].description")]
    seedSession(true)
    const r = rendering(() => elicitReply())
    const { emit } = collectEvents()
    await runStep(PROJECT, "S-3.1", SESSION, USER, emit, { elicitExecutor: r.elicitExecutor, draftExecutor: async () => draftReply([]), renderDeps: renderStub() })

    const elicit = r.prompts.filter((p) => p.kind === "elicit")
    expect(elicit.length).toBeGreaterThan(0)
    for (const { prompt } of elicit) {
      expect(prompt).not.toContain("{{assumptions}}")
      expect(prompt).toContain("AS90")
    }
  })

  it("phỏng vấn đầu giai đoạn (runPhase) và lượt chat (runChatTurn) ⇒ không còn placeholder, có giả định đang mở", async () => {
    const spine = repo.createEmptySpine({ name: "Clinic", domain: null })
    spine.project.review_mode = "fast"
    spine.steps = ["B-0.1", "B-0.2", "B-0.3"].map((id) => ({ id, status: "accepted" as const, first_seq: null, last_seq: null, accepted_at: "2026-09-28T00:00:00.000Z" }))
    spine.assumptions = [openAssumption("AS91", "B-0.3", "project.name")]
    db.spines[0] = { _id: crypto.randomUUID(), projectId: PROJECT, ...spine }
    seedSession(true)
    const question = [{ question: "Bệnh nhân đặt lịch thế nào?", options: [], topic_key: "current_booking" }] as never as ElicitOutput["questions"]
    const r = rendering((kind) => (kind === "chat" ? chatTurnReply("Rõ.") : kind === "interview" ? elicitReply("Mình hỏi nhanh một câu.", question) : elicitReply("", [])))
    const { events, emit } = collectEvents()
    const run = runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: r.elicitExecutor, draftExecutor: async () => draftReply([]) })
    await waitForCount(events, "answer_needed", 1)
    expect(submitAnswer(PROJECT, "B-1", SESSION, { answers: [], message: "Bệnh nhân gọi điện đặt lịch" })).toBe(true)
    await run

    for (const kind of ["interview", "chat"] as const) {
      const prompts = r.prompts.filter((p) => p.kind === kind)
      expect(prompts.length, kind).toBeGreaterThan(0)
      for (const { prompt } of prompts) {
        expect(prompt, kind).not.toContain("{{assumptions}}")
        expect(prompt, kind).toContain("AS91")
      }
    }
    expect(r.prompts.every((p) => !p.prompt.includes("{{assumptions}}"))).toBe(true)
  })

  it("FLF-393: lượt chat khi còn câu chờ nhận đoạn tài liệu khớp tin nhắn (trước đây: không có tài liệu ⇒ \"không thấy\")", async () => {
    vi.mocked(buildDocumentContext).mockImplementation(async (request) =>
      request.actionType === "chat"
        ? { contextText: "--- TÀI LIỆU --- [D1-P391] VietQR / SePay checkout processes credit pack purchases", tokenCount: 30, documentsUsed: 1, usedSummary: false, mode: "retrieved", chunksUsed: 1, fullTokens: 999 }
        : { contextText: "", tokenCount: 0, documentsUsed: 0, usedSummary: false, mode: "none", chunksUsed: 0, fullTokens: 0 }
    )
    try {
      const spine = repo.createEmptySpine({ name: "Clinic", domain: null })
      spine.project.review_mode = "fast"
      spine.steps = ["B-0.1", "B-0.2", "B-0.3"].map((id) => ({ id, status: "accepted" as const, first_seq: null, last_seq: null, accepted_at: "2026-09-28T00:00:00.000Z" }))
      db.spines[0] = { _id: crypto.randomUUID(), projectId: PROJECT, ...spine }
      seedSession(true)
      const question = [{ question: "Bệnh nhân đặt lịch thế nào?", options: [], topic_key: "current_booking" }] as never as ElicitOutput["questions"]
      const r = rendering((kind) => (kind === "chat" ? chatTurnReply("Rõ.") : kind === "interview" ? elicitReply("Mình hỏi nhanh một câu.", question) : elicitReply("", [])))
      const { events, emit } = collectEvents()
      const run = runPhase(PROJECT, "B-1", SESSION, USER, emit, { elicitExecutor: r.elicitExecutor, draftExecutor: async () => draftReply([]) })
      await waitForCount(events, "answer_needed", 1)
      expect(submitAnswer(PROJECT, "B-1", SESSION, { answers: [], message: "Tài liệu có nói cổng thanh toán nào không?" })).toBe(true)
      await run

      // Câu hỏi tìm đoạn = tin user (tiêu điểm) + câu đang chờ — model nhắc lại câu chờ cũng phải thấy đoạn về nó
      expect(buildDocumentContext).toHaveBeenCalledWith(
        expect.objectContaining({ actionType: "chat", focus: "Tài liệu có nói cổng thanh toán nào không?", query: "Tài liệu có nói cổng thanh toán nào không?\nBệnh nhân đặt lịch thế nào?" })
      )
      const chat = r.prompts.filter((p) => p.kind === "chat")
      expect(chat.length).toBeGreaterThan(0)
      expect(chat[0]!.prompt).toContain("VietQR / SePay checkout")
    } finally {
      vi.mocked(buildDocumentContext).mockImplementation(async () => ({ contextText: "", tokenCount: 0, documentsUsed: 0, usedSummary: false, mode: "none", chunksUsed: 0, fullTokens: 0 }))
    }
  })
})

describe("step-runner: FLF-418 thẻ hỏi tất định (ký pháp ERD ở S-4.5)", () => {
  const seedUpTo = (stepId: string) => {
    seedSpine()
    const spine = db.spines[0] as unknown as SpineT
    const all = orderedSteps(spine)
    spine.steps = all
      .slice(0, all.findIndex((s) => s.id === stepId))
      .map((s) => ({ id: s.id, status: "accepted" as const, first_seq: 1, last_seq: 1, accepted_at: "2026-01-01T00:00:00.000Z" }))
    spine.progress.current_phase = "S-4"
    spine.progress.current_step = "S-4.4"
  }
  // FLF-441: S-4.5 hỏi Class Diagram trước ký pháp ERD — các test ký pháp coi như đã trả lời "Có"
  const store = (initial: { erdNotation?: string; sequenceLevel?: string; classDiagram?: boolean; sequenceDiagram?: boolean } = { classDiagram: true }) => {
    const state = { ...initial }
    return {
      state,
      load: vi.fn(async () => state),
      save: vi.fn(async (_p: string, kind: string, value: string) => {
        if (kind === "erd") state.erdNotation = value
        else if (kind === "class_diagram") state.classDiagram = value === "yes"
        else if (kind === "sequence_diagram") state.sequenceDiagram = value === "yes"
        else state.sequenceLevel = value
      })
    }
  }
  const waitAsk = async (events: StepEvent[], n = 1) => {
    for (let i = 0; i < 200 && events.filter((e) => e.type === "answer_needed").length < n; i++) await new Promise((r) => setTimeout(r, 0))
    const asked = events.filter((e) => e.type === "answer_needed")
    return asked[asked.length - 1] as Extract<StepEvent, { type: "answer_needed" }>
  }
  const optionLabel = (o: string | { label: string }) => (typeof o === "string" ? o : o.label)

  it("chưa chọn ⇒ thẻ Q_erd_notation trước mọi lượt gọi model; chọn Crow's Foot ⇒ ghi Project + sổ quyết định rồi soạn tiếp", async () => {
    seedUpTo("S-4.5")
    seedSession(true)
    const choices = store()
    const elicitExecutor = vi.fn(async () => elicitReply("ok"))
    const draftExecutor = vi.fn(async () => draftReply([]))
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-4.5", SESSION, USER, emit, { elicitExecutor, draftExecutor, renderDeps: renderStub(), diagramChoices: choices, replyLanguage: "vi" })

    const asked = await waitAsk(events)
    expect(asked.questions).toHaveLength(1)
    expect(asked.questions[0]).toMatchObject({ id: "Q_erd_notation", header: "Ký pháp ERD" })
    expect(asked.questions[0].options?.map(optionLabel)).toEqual(["Chen (Khuyến nghị)", "Crow's Foot", "IDEF1X"])
    expect(elicitExecutor).not.toHaveBeenCalled()
    expect(draftExecutor).not.toHaveBeenCalled()

    expect(submitAnswer(PROJECT, "S-4.5", SESSION, { answers: [{ question_id: "Q_erd_notation", answer: "Crow's Foot" }] })).toBe(true)
    await run
    expect(choices.save).toHaveBeenCalledWith(PROJECT, "erd", "crowsfoot")
    expect(events.some((e) => e.type === "gate_ready")).toBe(true)
    const record = await repo.get(PROJECT)
    expect(record!.decisions.find((d) => d.topic_key === "erd_notation")).toMatchObject({ answer: "Crow's Foot", step_id: "S-4.5" })
  })

  it("đã chọn (cài đặt dự án / import) ⇒ không hỏi", async () => {
    seedUpTo("S-4.5")
    seedSession(true)
    const choices = store({ erdNotation: "idef1x", classDiagram: true })
    const { events, emit } = collectEvents()
    await runStep(PROJECT, "S-4.5", SESSION, USER, emit, { elicitExecutor: async () => elicitReply("ok"), draftExecutor: async () => draftReply([]), renderDeps: renderStub(), diagramChoices: choices })
    expect(events.some((e) => e.type === "answer_needed")).toBe(false)
    expect(choices.save).not.toHaveBeenCalled()
  })

  it("chữ gõ trong chat khớp tất định (chân chim) ⇒ crowsfoot, không có lượt model đọc tin của thẻ", async () => {
    seedUpTo("S-4.5")
    seedSession(true)
    const choices = store()
    const elicitExecutor = vi.fn(async () => elicitReply("ok"))
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-4.5", SESSION, USER, emit, { elicitExecutor, draftExecutor: async () => draftReply([]), renderDeps: renderStub(), diagramChoices: choices, replyLanguage: "vi" })
    await waitAsk(events)
    submitAnswer(PROJECT, "S-4.5", SESSION, { answers: [], message: "vẽ kiểu chân chim giúp mình" })
    await run
    expect(choices.save).toHaveBeenCalledWith(PROJECT, "erd", "crowsfoot")
    const userMessages = elicitExecutor.mock.calls.map((call) => String((call as unknown[])[0] && ((call as unknown[])[0] as { promptVariables?: { user_message?: string } }).promptVariables?.user_message))
    expect(userMessages.some((m) => m.includes("chân chim"))).toBe(false)
  })

  it("trả lời không khớp hai lần ⇒ hỏi lại một lần rồi dùng Chen, báo trong chat", async () => {
    seedUpTo("S-4.5")
    seedSession(true)
    const choices = store()
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-4.5", SESSION, USER, emit, { elicitExecutor: async () => elicitReply("ok"), draftExecutor: async () => draftReply([]), renderDeps: renderStub(), diagramChoices: choices, replyLanguage: "vi" })
    await waitAsk(events, 1)
    submitAnswer(PROJECT, "S-4.5", SESSION, { answers: [{ question_id: "Q_erd_notation", answer: "kiểu nào cũng được" }] })
    await waitAsk(events, 2)
    const leads = events.filter((e) => e.type === "elicit").map((e) => (e as { delta: string }).delta)
    expect(leads).toContain("Mình chưa hiểu lựa chọn này - bạn chọn một trong các phương án bên dưới nhé.")
    submitAnswer(PROJECT, "S-4.5", SESSION, { answers: [{ question_id: "Q_erd_notation", answer: "tuỳ bạn" }] })
    await run
    expect(choices.save).toHaveBeenCalledWith(PROJECT, "erd", "chen")
    const session = db.sessions.find((s) => s._id === SESSION)!
    expect((session.messages as { content: string }[]).some((m) => m.content.includes("Mình dùng Chen"))).toBe(true)
  })

  it("FLF-441: chưa trả lời ⇒ thẻ Q_class_diagram trước, chọn Không ⇒ ghi Project rồi mới hỏi ký pháp ERD", async () => {
    seedUpTo("S-4.5")
    seedSession(true)
    const choices = store({})
    const draftExecutor = vi.fn(async () => draftReply([]))
    const { events, emit } = collectEvents()
    const run = runStep(PROJECT, "S-4.5", SESSION, USER, emit, { elicitExecutor: async () => elicitReply("ok"), draftExecutor, renderDeps: renderStub(), diagramChoices: choices, replyLanguage: "vi" })

    const first = await waitAsk(events, 1)
    expect(first.questions[0]).toMatchObject({ id: "Q_class_diagram", header: "Sơ đồ lớp" })
    expect(first.questions[0].options?.map(optionLabel)).toEqual(["Có (Khuyến nghị)", "Không"])
    submitAnswer(PROJECT, "S-4.5", SESSION, { answers: [{ question_id: "Q_class_diagram", answer: "Không" }] })

    const second = await waitAsk(events, 2)
    expect(second.questions[0]).toMatchObject({ id: "Q_erd_notation" })
    expect(draftExecutor).not.toHaveBeenCalled()
    submitAnswer(PROJECT, "S-4.5", SESSION, { answers: [{ question_id: "Q_erd_notation", answer: "Chen (Khuyến nghị)" }] })
    await run
    expect(choices.save).toHaveBeenCalledWith(PROJECT, "class_diagram", "no")
    expect(choices.state).toMatchObject({ classDiagram: false, erdNotation: "chen" })
    const record = await repo.get(PROJECT)
    expect(record!.decisions.find((d) => d.topic_key === "class_diagram")).toMatchObject({ answer: "Không", step_id: "S-4.5" })
  })

  it("sổ đã có quyết định mà Project chưa ghi ⇒ ghi bù, không hỏi", async () => {
    seedUpTo("S-4.5")
    const spine = db.spines[0] as unknown as SpineT
    spine.decisions = [{ id: "DC1", topic_key: "erd_notation", question: "q", answer: "IDEF1X", step_id: "S-4.5", at: "2026-11-14T00:00:00.000Z", superseded_by: null }]
    seedSession(true)
    const choices = store()
    const { events, emit } = collectEvents()
    await runStep(PROJECT, "S-4.5", SESSION, USER, emit, { elicitExecutor: async () => elicitReply("ok"), draftExecutor: async () => draftReply([]), renderDeps: renderStub(), diagramChoices: choices })
    expect(events.some((e) => e.type === "answer_needed")).toBe(false)
    expect(choices.save).toHaveBeenCalledWith(PROJECT, "erd", "idef1x")
  })
})

describe("step-runner: FLF-418 thẻ ký pháp ERD - trả lời sau khi rời trang (/answer chạy tiếp)", () => {
  it("BE restart giữa lúc chờ thẻ ⇒ /answer ghi lựa chọn, không đi vào vòng câu model, tới gate", async () => {
    seedSpine()
    const spine = db.spines[0] as unknown as SpineT
    const all = orderedSteps(spine)
    spine.steps = all
      .slice(0, all.findIndex((s) => s.id === "S-4.5"))
      .map((s) => ({ id: s.id, status: "accepted" as const, first_seq: 1, last_seq: 1, accepted_at: "2026-01-01T00:00:00.000Z" }))
    spine.progress.current_phase = "S-4"
    spine.progress.current_step = "S-4.4"
    seedSession(true)
    const state: { erdNotation?: string; classDiagram?: boolean } = { classDiagram: true }
    const diagramChoices = {
      load: vi.fn(async () => state),
      save: vi.fn(async (_p: string, _kind: string, value: string) => void (state.erdNotation = value))
    }
    const elicitExecutor = vi.fn(async () => elicitReply("ok"))
    const draftExecutor = vi.fn(async () => draftReply([]))
    const { events, emit } = collectEvents()
    void runStep(PROJECT, "S-4.5", SESSION, USER, emit, { elicitExecutor, draftExecutor, renderDeps: renderStub(), diagramChoices, replyLanguage: "vi" })
    for (let i = 0; i < 200 && !events.some((e) => e.type === "answer_needed"); i++) await new Promise((r) => setTimeout(r, 0))
    dropPendingAnswers()

    const answers = [{ question_id: "Q_erd_notation", answer: "IDEF1X" }]
    const pending = await pendingAnswerFor(PROJECT, "S-4.5", SESSION, { answers })
    const { done } = await resumeWaitingStep(PROJECT, "S-4.5", USER, pending, { answers }, { elicitExecutor, draftExecutor, renderDeps: renderStub(), diagramChoices, replyLanguage: "vi" })
    await done
    expect(diagramChoices.save).toHaveBeenCalledWith(PROJECT, "erd", "idef1x")
    expect((await getRunState(PROJECT, "S-4.5"))?.status).toBe("gate")
    const record = await repo.get(PROJECT)
    expect(record!.decisions.find((d) => d.topic_key === "erd_notation")?.answer).toBe("IDEF1X")
  })
})

describe("step-runner: tin user ghi lặp vào transcript (FLF-400)", () => {
  it("cùng tin cho cùng bước ghi 2 lần liền (2 request chạy giai đoạn) ⇒ transcript 1 tin; bước khác / tin AI vẫn ghi", async () => {
    seedSession(true)
    await Promise.all([recordUserMessage(PROJECT, SESSION, "B-1.5", "Bắt đầu nhé"), recordUserMessage(PROJECT, SESSION, "B-1.5", "Bắt đầu nhé")])
    await recordUserMessage(PROJECT, SESSION, "B-1.5", "Bắt đầu nhé")
    await recordUserMessage(PROJECT, SESSION, "B-1.6", "Bắt đầu nhé")
    await recordAiMessage(PROJECT, SESSION, "B-1.5", "Ổn chưa?")
    await recordAiMessage(PROJECT, SESSION, "B-1.5", "Ổn chưa?")

    const messages = db.sessions.find((s) => s._id === SESSION)!.messages as Array<{ role: string; step: string; content: string }>
    expect(messages.map((m) => [m.role, m.step, m.content])).toEqual([
      ["user", "B-1.5", "Bắt đầu nhé"],
      ["user", "B-1.6", "Bắt đầu nhé"],
      ["ai", "B-1.5", "Ổn chưa?"],
      ["ai", "B-1.5", "Ổn chưa?"]
    ])
  })
})

describe("FLF-431 - S-9.1 vẽ lại hình đang render_error (luồng C #11)", () => {
  const seedErrored = () => {
    seedSpine()
    const spine = db.spines[0] as unknown as SpineT
    spine.use_cases = [{ id: "UC01", name: "Submit Request", actor_ids: ["A01"], function_ids: [], description: "", includes: [], extends: [] }] as never
    spine.diagrams = [
      { id: "D01", kind: "usecase", format: "puml", source: "", section: "fixed:2.2.1", owner_kind: null, owner_id: null, render_status: "error", error: "PlantUML server không phản hồi: fetch failed", source_hash: "old", rendered_at: null }
    ] as never
  }
  const run = (retry: boolean) => {
    const { emit } = collectEvents()
    return runRenderReviewPhase(PROJECT, "S-9.1", [], null, USER, emit, { ...defaultStepRunnerDeps(), renderDeps: renderStub() }, { retryRenderErrors: retry })
  }

  it("retryRenderErrors ⇒ hình lỗi được vẽ lại, hết render_error", async () => {
    seedErrored()
    await run(true)
    const spine = db.spines[0] as unknown as SpineT
    expect(spine.diagrams.filter((d) => d.kind === "usecase").every((d) => d.render_status === "ok")).toBe(true)
  })

  it("không bật ⇒ giữ nguyên hình lỗi (bước khác không tự đi vẽ lại)", async () => {
    seedErrored()
    await run(false)
    const spine = db.spines[0] as unknown as SpineT
    expect(spine.diagrams.find((d) => d.id === "D01")?.render_status).toBe("error")
  })
})

describe("FLF-432 - runPhase với giai đoạn đã qua (luồng C #2)", () => {
  it("client gửi giai đoạn trước giai đoạn của bước tới lượt ⇒ chạy đơn vị tới lượt, không trả 'Đã xong giai đoạn này' rỗng", async () => {
    seedSpine()
    seedSession(true)
    const { emit } = collectEvents()
    // Bước tới lượt thuộc S-3 (mọi bước trước S-3 đã accepted) mà client còn gửi "S-2"
    const result = await runPhase(PROJECT, "S-2", SESSION, USER, emit, { elicitExecutor: async () => elicitReply(), draftExecutor: async () => draftReply([]), renderDeps: renderStub() })
    expect(result.phase).toBe("S-3")
    expect(result.steps.length).toBeGreaterThan(0)
  })

  it("giai đoạn chưa tới vẫn về ngay, không chạy", async () => {
    seedSpine()
    seedSession(true)
    const { emit } = collectEvents()
    const result = await runPhase(PROJECT, "S-6", SESSION, USER, emit, { elicitExecutor: async () => elicitReply(), draftExecutor: async () => draftReply([]), renderDeps: renderStub() })
    expect(result.steps).toEqual([])
  })
})
