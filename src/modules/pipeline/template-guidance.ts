/**
 * FLF-378 (luồng C, C2.2–C2.4): đưa **mẫu bắt buộc** của khách vào prompt của bước soạn.
 *
 * `TemplateProfile.template_context` (finalize ghi): khung mẫu ⇒ mọi mục của mẫu; SRS viết dở giữ khung (luồng B, FLF-382) ⇒ chỉ mục
 * còn thiếu. Mỗi bước nhận:
 * - Brief (B-1, B-2, S-1): toàn bộ mẫu — tóm tắt mẫu yêu cầu gì, hỏi phần thiếu; đoạn chưa rõ được xếp thành ngữ cảnh / ví dụ
 *   bằng cách so với thông tin dự án (`classifyPassages`).
 * - Bước soạn S-x: các mục mẫu bước đó sở hữu (`templateSectionOwnerSteps`) — `Template guidance`, `Template example` (không
 *   chép), `Template context`, cột bảng mẫu, "nội dung nên có" ISO 29148.
 * - Mục riêng của mẫu (`custom:*`, C2.4): bước sở hữu (S-8.1) được ghi `custom_sections[id=…]` và thấy mục đó trong projection.
 */

import mongoose from "mongoose"
import type { CustomSection, Spine } from "../spine/spine.types.js"
import { TemplateProfile, type LayoutEntry } from "../import/template-profile.model.js"
import { templatePromptBlock, type ProjectFacts, type TemplateContextEntry } from "../import/template-context.js"
import {
  FUNCTIONAL_REQUIREMENTS_SLOT,
  FUNCTIONAL_SLOT_WIRING,
  SLOT_FALLBACK_OWNER,
  isIeee29148Layout,
  templateSectionOwnerSteps
} from "../import/template-step-headings.js"
import { expectedContentOf, skillOfSection } from "../import/part-bank.js"
import { holdsAvailabilityNfrs } from "../import/content-slots.js"
import { getSkill } from "../../shared/ai/prompt-registry.service.js"
import { loadStepRegistry } from "./step-registry.js"
import { isWritablePath } from "./op-validator.js"

/** Pha đọc cả mẫu (Brief mở lại ở Luồng 2). */
const WHOLE_TEMPLATE_PHASES = ["B-1", "B-2", "S-1"]

const isWholeTemplateStep = (stepId: string): boolean => WHOLE_TEMPLATE_PHASES.some((p) => stepId.startsWith(`${p}.`))

export const projectFactsOf = (spine: Pick<Spine, "project">): ProjectFacts => ({
  name: spine.project.system_name ?? spine.project.name,
  texts: [spine.project.name, spine.project.vision, spine.project.domain, ...(spine.project.goals ?? [])]
})

/**
 * Mục của ngữ cảnh mẫu kèm dấu của khung: `ieee_29148` = layout của mẫu có ô chỉ 29148 mới có (`isIeee29148Layout`). Dấu tính từ
 * cả layout lúc nạp (`loadTemplateContext`) vì `template_context` chỉ giữ mục còn thiếu - mục chức năng đứng một mình không đủ để
 * nhận ra khung.
 */
export type GuidanceEntry = TemplateContextEntry & { ieee_29148?: true; organization_fixed?: true }

/** Ô chức năng của khung 29148 - nơi gắn skill câu yêu cầu / cách tổ chức; ô chức năng của FPT / FU không có dấu này. */
const isIeeeFunctionalEntry = (e: GuidanceEntry): boolean => e.section_id === FUNCTIONAL_REQUIREMENTS_SLOT && e.ieee_29148 === true

/** Skill 29148 gắn vào ô chức năng mà `stepId` soạn (rỗng nếu ô không thuộc khung 29148). */
const functionalWiringsFor = (entries: readonly GuidanceEntry[], stepId: string, spine: Spine) => {
  const entry = entries.find(isIeeeFunctionalEntry)
  return entry ? FUNCTIONAL_SLOT_WIRING.filter((w) => w.appliesTo(stepId, spine, entry.organization_fixed === true)) : []
}

/** Mục mẫu một bước đọc: Brief ⇒ cả mẫu; bước soạn ⇒ mục bước đó (hoặc bước mẫu của vòng S-5) sở hữu. */
export const templateEntriesForStep = <E extends GuidanceEntry>(entries: readonly E[], stepId: string, spine?: Spine): E[] => {
  if (isWholeTemplateStep(stepId)) return [...entries]
  const base = stepId.split("@")[0]
  return entries.filter(
    (e) =>
      templateSectionOwnerSteps(e.section_id, spine, { ieee29148: e.ieee_29148 === true }).some((owner) => owner === stepId || owner === base) ||
      // Cách tổ chức mục yêu cầu chọn ở S-4.4 (cùng bước sở hữu function không màn)
      (spine !== undefined && isIeeeFunctionalEntry(e) && functionalWiringsFor([e], stepId, spine).length > 0)
  )
}

/**
 * Đường ghi thêm của một phần nhỏ, bỏ phần bước đã được ghi sẵn theo registry (`assumptions` ở S-6.1, `functions` ở S-5.4). Đường
 * `collection[].x` chưa được registry phủ ⇒ mở thành từng phần tử đang có (`collection[id=…].x`), vì quyền ghi so theo tiền tố.
 */
const effectiveSlotWrites = (declared: readonly string[], stepId: string, spine: Spine): string[] => {
  const registered = loadStepRegistry().find((s) => s.id === stepId.split("@")[0])?.writes ?? []
  return [...new Set(declared)].flatMap((path) => {
    if (isWritablePath(path, registered)) return []
    const m = /^([a-z_]+)\[\]\.(.+)$/.exec(path)
    if (!m) return [path]
    const list = (spine as unknown as Record<string, { id?: string }[] | undefined>)[m[1]] ?? []
    return list.filter((el) => typeof el.id === "string").map((el) => `${m[1]}[id=${el.id}].${m[2]}`)
  })
}

/** Dữ liệu hiện có của đường ghi thêm để bước thấy cái đang sửa: gốc collection hoặc `project.<trường>`; đường theo phần tử thì projection của bước đã có. */
const slotValueOf = (spine: Spine, path: string): unknown => {
  const [root, field, ...rest] = path.split(".")
  const value = (spine as unknown as Record<string, unknown>)[root]
  if (field === undefined) return value ?? []
  if (rest.length || root.includes("[") || typeof value !== "object" || value === null) return undefined
  return (value as Record<string, unknown>)[field] ?? null
}

export interface TemplateStepContext {
  /** Khối prompt nối vào `content_guidance`; "" khi không phải dự án mẫu bắt buộc mới / bước không sở hữu mục mẫu nào. */
  guidance: string
  /** Mục riêng của mẫu bước này soạn (C2.4) — thêm vào projection + đường ghi. */
  customSections: Pick<CustomSection, "id" | "heading" | "level" | "blocks">[]
  /** Phần nhỏ không có bước pipeline (References / Verification) bước này soạn — đường ghi thêm + dữ liệu hiện có. */
  slotWrites: string[]
  slotProjection: Record<string, unknown>
}

const CUSTOM_WRITE_RULE = [
  "### Template-specific sections (custom_sections)",
  "Some template sections have no FlintFlow data model. Draft each one for THIS project by replacing the WHOLE element",
  "(the op engine rejects setting `.blocks` alone) - keep its id, heading and level exactly as shown in the projection:",
  '`{"op":"set","path":"custom_sections[id=<id>]","value":{"id":"<id>","heading":"<heading>","level":<level>,"source":"import","blocks":[{"kind":"paragraph","text":"…","rows":null,"image_ref":null}]}}`.',
  'Use `"kind":"list_item"` for bullets and `{"kind":"table","text":"","rows":[[header…],[row…]],"image_ref":null}` for a table that',
  "keeps the template's columns. Never copy the template's example text."
].join("\n")

const BRIEF_RULE = [
  "### Using the customer template in the Brief",
  "- Summarize, in the user's language, what the template requires (its sections and what each must contain).",
  "- Facts marked Template context belong to this project: reuse them instead of asking again.",
  "- Template example text describes another system: never treat it as this project's facts.",
  "- Ask the user for what the template requires that the project has not provided yet."
].join("\n")

/** Hàm thuần — dựng khối prompt từ ngữ cảnh mẫu đã nạp. */
export const buildTemplateStepContext = (
  entries: readonly GuidanceEntry[] | null | undefined,
  stepId: string,
  spine: Spine
): TemplateStepContext => {
  if (!entries?.length) return { guidance: "", customSections: [], slotWrites: [], slotProjection: {} }
  const own = templateEntriesForStep(entries, stepId, spine)
  const whole = isWholeTemplateStep(stepId)
  const customIds = whole ? new Set<string>() : new Set(own.filter((e) => e.section_id.startsWith("custom:")).map((e) => e.section_id.slice("custom:".length)))
  // Heading Availability của khung 29148 in NFR availability do bước NFR ghi vào `nfrs[]`: không soạn chữ tự do cho nó (in hai lần)
  const ieeeFrame = own.some((e) => e.ieee_29148 === true)
  const customSections = spine.custom_sections.filter((c) => customIds.has(c.id) && !holdsAvailabilityNfrs(c.heading, ieeeFrame)).map(({ id, heading, level, blocks }) => ({ id, heading, level, blocks }))
  const block = templatePromptBlock(own, projectFactsOf(spine), expectedContentOf)
  const brief = whole && block ? BRIEF_RULE : ""
  // C2.4: phần nhỏ mẫu IEEE không có bước pipeline ⇒ skill của ngân hàng phần + được ghi đúng chỗ của nó trong Spine
  const slots = whole ? [] : own.filter((e) => SLOT_FALLBACK_OWNER[e.section_id]?.step === stepId.split("@")[0])
  // Ô chức năng của khung 29148: câu yêu cầu (S-5.4 / S-4.4), cách tổ chức (S-3.6). Ô chức năng của FPT / FU không có dấu ⇒ không gắn
  const wirings = whole ? [] : functionalWiringsFor(own, stepId, spine)
  const slotWrites = effectiveSlotWrites([...slots.flatMap((e) => SLOT_FALLBACK_OWNER[e.section_id].writes), ...wirings.flatMap((w) => w.writes)], stepId, spine)
  const slotProjection = {
    ...Object.fromEntries(slotWrites.flatMap((w) => {
      const value = slotValueOf(spine, w)
      return value === undefined ? [] : [[w, value]]
    })),
    ...Object.assign({}, ...wirings.map((w) => w.context?.(spine) ?? {}))
  }
  const skillNames = [...slots.filter((e) => !SLOT_FALLBACK_OWNER[e.section_id].coveredByStepSkill).map((e) => skillOfSection(e.section_id)), ...wirings.map((w) => w.skill)]
  const skills = [...new Set(skillNames.filter((s): s is string => !!s))].map((name) => {
    try {
      const skill = getSkill(name)
      return skill.stub ? "" : `## Skill for template section (${name})\n\n${skill.template}`
    } catch {
      return ""
    }
  })
  const guidance = [block, brief, ...skills, customSections.length ? CUSTOM_WRITE_RULE : ""].filter(Boolean).join("\n\n")
  return { guidance, customSections, slotWrites, slotProjection }
}

/** Layout tài liệu của dự án import / theo mẫu (rỗng ⇒ dự án soạn mới, hoặc chưa nối Mongo). Chỉ để biết mục nào thuộc bước nào. */
export const loadTemplateLayout = async (projectId: string): Promise<LayoutEntry[]> => {
  if (mongoose.connection.readyState !== 1) return []
  const profile = await TemplateProfile.findOne({ projectId }, { layout: 1 }).lean()
  return (profile?.layout as LayoutEntry[] | undefined) ?? []
}

/**
 * Gắn dấu khung 29148 (tính từ cả layout của mẫu) lên mọi mục của ngữ cảnh mẫu; layout có mục con theo feature
 * (`feature:*`) ⇒ mẫu đã chốt cách tổ chức, thêm `organization_fixed`.
 */
export const markIeee29148 = (entries: readonly TemplateContextEntry[], layout: readonly Pick<LayoutEntry, "section_id">[]): GuidanceEntry[] => {
  const ids = layout.map((l) => l.section_id)
  if (!isIeee29148Layout(ids)) return [...entries]
  const organizationFixed = ids.some((id) => id.startsWith("feature:"))
  return entries.map((e) => ({ ...e, ieee_29148: true as const, ...(organizationFixed ? { organization_fixed: true as const } : {}) }))
}

/** Nạp `template_context` của dự án (null ⇒ không phải dự án theo mẫu cần soạn), mỗi mục kèm dấu khung 29148 tính từ layout. */
export const loadTemplateContext = async (projectId: string): Promise<GuidanceEntry[] | null> => {
  // Chưa nối Mongo (unit test của pipeline giả Spine, không có DB) ⇒ không chờ buffer của mongoose
  if (mongoose.connection.readyState !== 1) return null
  const profile = await TemplateProfile.findOne({ projectId }, { template_context: 1, layout: 1 }).lean()
  const entries = (profile?.template_context as TemplateContextEntry[] | null | undefined) ?? null
  if (!entries) return null
  return markIeee29148(entries, (profile?.layout as LayoutEntry[] | undefined) ?? [])
}
