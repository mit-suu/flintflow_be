import { describe, expect, it } from "vitest"
import type { ExtraItem, MigrationGroups } from "./classify.js"
import { introducedByMigration, settleReverseGroups, withIntroducedUnpaired } from "./reverse-introduced.js"

const headings = [{ key: "custom:CS64" }, { key: "slot:vision" }, { key: "custom:CS65" }, { key: "fixed:1" }, { key: "custom:CS70" }]

describe("introducedByMigration", () => {
  it("lấy mục riêng do đúng lần đổi mẫu đó thêm, còn trong tài liệu, BA chưa sửa", () => {
    const changes = [
      { txn: "template-migration:M1", op: "add", path: "custom_sections[id=CS64]" },
      { txn: "template-migration:M1", op: "add", path: "custom_sections[id=CS65]" },
      { txn: "template-migration:M1", op: "add", path: "custom_sections[id=CS70]" },
      { txn: "template-migration:M1", op: "set", path: "custom_sections[id=CS01].body" },
      { txn: "template-migration:M1", op: "add", path: "custom_sections[id=CS99]" },
      { txn: "template-migration:M0", op: "add", path: "custom_sections[id=CS02]" },
      { txn: "CR-003", op: "add", path: "custom_sections[id=CS03]" }
    ]
    expect([...introducedByMigration(changes, "M1", headings, new Set(["custom:CS70"]))]).toEqual(["custom:CS64", "custom:CS65"])
  })
})

describe("withIntroducedUnpaired", () => {
  it("thêm lại mục bị bỏ thành dòng không cặp, đúng thứ tự tài liệu", () => {
    const pairing = {
      pairs: [
        { old_key: "slot:vision", new_key: null, by: null, score: 0, needs_review: false },
        { old_key: "fixed:1", new_key: "n4", by: "section_id" as const, score: 1, needs_review: false }
      ],
      followers: [],
      ignored_new: [],
      split: []
    }
    const out = withIntroducedUnpaired(pairing, new Set(["custom:CS65", "custom:CS64"]), headings)
    expect(out.pairs.map((p) => [p.old_key, p.new_key])).toEqual([
      ["custom:CS64", null],
      ["slot:vision", null],
      ["custom:CS65", null],
      ["fixed:1", "n4"]
    ])
  })
})

describe("settleReverseGroups", () => {
  const extra = (old_key: string, heading_text: string, section_id: string, over: Partial<ExtraItem> = {}): ExtraItem => ({
    id: `e:${old_key}`,
    old_key,
    heading_text,
    section_id,
    follower_keys: [],
    choices: ["keep_custom", "drop_from_print", "move_to:n1"],
    ai_choices: [],
    decision_required: true,
    suggested: "keep_custom",
    suggested_reason: "kept_for_data",
    confidence: "guess",
    ...over
  })
  const groups = {
    matched: [],
    missing: [],
    extra: [
      extra("custom:CS65", "1.5 Tổng quan tài liệu", "custom:CS65"),
      extra("slot:vision", "1.1 Mục đích tài liệu", "slot:vision"),
      extra("slot:references", "1.4 Tài liệu tham khảo", "slot:references"),
      extra("custom:CS09", "Legacy Notes", "custom:CS09")
    ],
    conflict: [],
    edited_since: [],
    structure_only_dropped: ["group:9"],
    restored_from_snapshot: 0
  } as MigrationGroups
  const previousTargets = [
    { heading_text: "1.1 Mục đích tài liệu", section_id: "slot:vision" },
    { heading_text: "1.4 Tài liệu tham khảo", section_id: "slot:references" },
    { heading_text: "1.5 Tổng quan tài liệu", section_id: "unmapped" }
  ]

  it("mục do lần đổi mẫu thêm ⇒ bỏ không hỏi; heading của mẫu lần trước chưa sửa ⇒ chọn sẵn Không in ra; mục khác giữ nguyên", () => {
    const out = settleReverseGroups(groups, new Set(["custom:CS65"]), previousTargets, new Set(["slot:references"]))
    expect(out.structure_only_dropped).toEqual(["group:9", "custom:CS65"])
    expect(out.extra.map((e) => [e.old_key, e.suggested, e.confidence])).toEqual([
      ["slot:vision", "drop_from_print", "high"],
      // BA đã sửa sau lần đổi mẫu ⇒ không chọn sẵn bỏ
      ["slot:references", "keep_custom", "guess"],
      ["custom:CS09", "keep_custom", "guess"]
    ])
  })
})
