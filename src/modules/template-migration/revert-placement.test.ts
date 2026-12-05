import { describe, expect, it } from "vitest"
import type { MigrationGroups } from "./classify.js"
import type { PairingResult, SectionPair } from "./pair-sections.js"
import { changedPlacements, placementItemIds, reclaimChoices, revertPairs } from "./revert-placement.js"

const pair = (old_key: string, new_key: string | null, by: SectionPair["by"] = "section_id"): SectionPair => ({ old_key, new_key, by, score: new_key ? 1 : 0, needs_review: false })
const pairing = (pairs: SectionPair[], split: PairingResult["split"] = []): PairingResult => ({ pairs, followers: [], ignored_new: [], split })
const groups = (g: Partial<MigrationGroups>): MigrationGroups => ({ extra: [], conflict: [], missing: [], edited_since: [], ...g }) as unknown as MigrationGroups
const extra = (old_key: string, suggested: string) => ({ id: `e:${old_key}`, old_key, suggested, choices: ["keep_custom", "drop_from_print", "move_to:n2"] })
const conflict = (old_key: string, kind: string, suggested: string) => ({ id: `c:${kind}:${old_key}`, old_key, kind, suggested, choices: [suggested] })

describe("revertPairs", () => {
  const initial = pairing([pair("o1", "n1"), pair("o2", "n2"), pair("o3", null)])

  it("mục BA ghép sang chỗ khác về đúng cặp ban đầu", () => {
    const current = pairing([pair("o1", "n3", "manual"), pair("o2", "n2"), pair("o3", null)])
    expect(revertPairs(current, initial, new Set(["o1"])).pairs[0]).toEqual(pair("o1", "n1"))
  })

  it("mục BA bỏ ghép (gộp vào mục khác) được ghép lại", () => {
    const current = pairing([pair("o1", null, null), pair("o2", "n2"), pair("o3", null)])
    expect(revertPairs(current, initial, new Set(["o1"])).pairs[0].new_key).toBe("n1")
  })

  it("mục thừa BA ghép vào mục trống thì thành chưa ghép lại", () => {
    const current = pairing([pair("o1", "n1"), pair("o2", "n2"), pair("o3", "n4", "manual")])
    expect(revertPairs(current, initial, new Set(["o3"])).pairs[2].new_key).toBeNull()
  })

  it("mục mẫu mới ban đầu nay đã có mục khác ⇒ không giành lại, mục trả về thành chưa ghép", () => {
    const current = pairing([pair("o1", null, null), pair("o2", "n1", "manual"), pair("o3", null)])
    const out = revertPairs(current, initial, new Set(["o1"]))
    expect(out.pairs[0].new_key).toBeNull()
    expect(out.pairs[1].new_key).toBe("n1")
    // …rồi được gộp lại vào đúng heading ban đầu, không bật mục kia ra
    expect(reclaimChoices(initial, out, new Set(["o1"]))).toEqual(new Map([["o1", "move_to:n1"]]))
  })

  it("reclaimChoices: mục về lại được cặp ban đầu hoặc ban đầu chưa ghép ⇒ không cần gộp", () => {
    const out = revertPairs(pairing([pair("o1", "n4", "manual"), pair("o2", null), pair("o3", null)]), initial, new Set(["o1", "o3"]))
    expect(reclaimChoices(initial, out, new Set(["o1", "o3"])).size).toBe(0)
  })

  it("trả về cùng lúc hai mục tráo chỗ cho nhau thì cả hai về chỗ cũ", () => {
    const current = pairing([pair("o1", "n2", "manual"), pair("o2", "n1", "manual"), pair("o3", null)])
    const out = revertPairs(current, initial, new Set(["o1", "o2"]))
    expect(out.pairs.map((p) => p.new_key)).toEqual(["n1", "n2", null])
  })

  it("mục bị tách lấy lại các heading còn trống, còn một heading thì thôi tách", () => {
    const init = pairing([pair("o1", "n1"), pair("o2", null)], [{ old_key: "o1", new_keys: ["n1", "n2", "n3"] }])
    const current = pairing([pair("o1", "n5", "manual"), pair("o2", "n2", "manual")])
    expect(revertPairs(current, init, new Set(["o1"])).split).toEqual([{ old_key: "o1", new_keys: ["n1", "n3"] }])
    const crowded = pairing([pair("o1", "n5", "manual"), pair("o2", "n2", "manual"), pair("o4", "n3", "manual")])
    expect(revertPairs(crowded, init, new Set(["o1"])).split).toEqual([])
  })

  it("không đụng tới mục không được trả về", () => {
    const current = pairing([pair("o1", "n3", "manual"), pair("o2", "n4", "manual"), pair("o3", null)])
    expect(revertPairs(current, initial, new Set(["o1"])).pairs[1]).toEqual(pair("o2", "n4", "manual"))
  })
})

describe("changedPlacements", () => {
  const initial = pairing([pair("o1", "n1"), pair("o2", null), pair("o3", null)])

  it("chưa đụng gì ⇒ rỗng; Duyệt gợi ý không tính là đổi chỗ", () => {
    const g = groups({ extra: [extra("o2", "keep_custom")] as never })
    expect(changedPlacements(initial, initial, g, [])).toEqual([])
    expect(changedPlacements(initial, initial, g, [{ id: "e:o2", choice: "keep_custom" }])).toEqual([])
  })

  it("cặp khác ban đầu hoặc quyết định khác gợi ý ⇒ đổi chỗ", () => {
    const current = pairing([pair("o1", "n4", "manual"), pair("o2", null), pair("o3", null)])
    const g = groups({ extra: [extra("o2", "keep_custom"), extra("o3", "drop_from_print")] as never })
    expect(changedPlacements(initial, current, g, [{ id: "e:o3", choice: "move_to:n2" }])).toEqual(["o1", "o3"])
  })

  it("quyết định ở bảng đổi cột không phải đổi chỗ", () => {
    const g = groups({ conflict: [conflict("o1", "table_columns", "map_by_header")] as never })
    expect(changedPlacements(initial, initial, g, [{ id: "c:table_columns:o1", choice: "keep_old_table" }])).toEqual([])
  })

  it("cặp ban đầu bị chiếm nhưng mục được gộp lại đúng heading đó ⇒ không tính là đổi chỗ", () => {
    const current = pairing([pair("o1", null, null), pair("o2", "n1", "manual"), pair("o3", null)])
    const g = groups({ extra: [{ id: "e:o1", old_key: "o1", suggested: "keep_custom", choices: ["keep_custom", "move_to:n1"] }] as never })
    expect(changedPlacements(initial, current, g, [{ id: "e:o1", choice: "move_to:n1" }])).toEqual(["o2"])
    expect(changedPlacements(initial, current, g, [{ id: "e:o1", choice: "keep_custom" }])).toEqual(["o1", "o2"])
  })

  it("mục bị tách khác danh sách ban đầu ⇒ đổi chỗ", () => {
    const init = pairing([pair("o1", "n1")], [{ old_key: "o1", new_keys: ["n1", "n2"] }])
    expect(changedPlacements(init, pairing([pair("o1", "n1")]), groups({}), [])).toEqual(["o1"])
  })
})

describe("placementItemIds", () => {
  it("lấy dòng thừa + conflict đặt chỗ của mục cho trước, bỏ bảng", () => {
    const g = groups({
      extra: [extra("o1", "keep_custom"), extra("o2", "keep_custom")] as never,
      conflict: [conflict("o1", "placement", "keep_pair"), conflict("o1", "record_of_changes", "drop_from_print")] as never
    })
    expect([...placementItemIds(g, new Set(["o1"]))]).toEqual(["e:o1", "c:placement:o1"])
  })
})
