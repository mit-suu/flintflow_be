/**
 * Business flow §3.1 (01/12): import không còn bước xác nhận sau khi đọc nội dung. Lần nhập đang dừng ở `fields_review` (bước cũ)
 * được đẩy đi tiếp đúng như "Tiếp tục": áp phân loại chữ hướng dẫn của AI rồi tạo bản gốc / so cấu trúc đích; chỗ chưa chắc thành
 * cờ Cần xem trong workspace (`finalize-jobs.startResume`). Thiếu credit ⇒ lần đó dừng như luồng thường, người dùng nạp rồi Tiếp tục.
 *
 * Cách dùng (sao lưu DB trước - collection imported_documents, extraction_drafts, doc_blocks):
 *   npm run migrate:advance-import-reviews -- --dry-run   # mặc định: chỉ liệt kê
 *   npm run migrate:advance-import-reviews -- --apply
 *
 * Chạy lại an toàn: chỉ khớp lần nhập còn `fields_review`.
 *
 * `JOB_DRIVER=bullmq`: script chỉ đẩy job vào hàng đợi rồi chờ - phải có worker đang chạy (server hoặc tiến trình worker) thì job mới xong.
 * Xong việc script tự đóng kết nối queue / Redis và thoát (mã 0).
 */

import mongoose from "mongoose"
import { pathToFileURL } from "node:url"
import { env } from "../config/env.js"
import { closeRedis } from "../shared/queue/connection.js"
import { closeQueues, usesQueue } from "../shared/queue/job-runner.js"
import { ImportedDocument } from "../modules/import/imported-document.model.js"

export interface StalledImport {
  import_id: string
  project_id: string
  user_id: string
  name: string
}

/** Hàm thuần: lần nhập cần đẩy đi tiếp (còn `fields_review`). */
export const stalledImports = (docs: readonly { _id: unknown; projectId: unknown; created_by: unknown; status: string; original_name: string }[]): StalledImport[] =>
  docs
    .filter((d) => d.status === "fields_review")
    .map((d) => ({ import_id: String(d._id), project_id: String(d.projectId), user_id: String(d.created_by), name: d.original_name }))

const main = async (): Promise<void> => {
  const apply = process.argv.includes("--apply")
  await mongoose.connect(env.MONGO_URI)
  console.log(`🟢 Connected to MongoDB${apply ? "" : " (dry-run: không ghi, thêm --apply để chạy)"}`)
  try {
    const docs = await ImportedDocument.find({ status: "fields_review" }).select("projectId created_by status original_name").lean()
    const stalled = stalledImports(docs)
    for (const s of stalled) console.log(`- import ${s.import_id} (dự án ${s.project_id}): ${s.name}`)
    if (!apply) {
      console.log(`Sẽ đẩy đi tiếp ${stalled.length} lần nhập đang dừng ở fields_review`)
      return
    }
    const { startResume, waitForFinalize } = await import("../modules/import/finalize-jobs.js")
    let advanced = 0
    let failed = 0
    for (const s of stalled) {
      try {
        await startResume(s.project_id, s.user_id, s.import_id)
        await waitForFinalize(s.import_id)
        const after = await ImportedDocument.findById(s.import_id).select("status paused").lean()
        console.log(`  ✓ ${s.import_id}: ${after?.status}${after?.paused ? ` (dừng: ${after.paused.reason})` : ""}`)
        advanced += 1
      } catch (err) {
        failed += 1
        console.error(`  ✗ ${s.import_id}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    console.log(`Đã đẩy ${advanced} lần nhập, lỗi ${failed}`)
  } finally {
    // Driver bullmq mở queue + Redis (giữ tiến trình sống) - đóng hết; driver inline không mở gì
    if (usesQueue()) {
      await closeQueues().catch(() => undefined)
      await closeRedis().catch(() => undefined)
    }
    await mongoose.disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(() => process.exit(0)).catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })
}
