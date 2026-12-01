/**
 * FLF-511: hình gốc theo từng chỗ — C-3 (vị trí), C-4 (kết luận, hình đích, chỗ mới), "Giữ" hình cũ / mới. Hàm thuần.
 * Spec mục 9, ca 2, 3, 4, 6, 7, 8.
 */
import { afterAll, describe, expect, it } from "vitest"
import { originalDiagramHash, originalDiagramOf, originalSlots } from "../spine/original-diagram.js"
import type { CustomBlock, CustomSection, Spine } from "../spine/spine.types.js"
import type { IChangeLocation } from "./change-location.model.js"
import { keptOriginalAckOps, narrowDiagramCandidates, redrawDecision, refreshDiagramLocations, spineAfterAllLocations, spineAfterCr } from "./diagram-location.js"
import { diagramSlotsText, planDiagramSlots, sanitizeTargets } from "./diagram-plan.js"
import { diagramCapacity } from "./diagram-target.js"
import { addUc, newUseCase, slotBlocks, slotted } from "./diagram-slots.fixture.js"
import { originalDiagramLocations } from "./spine-location.js"

// Hạ ngưỡng "đầy" xuống 6 use case (mặc định 30) để dựng được ca hình đầy / hình mới từ fixture nhỏ. Đặt ở mức module vì
// nhiều ca tính kết quả ngay lúc khai báo `describe`, trước mọi `beforeEach`.
diagramCapacity.max = 6
afterAll(() => {
  diagramCapacity.max = 30
})

const edit = (path: string, ops: unknown[]) => ({ path, conclusion: "edit", found_by: ["spine_link"], proposal: { old_text: "", new_text: null, comment_text: null, spine_ops: ops } }) as unknown as IChangeLocation
const diag = (path: string, extra: object = {}) => ({ path, conclusion: null, found_by: ["diagram"], proposal: null, ...extra }) as unknown as IChangeLocation
const CS09 = "custom_sections[id=CS09]"
const CS10 = "custom_sections[id=CS10]"

const blocksOf = (d: ReturnType<typeof redrawDecision>): CustomBlock[] => (d!.proposal.spine_ops[0] as { value: CustomBlock[] }).value
const imageBlocks = (blocks: CustomBlock[]) => blocks.filter((b) => b.kind === "image")

describe("C-4: CR thêm một use case vào tính năng có hình", () => {
  const s = slotted()
  const locs = [edit("use_cases[]", [addUc(newUseCase("UC90", "FN014"))]), diag(CS10), diag(CS09)]

  it("chỉ chỗ của tính năng đó `edit` (bỏ ảnh, giữ chỗ, members mới); các chỗ khác giữ nguyên ảnh gốc; hình phân cấp not_related", () => {
    const d = redrawDecision(s, CS10, locs)!
    expect(d.conclusion).toBe("edit")
    const [first, ...rest] = imageBlocks(blocksOf(d))
    expect(first.image_ref).toBeNull()
    expect(first.diagram?.members).toEqual(["UC01", "UC02", "UC03", "UC04", "UC90"])
    expect(first.diagram?.role).toBe("usecase")
    expect(rest.map((b) => b.image_ref !== null)).toEqual([true, true, true])
    // Chú thích của chỗ giữ nguyên
    expect(blocksOf(d).filter((b) => b.kind === "paragraph").map((b) => b.text)).toEqual(["Use Cases - Authentication", "Use Cases - Dashboard", "Use Cases - Workspace", "Use Cases - Verification"])
    expect(d.diagram_targets).toMatchObject([{ element_id: "UC90", target: "CS10:0" }])
    expect(d.reason).toContain("UC90")
    expect(d.diagram_slots).toEqual([{ slot: "CS10:0", is_new: false }])
    expect(redrawDecision(s, CS09, locs)!.conclusion).toBe("not_related")
  })

  it("dấu source_hash mới khớp dữ liệu sau CR theo members mới", () => {
    const d = redrawDecision(s, CS10, locs)!
    const first = imageBlocks(blocksOf(d))[0]
    const after = spineAfterCr(s, locs)
    expect(first.diagram?.source_hash).toBe(originalDiagramHash(after, "usecase", null, { members: ["UC01", "UC02", "UC03", "UC04", "UC90"], role: "usecase" }))
  })

  it("CR không đụng phần tử nào trong hình ⇒ not_related, đề xuất không op", () => {
    const d = redrawDecision(s, CS10, [edit("nfrs[id=N1]", [])])!
    expect(d.conclusion).toBe("not_related")
    expect(d.proposal.spine_ops).toEqual([])
  })
})

describe("C-4: CR 5 use case (2 vào hình A, 1 vào hình B, 2 cần hình mới)", () => {
  const s = slotted()
  const locs = [
    edit("use_cases[]", ["UC90", "UC91"].map((id) => addUc(newUseCase(id, "FN014"))).concat(addUc(newUseCase("UC92", "FN028")), addUc(newUseCase("UC93", "FN038")), addUc(newUseCase("UC94", "FN039")))),
    diag(CS10)
  ]
  const d = redrawDecision(s, CS10, locs)!

  it("hình A và B vẽ lại đúng một lần, hình mới chung cho 2 use case, hình còn lại giữ ảnh gốc", () => {
    expect(d.conclusion).toBe("edit")
    expect(d.proposal.spine_ops).toHaveLength(1)
    const images = imageBlocks(blocksOf(d))
    expect(images).toHaveLength(5)
    expect(images.map((b) => b.image_ref === null)).toEqual([true, false, true, false, true])
    expect(images[0].diagram?.members).toEqual(["UC01", "UC02", "UC03", "UC04", "UC90", "UC91"])
    expect(images[2].diagram?.members).toEqual(["UC08", "UC09", "UC10", "UC12", "UC92"])
    // Hình mới đặt sau chỗ cuối cùng cùng loại (Verification) cùng chú thích theo mẫu của file
    expect(images[4].diagram).toMatchObject({ role: "usecase", members: ["UC93", "UC94"], caption: "Use Cases - Verification & Export" })
    const blocks = blocksOf(d)
    expect(blocks.slice(-2).map((b) => b.kind)).toEqual(["image", "paragraph"])
    expect(blocks[blocks.length - 1].text).toBe("Use Cases - Verification & Export")
    expect(d.diagram_slots).toEqual([
      { slot: "CS10:0", is_new: false },
      { slot: "CS10:2", is_new: false },
      { slot: "CS10:4", is_new: true }
    ])
    expect(d.diagram_targets.map((t) => t.target)).toEqual(["CS10:0", "CS10:0", "CS10:2", "new:F4", "new:F4"])
  })

  it("Spine sau khi áp đề xuất có chỗ mới với đúng members, xem trước theo slot thấy được", () => {
    const after = spineAfterAllLocations(s, [...locs.slice(0, 1), { ...locs[1], conclusion: "edit", proposal: d.proposal } as IChangeLocation])
    const slots = originalSlots(after)
    expect(slots.map((x) => x.key)).toContain("CS10:4")
    expect(slots.find((x) => x.key === "CS10:4")!.members).toEqual(["UC93", "UC94"])
  })
})

describe("C-4: thêm actor con", () => {
  const s = slotted()
  const locs = [edit("actors[]", [{ op: "add", path: "actors[]", value: { id: "A10", name: "Teaching Assistant", kind: "human", description: "", parent_id: "A01" } }]), diag(CS09), diag(CS10)]
  it("chỉ chỗ phân cấp edit, hình use case không đổi", () => {
    const d = redrawDecision(s, CS09, locs)!
    expect(d.conclusion).toBe("edit")
    expect(imageBlocks(blocksOf(d))[0].diagram).toMatchObject({ role: "actor_hierarchy", members: ["A01", "A02", "A03", "A04", "A10"] })
    expect(d.diagram_targets.map((t) => t.target)).toEqual(["CS09:0"])
    expect(redrawDecision(s, CS10, locs)!.conclusion).toBe("not_related")
  })
})

describe("\"Giữ\" hình", () => {
  const s = slotted()
  const add = edit("use_cases[]", [addUc(newUseCase("UC90", "FN014")), addUc(newUseCase("UC93", "FN038"))])
  const after = spineAfterCr(s, [add])
  const kept = (targets: object[]) => ({ ...diag(CS10), conclusion: "not_related", manual: true, diagram_targets: targets }) as unknown as IChangeLocation

  it("Giữ hình cũ: ảnh giữ nguyên, members nhận phần tử mới, source_hash đóng dấu theo dữ liệu sau CR", () => {
    const d = redrawDecision(s, CS10, [add, diag(CS10)])!
    const ops = keptOriginalAckOps(after, [kept(d.diagram_targets)])
    expect(ops).toHaveLength(1)
    const blocks = (ops[0] as unknown as { value: CustomBlock[] }).value
    const first = imageBlocks(blocks)[0]
    expect(first.image_ref).not.toBeNull()
    expect(first.diagram?.members).toEqual(["UC01", "UC02", "UC03", "UC04", "UC90"])
    expect(first.diagram?.source_hash).toBe(originalDiagramHash(after, "usecase", null, { members: first.diagram!.members!, role: "usecase" }))
    // Hình mới (UC93 → new:F4) bị giữ ⇒ không chèn khối nào
    expect(imageBlocks(blocks)).toHaveLength(4)
    // Dấu hiệu không còn lệch sau khi đóng dấu
    const stamped: Spine = { ...after, custom_sections: after.custom_sections.map((c): CustomSection => (c.id === "CS10" ? { ...c, blocks } : c)) }
    expect(redrawDecision(stamped, CS10, [])!.conclusion).toBe("not_related")
  })

  it("Giữ hình mới (chỉ phần tử vào new:*) ⇒ không có op chèn khối", () => {
    expect(keptOriginalAckOps(after, [kept([{ element_id: "UC93", target: "new:F4", reason: "" }])])).toEqual([])
  })
})

describe("khối cũ không members giữ hành vi §4.13", () => {
  it("hash theo cả loại: đổi use case bất kỳ ⇒ khối edit, bỏ ảnh và chú thích kiểu hình", () => {
    const s = slotted()
    const legacy = slotBlocks(s, [], "H2 · sơ đồ use case tổng quát", "usecase", false)
    s.custom_sections = [{ id: "CS10", heading: "", level: 3, source: "import", blocks: legacy }]
    const stale = { ...s, custom_sections: s.custom_sections }
    // dữ liệu lúc import
    expect(originalDiagramOf(legacy[0])).not.toBeNull()
    const locs = [edit("use_cases[id=UC02].name", [{ op: "set", path: "use_cases[id=UC02].name", value: "Renamed" }]), diag(CS10)]
    const d = redrawDecision(stale, CS10, locs)!
    expect(d.conclusion).toBe("edit")
    expect(blocksOf(d)).toHaveLength(1)
    expect(blocksOf(d)[0]).toMatchObject({ kind: "image", image_ref: null })
    expect(d.diagram_targets).toEqual([])
  })
})

describe("C-3: chỉ lấy chỗ có members giao với phần tử CR chạm", () => {
  const s = slotted()
  it("CR chạm use case trong hình tính năng ⇒ chỉ mục chứa hình đó (hình phân cấp không liên quan)", () => {
    const out = originalDiagramLocations(s, [], [{ path: "use_cases[id=UC01]" }])
    expect(out.map((f) => f.path)).toEqual([CS10])
  })
  it("use case không thuộc hình nào ⇒ không vị trí sơ đồ", () => {
    expect(originalDiagramLocations(s, [], [{ path: "use_cases[id=UC22]" }])).toEqual([])
  })
  it("biết trước Spine sau CR: use case mới chỉ gợi chỗ đích; actor con chỉ gợi hình phân cấp", () => {
    const ucAfter = spineAfterCr(s, [edit("use_cases[]", [addUc(newUseCase("UC90", "FN014"))])])
    expect(originalDiagramLocations(s, [], [{ path: "use_cases[]" }], ucAfter).map((f) => f.path)).toEqual([CS10])
    const actorAfter = spineAfterCr(s, [edit("actors[]", [{ op: "add", path: "actors[]", value: { id: "A10", name: "TA", kind: "human", description: "", parent_id: "A01" } }])])
    expect(originalDiagramLocations(s, [], [{ path: "actors[]" }], actorAfter).map((f) => f.path)).toEqual([CS09])
  })
  it("chưa biết phần tử mới là gì ⇒ mọi chỗ cùng loại là ứng viên (C-4 kết luận theo hash)", () => {
    expect(originalDiagramLocations(s, [], [{ path: "use_cases[]" }]).map((f) => f.path)).toEqual([CS10])
    expect(originalDiagramLocations(s, [], [{ path: "actors[]" }]).map((f) => f.path)).toEqual([CS09])
  })
  it("narrowDiagramCandidates có op xem trước: bỏ mục hình không đổi", () => {
    const found = [{ path: CS09, found_by: ["diagram"] }, { path: CS10, found_by: ["diagram"] }] as Pick<IChangeLocation, "path" | "found_by">[]
    const out = narrowDiagramCandidates(s, found, [addUc(newUseCase("UC90", "FN014"))])
    expect(out.map((f) => f.path)).toEqual([CS10])
  })
})

describe("refreshDiagramLocations ghi hình đích vào vị trí", () => {
  it("ghi diagram_targets, diagram_slots, kết luận; lần sau không đổi thì không lưu lại", async () => {
    const s = slotted()
    let saved = 0
    const mk = (path: string) => ({ ...diag(path), manual: false, reason: null, verify: null, save: async () => void (saved += 1) }) as unknown as IChangeLocation
    const locs = [edit("use_cases[]", [addUc(newUseCase("UC90", "FN014"))]), mk(CS10), mk(CS09)]
    await refreshDiagramLocations(s, locs)
    expect(locs[1].conclusion).toBe("edit")
    expect(locs[1].diagram_targets).toMatchObject([{ element_id: "UC90", target: "CS10:0" }])
    expect(locs[1].diagram_slots).toEqual([{ slot: "CS10:0", is_new: false }])
    expect(locs[2].conclusion).toBe("not_related")
    const before = saved
    await refreshDiagramLocations(s, locs)
    expect(saved).toBe(before)
  })
})

describe("cách chia unknown: AI chọn, code kiểm", () => {
  const unknown = (): Spine => {
    const s = slotted()
    s.custom_sections[1].blocks = [...slotBlocks(s, ["UC02", "UC20"], "X"), ...slotBlocks(s, ["UC01", "UC21"], "Y")]
    return s
  }
  const after = (s: Spine) => spineAfterCr(s, [edit("use_cases[]", [addUc(newUseCase("UC91", "FN014", { actor_ids: ["A09"] }))])])

  it("input có danh sách chỗ chỉ khi cách chia unknown", () => {
    expect(diagramSlotsText(unknown())).toContain("CS10:1 | Y | usecase | UC01")
    expect(diagramSlotsText(slotted())).toBe("")
  })

  it("target AI đúng (khoá chỗ có thật, cùng loại) ⇒ dùng; sai ⇒ rơi về hình mới theo nhóm", () => {
    const s = unknown()
    const a = after(s)
    const good = planDiagramSlots(s, a, [{ element_id: "UC91", target: "CS10:1", reason: "dùng chung tác nhân" }])
    expect(good.targets[0]).toMatchObject({ target: "CS10:1", reason: "dùng chung tác nhân" })
    for (const bad of ["CS10:9", "CS09:0", "khong-co", ""]) {
      const p = planDiagramSlots(s, a, [{ element_id: "UC91", target: bad, reason: "x" }])
      expect(p.targets[0].target.startsWith("new:")).toBe(true)
    }
  })

  it("sanitizeTargets: phần tử không phải phần tử mới bị bỏ; hình phân cấp không nhận use case", () => {
    const s = slotted()
    const slots = originalSlots(s)
    const out = sanitizeTargets(
      [
        { element_id: "UC01", target: "CS10:0", reason: "" },
        { element_id: "UC90", target: "CS09:0", reason: "" },
        { element_id: "UC90", target: "new:F1", reason: "ok" }
      ],
      slots,
      [{ id: "UC90", entity: "use_cases" }]
    )
    expect([...out.values()]).toEqual([{ element_id: "UC90", target: "new:F1", reason: "ok" }])
  })
})
