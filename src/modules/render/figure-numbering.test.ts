import JSZip from "jszip"
import { describe, expect, it } from "vitest"
import { DOMParser } from "@xmldom/xmldom"
import { NS, wAll, wAttr } from "../docx-ooxml/xml.js"
import { parseDocument } from "../import/parse.service.js"
import { writeDocx } from "./docx-writer.js"
import { FIGURE_SEQ_INSTR, figureCaptionText, hasTableOfFigures, insertTableOfFigures, numberFigureCaptions } from "./figure-numbering.js"
import type { Block, RenderedDocument } from "./rendered-document.types.js"
import { writeTemplateDocx } from "./template-docx-writer.js"
import { makePng, readZipText } from "./zip.test-helper.js"

const png = makePng(40, 20)
const img = (caption?: string): Block => ({ type: "image", png, ...(caption ? { caption } : {}) })
const doc = (blocks: Block[]): RenderedDocument => ({
  projectId: "650000000000000000000001",
  projectName: "Lumen",
  version: "v0.1",
  source: "draft",
  generatedAt: "2026-12-08T00:00:00Z",
  recordOfChanges: [],
  sections: [{ id: "fixed:1", number: "1", heading: "Product Overview", level: 1, blocks }]
})

describe("figureCaptionText", () => {
  it("Figure NN - <tên> hai chữ số, từ 100 ba chữ số; tiếng Việt là Hình; gạch nối thường", () => {
    expect(figureCaptionText(3, "Context Diagram", "en")).toBe("Figure 03 - Context Diagram")
    expect(figureCaptionText(12, "Sơ đồ ngữ cảnh", "vi")).toBe("Hình 12 - Sơ đồ ngữ cảnh")
    expect(figureCaptionText(104, "ERD", undefined)).toBe("Figure 104 - ERD")
    expect(figureCaptionText(1, "x", "en")).not.toContain("—")
  })
})

describe("writeDocx - tên hình đánh số + Table of Figures", () => {
  it("3 hình ⇒ Figure 01..03 dưới ảnh, style caption, trường SEQ có sẵn kết quả, ảnh giữ liền tên hình; ToF sau mục lục có cache", async () => {
    const out = await writeDocx(doc([img("Context Diagram"), img(), img("Use Case Diagram"), { type: "image", png: "diagram-error:D9", caption: "Entity Relationship Diagram - image pending" }]))
    const xml = readZipText(out, "word/document.xml")
    const styles = readZipText(out, "word/styles.xml")
    expect(styles).toMatch(/w:styleId="Caption"[\s\S]*?<w:name w:val="caption"\/>[\s\S]*?<w:color w:val="2E75B5"\/>/)
    expect(xml).toContain(`w:instr="${FIGURE_SEQ_INSTR.replace(/"/g, "&quot;")}"`)
    // Số theo thứ tự xuất, ảnh không tên không được đánh số; placeholder vẫn có số
    const captions = [...xml.matchAll(/<w:pStyle w:val="Caption"\/>[\s\S]*?<\/w:p>/g)].map((m) => [...m[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join(""))
    expect(captions).toEqual(["Figure 01 - Context Diagram", "Figure 02 - Use Case Diagram", "Figure 03 - Entity Relationship Diagram - image pending"])
    expect(xml).toContain("<w:keepNext/>")
    // Table of Figures: tiêu đề, trường TOC \c "Figure", cache đủ 3 dòng, đứng sau mục lục
    expect(xml).toContain("Table of Figures")
    expect(xml).toMatch(/TOC \\c &quot;Figure&quot;/)
    expect(xml.indexOf("Table of Figures")).toBeGreaterThan(xml.indexOf("Table of Contents"))
    expect(xml.indexOf("Table of Figures")).toBeLessThan(xml.indexOf("Product Overview"))
    for (const line of captions) expect(xml.split(`>${line}<`).length - 1).toBeGreaterThanOrEqual(1)
  })

  it("tiếng Việt ⇒ Hình 01 + Danh mục hình; không có hình ⇒ không có Table of Figures", async () => {
    const vi = readZipText(await writeDocx(doc([img("Sơ đồ ngữ cảnh")]), { language: "vi" }), "word/document.xml")
    expect(vi).toContain("Danh mục hình")
    expect(vi).toMatch(/Hình <\/w:t>[\s\S]*?>01<[\s\S]*?> - Sơ đồ ngữ cảnh</)
    const none = readZipText(await writeDocx(doc([{ type: "paragraph", runs: [{ text: "Hello" }] }])), "word/document.xml")
    expect(none).not.toContain("Table of Figures")
  })

  it("upload lại file vừa xuất: dòng tên hình là caption, không thành heading / mục riêng", async () => {
    const parsed = await parseDocument(await writeDocx(doc([img("Context Diagram"), img("Use Case Diagram")])))
    const figureLines = parsed.blocks.filter((b) => /^Figure \d+ - /.test(b.text))
    expect(figureLines.length).toBeGreaterThanOrEqual(2)
    expect(figureLines.every((b) => b.kind !== "heading")).toBe(true)
  })
})

// ─── writer giữ file khách ────────────────────────────────────────

const STYLES = `<w:styles xmlns:w="${NS.w}"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`
const heading = (text: string) => `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`
const para = (text: string) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`
const tocField = `<w:p><w:r><w:t>Table of Contents</w:t></w:r></w:p><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC \\o "1-3" \\h </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1 Requirements</w:t></w:r></w:p><w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`
const customerToF = `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC \\h \\z \\c "Figure" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Figure 1 - Old</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>`
const customerCaption = `<w:p><w:r><w:t>Figure </w:t></w:r><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> SEQ Figure \\* ARABIC </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t>: Khách vẽ</w:t></w:r></w:p>`

async function customerFile(front: string, tail = "") {
  const zip = new JSZip()
  zip.file("[Content_Types].xml", `<Types xmlns="${NS.ct}"><Default Extension="xml" ContentType="application/xml"/></Types>`)
  zip.file("word/document.xml", `<w:document xmlns:w="${NS.w}" xmlns:r="${NS.r}"><w:body>${front}${heading("Requirements")}${para("Body text written by the customer.")}${tail}<w:sectPr/></w:body></w:document>`)
  zip.file("word/styles.xml", STYLES)
  zip.file("word/_rels/document.xml.rels", `<Relationships xmlns="${NS.rels}"></Relationships>`)
  return zip.generateAsync({ type: "nodebuffer" })
}

const writeCustomer = async (input: Buffer, blocks: Block[], language?: "en" | "vi") => {
  const parsed = await parseDocument(input)
  const rendered = doc(blocks)
  rendered.sections[0] = { ...rendered.sections[0], heading: "Requirements" }
  const out = await writeTemplateDocx(rendered, input, [{ block_id: parsed.blocks.find((b) => b.kind === "heading")!.block_id, section_id: "fixed:1" }], [], { language })
  return readZipText(out, "word/document.xml")
}
const textOfCaptions = (xml: string) => [...xml.matchAll(/<w:p>(?:(?!<\/w:p>)[\s\S])*?SEQ Figure(?:(?!<\/w:p>)[\s\S])*?<\/w:p>/g)].map((m) => [...m[0].matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((t) => t[1]).join(""))

describe("writeTemplateDocx - tên hình FlintFlow trong file khách", () => {
  it("file có mục lục, chưa có danh mục hình ⇒ hình FlintFlow có Figure NN dưới ảnh + Table of Figures ngay sau mục lục", async () => {
    const xml = await writeCustomer(await customerFile(tocField), [{ type: "paragraph", runs: [{ text: "New text" }] }, img("Context Diagram"), img("Use Case Diagram")])
    expect(textOfCaptions(xml)).toEqual(["Figure 01 - Context Diagram", "Figure 02 - Use Case Diagram"])
    expect(xml).toMatch(/TOC \\h \\z \\c "Figure"/)
    expect(xml.indexOf("Table of Figures")).toBeGreaterThan(xml.indexOf("1 Requirements"))
    expect(xml.indexOf("Table of Figures")).toBeLessThan(xml.indexOf(">Requirements<"))
  })

  it("file đã có danh mục hình ⇒ không thêm cái thứ hai; tên hình khách giữ nguyên chữ nhưng được đếm vào dãy số", async () => {
    const xml = await writeCustomer(await customerFile(tocField + customerToF + customerCaption), [img("Context Diagram")], "vi")
    expect(xml.match(/\\c "Figure"/g)).toHaveLength(1)
    expect(xml).not.toContain("Danh mục hình")
    expect(textOfCaptions(xml)).toEqual(["Figure 1: Khách vẽ", "Hình 02 - Context Diagram"])
  })

  it("không có hình FlintFlow ⇒ không chèn Table of Figures", async () => {
    const xml = await writeCustomer(await customerFile(tocField), [{ type: "paragraph", runs: [{ text: "Only text" }] }])
    expect(xml).not.toContain("Table of Figures")
  })
})

describe("numberFigureCaptions / insertTableOfFigures (hàm thuần trên XML)", () => {
  const parse = (body: string) => new DOMParser().parseFromString(`<w:document xmlns:w="${NS.w}"><w:body>${body}</w:body></w:document>`, "text/xml") as unknown as Document
  it("không có mục lục ⇒ không chèn; đã có ⇒ hasTableOfFigures", () => {
    const xml = parse(`${heading("A")}<w:p><w:fldSimple w:instr='${FIGURE_SEQ_INSTR}'><w:r><w:t>00</w:t></w:r></w:fldSimple></w:p>`)
    const { entries, ours } = numberFigureCaptions(xml)
    expect(ours).toBe(1)
    expect(wAttr(wAll(xml, "fldSimple")[0], "instr")).toBe(FIGURE_SEQ_INSTR)
    expect(wAll(xml, "t").map((t) => t.textContent)).toContain("01")
    expect(insertTableOfFigures(xml, entries, "en")).toBe(false)
    expect(hasTableOfFigures(parse(customerToF))).toBe(true)
  })
})
