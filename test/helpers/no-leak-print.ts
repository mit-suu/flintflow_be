/**
 * Dựng bản in theo layout của một file .docx (không DB, không AI): parse → khớp heading → layout → `buildLayoutSections`.
 * Dùng cho test chặn lẫn mục giữa các mẫu và cho script sinh mốc bản in (`fixtures/ieee-no-leak-baseline.json`).
 * Chỉ dùng API đã có từ trước nên chạy được trên cả bản cũ lẫn bản mới của repo.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { parseDocument } from "../../src/modules/import/parse.service.js"
import { assignBlockSections, matchProfile } from "../../src/modules/import/profile-match.service.js"
import { buildLayout } from "../../src/modules/import/step-plan.js"
import { buildLayoutSections, repairFixedTemplateLayout, type TemplateLayout } from "../../src/modules/render/layout-sections.js"
import type { Spine } from "../../src/modules/spine/spine.types.js"

export interface PrintedSection {
  id: string
  heading: string
  number: string
  /** sha1 của JSON các khối in - đủ để phát hiện mọi thay đổi chữ / bảng. */
  digest: string
}

export interface TemplateFile {
  template: TemplateLayout
  customSections: Spine["custom_sections"]
  family: string
  /** heading_text → section_id của heading_map (đích khớp heading). */
  headingMap: { heading_text: string; section_id: string }[]
}

/** Layout của file theo đúng đường import (mẫu bắt buộc: `fixedTemplate`, layout vá theo heading nguồn). */
export const templateOfDocx = async (buffer: Buffer, fixedTemplate = true): Promise<TemplateFile> => {
  const { blocks } = await parseDocument(buffer)
  const profile = matchProfile(blocks, { fixedTemplate })
  const sectionMap = assignBlockSections(blocks, profile.heading_map)
  const built = buildLayout(blocks.map((b) => ({ ...b, section_id: sectionMap.get(b.block_id) ?? null })), new Map(profile.heading_map.map((h) => [h.block_id, h.section_id])), new Set(), { segment: false })
  const layout = fixedTemplate
    ? repairFixedTemplateLayout(built.layout, profile.heading_map.map((h) => ({ ...h, level: blocks.find((b) => b.block_id === h.block_id)!.level! })))
    : built.layout
  return {
    template: { layout, language: profile.language, family: profile.template_family, ...(fixedTemplate ? { fixedTemplate: true } : {}) },
    customSections: built.customSections as Spine["custom_sections"],
    family: profile.template_family,
    headingMap: profile.heading_map.map((h) => ({ heading_text: h.heading_text, section_id: h.section_id }))
  }
}

/** Spine nền: fixture 19 màn (dữ liệu cũ đầy đủ) - mỗi test tự thêm / bớt phần 29148. */
export const baseSpine = (): Spine => {
  const raw = JSON.parse(readFileSync(new URL("../../fixtures/spine-fixture-19-screens.json", import.meta.url), "utf8")) as Spine
  return { ...raw, constraints: raw.constraints ?? [] }
}

export const printSpine = (spine: Spine, file: TemplateFile): PrintedSection[] => {
  const withCustom: Spine = { ...spine, custom_sections: file.customSections }
  const { sections, numbers } = buildLayoutSections(withCustom, file.template, [], { diagramPng: () => undefined })
  return sections.map((s) => ({
    id: s.id,
    heading: s.heading,
    number: numbers.get(s.id) ?? "",
    digest: createHash("sha1").update(JSON.stringify(s.blocks)).digest("hex")
  }))
}

/** Chữ 29148 gắn vào Spine để dò rò rỉ: mỗi chữ chỉ được xuất hiện ở khung có ô riêng của nó. */
export const LEAK_TEXT = {
  statement: "The system shall verify the credentials within 2 seconds.",
  rationale: "Slow login drives users away.",
  constraint: "The system shall run on PostgreSQL 15 and be hosted in a Vietnamese data center.",
  standard: "The platform shall comply with ISO/IEC 27001, pending confirmation by the customer.",
  limitation: "The product supports Vietnamese and English only.",
  group: "Training Office staff",
  characteristic: "Experienced coordinators"
}

type Loose = Spine & Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any -- field 29148 mới trên Spine (bản cũ không có)

/** Thêm dữ liệu chỉ 29148 mới in: câu yêu cầu, ràng buộc, chuẩn, giới hạn, nhóm tổ chức, đặc điểm người dùng. */
export const withIeee29148Data = (spine: Spine): Spine => {
  const s = structuredClone(spine) as Loose
  s.functions = s.functions.map((fn, i) =>
    i < 6
      ? { ...fn, statements: [{ id: `${fn.id}-S1`, text: LEAK_TEXT.statement, rationale: LEAK_TEXT.rationale }], rationale: LEAK_TEXT.rationale, risk: "high", stability: "volatile" }
      : fn
  )
  s.constraints = [
    { id: "CON-01", kind: "design", statement: LEAK_TEXT.constraint },
    { id: "CON-02", kind: "standard", statement: LEAK_TEXT.standard, source_ref: "ISO/IEC 27001" }
  ]
  s.project = {
    ...s.project,
    limitations: [LEAK_TEXT.limitation],
    req_organization: "user_class",
    org_groups: [
      { key: "G1", label: LEAK_TEXT.group, function_ids: s.functions.slice(0, 3).map((fn) => fn.id) },
      { key: "G2", label: "Club leaders", function_ids: s.functions.slice(3, 6).map((fn) => fn.id) }
    ]
  } as Spine["project"]
  s.actors = s.actors.map((a) => (a.kind === "human" ? { ...a, characteristics: { expertise: LEAK_TEXT.characteristic, tech_proficiency: "high", frequency: "daily", accessibility: "none" } } : a))
  return s
}

const omit = <T extends object>(value: T, keys: readonly string[]): T => Object.fromEntries(Object.entries(value).filter(([k]) => !keys.includes(k))) as T

/** Spine KHÔNG có dữ liệu 29148 (đối chứng): mẫu không có ô 29148 phải in y hệt khi có thêm dữ liệu 29148. */
export const withoutIeee29148Data = (spine: Spine): Spine => {
  const s = structuredClone(spine) as Loose
  s.functions = s.functions.map((fn) => omit(fn, ["statements", "rationale", "risk", "stability"]))
  s.constraints = []
  const { limitations: _l, req_organization: _o, org_groups: _g, ...project } = s.project as unknown as Record<string, unknown>
  s.project = project as unknown as Spine["project"]
  s.actors = s.actors.map((a) => omit(a, ["characteristics"]))
  return s
}

/** Bản in dạng chữ thuần của mọi khối - để tìm chữ không được lọt vào. */
export const printedText = (spine: Spine, file: TemplateFile): string => {
  const withCustom: Spine = { ...spine, custom_sections: file.customSections }
  return JSON.stringify(buildLayoutSections(withCustom, file.template, [], { diagramPng: () => undefined }).sections)
}
