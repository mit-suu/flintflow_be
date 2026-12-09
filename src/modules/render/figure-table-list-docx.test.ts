import { describe, expect, it } from "vitest"
import { parseXml, serializeXml, wAll, wAttr } from "../docx-ooxml/xml.js"
import { fillListPages, hasFigureTableListEntries, listPagesFromText, markListEntriesForPaging, refreshFigureTableLists } from "./figure-table-list-docx.js"

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
const p = (text: string, extra = "") => `<w:p>${extra}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
/** Dòng danh sách tĩnh kiểu Google Docs: link trỏ vào bookmark không có trong file, số trang chữ cứng. */
const staticEntry = (text: string, page: string, anchor = "_heading=") =>
  `<w:p><w:pPr><w:ind w:left="200"/></w:pPr><w:hyperlink w:anchor="${anchor}"><w:r><w:rPr><w:b/></w:rPr><w:t>${text}</w:t></w:r><w:r><w:t>${page}</w:t></w:r></w:hyperlink></w:p>`
const docOf = (body: string) => parseXml(`<w:document ${W}><w:body>${body}<w:sectPr/></w:body></w:document>`)
const textOf = (el: Element) => wAll(el, "t").map((t) => t.textContent ?? "").join("")
const bodyParagraphs = (xml: Document) => wAll(xml, "p").filter((x) => (x.parentNode as Element | null)?.localName === "body")

/** Dòng danh mục: chữ tên + đích link + lệnh PAGEREF. */
const entriesAfter = (xml: Document, title: string) => {
  const paras = bodyParagraphs(xml)
  const start = paras.findIndex((x) => textOf(x) === title)
  const out: { text: string; anchor: string | null; instr: string }[] = []
  for (const x of paras.slice(start + 1)) {
    const link = wAll(x, "hyperlink")[0]
    if (!link) break
    out.push({ text: wAll(link, "t")[0]?.textContent ?? "", anchor: wAttr(link, "anchor"), instr: wAll(x, "instrText").map((i) => i.textContent).join("").trim() })
  }
  return out
}
const bookmarkBefore = (xml: Document, name: string): string => {
  const start = wAll(xml, "bookmarkStart").find((b) => wAttr(b, "name") === name)
  if (!start) return "MISSING"
  // chữ từ bookmark tới hết đoạn chứa nó
  let text = ""
  for (let n: Node | null = start; n; n = n.nextSibling) if (n.nodeType === 1) text += textOf(n as Element)
  return text
}

describe("refreshFigureTableLists", () => {
  it("danh sách tĩnh link hỏng ⇒ dựng lại đủ mọi tên hình / tên bảng, link tới đúng tên, số trang là PAGEREF (cache lấy từ dòng cũ)", () => {
    const xml = docOf(
      p("Table of Figures") +
        staticEntry("Figure 1 - Context Diagram", "6", "bookmark=id.abc") +
        p("Table of Tables") +
        staticEntry("Table 1 - Actors", "9") +
        `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>1. Product Overview</w:t></w:r></w:p>` +
        p("Figure 1 - Context Diagram") +
        p("Table 1 - Actors") +
        // hai ảnh + hai tên hình chung một đoạn, ngăn bằng xuống dòng
        `<w:p><w:r><w:t>Figure 2 - Use Case - Guest</w:t></w:r><w:r><w:br/></w:r><w:r><w:t>Figure 3 - Use Case - Grower</w:t></w:r></w:p>` +
        p("Table 1 - Actors is the table every later section refers back to when it needs to name who does what in a use case, so read it first and keep it at hand while reading the descriptions that follow later on in the document text body.") +
        p("Bảng 2: Thực thể")
    )
    expect(refreshFigureTableLists(xml)).toBe(2)
    const figures = entriesAfter(xml, "Table of Figures")
    expect(figures.map((e) => e.text)).toEqual(["Figure 1 - Context Diagram", "Figure 2 - Use Case - Guest", "Figure 3 - Use Case - Grower"])
    for (const e of figures) {
      expect(e.instr).toBe(`PAGEREF ${e.anchor} \\h`)
      expect(bookmarkBefore(xml, e.anchor!).startsWith(e.text)).toBe(true)
    }
    // Dòng cũ khớp tên ⇒ số trang cũ làm cache; dòng mới ⇒ trống tới khi Word / LibreOffice tính
    const firstLine = bodyParagraphs(xml)[1]
    expect(textOf(firstLine)).toBe("Figure 1 - Context Diagram6")
    expect(wAll(firstLine, "tab").some((t) => (t.parentNode as Element | null)?.localName === "r")).toBe(true)
    // pPr của dòng cũ giữ lại + tab phải chấm dẫn
    expect(serializeXml(xml)).toContain('w:leader="dot"')
    expect(wAll(firstLine, "ind").length).toBe(1)
    const tables = entriesAfter(xml, "Table of Tables")
    // đoạn văn dài bắt đầu bằng "Table 1 - …" không phải tên bảng
    expect(tables.map((e) => e.text)).toEqual(["Table 1 - Actors", "Bảng 2: Thực thể"])
    expect(tables.every((e) => bookmarkBefore(xml, e.anchor!).startsWith(e.text))).toBe(true)
    expect(serializeXml(xml)).not.toContain("bookmark=id.abc")
  })

  it("heading danh mục rỗng (bản in mẫu chuẩn) ⇒ chèn dòng ngay sau heading; dòng mục lục nhắc 'Table of Figures' không phải heading", () => {
    const xml = docOf(
      `<w:sdt><w:sdtContent><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC \\o "1-3" \\h </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>` +
        `<w:hyperlink w:anchor="_Toc1"><w:r><w:t>Table of Figures</w:t></w:r></w:hyperlink></w:p><w:p><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p></w:sdtContent></w:sdt>` +
        `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Table of Figures</w:t></w:r></w:p>` +
        `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>1 Product Overview</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t xml:space="preserve">Figure </w:t></w:r><w:fldSimple w:instr="SEQ Figure \\# &quot;00&quot;"><w:r><w:t>01</w:t></w:r></w:fldSimple><w:r><w:t xml:space="preserve"> - Context</w:t></w:r></w:p>`
    )
    expect(refreshFigureTableLists(xml)).toBe(1)
    const entries = entriesAfter(xml, "Table of Figures")
    expect(entries.map((e) => e.text)).toEqual(["Figure 01 - Context"])
    expect(bookmarkBefore(xml, entries[0].anchor!)).toBe("Figure 01 - Context")
    // dòng mục lục không đổi
    expect(wAll(xml, "hyperlink").filter((h) => wAttr(h, "anchor") === "_Toc1").length).toBe(1)
  })

  it("dòng cuối của danh sách cũ mang ngắt section (trang danh mục là section riêng) ⇒ ngắt chuyển sang dòng mới cuối, không mất", () => {
    const sect = '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr>'
    const xml = docOf(
      p("Table of Figures") +
        staticEntry("Figure 1 - A", "3") +
        `<w:p><w:pPr><w:ind w:left="200"/>${sect}</w:pPr><w:hyperlink w:anchor="_heading="><w:r><w:t>Figure 2 - B4</w:t></w:r></w:hyperlink></w:p>` +
        `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>I. Record of Changes</w:t></w:r></w:p>` +
        p("Figure 1 - A") +
        p("Figure 2 - B") +
        p("Figure 3 - C")
    )
    const sectionsBefore = wAll(xml, "sectPr").length
    expect(refreshFigureTableLists(xml)).toBe(1)
    expect(wAll(xml, "sectPr").length).toBe(sectionsBefore)
    const paras = bodyParagraphs(xml)
    const holder = wAll(xml, "sectPr").find((s) => (s.parentNode?.parentNode?.parentNode as Element | null)?.localName === "body")!.parentNode!.parentNode as Element
    // ngắt nằm ở dòng danh mục cuối (Figure 3), ngay trước heading kế tiếp
    expect(textOf(holder).startsWith("Figure 3 - C")).toBe(true)
    expect(textOf(paras[paras.indexOf(holder) + 1])).toBe("I. Record of Changes")
  })

  it("danh mục là trường Word (TOC \\c) ⇒ không đụng; tài liệu không có tên hình nào ⇒ giữ nguyên", () => {
    const field = docOf(
      p("Table of Figures") +
        `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText> TOC \\h \\z \\c "Figure" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>Figure 1 - A</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` +
        p("Figure 1 - A")
    )
    const before = serializeXml(field)
    expect(refreshFigureTableLists(field)).toBe(0)
    expect(serializeXml(field)).toBe(before)

    const none = docOf(p("Table of Figures") + p("1 Introduction"))
    const noneBefore = serializeXml(none)
    expect(refreshFigureTableLists(none)).toBe(0)
    expect(serializeXml(none)).toBe(noneBefore)
  })
})

describe("số trang ghi sẵn của danh mục (markListEntriesForPaging → listPagesFromText → fillListPages)", () => {
  const built = () => {
    const xml = docOf(p("Table of Figures") + p("Table of Tables") + p("1. Overview") + p("Figure 1 - Context") + p("Figure 2 - Use Case") + p("Table 1 - Actors"))
    refreshFigureTableLists(xml)
    return xml
  }
  const pagesOf = (xml: Document) => wAll(xml, "hyperlink").map((h) => {
    const runs = wAll(h, "r")
    const sep = runs.findIndex((r) => wAll(r, "fldChar").some((f) => wAttr(f, "fldCharType") === "separate"))
    return textOf(runs[sep + 1])
  })

  it("không nhờ Word cập nhật trường: PAGEREF không mang w:dirty", () => {
    const xml = built()
    expect(hasFigureTableListEntries(xml)).toBe(true)
    expect(wAll(xml, "fldChar").some((f) => wAttr(f, "dirty") !== null)).toBe(false)
  })

  it("bản dàn trang: dấu 1pt ngay trước tab mỗi dòng; chữ PDF ⇒ số trang theo bookmark; ghi vào kết quả PAGEREF", () => {
    const probe = built()
    expect(markListEntriesForPaging(probe)).toBe(3)
    const marks = wAll(probe, "hyperlink").map((h) => {
      const runs = wAll(h, "r")
      const tab = runs.findIndex((r) => wAll(r, "tab").length > 0)
      return { mark: textOf(runs[tab - 1]), size: wAttr(wAll(runs[tab - 1], "sz")[0], "val") }
    })
    expect(marks).toEqual([
      { mark: "FFQfigurex1Q", size: "2" },
      { mark: "FFQfigurex2Q", size: "2" },
      { mark: "FFQtablex1Q", size: "2" }
    ])
    // Chữ PDF như LibreOffice trả: dấu dính tên, số trang sau khoảng trắng / xuống dòng; dòng thiếu số không đọc nhầm chữ dòng sau
    const pages = listPagesFromText([
      "Page | 6\nTable of Figures\nFigure 1 - ContextFFQfigurex1Q 10\nFigure 2 - Use CaseFFQfigurex2Q\n11",
      "Table of Tables\nTable 1 - ActorsFFQtablex1Q\nIntroduction"
    ])
    expect([...pages]).toEqual([["_Ref_ff_figure_1", "10"], ["_Ref_ff_figure_2", "11"]])
    const xml = built()
    expect(fillListPages(xml, pages)).toBe(2)
    expect(pagesOf(xml)).toEqual(["10", "11", ""])
    // file thật không mang dấu
    expect(textOf(xml.documentElement)).not.toContain("FFQ")
  })
})
