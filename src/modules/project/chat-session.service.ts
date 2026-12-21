import mongoose from "mongoose"
import { Response } from "express"
import { ChatSession, IChatSession, IChatMessage } from "./chat-session.model.js"
import { executeAiAction, executeAiActionStream } from "../../shared/ai/ai-action.service.js"
import { ActionType } from "../../shared/ai/ai-action.types.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { AiActionError } from "../../shared/ai/ai-action.types.js"
import { clientErrorMessage } from "../../shared/utils/client-error.js"
import { buildDocumentContext } from "../../shared/ai/document-context.service.js"
import { chatDocumentQuery } from "../../shared/ai/document-retrieval/query.js"
import * as changeService from "../spine/change.service.js"
import { changeErrorReply, clarificationRounds, formatChatContext, pendingChangeRequest, previewPayload } from "../spine/change-transcript.js"
import { submitAnswer } from "../pipeline/step-runner.service.js"
import { currentBatch, followUpReply, shapeChatQuestions, verifiedDecisionUpdates } from "../pipeline/question-shape.js"
import { decisionOps, ledgerForPrompt } from "../pipeline/decisions.service.js"
import { applyTransaction } from "../spine/op-engine.js"
import * as spineRepository from "../spine/spine.repository.js"
import { replyLanguageForSession, typedPartOf } from "./reply-language.service.js"
import { KNOWLEDGE_DAILY_LIMIT, answerKnowledgeQuestion, type KnowledgeAnswer } from "../knowledge/answer.service.js"
import { chatSpineIndexFor } from "./chat-element-context.js"
import { changesRequireCr } from "../import/mode1-guard.js"

/** Chưa có Spine ⇒ nói thẳng cho model, để nó không đoán số phần tử theo lịch sử chat. */
const NO_SPINE_INDEX = "(tài liệu chưa có dữ liệu)"

/** Nội dung tin AI gần nhất của phiên — để biết user đang trả lời thẻ nào (FLF-260). */
const lastAiContentOf = (session: { messages: readonly IChatMessage[] }): string | undefined =>
  [...session.messages].reverse().find((m) => m.role === "ai")?.content
import { byLanguage, type ReplyLanguage } from "../../shared/i18n/reply-language.js"
import { claimUserMessage } from "./user-message-dedupe.js"

/**
 * FLF-220: câu hỏi trong tin nhắn CHAT đi qua cùng luật hình dạng với pipeline (≤ 4 câu, 2–4 lựa chọn, bỏ
 * "Khác" model tự viết) rồi mới lưu — FE chỉ đọc một dạng `options`.
 */
const shapeChatReply = (data: unknown): unknown => {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return data
  // `edit_request` chỉ là tín hiệu rẽ luồng, `decision_updates` đã ghi vào sổ (FLF-472) — không lưu vào tin
  const { edit_request: _editRequest, clarify_reply: _clarifyReply, decision_updates: _decisionUpdates, ...reply } = data as Record<string, unknown>
  // FLF-355: một lượt một loại câu — nhóm khác loại lưu kèm tin, tin user kế tiếp nhận nó (`askDeferredQuestions`)
  const { now, later } = currentBatch(shapeChatQuestions(reply.questions))
  return { ...reply, questions: now, ...(later.length > 0 ? { deferred_questions: later } : {}) }
}

/**
 * Lượt CHAT báo tin user thật ra là yêu cầu sửa SRS (`"edit_request": true`, `assets/prompts/chat.md` mục 5) — model đọc
 * hiểu câu chữ, luật nhận lệnh (`isChangeInstruction`) chỉ bắt được các mẫu câu quen. Chỉ nhận đúng `true`.
 */
export const chatAskedForEdit = (data: unknown): boolean =>
  typeof data === "object" && data !== null && (data as { edit_request?: unknown }).edit_request === true

/**
 * FLF-546: lượt CHAT trong CR đang chờ trả lời báo tin user là câu trả lời / đổi ý / câu mơ hồ cho các câu đang hỏi
 * (`"clarify_reply": true`, `assets/prompts/chat.md` mục 5e) chứ không phải câu hỏi. Chỉ nhận đúng `true`.
 */
export const chatAskedForClarifyReply = (data: unknown): boolean =>
  typeof data === "object" && data !== null && (data as { clarify_reply?: unknown }).clarify_reply === true

/**
 * Lượt CHAT trong CR không có vòng hỏi đang chờ báo người dùng muốn bỏ cả yêu cầu thay đổi (`"withdraw": true`,
 * `assets/prompts/chat.md` mục 5f). Chỉ nhận đúng `true`; người dùng vẫn phải xác nhận huỷ.
 */
export const chatAskedForWithdraw = (data: unknown): boolean =>
  typeof data === "object" && data !== null && (data as { withdraw?: unknown }).withdraw === true

/**
 * FLF-472 (phần 5b): lượt chat thường mà tin user SỬA một điều đã chốt trong sổ quyết định ("GHN và GHTK cũng nối API nhé").
 * Model báo `decision_updates`; server kiểm (chủ đề có trong sổ, đáp án là trích đoạn nguyên văn của tin, khác đáp án cũ) rồi
 * ghi bằng `decisionOps` — dòng cũ mang `superseded_by`, giữ lịch sử. Chỉ sổ quyết định: Spine đã soạn đổi theo đường lệnh sửa.
 * Lỗi ghi chỉ log — lời chat vẫn trả cho user. Trả số đính chính đã ghi.
 */
export const applyChatDecisionUpdates = async (
  projectId: string,
  userId: string,
  step: string,
  data: unknown,
  message: string
): Promise<number> => {
  const raw = typeof data === "object" && data !== null ? (data as { decision_updates?: { topic_key: string; answer: string }[] }).decision_updates : undefined
  if (!Array.isArray(raw) || raw.length === 0) return 0
  try {
    const record = await spineRepository.get(projectId)
    if (!record) return 0
    const updates = verifiedDecisionUpdates(record, raw, message)
    const ops = decisionOps(record, step, updates)
    if (ops.length === 0) return 0
    await applyTransaction(projectId, { base_version: record.spine_version, ops, by: userId, step_id: null, reason: "Đính chính qua chat" })
    return updates.length
  } catch (error) {
    console.error("[decision-update] không ghi được đính chính qua chat:", error)
    return 0
  }
}

/** Dự án sửa được qua chat (không phải chế độ 1, nơi mọi thay đổi đi qua CR) — báo cho prompt CHAT. */
const editInChatFlag = async (projectId: string): Promise<"yes" | "no"> => ((await changesRequireCr(projectId)) ? "no" : "yes")

/**
 * FLF-355: tin AI ngay trước tin user vừa gửi còn nhóm câu chờ (`deferred_questions`) ⇒ hỏi nhóm đó luôn, không gọi model.
 * Câu trả lời của nhóm trước vẫn nằm trong lịch sử nên lượt chat sau đọc được. Trả payload đã ghi; không có ⇒ `null`.
 */
const askDeferredQuestions = async (
  session: IChatSession,
  step: string,
  replyLanguage: ReplyLanguage,
  discoveryStep?: number
): Promise<Record<string, unknown> | null> => {
  const previous = session.messages[session.messages.length - 2]
  if (previous?.role !== "ai") return null
  let deferred: unknown
  try {
    deferred = (JSON.parse(previous.content) as { deferred_questions?: unknown }).deferred_questions
  } catch {
    return null
  }
  if (!Array.isArray(deferred) || deferred.length === 0) return null
  const payload = { reply: followUpReply(replyLanguage), questions: deferred }
  session.messages.push({ role: "ai", content: JSON.stringify(payload), step, discoveryStep, createdAt: new Date() })
  await session.save()
  return payload
}

export const createChatSession = async (projectId: string): Promise<IChatSession> => {
  // Nhiều session chat (không pipeline) tồn tại song song, chỉ đúng một session giữ is_pipeline (bất biến 7,
  // srs-spine.md §6). FE mở session pipeline khi vào workspace — không còn cờ "đang mở" lưu ở DB (FLF-244).
  const base = {
    projectId: new mongoose.Types.ObjectId(projectId),
    messages: []
  }

  // Session đầu tiên của project giữ cờ pipeline (srs-spine.md §6 bất biến 7)
  const hasPipeline = await ChatSession.exists({ projectId, is_pipeline: true })
  if (hasPipeline) {
    return await ChatSession.create({ ...base, is_pipeline: false })
  }

  try {
    return await ChatSession.create({ ...base, is_pipeline: true })
  } catch (err) {
    // Hai request tạo session đầu cùng lúc: bên thua dính unique index → session thường
    const isDuplicateKey = typeof err === "object" && err !== null && "code" in err && err.code === 11000
    if (!isDuplicateKey) throw err
    return await ChatSession.create({ ...base, is_pipeline: false })
  }
}

/** Danh sách phiên chỉ kèm tin cuối (xem trước) — lịch sử đầy đủ lấy qua `GET /chats/:chatId` (FLF-244). */
export const getChatSessions = async (projectId: string): Promise<IChatSession[]> => {
  return await ChatSession.find({ projectId }, { messages: { $slice: -1 } }).sort({ createdAt: -1 })
}

export const getChatSessionById = async (chatSessionId: string): Promise<IChatSession> => {
  const session = await ChatSession.findById(chatSessionId)
  if (!session) {
    throw new ApiError(404, "Không tìm thấy phiên trò chuyện.", "CHAT_SESSION_NOT_FOUND")
  }
  return session
}

/**
 * F5 (review T13, IDOR): mọi route `/projects/:projectId/chats/:chatId*` phải xác nhận `chatId` THẬT SỰ
 * thuộc `projectId` trên đường dẫn — trước đây `getChatSessionById`/`deleteChatSession`/`sendMessage*` chỉ
 * tra theo `chatId`, không đối chiếu `projectId`, nên một user sở hữu project A đoán được `chatId` của
 * project B (không phải của mình) vẫn đọc/xoá/gửi tin được. 404 `CHAT_SESSION_NOT_FOUND` (không phải 403)
 * để không lộ việc chatId đó có tồn tại hay không, cùng pattern các module khác trong repo.
 */
export const assertChatSessionOwnership = async (projectId: string, chatSessionId: string): Promise<IChatSession> => {
  const session = mongoose.isValidObjectId(chatSessionId) ? await ChatSession.findById(chatSessionId) : null
  if (!session || String(session.projectId) !== String(projectId)) {
    throw new ApiError(404, "Không tìm thấy phiên trò chuyện.", "CHAT_SESSION_NOT_FOUND")
  }
  return session
}

/**
 * T17 (E4): tin nhắn dạng **lệnh sửa** đi qua change flow, không qua CHAT. Nó được dịch thành preview
 * diff + phạm vi ảnh hưởng; user xác nhận ở Change panel (`POST /changes` kèm `preview_id`). Ở đây KHÔNG
 * ghi Spine và KHÔNG đụng `progress` — chat không đẩy tiến độ (bất biến 7, srs-spine §6).
 *
 * FLF-201 (BUG-09): trước đây luật này chỉ áp cho session KHÔNG pipeline, nên trong session pipeline một
 * câu "thêm UC nhắc lịch đi" rơi vào CHAT thường: model trả lời "Tôi sẽ bổ sung UC18, UC19" mà không có
 * op nào, còn Spine vẫn 17 UC. Nay mọi session đều đi qua đây — câu trả lời là một bản xem trước thật,
 * hoặc một câu hỏi làm rõ, chứ không phải lời hứa. Lượt chờ `answer_needed` của step vẫn được ưu tiên
 * trước (kiểm ở `tryAnswerRunningStep`, chạy trước hàm này).
 *
 * FLF-260: câu làm rõ và câu của thẻ xem trước theo ngôn ngữ trả lời của phiên (`replyLanguage`).
 *
 * Trả về tin nhắn AI đã ghi vào transcript kèm bản xem trước đầy đủ (chỉ gửi qua SSE cho FE dựng thẻ có nút Áp dụng —
 * transcript chỉ lưu `change_count`, FLF-244), hoặc `null` khi tin nhắn không phải lệnh sửa (đi tiếp CHAT).
 *
 * `force`: lượt CHAT đã đọc tin và báo đây là yêu cầu sửa (`edit_request`) mà luật nhận lệnh bỏ sót — bỏ qua luật đó.
 */
const tryChangeFlow = async (
  session: IChatSession,
  projectId: string,
  content: string,
  step: string,
  userId: string,
  replyLanguage: ReplyLanguage = "vi",
  force = false,
  signal?: AbortSignal
): Promise<{ message: IChatMessage; preview: changeService.ChangePreviewResult | null } | null> => {
  if (!force && !changeService.isChangeInstruction(content)) return null
  if (isStopped(signal)) return null

  const record = await spineRepository.get(projectId)
  if (!record) return null

  let payload: Record<string, unknown>
  let shown: changeService.ChangePreviewResult | null = null
  try {
    // Tin user của lượt này đã nằm cuối phiên — lịch sử là phần trước nó
    const chatHistory = formatChatContext(session.messages.slice(0, -1), record)
    const rounds = clarificationRounds(session.messages)
    // Mức duyệt cho phép (và không dính cổng cứng) ⇒ tự ghi sau xem trước; không thì trả bản xem trước chờ xác nhận
    const body: changeService.ChangeBody = {
      instruction: content,
      base_version: record.spine_version,
      chat_history: chatHistory,
      reply_language: replyLanguage,
      // FLF-299: chỉ truyền khi đã hỏi — lượt thường giữ nguyên tham số
      ...(rounds > 0 ? { clarification_rounds: rounds } : {}),
      // P08 (T7): trả lời câu hỏi làm rõ ⇒ kèm yêu cầu gốc + câu đã hỏi
      ...(rounds > 0 ? { pending_request: pendingChangeRequest(session.messages.slice(0, -1)) } : {})
    }
    // Nút Dừng / Esc (đường stream): ngắt cả lượt AI dựng bản sửa, và không tự ghi khi đã dừng
    const preview = signal
      ? await changeService.previewAndMaybeApply(projectId, userId, body, {}, { changeExecutor: (actionType, input, pid, uid) => executeAiAction(actionType, input, pid, uid, { signal }) }, signal)
      : await changeService.previewAndMaybeApply(projectId, userId, body)
    payload = previewPayload(preview, replyLanguage)
    if (preview.ok && (preview.preview_id || preview.auto_applied) && preview.changes.length > 0) shown = preview
  } catch (err) {
    if (isStopped(signal)) return null
    // Lệnh sửa lỗi (hết credit, xung đột version…) không được làm hỏng phiên chat
    if (!(err instanceof ApiError)) console.error("[chat-session] change preview failed:", err)
    payload = { kind: "change_error", reply: changeErrorReply(err) }
  }

  // Dừng sau khi bản xem trước đã dựng xong ⇒ không ghi tin dở vào phiên (như lời chat bị dừng)
  if (isStopped(signal)) return null
  const aiMsg: IChatMessage = { role: "ai", content: JSON.stringify(payload), step, createdAt: new Date() }
  session.messages.push(aiMsg)
  await session.save()
  return { message: aiMsg, preview: shown }
}

/**
 * T20 (audit B2, E4): session PIPELINE đang chờ `answer_needed` của một step thì tin nhắn của user là
 * **câu trả lời cho step đó**, không phải một lượt CHAT mới. Chuyển thẳng vào hàng chờ của step runner
 * (`submitAnswer`) — luồng SSE của `/run` đang mở sẽ tiếp tục và ghi op.
 *
 * `submitAnswer` trả `false` khi không có lượt chờ nào khớp; khi đó tin nhắn đi tiếp đường CHAT như cũ.
 * Trước T20, Discovery đi qua `CHAT_DISCOVERY` và để LLM tự đánh giá đã đủ thông tin chưa, còn Brief chỉ
 * nằm trong JSON của tin nhắn — không có gì vào Spine.
 */
const tryAnswerRunningStep = async (session: IChatSession, projectId: string, content: string): Promise<boolean> => {
  if (!session.is_pipeline) return false
  const record = await spineRepository.get(projectId)
  const stepId = record?.progress.current_step
  if (!stepId) return false
  // FLF-221: không nhét cả tin vào câu đầu nữa — tin chat đi vòng chat tự do của step (AI chốt câu đúng ý, nhắc câu còn chờ)
  return submitAnswer(projectId, stepId, String(session._id), { answers: [], message: content, messageRecorded: true })
}

/** Tuỳ chọn của một tin nhắn chat. */
export interface SendMessageOptions {
  /** FLF-267: câu hỏi tri thức — trả lời từ Knowledge RAG thay cho CHAT (controller đã kiểm `KNOWLEDGE_ENABLED`). */
  knowledge?: boolean
  /**
   * Đường stream: user bấm dừng (FE huỷ fetch) ⇒ controller abort khi luồng đóng giữa chừng. Lượt gọi model bị
   * ngắt, credit chưa deduct được hoàn, tin AI dở không ghi vào phiên (tin user vẫn giữ — như Esc của Claude Code).
   */
  signal?: AbortSignal
}

/** Lượt chat đã bị user dừng — không ghi tin AI, không gửi gì thêm (luồng đã đóng). */
const isStopped = (signal?: AbortSignal): boolean => signal?.aborted === true

/** Câu xin lỗi khi lượt gọi model của chat lỗi (CHAT và câu hỏi tri thức dùng chung). */
const aiUnavailableReply = (replyLanguage: ReplyLanguage): string =>
  byLanguage(replyLanguage, {
    vi: "Rất tiếc, hệ thống gặp gián đoạn khi kết nối với AI. Vui lòng kiểm tra ví credit hoặc thử lại sau.",
    en: "Sorry, the system could not reach the AI. Please check the credit wallet or try again later."
  })

/** FLF-267: tin AI của câu hỏi tri thức = hình tin CHAT `{ reply, questions: [] }` + `grounded` + `citations[]`. */
export const knowledgeReplyPayload = (answer: Pick<KnowledgeAnswer, "answer" | "grounded" | "citations">) => ({
  reply: answer.answer,
  questions: [],
  grounded: answer.grounded,
  citations: answer.citations
})

/**
 * FLF-267: tin nhắn gắn cờ `knowledge` là câu hỏi tri thức. Cờ là lựa chọn tường minh của user nên đi TRƯỚC lượt chờ
 * trả lời của step và lệnh sửa: câu hỏi không bị nuốt thành câu trả lời của step (lượt chờ vẫn còn nguyên) và không
 * thành bản xem trước sửa tài liệu. Không đọc / ghi Spine. Ghi tin AI vào phiên rồi trả về.
 */
const answerKnowledgeTurn = async (
  session: IChatSession,
  projectId: string,
  content: string,
  step: string,
  userId: string,
  replyLanguage: ReplyLanguage,
  discoveryStep?: number,
  signal?: AbortSignal
): Promise<{ payload: ReturnType<typeof knowledgeReplyPayload>; answer: KnowledgeAnswer } | null> => {
  const answer = await answerKnowledgeQuestion(content, { projectId, userId, language: replyLanguage, ...(signal ? { signal } : {}) })
  const payload = knowledgeReplyPayload(answer)
  // Câu từ chối không gọi model nên không bị ngắt — user đã dừng thì cũng không ghi
  if (isStopped(signal)) return null
  session.messages.push({ role: "ai", content: JSON.stringify(payload), step, discoveryStep, createdAt: new Date() })
  await session.save()
  return { payload, answer }
}

/**
 * FLF-400: tin trùng (cùng phiên + bước + nội dung) tới khi lượt đầu CÒN ĐANG CHẠY ⇒ không ghi tin, không gọi AI, trả phiên
 * như hiện có — giống lượt tin được nhận làm câu trả lời của step. Lượt đầu xong (kể cả lỗi / bị dừng) là nhả: gửi lại câu
 * giống hệt sau khi AI đã trả lời ("ok" rồi "ok") là ý của user, và "Thử lại ngay" (FLF-332) phải đi được.
 */
export const sendMessageAndGetResponse = async (
  projectId: string,
  chatSessionId: string,
  content: string,
  step: string,
  userId: string,
  discoveryStep?: number,
  options: SendMessageOptions = {}
): Promise<IChatSession> => {
  const claim = claimUserMessage(chatSessionId, step, content)
  if (!claim) {
    const session = await ChatSession.findById(chatSessionId)
    if (!session) throw new ApiError(404, "Không tìm thấy phiên trò chuyện.", "CHAT_SESSION_NOT_FOUND")
    return session
  }
  try {
    return await chatTurn(projectId, chatSessionId, content, step, userId, discoveryStep, options)
  } finally {
    claim.release(false)
  }
}

const chatTurn = async (
  projectId: string,
  chatSessionId: string,
  content: string,
  step: string,
  userId: string,
  discoveryStep?: number,
  options: SendMessageOptions = {}
): Promise<IChatSession> => {
  const session = await ChatSession.findById(chatSessionId)
  if (!session) {
    throw new ApiError(404, "Không tìm thấy phiên trò chuyện.", "CHAT_SESSION_NOT_FOUND")
  }

  // T20: Discovery KHÔNG còn là một chế độ chat. B-0…B-2 là 13 step chạy qua step runner và ghi Spine
  // bằng op; `discoveryStep` chỉ còn là nhãn lưu vào transcript cho tương thích ngược.

  // 1. Add user message
  const userMsg: IChatMessage = {
    role: "user",
    content,
    step,
    discoveryStep,
    createdAt: new Date()
  }
  session.messages.push(userMsg)
  // FLF-260: tin user gõ rõ ngôn ngữ ⇒ thành ngôn ngữ phiên; save dưới ghi luôn, trước khi tin rẽ sang step / lệnh sửa.
  // Chỉ đoán trên chữ user tự gõ — nhãn thẻ AI vừa hỏi (FE gửi kèm khi user bấm chọn) không tính.
  const replyLanguage = await replyLanguageForSession(session, typedPartOf(content, lastAiContentOf(session)), userId)
  await session.save()

  // 1a. FLF-267: câu hỏi tri thức — đi trước step / lệnh sửa (xem `answerKnowledgeTurn`)
  if (options.knowledge) {
    try {
      await answerKnowledgeTurn(session, projectId, content, step, userId, replyLanguage, discoveryStep)
    } catch (error) {
      // FLF-333: hết hạn mức câu hỏi tri thức trong ngày là lỗi của người dùng, trả 429 rõ mã — không ghi tin xin lỗi
      if (error instanceof ApiError && error.code === KNOWLEDGE_DAILY_LIMIT) throw error
      console.error("Knowledge answer failed in chat session service:", error)
      // Như CHAT: lỗi (provider) thành tin xin lỗi trong phiên — `grounded: false`, chữ khác câu "không đủ căn cứ"
      const payload = { reply: aiUnavailableReply(replyLanguage), questions: [], grounded: false, citations: [] }
      session.messages.push({ role: "ai", content: JSON.stringify(payload), step, discoveryStep, createdAt: new Date() })
      await session.save()
    }
    return session
  }

  // 1b. T20: session pipeline đang chờ câu trả lời của step ⇒ tin nhắn là câu trả lời, không phải CHAT
  if (await tryAnswerRunningStep(session, projectId, content)) return session

  // 1c. T17: lệnh sửa từ session không pipeline đi vào change flow, không gọi CHAT
  if (await tryChangeFlow(session, projectId, content, step, userId, replyLanguage)) return session

  // 1d. FLF-355: lượt hỏi trước còn nhóm câu khác loại ⇒ hỏi nó, không gọi CHAT
  if (await askDeferredQuestions(session, step, replyLanguage, discoveryStep)) return session

  // 2. Ngữ cảnh cho AI: tóm tắt + đuôi transcript TRƯỚC tin này (tin này đã đi qua `input_text`) + chỉ mục Spine gọn
  const spine = await spineRepository.get(projectId)
  const historyText = formatChatContext(session.messages.slice(0, -1), spine)

  // 3. Chỉ còn một loại chat
  const actionType = ActionType.CHAT

  // 4. Build step name and document context
  const stepName = step

  // FLF-393: tài liệu vượt trần ⇒ chỉ các đoạn khớp tin nhắn này (tin quá ngắn mượn thêm vài lượt trước)
  const docContext = await buildDocumentContext({
    projectId,
    actionType: ActionType.CHAT,
    query: chatDocumentQuery(content, session.messages.slice(0, -1))
  })

  // 5. Build prompt variables
  const promptVariables: Record<string, any> = {
    step_name: stepName,
    chat_history: historyText || "Không có lịch sử trước đó.",
    input_text: content,
    documentContext: docContext.contextText,
    spine_index: chatSpineIndexFor(spine, content) || NO_SPINE_INDEX,
    edit_in_chat: await editInChatFlag(projectId),
    // FLF-472: sổ quyết định còn hiệu lực (kèm câu hỏi) — để model nhận ra tin sửa lại một điều đã chốt
    decisions: ledgerForPrompt({ decisions: spine?.decisions ?? [] })
  }

  // 6. Execute AI Action
  let aiResult
  try {
    aiResult = await executeAiAction(
      actionType,
      { promptVariables, replyLanguage },
      projectId,
      userId
    )
  } catch (error: any) {
    console.error("AI action failed in chat session service:", error)
    // Fallback response on error
    const errorReply: any = {
      reply: aiUnavailableReply(replyLanguage),
      questions: []
    }
    const aiErrorMsg: IChatMessage = {
      role: "ai",
      content: JSON.stringify(errorReply),
      step,
      discoveryStep,
        createdAt: new Date()
    }
    session.messages.push(aiErrorMsg)
    await session.save()
    return session
  }

  // 6b. Model nhận ra lệnh sửa mà luật nhận lệnh bỏ sót ⇒ đi change flow thay cho lời chat
  if (promptVariables.edit_in_chat === "yes" && chatAskedForEdit(aiResult.data)) {
    if (await tryChangeFlow(session, projectId, content, step, userId, replyLanguage, true)) return session
  }

  // 7. Add AI response to history
  await applyChatDecisionUpdates(projectId, userId, step, aiResult.data, content)
  const replyData = shapeChatReply(aiResult.data)
  const contentToStore = typeof replyData === "string"
    ? replyData
    : JSON.stringify(replyData)

  const aiMsg: IChatMessage = {
    role: "ai",
    content: contentToStore,
    step,
    discoveryStep,
    createdAt: new Date()
  }
  session.messages.push(aiMsg)
  await session.save()

  return session
}

/**
 * Tin của change flow gửi bằng đúng sự kiện `finish` như luồng CHAT (không stream chữ) để FE không phải biết thêm loại
 * event. `preview`: bản xem trước đầy đủ để FE mở thẻ sửa có nút Áp dụng ngay (E2E FAP: tin "bấm Áp dụng" mà không có nút).
 */
const writeChangeFinish = (
  res: Response,
  session: IChatSession,
  changeMsg: { message: IChatMessage; preview: changeService.ChangePreviewResult | null }
): void => {
  try {
    if (!res.destroyed && !res.writableEnded) {
      const payload = { ...(JSON.parse(changeMsg.message.content) as Record<string, unknown>), ...(changeMsg.preview ? { preview: changeMsg.preview } : {}) }
      res.write(`data: ${JSON.stringify({ type: "finish", session, data: payload, tokensUsed: null, cost: 0 })}\n\n`)
      res.end()
    }
  } catch (_) {}
}

/** FLF-400: tin trùng ⇒ một sự kiện `finish` với phiên hiện có và `reply` rỗng (như tin vào hàng chờ trả lời của step). */
export const sendMessageStream = async (
  projectId: string,
  chatSessionId: string,
  content: string,
  step: string,
  userId: string,
  res: Response,
  discoveryStep?: number,
  options: SendMessageOptions = {}
): Promise<void> => {
  const claim = claimUserMessage(chatSessionId, step, content)
  if (!claim) {
    const session = await ChatSession.findById(chatSessionId)
    try {
      if (!res.destroyed && !res.writableEnded) {
        res.write(
          session
            ? `data: ${JSON.stringify({ type: "finish", session, data: { reply: "" }, tokensUsed: null, cost: 0 })}\n\n`
            : `data: ${JSON.stringify({ type: "error", error: "Không tìm thấy phiên trò chuyện." })}\n\n`
        )
        res.end()
      }
    } catch (_) {}
    return
  }
  try {
    await streamChatTurn(projectId, chatSessionId, content, step, userId, res, discoveryStep, options)
  } finally {
    claim.release(false)
  }
}

const streamChatTurn = async (
  projectId: string,
  chatSessionId: string,
  content: string,
  step: string,
  userId: string,
  res: Response,
  discoveryStep?: number,
  options: SendMessageOptions = {}
): Promise<void> => {
  const session = await ChatSession.findById(chatSessionId)
  if (!session) {
    res.write(`data: ${JSON.stringify({ type: "error", error: "Không tìm thấy phiên trò chuyện." })}\n\n`)
    res.end()
    return
  }

  // 1. Add user message to session & save
  const userMsg: IChatMessage = {
    role: "user",
    content,
    step,
    discoveryStep,
    createdAt: new Date()
  }
  session.messages.push(userMsg)
  // FLF-260: như đường JSON — ngôn ngữ phiên được ghi cùng tin user, trước khi tin rẽ sang step / lệnh sửa
  const replyLanguage = await replyLanguageForSession(session, typedPartOf(content, lastAiContentOf(session)), userId)
  await session.save()

  // 1a. FLF-267: câu hỏi tri thức — một sự kiện `finish` như lệnh sửa (không stream chữ: câu trả lời phải hậu kiểm
  // trích dẫn xong mới được hiện)
  if (options.knowledge) {
    try {
      const turn = await answerKnowledgeTurn(session, projectId, content, step, userId, replyLanguage, discoveryStep, options.signal)
      if (!turn) return
      const { payload, answer } = turn
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: "finish", session, data: payload, tokensUsed: answer.tokensUsed, cost: answer.cost })}\n\n`)
        res.end()
      }
    } catch (error) {
      if (isStopped(options.signal)) return
      console.error("Knowledge answer failed in chat stream:", error)
      try {
        if (!res.destroyed && !res.writableEnded) {
          res.write(`data: ${JSON.stringify({ type: "error", error: clientErrorMessage(error) })}\n\n`)
          res.end()
        }
      } catch (_) {}
    }
    return
  }

  // 1b. T20: session pipeline đang chờ câu trả lời của step ⇒ đưa vào hàng chờ rồi đóng luồng này
  if (await tryAnswerRunningStep(session, projectId, content)) {
    try {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: "finish", session, data: { reply: "" }, tokensUsed: null, cost: 0 })}\n\n`)
        res.end()
      }
    } catch (_) {}
    return
  }

  // 1c. T17: lệnh sửa từ session không pipeline đi vào change flow — trả một sự kiện rồi đóng luồng
  const changeMsg = await tryChangeFlow(session, projectId, content, step, userId, replyLanguage, false, options.signal)
  if (isStopped(options.signal)) return
  if (changeMsg) {
    writeChangeFinish(res, session, changeMsg)
    return
  }

  // 1d. FLF-355: lượt hỏi trước còn nhóm câu khác loại ⇒ hỏi nó, một sự kiện `finish`, không gọi CHAT
  const deferredPayload = await askDeferredQuestions(session, step, replyLanguage, discoveryStep)
  if (deferredPayload) {
    try {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify({ type: "finish", session, data: deferredPayload, tokensUsed: null, cost: 0 })}\n\n`)
        res.end()
      }
    } catch (_) {}
    return
  }

  // 2. Ngữ cảnh cho AI: tóm tắt + đuôi transcript TRƯỚC tin này (tin này đã đi qua `input_text`) + chỉ mục Spine gọn
  const spine = await spineRepository.get(projectId)
  const historyText = formatChatContext(session.messages.slice(0, -1), spine)

  // 3. T20: chỉ còn một loại chat — Discovery đi qua step runner
  const actionType = ActionType.CHAT

  // 4. Build step name and doc context
  const stepName = step
  // FLF-393: tài liệu vượt trần ⇒ chỉ các đoạn khớp tin nhắn này (tin quá ngắn mượn thêm vài lượt trước)
  const docContext = await buildDocumentContext({
    projectId,
    actionType: ActionType.CHAT,
    query: chatDocumentQuery(content, session.messages.slice(0, -1))
  })

  // 5. Build prompt variables
  const promptVariables: Record<string, any> = {
    step_name: stepName,
    chat_history: historyText || "Không có lịch sử trước đó.",
    input_text: content,
    documentContext: docContext.contextText,
    spine_index: chatSpineIndexFor(spine, content) || NO_SPINE_INDEX,
    edit_in_chat: await editInChatFlag(projectId),
    // FLF-472: sổ quyết định còn hiệu lực (kèm câu hỏi) — để model nhận ra tin sửa lại một điều đã chốt
    decisions: ledgerForPrompt({ decisions: spine?.decisions ?? [] })
  }

  // 6. Execute stream with Vercel AI SDK
  try {
    const aiResult = await executeAiActionStream(
      actionType,
      { promptVariables, replyLanguage },
      projectId,
      userId,
      {
        onTextDelta: (delta: string) => {
          try {
            if (!res.destroyed && !res.writableEnded) {
              res.write(`data: ${JSON.stringify({ type: "text-delta", delta })}\n\n`)
            }
          } catch (_) {}
        }
      },
      options.signal ? { signal: options.signal } : {}
    )

    // Dừng sát lúc model vừa xong: lượt đã tính phí nhưng user không còn chờ — không ghi tin dở vào phiên
    if (isStopped(options.signal)) return

    // 6b. Model nhận ra lệnh sửa mà luật nhận lệnh bỏ sót ⇒ change flow; `finish` mang tin sửa thay cho câu chat ngắn
    // vừa stream (FE thay cả phiên bằng bản trong `finish`, chữ stream không lưu)
    if (promptVariables.edit_in_chat === "yes" && chatAskedForEdit(aiResult.data)) {
      const rerouted = await tryChangeFlow(session, projectId, content, step, userId, replyLanguage, true, options.signal)
      if (isStopped(options.signal)) return
      if (rerouted) {
        writeChangeFinish(res, session, rerouted)
        return
      }
    }

    // 7. Add AI response to MongoDB history
    await applyChatDecisionUpdates(projectId, userId, step, aiResult.data, content)
    const replyData = shapeChatReply(aiResult.data)
    const contentToStore = typeof replyData === "string"
      ? replyData
      : JSON.stringify(replyData)

    const aiMsg: IChatMessage = {
      role: "ai",
      content: contentToStore,
      step,
      discoveryStep,
      createdAt: new Date()
    }
    session.messages.push(aiMsg)
    await session.save()

    // 8. Send finish event with updated session and parsed data
    try {
      if (!res.destroyed && !res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            type: "finish",
            session,
            data: replyData,
            tokensUsed: aiResult.tokensUsed,
            cost: aiResult.cost
          })}\n\n`
        )
        res.end()
      }
    } catch (_) {}
  } catch (error: any) {
    if (isStopped(options.signal)) return
    console.error("AI stream failed in chat session service:", error)
    try {
      if (!res.destroyed && !res.writableEnded) {
        res.write(
          `data: ${JSON.stringify({
            type: "error",
            // Không gửi text thô của nhà cung cấp AI / thư viện — đã log đủ ở trên (FLF-247)
            error: clientErrorMessage(error),
            // FLF-332: mã lỗi để FE phân biệt "AI lỗi, credit đã hoàn" (banner Thử lại ngay / Để sau) với lỗi khác
            code: chatErrorCode(error)
          })}\n\n`
        )
        res.end()
      }
    } catch (_) {}
  }
}

/** Mã lỗi của sự kiện SSE `error` trong chat (FLF-332): cùng bảng với pipeline; lỗi không rõ ⇒ `AI_EXECUTION_FAILED`. */
const chatErrorCode = (err: unknown): string => {
  if (err instanceof ApiError) return err.code
  if (err instanceof AiActionError) return err.statusCode === 429 ? "RATE_LIMIT_EXCEEDED" : err.statusCode >= 500 ? "AI_PROVIDER_ERROR" : err.code
  return "AI_EXECUTION_FAILED"
}

/** Phiên pipeline không xoá được — xoá nó là mất transcript các step và lượt chờ trả lời đang trỏ vào nó. */
export const PIPELINE_SESSION_LOCKED = "PIPELINE_SESSION_LOCKED"

/**
 * Xoá session phụ. Session giữ `is_pipeline` (bất biến 7) ⇒ 409 `PIPELINE_SESSION_LOCKED` (FLF-244): trước đây
 * nó bị xoá rồi một session hỏi đáp được promote lên thay — session đó không có transcript của step nên vòng hỏi
 * đầu giai đoạn chạy lại (tốn credit), còn `pending_answer` trỏ vào session đã mất.
 */
export const deleteChatSession = async (chatSessionId: string): Promise<void> => {
  const target = await ChatSession.findById(chatSessionId, { projectId: 1, is_pipeline: 1 })
  if (!target) {
    throw new ApiError(404, "Không tìm thấy phiên trò chuyện.", "CHAT_SESSION_NOT_FOUND")
  }
  if (target.is_pipeline) {
    throw new ApiError(409, "Không xoá được phiên chính của dự án - phiên này giữ tiến trình soạn tài liệu", PIPELINE_SESSION_LOCKED)
  }

  const result = await ChatSession.deleteOne({ _id: chatSessionId, is_pipeline: false })
  if (result.deletedCount === 0) {
    throw new ApiError(404, "Không tìm thấy phiên trò chuyện.", "CHAT_SESSION_NOT_FOUND")
  }
}
