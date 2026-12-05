/**
 * FLF-278 — rail tiến độ của dự án theo mẫu bắt buộc: bước nào soạn heading nào của mẫu.
 *
 * Rail vẫn là quy trình 12 giai đoạn của FlintFlow (không phải mục lục của mẫu). Để BA biết mỗi bước đang viết vào đâu, `GET
 * /steps` gắn kèm `template_sections` = heading của mẫu (nguyên văn, đúng thứ tự mẫu) mà bước đó soạn. Mapping heading ⇒ mục
 * dùng đúng quy tắc của bản xuất (`bindFixedTemplateHeadings`: phần nhỏ theo tiêu đề, cha / con cùng mục ⇒ heading bao), nên
 * hồ sơ cũ cũng ra cùng kết quả như file Word.
 *
 * Bước sở hữu một phần nhỏ `slot:*` (`slotOwnerSteps`): bước của mục FPT cha có ghi đúng loại dữ liệu của phần nhỏ (vd "1.1
 * Purpose" ⇒ bước ghi `project` của `fixed:1`, không phải bước ghi tác nhân / quy tắc cấp cao). Phần nhỏ không có mục cha
 * (tổng quan chức năng, yêu cầu chức năng, nền tảng) ⇒ mọi bước soạn tài liệu (S-2…S-9) ghi loại dữ liệu đó.
 * Hàm thuần — không đọc DB.
 */

import type { Spine } from "../spine/spine.types.js"
import { FIXED_OWNER_STEPS, stepsOf } from "../spine/section-registry.js"
import { loadStepRegistry } from "../pipeline/step-registry.js"
import { AVAILABILITY_OWNER_STEP, bindFixedTemplateHeadings, contentSlot, holdsAvailabilityNfrs, isContentSlot, isIeee29148Layout } from "./content-slots.js"
import type { LayoutEntry } from "./template-profile.model.js"
import { templateWrapperIds } from "./template-wrappers.js"
import { isPlaceholderText } from "./template-markers.js"

/** Giai đoạn phân tích / Brief không soạn mục nào của tài liệu. */
const isDocumentPhase = (phase: string): boolean => phase.startsWith("S-") && phase !== "S-1"

const writesRoot = (writes: readonly string[], root: string): boolean =>
  writes.some((w) => w === root || w.startsWith(`${root}[`) || w.startsWith(`${root}.`))

/** Bước soạn một phần nhỏ (id step mẫu, không mang `@màn`). */
export const slotOwnerSteps = (slotId: string, spine?: Spine): string[] => {
  const slot = contentSlot(slotId)
  if (!slot) return []
  const writers = new Set(
    loadStepRegistry()
      .filter((s) => isDocumentPhase(s.phase) && slot.targets.some((root) => writesRoot(s.writes, root)))
      .map((s) => s.id)
  )
  if (!slot.parents.length) return [...writers]
  const parentSteps = [...new Set(slot.parents.flatMap((p) => stepsOf(p, spine)))]
  const precise = parentSteps.filter((id) => writers.has(id.split("@")[0]))
  // Mục cha không có bước nào ghi đúng loại dữ liệu ⇒ giữ mọi bước của mục cha (như trước)
  return precise.length ? precise : parentSteps
}

/**
 * FLF-378 (C2.4): **mục riêng của mẫu** (`custom:*` — References / Verification khách tự đặt, "Dự toán"…) không có mục FlintFlow
 * tương ứng ⇒ soạn tự do theo hướng dẫn của mẫu ở bước cuối của phần soạn (S-8.1, khi mọi dữ liệu đã có), ghi vào
 * `custom_sections[id=…].blocks`.
 */
export const CUSTOM_SECTION_OWNER_STEP = "S-8.1"

/** Bước giữ một phần nhỏ chỉ có ở mẫu IEEE 29148 + đường ghi thêm của nó (`slotWrites`, hẹp nhất; không bao giờ cả khối `project`). */
export interface SlotOwner {
  step: string
  writes: readonly string[]
  /** Mục cha đã có bước sở hữu (4.2.4 ⇒ S-6.5, 5.4 ⇒ S-7.4) nhưng ô này vẫn do `step` soạn: `step` là chủ duy nhất của ô. */
  exclusive?: boolean
  /** Skill của chính bước đã là skill của ô ⇒ không nạp thêm lần nữa vào prompt. */
  coveredByStepSkill?: boolean
}

/**
 * FLF-378 (C2.4): phần nhỏ chỉ có ở mẫu IEEE 29148 (FLF-365) mà không bước pipeline nào ghi — soạn bằng skill của ngân hàng
 * phần ở bước có dữ liệu cần thiết: References / Verification ⇒ S-8.1 (ghi `references[]` / `verifications[]`), Apportioning
 * ⇒ S-9.4 (xếp ưu tiên — được ghi `functions` / `nfrs`, nơi có `release` của yêu cầu).
 */
export const SLOT_FALLBACK_OWNER: Readonly<Record<string, SlotOwner>> = {
  "slot:references": { step: CUSTOM_SECTION_OWNER_STEP, writes: ["references"] },
  "slot:verification": { step: CUSTOM_SECTION_OWNER_STEP, writes: ["verifications"] },
  "slot:apportioning": { step: "S-9.4", writes: [] },
  // Design constraints / Standards compliance: cùng bước với giao tiếp ngoài (nơi chốt công nghệ, chuẩn), ghi `constraints[]`
  "slot:constraints": { step: "S-6.1", writes: ["constraints", "assumptions"], exclusive: true },
  "slot:standards": { step: "S-6.1", writes: ["constraints", "assumptions"], exclusive: true },
  // Security là thuộc tính chất lượng: S-6.5 ghi `nfrs[security]`; S-7.2 (cha 5.2) bị cấm ghi security nên không thể là chủ của ô.
  // Mẫu chỉ có Common Requirements / heading Security riêng không có mục NFR vẫn được soạn ở S-6.5
  "slot:security": { step: "S-6.5", writes: [], exclusive: true, coveredByStepSkill: true }
}

export { isIeee29148Layout }

/** Ô "Yêu cầu chức năng" - chung cho mọi mẫu; chỉ khung 29148 (`isIeee29148Layout`) mới gắn skill 29148 vào ô này. */
export const FUNCTIONAL_REQUIREMENTS_SLOT = "slot:functional_requirements"

/** Skill 29148 gắn vào ô chức năng của khung 29148: bước nhận nó và đường ghi thêm (`[]` = mọi phần tử của collection). */
export interface FunctionalSlotWiring {
  skill: string
  writes: readonly string[]
  /** `organizationFixed`: file / mẫu đã có mục con theo feature dưới ô chức năng (cách tổ chức đã được mẫu chốt). */
  appliesTo: (stepId: string, spine: Spine, organizationFixed: boolean) => boolean
  /** Dữ liệu chỉ đọc bước cần thấy để chạy skill nhưng registry của bước không đọc (khoá = selector như `reads`). */
  context?: (spine: Spine) => Record<string, unknown>
}

const pickFields = <T extends object>(rows: readonly T[], fields: readonly (keyof T)[]): Record<string, unknown>[] =>
  rows.map((row) => Object.fromEntries(fields.map((f) => [f as string, row[f] ?? null])))

export const FUNCTIONAL_SLOT_WIRING: readonly FunctionalSlotWiring[] = [
  {
    // Câu yêu cầu theo từng màn (S-5.4); chức năng không thuộc màn do S-4.4 (bước vòng `@nonscreen` không soạn lần hai)
    skill: "requirement-statements",
    writes: ["functions[].statements", "functions[].rationale", "assumptions"],
    appliesTo: (stepId) => {
      const [base, key] = stepId.split("@")
      return base === "S-4.4" || (base === "S-5.4" && !!key && key !== "nonscreen")
    }
  },
  {
    // Cách tổ chức mục yêu cầu chọn một lần cho cả tài liệu, ở S-4.4 (S-3.6 chạy trước khi có function): chỉ khi dự án chưa chọn
    // và mẫu chưa có cách tổ chức (file đã có mục con theo feature ⇒ giữ). S-4.4 chỉ đọc function không màn nên thêm danh sách đủ
    skill: "requirements-organization",
    writes: ["project.req_organization", "project.org_groups", "assumptions"],
    appliesTo: (stepId, spine, organizationFixed) => stepId.split("@")[0] === "S-4.4" && !spine.project.req_organization && !organizationFixed,
    context: (spine) => ({
      "functions:id,name,screen_id,feature_id": pickFields(spine.functions, ["id", "name", "screen_id", "feature_id"]),
      "actors:id,name,kind": pickFields(spine.actors, ["id", "name", "kind"]),
      "use_cases:id,name,actor_ids,function_ids": pickFields(spine.use_cases, ["id", "name", "actor_ids", "function_ids"])
    })
  }
]

/** Dấu của khung mẫu giúp chọn bước sở hữu mục riêng: khung 29148 + heading của mục (chưa có trong Spine lúc nhập file). */
export interface TemplateFrameHint {
  ieee29148?: boolean
  heading?: string
}

/** Bước soạn một mục của mẫu (`fixed:*`, `feature:*`, `function:*`, `slot:*` hoặc mục riêng `custom:*`). */
export const templateSectionOwnerSteps = (sectionId: string, spine?: Spine, frame: TemplateFrameHint = {}): string[] => {
  if (sectionId.startsWith("custom:")) {
    // Heading Availability riêng của khung 29148 in NFR availability (S-6.3), không phải chữ tự do của bước cuối
    const heading = frame.heading ?? spine?.custom_sections.find((c) => c.id === sectionId.slice("custom:".length))?.heading
    return [heading && holdsAvailabilityNfrs(heading, frame.ieee29148 === true) ? AVAILABILITY_OWNER_STEP : CUSTOM_SECTION_OWNER_STEP]
  }
  if (!isContentSlot(sectionId)) return stepsOf(sectionId, spine)
  const fallback = SLOT_FALLBACK_OWNER[sectionId]
  if (fallback?.exclusive) return [fallback.step]
  const owners = slotOwnerSteps(sectionId, spine)
  return owners.length || !fallback ? owners : [fallback.step]
}

/**
 * Đảo của `templateSectionOwnerSteps`: các mục tài liệu (id đúng như `data-section-id` của khung đọc) do một bước sở hữu.
 * Ứng viên = mục cố định, feature / function / mục riêng có trong Spine, cộng mục của `layout` (dự án import / theo mẫu, gồm
 * phần nhỏ `slot:*`). Bước vòng S-5 (`S-5.2@S01`) chỉ nhận function của đúng màn đó + mục áp cho mọi vòng. Hàm thuần.
 */
export const sectionsOfStep = (stepId: string, spine: Spine, layout: readonly LayoutEntry[] = []): string[] => {
  const base = stepId.split("@")[0]
  const candidates = new Set<string>([
    ...Object.keys(FIXED_OWNER_STEPS),
    ...spine.features.map((f) => `feature:${f.id}`),
    ...spine.functions.map((f) => `function:${f.id}`),
    ...spine.custom_sections.map((c) => `custom:${c.id}`)
  ])
  for (const entry of [...layout].sort((a, b) => a.order - b.order)) {
    if (isTemplateSection(entry.section_id)) candidates.add(entry.section_id)
  }
  const ieee29148 = isIeee29148Layout(layout.map((e) => e.section_id))
  const headingOf = new Map(layout.filter((e) => e.heading_text.trim()).map((e) => [e.section_id, e.heading_text.trim()] as const))
  return [...candidates].filter((id) => templateSectionOwnerSteps(id, spine, { ieee29148, heading: headingOf.get(id) }).some((owner) => owner === stepId || owner === base))
}

const isTemplateSection = (id: string): boolean => id !== "unmapped" && !id.startsWith("group:")

const PLACEHOLDER_IN_HEADING = /<<[^<>]*>>/

/**
 * FLF-413: heading khung của mẫu (`3.3 <<Feature Name 2>>`) — tính năng / chức năng thật đã lấp ⇒ tên thật (giữ số mục); khung đã
 * bỏ khỏi Spine ⇒ `null` (không còn mục để soạn). Heading thường giữ nguyên.
 */
const frameTitle = (sectionId: string, title: string, spine?: Spine): string | null => {
  const placeholder = PLACEHOLDER_IN_HEADING.exec(title)?.[0]
  const m = /^(feature|function):(.+)$/.exec(sectionId)
  if (!placeholder || !m || !spine) return title
  const el = m[1] === "feature" ? spine.features.find((f) => f.id === m[2]) : spine.functions.find((f) => f.id === m[2])
  if (!el) return null
  return isPlaceholderText(el.name) ? title : title.replace(placeholder, el.name)
}

/**
 * Heading của mẫu theo bước. Khoá là id bước như `stepsOf` trả: bước thường (`S-2.1`), bước vòng S-5 theo màn
 * (`S-5.2@S01`) khi mục là function của một màn, hoặc id mẫu (`S-5.2`) khi áp cho mọi vòng — tra bằng `headingsOfStep`.
 */
export const templateSectionsByStep = (layout: readonly LayoutEntry[], spine?: Spine): Map<string, string[]> => {
  const headings = [...layout].sort((a, b) => a.order - b.order).filter((e) => e.heading_text.trim())
  const bound = bindFixedTemplateHeadings(headings)
  const byStep = new Map<string, string[]>()
  const seen = new Set<string>()
  const wrappers = templateWrapperIds(headings)
  const ieee29148 = isIeee29148Layout(layout.map((e) => e.section_id))
  for (const entry of bound) {
    // Heading bao của mẫu (chỉ chứa mục con) không phải mục cần soạn
    if (!isTemplateSection(entry.section_id) || wrappers.has(entry.section_id)) continue
    const title = frameTitle(entry.section_id, entry.heading_text.trim(), spine)
    if (title === null) continue
    for (const step of templateSectionOwnerSteps(entry.section_id, spine, { ieee29148, heading: entry.heading_text.trim() })) {
      const key = `${step}\u0000${title}`
      if (seen.has(key)) continue
      seen.add(key)
      byStep.set(step, [...(byStep.get(step) ?? []), title])
    }
  }
  return byStep
}

/** Heading của mẫu mà một bước soạn: mục riêng của vòng màn đó trước, rồi mục chung của bước mẫu; giữ thứ tự, bỏ trùng. */
export const headingsOfStep = (byStep: ReadonlyMap<string, readonly string[]>, stepId: string): string[] => {
  const base = stepId.split("@")[0]
  const own = byStep.get(stepId) ?? []
  const shared = base === stepId ? [] : (byStep.get(base) ?? [])
  return [...new Set([...own, ...shared])]
}
