import { describe, expect, it } from "vitest"
import { makeDocx, p, W_NS_DECL } from "../docx-ooxml/testing/make-docx.js"
import { headingStylesOfDocx, readHeadingStyles } from "./heading-styles.js"

const stylesXml = (inner: string): string => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W_NS_DECL}>${inner}</w:styles>`

const DEFAULTS = `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>`

describe("readHeadingStyles", () => {
  it("styleId bản địa hoá: nhận heading theo w:name, kế thừa qua basedOn, đổi twip sang cm", () => {
    const xml = stylesXml(
      DEFAULTS +
        `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:rFonts w:ascii="Times New Roman"/></w:rPr></w:style>` +
        `<w:style w:type="paragraph" w:styleId="u1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:rPr><w:b/><w:caps/><w:color w:val="c00000"/><w:sz w:val="32"/></w:rPr></w:style>` +
        `<w:style w:type="paragraph" w:styleId="u2"><w:name w:val="heading 2"/><w:basedOn w:val="u1"/><w:pPr><w:ind w:left="567"/></w:pPr><w:rPr><w:caps w:val="0"/><w:i/><w:sz w:val="28"/></w:rPr></w:style>`
    )
    expect(readHeadingStyles(xml)).toEqual([
      { level: 1, font: "Times New Roman", size_pt: 16, color: "C00000", bold: true, italic: false, caps: true, indent_cm: null },
      { level: 2, font: "Times New Roman", size_pt: 14, color: "C00000", bold: true, italic: true, caps: false, indent_cm: 1 }
    ])
  })

  it("style chỉ có outlineLvl vẫn là heading; tên heading N thắng khi trùng cấp", () => {
    const xml = stylesXml(
      `<w:style w:type="paragraph" w:styleId="MyH3"><w:name w:val="My H3"/><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:color w:val="00FF00"/></w:rPr></w:style>` +
        `<w:style w:type="paragraph" w:styleId="Big"><w:name w:val="Big"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:color w:val="111111"/></w:rPr></w:style>` +
        `<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="Heading 1"/><w:rPr><w:color w:val="222222"/></w:rPr></w:style>`
    )
    const out = readHeadingStyles(xml)
    expect(out.map((s) => [s.level, s.color])).toEqual([
      [1, "222222"],
      [3, "00FF00"]
    ])
  })

  it("giá trị không đặt ở đâu ⇒ null / false; màu auto ⇒ null", () => {
    const xml = stylesXml(`<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:rPr><w:color w:val="auto"/></w:rPr></w:style>`)
    expect(readHeadingStyles(xml)).toEqual([{ level: 1, font: null, size_pt: null, color: null, bold: false, italic: false, caps: false, indent_cm: null }])
  })

  it("bỏ qua style ký tự và cấp > 3", () => {
    const xml = stylesXml(
      `<w:style w:type="character" w:styleId="H1Char"><w:name w:val="heading 1"/></w:style>` +
        `<w:style w:type="paragraph" w:styleId="H4"><w:name w:val="heading 4"/></w:style>`
    )
    expect(readHeadingStyles(xml)).toEqual([])
  })
})

describe("headingStylesOfDocx", () => {
  it("đọc styles.xml trong file .docx", async () => {
    const buffer = await makeDocx({ body: p("x"), styles: `<w:style w:type="paragraph" w:styleId="u1"><w:name w:val="heading 1"/><w:rPr><w:sz w:val="40"/></w:rPr></w:style>` })
    expect((await headingStylesOfDocx(buffer)).map((s) => s.size_pt)).toEqual([20])
  })

  it("file hỏng ⇒ []", async () => {
    expect(await headingStylesOfDocx(Buffer.from("not a zip"))).toEqual([])
  })
})
