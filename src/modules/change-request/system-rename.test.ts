/** P08 (upload U2-7): CR đổi tên hệ thống ⇒ chỉ chạm tên hệ thống + nơi nhắc tên. */
import { describe, expect, it } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Spine } from "../spine/spine.types.js"
import { systemRenameLocations, systemRenameTarget } from "./spine-location.js"
import { applyProposal, systemRenameProposal } from "./propose.service.js"

const spine = (): Spine => {
  const s = createEmptySpine({ name: "TechMart" })
  s.project.system_name = "TechMart"
  s.project.vision = "TechMart lets shoppers buy electronics online."
  s.actors.push({ id: "A01", name: "Shopper", kind: "human", description: "Buys products on TechMart." } as never)
  s.use_cases.push({ id: "UC-01", name: "Browse product catalog", actor_ids: ["A01"], function_ids: [], description: "List products by category.", includes: [], extends: [] } as never)
  s.nfrs.push({ id: "NFR-01", category: "performance", kind: "quantitative", statement: "Product search responds within 2 seconds.", metric: "response time", threshold: "2 s", priority: null } as never)
  return s
}

describe("systemRenameTarget", () => {
  it("nhận câu đổi tên hệ thống (VI / EN), trả tên mới", () => {
    expect(systemRenameTarget("Đổi tên hệ thống thành TechMart Store")).toBe("TechMart Store")
    expect(systemRenameTarget("đổi tên ứng dụng thành “BarberGo Pro”.")).toBe("BarberGo Pro")
    expect(systemRenameTarget("Rename the system to TechMart Store")).toBe("TechMart Store")
  })
  it("CR khác hoặc đổi tên kèm việc khác ⇒ null", () => {
    expect(systemRenameTarget("Đổi tên actor Shopper thành Customer")).toBeNull()
    expect(systemRenameTarget("Thêm chức năng so sánh sản phẩm")).toBeNull()
    expect(systemRenameTarget("Đổi tên hệ thống thành TechMart Store và thêm màn so sánh")).toBeNull()
  })
})

describe("systemRenameLocations", () => {
  it("chỉ project + phần tử nhắc tên hệ thống (≤ 2 phần), không kéo use case / NFR không dính tên", () => {
    const found = systemRenameLocations(spine(), "TechMart")
    expect(found.map((f) => f.path)).toEqual(["project", "actors[id=A01]"])
    expect(found.length).toBeLessThanOrEqual(2)
  })
})

describe("systemRenameLocations + sơ đồ gốc", () => {
  it("file có sơ đồ ngữ cảnh gốc ở §1 ⇒ thêm vị trí vẽ lại hình", async () => {
    const { withOriginalDiagrams } = await import("./spine-location.js")
    const s = spine()
    s.custom_sections.push({ id: "CS01", heading: "Context diagram", level: 2, source: "import", blocks: [{ kind: "image", text: null, rows: null, image_ref: "word/media/image1.png", diagram: { kind: "context", source_hash: "x" } } as never] })
    const found = withOriginalDiagrams(s, ["fixed:1", "fixed:2.2.1"], systemRenameLocations(s, "TechMart"))
    expect(found.map((f) => f.path)).toEqual(expect.arrayContaining(["project", "custom_sections[id=CS01]"]))
  })
})

describe("FLF-480 (P09 #5): CR xoá phần tử theo mã", () => {
  it("removeElementTarget nhận câu xoá đứng riêng, trả mã", async () => {
    const { removeElementTarget } = await import("./spine-location.js")
    expect(removeElementTarget("Bỏ quy tắc BR-03")).toBe("BR-03")
    expect(removeElementTarget("Xoá use case UC-09.")).toBe("UC-09")
    expect(removeElementTarget("Remove BR-03")).toBe("BR-03")
    expect(removeElementTarget("Bỏ quy tắc BR-03 và thêm quy tắc mới")).toBeNull()
    expect(removeElementTarget("Thêm quy tắc BR-03")).toBeNull()
  })
  it("removeElementLocations: phần tử + nơi tham chiếu / nhắc mã, không kéo phần tử không liên quan", async () => {
    const { removeElementLocations } = await import("./spine-location.js")
    const s = spine()
    s.business_rules.push({ id: "BR-03", statement: "Giá không âm", description: "" } as never)
    s.business_rules.push({ id: "BR-04", statement: "Giỏ hàng tối đa 50 món", description: "" } as never)
    s.functions.push({ id: "FR-01", name: "Thêm giỏ", description: "Theo BR-03", normal: [], abnormal: [], validations: [], business_rule_ids: ["BR-03"], priority: null } as never)
    const paths = removeElementLocations(s, "BR-03").map((f) => f.path)
    expect(paths).toContain("business_rules[id=BR-03]")
    expect(paths).toContain("functions[id=FR-01]")
    expect(paths).not.toContain("business_rules[id=BR-04]")
    expect(paths).not.toContain("nfrs[id=NFR-01]")
    expect(removeElementLocations(s, "BR-99")).toEqual([])
  })
})

describe("FLF-517: đề xuất C-4 của vị trí tên hệ thống là tất định", () => {
  // Tên dự án đã đổi trước (CR khác), tên hệ thống trong tài liệu còn tên cũ — model từng nhầm hai tên ⇒ not_related
  const renamed = (): Spine => {
    const s = spine()
    s.project.name = "FAP"
    s.project.system_name = "UniPortal"
    return s
  }
  const cr = (text: string) => ({ title: text, description: text, amendments: [] })

  it("CR đổi tên hệ thống ⇒ vị trí project: edit, set project.system_name = tên mới (không qua AI)", () => {
    const out = systemRenameProposal(cr("Đổi tên hệ thống UniPortal thành FAP"), renamed(), { location_id: "L001", path: "project" })
    expect(out).toMatchObject({ location_id: "L001", conclusion: "edit", spine_ops: [{ op: "set", path: "project.system_name", value: "FAP" }] })
    expect(out?.reason).toContain("UniPortal")
  })

  it("chữ của dự án nhắc nguyên tên cũ (tầm nhìn, mục tiêu) đổi luôn; tên dự án và chữ chứa tên cũ trong từ khác giữ nguyên", () => {
    const s = renamed()
    s.project.vision = "UniPortal gives a private university one portal."
    s.project.goals = ["Students use uniportal daily", "Keep the UniPortalX archive"]
    const out = systemRenameProposal(cr("Đổi tên hệ thống UniPortal thành FAP"), s, { location_id: "L001", path: "project" })!
    expect(out.spine_ops).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "project.system_name", value: "FAP" }),
        expect.objectContaining({ path: "project.vision", value: "FAP gives a private university one portal." }),
        expect.objectContaining({ path: "project.goals", value: ["Students use FAP daily", "Keep the UniPortalX archive"] })
      ])
    )
    expect(out.spine_ops.some((o) => o.path === "project.name")).toBe(false)
  })

  it("áp đề xuất ⇒ bản xem trước có tên mới, op qua được op engine", () => {
    const s = renamed()
    const loc = { location_id: "L001", path: "project", kept_intent: false, warning: null } as unknown as Parameters<typeof applyProposal>[0]
    applyProposal(loc, s, systemRenameProposal(cr("Rename the system UniPortal to FAP"), s, loc)!)
    expect(loc.conclusion).toBe("edit")
    expect(loc.proposal?.new_text).toContain('"system_name": "FAP"')
  })

  it("không phải CR đổi tên / vị trí khác / CR có bổ sung ⇒ để AI soạn (null); tên đã đúng ⇒ not_related", () => {
    expect(systemRenameProposal(cr("Thêm chức năng điểm danh"), renamed(), { location_id: "L001", path: "project" })).toBeNull()
    expect(systemRenameProposal(cr("Đổi tên hệ thống UniPortal thành FAP"), renamed(), { location_id: "L002", path: "functions[id=FN005]" })).toBeNull()
    expect(systemRenameProposal({ ...cr("Đổi tên hệ thống UniPortal thành FAP"), amendments: [{}] as never }, renamed(), { location_id: "L001", path: "project" })).toBeNull()
    const done = renamed()
    done.project.system_name = "FAP"
    expect(systemRenameProposal(cr("Đổi tên hệ thống UniPortal thành FAP"), done, { location_id: "L001", path: "project" })).toMatchObject({ conclusion: "not_related", spine_ops: [] })
  })
})
