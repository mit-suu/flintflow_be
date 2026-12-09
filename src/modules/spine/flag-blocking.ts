/**
 * flag-blocking.ts
 * ─────────────────────────────────────────────────────────────────
 * Một chỗ duy nhất quyết định cờ nào chặn ký baseline / gửi duyệt / phát hành (business-flow §2 "Màu cờ nói mức nghiêm
 * trọng", BR-04). Mọi cổng dùng `isBlockingFlag` thay cho tự lọc `level === "red" && resolved_at === null`.
 *
 * - Cờ đỏ do Code: chỉ gỡ bằng sửa; "Giữ nguyên + lý do" (`kept_reason`) vẫn chặn.
 * - Cờ đỏ do AI (`rule_id = ai_review`, lens mâu thuẫn, trích được hai phía): sửa, hoặc Giữ nguyên + lý do thì hết chặn;
 *   Lead thấy lý do khi duyệt, bản ký in vào phụ lục.
 * - Nghi sai nghiệp vụ: cờ vàng do AI thuộc lens mâu thuẫn (không trích đủ hai phía) hoặc `security_risk`. Không chặn,
 *   nhưng Lead phải xác nhận từng cờ trước khi duyệt baseline / gói.
 */

import type { Flag } from "./spine.types.js"

/** `rule_id` của mọi cờ do AI review đặt (S-8.4, S-9.2, Consistency Pass). */
export const AI_REVIEW_RULE = "ai_review"

/** Lens lên được cờ đỏ khi model trích được cả hai phía. */
export const CONFLICT_LENSES: ReadonlySet<string> = new Set([
  "decision_conflict",
  "assumption_conflict",
  "requirement_conflict",
  "fr_nfr_conflict",
  "source_conflict"
])

/** Lens của nhóm nghi sai nghiệp vụ: lens mâu thuẫn bị hạ vàng + rủi ro bảo mật. */
export const SUSPECTED_BUSINESS_LENSES: ReadonlySet<string> = new Set([...CONFLICT_LENSES, "security_risk"])

type FlagLike = Pick<Flag, "level" | "rule_id" | "resolved_at" | "kept_reason"> & { lens?: string | null }

/** Cờ đỏ do AI. */
export const isAiRedFlag = (f: Pick<Flag, "level" | "rule_id">): boolean => f.rule_id === AI_REVIEW_RULE && f.level === "red"

/** Cờ đang chặn: mở, đỏ, và không phải cờ đỏ do AI đã Giữ nguyên kèm lý do. */
export const isBlockingFlag = (f: FlagLike): boolean =>
  f.level === "red" && f.resolved_at === null && !(isAiRedFlag(f) && f.kept_reason !== null)

/** Cờ đỏ do AI còn mở đã Giữ nguyên kèm lý do: hiện cho Lead, in phụ lục bản ký. */
export const isKeptAiRedFlag = (f: FlagLike): boolean => isAiRedFlag(f) && f.resolved_at === null && f.kept_reason !== null

/** Cờ nghi sai nghiệp vụ còn mở: Lead xác nhận từng cờ trước khi duyệt. */
export const isSuspectedBusinessFlag = (f: FlagLike): boolean =>
  f.rule_id === AI_REVIEW_RULE && f.level === "yellow" && f.resolved_at === null && !!f.lens && SUSPECTED_BUSINESS_LENSES.has(f.lens)

export const blockingFlags = <T extends FlagLike>(flags: readonly T[]): T[] => flags.filter(isBlockingFlag)
export const keptAiRedFlags = <T extends FlagLike>(flags: readonly T[]): T[] => flags.filter(isKeptAiRedFlag)
export const suspectedBusinessFlags = <T extends FlagLike>(flags: readonly T[]): T[] => flags.filter(isSuspectedBusinessFlag)
