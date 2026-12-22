/**
 * FLF-375 (business-flow nguyên tắc 9 + §3.2) + FLF-546: tin nhắn người dùng gõ trong lúc CR đang mở. Một lượt AI chat
 * (action CHAT, tính credit như chat thường) đọc tin kèm tóm tắt CR và các câu đang hỏi, rồi quyết ý định - không đoán bằng
 * từ khoá:
 *   - Câu trả lời / đổi ý / câu mơ hồ cho vòng hỏi đang chờ (`clarify_reply`) ⇒ lưu làm câu trả lời tự do, chạy lại C-2.
 *   - Lệnh sửa (`edit_request`) ⇒ soạn lại phần đề xuất đang chọn, hoặc gộp vào CR như `/amend`.
 *   - Câu hỏi ("không vẽ lại hình à?") ⇒ AI **trả lời** từ dữ liệu SRS + trạng thái CR, KHÔNG thành yêu cầu bổ sung của CR.
 *   - Muốn bỏ cả yêu cầu khi không có vòng hỏi đang chờ (`withdraw`) ⇒ FE hỏi lại có huỷ CR không (không bao giờ tự huỷ).
 */

import { stripRecord } from "../import/check.service.js"
import { buildChatSpineIndex } from "../project/chat-spine-index.js"
import * as spineRepository from "../spine/spine.repository.js"
import { executeAiAction } from "../../shared/ai/ai-action.service.js"
import { ActionType } from "../../shared/ai/ai-action.types.js"
import { detectMessageLanguage, type ReplyLanguage } from "../../shared/i18n/reply-language.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { ChangeLocation } from "./change-location.model.js"
import { roundAnswered, type IChangeRequest } from "./change-request.model.js"
import { chatAskedForClarifyReply, chatAskedForEdit, chatAskedForWithdraw } from "../project/chat-session.service.js"
import { amendCr, freeReplyClarification } from "./clarify.service.js"
import { AMENDABLE_CR_STATUSES } from "./change-request.state.js"
import { draftInOwnerStep } from "./propose.service.js"
import { locationDisplay } from "./location-display.js"
import { isDiagramLocation } from "./diagram-location.js"

export type CrMessageOutcome =
  | { kind: "amended" }
  | { kind: "clarified" }
  | { kind: "redrafted"; location_id: string }
  | { kind: "answer"; reply: string }
  | { kind: "withdraw" }

const CONCLUSION_TEXT: Readonly<Record<string, string>> = { edit: "will change", comment: "comment only", not_related: "not changed" }

/** Tóm tắt CR cho model: tiêu đề, yêu cầu, trạng thái, từng chỗ (tên người đọc được + kết luận + lý do). */
export const crSummary = async (cr: IChangeRequest): Promise<string> => {
  const record = await spineRepository.get(String(cr.projectId))
  const spine = record ? stripRecord(record) : null
  const locations = await ChangeLocation.find({ projectId: cr.projectId, cr_id: cr.cr_id }).sort({ location_id: 1 }).lean()
  const lines = locations.map((l) => {
    const d = locationDisplay(spine, l.path, l.conclusion ?? null, l.proposal ?? null)
    const kind = isDiagramLocation(l) ? "original diagram image" : d.kind
    const verdict = l.conclusion ? CONCLUSION_TEXT[l.conclusion] : "not decided yet"
    return `- [${kind}] ${d.label || "(no title)"} - ${verdict}${l.reason ? `: ${l.reason}` : ""}`
  })
  return [
    `Open change request ${cr.cr_id}: "${cr.title}"`,
    `Request: ${cr.description}`,
    `Status: ${cr.status}`,
    "Places in the SRS this change request touches:",
    ...(lines.length ? lines : ["- (not searched yet)"])
  ].join("\n")
}

/** Câu hỏi AI chat muốn hỏi lại (mảng `questions` của prompt chat). */
export interface CrReplyQuestion {
  question: string
  options: string[]
}

/** Lấy câu hỏi từ mảng `questions` của prompt chat (chuỗi hoặc { question, options[{label}] }); bỏ mục hỏng, tối đa 4 câu. */
export const chatQuestions = (questions: unknown): CrReplyQuestion[] => {
  if (!Array.isArray(questions)) return []
  return questions
    .flatMap((q): CrReplyQuestion[] => {
      const item = (typeof q === "string" ? { question: q } : q) as { question?: unknown; options?: unknown }
      if (typeof item?.question !== "string" || !item.question.trim()) return []
      const options = Array.isArray(item.options)
        ? item.options.map((o) => (typeof o === "string" ? o : (o as { label?: unknown })?.label)).filter((l): l is string => typeof l === "string" && !!l.trim()).map((l) => l.trim())
        : []
      return [{ question: item.question.trim(), options }]
    })
    .slice(0, 4)
}

/** Câu của vòng hỏi đang chờ trả lời (để AI chat đọc tin mới so với chúng); không chờ ⇒ "". */
const pendingQuestionsText = (cr: IChangeRequest): string => {
  if (cr.status !== "awaiting_answers") return ""
  const last = cr.clarifications[cr.clarifications.length - 1]
  return last && !roundAnswered(last) ? last.questions.map((q, i) => `${i + 1}. ${q}`).join("\n") : ""
}

/**
 * `locationId` = phần đề xuất người dùng đang chọn: AI nhận tin là hướng sửa ⇒ soạn lại đúng phần đó. AI lỗi / thiếu credit
 * ⇒ lỗi trả về người dùng (gửi lại), không có luật từ khoá dự phòng.
 */
export const handleCrMessage = async (
  cr: IChangeRequest,
  userId: string,
  text: string,
  sessionLanguage: ReplyLanguage = "vi",
  locationId?: string
): Promise<CrMessageOutcome> => {
  const record = await spineRepository.get(String(cr.projectId))
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  const replyLanguage = detectMessageLanguage(text) ?? sessionLanguage
  const pending = pendingQuestionsText(cr)
  const result = await executeAiAction<{ reply?: unknown; questions?: unknown }>(
    ActionType.CHAT,
    {
      promptVariables: {
        step_name: `Change request ${cr.cr_id}`,
        chat_history: await crSummary(cr),
        input_text: text,
        documentContext: "",
        spine_index: buildChatSpineIndex(record) || "(empty)",
        decisions: "[]",
        // CR chưa nộp: hướng sửa gộp được vào CR (hoặc thành câu trả lời của vòng đang chờ); CR đang duyệt thì chỉ trả lời
        edit_in_chat: pending || AMENDABLE_CR_STATUSES.includes(cr.status) ? "yes" : "no",
        in_change_request: "yes",
        pending_questions: pending,
        // Đang chờ trả lời thì lời rút lại là câu trả lời tự do (mục 5e, C-2 đọc); ngoài vòng hỏi thì AI báo `withdraw` (mục 5f)
        cr_withdraw_check: pending ? "" : "yes"
      },
      replyLanguage
    },
    String(cr.projectId),
    userId
  )
  const reply = typeof result.data?.reply === "string" ? result.data.reply : typeof result.data === "string" ? result.data : ""
  const clarifyReply = chatAskedForClarifyReply(result.data)
  const editRequest = chatAskedForEdit(result.data)
  // Đang chờ trả lời: câu trả lời / đổi ý / mơ hồ - và cả lệnh sửa gõ lúc này (đổi ý thay cho vòng hỏi) ⇒ câu trả lời tự do
  if (pending && (clarifyReply || editRequest)) {
    await freeReplyClarification(cr, userId, text, clarifyReply)
    return { kind: "clarified" }
  }
  // Ngoài vòng hỏi (đã có đề xuất, đang soạn…) mà người dùng muốn bỏ cả yêu cầu ⇒ FE hỏi "Huỷ CR?"; không tự huỷ, không lưu gì
  if (chatAskedForWithdraw(result.data)) return { kind: "withdraw" }
  if (editRequest && locationId) {
    await draftInOwnerStep(cr, userId, locationId, text)
    return { kind: "redrafted", location_id: locationId }
  }
  if (editRequest && AMENDABLE_CR_STATUSES.includes(cr.status)) {
    await amendCr(cr, userId, text)
    return { kind: "amended" }
  }
  if (!reply.trim()) throw new ApiError(502, "AI chưa trả lời được câu này - thử hỏi lại", "AI_PROVIDER_ERROR")
  // Trong CR chỉ bước Làm rõ được hỏi (thẻ câu hỏi): câu AI chat muốn hỏi in thành danh sách trong câu trả lời để không mất
  const asks = chatQuestions(result.data?.questions)
  const answer = asks.length ? [reply.trim(), "", ...asks.map((q, i) => `${i + 1}. ${q.question}`)].join("\n") : reply
  // FLF-529: lưu cặp hỏi-đáp vào CR - tải lại trang / mở lại CR vẫn thấy, không chỉ nằm trong bộ nhớ trình duyệt
  // Ghi vị trí so với vòng làm rõ (đang chờ trả lời hay đã qua) để luồng tin xếp đúng thứ tự khi tải lại
  const side = { question: text.trim().slice(0, 5000), reply: answer.slice(0, 20000), at: new Date(), after_round: cr.clarifications.length, while_asking: !!pending }
  cr.side_messages = [...(cr.side_messages ?? []), side]
  cr.markModified("side_messages")
  await cr.save()
  return { kind: "answer", reply: answer }
}
