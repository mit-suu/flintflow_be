/**
 * Zod request/response cho API change request mode 1 (Flow 3, UC-48…UC-53, UC-81, UC-82). FLF-171, plan §5.4 + §5.6.
 * Tài liệu: `docs/api/import-change-contract.md`. Envelope `{ data, meta?, error }` như `pipeline.dto.ts`.
 */

import { z } from "zod"
import { CR_PAUSE_REASONS, CR_STATUSES } from "./change-request.state.js"
import {
  CR_ID_PATTERN,
  CR_SOURCE_KINDS,
  GROUP_DECISIONS,
  GROUP_ID_PATTERN,
  LOCATION_CONCLUSIONS,
  LOCATION_FOUND_BY,
  LOCATION_ID_PATTERN,
  CR_MATERIAL_KINDS,
  CR_MATERIAL_MAX_CHARS,
  CR_MAX_FLAG_IDS,
  MATERIAL_ID_PATTERN,
  NEW_CR_SOURCE_KINDS
} from "./change-request.constants.js"
import { COMMENT_ID_PATTERN } from "../comment/comment.model.js"
import { ORIGINAL_DIAGRAM_KINDS } from "../spine/original-diagram.js"

const id = z.string().min(1)
const isoDateTime = z.iso.datetime({ offset: true })
const baseVersion = z.number().int().min(1)
const text = (max: number) => z.string().trim().min(1).max(max)

export const crIdSchema = z.string().regex(CR_ID_PATTERN, "Mã change request không hợp lệ.")
export const locationIdSchema = z.string().regex(LOCATION_ID_PATTERN, "Mã vị trí cần sửa không hợp lệ.")
export const materialIdSchema = z.string().regex(MATERIAL_ID_PATTERN, "Mã tài liệu bổ sung không hợp lệ.")
export const groupIdSchema = z.string().regex(GROUP_ID_PATTERN, "Mã nhóm thay đổi không hợp lệ.")

/** Hình xem trước của vị trí sơ đồ gốc: loại sơ đồ, chủ (loại gắn phần tử), phần thứ mấy (use case tách theo feature). */
export const diagramPreviewQuerySchema = z.object({
  kind: z.enum(ORIGINAL_DIAGRAM_KINDS as unknown as [string, ...string[]]),
  owner: z.string().trim().min(1).max(100).optional(),
  part: z.coerce.number().int().min(0).max(50).default(0),
  /** FLF-511: khoá chỗ `<custom_id>:<thứ tự>` (lấy từ `diagram_slots` của vị trí). Không có ⇒ khối đầu tiên khớp (loại, chủ) như cũ. */
  slot: z.string().trim().min(1).max(200).optional(),
  /** `after` = sơ đồ FlintFlow sau CR (mặc định); `original` = ảnh gốc của file đang giữ ở chỗ đó; `at_proposal` / `current` = hình lúc AI soạn / hiện tại cho so sánh 3 cột khi hai người sửa cùng lúc */
  variant: z.enum(["after", "original", "at_proposal", "current"]).default("after")
})

/** Lý do từ chối group / đóng / huỷ — đủ dài để có nghĩa khi đọc lại lịch sử. */
export const DECISION_REASON_MIN_LENGTH = 10

// ─── thành phần ──────────────────────────────────────────────────

export const crSourceSchema = z.strictObject({
  kind: z.enum(CR_SOURCE_KINDS),
  ref: z.string().trim().max(500).nullable().default(null),
  note: z.string().trim().max(2000).nullable().default(null)
})

export const crStatusSchema = z.enum(CR_STATUSES)

export const changeRequestDtoSchema = z.object({
  cr_id: crIdSchema,
  project_id: id,
  title: z.string(),
  description: z.string(),
  source: crSourceSchema,
  requester: z.string(),
  status: crStatusSchema,
  paused: z.object({ reason: z.enum(CR_PAUSE_REASONS), at: isoDateTime }).nullable(),
  clarifications: z.array(
    z.object({
      round: z.number().int().min(1),
      questions: z.array(z.string()),
      answers: z.array(z.string()),
      /** Phase 7: đáp án AI gợi ý, song song `questions` (`[]` cho câu không có gợi ý). */
      suggestions: z.array(z.array(z.string())),
      /** FLF-474: loại từng câu, song song `questions` ("contradiction" bắt buộc trả lời, "ambiguous" bỏ qua được); CR cũ ⇒ `[]`. */
      kinds: z.array(z.enum(["contradiction", "ambiguous"])).default([]),
      /** FLF-546: câu người dùng gõ tự do trong ô chat thay cho trả lời từng câu (khi có thì `answers` = `[]`). */
      free_reply: z.string().optional()
    })
  ),
  /** FLF-474: nhãn vòng làm rõ đang chờ trả lời — BE đếm đúng như `runClarify`; `extra` = vòng thêm sau trần 3 (câu mâu thuẫn). `null` khi không chờ. */
  clarify_round: z.object({ n: z.number().int().min(1), max: z.number().int().min(1), extra: z.boolean() }).nullable().default(null),
  base_doc_version: z.string().min(1),
  result_doc_version: z.string().nullable(),
  created_by: id,
  /** Tên người tạo CR (BA giữ đề xuất) — BF §3.2 "treo ở người đó". */
  created_by_name: z.string().nullable().optional(),
  /** Email người tạo CR, hiện cạnh tên để phân biệt người trùng tên. */
  created_by_email: z.string().nullable().optional(),
  submitted_at: isoDateTime.nullable(),
  decided_by: id.nullable(),
  closed_reason: z.string().nullable(),
  /** FLF-445: cờ CR này sửa (tạo từ hàng việc chờ quyết); CR khác ⇒ `[]`. */
  flag_ids: z.array(z.string()).default([]),
  /** Mode 1 v3: bản xem trước đính kèm lúc tạo (gợi ý cho C-2/C-3/C-4), không có ⇒ `null`. */
  seed: z.object({ instruction: z.string().nullable(), ops: z.array(z.record(z.string(), z.unknown())), targets: z.array(z.string()) }).nullable(),
  /** Mode 1 v3 phase 7: tài liệu bổ sung (chữ đã tách) — ngữ cảnh cho C-2, C-4, 3.9. */
  materials: z.array(
    z.object({
      material_id: materialIdSchema,
      kind: z.enum(CR_MATERIAL_KINDS),
      name: z.string(),
      text: z.string(),
      truncated: z.boolean(),
      round: z.number().int().min(0),
      added_at: isoDateTime
    })
  ),
  /** Mode 1 v3 phase 7: dữ kiện C-2 báo vẫn thiếu khi hết vòng hỏi — C-4 sẽ phải giả định. */
  missing_info: z.array(z.string()),
  /**
   * C-2 đọc câu trả lời vừa gửi và thấy người yêu cầu muốn rút lại yêu cầu (lời tự gõ mà luật rút lại của FE không bắt) ⇒
   * FE hỏi "Huỷ change request?" trước khi đi tiếp. Chỉ là gợi ý: không ai tự huỷ CR.
   */
  withdraw_suggested: z.boolean(),
  /** Phase 8: lệnh sửa gộp thêm (chat) theo thứ tự. */
  /** `after_round`: số vòng làm rõ đã có lúc gộp - FE đặt lệnh sau đúng vòng đó trong luồng tin. */
  amendments: z.array(z.object({ text: z.string(), at: isoDateTime, after_round: z.number().int().min(0) })),
  /**
   * FLF-529: câu hỏi giữa chừng + câu AI trả lời, theo thứ tự (không phải yêu cầu bổ sung). `after_round` / `while_asking`:
   * vị trí so với các vòng làm rõ (CR cũ không có ⇒ FE để cuối luồng như trước).
   */
  side_messages: z.array(
    z.object({ question: z.string(), reply: z.string(), at: isoDateTime, after_round: z.number().int().min(0).optional(), while_asking: z.boolean().optional() })
  ),
  created_at: isoDateTime,
  updated_at: isoDateTime
})

/**
 * Vị trí CR — mode 1 v2 (FLF-186): phần tử Spine (`path`) + section hiển thị nó, thay `block_id`/`block` của file docx.
 * `current_text`: giá trị hiện tại của phần tử (JSON ổn định) để FE hiện mà không cần gọi thêm; `""` nếu đã bị xoá.
 * Vị trí "thêm mới" (`arr[]`, FLF-308): `current_text` và `proposal.old_text` là `"[]"`, `proposal.new_text` chỉ gồm phần
 * tử được thêm (phần tử có sẵn là các vị trí riêng).
 */
export const changeLocationDtoSchema = z.object({
  location_id: locationIdSchema,
  path: z.string().min(1),
  section_id: z.string().min(1),
  section_title: z.string(),
  current_text: z.string(),
  found_by: z.array(z.enum(LOCATION_FOUND_BY)),
  entity_paths: z.array(z.string()),
  /** Hybrid retrieval: điểm gần nghĩa (0..1) của vị trí `found_by: vector`, còn lại `null`. Tuỳ chọn — client cũ bỏ qua. */
  vector_score: z.number().nullable().optional(),
  owner_step: z.string().nullable(),
  conclusion: z.enum(LOCATION_CONCLUSIONS).nullable(),
  reason: z.string().nullable(),
  proposal: z
    .object({
      old_text: z.string(),
      new_text: z.string().nullable(),
      comment_text: z.string().nullable(),
      spine_ops: z.array(z.unknown()),
      /** Mode 1 v3 phase 7: giả định AI đã dùng — người duyệt cần xác nhận. */
      assumptions: z.array(z.string()),
      /** Câu AI giải thích đề xuất cho người yêu cầu (ngôn ngữ chat); `null` với đề xuất cũ. */
      explanation: z.string().nullable().optional()
    })
    .nullable(),
  manual: z.boolean(),
  redo_count: z.number().int().min(0).max(2),
  /** FLF-555: vì sao AI đã soạn lại đề xuất đang hiện (lỗi của lần kiểm trước); rỗng khi chưa soạn lại hoặc đã đạt kiểm. */
  redo_reasons: z.array(z.object({ rule: z.string(), message: z.string() })).optional(),
  verify: z
    .object({
      code_ok: z.boolean(),
      violations: z.array(z.object({ rule: z.string(), message: z.string(), path: z.string().optional() })),
      ai_flags: z.array(z.object({ rule: z.string(), message: z.string() })),
      at: isoDateTime
    })
    .nullable(),
  group_id: groupIdSchema.nullable(),
  /** C-4: AI cảnh báo yêu cầu không hợp lý ở chỗ này (kèm lý do); chưa `kept_intent` ⇒ chặn xác nhận tới khi BA chọn "Vẫn làm" hoặc bỏ chỗ này. */
  warning: z.object({ text: z.string(), reason: z.string() }).nullable().optional(),
  /** BA đã chọn "Vẫn làm" sau cảnh báo (`PATCH` với `action: "proceed"`). */
  kept_intent: z.boolean().optional(),
  /** Có đề xuất AI người dùng vừa bỏ ⇒ "Đưa lại" một bấm (`PATCH … { action: "restore" }`), không phải gõ lại. */
  can_restore: z.boolean().optional(),
  /** C-5 "giữ theo ý mình" (`PATCH` với `action: "keep"`): mã luật đã chấp nhận vi phạm; sau khi ghi, cờ đỏ thật hiện trên tài liệu. */
  kept_violations: z.array(z.string()).optional(),
  /** FLF-511 (chỉ đọc, hệ thống ghi): hình đích của phần tử mới đặt vào mục hình gốc này; `target` = khoá chỗ `<custom_id>:<thứ tự>` hoặc `new:<nhóm>`. */
  diagram_targets: z.array(z.object({ element_id: z.string(), target: z.string(), reason: z.string() })).optional(),
  /** FLF-511 (chỉ đọc): khoá chỗ `<custom_id>:<thứ tự>` (Spine SAU CR) của từng hình bị thay / chèn ở mục này — dùng làm query `slot` của diagram-preview. */
  diagram_slots: z.array(z.object({ slot: z.string(), is_new: z.boolean() })).optional(),
  /**
   * FLF-375: tên chỗ + nội dung trước / sau người đọc được (không mã nội bộ) — FE hiện cái này, không tự ghép path / id.
   * `kind`: tên mảng Spine hoặc `paragraph` · `table` · `image` (khối văn bản của file).
   */
  display: z
    .object({
      kind: z.string(),
      label: z.string(),
      change: z.enum(["edit", "add", "remove", "comment", "none"]),
      before: z.string().nullable(),
      after: z.string().nullable()
    })
    .optional(),
  /** FLF-375 (§3.2 "Hai người sửa cùng lúc"): lúc xác nhận, người khác đã sửa đúng phần đề xuất định đổi ⇒ so 3 cột. */
  conflict: z
    .object({
      at_proposal: z.string(),
      current: z.string(),
      proposal: z.string().nullable(),
      changed_by: z.string(),
      changed_at: isoDateTime.nullable(),
      /** Thời điểm AI soạn đề xuất ① (BF §3.2). */
      proposed_at: isoDateTime.nullable(),
      /** BF §3.2: AI hỏi lại khi yêu cầu gốc đụng thẳng phần vừa sửa — trả lời bằng một gợi ý hoặc gõ tự do. */
      question: z.object({ text: z.string(), suggestions: z.array(z.string()) }).nullable()
    })
    .nullable()
    .optional(),
  /** FLF-375: CR khác chưa đóng đang có bản sửa chưa xác nhận ở đúng chỗ này. */
  others_pending: z.array(z.object({ cr_id: z.string(), requester: z.string() })).optional()
})

export const changeGroupDtoSchema = z.object({
  group_id: groupIdSchema,
  title: z.string(),
  location_ids: z.array(locationIdSchema),
  decision: z.enum(GROUP_DECISIONS),
  reason: z.string().nullable(),
  decided_by: id.nullable(),
  decided_at: isoDateTime.nullable()
})

// ─── request ─────────────────────────────────────────────────────

/**
 * `POST /projects/:id/change-requests` (C-1, UC-48, BPMN 3.1). Thiếu `source` / `requester` ⇒ 400 CR_SOURCE_REQUIRED.
 * Mode 1 v3: nguồn chỉ nhận 6 nguồn của BPMN (không `chat`); `preview_id` đính kèm bản xem trước làm gợi ý.
 */
export const createChangeRequestSchema = z.strictObject({
  title: text(200),
  /** FLF-519: CR tạo từ cờ (`flag_ids`) được để trống — mô tả lấy từ nội dung cờ; không có cờ thì bắt buộc như cũ. */
  description: z.string().trim().max(5000).default(""),
  source: crSourceSchema.extend({ kind: z.enum(NEW_CR_SOURCE_KINDS) }),
  requester: text(200),
  preview_id: z.string().trim().min(1).max(100).optional(),
  /** UC-49 "Create CR from comment": comment còn mở được chuyển thành CR này (status `converted`). Cần `source.kind = viewer_comment`. */
  comment_id: z.string().regex(COMMENT_ID_PATTERN, "Mã comment không hợp lệ.").optional(),
  /** Mode 1 v3 phase 7: đoạn văn bản nguồn dán ở 3.1 (email, biên bản…) — file thì upload sau qua `/materials`. */
  materials: z.array(z.strictObject({ name: text(200), text: text(CR_MATERIAL_MAX_CHARS * 2) })).max(5).optional(),
  /** FLF-445: nhóm cờ CR này sửa (cờ mở, cùng project). Phần tử / mục của các cờ thành đích C-3. */
  flag_ids: z.array(z.string().trim().min(1).max(100)).min(1).max(CR_MAX_FLAG_IDS).optional()
}).refine((b) => b.description.length > 0 || (b.flag_ids?.length ?? 0) > 0, { path: ["description"], message: "Too small: expected string to have >=1 characters" })

/** `GET /projects/:id/change-requests?status=` */
export const listChangeRequestsQuerySchema = z.object({ status: crStatusSchema.optional() })

export const crParamsSchema = z.object({ crId: crIdSchema })

// ─── FLF-338 §3.6.1 rút yêu cầu từ tài liệu thô ─────────────────
/** FLF-449: trần số mục một bản rút (thay trần 40) — cùng `EXTRACTION_MAX_ITEMS` của service. */
export const EXTRACTION_DECISIONS_MAX = 500
const extractionSourcedDto = z.object({ para_id: z.string().nullable(), quote: z.string() })
/** FLF-449: phương án của mục Suy ra — tương thích kiểu `OptionAnalysis` chung (N1). */
export const extractionOptionSchema = z.object({
  label: z.string(),
  description: z.string().nullable(),
  pros: z.array(z.string()),
  cons: z.array(z.string()),
  risks: z.array(z.string())
})
export const extractionInferenceSchema = z.object({
  symptom: z.string(),
  symptom_quote: z.string(),
  symptom_para_id: z.string().nullable(),
  root_cause: z.string(),
  rationale: z.string(),
  options: z.array(extractionOptionSchema),
  /** Chỉ số phương án khuyến nghị; `null` = không khuyến nghị (AI chưa chắc chắn). */
  recommended: z.number().int().nullable(),
  recommendation_reason: z.string().nullable(),
  serves_goal: z.string().nullable()
})
export const extractionItemSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  label: z.enum(["new", "modification", "duplicate", "contradiction", "ambiguous", "inferred"]),
  para_id: z.string().nullable(),
  quote: z.string(),
  group: z.string(),
  entity_paths: z.array(z.string()),
  /** FLF-449: tên đọc được của từng phần tử trong `entity_paths` (cùng thứ tự, "" khi không có) — UI không in path thô. */
  entity_names: z.array(z.string()),
  /** FLF-449: người nói (chỉ khi tài liệu ghi rõ). */
  speaker: z.string().nullable(),
  /** FLF-449: mâu thuẫn — mỗi phía kèm người nói + câu trích. */
  sides: z.array(extractionSourcedDto.extend({ speaker: z.string().nullable() })),
  /** FLF-449: chỉ mục `inferred`. */
  inference: extractionInferenceSchema.nullable(),
  /** FLF-509 (BF §3.6): chỉ với tài liệu Phản hồi — kết luận + KPI của SRS chưa đạt (đúng chữ, hoặc null). */
  feedback: z.object({ verdict: z.enum(["wrong", "missing", "goal_unmet"]), kpi: z.string().nullable() }).nullable(),
  question: z.string().nullable(),
  suggested_answers: z.array(z.string()),
  include: z.boolean().nullable(),
  drop_reason: z.string().nullable(),
  answer: z.string().nullable(),
  /** FLF-449: phương án BA đã chọn của mục Suy ra. */
  chosen_option: z.number().int().nullable(),
  cr_id: z.string().nullable()
})
export const extractionSchema = z.object({
  document_id: z.string().min(1),
  document_name: z.string(),
  doc_code: z.number().int().min(1),
  status: z.enum(["extracted", "approved"]),
  /** FLF-449: đầu danh sách — hiện trạng / mong muốn kèm câu trích. */
  situation: z.object({ current: z.array(extractionSourcedDto.extend({ text: z.string() })), desired: z.array(extractionSourcedDto.extend({ text: z.string() })) }),
  items: z.array(extractionItemSchema),
  /** FLF-449: số lô (mỗi lô một lượt AI) — tài liệu dài chia lô. */
  batches: z.number().int().min(0),
  credits: z.number().min(0),
  approved_at: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string()
})
export type ExtractionDto = z.infer<typeof extractionSchema>
export const extractionParamsSchema = z.object({ documentId: z.string().min(1) })
export const approveExtractionSchema = z.strictObject({
  requester: text(200),
  decisions: z
    .array(
      z.strictObject({
        id: z.string().min(1),
        include: z.boolean(),
        drop_reason: z.string().trim().max(500).nullable().optional(),
        answer: z.string().trim().max(2000).nullable().optional(),
        group: z.string().trim().max(50).nullable().optional(),
        /** FLF-449: mục Suy ra được tick phải chọn một phương án (chỉ số trong `inference.options`). */
        chosen_option: z.number().int().min(0).max(9).nullable().optional()
      })
    )
    .min(1)
    .max(EXTRACTION_DECISIONS_MAX)
})
/** FLF-449: `GET …/extract/estimate` — số lô + credit dự kiến trước khi rút. */
export const extractionEstimateSchema = z.object({ batches: z.number().int().min(0), credits: z.number().min(0), cost_per_batch: z.number().min(0) })
export type ApproveExtractionDTO = z.infer<typeof approveExtractionSchema>

/** `POST …/:crId/answers` (UC-49) — trả lời theo đúng thứ tự câu hỏi của vòng làm rõ gần nhất. */
/** Mode 1 v3 phase 7: câu trả lời được để trống (= "chưa biết") — C-2/C-4 coi dữ kiện đó là thiếu. */
export const answersRequestSchema = z.strictObject({ answers: z.array(z.string().trim().max(4000)).min(1).max(20) })

/** `POST …/:crId/amend` (phase 8): gộp thêm một lệnh sửa vào CR chưa nộp. */
export const amendRequestSchema = z.strictObject({ instruction: text(4000) })

/** FLF-375: `POST …/:crId/messages` — tin nhắn trong lúc CR mở: lệnh sửa ⇒ gộp vào CR, câu hỏi ⇒ AI trả lời. */
export const crMessageRequestSchema = z.strictObject({
  text: text(4000),
  language: z.enum(["vi", "en"]).optional(),
  /** Phần đề xuất người dùng đang chọn (chip "Đang trả lời" ở ô chat): lệnh sửa ⇒ soạn lại đúng phần đó thay vì gộp vào CR. */
  location_id: locationIdSchema.optional()
})

/** `POST …/:crId/materials` dạng JSON (dán chữ). Upload file dùng multipart `file`. */
export const addMaterialRequestSchema = z.strictObject({ name: text(200), text: text(CR_MATERIAL_MAX_CHARS * 2) })

export const materialParamsSchema = z.object({ crId: crIdSchema, mid: materialIdSchema })

/**
 * `PATCH …/:crId/locations/:locId` (UC-81) — quyết định của người dùng: chấp nhận đề xuất AI (`edit` / `comment`) hoặc
 * giữ nguyên / bỏ (`not_related` + lý do). FLF-375 (nguyên tắc 6): không nhận nội dung tự gõ (`new_value`, `spine_ops`,
 * `comment_text` ⇒ 400) — muốn khác thì gõ hướng sửa cho AI.
 */
export const patchLocationRequestSchema = z
  .strictObject({
    conclusion: z.enum(LOCATION_CONCLUSIONS).optional(),
    reason: text(2000).optional(),
    /**
     * `keep` (C-5 "giữ theo ý mình"): chỉ chỗ `manual_fix` mà mọi lỗi là lỗi luật; `proceed` (C-4 "Vẫn làm"): chỗ AI đã
     * cảnh báo - ghi `kept_intent` rồi AI soạn theo yêu cầu; `restore` ("Đưa lại"): chép về đề xuất AI người dùng vừa bỏ
     * (`can_restore`). Đi một mình, không kèm field khác.
     */
    action: z.enum(["keep", "proceed", "restore"]).optional()
  })
  .refine((v) => Object.keys(v).length > 0, { message: "Cần ít nhất một field để sửa" })
  .refine((v) => v.action === undefined || (v.conclusion === undefined && v.reason === undefined), { message: "action đi một mình", path: ["action"] })
  .refine((v) => v.conclusion !== "not_related" || v.reason !== undefined, { message: "Giữ nguyên / bỏ chỗ này cần có lý do.", path: ["reason"] })

/**
 * `POST …/:crId/groups/:gid/decision` (UC-52, BPMN 3.12 "quyết định từng group, kèm lý do"). Mode 1 v3: **cả duyệt
 * lẫn từ chối** đều bắt buộc lý do. Group cuối cùng được quyết mà có group duyệt ⇒ ghi (C-7) ⇒ mang `base_version`.
 */
export const groupDecisionRequestSchema = z.strictObject({
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().trim().min(DECISION_REASON_MIN_LENGTH, `Quyết định cần lý do ≥ ${DECISION_REASON_MIN_LENGTH} ký tự`).max(2000),
  base_version: baseVersion
})

/** `POST …/:crId/locations/:locId/owner-step-draft` (BPMN 3.9, mode 1 v3) — hướng sửa của BA cho skill step sở hữu. */
export const ownerStepDraftRequestSchema = z.strictObject({ instruction: text(4000) })

/** `POST …/:crId/revert`: hoàn tác một CR đã ghi bằng CR mới (nguồn `revert`) — cần người yêu cầu như mọi CR. */
export const revertRequestSchema = z.strictObject({ requester: text(200) })

/** `POST …/:crId/close` (3.13) và `POST …/:crId/cancel` (3.10, UC-53). */
export const closeRequestSchema = z.strictObject({ reason: z.string().trim().min(DECISION_REASON_MIN_LENGTH).max(2000) })

/** `POST …/:crId/clarify`, `/impact`, `/propose`, `/verify`, `/submit`, `/revise`, `/resume` — không có body. */
export const emptyRequestSchema = z.strictObject({})

// ─── response ────────────────────────────────────────────────────

/** `GET …/change-requests` — mới nhất trước. */
export const listChangeRequestsResponseSchema = z.array(changeRequestDtoSchema)

/** `GET …/:crId` và phản hồi của mọi hành động trên CR (clarify, answers, impact, propose, verify, submit, decision…). */
export const changeRequestDetailSchema = z.object({
  change_request: changeRequestDtoSchema,
  locations: z.array(changeLocationDtoSchema),
  groups: z.array(changeGroupDtoSchema),
  /** Câu hỏi của vòng làm rõ đang chờ trả lời (`awaiting_answers`), rỗng nếu không chờ. */
  pending_questions: z.array(z.string()),
  /** C-3 liệt kê đủ vị trí: CR còn ở xem phạm vi mà có hơn 80 vị trí ⇒ ước chi phí C-4 (số lô × giá một lô); còn lại `null`. Tuỳ chọn. */
  propose_estimate: z.object({ locations: z.number().int(), batches: z.number().int(), credits: z.number() }).nullable().optional()
})

/** `meta` của 409 PATH_LOCKED (FLF-186) — phần tử Spine nào đang bị CR nào giữ. */
export const pathLockedMetaSchema = z.object({
  locked: z.array(z.object({ path: z.string(), cr_id: crIdSchema }))
})

/**
 * `meta` của 409 CHANGE_REQUIRES_CR — nội dung điền sẵn cho form 3.1 (mode 1 v3: BE không tự tạo CR; nguồn là gợi ý,
 * BA vẫn chọn lại). Bỏ `change_request` của V4/T8.
 */
export const changeRequiresCrMetaSchema = z.object({
  prefill: z.object({
    title: z.string(),
    description: z.string(),
    source: z.object({ kind: z.enum(CR_SOURCE_KINDS), ref: z.string().nullable() }).optional()
  })
})

/** `meta` của 409 CR_NO_LOCATIONS — C-3 ra 0 vị trí: đích của C-2 + các mục còn trống (kèm step soạn nội dung). */
export const crNoLocationsMetaSchema = z.object({
  targets: z.object({ entity_paths: z.array(z.string()), keywords: z.array(z.string()) }),
  empty_sections: z.array(z.object({ section_id: z.string(), title: z.string(), step_id: z.string().nullable() }))
})

/** `meta` của 409 CR_LOCATION_UNCONCLUDED. */
export const locationUnconcludedMetaSchema = z.object({ location_ids: z.array(locationIdSchema) })

export type ChangeRequestDto = z.infer<typeof changeRequestDtoSchema>
export type ChangeLocationDto = z.infer<typeof changeLocationDtoSchema>
export type ChangeGroupDto = z.infer<typeof changeGroupDtoSchema>
export type ChangeRequestDetail = z.infer<typeof changeRequestDetailSchema>
export type CreateChangeRequest = z.infer<typeof createChangeRequestSchema>
export type PatchLocationRequest = z.infer<typeof patchLocationRequestSchema>
export type GroupDecisionRequest = z.infer<typeof groupDecisionRequestSchema>

/** BF §3.2: `GET …/change-requests/pending-sections` — mục đang có bản sửa chưa xác nhận, ai giữ. */
export const pendingSectionSchema = z.object({
  section_id: z.string(),
  title: z.string(),
  items: z.array(z.object({ cr_id: crIdSchema, who: z.string() }))
})
export type PendingSection = z.infer<typeof pendingSectionSchema>
