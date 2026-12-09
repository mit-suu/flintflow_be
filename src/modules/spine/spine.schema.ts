/**
 * spine.schema.ts
 * ─────────────────────────────────────────────────────────────────
 * Zod schema cho Spine — HỢP ĐỒNG ĐÓNG BĂNG sau M1 (coding-rules §0.2).
 * Nguồn: context/srs-spine.md §2. Kiểu TS tương ứng ở `spine.types.ts`.
 *
 * JSON Schema xuất ra `assets/schema/srs-spine.schema.json` bằng
 * `npm run schema:export`.
 *
 * Mọi object là strict: key lạ bị từ chối (ví dụ `sections[].status` — A7),
 * để output model sai hình không lọt vào Spine.
 */

import { z } from "zod"
import type * as T from "./spine.types.js"
import { legacyDiagram } from "./legacy-diagram.js"
import { legacyFlowEdge } from "./legacy-flow.js"

const id = z.string().min(1)
const isoDateTime = z.iso.datetime({ offset: true })
const nonNegativeInt = z.number().int().min(0)
const priority = z.enum(["must", "should", "could", "wont"])
const sourceRef = z.string().nullable().optional()

/** Nhóm yêu cầu phi chức năng (một nguồn cho schema, model, prompt trích và bảng tra `Record<NfrCategory, …>`). */
export const NFR_CATEGORIES = [
  "interface",
  "usability",
  "reliability",
  "performance",
  "security",
  "availability",
  "maintainability",
  "portability",
  "other"
] as const satisfies readonly T.NfrCategory[]

export const REQUIREMENT_ORGANIZATIONS = ["feature", "user_class", "mode", "stimulus"] as const satisfies readonly T.RequirementOrganization[]
export const REQUIREMENT_RISKS = ["low", "medium", "high"] as const satisfies readonly T.RequirementRisk[]
export const REQUIREMENT_STABILITIES = ["stable", "volatile"] as const satisfies readonly T.RequirementStability[]
export const CONSTRAINT_KINDS = ["design", "standard", "regulatory", "hardware", "interface"] as const satisfies readonly T.ConstraintKind[]

// ─── project / progress / steps ──────────────────────────────────

export const releaseScopeSchema = z.strictObject({
  in: z.array(z.string()),
  out: z.array(z.string())
})

export const spineProjectSchema = z.strictObject({
  name: z.string(),
  /** FLF-177 — Spine trước đó không có ⇒ `null` (dùng tên project). */
  system_name: z.string().nullable().default(null),
  vision: z.string().nullable(),
  goals: z.array(z.string()),
  /** FLF-509: KPI theo mục tiêu (`goal` = chữ một phần tử của `goals`). Spine cũ không có field ⇒ chưa có KPI. */
  goal_kpis: z
    .array(z.strictObject({ goal: z.string().min(1), statement: z.string().min(1), source: z.enum(["user", "ai"]) }))
    .optional(),
  type: z.string().nullable(),
  domain: z.string().nullable(),
  complexity: z.string().nullable(),
  /**
   * Các nền tảng của sản phẩm (FLF-237): phần tử đầu là nền tảng chính; `[]` = chưa chốt. Dữ liệu cũ lưu một chuỗi
   * (`"web_app"`) hoặc `null` ⇒ đọc thành `["web_app"]` / `[]` — không migration. Giá trị hợp lệ do `op-validator` giữ.
   */
  form_factor: z.preprocess((v) => (typeof v === "string" ? [v] : (v ?? [])), z.array(z.string())),
  stakes: z.string().nullable(),
  working_mode: z.enum(["fast", "coaching"]).nullable(),
  /**
   * Cách duyệt (FLF-208 · R5): `strict` dừng ở mọi bước (như trước), `balanced` chỉ dừng ở cuối phase,
   * cuối mỗi màn và các bước bắt buộc, `fast` chỉ dừng khi có câu bắt buộc/cờ đỏ mới/lỗi.
   * Spine cũ không có ⇒ `balanced`.
   */
  review_mode: z.enum(["strict", "balanced", "fast", "milestones"]).default("balanced"),
  /** FLF-337: section đã bấm "không hỏi lại". Spine cũ không có ⇒ `[]`. */
  skip_confirm_sections: z.array(z.string()).default([]),
  release_scope: releaseScopeSchema,
  /** 29148: giới hạn của sản phẩm. Spine cũ không có field ⇒ không có giới hạn. */
  limitations: z.array(z.string()).optional(),
  /** 29148: cách tổ chức yêu cầu chức năng khi in mục 3. Thiếu ⇒ `feature`. */
  req_organization: z.enum(REQUIREMENT_ORGANIZATIONS).optional(),
  /** 29148: nhóm in cho `mode` / `stimulus`; `function_ids` khoá tới `functions[].id`. */
  org_groups: z.array(z.strictObject({ key: z.string().min(1), label: z.string(), function_ids: z.array(id) })).optional()
})

export const progressSchema = z.strictObject({
  current_phase: z.string().nullable(),
  current_step: z.string().nullable(),
  screen_cursor: z.string().nullable(),
  screen_queue: z.array(id),
  elicit_turns_this_phase: nonNegativeInt,
  credit_ack_required: z
    .strictObject({
      scope: z.enum(["after_brief", "screens_locked", "screens_added", "reference_documents"]),
      credits: z.number().min(0),
      created_at: z.string(),
      screens: z.array(id).optional(),
      documents: nonNegativeInt.optional()
    })
    .nullable()
    .optional(),
  credit_acked_screens: z.array(id).optional()
})

export const stepStateSchema = z.strictObject({
  id,
  status: z.enum(["pending", "in_progress", "accepted", "revision_requested", "skipped"]),
  first_seq: z.number().int().min(1).nullable(),
  last_seq: z.number().int().min(1).nullable(),
  accepted_at: isoDateTime.nullable()
})

// ─── thực thể nghiệp vụ ──────────────────────────────────────────

export const featureSchema = z.strictObject({
  id,
  name: z.string(),
  order: nonNegativeInt
})

export const actorSchema = z.strictObject({
  id,
  name: z.string(),
  kind: z.enum(["human", "system", "time"]),
  description: z.string(),
  /** Nhãn luồng dữ liệu cho §1 context diagram; vắng cả hai ⇒ cạnh lấy tên use case. */
  flows_in: z.array(z.string()).optional(),
  flows_out: z.array(z.string()).optional(),
  /** Actor cha (generalization); vắng/null ⇒ actor không chuyên biệt hoá actor nào. */
  parent_id: id.nullable().optional(),
  /** FLF-493: nền tảng actor người dùng (`web` / `mobile`); vắng ⇒ chưa biết. */
  platforms: z.array(z.enum(["web", "mobile"])).optional(),
  /** 29148: đặc điểm nhóm người dùng; vắng ⇒ chưa ghi. */
  characteristics: z
    .strictObject({
      expertise: z.string().optional(),
      tech_proficiency: z.string().optional(),
      frequency: z.string().optional(),
      accessibility: z.string().optional()
    })
    .optional()
})

export const roleSchema = z.strictObject({
  id,
  name: z.string(),
  actor_id: id.nullable()
})

export const ACTIVITY_NODE_KINDS = ["initial", "final", "action", "decision", "merge", "fork", "join"] as const

/** FLF-390: nút của sơ đồ activity (luồng xử lý use case). `lane` = id actor hoặc `system`. */
export const activityNodeSchema = z.strictObject({
  id,
  kind: z.enum(ACTIVITY_NODE_KINDS),
  name: z.string().optional(),
  lane: id.nullable().optional()
})

/** Control flow `from` → `to` (id nút của cùng use case), khoá phần tử = from + to. */
export const activityFlowSchema = z.strictObject({
  from: id,
  to: id,
  guard: z.string().optional()
})

export const useCaseSchema = z.strictObject({
  id,
  name: z.string(),
  actor_ids: z.array(id),
  function_ids: z.array(id),
  description: z.string(),
  includes: z.array(id),
  extends: z.array(id),
  // FLF-390: luồng xử lý (sơ đồ activity). Thiếu ⇒ `[]` (Spine cũ không migrate)
  activity_nodes: z.array(activityNodeSchema).optional(),
  activity_flows: z.array(activityFlowSchema).optional()
})

/** Cạnh luồng màn: `to` bắt buộc; `trigger` / `guard` bỏ trống = không có (dữ liệu cũ chỉ là chuỗi id màn đích). */
export const flowEdgeSchema = z.strictObject({
  to: id,
  trigger: z.string().optional(),
  guard: z.string().optional()
})

export const screenSchema = z.strictObject({
  id,
  feature_id: id,
  name: z.string(),
  description: z.string(),
  // preprocess ở mức phần tử mảng (không bọc cả mảng): element-defaults cần thấy ZodArray để điền `[]`
  flow_to: z.array(z.preprocess(legacyFlowEdge, flowEdgeSchema)),
  is_popup: z.boolean(),
  tabs: z.array(z.string()),
  primary_function_id: id.nullable(),
  queue_order: nonNegativeInt.nullable(),
  detail_status: z.enum(["pending", "in_progress", "signed_off", "placeholder"])
})

export const permissionSchema = z.strictObject({
  id,
  screen_id: id,
  role_id: id,
  action: z.string().min(1)
})

export const entityAttributeSchema = z.strictObject({
  name: z.string().trim().min(1),
  kind: z.enum(["key", "reference", "plain"]),
  required: z.boolean(),
  description: z.string().optional()
})

export const entityStateSchema = z.strictObject({
  id,
  name: z.string().trim().min(1),
  initial: z.boolean().optional(),
  final: z.boolean().optional()
})

/** `event` nằm trong selector của path (`transitions[from=S1,to=S2,event=submit]`) nên không chứa `,` `[` `]`. */
export const entityTransitionSchema = z.strictObject({
  from: id,
  to: id,
  event: z.string().trim().min(1).regex(/^[^,[\]]+$/, "event không được chứa , [ ]"),
  guard: z.string().optional(),
  action: z.string().optional(),
  business_rule_ids: z.array(id).optional()
})

export const entitySchema = z.strictObject({
  id,
  name: z.string(),
  description: z.string(),
  relations: z.array(id),
  // Động từ trong hình thoi ERD (Chen), khoá là id đích trong `relations`: "Project contains Document"
  relation_verbs: z.record(id, z.string().regex(/^[a-z]+( [a-z]+)*$/, "động từ tiếng Anh viết thường, vd `contains`")).optional(),
  // Bản số phía con, khoá là id đích trong `relations`: "1" = một–một; thiếu ⇒ "N" (một–nhiều)
  relation_cardinality: z.record(id, z.enum(["1", "N"])).optional(),
  // Id con (trong `relations`) mà liên kết tới cha này là TUỲ CHỌN: con tồn tại được khi không có cha này
  relation_optional: z.array(id).optional(),
  // Dữ liệu chủ tồn tại độc lập (User, Course, Room…) — được phép không có cha
  root: z.boolean().optional(),
  // Thuộc tính mức domain và feature dùng entity (class diagram mỗi feature một hình). Thiếu ⇒ `[]` (Spine cũ không migrate)
  attributes: z.array(entityAttributeSchema).optional(),
  feature_ids: z.array(id).optional(),
  // Vòng đời (state machine diagram, mỗi entity có trạng thái một hình). Thiếu ⇒ `[]` (Spine cũ không migrate)
  states: z.array(entityStateSchema).optional(),
  transitions: z.array(entityTransitionSchema).optional()
})

export const validationSchema = z.strictObject({
  id,
  kind: z.enum(["business", "format", "required"]),
  statement: z.string()
})

/** Điểm đầu / cuối của một tương tác trong sơ đồ tuần tự hệ thống: id actor hoặc hộp đen `system`. */
export const SYSTEM_LIFELINE = "system"

/**
 * Một message của sơ đồ tuần tự mức hệ thống (hộp đen). Thứ tự mảng là thứ tự thời gian. `message` nằm trong selector của
 * path (`interactions[from=A01,to=system,message=…,kind=request,flow=normal]`) nên không chứa `,` `[` `]`.
 */
export const functionInteractionSchema = z.strictObject({
  from: id,
  to: id,
  message: z.string().trim().min(1).regex(/^[^,[\]]+$/, "message không được chứa , [ ]"),
  kind: z.enum(["request", "response"]),
  flow: z.enum(["normal", "abnormal"]),
  guard: z.string().optional()
})

/**
 * FLF-418: đầu `control` của sơ đồ tuần tự mức thành phần — mỗi function đúng một control. Tên không lưu: renderer tính
 * theo tên feature (`<Feature>Controller`).
 */
export const CONTROL_LIFELINE = "control"

/**
 * FLF-418: một message của sơ đồ tuần tự mức thành phần (ký pháp Visual Paradigm: actor → boundary → control → entity).
 * `from` / `to` là id actor, id màn (boundary), id entity (entity) hoặc `control`; loại lifeline suy từ collection chứa id.
 * Cùng hình dạng với `functionInteractionSchema` nên dùng chung selector 5 khoá
 * (`component_interactions[from=S01,to=control,message=…,kind=request,flow=normal]`).
 */
export const componentInteractionSchema = functionInteractionSchema

export const requirementStatementSchema = z.strictObject({
  id,
  condition: z.string().optional(),
  text: z.string(),
  constraint: z.string().optional(),
  rationale: z.string().optional(),
  source_ref: sourceRef
})

export const functionSchema = z.strictObject({
  id,
  screen_id: id.nullable(),
  feature_id: id,
  order: nonNegativeInt,
  name: z.string(),
  trigger: z.string(),
  description: z.string(),
  normal: z.array(z.string()),
  abnormal: z.array(z.string()),
  validations: z.array(validationSchema),
  business_rule_ids: z.array(id),
  priority: priority.nullable(),
  // Message actor ↔ system (sơ đồ tuần tự mức hệ thống). Thiếu ⇒ `[]` (Spine cũ không migrate)
  interactions: z.array(functionInteractionSchema).optional(),
  // FLF-418: message giữa actor / màn / control / entity (sơ đồ tuần tự mức thành phần). Chỉ có khi dự án chọn mức component
  component_interactions: z.array(componentInteractionSchema).optional(),
  /** FLF-365: bản phát hành của yêu cầu (phân bổ yêu cầu, "1.0"; "deferred" = hoãn). Thiếu = chưa phân bổ. */
  release: z.string().nullable().optional(),
  /** Nguồn của yêu cầu do AI soạn (tài liệu, đoạn hoặc người yêu cầu). Thiếu = chưa ghi nguồn; Spine cũ không có. */
  source_ref: sourceRef,
  /** 29148 §5.2.7: câu yêu cầu (shall) tách riêng của chức năng; id `<function id>-S<n>`. Thiếu ⇒ `[]`. */
  statements: z.array(requirementStatementSchema).optional(),
  /** 29148 §5.2.8: lý do, rủi ro, độ ổn định của yêu cầu. */
  rationale: z.string().nullable().optional(),
  risk: z.enum(REQUIREMENT_RISKS).nullable().optional(),
  stability: z.enum(REQUIREMENT_STABILITIES).nullable().optional()
})

export const nfrSchema = z.strictObject({
  id,
  category: z.enum(NFR_CATEGORIES),
  statement: z.string(),
  kind: z.enum(["quantitative", "descriptive"]),
  metric: z.string().optional(),
  threshold: z.string().optional(),
  priority: priority.nullable(),
  /** FLF-365: như `functionSchema.release`. */
  release: z.string().nullable().optional(),
  source_ref: sourceRef,
  /** 29148 §5.2.8: như `functionSchema`. */
  rationale: z.string().nullable().optional(),
  risk: z.enum(REQUIREMENT_RISKS).nullable().optional(),
  stability: z.enum(REQUIREMENT_STABILITIES).nullable().optional()
})

export const businessRuleSchema = z.strictObject({
  id,
  tier: z.enum(["high", "detail"]),
  statement: z.string(),
  source_validation_ids: z.array(id),
  source_ref: sourceRef
})

export const commonRequirementSchema = z.strictObject({
  id,
  category: z.string(),
  statement: z.string()
})

/** P07: loại thông báo (cột "Type" của bảng 5.3 / bảng mẫu). */
export const MESSAGE_TYPES = ["error", "warning", "info", "success", "confirm"] as const

export const messageSchema = z.strictObject({
  id,
  code: z.string(),
  text: z.string(),
  function_ids: z.array(id),
  /** P07: loại thông báo. Spine cũ không có ⇒ vắng / `null`, bảng in ô trống. */
  type: z.enum(MESSAGE_TYPES).nullish(),
  /** P07: lúc nào thông báo hiện (cột "Context"), tiếng Anh như `text`. Spine cũ không có. */
  context: z.string().nullish()
})

export const otherRequirementSchema = z.strictObject({
  id,
  kind: z.enum(["risk", "assumption", "open_question", "technical_risk"]),
  statement: z.string(),
  /** Câu bằng ngôn ngữ user (FLF-237) — panel Hồ sơ dự án hiện câu này; dữ liệu cũ không có ⇒ FE rơi về `statement`. */
  statement_vi: z.string().min(1).nullish(),
  /**
   * FLF-449 (việc 16): câu trong Brief / tài liệu làm nảy ra mục này, chép nguyên văn (chỗ thiếu của Brief bắt buộc có,
   * server bỏ mục có câu trích không tìm thấy). Không in vào SRS. Dữ liệu cũ và mục do bước khác ghi không có.
   */
  source_quote: z.string().min(1).nullish()
})

export const glossaryTermSchema = z.strictObject({
  id,
  term: z.string(),
  term_native: z.string().optional(),
  definition: z.string()
})

export const referenceSchema = z.strictObject({
  id,
  title: z.string(),
  owner: z.string().optional(),
  version: z.string().optional(),
  date: z.string().optional(),
  location: z.string().optional(),
  kind: z.enum(["normative", "informative"])
})

/** FLF-390: nút sơ đồ triển khai (§4.1). */
export const deploymentNodeSchema = z.strictObject({
  id,
  name: z.string().trim().min(1),
  kind: z.enum(["device", "execution_environment", "node"]),
  parent_id: id.nullable(),
  artifacts: z.array(z.string()),
  components: z.array(z.string()),
  description: z.string().optional()
})

/** Đường truyền thông `from` → `to` (id nút), khoá phần tử = from + to. */
export const deploymentLinkSchema = z.strictObject({
  from: id,
  to: id,
  protocol: z.string().optional()
})

export const constraintSchema = z.strictObject({
  id,
  kind: z.enum(CONSTRAINT_KINDS),
  statement: z.string(),
  source_ref: sourceRef
})

export const verificationSchema = z.strictObject({
  id,
  requirement_id: id,
  method: z.enum(["test", "analysis", "inspection", "demonstration", "other"]),
  artifact: z.string().optional(),
  status: z.string().optional(),
  evidence: z.string().optional()
})

export const addendumSchema = z.strictObject({
  id,
  topic: z.string(),
  content: z.string(),
  content_en: z.string(),
  target_section: z.string().min(1),
  captured_at: isoDateTime
})

export const customBlockSchema = z.strictObject({
  kind: z.enum(["paragraph", "list_item", "table", "image"]),
  text: z.string(),
  rows: z.array(z.array(z.string())).nullable(),
  image_ref: z.string().min(1).nullable(),
  /** Sơ đồ gốc của người dùng (mode 1 v3 §4.13) — Spine cũ không có. */
  diagram: z
    .strictObject({
      kind: z.enum(["context", "usecase", "screen_flow", "erd", "sequence", "activity", "deployment"]),
      owner_id: id.nullable().optional(),
      source_hash: z.string().min(1),
      /** FLF-511 (§4.13a): phần tử hình thể hiện, vai trò, chú thích nguyên văn — đều optional, khối cũ không có. */
      members: z.array(id).optional(),
      role: z.enum(["usecase", "actor_hierarchy"]).optional(),
      caption: z.string().optional()
    })
    .nullable()
    .optional()
})

export const customSectionSchema = z.strictObject({
  id,
  heading: z.string(),
  level: z.number().int().min(1).max(9),
  blocks: z.array(customBlockSchema),
  source: z.enum(["import", "manual"])
})

// ─── state nội bộ ────────────────────────────────────────────────

export const diagramSchema = z.strictObject({
  id,
  kind: z.enum(["context", "usecase", "screen_flow", "erd", "class", "state_machine", "sequence", "activity", "deployment", "screen_layout"]),
  /** FLF-339: engine vẽ. Dữ liệu cũ (chỉ có `puml`) được chuyển lúc đọc ở mức mảng — xem `legacy-diagram.ts`. */
  format: z.enum(["puml", "svg"]),
  source: z.string(),
  section: z.string().min(1),
  owner_kind: z.string().nullable(),
  owner_id: id.nullable(),
  render_status: z.enum(["ok", "error"]),
  error: z.string().optional(),
  source_hash: z.string(),
  rendered_at: isoDateTime.nullable()
})

export const assumptionSchema = z.strictObject({
  id,
  path: z.string().min(1),
  statement: z.string(),
  /**
   * Bản ngôn ngữ của user (FLF-221) — hiện ở cổng duyệt/Brief; `statement` (EN) mới vào SRS. Spine cũ không có.
   *
   * FLF-241: trần 200 ký tự là LƯỚI chặn ca cực đoan, không phải cách dạy — `draft-to-ops` dạy viết một mệnh đề ~15 từ, và
   * điều cần hai mệnh đề thì tách thành hai giả định. Đặt ở đây vì cổng duyệt đọc đúng câu này ra cho user, và phép đo "tin
   * cổng đã nói điều này chưa" so trên nó; câu 30+ từ vừa khó đọc vừa khó đạt ngưỡng trùng.
   *
   * Chỉ trần ở field này. `statement` (EN) render vào SRS nên không bị trần — cùng lý lẽ với `nfrSchema`. Quan trọng hơn:
   * `spineSchema` được parse trên TOÀN Spine ở cuối mỗi lô (`op-engine.ts` `schemaViolations`), nên một trần quá chặt
   * không chỉ áp cho bản ghi mới — nó chặn mọi lần ghi tiếp của project đang giữ bản ghi dài hơn. Dữ liệu đo được:
   * `statement` dài nhất 201 ký tự (đã vượt 200), `statement_vi` dài nhất 160.
   */
  statement_vi: z.string().min(1).max(200).nullish(),
  rationale: z.string(),
  /** Lý do bằng ngôn ngữ user — hiện "Vì sao" ở cổng duyệt cạnh `statement_vi`. Spine cũ không có. */
  rationale_vi: z.string().min(1).nullish(),
  origin_step_id: id,
  status: z.enum(["unconfirmed", "confirmed", "rejected"]),
  confirmed_at: isoDateTime.nullable()
})

/**
 * Sổ quyết định (FLF-208 · 02-reduce-stops-plan R4). `topic_key` là khoá chống hỏi lặp; `superseded_by`
 * giữ vết khi user đổi ý thay vì xoá dòng cũ. Spine trước FLF-198 không có ⇒ `[]`.
 */
export const decisionSchema = z.strictObject({
  id,
  topic_key: z.string().min(1),
  question: z.string(),
  answer: z.string(),
  step_id: z.string().min(1),
  at: isoDateTime,
  superseded_by: id.nullable().default(null)
})

/** Tối thiểu cho lý do waive — srs-spine.md §7. */
export const WAIVE_REASON_MIN_LENGTH = 20

export const flagSchema = z.strictObject({
  id,
  level: z.enum(["red", "yellow"]),
  rule_id: z.string().min(1),
  section_id: z.string().min(1),
  target_id: id.nullable().optional(),
  // FLF-449: tên lens của cờ AI `ai_review`; thiếu với mọi cờ khác
  lens: z.string().min(1).nullable().optional(),
  // FLF-528: câu trích đã kiểm của cờ AI mâu thuẫn (cờ đỏ: hai phía) - nhận diện cờ giữa các lượt + biết một phía đã sửa
  quotes: z.array(z.string().min(1)).max(2).nullable().optional(),
  message: z.string(),
  remediation_step: z.string().min(1),
  opened_at_version: z.number().int().min(1),
  resolved_at: isoDateTime.nullable(),
  waived_by_user: z.boolean(),
  waive_reason: z.string().min(WAIVE_REASON_MIN_LENGTH).nullable(),
  waived_at_version: z.number().int().min(1).nullable(),
  // FLF-329: "Giữ nguyên + lý do" — không đóng cờ. Spine cũ thiếu ⇒ null, không migration.
  kept_reason: z.string().min(WAIVE_REASON_MIN_LENGTH).nullable().default(null),
  kept_by: z.string().nullable().default(null),
  kept_at: isoDateTime.nullable().default(null)
})

export const sectionStateSchema = z.strictObject({
  id: z.string().min(1),
  asset_version: z.string()
})

export const BASELINE_TYPES = ["generated", "imported", "release"] as const satisfies readonly T.BaselineType[]

/** Dữ liệu trước FLF-171 không có `type`/`doc_version` ⇒ đọc ra `generated` / `null`. */
const baselineTypeSchema = z.enum(BASELINE_TYPES).default("generated")
const docVersionSchema = z.string().min(1).nullable().default(null)

export const baselineSchema = z.strictObject({
  id,
  version: z.string().min(1),
  type: baselineTypeSchema,
  doc_version: docVersionSchema,
  at: isoDateTime,
  snapshot_ref: id,
  checked_at_version: z.number().int().min(1),
  waived_count: nonNegativeInt
})

export const BASELINE_SUBMISSION_STATUSES = ["pending", "rejected"] as const satisfies readonly T.BaselineSubmissionStatus[]

/** Lượt nộp baseline chờ Lead quyết (UC-45) / vừa bị từ chối (UC-46). Spine trước FLF-275 không có ⇒ `null`. */
export const baselineSubmissionSchema = z.strictObject({
  status: z.enum(BASELINE_SUBMISSION_STATUSES),
  submitted_by: id,
  submitted_at: isoDateTime,
  spine_version: z.number().int().min(1),
  decided_by: id.nullable().default(null),
  decided_at: isoDateTime.nullable().default(null),
  reason: z.string().min(1).max(2000).nullable().default(null),
  rejection_comment_ids: z.array(z.string().min(1)).default([])
})

// ─── Spine ───────────────────────────────────────────────────────

export const spineSchema = z.strictObject({
  project: spineProjectSchema,
  progress: progressSchema,
  steps: z.array(stepStateSchema),

  features: z.array(featureSchema),
  actors: z.array(actorSchema),
  roles: z.array(roleSchema),
  use_cases: z.array(useCaseSchema),
  screens: z.array(screenSchema),
  permissions: z.array(permissionSchema),
  entities: z.array(entitySchema),
  functions: z.array(functionSchema),
  nfrs: z.array(nfrSchema),
  business_rules: z.array(businessRuleSchema),
  common_requirements: z.array(commonRequirementSchema),
  messages: z.array(messageSchema),
  other_requirements: z.array(otherRequirementSchema),
  glossary: z.array(glossaryTermSchema),
  addendum: z.array(addendumSchema),
  /** FLF-182 — Spine trước mode 1 v2 không có ⇒ `[]`. */
  custom_sections: z.array(customSectionSchema).default([]),
  /** FLF-365 — Spine trước mẫu IEEE 29148 không có ⇒ `[]`. */
  references: z.array(referenceSchema).default([]),
  verifications: z.array(verificationSchema).default([]),
  /** 29148 — Spine trước ràng buộc không có ⇒ `[]`. */
  constraints: z.array(constraintSchema).default([]),
  /** FLF-390 — Spine trước sơ đồ triển khai không có ⇒ `[]`. */
  deployment_nodes: z.array(deploymentNodeSchema).default([]),
  deployment_links: z.array(deploymentLinkSchema).default([]),

  // preprocess ở mức phần tử mảng, không bọc `diagramSchema`: op engine đọc `.shape` của nó (element-defaults)
  diagrams: z.array(z.preprocess(legacyDiagram, diagramSchema)),
  assumptions: z.array(assumptionSchema),
  decisions: z.array(decisionSchema).default([]),
  flags: z.array(flagSchema),
  sections: z.array(sectionStateSchema),
  baselines: z.array(baselineSchema),
  /** FLF-275 — Spine trước luồng phê duyệt không có ⇒ `null`. */
  baseline_submission: baselineSubmissionSchema.nullable().default(null),

  spine_version: z.number().int().min(1)
})

export const spineRecordSchema = spineSchema.extend({
  projectId: id
})

// ─── collection tách riêng ───────────────────────────────────────

export const changeSchema = z.strictObject({
  projectId: id,
  seq: z.number().int().min(1),
  txn: id,
  op: z.string().min(1),
  path: z.string().min(1),
  before: z.unknown(),
  value: z.unknown(),
  reason: z.string().nullable(),
  at: isoDateTime,
  by: z.string().min(1),
  step_id: z.string().nullable()
})

export const usageSchema = z.strictObject({
  projectId: id,
  userId: id,
  step_id: id,
  call_kind: z.string().min(1),
  attempt: z.number().int().min(1),
  tokens_in: nonNegativeInt,
  tokens_out: nonNegativeInt,
  cost: z.number().min(0),
  state: z.enum(["reserved", "deducted", "refunded"]),
  expires_at: isoDateTime,
  logId: id.nullable()
})

export const baselineSnapshotSchema = z.strictObject({
  projectId: id,
  version: z.string().min(1),
  type: baselineTypeSchema,
  doc_version: docVersionSchema,
  at: isoDateTime,
  checked_at_version: z.number().int().min(1),
  waived_count: nonNegativeInt,
  snapshot: spineSchema
})

// ─── kiểm compile-time: zod ⇔ spine.types.ts ─────────────────────

type Equals<A, B> =
  (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false

// Nếu một dòng dưới báo lỗi: spine.types.ts và schema đã lệch nhau.
const typeChecks: [
  Equals<z.infer<typeof spineSchema>, T.Spine>,
  Equals<z.infer<typeof spineRecordSchema>, T.SpineRecord>,
  Equals<z.infer<typeof changeSchema>, T.Change>,
  Equals<z.infer<typeof usageSchema>, T.Usage>,
  Equals<z.infer<typeof baselineSnapshotSchema>, T.BaselineSnapshot>
] = [true, true, true, true, true]
void typeChecks

// ─── JSON Schema ─────────────────────────────────────────────────

export const SPINE_JSON_SCHEMA_ID = "urn:flintflow:schema:srs-spine"

/** JSON Schema (draft 2020-12) của Spine document, dùng cho fixture/skill. */
export const toJsonSchema = (): Record<string, unknown> => ({
  $id: SPINE_JSON_SCHEMA_ID,
  title: "FlintFlow SRS Spine",
  ...z.toJSONSchema(spineSchema, { target: "draft-2020-12" })
})

/** Nội dung file `assets/schema/srs-spine.schema.json` (test so khớp để bắt quên export). */
export const serializeJsonSchema = (): string => `${JSON.stringify(toJsonSchema(), null, 2)}\n`
