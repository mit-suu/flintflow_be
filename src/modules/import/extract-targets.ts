/**
 * Thực thể cần trích theo section + đoạn schema gửi cho model (I-4). FLF-171, plan §6 2C.
 * Chỉ gửi tên field + enum của mảng đích (không gửi cả JSON Schema — giữ prompt nhỏ, P0 §4.8).
 */

import { PROVISIONAL_SECTION } from "./section-catalog.js"
import { contentSlot } from "./content-slots.js"
import { COMMON_CATEGORIES } from "../render/labels.js"
import { CONSTRAINT_KINDS, NFR_CATEGORIES } from "../spine/spine.schema.js"

export const SECTION_TARGETS: Readonly<Record<string, readonly string[]>> = {
  "fixed:1": ["project"],
  "fixed:2.1": ["actors", "roles"],
  "fixed:2.2.1": ["use_cases"],
  "fixed:2.2.2": ["use_cases"],
  "fixed:3.1.1": ["screens"],
  "fixed:3.1.2": ["screens"],
  "fixed:3.1.3": ["permissions"],
  "fixed:3.1.4": ["functions"],
  "fixed:3.1.5": ["entities"],
  "fixed:4.1": ["nfrs"],
  "fixed:4.2.1": ["nfrs"],
  "fixed:4.2.2": ["nfrs"],
  "fixed:4.2.3": ["nfrs"],
  "fixed:4.2.4": ["nfrs"],
  "fixed:5.1": ["business_rules"],
  "fixed:5.2": ["common_requirements"],
  "fixed:5.3": ["messages"],
  "fixed:5.4": ["other_requirements"],
  "fixed:5.5": ["glossary"]
}

/**
 * Mode 1 v3 phase 5: section mà ảnh thường là diagram đọc được (ngữ cảnh, use case, luồng màn, ERD) ⇒ I-4 gửi ảnh
 * cho Gemini. Ảnh ở section khác (ảnh chụp màn hình dưới mô tả màn / chức năng…) không gửi — giữ ảnh gốc, khỏi tốn credit.
 */
export const DIAGRAM_SECTIONS: ReadonlySet<string> = new Set(["fixed:1", "fixed:2.1", "fixed:2.2.1", "fixed:2.2.2", "fixed:3.1.1", "fixed:3.1.5", "fixed:4.1", "slot:distribution"])

/** Thực thể một diagram có thể cho (theo loại model phân ra — skill `import-extract-diagram`). */
export const DIAGRAM_TARGETS = ["actors", "use_cases", "screens", "entities", "functions", "deployment_nodes"] as const

/** Category NFR theo section (model không phải đoán). */
export const NFR_CATEGORY_BY_SECTION: Readonly<Record<string, string>> = {
  "fixed:4.1": "interface",
  "fixed:4.2.1": "usability",
  "fixed:4.2.2": "reliability",
  "fixed:4.2.3": "performance",
  "fixed:4.2.4": "other"
}

/**
 * Thực thể cần trích của section. Feature (FLF-252): chữ / bảng ngay dưới một tính năng — danh sách yêu cầu FR-… của mẫu
 * IEEE, phần giới thiệu tính năng của FPT — trích thành chức năng của tính năng đó (trước đây không trích gì).
 */
export const targetsOf = (sectionId: string): readonly string[] => {
  if (PROVISIONAL_SECTION.test(sectionId)) return ["functions"]
  if (CONTENT_SECTION.test(sectionId)) return CONTENT_TARGETS
  // FLF-278: heading map vào một phần nhỏ ⇒ chỉ trích collection của phần đó
  const slot = contentSlot(sectionId)
  if (slot) return slot.targets
  return SECTION_TARGETS[sectionId] ?? []
}

/**
 * FLF-444 (BF §3.1 I-4, bảng *File lệch format*): khối dưới heading tự đặt không khớp mục nào của mẫu (`unmapped`, "Những gì
 * hệ thống làm được", "Phần 3") vẫn được đọc theo nội dung. Id trích tạm theo block heading: `content:@B0042`.
 */
export const CONTENT_SECTION = /^content:@(B\d{4,})$/

export const contentSectionId = (headingBlockId: string): string => `content:@${headingBlockId}`

/**
 * FLF-444: mọi loại phần tử đọc được từ chữ: mục đọc theo nội dung nhận hết; mục đã khớp nhận thêm các loại ngoài mục
 * (một section nhiều loại nội dung: FR lẫn NFR). Nút triển khai chỉ đọc từ sơ đồ nên không có ở đây.
 */
export const CONTENT_TARGETS: readonly string[] = [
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
  "references",
  "verifications",
  "constraints"
]

/** FLF-444: loại phần tử ngoài mục mà model vẫn được trả khi chữ rõ ràng là loại đó (mục đọc theo nội dung ⇒ rỗng). */
export const otherTargetsOf = (sectionId: string): readonly string[] => {
  const own = targetsOf(sectionId)
  return own.length ? CONTENT_TARGETS.filter((t) => !own.includes(t)) : []
}

/** Section có trích (Record of Changes là dẫn xuất, không trích). */
export const isExtractableSection = (sectionId: string): boolean =>
  sectionId !== "fixed:I" && (PROVISIONAL_SECTION.test(sectionId) || CONTENT_SECTION.test(sectionId) || sectionId in SECTION_TARGETS || (contentSlot(sectionId)?.targets.length ?? 0) > 0)

/**
 * FLF-252: đủ các field Spine mà tài liệu hay ghi — tên hệ thống, phạm vi release, feature của màn, màn + quy tắc của
 * chức năng, chức năng dùng thông báo / hiện thực use case, tên tiếng Việt của thuật ngữ (trước đây bị bỏ vì model không biết).
 */
export const SCHEMA_EXCERPT: Readonly<Record<string, string>> = {
  project:
    "project: { system_name: string, vision: string, goals: string[], type: string, domain: string, release_scope: { in: string[], out: string[] } } - product-level facts only",
  actors:
    'actors[]: { name, kind: "human" | "system" | "time", description, parent_id?: <actor id / name this actor inherits from - generalization arrow, or text like "inherits everything a Guest can do"; human → human only>, flows_in?: string[] (labels of arrows actor → system on a context diagram, as written), flows_out?: string[] (labels of arrows system → actor, as written) }',
  roles: "roles[]: { name, actor_id: <actor id or null> }",
  use_cases:
    "use_cases[]: { name, actor_ids: <actor ids from known_keys>, description, includes: <use case ids>, extends: <use case ids>, function_ids: <function ids / names that implement it>, activity_nodes?: [{ id: <local id N1, N2…>, kind: \"initial\" | \"final\" | \"action\" | \"decision\" | \"merge\" | \"fork\" | \"join\", name?, lane?: <actor id / name or \"system\"> }], activity_flows?: [{ from: <node id>, to: <node id>, guard? }] (only from an activity diagram) }",
  features: "features[]: { name }",
  screens: "screens[]: { name, description, feature_id: <feature id / name>, is_popup: boolean, tabs: string[], flow_to: [{ to: <screen id / name this screen navigates to>, trigger?: <what the user does, from the label on the arrow>, guard?: <branch condition without brackets, from a diamond's outgoing [condition] label> }] }",
  permissions: 'permissions[]: { screen_id, role_id, action: "view" | "create" | "update" | "delete" | <verb> }',
  entities: "entities[]: { name, description, relations: <entity ids>, attributes?: [{ name, kind: \"key\" | \"reference\" | \"plain\", required: boolean }] (only when the document or diagram lists them), feature_ids?: <feature ids / names that use the entity>, states?: [{ name, initial?: boolean, final?: boolean }], transitions?: [{ from: <state name>, to: <state name>, event, guard?, action? }] (only when the document or a state diagram lists them) }",
  functions:
    'functions[]: { name, trigger, description, screen_id: <screen id / name or null>, normal: string[] (main flow steps), abnormal: string[] (alternative/exception flows), validations: [{ kind: "business" | "format" | "required", statement }], business_rule_ids: <business rule ids>, priority: "must" | "should" | "could" | "wont" | null, statements?: [{ text: <one requirement sentence as written>, condition?: <the "when / if" part>, constraint?: <the measurable limit> }] (only when the text lists separate requirement sentences for the function), interactions?: [{ from: <actor id / name or "system">, to: <actor id / name or "system">, message, kind: "request" | "response", flow: "normal" | "abnormal", guard? }] (only from a sequence diagram) }',
  nfrs: `nfrs[]: { statement, kind: "quantitative" | "descriptive", metric?, threshold?, priority, category?: ${NFR_CATEGORIES.map((c) => `"${c}"`).join(" | ")} }`,
  constraints: `constraints[]: { kind: ${CONSTRAINT_KINDS.map((k) => `"${k}"`).join(" | ")} (standard = named standard or norm, regulatory = law / decree / policy, design = technology or design limit, hardware = device or resource limit, interface = fixed external interface), statement, source_ref?: <document code or clause as written> } - only limits the text actually states`,
  deployment_nodes:
    'deployment_nodes[]: { name, kind: "device" | "execution_environment" | "node", parent: <name / key of the node that contains it, or null>, description?: <the small text under the node name, one string as written - NOT components>, artifacts: string[], components: string[] (only shapes drawn as UML artifact / component or a list labelled so), links: [{ to: <node name / key>, protocol? }] } (only from a deployment diagram)',
  business_rules: 'business_rules[]: { statement, tier: "high" | "detail" }',
  common_requirements: `common_requirements[]: { category: ${COMMON_CATEGORIES.map((c) => `"${c}"`).join(" | ")} | <other, as written>, statement }`,
  messages: "messages[]: { code, text, function_ids: <function ids / names that show it>, type?: error | warning | info | success | confirm, context?: <when it is shown> }",
  other_requirements: 'other_requirements[]: { kind: "risk" | "assumption" | "open_question" | "technical_risk", statement }',
  glossary: "glossary[]: { term, term_native: <term in the other language if given>, definition }",
  references:
    'references[]: { title, owner?, version?, date?, location?: <document code / URL as written>, kind: "normative" (must comply) | "informative" } - only documents the text actually lists',
  verifications:
    'verifications[]: { requirement_id: <requirement id as written (FR-01, NFR-02, UC-03…)>, method: "test" | "analysis" | "inspection" | "demonstration" | "other", artifact?, status?, evidence? } - one item per requirement row'
}

export const schemaExcerptFor = (targets: readonly string[]): string => targets.map((t) => `- ${SCHEMA_EXCERPT[t] ?? t}`).join("\n")
