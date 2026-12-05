/**
 * translation-units.ts
 * ─────────────────────────────────────────────────────────────────
 * Đơn vị dịch của lớp bản dịch (FLF-265 D5): một field chữ render vào SRS, khoá theo **id** (không theo chỉ số) —
 * `functions[id=FN3].normal`, `functions[id=FN3].validations[id=V1].statement`, `project.release_scope.in`.
 * Mảng chuỗi (`normal`, `abnormal`, `goals`, `tabs`, `release_scope.in/out`) là MỘT đơn vị, dịch cả mảng.
 *
 * Bản dịch khoá theo hash chữ gốc (`hashSource`), không theo key: chữ giống nhau dùng chung một bản dịch, baseline
 * cũ vẫn tra được, sửa chữ gốc ⇒ hash đổi ⇒ đơn vị thành "thiếu" (tính khi đọc, không lưu cờ).
 *
 * Danh sách field dùng chung với luật `non_english_content` (`spine/srs-text-fields.ts`), cộng chữ chỉ vẽ lên sơ đồ
 * (N1 — `DIAGRAM_TEXT_FIELDS`, nhãn wireframe `diagrams[id=…].labels`) mà luật không quét. Hàm thuần, không đọc DB.
 */

import { createHash } from "node:crypto"
import type { Spine } from "../spine/spine.types.js"
import { stableStringify } from "../spine/source-hash.js"
import { parsePath, type Segment } from "../spine/path-resolver.js"
import { PROJECT_TEXT_FIELDS, SRS_TEXT_FIELDS, SRS_TEXT_GROUPS, VALIDATION_TEXT_FIELDS, type SrsTextGroup } from "../spine/srs-text-fields.js"
import { wireframeLabels } from "../diagram/salt-text.js"
import { screenSpecOf } from "../diagram/renderers/screen-mockup.js"
import { specLabels } from "../diagram/screen-spec.js"

export type UnitValue = string | string[]

/** `diagrams` (N1): nhãn của wireframe model vẽ — chữ chỉ có trong `diagrams[].source` (`format = puml`), không ở field Spine nào. */
export type TranslationGroup = SrsTextGroup | "constraints" | "project" | "diagrams"

/** Nhóm phần tử có chữ dịch: các nhóm của danh sách dùng chung + `constraints` (29148). */
type ElementGroup = SrsTextGroup | "constraints"

/** Vị trí của đơn vị trong Spine — phase 3 dùng để dựng bản xem đã dịch. */
export interface UnitRef {
  group: TranslationGroup
  /** Id phần tử; `null` với `project`. */
  id: string | null
  /**
   * Tên field, `release_scope.in` / `release_scope.out` với project. Validation: field của validation. Wireframe:
   * `labels` (không phải field thật của `diagrams[]`).
   */
  field: string
  /** Chỉ có với `functions[].validations[]`. */
  validation_id?: string
  /** Chỉ có với `functions[].statements[]` (29148 §5.2.7). */
  statement_id?: string
}

export interface TranslationUnit {
  key: string
  ref: UnitRef
  value: UnitValue
}

/** Một cặp (hash chữ gốc, bản dịch) tách từ cặp giá trị op — lưu thành `SpineTranslation`. */
export interface LocalizedUnit {
  key: string
  sourceHash: string
  /** Chữ gốc — để học glossary (tên actor / màn / entity / feature). */
  source: UnitValue
  text: UnitValue
}

type Row = Record<string, unknown>

const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value)

/** `sha256(stableStringify(value)).slice(0, 16)` — chữ gốc giống nhau ⇒ cùng hash, không phụ thuộc thứ tự key. */
export const hashSource = (value: unknown): string => createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 16)

const HAS_LETTER = /\p{L}/u

/**
 * Giá trị đáng dịch: chuỗi có chữ cái, hoặc mảng chuỗi không rỗng có ít nhất một chữ cái. `null`, rỗng, chỉ số /
 * ký hiệu (`200`, `≤ 2`) ⇒ không phải đơn vị — render in nguyên, không tính vào "thiếu".
 */
export const translatableValue = (value: unknown): UnitValue | null => {
  if (typeof value === "string") return HAS_LETTER.test(value) ? value : null
  if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === "string") && value.some((v) => HAS_LETTER.test(v))) {
    return value as string[]
  }
  return null
}

const elementPath = (group: Exclude<TranslationGroup, "project">, id: string): string => `${group}[id=${id}]`

/**
 * Field chữ chỉ vẽ lên sơ đồ (FLF-265 N1): mũi tên sơ đồ ngữ cảnh, động từ hình thoi ERD (cũng in ở cột quan hệ §3.1.5).
 * Là đơn vị dịch nhưng KHÔNG thuộc danh sách dùng chung — luật `non_english_content` giữ nguyên phạm vi quét.
 */
export const DIAGRAM_TEXT_FIELDS: Readonly<Partial<Record<SrsTextGroup, readonly string[]>>> = {
  actors: ["flows_in", "flows_out"],
  entities: ["relation_verbs", "attributes", "states", "transitions"],
  // message của sơ đồ tuần tự hệ thống (`functions[].interactions`): đơn vị mảng chữ theo thứ tự mảng, xem `ARRAY_TEXT_KEYS`
  functions: ["interactions", "component_interactions"],
  // FLF-390: chữ trong nút activity (`activity_nodes[].name`) và guard của control flow (`activity_flows[].guard`) của use case
  use_cases: ["activity_nodes", "activity_flows"],
  // nhãn trên cạnh luồng màn: `flow_to[].trigger` / `.guard` (đơn vị là mảng chữ theo thứ tự `to`, xem `flowTexts`)
  screens: ["flow_to"]
}

/**
 * Chữ của dữ liệu 29148 in ra tài liệu: là đơn vị dịch nhưng không thuộc danh sách dùng chung (luật `non_english_content` quét
 * các field này bằng danh sách riêng ở `deterministic-check`). `characteristics` là object chữ (một đơn vị mảng theo khoá đã
 * sắp, xem `RECORD_FIELDS`); `constraints` là nhóm riêng; câu yêu cầu lồng trong chức năng (`STATEMENT_UNIT_FIELDS`).
 */
export const IEEE_TEXT_FIELDS: Readonly<Partial<Record<ElementGroup, readonly string[]>>> = {
  actors: ["characteristics"],
  functions: ["rationale"],
  constraints: ["statement"]
}

/** `functions[].statements[]`: chữ in ra là câu và lý do (điều kiện / ràng buộc đo được nằm sẵn trong câu). */
export const STATEMENT_UNIT_FIELDS = ["text", "rationale"] as const

/** `project.limitations` (mảng chữ) là đơn vị dịch; `org_groups[].label` thành một đơn vị mảng (`ORG_GROUP_UNIT_FIELD`). */
const PROJECT_IEEE_UNIT_FIELDS = ["limitations"] as const

/** Field chữ của một nhóm cho lớp bản dịch: danh sách dùng chung, field chỉ có trên sơ đồ rồi dữ liệu 29148. */
const unitFields = (group: ElementGroup): readonly string[] => [
  ...(SRS_TEXT_FIELDS[group as SrsTextGroup] ?? []),
  ...(DIAGRAM_TEXT_FIELDS[group as SrsTextGroup] ?? []),
  ...(IEEE_TEXT_FIELDS[group] ?? [])
]

/** Field dạng bảng `id đích → chữ` — một đơn vị là MẢNG chữ theo khoá đã sắp. */
const RECORD_FIELDS: ReadonlySet<string> = new Set(["relation_verbs", "characteristics"])

const FLOW_FIELD = "flow_to"

/**
 * Mảng phần tử entity có chữ hiển thị: một đơn vị mảng chữ theo thứ tự mảng, mỗi phần tử lần lượt các khoá chữ (cái nào có).
 * `attributes`: tên, mô tả · `states`: tên trạng thái · `transitions`: sự kiện, điều kiện, hành động.
 */
const ARRAY_TEXT_KEYS: Readonly<Record<string, readonly string[]>> = { attributes: ["name", "description"], states: ["name"], transitions: ["event", "guard", "action"], interactions: ["message", "guard"], component_interactions: ["message", "guard"], activity_nodes: ["name"], activity_flows: ["guard"] }

const byTarget = (edges: readonly Row[]): Row[] => [...edges].sort((a, b) => (String(a.to) < String(b.to) ? -1 : String(a.to) > String(b.to) ? 1 : 0))
const textOf = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null)

/** Chữ hiển thị của các cạnh `flow_to`: theo thứ tự `to`, mỗi cạnh trigger rồi guard (cái nào có). */
const flowTexts = (edges: readonly unknown[]): string[] =>
  byTarget(edges.filter(isRow)).flatMap((e) => [textOf(e.trigger), textOf(e.guard)].filter((t): t is string => t !== null))

/** Chữ hiển thị của các phần tử của mảng `field` (xem `ARRAY_TEXT_KEYS`), theo thứ tự mảng. */
const arrayTexts = (field: string, items: readonly unknown[]): string[] =>
  items.filter(isRow).flatMap((item) => ARRAY_TEXT_KEYS[field].map((key) => textOf(item[key])).filter((t): t is string => t !== null))

/** Ghi lại chữ dịch (theo thứ tự `arrayTexts` của `current`) vào đúng khoá chữ; giữ mọi field khác và thứ tự. */
const writeArrayTexts = (field: string, current: readonly unknown[], text: readonly string[]): unknown[] => {
  let i = 0
  return current.map((item) => {
    if (!isRow(item)) return item
    const patch: Row = {}
    for (const key of ARRAY_TEXT_KEYS[field]) if (textOf(item[key]) !== null) patch[key] = text[i++]
    return { ...item, ...patch }
  })
}

/** Ghi lại chữ dịch (theo thứ tự `flowTexts` của `current`) vào đúng trigger / guard; giữ thứ tự và `to` của cạnh. */
const writeFlowTexts = (current: readonly unknown[], text: readonly string[]): unknown[] => {
  const next = new Map<string, Row>()
  let i = 0
  for (const e of byTarget(current.filter(isRow))) {
    const patch: Row = {}
    if (textOf(e.trigger) !== null) patch.trigger = text[i++]
    if (textOf(e.guard) !== null) patch.guard = text[i++]
    next.set(String(e.to), patch)
  }
  return current.map((e) => (isRow(e) ? { ...e, ...(next.get(String(e.to)) ?? {}) } : e))
}

const sortedKeys = (record: Row): string[] => Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

/** Giá trị đơn vị của field: bảng ⇒ mảng chữ theo khoá đã sắp; còn lại giữ nguyên. */
const unitFieldValue = (field: string, raw: unknown): unknown => {
  if (field === FLOW_FIELD && Array.isArray(raw)) return flowTexts(raw)
  if (field in ARRAY_TEXT_KEYS && Array.isArray(raw)) return arrayTexts(field, raw)
  return RECORD_FIELDS.has(field) && isRow(raw) ? sortedKeys(raw).map((key) => raw[key]) : raw
}

/** Chữ dịch của field bảng, xếp theo khoá của bản GỐC — đúng vị trí `unitFieldValue(field, gốc)`. */
const localizedFieldValue = (field: string, enRaw: unknown, locRaw: unknown): unknown => {
  if (field === FLOW_FIELD && Array.isArray(enRaw)) {
    // Bản dịch giữ cạnh theo `to`: lấy trigger / guard của cạnh cùng `to`, theo đúng thứ tự chữ của bản gốc
    if (!Array.isArray(locRaw)) return undefined
    const loc = new Map(locRaw.filter(isRow).map((e) => [String(e.to), e]))
    return byTarget(enRaw.filter(isRow)).flatMap((e) => {
      const l = loc.get(String(e.to))
      return [textOf(e.trigger) !== null ? (l?.trigger ?? "") : null, textOf(e.guard) !== null ? (l?.guard ?? "") : null].filter((t): t is string => t !== null)
    })
  }
  if (field in ARRAY_TEXT_KEYS && Array.isArray(enRaw)) {
    // Bản dịch giữ phần tử theo thứ tự: lấy chữ cùng vị trí, theo đúng thứ tự chữ của bản gốc
    if (!Array.isArray(locRaw) || locRaw.length !== enRaw.length) return undefined
    return enRaw.flatMap((item, i) => {
      const l = isRow(locRaw[i]) ? locRaw[i] : {}
      return isRow(item) ? ARRAY_TEXT_KEYS[field].flatMap((key) => (textOf(item[key]) !== null ? [l[key] ?? ""] : [])) : []
    })
  }
  if (!RECORD_FIELDS.has(field) || !isRow(enRaw)) return locRaw
  return isRow(locRaw) ? sortedKeys(enRaw).map((key) => locRaw[key]) : undefined
}

/** Giá trị đơn vị đang ở `owner[field]` — cho bản xem đã dịch (`render/localized-spine.ts`). */
export const readUnitField = (owner: Row, field: string): UnitValue | null => translatableValue(unitFieldValue(field, owner[field]))

/** Ghi chữ dịch vào `owner[field]`; field bảng giữ nguyên khoá, thay chữ theo thứ tự khoá đã sắp. */
export const writeUnitField = (owner: Row, field: string, text: UnitValue): void => {
  const current = owner[field]
  if (field === FLOW_FIELD && Array.isArray(current) && Array.isArray(text)) {
    owner[field] = writeFlowTexts(current, text)
    return
  }
  if (field in ARRAY_TEXT_KEYS && Array.isArray(current) && Array.isArray(text)) {
    owner[field] = writeArrayTexts(field, current, text)
    return
  }
  owner[field] = RECORD_FIELDS.has(field) && isRow(current) && Array.isArray(text)
    ? Object.fromEntries(sortedKeys(current).map((key, i) => [key, text[i]]))
    : text
}

const keyOf = (ref: UnitRef): string => {
  if (ref.group === "project") return `project.${ref.field}`
  const base = elementPath(ref.group, ref.id ?? "")
  if (ref.validation_id) return `${base}.validations[id=${ref.validation_id}].${ref.field}`
  if (ref.statement_id) return `${base}.statements[id=${ref.statement_id}].${ref.field}`
  return `${base}.${ref.field}`
}

/** `release_scope` tách hai đơn vị `release_scope.in` / `release_scope.out`; còn lại một field một đơn vị. */
const PROJECT_UNIT_FIELDS: string[] = [...PROJECT_TEXT_FIELDS, ...PROJECT_IEEE_UNIT_FIELDS].flatMap((field) =>
  field === "release_scope" ? ["release_scope.in", "release_scope.out"] : [field]
)

const fieldValue = (row: unknown, field: string): unknown =>
  field.split(".").reduce<unknown>((acc, part) => (isRow(acc) ? acc[part] : undefined), row)

const unitOf = (ref: UnitRef, raw: unknown): TranslationUnit[] => {
  const value = translatableValue(raw)
  return value === null ? [] : [{ key: keyOf(ref), ref, value }]
}

/** FLF-509: câu KPI của mục tiêu dịch thành một đơn vị (mảng theo thứ tự `goal_kpis`); field mục tiêu nối lại lúc render. */
export const GOAL_KPI_UNIT_FIELD = "goal_kpis.statement"

const goalKpiStatements = (project: unknown): unknown =>
  isRow(project) && Array.isArray(project.goal_kpis) ? project.goal_kpis.map((k) => (isRow(k) ? k.statement : undefined)) : undefined

/** 29148: nhãn nhóm in của `org_groups` thành một đơn vị (mảng theo thứ tự `org_groups`); field nhóm gắn lại lúc render. */
export const ORG_GROUP_UNIT_FIELD = "org_groups.label"

const orgGroupLabels = (project: unknown): unknown =>
  isRow(project) && Array.isArray(project.org_groups) ? project.org_groups.map((g) => (isRow(g) ? g.label : undefined)) : undefined

const projectUnits = (project: unknown): TranslationUnit[] => [
  ...PROJECT_UNIT_FIELDS.flatMap((field) => unitOf({ group: "project", id: null, field }, fieldValue(project, field))),
  ...unitOf({ group: "project", id: null, field: GOAL_KPI_UNIT_FIELD }, goalKpiStatements(project)),
  ...unitOf({ group: "project", id: null, field: ORG_GROUP_UNIT_FIELD }, orgGroupLabels(project))
]

/** `id` chuỗi không rỗng của một phần tử; không có ⇒ `undefined`. */
const idOf = (row: Row): string | undefined => (typeof row.id === "string" && row.id ? row.id : undefined)

/** Field chữ của chính phần tử (không gồm validation lồng). */
const ownUnits = (group: ElementGroup, id: string, element: Row): TranslationUnit[] =>
  unitFields(group).flatMap((field) => unitOf({ group, id, field }, unitFieldValue(field, element[field])))

/** Phần tử lồng trong chức năng có chữ riêng: kiểm tra dữ liệu và câu yêu cầu 29148. */
const NESTED = {
  validations: { fields: VALIDATION_TEXT_FIELDS as readonly string[], idKey: "validation_id" as const },
  statements: { fields: STATEMENT_UNIT_FIELDS as readonly string[], idKey: "statement_id" as const }
}
type NestedKind = keyof typeof NESTED
const NESTED_KINDS = Object.keys(NESTED) as NestedKind[]

const elementUnits = (group: ElementGroup, element: unknown): TranslationUnit[] => {
  if (!isRow(element)) return []
  const id = idOf(element)
  if (!id) return []
  const own = ownUnits(group, id, element)
  if (group !== "functions") return own
  return [...own, ...NESTED_KINDS.flatMap((kind) => (Array.isArray(element[kind]) ? (element[kind] as unknown[]).flatMap((v) => nestedUnits(kind, id, v)) : []))]
}

const nestedUnits = (kind: NestedKind, functionId: string, item: unknown, fallbackId?: string): TranslationUnit[] => {
  if (!isRow(item)) return []
  const nid = idOf(item) ?? fallbackId
  if (!nid) return []
  const { fields, idKey } = NESTED[kind]
  return fields.flatMap((field) => unitOf({ group: "functions", id: functionId, field, [idKey]: nid }, item[field]))
}

/**
 * Nhãn của wireframe model vẽ (N1): một đơn vị mảng nhãn mỗi hình `screen_layout` đã vẽ — chữ khác nhau theo thứ tự
 * xuất hiện (`salt-text#wireframeLabels`). Không gồm tên màn (bản xem đã dịch thay bằng tên màn đã dịch) và tên hệ
 * thống (không dịch). Bảng Function | Description của renderer code không có đơn vị: vẽ lại từ field Spine đã dịch.
 */
const diagramUnits = (spine: Partial<Pick<Spine, "project" | "screens" | "diagrams">>): TranslationUnit[] =>
  (spine.diagrams ?? []).flatMap((d) => {
    if (d.kind !== "screen_layout" || d.render_status !== "ok" || !d.owner_id) return []
    const screen = spine.screens?.find((s) => s.id === d.owner_id)
    // Mockup màn (FLF-410): chữ của ScreenSpec do model viết ⇒ một đơn vị mỗi màn, gắn vào phần đầu (id không hậu tố) — mọi
    // nền tảng cùng một spec. svg khác (FLF-339): chữ trên hình đều lấy từ field Spine đã có đơn vị dịch
    if (d.format === "svg") {
      const stored = /-[0-9]+$/.test(d.id) ? null : screenSpecOf(d.source)
      return stored ? unitOf({ group: "diagrams", id: d.id, field: "labels" }, specLabels(stored.spec)) : []
    }
    if (d.format !== "puml") return []
    const labels = wireframeLabels(d.source, [screen?.name, spine.project?.system_name, spine.project?.name])
    return unitOf({ group: "diagrams", id: d.id, field: "labels" }, labels)
  })

/**
 * Mọi đơn vị dịch của Spine theo bảng §2.1: `project` rồi từng collection theo thứ tự `SRS_TEXT_FIELDS` (mỗi phần tử
 * kèm field chỉ vẽ lên sơ đồ — N1), cuối cùng nhãn wireframe. Không có `custom_sections` (mode 1), `addendum`,
 * `assumptions`, `*_vi`, id / mã / enum. Nhóm vắng mặt ⇒ không có đơn vị.
 */
export const translationUnits = (spine: Partial<Pick<Spine, "project" | SrsTextGroup | "constraints" | "diagrams">>): TranslationUnit[] => [
  ...(spine.project ? projectUnits(spine.project) : []),
  ...SRS_TEXT_GROUPS.flatMap((group) => ((spine[group] ?? []) as unknown[]).flatMap((element) => elementUnits(group, element))),
  ...(spine.constraints ?? []).flatMap((element) => elementUnits("constraints", element)),
  ...diagramUnits(spine)
]

// ─── cặp (giá trị Anh, giá trị dịch) của một op — FLF-265 D16 ───────

/**
 * Chữ dịch dùng được cho chữ gốc `source`, đã trim — `null` nếu lệch hình dạng hoặc rỗng (không ghi rác):
 * chuỗi ⇔ chuỗi không rỗng; mảng ⇔ mảng chuỗi CÙNG độ dài, phần tử gốc có chữ thì phần tử dịch không được rỗng.
 * Dùng chung cho lượt AI trả kèm (`unitsOfValue`), dịch theo lô (`acceptBatchItems`) và lúc tra bản đã lưu.
 */
export const fitTranslation = (source: UnitValue, localized: unknown): UnitValue | null => {
  if (typeof source === "string") return typeof localized === "string" && localized.trim() ? localized.trim() : null
  if (!Array.isArray(localized) || localized.length !== source.length || !localized.every((v) => typeof v === "string")) return null
  const trimmed = (localized as string[]).map((v) => v.trim())
  return trimmed.every((v, i) => v !== "" || !source[i].trim()) ? trimmed : null
}

/** Từ thứ 3 trở lên ⇒ câu, không phải tên / thuật ngữ (tên ngắn giữ nguyên tiếng Anh là bình thường). */
const MIN_SENTENCE_WORDS = 3
const isSentence = (text: string): boolean => text.trim().split(/\s+/).length >= MIN_SENTENCE_WORDS

/** Đơn vị có ít nhất một câu (≥ 3 từ) ⇒ phải có bản dịch; chỉ toàn tên ngắn thì để tiếng Anh vẫn được (FLF-479). */
export const needsTranslation = (source: UnitValue): boolean => (typeof source === "string" ? [source] : source).some(isSentence)

/**
 * Model chép nguyên câu gốc thay vì dịch ⇒ không phải bản dịch. Lưu lại thì đơn vị không còn "thiếu", dịch theo lô bỏ
 * qua, mà không có sửa tay (D7) ⇒ tài liệu hiện tiếng Anh mãi. Dùng chung cho lượt AI trả kèm (`localizedUnitsOf`) và
 * dịch theo lô (`acceptBatchItems`): bỏ ⇒ giữ "thiếu". Tên ngắn (< 3 từ) giữ nguyên tiếng Anh là bình thường ⇒ nhận.
 */
export const copiedSource = ({ source, text }: Pick<LocalizedUnit, "source" | "text">): boolean => {
  const sourceList = typeof source === "string" ? [source] : source
  const textList = typeof text === "string" ? [text] : text
  return (
    sourceList.length === textList.length &&
    sourceList.every((value, i) => value.trim() === textList[i].trim()) &&
    sourceList.some(isSentence)
  )
}

/** Ghép một đơn vị với chữ dịch cùng vị trí (`fitTranslation`). Lệch hình dạng / rỗng ⇒ bỏ đơn vị (giữ "thiếu"). */
const pairOf = (unit: TranslationUnit, localized: unknown): LocalizedUnit[] => {
  const text = fitTranslation(unit.value, localized)
  return text === null ? [] : [{ key: unit.key, sourceHash: hashSource(unit.value), source: unit.value, text }]
}

/**
 * Id tạm theo vị trí cho phần tử op `add` CHƯA có id — skill `apply-change-op` dặn model bỏ `id` khi thêm mới (server
 * cấp id lúc áp op). Hash không phụ thuộc id và key của cặp không được lưu (chỉ để nhận diện tên cho glossary) ⇒ không
 * cần id thật để lưu bản dịch. Tiền tố `$add` không trùng id tạm `$new<n>` của model.
 */
const positionalId = (index: number): string => `$add${index}`

/**
 * Phần tử dịch cùng id; bản dịch bỏ id thì ghép theo vị trí khi hai mảng cùng độ dài. Phần tử Anh không có id ⇒ chỉ
 * ghép theo vị trí (không tra theo id — `undefined === undefined` sẽ gán mọi phần tử vào mục đầu thiếu id).
 */
const counterpart = (enList: unknown[], locList: unknown, index: number, id: string | undefined): unknown => {
  if (!Array.isArray(locList)) return undefined
  const byId = id === undefined ? undefined : locList.find((row) => isRow(row) && row.id === id)
  if (byId !== undefined) return byId
  const at = locList.length === enList.length ? locList[index] : undefined
  return isRow(at) && (at.id === undefined || at.id === id) ? at : undefined
}

/** Giá trị là một phần tử hoặc mảng phần tử (`add functions[]`, `set screens`); `pair` nhận vị trí để dựng id tạm. */
const pairElements = (en: unknown, loc: unknown, pair: (en: unknown, loc: unknown, index: number) => LocalizedUnit[]): LocalizedUnit[] => {
  if (!Array.isArray(en)) return pair(en, loc, 0)
  if (!Array.isArray(loc)) return []
  return en.flatMap((row, index) => (isRow(row) ? pair(row, counterpart(en, loc, index, idOf(row)), index) : []))
}

/** Cặp của một validation / câu yêu cầu; `fallbackId` = id trên path hoặc id tạm theo vị trí (phần tử mới chưa có id). */
const pairNested = (kind: NestedKind, functionId: string, en: unknown, loc: unknown, fallbackId: string): LocalizedUnit[] =>
  isRow(loc) ? nestedUnits(kind, functionId, en, fallbackId).flatMap((unit) => pairOf(unit, loc[unit.ref.field])) : []

/**
 * Cặp của một phần tử: field chữ của nó + validation lồng (ghép theo id, thiếu id thì theo vị trí). `fallbackId` = id
 * trên path (`functions[id=FN3]`) hoặc id tạm theo vị trí của op `add` chưa có id.
 */
const pairElement = (group: ElementGroup, en: unknown, loc: unknown, fallbackId: string): LocalizedUnit[] => {
  if (!isRow(en) || !isRow(loc)) return []
  if (loc.id !== undefined && en.id !== undefined && loc.id !== en.id) return []
  const id = idOf(en) ?? fallbackId
  const own = ownUnits(group, id, en).flatMap((unit) => pairOf(unit, localizedFieldValue(unit.ref.field, en[unit.ref.field], loc[unit.ref.field])))
  if (group !== "functions") return own
  return [
    ...own,
    ...NESTED_KINDS.flatMap((kind) =>
      Array.isArray(en[kind]) ? pairElements(en[kind], loc[kind], (v, l, index) => pairNested(kind, id, v, l, positionalId(index))) : []
    )
  ]
}

const isMatchById = (segment: Segment): string | null =>
  segment.selector?.kind === "match" && segment.selector.pairs.length === 1 && segment.selector.pairs[0][0] === "id"
    ? segment.selector.pairs[0][1]
    : null

const isCollectionTarget = (segment: Segment): boolean => !segment.selector || segment.selector.kind === "append"

const projectPairs = (rest: Segment[], en: unknown, loc: unknown): LocalizedUnit[] => {
  if (rest.some((segment) => segment.selector)) return []
  const prefix = rest.map((segment) => segment.key).join(".")
  // `project` cả object · `project.release_scope` · `project.vision` · `project.release_scope.in`
  return PROJECT_UNIT_FIELDS.flatMap((field) => {
    if (prefix && field !== prefix && !field.startsWith(`${prefix}.`)) return []
    const sub = prefix ? field.slice(prefix.length + 1) : field
    const enValue = sub ? fieldValue(en, sub) : en
    const locValue = sub ? fieldValue(loc, sub) : loc
    return unitOf({ group: "project", id: null, field }, enValue).flatMap((unit) => pairOf(unit, locValue))
  })
}

const nestedPairs = (kind: NestedKind, functionId: string, rest: Segment[], en: unknown, loc: unknown): LocalizedUnit[] => {
  const [head, field, ...tail] = rest
  if (tail.length > 0) return []
  if (isCollectionTarget(head)) {
    return field ? [] : pairElements(en, loc, (e, l, index) => pairNested(kind, functionId, e, l, positionalId(index)))
  }
  const nid = isMatchById(head)
  if (!nid) return []
  if (!field) return pairNested(kind, functionId, en, loc, nid)
  if (field.selector || !NESTED[kind].fields.includes(field.key)) return []
  return unitOf({ group: "functions", id: functionId, field: field.key, [NESTED[kind].idKey]: nid }, en).flatMap((unit) => pairOf(unit, loc))
}

/**
 * Từ một cặp (giá trị Anh của op, giá trị dịch cùng `path`) ⇒ các cặp (hash câu Anh, câu dịch) theo bảng §2.1.
 * Nhận: phần tử cả object (`functions[]`, `functions[id=FN3]`), field (`functions[id=FN3].normal`), validation lồng
 * (`functions[id=FN3].validations[]`, `…validations[id=V1].statement`), `project` / `project.<field>`. Phần tử `add` chưa
 * có id (server cấp lúc áp op) ⇒ id tạm theo vị trí (`positionalId`), vẫn ra cặp. Path lạ, field
 * không phải chữ SRS, selector vô hướng (`tabs[=X]`), hình dạng lệch ⇒ bỏ đúng đơn vị đó. Op `remove` do nơi gọi lọc.
 */
export const unitsOfValue = (path: string, enValue: unknown, localizedValue: unknown): LocalizedUnit[] => {
  let segments: Segment[]
  try {
    segments = parsePath(path)
  } catch {
    return []
  }
  const [head, ...rest] = segments
  if (head.key === "project") return head.selector ? [] : projectPairs(rest, enValue, localizedValue)
  if (!(SRS_TEXT_GROUPS as string[]).includes(head.key) && head.key !== "constraints") return []
  const group = head.key as ElementGroup

  if (isCollectionTarget(head)) {
    return rest.length > 0 ? [] : pairElements(enValue, localizedValue, (en, loc, index) => pairElement(group, en, loc, positionalId(index)))
  }
  const id = isMatchById(head)
  if (!id) return []
  if (rest.length === 0) return pairElement(group, enValue, localizedValue, id)
  if (group === "functions" && (rest[0].key === "validations" || rest[0].key === "statements")) return nestedPairs(rest[0].key, id, rest, enValue, localizedValue)
  const field = rest[0].key
  if (rest.length !== 1 || rest[0].selector || !unitFields(group).includes(field)) return []
  return unitOf({ group, id, field }, unitFieldValue(field, enValue)).flatMap((unit) =>
    pairOf(unit, localizedFieldValue(field, enValue, localizedValue))
  )
}
