import { Router } from "express"
import * as crController from "./change-request.controller.js"
import { authMiddleware } from "../../shared/auth/auth.middleware.js"

const router = Router()

/**
 * @swagger
 * tags:
 *   name: Change requests (mode 1)
 *   description: Sửa SRS đã có baseline qua change request — làm rõ, tìm vị trí + khoá, đề xuất, kiểm, duyệt, ghi Track Changes (FLF-171)
 *
 * components:
 *   parameters:
 *     Mode1ProjectId: { in: path, name: projectId, required: true, schema: { type: string } }
 *     CrId: { in: path, name: crId, required: true, schema: { type: string, example: CR-001 } }
 *   responses:
 *     CrDetail:
 *       description: "`{ change_request, locations, groups, pending_questions }` — xem import-change-contract.md"
 */

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests:
 *   post:
 *     summary: Tạo change request (UC-48, nút 3.1) — cần baseline v0; source + requester bắt buộc
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title, description, source, requester]
 *             properties:
 *               title: { type: string }
 *               description: { type: string }
 *               source:
 *                 type: object
 *                 required: [kind]
 *                 properties:
 *                   kind: { type: string, enum: [stakeholder_email, meeting_minutes, gap_report, reupload, viewer_comment, verbal, chat] }
 *                   ref: { type: string, nullable: true }
 *                   note: { type: string, nullable: true }
 *               requester: { type: string }
 *               preview_id: { type: string }
 *               materials:
 *                 type: array
 *                 maxItems: 5
 *                 description: "Mode 1 v3 phase 7 — đoạn văn bản nguồn dán ở 3.1; file upload sau qua /materials"
 *                 items: { type: object, required: [name, text], properties: { name: { type: string }, text: { type: string } } }
 *               flag_ids:
 *                 type: array
 *                 minItems: 1
 *                 maxItems: 50
 *                 description: "FLF-445 — nhóm cờ mở CR này sửa; phần tử / mục của cờ thành đích C-3"
 *                 items: { type: string }
 *     responses:
 *       201: { $ref: '#/components/responses/CrDetail' }
 *       400: { description: "CR_SOURCE_REQUIRED, VALIDATION_ERROR, FLAG_NOT_OPEN" }
 *       404: { description: FLAG_NOT_FOUND }
 *       409: { description: "CR_REQUIRES_BASELINE, PACKAGE_PENDING, CR_OWN_OPEN" }
 *   get:
 *     summary: Danh sách change request, mới nhất trước
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - { in: query, name: status, schema: { type: string } }
 *     responses:
 *       200: { description: "`ChangeRequest[]`" }
 */
router.post("/:projectId/change-requests", authMiddleware, crController.createCr)
router.get("/:projectId/change-requests", authMiddleware, crController.listCrs)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/pending-sections:
 *   get:
 *     tags: [Change request]
 *     summary: BF §3.2 — mục đang có bản sửa chưa xác nhận (CR chưa đóng), ai giữ
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *     responses:
 *       200: { description: "`PendingSection[]` — { section_id, title, items[{ cr_id, who }] }" }
 */
router.get("/:projectId/change-requests/pending-sections", authMiddleware, crController.listPendingSections)

/**
 * @swagger
 * /api/v1/projects/{projectId}/flags/{flagId}/related:
 *   get:
 *     tags: [Change request]
 *     summary: Chỗ liên quan của một cờ trước khi tạo CR - phần tử bị cờ + chỗ tham chiếu / nhắc tên (tất định, không credit)
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - { in: path, name: flagId, required: true, schema: { type: string } }
 *     responses:
 *       200: { description: "`{ flag_id, target, locations[{ path, section_id, is_target }] }`" }
 *       404: { description: FLAG_NOT_FOUND }
 */
router.get("/:projectId/flags/:flagId/related", authMiddleware, crController.flagRelatedLocations)

/**
 * @swagger
 * /api/v1/projects/{projectId}/documents/{documentId}/extract:
 *   post:
 *     summary: FLF-338 §3.6.1 — AI rút danh sách yêu cầu từ tài liệu tham khảo (một lượt EXTRACT_REQUIREMENTS, báo credit trước ở FE)
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - { in: path, name: documentId, required: true, schema: { type: string } }
 *     responses:
 *       201: { description: "`extractionSchema` — items[] kèm nhãn, mã đoạn, trích dẫn, nhóm, câu hỏi" }
 *       402: { description: EXTRACTION_INSUFFICIENT_CREDIT }
 *       409: { description: EXTRACTION_ALREADY_APPROVED }
 *       422: { description: EXTRACTION_DOCUMENT_UNREADABLE }
 *   get:
 *     summary: FLF-338 — danh sách rút hiện có của tài liệu (null nếu chưa rút)
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200: { description: "`extractionSchema` hoặc null" }
 */
router.post("/:projectId/documents/:documentId/extract", authMiddleware, crController.extractRequirements)
router.get("/:projectId/documents/:documentId/extract", authMiddleware, crController.getExtraction)

/**
 * @swagger
 * /api/v1/projects/{projectId}/documents/{documentId}/extract/estimate:
 *   get:
 *     summary: FLF-449 — số lô + credit dự kiến của lượt rút yêu cầu (tài liệu dài chia lô, mỗi lô một lượt AI)
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200: { description: "`extractionEstimateSchema` { batches, credits, cost_per_batch }" }
 *       404: { description: DOCUMENT_NOT_FOUND }
 */
router.get("/:projectId/documents/:documentId/extract/estimate", authMiddleware, crController.estimateExtraction)

/**
 * @swagger
 * /api/v1/projects/{projectId}/documents/{documentId}/extract/approve:
 *   post:
 *     summary: FLF-338 — BA duyệt danh sách (tick / bỏ + lý do / trả lời câu hỏi / tách nhóm) ⇒ mỗi nhóm một change request, mục trùng thành nguồn của phần tử
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [requester, decisions]
 *             properties:
 *               requester: { type: string }
 *               decisions: { type: array, items: { type: object } }
 *     responses:
 *       200: { description: "`extractionSchema` (status approved, items[].cr_id)" }
 *       400: { description: "EXTRACTION_DECISION_INVALID (meta.item_ids)" }
 *       409: { description: EXTRACTION_ALREADY_APPROVED / PACKAGE_PENDING / CR_REQUIRES_BASELINE }
 */
router.post("/:projectId/documents/:documentId/extract/approve", authMiddleware, crController.approveExtraction)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}:
 *   get:
 *     summary: Chi tiết change request — vị trí, đề xuất, kết quả kiểm, group
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       404: { description: CR_NOT_FOUND }
 */
router.get("/:projectId/change-requests/:crId", authMiddleware, crController.getCr)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/clarify:
 *   post:
 *     summary: AI làm rõ CR (C-2, nút 3.2) — mơ hồ ⇒ awaiting_answers kèm câu hỏi; rõ ⇒ impact_review
 *     description: Hết credit / lỗi AI ⇒ `paused`, gọi `/resume`.
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: CR_INVALID_TRANSITION }
 * /api/v1/projects/{projectId}/change-requests/{crId}/answers:
 *   post:
 *     summary: Trả lời câu hỏi làm rõ rồi chạy lại C-2 (UC-49, nút 3.3)
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [answers]
 *             properties:
 *               answers: { type: array, items: { type: string }, description: "Được để trống (= chưa biết — mode 1 v3 phase 7)" }
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       400: { description: VALIDATION_ERROR (số câu trả lời khác số câu hỏi) }
 *       409: { description: CR_INVALID_TRANSITION }
 * /api/v1/projects/{projectId}/change-requests/{crId}/impact:
 *   post:
 *     summary: Tìm vị trí ảnh hưởng + khoá phần tử Spine (C-3, nút 3.4–3.5) — tất định
 *     description: "Mode 1 v2 — vị trí là phần tử Spine: đích C-2 + phần tử tham chiếu tới nó, phần tử nhắc mã/tên của đích, từ khoá."
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: "CR_INVALID_TRANSITION" }
 * /api/v1/projects/{projectId}/change-requests/{crId}/propose:
 *   post:
 *     summary: AI đề xuất edit / comment / not_related cho từng vị trí (C-4, nút 3.6), gom change group
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: CR_INVALID_TRANSITION }
 * /api/v1/projects/{projectId}/change-requests/{crId}/verify:
 *   post:
 *     summary: Kiểm đề xuất (C-5, nút 3.7–3.8) — code chặn + AI consistency (vàng)
 *     description: Trượt ⇒ `proposing` (AI làm lại, ≤ 2 lần) hoặc `manual_fix`.
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: CR_INVALID_TRANSITION, CR_VALUE_CHANGED }
 * /api/v1/projects/{projectId}/change-requests/{crId}/submit:
 *   post:
 *     summary: Nộp CR để duyệt (UC-51, nút 3.11)
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: "CR_LOCATION_UNCONCLUDED (`meta.location_ids`), CR_INVALID_TRANSITION" }
 * /api/v1/projects/{projectId}/change-requests/{crId}/revise:
 *   post:
 *     summary: Sửa lại CR khi mọi group bị từ chối — khoá lại phần tử, về proposing (UC-52)
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: CR_INVALID_TRANSITION }
 * /api/v1/projects/{projectId}/change-requests/{crId}/resume:
 *   post:
 *     summary: Tiếp tục bước AI đang dừng — clarifying / proposing / verifying (UC-75)
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: CR_INVALID_TRANSITION }
 */
/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/materials:
 *   post:
 *     summary: "Đính kèm tài liệu bổ sung (mode 1 v3 phase 7) — dán chữ (JSON) hoặc upload file (multipart `file`)"
 *     description: |
 *       Chỉ khi CR ở `draft` hoặc `awaiting_answers` (trước 3.4). .docx/.pdf/.txt/.md tách chữ tại chỗ; ảnh PNG/JPEG
 *       nhờ Gemini chép chữ + mô tả (`cr_material_image`, 1 credit). Chỉ lưu chữ (≤ 20 000 ký tự, dài hơn thì cắt).
 *       Tối đa 10 tài liệu/CR. Chữ này đi vào ngữ cảnh 3.2, 3.6, 3.9.
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [name, text], properties: { name: { type: string }, text: { type: string } } }
 *         multipart/form-data:
 *           schema: { type: object, required: [file], properties: { file: { type: string, format: binary } } }
 *     responses:
 *       201: { $ref: '#/components/responses/CrDetail' }
 *       402: { description: INSUFFICIENT_CREDIT (ảnh) }
 *       409: { description: CR_INVALID_TRANSITION, CR_MATERIAL_LIMIT }
 *       422: { description: CR_MATERIAL_UNSUPPORTED, CR_MATERIAL_EMPTY }
 *       502: { description: AI_PROVIDER_ERROR (ảnh) }
 * /api/v1/projects/{projectId}/change-requests/{crId}/materials/{mid}:
 *   delete:
 *     summary: Xoá tài liệu bổ sung (mode 1 v3 phase 7) — cùng điều kiện trạng thái như khi thêm
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *       - { in: path, name: mid, required: true, schema: { type: string, example: M01 } }
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       404: { description: CR_MATERIAL_NOT_FOUND }
 *       409: { description: CR_INVALID_TRANSITION }
 */
/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/amend:
 *   post:
 *     summary: "Gộp thêm một lệnh sửa vào CR chưa nộp (mode 1 v3 phase 8 — chat)"
 *     description: |
 *       Ở draft ⇒ chỉ ghi lại. Ở impact_review / proposing / verifying / manual_fix / ready_to_submit ⇒ quay lại làm rõ (3.2):
 *       khoá, vị trí và đề xuất đã có giữ nguyên; tìm vị trí (3.4) chỉ cộng thêm phần tử mới. Tối đa 3 vòng hỏi mỗi lần gộp.
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [instruction], properties: { instruction: { type: string } } }
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: CR_INVALID_TRANSITION (đang chờ trả lời / đã nộp / đã đóng) }
 */
router.post("/:projectId/change-requests/:crId/amend", authMiddleware, crController.amend)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/messages:
 *   post:
 *     summary: "Tin nhắn trong lúc CR mở (FLF-375, FLF-546): AI chat đọc ý định - trả lời vòng hỏi đang chờ ⇒ lưu câu trả lời tự do + chạy lại C-2; lệnh sửa ⇒ gộp vào CR như /amend; câu hỏi ⇒ AI trả lời từ SRS + trạng thái CR"
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [text], properties: { text: { type: string }, language: { type: string, enum: [vi, en] }, location_id: { type: string, description: "Phần đề xuất đang chọn: lệnh sửa ⇒ soạn lại đúng phần đó" } } }
 *     responses:
 *       200: { description: "CrDetail + message { kind: clarified } | { kind: amended } | { kind: redrafted, location_id } | { kind: answer, reply }" }
 *       502: { description: AI lỗi / không đủ credit - gửi lại (không có luật từ khoá dự phòng) }
 */
router.post("/:projectId/change-requests/:crId/messages", authMiddleware, crController.message)

router.post("/:projectId/change-requests/:crId/materials", authMiddleware, crController.receiveMaterial, crController.addCrMaterial)
router.delete("/:projectId/change-requests/:crId/materials/:mid", authMiddleware, crController.deleteCrMaterial)

router.post("/:projectId/change-requests/:crId/clarify", authMiddleware, crController.clarify)
router.post("/:projectId/change-requests/:crId/answers", authMiddleware, crController.answers)
router.post("/:projectId/change-requests/:crId/impact", authMiddleware, crController.impact)
router.post("/:projectId/change-requests/:crId/propose", authMiddleware, crController.propose)
router.post("/:projectId/change-requests/:crId/verify", authMiddleware, crController.verify)
router.post("/:projectId/change-requests/:crId/submit", authMiddleware, crController.submit)
router.post("/:projectId/change-requests/:crId/revise", authMiddleware, crController.revise)
router.post("/:projectId/change-requests/:crId/resume", authMiddleware, crController.resume)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/locations/{locId}:
 *   patch:
 *     summary: "Quyết định một chỗ (UC-81): chấp nhận đề xuất AI, hoặc giữ nguyên / bỏ + lý do. FLF-375: không nhận nội dung tự gõ"
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *       - { in: path, name: locId, required: true, schema: { type: string, example: L001 } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               conclusion: { type: string, enum: [edit, comment, not_related] }
 *               reason: { type: string, description: "Bắt buộc khi not_related (giữ nguyên / bỏ)" }
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       400: { description: "VALIDATION_ERROR — gửi new_value / spine_ops / comment_text (đã bỏ sửa tay, FLF-375)" }
 *       404: { description: CR_LOCATION_NOT_FOUND }
 *       409: { description: "CR_INVALID_TRANSITION, CR_NO_PROPOSAL (chấp nhận khi AI chưa soạn)" }
 */
router.patch("/:projectId/change-requests/:crId/locations/:locId", authMiddleware, crController.updateLocation)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/locations/{locId}/diagram-preview.png:
 *   get:
 *     summary: "§4.13 — PNG sơ đồ FlintFlow sẽ thay ảnh gốc ở vị trí sơ đồ gốc, vẽ từ dữ liệu sau CR (chạy khô, không ghi, không gọi AI)"
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *       - { in: path, name: locId, required: true, schema: { type: string } }
 *       - { in: query, name: kind, required: true, schema: { type: string, enum: [context, usecase, screen_flow, erd, sequence, activity, deployment] } }
 *       - { in: query, name: owner, schema: { type: string }, description: "Chủ của sơ đồ gắn phần tử (sequence ⇒ function, activity ⇒ use case)" }
 *       - { in: query, name: part, schema: { type: integer, default: 0 }, description: "Phần thứ mấy (use case tách theo feature); tổng số phần ở header X-Diagram-Parts" }
 *       - { in: query, name: variant, schema: { type: string, enum: [after, original, at_proposal, current], default: after }, description: "original = ảnh gốc của file ở khối đó; at_proposal = hình lúc AI soạn (bản chụp trong xung đột); current = hình hiện tại (ảnh gốc, hoặc sơ đồ vẽ từ dữ liệu hiện tại)" }
 *       - { in: query, name: slot, schema: { type: string }, description: "FLF-511: khoá chỗ `<custom_id>:<thứ tự>` lấy từ `diagram_slots[].slot` của vị trí. Có ⇒ ảnh gốc / hình sau CR của đúng chỗ đó; `parts` = số phần của chỗ. Không có ⇒ khối đầu tiên khớp (loại, chủ)" }
 *     responses:
 *       200: { description: "image/png | image/jpeg; header X-Diagram-Parts = số phần" }
 *       404: { description: "CR_LOCATION_NOT_FOUND (vị trí không giữ ảnh gốc loại đó), DIAGRAM_PREVIEW_FAILED (không có dữ liệu để vẽ / không đọc được ảnh gốc)" }
 *       422: { description: "DIAGRAM_PREVIEW_FAILED — máy chủ vẽ hình chưa sẵn sàng / sơ đồ lỗi bố cục" }
 */
router.get("/:projectId/change-requests/:crId/locations/:locId/diagram-preview.png", authMiddleware, crController.locationDiagramPreview)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/document-diff:
 *   get:
 *     summary: "FLF-495 (#23b) — đề xuất của CR tô lên tài liệu: các mục có thay đổi, block đầy đủ của bản sau CR kèm `change` (chạy khô, chỉ đọc, không gọi AI, không vẽ hình)"
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     responses:
 *       200:
 *         description: "{ cr_id, spine_version, change_count, sections[] } - mỗi mục { id, number, heading, level, change, blocks[] }; block { block, change, before?, location_id?, rows?, items? }"
 *       404: { description: "Không thấy CR / dự án (SPINE_NOT_FOUND khi chưa có dữ liệu tài liệu)" }
 */
router.get("/:projectId/change-requests/:crId/document-diff", authMiddleware, crController.documentDiff)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/locations/{locId}/owner-step-draft:
 *   post:
 *     summary: "Soạn lại đề xuất một vị trí theo hướng của BA (BPMN 3.9; phase 8: nút \"Sửa lại\" trong chat) — skill step sở hữu (nếu có), chỉ ghi đề xuất (manual = true); ready_to_submit ⇒ verifying"
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *       - { in: path, name: locId, required: true, schema: { type: string, example: L001 } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [instruction]
 *             properties:
 *               instruction: { type: string, example: "Giữ ngưỡng 1 giây nhưng thêm điều kiện 95% request" }
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       402: { description: INSUFFICIENT_CREDIT }
 *       404: { description: CR_LOCATION_NOT_FOUND }
 *       409: { description: "CR_INVALID_TRANSITION (CR không ở proposing / verifying / manual_fix / ready_to_submit)" }
 *       502: { description: AI_PROVIDER_ERROR }
 */
router.post("/:projectId/change-requests/:crId/locations/:locId/owner-step-draft", authMiddleware, crController.ownerStepDraft)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/groups/{gid}/decision:
 *   post:
 *     summary: Duyệt / từ chối một change group (UC-52, nút 3.12–3.14)
 *     description: |
 *       Group bị từ chối mở khoá ngay. Group cuối được quyết mà có group duyệt ⇒ ghi Track Changes + comment
 *       (author = mã CR) thành version minor mới, CR `written` kèm `result_doc_version`.
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *       - { in: path, name: gid, required: true, schema: { type: string, example: G01 } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [decision, base_version]
 *             properties:
 *               decision: { type: string, enum: [approved, rejected] }
 *               reason: { type: string, description: Bắt buộc ≥ 10 ký tự khi từ chối }
 *               base_version: { type: integer }
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       404: { description: CR_GROUP_NOT_FOUND }
 *       409: { description: CR_INVALID_TRANSITION, CR_VALUE_CHANGED, SPINE_VERSION_CONFLICT }
 */
router.post("/:projectId/change-requests/:crId/groups/:gid/decision", authMiddleware, crController.decision)

/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/close:
 *   post:
 *     summary: Đóng CR sau khi mọi group bị từ chối (nút 3.13) ⇒ rejected
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, minLength: 10 } } }
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: CR_INVALID_TRANSITION }
 * /api/v1/projects/{projectId}/change-requests/{crId}/cancel:
 *   post:
 *     summary: Huỷ CR (UC-53, nút 3.10) ⇒ cancelled, mở khoá phần tử — được cả khi đang paused
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [reason], properties: { reason: { type: string, minLength: 10 } } }
 *     responses:
 *       200: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: CR_INVALID_TRANSITION }
 */
router.post("/:projectId/change-requests/:crId/close", authMiddleware, crController.close)
/**
 * @swagger
 * /api/v1/projects/{projectId}/change-requests/{crId}/revert:
 *   post:
 *     summary: Hoàn tác một CR đã ghi = tạo CR mới (nguồn revert) dựng từ giá trị trước của các thay đổi, rồi kiểm C-5
 *     tags: [Change requests (mode 1)]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - $ref: '#/components/parameters/Mode1ProjectId'
 *       - $ref: '#/components/parameters/CrId'
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, required: [requester], properties: { requester: { type: string } } }
 *     responses:
 *       201: { $ref: '#/components/responses/CrDetail' }
 *       409: { description: "CR_REVERT_NOT_WRITTEN, CR_REVERT_NOTHING, CR_OWN_OPEN, PACKAGE_PENDING" }
 */
router.post("/:projectId/change-requests/:crId/revert", authMiddleware, crController.revertCr)
router.post("/:projectId/change-requests/:crId/cancel", authMiddleware, crController.cancel)

export default router
