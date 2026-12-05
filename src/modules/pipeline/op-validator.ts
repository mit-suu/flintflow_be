/**
 * op-validator.ts
 * ─────────────────────────────────────────────────────────────────
 * Kiểm lô op do model phát TRƯỚC khi đưa cho op engine ghi (Phases §4.1 "Op sai schema / path không
 * phân giải"): hình op (zod), path được phép ghi của step, rồi chạy thử `planTransaction` (T08) trên
 * Spine hiện tại — path resolve, schema field, cascade, 8 bất biến. Không ghi DB.
 *
 * FLF-177 fix-plan:
 * - `sanitizeModelOps` (BUG-03, BUG-29): field chỉ user/code được quyết — `screens[].detail_status`
 *   (để trống màn là quyết định của user, không phải của model), `assumptions[].status/confirmed_at`
 *   (xác nhận giả định là lời của user ở gate) — bị chuẩn hoá hoặc từ chối.
 * - Luật phạm vi `op_out_of_scope` (BUG-02): `set`/`remove` nhắm phần tử có id mà step KHÔNG được thấy
 *   trong projection ⇒ từ chối. Model tự đánh id kế tiếp rồi `set` đè lên function của màn khác là lỗi dữ
 *   liệu nghiêm trọng nhất lượt test — phần tử mới phải `add` không id (server cấp, WP-2).
 * - Lỗi ngoài dự kiến khi chạy thử (TypeError…) thành lỗi validate để model sửa (BUG-04), không 501.
 * - Lô đụng `entities`: ERD kết quả phải liên thông, mọi quan hệ có động từ, không cặp trỏ lẫn nhau
 *   (`erdShapeErrors`) — sai thì model sinh lại, không ghi rồi mới cắm cờ.
 */

import { z } from "zod"
import { planTransaction, TransactionRejectedError } from "../spine/op-engine.js"
import { userOpSchema, type Op } from "../spine/op.types.js"
import { parsePath, PathError, tryResolve } from "../spine/path-resolver.js"
import { isPlaceholderId, type RetiredIds } from "../spine/id-allocator.js"
import type { Spine } from "../spine/spine.types.js"
import { CONTROL_LIFELINE, SYSTEM_LIFELINE } from "../spine/spine.schema.js"
import { entitiesOfFeature } from "../spine/entity-features.js"
import { restatesAssumption } from "./text-overlap.js"
import { normalizeFormFactorAt } from "../spine/form-factor.js"
import { USE_CASE_NAME_FIX, emptyProtectedArraysOf, orphanEntities, sharedAccessGroups, sharedAccessMessage, useCaseNameIssues, type SharedAccessGroup } from "../spine/deterministic-check.js"
import { stampAddendum } from "../spine/addendum-stamp.js"
import { RECOMMENDED_SUFFIX, questionOverlap } from "./decisions.service.js"
import { negated } from "./text-overlap.js"
import {
  BRIEF_EXTRACTION_STEP,
  BRIEF_PROJECT_WRITE_MESSAGE,
  briefCoreEntries,
  hasBriefCore,
  isBriefCoreTopic,
  isBriefPhase,
  normalizeBriefTopic,
  writesProjectVisionOrGoals
} from "../spine/brief-core.js"

export interface ValidationError {
  /** `op_schema` · `path_not_writable` · `op_out_of_scope` · `op_not_allowed` · hoặc `rule` của op engine. */
  rule: string
  message: string
  path?: string
  op_index?: number
}

export interface ValidateOptions {
  /** Path gốc step được ghi (`actors`, `project.release_scope`). Không truyền ⇒ không giới hạn. */
  writable?: readonly string[]
  stepId?: string | null
  /**
   * Id model được thấy theo collection (từ projection của step — `visibleIdsOf`). Collection không có
   * trong map ⇒ không giới hạn (step không đọc collection đó thì path cũng chẳng phân giải được).
   */
  visibleIds?: ReadonlyMap<string, ReadonlySet<string>>
  /**
   * Path thật của các giả định cổng vừa nói (FLF-232): revision được ghi đúng các path này (và bên dưới) dù nằm ngoài
   * `writable` / projection của step — user sửa điều AI tạm hiểu thì sửa ở chỗ nó nằm, không phải ở bước của nó.
   */
  extraPaths?: readonly string[]
  /**
   * Mã đã từng bị xoá của dự án (`spine/change-log.ts` `retiredIds`). Lượt ghi thật (`applyTransaction`) né các mã này khi
   * cấp mã mới; chạy thử phải né y hệt, không thì lô "thêm không id + thêm id tự đặt" qua kiểm rồi chết `duplicate_id` lúc ghi.
   */
  retired?: RetiredIds
}

/** `op.path` đúng bằng hoặc nằm dưới một path trong `extraPaths` (đã chuẩn hoá selector). */
const isExtraPath = (path: string, extraPaths: readonly string[] | undefined): boolean =>
  (extraPaths ?? []).some((raw) => {
    const extra = String(normalizeSelectorPath(raw)).trim()
    return extra !== "" && !extra.endsWith("[]") && (path === extra || path.startsWith(`${extra}.`) || path.startsWith(`${extra}[`))
  })

/** `actors[id=A01].name` thuộc `actors`; `project.release_scope.in` thuộc `project.release_scope` hoặc `project`. */
export const isWritablePath = (path: string, writable: readonly string[]): boolean =>
  writable.some((w) => path === w || path.startsWith(`${w}.`) || path.startsWith(`${w}[`))

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * Id mà model thấy trong projection, theo collection gốc. Selector `functions[screen_id=@loop]:id,name` ⇒
 * collection `functions`; hai selector cùng collection thì gộp. Selector không lấy `id` (vd `actors:name`)
 * không đóng góp — model không thấy id thì không được sửa theo id.
 */
export const visibleIdsOf = (projection: Record<string, unknown>): Map<string, Set<string>> => {
  const out = new Map<string, Set<string>>()
  for (const [selector, value] of Object.entries(projection)) {
    const collection = /^[a-z_]+/.exec(selector)?.[0]
    if (!collection || selector.slice(collection.length).startsWith(".") || !Array.isArray(value)) continue
    const ids = out.get(collection) ?? new Set<string>()
    for (const el of value) if (isRecord(el) && typeof el.id === "string") ids.add(el.id)
    out.set(collection, ids)
  }
  return out
}

/** `functions[id=FN005].name` → `{ collection: "functions", id: "FN005" }`; path khác ⇒ null. */
const targetOf = (path: string): { collection: string; id: string } | null => {
  try {
    const [first] = parsePath(path)
    if (first.selector?.kind !== "match") return null
    const id = first.selector.pairs.find(([k]) => k === "id")?.[1]
    return id === undefined ? null : { collection: first.key, id }
  } catch (err) {
    if (err instanceof PathError) return null
    throw err
  }
}

/** Id do chính lô này thêm (id tường minh hoặc id tạm) — `set` ngay sau `add` là hợp lệ. */
const idsAddedIn = (ops: readonly Op[]): Set<string> => {
  const out = new Set<string>()
  for (const op of ops) {
    if (op.op === "add" && isRecord(op.value) && typeof op.value.id === "string") out.add(op.value.id)
  }
  return out
}

/** Phần tử có tồn tại trong Spine không — id không tồn tại để engine báo `path_not_resolved` như cũ. */
const existsIn = (spine: Spine, collection: string, id: string): boolean => {
  const list = (spine as unknown as Record<string, unknown>)[collection]
  return Array.isArray(list) && list.some((el) => isRecord(el) && el.id === id)
}

const scopeErrors = (
  spine: Spine,
  ops: readonly Op[],
  visibleIds: ReadonlyMap<string, ReadonlySet<string>>,
  stepId: string | null | undefined,
  extraPaths?: readonly string[]
): ValidationError[] => {
  const added = idsAddedIn(ops)
  const errors: ValidationError[] = []
  ops.forEach((op, index) => {
    if (op.op !== "set" && op.op !== "remove") return
    if (isExtraPath(op.path, extraPaths)) return
    const target = targetOf(op.path)
    if (!target || isPlaceholderId(target.id) || added.has(target.id)) return
    const visible = visibleIds.get(target.collection)
    if (!visible || visible.has(target.id) || !existsIn(spine, target.collection, target.id)) return
    errors.push({
      rule: "op_out_of_scope",
      op_index: index,
      path: op.path,
      message:
        `Step ${stepId ?? ""} không thấy ${target.collection}[id=${target.id}] trong projection - không được sửa/xoá phần tử ngoài phạm vi. ` +
        `Muốn thêm phần tử MỚI thì dùng op add vào "${target.collection}[]" và bỏ trống "id" (server cấp id).`
    })
  })
  return errors
}

/**
 * S-1.1 được ghi `addendum` chỉ để sửa nghĩa của tầm nhìn/mục tiêu: `set`/`remove` phải nhắm entry lõi hiện có,
 * `add` phải mang `topic` lõi. Entry khác của addendum thuộc về Brief (B-*) và B-2.2.
 */
const briefCoreScopeErrors = (spine: Spine, ops: readonly Op[]): ValidationError[] => {
  const added = idsAddedIn(ops)
  const errors: ValidationError[] = []
  ops.forEach((op, index) => {
    if (op.path !== "addendum" && op.path !== "addendum[]" && !op.path.startsWith("addendum[")) return
    let ok = false
    if (op.op === "add") ok = isRecord(op.value) && isBriefCoreTopic(op.value.topic)
    else {
      const target = targetOf(op.path)
      const entry = target ? spine.addendum.find((a) => a.id === target.id) : undefined
      ok = target !== null && (added.has(target.id) || (entry !== undefined && isBriefCoreTopic(entry.topic)))
    }
    if (ok) return
    errors.push({
      rule: "op_out_of_scope",
      op_index: index,
      path: op.path,
      message: `Step ${BRIEF_EXTRACTION_STEP} chỉ được sửa entry addendum topic vision/goals (add phải mang topic vision hoặc goals) - entry khác thuộc về Brief.`
    })
  })
  return errors
}

const setsProjectField = (ops: readonly Op[], field: "vision" | "goals"): Op | undefined =>
  ops.find(
    (op) =>
      op.op === "set" &&
      (op.path.replace(/\s+/g, "") === `project.${field}` || (op.path === "project" && isRecord(op.value) && field in op.value))
  )

const projectFieldValue = (op: Op | undefined, field: "vision" | "goals"): unknown =>
  op === undefined ? undefined : op.path === "project" && isRecord(op.value) ? op.value[field] : op.value

/**
 * S-1.1 phải dựng lại `project.vision` + `project.goals[]` (tiếng Anh) từ addendum lõi mỗi lần soạn (`draft`/`regenerate`),
 * và cả khi revision đổi addendum. Dự án không có addendum lõi (cũ, import) giữ hành vi cũ ⇒ không kiểm.
 * Đếm mục tiêu theo addendum SAU lô, để lô revision thêm/bỏ entry `goals` được so đúng.
 */
export const briefExtractionErrors = (spine: Spine, ops: readonly Op[], stepId: string | null | undefined, callKind: string): ValidationError[] => {
  if (stepId !== BRIEF_EXTRACTION_STEP) return []
  const touchesAddendum = ops.some((op) => op.path === "addendum" || op.path.startsWith("addendum["))
  const required = callKind === "draft" || callKind === "regenerate" || (callKind === "revision" && touchesAddendum)
  const goalsOp = setsProjectField(ops, "goals")
  // Lô nào đặt project.goals cũng phải khớp 1:1 với entry goals (kể cả revision không đụng addendum)
  if (!required && goalsOp === undefined) return []

  let after = spine
  if (ops.length > 0) {
    try {
      after = planTransaction(spine, { base_version: spine.spine_version, ops: [...ops], by: "op-validator", step_id: stepId }, { startSeq: 1 }).spine
    } catch (err) {
      // Lô hỏng do lý do khác: validateOps đã báo; ở đây so với addendum hiện tại
      if (!(err instanceof TransactionRejectedError) && !(err instanceof TypeError) && !(err instanceof RangeError)) throw err
    }
  }
  if (!hasBriefCore(after)) return []

  const core = briefCoreEntries(after)
  const errors: ValidationError[] = []
  const vision = projectFieldValue(setsProjectField(ops, "vision"), "vision")
  // Chỉ đòi field mà addendum có nguồn: không có entry vision/goals thì không ép model bịa
  if (required && core.vision !== null && (typeof vision !== "string" || vision.trim() === "")) {
    errors.push({
      rule: "brief_extraction_incomplete",
      path: "project.vision",
      message: "Step S-1.1 phải có op set project.vision (một câu tiếng Anh, từ content_en của entry addendum topic vision)."
    })
  }
  const goals = projectFieldValue(goalsOp, "goals")
  if (!Array.isArray(goals)) {
    if (required && core.goals.length > 0) {
      errors.push({
        rule: "brief_extraction_incomplete",
        path: "project.goals",
        message: `Step S-1.1 phải có op set project.goals (mảng ${core.goals.length} mục tiêu tiếng Anh, 1:1 theo thứ tự các entry addendum topic goals, từ content_en).`
      })
    }
  } else if (goals.length !== core.goals.length) {
    errors.push({
      rule: "brief_extraction_incomplete",
      path: "project.goals",
      message: `project.goals có ${goals.length} mục nhưng addendum có ${core.goals.length} entry topic goals - phải 1:1, không gộp, không bịa thêm.`
    })
  }
  errors.push(...goalKpiErrors(after))
  return errors
}

/** FLF-509: số KPI tối đa của một mục tiêu (BF nguyên tắc 10: 1–2 KPI đo được cho mỗi mục tiêu). */
export const MAX_KPIS_PER_GOAL = 2

/**
 * FLF-509: sau lô của S-1.1, mỗi `project.goal_kpis[].goal` phải đúng chữ một mục tiêu đang có (đổi chữ mục tiêu mà không
 * dựng lại KPI ⇒ KPI mồ côi, không in được dưới mục tiêu nào) và mỗi mục tiêu không quá `MAX_KPIS_PER_GOAL` KPI.
 */
export const goalKpiErrors = (spine: Spine): ValidationError[] => {
  const kpis = spine.project.goal_kpis ?? []
  const goals = new Set(spine.project.goals)
  const errors: ValidationError[] = []
  const perGoal = new Map<string, number>()
  kpis.forEach((k, i) => {
    if (!goals.has(k.goal)) {
      errors.push({
        rule: "goal_kpi_orphan",
        path: `project.goal_kpis[${i}]`,
        message: `KPI "${k.statement}" trỏ tới mục tiêu "${k.goal}" không có trong project.goals - set lại project.goal_kpis cùng lô, goal đúng chữ một mục tiêu.`
      })
      return
    }
    perGoal.set(k.goal, (perGoal.get(k.goal) ?? 0) + 1)
  })
  for (const [goal, n] of perGoal) {
    if (n > MAX_KPIS_PER_GOAL) {
      errors.push({ rule: "goal_kpi_too_many", path: "project.goal_kpis", message: `Mục tiêu "${goal}" có ${n} KPI - tối đa ${MAX_KPIS_PER_GOAL}, giữ những KPI đo trực tiếp nhất.` })
    }
  }
  return errors
}

// ─── field chỉ user/code quyết (BUG-03, BUG-29) ──────────────────

/**
 * Step rà giả định với user (B-2.1 Assumption Sweep, B-2.3, S-1.3): model ghi `status` theo đúng câu trả lời
 * user vừa đưa trong lượt Elicit. Step khác không được đổi `status` của giả định.
 */
export const ASSUMPTION_SWEEP_STEPS: ReadonlySet<string> = new Set(["B-2.1", "B-2.3", "S-1.3"])

/**
 * Trong các step rà giả định này, `status` chỉ đổi được khi user đã quyết trong CHÍNH lượt này (`SanitizeOptions.userDecided`: câu trả lời
 * trên thẻ hoặc tin chat của step, hoặc lời sửa ở cổng). Không có thì model tự "xác nhận" kèm lý do bịa (gặp thật ở B-2.1) — giữ nguyên status.
 */
export const USER_DECISION_SWEEP_STEPS: ReadonlySet<string> = new Set(["B-2.1"])

/**
 * Selector thiếu tên khoá: `addendum[AD8]`, `functions[FN010]`. Model hay viết kiểu này trong GIÁ TRỊ
 * `assumptions[].path` (không phải path của op), và lô chết vì `dead_reference` sau 3 lượt thử — đúng lỗi
 * làm B-1.2 dừng ở lượt chạy thật 2026-09-23. Chuẩn hoá thành `addendum[id=AD8]` thay vì bắt model đoán lại.
 */
const SHORTHAND_SELECTOR = /^([a-z_]+)\[([^\]=,]+)\]((?:\.[A-Za-z_][A-Za-z0-9_]*)*)$/

export const normalizeSelectorPath = (path: unknown): unknown => {
  if (typeof path !== "string") return path
  const match = SHORTHAND_SELECTOR.exec(path.trim())
  return match ? `${match[1]}[id=${match[2]}]${match[3]}` : path
}

const SCREEN_STATUS_PATH = /^screens\[[^\]]+\]\.detail_status$/
const ASSUMPTION_FIELD_PATH = /^assumptions\[id=([^\]]+)\]\.(confirmed_at|status)$/
const ASSUMPTION_PATH = /^assumptions\[id=([^\]]+)\]$/

/** Tập giá trị của hai trường phân loại dự án — S-4/S-6/S-7 đọc đúng giá trị, chuỗi ghép "web_app,mobile_app" làm hỏng. */
export const PROJECT_ENUM_VALUES: Readonly<Record<"form_factor" | "stakes", readonly string[]>> = {
  form_factor: ["web_app", "mobile_app", "desktop_app", "api_service", "cli", "embedded"],
  stakes: ["internal", "production", "regulated"]
}

/**
 * Câu trả lời đã chốt của thẻ tuân thủ có nêu vế pháp luật hay không — phần **tất định** của `project.stakes`.
 *
 * Nó ở trong code chứ không trong prompt vì nó không có gì để cân nhắc: user bấm vế pháp luật thì giá trị là
 * `regulated`, hết. Phần phán đoán (`internal` vs `production` khi user bấm vế còn lại) vẫn thuộc prompt — đó
 * là suy ra đối tượng dùng từ ý tưởng, không phải ánh xạ.
 *
 * Đọc **câu trả lời user đã bấm** (đã nằm trong sổ quyết định), không đọc nhãn model phát: nhãn sinh ở
 * `temperature: 0.5` nên có thể lệch chữ giữa hai lượt, còn câu trả lời đã chốt thì không.
 *
 * Phiên tiếng Anh (FLF-260) có thẻ "Internal rules only" / "Internal rules and the law": vế pháp luật là "law", "legal",
 * "legislation". Cố ý KHÔNG nhận "regulation" — "internal regulations only" là vế nội bộ.
 */
export const regulatedFromStakesAnswer = (answer: string): boolean => {
  const text = answer.replace(RECOMMENDED_SUFFIX, "").trim().toLowerCase()
  return /\bph[áa]p lu[ậa]t\b/.test(text) || (EN_LEGAL.test(text) && !NEGATED_EN_LEGAL.test(text))
}

const EN_LEGAL = /\blaws?\b|\blegal\b|\blegislation\b/
/** Chữ phủ định đứng trước chữ pháp luật trong cùng vế câu: "no legal requirements", "not bound by law", "chưa cần qua legal". */
const NEGATED_EN_LEGAL = /(?:^|[^\p{L}])(?:no|not|without|never|không|chưa|ko)(?!\p{L})[^,.;:()]*?\b(?:laws?|legal|legislation)\b/u

/**
 * Giá trị `project.stakes` mà op muốn ghi, khi nó **chống** điều user đã chốt ở thẻ tuân thủ; `null` ⇒ không chống.
 *
 * Chặn **một chiều**: user bấm vế pháp luật mà op ghi khác `regulated` ⇒ chặn. Chiều ngược lại không chặn — user
 * bấm vế nội bộ thì `internal` lẫn `production` đều hợp lệ, đó là phần phán đoán và luật fail-safe của content
 * skill lo. Chặn cả hai chiều là chặn nhầm đúng phần prompt được quyền quyết.
 */
const stakesContradictsUserChoice = (spine: Spine, path: string, value: unknown): string | null => {
  const written = path === "project.stakes" ? value : path === "project" && isRecord(value) ? value.stakes : undefined
  if (typeof written !== "string" || written === "regulated") return null
  const settled = spine.decisions.filter((d) => d.topic_key === "stakes" && d.superseded_by === null)
  return settled.some((d) => regulatedFromStakesAnswer(d.answer)) ? written : null
}

/** Câu giả định đã chuẩn hoá để so trùng: chữ thường, gộp khoảng trắng, bỏ dấu câu cuối. */
const assumptionKey = (text: unknown): string =>
  typeof text === "string" ? text.toLowerCase().replace(/\s+/g, " ").replace(/[\s.,;:!]+$/u, "").trim() : ""

/** Giá trị `form_factor`/`stakes` ngoài tập hợp lệ trong một op `set` (path trường hoặc cả `project`); không có ⇒ null. */
const invalidProjectEnum = (path: string, value: unknown): keyof typeof PROJECT_ENUM_VALUES | null => {
  const field = /^project\.(form_factor|stakes)$/.exec(path)?.[1] as keyof typeof PROJECT_ENUM_VALUES | undefined
  const values: Record<string, unknown> | null = field ? { [field]: value } : path === "project" && isRecord(value) ? value : null
  if (!values) return null
  const keys = Object.keys(PROJECT_ENUM_VALUES) as (keyof typeof PROJECT_ENUM_VALUES)[]
  // form_factor là mảng nền tảng (FLF-237): kiểm từng phần tử; stakes vẫn là một giá trị
  const items = (key: keyof typeof PROJECT_ENUM_VALUES, v: unknown): unknown[] => (key === "form_factor" && Array.isArray(v) ? v : [v])
  return keys.find((key) => key in values && values[key] !== null && items(key, values[key]).some((v) => !PROJECT_ENUM_VALUES[key].includes(String(v)))) ?? null
}

/**
 * Op `set project.form_factor` / `set project` với `form_factor` đã chuẩn hoá thành mảng (chuỗi đơn của prompt cũ / Mode 1
 * ⇒ mảng một phần tử, `null` ⇒ `[]`, bỏ trùng) — để kiểm từng phần tử; op-engine chuẩn hoá lại cho mọi đường ghi.
 */
const withFormFactorArray = (op: { op: string; path: string; value?: unknown }): typeof op => {
  if (op.op !== "set" || (op.path !== "project.form_factor" && op.path !== "project")) return op
  const value = normalizeFormFactorAt(op.path, op.value)
  return value === op.value ? op : { ...op, value }
}

export interface SanitizeResult {
  ops: unknown[]
  errors: ValidationError[]
}

export interface SanitizeOptions {
  /**
   * Lượt `revision` ở cổng duyệt (FLF-232): lời sửa của user là lời xác nhận/bác bỏ giả định mà cổng vừa nói, nên model được
   * đổi `status` (server vẫn đặt `confirmed_at`) — nhưng CHỈ của các giả định trong `statusAssumptionIds`. Kèm luật
   * `assumption_path_mismatch` cho mọi giả định bị viết lại câu.
   */
  revision?: boolean
  /**
   * Giả định mà tin cổng ĐÃ NÓI RA (`new_assumptions` của gate_ready / phase_gate): revision chỉ đổi `status` của các id này.
   *
   * Hẹp hơn quyền SỬA giả định có chủ ý (FLF-242): sửa thì được cả tập giả định còn mở của cổng, vì lời sửa của user có thể
   * chạm điều cổng không kịp nói. Đổi `status` thì không — điều cổng chưa nói là điều user chưa đọc, nên lời sửa của họ
   * không phải lời quyết về nó.
   */
  statusAssumptionIds?: ReadonlySet<string>
  /** User đã trả lời / nhắn chat trong lượt của step này — điều kiện để step trong `USER_DECISION_SWEEP_STEPS` được đổi status. */
  userDecided?: boolean
}

/** Path A và B chỉ cùng một chỗ trong Spine: bằng nhau, cái này là tổ tiên/hậu duệ của cái kia, hoặc `x[]` với `x[...]`. */
const pathsRelated = (a: string, b: string): boolean => {
  const norm = (p: string): string => String(normalizeSelectorPath(p)).trim()
  const [x, y] = [norm(a), norm(b)]
  if (x === y || x.startsWith(`${y}.`) || x.startsWith(`${y}[`) || y.startsWith(`${x}.`) || y.startsWith(`${x}[`)) return true
  const collection = (p: string): string => /^[a-z_]+/.exec(p)?.[0] ?? p
  return (x.endsWith("[]") || y.endsWith("[]")) && collection(x) === collection(y)
}

/** Câu mới khác câu hiện có. Giả định cũ chưa có `statement_vi` mà model điền thêm bản VI thì không tính là viết lại. */
const restatedText = (next: unknown, current: string | null | undefined): boolean =>
  typeof next === "string" && assumptionKey(current) !== "" && assumptionKey(next) !== assumptionKey(current)

const ASSUMPTION_STATEMENT_PATH = /^assumptions\[id=([^\]]+)\]\.(statement|statement_vi)$/

/**
 * Ở Brief, tầm nhìn/mục tiêu sống trong addendum lõi: giả định cũ có path `project.vision|goals` được coi là đã ghi trường thật
 * khi lô `set` `content` / `content_en` (hoặc cả entry) của một entry addendum cùng topic.
 */
const wroteBriefCoreEntry = (spine: Spine, parsed: readonly { op: Op }[], assumptionPath: string): boolean => {
  const topic = /^project\.(vision|goals)(?:$|[.[])/.exec(assumptionPath.replace(/\s+/g, ""))?.[1]
  if (!topic) return false
  return parsed.some(({ op }) => {
    if (op.op !== "set") return false
    const match = /^addendum\[id=([^\]]+)\](?:\.(?:content|content_en))?$/.exec(op.path)
    const entry = match ? spine.addendum.find((a) => a.id === match[1]) : undefined
    return entry !== undefined && entry.topic.trim().toLowerCase() === topic
  })
}

/**
 * Revision đổi câu của một giả định và xác nhận nó ⇒ lô PHẢI ghi luôn trường thật mà giả định nói về (`assumptions[id].path`).
 * Đổi câu mà không đổi trường thật là để Spine nói một đằng, giả định nói một nẻo; `set` sai path (vd sửa `project.stakes`
 * khi giả định nói về `project.form_factor`) không khớp cũng bị chặn ở đây.
 */
const assumptionPathErrors = (spine: Spine, ops: readonly unknown[], stepId: string | null): ValidationError[] => {
  const parsed = ops.flatMap((raw, index) => {
    const op = userOpSchema.safeParse(raw)
    return op.success ? [{ op: op.data, index }] : []
  })
  const errors: ValidationError[] = []
  for (const assumption of spine.assumptions) {
    // Câu bị viết lại ở BẤT KỲ trạng thái nào: để `unconfirmed` hay bỏ op status cũng không được để Spine và giả định lệch nhau
    const restated = parsed.find(({ op }) => {
      if (op.op !== "set") return false
      const field = ASSUMPTION_STATEMENT_PATH.exec(op.path)
      if (field?.[1] === assumption.id) {
        const current = field[2] === "statement" ? assumption.statement : assumption.statement_vi
        return typeof op.value === "string" && restatedText(op.value, current)
      }
      const whole = ASSUMPTION_PATH.exec(op.path)
      if (whole?.[1] !== assumption.id || !isRecord(op.value)) return false
      return (
        restatedText(op.value.statement, assumption.statement) ||
        (typeof op.value.statement_vi === "string" && restatedText(op.value.statement_vi, assumption.statement_vi))
      )
    })
    if (!restated) continue
    const newPaths = parsed.flatMap(({ op }) => (op.op === "set" && op.path === `assumptions[id=${assumption.id}].path` && typeof op.value === "string" ? [op.value] : []))
    const targets = [assumption.path, ...newPaths]
    const wroteField =
      parsed.some(({ op }) => !op.path.startsWith("assumptions") && targets.some((target) => pathsRelated(op.path, target))) ||
      (isBriefPhase(stepId) && wroteBriefCoreEntry(spine, parsed, assumption.path))
    if (!wroteField) {
      errors.push({
        rule: "assumption_path_mismatch",
        op_index: restated.index,
        path: restated.op.path,
        message: `Bạn đổi câu của ${assumption.id} nhưng không ghi trường thật mà nó nói về ("${assumption.path}"). Lô phải có op set đúng path đó với giá trị mới, cùng lúc với statement và status.`
      })
    }
  }
  return errors
}

/**
 * Chuẩn hoá op của MODEL (không áp cho lô user gửi qua `/changes`). Không thêm/bớt op ở giữa lô — `op_index`
 * của lỗi phải còn trỏ đúng lô model đã gửi (chỉ được nối thêm ở cuối).
 * - `add screens[]` ⇒ `detail_status: "pending"`; `set screens[id=X]` cả phần tử ⇒ giữ `detail_status` hiện tại;
 *   `set screens[].detail_status` ⇒ lỗi (BUG-03: model tự để trống màn Auth/Admin mà không hỏi user).
 * - `confirmed_at` luôn do server đặt (BUG-29: model bịa ngày xác nhận): `add assumptions[]` ⇒ `unconfirmed`/`null`;
 *   `set …confirmed_at` ⇒ thay bằng giá trị server; `set status = confirmed` ở step rà giả định ⇒ server đặt ngày.
 * - `status` của giả định chỉ đổi được ở `ASSUMPTION_SWEEP_STEPS`.
 * - `add addendum[]` ⇒ `captured_at` là giờ server (`stampAddendum`), không phải ngày model viết.
 */
export const sanitizeModelOps = (
  spine: Spine,
  ops: unknown,
  stepId: string | null = null,
  now: Date = new Date(),
  options: SanitizeOptions = {}
): SanitizeResult => {
  if (!Array.isArray(ops)) return { ops: [], errors: [] }
  const base = stepId ? stepId.split("@")[0] : ""
  const sweepStep = ASSUMPTION_SWEEP_STEPS.has(base) && (!USER_DECISION_SWEEP_STEPS.has(base) || options.userDecided === true || options.revision === true)
  // Revision ở cổng chỉ đổi status của giả định cổng vừa nói; bước rà giả định đổi được mọi giả định
  const canSetStatus = (id: string): boolean => sweepStep || (options.revision === true && (options.statusAssumptionIds?.has(id) ?? false))
  const errors: ValidationError[] = []
  const at = now.toISOString()

  // status giả định sau lô (để suy ra confirmed_at đúng)
  const statusAfter = new Map<string, string>(spine.assumptions.map((a) => [a.id, a.status]))
  for (const raw of ops) {
    const op = userOpSchema.safeParse(raw)
    if (!op.success || op.data.op !== "set") continue
    const field = ASSUMPTION_FIELD_PATH.exec(op.data.path)
    if (field && field[2] === "status" && typeof op.data.value === "string" && canSetStatus(field[1])) statusAfter.set(field[1], op.data.value)
    const whole = ASSUMPTION_PATH.exec(op.data.path)
    if (whole && isRecord(op.data.value) && typeof op.data.value.status === "string") statusAfter.set(whole[1], op.data.value.status)
  }
  const confirmedAtFor = (id: string): string | null => {
    if (statusAfter.get(id) !== "confirmed") return null
    const current = spine.assumptions.find((a) => a.id === id)
    return current?.status === "confirmed" && current.confirmed_at ? current.confirmed_at : at
  }
  const confirmedAtWritten = new Set<string>()

  const out = ops.map((raw, index): unknown => {
    const parsed = userOpSchema.safeParse(raw)
    if (!parsed.success) return raw
    const op = parsed.data

    if ((op.op === "set" || op.op === "remove") && SCREEN_STATUS_PATH.test(op.path)) {
      errors.push({
        rule: "op_not_allowed",
        op_index: index,
        path: op.path,
        message: "detail_status của màn do vòng S-5 và user quyết - model không được đặt. Muốn để lại màn nào thì nêu trong notes để user quyết ở gate."
      })
      return op
    }

    const field = ASSUMPTION_FIELD_PATH.exec(op.path)
    if (field && op.op === "set") {
      if (field[2] === "confirmed_at") {
        confirmedAtWritten.add(field[1])
        return { ...op, value: confirmedAtFor(field[1]) }
      }
      // Ngoài phạm vi được đổi status: giữ nguyên status hiện tại thay vì làm hỏng cả lô. Model hay tự "xác nhận" giả định
      // khi user vừa đồng ý trong chat — 3 lượt thử đều bị từ chối thì cả bước thất bại (gặp thật ở B-1.6). Việc xác nhận
      // thuộc về user ở cổng duyệt (chip "Đúng rồi, đi tiếp") hoặc bước rà giả định.
      if (!canSetStatus(field[1])) {
        const current = spine.assumptions.find((a) => a.id === field[1])
        return { ...op, value: current?.status ?? "unconfirmed" }
      }
      return op
    }
    if (field && op.op === "remove") {
      errors.push({ rule: "op_not_allowed", op_index: index, path: op.path, message: "Không được xoá field của giả định" })
      return op
    }

    // FLF-449 D1: ở Brief, topic đồng nghĩa của mục tiêu ("target", "objective"…) ⇒ "goals" để S-1.1 đưa vào Mục tiêu
    if (isBriefPhase(base) && op.op === "add" && op.path === "addendum[]" && isRecord(op.value) && typeof op.value.topic === "string") {
      const topic = normalizeBriefTopic(op.value.topic)
      if (topic !== op.value.topic) return { ...op, value: { ...op.value, topic } }
    }
    if (isBriefPhase(base) && op.op === "set" && /^addendum\[[^\]]+\]\.topic$/.test(op.path) && typeof op.value === "string") {
      const topic = normalizeBriefTopic(op.value)
      if (topic !== op.value) return { ...op, value: topic }
    }
    if (op.op === "add" && op.path === "screens[]" && isRecord(op.value)) {
      return { ...op, value: { ...op.value, detail_status: "pending" } }
    }
    if (op.op === "set") {
      const normalized = withFormFactorArray(op)
      const badEnum = invalidProjectEnum(normalized.path, normalized.value)
      if (badEnum) {
        errors.push({
          rule: "op_not_allowed",
          op_index: index,
          path: op.path,
          message:
            badEnum === "form_factor"
              ? `project.form_factor là mảng, mỗi phần tử một trong: ${PROJECT_ENUM_VALUES.form_factor.join(", ")} - nền tảng chính đứng đầu, ví dụ ["web_app","mobile_app"].`
              : `project.${badEnum} chỉ nhận một trong: ${PROJECT_ENUM_VALUES[badEnum].join(", ")}.`
        })
        return op
      }
      const contradicted = stakesContradictsUserChoice(spine, normalized.path, normalized.value)
      if (contradicted) {
        errors.push({
          rule: "op_not_allowed",
          op_index: index,
          path: op.path,
          message: `User đã chốt vế pháp luật ở thẻ tuân thủ nên project.stakes phải là "regulated", không phải "${contradicted}".`
        })
        return op
      }
      if (normalized !== op) return normalized
    }
    if (op.op === "add" && op.path === "assumptions[]" && isRecord(op.value)) {
      // Giả định đã có (kể cả đã xác nhận) — thêm lại là bắt user xác nhận lần nữa điều họ vừa chốt. So cả câu diễn lại
      // gần nghĩa: model hay viết lại giả định đã xác nhận ở bước trước với vài chi tiết thêm rồi nói "bạn chưa chốt".
      const keys = [assumptionKey(op.value.statement), assumptionKey(op.value.statement_vi)].filter((k) => k !== "")
      const texts = [op.value.statement, op.value.statement_vi].filter((t): t is string => typeof t === "string" && t.trim() !== "")
      const same = spine.assumptions.find(
        (a) =>
          keys.includes(assumptionKey(a.statement)) ||
          keys.includes(assumptionKey(a.statement_vi)) ||
          texts.some((t) => restatesAssumption(t, a.statement) || restatesAssumption(t, a.statement_vi))
      )
      if (same) {
        errors.push({
          rule: "op_not_allowed",
          op_index: index,
          path: op.path,
          message: `Giả định này đã có (${same.id}, ${same.status}) - không thêm lại. Điều user đã nói hoặc đã xác nhận là sự thật, không phải giả định mới.`
        })
        return op
      }
      return { ...op, value: { ...op.value, path: normalizeSelectorPath(op.value.path), status: "unconfirmed", confirmed_at: null } }
    }
    if (op.op === "set" && /^assumptions\[id=[^\]]+\]\.path$/.test(op.path)) {
      return { ...op, value: normalizeSelectorPath(op.value) }
    }
    if (op.op === "set" && isRecord(op.value)) {
      const screenId = /^screens\[id=([^\]]+)\]$/.exec(op.path)?.[1]
      const screen = screenId ? spine.screens.find((s) => s.id === screenId) : undefined
      if (screen) return { ...op, value: { ...op.value, detail_status: screen.detail_status } }
      const assumptionId = ASSUMPTION_PATH.exec(op.path)?.[1]
      const assumption = assumptionId ? spine.assumptions.find((a) => a.id === assumptionId) : undefined
      if (assumption && assumptionId) {
        confirmedAtWritten.add(assumptionId)
        const status = canSetStatus(assumptionId) && typeof op.value.status === "string" ? op.value.status : assumption.status
        return { ...op, value: { ...op.value, status, confirmed_at: canSetStatus(assumptionId) ? confirmedAtFor(assumptionId) : assumption.confirmed_at } }
      }
    }
    return op
  })

  // status đổi ở step rà giả định mà lô không kèm confirmed_at ⇒ nối thêm op đặt ngày (ở cuối — không lệch op_index)
  if (sweepStep || options.revision) {
    for (const a of spine.assumptions) {
      if (!canSetStatus(a.id) || confirmedAtWritten.has(a.id) || statusAfter.get(a.id) === a.status) continue
      const value = confirmedAtFor(a.id)
      if (value !== a.confirmed_at) out.push({ op: "set", path: `assumptions[id=${a.id}].confirmed_at`, value, reason: "confirmed_at do server đặt" })
    }
  }
  if (options.revision) errors.push(...assumptionPathErrors(spine, out, stepId))
  return { ops: stampAddendum(out, now), errors }
}

/** Tên màn hình / thành phần kỹ thuật — entity là dữ liệu được lưu, không phải nơi hiển thị hay xử lý nó. */
const ENTITY_NAME_FORBIDDEN = /\b(list|screen|page|form|popup|modal|dialog|service|manager|controller|dto|table)$/i

/**
 * Động từ bị động hoặc đọc con → cha: `belongs to`, `is part of`, `owned by`, `assigned to`, `derived from`,
 * `contained in`, `applies to`… (`replies to` của cây tự thân, `consists of`, `appears in` vẫn hợp lệ).
 */
const PASSIVE_VERB =
  /^(is|are|was|were|be|been|being)\b|^belong(s|ing)?\b|^part of$|\bby$|^\w+ed (to|from|in|into|with|under|for)$|^(applies|refers|points|comes|relates|links|reports) (to|from)$/

const escapeRe = (text: string): string => text.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
/** Tên entity dạng regex (khớp cả số nhiều, không phân biệt hoa thường). */
const nameRe = (name: string): RegExp => new RegExp(`\\b${escapeRe(name)}(s|es)?\\b`, "i")
/** Danh từ chính của tên ("Exam Attempt" ⇒ "Attempt") — câu giả định hay viết tắt "the attempt". */
const headNoun = (name: string): string => name.trim().split(/\s+/).pop() ?? name

/**
 * Vòng trong đồ thị cha → con (bỏ quan hệ tự thân, bỏ cặp hai chiều — đã báo `erd_many_to_many`). Tarjan
 * SCC: mỗi thành phần liên thông mạnh ≥ 3 entity là một vòng, trả theo thứ tự id.
 */
const relationCycles = (spine: Spine): string[][] => {
  const ids = new Set(spine.entities.map((e) => e.id))
  const edges = new Map(spine.entities.map((e) => [e.id, [...new Set(e.relations)].filter((t) => t !== e.id && ids.has(t)).sort()]))
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const stack: string[] = []
  const onStack = new Set<string>()
  const out: string[][] = []
  let counter = 0
  const visit = (v: string): void => {
    index.set(v, counter)
    low.set(v, counter++)
    stack.push(v)
    onStack.add(v)
    for (const w of edges.get(v)!) {
      if (!index.has(w)) {
        visit(w)
        low.set(v, Math.min(low.get(v)!, low.get(w)!))
      } else if (onStack.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!))
    }
    if (low.get(v) !== index.get(v)) return
    const component: string[] = []
    let w: string
    do {
      w = stack.pop()!
      onStack.delete(w)
      component.push(w)
    } while (w !== v)
    if (component.length >= 3) out.push(component.sort())
  }
  for (const id of [...ids].sort()) if (!index.has(id)) visit(id)
  return out
}

/**
 * Luật ERD áp lúc SINH (skill `entities-erd`): chạy trên Spine SAU lô. Cờ `orphan_entity` /
 * `unresolved_many_to_many` vẫn giữ làm lưới cho dữ liệu vào đường khác (import, sửa qua chat).
 */
export const erdShapeErrors = (after: Spine): ValidationError[] => {
  const errors: ValidationError[] = []
  const names = new Map(after.entities.map((e) => [e.id, e.name]))

  const byName = new Map<string, string[]>()
  for (const e of after.entities) {
    const key = e.name.toLowerCase().replace(/[^a-z0-9]/g, "")
    byName.set(key, [...(byName.get(key) ?? []), e.id])
    if (ENTITY_NAME_FORBIDDEN.test(e.name.trim())) {
      errors.push({ rule: "erd_entity_name_invalid", path: `entities[id=${e.id}].name`, message: `"${e.name}" là tên màn hình/thành phần kỹ thuật, không phải thứ được lưu - đặt tên theo dữ liệu (vd "Exam List" ⇒ "Exam")` })
    }
    for (const [target, verb] of Object.entries(e.relation_verbs ?? {})) {
      if (PASSIVE_VERB.test(verb.trim())) {
        errors.push({
          rule: "erd_relation_verb_passive",
          path: `entities[id=${e.id}].relation_verbs`,
          message: `"${e.name} ${verb} ${names.get(target) ?? target}" bị động hoặc đọc con → cha - GIỮ chiều quan hệ đã chọn bằng hai câu hỏi bản số, chỉ viết lại động từ ở thể chủ động từ phía cha (vd "Score Record receives Regrade Appeal"); không đảo chiều chỉ để hợp động từ`
        })
      }
    }
  }
  for (const ids of byName.values()) {
    if (ids.length > 1) errors.push({ rule: "erd_duplicate_name", path: "entities", message: `Trùng tên entity "${names.get(ids[0])}": ${ids.join(", ")} - gộp thành một` })
  }
  // Mô tả nhắc đúng tên (số ít/nhiều) entity khác ⇒ hai entity phải nối trực tiếp hoặc có chung một con (entity
  // trung gian như Seat Assignment giữa Room và Slot). Bắt "registration for one exam slot" mà không có Slot → Registration.
  const neighbours = new Map(after.entities.map((e) => [e.id, new Set<string>()]))
  const children = new Map(after.entities.map((e) => [e.id, new Set(e.relations)]))
  for (const e of after.entities) {
    for (const t of e.relations) {
      if (!neighbours.has(t)) continue
      neighbours.get(e.id)!.add(t)
      neighbours.get(t)!.add(e.id)
    }
  }
  const sharesChild = (a: string, b: string) => [...children.get(a)!].some((c) => children.get(b)!.has(c))
  // Tổ tiên (nối qua chuỗi cha → con) cũng tính là đã liên kết — khớp luật "không quan hệ tắt": Swap Request nhắc
  // "user" thì User → Invigilator Assignment → Swap Request là đủ, không được đòi thêm cạnh tắt User → Swap Request
  const isAncestor = (ancestor: string, of: string): boolean => {
    const seen = new Set<string>()
    const stack = [ancestor]
    while (stack.length > 0) {
      for (const c of children.get(stack.pop()!) ?? []) {
        if (c === of) return true
        if (!seen.has(c) && children.has(c)) {
          seen.add(c)
          stack.push(c)
        }
      }
    }
    return false
  }
  for (const e of after.entities) {
    const unlinked = after.entities.filter((other) => {
      if (other.id === e.id || neighbours.get(e.id)!.has(other.id) || sharesChild(e.id, other.id) || isAncestor(other.id, e.id)) return false
      return nameRe(other.name).test(e.description)
    })
    if (unlinked.length > 0) {
      errors.push({
        rule: "erd_description_unlinked",
        path: `entities[id=${e.id}].description`,
        message: `Mô tả của "${e.name}" nhắc tới ${unlinked.map((o) => `"${o.name}"`).join(", ")} nhưng không có quan hệ trực tiếp, không qua chuỗi cha → con, cũng không chung entity trung gian - thêm quan hệ theo hai câu hỏi bản số, hoặc viết lại mô tả đúng thứ được lưu`
      })
    }
  }
  // Bản số "1" phải có bằng chứng: giả định ở `entities[id=<cha>].relation_cardinality` nhắc tên entity con, và giả
  // định chưa xác nhận phải dẫn id nguồn (FN/BR/UC/AS). Mặc định an toàn là N — "1" không được đoán.
  const cardinalityAssumptions = (entityId: string) =>
    after.assumptions.filter((a) => a.path === `entities[id=${entityId}].relation_cardinality`)
  for (const e of after.entities) {
    const ones = Object.entries(e.relation_cardinality ?? {}).filter(([t, c]) => c === "1" && names.has(t))
    if (ones.length === 0) continue
    const statements = cardinalityAssumptions(e.id).map((a) => a.statement)
    const unjustified = ones.filter(([t]) => !statements.some((st) => nameRe(names.get(t)!).test(st)))
    if (unjustified.length > 0) {
      errors.push({
        rule: "erd_cardinality_unjustified",
        path: `entities[id=${e.id}].relation_cardinality`,
        message: `"${e.name}" đánh dấu một–một với ${unjustified.map(([t]) => `"${names.get(t)}"`).join(", ")} nhưng không có giả định ở entities[id=${e.id}].relation_cardinality nêu tên entity con - thêm giả định dẫn bằng chứng (FN/BR/UC/AS), hoặc bỏ "1" (mặc định N)`
      })
    }
  }
  for (const a of after.assumptions) {
    if (a.status === "confirmed" || !/^entities\[id=[^\]]+\]\.relation_cardinality$/.test(a.path)) continue
    if (!/\b(FN|BR|UC|AS)\d+\b/.test(a.rationale ?? "")) {
      errors.push({
        rule: "erd_cardinality_no_evidence",
        path: `assumptions[id=${a.id}].rationale`,
        message: `Giả định ${a.id} về bản số không dẫn id bằng chứng nào - rationale phải nêu FN/BR/UC/AS cụ thể (vd "BR55: tối đa một đơn phúc khảo mỗi lượt thi"); không có bằng chứng thì để N`
      })
    }
  }
  // Giả định nói một–một mà entity không đánh dấu ⇒ ERD vẫn vẽ N, giả định và hình mâu thuẫn nhau
  for (const a of after.assumptions) {
    const m = /^entities\[id=([^\]]+)\]\.relation_cardinality$/.exec(a.path)
    const target = m ? after.entities.find((e) => e.id === m[1]) : undefined
    if (target && Object.keys(target.relation_cardinality ?? {}).length === 0) {
      errors.push({
        rule: "erd_cardinality_unset",
        path: `entities[id=${target.id}].relation_cardinality`,
        message: `Giả định ${a.id} nói về bản số của "${target.name}" nhưng entity không đặt relation_cardinality - ghi {"<id con>": "1"} cho quan hệ một–một`
      })
    }
  }
  // Entity không có cha phải được khai là gốc (`root: true` — dữ liệu chủ tồn tại độc lập). Entity phụ thuộc trôi nổi
  // (Exam Paper chỉ nối qua con Paper Question) là lỗi hay gặp nhất khi model bỏ Pass 2.
  if (after.entities.length > 1) {
    const hasParent = new Set(after.entities.flatMap((e) => e.relations.filter((t) => t !== e.id)))
    for (const e of after.entities) {
      if (hasParent.has(e.id) || e.root === true) continue
      errors.push({
        rule: "erd_dependent_without_parent",
        path: `entities[id=${e.id}]`,
        message: `"${e.name}" không có cha nhưng không khai root - nếu là dữ liệu chủ tồn tại độc lập (User, Course, Room…) đặt "root": true; nếu phụ thuộc thì thêm cha mà mô tả của nó nói "of/for/in/against"`
      })
    }
  }
  // Giả định bản số dựa vào "one <con>" của một quan hệ KHÁC mà quan hệ đó vẫn vẽ N ⇒ ERD tự mâu thuẫn
  // (AS75: "an attempt produces one score record" trong khi Exam Attempt → Score Record là N).
  for (const a of after.assumptions) {
    if (!/^entities\[id=[^\]]+\]\.relation_cardinality$/.test(a.path)) continue
    const text = `${a.statement} ${a.rationale ?? ""}`
    for (const parent of after.entities) {
      for (const child of new Set(parent.relations)) {
        const childName = names.get(child)
        if (!childName || child === parent.id || parent.relation_cardinality?.[child] === "1") continue
        const claimsOne = new RegExp(`\\b(one|exactly one|a single|only one|at most one)\\s+${escapeRe(childName)}\\b`, "i").test(text)
        const namesParent = nameRe(parent.name).test(text) || nameRe(headNoun(parent.name)).test(text)
        if (claimsOne && namesParent) {
          errors.push({
            rule: "erd_cardinality_contradiction",
            path: `entities[id=${parent.id}].relation_cardinality`,
            message: `Giả định ${a.id} dựa vào "một ${childName} cho mỗi ${parent.name}" nhưng quan hệ "${parent.name}" → "${childName}" đang là N - đặt "1" kèm giả định dẫn bằng chứng riêng, hoặc sửa lập luận của ${a.id}`
          })
        }
      }
    }
  }
  // Giả định ĐÃ XÁC NHẬN nói nhiều–nhiều giữa đúng hai entity ("many papers … many questions") mà ERD nối thẳng hai
  // entity đó ⇒ bỏ mất entity trung gian, trái quyết định của user.
  for (const a of after.assumptions) {
    if (a.status !== "confirmed" || (a.statement.match(/\bmany\b/gi) ?? []).length < 2) continue
    const mentioned = after.entities.filter((e) => nameRe(e.name).test(a.statement))
    if (mentioned.length !== 2) continue
    const [x, y] = mentioned
    if (x.relations.includes(y.id) || y.relations.includes(x.id)) {
      errors.push({
        rule: "erd_confirmed_many_to_many",
        path: `entities[id=${x.relations.includes(y.id) ? x.id : y.id}].relations`,
        message: `Giả định đã xác nhận ${a.id} nói "${x.name}" và "${y.name}" là nhiều–nhiều nhưng ERD nối thẳng hai entity - thêm entity trung gian làm con của cả hai`
      })
    }
  }
  for (const cycle of relationCycles(after)) {
    errors.push({
      rule: "erd_relation_cycle",
      path: "entities",
      message: `Chuỗi cha–con khép vòng giữa ${cycle.map((id) => `"${names.get(id)}"`).join(", ")} - có quan hệ sai chiều, xét lại bằng hai câu hỏi bản số`
    })
  }
  const orphans = orphanEntities(after)
  if (orphans.length > 0) {
    errors.push({
      rule: "erd_disconnected",
      path: "entities",
      message: `ERD phải là một khối liên thông. Nối các entity sau vào phần còn lại (hoặc bỏ nếu không thuộc sản phẩm): ${orphans
        .map(({ entity, why }) => `${entity.id} "${entity.name}" ${why}`)
        .join("; ")}`
    })
  }
  for (const e of after.entities) {
    const path = `entities[id=${e.id}].relation_verbs`
    const verbs = e.relation_verbs ?? {}
    const missing = [...new Set(e.relations)].filter((t) => names.has(t) && !verbs[t]?.trim())
    if (missing.length > 0) {
      errors.push({ rule: "erd_relation_verb_missing", path, message: `"${e.name}" thiếu động từ cho quan hệ tới ${missing.join(", ")} - thêm key vào relation_verbs` })
    }
    const extra = [...Object.keys(verbs), ...Object.keys(e.relation_cardinality ?? {}), ...(e.relation_optional ?? [])].filter((t) => !e.relations.includes(t))
    if (extra.length > 0) {
      errors.push({ rule: "erd_relation_verb_extra", path, message: `"${e.name}" có relation_verbs/relation_cardinality/relation_optional cho ${[...new Set(extra)].join(", ")} nhưng id đó không nằm trong relations` })
    }
    const mutual = [...new Set(e.relations)].filter((t) => t > e.id && after.entities.find((x) => x.id === t)?.relations.includes(e.id))
    for (const t of mutual) {
      errors.push({
        rule: "erd_many_to_many",
        path: `entities[id=${e.id}].relations`,
        message: `"${e.name}" và "${names.get(t)}" trỏ lẫn nhau - tách quan hệ nhiều–nhiều thành entity trung gian`
      })
    }
  }
  // Class diagram mỗi feature một hình: entity phải nói feature nào dùng nó; thuộc tính không trùng tên trong một entity
  for (const e of after.entities) {
    if (after.features.length > 0 && (e.feature_ids ?? []).length === 0) {
      errors.push({
        rule: "erd_feature_missing",
        path: `entities[id=${e.id}].feature_ids`,
        message: `"${e.name}" chưa có feature_ids - ghi id các feature dùng entity này (class diagram vẽ mỗi feature một hình)`
      })
    }
    const seen = new Set<string>()
    for (const a of e.attributes ?? []) {
      const key = a.name.trim().toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        continue
      }
      errors.push({ rule: "erd_attribute_duplicate", path: `entities[id=${e.id}].attributes`, message: `"${e.name}" có hai thuộc tính trùng tên "${a.name}" - gộp thành một` })
    }
  }
  errors.push(...lifecycleErrors(after))
  return errors
}

/** Id function mà lô op đụng tới `interactions` (hoặc ghi cả function). */
const interactionOwners = (ops: readonly Op[]): string[] => [
  ...new Set(
    ops.flatMap((op) => {
      const m = /^functions\[id=([^\],]+)\](\..*)?$/.exec(op.path)
      return m && (m[2] === undefined || m[2].startsWith(".interactions")) ? [m[1]] : []
    })
  )
]

/** FLF-418: id function mà lô op đụng tới `component_interactions` (hoặc ghi cả function). */
const componentInteractionOwners = (ops: readonly Op[]): string[] => [
  ...new Set(
    ops.flatMap((op) => {
      const m = /^functions\[id=([^\],]+)\](\..*)?$/.exec(op.path)
      return m && (m[2] === undefined || m[2].startsWith(".component_interactions")) ? [m[1]] : []
    })
  )
]

/** FLF-390: lô op đụng tới sơ đồ triển khai. */
const touchesDeployment = (ops: readonly Op[]): boolean => ops.some((op) => op.path.startsWith("deployment_nodes") || op.path.startsWith("deployment_links"))

/**
 * Sơ đồ triển khai: tên nút không trùng; nút cha có thật, không vòng cha, môi trường thực thi không chứa thiết bị; đường
 * truyền thông nối hai nút có thật, khác nhau, mỗi cặp nút một đường.
 */
export const deploymentErrors = (after: Spine): ValidationError[] => {
  const errors: ValidationError[] = []
  const nodes = after.deployment_nodes ?? []
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const names = new Set<string>()
  for (const n of nodes) {
    const at = `deployment_nodes[id=${n.id}]`
    const key = n.name.trim().toLowerCase()
    if (names.has(key)) errors.push({ rule: "deployment_node_name_duplicate", path: at, message: `Hai nút triển khai trùng tên "${n.name}" - gộp thành một` })
    names.add(key)
    if (n.parent_id === null) continue
    const parent = byId.get(n.parent_id)
    if (!parent) {
      errors.push({ rule: "deployment_parent_unknown", path: at, message: `Nút "${n.name}" nằm trong ${n.parent_id} nhưng nút đó không có` })
      continue
    }
    if (n.kind === "device" && parent.kind === "execution_environment") {
      errors.push({ rule: "deployment_parent_invalid", path: at, message: `Thiết bị "${n.name}" không nằm trong môi trường thực thi "${parent.name}" - môi trường thực thi chạy trên thiết bị, không ngược lại` })
    }
    const seen = new Set([n.id])
    for (let p: string | null = n.parent_id; p !== null; p = byId.get(p)?.parent_id ?? null) {
      if (seen.has(p)) {
        errors.push({ rule: "deployment_parent_cycle", path: at, message: `Nút "${n.name}" nằm trong chính nó qua chuỗi nút cha - bỏ một parent_id` })
        break
      }
      seen.add(p)
    }
  }
  const pairs = new Set<string>()
  for (const l of after.deployment_links ?? []) {
    const at = `deployment_links[from=${l.from},to=${l.to}]`
    if (!byId.has(l.from) || !byId.has(l.to)) {
      errors.push({ rule: "deployment_link_unknown", path: at, message: `Đường truyền thông ${l.from} - ${l.to} nối tới nút không có` })
      continue
    }
    if (l.from === l.to) errors.push({ rule: "deployment_link_self", path: at, message: `Đường truyền thông của "${byId.get(l.from)!.name}" nối với chính nó` })
    const key = [l.from, l.to].sort().join("|")
    if (pairs.has(key)) errors.push({ rule: "deployment_link_duplicate", path: at, message: `Hai đường truyền thông giữa cùng hai nút ${l.from} - ${l.to} - gộp thành một (ghi các giao thức chung một nhãn)` })
    pairs.add(key)
  }
  return errors
}

/** FLF-390: id use case mà lô op đụng tới `activity_nodes` / `activity_flows` (hoặc ghi / thêm cả use case). */
const activityOwners = (ops: readonly Op[]): string[] => [
  ...new Set(
    ops.flatMap((op) => {
      if (op.path === "use_cases[]" && op.value && typeof op.value === "object" && typeof (op.value as { id?: unknown }).id === "string") return [(op.value as { id: string }).id]
      const m = /^use_cases\[id=([^\],]+)\](\..*)?$/.exec(op.path)
      return m && (m[2] === undefined || m[2].startsWith(".activity_")) ? [m[1]] : []
    })
  )
]

/**
 * Luồng xử lý (sơ đồ activity) của use case: đúng một initial; id nút không trùng trên toàn Spine; action có chữ; flow
 * nối hai nút CÓ THẬT của cùng use case, không tự trỏ; initial không có flow vào, final không có flow ra; decision có
 * ≥ 2 nhánh ra và mọi nhánh có guard; fork có ≥ 2 nhánh ra, join ≥ 2 nhánh vào; làn là actor có thật hoặc `system`;
 * mọi nút tới được từ initial. Use case không có nút thì không bị soi. Chỉ soi use case có trong `ids`.
 */
export const activityErrors = (after: Spine, ids: readonly string[]): ValidationError[] => {
  const errors: ValidationError[] = []
  const owner = new Map<string, string>()
  for (const u of after.use_cases) for (const n of u.activity_nodes ?? []) if (!owner.has(n.id)) owner.set(n.id, u.id)
  const actors = new Set(after.actors.map((a) => a.id))
  for (const fn of after.use_cases.filter((u) => ids.includes(u.id))) {
    const nodes = fn.activity_nodes ?? []
    const flows = fn.activity_flows ?? []
    const path = (field: string) => `use_cases[id=${fn.id}].${field}`
    if (nodes.length === 0) {
      if (flows.length > 0) errors.push({ rule: "activity_node_unknown", path: path("activity_flows"), message: `"${fn.name}" có activity_flows nhưng chưa có activity_nodes` })
      continue
    }
    const seen = new Set<string>()
    for (const n of nodes) {
      if (seen.has(n.id) || owner.get(n.id) !== fn.id) {
        errors.push({ rule: "activity_node_id_duplicate", path: path("activity_nodes"), message: `Id nút "${n.id}" của "${fn.name}" bị trùng - id nút activity duy nhất trên toàn Spine` })
      }
      seen.add(n.id)
      if (n.kind === "action" && (n.name ?? "").trim() === "") {
        errors.push({ rule: "activity_action_unnamed", path: path(`activity_nodes[id=${n.id}]`), message: `"${fn.name}": action ${n.id} chưa có chữ (cụm động từ mô tả việc làm)` })
      }
      if (typeof n.lane === "string" && n.lane !== SYSTEM_LIFELINE && !actors.has(n.lane)) {
        errors.push({ rule: "activity_lane_unknown", path: path(`activity_nodes[id=${n.id}]`), message: `"${fn.name}": làn "${n.lane}" của ${n.id} không phải actor có thật hay "system"` })
      }
    }
    const initial = nodes.filter((n) => n.kind === "initial")
    if (initial.length !== 1) {
      errors.push({ rule: "activity_initial_invalid", path: path("activity_nodes"), message: `"${fn.name}" phải có đúng một nút initial (đang có ${initial.length})` })
    }
    const kind = new Map(nodes.map((n) => [n.id, n.kind]))
    const outs = (id: string) => flows.filter((f) => f.from === id)
    const ins = (id: string) => flows.filter((f) => f.to === id)
    for (const f of flows) {
      const at = path(`activity_flows[from=${f.from},to=${f.to}]`)
      if (!kind.has(f.from) || !kind.has(f.to)) {
        errors.push({ rule: "activity_node_unknown", path: at, message: `Flow ${f.from} → ${f.to} của "${fn.name}" trỏ tới nút không nằm trong activity_nodes của use case` })
      } else if (f.from === f.to) {
        errors.push({ rule: "activity_flow_self", path: at, message: `Flow ${f.from} → ${f.to} của "${fn.name}" tự trỏ - vòng lặp phải đi qua một decision` })
      } else if (kind.get(f.to) === "initial") {
        errors.push({ rule: "activity_flow_into_initial", path: at, message: `Flow ${f.from} → ${f.to} của "${fn.name}" đi vào nút initial` })
      } else if (kind.get(f.from) === "final") {
        errors.push({ rule: "activity_flow_from_final", path: at, message: `Flow ${f.from} → ${f.to} của "${fn.name}" đi ra từ nút final` })
      }
    }
    for (const n of nodes) {
      const at = path(`activity_nodes[id=${n.id}]`)
      if (n.kind === "decision") {
        const branches = outs(n.id)
        if (branches.length < 2) errors.push({ rule: "activity_decision_branches", path: at, message: `"${fn.name}": decision ${n.id} cần ít nhất 2 nhánh ra (đang có ${branches.length})` })
        if (branches.some((b) => (b.guard ?? "").trim() === "")) errors.push({ rule: "activity_guard_missing", path: at, message: `"${fn.name}": mọi nhánh ra của decision ${n.id} cần guard (điều kiện, không có ngoặc vuông)` })
      }
      if (n.kind === "fork" && outs(n.id).length < 2) errors.push({ rule: "activity_fork_branches", path: at, message: `"${fn.name}": fork ${n.id} cần ít nhất 2 nhánh ra` })
      if (n.kind === "join" && ins(n.id).length < 2) errors.push({ rule: "activity_join_branches", path: at, message: `"${fn.name}": join ${n.id} cần ít nhất 2 nhánh vào` })
    }
    if (initial.length === 1) {
      const reached = new Set([initial[0].id])
      for (let grew = true; grew; ) {
        grew = false
        for (const f of flows)
          if (reached.has(f.from) && kind.has(f.to) && !reached.has(f.to)) {
            reached.add(f.to)
            grew = true
          }
      }
      const lost = nodes.filter((n) => !reached.has(n.id))
      if (lost.length > 0) {
        errors.push({ rule: "activity_node_unreachable", path: path("activity_nodes"), message: `"${fn.name}": nút ${lost.map((n) => n.id).join(", ")} không tới được từ initial - thêm flow hoặc bỏ nút` })
      }
    }
  }
  return errors
}

/**
 * Message của sơ đồ tuần tự hệ thống (hộp đen): mỗi message có đúng một đầu là `system`; message đầu tiên là request
 * (stimulus) từ actor; nhánh lỗi có guard; actor người là actor của use case gắn function (không mở rộng ra actor con);
 * không trùng khoá. Chỉ soi function có trong `ids`.
 */
export const interactionErrors = (after: Spine, ids: readonly string[]): ValidationError[] => {
  const errors: ValidationError[] = []
  for (const fn of after.functions.filter((f) => ids.includes(f.id))) {
    const list = fn.interactions ?? []
    if (list.length === 0) continue
    const at = `functions[id=${fn.id}].interactions`
    const modelled = new Set(after.use_cases.filter((uc) => uc.function_ids.includes(fn.id)).flatMap((uc) => uc.actor_ids))
    const humans = after.actors.filter((a) => a.kind === "human")
    const hasModelledHuman = humans.some((a) => modelled.has(a.id))
    const keys = new Set<string>()
    list.forEach((i, k) => {
      const where = `${at}[${k}]`
      if ((i.from === SYSTEM_LIFELINE) === (i.to === SYSTEM_LIFELINE)) {
        errors.push({ rule: "interaction_endpoint_invalid", path: where, message: `"${fn.name}": message "${i.message}" phải có đúng một đầu là "system" (sơ đồ hộp đen: actor ↔ hệ thống), không nối hai actor hay hai đầu system` })
      }
      if (i.flow === "abnormal" && (i.guard ?? "").trim() === "") {
        errors.push({ rule: "interaction_guard_missing", path: where, message: `"${fn.name}": message lỗi "${i.message}" cần guard (điều kiện của nhánh lỗi)` })
      }
      const key = `${i.from}|${i.to}|${i.message}|${i.kind}|${i.flow}`
      if (keys.has(key)) errors.push({ rule: "interaction_duplicate", path: where, message: `"${fn.name}": message "${i.message}" trùng khoá - đổi chữ message của nhánh sau` })
      keys.add(key)
      for (const end of [i.from, i.to]) {
        const actor = after.actors.find((a) => a.id === end)
        if (actor?.kind === "human" && hasModelledHuman && !modelled.has(actor.id)) {
          errors.push({ rule: "interaction_actor_not_modelled", path: where, message: `"${fn.name}": actor "${actor.name}" không phải actor của use case gắn function - dùng đúng actor trong mô hình use case (giữ actor tổng quát): ${humans.filter((a) => modelled.has(a.id)).map((a) => `${a.id} ${a.name}`).join(", ")}` })
        }
      }
    })
    const first = list[0]
    if (first.kind !== "request" || first.from === SYSTEM_LIFELINE || first.flow !== "normal") {
      errors.push({ rule: "interaction_stimulus_missing", path: `${at}[0]`, message: `"${fn.name}": message đầu tiên phải là request thuộc luồng chính từ actor tới system (stimulus)` })
    }
  }
  return errors
}

/**
 * FLF-418: message của sơ đồ tuần tự mức thành phần (Visual Paradigm: actor → boundary → control → entity). Đầu là actor,
 * màn của chính function (boundary; function không màn thì không có), entity của feature của function, hoặc `control`
 * (mỗi function một control). Actor không nói thẳng với entity, không tự gọi chính mình; message đầu là request thuộc
 * luồng chính từ actor; nhánh lỗi có guard; actor người là actor của use case gắn function; không trùng khoá.
 */
export const componentInteractionErrors = (after: Spine, ids: readonly string[]): ValidationError[] => {
  const errors: ValidationError[] = []
  for (const fn of after.functions.filter((f) => ids.includes(f.id))) {
    const list = fn.component_interactions ?? []
    if (list.length === 0) continue
    const at = `functions[id=${fn.id}].component_interactions`
    const actors = new Map(after.actors.map((a) => [a.id, a]))
    const featureEntities = entitiesOfFeature(after, fn.feature_id)
    const entityIds = new Set(featureEntities.map((e) => e.id))
    const screenIds = new Set(after.screens.map((s) => s.id))
    const modelled = new Set(after.use_cases.filter((uc) => uc.function_ids.includes(fn.id)).flatMap((uc) => uc.actor_ids))
    const humans = after.actors.filter((a) => a.kind === "human")
    const hasModelledHuman = humans.some((a) => modelled.has(a.id))
    const kindOf = (end: string): "actor" | "boundary" | "control" | "entity" | null =>
      end === CONTROL_LIFELINE ? "control" : actors.has(end) ? "actor" : screenIds.has(end) ? "boundary" : after.entities.some((e) => e.id === end) ? "entity" : null
    const keys = new Set<string>()
    list.forEach((i, k) => {
      const where = `${at}[${k}]`
      const ends = [i.from, i.to].map((end) => ({ end, kind: kindOf(end) }))
      for (const { end, kind } of ends) {
        if (kind === null || end === SYSTEM_LIFELINE) {
          errors.push({ rule: "component_endpoint_invalid", path: where, message: `"${fn.name}": đầu "${end}" của message "${i.message}" phải là id actor, id màn, id entity hoặc "control"` })
        } else if (kind === "boundary" && end !== fn.screen_id) {
          errors.push({ rule: "component_boundary_foreign", path: where, message: fn.screen_id === null ? `"${fn.name}": function không thuộc màn nào nên không có boundary - actor gửi thẳng tới "control"` : `"${fn.name}": boundary phải là màn của function (${fn.screen_id}), không dùng màn "${end}"` })
        } else if (kind === "entity" && !entityIds.has(end)) {
          errors.push({ rule: "component_entity_foreign", path: where, message: `"${fn.name}": entity "${end}" không thuộc feature của function - dùng entity của feature: ${featureEntities.map((e) => `${e.id} ${e.name}`).join(", ") || "(feature chưa có entity)"}` })
        } else if (kind === "actor") {
          const actor = actors.get(end)!
          if (actor.kind === "human" && hasModelledHuman && !modelled.has(actor.id)) {
            errors.push({ rule: "component_actor_not_modelled", path: where, message: `"${fn.name}": actor "${actor.name}" không phải actor của use case gắn function - dùng: ${humans.filter((a) => modelled.has(a.id)).map((a) => `${a.id} ${a.name}`).join(", ")}` })
          }
        }
      }
      const [from, to] = ends.map((e) => e.kind)
      if ((from === "actor" && to === "entity") || (from === "entity" && to === "actor")) {
        errors.push({ rule: "component_endpoint_invalid", path: where, message: `"${fn.name}": message "${i.message}" nối thẳng actor với entity - đi qua boundary / control` })
      }
      if (i.from === i.to && from !== "control") {
        errors.push({ rule: "component_endpoint_invalid", path: where, message: `"${fn.name}": message "${i.message}" tự gọi chính mình - chỉ "control" được tự gọi` })
      }
      if (i.flow === "abnormal" && (i.guard ?? "").trim() === "") {
        errors.push({ rule: "component_guard_missing", path: where, message: `"${fn.name}": message lỗi "${i.message}" cần guard (điều kiện của nhánh lỗi)` })
      }
      const key = `${i.from}|${i.to}|${i.message}|${i.kind}|${i.flow}`
      if (keys.has(key)) errors.push({ rule: "component_duplicate", path: where, message: `"${fn.name}": message "${i.message}" trùng khoá - đổi chữ message của nhánh sau` })
      keys.add(key)
    })
    const first = list[0]
    if (first.kind !== "request" || first.flow !== "normal" || kindOf(first.from) !== "actor") {
      errors.push({ rule: "component_stimulus_missing", path: `${at}[0]`, message: `"${fn.name}": message đầu tiên phải là request thuộc luồng chính từ actor (stimulus)` })
    }
  }
  return errors
}

/**
 * Vòng đời của entity (state machine diagram): đúng một trạng thái đầu, tên và id trạng thái không trùng, chuyển trạng
 * thái nối hai trạng thái CÓ THẬT của cùng entity, trạng thái kết thúc không có đường ra, mọi trạng thái tới được từ
 * trạng thái đầu. Entity không có trạng thái thì không bị soi.
 */
export const lifecycleErrors = (after: Spine): ValidationError[] => {
  const errors: ValidationError[] = []
  const owner = new Map<string, string>()
  for (const e of after.entities) {
    const states = e.states ?? []
    const transitions = e.transitions ?? []
    const path = (field: string) => `entities[id=${e.id}].${field}`
    for (const s of states) {
      const other = owner.get(s.id)
      if (other !== undefined) {
        errors.push({ rule: "state_id_duplicate", path: path("states"), message: `Id trạng thái "${s.id}" của "${e.name}" đã dùng ở entity ${other} - id trạng thái duy nhất trên toàn Spine` })
      }
      owner.set(s.id, e.id)
    }
    if (states.length === 0) {
      if (transitions.length > 0) errors.push({ rule: "transition_state_unknown", path: path("transitions"), message: `"${e.name}" có transitions nhưng chưa có states` })
      continue
    }
    const initial = states.filter((s) => s.initial)
    if (initial.length !== 1) {
      errors.push({ rule: "state_initial_invalid", path: path("states"), message: `"${e.name}" phải có đúng một trạng thái initial (đang có ${initial.length})` })
    }
    const names = new Set<string>()
    for (const s of states) {
      const key = s.name.trim().toLowerCase()
      if (names.has(key)) errors.push({ rule: "state_name_duplicate", path: path("states"), message: `"${e.name}" có hai trạng thái trùng tên "${s.name}"` })
      names.add(key)
    }
    const ids = new Set(states.map((s) => s.id))
    const finals = new Set(states.filter((s) => s.final).map((s) => s.id))
    for (const t of transitions) {
      const at = path(`transitions[from=${t.from},to=${t.to},event=${t.event}]`)
      if (!ids.has(t.from) || !ids.has(t.to)) {
        errors.push({ rule: "transition_state_unknown", path: at, message: `Chuyển "${t.event}" của "${e.name}" nối ${t.from} → ${t.to} nhưng id đó không nằm trong states của entity` })
      } else if (finals.has(t.from)) {
        errors.push({ rule: "transition_from_final", path: at, message: `Chuyển "${t.event}" của "${e.name}" đi ra từ trạng thái kết thúc ${t.from} - bỏ final hoặc bỏ chuyển` })
      }
    }
    if (initial.length === 1) {
      const reached = new Set([initial[0].id])
      for (let grew = true; grew; ) {
        grew = false
        for (const t of transitions) if (reached.has(t.from) && ids.has(t.to) && !reached.has(t.to)) {
            reached.add(t.to)
            grew = true
          }
      }
      const lost = states.filter((s) => !reached.has(s.id))
      if (lost.length > 0) {
        errors.push({ rule: "state_unreachable", path: path("states"), message: `"${e.name}": trạng thái ${lost.map((s) => `"${s.name}"`).join(", ")} không tới được từ trạng thái initial - thêm chuyển hoặc bỏ trạng thái` })
      }
    }
  }
  return errors
}

/**
 * Lô đụng ERD: ghi `entities`, hoặc ghi/xoá một giả định trỏ vào entity (xoá giả định đang làm bằng chứng cho "1"
 * cũng phải bị soi). Giả định của step khác không trỏ entity ⇒ không soi, để Spine cũ chưa đủ luật ERD vẫn chạy được.
 */
const touchesErd = (spine: Spine, ops: readonly Op[]): boolean =>
  ops.some((op) => {
    if (op.path === "entities" || op.path.startsWith("entities[")) return true
    if (!op.path.startsWith("assumptions")) return false
    if (JSON.stringify(op.value ?? null).includes("entities[")) return true
    const id = /^assumptions\[id=([^\]]+)\]/.exec(op.path)?.[1]
    return id !== undefined && (spine.assumptions.find((a) => a.id === id)?.path ?? "").startsWith("entities[")
  })

/**
 * FLF-243: tên use case mới/đổi trong lô vi phạm luật cờ vàng `usecase_name_*`. Lỗi **mềm**: `draftOps` dùng để
 * gửi lại model, hết lượt thì vẫn nhận lô (cờ vàng là lưới cuối) — không chặn step vì một chuyện đặt tên.
 * Lô không áp thử được ⇒ `[]` (lỗi đó là việc của `validateOps`).
 */
export const useCaseNamingErrors = (spine: Spine, ops: readonly Op[]): ValidationError[] => {
  if (!ops.some((op) => op.path === "use_cases" || op.path.startsWith("use_cases["))) return []
  try {
    const plan = planTransaction(spine, { base_version: spine.spine_version, ops: [...ops], by: "op-validator", step_id: null }, { startSeq: 1 })
    return useCaseNameIssues(spine, plan.spine).map((issue) => ({
      rule: "usecase_name_invalid",
      path: `use_cases[id=${issue.id}].name`,
      message: `${issue.message}. ${USE_CASE_NAME_FIX}`
    }))
  } catch {
    return []
  }
}

/** Cách sửa gửi kèm lỗi `actor_generalization_missing` — model cần biết làm cả ba việc trong CÙNG lô. */
export const ACTOR_GENERALIZATION_FIX =
  "Sửa trong cùng lô: (1) chưa có tác nhân tổng quát thì `add actors[]` một actor `kind: \"human\"` tên \"User\" (id tiếp theo), " +
  "`description` nêu tên mọi tác nhân con; (2) `set actors[id=<con>].parent_id` = id của \"User\" cho từng tác nhân con; " +
  "(3) `set use_cases[id=<use case>].actor_ids` = [id của \"User\"] (giữ actor system như identity provider nếu có). " +
  "Use case tài khoản chỉ MỘT tác nhân làm (vd. Register Account chỉ Customer tự đăng ký) thì giữ trên tác nhân đó"

/** Bước được chặn: nơi use case tài khoản được gắn actor (S-3.2) hoặc bổ sung (S-3.3) — cả hai đều được ghi `actors`. */
const GENERALIZATION_STEPS = new Set(["S-3.2", "S-3.3"])

const groupKey = (g: SharedAccessGroup): string => `${[...g.actorIds].sort().join("|")}#${[...g.useCaseIds].sort().join("|")}#${g.commonParent ?? ""}`

/**
 * FLF-370: lô S-3.2/S-3.3 để use case truy cập tài khoản gắn thẳng ≥ 2 actor người (thiếu actor tổng quát `User`).
 * Chỉ xét nhóm MỚI hoặc VỪA ĐỔI so với trước lô — nhóm có sẵn không chặn lô đang làm việc khác. Lỗi **mềm** như
 * `useCaseNamingErrors`: hết lượt thì nhận lô, cờ vàng `actor_generalization_missing` là lưới cuối.
 */
export const actorGeneralizationErrors = (spine: Spine, ops: readonly Op[], stepId: string): ValidationError[] => {
  if (!GENERALIZATION_STEPS.has(stepId.split("@")[0])) return []
  if (!ops.some((op) => op.path.startsWith("use_cases") || op.path.startsWith("actors"))) return []
  try {
    const after = planTransaction(spine, { base_version: spine.spine_version, ops: [...ops], by: "op-validator", step_id: null }, { startSeq: 1 }).spine
    const before = new Set(sharedAccessGroups(spine).map(groupKey))
    return sharedAccessGroups(after)
      .filter((g) => !before.has(groupKey(g)))
      .map((g) => ({
        rule: "actor_generalization_missing",
        path: `use_cases[id=${g.useCaseIds[0]}].actor_ids`,
        message: `${sharedAccessMessage(after, g)}. ${ACTOR_GENERALIZATION_FIX}`
      }))
  } catch {
    return []
  }
}

/**
 * FLF-248: model trả lô RỖNG trong khi danh sách bắt buộc mà step sở hữu (bảng `array_empty`) còn trống — vd S-7.2
 * không ghi gì nên §5.2 Common Requirements rỗng, step vẫn tới cổng duyệt rồi cờ đỏ không waive được chặn ký baseline.
 * Chỉ soi lô rỗng: lô có op là model đã làm việc, phần còn thiếu để cờ lo (soi mọi lô thì step ghi dần qua nhiều lượt
 * bị ép retry, tốn trần 8 lượt gọi). Lỗi **mềm** như `useCaseNamingErrors`: hết lượt thì nhận lô.
 */
export const requiredArrayErrors = (spine: Spine, ops: readonly Op[], stepId: string): ValidationError[] =>
  ops.length > 0
    ? []
    : emptyProtectedArraysOf(spine, stepId).map((a) => ({
        rule: "required_array_empty",
        path: a.label,
        message: `${a.name} (\`${a.label}\`) là mục bắt buộc của bước này nhưng vẫn trống - thêm ít nhất một phần tử từ những gì user đã chốt ở các bước trước`
      }))

/**
 * Bỏ op `add` thêm một giá trị đã có vào mảng id (`use_cases[id=UC08].function_ids[]` ← "FN016" khi UC08 đã gắn
 * FN016), kể cả cặp lặp lại trong cùng lô. Step đọc projection rút gọn (S-4.1 không thấy `function_ids`) nên gắn lại
 * liên kết sẵn có là chuyện thường, và vô hại — nhưng op engine coi đó là `duplicate_id` và giết cả lô. Phần tử có
 * `id` (object) không đụng tới: trùng ở đó là lỗi thật.
 */
export const dropRedundantScalarAdds = (spine: Spine, ops: readonly Op[]): Op[] => {
  const seen = new Map<string, Set<unknown>>()
  return ops.filter((op) => {
    if (op.op !== "add" || !op.path.endsWith("[]") || (typeof op.value !== "string" && typeof op.value !== "number")) return true
    let values = seen.get(op.path)
    if (!values) {
      const target = tryResolve(spine, op.path)
      const current = target?.kind === "append" && Array.isArray(target.parent) ? target.parent : []
      values = new Set(current.filter((el) => typeof el === "string" || typeof el === "number"))
      seen.set(op.path, values)
    }
    if (values.has(op.value)) return false
    values.add(op.value)
    return true
  })
}

/**
 * S-4.1 tạo chức năng màn hình TỪ use case nên phải gắn ngay trong cùng lô (`add use_cases[id=…].function_ids[]`).
 * Trước đây skill cấm gắn ở đây, đẩy sang "S-4.4/S-5" — mà S-4.4 chỉ gắn chức năng không màn hình, S-5 không gắn gì
 * ⇒ mọi use case của người dùng mang `function_ids: []`, ký bản với hàng chục cờ `usecase_no_function`.
 * Lỗi **mềm** như `useCaseNamingErrors`: gửi lại model, hết lượt thì nhận lô (cờ vàng là lưới cuối).
 */
export const useCaseWiringErrors = (spine: Spine, ops: readonly Op[], stepId: string): ValidationError[] => {
  if (stepId.split("@")[0] !== "S-4.1" || !ops.some((op) => op.op === "add" && op.path === "functions[]")) return []
  try {
    const after = planTransaction(spine, { base_version: spine.spine_version, ops: [...ops], by: "op-validator", step_id: null }, { startSeq: 1 }).spine
    const human = new Set(after.actors.filter((a) => a.kind === "human").map((a) => a.id))
    return after.use_cases
      .filter((uc) => uc.function_ids.length === 0 && uc.actor_ids.some((id) => human.has(id)))
      .map((uc) => ({
        rule: "usecase_not_wired",
        path: `use_cases[id=${uc.id}].function_ids`,
        message: `Use case ${uc.id} "${uc.name}" chưa gắn chức năng nào - thêm id chức năng hiện thực nó bằng {"op":"add","path":"use_cases[id=${uc.id}].function_ids[]","value":"<FN id>"}`
      }))
  } catch {
    return []
  }
}

/** Ngưỡng trùng từ (Jaccard) để coi hai ghi chú Brief là một ý. */
export const ADDENDUM_DUPLICATE_RATIO = 0.8

/**
 * FLF-449 D1 (lỗi #2): ở pha Brief, `add addendum[]` mà `content_en` trùng ≥ 0,8 với ghi chú đã có (hoặc với ghi chú thêm
 * sớm hơn trong cùng lô) ⇒ báo lỗi kèm mã ghi chú cũ; model muốn bổ sung thì `set` ghi chú cũ. Lỗi **mềm** như
 * `useCaseNamingErrors`: `draftOps` chỉ dùng ở các lượt còn retry, hết lượt thì nhận lô — không hỏng bước vì một chuyện trùng chữ.
 * Ghi chú bị xoá trong cùng lô không tính; hai câu khác chiều khẳng định/phủ định không trùng.
 */
export const addendumDuplicateErrors = (spine: Spine, ops: readonly Op[], stepId: string): ValidationError[] => {
  if (!isBriefPhase(stepId)) return []
  const removed = new Set<string>()
  for (const op of ops) {
    const m = op.op === "remove" ? /^addendum\[id=([^\],]+)\]$/.exec(op.path) : null
    if (m) removed.add(m[1])
  }
  const seen: { id: string; text: string }[] = spine.addendum.filter((a) => !removed.has(a.id)).map((a) => ({ id: a.id, text: a.content_en || a.content }))
  const errors: ValidationError[] = []
  ops.forEach((op, index) => {
    if (op.op !== "add" || op.path !== "addendum[]" || !isRecord(op.value)) return
    const text = typeof op.value.content_en === "string" && op.value.content_en.trim() !== "" ? op.value.content_en : typeof op.value.content === "string" ? op.value.content : ""
    if (text.trim() === "") return
    const same = seen.find((s) => negated(s.text) === negated(text) && questionOverlap(s.text, text).ratio >= ADDENDUM_DUPLICATE_RATIO)
    if (same) {
      errors.push({
        rule: "addendum_duplicate",
        op_index: index,
        path: "addendum[]",
        message: `Ghi chú này trùng ý với ghi chú ${same.id} đã có - không thêm lại. Cần bổ sung thì \`set addendum[id=${same.id}].content\` và \`.content_en\`; không có gì mới thì bỏ op này.`
      })
      return
    }
    seen.push({ id: `op#${index}`, text })
  })
  return errors
}

export const validateOps = (spine: Spine, ops: unknown, options: ValidateOptions = {}): ValidationError[] => {
  const list = z.array(z.unknown()).safeParse(ops)
  if (!list.success) return [{ rule: "op_schema", message: "`ops` phải là mảng" }]

  const errors: ValidationError[] = []
  const parsed: Op[] = []
  list.data.forEach((raw, index) => {
    const op = userOpSchema.safeParse(raw)
    if (!op.success) {
      errors.push({ rule: "op_schema", op_index: index, message: `Op #${index} sai hình: ${z.prettifyError(op.error)}` })
      return
    }
    // Chạy trước check `writable`: B-1.1…B-2.2 không có project.vision trong writes, nhưng model cần đúng hướng dẫn "ghi addendum"
    if (isBriefPhase(options.stepId) && writesProjectVisionOrGoals(op.data, spine)) {
      errors.push({ rule: "path_not_writable", op_index: index, path: op.data.path, message: BRIEF_PROJECT_WRITE_MESSAGE })
      return
    }
    if (options.writable && !isWritablePath(op.data.path, options.writable) && !isExtraPath(op.data.path, options.extraPaths)) {
      errors.push({
        rule: "path_not_writable",
        op_index: index,
        path: op.data.path,
        message: `Step ${options.stepId ?? ""} không được ghi "${op.data.path}". Được ghi: ${options.writable.join(", ")}`
      })
      return
    }
    parsed.push(op.data)
  })
  if (errors.length > 0 || parsed.length === 0) return errors

  if (options.stepId === BRIEF_EXTRACTION_STEP) {
    const outOfScope = briefCoreScopeErrors(spine, parsed)
    if (outOfScope.length > 0) return outOfScope
  }

  if (options.visibleIds) {
    const outOfScope = scopeErrors(spine, parsed, options.visibleIds, options.stepId, options.extraPaths)
    if (outOfScope.length > 0) return outOfScope
  }

  try {
    const plan = planTransaction(spine, { base_version: spine.spine_version, ops: parsed, by: "op-validator", step_id: options.stepId ?? null }, { startSeq: 1, ...(options.retired ? { retired: options.retired } : {}) })
    return [...(touchesErd(spine, parsed) ? erdShapeErrors(plan.spine) : []), ...interactionErrors(plan.spine, interactionOwners(parsed)), ...componentInteractionErrors(plan.spine, componentInteractionOwners(parsed)), ...activityErrors(plan.spine, activityOwners(parsed)), ...(touchesDeployment(parsed) ? deploymentErrors(plan.spine) : [])]
  } catch (err) {
    if (err instanceof TransactionRejectedError) {
      return err.violations.map((v) => ({
        rule: v.rule,
        message: v.message,
        ...(v.path === undefined ? {} : { path: v.path }),
        ...(v.op_index === undefined ? {} : { op_index: v.op_index })
      }))
    }
    // BUG-04: lỗi code khi chạy thử lô (dữ liệu sai hình) — để model sửa, không để rơi thành 501
    if (err instanceof TypeError || err instanceof RangeError) {
      return [{ rule: "schema_invalid", message: `Lô op làm hỏng dữ liệu khi áp thử: ${err.message}` }]
    }
    throw err
  }
}
