import { Router } from "express"
import * as commentController from "./comment.controller.js"
import { authMiddleware } from "../../shared/auth/auth.middleware.js"
import { requireRole } from "../../shared/auth/require-role.middleware.js"

const router = Router()

/**
 * Comment ghim vào nội dung SRS (UC-49). Mount dưới `/api/v1/projects` sau `orgGuard`; `POST /comments` và
 * `POST …/replies` nằm trong allowlist của `viewerReadOnly` (Viewer được comment, BR-27 kiểm ở service).
 *
 * @swagger
 * tags:
 *   name: Comments
 *   description: Comment ghim vào section / block của tài liệu SRS (UC-49)
 */

/**
 * @swagger
 * /api/v1/projects/{projectId}/comments:
 *   get:
 *     summary: Danh sách comment của project, cũ trước
 *     tags: [Comments]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *       - { in: query, name: status, schema: { type: string, enum: [open, all], default: open } }
 *     responses:
 *       200: { description: "`Comment[]`" }
 *       404: { description: PROJECT_NOT_FOUND }
 *   post:
 *     summary: Viết comment ghim vào section / block của phiên bản đang đọc (mọi vai trò; Viewer chỉ trên baseline)
 *     tags: [Comments]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [version, anchor, text]
 *             properties:
 *               version:
 *                 type: object
 *                 required: [source]
 *                 properties:
 *                   source: { type: string, enum: [draft, baseline] }
 *                   baseline_id: { type: string, description: "`BLnnn` hoặc `snapshot_ref`; bỏ trống ⇒ baseline mới nhất" }
 *               anchor:
 *                 type: object
 *                 required: [section_id]
 *                 properties:
 *                   section_id: { type: string, description: "`RenderedSection.id`" }
 *                   block_index: { type: integer, nullable: true, description: "chỉ số trong `section.blocks`; null = cả section" }
 *               text: { type: string, maxLength: 2000 }
 *               assignee_id: { type: string, nullable: true, description: "Chỉ Lead; người được giao là Lead/Analyst của org" }
 *               mention_ids: { type: array, maxItems: 10, items: { type: string }, description: "Thành viên org được tag @" }
 *     responses:
 *       201: { description: "`Comment`" }
 *       400: { description: "VALIDATION_ERROR · COMMENT_MENTION_INVALID · COMMENT_ASSIGNEE_INVALID" }
 *       403: { description: "COMMENT_VERSION_FORBIDDEN — Viewer comment trên bản nháp · COMMENT_ASSIGN_FORBIDDEN — không phải Lead mà gửi assignee_id" }
 *       404: { description: PROJECT_NOT_FOUND, BASELINE_NOT_FOUND }
 *       422: { description: COMMENT_ANCHOR_NOT_FOUND }
 */
router.get("/:projectId/comments", authMiddleware, commentController.listComments)
router.post("/:projectId/comments", authMiddleware, commentController.createComment)

/**
 * @swagger
 * /api/v1/projects/{projectId}/comments/{commentId}/replies:
 *   post:
 *     summary: Trả lời một comment (mọi vai trò)
 *     tags: [Comments]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *       - { in: path, name: commentId, required: true, schema: { type: string, example: CM-001 } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [text], properties: { text: { type: string, maxLength: 2000 }, mention_ids: { type: array, maxItems: 10, items: { type: string } } } }
 *     responses:
 *       201: { description: "`Comment`" }
 *       400: { description: "VALIDATION_ERROR · COMMENT_MENTION_INVALID" }
 *       404: { description: COMMENT_NOT_FOUND }
 */
router.post("/:projectId/comments/:commentId/replies", authMiddleware, commentController.replyComment)

/**
 * @swagger
 * /api/v1/projects/{projectId}/comments/{commentId}/resolve:
 *   post:
 *     summary: Kết luận một comment (Analyst, Lead) — đã sửa, hoặc giữ nguyên kèm lý do
 *     description: |
 *       Hai nhánh theo `business-flow.md §3.5`: `fixed` (đã sửa, **bắt buộc `txn`** của lượt thay đổi đã sửa, ghi sau lúc
 *       viết comment; lấy từ `GET …/fix-candidates`) hoặc `kept` (giữ nguyên, **bắt buộc lý do**) — lý do là thứ Lead
 *       đọc khi duyệt lại, nên không nhận chuỗi rỗng.
 *       Comment ghim vào mục có bước đã accepted ⇒ bước đó mở lại (`revision_requested`, UC-47).
 *       Không đổi nội dung tài liệu (BR-05).
 *     tags: [Comments]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *       - { in: path, name: commentId, required: true, schema: { type: string, example: CM-001 } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [kind]
 *             properties:
 *               kind: { type: string, enum: [fixed, kept] }
 *               reason: { type: string, description: "Bắt buộc khi `kind = kept`, tối thiểu 10 ký tự" }
 *               txn: { type: string, description: "Bắt buộc khi `kind = fixed`: `Change.txn` của lượt đã sửa" }
 *     responses:
 *       200: { description: "`Comment` kèm `resolution` (`txn`, `changed_by`, `changed_at`)" }
 *       400: { description: "VALIDATION_ERROR — giữ nguyên mà thiếu lý do · COMMENT_FIX_CHANGE_REQUIRED — đã sửa mà thiếu txn · COMMENT_FIX_CHANGE_INVALID — txn không thuộc dự án hoặc có trước comment" }
 *       403: { description: "ORG_ROLE_FORBIDDEN · COMMENT_NOT_ASSIGNEE — comment đã giao cho người khác" }
 *       404: { description: COMMENT_NOT_FOUND }
 *       409: { description: COMMENT_NOT_OPEN }
 */
router.post("/:projectId/comments/:commentId/resolve", authMiddleware, requireRole("lead", "analyst"), commentController.resolveComment)

/**
 * @swagger
 * /api/v1/projects/{projectId}/comments/{commentId}/fix-candidates:
 *   get:
 *     summary: Lượt thay đổi gắn được vào "Đã sửa" của comment (Analyst, Lead)
 *     description: |
 *       Các lượt (`txn`) có đổi nội dung, ghi sau lúc viết comment, mới trước, tối đa 20. Mỗi lượt: người sửa, giờ,
 *       số thay đổi, tối đa 3 op đầu. Rỗng ⇒ chưa có gì để gắn, chỉ còn "Giữ nguyên".
 *     tags: [Comments]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *       - { in: path, name: commentId, required: true, schema: { type: string, example: CM-001 } }
 *     responses:
 *       200: { description: "`{ txn, by: CommentPerson | null, at, count, changes: Change[] }[]`" }
 *       403: { description: ORG_ROLE_FORBIDDEN }
 *       404: { description: COMMENT_NOT_FOUND }
 */
router.get("/:projectId/comments/:commentId/fix-candidates", authMiddleware, requireRole("lead", "analyst"), commentController.listFixCandidates)

/**
 * @swagger
 * /api/v1/projects/{projectId}/comments/{commentId}/assignee:
 *   patch:
 *     summary: Lead giao / đổi / bỏ giao người xử lý comment
 *     description: |
 *       Người được giao phải là Lead/Analyst của org; comment phải còn mở. Đã giao thì chỉ người được giao hoặc Lead kết
 *       luận / chuyển CR được (403 COMMENT_NOT_ASSIGNEE). Người mới được báo `comment_assigned`.
 *     tags: [Comments]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - { in: path, name: projectId, required: true, schema: { type: string } }
 *       - { in: path, name: commentId, required: true, schema: { type: string, example: CM-001 } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [assignee_id], properties: { assignee_id: { type: string, nullable: true } } }
 *     responses:
 *       200: { description: "`Comment` kèm `assignee`" }
 *       400: { description: "VALIDATION_ERROR · COMMENT_ASSIGNEE_INVALID" }
 *       403: { description: ORG_ROLE_FORBIDDEN }
 *       404: { description: COMMENT_NOT_FOUND }
 *       409: { description: COMMENT_NOT_OPEN }
 */
router.patch("/:projectId/comments/:commentId/assignee", authMiddleware, requireRole("lead"), commentController.assignComment)

export default router
