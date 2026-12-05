/**
 * step-runner.service.ts
 * ─────────────────────────────────────────────────────────────────
 * Khung hành động dùng chung cho 12 phase (Phases §3, `assets/skills/action/srs-orchestrator/SKILL.md`):
 * Intake → Elicit → Draft → Render → Review → Gate (khung "sẵn sàng gate", hành động gate ở `gate.service`)
 * → Meter mỗi lượt gọi model.
 *
 * `runStep` là điểm vào công khai cho HTTP (SSE, `pipeline.controller.ts`) VÀ cho T14 gọi trực tiếp
 * (không qua HTTP) — tham số `deps` cắm mock provider trong test, không cần mock module.
 *
 * Lỗi: guard-clause (session không pipeline, step không tồn tại/không tới lượt, base_version lệch,
 * CALL_LIMIT đã đầy trước khi chạy) NÉM lỗi trước khi gọi `emit` lần nào — bên gọi HTTP (controller) coi
 * đây là lỗi JSON thường (403/404/409). Lỗi giữa chừng (draft hỏng, ghi Spine xung đột…) cũng ném —
 * controller phát nó thành sự kiện SSE `error` vì lúc đó header đã gửi (xem `pipeline.controller.ts`).
 *
 * F2 (review T13): trần 8 lượt chỉ kiểm ở cửa vào là chưa đủ — hai lượt gọi khác nhau (elicit rồi draft)
 * trong CÙNG một `runStep` có thể lần lượt vượt trần nếu chỉ kiểm một lần. Mỗi lượt gọi model (elicit,
 * draft/regenerate/revision qua `runDraftPhase`, review qua `runRenderReviewPhase`) tự kiểm trần + ghi
 * usage `reserved` NGAY TRƯỚC khi gọi model (xem `meter.service.ts`). Đồng thời khoá in-process theo
 * `${projectId}:${stepId}` (`acquireStepLock`/`releaseStepLock`) chặn `/run`, `/gate`, resume chạy đồng
 * thời trên cùng step — 409 STEP_NOT_RUNNABLE cho request thứ hai. Giả định single-instance (một tiến
 * trình Node) — xem `docs/spec-gaps.md`.
 */

import { randomUUID } from "node:crypto"
import { ChatSession, type IChatMessage } from "../project/chat-session.model.js"
import { claimUserMessage } from "../project/user-message-dedupe.js"
import { Project } from "../project/project.model.js"
import { replyLanguageForSessionId } from "../project/reply-language.service.js"
import { assemble } from "../render/assemble.service.js"
import * as spineRepository from "../spine/spine.repository.js"
import { applyTransaction, CHANGE_RANGE_INVALID } from "../spine/op-engine.js"
import { retiredIds } from "../spine/change-log.js"
import type { Op } from "../spine/op.types.js"
import type { Change, Diagram, Spine, SpineRecord, StepState } from "../spine/spine.types.js"
import * as flagsService from "../spine/flags.service.js"
import { sectionHasData } from "../spine/deterministic-check.js"
import { FIXED_SECTIONS } from "../spine/section-registry.js"
import { layoutRenderDeps, renderDiagrams, sameDiagramSubject, staleRenderedDiagrams, type DiagramServiceDeps } from "../diagram/diagram.service.js"
import { loadRenderContext } from "../diagram/render-context.js"
import { UNHASHED_SOURCE_HASHES, renderedDiagramHash } from "../spine/source-hash.js"
import { stripInternalCodes } from "../spine/human-labels.js"
import { targetOfDiagram, type RenderTarget } from "../diagram/renderers/index.js"
import { NONSCREEN_LOOP, getStep, nextStep as nextStepOf, screenLoopOrder } from "./step-registry.js"
import { addendumForUnit, assumptionsForPrompt, buildStepContext, elicitProjection, getStepSpec, loadConversationVariables, loadLastAiReply, parseStepId, sectionsFedBy, type StepContext } from "./context-projection.js"
import { buildConversationSummary } from "./conversation-summary.js"
import { composeStepGateMessage, spokenAssumptionIds } from "./gate-message.js"
import { askableFields, decisionOps, filterAskedQuestions, ledgerForPrompt, normalizeTopicKey, type AnsweredTopic } from "./decisions.service.js"
import { DEFAULT_CHOICE, diagramChoiceFallbackNote, diagramChoiceFor, diagramChoiceKindOfTopic, diagramChoiceLabel, diagramChoiceLead, diagramChoiceQuestion, projectDiagramChoiceStore, resolveDiagramChoice, type DiagramChoiceStore } from "./diagram-choice.js"
import { elicitPolicyFor, keepConflictsOnly, reconcileReply, trimTailQuestion } from "./fast-path.js"
import { PROMPT_QUESTIONS_PER_TURN, answerText, answeredTopics, currentBatch, followUpQuestions, followUpReply, indexOfQuestion, questionIdsFor, sameText, shapeQuestions, splitNumberedAnswer, stripRecommended, verifiedDecisionUpdates, verifiedExcerpt } from "./question-shape.js"
import { MAX_SCHEMA_RETRIES, draftOps, type DraftCallKind, type DraftExecutor } from "./draft-to-ops.js"
import { recordDraftRejected } from "./draft-rejected-log.js"
import { S9_FREE_STEPS, S9_PHASE, runS9Step } from "./s9/run-s9-step.js"
import { runAiReview, type ReviewProfile } from "./s9/ai-review.js"
import * as meter from "./meter.service.js"
import { documentLanguageForTurn, languagePairOf, type TurnDocumentLanguage } from "../translation/turn-language.js"
import { translatedViewOf } from "../translation/localized-view.js"
import { captureForTurn } from "../translation/capture.service.js"
import { captureSources, paragraphTexts } from "../project/requirement-source.service.js"
import { paragraphId, parseParagraphId } from "../../shared/ai/document-paragraphs.js"
import { ActionType, type AiActionInput, type AiActionResult } from "../../shared/ai/ai-action.types.js"
import { buildDocumentContext, stepNeedsSourceDocuments } from "../../shared/ai/document-context.service.js"
import { executeAiAction } from "../../shared/ai/ai-action.service.js"
import { getSkill } from "../../shared/ai/prompt-registry.service.js"
import type { ElicitOutput, OpTransaction, ReviewOutput } from "../../shared/ai/response-parser.js"
import { byLanguage, detectMessageLanguage, type ReplyLanguage } from "../../shared/i18n/reply-language.js"
import { enforceCreditAck } from "./credit-ack.service.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { PIPELINE_ERROR_STATUS, gateActionSchema, type ChangeSummary, type PipelineErrorCode, type RunIntent, type StepEvent } from "./pipeline.dto.js"
import { summarizeChanges } from "./change-summary.js"
import { gateTableOf } from "./gate-table.js"
import { buildProgressReport, computeSectionStates } from "../spine/section-status.js"
import { ownerStepOf } from "../spine/section-registry.js"
import { sectionsOfStep } from "../import/template-step-headings.js"
import { loadTemplateLayout } from "./template-guidance.js"
import { AnswerDetached, CALL_LIMIT, NOT_PIPELINE_SESSION, RUN_CANCELLED_REASON, STEP_NOT_RUNNABLE } from "./step-runner.errors.js"
import {
  HEARTBEAT_MS,
  acquireRun,
  detachRun,
  finishRun,
  getRunState,
  registerAbort,
  touchRun,
  unregisterAbort,
  type PendingAnswerState,
  type RunStage,
  type RunStateDoc
} from "./run-state.service.js"
import type { z } from "zod"
import { runErrorOf } from "./pipeline-error-code.js"

type GateAction = z.infer<typeof gateActionSchema>

export { CALL_LIMIT, NOT_PIPELINE_SESSION, STEP_NOT_RUNNABLE }
/** Bước đã từng được chốt (có change `status = accepted`) trước thời điểm này: chạy lại bước đã qua, hoặc bước bị hoà giải mở lại. */
export const wasAcceptedBefore = (changes: readonly Pick<Change, "path" | "value">[], stepId: string): boolean =>
  changes.some((c) => c.path === `steps[id=${stepId}].status` && c.value === "accepted")

export const CALLS_LIMIT = 8
export const REGENERATE_LIMIT_COUNT = 3

export type Emit = (event: StepEvent) => void

// ─── dependency injection (mock provider trong test / T14) ───────

export type ElicitExecutor = (input: AiActionInput, projectId: string, userId: string) => Promise<AiActionResult<ElicitOutput>>
export type ReviewExecutor = (input: AiActionInput, projectId: string, userId: string) => Promise<AiActionResult<ReviewOutput>>

export interface StepRunnerDeps {
  /** Draft/Regenerate/Revision — mặc định gọi `executeAiAction` (T04 reserve/deduct/release credit thật ở ví). */
  draftExecutor: DraftExecutor
  elicitExecutor: ElicitExecutor
  /** S-9.2 Soát chất lượng và S-9.3 Đối chiếu mục tiêu (lens review của skill `review-section`). */
  reviewExecutor: ReviewExecutor
  /** S-8.4 Rà nhất quán (FLF-449 việc 6) — mặc định `executeAiAction(CONSISTENCY_PASS)`; tiêm được trong test. */
  consistencyExecutor?: ReviewExecutor
  renderDeps?: Partial<DiagramServiceDeps>
  /** S-8.2: ghép RenderedDocument ở `spineVersion` và lưu cache — mặc định gọi `assemble()` (T15). */
  assembleDocument: (projectId: string, spineVersion: number) => Promise<void>
  /** F8: đóng tab/mất mạng giữa chừng — controller abort khi `req` đóng. Runner kiểm trước mỗi lượt gọi
   *  model và khi đang chờ answer; không áp dụng cho `/gate` (không SSE, không có kết nối để huỷ). */
  signal?: AbortSignal
  /** Người dùng chủ động chạy lại step đã `accepted` (B7 reopen) — xem `runStepRequestSchema.reopen`. */
  reopen?: boolean
  /** WP-4: cùng controller với `signal`, để `POST /cancel` huỷ được lượt này từ một request khác. */
  abort?: AbortController
  /** Tin nhắn chat khởi động lượt chạy (FLF-221: chat là nút chạy) — ghi vào transcript của step trước Intake. */
  message?: string
  /** `no_idea`: user chưa có ý tưởng — B-0.1 hỏi gợi mở bằng văn xuôi, không đưa lựa chọn. */
  intent?: RunIntent
  /** `runPhase` đã ghi `message` vào transcript (trước lượt phỏng vấn) — `runStep` không ghi lại lần nữa. */
  messageRecorded?: boolean
  /**
   * FLF-260: ngôn ngữ trả lời biết trước — có thì cửa vào không đoán, không đọc phiên; tin user gõ giữa lượt (chat lúc chờ trả
   * lời) vẫn được đoán lại. Test không nối Mongo truyền thẳng (`runPhase` giữ nguyên cho mọi bước); `/gate` nhận nó từ controller.
   * Thiếu ⇒ đoán trên tin mở lượt ⇒ ngôn ngữ phiên ⇒ ngôn ngữ tài khoản ⇒ tiếng Việt.
   */
  replyLanguage?: ReplyLanguage
  /**
   * FLF-265 D16: ngôn ngữ tài liệu của lượt — `null` = không kèm bản dịch (dự án `en`, mode 1). Thiếu (`undefined`) ⇒
   * `runDraftPhase` đọc một lần khi lượt cần Draft (`documentLanguageForTurn`) rồi giữ trên deps của lượt cho các lô sau.
   * Test không nối Mongo truyền thẳng.
   */
  documentLanguage?: TurnDocumentLanguage | null
  /** FLF-480 (P13 #5): `runPhase` đặt khi bước này không phải bước cuối của giai đoạn — lời chốt (`notes`) không nhắc bước kế. */
  midPhaseRun?: boolean
  /**
   * FLF-222: chạy tiếp lượt đã tách khỏi kết nối từ ngay sau Elicit — không gọi model hỏi lại, dùng đúng câu đã
   * hỏi + câu trả lời vừa nhận. `run` là khoá `/answer` đã chiếm (xem `resumeWaitingStep`).
   */
  resumeAnswers?: ResumeAnswers
  /** FLF-418: đọc / ghi lựa chọn sơ đồ của Project (ký pháp ERD, mức Sequence) cho thẻ hỏi tất định. Thiếu ⇒ Mongo. */
  diagramChoices?: DiagramChoiceStore
  /**
   * `runPhase` quyết định bước có tự Accept (im) hay dừng chờ user NGAY khi gate_ready sẵn sàng, trước khi ghi run-state / phát
   * cổng: bước im không được lộ một thẻ cổng có chip trong lúc server đang tự Accept (bấm ⇒ 409, gãy luồng). `quiet` ⇒ phát
   * `gate_ready` với `auto: true`, lượt kết thúc `done`. Ngược lại `phase_gate` (nếu có) được ghi vào run-state để dựng lại cổng
   * chốt cuối giai đoạn sau reload. Không truyền ⇒ mọi bước là cổng thật (`/run` lẻ, project cũ). `language`: ngôn ngữ trả lời
   * bước vừa dùng (FLF-260) — câu đếm của cổng cuối giai đoạn nói cùng ngôn ngữ với tin của bước.
   */
  resolveGate?: (gate: Extract<StepEvent, { type: "gate_ready" }>, language: ReplyLanguage) => Promise<GateResolution>
}

export type GateResolution = { quiet: true } | { quiet: false; phaseGate?: Extract<StepEvent, { type: "phase_gate" }> }

export interface ResumeAnswers {
  run: RunStateDoc
  asked: PendingAnswerState["asked"]
  answers: AnswerInput[]
  /** Chat tự do gửi kèm (FLF-221) — có thì chạy lại vòng hỏi, không đi thẳng tới lượt soạn. */
  message?: string
  base_answers_text: string
}

/** `signal` đi thẳng xuống provider: huỷ lượt là huỷ luôn request HTTP tới model, không chờ nó soạn xong (BUG-05). */
export const defaultStepRunnerDeps = (signal?: AbortSignal): StepRunnerDeps => ({
  draftExecutor: (actionType, input, projectId, userId, options) => executeAiAction<OpTransaction>(actionType, input, projectId, userId, { ...options, signal }),
  elicitExecutor: (input, projectId, userId) => executeAiAction<ElicitOutput>(ActionType.ELICIT, input, projectId, userId, { signal }),
  reviewExecutor: (input, projectId, userId) => executeAiAction<ReviewOutput>(ActionType.REVIEW, input, projectId, userId, { signal }),
  consistencyExecutor: (input, projectId, userId) => executeAiAction<ReviewOutput>(ActionType.CONSISTENCY_PASS, input, projectId, userId, { signal }),
  assembleDocument: async (projectId, spineVersion) => {
    const project = await Project.findById(projectId, { name: 1 }).lean()
    if (!project) throw new ApiError(404, "Không tìm thấy dự án hoặc bạn không có quyền truy cập.", "PROJECT_NOT_FOUND")
    await assemble(projectId, project.name, spineVersion)
  }
})

/**
 * S-8.2 là step tất định, không skill ⇒ không Elicit/Draft. Việc thật của nó là ghép tài liệu: trước đây
 * runner chỉ tính cờ rồi phát `gate_ready`, `POST /assemble` không được gọi ở đâu ⇒ `/document` và
 * `/export/word` luôn 409 NO_WORKING_DRAFT dù S-8.2 đã accepted.
 */
export const ASSEMBLE_STEP = "S-8.2"

/** Câu ở tin cổng khi lượt kiểm AI mở cờ vàng — không lộ mã bước, tên lens. */
const aiReviewGateNote = (profile: ReviewProfile, count: number, language: ReplyLanguage): string =>
  byLanguage(language, {
    vi: `${profile === "quality" ? "Soát chất lượng" : "Rà nhất quán"} mở ${count} cờ vàng để bạn xem ở Kiểm & chốt.`,
    en: `${profile === "quality" ? "Quality review" : "Consistency review"} raised ${count} yellow flags - see Check & sign-off.`
  })

/** S-8.4 Rà nhất quán: nhánh tất định chạy lúc ghép tài liệu; nhánh AI chạy ở lượt bước này (`s9/ai-review.ts`). */
export const CONSISTENCY_STEP = "S-8.4"

// ─── tiến trình trực tiếp: stage + heartbeat (03-live-status-flow §5) ───

/** Nhãn tiếng Việt của từng stage — "đang làm gì", nói việc chứ không nói quy trình nội bộ. */
export const STAGE_LABELS: Readonly<Record<RunStage, string>> = Object.freeze({
  intake: "Đọc dữ liệu của bước",
  ask: "Hỏi bạn vài câu",
  draft: "AI đang soạn nội dung",
  check: "Kiểm tra quy tắc và tham chiếu",
  render: "Vẽ lại sơ đồ",
  gate: "Chờ bạn duyệt"
})

/**
 * Một lượt chạy đang mở: phát sự kiện SSE và ghi trạng thái vào `step_runs` để reload dựng lại được
 * (BUG-07), đồng thời gia hạn khoá (BUG-05). Ghi DB là fire-and-forget với sự kiện thường; trạng thái quan
 * trọng (đang chờ trả lời, gate) thì `await` để không mất nếu tiến trình chết ngay sau đó.
 */
export interface RunTracker {
  runId: string
  startedAt: number
  emit: Emit
  stage: (stage: RunStage, extra?: { detail_vi?: string; batch?: { i: number; n: number }; section_ids?: string[] }) => void
  save: (patch: Parameters<typeof touchRun>[3]) => Promise<void>
  /** Phát `heartbeat` mỗi `HEARTBEAT_MS` trong lúc chờ model/render; luôn dọn ở `finally`. */
  beat: <T>(stage: RunStage, run: () => Promise<T>) => Promise<T>
}

export const createTracker = (projectId: string, stepId: string, runId: string, emit: Emit): RunTracker => {
  const startedAt = Date.now()
  let currentStage: RunStage = "intake"

  // Mỗi sự kiện lưu kèm `at` (ISO) để sau reload nhật ký hoạt động tính lại được thời lượng từng việc (FLF-221).
  const stamp = (event: StepEvent): StepEvent & { at: string } => ({ ...event, at: new Date().toISOString() })

  const tracked: Emit = (event) => {
    emit(event)
    if (event.type !== "heartbeat") void touchRun(projectId, stepId, runId, { appendEvent: stamp(event) })
  }

  return {
    runId,
    startedAt,
    emit: tracked,
    stage: (stage, extra = {}) => {
      currentStage = stage
      const detail = extra.detail_vi
      const event: StepEvent = {
        type: "stage",
        step_id: stepId,
        stage,
        label_vi: STAGE_LABELS[stage],
        ...(detail ? { detail_vi: detail } : {}),
        ...(extra.batch ? { batch: extra.batch } : {}),
        // Rỗng ⇒ bỏ field: FE không quét mục nào, chỉ còn nhật ký hoạt động
        ...(extra.section_ids?.length ? { section_ids: extra.section_ids } : {})
      }
      emit(event)
      // `stage` cũng vào `events` (FLF-221): nhật ký hoạt động dựng lại sau reload cần biết việc nào đã bắt đầu lúc nào
      void touchRun(projectId, stepId, runId, { stage, detail_vi: detail ?? null, batch: extra.batch ?? null, appendEvent: stamp(event) })
    },
    save: async (patch) => {
      await touchRun(projectId, stepId, runId, patch)
    },
    beat: async (stage, run) => {
      currentStage = stage
      const timer = setInterval(() => {
        emit({ type: "heartbeat", step_id: stepId, stage: currentStage, elapsed_ms: Date.now() - startedAt })
        void touchRun(projectId, stepId, runId, {})
      }, HEARTBEAT_MS)
      // Node: nhịp heartbeat không được giữ tiến trình sống thêm
      timer.unref?.()
      try {
        return await run()
      } finally {
        clearInterval(timer)
      }
    }
  }
}

// ─── F13: revert không được đụng change ngoài step ──────────────────

/**
 * `revertRange` (op-engine) áp nghịch đảo cả dải theo seq, kể cả change không thuộc step (vd user sửa tay
 * qua `POST /changes` xen giữa dải của step). Kiểm trước, từ chối thay vì revert âm thầm đè lên thay đổi
 * không thuộc step. Dùng ở gate regenerate + resume.
 */
export const assertRangeOwnedByStep = async (projectId: string, stepId: string, firstSeq: number, lastSeq: number): Promise<void> => {
  const changes = await spineRepository.listChanges(projectId, { fromSeq: firstSeq, toSeq: lastSeq })
  const foreign = changes.find((c) => c.step_id !== stepId)
  if (foreign) {
    throw new ApiError(422, "Không hoàn tác được bước này vì đã có thay đổi khác ghi xen vào sau đó.", CHANGE_RANGE_INVALID, {
      step_id: stepId,
      first_seq: firstSeq,
      last_seq: lastSeq,
      foreign_seq: foreign.seq
    })
  }
}

// ─── chờ trả lời Elicit (answer_needed) trong cùng luồng SSE ──────

export interface AnswerInput {
  question_id: string
  answer: string | string[]
  /**
   * FLF-393: câu chốt bằng tài liệu tham khảo (không phải user tự trả lời) — mã đoạn nguồn đã kiểm tra được ra chữ. Sau khi
   * ghi sổ quyết định, nguồn được lưu cho `decisions[id=…]` (business-flow §3.6 "Ghi nguồn", UC-53).
   */
  source_paras?: string[]
}

/**
 * Thứ user gửi khi đang có câu chờ: câu trả lời trên thẻ và/hoặc một tin chat tự do (FLF-221). Chat tự do không bị nhét
 * vào câu nào — AI đọc rồi chỉ chốt câu được trả lời đúng ý (`settleFromChat`), nhắc lại câu còn chờ.
 */
export interface AnswerPayload {
  answers: AnswerInput[]
  message?: string
  /** Tin chat đã nằm trong transcript (đường chat cũ lưu tin trước khi chuyển vào đây) — không ghi lần nữa. */
  messageRecorded?: boolean
}

interface PendingAnswer {
  resolve: (payload: AnswerPayload) => void
  timeout: ReturnType<typeof setTimeout>
}

/**
 * 15 phút — đủ để đọc câu hỏi và trả lời; không giữ promise treo vô hạn nếu người dùng bỏ đi. Hết giờ thì lượt
 * chờ tách khỏi kết nối (như đóng tab), vẫn trả lời được sau đó qua run-state.
 */
export const ANSWER_WAIT_TIMEOUT_MS = 15 * 60 * 1000

const pendingAnswers = new Map<string, PendingAnswer>()

const answerKey = (projectId: string, stepId: string, sessionId: string): string => `${projectId}::${stepId}::${sessionId}`

/**
 * Quên mọi lượt đang nghe trong bộ nhớ, như khi tiến trình BE restart — test dùng để chứng minh `/answer` chạy
 * tiếp được chỉ từ run-state. Promise của lượt cũ bị bỏ lại (không resolve), đúng như tiến trình đã chết.
 */
export const dropPendingAnswers = (): void => {
  for (const pending of pendingAnswers.values()) clearTimeout(pending.timeout)
  pendingAnswers.clear()
}

/** `POST /answer` gọi hàm này. `false` ⇒ không có lượt chờ khớp (step không ở `answer_needed`). */
export const submitAnswer = (projectId: string, stepId: string, sessionId: string, payload: AnswerPayload): boolean => {
  const key = answerKey(projectId, stepId, sessionId)
  const pending = pendingAnswers.get(key)
  if (!pending) return false
  clearTimeout(pending.timeout)
  pendingAnswers.delete(key)
  pending.resolve(payload)
  return true
}

/**
 * Chờ user trả lời. Đóng kết nối hoặc hết giờ chờ ⇒ `answer` ném `AnswerDetached`: lượt chờ đã nằm ở run-state nên
 * không có gì phải huỷ, `/answer` chạy tiếp sau đó (FLF-222). Chỉ Huỷ (`POST /cancel`) mới dừng hẳn (409).
 *
 * Gọi TRƯỚC khi công bố câu hỏi (`answer_needed` + run-state `waiting_answer`): `/answer` tới ngay sau đó phải gặp lượt
 * nghe trong bộ nhớ, không rơi sang nhánh chạy nền (`resumeWaitingStep`) trong khi luồng SSE này vẫn chờ tới hết giờ.
 * `cancel` gỡ lượt nghe khi công bố thất bại. Dùng cả cho lượt hỏi gộp đầu giai đoạn (R3), nơi `stepId` là đơn vị giai
 * đoạn (`S-4`, `S-5@S03`).
 */
export const listenForAnswer = (
  projectId: string,
  stepId: string,
  sessionId: string,
  signal?: AbortSignal
): { answer: Promise<AnswerPayload>; cancel: () => void } => {
  const key = answerKey(projectId, stepId, sessionId)
  const abortError = (): Error =>
    signal?.reason === RUN_CANCELLED_REASON
      ? new ApiError(409, `Lượt chạy của step ${stepId} đã bị huỷ trong khi chờ trả lời`, STEP_NOT_RUNNABLE)
      : new AnswerDetached(stepId)
  let cancel = (): void => undefined
  const answer = new Promise<AnswerPayload>((resolve, reject) => {
    const cleanup = (): void => {
      // Chỉ xoá lượt chờ của chính mình — lượt mới cùng khoá có thể đã thay chỗ
      if (pendingAnswers.get(key)?.timeout === timeout) pendingAnswers.delete(key)
      if (signal && onAbort) signal.removeEventListener("abort", onAbort)
    }
    const timeout = setTimeout(() => {
      cleanup()
      reject(new AnswerDetached(stepId))
    }, ANSWER_WAIT_TIMEOUT_MS)
    const onAbort = (): void => {
      clearTimeout(timeout)
      cleanup()
      reject(abortError())
    }
    if (signal?.aborted) {
      clearTimeout(timeout)
      reject(abortError())
      return
    }
    signal?.addEventListener("abort", onAbort)
    pendingAnswers.set(key, {
      resolve: (payload) => {
        clearTimeout(timeout)
        cleanup()
        resolve(payload)
      },
      timeout
    })
    cancel = () => {
      clearTimeout(timeout)
      cleanup()
    }
  })
  // Lượt nghe có thể bị huỷ (abort) trước khi được `await` — không để thành unhandled rejection
  answer.catch(() => undefined)
  return { answer, cancel }
}

const notWaiting = (stepId: string): ApiError => new ApiError(409, `Step ${stepId} không đang chờ trả lời câu hỏi`, STEP_NOT_RUNNABLE)

/**
 * `POST /answer` khi không còn lượt sống trong bộ nhớ (FE reload, BE restart): lượt chờ ở run-state còn trả lời
 * được không. Phải đúng session đã hỏi, mọi `question_id` là câu đã hỏi, và không lượt nào đang giữ khoá.
 * Không khớp ⇒ 409 STEP_NOT_RUNNABLE như khi không có lượt chờ.
 */
export const pendingAnswerFor = async (
  projectId: string,
  unit: string,
  sessionId: string,
  payload: AnswerPayload
): Promise<PendingAnswerState> => {
  const doc = await getRunState(projectId, unit)
  const pending = doc?.pending_answer
  if (!doc || !pending || doc.status !== "waiting_answer") throw notWaiting(unit)
  if (new Date(doc.locked_until).getTime() > Date.now()) throw notWaiting(unit)
  if (pending.session_id !== sessionId) throw notWaiting(unit)
  const { answers, message } = payload
  if ((answers.length === 0 && !message) || answers.some((a) => indexOfQuestion(pending.asked, a.question_id) < 0)) throw notWaiting(unit)
  return pending
}

/**
 * Chạy tiếp step đang chờ trả lời mà không còn kết nối SSE: chiếm khoá ngay (hai `/answer` cùng lúc ⇒ cái sau
 * 409), rồi chạy nền từ sau Elicit tới gate. FE theo dõi qua `GET /run-state` (stage, events, gate_payload).
 * Lỗi của lượt nền nằm ở run-state (`interrupted` + `error`), không ném ra ngoài.
 */
export const resumeWaitingStep = async (
  projectId: string,
  stepId: string,
  userId: string,
  pending: PendingAnswerState,
  payload: AnswerPayload,
  deps: Partial<StepRunnerDeps> = {}
): Promise<{ done: Promise<void> }> => {
  const { answers, message } = payload
  const record = await spineRepository.get(projectId)
  if (record?.steps.find((s) => s.id === stepId)?.status !== "in_progress") throw notWaiting(stepId)

  const run = await acquireRun(projectId, stepId, { sessionId: pending.session_id, by: userId, stage: "ask", detail_vi: message ? "Đang đọc tin nhắn của bạn" : `Đã nhận ${answers.length} câu trả lời` })
  const abort = deps.abort ?? new AbortController()
  const background = runStep(projectId, stepId, pending.session_id, userId, () => undefined, {
    ...deps,
    signal: abort.signal,
    abort,
    resumeAnswers: { run, asked: pending.asked, answers, ...(message ? { message } : {}), base_answers_text: pending.base_answers_text }
  }).catch((err: unknown) => {
    console.error(`[step-runner] lượt chạy tiếp sau khi trả lời của ${stepId} dừng vì lỗi:`, err)
  })
  // Không trả thẳng Promise: `async` sẽ chờ nó xong, biến lượt nền thành lượt đồng bộ của request
  return { done: background }
}

// ─── chat tự do khi đang chờ trả lời (FLF-221) ─────────────────────

/**
 * Lượt chat phải chừa đủ lượt gọi cho phần còn lại của step: Draft (kèm retry schema) + Review. Còn ít hơn thế thì
 * không hỏi tiếp nữa mà để AI tự giả định phần còn lại — không bao giờ để step chết vì `CALL_LIMIT` giữa vòng chat.
 */
export const CHAT_RESERVED_CALLS = MAX_SCHEMA_RETRIES + 1 + 1

/** Câu trả lời cố định khi hết ngân sách chat — không gọi model. */
export const CHAT_BUDGET_REPLY = "Phần còn lại tôi sẽ tạm hiểu theo hướng hợp lý nhất, bạn xem lại rồi nói tôi nếu chỗ nào khác nhé."
/** Bản tiếng Anh của `CHAT_BUDGET_REPLY` cho phiên trả lời tiếng Anh (FLF-260). */
export const CHAT_BUDGET_REPLY_EN = "For the rest, I'll go with the most sensible reading - take a look and tell me if anything should be different."

/** Câu hết ngân sách chat theo ngôn ngữ trả lời của phiên; thiếu ⇒ tiếng Việt. */
export const chatBudgetReply = (language: ReplyLanguage = "vi"): string => byLanguage(language, { vi: CHAT_BUDGET_REPLY, en: CHAT_BUDGET_REPLY_EN })

/**
 * FLF-260 — ngôn ngữ trả lời sau một tin user gõ khi đang chờ trả lời. Tin rõ ngôn ngữ ⇒ theo tin và ghi lên phiên; mơ hồ
 * ("ok", số, mã phần tử) ⇒ giữ `current` — ngôn ngữ lượt đang dùng, không đọc lại phiên. Lượt chạy tiếp sau reload không có
 * `current` ⇒ ngôn ngữ phiên ⇒ tài khoản ⇒ tiếng Việt.
 */
export const replyLanguageAfterMessage = async (
  input: { projectId: string; sessionId: string; userId: string; message: string },
  current?: ReplyLanguage
): Promise<ReplyLanguage> => (current && detectMessageLanguage(input.message) === null ? current : replyLanguageForSessionId(input))

/**
 * Kiểm `settled` model báo — không tin model:
 * - chỉ nhận `topic_key` thuộc câu đang chờ, mỗi câu một lần;
 * - câu có lựa chọn: câu trả lời phải trùng đúng nhãn một lựa chọn (bỏ qua đuôi "(Khuyến nghị)", hoa/thường); câu chọn
 *   nhiều nhận danh sách phân tách bằng dấu phẩy, mọi phần đều phải khớp;
 * - câu mở: trích đoạn model báo nếu là chuỗi con của tin nhắn (chữ của user, không phải câu model diễn lại). Không có
 *   trích đoạn hợp lệ ⇒ đoạn đánh số — đủ đoạn cho mọi câu mở được chốt — theo thứ tự câu mở trong `asked`. Không tách
 *   được ⇒ câu vẫn chờ. **Không bao giờ** lấy nguyên văn cả tin làm đáp án: tin có thể lạc đề (đã gặp decision ghi đoạn
 *   bối cảnh làm đáp án), hỏi lại tốt hơn chốt sai. Đoạn đánh số chỉ dùng khi có nhiều câu mở — một câu mở mà tin đánh số
 *   thì số thứ tự thường trả lời thẻ lựa chọn, không phải câu mở. Không ghi cùng một đoạn cho nhiều câu.
 */
export const settleFromChat = (
  asked: PendingAnswerState["asked"],
  settled: readonly { topic_key: string; id?: string; answer: string; source_paras?: readonly string[] }[] | undefined,
  message: string,
  /** Tin user chỉ là "Đúng rồi" với đề xuất AI vừa nêu ⇒ đề xuất đó (lời AI trước) cũng là nguồn trích đoạn hợp lệ. */
  agreedProposal?: string,
  /**
   * FLF-393: chữ của các đoạn tài liệu tham khảo model dẫn (`D1-P391` ⇒ chữ, đã tra trong DB). Câu chờ mà tin user không trả
   * lời được chốt bằng tài liệu chỉ khi: có mã đoạn tra được, và câu mở thì câu trả lời là trích đoạn nguyên văn của đoạn đó.
   */
  documentParagraphs?: ReadonlyMap<string, string>
): AnswerInput[] => {
  const ids = questionIdsFor(asked)
  const out: AnswerInput[] = []
  const done = new Set<number>()
  const norm = (s: string): string => stripRecommended(s).trim().toLowerCase()
  const openIndexes = asked.flatMap((q, i) => (q.options.length === 0 ? [i] : []))
  // FLF-472 (phần C): khớp theo `id` của câu chờ trước, rồi `topic_key` ĐÃ CHUẨN HOÁ cả hai phía ("Order Completion",
  // "order-completion" và alias như `availability` đều rơi về khoá của câu chờ).
  const findAsked = (item: { topic_key: string; id?: string }, skip: ReadonlySet<number> = new Set()): number => {
    const byId = item.id ? indexOfQuestion(asked, item.id.trim()) : -1
    if (byId >= 0 && !skip.has(byId)) return byId
    const key = normalizeTopicKey(item.topic_key, "")
    return asked.findIndex((q, i) => q.topic_key !== undefined && !skip.has(i) && normalizeTopicKey(q.topic_key, q.question) === key)
  }
  const dropped = (item: { topic_key: string }, reason: string): void => {
    console.info("[settle] bỏ", { topic_key: item.topic_key, reason })
  }
  const openSettled = new Set(
    (settled ?? []).flatMap((item) => {
      const index = findAsked(item)
      return index >= 0 && asked[index].options.length === 0 ? [index] : []
    })
  )
  const numbered = splitNumberedAnswer(message)
  const useNumbered = openSettled.size > 1 && numbered.size >= openSettled.size
  const openTexts: string[] = []
  for (const item of settled ?? []) {
    const index = findAsked(item, done)
    if (index < 0) {
      dropped(item, "không khớp câu nào đang chờ (hoặc câu đó đã chốt)")
      continue
    }
    const question = asked[index]
    // FLF-393: đoạn tài liệu model dẫn mà tra được ra chữ — mã bịa / sai khuôn bị bỏ
    const docParas = [...new Set((item.source_paras ?? []).flatMap((raw) => {
      const parsed = parseParagraphId(raw)
      const key = parsed ? paragraphId(parsed.docCode, parsed.index) : null
      return key && documentParagraphs?.has(key) ? [key] : []
    }))]
    const docText = docParas.map((key) => documentParagraphs!.get(key)!).join("\n")
    if (question.options.length === 0) {
      // Trích đoạn model báo (đã kiểm là chuỗi con) trước: một danh sách đánh số nằm trong MỘT câu trả lời ("Tính
      // năng: 1. … 2. …") không được tách sang câu khác. Model diễn lại ⇒ mới dùng đoạn đánh số theo thứ tự câu mở.
      const text =
        verifiedExcerpt(item.answer, message) ??
        (agreedProposal ? verifiedExcerpt(item.answer, agreedProposal) : undefined) ??
        (useNumbered ? numbered.get(openIndexes.indexOf(index)) : undefined)
      if (!text) {
        // Không phải điều user nói ⇒ chỉ chốt bằng tài liệu: câu trả lời phải là trích đoạn nguyên văn của đoạn được dẫn
        const quoted = docText ? verifiedExcerpt(item.answer, docText) : undefined
        if (!quoted || openTexts.some((t) => sameText(t, quoted))) {
          dropped(item, quoted ? "đoạn trích trùng câu khác" : "không phải trích đoạn nguyên văn của tin nhắn")
          continue
        }
        out.push({ question_id: ids[index], answer: quoted, source_paras: docParas })
        openTexts.push(quoted)
        done.add(index)
        continue
      }
      // Nguyên văn cả tin nhắn hoặc đoạn đã gán cho câu khác ⇒ không tách được cho câu này, câu vẫn chờ
      if ((openSettled.size > 1 && sameText(text, message)) || openTexts.some((t) => sameText(t, text))) {
        dropped(item, "không tách được đoạn riêng cho câu này (trùng câu khác)")
        continue
      }
      out.push({ question_id: ids[index], answer: text })
      openTexts.push(text)
      done.add(index)
      continue
    }
    const labelOf = (part: string): string | undefined => question.options.find((o) => norm(o.label) === norm(part))?.label
    const parts = question.multiple ? item.answer.split(",").map((p) => p.trim()).filter(Boolean) : [item.answer]
    const labels = parts.map(labelOf)
    if (labels.length === 0 || labels.some((l) => l === undefined)) {
      // P05 (E2E 17/11): câu có lựa chọn được trả lời bằng lời riêng như ô "Khác…" ("Cả ba đều đúng, đặt số luôn: …") — model
      // chốt câu này nhưng không trùng nhãn ⇒ trước đây bị bỏ, sổ quyết định không ghi và AI hỏi lại đúng câu đó.
      // FLF-472 (phần B): trích đoạn NGUYÊN VĂN của tin đã chứng minh đó là chữ của user ⇒ nhận bất kể còn mấy câu chờ
      // (`openTexts` vẫn chặn một đoạn cho hai câu). Model diễn lại (không phải trích đoạn) thì chỉ khi đây là câu DUY NHẤT đang
      // chờ mới lấy cả tin — còn câu khác thì chữ tự do có thể là câu trả lời của câu kia.
      if (!isSubstantiveAnswer(message)) {
        dropped(item, "tin nhắn không phải câu trả lời thật (hỏi ngược / uỷ quyền / đồng ý suông)")
        continue
      }
      const excerpt = verifiedExcerpt(item.answer, message)
      if (!excerpt && asked.length !== 1) {
        dropped(item, "không trùng nhãn nào và không phải trích đoạn nguyên văn của tin (còn nhiều câu chờ)")
        continue
      }
      const custom = excerpt ?? message.trim()
      if (!custom || openTexts.some((t) => sameText(t, custom))) {
        dropped(item, "lời riêng trùng câu khác")
        continue
      }
      out.push({ question_id: ids[index], answer: custom })
      openTexts.push(custom)
      done.add(index)
      continue
    }
    const clean = (labels as string[]).map(stripRecommended)
    // Câu có lựa chọn chốt kèm đoạn tài liệu tra được ⇒ giữ nguồn (lựa chọn không phải trích đoạn nên chỉ kiểm mã đoạn)
    out.push({ question_id: ids[index], answer: question.multiple ? clean : clean[0], ...(docParas.length ? { source_paras: docParas } : {}) })
    done.add(index)
  }
  return out
}

export interface ChatTurnInput {
  projectId: string
  userId: string
  /** Step (hoặc đơn vị giai đoạn với lượt phỏng vấn) — usage của lượt chat tính vào đây. */
  unit: string
  stepName: string
  asked: PendingAnswerState["asked"]
  message: string
  /** Dự phòng khi không có `sessionId` (test, lời gọi không có transcript). */
  recentTurns: string
  /** Có ⇒ `recent_turns`/`conversation_summary` đọc lại transcript của cả session (mọi step), không dùng `recentTurns`. */
  sessionId?: string
  projection: Record<string, unknown>
  spine: Spine
  elicitExecutor: ElicitExecutor
  /**
   * Lượt đóng phỏng vấn fast path: model không được hỏi thêm (`close_interview`), và chốt câu chỉ bằng nhãn thẻ / đoạn đánh số /
   * trích đoạn đã kiểm — tin lạc đề không bao giờ thành câu trả lời của câu đang chờ.
   */
  closing?: boolean
  /** FLF-260: ngôn ngữ trả lời của lượt — có thì đi vào lời gọi model (`buildPrompt` nối khối "Reply language"). */
  replyLanguage?: ReplyLanguage
  /**
   * Tài liệu tải lên SAU lượt hỏi (đính kèm cùng câu trả lời) — `newDocumentsSince`. Rỗng / thiếu ⇒ `(none)`: tài liệu cũ đã
   * được đọc ở lượt hỏi.
   */
  documents?: string
}

/**
 * Tài liệu đính kèm sau lúc hỏi cho lượt chat trả lời (bước `stepId` đọc `documents`). `askedAt` thiếu (trạng thái chờ cũ) ⇒
 * mọi tài liệu của bước. Bước không đọc tài liệu ⇒ `""`.
 */
export const newDocumentsSince = async (projectId: string, stepId: string, askedAt: string | undefined): Promise<string> => {
  if (!stepNeedsSourceDocuments(stepId)) return ""
  const since = askedAt ? new Date(askedAt) : undefined
  return (await buildDocumentContext({ projectId, actionType: ActionType.DRAFT, stepId, ...(since && !Number.isNaN(since.getTime()) ? { since } : {}) })).contextText
}

/**
 * Câu còn chờ sau một lượt chat: AI viết lại (dựa trên điều user vừa nói, bỏ câu đã thừa) thì dùng bản viết lại — qua
 * đúng bộ lọc của lượt hỏi thường (chủ đề đã chốt bị bỏ); AI không trả câu nào thì hỏi lại nguyên văn câu còn chờ.
 * `message` là câu trả lời thật (không hỏi ngược / uỷ quyền / chỉ "oke") ⇒ mỗi câu còn chờ đếm thêm một lần được trả lời.
 */
export const nextPendingAfterChat = (
  spine: Spine,
  remaining: PendingAnswerState["asked"],
  revised: ElicitOutput["questions"],
  message = "",
  /**
   * FLF-472 (phần D): `topic_key` (đã chuẩn hoá) của những câu vừa được chốt TRONG lượt này (thẻ + chat). Model hay chốt
   * câu X rồi vẫn viết lại câu X trong `questions` của cùng lượt — chặn tường minh ở đây, không phụ thuộc việc Spine đã
   * đọc lại kịp quyết định vừa ghi hay chưa.
   */
  settledThisTurn: readonly string[] = []
): PendingAnswerState["asked"] => {
  if (remaining.length === 0) return remaining
  const settledTopics = new Set(settledThisTurn)
  const revisedAfterSettled =
    settledTopics.size === 0
      ? revised
      : revised.filter((q) => !settledTopics.has(normalizeTopicKey((q as { topic_key?: string }).topic_key, q.question)))
  // Sổ quyết định phải đã ghi câu trả lời thẻ của lượt này (caller đọc lại Spine sau khi ghi) — câu viết lại hỏi lại chủ đề
  // vừa chốt bị bỏ. Bỏ hết mà vẫn còn câu chưa trả lời ⇒ hỏi lại đúng những câu đó, không để lượt kết thúc trong im lặng.
  const filtered = revisedAfterSettled.length === 0 ? [] : shapeQuestions(filterAskedQuestions(spine, revisedAfterSettled).questions).asked
  // FLF-393 (demo 2026-11-12): AI hỏi thêm một câu mới mà không viết lại câu đang chờ ⇒ câu đó (kèm thẻ lựa chọn) từng bị
  // thay mất dù user chưa trả lời. Câu chưa trả lời mà AI không viết lại (theo `topic_key`) được giữ nguyên, sau câu mới.
  const rewritten = new Set(filtered.map((q) => q.topic_key ?? q.question))
  const next = filtered.length === 0 ? remaining : [...filtered, ...remaining.filter((q) => !rewritten.has(q.topic_key ?? q.question))]
  if (!isSubstantiveAnswer(message)) return next
  // Đếm theo chủ đề, kể cả khi AI viết lại câu
  const repliedOf = (topic: string | undefined): number => (remaining.find((q) => q.topic_key === topic)?.replied ?? 0) + 1
  return next.map((q) => (remaining.some((r) => r.topic_key === q.topic_key) ? { ...q, replied: repliedOf(q.topic_key) } : q))
}

/** Tin user hỏi ngược hoặc uỷ quyền cho AI (có dấu hoặc gõ không dấu; tiếng Anh — FLF-260) — không phải câu trả lời. */
const DEFERS_TO_AI =
  /\?\s*$|b[ạa]n (ngh[ĩi]|th[ấa]y) sao|t[uùủ]y b[ạa]n|b[ạa]n (t[ựu] )?[đd][ềe] xu[ấa]t|theo (khuy[ếe]n ngh[ịi]|[đd][ềe] xu[ấa]t)|ch[ưu]a bi[ếe]t|kh[ôo]ng bi[ếe]t|kh[ôo]ng ngh[ĩi] ra|\b(you decide|up to you|your call|what do you think|i (don['’]?t|do not) know|not sure|no idea)\b/i
/** Chỉ đồng ý suông ("oke", "ừ", "được", "sure", "sounds good") — đồng ý với đề xuất của AI, không phải nội dung trả lời. */
const BARE_AGREEMENT = /^(ok(e|ay)?|ừ+m?|uh+|[đd]ư[ợo]c|[đd]c|v[âa]ng|yes|[đd][ồo]ng [ýy]|chu[ẩa]n|[đd]úng r[ồo]i|sure|fine|agreed|yep|yeah|sounds good|got it|right)([\s.!,]+(nh[ée]|[đd]i ti[ếe]p|ti[ếe]p t[ụu]c|l[àa]m ti[ếe]p|continue|go on|go ahead))*[\s.!,]*$/i

/** "Đúng rồi", "ok", kể cả kèm đuôi "đi tiếp"/"nhé" như chip "Đúng rồi, đi tiếp". */
export const isBareAgreement = (message: string): boolean => BARE_AGREEMENT.test(message.trim())

export const isSubstantiveAnswer = (message: string): boolean => {
  const text = message.trim()
  return text !== "" && !DEFERS_TO_AI.test(text) && !BARE_AGREEMENT.test(text)
}

/**
 * Chốt chặn "không hỏi lại điều đã trả lời": câu mở user đã trả lời một lần mà AI vẫn hỏi lại (thường vì câu trả lời
 * định tính hoặc bằng ý tưởng, AI không coi là đủ) ⇒ lần trả lời kế tiếp được chốt bằng nguyên văn tin. Chỉ khi AI
 * không chốt được câu nào từ tin này (tin không trả lời câu khác), đó là câu mở duy nhất còn chờ, tin không nhắc tới
 * lựa chọn nào của câu có lựa chọn đang chờ, và tin là câu trả lời thật — không bao giờ gán một tin cho hai câu.
 * Model đã đọc tin và báo câu đó vẫn chờ (`stillOpen` chứa `topic_key`) ⇒ tin lạc đề, không chốt.
 */
export const settleRepeatedAnswer = (
  asked: PendingAnswerState["asked"],
  settled: AnswerInput[],
  message: string,
  stillOpen: readonly string[] = []
): AnswerInput[] => {
  if (settled.length > 0 || !isSubstantiveAnswer(message)) return settled
  // P05: câu có lựa chọn là câu DUY NHẤT đang chờ cũng vào luật này — user trả lời bằng lời riêng hai lần (không nhắc nhãn
  // nào) thì lần sau chốt bằng nguyên văn, không hỏi lại lần ba
  const open = asked.length === 1 ? [0] : asked.flatMap((q, i) => (q.options.length === 0 ? [i] : []))
  if (open.length !== 1 || (asked[open[0]].replied ?? 0) < 1) return settled
  const topic = asked[open[0]].topic_key
  if (topic !== undefined && stillOpen.includes(topic)) return settled
  const text = message.trim()
  const lower = text.toLowerCase()
  const namesOption = asked.some((q) => q.options.some((o) => lower.includes(stripRecommended(o.label).trim().toLowerCase())))
  if (namesOption) return settled
  return [{ question_id: questionIdsFor(asked)[open[0]], answer: text }]
}

/**
 * Hết ngân sách chat ⇒ không còn lượt model để AI chốt câu trả lời, nhưng tin user vẫn có thể đã trả lời. Chốt tất định,
 * chỉ khi ánh xạ tin ↔ câu là CHẮC CHẮN: câu có lựa chọn — tin nhắc đúng nhãn của một lựa chọn; câu mở — tin đánh số đủ đoạn
 * cho mọi câu mở, hoặc luật câu-trả-lời-lặp (`settleRepeatedAnswer`). Một tin tự do không đánh số KHÔNG bao giờ được coi là
 * câu trả lời của câu mở duy nhất (có thể lạc đề): câu vẫn chờ, tin đi vào ghi chú cho bước sau.
 */
export const settleWithoutModel = (
  asked: PendingAnswerState["asked"],
  message: string,
  /** `false` (đóng phỏng vấn fast path): không áp luật câu-trả-lời-lặp — chỉ nhãn thẻ và đoạn đánh số. */
  repeatedAnswer = true
): AnswerInput[] => {
  const optionText = (label: string): string => stripRecommended(label).toLowerCase()
  // Gõ đúng nguyên nhãn một lựa chọn ("Right", "Fine", "Yes") là trả lời thẻ, dù chữ đó trông như đồng ý suông
  const typed = message.trim().toLowerCase().replace(/[\s.!,]+$/u, "")
  const typedALabel = asked.some((q) => q.options.some((o) => optionText(o.label) === typed))
  if (!isSubstantiveAnswer(message) && !typedALabel) return []
  const lower = message.toLowerCase()
  /**
   * Một nhãn có thể là chuỗi con của nhãn khác ("Tuân thủ quy định nội bộ" nằm trong "Tuân thủ quy định nội bộ và pháp
   * luật"): tin nhắc nhãn dài thì nhãn ngắn cũng khớp, câu một-lựa-chọn thấy hai nhãn khớp và bị bỏ qua ⇒ không bao giờ
   * chốt được, im lặng. Giữ nhãn khớp dài nhất; với các nhãn không lồng nhau, tập kết quả không đổi.
   */
  const namedOptions = (q: PendingAnswerState["asked"][number]): string[] => {
    const matched = q.options.map((o) => o.label).filter((label) => lower.includes(optionText(label)))
    return matched.filter(
      (label) =>
        !matched.some((other) => {
          const long = optionText(other)
          const short = optionText(label)
          // Chỉ loại nhãn ngắn khi nó KHÔNG được nhắc ở đâu khác ngoài nhãn dài. Tin đối lập ("chỉ <ngắn> thôi, không cần
          // <dài>") nhắc nhãn ngắn độc lập ⇒ giữ cả hai ⇒ câu một-lựa-chọn không chốt, thay vì chốt nhãn user vừa từ chối.
          return long !== short && long.includes(short) && !lower.split(long).join(" ").includes(short)
        })
    )
  }
  const candidates: { topic_key: string; answer: string }[] = []
  const open = asked.filter((q) => q.options.length === 0)
  const openCovered = open.length > 1 && splitNumberedAnswer(message).size >= open.length
  for (const q of asked) {
    const topic_key = q.topic_key ?? ""
    if (q.options.length === 0) {
      if (openCovered) candidates.push({ topic_key, answer: "" })
      continue
    }
    const named = namedOptions(q)
    if (named.length === 0 || (!q.multiple && named.length > 1)) continue
    candidates.push({ topic_key, answer: q.multiple ? named.join(", ") : named[0] })
  }
  const settled = settleFromChat(asked, candidates, message)
  return repeatedAnswer ? settleRepeatedAnswer(asked, settled, message) : settled
}

/** Một lượt elicit đọc tin chat: trả lời user + câu nào đã chốt được (đã kiểm) + câu còn chờ AI đã viết lại. */
export const runChatTurn = async (
  input: ChatTurnInput
): Promise<{ reply: string; settled: AnswerInput[]; questions: ElicitOutput["questions"]; decisionUpdates: AnsweredTopic[] }> => {
  const ids = questionIdsFor(input.asked)
  const conversation = input.sessionId
    ? await loadConversationVariables(input.sessionId, input.spine)
    : { recent_turns: input.recentTurns, conversation_summary: buildConversationSummary(input.spine, []) }
  const usageId = await meter.reserveCall(input.projectId, input.userId, input.unit, "elicit")
  let result: AiActionResult<ElicitOutput>
  try {
    result = await input.elicitExecutor(
      {
        promptVariables: {
          step_id: input.unit,
          step_name: input.stepName,
          chat_turn: true,
          max_questions: input.closing ? 0 : PROMPT_QUESTIONS_PER_TURN,
          close_interview: input.closing === true,
          missing: [],
          pending_questions: input.asked.map((q, i) => ({
            id: ids[i],
            topic_key: q.topic_key,
            question: q.question,
            ...(q.options.length > 0 ? { options: q.options.map((o) => stripRecommended(o.label)) } : {})
          })),
          projection: input.projection,
          addendum: addendumForUnit(input.spine, input.unit),
          // FLF-358: giả định còn mở của bước — trước đây thiếu, prompt còn nguyên "{{assumptions}}"
          assumptions: assumptionsForPrompt(input.spine, input.unit),
          content_guidance: "",
          // FLF-398: tài liệu đính kèm SAU lượt hỏi (cùng câu trả lời) - nơi gọi nạp đúng phần đó, đặt trước.
          // FLF-393: cộng thêm đoạn khớp tin nhắn + câu đang chờ trong mọi tài liệu (trần token của chat): user hay hỏi thông tin
          // giữa lúc có câu chờ ("tài liệu có nói … không?"), model nhắc lại câu chờ cũng phải thấy đoạn nói về nó - thiếu thì
          // model trả lời "tài liệu chưa nói rõ" (demo 2026-11-12). Tin user là tiêu điểm, lấy đoạn trước.
          documents:
            [
              input.documents?.trim() ?? "",
              (
                await buildDocumentContext({
                  projectId: input.projectId,
                  actionType: ActionType.CHAT,
                  query: [input.message, ...input.asked.map((q) => q.question)].join("\n"),
                  focus: input.message
                })
              ).contextText.trim()
            ]
              .filter(Boolean)
              .join("\n\n") || "(none)",
          decisions: ledgerForPrompt(input.spine),
          ...conversation,
          user_message: input.message
        },
        ...(input.replyLanguage ? { replyLanguage: input.replyLanguage } : {})
      },
      input.projectId,
      input.userId
    )
  } catch (err) {
    await meter.releaseCall(usageId)
    throw err
  }
  await meter.finalizeCall(usageId, {
    call_kind: "elicit",
    attempt: 1,
    tokens_in: result.tokensUsed.promptTokens,
    tokens_out: result.tokensUsed.completionTokens,
    cost: result.cost,
    logId: result.logId || null
  })
  // "Đúng rồi, đi tiếp" sau khi AI đề xuất mặc định cho câu mở: model chốt bằng chữ của đề xuất, không có trong tin user.
  // Trước đây đoạn đó bị bỏ ⇒ câu bị gắn lại mãi (E2E FAP, vòng S17).
  const proposal = input.sessionId && isBareAgreement(input.message) ? await loadLastAiReply(input.sessionId, input.unit) : null
  // FLF-393: câu chốt bằng tài liệu — tra chữ thật của các đoạn model dẫn để kiểm trích đoạn
  const cited = (result.data.settled ?? []).flatMap((s) => s.source_paras ?? [])
  const documentParagraphs = cited.length ? await paragraphTexts(input.projectId, cited) : undefined
  const verified = settleFromChat(input.asked, result.data.settled, input.message, proposal ?? undefined, documentParagraphs)
  const settled = input.closing ? verified : settleRepeatedAnswer(input.asked, verified, input.message, result.data.still_open ?? [])
  // FLF-472 (phần 5b): tin user sửa lại điều đã chốt trong sổ — server kiểm trích đoạn + chủ đề (không phải câu đang chờ)
  const decisionUpdates = verifiedDecisionUpdates(
    input.spine,
    result.data.decision_updates,
    input.message,
    input.asked.map((q) => q.topic_key ?? "").filter(Boolean)
  )
  return { reply: result.data.reply, settled, questions: result.data.questions ?? [], decisionUpdates }
}

/**
 * FLF-393 (business-flow §3.6 "Ghi nguồn"): câu chờ được chốt bằng tài liệu tham khảo ⇒ sau khi sổ quyết định đã ghi, lưu
 * nguồn (tài liệu + đoạn + câu trích) cho `decisions[id=…]` của chủ đề đó — xem ở bản đồ truy vết (UC-53). `spine` là Spine
 * SAU khi ghi sổ. Lỗi chỉ log (như mọi lượt ghi nguồn).
 */
export const captureSettledSources = async (
  projectId: string,
  unit: string,
  spine: Spine,
  asked: PendingAnswerState["asked"],
  settled: readonly AnswerInput[]
): Promise<number> => {
  const entries = settled.flatMap((a) => {
    if (!a.source_paras?.length) return []
    const topic = asked[indexOfQuestion(asked, a.question_id)]?.topic_key
    const decision = topic ? [...spine.decisions].reverse().find((d) => d.topic_key === topic && d.superseded_by === null) : undefined
    return decision ? [{ path: `decisions[id=${decision.id}]`, paras: a.source_paras }] : []
  })
  return entries.length ? captureSources(projectId, unit, spine, entries) : 0
}

/** Còn đủ lượt gọi cho một lượt chat mà vẫn chừa Draft + Review không. */
export const chatBudgetLeft = async (projectId: string, unit: string, firstSeq: number | null): Promise<boolean> => {
  const { calls_used } = await meter.roundCounts(projectId, unit, firstSeq)
  return CALLS_LIMIT - calls_used >= 1 + CHAT_RESERVED_CALLS
}

/** F8: kiểm huỷ TRƯỚC mỗi lượt gọi model — không gọi model nữa nếu client đã đóng kết nối. */
const assertNotAborted = (signal: AbortSignal | undefined, stepId: string): void => {
  if (signal?.aborted) {
    throw new ApiError(409, `Client đã đóng kết nối cho step ${stepId}`, STEP_NOT_RUNNABLE)
  }
}

// ─── helper ────────────────────────────────────────────────────────

const stripRecord = ({ projectId: _projectId, ...spine }: SpineRecord): Spine => spine

const refresh = async (projectId: string): Promise<{ spine: Spine; spineVersion: number }> => {
  const record = await spineRepository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  return { spine: stripRecord(record), spineVersion: record.spine_version }
}

/**
 * Tin AI của một lượt hỏi trong transcript: lời đáp KÈM câu hỏi (`{reply, questions}` — dạng khung chat vẽ được), để
 * câu hỏi còn trong lịch sử sau khi user đã trả lời. Chỉ lưu chữ của câu, không lưu lựa chọn: tin AI cuối có lựa chọn
 * sẽ bị khung chat hiểu là thẻ hỏi của hỏi đáp tự do. Không có câu nào ⇒ chỉ lời đáp.
 */
export const askTranscript = (reply: string, asked: readonly { question: string; inline?: boolean; options?: readonly unknown[] }[]): string =>
  asked.length === 0
    ? reply
    : JSON.stringify({
        reply,
        // `inline` ở lại để khung chat không liệt kê lại câu đã hỏi trong lời đáp sau khi tải lại
        questions: asked.map((q) => ({ question: q.question, ...(q.inline && !q.options?.length ? { inline: true } : {}) }))
      })

/**
 * Lọc cả `projectId`: session của project khác không bao giờ bị ghi, kể cả khi lời gọi quên kiểm session trước.
 * FLF-400: tin user trùng hệt tin vừa ghi cho cùng bước (hai request chạy giai đoạn / trả lời gửi liền tay) ⇒ không ghi lần hai.
 */
const pushTranscript = async (projectId: string, sessionId: string, stepId: string, role: "user" | "ai", content: string): Promise<void> => {
  const claim = role === "user" ? claimUserMessage(sessionId, stepId, content) : undefined
  if (claim === null) return
  const msg: IChatMessage = { role, content, step: stepId, createdAt: new Date() }
  let ok = false
  try {
    await ChatSession.updateOne({ _id: sessionId, projectId }, { $push: { messages: msg } })
    ok = true
  } finally {
    claim?.release(ok)
  }
}

/**
 * FLF-221 — chat là nút chạy: tin nhắn user gõ để khởi động lượt chạy vào transcript gắn `stepId`, để Intake/Elicit/Draft
 * của step đó thấy nó. Kiểm session TRƯỚC khi ghi (403 `NOT_PIPELINE_SESSION` với session của project khác).
 */
export const recordUserMessage = async (projectId: string, sessionId: string, stepId: string, message: string): Promise<void> => {
  await requirePipelineSession(projectId, sessionId)
  await pushTranscript(projectId, sessionId, stepId, "user", message)
}

/**
 * Tin của AI vào transcript ngoài luồng SSE — dùng cho tin cổng chốt. Thẻ cổng do FE vẽ từ state sống nên chốt
 * xong là mất; không ghi lại thì đọc lịch sử chỉ thấy lượt bấm của user đứng một mình.
 */
export const recordAiMessage = async (projectId: string, sessionId: string, stepId: string, message: string): Promise<void> => {
  await requirePipelineSession(projectId, sessionId)
  await pushTranscript(projectId, sessionId, stepId, "ai", message)
}

/**
 * Có ý tưởng để làm việc chưa — hàm thuần, không dò chữ trong tin nhắn (chip "Mình chưa có ý tưởng" gửi
 * `intent: "no_idea"`). Chưa có ⇒ B-0.1 hỏi gợi mở bằng văn xuôi, không thẻ lựa chọn, không "(Khuyến nghị)".
 */
export const hasIdea = (input: {
  spine: { addendum: readonly unknown[]; project: { vision: string | null } }
  documents: string
  message?: string
  intent?: RunIntent
}): boolean =>
  input.spine.addendum.length > 0 ||
  (input.spine.project.vision ?? "").trim() !== "" ||
  input.documents.trim() !== "" ||
  ((input.message ?? "").trim() !== "" && input.intent !== "no_idea")

/**
 * B-0.2/B-0.3 chỉ chốt một field mà B-0.1 thường đã suy ra. Field đã có giá trị ở lượt đầu ⇒ không gọi model
 * (0 usage), đi thẳng tới cổng/tự duyệt theo chế độ duyệt. Revision/reopen vẫn chạy model như thường.
 */
export const B0_FIELD_STEPS: Readonly<Record<string, "form_factor" | "stakes">> = Object.freeze({ "B-0.2": "form_factor", "B-0.3": "stakes" })

/** Lý do ở gate khi B-0.2/B-0.3 bỏ qua vì field đã có — không phải "AI không soạn được gì". Theo ngôn ngữ trả lời (FLF-260). */
const B0_ALREADY_SET_REASON: Readonly<Record<"form_factor" | "stakes", Readonly<Record<ReplyLanguage, string>>>> = Object.freeze({
  form_factor: {
    vi: "Nền tảng đã rõ từ những gì bạn kể - không cần hỏi lại. Muốn đổi thì nhắn điều cần sửa.",
    en: "The platform is already clear from what you told me - no need to ask again. To change it, just tell me what to fix."
  },
  stakes: {
    vi: "Phần tuân thủ tôi đã ghi theo lựa chọn và ý tưởng của bạn - không cần hỏi lại. Muốn đổi thì nhắn điều cần sửa.",
    en: "I've recorded the compliance part from your choices and your idea - no need to ask again. To change it, just tell me what to fix."
  }
})

/** B-0.2/B-0.3 chỉ chốt một field: hỏi nhiều hơn một câu là hỏi lan sang việc của bước khác. */
const B0_FIELD_MAX_QUESTIONS = 1

const NO_IDEA_USER_MESSAGE = "[no_idea] Mình chưa có ý tưởng cụ thể - gợi ý giúp mình bắt đầu từ đâu."
/** Bản tiếng Anh của câu thay thế trên (FLF-260) — chỉ đi vào prompt; giữ tiền tố `[no_idea]` mà skill elicit-loop dò. */
const NO_IDEA_USER_MESSAGE_EN = "[no_idea] I don't have a concrete idea yet - suggest where I could start."

/** `calls_used`/`regenerate_used` của vòng hiện tại của step. */
const usageCounts = meter.roundCounts

// ─── vòng S-5 theo màn (T18) ───────────────────────────────────────

/**
 * Hai step "sổ sách" của vòng S-5 KHÔNG gọi model dù registry để `deterministic: false`:
 * `S-5.1` chỉ dời con trỏ sang màn kế tiếp, `S-5.5` chỉ là cổng ký duyệt màn (gate đặt `signed_off`).
 * Trả tiền cho model để chọn phần tử đầu hàng đợi là lãng phí; đổi `deterministic` trong
 * `assets/step-registry.json` lại cần PR `contract-change` (đóng băng ở M2) — ghi ở `docs/spec-gaps.md`.
 */
export const LOOP_BOOKKEEPING_TEMPLATES: ReadonlySet<string> = new Set(["S-5.1", "S-5.5"])

/** Phases §6.2: một lượt Draft chỉ ôm tối đa 6 function — nhiều hơn thì model bỏ sót hoặc cắt giữa chừng. */
export const FUNCTION_BATCH_SIZE = 6

/** Step S-5.2 / S-5.4 viết chi tiết từng function ⇒ chia lô; S-5.1/S-5.3/S-5.5 thì không. */
const BATCHED_TEMPLATES: ReadonlySet<string> = new Set(["S-5.2", "S-5.4"])
/**
 * FLF-433 (FLF-413 #7): step cố định đọc MỌI function rồi sinh một dòng cho từng luồng bất thường — S-7.3 Thông báo ứng dụng.
 * ~30 function nhiều luồng bất thường (kèm bản dịch) vượt trần đầu ra cả 3 lượt, kể cả khi lượt thử lại gấp đôi trần ⇒ chia lô
 * theo function như vòng S-5. Lô sau đọc lại `messages` mới nhất để dùng lại mã đã có, không sinh trùng.
 *
 * FLF-470 (FLF-413 #7, phần còn lại): FLF-433 chỉ chia lô S-7.3. S-7.1 Quy tắc nghiệp vụ đọc
 * `functions:id,name,validations` của MỌI function — dự án ~55 function, nhiều validation kind=business,
 * kèm bản dịch thì vượt cả trần thử lại gấp đôi (6144*2 bản dịch + 4096 suy nghĩ = 16384; thử lại không
 * bản dịch gấp đôi = 20480). Đo thật trên log: dự án FLF-441 ~55 function ≈ 17k token đầu ra. Chia lô
 * như S-7.3 nhưng chỉ đưa function CÓ NGUỒN cho bước vào lô (bớt lô, bớt token) — xem `fixedBatchSourceFn`.
 */
const FIXED_BATCHED_TEMPLATES: ReadonlySet<string> = new Set(["S-7.1", "S-7.3"])
/** Cỡ lô gốc của từng step cố định chia lô (trước khi co giãn theo `MAX_FIXED_BATCHES`): mỗi function
 * vài dòng ngắn nên lô lớn hơn vòng S-5. */
export const FIXED_FUNCTION_BATCH_SIZE: Readonly<Record<string, number>> = { "S-7.1": 10, "S-7.3": 10 }
/**
 * FLF-470 "Cần chốt" 1 (đề xuất mặc định đã chọn): trần 8 lượt gọi/step (`CALLS_LIMIT`) không đổi, mỗi lô
 * vẫn giữ một lượt (`:1115-1116` cũ) — chừa 2 lượt cho thử lại/sửa ở cổng. Dự án rất lớn (nhiều function
 * có nguồn) thì TĂNG cỡ lô để số lô không vượt `MAX_FIXED_BATCHES`, không bỏ luật trần. Lô to hơn lại dễ
 * bị cắt hơn — quá khoảng 120 function có nguồn thì vẫn có thể cắt, đo lại khi gặp.
 */
export const MAX_FIXED_BATCHES = 6
/** Step cố định chia lô theo function: lô sau phải đọc lại projection (dữ liệu lô trước vừa ghi). */
export const isFixedBatchedStep = (stepId: string): boolean => FIXED_BATCHED_TEMPLATES.has(getStep(stepId).template_id)

/**
 * Function "có nguồn" cho step cố định chia lô: chỉ đưa vào lô những function thực sự sinh ra nội dung ở
 * bước đó — bớt lô, bớt token so với đưa nguyên projection (FLF-470 Hướng sửa BE #2).
 * S-7.1: có ít nhất một `validations[kind=business]`. S-7.3: có `abnormal[]` khác rỗng.
 */
const fixedBatchSourceFn: Readonly<Record<string, (f: Spine["functions"][number]) => boolean>> = {
  "S-7.1": (f) => (f.validations ?? []).some((v) => v.kind === "business"),
  "S-7.3": (f) => (f.abnormal ?? []).length > 0
}

const isLoopBookkeeping = (stepId: string): boolean => LOOP_BOOKKEEPING_TEMPLATES.has(getStep(stepId).template_id)

/**
 * `S-5.1`: đặt `progress.screen_cursor` sang màn của vòng này và chuyển màn sang `in_progress`. Vòng
 * `@nonscreen` (function không thuộc màn nào) đặt cursor về `null`. Màn đã `signed_off` giữ nguyên — quay
 * lại vòng cũ không hạ cấp nó. Màn `placeholder` thì CÓ chuyển (BUG-03): chạy S-5.1 của nó nghĩa là user
 * vừa mở lại màn bị để trống để mô tả tiếp.
 */
export const loopCursorOps = (spine: Spine, stepId: string): Op[] => {
  const step = getStep(stepId)
  if (step.template_id !== "S-5.1" || step.loop === null) return []

  if (step.loop === NONSCREEN_LOOP) {
    return spine.progress.screen_cursor === null ? [] : [{ op: "set", path: "progress.screen_cursor", value: null }]
  }

  const screen = spine.screens.find((s) => s.id === step.loop)
  if (!screen) return []
  const ops: Op[] = []
  if (spine.progress.screen_cursor !== screen.id) ops.push({ op: "set", path: "progress.screen_cursor", value: screen.id })
  if (screen.detail_status === "pending" || screen.detail_status === "placeholder") {
    ops.push({ op: "set", path: `screens[id=${screen.id}].detail_status`, value: "in_progress" })
  }
  return ops
}

/**
 * BUG-03: vòng S-5 của một màn `placeholder` bị `nextStep` bỏ qua, nên `S-5.1@<màn>` không bao giờ "tới
 * lượt" và panel Tiến độ khoá cứng 5 step của màn. Mở lại vòng là hành động hợp lệ của user: cho phép chạy
 * `S-5.1` của màn placeholder bất cứ lúc nào (các step sau của vòng tự tới lượt sau khi màn `in_progress`).
 */
export const isReopenableLoopStep = (spine: Spine, stepId: string): boolean => {
  const step = getStep(stepId)
  if (step.template_id !== "S-5.1" || step.loop === null || step.loop === NONSCREEN_LOOP) return false
  return spine.screens.some((s) => s.id === step.loop && s.detail_status === "placeholder")
}

/**
 * Step đã accepted nhưng section nó sở hữu đã **cũ** (`stale`/`awaiting_reaccept`): cho chạy lại.
 *
 * Cờ `section_stale_at_baseline` chặn ký baseline và chỉ đường về đúng step này, nhưng step đã accepted
 * thì `/run` trả STEP_NOT_RUNNABLE và cổng chốt đã đóng — user đi tới nơi rồi không làm được gì, chỉ còn
 * nước Waive một cờ đỏ. Làm mới lại nội dung mới là việc đúng, nên nó phải chạy được.
 */
export const isReopenableStaleStep = (spine: Spine, stepId: string, changes: Parameters<typeof computeSectionStates>[1]): boolean =>
  computeSectionStates(spine, changes).some(
    (state) => (state.status === "stale" || state.awaiting_reaccept) && ownerStepOf(state.id, spine) === stepId
  )

/** Màn `pending` đầu tiên của hàng đợi; hết ⇒ null (runner chuyển sang vòng `@nonscreen`). */
export const nextPendingScreen = (spine: Spine): string | null => {
  // P06: màn trong hàng đợi, lấy theo số màn (cùng thứ tự với `loopKeys` / thanh tiến độ), không theo thứ tự model ghi
  const queued = new Set(spine.progress.screen_queue)
  return screenLoopOrder(spine.screens).find((s) => queued.has(s.id) && s.detail_status === "pending")?.id ?? null
}

/** Function thuộc vòng hiện tại: theo màn, hoặc `screen_id === null` với vòng `@nonscreen`. */
const functionsOfLoop = (spine: Spine, loop: string): string[] =>
  spine.functions
    .filter((f) => (loop === NONSCREEN_LOOP ? f.screen_id === null : f.screen_id === loop))
    .sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : 1))
    .map((f) => f.id)

/**
 * Chia function của vòng (hoặc function có nguồn, với step cố định) thành các lô. Step không chia lô
 * (hoặc ít function) trả một lô duy nhất `[]` — nghĩa là "dùng nguyên projection của step, không lọc".
 *
 * FLF-470 #1/#2/#3: step cố định (S-7.1/S-7.3) chỉ lấy function có nguồn cho đúng bước đó
 * (`fixedBatchSourceFn`); cỡ lô co giãn theo số function để giữ số lô ≤ `MAX_FIXED_BATCHES` (trần 8
 * lượt/step không đổi) — lô to hơn cỡ gốc khi dự án lớn, cỡ gốc khi dự án nhỏ.
 */
export const functionBatches = (spine: Spine, stepId: string): string[][] => {
  const step = getStep(stepId)
  const fixed = FIXED_BATCHED_TEMPLATES.has(step.template_id)
  if (!fixed && (!BATCHED_TEMPLATES.has(step.template_id) || step.loop === null)) return [[]]
  const sourceFilter = fixed ? fixedBatchSourceFn[step.template_id] : undefined
  const ids = fixed
    ? [...spine.functions]
        .filter((f) => !sourceFilter || sourceFilter(f))
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((f) => f.id)
    : functionsOfLoop(spine, step.loop as string)
  const baseSize = fixed ? FIXED_FUNCTION_BATCH_SIZE[step.template_id] ?? FUNCTION_BATCH_SIZE : FUNCTION_BATCH_SIZE
  const size = fixed ? Math.max(baseSize, Math.ceil(ids.length / MAX_FIXED_BATCHES)) : baseSize
  if (ids.length <= size) return [[]]

  const batches: string[][] = []
  for (let i = 0; i < ids.length; i += size) batches.push(ids.slice(i, i + size))
  return batches
}

/**
 * Context của một lô: giữ nguyên mọi thứ, chỉ thu hẹp phần `functions*` của projection về đúng lô.
 * Model chỉ thấy function trong lô nên chỉ phát op cho chúng — không cần thêm biến prompt mới
 * (`draft-to-ops.ts` là vùng của T11).
 */
export const batchContext = (ctx: StepContext, functionIds: readonly string[]): StepContext => {
  if (functionIds.length === 0) return ctx
  const keep = new Set(functionIds)
  const projection: Record<string, unknown> = {}
  for (const [selector, value] of Object.entries(ctx.projection)) {
    projection[selector] =
      selector.startsWith("functions") && Array.isArray(value)
        ? value.filter((el) => typeof el === "object" && el !== null && keep.has((el as { id?: string }).id ?? ""))
        : value
  }
  return { ...ctx, projection }
}

// ─── Draft + ghi Spine (dùng chung cho /run và gate regenerate/revision) ──

export interface DraftPhaseResult {
  spineVersion: number
  applied: boolean
  /** Tóm tắt đọc được của lô vừa ghi (WP-5) — gate gom lại thành "Bạn vừa có". */
  summary?: ChangeSummary[]
  /** `notes` model viết cho cổng (FLF-232: tin nhắn cổng 2–4 câu). Lô rỗng vẫn có — lý do step không đổi gì nằm ở đây. */
  notes?: string
  /** FLF-482 (C2): phần lời sửa nằm ngoài các trường bước này được ghi (chỉ lượt `revision`). */
  outOfScope?: string
}

/**
 * Lỗi validate của model → một câu user hiểu được. Không bao giờ hiện mã (`path_not_resolved`,
 * `invariant_3_dead_reference`) ra ngoài; mã chỉ nằm trong phần "Chi tiết" của FE.
 */
export const retryReasonVi = (errors: readonly { rule: string }[]): string => {
  const rules = new Set(errors.map((e) => e.rule))
  if (rules.has("op_schema") || rules.has("schema_invalid")) return "kết quả thiếu trường hoặc sai kiểu dữ liệu"
  if (rules.has("op_out_of_scope")) return "AI định sửa phần ngoài phạm vi bước này"
  if (rules.has("duplicate_id")) return "AI đặt trùng mã của mục đã có"
  if (rules.has("path_not_resolved")) return "AI trỏ vào mục không tồn tại"
  if ([...rules].some((r) => r.startsWith("invariant_"))) return "kết quả vi phạm quy tắc liên kết của tài liệu"
  if (rules.has("path_not_writable")) return "AI định ghi vào phần không thuộc bước này"
  if (rules.has("assumption_path_mismatch")) return "AI sửa điều đang tạm hiểu nhưng chưa sửa đúng chỗ tương ứng"
  return "kết quả chưa hợp lệ"
}

/**
 * Chạy một lượt Draft (draft-to-ops T11) và ghi Spine (op engine T08). F2/F11: kiểm trần + ghi usage
 * `reserved` TRƯỚC khi gọi model, `finalizeCall`/`releaseCall` sau. 409 SPINE_VERSION_CONFLICT ⇒ hoàn
 * usage[] của lượt này (không tiêu trần) rồi ném lại. `emit` có thể là no-op (gate.service không stream).
 * `extra.replyLanguage` (FLF-260): ngôn ngữ trả lời của phiên — `notes` và câu giả định cho user viết bằng nó.
 */
export const runDraftPhase = async (
  projectId: string,
  stepId: string,
  ctx: StepContext,
  spine: Spine,
  userId: string,
  callKind: DraftCallKind,
  emit: Emit,
  deps: StepRunnerDeps,
  extra: { answers?: string; revisionRequest?: string; gateAssumptionIds?: ReadonlySet<string>; statusAssumptionIds?: ReadonlySet<string>; userDecided?: boolean; replyLanguage?: ReplyLanguage } = {}
): Promise<DraftPhaseResult> => {
  assertNotAborted(deps.signal, stepId)
  const currentFirstSeq = spine.steps.find((s) => s.id === stepId)?.first_seq ?? null
  const { calls_used } = await meter.roundCounts(projectId, stepId, currentFirstSeq)
  if (calls_used >= CALLS_LIMIT) throw new ApiError(409, `Bước này đã dùng hết ${CALLS_LIMIT} lượt gọi AI.`, CALL_LIMIT)

  // FLF-265 D16: đọc một lần mỗi lượt (lượt S-5 chia lô gọi hàm này nhiều lần với cùng deps của lượt)
  if (deps.documentLanguage === undefined) deps.documentLanguage = await documentLanguageForTurn(projectId)
  const documentLanguage = deps.documentLanguage

  const reservedId = await meter.reserveCall(projectId, userId, stepId, callKind)
  let draftResult: Awaited<ReturnType<typeof draftOps>>
  try {
    draftResult = await draftOps(projectId, stepId, ctx, {
      userId,
      executor: deps.draftExecutor,
      spine,
      callKind,
      documentLanguage,
      retiredLoader: () => retiredIds(projectId),
      ...(deps.midPhaseRun ? { midPhaseRun: true } : {}),
      // Lượt thử lại phải nói ngay, bằng lời thường — user đang nhìn màn hình chờ (03 Lớp 3)
      onAttempt: ({ attempt, max, previousErrors }) => {
        if (attempt === 1 || previousErrors.length === 0) return
        emit({ type: "draft_retry", step_id: stepId, attempt, max, reason_vi: retryReasonVi(previousErrors) })
      },
      ...extra
    })
  } catch (err) {
    await meter.releaseCall(reservedId)
    await recordDraftRejected(err, { projectId, stepId, callKind })
    throw err
  }

  const usageEntries = draftResult.usage.map((u) => ({
    call_kind: u.call_kind,
    attempt: u.attempt,
    tokens_in: u.tokens_in,
    tokens_out: u.tokens_out,
    cost: u.cost,
    logId: u.logId
  }))

  let usageIds: string[]
  if (usageEntries.length === 0) {
    await meter.releaseCall(reservedId)
    usageIds = []
  } else {
    const [first, ...rest] = usageEntries
    await meter.finalizeCall(reservedId, first)
    const restIds = rest.length > 0 ? await meter.recordUsage(projectId, userId, stepId, rest) : []
    usageIds = [reservedId, ...restIds]
  }

  for (const attempt of draftResult.attempts) emit({ type: "draft", step_id: stepId, attempt: attempt.attempt })

  const notes = {
    ...(draftResult.notes?.trim() ? { notes: draftResult.notes.trim() } : {}),
    ...(draftResult.outOfScope ? { outOfScope: draftResult.outOfScope } : {})
  }
  if (!draftResult.txn) return { spineVersion: spine.spine_version, applied: false, ...notes }

  try {
    const applied = await applyTransaction(projectId, draftResult.txn)
    // Spine đã ghi ⇒ lưu bản ngôn ngữ tài liệu model trả kèm (lỗi chỉ log, không làm hỏng lượt ghi)
    await captureForTurn(projectId, documentLanguage, draftResult.txn.ops, draftResult.localized)
    // FLF-292: nguồn tài liệu của phần tử vừa viết — kiểm trên Spine sau lô; lỗi chỉ log
    await captureSources(projectId, stepId, stripRecord(applied.spine), draftResult.sources)
    const summary = summarizeChanges(applied.changes, stripRecord(applied.spine))
    emit({
      type: "ops_applied",
      step_id: stepId,
      txn: applied.txn ?? randomUUID(),
      spine_version: applied.spine_version,
      changes: applied.changes.map((c) => ({ op: c.op, path: c.path, before: c.before, value: c.value, reason: c.reason })),
      summary
    })
    return { spineVersion: applied.spine_version, applied: true, summary, ...notes }
  } catch (err) {
    if (err instanceof ApiError && err.code === spineRepository.SPINE_VERSION_CONFLICT) {
      // 409 hai tab: model đã trả lời (credit đã deduct ở ví) nhưng Spine không ghi được — hoàn usage[]
      // (không tính vào trần) và hoàn credit về ví.
      await meter.refundUsage(usageIds)
    }
    throw err
  }
}

/** Kết quả gộp của mọi lô — khớp phần dùng được từ `DraftPhaseResult` của từng lô. */
export interface BatchedDraftResult {
  spineVersion: number
  /** Có lô nào ghi được op không (L11b: gate báo "AI không soạn được gì" khi không). */
  wroteOps: boolean
  summary: ChangeSummary[]
  notes?: string
}

/**
 * Chạy `functionBatches(spine, stepId)` lô theo lô qua `runOne` (gọi `runDraftPhase`), gộp kết quả.
 * Dùng chung cho vòng lặp lô của `/run` (T18 — S-5.2/S-5.4, S-7.1, S-7.3) và `regenerate` ở cổng
 * (FLF-470 #6: trước chỉ `/run` chia lô, `gate.service` gọi `runDraftPhase` một lượt nên S-7.1/S-7.3 của
 * dự án lớn vẫn bị cắt token khi "Soạn lại"). Step không chia lô thì `functionBatches` trả `[[]]`, vòng
 * chạy đúng một lần với `ctx`/`spine` ban đầu — hệt gọi `runDraftPhase` trực tiếp.
 *
 * Mỗi lô đọc lại Spine mới nhất trước khi chạy (lô trước vừa ghi); lô sau của step cố định
 * (`isFixedBatchedStep`) còn dựng lại `ctx` từ Spine mới (đọc lại `messages`/`business_rules` lô trước
 * ghi — `:2053` cũ). `runOne` nhận `ctx`/`spine` của đúng lô đó và tự quyết định cách gọi `runDraftPhase`
 * (tracker, callKind, extra…) — hàm này chỉ lo phần chia lô và gộp kết quả.
 */
export const runBatchedDraft = async (
  projectId: string,
  stepId: string,
  ctx: StepContext,
  spine: Spine,
  sessionId: string | null | undefined,
  runOne: (batchCtx: StepContext, batchSpine: Spine, batchInfo?: { i: number; n: number }) => Promise<DraftPhaseResult>
): Promise<BatchedDraftResult> => {
  const batches = functionBatches(spine, stepId)
  let spineVersion = spine.spine_version
  let wroteOps = false
  const summary: ChangeSummary[] = []
  let notes: string | undefined
  for (const [index, batch] of batches.entries()) {
    const current = await refresh(projectId)
    spine = current.spine
    spineVersion = current.spineVersion
    const batchInfo = batches.length > 1 ? { i: index + 1, n: batches.length } : undefined
    const baseCtx = index > 0 && isFixedBatchedStep(stepId) ? await buildStepContext(projectId, stepId, { sessionId: sessionId ?? null }) : ctx
    const draftPhase = await runOne(batchContext(baseCtx, batch), spine, batchInfo)
    spineVersion = draftPhase.spineVersion
    if (draftPhase.applied) wroteOps = true
    summary.push(...(draftPhase.summary ?? []))
    if (draftPhase.notes) notes = draftPhase.notes
  }
  return { spineVersion, wroteOps, summary, ...(notes ? { notes } : {}) }
}

/**
 * Mục step này nuôi mà CHẠY XONG VẪN TRỐNG — tính bằng đúng hàm mà luật `section_empty` soi (`sectionHasData`),
 * nên cái gate nói ra luôn khớp với cờ đỏ hiện trên cột kế hoạch. Mục ngoài bảng ⇒ `sectionHasData` trả `null`
 * (không soi được) và không vào danh sách.
 */
export const emptyFedSections = (spine: Spine, stepId: string): { section_id: string; title: string }[] =>
  sectionsFedBy(spine, stepId)
    .filter((id) => sectionHasData(spine, id) === false)
    .map((id) => ({ section_id: id, title: FIXED_SECTIONS.find((s) => s.id === id)?.title_en ?? id }))

/** Render mọi diagram của step (nếu có) + Review (deterministic check). */
/** Trần hình tự vẽ lại cuối một step — một step sửa nhiều thứ không được biến thành lượt render cả bộ. */
export const MAX_AUTO_RERENDER = 4

/**
 * Câu gửi cho FE ở sự kiện `render` khi vẽ hỏng (FLF-247). `diagrams[].error` trong Spine giữ nguyên text PlantUML
 * để debug / cờ `render_error` — chỉ cái đi ra client được làm sạch.
 */
export const DIAGRAM_RENDER_ERROR_MESSAGE = "Chưa vẽ được sơ đồ này."

/**
 * FLF-489: id mockup màn hình đang lạc hậu TÍNH TỪ LÚC NÀY. Gọi trước khi soạn (step chạy chính và cổng revision / regenerate)
 * để `runRenderReviewPhase` biết mockup nào lạc hậu từ trước, không vẽ hộ.
 */
export const mockupIdsStaleNow = async (projectId: string, spine: Spine): Promise<Set<string>> =>
  new Set(
    staleRenderedDiagrams(spine, await loadRenderContext(projectId))
      .filter((d) => d.kind === "screen_layout")
      .map((d) => d.id)
  )

export interface RenderReviewOptions {
  /** Số cờ mở TRƯỚC khi chạy step — để gate nói "cờ đỏ 3 → 2 (−1)" thay vì chỉ một con số. */
  flagsBefore?: { red: number; yellow: number }
  /** Id giả định đã có trước step — phần còn lại là giả định MỚI, phải hiện ở gate (BUG-13). */
  knownAssumptionIds?: ReadonlySet<string>
  /**
   * Step này có ghi nội dung không. Chỉ khi CÓ mới vẽ lại các hình đã lạc hậu (BUG-17): một step chỉ đọc
   * mà tự đi vẽ lại hình của step khác thì vừa tốn thời gian, vừa biến lỗi render (vd PlantUML chết) thành
   * lỗi của step vô can.
   */
  rerenderStale?: boolean
  /**
   * FLF-431 (luồng C #11): vẽ lại các hình đang `render_error` (vẽ hỏng lúc server vẽ sơ đồ tắt). Chỉ bật ở S-9.1 — lượt
   * quét đầu của Kiểm & chốt — để cờ đỏ `render_error` của lỗi môi trường đã qua không chặn ký mà người dùng phải tự đi tìm
   * nút vẽ lại. Vẽ vẫn hỏng thì cờ ở lại như cũ (lỗi thật lộ ra).
   */
  retryRenderErrors?: boolean
  /**
   * FLF-489 (P07 #2): id mockup màn hình đã lạc hậu TRƯỚC khi step chạy. Vẽ lại mockup có thể gọi AI, nên step không liên
   * quan không vẽ hộ chúng: cờ `diagram_stale` và nút "Vẽ lại" ở lại để người dùng tự quyết.
   */
  mockupsStaleAtStart?: ReadonlySet<string>
}

/**
 * Đích vẽ lại tự động từ các hình đang lạc hậu (BUG-17): bỏ kind step đã vẽ, bỏ mockup lạc hậu từ trước step (FLF-489),
 * gộp đích trùng. Hàm thuần.
 */
export const autoRerenderTargets = (
  staleNow: readonly Diagram[],
  staleAtStart: ReadonlySet<string>,
  alreadyRendered: ReadonlySet<string>
): RenderTarget[] => {
  const targets: RenderTarget[] = []
  for (const diagram of staleNow) {
    if (alreadyRendered.has(diagram.kind)) continue
    if (diagram.kind === "screen_layout" && staleAtStart.has(diagram.id)) continue
    const target = targetOfDiagram(diagram)
    const key = `${target.kind}:${target.owner_id ?? ""}`
    if (targets.some((x) => `${x.kind}:${x.owner_id ?? ""}` === key)) continue
    targets.push(target)
  }
  return targets
}

/** FLF-431: trần số hình đang lỗi vẽ lại ở S-9.1 (mỗi hình một lượt vẽ, không gọi model trừ bố cục màn). */
export const MAX_ERROR_RERENDER = 30

export interface RenderReviewResult {
  spineVersion: number
  red_open: number
  yellow_open: number
  red_delta: number
  yellow_delta: number
  new_assumptions: { id: string; text: string; text_vi?: string }[]
}

export const runRenderReviewPhase = async (
  projectId: string,
  stepId: string,
  renders: readonly RenderTarget["kind"][],
  loop: string | null,
  userId: string,
  emit: Emit,
  deps: StepRunnerDeps,
  options: RenderReviewOptions = {}
): Promise<RenderReviewResult> => {
  let spineVersion = (await refresh(projectId)).spineVersion

  // Screens Flow tách theo actor dựa vào quyền (S-4.3) và use case ↔ function (S-4.4/S-5), có SAU lúc S-4.2 vẽ:
  // hình đã có mà cũ thì vẽ lại ngay ở step làm nó cũ, không chờ người dùng bấm render tay.
  // Cùng điều kiện cờ `diagram_stale`: hash chưa từng tính ("TBD", fixture) không tính là cũ.
  const flowStale = (spine: Spine): boolean =>
    spine.diagrams.some(
      (d) => d.kind === "screen_flow" && !UNHASHED_SOURCE_HASHES.has(d.source_hash) && d.source_hash !== renderedDiagramHash(spine, d)
    )
  const followUps: RenderTarget["kind"][] =
    !renders.includes("screen_flow") && flowStale((await refresh(projectId)).spine) ? ["screen_flow"] : []
  const allRenders = [...renders, ...followUps]

  if (allRenders.length > 0) {
    const targets: RenderTarget[] = allRenders.map((kind) => ({ kind, owner_id: kind === "screen_layout" ? loop : null }))
    const result = await renderDiagrams(projectId, targets, {
      by: userId,
      step_id: stepId,
      deps: layoutRenderDeps(deps.renderDeps)
    })
    spineVersion = result.spine_version
    for (const id of result.rendered) {
      const diagram = result.diagrams.find((d) => d.id === id)
      emit({
        type: "render",
        step_id: stepId,
        diagram_id: id,
        render_status: diagram?.render_status ?? "error",
        ...(diagram?.error ? { error: DIAGRAM_RENDER_ERROR_MESSAGE } : {})
      })
    }
  }

  // FLF-431 (luồng C #11): hình đang `render_error` (vẽ hỏng lúc server vẽ tắt) ⇒ thử vẽ lại một lượt ở S-9.1
  if (options.retryRenderErrors) {
    const { spine: current } = await refresh(projectId)
    const errored: RenderTarget[] = []
    for (const diagram of current.diagrams.filter((d) => d.render_status === "error")) {
      const target = targetOfDiagram(diagram)
      if (!errored.some((t) => t.kind === target.kind && (t.owner_id ?? "") === (target.owner_id ?? ""))) errored.push(target)
    }
    if (errored.length > 0) {
      const result = await renderDiagrams(projectId, errored.slice(0, MAX_ERROR_RERENDER), { by: userId, step_id: stepId, deps: layoutRenderDeps(deps.renderDeps) })
      spineVersion = result.spine_version
      for (const id of result.rendered) {
        const diagram = result.diagrams.find((d) => d.id === id)
        emit({ type: "render", step_id: stepId, diagram_id: id, render_status: diagram?.render_status ?? "error", ...(diagram?.error ? { error: DIAGRAM_RENDER_ERROR_MESSAGE } : {}) })
      }
    }
  }

  // BUG-17: step này sửa dữ liệu nguồn của một hình đã vẽ ở step trước (vd S-5.4 sửa sau khi S-5.3 vẽ)
  // ⇒ vẽ lại ngay cuối step, thay vì để lại một cờ đỏ `diagram_stale` mà UI không có nút nào để gỡ.
  const { spine: spineAfterDraft } = await refresh(projectId)
  const alreadyRendered = new Set(renders)
  const staleTargets = autoRerenderTargets(
    options.rerenderStale ? staleRenderedDiagrams(spineAfterDraft, await loadRenderContext(projectId)) : [],
    options.mockupsStaleAtStart ?? new Set(),
    alreadyRendered
  )
  if (staleTargets.length > 0) {
    const before = new Map(spineAfterDraft.diagrams.map((d) => [d.id, d]))
    const result = await renderDiagrams(projectId, staleTargets.slice(0, MAX_AUTO_RERENDER), { by: userId, step_id: stepId, deps: layoutRenderDeps(deps.renderDeps) })
    spineVersion = result.spine_version

    // Vẽ lại tự động mà hỏng (PlantUML chết, cú pháp lạ) thì KHÔNG để lại `render_error` — đó là cờ đỏ
    // không waive được, và nó sẽ chặn baseline vì một việc user không hề yêu cầu. Trả hình về bản cũ:
    // cờ `diagram_stale` (waive được) ở lại, kèm nút "Vẽ lại" để user tự quyết.
    // Chỉ trả về khi bản cũ là CÙNG hình: cách chia hình đổi (vd use case theo actor → theo feature) thì cùng id đã là
    // phần khác — trả bản cũ là in hình của nhóm khác vào chỗ này. Khi đó giữ `render_error` để lỗi lộ ra.
    const broken = result.diagrams.filter((d) => {
      const previous = before.get(d.id)
      return d.render_status === "error" && previous?.render_status === "ok" && sameDiagramSubject(previous, d)
    })
    if (broken.length > 0) {
      const restored = await applyTransaction(projectId, {
        base_version: spineVersion,
        ops: broken.map((d) => ({ op: "set" as const, path: `diagrams[id=${d.id}]`, value: before.get(d.id) })),
        by: userId,
        step_id: stepId,
        reason: "step-runner: vẽ lại tự động thất bại, giữ hình cũ"
      })
      spineVersion = restored.spine_version
    }

    const brokenIds = new Set(broken.map((d) => d.id))
    for (const id of result.rendered) {
      if (brokenIds.has(id)) continue
      const diagram = result.diagrams.find((d) => d.id === id)
      emit({
        type: "render",
        step_id: stepId,
        diagram_id: id,
        render_status: diagram?.render_status ?? "error",
        ...(diagram?.error ? { error: DIAGRAM_RENDER_ERROR_MESSAGE } : {})
      })
    }
  }

  // Đang ở S-9 thì phải quét cả luật baseline: chạy lại một bước để làm mới section cũ mà cờ
  // `section_stale_at_baseline` không được đánh giá lại thì nó nằm đó mãi, dù nội dung đã mới.
  const { spine: spineBeforeCheck } = await refresh(projectId)
  const flagsResult = await flagsService.recompute(projectId, { by: userId, atBaseline: nextStepOf(spineBeforeCheck)?.phase === S9_PHASE })
  spineVersion = flagsResult.checked_at_version
  const redOpen = flagsResult.flags.filter((f) => f.level === "red" && f.resolved_at === null).length
  const yellowOpen = flagsResult.flags.filter((f) => f.level === "yellow" && f.resolved_at === null).length
  const { spine: spineAfterCheck } = await refresh(projectId)
  const newAssumptions = spineAfterCheck.assumptions
    .filter((a) => !options.knownAssumptionIds?.has(a.id))
    // FLF-221: `text_vi` = câu bằng ngôn ngữ user — FE hiện nó, rơi về `text` (EN) với dữ liệu cũ
    .map((a) => ({ id: a.id, text: a.statement, ...(a.statement_vi ? { text_vi: a.statement_vi } : {}) }))
  emit({
    type: "flags",
    step_id: stepId,
    red_open: redOpen,
    yellow_open: yellowOpen,
    ...(options.flagsBefore ? { red_delta: redOpen - options.flagsBefore.red, yellow_delta: yellowOpen - options.flagsBefore.yellow } : {}),
    ...(options.knownAssumptionIds ? { new_assumptions: newAssumptions } : {})
  })

  return {
    spineVersion,
    red_open: redOpen,
    yellow_open: yellowOpen,
    red_delta: redOpen - (options.flagsBefore?.red ?? redOpen),
    yellow_delta: yellowOpen - (options.flagsBefore?.yellow ?? yellowOpen),
    new_assumptions: newAssumptions
  }
}

/** Ghi lại `steps[id].first_seq/last_seq` theo dải change thực tế đã ghi kể từ `startSeq`. */
export const trackSeqRange = async (
  projectId: string,
  spineVersion: number,
  stepId: string,
  userId: string,
  startSeq: number,
  existing: Pick<StepState, "first_seq" | "last_seq"> | undefined
): Promise<number> => {
  const changes = (await spineRepository.listChanges(projectId, { fromSeq: startSeq })).filter((c) => c.step_id === stepId)
  if (changes.length === 0) return spineVersion

  const minSeq = Math.min(...changes.map((c) => c.seq))
  const maxSeq = Math.max(...changes.map((c) => c.seq))
  const firstSeq = existing?.first_seq ?? minSeq
  const lastSeq = existing?.last_seq !== null && existing?.last_seq !== undefined ? Math.max(existing.last_seq, maxSeq) : maxSeq
  if (firstSeq === existing?.first_seq && lastSeq === existing?.last_seq) return spineVersion

  const ops: Op[] = [
    { op: "set", path: `steps[id=${stepId}].first_seq`, value: firstSeq },
    { op: "set", path: `steps[id=${stepId}].last_seq`, value: lastSeq }
  ]
  const result = await applyTransaction(projectId, { base_version: spineVersion, ops, by: userId, step_id: stepId, reason: "step-runner: cập nhật dải seq" })
  return result.spine_version
}

// ─── guard clauses ─────────────────────────────────────────────────

/** F15: session không tồn tại/không thuộc project là cùng một lớp lỗi với "không phải session pipeline"
 *  (client không được suy ra Spine có tồn tại hay không từ mã lỗi) — cả hai đều 403 NOT_PIPELINE_SESSION. */
export const requirePipelineSession = async (projectId: string, sessionId: string): Promise<void> => {
  const session = await ChatSession.findById(sessionId)
  if (!session || String(session.projectId) !== String(projectId) || !session.is_pipeline) {
    throw new ApiError(403, "Phiên trò chuyện này chỉ dùng để hỏi đáp, không chạy được các bước soạn tài liệu.", NOT_PIPELINE_SESSION)
  }
}

// ─── điểm vào công khai ─────────────────────────────────────────────

/**
 * Chạy một step trọn vẹn: Intake → Elicit → Draft → Render → Review → phát `gate_ready`.
 *
 * `deps` tuỳ chọn — mặc định gọi model thật qua `executeAiAction` (T04 lo reserve/deduct/release credit ở
 * ví). Test/T14 truyền `deps.draftExecutor`/`deps.elicitExecutor` để cắm provider giả lập mà không cần
 * HTTP hay mock module — đây là "cách chạy step không cần HTTP" công khai cho T14/T16.
 */
export const runStep = async (
  projectId: string,
  stepId: string,
  sessionId: string,
  userId: string,
  emitRaw: Emit,
  deps: Partial<StepRunnerDeps> = {}
): Promise<void> => {
  // WP-4: khoá nằm ở Mongo, có TTL + heartbeat. Lượt cũ mất SSE ⇒ khoá tự hết hạn, không còn cảnh chờ 20 phút.
  const run = deps.resumeAnswers?.run ?? (await acquireRun(projectId, stepId, { sessionId, by: userId, stage: "intake", detail_vi: STAGE_LABELS.intake }))
  if (deps.abort) registerAbort(run.run_id, deps.abort)
  const tracker = createTracker(projectId, stepId, run.run_id, emitRaw)
  const emit = tracker.emit
  let outcome: "gate" | "auto" | "interrupted" | "detached" = "interrupted"
  let lastError: { code: string; message: string } | null = null

  try {
    const d: StepRunnerDeps = { ...defaultStepRunnerDeps(deps.signal), ...deps }

    await requirePipelineSession(projectId, sessionId)
    const stepDef = getStep(stepId) // 404 STEP_NOT_FOUND nếu id sai
    const spec = getStepSpec(stepId)
    const needsDraft = spec.skill !== null && !stepDef.deterministic && !isLoopBookkeeping(stepId)

    let { spine, spineVersion } = await refresh(projectId)
    // FLF-466 P08: chưa xác nhận credit (sau Approve Brief / chốt màn / thêm màn) ⇒ 409 CREDIT_ACK_REQUIRED, tiến độ giữ nguyên
    await enforceCreditAck(projectId, spine, stepId, userId)
    ;({ spine, spineVersion } = await refresh(projectId))
    let existingStep = spine.steps.find((s) => s.id === stepId)
    /** Bước đã từng accepted và đang được mở lại (B7 reopen) — kèm tin chat thì soạn như gate revision, không dựng lại từ đầu. */
    let reopenedAccepted = false

    if (existingStep?.status === "skipped") {
      throw new ApiError(409, `Step ${stepId} không áp dụng cho template của dự án - bật lại ở kế hoạch step trước khi chạy`, STEP_NOT_RUNNABLE)
    }
    // BUG-03: S-5.1 của màn placeholder chạy lại được ngay (kể cả đã accepted bằng accept_as_is "để sau") —
    // đó chính là cách user mở lại một màn đã bị bỏ qua.
    const reopenLoop =
      isReopenableLoopStep(spine, stepId) ||
      (existingStep?.status === "accepted" && isReopenableStaleStep(spine, stepId, await spineRepository.listChanges(projectId)))
    if (existingStep?.status === "accepted" && !reopenLoop) {
      if (!d.reopen) {
        throw new ApiError(409, `Step ${stepId} đã accepted - chạy lại phải mở lại bước (reopen) hoặc gate revision/regenerate (B7)`, STEP_NOT_RUNNABLE)
      }
      // Mở lại đúng như gate revision/regenerate: vòng mới, bỏ mốc seq và thời điểm chốt cũ (B7/F1)
      const reopened = await applyTransaction(projectId, {
        base_version: spineVersion,
        ops: [
          { op: "set", path: `steps[id=${stepId}].status`, value: "revision_requested" },
          { op: "set", path: `steps[id=${stepId}].first_seq`, value: null },
          { op: "set", path: `steps[id=${stepId}].last_seq`, value: null },
          { op: "set", path: `steps[id=${stepId}].accepted_at`, value: null }
        ],
        by: userId,
        step_id: stepId,
        reason: "run: mở lại step đã accepted (B7)"
      })
      spine = reopened.spine
      spineVersion = reopened.spine_version
      existingStep = spine.steps.find((s) => s.id === stepId)
      reopenedAccepted = true
    } else if (existingStep && existingStep.status !== "accepted") {
      // Lượt mở lại trước chết giữa chừng (bước còn in_progress/revision_requested/pending): nội dung của lần chốt cũ
      // vẫn nằm trong Spine, nên chạy tiếp kèm tin chat vẫn là sửa, không phải dựng lại.
      reopenedAccepted = wasAcceptedBefore(await spineRepository.listChanges(projectId), stepId)
    }
    if (!existingStep && !reopenLoop) {
      const next = nextStepOf(spine)
      if (!next || next.id !== stepId) throw new ApiError(409, `Step ${stepId} chưa tới lượt chạy`, STEP_NOT_RUNNABLE)
    }

    if (needsDraft) {
      const { calls_used } = await usageCounts(projectId, stepId, existingStep?.first_seq ?? null)
      if (calls_used >= CALLS_LIMIT) {
        // P08 (BarberGo #9): tin user mở lượt vẫn vào transcript — không bị nuốt; FE chuyển nó sang "Sửa tài liệu"
        const limited = d.message?.trim()
        if (limited && !d.messageRecorded) await pushTranscript(projectId, sessionId, stepId, "user", limited)
        throw new ApiError(409, `Bước này đã dùng hết ${CALLS_LIMIT} lượt gọi AI.`, CALL_LIMIT)
      }
    }

    // FLF-221: tin chat khởi động lượt chạy — ghi sau khi session đã được kiểm và step chạy được, trước Intake để
    // transcript của step (nạp một lần ở buildStepContext) có nó. Không tự tạo addendum từ đây: Draft bóc tách.
    const userMessage = d.message?.trim() ? d.message.trim() : undefined
    if (userMessage && !d.messageRecorded) await pushTranscript(projectId, sessionId, stepId, "user", userMessage)
    // FLF-260: ngôn ngữ trả lời của lượt — đoán trên tin user gõ để mở lượt (`no_idea`: tin FE gửi kèm chip, không phải câu thay
    // thế trong prompt), tin rõ ngôn ngữ thì thành ngôn ngữ phiên. Không có tin (chạy tiếp, `/answer`) ⇒ ngôn ngữ phiên ⇒ tài
    // khoản ⇒ tiếng Việt. Tin `runPhase` đã ghi thì nó cũng đã đoán: đoán lại sẽ đè ngôn ngữ user vừa đổi ở lượt phỏng vấn.
    // Lượt `reopen` (nút chạy lại bước đã cũ) mang câu FE tự viết theo ngôn ngữ giao diện — vẫn vào transcript và
    // revisionRequest, nhưng không quyết định ngôn ngữ trả lời.
    const typedMessage = d.messageRecorded || d.reopen ? undefined : userMessage
    let replyLanguage = d.replyLanguage ?? (await replyLanguageForSessionId({ projectId, sessionId, userId, message: typedMessage }))

    // B-0.2/B-0.3: field đã có sau B-0.1 ⇒ lượt đầu không gọi model. Xét theo giá trị Spine, không theo emptyFields
    // (`pick` bỏ key thiếu nên emptyFields có thể rỗng sai).
    const b0Field = B0_FIELD_STEPS[stepDef.template_id]
    const firstRound = !existingStep || existingStep.status === "pending"
    const fieldValue = b0Field === undefined ? undefined : spine.project[b0Field]
    // `form_factor` là mảng (rỗng = chưa chốt), `stakes` là chuỗi hoặc null
    const fieldAlreadySet = b0Field !== undefined && firstRound && fieldValue !== null && fieldValue !== undefined && !(Array.isArray(fieldValue) && fieldValue.length === 0)

    // ─── init: cập nhật progress cursor + đặt step in_progress (B7: reset vòng khi reopen sau accepted) ──
    const phaseChanged = spine.progress.current_phase !== stepDef.phase
    const reopenedAfterAccept =
      (existingStep?.status === "revision_requested" && existingStep.accepted_at !== null) || (existingStep?.status === "accepted" && reopenLoop)

    const initOps: Op[] = []
    if (phaseChanged) initOps.push({ op: "set", path: "progress.current_phase", value: stepDef.phase }, { op: "set", path: "progress.elicit_turns_this_phase", value: 0 })
    if (spine.progress.current_step !== stepId) initOps.push({ op: "set", path: "progress.current_step", value: stepId })

    if (!existingStep) {
      initOps.push({ op: "add", path: "steps[]", value: { id: stepId, status: "in_progress", first_seq: null, last_seq: null, accepted_at: null } })
    } else if (existingStep.status !== "in_progress") {
      initOps.push({ op: "set", path: `steps[id=${stepId}].status`, value: "in_progress" })
      if (reopenedAfterAccept) {
        initOps.push(
          { op: "set", path: `steps[id=${stepId}].first_seq`, value: null },
          { op: "set", path: `steps[id=${stepId}].last_seq`, value: null },
          { op: "set", path: `steps[id=${stepId}].accepted_at`, value: null }
        )
      }
    }

    if (initOps.length > 0) {
      const applied = await applyTransaction(projectId, { base_version: spineVersion, ops: initOps, by: userId, step_id: stepId, reason: "step-runner: init step" })
      spineVersion = applied.spine_version
      ;({ spine, spineVersion } = await refresh(projectId))
    }

    // T18 — S-5.1: dời con trỏ vòng lặp sang màn của vòng này. Ghi TRƯỚC `startSeq` như init ops: đây là
    // sổ sách của vòng, không phải nội dung do step sinh ra (resume revert dải nội dung không được xoá nó).
    const cursorOps = loopCursorOps(spine, stepId)
    if (cursorOps.length > 0) {
      const applied = await applyTransaction(projectId, { base_version: spineVersion, ops: cursorOps, by: userId, step_id: stepId, reason: "step-runner: con trỏ vòng S-5" })
      spineVersion = applied.spine_version
    }
    // startSeq CHỈ tính từ sau init ops: seq đánh dấu status=in_progress không phải nội dung của step, không
    // thuộc dải first_seq/last_seq — nếu không, resume revert dải sẽ xoá luôn phần tử `steps[]` (revert của
    // "add") rồi việc set lại status=pending bên dưới sẽ path_not_resolved.
    const startSeq = await spineRepository.nextSeq(projectId)
    ;({ spine, spineVersion } = await refresh(projectId))
    const stepStateForRound: Pick<StepState, "first_seq" | "last_seq"> | undefined = reopenedAfterAccept ? { first_seq: null, last_seq: null } : existingStep

    const ctx = await buildStepContext(projectId, stepId, { sessionId })
    // FLF-221: `intake` ở MỌI step (trước chỉ khi đổi phase) — dòng "Đọc N mục dữ liệu" của nhật ký hoạt động
    emit({ type: "intake", step_id: stepId, phase: stepDef.phase, empty_fields: ctx.emptyFields })
    tracker.stage("intake", { detail_vi: `Đọc dữ liệu cho bước ${stepId}` })

    // Mục tài liệu bước này sở hữu, để khung đọc quét đúng chỗ AI đang soạn. Lỗi ở đây không được làm hỏng lượt chạy.
    const templateLayout = await loadTemplateLayout(projectId).catch(() => [])
    const ownedSections = (): string[] => {
      try {
        return sectionsOfStep(stepId, spine, templateLayout)
      } catch {
        return []
      }
    }

    // Mốc để gate nói được "cờ đỏ 3 → 2" và "3 giả định mới" (WP-5, BUG-13)
    const flagsBefore = {
      red: spine.flags.filter((f) => f.level === "red" && f.resolved_at === null).length,
      yellow: spine.flags.filter((f) => f.level === "yellow" && f.resolved_at === null).length
    }
    const knownAssumptionIds = new Set(spine.assumptions.map((a) => a.id))
    // FLF-489: mockup đã lạc hậu từ trước bước này thì bước không vẽ hộ (vẽ mockup có thể gọi AI, tốn credit ngoài ý người dùng)
    const mockupsStaleAtStart = await mockupIdsStaleNow(projectId, spine)
    const progressBefore = buildProgressReport(spine, await spineRepository.listChanges(projectId)).readiness.accepted_pct
    const stepSummary: ChangeSummary[] = []
    /** Lượt chạy này có ghi được op nào không — dùng để báo "AI không soạn được gì" ở gate (L11b). */
    let wroteOps = false
    /** `notes` của lượt Draft cuối — thành tin nhắn cổng (`message_vi`). */
    let gateNotes: string | undefined

    /**
     * Câu trả lời đưa vào lượt soạn. Ngoài transcript của chính bước, LUÔN kèm sổ quyết định: khi câu hỏi
     * được hỏi gộp ở đầu giai đoạn (R3), transcript của bước này rỗng — không kèm sổ thì model soạn mà
     * không biết user đã trả lời gì, và bước ghi ra 0 op.
     */
    const ledger = ledgerForPrompt(spine)
    const ledgerText = ledger.length === 0 ? "" : ["Đã chốt với user:", ...ledger.map((d) => `- ${d.topic_key}: ${d.answer}`)].join("\n")
    /** User đã trả lời (thẻ) hoặc nhắn chat trong lượt của step này — điều kiện để B-2.1 được đổi status giả định. */
    let userDecided = userMessage !== undefined || (d.resumeAnswers !== undefined && (d.resumeAnswers.answers.length > 0 || d.resumeAnswers.message !== undefined))
    let answersText = d.resumeAnswers?.base_answers_text ?? [ledgerText, ctx.transcriptTail].filter((part) => part.trim() !== "").join("\n")

    /**
     * Phần "sau khi có câu trả lời" của Elicit — dùng chung cho lượt đang nghe và lượt chạy tiếp qua `/answer`
     * (FLF-222), để hai đường không lệch nhau.
     */
    const markReceived = async (count: number, detail: string): Promise<void> => {
      // Phản hồi ngay khi nhận trả lời — trước đây status đứng yên tới 2 phút (BUG-32)
      const answerReceived: StepEvent = { type: "answer_received", step_id: stepId, count }
      await tracker.save({ status: "running", stage: "ask", questions: null, pending_answer: null, detail_vi: detail, appendEvent: { ...answerReceived, at: new Date().toISOString() } })
      emitRaw(answerReceived)
    }

    /**
     * Ghi câu trả lời: vào lượt soạn (kèm câu hỏi), transcript (câu trả lời trên thẻ — tin chat đã ghi riêng), và sổ quyết
     * định. `settledIds`: câu chốt qua chat, được ghi sổ riêng từng câu (FLF-221).
     */
    const recordAnswers = async (
      asked: PendingAnswerState["asked"],
      answers: readonly AnswerInput[],
      options: { transcript?: readonly AnswerInput[]; settledIds?: ReadonlySet<string>; corrections?: readonly AnsweredTopic[] } = {}
    ): Promise<void> => {
      // Lượt soạn phải thấy câu hỏi, không chỉ "Q2: …" — câu mở không vào sổ thì đây là nơi duy nhất nó xuất hiện
      const questionOf = (id: string): string => asked[indexOfQuestion(asked, id)]?.question ?? id
      const answersJoined = answers.map((a) => `${questionOf(a.question_id)} → ${answerText(a.answer)}`).join("\n")
      // Một tin cho cả lượt thẻ, mỗi đáp án một dòng — câu hỏi đã nằm ở tin AI ngay trên (`askTranscript`), bong bóng
      // user chỉ chứa điều user chọn; lượt soạn vẫn thấy cặp câu hỏi → đáp án qua `answersText`
      // FLF-529: có câu bỏ qua ⇒ đánh số theo vị trí câu trong tin hỏi (`n. đáp án`) để khung chat ghép đúng câu hỏi - đáp án
      const batch = currentBatch(asked).now
      const texts = (options.transcript ?? answers)
        .map((a) => ({ pos: batch.indexOf(asked[indexOfQuestion(asked, a.question_id)]), text: answerText(a.answer) }))
        .filter((x) => x.text !== "")
      const numbered = batch.length > 1 && texts.every((x) => x.pos >= 0) && (texts.length !== batch.length || texts.some((x, i) => x.pos !== i))
      const picked = texts.map((x) => (numbered ? `${x.pos + 1}. ${x.text}` : x.text))
      if (picked.length > 0) await pushTranscript(projectId, sessionId, stepId, "user", picked.join("\n"))
      answersText = `${answersText}\n${answersJoined}`.trim()

      // R4: ghi câu trả lời vào sổ quyết định để không step nào hỏi lại chủ đề này nữa. Chờ user có thể mất
      // vài phút, trong lúc đó Spine đổi ở nơi khác (đổi chế độ duyệt, sửa qua chat, tab khác) — ghi bằng
      // version cũ là 409 SPINE_VERSION_CONFLICT và cả bước chết sau khi user đã trả lời. Đọc lại trước khi ghi.
      ;({ spine, spineVersion } = await refresh(projectId))
      // FLF-472 (phần 5b): đính chính trong chat (thay quyết định đã chốt) ghi cùng lúc với câu vừa chốt
      const ledgerOps = decisionOps(spine, stepId, [...answeredTopics(asked, answers, options.settledIds), ...(options.corrections ?? [])])
      if (ledgerOps.length > 0) {
        const ledgerApplied = await applyTransaction(projectId, {
          base_version: spineVersion,
          ops: ledgerOps,
          by: userId,
          step_id: stepId,
          reason: "step-runner: ghi quyết định đã chốt"
        })
        spineVersion = ledgerApplied.spine_version
      }
    }

    /** FLF-398: lúc đặt các câu đang chờ — lượt chat trả lời nạp tài liệu tải lên sau lúc này. */
    let askedAt: string | undefined
    /**
     * Hỏi lại những câu còn chờ: phát `answer_needed`, lưu lượt chờ (FLF-222) rồi nhả khoá. Trả lượt nghe đã đăng ký TRƯỚC
     * khi công bố — câu trả lời tới ngay sau `answer_needed` / `waiting_answer` vẫn về đúng luồng này.
     */
    const announceWaiting = async (asked: PendingAnswerState["asked"]): Promise<{ answer: Promise<AnswerPayload> }> => {
      const listener = listenForAnswer(projectId, stepId, sessionId, d.signal)
      askedAt = new Date().toISOString()
      const { questions } = shapeQuestions(asked)
      const answerNeeded: StepEvent = { type: "answer_needed", step_id: stepId, questions }
      try {
        emitRaw(answerNeeded)
        await tracker.save({
          status: "waiting_answer",
          stage: "ask",
          detail_vi: `Chờ bạn trả lời ${questions.length} câu`,
          questions,
          pending_answer: { kind: "step", unit: stepId, session_id: sessionId, asked, base_answers_text: answersText, asked_at: askedAt },
          release: true,
          appendEvent: { ...answerNeeded, at: new Date().toISOString() }
        })
      } catch (err) {
        listener.cancel()
        throw err
      }
      // Bọc trong object: `async` trả thẳng Promise sẽ bị gộp, tức là chờ luôn câu trả lời
      return { answer: listener.answer }
    }

    /**
     * Vòng chờ trả lời (FLF-221): câu trả lời trên thẻ đi thẳng; tin chat tự do ⇒ một lượt AI đọc tin, chỉ chốt câu được
     * trả lời đúng ý, trả lời user và nhắc câu còn chờ, rồi chờ tiếp. Không có trần lượt riêng — chỉ `CALLS_LIMIT`, luôn
     * chừa đủ cho Draft + Review; hết ngân sách chat thì AI tự giả định phần còn lại.
     */
    const settleLoop = async (askedAll: PendingAnswerState["asked"], first: AnswerPayload | Promise<AnswerPayload>): Promise<void> => {
      let pending = askedAll
      let next: AnswerPayload | Promise<AnswerPayload> = first
      for (;;) {
        const payload = await next
        const cardAnswers = payload.answers.filter((a) => indexOfQuestion(pending, a.question_id) >= 0)
        const message = payload.message?.trim()
        if (cardAnswers.length > 0 || message) userDecided = true
        if (!message) {
          await markReceived(cardAnswers.length, `Đã nhận ${cardAnswers.length} câu trả lời`)
          // FLF-355: thẻ chỉ mang nhóm câu của lượt này; nhóm khác loại hỏi tiếp ngay sau, không gọi model
          await recordAnswers(pending, cardAnswers)
          const later = followUpQuestions(pending, cardAnswers)
          if (later.length === 0) return
          const nextReply = followUpReply(replyLanguage)
          emit({ type: "elicit", step_id: stepId, delta: nextReply })
          await pushTranscript(projectId, sessionId, stepId, "ai", askTranscript(nextReply, later))
          pending = later
          next = (await announceWaiting(pending)).answer
          continue
        }

        await markReceived(cardAnswers.length, "Đang đọc tin nhắn của bạn")
        // FLF-260: tin chat là chữ user gõ ⇒ đoán lại ngôn ngữ trả lời (rõ ⇒ đổi và ghi lên phiên; mơ hồ ⇒ giữ). Đáp án thẻ thì
        // không: đó là nhãn lựa chọn AI viết, không phải lời user.
        replyLanguage = await replyLanguageAfterMessage({ projectId, sessionId, userId, message }, replyLanguage)
        // Đáp án thẻ gửi kèm tin gõ vào transcript TRƯỚC lượt chat: model đọc transcript để biết user đã chọn gì, thiếu thì hỏi lại
        const pickedByCard = cardAnswers.map((a) => answerText(a.answer)).filter((text) => text !== "")
        if (pickedByCard.length > 0) await pushTranscript(projectId, sessionId, stepId, "user", pickedByCard.join("\n"))
        if (!payload.messageRecorded) await pushTranscript(projectId, sessionId, stepId, "user", message)
        const answeredByCard = new Set(cardAnswers.map((a) => indexOfQuestion(pending, a.question_id)))

        // B-0.1 khi user chưa có ý tưởng: câu hỏi chờ chỉ để gợi ý tưởng. Tin nhắn có nội dung CHÍNH LÀ ý tưởng — đóng
        // mọi câu gợi mở và đi soạn luôn. Để AI tự khớp từng câu thì nó hay chốt 0 câu và hỏi lại y nguyên (gặp thật).
        // Xét cả tin mở lượt chạy: user gõ ý tưởng để chạy B-0.1 thì câu hỏi là câu thường (tên hệ thống, điểm nghẽn…),
        // gán nguyên tin cho mọi câu là ghi một câu trả lời cho nhiều câu hỏi.
        if (stepDef.template_id === "B-0.1" && !hasIdea({ spine, documents: ctx.documents, message: userMessage, intent: d.intent })) {
          const byMessage = questionIdsFor(pending)
            .filter((_, i) => !answeredByCard.has(i))
            .map((id) => ({ question_id: id, answer: message }))
          await recordAnswers(pending, [...cardAnswers, ...byMessage], { transcript: [] })
          return
        }

        if (!(await chatBudgetLeft(projectId, stepId, stepStateForRound?.first_seq ?? null))) {
          // Không còn lượt model, nhưng tin user có thể đã trả lời: chốt phần chắc chắn trước, chỉ câu thật sự chưa trả lời
          // mới để bước sau tự giả định — không bao giờ tạo giả định cho điều user vừa nói.
          const settledLocally = settleWithoutModel(pending, message).filter((a) => !answeredByCard.has(indexOfQuestion(pending, a.question_id)))
          await recordAnswers(pending, [...cardAnswers, ...settledLocally], {
            transcript: [],
            settledIds: new Set(settledLocally.map((a) => a.question_id))
          })
          const answeredNow = new Set([...cardAnswers, ...settledLocally].map((a) => indexOfQuestion(pending, a.question_id)))
          const left = pending.filter((_, i) => !answeredNow.has(i))
          if (left.length > 0) {
            const budgetReply = chatBudgetReply(replyLanguage)
            emit({ type: "elicit", step_id: stepId, delta: budgetReply })
            await pushTranscript(projectId, sessionId, stepId, "ai", budgetReply)
            const note = [`User nhắn: ${message}`, ...left.map((q) => `Chưa trả lời - tự giả định và ghi assumptions[]: ${q.question}`)].join("\n")
            answersText = `${answersText}\n${note}`.trim()
          }
          return
        }

        assertNotAborted(d.signal, stepId)
        tracker.stage("ask", { detail_vi: "Đọc tin nhắn của bạn" })
        // FLF-398: tệp đính kèm cùng câu trả lời — AI đọc được ngay lượt này
        const freshDocuments = await newDocumentsSince(projectId, stepId, askedAt)
        const turn = await tracker.beat("ask", () =>
          runChatTurn({
            projectId,
            userId,
            unit: stepId,
            stepName: ctx.label_en,
            asked: pending,
            message,
            recentTurns: ctx.transcriptTail,
            sessionId,
            projection: elicitProjection(spine, stepId),
            spine,
            elicitExecutor: d.elicitExecutor,
            replyLanguage,
            documents: freshDocuments
          })
        )
        const settled = turn.settled.filter((a) => !answeredByCard.has(indexOfQuestion(pending, a.question_id)))
        await recordAnswers(pending, [...cardAnswers, ...settled], {
          transcript: [],
          settledIds: new Set(settled.map((a) => a.question_id)),
          corrections: turn.decisionUpdates ?? []
        })
        // FLF-393: câu chốt bằng tài liệu tham khảo ⇒ ghi nguồn cho quyết định vừa vào sổ (business-flow §3.6)
        if (settled.some((a) => a.source_paras?.length)) await captureSettledSources(projectId, stepId, (await refresh(projectId)).spine, pending, settled)
        const answered = new Set([...cardAnswers, ...settled].map((a) => indexOfQuestion(pending, a.question_id)))
        // FLF-472 (phần D): `recordAnswers` đã ghi sổ quyết định ở trên — đọc lại Spine TRƯỚC khi lọc câu hỏi còn chờ,
        // như `phase-runner.service.ts` đã làm, để `filterAskedQuestions` thấy đúng quyết định vừa chốt trong lượt này.
        ;({ spine, spineVersion } = await refresh(projectId))
        const settledTopicsThisTurn = [...answered].map((i) => pending[i]?.topic_key).filter((t): t is string => t !== undefined)
        const remaining = nextPendingAfterChat(spine, pending.filter((_, i) => !answered.has(i)), turn.questions, message, settledTopicsThisTurn)
        // Câu hỏi đuôi trong lời AI tính vào trần câu hỏi của lượt (FLF-235)
        const chatReply = trimTailQuestion(turn.reply, remaining, PROMPT_QUESTIONS_PER_TURN, replyLanguage)
        emit({ type: "elicit", step_id: stepId, delta: chatReply })
        await pushTranscript(projectId, sessionId, stepId, "ai", askTranscript(chatReply, currentBatch(remaining).now))
        if (remaining.length === 0) return
        pending = remaining
        next = (await announceWaiting(pending)).answer
      }
    }

    /**
     * FLF-418: hỏi lựa chọn sơ đồ của dự án bằng thẻ tất định (spec §5). Chữ trả lời khớp bằng `resolveDiagramChoice`;
     * không khớp ⇒ hỏi lại một lần ⇒ dùng giá trị khuyến nghị. Kết quả ghi Project (trước Draft / Render của chính bước)
     * và sổ quyết định. `resumed`: câu trả lời tới qua `/answer` sau khi kết nối đã đóng.
     */
    const askDiagramChoice = async (resumed?: ResumeAnswers): Promise<void> => {
      const store = d.diagramChoices ?? projectDiagramChoiceStore
      // FLF-441: một bước có thể hỏi nhiều thẻ (S-4.5: Class Diagram rồi ký pháp ERD) — hỏi lần lượt tới khi đủ.
      // Trần vòng chặn lặp vô hạn khi store không ghi được (test, lỗi DB).
      for (let round = 0; round < 4; round++) {
        const asked = await askOneDiagramChoice(store, round === 0 ? resumed : undefined)
        if (!asked) return
      }
    }

    /** Hỏi (hoặc ghi bù) thẻ đầu tiên còn thiếu của bước. Không còn gì ⇒ `false`. */
    const askOneDiagramChoice = async (store: DiagramChoiceStore, resumed?: ResumeAnswers): Promise<boolean> => {
      const need = diagramChoiceFor(stepDef.template_id, await store.load(projectId), spine)
      if (!need) return false
      const { kind } = need
      if (need.backfill !== null) {
        await store.save(projectId, kind, need.backfill)
        return true
      }
      const question = diagramChoiceQuestion(kind, replyLanguage)
      const asked: PendingAnswerState["asked"] = [question]
      const [questionId] = questionIdsFor(asked)
      const ask = async (retry: boolean): Promise<AnswerPayload> => {
        const lead = diagramChoiceLead(kind, replyLanguage, retry)
        emit({ type: "elicit", step_id: stepId, delta: lead })
        await pushTranscript(projectId, sessionId, stepId, "ai", askTranscript(lead, asked))
        return (await announceWaiting(asked)).answer
      }
      let payload: AnswerPayload = resumed ? { answers: resumed.answers, ...(resumed.message ? { message: resumed.message } : {}) } : await ask(false)
      for (let attempt = 1; ; attempt++) {
        const card = payload.answers.find((a) => a.question_id === questionId)
        const message = payload.message?.trim()
        const text = card ? answerText(card.answer) : (message ?? "")
        await markReceived(card ? 1 : 0, "Đã nhận lựa chọn của bạn")
        if (!card && message && !payload.messageRecorded) await pushTranscript(projectId, sessionId, stepId, "user", message)
        const value = resolveDiagramChoice(kind, text)
        if (value === null && attempt < 2) {
          if (card) await pushTranscript(projectId, sessionId, stepId, "user", text)
          payload = await ask(true)
          continue
        }
        const picked = value ?? DEFAULT_CHOICE[kind]
        userDecided = true
        await store.save(projectId, kind, picked)
        if (value === null) {
          const note = diagramChoiceFallbackNote(kind, picked, replyLanguage)
          emit({ type: "elicit", step_id: stepId, delta: note })
          await pushTranscript(projectId, sessionId, stepId, "ai", note)
        }
        // Sổ quyết định + transcript như câu trả lời thẻ (nhãn của giá trị, không phải chữ gõ lạ)
        await recordAnswers(asked, [{ question_id: questionId, answer: diagramChoiceLabel(kind, picked, replyLanguage) }], card && value !== null ? {} : { transcript: [] })
        return true
      }
    }

    // T19 — pha S-9: việc của từng step nằm ở `s9/run-s9-step.ts`, không đi qua STEP_SKILLS.
    // S-9.1/S-9.5 không gọi model và không Meter (hết credit vẫn quét và vẫn ký baseline được).
    if (stepDef.phase === S9_PHASE) {
      if (!S9_FREE_STEPS.has(parseStepId(stepId).base)) {
        assertNotAborted(d.signal, stepId)
        emit({ type: "draft", step_id: stepId, attempt: 1 })
      }
      tracker.stage("draft", { detail_vi: "Quét cuối và xếp ưu tiên" })
      const s9Result = await tracker.beat("draft", () =>
        runS9Step(projectId, stepId, userId, { draftExecutor: d.draftExecutor, reviewExecutor: d.reviewExecutor, sessionId, replyLanguage })
      )
      // Cờ là sổ sách nên `summarizeChanges` không tóm được: nói ở tin cổng (không lộ mã bước, lens)
      if (s9Result.quality && s9Result.quality.opened.length > 0) gateNotes = aiReviewGateNote("quality", s9Result.quality.opened.length, replyLanguage)
      ;({ spine, spineVersion } = await refresh(projectId))
      // Pha S-9 ghi thẳng qua service riêng (không qua runDraftPhase) — vẫn phải tóm tắt được ở gate,
      // nếu không thì S-9.4 xếp lại ưu tiên cả tài liệu mà gate hiện đúng một dòng trống (BUG-20).
      const s9Changes = (await spineRepository.listChanges(projectId, { fromSeq: startSeq })).filter((c) => c.step_id === stepId)
      stepSummary.push(...summarizeChanges(s9Changes, spine))
    }

    // FLF-449 việc 6: S-8.4 Rà nhất quán bằng AI. Ghi cờ vàng, không sửa nội dung; GET /document và export không đi qua đây.
    if (stepDef.template_id === CONSISTENCY_STEP) {
      assertNotAborted(d.signal, stepId)
      emit({ type: "draft", step_id: stepId, attempt: 1 })
      tracker.stage("draft", { detail_vi: "Rà trùng lặp và thuật ngữ" })
      const consistency = await tracker.beat("draft", () =>
        runAiReview(projectId, userId, "consistency", {
          executor: d.consistencyExecutor ?? ((input, pid, uid) => executeAiAction<ReviewOutput>(ActionType.CONSISTENCY_PASS, input, pid, uid, { signal: d.signal })),
          replyLanguage
        })
      )
      ;({ spine, spineVersion } = await refresh(projectId))
      if (consistency.opened.length > 0) gateNotes = aiReviewGateNote("consistency", consistency.opened.length, replyLanguage)
    }

    if (needsDraft && !fieldAlreadySet) {
      // FLF-220: AI tự quyết hỏi nhiều hay ít — hỏi khi bước còn field trống, ở mọi chế độ duyệt. Chủ đề đã
      // chốt (kể cả ở phỏng vấn đầu giai đoạn) bị `filterAskedQuestions` chặn nên không hỏi lặp.
      const missing = askableFields(stepDef.template_id, ctx.emptyFields)
      const noIdeaYet = !hasIdea({ spine, documents: ctx.documents, message: userMessage, intent: d.intent })
      // Fast path (FLF-234): bước B-1.x không tự hỏi sau lượt hỏi gộp đầu giai đoạn — không có tin user mới thì không gọi
      // model Elicit; có tin mới thì vẫn gọi nhưng chỉ giữ câu mâu thuẫn với điều đã chốt (`keepConflictsOnly`).
      const elicitPolicy = elicitPolicyFor({ phase: stepDef.phase, hasUserMessage: userMessage !== undefined })
      const shouldElicit = (missing.length > 0 || noIdeaYet) && elicitPolicy !== "skip"

      // FLF-418: thẻ hỏi tất định (ký pháp ERD ở S-4.5, mức Sequence ở S-5.4 lần đầu) — trước Elicit / Draft, không gọi model.
      // Lượt chạy tiếp qua `/answer` cho chính thẻ này được xử lý ở đây, không đi vào `settleLoop` của câu model.
      const resumedChoice = d.resumeAnswers?.asked.some((q) => diagramChoiceKindOfTopic(q.topic_key) !== null) ? d.resumeAnswers : undefined
      await askDiagramChoice(resumedChoice)
      const resumeAnswers = resumedChoice ? undefined : d.resumeAnswers

      if (resumeAnswers) {
        // Câu hỏi đã hỏi và đã tính lượt ở lượt trước — không gọi model hỏi lại. Có tin chat thì AI đọc nó (FLF-221).
        const { asked, answers, message } = resumeAnswers
        await settleLoop(asked, { answers, ...(message ? { message } : {}) })
        ;({ spine, spineVersion } = await refresh(projectId))
      } else if (shouldElicit) {
        assertNotAborted(d.signal, stepId)
        // FLF-393: user vừa nhắn (hỏi thông tin, kể ý tưởng) thì lượt này là đọc và trả lời — "còn thiếu gì" chỉ đúng khi tự hỏi
        tracker.stage("ask", { detail_vi: userMessage ? "Đọc tin nhắn của bạn và tài liệu để trả lời" : "Xem bước này còn thiếu gì để hỏi bạn" })
        const { calls_used: callsBeforeElicit } = await meter.roundCounts(projectId, stepId, stepStateForRound?.first_seq ?? null)
        if (callsBeforeElicit >= CALLS_LIMIT) throw new ApiError(409, `Bước này đã dùng hết ${CALLS_LIMIT} lượt gọi AI.`, CALL_LIMIT)

        const conversation = await loadConversationVariables(sessionId, spine)
        const elicitUsageId = await meter.reserveCall(projectId, userId, stepId, "elicit")
        let elicitResult: AiActionResult<ElicitOutput>
        try {
          elicitResult = await tracker.beat("ask", () =>
            d.elicitExecutor(
            {
              promptVariables: {
                step_id: stepId,
                step_name: ctx.label_en,
                max_questions: b0Field ? B0_FIELD_MAX_QUESTIONS : PROMPT_QUESTIONS_PER_TURN,
                elicit_policy: elicitPolicy,
                missing,
                pending_questions: [],
                // BUG-19: vòng hỏi phải thấy quy tắc và NFR đã chốt, nếu không nó gợi ý ngược lại chính
                // câu trả lời của user ở bước trước.
                projection: elicitProjection(spine, stepId),
                addendum: ctx.addendum,
                // FLF-358: giả định còn mở chạm tới bước này
                assumptions: assumptionsForPrompt(spine, stepId),
                // BUG-10: guidance của content skill từng bị bỏ trống ⇒ B-0.1 không hỏi tên hệ thống
                content_guidance: elicitGuidance(ctx),
                // FLF-292: tài liệu user upload (có mã đoạn) — vòng hỏi không hỏi lại điều tài liệu đã ghi
                documents: ctx.documents || "(none)",
                // R4: sổ quyết định — "đã chốt gì, ở bước nào"
                decisions: ledgerForPrompt(spine),
                ...conversation,
                user_message: noIdeaYet
                  ? byLanguage(replyLanguage, { vi: NO_IDEA_USER_MESSAGE, en: NO_IDEA_USER_MESSAGE_EN })
                  : (userMessage ?? "(tự động - vòng elicit đầu step)")
              },
              replyLanguage
            },
              projectId,
              userId
            )
          )
        } catch (err) {
          await meter.releaseCall(elicitUsageId)
          throw err
        }
        await meter.finalizeCall(elicitUsageId, {
          call_kind: "elicit",
          attempt: 1,
          tokens_in: elicitResult.tokensUsed.promptTokens,
          tokens_out: elicitResult.tokensUsed.completionTokens,
          cost: elicitResult.cost,
          logId: elicitResult.logId || null
        })

        const turnsApplied = await applyTransaction(projectId, {
          base_version: spineVersion,
          ops: [{ op: "set", path: "progress.elicit_turns_this_phase", value: spine.progress.elicit_turns_this_phase + 1 }],
          by: userId,
          step_id: stepId,
          reason: "step-runner: elicit turn"
        })
        spineVersion = turnsApplied.spine_version

        // R4: bỏ câu thuộc chủ đề đã chốt — luật của server, không chỉ là lời nhắc trong prompt (BUG-21)
        const afterLedger = filterAskedQuestions(spine, elicitResult.data.questions)
        if (afterLedger.dropped.length > 0) {
          console.info(`[step-runner] ${stepId}: bỏ ${afterLedger.dropped.length} câu đã chốt (${afterLedger.dropped.map((d) => d.topic_key).join(", ")})`)
        }
        const filtered = elicitPolicy === "conflict_only" ? keepConflictsOnly(spine, afterLedger.questions) : { questions: afterLedger.questions, dropped: [] }
        if (filtered.dropped.length > 0) {
          console.info(`[step-runner] ${stepId}: bỏ ${filtered.dropped.length} câu không mâu thuẫn với điều đã chốt (${filtered.dropped.map((d) => d.topic_key).join(", ")})`)
        }

        const { asked, questions } = shapeQuestions(filtered.questions, { noIdeaYet, proseOnly: noIdeaYet })
        // Fast path: câu model đã hỏi mà server bỏ thì lời AI cũng không được còn hỏi nó (user không có chỗ trả lời)
        const askedTexts = asked.map((a) => a.question)
        // Câu hỏi đuôi ("bạn thấy hợp lý chứ?") tính vào trần câu hỏi của lượt (FLF-235)
        const reply = trimTailQuestion(
          elicitPolicy === "conflict_only"
            ? reconcileReply(elicitResult.data.reply, elicitResult.data.questions.filter((q) => !asked.some((a) => a.question === q.question)).map((q) => q.question), askedTexts, replyLanguage)
            : elicitResult.data.reply,
          asked,
          PROMPT_QUESTIONS_PER_TURN,
          replyLanguage
        )
        emit({ type: "elicit", step_id: stepId, delta: reply })
        await pushTranscript(projectId, sessionId, stepId, "ai", askTranscript(reply, currentBatch(asked).now))
        if (questions.length > 0) {
          // Chờ user: ghi câu hỏi vào run-state để reload dựng lại đúng form (BUG-07), kèm đủ thứ để `/answer`
          // chạy tiếp khi không còn kết nối này (FLF-222). Lượt chờ nhả khoá: không có gì đang được ghi.
          await settleLoop(asked, (await announceWaiting(asked)).answer)
        }
        ;({ spine, spineVersion } = await refresh(projectId))
      }

      // T18 — S-5.2/S-5.4/S-7.1/S-7.3: màn/step nhiều function chia thành nhiều lượt Draft. Mỗi lượt vẫn
      // tự kiểm trần 8 lượt gọi/step trong `runDraftPhase`; quá lớn sẽ dừng ở CALL_LIMIT và user chốt
      // phần đã có ở gate (không có ngoại lệ trần cho vòng lặp). FLF-470 #6: vòng lặp lô dùng chung với
      // `regenerate` ở cổng qua `runBatchedDraft` (`gate.service.ts`).
      // Mở lại bước đã chốt kèm lời nhắn = sửa đúng chỗ được nhắn (như "Tôi muốn sửa" ở cổng). Gọi `draft` thì skill
      // dựng lại từ đầu: S-4.1 mở lại để gắn use case thêm lại feature/màn đã có ⇒ trùng mã cả 3 lượt, NEEDS_USER_INPUT.
      const revise = reopenedAccepted && userMessage !== undefined
      const batched = await runBatchedDraft(projectId, stepId, ctx, spine, sessionId, (batchCtx, batchSpine, batchInfo) => {
        tracker.stage("draft", {
          detail_vi: batchInfo ? `AI đang soạn nội dung · lô ${batchInfo.i}/${batchInfo.n}` : "AI đang soạn nội dung",
          ...(batchInfo ? { batch: batchInfo } : {}),
          section_ids: ownedSections()
        })
        return tracker.beat("draft", () =>
          runDraftPhase(projectId, stepId, batchCtx, batchSpine, userId, revise ? "revision" : "draft", emit, d, {
            answers: answersText,
            userDecided,
            replyLanguage,
            ...(revise ? { revisionRequest: userMessage } : {})
          })
        )
      })
      spineVersion = batched.spineVersion
      if (batched.wroteOps) wroteOps = true
      stepSummary.push(...batched.summary)
      // FLF-480: tin cổng do model viết có thể còn mã nội bộ của câu hỏi mở đã đóng (OR01…) ⇒ bỏ trước khi người dùng thấy
      if (batched.notes) gateNotes = stripInternalCodes(batched.notes)
    }

    const sectionsAtReview = ownedSections()
    tracker.stage("check", { detail_vi: "Kiểm tra quy tắc và tham chiếu", section_ids: sectionsAtReview })
    if (stepDef.renders.length > 0) tracker.stage("render", { detail_vi: `Vẽ lại ${stepDef.renders.length} sơ đồ`, section_ids: sectionsAtReview })
    const review = await tracker.beat(stepDef.renders.length > 0 ? "render" : "check", () =>
      runRenderReviewPhase(projectId, stepId, stepDef.renders, parseStepId(stepId).loop, userId, emit, d, {
        flagsBefore,
        knownAssumptionIds,
        rerenderStale: stepSummary.length > 0,
        mockupsStaleAtStart,
        retryRenderErrors: stepId === "S-9.1"
      })
    )
    spineVersion = review.spineVersion
    await trackSeqRange(projectId, spineVersion, stepId, userId, startSeq, stepStateForRound)

    // Ghép SAU khi cờ đã tính lại và dải seq đã ghi — cache khớp đúng spine_version user nhìn ở gate.
    if (stepDef.template_id === ASSEMBLE_STEP) {
      assertNotAborted(d.signal, stepId)
      await d.assembleDocument(projectId, (await refresh(projectId)).spineVersion)
    }

    const { spine: finalSpine, spineVersion: finalVersion } = await refresh(projectId)
    const finalFirstSeq = finalSpine.steps.find((s) => s.id === stepId)?.first_seq ?? null
    const { calls_used, regenerate_used } = await usageCounts(projectId, stepId, finalFirstSeq)
    // FLF-449 (03-can-chot #2, BF §1 nguyên tắc 6): nội dung step vừa soạn chỉ có Chấp nhận, chưa ưng thì chat (`revision`).
    // Không mời `regenerate` / `accept_as_is` nữa; `/gate` vẫn nhận hai lệnh đó cho client cũ (`gateActionSchema`).
    const actions: GateAction[] = ["accept", "revision"]
    const creditsUsed = await meter.roundCost(projectId, stepId, finalFirstSeq)
    const progressAfter = buildProgressReport(finalSpine, await spineRepository.listChanges(projectId)).readiness.accepted_pct

    // `spine_version` đi kèm gate_ready (L11): sau `ops_applied` còn render diagram + recompute cờ, mỗi lượt một
    // transaction ⇒ version cuối cao hơn cái FE đang giữ. Không nói ra thì lượt `/run` kế tiếp gửi base_version cũ
    // và ăn 409 SPINE_VERSION_CONFLICT trong lúc FE còn đang chờ `GET /spine` về.
    //
    // `empty_sections` (L11b): mục mà step này nuôi nhưng CHẠY XONG VẪN TRỐNG theo đúng hàm mà luật `section_empty`
    // soi. Trước đây lô op rỗng vẫn đi thẳng tới gate như một lượt chạy thành công, user accept rồi cờ đỏ vẫn treo,
    // bấm "Mở lại" lại rơi vào đúng vòng đó. Nói thẳng ở gate để user chọn lối khác (viết tay qua chat / waive).
    //
    // Lớp 4 "Bạn vừa có" (03) + WP-5: gate mang nội dung, không chỉ con số.
    const gateMessage = composeStepGateMessage({
      notes: gateNotes,
      summary: stepSummary,
      newAssumptionTexts: review.new_assumptions.map((a) => a.text_vi ?? a.text),
      language: replyLanguage
    })
    // FLF-241: `new_assumptions` = đúng những điều tin cổng nói ra, vì FE confirm chính xác tập này khi user bấm "Đúng rồi,
    // đi tiếp" (`GateCard.tsx` gọi `onConfirmAssumptions(assumptions.map(a => a.id))` trước khi gửi lệnh) — BE không tự
    // confirm giả định ở `doAccept`. Tin do model viết (`gateNotes`) chỉ nói một phần ⇒ cắt xuống phần đó; phần còn lại ở
    // lại `unconfirmed`, S-9.1 gom và cờ đỏ `unconfirmed_assumption` chặn ký baseline. Tin tự dựng từ `summary` thì tự nói
    // hết điều tạm hiểu nên không lọc.
    const spokenIds = (gateNotes ?? "").trim() === "" ? null : spokenAssumptionIds(gateMessage, review.new_assumptions)
    const gateAssumptions = spokenIds ? review.new_assumptions.filter((a) => spokenIds.has(a.id)) : review.new_assumptions
    // FLF-479 #6: bảng tại cổng nói bằng ngôn ngữ tài liệu khi bản dịch đã có (chưa có ⇒ giữ chữ gốc, không gọi AI dịch thêm)
    const gateTable = gateTableOf(
      stepDef.template_id === "S-1.1" ? await translatedViewOf(projectId, finalSpine, languagePairOf(deps.documentLanguage ?? (await documentLanguageForTurn(projectId)))) : finalSpine,
      stepDef.template_id
    )
    const gateEvent: Extract<StepEvent, { type: "gate_ready" }> = {
      type: "gate_ready",
      step_id: stepId,
      actions,
      regenerate_used,
      calls_used,
      spine_version: finalVersion,
      wrote_ops: wroteOps,
      empty_sections: emptyFedSections(finalSpine, stepId),
      summary: stepSummary,
      new_assumptions: gateAssumptions,
      flags: { red: review.red_open, yellow: review.yellow_open, red_delta: review.red_delta, yellow_delta: review.yellow_delta },
      duration_ms: Date.now() - tracker.startedAt,
      credits_used: creditsUsed,
      ...(gateTable ? { table: gateTable } : {}),
      doc_progress: { before: progressBefore, after: progressAfter },
      ...(gateMessage ? { message_vi: gateMessage } : {}),
      ...(stepSummary.length === 0
        ? { no_change_reason: fieldAlreadySet && b0Field ? byLanguage(replyLanguage, B0_ALREADY_SET_REASON[b0Field]) : noChangeReason(stepDef.template_id, needsDraft, replyLanguage) }
        : {})
    }
    // Quyết định "bước im" phải thấy tập giả định ĐẦY ĐỦ: `isQuietStep` lọc chúng qua `conflictsWithLedger` để chặn bước
    // tự Accept khi model vừa tạo giả định trái với điều user đã chốt. Chỉ `gate_payload` mới cắt xuống phần tin đã nói —
    // cắt luôn ở đây thì giả định trái sổ không được nói ra sẽ lọt qua và bước tự Accept, user không thấy xung đột.
    const resolution: GateResolution = d.resolveGate
      ? await d.resolveGate({ ...gateEvent, new_assumptions: review.new_assumptions }, replyLanguage)
      : { quiet: false }
    if (resolution.quiet) {
      // Bước im: không có gì để user bấm — không ghi trạng thái `gate`, đánh dấu `auto` để FE không dựng thẻ cổng
      emit({ ...gateEvent, auto: true })
      outcome = "auto"
    } else {
      tracker.stage("gate", { detail_vi: STAGE_LABELS.gate })
      emit(gateEvent)
      outcome = "gate"
      await tracker.save({ status: "gate", stage: "gate", gate_payload: gateEvent, phase_gate: resolution.phaseGate ?? null, questions: null })
    }
  } catch (err) {
    // Mất kết nối lúc đang chờ trả lời: step vẫn `in_progress`, lượt chờ nằm ở run-state (FLF-222)
    if (err instanceof AnswerDetached) {
      outcome = "detached"
      return
    }
    // run-state đọc lại ở FE (`GET /run-state`) ⇒ chỉ lưu câu cho user; chi tiết do nơi bắt lỗi log (FLF-247)
    lastError = runErrorOf(err)
    throw err
  } finally {
    if (outcome === "gate") {
      // Khoá nhả ngay khi tới gate: user có thể huỷ/chạy lại mà không phải chờ TTL
      await finishRun(projectId, stepId, run.run_id, "gate")
    } else if (outcome === "auto") {
      await finishRun(projectId, stepId, run.run_id, "done")
    } else if (outcome === "detached") {
      await detachRun(projectId, stepId, run.run_id)
    } else {
      await finishRun(projectId, stepId, run.run_id, "interrupted", { error: lastError })
    }
    unregisterAbort(run.run_id)
  }
}

/**
 * BUG-10: `content_guidance` của vòng hỏi trước đây là chuỗi rỗng, nên vòng hỏi không biết luật của step (tên hệ thống
 * từng không được hỏi — `system_name` vẫn null sau 5 vòng). Dùng đúng skill content của step; luật hỏi tên ở B-2.3 nằm trong đó.
 */
export const elicitGuidance = (ctx: StepContext): string => {
  const skill = ctx.skill ? getSkill(ctx.skill) : null
  // FLF-378: vòng hỏi thấy mẫu bắt buộc — hỏi phần mẫu cần mà dự án chưa có, không hỏi lại điều ngữ cảnh mẫu đã ghi
  return [skill && !skill.stub ? skill.template : "", ctx.templateGuidance ?? ""].filter(Boolean).join("\n\n")
}

/**
 * Step không ghi gì thì gate phải nói VÌ SAO (03 Lớp 4) — im lặng là thứ làm user mất tin. Lý do hiện trong bong bóng cổng
 * khi tin cổng trống ⇒ theo ngôn ngữ trả lời (FLF-260), thiếu ⇒ tiếng Việt.
 */
export const noChangeReason = (templateId: string, needsDraft: boolean, language: ReplyLanguage = "vi"): string => {
  if (LOOP_BOOKKEEPING_TEMPLATES.has(templateId)) {
    return byLanguage(language, {
      vi: "Màn này không còn gì cần ghi thêm.",
      en: "A bookkeeping step of the screen loop - there's no content to write."
    })
  }
  if (!needsDraft) {
    return byLanguage(language, {
      vi: "Bước tất định - chỉ kiểm tra lại, không sinh nội dung mới.",
      en: "A deterministic step - it only re-checks, it doesn't produce new content."
    })
  }
  return byLanguage(language, { vi: "AI không tìm thấy gì cần thêm hoặc sửa ở bước này.", en: "The AI found nothing to add or change in this step." })
}

/** Mã lỗi pipeline hợp lệ — controller dùng để quyết định phát SSE `error` hay để nguyên lỗi HTTP thường. */
export const isPipelineErrorCode = (code: string): code is PipelineErrorCode => code in PIPELINE_ERROR_STATUS
