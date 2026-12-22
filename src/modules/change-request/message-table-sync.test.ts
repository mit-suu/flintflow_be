/** FLF-552: sửa bảng thông báo của file phải kéo theo `messages[]`, và chỗ vừa sửa phải có trong tài liệu in ra. */
import { describe, expect, it } from "vitest"
import { buildLayoutSections, type TemplateLayout } from "../render/layout-sections.js"
import { planTransaction } from "../spine/op-engine.js"
import type { Op } from "../spine/op.types.js"
import type { SectionSegments } from "../spine/segment-hash.js"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Spine } from "../spine/spine.types.js"
import type { IChangeLocation } from "./change-location.model.js"
import { isTableSyncOp, messageSlotToTable, syncMessageTables } from "./message-table-sync.js"
import { elementValue, findSpineLocations, valueText } from "./spine-location.js"
import { checkLocation, checkSpineOps, ownedElements } from "./verify.service.js"

const HEADER = ["Code", "Type", "Context", "Text", "Functions"]
const ROWS = [
  ["ATT-001", "Error", "On save", "Cannot save.", "Take Attendance"],
  ["ATT-002", "Warning", "Window closed", "The 24-hour window has closed.", "Take Attendance, Edit, Lock Slot"],
  ["ATT-003", "Info", "Saved", "Saved.", ""]
]
const TABLE = "custom_sections[id=CS01]"
const SEGMENTS = [{ section_id: "fixed:5.3", known: [], parts: [{ kind: "original", custom_id: "CS01", diagrams: [], mentions: [] }] }] as unknown as SectionSegments[]

const spine = (): Spine => {
  const s = createEmptySpine({ name: "FAP" })
  s.features.push({ id: "F-1", name: "Attendance", order: 0 } as never)
  for (const [id, name] of [["FN1", "Take Attendance"], ["FN2", "Edit, Lock Slot"]]) {
    s.functions.push({ id, screen_id: null, feature_id: "F-1", order: 0, name, trigger: "t", description: "d", normal: [], abnormal: [], validations: [], business_rule_ids: [], priority: null } as never)
  }
  s.messages.push(
    { id: "MSG-01", code: "ATT-001", type: "error", context: "On save", text: "Cannot save.", function_ids: ["FN1"] },
    { id: "MSG-02", code: "ATT-002", type: "warning", context: "Window closed", text: "The 24-hour window has closed.", function_ids: ["FN1", "FN2"] },
    { id: "MSG-03", code: "ATT-003", type: "info", context: "Saved", text: "Saved.", function_ids: [] }
  )
  s.custom_sections.push({ id: "CS01", heading: "", level: 3, source: "import", blocks: [{ kind: "table", text: "", rows: [HEADER, ...ROWS].map((r) => [...r]), image_ref: null }] } as never)
  return s
}

const edit = (location_id: string, path: string, spine_ops: unknown[]): IChangeLocation =>
  ({ location_id, path, section_id: "custom:CS01", conclusion: "edit", found_by: [], entity_paths: [], kept_violations: [], proposal: { old_text: "", base_hash: null, new_text: "x", comment_text: null, spine_ops, assumptions: [] } }) as unknown as IChangeLocation
const tableEdit = (body: string[][]): IChangeLocation =>
  edit("L001", TABLE, [{ op: "set", path: `${TABLE}.blocks`, value: [{ kind: "table", text: "", rows: [HEADER, ...body], image_ref: null }], reason: "r" }])
const syncOps = (l: IChangeLocation): Op[] => (l.proposal!.spine_ops as Op[]).filter(isTableSyncOp)

const printed = (s: Spine, locations: IChangeLocation[]): string[] => {
  const ops = locations.flatMap((l) => l.proposal!.spine_ops as Op[])
  const after = planTransaction(s, { base_version: s.spine_version, ops, by: "t" }, { startSeq: 1 }).spine
  const template = {
    layout: [
      { order: 0, heading_text: "5.3 Application Messages List", level: 1, section_id: "fixed:5.3" },
      { order: 1, heading_text: "", level: 2, section_id: "custom:CS01" }
    ],
    sectionSegments: SEGMENTS,
    existingSrs: true
  } as unknown as TemplateLayout
  const { sections } = buildLayoutSections(after, template, [], { partial: false, diagramPng: () => null } as never)
  return sections.flatMap((sec) => sec.blocks).flatMap((b) => (b.type === "table" ? b.rows.map((r) => r.map((c) => c.map((x) => x.text).join("")).join(" | ")) : [])).filter((r) => r.startsWith("ATT-"))
}

const NEW_ROW = ["ATT-099", "Warning", "Late edit", "Ask an admin.", "Edit, Lock Slot"]

describe("syncMessageTables", () => {
  it("thêm dòng vào giữa bảng ⇒ danh sách có thông báo mới, tài liệu in đúng chỗ", () => {
    const s = spine()
    const l = tableEdit([ROWS[0], NEW_ROW, ROWS[1], ROWS[2]])
    expect(printed(s, [l]).some((r) => r.startsWith("ATT-099"))).toBe(false) // vì sao cần đồng bộ
    expect(syncMessageTables(s, SEGMENTS, [l])).toEqual([l])
    expect(syncOps(l)).toMatchObject([{ op: "add", path: "messages[]", value: { id: "MSG-04", code: "ATT-099", type: "warning", context: "Late edit", text: "Ask an admin.", function_ids: ["FN2"] } }])
    expect(printed(s, [l]).map((r) => r.slice(0, 7))).toEqual(["ATT-001", "ATT-099", "ATT-002", "ATT-003"])
    // Gọi lại không đổi gì (không phải kiểm lại vô ích)
    expect(syncMessageTables(s, SEGMENTS, [l])).toEqual([])
  })

  it("sửa ô, xoá dòng, đổi mã ⇒ danh sách theo đúng", () => {
    const s = spine()
    const cell = tableEdit([ROWS[0], ["ATT-002", "Warning", "Window closed", "The 36-hour window has closed.", ROWS[1][4]], ROWS[2]])
    syncMessageTables(s, SEGMENTS, [cell])
    expect(syncOps(cell)).toMatchObject([{ op: "set", path: "messages[id=MSG-02].text", value: "The 36-hour window has closed." }])
    expect(printed(s, [cell])[1]).toContain("36-hour")

    const removed = tableEdit([ROWS[0], ROWS[2]])
    syncMessageTables(s, SEGMENTS, [removed])
    expect(syncOps(removed)).toMatchObject([{ op: "remove", path: "messages[id=MSG-02]" }])
    expect(printed(s, [removed])).toHaveLength(2)

    const renamed = tableEdit([["ATT-100", ...ROWS[0].slice(1)], ROWS[1], ROWS[2]])
    syncMessageTables(s, SEGMENTS, [renamed])
    expect(syncOps(renamed)).toMatchObject([{ op: "set", path: "messages[id=MSG-01].code", value: "ATT-100" }])
  })

  it("chỗ khác của CR đã thêm / sửa / xoá cùng thông báo ⇒ không làm hai lần", () => {
    const s = spine()
    const l = tableEdit([["ATT-001", "Error", "On save", "Table wording.", "Take Attendance"], ROWS[2], NEW_ROW])
    const list = edit("L002", "messages[]", [
      { op: "add", path: "messages[]", value: { id: "MSG-04", code: "ATT-099", text: "Ask an admin.", function_ids: [] } },
      { op: "set", path: "messages[id=MSG-01].text", value: "List wording." },
      { op: "remove", path: "messages[id=MSG-02]" }
    ])
    expect(syncMessageTables(s, SEGMENTS, [l, list])).toEqual([])
    // Người dùng bỏ vị trí kia ⇒ bảng tự kéo theo đủ
    list.conclusion = "not_related"
    syncMessageTables(s, SEGMENTS, [l, list])
    expect(syncOps(l).map((o) => o.op).sort()).toEqual(["add", "remove", "set"])
  })

  it("tên chức năng lạ ⇒ vẫn thêm dòng, không gắn bừa; mục không phải bảng thông báo của 5.3 ⇒ không đụng", () => {
    const s = spine()
    const l = tableEdit([...ROWS, ["ATT-099", "", "", "Hi.", "No Such Function"]])
    syncMessageTables(s, SEGMENTS, [l])
    expect(syncOps(l)).toMatchObject([{ value: { code: "ATT-099", function_ids: [], type: null } }])
    expect(syncMessageTables(s, [], [tableEdit([ROWS[0]])])).toEqual([])
  })

  it("bước kiểm nhận op đi theo bảng, vẫn chặn AI tự thêm phần tử từ chỗ khác", () => {
    const s = spine()
    const l = tableEdit([...ROWS, NEW_ROW])
    const proposal = l.proposal!
    syncMessageTables(s, SEGMENTS, [l])
    const rules = () => checkLocation({ cr_id: "CR-001" }, l, s, ownedElements("CR-001", [l])).map((v) => v.rule)
    proposal.old_text = valueOf(s)
    expect(rules()).toEqual([])
    expect(checkSpineOps(s, { cr_id: "CR-001" }, [l]).size).toBe(0)
    proposal.spine_ops.push({ op: "add", path: "messages[]", value: { id: "MSG-50", code: "X", text: "x", function_ids: [] }, reason: "AI" })
    expect(rules()).toContain("add_outside_slot")
  })
})

const valueOf = (s: Spine): string => valueText(elementValue(s, TABLE))

describe("C-3 thêm một dòng vào bảng 5.3", () => {
  it("đích có chỗ thêm mới ⇒ chỉ còn bảng, không kéo mọi thông báo cũ", () => {
    const s = spine()
    const found = messageSlotToTable(s, SEGMENTS, findSpineLocations(s, ["fixed:5.3", "messages[]"], []))
    expect(found.map((f) => f.path)).toEqual([TABLE])
    expect(found[0]).toMatchObject({ section_id: "custom:CS01", entity_paths: ["fixed:5.3"], owner_step: null })
  })

  it("tài liệu không giữ bảng riêng ⇒ vẫn thêm ở danh sách", () => {
    const s = spine()
    expect(messageSlotToTable(s, [], findSpineLocations(s, ["fixed:5.3", "messages[]"], [])).map((f) => f.path)).toEqual(["messages[]"])
  })
})
