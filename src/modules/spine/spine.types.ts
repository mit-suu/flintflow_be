/**
 * spine.types.ts
 * ─────────────────────────────────────────────────────────────────
 * Kiểu dữ liệu Spine — chép từ context/srs-spine.md §2.
 *
 * Tên field giữ snake_case y như tài liệu để path selector (T08) khớp 1-1
 * với tài liệu: `actors[id=A03].name`, `permissions[screen_id=S3,...]`.
 *
 * Quy ước:
 * - Thời điểm là chuỗi ISO 8601 (dạng wire/JSON). Mongo lưu Date; repository
 *   chuyển về chuỗi khi đọc.
 * - `?` trong tài liệu ⇒ optional. `| null` trong tài liệu ⇒ nullable.
 * - Giá trị chưa có trước khi step ghi (vision, accepted_at…) ⇒ nullable.
 * - Không có trường suy diễn: `sections[].status` và % tiến độ là hàm tính (T09).
 *
 * Mọi thay đổi ở đây phải đồng bộ `spine.schema.ts` — file đó có kiểm tra
 * compile-time bắt hai bên lệch nhau.
 */

import type { ScreenPlatform } from "../../shared/diagram/screen-theme.js"

/** Chuỗi ISO 8601, ví dụ "2026-09-14T08:00:00.000Z". */
export type IsoDateTime = string

// ─── project / progress / steps ──────────────────────────────────

export type WorkingMode = "fast" | "coaching"

/**
 * Mức duyệt (02-reduce-stops-plan R5; FLF-337 business-flow §1.2): `strict` mọi bước · `fast` cuối giai đoạn · `milestones`
 * chỉ ở mốc chốt (cổng cứng — `quiet-step.ts` `HARD_GATE_STEPS`). `balanced` là giá trị cũ, đọc như `fast` (FLF-220).
 * Không bao giờ do độ tự tin của AI quyết định.
 */
export type ReviewMode = "strict" | "balanced" | "fast" | "milestones"

export interface ReleaseScope {
  in: string[]
  out: string[]
}

/** Một KPI của một mục tiêu: `source` = người dùng nói ra hay AI đề xuất (người dùng đã Chấp nhận qua giả định / cổng). */
export interface GoalKpi {
  goal: string
  statement: string
  source: "user" | "ai"
}

export interface SpineProject {
  name: string
  /**
   * FLF-177 — tên hệ thống (tiếng Anh) in trên sơ đồ và tài liệu, tách khỏi tên project làm việc.
   * `null` ⇒ dùng tên project (Spine trước FLF-177 không có field này).
   */
  system_name: string | null
  vision: string | null
  goals: string[]
  /**
   * FLF-509 (BF nguyên tắc 10): chỉ số đo được của từng mục tiêu, tiếng Anh như `goals`. `goal` = đúng chữ một phần tử của
   * `goals` (S-1.1 dựng lại cả hai trong cùng lô). Thiếu (Spine cũ, dự án import) = chưa có KPI nào.
   */
  goal_kpis?: GoalKpi[]
  type: string | null
  domain: string | null
  complexity: string | null
  /** Các nền tảng, phần tử đầu là chính; `[]` = chưa chốt (FLF-237). */
  form_factor: string[]
  stakes: string | null
  working_mode: WorkingMode | null
  /** Cách duyệt (R5, FLF-337): `strict` | `balanced` | `fast` | `milestones`. */
  review_mode: ReviewMode
  /**
   * FLF-337 "Chấp nhận, không hỏi lại phần này": section id (`fixed:5`, `custom:…`). Bước / bản sửa chỉ chạm các section này
   * tự qua ở mọi mức duyệt (vẫn dừng khi có cờ đỏ mới, xoá nội dung). Bật lại trong cài đặt dự án. Spine cũ ⇒ `[]`.
   */
  skip_confirm_sections: string[]
  release_scope: ReleaseScope
  /** ISO/IEC/IEEE 29148: giới hạn của sản phẩm (ngoài `release_scope`). Thiếu ⇒ `[]`. */
  limitations?: string[]
  /** 29148: cách tổ chức yêu cầu chức năng khi in mục 3 (thiếu ⇒ `feature`). */
  req_organization?: RequirementOrganization
  /** 29148: nhóm in cho tổ chức theo `mode` / `stimulus`; không đụng `Function.feature_id`. */
  org_groups?: OrgGroup[]
}

/** 29148: các cách tổ chức yêu cầu chức năng. */
export type RequirementOrganization = "feature" | "user_class" | "mode" | "stimulus"

/** Nhóm in của yêu cầu (chế độ vận hành / kích thích). `function_ids` khoá tới `functions[].id`. */
export interface OrgGroup {
  key: string
  label: string
  function_ids: string[]
}

/** Phạm vi báo credit cần user xác nhận trước khi chạy tiếp (FLF-466 P08, business-flow §2 "Báo trước khi chạy hàng loạt"). */
export type CreditAckScope = "after_brief" | "screens_locked" | "screens_added" | "reference_documents"

/** Thông báo credit đang chờ xác nhận — server chặn step thuộc phạm vi tới khi `POST /run-estimate/ack`. */
export interface CreditAckRequired {
  scope: CreditAckScope
  /** Credit đã báo (chính xác phần step cố định / phần màn; `after_brief` không gồm phần ước tính màn). */
  credits: number
  created_at: string
  /** Màn thuộc lần báo (`screens_locked`, `screens_added`). */
  screens?: string[]
  /** FLF-458: `reference_documents` — số tài liệu tham khảo chờ đọc đã báo. */
  documents?: number
}

export interface Progress {
  current_phase: string | null
  current_step: string | null
  screen_cursor: string | null
  screen_queue: string[]
  elicit_turns_this_phase: number
  /** FLF-466 P08: có ⇒ step thuộc phạm vi bị chặn 409 `CREDIT_ACK_REQUIRED` tới khi user xác nhận. Dự án cũ không có field. */
  credit_ack_required?: CreditAckRequired | null
  /** FLF-466 P08: màn đã được báo + xác nhận credit; màn mới ngoài danh sách (sau S-4.1) ⇒ báo lại `screens_added`. Thiếu ⇒ dự án cũ, không bắt. */
  credit_acked_screens?: string[]
}

/** `skipped` (FLF-182): step không áp dụng cho template của project mode 1 — bị ẩn, không tính tiến độ. */
export type StepStatus = "pending" | "in_progress" | "accepted" | "revision_requested" | "skipped"

export interface StepState {
  /** Step id theo registry, có thể kèm `@<screen_id>` cho vòng S-5. */
  id: string
  status: StepStatus
  first_seq: number | null
  last_seq: number | null
  accepted_at: IsoDateTime | null
}

// ─── thực thể nghiệp vụ ──────────────────────────────────────────

export interface Feature {
  id: string
  name: string
  order: number
}

export type ActorKind = "human" | "system" | "time"

export interface Actor {
  id: string
  name: string
  kind: ActorKind
  description: string
  /** Nhãn luồng dữ liệu actor gửi VÀO hệ thống, vẽ lên cạnh §1 context diagram (tiếng Anh). */
  flows_in?: string[]
  /** Nhãn luồng dữ liệu hệ thống gửi RA actor (tiếng Anh). */
  flows_out?: string[]
  /**
   * Actor tổng quát mà actor này là một dạng chuyên biệt (UML generalization `Customer --|> User`).
   * Chỉ actor người ↔ actor người. Use case dùng chung đặt ở actor cha; actor con thừa kế.
   */
  parent_id?: string | null
  /**
   * FLF-493: nền tảng actor người dùng hệ thống (`web` = máy tính / máy tính bảng, `mobile` = app điện thoại), tập con của
   * nền tảng dự án. Chỉ có nghĩa với `kind = human`; vắng ⇒ chưa biết (mockup vẽ theo theme dự án).
   */
  platforms?: ScreenPlatform[]
  /** 29148: đặc điểm nhóm người dùng (trình độ, mức dùng công nghệ, tần suất, nhu cầu tiếp cận). Thiếu = chưa ghi. */
  characteristics?: ActorCharacteristics
}

export interface ActorCharacteristics {
  expertise?: string
  tech_proficiency?: string
  frequency?: string
  accessibility?: string
}

export interface Role {
  id: string
  name: string
  actor_id: string | null
}

export interface UseCase {
  id: string
  name: string
  actor_ids: string[]
  function_ids: string[]
  description: string
  includes: string[]
  extends: string[]
  /** FLF-390: luồng xử lý của use case (sơ đồ activity) — nút và control flow. Thiếu ⇒ `[]`, không có hình. */
  activity_nodes?: ActivityNode[]
  activity_flows?: ActivityFlow[]
}

export type ScreenDetailStatus = "pending" | "in_progress" | "signed_off" | "placeholder"

/** Cạnh Screens Flow: `to` = màn đích; `trigger` = hành động người dùng làm; `guard` = điều kiện rẽ nhánh (khác nhau giữa các cạnh cùng màn nguồn). */
export interface FlowEdge {
  to: string
  trigger?: string
  guard?: string
}

export interface Screen {
  id: string
  feature_id: string
  name: string
  description: string
  flow_to: FlowEdge[]
  is_popup: boolean
  tabs: string[]
  primary_function_id: string | null
  queue_order: number | null
  detail_status: ScreenDetailStatus
}

export interface Permission {
  id: string
  screen_id: string
  role_id: string
  action: string
}

/** `key` = định danh (`{id}`), `reference` = tham chiếu tới entity khác (`{ref}`), `plain` = còn lại. Mức domain: không có kiểu dữ liệu. */
export type EntityAttributeKind = "key" | "reference" | "plain"

export interface EntityAttribute {
  /** Khoá của phần tử trong `attributes[]` (path `attributes[name=…]`), duy nhất trong một entity. */
  name: string
  kind: EntityAttributeKind
  /** Bắt buộc có giá trị; `false` ⇒ bản số `[0..1]` trên hình. */
  required: boolean
  description?: string
}

/** Một trạng thái trong vòng đời của entity. `id` duy nhất trên toàn Spine (như `validations`), `name` là tính từ / phân từ (Pending, Approved). */
export interface EntityState {
  id: string
  name: string
  /** Trạng thái đầu tiên của vòng đời — đúng một khi entity có trạng thái; hình có chấm đặc nối vào. */
  initial?: boolean
  /** Trạng thái kết thúc — hình có vòng tròn đồng tâm (bullseye) nối ra; không có transition đi ra. */
  final?: boolean
}

/** Chuyển trạng thái `event [guard] / action`. Khoá phần tử = `from` + `to` + `event` (path `transitions[from=…,to=…,event=…]`). */
export interface EntityTransition {
  /** Id `states[]` của cùng entity. */
  from: string
  /** Id `states[]` của cùng entity; `to = from` ⇒ chuyển nội bộ (hiện trong state). */
  to: string
  /** Sự kiện kích hoạt; không chứa `,` `[` `]` (khoá selector). */
  event: string
  guard?: string
  action?: string
  /** Business rule quy định chuyển trạng thái này. */
  business_rule_ids?: string[]
}

export interface Entity {
  id: string
  name: string
  description: string
  /** Khoá tới `entities[].id` (reference_fields §4.1). */
  relations: string[]
  /** Động từ của từng quan hệ, khoá là id trong `relations` (vd `{ E02: "contains" }`). Thiếu ⇒ `has`. */
  relation_verbs?: Record<string, string>
  /** Bản số phía con của từng quan hệ (`"1"` = một–một). Thiếu ⇒ `"N"`. */
  relation_cardinality?: Record<string, "1" | "N">
  /** Id con có liên kết TUỲ CHỌN tới cha này (con tồn tại được khi không có nó). */
  relation_optional?: string[]
  /** Dữ liệu chủ tồn tại độc lập — được phép không có cha. */
  root?: boolean
  /** Thuộc tính mức domain (không kiểu kỹ thuật). Thiếu ⇒ `[]`. */
  attributes?: EntityAttribute[]
  /** Feature dùng entity này — mỗi feature một class diagram. Khoá tới `features[].id`. Thiếu ⇒ `[]`. */
  feature_ids?: string[]
  /** Vòng đời của entity (state machine diagram). Entity không có vòng đời ⇒ `[]` và không có hình. Thiếu ⇒ `[]`. */
  states?: EntityState[]
  transitions?: EntityTransition[]
}

/** MoSCoW, gán ở S-9.4. `null` trước khi gán. */
export type Priority = "must" | "should" | "could" | "wont"

export type ValidationKind = "business" | "format" | "required"

export interface Validation {
  id: string
  kind: ValidationKind
  statement: string
}

/**
 * Tên `Function` theo tài liệu. Khi import ở module khác nên dùng alias
 * `SpineFunction` để không che kiểu global `Function`.
 */
/** Message của sơ đồ tuần tự hệ thống: `from` / `to` là id actor hoặc `system`, đúng một đầu là `system`. */
export interface FunctionInteraction {
  from: string
  to: string
  /** Không chứa `,` `[` `]` (khoá selector). */
  message: string
  /** `request`: lời gọi / tín hiệu; `response`: trả lời (nét đứt). */
  kind: "request" | "response"
  /** `abnormal` ⇒ nằm trong `alt` và bắt buộc có `guard`; `normal` có `guard` ⇒ `opt`. */
  flow: "normal" | "abnormal"
  guard?: string
}

/**
 * FLF-418: message của sơ đồ tuần tự mức thành phần. `from` / `to` là id actor, id màn (boundary), id entity hoặc
 * `control` (mỗi function một control, tên tính khi vẽ). Luật kind / flow / guard như `FunctionInteraction`.
 */
export type ComponentInteraction = FunctionInteraction

/**
 * Loại nút của sơ đồ activity (UML 2.5): `initial` (chấm đặc), `final` (activity final), `action` (hộp bo góc),
 * `decision` / `merge` (hình thoi), `fork` / `join` (thanh đặc).
 */
export type ActivityNodeKind = "initial" | "final" | "action" | "decision" | "merge" | "fork" | "join"

/** Một nút trong luồng xử lý (activity) của use case. `id` duy nhất trên toàn Spine (`<use case id>-AN<n>`). */
export interface ActivityNode {
  id: string
  kind: ActivityNodeKind
  /** Chữ trong nút: việc làm của `action` (cụm động từ), câu hỏi của `decision`. Nút khác bỏ trống. */
  name?: string
  /** Làn (swimlane): id actor hoặc `system`. Thiếu / null ⇒ không có làn. */
  lane?: string | null
}

/** Control flow giữa hai nút của cùng use case. Khoá phần tử = `from` + `to` (path `activity_flows[from=…,to=…]`). */
export interface ActivityFlow {
  /** Id `activity_nodes[]` của cùng use case. */
  from: string
  to: string
  /** Điều kiện của nhánh (ra từ `decision`), không có ngoặc vuông. */
  guard?: string
}

export interface Function {
  id: string
  screen_id: string | null
  feature_id: string
  order: number
  name: string
  trigger: string
  description: string
  normal: string[]
  abnormal: string[]
  validations: Validation[]
  business_rule_ids: string[]
  priority: Priority | null
  /** Message actor ↔ system theo thứ tự thời gian (sơ đồ tuần tự). Thiếu ⇒ `[]`. */
  interactions?: FunctionInteraction[]
  /** FLF-418: message actor / màn / control / entity theo thứ tự thời gian (sơ đồ tuần tự mức thành phần). Thiếu ⇒ không có. */
  component_interactions?: ComponentInteraction[]
  /** FLF-365: bản phát hành của yêu cầu (phân bổ yêu cầu, "1.0"; "deferred" = hoãn). Thiếu = chưa phân bổ. */
  release?: string | null
  /** Nguồn của yêu cầu do AI soạn (tài liệu, đoạn hoặc người yêu cầu). Thiếu = chưa ghi nguồn. */
  source_ref?: string | null
  /** 29148: các câu yêu cầu (shall) tách riêng của chức năng. Thiếu ⇒ `[]`. */
  statements?: RequirementStatement[]
  /** 29148 §5.2.8: lý do của yêu cầu, rủi ro, độ ổn định. */
  rationale?: string | null
  risk?: RequirementRisk | null
  stability?: RequirementStability | null
}
export type SpineFunction = Function

export type RequirementRisk = "low" | "medium" | "high"
export type RequirementStability = "stable" | "volatile"

/**
 * 29148 §5.2.7: một câu yêu cầu của chức năng. `id` duy nhất trên toàn Spine (`<function id>-S<n>`); `text` là câu đầy đủ,
 * `condition` là điều kiện kích hoạt, `constraint` là ràng buộc đo được.
 */
export interface RequirementStatement {
  id: string
  condition?: string
  text: string
  constraint?: string
  rationale?: string
  source_ref?: string | null
}

export type ConstraintKind = "design" | "standard" | "regulatory" | "hardware" | "interface"

/** 29148: ràng buộc thiết kế / chuẩn / pháp lý / phần cứng / giao diện. `id` = `CON-01`… */
export interface Constraint {
  id: string
  kind: ConstraintKind
  statement: string
  source_ref?: string | null
}

export type NfrCategory =
  | "interface"
  | "usability"
  | "reliability"
  | "performance"
  | "security"
  | "availability"
  | "maintainability"
  | "portability"
  | "other"
export type NfrKind = "quantitative" | "descriptive"

export interface Nfr {
  id: string
  category: NfrCategory
  statement: string
  kind: NfrKind
  metric?: string
  threshold?: string
  priority: Priority | null
  /** FLF-365: như `Function.release`. */
  release?: string | null
  source_ref?: string | null
  /** 29148 §5.2.8: lý do của yêu cầu, rủi ro, độ ổn định. */
  rationale?: string | null
  risk?: RequirementRisk | null
  stability?: RequirementStability | null
}

export type BusinessRuleTier = "high" | "detail"

export interface BusinessRule {
  id: string
  tier: BusinessRuleTier
  statement: string
  source_validation_ids: string[]
  source_ref?: string | null
}

export interface CommonRequirement {
  id: string
  category: string
  statement: string
}

export type MessageType = "error" | "warning" | "info" | "success" | "confirm"

export interface Message {
  id: string
  code: string
  text: string
  function_ids: string[]
  /** P07: loại thông báo; Spine cũ không có. */
  type?: MessageType | null
  /** P07: lúc nào thông báo hiện; Spine cũ không có. */
  context?: string | null
}

export type OtherRequirementKind = "risk" | "assumption" | "open_question" | "technical_risk"

export interface OtherRequirement {
  id: string
  kind: OtherRequirementKind
  statement: string
  /** Câu bằng ngôn ngữ user (FLF-237); dữ liệu cũ không có. */
  statement_vi?: string | null
  /** FLF-449: câu nguyên văn trong Brief / tài liệu làm nảy ra mục này (chỗ thiếu của Brief). Không in vào SRS; dữ liệu cũ không có. */
  source_quote?: string | null
}

export interface GlossaryTerm {
  id: string
  term: string
  term_native?: string
  definition: string
}

/** FLF-365: tài liệu tham khảo (IEEE 29148 §References) — chỉ Mode 1 render (`slot:references`). */
export interface Reference {
  /** `REF-01`… */
  id: string
  title: string
  owner?: string
  version?: string
  date?: string
  /** Mã / URL / nơi lưu. */
  location?: string
  kind: "normative" | "informative"
}

export type VerificationMethod = "test" | "analysis" | "inspection" | "demonstration" | "other"

/**
 * FLF-390: nút của sơ đồ triển khai (UML 2.5 Deployment, §4.1 External Interfaces): phần cứng / máy chủ (`device`),
 * môi trường thực thi (`execution_environment`: hệ điều hành, runtime, container, DBMS) hoặc nút chung (`node`).
 * `parent_id` = nút chứa nó (môi trường thực thi nằm trong thiết bị). Artifact (file / gói triển khai) và component
 * (module phần mềm) chạy trên nút là chữ, không phải phần tử riêng.
 */
export interface DeploymentNode {
  id: string
  name: string
  kind: "device" | "execution_environment" | "node"
  parent_id: string | null
  /** Artifact triển khai lên nút (`api.jar`, `web-bundle`). */
  artifacts: string[]
  /** Component phần mềm chạy trên nút (`Web Application`). */
  components: string[]
  description?: string
}

/** Đường truyền thông giữa hai nút (communication path). Khoá phần tử = `from` + `to`. */
export interface DeploymentLink {
  from: string
  to: string
  /** Giao thức / kênh ghi trên đường (`HTTPS`, `JDBC`). */
  protocol?: string
}

/** FLF-365: cách kiểm chứng một yêu cầu (IEEE 29148 §Verification) — chỉ Mode 1 render (`slot:verification`). */
export interface Verification {
  /** `VER-01`… */
  id: string
  /** Id phần tử yêu cầu: function / NFR / business rule / use case. */
  requirement_id: string
  method: VerificationMethod
  /** Ca kiểm thử / tài liệu kiểm (`TC-F-01`). */
  artifact?: string
  status?: string
  evidence?: string
}

/** Khối nội dung nguyên văn của một mục riêng (FLF-182). Chỉ field hợp với `kind` mang giá trị, còn lại `null`. */
export interface CustomBlock {
  kind: "paragraph" | "list_item" | "table" | "image"
  text: string
  /** Chỉ với `table`: text từng ô theo hàng. */
  rows: string[][] | null
  /** Chỉ với `image`: tham chiếu file ảnh đã lưu. */
  image_ref: string | null
  /**
   * Chỉ với `image` là **sơ đồ gốc của người dùng** mà I-4 đọc được (mode 1 v3 §4.13): hình giữ nguyên trong tài liệu,
   * PlantUML cùng loại không in ra. `source_hash` = hash dữ liệu hình thể hiện lúc import (`computeSourceHash`) —
   * lệch ⇒ cờ vàng `original_diagram_stale`, CR chạm dữ liệu đó thì đề xuất vẽ lại (bỏ ảnh gốc). Không có ⇒ ảnh thường.
   */
  diagram?: OriginalDiagram | null
}

/** Loại sơ đồ gốc đọc được từ ảnh (I-4) — một hình mỗi loại trong tài liệu. */
export type OriginalDiagramKind = "context" | "usecase" | "screen_flow" | "erd" | "sequence" | "activity" | "deployment"

export interface OriginalDiagram {
  kind: OriginalDiagramKind
  /** FLF-390: chủ của sơ đồ gắn một phần tử — id function (`sequence`), id use case (`activity`); loại khác không có. */
  owner_id?: string | null
  source_hash: string
  /**
   * FLF-511: id use case và actor mà hình này thể hiện (hình gốc là một **chỗ** riêng). Có ⇒ `source_hash` chỉ tính trên
   * dữ liệu của các phần tử này; không có (hình import trước FLF-511) ⇒ hash theo cả loại như §4.13.
   */
  members?: string[]
  /** FLF-511: hình use case thường hay hình phân cấp tác nhân (cả hai cùng `kind = usecase`). Không có ⇒ suy theo chú thích. */
  role?: OriginalDiagramRole
  /** FLF-511: chú thích gần ảnh, nguyên văn như trong file. */
  caption?: string
}

export type OriginalDiagramRole = "usecase" | "actor_hierarchy"

/**
 * Mục riêng của template người dùng (mode 1 v2, FLF-182): heading không khớp section FPT nào, hoặc phần văn xuôi
 * không trích được vào field — giữ nguyên văn để render lại đúng vị trí (section `custom:<id>`) và sửa qua chat.
 */
export interface CustomSection {
  id: string
  heading: string
  level: number
  blocks: CustomBlock[]
  source: "import" | "manual"
}

export interface Addendum {
  id: string
  topic: string
  content: string
  content_en: string
  /** Section id đích, ví dụ `fixed:5.4`. */
  target_section: string
  captured_at: IsoDateTime
}

// ─── state nội bộ ────────────────────────────────────────────────

export type DiagramKind = "context" | "usecase" | "screen_flow" | "erd" | "class" | "state_machine" | "sequence" | "activity" | "deployment" | "screen_layout"
export type RenderStatus = "ok" | "error"
/** Engine vẽ (FLF-339): `puml` = text PlantUML qua server; `svg` = SVG tự dựng (`shared/diagram/svg-*`). */
export type DiagramFormat = "puml" | "svg"

export interface Diagram {
  id: string
  kind: DiagramKind
  format: DiagramFormat
  /** Nguồn hình: text PlantUML (`format = puml`) hoặc markup SVG đầy đủ (`format = svg`). */
  source: string
  section: string
  owner_kind: string | null
  owner_id: string | null
  render_status: RenderStatus
  error?: string
  source_hash: string
  rendered_at: IsoDateTime | null
}

export type AssumptionStatus = "unconfirmed" | "confirmed" | "rejected"

export interface Assumption {
  id: string
  /** Path selector tới field mang giả định. */
  path: string
  statement: string
  /** Bản ngôn ngữ của user (FLF-221); Spine cũ không có ⇒ hiện `statement`. */
  statement_vi?: string | null
  rationale: string
  /** Lý do bằng ngôn ngữ user (hiện ở cổng duyệt); Spine cũ không có. */
  rationale_vi?: string | null
  origin_step_id: string
  status: AssumptionStatus
  confirmed_at: IsoDateTime | null
}

/**
 * Một quyết định của user đã chốt trong lúc hỏi đáp (FLF-208 · `02-reduce-stops-plan.md` R4).
 *
 * Lượt test bị hỏi lại uptime ba lần và "giữ chỗ 15 phút" ba lần, rồi AI còn gợi ý ngược với điều user đã
 * chốt. Sổ này là bộ nhớ chung của mọi step: hỏi xong ghi vào đây, và mọi lượt hỏi sau đều đọc nó.
 * `topic_key` là khoá chủ đề (`uptime`, `slot_hold_minutes`…) — trùng khoá nghĩa là đã hỏi rồi.
 */
export interface Decision {
  id: string
  topic_key: string
  question: string
  answer: string
  /** Step đã hỏi ra quyết định này. */
  step_id: string
  at: IsoDateTime
  /** Quyết định mới thay thế nó (user đổi ý) — giữ lại vết thay vì xoá. */
  superseded_by: string | null
}

export type FlagLevel = "red" | "yellow"

export interface Flag {
  id: string
  level: FlagLevel
  rule_id: string
  section_id: string
  /** Tài liệu ghi `target_id?` và "nullable" — chấp nhận cả hai. */
  target_id?: string | null
  /** FLF-449: tên lens của cờ AI (`rule_id = "ai_review"`); null / thiếu với mọi cờ khác. */
  lens?: string | null
  /**
   * FLF-528: câu trích đã kiểm của cờ AI thuộc lens mâu thuẫn (cờ đỏ: `[phía này, phía kia]`; vàng: một câu). Nhận diện cờ giữa
   * các lượt chạy và cho biết một phía đã sửa (câu trích không còn trong tài liệu). Cờ khác / dữ liệu cũ: thiếu.
   */
  quotes?: string[] | null
  message: string
  remediation_step: string
  opened_at_version: number
  resolved_at: IsoDateTime | null
  waived_by_user: boolean
  /** Bắt buộc ≥ 20 ký tự khi waive (srs-spine.md §7). Chỉ cờ vàng (FLF-329). */
  waive_reason: string | null
  waived_at_version: number | null
  /**
   * "Giữ nguyên + lý do" (FLF-329, BR-04): người dùng ghi vì sao không sửa — cờ **vẫn mở, vẫn chặn** baseline /
   * gửi gói / phát hành. Dữ liệu trước FLF-329 không có ba field này ⇒ đọc ra `null`.
   */
  kept_reason: string | null
  kept_by: string | null
  kept_at: IsoDateTime | null
}

/** `status` KHÔNG lưu — là hàm tính (srs-spine.md §5, T09). */
export interface SectionState {
  id: string
  asset_version: string
}

/**
 * Nguồn gốc baseline (FLF-171, mode 1):
 * - `generated` — ký ở S-9.5 của quy trình sinh SRS (mode 2); dữ liệu cũ không có field này đọc ra `generated`.
 * - `imported` — baseline v0 tạo khi import SRS có sẵn (mode 1, nút 1.10).
 * - `release` — Lead release bản major ở mode 1 (Flow 6).
 */
export type BaselineType = "generated" | "imported" | "release"

export interface Baseline {
  id: string
  /** Mode 2: `v1.0`, `v1.1`… Mode 1: `0.0`, `1.0`, `2.0`… */
  version: string
  type: BaselineType
  /** Mode 1: version tài liệu (`DocVersion.version`) mà baseline chụp; mode 2 luôn `null`. */
  doc_version: string | null
  at: IsoDateTime
  /** `_id` của document trong collection `baselines` (snapshot). */
  snapshot_ref: string
  checked_at_version: number
  waived_count: number
}

export type BaselineSubmissionStatus = "pending" | "rejected"

/**
 * Lượt nộp baseline đang chờ Lead quyết, hoặc lượt vừa bị Lead từ chối. `null` = chưa ai nộp —
 * Lead tự duyệt đi thẳng từ trạng thái này. Lịch sử nộp/từ chối suy được từ `changes[]`, không lưu thêm.
 */
export interface BaselineSubmission {
  status: BaselineSubmissionStatus
  submitted_by: string
  submitted_at: IsoDateTime
  /** `spine_version` lúc nộp — Lead biết tài liệu có đổi sau khi nộp hay không. */
  spine_version: number
  decided_by: string | null
  decided_at: IsoDateTime | null
  /** Lý do từ chối; `null` khi đang chờ duyệt. */
  reason: string | null
  /** `CM-nnn` Lead ghim kèm lần từ chối — phải kết luận hết mới nộp lại được. */
  rejection_comment_ids: string[]
}

// ─── Spine document ──────────────────────────────────────────────

/**
 * Nội dung lưu trong collection `spines` (một document mỗi project).
 *
 * Nằm NGOÀI document này (giới hạn 16MB của Mongo):
 * - `changes[]`  → collection `changes`   (xem `Change`)
 * - `usage[]`    → collection `usages`    (xem `Usage`)
 * - snapshot của `baselines[]` → collection `baselines` (xem `BaselineSnapshot`)
 * - `sessions[]` → collection `chatsessions`, cờ `is_pipeline`
 */
export interface Spine {
  project: SpineProject
  progress: Progress
  steps: StepState[]

  features: Feature[]
  actors: Actor[]
  roles: Role[]
  use_cases: UseCase[]
  screens: Screen[]
  permissions: Permission[]
  entities: Entity[]
  functions: Function[]
  nfrs: Nfr[]
  business_rules: BusinessRule[]
  common_requirements: CommonRequirement[]
  messages: Message[]
  other_requirements: OtherRequirement[]
  glossary: GlossaryTerm[]
  addendum: Addendum[]
  custom_sections: CustomSection[]
  /** FLF-365 — Spine cũ không có ⇒ `[]`. */
  references: Reference[]
  verifications: Verification[]
  /** 29148: ràng buộc (design / standard / regulatory / hardware / interface) — Spine cũ không có ⇒ `[]`. */
  constraints: Constraint[]
  /** FLF-390 sơ đồ triển khai — Spine cũ không có ⇒ `[]`. */
  deployment_nodes: DeploymentNode[]
  deployment_links: DeploymentLink[]

  diagrams: Diagram[]
  assumptions: Assumption[]
  /** Sổ quyết định đã chốt (R4) — Spine cũ không có ⇒ `[]`. */
  decisions: Decision[]
  flags: Flag[]
  sections: SectionState[]
  baselines: Baseline[]
  /** Lượt nộp baseline đang chờ Lead quyết hoặc vừa bị từ chối. Spine cũ không có ⇒ `null`. */
  baseline_submission: BaselineSubmission | null

  /** Tăng đơn điệu, đúng một lần mỗi transaction. Bắt đầu từ 1. */
  spine_version: number
}

/** Spine kèm khoá project — dạng repository trả về và GET /spine trả ra. */
export interface SpineRecord extends Spine {
  projectId: string
}

// ─── collection tách riêng ───────────────────────────────────────

/** Một op đã áp, collection `changes`. Khoá `(projectId, seq)` duy nhất. */
export interface Change {
  projectId: string
  seq: number
  txn: string
  op: string
  path: string
  /** Giá trị trước op (null nếu `add`). Dùng cho undo/resume. */
  before: unknown
  value: unknown
  reason: string | null
  at: IsoDateTime
  /** userId, hoặc tác nhân hệ thống (ví dụ "system"). */
  by: string
  step_id: string | null
}

export type UsageState = "reserved" | "deducted" | "refunded"

/** Một lượt gọi model, collection `usages`. */
export interface Usage {
  projectId: string
  userId: string
  step_id: string
  call_kind: string
  attempt: number
  tokens_in: number
  tokens_out: number
  cost: number
  state: UsageState
  expires_at: IsoDateTime
  /** `_id` của AiActionLog tương ứng, nếu có. */
  logId: string | null
}

/** Snapshot Spine tại thời điểm baseline, collection `baselines`. */
export interface BaselineSnapshot {
  projectId: string
  version: string
  type: BaselineType
  doc_version: string | null
  at: IsoDateTime
  checked_at_version: number
  waived_count: number
  snapshot: Spine
}
