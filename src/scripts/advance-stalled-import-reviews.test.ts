import { describe, expect, it } from "vitest"
import { stalledImports } from "./advance-stalled-import-reviews.js"

describe("stalledImports", () => {
  it("chỉ lấy lần nhập còn dừng ở bước xác nhận cũ, kèm người tạo để chạy tiếp", () => {
    expect(
      stalledImports([
        { _id: "i1", projectId: "p1", created_by: "u1", status: "fields_review", original_name: "SRS.docx" },
        { _id: "i2", projectId: "p2", created_by: "u2", status: "gap_review", original_name: "Other.docx" }
      ])
    ).toEqual([{ import_id: "i1", project_id: "p1", user_id: "u1", name: "SRS.docx" }])
  })

  it("không còn bản ghi nào ⇒ rỗng (chạy lại an toàn)", () => {
    expect(stalledImports([])).toEqual([])
  })
})
