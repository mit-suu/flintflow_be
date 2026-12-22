/**
 * human-labels.ts
 * ─────────────────────────────────────────────────────────────────
 * Nhãn cho người đọc thay cho mã kỹ thuật trong câu chữ BE sinh ra (thông điệp cờ, lỗi CR, gap report, thông báo):
 * path Spine (`use_cases[id=UC-01].description`), khoá section (`fixed:2.2.1`), mã luật cờ (`section_empty`),
 * loại sơ đồ, nhóm NFR. Chỉ đổi **chữ hiển thị** — field máy trong JSON (`rule_id`, `section_id`, `path`) giữ nguyên.
 *
 * Bảng nhãn chép theo FE (`app/projects/[id]/_components/mode1/spine-labels.ts`) để hai phía nói cùng một chữ.
 * Khác FE: path/khoá không đọc được ⇒ nhãn chung ("Một phần tử trong tài liệu"), không trả nguyên mã.
 */

import { FIXED_SECTIONS } from "./section-registry.js"
import type { Diagram, DiagramKind, NfrCategory, Spine } from "./spine.types.js"

export const ENTITY_LABELS: Readonly<Record<string, string>> = {
  project: "Thông tin dự án",
  features: "Tính năng",
  actors: "Tác nhân",
  roles: "Vai trò",
  use_cases: "Use case",
  screens: "Màn hình",
  permissions: "Phân quyền",
  entities: "Thực thể dữ liệu",
  functions: "Chức năng",
  validations: "Kiểm tra dữ liệu",
  nfrs: "Yêu cầu phi chức năng",
  business_rules: "Quy tắc nghiệp vụ",
  common_requirements: "Yêu cầu chung",
  messages: "Thông báo hệ thống",
  other_requirements: "Yêu cầu khác",
  glossary: "Thuật ngữ",
  constraints: "Ràng buộc",
  addendum: "Ghi chú bổ sung",
  custom_sections: "Mục riêng",
  diagrams: "Sơ đồ",
  assumptions: "Giả định"
}

export const FIELD_LABELS: Readonly<Record<string, string>> = {
  id: "Mã",
  name: "Tên",
  description: "Mô tả",
  kind: "Loại",
  type: "Loại",
  aliases: "Tên khác",
  actor_id: "Tác nhân",
  actor_ids: "Tác nhân",
  parent_id: "Tác nhân cha",
  platforms: "Nền tảng",
  function_ids: "Chức năng liên quan",
  includes: "Include",
  extends: "Extend",
  feature_id: "Tính năng",
  screen_id: "Màn hình",
  role_id: "Vai trò",
  action: "Thao tác",
  flow_to: "Chuyển tới màn",
  attributes: "Thuộc tính",
  feature_ids: "Tính năng dùng",
  states: "Trạng thái",
  transitions: "Chuyển trạng thái",
  interactions: "Tương tác actor - hệ thống",
  component_interactions: "Tương tác giữa các thành phần",
  activity_nodes: "Bước của luồng xử lý",
  activity_flows: "Luồng giữa các bước",
  artifacts: "Artifact triển khai",
  components: "Component chạy trên nút",
  protocol: "Giao thức",
  guard: "Điều kiện rẽ nhánh",
  is_popup: "Là popup",
  tabs: "Tab",
  primary_function_id: "Chức năng chính",
  relations: "Quan hệ",
  order: "Thứ tự",
  trigger: "Điều kiện kích hoạt",
  normal: "Luồng chính",
  abnormal: "Luồng ngoại lệ",
  validations: "Kiểm tra dữ liệu",
  business_rule_ids: "Quy tắc nghiệp vụ",
  source_validation_ids: "Kiểm tra nguồn",
  priority: "Độ ưu tiên",
  statement: "Nội dung",
  category: "Nhóm",
  metric: "Chỉ số đo",
  threshold: "Ngưỡng",
  threshold_ms: "Ngưỡng (ms)",
  tier: "Mức",
  code: "Mã",
  text: "Nội dung",
  term: "Thuật ngữ",
  term_native: "Thuật ngữ (tiếng Việt)",
  definition: "Định nghĩa",
  heading: "Tiêu đề",
  blocks: "Nội dung",
  content: "Nội dung",
  topic: "Chủ đề",
  rationale: "Lý do",
  statements: "Câu yêu cầu",
  condition: "Điều kiện",
  constraint: "Ràng buộc đo được",
  characteristics: "Đặc điểm người dùng",
  status: "Trạng thái",
  system_name: "Tên hệ thống",
  vision: "Tầm nhìn",
  goals: "Mục tiêu",
  domain: "Lĩnh vực",
  release_scope: "Phạm vi phát hành",
  // Ghi chú Brief (P06: chat từng in "Cập nhật ghi chú: … · target_section")
  target_section: "Mục trong tài liệu",
  content_en: "Nội dung tiếng Anh",
  statement_vi: "Nội dung tiếng Việt",
  captured_at: "Thời điểm ghi"
}

export const fieldLabel = (field: string): string => FIELD_LABELS[field] ?? field

/** Nhãn chung khi path không đọc được — không bao giờ in nguyên path. */
export const UNKNOWN_PATH_LABEL = "Một phần tử trong tài liệu"

const SEGMENT = /\.?([a-z_]+)(?:\[([^\]]*)\])?/y

const parsePathLabel = (path: string, entityName?: string): string | null => {
  const parts: { name: string; selector: string | undefined }[] = []
  const re = new RegExp(SEGMENT.source, "y")
  let m: RegExpExecArray | null
  while (re.lastIndex < path.length && (m = re.exec(path))) parts.push({ name: m[1], selector: m[2] })
  if (!parts.length || re.lastIndex !== path.length || !(parts[0].name in ENTITY_LABELS)) return null

  const out: string[] = []
  let field: string | null = null
  for (const p of parts) {
    if (p.selector === undefined && p.name !== "project") {
      field = p.name
      continue
    }
    const label = ENTITY_LABELS[p.name] ?? fieldLabel(p.name)
    if (p.selector === undefined) out.push(label)
    else if (p.selector === "") out.push(`${label} (thêm mới)`)
    else {
      const key = p.selector.includes("=") ? p.selector.slice(p.selector.indexOf("=") + 1) : p.selector
      out.push(/^\d+$/.test(key) ? `${label} #${Number(key) + 1}` : `${label} ${key}`)
    }
    field = null
  }
  if (entityName && parts[0].selector) out[0] += ` (${entityName})`
  return field ? `${out.join(" › ")} - ${fieldLabel(field)}` : out.join(" › ")
}

/**
 * `use_cases[id=UC-2.4].description` ⇒ "Use case UC-2.4 — Mô tả"; `actors[]` ⇒ "Tác nhân (thêm mới)";
 * `project.code` ⇒ "Thông tin dự án — Mã". Không đọc được ⇒ "Một phần tử trong tài liệu". Có `entityName` ⇒ ghép sau mã phần
 * tử: "Tác nhân A01 (Learner) — Loại".
 */
export const pathLabel = (path: string, entityName?: string): string => parsePathLabel(path, entityName) ?? UNKNOWN_PATH_LABEL

const PATH_IN_TEXT = new RegExp(
  `\\b(?:project\\.[a-z_]+|(?:${Object.keys(ENTITY_LABELS).join("|")})\\[[^\\]\\s]*\\](?:\\.[a-z_]+(?:\\[[^\\]\\s]*\\])?)*)`,
  "g"
)

/** Đổi mọi path Spine nằm trong một câu (vd thông điệp bất biến của op engine) sang nhãn. */
export const humanizeText = (text: string): string => text.replace(PATH_IN_TEXT, (p) => parsePathLabel(p) ?? p)

type NamedElementSource = Partial<Pick<Spine, "screens" | "actors" | "roles" | "features" | "functions" | "entities">>
const NAMED_COLLECTIONS = ["screens", "actors", "roles", "features", "functions", "entities"] as const
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const idKey = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")
/** Tên dùng được để thay mã: không rỗng, không trùng mã (sau chuẩn hoá), không chứa mã - kẻo ra "BR-07 (BR-07)". */
const usableName = (id: string, name: string | undefined | null): boolean => {
  const n = name?.trim()
  return !!n && idKey(n) !== idKey(id) && !n.toLowerCase().includes(id.toLowerCase())
}
/** "X (X)" (cùng chữ sau chuẩn hoá, có / không nháy) ⇒ "X". */
const ECHO_PAIR = /(['"‘“][^'"’”\n]+['"’”]|[\p{L}\p{N}][\w.-]*)\s*\(\s*['"‘“]?([^'"’”()\n]+?)['"’”]?\s*\)/gu
const collapseEcho = (text: string): string => text.replace(ECHO_PAIR, (m, first: string, again: string) => (idKey(first) === idKey(again) ? first : m))

/**
 * Câu model viết cho người đọc (câu hỏi làm rõ khi sửa mục) mà vẫn chép mã phần tử: `S02` ⇒ `'Reset Password'`. Mã
 * trong ngoặc đứng ngay sau chính tên của nó (`'Login' (S01)`) thì bỏ hẳn. Mã use case (`UC-01`) là mã tài liệu nên
 * giữ; mã không có trong spine giữ nguyên.
 */
export const nameElementIds = (text: string, spine: NamedElementSource, extra?: ReadonlyMap<string, string>): string => {
  const names = new Map<string, string>()
  for (const key of NAMED_COLLECTIONS) {
    for (const el of spine[key] ?? []) if (usableName(el.id, el.name) && !names.has(el.id)) names.set(el.id, el.name!.trim())
  }
  // FLF-474: tên của phần tử không có field `name` (mục riêng, quy tắc, thông báo…) do nơi gọi dựng sẵn (`internalElementNames`)
  for (const [id, name] of extra ?? []) if (usableName(id, name) && !names.has(id)) names.set(id, name.trim())
  if (names.size === 0) return collapseEcho(text)
  const alt = [...names.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join("|")
  const quoted = (id: string) => `'${names.get(id)}'`

  const withoutEcho = text.replace(new RegExp(`\\s*\\((${alt})\\)`, "g"), (match, id: string, offset: number) =>
    text.slice(Math.max(0, offset - 80), offset).toLowerCase().includes(names.get(id)!.toLowerCase()) ? "" : ` ${quoted(id)}`
  )
  return collapseEcho(withoutEcho.replace(new RegExp(`['"‘“]?(?<![\\w.-])(${alt})(?![\\w-]|\\.\\d)['"’”]?`, "g"), (_m, id: string) => quoted(id)))
}

/**
 * FLF-480: lưới an toàn cho lời model viết cho người đọc (tin cổng) khi nó vẫn chép mã nội bộ của phần tử đã bị xoá nên
 * không còn tên để thay ("Đã đóng 11 điểm còn mở (OR01, OR05 đến OR14)"). Dãy mã (cách nhau dấu phẩy / "và" / "đến" /
 * "and" / "to") nằm trong ngoặc ⇒ bỏ cả ngoặc; nằm ngoài ngoặc ⇒ bỏ dãy. Mã tài liệu có gạch nối (`BR-75`, `UC-01`)
 * không đụng tới.
 */
const CODE = String.raw`(?:OR|BR|MSG|CR|AD|AS|DC|FL|N|FN|CS|A|S|R|E|F)\d{2,3}`
const CODE_RUN = String.raw`${CODE}(?:\s*(?:,|;|và|đến|tới|and|to|-)\s*${CODE})*`
const PAREN_CODES = new RegExp(String.raw`\s*[(（]\s*${CODE_RUN}\s*[)）]`, "g")
const BARE_CODES = new RegExp(String.raw`(?<![\w-])${CODE_RUN}(?![\w-])`, "g")
export const stripInternalCodes = (text: string): string =>
  text
    .replace(PAREN_CODES, "")
    .replace(BARE_CODES, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.;:!?])/g, "$1")

/** Mã nội bộ do bộ cấp mã sinh (`BR07`, `MSG03`, `N02`), khác mã tài liệu có gạch nối (`BR-75`) là mã người đọc thấy trong tài liệu. */
const INTERNAL_ID: Readonly<Record<string, RegExp>> = {
  business_rules: /^BR\d+$/,
  messages: /^M(?:SG)?-?\d+$/,
  nfrs: /^N\d+$/,
  // FLF-480: câu hỏi mở / yêu cầu khác (`OR10`) lộ trong lời chat và ghi chú xem trước
  other_requirements: /^OR\d+$/,
  common_requirements: /^CR\d+$/,
  addendum: /^AD\d+$/,
  assumptions: /^AS\d+$/
}

/**
 * FLF-474: tên người đọc được cho phần tử mà `nameElementIds` không có field `name` để thay ("CS27" lộ ra trong câu hỏi làm
 * rõ): mục riêng (`custom_sections`) ⇒ `customTitle(id)` (tiêu đề; phần nối tiêu đề rỗng do nơi gọi đặt tên theo mục chủ);
 * quy tắc nghiệp vụ / thông báo / yêu cầu phi chức năng mang mã nội bộ ⇒ câu trích ngắn. Mã tài liệu (`BR-75`) giữ nguyên.
 */
export const internalElementNames = (
  spine: Partial<Pick<Spine, "custom_sections" | "business_rules" | "messages" | "nfrs" | "other_requirements" | "common_requirements" | "addendum" | "assumptions">>,
  customTitle?: (sectionId: string) => string
): Map<string, string> => {
  const out = new Map<string, string>()
  for (const c of spine.custom_sections ?? []) {
    const title = c.heading?.trim() || customTitle?.(`custom:${c.id}`)?.trim()
    if (title) out.set(c.id, title)
  }
  const quoted: [keyof typeof INTERNAL_ID, readonly { id: string; statement?: string; statement_vi?: string | null; text?: string; content?: string }[]][] = [
    ["business_rules", spine.business_rules ?? []],
    ["messages", spine.messages ?? []],
    ["nfrs", spine.nfrs ?? []],
    ["other_requirements", spine.other_requirements ?? []],
    ["common_requirements", spine.common_requirements ?? []],
    ["addendum", spine.addendum ?? []],
    ["assumptions", spine.assumptions ?? []]
  ]
  for (const [key, list] of quoted) {
    for (const el of list) {
      const quote = (el.statement_vi ?? el.statement ?? el.text ?? el.content ?? "").trim()
      if (quote && INTERNAL_ID[key].test(el.id)) out.set(el.id, shortQuote(quote))
    }
  }
  return out
}

/** Field tên của phần tử, theo thứ tự ưu tiên; phần tử không có tên (quy tắc, thông báo…) thì trích câu chính. */
const ELEMENT_NAME_FIELDS = ["name", "term", "title"] as const
const ELEMENT_TEXT_FIELDS = ["statement", "text", "description", "content"] as const
/** Số ký tự tối đa của câu trích khi phần tử không có tên. */
const ELEMENT_QUOTE_MAX = 60

export const shortQuote = (text: string): string => {
  const t = text.replace(/\s+/g, " ").trim()
  return t.length > ELEMENT_QUOTE_MAX ? `${t.slice(0, ELEMENT_QUOTE_MAX).trimEnd()}…` : t
}

/**
 * FLF-411 (U2-5): tên phần tử cho câu chữ, không mã nội bộ: `tác nhân "Customer"`, `yêu cầu khác "The system shall…"`,
 * `use case UC-01` (mã use case là mã tài liệu). `el` = phần tử trong Spine (có thể thiếu); `name` = tên đọc được từ bản
 * trích (thắng tên trong Spine). Không tên, không câu ⇒ chỉ loại phần tử. Chữ thường ở đầu để đặt giữa câu.
 */
export const elementLabel = (entity: string, id: string | null, el?: Record<string, unknown> | null, name?: string | null): string => {
  if (entity === "project") return ENTITY_LABELS.project
  const label = (ENTITY_LABELS[entity] ?? "Phần tử").toLowerCase()
  const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)
  const own = text(name) ?? ELEMENT_NAME_FIELDS.map((f) => text(el?.[f])).find((x) => x !== null) ?? null
  if (own) return `${label} "${own}"`
  if (entity === "use_cases" && id) return `${label} ${id}`
  const quote = ELEMENT_TEXT_FIELDS.map((f) => text(el?.[f])).find((x) => x !== null)
  return quote ? `${label} "${shortQuote(quote)}"` : label
}

// ─── section ─────────────────────────────────────────────────────

const FIXED_BY_ID: ReadonlyMap<string, { number: string; title: string }> = new Map(
  FIXED_SECTIONS.map((s) => [s.id, { number: s.id.slice("fixed:".length), title: s.title_en }])
)

type SectionSource = Partial<Pick<Spine, "features" | "functions" | "custom_sections">>

/**
 * Tên mục cho câu chữ: `fixed:5.5` ⇒ "5.5 Glossary" (tiêu đề mẫu FPT, như FE); `feature:F01` ⇒ `tính năng "Đăng nhập"`;
 * `custom:CS07` ⇒ `mục riêng "Phụ lục A"`. Id tạm `feature:@B0012`, id lạ ⇒ nhãn chung — không in khoá thô.
 * Chữ thường ở đầu (trừ số mục) để đặt giữa câu; đầu câu thì `capitalize`.
 */
export const sectionLabel = (sectionId: string | null | undefined, spine?: SectionSource): string => {
  if (!sectionId) return "một mục của tài liệu"
  const fixed = FIXED_BY_ID.get(sectionId)
  if (fixed) return `${fixed.number} ${fixed.title}`
  const at = sectionId.indexOf(":")
  const kind = at >= 0 ? sectionId.slice(0, at) : sectionId
  const key = at >= 0 ? sectionId.slice(at + 1) : ""
  if (kind === "group") return `mục ${key}`
  if (kind === "feature") {
    if (key === "*") return "các tính năng"
    const name = spine?.features?.find((f) => f.id === key)?.name
    return name ? `tính năng "${name}"` : key.startsWith("@") ? "tính năng (chưa đặt mã)" : `tính năng ${key}`
  }
  if (kind === "function") {
    const name = spine?.functions?.find((f) => f.id === key)?.name
    return name ? `chức năng "${name}"` : key.startsWith("@") ? "chức năng (chưa đặt mã)" : `chức năng ${key}`
  }
  if (kind === "custom") {
    const heading = spine?.custom_sections?.find((c) => c.id === key)?.heading.trim()
    return heading ? `mục riêng "${heading}"` : "mục riêng"
  }
  if (sectionId === "unmapped") return "mục không khớp mẫu"
  return "một mục của tài liệu"
}

/** Như `sectionLabel`, mục cố định có thêm ngoặc kép: `Mục "5.5 Glossary"` / `Nội dung tính năng "Auth"`. */
export const quotedSectionLabel = (sectionId: string | null | undefined, spine?: SectionSource): string =>
  sectionId && FIXED_BY_ID.has(sectionId) ? `"${sectionLabel(sectionId, spine)}"` : sectionLabel(sectionId, spine)

// ─── luật cờ ─────────────────────────────────────────────────────

export const RULE_LABELS: Readonly<Record<string, string>> = {
  // cờ của tài liệu (deterministic-check + cờ do AI đặt)
  section_empty: "Mục còn trống",
  array_empty: "Danh sách còn trống",
  dead_reference: "Tham chiếu tới phần không tồn tại",
  render_error: "Lỗi vẽ sơ đồ",
  diagram_stale: "Sơ đồ chưa cập nhật",
  original_diagram_stale: "Hình gốc lệch dữ liệu",
  original_diagram_incomplete: "Hình gốc thiếu use case",
  original_text_mentions_changed: "Đoạn văn gốc nhắc tới phần đã đổi",
  nfr_missing_number: "Yêu cầu phi chức năng thiếu số đo",
  usecase_relation_invalid: "Quan hệ include/extend không hợp lệ",
  unconfirmed_assumption: "Giả định chưa xác nhận",
  section_stale_at_baseline: "Mục cần xem lại",
  section_awaiting_reaccept: "Mục chờ chấp nhận lại",
  screen_pending_at_baseline: "Màn hình chưa mô tả xong",
  orphan_screen_at_baseline: "Màn hình mồ côi (không ai dùng hoặc không nằm trong luồng)",
  orphan_screen: "Màn hình không nằm trong luồng nào",
  screen_no_actor: "Màn hình chưa có tác nhân nào dùng",
  orphan_actor: "Tác nhân chưa gắn use case",
  actor_no_usecase: "Tác nhân không còn use case riêng",
  usecase_no_function: "Use case chưa gắn chức năng",
  screen_no_function: "Màn hình chưa có chức năng",
  empty_feature: "Tính năng chưa có màn hình hay chức năng",
  role_no_actor: "Vai trò chưa gắn tác nhân",
  non_english_content: "Nội dung chưa phải tiếng Anh",
  usecase_floating: "Use case không gắn tác nhân",
  usecase_auth_relation: "Use case đăng nhập đặt sai quan hệ",
  usecase_name_semantic: "Tên use case chưa rõ nghĩa",
  usecase_name_style: "Tên use case chưa đúng dạng",
  actor_name_shape: "Tên tác nhân chưa đúng dạng",
  actor_generalization_invalid: "Kế thừa tác nhân không hợp lệ",
  actor_generalization_children_unlisted: "Mô tả tác nhân tổng quát chưa nêu tác nhân con",
  actor_generalization_missing: "Thiếu tác nhân tổng quát cho use case dùng chung",
  system_name_missing: "Thiếu tên hệ thống",
  screen_placeholder: "Màn hình còn để trống",
  derived_from_changed_assumption: "Dựa trên giả định đã đổi",
  function_without_uc: "Chức năng chưa thuộc use case nào",
  orphan_entity: "Thực thể tách khỏi ERD",
  verification_orphan: "Kiểm chứng trỏ yêu cầu không có",
  orphan_entity_at_baseline: "ERD chưa liên kết thành một khối",
  usecase_actor_no_permission: "Tác nhân của use case không có quyền trên màn",
  unresolved_many_to_many: "Quan hệ nhiều–nhiều chưa tách thực thể trung gian",
  template_section_absent: "Mẫu bắt buộc không có mục này",
  template_section_empty: "Mục của mẫu chưa có nội dung",
  standard_section_missing: "Mẫu chuẩn FlintFlow có mục mà tài liệu chưa có",
  duplicate_name: "Trùng tên hoặc mã",
  vague_wording: "Yêu cầu dùng từ chưa rõ nghĩa",
  source_missing: "Yêu cầu chưa ghi nguồn",
  content_type_missing: "Thiếu loại nội dung theo chuẩn SRS",
  loophole: "Yêu cầu có lối thoát",
  absolute_claim: "Yêu cầu khẳng định tuyệt đối",
  tbd_left: "Yêu cầu còn chỗ chưa quyết",
  must_not_shall: "Câu yêu cầu dùng must thay shall",
  compound_requirement: "Câu yêu cầu gộp nhiều việc",
  statement_stale: "Câu yêu cầu chưa khớp chức năng",
  import_semantic: "AI phát hiện vấn đề nội dung",
  import_image_unread: "Ảnh chưa đọc được",
  import_unresolved_ref: "Quyền chưa khớp màn / vai trò",
  import_needs_review: "Cần xem",
  import_title_content_mismatch: "Tiêu đề và nội dung khác nhau",
  accepted_as_is: "Chấp nhận nguyên trạng",
  goal_not_covered: "Mục tiêu chưa được đáp ứng",
  feature_no_goal: "Tính năng không phục vụ mục tiêu nào",
  goal_no_kpi: "Mục tiêu chưa có chỉ số đo",
  domain_gap: "Thiếu chức năng thường có của domain",
  cr_consistency: "Chưa nhất quán sau khi sửa",
  cr_old_value_left: "Còn giá trị cũ sau khi sửa",
  old_value_left: "Còn giá trị cũ trong phần tử",
  // luật kiểm đề xuất CR (3.7)
  unconcluded: "Chưa có kết luận",
  element_missing: "Phần tử không còn trong tài liệu",
  path_not_locked: "Chưa được khoá cho CR này",
  no_proposal: "Thiếu đề xuất",
  edit_without_ops: "Kết luận sửa nhưng chưa có nội dung sửa",
  block_edit_invalid: "Chỗ sửa trong bảng không khớp nội dung hiện tại",
  edit_no_change: "Đề xuất không thay đổi gì",
  op_path_not_locked: "Sửa vào phần CR không giữ",
  op_outside_section: "Sửa ngoài phạm vi của vị trí",
  comment_empty: "Comment còn trống",
  op_invalid: "Nội dung sửa sai định dạng",
  new_red_flag: "Làm phát sinh lỗi đỏ mới",
  wrong_language: "Viết khác ngôn ngữ tài liệu"
}

/** Mã lạ ⇒ chuỗi rỗng: câu thông điệp đã đủ nghĩa (như FE). */
export const ruleLabel = (ruleId: string): string => RULE_LABELS[ruleId] ?? ""

/** Nhận xét do AI đặt tên (`rule` trong output `findings` của skill import-semantic-check / cr-consistency). */
export const AI_FINDING_LABELS: Readonly<Record<string, string>> = {
  ambiguity: "Diễn đạt mơ hồ",
  fr_nfr_conflict: "Chức năng mâu thuẫn yêu cầu phi chức năng",
  semantic_duplicate: "Trùng ý",
  term_drift: "Thuật ngữ không thống nhất",
  missing_acceptance: "Thiếu kết quả kiểm chứng được",
  feature_no_goal: "Tính năng không phục vụ mục tiêu nào",
  goal_no_kpi: "Mục tiêu chưa có chỉ số đo",
  contradiction: "Mâu thuẫn",
  dangling_reference: "Còn nhắc tới phần đã đổi",
  incomplete_edit: "Sửa chưa đủ",
  design_in_requirement: "Yêu cầu nêu cách làm thay vì khả năng cần có",
  negative_statement: "Yêu cầu viết dạng phủ định",
  passive_voice: "Yêu cầu viết dạng bị động"
}

export const aiFindingLabel = (rule: string): string => AI_FINDING_LABELS[rule] ?? ""

// ─── sơ đồ, NFR ──────────────────────────────────────────────────

export const DIAGRAM_KIND_LABELS: Readonly<Record<DiagramKind, string>> = {
  context: "sơ đồ ngữ cảnh",
  usecase: "sơ đồ use case",
  screen_flow: "sơ đồ luồng màn hình",
  erd: "sơ đồ ERD",
  class: "sơ đồ lớp",
  state_machine: "sơ đồ trạng thái",
  sequence: "sơ đồ tuần tự",
  activity: "sơ đồ hoạt động",
  deployment: "sơ đồ triển khai",
  screen_layout: "bố cục màn hình"
}

export const NFR_CATEGORY_LABELS: Readonly<Record<NfrCategory, string>> = {
  interface: "giao tiếp ngoài",
  usability: "khả năng sử dụng",
  reliability: "độ tin cậy",
  performance: "hiệu năng",
  security: "bảo mật",
  availability: "tính sẵn sàng",
  maintainability: "khả năng bảo trì",
  portability: "khả năng di chuyển",
  other: "thuộc tính khác"
}

/**
 * Sơ đồ trong câu chữ, không in id hình hay mã loại: `sơ đồ use case (mục "2.2.1 Use Case Diagram")`,
 * `bố cục màn hình "Login"`.
 */
export const diagramLabel = (
  d: Pick<Diagram, "kind" | "owner_id" | "section">,
  spine?: SectionSource & Partial<Pick<Spine, "screens">>
): string => {
  const kind = DIAGRAM_KIND_LABELS[d.kind] ?? "sơ đồ"
  if (d.kind === "screen_layout") {
    const owner = spine?.screens?.find((s) => s.id === d.owner_id)?.name ?? spine?.functions?.find((f) => f.id === d.owner_id)?.name
    return owner ? `${kind} "${owner}"` : kind
  }
  return `${kind} (mục ${quotedSectionLabel(d.section, spine)})`
}

export const capitalize =(text: string): string => (text ? text[0].toUpperCase() + text.slice(1) : text)
