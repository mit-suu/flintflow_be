import { Document, HeadingLevel, Packer, Paragraph, Table, TableCell, TableRow } from "docx"
import { describe, expect, it } from "vitest"
import { blockIdOfBookmark, bookmarkName, ensureBlockBookmarks, findBlock, followsNumber, isGuidanceColor, readBlocks } from "./blocks.js"
import { DocxPackage } from "./package.js"
import { VI_HEADING_STYLES, imageRel, makeDocx, p, picture, styled, table } from "./testing/make-docx.js"
import { normalizeText, textHash } from "./text.js"
import { wAll, wAttr } from "./xml.js"

const load = async (body: string) => DocxPackage.load(await makeDocx({ body }))

/** Một đoạn hai dòng ngăn bằng ngắt dòng (Shift+Enter), không style. */
const brParagraph = (first: string, second: string) =>
  `<w:p><w:r><w:t xml:space="preserve">${first} </w:t></w:r><w:r><w:br/><w:t>${second}</w:t></w:r></w:p>`

describe("readBlocks", () => {
  it("heading theo w:name khi styleId bị bản địa hoá, theo outlineLvl của style, bỏ mục lục", async () => {
    const pkg = await load(
      styled("Mucluc1", "1 Giới thiệu\t3") +
        styled("u1", "Giới thiệu") +
        p("Đoạn mở đầu.") +
        styled("u2", "Mục đích") +
        styled("MyH3", "Phạm vi chi tiết") +
        p("Nội dung.") +
        styled("u1", "Yêu cầu")
    )
    const blocks = await readBlocks(pkg)
    expect(blocks.map((b) => [b.kind, b.level, b.heading_detector, b.text])).toEqual([
      ["heading", 1, "style", "Giới thiệu"],
      ["paragraph", null, null, "Đoạn mở đầu."],
      ["heading", 2, "style", "Mục đích"],
      ["heading", 3, "outline_level", "Phạm vi chi tiết"],
      ["paragraph", null, null, "Nội dung."],
      ["heading", 1, "style", "Yêu cầu"]
    ])
    expect(blocks[4].heading_path).toEqual(["Giới thiệu", "Mục đích", "Phạm vi chi tiết"])
    expect(blocks[5].heading_path).toEqual([])
    expect(blocks.map((b) => b.ordinal)).toEqual([0, 1, 2, 3, 4, 5])
  })

  it("FLF-252: heading gõ chung đoạn với nội dung (số mục ⏎ câu) nối tiếp heading trước ⇒ heading + phần chữ; danh sách gõ tay / số không nối tiếp không bị tách", async () => {
    const blocks = await readBlocks(
      await load(
        p("4.2.3 Performance") +
          p("Response time under 2 s.") +
          brParagraph("4.2.4 Security", "The system must ensure the security of user data.") +
          p("Users must authenticate through GitHub OAuth.") +
          brParagraph("1. Open the page", "2. Click login") +
          brParagraph("7.1 Unrelated", "Text")
      )
    )
    expect(blocks.map((b) => [b.kind, b.level, b.editable, !!b.tail])).toEqual([
      ["heading", 3, true, false],
      ["paragraph", null, true, false],
      ["heading", 3, false, false],
      ["paragraph", null, false, true],
      ["paragraph", null, true, false],
      ["paragraph", null, true, false],
      ["paragraph", null, true, false]
    ])
    expect(blocks.slice(2, 4).map((b) => b.text)).toEqual(["4.2.4 Security", "The system must ensure the security of user data."])
    expect(blocks[4].heading_path).toEqual(["4.2.4 Security"])
    expect(followsNumber([4, 2, 3], [4, 2, 4])).toBe(true)
    expect(followsNumber([4, 2, 3], [4, 3])).toBe(true)
    expect(followsNumber([4, 2, 3], [4, 2, 3, 1])).toBe(true)
    expect(followsNumber([4, 2, 3], [4, 2, 6])).toBe(false)
  })

  it("heading theo outlineLvl trực tiếp và theo mẫu số mục khi file không dùng style", async () => {
    const blocks = await readBlocks(
      await load(
        p("Chương mở", `<w:outlineLvl w:val="0"/>`) +
          p("3.2  Danh sách use case") +
          p("3.2.1\tRegister account") +
          p("1. Người dùng mở trang đăng ký.") +
          p("2024 là năm bắt đầu") +
          p("Body text", `<w:outlineLvl w:val="9"/>`)
      )
    )
    expect(blocks.map((b) => [b.kind, b.level, b.heading_detector])).toEqual([
      ["heading", 1, "outline_level"],
      ["heading", 2, "numbering_pattern"],
      ["heading", 3, "numbering_pattern"],
      ["paragraph", null, null],
      ["paragraph", null, null],
      ["paragraph", null, null]
    ])
    expect(blocks[2].heading_path).toEqual(["Chương mở", "3.2  Danh sách use case"])
  })

  it("list theo numPr trực tiếp hoặc theo style; caption; đoạn rỗng bị bỏ", async () => {
    const blocks = await readBlocks(
      await load(
        p("Mục một", `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="3"/></w:numPr>`) +
          styled("Dsach", "Mục hai") +
          p("") +
          styled("Chuthich", "Hình 1: Sơ đồ")
      )
    )
    expect(blocks.map((b) => [b.kind, b.text])).toEqual([
      ["list_item", "Mục một"],
      ["list_item", "Mục hai"],
      ["caption", "Hình 1: Sơ đồ"]
    ])
  })

  it("bảng: block table + table_cell theo ô, bảng lồng ⇒ unsupported", async () => {
    const nested = `<w:tbl><w:tr><w:tc>${p("Ô lồng")}</w:tc></w:tr></w:tbl>`
    const blocks = await readBlocks(
      await load(
        table([
          ["Use Case ID", "Name"],
          ["UC-01", "Register"]
        ]) + `<w:tbl><w:tr><w:tc>${p("Ngoài")}${nested}</w:tc></w:tr></w:tbl>`
      )
    )
    expect(blocks[0]).toMatchObject({ kind: "table", editable: false, rows: [["Use Case ID", "Name"], ["UC-01", "Register"]] })
    expect(blocks[0].text).toBe("Use Case ID | Name\nUC-01 | Register")
    expect(blocks.slice(1, 5).map((b) => [b.kind, b.text, b.cell])).toEqual([
      ["table_cell", "Use Case ID", { table: 0, row: 0, col: 0 }],
      ["table_cell", "Name", { table: 0, row: 0, col: 1 }],
      ["table_cell", "UC-01", { table: 0, row: 1, col: 0 }],
      ["table_cell", "Register", { table: 0, row: 1, col: 1 }]
    ])
    expect(blocks[4].xml_path).toBe("body/tbl[0]/tr[1]/tc[1]/p[0]")
    expect(blocks.slice(5).map((b) => [b.kind, b.text, b.editable])).toEqual([
      // text ô chỉ lấy đoạn trực tiếp; bảng lồng thành block unsupported riêng
      ["table", "Ngoài", false],
      ["table_cell", "Ngoài", true],
      ["unsupported", "Ô lồng", false]
    ])
  })

  it("text bỏ phần w:del, lấy w:ins, tab/br; paraId; ảnh và field ⇒ không sửa được", async () => {
    const blocks = await readBlocks(
      await load(
        `<w:p w14:paraId="1A2B3C4D"><w:r><w:t>Hệ </w:t></w:r><w:del w:id="1" w:author="CR-001"><w:r><w:delText>cũ</w:delText></w:r></w:del>` +
          `<w:ins w:id="2" w:author="CR-001"><w:r><w:t>mới</w:t></w:r></w:ins><w:r><w:tab/><w:t>x</w:t><w:br/><w:t>y</w:t></w:r></w:p>` +
          `<w:p><w:r><w:drawing/></w:r></w:p>` +
          `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>REF _Ref1</w:instrText></w:r><w:r><w:t>Hình 2</w:t></w:r></w:p>` +
          `<w:p><w:r><w:t>Có textbox</w:t></w:r><w:r><w:pict><w:txbxContent>${p("trong hộp")}</w:txbxContent></w:pict></w:r></w:p>`
      )
    )
    expect(blocks.map((b) => [b.kind, b.text, b.editable, b.para_id])).toEqual([
      ["paragraph", "Hệ mới\tx\ny", true, "1A2B3C4D"],
      ["image", "", false, null],
      // chữ "Hình <số>" ⇒ caption theo chữ (FLF-251); vẫn không sửa được vì là field
      ["caption", "Hình 2", false, null],
      ["paragraph", "Có textbox", false, null]
    ])
    expect(blocks[0].text_hash).toBe(textHash("Hệ  mới x y"))
  })

  it("mục lục trong content control bị bỏ, content control thường được đi vào", async () => {
    const toc = `<w:sdt><w:sdtPr><w:docPartObj><w:docPartGallery w:val="Table of Contents"/></w:docPartObj></w:sdtPr><w:sdtContent>${p("Mục lục 1")}</w:sdtContent></w:sdt>`
    const cc = `<w:sdt><w:sdtPr/><w:sdtContent>${p("Trong control")}</w:sdtContent></w:sdt>`
    // thư viện docx: content control mục lục không có docPartGallery, chỉ có field TOC
    const tocField =
      `<w:sdt><w:sdtPr/><w:sdtContent><w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText>TOC \\o "1-3"</w:instrText></w:r>` +
      `<w:r><w:fldChar w:fldCharType="separate"/></w:r></w:p>${p("1 Intro")}</w:sdtContent></w:sdt>`
    const blocks = await readBlocks(await load(toc + cc + tocField))
    expect(blocks.map((b) => [b.text, b.xml_path])).toEqual([["Trong control", "body/sdt[1]/sdtContent/p[0]"]])
  })

  it("đọc được file do thư viện docx sinh (không có paraId)", async () => {
    const doc = new Document({
      sections: [
        {
          children: [
            new Paragraph({ text: "Introduction", heading: HeadingLevel.HEADING_1 }),
            new Paragraph({ text: "Purpose text." }),
            new Table({ rows: [new TableRow({ children: [new TableCell({ children: [new Paragraph("A")] })] })] })
          ]
        }
      ]
    })
    const blocks = await readBlocks(await DocxPackage.load(await Packer.toBuffer(doc)))
    expect(blocks.map((b) => [b.kind, b.text, b.para_id])).toEqual([
      ["heading", "Introduction", null],
      ["paragraph", "Purpose text.", null],
      ["table", "A", null],
      ["table_cell", "A", null]
    ])
  })
})

describe("neo bookmark", () => {
  it("ghi bookmark ẩn cho đoạn, bảng neo _fft_ trong ô đầu; đọc lại ra đúng block id; parse lại ổn định", async () => {
    const pkg = await load(styled("u1", "Giới thiệu") + p("Nội dung") + table([["X"]]))
    const blocks = await readBlocks(pkg)
    let n = 0
    const added = ensureBlockBookmarks(blocks, () => `B${String(++n).padStart(4, "0")}`)
    expect(added).toBe(4)
    expect(blocks.map((b) => b.bookmark)).toEqual(["_ff_B0001", "_ff_B0002", "_fft_B0003", "_ff_B0004"])

    const again = await readBlocks(await DocxPackage.load(await pkg.toBuffer()))
    expect(again.map((b) => blockIdOfBookmark(b.bookmark))).toEqual(["B0001", "B0002", "B0003", "B0004"])
    expect(again.map((b) => b.text)).toEqual(blocks.map((b) => b.text))
    expect(ensureBlockBookmarks(again, () => "B9999")).toBe(0)
  })

  it("neo bảng _fft_ (FLF-178): nằm ngay trước bảng vẫn nhận; không lẫn với neo _ff_ của ô đầu; bảng lồng không được neo", async () => {
    const bm = (id: number, name: string) => `<w:bookmarkStart w:id="${id}" w:name="${name}"/><w:bookmarkEnd w:id="${id}"/>`
    const inner = `<w:tbl><w:tr><w:tc>${p("Lồng")}</w:tc></w:tr></w:tbl>`
    const blocks = await readBlocks(
      await load(bm(0, "_fft_B0003") + `<w:tbl><w:tr><w:tc><w:p>${bm(1, "_ff_B0004")}<w:r><w:t>Ô đầu</w:t></w:r></w:p>${inner}</w:tc></w:tr></w:tbl>`)
    )
    expect(blocks.map((b) => [b.kind, b.bookmark])).toEqual([
      ["table", "_fft_B0003"],
      ["table_cell", "_ff_B0004"],
      ["unsupported", null]
    ])
    expect(ensureBlockBookmarks(blocks, () => "B9999")).toBe(0)
    expect(blockIdOfBookmark("_fft_B0003")).toBe("B0003")
  })

  it("bookmark bị Word dời ra ngoài w:p gắn cho đoạn kế tiếp; bookmark trùng tên chỉ nhận lần đầu", async () => {
    const bm = (id: number, name: string) => `<w:bookmarkStart w:id="${id}" w:name="${name}"/><w:bookmarkEnd w:id="${id}"/>`
    const blocks = await readBlocks(
      await load(
        bm(0, bookmarkName("B0007")) +
          p("Sau bookmark") +
          `<w:tbl><w:tr><w:tc>${bm(1, "_ff_B0008")}${p("Trong ô")}</w:tc></w:tr></w:tbl>` +
          `<w:p>${bm(2, "_ff_B0007")}<w:r><w:t>Trùng</w:t></w:r></w:p>` +
          `<w:p>${bm(3, "_GoBack")}<w:r><w:t>Bookmark khác</w:t></w:r></w:p>`
      )
    )
    expect(blocks.map((b) => [b.text, b.bookmark])).toEqual([
      ["Sau bookmark", "_ff_B0007"],
      ["Trong ô", null],
      ["Trong ô", "_ff_B0008"],
      ["Trùng", null],
      ["Bookmark khác", null]
    ])
  })

  it("FLF-252: heading gõ chung đoạn - chỉ heading mang bookmark; đọc lại ổn định, phần chữ sau tìm lại theo nội dung", async () => {
    const pkg = await load(p("4.2.3 Performance") + brParagraph("4.2.4 Security", "The system must ensure security."))
    const blocks = await readBlocks(pkg)
    let n = 0
    expect(ensureBlockBookmarks(blocks, () => `B${String(++n).padStart(4, "0")}`)).toBe(2)
    expect(blocks.map((b) => b.bookmark)).toEqual(["_ff_B0001", "_ff_B0002", null])
    const again = await readBlocks(await DocxPackage.load(await pkg.toBuffer()))
    expect(again.map((b) => [b.kind, b.text, b.bookmark])).toEqual([
      ["heading", "4.2.3 Performance", "_ff_B0001"],
      ["heading", "4.2.4 Security", "_ff_B0002"],
      ["paragraph", "The system must ensure security.", null]
    ])
    expect(findBlock(again, { text_hash: textHash("The system must ensure security.") })?.tail).toBe(true)
  })

  it("findBlock: bookmark → paraId → text_hash duy nhất; mơ hồ ⇒ null", async () => {
    const blocks = await readBlocks(
      await load(
        `<w:p w14:paraId="0000000A"><w:bookmarkStart w:id="0" w:name="_ff_B0001"/><w:bookmarkEnd w:id="0"/><w:r><w:t>Một</w:t></w:r></w:p>` +
          `<w:p w14:paraId="0000000B"><w:r><w:t>Hai</w:t></w:r></w:p>` +
          p("Ba") +
          p("Ba")
      )
    )
    expect(findBlock(blocks, { bookmark: "_ff_B0001" })?.text).toBe("Một")
    expect(findBlock(blocks, { bookmark: "_ff_B0404", para_id: "0000000B" })?.text).toBe("Hai")
    expect(findBlock(blocks, { text_hash: textHash("Hai") })?.text).toBe("Hai")
    expect(findBlock(blocks, { text_hash: textHash("Ba") })).toBeNull()
    expect(findBlock(blocks, {})).toBeNull()
  })
})

describe("readBlocks - bổ sung P4", () => {
  it("heading theo chuỗi basedOn (style riêng dựa trên heading 2), style vòng không treo; đoạn số mục kết thúc dấu câu không phải heading", async () => {
    const styles =
      `<w:style w:type="paragraph" w:styleId="u2"><w:name w:val="heading 2"/></w:style>` +
      `<w:style w:type="paragraph" w:styleId="CongTyH2"><w:name w:val="Cong ty H2"/><w:basedOn w:val="u2"/></w:style>` +
      `<w:style w:type="paragraph" w:styleId="VongA"><w:name w:val="Vong A"/><w:basedOn w:val="VongB"/></w:style>` +
      `<w:style w:type="paragraph" w:styleId="VongB"><w:name w:val="Vong B"/><w:basedOn w:val="VongA"/></w:style>`
    const pkg = await DocxPackage.load(
      await makeDocx({
        styles,
        body: styled("CongTyH2", "Mục con") + styled("VongA", "Đoạn style vòng") + p("3.1 Người dùng đăng nhập vào hệ thống.") + p("3.1 1 lần")
      })
    )
    const blocks = await readBlocks(pkg)
    expect(blocks.map((b) => [b.kind, b.level, b.heading_detector, b.style_name])).toEqual([
      ["heading", 2, "style", "Cong ty H2"],
      ["paragraph", null, null, "Vong A"],
      ["paragraph", null, null, null],
      ["paragraph", null, null, null]
    ])
  })

  it("heading trong ô bảng không tính là heading; heading_path cắt đúng khi lên cấp", async () => {
    const blocks = await readBlocks(
      await load(
        styled("u1", "Chương 1") +
          styled("u2", "Mục 1.1") +
          `<w:tbl><w:tr><w:tc>${styled("u1", "Trong ô")}</w:tc></w:tr></w:tbl>` +
          styled("u2", "Mục 1.2") +
          p("Nội dung 1.2")
      )
    )
    expect(blocks.find((b) => b.text === "Trong ô" && b.kind !== "table")).toMatchObject({ kind: "table_cell", level: null })
    const body = blocks.find((b) => b.text === "Nội dung 1.2")!
    expect(body.heading_path).toEqual(["Chương 1", "Mục 1.2"])
  })

  it("list có numbering: numPr trực tiếp nhiều cấp, giữ thứ tự, không nhầm với heading", async () => {
    const num = (ilvl: number) => `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="7"/></w:numPr>`
    const blocks = await readBlocks(await load(p("Bước một", num(0)) + p("Bước con", num(1)) + p("Bước hai", num(0)) + p("Đoạn thường")))
    expect(blocks.map((b) => [b.kind, b.text, b.level])).toEqual([
      ["list_item", "Bước một", null],
      ["list_item", "Bước con", null],
      ["list_item", "Bước hai", null],
      ["paragraph", "Đoạn thường", null]
    ])
    expect(blocks.every((b) => b.editable)).toBe(true)
  })

  it("ô gộp: gridSpan giữ một ô, vMerge tiếp nối (ô rỗng) không sinh block; cột tính theo thứ tự w:tc", async () => {
    const tc = (content: string, tcPr = "") => `<w:tc>${tcPr ? `<w:tcPr>${tcPr}</w:tcPr>` : ""}${content}</w:tc>`
    const blocks = await readBlocks(
      await load(
        `<w:tbl><w:tblPr/><w:tblGrid/>` +
          `<w:tr>${tc(p("Tiêu đề gộp"), `<w:gridSpan w:val="2"/>`)}</w:tr>` +
          `<w:tr>${tc(p("A"), `<w:vMerge w:val="restart"/>`)}${tc(p("B"))}</w:tr>` +
          `<w:tr>${tc("<w:p/>", "<w:vMerge/>")}${tc(p("C"))}</w:tr>` +
          `</w:tbl>`
      )
    )
    expect(blocks[0]).toMatchObject({ kind: "table", rows: [["Tiêu đề gộp"], ["A", "B"], ["", "C"]] })
    expect(blocks.slice(1).map((b) => [b.text, b.cell])).toEqual([
      ["Tiêu đề gộp", { table: 0, row: 0, col: 0 }],
      ["A", { table: 0, row: 1, col: 0 }],
      ["B", { table: 0, row: 1, col: 1 }],
      ["C", { table: 0, row: 2, col: 1 }]
    ])
  })

  it("bảng lồng: bảng cấp 1 kế tiếp vẫn đánh số 1 (bảng lồng không tăng bộ đếm)", async () => {
    const nested = `<w:tbl><w:tr><w:tc>${p("Lồng")}</w:tc></w:tr></w:tbl>`
    const blocks = await readBlocks(await load(`<w:tbl><w:tr><w:tc>${p("T0")}${nested}</w:tc></w:tr></w:tbl>` + table([["T1"]])))
    expect(blocks.filter((b) => b.kind === "unsupported").map((b) => [b.text, b.rows, b.editable])).toEqual([["Lồng", [["Lồng"]], false]])
    expect(blocks.find((b) => b.text === "T1" && b.kind === "table_cell")?.cell).toEqual({ table: 1, row: 0, col: 0 })
  })

  it("ảnh + caption: ảnh ⇒ image (không sửa), caption sau ảnh ⇒ caption sửa được, cùng heading_path; textbox rỗng chữ ⇒ unsupported", async () => {
    const blocks = await readBlocks(
      await load(
        styled("u1", "Kiến trúc") +
          `<w:p><w:r><w:drawing/></w:r></w:p>` +
          styled("Chuthich", "Hình 1: Kiến trúc tổng thể") +
          `<w:p><w:r><w:pict><w:txbxContent><w:p/></w:txbxContent></w:pict></w:r></w:p>`
      )
    )
    expect(blocks.map((b) => [b.kind, b.text, b.editable, b.style_name])).toEqual([
      ["heading", "Kiến trúc", true, "heading 1"],
      ["image", "", false, null],
      ["caption", "Hình 1: Kiến trúc tổng thể", true, "caption"],
      ["unsupported", "", false, null]
    ])
    expect(blocks[1].heading_path).toEqual(["Kiến trúc"])
    expect(blocks[2].heading_path).toEqual(["Kiến trúc"])
    expect(blocks[1].xml_path).toBe("body/p[1]")
  })

  it("FLF-251: chú thích gõ bằng style heading / đoạn thường ⇒ caption theo chữ; heading thật có chữ Table/Figure vẫn là heading", async () => {
    const blocks = await readBlocks(
      await load(
        styled("u1", "2.3 Use Cases") +
          `<w:p><w:r><w:drawing/></w:r></w:p>` +
          styled("u2", "Figure 03. Use Case Diagram - Account & Workspace") +
          p("Hình 2.1: Sơ đồ ngữ cảnh") +
          styled("u2", "Table of Contents") +
          styled("u2", "Figure Management") +
          table([["Table 1", "x"]])
      )
    )
    expect(blocks.filter((b) => b.kind !== "table_cell").map((b) => [b.kind, b.level, b.text])).toEqual([
      ["heading", 1, "2.3 Use Cases"],
      ["image", null, ""],
      ["caption", null, "Figure 03. Use Case Diagram - Account & Workspace"],
      ["caption", null, "Hình 2.1: Sơ đồ ngữ cảnh"],
      ["heading", 2, "Table of Contents"],
      ["heading", 2, "Figure Management"],
      ["table", null, "Table 1 | x"]
    ])
    // caption không mở cấp heading mới
    expect(blocks[3].heading_path).toEqual(["2.3 Use Cases"])
    expect(blocks.find((b) => b.kind === "table_cell" && b.text === "Table 1")?.kind).toBe("table_cell")
  })

  it("phase 5 (T3): ảnh nhúng ⇒ image_ref = part ảnh theo rels; rel không phải ảnh / liên kết ngoài / không phải hình ⇒ null", async () => {
    const pkg = await DocxPackage.load(
      await makeDocx({
        body: picture("rIdImg1") + picture("rIdMissing") + p("Chữ"),
        extraDocRels: imageRel("rIdImg1", "image1.png"),
        extraParts: { "word/media/image1.png": Buffer.from([0x89, 0x50, 0x4e, 0x47]) }
      })
    )
    const blocks = await readBlocks(pkg)
    expect(blocks.map((b) => [b.kind, b.image_ref])).toEqual([
      ["image", "word/media/image1.png"],
      ["image", null],
      ["paragraph", null]
    ])
    expect(await pkg.binary("word/media/image1.png")).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    expect(await pkg.binary("word/media/none.png")).toBeNull()
  })

  it("FLF-252: đoạn có cả chữ lẫn ảnh ⇒ block chữ + block ảnh đúng thứ tự trong đoạn; chỉ block chữ mang bookmark, đọc lại ổn định", async () => {
    const blip = (rid: string) => `<w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:embed="${rid}"/></w:drawing></w:r>`
    const text = (t: string) => `<w:r><w:t xml:space="preserve">${t}</w:t></w:r>`
    const pkg = await DocxPackage.load(
      await makeDocx({
        body:
          // "Screen layout:" rồi ảnh màn hình (SRS WDP301)
          `<w:p>${text("Screen layout:")}${blip("rIdImg1")}</w:p>` +
          // sơ đồ rồi ngắt dòng + chú thích
          `<w:p>${blip("rIdImg2")}<w:r><w:br/></w:r>${text("Figure xx - Screen flow for Developer")}</w:p>`,
        extraDocRels: imageRel("rIdImg1", "image8.jpg") + imageRel("rIdImg2", "image4.jpg")
      })
    )
    const blocks = await readBlocks(pkg)
    expect(blocks.map((b) => [b.kind, b.text.trim(), b.image_ref, !!b.tail])).toEqual([
      ["paragraph", "Screen layout:", null, false],
      ["image", "", "word/media/image8.jpg", true],
      ["image", "", "word/media/image4.jpg", true],
      ["paragraph", "Figure xx - Screen flow for Developer", null, false]
    ])
    let n = 0
    expect(ensureBlockBookmarks(blocks, () => `B${String(++n).padStart(4, "0")}`)).toBe(2)
    const again = await readBlocks(await DocxPackage.load(await pkg.toBuffer()))
    expect(again.map((b) => [b.kind, b.bookmark])).toEqual([
      ["paragraph", "_ff_B0001"],
      ["image", null],
      ["image", null],
      ["paragraph", "_ff_B0002"]
    ])
  })

  it("ảnh gõ chung đoạn với heading ⇒ block heading (không mang ảnh) + block ảnh ngay sau, cùng mục của heading", async () => {
    const blip = (rid: string) => `<w:r><w:drawing><a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" r:embed="${rid}"/></w:drawing></w:r>`
    const pkg = await DocxPackage.load(
      await makeDocx({
        body:
          `<w:p><w:pPr><w:pStyle w:val="Heading3"/></w:pPr><w:r><w:t>2.2.1 Diagram(s)</w:t></w:r>${blip("rIdImg1")}</w:p>` +
          `<w:p>${blip("rIdImg2")}<w:r><w:br/></w:r><w:r><w:t>Figure 3 - Use Case Diagram - Grower</w:t></w:r></w:p>`,
        extraDocRels: imageRel("rIdImg1", "image45.png") + imageRel("rIdImg2", "image57.png")
      })
    )
    const blocks = await readBlocks(pkg)
    const expected = [
      ["heading", "2.2.1 Diagram(s)", null, [], false],
      ["image", "", "word/media/image45.png", ["2.2.1 Diagram(s)"], false],
      ["image", "", "word/media/image57.png", ["2.2.1 Diagram(s)"], true],
      ["caption", "Figure 3 - Use Case Diagram - Grower", null, ["2.2.1 Diagram(s)"], false]
    ]
    expect(blocks.map((b) => [b.kind, b.text.trim(), b.image_ref, b.heading_path, !!b.tail])).toEqual(expected)
    // Ảnh của heading thành đoạn riêng (writer điền mục không gặp heading chung đoạn); đọc lại bản đã lưu ra đúng dàn đó
    expect(blocks.some((b) => b.tail && b.element === blocks[0].element)).toBe(false)
    const again = await readBlocks(await DocxPackage.load(await pkg.toBuffer()))
    expect(again.map((b) => [b.kind, b.text.trim(), b.image_ref, b.heading_path, !!b.tail])).toEqual(expected)
  })

  it("ảnh nhận bookmark neo nằm ngoài w:p ngay trước nó", async () => {
    const blocks = await readBlocks(
      await load(`<w:bookmarkStart w:id="0" w:name="_ff_B0003"/><w:bookmarkEnd w:id="0"/><w:p><w:r><w:drawing/></w:r></w:p>` + p("Sau ảnh"))
    )
    expect(blocks.map((b) => [b.kind, b.bookmark])).toEqual([
      ["image", "_ff_B0003"],
      ["paragraph", null]
    ])
  })

  it("paraId lấy cho đoạn và ô bảng; bảng không có paraId; paraId trùng ⇒ findBlock không đoán", async () => {
    const blocks = await readBlocks(
      await load(
        `<w:p w14:paraId="00000001"><w:r><w:t>Đoạn</w:t></w:r></w:p>` +
          `<w:tbl><w:tr><w:tc><w:p w14:paraId="00000002"><w:r><w:t>Ô</w:t></w:r></w:p></w:tc></w:tr></w:tbl>` +
          `<w:p w14:paraId="00000003"><w:r><w:t>X</w:t></w:r></w:p><w:p w14:paraId="00000003"><w:r><w:t>Y</w:t></w:r></w:p>`
      )
    )
    expect(blocks.map((b) => [b.kind, b.para_id])).toEqual([
      ["paragraph", "00000001"],
      ["table", null],
      ["table_cell", "00000002"],
      ["paragraph", "00000003"],
      ["paragraph", "00000003"]
    ])
    expect(findBlock(blocks, { para_id: "00000002" })?.text).toBe("Ô")
    expect(findBlock(blocks, { para_id: "00000003" })).toBeNull()
  })

  it("text chuẩn hoá: hyperlink/smartTag được đọc, moveFrom bị bỏ, noBreakHyphen/cr; hash không phụ thuộc khoảng trắng", async () => {
    const [b] = await readBlocks(
      await load(
        `<w:p><w:hyperlink r:id="rId9"><w:r><w:t>Link</w:t></w:r></w:hyperlink><w:smartTag><w:r><w:t xml:space="preserve"> tag</w:t></w:r></w:smartTag>` +
          `<w:moveFrom w:id="1" w:author="CR-001"><w:r><w:t>cũ</w:t></w:r></w:moveFrom>` +
          `<w:r><w:t xml:space="preserve"> e</w:t><w:noBreakHyphen/><w:t>mail</w:t><w:cr/><w:t>x</w:t></w:r></w:p>`
      )
    )
    expect(b.text).toBe("Link tag e-mail\nx")
    expect(normalizeText("  Link \t tag  e-mail\nx ")).toBe("Link tag e-mail x")
    expect(b.text_hash).toBe(textHash("Link tag e-mail x"))
    expect(textHash("a  b")).toBe(textHash(" a b "))
    expect(textHash("a b")).not.toBe(textHash("ab"))
  })

  it("ensureBlockBookmarks: assign trả null ⇒ bỏ qua; id bookmark nối tiếp id có sẵn; chèn sau pPr", async () => {
    const pkg = await load(
      `<w:p><w:bookmarkStart w:id="41" w:name="_GoBack"/><w:bookmarkEnd w:id="41"/><w:r><w:t>Có sẵn</w:t></w:r></w:p>` + p("Có pPr", `<w:jc w:val="center"/>`) + p("Bỏ")
    )
    const blocks = await readBlocks(pkg)
    expect(ensureBlockBookmarks(blocks, (b) => (b.text === "Bỏ" ? null : `B${b.ordinal}`))).toBe(2)
    expect(blocks.map((b) => b.bookmark)).toEqual(["_ff_B0", "_ff_B1", null])
    const doc = await pkg.requireXml("word/document.xml")
    const ours = wAll(doc, "bookmarkStart").filter((x) => wAttr(x, "name")?.startsWith("_ff_"))
    expect(ours.map((x) => wAttr(x, "id"))).toEqual(["42", "43"])
    expect(Array.from(blocks[1].element.childNodes).map((n) => (n as Element).localName)).toEqual(["pPr", "bookmarkStart", "bookmarkEnd", "r"])
  })

  it("không có w:body ⇒ không block; blockIdOfBookmark với tên lạ ⇒ null", async () => {
    const pkg = await DocxPackage.load(await makeDocx({ body: p("x") }))
    const doc = await pkg.requireXml("word/document.xml")
    const body = wAll(doc, "body")[0]
    body.parentNode!.removeChild(body)
    expect(await readBlocks(pkg)).toEqual([])
    expect(blockIdOfBookmark("_GoBack")).toBeNull()
    expect(blockIdOfBookmark(null)).toBeNull()
  })
})

/** `numbering.xml`: numId 7 = dàn mục (`%1.` / `%1.%2.`), 8 = gạch đầu dòng, 9 = danh sách số một cấp (`%1)`). */
const NUMBERING =
  `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
  `<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2."/></w:lvl></w:abstractNum>` +
  `<w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl></w:abstractNum>` +
  `<w:abstractNum w:abstractNumId="3"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/><w:lvlText w:val="%1)"/></w:lvl></w:abstractNum>` +
  `<w:num w:numId="7"><w:abstractNumId w:val="1"/></w:num><w:num w:numId="8"><w:abstractNumId w:val="2"/></w:num><w:num w:numId="9"><w:abstractNumId w:val="3"/></w:num>` +
  `</w:numbering>`
const loadWithNumbering = async (body: string, styles?: string) => DocxPackage.load(await makeDocx({ body, ...(styles ? { styles } : {}), extraParts: { "word/numbering.xml": NUMBERING } }))

describe("readBlocks - tín hiệu heading FLF-343", () => {
  const bold = (text: string, pPr = "") => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
  const sized = (text: string, sz: number) => `<w:p><w:r><w:rPr><w:sz w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
  const body = "This paragraph is ordinary body text written in a full sentence for the reader."

  it("bước luồng gõ số '1. …' dưới mục nhiều cấp không phải heading cấp 1; số một cấp nối tiếp dàn số vẫn là heading", async () => {
    // Tài liệu có style heading: "1." / "4." gõ tay ngay dưới "3.3" (đã style) là danh sách bước, không phải heading
    const styledDoc = await readBlocks(await load(styled("u1", "3 Functional") + styled("u2", "3.3 Product Catalog") + p("1. The customer clicks Compare on a product") + p("4. The customer opens the comparison screen") + styled("u2", "3.4 Checkout")))
    expect(styledDoc.filter((b) => b.kind === "heading").map((b) => b.text)).toEqual(["3 Functional", "3.3 Product Catalog", "3.4 Checkout"])
    // Tài liệu không style: dàn số gõ tay vẫn nhận, "2." nối tiếp "1.2" là heading, "1." lạc dưới "2.1" thì không
    const plain = await readBlocks(await load(p("1. Introduction") + p("1.2 Scope") + p("2. Overall Description") + p("2.1 Product Perspective") + p("1. Step one of a flow")))
    expect(plain.filter((b) => b.kind === "heading").map((b) => b.text)).toEqual(["1. Introduction", "1.2 Scope", "2. Overall Description", "2.1 Product Perspective"])
    // Chỉ một heading mang style ở đầu (Record of Changes) ⇒ dàn số gõ tay phía sau vẫn nhận đủ
    const mixed = await readBlocks(await load(styled("u1", "Record of Changes") + p("1. Introduction") + p("1.1 Purpose") + p("2. Overall Description") + p("3. Requirements")))
    expect(mixed.filter((b) => b.kind === "heading").map((b) => b.text)).toEqual(["Record of Changes", "1. Introduction", "1.1 Purpose", "2. Overall Description", "3. Requirements"])
  })

  it("số mục gõ tay + in đậm ⇒ numbering_pattern kèm tín hiệu bold; không đậm ⇒ không có tín hiệu", async () => {
    const blocks = await readBlocks(await load(bold("2.1 Actors") + p(body) + p("2.2 Use Cases") + p(body)))
    expect(blocks.filter((b) => b.kind === "heading").map((b) => [b.text, b.heading_detector, b.heading_signals])).toEqual([
      ["2.1 Actors", "numbering_pattern", ["bold"]],
      ["2.2 Use Cases", "numbering_pattern", []]
    ])
  })

  it("đánh số tự động numPr (danh sách dàn mục %1.%2) + in đậm ⇒ heading `numbering` cấp ilvl+1, auto_number suy theo thứ tự; style danh sách / không đậm ⇒ list_item", async () => {
    const num = (ilvl: number) => `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="7"/></w:numPr>`
    const blocks = await readBlocks(
      await loadWithNumbering(
        bold("Overview", num(0)) + p(body) + bold("Purpose", num(1)) + bold("Scope", num(1)) + bold("Requirements", num(0)) + bold("Actors", num(1)) +
          p("A plain numbered item", num(0)) + bold("A list item in list style", `<w:pStyle w:val="Dsach"/>`)
      )
    )
    expect(blocks.map((b) => [b.kind, b.level, b.heading_detector, b.auto_number ?? null])).toEqual([
      ["heading", 1, "numbering", "1"],
      ["paragraph", null, null, null],
      ["heading", 2, "numbering", "1.1"],
      ["heading", 2, "numbering", "1.2"],
      ["heading", 1, "numbering", "2"],
      ["heading", 2, "numbering", "2.1"],
      ["list_item", null, null, null],
      ["list_item", null, null, null]
    ])
  })

  it("FLF-362: heading đánh số tự động mang number_label đúng như Word hiện (lvlText `%1.` / `%1.%2.`), đếm chung với đoạn danh sách cùng numId; heading gõ số tay ⇒ không có", async () => {
    const num = (ilvl: number, id = 7) => `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${id}"/></w:numPr>`
    const blocks = await readBlocks(
      await loadWithNumbering(
        bold("Overview", num(0)) + p(body) + bold("Purpose", num(1)) + p("A plain numbered item", num(1)) + bold("Scope", num(1)) +
          bold("Requirements", num(0)) + bold("Actors", num(1)) + p("A bullet", num(0, 8)) + bold("3.1 Typed Number")
      )
    )
    expect(blocks.filter((b) => b.kind === "heading").map((b) => [b.text, b.number_label ?? null])).toEqual([
      ["Overview", "1."],
      ["Purpose", "1.1."],
      // "A plain numbered item" (1.2) chiếm một số của cùng danh sách
      ["Scope", "1.3."],
      ["Requirements", "2."],
      ["Actors", "2.1."],
      ["3.1 Typed Number", null]
    ])
  })

  it("FLF-362: number_label theo numFmt (La Mã, chữ cái), start, startOverride, lvlRestart = 0, isLgl; heading qua style mang numPr", async () => {
    const numbering =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:abstractNum w:abstractNumId="1">` +
      `<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="upperRoman"/><w:lvlText w:val="%1."/></w:lvl>` +
      `<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="upperLetter"/><w:lvlText w:val="%2)"/></w:lvl>` +
      `<w:lvl w:ilvl="2"><w:start w:val="1"/><w:isLgl/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2.%3"/></w:lvl>` +
      `</w:abstractNum>` +
      `<w:abstractNum w:abstractNumId="2"><w:lvl w:ilvl="0"><w:start w:val="5"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1"/></w:lvl>` +
      `<w:lvl w:ilvl="1"><w:start w:val="1"/><w:lvlRestart w:val="0"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1.%2"/></w:lvl></w:abstractNum>` +
      `<w:num w:numId="1"><w:abstractNumId w:val="1"/></w:num>` +
      `<w:num w:numId="2"><w:abstractNumId w:val="2"/></w:num>` +
      `<w:num w:numId="3"><w:abstractNumId w:val="2"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>` +
      `</w:numbering>`
    const styles =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
      `<w:style w:type="paragraph" w:styleId="H1"><w:name w:val="heading 1"/><w:pPr><w:numPr><w:numId w:val="1"/></w:numPr></w:pPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="H2"><w:name w:val="heading 2"/><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="H3"><w:name w:val="heading 3"/><w:pPr><w:numPr><w:ilvl w:val="2"/><w:numId w:val="1"/></w:numPr></w:pPr></w:style>` +
      `</w:styles>`
    const st = (id: string, text: string, numPr = "") => `<w:p><w:pPr><w:pStyle w:val="${id}"/>${numPr}</w:pPr><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
    const n = (id: number, ilvl: number) => `<w:numPr><w:ilvl w:val="${ilvl}"/><w:numId w:val="${id}"/></w:numPr>`
    const blocks = await readBlocks(
      await DocxPackage.load(
        await makeDocx({
          body:
            st("H1", "Introduction") + st("H2", "Purpose") + st("H2", "Scope") + st("H3", "Definitions") + st("H1", "Requirements") + st("H2", "Functions") +
            bold("Chapter Five", n(2, 0)) + bold("Five One", n(2, 1)) + bold("Chapter Six", n(2, 0)) + bold("Six Continues", n(2, 1)) +
            bold("Restarted List", n(3, 0)),
          styles,
          extraParts: { "word/numbering.xml": numbering }
        })
      )
    )
    expect(blocks.filter((b) => b.kind === "heading").map((b) => [b.text, b.number_label ?? null])).toEqual([
      ["Introduction", "I."],
      ["Purpose", "A)"],
      ["Scope", "B)"],
      // isLgl: mọi cấp in số thường
      ["Definitions", "1.2.1"],
      ["Requirements", "II."],
      // cấp dưới đánh lại khi cấp trên tăng
      ["Functions", "A)"],
      // start = 5
      ["Chapter Five", "5"],
      ["Five One", "5.1"],
      ["Chapter Six", "6"],
      // lvlRestart = 0: không đánh lại khi cấp trên tăng
      ["Six Continues", "6.2"],
      // num khác cùng abstractNum, startOverride = 1 ⇒ đánh lại từ 1
      ["Restarted List", "1"]
    ])
  })

  it("chữ to hơn thân bài rõ rệt (cỡ dùng ≥ 2 lần) ⇒ heading `format`, cấp theo thứ hạng cỡ chữ; chữ to một chút / câu văn ⇒ không", async () => {
    const blocks = await readBlocks(
      await load(
        sized("Introduction", 32) + p(body) + sized("Purpose", 28) + p(body) + sized("Scope", 28) + p(body) + sized("Requirements", 32) +
          sized("Slightly larger line", 24) + sized("A long sentence in big font that ends with a period.", 32) + p(body)
      )
    )
    expect(blocks.map((b) => [b.kind, b.level, b.heading_detector])).toEqual([
      ["heading", 1, "format"],
      ["paragraph", null, null],
      ["heading", 2, "format"],
      ["paragraph", null, null],
      ["heading", 2, "format"],
      ["paragraph", null, null],
      ["heading", 1, "format"],
      ["paragraph", null, null],
      ["paragraph", null, null],
      ["paragraph", null, null]
    ])
    expect(blocks[0].heading_signals).toContain("large")
  })

  it("FLF-530: file có dàn heading theo style, phần lớn chữ đặt cứng 10pt ⇒ đoạn ngắn để cỡ mặc định 12pt không thành heading `format`", async () => {
    // Bản xuất của FlintFlow: thân chức năng dựng lại chép kiểu chữ 10pt, phần giữ nguyên văn (danh sách ngắn, chú thích) để cỡ mặc định
    const styles = `<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="24"/></w:rPr></w:rPrDefault></w:docDefaults>` + VI_HEADING_STYLES
    const small = sized(body, 20)
    const blocks = await readBlocks(
      await DocxPackage.load(
        await makeDocx({
          styles,
          body:
            styled("u1", "1 Product Overview") + styled("u2", "Out of Scope") + p("Library") + p("Admissions") + small + small +
            styled("u2", "2.2 Use Cases") + p("Use Cases - Account") + small + small + styled("u2", "3.2 Account") + small + small
        })
      )
    )
    expect(blocks.filter((b) => b.kind === "heading").map((b) => [b.text, b.heading_detector])).toEqual([
      ["1 Product Overview", "style"],
      ["Out of Scope", "style"],
      ["2.2 Use Cases", "style"],
      ["3.2 Account", "style"]
    ])
  })

  it("style đoạn riêng in đậm (không tên heading, không outlineLvl) ⇒ heading `format`", async () => {
    const styles =
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
      `<w:style w:type="paragraph" w:styleId="T1"><w:name w:val="Team Title"/><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>`
    const pkg = await DocxPackage.load(await makeDocx({ styles, body: styled("T1", "Business Rules") + p(body) + styled("T1", "Glossary") + p(body) }))
    expect((await readBlocks(pkg)).map((b) => [b.kind, b.heading_detector])).toEqual([
      ["heading", "format"],
      ["paragraph", null],
      ["heading", "format"],
      ["paragraph", null]
    ])
  })

  it("mục lục: field TOC nhiều đoạn không thành block; đoạn in đậm sau mục lục trùng một dòng ⇒ heading `toc` theo cấp của mục lục", async () => {
    const fld = (inner: string) =>
      `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \o "1-3" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${inner}</w:t></w:r></w:p>`
    const blocks = await readBlocks(
      await load(fld("1 Overview\t3") + p("1.1 Purpose\t4") + `<w:p><w:r><w:t>2 Actors\t5</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r></w:p>` + bold("Overview") + p(body) + bold("Purpose") + p(body))
    )
    expect(blocks.map((b) => [b.kind, b.level, b.heading_detector, b.text])).toEqual([
      ["heading", 1, "toc", "Overview"],
      ["paragraph", null, null, body],
      ["heading", 2, "toc", "Purpose"],
      ["paragraph", null, null, body]
    ])
  })

  it("mục lục gõ tay (≥ 3 dòng mà tiêu đề trùng đoạn phía sau, hoặc ngay sau tiêu đề Mục lục) không thành block; một dòng lẻ vẫn là nội dung", async () => {
    const blocks = await readBlocks(
      await load(
        p("1 Overview ........ 3") + p("1.1 Purpose ........ 4") + p("2 Actors ........ 5") + p("1 Overview") + p(body) + p("1.1 Purpose") + p("Total ........ 12") + p("Mục lục") + p("Phụ lục ..... 9")
      )
    )
    expect(blocks.map((b) => [b.kind, b.text])).toEqual([
      ["heading", "1 Overview"],
      ["paragraph", body],
      ["heading", "1.1 Purpose"],
      ["paragraph", "Total ........ 12"],
      ["paragraph", "Mục lục"]
    ])
    expect(blocks[0].heading_signals).toContain("toc")
  })

  it("âm tính: gạch đầu dòng in đậm / danh sách số một cấp in đậm (không phải style danh sách) không thành heading", async () => {
    const bullet = `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="8"/></w:numPr>`
    const single = `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="9"/></w:numPr>`
    const blocks = await readBlocks(await loadWithNumbering(p(body) + bold("Fast checkout", bullet) + bold("Secure payment", bullet) + bold("Open the cart", single) + p(body)))
    expect(blocks.filter((b) => b.kind === "heading")).toEqual([])
    expect(blocks.filter((b) => b.kind === "list_item").map((b) => b.text)).toEqual(["Fast checkout", "Secure payment", "Open the cart"])
  })

  it("numPr đặt ở style: lấy ilvl của style; ilvl lạ không ra NaN", async () => {
    const styles =
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
      `<w:style w:type="paragraph" w:styleId="Sub"><w:name w:val="Team Sub"/><w:pPr><w:numPr><w:ilvl w:val="1"/><w:numId w:val="7"/></w:numPr></w:pPr><w:rPr><w:b/></w:rPr></w:style>`
    const blocks = await readBlocks(
      await loadWithNumbering(p(body) + styled("Sub", "Purpose") + p(body) + bold("Odd level", `<w:numPr><w:ilvl w:val="x"/><w:numId w:val="7"/></w:numPr>`), styles)
    )
    expect(blocks.find((b) => b.text === "Purpose")).toMatchObject({ kind: "heading", level: 2, heading_detector: "numbering" })
    expect(blocks.every((b) => b.level === null || Number.isFinite(b.level))).toBe(true)
  })

  it("âm tính: danh sách khoá<tab>giá trị ≥ 3 dòng không bị coi là mục lục gõ tay - không mất đoạn nào", async () => {
    const blocks = await readBlocks(await load(p(body) + p("Port\t8080") + p("Timeout\t30") + p("Retries\t3") + p(body)))
    expect(blocks.map((b) => b.text)).toEqual([body, "Port\t8080", "Timeout\t30", "Retries\t3", body])
  })

  it("field TOC thiếu `end`: dừng ở đoạn có style heading, không nuốt phần còn lại; `end` chung đoạn với chữ thân bài ⇒ giữ đoạn", async () => {
    const fld = `<w:p><w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> TOC \o "1-3" </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>1 Overview\t3</w:t></w:r></w:p>`
    const broken = await readBlocks(await load(fld + styled("u1", "Overview") + p(body)))
    expect(broken.map((b) => [b.kind, b.text])).toEqual([
      ["heading", "Overview"],
      ["paragraph", body]
    ])
    const sameParagraph = `<w:p><w:r><w:t>2 Actors\t5</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r><w:r><w:t xml:space="preserve">Body continues here.</w:t></w:r></w:p>`
    const kept = await readBlocks(await load(fld + sameParagraph + p(body)))
    expect(kept.map((b) => b.text)).toEqual(["2 Actors\t5Body continues here.", body])
  })

  it("âm tính: câu thân bài trùng tiêu đề mục lục (không đậm, không số) không thành heading; tiêu đề bìa cỡ 36pt dùng một lần không là cấp 1", async () => {
    const toc = p("Contents") + p("1 Overview ........ 3") + p("2 Actors ........ 5")
    const blocks = await readBlocks(
      await load(sized("Lumen Learning Platform", 72) + toc + p("Overview") + p(body) + sized("1 Overview", 32) + p(body) + sized("2 Actors", 32) + p(body))
    )
    expect(blocks.find((b) => b.text === "Lumen Learning Platform")?.kind).toBe("paragraph")
    expect(blocks.find((b) => b.text === "Overview")?.kind).toBe("paragraph")
    expect(blocks.filter((b) => b.kind === "heading").map((b) => b.text)).toEqual(["1 Overview", "2 Actors"])
  })

  it("runFormat: w:b w:val=\"off\" là không đậm", async () => {
    const off = `<w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="7"/></w:numPr></w:pPr><w:r><w:rPr><w:b w:val="off"/></w:rPr><w:t>Not bold</w:t></w:r></w:p>`
    const blocks = await readBlocks(await loadWithNumbering(p(body) + off))
    expect(blocks[1].kind).toBe("list_item")
  })
})

describe("FLF-364 - kiểu chữ hướng dẫn (tín hiệu phụ)", () => {
  const run = (text: string, rPr = "") => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`
  const para = (...runs: string[]) => `<w:p>${runs.join("")}</w:p>`

  it("đoạn toàn chữ xanh / xám, nghiêng hoặc tô nền ⇒ guidance_format; chữ màu thân bài hoặc lẫn màu ⇒ không", async () => {
    const blocks = await readBlocks(
      await load(
        [
          para(run("Hệ thống quản lý học sinh cho trường THPT, phục vụ giáo viên chủ nhiệm và phụ huynh.")),
          para(run("Giáo viên nhập điểm, phụ huynh xem kết quả học tập theo từng kỳ.")),
          para(run("[Mô tả mục đích tài liệu]", '<w:color w:val="0070C0"/>')),
          para(run("[Liệt kê tài liệu tham khảo]", '<w:color w:val="808080"/><w:i/>')),
          para(run("{Ghi chú cho người soạn}", '<w:highlight w:val="yellow"/>')),
          para(run("Chữ đen "), run("[chỗ điền]", '<w:color w:val="0070C0"/>')),
          para(run("Đoạn màu tự động", '<w:color w:val="auto"/>'))
        ].join("")
      )
    )
    expect(blocks.map((b) => [b.text, b.guidance_format ?? false])).toEqual([
      ["Hệ thống quản lý học sinh cho trường THPT, phục vụ giáo viên chủ nhiệm và phụ huynh.", false],
      ["Giáo viên nhập điểm, phụ huynh xem kết quả học tập theo từng kỳ.", false],
      ["[Mô tả mục đích tài liệu]", true],
      ["[Liệt kê tài liệu tham khảo]", true],
      ["{Ghi chú cho người soạn}", true],
      ["Chữ đen [chỗ điền]", false],
      ["Đoạn màu tự động", false]
    ])
  })

  it("FLF-459 lớp 3: từng kiểu chữ là một dấu hiệu riêng (nghiêng, màu xám / xanh, tô nền); màu đỏ không phải dấu hiệu màu", async () => {
    const blocks = await readBlocks(
      await load(
        [
          para(run("Hệ thống quản lý học sinh cho trường THPT, phục vụ giáo viên chủ nhiệm và phụ huynh.")),
          para(run("Giáo viên nhập điểm, phụ huynh xem kết quả học tập theo từng kỳ.")),
          para(run("[Mô tả mục đích tài liệu]", '<w:color w:val="0070C0"/>')),
          para(run("[Liệt kê tài liệu tham khảo]", '<w:color w:val="808080"/><w:i/>')),
          para(run("{Ghi chú cho người soạn}", '<w:highlight w:val="yellow"/>')),
          para(run("[Cảnh báo]", '<w:color w:val="FF0000"/>'))
        ].join("")
      )
    )
    expect(blocks.map((b) => [b.text, b.guidance_signals ?? null])).toEqual([
      ["Hệ thống quản lý học sinh cho trường THPT, phục vụ giáo viên chủ nhiệm và phụ huynh.", null],
      ["Giáo viên nhập điểm, phụ huynh xem kết quả học tập theo từng kỳ.", null],
      ["[Mô tả mục đích tài liệu]", ["color"]],
      ["[Liệt kê tài liệu tham khảo]", ["italic", "color"]],
      ["{Ghi chú cho người soạn}", ["highlight"]],
      ["[Cảnh báo]", []]
    ])
  })
})

describe("FLF-459 - chữ hướng dẫn lớp 1 (content control placeholder, style hướng dẫn, chữ ẩn)", () => {
  const run = (text: string, rPr = "") => `<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`
  const para = (inner: string, pPr = "") => `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${inner}</w:p>`
  const styles =
    VI_HEADING_STYLES +
    `<w:style w:type="paragraph" w:styleId="Instr"><w:name w:val="Instruction Text"/><w:basedOn w:val="Normal"/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="HuongDan"><w:name w:val="Hướng dẫn"/><w:basedOn w:val="Normal"/></w:style>` +
    `<w:style w:type="paragraph" w:styleId="An"><w:name w:val="Ghi chu an"/><w:rPr><w:vanish/></w:rPr></w:style>` +
    `<w:style w:type="character" w:styleId="PlaceholderText"><w:name w:val="Placeholder Text"/></w:style>`

  it("nhận đúng loại; chữ vẫn giữ nguyên trong text; đoạn thường / heading không gắn", async () => {
    const body = [
      styled("u1", "Giới thiệu"),
      `<w:sdt><w:sdtPr><w:showingPlcHdr/></w:sdtPr><w:sdtContent>${para(run("Bấm vào đây để nhập mục đích."))}</w:sdtContent></w:sdt>`,
      `<w:sdt><w:sdtPr><w:alias w:val="Ten"/></w:sdtPr><w:sdtContent>${para(run("Hệ thống quản lý học sinh."))}</w:sdtContent></w:sdt>`,
      para(`<w:sdt><w:sdtPr><w:showingPlcHdr/></w:sdtPr><w:sdtContent>${run("Nhập tên dự án")}</w:sdtContent></w:sdt>`),
      para(run("Chọn ngày", '<w:rStyle w:val="PlaceholderText"/>')),
      para(run("Mô tả phạm vi của hệ thống."), '<w:pStyle w:val="Instr"/>'),
      para(run("Liệt kê các tác nhân."), '<w:pStyle w:val="HuongDan"/>'),
      para(run("Ghi chú ẩn cho người soạn", "<w:vanish/>")),
      para(run("Ghi chú ẩn theo style"), '<w:pStyle w:val="An"/>'),
      para(run("Chữ hiện ") + run("chữ ẩn", "<w:vanish/>")),
      p("Đoạn nội dung bình thường.")
    ].join("")
    const blocks = await readBlocks(await DocxPackage.load(await makeDocx({ body, styles })))
    expect(blocks.map((b) => [b.text, b.guidance_certain ?? null])).toEqual([
      ["Giới thiệu", null],
      ["Bấm vào đây để nhập mục đích.", "placeholder"],
      ["Hệ thống quản lý học sinh.", null],
      ["Nhập tên dự án", "placeholder"],
      ["Chọn ngày", "placeholder"],
      ["Mô tả phạm vi của hệ thống.", "style"],
      ["Liệt kê các tác nhân.", "style"],
      ["Ghi chú ẩn cho người soạn", "hidden"],
      ["Ghi chú ẩn theo style", "hidden"],
      ["Chữ hiện chữ ẩn", null],
      ["Đoạn nội dung bình thường.", null]
    ])
  })

  it("isGuidanceColor: xám / xanh lam ⇒ có; đen, trắng, đỏ, xanh lá ⇒ không", () => {
    expect(["808080", "7F7F7F", "A6A6A6", "0070C0", "4472C4", "1F497D", "00B0F0"].map(isGuidanceColor)).toEqual([true, true, true, true, true, true, true])
    expect(["000000", "FFFFFF", "FF0000", "00B050", "C00000", "zz"].map(isGuidanceColor)).toEqual([false, false, false, false, false, false])
  })
})

describe("readBlocks — trang bìa / tiêu đề mục lục / mục lục dạng danh sách không phải heading (test tay FLF-395)", () => {
  const body = "This paragraph is ordinary body text written in a full sentence for the reader."
  const sized = (text: string, sz: number) => `<w:p><w:r><w:rPr><w:sz w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
  const headings = (blocks: Awaited<ReturnType<typeof readBlocks>>) => blocks.filter((b) => b.kind === "heading").map((b) => b.text)

  it("đoạn style Title / Subtitle (kể cả style mang outlineLvl như file Google Docs) không là heading", async () => {
    const styles =
      `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
      `<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:sz w:val="52"/></w:rPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:rPr><w:b/></w:rPr></w:style>` +
      `<w:style w:type="paragraph" w:styleId="u1"><w:name w:val="heading 1"/></w:style>`
    const blocks = await readBlocks(
      await DocxPackage.load(await makeDocx({ styles, body: styled("Title", "Software Requirements Specification") + styled("Title", "for") + styled("Subtitle", "<Project>") + styled("u1", "1 Introduction") + p(body) }))
    )
    expect(headings(blocks)).toEqual(["1 Introduction"])
    expect(blocks.find((b) => b.text === "for")?.kind).toBe("paragraph")
  })

  it("tiêu đề ngay trên field mục lục bị bỏ (vẫn tính cỡ chữ heading); dòng chữ to trên trang bìa không là heading", async () => {
    const toc = `<w:p><w:fldSimple w:instr=" TOC \o &quot;1-3&quot; "><w:r><w:t>Introduction 3</w:t></w:r></w:fldSimple></w:p>`
    const blocks = await readBlocks(
      await load(sized("Version 1.0 approved", 28) + sized("Prepared by the team", 28) + sized("Table of Contents", 36) + toc + sized("Revision History", 36) + p(body) + styled("u1", "Introduction") + p(body))
    )
    expect(headings(blocks)).toEqual(["Revision History", "Introduction"])
  })

  it("mục lục dạng gạch đầu dòng có số gõ tay không nhân đôi heading; heading thật phía sau giữ nguyên", async () => {
    const bullet = `<w:numPr><w:ilvl w:val="0"/><w:numId w:val="8"/></w:numPr>`
    const blocks = await readBlocks(await loadWithNumbering(p("1. Introduction", bullet) + p("1.1 Document Purpose", bullet) + styled("u1", "1. Introduction") + p(body) + styled("u2", "1.1 Document Purpose") + p(body)))
    expect(headings(blocks)).toEqual(["1. Introduction", "1.1 Document Purpose"])
    expect(blocks.filter((b) => b.kind === "list_item").map((b) => b.text)).toEqual(["1. Introduction", "1.1 Document Purpose"])
  })
})
