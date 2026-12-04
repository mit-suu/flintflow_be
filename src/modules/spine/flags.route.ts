import { Router } from "express"
import * as flagsController from "./flags.controller.js"
import * as pendingQueueController from "./pending-queue.controller.js"
import { authMiddleware } from "../../shared/auth/auth.middleware.js"
import { requireRole } from "../../shared/auth/require-role.middleware.js"

const router = Router()

/**
 * @swagger
 * /api/v1/projects/{projectId}/flags:
 *   get:
 *     summary: Danh sách cờ đỏ/vàng của dự án
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: projectId
 *         required: true
 *         schema:
 *           type: string
 *       - in: query
 *         name: level
 *         schema:
 *           type: string
 *           enum: [red, yellow]
 *       - in: query
 *         name: open
 *         schema:
 *           type: string
 *           enum: ["true", "false"]
 *     responses:
 *       200:
 *         description: Flag[]
 *       404:
 *         description: PROJECT_NOT_FOUND
 */
router.get("/:projectId/flags", authMiddleware, flagsController.getFlags)

/**
 * @swagger
 * /api/v1/projects/{projectId}/flags/recompute:
 *   post:
 *     summary: Chạy lại deterministic check (12 luật đỏ + 11 luật vàng) và cập nhật flags[]
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: projectId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               at_baseline:
 *                 type: boolean
 *                 description: Bật các luật gắn S-9 (unconfirmed_assumption, *_at_baseline)
 *     responses:
 *       200:
 *         description: "Flag[]; meta = { checked_at_version, opened[], resolved[], reopened[] }"
 *       409:
 *         description: SPINE_VERSION_CONFLICT
 */
router.post("/:projectId/flags/recompute", authMiddleware, flagsController.recomputeFlags)

/**
 * @swagger
 * /api/v1/projects/{projectId}/flags/{flagId}/waive:
 *   post:
 *     summary: Waive một cờ (lý do ≥ 20 ký tự; cấm array_empty, dead_reference, render_error)
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: projectId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: flagId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 minLength: 20
 *     responses:
 *       200:
 *         description: Flag đã waive
 *       400:
 *         description: VALIDATION_ERROR hoặc FLAG_NOT_WAIVABLE
 *       404:
 *         description: FLAG_NOT_FOUND
 */
router.post("/:projectId/flags/:flagId/waive", authMiddleware, flagsController.waiveFlag)

/**
 * @swagger
 * /api/v1/projects/{projectId}/flags/{flagId}/keep:
 *   post:
 *     summary: Giữ nguyên + lý do (FLF-329) — ghi lý do ≥ 20 ký tự, cờ vẫn mở và cờ đỏ vẫn chặn baseline
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: projectId
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: flagId
 *         required: true
 *         schema:
 *           type: string
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason:
 *                 type: string
 *                 minLength: 20
 *     responses:
 *       200:
 *         description: Flag kèm kept_reason / kept_by / kept_at
 *       400:
 *         description: VALIDATION_ERROR hoặc FLAG_NOT_KEEPABLE (cờ đã đóng)
 *       404:
 *         description: FLAG_NOT_FOUND
 */
router.post("/:projectId/flags/:flagId/keep", authMiddleware, flagsController.keepFlag)

/**
 * @swagger
 * /api/v1/projects/{projectId}/flags/{flagId}/acknowledge:
 *   post:
 *     summary: Lead xác nhận một cờ nghi sai nghiệp vụ trước khi duyệt baseline / phát hành (không có bản xác nhận tất cả)
 *     description: |
 *       Nhóm nghi sai nghiệp vụ = cờ vàng do AI ở lens mâu thuẫn hoặc `security_risk`. Xác nhận hết hiệu lực khi cờ đóng, khi
 *       đích của cờ đổi sau lúc xác nhận, hoặc khi một lượt ký / phát hành đã dùng nó.
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *       - { in: path, name: flagId, required: true, schema: { type: string } }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               note: { type: string, maxLength: 1000, nullable: true }
 *     responses:
 *       200: { description: "{ flag_id, user_id, note, message, at }" }
 *       400: { description: "VALIDATION_ERROR · FLAG_NOT_ACKNOWLEDGEABLE (cờ không thuộc nhóm nghi sai nghiệp vụ hoặc đã đóng)" }
 *       403: { description: "ORG_ROLE_FORBIDDEN - chỉ Lead" }
 *       404: { description: FLAG_NOT_FOUND }
 */
router.post("/:projectId/flags/:flagId/acknowledge", authMiddleware, requireRole("lead"), flagsController.acknowledgeFlag)

/**
 * @swagger
 * /api/v1/projects/{projectId}/flag-acknowledgements:
 *   get:
 *     summary: Xác nhận cờ nghi sai nghiệp vụ còn hiệu lực của phiên duyệt hiện tại
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "Acknowledgement[] { flag_id, user_id, note, message, at }" }
 */
router.get("/:projectId/flag-acknowledgements", authMiddleware, flagsController.listAcknowledgements)

/**
 * @swagger
 * /api/v1/projects/{projectId}/flags/{flagId}/keep-guidance:
 *   post:
 *     summary: Cờ Cần xem của đoạn nghi chữ hướng dẫn của mẫu - Giữ nguyên (đoạn là nội dung), không cần lý do, đóng cờ
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *       - { in: path, name: flagId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "Flag đã đóng (gọi lại trên cờ đã đóng trả cờ hiện tại)" }
 *       400: { description: "FLAG_NOT_GUIDANCE (cờ không phải đoạn nghi chữ hướng dẫn)" }
 *       404: { description: FLAG_NOT_FOUND }
 */
router.post("/:projectId/flags/:flagId/keep-guidance", authMiddleware, requireRole("lead", "analyst"), flagsController.keepGuidance)

/**
 * @swagger
 * /api/v1/projects/{projectId}/flags/{flagId}/remove-guidance:
 *   post:
 *     summary: Cờ Cần xem của đoạn nghi chữ hướng dẫn của mẫu - Xoá đoạn này (xoá thật khỏi bản làm việc, file Word, file version mới)
 *     description: Trước baseline ghi thẳng vào nội dung làm việc. Sau baseline là thay đổi hệ thống - một version số phụ kế tiếp, không change request, không dòng Record of Changes. Gọi lại trả kết quả cũ (một version).
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *       - { in: path, name: flagId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ flag, version, record_id } - flag đã đóng; version là số version thay đổi hệ thống hoặc null khi chưa có baseline; record_id dùng cho POST /guidance-removals/{recordId}/revert (nút Hoàn tác), có cả khi gọi lại" }
 *       400: { description: "FLAG_NOT_GUIDANCE (cờ không phải đoạn nghi chữ hướng dẫn)" }
 *       404: { description: FLAG_NOT_FOUND }
 *       409: { description: "GUIDANCE_NOT_REMOVABLE (đoạn trong bảng / là nguồn của phần tử đã đọc / cờ đã xử lý) · DRAFT_LOCKED (chờ Lead duyệt) · TEMPLATE_MIGRATION_APPLYING" }
 */
router.post("/:projectId/flags/:flagId/remove-guidance", authMiddleware, requireRole("lead", "analyst"), flagsController.removeGuidance)

/**
 * @swagger
 * /api/v1/projects/{projectId}/guidance-removals/{recordId}/revert:
 *   post:
 *     summary: Hoàn tác một lần Xoá đoạn chữ hướng dẫn - đoạn trở lại đúng chỗ, cờ mở lại; sau baseline là một thay đổi hệ thống nữa
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *       - { in: path, name: recordId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "{ version } - số version của thay đổi hệ thống hoặc null khi chưa có baseline; gọi lại trên lần đã hoàn tác trả kết quả cũ" }
 *       404: { description: GUIDANCE_REMOVAL_NOT_FOUND }
 *       409: { description: "GUIDANCE_REMOVAL_STALE (mẫu đã đổi sau lần xoá) · DRAFT_LOCKED · TEMPLATE_MIGRATION_APPLYING" }
 */
router.post("/:projectId/guidance-removals/:recordId/revert", authMiddleware, requireRole("lead", "analyst"), flagsController.revertGuidanceRemoval)

/**
 * @swagger
 * /api/v1/projects/{projectId}/progress:
 *   get:
 *     summary: Điểm sẵn sàng, tiến độ theo step và status tính của từng section
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: projectId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "{ readiness, progress, sections[] }"
 */
router.get("/:projectId/progress", authMiddleware, flagsController.getProgress)

/**
 * @swagger
 * /api/v1/projects/{projectId}/pending-queue:
 *   get:
 *     summary: Hàng việc chờ người quyết (giả định, ghi chú Brief, màn, cờ đỏ, nhóm cờ vàng) đã xếp thứ tự
 *     tags: [Spine]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: projectId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: "{ total, items[] } - items[]: key, kind, blocking, owner_step, section_id, entity_path, dependents, refs"
 *       403:
 *         description: ORG_ROLE_FORBIDDEN (Viewer)
 *       404:
 *         description: PROJECT_NOT_FOUND
 */
router.get("/:projectId/pending-queue", authMiddleware, requireRole("lead", "analyst"), pendingQueueController.getPendingQueue)

export default router
