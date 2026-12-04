/**
 * pipeline.dto.ts
 * ─────────────────────────────────────────────────────────────────
 * Zod request/response cho Pipeline API — HỢP ĐỒNG ĐÓNG BĂNG tại M2.
 * Tài liệu đi kèm: `docs/api/pipeline-contract.md`. Đổi file này ⇒ PR `contract-change`.
 *
 * Mọi response bọc trong envelope chung `{ data, meta?, error }` (shared/types/api-response.ts).
 * Lỗi: `error = { code, message }`; 422 từ op engine có thêm `meta = { violations, referrers }`.
 *
 * Kiểu section status / progress / flags do T09 hiện thực; kiểu step do T12/T13;
 * document do T15 (`RenderedDocument`, T05). Ở đây chỉ chốt HÌNH của dữ liệu trên dây.
 */

import { z } from "zod"
import { docVersionString } from "../doc-version/doc-version.dto.js"
import {
  baselineSchema,
  baselineSubmissionSchema,
  changeSchema,
  flagSchema,
  spineRecordSchema,
  WAIVE_REASON_MIN_LENGTH
} from "../spine/spine.schema.js"
import { opSchema, userOpSchema } from "../spine/op.types.js"
import { optionAnalysisSchema } from "../../shared/ai/option-analysis.js"
import { COMMENT_ID_PATTERN, COMMENT_MENTION_MAX, COMMENT_RESOLUTIONS, COMMENT_STATUSES, COMMENT_TEXT_MAX, KEEP_REASON_MIN_LENGTH } from "../comment/comment.model.js"
import { ORG_ROLES } from "../organization/membership.model.js"
import { NEW_CR_SOURCE_KINDS } from "../change-request/change-request.constants.js"

// ─── mã lỗi ──────────────────────────────────────────────────────

/** Mã lỗi pipeline và HTTP status tương ứng. */
export const PIPELINE_ERROR_STATUS = {
  VALIDATION_ERROR: 400,
  FLAG_NOT_WAIVABLE: 400,
  UNAUTHORIZED: 401,
  INSUFFICIENT_CREDIT: 402,
  NOT_PIPELINE_SESSION: 403,
  PROJECT_NOT_FOUND: 404,
  SPINE_NOT_FOUND: 404,
  STEP_NOT_FOUND: 404,
  FLAG_NOT_FOUND: 404,
  BASELINE_NOT_FOUND: 404,
  DIAGRAM_NOT_FOUND: 404,
  SPINE_VERSION_CONFLICT: 409,
  NEEDS_USER_INPUT: 409,
  NEEDS_CLARIFICATION: 409,
  REGENERATE_LIMIT: 409,
  CALL_LIMIT: 409,
  STEP_NOT_RUNNABLE: 409,
  /** FLF-466 P08: chưa xác nhận credit (sau Approve Brief / chốt danh sách màn / thêm màn) — `POST /run-estimate/ack` rồi chạy lại. */
  CREDIT_ACK_REQUIRED: 409,
  NO_CREDIT_ACK_PENDING: 409,
  NO_WORKING_DRAFT: 409,
  INVARIANT_VIOLATION: 422,
  OP_INVALID: 422,
  CHANGE_RANGE_INVALID: 422,
  NOTHING_TO_UNDO: 422,
  BASELINE_BLOCKED: 422,
  /** Nhà cung cấp AI từ chối: hết hạn mức, chưa có phương thức thanh toán, hoặc gọi quá nhanh. */
  RATE_LIMIT_EXCEEDED: 429,
  /** Nhà cung cấp AI lỗi / trả rỗng (GLM_EMPTY_OUTPUT, 5xx…) — không phải lỗi logic của pipeline. */
  AI_PROVIDER_ERROR: 502,
  NOT_IMPLEMENTED: 501
} as const

export type PipelineErrorCode = keyof typeof PIPELINE_ERROR_STATUS

export const pipelineErrorCodeSchema = z.enum(
  Object.keys(PIPELINE_ERROR_STATUS) as [PipelineErrorCode, ...PipelineErrorCode[]]
)

// ─── envelope ────────────────────────────────────────────────────

export const apiErrorSchema = z.object({ code: z.string().min(1), message: z.string() })

export const envelope = <T extends z.ZodType>(data: T) =>
  z.object({
    data: data.nullable(),
    meta: z.record(z.string(), z.unknown()).optional(),
    error: apiErrorSchema.nullable()
  })

export const violationSchema = z.object({
  rule: z.string().min(1),
  message: z.string(),
  path: z.string().optional(),
  op_index: z.number().int().min(0).optional()
})

export const referrerSchema = z.object({ path: z.string().min(1), id: z.string().min(1) })

/** `meta` của lỗi 422 INVARIANT_VIOLATION / OP_INVALID. */
export const transactionRejectedMetaSchema = z.object({
  violations: z.array(violationSchema),
  referrers: z.array(referrerSchema)
})

const baseVersion = z.number().int().min(1)
const isoDateTime = z.iso.datetime({ offset: true })

// ─── spine / changes ─────────────────────────────────────────────

/** GET /projects/:id/spine */
export const getSpineResponseSchema = spineRecordSchema

/** FLF-294: người yêu cầu + nguồn của change request sau baseline — cùng 6 nguồn của C-1 mode 1. */
export const changeRequestInfoSchema = z.strictObject({
  requester: z.string().trim().min(1).max(120),
  source: z.strictObject({
    kind: z.enum(NEW_CR_SOURCE_KINDS),
    ref: z.string().trim().max(300).nullable().optional()
  })
})

export type ChangeRequestInfo = z.infer<typeof changeRequestInfoSchema>

/** POST /projects/:id/changes và /changes/preview — `ops` thuần (T08) hoặc `instruction` (T17). */
export const changesRequestSchema = z
  .strictObject({
    base_version: baseVersion,
    ops: z.array(userOpSchema).min(1).optional(),
    instruction: z.string().trim().min(1).optional(),
    /** Bắt buộc sau khi đã có baseline (UC 6.8, T17). */
    reason: z.string().trim().min(1).optional(),
    /** Chỉ `/changes` với `instruction`: id preview đã được user xác nhận (T17). */
    preview_id: z.string().min(1).optional(),
    /**
     * Phiên chat nơi user gõ lệnh (chip "Sửa tài liệu"): model đọc đuôi hội thoại của phiên, và lượt này
     * (lệnh + bản xem trước / câu hỏi làm rõ / đã áp) được ghi vào phiên. Không gửi ⇒ như cũ, không ghi transcript.
     */
    session_id: z.string().min(1).optional(),
    /**
     * FLF-294 (BR-03, UC-48): sau baseline, lượt áp là một change request — bắt buộc người yêu cầu + nguồn ở `/changes`
     * (thiếu ⇒ 400 `CR_FIELDS_REQUIRED`). Trước baseline bỏ qua. `/changes/preview` không cần.
     */
    change_request: changeRequestInfoSchema.optional(),
    /**
     * FLF-271 (UC-40): lượt sửa này là để xử lý góp ý `CM-nnn` Lead ghim khi từ chối baseline — áp xong (≥ 1 thay đổi) thì
     * comment tự thành `resolved / fixed` (bước sở hữu mục mở lại như #31). Comment không còn mở ⇒ bỏ qua, không lỗi.
     */
    comment_id: z.string().regex(COMMENT_ID_PATTERN, "Mã comment không hợp lệ.").optional()
  })
  .refine((v) => (v.ops === undefined) !== (v.instruction === undefined), {
    message: "Cần đúng một trong hai: ops hoặc instruction"
  })

export type ChangesRequest = z.infer<typeof changesRequestSchema>

const changeDiffSchema = z.object({
  op: z.string().min(1),
  path: z.string().min(1),
  before: z.unknown(),
  value: z.unknown(),
  reason: z.string().nullable()
})

export const impactSchema = z.object({
  fields: z.array(z.string()),
  sections: z.array(z.object({ id: z.string(), relation: z.enum(["owner", "reads", "derived"]) })),
  diagrams: z.array(z.string()),
  referrers: z.array(referrerSchema)
})

/** POST /projects/:id/changes/preview — 200 kể cả khi bị từ chối (`ok=false`). */
export const changesPreviewResponseSchema = z.object({
  ok: z.boolean(),
  txn: z.string().min(1),
  base_version: baseVersion,
  ops: z.array(opSchema),
  changes: z.array(changeDiffSchema),
  violations: z.array(violationSchema),
  referrers: z.array(referrerSchema),
  /** T17: nhánh xử lý và phạm vi ảnh hưởng. */
  branch: z.enum(["silent", "dependent", "post_baseline"]).optional(),
  impact: impactSchema.optional(),
  /** T17: lệnh mơ hồ (UC 6.11) — không có ops. */
  clarification: z.string().optional(),
  preview_id: z.string().optional(),
  notes: z.string().optional(),
  /** Hoà giải (BUG-16): không có gì cần đổi — gửi lại `preview_id` để xác nhận section nguyên trạng. */
  no_change: z.boolean().optional(),
  /** FLF-493 (hoà giải): mục lô op sẽ xoá (quy tắc, validation, phần tử…) — FE hiện khối đỏ trước khi áp. */
  removed_items: z.array(z.object({ path: z.string(), label: z.string() })).optional(),
  /** Nguyên tắc 6: AI thấy yêu cầu không hợp lý — không bao giờ tự ghi; "Vẫn làm" = áp `preview_id` như thường. */
  warning: z.string().optional(),
  /** Cờ đỏ mới mà bản sửa sẽ mở (Code tính trước / sau) — sửa này sẽ chặn baseline. */
  predicted_red_flags: z.array(z.object({ rule_id: z.string(), section_id: z.string(), target_id: z.string().nullable(), message: z.string() })).optional(),
  /** Phần AI tự đoán sau 2 lượt hỏi — đã ghi vào `spine.assumptions` (chưa xác nhận). */
  assumptions: z.array(z.object({ statement: z.string(), statement_vi: z.string().optional() })).optional(),
  /** Mức duyệt cho phép ⇒ đã ghi luôn (không còn `preview_id`), hoàn tác qua `/undo`. */
  auto_applied: z.boolean().optional(),
  applied_version: baseVersion.optional(),
  /** Vì sao vẫn chờ xác nhận (Mọi bước, op xoá, cờ đỏ dự báo, cảnh báo, câu hỏi…). */
  confirm_reason: z.string().optional()
})

/** POST /projects/:id/changes, /undo, /reconcile — kết quả một transaction đã ghi. */
export const applyResultResponseSchema = z.object({
  /** null ⇒ lô không đổi gì: không ghi change, `spine_version` giữ nguyên. */
  txn: z.string().min(1).nullable(),
  spine_version: baseVersion,
  changes: z.array(changeSchema),
  spine: spineRecordSchema
})

/** POST /projects/:id/undo */
export const undoRequestSchema = z.strictObject({ base_version: baseVersion })

/**
 * PATCH /projects/:id/assumptions/:assumptionId (FLF-221) — user sửa câu giả định bằng ngôn ngữ của mình; server dịch
 * sang `statement` (EN) và ghi cả hai.
 */
export const assumptionEditRequestSchema = z.strictObject({
  statement_vi: z.string().trim().min(1).max(2000),
  base_version: baseVersion
})

/** POST /projects/:id/reconcile — lượt 1 trả preview gộp, lượt 2 gửi `preview_id` để áp. */
export const reconcileRequestSchema = z.strictObject({
  base_version: baseVersion,
  preview_id: z.string().min(1).optional()
})

/** GET /projects/:id/changes?from&to (seq, bao gồm hai đầu) */
export const changesQuerySchema = z.object({
  from: z.coerce.number().int().min(1).optional(),
  to: z.coerce.number().int().min(1).optional(),
  /** Chỉ các op của một lượt thay đổi — "Xem thay đổi" từ comment đã sửa. */
  txn: z.string().trim().min(1).max(100).optional()
})

/** Comment là nguồn của một lượt thay đổi (`Comment.resolution.txn`): Lead thấy "Nguồn: CM-012 của <tên>: <trích>". */
export const sourceCommentSchema = z.object({
  comment_id: z.string(),
  author: z.object({ _id: z.string().min(1), name: z.string().nullable(), email: z.string().nullable() }),
  excerpt: z.string()
})

/** Mỗi op kèm `source_comment` khi lượt thay đổi của nó đã sửa một comment; không có ⇒ `null`. */
export const changesListResponseSchema = z.array(changeSchema.extend({ source_comment: sourceCommentSchema.nullable().default(null) }))

// ─── steps ───────────────────────────────────────────────────────

export const stepKindSchema = z.enum(["soft", "fixed", "loop", "gate"])
export const gateActionSchema = z.enum(["accept", "revision", "regenerate", "accept_as_is"])

export const stepSummarySchema = z.object({
  id: z.string().min(1),
  phase: z.string().min(1),
  label_vi: z.string(),
  label_en: z.string(),
  kind: stepKindSchema,
  status: z.enum(["pending", "in_progress", "accepted", "revision_requested"]),
  deterministic: z.boolean(),
  calls_used: z.number().int().min(0),
  calls_limit: z.literal(8),
  regenerate_used: z.number().int().min(0),
  regenerate_limit: z.literal(3),
  accepted_at: isoDateTime.nullable(),
  /** Step đang chạy dở ở một request khác (cùng tiến trình BE) — FE khoá nút chạy thay vì để người dùng bấm rồi nhận 409. */
  running: z.boolean(),
  /**
   * FLF-278 (additive): chỉ có ở dự án theo mẫu bắt buộc (`template_intent = fixed`) — heading của mẫu (nguyên văn, thứ tự
   * mẫu) mà bước soạn; `[]` = bước không soạn mục nào của mẫu (phân tích, kiểm tra). Dự án khác: không có field.
   */
  template_sections: z.array(z.string()).optional()
})

/** GET /projects/:id/steps */
export const stepsResponseSchema = z.object({
  current_phase: z.string().nullable(),
  current_step: z.string().nullable(),
  steps: z.array(stepSummarySchema)
})

/** Trần độ dài input người dùng ghi vào transcript (contract-change 2026-09-15). */
export const ANSWER_MAX_CHARS = 4000
export const ANSWERS_MAX_ITEMS = 20
export const GATE_NOTE_MAX_CHARS = 2000

const answerText = z.string().max(ANSWER_MAX_CHARS)

/** Tin nhắn chat của user gửi kèm lượt chạy/trả lời (FLF-221: chat là nút chạy). */
const userMessage = z.string().trim().min(1).max(ANSWER_MAX_CHARS)

/**
 * `no_idea`: user bấm chip "Mình chưa có ý tưởng" ở B-0.1 — server hỏi gợi mở, không dò chữ trong message (FLF-221).
 */
export const RUN_INTENTS = ["no_idea"] as const
export type RunIntent = (typeof RUN_INTENTS)[number]

/** POST /projects/:id/steps/:stepId/run (SSE) */
export const runStepRequestSchema = z.strictObject({
  session_id: z.string().min(1),
  base_version: baseVersion,
  /**
   * Chạy lại một step đã `accepted` (B7 reopen): đặt `revision_requested`, reset `first_seq/last_seq/accepted_at`
   * rồi chạy như thường. Cần khi mục của step vẫn còn cờ đỏ dù step đã chốt — vd file có đầu mục nhưng I-4 không
   * trích được gì nên Spine trống (gặp thật 2026-09-20).
   */
  reopen: z.boolean().optional(),
  /** Tin nhắn chat khởi động lượt chạy — ghi vào transcript gắn step trước khi Intake (FLF-221). */
  message: userMessage.optional(),
  intent: z.enum(RUN_INTENTS).optional()
})

/**
 * FLF-177 (03-live-status-flow.md §5): CHỈ THÊM sự kiện và field, không đổi sự kiện cũ — FE cũ vẫn chạy.
 * `stage`/`heartbeat` cho biết runner đang làm gì và còn sống; `answer_received` trả lời ngay sau khi user
 * gửi; `draft_retry` nói bằng lời thường khi model trả kết quả hỏng; `auto_accepted`/`phase_progress` cho
 * chuỗi chạy liền theo phase.
 */
export const STEP_EVENT_TYPES = [
  "intake",
  "elicit",
  "answer_needed",
  "answer_received",
  "draft",
  "draft_retry",
  "stage",
  "heartbeat",
  "ops_applied",
  "render",
  "flags",
  "gate_ready",
  "auto_accepted",
  "phase_progress",
  "phase_gate",
  "error"
] as const

export const RUN_STAGES = ["intake", "ask", "draft", "check", "render", "gate"] as const

export const runStageSchema = z.enum(RUN_STAGES)

/** Một dòng tóm tắt thay đổi đọc được cho người (WP-5) — dùng chung cho `ops_applied` và `gate_ready`. */
export const changeSummarySchema = z.object({
  kind: z.enum(["add", "update", "remove"]),
  collection: z.string().min(1),
  id: z.string().nullable(),
  title_vi: z.string(),
  /** Section để nút "xem trong tài liệu" nhảy đúng chỗ. */
  section_id: z.string().nullable().optional()
})

export type ChangeSummary = z.infer<typeof changeSummarySchema>

/** `text` = `statement` (EN); `text_vi` = `statement_vi` (ngôn ngữ user, FLF-221) — thiếu với dữ liệu cũ. */
export const assumptionBriefSchema = z.object({ id: z.string(), text: z.string(), text_vi: z.string().optional(), conflict: z.string().nullable().optional() })

/** Bảng thu gọn hiện ngay ở gate cho step mà kết quả LÀ một bảng (MoSCoW, ma trận quyền) — BUG-20. */
export const gateTableSchema = z.object({
  title_vi: z.string(),
  columns: z.array(z.string()),
  rows: z.array(z.array(z.string())),
  truncated: z.number().int().min(0)
})

/**
 * Một lựa chọn của thẻ hỏi (theo AskUserQuestion): `label` là thứ gửi lại qua `/answer`, `description` nói
 * chọn nó được/mất gì, `preview` là bản so sánh monospace (bố cục màn, cấu trúc bảng). Dạng `string` chỉ
 * còn để đọc run-state `waiting_answer` lưu trước khi đổi hợp đồng — server luôn phát dạng object.
 * FLF-449 (N1): thêm `pros` / `cons` / `risks` (ưu / nhược / rủi ro-giả định, thiếu = rỗng) và `recommended` — đuôi
 * " (Khuyến nghị)" trên `label` vẫn đi kèm cờ để client / run-state cũ đọc được.
 */
export const questionOptionSchema = z.union([z.string().min(1), optionAnalysisSchema])

export const questionSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  /** Nhãn ngắn cho tab của thẻ hỏi. */
  header: z.string().max(12).optional(),
  /** Không có ⇒ câu mở, trả lời bằng ô chat. "Khác…" không nằm ở đây — FE tự thêm. */
  options: z.array(questionOptionSchema).optional(),
  multiple: z.boolean().optional(),
  /** Câu mở đã hỏi ngay trong lời AI (`elicit.delta`): FE không vẽ thẻ cho câu này, vẫn trả lời bằng ô chat. Thiếu ⇒ false. */
  inline: z.boolean().optional(),
  /** FLF-449 (03 #3): vì sao khuyến nghị phương án có `recommended: true`. Không có phương án khuyến nghị ⇒ không có. */
  recommendation_reason: z.string().optional()
})

/** Mỗi sự kiện SSE: `event: <type>` + `data: <JSON>` đúng schema dưới. */
export const stepEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("intake"), step_id: z.string(), phase: z.string(), empty_fields: z.array(z.string()) }),
  z.object({ type: z.literal("elicit"), step_id: z.string(), delta: z.string() }),
  z.object({ type: z.literal("answer_needed"), step_id: z.string(), questions: z.array(questionSchema) }),
  z.object({ type: z.literal("answer_received"), step_id: z.string(), count: z.number().int().min(0) }),
  z.object({ type: z.literal("draft"), step_id: z.string(), attempt: z.number().int().min(1) }),
  z.object({
    type: z.literal("draft_retry"),
    step_id: z.string(),
    attempt: z.number().int().min(1),
    max: z.number().int().min(1),
    /** Lời thường cho user: "kết quả thiếu trường, đang thử lại". Không hiện mã lỗi. */
    reason_vi: z.string()
  }),
  z.object({
    type: z.literal("stage"),
    step_id: z.string(),
    stage: runStageSchema,
    label_vi: z.string(),
    detail_vi: z.string().optional(),
    batch: z.object({ i: z.number().int().min(1), n: z.number().int().min(1) }).optional(),
    est_ms: z.number().int().min(0).optional(),
    /** Chỉ stage `draft` / `check` / `render`: id các mục tài liệu (`data-section-id`) do bước này sở hữu; không có ánh xạ ⇒ bỏ field. */
    section_ids: z.array(z.string()).optional()
  }),
  z.object({ type: z.literal("heartbeat"), step_id: z.string(), stage: runStageSchema, elapsed_ms: z.number().int().min(0) }),
  z.object({ type: z.literal("auto_accepted"), step_id: z.string(), reason_vi: z.string() }),
  z.object({
    type: z.literal("phase_gate"),
    step_id: z.string(),
    phase: z.string(),
    reason_vi: z.string(),
    /** Tóm tắt của CẢ giai đoạn, gồm cả các bước đã tự Accept. */
    summary: z.array(changeSummarySchema),
    new_assumptions: z.array(assumptionBriefSchema),
    steps: z.array(z.object({ step_id: z.string(), label_vi: z.string(), auto_accepted: z.boolean() })),
    flags: z.object({ red: z.number().int().min(0), yellow: z.number().int().min(0), red_delta: z.number().int(), yellow_delta: z.number().int() }).optional(),
    /** Tin nhắn cổng cuối giai đoạn = tin của bước cuối, cộng một câu đếm cho phần tạm hiểu chưa được nói (FLF-241, không gọi model). */
    message_vi: z.string().optional()
  }),
  z.object({
    type: z.literal("phase_progress"),
    step_id: z.string(),
    phase: z.string(),
    step_index: z.number().int().min(1),
    step_total: z.number().int().min(1),
    needs_user: z.boolean()
  }),
  z.object({
    type: z.literal("ops_applied"),
    step_id: z.string(),
    txn: z.string(),
    spine_version: baseVersion,
    changes: z.array(changeDiffSchema),
    /** WP-5: tóm tắt đọc được của lô vừa ghi ("+3 use case: …"). */
    summary: z.array(changeSummarySchema).optional()
  }),
  z.object({
    type: z.literal("render"),
    step_id: z.string(),
    diagram_id: z.string(),
    render_status: z.enum(["ok", "error"]),
    error: z.string().optional()
  }),
  z.object({
    type: z.literal("flags"),
    step_id: z.string(),
    red_open: z.number().int().min(0),
    yellow_open: z.number().int().min(0),
    red_delta: z.number().int().optional(),
    yellow_delta: z.number().int().optional(),
    new_assumptions: z.array(assumptionBriefSchema).optional()
  }),
  z.object({
    type: z.literal("gate_ready"),
    step_id: z.string(),
    actions: z.array(gateActionSchema),
    regenerate_used: z.number().int().min(0),
    calls_used: z.number().int().min(0),
    /** Version cuối cùng của lượt chạy — CAO HƠN `ops_applied` vì render + recompute cờ chạy sau (L11). */
    spine_version: z.number().int().min(1),
    /** Lượt chạy này có ghi được op nào vào Spine không (L11b) — `false` = model trả lô rỗng. */
    wrote_ops: z.boolean(),
    /** Mục step này nuôi mà chạy xong vẫn trống — accept cũng không đóng được cờ `section_empty` (L11b). */
    empty_sections: z.array(z.object({ section_id: z.string(), title: z.string() })),
    /** WP-5 / Lớp 4 "Bạn vừa có": nội dung của gate, không chỉ con số. */
    summary: z.array(changeSummarySchema).optional(),
    new_assumptions: z.array(assumptionBriefSchema).optional(),
    flags: z.object({ red: z.number().int().min(0), yellow: z.number().int().min(0), red_delta: z.number().int(), yellow_delta: z.number().int() }).optional(),
    duration_ms: z.number().int().min(0).optional(),
    credits_used: z.number().min(0).optional(),
    doc_progress: z.object({ before: z.number().min(0).max(100), after: z.number().min(0).max(100) }).optional(),
    table: gateTableSchema.optional(),
    /** Step không đổi gì thì phải nói vì sao (Lớp 4). */
    no_change_reason: z.string().optional(),
    /**
     * FLF-232: tin nhắn AI của cổng (2–4 câu, ngôn ngữ user) — tóm những gì vừa làm, nói điều AI đang tạm hiểu, mời duyệt.
     * Lấy từ `notes` của lượt Draft; thiếu `notes` thì dựng tất định từ `summary[]`. Thiếu hẳn (project cũ) ⇒ FE tự dựng như trước.
     */
    message_vi: z.string().optional(),
    /**
     * FLF-234: bước chạy trong `runPhase` mà server sẽ tự Accept ngay (bước im) — KHÔNG phải cổng chờ user: FE không dựng thẻ cổng/chip.
     * Thiếu ⇒ cổng thật.
     */
    auto: z.boolean().optional()
  }),
  z.object({
    type: z.literal("error"),
    step_id: z.string(),
    code: pipelineErrorCodeSchema,
    message: z.string(),
    retryable: z.boolean(),
    /** FLF-537: `INSUFFICIENT_CREDIT` ⇒ credit lượt gọi cần và ví còn, cho hộp hết credit. */
    meta: z.object({ cost: z.number(), available: z.number() }).optional()
  })
])

export type StepEvent = z.infer<typeof stepEventSchema>

/**
 * POST /projects/:id/phases/:phase/run (SSE) — chạy liền các bước của giai đoạn (R2). Cùng field với `/run`, gồm
 * `message`/`intent` (FLF-221) — controller phải truyền xuống `runPhase`.
 */
export const runPhaseRequestSchema = runStepRequestSchema

/**
 * POST /projects/:id/steps/:stepId/answer. `message` (FLF-221): user gõ chat tự do thay vì bấm thẻ — `answers` được
 * rỗng khi có `message`; thiếu cả hai ⇒ 400.
 */
export const stepAnswerRequestSchema = z
  .strictObject({
    session_id: z.string().min(1),
    answers: z
      .array(z.object({ question_id: z.string().min(1), answer: z.union([answerText, z.array(answerText).max(ANSWERS_MAX_ITEMS)]) }))
      .max(ANSWERS_MAX_ITEMS),
    message: userMessage.optional()
  })
  .refine((body) => body.answers.length > 0 || body.message !== undefined, {
    message: "Cần ít nhất một câu trả lời hoặc một tin nhắn",
    path: ["answers"]
  })

/** POST /projects/:id/steps/:stepId/gate — revision/accept_as_is bắt buộc note (lý do). */
export const gateRequestSchema = z
  .strictObject({
    /** Session pipeline của project — cùng kiểm `NOT_PIPELINE_SESSION` như `/run`, `/answer`. */
    session_id: z.string().min(1),
    action: gateActionSchema,
    note: z.string().trim().min(1).max(GATE_NOTE_MAX_CHARS).optional(),
    base_version: baseVersion,
    /** S-5.4: Regenerate ở mức function. */
    function_id: z.string().min(1).optional()
  })
  .refine((v) => !(v.action === "revision" || v.action === "accept_as_is") || v.note !== undefined, {
    message: "revision và accept_as_is bắt buộc note",
    path: ["note"]
  })

export const gateResponseSchema = z.object({
  step: stepSummarySchema,
  next_step: z.string().nullable(),
  spine_version: baseVersion,
  /** FLF-232: sau `revision`, lời AI xác nhận bằng chữ điều vừa sửa (từ `notes` của lượt soạn lại). Thiếu với accept/regenerate. */
  message_vi: z.string().optional(),
  /** FLF-489: bước vừa duyệt đã từng được chốt trước lượt này (chạy lại bước đã qua, hoặc bước bị hoà giải mở lại). Client không tự chạy tiếp quy trình, trừ khi chính nó đang chạy liền cả giai đoạn. */
  rerun: z.boolean().optional(),
  /** FLF-482 (C2): lời sửa (một phần) nằm ngoài mục bước này ghi được ⇒ client mở Sửa tài liệu với đúng câu này (bản xem trước + Áp dụng). Chỉ có sau `revision`. */
  route_to_change: z.object({ instruction: z.string() }).optional()
})

// ─── progress / flags ────────────────────────────────────────────

export const sectionStatusSchema = z.enum(["derived", "stale", "accepted", "draft"])

/** GET /projects/:id/progress (T09) */
export const progressResponseSchema = z.object({
  readiness: z.object({
    accepted_pct: z.number().min(0).max(100),
    awaiting_reaccept: z.number().int().min(0),
    red_open: z.number().int().min(0),
    stale: z.number().int().min(0)
  }),
  progress: z.object({
    done: z.number().int().min(0),
    total: z.number().int().min(0),
    current_phase: z.string().nullable(),
    current_step: z.string().nullable(),
    show_percent: z.boolean()
  }),
  /** FLF-461: chế độ 3/4 đếm số mục còn cần xử lý thay vì 12 giai đoạn. Dự án khác ⇒ vắng / null. */
  section_progress: z.object({ remaining: z.number().int().min(0), total: z.number().int().min(0) }).nullable().optional(),
  sections: z.array(
    z.object({
      id: z.string().min(1),
      status: sectionStatusSchema,
      awaiting_reaccept: z.boolean(),
      required: z.boolean(),
      derived: z.boolean()
    })
  )
})

/** POST /projects/:id/resume — revert step `in_progress` dang dở (nếu có) rồi trả tiến độ. */
export const resumeResponseSchema = z.object({
  reverted_step: z.string().nullable(),
  spine_version: baseVersion,
  progress: progressResponseSchema
})

// ─── mức duyệt / không hỏi lại / thay đổi tự qua (FLF-337) ─────────

/** PATCH /projects/:id/review-mode */
export const reviewModeRequestSchema = z.strictObject({ review_mode: z.enum(["strict", "balanced", "fast", "milestones"]) })
export const reviewModeResponseSchema = z.object({ review_mode: z.enum(["strict", "balanced", "fast", "milestones"]), spine_version: z.number().int().min(0) })

/** PATCH /projects/:id/skip-confirm-sections — thêm / gỡ section khỏi danh sách "không hỏi lại". */
export const skipConfirmSectionsRequestSchema = z
  .strictObject({ add: z.array(z.string().min(1)).max(50).optional(), remove: z.array(z.string().min(1)).max(50).optional() })
  .refine((b) => (b.add?.length ?? 0) + (b.remove?.length ?? 0) > 0, { message: "Cần ít nhất một section để thêm hoặc gỡ." })
export const skipConfirmSectionsResponseSchema = z.object({ skip_confirm_sections: z.array(z.string()), spine_version: z.number().int().min(0) })

/** GET /projects/:id/auto-passed · POST /projects/:id/auto-passed/seen */
export const autoPassedItemSchema = z.object({
  id: z.string().min(1),
  step_id: z.string().min(1),
  label_vi: z.string(),
  reason_vi: z.string(),
  at: isoDateTime,
  seen: z.boolean()
})
export const autoPassedResponseSchema = z.object({ total: z.number().int().min(0), unseen: z.number().int().min(0), items: z.array(autoPassedItemSchema) })
export const autoPassedSeenRequestSchema = z.strictObject({ ids: z.array(z.string().min(1)).max(500).optional() })
export const autoPassedSeenResponseSchema = z.object({ unseen: z.number().int().min(0) })

// ─── run-state (WP-4 / 03-live-status-flow §5) ───────────────────

/** GET /projects/:id/steps/:stepId/run-state · GET /projects/:id/run-state/active */
export const runStateResponseSchema = z.object({
  step_id: z.string().min(1),
  run_id: z.string().min(1),
  status: z.enum(["running", "waiting_answer", "gate", "done", "interrupted", "cancelled"]),
  stage: runStageSchema,
  detail_vi: z.string().nullable(),
  batch: z.object({ i: z.number().int().min(1), n: z.number().int().min(1) }).nullable(),
  started_at: isoDateTime,
  last_event_at: isoDateTime,
  /** Lượt còn sống (khoá chưa hết hạn) hay đã chết giữa chừng. */
  alive: z.boolean(),
  questions: z.array(questionSchema).nullable(),
  gate_payload: z.unknown().nullable(),
  /** FLF-234: sự kiện `phase_gate` của bước cuối giai đoạn đang chờ duyệt (đủ tin nhắn + giả định cả giai đoạn); thiếu/null ⇒ bước lẻ. */
  phase_gate: z.unknown().nullable().optional(),
  events: z.array(z.unknown()),
  error: z.object({ code: z.string(), message: z.string() }).nullable(),
  /**
   * FLF-332: `ai_error` ⇒ lượt gãy vì AI lỗi (đã tự thử lại, credit đã hoàn), bước **tạm dừng**: `/run-state/active` vẫn trả
   * lượt này sau khi mở lại trang để FE dựng banner "Thử lại ngay / Để sau" tại bước đó. Thiếu/null ⇒ gián đoạn thường.
   */
  paused_reason: z.enum(["ai_error", "credits"]).nullable().optional(),
  /**
   * BF §3.2 (hai người sửa cùng lúc): người khởi động lượt (`userId`) + tên hiển thị. Câu hỏi đang chờ (`waiting_answer`)
   * **treo ở người đó** — người khác thấy "<by_name> đang trả lời câu hỏi…", không thấy thẻ câu hỏi; `/answer` của họ ⇒ 403.
   */
  by: z.string().nullable().optional(),
  by_name: z.string().nullable().optional()
})

// ─── run-estimate (FLF-332) ───────────────────────────────────────

/** GET /projects/:id/run-estimate?scope=unit|all&from= */
export const runEstimateQuerySchema = z.object({
  /** `unit`: chỉ đơn vị giai đoạn của bước đầu; `all`: tới hết pipeline (sau Approve Brief). */
  scope: z.enum(["unit", "all"]).default("all"),
  /** Id bước hoặc đơn vị giai đoạn (`S-4`, `S-5@S03`) để bắt đầu đếm; thiếu ⇒ bước tới lượt. */
  from: z.string().min(1).optional(),
  /** FLF-466 P08: lần báo cần tính; thiếu ⇒ theo `progress.credit_ack_required` nếu có. */
  scope_kind: z.enum(["after_brief", "screens_locked", "screens_added", "reference_documents"]).optional()
})

export const creditAckRequiredSchema = z.object({
  scope: z.enum(["after_brief", "screens_locked", "screens_added", "reference_documents"]),
  credits: z.number().min(0),
  created_at: z.string(),
  screens: z.array(z.string()).optional(),
  documents: z.number().int().min(0).optional()
})

export const screenRangeSchema = z.object({
  min: z.number().int().min(0),
  max: z.number().int().min(0),
  credits_per_screen: z.number().min(0),
  credits_min: z.number().min(0),
  credits_max: z.number().min(0),
  inputs: z.object({ goals: z.number().int(), other_requirements: z.number().int(), feature_notes: z.number().int(), total: z.number().int() }),
  /** FLF-485: căn cứ của dải — ghi chú quy mô trong Brief hay đầu vào S-1. */
  basis: z.enum(["scale_note", "inputs"]),
  estimated: z.literal(true)
})

export const runEstimateUnitSchema = z.object({
  unit: z.string().min(1),
  /** FLF-485 (#18): nhãn người dùng đọc được (tên màn / nhãn giai đoạn) để FE không hiện mã đơn vị. */
  label: z.string(),
  steps: z.number().int().min(0),
  ai_steps: z.number().int().min(0),
  interview_credits: z.number().min(0),
  /** Cận trên (= `credits_max`). */
  credits: z.number().min(0),
  /** FLF-485: cận dưới / cận trên; đơn vị chính xác thì bằng nhau, chỉ đơn vị S-5 ước tính mới khác. */
  credits_min: z.number().min(0),
  credits_max: z.number().min(0),
  /** Khoảng số màn, chỉ có ở đơn vị S-5 ước tính (chưa có danh sách màn). */
  screens: z.object({ min: z.number().int().min(0), max: z.number().int().min(0) }).optional()
})

export const runEstimateResponseSchema = z.object({
  scope: z.enum(["unit", "all"]),
  from_step: z.string().nullable(),
  units: z.array(runEstimateUnitSchema),
  steps_total: z.number().int().min(0),
  ai_steps_total: z.number().int().min(0),
  /** Cận trên (= `credits_max`). */
  credits_total: z.number().min(0),
  credits_min: z.number().min(0),
  credits_max: z.number().min(0),
  /** `screens` = đã có màn (chính xác); còn lại là khoảng đoán theo use case / Brief / mặc định; null khi lượt chạy không đi qua vòng màn hình. */
  screen_estimate: z
    .object({ min: z.number().int().min(0), max: z.number().int().min(0), basis: z.enum(["screens", "use_cases", "brief", "default"]) })
    .nullable(),
  /** `balance − reserved` của ví org sở hữu project; null khi không xác định được ví. */
  available_credits: z.number().nullable(),
  // FLF-466 P08 — chỉ thêm trường
  scope_kind: z.enum(["after_brief", "screens_locked", "screens_added", "reference_documents"]).nullable(),
  screen_range: screenRangeSchema.nullable(),
  ack_required: creditAckRequiredSchema.nullable()
})

/** POST /projects/:id/run-estimate/ack — user xác nhận lần báo credit đang chờ (FLF-466 P08). */
export const runEstimateAckResponseSchema = z.object({
  scope: z.enum(["after_brief", "screens_locked", "screens_added", "reference_documents"]),
  credits: z.number().min(0),
  spine_version: z.number().int()
})

/** POST /projects/:id/steps/:stepId/cancel */
export const cancelRunRequestSchema = z.strictObject({ run_id: z.string().min(1).optional() })
export const cancelRunResponseSchema = z.object({ cancelled: z.boolean(), run_id: z.string().nullable() })

/** GET /projects/:id/flags?level=&open= */
export const flagsQuerySchema = z.object({
  level: z.enum(["red", "yellow"]).optional(),
  open: z.enum(["true", "false"]).optional()
})
export const flagsResponseSchema = z.array(flagSchema)

/** POST /projects/:id/flags/:flagId/waive */
export const waiveRequestSchema = z.strictObject({ reason: z.string().trim().min(WAIVE_REASON_MIN_LENGTH) })
export const waiveResponseSchema = flagSchema

/** POST /projects/:id/flags/:flagId/keep (FLF-329): giữ nguyên + lý do, cờ vẫn mở */
export const keepRequestSchema = z.strictObject({ reason: z.string().trim().min(WAIVE_REASON_MIN_LENGTH) })
export const keepResponseSchema = flagSchema

/** POST /projects/:id/flags/:flagId/acknowledge — Lead xác nhận một cờ nghi sai nghiệp vụ (không có bản xác nhận tất cả). */
export const acknowledgeRequestSchema = z.strictObject({ note: z.string().max(1000).nullable().optional() })
export const acknowledgementSchema = z.object({
  flag_id: z.string(),
  user_id: z.string(),
  note: z.string().nullable(),
  message: z.string(),
  at: z.string()
})

/** POST /projects/:id/flags/recompute */
export const recomputeFlagsRequestSchema = z.strictObject({ at_baseline: z.boolean().optional() })

// ─── traceability / document / export / baseline / diagram ───────

export const traceabilityEntitySchema = z.enum(["actor", "use_case", "function", "screen", "entity", "nfr", "feature", "business_rule"])

/** GET /projects/:id/traceability?entity=&id= */
export const traceabilityQuerySchema = z.object({ entity: traceabilityEntitySchema, id: z.string().min(1) })
export const traceabilityResponseSchema = z.object({
  nodes: z.array(z.object({ kind: traceabilityEntitySchema, id: z.string(), label: z.string() })),
  edges: z.array(z.object({ from: z.string(), to: z.string(), field: z.string() }))
})

/** GET /projects/:id/document?source=draft|baseline&baseline_id= — trả RenderedDocument (T05). */
export const documentQuerySchema = z.object({
  source: z.enum(["draft", "baseline"]).default("draft"),
  baseline_id: z.string().min(1).optional()
})

/** POST /projects/:id/assemble (T15) */
export const assembleRequestSchema = z.strictObject({ base_version: baseVersion })
export const assembleResponseSchema = z.object({ spine_version: baseVersion, sections: z.number().int().min(0), generated_at: isoDateTime })

/** Ngôn ngữ tài liệu (FLF-265): `vi` | `en`. */
const documentLocale = z.enum(["vi", "en"])

/**
 * GET /projects/:id/export/word|pdf?source=&baseline_id=&lang= — body là file .docx / .pdf. `lang` (FLF-334 B): không
 * truyền ⇒ ngôn ngữ tài liệu của dự án (như trước); khác ⇒ dựng từ lớp bản dịch, thiếu bản dịch ⇒ 409
 * `TRANSLATION_INCOMPLETE`. GET /document (16) không nhận `lang` — luôn theo ngôn ngữ dự án.
 */
export const exportWordQuerySchema = documentQuerySchema.extend({ lang: documentLocale.optional() })

// ─── Ngôn ngữ tài liệu (FLF-265) ──────────────────────────────────
// Ngôn ngữ đọc từ `Project.documentLanguage`; tải file (18, 34, mode 1 #14) nhận thêm `?lang=` (FLF-334 B). Spine mode 2
// vẫn tiếng Anh; chữ ngôn ngữ khác lấy từ lớp bản dịch (khoá theo hash chữ gốc). GET không bao giờ gọi model.

/** `meta.translation` của GET /document (16) khi ngôn ngữ tài liệu ≠ ngôn ngữ gốc. `missing` = đơn vị đang in chữ gốc. */
export const documentTranslationMetaSchema = z.object({
  locale: documentLocale,
  source_locale: documentLocale,
  missing: z.number().int().min(0)
})

/**
 * FLF-334 B — phạm vi của #26 / #27: `locale` (mặc định ngôn ngữ tài liệu) + đích snapshot tuỳ chọn, cùng giá trị lượt tải
 * dùng: `baseline_id` (mode 2, như #18 — `_id` hoặc `BLnnn`) hoặc `version` (mode 1, DocVersion có snapshot baseline). Có
 * đích ⇒ đếm / dịch đơn vị của snapshot đó thay vì Spine hiện tại. Không truyền cả hai cùng lúc.
 */
const translationScopeFields = {
  locale: documentLocale.optional(),
  baseline_id: z.string().min(1).optional(),
  version: docVersionString.optional()
}
const oneSnapshotTarget = (v: { baseline_id?: string; version?: string }) => !(v.baseline_id !== undefined && v.version !== undefined)
const oneSnapshotTargetMessage = { message: "Chỉ chọn một trong baseline_id hoặc version.", path: ["version"] }

/** GET /projects/:id/translations/status?locale=&baseline_id=|version= (FLF-334 B). Strict: key lạ (vd `lang`) ⇒ 400, không lặng lẽ đếm ngôn ngữ tài liệu. */
export const translationStatusQuerySchema = z.strictObject(translationScopeFields).refine(oneSnapshotTarget, oneSnapshotTargetMessage)

/** GET /projects/:id/translations/status — ước tính trước khi dịch (BR-01). Ngôn ngữ = gốc ⇒ `total: 0`. */
export const translationStatusResponseSchema = z.object({
  locale: documentLocale,
  source_locale: documentLocale,
  total: z.number().int().min(0),
  missing: z.number().int().min(0),
  batches: z.number().int().min(0),
  estimated_credits: z.number().int().min(0)
})

/** POST /projects/:id/translations/run — dịch tối đa `max_batches` lô phần còn thiếu; FE gọi lại tới `remaining = 0`. */
export const translationRunRequestSchema = z.strictObject({
  max_batches: z.number().int().min(1).max(10).optional(),
  /** FLF-334 B: ngôn ngữ đích (mặc định ngôn ngữ tài liệu) + đích snapshot `baseline_id` / `version` như #26. */
  ...translationScopeFields
}).refine(oneSnapshotTarget, oneSnapshotTargetMessage)
export const translationRunResponseSchema = z.object({
  translated: z.number().int().min(0),
  remaining: z.number().int().min(0),
  credits_used: z.number().int().min(0)
})

// ─── Comment ghim vào nội dung (UC-49, endpoint 28–31) ──────────
// Comment không đổi nội dung (BR-05). Chuyển thành CR qua `comment_id` của POST /change-requests
// (`change-request.dto.ts`, `import-change-contract.md` #16).

/** Thông báo theo đặc tả UC-49 (SRS v6 §3.9.3, Abnormal case). */
const commentText = z
  .string({ error: "Comment không được để trống." })
  .trim()
  .min(1, "Comment không được để trống.")
  .max(COMMENT_TEXT_MAX, `Comment dài quá ${COMMENT_TEXT_MAX} ký tự.`)

/** Mã user (ObjectId), chuẩn về chữ thường để so khớp với `String(ObjectId)`. */
const userIdString = z
  .string()
  .regex(/^[a-f0-9]{24}$/i, "Mã người dùng không hợp lệ.")
  .transform((id) => id.toLowerCase())
/** Người được tag `@`: thành viên org (service kiểm), không trùng, tối đa `COMMENT_MENTION_MAX`. */
const mentionIds = z
  .array(userIdString)
  .max(COMMENT_MENTION_MAX, `Chỉ tag được tối đa ${COMMENT_MENTION_MAX} người.`)
  .transform((ids) => [...new Set(ids)])
  .default([])

/** GET /projects/:id/comments?status= (28) — mặc định chỉ comment còn mở ("Show resolved" tắt). */
export const listCommentsQuerySchema = z.object({
  status: z.enum(["open", "all"]).default("open")
})

/** POST /projects/:id/comments (29) — Viewer chỉ trên baseline (BR-27); `anchor.label`/`excerpt` do server dựng. */
export const createCommentSchema = z.strictObject({
  version: z.strictObject({
    source: z.enum(["draft", "baseline"]),
    /** `id` (`BLnnn`) hoặc `snapshot_ref` mà `GET /baselines` trả; bỏ trống với baseline ⇒ baseline mới nhất. */
    baseline_id: z.string().trim().min(1).max(100).optional()
  }),
  anchor: z.strictObject({
    section_id: z.string().trim().min(1).max(200),
    block_index: z.number().int().min(0).nullable().default(null)
  }),
  text: commentText,
  /** Chỉ Lead gửi được (khác ⇒ 403 COMMENT_ASSIGN_FORBIDDEN); phải là Lead/Analyst của org (khác ⇒ 400). */
  assignee_id: userIdString.nullish(),
  mention_ids: mentionIds
})

/** POST /projects/:id/comments/:commentId/replies (30) */
export const replyCommentSchema = z.strictObject({ text: commentText, mention_ids: mentionIds })

/** PATCH /projects/:id/comments/:commentId/assignee — Lead giao / đổi / bỏ giao (`null`). */
export const assignCommentSchema = z.strictObject({ assignee_id: userIdString.nullable() })

/** `:commentId` của 30, 31. */
export const commentParamsSchema = z.object({
  commentId: z.string().regex(COMMENT_ID_PATTERN, "Mã comment không hợp lệ.")
})

/**
 * POST /projects/:id/comments/:commentId/resolve (31) — hai nhánh kết luận của `business-flow.md §3.5`:
 * `fixed` (đã sửa qua chat) hoặc `kept` (giữ nguyên, **bắt buộc lý do**). Lý do là thứ Lead đọc khi
 * duyệt lại, nên không cho để trống hay viết cho có.
 */
export const resolveCommentSchema = z
  .strictObject({
    kind: z.enum(COMMENT_RESOLUTIONS),
    reason: z.string().trim().max(COMMENT_TEXT_MAX).nullish(),
    /** `fixed`: lượt thay đổi đã sửa theo comment (`Change.txn`) — thiếu ⇒ service trả 400 COMMENT_FIX_CHANGE_REQUIRED. */
    txn: z.string().trim().min(1).max(100).nullish()
  })
  .refine((v) => v.kind !== "kept" || (v.reason?.length ?? 0) >= KEEP_REASON_MIN_LENGTH, {
    path: ["reason"],
    message: `Giữ nguyên thì phải nêu lý do (ít nhất ${KEEP_REASON_MIN_LENGTH} ký tự).`
  })
  .transform((v) => ({ kind: v.kind, reason: v.kind === "kept" ? (v.reason as string) : null, txn: v.kind === "fixed" ? (v.txn ?? null) : null }))

const commentPersonSchema = z.object({ _id: z.string().min(1), name: z.string().nullable(), email: z.string().nullable() })
const orgRole = z.enum(ORG_ROLES)

/** `Comment` — response của 29, 30, 31; 28 trả mảng, cũ trước. */
export const commentSchema = z.object({
  comment_id: z.string().regex(COMMENT_ID_PATTERN),
  version: z.object({ source: z.enum(["draft", "baseline"]), baseline_id: z.string().nullable(), label: z.string().min(1) }),
  anchor: z.object({
    section_id: z.string().min(1),
    block_index: z.number().int().min(0).nullable(),
    label: z.string(),
    excerpt: z.string().nullable()
  }),
  author: commentPersonSchema,
  author_role: orgRole,
  text: z.string().min(1).max(COMMENT_TEXT_MAX),
  /** Người được giao; `null` = chưa giao. */
  assignee: commentPersonSchema.nullable().default(null),
  /** Người được tag `@` trong comment. */
  mentions: z.array(commentPersonSchema).default([]),
  status: z.enum(COMMENT_STATUSES),
  resolution: z
    .object({
      kind: z.enum(COMMENT_RESOLUTIONS),
      reason: z.string().nullable(),
      /** Lượt thay đổi đã sửa comment; `kept` và comment `fixed` cũ ⇒ `null`. */
      txn: z.string().nullable().default(null),
      spine_version: z.number().int().nullable().default(null),
      cr_id: z.string().nullable().default(null),
      /** Người làm lượt sửa (có thể khác `handled_by`); tác nhân hệ thống ⇒ `null`. */
      changed_by: commentPersonSchema.nullable().default(null),
      changed_at: isoDateTime.nullable().default(null)
    })
    .nullable()
    .default(null),
  /** FLF-271: bước sở hữu mục được ghim (`stepsOf(section_id)`) — FE hiện "thuộc bước …"; mục nhóm / ngoài mẫu ⇒ `[]`. */
  step_ids: z.array(z.string()).default([]),
  cr_id: z.string().nullable(),
  handled_by: commentPersonSchema.nullable(),
  handled_at: isoDateTime.nullable(),
  replies: z.array(
    z.object({ author: commentPersonSchema, author_role: orgRole, text: z.string().min(1), mentions: z.array(commentPersonSchema).default([]), at: isoDateTime })
  ),
  created_at: isoDateTime
})
export const commentsResponseSchema = z.array(commentSchema)

export type CreateCommentDTO = z.infer<typeof createCommentSchema>

/** POST /projects/:id/baseline (T19) — Lead duyệt; 422 BASELINE_BLOCKED nếu còn cờ đỏ. */
export const baselineRequestSchema = z.strictObject({ base_version: baseVersion })
export const baselineResponseSchema = baselineSchema
export const baselinesResponseSchema = z.array(baselineSchema)

/** POST /projects/:id/baseline/submit (32) — Analyst gửi Lead duyệt (UC-45). */
export const baselineSubmitRequestSchema = z.strictObject({ base_version: baseVersion })

/**
 * POST /projects/:id/baseline/reject (33) — Lead từ chối kèm lý do và comment đã ghim (UC-46).
 * `business-flow.md §3.5`: "bắt buộc lý do **+ comment ghim**" — từ chối bằng mỗi câu lý do thì Analyst
 * không biết sửa chỗ nào và không step nào được mở lại, nên `comment_ids` phải có ít nhất một mã.
 */
export const baselineRejectRequestSchema = z.strictObject({
  base_version: baseVersion,
  reason: z.string().trim().min(1).max(2000),
  comment_ids: z.array(z.string().trim().regex(COMMENT_ID_PATTERN)).min(1).max(100)
})

export const baselineSubmissionResponseSchema = baselineSubmissionSchema

// ─── Hàng việc chờ quyết + tài liệu tham khảo (FLF-443, endpoint 51–55) ──

/**
 * GET /projects/:id/pending-queue (51) — hàng việc chờ người quyết, Code xếp: loại việc → bước soạn sở hữu → section →
 * phần tử. Chỉ thứ tự và danh tính: FE dựng câu hỏi / câu trích từ Spine đã tải. Chỉ đọc, không gọi model.
 */
export const pendingKindSchema = z.enum(["assumption", "brief_note", "screen", "flag_red", "flag_yellow_group"])
export const pendingItemSchema = z.object({
  /** `<kind>:<id>`; nhóm cờ vàng: `flag_yellow_group:<entity_path | rule_id@section_id>`. */
  key: z.string().min(1),
  kind: pendingKindSchema,
  /** `false` chỉ với `flag_yellow_group` (không chặn, lượt chính khi hết việc chặn). */
  blocking: z.boolean(),
  owner_step: z.string().min(1),
  section_id: z.string().nullable(),
  /** Phần tử Spine đã chuẩn hoá `<collection>[id=X]`; không chuẩn hoá được ⇒ `null`. */
  entity_path: z.string().nullable(),
  /** Số việc khác cùng `entity_path` thuộc bước soạn sau; 0 ⇒ FE không hiện lý do xếp trước. */
  dependents: z.number().int().min(0),
  refs: z.object({
    assumption_id: z.string().optional(),
    addendum_id: z.string().optional(),
    screen_id: z.string().optional(),
    flag_ids: z.array(z.string()).optional()
  })
})
export const pendingQueueResponseSchema = z.object({ total: z.number().int().min(0), items: z.array(pendingItemSchema) })

/** GET /projects/:id/documents/:docId/text (52) — chữ tài liệu tham khảo, chia đoạn đúng mã `D<n>-P<mm>` của `GET /sources`. */
export const referenceDocumentTextSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  paragraphs: z.array(z.object({ para_id: z.string().min(1), text: z.string() }))
})

export type PendingKind = z.infer<typeof pendingKindSchema>
export type PendingItem = z.infer<typeof pendingItemSchema>
export type PendingQueue = z.infer<typeof pendingQueueResponseSchema>
export type ReferenceDocumentText = z.infer<typeof referenceDocumentTextSchema>
