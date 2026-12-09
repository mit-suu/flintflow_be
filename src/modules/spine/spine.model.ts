/**
 * Mongoose model Spine — một document mỗi project.
 * Viết tay theo `spine.schema.ts`; mọi đổi field phải sửa cả hai nơi.
 *
 * Ghi vào collection này CHỈ qua `spine.repository.ts` (sau này là op engine T08).
 */

import mongoose, { Schema } from "mongoose"
import { CONSTRAINT_KINDS, NFR_CATEGORIES, REQUIREMENT_ORGANIZATIONS, REQUIREMENT_RISKS, REQUIREMENT_STABILITIES } from "./spine.schema.js"

const opts = { _id: false } as const
const nullableString = { type: String, default: null }
const nullableNumber = { type: Number, default: null }
const nullableDate = { type: Date, default: null }
const priority = { type: String, enum: ["must", "should", "could", "wont", null], default: null }

const releaseScopeSchema = new Schema(
  {
    in: { type: [String], default: [] },
    out: { type: [String], default: [] }
  },
  opts
)

// FLF-509: KPI theo mục tiêu; Spine cũ không có field
const goalKpiSchema = new Schema(
  {
    goal: { type: String, required: true },
    statement: { type: String, required: true },
    source: { type: String, enum: ["user", "ai"], required: true }
  },
  opts
)

// 29148: nhóm in cho tổ chức yêu cầu theo mode / stimulus
const orgGroupSchema = new Schema(
  {
    key: { type: String, required: true },
    label: { type: String, default: "" },
    function_ids: { type: [String], default: [] }
  },
  opts
)

const projectSchema = new Schema(
  {
    name: { type: String, default: "" },
    system_name: nullableString,
    vision: nullableString,
    goals: { type: [String], default: [] },
    goal_kpis: { type: [goalKpiSchema], default: undefined },
    // `type` là tên field thật, không phải khai báo kiểu của Mongoose
    type: nullableString,
    domain: nullableString,
    complexity: nullableString,
    // Mảng nền tảng (FLF-237); document cũ còn chuỗi — `spineSchema` chuẩn hoá khi đọc
    form_factor: { type: [String], default: [] },
    stakes: nullableString,
    working_mode: { type: String, enum: ["fast", "coaching", null], default: null },
    review_mode: { type: String, enum: ["strict", "balanced", "fast", "milestones"], default: "balanced" },
    skip_confirm_sections: { type: [String], default: [] },
    release_scope: { type: releaseScopeSchema, default: () => ({}) },
    // 29148: thiếu = Spine cũ
    limitations: { type: [String], default: undefined },
    req_organization: { type: String, enum: REQUIREMENT_ORGANIZATIONS, default: undefined },
    org_groups: { type: [orgGroupSchema], default: undefined }
  },
  opts
)

/** FLF-466 P08: lần báo credit chờ xác nhận (`progress.credit_ack_required`). */
const creditAckSchema = new Schema(
  {
    scope: { type: String, enum: ["after_brief", "screens_locked", "screens_added", "reference_documents"], required: true },
    credits: { type: Number, required: true, min: 0 },
    created_at: { type: String, required: true },
    screens: { type: [String], default: undefined },
    documents: { type: Number, default: undefined, min: 0 }
  },
  opts
)

const progressSchema = new Schema(
  {
    current_phase: nullableString,
    current_step: nullableString,
    screen_cursor: nullableString,
    screen_queue: { type: [String], default: [] },
    elicit_turns_this_phase: { type: Number, default: 0, min: 0 },
    // FLF-466 P08: báo credit chờ xác nhận + màn đã xác nhận (dự án cũ không có)
    credit_ack_required: { type: creditAckSchema, default: undefined },
    credit_acked_screens: { type: [String], default: undefined }
  },
  opts
)

const stepSchema = new Schema(
  {
    id: { type: String, required: true },
    status: {
      type: String,
      enum: ["pending", "in_progress", "accepted", "revision_requested", "skipped"],
      required: true
    },
    first_seq: nullableNumber,
    last_seq: nullableNumber,
    accepted_at: nullableDate
  },
  opts
)

const featureSchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, default: "" },
    order: { type: Number, required: true, min: 0 }
  },
  opts
)

const actorCharacteristicsSchema = new Schema(
  {
    expertise: { type: String },
    tech_proficiency: { type: String },
    frequency: { type: String },
    accessibility: { type: String }
  },
  opts
)

const actorSchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, default: "" },
    kind: { type: String, enum: ["human", "system", "time"], required: true },
    description: { type: String, default: "" },
    flows_in: { type: [String], default: undefined },
    flows_out: { type: [String], default: undefined },
    parent_id: { type: String, default: undefined },
    platforms: { type: [{ type: String, enum: ["web", "mobile"] }], default: undefined },
    // 29148: đặc điểm nhóm người dùng
    characteristics: { type: actorCharacteristicsSchema, default: undefined }
  },
  opts
)

const roleSchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, default: "" },
    actor_id: nullableString
  },
  opts
)

const activityNodeSchema = new Schema(
  {
    id: { type: String, required: true },
    kind: { type: String, enum: ["initial", "final", "action", "decision", "merge", "fork", "join"], required: true },
    name: { type: String },
    lane: { type: String }
  },
  opts
)

const activityFlowSchema = new Schema(
  {
    from: { type: String, required: true },
    to: { type: String, required: true },
    guard: { type: String }
  },
  opts
)

const useCaseSchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, default: "" },
    actor_ids: { type: [String], default: [] },
    function_ids: { type: [String], default: [] },
    description: { type: String, default: "" },
    includes: { type: [String], default: [] },
    extends: { type: [String], default: [] },
    activity_nodes: { type: [activityNodeSchema], default: undefined },
    activity_flows: { type: [activityFlowSchema], default: undefined }
  },
  opts
)

const flowEdgeSchema = new Schema(
  {
    to: { type: String, required: true },
    // Không default: thiếu = không có trigger / guard (dữ liệu cũ chỉ là chuỗi id màn đích — `legacy-flow.ts`)
    trigger: { type: String },
    guard: { type: String }
  },
  opts
)

const screenSchema = new Schema(
  {
    id: { type: String, required: true },
    feature_id: { type: String, required: true },
    name: { type: String, default: "" },
    description: { type: String, default: "" },
    flow_to: { type: [flowEdgeSchema], default: [] },
    is_popup: { type: Boolean, default: false },
    tabs: { type: [String], default: [] },
    primary_function_id: nullableString,
    queue_order: nullableNumber,
    detail_status: {
      type: String,
      enum: ["pending", "in_progress", "signed_off", "placeholder"],
      default: "pending"
    }
  },
  opts
)

const permissionSchema = new Schema(
  {
    id: { type: String, required: true },
    screen_id: { type: String, required: true },
    role_id: { type: String, required: true },
    action: { type: String, required: true }
  },
  opts
)

const entityAttributeSchema = new Schema(
  {
    name: { type: String, required: true },
    kind: { type: String, enum: ["key", "reference", "plain"], required: true },
    required: { type: Boolean, required: true },
    description: { type: String }
  },
  opts
)

const entityStateSchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    initial: { type: Boolean, default: undefined },
    final: { type: Boolean, default: undefined }
  },
  opts
)

const entityTransitionSchema = new Schema(
  {
    from: { type: String, required: true },
    to: { type: String, required: true },
    event: { type: String, required: true },
    guard: { type: String },
    action: { type: String },
    business_rule_ids: { type: [String], default: undefined }
  },
  opts
)

const entitySchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, default: "" },
    description: { type: String, default: "" },
    relations: { type: [String], default: [] },
    relation_verbs: { type: Schema.Types.Mixed, default: undefined },
    relation_cardinality: { type: Schema.Types.Mixed, default: undefined },
    relation_optional: { type: [String], default: undefined },
    root: { type: Boolean, default: undefined },
    attributes: { type: [entityAttributeSchema], default: undefined },
    feature_ids: { type: [String], default: undefined },
    states: { type: [entityStateSchema], default: undefined },
    transitions: { type: [entityTransitionSchema], default: undefined }
  },
  opts
)

const validationSchema = new Schema(
  {
    id: { type: String, required: true },
    kind: { type: String, enum: ["business", "format", "required"], required: true },
    statement: { type: String, default: "" }
  },
  opts
)

const functionInteractionSchema = new Schema(
  {
    from: { type: String, required: true },
    to: { type: String, required: true },
    message: { type: String, required: true },
    kind: { type: String, enum: ["request", "response"], required: true },
    flow: { type: String, enum: ["normal", "abnormal"], required: true },
    guard: { type: String }
  },
  opts
)

// 29148 §5.2.7: câu yêu cầu của chức năng
const requirementStatementSchema = new Schema(
  {
    id: { type: String, required: true },
    condition: { type: String },
    text: { type: String, default: "" },
    constraint: { type: String },
    rationale: { type: String },
    source_ref: { type: String, default: undefined }
  },
  opts
)

const functionSchema = new Schema(
  {
    id: { type: String, required: true },
    screen_id: nullableString,
    feature_id: { type: String, required: true },
    order: { type: Number, required: true, min: 0 },
    name: { type: String, default: "" },
    trigger: { type: String, default: "" },
    description: { type: String, default: "" },
    normal: { type: [String], default: [] },
    abnormal: { type: [String], default: [] },
    validations: { type: [validationSchema], default: [] },
    business_rule_ids: { type: [String], default: [] },
    priority,
    interactions: { type: [functionInteractionSchema], default: undefined },
    // FLF-418: sơ đồ tuần tự mức thành phần — cùng hình dạng message
    component_interactions: { type: [functionInteractionSchema], default: undefined },
    // FLF-365: bản phát hành (phân bổ yêu cầu) — thiếu = chưa phân bổ
    release: { type: String, default: undefined },
    source_ref: { type: String, default: undefined },
    // 29148: câu yêu cầu tách riêng; lý do / rủi ro / độ ổn định (§5.2.8)
    statements: { type: [requirementStatementSchema], default: undefined },
    rationale: { type: String, default: undefined },
    risk: { type: String, enum: REQUIREMENT_RISKS, default: undefined },
    stability: { type: String, enum: REQUIREMENT_STABILITIES, default: undefined }
  },
  opts
)

const nfrSchema = new Schema(
  {
    id: { type: String, required: true },
    category: {
      type: String,
      enum: NFR_CATEGORIES,
      required: true
    },
    statement: { type: String, default: "" },
    kind: { type: String, enum: ["quantitative", "descriptive"], required: true },
    metric: { type: String },
    threshold: { type: String },
    priority,
    release: { type: String, default: undefined },
    source_ref: { type: String, default: undefined },
    rationale: { type: String, default: undefined },
    risk: { type: String, enum: REQUIREMENT_RISKS, default: undefined },
    stability: { type: String, enum: REQUIREMENT_STABILITIES, default: undefined }
  },
  opts
)

const businessRuleSchema = new Schema(
  {
    id: { type: String, required: true },
    tier: { type: String, enum: ["high", "detail"], required: true },
    statement: { type: String, default: "" },
    source_validation_ids: { type: [String], default: [] },
    source_ref: { type: String, default: undefined }
  },
  opts
)

const commonRequirementSchema = new Schema(
  {
    id: { type: String, required: true },
    category: { type: String, default: "" },
    statement: { type: String, default: "" }
  },
  opts
)

const messageSchema = new Schema(
  {
    id: { type: String, required: true },
    code: { type: String, default: "" },
    text: { type: String, default: "" },
    function_ids: { type: [String], default: [] },
    // P07: loại / ngữ cảnh thông báo — tuỳ chọn, Spine cũ không có
    type: { type: String, enum: ["error", "warning", "info", "success", "confirm", null], default: undefined },
    context: { type: String, default: undefined }
  },
  opts
)

const otherRequirementSchema = new Schema(
  {
    id: { type: String, required: true },
    kind: {
      type: String,
      enum: ["risk", "assumption", "open_question", "technical_risk"],
      required: true
    },
    statement: { type: String, default: "" },
    statement_vi: { type: String },
    /** FLF-449: câu nguyên văn làm nảy ra mục (chỗ thiếu của Brief); không in vào SRS. */
    source_quote: { type: String }
  },
  opts
)

const glossaryTermSchema = new Schema(
  {
    id: { type: String, required: true },
    term: { type: String, default: "" },
    term_native: { type: String },
    definition: { type: String, default: "" }
  },
  opts
)

// FLF-365: mẫu IEEE 29148 — tài liệu tham khảo, ma trận kiểm chứng (chỉ Mode 1 render)
const referenceSchema = new Schema(
  {
    id: { type: String, required: true },
    title: { type: String, default: "" },
    owner: { type: String },
    version: { type: String },
    date: { type: String },
    location: { type: String },
    kind: { type: String, enum: ["normative", "informative"], default: "informative" }
  },
  opts
)

const deploymentNodeSchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true },
    kind: { type: String, enum: ["device", "execution_environment", "node"], required: true },
    parent_id: nullableString,
    artifacts: { type: [String], default: [] },
    components: { type: [String], default: [] },
    description: { type: String }
  },
  opts
)

const deploymentLinkSchema = new Schema(
  {
    from: { type: String, required: true },
    to: { type: String, required: true },
    protocol: { type: String }
  },
  opts
)

// 29148: ràng buộc thiết kế / chuẩn / pháp lý / phần cứng / giao diện
const constraintSchema = new Schema(
  {
    id: { type: String, required: true },
    kind: { type: String, enum: CONSTRAINT_KINDS, required: true },
    statement: { type: String, default: "" },
    source_ref: { type: String, default: undefined }
  },
  opts
)

const verificationSchema = new Schema(
  {
    id: { type: String, required: true },
    requirement_id: { type: String, required: true },
    method: { type: String, enum: ["test", "analysis", "inspection", "demonstration", "other"], default: "test" },
    artifact: { type: String },
    status: { type: String },
    evidence: { type: String }
  },
  opts
)

const addendumSchema = new Schema(
  {
    id: { type: String, required: true },
    topic: { type: String, default: "" },
    content: { type: String, default: "" },
    content_en: { type: String, default: "" },
    target_section: { type: String, required: true },
    captured_at: { type: Date, required: true }
  },
  opts
)

const customBlockSchema = new Schema(
  {
    kind: { type: String, enum: ["paragraph", "list_item", "table", "image"], required: true },
    text: { type: String, default: "" },
    rows: { type: [[String]], default: null },
    image_ref: { type: String, default: null },
    // Sơ đồ gốc của người dùng (mode 1 v3 §4.13); ảnh thường không có field này
    diagram: {
      type: new Schema(
        {
          kind: { type: String, enum: ["context", "usecase", "screen_flow", "erd", "sequence", "activity", "deployment"], required: true },
          owner_id: { type: String, default: undefined },
          source_hash: { type: String, required: true },
          // FLF-511 (§4.13a): phần tử hình thể hiện, vai trò và chú thích nguyên văn — thiếu ở đây thì Mongoose bỏ khi lưu
          members: { type: [String], default: undefined },
          role: { type: String, enum: ["usecase", "actor_hierarchy"], default: undefined },
          caption: { type: String, default: undefined }
        },
        opts
      ),
      default: undefined
    }
  },
  opts
)

const customSectionSchema = new Schema(
  {
    id: { type: String, required: true },
    heading: { type: String, default: "" },
    level: { type: Number, required: true, min: 1, max: 9 },
    blocks: { type: [customBlockSchema], default: [] },
    source: { type: String, enum: ["import", "manual"], required: true }
  },
  opts
)

const diagramSchema = new Schema(
  {
    id: { type: String, required: true },
    kind: {
      type: String,
      enum: ["context", "usecase", "screen_flow", "erd", "class", "state_machine", "sequence", "activity", "deployment", "screen_layout"],
      required: true
    },
    format: { type: String, enum: ["puml", "svg"], default: "puml" },
    source: { type: String, default: "" },
    // legacy, chỉ để đọc doc chưa migrate (migrate-diagram-source). KHÔNG default: default sẽ ghi lại key `puml`.
    puml: { type: String },
    section: { type: String, required: true },
    owner_kind: nullableString,
    owner_id: nullableString,
    render_status: { type: String, enum: ["ok", "error"], required: true },
    error: { type: String },
    source_hash: { type: String, default: "" },
    rendered_at: nullableDate
  },
  opts
)

const assumptionSchema = new Schema(
  {
    id: { type: String, required: true },
    path: { type: String, required: true },
    statement: { type: String, default: "" },
    statement_vi: { type: String },
    rationale: { type: String, default: "" },
    rationale_vi: { type: String },
    origin_step_id: { type: String, required: true },
    status: {
      type: String,
      enum: ["unconfirmed", "confirmed", "rejected"],
      default: "unconfirmed"
    },
    confirmed_at: nullableDate
  },
  opts
)

const flagSchema = new Schema(
  {
    id: { type: String, required: true },
    level: { type: String, enum: ["red", "yellow"], required: true },
    rule_id: { type: String, required: true },
    section_id: { type: String, required: true },
    target_id: nullableString,
    lens: { type: String, default: undefined },
    quotes: { type: [String], default: undefined },
    message: { type: String, default: "" },
    remediation_step: { type: String, required: true },
    opened_at_version: { type: Number, required: true, min: 1 },
    resolved_at: nullableDate,
    waived_by_user: { type: Boolean, default: false },
    waive_reason: { ...nullableString, minlength: 20 },
    waived_at_version: nullableNumber,
    // FLF-329: giữ nguyên + lý do (cờ vẫn mở)
    kept_reason: { ...nullableString, minlength: 20 },
    kept_by: nullableString,
    kept_at: nullableDate
  },
  opts
)

const sectionStateSchema = new Schema(
  {
    id: { type: String, required: true },
    asset_version: { type: String, default: "" }
  },
  opts
)

/** Sổ quyết định đã chốt (FLF-208 · R4) — xem `Decision` ở spine.types.ts. */
const decisionSchema = new Schema(
  {
    id: { type: String, required: true },
    topic_key: { type: String, required: true },
    question: { type: String, default: "" },
    answer: { type: String, default: "" },
    step_id: { type: String, required: true },
    at: { type: String, required: true },
    superseded_by: { type: String, default: null }
  },
  opts
)

const baselineEntrySchema = new Schema(
  {
    id: { type: String, required: true },
    version: { type: String, required: true },
    type: { type: String, enum: ["generated", "imported", "release"], default: "generated" },
    doc_version: { type: String, default: null },
    at: { type: Date, required: true },
    snapshot_ref: { type: String, required: true },
    checked_at_version: { type: Number, required: true, min: 1 },
    waived_count: { type: Number, default: 0, min: 0 }
  },
  opts
)

/** Lượt nộp baseline chờ Lead quyết / vừa bị từ chối (FLF-275). Một object hoặc `null`. */
const baselineSubmissionSchema = new Schema(
  {
    status: { type: String, enum: ["pending", "rejected"], required: true },
    submitted_by: { type: String, required: true },
    submitted_at: { type: Date, required: true },
    spine_version: { type: Number, required: true, min: 1 },
    decided_by: { type: String, default: null },
    decided_at: { type: Date, default: null },
    reason: { type: String, default: null },
    rejection_comment_ids: { type: [String], default: [] }
  },
  opts
)

const spineSchema = new Schema(
  {
    projectId: { type: Schema.Types.ObjectId, ref: "Project", required: true },

    project: { type: projectSchema, default: () => ({}) },
    progress: { type: progressSchema, default: () => ({}) },
    steps: { type: [stepSchema], default: [] },

    features: { type: [featureSchema], default: [] },
    actors: { type: [actorSchema], default: [] },
    roles: { type: [roleSchema], default: [] },
    use_cases: { type: [useCaseSchema], default: [] },
    screens: { type: [screenSchema], default: [] },
    permissions: { type: [permissionSchema], default: [] },
    entities: { type: [entitySchema], default: [] },
    functions: { type: [functionSchema], default: [] },
    nfrs: { type: [nfrSchema], default: [] },
    business_rules: { type: [businessRuleSchema], default: [] },
    common_requirements: { type: [commonRequirementSchema], default: [] },
    messages: { type: [messageSchema], default: [] },
    other_requirements: { type: [otherRequirementSchema], default: [] },
    glossary: { type: [glossaryTermSchema], default: [] },
    references: { type: [referenceSchema], default: [] },
    verifications: { type: [verificationSchema], default: [] },
    constraints: { type: [constraintSchema], default: [] },
    deployment_nodes: { type: [deploymentNodeSchema], default: [] },
    deployment_links: { type: [deploymentLinkSchema], default: [] },
    addendum: { type: [addendumSchema], default: [] },
    custom_sections: { type: [customSectionSchema], default: [] },

    diagrams: { type: [diagramSchema], default: [] },
    assumptions: { type: [assumptionSchema], default: [] },
    decisions: { type: [decisionSchema], default: [] },
    flags: { type: [flagSchema], default: [] },
    sections: { type: [sectionStateSchema], default: [] },
    baselines: { type: [baselineEntrySchema], default: [] },
    baseline_submission: { type: baselineSubmissionSchema, default: null },

    spine_version: { type: Number, default: 1, min: 1 }
  },
  { timestamps: true, strict: true, minimize: false }
)

spineSchema.index({ projectId: 1 }, { unique: true })

export const Spine = mongoose.model("Spine", spineSchema)
