/**
 * labels.ts
 * ─────────────────────────────────────────────────────────────────
 * Bảng nhãn cố định theo ngôn ngữ tài liệu (FLF-265, D13/D14): mọi chữ do renderer / assemble / docx-writer tự sinh
 * (tiêu đề cột, heading con, nhãn mục con, chú thích hình, câu ghép, nhãn enum, §I, bìa, mục lục…) gom về một chỗ.
 * Nội dung Spine KHÔNG đi qua đây — chỉ chữ của máy; giá trị Spine chèn vào mẫu câu giữ nguyên.
 *
 * Hai lớp, để bản mode 1 (tài liệu nhập) không đổi byte nào:
 *  - `VI_LABELS` / `VI_SECTION_TITLES` — bảng có từ FLF-184, dùng cho cả đường layout mode 1 (`layout-sections.ts`).
 *    KHÔNG thêm key vào hai bảng này: thêm là đổi bản in mode 1 tiếng Việt.
 *  - Mọi bảng còn lại (`VI_FPT_LABELS`, enum, câu ghép, nhóm heading, nhãn phase, chữ của writer) chỉ dùng khi tài
 *    liệu theo mẫu FPT (mode 2 — `assemble.service#buildSections`) được yêu cầu ra tiếng Việt.
 * Không truyền ngôn ngữ (mặc định) ⇒ tiếng Anh, y như trước.
 */

import type { ActorKind, NfrCategory, OtherRequirementKind, Priority, ValidationKind } from "../spine/spine.types.js"

/** Ngôn ngữ tài liệu render — controller đặt từ `translation.service#projectLanguages` (FLF-265 §3.1), không từ query. */
export type DocumentLanguage = "vi" | "en"

export const isVietnamese = (language: string | undefined): boolean => !!language && language.toLowerCase().startsWith("vi")

// ─── nhãn dùng chung mode 1 + mode 2 (FLF-184) ─────────────────────

/**
 * Tiêu đề cột bảng, heading con, chú thích hình mà renderer tự sinh. Mặc định tiếng Anh (mode 2); tài liệu import
 * tiếng Việt (`TemplateProfile.language = "vi"`) dùng bản dịch dưới — nội dung Spine giữ nguyên, chỉ đổi nhãn.
 */
export const VI_LABELS: Readonly<Record<string, string>> = {
  ID: "Mã",
  Name: "Tên",
  Kind: "Loại",
  Description: "Mô tả",
  Actors: "Tác nhân",
  // FLF-468 (lát D, ChoViet #11): cột thiếu bản dịch khiến bảng tiếng Việt (mode 1, không qua `VI_FPT_LABELS`) lẫn chữ
  // Anh — "Rule" (§5.1 Quy tắc nghiệp vụ), "Context" (§5.3 bảng thông báo, cả đoạn dựng lại ngoài đoạn — `trailing`).
  // Không thêm "Role" / "Actor" ở đây: hai nhãn đó chỉ dành cho mẫu FPT (`VI_FPT_LABELS`), mode 1 giữ tiếng Anh như cũ.
  Rule: "Quy tắc",
  Context: "Ngữ cảnh",
  Screen: "Màn hình",
  Type: "Kiểu",
  Feature: "Chức năng",
  "System Function": "Chức năng hệ thống",
  Trigger: "Kích hoạt",
  Entity: "Thực thể",
  Relations: "Quan hệ",
  Statement: "Yêu cầu",
  Metric: "Chỉ số",
  Threshold: "Ngưỡng",
  Priority: "Ưu tiên",
  Category: "Nhóm",
  Code: "Mã",
  Text: "Nội dung",
  Functions: "Chức năng",
  Term: "Thuật ngữ",
  Native: "Tiếng Việt",
  Definition: "Định nghĩa",
  Goals: "Mục tiêu",
  "Release 1.0 Scope": "Phạm vi phát hành 1.0",
  "In Scope": "Trong phạm vi",
  "Out of Scope": "Ngoài phạm vi",
  "High-Level Business Rules": "Quy tắc nghiệp vụ tổng quát",
  "External Systems": "Hệ thống bên ngoài",
  "Normal Flow": "Luồng chính",
  "Abnormal Flow": "Luồng ngoại lệ",
  Validations: "Kiểm tra dữ liệu",
  "Business Rules": "Quy tắc nghiệp vụ",
  Screens: "Màn hình",
  "Figure - System Context Diagram": "Hình - Sơ đồ ngữ cảnh hệ thống",
  "Use Case Diagram": "Sơ đồ use case",
  "Screens Flow Diagram": "Sơ đồ luồng màn hình",
  "Screens flow -": "Luồng màn hình -",
  "Entity Relationship Diagram": "Sơ đồ quan hệ thực thể",
  "Class Diagram": "Sơ đồ lớp",
  "State Machine Diagram": "Sơ đồ trạng thái",
  "Screen Layout": "Bố cục màn hình"
}

/** Tiêu đề section FPT tiếng Việt — dùng khi assemble chèn mục FPT mà file người dùng không có. */
export const VI_SECTION_TITLES: Readonly<Record<string, string>> = {
  "fixed:1": "Tổng quan sản phẩm",
  "fixed:2.1": "Tác nhân",
  "fixed:2.2.1": "Sơ đồ use case",
  "fixed:2.2.2": "Đặc tả use case",
  "fixed:3.1.1": "Luồng màn hình",
  "fixed:3.1.2": "Mô tả màn hình",
  "fixed:3.1.3": "Phân quyền màn hình",
  "fixed:3.1.4": "Chức năng không có màn hình",
  "fixed:3.1.5": "Sơ đồ quan hệ thực thể",
  "fixed:4.1": "Giao tiếp hệ thống ngoài",
  "fixed:4.2.1": "Tính khả dụng",
  "fixed:4.2.2": "Độ tin cậy",
  "fixed:4.2.3": "Hiệu năng",
  "fixed:4.2.4": "Thuộc tính đặc thù",
  "fixed:5.1": "Quy tắc nghiệp vụ",
  "fixed:5.2": "Yêu cầu chung",
  "fixed:5.3": "Danh sách thông báo",
  "fixed:5.4": "Yêu cầu khác",
  "fixed:5.5": "Thuật ngữ"
}

/** Nhãn cố định theo ngôn ngữ — thiếu bản dịch ⇒ giữ tiếng Anh. Bảng của mode 1 (không đổi). */
export const labelFor = (language: string | undefined, text: string): string => (isVietnamese(language) ? (VI_LABELS[text] ?? text) : text)

// ─── nhãn riêng của mẫu FPT (mode 2) ──────────────────────────────

/** `VI_LABELS` + các nhãn chỉ mẫu FPT sinh ra (bảng use case, ma trận quyền, khung §3.x.y, `N/A`…). */
export const VI_FPT_LABELS: Readonly<Record<string, string>> = {
  ...VI_LABELS,
  "Use Case": "Use case",
  "Use Case Description": "Mô tả use case",
  Includes: "Bao gồm",
  Extends: "Mở rộng",
  Role: "Vai trò",
  Actor: "Tác nhân",
  "#": "STT",
  "N/A": "Không có",
  // Khung §3.x.y mẫu FPT
  "Function trigger": "Kích hoạt chức năng",
  "Function description": "Mô tả chức năng",
  "Screen layout": "Bố cục màn hình",
  "Function details": "Chi tiết chức năng",
  // 11 nhãn mục con
  "Navigation path": "Đường dẫn điều hướng",
  "Timing frequency": "Thời điểm / tần suất",
  "Actors / Roles": "Tác nhân / Vai trò",
  Purpose: "Mục đích",
  Interface: "Giao diện",
  "Data processing": "Xử lý dữ liệu",
  Data: "Dữ liệu",
  Validation: "Kiểm tra dữ liệu",
  "Business rules": "Quy tắc nghiệp vụ",
  "Normal case": "Trường hợp thông thường",
  "Abnormal case": "Trường hợp ngoại lệ",
  "(optional)": "(không bắt buộc)",
  // Động từ quan hệ mặc định của ERD (`erd.renderer#DEFAULT_RELATION_VERB`)
  has: "có"
}

/** Nhãn FPT theo ngôn ngữ — thiếu bản dịch ⇒ giữ tiếng Anh. */
export const fptLabelFor = (language: string | undefined, text: string): string => (isVietnamese(language) ? (VI_FPT_LABELS[text] ?? text) : text)

// ─── nhãn enum (giá trị máy trong ô bảng) ─────────────────────────

/**
 * Giá trị enum Spine in ra bảng (`actors[].kind`, `permissions[].action`…). Tiếng Anh in nguyên giá trị như trước;
 * tiếng Việt tra bảng, giá trị lạ (chuỗi tự do như `permissions[].action`, `common_requirements[].category`) giữ nguyên.
 */
export const VI_ENUM_LABELS = {
  actor_kind: { human: "người dùng", system: "hệ thống", time: "thời gian" } satisfies Record<ActorKind, string>,
  validation_kind: { business: "nghiệp vụ", format: "định dạng", required: "bắt buộc" } satisfies Record<ValidationKind, string>,
  permission_action: {
    view: "xem",
    read: "xem",
    create: "tạo",
    update: "cập nhật",
    edit: "sửa",
    delete: "xoá",
    approve: "duyệt",
    reject: "từ chối",
    export: "xuất",
    import: "nhập",
    manage: "quản lý",
    assign: "phân công",
    comment: "bình luận",
    share: "chia sẻ"
  } as Readonly<Record<string, string>>,
  priority: { must: "Phải có", should: "Nên có", could: "Có thể có", wont: "Không làm" } satisfies Record<Priority, string>,
  nfr_category: {
    interface: "giao tiếp",
    usability: "tính khả dụng",
    reliability: "độ tin cậy",
    performance: "hiệu năng",
    security: "bảo mật",
    availability: "tính sẵn sàng",
    maintainability: "khả năng bảo trì",
    portability: "khả năng di chuyển",
    other: "khác"
  } satisfies Record<NfrCategory, string>,
  common_category: {
    pagination: "Phân trang",
    date_format: "Định dạng ngày giờ",
    error_handling: "Xử lý lỗi",
    audit: "Nhật ký kiểm tra",
    session: "Phiên làm việc",
    security: "Bảo mật",
    logging: "Ghi nhật ký",
    validation: "Kiểm tra dữ liệu",
    notification: "Thông báo",
    localization: "Bản địa hoá",
    accessibility: "Khả năng tiếp cận"
  } as Readonly<Record<string, string>>,
  other_kind: {
    risk: "Rủi ro",
    assumption: "Giả định",
    open_question: "Câu hỏi mở",
    technical_risk: "Rủi ro kỹ thuật"
  } satisfies Record<OtherRequirementKind, string>
} as const

export type EnumTable = keyof typeof VI_ENUM_LABELS

/**
 * FLF-479 (12a): bảng tiếng Anh cho enum in thô trong tài liệu tiếng Anh (`risk`, `open_question`, `date_format`…).
 * Chỉ hai bảng này đọc không được trực tiếp; `actor_kind` ("Stripe (system)" đang cố ý viết thường), `priority`,
 * `permission_action` đã đọc được, KHÔNG thêm vào đây (đổi sẽ vỡ golden test không cần thiết).
 */
export const EN_ENUM_LABELS = {
  common_category: {
    pagination: "Pagination",
    date_format: "Date format",
    error_handling: "Error handling",
    audit: "Audit",
    session: "Session",
    security: "Security",
    logging: "Logging",
    validation: "Validation",
    notification: "Notification",
    localization: "Localization",
    accessibility: "Accessibility"
  } as Readonly<Record<string, string>>,
  other_kind: {
    risk: "Risk",
    assumption: "Assumption",
    open_question: "Open question",
    technical_risk: "Technical risk"
  } satisfies Record<OtherRequirementKind, string>
} as const

/** Nhãn enum theo ngôn ngữ — vi tra `VI_ENUM_LABELS`, en tra `EN_ENUM_LABELS`; không có bảng / không có giá trị ⇒ giữ nguyên như trước. */
export const enumLabel = (language: string | undefined, table: EnumTable, value: string): string => {
  if (isVietnamese(language)) return (VI_ENUM_LABELS[table] as Readonly<Record<string, string>>)[value] ?? value
  const enTable = (EN_ENUM_LABELS as Partial<Record<EnumTable, Readonly<Record<string, string>>>>)[table]
  return enTable?.[value] ?? value
}

// ─── loại yêu cầu chung (common_requirements[].category) ──

/** Khoá loại yêu cầu chung FlintFlow nhận biết (`VI_ENUM_LABELS.common_category`). Spine vẫn cho chữ tự do. */
export const COMMON_CATEGORIES: readonly string[] = Object.keys(VI_ENUM_LABELS.common_category)

/** Loại thuộc mục "Yêu cầu bảo mật chung" (`slot:security`) / "Yêu cầu bản địa hoá" (`slot:localization`). */
export const SECURITY_CATEGORIES: readonly string[] = ["security", "session", "audit"]
export const LOCALIZATION_CATEGORIES: readonly string[] = ["localization", "date_format"]

const foldCategory = (s: string): string =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[đĐ]/g, "d").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()

/** Từ đồng nghĩa (đã bỏ dấu, chữ thường) ⇒ khoá; nhãn tiếng Việt và chính khoá được thêm tự động bên dưới. */
const COMMON_CATEGORY_SYNONYMS: Readonly<Record<string, readonly string[]>> = {
  security: ["security", "security requirements", "an toan", "an toan thong tin", "an ninh", "bao mat thong tin", "yeu cau bao mat"],
  session: ["session", "sessions", "session management", "phien", "quan ly phien"],
  audit: ["audit", "audit log", "audit trail", "auditing", "kiem toan", "nhat ky kiem toan"],
  logging: ["logging", "log", "logs", "ghi log", "nhat ky"],
  pagination: ["pagination", "paging"],
  date_format: ["date format", "date time format", "datetime format", "date and time format", "dinh dang ngay", "dinh dang ngay thang"],
  error_handling: ["error handling", "errors", "error", "loi"],
  validation: ["validation", "data validation", "input validation", "xac thuc du lieu", "kiem tra dau vao"],
  notification: ["notification", "notifications"],
  localization: ["localization", "localisation", "internationalization", "internationalisation", "i18n", "l10n", "ban dia hoa", "da ngon ngu", "ngon ngu"],
  accessibility: ["accessibility", "a11y", "tro nang"]
}

const COMMON_CATEGORY_INDEX: ReadonlyMap<string, string> = new Map(
  COMMON_CATEGORIES.flatMap((key) => [
    [foldCategory(key), key] as const,
    [foldCategory(VI_ENUM_LABELS.common_category[key]), key] as const,
    ...(COMMON_CATEGORY_SYNONYMS[key] ?? []).map((alias) => [foldCategory(alias), key] as const)
  ])
)

/**
 * Bug #3 (FLF-447 test): loại yêu cầu chung ghi tự do ("Bảo mật", "Security", "BẢO MẬT") ⇒ khoá FlintFlow (`security`). So sau
 * khi bỏ dấu, không phân biệt hoa thường: khoá, nhãn tiếng Việt (`VI_ENUM_LABELS.common_category`) và từ đồng nghĩa tiếng
 * Anh / Việt. Không nhận ra ⇒ `null` (bên gọi giữ chữ gốc). Dùng lúc import (lưu khoá) và lúc render / kiểm nội dung mục (dữ
 * liệu cũ còn chữ tự do vẫn vào đúng mục, không cần migrate).
 */
export const normalizeCommonCategory = (category: string | null | undefined): string | null =>
  category ? (COMMON_CATEGORY_INDEX.get(foldCategory(category)) ?? null) : null

/** Loại của `category` (đã chuẩn hoá) thuộc nhóm `keys` — chữ tự do không nhận ra so nguyên văn. */
export const commonCategoryIn = (category: string, keys: readonly string[]): boolean =>
  keys.includes(normalizeCommonCategory(category) ?? category)

/**
 * Nhãn in của loại yêu cầu chung theo ngôn ngữ tài liệu: khoá FlintFlow ⇒ nhãn tiếng Việt / chữ hoa đầu tiếng Anh
 * ("date_format" ⇒ "Date format"); chữ tự do (của file) ⇒ in nguyên.
 */
export const commonCategoryLabel = (language: string | undefined, category: string): string => {
  if (!COMMON_CATEGORIES.includes(category)) return category
  if (isVietnamese(language)) return VI_ENUM_LABELS.common_category[category] ?? category
  const words = category.replace(/_/g, " ")
  return words.charAt(0).toUpperCase() + words.slice(1)
}

// ─── câu ghép (glue word theo ngôn ngữ, giá trị Spine chèn nguyên) ──

export interface RenderSentences {
  /** §1 External Systems: `Stripe (system) — Payment gateway`; `kind` đã qua `enumLabel`. */
  externalSystem: (name: string, kind: string, description: string) => string
  /** §3.1.2 cột Feature: `3.2 Authentication`. */
  featureLabel: (number: string | undefined, name: string) => string
  /** §3.1.5 cột Relations: `has Order (optional)`. */
  relation: (verb: string, target: string, optional: boolean) => string
  /** Chú thích wireframe §3.x.y: `Screen Layout — Login`. */
  screenLayoutCaption: (screenName: string) => string
  /** §4.1: `stmt (metric: threshold)`. */
  nfrStatement: (statement: string, metric: string, threshold: string) => string
}

export const SENTENCES: Readonly<Record<DocumentLanguage, RenderSentences>> = {
  en: {
    externalSystem: (name, kind, description) => `${name} (${kind}) - ${description}`,
    featureLabel: (number, name) => (number ? `${number} ${name}` : name),
    relation: (verb, target, optional) => `${verb} ${target}${optional ? " (optional)" : ""}`,
    screenLayoutCaption: (screenName) => `Screen Layout - ${screenName}`,
    nfrStatement: (statement, metric, threshold) => `${statement} (${metric}: ${threshold})`
  },
  vi: {
    externalSystem: (name, kind, description) => `${name} (${kind}) - ${description}`,
    featureLabel: (number, name) => (number ? `${number} ${name}` : name),
    relation: (verb, target, optional) => `${verb} ${target}${optional ? ` ${VI_FPT_LABELS["(optional)"]}` : ""}`,
    screenLayoutCaption: (screenName) => `${VI_LABELS["Screen Layout"]} - ${screenName}`,
    nfrStatement: (statement, metric, threshold) => `${statement} (${metric}: ${threshold})`
  }
}

export const sentencesFor = (language: string | undefined): RenderSentences => SENTENCES[isVietnamese(language) ? "vi" : "en"]

// ─── mục "Interface" (§3.x.y) — câu từ wireframe ─────────────────

/** Loại widget nhận dạng từ wireframe salt (`interface-description.ts`). */
export type WidgetKind = "checkbox" | "option" | "button" | "dropdown" | "link" | "input" | "tabs" | "table" | "area" | "text_area" | "text"

/** Tên loại widget tiếng Việt — đứng TRƯỚC chữ trên widget (`nút Log in`); chữ trên widget giữ nguyên từ puml. */
export const VI_WIDGET_LABELS: Readonly<Record<WidgetKind, string>> = {
  checkbox: "ô chọn",
  option: "lựa chọn",
  button: "nút",
  dropdown: "danh sách chọn",
  link: "liên kết",
  input: "ô nhập",
  tabs: "các tab",
  table: "bảng",
  area: "vùng",
  text_area: "ô nhập nhiều dòng",
  text: "chữ"
}

/** Phụ chú của ô nhập: ẩn ký tự / khoảng giá trị. */
export const VI_WIDGET_NOTES = { masked: "ẩn", range: "khoảng" } as const

/** Câu "Interface": `Login screen: …` / `Màn hình Login: …`. */
export const interfaceSentence = (language: string | undefined, screenName: string, popup: boolean, body: string): string =>
  isVietnamese(language) ? `${popup ? "Pop-up" : "Màn hình"} ${screenName}: ${body}` : `${screenName} ${popup ? "pop-up" : "screen"}: ${body}`

// ─── assemble: heading nhóm, người ghi, chú thích ảnh chờ ──────────

/** Heading nhóm chèn lúc assemble (`assemble.service#GROUP_HEADINGS`). */
export const GROUP_HEADINGS: Readonly<Record<DocumentLanguage, Readonly<Record<string, string>>>> = {
  en: {
    "2": "User Requirements",
    "2.2": "Use Cases",
    "3": "Functional Requirements",
    "3.1": "System Functional Overview",
    "4": "Non-Functional Requirements",
    "4.2": "Quality Attributes",
    "5": "Requirement Appendix"
  },
  vi: {
    "2": "Yêu cầu người dùng",
    "2.2": "Use case",
    "3": "Yêu cầu chức năng",
    "3.1": "Tổng quan chức năng hệ thống",
    "4": "Yêu cầu phi chức năng",
    "4.2": "Thuộc tính chất lượng",
    "5": "Phụ lục yêu cầu"
  }
}

/** Chữ khác do assemble tự sinh. */
export const ASSEMBLE_TEXT = {
  en: {
    unassignedFunctions: "Unassigned Functions",
    systemInCharge: "System",
    removedSection: "(removed section)",
    imagePending: (diagramId: string) => `image pending: diagram ${diagramId} has not been rendered yet`,
    diagramNotDrawn: "diagram could not be drawn yet"
  },
  vi: {
    unassignedFunctions: "Chức năng chưa thuộc tính năng nào",
    systemInCharge: "Hệ thống",
    removedSection: "(mục đã xoá)",
    imagePending: (diagramId: string) => `ảnh đang chờ: sơ đồ ${diagramId} chưa được render`,
    diagramNotDrawn: "sơ đồ chưa vẽ được"
  }
} as const

export const assembleTextFor = (language: string | undefined) => ASSEMBLE_TEXT[isVietnamese(language) ? "vi" : "en"]

// ─── §I Record of Changes (D14) ───────────────────────────────────

/**
 * Nhãn phase tiếng Việt theo id phase của `assets/step-registry.json` (file đóng băng chỉ có `phase_label_en`).
 * Phase không có ở đây ⇒ giữ nhãn tiếng Anh của registry.
 */
export const VI_PHASE_LABELS: Readonly<Record<string, string>> = {
  "B-0": "Tiếp nhận",
  "B-1": "Bản mô tả sản phẩm",
  "B-2": "Chốt bản mô tả sản phẩm",
  "S-1": "Phân tích & kiểm tra bản mô tả",
  "S-2": "Tổng quan sản phẩm",
  "S-3": "Yêu cầu người dùng",
  "S-4": "Tổng quan chức năng hệ thống",
  "S-5": "Chi tiết tính năng & chức năng",
  "S-6": "Yêu cầu phi chức năng",
  "S-7": "Phụ lục yêu cầu",
  "S-8": "Thuật ngữ & dựng tài liệu",
  "S-9": "Kiểm tra, thẩm định & baseline"
}

export const RECORD_TEXT = {
  en: {
    baselineSigned: "Baseline",
    documentUpdated: "Document updated",
    more: (n: number) => `; and ${n} more change${n > 1 ? "s" : ""}`,
    phaseRow: (first: boolean, phaseLabel: string) => `${first ? "Create" : "Update"} ${phaseLabel}`
  },
  vi: {
    baselineSigned: "Baseline",
    documentUpdated: "Cập nhật tài liệu",
    more: (n: number) => `; và ${n} thay đổi khác`,
    phaseRow: (first: boolean, phaseLabel: string) => `${first ? "Tạo" : "Cập nhật"} ${phaseLabel}`
  }
} as const

export const recordTextFor = (language: string | undefined) => RECORD_TEXT[isVietnamese(language) ? "vi" : "en"]

/**
 * Câu do MÁY ghi (tiếng Việt trong `changes[].reason`) ⇒ câu in ở §I theo ngôn ngữ tài liệu. Câu do user viết không
 * khớp mẫu nào ⇒ giữ nguyên văn (`docs/spec-gaps.md:43`).
 */
export const MACHINE_DESCRIPTIONS: readonly { re: RegExp; en: (m: RegExpExecArray) => string; vi: (m: RegExpExecArray) => string }[] = [
  // FLF-484 (BF §3.2): dòng ký ghi `Baseline <số>` (không tiền tố v) cho cả hai ngôn ngữ
  { re: /^Ký baseline v?(.+)$/, en: (m) => `Baseline ${m[1]}`, vi: (m) => `Baseline ${m[1]}` },
  { re: /^Baseline v?(.+)$/, en: (m) => `Baseline ${m[1]}`, vi: (m) => `Baseline ${m[1]}` },
  { re: /^Hoà giải section stale$/, en: () => "Stale sections reconciled", vi: () => "Hoà giải các mục cần xem lại" },
  { re: /^Hoà giải: user xác nhận nội dung không đổi$/, en: () => "Reviewed: content still correct", vi: () => "Đã xem lại: nội dung vẫn đúng" },
  { re: /^sửa sau baseline$/, en: () => "Edited after baseline", vi: () => "Sửa sau baseline" },
  { re: /^User xác nhận giả định ở cổng chốt$/, en: () => "Assumptions confirmed", vi: () => "Xác nhận giả định" }
]

// ─── docx-writer ──────────────────────────────────────────────────

export interface WriterText {
  toc: string
  /** Core property `title`. */
  title: (projectName: string) => string
  /** Core property `description`. */
  description: (isDraft: boolean, version: string, generatedAt: string) => string
  coverTitle: string
  version: string
  date: string
  draftBanner: string
  baselineBanner: string
  /** Header mỗi trang: `<project> - SRS <version>`. */
  header: (projectName: string, version: string) => string
  /** Footer `Page x / y` — hai phần chữ quanh số trang. */
  footer: readonly [string, string]
  rocTitle: string
  rocLegend: string
  rocHeader: readonly string[]
  staleNote: string
  awaitingNote: string
}

export const WRITER_TEXT: Readonly<Record<DocumentLanguage, WriterText>> = {
  en: {
    toc: "Table of Contents",
    title: (projectName) => `${projectName} - Software Requirement Specification`,
    description: (isDraft, version, generatedAt) => `${isDraft ? "Working Draft" : "Baseline"} ${version} generated ${generatedAt}`,
    coverTitle: "Software Requirement Specification",
    version: "Version:",
    date: "Date:",
    draftBanner: "WORKING DRAFT - NOT BASELINED",
    baselineBanner: "BASELINE",
    header: (projectName, version) => `${projectName} - SRS ${version}`,
    footer: ["Page ", " / "],
    rocTitle: "I. Record of Changes",
    rocLegend: "*A - Added, M - Modified, D - Deleted",
    rocHeader: ["Date", "Version", "A*, M, D", "In charge", "Change Description"],
    staleNote: "[STALE] Source data of this section changed after it was accepted. Content below may be outdated.",
    awaitingNote: "[AWAITING RE-ACCEPT] This section was regenerated and is waiting for the user to accept it again."
  },
  vi: {
    toc: "Mục lục",
    title: (projectName) => `${projectName} - Đặc tả yêu cầu phần mềm`,
    description: (isDraft, version, generatedAt) => `${isDraft ? "Bản làm việc" : "Baseline"} ${version} tạo lúc ${generatedAt}`,
    coverTitle: "Đặc tả yêu cầu phần mềm",
    version: "Phiên bản:",
    date: "Ngày:",
    draftBanner: "BẢN LÀM VIỆC - CHƯA BASELINE",
    baselineBanner: "BASELINE",
    header: (projectName, version) => `${projectName} - SRS ${version}`,
    footer: ["Trang ", " / "],
    rocTitle: "I. Lịch sử thay đổi",
    rocLegend: "*A - Thêm, M - Sửa, D - Xoá",
    rocHeader: ["Ngày", "Phiên bản", "A*, M, D", "Người thực hiện", "Mô tả thay đổi"],
    staleNote: "[CẦN XEM LẠI] Dữ liệu nguồn của mục này đã đổi sau khi được chấp nhận. Nội dung dưới đây có thể đã cũ.",
    awaitingNote: "[CHỜ CHẤP NHẬN LẠI] Mục này vừa được tạo lại và đang chờ người dùng chấp nhận lại."
  }
}

/**
 * Chữ của phụ lục cờ. Mode 1 (tài liệu nhập): thông điệp cờ là tiếng Việt ⇒ tiêu đề cột + tên luật tiếng Việt, cột
 * luật in nhãn (`ruleLabel`) thay mã máy (`section_empty`). Mode 2 giữ nguyên tiếng Anh như trước.
 * Chọn theo `WriteDocxOptions.flagLanguage` (không theo `language` — bản version mode 1 phải giữ nguyên).
 */
export const FLAG_TEXT = {
  en: {
    status: "Working Draft Status",
    open: "Open red flags",
    stale: "Stale sections",
    waivedCount: "Conflicts and flags kept or acknowledged",
    openHeading: "Open Red Flags",
    waivedHeading: "Conflicts and Flags Kept or Acknowledged",
    header: ["ID", "Rule", "Section", "Message"],
    reason: "Reason",
    acknowledged: "Acknowledged by the Lead"
  },
  vi: {
    status: "Tình trạng bản làm việc",
    open: "Lỗi đỏ đang mở",
    stale: "Mục cần xem lại",
    waivedCount: "Mâu thuẫn và cờ đã giữ nguyên hoặc đã xác nhận",
    openHeading: "Lỗi đỏ đang mở",
    waivedHeading: "Mâu thuẫn và cờ đã giữ nguyên hoặc đã xác nhận",
    header: ["Mã", "Loại lỗi", "Mục", "Nội dung"],
    reason: "Lý do",
    acknowledged: "Lead đã xác nhận"
  }
} as const

/**
 * FLF-265 §3.1 — tuỳ chọn `writeDocx` theo dự án, MỘT chỗ cho export và file version.
 * - Mode 1 (`import`): đúng tuỳ chọn trước FLF-265 — bìa / mục lục / §I mặc định. Phụ lục cờ theo ngôn ngữ tài liệu khi
 *   bên gọi biết nó (export — FLF-411 U3-5: tài liệu tiếng Anh không có khối "Tình trạng bản làm việc" tiếng Việt, nguyên tắc
 *   7); không truyền (file version mode 1) ⇒ `vi` như trước để file version không đổi byte nào.
 * - Mode 2: chữ của writer + phụ lục cờ theo ngôn ngữ tài liệu (`en` = mặc định của writer, y như trước).
 * - Dự án chuyển từ mode 2 (FLF-318, `convertedFrom = "fpt"`): như mode 2 — file version phải giống bản Lead đã ký.
 * Trả object thường (khớp `WriteDocxOptions` theo cấu trúc) — bảng nhãn không import docx-writer.
 */
export const writerOptionsFor = (
  mode: string | null | undefined,
  documentLanguage?: DocumentLanguage,
  convertedFrom?: string | null
): { language?: DocumentLanguage; flagLanguage: DocumentLanguage } =>
  mode === "import" && convertedFrom !== "fpt"
    ? { flagLanguage: documentLanguage ?? "vi" }
    : { language: documentLanguage ?? "en", flagLanguage: documentLanguage ?? "en" }

// ─── FLF-278 bước 09: phần nhỏ (slot) của mẫu khách ────────────────

/** Nhãn hệ thống trong phần nhỏ (`customer-template` slot) theo ngôn ngữ tài liệu; dữ liệu Spine in nguyên. */
export const SLOT_TEXT = {
  en: {
    goals: "Goals",
    inScope: "In Scope",
    outOfScope: "Out of Scope",
    primary: "primary",
    assumption: "Assumption",
    status: "Status",
    assumptionStatus: { confirmed: "Confirmed", unconfirmed: "Unconfirmed", rejected: "Rejected", recorded: "Recorded" },
    kind: "Kind",
    statement: "Statement",
    category: "Category",
    feature: "Feature",
    functions: "Functions",
    // FLF-365: tham khảo, phân bổ, kiểm chứng (mẫu IEEE 29148)
    reference: { id: "ID", title: "Title", owner: "Owner", version: "Version", date: "Date", location: "Location", kind: "Kind" },
    referenceKind: { normative: "Normative", informative: "Informative" } as Readonly<Record<string, string>>,
    requirement: "Requirement",
    release: "Release",
    deferred: "Deferred",
    verification: { method: "Method", artifact: "Artifact", status: "Status", evidence: "Evidence" },
    verificationMethod: { test: "Test", analysis: "Analysis", inspection: "Inspection", demonstration: "Demonstration", other: "Other" } as Readonly<
      Record<string, string>
    >,
    // 29148: đặc điểm người dùng (mục "User Characteristics") và giới hạn sản phẩm
    characteristics: { actor: "User class", expertise: "Domain expertise", tech: "Technical proficiency", frequency: "Frequency of use", accessibility: "Accessibility needs" },
    characteristicValue: {
      novice: "Novice",
      intermediate: "Intermediate",
      expert: "Expert",
      low: "Low",
      medium: "Medium",
      high: "High",
      daily: "Daily",
      weekly: "Weekly",
      occasional: "Occasional",
      rare: "Rare",
      none_known: "None known"
    } as Readonly<Record<string, string>>,
    limitations: "Limitations",
    // 29148: ràng buộc thiết kế / chuẩn / pháp lý
    constraint: { id: "ID", kind: "Kind", statement: "Constraint", source: "Source" },
    // 29148 §5.2.7-5.2.8: câu yêu cầu của chức năng (ô "Yêu cầu chức năng" của khung 29148)
    requirementStatement: { id: "ID", statement: "Requirement statement", rationale: "Rationale", risk: "Risk", stability: "Stability" },
    /** Nhóm cuối của mục chức năng khi in theo `org_groups`: chức năng không thuộc nhóm nào. */
    otherGroup: "Other",
    riskLevel: { low: "Low", medium: "Medium", high: "High" } as Readonly<Record<string, string>>,
    stabilityValue: { stable: "Stable", volatile: "Volatile" } as Readonly<Record<string, string>>,
    constraintKind: {
      design: "Design",
      standard: "Standard",
      regulatory: "Regulatory",
      hardware: "Hardware",
      interface: "Interface"
    } as Readonly<Record<string, string>>,
    formFactor: {
      web_app: "Web application",
      mobile_app: "Mobile application",
      desktop_app: "Desktop application",
      api_service: "API / back-end service",
      cli: "Command-line tool",
      embedded: "Embedded system"
    } as Readonly<Record<string, string>>
  },
  vi: {
    goals: "Mục tiêu",
    inScope: "Trong phạm vi",
    outOfScope: "Ngoài phạm vi",
    primary: "chính",
    assumption: "Giả định",
    status: "Trạng thái",
    assumptionStatus: { confirmed: "Đã xác nhận", unconfirmed: "Chưa xác nhận", rejected: "Đã loại", recorded: "Đã ghi nhận" },
    kind: "Loại",
    statement: "Nội dung",
    category: "Nhóm",
    feature: "Tính năng",
    functions: "Chức năng",
    reference: { id: "Mã", title: "Tên tài liệu", owner: "Đơn vị", version: "Phiên bản", date: "Ngày", location: "Nơi lưu", kind: "Loại" },
    referenceKind: { normative: "Bắt buộc", informative: "Tham khảo" } as Readonly<Record<string, string>>,
    requirement: "Yêu cầu",
    release: "Bản phát hành",
    deferred: "Hoãn",
    verification: { method: "Phương pháp", artifact: "Tài liệu kiểm", status: "Trạng thái", evidence: "Bằng chứng" },
    verificationMethod: { test: "Kiểm thử", analysis: "Phân tích", inspection: "Rà soát", demonstration: "Trình diễn", other: "Khác" } as Readonly<
      Record<string, string>
    >,
    characteristics: { actor: "Nhóm người dùng", expertise: "Chuyên môn nghiệp vụ", tech: "Mức dùng công nghệ", frequency: "Tần suất sử dụng", accessibility: "Nhu cầu tiếp cận" },
    characteristicValue: {
      novice: "Mới làm quen",
      intermediate: "Trung bình",
      expert: "Thành thạo",
      low: "Thấp",
      medium: "Trung bình",
      high: "Cao",
      daily: "Hằng ngày",
      weekly: "Hằng tuần",
      occasional: "Thỉnh thoảng",
      rare: "Hiếm khi",
      none_known: "Chưa ghi nhận nhu cầu"
    } as Readonly<Record<string, string>>,
    limitations: "Giới hạn",
    constraint: { id: "Mã", kind: "Loại", statement: "Ràng buộc", source: "Nguồn" },
    requirementStatement: { id: "Mã", statement: "Câu yêu cầu", rationale: "Lý do", risk: "Rủi ro", stability: "Độ ổn định" },
    otherGroup: "Khác",
    riskLevel: { low: "Thấp", medium: "Trung bình", high: "Cao" } as Readonly<Record<string, string>>,
    stabilityValue: { stable: "Ổn định", volatile: "Hay thay đổi" } as Readonly<Record<string, string>>,
    constraintKind: {
      design: "Thiết kế",
      standard: "Tiêu chuẩn",
      regulatory: "Pháp lý",
      hardware: "Phần cứng",
      interface: "Giao diện"
    } as Readonly<Record<string, string>>,
    formFactor: {
      web_app: "Ứng dụng web",
      mobile_app: "Ứng dụng di động",
      desktop_app: "Ứng dụng máy tính",
      api_service: "Dịch vụ API / back-end",
      cli: "Công cụ dòng lệnh",
      embedded: "Hệ thống nhúng"
    } as Readonly<Record<string, string>>
  }
} as const

export const slotTextFor = (language: string | undefined) => SLOT_TEXT[isVietnamese(language) ? "vi" : "en"]
