/** FLF-551: sửa theo dòng cho mục riêng dài - bảng thông báo 203 dòng không sửa được vì nội dung gửi AI bị cắt. */
import { describe, expect, it } from "vitest"
import { ActionType } from "../../shared/ai/ai-action.types.js"
import { crProposeSchema, parseResponse, type CrProposeOutput } from "../../shared/ai/response-parser.js"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { CustomBlock, Spine } from "../spine/spine.types.js"
import { applyBlockEdits, blocksPromptText, columnNames, isLongSection, type BlockEdit } from "./block-edits.js"
import type { IChangeLocation } from "./change-location.model.js"
import type { IChangeRequest } from "./change-request.model.js"
import { checkOldValueLeft } from "./old-value-left.js"
import { applyProposal, locationPromptText, opsOfProposal, proposeBatches, rowRelevance } from "./propose.service.js"
import { elementValue, valueText } from "./spine-location.js"
import { changedLines, checkLocation, consistencyEditsText } from "./verify.service.js"

const PATH = "custom_sections[id=CS63]"
const HEADER = ["Code", "Type", "Context", "Text", "Functions"]
const special: Record<number, string[]> = {
  7: ["ATT-003", "Error", "When attendance is submitted after the 24-hour edit window has passed", "The 24-hour edit window for this slot has closed. Your marks are kept as a draft.", "Record Attendance"],
  90: ["ATT-010", "Error", "When the 24-hour edit window has passed before the change is saved", "The 24-hour edit window for this slot has closed, so this change was not saved.", "Edit Attendance Record"]
}
/** 203 dòng (kể cả tiêu đề), cỡ chữ như bảng thật. */
const bigTable = (rows = 203): CustomBlock => ({
  kind: "table",
  text: "",
  image_ref: null,
  rows: [HEADER, ...Array.from({ length: rows - 1 }, (_, k) => special[k + 1] ?? [`MSG-${k + 1}`, "Warning", `When the user leaves the required field number ${k + 1} empty on the form`, `Field ${k + 1} is required. Fill it in and submit the form again to continue.`, "Submit Form"])]
})
const paragraph = (text: string): CustomBlock => ({ kind: "paragraph", text, rows: null, image_ref: null })
const spineWith = (blocks: CustomBlock[]): Spine => {
  const s = createEmptySpine({ name: "FAP" })
  s.custom_sections.push({ id: "CS63", heading: "", level: 2, source: "import", blocks } as never)
  return s
}
const FIX: BlockEdit[] = [7, 90].flatMap((row) =>
  ([2, 3] as const).map((c) => ({ op: "set_cell" as const, block: 1, row, column: HEADER[c], old: special[row][c], new: special[row][c].replace("24-hour", "36-hour") }))
)
const loc = (over: Partial<IChangeLocation> = {}): IChangeLocation =>
  ({ location_id: "L001", path: PATH, section_id: "custom:CS63", found_by: ["keyword"], entity_paths: [], verify: null, conclusion: null, proposal: null, manual: false, redo_count: 0, kept_violations: [], ...over }) as unknown as IChangeLocation
const cr = { cr_id: "CR-002", title: "Đổi khung sửa điểm danh", description: "Đổi từ 24 giờ sang 36 giờ ở mọi chỗ có nhắc", clarifications: [], amendments: [], targets: { entity_paths: [], keywords: [] } } as unknown as IChangeRequest
const output = (over: Record<string, unknown>) => ({ location_id: "L001", conclusion: "edit", reason: "Đổi thời hạn", spine_ops: [], assumptions: [], ...over }) as unknown as CrProposeOutput["locations"][number]

describe("prompt C-4 của mục dài", () => {
  it("bảng 203 dòng ⇒ gửi đủ mọi dòng, kể cả ATT-010 và dòng cuối; không cắt", () => {
    const text = locationPromptText(spineWith([bigTable()]), loc())
    expect(text).toContain("LONG SECTION")
    expect(text).toContain("R90 | ATT-010")
    expect(text).toContain("R202 | MSG-202")
    expect(text).not.toMatch(/truncated|PARTIAL VIEW/)
  })

  it("mục ngắn giữ dạng JSON như cũ", () => {
    const text = locationPromptText(spineWith([bigTable(5)]), loc())
    expect(text).not.toContain("LONG SECTION")
    expect(text).toContain('"rows"')
  })

  it("bảng vượt trần ⇒ chỉ in dòng liên quan + dòng kề, nói rõ còn thiếu; '24 giờ' khớp '24-hour'", () => {
    const p = blocksPromptText([bigTable()], rowRelevance(cr), 6000)
    expect(p.text).toContain("R7 | ATT-003")
    expect(p.text).toContain("R90 | ATT-010")
    expect(p.text).not.toContain("R50 |")
    expect(p.shownRows).toBe(7)
    expect(p.text).toContain("PARTIAL VIEW: showing 7 of 203")
    expect(blocksPromptText([bigTable()], () => false, 6000).text.length).toBeLessThan(6200)
  })

  it("mục dài đi một lô riêng, vị trí khác vẫn gộp 4", () => {
    const s = spineWith([bigTable()])
    const group = [...Array.from({ length: 5 }, (_, i) => ({ path: `actors[id=A${i}]` })), { path: PATH }]
    expect(proposeBatches(s, group).map((b) => b.length)).toEqual([4, 1, 1])
    expect(isLongSection(PATH, elementValue(s, PATH))).toBe(true)
    expect(isLongSection("functions[id=F1]", elementValue(s, PATH))).toBe(false)
  })
})

describe("applyBlockEdits", () => {
  const blocks = [bigTable()]
  const err = (edits: BlockEdit[], options = {}) => {
    const r = applyBlockEdits(blocks, edits, options)
    return r.ok ? "" : r.error
  }

  it("đổi đúng 4 ô, mọi ô khác giữ nguyên, không sửa đầu vào", () => {
    const before = structuredClone(blocks)
    const r = applyBlockEdits(blocks, FIX)
    if (!r.ok) throw new Error(r.error)
    const changed = r.blocks[0].rows!.flatMap((row, i) => row.flatMap((c, j) => (c === before[0].rows![i][j] ? [] : [`${i}:${j}`])))
    expect(changed).toEqual(["7:2", "7:3", "90:2", "90:3"])
    expect(r.blocks[0].rows![90][3]).toContain("The 36-hour edit window")
    expect(blocks).toEqual(before)
  })

  it("trộn thêm + xoá + sửa: số dòng tính trên bản gốc", () => {
    const add = (after_row: number, code: string): BlockEdit => ({ op: "add_row", block: 1, after_row, cells: [code, "Info", "a", "b", "c"] })
    const r = applyBlockEdits(blocks, [{ op: "remove_row", block: 1, row: 1, old: "MSG-1" }, add(202, "NEW-9"), add(3, "NEW-1"), add(3, "NEW-2"), ...FIX])
    if (!r.ok) throw new Error(r.error)
    const codes = r.blocks[0].rows!.map((row) => row[0])
    expect(codes).toHaveLength(205)
    expect(codes.slice(0, 6)).toEqual(["Code", "MSG-2", "MSG-3", "NEW-1", "NEW-2", "MSG-4"])
    expect(codes[codes.length - 1]).toBe("NEW-9")
    expect(r.blocks[0].rows!.find((row) => row[0] === "ATT-010")![3]).toContain("36-hour")
  })

  it("chữ cũ lệch, dòng / cột lạ, xoá tiêu đề, sửa trùng, sai số ô ⇒ không áp gì, nêu tên dòng chứ không nêu số dòng", () => {
    expect(err([...FIX.slice(0, 1), { ...FIX[1], old: "something else" } as BlockEdit])).toMatch(/“Text” của dòng “ATT-003” đang ghi/)
    expect(err([{ op: "set_cell", block: 1, row: 999, column: "Text", old: "", new: "x" }])).toMatch(/không có trong bảng/)
    expect(err([{ ...FIX[0], column: "Severity" } as BlockEdit])).toMatch(/không có cột “Severity”/)
    expect(err([{ op: "remove_row", block: 1, row: 0, old: "Code" }])).toMatch(/dòng tiêu đề/)
    expect(err([{ op: "remove_row", block: 1, row: 5, old: "ATT-003" }])).toMatch(/“MSG-5”/)
    expect(err([FIX[0], FIX[0]])).toMatch(/hai lần/)
    expect(err([FIX[0], { op: "remove_row", block: 1, row: 7, old: "ATT-003" }])).toMatch(/vừa bị sửa vừa bị xoá/)
    expect(err([{ op: "add_row", block: 1, after_row: 3, cells: ["a"] }])).toMatch(/1 ô, bảng có 5 cột/)
    expect(err([{ op: "set_text", block: 1, old: "24", new: "36" }])).toMatch(/đoạn văn/)
    expect(err([])).not.toBe("")
  })

  it("mục ngoài phạm vi: chỉ sửa chữ", () => {
    expect(err(FIX, { textOnly: true })).toBe("")
    expect(err([{ op: "remove_row", block: 1, row: 5, old: "MSG-5" }], { textOnly: true })).toMatch(/không xoá dòng/)
    expect(err([{ op: "add_row", block: 1, after_row: 5, cells: ["", "", "", "", ""] }], { textOnly: true })).toMatch(/không thêm dòng/)
  })

  it("đoạn văn: thay đúng một chỗ; chữ lặp thì từ chối. Ô có '|' và xuống dòng chép theo bản in vẫn khớp", () => {
    const mixed = [paragraph("Edits close after 24 hours. Contact staff."), { ...bigTable(3), rows: [["", "A", "A"], ["x", "a|b\nc", "d"]] }]
    const printed = blocksPromptText(mixed).text
    expect(printed).toContain("a\\|b\\nc")
    expect(columnNames(mixed[1].rows!)).toEqual(["C1", "C2", "C3"])
    const r = applyBlockEdits(mixed, [
      { op: "set_text", block: 1, old: "24 hours", new: "36 hours" },
      { op: "set_cell", block: 2, row: 1, column: "C2", old: "a\\|b\\nc", new: "a\\|z\\nc" }
    ])
    if (!r.ok) throw new Error(r.error)
    expect(r.blocks[0].text).toBe("Edits close after 36 hours. Contact staff.")
    expect(r.blocks[1].rows![1][1]).toBe("a|z\nc")
    expect(applyBlockEdits([paragraph("24 and 24")], [{ op: "set_text", block: 1, old: "24", new: "36" }]).ok).toBe(false)
  })
})

describe("đề xuất C-4 → C-5", () => {
  const mine = new Map([[PATH, "CR-002"]])

  it("block_edits của model ⇒ một op set blocks; qua kiểm, chỉ dòng đã đổi tới bước AI kiểm cả CR", () => {
    const s = spineWith([bigTable()])
    const l = loc()
    const parsed = parseResponse(JSON.stringify({ locations: [output({ spine_ops: undefined, block_edits: FIX })] }), ActionType.CR_PROPOSE) as CrProposeOutput
    applyProposal(l, s, parsed.locations[0])
    expect(l.proposal!.spine_ops).toHaveLength(1)
    expect(l.proposal!.spine_ops[0]).toMatchObject({ op: "set", path: `${PATH}.blocks` })
    expect(checkLocation(cr, l, s, mine)).toEqual([])
    const text = consistencyEditsText([l], () => "5.3")
    expect(text).toContain("- ATT-010 | Error | When the 24-hour")
    expect(text).toContain("+ ATT-010 | Error | When the 36-hour")
    expect(text).not.toContain("MSG-50")
  })

  it("ghép lỗi ⇒ block_edit_invalid, câu lỗi vào prompt lượt sau; soạn lại đúng thì hết lỗi", () => {
    const s = spineWith([bigTable()])
    const l = loc()
    applyProposal(l, s, output({ block_edits: [{ ...FIX[0], old: "wrong" }] }))
    expect(l.proposal!.spine_ops).toEqual([])
    const violations = checkLocation(cr, l, s, mine)
    expect(violations.map((v) => v.rule)).toEqual(["block_edit_invalid"])
    expect(locationPromptText(s, { ...l, verify: { code_ok: false, violations, ai_flags: [], at: new Date() } })).toContain("đang ghi")
    applyProposal(l, s, output({ block_edits: FIX }))
    expect(checkLocation(cr, l, s, mine)).toEqual([])
  })

  it("model ghi đè cả bảng dài ⇒ từ chối; mục ngắn vẫn set blocks được", () => {
    const ops = [{ op: "set" as const, path: `${PATH}.blocks`, value: [] }]
    expect(opsOfProposal(spineWith([bigTable()]), PATH, output({ spine_ops: ops })).ops).toEqual([])
    expect(opsOfProposal(spineWith([bigTable(4)]), PATH, output({ spine_ops: ops }))).toEqual({ ops, error: null })
    expect(opsOfProposal(spineWith([bigTable()]), PATH, output({ spine_ops: [{ op: "remove", path: PATH }] })).ops).toHaveLength(1)
  })

  it("bỏ quên ATT-010 ⇒ lưới 'giá trị cũ còn sót' bắt được", () => {
    const s = spineWith([bigTable()])
    const l = loc()
    applyProposal(l, s, output({ block_edits: FIX.slice(0, 2) }))
    const hit = checkOldValueLeft(s, [l])
    expect([...hit.violations.keys()]).toEqual(["L001"])
  })

  it("bỏ quên một cột của chính dòng đã sửa ⇒ cũng bị bắt; thêm dòng không làm các dòng sau bị báo nhầm", () => {
    const s = spineWith([bigTable()])
    const half = loc()
    applyProposal(half, s, output({ block_edits: [FIX[1], FIX[3]] }))
    expect(checkOldValueLeft(s, [half]).violations.size).toBe(1)

    const near = bigTable()
    near.rows![91] = ["ATT-011", "Error", "Another 24-hour rule", "Closed after 24 hours.", "Edit Attendance Record"]
    const s2 = spineWith([near])
    const added = loc()
    applyProposal(added, s2, output({ block_edits: [{ op: "add_row", block: 1, after_row: 5, cells: ["NEW-1", "Info", "a", "b", "c"] }] }))
    expect(added.proposal!.spine_ops).toHaveLength(1)
    expect(checkOldValueLeft(s2, [added]).violations.size).toBe(0)
  })

  it("schema: edit cần một trong hai loại sửa; not_related không kèm sửa", () => {
    const ok = (o: Record<string, unknown>) => crProposeSchema.safeParse({ locations: [output(o)] }).success
    expect(ok({ block_edits: FIX })).toBe(true)
    expect(ok({})).toBe(false)
    expect(ok({ conclusion: "not_related", block_edits: FIX })).toBe(false)
  })

  it("changedLines: dòng lặp đếm theo số lần; phần tử JSON so theo dòng", () => {
    expect(changedLines("a\nb\nb", "a\nb\nc")).toBe("  - b\n  + c")
    expect(changedLines(valueText({ x: "1", y: "2" }), valueText({ x: "1", y: "3" }))).toBe('  - "y": "2"\n  + "y": "3"')
  })
})
