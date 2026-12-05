/**
 * "Đã sửa" của comment phải gắn một lượt thay đổi ghi sau comment (`resolution.txn`). Test nào chỉ cần kết luận comment
 * (không kiểm luồng sửa) dùng helper này để có sẵn một lượt đổi nội dung một op, nối đúng `seq` như lượt ghi thật.
 * Luồng ghi thật (sửa qua chat từ comment ⇒ tự gắn txn) có test riêng ở `comment.int.test.ts`.
 */
import { randomUUID } from "node:crypto"
import { Change } from "../../src/modules/spine/change.model.js"
import { nextSeq } from "../../src/modules/spine/spine.repository.js"

export const recordContentTxn = async (projectId: string, by: string, at: Date = new Date(), path = "project.name"): Promise<string> => {
  const txn = randomUUID()
  await Change.create({
    projectId,
    seq: await nextSeq(projectId),
    txn,
    op: "set",
    path,
    before: "Before",
    value: "After",
    reason: "sửa theo góp ý",
    at,
    by,
    step_id: null
  })
  return txn
}
