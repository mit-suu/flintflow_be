import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Change, Spine } from "../spine/spine.types.js"
import { addCustomOps, choiceOf, customIdAllocator, isMigrationTxn, migrationTxn, selectReverseChanges, violationTarget, withSnapshotContinuations } from "./apply-plan.js"
import type { PlannedLayoutEntry } from "./build-base-file.js"
import type { MigrationGroups } from "./classify.js"
import type { Follower, OldHeading } from "./pair-sections.js"

const spine = (): Spine => {
  const s = createEmptySpine({ name: "Lumen" })
  s.custom_sections.push({ id: "CS01", heading: "Legacy", level: 2, blocks: [], source: "import" }, { id: "CS02", heading: "", level: 3, blocks: [], source: "import" }, { id: "CS03", heading: "Keep me", level: 2, blocks: [], source: "import" })
  return s
}

const groups = (extra: MigrationGroups["extra"], edited: MigrationGroups["edited_since"] = []): MigrationGroups => ({ matched: [], missing: [], extra, conflict: [], edited_since: edited, structure_only_dropped: [], restored_from_snapshot: null })
const extraItem = (old_key: string, follower_keys: string[] = []): MigrationGroups["extra"][number] => ({ id: `e:${old_key}`, old_key, heading_text: old_key, section_id: old_key, follower_keys, choices: ["keep_custom", "delete"], ai_choices: [], decision_required: true })
const editedItem = (old_key: string): MigrationGroups["edited_since"][number] => ({ id: `s:${old_key}`, old_key, heading_text: old_key, changes: 1, last_at: "", chars: 1, choices: ["keep", "discard"], default: "keep" })

const old: OldHeading[] = [
  { key: "fixed:1", heading_text: "1 Overview", level: 1, section_id: "fixed:1" },
  { key: "custom:CS01", heading_text: "Legacy", level: 2, section_id: "custom:CS01" },
  { key: "custom:CS02", heading_text: "", level: 3, section_id: "custom:CS02" },
  { key: "custom:CS03", heading_text: "Keep me", level: 2, section_id: "custom:CS03" }
]

describe("txn của lần đổi mẫu", () => {
  it("nhận ra đúng lô của lần đổi mẫu, kể cả lô đảo / hoàn tác, không nhầm id khác", () => {
    expect(migrationTxn("abc")).toBe("template-migration:abc")
    expect(migrationTxn("abc", "revert")).toBe("template-migration:abc:revert")
    for (const t of ["template-migration:abc", "template-migration:abc:revert", "template-migration:abc:undo"]) expect(isMigrationTxn(t, "abc")).toBe(true)
    for (const t of ["template-migration:abcd", "template-migration:xyz", "cr-1"]) expect(isMigrationTxn(t, "abc")).toBe(false)
  })
})

describe("choiceOf (nhóm Thừa không còn xoá) / addCustomOps", () => {
  it("quyết định `delete` đã lưu của mục Thừa đọc thành drop_from_print; lựa chọn khác giữ nguyên", () => {
    const doc = { groups: groups([extraItem("custom:CS01"), extraItem("fixed:1")]), decisions: [{ id: "e:custom:CS01", choice: "delete" }, { id: "e:fixed:1", choice: "keep_custom" }] }
    expect(choiceOf(doc, "e:custom:CS01")).toBe("drop_from_print")
    expect(choiceOf(doc, "e:fixed:1")).toBe("keep_custom")
  })

  it("cấp id CS kế tiếp và dựng op thêm mục riêng trống", () => {
    const next = customIdAllocator(spine())
    expect([next(), next()]).toEqual(["CS04", "CS05"])
    expect(addCustomOps([{ section_id: "custom:CS04", heading_text: "Môi trường", level: 12 }])).toEqual([
      expect.objectContaining({ op: "add", path: "custom_sections[]", value: { id: "CS04", heading: "Môi trường", level: 9, blocks: [], source: "manual" } })
    ])
  })
})

describe("selectReverseChanges", () => {
  const PRIOR = "p1"
  const APPLIED = new Date("2026-11-10T10:00:00.000Z")
  let seq = 0
  const ch = (path: string, txn: string, at: string): Change => ({ projectId: "x", seq: ++seq, txn, op: "set", path, before: "a", value: "b", reason: null, at, by: "u", step_id: null })
  const followers: Follower[] = []

  it("đảo Change của đổi mẫu trước + sửa của mục discard; giữ mục keep; bỏ Change trước mốc; cờ tính lại sau đổi mẫu đảo cùng", () => {
    seq = 0
    const migOwn = ch("custom_sections[id=CS01].heading", migrationTxn(PRIOR), "2026-11-10T09:59:00.000Z")
    const migKept = ch("custom_sections[id=CS03].heading", migrationTxn(PRIOR), "2026-11-10T09:59:00.000Z")
    const flag = ch("flags[id=FL1].section_id", "t-flag", "2026-11-10T10:00:01.000Z")
    const userDiscard = ch("custom_sections[id=CS01].heading", "t1", "2026-11-11T08:00:00.000Z")
    const userKeep = ch("custom_sections[id=CS03].heading", "t2", "2026-11-11T08:00:00.000Z")
    const earlier = ch("project.vision", "t0", "2026-11-09T08:00:00.000Z")
    const doc = { groups: groups([], [editedItem("custom:CS01"), editedItem("custom:CS03")]), decisions: [{ id: "s:custom:CS01", choice: "discard" }] }
    const out = selectReverseChanges({ doc, priorId: PRIOR, priorAppliedAt: APPLIED, oldHeadings: old, followers, spine: spine(), changes: [earlier, migOwn, migKept, flag, userDiscard, userKeep] })
    expect(out.keepKeys).toEqual(new Set(["custom:CS03"]))
    const picked = out.changes.map((c) => c.seq)
    expect(picked).toEqual(expect.arrayContaining([migOwn.seq, flag.seq, userDiscard.seq]))
    expect(picked).not.toContain(migKept.seq)
    expect(picked).not.toContain(userKeep.seq)
    expect(picked).not.toContain(earlier.seq)
  })

  it("choiceOf lấy mặc định của nhóm khi chưa có quyết định", () => {
    const d = { groups: groups([], [editedItem("x")]), decisions: [] }
    expect(choiceOf(d, "s:x")).toBe("keep")
    expect(choiceOf(d, "nope")).toBeNull()
  })
})

describe("withSnapshotContinuations", () => {
  it("đặt lại phần nối (heading rỗng) ngay sau mục đứng trước nó trong layout cũ", () => {
    const entry = (section_id: string, heading_text: string): PlannedLayoutEntry => ({ heading_text, level: 1, section_id, kind: "target", new_key: null, old_key: null, missing: false, guidance: null })
    const out = withSnapshotContinuations([entry("fixed:1", "1 Overview"), entry("custom:CS01", "Legacy"), entry("custom:CS03", "Keep me")], old)
    expect(out.map((e) => `${e.section_id}|${e.heading_text}`)).toEqual(["fixed:1|1 Overview", "custom:CS01|Legacy", "custom:CS02|", "custom:CS03|Keep me"])
  })
})

describe("violationTarget (FLF-526)", () => {
  const spine = (): Spine => {
    const s = createEmptySpine({ name: "P" })
    s.entities.push({ id: "E01", name: "Course" } as unknown as Spine["entities"][number], { id: "E02", name: "Student" } as unknown as Spine["entities"][number])
    return s
  }
  it("đường dẫn chỉ số của kiểm schema ⇒ phần tử + field", () => {
    expect(violationTarget(spine(), "entities.1.relation_verbs.E01")).toEqual({ group: "entities", element_id: "E02", element_name: "Student", field: "relation_verbs" })
  })
  it("đường dẫn theo khoá của bất biến ⇒ phần tử; không tìm thấy phần tử vẫn giữ id", () => {
    expect(violationTarget(spine(), "entities[id=E01].name")).toEqual({ group: "entities", element_id: "E01", element_name: "Course", field: "name" })
    expect(violationTarget(spine(), "entities[id=E09]")).toEqual({ group: "entities", element_id: "E09", element_name: null, field: null })
  })
  it("không phải đường dẫn tới phần tử của một nhóm ⇒ null", () => {
    expect(violationTarget(spine(), "project.vision")).toBeNull()
    expect(violationTarget(spine(), null)).toBeNull()
  })
})
