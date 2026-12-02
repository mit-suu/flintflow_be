/**
 * FLF-518: chia hình FlintFlow của sơ đồ cả hệ thống (luồng màn, ERD, ngữ cảnh) cho các chỗ hình gốc đã bị CR bỏ ảnh.
 * Hàm thuần.
 *
 * File import thường có nhiều hình cùng loại (vd mỗi actor một hình luồng màn, mỗi hình một chú thích
 * "Screens flow (Student)"). Trước đây MỖI chỗ in lại MỌI hình cùng loại ⇒ 6 chỗ × 7 hình. Luật chia:
 * 1. chú thích của chỗ trùng tiêu đề hình (bỏ hoa thường, khoảng trắng) ⇒ hình đó in tại chỗ đó;
 * 2. tiêu đề hình có đuôi "(<tên>)" (không phải "(1/3)") mà chú thích của chỗ chứa tên đó ⇒ in tại chỗ đó;
 * 3. hình còn lại in sau chú thích của chỗ cuối cùng; không chỗ nào khớp ⇒ mọi hình in ở chỗ đầu tiên;
 * mỗi chỗ nhiều nhất một hình khớp, mỗi hình in đúng một lần. Chú thích của file chỉ giữ ở chỗ có hình khớp — chỗ không
 * khớp in hình mang chú thích riêng của nó, giữ chú thích file (vd "ERD (1/3)" dưới 4 hình "(i/4)") sẽ sai.
 */

export interface WholeSlot {
  key: string
  caption: string
}

export interface WholeDiagram {
  id: string
  /** Tiêu đề hình (`<title>` của SVG); `null` ⇒ không ghép theo chú thích được. */
  title: string | null
}

export interface WholeSlotPlan {
  /** Khoá chỗ → id hình in tại chỗ (thay ảnh gốc). */
  at: Map<string, string[]>
  /** Khoá chỗ → id hình in ngay sau chú thích của chỗ. */
  after: Map<string, string[]>
  /** Chỗ giữ đoạn chú thích của file. */
  keepCaption: Set<string>
}

const norm = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim()

/** Tên trong ngoặc cuối tiêu đề: "Screens flow (Student)" ⇒ "student"; "(1/3)" ⇒ null. */
const nameOf = (title: string): string | null => {
  const m = /\(([^()]+)\)\s*$/.exec(title)
  if (!m) return null
  const name = norm(m[1])
  return /^\d+\s*\/\s*\d+$/.test(name) ? null : name
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

export const planWholeDiagramSlots = (slots: readonly WholeSlot[], diagrams: readonly WholeDiagram[]): WholeSlotPlan => {
  const plan: WholeSlotPlan = { at: new Map(), after: new Map(), keepCaption: new Set() }
  if (slots.length === 0 || diagrams.length === 0) return plan
  const matched = new Map<string, string>()
  const used = new Set<string>()
  const take = (slot: WholeSlot, d: WholeDiagram) => {
    matched.set(slot.key, d.id)
    used.add(d.id)
  }
  for (const d of diagrams) {
    if (!d.title) continue
    const slot = slots.find((s) => !matched.has(s.key) && norm(s.caption) === norm(d.title!))
    if (slot) take(slot, d)
  }
  for (const d of diagrams) {
    const name = !used.has(d.id) && d.title ? nameOf(d.title) : null
    if (!name) continue
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(name)}($|[^\\p{L}\\p{N}])`, "u")
    const slot = slots.find((s) => !matched.has(s.key) && re.test(norm(s.caption)))
    if (slot) take(slot, d)
  }
  const rest = diagrams.filter((d) => !used.has(d.id)).map((d) => d.id)
  if (matched.size === 0) {
    plan.at.set(slots[0].key, rest)
    return plan
  }
  for (const [key, id] of matched) {
    plan.at.set(key, [id])
    plan.keepCaption.add(key)
  }
  if (rest.length) plan.after.set(slots[slots.length - 1].key, rest)
  return plan
}
