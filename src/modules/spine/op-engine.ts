/**
 * op-engine.ts
 * ─────────────────────────────────────────────────────────────────
 * Op-based write (Phases §2.1, srs-spine.md §3, §6): AI/user phát op, code áp.
 *
 * Một transaction:
 *   1. kiểm `base_version === spine_version` (lệch ⇒ 409 SPINE_VERSION_CONFLICT)
 *   2. deep clone, áp op tuần tự, ghi `before` cho từng thay đổi
 *   3. mở rộng cascade tới điểm bất động (+ renumber feature, append screen_queue)
 *   4. kiểm 8 bất biến + `spineSchema` ở CUỐI lô ⇒ vi phạm thì từ chối cả lô
 *   5. `spine_version++` đúng một lần, ghi `changes[]` seq liên tục (repository.applyAndSave)
 *
 * Mã hoá `changes[]` để revert khôi phục deep-equal: xem `ABSENT` trong op.types.ts.
 * Mọi thay đổi ghi path chuẩn hoá `[id=...]`, nên revert không lệ thuộc khoá tự nhiên.
 */

import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import * as repository from "./spine.repository.js"
import { retiredIds } from "./change-log.js"
import { spineSchema } from "./spine.schema.js"
import type { Change, Spine, SpineRecord } from "./spine.types.js"
import {
  ABSENT,
  INVARIANT_VIOLATION,
  OP_INVALID,
  ROOT_PATH,
  isAbsent,
  transactionSchema,
  type ApplyResult,
  type Op,
  type PlanResult,
  type PlannedChange,
  type PreviewResult,
  type Referrer,
  type RejectRule,
  type Transaction,
  type Violation
} from "./op.types.js"
import { PathError, isRecord, parentArrayPath, parsePath, resolve, selectorFor, formatPath, tryResolve } from "./path-resolver.js"
import { checkInvariants } from "./invariants.js"
import { RemovedIds, planCascade, planFeatureRenumber, planScreenQueueAppend } from "./cascade.js"
import { planBriefReextract, planRejectedKpiCleanup } from "./brief-core.js"
import { allocateId, allocatesIds, isPlaceholderId, substituteDeep, substitutePlaceholders, type RetiredIds } from "./id-allocator.js"
import { withElementDefaults } from "./element-defaults.js"
import { normalizeFormFactorAt } from "./form-factor.js"
import { normalizeDiagramAt } from "./legacy-diagram.js"
import { normalizeFlowAt } from "./legacy-flow.js"
import { notifySpineWritten } from "./spine-written-event.js"
import { ApiError } from "../../shared/utils/api-error.js"

export const CHANGE_RANGE_INVALID = "CHANGE_RANGE_INVALID"

/** Lô bị từ chối. `code` = OP_INVALID (op sai) hoặc INVARIANT_VIOLATION (bất biến). HTTP 422. */
export class TransactionRejectedError extends ApiError {
  readonly violations: Violation[]
  readonly referrers: Referrer[]

  constructor(code: typeof OP_INVALID | typeof INVARIANT_VIOLATION, violations: Violation[], referrers: Referrer[] = []) {
    const head = violations[0]?.message ?? "Transaction bị từ chối"
    super(422, violations.length > 1 ? `${head} (+${violations.length - 1} vi phạm khác)` : head, code)
    this.violations = violations
    this.referrers = referrers
  }
}

/** Trần vòng cascade — chỉ để chặn lỗi lập trình gây lặp vô hạn. */
const MAX_CASCADE_ROUNDS = 50

const clone = <T>(value: T): T => structuredClone(value)

const stripRecord = ({ projectId: _projectId, ...spine }: SpineRecord): Spine => spine

type Draft = Omit<PlannedChange, "seq" | "at" | "by" | "txn" | "step_id">

interface WorkState {
  spine: Spine
  removed: RemovedIds
  ops: Op[]
  drafts: Draft[]
  /**
   * Trạng thái ngay sau lần thay gốc (clone/migrate hoặc revert của chúng) cuối cùng trong lô.
   * Bất biến "không được xoá" (1, 2, 8) so với mốc này thay vì Spine trước lô — thay nguyên
   * nội dung không phải là xoá từng phần tử.
   */
  baseline: Spine | null
  /** Id tạm (`$new1`) → id server đã cấp trong lô này (WP-2). */
  placeholders: Map<string, string>
  /** Mã đã từng bị xoá của dự án (FLF-474) — coi như đã dùng khi cấp mã mới, không chặn op `add` có id tường minh (revert). */
  retired: RetiredIds
}

const opError = (rule: RejectRule, path: string, message: string): PathError => new PathError(rule, path, message)

// ─── áp một op ───────────────────────────────────────────────────

const reasonOf = (op: Op): string | null => op.reason ?? null

/** Tên collection của segment cuối: `functions[id=F1].validations[id=V2]` → `validations`. */
const lastKey = (path: string): string => {
  const segments = parsePath(path)
  return segments[segments.length - 1].key
}

/**
 * Mảng object có id (actors, functions, validations…) chỉ được sửa bằng add/remove từng phần tử. Mảng object không có
 * `id` (khối văn bản `custom_sections[].blocks`, …) là giá trị thường — `set` cả mảng (FLF-375: trước đây bị chặn nhầm ⇒
 * CR không sửa được đoạn văn nguyên văn của file và kết luận vẽ lại sơ đồ bị sai theo).
 */
const isEntityArray = (value: unknown): boolean => Array.isArray(value) && value.some((el) => isRecord(el) && typeof el.id === "string")

/** Dạng cũ còn trong op / change log: form_factor chuỗi, diagram có `puml`, `flow_to` là mảng id màn ⇒ dạng hiện hành. */
const normalizeLegacyAt = (path: string, value: unknown): unknown => normalizeFlowAt(path, normalizeDiagramAt(path, normalizeFormFactorAt(path, value)))

/**
 * Model viết lại `flow_to` bằng danh sách id (dạng cũ): id đã có cạnh thì giữ cạnh đó (kèm trigger / guard), không ghi đè
 * thành cạnh trơn.
 */
const keepKnownEdges = (given: unknown[], normalized: unknown[], target: ReturnType<typeof resolve>): unknown[] => {
  const current = target.kind === "field" && Array.isArray(target.value) ? target.value.filter(isRecord) : []
  return normalized.map((edge, i) => (typeof given[i] === "string" ? (current.find((c) => c.to === given[i]) ?? edge) : edge))
}

/** Mảng phần tử không có `id`, chọn phần tử bằng khoá riêng: cạnh `flow_to` theo `to`, `attributes` theo `name`. */
const KEYED_ARRAYS: ReadonlySet<string> = new Set(["flow_to", "attributes", "transitions", "interactions", "component_interactions", "activity_flows", "deployment_links"])

const elementKeyOf = (el: unknown): string | null => {
  if (!isRecord(el)) return null
  if (typeof el.from === "string" && typeof el.to === "string" && typeof el.message === "string") return `from=${el.from},to=${el.to},message=${el.message},kind=${String(el.kind)},flow=${String(el.flow)}`
  if (typeof el.from === "string" && typeof el.to === "string" && typeof el.event === "string") return `from=${el.from},to=${el.to},event=${el.event}`
  // Control flow của sơ đồ activity `functions[].activity_flows[]`: khoá là from + to
  if (typeof el.from === "string" && typeof el.to === "string") return `from=${el.from},to=${el.to}`
  return typeof el.to === "string" ? `to=${el.to}` : typeof el.name === "string" ? `name=${el.name}` : null
}

/** Hai phần tử cùng khoá (cạnh cùng màn đích, thuộc tính cùng tên) ⇒ giữ phần tử đầu. */
const dedupeFlowEdges = (edges: unknown[]): unknown[] => {
  const seen = new Set<string>()
  return edges.filter((e) => {
    const key = elementKeyOf(e)
    if (key === null) return true
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const applySet = (state: WorkState, op: Op): void => {
  if (op.value === undefined) throw opError("op_value_missing", op.path, `Op set thiếu value: "${op.path}"`)
  // Mọi đường ghi (model, /changes, import) đều chuẩn hoá form_factor thành mảng — change log không bao giờ giữ chuỗi
  const normalized = normalizeLegacyAt(op.path, op.value)
  // `flow_to` / `attributes` là mảng phần tử không có id: set được cả mảng (khác mảng thực thể có id), mỗi khoá một phần tử
  const wholeFlow = KEYED_ARRAYS.has(lastKey(op.path)) && Array.isArray(normalized)
  const target = resolve(state.spine, op.path)
  const value = wholeFlow ? dedupeFlowEdges(keepKnownEdges(op.value as unknown[], normalized as unknown[], target)) : normalized

  if (target.kind === "append") throw opError("op_not_allowed", op.path, `Op set không nhận path kết thúc bằng []: "${op.path}"`)

  if (target.kind === "field") {
    if (target.lockedKeys.includes(target.key)) {
      throw opError("key_change_forbidden", op.path, `Không được đổi khoá "${target.key}" của phần tử: "${op.path}"`)
    }
    if (!wholeFlow && (isEntityArray(target.value) || isEntityArray(value))) {
      if (expandEntityArraySet(state, op, target.value)) return
      throw opError("op_not_allowed", op.path, `Mảng phần tử có id phải sửa bằng add/remove từng phần tử: "${op.path}"`)
    }
    const before = target.exists ? clone(target.value) : ABSENT
    if (isDeepStrictEqual(target.value, value)) return
    target.parent[target.key] = clone(value)
    state.drafts.push({ op: op.op, path: target.canonical, before, value: clone(value), reason: reasonOf(op) })
    return
  }

  // thay nguyên phần tử: giữ nguyên khoá định danh
  const element = target.value
  if (!isRecord(element) || !isRecord(value)) {
    throw opError("op_not_allowed", op.path, `Op set trên phần tử vô hướng không được hỗ trợ - dùng remove + add: "${op.path}"`)
  }
  const next = withElementDefaults(lastKey(op.path), value) as Record<string, unknown>
  for (const key of target.lockedKeys) {
    if (String(next[key]) !== String(element[key])) {
      throw opError("key_change_forbidden", op.path, `Không được đổi khoá "${key}" của phần tử: "${op.path}"`)
    }
  }
  if (isDeepStrictEqual(element, next)) return
  const collection = lastKey(op.path)
  if (collection === "functions") {
    const kept = new Set(Array.isArray(next.validations) ? next.validations.filter(isRecord).map((v) => v.id) : [])
    for (const v of Array.isArray(element.validations) ? element.validations.filter(isRecord) : []) {
      if (typeof v.id === "string" && !kept.has(v.id)) state.removed.add("validations", v.id)
    }
  }
  target.parent[target.key] = clone(next)
  state.drafts.push({ op: op.op, path: target.canonical, before: clone(element), value: clone(next), reason: reasonOf(op) })
}

/**
 * WP-2: phần tử thêm vào collection có id mà thiếu `id` hoặc mang id tạm (`$new1`) ⇒ server cấp id kế tiếp.
 * Id tạm được ghi vào `state.placeholders` để các op sau trong lô tham chiếu tới nó được thay bằng id thật.
 */
const withAllocatedId = (state: WorkState, path: string, value: unknown): unknown => {
  if (!isRecord(value)) return value
  const segments = parsePath(path)
  const collection = segments[segments.length - 1].key
  const nested = segments.length === 2 && (collection === "validations" || collection === "statements" || collection === "states" || collection === "activity_nodes")
  if (!allocatesIds(collection) || (segments.length !== 1 && !nested)) return value

  const current = value.id
  const missing = current === undefined || current === null || current === ""
  if (!missing && !isPlaceholderId(current)) return value

  const parent = nested ? segments[0].selector : undefined
  const parentId = parent?.kind === "match" ? (parent.pairs.find(([k]) => k === "id")?.[1] ?? null) : null
  const id = allocateId(state.spine, collection, parentId, state.retired)
  if (id === null) return value
  if (isPlaceholderId(current)) state.placeholders.set(current, id)
  return { ...value, id }
}

/**
 * `set` cả một mảng phần tử có id LỒNG trong một phần tử (vd `functions[id=FN001].validations`) ⇒ tách
 * thành remove/set/add từng phần tử (BUG-08: sửa validations qua edit tool bị `op_not_allowed`). Mảng
 * cấp gốc (`set actors [...]`) KHÔNG được tách: một lô thiếu vài phần tử sẽ xoá hàng loạt — vẫn từ chối.
 * Trả `false` khi không tách được (để caller báo lỗi như cũ).
 */
const expandEntityArraySet = (state: WorkState, op: Op, current: unknown): boolean => {
  const segments = parsePath(op.path)
  // FLF-390: mảng tuỳ chọn còn vắng (use case chưa có `activity_nodes`) ⇒ tạo mảng rỗng rồi tách như mảng đã có
  if (segments.length === 2 && current === undefined && Array.isArray(op.value) && OPTIONAL_ARRAYS[segments[0].key]?.has(segments[1].key) && !segments[1].selector) {
    applySet(state, { op: "set", path: op.path, value: [] })
    current = []
  }
  if (segments.length < 2 || !Array.isArray(current) || !Array.isArray(op.value)) return false
  if (!current.every((el) => isRecord(el) && typeof el.id === "string")) return false
  if (!op.value.every(isRecord)) return false

  const wanted = op.value as Record<string, unknown>[]
  const wantedIds = new Set(wanted.map((el) => el.id).filter((id): id is string => typeof id === "string" && !isPlaceholderId(id)))
  const existing = current as Record<string, unknown>[]
  const reason = op.reason === undefined ? {} : { reason: op.reason }

  for (const el of existing) {
    if (!wantedIds.has(el.id as string)) applyRemove(state, { op: "remove", path: `${op.path}[id=${String(el.id)}]`, ...reason })
  }
  for (const el of wanted) {
    const id = el.id
    const known = typeof id === "string" && existing.some((x) => x.id === id)
    if (known) applySet(state, { op: "set", path: `${op.path}[id=${id}]`, value: el, ...reason })
    else applyAdd(state, { op: "add", path: `${op.path}[]`, value: el, ...reason })
  }
  return true
}

/** Mảng tuỳ chọn của phần tử (entity, function, use case): Spine cũ / phần tử chưa điền thì vắng, `add` vào đó tạo mảng rỗng trước (ghi thành một change). */
const OPTIONAL_ARRAYS: Readonly<Record<string, ReadonlySet<string>>> = {
  entities: new Set(["attributes", "feature_ids", "states", "transitions"]),
  functions: new Set(["interactions", "component_interactions", "statements"]),
  use_cases: new Set(["activity_nodes", "activity_flows"])
}

const ensureOptionalArray = (state: WorkState, path: string): void => {
  const segments = parsePath(path)
  const last = segments[segments.length - 1]
  if (segments.length !== 2 || last.selector?.kind !== "append" || !OPTIONAL_ARRAYS[segments[0].key]?.has(last.key)) return
  const arrayPath = formatPath([segments[0], { key: last.key }])
  const target = resolve(state.spine, arrayPath)
  if (target.kind === "field" && !target.exists) applySet(state, { op: "set", path: arrayPath, value: [] })
}

const applyAdd = (state: WorkState, op: Op): void => {
  if (op.value === undefined) throw opError("op_value_missing", op.path, `Op add thiếu value: "${op.path}"`)
  ensureOptionalArray(state, op.path)
  const target = resolve(state.spine, op.path)
  if (target.kind !== "append") {
    throw opError("op_not_allowed", op.path, `Op add phải nhắm mảng dạng "arr[]": "${op.path}"`)
  }

  const raw = normalizeLegacyAt(op.path, op.value)
  const value = withAllocatedId(state, op.path, isRecord(raw) ? withElementDefaults(lastKey(op.path), raw) : raw)
  const selector = selectorFor(value)
  if (isRecord(value)) {
    if (typeof value.id === "string" && target.parent.some((el) => isRecord(el) && el.id === value.id)) {
      throw opError(
        "duplicate_id",
        op.path,
        `Phần tử id "${value.id}" đã tồn tại trong "${op.path}" - muốn thêm phần tử MỚI thì bỏ trường "id" (hoặc dùng id tạm "$new1") để server cấp id; muốn sửa phần tử đó thì dùng set`
      )
    }
    // Phần tử không có id: một khoá chỉ một phần tử (path chọn phần tử theo `to` / `name`)
    const key = KEYED_ARRAYS.has(lastKey(op.path)) ? elementKeyOf(value) : null
    if (key !== null && target.parent.some((el) => elementKeyOf(el) === key)) {
      throw opError("duplicate_id", op.path, `Phần tử "${key}" đã có trong "${op.path}" - sửa field của nó bằng set trên path có selector (${lastKey(op.path)}[${key}])`)
    }
  } else if (target.parent.some((el) => !isRecord(el) && isDeepStrictEqual(el, value))) {
    throw opError("duplicate_id", op.path, `Giá trị "${String(value)}" đã có trong "${op.path}"`)
  }

  target.parent.push(clone(value))
  const segments = parsePath(target.canonical)
  const last = segments[segments.length - 1]
  const canonical = selector ? formatPath([...segments.slice(0, -1), { key: last.key, selector }]) : target.canonical
  state.drafts.push({ op: op.op, path: canonical, before: ABSENT, value: clone(value), reason: reasonOf(op) })
}

const applyRemove = (state: WorkState, op: Op): void => {
  const target = resolve(state.spine, op.path)
  if (target.kind === "append") throw opError("op_not_allowed", op.path, `Op remove cần chỉ rõ phần tử: "${op.path}"`)

  if (target.kind === "field") {
    if (target.lockedKeys.includes(target.key)) {
      throw opError("key_change_forbidden", op.path, `Không được xoá khoá "${target.key}" của phần tử: "${op.path}"`)
    }
    if (!target.exists) throw opError("path_not_resolved", op.path, `Field không tồn tại: "${op.path}"`)
    const before = clone(target.value)
    delete target.parent[target.key]
    state.drafts.push({ op: op.op, path: target.canonical, before, value: ABSENT, reason: reasonOf(op) })
    return
  }

  const [element] = target.parent.splice(target.key, 1)
  state.removed.trackElement(lastKey(op.path), element)
  state.drafts.push({ op: op.op, path: target.canonical, before: element, value: { ...ABSENT, index: target.key }, reason: reasonOf(op) })
}

const renumberValueSchema = z.array(z.string().min(1)).optional()

/**
 * `renumber features[]` hoặc `renumber functions[]`: đặt lại `order` liên tục từ 0 (functions: theo nhóm
 * feature × screen/non-screen). `value` tuỳ chọn là danh sách id theo thứ tự mong muốn; id không có
 * trong danh sách xếp sau, giữ thứ tự `order` hiện tại. Mỗi phần tử đổi order ghi một change `renumber`.
 */
const applyRenumber = (state: WorkState, op: Op): void => {
  if (op.path !== "features[]" && op.path !== "functions[]") {
    throw opError("op_not_allowed", op.path, `renumber chỉ nhận "features[]" hoặc "functions[]": "${op.path}"`)
  }
  const parsed = renumberValueSchema.safeParse(op.value)
  if (!parsed.success) throw opError("op_not_allowed", op.path, `value của renumber phải là mảng id`)
  const wanted = parsed.data ?? []
  const rank = (id: string) => (wanted.includes(id) ? wanted.indexOf(id) : Number.MAX_SAFE_INTEGER)

  const items: { id: string; order: number; group: string; i: number }[] =
    op.path === "features[]"
      ? state.spine.features.map((f, i) => ({ id: f.id, order: f.order, group: "", i }))
      : state.spine.functions.map((f, i) => ({ id: f.id, order: f.order, group: `${f.feature_id}|${f.screen_id === null}`, i }))

  const groups = new Map<string, typeof items>()
  for (const item of items) groups.set(item.group, [...(groups.get(item.group) ?? []), item])

  for (const group of groups.values()) {
    group.sort((a, b) => rank(a.id) - rank(b.id) || a.order - b.order || a.i - b.i)
    group.forEach((item, order) => {
      if (item.order === order) return
      const collection = op.path === "features[]" ? "features" : "functions"
      const path = `${collection}[id=${item.id}].order`
      const target = resolve(state.spine, path)
      if (target.kind !== "field") return
      target.parent.order = order
      state.drafts.push({ op: "renumber", path, before: item.order, value: order, reason: reasonOf(op) })
    })
  }
}

const applyRootReplace = (state: WorkState, op: Op): void => {
  if (op.path !== ROOT_PATH) throw opError("op_not_allowed", op.path, `Op ${op.op} phải có path "${ROOT_PATH}"`)
  const parsed = spineSchema.safeParse(op.value)
  if (!parsed.success) throw opError("schema_invalid", op.path, `value của ${op.op} không phải Spine hợp lệ: ${z.prettifyError(parsed.error)}`)

  const { spine_version: _ignored, ...content } = parsed.data
  const { spine_version: currentVersion, ...before } = state.spine
  state.spine = { ...clone(content), spine_version: currentVersion }
  state.baseline = clone(state.spine)
  state.drafts.push({ op: op.op, path: ROOT_PATH, before: clone(before), value: clone(content), reason: reasonOf(op) })
}

const applyOp = (state: WorkState, op: Op): void => {
  switch (op.op) {
    case "set":
      return applySet(state, op)
    case "add":
      return applyAdd(state, op)
    case "remove":
      return applyRemove(state, op)
    case "renumber":
      return applyRenumber(state, op)
    case "clone":
    case "migrate":
      return applyRootReplace(state, op)
  }
}

// ─── kế hoạch thuần (không DB) ───────────────────────────────────

const schemaViolations = (spine: Spine): Violation[] => {
  const parsed = spineSchema.safeParse(spine)
  if (parsed.success) return []
  return parsed.error.issues.map((issue) => ({
    rule: "schema_invalid" as const,
    path: issue.path.map(String).join("."),
    message: `Sai schema tại "${issue.path.map(String).join(".")}": ${issue.message}`
  }))
}

/**
 * P08 (FAP #23): cấp id thật trước cho mọi op `add` cấp gốc mang id tạm (hoặc thiếu id) của lô, theo đúng thứ tự op.
 * Trước đây id tạm chỉ được thay ở op PHÍA SAU op add ⇒ "thêm chức năng mới + gắn vào UC có sẵn" mà model viết op gắn
 * trước bị `$new1` không trỏ tới phần tử. Chỉ chạy khi lô có id tạm; lô thay gốc (clone / migrate) giữ cách cũ.
 */
const preallocateIds = (spine: Spine, ops: readonly Op[], placeholders: Map<string, string>, retired: RetiredIds): Map<number, string> => {
  const out = new Map<number, string>()
  if (ops.some((op) => op.op === "clone" || op.op === "migrate")) return out
  if (!ops.some((op) => op.op === "add" && isRecord(op.value) && isPlaceholderId(op.value.id))) return out
  const reserved: Record<string, { id: string }[]> = {}
  ops.forEach((op, i) => {
    if (op.op !== "add" || !isRecord(op.value)) return
    let segments: ReturnType<typeof parsePath>
    try {
      segments = parsePath(op.path)
    } catch {
      return
    }
    if (segments.length !== 1 || segments[0].selector?.kind !== "append") return
    const collection = segments[0].key
    const current = op.value.id
    const missing = current === undefined || current === null || current === ""
    if (!missing && !isPlaceholderId(current)) return
    // cùng một id tạm cho hai phần tử là lỗi của model ⇒ để op engine báo như cũ
    if (isPlaceholderId(current) && placeholders.has(current)) return
    if (!allocatesIds(collection)) return
    const list = (spine as unknown as Record<string, unknown>)[collection]
    const view = { ...spine, [collection]: [...(Array.isArray(list) ? list : []), ...(reserved[collection] ?? [])] } as Spine
    const id = allocateId(view, collection, null, retired)
    if (id === null) return
    ;(reserved[collection] ??= []).push({ id })
    out.set(i, id)
    if (isPlaceholderId(current)) placeholders.set(current, id)
  })
  return out
}

export interface PlanOptions {
  /** Seq của change đầu tiên (repository.nextSeq). */
  startSeq: number
  now?: Date
  /** Mã đã từng bị xoá của dự án (FLF-474, `spine/change-log.ts` `retiredIds`) — coi như đã dùng khi cấp mã mới. */
  retired?: RetiredIds
}

const NO_RETIRED: RetiredIds = new Map()

/**
 * Áp lô lên bản sao của `spine` — hàm thuần, không đụng DB, không đổi `spine_version`.
 * Ném `TransactionRejectedError` nếu op sai hoặc vi phạm bất biến.
 */
export const planTransaction = (spine: Spine, txn: Transaction, options: PlanOptions): PlanResult & { txn: string } => {
  const txnId = txn.txn ?? randomUUID()
  const before = clone(spine)
  const retired = options.retired ?? NO_RETIRED
  const state: WorkState = { spine: clone(spine), removed: new RemovedIds(), ops: [], drafts: [], baseline: null, placeholders: new Map(), retired }

  // P08: id tạm cấp trước cho cả lô ⇒ op đứng TRƯỚC op add của `$new1` (vd gắn chức năng mới vào UC có sẵn) cũng được thay
  const preassigned = preallocateIds(state.spine, txn.ops, state.placeholders, retired)

  const run = (input: Op, index?: number) => {
    const id = index === undefined ? undefined : preassigned.get(index)
    const raw: Op = id !== undefined && isRecord(input.value) ? { ...input, value: { ...input.value, id } } : input
    // Id tạm đã cấp (ở op trước hoặc ở lượt cấp trước của lô) ⇒ thay bằng id thật trong path và value
    const op: Op =
      state.placeholders.size === 0
        ? raw
        : { ...raw, path: substitutePlaceholders(raw.path, state.placeholders), ...(raw.value === undefined ? {} : { value: substituteDeep(raw.value, state.placeholders) }) }
    const draftsBefore = state.drafts.length
    try {
      applyOp(state, op)
      // Op add được cấp id: lưu bản mang id thật (preview hiện đúng id, lô ghi lại tái lập được)
      const added = op.op === "add" && state.drafts.length > draftsBefore ? state.drafts[state.drafts.length - 1].value : undefined
      const allocated = isRecord(op.value) && isRecord(added) && added.id !== op.value.id
      state.ops.push(allocated ? { ...op, value: clone(added) } : op)
    } catch (err) {
      if (err instanceof PathError) {
        throw new TransactionRejectedError(OP_INVALID, [
          { rule: err.rule, path: err.path, message: err.message, ...(index === undefined ? {} : { op_index: index }) }
        ])
      }
      // BUG-04: phần tử sai hình (thiếu mảng…) làm code áp op ném TypeError ⇒ lỗi validate cho model sửa,
      // không phải 501.
      if (err instanceof TypeError) {
        throw new TransactionRejectedError(OP_INVALID, [
          { rule: "schema_invalid", path: op.path, message: `Op ${op.op} "${op.path}" sai hình dữ liệu: ${err.message}`, ...(index === undefined ? {} : { op_index: index }) }
        ])
      }
      throw err
    }
  }

  txn.ops.forEach((op, i) => run(op.reason === undefined && txn.reason !== undefined ? { ...op, reason: txn.reason } : op, i))

  // cascade tới điểm bất động
  const referrers = new Map<string, Referrer>()
  let invariantViolations: Violation[]
  try {
    for (let round = 0; ; round++) {
      if (round >= MAX_CASCADE_ROUNDS) throw new Error(`Cascade không hội tụ sau ${MAX_CASCADE_ROUNDS} vòng`)
      const plan = planCascade(state.spine, state.removed)
      for (const r of plan.referrers) referrers.set(r.path, r)
      if (plan.ops.length === 0) break
      for (const op of plan.ops) run(op)
    }
    for (const op of planFeatureRenumber(state.spine, state.removed)) run(op)
    for (const op of planScreenQueueAppend(state.spine, before)) run(op)
    // migrate nạp lại cả Spine (không phải một lần sửa Brief) ⇒ không đánh dấu S-1.1
    if (!txn.ops.some((op) => op.op === "migrate")) for (const op of planBriefReextract(state.spine, before, txn.step_id)) run(op)
    // FLF-509: bỏ giả định KPI do AI đề xuất ⇒ bỏ các KPI AI đề xuất
    for (const op of planRejectedKpiCleanup(state.spine, before)) run(op)
    invariantViolations = checkInvariants(state.spine, state.baseline ?? before)
  } catch (err) {
    // BUG-04 (lớp phòng thủ): dữ liệu sai hình lọt tới cascade/bất biến ⇒ schema báo lỗi cho model, không 501
    if (!(err instanceof TypeError)) throw err
    const schemaErrors = schemaViolations(state.spine)
    throw new TransactionRejectedError(OP_INVALID, schemaErrors.length > 0 ? schemaErrors : [{ rule: "schema_invalid", message: `Dữ liệu sai hình: ${err.message}` }])
  }
  if (invariantViolations.length > 0) {
    throw new TransactionRejectedError(INVARIANT_VIOLATION, invariantViolations, [...referrers.values()])
  }
  const schemaErrors = schemaViolations(state.spine)
  if (schemaErrors.length > 0) throw new TransactionRejectedError(OP_INVALID, schemaErrors)

  const at = (options.now ?? new Date()).toISOString()
  const changes: PlannedChange[] = state.drafts.map((draft, i) => ({
    ...draft,
    seq: options.startSeq + i,
    txn: txnId,
    at,
    by: txn.by,
    step_id: txn.step_id ?? null
  }))

  return { spine: state.spine, ops: state.ops, changes, txn: txnId }
}

// ─── revert (thuần) ──────────────────────────────────────────────

/**
 * Revert chỉ hợp lệ khi giá trị hiện tại đúng là giá trị change đó đã ghi. Khác ⇒ có thay đổi sau dải
 * revert đụng cùng chỗ; đặt lại `before` sẽ ghi đè im lặng thay đổi đó.
 */
const revertConflict = (change: Change, detail: string): PathError =>
  opError("revert_conflict", change.path, `"${change.path}" đã bị thay đổi sau đó (${detail}) - cần revert các thay đổi sau trước`)

/** Áp nghịch đảo một change lên `state`, ghi draft `op: "revert"`. */
const invertChange = (state: WorkState, change: Change): void => {
  const reason = `Revert seq ${change.seq}`

  if (change.path === ROOT_PATH) {
    const parsed = spineSchema.omit({ spine_version: true }).safeParse(change.before)
    if (!parsed.success) throw opError("schema_invalid", ROOT_PATH, `before của seq ${change.seq} không phải Spine hợp lệ`)
    const { spine_version: currentVersion, ...current } = state.spine
    // Change cũ có thể còn giữ form_factor dạng chuỗi — so sau khi chuẩn hoá
    if (!isDeepStrictEqual(current, normalizeLegacyAt(ROOT_PATH, change.value))) throw revertConflict(change, "nội dung Spine khác bản clone/migrate")
    state.spine = { ...clone(parsed.data), spine_version: currentVersion }
    state.baseline = clone(state.spine)
    state.drafts.push({ op: "revert", path: ROOT_PATH, before: current, value: clone(parsed.data), reason })
    return
  }

  // change đã xoá ⇒ chèn/khôi phục lại
  if (isAbsent(change.value)) {
    const arrayPath = change.value.index === undefined ? null : parentArrayPath(change.path)
    if (arrayPath !== null) {
      // Phần tử cùng khoá đã được thêm lại sau đó: chèn nữa sẽ trùng id
      if (tryResolve(state.spine, change.path)?.kind === "element") throw revertConflict(change, "phần tử cùng khoá đã tồn tại")
      const target = resolve(state.spine, arrayPath)
      if (target.kind !== "append") throw opError("path_not_resolved", change.path, `Không khôi phục được "${change.path}"`)
      const index = Math.min(change.value.index ?? target.parent.length, target.parent.length)
      const restored = normalizeLegacyAt(change.path, change.before)
      target.parent.splice(index, 0, clone(restored))
      state.drafts.push({ op: "revert", path: change.path, before: ABSENT, value: clone(restored), reason })
      return
    }
    const target = resolve(state.spine, change.path)
    if (target.kind !== "field") throw opError("path_not_resolved", change.path, `Không khôi phục được "${change.path}"`)
    if (target.exists) throw revertConflict(change, "field đã có giá trị")
    target.parent[target.key] = clone(change.before)
    state.drafts.push({ op: "revert", path: change.path, before: ABSENT, value: clone(change.before), reason })
    return
  }

  const target = resolve(state.spine, change.path)
  // Change cũ ghi project.form_factor / project còn giữ chuỗi ⇒ so và khôi phục theo dạng mảng
  const changeValue = isAbsent(change.value) ? change.value : normalizeLegacyAt(change.path, change.value)
  const changeBefore = isAbsent(change.before) ? change.before : normalizeLegacyAt(change.path, change.before)

  // change đã tạo mới ⇒ xoá đi
  if (isAbsent(change.before)) {
    if (target.kind === "element") {
      if (!isDeepStrictEqual(target.value, changeValue)) throw revertConflict(change, "phần tử đã bị sửa")
      const [element] = target.parent.splice(target.key, 1)
      state.drafts.push({ op: "revert", path: target.canonical, before: element, value: { ...ABSENT, index: target.key }, reason })
      return
    }
    if (target.kind === "field" && target.exists) {
      if (!isDeepStrictEqual(target.value, changeValue)) throw revertConflict(change, "giá trị đã bị sửa")
      const before = clone(target.value)
      delete target.parent[target.key]
      state.drafts.push({ op: "revert", path: target.canonical, before, value: ABSENT, reason })
      return
    }
    throw opError("path_not_resolved", change.path, `Không revert được "${change.path}"`)
  }

  // change đã thay giá trị ⇒ đặt lại before
  if (target.kind === "append") throw opError("path_not_resolved", change.path, `Không revert được "${change.path}"`)
  const current = target.exists ? clone(target.value) : ABSENT
  if (!isDeepStrictEqual(current, changeValue)) throw revertConflict(change, "giá trị đã bị sửa")
  if (target.kind === "field") target.parent[target.key] = clone(changeBefore)
  else target.parent[target.key] = clone(changeBefore)
  state.drafts.push({ op: "revert", path: target.canonical, before: current, value: clone(changeBefore), reason })
}

export interface RevertOptions {
  by: string
  startSeq: number
  txn?: string
  step_id?: string | null
  now?: Date
}

/** Revert thuần: áp nghịch đảo `changes` theo thứ tự seq giảm dần, kiểm bất biến cuối lô. */
export const planRevert = (spine: Spine, changes: Change[], options: RevertOptions): PlanResult & { txn: string } => {
  const before = clone(spine)
  const state: WorkState = { spine: clone(spine), removed: new RemovedIds(), ops: [], drafts: [], baseline: null, placeholders: new Map(), retired: NO_RETIRED }
  const ordered = [...changes].sort((a, b) => b.seq - a.seq)

  for (const change of ordered) {
    try {
      invertChange(state, change)
    } catch (err) {
      if (!(err instanceof PathError)) throw err
      throw new TransactionRejectedError(OP_INVALID, [{ rule: err.rule, path: err.path, message: `seq ${change.seq}: ${err.message}` }])
    }
  }

  // Màn khôi phục lại (undo xoá màn trong S-5) không phải "màn mới thêm" của bất biến 8
  const restoredScreenIds = new Set<string>()
  for (const draft of state.drafts) {
    const id = /^screens\[id=([^\]]+)\]$/.exec(draft.path)?.[1]
    if (id !== undefined && isAbsent(draft.before) && !isAbsent(draft.value)) restoredScreenIds.add(id)
  }

  const violations = [
    ...checkInvariants(state.spine, state.baseline ?? before, { restoredScreenIds }),
    ...schemaViolations(state.spine)
  ]
  if (violations.length > 0) {
    const code = violations.every((v) => v.rule === "schema_invalid" || !v.rule.startsWith("invariant_")) ? OP_INVALID : INVARIANT_VIOLATION
    throw new TransactionRejectedError(code, violations)
  }

  const txnId = options.txn ?? randomUUID()
  const at = (options.now ?? new Date()).toISOString()
  const planned: PlannedChange[] = state.drafts.map((draft, i) => ({
    ...draft,
    seq: options.startSeq + i,
    txn: txnId,
    at,
    by: options.by,
    step_id: options.step_id ?? null
  }))
  return { spine: state.spine, ops: [], changes: planned, txn: txnId }
}

// ─── API có DB ───────────────────────────────────────────────────

const assertVersion = (record: SpineRecord, baseVersion?: number): void => {
  if (baseVersion !== undefined && record.spine_version !== baseVersion) {
    throw new ApiError(
      409,
      "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.",
      repository.SPINE_VERSION_CONFLICT
    )
  }
}

const loadForWrite = async (projectId: string, baseVersion?: number): Promise<SpineRecord> => {
  const record = await repository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", repository.SPINE_NOT_FOUND)
  assertVersion(record, baseVersion)
  return record
}

const parseTransaction = (txn: Transaction): Transaction => {
  const parsed = transactionSchema.safeParse(txn)
  if (!parsed.success) {
    throw new TransactionRejectedError(OP_INVALID, [{ rule: "path_invalid", message: `Transaction không hợp lệ: ${z.prettifyError(parsed.error)}` }])
  }
  return parsed.data
}

/**
 * FLF-474: lô có op `add` cấp id vào collection do allocator quản lý thì mới cần tải tập mã đã xoá (tốn một
 * truy vấn lịch sử `changes`, có cache tăng dần) — lô chỉ `set`/`remove` hoặc `add` có id tường minh (vd revert)
 * không cần.
 */
const needsRetired = (ops: readonly Op[]): boolean =>
  ops.some((op) => {
    if (op.op !== "add") return false
    let segments: ReturnType<typeof parsePath>
    try {
      segments = parsePath(op.path)
    } catch {
      return false
    }
    const last = segments[segments.length - 1]
    return last.selector?.kind === "append" && allocatesIds(last.key)
  })

/** Áp một transaction và ghi DB. Xem mô tả đầu file. */
export const applyTransaction = async (projectId: string, txn: Transaction): Promise<ApplyResult> => {
  const input = parseTransaction(txn)
  const record = await loadForWrite(projectId, input.base_version)
  const startSeq = await repository.nextSeq(projectId)
  const retired = needsRetired(input.ops) ? await retiredIds(projectId) : undefined
  const plan = planTransaction(stripRecord(record), input, { startSeq, retired })

  // Mọi op trùng giá trị hiện tại: không ghi, không tăng version (tránh làm waiver hết hạn / section stale giả)
  if (plan.changes.length === 0) return { spine: record, changes: [], txn: null, spine_version: record.spine_version }

  const saved = await repository.applyAndSave(projectId, {
    spine: { ...plan.spine, projectId },
    baseVersion: input.base_version,
    changes: plan.changes
  })
  // Báo tab khác đang mở dự án (SSE); không await, lỗi không ảnh hưởng lệnh ghi
  notifySpineWritten(projectId, saved.spine, saved.changes)
  return { spine: saved.spine, changes: saved.changes, txn: plan.txn, spine_version: saved.spine.spine_version }
}

/**
 * Như `applyTransaction` nhưng không ghi. Vi phạm trả trong kết quả (`ok=false`), không ném.
 * Project cũ chưa có Spine: preview trên Spine rỗng (`init`) — preview không được tạo Spine.
 */
export const previewTransaction = async (
  projectId: string,
  txn: Transaction,
  init: repository.SpineInit = {}
): Promise<PreviewResult> => {
  const input = parseTransaction(txn)
  const record: SpineRecord = (await repository.get(projectId)) ?? { projectId, ...repository.createEmptySpine(init) }
  assertVersion(record, input.base_version)
  const txnId = input.txn ?? randomUUID()

  try {
    const retired = needsRetired(input.ops) ? await retiredIds(projectId) : undefined
    const plan = planTransaction(stripRecord(record), { ...input, txn: txnId }, { startSeq: 1, retired })
    return {
      ok: true,
      txn: txnId,
      base_version: input.base_version,
      ops: plan.ops,
      changes: plan.changes.map(({ op, path, before, value, reason }) => ({ op, path, before, value, reason })),
      violations: [],
      referrers: []
    }
  } catch (err) {
    if (!(err instanceof TransactionRejectedError)) throw err
    return { ok: false, txn: txnId, base_version: input.base_version, ops: [], changes: [], violations: err.violations, referrers: err.referrers }
  }
}

export interface RevertRangeOptions {
  by: string
  /** Nếu có: kiểm khoá lạc quan như transaction thường. */
  base_version?: number
  step_id?: string | null
  /** Id lô của lần revert (mặc định UUID) — đường ghi riêng của đổi mẫu đặt tiền tố để nhận ra Change của nó. */
  txn?: string
}

/**
 * Revert dải `changes[first_seq..last_seq]` bằng `before`, theo thứ tự ngược, trong MỘT txn mới
 * (`op: "revert"`). Dùng cho resume/regenerate (T13) và undo (T17).
 */
export const revertRange = async (
  projectId: string,
  firstSeq: number,
  lastSeq: number,
  options: RevertRangeOptions
): Promise<ApplyResult> => {
  if (!Number.isInteger(firstSeq) || !Number.isInteger(lastSeq) || firstSeq < 1 || lastSeq < firstSeq) {
    throw new ApiError(422, "Không hoàn tác được vì lịch sử thay đổi không hợp lệ.", CHANGE_RANGE_INVALID, { first_seq: firstSeq, last_seq: lastSeq })
  }
  const record = await loadForWrite(projectId, options.base_version)
  const changes = await repository.listChanges(projectId, { fromSeq: firstSeq, toSeq: lastSeq })
  if (changes.length !== lastSeq - firstSeq + 1) {
    throw new ApiError(422, "Không hoàn tác được vì lịch sử thay đổi không đầy đủ.", CHANGE_RANGE_INVALID, { first_seq: firstSeq, last_seq: lastSeq })
  }

  return saveRevert(projectId, record, changes, options)
}

/**
 * Revert đúng các change được chỉ ra (không cần liền dải seq), theo thứ tự ngược, trong MỘT txn mới. Bên gọi
 * chịu trách nhiệm chọn tập change; change nào đã bị ghi đè sau đó vẫn bị từ chối (`revert_conflict`).
 */
export const revertChanges = async (projectId: string, changes: Change[], options: RevertRangeOptions): Promise<ApplyResult> => {
  const record = await loadForWrite(projectId, options.base_version)
  return saveRevert(projectId, record, changes, options)
}

const saveRevert = async (projectId: string, record: SpineRecord, changes: Change[], options: RevertRangeOptions): Promise<ApplyResult> => {
  const startSeq = await repository.nextSeq(projectId)
  const plan = planRevert(stripRecord(record), changes, { by: options.by, startSeq, step_id: options.step_id ?? null, ...(options.txn ? { txn: options.txn } : {}) })
  const saved = await repository.applyAndSave(projectId, {
    spine: { ...plan.spine, projectId },
    baseVersion: record.spine_version,
    changes: plan.changes
  })
  notifySpineWritten(projectId, saved.spine, saved.changes)
  return { spine: saved.spine, changes: saved.changes, txn: plan.txn, spine_version: saved.spine.spine_version }
}
