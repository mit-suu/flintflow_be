/**
 * Đọc version tài liệu mode 1 (FLF-171): version mới nhất, block theo version, file theo version.
 * Ghi version mới ở finalize (0.1), C-7 (minor) và release (major).
 * Mode 1 v2 (FLF-186): mỗi version là bản **render** từ Spine — block của version đọc thẳng từ file của nó
 * (`fileBlocksOfVersion`), không còn bản sao `DocBlock` theo version.
 */

import mongoose from "mongoose"
import { DocxPackage, readBlocks, type OoxmlBlock } from "../docx-ooxml/index.js"
import { Mode1Error } from "../import/mode1.errors.js"
import { docFileStore } from "./doc-file.store.js"
import { DocVersion, type IDocVersion } from "./doc-version.model.js"
import { compareDocVersions } from "./versioning.js"

export const listDocVersions = async (projectId: string | mongoose.Types.ObjectId): Promise<IDocVersion[]> => {
  const all = await DocVersion.find({ projectId })
  return all.sort((a, b) => compareDocVersions(b.version, a.version))
}

/**
 * Như `listDocVersions` nhưng bỏ các cột nặng (`spine_snapshot` = cả tài liệu mỗi version, bản ghi thay đổi, mẫu, cache render):
 * cho chỗ chỉ cần siêu dữ liệu (gói thay đổi đọc danh sách nhiều lần mỗi request, đọc kèm snapshot làm request mất hàng chục giây).
 */
export const listDocVersionsMeta = async (projectId: string | mongoose.Types.ObjectId): Promise<IDocVersion[]> => {
  const all = await DocVersion.find({ projectId }).select("-spine_snapshot -record_snapshot -template_source -fixed_render_cache")
  return all.sort((a, b) => compareDocVersions(b.version, a.version))
}

export const latestDocVersion = async (projectId: string | mongoose.Types.ObjectId): Promise<IDocVersion | null> =>
  (await listDocVersions(projectId))[0] ?? null

/** Số version mới nhất, chỉ đọc cột `version` (không nạp file ref / snapshot) — nhãn đầu tài liệu (FLF-484). `null` ⇒ không có DocVersion (mode 2). */
export const latestDocVersionLabel = async (projectId: string | mongoose.Types.ObjectId): Promise<string | null> => {
  const all = (await DocVersion.find({ projectId }, { version: 1 }).lean()) as { version: string }[]
  return all.map((v) => v.version).sort((a, b) => compareDocVersions(b, a))[0] ?? null
}

export const requireDocVersion = async (projectId: string | mongoose.Types.ObjectId, version: string): Promise<IDocVersion> => {
  const doc = await DocVersion.findOne({ projectId, version })
  if (!doc) throw new Mode1Error("DOC_VERSION_NOT_FOUND", "Không tìm thấy phiên bản tài liệu này.")
  return doc
}

/** Block đọc từ file của version (ô bảng bỏ — text đã nằm trong khối bảng). */
export const fileBlocks = async (data: Buffer): Promise<OoxmlBlock[]> =>
  (await readBlocks(await DocxPackage.load(data))).filter((b) => b.kind !== "table_cell" && b.kind !== "table_row")

export const fileBlocksOfVersion = async (version: IDocVersion): Promise<OoxmlBlock[]> => fileBlocks(await docFileStore().load(version.file_ref))
