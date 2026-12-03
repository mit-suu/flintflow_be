/**
 * security-items.ts - một nguồn cho "yêu cầu bảo mật" của Spine.
 *
 * Bảo mật là thuộc tính chất lượng (`nfrs[category=security]`). Spine cũ (và file import có mục "Security") còn để bảo mật ở
 * `common_requirements` (loại thuộc `SECURITY_CATEGORIES`). Mọi chỗ cần biết "Spine có bảo mật không / in bảo mật là gì"
 * (render `slot:security`, `slotHasData`, tóm tắt mục của template-migration, cờ trống của deterministic-check) đọc qua đây,
 * để hai nguồn không bao giờ lệch nhau.
 */
import { SECURITY_CATEGORIES, commonCategoryIn } from "../render/labels.js"
import type { CommonRequirement, Nfr, Spine } from "./spine.types.js"

export interface SecurityItems {
  /** `nfrs[category=security]` - nơi ghi của dự án mới. */
  nfrs: Nfr[]
  /** `common_requirements` thuộc nhóm bảo mật (security / session / audit, kể cả chữ tự do nhận ra được) - dữ liệu cũ / file import. */
  common: CommonRequirement[]
}

type SecuritySource = { nfrs?: readonly Nfr[]; common_requirements?: readonly CommonRequirement[] }

/** Yêu cầu chung thuộc nhóm bảo mật (so sau `normalizeCommonCategory`, nên "Bảo mật" tự do cũng tính). */
export const isSecurityCommon = (c: Pick<CommonRequirement, "category">): boolean =>
  typeof c.category === "string" && commonCategoryIn(c.category, SECURITY_CATEGORIES)

export const securityItemsOf = (spine: SecuritySource): SecurityItems => ({
  nfrs: (spine.nfrs ?? []).filter((n) => n.category === "security"),
  common: (spine.common_requirements ?? []).filter(isSecurityCommon)
})

export const hasSecurityItems = (spine: Pick<Spine, "nfrs" | "common_requirements">): boolean => {
  const { nfrs, common } = securityItemsOf(spine)
  return nfrs.length + common.length > 0
}
