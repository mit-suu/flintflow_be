import { describe, expect, it, vi } from "vitest"
import { DocxPackage, MAIN_PART } from "../docx-ooxml/index.js"
import { wAll } from "../docx-ooxml/xml.js"
import { writeDocx } from "./docx-writer.js"
import { refreshFigureTableLists } from "./figure-table-list-docx.js"
import { withFigureTableListPages } from "./figure-table-list-pages.js"
import type { RenderedDocument } from "./rendered-document.types.js"

const doc = {
  projectId: "p1", projectName: "P", version: "0.1", source: "baseline", generatedAt: "2026-12-09T00:00:00.000Z", recordOfChanges: [],
  sections: [
    { id: "custom:CS01", number: "", heading: "Table of Figures", level: 1, blocks: [] },
    { id: "fixed:1", number: "1", heading: "Overview", level: 1, blocks: [{ type: "paragraph", runs: [{ text: "Figure 1 - Context" }] }] }
  ]
} as unknown as RenderedDocument

const withList = async (): Promise<Buffer> => {
  const pkg = await DocxPackage.load(await writeDocx(doc))
  refreshFigureTableLists(await pkg.requireXml(MAIN_PART))
  return pkg.toBuffer()
}
const listText = async (file: Buffer) => {
  const xml = await (await DocxPackage.load(file)).requireXml(MAIN_PART)
  return wAll(wAll(xml, "hyperlink").find((h) => (h.getAttribute("w:anchor") ?? "").startsWith("_Ref_ff"))!, "t").map((t) => t.textContent).join("")
}

describe("withFigureTableListPages", () => {
  it("dàn trang bản sao đánh dấu ⇒ ghi số trang LibreOffice tính vào dòng danh mục", async () => {
    const toPdf = vi.fn(async (probe: Buffer) => {
      expect(await listText(probe)).toContain("FFQfigurex1Q")
      return Buffer.from("%PDF-")
    })
    const out = await withFigureTableListPages(await withList(), { toPdf, pageTexts: async () => ["Figure 1 - ContextFFQfigurex1Q 7"] })
    expect(toPdf).toHaveBeenCalledOnce()
    expect(await listText(out)).toBe("Figure 1 - Context7")
  })

  it("không có danh mục ⇒ không dàn trang; Gotenberg lỗi ⇒ trả nguyên file", async () => {
    const plain = await writeDocx({ ...doc, sections: [doc.sections[1]] })
    const toPdf = vi.fn(async () => Buffer.from(""))
    expect(await withFigureTableListPages(plain, { toPdf })).toBe(plain)
    expect(toPdf).not.toHaveBeenCalled()
    const file = await withList()
    expect(await withFigureTableListPages(file, { toPdf: async () => { throw new Error("down") } })).toBe(file)
  })
})

describe("withFigureTableListPages - không phải file docx", () => {
  it("buffer hỏng / giả ⇒ trả nguyên, không ném", async () => {
    const junk = Buffer.from("not a zip")
    expect(await withFigureTableListPages(junk, { toPdf: async () => { throw new Error("không được gọi") } })).toBe(junk)
  })
})

describe("figureTableListPagesMissing", () => {
  it("có danh mục mà chưa dòng nào có số ⇒ true; đã ghi số ⇒ false; không có danh mục / không phải docx ⇒ false", async () => {
    const { figureTableListPagesMissing } = await import("./figure-table-list-pages.js")
    const empty = await withList()
    expect(await figureTableListPagesMissing(empty)).toBe(true)
    const paged = await withFigureTableListPages(empty, { toPdf: async () => Buffer.from("%PDF-"), pageTexts: async () => ["FFQfigurex1Q 3"] })
    expect(await figureTableListPagesMissing(paged)).toBe(false)
    expect(await figureTableListPagesMissing(await writeDocx({ ...doc, sections: [doc.sections[1]] }))).toBe(false)
    expect(await figureTableListPagesMissing(Buffer.from("x"))).toBe(false)
  })
})
