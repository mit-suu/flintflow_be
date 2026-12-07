/**
 * pipeline.controller.ts
 * ─────────────────────────────────────────────────────────────────
 * GET  /projects/:projectId/steps                    danh sách step + tiến độ trần
 * POST /projects/:projectId/steps/:stepId/run         chạy step (SSE) — step-runner.service
 * POST /projects/:projectId/steps/:stepId/answer      trả lời Elicit đang chờ (answer_needed) — kể cả khi kết nối đã đóng
 * POST /projects/:projectId/steps/:stepId/gate        accept/revision/regenerate/accept_as_is
 * GET  /projects/:projectId/steps/:stepId/run-state   trạng thái lượt chạy (khôi phục sau reload)
 * POST /projects/:projectId/steps/:stepId/cancel      huỷ lượt đang chạy (nhả khoá, abort model)
 * GET  /projects/:projectId/run-state/active          lượt còn sống của dự án (pill "đang chạy nền")
 * POST /projects/:projectId/resume                    revert step `in_progress` dang dở, trả progress
 *
 * `GET /progress` đã có ở T09 (`flags.route.ts`) — không mount lại ở đây.
 * Hợp đồng: docs/api/pipeline-contract.md (endpoint 24 `/resume`, `session_id` của `/gate`: contract-change 2026-09-15).
 */

import { gateActionText, gateMessageOfRun } from "./gate-message.js"
import { Request, Response } from "express"
import mongoose from "mongoose"
import { User } from "../user/user.model.js"
import { z } from "zod"
import * as spineRepository from "../spine/spine.repository.js"
import { assertDraftUnlocked, assertProjectUnlocked } from "../spine/draft-lock.js"
import * as meter from "./meter.service.js"
import { getStep, nextStep, orderedSteps } from "./step-registry.js"
import type { Spine, SpineRecord } from "../spine/spine.types.js"
import {
  runStep,
  submitAnswer,
  pendingAnswerFor,
  resumeWaitingStep,
  requirePipelineSession,
  recordUserMessage,
  recordAiMessage,
  CALLS_LIMIT,
  REGENERATE_LIMIT_COUNT,
  type Emit
} from "./step-runner.service.js"
import { gate, GateLimitError, type GateInput } from "./gate.service.js"
import { BaselineBlockedError, SIGN_OFF_STEP } from "./s9/baseline.service.js"
import { resumeProject } from "./resume.service.js"
import { getProjectById } from "../project/project.service.js"
import { TemplateProfile } from "../import/template-profile.model.js"
import { headingsOfStep, templateSectionsByStep } from "../import/template-step-headings.js"
import { replyLanguageForSessionId } from "../project/reply-language.service.js"
import { requireOrgId } from "../../shared/auth/org-request.js"
import { runStepRequestSchema, runPhaseRequestSchema, stepAnswerRequestSchema, gateRequestSchema, cancelRunRequestSchema, runEstimateQuerySchema, reviewModeRequestSchema, skipConfirmSectionsRequestSchema, autoPassedSeenRequestSchema } from "./pipeline.dto.js"
import { runPhase, resumePhaseInterview, standaloneGate } from "./phase-runner.service.js"
import { cancelRun, getActiveRun, getRunState, type RunStateDoc } from "./run-state.service.js"
import { creditMetaOf, toPipelineErrorCode } from "./pipeline-error-code.js"
import { runEstimate } from "./run-estimate.js"
import { acknowledgeCredit } from "./credit-ack.service.js"
import { listAutoPassed, markAutoPassedSeen } from "./auto-pass.service.js"
import { applyTransaction } from "../spine/op-engine.js"
import { parseInput } from "../import/mode1.http.js"
import { sendError, sendSuccess } from "../../shared/types/api-response.js"
import { catchAsync } from "../../shared/utils/catch-async.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { clientErrorMessage } from "../../shared/utils/client-error.js"
import { validationError } from "../../shared/utils/validation-message.js"
import { assertNotMode1 } from "../import/mode1-guard.js"
import { notifyTopUpNeeded } from "../import/credit-flow.service.js"

const stripRecord = ({ projectId: _projectId, ...spine }: SpineRecord): Spine => spine

const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw validationError(parsed.error)
  return parsed.data
}

interface Context {
  projectId: string
  userId: string
  project: { name: string; domain: string | null }
  mode: string
  /** FLF-278: `fixed` ⇒ dự án theo mẫu bắt buộc (rail gắn heading của mẫu vào từng bước). */
  templateIntent: string | null
}

/** Kiểm quyền sở hữu project trước khi đọc body — người ngoài không dò được DTO qua lỗi 400. */
const authorize = async (req: Request): Promise<Context> => {
  const userId = req.user?.userId
  if (!userId) throw new ApiError(401, "Bạn chưa đăng nhập hoặc phiên đăng nhập đã hết hạn.", "UNAUTHORIZED")

  const projectId = req.params.projectId as string
  if (!mongoose.isValidObjectId(projectId)) throw new ApiError(404, "Không tìm thấy dự án hoặc bạn không có quyền truy cập.", "PROJECT_NOT_FOUND")
  const project = await getProjectById(projectId, requireOrgId(req))
  return { projectId, userId, project: { name: project.name, domain: project.domain ?? null }, mode: project.mode ?? "fpt", templateIntent: project.template_intent ?? null }
}

// ─── GET /steps ──────────────────────────────────────────────────

export const getSteps = catchAsync(async (req: Request, res: Response) => {
  const { projectId, project, templateIntent } = await authorize(req)
  // F17: project tạo trước T01 chưa có Spine — tạo rỗng lần đầu đọc, giữ đúng name/domain (như spine.controller.ts).
  const record = await spineRepository.getOrCreate(projectId, { name: project.name, domain: project.domain })
  const spine = stripRecord(record)

  // Step `skipped` (không áp dụng cho template của project mode 1 — FLF-183) không hiện ở thanh step
  const skipped = new Set(spine.steps.filter((s) => s.status === "skipped").map((s) => s.id))
  const defs = orderedSteps(spine).filter((def) => !skipped.has(def.id))
  // F10: một lần roundCountsForSteps thay vì roundCounts cho từng step (N+1, ~2-3×N truy vấn trước đây).
  const counts = await meter.roundCountsForSteps(
    projectId,
    defs.map((def) => {
      const state = spine.steps.find((s) => s.id === def.id)
      return { id: def.id, first_seq: state?.first_seq ?? null }
    })
  )

  // Khoá lượt chạy nằm ở `step_runs` (FLF-177): mỗi dự án nhiều nhất một lượt sống ⇒ một truy vấn cho cả danh sách.
  const activeRun = await getActiveRun(projectId)

  // FLF-278: dự án theo mẫu bắt buộc ⇒ mỗi bước kèm heading của mẫu mà bước đó soạn (rail vẫn theo quy trình FlintFlow)
  const layout = templateIntent === "fixed" ? ((await TemplateProfile.findOne({ projectId }, { layout: 1 }).lean())?.layout ?? []) : []
  const headingsByStep = layout.length ? templateSectionsByStep(layout, spine) : null

  const steps = defs.map((def) => {
    const state = spine.steps.find((s) => s.id === def.id)
    const stepCounts = counts.get(def.id) ?? { calls_used: 0, regenerate_used: 0 }
    return {
      id: def.id,
      phase: def.phase,
      label_vi: def.label_vi,
      label_en: def.label_en,
      kind: def.kind,
      status: state?.status ?? "pending",
      deterministic: def.deterministic,
      calls_used: stepCounts.calls_used,
      calls_limit: CALLS_LIMIT,
      regenerate_used: stepCounts.regenerate_used,
      regenerate_limit: REGENERATE_LIMIT_COUNT,
      accepted_at: state?.accepted_at ?? null,
      // Lượt tạm dừng (AI lỗi / hết credit) không phải đang chạy: bước đó không được hiện "AI đang làm"
      running: activeRun?.step_id === def.id && activeRun.status !== "interrupted",
      ...(headingsByStep ? { template_sections: headingsOfStep(headingsByStep, def.id) } : {})
    }
  })

  // Cùng luật "step tới lượt" với `GET /progress` (pipeline-progress.ts). Trả thẳng con trỏ Spine thì hai
  // endpoint nói hai chuyện khác nhau ngay sau khi accept: con trỏ còn nằm ở step vừa chốt. FLF-432: cả `current_phase`.
  const next = nextStep(spine)
  return sendSuccess(res, 200, { current_phase: next?.phase ?? spine.progress.current_phase, current_step: next?.id ?? null, steps })
})

// ─── POST /steps/:stepId/run (SSE) ─────────────────────────────────

/** Câu cho user của sự kiện SSE `error` — không text thô của provider/thư viện; chi tiết đã `console.error` (FLF-247). */
const errorMessageOf = (err: unknown): string => clientErrorMessage(err)

/**
 * SSE: header chỉ mở ở lần `emit` đầu tiên. Lỗi guard-clause (session không pipeline, step không tồn
 * tại/không tới lượt, base_version lệch, CALL_LIMIT đã đầy) ném TRƯỚC lần `emit` đầu ⇒ header chưa gửi ⇒
 * lỗi JSON HTTP thường qua `catchAsync`. Lỗi giữa chừng (draft hỏng, ghi Spine xung đột…) xảy ra SAU khi
 * đã emit ít nhất một sự kiện ⇒ header đã gửi ⇒ phát thành sự kiện SSE `error` rồi đóng luồng (F7: luôn
 * phát, kể cả mã lỗi không thuộc bảng).
 *
 * F8: client đóng tab/mất mạng giữa chừng — `req.on("close")` đặt cờ + abort `AbortSignal` truyền vào
 * `runStep`; runner kiểm cờ trước mỗi lượt gọi model và khi đang chờ answer. Sau khi đóng, không `res.write`
 * nữa (dù `runStep` còn đang dọn dẹp).
 */
/**
 * Luồng SSE dùng chung cho `/steps/:id/run` và `/phases/:phase/run`: header chỉ mở ở sự kiện đầu tiên;
 * client đóng kết nối thì ngừng ghi và abort lượt chạy (F8).
 */
interface SseStream {
  emit: Emit
  controller: AbortController
  headersSent: () => boolean
  closed: () => boolean
  end: () => void
}

const sseStream = (res: Response, req: Request): SseStream => {
  let headersSent = false
  let closed = false
  const controller = new AbortController()
  req.on("close", () => {
    closed = true
    controller.abort()
  })

  const sendHeaders = () => {
    if (headersSent) return
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8")
    res.setHeader("Cache-Control", "no-cache, no-transform")
    res.setHeader("Connection", "keep-alive")
    res.setHeader("X-Accel-Buffering", "no")
    res.flushHeaders?.()
    headersSent = true
  }

  const emit: Emit = (event) => {
    if (closed) return
    sendHeaders()
    if (!res.writableEnded) res.write(`event: ${event.type}
data: ${JSON.stringify(event)}

`)
  }

  return {
    emit,
    controller,
    headersSent: () => headersSent,
    closed: () => closed,
    /**
     * Đóng luồng khi lượt chạy KẾT THÚC BÌNH THƯỜNG. Chuỗi có thể không phát sự kiện nào (`/phases/:phase/run`
     * khi giai đoạn đã xong) — vẫn phải mở header rồi đóng, nếu không client treo mãi ở trạng thái "đang
     * chạy". Lỗi trước sự kiện đầu tiên thì KHÔNG gọi hàm này: nó còn phải đi ra response lỗi JSON.
     */
    /**
     * Đóng luồng khi lượt chạy KẾT THÚC BÌNH THƯỜNG. Chuỗi có thể không phát sự kiện nào
     * (`/phases/:phase/run` khi giai đoạn đã xong) — vẫn phải mở header rồi đóng, nếu không client treo
     * mãi ở trạng thái "đang chạy". Lỗi trước sự kiện đầu tiên thì KHÔNG gọi hàm này: nó còn phải đi ra
     * response lỗi JSON.
     */
    end: () => {
      if (closed || res.writableEnded) return
      sendHeaders()
      res.end()
    }
  }
}


export const runStepController = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId, mode } = await authorize(req)
  assertNotMode1(mode, "steps") // mode 1 v3: Flow 1 không có step (BPMN)
  const stepId = req.params.stepId as string
  const body = parse(runStepRequestSchema, req.body)

  const stream = sseStream(res, req)
  // Bước im vẫn im khi chạy lẻ: cùng luật `isQuietStep` với lượt chạy cả giai đoạn (FLF-264)
  const { emit, resolveGate, acceptIfQuiet } = standaloneGate(projectId, stepId, stream.emit)

  // base_version lệch ngay từ đầu ⇒ SPINE_VERSION_CONFLICT trước khi mở SSE (guard-clause).
  const record = await spineRepository.get(projectId)
  // Chờ Lead duyệt baseline / gói ⇒ bản nháp khoá, không chạy step (business-flow §2, C-7)
  assertDraftUnlocked(record)
  if (record && record.spine_version !== body.base_version) {
    throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", spineRepository.SPINE_VERSION_CONFLICT)
  }

  try {
    await runStep(projectId, stepId, body.session_id, userId, emit, {
      signal: stream.controller.signal,
      abort: stream.controller,
      resolveGate,
      ...(body.reopen ? { reopen: true } : {}),
      ...(body.message === undefined ? {} : { message: body.message }),
      ...(body.intent === undefined ? {} : { intent: body.intent })
    })
    await acceptIfQuiet(userId)
    stream.end()
  } catch (err) {
    // Hết credit giữa bước ⇒ báo các Lead của tổ chức nạp thêm (UC-28, BR-01), dù SSE đã mở hay chưa
    if (toPipelineErrorCode(err) === "INSUFFICIENT_CREDIT") void notifyTopUpNeeded(projectId, stepId)
    if (!stream.headersSent()) throw err
    if (!stream.closed()) {
      const code = toPipelineErrorCode(err)
      emit({ type: "error", step_id: stepId, code, message: errorMessageOf(err), retryable: code === "SPINE_VERSION_CONFLICT" || code === "INSUFFICIENT_CREDIT", ...creditMetaOf(err) })
    }
    console.error(`[pipeline] /run lỗi giữa chừng cho step ${stepId}:`, err)
    stream.end()
  }
})

export { creditMetaOf }

// ─── POST /phases/:phase/run (SSE) ─────────────────────────────────

/**
 * R2: chạy liền các bước của một giai đoạn trên cùng một luồng. Bước yên lặng tự Accept, chuỗi dừng sớm
 * khi cần người — mọi sự kiện của từng bước vẫn phát nguyên vẹn nên FE hiển thị như khi chạy lẻ.
 */
export const runPhaseController = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await authorize(req)
  const phase = req.params.phase as string
  const body = parse(runPhaseRequestSchema, req.body)
  // Phỏng vấn đầu giai đoạn gọi model và ghi transcript trước khi `runStep` kiểm session — chặn ngay từ đầu (FLF-244)
  await requirePipelineSession(projectId, body.session_id)

  const stream = sseStream(res, req)

  const record = await spineRepository.get(projectId)
  assertDraftUnlocked(record)
  if (record && record.spine_version !== body.base_version) {
    throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", spineRepository.SPINE_VERSION_CONFLICT)
  }

  try {
    await runPhase(projectId, phase, body.session_id, userId, stream.emit, {
      signal: stream.controller.signal,
      abort: stream.controller,
      ...(body.message === undefined ? {} : { message: body.message }),
      ...(body.intent === undefined ? {} : { intent: body.intent })
    })
    stream.end()
  } catch (err) {
    if (toPipelineErrorCode(err) === "INSUFFICIENT_CREDIT") void notifyTopUpNeeded(projectId, phase)
    if (!stream.headersSent()) throw err
    if (!stream.closed()) {
      const code = toPipelineErrorCode(err)
      stream.emit({ type: "error", step_id: phase, code, message: errorMessageOf(err), retryable: code === "SPINE_VERSION_CONFLICT" || code === "INSUFFICIENT_CREDIT", ...creditMetaOf(err) })
    }
    console.error(`[pipeline] /phases/${phase}/run lỗi giữa chừng:`, err)
    stream.end()
  }
})

// ─── POST /steps/:stepId/answer ────────────────────────────────────

/**
 * Lượt còn nghe trong tiến trình này ⇒ trả cho nó như cũ (luồng SSE đang mở chạy tiếp). Không còn (FE reload, BE
 * restart) ⇒ lượt chờ ở run-state: step chạy tiếp ở nền từ sau Elicit, FE theo dõi qua `GET /run-state`;
 * phỏng vấn đầu giai đoạn chỉ ghi câu trả lời, FE chạy lại giai đoạn (FLF-222). Hợp đồng request/response không đổi.
 */
export const answerStep = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId, mode } = await authorize(req)
  assertNotMode1(mode, "steps") // mode 1 v3: Flow 1 không có step (BPMN)
  const stepId = req.params.stepId as string
  const body = parse(stepAnswerRequestSchema, req.body)

  // FLF-221: `message` = chat tự do khi đang chờ — AI đọc rồi chỉ chốt câu được trả lời đúng ý (tính credit bằng `userId`)
  const payload = { answers: body.answers, ...(body.message === undefined ? {} : { message: body.message }) }
  // BF §3.2: câu hỏi AI đang chờ **treo ở người khởi động lượt** — người khác không trả lời hộ (họ không có bối cảnh)
  await assertProjectUnlocked(projectId)
  const waiting = await getRunState(projectId, stepId)
  if (waiting?.status === "waiting_answer" && waiting.by && waiting.by !== userId) {
    const who = (await runnerName(waiting.by)) ?? "người khác"
    throw new ApiError(403, `Câu hỏi này đang treo ở ${who} - chỉ người đó trả lời được.`, "STEP_NOT_REQUESTER")
  }
  if (submitAnswer(projectId, stepId, body.session_id, payload)) return sendSuccess(res, 200, { accepted: true })

  const pending = await pendingAnswerFor(projectId, stepId, body.session_id, payload)
  if (pending.kind === "phase_interview") await resumePhaseInterview(projectId, stepId, userId, pending, payload)
  else await resumeWaitingStep(projectId, stepId, userId, pending, payload)
  return sendSuccess(res, 200, { accepted: true })
})

// ─── POST /steps/:stepId/gate ───────────────────────────────────────

export const gateStep = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId, mode } = await authorize(req)
  assertNotMode1(mode, "steps") // mode 1 v3: Flow 1 không có step (BPMN)
  const stepId = req.params.stepId as string
  const body = parse(gateRequestSchema, req.body)
  // Accept ở S-9.5 là ký baseline 1.0 (UC-39) — chỉ Lead; Analyst nộp cho Lead duyệt (UC-38, `POST /baseline/submit`)
  const signsBaseline = (body.action === "accept" || body.action === "accept_as_is") && getStep(stepId).template_id === SIGN_OFF_STEP
  if (signsBaseline && req.orgContext?.role !== "lead") {
    throw new ApiError(403, "Chỉ Lead ký được baseline. Hãy nộp baseline để Lead duyệt.", "ORG_ROLE_FORBIDDEN")
  }
  // Lead ký baseline (S-9.5) là chính việc duyệt bản đang chờ ⇒ không khoá; mọi hành động cổng khác thì khoá
  if (!signsBaseline) await assertProjectUnlocked(projectId)
  await requirePipelineSession(projectId, body.session_id)

  const input: GateInput = {
    action: body.action,
    base_version: body.base_version,
    ...(body.note === undefined ? {} : { note: body.note }),
    ...(body.function_id === undefined ? {} : { function_id: body.function_id })
  }

  // Tin cổng phải đọc TRƯỚC khi chốt: `gate` dọn lượt chạy nên sau đó không còn gì để lấy ra
  const gateMessage = gateMessageOfRun(await getRunState(projectId, stepId))
  // FLF-260: ghi chú cổng và chữ của chip ("Đúng rồi, đi tiếp") không phải tin để đoán ngôn ngữ ⇒ không truyền `message`:
  // ngôn ngữ phiên ⇒ tài khoản ⇒ tiếng Việt. Lời xác nhận sau revision và lượt soạn lại nói theo ngôn ngữ đó.
  const replyLanguage = await replyLanguageForSessionId({ projectId, sessionId: body.session_id, userId })

  try {
    const result = await gate(projectId, stepId, userId, input, { replyLanguage })
    // Cả hai vế của một lượt duyệt vào lịch sử chat: tin cổng AI vừa nói, rồi tới thao tác của user. Thẻ cổng do
    // FE dựng từ lượt chạy đang sống nên chốt xong là biến mất — thiếu vế đầu thì đọc lại chỉ thấy "Đúng rồi, đi
    // tiếp" đứng một mình, biết đã duyệt mà không biết duyệt cái gì.
    if (gateMessage) await recordAiMessage(projectId, body.session_id, stepId, gateMessage)
    await recordUserMessage(projectId, body.session_id, stepId, gateActionText(input))
    return sendSuccess(res, 200, result)
  } catch (err) {
    if (err instanceof GateLimitError) return sendError(res, err.statusCode, err.code, err.message, err.details)
    // BUG-01: Accept ở S-9.5 ký baseline — còn cờ đỏ thì trả đúng danh sách cờ đang chặn để gate hiện ra
    if (err instanceof BaselineBlockedError) {
      return sendError(res, err.statusCode, err.code, err.message, {
        flags: err.flags.map(({ id, rule_id, section_id, target_id, message, remediation_step }) => ({
          id,
          rule_id,
          section_id,
          target_id,
          message,
          remediation_step
        }))
      })
    }
    throw err
  }
})

// ─── run-state (WP-4: khôi phục sau reload, huỷ lượt) ───────────────

/**
 * `alive` = lượt còn tiếp tục được. `running` ⇒ khoá còn hiệu lực (hết hạn nghĩa là chết giữa chừng). `waiting_answer`
 * nhả khoá để user trả lời lúc nào cũng được (FLF-222) ⇒ sống khi còn `pending_answer`; tính theo khoá thì mọi lượt chờ
 * đều "chết" và FE báo "Lượt chạy bị gián đoạn" ngay khi AI hỏi thêm sau một lượt trả lời.
 */
const isAlive = (doc: RunStateDoc): boolean => {
  if (doc.status === "running") return new Date(doc.locked_until).getTime() > Date.now()
  if (doc.status === "waiting_answer") return doc.pending_answer != null || new Date(doc.locked_until).getTime() > Date.now()
  return true
}
/** Tên hiển thị của người khởi động lượt — "<ai> đang trả lời câu hỏi" (BF §3.2). */
const runnerName = async (userId: string | null): Promise<string | null> => {
  if (!userId || !mongoose.isValidObjectId(userId)) return null
  const user = await User.findById(userId).select("name email").lean()
  return user?.name || user?.email || null
}

const toRunStateResponse = async (doc: RunStateDoc): Promise<Record<string, unknown>> => ({
  by: doc.by,
  by_name: await runnerName(doc.by),
  step_id: doc.step_id,
  run_id: doc.run_id,
  status: doc.status,
  stage: doc.stage,
  detail_vi: doc.detail_vi,
  batch: doc.batch,
  started_at: doc.started_at,
  last_event_at: doc.last_event_at,
  alive: isAlive(doc),
  questions: doc.questions,
  gate_payload: doc.gate_payload,
  phase_gate: doc.phase_gate,
  events: doc.events,
  error: doc.error,
  paused_reason: doc.paused_reason
})

/**
 * GET /run-estimate?scope=unit|all&from= — FLF-332: số credit ước tính cho lượt chạy liền sắp tới (thẻ xác nhận credit,
 * cổng cứng business-flow §1.2) kèm credit khả dụng của ví org.
 */
export const getRunEstimate = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId, mode } = await authorize(req)
  assertNotMode1(mode, "steps")
  const query = runEstimateQuerySchema.parse(req.query)
  return sendSuccess(res, 200, await runEstimate(projectId, userId, { scope: query.scope, from: query.from ?? null, scope_kind: query.scope_kind ?? null }))
})

/**
 * POST /run-estimate/ack — FLF-466 P08: user xác nhận credit sau Approve Brief / chốt danh sách màn / thêm màn. Server chặn step
 * thuộc phạm vi (409 CREDIT_ACK_REQUIRED) tới khi gọi endpoint này; không đồng ý ⇒ không gọi, tiến độ giữ.
 */
export const ackRunEstimate = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId, mode } = await authorize(req)
  assertNotMode1(mode, "steps")
  return sendSuccess(res, 200, await acknowledgeCredit(projectId, userId))
})

// ─── FLF-337: mức duyệt / không hỏi lại / thay đổi tự qua ─────────

const projectOp = async (projectId: string, userId: string, path: string, value: unknown, reason: string): Promise<number> => {
  const record = await spineRepository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  const applied = await applyTransaction(projectId, { base_version: record.spine_version, ops: [{ op: "set", path, value }], by: userId, step_id: null, reason })
  return applied.spine_version
}

/** PATCH /review-mode — đổi mức duyệt ở mọi mode (mode 1 sau baseline `/changes` bị chặn CHANGE_REQUIRES_CR); áp từ bước / CR kế. */
export const setReviewMode = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await authorize(req)
  const body = parseInput(reviewModeRequestSchema, req.body)
  const spine_version = await projectOp(projectId, userId, "project.review_mode", body.review_mode, "[C] đổi mức duyệt")
  return sendSuccess(res, 200, { review_mode: body.review_mode, spine_version })
})

/** PATCH /skip-confirm-sections — "Chấp nhận, không hỏi lại phần này" / bật lại. */
export const patchSkipConfirmSections = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await authorize(req)
  const body = parseInput(skipConfirmSectionsRequestSchema, req.body)
  const record = await spineRepository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  const next = new Set(record.project.skip_confirm_sections ?? [])
  for (const id of body.add ?? []) next.add(id)
  for (const id of body.remove ?? []) next.delete(id)
  const skip_confirm_sections = [...next]
  const applied = await applyTransaction(projectId, {
    base_version: record.spine_version,
    ops: [{ op: "set", path: "project.skip_confirm_sections", value: skip_confirm_sections }],
    by: userId,
    step_id: null,
    reason: body.add?.length ? "[C] chấp nhận, không hỏi lại phần này" : "[C] hỏi lại phần đã tắt"
  })
  return sendSuccess(res, 200, { skip_confirm_sections, spine_version: applied.spine_version })
})

/** GET /auto-passed — thay đổi AI tự qua kèm "chưa xem" theo người gọi (không chặn gì). */
export const getAutoPassed = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await authorize(req)
  return sendSuccess(res, 200, await listAutoPassed(projectId, userId))
})

/** POST /auto-passed/seen — đánh dấu đã xem (`ids` rỗng ⇒ tất cả). */
export const markAutoPassedSeenController = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await authorize(req)
  const body = parseInput(autoPassedSeenRequestSchema, req.body ?? {})
  return sendSuccess(res, 200, { unseen: await markAutoPassedSeen(projectId, userId, body.ids ?? []) })
})

export const getStepRunState = catchAsync(async (req: Request, res: Response) => {
  const { projectId } = await authorize(req)
  const doc = await getRunState(projectId, req.params.stepId as string)
  return sendSuccess(res, 200, doc ? await toRunStateResponse(doc) : null)
})

export const getActiveRunState = catchAsync(async (req: Request, res: Response) => {
  const { projectId } = await authorize(req)
  const doc = await getActiveRun(projectId)
  return sendSuccess(res, 200, doc ? await toRunStateResponse(doc) : null)
})

export const cancelStepRun = catchAsync(async (req: Request, res: Response) => {
  const { projectId } = await authorize(req)
  const body = parse(cancelRunRequestSchema, req.body ?? {})
  const result = await cancelRun(projectId, req.params.stepId as string, body.run_id)
  return sendSuccess(res, 200, result)
})

// ─── POST /resume ───────────────────────────────────────────────────

export const resumeProjectController = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId, mode } = await authorize(req)
  assertNotMode1(mode, "steps") // mode 1 v3: Flow 1 không có step (BPMN)
  await assertProjectUnlocked(projectId)
  const result = await resumeProject(projectId, userId)
  return sendSuccess(res, 200, result)
})
