/**
 * srs-text-fields.ts
 * ─────────────────────────────────────────────────────────────────
 * Field chữ tự nhiên render vào SRS, theo từng collection của Spine — MỘT danh sách dùng chung cho:
 * - luật vàng `non_english_content` (`deterministic-check.ts` `ownedTexts`): Spine mode 2 phải tiếng Anh;
 * - đơn vị dịch của lớp bản dịch (`translation/translation-units.ts`, FLF-265 D5).
 * Hai bên đọc cùng danh sách để khỏi lệch: field nào bị bắt "phải tiếng Anh" thì cũng là field được dịch sang
 * ngôn ngữ tài liệu. Không có id, mã, số, enum (`kind`, `priority`, `category`), `relation_verbs`, `*_vi`, `addendum`.
 */

/** Field chữ của từng phần tử collection (thứ tự giữ đúng thứ tự `ownedTexts` đọc trước đây — thứ tự trong câu cờ). */
export const SRS_TEXT_FIELDS = {
  actors: ["name", "description"],
  roles: ["name"],
  use_cases: ["name", "description"],
  features: ["name"],
  screens: ["name", "description", "tabs"],
  functions: ["name", "trigger", "description", "normal", "abnormal"],
  entities: ["name", "description"],
  nfrs: ["statement", "metric", "threshold"],
  business_rules: ["statement"],
  common_requirements: ["statement"],
  messages: ["text", "context"],
  other_requirements: ["statement"],
  glossary: ["term", "definition"]
} as const

export type SrsTextGroup = keyof typeof SRS_TEXT_FIELDS

export const SRS_TEXT_GROUPS = Object.keys(SRS_TEXT_FIELDS) as SrsTextGroup[]

/** `functions[].validations[]` — chữ lồng theo id của validation. */
export const VALIDATION_TEXT_FIELDS = ["statement"] as const

/**
 * Chữ của dữ liệu 29148 — luật `non_english_content` quét; CHƯA là đơn vị dịch của lớp bản dịch (chưa có chỗ in ra tài liệu, chuyển
 * vào `SRS_TEXT_FIELDS` cùng lúc với bản in để test phủ đơn vị dịch có dữ liệu thật trong fixture).
 */
/** `functions[].statements[]` (§5.2.7) — chữ lồng theo id của câu yêu cầu. */
export const STATEMENT_TEXT_FIELDS = ["condition", "text", "constraint", "rationale"] as const
/** `functions[].rationale` / `nfrs[].rationale` (§5.2.8). */
export const RATIONALE_TEXT_FIELDS = ["rationale"] as const
/** `constraints[]`. */
export const CONSTRAINT_TEXT_FIELDS = ["statement"] as const
/** `actors[].characteristics` (§5.2.8, đặc điểm nhóm người dùng) - object chữ, luật quét cả object. */
export const ACTOR_CHARACTERISTIC_FIELDS = ["expertise", "tech_proficiency", "frequency", "accessibility"] as const

/**
 * Field chữ của `project`. `release_scope` là object `{ in[], out[] }` — luật quét cả object, lớp bản dịch tách
 * thành hai đơn vị `release_scope.in` / `release_scope.out`. `name` / `system_name` không thuộc danh sách: tên
 * user đặt và tên hệ thống tiếng Anh không dịch (luật vẫn quét riêng hai field đó).
 */
export const PROJECT_TEXT_FIELDS = ["vision", "goals", "release_scope"] as const

/** Lấy đúng các field trong danh sách (giữ thứ tự) — field vắng mặt vẫn có key, giá trị `undefined`. */
export const pickTextFields = <T extends object>(item: T, fields: readonly string[]): Record<string, unknown> =>
  Object.fromEntries(fields.map((field) => [field, (item as Record<string, unknown>)[field]]))
