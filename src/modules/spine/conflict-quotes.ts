/**
 * conflict-quotes.ts
 * ─────────────────────────────────────────────────────────────────
 * Câu trích của cờ AI mâu thuẫn (FLF-528, business-flow §2): cờ đỏ lưu hai câu trích (`Flag.quotes`), mỗi câu là một phía.
 * Hai việc dựa vào chúng, không đoán theo nhật ký change:
 * - nhận diện cờ giữa các lượt chạy S-9.2 (cùng câu trích ⇒ cùng mâu thuẫn, dù model viết lại câu cờ hay đổi lens);
 * - biết một phía đã sửa: câu trích không còn trong nội dung SRS ⇒ cờ chưa giữ được đóng (khi lượt kiểm không báo lại), lý do
 *   giữ nguyên hết hiệu lực.
 *
 * Nguồn = mọi chuỗi nội dung của Spine (trừ cờ, trạng thái bước, tiến độ, section, baseline) + bản luật cả SRS
 * (`ruleDigestLines`, có dòng code tự ghép như quyền và actor của use case, model được bảo chép nguyên văn từ đó).
 */

import { normalizeQuoteText, verifyQuote } from "../../shared/ai/quote-check.js"
import type { Flag, Spine } from "./spine.types.js"

/** Field không phải nội dung SRS: chữ trong đó không làm nguồn câu trích. */
const NON_CONTENT_KEYS: ReadonlySet<string> = new Set(["progress", "steps", "flags", "sections", "baselines", "baseline_submission", "spine_version"])

const collectStrings = (value: unknown, out: string[]): string[] => {
  if (typeof value === "string") out.push(value)
  else if (Array.isArray(value)) for (const v of value) collectStrings(v, out)
  else if (value && typeof value === "object") for (const v of Object.values(value)) collectStrings(v, out)
  return out
}

/**
 * Bản luật của cả SRS, mỗi dòng một luật, viết đủ câu: NFR, quyền (vai trò ⇒ màn ⇒ thao tác), actor của use case, business rule,
 * validation, yêu cầu chung. Thứ tự này là thứ tự ưu tiên khi lượt gọi mâu thuẫn phải cắt cho vừa trần ký tự.
 */
export const ruleDigestLines = (spine: Spine): string[] => {
  const nameOf = new Map<string, string>([...spine.roles, ...spine.screens, ...spine.actors, ...spine.functions].map((e) => [e.id, e.name]))
  const label = (id: string) => nameOf.get(id) ?? id
  const nfr = spine.nfrs.map((n) => `- [NFR ${n.id}, ${n.category}] ${n.statement}${n.metric ? ` (metric: ${n.metric}${n.threshold ? ` ${n.threshold}` : ""})` : ""}`)
  const byRoleScreen = new Map<string, string[]>()
  for (const p of spine.permissions) {
    const key = `${p.role_id}|${p.screen_id}`
    byRoleScreen.set(key, [...(byRoleScreen.get(key) ?? []), p.action])
  }
  const permission = [...byRoleScreen.entries()].map(([key, actions]) => {
    const [role, screen] = key.split("|") as [string, string]
    return `- [Permission] role ${label(role)} => screen ${label(screen)} => ${actions.join(", ")}`
  })
  const useCaseActors = spine.use_cases.map(
    (u) => `- [Use case ${u.id}] ${u.name}: actors ${u.actor_ids.map(label).join(", ") || "none"}; functions ${u.function_ids.map(label).join(", ") || "none"}`
  )
  const rules = spine.business_rules.map((r) => `- [Business rule ${r.id}] ${r.statement}`)
  const validations = spine.functions.flatMap((f) => f.validations.map((v) => `- [Validation of ${f.name}] ${v.statement}`))
  const common = spine.common_requirements.map((c) => `- [Common requirement ${c.id}, ${c.category}] ${c.statement}`)
  return [...nfr, ...permission, ...useCaseActors, ...rules, ...validations, ...common]
}

/** Mọi chuỗi để kiểm câu trích của cờ mâu thuẫn trên nội dung hiện tại. */
export const conflictQuoteSources = (spine: Spine): string[] => {
  const out: string[] = []
  for (const [key, value] of Object.entries(spine)) if (!NON_CONTENT_KEYS.has(key)) collectStrings(value, out)
  return [...out, ...ruleDigestLines(spine)]
}

/**
 * Một phía của cờ đã sửa? `true` khi có câu trích đã lưu không còn trong `sources`; `false` khi mọi câu còn; `null` khi cờ không
 * lưu câu trích (cờ trước FLF-528, hoặc mọi phía chỉ nằm ở tài liệu tải lên) - người gọi tự quyết cách khác.
 */
export const conflictSideChanged = (flag: Flag, sources: readonly string[]): boolean | null => {
  const quotes = flag.quotes ?? []
  if (quotes.length === 0) return null
  return quotes.some((q) => !verifyQuote(q, sources))
}

/** Hai câu trích cùng chỉ một đoạn: sau chuẩn hoá, câu này chứa câu kia (model trích rộng / hẹp khác nhau giữa hai lượt). */
export const sameQuote = (a: string, b: string): boolean => {
  const na = normalizeQuoteText(a).replace(/^[\s"'.,;:!?()[\]-]+|[\s"'.,;:!?()[\]-]+$/g, "")
  const nb = normalizeQuoteText(b).replace(/^[\s"'.,;:!?()[\]-]+|[\s"'.,;:!?()[\]-]+$/g, "")
  return na !== "" && nb !== "" && (na.includes(nb) || nb.includes(na))
}

/** Mọi câu trích đã lưu của `flag` đều có câu tương ứng trong `quotes` (cùng mâu thuẫn). Cờ không lưu câu trích ⇒ `false`. */
export const coversQuotes = (flag: Flag, quotes: readonly string[]): boolean => {
  const stored = flag.quotes ?? []
  return stored.length > 0 && stored.every((s) => quotes.some((q) => sameQuote(s, q)))
}
