import { XMLSerializer } from "@xmldom/xmldom"
import JSZip from "jszip"
import { describe, expect, it, vi } from "vitest"
import { DocxPackage, MAIN_PART } from "../docx-ooxml/index.js"
import { makeDocx, p, styled as styledP, table } from "../docx-ooxml/testing/make-docx.js"
import { NS, wAll, wKids } from "../docx-ooxml/xml.js"
import type { RenderedDocument, RenderedSection } from "../render/rendered-document.types.js"
import {
  FORWARD_DECISIONS,
  V1_HEADINGS,
  V1_HEADING_KEYS,
  V2_HEADINGS,
  buildV1Source,
  buildV2Template,
  emptyGroups,
  forwardPlan
} from "./base-file-fixtures.test-helper.js"
import { alignHeadingKeys, alignTargetHeadings, buildBaseFile, planLayout, sourceOf, type BuildBaseFileInput, type BuildBaseFileResult } from "./build-base-file.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { validateDocxStructure } from "./ooxml-transplant.js"

const text = async (buf: Buffer, name: string) => (await (await JSZip.loadAsync(buf)).file(name)!.async("string")) as string
const docText = (buf: Buffer) => text(buf, "word/document.xml")

const section = (id: string, heading: string, body: string): RenderedSection => ({ id, number: "", heading, level: 1, blocks: [{ type: "paragraph", runs: [{ text: body }] }] })
const renderedDoc = (sections: RenderedSection[]): RenderedDocument => ({
  projectId: "p1",
  projectName: "Demo",
  version: "v1.0",
  source: "baseline",
  generatedAt: "2026-11-10T00:00:00.000Z",
  sections,
  recordOfChanges: []
})

const forwardInput = async (over: Partial<BuildBaseFileInput> = {}, sourceOpts: Parameters<typeof buildV1Source>[0] = { dangerous: true }): Promise<BuildBaseFileInput> => ({
  target: await buildV2Template(),
  targetHeadings: V2_HEADINGS,
  oldHeadings: V1_HEADINGS,
  ...forwardPlan(),
  decisions: FORWARD_DECISIONS,
  direction: "forward",
  source: { buffer: await buildV1Source(sourceOpts), headingKeys: V1_HEADING_KEYS },
  ...over
})

const modeOf = (r: BuildBaseFileResult, key: string) => r.sections.find((s) => s.key === key)

const xmlOf = (el: Element): string => new XMLSerializer().serializeToString(el)

/** Heading (style Heading1 / u1) → XML của heading và các phần tử thân tới heading kế, theo thứ tự tài liệu. */
const regions = async (buf: Buffer): Promise<{ heading: string; xml: string }[]> => {
  const pkg = await DocxPackage.load(buf)
  const body = (await pkg.requireXml(MAIN_PART)).getElementsByTagNameNS(NS.w, "body")[0]
  const out: { heading: string; xml: string }[] = []
  for (const el of wKids(body).filter((e) => e.localName !== "sectPr")) {
    const xml = xmlOf(el)
    if (el.localName === "p" && /<w:pStyle w:val="(?:Heading1|u1)"\/>/.test(xml)) out.push({ heading: wAll(el, "t").map((t) => t.textContent).join(""), xml })
    else if (out.length) out[out.length - 1].xml += xml
  }
  return out
}

describe("buildBaseFile — v1 sang v2", () => {
  it("mục thiếu chỉ in chữ hướng dẫn + hàng tiêu đề bảng của mẫu đích, không in chữ còn sót trong file mẫu (D7)", async () => {
    const result = await buildBaseFile(await forwardInput({ target: await buildV2Template({ leftoverInNew: true }), spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([section("fixed:4.1", "3. Edited", "Edited from spine")]) }))
    expect(modeOf(result, "n3")?.mode).toBe("guidance")
    const doc = await docText(result.buffer)
    expect(doc).toContain("Guidance new: describe the new section")
    expect(doc).not.toContain("Leftover text of an old project")
    expect(doc).not.toContain("Old row")
    const brandNew = (await regions(result.buffer)).find((r) => r.heading === "4. Brand New")!
    expect(brandNew.xml).toContain("Name")
  })

  it("chép nội dung mục khớp theo style mẫu đích, mục thiếu giữ hướng dẫn, mục riêng đặt sau mục đứng trước", async () => {
    const result = await buildBaseFile(await forwardInput({ spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([section("fixed:4.1", "3. Edited", "Edited from spine")]) }))
    expect(result.problems).toEqual([])
    expect(await validateDocxStructure(await DocxPackage.load(result.buffer))).toEqual([])
    const doc = await docText(result.buffer)

    // Mọi chữ / bảng / ảnh của mục khớp có trong file mới
    for (const t of ["Purpose paragraph v1", "List item alpha", "List item beta", "Text with note", "Overview text v1", "Feature X", "High", "Feature Y", "Low"]) expect(doc).toContain(t)
    expect(doc).toMatch(/<a:blip r:embed=/)
    expect(await text(result.buffer, "word/footnotes.xml")).toContain("Footnote text v1")
    // Heading + style của mẫu đích; không còn chữ hướng dẫn của mục đã có nội dung
    expect(doc).toContain("1. Introduction")
    expect(doc).not.toContain("1 Introduction")
    expect(doc).not.toMatch(/w:val="(u1|u2|Dsach|Ghichu|KyTu|TabA)"/)
    expect(doc).not.toContain("Guidance intro")
    expect(doc).not.toContain("Guidance overview")
    expect(doc).not.toContain("Sample feature")
    // Mục thiếu: heading + hướng dẫn, không nội dung
    expect(doc).toContain("4. Brand New")
    expect(doc).toContain("Guidance new: describe the new section")
    expect(modeOf(result, "n3")?.mode).toBe("guidance")
    // Mục riêng: nằm sau Overview, trước Edited
    const order = ["2. Overview", "Feature Y", "3 Extra Notes", "Extra note text v1", "3. Edited"].map((t) => doc.indexOf(t))
    expect(order.every((i) => i >= 0)).toBe(true)
    expect([...order].sort((a, b) => a - b)).toEqual(order)
    expect(modeOf(result, "custom:x")?.mode).toBe("custom")

    // Bảng Overview: bảng mẫu đích, cột Owner của mẫu để trống không có sẵn dữ liệu — cột cũ không bị mất
    expect(doc).toContain("Priority")
  })

  it("bỏ OLE / link UNC của file nền và attachedTemplate của mẫu, báo trong dropped", async () => {
    const result = await buildBaseFile(await forwardInput({ spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([]) }))
    const zip = await JSZip.loadAsync(result.buffer)
    const names = Object.keys(zip.files)
    expect(names.some((n) => n.includes("oleObject"))).toBe(false)
    const all = (await Promise.all(names.filter((n) => /\.(xml|rels)$/.test(n)).map((n) => zip.file(n)!.async("string")))).join("\n")
    expect(all).not.toContain("fileserver")
    expect(all).not.toContain("attachedTemplate")
    expect(all).not.toContain("OLEObject")
    const kinds = result.dropped.map((d) => d.kind)
    expect(kinds).toEqual(expect.arrayContaining(["ole", "external_link", "attached_template"]))
  })

  it("chuyển dòng Record of Changes sang cột bảng mới, cột mới để trống", async () => {
    const result = await buildBaseFile(await forwardInput({ spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([]) }))
    const pkg = await DocxPackage.load(result.buffer)
    const tables = wAll(await pkg.requireXml(MAIN_PART), "tbl")
    const roc = tables[tables.length - 1]
    const rows = wKids(roc, "tr").map((tr) => wKids(tr, "tc").map((tc) => wAll(tc, "t").map((t) => t.textContent).join("")))
    expect(rows).toEqual([
      ["Version", "Date", "Author", "Description"],
      ["1.0", "2026-01-01", "", "Initial"],
      ["1.1", "2026-02-01", "", "Second"]
    ])
    expect(modeOf(result, "n4")?.mode).toBe("table_mapped")
  })

  it("bảng chép sang không rộng hơn vùng chữ của mẫu đích", async () => {
    const result = await buildBaseFile(await forwardInput({ spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([]) }))
    const pkg = await DocxPackage.load(result.buffer)
    // Mẫu đích: A4 11906 - 2 x 2000 = 7906
    for (const grid of wAll(await pkg.requireXml(MAIN_PART), "tblGrid")) {
      const total = wKids(grid, "gridCol").reduce((s, c) => s + Number(c.getAttributeNS(NS.w, "w")), 0)
      expect(total).toBeLessThanOrEqual(7906)
    }
  })

  it("mục đã bị CR sửa dựng từ Spine, các mục khác không bị writer đụng", async () => {
    const render = vi.fn(async () =>
      renderedDoc([section("fixed:4.1", "3. Edited", "Edited from spine"), section("fixed:1.1", "1. Introduction", "KHONG DUOC XUAT HIEN")])
    )
    const result = await buildBaseFile(await forwardInput({ spineOnly: new Set(["fixed:4.1"]), renderFromSpine: render }))
    const doc = await docText(result.buffer)
    expect(render).toHaveBeenCalledWith(["fixed:4.1"])
    expect(doc).toContain("Edited from spine")
    expect(doc).not.toContain("Old text of edited")
    expect(doc).not.toContain("Guidance edited")
    expect(doc).not.toContain("KHONG DUOC XUAT HIEN")
    expect(doc).toContain("Purpose paragraph v1")
    expect(modeOf(result, "n2")).toMatchObject({ mode: "spine", reason: "Mục đã bị change request sửa" })
    expect(modeOf(result, "n2")?.flag).toBeUndefined()
  })

  it("mục chép lỗi dựng từ Spine kèm cờ vàng, các mục khác vẫn chép bình thường", async () => {
    const result = await buildBaseFile(
      await forwardInput(
        { spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([section("fixed:2.1", "2. Overview", "Overview from spine"), section("fixed:4.1", "3. Edited", "Edited from spine")]) },
        { dangerous: false, unsafeOverview: true }
      )
    )
    const doc = await docText(result.buffer)
    expect(modeOf(result, "n1")).toMatchObject({ mode: "spine", flag: "yellow" })
    expect(modeOf(result, "n1")?.reason).toMatch(/unsafe_field/)
    expect(doc).toContain("Overview from spine")
    expect(doc).not.toContain("Overview text v1")
    expect(doc).not.toContain("INCLUDETEXT")
    expect(doc).toContain("Purpose paragraph v1")
    expect(modeOf(result, "n0")?.mode).toBe("transplant")
    expect(result.problems).toEqual([])
  })

  it("không có file nền (mode 2 / fpt / dự án mới / mode 4): mọi mục dựng từ Spine, mục riêng có heading mẫu", async () => {
    const render = vi.fn(async (ids: readonly string[]) => ({
      ...renderedDoc(ids.map((id) => section(id, id, `spine body of ${id}`))),
      recordOfChanges: [{ date: "2026-03-01", version: "2.0", change_type: "A" as const, in_charge: "Lan", description: "Row from spine" }]
    }))
    const result = await buildBaseFile(await forwardInput({ source: null, renderFromSpine: render }))
    const doc = await docText(result.buffer)
    expect(doc).not.toContain("Purpose paragraph v1")
    for (const id of ["fixed:1.1", "fixed:2.1", "fixed:4.1", "custom:x"]) expect(doc).toContain(`spine body of ${id}`)
    expect(doc).toContain("Row from spine")
    expect(modeOf(result, "n0")?.mode).toBe("spine")
    expect(modeOf(result, "custom:x")?.mode).toBe("spine")
    expect(doc).toContain("3 Extra Notes")
    expect(result.problems).toEqual([])
  })

  it("đổi sang mẫu khác ngôn ngữ: mọi mục có cặp dựng từ Spine (đã dịch)", async () => {
    const render = vi.fn(async (ids: readonly string[]) => renderedDoc(ids.map((id) => section(id, id, `translated ${id}`))))
    const result = await buildBaseFile(await forwardInput({ needsTranslation: true, renderFromSpine: render }))
    const doc = await docText(result.buffer)
    expect(doc).not.toContain("Purpose paragraph v1")
    expect(doc).toContain("translated fixed:1.1")
    expect(result.sections.filter((s) => s.old_key && s.mode === "spine").length).toBeGreaterThanOrEqual(4)
  })

  it("thiếu bộ dựng từ Spine ⇒ giữ hướng dẫn của mẫu và gắn cờ vàng, không ném", async () => {
    const result = await buildBaseFile(await forwardInput({ spineOnly: new Set(["fixed:4.1"]) }))
    expect(modeOf(result, "n2")).toMatchObject({ mode: "spine", flag: "yellow" })
    expect(await docText(result.buffer)).toContain("Guidance edited")
  })

  it("quyết định: xoá mục thừa, giữ bảng cũ nguyên cột", async () => {
    const result = await buildBaseFile(
      await forwardInput({
        spineOnly: new Set(["fixed:4.1"]),
        renderFromSpine: async () => renderedDoc([]),
        decisions: [
          { id: "e:custom:x", choice: "delete" },
          { id: "c:record_of_changes:fixed:I", choice: "keep_old_table" }
        ]
      })
    )
    const doc = await docText(result.buffer)
    expect(doc).not.toContain("Extra note text v1")
    expect(modeOf(result, "custom:x")?.mode).toBe("removed")
    const pkg = await DocxPackage.load(result.buffer)
    const tables = wAll(await pkg.requireXml(MAIN_PART), "tbl")
    const header = wKids(wKids(tables[tables.length - 1], "tr")[0], "tc").map((tc) => wAll(tc, "t").map((t) => t.textContent).join(""))
    expect(header).toEqual(["Version", "Date", "Description"])
  })

  it("heading mẫu không khớp số heading của file ⇒ ném lỗi rõ ràng", async () => {
    await expect(buildBaseFile(await forwardInput({ targetHeadings: V2_HEADINGS.slice(1) }))).rejects.toMatchObject({ code: "target_headings_mismatch" })
  })
})

describe("buildBaseFile — file nền có heading không nằm trong layout (E2E đổi mẫu 27/11, file Word rỗng)", () => {
  it("heading con của file không có trong layout ⇒ ghép theo chữ, vẫn chép khối; heading con đi theo mục trước", async () => {
    const result = await buildBaseFile(
      await forwardInput({ source: sourceOf(await buildV1Source({ dangerous: true, subHeading: true }), V1_HEADINGS), spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([section("fixed:4.1", "3. Edited", "Edited from spine")]) })
    )
    const doc = await docText(result.buffer)
    expect(result.warnings.join("\n")).not.toMatch(/không khớp layout/)
    expect(modeOf(result, "n0")?.mode).toBe("transplant")
    expect(modeOf(result, "n1")?.mode).toBe("transplant")
    expect(doc).toContain("Purpose paragraph v1")
    expect(doc).toContain("Overview detail text v1")
    expect(doc.indexOf("Overview detail text v1")).toBeGreaterThan(doc.indexOf("Overview text v1"))
    expect(result.unwritten).toEqual([])
  })

  it("alignHeadingKeys: heading thừa của file ⇒ null; quá nửa heading layout không tìm thấy ⇒ null", () => {
    const source = { headingKeys: ["a", "b"], headingTexts: ["1 Intro", "2 Scope"] }
    expect(alignHeadingKeys(["1 Intro", "1.1 Detail", "2 Scope"], source)).toEqual(["a", null, "b"])
    // số tay khác nhau vẫn ghép theo tên
    expect(alignHeadingKeys(["1. Intro", "2. Scope"], source)).toEqual(["a", "b"])
    expect(alignHeadingKeys(["Other", "Thing"], source)).toBeNull()
    expect(alignHeadingKeys(["1 Intro"], { headingKeys: ["a"] })).toBeNull()
  })

  it("alignTargetHeadings: heading con thừa của file bỏ qua; thiếu một heading đích ⇒ null", () => {
    const file = [{ text: "1 Intro" }, { text: "Function trigger" }, { text: "2 Scope" }]
    expect(alignTargetHeadings(file, [{ key: "n0", heading_text: "1 Intro" }, { key: "n1", heading_text: "2 Scope" }])).toEqual([file[0], file[2]])
    expect(alignTargetHeadings(file, [{ key: "n0", heading_text: "1 Intro" }, { key: "n1", heading_text: "2 Scope" }, { key: "n2", heading_text: "3 Missing" }])).toBeNull()
  })

  it("một mục không điền được từ Spine ⇒ chỉ mục đó cờ vàng + `unwritten`, mục khác vẫn có nội dung", async () => {
    const broken: RenderedSection = { id: "fixed:4.1", number: "", heading: "3. Edited", level: 1, blocks: [{ type: "image", png: Buffer.from("not a png") }] }
    const result = await buildBaseFile(
      await forwardInput({ spineOnly: new Set(["fixed:4.1", "fixed:2.1"]), renderFromSpine: async () => renderedDoc([section("fixed:2.1", "2. Overview", "Overview from spine"), broken]) })
    )
    const doc = await docText(result.buffer)
    expect(doc).toContain("Overview from spine")
    expect(doc).toContain("Purpose paragraph v1")
    expect(modeOf(result, "n2")).toMatchObject({ mode: "spine", flag: "yellow" })
    expect(modeOf(result, "n1")?.flag).toBeUndefined()
    expect(result.unwritten).toEqual([expect.objectContaining({ section_id: "fixed:4.1", heading: "3. Edited" })])
  })

  it("bộ dựng từ Spine lỗi ⇒ mọi mục cần dựng nằm trong `unwritten`, lý do kỹ thuật được giữ", async () => {
    const result = await buildBaseFile(
      await forwardInput({
        spineOnly: new Set(["fixed:4.1"]),
        renderFromSpine: async () => {
          throw new ApiError(422, "Không thể điền nội dung vào bố cục mẫu gốc.", "TEMPLATE_LAYOUT_UNAVAILABLE", { reason: "No template parent for x" })
        }
      })
    )
    expect(result.unwritten).toEqual([expect.objectContaining({ section_id: "fixed:4.1", reason: "No template parent for x" })])
    expect(modeOf(result, "n2")?.reason).toMatch(/No template parent for x/)
  })
})

describe("buildBaseFile — v2 về v1 (đổi ngược)", () => {
  /** Mục chưa sửa giữ nguyên văn khối của bản chụp v1 (so XML từng mục). */
  it("mục chưa sửa giống hệt file v1 ban đầu; mục đã sửa dựng từ Spine; không gọi dịch lại", async () => {
    const snapshot = await buildV1Source()
    // File nền hiện tại = kết quả đổi xuôi từ chính snapshot
    const forward = await buildBaseFile(await forwardInput({ spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([section("fixed:4.1", "3. Edited", "Edited from spine")]) }, { dangerous: false }))
    const currentKeys = ["fixed:1.1", "fixed:2.1", "custom:x", "fixed:4.1", "fixed:9.9", "fixed:I"]
    const current = currentKeys.map((key, i) => ({ key, heading_text: key, level: 1, section_id: key === "fixed:9.9" ? "fixed:9.9" : key, i }))
    const render = vi.fn(async () => renderedDoc([section("fixed:4.1", "4 Edited", "Edited after migration")]))
    const pairs = [
      { old_key: "fixed:1.1", new_key: "n0", by: "section_id" as const, score: 1, needs_review: false },
      { old_key: "fixed:2.1", new_key: "n1", by: "section_id" as const, score: 1, needs_review: false },
      { old_key: "custom:x", new_key: "n2", by: "title" as const, score: 1, needs_review: false },
      { old_key: "fixed:4.1", new_key: "n4", by: "section_id" as const, score: 1, needs_review: false },
      { old_key: "fixed:9.9", new_key: null, by: null, score: 0, needs_review: false },
      { old_key: "fixed:I", new_key: "n3", by: "section_id" as const, score: 1, needs_review: false }
    ]
    const result = await buildBaseFile({
      target: snapshot,
      targetIsSnapshot: true,
      targetHeadings: V1_HEADINGS.map((h, i) => ({ key: `n${i}`, heading_text: h.heading_text, section_id: h.section_id })),
      oldHeadings: current,
      pairing: { pairs, followers: [], ignored_new: [], split: [] },
      groups: {
        ...emptyGroups(),
        edited_since: [{ id: "s:fixed:4.1", old_key: "fixed:4.1", heading_text: "4 Edited", changes: 1, last_at: "2026-11-01T00:00:00.000Z", chars: 10, choices: ["keep", "discard"], default: "keep" }]
      },
      decisions: [{ id: "e:fixed:9.9", choice: "drop_from_print" }],
      direction: "reverse",
      source: { buffer: forward.buffer, headingKeys: currentKeys },
      renderFromSpine: render
    })
    expect(result.problems).toEqual([])
    expect(render).toHaveBeenCalledTimes(1)

    const before = await regions(snapshot)
    const after = await regions(result.buffer)
    expect(after.map((r) => r.heading)).toEqual(before.map((r) => r.heading))
    // Introduction, Overview, Extra Notes, Record of Changes: nguyên văn
    for (const i of [0, 1, 2, 3]) expect(after[i].xml).toBe(before[i].xml)
    expect(after[4].xml).toContain("Edited after migration")
    expect(after[4].xml).not.toContain("Old text of edited")
    expect(result.sections.map((s) => [s.key, s.mode])).toEqual(
      expect.arrayContaining([["n0", "restored"], ["n1", "restored"], ["n2", "restored"], ["n3", "restored"], ["n4", "spine"]])
    )
  })

  it("chọn discard cho mục đã sửa ⇒ lấy lại khối cũ, không gọi Spine", async () => {
    const snapshot = await buildV1Source()
    const render = vi.fn(async () => renderedDoc([]))
    const result = await buildBaseFile({
      target: snapshot,
      targetIsSnapshot: true,
      targetHeadings: V1_HEADINGS.map((h, i) => ({ key: `n${i}`, heading_text: h.heading_text, section_id: h.section_id })),
      oldHeadings: V1_HEADINGS,
      pairing: { pairs: V1_HEADINGS.map((h, i) => ({ old_key: h.key, new_key: `n${i}`, by: "section_id" as const, score: 1, needs_review: false })), followers: [], ignored_new: [], split: [] },
      groups: {
        ...emptyGroups(),
        edited_since: [{ id: "s:fixed:4.1", old_key: "fixed:4.1", heading_text: "4 Edited", changes: 1, last_at: "2026-11-01T00:00:00.000Z", chars: 10, choices: ["keep", "discard"], default: "keep" }]
      },
      decisions: [{ id: "s:fixed:4.1", choice: "discard" }],
      direction: "reverse",
      source: null,
      renderFromSpine: render
    })
    expect(render).not.toHaveBeenCalled()
    const before = await regions(snapshot)
    const after = await regions(result.buffer)
    after.forEach((r, i) => expect(r.xml).toBe(before[i].xml))
  })

  it("bản chụp là file import còn heading con (nhiều heading hơn layout) ⇒ khớp theo chữ, heading con + thân đi theo mục cha, giữ nguyên văn", async () => {
    const snapshot = await buildV1Source({ subHeading: true })
    const render = vi.fn(async () => renderedDoc([section("fixed:4.1", "4 Edited", "Edited after migration")]))
    const result = await buildBaseFile({
      target: snapshot,
      targetIsSnapshot: true,
      targetHeadings: V1_HEADINGS.map((h, i) => ({ key: `n${i}`, heading_text: h.heading_text, section_id: h.section_id })),
      oldHeadings: V1_HEADINGS,
      pairing: { pairs: V1_HEADINGS.map((h, i) => ({ old_key: h.key, new_key: `n${i}`, by: "section_id" as const, score: 1, needs_review: false })), followers: [], ignored_new: [], split: [] },
      groups: {
        ...emptyGroups(),
        edited_since: [{ id: "s:fixed:4.1", old_key: "fixed:4.1", heading_text: "4 Edited", changes: 1, last_at: "2026-11-01T00:00:00.000Z", chars: 10, choices: ["keep", "discard"], default: "keep" }]
      },
      decisions: [],
      direction: "reverse",
      source: null,
      renderFromSpine: render
    })
    expect(result.problems).toEqual([])
    const before = await regions(snapshot)
    const after = await regions(result.buffer)
    expect(after.map((r) => r.heading)).toEqual(before.map((r) => r.heading))
    // Overview + heading con "Overview detail" (không nằm trong layout) nguyên văn, mục đã sửa dựng từ Spine
    const at = (name: string) => after.findIndex((r) => r.heading === name)
    for (const name of ["1 Introduction", "2 Overview", "Overview detail", "3 Extra Notes"]) expect(after[at(name)].xml).toBe(before[at(name)].xml)
    expect(after[at("4 Edited")].xml).toContain("Edited after migration")
  })

  it("bản chụp thiếu heading của layout ⇒ vẫn báo target_headings_mismatch", async () => {
    const snapshot = await buildV1Source({ subHeading: true })
    const headings = [...V1_HEADINGS.map((h, i) => ({ key: `n${i}`, heading_text: h.heading_text, section_id: h.section_id })), { key: "n98", heading_text: "8 Not In File", section_id: "fixed:8.8" }, { key: "n99", heading_text: "9 Not In File", section_id: "fixed:9.9" }]
    await expect(
      buildBaseFile({
        target: snapshot,
        targetIsSnapshot: true,
        targetHeadings: headings,
        oldHeadings: V1_HEADINGS,
        pairing: { pairs: [], followers: [], ignored_new: [], split: [] },
        groups: emptyGroups(),
        decisions: [],
        direction: "reverse",
        source: null
      })
    ).rejects.toMatchObject({ code: "target_headings_mismatch" })
  })
})

const countOf = (haystack: string, needle: string) => haystack.split(needle).length - 1

describe("buildBaseFile — nội dung chuyển vào heading đã có cặp", () => {
  const moveDecisions = [{ id: "e:custom:x", choice: "move_to:n2" }, FORWARD_DECISIONS[1]]
  const extraWithMove = () => {
    const plan = forwardPlan()
    plan.groups.extra[0] = { ...plan.groups.extra[0], choices: ["keep_custom", "delete", "move_to:n2"] }
    return plan
  }

  it("mục đã sửa dựng từ Spine + nội dung chuyển vào cùng heading: cả hai đều có mặt, nội dung chuyển không bị writer ghi đè", async () => {
    const result = await buildBaseFile(
      await forwardInput({
        ...extraWithMove(),
        decisions: moveDecisions,
        spineOnly: new Set(["fixed:4.1"]),
        renderFromSpine: async () => renderedDoc([section("fixed:4.1", "3. Edited", "Edited from spine")])
      })
    )
    const doc = await docText(result.buffer)
    expect(doc).toContain("Edited from spine")
    // Phần gộp vào mục đã có nội dung: giữ heading cũ ở cấp đích + 1, đánh số lại dưới "3. Edited"
    expect(doc).toContain("3.1 Extra Notes")
    expect(doc).toContain("Extra note text v1")
    expect(doc.indexOf("Edited from spine")).toBeLessThan(doc.indexOf("3.1 Extra Notes"))
    expect(result.sections.find((s) => s.key === "n2")).toMatchObject({ mode: "spine", old_key: "fixed:4.1" })
    expect(result.sections.find((s) => s.key === "custom:x")).toMatchObject({ mode: "moved", new_key: "n2" })
    expect(result.problems).toEqual([])
  })

  it("mục chuyển bị CR sửa ⇒ dựng từ Spine dưới heading đích, không mất", async () => {
    const result = await buildBaseFile(
      await forwardInput({
        ...extraWithMove(),
        decisions: moveDecisions,
        spineOnly: new Set(["fixed:4.1", "custom:x"]),
        renderFromSpine: async (ids) => renderedDoc(ids.map((id) => section(id, id, `spine body of ${id}`)))
      })
    )
    const doc = await docText(result.buffer)
    expect(doc).toContain("spine body of fixed:4.1")
    expect(doc).toContain("spine body of custom:x")
    expect(doc).not.toContain("Extra note text v1")
    expect(result.sections.find((s) => s.key === "custom:x")).toMatchObject({ mode: "spine", new_key: "n2" })
  })
})

describe("buildBaseFile — đổi ngược có nội dung chuyển vào heading đã có cặp", () => {
  it("không in hai lần mục chưa sửa: chỉ phần chuyển vào được chép thêm", async () => {
    const snapshot = await buildV1Source()
    const forward = await buildBaseFile(await forwardInput({ spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([section("fixed:4.1", "3. Edited", "Edited from spine")]) }, { dangerous: false }))
    const keys = ["fixed:1.1", "fixed:2.1", "custom:x", "fixed:4.1", "fixed:9.9", "fixed:I"]
    const pair = (old_key: string, new_key: string | null) => ({ old_key, new_key, by: new_key ? ("section_id" as const) : null, score: 1, needs_review: false })
    const targetHeadings = V1_HEADINGS.map((h, i) => ({ key: `n${i}`, heading_text: h.heading_text, section_id: h.section_id }))
    const result = await buildBaseFile({
      target: snapshot,
      targetIsSnapshot: true,
      targetHeadings,
      oldHeadings: keys.map((key) => ({ key, heading_text: key, level: 1, section_id: key })),
      pairing: { pairs: [pair("fixed:1.1", "n0"), pair("fixed:2.1", "n1"), pair("custom:x", "n2"), pair("fixed:4.1", "n4"), pair("fixed:9.9", null), pair("fixed:I", "n3")], followers: [], ignored_new: [], split: [] },
      groups: emptyGroups(),
      // fixed:9.9 (mục "Brand New" của file hiện tại) chuyển vào heading n0 vốn đã có cặp với fixed:1.1
      decisions: [{ id: "e:fixed:9.9", choice: "move_to:n0" }],
      direction: "reverse",
      source: { buffer: forward.buffer, headingKeys: keys }
    })
    const doc = await docText(result.buffer)
    expect(countOf(doc, "Purpose paragraph v1")).toBe(1)
    expect(countOf(doc, "List item alpha")).toBe(1)
    expect(countOf(doc, "Guidance new: describe the new section")).toBe(1)
    expect(result.sections.find((s) => s.key === "fixed:9.9")).toMatchObject({ mode: "moved", new_key: "n0" })
    expect(result.sections.find((s) => s.key === "n0")?.mode).toBe("restored")
    // Mục khác vẫn nguyên văn
    const before = await regions(snapshot)
    // Phần chuyển vào là một khối có heading riêng ("4. Brand New") nằm sau mục n0; bỏ nó ra thì mọi mục khác y nguyên bản chụp
    const after = (await regions(result.buffer)).filter((r) => r.heading !== "4. Brand New")
    expect(after.map((r) => r.xml)).toEqual(before.map((r) => r.xml))
    expect(result.problems).toEqual([])
  })
})

describe("buildBaseFile — lỗi cấu trúc, dọn part, giới hạn gói", () => {
  it("lỗi có sẵn trong mẫu đích không làm các mục đã chép rơi về Spine", async () => {
    const result = await buildBaseFile(await forwardInput({ target: await buildV2Template({ orphanNumId: true }), spineOnly: new Set(["fixed:4.1"]), renderFromSpine: async () => renderedDoc([section("fixed:4.1", "3. Edited", "Edited from spine")]) }))
    expect(result.fellBackToSpine).toBe(false)
    expect(result.problems).toEqual([])
    expect(result.sections.find((s) => s.key === "n0")?.mode).toBe("transplant")
    expect(result.sections.find((s) => s.key === "n1")?.mode).toBe("transplant")
    expect(result.warnings.some((w) => w.includes("vấn đề cấu trúc"))).toBe(true)
  })

  it("mục chép lỗi giữa chừng: ảnh / rels đã ghi của mục đó được dọn khỏi gói", async () => {
    const plan = forwardPlan()
    plan.groups.conflict.push({ id: "c:table_columns:fixed:2.1", kind: "table_columns", old_key: "fixed:2.1", new_key: "n1", candidate_keys: [], old_columns: [["h:feature", "h:priority"]], new_columns: [["h:feature", "h:priority", "h:owner"]], choices: ["map_by_header", "keep_old_table", "ai_resolve"], ai_choices: ["ai_resolve"], decision_required: true })
    const result = await buildBaseFile(
      await forwardInput(
        {
          ...plan,
          decisions: [...FORWARD_DECISIONS, { id: "c:table_columns:fixed:2.1", choice: "map_by_header" }],
          spineOnly: new Set(["fixed:4.1"]),
          renderFromSpine: async () => renderedDoc([section("fixed:2.1", "2. Overview", "Overview from spine"), section("fixed:4.1", "3. Edited", "Edited from spine")])
        },
        { dangerous: false, overviewTrap: true }
      )
    )
    expect(result.sections.find((s) => s.key === "n1")).toMatchObject({ mode: "spine", flag: "yellow" })
    const zip = await JSZip.loadAsync(result.buffer)
    // Chỉ còn ảnh của mục Introduction; ảnh của mục Overview (chép trước khi mục lỗi) bị dọn
    expect(Object.keys(zip.files).filter((n) => /^word\/media\/transplant\d+\.png$/.test(n))).toHaveLength(1)
    const rels = await zip.file("word/_rels/document.xml.rels")!.async("string")
    expect(countOf(rels, "media/transplant")).toBe(1)
    expect(result.problems).toEqual([])
  })

  it("gói vượt giới hạn số mục ⇒ lỗi người dùng rõ ràng, không phải lỗi hạ tầng", async () => {
    const zip = await JSZip.loadAsync(await buildV2Template())
    for (let i = 0; i < 5100; i++) zip.file(`junk/${i}.txt`, "x")
    const target = await zip.generateAsync({ type: "nodebuffer" })
    await expect(buildBaseFile(await forwardInput({ target }))).rejects.toMatchObject({ statusCode: 422, code: "TEMPLATE_MIGRATION_FILE_TOO_LARGE" })
  })
})

describe("planLayout — mục khung chuyển vào heading mẫu chưa có cặp (test tay 11/11)", () => {
  const pair = (old_key: string, new_key: string | null) => ({ old_key, new_key, by: new_key ? ("section_id" as const) : null, score: 1, needs_review: false })
  const base = {
    targetHeadings: [
      { key: "n0", heading_text: "4.2.3 Performance", section_id: "fixed:4.2.3", level: 4 },
      { key: "n1", heading_text: "4.2.4 …", section_id: "unmapped", level: 4 }
    ],
    oldHeadings: [
      { key: "fixed:4.2.3", heading_text: "4.2.3 Performance", level: 3, section_id: "fixed:4.2.3" },
      { key: "fixed:4.2.4", heading_text: "4.2.4 Domain-Specific Attributes", level: 3, section_id: "fixed:4.2.4" },
      { key: "custom:c1", heading_text: "Team notes", level: 3, section_id: "custom:c1" }
    ],
    pairing: { pairs: [pair("fixed:4.2.3", "n0"), pair("fixed:4.2.4", null), pair("custom:c1", null)], followers: [], ignored_new: [], split: [] },
    groups: emptyGroups()
  }

  it("mục khung ⇒ nằm dưới heading đích, mang id mục cũ; không tạo mục riêng trống, không có heading anh em", () => {
    let n = 0
    const layout = planLayout({ ...base, decisions: [{ id: "e:fixed:4.2.4", choice: "move_to:n1" }, { id: "e:custom:c1", choice: "keep_custom" }] }, () => `CS${++n}`)
    expect(layout.newCustoms).toEqual([])
    expect(layout.entries.map((e) => [e.heading_text, e.section_id, e.kind, e.missing])).toEqual([
      ["4.2.3 Performance", "fixed:4.2.3", "target", false],
      ["4.2.4 …", "fixed:4.2.4", "target", false],
      ["Team notes", "custom:c1", "custom", false]
    ])
  })

  it("mục chữ tự do chuyển vào vẫn giữ heading gốc làm ranh giới (cách cũ)", () => {
    let n = 0
    const layout = planLayout({ ...base, decisions: [{ id: "e:fixed:4.2.4", choice: "keep_custom" }, { id: "e:custom:c1", choice: "move_to:n1" }] }, () => `CS${++n}`)
    expect(layout.entries.find((e) => e.kind === "moved")).toMatchObject({ heading_text: "Team notes", section_id: "custom:c1", new_key: "n1" })
  })
})

describe("planLayout — FLF-526: chuyển vào mục đích cùng id khi đổi mẫu có dịch (FAP → jam01)", () => {
  const pair = (old_key: string, new_key: string | null) => ({ old_key, new_key, by: new_key ? ("overlap" as const) : null, score: 1, needs_review: false })
  // "1 Product Overview" (mục riêng) ghép "2.1 Góc nhìn sản phẩm" (`fixed:1`); "High-Level Business Rules" (`fixed:1` cũ) BA chọn chuyển vào 2.1
  const base = {
    targetHeadings: [
      { key: "n0", heading_text: "1.1 Mục đích tài liệu", section_id: "slot:vision", level: 2 },
      { key: "n1", heading_text: "2.1 Góc nhìn sản phẩm", section_id: "fixed:1", level: 2 },
      { key: "n2", heading_text: "2.2 Chức năng sản phẩm", section_id: "fixed:2.2.1", level: 2 }
    ],
    oldHeadings: [
      { key: "custom:CS01", heading_text: "1 Product Overview", level: 1, section_id: "custom:CS01" },
      { key: "fixed:1", heading_text: "High-Level Business Rules", level: 2, section_id: "fixed:1" },
      { key: "fixed:2.2.1", heading_text: "2.2.1 Use Case Diagram", level: 3, section_id: "fixed:2.2.1" }
    ],
    pairing: { pairs: [pair("custom:CS01", "n1"), pair("fixed:1", "n0"), pair("fixed:2.2.1", "n2")], followers: [], ignored_new: [], split: [] },
    groups: emptyGroups(),
    decisions: [{ id: "c:placement:fixed:1", choice: "move_to:n1" }]
  }
  const ids = (layout: ReturnType<typeof planLayout>) => layout.entries.map((e) => [e.heading_text, e.section_id, e.kind])

  it("dựng toàn bộ từ Spine (đổi xuôi có dịch) ⇒ không chèn heading cũ trùng id mục đích (luôn trống), dữ liệu in dưới 2.1", () => {
    const layout = planLayout({ ...base, direction: "forward", needsTranslation: true }, () => "CSx")
    expect(ids(layout)).not.toContainEqual(["High-Level Business Rules", "fixed:1", "moved"])
    expect(layout.entries.filter((e) => e.section_id === "fixed:1")).toHaveLength(1)
  })

  it("chép khối từ file (không dịch) hoặc đổi ngược ⇒ giữ heading cũ như trước (khối chép có nội dung)", () => {
    expect(ids(planLayout({ ...base, direction: "forward" }, () => "CSx"))).toContainEqual(["High-Level Business Rules", "fixed:1", "moved"])
    expect(ids(planLayout({ ...base, direction: "reverse", needsTranslation: true }, () => "CSx"))).toContainEqual(["High-Level Business Rules", "fixed:1", "moved"])
  })
})

describe("planLayout — cấp phần tử / mục riêng theo cấp mẫu đích (test tay 11/11)", () => {
  it("mẫu đích sâu hơn một cấp ⇒ tính năng, chức năng, mục riêng giữ lại cùng dịch một cấp", () => {
    const pair = (old_key: string, new_key: string | null) => ({ old_key, new_key, by: new_key ? ("section_id" as const) : null, score: 1, needs_review: false })
    const layout = planLayout(
      {
        targetHeadings: [
          { key: "n0", heading_text: "3.1.5 Entity Relationship Diagram", section_id: "fixed:3.1.5", level: 4 },
          { key: "n1", heading_text: "5.4 Other Requirements", section_id: "fixed:5.4", level: 3 }
        ],
        oldHeadings: [
          { key: "fixed:3.1.5", heading_text: "3.1.5 Entity Relationship Diagram", level: 3, section_id: "fixed:3.1.5" },
          { key: "feature:F1", heading_text: "3.2 Authentication", level: 2, section_id: "feature:F1" },
          { key: "function:FN1", heading_text: "3.2.1 Log in", level: 3, section_id: "function:FN1" },
          { key: "fixed:5.4", heading_text: "5.4 Other Requirements", level: 2, section_id: "fixed:5.4" },
          { key: "custom:CS1", heading_text: "5.5 Glossary", level: 2, section_id: "custom:CS1" }
        ],
        pairing: {
          pairs: [pair("fixed:3.1.5", "n0"), pair("fixed:5.4", "n1"), pair("custom:CS1", null)],
          followers: [
            { old_key: "feature:F1", parent_old_key: "fixed:3.1.5", kind: "element" },
            { old_key: "function:FN1", parent_old_key: "fixed:3.1.5", kind: "element" }
          ],
          ignored_new: [],
          split: []
        },
        groups: emptyGroups(),
        decisions: [{ id: "e:custom:CS1", choice: "keep_custom" }]
      } as Parameters<typeof planLayout>[0],
      () => "CSX"
    )
    expect(layout.entries.map((e) => [e.heading_text, e.level])).toEqual([
      ["3.1.5 Entity Relationship Diagram", 4],
      ["3.2 Authentication", 3],
      ["3.2.1 Log in", 4],
      ["5.4 Other Requirements", 3],
      ["5.5 Glossary", 3]
    ])
  })
})

describe("buildBaseFile — mục riêng đứng trước mọi mục có cặp (test tay lượt 3, 11/11)", () => {
  it("thứ tự heading của file dựng ra khớp planLayout: mục riêng đầu file cũ ở cuối, mục riêng sau mục có cặp cuối cùng đứng trước nó", async () => {
    const pair = (old_key: string, new_key: string | null) => ({ old_key, new_key, by: new_key ? ("section_id" as const) : null, score: 1, needs_review: false })
    const extra = (key: string, text: string) => ({ id: `e:${key}`, old_key: key, heading_text: text, section_id: key, follower_keys: [], choices: ["keep_custom", "drop_from_print"], ai_choices: [], decision_required: true as const })
    const base = forwardPlan()
    const input = await forwardInput({
      pairing: { ...base.pairing, pairs: [pair("fixed:1.1", null), pair("fixed:2.1", "n1"), pair("custom:x", null), pair("fixed:I", "n4"), pair("fixed:4.1", null)] },
      groups: { ...base.groups, matched: [base.groups.matched[1]], extra: [extra("fixed:1.1", "1 Introduction"), extra("custom:x", "3 Extra Notes"), extra("fixed:4.1", "4 Edited")] },
      decisions: [
        { id: "e:fixed:1.1", choice: "keep_custom" },
        { id: "e:custom:x", choice: "keep_custom" },
        { id: "e:fixed:4.1", choice: "keep_custom" },
        { id: "c:record_of_changes:fixed:I", choice: "map_by_header" }
      ]
    })
    let n = 0
    const layout = planLayout(input, () => `CS${++n}`)
    const result = await buildBaseFile(input)
    const fileHeadings = (await regions(result.buffer)).map((r) => r.heading)
    expect(layout.entries.map((e) => e.heading_text)).toEqual(["1. Introduction", "2. Overview", "3 Extra Notes", "3. Edited", "4. Brand New", "Record of Changes", "4 Edited", "1 Introduction"])
    expect(fileHeadings).toEqual(layout.entries.map((e) => e.heading_text))
  })
})

describe("phần tử theo mục cha có cặp — cuối cây con của heading đích (lỗi C, test tay 11/11)", () => {
  const styles = (prefix: string) =>
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    [1, 2, 3].map((n) => `<w:style w:type="paragraph" w:styleId="${prefix}${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/></w:style>`).join("")
  const pair = (old_key: string, new_key: string | null) => ({ old_key, new_key, by: new_key ? ("section_id" as const) : null, score: 1, needs_review: false })
  /** Heading của file kết quả theo thứ tự: [chữ, cấp theo style]. */
  const headingsOf = async (buf: Buffer): Promise<[string, number][]> => {
    const pkg = await DocxPackage.load(buf)
    const body = (await pkg.requireXml(MAIN_PART)).getElementsByTagNameNS(NS.w, "body")[0]
    const out: [string, number][] = []
    for (const el of wKids(body)) {
      const m = /<w:pStyle w:val="(?:Heading|u)(\d)"\/>/.exec(xmlOf(el))
      if (m) out.push([wAll(el, "t").map((t) => t.textContent).join(""), Number(m[1])])
    }
    return out
  }

  it("FPT → mẫu kiểu IEEE: tính năng nằm dưới heading ghép với mục cha, không theo mục đứng trước (3.1 → Interfaces)", async () => {
    const source = await makeDocx({
      styles: styles("u"),
      body:
        styledP("u1", "3 Functional Requirements") +
        p("FR intro") +
        styledP("u2", "3.1 System Overview") +
        p("Overview text") +
        styledP("u2", "3.2 Login") +
        p("Login text") +
        styledP("u3", "3.2.1 Sign in") +
        p("Sign in text") +
        styledP("u1", "4 Non-Functional") +
        p("NFR text")
    })
    const target = await makeDocx({
      styles: styles("Heading"),
      body:
        styledP("Heading1", "1. Interfaces") +
        p("Guide interfaces") +
        styledP("Heading1", "2. System Features") +
        p("Guide features") +
        styledP("Heading2", "2.1 Sample Feature") +
        p("Guide sample") +
        styledP("Heading1", "3. Nonfunctional") +
        p("Guide nfr")
    })
    const oldHeadings = [
      { key: "fixed:3", heading_text: "3 Functional Requirements", level: 1, section_id: "fixed:3" },
      { key: "fixed:3.1", heading_text: "3.1 System Overview", level: 2, section_id: "fixed:3.1" },
      { key: "feature:F1", heading_text: "3.2 Login", level: 2, section_id: "feature:F1" },
      { key: "function:FN1", heading_text: "3.2.1 Sign in", level: 3, section_id: "function:FN1" },
      { key: "fixed:4", heading_text: "4 Non-Functional", level: 1, section_id: "fixed:4" }
    ]
    const input: BuildBaseFileInput = {
      target,
      targetHeadings: [
        { key: "n0", heading_text: "1. Interfaces", section_id: "fixed:3.1", level: 1 },
        { key: "n1", heading_text: "2. System Features", section_id: "fixed:3", level: 1 },
        { key: "n2", heading_text: "2.1 Sample Feature", section_id: "feature:@", level: 2 },
        { key: "n3", heading_text: "3. Nonfunctional", section_id: "fixed:4", level: 1 }
      ],
      oldHeadings,
      pairing: {
        pairs: [pair("fixed:3", "n1"), pair("fixed:3.1", "n0"), pair("fixed:4", "n3")],
        followers: [
          { old_key: "feature:F1", kind: "element", parent_old_key: "fixed:3" },
          { old_key: "function:FN1", kind: "element", parent_old_key: "fixed:3" }
        ],
        ignored_new: ["n2"],
        split: []
      },
      groups: emptyGroups(),
      decisions: [],
      direction: "forward",
      source: { buffer: source, headingKeys: oldHeadings.map((h) => h.key) }
    }
    const expected: [string, number][] = [
      ["1. Interfaces", 1],
      ["2. System Features", 1],
      // Tính năng dưới "2. System Features" được đánh số lại theo heading đích (không giữ số cũ 3.2)
      ["2.1 Login", 2],
      ["2.1.1 Sign in", 3],
      ["3. Nonfunctional", 1]
    ]
    expect(planLayout(input, () => "CSX").entries.map((e) => [e.heading_text, e.level])).toEqual(expected)
    const result = await buildBaseFile(input)
    expect(await headingsOf(result.buffer)).toEqual(expected)
    const xml = await docText(result.buffer)
    // Thân của phần tử đi cùng heading của nó, không còn nằm dưới "1. Interfaces"
    expect(xml.indexOf("Login text")).toBeGreaterThan(xml.indexOf("2. System Features"))
    expect(xml.indexOf("Overview text")).toBeLessThan(xml.indexOf("2. System Features"))

    // FLF-514: có mục dựng từ Spine (writer chạy, giữ nguyên văn mục khác) ⇒ tính năng / chức năng đã chép từ file cũ là slot của
    // chính nó, writer không chèn thêm bản thứ hai từ Spine ở cuối cây con
    const at = (id: string, heading: string, level: number, body: string): RenderedSection => ({ ...section(id, heading, body), level })
    const withSpine = await buildBaseFile({
      ...input,
      spineOnly: new Set(["fixed:4"]),
      renderFromSpine: async () =>
        renderedDoc([
          at("fixed:3.1", "1. Interfaces", 1, "Overview text"),
          at("fixed:3", "2. System Features", 1, "FR intro"),
          at("feature:F1", "2.1 Login", 2, "Login from spine"),
          at("function:FN1", "2.1.1 Sign in", 3, "Sign in from spine"),
          at("fixed:4", "3. Nonfunctional", 1, "NFR from spine")
        ])
    })
    expect(withSpine.unwritten).toEqual([])
    expect(await headingsOf(withSpine.buffer)).toEqual(expected)
    const spineXml = await docText(withSpine.buffer)
    expect(spineXml).toContain("NFR from spine")
    expect(spineXml).not.toContain("Login from spine")
    expect(spineXml.split("Sign in text").length - 1).toBe(1)
  })

  it("FLF-491: mục con cũ (follower child) nằm dưới heading đích của mục cha, giữ chữ và cấp heading con (cấp heading đích + 1)", async () => {
    const source = await makeDocx({
      styles: styles("u"),
      body:
        styledP("u1", "1 Tổng quan sản phẩm") +
        p("Overview text") +
        styledP("u2", "Mục tiêu") +
        p("Goals text") +
        styledP("u1", "2 Tiếp theo") +
        p("Next text")
    })
    const target = await makeDocx({
      styles: styles("Heading"),
      body: styledP("Heading2", "1. Product Overview") + p("Guide overview") + styledP("Heading2", "2. Next") + p("Guide next")
    })
    const oldHeadings = [
      { key: "custom:CS01", heading_text: "1 Tổng quan sản phẩm", level: 1, section_id: "custom:CS01" },
      { key: "slot:goals", heading_text: "Mục tiêu", level: 2, section_id: "slot:goals" },
      { key: "fixed:2", heading_text: "2 Tiếp theo", level: 1, section_id: "fixed:2" }
    ]
    const input: BuildBaseFileInput = {
      target,
      targetHeadings: [
        { key: "n0", heading_text: "1. Product Overview", section_id: "fixed:1", level: 2 },
        { key: "n1", heading_text: "2. Next", section_id: "fixed:2", level: 2 }
      ],
      oldHeadings,
      pairing: { pairs: [pair("custom:CS01", "n0"), pair("fixed:2", "n1")], followers: [{ old_key: "slot:goals", kind: "child", parent_old_key: "custom:CS01" }], ignored_new: [], split: [] },
      groups: emptyGroups(),
      decisions: [],
      direction: "forward",
      source: { buffer: source, headingKeys: oldHeadings.map((h) => h.key) }
    }
    const expected: [string, number][] = [
      ["1. Product Overview", 2],
      ["Mục tiêu", 3],
      ["2. Next", 2]
    ]
    expect(planLayout(input, () => "CSX").entries.map((e) => [e.heading_text, e.level])).toEqual(expected)
    const result = await buildBaseFile(input)
    expect(await headingsOf(result.buffer)).toEqual(expected)
    const xml = await docText(result.buffer)
    expect(xml.indexOf("Goals text")).toBeGreaterThan(xml.indexOf("Overview text"))
    expect(xml.indexOf("Goals text")).toBeLessThan(xml.indexOf("2. Next"))
  })

  it("IEEE → mẫu FPTU: tính năng đứng ngay sau mục cha cũ vẫn xếp sau cây con của heading đích (sau 3.1 System Overview)", async () => {
    const source = await makeDocx({
      styles: styles("u"),
      body:
        styledP("u1", "3 Requirements") +
        p("Req intro") +
        styledP("u2", "3.1 Authentication") +
        p("Auth text") +
        styledP("u2", "3.2 Payments") +
        p("Pay text") +
        styledP("u1", "4 Verification") +
        p("Verify text")
    })
    const target = await makeDocx({
      styles: styles("Heading"),
      body: styledP("Heading1", "3. Functional Requirements") + p("Guide fr") + styledP("Heading2", "3.1 System Overview") + p("Guide overview") + styledP("Heading1", "4. Non-Functional") + p("Guide nfr")
    })
    const oldHeadings = [
      { key: "fixed:3", heading_text: "3 Requirements", level: 1, section_id: "fixed:3" },
      { key: "feature:F1", heading_text: "3.1 Authentication", level: 2, section_id: "feature:F1" },
      { key: "feature:F2", heading_text: "3.2 Payments", level: 2, section_id: "feature:F2" },
      { key: "fixed:4", heading_text: "4 Verification", level: 1, section_id: "fixed:4" }
    ]
    const input: BuildBaseFileInput = {
      target,
      targetHeadings: [
        { key: "n0", heading_text: "3. Functional Requirements", section_id: "fixed:3", level: 1 },
        { key: "n1", heading_text: "3.1 System Overview", section_id: "fixed:3.1", level: 2 },
        { key: "n2", heading_text: "4. Non-Functional", section_id: "fixed:4", level: 1 }
      ],
      oldHeadings,
      pairing: {
        pairs: [pair("fixed:3", "n0"), pair("fixed:4", "n2")],
        followers: [
          { old_key: "feature:F1", kind: "element", parent_old_key: "fixed:3" },
          { old_key: "feature:F2", kind: "element", parent_old_key: "fixed:3" }
        ],
        ignored_new: [],
        split: []
      },
      groups: emptyGroups(),
      decisions: [],
      direction: "forward",
      source: { buffer: source, headingKeys: oldHeadings.map((h) => h.key) }
    }
    // Tính năng xếp sau 3.1 của mẫu ⇒ đánh số tiếp (không trùng số 3.1)
    const expected = ["3. Functional Requirements", "3.1 System Overview", "3.2 Authentication", "3.3 Payments", "4. Non-Functional"]
    expect(planLayout(input, () => "CSX").entries.map((e) => e.heading_text)).toEqual(expected)
    const result = await buildBaseFile(input)
    expect((await headingsOf(result.buffer)).map(([t]) => t)).toEqual(expected)
    const xml = await docText(result.buffer)
    expect(xml.indexOf("Req intro")).toBeLessThan(xml.indexOf("3.1 System Overview"))
    expect(xml.indexOf("Pay text")).toBeLessThan(xml.indexOf("4. Non-Functional"))
  })

  it("phần tử có mục cha không có cặp (mục riêng giữ lại) vẫn đi theo vùng vật lý", () => {
    const layout = planLayout(
      {
        targetHeadings: [{ key: "n0", heading_text: "1. Intro", section_id: "fixed:1", level: 1 }],
        oldHeadings: [
          { key: "fixed:1", heading_text: "1 Intro", level: 1, section_id: "fixed:1" },
          { key: "custom:c", heading_text: "2 Modules", level: 1, section_id: "custom:c" },
          { key: "feature:F1", heading_text: "2.1 Module A", level: 2, section_id: "feature:F1" }
        ],
        pairing: { pairs: [pair("fixed:1", "n0"), pair("custom:c", null)], followers: [{ old_key: "feature:F1", kind: "element", parent_old_key: "custom:c" }], ignored_new: [], split: [] },
        groups: emptyGroups(),
        decisions: [{ id: "e:custom:c", choice: "keep_custom" }]
      },
      () => "CSX"
    )
    expect(layout.entries.map((e) => [e.heading_text, e.kind])).toEqual([
      ["1. Intro", "target"],
      ["2 Modules", "custom"],
      ["2.1 Module A", "follower"]
    ])
  })
})


describe("heading con cùng mục với heading cha (pairing.children) — lỗi #5 test FLF-447", () => {
  const styles = (prefix: string) =>
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    [1, 2, 3].map((n) => `<w:style w:type="paragraph" w:styleId="${prefix}${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/></w:style>`).join("")
  const pair = (old_key: string, new_key: string | null) => ({ old_key, new_key, by: new_key ? ("section_id" as const) : null, score: 1, needs_review: false })
  const headingTexts = async (buf: Buffer): Promise<string[]> => {
    const pkg = await DocxPackage.load(buf)
    const body = (await pkg.requireXml(MAIN_PART)).getElementsByTagNameNS(NS.w, "body")[0]
    return wKids(body)
      .filter((el) => /<w:pStyle w:val="(?:Heading|u)\d"\/>/.test(xmlOf(el)))
      .map((el) => wAll(el, "t").map((t) => t.textContent).join(""))
  }
  const oldHeadings = [
    { key: "custom:CS01", heading_text: "1. Tổng quan sản phẩm", level: 1, section_id: "custom:CS01" },
    { key: "slot:scope", heading_text: "1.2 Phạm vi phát hành 1.0", level: 2, section_id: "slot:scope" },
    { key: "fixed:1", heading_text: "1.3 Quy tắc nghiệp vụ tổng quát", level: 2, section_id: "fixed:1" }
  ]
  const targetHeadings = [
    { key: "n0", heading_text: "1. Tổng quan sản phẩm", section_id: "unmapped", level: 1 },
    { key: "n1", heading_text: "1.2 Phạm vi phát hành 1.0", section_id: "slot:scope", level: 2 },
    { key: "n2", heading_text: "Trong phạm vi", section_id: "slot:scope", level: 3, guidance: "[Liệt kê các chức năng thuộc phạm vi phát hành.]" },
    { key: "n3", heading_text: "Ngoài phạm vi", section_id: "slot:scope", level: 3, guidance: "[Liệt kê các nội dung nằm ngoài phạm vi.]" },
    { key: "n4", heading_text: "1.3 Quy tắc nghiệp vụ tổng quát", section_id: "fixed:1", level: 2 }
  ]
  const pairing = { pairs: [pair("custom:CS01", "n0"), pair("slot:scope", "n1"), pair("fixed:1", "n4")], followers: [], ignored_new: [], split: [], children: ["n2", "n3"] }
  const input = async (over: Partial<BuildBaseFileInput> = {}): Promise<BuildBaseFileInput> => {
    const source = await makeDocx({
      styles: styles("u"),
      body:
        styledP("u1", "1. Tổng quan sản phẩm") +
        styledP("u2", "1.2 Phạm vi phát hành 1.0") +
        p("Trong phạm vi: quản lý tài khoản, giỏ hàng.") +
        p("Ngoài phạm vi: kho lạnh tự động.") +
        styledP("u2", "1.3 Quy tắc nghiệp vụ tổng quát") +
        p("BR-01 Mỗi đơn hàng một hợp tác xã.")
    })
    const target = await makeDocx({
      styles: styles("Heading"),
      body:
        styledP("Heading1", "1. Tổng quan sản phẩm") +
        styledP("Heading2", "1.2 Phạm vi phát hành 1.0") +
        styledP("Heading3", "Trong phạm vi") +
        p("[Liệt kê các chức năng thuộc phạm vi phát hành.]") +
        styledP("Heading3", "Ngoài phạm vi") +
        p("[Liệt kê các nội dung nằm ngoài phạm vi.]") +
        styledP("Heading2", "1.3 Quy tắc nghiệp vụ tổng quát") +
        p("[Mô tả quy tắc nghiệp vụ.]")
    })
    return {
      target,
      targetHeadings,
      oldHeadings,
      pairing,
      groups: emptyGroups(),
      decisions: [],
      direction: "forward",
      source: { buffer: source, headingKeys: oldHeadings.map((h) => h.key) },
      ...over
    }
  }
  const expected = ["1. Tổng quan sản phẩm", "1.2 Phạm vi phát hành 1.0", "1.3 Quy tắc nghiệp vụ tổng quát"]

  it("layout không có entry con, file nền không còn heading con + chữ hướng dẫn của nó; nội dung nằm dưới heading cha", async () => {
    const built = await input()
    const layout = planLayout(built, () => "CSX")
    expect(layout.entries.map((e) => e.heading_text)).toEqual(expected)
    expect(layout.entries.some((e) => e.missing)).toBe(false)
    const result = await buildBaseFile(built)
    expect(await headingTexts(result.buffer)).toEqual(expected)
    const xml = await docText(result.buffer)
    expect(xml).not.toContain("Liệt kê các chức năng")
    expect(xml).not.toContain("Liệt kê các nội dung")
    expect(xml.indexOf("Trong phạm vi: quản lý")).toBeGreaterThan(xml.indexOf("1.2 Phạm vi phát hành 1.0"))
    expect(result.sections.filter((s) => s.mode === "removed").map((s) => s.key)).toEqual(["n2", "n3"])
    expect(result.fellBackToSpine).toBe(false)
  })

  it("dựng từ Spine (không có file nền): heading con đã bỏ không làm writer lỗi định vị heading", async () => {
    const renderFromSpine = vi.fn(async (ids: readonly string[]) => renderedDoc(ids.map((id) => section(id, id, `Body ${id}`))))
    const result = await buildBaseFile(await input({ source: null, renderFromSpine }))
    expect(await headingTexts(result.buffer)).toEqual(expected)
    expect(result.sections.filter((s) => s.flag === "yellow")).toEqual([])
    expect(await docText(result.buffer)).toContain("Body slot:scope")
  })

  it("bản ghi cũ không có children ⇒ giữ hành vi cũ (heading con là mục thiếu)", async () => {
    const { children: _children, ...legacy } = pairing
    const built = await input({ pairing: legacy })
    const layout = planLayout(built, () => "CSX")
    expect(layout.entries.filter((e) => e.missing).map((e) => e.heading_text)).toEqual(["Trong phạm vi", "Ngoài phạm vi"])
    expect(await headingTexts((await buildBaseFile(built)).buffer)).toEqual(targetHeadings.map((h) => h.heading_text))
  })
})

describe("gộp nhiều mục cũ vào một mục mẫu + đánh số lại (mẫu đánh số bằng chữ)", () => {
  const styles = [1, 2, 3, 4].map((n) => `<w:style w:type="paragraph" w:styleId="u${n}"><w:name w:val="heading ${n}"/></w:style>`).join("") + `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>`
  const pair = (old_key: string, new_key: string | null) => ({ old_key, new_key, by: new_key ? ("section_id" as const) : null, score: 1, needs_review: false })
  const headings = async (buf: Buffer): Promise<[string, number][]> => {
    const pkg = await DocxPackage.load(buf)
    const body = (await pkg.requireXml(MAIN_PART)).getElementsByTagNameNS(NS.w, "body")[0]
    const out: [string, number][] = []
    for (const el of wKids(body)) {
      const m = /<w:pStyle w:val="u(\d)"\/>/.exec(xmlOf(el))
      if (m) out.push([wAll(el, "t").map((t) => t.textContent).join(""), Number(m[1])])
    }
    return out
  }

  const build = async () => {
    const source = await makeDocx({
      styles,
      body:
        styledP("u1", "I. Lịch sử thay đổi") +
        table([["Phiên bản", "Ngày", "Người thực hiện", "Mô tả"], ["1.0", "2026-01-01", "An", "Tạo mới"]]) +
        styledP("u2", "2.2.2 Đặc tả use case") +
        p("UC01 Đăng nhập") +
        styledP("u1", "3 Yêu cầu chức năng") +
        p("Giới thiệu chức năng") +
        styledP("u3", "3.1.2 Mô tả màn hình") +
        table([["Màn hình", "Chức năng"], ["SCR-01", "3.2 Tài khoản"]]) +
        styledP("u2", "3.2 Tài khoản") +
        p("Nhóm tài khoản") +
        styledP("u3", "3.2.1 Đăng nhập") +
        p("Chi tiết đăng nhập") +
        styledP("u2", "5.1 Quy tắc nghiệp vụ") +
        p("BR-01 Mật khẩu ≥ 8 ký tự")
    })
    const target = await makeDocx({
      styles,
      body:
        table([["Người thực hiện", "Ngày", "Lý do thay đổi", "Phiên bản"], ["", "", "", ""]]) +
        styledP("u1", "3. Yêu cầu") +
        p("[Hướng dẫn yêu cầu]") +
        styledP("u2", "3.1 Giao diện người dùng") +
        p("[Hướng dẫn giao diện]") +
        styledP("u2", "3.2 Chức năng") +
        p("[Hướng dẫn chức năng]") +
        styledP("u2", "3.3 Chất lượng dịch vụ") +
        p("[Hướng dẫn chất lượng]")
    })
    const oldHeadings = [
      { key: "fixed:I", heading_text: "I. Lịch sử thay đổi", level: 1, section_id: "fixed:I" },
      { key: "fixed:2.2.2", heading_text: "2.2.2 Đặc tả use case", level: 2, section_id: "fixed:2.2.2" },
      { key: "group:3", heading_text: "3 Yêu cầu chức năng", level: 1, section_id: "group:3" },
      { key: "fixed:3.1.2", heading_text: "3.1.2 Mô tả màn hình", level: 3, section_id: "fixed:3.1.2" },
      { key: "feature:F1", heading_text: "3.2 Tài khoản", level: 2, section_id: "feature:F1" },
      { key: "function:FN1", heading_text: "3.2.1 Đăng nhập", level: 3, section_id: "function:FN1" },
      { key: "fixed:5.1", heading_text: "5.1 Quy tắc nghiệp vụ", level: 2, section_id: "fixed:5.1" }
    ]
    const groups = emptyGroups()
    groups.extra = ["fixed:2.2.2", "fixed:5.1"].map((k) => ({ id: `e:${k}`, old_key: k, heading_text: k, section_id: k, follower_keys: [], choices: ["keep_custom", "drop_from_print", "move_to:n2"], ai_choices: [], decision_required: true as const }))
    groups.conflict = [{ id: "c:record_of_changes:fixed:I", kind: "record_of_changes", old_key: "fixed:I", new_key: null, candidate_keys: [], old_columns: [], new_columns: [], choices: ["map_by_header", "keep_custom", "drop_from_print", "ai_resolve"], ai_choices: ["ai_resolve"], decision_required: true }]
    const input: BuildBaseFileInput = {
      target,
      targetHeadings: [
        { key: "n0", heading_text: "3. Yêu cầu", section_id: "unmapped", level: 1 },
        { key: "n1", heading_text: "3.1 Giao diện người dùng", section_id: "fixed:3.1.2", level: 2 },
        { key: "n2", heading_text: "3.2 Chức năng", section_id: "group:3", level: 2 },
        { key: "n3", heading_text: "3.3 Chất lượng dịch vụ", section_id: "group:4.2", level: 2 }
      ],
      oldHeadings,
      pairing: {
        pairs: [pair("fixed:I", null), pair("fixed:2.2.2", null), pair("group:3", "n2"), pair("fixed:3.1.2", "n1"), pair("fixed:5.1", null)],
        followers: [
          { old_key: "feature:F1", kind: "element", parent_old_key: "group:3" },
          { old_key: "function:FN1", kind: "element", parent_old_key: "group:3" }
        ],
        ignored_new: [],
        split: []
      },
      groups,
      decisions: [
        { id: "e:fixed:2.2.2", choice: "move_to:n2" },
        { id: "e:fixed:5.1", choice: "move_to:n2" },
        { id: "c:record_of_changes:fixed:I", choice: "map_by_header" }
      ],
      direction: "forward",
      source: { buffer: source, headingKeys: oldHeadings.map((h) => h.key) }
    }
    return { input, result: await buildBaseFile(input) }
  }

  it("phần gộp ở cấp đích + 1, sau nhóm chức năng; heading cũ có số được đánh số lại dưới 3.2; layout khớp file", async () => {
    const { input, result } = await build()
    const expected: [string, number][] = [
      ["3. Yêu cầu", 1],
      ["3.1 Giao diện người dùng", 2],
      ["3.2 Chức năng", 2],
      ["3.2.1 Tài khoản", 3],
      ["3.2.1.1 Đăng nhập", 4],
      ["3.2.2 Đặc tả use case", 3],
      ["3.2.3 Quy tắc nghiệp vụ", 3],
      ["3.3 Chất lượng dịch vụ", 2]
    ]
    expect(await headings(result.buffer)).toEqual(expected)
    expect(planLayout(input, () => "C").entries.filter((e) => e.heading_text.trim()).map((e) => [e.heading_text, e.level])).toEqual(expected)
    expect(result.problems).toEqual([])
  })

  it("ô bảng có chữ đúng bằng heading cũ đổi theo số mới; chuỗi con không bị thay", async () => {
    const doc = await docText((await build()).result.buffer)
    expect(doc).toContain(">3.2.1 Tài khoản<")
    expect(doc).not.toContain(">3.2 Tài khoản<")
  })

  it("bảng lịch sử cũ ghép vào bảng lịch sử đứng trước heading đầu của mẫu, theo tên cột", async () => {
    const { result } = await build()
    const doc = await docText(result.buffer)
    expect(doc.indexOf("Tạo mới")).toBeGreaterThan(-1)
    expect(doc.indexOf("Tạo mới")).toBeLessThan(doc.indexOf("3. Yêu cầu"))
    expect(result.sections.find((s) => s.key === "fixed:I")).toMatchObject({ mode: "table_mapped" })
    expect(doc).not.toContain(">I. Lịch sử thay đổi<")
  })
})
