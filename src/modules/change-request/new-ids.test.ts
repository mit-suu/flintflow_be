/**
 * FLF-307: id trùng trong op `add` của CR được đổi sang id chưa dùng (dự án "xoài", CR-001: AI đặt `UC-91`, `SCR-84`
 * đã có ⇒ C-5 trượt `duplicate_id` mãi).
 */
import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Spine } from "../spine/spine.types.js"
import type { IChangeLocation } from "./change-location.model.js"
import { reassignDuplicateIds } from "./new-ids.js"

const spine = (): Spine => {
  const s = createEmptySpine({ name: "Xoài" })
  s.use_cases.push(...(["UC-78", "UC-91", "UC-125", "UC-1", "UC-14"].map((id) => ({ id, name: id })) as never[]))
  s.screens.push(...(["SCR-01", "SCR-84"].map((id) => ({ id, name: id })) as never[]))
  return s
}

type Loc = Pick<IChangeLocation, "location_id" | "conclusion" | "proposal">
const loc = (location_id: string, spine_ops: unknown[], conclusion: Loc["conclusion"] = "edit"): Loc => ({
  location_id,
  conclusion,
  proposal: { old_text: "", new_text: null, comment_text: null, spine_ops, assumptions: [] }
})

describe("reassignDuplicateIds", () => {
  it("id trùng phần tử có sẵn ⇒ id kế tiếp theo khuôn của tài liệu", () => {
    const l = loc("L074", [{ op: "add", path: "use_cases[]", value: { id: "UC-91", name: "Quên mật khẩu" } }])
    expect(reassignDuplicateIds(spine(), [l])).toEqual([l])
    expect((l.proposal!.spine_ops[0] as { value: { id: string } }).value.id).toBe("UC-126")
  })

  it("tham chiếu id cũ trong op add khác của CR đổi theo; op set giữ nguyên; không thay chuỗi con", () => {
    const screens = loc("L075", [{ op: "add", path: "screens[]", value: { id: "SCR-84", name: "Reset Password", flow_to: ["SCR-01"] } }])
    const perms = loc("L077", [
      { op: "add", path: "permissions[]", value: { id: "P100", role_id: "R05", screen_id: "SCR-84", action: "access" } },
      { op: "set", path: "screens[id=SCR-01].flow_to", value: ["SCR-84"] }
    ])
    const changed = reassignDuplicateIds(spine(), [screens, perms])
    expect(changed).toEqual([screens, perms])
    expect(screens.proposal!.spine_ops[0]).toMatchObject({ value: { id: "SCR-85", flow_to: ["SCR-01"] } })
    expect(perms.proposal!.spine_ops[0]).toMatchObject({ value: { screen_id: "SCR-85" } })
    expect(perms.proposal!.spine_ops[1]).toEqual({ op: "set", path: "screens[id=SCR-01].flow_to", value: ["SCR-84"] })
  })

  it("hai vị trí cùng thêm một id mới ⇒ vị trí sau lấy id khác", () => {
    const a = loc("L001", [{ op: "add", path: "use_cases[]", value: { id: "UC-126", name: "A" } }])
    const b = loc("L002", [{ op: "add", path: "use_cases[]", value: { id: "UC-126", name: "B" } }])
    reassignDuplicateIds(spine(), [a, b])
    expect(a.proposal!.spine_ops[0]).toMatchObject({ value: { id: "UC-126" } })
    expect(b.proposal!.spine_ops[0]).toMatchObject({ value: { id: "UC-127" } })
  })

  it("FLF-474: model tự đặt mã đã bị xoá của dự án (UC34) ⇒ đổi sang mã chưa từng dùng, tham chiếu trong op add khác đổi theo", () => {
    const s = createEmptySpine({ name: "Chợ Việt" })
    s.use_cases.push(...(Array.from({ length: 33 }, (_, i) => ({ id: `UC${String(i + 1).padStart(2, "0")}`, name: `UC${i + 1}` })) as never[]))
    const retired = new Map([["use_cases", ["UC34"]]])
    const uc = loc("L090", [{ op: "add", path: "use_cases[]", value: { id: "UC34", name: "Chat với shop" } }])
    const ref = loc("L091", [{ op: "add", path: "use_cases[]", value: { id: "UC40", name: "Thanh toán", extends: ["UC34"] } }])
    const changed = reassignDuplicateIds(s, [uc, ref], retired)
    expect(changed).toEqual([uc, ref])
    expect(uc.proposal!.spine_ops[0]).toMatchObject({ value: { id: "UC35", name: "Chat với shop" } })
    expect(ref.proposal!.spine_ops[0]).toMatchObject({ value: { id: "UC40", extends: ["UC35"] } })
  })

  it("id không trùng, id tạm, không id, vị trí không phải edit ⇒ không đổi gì", () => {
    const ops = [
      { op: "add", path: "use_cases[]", value: { id: "UC-200", name: "A" } },
      { op: "add", path: "use_cases[]", value: { id: "$new1", name: "B" } },
      { op: "add", path: "use_cases[]", value: { name: "C" } }
    ]
    const before = JSON.stringify(ops)
    expect(reassignDuplicateIds(spine(), [loc("L001", ops), loc("L002", [{ op: "add", path: "use_cases[]", value: { id: "UC-91" } }], "comment")])).toEqual([])
    expect(JSON.stringify(ops)).toBe(before)
  })
})

describe("reassignDuplicateIds - mã chức năng theo nhóm tính năng", () => {
  const fap = (): Spine => {
    const s = createEmptySpine({ name: "FAP" })
    s.functions.push(
      ...([
        ["FR-3.6.1", "F-3.6"],
        ["FR-3.6.4", "F-3.6"],
        ["FR-3.9.12", "F-3.9"]
      ].map(([id, feature_id]) => ({ id, feature_id, name: id, validations: [] })) as never[])
    )
    return s
  }

  it("chức năng mới của F-3.6 mà model đặt FR-3.9.13 ⇒ FR-3.6.5, tham chiếu ở op set / add lồng đổi theo", () => {
    const fn = loc("L071", [
      { op: "add", path: "functions[]", value: { id: "FR-3.9.13", feature_id: "F-3.6", name: "Open Class Section" } },
      { op: "add", path: "functions[]", value: { id: "FR-3.9.14", feature_id: "F-3.6", name: "Drop Class" } }
    ])
    const uc = loc("L005", [{ op: "add", path: "use_cases[id=UC27].function_ids[]", value: "FR-3.9.13" }])
    const uc2 = loc("L007", [{ op: "set", path: "use_cases[id=UC29].function_ids", value: ["FR-3.9.14"] }])
    const msg = loc("L076", [{ op: "add", path: "messages[]", value: { id: "MSG-9", function_ids: ["FR-3.9.14"] } }])
    reassignDuplicateIds(fap(), [fn, uc, uc2, msg])
    const ids = fn.proposal!.spine_ops.map((o) => (o as { value: { id: string } }).value.id)
    expect(ids).toEqual(["FR-3.6.5", "FR-3.6.6"])
    expect((uc.proposal!.spine_ops[0] as { value: unknown }).value).toBe("FR-3.6.5")
    expect((uc2.proposal!.spine_ops[0] as { value: unknown }).value).toEqual(["FR-3.6.6"])
    expect((msg.proposal!.spine_ops[0] as { value: { function_ids: string[] } }).value.function_ids).toEqual(["FR-3.6.6"])
  })

  it("op lồng theo đường dẫn chức năng mới (`functions[id=FR-3.9.13].validations[]`) đổi cả đường dẫn lẫn mã con", () => {
    const fn = loc("L063", [
      { op: "add", path: "functions[]", value: { id: "FR-3.9.13", feature_id: "F-3.6", name: "Open Class Section" } },
      { op: "add", path: "functions[id=FR-3.9.13].validations[]", value: { id: "FR-3.9.13-V1", statement: "x" } }
    ])
    const other = loc("L010", [{ op: "set", path: "use_cases[id=UC05].function_ids", value: ["FR-3.9.1"] }])
    reassignDuplicateIds(fap(), [fn, other])
    expect(fn.proposal!.spine_ops[1]).toMatchObject({ path: "functions[id=FR-3.6.5].validations[]", value: { id: "FR-3.6.5-V1" } })
    expect((other.proposal!.spine_ops[0] as { value: unknown }).value).toEqual(["FR-3.9.1"])
  })

  it("đã đúng nhóm và chưa dùng ⇒ giữ nguyên", () => {
    const fn = loc("L001", [{ op: "add", path: "functions[]", value: { id: "FR-3.6.5", feature_id: "F-3.6", name: "Drop Class" } }])
    expect(reassignDuplicateIds(fap(), [fn])).toEqual([])
  })
})
