/**
 * deterministic-check.ts
 * ─────────────────────────────────────────────────────────────────
 * 16 luật cờ đỏ (srs-spine.md §7, tầng 3 theo luật: trùng tên, từ mơ hồ, thiếu nguồn; mục của mẫu bắt buộc còn trống; đoạn nguyên
 * văn nhắc phần tử đã đổi) + 30 luật vàng (cardinality §8.1, quan hệ và đặt tên use case, tên hệ thống, loại nội dung theo 29148,
 * mục mẫu chuẩn còn thiếu, "cần xem lại" sau khi Lead từ chối baseline) = 31. Số luật cụ thể: `RULES`.
 * Hàm thuần trên đồ thị khoá, KHÔNG gọi model. Chỉ cờ đỏ chặn `baselines[]`.
 *
 * Mọi cờ đỏ có `remediation_step` thi hành được. Mọi `section_id` là khoá section phân giải
 * được (flag ghi qua op engine, bất biến 3 chặn khoá chết) — không suy ra được thì dùng `fixed:I`.
 * Luật gắn S-9 (`unconfirmed_assumption`, `*_at_baseline`) chỉ chạy khi `atBaseline`.
 * Luật "chưa có X" chỉ bắn cờ khi bước sinh ra X đã `accepted` (FLF-213, `StepGate` bên dưới).
 */

import type { Actor, Change, Diagram, Flag, FlagLevel, NfrCategory, Spine } from "./spine.types.js"
import { buildIdIndex, findDeadReferences, sectionKeyExists, type ReferenceHit } from "./reference-fields.js"
import { tryResolve } from "./path-resolver.js"
import { AVAILABILITY_OWNER_STEP, constraintSlotOf, holdsAvailabilityNfrs, isContentSlot, isIeee29148Layout, slotHasData } from "../import/content-slots.js"
import { isTemplateFrame } from "./template-frames.js"
import { FIXED_SECTIONS, loopKeyOfFunction, ownerStepOf, stepsOf, REQUIRED_FIXED_SECTION_IDS, DERIVED_SECTION_IDS, sectionsOfPath } from "./section-registry.js"
import { computeSectionStates } from "./section-status.js"
import { hasScreenActorLinks, screenActorMap } from "./screen-actors.js"
import { actorParents, ancestorsOf, generalizationProblems, type GeneralizationProblem } from "./actor-generalization.js"
import { UNHASHED_SOURCE_HASHES, renderedDiagramHash } from "./source-hash.js"
import type { ErdNotation, RenderContext } from "../../shared/diagram/erd-notation.js"
import { hasComponentSequence, needsSequence } from "../diagram/renderers/sequence.renderer.js"
import { ORIGINAL_DIAGRAM_LABELS, ORIGINAL_DIAGRAM_SECTION, diagramKey, isOriginalStale, keptOriginalDiagrams, keptOriginalKinds, originalKey, originalSectionOf, originalSlots } from "./original-diagram.js"
import { isVerbatim, segmentItemKey, type SectionSegments } from "./segment-hash.js"
import { NFR_CATEGORY_LABELS, capitalize, diagramLabel, pathLabel, quotedSectionLabel, shortQuote } from "./human-labels.js"
import { ACTOR_CHARACTERISTIC_FIELDS, CONSTRAINT_TEXT_FIELDS, PROJECT_TEXT_FIELDS, RATIONALE_TEXT_FIELDS, SRS_TEXT_FIELDS, STATEMENT_TEXT_FIELDS, VALIDATION_TEXT_FIELDS, pickTextFields } from "./srs-text-fields.js"
import { isRealText, tableBodyHasRealText } from "../../shared/utils/instruction-text.js"
import { isFigureTableListHeading } from "../../shared/utils/figure-table-lists.js"

export interface RuleDef {
  rule_id: string
  level: FlagLevel
  waivable: boolean
  /** Chỉ chạy ở S-9 (`atBaseline`). */
  at_baseline: boolean
}

const rule = (rule_id: string, level: FlagLevel, waivable: boolean, at_baseline = false): RuleDef =>
  Object.freeze({ rule_id, level, waivable, at_baseline })

export const RULES: readonly RuleDef[] = Object.freeze([
  rule("section_empty", "red", false),
  rule("array_empty", "red", false),
  rule("dead_reference", "red", false),
  rule("render_error", "red", false),
  rule("diagram_stale", "red", false),
  rule("nfr_missing_number", "red", false),
  rule("usecase_relation_invalid", "red", false),
  rule("unconfirmed_assumption", "red", false, true),
  // Lead từ chối baseline ⇒ mục "Cần xem lại" chỉ là lời nhắc (business-flow §2 "Ba mức cờ"), không chặn
  rule("section_stale_at_baseline", "yellow", true, true),
  rule("section_awaiting_reaccept", "yellow", true, true),
  rule("screen_pending_at_baseline", "red", false, true),
  rule("orphan_screen_at_baseline", "red", false, true),
  rule("orphan_entity_at_baseline", "red", false, true),
  // Actor của use case không có quyền nào trên màn của chức năng mà use case dùng (ma trận quyền và use case nói ngược nhau)
  rule("usecase_actor_no_permission", "red", false, true),
  // Tầng 3 theo luật (business-flow §2 bảng "Ai kiểm"): Code bắt chắc chắn nên đỏ, không waive
  rule("duplicate_name", "red", false),
  rule("vague_wording", "red", false),
  rule("source_missing", "red", false),
  rule("orphan_actor", "yellow", true),
  // FLF-483 (H1): actor con của tác nhân tổng quát không còn use case riêng (thu hẹp phạm vi gỡ hết) — `orphan_actor` bỏ qua vì thừa kế
  rule("actor_no_usecase", "yellow", true),
  rule("usecase_no_function", "yellow", true),
  rule("screen_no_function", "yellow", true),
  rule("orphan_screen", "yellow", true),
  // FLF-428: màn có trong luồng nhưng không actor người nào dùng — tách khỏi `orphan_screen` để câu cờ nói đúng lý do
  rule("screen_no_actor", "yellow", true),
  rule("empty_feature", "yellow", true),
  rule("role_no_actor", "yellow", true),
  rule("non_english_content", "yellow", true),
  rule("usecase_floating", "yellow", true),
  rule("usecase_auth_relation", "yellow", true),
  rule("usecase_name_semantic", "yellow", true),
  rule("usecase_name_style", "yellow", true),
  rule("actor_name_shape", "yellow", true),
  rule("actor_generalization_invalid", "yellow", true),
  rule("actor_generalization_children_unlisted", "yellow", true),
  rule("actor_generalization_missing", "yellow", true),
  rule("system_name_missing", "yellow", true),
  rule("screen_placeholder", "yellow", true),
  rule("derived_from_changed_assumption", "yellow", true),
  rule("function_without_uc", "yellow", true),
  rule("original_diagram_stale", "yellow", true),
  // Ảnh use case gốc chưa vẽ đủ use case của mô tả: nhắc, không tự vẽ thêm (bản import giữ đúng file)
  rule("original_diagram_incomplete", "yellow", true),
  // Đoạn nguyên văn của file gốc nhắc tới tên / mã phần tử đã đổi tên hay bị xoá (chỉ khi hồ sơ luật mang đoạn): tham chiếu gãy ⇒ đỏ.
  // Lối sửa: change request đổi tên sửa luôn chữ trong đoạn nguyên văn
  rule("original_text_mentions_changed", "red", false),
  rule("orphan_entity", "yellow", true),
  // FLF-365: ma trận kiểm chứng (mẫu IEEE 29148, Mode 1) trỏ yêu cầu không còn trong tài liệu
  rule("verification_orphan", "yellow", true),
  rule("unresolved_many_to_many", "yellow", true),
  // FLF-278 trên FLF-335/336 — chế độ 3 (mẫu bắt buộc): chỉ chạy khi hồ sơ luật mang layout của mẫu
  rule("template_section_absent", "yellow", true),
  // Mục của mẫu chưa có chữ thật ⇒ đỏ (thiếu mục bắt buộc). Tự gỡ khi mục có nội dung (soạn qua chat hoặc CR). Gồm cả mục của mẫu mới
  // mà lần đổi mẫu để trống (cùng một chuyện "mục của mẫu còn trống", xử lý y như lúc import)
  rule("template_section_empty", "red", false),
  // Mục của mẫu chuẩn mà khung file không có (khi không chọn "Bổ sung các mục còn thiếu"): nhắc, không chặn
  rule("standard_section_missing", "yellow", true),
  // Sau đổi mẫu: nội dung còn nhắc "mục x.y" theo đánh số cũ — BA kiểm lại tham chiếu
  rule("section_reference_after_migration", "yellow", true),
  // FLF-418: dự án vẽ Sequence mức thành phần nhưng function đã có sơ đồ còn thiếu `component_interactions` (đang vẽ mức hệ thống)
  rule("sequence_component_missing", "yellow", true),
  // Tầng 2: thiếu loại nội dung theo ISO 29148 (chạy sau khi bước sở hữu chốt, `StepGate`)
  rule("content_type_missing", "yellow", true),
  // ISO/IEC/IEEE 29148 §5.2.7 (câu chữ yêu cầu): luật từ khoá, đều vàng và waive được - khác `vague_wording` (đỏ, chặn baseline)
  rule("loophole", "yellow", true),
  rule("absolute_claim", "yellow", true),
  rule("tbd_left", "yellow", true),
  rule("must_not_shall", "yellow", true),
  rule("compound_requirement", "yellow", true),
  // 29148: chức năng đổi trigger / luồng / validation sau khi soạn câu yêu cầu - câu có thể không còn khớp (waive được)
  rule("statement_stale", "yellow", true)
])

/**
 * FLF-329 (BR-04, business-flow §2): **mọi cờ đỏ** không waive được — cờ đỏ = 0 là gate cứng, không có waive, không có
 * version "conditional". Người dùng chỉ có "Giữ nguyên + lý do" (`flags.service.keep`): lý do được ghi, cờ vẫn mở và vẫn chặn.
 * Cờ vàng waive như cũ.
 */
export const NON_WAIVABLE_RULES: ReadonlySet<string> = new Set(RULES.filter((r) => !r.waivable).map((r) => r.rule_id))

/**
 * Cờ KHÔNG do deterministic check sinh ra, mà do người hoặc model đặt ở một cổng cụ thể:
 * `accepted_as_is` (gate `accept_as_is`, T13) và `goal_not_covered` (S-9.3 Business Goal Validation, T19).
 *
 * `runDeterministicCheck` không bao giờ trả chúng làm ứng viên, nên nếu không liệt kê ở đây thì lượt
 * recompute kế tiếp sẽ coi là "điều kiện không còn" và tự đóng — nghĩa là cờ biến mất ngay sau bước tiếp
 * theo, không ai kịp đọc. `planFlagOps` bỏ qua chúng khi dọn cờ; muốn đóng thì đóng có chủ đích
 * (user xử lý xong, hoặc bước sở hữu chạy lại và ghi đè).
 */
export const MODEL_OWNED_RULES: ReadonlySet<string> = new Set([
  "accepted_as_is",
  "goal_not_covered",
  // FLF-509: cờ của S-9.3 phân tích kiểu BA — chỉ bước đó mở / đóng
  "feature_no_goal",
  "goal_no_kpi",
  "domain_gap",
  "import_semantic",
  "import_image_unread",
  // FLF-252: quyền của ma trận phân quyền không khớp màn / vai trò lúc import — chỉ import đặt được, recompute không đóng
  "import_unresolved_ref",
  // FLF-343: chỗ độ tin thấp tự nhận vào baseline 0.1 ("Cần xem") — chỉ import đặt được, recompute không đóng
  "import_needs_review",
  // FLF-363: tiêu đề và nội dung chỉ hai mục khác nhau lúc import — chỉ import đặt được, recompute không đóng
  "import_title_content_mismatch",
  // FLF-453: cờ vòng AI rà soát phần có sẵn (chế độ 3/4) — chỉ import đặt được, recompute không đóng
  "import_review",
  "cr_consistency",
  // FLF-483: CR đổi giá trị mà còn chỗ ghi giá trị cũ (lượt quét sau ghi) — recompute không đóng
  "cr_old_value_left",
  // FLF-449 việc 5, 6: cờ AI S-9.2 / S-8.4, tên lens ở `Flag.lens`
  "ai_review"
])

export interface FlagCandidate {
  level: FlagLevel
  rule_id: string
  section_id: string
  target_id: string | null
  message: string
  remediation_step: string
}

/** Khoá flag: `(level, rule_id, section_id, target_id)` — cùng `resolved_at IS NULL` ở flags.service. */
export const flagKey = (f: Pick<Flag, "level" | "rule_id" | "section_id"> & { target_id?: string | null }): string =>
  `${f.level}|${f.rule_id}|${f.section_id}|${f.target_id ?? ""}`

/**
 * Hồ sơ luật theo cách làm SRS (FLF-171): mode 1 (import) loại các luật vô nghĩa với Spine trích từ tài liệu có sẵn
 * và hạ mức vài luật đỏ xuống vàng (P0 báo cáo §3.1). Không truyền ⇒ chạy đủ luật như mode 2.
 */
export interface RuleProfile {
  exclude: ReadonlySet<string>
  downgrade: ReadonlySet<string>
  /**
   * FLF-213: bỏ cổng "bước sở hữu đã chốt chưa" của các luật "chưa có X". Mode 1 nhận trọn tài liệu một
   * lượt và `steps[]` là SUY RA từ file (mục thiếu ⇒ `pending`), nên mục trống là gap phải báo ngay chứ
   * không phải "chưa tới lượt". Không đặt ⇒ có cổng, như mode 2.
   */
  skipOwnerStepGate?: boolean
  /**
   * Chế độ 3 (dự án mới có mẫu bắt buộc, `template_intent = fixed`): `section_id` các mục của mẫu (`TemplateProfile.layout`).
   * Có ⇒ bật `template_section_absent` (mục FlintFlow có dữ liệu mà mẫu không có — không in) và `template_section_empty`
   * (mục riêng của mẫu chưa có nội dung). Không đặt ⇒ hai luật không chạy.
   */
  templateLayout?: ReadonlySet<string>
  /** Heading bao của mẫu (`custom:*` chỉ chứa mục con, `import/template-wrappers.ts`) — trống không phải gap, không cờ. */
  templateWrappers?: ReadonlySet<string>
  /**
   * Mục riêng của mẫu có phần tử Spine qua slice (heading lặp — nội dung đã trích vào Spine, khối của mục chỉ còn phần
   * không trích) — không phải mục trống.
   */
  templateFilled?: ReadonlySet<string>
  /**
   * Sau đổi mẫu (`TemplateProfile.migration_missing_sections`): mục của mẫu đích bị để trống. Mỗi mục còn trống ⇒ cờ đỏ
   * `template_section_empty` như mục trống lúc import, nhưng đo theo `migrationSectionWritten` (gồm cả mục khung `fixed:*` của mẫu
   * chuẩn); nhánh mục riêng thường bỏ qua các mục này để không ra hai cờ cho một mục.
   */
  templateMissing?: ReadonlySet<string>
  /** `section_id` ⇒ heading của mục trong mẫu hiện tại (`TemplateProfile.layout`; mục FPT kèm số Word, FLF-411 #19) — tên mục trong câu cờ lấy từ đây. */
  templateHeadings?: ReadonlyMap<string, string>
  /** Mục giữ thành mục riêng (`keep_custom`) ở lần đổi mẫu gần nhất: dữ liệu vẫn in (mục riêng) ⇒ không bắn `template_section_absent`. */
  templateKept?: ReadonlySet<string>
  /** Dự án đã đổi mẫu ⇒ bật `section_reference_after_migration`. */
  checkSectionReferences?: boolean
  /**
   * Mục riêng ⇒ các "mục x.y" mà nội dung nó đã nhắc **lúc đổi mẫu** (từ `migrated_base_spine`). Có ⇒ chỉ cờ các tham chiếu đó: chữ BA viết
   * sau đổi mẫu theo đánh số mới không phải việc của luật này. Không đặt ⇒ cờ mọi tham chiếu trong mục riêng.
   */
  referenceBaseline?: ReadonlyMap<string, readonly string[]>
  /**
   * FLF-366: đoạn nguyên văn của file import (`TemplateProfile.section_segments`). Có ⇒ bật `original_text_mentions_changed`
   * (đoạn in nguyên văn nhắc tới tên / mã phần tử đã đổi tên hay bị xoá so với lúc import). Không đặt ⇒ luật không chạy.
   */
  sectionSegments?: readonly SectionSegments[]
  /**
   * FLF-455 (BF nguyên tắc 4): mục riêng `custom:*` Ngoài phạm vi (`target_structure`, status `out_of_scope`) không bị kiểm — hai luật theo mục riêng
   * (`template_section_empty`, `original_text_mentions_changed`) không bắn trên các mục này. Nhãn tay `in_scope` đã được so cấu trúc đích gỡ khỏi tập.
   */
  outOfScope?: ReadonlySet<string>
}

export interface CheckOptions {
  /** Ký pháp ERD của dự án (ngoài Spine) — vào hash hình ERD của cờ `diagram_stale`. */
  erdNotation?: ErdNotation
  /** Toàn bộ dữ liệu ngoài Spine của hình (ký pháp ERD, theme mockup màn…) — có ⇒ thay `erdNotation`. */
  renderContext?: RenderContext
  atBaseline?: boolean
  ruleProfile?: RuleProfile
}

/**
 * "Chưa có yêu cầu độ tin cậy / hiệu năng nào" là danh sách rỗng chứ không phải NFR thiếu số đo: hồ sơ loại `array_empty` (mode 1)
 * coi mảng rỗng là chỗ thiếu để báo, không chặn - cùng lý do, cờ này hạ vàng ở đó. NFR đã có mà thiếu số đo vẫn đỏ.
 */
const isEmptyNfrList = (c: FlagCandidate): boolean => c.rule_id === "nfr_missing_number" && c.target_id === null

/** Áp hồ sơ luật lên ứng viên cờ (loại trừ trước, rồi hạ đỏ ⇒ vàng). */
export const applyRuleProfile = (candidates: FlagCandidate[], profile: RuleProfile | undefined): FlagCandidate[] =>
  profile
    ? candidates
        .filter((c) => !profile.exclude.has(c.rule_id))
        .map((c) =>
          c.level === "red" && (profile.downgrade.has(c.rule_id) || (profile.exclude.has("array_empty") && isEmptyNfrList(c))) ? { ...c, level: "yellow" as const } : c
        )
    : candidates

const RENDER_STEP: Readonly<Record<string, string>> = { context: "S-2.5", usecase: "S-3.6", screen_flow: "S-4.2", erd: "S-4.5", class: "S-4.5", state_machine: "S-4.5", sequence: "S-5.4", activity: "S-3.5", deployment: "S-6.1" }

export const renderStepOf = (d: Pick<Diagram, "kind" | "owner_id">): string =>
  RENDER_STEP[d.kind] ?? (d.owner_id ? `S-5.3@${d.owner_id}` : "S-5.3")

const functionStep = (spine: Spine, functionId: string, template = "S-5.4"): string => {
  const key = loopKeyOfFunction(spine, functionId)
  return key ? `${template}@${key}` : template
}

/**
 * P12 (N2): bước sửa của một hình trong Spine — sơ đồ tuần tự thuộc một chức năng ⇒ bước S-5.4 của vòng màn chứa chức năng
 * đó (`S-5.4@S04`), như cờ của chính chức năng; không thì thẻ "Cập nhật lại bước này" không khớp bước đang xem.
 */
const diagramStepIn = (spine: Spine, d: Pick<Diagram, "kind" | "owner_id">): string =>
  d.kind === "sequence" && d.owner_id ? functionStep(spine, d.owner_id) : renderStepOf(d)

/** Mục + bước sở hữu của từng nhóm NFR. `Record<NfrCategory, …>`: thêm nhóm mà thiếu khoá ở đây là lỗi build. */
const NFR_SECTION: Readonly<Record<NfrCategory, { section: string; step: string }>> = {
  interface: { section: "fixed:4.1", step: "S-6.1" },
  usability: { section: "fixed:4.2.1", step: "S-6.2" },
  reliability: { section: "fixed:4.2.2", step: "S-6.3" },
  // 29148: availability in cùng reliability (4.2.2); security / maintainability / portability in cùng nhóm "khác" (4.2.4)
  availability: { section: "fixed:4.2.2", step: "S-6.3" },
  performance: { section: "fixed:4.2.3", step: "S-6.4" },
  security: { section: "fixed:4.2.4", step: "S-6.5" },
  maintainability: { section: "fixed:4.2.4", step: "S-6.5" },
  portability: { section: "fixed:4.2.4", step: "S-6.5" },
  other: { section: "fixed:4.2.4", step: "S-6.5" }
}

// ─── cổng "bước sở hữu đã chốt chưa" (FLF-213) ───────────────────

/**
 * Luật "chưa có X" chỉ là lỗi khi bước SINH RA X đã chốt mà mục vẫn trống. Không xét bước thì một dự án
 * đang ở S-3.6 lĩnh đủ cờ của §3.1.x (làm ở S-4) và §4.x (S-6): trống ở đó là đúng kế hoạch, nhưng panel
 * đỏ rực vì chúng, vấn đề thật chìm mất và `readiness.red_open` bị thổi phồng.
 *
 * Lượt ký bản (`atBaseline`, S-9) mở hết cổng — tới đó mọi bước phải xong, không mục nào được lọt vì
 * "chưa tới lượt". Mode 1 cũng mở hết (`skipOwnerStepGate`): xem `RuleProfile`.
 */
export interface StepGate {
  /** Mọi step truyền vào đã `accepted` ⇒ cổng mở, mục trống lúc này là lỗi thật. */
  done: (...stepIds: string[]) => boolean
}

/**
 * Bước sinh ra dữ liệu luật đang soi — KHÁC `remediation_step` ở vài luật. "Use case chưa gắn function"
 * sửa ở S-3.2, nhưng `use_cases[].function_ids` chỉ được điền từ S-4.1 (function của màn) và S-4.4
 * (function nền), nên trước khi S-4.4 chốt thì MỌI use case đều "chưa gắn function" — đúng theo kế hoạch.
 */
const GATE_STEP = {
  orphan_actor: "S-3.2",
  actor_no_usecase: "S-3.2",
  /** Use case truy cập tài khoản chỉ có từ S-3.2; trước đó chưa thể có nhóm dùng chung. */
  actor_generalization_missing: "S-3.2",
  usecase_no_function: "S-4.4",
  screen_no_function: "S-4.1",
  orphan_screen: "S-4.2",
  screen_no_actor: "S-4.2",
  empty_feature: "S-4.1",
  role_no_actor: "S-3.1",
  usecase_floating: "S-3.4",
  function_without_uc: "S-4.4",
  orphan_entity: "S-4.5",
  unresolved_many_to_many: "S-4.5",
  /** Tên hệ thống tiếng Anh được chốt ở B-2.3; trước đó tên dự án tiếng Việt chưa phải khuyết tật. */
  non_english_project_name: "B-2.3"
} as const

const OPEN_GATE: StepGate = { done: () => true }

/** `open` ⇒ cổng mở sẵn (lượt ký bản, mode 1). Ngược lại chỉ `accepted` mới tính là đã chạy qua. */
export const stepGate = (spine: Spine, open: boolean): StepGate => {
  if (open) return OPEN_GATE
  const accepted = new Set(spine.steps.filter((s) => s.status === "accepted").map((s) => s.id))
  return { done: (...ids) => ids.length > 0 && ids.every((id) => accepted.has(id)) }
}

// ─── red: section_empty ──────────────────────────────────────────

/**
 * Mục sơ đồ có dữ liệu khi có hình FlintFlow vẽ **hoặc** hình gốc của khách còn giữ trong tài liệu (R38.3 / AC-38.8, S06-01 —
 * FLF-428): ảnh sơ đồ trong file chế độ 3/4 là nội dung của mục, không bắt vẽ lại mới qua cổng.
 */
const hasKind = (s: Spine, kind: Diagram["kind"]) => s.diagrams.some((d) => d.kind === kind) || keptOriginalKinds({ custom_sections: s.custom_sections ?? [] }).has(originalKey(kind, null))
const nfrCount = (s: Spine, category: NfrCategory) => s.nfrs.filter((n) => n.category === category).length
/** Số NFR in vào mục `sectionId` (mọi nhóm có chung mục, vd availability cùng reliability ở 4.2.2). */
const nfrCountIn = (s: Spine, sectionId: string) => s.nfrs.filter((n) => NFR_SECTION[n.category].section === sectionId).length

/** "Không field nào có dữ liệu" theo cột Sở hữu bảng §4. */
export const SECTION_HAS_DATA: Readonly<Record<string, (s: Spine) => boolean>> = {
  "fixed:1": (s) =>
    Boolean(s.project.vision) ||
    s.project.goals.length > 0 ||
    s.project.release_scope.in.length > 0 ||
    s.project.release_scope.out.length > 0 ||
    s.actors.some((a) => a.kind !== "human") ||
    s.business_rules.some((b) => b.tier === "high") ||
    hasKind(s, "context"),
  "fixed:2.1": (s) => s.actors.length > 0,
  "fixed:2.2.1": (s) => hasKind(s, "usecase"),
  "fixed:2.2.2": (s) => s.use_cases.length > 0,
  "fixed:3.1.1": (s) => s.screens.some((x) => x.flow_to.length > 0 || x.is_popup || x.tabs.length > 0) || hasKind(s, "screen_flow"),
  "fixed:3.1.2": (s) => s.screens.length > 0,
  "fixed:3.1.3": (s) => s.roles.length > 0 || s.permissions.length > 0,
  "fixed:3.1.4": (s) => s.functions.some((f) => f.screen_id === null),
  "fixed:3.1.5": (s) => s.entities.length > 0 || hasKind(s, "erd"),
  "fixed:4.1": (s) => nfrCountIn(s, "fixed:4.1") > 0,
  "fixed:4.2.1": (s) => nfrCountIn(s, "fixed:4.2.1") > 0,
  "fixed:4.2.2": (s) => nfrCountIn(s, "fixed:4.2.2") > 0,
  "fixed:4.2.3": (s) => nfrCountIn(s, "fixed:4.2.3") > 0,
  "fixed:5.1": (s) => s.business_rules.some((b) => b.tier === "detail"),
  "fixed:5.2": (s) => s.common_requirements.length > 0,
  "fixed:5.3": (s) => s.messages.length > 0,
  "fixed:5.4": (s) => s.other_requirements.length > 0
}

/** Mục đã có dữ liệu trong Spine chưa — luật `section_empty` soi đúng chỗ này; mục ngoài bảng ⇒ `null` (không soi được). */
export const sectionHasData = (spine: Spine, sectionId: string): boolean | null => SECTION_HAS_DATA[sectionId]?.(spine) ?? null

/** Tên mục cho câu cờ: heading của mẫu khi có (FLF-411 #19), không thì nhãn chung theo Spine (`human-labels`). */
const sectionNameOf = (id: string, spine: Spine, headings?: ReadonlyMap<string, string>): string => {
  const heading = headings?.get(id)?.trim()
  return heading ? `"${heading}"` : quotedSectionLabel(id, spine)
}

/**
 * Mục khung ngoài bảng `SECTION_HAS_DATA` mà CR vẫn viết được vào mảng riêng (soi ngược `SECTION_FILL_ARRAYS` của đường soạn mục trống). Sau đổi mẫu mục
 * như vậy để trống phải chặn phát hành; "đã viết" = mảng có thêm phần tử so với lúc đổi mẫu (`templateFilled`, tính ở `mode1-guard`). Mục không có mảng
 * nào ở đây không đo được và không có cách xoá cờ ⇒ không bắn.
 */
export const UNMEASURED_FILL_ARRAYS: Readonly<Record<string, readonly (keyof Spine)[]>> = { "fixed:4.2.4": ["nfrs"], "fixed:5.5": ["glossary"] }

const sectionEmpty = (spine: Spine, gate: StepGate, headings?: ReadonlyMap<string, string>): FlagCandidate[] =>
  REQUIRED_FIXED_SECTION_IDS.filter((id) => !DERIVED_SECTION_IDS.has(id))
    .filter((id) => !(SECTION_HAS_DATA[id]?.(spine) ?? true))
    // Mọi step sở hữu phải chốt: §1 do S-2.1…S-2.5 nuôi, chốt mỗi S-2.1 chưa nói lên mục đã xong
    .filter((id) => gate.done(...stepsOf(id, spine)))
    .map((id) => ({
      level: "red",
      rule_id: "section_empty",
      section_id: id,
      target_id: null,
      message: `Mục bắt buộc ${sectionNameOf(id, spine, headings)} chưa có dữ liệu`,
      remediation_step: ownerStepOf(id)
    }))

// ─── red: array_empty ────────────────────────────────────────────

/** `label` là khoá máy (ghi vào `target_id`); `name` là chữ cho người đọc trong `message`. */
const PROTECTED_ARRAYS: readonly { label: string; name: string; count: (s: Spine) => number; section: string; step: string }[] = [
  { label: "actors", name: "Danh sách tác nhân", count: (s) => s.actors.length, section: "fixed:2.1", step: "S-3.1" },
  { label: "actors[kind=human]", name: "Danh sách tác nhân là người", count: (s) => s.actors.filter((a) => a.kind === "human").length, section: "fixed:2.1", step: "S-3.1" },
  { label: "screens", name: "Danh sách màn hình", count: (s) => s.screens.length, section: "fixed:3.1.2", step: "S-4.1" },
  { label: "entities", name: "Danh sách thực thể dữ liệu", count: (s) => s.entities.length, section: "fixed:3.1.5", step: "S-4.5" },
  { label: "use_cases", name: "Danh sách use case", count: (s) => s.use_cases.length, section: "fixed:2.2.2", step: "S-3.2" },
  { label: "features", name: "Danh sách tính năng", count: (s) => s.features.length, section: "fixed:3.1.2", step: "S-4.1" },
  { label: "functions", name: "Danh sách chức năng", count: (s) => s.functions.length, section: "fixed:3.1.2", step: "S-4.1" },
  { label: "roles", name: "Danh sách vai trò", count: (s) => s.roles.length, section: "fixed:3.1.3", step: "S-3.1" },
  { label: "nfrs[category=reliability]", name: "Yêu cầu độ tin cậy", count: (s) => nfrCount(s, "reliability"), section: "fixed:4.2.2", step: "S-6.3" },
  { label: "nfrs[category=performance]", name: "Yêu cầu hiệu năng", count: (s) => nfrCount(s, "performance"), section: "fixed:4.2.3", step: "S-6.4" },
  { label: "common_requirements", name: "Danh sách yêu cầu chung", count: (s) => s.common_requirements.length, section: "fixed:5.2", step: "S-7.2" }
]

/**
 * FLF-248: danh sách bắt buộc mà `stepId` sở hữu vẫn trống trong `spine`. Luật `array_empty` chỉ bắn SAU khi step
 * chốt (và không waive được) — draft dùng hàm này để bắt lô rỗng ngay lúc model trả về, trước cổng duyệt.
 */
export const emptyProtectedArraysOf = (spine: Spine, stepId: string): { label: string; name: string }[] => {
  const base = stepId.split("@")[0]
  return PROTECTED_ARRAYS.filter((a) => a.step === base && a.count(spine) === 0).map(({ label, name }) => ({ label, name }))
}

const arrayEmpty = (spine: Spine, gate: StepGate): FlagCandidate[] =>
  PROTECTED_ARRAYS.filter((a) => a.count(spine) === 0 && gate.done(a.step)).map((a) => ({
    level: "red",
    rule_id: "array_empty",
    section_id: a.section,
    target_id: a.label,
    message: `${a.name} đang trống`,
    remediation_step: a.step
  }))

// ─── red: dead_reference ─────────────────────────────────────────

const ownerIdOf = (hit: ReferenceHit): string | null => /^\w+\[id=([^\]]+)\]/.exec(hit.ownerPath)?.[1] ?? null

type Where = { section: string; step: string }

const deadReferenceWhere = (spine: Spine, hit: ReferenceHit): Where => {
  const owner = ownerIdOf(hit)
  switch (hit.field.path) {
    case "use_cases[].actor_ids[]":
    case "use_cases[].function_ids[]":
    case "use_cases[].activity_nodes[].lane":
    case "use_cases[].activity_flows[].from":
    case "use_cases[].activity_flows[].to":
      return { section: "fixed:2.2.2", step: "S-3.2" }
    case "use_cases[].includes[]":
    case "use_cases[].extends[]":
      return { section: "fixed:2.2.2", step: "S-3.4" }
    case "screens[].feature_id":
    case "screens[].primary_function_id":
      return { section: "fixed:3.1.4", step: "S-4.4" }
    case "screens[].flow_to[]":
      return { section: "fixed:3.1.1", step: "S-4.2" }
    case "permissions[].screen_id":
    case "permissions[].role_id":
      return { section: "fixed:3.1.3", step: "S-4.3" }
    case "roles[].actor_id":
      return { section: "fixed:3.1.3", step: "S-3.1" }
    case "actors[].parent_id":
      return { section: "fixed:2.1", step: "S-3.1" }
    case "functions[].screen_id":
    case "functions[].feature_id":
      return { section: `function:${owner}`, step: "S-4.1" }
    case "functions[].business_rule_ids[]":
      return { section: `function:${owner}`, step: owner ? functionStep(spine, owner) : "S-5.4" }
    case "entities[].relations[]":
    case "entities[].feature_ids[]":
    case "entities[].transitions[].from":
    case "entities[].transitions[].to":
    case "functions[].interactions[].from":
    case "functions[].interactions[].to":
    case "functions[].component_interactions[].from":
    case "functions[].component_interactions[].to":
      return { section: `function:${owner}`, step: owner ? functionStep(spine, owner) : "S-5.4" }
    case "entities[].transitions[].business_rule_ids[]":
      return { section: "fixed:3.1.5", step: "S-4.5" }
    case "deployment_nodes[].parent_id":
    case "deployment_links[].from":
    case "deployment_links[].to":
      return { section: "fixed:4.1", step: "S-6.1" }
    case "business_rules[].source_validation_ids[]":
      return { section: "fixed:5.1", step: "S-7.1" }
    case "messages[].function_ids[]":
      return { section: "fixed:5.3", step: "S-7.3" }
    case "project.org_groups[].function_ids[]":
      return { section: "fixed:3.1.4", step: "S-4.4" }
    case "diagrams[].owner_id": {
      const d = spine.diagrams.find((x) => x.id === owner)
      return d ? { section: d.section, step: diagramStepIn(spine, d) } : { section: "fixed:I", step: "S-8.2" }
    }
    case "addendum[].target_section":
      return { section: "fixed:5.4", step: "B-2.2" }
    case "flags[].section_id":
      return { section: "fixed:I", step: "S-9.5" }
    case "assumptions[].path": {
      const a = spine.assumptions.find((x) => x.id === owner)
      return { section: "fixed:5.4", step: a?.origin_step_id ?? "S-9.1" }
    }
    case "sections[].id":
      return { section: "fixed:I", step: "S-8.2" }
    default:
      // progress.screen_cursor, progress.screen_queue[], steps[].id
      return { section: "fixed:3.1.2", step: "S-5.1" }
  }
}

const deadReference = (spine: Spine): FlagCandidate[] =>
  findDeadReferences(spine).map((hit) => {
    const where = deadReferenceWhere(spine, hit)
    return {
      level: "red",
      rule_id: "dead_reference",
      section_id: where.section,
      target_id: hit.refPath,
      message: `${pathLabel(hit.refPath)}: tham chiếu tới ${hit.target === "section_key" ? quotedSectionLabel(hit.targetId, spine) : `"${hit.targetId}"`} không còn tồn tại`,
      remediation_step: where.step
    }
  })

// ─── red: diagram, nfr, S-9 ──────────────────────────────────────

/**
 * Hình PlantUML đang được in (§4.13): loại sơ đồ còn ảnh gốc của người dùng thì PlantUML loại đó không in ⇒ lỗi vẽ / hình
 * cũ của nó không phải lỗi của tài liệu (độ lệch của ảnh gốc do `original_diagram_stale` báo).
 */
const printedDiagrams = (spine: Spine): Spine["diagrams"] => {
  const kept: ReadonlySet<string> = keptOriginalKinds(spine)
  return kept.size ? spine.diagrams.filter((d) => !kept.has(diagramKey(d))) : spine.diagrams
}

const renderError = (spine: Spine): FlagCandidate[] =>
  printedDiagrams(spine)
    .filter((d) => d.render_status === "error")
    .map((d) => ({
      level: "red",
      rule_id: "render_error",
      section_id: d.section,
      target_id: d.id,
      message: `${capitalize(diagramLabel(d, spine))} vẽ lỗi${d.error ? `: ${d.error}` : ""}`,
      remediation_step: diagramStepIn(spine, d)
    }))

/**
 * Một hình mỗi target (kind + owner): hình lớn được tách phần (`D02`, `D02-2`, …) cùng chung dữ liệu nguồn nên lệch cùng
 * lúc, và "Vẽ lại" vẽ cả target — một cờ là đủ (FLF-296). Giữ phần đầu: id không hậu tố, như `diagram.service.assignIds`.
 */
const onePerTarget = (diagrams: Spine["diagrams"]): Spine["diagrams"] => {
  const first = new Map<string, Spine["diagrams"][number]>()
  for (const d of [...diagrams].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const key = `${d.kind}|${d.owner_id ?? ""}`
    const kept = first.get(key)
    if (!kept || (/-\d+$/.test(kept.id) && !/-\d+$/.test(d.id))) first.set(key, d)
  }
  return diagrams.filter((d) => first.get(`${d.kind}|${d.owner_id ?? ""}`) === d)
}

/**
 * FLF-418: dự án chọn mức thành phần mà function có sơ đồ tuần tự chưa có `component_interactions` ⇒ hình đó tạm vẽ mức
 * hệ thống. Cờ vàng (không chặn ký) mở lại S-5.4 của màn để sinh bổ sung.
 */
const sequenceComponentMissing = (spine: Spine, context: RenderContext = {}): FlagCandidate[] => {
  if (context.sequenceLevel !== "component") return []
  return spine.functions
    .filter((fn) => needsSequence(fn, spine.actors) && !hasComponentSequence(fn))
    .map((fn) => ({
      level: "yellow" as const,
      rule_id: "sequence_component_missing",
      section_id: `function:${fn.id}`,
      target_id: fn.id,
      message: `Chức năng "${fn.name}" chưa có tương tác giữa các thành phần - sơ đồ tuần tự đang vẽ ở mức hệ thống, sinh lại chi tiết chức năng để vẽ mức thành phần`,
      remediation_step: functionStep(spine, fn.id)
    }))
}

const diagramStale = (spine: Spine, context: RenderContext = {}): FlagCandidate[] =>
  onePerTarget(
    printedDiagrams(spine)
      .filter((d) => d.render_status === "ok" && !UNHASHED_SOURCE_HASHES.has(d.source_hash))
      .filter((d) => d.source_hash !== renderedDiagramHash(spine, d, undefined, context))
  )
    .map((d) => ({
      level: "red",
      rule_id: "diagram_stale",
      section_id: d.section,
      target_id: d.id,
      message: `${capitalize(diagramLabel(d, spine))} không còn khớp dữ liệu, cần vẽ lại`,
      remediation_step: diagramStepIn(spine, d)
    }))

/**
 * Sơ đồ gốc của người dùng (§4.13) không còn khớp dữ liệu — vd CR thêm use case mà người duyệt từ chối vẽ lại hình.
 * Vàng: hình vẫn là hình của người dùng, chỉ nhắc; tạo CR nhắm mục đó sẽ có vị trí "vẽ lại hình".
 */
const originalDiagramStale = (spine: Spine): FlagCandidate[] =>
  keptOriginalDiagrams(spine)
    .filter((k) => isOriginalStale(spine, k.diagram))
    .map((k) => ({
      level: "yellow",
      rule_id: "original_diagram_stale",
      section_id: originalSectionOf(k.diagram),
      target_id: k.custom_id,
      message: `${ORIGINAL_DIAGRAM_LABELS[k.diagram.kind]} (hình gốc của tài liệu) không còn khớp dữ liệu - tạo change request để vẽ lại bằng FlintFlow`,
      remediation_step: RENDER_STEP[k.diagram.kind]
    }))

/**
 * Ảnh use case gốc (FLF-511, chỗ có `members`) không thể hiện use case có trong mô tả — vd file mang ảnh cũ hơn bảng use case.
 * FlintFlow không tự vẽ thêm hình khi chưa có change request (bản 0.1 giữ đúng file): chỉ nhắc vàng, người dùng tạo CR nếu cần
 * vẽ bổ sung. Luật riêng `original_diagram_incomplete` — khác `original_diagram_stale` (ảnh lệch dữ liệu của chính nó); một cờ cho
 * cả bộ ảnh, đặt ở chỗ use case cuối cùng. Chỉ khi còn ít nhất một ảnh gốc: chỗ đã bị CR bỏ ảnh thì FlintFlow vẽ lại, không còn gì để nhắc.
 */
const originalUseCasesMissing = (spine: Spine, stale: readonly FlagCandidate[]): FlagCandidate[] => {
  const slots = originalSlots(spine).filter((s) => s.role === "usecase" && s.members !== null)
  if (!slots.some((s) => s.imageRef)) return []
  const covered = new Set(slots.flatMap((s) => s.members ?? []))
  const missing = spine.use_cases.filter((u) => !covered.has(u.id))
  const target = slots[slots.length - 1].customId
  if (missing.length === 0 || stale.some((f) => f.target_id === target)) return []
  const shown = missing.slice(0, 3).map((u) => `"${u.name.trim()}"`).join(", ")
  const more = missing.length > 3 ? ` và ${missing.length - 3} use case khác` : ""
  return [{
    level: "yellow",
    rule_id: "original_diagram_incomplete",
    section_id: ORIGINAL_DIAGRAM_SECTION.usecase,
    target_id: target,
    message: `${ORIGINAL_DIAGRAM_LABELS.usecase} (hình gốc của tài liệu) chưa thể hiện ${missing.length} use case có trong mô tả: ${shown}${more} - tạo change request nếu cần vẽ bổ sung`,
    remediation_step: RENDER_STEP.usecase
  }]
}

const withOriginalUseCasesMissing = (spine: Spine, stale: FlagCandidate[]): FlagCandidate[] => [...stale, ...originalUseCasesMissing(spine, stale)]

const escapeRegex = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

const mentionsToken = (text: string, token: string): boolean =>
  token.trim().length > 0 && new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(token.trim())}(?![\\p{L}\\p{N}])`, "iu").test(text)

/** Khoá so mã (như `idKey` của import): `UC-01` = `UC01` = `uc 1` — id Spine giữ dạng tài liệu (FLF-361). */
const codeKey = (id: string): string => id.trim().toUpperCase().replace(/[-_\s]+/g, "").replace(/(^|\D)0+(?=\d)/g, "$1")

/** Chữ có nhắc mã `id` không, chấp nhận mọi cách viết (`UC-01`, `UC01`, `UC 1`). */
const mentionsCode = (text: string, id: string): boolean => {
  const m = /^([A-Za-z]+)[-_\s]?0*(\d.*)$/.exec(id.trim())
  if (!m) return mentionsToken(text, id)
  return new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(m[1])}[-_ ]?0*${escapeRegex(m[2])}(?![\\p{L}\\p{N}])`, "iu").test(text)
}

const partText = (blocks: readonly { kind: string; text: string; rows: string[][] | null }[]): string =>
  blocks.map((b) => (b.kind === "table" ? (b.rows ?? []).map((r) => r.join(" ")).join("\n") : b.text)).join("\n")

/**
 * FLF-366: văn xuôi in nguyên văn file gốc không có trong Spine nên CR không tự sửa được — đoạn còn in nguyên văn mà nhắc
 * tới tên / mã của phần tử đã đổi tên hay bị xoá so với lúc import ⇒ cờ vàng để người dùng tự xem lại đoạn đó. Một cờ cho
 * mỗi (mục, phần tử).
 */
export const originalTextMentionsChanged = (spine: Spine, records: readonly SectionSegments[]): FlagCandidate[] => {
  const out: FlagCandidate[] = []
  for (const r of records) {
    for (const part of r.parts) {
      if (part.kind === "heading") continue
      const blocks = part.kind === "original" ? spine.custom_sections.find((c) => c.id === part.custom_id)?.blocks : isVerbatim(spine, part) ? part.blocks : undefined
      if (!blocks?.length) continue
      const text = partText(blocks)
      for (const m of part.mentions) {
        const list = (spine as unknown as Record<string, unknown>)[m.array]
        const el = Array.isArray(list) ? (list as { id?: string; name?: string }[]).find((x) => typeof x.id === "string" && codeKey(x.id) === codeKey(m.id)) : undefined
        const renamed = !!el && m.name !== null && typeof el.name === "string" && el.name !== m.name
        if (el && !renamed) continue
        const token = m.name ?? m.id
        if (!(m.name !== null ? mentionsToken(text, token) : mentionsCode(text, m.id))) continue
        out.push({
          level: "red",
          rule_id: "original_text_mentions_changed",
          section_id: r.section_id,
          target_id: m.path,
          message: `Đoạn văn giữ nguyên từ file gốc ở ${quotedSectionLabel(r.section_id, spine)} nhắc tới "${token}" - ${el ? `phần tử này đã đổi tên thành "${el.name}"` : "phần tử này đã bị xoá"}; sửa đoạn văn bằng change request`,
          remediation_step: ownerStepOf(r.section_id, spine)
        })
      }
    }
  }
  return out
}

/**
 * Nhóm NFR bắt buộc có số đo + ngưỡng. `availability` (29148) chỉ soi hàng ĐÃ có: không bắt buộc có hàng availability, kẻo
 * mọi dự án cũ (chốt S-6.3 khi chưa có nhóm này) bỗng đỏ ở bước ký bản.
 */
const NUMERIC_NFR_CATEGORIES = ["reliability", "performance", "availability"] as const

const nfrMissingNumber = (spine: Spine, gate: StepGate): FlagCandidate[] =>
  NUMERIC_NFR_CATEGORIES.flatMap((category): FlagCandidate[] => {
    const { section, step } = NFR_SECTION[category]
    const items = spine.nfrs.filter((n) => n.category === category)
    if (items.length === 0) {
      if (category === "availability") return []
      // "Chưa có NFR nào" là luật "chưa có X" ⇒ qua cổng. Nhánh dưới soi NFR ĐÃ có mà thiếu số đo —
      // dữ liệu đã nằm đó thì thiếu số là lỗi thật, không phụ thuộc bước nào chốt chưa.
      return gate.done(step)
        ? [{ level: "red" as const, rule_id: "nfr_missing_number", section_id: section, target_id: null, message: `Chưa có yêu cầu ${NFR_CATEGORY_LABELS[category]} nào`, remediation_step: step }]
        : []
    }
    return items
      .filter((n) => !n.metric || !n.threshold)
      .map((n) => ({
        level: "red" as const,
        rule_id: "nfr_missing_number",
        section_id: section,
        target_id: n.id,
        message: `Yêu cầu ${NFR_CATEGORY_LABELS[category]} ${quotedStatement(n)} thiếu chỉ số đo / ngưỡng`,
        remediation_step: step
      }))
  })

/**
 * Giả định chưa xác nhận. `remediation_step` phải là step **xử lý được** cờ, không phải step đã sinh ra nó:
 * chỉ S-9.2 (Assumption Sweep) mới đổi được `status` sang `confirmed`. Trước đây trỏ `origin_step_id` nên UI
 * mời "mở lại <step sinh ra giả định>" — chạy lại bao nhiêu lần cũng không đóng được cờ, mà mỗi vòng đốt một
 * phần trần 8 lượt gọi/step cho tới khi CALL_LIMIT (gặp thật 2026-09-20, L11c). Step sinh ra không in vào `message` (mã step không phải chữ cho người đọc).
 */
const ASSUMPTION_SWEEP_STEP = "S-9.2"

/**
 * FLF-480: câu cờ gọi yêu cầu bằng câu trích ngắn của nó ("N01 chưa ghi nguồn" lộ mã nội bộ). Không có câu thì dùng mã
 * (mã tài liệu như `BR-75` người đọc thấy trong tài liệu).
 */
const quotedStatement = (el: { id: string; statement?: string }): string => {
  const text = el.statement?.trim()
  return text ? `"${shortQuote(text)}"` : el.id
}

const unconfirmedAssumption = (spine: Spine): FlagCandidate[] =>
  spine.assumptions
    .filter((a) => a.status === "unconfirmed")
    .map((a) => ({
      level: "red",
      rule_id: "unconfirmed_assumption",
      section_id: sectionsOfPath(spine, a.path).owner[0] ?? "fixed:5.4",
      target_id: a.id,
      message: `Giả định chưa được xác nhận: ${a.statement}`,
      remediation_step: ASSUMPTION_SWEEP_STEP
    }))

/**
 * BUG-14: user sửa hoặc bác bỏ một giả định, nhưng thứ ĐƯỢC SINH RA TỪ nó không đổi theo — lượt test có
 * AS28 sửa thành uptime 99% trong khi NFR N08 vẫn ghi ≥ 99.5%, và bản ký xuất ra mang số sai.
 *
 * Liên kết đã có sẵn: `assumptions[].path` trỏ đúng field mà giả định đang đỡ. Nếu giả định được sửa
 * (statement/status) SAU lần cuối field đó được ghi, thì field đang lạc hậu so với quyết định mới.
 */
const derivedFromChangedAssumption = (
  spine: Spine,
  changes: (Pick<Change, "seq" | "path" | "before" | "value" | "step_id"> & { txn?: string })[]
): FlagCandidate[] => {
  const lastChange = (prefix: string) => {
    let last: (typeof changes)[number] | undefined
    for (const c of changes) if ((c.path === prefix || c.path.startsWith(`${prefix}.`) || c.path.startsWith(`${prefix}[`)) && c.seq > (last?.seq ?? 0)) last = c
    return last
  }
  const lastSeqByPrefix = (prefix: string): number => lastChange(prefix)?.seq ?? 0

  return spine.assumptions.flatMap((assumption): FlagCandidate[] => {
    if (tryResolve(spine, assumption.path) === null) return []
    // Xác nhận một giả định là DUYỆT nội dung đang có, không phải đổi nó — chỉ "sửa statement" hoặc "bác
    // bỏ" mới làm field dẫn xuất lạc hậu. Tính cả lượt xác nhận thì bấm "Đúng hết" ở S-9.1 đẻ ra đúng
    // bằng ấy cờ vàng vô nghĩa.
    const rejectedAt = assumption.status === "rejected" ? lastSeqByPrefix(`assumptions[id=${assumption.id}].status`) : 0
    const statementChange = lastChange(`assumptions[id=${assumption.id}].statement`)
    const decidedAt = Math.max(statementChange?.seq ?? 0, rejectedAt)
    if (decidedAt === 0) return []
    // Câu chữ được viết lại (model, bản dịch) rồi user mới xác nhận ở một lượt SAU ⇒ user đã duyệt câu mới cạnh field đang
    // có (E2E FAP #21: AS08/AS28 khớp nội dung mà vẫn cờ vàng). User tự sửa giả định thì sửa + xác nhận cùng một txn — đó
    // vẫn là thay đổi quyết định, field dẫn xuất phải theo.
    const confirmChange = lastChange(`assumptions[id=${assumption.id}].status`)
    if (
      assumption.status === "confirmed" &&
      statementChange &&
      confirmChange &&
      confirmChange.seq > statementChange.seq &&
      (confirmChange.txn === undefined || confirmChange.txn !== statementChange.txn)
    ) {
      return []
    }
    const targetAt = lastSeqByPrefix(assumption.path)
    if (targetAt >= decidedAt) return []
    const verb = assumption.status === "rejected" ? "bị bác bỏ" : "được sửa"
    return [
      {
        level: "yellow",
        rule_id: "derived_from_changed_assumption",
        section_id: sectionsOfPath(spine, assumption.path).owner[0] ?? "fixed:5.4",
        target_id: assumption.id,
        // Lời cho user (hiện ở cổng duyệt): câu tiếng Việt của giả định, không mã, không chữ "giả định"
        message: `Điều tôi tạm hiểu ${verb} ("${assumption.statement_vi ?? assumption.statement}") nhưng ${pathLabel(assumption.path)} chưa cập nhật theo`,
        remediation_step: ownerStepOf(sectionsOfPath(spine, assumption.path).owner[0] ?? "fixed:5.4", spine)
      }
    ]
  })
}

/**
 * Bước sở hữu đang chờ duyệt lại (`revision_requested`) — đích của "Duyệt lại ở …". Section nhiều chủ (§2.2.2: S-3.2…S-3.5)
 * mà trỏ về chủ đầu tiên đã accepted thì user chạy lại nhầm bước: ghi đè nội dung, làm thêm mục khác "cũ", còn cờ vẫn nguyên
 * (E2E FAP #18).
 */
const awaitingOwnerOf = (sectionId: string, spine: Spine): string => {
  const owners = stepsOf(sectionId, spine)
  return owners.find((id) => spine.steps.find((s) => s.id === id)?.status === "revision_requested") ?? ownerStepOf(sectionId, spine)
}

const sectionsAtBaseline = (spine: Spine, changes: Pick<Change, "seq" | "path" | "before" | "value" | "step_id">[]): FlagCandidate[] => {
  const states = computeSectionStates(spine, changes).filter((s) => s.required && !s.derived)
  return [
    ...states
      .filter((s) => s.status === "stale")
      .map((s) => ({
        level: "yellow" as const,
        rule_id: "section_stale_at_baseline",
        section_id: s.id,
        target_id: null,
        message: `Nội dung ${quotedSectionLabel(s.id, spine)} đã cũ so với dữ liệu nó phụ thuộc`,
        remediation_step: ownerStepOf(s.id, spine)
      })),
    ...states
      .filter((s) => s.awaiting_reaccept)
      .map((s) => ({
        level: "yellow" as const,
        rule_id: "section_awaiting_reaccept",
        section_id: s.id,
        target_id: null,
        message: `Bước soạn ${quotedSectionLabel(s.id, spine)} đã mở lại - chạy lại bước đó rồi duyệt để gỡ`,
        remediation_step: awaitingOwnerOf(s.id, spine)
      }))
  ]
}

/** Thứ tự phase để biết vòng S-5 đã đi qua chưa (không import step-registry: module này thuần trên Spine). */
const PHASE_ORDER = ["B-0", "B-1", "S-1", "B-2", "S-2", "S-3", "S-4", "S-5", "S-6", "S-7", "S-8", "S-9"] as const

const pastLoopPhase = (spine: Spine): boolean => {
  const index = PHASE_ORDER.indexOf((spine.progress.current_phase ?? "") as (typeof PHASE_ORDER)[number])
  return index > PHASE_ORDER.indexOf("S-5")
}

/**
 * BUG-03: màn bị để trống (`placeholder`) mà KHÔNG đi qua cổng S-5.1 của chính nó ⇒ không ai chủ động
 * quyết để lại màn đó. Trước đây màn như vậy lặng lẽ rơi khỏi hàng đợi: §3.2.1 chỉ còn tiêu đề, không cờ
 * nào bắt, và panel Tiến độ khoá luôn 5 step của nó. Cờ vàng (không chặn ký) kèm `remediation_step` mở lại
 * được vòng S-5 của màn.
 */
const screenPlaceholder = (spine: Spine, atBaseline: boolean): FlagCandidate[] => {
  if (!atBaseline && !pastLoopPhase(spine)) return []
  const decided = new Set(
    spine.steps.filter((st) => st.status === "accepted" && st.id.startsWith("S-5.1@")).map((st) => st.id.slice("S-5.1@".length))
  )
  return spine.screens
        .filter((s) => s.detail_status === "placeholder" && !decided.has(s.id))
        .map((s) => ({
          level: "yellow" as const,
          rule_id: "screen_placeholder",
          section_id: s.primary_function_id ? `function:${s.primary_function_id}` : "fixed:3.1.2",
          target_id: s.id,
          message: `Màn hình "${s.name}" bị để trống mà chưa ai chốt - mở lại để mô tả, hoặc chốt "để sau" kèm lý do`,
          remediation_step: `S-5.1@${s.id}`
        }))
}

/**
 * BUG-12: function NỀN (không thuộc màn nào, do S-4.4 sinh: nhắc lịch, nhả giữ chỗ, no-show, webhook) mà
 * không use case nào tham chiếu — thường là thiếu hẳn use case cho một cơ chế chạy theo lịch, nên §2.2
 * không hề nhắc tới nó. Function của màn không tính: chúng đã hiện trong mô tả màn.
 */
const functionWithoutUseCase = (spine: Spine, gate: StepGate): FlagCandidate[] => {
  if (!gate.done(GATE_STEP.function_without_uc)) return []
  const used = new Set(spine.use_cases.flatMap((u) => u.function_ids))
  return spine.functions
    .filter((f) => f.screen_id === null && !used.has(f.id) && !isTemplateFrame(f))
    .map((f) => ({
      level: "yellow" as const,
      rule_id: "function_without_uc",
      section_id: `function:${f.id}`,
      target_id: f.id,
      message: `Chức năng nền "${f.name}" không thuộc use case nào - thiếu use case (vd cơ chế chạy theo lịch) hay thiếu liên kết?`,
      remediation_step: "S-3.2"
    }))
}

const screenPendingAtBaseline = (spine: Spine): FlagCandidate[] =>
  spine.screens
    .filter((s) => s.detail_status === "pending")
    .map((s) => ({
      level: "red",
      rule_id: "screen_pending_at_baseline",
      section_id: s.primary_function_id ? `function:${s.primary_function_id}` : "fixed:3.1.2",
      target_id: s.id,
      message: `Màn hình "${s.name}" chưa được mô tả chi tiết`,
      remediation_step: `S-5.1@${s.id}`
    }))

/** ERD rời chặn ký baseline: cùng điều kiện `orphan_entity` (vàng lúc soạn), lên đỏ ở S-9. */
const orphanEntityAtBaseline = (spine: Spine): FlagCandidate[] =>
  orphanEntities(spine).map(({ entity, why }) => ({
    level: "red",
    rule_id: "orphan_entity_at_baseline",
    section_id: "fixed:3.1.5",
    target_id: entity.id,
    message: `Entity "${entity.name}" ${why}, không ký baseline được`,
    remediation_step: "S-4.5"
  }))

/**
 * ERD phải là MỘT khối liên thông (quan hệ xét vô hướng, tự thân không tính). Khối chính là khối đông nhất, hoà
 * thì khối chứa id nhỏ nhất; mọi entity ngoài khối chính là mồ côi — đứng một mình hoặc thuộc một cụm tách rời.
 */
export const orphanEntities = (spine: Spine): { entity: Spine["entities"][number]; why: string }[] => {
  if (spine.entities.length < 2) return []
  const ids = new Set(spine.entities.map((e) => e.id))
  const adjacent = new Map<string, Set<string>>([...ids].map((id) => [id, new Set<string>()]))
  for (const e of spine.entities) {
    for (const t of e.relations) {
      if (t === e.id || !ids.has(t)) continue
      adjacent.get(e.id)!.add(t)
      adjacent.get(t)!.add(e.id)
    }
  }
  const componentOf = new Map<string, number>()
  const sizes: number[] = []
  for (const start of [...ids].sort()) {
    if (componentOf.has(start)) continue
    const c = sizes.length
    const queue = [start]
    componentOf.set(start, c)
    for (let i = 0; i < queue.length; i++) {
      for (const next of adjacent.get(queue[i])!) {
        if (componentOf.has(next)) continue
        componentOf.set(next, c)
        queue.push(next)
      }
    }
    sizes.push(queue.length)
  }
  // Duyệt theo id tăng dần ⇒ khi hoà, khối đánh số trước (chứa id nhỏ nhất) thắng
  const main = sizes.indexOf(Math.max(...sizes))
  return spine.entities
    .filter((e) => componentOf.get(e.id) !== main)
    .map((e) => ({
      entity: e,
      why:
        adjacent.get(e.id)!.size === 0
          ? "không có quan hệ với entity nào"
          : `thuộc một cụm ${sizes[componentOf.get(e.id)!]} entity tách khỏi phần còn lại của ERD`
    }))
}

/**
 * Màn mồ côi chặn ký baseline: cùng điều kiện `orphan_screen` + `screen_no_actor` (vàng lúc soạn), lên đỏ ở S-9. Câu cờ theo
 * đúng lý do (FLF-428): màn không ai dùng mà vẫn có trong luồng thì không nói "không nằm trong luồng".
 */
const orphanScreenAtBaseline = (spine: Spine): FlagCandidate[] =>
  // Một cờ đỏ mỗi màn (target_id là khoá cờ); màn dính cả hai lý do ⇒ lấy lý do luồng (mục kê trước)
  orphanScreens(spine)
    .filter((o, i, all) => all.findIndex((x) => x.screen.id === o.screen.id) === i)
    .map(({ screen, why, cause }) => ({
    level: "red",
    rule_id: "orphan_screen_at_baseline",
    section_id: cause === "no_actor" ? "fixed:3.1.3" : "fixed:3.1.1",
    target_id: screen.id,
    message:
      cause === "no_actor"
        ? `Màn hình "${screen.name}" chưa có tác nhân nào dùng, chưa chốt bản được: ${why}`
        : `Màn hình "${screen.name}" không nằm trong luồng nào, chưa chốt bản được: ${why}`,
    remediation_step: cause === "no_actor" ? "S-4.3" : "S-4.2"
  }))

/**
 * Actor người của use case phải có ít nhất một quyền (`permissions[]`) trên màn của mỗi chức năng use case dùng, qua role gắn
 * actor đó, actor con (thừa kế use case của cha) hoặc actor cha (role của cha áp cho con). Bỏ qua khi ma trận quyền còn trống
 * (`array_empty` lo), chức năng không có màn, hay actor không có role nào (không có dữ liệu để kiểm). Một cờ mỗi
 * (use case, actor, màn); `target_id` = use case.
 */
export const usecaseActorNoPermission = (spine: Spine): FlagCandidate[] => {
  if (spine.permissions.length === 0) return []
  const actorById = new Map(spine.actors.map((a) => [a.id, a]))
  const related = (actorId: string): Set<string> => {
    const out = new Set<string>([actorId])
    // actor cha (đi lên), có chặn vòng
    for (let cur = actorById.get(actorId)?.parent_id ?? null; cur && !out.has(cur); cur = actorById.get(cur)?.parent_id ?? null) out.add(cur)
    // actor con (đi xuống)
    const queue = [actorId]
    while (queue.length > 0) {
      const id = queue.shift()!
      for (const a of spine.actors) if (a.parent_id === id && !out.has(a.id)) { out.add(a.id); queue.push(a.id) }
    }
    return out
  }
  const rolesOfActor = (actorIds: Set<string>) => new Set(spine.roles.filter((r) => r.actor_id && actorIds.has(r.actor_id)).map((r) => r.id))
  const screenRoles = new Map<string, Set<string>>()
  for (const p of spine.permissions) screenRoles.set(p.screen_id, (screenRoles.get(p.screen_id) ?? new Set()).add(p.role_id))
  const fnById = new Map(spine.functions.map((f) => [f.id, f]))
  const screenById = new Map(spine.screens.map((s) => [s.id, s]))

  const out: FlagCandidate[] = []
  const seen = new Set<string>()
  for (const uc of spine.use_cases) {
    for (const actorId of uc.actor_ids) {
      const actor = actorById.get(actorId)
      if (!actor || actor.kind !== "human") continue
      const roles = rolesOfActor(related(actorId))
      if (roles.size === 0) continue
      for (const fnId of uc.function_ids) {
        const screenId = fnById.get(fnId)?.screen_id
        const screen = screenId ? screenById.get(screenId) : undefined
        if (!screen) continue
        const key = `${uc.id}|${actorId}|${screen.id}`
        if (seen.has(key)) continue
        seen.add(key)
        if ([...(screenRoles.get(screen.id) ?? [])].some((r) => roles.has(r))) continue
        out.push({
          level: "red",
          rule_id: "usecase_actor_no_permission",
          section_id: "fixed:3.1.3",
          target_id: uc.id,
          message: `Use case "${uc.name}" có tác nhân "${actor.name}", nhưng phân quyền không cho vai trò nào của "${actor.name}" dùng màn hình "${screen.name}" của use case này. Thêm quyền trên màn, hoặc bỏ tác nhân khỏi use case.`,
          remediation_step: "S-4.3"
        })
      }
    }
  }
  return out
}

// ─── yellow ──────────────────────────────────────────────────────

/**
 * Màn mồ côi: không actor người nào dùng (khi đã có liên kết màn ↔ actor — `cause: "no_actor"`, sửa ở phân quyền §3.1.3), hoặc
 * đứng riêng trong luồng (khi đã có cạnh `flow_to` — `cause: "flow"`, §3.1.1): không cạnh vào lẫn ra, hay popup không có màn nào mở.
 */
export type OrphanScreenCause = "no_actor" | "flow"
export const orphanScreens = (spine: Spine): { screen: Spine["screens"][number]; why: string; cause: OrphanScreenCause }[] => {
  const actorsOf = screenActorMap(spine)
  const linked = hasScreenActorLinks(actorsOf)
  const ids = new Set(spine.screens.map((s) => s.id))
  const edges = spine.screens.flatMap((s) => s.flow_to.filter((e) => ids.has(e.to) && e.to !== s.id).map((e) => [s.id, e.to] as const))
  const hasFlow = spine.screens.length > 1 && edges.length > 0
  const incoming = new Set(edges.map(([, to]) => to))
  const outgoing = new Set(edges.map(([from]) => from))

  // Một màn có thể dính cả hai lý do (đứng riêng trong luồng **và** không ai dùng) ⇒ hai mục, mỗi mục một câu đúng lý do
  return spine.screens.flatMap((screen) => {
    const out: { screen: Spine["screens"][number]; why: string; cause: OrphanScreenCause }[] = []
    if (hasFlow && !incoming.has(screen.id)) {
      if (screen.is_popup) out.push({ screen, why: "popup không có màn nào mở tới", cause: "flow" })
      else if (!outgoing.has(screen.id)) out.push({ screen, why: "không có màn nào chuyển tới và màn không chuyển đi đâu", cause: "flow" })
    }
    if (linked && (actorsOf.get(screen.id) ?? []).length === 0) {
      out.push({ screen, why: "màn không có trong bảng phân quyền và không có chức năng nào của use case trên màn", cause: "no_actor" })
    }
    return out
  })
}

/**
 * Chế độ 3 — business-flow 2.10 "mẫu bắt buộc = chỉ mẫu đó, không thêm phần": mục FlintFlow bắt buộc có dữ liệu trong
 * Spine mà mẫu không có heading ⇒ dữ liệu không in vào tài liệu (renderer `fixedTemplate`), báo cờ vàng. Mục riêng của
 * mẫu (`custom:<id>` trong layout, có tiêu đề) chưa có chữ thật (chỉ chữ hướng dẫn `[…]` / trống) ⇒ cờ vàng.
 */
/** Luật "mục bắt buộc còn trống / cũ" — với mẫu bắt buộc chỉ áp lên mục của mẫu (mục FPT ngoài mẫu không in, không đòi). */
const SECTION_SCOPED_RULES: ReadonlySet<string> = new Set(["section_empty", "array_empty", "section_stale_at_baseline", "section_awaiting_reaccept", "content_type_missing"])
/**
 * Cờ sơ đồ (vẽ lỗi / cũ) của mục mẫu không có chỗ in (mẫu công ty không có Use Case Diagram, ERD…): sơ đồ không vào tài liệu
 * ⇒ không đòi vẽ lại, không chặn release — change request cũng không sửa được mục mẫu không có.
 */
const DIAGRAM_RULES: ReadonlySet<string> = new Set(["render_error", "diagram_stale"])
const outsideTemplate = (c: FlagCandidate, layout: ReadonlySet<string> | undefined): boolean =>
  !!layout && !layout.has(c.section_id) &&
  ((SECTION_SCOPED_RULES.has(c.rule_id) && c.section_id.startsWith("fixed:")) ||
    (DIAGRAM_RULES.has(c.rule_id) && /^(fixed|function|feature):/.test(c.section_id)))

/** FLF-455: cờ của luật theo mục riêng nằm trên mục Ngoài phạm vi ⇒ bỏ (không kiểm mục đó). */
const OUT_OF_SCOPE_FILTERED_RULES: ReadonlySet<string> = new Set(["template_section_empty", "original_text_mentions_changed"])
const inOutOfScopeSection = (c: FlagCandidate, outOfScope: ReadonlySet<string> | undefined): boolean =>
  !!outOfScope?.size && OUT_OF_SCOPE_FILTERED_RULES.has(c.rule_id) && outOfScope.has(c.section_id)

/** Mục riêng có chữ thật (không chỉ hướng dẫn / ô trống) hoặc có phần tử Spine qua slice. */
const customSectionHasContent = (c: Spine["custom_sections"][number], filled: ReadonlySet<string>): boolean =>
  filled.has(`custom:${c.id}`) || c.blocks.some((b) => b.image_ref || (b.kind === "table" ? tableBodyHasRealText(b.rows) : isRealText(b.text)))

const fixedTemplateGaps = (
  spine: Spine,
  layout: ReadonlySet<string>,
  wrappers: ReadonlySet<string> = new Set(),
  filled: ReadonlySet<string> = new Set(),
  missing: ReadonlySet<string> = new Set(),
  kept: ReadonlySet<string> = new Set()
): FlagCandidate[] => {
  const ieee29148 = isIeee29148Layout(layout)
  const hasAvailability = spine.nfrs.some((n) => n.category === "availability")
  /** Heading Availability riêng của khung 29148: in NFR availability của Spine, có NFR thì không trống; chưa có thì bước NFR soạn. */
  const availabilityHeading = (c: Spine["custom_sections"][number]): boolean => holdsAvailabilityNfrs(c.heading, ieee29148)
  return [
  ...REQUIRED_FIXED_SECTION_IDS.filter((id) => !layout.has(id) && !kept.has(id) && !DERIVED_SECTION_IDS.has(id) && sectionHasData(spine, id) === true).map(
    (id): FlagCandidate => ({
      level: "yellow",
      rule_id: "template_section_absent",
      section_id: id,
      target_id: null,
      message: `Mẫu bắt buộc không có mục ${quotedSectionLabel(id, spine)} - dữ liệu của mục này không in vào tài liệu`,
      remediation_step: ownerStepOf(id, spine)
    })
  ),
  ...spine.custom_sections
    .filter(
      (c) =>
        layout.has(`custom:${c.id}`) &&
        !missing.has(`custom:${c.id}`) &&
        !wrappers.has(`custom:${c.id}`) &&
        !filled.has(`custom:${c.id}`) &&
        c.heading.trim() &&
        // Danh mục hình / bảng: bản in tự dựng từ tên hình / tên bảng của tài liệu (như Record of Changes) — trống không phải gap
        !isFigureTableListHeading(c.heading) &&
        !(hasAvailability && availabilityHeading(c)) &&
        // Bảng: bỏ hàng tiêu đề cột — bảng mẫu chỉ có tiêu đề + hàng chỗ trống vẫn là mục trống
        !c.blocks.some((b) => b.image_ref || (b.kind === "table" ? tableBodyHasRealText(b.rows) : isRealText(b.text)))
    )
    .map(
      (c): FlagCandidate => ({
        level: "red",
        rule_id: "template_section_empty",
        section_id: `custom:${c.id}`,
        target_id: null,
        message: `Mục "${c.heading.trim()}" của mẫu chưa có nội dung`,
        remediation_step: availabilityHeading(c) ? AVAILABILITY_OWNER_STEP : ownerStepOf(`custom:${c.id}`, spine)
      })
    )
  ]
}

/** Mục cha chỉ chứa mục con (`fixed:3`, `fixed:4.2`…): thiếu cha không phải thiếu nội dung, mục con đã được xét riêng. */
const CONTAINER_SECTION_IDS: ReadonlySet<string> = new Set(FIXED_SECTIONS.flatMap((s) => (s.parent ? [`fixed:${s.parent}`] : [])))

/**
 * Dự án chọn cấu trúc đích = khung của file (không tick "Bổ sung các mục còn thiếu theo mẫu chuẩn FlintFlow"): mục mẫu chuẩn mà
 * khung file không có và chưa có dữ liệu ⇒ một cờ vàng mỗi mục. Mục đã có dữ liệu mà mẫu không in do `template_section_absent` báo.
 */
const standardSectionMissing = (spine: Spine, layout: ReadonlySet<string>, kept: ReadonlySet<string> = new Set()): FlagCandidate[] =>
  REQUIRED_FIXED_SECTION_IDS.filter(
    (id) => !layout.has(id) && !kept.has(id) && !DERIVED_SECTION_IDS.has(id) && !CONTAINER_SECTION_IDS.has(id) && sectionHasData(spine, id) !== true
  ).map(
    (id): FlagCandidate => ({
      level: "yellow",
      rule_id: "standard_section_missing",
      section_id: id,
      target_id: null,
      message: `Mẫu chuẩn FlintFlow có mục ${quotedSectionLabel(id, spine)} nhưng tài liệu của bạn chưa có - bổ sung nếu muốn đủ theo mẫu chuẩn`,
      remediation_step: ownerStepOf(id, spine)
    })
  )

/**
 * Mục của mẫu đích mà lần đổi mẫu để trống đã có chữ thật chưa. Mục riêng đã bị xoá (không còn trong Spine) tính là không cần viết.
 * Mục khung ngoài bảng `SECTION_HAS_DATA`: phần nhỏ của mẫu (`slot:*`) đo bằng dữ liệu của slot; còn lại không đo được ⇒ coi là đã viết.
 */
export const migrationSectionWritten = (spine: Spine, id: string, filled: ReadonlySet<string> = new Set()): boolean => {
  const isCustom = id.startsWith("custom:")
  const custom = isCustom ? spine.custom_sections.find((c) => `custom:${c.id}` === id) : undefined
  if (isCustom && !custom) return true
  const measured = sectionHasData(spine, id) ?? (isContentSlot(id) ? slotHasData(spine, id) : null)
  return custom ? customSectionHasContent(custom, filled) : measured !== null ? measured : id in UNMEASURED_FILL_ARRAYS ? filled.has(id) : true
}

/** Tên mục trong câu cờ: heading của mẫu hiện tại nếu biết (đúng chữ người dùng thấy trong tài liệu), không thì nhãn theo mã mục. */
const migrationSectionName = (id: string, spine: Spine, headings: ReadonlyMap<string, string> | undefined): string => {
  const heading = headings?.get(id)?.trim()
  if (heading) return `Mục "${heading}"`
  const label = quotedSectionLabel(id, spine)
  return id.startsWith("fixed:") ? `Mục ${label}` : capitalize(label)
}

/**
 * Mục của mẫu đích mà lần đổi mẫu để trống (D7) ⇒ `template_section_empty` (cùng luật, câu cờ, cách soạn với mục trống lúc import) tới khi
 * có chữ thật. Mục riêng đo như nhánh import; mục khung đo bằng `SECTION_HAS_DATA` (mục ngoài bảng không soi được ⇒ không cờ).
 */
const migrationMissing = (spine: Spine, missing: ReadonlySet<string>, filled: ReadonlySet<string> = new Set(), headings?: ReadonlyMap<string, string>): FlagCandidate[] =>
  [...missing].flatMap((id): FlagCandidate[] => {
    if (migrationSectionWritten(spine, id, filled)) return []
    // Danh mục hình / bảng của mẫu đích: bản in tự dựng, không phải mục cần viết
    const heading = headings?.get(id) ?? spine.custom_sections.find((c) => `custom:${c.id}` === id)?.heading
    if (heading && isFigureTableListHeading(heading)) return []
    return [{
      level: "red",
      rule_id: "template_section_empty",
      section_id: id,
      target_id: null,
      message: `${migrationSectionName(id, spine, headings)} của mẫu chưa có nội dung`,
      remediation_step: ownerStepOf(id, spine)
    }]
  })

const SECTION_REFERENCE_RE = /(?:\bmục|\bsection)\s+(\d+(?:\.\d+)+)/gi

/** Nội dung của mục riêng còn nhắc "mục x.y" / "section x.y" — số đã theo mẫu cũ, sau đổi mẫu có thể trỏ sai mục. */
export const sectionReferencesOf = (blocks: Spine["custom_sections"][number]["blocks"]): string[] => [...new Set([...partText(blocks).matchAll(SECTION_REFERENCE_RE)].map((m) => m[1]))]

const sectionReferencesAfterMigration = (spine: Spine, baseline?: ReadonlyMap<string, readonly string[]>): FlagCandidate[] =>
  spine.custom_sections.flatMap((c) => {
    const before = baseline?.get(c.id)
    const refs = sectionReferencesOf(c.blocks).filter((r) => !baseline || (before?.includes(r) ?? false))
    return refs.map((ref): FlagCandidate => ({
      level: "yellow",
      rule_id: "section_reference_after_migration",
      section_id: `custom:${c.id}`,
      target_id: ref,
      message: `Nội dung ở "${c.heading.trim()}" nhắc tới mục ${ref} theo đánh số cũ — mẫu mới đã đổi đánh số, kiểm lại tham chiếu`,
      remediation_step: ownerStepOf(`custom:${c.id}`, spine)
    }))
  })

/** Vai trò công khai (chưa đăng nhập) — skill phân quyền màn tự thêm với `actor_id: null`, không gắn tác nhân người nào. */
const PUBLIC_ROLE_NAMES: ReadonlySet<string> = new Set(["guest", "anonymous", "anonymous user", "visitor", "unauthenticated user", "public", "khách", "khách vãng lai", "người dùng ẩn danh", "ẩn danh"])
const isPublicRoleName = (name: string): boolean => PUBLIC_ROLE_NAMES.has(name.normalize("NFC").trim().toLowerCase())

const cardinality = (spine: Spine, gate: StepGate): FlagCandidate[] => {
  const yellow = (rule_id: string, section_id: string, target_id: string, message: string, remediation_step: string): FlagCandidate => ({
    level: "yellow",
    rule_id,
    section_id,
    target_id,
    message,
    remediation_step
  })
  // Actor con THỪA KẾ use case của actor cha (`parent_id`): có tổ tiên đang dùng ⇒ không mồ côi.
  const parents = actorParents(spine.actors)
  const usedActors = new Set(spine.use_cases.flatMap((u) => u.actor_ids))
  const isUsed = (id: string): boolean => usedActors.has(id) || ancestorsOf(id, parents).some((p) => usedActors.has(p))
  const fnScreens = new Set(spine.functions.map((f) => f.screen_id))

  // Mỗi luật qua cổng của bước SINH RA vế còn thiếu, không phải bước sửa: `usecase_no_function` sửa ở
  // S-3.2 nhưng chỉ có nghĩa sau S-4.4, lúc function đã được gắn vào use case.
  const when = (rule: keyof typeof GATE_STEP, make: () => FlagCandidate[]): FlagCandidate[] =>
    gate.done(GATE_STEP[rule]) ? make() : []

  // FLF-365: dòng kiểm chứng phải trỏ một yêu cầu có thật (chức năng / NFR / quy tắc / use case; 29148: câu yêu cầu của chức năng,
  // ràng buộc). Không qua cổng step: `verifications[]` chỉ có ở dự án import theo mẫu IEEE, ghi bằng CR
  const requirementIds = new Set(
    [
      ...spine.functions,
      ...spine.functions.flatMap((f) => f.statements ?? []),
      ...spine.nfrs,
      ...spine.business_rules,
      ...spine.use_cases,
      ...(spine.constraints ?? [])
    ].map((r) => r.id)
  )
  const orphanVerifications = (spine.verifications ?? [])
    .filter((v) => !requirementIds.has(v.requirement_id))
    .map((v) =>
      yellow("verification_orphan", "slot:verification", v.id, `Dòng kiểm chứng ${v.id} trỏ yêu cầu "${v.requirement_id}" không có trong tài liệu`, "S-7.4")
    )

  return [
    ...orphanVerifications,
    // Mọi kind: actor system/time không tham gia use case nào cũng bị renderer bỏ khỏi sơ đồ
    // (chỉ actor có cạnh mới được khai báo) — biến mất im lặng nếu chỉ xét actor human.
    ...when("orphan_actor", () =>
      spine.actors
        .filter((a) => !isUsed(a.id))
        .map((a) => yellow("orphan_actor", "fixed:2.1", a.id, `Tác nhân "${a.name}" không thuộc use case nào`, "S-3.2"))),
    // FLF-483 (H1): sau khi thu hẹp phạm vi, actor con còn treo (chỉ thừa kế use case của tác nhân cha) cũng phải có cờ
    ...when("actor_no_usecase", () =>
      spine.actors
        .filter((a) => a.kind === "human" && a.parent_id && !usedActors.has(a.id) && isUsed(a.id))
        .map((a) => yellow("actor_no_usecase", "fixed:2.1", a.id, `Tác nhân "${a.name}" không còn use case riêng nào (chỉ thừa kế từ tác nhân cha)`, "S-3.2"))),
    ...when("usecase_no_function", () =>
      spine.use_cases
        .filter((u) => u.function_ids.length === 0)
        .map((u) => yellow("usecase_no_function", "fixed:2.2.2", u.id, `Use case "${u.name}" chưa gắn chức năng nào`, "S-3.2"))),
    ...when("screen_no_function", () =>
      spine.screens
        .filter((s) => !fnScreens.has(s.id))
        .map((s) => yellow("screen_no_function", "fixed:3.1.2", s.id, `Màn hình "${s.name}" chưa có chức năng nào`, "S-4.1"))),
    ...when("orphan_screen", () =>
      orphanScreens(spine)
        .filter((o) => o.cause === "flow")
        .map(({ screen, why }) => yellow("orphan_screen", "fixed:3.1.1", screen.id, `Màn hình "${screen.name}" không nằm trong luồng nào: ${why}`, "S-4.2"))),
    ...when("screen_no_actor", () =>
      orphanScreens(spine)
        .filter((o) => o.cause === "no_actor")
        .map(({ screen, why }) => yellow("screen_no_actor", "fixed:3.1.3", screen.id, `Màn hình "${screen.name}" chưa có tác nhân nào dùng: ${why}`, "S-4.3"))),
    ...when("empty_feature", () =>
      spine.features
        // FLF-413: khung của mẫu chưa lấp không phải tính năng thiếu nội dung
        .filter((f) => !isTemplateFrame(f) && !spine.screens.some((s) => s.feature_id === f.id) && !spine.functions.some((fn) => fn.feature_id === f.id))
        .map((f) => yellow("empty_feature", `feature:${f.id}`, f.id, `Tính năng "${f.name}" chưa có màn hình hay chức năng nào`, "S-4.1"))),
    ...when("role_no_actor", () =>
      spine.roles
        // FLF-483 (H1): skill phân quyền cho phép khách chưa đăng nhập `actor_id: null` ⇒ không phải thiếu sót
        .filter((r) => r.actor_id === null && !isPublicRoleName(r.name))
        .map((r) => yellow("role_no_actor", "fixed:3.1.3", r.id, `Vai trò "${r.name}" chưa gắn tác nhân`, "S-3.1"))),
    ...when("orphan_entity", () =>
      orphanEntities(spine).map(({ entity, why }) => yellow("orphan_entity", "fixed:3.1.5", entity.id, `Entity "${entity.name}" ${why}`, "S-4.5"))),
    // A → B và B → A: nhiều–nhiều chưa tách thành entity trung gian (1NF). Cờ gắn vào id nhỏ hơn của cặp,
    // một cờ mỗi entity (khoá cờ theo target_id) nên nhiều cặp của cùng entity gộp vào một câu
    ...when("unresolved_many_to_many", () => {
      const byEntity = new Map(spine.entities.map((e) => [e.id, e]))
      return spine.entities.flatMap((a) => {
        const partners = [...new Set(a.relations)].filter((b) => b > a.id && byEntity.get(b)?.relations.includes(a.id)).sort()
        if (partners.length === 0) return []
        const names = partners.map((b) => `"${byEntity.get(b)!.name}"`).join(", ")
        return [yellow("unresolved_many_to_many", "fixed:3.1.5", a.id, `"${a.name}" và ${names} trỏ lẫn nhau - quan hệ nhiều–nhiều cần entity trung gian`, "S-4.5")]
      })
    })
  ]
}

// ─── use case: quan hệ + đặt tên ─────────────────────────────

/** U3 — động từ quá thô: tên use case phải nói mục tiêu, không nói "trông coi". */
export const USE_CASE_VERB_BLACKLIST = [
  "Manage", "Handle", "Process", "Maintain", "Administer", "Support",
  "Control", "Operate", "Use", "Do", "Perform", "Work", "Deal", "Take"
] as const
/** U5 — thuật ngữ giao diện hay kỹ thuật không thuộc tên use case. */
export const UI_TERM_BLACKLIST = ["Button", "Screen", "Page", "Form", "Popup", "Tab", "Modal", "API", "Database"] as const
/** A2 — tên actor rỗng nghĩa. */
export const ACTOR_NAME_BLACKLIST = ["User", "System", "Actor", "Person"] as const
/** U1 — từ phụ không đứng đầu thì viết hoa hay thường đều hợp lệ. */
const MINOR_WORDS = [
  "a", "an", "the", "and", "or", "of", "to", "at", "for", "in", "on", "with", "by", "from", "as",
  "via", "into", "onto", "per", "vs"
]

const NAME_RULE_HINTS: Readonly<Record<string, string>> = Object.freeze({
  U1: "viết hoa đầu mỗi từ, không chấm cuối",
  U2: 'một mục tiêu duy nhất, không gộp bằng "and", "/" hay dấu phẩy',
  U3: "động từ quá thô, nói mục tiêu cụ thể",
  U4: "actor không làm chủ ngữ trong tên use case (bỏ \"<Actor> …\" ở đầu hay \"… by <Actor>\")",
  U5: "không dùng thuật ngữ giao diện hay kỹ thuật",
  U6: "tối đa 5 từ",
  U8: "trùng tên với use case khác",
  A2: "tên quá chung, không nhận ra vai trò",
  A7: "trùng tên với actor khác"
})

/** Chỉ lời giải thích — mã luật nội bộ (U2, A7…) không in cho người dùng. */
const hint = (codes: string[]): string =>
  codes
    .map((c) => NAME_RULE_HINTS[c])
    .filter((h): h is string => !!h)
    .join("; ")
const wordsOf = (name: string): string[] => name.trim().split(/\s+/).filter(Boolean)
const sameText = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()
/** Khớp NGUYÊN TỪ, không phân biệt hoa thường: "Scheduler" không dính "Run Scheduled Housekeeping". */
const containsWord = (text: string, term: string): boolean =>
  new RegExp(`(?:^|[^A-Za-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[^A-Za-z0-9]|$)`, "i").test(text)

/**
 * U4 — actor là CHỦ NGỮ của tên: tên mở đầu bằng tên actor ("Teacher Enters Grades") hoặc gán người làm bằng
 * "by <Actor>". Actor là ĐỐI TƯỢNG nghiệp vụ thì hợp lệ (FLF-243): ở hệ thống trường học Student/Teacher vừa là actor vừa
 * là dữ liệu phòng đào tạo quản lý — "Create Student Record", "Enroll Student" là tên đúng, không có cách đặt nào né được.
 */
const actorIsSubject = (name: string, actor: string): boolean => {
  const text = name.trim().toLowerCase()
  const who = actor.toLowerCase()
  return text === who || text.startsWith(`${who} `) || containsWord(name, `by ${actor}`)
}

/**
 * Mã luật đặt tên use case bị vi phạm, tách làm hai nhóm vì mode 1 đối xử khác nhau:
 * `semantic` (U2, U3, U8) là lỗi mô hình hoá, đúng với mọi ngôn ngữ; `style` (U1, U4, U5, U6)
 * gắn chặt chính tả tiếng Anh nên vô nghĩa với một SRS tiếng Việt nhập vào.
 */
export const checkUseCaseName = (
  name: string,
  actorNames: readonly string[],
  allNames: readonly string[]
): { semantic: string[]; style: string[] } => {
  const parts = wordsOf(name)
  const semantic: string[] = []
  const style: string[] = []

  if (/ and |\/|,/i.test(name)) semantic.push("U2")
  // Bỏ ký tự không phải chữ cái quanh từ đầu: "Manage:" và "Manage-Projects" vẫn là "Manage"
  const leadVerb = /[A-Za-z]+/.exec(parts[0] ?? "")?.[0] ?? ""
  if (USE_CASE_VERB_BLACKLIST.some((v) => sameText(v, leadVerb))) semantic.push("U3")
  if (allNames.filter((n) => sameText(n, name)).length > 1) semantic.push("U8")

  // Sai hoa thường = từ KHÔNG có chữ hoa nào. Bắt đúng thứ U1 nhắm tới ("step", "gate") mà không
  // bắn vào "2FA", "(Optional)", "e-Sign" hay "iPhone" — cách viết cố ý, không phải lỗi.
  const wrongCase = parts.some((w, i) => !/[A-Z]/.test(w) && /[a-z]/.test(w) && !(i > 0 && MINOR_WORDS.includes(w.toLowerCase())))
  if (wrongCase || name.trim().endsWith(".")) style.push("U1")
  if (actorNames.some((a) => a.trim() !== "" && actorIsSubject(name, a.trim()))) style.push("U4")
  if (UI_TERM_BLACKLIST.some((t) => containsWord(name, t))) style.push("U5")
  if (parts.length > 5) style.push("U6")

  return { semantic, style }
}

/** Mã luật đặt tên actor bị vi phạm: A2 (tên rỗng nghĩa), A7 (trùng tên). */
/** `isGeneral`: actor là CHA của actor khác (`parent_id`) — tên chung "User" đúng là ý của generalization nên miễn A2. */
export const checkActorName = (name: string, allNames: readonly string[], isGeneral = false): string[] => {
  const codes: string[] = []
  if (!isGeneral && ACTOR_NAME_BLACKLIST.some((b) => sameText(b, name))) codes.push("A2")
  if (allNames.filter((n) => sameText(n, name)).length > 1) codes.push("A7")
  return codes
}

/**
 * MỌI id nằm trên một vòng của đồ thị khoá = mọi node thuộc một thành phần liên thông mạnh ≥ 2 node
 * (Tarjan; tự tham chiếu đã bị loại khỏi đồ thị và báo riêng). Không dựa vào đường duyệt DFS: vòng
 * khép qua một node đã duyệt xong (UC01→UC05→UC02→UC01 khi UC02 được thăm trước) vẫn phải cờ đủ.
 * Thứ tự ra ổn định.
 */
const cycleNodes = (edges: ReadonlyMap<string, readonly string[]>): string[] => {
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const found: string[] = []
  let counter = 0
  const connect = (id: string): void => {
    index.set(id, counter)
    low.set(id, counter)
    counter += 1
    stack.push(id)
    onStack.add(id)
    for (const next of edges.get(id) ?? []) {
      if (!index.has(next)) {
        connect(next)
        low.set(id, Math.min(low.get(id)!, low.get(next)!))
      } else if (onStack.has(next)) {
        low.set(id, Math.min(low.get(id)!, index.get(next)!))
      }
    }
    if (low.get(id) !== index.get(id)) return
    const component: string[] = []
    for (let top = stack.pop(); top !== undefined; top = top === id ? undefined : stack.pop()) {
      onStack.delete(top)
      component.push(top)
    }
    if (component.length > 1) found.push(...component)
  }
  for (const id of [...edges.keys()].sort()) if (!index.has(id)) connect(id)
  return found.sort()
}

const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`)

const useCaseRelations = (spine: Spine): FlagCandidate[] => {
  const known = new Set(spine.use_cases.map((u) => u.id))
  // Tự tham chiếu được báo riêng nên loại khỏi đồ thị; id chết là việc của "dead_reference".
  const graphOf = (pick: (u: Spine["use_cases"][number]) => readonly string[]): Map<string, string[]> =>
    new Map(spine.use_cases.map((u) => [u.id, [...pick(u)].filter((t) => known.has(t) && t !== u.id)]))
  const includes = graphOf((u) => u.includes)
  const extendsTo = graphOf((u) => u.extends)
  // Hai đồ thị xét RIÊNG: gộp lại sẽ báo nhầm "A includes B + B extends A" là vòng, trong khi
  // đó là lỗi "cùng một cặp mang hai quan hệ" và cần thông điệp khác.
  const cyclic = new Set([...cycleNodes(includes), ...cycleNodes(extendsTo)])
  const pairsOf = (graph: ReadonlyMap<string, readonly string[]>): Set<string> =>
    new Set([...graph].flatMap(([a, targets]) => targets.map((b) => pairKey(a, b))))
  const extendPairs = pairsOf(extendsTo)
  const bothRelations = new Set([...pairsOf(includes)].filter((k) => extendPairs.has(k)))

  return spine.use_cases.flatMap((u): FlagCandidate[] => {
    const problems: string[] = []
    if (u.includes.includes(u.id) || u.extends.includes(u.id)) problems.push("tự tham chiếu chính nó")
    if (cyclic.has(u.id)) problems.push("nằm trong một vòng include/extend")
    const both = [...new Set([...(includes.get(u.id) ?? []), ...(extendsTo.get(u.id) ?? [])])]
      .filter((v) => bothRelations.has(pairKey(u.id, v)))
      .sort()
    if (both.length > 0) problems.push(`vừa include vừa extend với ${both.join(", ")}`)
    if (problems.length === 0) return []
    return [{
      level: "red",
      rule_id: "usecase_relation_invalid",
      section_id: "fixed:2.2.2",
      target_id: u.id,
      message: `Quan hệ của use case "${u.name}" không hợp lệ: ${problems.join("; ")}`,
      remediation_step: "S-3.4"
    }]
  })
}

/** Use case không actor, không extend, không bị include ⇒ đứng lơ lửng trên hình. */
const useCaseFloating = (spine: Spine, gate: StepGate): FlagCandidate[] => {
  if (!gate.done(GATE_STEP.usecase_floating)) return []
  const included = new Set(spine.use_cases.flatMap((u) => u.includes))
  return spine.use_cases
    .filter((u) => u.actor_ids.length === 0 && u.extends.length === 0 && !included.has(u.id))
    .map((u) => ({
      level: "yellow" as const,
      rule_id: "usecase_floating",
      section_id: "fixed:2.2.2",
      target_id: u.id,
      message: `Use case "${u.name}" không có tác nhân và không nối với use case nào`,
      remediation_step: "S-3.2"
    }))
}

/**
 * Cụm tên của use case xác thực / truy cập tài khoản. Tên (đã chuẩn hoá: NFC, chữ thường, dấu câu thành
 * khoảng trắng) phải BẮT ĐẦU bằng một cụm, và phần còn lại chỉ được là bổ ngữ cách thức ("with Google",
 * "to Portal", "bằng Google") — nên "View Login History", "Sign Up for Newsletter", "Registered Book Loan"
 * không bị nhận nhầm. Có tiếng Việt vì mode 1 nhập SRS tiếng Việt và luật này vẫn chạy ở đó.
 */
export const ACCOUNT_ACCESS_PHRASES = [
  "log in", "login", "log on", "sign in", "signin", "sign up", "signup", "authenticate",
  "register account", "register an account", "create account", "create an account",
  "reset password", "reset forgotten password", "forgot password", "recover password",
  "recover account", "recover an account",
  "đăng nhập", "đăng ký tài khoản", "quên mật khẩu", "đặt lại mật khẩu", "khôi phục mật khẩu", "khôi phục tài khoản"
] as const
/** Tên chỉ gồm đúng một từ này cũng là use case truy cập tài khoản ("Register", "Đăng ký"). */
const ACCOUNT_ACCESS_EXACT = ["register", "đăng ký"] as const

/** Từ mở đầu bổ ngữ cách thức được phép đứng sau cụm truy cập tài khoản. */
const ACCOUNT_ACCESS_MANNER = ["with", "to", "via", "using", "into", "through", "bằng", "vào", "qua"] as const

// NFC trước: tài liệu nhập ở mode 1 có thể mang tiếng Việt dạng tổ hợp (NFD), "đăng nhập" sẽ không khớp
const normalizeName = (name: string): string => name.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()

export const isAccountAccessUseCase = (name: string): boolean => {
  const norm = normalizeName(name)
  if (ACCOUNT_ACCESS_EXACT.some((w) => norm === w)) return true
  return ACCOUNT_ACCESS_PHRASES.some((p) => {
    if (norm === p) return true
    if (!norm.startsWith(`${p} `)) return false
    const nextWord = norm.slice(p.length + 1).split(" ")[0] ?? ""
    return (ACCOUNT_ACCESS_MANNER as readonly string[]).includes(nextWord)
  })
}

/**
 * Use case xác thực / truy cập tài khoản bị mô hình hoá thành luồng con: bị use case khác include,
 * hoặc chính nó extend một use case khác. Đăng nhập là TIỀN ĐIỀU KIỆN của use case được bảo vệ (một
 * trạng thái), không phải bước chạy lại mỗi lần; Register / Reset Password là mục tiêu riêng actor chủ
 * động mở ra làm. Quan hệ sai kiểu này làm renderer bỏ cạnh actor ⇒ use case trông như chương trình con.
 * Log In làm BASE của một extend (vd. xác thực 2 lớp khi thiết bị lạ) là hợp lệ nên không bắt.
 */
const useCaseAccountAccessRelation = (spine: Spine): FlagCandidate[] => {
  const includers = new Map<string, string[]>()
  for (const u of spine.use_cases) for (const t of u.includes) includers.set(t, [...(includers.get(t) ?? []), u.name])
  const nameOf = new Map(spine.use_cases.map((u) => [u.id, u.name]))

  return spine.use_cases
    .filter((u) => isAccountAccessUseCase(u.name))
    .flatMap((u): FlagCandidate[] => {
      const problems: string[] = []
      const by = includers.get(u.id) ?? []
      if (by.length > 0) problems.push(`bị include bởi ${by.join(", ")}`)
      if (u.extends.length > 0) problems.push(`extend ${u.extends.map((id) => nameOf.get(id) ?? id).join(", ")}`)
      if (problems.length === 0) return []
      return [{
        level: "yellow",
        rule_id: "usecase_auth_relation",
        section_id: "fixed:2.2.2",
        target_id: u.id,
        message:
          `Use case xác thực/truy cập tài khoản "${u.name}" đang là luồng con (${problems.join("; ")}). ` +
          "Nên để đứng riêng; yêu cầu đã đăng nhập ghi thành tiền điều kiện trong mô tả use case",
        remediation_step: "S-3.4"
      }]
    })
}

const GENERALIZATION_PROBLEM_TEXT: Readonly<Record<GeneralizationProblem, string>> = {
  not_human: "chỉ actor người mới chuyên biệt hoá được actor khác",
  parent_not_human: "actor cha phải là actor người, không phải hệ thống ngoài hay bộ hẹn giờ",
  self: "trỏ tới chính nó",
  cycle: "nằm trong một vòng kế thừa"
}

/**
 * `actors[].parent_id` sai: actor system/time tham gia kế thừa, tự trỏ, hoặc vòng. Renderer bỏ cạnh sai nên
 * hình vẫn vẽ được — cờ vàng để người sửa dữ liệu; id chết đã là `dead_reference`.
 */
const actorGeneralizationInvalid = (spine: Spine): FlagCandidate[] => {
  const problems = generalizationProblems(spine.actors)
  return spine.actors.flatMap((a): FlagCandidate[] => {
    const problem = problems.get(a.id)
    if (!problem) return []
    return [{
      level: "yellow",
      rule_id: "actor_generalization_invalid",
      section_id: "fixed:2.1",
      target_id: a.id,
      message: `Kế thừa của tác nhân "${a.name}" không hợp lệ: ${GENERALIZATION_PROBLEM_TEXT[problem]}`,
      remediation_step: "S-3.1"
    }]
  })
}

const normalizeText = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase()

/**
 * Actor tổng quát (có actor con hợp lệ) mà mô tả ở §2.1 không nêu tên một actor con: người đọc tài liệu không biết actor
 * tổng quát gồm những vai nào, trong khi sơ đồ phân cấp actor (§2.1) và các sơ đồ use case chỉ hiện đúng tên actor tổng quát.
 */
const actorGeneralizationChildrenUnlisted = (spine: Spine): FlagCandidate[] => {
  const children = new Map<string, Actor[]>()
  const byId = new Map(spine.actors.map((a) => [a.id, a]))
  for (const [childId, parentId] of actorParents(spine.actors)) children.set(parentId, [...(children.get(parentId) ?? []), byId.get(childId)!])
  return spine.actors.flatMap((parent): FlagCandidate[] => {
    const description = normalizeText(parent.description)
    const missing = (children.get(parent.id) ?? []).filter((child) => !description.includes(normalizeText(child.name)))
    if (missing.length === 0) return []
    return [{
      level: "yellow",
      rule_id: "actor_generalization_children_unlisted",
      section_id: "fixed:2.1",
      target_id: parent.id,
      message: `Mô tả của tác nhân tổng quát "${parent.name}" chưa nêu các tác nhân con: ${missing.map((c) => c.name).join(", ")}`,
      remediation_step: "S-3.1"
    }]
  })
}

/** Nhóm actor người cùng gắn TRỰC TIẾP một/nhiều use case truy cập tài khoản (FLF-370). */
export interface SharedAccessGroup {
  /** Actor người trong `actor_ids`, theo thứ tự gặp đầu tiên. */
  actorIds: string[]
  useCaseIds: string[]
  /** Actor gần nhất mà mọi actor của nhóm là chính nó hoặc kế thừa từ nó; null ⇒ chưa có actor tổng quát chung. */
  commonParent: string | null
}

/**
 * FLF-370: use case truy cập tài khoản (Log In, Reset Password…) gắn ≥ 2 actor người ⇒ các actor đó cùng đăng nhập vào
 * một sản phẩm, nên phải có actor tổng quát (`User`) làm cha và use case chung chỉ gắn cho actor tổng quát (con thừa kế).
 * Actor system/time (identity provider) không tính. Gộp theo tập actor để một cặp vai chỉ ra một mục.
 * Một nguồn sự thật cho cờ `actor_generalization_missing` và chặn lúc sinh ở S-3.2/S-3.3 (`op-validator`).
 */
export const sharedAccessGroups = (spine: Pick<Spine, "actors" | "use_cases">): SharedAccessGroup[] => {
  const humans = new Set(spine.actors.filter((a) => a.kind === "human").map((a) => a.id))
  const parents = actorParents(spine.actors)
  const groups = new Map<string, SharedAccessGroup>()
  for (const u of spine.use_cases) {
    if (!isAccountAccessUseCase(u.name)) continue
    const actorIds = [...new Set(u.actor_ids.filter((id) => humans.has(id)))]
    if (actorIds.length < 2) continue
    const key = [...actorIds].sort().join("|")
    const group = groups.get(key)
    if (group) {
      group.useCaseIds.push(u.id)
      continue
    }
    const chains = actorIds.map((id) => [id, ...ancestorsOf(id, parents)])
    const commonParent = chains[0].find((id) => chains.every((chain) => chain.includes(id))) ?? null
    groups.set(key, { actorIds, useCaseIds: [u.id], commonParent })
  }
  return [...groups.values()]
}

/** Lời nhắn cho một nhóm (cờ vàng và lỗi gửi lại model dùng chung) — chỉ tên, không id nội bộ. */
export const sharedAccessMessage = (spine: Pick<Spine, "actors" | "use_cases">, group: SharedAccessGroup): string => {
  const actorName = new Map(spine.actors.map((a) => [a.id, a.name]))
  const useCaseName = new Map(spine.use_cases.map((u) => [u.id, u.name]))
  const useCases = group.useCaseIds.map((id) => `"${useCaseName.get(id) ?? id}"`).join(", ")
  const actors = group.actorIds.map((id) => actorName.get(id) ?? id).join(", ")
  if (group.commonParent !== null) {
    const parent = actorName.get(group.commonParent) ?? group.commonParent
    return `Use case ${useCases} đang gắn cho ${actors} trong khi các tác nhân này đã kế thừa "${parent}" - chỉ gắn các use case này cho "${parent}", bỏ khỏi tác nhân con`
  }
  return (
    `Use case ${useCases} đang gắn riêng cho ${actors} - các tác nhân này cùng đăng nhập vào sản phẩm nên cần một tác nhân ` +
    `tổng quát (vd. "User") làm cha, và use case dùng chung chỉ gắn cho tác nhân tổng quát đó`
  )
}

const actorGeneralizationMissing = (spine: Spine, gate: StepGate): FlagCandidate[] => {
  if (!gate.done(GATE_STEP.actor_generalization_missing)) return []
  return sharedAccessGroups(spine).map((group) => ({
    level: "yellow" as const,
    rule_id: "actor_generalization_missing",
    section_id: "fixed:2.1",
    target_id: group.useCaseIds[0],
    message: sharedAccessMessage(spine, group),
    remediation_step: "S-3.1"
  }))
}

const namingShape = (spine: Spine): FlagCandidate[] => {
  const actorNames = spine.actors.map((a) => a.name)
  const useCaseNames = spine.use_cases.map((u) => u.name)
  const out: FlagCandidate[] = []

  for (const u of spine.use_cases) {
    const { semantic, style } = checkUseCaseName(u.name, actorNames, useCaseNames)
    for (const [rule_id, codes] of [["usecase_name_semantic", semantic.filter((c) => c !== "U8")], ["usecase_name_style", style]] as const) {
      // U8 (trùng tên) là cờ đỏ `duplicate_name`, không lặp ở đây
      if (codes.length === 0) continue
      out.push({
        level: "yellow",
        rule_id,
        section_id: "fixed:2.2.2",
        target_id: u.id,
        message: `Tên use case "${u.name}" chưa đạt: ${hint(codes)}`,
        remediation_step: "S-3.2"
      })
    }
  }
  const generalIds = new Set(actorParents(spine.actors).values())
  for (const a of spine.actors) {
    // A7 (trùng tên) là cờ đỏ `duplicate_name`, không lặp ở đây
    const codes = checkActorName(a.name, actorNames, generalIds.has(a.id)).filter((c) => c !== "A7")
    if (codes.length === 0) continue
    out.push({
      level: "yellow",
      rule_id: "actor_name_shape",
      section_id: "fixed:2.1",
      target_id: a.id,
      message: `Tên tác nhân "${a.name}" chưa đạt: ${hint(codes)}`,
      remediation_step: "S-3.1"
    })
  }
  return out
}

/** Cách sửa chung cho mọi lỗi tên use case — model cần biết phải TÁCH chứ không chỉ đổi chữ ("Manage X" ⇒ "Create, Update and Delete X" vẫn sai). */
export const USE_CASE_NAME_FIX =
  "Đặt lại tên theo luật U1–U9: một động từ cụ thể + đối tượng nghiệp vụ, ≤ 5 từ, không \"and\"/\"/\"/dấu phẩy, actor không làm chủ ngữ. " +
  "Tên đang gộp nhiều mục tiêu (Manage/Maintain…, \"Create, Update and Delete …\") thì TÁCH thành nhiều use case, mỗi mục tiêu một use case"

export interface UseCaseNameIssue {
  id: string
  name: string
  message: string
}

/**
 * FLF-243: tên use case MỚI hoặc VỪA ĐỔI (so `before` với `after`) mà cờ vàng `usecase_name_*` sẽ bắt — để chặn ngay lúc
 * model sinh (draft, sửa qua chat) thay vì để user gặp cờ sau. Tên cũ không đụng tới thì không xét: lô của step khác
 * không bị chặn vì một tên đã có từ trước.
 */
export const useCaseNameIssues = (before: Spine, after: Spine): UseCaseNameIssue[] => {
  const previous = new Map(before.use_cases.map((u) => [u.id, u.name]))
  const actorNames = after.actors.map((a) => a.name)
  const names = after.use_cases.map((u) => u.name)
  return after.use_cases
    .filter((u) => previous.get(u.id) !== u.name)
    .flatMap((u) => {
      const { semantic, style } = checkUseCaseName(u.name, actorNames, names)
      const codes = [...semantic, ...style]
      return codes.length === 0 ? [] : [{ id: u.id, name: u.name, message: `Tên use case "${u.name}" chưa đạt: ${hint(codes)}` }]
    })
}

// ─── tên hệ thống (FLF-177) ─────────────────────────────────

/**
 * Sơ đồ ngữ cảnh (S-2.5) hay use case đã vẽ mà chưa có `project.system_name` ⇒ boundary đang in tên project làm
 * việc. Chủ sở hữu field là B-2.3 (chốt tên hệ thống); user sửa qua chat (`set project.system_name`).
 */
const systemNameMissing = (spine: Spine): FlagCandidate[] =>
  !spine.project.system_name?.trim() && (hasKind(spine, "context") || hasKind(spine, "usecase"))
    ? [
        {
          level: "yellow",
          rule_id: "system_name_missing",
          section_id: "fixed:1",
          target_id: null,
          message: `Chưa chốt tên hệ thống (tiếng Anh) - sơ đồ và bìa tài liệu đang dùng tên dự án "${spine.project.name}"`,
          remediation_step: "B-2.3"
        }
      ]
    : []

/** Dấu tiếng Việt (yellow-rules.md). */
export const VIETNAMESE_DIACRITICS = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i

const textsOf = (value: unknown): string[] => {
  if (typeof value === "string") return [value]
  if (Array.isArray(value)) return value.flatMap(textsOf)
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(textsOf)
  return []
}

interface ScanItem {
  path: string
  target_id: string | null
  section: string
  step: string
  fields: Record<string, unknown>
}

/**
 * Field thuộc cột Sở hữu (render vào SRS). Bỏ `addendum`, `glossary[].term_native`, reason, message — theo ngôn ngữ user.
 * Field chữ của từng collection lấy từ `SRS_TEXT_FIELDS` (dùng chung với đơn vị dịch FLF-265); `project` giữ hai mục
 * riêng vì khác bước sửa — field của nó là `PROJECT_TEXT_FIELDS` cộng `name` / `system_name`.
 */
/** Field `project` do S-1.1 dựng từ addendum lõi của Brief — cờ chỉ đường về S-1.1. */
const BRIEF_PROJECT_FIELDS: readonly string[] = ["vision", "goals"]
/** Phần còn lại của `PROJECT_TEXT_FIELDS` (field mới thêm vào danh sách dùng chung tự vào đây, không bị bỏ sót). */
const OTHER_PROJECT_FIELDS: readonly string[] = PROJECT_TEXT_FIELDS.filter((field) => !BRIEF_PROJECT_FIELDS.includes(field))

const ownedTexts = (spine: Spine, gate: StepGate): ScanItem[] => {
  const p = spine.project
  // BUG-11: `project.name` là tên user đặt cho dự án (tiếng Việt là bình thường). Nó chỉ lọt vào tài liệu khi
  // CHƯA có `system_name`; đã chốt tên hệ thống tiếng Anh rồi thì đừng bắt user đổi tên dự án nữa.
  // Và chừng nào bước chốt tên hệ thống chưa chạy, tên tiếng Việt chưa phải khuyết tật: bước đó sẽ hỏi user
  // một tên tiếng Anh. Báo trước là báo về việc luồng sắp tự lo, user không có gì đúng để làm lúc đó.
  const scanProjectName = !p.system_name?.trim() && gate.done(GATE_STEP.non_english_project_name)
  return [
    {
      path: "project",
      target_id: null,
      section: "fixed:1",
      step: p.system_name?.trim() ? "B-0.1" : "S-2.1",
      fields: {
        ...(scanProjectName ? { name: p.name } : {}),
        system_name: p.system_name,
        ...pickTextFields(p, OTHER_PROJECT_FIELDS)
      }
    },
    // Tầm nhìn/mục tiêu do S-1.1 dựng từ addendum lõi của Brief ⇒ cờ tiếng Anh chỉ đường về S-1.1
    { path: "project", target_id: null, section: "fixed:1", step: "S-1.1", fields: pickTextFields(p, BRIEF_PROJECT_FIELDS) },
    ...spine.actors.map((a) => ({
      path: `actors[id=${a.id}]`,
      target_id: a.id,
      section: a.kind === "human" ? "fixed:2.1" : "fixed:1",
      step: a.kind === "human" ? "S-3.1" : "S-2.3",
      fields: { ...pickTextFields(a, SRS_TEXT_FIELDS.actors), characteristics: pickTextFields(a.characteristics ?? {}, ACTOR_CHARACTERISTIC_FIELDS) }
    })),
    ...spine.roles.map((r) => ({ path: `roles[id=${r.id}]`, target_id: r.id, section: "fixed:3.1.3", step: "S-3.1", fields: pickTextFields(r, SRS_TEXT_FIELDS.roles) })),
    ...spine.use_cases.map((u) => ({ path: `use_cases[id=${u.id}]`, target_id: u.id, section: "fixed:2.2.2", step: "S-3.5", fields: pickTextFields(u, SRS_TEXT_FIELDS.use_cases) })),
    ...spine.features.map((f) => ({ path: `features[id=${f.id}]`, target_id: f.id, section: `feature:${f.id}`, step: "S-4.1", fields: pickTextFields(f, SRS_TEXT_FIELDS.features) })),
    ...spine.screens.map((s) => ({ path: `screens[id=${s.id}]`, target_id: s.id, section: "fixed:3.1.2", step: "S-4.1", fields: pickTextFields(s, SRS_TEXT_FIELDS.screens) })),
    ...spine.functions.map((f) => ({
      path: `functions[id=${f.id}]`,
      target_id: f.id,
      section: `function:${f.id}`,
      step: functionStep(spine, f.id, "S-5.2"),
      fields: {
        ...pickTextFields(f, SRS_TEXT_FIELDS.functions),
        ...pickTextFields(f, RATIONALE_TEXT_FIELDS),
        validations: f.validations.map((v) => pickTextFields(v, VALIDATION_TEXT_FIELDS)),
        statements: (f.statements ?? []).map((s) => pickTextFields(s, STATEMENT_TEXT_FIELDS))
      }
    })),
    ...spine.entities.map((e) => ({ path: `entities[id=${e.id}]`, target_id: e.id, section: "fixed:3.1.5", step: "S-4.5", fields: pickTextFields(e, SRS_TEXT_FIELDS.entities) })),
    ...spine.nfrs.map((n) => ({
      path: `nfrs[id=${n.id}]`,
      target_id: n.id,
      section: NFR_SECTION[n.category].section,
      step: NFR_SECTION[n.category].step,
      fields: { ...pickTextFields(n, SRS_TEXT_FIELDS.nfrs), ...pickTextFields(n, RATIONALE_TEXT_FIELDS) }
    })),
    ...(spine.constraints ?? []).map((c) => ({
      path: `constraints[id=${c.id}]`,
      target_id: c.id,
      section: constraintSlotOf(c),
      step: NFR_SECTION.other.step,
      fields: pickTextFields(c, CONSTRAINT_TEXT_FIELDS)
    })),
    ...spine.business_rules.map((b) => ({
      path: `business_rules[id=${b.id}]`,
      target_id: b.id,
      section: b.tier === "high" ? "fixed:1" : "fixed:5.1",
      step: b.tier === "high" ? "S-2.4" : "S-7.1",
      fields: pickTextFields(b, SRS_TEXT_FIELDS.business_rules)
    })),
    ...spine.common_requirements.map((c) => ({ path: `common_requirements[id=${c.id}]`, target_id: c.id, section: "fixed:5.2", step: "S-7.2", fields: { category: c.category, ...pickTextFields(c, SRS_TEXT_FIELDS.common_requirements) } })),
    ...spine.messages.map((m) => ({ path: `messages[id=${m.id}]`, target_id: m.id, section: "fixed:5.3", step: "S-7.3", fields: pickTextFields(m, SRS_TEXT_FIELDS.messages) })),
    ...spine.other_requirements.map((o) => ({ path: `other_requirements[id=${o.id}]`, target_id: o.id, section: "fixed:5.4", step: "S-7.4", fields: pickTextFields(o, SRS_TEXT_FIELDS.other_requirements) })),
    ...spine.glossary.map((g) => ({ path: `glossary[id=${g.id}]`, target_id: g.id, section: "fixed:5.5", step: "S-8.1", fields: pickTextFields(g, SRS_TEXT_FIELDS.glossary) })),
    ...spine.diagrams.map((d) => ({ path: `diagrams[id=${d.id}]`, target_id: d.id, section: d.section, step: diagramStepIn(spine, d), fields: d.format === "puml" ? { source: d.source } : {} }))
  ]
}

const nonEnglishContent = (spine: Spine, gate: StepGate): FlagCandidate[] =>
  ownedTexts(spine, gate).flatMap((item) => {
    const offending = Object.entries(item.fields)
      .filter(([, v]) => textsOf(v).some((t) => VIETNAMESE_DIACRITICS.test(t)))
      .map(([k]) => `${item.path}.${k}`)
    if (offending.length === 0) return []
    return [
      {
        level: "yellow" as const,
        rule_id: "non_english_content",
        section_id: item.section,
        target_id: item.target_id,
        message: `Nội dung đưa vào tài liệu SRS phải bằng tiếng Anh: ${offending.map((p) => pathLabel(p)).join(", ")}`,
        remediation_step: item.step
      }
    ]
  })

// ─── red: duplicate_name ─────────────────────────────────────────

/**
 * Trùng tên / trùng mã trong cùng một danh sách. Luật tên use case (U8) và tên actor (A7) từng nằm trong cờ vàng
 * `usecase_name_semantic` / `actor_name_shape`; trùng tên làm tài liệu mơ hồ (hai phần tử không phân biệt được) nên tách ra
 * thành cờ đỏ riêng. Trùng mã thường bị op engine chặn từ lúc ghi, nhưng Spine nhập từ file vẫn có thể mang theo.
 */
const duplicateName = (spine: Spine): FlagCandidate[] => {
  const groups: readonly { label: string; list: readonly { id: string; name: string }[]; section: (id: string) => string; step: string }[] = [
    { label: "tác nhân", list: spine.actors, section: () => "fixed:2.1", step: "S-3.1" },
    { label: "use case", list: spine.use_cases, section: () => "fixed:2.2.2", step: "S-3.2" },
    { label: "màn hình", list: spine.screens, section: () => "fixed:3.1.2", step: "S-4.1" },
    { label: "tính năng", list: spine.features, section: (id) => `feature:${id}`, step: "S-4.1" },
    { label: "thực thể dữ liệu", list: spine.entities, section: () => "fixed:3.1.5", step: "S-4.5" }
  ]
  const out: FlagCandidate[] = []
  for (const g of groups) {
    const nameCount = new Map<string, number>()
    const idCount = new Map<string, number>()
    for (const e of g.list) {
      const key = e.name.trim().toLowerCase()
      if (key) nameCount.set(key, (nameCount.get(key) ?? 0) + 1)
      idCount.set(e.id, (idCount.get(e.id) ?? 0) + 1)
    }
    for (const e of g.list) {
      if ((nameCount.get(e.name.trim().toLowerCase()) ?? 0) > 1) {
        out.push({ level: "red", rule_id: "duplicate_name", section_id: g.section(e.id), target_id: e.id, message: `Tên ${g.label} "${e.name.trim()}" bị trùng với ${g.label} khác - đổi tên để hai phần tử phân biệt được`, remediation_step: g.step })
      }
      if ((idCount.get(e.id) ?? 0) > 1) {
        out.push({ level: "red", rule_id: "duplicate_name", section_id: g.section(e.id), target_id: e.id, message: `Mã "${e.id}" đang dùng cho nhiều ${g.label} - mỗi phần tử cần một mã riêng`, remediation_step: g.step })
      }
    }
  }
  return out
}

// ─── red: vague_wording, source_missing (luật tầng 3) ────────────

/**
 * Từ mơ hồ trong danh sách cố định (tầng 3 theo luật, ISO 29148: yêu cầu phải kiểm chứng được). Danh sách ngắn có chủ ý -
 * cờ này đỏ và không waive được nên chỉ chứa từ gần như luôn là mơ hồ trong một câu yêu cầu. Khớp nguyên từ (`containsWord`).
 */
export const VAGUE_WORDS: readonly string[] = Object.freeze([
  "nhanh", "nhanh chóng", "thân thiện", "dễ dùng", "dễ sử dụng", "hiệu quả", "khoảng", "v.v.", "vân vân", "tối ưu", "càng sớm càng tốt",
  "fast", "quickly", "user-friendly", "easy to use", "easy", "efficient", "approximately", "etc.", "and so on", "as soon as possible", "asap"
])

const SENTENCE_END = /[.!?:;\n(\-•*]/

/**
 * Lần xuất hiện của từ có phải TÊN riêng (tên chế độ "Fast", giá trị đặt trong ngoặc kép) chứ không phải tính từ mô tả không:
 * nằm trong cặp dấu nháy, hoặc viết hoa giữa câu. Tên không phải lời hứa mơ hồ nên không cờ.
 */
const isNameOccurrence = (text: string, index: number, length: number): boolean => {
  const before = text[index - 1] ?? ""
  const after = text[index + length] ?? ""
  if (/["'“‘`]/.test(before) && /["'”’`]/.test(after)) return true
  if (!/[A-Z]/.test(text[index])) return false
  let i = index - 1
  while (i >= 0 && /[ \t]/.test(text[i])) i--
  return i >= 0 && !SENTENCE_END.test(text[i])
}

/** Số đứng ngay sau từ: chữ số hoặc số từ tiếng Việt ("khoảng 3 giây", "khoảng vài phút", "khoảng chừng hai ngày"). */
const VI_APPROX_NUMBER = /^\s*(?:chừng\s+)?(?:\d|(?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười|mươi|trăm|nghìn|ngàn|triệu|tỷ|tỉ|vài|mấy|dăm|chục|nửa)(?!\p{L}))/iu
/** Dải có hai cận rõ: "khoảng 3 đến 5 giây", "khoảng 0 - 1000". */
const VI_BOUNDED_RANGE = /^\s*\d[\d.,\s]*\s*(?:đến|tới|-|–)\s*\d/iu

/**
 * "khoảng" mơ hồ chỉ khi mang nghĩa XẤP XỈ - đứng trước một con số ("khoảng 3 giây") mà không có cận còn lại. Còn lại là
 * danh từ "dải / quãng" ("khoảng giá từ 0 đến 100 000 VND", "khoảng thời gian đã chọn", "Khoảng thời gian mất dữ liệu (RPO)")
 * - rõ nghĩa, không cờ (FLF-507: cờ đỏ không waive được nên báo nhầm là chặn phát hành vĩnh viễn).
 */
const isApproximationKhoang = (text: string, index: number, length: number): boolean => {
  const rest = text.slice(index + length)
  return VI_APPROX_NUMBER.test(rest) && !VI_BOUNDED_RANGE.test(rest)
}

/** Từ cần xét nghĩa theo chữ đứng sau; trả `false` ⇒ lần xuất hiện này không mơ hồ. */
const OCCURRENCE_SENSE: Readonly<Record<string, (text: string, index: number, length: number) => boolean>> = {
  "khoảng": isApproximationKhoang
}

/** Từ mơ hồ có trong `text` (đã chuẩn hoá NFC để dấu tiếng Việt viết rời hay dựng sẵn đều khớp). */
export const vagueWordsIn = (text: string): string[] => {
  const normalized = text.normalize("NFC")
  return VAGUE_WORDS.filter((w) => {
    const word = w.normalize("NFC")
    if (!containsWord(normalized, word)) return false
    const re = new RegExp(`(?<![A-Za-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`, "gi")
    const sense = OCCURRENCE_SENSE[word]
    return [...normalized.matchAll(re)].some((m) => {
      const at = m.index ?? 0
      return !isNameOccurrence(normalized, at, m[0].length) && (!sense || sense(normalized, at, m[0].length))
    })
  })
}

interface RequirementItem {
  id: string
  /** Chữ gọi phần tử trong câu cờ. */
  label: string
  section: string
  step: string
  fields: Record<string, unknown>
  /** "deferred" = hoãn ra ngoài phạm vi bản phát hành này ⇒ không soi chất lượng. */
  deferred: boolean
  sourceRef: string | null | undefined
}

/** Ba loại yêu cầu mà luật chất lượng và luật nguồn soi: chức năng (FR), phi chức năng (NFR), quy tắc nghiệp vụ (BR). */
const requirementItems = (spine: Spine): RequirementItem[] => [
  ...spine.functions.map((f): RequirementItem => ({
    id: f.id,
    label: `Yêu cầu chức năng "${f.name}"`,
    section: `function:${f.id}`,
    step: functionStep(spine, f.id, "S-5.2"),
    fields: {
      ...pickTextFields(f, SRS_TEXT_FIELDS.functions),
      validations: f.validations.map((v) => pickTextFields(v, VALIDATION_TEXT_FIELDS)),
      // câu "shall" (29148 §5.2.7) cũng là chữ yêu cầu: từ mơ hồ trong câu đó phải bị luật đỏ bắt
      statements: (f.statements ?? []).map((s) => pickTextFields(s, STATEMENT_TEXT_FIELDS))
    },
    deferred: f.release === "deferred",
    sourceRef: f.source_ref
  })),
  ...spine.nfrs.map((n): RequirementItem => ({
    id: n.id,
    label: `Yêu cầu ${NFR_CATEGORY_LABELS[n.category]} ${quotedStatement(n)}`,
    section: NFR_SECTION[n.category].section,
    step: NFR_SECTION[n.category].step,
    fields: pickTextFields(n, SRS_TEXT_FIELDS.nfrs),
    deferred: n.release === "deferred",
    sourceRef: n.source_ref
  })),
  ...spine.business_rules.map((b): RequirementItem => ({
    id: b.id,
    label: `Quy tắc nghiệp vụ ${quotedStatement(b)}`,
    section: b.tier === "high" ? "fixed:1" : "fixed:5.1",
    step: b.tier === "high" ? "S-2.4" : "S-7.1",
    fields: pickTextFields(b, SRS_TEXT_FIELDS.business_rules),
    deferred: false,
    sourceRef: b.source_ref
  }))
]

/** Không cổng bước: chữ đã nằm trong tài liệu thì từ mơ hồ là lỗi thật, kể cả ở chế độ 1. */
const vagueWording = (spine: Spine): FlagCandidate[] =>
  requirementItems(spine)
    .filter((r) => !r.deferred)
    .flatMap((r): FlagCandidate[] => {
      const found = [...new Set(Object.values(r.fields).flatMap(textsOf).flatMap(vagueWordsIn))]
      if (found.length === 0) return []
      return [{
        level: "red",
        rule_id: "vague_wording",
        section_id: r.section,
        target_id: r.id,
        message: `${r.label} dùng từ chưa rõ nghĩa (${found.map((w) => `"${w}"`).join(", ")}) - thay bằng số đo hoặc điều kiện kiểm chứng được`,
        remediation_step: r.step
      }]
    })

/**
 * Yêu cầu do AI soạn phải ghi được nguồn (tài liệu, đoạn hoặc người yêu cầu) - `source_ref`. Chỉ áp cho phần AI soạn (chế độ 2-4);
 * chế độ 1 trích từ file có sẵn nên hồ sơ luật loại cờ này. Cổng bước sở hữu: step chưa chốt thì chưa đòi nguồn.
 */
const sourceMissing = (spine: Spine, gate: StepGate): FlagCandidate[] =>
  requirementItems(spine)
    .filter((r) => !r.deferred && !r.sourceRef?.trim() && gate.done(r.step))
    .map((r) => ({
      level: "red" as const,
      rule_id: "source_missing",
      section_id: r.section,
      target_id: r.id,
      message: `${r.label} chưa ghi nguồn (tài liệu, đoạn hoặc người yêu cầu)`,
      remediation_step: r.step
    }))

// ─── yellow: luật câu chữ 29148 §5.2.7 ───────────────────────────

type WordingRule = "loophole" | "absolute_claim" | "tbd_left"

/**
 * Cụm khoá của ba luật câu chữ (khớp không phân biệt hoa thường, nguyên cụm). Danh sách đã thu hẹp có chủ ý: `luôn`, `hoàn toàn`,
 * `tuyệt đối`, `chưa có`, `cần xác nhận`, `tuỳ theo`... là câu hợp lệ thường gặp nên để lăng kính AI soát. Cụm đã nằm trong
 * `VAGUE_WORDS` (`etc.`, `v.v.`, `khoảng`...) không đưa vào đây: một cụm một luật.
 */
const WORDING_PHRASES: Readonly<Record<WordingRule, readonly string[]>> = {
  loophole: [
    "if possible", "where possible", "as appropriate", "as applicable", "as necessary", "if necessary", "if needed", "when needed", "where applicable",
    "including but not limited to", "at the discretion of", "if feasible", "to the extent possible", "to the extent practicable",
    "nếu có thể", "khi có thể", "khi cần", "khi cần thiết", "nếu cần", "nếu cần thiết", "tuỳ trường hợp", "tùy trường hợp", "nếu phù hợp", "khi phù hợp",
    "bao gồm nhưng không giới hạn", "nếu khả thi", "trong chừng mực có thể"
  ],
  absolute_claim: [
    "always", "never", "100%", "100 percent", "all the time", "at all times", "under all circumstances", "in every case", "without exception", "zero defects", "any and all",
    "luôn luôn", "không bao giờ", "mọi lúc", "mọi trường hợp", "trong mọi hoàn cảnh", "không ngoại lệ", "bất cứ lúc nào"
  ],
  tbd_left: [
    "tbd", "tbc", "tba", "to be determined", "to be decided", "to be confirmed", "to be defined", "to be announced", "not yet decided", "undecided", "[to be filled]", "xxx", "???",
    "chưa xác định", "chưa quyết định", "chưa chốt", "sẽ bổ sung", "sẽ xác định sau", "sẽ cập nhật sau"
  ]
}

// JS `\b` không hiểu chữ có dấu: ranh giới từ dựa `\p{L}` / `\p{N}`; cụm dài đứng trước để "khi cần thiết" thắng "khi cần"
const WORDING_RE: Readonly<Record<WordingRule, RegExp>> = Object.fromEntries(
  (Object.keys(WORDING_PHRASES) as WordingRule[]).map((rule) => [
    rule,
    new RegExp(
      `(?<![\\p{L}\\p{N}])(?:${[...WORDING_PHRASES[rule]].sort((a, b) => b.length - a.length).map((p) => p.normalize("NFC").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\p{N}])`,
      "giu"
    )
  ])
) as Record<WordingRule, RegExp>

const isQuotedOccurrence = (text: string, index: number, length: number): boolean =>
  /["'“‘`]/.test(text[index - 1] ?? "") && /["'”’`]/.test(text[index + length] ?? "")

/**
 * Yêu cầu CẤM hợp lệ: "shall / must / can never store…", "is never persisted", "…, never from the live data", "Hệ thống không bao giờ…" -
 * trợ động từ, "is / are / be", dấu phẩy đối lập hoặc chủ thể "Hệ thống" ngay trước từ tuyệt đối.
 */
const PROHIBITION_BEFORE = /(?:(?:shall|must|should|will|can|is|are|be|hệ thống(?:\s+phải)?|phải)\s+|,\s*)$/iu
/** "never" / "không bao giờ" cần xét chủ thể đứng trước; từ tuyệt đối khác thì không. */
const NEGATIVE_ABSOLUTES = new Set(["never", "không bao giờ"])

/** Từ tuyệt đối đã có ngưỡng đo được ngay sau ("100% of uploads within 5 seconds") hoặc là cấm hợp lệ ⇒ không cờ. */
const isBoundedAbsolute = (text: string, index: number, hit: string): boolean => {
  const rest = text.slice(index + hit.length)
  if (/\d/.test((rest.split(/[.;\n]/)[0] ?? "").slice(0, 40))) return true
  if (/^100/.test(hit) && /^\s*(?:of|của)(?!\p{L})/iu.test(rest)) return true
  return NEGATIVE_ABSOLUTES.has(hit.toLowerCase()) && PROHIBITION_BEFORE.test(text.slice(0, index))
}

/** "khi cần thiết lập", "nếu cần thiết kế..." là "cần" + động từ, không phải lối thoát. */
const NEED_THEN_VERB = /^\s+(?:lập|kế|bị|đặt)(?!\p{L})/iu

/** Cụm của `rule` có trong `text` (chữ thường, đã khử trùng). Tên riêng / ngoặc kép không tính. */
export const wordingHitsIn = (text: string, rule: WordingRule): string[] => {
  const normalized = text.normalize("NFC")
  const hits = new Set<string>()
  for (const m of normalized.matchAll(WORDING_RE[rule])) {
    const at = m.index ?? 0
    const hit = m[0]
    // chữ viết tắt hoa toàn bộ (TBD) không phải "tên riêng viết hoa giữa câu"
    const allCaps = /\p{L}/u.test(hit) && hit === hit.toUpperCase()
    if (allCaps ? isQuotedOccurrence(normalized, at, hit.length) : isNameOccurrence(normalized, at, hit.length)) continue
    if (rule === "absolute_claim" && isBoundedAbsolute(normalized, at, hit)) continue
    if (rule === "loophole" && /thiết$/i.test(hit) && NEED_THEN_VERB.test(normalized.slice(at + hit.length))) continue
    hits.add(hit.toLowerCase())
  }
  return [...hits]
}

const WORDING_ADVICE: Readonly<Record<WordingRule, string>> = {
  loophole: "cụm này cho phép bỏ qua yêu cầu tuỳ hoàn cảnh - nêu điều kiện cụ thể hoặc liệt kê đủ",
  absolute_claim: "khẳng định tuyệt đối không kiểm thử hết được - thay bằng ngưỡng đo được",
  tbd_left: "yêu cầu còn chỗ chưa quyết - điền giá trị, hoặc chuyển sang mục câu hỏi còn mở"
}

/** Các yêu cầu có chữ do người / AI soạn mà ba luật câu chữ soi; `other_requirements` chỉ soi `tbd_left` (câu hỏi mở thì miễn). */
const WORDING_GROUPS: readonly string[] = ["functions", "nfrs", "business_rules", "constraints", "actors", "common_requirements", "other_requirements"]

/** Khoá đoạn của phần tử còn in nguyên văn file khách (đoạn `spine` chưa sửa): chữ của khách không bị cờ. */
const verbatimItemKeys = (spine: Spine, records: readonly SectionSegments[] | undefined): Set<string> =>
  new Set((records ?? []).flatMap((r) => r.parts.flatMap((p) => (p.kind === "spine" && isVerbatim(spine, p) ? p.items : []))))

/** Từ nối + động từ hành động: "shall validate the file AND send a notification". Ngoài danh sách ⇒ không cờ (ưu tiên ít dương tính giả). */
const EN_ACTION = "(?:send|store|validate|display|save|delete|update|create|accept|reject|notify|export|generate|reset|lock|verify|remove|upload|download)"
const VI_ACTION = "(?:gửi|lưu|kiểm tra|hiển thị|xoá|xóa|cập nhật|tạo|xuất|từ chối|chấp nhận|khoá|khóa)"
const EN_SECOND_ACTION = new RegExp(`(?<![\\p{L}\\p{N}])(?:and then|and/or|as well as|along with|and|or|then)\\s+(?:also\\s+)?${EN_ACTION}(?![\\p{L}\\p{N}])`, "iu")
const VI_SECOND_ACTION = new RegExp(`(?<![\\p{L}\\p{N}])(?:và/hoặc|đồng thời|sau đó|cũng như|và|hoặc|rồi)\\s+${VI_ACTION}(?![\\p{L}\\p{N}])`, "iu")
const EN_SHALL = /(?<![\p{L}\p{N}])shall(?![\p{L}\p{N}])/giu
// "phải" nghĩa khác: "không phải" (là), "bên phải", "phải trái", "phải không"
const VI_SHALL = /(?<![\p{L}\p{N}])(?<!không\s)(?<!bên\s)phải(?![\p{L}\p{N}])(?!\s+(?:trái|không)(?![\p{L}\p{N}]))/giu

/** Câu `shall` gộp nhiều yêu cầu: hai "shall"/"phải", hoặc một "shall"/"phải" nối hai hành động. Từ nối trước shall (điều kiện) không tính. */
const compoundReason = (text: string): string | null => {
  const t = text.normalize("NFC").replace(/"[^"]*"|“[^”]*”/g, " ")
  for (const [shall, second, label] of [[EN_SHALL, EN_SECOND_ACTION, "shall"], [VI_SHALL, VI_SECOND_ACTION, "phải"]] as const) {
    const at = [...t.matchAll(shall)].map((m) => m.index ?? 0)
    if (at.length >= 2) return `có ${at.length} "${label}" trong một câu`
    if (at.length === 1) {
      const joined = second.exec(t.slice(at[0]))
      if (joined) return `"${label}" nối hai việc (${joined[0].trim()})`
    }
  }
  return null
}

const MUST_RE = /(?<![\p{L}\p{N}])must(?:\s+not|n't)?(?![\p{L}\p{N}])/giu

/**
 * Luật câu chữ 29148 §5.2.7. Vàng, waive được, không chặn baseline (khác `vague_wording`). Không cổng bước: chữ đã nằm trong tài liệu.
 * - `loophole` / `absolute_claim` / `tbd_left`: chữ của yêu cầu, ràng buộc, đặc điểm tác nhân (không quét tên, nhãn UI, thông báo).
 * - `must_not_shall` / `compound_requirement`: chỉ `functions[].statements[].text` (có câu shall ⇒ đang theo dạng câu này).
 * Chữ nguyên văn của khách (đoạn còn khớp dấu, chế độ 1 / 3 / 4) và yêu cầu hoãn (`deferred`) không bị cờ.
 */
const requirementWording = (spine: Spine, gate: StepGate, records: readonly SectionSegments[] | undefined): FlagCandidate[] => {
  const verbatim = verbatimItemKeys(spine, records)
  const deferred = new Set([...spine.functions, ...spine.nfrs].filter((x) => x.release === "deferred").map((x) => x.id))
  const openQuestions = new Set(spine.other_requirements.filter((o) => o.kind === "open_question").map((o) => o.id))
  const keyOf = (path: string): string | null => {
    const m = /^(\w+)\[id=(.+)\]$/.exec(path)
    return m ? segmentItemKey(m[1], m[2]) : null
  }
  const skip = (path: string, id: string | null): boolean => (id !== null && deferred.has(id)) || verbatim.has(keyOf(path) ?? "")

  const out: FlagCandidate[] = []
  for (const item of ownedTexts(spine, gate)) {
    const group = item.path.split("[")[0]
    if (!WORDING_GROUPS.includes(group) || skip(item.path, item.target_id)) continue
    const rules: WordingRule[] = group === "other_requirements" ? (openQuestions.has(item.target_id ?? "") ? [] : ["tbd_left"]) : ["loophole", "absolute_claim", "tbd_left"]
    // statements đã có luật riêng về dạng câu; vẫn quét từ khoá trên chữ của câu (condition / text / constraint) như mọi yêu cầu
    const texts = Object.entries(item.fields).filter(([k]) => k !== "name" && k !== "category").flatMap(([, v]) => textsOf(v))
    for (const rule of rules) {
      const found = [...new Set(texts.flatMap((t) => wordingHitsIn(t, rule)))]
      if (found.length === 0) continue
      out.push({
        level: "yellow",
        rule_id: rule,
        section_id: item.section,
        target_id: item.target_id,
        message: `${wordingSubject(spine, item)} có ${found.map((w) => `"${w}"`).join(", ")}: ${WORDING_ADVICE[rule]}`,
        remediation_step: item.step
      })
    }
  }

  for (const f of spine.functions) {
    if (f.release === "deferred" || verbatim.has(segmentItemKey("functions", f.id))) continue
    const must: string[] = []
    const compound: string[] = []
    for (const s of f.statements ?? []) {
      const text = s.text.normalize("NFC").replace(/’/g, "'")
      const mustHit = [...text.matchAll(MUST_RE)].some((m) => !isNameOccurrence(text, m.index ?? 0, m[0].length))
      if (mustHit) must.push(`"${shortQuote(s.text)}"`)
      const why = compoundReason(s.text)
      if (why) compound.push(`"${shortQuote(s.text)}" (${why})`)
    }
    const base = { level: "yellow" as const, section_id: `function:${f.id}`, target_id: f.id, remediation_step: functionStep(spine, f.id, "S-5.2") }
    if (must.length > 0) out.push({ ...base, rule_id: "must_not_shall", message: `Yêu cầu chức năng "${f.name}" có câu dùng "must": ${must.join("; ")} - dùng "shall" cho yêu cầu bắt buộc` })
    if (compound.length > 0) out.push({ ...base, rule_id: "compound_requirement", message: `Yêu cầu chức năng "${f.name}" có câu gộp nhiều việc: ${compound.join("; ")} - tách mỗi câu một việc kiểm chứng được` })
  }
  return out
}

/** Đường dẫn của chức năng mà đổi chúng làm câu yêu cầu (`statements`) lạc hậu: kích hoạt, luồng thường / lỗi, kiểm tra dữ liệu. */
const STATEMENT_BASIS_FIELDS = ["trigger", "normal", "abnormal", "validations"] as const

/**
 * 29148: chức năng là gốc, câu yêu cầu dẫn xuất từ nó. Change request (hoặc lượt sửa nào) đổi trigger / luồng / validation SAU lần
 * cuối `statements` được ghi ⇒ cờ vàng `statement_stale`; bước sở hữu soạn lại câu (ghi `statements`) thì cờ tự gỡ. Cùng một
 * transaction sửa cả hai ⇒ coi là khớp. Chỉ đọc lịch sử `changes` (không lưu trạng thái stale).
 */
const statementStale = (
  spine: Spine,
  changes: readonly (Pick<Change, "seq" | "path"> & { txn?: string })[]
): FlagCandidate[] => {
  if (changes.length === 0) return []
  return spine.functions.flatMap((f): FlagCandidate[] => {
    if ((f.statements ?? []).length === 0) return []
    const own = `functions[id=${f.id}]`
    const lastOf = (prefixes: readonly string[]): (typeof changes)[number] | undefined => {
      let last: (typeof changes)[number] | undefined
      for (const c of changes) {
        if (prefixes.some((p) => c.path === p || c.path.startsWith(`${p}.`) || c.path.startsWith(`${p}[`)) && c.seq > (last?.seq ?? 0)) last = c
      }
      return last
    }
    const basis = lastOf(STATEMENT_BASIS_FIELDS.map((k) => `${own}.${k}`))
    if (!basis) return []
    const written = lastOf([`${own}.statements`])
    if (written && (written.seq > basis.seq || (written.txn !== undefined && written.txn === basis.txn))) return []
    const key = loopKeyOfFunction(spine, f.id)
    return [
      {
        level: "yellow",
        rule_id: "statement_stale",
        section_id: `function:${f.id}`,
        target_id: f.id,
        message: `Chức năng "${f.name}" đã đổi kích hoạt, luồng hoặc kiểm tra dữ liệu sau khi soạn câu yêu cầu - soạn lại câu yêu cầu cho khớp`,
        remediation_step: key && key !== "nonscreen" ? `S-5.4@${key}` : "S-4.4"
      }
    ]
  })
}

/** Chữ gọi phần tử trong câu cờ câu chữ (có tên thì dùng tên, không thì câu trích; không lộ mã nội bộ). */
const wordingSubject = (spine: Spine, item: { path: string; target_id: string | null }): string => {
  const group = item.path.split("[")[0]
  const id = item.target_id
  const el = (spine as unknown as Record<string, { id: string; name?: string; statement?: string }[] | undefined>)[group]?.find((x) => x.id === id)
  const label = { functions: "Yêu cầu chức năng", nfrs: "Yêu cầu phi chức năng", business_rules: "Quy tắc nghiệp vụ", constraints: "Ràng buộc", actors: "Tác nhân", common_requirements: "Yêu cầu chung", other_requirements: "Yêu cầu khác" }[group] ?? "Nội dung"
  const name = el?.name?.trim() || (el?.statement?.trim() ? shortQuote(el.statement) : "")
  return name ? `${label} "${name}"` : label
}

// ─── yellow: content_type_missing (tầng 2) ───────────────────────

/**
 * Loại nội dung ISO 29148 một SRS cần có ⇒ mảng Spine nuôi nó. Chỉ liệt kê loại KHÔNG có luật đỏ "chưa có X" riêng
 * (`array_empty` đã đòi actor, chức năng, thực thể, độ tin cậy, hiệu năng) để một chỗ thiếu không ra hai cờ.
 */
const CONTENT_TYPES: readonly { name: string; section: string; present: (s: Spine) => boolean }[] = [
  { name: "phạm vi sản phẩm (mục nằm trong phạm vi)", section: "fixed:1", present: (s) => s.project.release_scope.in.length > 0 },
  { name: "ràng buộc và quy tắc nghiệp vụ cấp cao", section: "fixed:1", present: (s) => s.business_rules.some((b) => b.tier === "high") },
  { name: "yêu cầu chất lượng khác (bảo mật, bảo trì...)", section: "fixed:4.2.4", present: (s) => nfrCountIn(s, "fixed:4.2.4") > 0 },
  { name: "thuật ngữ", section: "fixed:5.5", present: (s) => s.glossary.length > 0 }
]

const contentTypeMissing = (spine: Spine, gate: StepGate): FlagCandidate[] =>
  CONTENT_TYPES.filter((t) => !t.present(spine) && gate.done(...stepsOf(t.section, spine))).map((t) => ({
    level: "yellow" as const,
    rule_id: "content_type_missing",
    section_id: t.section,
    target_id: t.name,
    message: `Tài liệu chưa có ${t.name} - một SRS theo ISO/IEC/IEEE 29148 cần loại nội dung này`,
    remediation_step: ownerStepOf(t.section, spine)
  }))

// ─── cấu trúc bảng mẫu (soạn section qua chat) ───────────────────

export interface TableStructureBlock {
  kind: string
  rows: string[][] | null
}

export interface TableStructureProblem {
  /** Thứ tự bảng trong mục (từ 1). */
  table: number
  reason: "missing" | "columns" | "header"
  expected: string[]
  actual: string[] | null
}

const headerCell = (cell: string): string => cell.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase()

/**
 * So hàng tiêu đề của từng bảng trong mục do chat soạn với bảng của mẫu: bảng thứ k của bản soạn phải đủ cột và đúng tên cột,
 * đúng thứ tự như bảng thứ k của mẫu. Bản soạn có thêm bảng ngoài mẫu thì bỏ qua. Trả `[]` khi đạt. Hàm thuần - đường soạn mục
 * trống qua chat dùng làm cổng cứng trước khi ghi.
 */
export const checkTableStructure = (template: readonly TableStructureBlock[], draft: readonly TableStructureBlock[]): TableStructureProblem[] => {
  const headerOf = (b: TableStructureBlock): string[] => (b.rows?.[0] ?? []).map((c) => c.trim())
  const expectedTables = template.filter((b) => b.kind === "table" && (b.rows?.length ?? 0) > 0)
  const draftTables = draft.filter((b) => b.kind === "table" && (b.rows?.length ?? 0) > 0)
  const out: TableStructureProblem[] = []
  expectedTables.forEach((t, i) => {
    const expected = headerOf(t)
    const got = draftTables[i]
    if (!got) {
      out.push({ table: i + 1, reason: "missing", expected, actual: null })
      return
    }
    const actual = headerOf(got)
    if (actual.length !== expected.length) out.push({ table: i + 1, reason: "columns", expected, actual })
    else if (actual.some((c, j) => headerCell(c) !== headerCell(expected[j]))) out.push({ table: i + 1, reason: "header", expected, actual })
  })
  return out
}

// ─── entry ───────────────────────────────────────────────────────

/**
 * Chạy toàn bộ luật. `changes` cần cho `section_stale_at_baseline` (status là hàm tính).
 * Kết quả đã khử trùng theo `flagKey`; `section_id` luôn phân giải được.
 */
export const runDeterministicCheck = (
  spine: Spine,
  changes: Pick<Change, "seq" | "path" | "before" | "value" | "step_id">[] = [],
  options: CheckOptions = {}
): FlagCandidate[] => {
  const atBaseline = options.atBaseline ?? false
  const gate = stepGate(spine, atBaseline || (options.ruleProfile?.skipOwnerStepGate ?? false))
  const candidates: FlagCandidate[] = applyRuleProfile([
    ...sectionEmpty(spine, gate, options.ruleProfile?.templateHeadings),
    ...arrayEmpty(spine, gate),
    ...deadReference(spine),
    ...renderError(spine),
    ...diagramStale(spine, options.renderContext ?? { erdNotation: options.erdNotation }),
    ...sequenceComponentMissing(spine, options.renderContext),
    ...withOriginalUseCasesMissing(spine, originalDiagramStale(spine)),
    ...nfrMissingNumber(spine, gate),
    ...duplicateName(spine),
    ...vagueWording(spine),
    ...sourceMissing(spine, gate),
    ...requirementWording(spine, gate, options.ruleProfile?.sectionSegments),
    ...contentTypeMissing(spine, gate),
    ...useCaseRelations(spine),
    ...(atBaseline ? [...unconfirmedAssumption(spine), ...sectionsAtBaseline(spine, changes), ...screenPendingAtBaseline(spine), ...orphanScreenAtBaseline(spine), ...orphanEntityAtBaseline(spine), ...usecaseActorNoPermission(spine)] : []),
    ...screenPlaceholder(spine, atBaseline),
    ...derivedFromChangedAssumption(spine, changes),
    ...statementStale(spine, changes),
    ...functionWithoutUseCase(spine, gate),
    ...cardinality(spine, gate),
    ...useCaseFloating(spine, gate),
    ...useCaseAccountAccessRelation(spine),
    ...namingShape(spine),
    ...actorGeneralizationInvalid(spine),
    ...actorGeneralizationChildrenUnlisted(spine),
    ...actorGeneralizationMissing(spine, gate),
    ...systemNameMissing(spine),
    ...nonEnglishContent(spine, gate),
    ...(options.ruleProfile?.sectionSegments?.length ? originalTextMentionsChanged(spine, options.ruleProfile.sectionSegments) : []),
    ...(options.ruleProfile?.templateLayout
      ? [
          ...fixedTemplateGaps(spine, options.ruleProfile.templateLayout, options.ruleProfile.templateWrappers, options.ruleProfile.templateFilled, options.ruleProfile.templateMissing, options.ruleProfile.templateKept),
          ...standardSectionMissing(spine, options.ruleProfile.templateLayout, options.ruleProfile.templateKept)
        ]
      : []),
    ...(options.ruleProfile?.templateMissing?.size ? migrationMissing(spine, options.ruleProfile.templateMissing, options.ruleProfile.templateFilled, options.ruleProfile.templateHeadings) : []),
    ...(options.ruleProfile?.checkSectionReferences ? sectionReferencesAfterMigration(spine, options.ruleProfile.referenceBaseline) : [])
  ].filter((c) => !outsideTemplate(c, options.ruleProfile?.templateLayout) && !inOutOfScopeSection(c, options.ruleProfile?.outOfScope)), options.ruleProfile)

  const index = buildIdIndex(spine)
  const seen = new Set<string>()
  const out: FlagCandidate[] = []
  for (const c of candidates) {
    const safe = sectionKeyExists(index, c.section_id) ? c : { ...c, section_id: "fixed:I" }
    const key = flagKey(safe)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(safe)
  }
  return out
}
