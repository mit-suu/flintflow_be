/**
 * FLF-545: phần tử "của file" khi dự án upload chưa có snapshot `imported` — chế độ 3/4 không bao giờ có bản 0.1 nên không
 * được suy từ Spine hiện tại (phần AI soạn ở Luồng 2 sẽ bị coi là của file và mất class / sequence / activity).
 */
import { describe, it, expect } from "vitest"
import { fileIdsFrom } from "./render-context.js"

const spine = { use_cases: [{ id: "UC02" }, { id: "UC01" }], entities: [{ id: "E01" }], functions: [{ id: "F02" }, { id: "F01" }] }

describe("fileIdsFrom", () => {
  it("dự án không import ⇒ không lọc", () => {
    expect(fileIdsFrom({ importDoc: null, spine })).toBeUndefined()
  })

  it("chế độ 3/4 có danh sách chụp lúc vào incomplete ⇒ dùng danh sách, không dùng Spine hiện tại", () => {
    const importDoc = { status: "drafting", file_element_ids: { use_cases: [], entities: [], functions: ["F01"] } }
    expect(fileIdsFrom({ importDoc, spine })).toEqual({ useCases: [], entities: [], functions: ["F01"] })
  })

  it("đổi nhãn đọc lại (incomplete ⇒ extracting ⇒ baselining) ⇒ Spine hiện tại thắng danh sách cũ: phần tử mới đọc cũng là của file", () => {
    const importDoc = { status: "baselining", file_element_ids: { use_cases: ["UC01"], entities: [], functions: [] } }
    expect(fileIdsFrom({ importDoc, spine })).toEqual({ useCases: ["UC01", "UC02"], entities: ["E01"], functions: ["F01", "F02"] })
  })

  it("upload mới nhất bị từ chối ở preflight ⇒ không coi Spine hiện tại là của file", () => {
    expect(fileIdsFrom({ importDoc: { status: "preflight_rejected", file_element_ids: null }, spine })).toBeUndefined()
  })

  it("import đang chạy (chế độ 1 vẽ hình trước lúc tạo 0.1) ⇒ mọi phần tử của Spine hiện tại", () => {
    for (const status of ["parsing", "extracting", "baselining"]) {
      expect(fileIdsFrom({ importDoc: { status, file_element_ids: null }, spine }), status).toEqual({ useCases: ["UC01", "UC02"], entities: ["E01"], functions: ["F01", "F02"] })
    }
  })

  it("dự án chế độ 3/4 từ trước khi có danh sách ⇒ không lọc (vẽ như trước khi có luật)", () => {
    for (const status of ["incomplete", "reviewing", "drafting"]) {
      expect(fileIdsFrom({ importDoc: { status, file_element_ids: null }, spine }), status).toBeUndefined()
    }
  })
})
