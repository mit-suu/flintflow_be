/**
 * gate.service.ts
 * ─────────────────────────────────────────────────────────────────
 * 4 hành động cổng chốt (Phases §3, `assets/skills/action/gate-check/SKILL.md`): accept, revision,
 * regenerate, accept_as_is. Trần 8 lượt gọi model/step, 3 regenerate/step — xem `meter.service.ts`.
 *
 * `POST /steps/:stepId/gate` KHÔNG stream (khác `/run`): mọi việc chạy đồng bộ, trả `gateResponseSchema`.
 * `revision`/`regenerate` tái dùng `runDraftPhase`/`runRenderReviewPhase` của `step-runner.service.ts`
 * với `emit` no-op.
 *
 * FLF-177 BUG-01: Accept ở S-9.5 **ký baseline luôn** (trước đây gate chỉ đánh dấu step accepted, còn
 * `POST /baseline` không được client nào gọi ở mode FlintFlow ⇒ `baselines: []` sau khi đi hết quy trình).
 * Còn cờ đang chặn (`flag-blocking.ts`) ⇒ `BaselineBlockedError` (422 BASELINE_BLOCKED kèm danh sách cờ), step giữ nguyên
 * trạng thái để user xử lý cờ rồi Accept lại.
 *
 * B7 (F6, review T13): step đã `accepted` được PHÉP quay lại qua `revision`/`regenerate` — chuyển
 * `status = revision_requested`, reset `first_seq/last_seq/accepted_at` (vòng mới, F1) rồi mới redraft.
 * `accept`/`accept_as_is` trên step đã accepted vẫn bị chặn (vô nghĩa — step đã ở đích).
 */

import { applyTransaction, revertRange } from "../spine/op-engine.js"
import * as spineRepository from "../spine/spine.repository.js"
import type { Flag, Spine, SpineRecord, StepState } from "../spine/spine.types.js"
import type { Op } from "../spine/op.types.js"
import { getStep, nextStep as nextStepOf, orderedSteps } from "./step-registry.js"
import { buildStepContext, parseStepId, sectionsFedBy } from "./context-projection.js"
import * as meter from "./meter.service.js"
import {
  runDraftPhase,
  runBatchedDraft,
  runRenderReviewPhase,
  mockupIdsStaleNow,
  trackSeqRange,
  assertRangeOwnedByStep,
  CALLS_LIMIT,
  wasAcceptedBefore,
  REGENERATE_LIMIT_COUNT,
  STEP_NOT_RUNNABLE,
  defaultStepRunnerDeps,
  type StepRunnerDeps
} from "./step-runner.service.js"
import { gateActionSchema, type ChangeSummary } from "./pipeline.dto.js"
import { retireFrameOnlyAssumptionOps } from "./screen-assumptions.js"
import { hasTemplateFrames, templateFrameOps, type FramePlan } from "../spine/template-frames.js"
import { TemplateProfile } from "../import/template-profile.model.js"
import { composeStepGateMessage, gateAssumptionIdsOfRun, type GateAssumptionBrief } from "./gate-message.js"
import { acquireRun, finishRun, getRunState, type PatchRun } from "./run-state.service.js"
import type { RunStatus } from "./run-state.model.js"
import { convertAfterSignOff } from "../import/convert-from-fpt.service.js"
import { signOff, SIGN_OFF_STEP } from "./s9/baseline.service.js"
import { notify } from "../../modules/notification/notification.service.js"
import { byLanguage, type ReplyLanguage } from "../../shared/i18n/reply-language.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { recordCreditAckAfterAccept } from "./credit-ack.service.js"
import type { z } from "zod"

type GateActionKind = z.infer<typeof gateActionSchema>

export const REGENERATE_LIMIT = "REGENERATE_LIMIT"
export const CALL_LIMIT = "CALL_LIMIT"

/** Lời xác nhận sau revision khi không có gì khác để nói — theo ngôn ngữ trả lời của phiên (FLF-260). */
const REVISION_FALLBACK_MESSAGE: Readonly<Record<ReplyLanguage, string>> = { vi: "Tôi đã cập nhật lại theo ý bạn.", en: "I've updated it as you asked." }

/** FLF-482 (C2): lời sửa nằm ngoài mục bước này ghi được ⇒ lời cổng nói thật và mở Sửa tài liệu (không hứa "sẽ cập nhật"). */
const OUT_OF_SCOPE_MESSAGE: Readonly<Record<ReplyLanguage, string>> = {
  vi: "Phần này nằm ở mục khác nên bước này chưa ghi được. Tôi mở phần Sửa tài liệu để bạn xem trước thay đổi rồi mới áp dụng.",
  en: "That part lives in another section, so this step can't write it. I'm opening Edit document so you can preview the change before applying it."
}
const OUT_OF_SCOPE_TAIL: Readonly<Record<ReplyLanguage, string>> = {
  vi: "Phần còn lại nằm ở mục khác; tôi mở Sửa tài liệu để bạn xem trước thay đổi.",
  en: "The rest lives in another section; I'm opening Edit document so you can preview the change."
}
/** Lưới an toàn: lượt không ghi gì mà lời cổng vẫn hứa "sẽ cập nhật" ⇒ lời hứa suông. */
const NO_OP_PROMISE_MESSAGE: Readonly<Record<ReplyLanguage, string>> = {
  vi: "Lượt này chưa ghi gì vào tài liệu. Nếu bạn muốn đổi phần này, hãy dùng Sửa tài liệu để xem trước rồi áp dụng.",
  en: "Nothing was written to the document this time. To change this, use Edit document to preview and apply it."
}
const PROMISE_PATTERN = /(?<!\p{L})(?:sẽ|se)\s+(?:cập nhật|ghi|sửa|chỉnh|điều chỉnh|đổi|thêm|bổ sung|bỏ|xoá|xóa)|(?<!\p{L})(?:i\s+will|i['’]ll|will)\s+(?:now\s+)?(?:update|add|change|record|revise|adjust|remove|edit)/iu

/** Lời cổng hứa sửa một việc (chưa làm). Chỉ dùng khi lượt không ghi op nào và không báo ngoài phạm vi. */
export const promisesUpdate = (message: string | undefined): boolean => !!message && PROMISE_PATTERN.test(message)

/** 409 với `meta` cho FE (contract §0.3: `{ regenerate_used: 3 }` / `{ calls_used: 8 }`). */
export class GateLimitError extends ApiError {
  readonly details: Record<string, number>
  constructor(code: typeof REGENERATE_LIMIT | typeof CALL_LIMIT, message: string, details: Record<string, number>) {
    super(409, message, code)
    this.details = details
  }
}

export interface GateInput {
  action: GateActionKind
  note?: string
  base_version: number
  function_id?: string
}

export interface StepSummary {
  id: string
  phase: string
  label_vi: string
  label_en: string
  kind: "soft" | "fixed" | "loop" | "gate"
  status: StepState["status"]
  deterministic: boolean
  calls_used: number
  calls_limit: 8
  regenerate_used: number
  regenerate_limit: 3
  accepted_at: string | null
  /** Step đang chạy dở ở request khác (GET /steps); ở kết quả /gate luôn false. */
  running: boolean
}

export interface GateResult {
  step: StepSummary
  next_step: string | null
  spine_version: number
  /** Sau `revision`: lời AI xác nhận điều vừa sửa (`notes` của lượt soạn lại). */
  message_vi?: string
  /** Sau accept: bước vừa duyệt đã từng được chốt trước lượt này (chạy lại bước đã qua). Client không tự chạy tiếp quy trình. */
  rerun?: boolean
  /** FLF-482 (C2): sau `revision`, phần lời sửa bước này không ghi được ⇒ FE mở Sửa tài liệu với `instruction`. */
  route_to_change?: { instruction: string }
}

const stripRecord = ({ projectId: _projectId, ...spine }: SpineRecord): Spine => spine

const load = async (projectId: string): Promise<SpineRecord> => {
  const record = await spineRepository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  return record
}

const usageCounts = meter.roundCounts

const buildSummary = (spine: Spine, stepId: string, counts: { calls_used: number; regenerate_used: number }): StepSummary => {
  const def = getStep(stepId)
  const state = spine.steps.find((s) => s.id === stepId)
  return {
    id: stepId,
    phase: def.phase,
    label_vi: def.label_vi,
    label_en: def.label_en,
    kind: def.kind,
    status: state?.status ?? "pending",
    deterministic: def.deterministic,
    calls_used: counts.calls_used,
    calls_limit: CALLS_LIMIT,
    regenerate_used: counts.regenerate_used,
    regenerate_limit: REGENERATE_LIMIT_COUNT,
    accepted_at: state?.accepted_at ?? null,
    // Tóm tắt này dựng ở cuối `/gate`: khoá nhả ngay sau đó nên client đọc được là step đã xong
    running: false
  }
}

/**
 * Trạng thái chi tiết của màn do hai cổng của vòng S-5 quyết (T13 §4.3, T18 Phases §6.2, §9.1):
 * - `S-5.5` accept / accept_as_is ⇒ `signed_off` (màn đã mô tả xong), gỡ giả định "chỉ giữ khung" S-4.1 ghi cho màn.
 * - `S-5.1` **accept_as_is** ⇒ `placeholder` — hành động "để lại màn này": bỏ qua S-5.2…S-5.5 của màn
 *   (`step-registry.nextStep` không tính vòng của màn placeholder) nhưng GIỮ nguyên khung `functions[]`
 *   do S-4.1 sinh, nên `screen_pending_at_baseline` không bắn mà nội dung vẫn còn chỗ để quay lại.
 *   `accept_as_is` bắt buộc `note`, và mở cờ vàng `accepted_as_is` — đúng là lời giải thích "vì sao để lại".
 *
 * Vòng `@nonscreen` không có màn nào để đánh dấu.
 */
const loopScreenStatusOps = (spine: Spine, stepId: string, asIs: boolean): Op[] => {
  const step = getStep(stepId)
  if (step.loop === null || step.loop === "nonscreen") return []
  if (step.template_id === "S-5.5") {
    return [{ op: "set", path: `screens[id=${step.loop}].detail_status`, value: "signed_off" }, ...retireFrameOnlyAssumptionOps(spine, step.loop)]
  }
  if (step.template_id === "S-5.1" && asIs) return [{ op: "set", path: `screens[id=${step.loop}].detail_status`, value: "placeholder" }]
  return []
}

/**
 * FLF-413: accept S-4.1 / S-4.4 ⇒ tính năng / chức năng thật lấp khung `<<Feature Name>>` / `<<Function Name>>` của mẫu bắt buộc,
 * cùng lô accept (01 §4). Khung chức năng còn trống chỉ xoá khi S-4.4 cũng xong (S-4.4 còn sinh chức năng không màn — 03 #3).
 */
const FRAME_FILL_STEPS = new Set(["S-4.1", "S-4.4"])

const templateFramePlan = async (projectId: string, spine: Spine, stepId: string): Promise<FramePlan | null> => {
  if (!FRAME_FILL_STEPS.has(stepId) || !hasTemplateFrames(spine)) return null
  const profile = await TemplateProfile.findOne({ projectId }, { layout: 1 }).lean()
  const nonScreen = spine.steps.find((s) => s.id === "S-4.4")
  const dropEmptyFunctionFrames = stepId === "S-4.4" || !nonScreen || nonScreen.status === "accepted" || nonScreen.status === "skipped"
  return templateFrameOps(spine, { layout: profile?.layout ?? [], dropEmptyFunctionFrames })
}

/**
 * FLF-413 P4: khung bị bỏ ⇒ hướng dẫn / nguyên văn / kế hoạch step của mục đó trong TemplateProfile không còn mục để gắn; khung
 * đã lấp ⇒ bỏ nguyên văn (là chữ của mẫu).
 * `heading_map` / `layout` / `DocBlock` / `FieldAnchor` giữ (bất biến xuất: mọi heading của file mẫu phải có trong heading_map;
 * bản in bỏ heading khung theo Spine). Gọi sau lô accept — lỗi chỉ log, Spine đã đúng.
 */
const pruneDroppedFrames = async (projectId: string, plan: FramePlan | null): Promise<void> => {
  if (!plan?.dropped.length && !plan?.filled.length) return
  const ids = plan.dropped.map((d) => `${d.kind}:${d.id}`)
  // Khung đã lấp: "nguyên văn" của mục là hướng dẫn + hình mẫu của template, không phải nội dung ⇒ bỏ để bản in dựng từ Spine
  const originals = [...ids, ...plan.filled.map((f) => `${f.kind}:${f.frame}`)]
  try {
    await TemplateProfile.updateOne(
      { projectId },
      { $pull: { template_context: { section_id: { $in: ids } }, function_originals: { section_id: { $in: originals } }, "step_plan.$[].section_ids": { $in: ids } } }
    )
  } catch (err) {
    console.warn(`[gate] FLF-413: không dọn được TemplateProfile của khung đã bỏ (${(err as Error).message})`)
  }
}

const phaseFullyAccepted = (spine: Spine, phase: string): boolean =>
  orderedSteps(spine)
    .filter((s) => s.phase === phase)
    .every((s) => {
      const status = spine.steps.find((st) => st.id === s.id)?.status
      return status === "accepted" || status === "skipped"
    })

const notifyPhaseAccepted = (userId: string, phase: string): void => {
  void notify(userId, {
    type: "phase_accepted",
    // Câu lưu sẵn không mang mã giai đoạn (`S-3`) — FE dựng lại tiêu đề có tên giai đoạn từ `meta.phase` (FLF-247)
    title: "Đã hoàn tất một giai đoạn",
    body: "Mọi bước của giai đoạn này đã được duyệt. Bạn có thể chuyển sang giai đoạn tiếp theo.",
    meta: { phase }
  })
}

/** F6/B7: `accept`/`accept_as_is` chỉ trên step đang chờ gate; `revision`/`regenerate` CÒN được phép trên
 *  step đã `accepted` (quay lại step cũ — reopen). */
const requireGateable = (state: StepState | undefined, stepId: string, action: GateActionKind): StepState => {
  const gateableNow = state?.status === "in_progress" || state?.status === "revision_requested"
  const reopenable = state?.status === "accepted" && (action === "revision" || action === "regenerate")
  if (!state || (!gateableNow && !reopenable)) {
    throw new ApiError(409, `Step ${stepId} không ở trạng thái chờ gate`, STEP_NOT_RUNNABLE)
  }
  return state
}

/** F14: id cờ mới = hậu tố số LỚN NHẤT hiện có + 1 — tránh trùng id sau khi cờ cũ bị cascade xoá
 *  (đếm `flags.length + 1` có thể trùng id còn sống nếu một flag ở giữa danh sách đã bị xoá). */
const nextFlagId = (spine: Spine): string => {
  const maxSuffix = spine.flags.reduce((max, f) => {
    const m = /^FL(\d+)$/.exec(f.id)
    return m ? Math.max(max, Number(m[1])) : max
  }, 0)
  return `FL${String(maxSuffix + 1).padStart(3, "0")}`
}

const assertVersion = (record: SpineRecord, baseVersion: number): void => {
  if (record.spine_version !== baseVersion) {
    throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", spineRepository.SPINE_VERSION_CONFLICT)
  }
}

// ─── accept / accept_as_is ─────────────────────────────────────────

/**
 * Chốt một bước. Bất biến phải giữ: hàm này KHÔNG đụng `assumptions[].status` — "Đúng rồi, đi tiếp" xác nhận điều tạm hiểu ở
 * FE, không ở BE. `GateCard.tsx` gọi `onConfirmAssumptions(assumptions.map(a => a.id))` với đúng `gate_payload.new_assumptions`
 * TRƯỚC khi gửi lệnh accept, nên tập đó phải là đúng những điều tin cổng đã nói ra (`spokenAssumptionIds`, FLF-241). Điều
 * không được nói ở lại `unconfirmed`: S-9.1 gom hết, và cờ đỏ `unconfirmed_assumption` chặn ký baseline ở S-9.5.
 */
const doAccept = async (projectId: string, stepId: string, userId: string, record: SpineRecord, yellowFlagNote: string | null): Promise<number> => {
  const spine = stripRecord(record)
  const frames = await templateFramePlan(projectId, spine, stepId)
  const ops: Op[] = [
    { op: "set", path: `steps[id=${stepId}].status`, value: "accepted" },
    { op: "set", path: `steps[id=${stepId}].accepted_at`, value: new Date().toISOString() },
    ...loopScreenStatusOps(spine, stepId, yellowFlagNote !== null),
    ...(frames?.ops ?? [])
  ]

  if (yellowFlagNote !== null) {
    const nextId = nextFlagId(spine)
    const fed = sectionsFedBy(spine, stepId)
    const flag: Flag = {
      id: nextId,
      level: "yellow",
      rule_id: "accepted_as_is",
      section_id: fed[0] ?? "fixed:I",
      target_id: null,
      message: yellowFlagNote,
      remediation_step: stepId,
      opened_at_version: spine.spine_version + 1,
      resolved_at: null,
      waived_by_user: false,
      waive_reason: null,
      waived_at_version: null,
      kept_reason: null,
      kept_by: null,
      kept_at: null
    }
    ops.push({ op: "add", path: "flags[]", value: flag })
  }

  const applied = await applyTransaction(projectId, { base_version: record.spine_version, ops, by: userId, step_id: stepId, reason: yellowFlagNote ? "gate: accept_as_is" : "gate: accept" })
  await pruneDroppedFrames(projectId, frames)

  const def = getStep(stepId)
  const afterSpine = stripRecord(applied.spine)
  if (phaseFullyAccepted(afterSpine, def.phase)) notifyPhaseAccepted(userId, def.phase)

  // FLF-466 P08: Approve Brief (B-2.3) và chốt danh sách màn (S-4.1) sinh lần báo credit — server chặn tới khi user xác nhận
  const ackVersion = await recordCreditAckAfterAccept(projectId, stepId, userId)
  return ackVersion ?? applied.spine_version
}

// ─── revision / regenerate ──────────────────────────────────────────

interface SeqRange {
  startSeq: number
  existing: Pick<StepState, "first_seq" | "last_seq"> | undefined
}

/** Draft lại (revision/regenerate) + render/review; không stream (`emit` no-op — `/gate` không phải SSE).
 *  F3: cập nhật `first_seq/last_seq` theo dải change THẬT sự ghi trong lượt này (bug cũ: không cập nhật
 *  ⇒ regenerate lần 2 revert nhầm/không đủ nội dung của lần 1). */
/** Base id của step ("S-5.2@S03" ⇒ "S-5.2"); origin_step_id của giả định có thể ghi hai dạng. */
const stepBase = (id: string): string => id.split("@")[0]

/**
 * Tập ĐẦY ĐỦ giả định còn `unconfirmed` thuộc cổng của `stepId`, tính từ Spine: do chính bước sinh ra; bước cuối giai
 * đoạn thì cả giai đoạn (kể cả bước im).
 *
 * Đây là danh sách cổng CÓ THỂ nói, không phải danh sách nó ĐÃ nói — `new_assumptions` của gate_ready/phase_gate chỉ
 * giữ phần tin thực sự nói ra. Quyền sửa giả định dùng tập đầy đủ này; quyền đổi `status` thì không, nó lấy theo phần
 * đã nói (`gateAssumptionIdsOfRun`).
 */
export const gateAssumptionIdsOf = (spine: Spine, stepId: string): Set<string> => {
  const step = getStep(stepId)
  const unit = orderedSteps(spine).filter((s) => s.phase === step.phase && s.loop === step.loop)
  const terminal = unit.length > 0 && unit[unit.length - 1].id === stepId
  const origins = new Set((terminal ? unit.map((s) => s.id) : [stepId]).map(stepBase))
  return new Set(spine.assumptions.filter((a) => a.status === "unconfirmed" && origins.has(stepBase(a.origin_step_id))).map((a) => a.id))
}

/**
 * Mọi điều còn tạm hiểu của giai đoạn tới cổng cuối: dựng từ Spine (không từ bộ nhớ của lần chạy hiện tại — chạy tiếp/tải
 * lại sau khi các bước im đã chạy ở lượt trước thì bộ nhớ chỉ còn bước cuối). Đây là tập ĐẦY ĐỦ; `new_assumptions` của cổng
 * chỉ lấy phần tin thực sự nói ra (`spokenAssumptionIds`), phần dư được đếm thành một câu (FLF-241).
 */
export const phaseGateAssumptions = (spine: Spine, stepId: string): GateAssumptionBrief[] => {
  const ids = gateAssumptionIdsOf(spine, stepId)
  return spine.assumptions
    .filter((a) => ids.has(a.id))
    .map((a) => ({ id: a.id, text: a.statement, ...(a.statement_vi ? { text_vi: a.statement_vi } : {}) }))
}

/**
 * FLF-470 #6: `regenerate` ("Soạn lại") chia lô như `/run` (`runBatchedDraft`, dùng chung với
 * `step-runner.service.ts`) khi step chia lô theo function (S-5.2/S-5.4 có loop, S-7.1, S-7.3) — trước
 * đây gọi `runDraftPhase` một lượt nên dự án lớn vẫn bị cắt token như trước FLF-433. `revision` ("Tôi
 * muốn sửa") GIỮ một lượt: sửa đúng chỗ được nhắn, đầu ra nhỏ — không cần chia lô (rủi ro cắt token của
 * revision trên step rất lớn vẫn còn, chưa gặp trong log).
 */
const redraft = async (
  projectId: string,
  stepId: string,
  userId: string,
  callKind: "revision" | "regenerate",
  extra: { answers?: string; revisionRequest?: string; gateAssumptionIds?: ReadonlySet<string>; statusAssumptionIds?: ReadonlySet<string>; replyLanguage?: ReplyLanguage },
  deps: StepRunnerDeps,
  range: SeqRange
): Promise<{ spineVersion: number; notes?: string; summary: ChangeSummary[]; applied: boolean; outOfScope?: string }> => {
  const spineNow = stripRecord(await load(projectId))
  const ctx = await buildStepContext(projectId, stepId)
  const noop = (): void => {}
  // FLF-489: mockup đã lạc hậu từ trước lượt soạn lại thì bước không vẽ hộ (giống đường chạy chính)
  const mockupsStaleAtStart = await mockupIdsStaleNow(projectId, spineNow)
  let draft: { spineVersion: number; applied: boolean; summary?: ChangeSummary[]; notes?: string; outOfScope?: string }
  if (callKind === "regenerate") {
    const batched = await runBatchedDraft(projectId, stepId, ctx, spineNow, null, (batchCtx, batchSpine) =>
      runDraftPhase(projectId, stepId, batchCtx, batchSpine, userId, callKind, noop, deps, extra)
    )
    draft = { spineVersion: batched.spineVersion, applied: batched.wroteOps, summary: batched.summary, ...(batched.notes ? { notes: batched.notes } : {}) }
  } else {
    draft = await runDraftPhase(projectId, stepId, ctx, spineNow, userId, callKind, noop, deps, extra)
  }
  const review = await runRenderReviewPhase(projectId, stepId, getStep(stepId).renders, parseStepId(stepId).loop, userId, noop, deps, { mockupsStaleAtStart })
  const spineVersion = await trackSeqRange(projectId, review.spineVersion, stepId, userId, range.startSeq, range.existing)
  return { spineVersion, summary: draft.summary ?? [], applied: draft.applied, ...(draft.notes ? { notes: draft.notes } : {}), ...(draft.outOfScope ? { outOfScope: draft.outOfScope } : {}) }
}

// ─── điểm vào công khai ──────────────────────────────────────────────

export const gate = async (
  projectId: string,
  stepId: string,
  userId: string,
  input: GateInput,
  deps: Partial<StepRunnerDeps> = {}
): Promise<GateResult> => {
  // Phạm vi đổi `status` của lượt revision = đúng những điều tin cổng đã nói (FLF-242). Phải đọc TRƯỚC `acquireRun`:
  // chiếm khoá là ghi lại lượt mới với `gate_payload`/`phase_gate` rỗng, sau đó không còn gì để biết user đã đọc những gì.
  const previous = await getRunState(projectId, stepId)
  const spokenIds = input.action === "revision" ? gateAssumptionIdsOfRun(previous) : new Set<string>()

  // Cùng khoá với `/run` (WP-4): gate cũng ghi Spine, không được chạy song song với một lượt draft
  const run = await acquireRun(projectId, stepId, { by: userId, stage: "draft", detail_vi: "Xử lý cổng chốt" })
  let succeeded = false
  try {
    const d: StepRunnerDeps = { ...defaultStepRunnerDeps(), ...deps }
    // FLF-260: ngôn ngữ trả lời do nơi gọi đọc từ phiên (`deps.replyLanguage`) — gate không tự đoán: ghi chú cổng và chữ của
    // chip không phải tin để đoán ngôn ngữ. Thiếu ⇒ lượt soạn lại như cũ (không khối "Reply language"), câu cố định tiếng Việt.
    const replyLanguage = d.replyLanguage
    const language = replyLanguage ? { replyLanguage } : {}
    const record = await load(projectId)
    assertVersion(record, input.base_version)
    const spine = stripRecord(record)
    const state = requireGateable(
      spine.steps.find((s) => s.id === stepId),
      stepId,
      input.action
    )
    const reopening = state.status === "accepted"

    let finalVersion = record.spine_version
    let revisionMessage: string | undefined
    let routeToChange: { instruction: string } | undefined
    let rerun = false

    if (input.action === "accept" || input.action === "accept_as_is") {
      // FLF-489: đọc TRƯỚC khi ghi accept, kẻo chính lượt accept này làm bước "đã từng accepted"
      rerun = wasAcceptedBefore(await spineRepository.listChanges(projectId), stepId)
      const yellowNote = input.action === "accept_as_is" ? (input.note ?? "") : null
      if (getStep(stepId).template_id === SIGN_OFF_STEP) {
        // BUG-01: ký baseline ngay trong lượt Accept — signOff tự quét lại, kiểm cờ đỏ và đánh dấu S-9.5 accepted.
        // accept_as_is: mở cờ vàng "chấp nhận như hiện tại" TRƯỚC (cờ vàng không chặn baseline), rồi ký.
        const beforeSign = yellowNote === null ? record : ((await doAccept(projectId, stepId, userId, record, yellowNote), await load(projectId)))
        const signed = await signOff(projectId, userId, { base_version: beforeSign.spine_version })
        finalVersion = signed.spine_version
        // FLF-318: như POST /baselines — ký xong chuyển dự án sang mode 1, lỗi chỉ ghi log
        await convertAfterSignOff(projectId, userId)
      } else {
        finalVersion = await doAccept(projectId, stepId, userId, record, yellowNote)
      }
    } else {
      // revision | regenerate
      let baseVersion = record.spine_version
      let range: SeqRange

      if (reopening) {
        // B7 (F6): quay lại step đã accepted — vòng mới, reset first_seq/last_seq/accepted_at. Mốc vòng
        // mới (F1) = `at` của chính change `status=revision_requested` này (roundStartedAt tìm change
        // steps[id=X].status="in_progress" GẦN NHẤT — redraft ở dưới sẽ đưa status về "in_progress" nên
        // vòng mới bắt đầu tính đúng từ đây).
        const reopened = await applyTransaction(projectId, {
          base_version: baseVersion,
          ops: [
            { op: "set", path: `steps[id=${stepId}].status`, value: "revision_requested" },
            { op: "set", path: `steps[id=${stepId}].first_seq`, value: null },
            { op: "set", path: `steps[id=${stepId}].last_seq`, value: null },
            { op: "set", path: `steps[id=${stepId}].accepted_at`, value: null }
          ],
          by: userId,
          step_id: stepId,
          reason: "gate: reopen step đã accepted (B7)"
        })
        baseVersion = reopened.spine_version
        range = { startSeq: await spineRepository.nextSeq(projectId), existing: { first_seq: null, last_seq: null } }
      } else {
        const counts = await usageCounts(projectId, stepId, state.first_seq)
        if (counts.calls_used >= CALLS_LIMIT) {
          throw new GateLimitError(CALL_LIMIT, `Bước này đã dùng hết ${CALLS_LIMIT} lượt gọi AI.`, { calls_used: counts.calls_used })
        }
        if (input.action === "regenerate" && counts.regenerate_used >= REGENERATE_LIMIT_COUNT) {
          throw new GateLimitError(REGENERATE_LIMIT, `Bước này đã dùng hết ${REGENERATE_LIMIT_COUNT} lượt soạn lại.`, { regenerate_used: counts.regenerate_used })
        }

        if (input.action === "regenerate") {
          if (state.first_seq !== null && state.last_seq !== null) {
            await assertRangeOwnedByStep(projectId, stepId, state.first_seq, state.last_seq)
            const reverted = await revertRange(projectId, state.first_seq, state.last_seq, { by: userId, step_id: stepId, base_version: baseVersion })
            const resetRange = await applyTransaction(projectId, {
              base_version: reverted.spine_version,
              ops: [
                { op: "set", path: `steps[id=${stepId}].first_seq`, value: null },
                { op: "set", path: `steps[id=${stepId}].last_seq`, value: null }
              ],
              by: userId,
              step_id: stepId,
              reason: "gate: regenerate - reset dải seq"
            })
            baseVersion = resetRange.spine_version
            range = { startSeq: await spineRepository.nextSeq(projectId), existing: { first_seq: null, last_seq: null } }
          } else {
            range = { startSeq: await spineRepository.nextSeq(projectId), existing: state }
          }
        } else {
          // revision — giữ nguyên first_seq/last_seq hiện có, redraft chỉ MỞ RỘNG dải (không revert)
          const toRevision = await applyTransaction(projectId, {
            base_version: baseVersion,
            ops: [{ op: "set", path: `steps[id=${stepId}].status`, value: "revision_requested" }],
            by: userId,
            step_id: stepId,
            reason: "gate: revision requested"
          })
          baseVersion = toRevision.spine_version
          range = { startSeq: await spineRepository.nextSeq(projectId), existing: state }
        }
      }

      if (input.action === "regenerate") {
        const functionScope = input.function_id ? { revisionRequest: `Regenerate scope: chỉ function ${input.function_id}.` } : {}
        finalVersion = (await redraft(projectId, stepId, userId, "regenerate", { ...functionScope, ...language }, d, range)).spineVersion
      } else {
        const revised = await redraft(
          projectId,
          stepId,
          userId,
          "revision",
          {
            revisionRequest: input.note ?? "",
            // Hai quyền, hai tập (FLF-242): sửa câu/ghi path thật được cả tập giả định còn mở của cổng; đổi `status` chỉ
            // được phần tin cổng đã nói ra.
            gateAssumptionIds: gateAssumptionIdsOf(stripRecord(await load(projectId)), stepId),
            statusAssumptionIds: spokenIds,
            ...language
          },
          d,
          range
        )
        finalVersion = revised.spineVersion
        // Lời AI xác nhận điều vừa sửa: notes của model; thiếu thì dựng từ tóm tắt; revision có ghi op mà vẫn không có gì để
        // nói (chỉ đổi giả định) thì một câu chung — FE luôn có lời để hiện khi Spine đã đổi
        revisionMessage =
          composeStepGateMessage({ notes: revised.notes, summary: revised.summary, language: replyLanguage }) ??
          (revised.applied ? byLanguage(replyLanguage ?? "vi", REVISION_FALLBACK_MESSAGE) : undefined)
        // FLF-482 (C2): phần lời sửa ngoài mục của bước ⇒ không hứa, chuyển sang Sửa tài liệu với đúng câu user gõ
        const note = (input.note ?? "").trim()
        if (revised.outOfScope && note) {
          routeToChange = { instruction: note }
          revisionMessage = revised.applied
            ? [revisionMessage, byLanguage(replyLanguage ?? "vi", OUT_OF_SCOPE_TAIL)].filter(Boolean).join("\n\n")
            : byLanguage(replyLanguage ?? "vi", OUT_OF_SCOPE_MESSAGE)
        } else if (!revised.applied && promisesUpdate(revisionMessage)) {
          // Lưới đỡ: không ghi op nào, không báo ngoài phạm vi mà lời vẫn hứa "sẽ cập nhật" ⇒ thay bằng câu trung thực
          console.warn(`[gate-promise-no-op] ${projectId}/${stepId}: lượt revision không ghi gì nhưng lời cổng hứa cập nhật`)
          revisionMessage = byLanguage(replyLanguage ?? "vi", NO_OP_PROMISE_MESSAGE)
        }
        const backToProgress = await applyTransaction(projectId, {
          base_version: finalVersion,
          ops: [{ op: "set", path: `steps[id=${stepId}].status`, value: "in_progress" }],
          by: userId,
          step_id: stepId,
          reason: "gate: revision applied"
        })
        finalVersion = backToProgress.spine_version
      }
    }

    const afterRecord = await load(projectId)
    const afterSpine = stripRecord(afterRecord)
    const afterFirstSeq = afterSpine.steps.find((s) => s.id === stepId)?.first_seq ?? null
    const afterCounts = await usageCounts(projectId, stepId, afterFirstSeq)
    const summary = buildSummary(afterSpine, stepId, afterCounts)
    const next = nextStepOf(afterSpine)

    succeeded = true
    return { step: summary, next_step: next?.id ?? null, spine_version: finalVersion, ...(revisionMessage ? { message_vi: revisionMessage } : {}), ...(rerun ? { rerun: true } : {}), ...(routeToChange ? { route_to_change: routeToChange } : {}) }
  } finally {
    await finishRun(projectId, stepId, run.run_id, ...(await runEndAfterGate(projectId, stepId, succeeded ? null : previous)))
  }
}

/**
 * Cổng chốt thất bại (409 lệch version, 422 còn cờ đỏ khi ký baseline…) mà bước vẫn đang chờ duyệt ⇒ trả lại thẻ cổng của
 * lượt trước. `acquireRun` đã xoá `gate_payload`; ghi "done" trơn thì sau reload `/run-state/active` không còn gì, resume coi
 * bước là bỏ dở và đưa về chờ chạy — mất luôn chip "Đúng rồi, đi tiếp" (E2E FAP #2, #3).
 */
const runEndAfterGate = async (
  projectId: string,
  stepId: string,
  failedFrom: Awaited<ReturnType<typeof getRunState>>
): Promise<[RunStatus, PatchRun?]> => {
  if (!failedFrom || failedFrom.status !== "gate" || !failedFrom.gate_payload) return ["done"]
  const record = await spineRepository.get(projectId)
  const status = record?.steps.find((s) => s.id === stepId)?.status
  if (status !== "in_progress" && status !== "revision_requested") return ["done"]
  return [
    "gate",
    { gate_payload: failedFrom.gate_payload, phase_gate: failedFrom.phase_gate ?? null, stage: failedFrom.stage, detail_vi: failedFrom.detail_vi ?? null }
  ]
}
