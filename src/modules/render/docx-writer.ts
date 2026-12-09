import {
  AlignmentType,
  Bookmark,
  BorderStyle,
  Document,
  Footer,
  Header,
  HeadingLevel,
  ImageRun,
  ImportedXmlComponent,
  LevelFormat,
  Packer,
  PageBreak,
  PageNumber,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableOfContents,
  TableRow,
  TextRun,
  SimpleField,
  WidthType
} from "docx"
import { imageSize } from "image-size"
import { ApiError } from "../../shared/utils/api-error.js"
import { projectCode } from "../project/project-code.js"
import { versionFileName } from "../doc-version/versioning.js"
import { STAMP_PROPERTY } from "../import/import.constants.js"
import { ruleLabel } from "../spine/human-labels.js"
import { DIAGRAM_PLACEHOLDER_PNG, diagramErrorId } from "./diagram-placeholder.js"
import { FLAG_TEXT, WRITER_TEXT, type DocumentLanguage, type WriterText } from "./labels.js"
import { FIGURE_CAPTION_COLOR, FIGURE_CAPTION_SIZE, FIGURE_SEQ_ID, FIGURE_SEQ_INSTR, figureCaptionText, figureLabel, figureNumber, tableOfFiguresTitle } from "./figure-numbering.js"
import type {
  Block,
  FlagRow,
  InlineRun,
  RenderedDocument,
  RenderedSection,
  TableCell as CellRuns
} from "./rendered-document.types.js"

/** A4, lề 1 inch: vùng chữ rộng 6,27 inch ≈ 602 px ở 96 DPI (đơn vị `transformation` của docx). */
const PAGE_CONTENT_WIDTH_PX = 602
/** Cùng vùng chữ tính bằng twip: 11906 − 2 × 1440. */
const PAGE_CONTENT_WIDTH_TWIP = 9026
/** Đệm quanh bảng và ảnh, tách chúng khỏi tiêu đề/đoạn ngay trước (twip; 20 twip = 1pt). */
const BLOCK_SPACE_BEFORE = 120
const STALE_FILL = "FFF2CC"
const HEADER_FILL = "D9D9D9"
const NUMBERING_REF = "ff-numbered"
const FONT = "Times New Roman"
const CODE_FONT = "Consolas"

const HEADING_LEVELS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6
] as const

const CELL_BORDER = { style: BorderStyle.SINGLE, size: 4, color: "808080" }

/**
 * Khoảng cách chữ tới khung ô (twip: 1/1440 inch). Mặc định của Word là 0 trên/dưới và 108 hai bên, nên
 * bảng in ra bị chữ dán sát đường kẻ, nhất là ô nhiều dòng. 80 trên/dưới (~1.4 mm) và 120 hai bên
 * (~2.1 mm) cho bảng dễ đọc mà không làm cột phình.
 */
const CELL_MARGINS = { top: 80, bottom: 80, left: 120, right: 120 }

/** Chừa thêm một nhịp dưới mỗi đoạn trong ô — dòng cuối không chạm mép dưới. */
const CELL_PARAGRAPH_SPACING = { after: 20 }
const TABLE_BORDERS = {
  top: CELL_BORDER,
  bottom: CELL_BORDER,
  left: CELL_BORDER,
  right: CELL_BORDER,
  insideHorizontal: CELL_BORDER,
  insideVertical: CELL_BORDER
}

/** Khoảng trống dưới tiêu đề khi ngay sau nó là bảng (twip; 160 = 8pt) — bảng không dính sát tiêu đề. */
export const HEADING_TABLE_SPACING = 160
const beforeTable = { spacing: { after: HEADING_TABLE_SPACING } }

type Shading = { type: typeof ShadingType.CLEAR; color: string; fill: string } | undefined
type BodyChild = Paragraph | Table | TableOfContents

interface WriteContext {
  /** Mỗi numbered list một instance để đánh số lại từ 1. */
  nextNumberingInstance: number
  /** FLF-344: có ⇒ heading cấp 1–3 mang bookmark và được ghi sẵn thành dòng mục lục (theo thứ tự tài liệu). */
  toc: TocEntry[] | null
  /** Tên hình đã đánh số theo thứ tự xuất (`Figure NN - …`) — cache của Table of Figures, bookmark để bấm tới hình. */
  figures: TocEntry[]
  language: DocumentLanguage
}

/** Một dòng mục lục ghi sẵn (cùng hình `ToCEntry` của thư viện docx). */
interface TocEntry {
  title: string
  level: number
  href: string
}

const TOC_STYLES = [1, 2, 3].map((level) => ({
  id: `TOC${level}`,
  name: `toc ${level}`,
  basedOn: "Normal",
  next: "Normal",
  paragraph: { indent: { left: (level - 1) * 240 }, spacing: { after: 100 } }
}))

/** Cấp heading cuối cùng vào mục lục — khớp `TOC \o "1-3"`. */
const TOC_MAX_LEVEL = 3

export type FlagLanguage = "en" | "vi"

export interface WriteDocxOptions {
  /** Ngôn ngữ phụ lục cờ: `vi` cho project mode 1 (thông điệp cờ tiếng Việt), mặc định `en` (mode 2). */
  flagLanguage?: FlagLanguage
  /**
   * FLF-265 — ngôn ngữ chữ cố định của writer (bìa, mục lục, header/footer, §I, ghi chú STALE). Mặc định `en`.
   * Độc lập với `flagLanguage` (chỉ phụ lục cờ) để file version mode 1 (`flagLanguage: "vi"`) giữ nguyên.
   */
  language?: DocumentLanguage
  /**
   * FLF-344 — ghi sẵn nội dung mục lục (dòng theo heading cấp 1–3, bấm được tới mục qua bookmark) thay vì field TOC rỗng.
   * Field rỗng chỉ có chữ khi Word cập nhật field — file tải về mở ở Protected View, trình xem trên web hay bản in không
   * cập nhật ⇒ mục lục trống. Word / LibreOffice vẫn dựng lại field (kèm số trang) khi cập nhật. Bật cho file version mode 1
   * (`render-version.ts`); export mode 2 giữ nguyên.
   */
  tocEntries?: boolean
}

/** FLF-334: stamp mang release gốc + loại bản (mode 2 không có CR ⇒ không ghi `flintflow_latest_cr`). */
function stampLineage(doc: RenderedDocument): { name: string; value: string }[] {
  const { release } = exportLineage(doc)
  const base = stampBaseVersion(doc)
  return [
    ...(base ? [{ name: STAMP_PROPERTY.base_version, value: base }] : []),
    { name: STAMP_PROPERTY.kind, value: release ? "release" : "draft" },
    ...(doc.projectId ? [{ name: STAMP_PROPERTY.project_code, value: projectCode(doc.projectId) }] : [])
  ]
}

export async function writeDocx(doc: RenderedDocument, options: WriteDocxOptions = {}): Promise<Buffer> {
  const ctx: WriteContext = { nextNumberingInstance: 1, toc: options.tocEntries ? [] : null, figures: [], language: options.language ?? "en" }
  const isDraft = doc.source === "draft" || doc.watermark === "DRAFT"
  const t = WRITER_TEXT[options.language ?? "en"]

  // Thân tài liệu dựng trước mục lục: dòng mục lục ghi sẵn (FLF-344) lấy từ chính các heading đã dựng
  const body: BodyChild[] = [
    ...recordOfChanges(doc, t, ctx),
    ...flagsAppendix(doc, isDraft, options.flagLanguage ?? "en", ctx),
    new Paragraph({ children: [new PageBreak()] })
  ]
  for (const section of doc.sections) {
    body.push(...renderSection(section, ctx, t))
  }

  const children: BodyChild[] = [
    ...coverPage(doc, isDraft, t),
    new Paragraph({ children: [new PageBreak()] }),
    new Paragraph({ text: t.toc, heading: HeadingLevel.TITLE }),
    new TableOfContents(t.toc, { hyperlink: true, headingStyleRange: "1-3", ...(ctx.toc?.length ? { cachedEntries: ctx.toc } : {}) }),
    new Paragraph({ children: [new PageBreak()] }),
    ...tableOfFigures(ctx),
    ...body
  ]

  const document = new Document({
    title: t.title(doc.projectName),
    subject: `flintflow_version:${doc.version}`,
    creator: "FlintFlow",
    description: t.description(isDraft, doc.version, doc.generatedAt),
    keywords: "SRS",
    customProperties: [
      { name: "flintflow_project_id", value: doc.projectId },
      { name: "flintflow_version", value: doc.version },
      { name: "flintflow_source", value: doc.source },
      ...stampLineage(doc)
    ],
    features: { updateFields: true },
    styles: {
      default: {
        document: { run: { font: FONT, size: 24 } },
        // `outlineLevel` (FLF-316): Word dựng mục lục `TOC \o "1-3"` theo tên style, còn LibreOffice (bản PDF qua
        // Gotenberg) theo cấp outline — thiếu nó thì mục lục của PDF trống trơn
        heading1: { run: { font: FONT, size: 32, bold: true }, paragraph: { outlineLevel: 0 } },
        heading2: { run: { font: FONT, size: 28, bold: true }, paragraph: { outlineLevel: 1 } },
        heading3: { run: { font: FONT, size: 26, bold: true }, paragraph: { outlineLevel: 2 } },
        // Mẫu FPT: heading con (Function trigger… của §3.x.y) nhỏ hơn Heading 3; mode 1 giữ style như cũ
        ...(doc.format === "fpt"
          ? {
              heading4: { run: { font: FONT, size: 24, bold: true } },
              heading5: { run: { font: FONT, size: 24, bold: true, italics: true } },
              heading6: { run: { font: FONT, size: 24, italics: true } }
            }
          : {})
      },
      // FLF-344: dòng mục lục ghi sẵn dùng style `TOC1..3` — khai tên chuẩn `toc N` để Word nhận là style mục lục (và
      // parser import bỏ chúng khi upload lại), thụt lề theo cấp như mục lục Word tự dựng
      // Dòng tên hình dùng style `caption` (không phải heading): upload lại không thành mục; Table of Figures dùng dòng `toc 1`
      paragraphStyles: [CAPTION_STYLE, ...(options.tocEntries || ctx.figures.length ? TOC_STYLES : [])]
    },
    numbering: {
      config: [
        {
          reference: NUMBERING_REF,
          levels: [
            {
              level: 0,
              format: LevelFormat.DECIMAL,
              text: "%1.",
              alignment: AlignmentType.START,
              style: { paragraph: { indent: { left: 720, hanging: 360 } } }
            }
          ]
        }
      ]
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: 11906, height: 16838 },
            margin: { top: 1440, bottom: 1440, left: 1440, right: 1440 }
          }
        },
        headers: { default: pageHeader(doc, isDraft, t) },
        footers: { default: pageFooter(t) },
        children
      }
    ]
  })

  return Packer.toBuffer(document)
}

/**
 * FLF-484: `flintflow_base_version` của stamp luôn là release gốc, không phải số bản nháp. Nhãn mode 1 là số bản nháp
 * (`0.4`, `1.2`) nên `exportLineage` ra chính nó; bản nháp `N.m` đứng sau release `N.0` (`0.m` sau bản import `0.1`).
 * Nhãn kiểu mode 2 (có tiền tố `v`: `v1.0 + 3 changes`, `v0.3`) giữ như `exportLineage`.
 */
export function stampBaseVersion(doc: Pick<RenderedDocument, "version" | "source">): string | null {
  const draft = doc.source === "draft" ? /^(\d+)\.(\d+)$/.exec(doc.version.trim()) : null
  if (draft) return Number(draft[1]) >= 1 ? `${Number(draft[1])}.0` : "0.1"
  return exportLineage(doc).base
}

/**
 * Release gốc của bản xuất mode 2 (FLF-334), suy từ nhãn version (`draftVersionLabel`): baseline ⇒ chính nó (`v1.0` ⇒
 * `1.0`); bản nháp `v0` ⇒ chưa có baseline (`null`); `v1.0 + 3 changes` ⇒ `1.0`. Gốc `0.x` (bản import của dự án mode 1)
 * ⇒ `0` và luôn là bản nháp (kể cả baseline), như quy tắc mode 1.
 */
export function exportLineage(doc: Pick<RenderedDocument, "version" | "source">): { release: boolean; base: string | null } {
  const label = doc.version.trim()
  if (doc.source === "draft" && /^v?0$/i.test(label)) return { release: false, base: null }
  const base = label.split("+")[0].trim().replace(/^v/i, "") || null
  // Gốc `0.x` (bản import của dự án mode 1) không bao giờ là release — kể cả khi xuất `source=baseline`. FLF-356: giữ
  // đúng số bản import (`0.1`), không gộp về `0`
  if (base && /^0(\.\d+)?$/.test(base)) return { release: false, base }
  return { release: doc.source !== "draft", base }
}

/**
 * Tên file theo quy tắc chung `versionFileName` (FLF-334): `Lumen_v1.0.docx`, `Lumen_v1.0_DRAFT.docx`, `Lumen_DRAFT.docx`.
 * `language` (FLF-334 B) chỉ truyền khi khác ngôn ngữ tài liệu ⇒ `Lumen_v1.0_EN.docx`.
 * FLF-356: `_DRAFT` theo nội dung file — xuất `source=baseline` không có watermark DRAFT ⇒ tên cũng không có, kể cả
 * baseline `0.x` của dự án import (`FAP_v0.1.docx`); stamp `kind` vẫn theo `exportLineage` (0.x chưa phát hành).
 */
export function buildDocxFileName(doc: Pick<RenderedDocument, "projectName" | "version" | "source"> & { projectId?: string }, language?: string): string {
  const lineage = exportLineage(doc)
  return versionFileName({ name: doc.projectName, code: doc.projectId ? projectCode(doc.projectId) : null, ...lineage, release: lineage.release || doc.source === "baseline", ...(language ? { language } : {}) })
}

function coverPage(doc: RenderedDocument, isDraft: boolean, t: WriterText): Paragraph[] {
  const centered = (text: string, size: number, bold = false) =>
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 240 },
      children: [new TextRun({ text, size, bold })]
    })

  return [
    new Paragraph({ spacing: { before: 3600 } }),
    centered(doc.projectName, 48, true),
    centered(t.coverTitle, 36, true),
    centered(`${t.version} ${doc.version}`, 28),
    centered(`${t.date} ${doc.generatedAt.slice(0, 10)}`, 28),
    centered(isDraft ? t.draftBanner : t.baselineBanner, 28, true)
  ]
}

function pageHeader(doc: RenderedDocument, isDraft: boolean, t: WriterText): Header {
  const children: Paragraph[] = [
    new Paragraph({
      alignment: AlignmentType.RIGHT,
      children: [new TextRun({ text: t.header(doc.projectName, doc.version), size: 18, color: "808080" })]
    })
  ]
  if (isDraft) children.push(watermarkParagraph("DRAFT"))
  return new Header({ children })
}

function pageFooter(t: WriterText): Footer {
  return new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [new TextRun({ children: [t.footer[0], PageNumber.CURRENT, t.footer[1], PageNumber.TOTAL_PAGES], size: 18 })]
      })
    ]
  })
}

/**
 * Watermark kiểu Word (Design → Watermark): shape VML chữ nghệ thuật xoay 315° (= -45°),
 * màu bạc 50%, neo giữa lề. Nằm trong header nên lặp trên mọi trang.
 * Lib `docx` không có API watermark ⇒ chèn XML thô; header gốc của lib đã khai báo `v:`, `o:`, `w10:`.
 */
function watermarkParagraph(text: string): Paragraph {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;")
  const xml =
    `<w:p><w:pPr><w:pStyle w:val="Header"/></w:pPr><w:r><w:rPr><w:noProof/></w:rPr><w:pict>` +
    `<v:shapetype id="_x0000_t136" coordsize="21600,21600" o:spt="136" adj="10800" path="m@7,l@8,m@5,21600l@6,21600e">` +
    `<v:formulas><v:f eqn="sum #0 0 10800"/><v:f eqn="prod #0 2 1"/><v:f eqn="sum 21600 0 @1"/><v:f eqn="sum 0 0 @2"/>` +
    `<v:f eqn="sum 21600 0 @3"/><v:f eqn="if @0 @3 0"/><v:f eqn="if @0 21600 @1"/><v:f eqn="if @0 0 @2"/>` +
    `<v:f eqn="if @0 @4 21600"/><v:f eqn="mid @5 @6"/><v:f eqn="mid @8 @5"/><v:f eqn="mid @7 @8"/>` +
    `<v:f eqn="mid @6 @7"/><v:f eqn="sum @6 0 @5"/></v:formulas>` +
    `<v:path textpathok="t" o:connecttype="custom" o:connectlocs="@9,0;@10,10800;@11,21600;@12,10800" o:connectangles="270,180,90,0"/>` +
    `<v:textpath on="t" fitshape="t"/><v:handles><v:h position="#0,bottomRight" xrange="6629,14971"/></v:handles>` +
    `<o:lock v:ext="edit" text="t" shapetype="t"/></v:shapetype>` +
    `<v:shape id="FlintFlowWatermark" o:spid="_x0000_s2049" type="#_x0000_t136" ` +
    `style="position:absolute;margin-left:0;margin-top:0;width:468pt;height:156pt;rotation:315;z-index:-251657216;` +
    `mso-position-horizontal:center;mso-position-horizontal-relative:margin;mso-position-vertical:center;mso-position-vertical-relative:margin" ` +
    `o:allowincell="f" fillcolor="silver" stroked="f"><v:fill opacity=".5"/>` +
    `<v:textpath style="font-family:&quot;${FONT}&quot;;font-size:1pt" string="${escaped}"/>` +
    `<w10:wrap anchorx="margin" anchory="margin"/></v:shape></w:pict></w:r></w:p>`

  // fromXmlString bọc phần tử trong một nút gốc không tên ⇒ lấy phần tử <w:p> thật
  const imported = ImportedXmlComponent.fromXmlString(xml) as unknown as { root: unknown[] }
  return imported.root[0] as Paragraph
}

function recordOfChanges(doc: RenderedDocument, t: WriterText, ctx: WriteContext): BodyChild[] {
  const plain = (text: string): CellRuns => [{ text }]
  return [
    headingParagraph(ctx, t.rocTitle, 1),
    new Paragraph({
      ...beforeTable,
      children: [new TextRun({ text: t.rocLegend, italics: true, size: 20 })]
    }),
    tableGap(undefined),
    table(
      t.rocHeader.map(plain),
      doc.recordOfChanges.map((row) =>
        [row.date, row.version, row.change_type, row.in_charge, row.description].map(plain)
      ),
      undefined
    )
  ]
}

// Chữ của phụ lục cờ (`FLAG_TEXT`) và chữ cố định của writer (`WRITER_TEXT`) nằm ở `labels.ts` (FLF-265).

function flagsAppendix(doc: RenderedDocument, isDraft: boolean, language: FlagLanguage, ctx: WriteContext): BodyChild[] {
  const appendix = doc.flagsAppendix
  if (!appendix) return []

  const t = FLAG_TEXT[language]
  const rule = (ruleId: string): string => (language === "vi" ? ruleLabel(ruleId) || "Khác" : ruleId)
  const plain = (text: string): CellRuns => [{ text }]
  const flagTable = (rows: FlagRow[], withReason: boolean) =>
    table(
      (withReason ? [...t.header, t.reason] : [...t.header]).map(plain),
      rows.map((flag) =>
        (withReason
          ? [flag.id, rule(flag.rule_id), flag.section, flag.message, flag.waive_reason ?? ""]
          : [flag.id, rule(flag.rule_id), flag.section, flag.message]
        ).map(plain)
      ),
      undefined
    )

  const out: BodyChild[] = []
  if (isDraft) {
    out.push(
      headingParagraph(ctx, t.status, 2),
      new Paragraph({
        children: [
          new TextRun({ text: `${t.open}: ${appendix.redOpen.length}`, bold: true }),
          new TextRun({ text: `  ·  ${t.stale}: ${appendix.staleCount}`, bold: true }),
          new TextRun({ text: `  ·  ${t.waivedCount}: ${appendix.waived.length}`, bold: true })
        ]
      })
    )
    if (appendix.redOpen.length > 0) {
      out.push(headingParagraph(ctx, t.openHeading, 3, beforeTable), tableGap(undefined), flagTable(appendix.redOpen, false))
    }
  }
  // srs-spine §6: mọi export, kể cả bản sạch, in danh sách waive
  if (appendix.waived.length > 0) {
    out.push(headingParagraph(ctx, t.waivedHeading, 3, beforeTable), tableGap(undefined), flagTable(appendix.waived, true))
  }
  return out
}

function renderSection(section: RenderedSection, ctx: WriteContext, t: WriterText): BodyChild[] {
  const needsReview = section.status === "stale" || section.awaiting_reaccept === true
  const shading: Shading = needsReview ? { type: ShadingType.CLEAR, color: "auto", fill: STALE_FILL } : undefined
  const title = section.number ? `${section.number} ${section.heading}` : section.heading

  const tableFirst = !needsReview && section.blocks[0]?.type === "table"
  const out: BodyChild[] = [headingParagraph(ctx, title, section.level, tableFirst ? beforeTable : {})]

  if (needsReview) {
    const note = section.status === "stale" ? t.staleNote : t.awaitingNote
    out.push(
      new Paragraph({
        shading,
        border: { left: { style: BorderStyle.SINGLE, size: 24, color: "BF9000", space: 4 } },
        children: [new TextRun({ text: note, bold: true, italics: true, color: "7F6000" })]
      })
    )
  }

  section.blocks.forEach((block, i) => {
    out.push(...renderBlock(block, shading, ctx, section.blocks[i + 1]))
  })
  return out
}

function renderBlock(block: Block, shading: Shading, ctx: WriteContext, next?: Block): BodyChild[] {
  switch (block.type) {
    case "paragraph":
      return [new Paragraph({ shading, children: runs(block.runs) })]
    case "heading":
      return [headingParagraph(ctx, block.text, block.level, { shading, ...(next?.type === "table" ? beforeTable : {}) })]
    case "bullet_list":
      return block.items.map((item) => new Paragraph({ shading, bullet: { level: 0 }, children: runs(item) }))
    case "numbered_list": {
      const instance = ctx.nextNumberingInstance++
      return block.items.map(
        (item) =>
          new Paragraph({ shading, numbering: { reference: NUMBERING_REF, level: 0, instance }, children: runs(item) })
      )
    }
    case "table":
      return [tableGap(shading), table(block.header, block.rows, shading), new Paragraph({ shading })]
    case "image":
      return image(block.png, block.caption, shading, ctx)
    case "page_break":
      return [new Paragraph({ children: [new PageBreak()] })]
  }
}

function runs(items: InlineRun[]): TextRun[] {
  return items.map(
    (run) =>
      new TextRun({
        text: run.text,
        bold: run.bold,
        italics: run.italic,
        ...(run.code ? { font: CODE_FONT, shading: { type: ShadingType.CLEAR, color: "auto", fill: "F2F2F2" } } : {})
      })
  )
}

/**
 * OOXML không có "space before" cho `w:tbl`, nên đệm trên bảng là một đoạn rỗng cỡ chữ 1pt mang
 * `spacing.before` — gần như không chiếm chiều cao, chỉ tạo khoảng hở với tiêu đề phía trên.
 */
function tableGap(shading: Shading): Paragraph {
  return new Paragraph({
    shading,
    spacing: { before: BLOCK_SPACE_BEFORE, after: 0 },
    children: [new TextRun({ text: "", size: 2 })]
  })
}

function table(header: CellRuns[], rows: CellRuns[][], shading: Shading): Table {
  const columns = Math.max(header.length, ...rows.map((row) => row.length))
  const pad = (cells: CellRuns[]) => [...cells, ...Array.from({ length: columns - cells.length }, () => [])]

  const cell = (content: CellRuns, isHeader: boolean) =>
    new TableCell({
      shading: isHeader
        ? { type: ShadingType.CLEAR, color: "auto", fill: HEADER_FILL }
        : shading && { type: ShadingType.CLEAR, color: "auto", fill: shading.fill },
      margins: CELL_MARGINS,
      children: [
        new Paragraph({
          spacing: CELL_PARAGRAPH_SPACING,
          children: runs(isHeader ? content.map((run) => ({ ...run, bold: true })) : content)
        })
      ]
    })

  // Độ rộng tuyệt đối (twip) chia đều: LibreOffice hiển thị sai bảng chỉ có width % và gridCol mặc định
  const columnWidth = Math.floor(PAGE_CONTENT_WIDTH_TWIP / columns)
  return new Table({
    width: { size: columnWidth * columns, type: WidthType.DXA },
    columnWidths: Array.from({ length: columns }, () => columnWidth),
    borders: TABLE_BORDERS,
    // Word lấy lề ô mặc định của bảng khi ô không tự khai; khai cả hai để mọi trình đọc đều giãn đúng
    margins: CELL_MARGINS,
    rows: [
      new TableRow({ tableHeader: true, children: pad(header).map((content) => cell(content, true)) }),
      ...rows.map((row) => new TableRow({ children: pad(row).map((content) => cell(content, false)) }))
    ]
  })
}

function image(png: Buffer | string, caption: string | undefined, shading: Shading, ctx: WriteContext): Paragraph[] {
  const data = toPngBuffer(png)
  let size: { width?: number; height?: number; type?: string }
  try {
    size = imageSize(data)
  } catch {
    throw new ApiError(422, "Một hình trong tài liệu bị lỗi nên chưa xuất được file Word.", "RENDER_IMAGE_INVALID")
  }
  // Phase 5 (T3): ảnh gốc của file upload có thể là JPEG — nhúng nguyên, không chuyển đổi
  if ((size.type !== "png" && size.type !== "jpg") || !size.width || !size.height) {
    throw new ApiError(422, "Một hình trong tài liệu bị lỗi nên chưa xuất được file Word.", "RENDER_IMAGE_INVALID")
  }
  const type = size.type === "jpg" ? "jpg" : "png"

  // Chỉ thu nhỏ ảnh rộng hơn vùng chữ, không phóng to ảnh nhỏ
  const scale = Math.min(1, PAGE_CONTENT_WIDTH_PX / size.width)
  const out = [
    new Paragraph({
      shading,
      alignment: AlignmentType.CENTER,
      keepNext: !!caption,
      spacing: { before: BLOCK_SPACE_BEFORE, after: caption ? 0 : BLOCK_SPACE_BEFORE },
      children: [
        new ImageRun({
          type,
          data,
          transformation: {
            width: Math.max(1, Math.round(size.width * scale)),
            height: Math.max(1, Math.round(size.height * scale))
          }
        })
      ]
    })
  ]
  if (caption) out.push(figureCaption(ctx, caption, shading))
  return out
}

const CAPTION_STYLE = {
  id: "Caption",
  name: "caption",
  basedOn: "Normal",
  next: "Normal",
  run: { bold: true, color: FIGURE_CAPTION_COLOR, size: FIGURE_CAPTION_SIZE },
  paragraph: { alignment: AlignmentType.CENTER, spacing: { after: BLOCK_SPACE_BEFORE } }
}

/**
 * Dòng tên hình `Figure NN - <tên>` (`figure-numbering.ts`): số là trường `SEQ Figure` ghi sẵn kết quả theo thứ tự xuất; cả dòng
 * bọc bookmark để dòng Table of Figures bấm tới được.
 */
function figureCaption(ctx: WriteContext, caption: string, shading: Shading): Paragraph {
  const n = ctx.figures.length + 1
  const href = `_Fig${String(n).padStart(6, "0")}`
  ctx.figures.push({ title: figureCaptionText(n, caption, ctx.language), level: 1, href })
  return new Paragraph({
    shading,
    style: CAPTION_STYLE.id,
    children: [
      new Bookmark({
        id: href,
        children: [new TextRun(`${figureLabel(ctx.language)} `), new SimpleField(FIGURE_SEQ_INSTR, figureNumber(n)) as unknown as TextRun, new TextRun(` - ${caption}`)]
      })
    ]
  })
}

/** Table of Figures sau mục lục (chỉ khi có hình): `TOC \c "Figure"`, cache từ chính các dòng tên hình đã dựng. */
function tableOfFigures(ctx: WriteContext): BodyChild[] {
  if (!ctx.figures.length) return []
  const title = tableOfFiguresTitle(ctx.language)
  return [
    new Paragraph({ text: title, heading: HeadingLevel.TITLE }),
    new TableOfContents(title, { hyperlink: true, hideTabAndPageNumbersInWebView: true, captionLabelIncludingNumbers: FIGURE_SEQ_ID, cachedEntries: ctx.figures }),
    new Paragraph({ children: [new PageBreak()] })
  ]
}

function toPngBuffer(png: Buffer | string): Buffer {
  if (Buffer.isBuffer(png)) return png
  // Sơ đồ vẽ lỗi: nhúng ảnh placeholder, chú thích (assemble đã ghi "chưa vẽ được") nói lý do
  if (diagramErrorId(png) !== null) return Buffer.from(DIAGRAM_PLACEHOLDER_PNG, "base64")
  const base64 = png.replace(/^data:image\/png;base64,/, "").replace(/\s+/g, "")
  return Buffer.from(base64, "base64")
}

function headingLevel(level: number) {
  return HEADING_LEVELS[Math.min(6, Math.max(1, Math.trunc(level))) - 1]
}

/**
 * Đoạn heading. Bật mục lục ghi sẵn (FLF-344) mà heading vào mục lục (cấp 1–3, có chữ) ⇒ chữ heading bọc trong bookmark
 * `_Toc…` (tiền tố Word dùng cho bookmark ẩn của mục lục) và thêm một dòng mục lục trỏ tới đó.
 */
function headingParagraph(
  ctx: WriteContext,
  text: string,
  level: number,
  extra: { shading?: Shading; spacing?: { after: number } } = {}
): Paragraph {
  const heading = headingLevel(level)
  const tocLevel = HEADING_LEVELS.indexOf(heading) + 1
  if (!ctx.toc || tocLevel > TOC_MAX_LEVEL || !text.trim()) return new Paragraph({ ...extra, heading, text })
  const href = `_Toc${String(ctx.toc.length + 1).padStart(6, "0")}`
  ctx.toc.push({ title: text, level: tocLevel, href })
  return new Paragraph({ ...extra, heading, children: [new Bookmark({ id: href, children: [new TextRun(text)] })] })
}
