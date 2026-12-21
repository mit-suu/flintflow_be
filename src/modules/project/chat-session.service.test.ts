import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import type { Response } from "express"

/** Store trong bộ nhớ thay model Mongoose ChatSession. */
const db = vi.hoisted(() => {
  interface Doc {
    _id: string
    projectId: string
    messages: unknown[]
    is_pipeline: boolean
    /** FLF-260: như schema thật — mặc định `null` (phiên chưa rõ ngôn ngữ). */
    reply_language: "vi" | "en" | null
    createdAt: string
  }
  const rows: Doc[] = []
  let seq = 0
  const copy = <X>(x: X): X => structuredClone(x)
  const withMethods = (doc: Doc | null) =>
    doc
      ? {
          ...copy(doc),
          // Chỉ ghi dữ liệu, không ghi chính hàm `save` vào store (lượt findById sau sẽ structuredClone được)
          save: async function (this: Doc & { save?: unknown }) {
            const { save: _save, ...data } = this
            Object.assign(rows.find((r) => r._id === this._id)!, data)
          }
        }
      : null

  const ChatSession = {
    create: async (input: Partial<Doc>) => {
      const doc: Doc = {
        _id: String(++seq).padStart(24, "a"), // id hợp lệ ObjectId (service kiểm isValidObjectId)
        projectId: String(input.projectId),
        messages: input.messages ?? [],
        is_pipeline: input.is_pipeline ?? false,
        reply_language: input.reply_language ?? null,
        createdAt: new Date(Date.now() + seq).toISOString()
      }
      rows.push(doc)
      return withMethods(doc)
    },
    exists: async (filter: Partial<Doc>) =>
      rows.some((r) => (filter.projectId === undefined || r.projectId === String(filter.projectId)) && (filter.is_pipeline === undefined || r.is_pipeline === filter.is_pipeline))
        ? { _id: "x" }
        : null,
    findById: async (id: string, _proj?: unknown) => withMethods(rows.find((r) => r._id === id) ?? null),
    /** Chỉ hỗ trợ projection `{ messages: { $slice: -1 } }` mà `getChatSessions` dùng. */
    find: (filter: { projectId: string }, projection?: { messages?: { $slice: number } }) => ({
      sort: async (sortSpec: { createdAt?: number }) => {
        const matched = rows.filter((r) => r.projectId === String(filter.projectId)).map(copy)
        matched.sort((a, b) => (sortSpec.createdAt === -1 ? b.createdAt.localeCompare(a.createdAt) : a.createdAt.localeCompare(b.createdAt)))
        const slice = projection?.messages?.$slice
        return slice === undefined ? matched : matched.map((r) => ({ ...r, messages: r.messages.slice(slice) }))
      }
    }),
    findOne: (filter: Partial<Doc>) => ({
      sort: async (sortSpec: { createdAt?: number }) => {
        const matched = rows.filter((r) => filter.projectId === undefined || r.projectId === String(filter.projectId))
        matched.sort((a, b) => (sortSpec.createdAt === -1 ? b.createdAt.localeCompare(a.createdAt) : a.createdAt.localeCompare(b.createdAt)))
        return withMethods(matched[0] ?? null)
      }
    }),
    deleteOne: async (filter: { _id: string; is_pipeline?: boolean }) => {
      const idx = rows.findIndex((r) => r._id === filter._id && (filter.is_pipeline === undefined || r.is_pipeline === filter.is_pipeline))
      if (idx < 0) return { deletedCount: 0 }
      rows.splice(idx, 1)
      return { deletedCount: 1 }
    },
    updateOne: async (filter: { _id: string }, update: Partial<Doc> | { $push: unknown }) => {
      const row = rows.find((r) => r._id === filter._id)
      if (row && !("$push" in update)) Object.assign(row, update)
      return { modifiedCount: row ? 1 : 0 }
    }
  }
  const reset = () => {
    rows.length = 0
    seq = 0
  }
  return { ChatSession, rows, reset }
})

vi.mock("./chat-session.model.js", () => ({ ChatSession: db.ChatSession }))

const aiMocks = vi.hoisted(() => ({
  executeAiAction: vi.fn(),
  executeAiActionStream: vi.fn()
}))
vi.mock("../../shared/ai/ai-action.service.js", () => aiMocks)
vi.mock("../../shared/ai/document-context.service.js", () => ({
  buildDocumentContext: vi.fn(async () => ({ contextText: "", tokenCount: 0, documentsUsed: 0, usedSummary: false }))
}))
vi.mock("../../shared/ai/prompt-registry.service.js", () => ({
  getPromptTemplate: vi.fn(async () => ({ actionType: "chat", template: "x", providerConfig: { provider: "mock", model: "mock", maxTokens: 100 } }))
}))

/** T17: change flow gọi từ session không pipeline — giữ `isChangeInstruction` thật, chỉ giả `preview`. */
const changeMocks = vi.hoisted(() => ({ preview: vi.fn() }))
vi.mock("../spine/change.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../spine/change.service.js")>()
  return { ...actual, preview: changeMocks.preview, previewAndMaybeApply: changeMocks.preview }
})
const spineRepoMocks = vi.hoisted(() => ({ get: vi.fn() }))
vi.mock("../spine/spine.repository.js", () => spineRepoMocks)

/** FLF-260: ngôn ngữ tài khoản (`User.locale`) — mặc định chưa chọn. */
const account = vi.hoisted(() => ({ locale: null as "vi" | "en" | null }))
vi.mock("../user/account-locale.js", () => ({ accountLocaleOf: vi.fn(async () => account.locale) }))
/** FLF-260: `submitAnswer` giả để xem ngôn ngữ phiên đã ghi trước khi tin chuyển cho step (mặc định: không có lượt chờ). */
const stepMocks = vi.hoisted(() => ({ submitAnswer: vi.fn() }))
vi.mock("../pipeline/step-runner.service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline/step-runner.service.js")>()
  return { ...actual, submitAnswer: stepMocks.submitAnswer }
})

/** Chế độ 1: mọi thay đổi đi qua CR ⇒ lượt CHAT không được rẽ sang change flow (mặc định: sửa qua chat được). */
const mode1Mocks = vi.hoisted(() => ({ changesRequireCr: vi.fn(async () => false) }))
vi.mock("../import/mode1-guard.js", () => mode1Mocks)

import { ActionType } from "../../shared/ai/ai-action.types.js"
import { createChatSession, deleteChatSession, getChatSessions, sendMessageAndGetResponse, sendMessageStream, assertChatSessionOwnership, PIPELINE_SESSION_LOCKED } from "./chat-session.service.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { resetUserMessageClaims } from "./user-message-dedupe.js"
import { TransactionRejectedError } from "../spine/op-engine.js"
import { previewPayload } from "../spine/change-transcript.js"
import type { ChangePreviewResult } from "../spine/change.service.js"

const PROJECT = "650000000000000000000001"
const OTHER_PROJECT = "650000000000000000000002"

beforeEach(() => {
  resetUserMessageClaims()
  db.reset()
  aiMocks.executeAiAction.mockReset()
  aiMocks.executeAiActionStream.mockReset()
  changeMocks.preview.mockReset()
  spineRepoMocks.get.mockReset()
  stepMocks.submitAnswer.mockReset().mockResolvedValue(false)
  mode1Mocks.changesRequireCr.mockReset().mockResolvedValue(false)
  account.locale = null
  // T20: `tryAnswerRunningStep` đọc `progress.current_step` ⇒ stub phải có `progress` như bản ghi thật
  // FLF-244: CHAT/lệnh sửa dựng tóm tắt từ `project` + `decisions` + `addendum` ⇒ stub có đủ các field đó
  spineRepoMocks.get.mockResolvedValue({
    projectId: PROJECT,
    spine_version: 7,
    progress: { current_step: null },
    project: { vision: null, goals: [] },
    decisions: [],
    addendum: []
  })
})

describe("chat-session bất biến 7 (srs-spine.md §6)", () => {
  it("createChatSession: session đầu giữ is_pipeline=true, session sau false, session đầu vẫn là pipeline", async () => {
    const first = await createChatSession(PROJECT)
    const second = await createChatSession(PROJECT)
    expect(first.is_pipeline).toBe(true)
    expect(second.is_pipeline).toBe(false)
    expect(db.rows.find((r) => r._id === String(first._id))!.is_pipeline).toBe(true)
  })

  it("FLF-244: deleteChatSession phiên pipeline ⇒ 409 PIPELINE_SESSION_LOCKED, không xoá, không promote", async () => {
    const pipeline = await createChatSession(PROJECT)
    await createChatSession(PROJECT)

    const err = await deleteChatSession(String(pipeline._id)).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).statusCode).toBe(409)
    expect((err as ApiError).code).toBe(PIPELINE_SESSION_LOCKED)
    const remaining = db.rows.filter((r) => r.projectId === PROJECT)
    expect(remaining).toHaveLength(2)
    expect(remaining.filter((r) => r.is_pipeline).map((r) => r._id)).toEqual([String(pipeline._id)])
  })

  it("FLF-244: getChatSessions trả mỗi phiên kèm đúng tin cuối, mới nhất trước", async () => {
    const first = await createChatSession(PROJECT)
    const second = await createChatSession(PROJECT)
    db.rows.find((r) => r._id === String(first._id))!.messages = [{ role: "user", content: "a" }, { role: "ai", content: "b" }]

    const list = await getChatSessions(PROJECT)

    expect(list.map((s) => String(s._id))).toEqual([String(second._id), String(first._id)])
    expect(list[1].messages).toEqual([{ role: "ai", content: "b" }])
    expect(list[0].messages).toEqual([])
  })

  it("deleteChatSession: xoá session không pipeline không đụng tới session pipeline hiện có", async () => {
    const pipeline = await createChatSession(PROJECT)
    const second = await createChatSession(PROJECT)

    await deleteChatSession(String(second._id))

    const remaining = db.rows.filter((r) => r.projectId === PROJECT)
    expect(remaining).toHaveLength(1)
    expect(remaining[0]._id).toBe(String(pipeline._id))
    expect(remaining[0].is_pipeline).toBe(true)
  })

  it("sendMessage* ở session KHÔNG pipeline chỉ cho CHAT - discoveryStep bị bỏ qua, không gọi CHAT_DISCOVERY", async () => {
    const pipeline = await createChatSession(PROJECT)
    const chatOnly = await createChatSession(PROJECT)
    expect(pipeline.is_pipeline).toBe(true)
    expect(chatOnly.is_pipeline).toBe(false)

    aiMocks.executeAiAction.mockResolvedValue({
      success: true,
      data: { reply: "ok", questions: [] },
      rawText: "{}",
      actionType: ActionType.CHAT,
      provider: "mock",
      aiModel: "mock",
      tokensUsed: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      latencyMs: 1,
      logId: "log-1",
      cost: 1
    })

    await sendMessageAndGetResponse(PROJECT, String(chatOnly._id), "hello", "vision_problem", "user-1", 1)

    expect(aiMocks.executeAiAction).toHaveBeenCalledTimes(1)
    expect(aiMocks.executeAiAction.mock.calls[0][0]).toBe(ActionType.CHAT)
  })
})

describe("assertChatSessionOwnership (F5 - chặn IDOR: chatId phải thuộc đúng projectId)", () => {
  it("chatId thuộc project khác ⇒ 404 CHAT_SESSION_NOT_FOUND (không lộ chatId có tồn tại hay không)", async () => {
    const session = await createChatSession(PROJECT)

    const err = await assertChatSessionOwnership(OTHER_PROJECT, String(session._id)).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).statusCode).toBe(404)
    expect((err as ApiError).code).toBe("CHAT_SESSION_NOT_FOUND")
  })

  it("chatId không tồn tại ⇒ 404 CHAT_SESSION_NOT_FOUND", async () => {
    const err = await assertChatSessionOwnership(PROJECT, "000000000000000000000000").catch((e: unknown) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).code).toBe("CHAT_SESSION_NOT_FOUND")
  })

  it("chatId thuộc đúng project ⇒ trả về session", async () => {
    const session = await createChatSession(PROJECT)
    const found = await assertChatSessionOwnership(PROJECT, String(session._id))
    expect(String(found._id)).toBe(String(session._id))
  })
})

describe("T17 - lệnh sửa đi qua change flow (mọi session)", () => {
  const USER = "650000000000000000000010"

  it("lệnh sửa: gọi change.service.preview, ghi thẻ preview vào transcript, KHÔNG gọi CHAT", async () => {
    const pipeline = await createChatSession(PROJECT)
    const plain = await createChatSession(PROJECT)
    expect(plain.is_pipeline).toBe(false)
    void pipeline

    changeMocks.preview.mockResolvedValue({
      ok: true,
      txn: "t",
      base_version: 7,
      ops: [],
      changes: [{ op: "set", path: "actors[id=A01].name", before: "Founder", value: "Product Owner", reason: null }],
      violations: [],
      referrers: [],
      branch: "dependent",
      impact: { fields: ["actors[id=A01].name"], sections: [{ id: "fixed:2.1", relation: "owner" }], diagrams: ["usecase"], referrers: [] },
      preview_id: "pv-1"
    })

    const session = await sendMessageAndGetResponse(PROJECT, String(plain._id), "Đổi tên actor A01 thành Product Owner", "overview", USER)

    expect(changeMocks.preview).toHaveBeenCalledWith(PROJECT, USER, {
      instruction: "Đổi tên actor A01 thành Product Owner",
      base_version: 7,
      chat_history: "",
      reply_language: "vi"
    })
    expect(aiMocks.executeAiAction).not.toHaveBeenCalled()

    const last = session.messages[session.messages.length - 1] as { role: string; content: string }
    expect(last.role).toBe("ai")
    const payload = JSON.parse(last.content) as { kind: string; preview_id: string; branch: string }
    expect(payload).toMatchObject({ kind: "change_preview", preview_id: "pv-1", branch: "dependent" })
  })

  it("câu hỏi thường vẫn đi CHAT, không đụng change flow", async () => {
    await createChatSession(PROJECT)
    const plain = await createChatSession(PROJECT)
    aiMocks.executeAiAction.mockResolvedValue({ data: { reply: "ok", questions: [] }, tokensUsed: {}, cost: 0 })

    await sendMessageAndGetResponse(PROJECT, String(plain._id), "Tài liệu này đang thiếu gì?", "overview", USER)

    expect(changeMocks.preview).not.toHaveBeenCalled()
    expect(aiMocks.executeAiAction).toHaveBeenCalledWith(ActionType.CHAT, expect.anything(), PROJECT, USER)
  })

  describe("CHAT báo edit_request: lệnh sửa mà luật nhận lệnh bỏ sót", () => {
    const POLITE = "Thêm giúp tôi nút xuất Excel ở màn báo cáo được không?"
    const previewOk = {
      ok: true,
      txn: "t",
      base_version: 7,
      ops: [],
      changes: [{ op: "add", path: "screens[id=S03].actions[]", before: null, value: "Export Excel", reason: null }],
      violations: [],
      referrers: [],
      branch: "dependent",
      impact: { fields: [], sections: [], diagrams: [], referrers: [] },
      preview_id: "pv-9"
    }

    it("JSON: model trả edit_request ⇒ dựng bản xem trước, không lưu lời CHAT; prompt nhận edit_in_chat = yes", async () => {
      await createChatSession(PROJECT)
      const plain = await createChatSession(PROJECT)
      aiMocks.executeAiAction.mockResolvedValue({ data: { reply: "Tôi dựng bản sửa ngay.", questions: [], edit_request: true }, tokensUsed: {}, cost: 0 })
      changeMocks.preview.mockResolvedValue(previewOk)

      const session = await sendMessageAndGetResponse(PROJECT, String(plain._id), POLITE, "overview", USER)

      expect(aiMocks.executeAiAction.mock.calls[0][1].promptVariables.edit_in_chat).toBe("yes")
      expect(changeMocks.preview).toHaveBeenCalledWith(PROJECT, USER, expect.objectContaining({ instruction: POLITE }))
      const ai = session.messages.filter((m) => (m as { role: string }).role === "ai") as { content: string }[]
      expect(ai).toHaveLength(1)
      expect(JSON.parse(ai[0].content)).toMatchObject({ kind: "change_preview", preview_id: "pv-9" })
    })

    it("chế độ 1 ⇒ edit_in_chat = no, không rẽ sang change flow, edit_request không lưu vào tin", async () => {
      mode1Mocks.changesRequireCr.mockResolvedValue(true)
      await createChatSession(PROJECT)
      const plain = await createChatSession(PROJECT)
      aiMocks.executeAiAction.mockResolvedValue({ data: { reply: "Bạn tạo change request nhé.", questions: [], edit_request: true }, tokensUsed: {}, cost: 0 })

      const session = await sendMessageAndGetResponse(PROJECT, String(plain._id), POLITE, "overview", USER)

      expect(aiMocks.executeAiAction.mock.calls[0][1].promptVariables.edit_in_chat).toBe("no")
      expect(changeMocks.preview).not.toHaveBeenCalled()
      const last = session.messages[session.messages.length - 1] as { content: string }
      expect(JSON.parse(last.content)).toEqual({ reply: "Bạn tạo change request nhé.", questions: [] })
    })

    it("không có edit_request ⇒ CHAT như cũ", async () => {
      await createChatSession(PROJECT)
      const plain = await createChatSession(PROJECT)
      aiMocks.executeAiAction.mockResolvedValue({ data: { reply: "Có nên đổi thì tuỳ mục tiêu.", questions: [] }, tokensUsed: {}, cost: 0 })

      await sendMessageAndGetResponse(PROJECT, String(plain._id), "Có nên đổi tên actor A01 không?", "overview", USER)

      expect(changeMocks.preview).not.toHaveBeenCalled()
    })

    it("SSE: model trả edit_request ⇒ một sự kiện finish mang bản xem trước, không lưu lời CHAT", async () => {
      await createChatSession(PROJECT)
      const plain = await createChatSession(PROJECT)
      aiMocks.executeAiActionStream.mockResolvedValue({ data: { reply: "Tôi dựng bản sửa ngay.", questions: [], edit_request: true }, tokensUsed: {}, cost: 0 })
      changeMocks.preview.mockResolvedValue(previewOk)
      const writes: string[] = []
      const res = { destroyed: false, writableEnded: false, write: (s: string) => writes.push(s), end: () => undefined } as unknown as Response

      await sendMessageStream(PROJECT, String(plain._id), POLITE, "overview", USER, res)

      const finishes = writes.filter((w) => w.includes("\"type\":\"finish\""))
      expect(finishes).toHaveLength(1)
      expect(finishes[0]).toContain("pv-9")
      const stored = db.rows.find((r) => r._id === String(plain._id))!.messages as { role: string }[]
      expect(stored.filter((m) => m.role === "ai")).toHaveLength(1)
    })
  })

  it("FLF-201 (BUG-09): lệnh sửa trong session pipeline cũng đi change flow, không để CHAT hứa suông", async () => {
    const pipeline = await createChatSession(PROJECT)
    aiMocks.executeAiAction.mockResolvedValue({ data: { reply: "ok", questions: [] }, tokensUsed: {}, cost: 0 })
    changeMocks.preview.mockResolvedValue({
      ok: true,
      txn: "t",
      base_version: 7,
      ops: [],
      changes: [{ op: "add", path: "use_cases[id=UC18]", before: { _absent: true }, value: { id: "UC18" }, reason: null }],
      violations: [],
      referrers: [],
      branch: "dependent",
      preview_id: "pv-2"
    })

    const session = await sendMessageAndGetResponse(PROJECT, String(pipeline._id), "Thêm use case nhắc lịch hẹn", "overview", USER)

    expect(changeMocks.preview).toHaveBeenCalled()
    expect(aiMocks.executeAiAction, "không gọi CHAT: câu trả lời là bản xem trước thật").not.toHaveBeenCalled()
    const last = session.messages[session.messages.length - 1] as { role: string; content: string }
    expect(JSON.parse(last.content)).toMatchObject({ kind: "change_preview" })
  })

  it("project chưa có Spine ⇒ không chuyển hướng, vẫn CHAT", async () => {
    await createChatSession(PROJECT)
    const plain = await createChatSession(PROJECT)
    spineRepoMocks.get.mockResolvedValue(null)
    aiMocks.executeAiAction.mockResolvedValue({ data: { reply: "ok", questions: [] }, tokensUsed: {}, cost: 0 })

    await sendMessageAndGetResponse(PROJECT, String(plain._id), "Thêm actor Guest", "overview", USER)

    expect(changeMocks.preview).not.toHaveBeenCalled()
    expect(aiMocks.executeAiAction).toHaveBeenCalled()
  })

  it("preview lỗi ⇒ ghi thẻ change_error, không làm hỏng phiên chat", async () => {
    await createChatSession(PROJECT)
    const plain = await createChatSession(PROJECT)
    changeMocks.preview.mockRejectedValue(new ApiError(402, "Không đủ credit", "INSUFFICIENT_CREDIT"))

    const session = await sendMessageAndGetResponse(PROJECT, String(plain._id), "Xoá actor A08", "overview", USER)

    const last = session.messages[session.messages.length - 1] as { content: string }
    expect(JSON.parse(last.content)).toMatchObject({ kind: "change_error", reply: "Không đủ credit" })
  })

  it("FLF-247: lô op bị từ chối ⇒ change_error là câu thường, không path op", async () => {
    await createChatSession(PROJECT)
    const plain = await createChatSession(PROJECT)
    changeMocks.preview.mockRejectedValue(
      new TransactionRejectedError("OP_INVALID", [{ rule: "path_not_resolved", message: "Không resolve được actors[id=A08]", path: "actors[id=A08]" }])
    )

    const session = await sendMessageAndGetResponse(PROJECT, String(plain._id), "Xoá actor A08", "overview", USER)

    const last = session.messages[session.messages.length - 1] as { content: string }
    const payload = JSON.parse(last.content) as { kind: string; reply: string }
    expect(payload.kind).toBe("change_error")
    expect(payload.reply).toBe("Không tìm thấy mục cần sửa. Hãy nói rõ tên mục (ví dụ: màn “Đặt lịch”, chức năng “Huỷ lịch”).")
    expect(payload.reply).not.toContain("actors[")
  })
})

describe("FLF-244 - ngữ cảnh CHAT: không lặp tin hiện tại, có tóm tắt hội thoại", () => {
  const USER = "650000000000000000000010"
  const reply = { data: { reply: "ok", questions: [] }, tokensUsed: {}, cost: 0 }
  const historyOf = () => (aiMocks.executeAiAction.mock.calls[0][1] as { promptVariables: { chat_history: string; input_text: string } }).promptVariables

  it("chat_history không chứa tin đang gửi (tin đó chỉ nằm ở input_text)", async () => {
    await createChatSession(PROJECT)
    const plain = await createChatSession(PROJECT)
    aiMocks.executeAiAction.mockResolvedValue(reply)

    await sendMessageAndGetResponse(PROJECT, String(plain._id), "Câu hỏi đầu tiên?", "overview", USER)
    await sendMessageAndGetResponse(PROJECT, String(plain._id), "Câu hỏi thứ hai?", "overview", USER)

    const second = aiMocks.executeAiAction.mock.calls[1][1] as { promptVariables: { chat_history: string; input_text: string } }
    expect(second.promptVariables.input_text).toBe("Câu hỏi thứ hai?")
    expect(second.promptVariables.chat_history).toContain("User: Câu hỏi đầu tiên?")
    expect(second.promptVariables.chat_history).not.toContain("Câu hỏi thứ hai?")
  })

  it("có Spine ⇒ chat_history mở đầu bằng tóm tắt (ý tưởng, điều đã chốt)", async () => {
    await createChatSession(PROJECT)
    const plain = await createChatSession(PROJECT)
    spineRepoMocks.get.mockResolvedValue({
      projectId: PROJECT,
      spine_version: 7,
      progress: { current_step: null },
      project: { vision: "Ứng dụng đặt lịch cắt tóc", goals: [] },
      decisions: [],
      addendum: []
    })
    aiMocks.executeAiAction.mockResolvedValue(reply)

    await sendMessageAndGetResponse(PROJECT, String(plain._id), "Tài liệu đang thiếu gì?", "overview", USER)

    expect(historyOf().chat_history).toMatch(/^Tóm tắt hội thoại trước: Ý tưởng: Ứng dụng đặt lịch cắt tóc/)
  })
})

describe("FLF-260 - chat trả lời theo ngôn ngữ user đang viết", () => {
  const USER = "650000000000000000000010"
  const reply = { data: { reply: "ok", questions: [] }, tokensUsed: {}, cost: 0 }
  const PREVIEW = {
    ok: true,
    txn: "t",
    base_version: 7,
    ops: [],
    changes: [{ op: "set", path: "actors[id=A01].name", before: "Founder", value: "Product Owner", reason: null }],
    violations: [],
    referrers: [],
    branch: "dependent",
    preview_id: "pv-1"
  }
  /** Thẻ xem trước mà change flow ghi cho `PREVIEW` theo ngôn ngữ — so với hàm thật, không chép câu. */
  const previewCard = (language: "vi" | "en") => previewPayload(PREVIEW as unknown as ChangePreviewResult, language)
  const EN_FALLBACK = "Sorry, the system could not reach the AI. Please check the credit wallet or try again later."
  const VI_FALLBACK = "Rất tiếc, hệ thống gặp gián đoạn khi kết nối với AI. Vui lòng kiểm tra ví credit hoặc thử lại sau."

  /** Input của lượt gọi model thứ `i` (JSON: `executeAiAction`, SSE: `executeAiActionStream`). */
  const inputOf = (mock: typeof aiMocks.executeAiAction, i: number) =>
    mock.mock.calls[i][1] as { promptVariables: Record<string, unknown>; replyLanguage?: string }
  const stored = (id: string) => db.rows.find((r) => r._id === id)!
  /** Phiên phụ (không pipeline): tin đi thẳng CHAT hoặc change flow. */
  const plainSession = async (): Promise<string> => {
    await createChatSession(PROJECT)
    return String((await createChatSession(PROJECT))._id)
  }
  const lastReply = (session: { messages: unknown[] }): string => {
    const last = session.messages[session.messages.length - 1] as { content: string }
    return (JSON.parse(last.content) as { reply: string }).reply
  }
  /** `res` giả của SSE: gom các sự kiện `data:` đã ghi. */
  const sseResponse = () => {
    const res = {
      destroyed: false,
      writableEnded: false,
      events: [] as Array<Record<string, unknown>>,
      write: (chunk: string) => {
        res.events.push(JSON.parse(chunk.replace(/^data: /, "")) as Record<string, unknown>)
        return true
      },
      end: () => {
        res.writableEnded = true
      }
    }
    return res
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("bấm chọn nhãn thẻ AI viết (có tên riêng tiếng Việt) ⇒ không đổi ngôn ngữ phiên; chữ user gõ thêm vẫn được đoán", async () => {
    const id = await plainSession()
    const card = {
      data: { reply: "Which hospital pilots first?", questions: [{ question: "Which hospital?", options: [{ label: "Bạch Mai Hospital" }, { label: "Chợ Rẫy Hospital" }] }] },
      tokensUsed: {},
      cost: 0
    }
    aiMocks.executeAiAction.mockResolvedValueOnce(card).mockResolvedValue(reply)

    await sendMessageAndGetResponse(PROJECT, id, "Which hospitals should we support first?", "overview", USER)
    expect(stored(id).reply_language).toBe("en")
    await sendMessageAndGetResponse(PROJECT, id, "Bạch Mai Hospital", "overview", USER)
    expect(stored(id).reply_language).toBe("en")
    expect(inputOf(aiMocks.executeAiAction, 1).replyLanguage).toBe("en")
  })

  it("tin tiếng Anh ⇒ CHAT nhận replyLanguage en, phiên ghi en; 'ok' giữ en; tin tiếng Việt đổi về vi", async () => {
    const id = await plainSession()
    aiMocks.executeAiAction.mockResolvedValue(reply)

    await sendMessageAndGetResponse(PROJECT, id, "Can you explain what this document is still missing?", "overview", USER)
    expect(inputOf(aiMocks.executeAiAction, 0).replyLanguage).toBe("en")
    expect(stored(id).reply_language).toBe("en")

    await sendMessageAndGetResponse(PROJECT, id, "ok", "overview", USER)
    expect(inputOf(aiMocks.executeAiAction, 1).replyLanguage).toBe("en")
    expect(stored(id).reply_language).toBe("en")

    await sendMessageAndGetResponse(PROJECT, id, "Tài liệu này đang thiếu gì?", "overview", USER)
    expect(inputOf(aiMocks.executeAiAction, 2).replyLanguage).toBe("vi")
    expect(stored(id).reply_language).toBe("vi")
  })

  it("phiên mới gõ 'ok' ⇒ ngôn ngữ tài khoản, chưa chọn thì vi; phiên vẫn chưa ghi ngôn ngữ", async () => {
    const id = await plainSession()
    aiMocks.executeAiAction.mockResolvedValue(reply)

    await sendMessageAndGetResponse(PROJECT, id, "ok", "overview", USER)
    expect(inputOf(aiMocks.executeAiAction, 0).replyLanguage).toBe("vi")
    expect(stored(id).reply_language).toBeNull()

    account.locale = "en"
    await sendMessageAndGetResponse(PROJECT, id, "ok", "overview", USER)
    expect(inputOf(aiMocks.executeAiAction, 1).replyLanguage).toBe("en")
    expect(stored(id).reply_language).toBeNull()
  })

  it("AI lỗi: phiên tiếng Anh ⇒ câu báo lỗi tiếng Anh; phiên chưa rõ ngôn ngữ ⇒ câu tiếng Việt như cũ", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const en = await plainSession()
    aiMocks.executeAiAction.mockResolvedValueOnce(reply).mockRejectedValueOnce(new Error("AI down"))
    await sendMessageAndGetResponse(PROJECT, en, "Can you explain the login flow?", "overview", USER)
    expect(lastReply(await sendMessageAndGetResponse(PROJECT, en, "ok", "overview", USER))).toBe(EN_FALLBACK)

    const fresh = await plainSession()
    aiMocks.executeAiAction.mockRejectedValueOnce(new Error("AI down"))
    expect(lastReply(await sendMessageAndGetResponse(PROJECT, fresh, "ok", "overview", USER))).toBe(VI_FALLBACK)
  })

  it("lệnh sửa tiếng Anh ⇒ phiên ghi en, preview nhận reply_language en, thẻ xem trước tiếng Anh, không gọi CHAT", async () => {
    const id = await plainSession()
    changeMocks.preview.mockResolvedValue(PREVIEW)

    const session = await sendMessageAndGetResponse(PROJECT, id, "Please rename actor A01 to Product Owner", "overview", USER)

    expect(changeMocks.preview).toHaveBeenCalledWith(PROJECT, USER, {
      instruction: "Please rename actor A01 to Product Owner",
      base_version: 7,
      chat_history: "",
      reply_language: "en"
    })
    expect(stored(id).reply_language).toBe("en")
    const last = session.messages[session.messages.length - 1] as { content: string }
    expect(previewCard("en")).not.toEqual(previewCard("vi"))
    expect(JSON.parse(last.content)).toEqual(previewCard("en"))
    expect(aiMocks.executeAiAction).not.toHaveBeenCalled()
  })

  it("phiên pipeline đang chờ trả lời: ngôn ngữ phiên đã ghi xong trước khi tin chuyển cho step", async () => {
    const id = String((await createChatSession(PROJECT))._id)
    spineRepoMocks.get.mockResolvedValue({
      projectId: PROJECT,
      spine_version: 7,
      progress: { current_step: "B-0.1" },
      project: { vision: null, goals: [] },
      decisions: [],
      addendum: []
    })
    let languageAtHandoff: unknown
    stepMocks.submitAnswer.mockImplementation(async () => {
      languageAtHandoff = stored(id).reply_language
      return true
    })
    const message = "We mostly sell to small clinics and they need online booking."

    await sendMessageAndGetResponse(PROJECT, id, message, "B-0.1", USER)

    expect(stepMocks.submitAnswer).toHaveBeenCalledWith(PROJECT, "B-0.1", id, { answers: [], message, messageRecorded: true })
    expect(languageAtHandoff).toBe("en")
    expect(aiMocks.executeAiAction).not.toHaveBeenCalled()
  })

  it("SSE: tin tiếng Anh ⇒ stream CHAT nhận replyLanguage en, phiên ghi en; 'ok' giữ en", async () => {
    const id = await plainSession()
    aiMocks.executeAiActionStream.mockResolvedValue(reply)

    const first = sseResponse()
    await sendMessageStream(PROJECT, id, "Could you explain how the booking flow works?", "overview", USER, first as unknown as Response)
    expect(inputOf(aiMocks.executeAiActionStream, 0).replyLanguage).toBe("en")
    expect(stored(id).reply_language).toBe("en")
    expect(first.events[first.events.length - 1]).toMatchObject({ type: "finish", data: { reply: "ok" } })

    await sendMessageStream(PROJECT, id, "ok", "overview", USER, sseResponse() as unknown as Response)
    expect(inputOf(aiMocks.executeAiActionStream, 1).replyLanguage).toBe("en")
    expect(stored(id).reply_language).toBe("en")
  })

  it("SSE: lệnh sửa tiếng Anh ⇒ preview nhận reply_language en, trả đúng một sự kiện finish", async () => {
    const id = await plainSession()
    changeMocks.preview.mockResolvedValue(PREVIEW)
    const res = sseResponse()

    await sendMessageStream(PROJECT, id, "Please rename actor A01 to Product Owner", "overview", USER, res as unknown as Response)

    expect(changeMocks.preview).toHaveBeenCalledWith(PROJECT, USER, expect.objectContaining({ reply_language: "en" }))
    expect(stored(id).reply_language).toBe("en")
    // Bản xem trước đầy đủ đi kèm `finish` (FE mở thẻ có nút Áp dụng), transcript vẫn chỉ lưu thẻ gọn
    expect(res.events).toEqual([expect.objectContaining({ type: "finish", data: { ...previewCard("en"), preview: PREVIEW } })])
    expect(aiMocks.executeAiActionStream).not.toHaveBeenCalled()
  })

  it("SSE: user dừng giữa lượt stream ⇒ signal tới executeAiActionStream, giữ tin user, không ghi tin AI, không gửi error", async () => {
    const id = await plainSession()
    const stop = new AbortController()
    aiMocks.executeAiActionStream.mockImplementation(async () => {
      stop.abort()
      throw new Error("aborted")
    })
    const res = sseResponse()

    await sendMessageStream(PROJECT, id, "Explain the booking flow", "overview", USER, res as unknown as Response, undefined, { signal: stop.signal })

    expect(aiMocks.executeAiActionStream.mock.calls[0][5]).toEqual({ signal: stop.signal })
    const messages = stored(id).messages as Array<{ role: string; content: string }>
    expect(messages[messages.length - 1]).toMatchObject({ role: "user", content: "Explain the booking flow" })
    expect(res.events).toEqual([])
  })

  it("SSE: dừng lúc đang dựng bản sửa (AI nhận là lệnh sửa) ⇒ signal tới bước sửa, không ghi tin AI, không gửi finish (FLF-546)", async () => {
    const id = await plainSession()
    const stop = new AbortController()
    aiMocks.executeAiActionStream.mockResolvedValue({ data: { reply: "Mình dựng bản sửa.", questions: [], edit_request: true }, tokensUsed: {}, cost: 0 })
    changeMocks.preview.mockImplementation(async () => {
      stop.abort()
      return { ok: true, preview_id: "pv-1", changes: [{ path: "actors[id=A01].name" }], base_version: 1 }
    })
    const res = sseResponse()

    await sendMessageStream(PROJECT, id, "Thêm giúp nút xuất Excel được không?", "overview", USER, res as unknown as Response, undefined, { signal: stop.signal })

    expect(changeMocks.preview.mock.calls[0][5]).toBe(stop.signal)
    const messages = stored(id).messages as Array<{ role: string }>
    expect(messages[messages.length - 1].role).toBe("user")
    expect(res.events).toEqual([])
  })

  it("SSE: dừng sát lúc model vừa trả xong ⇒ vẫn không ghi tin AI", async () => {
    const id = await plainSession()
    const stop = new AbortController()
    aiMocks.executeAiActionStream.mockImplementation(async () => {
      stop.abort()
      return reply
    })
    const res = sseResponse()

    await sendMessageStream(PROJECT, id, "Explain the booking flow", "overview", USER, res as unknown as Response, undefined, { signal: stop.signal })

    const messages = stored(id).messages as Array<{ role: string }>
    expect(messages[messages.length - 1].role).toBe("user")
    expect(res.events).toEqual([])
  })
})

describe("FLF-355 - chat: một lượt một loại câu, loại kia hỏi ở lượt kế", () => {
  const USER = "650000000000000000000010"
  const MIXED = {
    reply: "Mình hỏi thêm.",
    questions: [
      { question: "Ai duyệt lịch hẹn?" },
      { question: "Nền tảng?", options: [{ label: "Web" }, { label: "Mobile" }] },
      { question: "Có cần nhắc lịch không?" }
    ]
  }
  const plainSession = async (): Promise<string> => {
    await createChatSession(PROJECT)
    return String((await createChatSession(PROJECT))._id)
  }
  const aiMessages = (id: string) =>
    (db.rows.find((r) => r._id === id)!.messages as { role: string; content: string }[])
      .filter((m) => m.role === "ai")
      .map((m) => JSON.parse(m.content) as { reply: string; questions: { question: string }[]; deferred_questions?: { question: string }[] })

  it("lượt trộn ⇒ lưu nhóm câu đầu, nhóm khác loại chờ; tin user kế tiếp nhận nhóm đó mà không gọi CHAT", async () => {
    const id = await plainSession()
    aiMocks.executeAiAction.mockResolvedValueOnce({ data: MIXED, tokensUsed: {}, cost: 0 })

    await sendMessageAndGetResponse(PROJECT, id, "Mình muốn làm app đặt lịch", "overview", USER)
    const [first] = aiMessages(id)
    expect(first.questions.map((q) => q.question)).toEqual(["Ai duyệt lịch hẹn?", "Có cần nhắc lịch không?"])
    expect(first.deferred_questions?.map((q) => q.question)).toEqual(["Nền tảng?"])

    await sendMessageAndGetResponse(PROJECT, id, "1. Lễ tân\n2. Có", "overview", USER)
    expect(aiMocks.executeAiAction).toHaveBeenCalledTimes(1)
    const second = aiMessages(id)[1]
    expect(second).toEqual({ reply: "Cảm ơn bạn. Mình hỏi thêm mấy câu nữa nhé:", questions: [{ question: "Nền tảng?", options: [{ label: "Web" }, { label: "Mobile" }], multiple: false }] })

    // Hết nhóm chờ ⇒ tin sau đi CHAT như thường
    aiMocks.executeAiAction.mockResolvedValueOnce({ data: { reply: "ok", questions: [] }, tokensUsed: {}, cost: 0 })
    await sendMessageAndGetResponse(PROJECT, id, "Web", "overview", USER)
    expect(aiMocks.executeAiAction).toHaveBeenCalledTimes(2)
  })

  it("lượt một loại ⇒ không có deferred_questions", async () => {
    const id = await plainSession()
    aiMocks.executeAiAction.mockResolvedValueOnce({ data: { reply: "Hỏi", questions: [{ question: "Ai duyệt?" }] }, tokensUsed: {}, cost: 0 })
    await sendMessageAndGetResponse(PROJECT, id, "Xin chào", "overview", USER)
    expect(aiMessages(id)[0]).not.toHaveProperty("deferred_questions")
  })

  it("SSE: nhóm chờ trả về đúng một sự kiện finish, không gọi stream CHAT", async () => {
    const id = await plainSession()
    aiMocks.executeAiActionStream.mockResolvedValueOnce({ data: MIXED, tokensUsed: {}, cost: 0 })
    const events: Array<Record<string, unknown>> = []
    const res = () => {
      const r = {
        destroyed: false,
        writableEnded: false,
        write: (chunk: string) => {
          events.push(JSON.parse(chunk.replace(/^data: /, "")) as Record<string, unknown>)
          return true
        },
        end: () => {
          r.writableEnded = true
        }
      }
      return r as unknown as Response
    }
    await sendMessageStream(PROJECT, id, "Mình muốn làm app đặt lịch", "overview", USER, res())
    events.length = 0
    await sendMessageStream(PROJECT, id, "Lễ tân", "overview", USER, res())
    expect(aiMocks.executeAiActionStream).toHaveBeenCalledTimes(1)
    expect(events).toEqual([expect.objectContaining({ type: "finish", data: { reply: "Cảm ơn bạn. Mình hỏi thêm mấy câu nữa nhé:", questions: [{ question: "Nền tảng?", options: [{ label: "Web" }, { label: "Mobile" }], multiple: false }] } })])
  })
})

describe("FLF-400 - tin user gửi lặp liền tay", () => {
  const USER_ID = "650000000000000000000099"
  const reply = { data: { reply: "ok", questions: [] }, tokensUsed: {}, cost: 0 }
  const plainSession = async (): Promise<string> => {
    await createChatSession(PROJECT)
    return String((await createChatSession(PROJECT))._id)
  }
  const userMessages = (id: string, content: string) =>
    (db.rows.find((r) => r._id === id)!.messages as Array<{ role: string; content: string }>).filter((m) => m.role === "user" && m.content === content)
  /** Lượt gọi model treo tới khi test cho chạy tiếp — lần gửi thứ hai tới khi lượt đầu còn đang chạy. */
  const heldAi = () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    return { gate, release }
  }
  const sseResponse = () => {
    const res = {
      destroyed: false,
      writableEnded: false,
      events: [] as Array<Record<string, unknown>>,
      write: (chunk: string) => {
        res.events.push(JSON.parse(chunk.replace(/^data: /, "")) as Record<string, unknown>)
        return true
      },
      end: () => {
        res.writableEnded = true
      }
    }
    return res
  }

  it("JSON: gửi 2 lần khi lượt đầu còn chạy ⇒ gọi AI 1 lần, transcript 1 tin user; xong rồi gửi lại câu đó vẫn được", async () => {
    const id = await plainSession()
    const held = heldAi()
    aiMocks.executeAiAction.mockImplementation(async () => {
      await held.gate
      return reply
    })

    const first = sendMessageAndGetResponse(PROJECT, id, "Giải thích luồng đặt lịch", "overview", USER_ID)
    const second = await sendMessageAndGetResponse(PROJECT, id, "Giải thích luồng đặt lịch", "overview", USER_ID)
    held.release()
    await first

    expect(aiMocks.executeAiAction).toHaveBeenCalledTimes(1)
    expect(userMessages(id, "Giải thích luồng đặt lịch")).toHaveLength(1)
    expect(String(second._id)).toBe(id)

    await sendMessageAndGetResponse(PROJECT, id, "Giải thích luồng đặt lịch", "overview", USER_ID)
    expect(aiMocks.executeAiAction).toHaveBeenCalledTimes(2)
  })

  it("SSE: bản trùng nhận một `finish` rỗng, không gọi stream CHAT lần hai, không ghi tin", async () => {
    const id = await plainSession()
    const held = heldAi()
    aiMocks.executeAiActionStream.mockImplementation(async () => {
      await held.gate
      return reply
    })

    const firstRes = sseResponse()
    const first = sendMessageStream(PROJECT, id, "Explain the booking flow", "overview", USER_ID, firstRes as unknown as Response)
    const dupRes = sseResponse()
    await sendMessageStream(PROJECT, id, "Explain the booking flow", "overview", USER_ID, dupRes as unknown as Response)
    held.release()
    await first

    expect(dupRes.events).toEqual([expect.objectContaining({ type: "finish", data: { reply: "" } })])
    expect(aiMocks.executeAiActionStream).toHaveBeenCalledTimes(1)
    expect(userMessages(id, "Explain the booking flow")).toHaveLength(1)
    expect(firstRes.events[firstRes.events.length - 1]).toMatchObject({ type: "finish", data: { reply: "ok" } })
  })

  it("lượt đầu lỗi AI ⇒ nhả ngay, 'Thử lại ngay' gửi lại đúng câu đó đi được", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined)
    const id = await plainSession()
    aiMocks.executeAiActionStream.mockRejectedValueOnce(new Error("AI down")).mockResolvedValueOnce(reply)

    await sendMessageStream(PROJECT, id, "Explain the booking flow", "overview", USER_ID, sseResponse() as unknown as Response)
    const retry = sseResponse()
    await sendMessageStream(PROJECT, id, "Explain the booking flow", "overview", USER_ID, retry as unknown as Response)

    expect(aiMocks.executeAiActionStream).toHaveBeenCalledTimes(2)
    expect(retry.events[retry.events.length - 1]).toMatchObject({ type: "finish", data: { reply: "ok" } })
    vi.restoreAllMocks()
  })
})
