import { z } from "zod"
import { ActionType, AiActionError } from "./ai-action.types.js"
import { logRecommendationDropped, modelOptionAnalysisSchema, normalizeRecommendation, optionalModelText, type OptionAnalysis } from "./option-analysis.js"

// Schemas per ActionType
/**
 * Lựa chọn của một câu hỏi, đã chuẩn hoá — cùng hình dạng `options` trong hợp đồng `Question`. FLF-449 N1: là
 * `OptionAnalysis` dùng chung (thêm ưu / nhược / rủi ro và cờ khuyến nghị).
 */
export type QuestionOption = OptionAnalysis

/** Chuỗi model bỏ trống hoặc để `null` coi như không có — một field thừa không được làm hỏng cả lượt hỏi. */
const optionalText = z.string().nullish().transform((v) => (v == null || v.trim() === "" ? undefined : v))

/**
 * Model mới trả `{label, description?, preview?, pros?, cons?, risks?, recommended?}`; prompt cũ (và tin nhắn cũ) trả chuỗi
 * trơn. Trước FLF-449 schema này bỏ mọi trường lạ, nên ưu / nhược / rủi ro phải khai ở đây mới tới được FE.
 */
const modelOptionSchema = modelOptionAnalysisSchema

const questionFields = {
  question: z.string(),
  header: optionalText,
  options: z.array(modelOptionSchema).optional(),
  /** Dạng cũ trước FLF-220 — vẫn nhận, map sang `options`. */
  suggestedAnswers: z.array(z.string()).optional(),
  multiple: z.boolean().optional().default(false),
  /** FLF-449 (03 #3): vì sao khuyến nghị phương án có cờ `recommended`, trỏ về điều cụ thể của dự án. */
  recommendation_reason: optionalModelText
}

/** Gộp `suggestedAnswers` cũ vào `options`; `options` mới thắng khi có cả hai. */
const toOptions = <T extends { options?: QuestionOption[]; suggestedAnswers?: string[]; recommendation_reason?: string }>({
  options,
  suggestedAnswers,
  recommendation_reason,
  ...rest
}: T) => ({
  ...rest,
  options: options ?? (suggestedAnswers ?? []).map((label): QuestionOption => ({ label })),
  ...(recommendation_reason ? { recommendation_reason } : {})
})

/**
 * FLF-449 (03 #3): luật khuyến nghị cho câu hỏi của vòng Elicit — prompt `elicit-loop` đòi lý do. Khuyến nghị thiếu
 * `recommendation_reason` ⇒ bỏ cờ + đuôi, giữ thẻ, ghi log. Chat tự do (`chat.md`) chưa đòi lý do (lát 2) nên không áp.
 */
const enforceRecommendation = <T extends { question: string; topic_key?: string; options: QuestionOption[]; recommendation_reason?: string }>({
  recommendation_reason,
  ...question
}: T) => {
  const normalized = normalizeRecommendation(question.options, recommendation_reason, question.question)
  if (normalized.dropped) logRecommendationDropped("elicit", normalized.dropped, [question.topic_key ?? "(không có chủ đề)"])
  return {
    ...question,
    options: normalized.options,
    ...(normalized.recommendation_reason ? { recommendation_reason: normalized.recommendation_reason } : {})
  }
}

export const chatQuestionSchema = z.object(questionFields).transform(toOptions)

export const chatQuestionItemSchema = z.union([
  chatQuestionSchema,
  z.string().transform((q) => ({ question: q, header: undefined as string | undefined, options: [] as QuestionOption[], multiple: false}))
])

/**
 * FLF-472: tin user SỬA lại một điều đã chốt trong sổ quyết định — `answer` là trích đoạn nguyên văn của tin. Server kiểm
 * (`verifiedDecisionUpdates`) rồi mới ghi; chỉ nhận tối đa 3 mục một lượt (không ràng buộc ở schema để không bỏ cả lượt).
 */
export const decisionUpdatesSchema = z.array(z.object({ topic_key: z.string().min(1), answer: z.string().min(1) })).optional()

export const chatSchema = z.object({
  reply: z.string(),
  questions: z.array(chatQuestionItemSchema).optional().default([]),
  suggestedQuestions: z.array(z.string()).optional(),
  decision_updates: decisionUpdatesSchema,
  /** Tin user là yêu cầu sửa tài liệu (`chat.md` mục 5a). Thiếu ở schema thì zod bỏ cờ, code rẽ luồng không bao giờ thấy. */
  edit_request: z.boolean().optional(),
  /** FLF-546: tin user trong CR đang chờ là câu trả lời / đổi ý / câu mơ hồ cho các câu đang hỏi (`chat.md` mục 5e). */
  clarify_reply: z.boolean().optional(),
  /** Tin user trong CR (không có vòng hỏi đang chờ) muốn bỏ cả yêu cầu thay đổi (`chat.md` mục 5f) ⇒ FE hỏi huỷ. */
  withdraw: z.boolean().optional()
})

// Task 2b: schema cho action SUMMARIZE_DOCUMENT
export const summarizeDocumentSchema = z.object({
  summary: z.string(),
  keyThemes: z.array(z.string()).optional()
})

/** FLF-221: bản tiếng Anh của một câu giả định user vừa sửa. */
export const translateSchema = z.object({
  statement: z.string().trim().min(1)
})

export type TranslateOutput = z.infer<typeof translateSchema>

/** Một mục của lô dịch: `text` chuỗi hoặc mảng chuỗi. Chữ rỗng / độ dài mảng do service kiểm (`fitTranslation`). */
const translateDocumentItemSchema = z.object({
  key: z.string().min(1),
  text: z.union([z.string(), z.array(z.string())])
})

/**
 * FLF-265: một lô đơn vị dịch. `text` cùng kiểu với nguồn (mảng chuỗi giữ nguyên độ dài). `items` phải là mảng (không
 * thì cả lô hỏng); mục sai khuôn (key rỗng, `text` null / số / object) ⇒ bỏ đúng mục đó như `localized` — một đơn vị
 * "độc" không được làm hỏng cả lô, nếu không lô đó đứng đầu mãi và kẹt mọi đơn vị cùng lô. Key lạ / chữ rỗng / mảng
 * khác độ dài do service kiểm theo lô đã gửi (`acceptBatchItems`).
 */
export const translateDocumentSchema = z.object({
  items: z.array(z.unknown()).transform((items) =>
    items.flatMap((item) => {
      const parsed = translateDocumentItemSchema.safeParse(item)
      return parsed.success ? [parsed.data] : []
    })
  )
})

export type TranslateDocumentOutput = z.infer<typeof translateDocumentSchema>

// ─── Pipeline (T03): hợp đồng đầu ra cho T08/T11 ───────────────────
// Model chỉ phát op; code áp op (Phases §2.1). Parse/validate thất bại thì
// throw — không bao giờ ghi raw text vào Spine.

export const opSchema = z.object({
  op: z.enum(["set", "add", "remove", "renumber"]),
  /** Path phân giải qua khoá, không qua chỉ số: `actors[id=A03].name` (srs-spine §1). */
  path: z.string().min(1),
  value: z.unknown().optional(),
  reason: z.string().optional()
})

/**
 * FLF-265 D16: một mục `localized` — chữ theo ngôn ngữ tài liệu của dự án cho op cùng `path` (khối "## Document
 * language" của `buildPrompt`). Cạnh `ops`, KHÔNG trong op (`opSchema` theo `op.types.ts` đóng băng).
 */
export const localizedEntrySchema = z.object({ path: z.string().min(1), value: z.unknown() })

export type LocalizedEntry = z.infer<typeof localizedEntrySchema>

/**
 * `localized` tuỳ chọn và không bao giờ làm hỏng lượt ghi Spine: không phải mảng ⇒ coi như không có; mục sai khuôn ⇒ bỏ
 * đúng mục đó. Ghép với op và kiểm hình dạng `value` là việc của `captureLocalized`.
 */
const localizedField = z
  .unknown()
  .transform((value): LocalizedEntry[] | undefined =>
    Array.isArray(value)
      ? value.flatMap((entry) => {
          const parsed = localizedEntrySchema.safeParse(entry)
          return parsed.success ? [parsed.data] : []
        })
      : undefined
  )
  .optional()

/**
 * FLF-292: một mục `sources` — phần tử Spine `path` được viết từ các đoạn tài liệu `paras` (`D1-P03`). Cạnh `ops`, KHÔNG
 * trong op (`opSchema` đóng băng), như `localized`.
 */
export const sourceEntrySchema = z.object({ path: z.string().min(1), paras: z.array(z.string().min(1)).min(1) })

export type SourceEntry = z.infer<typeof sourceEntrySchema>

/** Như `localized`: tuỳ chọn, mục sai khuôn bị bỏ, không bao giờ làm hỏng lượt ghi Spine. Tra mã đoạn là việc của `captureSources`. */
const sourcesField = z
  .unknown()
  .transform((value): SourceEntry[] | undefined =>
    Array.isArray(value)
      ? value.flatMap((entry) => {
          const parsed = sourceEntrySchema.safeParse(entry)
          return parsed.success ? [parsed.data] : []
        })
      : undefined
  )
  .optional()

/**
 * FLF-472: một câu hỏi mở (hoặc chủ đề tự do ở lời cổng) mà user vừa trả lời trong tin của lượt revision. `id` = mã
 * `other_requirements` của câu hỏi (null khi là câu hỏi tự do trong lời cổng, lúc đó đưa `question`); `answer` = lời user
 * (trích nguyên văn, không diễn giải). Server đổi mỗi mục thành một dòng sổ quyết định trước khi câu hỏi bị đóng.
 */
export const answeredQuestionSchema = z.object({
  id: z.string().nullish().transform((v) => (v && v.trim() !== "" ? v.trim() : null)),
  answer: z.string(),
  question: z.string().nullish().transform((v) => v ?? undefined),
  topic_key: z.string().nullish().transform((v) => v ?? undefined)
})

export type AnsweredQuestion = z.infer<typeof answeredQuestionSchema>

/** Như `localized`: tuỳ chọn, không phải mảng ⇒ coi như không có; mục sai khuôn bị bỏ (câu thiếu `answer` thì không có gì để lưu). */
const answeredQuestionsField = z
  .unknown()
  .transform((value): AnsweredQuestion[] | undefined =>
    Array.isArray(value)
      ? value.flatMap((entry) => {
          const parsed = answeredQuestionSchema.safeParse(entry)
          return parsed.success ? [parsed.data] : []
        })
      : undefined
  )
  .optional()

export const opTransactionSchema = z.object({
  txn: z.string().optional(),
  ops: z.array(opSchema),
  notes: z.string().optional(),
  localized: localizedField,
  sources: sourcesField,
  answered_questions: answeredQuestionsField,
  /** FLF-482 (C2): phần lời sửa mà bước này không ghi được (nằm ở mục khác). Chỉ chuỗi không rỗng mới có nghĩa. */
  out_of_scope: z
    .unknown()
    .transform((v): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined))
    .optional()
})

/**
 * Câu hỏi của vòng Elicit. `topic_key` (FLF-208 · R4) là khoá chủ đề để sổ quyết định chặn hỏi lặp;
 * `conflict` là lời giải thích khi model CỐ Ý hỏi lại một chủ đề đã chốt (dữ liệu mới mâu thuẫn).
 */
export const elicitQuestionSchema = z.union([
  z
    .object({
      ...questionFields,
      topic_key: z.string().optional(),
      conflict: z.string().optional(),
      /** FLF-232: câu mở đã hỏi ngay trong `reply` — FE không vẽ lại thành thẻ; server vẫn theo dõi qua `topic_key`. */
      inline: z.boolean().nullish().transform((v) => v ?? undefined)
    })
    .transform(toOptions)
    .transform(enforceRecommendation),
  z.string().transform((q) => ({ question: q, header: undefined as string | undefined, options: [] as QuestionOption[], multiple: false}))
])

const elicitBaseSchema = z.object({
  reply: z.string(),
  questions: z.array(elicitQuestionSchema).default([])
})

/**
 * Vòng hỏi của step. `settled` (FLF-221): khi user chat tự do lúc đang có câu chờ, model báo câu nào user đã trả lời
 * đúng ý — server kiểm lại từng dòng (`topic_key` phải là câu đang chờ, câu có lựa chọn phải khớp nhãn), không tin mù.
 */
export const elicitSchema = elicitBaseSchema.extend({
  /**
   * FLF-393 (business-flow §3.6): câu chờ mà tài liệu tham khảo đã trả lời ⇒ chốt kèm `source_paras` (mã đoạn `D1-P391`).
   * Server tra mã ra chữ thật và đòi câu trả lời là trích đoạn nguyên văn của đoạn đó, rồi ghi nguồn cho quyết định.
   */
  settled: z
    .array(
      z.object({
        topic_key: z.string().min(1),
        /** FLF-472: `id` của câu đang chờ (`Q_…` trong `pending_questions`) — khớp theo id trước, `topic_key` sau. */
        id: z.string().optional(),
        answer: z.string(),
        source_paras: z.array(z.string()).max(5).optional()
      })
    )
    .optional(),
  /** `topic_key` của câu đang chờ mà tin này KHÔNG trả lời — server không tự chốt câu đó bằng luật trả-lời-lặp. */
  still_open: z.array(z.string()).optional(),
  decision_updates: decisionUpdatesSchema
})

/** B-0…B-2: vừa hỏi vừa ghi ngay (addendum, project.*) — ops tuỳ chọn. Không có `settled`. */
export const discoveryStepSchema = elicitBaseSchema.extend({
  ops: z.array(opSchema).optional(),
  localized: localizedField
})

export const reviewFlagSchema = z.object({
  level: z.enum(["red", "yellow"]),
  rule_id: z.string().optional(),
  /** Khoá logic section: `fixed:3.1.3`, `feature:F2`, `function:FN07`. */
  section_id: z.string().min(1),
  message: z.string().min(1),
  /** FLF-449: câu trích nguyên văn (Content, quyết định, giả định hoặc tài liệu) — code hậu kiểm bằng `verifyQuote`. */
  quote: z.string().optional(),
  /** Phía kia của mâu thuẫn (Content, bản luật, quyết định, giả định, tài liệu): code kiểm như `quote`; đủ hai câu mới lên đỏ. */
  counter_quote: z.string().optional(),
  /** FLF-449: id phần tử bị nêu (nếu có) — code kiểm có thật trong Spine. */
  target_id: z.string().nullable().optional()
})

export const reviewSchema = z.object({
  flags: z.array(reviewFlagSchema)
})

export const changeInstructionSchema = z
  .object({
    clarification_needed: z.string().optional(),
    /** FLF-311: lựa chọn ngắn cho câu hỏi làm rõ (vd màn riêng / popup) — FE hiện thẻ chọn nhanh. */
    choices: z.array(z.string().trim().min(1).max(80)).max(6).optional(),
    /** FLF-311: tên use case model TỰ đề xuất thêm (ngoài yêu cầu) để khớp dự án — người dùng giữ hay bỏ. */
    proposed_use_cases: z.array(z.string().trim().min(1).max(120)).max(10).optional(),
    /**
     * Câu trả lời cho câu hỏi giao diện do model đọc (số theo `use_case_context.ui_asked`): bỏ / màn riêng / popup / màn
     * có sẵn / dùng chung. Code kiểm số và kiểu rồi dùng thay cách đọc bằng luật (`uiPlanFromModel`). Sai hình ⇒ bỏ qua
     * trường này (không làm hỏng cả lô).
     */
    ui_plan: z
      .array(
        z.object({
          index: z.number().int(),
          drop: z.boolean().optional(),
          ui: z.enum(["own", "popup", "shared", "existing"]).optional(),
          screen: z.string().trim().max(120).optional(),
          group: z.number().int().optional(),
          merge: z.boolean().optional(),
          popup_screens: z.array(z.string().trim().max(120)).max(10).optional()
        })
      )
      .max(30)
      .optional()
      .catch(undefined),
    txn: z.string().optional(),
    /** Lệnh nhiều ý: ý rõ ra op ngay, ý mơ hồ gom vào MỘT `clarification_needed` — cả hai có thể cùng có mặt. */
    ops: z.array(opSchema).optional(),
    notes: z.string().optional(),
    /** Yêu cầu không hợp lý (theo ISO 29148 / điều đã chốt): lý do ngắn, ngôn ngữ trả lời. Người dùng vẫn có thể bấm "Vẫn làm". */
    warning: z.string().trim().min(1).max(400).optional(),
    /** Chỗ AI tự đoán vì yêu cầu chưa nói rõ (sau khi đã hỏi đủ lượt). `path` là chỗ trong tài liệu điều đoán nói về. */
    assumptions: z
      .array(
        z.object({
          path: z.string().min(1),
          statement: z.string().trim().min(1),
          statement_vi: z.string().trim().min(1).max(200).optional(),
          rationale: z.string().trim().min(1).optional()
        })
      )
      .max(6)
      .optional(),
    localized: localizedField
  })
  .refine((v) => Boolean(v.clarification_needed) || (v.ops?.length ?? 0) > 0, {
    message: "Cần clarification_needed hoặc ít nhất một op"
  })

export const renderFixSchema = z.object({
  puml: z.string().min(1),
  notes: z.string().optional()
})

// ─── Mode 1 (FLF-171, plan mode 1 §5.7) ──────────────────────────
// Model chỉ trả JSON theo các schema dưới; code dựng op / ghi Track Changes. Parse lỗi ⇒ retry, không ghi raw.

/** Tập Spine trích được từ tài liệu import (không gồm mảng hệ thống: steps, flags, diagrams, baselines…). */
export const IMPORT_EXTRACT_ENTITIES = [
  "project",
  "actors",
  "roles",
  "use_cases",
  "features",
  "screens",
  "permissions",
  "entities",
  "functions",
  "nfrs",
  "business_rules",
  "common_requirements",
  "messages",
  "other_requirements",
  "glossary",
  // FLF-365: mẫu IEEE 29148
  "references",
  "verifications",
  // 29148: ràng buộc thiết kế / chuẩn / pháp lý
  "constraints",
  // FLF-390: nút triển khai đọc từ sơ đồ triển khai (skill `import-extract-diagram` đã mô tả; thiếu ở đây ⇒ mọi lần đọc
  // ảnh deployment trượt schema, QLHS 11/11 bug #11)
  "deployment_nodes"
] as const

const blockIdRef = z.string().regex(/^B\d{4,}$/)
const confidence = z.number().min(0).max(1)

/**
 * I-4 — trích theo THỰC THỂ, không theo từng path: spike P0 đo output dạng path/value phình 0,4–3× input
 * (report §4.8). Mỗi item là một phần tử (hoặc phần `project`) kèm độ tin tổng và độ tin từng field nếu thấp.
 */
export const importExtractSchema = z.object({
  section_id: z.string().min(1),
  items: z.array(
    z.object({
      entity: z.enum(IMPORT_EXTRACT_ENTITIES),
      /** Khoá phần tử như trong tài liệu (`UC-01`, `FR-3.2`); `null` với `project` hoặc khi tài liệu không đặt mã. */
      key: z.string().min(1).nullable(),
      value: z.record(z.string(), z.unknown()),
      confidence,
      /** Chỉ liệt kê field có độ tin khác `confidence` của item (thường là field đoán). */
      field_confidence: z.record(z.string(), confidence).default({}),
      source_block_ids: z.array(blockIdRef).min(1)
    })
  ),
  /** Block trong section không trích được gì (văn xuôi giới thiệu, ghi chú) — đưa vào gap report nếu cần. */
  unmapped_block_ids: z.array(blockIdRef).default([]),
  /**
   * FLF-444: nội dung không phải loại heading gợi ý (mục "Use Case" mà bên trong là test case) - mô tả ngắn nội dung thật.
   * Code tin nội dung và đánh dấu để người xác nhận ở bước 1.6.
   */
  content_mismatch: z.object({ content: z.string().min(1).max(300) }).nullable().optional(),
  /** FLF-444: chỗ cho lớp 4 chữ hướng dẫn (BF §3.1.1, đoạn chỉ một dấu hiệu) - AI phân loại trong cùng lượt đọc. */
  guidance_blocks: z.array(z.object({ block_id: blockIdRef, is_guidance: z.boolean(), confidence })).optional(),
  /** FLF-444: chỗ cho loại nội dung ISO/IEC/IEEE 29148 theo block (thuộc / không thuộc phạm vi SRS). */
  content_types: z.array(z.object({ block_id: blockIdRef, iso29148: z.string().min(1).max(80), in_scope: z.boolean(), confidence })).optional()
})

/** Loại diagram mà I-4 đọc được từ ảnh (mode 1 v3 phase 5; FLF-390 thêm sequence, activity); `other` ⇒ không đọc, giữ ảnh gốc. */
export const DIAGRAM_IMAGE_KINDS = ["usecase", "erd", "screen_flow", "context", "sequence", "activity", "deployment", "other"] as const
export type DiagramImageKind = (typeof DIAGRAM_IMAGE_KINDS)[number]

/** I-4 phần ảnh: cùng hình item với `importExtract` + loại diagram. `other` thì `items` rỗng. */
export const importExtractDiagramSchema = importExtractSchema.extend({
  diagram_kind: z.enum(DIAGRAM_IMAGE_KINDS)
})

/** FLF-492 (CR_RECORD_SUMMARY): một câu ngắn cho mỗi dòng Record of Changes (khoá theo `cr_id` + loại A / M / D). */
export const crRecordSummarySchema = z.object({
  rows: z.array(z.object({ cr_id: z.string().min(1), kind: z.enum(["A", "M", "D"]), text: z.string().trim().min(1).max(400) })).max(100)
})
export type CrRecordSummaryOutput = z.infer<typeof crRecordSummarySchema>

/** FLF-395 (SKELETON_GENERIC_NAMES, D13): dạng chung gợi ý cho từng mục BA tự đặt; `generic: null` = không dùng lại được. */
export const skeletonGenericNamesSchema = z.object({
  suggestions: z.array(z.object({ key: z.string().min(1), generic: z.string().trim().min(1).max(300).nullable(), reason: z.string().nullable().default(null) })).max(200)
})
export type SkeletonGenericNamesOutput = z.infer<typeof skeletonGenericNamesSchema>

/**
 * D8 (TEMPLATE_MIGRATION_RESOLVE): `ops` thêm phần tử có cấu trúc từ chữ của một mục riêng (chỉ `add` vào mảng đích), `choice` chọn cách ghép cho
 * conflict (một trong các lựa chọn cụ thể được đưa vào prompt); `column_map` xếp cột bảng cũ vào bảng mới (`table_map`); `item_targets` /
 * `block_targets` chia mục bị tách (`split_map`). Mục không chuyển / chọn được ⇒ để rỗng.
 */
export const templateMigrationResolveSchema = z.object({
  ops: z.array(z.object({ op: z.literal("add"), path: z.string().min(1), value: z.unknown() })).max(100).default([]),
  choice: z.string().trim().min(1).nullable().default(null),
  notes: z.string().nullable().default(null),
  /** `table_map`: cột mới ⇒ cột cũ (`null` = để trống). */
  column_map: z.array(z.object({ new_column: z.string(), old_column: z.string().nullable() })).max(100).default([]),
  /** `split_map` theo phần tử Spine. */
  item_targets: z.array(z.object({ id: z.string().min(1), new_key: z.string().min(1) })).max(500).default([]),
  /** `split_map` theo khối chữ (chỉ số khối đã gửi). */
  block_targets: z.array(z.object({ index: z.number().int().min(0), new_key: z.string().min(1) })).max(1000).default([])
})
export type TemplateMigrationResolveOutput = z.infer<typeof templateMigrationResolveSchema>

/** Mode 1 v3 phase 7 (CR_MATERIAL_IMAGE): chữ đọc được trong ảnh + mô tả ngắn cấu trúc. */
export const crMaterialImageSchema = z.object({ text: z.string().trim().min(1) })

/** Nút 1.11 (IMPORT_SEMANTIC_CHECK, IMPORT_CROSS_CHECK) và 3.8 (CR_CONSISTENCY): chỉ cờ vàng — không có trường level. */
/**
 * FLF-338 (EXTRACT_REQUIREMENTS, §3.6.1): danh sách yêu cầu rút từ tài liệu thô. Code hậu kiểm mã đoạn / trích dẫn / đường dẫn
 * phần tử (`extraction.service.normalizeItems`) — schema chỉ giữ hình.
 * FLF-449 (P6): không còn trần 40 mục — model trả nhiều hơn là lỗi parse mất cả lượt; độ dài đã bị chặn bởi `maxTokens` của
 * skill và tài liệu dài được chia lô. Thêm nhãn `inferred` + khối `inference`, `speaker`, `sides`, `situation` (đều tuỳ chọn).
 */
const extractionSourcedSchema = z.object({ para_id: z.string().nullable().default(null), quote: z.string().default("") })
export const extractRequirementsSchema = z.object({
  situation: z
    .object({
      current: z.array(extractionSourcedSchema.extend({ text: z.string().default("") })).default([]),
      desired: z.array(extractionSourcedSchema.extend({ text: z.string().default("") })).default([])
    })
    .nullable()
    .default(null),
  requirements: z
    .array(
      z.object({
        id: z.string().min(1),
        text: z.string().min(1),
        source: z.object({ para_id: z.string().min(1), quote: z.string().default("") }),
        label: z.enum(["new", "modification", "duplicate", "contradiction", "ambiguous", "inferred"]),
        entity_paths: z.array(z.string().min(1)).default([]),
        group: z.string().nullable().default(null),
        speaker: z.string().nullable().default(null),
        sides: z.array(extractionSourcedSchema.extend({ speaker: z.string().nullable().default(null) })).default([]),
        inference: z
          .object({
            symptom: z.string().default(""),
            symptom_quote: z.string().default(""),
            symptom_para_id: z.string().nullable().default(null),
            root_cause: z.string().default(""),
            rationale: z.string().default(""),
            options: z
              .array(
                z.object({
                  label: z.string().default(""),
                  description: z.string().nullable().default(null),
                  pros: z.array(z.string()).default([]),
                  cons: z.array(z.string()).default([]),
                  risks: z.array(z.string()).default([])
                })
              )
              .default([]),
            recommended: z.number().int().nullable().default(null),
            recommendation_reason: z.string().nullable().default(null),
            serves_goal: z.string().nullable().default(null)
          })
          .nullable()
          .default(null),
        /** FLF-509: tài liệu Phản hồi — kết luận + KPI chưa đạt. Model trả giá trị lạ ⇒ `null` (không làm hỏng cả lô). */
        feedback: z
          .object({ verdict: z.enum(["wrong", "missing", "goal_unmet"]), kpi: z.string().nullable().default(null) })
          .nullable()
          .catch(null),
        question: z.string().nullable().default(null),
        suggested_answers: z.array(z.string().min(1)).default([])
      })
    )
    .default([])
})

/** Mã phần tử phải sửa theo từng lựa chọn, song song `suggestions`; sai khuôn ⇒ bỏ (coi như không biết). */
const suggestionEdits = z.array(z.array(z.string().trim().min(1)).max(20)).max(4).optional().catch(undefined)

export const findingsSchema = z.object({
  findings: z
    .array(
      z.object({
        rule: z.string().min(1),
        section_id: z.string().min(1),
        message: z.string().min(1),
        block_ids: z.array(blockIdRef).default([]),
        /** FLF-453: finding đề xuất cách sửa cho một cờ đỏ (`red_flags` của prompt rà soát) mang `ref` của cờ đó. */
        target_id: z.string().min(1).nullish(),
        /** FLF-551: lựa chọn trả lời cho mâu thuẫn C-5 (`cr-consistency`); sai khuôn ⇒ bỏ, code gắn lựa chọn mặc định. */
        suggestions: z.array(z.string().trim().min(1)).max(4).optional().catch(undefined),
        /** FLF-555: phần tử sẽ sửa nếu chọn từng lựa chọn (song song `suggestions`). */
        suggestion_edits: suggestionEdits,
        /** FLF-555: mã phần tử mà chữ của nó còn phải đổi thì nhận xét mới hết - C-5 gắn lỗi vào đúng phần tử này. */
        fix_in: z.array(z.string().trim().min(1)).max(10).optional().catch(undefined)
      })
    )
    .max(30)
})

/** C-2: mơ hồ ⇒ có câu hỏi (≤ 5); rõ ⇒ có đích để C-3 tìm vị trí. */
export const crClarifySchema = z
  .object({
    ambiguous: z.boolean(),
    questions: z.array(z.string().min(1)).max(5).default([]),
    /** Mode 1 v3 phase 7: dữ kiện cần để viết nội dung mà CR / câu trả lời / tài liệu chưa có (vòng cuối ⇒ C-4 giả định). */
    missing_info: z.array(z.string().min(1)).max(10).default([]),
    /** Đáp án gợi ý cho từng câu hỏi (song song `questions`, 0–4 mỗi câu) — người dùng bấm chọn thay vì tự gõ. */
    suggestions: z.array(z.array(z.string().min(1)).max(4)).max(5).default([]),
    /**
     * FLF-367: CR mâu thuẫn với nội dung đang có (Spine mọi section, đoạn văn giữ nguyên) ⇒ câu hỏi trích cả hai phía +
     * lựa chọn (đổi theo CR và sửa chỗ cũ / giữ như cũ). Không tính vào `ambiguous`. FLF-519: `refs` = mã phần tử hai bên
     * (khoá quyết định, chống hỏi lại khi diễn đạt khác); output cũ không có / sai hình ⇒ bỏ (code dùng mã trong câu).
     */
    contradictions: z
      .array(
        z.object({
          question: z.string().trim().min(1),
          suggestions: z.array(z.string().min(1)).max(4).default([]),
          refs: z.array(z.string().trim().min(1)).max(10).optional().catch(undefined),
          suggestion_edits: suggestionEdits
        })
      )
      .max(5)
      .default([]),
    /**
     * Yêu cầu không hợp lý (BF §3.2 C-4): cảnh báo + lý do, hỏi người yêu cầu "Vẫn làm" hay bỏ. Cùng dạng và cùng cách hỏi
     * một lần như `contradictions`; không tính vào `ambiguous`.
     */
    warnings: z
      .array(z.object({ question: z.string().trim().min(1), suggestions: z.array(z.string().min(1)).max(4).default([]) }))
      .max(3)
      .default([]),
    /**
     * Người yêu cầu đã trả lời một cảnh báo ở vòng trước và câu trả lời có nghĩa là vẫn làm (kể cả lời tự gõ như "cứ làm
     * đi, khách chốt rồi") ⇒ `true`. Code còn nhận khi người yêu cầu bấm đúng gợi ý đầu ("Vẫn làm"). Sai hình ⇒ bỏ qua.
     */
    warning_accepted: z.boolean().optional().catch(undefined),
    /**
     * Câu trả lời vòng vừa rồi, đọc như người đọc, là lời rút lại cả yêu cầu ("thôi khách đổi ý rồi, khỏi làm") ⇒ `true`.
     * Code chỉ hỏi người dùng có huỷ CR không, không tự huỷ. Sai hình ⇒ bỏ qua.
     */
    withdraw: z.boolean().optional().catch(undefined),
    /**
     * FLF-552: CR chỉ thêm phần tử mới (thông báo, quy tắc…) vào một mục, không đổi phần tử có sẵn ⇒ `true`. C-3 khi đó chỉ mở
     * chỗ thêm mới của mục, không kéo mọi phần tử cũ. Sai hình / vắng ⇒ coi như không.
     */
    adds_only: z.boolean().optional().catch(undefined),
    targets: z.object({
      entity_paths: z.array(z.string().min(1)).default([]),
      keywords: z.array(z.string().min(1)).default([])
    })
  })
  .refine((v) => !v.ambiguous || v.questions.length > 0, { message: "ambiguous = true cần ít nhất một câu hỏi" })
  .refine((v) => v.ambiguous || v.targets.entity_paths.length + v.targets.keywords.length > 0, {
    message: "ambiguous = false cần ít nhất một entity_path hoặc keyword"
  })

/**
 * C-4: mọi vị trí được giao phải có kết luận + lý do; edit cần `spine_ops` (mode 1 v2 — FLF-186: vị trí là phần tử
 * Spine, tài liệu render lại từ Spine), comment cần comment_text. `new_text` cũ còn nhận nhưng bỏ qua.
 */
/** FLF-551: sửa theo dòng của mục riêng dài — code ghép vào `blocks` gốc (`change-request/block-edits.ts`). */
const rowIndex = z.number().int().min(0)
export const blockEditSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("set_cell"), block: rowIndex.min(1), row: rowIndex, column: z.string().min(1), old: z.string(), new: z.string() }),
  z.object({ op: z.literal("add_row"), block: rowIndex.min(1), after_row: rowIndex, cells: z.array(z.string()).min(1) }),
  z.object({ op: z.literal("remove_row"), block: rowIndex.min(1), row: rowIndex, old: z.string() }),
  z.object({ op: z.literal("set_text"), block: rowIndex.min(1), old: z.string().min(1), new: z.string() })
])

export const crProposeSchema = z.object({
  /**
   * FLF-511: hình đích của phần tử MỚI (use case / actor) khi cách chia hình của file không rõ — `target` là khoá chỗ hình
   * gốc đã đưa trong input hoặc `new:<nhóm>`. Chỉ gợi ý: code kiểm (khoá có thật, cùng loại), sai thì chọn theo điểm chung.
   */
  diagram_targets: z
    .array(z.object({ element_id: z.string().min(1), target: z.string().min(1), reason: z.string().default("") }))
    .max(200)
    .optional()
    .catch(undefined),
  locations: z.array(
    z
      .object({
        location_id: z.string().regex(/^L\d{3,}$/),
        conclusion: z.enum(["edit", "comment", "not_related"]),
        reason: z.string().min(1),
        new_text: z.string().optional(),
        comment_text: z.string().min(1).optional(),
        spine_ops: z.array(opSchema).default([]),
        /** Mục riêng dài (LONG SECTION): các chỗ đổi theo dòng / cột thay cho `spine_ops`. */
        block_edits: z.array(blockEditSchema).optional(),
        /** Mode 1 v3 phase 7: dữ kiện model tự giả định khi viết đề xuất này. */
        assumptions: z.array(z.string().min(1)).max(10).default([]),
        /** Câu AI nói với người yêu cầu trong chat (ngôn ngữ chat, khác `reason` viết theo ngôn ngữ tài liệu); thiếu / sai ⇒ bỏ qua. */
        explanation: z.string().trim().min(1).max(800).optional().catch(undefined),
        /** C-4: yêu cầu không hợp lý ở chỗ này ⇒ cảnh báo + lý do (kết luận `comment`, chưa soạn) cho tới khi BA chọn "Vẫn làm". */
        warning: z.object({ text: z.string().trim().min(1), reason: z.string().trim().min(1) }).nullable().optional()
      })
      .refine((l) => l.conclusion !== "edit" || l.spine_ops.length > 0 || !!l.block_edits?.length, { message: "edit cần spine_ops hoặc block_edits" })
      .refine((l) => l.conclusion !== "comment" || l.comment_text !== undefined, { message: "comment cần comment_text" })
      .refine((l) => l.conclusion !== "not_related" || (l.spine_ops.length === 0 && !l.block_edits?.length), { message: "not_related không được kèm op" })
  )
})

/**
 * FLF-267 (KNOWLEDGE_ANSWER): câu trả lời + từng ý kèm nhãn chunk (`K1`…). Code hậu kiểm bỏ nhãn lạ / ý không có nhãn
 * hợp lệ (`modules/knowledge/answer.service.ts`) — schema chỉ giữ hình.
 */
export const knowledgeAnswerSchema = z.object({
  grounded: z.boolean(),
  answer: z.string(),
  claims: z
    .array(
      z.object({
        text: z.string().min(1),
        refs: z.array(z.string()).default([])
      })
    )
    .max(20)
    .default([])
})

export type ImportExtractOutput = z.infer<typeof importExtractSchema>
export type ImportExtractDiagramOutput = z.infer<typeof importExtractDiagramSchema>
export type FindingsOutput = z.infer<typeof findingsSchema>
export type ExtractRequirementsOutput = z.infer<typeof extractRequirementsSchema>
export type CrClarifyOutput = z.infer<typeof crClarifySchema>
export type CrProposeOutput = z.infer<typeof crProposeSchema>
export type CrMaterialImageOutput = z.infer<typeof crMaterialImageSchema>
export type KnowledgeAnswerOutput = z.infer<typeof knowledgeAnswerSchema>

export type SpineOp = z.infer<typeof opSchema>
export type OpTransaction = z.infer<typeof opTransactionSchema>
export type ElicitOutput = z.infer<typeof elicitSchema>
export type DiscoveryStepOutput = z.infer<typeof discoveryStepSchema>
export type ReviewFlag = z.infer<typeof reviewFlagSchema>
export type ReviewOutput = z.infer<typeof reviewSchema>
export type ChangeInstructionOutput = z.infer<typeof changeInstructionSchema>
export type RenderFixOutput = z.infer<typeof renderFixSchema>

/** Tên schema dùng trong frontmatter `output_schema` của skill (assets/skills/README.md). */
export const OUTPUT_SCHEMA_BY_ACTION_TYPE: Readonly<Partial<Record<ActionType, string>>> = {
  [ActionType.ELICIT]: "elicit",
  [ActionType.DISCOVERY_STEP]: "discoveryStep",
  [ActionType.DRAFT]: "opTransaction",
  [ActionType.REGENERATE]: "opTransaction",
  [ActionType.REVISION]: "opTransaction",
  [ActionType.GLOSSARY_SCAN]: "opTransaction",
  [ActionType.RECONCILE]: "opTransaction",
  [ActionType.REVIEW]: "review",
  [ActionType.CONSISTENCY_PASS]: "review",
  [ActionType.REVIEW_CONFLICTS]: "review",
  [ActionType.CHANGE_INSTRUCTION]: "changeInstruction",
  [ActionType.RENDER_FIX]: "renderFix",
  [ActionType.IMPORT_EXTRACT_FIELDS]: "importExtract",
  [ActionType.IMPORT_EXTRACT_DIAGRAM]: "importExtractDiagram",
  [ActionType.IMPORT_SEMANTIC_CHECK]: "findings",
  [ActionType.IMPORT_CROSS_CHECK]: "findings",
  [ActionType.IMPORT_REVIEW_EXISTING]: "findings",
  [ActionType.CR_CLARIFY]: "crClarify",
  [ActionType.CR_PROPOSE]: "crPropose",
  [ActionType.CR_CONSISTENCY]: "findings",
  [ActionType.CR_MATERIAL_IMAGE]: "crMaterialImage",
  [ActionType.CR_RECORD_SUMMARY]: "crRecordSummary",
  [ActionType.KNOWLEDGE_ANSWER]: "knowledgeAnswer",
  [ActionType.EXTRACT_REQUIREMENTS]: "extractRequirements",
  [ActionType.SKELETON_GENERIC_NAMES]: "skeletonGenericNames",
  [ActionType.TEMPLATE_MIGRATION_RESOLVE]: "templateMigrationResolve"
}

const SCHEMAS: Record<string, z.ZodSchema> = {
  [ActionType.ELICIT]: elicitSchema,
  [ActionType.DISCOVERY_STEP]: discoveryStepSchema,
  [ActionType.DRAFT]: opTransactionSchema,
  [ActionType.REGENERATE]: opTransactionSchema,
  [ActionType.REVISION]: opTransactionSchema,
  [ActionType.GLOSSARY_SCAN]: opTransactionSchema,
  [ActionType.RECONCILE]: opTransactionSchema,
  [ActionType.REVIEW]: reviewSchema,
  [ActionType.CONSISTENCY_PASS]: reviewSchema,
  [ActionType.REVIEW_CONFLICTS]: reviewSchema,
  [ActionType.CHANGE_INSTRUCTION]: changeInstructionSchema,
  [ActionType.RENDER_FIX]: renderFixSchema,
  [ActionType.CHAT]: chatSchema,
  [ActionType.SUMMARIZE_DOCUMENT]: summarizeDocumentSchema,
  [ActionType.TRANSLATE]: translateSchema,
  [ActionType.TRANSLATE_DOCUMENT]: translateDocumentSchema,
  [ActionType.IMPORT_EXTRACT_FIELDS]: importExtractSchema,
  [ActionType.IMPORT_EXTRACT_DIAGRAM]: importExtractDiagramSchema,
  [ActionType.IMPORT_SEMANTIC_CHECK]: findingsSchema,
  [ActionType.IMPORT_CROSS_CHECK]: findingsSchema,
  [ActionType.IMPORT_REVIEW_EXISTING]: findingsSchema,
  [ActionType.CR_CLARIFY]: crClarifySchema,
  [ActionType.CR_PROPOSE]: crProposeSchema,
  [ActionType.CR_CONSISTENCY]: findingsSchema,
  [ActionType.CR_MATERIAL_IMAGE]: crMaterialImageSchema,
  [ActionType.CR_RECORD_SUMMARY]: crRecordSummarySchema,
  [ActionType.KNOWLEDGE_ANSWER]: knowledgeAnswerSchema,
  [ActionType.EXTRACT_REQUIREMENTS]: extractRequirementsSchema,
  [ActionType.SKELETON_GENERIC_NAMES]: skeletonGenericNamesSchema,
  [ActionType.TEMPLATE_MIGRATION_RESOLVE]: templateMigrationResolveSchema
}

export const extractJsonFromText = (
  text: string,
  expectedType: "object" | "array" | "any" = "any"
): string => {
  let cleaned = text.trim()

  // 1. Try to clean standard or unclosed code fences
  if (cleaned.startsWith("```")) {
    const firstNewline = cleaned.indexOf("\n")
    if (firstNewline !== -1) {
      const lastFence = cleaned.lastIndexOf("```")
      if (lastFence > firstNewline) {
        // Closed code fence
        cleaned = cleaned.substring(firstNewline + 1, lastFence).trim()
      } else {
        // Unclosed code fence (truncated or model output issue)
        cleaned = cleaned.substring(firstNewline + 1).trim()
      }
    }
  }

  // 2. If it still doesn't parse, try brace-matching to extract the JSON object/array
  try {
    const parsed = JSON.parse(cleaned)
    if (expectedType === "object" && Array.isArray(parsed)) {
      // Intentionally fall through to look for an outer object if an array was parsed
    } else if (expectedType === "array" && !Array.isArray(parsed)) {
      // Intentionally fall through to look for an array if an object was parsed
    } else {
      return cleaned
    }
  } catch (err) {
    // continue below
  }

  // If we expect an object or any (not explicitly array):
  if (expectedType !== "array") {
    const firstBrace = cleaned.indexOf("{")
    const lastBrace = cleaned.lastIndexOf("}")
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      const candidate = cleaned.substring(firstBrace, lastBrace + 1).trim()
      try {
        const parsed = JSON.parse(candidate)
        if (!Array.isArray(parsed)) {
          return candidate
        }
      } catch (_) {
        // Fall back to the cleaned string if parsing the candidate also fails
      }
    }
  }

  // If we expect an array or text explicitly starts with [:
  if (expectedType === "array" || (expectedType === "any" && cleaned.startsWith("["))) {
    const firstBracket = cleaned.indexOf("[")
    const lastBracket = cleaned.lastIndexOf("]")
    if (firstBracket !== -1 && lastBracket !== -1 && lastBracket > firstBracket) {
      const candidate = cleaned.substring(firstBracket, lastBracket + 1).trim()
      try {
        const parsed = JSON.parse(candidate)
        if (Array.isArray(parsed)) {
          return candidate
        }
      } catch (_) {}
    }
  }

  return cleaned
}

/**
 * Safely extract clean conversational reply string from text that may be
 * a raw JSON or truncated JSON string, ensuring raw JSON structure is NEVER returned as the reply.
 */
export function extractCleanReplyFromRawText(rawText: string): string {
  const trimmed = rawText.trim()
  if (!trimmed) return ""

  // If it's a code block ```json ... ```, strip it
  let candidate = trimmed
  if (candidate.startsWith("```")) {
    candidate = candidate.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim()
  }

  // 1. If it parses as a JSON object, get .reply
  try {
    const obj = JSON.parse(candidate)
    if (obj && typeof obj.reply === "string") {
      // Check if obj.reply is itself JSON-stringified
      return extractCleanReplyFromRawText(obj.reply)
    }
  } catch (_) {}

  // 2. Non-greedy regex to match "reply": "..."
  const replyMatch = candidate.match(/(?:'|")reply(?:'|")\s*:\s*(['"])([\s\S]*?)(?<!\\)\1(?:\s*[,}]\s*|$)/)
  if (replyMatch && replyMatch[2] !== undefined) {
    try {
      return JSON.parse(`"${replyMatch[2]}"`)
    } catch (_) {
      return replyMatch[2]
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, '"')
        .replace(/\\t/g, "\t")
        .replace(/\\\\/g, "\\")
    }
  }

  // 3. What if it was truncated IN THE MIDDLE of "reply"?
  const openReplyMatch = candidate.match(/(?:'|")reply(?:'|")\s*:\s*(['"])([\s\S]*)$/)
  if (openReplyMatch && openReplyMatch[2] !== undefined) {
    let unclosed = openReplyMatch[2]
    if (unclosed.endsWith(openReplyMatch[1])) {
      unclosed = unclosed.slice(0, -1)
    }
    return unclosed
      .replace(/\\n/g, "\n")
      .replace(/\\"/g, '"')
      .replace(/\\t/g, "\t")
      .replace(/\\\\/g, "\\")
      .trim()
  }

  // 4. If candidate does NOT start with { or [ and has no "reply":, it's already a plain text response
  if (!candidate.startsWith("{") && !candidate.startsWith("[") && !candidate.includes('"reply"')) {
    return candidate
  }

  // 5. Fallback: strip leading JSON wrapper
  const stripped = candidate
    .replace(/^\{[\s\S]*?"reply"\s*:\s*"/i, "")
    .replace(/"\s*,[\s\S]*$/, "")
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
    .replace(/\\t/g, "\t")
    .replace(/\\\\/g, "\\")

  return stripped.trim() || candidate
}

/**
 * Salvage any completed question objects from text that contains "questions": [...]
 */
export function extractQuestionsFallback(text: string): Array<{
  question: string
  options: QuestionOption[]
  multiple?: boolean
}> {
  const questions: Array<{ question: string; options: QuestionOption[]; multiple?: boolean }> = []
  const unescape = (value: string) => value.replace(/\\"/g, '"').replace(/\\n/g, "\n")

  // Mỗi khối chạy từ "question" tới trước "question" kế tiếp — option dạng object có "}" riêng nên
  // không cắt khối ở dấu "}" đầu tiên được.
  const starts = [...text.matchAll(/"question"\s*:\s*"/g)].map((m) => m.index ?? 0)
  for (const [i, start] of starts.entries()) {
    const blockStr = text.slice(start, starts[i + 1] ?? text.length)
    const qMatch = blockStr.match(/^"question"\s*:\s*"((?:[^"\\]|\\.)*?)"/)
    if (!qMatch || !qMatch[1]) continue

    const labels = [...blockStr.matchAll(/"label"\s*:\s*"((?:[^"\\]|\\.)*?)"/g)].map((m) => unescape(m[1]))
    if (labels.length === 0) {
      const answersMatch = blockStr.match(/"(?:suggestedAnswers|options)"\s*:\s*\[([\s\S]*?)\]/)
      if (answersMatch && answersMatch[1]) {
        for (const aMatch of answersMatch[1].matchAll(/"((?:[^"\\]|\\.)*?)"/g)) labels.push(unescape(aMatch[1]))
      }
    }
    const multipleMatch = blockStr.match(/"multiple"\s*:\s*(true|false)/i)
    questions.push({
      question: unescape(qMatch[1]),
      options: labels.map((label) => ({ label })),
      multiple: multipleMatch ? multipleMatch[1].toLowerCase() === "true" : false
    })
  }

  return questions
}

export const parseResponse = <T = any>(
  rawText: string,
  actionType: ActionType | string
): T => {
  const expectedType = "object"
  const jsonText = extractJsonFromText(rawText, expectedType)

  let parsedJson: any
  try {
    parsedJson = JSON.parse(jsonText)
    // If the schema expects an object but parsedJson is an array, force fallback to raw text parsing
    if (Array.isArray(parsedJson)) {
      throw new Error("Expected JSON object but extracted an array")
    }
  } catch (err: any) {
    // If text is not JSON and actionType allows plain string or fallback
    if (actionType === ActionType.CHAT) {
      const cleanReply = extractCleanReplyFromRawText(rawText)
      const salvagedQuestions = extractQuestionsFallback(rawText)
      return { reply: cleanReply, questions: salvagedQuestions } as unknown as T
    }

    throw new AiActionError(
      422,
      `AI response is not valid JSON for action '${actionType}': ${err.message}`,
      "PARSE_FAILED",
      { rawText }
    )
  }

  const schema = SCHEMAS[actionType]
  if (!schema) {
    return parsedJson as T
  }

  const validation = schema.safeParse(parsedJson)
  if (!validation.success) {
    // Unconditional graceful recovery for CHAT if schema validation fails
    if (actionType === ActionType.CHAT) {
      const cleanReply = extractCleanReplyFromRawText(
        typeof parsedJson?.reply === "string" ? parsedJson.reply : rawText
      )
      const salvagedQuestions = Array.isArray(parsedJson?.questions)
        ? parsedJson.questions
        : extractQuestionsFallback(rawText)
      return {
        reply: cleanReply,
        questions: salvagedQuestions
      } as unknown as T
    }

    throw new AiActionError(
      422,
      `AI response failed Zod schema validation for action '${actionType}': ${validation.error.message}`,
      "SCHEMA_MISMATCH",
      { rawText, validationErrors: validation.error.format() }
    )
  }

  // Ensure reply is clean even on successful schema parse (guard against double-stringified reply)
  if (
    actionType === ActionType.CHAT &&
    validation.data &&
    typeof (validation.data as any).reply === "string"
  ) {
    (validation.data as any).reply = extractCleanReplyFromRawText((validation.data as any).reply)
  }

  return validation.data as T
}
