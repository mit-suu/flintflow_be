/**
 * draft-to-ops.ts
 * ─────────────────────────────────────────────────────────────────
 * Cầu nối model → op engine (Phases §2.1, §4.1): gọi skill `draft-to-ops` kèm skill content của step,
 * parse `opTransactionSchema`, `validateOps` trên Spine hiện tại; sai thì gửi lại kèm lỗi tối đa 2 lần,
 * hết lượt thì 422 `NEEDS_USER_INPUT` (UC 6.11 hỏi user).
 *
 * KHÔNG ghi Spine: trả `Transaction` cho step runner (T13) gọi `applyTransaction`.
 * Raw text của model không bao giờ đi tiếp — parse lỗi chỉ thành thông báo cho lượt retry.
 */

import { randomUUID } from "node:crypto"
import * as repository from "../spine/spine.repository.js"
import type { Op, Transaction } from "../spine/op.types.js"
import type { Spine } from "../spine/spine.types.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { ActionType, AiActionError, type AiActionInput, type AiActionResult } from "../../shared/ai/ai-action.types.js"
import { executeAiAction, type ExecuteAiActionOptions } from "../../shared/ai/ai-action.service.js"
import { getSkill, skillPromptText } from "../../shared/ai/prompt-registry.service.js"
import type { AnsweredQuestion, LocalizedEntry, OpTransaction, SourceEntry } from "../../shared/ai/response-parser.js"
import type { ReplyLanguage } from "../../shared/i18n/reply-language.js"
import { documentLanguageInput, type TurnDocumentLanguage } from "../translation/turn-language.js"
import type { StepContext } from "./context-projection.js"
import { withFrameRenumber } from "../spine/template-frames.js"
import { actorGeneralizationErrors, addendumDuplicateErrors, briefExtractionErrors, dropRedundantScalarAdds, requiredArrayErrors, sanitizeModelOps, useCaseNamingErrors, useCaseWiringErrors, validateOps, visibleIdsOf, type ValidationError } from "./op-validator.js"
import { ESCALATION_MODEL, isErdOnly, normalizeEntityNames } from "./erd-retry.js"
import { briefQuoteSources, dropUngroundedGaps } from "./gap-quote.js"
import { sanitizeDraftForm } from "./draft-sanitize.js"
import { localizedMissingErrors } from "./localized-missing.js"
import { addsExplicitQuestionId, answeredQuestionErrors, answeredQuestionOps, renewReusedQuestionIds } from "./answered-questions.js"
import type { RetiredIds } from "../spine/id-allocator.js"

export const NEEDS_USER_INPUT = "NEEDS_USER_INPUT"
/** Phases §4.1: gửi lại model kèm lỗi tối đa 2 lần, rồi hỏi user. */
export const MAX_SCHEMA_RETRIES = 2

export type DraftCallKind = "draft" | "regenerate" | "revision" | "glossary_scan"

const ACTION_BY_CALL_KIND: Readonly<Record<DraftCallKind, ActionType>> = {
  draft: ActionType.DRAFT,
  regenerate: ActionType.REGENERATE,
  revision: ActionType.REVISION,
  glossary_scan: ActionType.GLOSSARY_SCAN
}

export type DraftExecutor = (
  actionType: ActionType,
  input: AiActionInput,
  projectId: string,
  userId: string,
  options?: ExecuteAiActionOptions
) => Promise<AiActionResult<OpTransaction>>

export interface DraftUsage {
  attempt: number
  call_kind: DraftCallKind
  tokens_in: number
  tokens_out: number
  cost: number
  logId: string | null
}

export interface DraftAttempt {
  attempt: number
  ops: unknown[]
  errors: ValidationError[]
}

export interface DraftResult {
  /** null ⇒ model trả `ops: []` hợp lệ: step không cần đổi Spine (lý do trong `notes`). Không có gì để áp. */
  txn: Transaction | null
  attempts: DraftAttempt[]
  usage: DraftUsage[]
  notes: string | null
  contextTokens: number
  /**
   * FLF-265 D16: chữ theo ngôn ngữ tài liệu model trả kèm lô được nhận (cùng `path` với op). Người gọi lưu SAU khi áp
   * `txn` (`captureForTurn`); thiếu / rỗng ⇒ không có gì để lưu.
   */
  localized?: LocalizedEntry[]
  /** FLF-292: nguồn tài liệu model khai cho phần tử nó viết. Người gọi lưu SAU khi áp `txn` (`captureSources`). */
  sources?: SourceEntry[]
  /** FLF-482 (C2): lượt `revision` báo một phần lời sửa nằm ngoài các trường bước này được ghi — cổng chuyển sang Sửa tài liệu. */
  outOfScope?: string
}

export interface DraftOptions {
  userId: string
  callKind?: DraftCallKind
  maxSchemaRetries?: number
  /** Câu trả lời Elicit; mặc định `ctx.transcriptTail`. */
  answers?: string
  revisionRequest?: string
  /**
   * Chỉ với `revision`: tập giả định còn mở của cổng — quyền SỬA. Revision được viết lại câu của chúng và ghi đúng `path`
   * thật của chúng dù ngoài `writes` của step.
   */
  gateAssumptionIds?: ReadonlySet<string>
  /**
   * Chỉ với `revision`: tập giả định tin cổng ĐÃ NÓI RA — quyền đổi `status`, hẹp hơn quyền sửa ở trên (FLF-242). Thiếu ⇒
   * không giả định nào đổi được `status`.
   */
  statusAssumptionIds?: ReadonlySet<string>
  /** User đã quyết trong lượt của step (thẻ/chat) — cho phép step rà giả định B-2.1 đổi status giả định (xem `USER_DECISION_SWEEP_STEPS`). */
  userDecided?: boolean
  /** FLF-480 (P13 #5): bước đang chạy giữa một lượt chạy cả giai đoạn (còn bước sau trong giai đoạn) ⇒ `notes` không báo bước kế. */
  midPhaseRun?: boolean
  /**
   * FLF-260: ngôn ngữ trả lời của phiên — có thì mọi lượt gọi (kể cả retry) mang nó, `buildPrompt` nối khối "Reply language"
   * để `notes` và câu giả định cho user (`statement_vi`, `rationale_vi`) đúng ngôn ngữ. Thiếu ⇒ prompt như cũ.
   */
  replyLanguage?: ReplyLanguage
  /**
   * FLF-265 D16: ngôn ngữ tài liệu của lượt (`documentLanguageForTurn`) — có thì mọi lượt gọi mang nó, `buildPrompt` nối khối
   * "Document language" và model trả `localized` cạnh `ops`. Thiếu / `null` (dự án `en`, mode 1) ⇒ prompt như cũ.
   */
  documentLanguage?: TurnDocumentLanguage | null
  /**
   * FLF-472 (#8): tải tập mã đã từng bị xoá của dự án — chỉ gọi khi lô thêm câu hỏi mở mang mã tường minh. Thiếu ⇒ chỉ
   * tính mã bị xoá trong chính lô.
   */
  retiredLoader?: () => Promise<RetiredIds>
  /** Spine để validate; mặc định đọc repository (phải cùng `spine_version` với ctx). */
  spine?: Spine
  executor?: DraftExecutor
  /**
   * Báo ngay khi bắt đầu mỗi lượt gọi model (03-live-status-flow Lớp 3): lượt 2 trở đi kèm lỗi của lượt
   * trước để runner nói "AI trả kết quả thiếu dữ liệu, đang thử lại (2/3)".
   */
  onAttempt?: (info: { attempt: number; max: number; previousErrors: ValidationError[] }) => void
}

/** 422 sau khi hết lượt retry — `errors` và `lastOps` để UI hỏi user (không ghi gì vào Spine). */
export class DraftRejectedError extends ApiError {
  readonly errors: ValidationError[]
  readonly lastOps: unknown[]
  readonly attempts: DraftAttempt[]
  /** FLF-477: usage (kèm `logId`) của từng lượt đã gọi model — để ghi trạng thái lượt bị từ chối vào log AI. */
  readonly usage: DraftUsage[]

  constructor(attempts: DraftAttempt[], usage: DraftUsage[] = []) {
    const last = attempts[attempts.length - 1]
    // FLF-247: câu cho user không mang text op/Zod — lỗi thô ở `errors` / `meta.errors` (lượt retry đưa model đọc
    // `errors`, không đọc message này)
    super(
      422,
      `AI chưa tạo được nội dung hợp lệ sau ${attempts.length} lần thử. Bạn có thể chạy lại, hoặc nói rõ hơn yêu cầu ở ô chat.`,
      NEEDS_USER_INPUT,
      { attempts: attempts.length, errors: (last?.errors ?? []).slice(0, 10) }
    )
    this.errors = last?.errors ?? []
    this.lastOps = last?.ops ?? []
    this.attempts = attempts
    this.usage = usage
  }

  /** FLF-477: bản rút gọn từng lượt (luật, path, op_index, message ≤ 200 ký tự) để in một dòng log. */
  summary(): Array<{ attempt: number; ops_count: number; errors: Array<{ rule: string; path?: string; op_index?: number; message: string }> }> {
    return this.attempts.map((a) => ({
      attempt: a.attempt,
      ops_count: a.ops.length,
      errors: a.errors.map((e) => ({
        rule: e.rule,
        ...(e.path !== undefined ? { path: e.path } : {}),
        ...(e.op_index !== undefined ? { op_index: e.op_index } : {}),
        message: e.message.slice(0, 200)
      }))
    }))
  }
}

const SCHEMA_ERROR_CODES = new Set(["PARSE_FAILED", "SCHEMA_MISMATCH"])

const defaultExecutor: DraftExecutor = (actionType, input, projectId, userId, options) =>
  executeAiAction<OpTransaction>(actionType, input, projectId, userId, options)

/** Ngân sách trả lời của skill nội dung của step (`maxTokens` trong frontmatter) — lượt draft dùng mức lớn hơn của hai skill. */
const contentMaxTokens = (ctx: StepContext): number | undefined => (ctx.skill ? getSkill(ctx.skill).providerConfig.maxTokens : undefined)

const PARAGRAPH = "\n\n"

/**
 * Thân skill nội dung + các reference skill khai ở `prompt_references` (FLF-370: luật chi tiết nằm ở reference phải tới được model).
 * Cùng hàm nối với skill hành động (`skillPromptText`, FLF-449 N3) — một chỗ nối, không nối hai lần.
 */
export const contentGuidance = (ctx: Pick<StepContext, "skill">): string => {
  if (!ctx.skill) return ""
  const base = getSkill(ctx.skill)
  if (base.stub) return `Content skill ${ctx.skill} is not written yet; follow the generic rules.`
  return skillPromptText(base)
}

const loadSpine = async (projectId: string, expectedVersion: number): Promise<Spine> => {
  const record = await repository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", repository.SPINE_NOT_FOUND)
  if (record.spine_version !== expectedVersion) {
    throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", repository.SPINE_VERSION_CONFLICT)
  }
  const { projectId: _projectId, ...spine } = record
  return spine
}

/**
 * Mã đã từng bị xoá của dự án, tải tối đa một lần cho cả lượt soạn (mọi lần thử dùng chung). Không tải được thì coi như
 * chưa xoá mã nào — không làm hỏng lượt soạn; lượt ghi thật vẫn tự né mã đã xoá.
 */
const retiredOnce = (loader: DraftOptions["retiredLoader"]): (() => Promise<RetiredIds>) => {
  let cached: Promise<RetiredIds> | null = null
  const load = async (): Promise<RetiredIds> => {
    if (!loader) return new Map()
    try {
      return await loader()
    } catch (err) {
      console.warn("[draft-to-ops] không tải được mã đã xoá", err)
      return new Map()
    }
  }
  return () => (cached ??= load())
}

export const draftOps = async (projectId: string, stepId: string, ctx: StepContext, options: DraftOptions): Promise<DraftResult> => {
  const callKind = options.callKind ?? "draft"
  const maxRetries = options.maxSchemaRetries ?? MAX_SCHEMA_RETRIES
  const executor = options.executor ?? defaultExecutor
  const spine = options.spine ?? (await loadSpine(projectId, ctx.spine_version))

  // FLF-378: mẫu bắt buộc của dự án mới (hướng dẫn / ví dụ không chép / ngữ cảnh của các mục bước này soạn)
  const guidance = [contentGuidance(ctx), ctx.templateGuidance].filter(Boolean).join(PARAGRAPH)
  // BUG-02: model chỉ được sửa/xoá phần tử nó thấy trong projection (của lô hiện tại, nếu S-5 chia lô)
  const visibleIds = visibleIdsOf(ctx.projection)
  const gateIds = callKind === "revision" ? (options.gateAssumptionIds ?? new Set<string>()) : undefined
  const statusIds = callKind === "revision" ? (options.statusAssumptionIds ?? new Set<string>()) : undefined
  const extraPaths = gateIds ? spine.assumptions.filter((a) => gateIds.has(a.id)).map((a) => a.path) : undefined
  const language = { ...(options.replyLanguage ? { replyLanguage: options.replyLanguage } : {}), ...documentLanguageInput(options.documentLanguage) }
  const retired = retiredOnce(options.retiredLoader)
  const attempts: DraftAttempt[] = []
  const usage: DraftUsage[] = []
  let errors: ValidationError[] = []
  // Lượt retry cần thấy chính lô op đã sai, không chỉ danh sách lỗi (op_index trỏ vào lô này)
  let previousOps: unknown[] | null = null
  // FLF-433: lô trước chỉ vướng luật ERD ⇒ giữ lô đó, lượt sau chỉ trả bản vá (erd-retry.ts)
  let patchBase: unknown[] | null = null

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    options.onAttempt?.({ attempt, max: maxRetries + 1, previousErrors: errors })
    const promptVariables = {
      step_id: stepId,
      step_name: ctx.label_en,
      call_kind: callKind,
      writable_paths: ctx.writable.join(", "),
      projection: ctx.projection,
      addendum: ctx.addendum,
      answers: options.answers ?? (ctx.transcriptTail || "(none)"),
      revision_request: options.revisionRequest ?? "(none)",
      content_guidance: ctx.documents ? `${guidance}\n\n${ctx.documents}` : guidance,
      // FLF-292: có tài liệu upload ⇒ skill bật luật khai `sources` (khối `{{#if has_documents}}`)
      has_documents: ctx.documents ? true : false,
      // FLF-480 (P13 #5): giữa lượt chạy cả giai đoạn — chỉ bước cuối mới mời bước kế (khối `{{#if mid_phase_run}}` ở luật 15)
      mid_phase_run: options.midPhaseRun === true,
      validation_errors: errors.length > 0 ? errors : "(none)",
      previous_ops: previousOps ?? "(none)",
      patch_mode: patchBase !== null
    }

    let ops: unknown[] = []
    let notes: string | null = null
    let localized: LocalizedEntry[] | undefined
    let sources: SourceEntry[] | undefined
    let answered: AnsweredQuestion[] | undefined
    let outOfScope: string | undefined
    try {
      const minMaxTokens = contentMaxTokens(ctx)
      // FLF-433: lượt thử cuối mà lô vẫn chỉ vướng luật ERD ⇒ model mạnh hơn, chỉ đúng lượt này
      const escalate = attempt === maxRetries + 1 && attempt > 1 && isErdOnly(errors)
      const callOptions = { ...(minMaxTokens ? { minMaxTokens } : {}), ...(escalate ? { model: ESCALATION_MODEL } : {}) }
      const result = await executor(ACTION_BY_CALL_KIND[callKind], { promptVariables, ...language }, projectId, options.userId, Object.keys(callOptions).length > 0 ? callOptions : undefined)
      usage.push({
        attempt,
        call_kind: callKind,
        tokens_in: result.tokensUsed.promptTokens,
        tokens_out: result.tokensUsed.completionTokens,
        cost: result.cost,
        logId: result.logId || null
      })
      notes = result.data.notes ?? null
      // FLF-477: lỗi hình thức (dấu phẩy / ngoặc vuông trong nhãn sơ đồ…) server tự sửa trước khi kiểm, không từ chối cả lượt
      const form = sanitizeDraftForm(result.data.ops, result.data.localized?.length ? result.data.localized : undefined)
      localized = form.localized
      sources = result.data.sources?.length ? result.data.sources : undefined
      answered = result.data.answered_questions?.length ? result.data.answered_questions : undefined
      outOfScope = callKind === "revision" ? result.data.out_of_scope : undefined
      // BUG-03/BUG-29: field chỉ user/code quyết được chuẩn hoá trước khi kiểm; lô ghi là lô ĐÃ chuẩn hoá
      const sanitized = sanitizeModelOps(spine, form.ops, stepId, new Date(), { revision: callKind === "revision", userDecided: options.userDecided === true, ...(statusIds ? { statusAssumptionIds: statusIds } : {}) })
      // Gắn lại liên kết đã có (S-4.1 không thấy function_ids) là vô hại — bỏ trước khi kiểm, không để chết cả lô.
      // Chỉ lọc khi sanitize không báo lỗi: lỗi của nó trỏ op_index theo lô gốc.
      // FLF-413: model không thấy khung của mẫu ⇒ `order` tính năng mới trùng khung — nối renumber (op cuối, không lệch op_index)
      ops = sanitized.errors.length > 0 ? sanitized.ops : withFrameRenumber(spine, dropRedundantScalarAdds(spine, sanitized.ops as Op[]))
      // FLF-433: bản vá ghép sau lô đã giữ; đuôi tên entity kiểu "Exam List" code tự bỏ (không tốn lượt thử)
      if (sanitized.errors.length === 0) ops = normalizeEntityNames(patchBase ? [...patchBase, ...ops] : ops)
      // FLF-472 (#8): câu hỏi mở mới không dùng lại mã đã xoá — đổi sang mã tạm để server cấp mã kế tiếp
      if (sanitized.errors.length === 0 && addsExplicitQuestionId(ops as Op[])) ops = renewReusedQuestionIds(ops as Op[], (await retired()).get("other_requirements") ?? [])
      // FLF-449 việc 16: chỗ thiếu của Brief không có câu trích thật (Brief / tài liệu / yêu cầu sửa) ⇒ bỏ, không đưa ra
      if (sanitized.errors.length === 0) {
        const grounded = dropUngroundedGaps(ops as Op[], stepId, briefQuoteSources(spine, [ctx.documents, options.revisionRequest]))
        if (grounded.dropped.length > 0) console.warn(`[draft-to-ops] ${stepId}: bỏ ${grounded.dropped.length} chỗ thiếu không có câu trích thật`, grounded.dropped)
        ops = grounded.ops
      }
      // Chạy thử cấp mã mới y như lượt ghi (né mã đã xoá) — chỉ tải sổ mã đã xoá khi lô có op thêm
      const retiredForValidate = sanitized.errors.length === 0 && (ops as Op[]).some((op) => op.op === "add") ? await retired() : undefined
      errors = sanitized.errors.length > 0 ? sanitized.errors : validateOps(spine, ops, { writable: ctx.writable, stepId, visibleIds, ...(extraPaths ? { extraPaths } : {}), ...(retiredForValidate ? { retired: retiredForValidate } : {}) })
      // FLF-472: đóng câu hỏi mở phải kèm câu trả lời (lưu vào sổ quyết định); không thì gửi lại model
      if (errors.length === 0) errors = answeredQuestionErrors(spine, ops as Op[], answered, callKind)
      // S-1.1 phải dựng vision/goals tiếng Anh từ addendum lõi — kể cả lô rỗng, nên kiểm sau validateOps
      if (errors.length === 0) errors = briefExtractionErrors(spine, ops as Op[], stepId, callKind)
      // FLF-243: tên use case sai luật cờ vàng ⇒ gửi lại model kèm lỗi; lượt cuối thì nhận lô (cờ vàng là lưới cuối)
      if (errors.length === 0 && attempt <= maxRetries) errors = useCaseNamingErrors(spine, ops as Op[])
      // FLF-449 D1: ghi chú Brief trùng ý ghi chú đã có ⇒ gửi lại model; lượt cuối nhận lô
      if (errors.length === 0 && attempt <= maxRetries) errors = addendumDuplicateErrors(spine, ops as Op[], stepId)
      // FLF-370: use case tài khoản gắn thẳng ≥ 2 actor người ⇒ gửi lại model thêm actor tổng quát; lượt cuối nhận lô (cờ vàng là lưới cuối)
      if (errors.length === 0 && attempt <= maxRetries && callKind === "draft") errors = actorGeneralizationErrors(spine, ops as Op[], stepId)
      // FLF-248: danh sách bắt buộc của step vẫn trống sau lô ⇒ gửi lại model; lượt cuối nhận lô (cờ array_empty là lưới cuối)
      if (errors.length === 0 && attempt <= maxRetries && callKind !== "glossary_scan") errors = requiredArrayErrors(spine, ops as Op[], stepId)
      // Chức năng màn hình sinh ra từ use case ⇒ S-4.1 gắn ngay; còn use case người dùng chưa gắn ⇒ gửi lại model
      if (errors.length === 0 && attempt <= maxRetries) errors = useCaseWiringErrors(spine, ops as Op[], stepId)
      // FLF-479 (12b-1): tài liệu khác ngôn ngữ Spine mà chữ model vừa viết không có `localized` ⇒ gửi lại model; lượt cuối nhận lô (banner "chưa dịch" là lưới cuối)
      if (errors.length === 0 && attempt <= maxRetries && options.documentLanguage && callKind !== "glossary_scan") errors = localizedMissingErrors(ops as Op[], localized)

      if (errors.length === 0) {
        attempts.push({ attempt, ops, errors })
        // FLF-472: câu trả lời câu hỏi mở vào sổ quyết định cùng lô (op do server sinh, không qua `writable`)
        const answerOps = answeredQuestionOps(spine, stepId, answered)
        if (ops.length === 0 && answerOps.length === 0) return { txn: null, attempts, usage, notes, contextTokens: ctx.contextTokens, ...(outOfScope ? { outOfScope } : {}) }
        const txn: Transaction = {
          // Id lô luôn do server sinh — không tin `txn` model trả (có thể trùng lô khác)
          txn: randomUUID(),
          base_version: spine.spine_version,
          ops: [...(ops as Op[]), ...answerOps],
          by: options.userId,
          step_id: stepId
        }
        return { txn, attempts, usage, notes, contextTokens: ctx.contextTokens, ...(localized ? { localized } : {}), ...(sources ? { sources } : {}), ...(outOfScope ? { outOfScope } : {}) }
      }
    } catch (err) {
      if (!(err instanceof AiActionError) || !SCHEMA_ERROR_CODES.has(err.code)) throw err
      errors = [{ rule: "schema_invalid", message: `Output không đúng opTransaction: ${err.message}` }]
    }
    attempts.push({ attempt, ops, errors })
    previousOps = ops
    patchBase = isErdOnly(errors) ? ops : null
  }

  throw new DraftRejectedError(attempts, usage)
}
