import { XMLSerializer } from "@xmldom/xmldom"
import { describe, expect, it } from "vitest"
import { DocxPackage, MAIN_PART } from "../docx-ooxml/index.js"
import { NS, wAll, wKids } from "../docx-ooxml/xml.js"
import { FORWARD_DECISIONS, V1_HEADINGS, V1_HEADING_KEYS, V2_HEADINGS, buildV1Source, buildV2Template, forwardPlan } from "./base-file-fixtures.test-helper.js"
import { buildBaseFile, planLayout, sourceOf, sourceRegionOf, type BuildBaseFileInput } from "./build-base-file.js"
import type { AiDetail } from "./resolve-step.js"

const xmlOf = (el: Element): string => new XMLSerializer().serializeToString(el)

/** Heading (style Heading1 / u1) ⇒ các phần tử thân tới heading kế. */
const regions = async (buf: Buffer): Promise<{ heading: string; els: Element[] }[]> => {
  const pkg = await DocxPackage.load(buf)
  const body = (await pkg.requireXml(MAIN_PART)).getElementsByTagNameNS(NS.w, "body")[0]
  const out: { heading: string; els: Element[] }[] = []
  for (const el of wKids(body).filter((e) => e.localName !== "sectPr")) {
    if (el.localName === "p" && /<w:pStyle w:val="(?:Heading1|u1)"\/>/.test(xmlOf(el))) out.push({ heading: wAll(el, "t").map((t) => t.textContent).join(""), els: [] })
    else if (out.length) out[out.length - 1].els.push(el)
  }
  return out
}
const textOf = (el: Element): string => wAll(el, "t").map((t) => t.textContent).join("")
const rowsOf = (tbl: Element): string[][] => wKids(tbl, "tr").map((tr) => wKids(tr, "tc").map(textOf))
const tableUnder = async (buf: Buffer, heading: string): Promise<string[][]> => {
  const r = (await regions(buf)).find((x) => x.heading === heading)!
  return rowsOf(r.els.find((e) => e.localName === "tbl")!)
}

const input = async (over: Partial<BuildBaseFileInput> = {}): Promise<BuildBaseFileInput> => ({
  target: await buildV2Template(),
  targetHeadings: V2_HEADINGS,
  oldHeadings: V1_HEADINGS,
  ...forwardPlan(),
  decisions: FORWARD_DECISIONS,
  direction: "forward",
  source: { buffer: await buildV1Source(), headingKeys: V1_HEADING_KEYS },
  ...over
})

describe("buildBaseFile — chi tiết AI (xếp cột, chia khối)", () => {
  it("bảng đổi cột: column_map của AI thay cách ghép theo tên (cột cũ sang cột mới khác tên, cột mới không nguồn để trống)", async () => {
    const base = await input()
    const conflictId = "c:table_columns:fixed:2.1"
    const groups = {
      ...base.groups,
      conflict: [
        ...base.groups.conflict,
        { id: conflictId, kind: "table_columns" as const, old_key: "fixed:2.1", new_key: "n1", candidate_keys: [], old_columns: [["Feature", "Priority"]], new_columns: [["Feature", "Priority", "Owner"]], choices: ["map_by_header", "keep_old_table", "ai_resolve"], ai_choices: ["ai_resolve"], decision_required: true as const }
      ]
    }
    const decisions = [...FORWARD_DECISIONS, { id: conflictId, choice: "map_by_header" }]
    const byName = await buildBaseFile({ ...base, groups, decisions })
    expect((await tableUnder(byName.buffer, "2. Overview")).slice(1)).toEqual([
      ["Feature X", "High", ""],
      ["Feature Y", "Low", ""]
    ])
    const aiDetails = new Map<string, AiDetail>([
      [conflictId, { column_map: [{ new_column: "Feature", old_column: "Feature" }, { new_column: "Priority", old_column: null }, { new_column: "Owner", old_column: "Priority" }] }]
    ])
    const mapped = await buildBaseFile({ ...base, groups, decisions, aiDetails })
    const rows = await tableUnder(mapped.buffer, "2. Overview")
    expect(rows[0]).toEqual(["Feature", "Priority", "Owner"])
    expect(rows.slice(1)).toEqual([
      ["Feature X", "", "High"],
      ["Feature Y", "", "Low"]
    ])
  })

  it("Record of Changes: column_map của AI dùng khi ghép bảng lịch sử", async () => {
    const aiDetails = new Map<string, AiDetail>([
      [
        "c:record_of_changes:fixed:I",
        {
          column_map: [
            { new_column: "Version", old_column: "Version" },
            { new_column: "Date", old_column: "Date" },
            { new_column: "Author", old_column: "Description" },
            { new_column: "Description", old_column: null }
          ]
        }
      ]
    ])
    const result = await buildBaseFile(await input({ aiDetails }))
    const rows = await tableUnder(result.buffer, "Record of Changes")
    expect(rows.slice(1)).toEqual([
      ["1.0", "2026-01-01", "Initial", ""],
      ["1.1", "2026-02-01", "Second", ""]
    ])
  })

  it("mục bị tách chữ tự do: mỗi heading chỉ nhận khối AI chia cho nó, giữ thứ tự gốc; heading phụ thành mục riêng trong layout", async () => {
    const base = await input()
    const conflictId = "c:split_section:fixed:1.1"
    const groups = {
      ...base.groups,
      missing: [],
      conflict: [
        ...base.groups.conflict,
        { id: conflictId, kind: "split_section" as const, old_key: "fixed:1.1", new_key: "n0", candidate_keys: ["n0", "n3"], old_columns: [], new_columns: [], choices: ["to:n0", "to:n3", "distribute", "ai_resolve"], ai_choices: ["ai_resolve"], decision_required: true as const }
      ]
    }
    const decisions = [...FORWARD_DECISIONS, { id: conflictId, choice: "distribute" }]
    const pairing = { ...base.pairing, split: [{ old_key: "fixed:1.1", new_keys: ["n0", "n3"] }] }
    const planInput = { ...base, groups, decisions, pairing }

    const region = await sourceRegionOf(sourceOf(base.source!.buffer, V1_HEADINGS), planInput, "fixed:1.1")
    expect(region?.blocks.slice(0, 3)).toEqual(["Purpose paragraph v1", "List item alpha", "List item beta"])
    const count = region!.blocks.length
    // Khối 0 ở Introduction, các khối còn lại sang Brand New
    const blockTargets = Array.from({ length: count }, (_, index) => ({ index, new_key: index === 0 ? "n0" : "n3" }))
    const aiDetails = new Map<string, AiDetail>([[conflictId, { block_targets: blockTargets }]])

    let n = 0
    const layout = planLayout({ ...planInput, aiDetails }, () => `CS${++n}`)
    const brandNew = layout.entries.find((e) => e.new_key === "n3")!
    expect(brandNew.section_id).toMatch(/^custom:CS/)
    expect(layout.newCustoms.map((c) => c.heading_text)).toContain("4. Brand New")

    const result = await buildBaseFile({ ...planInput, aiDetails, plannedLayout: layout })
    const regs = await regions(result.buffer)
    const intro = regs.find((r) => r.heading === "1. Introduction")!.els.map(textOf).join("|")
    const added = regs.find((r) => r.heading === "4. Brand New")!.els.map(textOf).join("|")
    expect(intro).toContain("Purpose paragraph v1")
    expect(intro).not.toContain("List item alpha")
    expect(added).toContain("List item alpha")
    expect(added.indexOf("List item alpha")).toBeLessThan(added.indexOf("List item beta"))
    expect(added).not.toContain("Purpose paragraph v1")
  })

  it("không có chi tiết AI ⇒ kết quả như cũ (ghép theo tên)", async () => {
    const result = await buildBaseFile(await input())
    const rows = await tableUnder(result.buffer, "Record of Changes")
    expect(rows.slice(1)).toEqual([
      ["1.0", "2026-01-01", "", "Initial"],
      ["1.1", "2026-02-01", "", "Second"]
    ])
  })
})
