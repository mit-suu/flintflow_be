import type { Request } from "express"
import { ApiError } from "../utils/api-error.js"
import type { OrgRole } from "../../modules/organization/membership.model.js"

/**
 * Org đang mở của request (task-26 Pha 4). `orgContext` đã gắn nó ở tầng app cho mọi route tài nguyên
 * của org, nên thiếu ở đây là lỗi cấu hình route chứ không phải lỗi người dùng — ném 500 để lộ ra ngay
 * thay vì âm thầm cho qua bằng một giá trị rỗng.
 */
export const requireOrgId = (req: Request): string => {
  const orgId = req.orgContext?.orgId
  if (!orgId) throw new ApiError(500, "Hệ thống gặp lỗi khi xử lý yêu cầu. Vui lòng thử lại sau.", "ORG_CONTEXT_MISSING")
  return orgId
}

/** Vai trò trong org đang mở; thiếu là lỗi cấu hình route như `requireOrgId`. */
export const requireOrgRole = (req: Request): OrgRole => {
  const role = req.orgContext?.role
  if (!role) throw new ApiError(500, "Hệ thống gặp lỗi khi xử lý yêu cầu. Vui lòng thử lại sau.", "ORG_CONTEXT_MISSING")
  return role
}
