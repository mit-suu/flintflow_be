/**
 * Phần thuần của "Xoá đoạn này": tìm khối dữ liệu của đoạn (loại + chữ chuẩn hoá + thứ tự lần xuất hiện), vị trí nguyên gốc / chỗ đặt
 * lại khi hoàn tác nhiều đoạn cùng dãy, và Spine mốc bỏ đoạn đã xoá (`withoutRemovedBlocks`). Luồng ghi DB nằm ở test tích hợp.
 */
import { describe, expect, it } from "vitest"
import { withoutRemovedBlocks } from "../render/source-fidelity.js"
import type { SectionSegments } from "../spine/segment-hash.js"
import type { CustomBlock, Spine } from "../spine/spine.types.js"
import { locateDataBlock, originalIndex, restoreIndex } from "./guidance-removal.service.js"
import type { RemovedBlock } from "./template-profile.model.js"

const para = (text: string): CustomBlock => ({ kind: "paragraph", text, rows: null, image_ref: null })
const stored = (block_id: string, text: string, section_id: string | null, kind = "paragraph") => ({ block_id, kind, text, section_id })
const removed = (index: number, over: Partial<RemovedBlock> = {}): RemovedBlock =>
  ({ id: `f-${index}`, block_id: `B${index}`, container: "segment", section_id: "fixed:1", part_index: 1, index, block: null, excerpt: "", base_source_file_ref: "r", base_source_sha256: "s", source_sha256_after: "s", active: true, created_at: new Date(), touched_at: new Date(), ...over }) as RemovedBlock

describe("locateDataBlock", () => {
  const segments: SectionSegments[] = [
    {
      section_id: "fixed:1",
      known: [],
      parts: [
        { kind: "spine", items: ["project:vision"], source_hash: "h", blocks: [para("Purpose.")], mentions: [] },
        { kind: "spine", items: [], source_hash: "h", blocks: [para("Same text."), para("Other."), para("Same text.")], mentions: [] }
      ]
    }
  ]
  const data = { spine: { custom_sections: [{ id: "CS01", heading: "Notes", level: 2, source: "import" as const, blocks: [para("Internal note."), para("Same text.")] }] }, segments, functions: [] }

  it("đoạn trùng chữ: chọn đúng lần xuất hiện thứ n trong mục", () => {
    const blocks = [stored("B1", "Purpose.", "fixed:1"), stored("B2", "Same  text.", "fixed:1"), stored("B3", "Other.", "fixed:1"), stored("B4", "Same text.", "fixed:1")]
    const second = locateDataBlock({ target: blocks[3], blocks, data })
    expect(second.slot).toMatchObject({ container: "segment", part_index: 1 })
    expect(second.at).toBe(2)
    const first = locateDataBlock({ target: blocks[1], blocks, data })
    expect(first.at).toBe(0)
  })

  it("mục riêng (section_id null) tìm trong custom_sections; không có ở đâu ⇒ chỉ có trong file", () => {
    const blocks = [stored("B9", "Internal note.", null), stored("B10", "Nowhere.", null)]
    expect(locateDataBlock({ target: blocks[0], blocks, data }).slot).toMatchObject({ container: "custom", custom_id: "CS01" })
    expect(locateDataBlock({ target: blocks[1], blocks, data }).slot).toBeNull()
  })

  it("mục cố định không có trong đoạn nguyên văn ⇒ thử mục riêng; heading / ảnh không có khối dữ liệu", () => {
    const blocks = [stored("B5", "Internal note.", "fixed:5.9"), stored("B6", "Title", "fixed:1", "heading")]
    expect(locateDataBlock({ target: blocks[0], blocks, data }).slot).toMatchObject({ container: "custom" })
    expect(locateDataBlock({ target: blocks[1], blocks, data }).slot).toBeNull()
  })

  it("nguyên văn chức năng", () => {
    const blocks = [stored("B7", "Learner enters email.", "function:@B7")]
    const fnData = { ...data, functions: [{ section_id: "function:FR-1", blocks: [para("Learner enters email.")] }] }
    expect(locateDataBlock({ target: blocks[0], blocks, data: fnData }).slot).toMatchObject({ container: "function", section_id: "function:FR-1" })
  })
})

describe("vị trí nguyên gốc / đặt lại khi nhiều đoạn cùng dãy bị xoá", () => {
  // nguyên gốc [x0, A, x1, B, x2], A = 1, B = 3
  const A = removed(1)
  const B = removed(3)
  it("originalIndex cộng lại số đoạn đang xoá đứng trước", () => {
    expect(originalIndex(0, [A, B])).toBe(0)
    expect(originalIndex(1, [A, B])).toBe(2)
    expect(originalIndex(2, [A, B])).toBe(4)
    expect(originalIndex(1, [])).toBe(1)
  })
  it("restoreIndex trừ số đoạn khác vẫn đang xoá đứng trước; không vượt quá độ dài", () => {
    expect(restoreIndex(B, [A], 3)).toBe(2)
    expect(restoreIndex(A, [B], 3)).toBe(1)
    expect(restoreIndex(B, [], 3)).toBe(3)
    expect(restoreIndex(B, [], 1)).toBe(1)
  })
})

describe("withoutRemovedBlocks", () => {
  const spine = { custom_sections: [{ id: "CS01", heading: "Notes", level: 2, source: "import", blocks: [para("Keep."), para("Guide."), para("Guide.")] }] } as unknown as Spine
  it("bỏ khối giống hệt của đoạn đang xoá (mỗi bản ghi một khối), bỏ qua bản ghi đã hoàn tác / ở nơi khác", () => {
    const out = withoutRemovedBlocks(spine, [
      { container: "custom", custom_id: "CS01", block: para("Guide."), active: true },
      { container: "custom", custom_id: "CS01", block: para("Keep."), active: false },
      { container: "segment", custom_id: undefined, block: para("Keep."), active: true }
    ])
    expect(out.custom_sections[0].blocks.map((b) => b.text)).toEqual(["Keep.", "Guide."])
    expect(spine.custom_sections[0].blocks).toHaveLength(3)
  })
  it("không có bản ghi ⇒ trả nguyên Spine", () => {
    expect(withoutRemovedBlocks(spine, [])).toBe(spine)
    expect(withoutRemovedBlocks(spine, undefined)).toBe(spine)
  })
})
