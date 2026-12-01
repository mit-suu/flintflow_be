import { Request, Response } from "express"
import { catchAsync } from "../../shared/utils/catch-async.js"
import { sendSuccess } from "../../shared/types/api-response.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { requireOrgId } from "../../shared/auth/org-request.js"
import * as projectDocumentService from "./project-document.service.js"
import { listSources } from "./requirement-source.service.js"
import { getProjectById } from "./project.service.js"
import * as spineRepository from "../spine/spine.repository.js"
import { precheckDocx } from "../import/docx-precheck.js"
import { referenceTokenMeta } from "./document-token-limit.js"
import { attachmentDisposition } from "../render/export.controller.js"
import { contentTypeOfExtension, openDocumentDownload } from "./project-document.storage.js"
import { pipeline } from "node:stream"

/** FLF-292: nguồn tài liệu của từng phần tử Spine (phần tử đã xoá khỏi Spine không trả về). */
export const getSources = catchAsync(async (req: Request, res: Response) => {
  const userId = req.user?.userId
  if (!userId) {
    throw new ApiError(401, "Bạn chưa đăng nhập hoặc phiên đăng nhập đã hết hạn.", "UNAUTHORIZED")
  }

  const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId
  await getProjectById(projectId, requireOrgId(req))
  const record = await spineRepository.get(projectId)
  if (!record) return sendSuccess(res, 200, { sources: [] })
  const { projectId: _projectId, ...spine } = record
  return sendSuccess(res, 200, { sources: await listSources(projectId, spine) })
})

export const uploadDocument = catchAsync(async (req: Request, res: Response) => {
  const userId = req.user?.userId
  if (!userId) {
    throw new ApiError(401, "Bạn chưa đăng nhập hoặc phiên đăng nhập đã hết hạn.", "UNAUTHORIZED")
  }

  const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId
  const file = (req as Request & { file?: Express.Multer.File }).file

  // FLF-398: lựa chọn sau `409 POSSIBLE_NEW_VERSION` — gửi kèm form (multipart): `replace_document_id` hoặc `keep_both=true`
  const body = (req.body ?? {}) as { replace_document_id?: unknown; keep_both?: unknown; kind?: unknown }
  const replaceDocumentId = typeof body.replace_document_id === "string" && body.replace_document_id.trim() ? body.replace_document_id.trim() : null
  const keepBoth = body.keep_both === true || body.keep_both === "true"
  // multer đọc tên file theo latin1 — đổi lại UTF-8 để giữ tên tiếng Việt (như `precheckDocument`)
  if (file) file.originalname = Buffer.from(file.originalname, "latin1").toString("utf8")
  const document = await projectDocumentService.uploadProjectDocument(requireOrgId(req), userId, projectId, file as Express.Multer.File, {
    replaceDocumentId,
    keepBoth
  })
  // FLF-509 (BF §3.6): người dùng chọn loại Phản hồi ngay lúc đính kèm (form `kind=feedback`)
  if (body.kind === "feedback") {
    await projectDocumentService.setProjectDocumentKind(requireOrgId(req), projectId, String(document._id), "feedback")
    document.set("kind", "feedback")
  }
  // Business-flow §3.6: file trông như SRS đính kèm ở chat / ô tham khảo ⇒ FE gợi ý (cập nhật phiên bản mới / dùng làm tham khảo)
  const precheck = file ? await precheckDocx(file.buffer, document.originalName ?? file.originalname, { projectId }).catch(() => null) : null
  return sendSuccess(res, 201, { ...document.toJSON(), precheck })
})

/** `POST /projects/precheck-docx` — hộp Tạo dự án: file ở ô tham khảo có trông như SRS không (không cần dự án, không lưu file). */
export const precheckDocument = catchAsync(async (req: Request, res: Response) => {
  const file = (req as Request & { file?: Express.Multer.File }).file
  if (!file) throw new ApiError(400, "Vui lòng chọn file để kiểm tra.", "FILE_REQUIRED")
  // multer đọc tên file theo latin1 — đổi lại UTF-8 để giữ tên tiếng Việt
  const originalName = Buffer.from(file.originalname, "latin1").toString("utf8")
  return sendSuccess(res, 200, await precheckDocx(file.buffer, originalName))
})

export const getDocuments = catchAsync(async (req: Request, res: Response) => {
  const userId = req.user?.userId
  if (!userId) {
    throw new ApiError(401, "Bạn chưa đăng nhập hoặc phiên đăng nhập đã hết hạn.", "UNAUTHORIZED")
  }

  const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId
  const orgId = requireOrgId(req)
  const role = req.orgContext?.role
  const [documents, tokenMeta, summaryEstimate] = await Promise.all([
    projectDocumentService.getProjectDocuments(orgId, projectId),
    referenceTokenMeta(orgId, projectId),
    // FLF-458: credit cần để AI đọc tài liệu tham khảo đang chờ (`summaryStatus: "pending"`) — báo trước khi xác nhận đọc
    projectDocumentService.pendingSummaryEstimate(orgId, userId, projectId, { withBalance: role === "lead" || role === "analyst" })
  ])
  return sendSuccess(res, 200, documents, { ...tokenMeta, summary_credit_estimate: summaryEstimate })
})

/**
 * FLF-458: `POST /projects/:id/documents/summarize` — xác nhận AI đọc các tài liệu tham khảo đang chờ (business-flow §3.6:
 * báo credit trước ở `GET /documents` `meta.summary_credit_estimate`, chỉ đọc sau khi người dùng xác nhận). `document_ids`
 * rỗng / không gửi ⇒ đọc hết tài liệu đang chờ của dự án.
 */
export const summarizeDocuments = catchAsync(async (req: Request, res: Response) => {
  const userId = req.user?.userId
  if (!userId) {
    throw new ApiError(401, "Bạn chưa đăng nhập hoặc phiên đăng nhập đã hết hạn.", "UNAUTHORIZED")
  }
  const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId
  const body = (req.body ?? {}) as { document_ids?: unknown }
  const documentIds = Array.isArray(body.document_ids) ? body.document_ids.filter((id): id is string => typeof id === "string") : []
  const documents = await projectDocumentService.summarizeReferenceDocuments(requireOrgId(req), userId, projectId, documentIds)
  return sendSuccess(res, 200, documents.map((d) => d.toJSON()))
})

export const deleteDocument = catchAsync(async (req: Request, res: Response) => {
  const userId = req.user?.userId
  if (!userId) {
    throw new ApiError(401, "Bạn chưa đăng nhập hoặc phiên đăng nhập đã hết hạn.", "UNAUTHORIZED")
  }

  const projectId = Array.isArray(req.params.projectId) ? req.params.projectId[0] : req.params.projectId
  const documentId = Array.isArray(req.params.documentId) ? req.params.documentId[0] : req.params.documentId
  await projectDocumentService.deleteProjectDocument(requireOrgId(req), projectId, documentId)
  return sendSuccess(res, 200, { deleted: true })
})

const paramOf = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? ""

/** FLF-509: `PATCH /projects/:id/documents/:docId/kind` — `{ kind: "reference" | "feedback" }`. */
export const setDocumentKind = catchAsync(async (req: Request, res: Response) => {
  const kind = ((req.body ?? {}) as { kind?: unknown }).kind
  const result = await projectDocumentService.setProjectDocumentKind(requireOrgId(req), paramOf(req.params.projectId), paramOf(req.params.docId), kind)
  return sendSuccess(res, 200, result)
})

/** FLF-443: `GET /projects/:id/documents/:docId/text` — chữ tài liệu tham khảo chia đoạn theo mã `D<n>-P<mm>`. */
export const getDocumentText = catchAsync(async (req: Request, res: Response) => {
  const result = await projectDocumentService.getReferenceDocumentText(requireOrgId(req), paramOf(req.params.projectId), paramOf(req.params.docId))
  return sendSuccess(res, 200, result)
})

/** FLF-443: `GET /projects/:id/documents/:docId/download` — stream file gốc từ kho lưu trữ (không bọc envelope). */
export const downloadDocument = catchAsync(async (req: Request, res: Response) => {
  const doc = await projectDocumentService.findProjectDocument(
    requireOrgId(req),
    paramOf(req.params.projectId),
    paramOf(req.params.docId),
    "originalName extension cloudinaryPublicId"
  )
  // Kho lỗi ⇒ 503 trước khi gửi bất kỳ header nào
  const download = await openDocumentDownload(doc.cloudinaryPublicId, doc.extension)

  res.status(200)
  res.setHeader("Content-Type", contentTypeOfExtension(doc.extension))
  res.setHeader("Content-Disposition", attachmentDisposition(doc.originalName))
  res.setHeader("X-Content-Type-Options", "nosniff")
  if (download.contentLength !== null) res.setHeader("Content-Length", String(download.contentLength))
  pipeline(download.stream, res, (err) => {
    download.dispose()
    if (err) {
      console.warn(`[ProjectDocument] Luồng tải bị ngắt: ${err.message}`)
      res.destroy()
    }
  })
})
