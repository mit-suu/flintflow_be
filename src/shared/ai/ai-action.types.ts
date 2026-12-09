/**
 * ActionType = `call_kind` của một lượt gọi model (srs-spine.md §2 `usage[].call_kind`).
 * Bảng giá ở credit-reservation.service.ts, schema đầu ra ở response-parser.ts.
 * Tên giá trị là hợp đồng với T11/T13 — đổi phải qua PR contract-change.
 */
import type { ReplyLanguage } from "../i18n/reply-language.js"

export enum ActionType {
  // ─── Khung hành động pipeline (Phases §3) ───
  ELICIT = "elicit",
  DRAFT = "draft",
  RENDER_FIX = "render_fix",
  REVIEW = "review",
  REGENERATE = "regenerate",
  REVISION = "revision",
  DISCOVERY_STEP = "discovery_step",
  CONSISTENCY_PASS = "consistency_pass",
  /** S-9.2 lần gọi riêng cho mâu thuẫn nghiệp vụ (cờ đỏ khi trích được hai phía), kèm bản luật đầy đủ của cả SRS. */
  REVIEW_CONFLICTS = "review_conflicts",
  GLOSSARY_SCAN = "glossary_scan",
  RECONCILE = "reconcile",
  CHANGE_INSTRUCTION = "change_instruction",

  // ─── Ngoài pipeline, còn dùng ───
  CHAT = "chat",
  SUMMARIZE_DOCUMENT = "summarize_document",
  /** FLF-221: dịch câu giả định user sửa (`statement_vi`) sang tiếng Anh (`statement`) — `PATCH /assumptions/:id`. */
  TRANSLATE = "translate",
  /**
   * FLF-265: dịch theo lô chữ SRS sang ngôn ngữ tài liệu của dự án (lớp bản dịch, Spine không đổi) — chỉ cho phần còn
   * thiếu; nội dung mới đã có bản dịch do lượt ghi Spine trả kèm.
   */
  TRANSLATE_DOCUMENT = "translate_document",

  // ─── Mode 1: import SRS có sẵn + change request (FLF-171, plan mode 1 §5.7) ───
  /** I-4 (nút 1.8): trích field Spine từ text block của một section (hoặc lô section nhỏ). */
  IMPORT_EXTRACT_FIELDS = "import_extract_fields",
  /** I-4 phần ảnh (mode 1 v3 phase 5): đọc một ảnh diagram của section (Gemini vision) ⇒ loại diagram + thực thể. */
  IMPORT_EXTRACT_DIAGRAM = "import_extract_diagram",
  /** Nút 1.11: kiểm ngữ nghĩa tài liệu vừa import — chỉ ra cờ vàng. */
  IMPORT_SEMANTIC_CHECK = "import_semantic_check",
  /** Nút 1.11 phần reduce: kiểm chéo giữa các section trên Spine gọn của cả tài liệu — chỉ ra cờ vàng. */
  IMPORT_CROSS_CHECK = "import_cross_check",
  /** FLF-453 (business-flow §3.1.2): vòng rà soát phần có sẵn chế độ 3/4, trước Luồng 2 — chỉ ra cờ vàng (kể cả nghi sai nghiệp vụ). */
  IMPORT_REVIEW_EXISTING = "import_review_existing",
  /** C-2 (nút 3.2): làm rõ CR, trả câu hỏi hoặc đích (entity path, từ khoá) cho C-3. */
  CR_CLARIFY = "cr_clarify",
  /** C-4 (nút 3.6): kết luận edit | comment | not_related cho từng vị trí + đề xuất text/op. */
  CR_PROPOSE = "cr_propose",
  /** C-5 (nút 3.8): kiểm nhất quán trên phạm vi thay đổi — chỉ ra cờ vàng. */
  CR_CONSISTENCY = "cr_consistency",
  /** Mode 1 v3 phase 7: đọc ảnh người dùng đính kèm CR làm tài liệu bổ sung (Gemini vision) ⇒ chữ + mô tả. */
  CR_MATERIAL_IMAGE = "cr_material_image",
  /** FLF-492 (M4-02): viết gọn mô tả các dòng CR trong Record of Changes khi phát hành (tuỳ chọn, mặc định tắt). */
  CR_RECORD_SUMMARY = "cr_record_summary",

  // ─── Knowledge RAG (FLF-267) ───
  /** Trả lời câu hỏi trong chat chỉ từ chunk tri thức truy hồi được (K1..Kn), mỗi ý kèm trích dẫn. */
  KNOWLEDGE_ANSWER = "knowledge_answer",
  /** FLF-338 (§3.6.1): rút danh sách yêu cầu từ tài liệu thô, mỗi mục trỏ về đoạn nguồn + nhãn gợi ý. */
  EXTRACT_REQUIREMENTS = "extract_requirements",

  // ─── Mẫu tổ chức (FLF-395) ───
  /** D13: gợi ý dạng chung (bỏ tên khách / hệ thống) cho mục BA tự đặt trước khi vào khung mẫu của org — một lượt cho cả danh sách. */
  SKELETON_GENERIC_NAMES = "skeleton_generic_names",
  /** D8: lựa chọn của BA khi đổi mẫu cần AI — chuyển mục riêng chữ tự do vào mục có cấu trúc (sinh op) hoặc giải quyết conflict (chọn cách ghép). Một lượt mỗi mục. */
  TEMPLATE_MIGRATION_RESOLVE = "template_migration_resolve",

  // ─── Tích hợp Google Docs ───
  /** Trợ lý Google Docs: agent gọi tool MCP đọc tài liệu, tool ghi chỉ thành đề xuất chờ người dùng duyệt. Một lượt = một tin nhắn. */
  GOOGLE_DOCS_AGENT = "google_docs_agent"
}

/**
 * Skill hành động (assets/skills/action/) khung một lượt gọi theo ActionType.
 * Skill nội dung/renderer của step do step runner (T13) chọn và ghép thêm.
 * ActionType không có ở đây (CHAT, SUMMARIZE_DOCUMENT) đọc prompt phẳng assets/prompts/<actionType>.md.
 */
export const SKILL_BY_ACTION_TYPE: Readonly<Partial<Record<ActionType, string>>> = {
  [ActionType.ELICIT]: "elicit-loop",
  [ActionType.DISCOVERY_STEP]: "elicit-loop",
  [ActionType.DRAFT]: "draft-to-ops",
  [ActionType.REGENERATE]: "draft-to-ops",
  [ActionType.REVISION]: "draft-to-ops",
  [ActionType.GLOSSARY_SCAN]: "draft-to-ops",
  [ActionType.RENDER_FIX]: "plantuml-conventions",
  [ActionType.REVIEW]: "review-section",
  [ActionType.CONSISTENCY_PASS]: "review-section",
  [ActionType.REVIEW_CONFLICTS]: "review-conflicts",
  [ActionType.RECONCILE]: "apply-change-op",
  [ActionType.CHANGE_INSTRUCTION]: "apply-change-op",
  [ActionType.IMPORT_EXTRACT_FIELDS]: "import-extract",
  [ActionType.IMPORT_EXTRACT_DIAGRAM]: "import-extract-diagram",
  [ActionType.IMPORT_SEMANTIC_CHECK]: "import-semantic-check",
  [ActionType.IMPORT_CROSS_CHECK]: "import-cross-check",
  [ActionType.IMPORT_REVIEW_EXISTING]: "import-review-existing",
  [ActionType.CR_CLARIFY]: "cr-clarify",
  [ActionType.CR_PROPOSE]: "cr-propose",
  [ActionType.CR_CONSISTENCY]: "cr-consistency",
  [ActionType.CR_MATERIAL_IMAGE]: "cr-material-image",
  [ActionType.CR_RECORD_SUMMARY]: "cr-record-summary",
  [ActionType.KNOWLEDGE_ANSWER]: "knowledge-answer",
  [ActionType.EXTRACT_REQUIREMENTS]: "extract-requirements",
  [ActionType.SKELETON_GENERIC_NAMES]: "skeleton-generic-names",
  [ActionType.TEMPLATE_MIGRATION_RESOLVE]: "template-migration-resolve"
}

export interface AiActionInput {
  promptVariables?: Record<string, any>
  rawPrompt?: string
  systemInstruction?: string
  /** FLF-260: có thì `buildPrompt` nối khối "Reply language" vào cuối prompt (chỉ nhận `vi` | `en`). */
  replyLanguage?: ReplyLanguage
  [key: string]: any
}

export interface AiActionResult<T = any> {
  success: boolean
  data: T
  rawText: string
  actionType: ActionType
  provider: string
  aiModel: string
  tokensUsed: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
  }
  latencyMs: number
  logId: string
  cost: number
}

export interface AiProviderConfig {
  provider: "anthropic" | "gemini" | "glm" | "modal" | "mock" | string
  model: string
  maxTokens?: number
  temperature?: number
  /**
   * Model dự phòng cùng provider, thử lần lượt khi model chính quá tải (503 / 429 không phải hết tiền). Khai ở frontmatter
   * skill (`fallbackModels`). Hiện chỉ provider `gemini` dùng — Gemini hay báo "high demand" theo từng model.
   */
  fallbackModels?: string[]
  /** `call_kind` của lượt gọi. Provider thật bỏ qua; `mock` dùng nó để trả đúng schema đầu ra (T24). */
  actionType?: string
}

export class AiActionError extends Error {
  statusCode: number
  code: string
  details?: any

  constructor(statusCode: number, message: string, code: string, details?: any) {
    super(message)
    this.name = "AiActionError"
    this.statusCode = statusCode
    this.code = code
    this.details = details
  }
}
