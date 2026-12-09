/**
 * flags.controller.ts
 * ─────────────────────────────────────────────────────────────────
 * GET  /projects/:projectId/flags                   danh sách cờ (lọc level/open)
 * POST /projects/:projectId/flags/recompute         chạy lại deterministic check
 * POST /projects/:projectId/flags/:flagId/waive     waive cờ vàng (lý do ≥ 20 ký tự) — cờ đỏ ⇒ FLAG_NOT_WAIVABLE (FLF-329)
 * POST /projects/:projectId/flags/:flagId/keep      giữ nguyên + lý do (FLF-329): ghi lý do, cờ vẫn mở
 * POST /projects/:projectId/flags/:flagId/keep-guidance   cờ đoạn nghi chữ hướng dẫn: Giữ nguyên (không lý do, đóng cờ)
 * POST /projects/:projectId/flags/:flagId/remove-guidance   cờ đoạn nghi chữ hướng dẫn: Xoá đoạn này (xoá thật + thay đổi hệ thống sau baseline)
 * POST /projects/:projectId/guidance-removals/:recordId/revert   hoàn tác một lần Xoá đoạn này
 * GET  /projects/:projectId/progress                readiness + tiến độ step + status từng section
 * Hợp đồng: docs/api/pipeline-contract.md.
 */

import { Request, Response } from "express"
import mongoose from "mongoose"
import { z } from "zod"
import * as spineRepository from "./spine.repository.js"
import * as flagsService from "./flags.service.js"
import type { SpineRecord } from "./spine.types.js"
// `current_step` trong `progress` là step tới lượt theo step-registry (tính ở tầng pipeline, không phải con trỏ Spine)
import { buildPipelineProgressReport } from "../pipeline/pipeline-progress.js"
import { nextStep } from "../pipeline/step-registry.js"
import { acknowledgeRequestSchema, flagsQuerySchema, keepRequestSchema, recomputeFlagsRequestSchema, waiveRequestSchema } from "../pipeline/pipeline.dto.js"
import * as acknowledgementService from "./flag-acknowledgement.service.js"
import { getProjectById } from "../project/project.service.js"
import { requireOrgId } from "../../shared/auth/org-request.js"
import { sendSuccess } from "../../shared/types/api-response.js"
import { catchAsync } from "../../shared/utils/catch-async.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { validationError } from "../../shared/utils/validation-message.js"
import { assertNotMode1 } from "../import/mode1-guard.js"
import { flow2SectionProgress } from "../import/section-progress.js"
import * as guidanceDecision from "../import/guidance-decision.service.js"
import * as guidanceRemoval from "../import/guidance-removal.service.js"
import { isViewer } from "../../shared/auth/viewer-read-scope.middleware.js"
import { viewerSpine, VIEWER_NO_STABLE_VERSION } from "../../shared/auth/viewer-spine.js"
import { viewerProgress } from "../render/viewer-projection.js"

interface Context {
  projectId: string
  userId: string
  spine: SpineRecord
  mode: string
}

const context = async (req: Request): Promise<Context> => {
  const userId = req.user?.userId
  if (!userId) throw new ApiError(401, "Bạn chưa đăng nhập hoặc phiên đăng nhập đã hết hạn.", "UNAUTHORIZED")

  const projectId = req.params.projectId as string
  if (!mongoose.isValidObjectId(projectId)) {
    throw new ApiError(404, "Không tìm thấy dự án hoặc bạn không có quyền truy cập.", "PROJECT_NOT_FOUND")
  }
  const project = await getProjectById(projectId, requireOrgId(req))
  const spine = await spineRepository.getOrCreate(projectId, { name: project.name, domain: project.domain ?? null })
  return { projectId, userId, spine, mode: project.mode ?? "fpt" }
}

const parse = <T extends z.ZodType>(schema: T, input: unknown): z.infer<T> => {
  const parsed = schema.safeParse(input)
  if (!parsed.success) throw validationError(parsed.error)
  return parsed.data
}

// Quyền sở hữu kiểm trước khi validate query/body: người ngoài không dò được DTO qua lỗi 400
export const getFlags = catchAsync(async (req: Request, res: Response) => {
  const { spine } = await context(req)
  const query = parse(flagsQuerySchema, req.query)
  const flags = flagsService.filterFlags(spine.flags, {
    ...(query.level ? { level: query.level } : {}),
    ...(query.open ? { open: query.open === "true" } : {})
  })
  return sendSuccess(res, 200, flags)
})

export const recomputeFlags = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId, spine } = await context(req)
  const body = parse(recomputeFlagsRequestSchema, req.body ?? {})
  // Không nói rõ thì suy từ chỗ đang đứng: ở S-9 thì các luật baseline PHẢI chạy. Mặc định `false` ở đây
  // làm nút Recompute không bao giờ đóng được cờ `unconfirmed_assumption` — user xác nhận hết giả định mà
  // cờ đỏ vẫn y nguyên, không còn đường nào ngoài chạy lại S-9.1.
  const result = await flagsService.recompute(projectId, {
    atBaseline: body.at_baseline ?? (nextStep(spine)?.phase === "S-9"),
    by: userId
  })
  return sendSuccess(res, 200, result.flags, {
    checked_at_version: result.checked_at_version,
    opened: result.opened,
    resolved: result.resolved,
    reopened: result.reopened
  })
})

export const waiveFlag = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId, mode } = await context(req)
  assertNotMode1(mode, "waive") // G5 + mode 1 v3: cờ chỉ đóng bằng change request
  const body = parse(waiveRequestSchema, req.body)
  const flag = await flagsService.waive(projectId, req.params.flagId as string, body.reason, userId)
  return sendSuccess(res, 200, flag)
})

/** FLF-329: "Giữ nguyên + lý do" — ghi lý do, cờ vẫn mở. Mọi chế độ, mọi mức cờ. */
export const keepFlag = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await context(req)
  const body = parse(keepRequestSchema, req.body)
  const flag = await flagsService.keep(projectId, req.params.flagId as string, body.reason, userId)
  return sendSuccess(res, 200, flag)
})

/** Lead xác nhận đã đọc một cờ nghi sai nghiệp vụ trước khi duyệt (business-flow §2). Route gắn `requireRole("lead")`. */
export const acknowledgeFlag = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await context(req)
  const body = parse(acknowledgeRequestSchema, req.body ?? {})
  const ack = await acknowledgementService.acknowledge(projectId, req.params.flagId as string, userId, body.note ?? null)
  return sendSuccess(res, 200, ack)
})

/** Xác nhận còn hiệu lực của phiên duyệt hiện tại (FE đánh dấu cờ đã xác nhận). */
export const listAcknowledgements = catchAsync(async (req: Request, res: Response) => {
  const { projectId, spine } = await context(req)
  const valid = await acknowledgementService.validAcknowledgements(projectId, spine)
  return sendSuccess(res, 200, [...valid.values()])
})

/** Cờ Cần xem của đoạn nghi chữ hướng dẫn (BF §3.1.1): Giữ nguyên = đoạn là nội dung, không hỏi lý do, đóng cờ. */
export const keepGuidance = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await context(req)
  const flag = await guidanceDecision.keepGuidance(projectId, req.params.flagId as string, userId)
  return sendSuccess(res, 200, flag)
})

/** Cờ Cần xem của đoạn nghi chữ hướng dẫn: Xoá đoạn này = xoá thật khỏi tài liệu; sau baseline là thay đổi hệ thống (một version, không change request). */
export const removeGuidance = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await context(req)
  const result = await guidanceRemoval.removeGuidance(projectId, req.params.flagId as string, userId)
  return sendSuccess(res, 200, result)
})

/** Hoàn tác một lần Xoá đoạn này: đoạn trở lại đúng chỗ, cờ mở lại; sau baseline là một thay đổi hệ thống nữa. */
export const revertGuidanceRemoval = catchAsync(async (req: Request, res: Response) => {
  const { projectId, userId } = await context(req)
  const result = await guidanceRemoval.revertGuidanceRemoval(projectId, req.params.recordId as string, userId)
  return sendSuccess(res, 200, result)
})

export const getProgress = catchAsync(async (req: Request, res: Response) => {
  if (isViewer(req)) {
    const userId = req.user?.userId
    if (!userId) throw new ApiError(401, "Bạn chưa đăng nhập hoặc phiên đăng nhập đã hết hạn.", "UNAUTHORIZED")
    const projectId = req.params.projectId as string
    if (!mongoose.isValidObjectId(projectId)) throw new ApiError(404, "Không tìm thấy dự án hoặc bạn không có quyền truy cập.", "PROJECT_NOT_FOUND")
    const project = await getProjectById(projectId, requireOrgId(req))
    try {
      const stable = await viewerSpine(projectId)
      return sendSuccess(res, 200, viewerProgress(buildPipelineProgressReport(stable, [])))
    } catch (err) {
      if (err instanceof ApiError && err.code === VIEWER_NO_STABLE_VERSION) {
        return sendSuccess(res, 200, viewerProgress(buildPipelineProgressReport(spineRepository.createEmptySpine({ name: project.name, domain: project.domain ?? null }), [])))
      }
      throw err
    }
  }
  const { projectId, spine } = await context(req)
  const changes = await spineRepository.listChanges(projectId)
  const report = buildPipelineProgressReport(spine, changes)
  // FLF-461: chế độ 3/4 đếm mục còn cần xử lý
  const sectionProgress = await flow2SectionProgress(projectId)
  return sendSuccess(res, 200, sectionProgress ? { ...report, section_progress: sectionProgress } : report)
})
