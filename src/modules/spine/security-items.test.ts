import { describe, expect, it } from "vitest"
import { createEmptySpine } from "./spine.repository.js"
import type { Spine } from "./spine.types.js"
import { hasSecurityItems, isSecurityCommon, securityItemsOf } from "./security-items.js"
import { slotHasData } from "../import/content-slots.js"
import { renderContentSlot, renderSection, type SectionRenderContext } from "../render/section-renderer.js"
import { sectionItemsOf, spineFilled } from "../template-migration/section-data.js"
import { JAM01_HEADINGS } from "../template-migration/choviet-jam01.fixture.js"
import { migrationSectionWritten, runDeterministicCheck } from "./deterministic-check.js"
import type { Block } from "../render/rendered-document.types.js"

const nfrSecurity = { id: "N31", category: "security", statement: "Sign-in and session handling are verified against the chosen ASVS level.", kind: "quantitative", metric: "Applicable ASVS requirements verified", threshold: "100 % at Level 2", priority: null } as const
const oldCommonSecurity = { id: "COM-01", category: "security", statement: "Passwords are hashed with Argon2." } as const

const withSecurity = (kind: "nfrs" | "common" | "both"): Spine => {
  const spine = createEmptySpine({ name: "Demo" })
  if (kind !== "common") spine.nfrs.push({ ...nfrSecurity })
  if (kind !== "nfrs") spine.common_requirements.push({ ...oldCommonSecurity })
  return spine
}

const ctx = (over: Partial<SectionRenderContext> = {}): SectionRenderContext => ({ number: "0", diagramPng: () => undefined, numberOf: () => undefined, ...over })
const tableOf = (blocks: readonly Block[]) => blocks.find((b): b is Extract<Block, { type: "table" }> => b.type === "table")
const cells = (row: Extract<Block, { type: "table" }>["header"]) => row.map((c) => c.map((r) => r.text).join(""))

describe("securityItemsOf", () => {
  it("gom nfrs[security] và yêu cầu chung bảo mật cũ (security / session / audit, kể cả chữ tự do)", () => {
    const spine = withSecurity("both")
    spine.common_requirements.push({ id: "COM-02", category: "Bảo mật", statement: "TLS 1.3." }, { id: "COM-03", category: "pagination", statement: "20 rows." })
    spine.nfrs.push({ id: "N32", category: "performance", statement: "Fast", kind: "descriptive", priority: null })
    const items = securityItemsOf(spine)
    expect(items.nfrs.map((n) => n.id)).toEqual(["N31"])
    expect(items.common.map((c) => c.id)).toEqual(["COM-01", "COM-02"])
    expect(isSecurityCommon({ category: "pagination" })).toBe(false)
  })

  it("không có bảo mật ở đâu ⇒ rỗng; một nguồn nào có cũng đủ", () => {
    expect(hasSecurityItems(withSecurity("nfrs"))).toBe(true)
    expect(hasSecurityItems(withSecurity("common"))).toBe(true)
    expect(hasSecurityItems(createEmptySpine({ name: "Demo" }))).toBe(false)
  })
})

describe("security chỉ nằm ở nfrs[security] (dự án mới)", () => {
  const spine = withSecurity("nfrs")

  it("slotHasData + tóm tắt mục + cờ mục trống của template-migration thấy dữ liệu", () => {
    expect(slotHasData(spine, "slot:security")).toBe(true)
    expect(sectionItemsOf("slot:security", spine).map((i) => i.id)).toEqual(["N31"])
    expect(spineFilled("slot:security", spine)).toBe(true)
    expect(migrationSectionWritten(spine, "slot:security")).toBe(true)
    expect(migrationSectionWritten(createEmptySpine({ name: "Demo" }), "slot:security")).toBe(false)
  })

  it("mẫu bắt buộc có heading Security: ô slot:security in NFR bảo mật kèm chỉ số và ngưỡng", () => {
    const table = tableOf(renderContentSlot(spine, "slot:security", ctx({ language: "en", fixedTemplate: true })))!
    expect(table.rows).toHaveLength(1)
    const [category, statement] = cells(table.rows[0])
    expect(category).toBe("Security")
    expect(statement).toContain("Sign-in and session handling")
    expect(statement).toContain("Applicable ASVS requirements verified")
    expect(statement).toContain("100 % at Level 2")
  })

  it("mẫu bắt buộc có heading Security: NFR bảo mật không in trùng ở 4.2.4", () => {
    const represented = ctx({ fixedTemplate: true, representedSlots: new Set(["slot:security"]) })
    expect(renderSection(spine, "fixed:4.2.4", represented).blocks).toEqual([])
    // mẫu không có heading Security: vẫn in ở 4.2.4 cùng NFR khác
    expect(tableOf(renderSection(spine, "fixed:4.2.4", ctx({ fixedTemplate: true })).blocks)!.rows).toHaveLength(1)
  })

  it("jam01 '3.3.2 Bảo mật' (slot:security) không rỗng", () => {
    const heading = JAM01_HEADINGS.find((h) => h.heading_text === "3.3.2 Bảo mật")!
    expect(heading.section_id).toBe("slot:security")
    const blocks = renderContentSlot(spine, heading.section_id, ctx({ language: "vi", fixedTemplate: true }))
    expect(tableOf(blocks)!.rows).toHaveLength(1)
  })

  it("dự án FPT mới: bảo mật in ở 4.2.4 cùng NFR khác; 5.2 không có hàng bảo mật", () => {
    const table = tableOf(renderSection(spine, "fixed:4.2.4", ctx({ functionLayout: "fpt", language: "en" })).blocks)!
    expect(table.rows.map(cells).map((r) => r[0])).toEqual([expect.stringContaining("Sign-in and session handling")])
    expect(renderSection(spine, "fixed:5.2", ctx({ functionLayout: "fpt", language: "en" })).blocks).toEqual([])
  })

  it("không còn cờ 'chưa có' nào do bảo mật chỉ ở nfrs (bước ký bản)", () => {
    const flags = runDeterministicCheck(spine, [], { atBaseline: true })
    expect(flags.filter((f) => f.rule_id === "nfr_missing_number" && f.target_id === "N31")).toEqual([])
  })
})

describe("Spine cũ (bảo mật ở common_requirements)", () => {
  const spine = withSecurity("common")

  it("vẫn in ở 5.2 như trước, không xuất hiện ở 4.2.4", () => {
    const table = tableOf(renderSection(spine, "fixed:5.2", ctx({ functionLayout: "fpt", language: "en" })).blocks)!
    expect(table.rows.map(cells)).toEqual([["Security", "Passwords are hashed with Argon2."]])
    expect(renderSection(spine, "fixed:4.2.4", ctx({ functionLayout: "fpt", language: "en" })).blocks).toEqual([])
  })

  it("mẫu bắt buộc: ô slot:security in yêu cầu chung cũ, 5.2 không in trùng", () => {
    const slot = tableOf(renderContentSlot(spine, "slot:security", ctx({ language: "en", fixedTemplate: true })))!
    expect(slot.rows.map(cells)).toEqual([["Security", "Passwords are hashed with Argon2."]])
    expect(renderSection(spine, "fixed:5.2", ctx({ fixedTemplate: true, representedSlots: new Set(["slot:security"]) })).blocks).toEqual([])
  })

  it("hai nguồn cùng có: ô slot:security in NFR rồi yêu cầu chung, mỗi dòng một lần", () => {
    const both = withSecurity("both")
    const slot = tableOf(renderContentSlot(both, "slot:security", ctx({ language: "en", fixedTemplate: true })))!
    expect(slot.rows).toHaveLength(2)
    expect(cells(slot.rows[1])[1]).toBe("Passwords are hashed with Argon2.")
  })
})

describe("availability bắt buộc số đo", () => {
  const avail = (extra: Partial<Spine["nfrs"][number]>): Spine => {
    const spine = createEmptySpine({ name: "Demo" })
    spine.nfrs.push({ id: "N40", category: "availability", statement: "The service stays reachable.", kind: "descriptive", priority: null, ...extra })
    return spine
  }

  it("hàng availability thiếu metric hoặc threshold ⇒ nfr_missing_number (đỏ) ở 4.2.2", () => {
    const flags = runDeterministicCheck(avail({}), [], { atBaseline: true }).filter((f) => f.rule_id === "nfr_missing_number" && f.target_id === "N40")
    expect(flags).toMatchObject([{ level: "red", section_id: "fixed:4.2.2", remediation_step: "S-6.3" }])
  })

  it("đủ metric + threshold ⇒ không cờ", () => {
    const flags = runDeterministicCheck(avail({ kind: "quantitative", metric: "Monthly availability (successful requests / total requests)", threshold: ">= 99.5 %" }), [], { atBaseline: true })
    expect(flags.filter((f) => f.rule_id === "nfr_missing_number" && f.target_id === "N40")).toEqual([])
  })

  it("không có hàng availability nào thì không báo 'chưa có' (dự án cũ không đỏ thêm)", () => {
    const flags = runDeterministicCheck(createEmptySpine({ name: "Demo" }), [], { atBaseline: true })
    expect(flags.filter((f) => f.rule_id === "nfr_missing_number" && f.section_id === "fixed:4.2.2" && f.message.includes("sẵn sàng"))).toEqual([])
  })
})
