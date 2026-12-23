/**
 * run-state.service.ts
 * ─────────────────────────────────────────────────────────────────
 * Khoá step + trạng thái lượt chạy, lưu ở Mongo (`step_runs`) — FLF-177 fix-plan WP-4.
 *
 * BUG-05 (khoá kẹt 15–20 phút): khoá cũ là `Set` trong bộ nhớ, chỉ nhả ở `finally` của lượt chạy. SSE đóng
 * lúc model đang soạn ⇒ step bị khoá tới khi lượt gọi kết thúc, user không có cách nào gỡ. Khoá mới có
 * **TTL + heartbeat**: còn chạy thì cứ mỗi nhịp lại gia hạn `locked_until`; lượt chết thì khoá tự hết hạn
 * sau `LOCK_TTL_MS`, và lượt mới chiếm lại được. Khoá nằm ở DB nên nhiều instance BE cũng đúng.
 *
 * BUG-07 (reload mất gate/câu hỏi): mỗi sự kiện cập nhật `stage`, `questions`, `gate_payload` vào chính
 * dòng đó, nên `GET /steps/:id/run-state` dựng lại được màn hình mà không tốn thêm credit.
 *
 * Huỷ lượt: `POST /steps/:id/cancel` đánh dấu `cancelled` và abort `AbortController` của lượt (nếu lượt
 * đang chạy trong tiến trình này) — runner thấy `signal.aborted` và dừng trước lượt gọi model kế tiếp.
 */

import { randomUUID } from "node:crypto"
import mongoose from "mongoose"
import { RUN_PAUSE_REASONS, StepRun, type RunPauseReason, type RunStage, type RunStatus } from "./run-state.model.js"
import { isAiErrorCode } from "./pipeline-error-code.js"

export type { RunStage, RunStatus }
import { ApiError } from "../../shared/utils/api-error.js"
import { RUN_CANCELLED_REASON, STEP_NOT_RUNNABLE } from "./step-runner.errors.js"
import type { ModelQuestion } from "./question-shape.js"
import { isPhaseUnit, isRegisteredStep } from "./step-registry.js"
import { Project } from "../project/project.model.js"
import { CreditWallet } from "../credits/credit-wallet.model.js"

/** Lỗi cuối của lượt; hết credit thì kèm `meta: { cost, available }` (FLF-537). */
export type RunError = { code: string; message: string; meta?: { cost: number; available: number } }

/** Khoá hết hạn sau ngần này nếu không có nhịp heartbeat nào — lượt chết không giữ step quá lâu. */
export const LOCK_TTL_MS = 45_000
/** Nhịp gia hạn khoá (và phát `heartbeat` cho FE). */
export const HEARTBEAT_MS = 10_000

const STALE_STATUSES: readonly RunStatus[] = ["done", "interrupted", "cancelled"]

/** `locked_until` của lượt đã nhả khoá (kết thúc, huỷ, hoặc đang chờ trả lời). */
const RELEASED = new Date(0)

/**
 * Lượt đang chờ trả lời, lưu ở DB để `/answer` chạy tiếp được khi không còn Promise trong bộ nhớ (FE reload,
 * BE restart). `asked[i]` là câu `Q${i + 1}` đã gửi FE. Nội bộ — không trả qua `GET /run-state`.
 */
export interface PendingAnswerState {
  /** `step`: Elicit của một bước; `phase_interview`: lượt hỏi gộp đầu giai đoạn (`unit` = `S-4`, `S-5@S03`). */
  kind: "step" | "phase_interview"
  unit: string
  session_id: string
  asked: (ModelQuestion & { topic_key: string })[]
  /** Câu trả lời/ngữ cảnh đưa vào lượt soạn TRƯỚC khi hỏi (sổ quyết định + transcript). */
  base_answers_text: string
  /** Lời AI của lượt phỏng vấn giai đoạn — chỉ ghi vào transcript sau khi có câu trả lời nên phải giữ lại. */
  reply?: string
  /**
   * Lúc đặt các câu đang chờ (ISO). Lượt chat trả lời nạp tài liệu tải lên SAU lúc này (đính kèm cùng câu trả lời) — tài liệu
   * cũ hơn đã có ở lượt hỏi. Trạng thái lưu trước khi có trường này ⇒ nạp mọi tài liệu của bước.
   */
  asked_at?: string
}

export interface RunStateDoc {
  projectId: string
  step_id: string
  run_id: string
  session_id: string | null
  /** userId người khởi động lượt (BF §3.2: câu hỏi đang chờ treo ở người này). */
  by: string | null
  status: RunStatus
  stage: RunStage
  detail_vi: string | null
  batch: { i: number; n: number } | null
  started_at: string
  last_event_at: string
  locked_until: string
  questions: unknown[] | null
  gate_payload: unknown | null
  /** Sự kiện `phase_gate` (cổng chốt cuối giai đoạn); null với bước lẻ hoặc bước im. */
  phase_gate: unknown | null
  events: unknown[]
  error: RunError | null
  /** FLF-332: `ai_error` ⇒ lượt gãy vì AI lỗi, bước tạm dừng chờ "Thử lại ngay / Để sau". */
  paused_reason: RunPauseReason | null
  pending_answer: PendingAnswerState | null
}

const toDoc = (raw: Record<string, unknown>): RunStateDoc => ({
  projectId: String(raw.projectId),
  step_id: String(raw.step_id),
  run_id: String(raw.run_id),
  session_id: raw.session_id === null || raw.session_id === undefined ? null : String(raw.session_id),
  by: raw.by === null || raw.by === undefined ? null : String(raw.by),
  status: raw.status as RunStatus,
  stage: raw.stage as RunStage,
  detail_vi: (raw.detail_vi as string | null) ?? null,
  batch: (raw.batch as { i: number; n: number } | null) ?? null,
  started_at: new Date(raw.started_at as string).toISOString(),
  last_event_at: new Date(raw.last_event_at as string).toISOString(),
  locked_until: new Date(raw.locked_until as string).toISOString(),
  questions: (raw.questions as unknown[] | null) ?? null,
  gate_payload: raw.gate_payload ?? null,
  phase_gate: raw.phase_gate ?? null,
  events: (raw.events as unknown[] | null) ?? [],
  error: (raw.error as RunError | null) ?? null,
  paused_reason: (raw.paused_reason as RunPauseReason | null | undefined) ?? null,
  pending_answer: (raw.pending_answer as PendingAnswerState | null | undefined) ?? null
})

const asObjectId = (projectId: string): mongoose.Types.ObjectId | string =>
  mongoose.isValidObjectId(projectId) ? new mongoose.Types.ObjectId(projectId) : projectId

type RunFilter = Record<string, unknown>

// ─── kho trong bộ nhớ khi chưa nối Mongo ────────────────────────
//
// Test `unit` (vitest project `unit`) chạy step thật với repository giả và KHÔNG nối Mongo. Khoá step là
// hạ tầng của runner, không phải thứ mỗi test phải tự mock, nên khi không có kết nối thì dùng một kho
// trong bộ nhớ với đúng ngữ nghĩa (một tiến trình). Integration/production luôn có kết nối ⇒ dùng
// collection thật và khoá đúng cả khi chạy nhiều instance.

const memory = new Map<string, Record<string, unknown>>()
const memoryKey = (projectId: string, stepId: string): string => `${projectId}::${stepId}`
const useMemory = (): boolean => mongoose.connection.readyState !== 1

/** Test dùng để cô lập giữa các ca. */
export const resetMemoryRuns = (): void => memory.clear()

// ─── abort in-process ───────────────────────────────────────────

const activeAborts = new Map<string, AbortController>()

export const registerAbort = (runId: string, controller: AbortController): void => {
  activeAborts.set(runId, controller)
}

export const unregisterAbort = (runId: string): void => {
  activeAborts.delete(runId)
}

/** Số lượt đang chạy trong tiến trình này — test dùng để chắc chắn không rò AbortController. */
export const activeRunCount = (): number => activeAborts.size

// ─── khoá ───────────────────────────────────────────────────────

export interface AcquireOptions {
  sessionId?: string | null
  by?: string
  stage?: RunStage
  detail_vi?: string | null
}

const lockedMessage = (doc: RunStateDoc): string => {
  const since = new Date(doc.started_at).toLocaleTimeString("vi-VN", { hour: "2-digit", minute: "2-digit" })
  return `Bước ${doc.step_id} đang chạy ở lượt trước (bắt đầu ${since}) - huỷ lượt đó rồi chạy lại`
}

/**
 * Chiếm khoá của step. Lượt cũ còn sống (heartbeat chưa quá hạn) ⇒ 409 STEP_NOT_RUNNABLE kèm giờ bắt đầu
 * để FE mời user huỷ lượt cũ. Lượt cũ đã chết (mất SSE, tiến trình restart) ⇒ chiếm lại, không phải chờ.
 */
export const acquireRun = async (projectId: string, stepId: string, options: AcquireOptions = {}): Promise<RunStateDoc> => {
  const now = new Date()
  const runId = randomUUID()
  const fresh = {
    run_id: runId,
    session_id: options.sessionId ?? null,
    by: options.by ?? null,
    status: "running" as RunStatus,
    stage: options.stage ?? "intake",
    detail_vi: options.detail_vi ?? null,
    batch: null,
    started_at: now,
    last_event_at: now,
    locked_until: new Date(now.getTime() + LOCK_TTL_MS),
    questions: null,
    gate_payload: null,
    phase_gate: null,
    events: [],
    error: null,
    paused_reason: null,
    pending_answer: null
  }

  const filter: RunFilter = {
    projectId: asObjectId(projectId),
    step_id: stepId,
    $or: [{ status: { $in: [...STALE_STATUSES] } }, { locked_until: { $lt: now } }]
  }
  if (useMemory()) {
    const key = memoryKey(projectId, stepId)
    const current = memory.get(key)
    const free = !current || STALE_STATUSES.includes(current.status as RunStatus) || new Date(current.locked_until as Date).getTime() < now.getTime()
    if (!free) throw new ApiError(409, lockedMessage(toDoc(current)), STEP_NOT_RUNNABLE)
    const doc = { projectId, step_id: stepId, ...fresh }
    memory.set(key, doc)
    return toDoc(doc)
  }

  const taken = await StepRun.findOneAndUpdate(filter as never, { $set: fresh }, { new: true }).lean()
  if (taken) return toDoc(taken as Record<string, unknown>)

  try {
    const created = await StepRun.create({ projectId: asObjectId(projectId), step_id: stepId, ...fresh })
    return toDoc(created.toObject() as Record<string, unknown>)
  } catch (err) {
    // Dòng đã tồn tại ⇒ có lượt khác đang giữ khoá (hoặc vừa hết hạn trong tích tắc — thử chiếm một lần nữa)
    if (!(err instanceof Error) || !("code" in err) || (err as { code?: number }).code !== 11000) throw err
    const retaken = await StepRun.findOneAndUpdate(filter as never, { $set: fresh }, { new: true }).lean()
    if (retaken) return toDoc(retaken as Record<string, unknown>)
    const current = await getRunState(projectId, stepId)
    throw new ApiError(409, current ? lockedMessage(current) : `Bước ${stepId} đang chạy ở một request khác`, STEP_NOT_RUNNABLE)
  }
}

export interface PatchRun {
  stage?: RunStage
  status?: RunStatus
  detail_vi?: string | null
  batch?: { i: number; n: number } | null
  questions?: unknown[] | null
  gate_payload?: unknown | null
  phase_gate?: unknown | null
  error?: RunError | null
  pending_answer?: PendingAnswerState | null
  /** Nhả khoá ngay (lượt chuyển sang chờ trả lời) thay vì gia hạn. */
  release?: boolean
  /** Sự kiện SSE rút gọn để dựng lại nhật ký sau reload. */
  appendEvent?: unknown
}

const PATCH_KEYS = ["stage", "status", "detail_vi", "batch", "questions", "gate_payload", "phase_gate", "error", "pending_answer"] as const

/** Số sự kiện giữ lại cho một lượt — đủ dựng lại nhật ký, không phình document. */
export const MAX_KEPT_EVENTS = 100

/** Lượt đã kết thúc — khoá đã nhả, không được gia hạn lại. */
const TERMINAL_STATUSES = ["gate", "done", "interrupted", "cancelled"] as const satisfies readonly RunStatus[]

/**
 * Cập nhật lượt chạy + gia hạn khoá. Chỉ ghi khi `run_id` khớp: lượt cũ đã bị chiếm khoá thì mọi cập nhật
 * của nó rơi vào hư không thay vì đè lên lượt mới. Trả `false` khi lượt không còn là chủ khoá.
 *
 * Cũng bỏ qua khi lượt ĐÃ kết thúc: `tracker.emit`/`tracker.stage` gọi hàm này kiểu bắn-và-quên, nên một
 * lượt touch của sự kiện cuối có thể về đích SAU `finishRun` và gia hạn lại khoá vừa nhả — bước kế tiếp
 * (hoặc chính cổng chốt) nhận "bước đang chạy ở lượt trước" và phải chờ hết TTL. Cùng lý do, lượt đã nhả khoá
 * (đang chờ trả lời) chỉ nhận cập nhật có `status` — một nhịp trễ không được giành lại khoá cho lượt chờ. Lượt người dùng
 * đã huỷ thì không nhận cập nhật nào nữa.
 */
export const touchRun = async (projectId: string, stepId: string, runId: string, patch: PatchRun = {}): Promise<boolean> => {
  const now = new Date()
  const set: Record<string, unknown> = { last_event_at: now, locked_until: patch.release ? RELEASED : new Date(now.getTime() + LOCK_TTL_MS) }
  for (const key of PATCH_KEYS) {
    if (patch[key] !== undefined) set[key] = patch[key]
  }
  const update: Record<string, unknown> = { $set: set }
  if (patch.appendEvent !== undefined) update.$push = { events: { $each: [patch.appendEvent], $slice: -MAX_KEPT_EVENTS } }

  if (useMemory()) {
    const doc = memory.get(memoryKey(projectId, stepId))
    if (!doc || doc.run_id !== runId || doc.status === "cancelled") return false
    if (patch.status === undefined && ((TERMINAL_STATUSES as readonly string[]).includes(String(doc.status)) || new Date(doc.locked_until as Date).getTime() <= RELEASED.getTime())) return false
    Object.assign(doc, set)
    if (patch.appendEvent !== undefined) doc.events = [...((doc.events as unknown[]) ?? []), patch.appendEvent].slice(-MAX_KEPT_EVENTS)
    return true
  }

  const result = await StepRun.updateOne(
    { projectId: asObjectId(projectId), step_id: stepId, run_id: runId, ...(patch.status === undefined ? { status: { $nin: TERMINAL_STATUSES as unknown as RunStatus[] }, locked_until: { $gt: RELEASED } } : { status: { $ne: "cancelled" } }) },
    update
  )
  return result.matchedCount > 0
}

/**
 * Kết thúc lượt: nhả khoá (đặt `locked_until` về quá khứ) và ghi trạng thái cuối. Lượt đã xong không còn chờ trả lời.
 * Lượt người dùng đã huỷ giữ nguyên `cancelled`: chính lượt bị ngắt còn chạy tới đây với lỗi của lệnh ngắt, ghi đè thì mở
 * lại trang thấy "hệ thống gặp lỗi" cho một việc họ tự dừng.
 */
export const finishRun = async (projectId: string, stepId: string, runId: string, status: RunStatus, patch: PatchRun = {}): Promise<void> => {
  const set: Record<string, unknown> = { status, last_event_at: new Date(), locked_until: RELEASED, pending_answer: null }
  for (const key of ["stage", "detail_vi", "questions", "gate_payload", "phase_gate", "error"] as const) {
    if (patch[key] !== undefined) set[key] = patch[key]
  }
  // FLF-332: gãy vì AI lỗi ⇒ bước tạm dừng "để sau" (mở lại trang vẫn thấy banner); lý do khác ⇒ không phải tạm dừng
  // FLF-537: gãy vì hết credit ⇒ tạm dừng "credits": phần bước đã viết được giữ (resume không revert), nạp xong bấm Chạy tiếp
  set.paused_reason =
    status !== "interrupted" ? null : isAiErrorCode(patch.error?.code) ? "ai_error" : patch.error?.code === CREDIT_ERROR_CODE ? "credits" : null
  if (useMemory()) {
    const doc = memory.get(memoryKey(projectId, stepId))
    if (doc && doc.run_id === runId && doc.status !== "cancelled") Object.assign(doc, set)
  } else {
    await StepRun.updateOne({ projectId: asObjectId(projectId), step_id: stepId, run_id: runId, status: { $ne: "cancelled" } }, { $set: set })
  }
  unregisterAbort(runId)
}

/**
 * Lượt chờ trả lời mất người nghe (đóng kết nối, hết giờ chờ): giữ nguyên `waiting_answer` + câu hỏi +
 * `pending_answer`, chỉ chắc chắn khoá đã nhả. Không đụng lượt đã bị huỷ hay đã bị lượt khác chiếm.
 */
export const detachRun = async (projectId: string, stepId: string, runId: string): Promise<void> => {
  const set = { last_event_at: new Date(), locked_until: RELEASED }
  if (useMemory()) {
    const doc = memory.get(memoryKey(projectId, stepId))
    if (doc && doc.run_id === runId && doc.status === "waiting_answer") Object.assign(doc, set)
  } else {
    await StepRun.updateOne({ projectId: asObjectId(projectId), step_id: stepId, run_id: runId, status: "waiting_answer" }, { $set: set })
  }
  unregisterAbort(runId)
}

export const getRunState = async (projectId: string, stepId: string): Promise<RunStateDoc | null> => {
  if (useMemory()) {
    const doc = memory.get(memoryKey(projectId, stepId))
    return doc ? toDoc(doc) : null
  }
  const doc = await StepRun.findOne({ projectId: asObjectId(projectId), step_id: stepId }).lean()
  return doc ? toDoc(doc as Record<string, unknown>) : null
}

/**
 * Lượt còn sống của dự án (pill "đang chạy nền" khôi phục sau khi mở lại trang). Lượt của step đã rời registry
 * (B-0.4, FLF-221) coi như stale: project cũ đứng ở cổng B-0.4 không được dựng lại cổng của một step không còn chạy được.
 *
 * Chủ của một lượt là id bước HOẶC đơn vị giai đoạn: lượt phỏng vấn mở đầu giai đoạn hỏi gộp cho cả giai đoạn nên
 * không thuộc bước nào. Lọc mỗi `isRegisteredStep` thì lượt đó bị bỏ, và rớt kết nối giữa lúc nó đang chờ là user
 * mở lại trang không thấy câu nào — câu vẫn nằm trong run-state, chỉ không ai lấy ra được.
 */
const CREDIT_ERROR_CODE = "INSUFFICIENT_CREDIT"
const isPausedReason = (value: unknown): boolean => (RUN_PAUSE_REASONS as readonly unknown[]).includes(value)

export const getActiveRun = async (projectId: string): Promise<RunStateDoc | null> => {
  // FLF-332: lượt gãy vì AI lỗi vẫn "sống" với người dùng — bước tạm dừng chờ Thử lại ngay / Để sau, mở lại trang phải thấy
  const liveOrPaused = (d: Record<string, unknown>): boolean => !STALE_STATUSES.includes(d.status as RunStatus) || isPausedReason(d.paused_reason)
  const docs = useMemory()
    ? [...memory.values()]
        .filter((d) => String(d.projectId) === projectId && liveOrPaused(d))
        .sort((a, b) => new Date(b.last_event_at as Date).getTime() - new Date(a.last_event_at as Date).getTime())
        .slice(0, 5)
    : ((await StepRun.find({ projectId: asObjectId(projectId), $or: [{ status: { $nin: [...STALE_STATUSES] } }, { status: "interrupted", paused_reason: { $in: [...RUN_PAUSE_REASONS] } }] } as never)
        .sort({ last_event_at: -1 })
        .limit(5)
        .lean()) as Record<string, unknown>[])
  const candidates = docs.map(toDoc).filter((d) => isRegisteredStep(d.step_id) || isPhaseUnit(d.step_id))
  const alive = candidates.find((d) => d.status !== "interrupted" && (d.status !== "running" || new Date(d.locked_until).getTime() > Date.now()))
  if (alive) return alive
  // Lượt tạm dừng chỉ được trả khi không còn lượt nào đang sống (FLF-332). Hết credit mà ví nay đã đủ ⇒ thôi coi là dừng (FLF-537)
  for (const d of candidates) {
    if (d.status !== "interrupted" || !isPausedReason(d.paused_reason)) continue
    if (d.paused_reason === "credits" && !(await walletStillShort(projectId, d.error))) continue
    return d
  }
  return null
}

/** Ví của tổ chức sở hữu dự án còn thiếu cho lượt đã gãy (không biết số cần ⇒ coi là thiếu khi còn < 1). Không đọc được ⇒ vẫn coi là thiếu. */
const walletStillShort = async (projectId: string, error: RunError | null): Promise<boolean> => {
  if (useMemory()) return true
  try {
    const project = (await Project.findById(projectId, { organizationId: 1 }).lean()) as { organizationId?: unknown } | null
    if (!project?.organizationId) return true
    const wallet = await CreditWallet.findOne({ organizationId: project.organizationId }).lean()
    const available = wallet ? wallet.balance - wallet.reserved : 0
    return available < Math.max(1, error?.meta?.cost ?? 1)
  } catch {
    return true
  }
}

/** Gửi Lead duyệt khi còn lượt soạn đang chạy. */
export const SUBMIT_STEP_RUNNING = "SUBMIT_STEP_RUNNING"

/**
 * Gửi Lead duyệt (baseline / gói) khi có lượt đang soạn ⇒ lượt đó ghi tiếp sau lúc nộp, Lead ký một bản khác bản đã nộp.
 * Chỉ chặn lượt đang chạy thật (khoá còn hạn); lượt chờ trả lời / chờ cổng đã bị khoá nội dung chặn ở `/answer`, `/gate`.
 */
export const assertNoRunningStep = async (projectId: string): Promise<void> => {
  const run = await getActiveRun(projectId)
  if (run?.status === "running" && new Date(run.locked_until).getTime() > Date.now()) {
    throw new ApiError(409, `Bước ${run.step_id} đang soạn - chờ bước xong hoặc huỷ lượt đó rồi gửi duyệt`, SUBMIT_STEP_RUNNING)
  }
}

/** Step đang thật sự chạy (khoá còn hiệu lực) — resume không được revert nội dung đang được ghi. */
export const isStepRunning = async (projectId: string, stepId: string): Promise<boolean> => {
  const doc = await getRunState(projectId, stepId)
  return doc !== null && doc.status === "running" && new Date(doc.locked_until).getTime() > Date.now()
}

/**
 * Step đang chờ user — chờ trả lời (lượt chờ còn trả lời được qua `/answer`, FLF-222) hoặc đã soạn xong và chờ duyệt ở
 * cổng chốt. Không phải "bỏ dở": resume revert nó thì chính việc mở lại trang xoá mất nội dung user sắp duyệt, rồi thẻ
 * cổng dựng lại từ run-state thành thẻ cũ (FLF-221).
 */
export const isAwaitingUser = async (projectId: string, stepId: string): Promise<boolean> => {
  const doc = await getRunState(projectId, stepId)
  if (doc === null) return false
  return (doc.status === "waiting_answer" && doc.pending_answer !== null) || doc.status === "gate"
}

/**
 * Bước dừng vì hết credit (FLF-537): không phải "bỏ dở" — resume không revert phần đã viết, nạp xong chạy lại bước tiếp từ nội
 * dung đang có.
 */
export const isCreditPaused = async (projectId: string, stepId: string): Promise<boolean> => {
  const doc = await getRunState(projectId, stepId)
  return doc !== null && doc.status === "interrupted" && doc.paused_reason === "credits"
}

export interface CancelResult {
  cancelled: boolean
  run_id: string | null
}

/**
 * Huỷ lượt đang chạy: abort lượt gọi model (nếu chạy trong tiến trình này) rồi nhả khoá. Lượt chạy ở
 * instance khác không abort được từ đây, nhưng khoá đã nhả nên user chạy lại được ngay — lượt cũ sẽ tự
 * dừng ở lần `touchRun` kế tiếp vì không còn là chủ khoá.
 */
export const cancelRun = async (projectId: string, stepId: string, runId?: string): Promise<CancelResult> => {
  const current = await getRunState(projectId, stepId)
  if (!current || STALE_STATUSES.includes(current.status)) return { cancelled: false, run_id: current?.run_id ?? null }
  if (runId && runId !== current.run_id) return { cancelled: false, run_id: current.run_id }

  activeAborts.get(current.run_id)?.abort(RUN_CANCELLED_REASON)
  unregisterAbort(current.run_id)
  const cancelled = { status: "cancelled" as RunStatus, last_event_at: new Date(), locked_until: RELEASED, questions: null, pending_answer: null, error: null, paused_reason: null }
  if (useMemory()) {
    const doc = memory.get(memoryKey(projectId, stepId))
    if (doc) Object.assign(doc, cancelled)
  } else {
    await StepRun.updateOne({ projectId: asObjectId(projectId), step_id: stepId, run_id: current.run_id }, { $set: cancelled })
  }
  return { cancelled: true, run_id: current.run_id }
}

/** Dọn lượt chạy của một dự án (test, hoặc xoá dự án). */
export const clearRuns = async (projectId: string): Promise<void> => {
  if (useMemory()) {
    for (const [key, doc] of memory) if (String(doc.projectId) === projectId) memory.delete(key)
    return
  }
  await StepRun.deleteMany({ projectId: asObjectId(projectId) })
}
