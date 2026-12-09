/**
 * ai-review.ts
 * ─────────────────────────────────────────────────────────────────
 * FLF-449 việc 5, 6: kiểm bằng AI ở hai bước, dùng chung một service:
 *
 * | Profile | Bước | Lần gọi mỗi lô | Tài liệu tải lên |
 * | --- | --- | --- | --- |
 * | `quality` | S-9.2 Soát chất lượng | (a) `REVIEW_CONFLICTS` skill `review-conflicts`: 5 lens mâu thuẫn + bảo mật, kèm bản luật cả SRS; (b) `REVIEW` skill `review-section`: lens câu chữ | có |
 * | `consistency` | S-8.4 Rà nhất quán | `CONSISTENCY_PASS`: trùng nghĩa, lệch thuật ngữ, thiếu chỗ liệt kê | không |
 *
 * Cờ `rule_id = "ai_review"`, tên lens ở `Flag.lens`. Code không tin output của model: lọc lens, section, `target_id`, bắt buộc
 * câu trích nguyên văn (`verifyQuote`, luật (a) của N2) và **Code quyết màu** (business-flow §2 "Màu cờ nói mức nghiêm trọng"):
 * cờ đỏ chỉ khi lens mâu thuẫn và cả `quote` lẫn `counter_quote` khớp nguồn của **toàn tài liệu** (phía kia thường ở lô khác);
 * thiếu một phía thì vàng (nhóm nghi sai nghiệp vụ, Lead xác nhận từng cờ khi duyệt).
 *
 * Chạy lại một bước:
 * - cờ vàng chưa giữ của lượt trước đóng, cờ mới mở (như cũ);
 * - cờ đỏ AI chưa giữ **không tự mất**: cờ lưu hai câu trích (`Flag.quotes`); lượt mới báo đỏ với cùng câu trích ⇒ giữ id,
 *   cập nhật câu chữ; không báo ⇒ chỉ đóng khi một phía đã sửa (câu trích không còn trong nội dung, `conflict-quotes.ts`).
 *   Chạy lại để AI im không gỡ được chặn. Cờ cũ không lưu câu trích: khớp theo chỗ, đóng theo change chạm cờ.
 *
 * Các lô và hai lần gọi mỗi lô chạy song song, tối đa `AI_REVIEW_CONCURRENCY` lượt cùng lúc; kết quả gộp theo thứ tự lô để khử
 * trùng ổn định. `ai_review` nằm trong `MODEL_OWNED_RULES` nên recompute tất định không đóng nó.
 * Hàm ghép tài liệu (`GET /document`, export) KHÔNG gọi nhánh này: chỉ lượt chạy bước mới tốn credit.
 */

import { env } from "../../../config/env.js"
import { applyTransaction } from "../../spine/op-engine.js"
import * as repository from "../../spine/spine.repository.js"
import { touchesFlagForLens } from "../../spine/flags.service.js"
import { AI_REVIEW_RULE, CONFLICT_LENSES, SUSPECTED_BUSINESS_LENSES, isAiRedFlag } from "../../spine/flag-blocking.js"
import { conflictQuoteSources, conflictSideChanged, coversQuotes, ruleDigestLines, sameQuote } from "../../spine/conflict-quotes.js"
import { internalElementNames, nameElementIds, stripInternalCodes } from "../../spine/human-labels.js"
import type { Op } from "../../spine/op.types.js"
import type { Change, Flag, Spine, SpineRecord } from "../../spine/spine.types.js"
import { ActionType, type AiActionInput, type AiActionResult } from "../../../shared/ai/ai-action.types.js"
import { executeAiAction } from "../../../shared/ai/ai-action.service.js"
import { buildDocumentContext } from "../../../shared/ai/document-context.service.js"
import { normalizeQuoteText, verifyQuote } from "../../../shared/ai/quote-check.js"
import type { ReviewOutput } from "../../../shared/ai/response-parser.js"
import type { ReplyLanguage } from "../../../shared/i18n/reply-language.js"
import { ApiError } from "../../../shared/utils/api-error.js"
import * as meter from "../meter.service.js"

export { AI_REVIEW_RULE }

export type ReviewProfile = "quality" | "consistency"
/** `actionType` cho biết lần gọi nào (mâu thuẫn / câu chữ / nhất quán); executor tiêm trong test đọc được để trả lời khác nhau. */
export type AiReviewExecutor = (input: AiActionInput, projectId: string, userId: string, actionType?: ActionType) => Promise<AiActionResult<ReviewOutput>>

/** Trần ký tự (JSON) của một lô nội dung gửi model. */
export const AI_REVIEW_BATCH_CHARS = 24_000
/**
 * Số lượt gọi model một lượt kiểm được dùng: trần 8 lượt / bước (`CALLS_LIMIT`, Điều cấm 5 không nới) trừ 2 lượt chừa cho cổng
 * (sửa / chạy lại), như các bước chia lô khác (`MAX_FIXED_BATCHES`). Số lô mong muốn tối đa = ngân sách này chia số lượt gọi
 * mỗi lô (`maxReviewBatches`): S-9.2 gọi 2 lượt / lô ⇒ 3 lô, S-8.4 gọi 1 ⇒ 6 lô.
 */
export const AI_REVIEW_CALL_BUDGET = 6
/** Vượt số lô mong muốn thì gói lại với trần nới tới `AI_REVIEW_BATCH_STRETCH` lần; vẫn vượt thì giữ đủ lô, không dồn đuôi. */
export const AI_REVIEW_BATCH_STRETCH = 2
/** Số cờ `ambiguity` tối đa giữ lại từ một lô; lens khác không bị giới hạn. */
export const AI_REVIEW_MAX_AMBIGUITY_PER_BATCH = 5
/** Trần ký tự của bản luật cả SRS gửi kèm lần gọi mâu thuẫn. */
export const RULE_DIGEST_MAX_CHARS = 15_000
/** Câu trích ngắn hơn mức này không đủ chứng minh một phía của mâu thuẫn. */
const MIN_CONFLICT_QUOTE = 12
/** Section mặc định của cờ khi không suy ra được từ `target_id`. */
const DEFAULT_SECTION = "fixed:1"

interface LensDef {
  name: string
  hint: string
}

interface CallDef {
  actionType: ActionType
  callKind: string
  lenses: readonly LensDef[]
  /** Lần gọi mâu thuẫn: kèm bản luật cả SRS và câu hỏi mở. */
  conflictCall: boolean
}

interface ProfileDef {
  stepId: string
  reason: string
  calls: readonly CallDef[]
  /** Có nạp quyết định, giả định, tài liệu tải lên vào ngữ cảnh. */
  withSettledContext: boolean
}

const CONFLICT_CALL_LENSES: readonly LensDef[] = [
  // Thứ tự ưu tiên: mâu thuẫn trước, bảo mật sau
  { name: "decision_conflict", hint: "content contradicts the answer of a settled decision, or an open question asks what a settled decision already answers" },
  { name: "assumption_conflict", hint: "two assumptions disagree, or an assumption contradicts the content or a decision" },
  { name: "requirement_conflict", hint: "two requirements (function, business rule, validation, NFR, use case, permission) say opposite things" },
  { name: "fr_nfr_conflict", hint: "a function contradicts a non-functional requirement" },
  { name: "source_conflict", hint: "the SRS says something different from an uploaded source document (skip when no document is given)" },
  { name: "security_risk", hint: "missing authorization or sensitive data handling" }
]

const WORDING_CALL_LENSES: readonly LensDef[] = [
  // 29148 §5.2.5 - §5.2.7: những lỗi câu chữ cần hiểu nghĩa nên không bắt được bằng danh sách từ (luật cố định ở deterministic-check)
  { name: "design_in_requirement", hint: "a requirement states how to build it (technology, library, table, data structure) instead of the capability needed, and it is not a constraint the customer set" },
  { name: "negative_statement", hint: "a requirement is phrased as a prohibition although a positive form is possible (\"shall not let X edit\" vs \"shall permit only Y to edit\"); a deliberate prohibition (security, safety) is fine" },
  { name: "passive_voice", hint: "passive voice hides the actor (\"a confirmation email shall be sent\", \"Email sẽ được gửi\"); an active sentence is fine even with \"được\" (\"người dùng được phép...\")" },
  { name: "ambiguity", hint: "vague or untestable wording, vague names; also a requirement no test could verify, and absolutes with no measure (completely, entirely, perfectly, every time, no errors, luôn, hoàn toàn, tuyệt đối, không lỗi) or must-like words (bắt buộc phải, cần phải) in a requirement" }
]

const PROFILES: Readonly<Record<ReviewProfile, ProfileDef>> = {
  quality: {
    stepId: "S-9.2",
    reason: "S-9.2 Soát chất lượng",
    withSettledContext: true,
    calls: [
      { actionType: ActionType.REVIEW_CONFLICTS, callKind: "review_conflicts", lenses: CONFLICT_CALL_LENSES, conflictCall: true },
      { actionType: ActionType.REVIEW, callKind: "review", lenses: WORDING_CALL_LENSES, conflictCall: false }
    ]
  },
  consistency: {
    stepId: "S-8.4",
    reason: "S-8.4 Rà nhất quán",
    withSettledContext: false,
    calls: [
      {
        actionType: ActionType.CONSISTENCY_PASS,
        callKind: "consistency_pass",
        conflictCall: false,
        lenses: [
          { name: "semantic_duplicate", hint: "two elements say the same thing in different words" },
          { name: "term_drift", hint: "prose uses a name that differs from the keyed name or glossary term" },
          { name: "cross_section_gap", hint: "an element is mentioned but missing where it must be listed, or a stated count differs from the real one" }
        ]
      }
    ]
  }
}

export const reviewStepOf = (profile: ReviewProfile): string => PROFILES[profile].stepId
export const reviewLensesOf = (profile: ReviewProfile): string[] => PROFILES[profile].calls.flatMap((c) => c.lenses.map((l) => l.name))
/** ActionType của các lần gọi mỗi lô (để ước tính credit). */
export const reviewCallsOf = (profile: ReviewProfile): ActionType[] => PROFILES[profile].calls.map((c) => c.actionType)

const stripRecord = ({ projectId: _projectId, ...spine }: SpineRecord): Spine => spine

// ─── lô nội dung ─────────────────────────────────────────────────

export interface ReviewBatch {
  /** Khoá section logic của mọi khối trong lô (`feature:F1`, `function:FN07`, `fixed:…`). */
  section_ids: string[]
  /** Nội dung theo khối, khoá = tên khối. */
  projection: Record<string, unknown>
}

interface Block {
  key: string
  section_ids: string[]
  value: unknown
  size: number
}

const block = (key: string, section_ids: string[], value: unknown): Block => ({ key, section_ids, value, size: JSON.stringify(value).length })

const fixedSectionIds = (spine: Spine): string[] => spine.sections.map((s) => s.id).filter((id) => id.startsWith("fixed:"))

/**
 * Khối nội dung đầy đủ: mỗi feature cùng functions (kèm business rule, message), use case và screen của nó thành một khối;
 * feature vượt trần ký tự thì tách theo function (use case, screen đi cùng phần đầu) để không lô nào phình. Phần còn lại
 * (project, actors, NFR, entities, giao diện ngoài, phần mồ côi) thành khối chung đứng đầu.
 */
const buildBlocks = (spine: Spine): Block[] => {
  const ruleById = new Map(spine.business_rules.map((r) => [r.id, r]))
  const usedRules = new Set<string>()
  const usedMessages = new Set<string>()
  const usedUseCases = new Set<string>()
  const functionsOf = (featureId: string) => spine.functions.filter((f) => f.feature_id === featureId)

  const featureBlocks: Block[] = spine.features.flatMap((feature) => {
    const functions = functionsOf(feature.id)
    const fnIds = new Set(functions.map((f) => f.id))
    const useCases = spine.use_cases.filter((u) => !usedUseCases.has(u.id) && u.function_ids.some((id) => fnIds.has(id)))
    for (const u of useCases) usedUseCases.add(u.id)
    const fnValues = functions.map((f) => {
      const rules = f.business_rule_ids.flatMap((id) => {
        const r = ruleById.get(id)
        if (!r) return []
        usedRules.add(id)
        return [{ id: r.id, statement: r.statement }]
      })
      const messages = spine.messages
        .filter((m) => m.function_ids.includes(f.id))
        .map((m) => {
          usedMessages.add(m.id)
          return { id: m.id, code: m.code, text: m.text }
        })
      return {
        id: f.id,
        name: f.name,
        screen_id: f.screen_id,
        trigger: f.trigger,
        description: f.description,
        normal: f.normal,
        abnormal: f.abnormal,
        validations: f.validations.map((v) => ({ id: v.id, statement: v.statement })),
        business_rules: rules,
        messages
      }
    })
    const head = {
      feature: { id: feature.id, name: feature.name },
      use_cases: useCases.map((u) => ({ id: u.id, name: u.name, actor_ids: u.actor_ids, function_ids: u.function_ids, description: u.description })),
      screens: spine.screens.filter((s) => s.feature_id === feature.id).map((s) => ({ id: s.id, name: s.name, description: s.description, tabs: s.tabs }))
    }
    const whole = block(`feature:${feature.id}`, [`feature:${feature.id}`, ...functions.map((f) => `function:${f.id}`)], { ...head, functions: fnValues })
    if (whole.size <= AI_REVIEW_BATCH_CHARS || fnValues.length <= 1) return [whole]

    // Tách theo function: mỗi phần ≤ trần (một function đơn lẻ lớn hơn trần thì đứng một mình)
    const parts: (typeof fnValues)[] = []
    let current: typeof fnValues = []
    let size = JSON.stringify(head).length
    for (const fn of fnValues) {
      const fnSize = JSON.stringify(fn).length
      if (current.length > 0 && size + fnSize > AI_REVIEW_BATCH_CHARS) {
        parts.push(current)
        current = []
        size = 0
      }
      current.push(fn)
      size += fnSize
    }
    if (current.length > 0) parts.push(current)
    return parts.map((fns, i) =>
      block(
        `feature:${feature.id} (${i + 1}/${parts.length})`,
        [...(i === 0 ? [`feature:${feature.id}`] : []), ...fns.map((f) => `function:${f.id}`)],
        i === 0 ? { ...head, functions: fns } : { feature: head.feature, functions: fns }
      )
    )
  })

  const common = block("common", fixedSectionIds(spine), {
    // FLF-449 (M1): tên hệ thống in trên tài liệu được phép khác tên dự án - thiếu nó model báo "tên hệ thống khác tên dự án"
    project: {
      name: spine.project.name,
      system_name: spine.project.system_name ?? null,
      system_name_note: "system_name is the product name printed on the document; it may differ from the project name - not a conflict.",
      vision: spine.project.vision,
      goals: spine.project.goals,
      form_factor: spine.project.form_factor
    },
    actors: spine.actors.map((a) => ({ id: a.id, name: a.name, kind: a.kind, description: a.description })),
    roles: spine.roles.map((r) => ({ id: r.id, name: r.name, actor_id: r.actor_id })),
    nfrs: spine.nfrs.map((n) => ({ id: n.id, category: n.category, statement: n.statement, metric: n.metric, threshold: n.threshold })),
    entities: spine.entities.map((e) => ({ id: e.id, name: e.name, description: e.description })),
    // FLF-449 (M1): giao tiếp ngoài = NFR giao tiếp (`category = interface`) + actor không phải người (hệ thống / thời gian).
    // Nút triển khai là khoá riêng, chỉ khi có - dự án để trống không được hiện thành "danh sách giao tiếp ngoài trống".
    external_interfaces: {
      interface_requirements: spine.nfrs.filter((n) => n.category === "interface").map((n) => ({ id: n.id, statement: n.statement })),
      external_actors: spine.actors.filter((a) => a.kind !== "human").map((a) => ({ id: a.id, name: a.name, kind: a.kind, description: a.description }))
    },
    ...(spine.deployment_nodes.length > 0
      ? { deployment_nodes: spine.deployment_nodes.map((n) => ({ id: n.id, name: n.name, kind: n.kind, components: n.components, artifacts: n.artifacts })) }
      : {}),
    permissions: spine.permissions.map((p) => ({ screen_id: p.screen_id, role_id: p.role_id, action: p.action })),
    common_requirements: spine.common_requirements.map((c) => ({ id: c.id, category: c.category, statement: c.statement })),
    business_rules: spine.business_rules.filter((r) => !usedRules.has(r.id)).map((r) => ({ id: r.id, statement: r.statement })),
    messages: spine.messages.filter((m) => !usedMessages.has(m.id)).map((m) => ({ id: m.id, code: m.code, text: m.text })),
    use_cases: spine.use_cases.filter((u) => !usedUseCases.has(u.id)).map((u) => ({ id: u.id, name: u.name, actor_ids: u.actor_ids, description: u.description })),
    other_requirements: spine.other_requirements.map((o) => ({ id: o.id, kind: o.kind, statement: o.statement }))
  })

  return [common, ...featureBlocks]
}

/** Gói khối vào nhóm theo trần ký tự; khối vượt trần đứng một mình. */
const pack = (blocks: readonly Block[], limit: number): Block[][] => {
  const groups: Block[][] = []
  let current: Block[] = []
  let size = 0
  for (const b of blocks) {
    if (current.length > 0 && size + b.size > limit) {
      groups.push(current)
      current = []
      size = 0
    }
    current.push(b)
    size += b.size
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/** Số lô mong muốn tối đa của `profile` (≥ 1). */
export const maxReviewBatches = (profile: ReviewProfile): number => Math.max(1, Math.floor(AI_REVIEW_CALL_BUDGET / PROFILES[profile].calls.length))

/**
 * Hàm thuần: gom khối vào lô theo trần ký tự. Quá `maxReviewBatches(profile)` lô thì gói lại với trần nới tới
 * `AI_REVIEW_BATCH_STRETCH` lần; vẫn quá thì giữ đủ số lô (kèm `console.warn`) chứ không dồn phần đuôi vào một lô khổng lồ.
 * Luôn có ít nhất một lô. Hai profile xem cùng nội dung, chỉ khác số lô mong muốn.
 */
export const buildReviewBatches = (spine: Spine, profile: ReviewProfile): ReviewBatch[] => {
  const blocks = buildBlocks(spine)
  const max = maxReviewBatches(profile)
  let groups = pack(blocks, AI_REVIEW_BATCH_CHARS)
  if (groups.length > max) {
    groups = pack(blocks, Math.floor(AI_REVIEW_BATCH_CHARS * AI_REVIEW_BATCH_STRETCH))
    if (groups.length > max) console.warn(`[ai-review] ${groups.length} lô vượt mức mong muốn ${max}: giữ đủ, chạy song song`)
  }
  if (groups.length === 0) groups = [[]]
  return groups.map((group) => ({
    section_ids: [...new Set(group.flatMap((b) => b.section_ids))],
    projection: Object.fromEntries(group.map((b) => [b.key, b.value]))
  }))
}

/** Số lô của một lượt chạy (tối thiểu 1). Mỗi lô gọi `reviewCallsOf(profile).length` lượt. */
export const estimateReviewBatches = (spine: Spine, profile: ReviewProfile): number => Math.max(1, buildReviewBatches(spine, profile).length)

// ─── ngữ cảnh chung ──────────────────────────────────────────────

const clip = (text: string, max = 80): string => (text.length > max ? `${text.slice(0, max)}...` : text)

/** id + tên của mọi phần tử để model nói được "trùng / trái với X" dù X nằm ở lô khác. */
const elementIndex = (spine: Spine): { id: string; name: string }[] => [
  ...spine.features.map((e) => ({ id: e.id, name: e.name })),
  ...spine.actors.map((e) => ({ id: e.id, name: e.name })),
  ...spine.roles.map((e) => ({ id: e.id, name: e.name })),
  ...spine.use_cases.map((e) => ({ id: e.id, name: e.name })),
  ...spine.screens.map((e) => ({ id: e.id, name: e.name })),
  ...spine.functions.map((e) => ({ id: e.id, name: e.name })),
  ...spine.entities.map((e) => ({ id: e.id, name: e.name })),
  ...spine.nfrs.map((e) => ({ id: e.id, name: clip(e.statement) })),
  ...spine.business_rules.map((e) => ({ id: e.id, name: clip(e.statement) })),
  ...spine.deployment_nodes.map((e) => ({ id: e.id, name: e.name }))
]

/**
 * Bản luật của **cả** SRS cho lần gọi mâu thuẫn: NFR, quyền (vai trò ⇒ màn ⇒ thao tác), actor của use case, business rule,
 * validation, yêu cầu chung, viết đủ câu (không cắt như `element_index`) để model thấy phía kia dù nó ở lô khác. Vượt
 * `RULE_DIGEST_MAX_CHARS` thì giữ NFR + quyền trước, bỏ phần đuôi (kèm cảnh báo).
 */
export const buildRuleDigest = (spine: Spine): string => {
  const lines: string[] = []
  let size = 0
  let dropped = 0
  for (const line of ruleDigestLines(spine)) {
    if (size + line.length + 1 > RULE_DIGEST_MAX_CHARS) {
      dropped += 1
      continue
    }
    lines.push(line)
    size += line.length + 1
  }
  if (dropped > 0) console.warn(`[ai-review] bản luật vượt ${RULE_DIGEST_MAX_CHARS} ký tự: bỏ ${dropped} dòng cuối`)
  return lines.join("\n")
}

/** Mọi chuỗi trong một giá trị JSON — nguồn để kiểm câu trích (so từng chuỗi, không so JSON đã escape). */
const collectStrings = (value: unknown, out: string[] = []): string[] => {
  if (typeof value === "string") out.push(value)
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out)
  else if (value && typeof value === "object") for (const v of Object.values(value)) collectStrings(v, out)
  return out
}

/** Section của phần tử: khoá logic có hậu tố `:<id>` trong `spine.sections` (`function:FN07`, `feature:F2`), không có ⇒ mặc định. */
const sectionOfTarget = (spine: Spine, targetId: string | null): string =>
  (targetId ? spine.sections.find((s) => s.id.endsWith(`:${targetId}`))?.id : undefined) ?? DEFAULT_SECTION

const baseStep = (stepId: string): string => stepId.split("@")[0] ?? stepId

/** Tên trường hay gặp ⇒ chữ thường theo ngôn ngữ (cờ hiện cho người dùng, không được lộ tên nội bộ). */
const FIELD_WORDS: Record<string, { vi: string; en: string }> = {
  function_ids: { vi: "danh sách chức năng", en: "function list" },
  actor_ids: { vi: "danh sách tác nhân", en: "actor list" },
  use_case_ids: { vi: "danh sách use case", en: "use case list" },
  business_rule_ids: { vi: "danh sách quy tắc nghiệp vụ", en: "business rule list" },
  screen_id: { vi: "màn hình", en: "screen" },
  feature_id: { vi: "nhóm chức năng", en: "feature" },
  spine_version: { vi: "phiên bản tài liệu", en: "document version" },
  section_id: { vi: "mục", en: "section" }
}

/** Làm sạch câu cờ do model viết: mã con (`FN006-V2`) về mã cha, tên trường về chữ thường. Token lạ giữ nguyên, chỉ cảnh báo. */
export const humanizeReviewMessage = (message: string, language: ReplyLanguage = "vi"): string => {
  const lang = language === "en" ? "en" : "vi"
  let out = message.replace(/\b([A-Z]{1,4}\d{1,4})-[A-Z]{1,2}\d{1,3}\b/g, "$1")
  out = out.replace(/([`'"“”‘’]?)\b([a-z]+(?:_[a-z]+)+)\b\1/g, (whole, _q: string, token: string) => {
    const word = FIELD_WORDS[token]
    if (word) return word[lang]
    console.warn(`[ai-review] token nội bộ chưa có trong từ điển: ${token}`)
    return whole
  })
  return out
}

/**
 * Khoá khử trùng trong một lượt. Lens mâu thuẫn có câu trích: theo lens + câu trích (hai lô cùng thấy một mâu thuẫn, câu chữ khác
 * nhau vẫn là một cờ; bản đỏ thắng bản vàng). Còn lại theo chỗ + câu cờ.
 */
const flagDedupeKey = (lens: string, sectionId: string, targetId: string | null, message: string, quote: string): string =>
  CONFLICT_LENSES.has(lens) && quote !== ""
    ? `${lens}|q|${normalizeQuoteText(quote)}`
    : `${lens}|${sectionId}|${targetId ?? ""}|${normalizeQuoteText(message)}`
/** Khoá "cùng chỗ, cùng lens" để cờ mới không đè lên cờ người đã giữ / waive. */
const flagSlotKey = (lens: string | null | undefined, sectionId: string, targetId: string | null | undefined): string =>
  `${lens ?? ""}|${sectionId}|${targetId ?? ""}`
/** Khoá "cùng chỗ" của mâu thuẫn bất kể lens: model đổi lens giữa hai lượt (decision ⇔ requirement) vẫn là một cờ. */
const conflictPlaceKey = (sectionId: string, targetId: string | null | undefined): string => `${sectionId}|${targetId ?? ""}`

const nextFlagId = (flags: readonly Flag[]): (() => string) => {
  let max = flags.reduce((acc, f) => {
    const m = /^FL(\d+)$/.exec(f.id)
    return m ? Math.max(acc, Number(m[1])) : acc
  }, 0)
  return () => `FL${String(++max).padStart(3, "0")}`
}

/** seq của lần model báo cờ gần nhất: dòng thêm cờ hoặc dòng cập nhật `message` của nó. */
const lastReportSeq = (changes: readonly Change[], flagId: string): number | null => {
  const own = `flags[id=${flagId}]`
  let seq: number | null = null
  for (const c of changes) {
    const added = c.path === own || (c.path === "flags[]" && (c.value as { id?: string } | null)?.id === flagId)
    if ((added || c.path === `${own}.message`) && (seq === null || c.seq > seq)) seq = c.seq
  }
  return seq
}

/**
 * Chạy `tasks` với tối đa `limit` cái cùng lúc; kết quả giữ đúng thứ tự `tasks`. Lỗi đầu tiên ném ra và các worker không lấy
 * việc mới nữa (bước đã hỏng thì không gọi model, không tốn credit cho kết quả sẽ bị bỏ); lượt đang chạy dở thì chạy nốt.
 */
const runPool = async <T>(tasks: readonly (() => Promise<T>)[], limit: number): Promise<T[]> => {
  const results = new Array<T>(tasks.length)
  let next = 0
  let failed = false
  const worker = async () => {
    while (!failed && next < tasks.length) {
      const i = next++
      try {
        results[i] = await tasks[i]!()
      } catch (err) {
        failed = true
        throw err
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), tasks.length) }, worker))
  return results
}

export interface AiReviewOptions {
  executor?: AiReviewExecutor
  replyLanguage?: ReplyLanguage
}

export interface AiReviewResult {
  spine_version: number
  /** Cờ vừa mở (vàng hoặc đỏ). */
  opened: string[]
  /** Trong `opened`: cờ đỏ do AI. */
  opened_red: string[]
  /** Cờ `ai_review` của lượt trước (cùng bước) vừa đóng. */
  closed: string[]
  /** Cờ đỏ AI của lượt trước được báo lại (giữ id). */
  kept_open: string[]
  /** Cờ model đưa ra nhưng câu trích không khớp nguồn nên bị bỏ. */
  dropped_unquoted: number
  /** Cờ model báo đỏ nhưng thiếu / trượt kiểm phía kia nên hạ vàng. */
  downgraded_red: number
  batches: number
  /** Cờ env tắt ⇒ không gọi model. */
  skipped: boolean
}

const isEnabled = (profile: ReviewProfile): boolean => (profile === "quality" ? env.QUALITY_LENS_ENABLED : env.CONSISTENCY_LLM_ENABLED)

/** Một lượt gọi model, có reserve / finalize / release lượt như mọi bước gọi model khác. Mỗi lượt một bản ghi riêng nên gọi song song an toàn. */
const meteredCall = async (
  projectId: string,
  userId: string,
  stepId: string,
  callKind: string,
  run: () => Promise<AiActionResult<ReviewOutput>>
): Promise<AiActionResult<ReviewOutput>> => {
  const reservedId = await meter.reserveCall(projectId, userId, stepId, callKind)
  let result: AiActionResult<ReviewOutput>
  try {
    result = await run()
  } catch (err) {
    await meter.releaseCall(reservedId)
    throw err
  }
  await meter.finalizeCall(reservedId, {
    call_kind: callKind,
    attempt: 1,
    tokens_in: result.tokensUsed?.promptTokens ?? 0,
    tokens_out: result.tokensUsed?.completionTokens ?? 0,
    cost: result.cost ?? 0,
    logId: result.logId || null
  })
  return result
}

interface Candidate {
  level: "red" | "yellow"
  lens: string
  section_id: string
  target_id: string | null
  message: string
  /** Câu trích có trong nội dung SRS (lens nghi sai nghiệp vụ; đỏ: hai phía) - lưu vào `Flag.quotes`. */
  quotes: string[]
}

/**
 * Chạy một lượt kiểm AI cho `profile`. Lỗi ở một lượt gọi ném ra (runner xử lý như lỗi step), không nuốt.
 */
export const runAiReview = async (projectId: string, userId: string, profile: ReviewProfile, options: AiReviewOptions = {}): Promise<AiReviewResult> => {
  const def = PROFILES[profile]
  const record = await repository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", repository.SPINE_NOT_FOUND)
  if (!isEnabled(profile)) {
    return { spine_version: record.spine_version, opened: [], opened_red: [], closed: [], kept_open: [], dropped_unquoted: 0, downgraded_red: 0, batches: 0, skipped: true }
  }

  const spine = stripRecord(record)
  const execute: AiReviewExecutor = options.executor ?? ((input, pid, uid, actionType) => executeAiAction<ReviewOutput>(actionType ?? ActionType.REVIEW, input, pid, uid))
  const batches = buildReviewBatches(spine, profile)

  // ── ngữ cảnh chung (vào mọi lô)
  const index = elementIndex(spine)
  const indexIds = new Set(index.map((e) => e.id))
  const decisions = def.withSettledContext
    ? spine.decisions.filter((d) => d.superseded_by === null).map((d) => ({ id: d.id, question: d.question, answer: d.answer }))
    : []
  const assumptions = def.withSettledContext
    ? spine.assumptions.filter((a) => a.status !== "rejected").map((a) => ({ id: a.id, statement: a.statement, status: a.status }))
    : []
  const openQuestions = spine.other_requirements.filter((o) => o.kind === "open_question").map((o) => ({ id: o.id, statement: o.statement }))
  const documents = def.withSettledContext ? (await buildDocumentContext({ projectId, actionType: ActionType.REVIEW })).contextText : ""
  // Cờ của chính bước này chưa "Giữ nguyên" (vàng sẽ đóng, đỏ dựa vào việc model báo lại) không đưa vào "đừng nhắc lại": nếu
  // đưa, model im về đúng phát hiện đó ⇒ không phân biệt được "đã sửa" với "model im" (E2E 26/11). Cờ đã giữ vẫn đưa.
  const ownUnkept = (f: Flag): boolean => f.rule_id === AI_REVIEW_RULE && baseStep(f.remediation_step) === def.stepId && f.kept_reason === null
  const openFlags = spine.flags
    .filter((f) => f.resolved_at === null && !ownUnkept(f))
    .map(({ rule_id, lens, section_id, message }) => ({ rule_id, lens: lens ?? null, section_id, message }))
  // Nguồn kiểm câu trích = toàn tài liệu (mọi lô) + quyết định + giả định + tài liệu: phía kia của mâu thuẫn thường ở lô khác
  // + bản luật: dòng quyền / actor của use case do code ghép, model được bảo chép nguyên văn từ đó
  const sources = [
    ...batches.flatMap((b) => collectStrings(b.projection)),
    ...decisions.flatMap((d) => [d.question, d.answer]),
    ...assumptions.map((a) => a.statement),
    ...ruleDigestLines(spine),
    documents
  ]
  // Câu trích lưu vào cờ chỉ khi có trong nội dung SRS (câu chỉ có ở tài liệu tải lên không đổi theo việc sửa SRS)
  const contentSources = conflictQuoteSources(spine)
  const ruleDigest = def.calls.some((c) => c.conflictCall) ? buildRuleDigest(spine) : ""
  const knownSections = new Set(spine.sections.map((s) => s.id))
  const internalNames = internalElementNames(spine)
  const glossary = spine.glossary.map(({ id, term, definition }) => ({ id, term, definition }))

  // ── gọi model: mọi (lô × lần gọi) chạy song song có trần, kết quả theo thứ tự
  const tasks = batches.flatMap((batch) =>
    def.calls.map((call) => async () => {
      const input: AiActionInput = {
        promptVariables: {
          call_kind: call.callKind,
          step_id: def.stepId,
          lenses: call.lenses.map((l) => `${l.name} - ${l.hint}`).join("\n"),
          section_ids: batch.section_ids,
          projection: batch.projection,
          element_index: index,
          decisions,
          assumptions,
          documents,
          glossary,
          open_flags: openFlags,
          business_goals: spine.project.goals,
          ...(call.conflictCall ? { rule_digest: ruleDigest, open_questions: openQuestions } : {})
        },
        ...(options.replyLanguage ? { replyLanguage: options.replyLanguage } : {})
      }
      return meteredCall(projectId, userId, def.stepId, call.callKind, () => execute(input, projectId, userId, call.actionType))
    })
  )
  const results = await runPool(tasks, env.AI_REVIEW_CONCURRENCY)

  // ── nhận cờ: không tin output — lens thuộc lần gọi, câu trích khớp nguồn, Code quyết màu
  const accepted = new Map<string, Candidate>()
  let droppedUnquoted = 0
  let downgradedRed = 0
  batches.forEach((batch, bi) => {
    const batchSections = new Set(batch.section_ids)
    let ambiguityKept = 0
    def.calls.forEach((call, ci) => {
      const lensNames = new Set(call.lenses.map((l) => l.name))
      for (const f of results[bi * def.calls.length + ci]!.data.flags ?? []) {
        const lens = f.rule_id ?? ""
        // FLF-480: cờ do model viết còn chép mã nội bộ (N23, BR04, A06, AS43…) ⇒ đổi sang tên; mã không còn phần tử thì bỏ
        const message = stripInternalCodes(nameElementIds(humanizeReviewMessage(f.message.trim(), options.replyLanguage ?? "vi"), spine, internalNames))
        if (!lensNames.has(lens) || message === "") continue

        const targetId = f.target_id && indexIds.has(f.target_id) ? f.target_id : null
        const sectionId = batchSections.has(f.section_id) || knownSections.has(f.section_id) ? f.section_id : sectionOfTarget(spine, targetId)

        // `cross_section_gap` về con số có thể không có câu để trích; có trích thì vẫn phải đúng nguồn
        const quote = f.quote?.trim() ?? ""
        const quoteRequired = lens !== "cross_section_gap" || quote !== ""
        if (quoteRequired && !verifyQuote(quote, sources)) {
          droppedUnquoted += 1
          continue
        }

        // Đỏ chỉ khi lens mâu thuẫn + hai câu trích khác nhau, đủ dài, cùng khớp nguồn. Model nói đỏ mà không chứng minh được ⇒ vàng.
        const counter = f.counter_quote?.trim() ?? ""
        const twoSides =
          CONFLICT_LENSES.has(lens) &&
          quote.length >= MIN_CONFLICT_QUOTE &&
          counter.length >= MIN_CONFLICT_QUOTE &&
          normalizeQuoteText(quote) !== normalizeQuoteText(counter) &&
          verifyQuote(counter, sources)
        const level: Candidate["level"] = f.level === "red" && twoSides ? "red" : "yellow"
        if (f.level === "red" && level === "yellow" && CONFLICT_LENSES.has(lens)) downgradedRed += 1

        const quotes = SUSPECTED_BUSINESS_LENSES.has(lens) ? [quote, ...(level === "red" ? [counter] : [])].filter((q) => q !== "" && verifyQuote(q, contentSources)) : []
        const candidate: Candidate = { level, lens, section_id: sectionId, target_id: targetId, message, quotes }
        const key = flagDedupeKey(lens, sectionId, targetId, message, quote)
        const prior = accepted.get(key)
        if (prior) {
          if (prior.level === "yellow" && level === "red") accepted.set(key, candidate)
          continue
        }
        // Giữ theo thứ tự model trả; ambiguity không được chiếm hết chỗ của lens khác
        if (lens === "ambiguity") {
          if (ambiguityKept >= AI_REVIEW_MAX_AMBIGUITY_PER_BATCH) continue
          ambiguityKept += 1
        }
        accepted.set(key, candidate)
      }
    })
  })
  if (droppedUnquoted > 0) console.warn(`[ai-review] ${def.stepId}: bỏ ${droppedUnquoted} cờ vì câu trích không khớp nguồn`)
  if (downgradedRed > 0) console.warn(`[ai-review] ${def.stepId}: hạ vàng ${downgradedRed} cờ đỏ vì phía kia không trích đúng nguồn`)

  // ── ghi đè lượt trước của chính bước này. Đọc lại Spine: model chạy lâu, cờ có thể đã đổi trong lúc đó
  const latest = (await repository.get(projectId)) ?? record
  const latestSpine = stripRecord(latest)
  const now = new Date().toISOString()
  const own = latest.flags.filter((f) => f.rule_id === AI_REVIEW_RULE && baseStep(f.remediation_step) === def.stepId)
  const ownOpen = own.filter((f) => f.resolved_at === null)

  // Cờ đỏ AI còn mở (giữ hay chưa) — đích để khớp "cùng mâu thuẫn".
  // Cờ lưu câu trích: khớp theo câu trích, bất kể lens / chỗ (model đổi lens, đổi đích giữa hai lượt vẫn là một mâu thuẫn):
  //   ứng viên đỏ phủ đủ mọi câu trích của cờ ⇒ cùng mâu thuẫn; ứng viên vàng trùng một phía ⇒ cờ đỏ đã bao, không mở thêm.
  //   Mâu thuẫn khác ở cùng chỗ (câu trích khác) là cờ mới.
  // Cờ cũ không lưu câu trích: khớp theo chỗ như trước FLF-528.
  const redOpen = ownOpen.filter(isAiRedFlag)
  const quotedRed = redOpen.filter((f) => (f.quotes ?? []).length > 0)
  const legacyRed = redOpen.filter((f) => (f.quotes ?? []).length === 0)
  const redBySlot = new Map(legacyRed.map((f) => [flagSlotKey(f.lens, f.section_id, f.target_id), f]))
  const redByPlace = new Map(legacyRed.filter((f) => f.lens && CONFLICT_LENSES.has(f.lens)).map((f) => [conflictPlaceKey(f.section_id, f.target_id), f]))
  const matchRed = (c: Candidate): Flag | undefined => {
    if (c.quotes.length > 0) {
      const byQuote =
        c.level === "red"
          ? quotedRed.find((f) => coversQuotes(f, c.quotes))
          : quotedRed.find((f) => (f.quotes ?? []).some((s) => c.quotes.some((q) => sameQuote(s, q))))
      if (byQuote) return byQuote
    }
    return redBySlot.get(flagSlotKey(c.lens, c.section_id, c.target_id)) ?? (CONFLICT_LENSES.has(c.lens) ? redByPlace.get(conflictPlaceKey(c.section_id, c.target_id)) : undefined)
  }
  // Quyết định của người (giữ / waive) trên cờ VÀNG cùng chỗ + cùng lens chặn cờ vàng mới; không chặn ứng viên đỏ
  const yellowDecided = new Set(
    own
      .filter((f) => f.level === "yellow" && (f.waived_by_user || (f.resolved_at === null && f.kept_reason !== null)))
      .map((f) => flagSlotKey(f.lens, f.section_id, f.target_id))
  )

  const reported = new Map<string, Candidate>()
  const fresh: Candidate[] = []
  for (const c of accepted.values()) {
    const red = matchRed(c)
    if (red) {
      // Cờ đỏ đã giữ nguyên: người đã quyết, không mở thêm. Chưa giữ + ứng viên đỏ: báo lại ⇒ giữ id, cập nhật câu chữ / câu
      // trích. Ứng viên vàng (lượt này không chứng minh được phía kia) không làm mới cờ đỏ, cũng không mở cờ trùng.
      if (red.kept_reason === null && c.level === "red" && !reported.has(red.id)) reported.set(red.id, c)
      continue
    }
    if (c.level === "yellow" && yellowDecided.has(flagSlotKey(c.lens, c.section_id, c.target_id))) continue
    fresh.push(c)
  }

  const closingYellow = ownOpen.filter((f) => f.level === "yellow" && f.kept_reason === null && !f.waived_by_user)
  // Cờ đỏ AI chưa giữ mà lượt này không báo: chỉ đóng khi một phía đã sửa. Cờ lưu câu trích: câu trích không còn trong nội dung
  // hiện tại. Cờ cũ: có change sau lần báo gần nhất chạm cờ.
  const unreported = redOpen.filter((f) => f.kept_reason === null && !reported.has(f.id))
  const latestSources = unreported.some((f) => (f.quotes ?? []).length > 0) ? conflictQuoteSources(latestSpine) : []
  const changes = unreported.some((f) => (f.quotes ?? []).length === 0) ? await repository.listChanges(projectId) : []
  const closingRed = unreported.filter((f) => {
    const byQuote = conflictSideChanged(f, latestSources)
    if (byQuote !== null) return byQuote
    const since = lastReportSeq(changes, f.id)
    return since !== null && changes.some((ch) => ch.seq > since && touchesFlagForLens(latestSpine, f, ch))
  })
  const closing = [...closingYellow, ...closingRed]

  const nextId = nextFlagId(latest.flags)
  const added: Flag[] = fresh.map((c) => ({
    id: nextId(),
    level: c.level,
    rule_id: AI_REVIEW_RULE,
    lens: c.lens,
    ...(c.quotes.length > 0 ? { quotes: c.quotes } : {}),
    section_id: c.section_id,
    target_id: c.target_id,
    message: c.message,
    remediation_step: def.stepId,
    opened_at_version: latest.spine_version + 1,
    resolved_at: null,
    waived_by_user: false,
    waive_reason: null,
    waived_at_version: null,
    kept_reason: null,
    kept_by: null,
    kept_at: null
  }))
  const ops: Op[] = [
    ...closing.map((f): Op => ({ op: "set", path: `flags[id=${f.id}].resolved_at`, value: now, reason: `${def.reason}: chạy lại, đóng cờ lượt trước` })),
    ...[...reported.entries()].flatMap(([id, c]): Op[] => [
      { op: "set", path: `flags[id=${id}].message`, value: c.message, reason: `${def.reason}: mâu thuẫn còn, báo lại` },
      ...(c.quotes.length > 0 ? [{ op: "set" as const, path: `flags[id=${id}].quotes`, value: c.quotes, reason: `${def.reason}: mâu thuẫn còn, báo lại` }] : [])
    ]),
    ...added.map((flag): Op => ({ op: "add", path: "flags[]", value: flag, reason: def.reason }))
  ]

  const base = { dropped_unquoted: droppedUnquoted, downgraded_red: downgradedRed, batches: batches.length, skipped: false }
  if (ops.length === 0) return { spine_version: latest.spine_version, opened: [], opened_red: [], closed: [], kept_open: [], ...base }

  const applied = await applyTransaction(projectId, { base_version: latest.spine_version, ops, by: userId, step_id: def.stepId, reason: def.reason })
  return {
    spine_version: applied.spine_version,
    opened: added.map((f) => f.id),
    opened_red: added.filter((f) => f.level === "red").map((f) => f.id),
    closed: closing.map((f) => f.id),
    kept_open: [...reported.keys()],
    ...base
  }
}
