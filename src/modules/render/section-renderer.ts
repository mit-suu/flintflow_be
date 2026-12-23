/**
 * section-renderer.ts
 * ─────────────────────────────────────────────────────────────────
 * S-8.2 Document Assembly: dựng nội dung MỘT section (bảng §4 srs-spine.md,
 * Product-Brief-to-SRS-Phases.md §6.3) thành `RenderedSection` (hợp đồng đóng băng
 * `rendered-document.types.ts`). Hàm ở đây thuần (không đọc DB, không async): số hiệu,
 * trạng thái (T09) và ảnh PNG (base64, đã tải sẵn từ diagram file store T10) do
 * `assemble.service.ts` tính/tải trước rồi truyền vào qua `SectionRenderContext` — nhờ vậy
 * test không cần GridFS/Mongo, chỉ cần tiêm một `Map` hoặc hàm giả.
 *
 * `fixed:I` (Record of Changes) KHÔNG đi qua `renderSection`: hợp đồng `RenderedDocument`
 * có field riêng `recordOfChanges: RocRow[]` (không phải `Block[]`) và `docx-writer.ts` render
 * nó từ field đó, không từ `sections[]`. `buildRecordOfChanges` ở cuối file dựng field đó
 * từ `changes[]`, gộp theo ngày + giai đoạn quy trình (S-8.3).
 */

import { displayUseCaseId } from "./usecase-display-ids.js"
import { FIXED_SECTIONS, nfrCategoriesOf } from "../spine/section-registry.js"
import { constraintsOfSlot } from "../import/content-slots.js"
import { svgTitleOf } from "../diagram/renderers/common.js"
import { diagramLabelsFor } from "../diagram/renderers/labels.js"
import { SYSTEM_LIFELINE } from "../spine/spine.schema.js"
import { ACTOR_HIERARCHY_SECTION } from "../diagram/renderers/usecase.renderer.js"
import { activitySectionOf } from "../diagram/renderers/activity.renderer.js"
import { isComponentSequenceSource } from "../diagram/renderers/sequence.renderer.js"
import { DEFAULT_RELATION_VERB, relationVerb } from "../diagram/renderers/erd.renderer.js"
import { describeInterface } from "./interface-description.js"
import { isSystemChangeActor } from "../doc-version/doc-version.constants.js"
import type { CrRecordSummary } from "../change-request/change-request.model.js"
import { changeKindOf, crRecordDescription, crRowDescription, type ChangeKind } from "./cr-record.js"
import { diagramErrorMarker } from "./diagram-placeholder.js"
import { triggerText } from "../import/spec-fields.js"
import { matchTableHeader } from "../import/table-header-dictionary.js"
import { loadStepRegistry } from "../pipeline/step-registry.js"
import {
  MACHINE_DESCRIPTIONS,
  VI_FPT_LABELS,
  VI_LABELS,
  VI_PHASE_LABELS,
  VI_SECTION_TITLES,
  LOCALIZATION_CATEGORIES,
  assembleTextFor,
  commonCategoryIn,
  commonCategoryLabel,
  enumLabel,
  fptLabelFor,
  isVietnamese,
  labelFor,
  recordTextFor,
  sentencesFor,
  slotTextFor
} from "./labels.js"
import type { Change, DiagramKind, Message, Nfr, OriginalDiagramKind, Spine } from "../spine/spine.types.js"
import { messageTypeLabel } from "../spine/message-type.js"
import { isSecurityCommon, securityItemsOf } from "../spine/security-items.js"
import { screenSpecOf } from "../diagram/renderers/screen-mockup.js"
import { isPlaceholderText } from "../import/template-markers.js"
import type { SOURCE_COLLECTIONS } from "../project/requirement-source.service.js"

/**
 * T15 review T5: `fixed:I` không cần `before`/`value` (chỉ mô tả A/M/D + ngày/người/lý do) — caller
 * (`assemble.service.ts`) đọc `Change` model trực tiếp với projection nhẹ này thay vì
 * `spine.repository.listChanges` (tải cả `before`/`value`, nặng không cần thiết cho §I).
 */
/**
 * `removed_name` (FLF-474, plan fix #7 phần 7c): tên phần tử ngay trước khi bị xoá (`before.name/term/title/heading`),
 * dùng cho dòng §I khi op `remove` — Spine hiện tại có thể đã cấp lại đúng mã cho một phần tử khác (xem
 * `spine/change-log.ts` `retiredIds`). Vắng với dữ liệu cũ (bản phát hành đã lưu trước fix) ⇒ `cr-record.ts` dò theo
 * Spine hiện tại như cũ.
 */
export type ChangeRecordRow = Pick<Change, "txn" | "at" | "by" | "reason" | "op" | "step_id"> & { path?: string; removed_name?: string }
import type {
  Block,
  BulletListBlock,
  HeadingBlock,
  InlineRun,
  ImageBlock,
  NumberedListBlock,
  ParagraphBlock,
  RenderedSection,
  RenderedSectionStatus,
  RocChangeType,
  RocRow,
  TableBlock,
  TableCell
} from "./rendered-document.types.js"

const FIXED_TITLES = new Map(FIXED_SECTIONS.map((s) => [s.id, s.title_en]))
const FIXED_LEVELS = new Map(FIXED_SECTIONS.map((s) => [s.id, s.level]))

// ─── block builders ──────────────────────────────────────────────

const p = (text: string, entityPath?: string): ParagraphBlock => ({ type: "paragraph", runs: [{ text }], ...(entityPath ? { entity_path: entityPath } : {}) })

/**
 * FLF-443: path phần tử Spine cùng dạng `entity_path` của `GET /sources` (`functions[id=FN3]`) — để FE đặt chip "Nguồn" lên
 * dòng / mục / đoạn thể hiện phần tử đó. Mảng song song với `rows` / `items`; toàn `null` hoặc không có ⇒ không ghi field.
 */
type SourceCollection = (typeof SOURCE_COLLECTIONS)[number]
const pathsOf = (collection: SourceCollection, items: readonly { id: string }[]): string[] => items.map((x) => `${collection}[id=${x.id}]`)
const hasPaths = (paths: readonly (string | null)[] | undefined): paths is (string | null)[] => paths?.some((x) => x !== null) === true
const labeled = (label: string, text: string): ParagraphBlock => ({
  type: "paragraph",
  runs: [{ text: `${label}: `, bold: true }, { text }]
})
const heading = (text: string, level: number): HeadingBlock => ({ type: "heading", level, text })
const bulletList = (items: string[], paths?: readonly (string | null)[]): BulletListBlock => ({
  type: "bullet_list",
  items: items.map((text) => [{ text }]),
  ...(hasPaths(paths) ? { item_entity_paths: [...paths] } : {})
})
const numberedList = (items: string[]): NumberedListBlock => ({ type: "numbered_list", items: items.map((text) => [{ text }]) })
const cell = (text: string): TableCell => [{ text }]
const tableBlock = (header: string[], rows: string[][], paths?: readonly (string | null)[]): TableBlock => ({
  type: "table",
  header: header.map(cell),
  rows: rows.map((row) => row.map(cell)),
  ...(hasPaths(paths) ? { row_entity_paths: [...paths] } : {})
})
const image = (png: string, caption: string): ImageBlock => ({ type: "image", png, caption })

// ─── nhãn cố định theo ngôn ngữ tài liệu (mode 1 v2 — FLF-184; mẫu FPT — FLF-265) ───

// Bảng nhãn nằm ở `labels.ts`; xuất lại `labelFor` cho chỗ đang import từ đây
export { labelFor }

/** Tiêu đề mặc định của section FPT theo ngôn ngữ (feature/function: tên phần tử). */
export const defaultSectionTitle = (spine: Spine, sectionId: string, language?: string): string =>
  (isVietnamese(language) ? VI_SECTION_TITLES[sectionId] : undefined) ?? headingAndLevel(spine, sectionId).heading

/** Chú thích hình: dịch phần đầu (`Use Case Diagram (1/2)`, `Screen Layout — Login`), giữ phần sau. */
const localizeCaption = (language: string | undefined, caption: string): string => {
  const prefix = Object.keys(VI_LABELS).find((k) => caption === k || caption.startsWith(`${k} `))
  return prefix ? `${labelFor(language, prefix)}${caption.slice(prefix.length)}` : caption
}

/** Khoá nhãn FPT dài trước: `Use Case Diagram` thắng `Use Case`, `Entity Relationship Diagram` thắng `Entity`. */
const FPT_CAPTION_KEYS = Object.keys(VI_FPT_LABELS).sort((a, b) => b.length - a.length)

const localizeFptCaption = (language: string | undefined, caption: string): string => {
  const prefix = FPT_CAPTION_KEYS.find((k) => caption === k || caption.startsWith(`${k} `))
  return prefix ? `${fptLabelFor(language, prefix)}${caption.slice(prefix.length)}` : caption
}

/**
 * Ngôn ngữ cho các nhãn mới của FLF-265 (enum, câu ghép, `N/A`, khung §3.x.y, nhãn mục con, tiêu đề mục cố định).
 * Chỉ tài liệu mẫu FPT (`functionLayout: "fpt"`, đường `assemble.service#buildSections`) dùng; đường layout mode 1
 * (`layout-sections.ts`) không đặt `functionLayout` ⇒ `undefined` ⇒ nhãn như cũ, bản in mode 1 không đổi.
 */
const fptLanguage = (ctx: SectionRenderContext): string | undefined => (ctx.functionLayout === "fpt" ? ctx.language : undefined)

/**
 * Bảng có tiêu đề cột lấy từ Spine (ma trận phân quyền §3.1.3: cột = tên vai trò) — mẫu FPT đã dịch cột cố định lúc
 * dựng, `localizeBlocks` bỏ qua để tên vai trò trùng khoá nhãn (`Actor`, `Data`…) không bị dịch. Mode 1 giữ như cũ.
 */
const SPINE_HEADER_TABLES = new WeakSet<TableBlock>()

/** Nhãn đậm `Label: ` ở run đầu (đoạn `labeled`, item mục con FPT) ⇒ dịch nhãn, giữ phần sau. */
const localizeBoldLabel = (runs: InlineRun[], translate: (text: string) => string): InlineRun[] | null => {
  const [first, ...rest] = runs
  const label = first?.bold ? /^(.+): $/.exec(first.text) : null
  return label ? [{ ...first, text: `${translate(label[1])}: ` }, ...rest] : null
}

/**
 * Dịch nhãn do renderer tự sinh trong khối đã dựng: tiêu đề cột, heading con, nhãn in đậm `Trigger: `, chú thích hình.
 * Làm sau khi dựng để các hàm dựng nội dung giữ nguyên (mode 2 không đổi) — ô dữ liệu Spine không bị đụng.
 * `fpt` (FLF-265, chỉ mẫu FPT): bảng nhãn đầy đủ + nhãn đậm trong item danh sách (mục con §3.x.y); không bật ⇒ y như
 * bản mode 1 cũ.
 */
const localizeBlocks = (blocks: Block[], language: string | undefined, fpt = false): Block[] => {
  if (!isVietnamese(language)) return blocks
  const label = (text: string) => (fpt ? fptLabelFor(language, text) : labelFor(language, text))
  const run = (r: InlineRun): InlineRun => ({ ...r, text: label(r.text) })
  return blocks.map((b): Block => {
    switch (b.type) {
      case "heading":
        return { ...b, text: label(b.text) }
      case "table":
        return fpt && SPINE_HEADER_TABLES.has(b) ? b : { ...b, header: b.header.map((c) => c.map(run)) }
      case "image":
        return b.caption === undefined ? b : { ...b, caption: fpt ? localizeFptCaption(language, b.caption) : localizeCaption(language, b.caption) }
      case "paragraph": {
        const [first, ...rest] = b.runs
        const labelled = localizeBoldLabel(b.runs, label)
        if (labelled) return { ...b, runs: labelled }
        const screens = !first?.bold && first ? /^Screens: /.exec(first.text) : null
        return screens ? { ...b, runs: [{ ...first, text: `${label("Screens")}: ${first.text.slice(screens[0].length)}` }, ...rest] } : b
      }
      case "bullet_list":
      case "numbered_list":
        return fpt ? { ...b, items: b.items.map((item) => localizeBoldLabel(item, label) ?? item) } : b
      default:
        return b
    }
  })
}

// ─── context tiêm từ assemble.service ────────────────────────────

export interface SectionRenderContext {
  /**
   * FLF-420: mã use case hiển thị liên tục (`useCaseDisplayIds`) — id Spine có lỗ sau khi xoá. Không đặt ⇒ in id (mã của file
   * khách / hồ sơ cũ không rõ loại).
   */
  useCaseIds?: ReadonlyMap<string, string>
  /** FLF-390: tài liệu có mục "Phân tán" (`slot:distribution`, mẫu IEEE) ⇒ sơ đồ triển khai in ở đó, không ở §4.1. */
  distributionSlot?: boolean
  /** Khung 29148 (`isIeee29148Layout`): ô chức năng in thêm câu yêu cầu (`functions[].statements`). Mẫu khác không đặt. */
  ieee29148?: boolean
  /** Preserve the fixed source outline; child slots own their data instead of the aggregate parent. */
  fixedTemplate?: boolean
  /**
   * Dựng lại một đoạn mà trong file gốc là **bảng** (FLF-366 + dự án có sẵn): danh sách in thành bảng để bản in ghép lại
   * đúng bảng gốc thay vì chèn gạch đầu dòng cạnh bảng cũ.
   */
  preferTable?: boolean
  representedSlots?: ReadonlySet<string>
  /**
   * Chữ heading của chính mục này trong mẫu bắt buộc (bỏ số gõ tay). Chỉ để quyết dữ liệu 29148 không có ô riêng (đặc điểm
   * người dùng, giới hạn) có chỗ in dưới heading này hay không; không đặt ⇒ không in các dữ liệu đó.
   */
  headingTitle?: string
  /** Số hiệu hiển thị của chính section này, đã tính lúc assemble (§6.3). */
  number: string
  status?: RenderedSectionStatus
  awaiting_reaccept?: boolean
  /**
   * Ô `png` cho diagram id — assemble thật tiêm tham chiếu `diagram-ref:<id>` (phân giải thành PNG thật hoặc
   * placeholder lúc trả về, xem `assemble.service.ts`); test có thể tiêm thẳng base64. `undefined` ⇒ bỏ ảnh.
   */
  diagramPng: (diagramId: string) => string | undefined
  /** Số hiệu của section khác (khoá logic → số hiển thị) — dùng khi cần trỏ chéo, cấm số cứng. */
  numberOf: (logicalSectionId: string) => string | undefined
  /** Ngôn ngữ nhãn cố định (`TemplateProfile.language` của tài liệu import); không có ⇒ tiếng Anh. */
  language?: string
  /**
   * Khung mục §3.x.y. `"fpt"` (chỉ tài liệu theo mẫu FPT — `assemble.service#buildSections`): Function trigger ·
   * Function description · Screen layout · Function details. Không đặt (mode 1 import theo layout file người dùng)
   * ⇒ khung cũ Trigger · Description · Normal/Abnormal Flow · Validations · Business Rules.
   */
  functionLayout?: "fpt"
  /**
   * FLF-252 — tài liệu nhập có bảng Non-Screen Functions: chức năng in ở bảng 3.1.4 (đúng các dòng bảng của file + chức
   * năng không màn thêm sau), theo cột của mẫu FPT. Không đặt ⇒ mọi chức năng không màn, cột cũ.
   */
  nonScreenFunctionIds?: ReadonlySet<string>
  /** FLF-361 — tiêu đề cột của bảng 3.1.4 trong file (đoạn đang dựng lại): bảng dựng lại giữ đúng cột của file. */
  nonScreenHeader?: readonly string[]
  /**
   * FLF-265 D11 — Spine GỐC khi `spine` truyền vào `renderSection` là bản xem đã dịch (`localized-spine.ts`). Logic dựa
   * chữ Anh hoặc so chuỗi giữa các field (lọc "Data processing", dò tên entity, tên actor trong tiêu đề sơ đồ luồng màn,
   * gộp câu / tên trùng, dòng tên màn trong wireframe) quyết trên bản gốc rồi in chữ dịch ở cùng vị trí — cùng dòng như
   * bản tiếng Anh. Không đặt ⇒ y như trước.
   */
  canonical?: Spine
}

/**
 * Phần tử cùng id trong `list` (bản gốc ⇔ bản xem đã dịch). Không có `list` (không dựng từ bản dịch) ⇒ chính phần tử đó,
 * không tra gì thêm — đường hôm nay giữ nguyên byte.
 */
const sameId = <T extends { id: string }>(list: readonly T[] | undefined, item: T): T =>
  list ? (list.find((x) => x.id === item.id) ?? item) : item

/** Giữ phần tử của `items` mà phần tử cùng chỉ số của `source` (chữ gốc, cùng độ dài) thoả `keep`. */
const keepWhere = (items: readonly string[], source: readonly string[], keep: (text: string) => boolean): string[] =>
  items.filter((item, i) => keep(source[i] ?? item))

// ─── heading/level của section ────────────────────────────────────

const headingAndLevel = (spine: Spine, sectionId: string): { heading: string; level: number } => {
  if (sectionId.startsWith("feature:")) {
    const feature = spine.features.find((f) => f.id === sectionId.slice("feature:".length))
    return { heading: feature?.name ?? sectionId, level: 2 }
  }
  if (sectionId.startsWith("function:")) {
    const fn = spine.functions.find((f) => f.id === sectionId.slice("function:".length))
    return { heading: fn?.name ?? sectionId, level: 3 }
  }
  const title = FIXED_TITLES.get(sectionId)
  const level = FIXED_LEVELS.get(sectionId)
  if (title === undefined || level === undefined) throw new Error(`section-renderer: unknown section id "${sectionId}"`)
  return { heading: title, level }
}

/** Tiêu đề của một section — dùng ở `assemble.service.ts` để dán nhãn cờ (`FlagRow.section`). */
export function sectionHeadingOf(spine: Spine, sectionId: string): string {
  return headingAndLevel(spine, sectionId).heading
}

// ─── ảnh diagram ─────────────────────────────────────────────────

const diagramImages = (
  spine: Spine,
  kind: DiagramKind,
  ownerId: string | undefined,
  ctx: SectionRenderContext,
  captionBase: string,
  /** Chú thích riêng từng hình (vd. tiêu đề sơ đồ theo actor); `null` ⇒ dùng `captionBase`. */
  captionOf: (d: Spine["diagrams"][number]) => string | null = () => null,
  /** Lọc thêm theo từng hình (vd. use case: hình §2.2.1 khác hình phân cấp actor §2.1). */
  include: (d: Spine["diagrams"][number]) => boolean = () => true
): ImageBlock[] => {
  // Hình vẽ lỗi vẫn giữ chỗ (marker `diagram-error:<id>`) để người đọc thấy thiếu hình ngay tại chỗ, số (i/n) không lệch
  const parts = spine.diagrams.filter((d) => d.kind === kind && (ownerId === undefined || d.owner_id === ownerId) && include(d))
  const notDrawn = assembleTextFor(fptLanguage(ctx)).diagramNotDrawn
  const out: ImageBlock[] = []
  parts.forEach((d, i) => {
    const caption = captionOf(d) ?? (parts.length > 1 ? `${captionBase} (${i + 1}/${parts.length})` : captionBase)
    if (d.render_status === "error") {
      out.push(image(diagramErrorMarker(d.id), `${caption} - ${notDrawn}`))
      return
    }
    const png = ctx.diagramPng(d.id)
    if (png) out.push(image(png, caption))
  })
  return out
}

/**
 * Chú thích mockup màn (FLF-410): màn có hình cho cả web và mobile ⇒ `<base> (Web)` / `<base> (Mobile)` thay `(1/2)`; một
 * hình ⇒ không hậu tố. Wireframe salt cũ / bảng function ⇒ chú thích mặc định.
 */
export const screenLayoutImages = (spine: Spine, screenId: string, ctx: SectionRenderContext, captionBase: string): ImageBlock[] => {
  const parts = spine.diagrams.filter((d) => d.kind === "screen_layout" && d.owner_id === screenId)
  return diagramImages(spine, "screen_layout", screenId, ctx, captionBase, (d) => {
    const platform = parts.length > 1 && d.format === "svg" ? screenSpecOf(d.source)?.platform : undefined
    return platform ? `${captionBase} (${platform === "mobile" ? "Mobile" : "Web"})` : null
  })
}

// ─── fixed:1 Product Overview ─────────────────────────────────────

/** FLF-509: mỗi mục tiêu in kèm KPI của nó trên cùng dòng ("<mục tiêu> (KPI: a; b)"); KPI mồ côi (mục tiêu đã đổi chữ) không in. */
export const goalLines = (project: Pick<Spine["project"], "goals" | "goal_kpis">): string[] =>
  project.goals.map((goal) => {
    const kpis = (project.goal_kpis ?? []).filter((k) => k.goal === goal).map((k) => k.statement.trim()).filter(Boolean)
    return kpis.length ? `${goal} (KPI: ${kpis.join("; ")})` : goal
  })

const productOverview = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  const represented = ctx.fixedTemplate ? ctx.representedSlots : undefined
  const project = { ...spine.project,
    vision: represented?.has("slot:vision") ? "" : spine.project.vision,
    goals: represented?.has("slot:goals") || represented?.has("slot:scope") ? [] : spine.project.goals,
    release_scope: represented?.has("slot:scope") ? { in: [], out: [] } : spine.project.release_scope
  }
  const blocks: Block[] = []
  if (project.vision) blocks.push(p(project.vision))
  if (project.goals.length > 0) blocks.push(heading("Goals", 2), bulletList(goalLines(project)))
  if (project.release_scope.in.length > 0 || project.release_scope.out.length > 0) {
    blocks.push(heading("Release 1.0 Scope", 2))
    if (project.release_scope.in.length > 0) blocks.push(heading("In Scope", 3), bulletList(project.release_scope.in))
    if (project.release_scope.out.length > 0) blocks.push(heading("Out of Scope", 3), bulletList(project.release_scope.out))
  }
  const highRules = represented?.has("slot:high_rules") || represented?.has("slot:business_rules") ? [] : spine.business_rules.filter((r) => r.tier === "high")
  if (highRules.length > 0) blocks.push(heading("High-Level Business Rules", 2), bulletList(highRules.map((r) => r.statement), pathsOf("business_rules", highRules)))
  const nonHuman = represented?.has("slot:context") ? [] : spine.actors.filter((a) => a.kind !== "human")
  if (nonHuman.length > 0) {
    const lang = fptLanguage(ctx)
    const say = sentencesFor(lang)
    blocks.push(heading("External Systems", 2), bulletList(nonHuman.map((a) => say.externalSystem(a.name, enumLabel(lang, "actor_kind", a.kind), a.description)), pathsOf("actors", nonHuman)))
  }
  if (!represented?.has("slot:context")) blocks.push(...diagramImages(spine, "context", undefined, ctx, "Context Diagram"))
  return blocks
}

// ─── §2 User Requirements ──────────────────────────────────────────

const USER_CHARACTERISTICS_HEADING = /user characteristics|đặc điểm (?:của )?(?:nhóm )?người dùng/i
const LIMITATIONS_HEADING = /limitations?|constraints?|giới hạn|ràng buộc/i

/** Heading của mục trong mẫu bắt buộc khớp `pattern` (so chữ NFC). */
const templateHeadingMatches = (ctx: SectionRenderContext, pattern: RegExp): boolean =>
  !!ctx.fixedTemplate && !!ctx.headingTitle && pattern.test(ctx.headingTitle.normalize("NFC"))

/**
 * 29148 `actors[].characteristics`: bảng riêng dưới mục `fixed:2.1` chỉ khi heading của mục trong mẫu là dạng "User
 * Characteristics / Đặc điểm người dùng". Mẫu FPT ("Actors") không thêm cột nào.
 */
const characteristicsBlocks = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  if (!templateHeadingMatches(ctx, USER_CHARACTERISTICS_HEADING)) return []
  const actors = spine.actors.filter((a) => a.kind === "human" && a.characteristics && Object.values(a.characteristics).some((v) => !!v))
  if (actors.length === 0) return []
  const text = slotTextFor(ctx.language)
  const value = (v: string | undefined): string => (v ? (text.characteristicValue[v] ?? v) : "")
  return [
    tableBlock(
      [text.characteristics.actor, text.characteristics.expertise, text.characteristics.tech, text.characteristics.frequency, text.characteristics.accessibility],
      actors.map((a) => [a.name, value(a.characteristics?.expertise), value(a.characteristics?.tech_proficiency), value(a.characteristics?.frequency), value(a.characteristics?.accessibility)]),
      pathsOf("actors", actors)
    )
  ]
}

/** 29148 `project.limitations`: in dưới mục `fixed:4.2.4` khi heading mẫu là giới hạn / ràng buộc chung. */
const limitationsBlocks = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  const items = (spine.project.limitations ?? []).filter((l) => l.trim())
  if (items.length === 0 || !templateHeadingMatches(ctx, LIMITATIONS_HEADING)) return []
  return [p(`${slotTextFor(ctx.language).limitations}:`), bulletList(items)]
}

const actorsTable = (spine: Spine, ctx: SectionRenderContext): Block[] => [
  ...(spine.actors.length === 0
    ? []
    : [
        tableBlock(
          ["ID", "Name", "Kind", "Description"],
          spine.actors.map((a) => [a.id, a.name, enumLabel(fptLanguage(ctx), "actor_kind", a.kind), a.description]),
          pathsOf("actors", spine.actors)
        )
      ]),
  // Hình phân cấp actor (generalization) nằm ngay dưới bảng actor; chú thích = `<title>` của SVG (đã theo ngôn ngữ tài liệu)
  ...diagramImages(spine, "usecase", undefined, ctx, "Actor Hierarchy", svgCaption, (d) => d.section === ACTOR_HIERARCHY_SECTION),
  ...characteristicsBlocks(spine, ctx)
]

/** Chú thích hình SVG lấy từ `<title>` do renderer ghi: tên feature (use case) hoặc "Actor Hierarchy". */
/**
 * Tên hình đầy đủ từ `<title>` của SVG (đã theo ngôn ngữ tài liệu, kèm `(i/n)` / tên chủ thể): tiêu đề ngắn của hình vẽ đổi về tên
 * loại sơ đồ đầy đủ như Report 3 (`Use Cases - Admin` ⇒ `Use Case Diagram - Admin`, `Screens flow` ⇒ `Screen Flow Diagram`).
 */
const SVG_TITLE_TO_FIGURE: readonly (readonly [RegExp, string])[] = [
  [/^Use Cases - /, "Use Case Diagram - "],
  [/^Screens flow/, "Screen Flow Diagram"],
  [/^Luồng màn hình/, "Sơ đồ luồng màn hình"]
]
const svgCaption = (d: Spine["diagrams"][number]): string | null => {
  const title = d.format === "svg" ? svgTitleOf(d.source) : null
  return title ? SVG_TITLE_TO_FIGURE.reduce((t, [re, full]) => t.replace(re, full), title) : null
}

const useCaseDiagram = (spine: Spine, ctx: SectionRenderContext): Block[] =>
  diagramImages(spine, "usecase", undefined, ctx, "Use Case Diagram", svgCaption, (d) => d.section !== ACTOR_HIERARCHY_SECTION)

const useCaseTable = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  if (spine.use_cases.length === 0) return []
  // Id không phân giải được thì in id: bảng không ném lỗi khi Spine có id chết, đó là việc của
  // cờ đỏ `dead_reference`.
  const nameOf = (list: readonly { id: string; name: string }[]) => (id: string) => list.find((x) => x.id === id)?.name ?? id
  const actorName = nameOf(spine.actors)
  const useCaseName = nameOf(spine.use_cases)
  // Bốn cột đầu lấy nguyên văn mẫu FPT §2.2.2; Includes/Extends là phần mở rộng.
  return [
    tableBlock(
      ["ID", "Use Case", "Actors", "Use Case Description", "Includes", "Extends"],
      spine.use_cases.map((uc) => [
        displayUseCaseId(ctx.useCaseIds, uc.id),
        uc.name,
        uc.actor_ids.map(actorName).join(", "),
        uc.description,
        uc.includes.map(useCaseName).join(", "),
        uc.extends.map(useCaseName).join(", ")
      ]),
      pathsOf("use_cases", spine.use_cases)
    )
  ]
}

// ─── §3.1 System Functional Overview (section cố định) ────────────

// Chỉ còn sơ đồ luồng màn — bảng Screen | Type | Flows To đã bỏ khỏi cả bản draft lẫn baseline
/** Chú giải dưới mỗi hình luồng màn — ký pháp của hình mẫu §3.1.1 template SRS FPT (nền xanh thay ô vàng của template). */
const SCREEN_FLOW_DESCRIPTION = {
  en: "Rectangles are screens, ovals are pop-ups and a framed box lists the tabs of a screen; arrows show navigation. Blue screens are used by every kind of user.",
  vi: "Hình chữ nhật là màn hình, hình ô-van là pop-up, khung chứa liệt kê các tab của một màn hình; mũi tên là điều hướng. Màn hình nền xanh dùng chung cho mọi loại người dùng."
} as const

/** Mỗi hình luồng màn (thường một hình cho cả hệ thống) kèm chú thích (`<title>` của SVG) và đoạn chú giải bên dưới. */
const screensFlow = (spine: Spine, ctx: SectionRenderContext): Block[] =>
  diagramImages(spine, "screen_flow", undefined, ctx, "Screen Flow Diagram", svgCaption).flatMap((image): Block[] => [
    image,
    p(SCREEN_FLOW_DESCRIPTION[isVietnamese(ctx.language) ? "vi" : "en"])
  ])

const screenDescriptions = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  if (spine.screens.length === 0) return []
  return [
    tableBlock(
      ["Feature", "Screen", "Description"],
      spine.screens.map((s) => {
        const feature = spine.features.find((f) => f.id === s.feature_id)
        const number = ctx.numberOf(`feature:${s.feature_id}`)
        const featureLabel = feature ? sentencesFor(fptLanguage(ctx)).featureLabel(number, feature.name) : s.feature_id
        return [featureLabel, s.name, s.description]
      }),
      pathsOf("screens", spine.screens)
    )
  ]
}

/**
 * T15 review T9: ma trận màn × vai trò — cột = mỗi role, hàng = mỗi screen, ô = action của
 * (screen, role) gộp lại ("—" khi không có quyền nào). Trước đây mỗi permission một dòng
 * (Screen | Role | Action) — không phải "ma trận" như Phases §6.3 yêu cầu.
 */
const screenAuthorization = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  // Có vai trò mà chưa phân quyền màn nào (2026-09-24: CR thêm vai trò trước) ⇒ vẫn hiện danh sách vai trò, không để
  // mục trống như chưa làm gì — ma trận toàn "—" thì đọc thành "không ai được vào màn nào", sai nghĩa
  if (spine.permissions.length === 0) {
    if (spine.roles.length === 0) return []
    const actorName = (id: string | null) => spine.actors.find((a) => a.id === id)?.name ?? "-"
    return [tableBlock(["Role", "Actor"], spine.roles.map((r) => [r.name, actorName(r.actor_id)]), pathsOf("roles", spine.roles))]
  }
  const actionsOf = (screenId: string, roleId: string): string =>
    spine.permissions
      .filter((p) => p.screen_id === screenId && p.role_id === roleId)
      .map((p) => enumLabel(fptLanguage(ctx), "permission_action", p.action))
      .join(", ") || "-"
  const matrix = tableBlock(
    [fptLabelFor(fptLanguage(ctx), "Screen"), ...spine.roles.map((r) => r.name)],
    spine.screens.map((s) => [s.name, ...spine.roles.map((r) => actionsOf(s.id, r.id))]),
    pathsOf("screens", spine.screens)
  )
  SPINE_HEADER_TABLES.add(matrix)
  return [matrix]
}

/** FLF-411: tính năng / chức năng khung của mẫu (`<<Feature Name 1>>`, `<<Function Name 1>>`) — không in thành dữ liệu. */
const isTemplateSlotName = (name: string | null | undefined): boolean => isPlaceholderText(name)

/** Cột của bảng 3.1.4 khi không biết cột của file (project nhập trước FLF-366): như mẫu FPT, như trước. */
const FPT_NON_SCREEN_HEADER = ["#", "Feature", "System Function", "Description"]

const nonScreenFunctions = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  const listed = ctx.nonScreenFunctionIds
  if (listed) {
    // FLF-252: tài liệu nhập — đúng các dòng bảng 3.1.4 của file. FLF-361: cột theo tiêu đề cột của bảng trong file
    // (FAP: Name · Trigger · Description — trước đây luôn in cột mẫu FPT nên mất cột Trigger khi bảng dựng lại)
    // FLF-411: chức năng khung của mẫu (`<<Function Name 1>>`, tạo từ heading chỗ điền) không phải dữ liệu — FLF-413 lấp khung
    const fns = spine.functions.filter((f) => listed.has(f.id) && !isTemplateSlotName(f.name))
    if (fns.length === 0) return []
    const featureName = (id: string) => {
      const name = spine.features.find((f) => f.id === id)?.name ?? id
      return isTemplateSlotName(name) ? "" : name
    }
    const header = ctx.nonScreenHeader?.length ? [...ctx.nonScreenHeader] : FPT_NON_SCREEN_HEADER
    const fields = matchTableHeader(header, "fixed:3.1.4").columns.map((c) => c.field_path?.replace(/^functions\[\]\./, "") ?? null)
    const cell = (f: Spine["functions"][number], i: number, field: string | null, title: string): string => {
      switch (field) {
        case "id":
          return f.id
        case "name":
          return f.name
        case "feature_id":
          return featureName(f.feature_id)
        case "trigger":
          return triggerText(f.trigger)
        case "description":
          return f.description
        case "priority":
          return f.priority ?? ""
        default:
          return /^(#|no\.?|stt|tt)$/i.test(title.trim()) ? String(i + 1) : ""
      }
    }
    return [tableBlock(header, fns.map((f, i) => header.map((title, c) => cell(f, i, fields[c] ?? null, title))), pathsOf("functions", fns))]
  }
  const fns = spine.functions.filter((f) => f.screen_id === null && !isTemplateSlotName(f.name))
  if (fns.length === 0) return []
  return [tableBlock(["Name", "Trigger", "Description"], fns.map((f) => [f.name, triggerText(f.trigger), f.description]), pathsOf("functions", fns))]
}

/** Đoạn mô tả dưới hình state machine của một entity: điểm bắt đầu, điểm kết thúc, số trạng thái / chuyển trạng thái. */
const stateMachineDescription = (entity: Spine["entities"][number], vi: boolean): string => {
  const states = entity.states ?? []
  const quote = (names: string[]): string => names.map((n) => `"${n}"`).join(", ")
  const initial = states.filter((x) => x.initial).map((x) => x.name)
  const finals = states.filter((x) => x.final).map((x) => x.name)
  const counts = { states: states.length, transitions: (entity.transitions ?? []).length }
  return vi
    ? `Vòng đời của "${entity.name}" bắt đầu ở trạng thái ${quote(initial)}${finals.length > 0 ? ` và kết thúc ở ${quote(finals)}` : ""}; gồm ${counts.states} trạng thái và ${counts.transitions} chuyển trạng thái, mỗi chuyển ghi theo dạng sự kiện [điều kiện] / hành động.`
    : `The lifecycle of "${entity.name}" starts in ${quote(initial)}${finals.length > 0 ? ` and ends in ${quote(finals)}` : ""}; it has ${counts.states} states and ${counts.transitions} transitions, each written as event [guard] / action.`
}

const erd = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  const blocks: Block[] = diagramImages(spine, "erd", undefined, ctx, "Entity Relationship Diagram", svgCaption)
  if (spine.entities.length > 0) {
    const entityName = (id: string) => spine.entities.find((e) => e.id === id)?.name ?? id
    const lang = fptLanguage(ctx)
    // Động từ do người viết đặt là nội dung Spine — chỉ động từ mặc định (`has`) được dịch
    const verbOf = (e: Spine["entities"][number], id: string) => {
      const verb = relationVerb(e, id)
      return verb === DEFAULT_RELATION_VERB ? fptLabelFor(lang, verb) : verb
    }
    const relations = (e: Spine["entities"][number]) =>
      e.relations.map((id) => sentencesFor(lang).relation(verbOf(e, id), entityName(id), e.relation_optional?.includes(id) ?? false)).join(", ")
    blocks.push(tableBlock(["Entity", "Description", "Relations"], spine.entities.map((e) => [e.name, e.description, relations(e)]), pathsOf("entities", spine.entities)))
  }
  // Vòng đời (state machine) của entity có trạng thái: mỗi entity một hình kèm mô tả, sau bảng entity
  for (const e of [...spine.entities].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const images = diagramImages(spine, "state_machine", e.id, ctx, "State Machine Diagram", svgCaption)
    if (images.length > 0) blocks.push(...images, p(stateMachineDescription(e, isVietnamese(ctx.language))))
  }
  return blocks
}

// ─── feature / function (§3.x, §3.x.y) ────────────────────────────

/** §3.x: mẫu FPT chỉ có tiêu đề (nội dung nằm ở các §3.x.y) và class diagram của feature; mode 1 giữ dòng liệt kê màn như cũ. */
const featureOverview = (spine: Spine, featureId: string, ctx: SectionRenderContext): Block[] => {
  // Class diagram (domain) của feature đứng đầu mục §3.x — IEEE 830 A.3 tổ chức theo đối tượng
  const classDiagrams: Block[] = diagramImages(spine, "class", featureId, ctx, "Class Diagram", svgCaption)
  // FLF-390: sơ đồ activity của use case thuộc tính năng (phần chức năng) — chỉ có khi đã có dữ liệu luồng
  const activities = useCaseActivities(spine, `feature:${featureId}`, ctx)
  // FLF-480 (P09 #3): mẫu cố định in đoạn nguyên văn của file, bản Xem không thêm dòng liệt kê màn mà file không có
  if (ctx.functionLayout === "fpt" || ctx.fixedTemplate) return [...classDiagrams, ...activities]
  const screens = spine.screens.filter((s) => s.feature_id === featureId)
  return [...classDiagrams, ...(screens.length === 0 ? [] : [p(`Screens: ${screens.map((s) => s.name).join(", ")}`)]), ...activities]
}

/** Mục con trống của §3.x.y mẫu FPT: giữ đủ khung mục như template, không bịa nội dung. */
const NA = "N/A"

/**
 * Bỏ rỗng + gộp trùng, giữ lần đầu. `source` (FLF-265) = chữ gốc cùng chỉ số: gộp theo chữ gốc, in phần tử của `items` —
 * hai câu Anh khác nhau mà dịch ra trùng nhau vẫn là hai dòng như bản tiếng Anh. Không truyền ⇒ gộp trên chính `items`.
 */
const unique = (items: readonly string[], source: readonly string[] = items): string[] => {
  const seen = new Set<string>()
  return items.filter((item, i) => {
    const key = source[i] ?? item
    if (key.trim().length === 0 || seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/**
 * Đường vào màn của function theo Screens Flow: BFS theo `flow_to` từ màn vào (không pop-up, không có cạnh tới;
 * không có thì màn `queue_order` thấp nhất) — `Login > Project Dashboard > Project Workspace`. Không tới được ⇒ tên màn.
 */
const navigationPath = (spine: Spine, screenId: string, na = NA): string => {
  const byId = new Map(spine.screens.map((s) => [s.id, s]))
  const target = byId.get(screenId)
  if (!target) return na
  const targeted = new Set(spine.screens.flatMap((s) => s.flow_to.map((e) => e.to).filter((t) => t !== s.id)))
  const byOrder = [...spine.screens].sort((a, b) => (a.queue_order ?? Number.MAX_SAFE_INTEGER) - (b.queue_order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id))
  const entries = byOrder.filter((s) => !s.is_popup && !targeted.has(s.id))
  const starts = entries.length > 0 ? entries : byOrder.slice(0, 1)
  const previous = new Map<string, string | null>(starts.map((s) => [s.id, null]))
  const queue = starts.map((s) => s.id)
  for (let i = 0; i < queue.length && !previous.has(screenId); i++) {
    for (const { to: next } of byId.get(queue[i])?.flow_to ?? []) {
      if (previous.has(next) || !byId.has(next)) continue
      previous.set(next, queue[i])
      queue.push(next)
    }
  }
  if (!previous.has(screenId)) return target.name
  const path: string[] = []
  for (let id: string | null = screenId; id !== null; id = previous.get(id) ?? null) path.unshift(byId.get(id)!.name)
  return path.join(" > ")
}

/**
 * Actor tương tác trực tiếp: actor người (`kind: human`) của các use case chứa function. Không use case nào nối tới
 * function ⇒ actor người của các vai trò có quyền trên màn. Actor system/time (cổng thanh toán, LLM, lịch) không tính.
 * `canonical` (FLF-265): gộp tên trùng theo tên gốc, in tên của `spine` (bản xem đã dịch).
 */
const directActors = (spine: Spine, fn: Spine["functions"][number], na = NA, canonical: Spine = spine): string => {
  const humanIn = (s: Spine) => (id: string | null) => s.actors.find((a) => a.id === id && a.kind === "human")?.name ?? ""
  const names = (actorIds: (string | null)[]) => unique(actorIds.map(humanIn(spine)), actorIds.map(humanIn(canonical)))
  const fromUseCases = names(spine.use_cases.filter((uc) => uc.function_ids.includes(fn.id)).flatMap((uc) => uc.actor_ids))
  if (fromUseCases.length > 0) return fromUseCases.join(", ")
  const fromRoles = names(
    spine.permissions
      .filter((perm) => fn.screen_id !== null && perm.screen_id === fn.screen_id)
      .map((perm) => spine.roles.find((r) => r.id === perm.role_id)?.actor_id ?? null)
  )
  return fromRoles.length > 0 ? fromRoles.join(", ") : na
}

/**
 * Entity được nhắc tên trong nội dung function (không có liên kết function ↔ entity trong Spine). `canonical` (FLF-265):
 * dò tên entity GỐC trong chữ GỐC của function — bản dịch không còn chữ Anh để khớp — rồi in tên đã dịch cùng id.
 */
const dataOf = (spine: Spine, fn: Spine["functions"][number], na = NA, canonical?: Spine): string => {
  const source = sameId(canonical?.functions, fn)
  const text = [source.name, source.trigger, source.description, ...source.normal, ...source.abnormal, ...source.validations.map((v) => v.statement)].join(" ").toLowerCase()
  const escape = (name: string) => name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const named = (canonical ?? spine).entities
    .filter((e) => e.name.trim() && new RegExp(`\\b${escape(e.name)}s?\\b`).test(text))
    .map((e) => sameId(canonical ? spine.entities : undefined, e).name)
  return named.length > 0 ? named.join(", ") : na
}

/** Câu "Business rules" của function: validation nghiệp vụ + business rule đã liên kết (id chết ⇒ rỗng, `unique` bỏ). */
const ruleStatements = (spine: Spine, fn: Spine["functions"][number]): string[] => [
  ...fn.validations.filter((v) => v.kind === "business").map((v) => v.statement),
  ...fn.business_rule_ids.map((id) => spine.business_rules.find((r) => r.id === id)?.statement ?? "")
]

/** Bước hệ thống tự làm trong luồng chính — mục "Data processing" (lọc trên chữ Anh của Spine). */
const SYSTEM_STEP = /^(the )?system\b/i

/**
 * Nhóm mục con dạng danh sách gạch đầu dòng `• Nhãn: giá trị`. Mục nhiều dòng (các bước, nhiều validation) ⇒
 * `• Nhãn:` rồi danh sách đánh số ngay dưới; rỗng ⇒ `N/A`.
 */
type SubItem = { label: string; value: string } | { label: string; steps: string[] }

const subItems = (items: SubItem[], na = NA): Block[] => {
  const out: Block[] = []
  let bullets: InlineRun[][] = []
  const flush = () => {
    if (bullets.length > 0) out.push({ type: "bullet_list", items: bullets })
    bullets = []
  }
  for (const item of items) {
    const label: InlineRun = { text: `${item.label}: `, bold: true }
    if ("value" in item) {
      bullets.push([label, { text: item.value.trim() || na }])
    } else if (item.steps.length === 0) {
      bullets.push([label, { text: na }])
    } else if (item.steps.length === 1) {
      bullets.push([label, { text: item.steps[0] }])
    } else {
      bullets.push([label])
      flush()
      out.push(numberedList(item.steps))
    }
  }
  flush()
  return out
}

/**
 * §3.x.y theo template FPT: Function trigger (Navigation path, Timing frequency) · Function description
 * (Actors / Roles, Purpose, Interface, Data processing) · Screen layout · Function details (Data, Validation,
 * Business rules, Normal case, Abnormal case). Mọi mục dựng từ dữ liệu có sẵn; thiếu ⇒ `N/A`.
 */
const fptFunctionDetail = (spine: Spine, functionId: string, ctx: SectionRenderContext): Block[] => {
  const fn = spine.functions.find((f) => f.id === functionId)
  if (!fn) return []
  const screen = fn.screen_id ? spine.screens.find((s) => s.id === fn.screen_id) : undefined
  const lang = fptLanguage(ctx)
  const na = fptLabelFor(lang, NA)
  // FLF-265 D11: `spine` có thể là bản xem đã dịch — chọn dòng trên bản gốc (`ctx.canonical`), in chữ dịch cùng vị trí
  const { canonical } = ctx
  const source = sameId(canonical?.functions, fn)

  const rules = unique(ruleStatements(spine, fn), ruleStatements(canonical ?? spine, source))
  const layout =
    screen && screen.primary_function_id === fn.id
      ? screenLayoutImages(spine, screen.id, ctx, sentencesFor(lang).screenLayoutCaption(screen.name))
      : []

  // Nhãn heading / mục con giữ tiếng Anh ở đây — `localizeBlocks` dịch sau (bảng `VI_FPT_LABELS`)
  return [
    heading("Function trigger", 4),
    ...subItems([
      { label: "Navigation path", value: screen ? navigationPath(spine, screen.id, na) : na },
      { label: "Timing frequency", value: triggerText(fn.trigger) }
    ], na),
    heading("Function description", 4),
    ...subItems([
      { label: "Actors / Roles", value: directActors(spine, fn, na, canonical) },
      { label: "Purpose", value: fn.description },
      { label: "Interface", value: (screen && describeInterface(spine, screen, lang, sameId(canonical?.screens, screen).name)) || na },
      { label: "Data processing", steps: keepWhere(fn.normal, source.normal, (step) => SYSTEM_STEP.test(step.trim())) }
    ], na),
    heading("Screen layout", 4),
    ...(layout.length > 0 ? layout : [p(na)]),
    heading("Function details", 4),
    ...subItems([
      { label: "Data", value: dataOf(spine, fn, na, canonical) },
      { label: "Validation", steps: fn.validations.filter((v) => v.kind !== "business").map((v) => v.statement) },
      { label: "Business rules", steps: rules },
      { label: "Normal case", steps: fn.normal },
      { label: "Abnormal case", steps: fn.abnormal }
    ], na)
  ]
}

/** Khung cũ — tài liệu mode 1 (import) giữ nguyên format như trước FLF-214. */
const legacyFunctionDetail = (spine: Spine, functionId: string, ctx: SectionRenderContext): Block[] => {
  const fn = spine.functions.find((f) => f.id === functionId)
  if (!fn) return []
  const blocks: Block[] = []
  if (fn.trigger) blocks.push(labeled("Trigger", triggerText(fn.trigger)))
  if (fn.description) blocks.push(labeled("Description", fn.description))
  if (fn.normal.length > 0) blocks.push(heading("Normal Flow", 4), numberedList(fn.normal))
  if (fn.abnormal.length > 0) blocks.push(heading("Abnormal Flow", 4), numberedList(fn.abnormal))
  if (fn.validations.length > 0) blocks.push(heading("Validations", 4), bulletList(fn.validations.map((v) => `[${v.kind}] ${v.statement}`)))
  const rules = fn.business_rule_ids
    .map((id) => spine.business_rules.find((r) => r.id === id))
    .filter((r): r is Spine["business_rules"][number] => r !== undefined)
  if (rules.length > 0) blocks.push(heading("Business Rules", 4), bulletList(rules.map((r) => r.statement)))

  const owningScreen = fn.screen_id ? spine.screens.find((s) => s.id === fn.screen_id) : undefined
  if (owningScreen && owningScreen.primary_function_id === fn.id) {
    blocks.push(...screenLayoutImages(spine, owningScreen.id, ctx, sentencesFor(ctx.language).screenLayoutCaption(owningScreen.name)))
  }
  return blocks
}

/** Đoạn mô tả dưới sơ đồ tuần tự: số message, số nhánh lỗi, các bên tham gia (không nhắc lại từng message). */
const sequenceDescription = (spine: Spine, fn: Spine["functions"][number], vi: boolean): string => {
  const list = fn.interactions ?? []
  const ends = [...new Set(list.flatMap((i) => [i.from, i.to]))].filter((id) => id !== SYSTEM_LIFELINE)
  const names = ends.map((id) => spine.actors.find((a) => a.id === id)?.name ?? id)
  const branches = list.filter((i) => i.flow === "abnormal").length
  const parties = names.length > 0 ? names.join(", ") : "-"
  return vi
    ? `Sơ đồ mô tả ${list.length} message giữa ${parties} và hệ thống trong chức năng "${fn.name}"; mũi tên đặc là yêu cầu đồng bộ, mũi tên hở là tín hiệu bất đồng bộ, nét đứt là phản hồi${branches > 0 ? `; ${branches} message thuộc nhánh lỗi nằm trong khung alt với điều kiện ở dấu ngoặc vuông` : ""}.`
    : `The diagram shows ${list.length} messages between ${parties} and the system in "${fn.name}"; a solid arrow is a synchronous request, an open arrow an asynchronous signal and a dashed arrow a response${branches > 0 ? `; ${branches} messages of the error branches sit in an alt frame with the condition in square brackets` : ""}.`
}

/** FLF-418: đoạn mô tả dưới sơ đồ tuần tự mức thành phần — số message, nhánh lỗi, màn / bộ điều khiển / entity tham gia. */
const componentSequenceDescription = (spine: Spine, fn: Spine["functions"][number], vi: boolean): string => {
  const list = fn.component_interactions ?? []
  const ends = new Set(list.flatMap((i) => [i.from, i.to]))
  const actors = spine.actors.filter((a) => ends.has(a.id)).map((a) => a.name)
  const screen = spine.screens.find((s) => ends.has(s.id))?.name
  const entities = spine.entities.filter((e) => ends.has(e.id)).map((e) => e.name)
  const branches = list.filter((i) => i.flow === "abnormal").length
  const join = (names: string[]) => (names.length > 0 ? names.join(", ") : "-")
  return vi
    ? `Sơ đồ mô tả ${list.length} message giữa ${join(actors)}${screen ? `, màn "${screen}"` : ""}, bộ điều khiển và ${entities.length > 0 ? `entity ${join(entities)}` : "các thành phần dữ liệu"} trong chức năng "${fn.name}"; mũi tên đặc là yêu cầu đồng bộ, mũi tên hở là tín hiệu bất đồng bộ, nét đứt là phản hồi${branches > 0 ? `; ${branches} message thuộc nhánh lỗi nằm trong khung alt với điều kiện ở dấu ngoặc vuông` : ""}.`
    : `The diagram shows ${list.length} messages between ${join(actors)}${screen ? `, the "${screen}" screen` : ""}, the controller and ${entities.length > 0 ? `the ${join(entities)} entities` : "the data components"} in "${fn.name}"; a solid arrow is a synchronous request, an open arrow an asynchronous signal and a dashed arrow a response${branches > 0 ? `; ${branches} messages of the error branches sit in an alt frame with the condition in square brackets` : ""}.`
}

/** Sơ đồ tuần tự của function (nếu đã vẽ), kèm đoạn mô tả; chú thích theo ngôn ngữ tài liệu và theo mức của hình đã vẽ (FLF-418). */
const sequenceBlocks = (spine: Spine, functionId: string, ctx: SectionRenderContext): Block[] => {
  const fn = spine.functions.find((f) => f.id === functionId)
  if (!fn) return []
  const labels = diagramLabelsFor(ctx.language)
  const drawn = spine.diagrams.find((d) => d.kind === "sequence" && d.owner_id === functionId)
  const component = drawn !== undefined && isComponentSequenceSource(drawn.source)
  const vi = isVietnamese(ctx.language)
  const images = diagramImages(spine, "sequence", functionId, ctx, component ? labels.componentSequenceTitle(fn.name) : labels.sequenceTitle(fn.name))
  return images.length === 0 ? [] : [...images, p(component ? componentSequenceDescription(spine, fn, vi) : sequenceDescription(spine, fn, vi))]
}

/** FLF-390: đoạn mô tả dưới sơ đồ activity — số bước, số điểm rẽ nhánh / song song, các làn (không nhắc lại từng bước). */
const activityDescription = (spine: Spine, uc: Spine["use_cases"][number], vi: boolean): string => {
  const nodes = uc.activity_nodes ?? []
  const actions = nodes.filter((n) => n.kind === "action").length
  const decisions = nodes.filter((n) => n.kind === "decision").length
  const forks = nodes.filter((n) => n.kind === "fork").length
  const laneIds = [...new Set(nodes.flatMap((n) => (typeof n.lane === "string" ? [n.lane] : [])))]
  const lanes = laneIds.map((id) => (id === SYSTEM_LIFELINE ? (vi ? "hệ thống" : "the system") : (spine.actors.find((a) => a.id === id)?.name ?? id)))
  return vi
    ? `Sơ đồ mô tả luồng xử lý của use case "${uc.name}" gồm ${actions} bước${decisions > 0 ? `, ${decisions} điểm rẽ nhánh (điều kiện ghi trong ngoặc vuông)` : ""}${forks > 0 ? `, ${forks} điểm chạy song song` : ""}${lanes.length > 0 ? `; mỗi làn là phần việc của ${lanes.join(", ")}` : ""}.`
    : `The diagram shows the processing flow of the use case "${uc.name}" in ${actions} actions${decisions > 0 ? `, ${decisions} decisions (conditions in square brackets)` : ""}${forks > 0 ? `, ${forks} parallel splits` : ""}${lanes.length > 0 ? `; each lane is the work of ${lanes.join(", ")}` : ""}.`
}

/** Sơ đồ activity của use case (nếu đã vẽ), kèm đoạn mô tả; chú thích theo ngôn ngữ tài liệu. */
const activityBlocks = (spine: Spine, useCaseId: string, ctx: SectionRenderContext): Block[] => {
  const uc = spine.use_cases.find((u) => u.id === useCaseId)
  if (!uc) return []
  const labels = diagramLabelsFor(ctx.language)
  const images = diagramImages(spine, "activity", useCaseId, ctx, labels.activityTitle(uc.name))
  return images.length === 0 ? [] : [...images, p(activityDescription(spine, uc, isVietnamese(ctx.language)))]
}

/**
 * FLF-390: sơ đồ activity của các use case thuộc mục `sectionId` — phần chức năng (`feature:<id>`, tính năng chứa use case)
 * hoặc mục đặc tả use case khi use case chưa thuộc tính năng nào. Theo id use case.
 */
const useCaseActivities = (spine: Spine, sectionId: string, ctx: SectionRenderContext): Block[] =>
  [...spine.use_cases]
    .filter((u) => (u.activity_nodes ?? []).length > 0 && activitySectionOf(u, spine) === sectionId)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .flatMap((u) => activityBlocks(spine, u.id, ctx))

/**
 * FLF-390: hình FlintFlow (kèm mô tả) của sơ đồ gắn một phần tử — thay ảnh gốc đã lệch dữ liệu trong mục nguyên văn.
 * `sequence`: chủ là function; `activity`: chủ là use case.
 */
export const functionDiagramBlocks = (spine: Spine, ownerId: string, kind: "sequence" | "activity", ctx: SectionRenderContext): Block[] =>
  kind === "sequence" ? sequenceBlocks(spine, ownerId, ctx) : activityBlocks(spine, ownerId, ctx)

/**
 * QLHS 11/11 (bug #16): hình FlintFlow vẽ lại thay một ảnh sơ đồ gốc — in đúng chỗ ảnh cũ (CR giữ chỗ đặt hình thay vì
 * xoá ảnh), không chạy về mục mặc định của loại sơ đồ.
 */
export const generatedDiagramBlocks = (
  spine: Spine,
  kind: OriginalDiagramKind,
  ownerId: string | null | undefined,
  ctx: SectionRenderContext,
  /** FLF-511: chỉ in hình thoả bộ lọc (theo id / chủ chỗ hình gốc); có ⇒ thay luật mặc định (loại hình phân cấp khỏi use case). */
  filter?: (d: Spine["diagrams"][number]) => boolean
): Block[] => {
  if (kind === "sequence" || kind === "activity") return ownerId ? functionDiagramBlocks(spine, ownerId, kind, ctx) : []
  if (kind === "deployment") return deploymentBlocks(spine, ctx)
  const labels = diagramLabelsFor(ctx.language)
  const caption = kind === "context" ? "Context Diagram" : kind === "usecase" ? "Use Case Diagram" : kind === "screen_flow" ? labelFor(ctx.language, "Screen Flow Diagram") : labels.erdTitle
  return diagramImages(spine, kind, undefined, ctx, caption, svgCaption, filter ?? ((d) => kind !== "usecase" || d.section !== ACTOR_HIERARCHY_SECTION))
}

/**
 * FLF-390: sơ đồ triển khai của hệ thống (nếu đã vẽ), kèm đoạn mô tả — mẫu IEEE in dưới "Phân tán" (`slot:distribution`),
 * mẫu FPT (chỉ khi người dùng yêu cầu) dưới danh sách giao tiếp ngoài §4.1.
 */
const deploymentBlocks = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  const labels = diagramLabelsFor(ctx.language)
  const images = diagramImages(spine, "deployment", undefined, ctx, labels.deploymentTitle)
  if (images.length === 0) return []
  const nodes = spine.deployment_nodes ?? []
  const devices = nodes.filter((n) => n.kind === "device").length
  const envs = nodes.filter((n) => n.kind === "execution_environment").length
  const links = (spine.deployment_links ?? []).length
  const vi = isVietnamese(ctx.language)
  return [
    ...images,
    p(
      vi
        ? `Sơ đồ mô tả cách phần mềm được triển khai lên ${nodes.length} nút (${devices} thiết bị, ${envs} môi trường thực thi) và ${links} đường truyền thông giữa chúng; khối hộp là nút, nút con lồng trong nút chứa nó, nhãn trên đường là giao thức.`
        : `The diagram shows how the software is deployed on ${nodes.length} nodes (${devices} devices, ${envs} execution environments) and the ${links} communication paths between them; a box is a node, a nested box runs inside its container and the label on a line is the protocol.`
    )
  ]
}

const functionDetail = (spine: Spine, functionId: string, ctx: SectionRenderContext): Block[] => [
  ...(ctx.functionLayout === "fpt" ? fptFunctionDetail(spine, functionId, ctx) : legacyFunctionDetail(spine, functionId, ctx)),
  ...sequenceBlocks(spine, functionId, ctx)
]

// ─── §4 Non-Functional Requirements ────────────────────────────────

const nfrStatement = (n: Nfr, language?: string): string =>
  n.metric && n.threshold ? sentencesFor(language).nfrStatement(n.statement, n.metric, n.threshold) : n.statement

/** NFR in vào mục §4 `sectionId` (mọi nhóm của mục, vd reliability + availability ở 4.2.2). */
const nfrsOfSection = (spine: Spine, sectionId: string, ctx?: SectionRenderContext): Nfr[] => {
  const categories = nfrCategoriesOf(sectionId)
  // Mẫu bắt buộc có heading Bảo mật (`slot:security`): NFR bảo mật in ở đó, không in trùng ở mục §4 gộp
  const securityElsewhere = !!ctx?.fixedTemplate && !!ctx.representedSlots?.has("slot:security")
  return spine.nfrs.filter((n) => categories.includes(n.category) && !(securityElsewhere && n.category === "security"))
}

const nfrList = (spine: Spine, sectionId: string, ctx: SectionRenderContext): Block[] => {
  const items = nfrsOfSection(spine, sectionId, ctx)
  return items.length === 0 ? [] : [bulletList(items.map((n) => nfrStatement(n, fptLanguage(ctx))), pathsOf("nfrs", items))]
}

/**
 * Bảng NFR §4.2.x. Bug #1 (FLF-447 test): bảng dựng lại cho mẫu cố định / đoạn mà file gốc là bảng (`preferTable`) mang thêm
 * cột ID ⇒ cột "Mã" của bảng file nhận đúng mã khi ghép cột (`file-table.ts`, `projectTableColumns`); bảng mặc định của mẫu
 * FPT / mode 2 giữ 4 cột như cũ. Mức ưu tiên dịch theo ngôn ngữ tài liệu ở mọi layout (trước đây chỉ mẫu FPT ⇒ in "must").
 */
const nfrTable = (spine: Spine, sectionId: string, ctx: SectionRenderContext): Block[] => {
  const items = nfrsOfSection(spine, sectionId, ctx)
  if (items.length === 0) return []
  const withId = ctx.functionLayout !== "fpt" && (!!ctx.fixedTemplate || !!ctx.preferTable)
  const priorityCell = (n: Nfr) => (n.priority ? enumLabel(ctx.language, "priority", n.priority) : "")
  return [
    tableBlock(
      [...(withId ? ["ID"] : []), "Statement", "Metric", "Threshold", "Priority"],
      items.map((n) => [...(withId ? [n.id] : []), n.statement, n.metric ?? "", n.threshold ?? "", priorityCell(n)]),
      pathsOf("nfrs", items)
    )
  ]
}

// ─── §5 Requirement Appendix ────────────────────────────────────────

const businessRulesDetail = (spine: Spine, ctx?: SectionRenderContext): Block[] => {
  const items = spine.business_rules.filter((r) => r.tier === "detail")
  if (items.length === 0) return []
  return ctx?.preferTable ? [tableBlock(["ID", "Rule"], items.map((r) => [r.id, r.statement]), pathsOf("business_rules", items))] : [bulletList(items.map((r) => r.statement), pathsOf("business_rules", items))]
}

/**
 * Nhãn loại yêu cầu chung: mẫu FPT như cũ; layout file (mode 1) ⇒ khoá FlintFlow (import đã chuẩn hoá, bug #3) in theo ngôn ngữ
 * tài liệu, chữ tự do của file in nguyên.
 */
const commonCategoryCell = (category: string, ctx: SectionRenderContext): string =>
  ctx.functionLayout === "fpt" ? enumLabel(ctx.language, "common_category", category) : commonCategoryLabel(ctx.language, category)

const commonRequirements = (spine: Spine, ctx: SectionRenderContext): Block[] =>
  spine.common_requirements.length === 0
    ? []
    : [tableBlock(["Category", "Statement"], spine.common_requirements.map((c) => [commonCategoryCell(c.category, ctx), c.statement]), pathsOf("common_requirements", spine.common_requirements))]

/** P07: nhãn cột "Type" theo ngôn ngữ tài liệu; Spine cũ không có loại ⇒ ô trống. */
const messageTypeCell = (type: Message["type"], ctx?: SectionRenderContext): string =>
  messageTypeLabel(type, isVietnamese(ctx?.language) ? "vi" : "en")

const messagesList = (spine: Spine, ctx?: SectionRenderContext): Block[] => {
  if (spine.messages.length === 0) return []
  const fnName = (id: string) => spine.functions.find((f) => f.id === id)?.name ?? id
  // P07: bảng 5.3 đủ cột mã · loại · ngữ cảnh · nội dung (spec S-7.3)
  return [
    tableBlock(
      ["Code", "Type", "Context", "Text", "Functions"],
      spine.messages.map((m) => [m.code, messageTypeCell(m.type, ctx), m.context ?? "", m.text, m.function_ids.map(fnName).join(", ")]),
      pathsOf("messages", spine.messages)
    )
  ]
}

const otherRequirements = (spine: Spine, ctx: SectionRenderContext): Block[] =>
  spine.other_requirements.length === 0
    ? []
    : [tableBlock(["Kind", "Statement"], spine.other_requirements.map((o) => [enumLabel(fptLanguage(ctx), "other_kind", o.kind), o.statement]), pathsOf("other_requirements", spine.other_requirements))]

const glossaryTable = (spine: Spine): Block[] =>
  spine.glossary.length === 0 ? [] : [tableBlock(["Term", "Native", "Definition"], spine.glossary.map((g) => [g.term, g.term_native ?? "", g.definition]), pathsOf("glossary", spine.glossary))]

// ─── dispatch ────────────────────────────────────────────────────

const blocksFor = (spine: Spine, sectionId: string, ctx: SectionRenderContext): Block[] => {
  switch (sectionId) {
    case "fixed:1":
      return productOverview(spine, ctx)
    case "fixed:2.1":
      return actorsTable(spine, ctx)
    case "fixed:2.2.1":
      return useCaseDiagram(spine, ctx)
    case "fixed:2.2.2":
      return [...useCaseTable(spine, ctx), ...useCaseActivities(spine, "fixed:2.2.2", ctx)]
    case "fixed:3.1.1":
      return screensFlow(spine, ctx)
    case "fixed:3.1.2":
      return screenDescriptions(spine, ctx)
    case "fixed:3.1.3":
      return screenAuthorization(spine, ctx)
    case "fixed:3.1.4":
      return nonScreenFunctions(spine, ctx)
    case "fixed:3.1.5":
      return erd(spine, ctx)
    case "fixed:4.1":
      return [...nfrList(spine, "fixed:4.1", ctx), ...(ctx.distributionSlot ? [] : deploymentBlocks(spine, ctx))]
    case "fixed:4.2.1":
      return nfrTable(spine, "fixed:4.2.1", ctx)
    case "fixed:4.2.2":
      return nfrTable(spine, "fixed:4.2.2", ctx)
    case "fixed:4.2.3":
      return nfrTable(spine, "fixed:4.2.3", ctx)
    case "fixed:4.2.4":
      return [...nfrTable(spine, "fixed:4.2.4", ctx), ...limitationsBlocks(spine, ctx)]
    case "fixed:5.1":
      return ctx.fixedTemplate && ctx.representedSlots?.has("slot:business_rules") ? [] : businessRulesDetail(spine, ctx)
    case "fixed:5.2":
      return commonRequirements(ctx.fixedTemplate ? { ...spine, common_requirements: spine.common_requirements.filter((c) =>
        !(ctx.representedSlots?.has("slot:security") && isSecurityCommon(c)) &&
        !(ctx.representedSlots?.has("slot:localization") && commonCategoryIn(c.category, LOCALIZATION_CATEGORIES))) } : spine, ctx)
    case "fixed:5.3":
      return ctx.fixedTemplate && ctx.representedSlots?.has("slot:messages") ? [] : messagesList(spine, ctx)
    case "fixed:5.4":
      return otherRequirements(ctx.fixedTemplate ? { ...spine, other_requirements: spine.other_requirements.filter((o) =>
        !(ctx.representedSlots?.has("slot:assumptions") && o.kind === "assumption") &&
        !(ctx.representedSlots?.has("slot:risks") && ["risk", "technical_risk"].includes(o.kind)) &&
        !(ctx.representedSlots?.has("slot:open_questions") && o.kind === "open_question")) } : spine, ctx)
    case "fixed:5.5":
      return glossaryTable(spine)
    default:
      if (sectionId.startsWith("feature:")) return featureOverview(spine, sectionId.slice("feature:".length), ctx)
      if (sectionId.startsWith("function:")) return functionDetail(spine, sectionId.slice("function:".length), ctx)
      throw new Error(`section-renderer: unknown section id "${sectionId}"`)
  }
}

/** Dựng một `RenderedSection` — mọi id trừ `fixed:I` (xem đầu file). */
export function renderSection(spine: Spine, sectionId: string, ctx: SectionRenderContext): RenderedSection {
  const { heading: title, level } = headingAndLevel(spine, sectionId)
  const fpt = ctx.functionLayout === "fpt"
  const section: RenderedSection = {
    id: sectionId,
    number: ctx.number,
    // Mẫu FPT tiếng Việt: tiêu đề mục cố định theo `VI_SECTION_TITLES` (mode 1 tự đặt tiêu đề theo file người dùng)
    heading: fpt ? defaultSectionTitle(spine, sectionId, ctx.language) : title,
    level,
    blocks: localizeBlocks(blocksFor(spine, sectionId, ctx), ctx.language, fpt)
  }
  if (ctx.status !== undefined) section.status = ctx.status
  if (ctx.awaiting_reaccept !== undefined) section.awaiting_reaccept = ctx.awaiting_reaccept
  return section
}

// ─── fixed:I Record of Changes (S-8.3) ─────────────────────────────

const changeTypeOf = (ops: Set<string>): RocChangeType => {
  if (ops.size === 1 && ops.has("add")) return "A"
  if (ops.size === 1 && ops.has("remove")) return "D"
  return "M"
}

/**
 * Lý do do MÁY ghi trong lúc chạy quy trình. §I là lịch sử tài liệu cho người đọc, không phải nhật ký của
 * runner: lượt test xuất ra 425 dòng mà phần lớn là "step-runner: elicit turn" (BUG-15).
 * Mode 1: cờ do AI kiểm tra đặt (`AI check: ambiguity`, `AI semantic check (1.11)`) và kế hoạch step lúc import
 * cũng là sổ sách của máy — không in vào tài liệu. FLF-484: lý do `render` (vẽ lại sơ đồ sau CR / import) cũng là việc của máy.
 */
const INTERNAL_REASON =
  /^(step-runner:|gate:|resume:|Revert seq|Hoà giải: chờ chấp nhận lại|Phỏng vấn đầu giai đoạn|Chốt |confirmed_at do server đặt|Mở cờ |Waiver |Đóng cờ |AI check:|AI semantic check|Import: kế hoạch step|Kế hoạch step|Mở lại bước theo comment|render(?::|$)|\[C\] |Gửi Lead duyệt|Lead yêu cầu sửa|Lead đã duyệt gói|Recompute deterministic)/

/**
 * Câu do máy sinh → câu theo ngôn ngữ tài liệu (mặc định tiếng Anh; bảng `MACHINE_DESCRIPTIONS` ở `labels.ts`);
 * câu do user viết giữ nguyên (đó là lời của chính họ).
 */
const toDocumentLanguage = (description: string, language?: string): string => {
  for (const rule of MACHINE_DESCRIPTIONS) {
    const match = rule.re.exec(description)
    if (match) return isVietnamese(language) ? rule.vi(match) : rule.en(match)
  }
  return description
}

const isBaselineTxn = (group: readonly ChangeRecordRow[]): boolean => group.some((c) => (c.path ?? "").startsWith("baselines["))

/**
 * §I giữ lại **quyết định của người** và **các mốc baseline**; bỏ sổ sách của runner.
 * Một lô chỉ được giữ khi nó chạm `baselines[]`, hoặc mang ít nhất một `reason` do người viết
 * (yêu cầu sửa, lệnh sửa qua chat, lý do waive).
 */
export const keepInRecordOfChanges = (group: readonly ChangeRecordRow[]): boolean => {
  if (isBaselineTxn(group)) return true
  return group.some((c) => c.reason !== null && c.reason.trim() !== "" && !INTERNAL_REASON.test(c.reason))
}

/** Một dòng gom nhiều lần sửa — mô tả giữ tối đa chừng này lý do, phần còn lại ghi số lượng. */
const MAX_REASONS_PER_ROW = 3

/** Giai đoạn của step (`S-3.2` ⇒ `S-3`, `S-5.1@S3` ⇒ `S-5`); sửa ngoài quy trình (step_id null) ⇒ "". */
const phaseKeyOf = (stepId: string | null): string => (stepId ? (/^([BS]-\d+)\./.exec(stepId)?.[1] ?? "") : "")

let phaseLabels: Map<string, string> | undefined
const phaseLabelOf = (phase: string, language?: string): string | undefined => {
  phaseLabels ??= new Map(loadStepRegistry().map((s) => [s.phase as string, s.phase_label_en]))
  const label = phaseLabels.get(phase)
  // Registry (đóng băng) chỉ có nhãn tiếng Anh — bản tiếng Việt tra bảng render, phase lạ giữ nhãn Anh
  return label !== undefined && isVietnamese(language) ? (VI_PHASE_LABELS[phase] ?? label) : label
}

/** Mã baseline (`v1.0`, `v1.2-conditional`) nằm trong lý do `Ký baseline v1.0` do baseline.service ghi. */
// Mã baseline trong lý do: mode 2 `Baseline v1.0`; version tài liệu mode 1 `Baseline 0.1` / `Baseline 2.0` (không `v`)
const BASELINE_VERSION = /\bv?\d+\.\d+(?:-conditional)?\b/
/** Lô ghi của một change request (`write.service`: `by` = mã CR). */
const CR_ACTOR = /^CR-\d{3,}$/
const isCrTxn = (group: readonly ChangeRecordRow[]): boolean => group.some((c) => CR_ACTOR.test(c.by))
/** Múi giờ của cột Date (BF §3.2): ngày ghi theo giờ Việt Nam, không theo UTC. */
export const RECORD_TIME_ZONE = "Asia/Ho_Chi_Minh"
const vnDateFormat = new Intl.DateTimeFormat("en-CA", { timeZone: RECORD_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" })
/** `YYYY-MM-DD` theo giờ Việt Nam của một mốc ISO; mốc không đọc được ⇒ 10 ký tự đầu như trước. */
export const recordDateOf = (at: string): string => {
  const time = new Date(at)
  return Number.isNaN(time.getTime()) ? String(at).slice(0, 10) : vnDateFormat.format(time)
}

/**
 * Thay đổi không bao giờ thành dòng §I (BF §3.2 "Không sinh dòng"): cờ / tiến độ tự tính, kế hoạch step (bật / tắt step), gửi duyệt /
 * yêu cầu sửa gói (`baseline_submission`); lô của máy khi import (`by = import`: nạp dữ liệu file, ký bản gốc 0.1, đọc lại ảnh sơ đồ) và của
 * thay đổi hệ thống (`by = system_change:<id>`: đổi mẫu, vẽ lại màn).
 */
const NON_RECORD_PATH = /^(flags|progress|steps|baseline_submission)(\[|\.|$)/
const isRecordNoise = (c: ChangeRecordRow): boolean => c.by === "import" || isSystemChangeActor(c.by) || NON_RECORD_PATH.test(c.path ?? "")

const KIND_ORDER: readonly ChangeKind[] = ["A", "M", "D"]

const describeRow = (reasons: readonly string[], language?: string): string => {
  const shown = reasons.slice(0, MAX_REASONS_PER_ROW).join("; ")
  const more = reasons.length - MAX_REASONS_PER_ROW
  return more > 0 ? `${shown}${recordTextFor(language).more(more)}` : shown
}

/** Lý do op-engine gắn cho op cascade — đi kèm lô của user, không phải lời của user. */
const MACHINE_REASON = /^Cascade:/

export interface RecordOfChangesOptions {
  /**
   * Số của lần phát hành đang dựng (`2.0`): file đó được render trước khi DocVersion tồn tại nên chính file cũng in đúng Version cho CR của gói
   * (BF §3.2, red-team #7). CR chưa có dòng baseline nào sau nó nhận số này; không truyền ⇒ `-`.
   */
  releasingVersion?: string
  /** CR nằm trong lần phát hành đó; không truyền ⇒ mọi CR chưa có baseline sau nó. */
  releasingCrIds?: readonly string[]
  /** `by` ⇒ định danh người ghi dùng để quyết định gộp dòng CR (mã CR ⇒ người tạo CR); mặc định chính `by`. */
  actorOf?: (by: string) => string
  /** FLF-492: mô tả "AI viết gọn" theo mã CR (tuỳ chọn); không truyền ⇒ chỉ câu dựng sẵn. */
  summaries?: ReadonlyMap<string, readonly CrRecordSummary[]>
}

type RecordRow = { date: string; phase: string; baseline: boolean; cr: boolean; changes: ChangeRecordRow[] }

/** Gom lô được giữ thành dòng §I (chưa tính version / mô tả): liền nhau cùng ngày + cùng giai đoạn thì dồn, baseline và CR đứng riêng. */
const groupRecordRows = (changes: readonly ChangeRecordRow[]): RecordRow[] => {
  const order: string[] = []
  const groups = new Map<string, ChangeRecordRow[]>()
  for (const change of changes) {
    if (isRecordNoise(change)) continue
    const list = groups.get(change.txn)
    if (list) list.push(change)
    else {
      groups.set(change.txn, [change])
      order.push(change.txn)
    }
  }

  // Gom lô được giữ thành dòng: liền nhau cùng ngày + cùng giai đoạn thì dồn, baseline và CR đứng riêng.
  const rows: RecordRow[] = []
  for (const txn of order) {
    const group = groups.get(txn) as ChangeRecordRow[]
    if (!keepInRecordOfChanges(group)) continue
    const date = recordDateOf(group[0].at)
    const baseline = isBaselineTxn(group)
    const cr = !baseline && isCrTxn(group)
    const last = rows[rows.length - 1]
    // Lô không gắn step (xác nhận giả định ở cổng, lệnh sửa chat giữa step) thuộc giai đoạn đang chạy — không cắt nhóm
    const phase = phaseKeyOf(group[0].step_id) || (last && !last.baseline && last.date === date ? last.phase : "")
    if (!baseline && !cr && last && !last.baseline && !last.cr && last.date === date && last.phase === phase) last.changes.push(...group)
    else rows.push({ date, phase, baseline, cr, changes: [...group] })
  }
  return rows
}

/** Một dòng §I của CR sau khi tách theo loại thay đổi: đơn vị mà "AI viết gọn" viết lại (FLF-492). */
export interface CrRecordUnit {
  cr_id: string
  kind: ChangeKind
  changes: ChangeRecordRow[]
  /** Câu dựng sẵn (không có tiền tố `CR-xxx:`). */
  built: string
}

/** Các dòng CR của Record of Changes, đúng như `buildRecordOfChanges` sẽ in (cùng cách gom, cùng cách tách A / M / D). */
export const crRecordUnits = (changes: readonly ChangeRecordRow[], language?: string, spine?: Spine): CrRecordUnit[] =>
  groupRecordRows(changes).flatMap((row) => {
    const crId = row.cr ? row.changes.find((c) => CR_ACTOR.test(c.by))?.by : undefined
    if (!crId) return []
    return KIND_ORDER.flatMap((kind): CrRecordUnit[] => {
      const group = row.changes.filter((c) => changeKindOf(c) === kind)
      return group.length === 0 ? [] : [{ cr_id: crId, kind, changes: group, built: crRecordDescription(crId, group, language, spine).replace(`${crId}: `, "") }]
    })
  })

/**
 * §I là lịch sử cho người đọc tài liệu, không phải nhật ký từng transaction: một ngày chat sửa vài chục lần
 * từng ra vài chục dòng/version. Nay gộp các lô được giữ (`keepInRecordOfChanges`) **liền nhau, cùng ngày, cùng
 * giai đoạn quy trình** thành một dòng, mô tả kiểu FPT `Create <giai đoạn>` (lần đầu) / `Update <giai đoạn>`
 * — không in `reason` từng op vì đó là nhật ký của model. Sau baseline mô tả là lời user (tối đa 3). Lô không gắn
 * step nhập vào dòng liền trước cùng ngày; sau baseline (không còn giai đoạn) gom theo ngày. Lô ký baseline luôn
 * là một dòng riêng.
 *
 * `version` (BF §3.2, FLF-484): số của **lần phát hành / baseline chứa dòng** — dòng baseline mang số của chính nó
 * (`1.0`, không tiền tố `v`), mọi dòng khác (CR, soạn trước baseline, sửa ngoài quy trình) mang số của baseline **đầu tiên
 * đứng sau nó**; chưa có baseline nào sau ⇒ `-` (bản nháp). Số phụ của bản nháp không in vào bảng. Lô của change request
 * (mode 1, FLF-318) là một dòng riêng, tách thêm theo loại thay đổi A / M / D (một dòng mỗi loại có mặt, cùng mã CR, cùng
 * version). Lô `by: import` (nạp file + ký bản gốc 0.1) không thành dòng nào (BF: không sinh dòng cho bản gốc 0.1).
 *
 * `resolveInCharge` (T7): `by` lưu trong `changes[]` là userId thô (hoặc `"system"`) — caller truyền
 * hàm tra `User.name`/email theo lô để hiển thị tên thay vì id; mặc định giữ nguyên `by` (test thuần
 * không cần DB). Nhiều người sửa trong ngày ⇒ liệt kê tên không trùng.
 *
 * `language` (FLF-265, nội bộ): câu máy sinh + nhãn phase theo ngôn ngữ tài liệu; không truyền ⇒ tiếng Anh như trước.
 * `spine` (FLF-411 U2-6): tra tên phần tử cho mô tả dòng CR dựng từ thay đổi (`cr-record.ts`); không truyền ⇒ chỉ loại phần tử.
 */
export function buildRecordOfChanges(
  changes: ChangeRecordRow[],
  resolveInCharge: (by: string) => string = (by) => by,
  language?: string,
  spine?: Spine,
  /** FLF-466 / FLF-492: tuỳ chọn gộp dòng CR / releasingVersion / mô tả AI viết gọn (cũng nhận trực tiếp Map summaries). */
  optionsOrSummaries?: RecordOfChangesOptions | ReadonlyMap<string, readonly CrRecordSummary[]>
): RocRow[] {
  const options: RecordOfChangesOptions =
    optionsOrSummaries && typeof (optionsOrSummaries as ReadonlyMap<string, readonly CrRecordSummary[]>).get === "function"
      ? { summaries: optionsOrSummaries as ReadonlyMap<string, readonly CrRecordSummary[]> }
      : ((optionsOrSummaries as RecordOfChangesOptions | undefined) ?? {})
  const text = recordTextFor(language)
  const actorOf = options.actorOf ?? ((by: string) => by)
  const releasing = options.releasingVersion
  const releasingIds = options.releasingCrIds ? new Set(options.releasingCrIds) : null
  const releaseKeyOf = (crId: string): boolean => (releasingIds ? releasingIds.has(crId) : true)
  const summaries = options.summaries

  // 1. Gom từ `groupRecordRows`: thêm gộp các CR liền nhau cùng ngày VN, cùng người ghi, cùng lần phát hành (BF §3.2, FLF-466)
  type RecordItem =
    | { kind: "baseline"; date: string; changes: ChangeRecordRow[] }
    | { kind: "phase"; date: string; phase: string; changes: ChangeRecordRow[] }
    | { kind: "cr"; date: string; actor: string; releaseKey: boolean; crs: { crId: string; changes: ChangeRecordRow[] }[] }

  const items: RecordItem[] = []
  for (const row of groupRecordRows(changes)) {
    const last = items[items.length - 1]
    if (row.baseline) {
      items.push({ kind: "baseline", date: row.date, changes: row.changes })
    } else if (row.cr) {
      const crId = row.changes.find((c) => CR_ACTOR.test(c.by))!.by
      const actor = actorOf(crId)
      const releaseKey = releaseKeyOf(crId)
      if (last?.kind === "cr" && last.date === row.date && last.actor === actor && last.releaseKey === releaseKey) {
        last.crs.push({ crId, changes: row.changes })
      } else {
        items.push({ kind: "cr", date: row.date, actor, releaseKey, crs: [{ crId, changes: row.changes }] })
      }
    } else {
      items.push({ kind: "phase", date: row.date, phase: row.phase, changes: row.changes })
    }
  }

  // 2. Version của từng mục = số của baseline kế tiếp trong log (duyệt từ cuối); sau baseline cuối: `-` (CR của gói đang phát hành: số đó)
  const baselineNumber = (changesOfItem: readonly ChangeRecordRow[]): string => {
    const found = changesOfItem.map((c) => (c.reason ? BASELINE_VERSION.exec(c.reason)?.[0] : undefined)).find((v) => v !== undefined)
    return found ? found.replace(/^v/, "").replace(/-conditional$/, "") : "-"
  }
  const versionAfter: string[] = new Array(items.length).fill("-")
  let next = "-"
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]
    if (item.kind === "baseline") next = baselineNumber(item.changes)
    versionAfter[i] = next
  }

  // 3. Dòng
  const out: RocRow[] = []
  const seenPhases = new Set<string>()
  const namesOf = (rows: readonly ChangeRecordRow[]): string => [...new Set(rows.map((c) => resolveInCharge(c.by)))].join(", ")
  items.forEach((item, i) => {
    if (item.kind === "baseline") {
      const reasons = [...new Set(item.changes.map((c) => c.reason).filter((r): r is string => !!r && !INTERNAL_REASON.test(r)).map((r) => toDocumentLanguage(r, language)))]
      out.push({ date: item.date, version: versionAfter[i], change_type: changeTypeOf(new Set(item.changes.map((c) => c.op))), in_charge: namesOf(item.changes), description: versionAfter[i] !== "-" ? toDocumentLanguage(`Baseline ${versionAfter[i]}`, language) : reasons.length > 0 ? describeRow(reasons, language) : text.baselineSigned })
      return
    }
    if (item.kind === "cr") {
      for (const bucket of KIND_ORDER) {
        const picked = item.crs
          .map((cr) => ({ crId: cr.crId, changes: cr.changes.filter((c) => changeKindOf(c) === bucket) }))
          .filter((cr) => cr.changes.length > 0)
        if (picked.length === 0) continue
        const crIds = picked.map((p) => p.crId)
        const rows = picked.flatMap((p) => p.changes)
        const version = versionAfter[i] !== "-" ? versionAfter[i] : releasing && (!releasingIds || crIds.every((id) => releasingIds.has(id))) ? releasing : "-"
        const crSummaries = crIds.length === 1 ? summaries?.get(crIds[0]) : undefined
        out.push({ date: item.date, version, change_type: bucket, in_charge: namesOf(rows), description: crRowDescription(crIds, rows, language, spine, crSummaries) })
      }
      return
    }
    // Dòng của quy trình: mô tả bằng giai đoạn, kiểu FPT "Create/Update <mục>" — reason từng op là của model
    const raw = item.changes.map((c) => c.reason).filter((r): r is string => !!r && !INTERNAL_REASON.test(r) && !MACHINE_REASON.test(r))
    const reasons = [...new Set(raw.map((r) => toDocumentLanguage(r, language)))]
    const label = phaseLabelOf(item.phase, language)
    let description: string
    if (label) {
      const first = !seenPhases.has(item.phase)
      seenPhases.add(item.phase)
      description = text.phaseRow(first, label)
    } else description = reasons.length > 0 ? describeRow(reasons, language) : text.documentUpdated // Ngoài quy trình: lời của user
    out.push({ date: item.date, version: versionAfter[i], change_type: changeTypeOf(new Set(item.changes.map((c) => c.op))), in_charge: namesOf(item.changes), description })
  })
  return out
}

// ─── FLF-278 bước 09: phần nhỏ (slot) cho mẫu khách ───────────────
//
// Mỗi slot in **một phần** dữ liệu mà các chương FPT đang gộp (vd `fixed:1` = vision + goals + scope + quy tắc cấp cao +
// hệ thống ngoài + sơ đồ ngữ cảnh), để heading của mẫu khách (IEEE 1.1 Purpose, 1.4 Product Scope…) nhận đúng phần
// của nó. Không thêm dữ liệu, không gọi AI; nhãn hệ thống theo `ctx.language`, dữ liệu Spine in nguyên.

const externalSystems = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  const nonHuman = spine.actors.filter((a) => a.kind !== "human")
  if (nonHuman.length === 0) return []
  const lang = fptLanguage(ctx)
  const say = sentencesFor(lang)
  return [bulletList(nonHuman.map((a) => say.externalSystem(a.name, enumLabel(lang, "actor_kind", a.kind), a.description)))]
}

const otherOf = (spine: Spine, kinds: readonly string[]) => spine.other_requirements.filter((o) => kinds.includes(o.kind))

/** Bug #3: loại ghi tự do ("Bảo mật") của dữ liệu cũ vẫn vào đúng phần nhỏ — so sau `normalizeCommonCategory`. */
const commonOf = (spine: Spine, categories: readonly string[], ctx: SectionRenderContext): Block[] => {
  const items = spine.common_requirements.filter((c) => commonCategoryIn(c.category, categories))
  if (items.length === 0) return []
  const text = slotTextFor(ctx.language)
  return [tableBlock([text.category, text.statement], items.map((c) => [commonCategoryCell(c.category, ctx), c.statement]))]
}

/**
 * `slot:security`: NFR bảo mật (dự án mới) rồi yêu cầu chung bảo mật cũ (Spine cũ / file import) - một bảng Loại | Nội dung.
 * NFR có số đo ⇒ câu ghép nội dung + chỉ số + ngưỡng như ở mục §4.
 */
const securityBlocks = (spine: Spine, ctx: SectionRenderContext): Block[] => {
  const { nfrs, common } = securityItemsOf(spine)
  if (nfrs.length + common.length === 0) return []
  const text = slotTextFor(ctx.language)
  const nfrCategory = enumLabel(ctx.language, "common_category", "security")
  return [
    tableBlock(
      [text.category, text.statement],
      [...nfrs.map((n) => [nfrCategory, nfrStatement(n, ctx.language)]), ...common.map((c) => [commonCategoryCell(c.category, ctx), c.statement])]
    )
  ]
}

/**
 * 29148 §5.2.7-5.2.8 (chỉ khung 29148): bảng câu yêu cầu của mọi chức năng đã có `statements`. Lý do: của câu, rỗng thì lấy
 * lý do chung của chức năng (ở câu đầu); cột Rủi ro / Độ ổn định (của chức năng) chỉ in khi có chức năng ghi.
 */
const statementBlocks = (spine: Spine, ctx: SectionRenderContext, scope: readonly Spine["functions"][number][] = spine.functions): Block[] => {
  const fns = [...scope].filter((fn) => !isTemplateSlotName(fn.name) && (fn.statements ?? []).length > 0).sort((a, b) => a.order - b.order)
  if (fns.length === 0) return []
  const text = slotTextFor(ctx.language)
  const head = text.requirementStatement
  const showRisk = fns.some((fn) => fn.risk)
  const showStability = fns.some((fn) => fn.stability)
  const rows = fns.flatMap((fn) =>
    (fn.statements ?? []).map((s, i) => [
      s.id,
      s.text,
      s.rationale || (i === 0 ? (fn.rationale ?? "") : ""),
      ...(showRisk ? [i === 0 && fn.risk ? (text.riskLevel[fn.risk] ?? fn.risk) : ""] : []),
      ...(showStability ? [i === 0 && fn.stability ? (text.stabilityValue[fn.stability] ?? fn.stability) : ""] : [])
    ])
  )
  return [tableBlock([head.id, head.statement, head.rationale, ...(showRisk ? [head.risk] : []), ...(showStability ? [head.stability] : [])], rows, fns.flatMap((fn) => (fn.statements ?? []).map(() => `functions[id=${fn.id}]`)))]
}

const functionTable = (fns: readonly Spine["functions"][number][]): Block =>
  tableBlock(
    ["ID", "Requirement", "Priority"],
    fns.map((fn) => [
      fn.id,
      [fn.name, fn.description, fn.trigger, ...fn.normal, ...fn.abnormal, ...fn.validations.map((v) => v.statement)].filter(Boolean).join("\n"),
      fn.priority ?? ""
    ])
  )

/**
 * 29148 §9.6: nhóm chức năng theo `project.org_groups` khi `req_organization` là user_class / mode / stimulus. Chức năng nằm ở
 * nhiều nhóm chỉ in ở nhóm đầu; id không còn trong Spine bị bỏ; chức năng không thuộc nhóm nào thành nhóm cuối ("Other").
 * `null` = in phẳng như cũ (feature, rỗng, hoặc không có nhóm nào dùng được).
 */
const requirementGroups = (
  spine: Spine,
  printable: readonly Spine["functions"][number][],
  otherLabel: string
): { label: string; functions: Spine["functions"][number][] }[] | null => {
  const kind = spine.project.req_organization
  if (kind !== "user_class" && kind !== "mode" && kind !== "stimulus") return null
  const byId = new Map(printable.map((fn) => [fn.id, fn]))
  const placed = new Set<string>()
  const groups = (spine.project.org_groups ?? []).flatMap((g) => {
    const functions = g.function_ids.flatMap((id) => {
      const fn = byId.get(id)
      if (!fn || placed.has(id)) return []
      placed.add(id)
      return [fn]
    })
    return functions.length ? [{ label: g.label, functions }] : []
  })
  if (groups.length === 0) return null
  const rest = printable.filter((fn) => !placed.has(fn.id))
  return rest.length ? [...groups, { label: otherLabel, functions: rest }] : groups
}

const slotBlocks = (spine: Spine, slotId: string, ctx: SectionRenderContext): Block[] => {
  const text = slotTextFor(ctx.language)
  const { project } = spine
  switch (slotId) {
    case "slot:vision":
      return project.vision ? [p(project.vision)] : []
    case "slot:goals":
      return project.goals.length ? [bulletList(goalLines(project))] : []
    case "slot:scope": {
      // Mẫu bắt buộc: nhãn là dòng thường ("In Scope:"), không phải heading — bản in chỉ có heading của chính mẫu
      const label = (name: string): Block => (ctx.fixedTemplate ? p(`${name}:`) : heading(name, 2))
      const out: Block[] = []
      // IEEE 830 §1.2 Scope gồm cả mục tiêu ⇒ mẫu không có heading Goals thì mục tiêu in ở đây
      if (ctx.fixedTemplate && !ctx.representedSlots?.has("slot:goals") && project.goals.length) out.push(label(text.goals), bulletList(goalLines(project)))
      if (project.release_scope.in.length) out.push(label(text.inScope), bulletList(project.release_scope.in))
      if (project.release_scope.out.length) out.push(label(text.outOfScope), bulletList(project.release_scope.out))
      return out
    }
    case "slot:business_rules":
      return spine.business_rules.length ? [tableBlock(["ID", "Rule"], spine.business_rules.map((r) => [r.id, r.statement]))] : []
    case "slot:messages":
      // P07: loại / ngữ cảnh lấy từ Spine; Spine cũ không có ⇒ ô trống (không đoán loại)
      return spine.messages.length
        ? [tableBlock(["Code", "Type", "Context", "Content"], spine.messages.map((m) => [m.code, messageTypeCell(m.type, ctx), m.context ?? "", m.text]))]
        : []
    case "slot:high_rules": {
      const rules = spine.business_rules.filter((r) => r.tier === "high")
      return rules.length ? [bulletList(rules.map((r) => r.statement))] : []
    }
    case "slot:context":
      return [...externalSystems(spine, ctx), ...diagramImages(spine, "context", undefined, ctx, "Context Diagram")]
    case "slot:features": {
      const features = spine.features.filter((f) => !isTemplateSlotName(f.name))
      if (features.length === 0) return []
      const say = sentencesFor(fptLanguage(ctx))
      const rows = [...features]
        .sort((a, b) => a.order - b.order)
        .map((f) => [
          say.featureLabel(ctx.numberOf(`feature:${f.id}`), f.name),
          spine.functions.filter((fn) => fn.feature_id === f.id && !isTemplateSlotName(fn.name)).map((fn) => fn.name).join(", ")
        ])
      return [tableBlock([text.feature, text.functions], rows)]
    }
    case "slot:functional_requirements": {
      const printable = [...spine.functions].filter((fn) => !isTemplateSlotName(fn.name)).sort((a, b) => a.order - b.order)
      if (printable.length === 0) return []
      const groups = ctx.ieee29148 ? requirementGroups(spine, printable, text.otherGroup) : null
      if (!groups) return [functionTable(printable), ...(ctx.ieee29148 ? statementBlocks(spine, ctx) : [])]
      // 29148 §9.6: nhóm theo cách tổ chức đã chọn, chỉ lúc in (không đổi `feature_id`). Mục con đánh số tiếp số của mục cha
      return groups.flatMap((g, i) => [
        heading(ctx.number ? `${ctx.number}.${i + 1} ${g.label}` : g.label, 2),
        functionTable(g.functions),
        ...statementBlocks(spine, ctx, g.functions)
      ])
    }
    case "slot:platforms":
      return project.form_factor.length
        ? [bulletList(project.form_factor.map((f, i) => `${text.formFactor[f] ?? f}${i === 0 && project.form_factor.length > 1 ? ` (${text.primary})` : ""}`))]
        : []
    case "slot:assumptions": {
      const rows = [
        ...spine.assumptions.filter((a) => a.status !== "rejected").map((a) => [a.statement, text.assumptionStatus[a.status]]),
        ...otherOf(spine, ["assumption"]).map((o) => [o.statement, text.assumptionStatus.recorded])
      ]
      return rows.length ? [tableBlock([text.assumption, text.status], rows)] : []
    }
    case "slot:risks": {
      const risks = otherOf(spine, ["risk", "technical_risk"])
      return risks.length ? [tableBlock([text.kind, text.statement], risks.map((o) => [enumLabel(fptLanguage(ctx), "other_kind", o.kind), o.statement]))] : []
    }
    case "slot:open_questions": {
      const questions = otherOf(spine, ["open_question"])
      return questions.length ? [bulletList(questions.map((o) => o.statement))] : []
    }
    // FLF-365: mục chỉ có ở mẫu IEEE 29148
    case "slot:references": {
      const refs = spine.references ?? []
      return refs.length
        ? [
            tableBlock(
              [text.reference.id, text.reference.title, text.reference.owner, text.reference.version, text.reference.date, text.reference.location, text.reference.kind],
              refs.map((r) => [r.id, r.title, r.owner ?? "", r.version ?? "", r.date ?? "", r.location ?? "", text.referenceKind[r.kind] ?? r.kind])
            )
          ]
        : []
    }
    case "slot:apportioning": {
      // Yêu cầu × bản phát hành; "deferred" (hoãn) có cột riêng. Chưa phân bổ ⇒ không in dòng
      const items = [...spine.functions, ...spine.nfrs].filter((r) => !!r.release)
      if (!items.length) return []
      const releases = [...new Set(items.map((r) => r.release!).filter((r) => r !== "deferred"))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      const deferred = items.some((r) => r.release === "deferred")
      const nameOf = (r: (typeof items)[number]) => ("name" in r ? r.name : r.statement)
      return [
        tableBlock(
          [text.requirement, ...releases, ...(deferred ? [text.deferred] : [])],
          items.map((r) => [`${r.id} ${nameOf(r)}`.trim(), ...releases.map((v) => (r.release === v ? "✓" : "")), ...(deferred ? [r.release === "deferred" ? "✓" : ""] : [])])
        )
      ]
    }
    case "slot:verification": {
      const rows = spine.verifications ?? []
      return rows.length
        ? [
            tableBlock(
              [text.requirement, text.verification.method, text.verification.artifact, text.verification.status, text.verification.evidence],
              rows.map((v) => [v.requirement_id, text.verificationMethod[v.method] ?? v.method, v.artifact ?? "", v.status ?? "", v.evidence ?? ""])
            )
          ]
        : []
    }
    // 29148: ràng buộc thiết kế / tuân thủ tiêu chuẩn — chưa có dữ liệu ⇒ ô rỗng (không in bảng)
    case "slot:constraints":
    case "slot:standards": {
      const rows = constraintsOfSlot(spine, slotId)
      return rows.length
        ? [
            tableBlock(
              [text.constraint.id, text.constraint.kind, text.constraint.statement, text.constraint.source],
              rows.map((c) => [c.id, text.constraintKind[c.kind] ?? c.kind, c.statement, c.source_ref ?? ""])
            )
          ]
        : []
    }
    case "slot:security":
      return securityBlocks(spine, ctx)
    case "slot:localization":
      return commonOf(spine, LOCALIZATION_CATEGORIES, ctx)
    case "slot:analysis_models":
      return [
        ...diagramImages(spine, "usecase", undefined, ctx, "Use Case Diagram", svgCaption),
        ...screensFlow(spine, ctx),
        ...diagramImages(spine, "erd", undefined, ctx, "Entity Relationship Diagram", svgCaption)
      ]
    case "slot:distribution":
      return deploymentBlocks(spine, ctx)
    default:
      throw new Error(`section-renderer: unknown content slot "${slotId}"`)
  }
}

/**
 * Khối của một phần nhỏ (`slot:*`, FLF-278 bước 09) — heading do mẫu khách cấp, cấp heading con trong khối tính từ 1
 * (người gọi dời theo cấp heading mẫu). Chú thích hình / nhãn bảng đi qua cùng bảng dịch của mẫu FPT.
 */
export function renderContentSlot(spine: Spine, slotId: string, ctx: SectionRenderContext): Block[] {
  return localizeBlocks(slotBlocks(spine, slotId, ctx), ctx.language, true)
}
