/**
 * Vị trí "sơ đồ gốc" của CR (§4.13, `found_by: diagram`) — đề xuất do **code** tính, không qua AI.
 * Người dùng upload SRS có hình vẽ sẵn (draw.io…): hình giữ y nguyên cho tới khi một CR làm dữ liệu hình thể hiện đổi đi.
 * Lúc đó đề xuất bỏ ảnh gốc khỏi phần nối ⇒ bản render in sơ đồ FlintFlow vẽ từ Spine (PlantUML, vẽ lại ở 3.14). Người duyệt
 * từ chối group đó ⇒ giữ hình gốc, cờ vàng `original_diagram_stale` nhắc hình đã lệch.
 * Tính lại mỗi lần đề xuất / kiểm (C-4, C-5): phụ thuộc đề xuất của các vị trí khác trong cùng CR.
 */

import { planTransaction } from "../spine/op-engine.js"
import { userOpSchema, type Op } from "../spine/op.types.js"
import { ORIGINAL_DIAGRAM_LABELS, isOriginalStale, originalDiagramHash, originalDiagramOf, originalDiagramValue, slotKey } from "../spine/original-diagram.js"
import type { CustomBlock, CustomSection, OriginalDiagram, Spine } from "../spine/spine.types.js"
import type { IChangeLocation, LocationProposal } from "./change-location.model.js"
import { planDiagramSlots, type DiagramPlan } from "./diagram-plan.js"
import type { DiagramTarget } from "./diagram-target.js"
import { elementValue, valueText } from "./spine-location.js"

/** Dòng chú thích hình: "H2 · …", "Hình 2 …", "Figure 2 …", "Fig. 3 …" (đoạn ngắn, không phải văn xuôi). */
export const isFigureCaption = (b: CustomBlock): boolean =>
  b.kind === "paragraph" && b.text.trim().length <= 200 && /^(h\d+\b|hình\s*\d+|figure\s*\d+|fig\.?\s*\d+)/i.test(b.text.trim())

export const isDiagramLocation = (l: Pick<IChangeLocation, "found_by">): boolean => l.found_by.includes("diagram")

/** Chỗ hình gốc bị đổi của một vị trí: khoá chỗ SAU CR (`<custom_id>:<thứ tự>`) và có phải chỗ mới chèn không. */
export interface DiagramSlotChange {
  slot: string
  is_new: boolean
}

export interface RedrawDecision {
  conclusion: "edit" | "not_related"
  reason: string
  proposal: LocationProposal
  /** FLF-511: hình đích (kèm lý do) của phần tử mới đặt vào mục này. */
  diagram_targets: DiagramTarget[]
  /** FLF-511: các chỗ bị thay / chèn trong mục này (rỗng khi `not_related`). */
  diagram_slots: DiagramSlotChange[]
}

type LocationLike = Pick<IChangeLocation, "path" | "conclusion" | "proposal" | "found_by"> & { diagram_targets?: readonly DiagramTarget[] }

/**
 * Op `edit` của các vị trí khác trong CR, gom theo vị trí — dữ liệu Spine sau CR. Op sai định dạng bị bỏ (C-5 báo ở vị
 * trí của nó).
 */
const otherEditOps = (locations: readonly Pick<IChangeLocation, "path" | "conclusion" | "proposal" | "found_by">[]): Op[][] =>
  locations
    .filter((l) => !isDiagramLocation(l) && l.conclusion === "edit")
    .map((l) =>
      (l.proposal?.spine_ops ?? []).flatMap((raw) => {
        const parsed = userOpSchema.safeParse(raw)
        return parsed.success ? [parsed.data] : []
      })
    )
    .filter((ops) => ops.length > 0)

const tryApply = (spine: Spine, ops: Op[]): Spine | null => {
  try {
    return planTransaction(spine, { base_version: spine.spine_version, ops, by: "preview" }, { startSeq: 1 }).spine
  } catch {
    return null
  }
}

/**
 * Spine sau khi áp đề xuất của CR (chạy khô). Áp cả CR một lần trước (các op phụ thuộc nhau — xoá use case cùng chức
 * năng của nó — chỉ hợp lệ khi đi cùng nhau); hỏng ⇒ áp **từng vị trí**, vị trí hỏng thì bỏ riêng nó (C-5 báo ở vị trí
 * gây ra). FLF-375: trước đây một op hỏng làm cả CR coi như không đổi gì ⇒ sơ đồ gốc kết luận nhầm "giữ nguyên".
 */
const spineAfter = (spine: Spine, groups: Op[][]): Spine => {
  if (!groups.length) return spine
  const whole = tryApply(spine, groups.flat())
  if (whole) return whole
  let current = spine
  for (const ops of groups) current = tryApply(current, ops) ?? current
  return current
}

/** Spine sau đề xuất của các vị trí (không kể vị trí sơ đồ gốc) trong CR — chạy khô, dùng chung cho kết luận và hình xem trước. */
export const spineAfterCr = (spine: Spine, locations: readonly Pick<IChangeLocation, "path" | "conclusion" | "proposal" | "found_by">[]): Spine =>
  spineAfter(spine, otherEditOps(locations))

/** Khối ảnh gốc là MỘT CHỖ riêng (FLF-511): hình use case có `members`. Khối cũ không có `members` giữ hành vi §4.13. */
const isMemberDiagram = (d: OriginalDiagram | null | undefined): d is OriginalDiagram & { members: string[] } => !!d && d.kind === "usecase" && !!d.members && d.members.length > 0

/** Đoạn ngay sau khối ảnh là chú thích của chỗ (file đặt chú thích dưới hình, `diagram.caption` chưa có). */
const isCaptionPara = (d: OriginalDiagram, next: CustomBlock | undefined): next is CustomBlock => !d.caption && !!next && next.kind === "paragraph" && next.text.trim().length > 0 && next.text.trim().length <= 200

/** Thay đổi của MỘT phần nối (mục riêng) giữ hình gốc, tính trên Spine sau CR và kế hoạch đặt phần tử mới. */
export interface SectionChange {
  blocks: CustomBlock[]
  changed: boolean
  labels: string[]
  slots: DiagramSlotChange[]
  targets: DiagramTarget[]
}

export const sectionChange = (after: Spine, custom: CustomSection, plan: DiagramPlan): SectionChange => {
  const blocks = custom.blocks
  // Khối cũ (không `members`): hành vi §4.13 — hash theo cả loại, bỏ ảnh + chú thích kiểu hình
  const legacyStale = new Set(
    blocks.filter((b) => {
      const d = originalDiagramOf(b)
      return !!d && !isMemberDiagram(d) && isOriginalStale(after, d)
    })
  )
  const legacyCaptions = new Set(blocks.filter((b, i) => i > 0 && legacyStale.has(blocks[i - 1]) && isFigureCaption(b)))
  const out: CustomBlock[] = []
  const labels: string[] = []
  const slots: DiagramSlotChange[] = []
  let changed = legacyStale.size > 0
  let inOrdinal = -1
  let outOrdinal = -1
  const consumed = new Set<number>()
  const hostedBy = (key: string) => plan.newSlots.filter((n) => n.host?.key === key)

  blocks.forEach((b, i) => {
    if (consumed.has(i) || legacyCaptions.has(b)) return
    const d = b.kind === "image" ? b.diagram : null
    if (!d) {
      out.push(b)
      return
    }
    inOrdinal += 1
    const key = slotKey(custom.id, inOrdinal)
    let block = b
    if (legacyStale.has(b)) {
      block = { kind: "image", text: "", rows: null, image_ref: null, diagram: b.diagram }
      labels.push(ORIGINAL_DIAGRAM_LABELS[d.kind])
    } else if (isMemberDiagram(d)) {
      const slot = plan.slots.find((s) => s.key === key)
      const role = slot?.role ?? d.role ?? "usecase"
      const after_members = plan.membersAfter.get(key)
      const members = after_members && after_members.length > 0 ? after_members : d.members
      if (originalDiagramHash(after, d.kind, null, { members, role }) !== d.source_hash) {
        // Giữ chỗ: bỏ ảnh, giữ `diagram` với `members` mới và dấu `source_hash` mới; chú thích (đoạn ngay sau) giữ nguyên
        block = { kind: "image", text: "", rows: null, image_ref: null, diagram: originalDiagramValue(after, d.kind, null, { members, role, caption: d.caption }) }
        labels.push(slot?.caption ? `Hình "${slot.caption}"` : `Hình thứ ${inOrdinal + 1} của mục`)
        slots.push({ slot: slotKey(custom.id, outOrdinal + 1), is_new: false })
        changed = true
      }
    }
    outOrdinal += 1
    out.push(block)
    const hosted = hostedBy(key)
    if (!hosted.length) return
    // Hình mới chèn ngay sau chỗ cuối cùng cùng loại (và sau chú thích của chỗ đó)
    if (isCaptionPara(d, blocks[i + 1]) && !legacyCaptions.has(blocks[i + 1])) {
      out.push(blocks[i + 1])
      consumed.add(i + 1)
    }
    for (const n of hosted) {
      outOrdinal += 1
      out.push({ kind: "image", text: "", rows: null, image_ref: null, diagram: originalDiagramValue(after, "usecase", null, { members: n.members, role: n.role, caption: n.caption }) })
      if (n.caption) out.push({ kind: "paragraph", text: n.caption, rows: null, image_ref: null })
      labels.push(n.caption ? `Hình mới "${n.caption}"` : "Hình mới")
      slots.push({ slot: slotKey(custom.id, outOrdinal), is_new: true })
      changed = true
    }
  })
  const hostedHere = new Set(plan.slots.filter((s) => s.customId === custom.id).map((s) => s.key))
  const targets = plan.targets.filter((t) => {
    const slot = plan.slots.find((s) => s.key === t.target)
    if (slot) return slot.customId === custom.id
    return plan.newSlots.some((n) => n.target === t.target && !!n.host && hostedHere.has(n.host.key))
  })
  return { blocks: out, changed, labels, slots, targets }
}

/** Kế hoạch đặt phần tử mới của CR: `hints` = hình đích do AI chọn (hoặc lượt trước) khi code không chọn được. */
export const diagramPlanOf = (spine: Spine, after: Spine, locations: readonly LocationLike[], aiTargets: readonly DiagramTarget[] = []): DiagramPlan =>
  planDiagramSlots(spine, after, [...aiTargets, ...locations.flatMap((l) => l.diagram_targets ?? [])])

/**
 * Kết luận cho một vị trí sơ đồ gốc: hình nào lệch dữ liệu sau CR ⇒ `edit` bỏ đúng khối ảnh đó khỏi phần nối; không hình
 * nào lệch ⇒ `not_related`. Phần nối không còn ⇒ `null` (C-5 báo `element_missing`). FLF-511: chỗ có `members` chỉ lệch khi
 * phần tử của chính nó đổi; phần tử mới được gán vào chỗ phù hợp, cần hình mới thì chèn chỗ mới sau chỗ cuối cùng cùng loại.
 */
export const redrawDecision = (
  spine: Spine,
  path: string,
  locations: readonly LocationLike[],
  options: { after?: Spine; plan?: DiagramPlan; aiTargets?: readonly DiagramTarget[] } = {}
): RedrawDecision | null => {
  const custom = elementValue(spine, path) as CustomSection | undefined
  if (!custom) return null
  const after = options.after ?? spineAfterCr(spine, locations)
  const plan = options.plan ?? diagramPlanOf(spine, after, locations, options.aiTargets)
  const change = sectionChange(after, custom, plan)
  const old_text = valueText(custom)
  if (!change.changed) {
    return {
      conclusion: "not_related",
      reason: "Change request này không đổi dữ liệu mà hình gốc thể hiện - giữ nguyên hình của tài liệu",
      proposal: { old_text, new_text: null, comment_text: null, spine_ops: [], assumptions: [] },
      diagram_targets: [],
      diagram_slots: []
    }
  }
  const labels = [...new Set(change.labels)].join(", ")
  const why = change.targets.map((t) => t.reason).filter(Boolean)
  return {
    conclusion: "edit",
    reason: `${labels} (hình gốc của tài liệu) không còn khớp dữ liệu sau change request này ⇒ thay bằng sơ đồ FlintFlow vẽ lại từ dữ liệu mới.${why.length ? ` ${why.join("; ")}.` : ""} Không đồng ý ⇒ giữ hình gốc, tài liệu có cờ vàng "Hình gốc lệch dữ liệu".`,
    proposal: {
      old_text,
      new_text: valueText({ ...custom, blocks: change.blocks }),
      comment_text: null,
      // Cả mảng khối (khối văn bản không có id — op `set` được sau FLF-375): bỏ ảnh lệch, giữ chỗ, chèn chỗ mới
      spine_ops: [{ op: "set", path: `${path}.blocks`, value: change.blocks, reason: `Vẽ lại ${labels} bằng FlintFlow` }],
      assumptions: []
    },
    diagram_targets: change.targets,
    diagram_slots: change.slots
  }
}

/** Spine sau đề xuất của MỌI vị trí, kể cả vị trí sơ đồ gốc đã `edit` (hình xem trước vẽ đúng hình sẽ thay chỗ). */
export const spineAfterAllLocations = (spine: Spine, locations: readonly LocationLike[]): Spine => {
  const after = spineAfterCr(spine, locations)
  const ops = locations
    .filter((l) => isDiagramLocation(l) && l.conclusion === "edit")
    .flatMap((l) =>
      (l.proposal?.spine_ops ?? []).flatMap((raw) => {
        const parsed = userOpSchema.safeParse(raw)
        return parsed.success ? [parsed.data] : []
      })
    )
  return ops.length ? (tryApply(after, ops) ?? after) : after
}

/**
 * C-3: vị trí sơ đồ gốc chỉ là ứng viên theo mảng dữ liệu. CR mang sẵn op (bản xem trước / lô đã duyệt) ⇒ biết trước dữ liệu
 * sau CR: bỏ ngay ứng viên chỉ-sơ-đồ mà không chỗ nào của nó đổi (kể cả phần tử mới được gán vào), người dùng không phải xem
 * và bấm từng hình không liên quan. Op không áp được ⇒ giữ nguyên danh sách (C-4 vẫn so hash như cũ). Vị trí đã được tìm
 * theo đường khác (`found_by` có thêm nguồn) luôn giữ.
 */
export const narrowDiagramCandidates = <T extends Pick<IChangeLocation, "path" | "found_by">>(spine: Spine, found: readonly T[], seedOps: readonly unknown[] | undefined): T[] => {
  const ops = (seedOps ?? []).flatMap((raw) => {
    const parsed = userOpSchema.safeParse(raw)
    return parsed.success ? [parsed.data] : []
  })
  if (!ops.length) return [...found]
  const after = tryApply(spine, ops)
  if (!after) return [...found]
  const plan = planDiagramSlots(spine, after)
  return found.filter((f) => {
    if (!(f.found_by.length === 1 && isDiagramLocation(f))) return true
    const custom = elementValue(spine, f.path) as CustomSection | undefined
    return !custom || sectionChange(after, custom, plan).changed
  })
}

/**
 * "Giữ hình gốc" (người dùng tự chọn `not_related` ở vị trí sơ đồ gốc) — lúc ghi CR: hình được người dùng xác nhận là vẫn
 * dùng được cho dữ liệu SAU CR ⇒ đóng dấu `source_hash` của khối ảnh theo dữ liệu đó (ảnh, chú thích giữ nguyên). Không có
 * bước này thì cờ vàng `original_diagram_stale` bật ngay sau khi ghi và mời tạo CR vẽ lại đúng hình vừa chọn giữ; có bước này
 * thì cờ chỉ bật lại khi dữ liệu đổi tiếp. `spine` = Spine sau CR (chạy khô).
 * FLF-511: khối có `members` ⇒ cập nhật cả `members` (bỏ phần tử đã xoá, thêm phần tử mới được gán vào chỗ theo
 * `diagram_targets`; ảnh gốc không vẽ phần tử mới). "Giữ" một hình MỚI không chèn khối nào (vị trí không được áp), phần tử
 * mới vẫn nằm trong Spine.
 */
export const keptOriginalAckOps = (spine: Spine, locations: readonly (Pick<IChangeLocation, "path" | "conclusion" | "manual" | "found_by"> & { diagram_targets?: readonly DiagramTarget[] })[]): Op[] =>
  locations
    .filter((l) => isDiagramLocation(l) && l.manual && l.conclusion === "not_related")
    .flatMap((l): Op[] => {
      const custom = elementValue(spine, l.path) as CustomSection | undefined
      if (!custom) return []
      const alive = new Set([...spine.use_cases.map((u) => u.id), ...spine.actors.map((a) => a.id)])
      let changed = false
      let ordinal = -1
      const blocks = custom.blocks.map((b): CustomBlock => {
        if (b.kind === "image" && b.diagram) ordinal += 1
        const d = b.kind === "image" ? b.diagram : null
        if (isMemberDiagram(d)) {
          const key = slotKey(custom.id, ordinal)
          const added = (l.diagram_targets ?? []).filter((t) => t.target === key && alive.has(t.element_id)).map((t) => t.element_id)
          const kept = d.members.filter((m) => alive.has(m))
          const members = [...new Set([...(kept.length ? kept : d.members), ...added])]
          const source_hash = originalDiagramHash(spine, d.kind, null, { members, ...(d.role ? { role: d.role } : {}) })
          if (source_hash === d.source_hash && members.length === d.members.length) return b
          changed = true
          return { ...b, diagram: { ...d, members, source_hash } }
        }
        const legacy = originalDiagramOf(b)
        if (!legacy || !isOriginalStale(spine, legacy)) return b
        changed = true
        return { ...b, diagram: { ...legacy, source_hash: originalDiagramHash(spine, legacy.kind, legacy.owner_id ?? null) } }
      })
      return changed ? [{ op: "set", path: `${l.path}.blocks`, value: blocks, reason: "Giữ hình gốc của tài liệu theo quyết định của người duyệt" }] : []
    })

/**
 * Ghi kết luận cho mọi vị trí sơ đồ gốc của CR (bỏ qua vị trí người dùng đã tự quyết — `manual`). Gọi sau khi các vị trí
 * khác đã có đề xuất (cuối C-4) và trước khi kiểm (C-5), vì hình lệch hay không tuỳ vào chúng. `aiTargets`: hình đích do AI
 * chọn khi cách chia của file không rõ (code kiểm lại, sai thì rơi về điểm chung).
 */
export const refreshDiagramLocations = async (spine: Spine, locations: IChangeLocation[], aiTargets: readonly DiagramTarget[] = []): Promise<void> => {
  const after = spineAfterCr(spine, locations)
  const plan = diagramPlanOf(spine, after, locations, aiTargets)
  for (const loc of locations) {
    if (!isDiagramLocation(loc) || loc.manual) continue
    const decision = redrawDecision(spine, loc.path, locations, { after, plan })
    if (!decision) continue
    const targets = JSON.stringify(decision.diagram_targets)
    const slots = JSON.stringify(decision.diagram_slots)
    const same =
      loc.conclusion === decision.conclusion &&
      loc.proposal?.new_text === decision.proposal.new_text &&
      loc.proposal?.old_text === decision.proposal.old_text &&
      loc.reason === decision.reason &&
      JSON.stringify(loc.diagram_targets ?? []) === targets &&
      JSON.stringify(loc.diagram_slots ?? []) === slots
    if (same) continue
    loc.conclusion = decision.conclusion
    loc.reason = decision.reason
    loc.proposal = decision.proposal
    loc.diagram_targets = decision.diagram_targets
    loc.diagram_slots = decision.diagram_slots
    loc.verify = null
    await loc.save()
  }
}
