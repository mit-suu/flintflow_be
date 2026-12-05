/**
 * Style heading cấp 1–3 của một file mẫu (`word/styles.xml`): font, cỡ, màu, đậm / nghiêng / chữ hoa, thụt lề — để màn đổi mẫu in
 * mẫu đích "như tài liệu". Nhận heading như bước tách block (`docx-ooxml/blocks.ts`): styleId có thể bị Word bản địa hoá (`u1`),
 * nên đọc qua `w:name` = `heading N` hoặc `w:outlineLvl`, rồi đi theo `w:basedOn` (và `w:docDefaults`) để lấy giá trị kế thừa.
 * Giá trị không đặt ở đâu cả ⇒ `null` (FE dùng mặc định).
 */
import { DocxPackage } from "../docx-ooxml/package.js"
import { parseXml, wAll, wAttr, wKid } from "../docx-ooxml/xml.js"

export interface HeadingStyle {
  level: 1 | 2 | 3
  font: string | null
  size_pt: number | null
  /** Hex hoa không dấu `#` (`2F5496`); `auto` ⇒ `null`. */
  color: string | null
  bold: boolean
  italic: boolean
  caps: boolean
  indent_cm: number | null
}

interface RawStyle {
  id: string
  name: string
  basedOn: string | null
  outlineLvl: number | null
  rPr: Element | undefined
  pPr: Element | undefined
}

const TWIPS_PER_CM = 567
const HEADING_NAME = /^heading ([1-9])$/i
const MAX_CHAIN = 10

/** `<w:b/>` bật; `w:val` = `0` / `false` / `off` tắt; không có ⇒ `null` (lấy từ style cha). */
const onOff = (el: Element | undefined): boolean | null => {
  if (!el) return null
  const v = wAttr(el, "val")
  return v === null || !/^(0|false|off)$/i.test(v)
}

const readRaw = (doc: Document): Map<string, RawStyle> => {
  const out = new Map<string, RawStyle>()
  for (const s of wAll(doc, "style")) {
    const id = wAttr(s, "styleId")
    if (!id || (wAttr(s, "type") ?? "paragraph") !== "paragraph") continue
    const pPr = wKid(s, "pPr")
    const lvl = pPr ? wAttr(wKid(pPr, "outlineLvl"), "val") : null
    out.set(id, {
      id,
      name: wAttr(wKid(s, "name"), "val") ?? "",
      basedOn: wAttr(wKid(s, "basedOn"), "val"),
      outlineLvl: lvl === null || !Number.isFinite(Number(lvl)) ? null : Number(lvl),
      rPr: wKid(s, "rPr"),
      pPr
    })
  }
  return out
}

const chainOf = (styles: Map<string, RawStyle>, id: string): RawStyle[] => {
  const out: RawStyle[] = []
  for (let k = 0, cur: string | null = id; cur && k < MAX_CHAIN; k++) {
    const s = styles.get(cur)
    if (!s || out.includes(s)) break
    out.push(s)
    cur = s.basedOn
  }
  return out
}

/** Cấp heading của style: tên `heading N` thắng, không thì `outlineLvl` đầu tiên trên chuỗi kế thừa (0 ⇒ cấp 1). */
const levelOf = (chain: readonly RawStyle[]): { level: number; byName: boolean } | null => {
  const named = HEADING_NAME.exec(chain[0]?.name.trim() ?? "")
  if (named) return { level: Number(named[1]), byName: true }
  const lvl = chain.find((s) => s.outlineLvl !== null)?.outlineLvl
  return lvl === undefined || lvl === null ? null : { level: lvl + 1, byName: false }
}

/** Giá trị đầu tiên khác `null` trên chuỗi style rồi tới `docDefaults`. */
const firstOf = <T>(sources: readonly (Element | undefined)[], read: (el: Element) => T | null): T | null => {
  for (const el of sources) {
    if (!el) continue
    const v = read(el)
    if (v !== null) return v
  }
  return null
}

const fontOf = (rPr: Element): string | null => wAttr(wKid(rPr, "rFonts"), "ascii")
const sizeOf = (rPr: Element): number | null => {
  const v = Number(wAttr(wKid(rPr, "sz"), "val"))
  return Number.isFinite(v) && v > 0 ? v / 2 : null
}
const colorOf = (rPr: Element): string | null => {
  const v = wAttr(wKid(rPr, "color"), "val")
  return v && /^[0-9a-f]{6}$/i.test(v) ? v.toUpperCase() : null
}
const indentOf = (pPr: Element): number | null => {
  const ind = wKid(pPr, "ind")
  const v = ind ? Number(wAttr(ind, "left") ?? wAttr(ind, "start")) : NaN
  return Number.isFinite(v) ? Math.round((v / TWIPS_PER_CM) * 100) / 100 : null
}

/** Style heading cấp 1–3 đọc từ nội dung `styles.xml`; cấp nào file không khai báo thì không có trong kết quả. */
export const readHeadingStyles = (stylesXml: string): HeadingStyle[] => headingStylesOf(parseXml(stylesXml, "word/styles.xml"))

const headingStylesOf = (doc: Document): HeadingStyle[] => {
  const styles = readRaw(doc)
  const defaults = wAll(doc, "docDefaults")[0]
  const defaultRPr = defaults ? wKid(wKid(defaults, "rPrDefault") ?? defaults, "rPr") : undefined
  const defaultPPr = defaults ? wKid(wKid(defaults, "pPrDefault") ?? defaults, "pPr") : undefined

  // Mỗi cấp chọn một style: style tên `heading N` thắng style chỉ có `outlineLvl`
  const picked = new Map<number, { chain: RawStyle[]; byName: boolean }>()
  for (const s of styles.values()) {
    const chain = chainOf(styles, s.id)
    const lvl = levelOf(chain)
    if (!lvl || lvl.level < 1 || lvl.level > 3) continue
    const current = picked.get(lvl.level)
    if (!current || (lvl.byName && !current.byName)) picked.set(lvl.level, { chain, byName: lvl.byName })
  }

  return [...picked.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([level, { chain }]) => {
      const rPrs = [...chain.map((s) => s.rPr), defaultRPr]
      const pPrs = [...chain.map((s) => s.pPr), defaultPPr]
      return {
        level: level as 1 | 2 | 3,
        font: firstOf(rPrs, fontOf),
        size_pt: firstOf(rPrs, sizeOf),
        color: firstOf(rPrs, colorOf),
        bold: firstOf(rPrs, (r) => onOff(wKid(r, "b"))) ?? false,
        italic: firstOf(rPrs, (r) => onOff(wKid(r, "i"))) ?? false,
        caps: firstOf(rPrs, (r) => onOff(wKid(r, "caps"))) ?? false,
        indent_cm: firstOf(pPrs, indentOf)
      }
    })
}

/** Style heading của một file `.docx`; file hỏng / thiếu `styles.xml` ⇒ `[]` (màn đổi mẫu dùng style mặc định). */
export const headingStylesOfDocx = async (buffer: Buffer): Promise<HeadingStyle[]> => {
  try {
    const doc = await (await DocxPackage.load(buffer)).xml("word/styles.xml")
    return doc ? headingStylesOf(doc) : []
  } catch (error) {
    console.error("[HeadingStyles] không đọc được styles.xml của file mẫu:", error instanceof Error ? error.message : error)
    return []
  }
}
