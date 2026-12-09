/**
 * goal-validation.ts
 * ─────────────────────────────────────────────────────────────────
 * S-9.3 Business Goal Validation (Phases §6.4, UC 6.5): đối chiếu `project.goals[]` với những gì tài
 * liệu thật sự mô tả (`use_cases[]`, `functions[]`). Mục tiêu không được phủ ⇒ cờ **vàng**
 * `goal_not_covered` — **không chặn baseline**. Quyết định bỏ một mục tiêu là việc của người, không phải
 * của một lượt review.
 *
 * Dùng skill `review-section` (ActionType `REVIEW`, output `review` = chỉ cờ vàng) thay vì viết một skill
 * riêng: đúng công cụ, và ràng buộc "chỉ được phát cờ vàng" đã nằm sẵn trong skill đó.
 *
 * `goal_not_covered` nằm trong `MODEL_OWNED_RULES` (`deterministic-check.ts`) nên lượt recompute kế tiếp
 * không tự đóng nó — nếu không thì cờ biến mất trước khi user kịp đọc.
 *
 * FLF-509 (BF nguyên tắc 10, bảng "Ai kiểm" Tầng 3 phân tích kiểu BA) thêm ba loại cờ vàng ở cùng bước:
 * - `goal_no_kpi` — AI, chỉ xét mục tiêu chưa có KPI nào trong `project.goal_kpis`: câu mục tiêu tự nó đã có số / đơn vị /
 *   mốc (dự án import: "giảm 50% sau 3 tháng") thì không báo. Chạy lại mà mục tiêu đã có KPI ⇒ Code đóng cờ cũ.
 * - `feature_no_goal` — AI: chức năng không phục vụ mục tiêu nào, kèm đề xuất bớt (người dùng sửa qua chat; xoá đi qua
 *   cổng xoá nội dung, AI không tự xoá).
 * - `domain_gap` — AI: thiếu chức năng thường có của domain, chỉ khi Code tìm được checklist domain khớp dự án.
 */

import { applyTransaction } from "../../spine/op-engine.js"
import * as repository from "../../spine/spine.repository.js"
import type { Op } from "../../spine/op.types.js"
import type { Flag, Spine, SpineRecord } from "../../spine/spine.types.js"
import { listSections } from "../../spine/section-registry.js"
import { ActionType, type AiActionInput, type AiActionResult } from "../../../shared/ai/ai-action.types.js"
import { executeAiAction } from "../../../shared/ai/ai-action.service.js"
import type { ReviewOutput } from "../../../shared/ai/response-parser.js"
import { ApiError } from "../../../shared/utils/api-error.js"
import { domainChecklistText } from "../../knowledge/domain-checklist.js"

export const GOAL_VALIDATION_STEP = "S-9.3"
export const GOAL_NOT_COVERED = "goal_not_covered"
export const FEATURE_NO_GOAL = "feature_no_goal"
export const GOAL_NO_KPI = "goal_no_kpi"
export const DOMAIN_GAP = "domain_gap"
/** Mọi luật của bước S-9.3 (để chống trùng và để recompute không đóng). */
export const GOAL_VALIDATION_RULES: readonly string[] = [GOAL_NOT_COVERED, FEATURE_NO_GOAL, GOAL_NO_KPI, DOMAIN_GAP]

/** FLF-509: mục tiêu chưa có KPI nào (so đúng chữ với `goal_kpis[].goal`). */
export const goalsWithoutKpi = (project: Pick<Spine["project"], "goals" | "goal_kpis">): string[] =>
  project.goals.filter((g) => g.trim() && !(project.goal_kpis ?? []).some((k) => k.goal === g))

/** Mục tiêu trong `goals` mà câu của cờ nhắc tới (bỏ hoa thường); không thấy ⇒ `null`. */
export const goalMentioned = (message: string, goals: readonly string[]): string | null => {
  const text = message.toLowerCase()
  return goals.find((g) => g.trim() !== "" && text.includes(g.trim().toLowerCase())) ?? null
}

/** Luật của một cờ model trả: lens mới giữ đúng tên, còn lại (vd `goal_coverage`) là mục tiêu chưa được phủ. */
const ruleOfCandidate = (ruleId: string | undefined, hasChecklist: boolean): string | null => {
  if (ruleId === FEATURE_NO_GOAL) return FEATURE_NO_GOAL
  if (ruleId === GOAL_NO_KPI) return GOAL_NO_KPI
  if (ruleId === DOMAIN_GAP) return hasChecklist ? DOMAIN_GAP : null
  return GOAL_NOT_COVERED
}

/** Section §1 Product Overview giữ `project.goals[]` — cờ trỏ về đó để user biết sửa ở đâu. */
const GOALS_SECTION = "fixed:1"

const stripRecord = ({ projectId: _projectId, ...spine }: SpineRecord): Spine => spine

/** `actionType`: S-9.2 gọi hai skill (mâu thuẫn + câu chữ) qua cùng một executor; thiếu ⇒ `REVIEW`. */
export type ReviewExecutor = (input: AiActionInput, projectId: string, userId: string, actionType?: ActionType) => Promise<AiActionResult<ReviewOutput>>

const defaultExecutor: ReviewExecutor = (input, projectId, userId) => executeAiAction<ReviewOutput>(ActionType.REVIEW, input, projectId, userId)

const nextFlagId = (spine: Pick<Spine, "flags">): (() => string) => {
  let max = spine.flags.reduce((acc, f) => {
    const m = /^FL(\d+)$/.exec(f.id)
    return m ? Math.max(acc, Number(m[1])) : acc
  }, 0)
  return () => `FL${String(++max).padStart(3, "0")}`
}

export interface GoalValidationOptions {
  executor?: ReviewExecutor
}

export interface GoalValidationResult {
  spine_version: number
  /** Cờ vàng vừa mở trong lượt này. */
  opened: string[]
  /** Mục tiêu model cho là chưa được phủ, nguyên văn message. */
  uncovered: string[]
  /** Không có `project.goals[]` thì không có gì để đối chiếu — bỏ qua, không gọi model. */
  skipped: boolean
}

/**
 * Chạy S-9.3. Không ném khi model trả rỗng — "mọi mục tiêu đều được phủ" là kết quả hợp lệ.
 * Cờ đã mở cho cùng một mục tiêu không bị nhân đôi ở lượt chạy lại.
 */
export const validateGoals = async (projectId: string, userId: string, options: GoalValidationOptions = {}): Promise<GoalValidationResult> => {
  const record = await repository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", repository.SPINE_NOT_FOUND)
  const spine = stripRecord(record)

  // Không mục tiêu và không checklist domain khớp ⇒ không có gì để đối chiếu, không gọi model
  const hasGoals = spine.project.goals.some((g) => g.trim())
  const checklist = domainChecklistText(spine.project)
  if (!hasGoals && !checklist) {
    return { spine_version: record.spine_version, opened: [], uncovered: [], skipped: true }
  }

  const execute = options.executor ?? defaultExecutor
  const withoutKpi = goalsWithoutKpi(spine.project)
  const result = await execute(
    {
      promptVariables: {
        call_kind: "review",
        step_id: GOAL_VALIDATION_STEP,
        lenses: [
          ...(hasGoals
            ? [
                "goal_coverage - every goal must be traceable to at least one use case or function",
                "feature_no_goal - a function that serves none of the goals, directly or as a step a goal-serving function needs",
                ...(withoutKpi.length
                  ? ["goal_no_kpi - only a goal listed in goals_without_kpi whose own sentence has no number, unit or deadline; quote the goal exactly"]
                  : [])
              ]
            : []),
          ...(checklist ? ["domain_gap - a function the domain checklist says is usually needed, whose trigger IS in the content, but that is missing"] : [])
        ].join("; "),
        section_ids: [GOALS_SECTION],
        projection: {
          "project:name,vision,goals": { name: spine.project.name, vision: spine.project.vision, goals: spine.project.goals },
          ...(withoutKpi.length ? { goals_without_kpi: withoutKpi } : {}),
          "use_cases:id,name,description": spine.use_cases.map(({ id, name, description }) => ({ id, name, description })),
          "functions:id,name,feature_id": spine.functions.map(({ id, name, feature_id }) => ({ id, name, feature_id }))
        },
        business_goals: spine.project.goals,
        domain_checklist: checklist || "(none - do not apply domain_gap)",
        glossary: spine.glossary.map(({ id, term, definition }) => ({ id, term, definition })),
        open_flags: spine.flags.filter((f) => f.resolved_at === null).map(({ rule_id, section_id, message }) => ({ rule_id, section_id, message }))
      }
    },
    projectId,
    userId
  )

  // Chỉ nhận cờ vàng: skill đã cấm cờ đỏ, nhưng không tin output — lọc lại ở code.
  const sections = new Set(listSections(spine).map((sec) => sec.id))
  const functionIds = new Set(spine.functions.map((f) => f.id))
  const candidates = (result.data.flags ?? [])
    .filter((f) => f.level === "yellow" && f.message.trim().length > 0)
    .flatMap((f) => {
      const rule = ruleOfCandidate(f.rule_id, checklist !== "")
      // Hai lens mục tiêu chỉ chạy khi tài liệu có mục tiêu (BF bảng "Ai kiểm")
      if (!rule || (!hasGoals && rule !== DOMAIN_GAP)) return []
      const target = f.target_id && functionIds.has(f.target_id) ? f.target_id : null
      // Chức năng không phục vụ mục tiêu: cờ đứng ở mục của chính chức năng đó khi model trỏ đúng; còn lại về §1
      const section = rule === FEATURE_NO_GOAL && sections.has(f.section_id) ? f.section_id : GOALS_SECTION
      return [{ rule, section, target, message: f.message.trim() }]
    })
  const openOf = (rule: string) => spine.flags.filter((f) => f.rule_id === rule && f.resolved_at === null)
  const alreadyOpen = new Set(GOAL_VALIDATION_RULES.flatMap((rule) => openOf(rule).map((f) => `${rule}|${f.message.trim()}`)))
  // Cờ thiếu KPI chỉ nhận khi câu cờ nhắc đúng một mục tiêu còn thiếu KPI và mục tiêu đó chưa có cờ đang mở
  const openKpiGoals = new Set(openOf(GOAL_NO_KPI).flatMap((f) => goalMentioned(f.message, withoutKpi) ?? []))
  const fresh = candidates.filter((c) => {
    if (alreadyOpen.has(`${c.rule}|${c.message}`)) return false
    if (c.rule !== GOAL_NO_KPI) return true
    const goal = goalMentioned(c.message, withoutKpi)
    if (!goal || openKpiGoals.has(goal)) return false
    openKpiGoals.add(goal)
    return true
  })
  // Mục tiêu đã có KPI (hoặc đã bỏ) ⇒ đóng cờ goal_no_kpi cũ chưa "Giữ nguyên + lý do"
  const closing = openOf(GOAL_NO_KPI).filter((f) => goalMentioned(f.message, withoutKpi) === null && f.kept_reason === null)
  const uncovered = candidates.filter((c) => c.rule === GOAL_NOT_COVERED).map((c) => c.message)

  if (fresh.length === 0 && closing.length === 0) {
    return { spine_version: record.spine_version, opened: [], uncovered, skipped: false }
  }

  const nextId = nextFlagId(spine)
  const now = new Date().toISOString()
  const ops: Op[] = [
    ...closing.map((f): Op => ({ op: "set", path: `flags[id=${f.id}].resolved_at`, value: now, reason: "S-9.3: mục tiêu đã có KPI" })),
    ...fresh.map((candidate): Op => {
      const flag: Flag = {
        id: nextId(),
        level: "yellow",
        rule_id: candidate.rule,
        section_id: candidate.section,
        target_id: candidate.target,
        message: candidate.message,
        remediation_step: GOAL_VALIDATION_STEP,
        opened_at_version: record.spine_version + 1,
        resolved_at: null,
        waived_by_user: false,
        waive_reason: null,
        waived_at_version: null,
        kept_reason: null,
        kept_by: null,
        kept_at: null
      }
      return { op: "add", path: "flags[]", value: flag, reason: `S-9.3: ${candidate.rule}` }
    })
  ]

  const applied = await applyTransaction(projectId, {
    base_version: record.spine_version,
    ops,
    by: userId,
    step_id: GOAL_VALIDATION_STEP,
    reason: "S-9.3 Business Goal Validation"
  })

  return {
    spine_version: applied.spine_version,
    opened: ops.flatMap((op) => (op.op === "add" ? [(op.value as Flag).id] : [])),
    uncovered,
    skipped: false
  }
}
