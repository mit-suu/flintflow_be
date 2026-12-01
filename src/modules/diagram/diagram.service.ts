/**
 * diagram.service.ts
 * ─────────────────────────────────────────────────────────────────
 * renderer → compile-check → (sửa tự động ≤ 2 lần) → PlantUML SVG/PNG → GridFS → `diagrams[]`.
 *
 * Hai engine theo `part.format` (FLF-339):
 * - `puml`: đường trên — PlantUML server compile-check, vẽ SVG + PNG.
 * - `svg`: renderer trả markup SVG dựng qua `Scene` + `issues` của bộ kiểm hình học. Không compile-check, không `fix`;
 *   có issue hoặc resvg không ra PNG ⇒ `render_status = error` (message nêu tên phần tử) và GIỮ file cũ — step-runner
 *   khôi phục bản `ok` trước đó vẫn có ảnh. Lỗi y hệt lần trước (cùng hash, cùng message) ⇒ không ghi lại.
 *
 * - `.puml` lỗi sau 2 lần sửa ⇒ lưu text, `render_status = error` + `error` ⇒ cờ đỏ `render_error` (T09).
 *   KHÔNG ném ra API: lỗi render là dữ liệu, không phải ngoại lệ.
 * - Ghi `diagrams[]` qua op engine (T08), một transaction cho cả lô, `reason: "render"`. File SVG/PNG
 *   chỉ lưu SAU khi transaction ghi xong (409 thì không để lại file của lô thua); hình bị gỡ hoặc
 *   chuyển sang lỗi thì xoá file cũ.
 * - Hình không đổi (`source_hash` giống, đang `ok`) thì không compile lại, không ghi — trừ khi `force`
 *   (vd renderer đổi template mà dữ liệu nguồn không đổi).
 * - `screen_layout` (FLF-410, `screen-layout-parts.ts`): mockup SVG theo theme dự án, mỗi nền tảng một hình. Spec màn
 *   do model (`deps.drawLayout`, skill `screen-layout`) lưu kèm SVG; ngữ cảnh model không đổi ⇒ dùng lại spec, không gọi
 *   model (đổi theme vẽ lại 0 token). Model không vẽ được / spec sai ⇒ bảng function của renderer code như trước.
 */

import * as repository from "../spine/spine.repository.js"
import { applyTransaction } from "../spine/op-engine.js"
import type { Op } from "../spine/op.types.js"
import type { Diagram, Spine, SpineRecord } from "../spine/spine.types.js"
import { DIAGRAM_ENGINES, UNHASHED_SOURCE_HASHES, renderedDiagramHash } from "../spine/source-hash.js"
import { checkPlantUml, type CompileCheckResult } from "../../shared/diagram/compile-check.js"
import { isPlantUmlReachable, renderPlantUml } from "../../shared/diagram/plantuml.client.js"
import { svgToPng } from "../../shared/diagram/svg-to-png.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { CONTENT_TYPES, gridFsDiagramStore, type DiagramFileFormat, type DiagramFileStore, type StoredDiagramFile } from "./diagram-file.store.js"
import { allTargets, renderKind, targetOfDiagram, type DiagramKind, type RenderTarget, type RenderedDiagramPart } from "./renderers/index.js"
import { OWNER_KIND_ORIGINAL_SLOT } from "../spine/original-diagram.js"
import { svgTitleOf } from "./renderers/common.js"
import { ACTOR_HIERARCHY_SECTION } from "./renderers/usecase.renderer.js"
import { aiScreenLayout, noAiLayout, type DrawLayout } from "./screen-layout.ai.js"
import { screenLayoutParts, type LoadOriginal } from "./screen-layout-parts.js"
import { loadScreenOriginal } from "./screen-originals.js"
import type { ScreenEnvelope } from "./screen-spec.js"
import type { RenderContext } from "../../shared/diagram/erd-notation.js"
import { loadRenderContext } from "./render-context.js"
import { excludedDiagramKind } from "../../shared/diagram/diagram-inclusion.js"

export const DIAGRAM_NOT_FOUND = "DIAGRAM_NOT_FOUND"
/** Phases §4.1: compile-check → sửa → thử lại, tối đa 2 lần. */
export const MAX_FIX_ATTEMPTS = 2

export interface FixInput {
  kind: DiagramKind
  puml: string
  error: string
  line?: string
  attempt: number
}

/** Trả `.puml` đã sửa, hoặc null nếu không sửa được. */
export type FixPuml = (input: FixInput) => Promise<string | null>

export interface DiagramServiceDeps {
  check: (source: string) => Promise<CompileCheckResult>
  renderPng: (source: string) => Promise<Buffer>
  /** PNG của hình `format = svg` (resvg, không qua PlantUML). */
  renderSvgPng: (svg: string) => Promise<Buffer>
  store: DiagramFileStore
  fix: FixPuml
  /** Spec mockup màn bằng model; mặc định không gọi model (bảng function). Nơi gọi thật cắm `aiScreenLayout`. */
  drawLayout: DrawLayout
  /** Ảnh gốc của màn import đã bật mockup (kiểu vẽ + ảnh); thiếu ⇒ không màn nào có ảnh gốc. */
  loadOriginal?: LoadOriginal
  /** Dữ liệu ngoài Spine cho hình (ký pháp ERD của dự án). */
  renderContext: (projectId: string) => Promise<RenderContext>
  now: () => Date
}

/**
 * Mặc định KHÔNG tự sửa. Bỏ dòng báo lỗi (bản trước) làm hình mất actor/entity mà vẫn `ok` — sai lặng lẽ
 * tệ hơn cờ đỏ `render_error`. Sửa thật đi qua skill `render_fix` (model), T13 cắm qua `deps.fix`.
 */
export const noAutoFix: FixPuml = async () => null

/**
 * Dep cho các lượt vẽ thật (step S-5.3, vẽ lại tự động, nút Vẽ lại, reconcile): wireframe màn do model vẽ.
 * Test cắm dep riêng thì giữ nguyên dep đó — không gọi model.
 */
export const layoutRenderDeps = (injected?: Partial<DiagramServiceDeps>): Partial<DiagramServiceDeps> =>
  injected ?? { drawLayout: aiScreenLayout }

export const defaultDeps = (): DiagramServiceDeps => ({
  check: checkPlantUml,
  renderPng: async (source) => (await renderPlantUml(source, "png")).data,
  renderSvgPng: svgToPng,
  store: gridFsDiagramStore,
  fix: noAutoFix,
  drawLayout: noAiLayout,
  loadOriginal: loadScreenOriginal(),
  renderContext: loadRenderContext,
  now: () => new Date()
})

/** `png` có sẵn ⇒ hình svg đã dựng PNG lúc compile; thiếu ⇒ PNG vẽ qua PlantUML lúc lưu file. */
type Compiled = { ok: true; source: string; svg: Buffer; png?: Buffer } | { ok: false; source: string; error: string }

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** Compile-check + sửa tự động. Không bao giờ ném. */
export const compileWithFix = async (kind: DiagramKind, source: string, deps: DiagramServiceDeps): Promise<Compiled> => {
  let current = source
  let result: CompileCheckResult
  try {
    result = await deps.check(current)
  } catch (err) {
    return { ok: false, source, error: `PlantUML server không phản hồi: ${message(err)}` }
  }

  for (let attempt = 1; attempt <= MAX_FIX_ATTEMPTS && !result.ok; attempt++) {
    const fixed = await deps.fix({ kind, puml: current, error: result.error, line: result.line, attempt }).catch(() => null)
    if (fixed === null || fixed === current) break
    try {
      const next = await deps.check(fixed)
      current = fixed
      result = next
    } catch (err) {
      return { ok: false, source, error: `PlantUML server không phản hồi: ${message(err)}` }
    }
  }

  if (result.ok) return { ok: true, source: current, svg: result.render.data }
  return { ok: false, source, error: result.line ? `${result.error} (line ${result.line})` : result.error }
}

/** Số lỗi bố cục in vào `error` — còn lại gộp thành "… và N lỗi khác" để message đọc được. */
const MAX_LAYOUT_ISSUES_SHOWN = 5

/**
 * Hình `format = svg`: issue của bộ kiểm hình học ⇒ lỗi (dữ liệu gây ra, vẽ lại không tự hết); không ⇒ PNG bằng resvg ngay
 * (SVG không parse được / quá lớn ⇒ lỗi). Không gọi PlantUML, không `fix`. Không bao giờ ném.
 */
export const compileSvg = async (part: Pick<RenderedDiagramPart, "source" | "issues">, deps: DiagramServiceDeps): Promise<Compiled> => {
  const issues = part.issues ?? []
  if (issues.length > 0) {
    const shown = issues.slice(0, MAX_LAYOUT_ISSUES_SHOWN).map((i) => i.message)
    const more = issues.length > shown.length ? `; … và ${issues.length - shown.length} lỗi khác` : ""
    return { ok: false, source: part.source, error: `Sơ đồ vi phạm bố cục: ${shown.join("; ")}${more}` }
  }
  try {
    return { ok: true, source: part.source, svg: Buffer.from(part.source, "utf8"), png: await deps.renderSvgPng(part.source) }
  } catch (err) {
    return { ok: false, source: part.source, error: `svg: ${message(err)}` }
  }
}

// ─── id ──────────────────────────────────────────────────────────

const PART_SUFFIX = /-\d+$/

const nextIdFactory = (diagrams: Diagram[]): (() => string) => {
  let n = Math.max(0, ...diagrams.map((d) => Number(/^D(\d+)/.exec(d.id)?.[1] ?? 0)))
  return () => `D${String(++n).padStart(2, "0")}`
}

/**
 * Kind có nhiều chủ trong một target: `class` (feature), `state_machine` (entity), `sequence` (function), `activity` (use case)
 * và `usecase` (FLF-511: chỗ hình gốc `original_slot`, hoặc không chủ như cũ — vẫn MỘT target, không phải target theo chủ).
 */
const MULTI_OWNER_KINDS: ReadonlySet<DiagramKind> = new Set<DiagramKind>(["class", "state_machine", "sequence", "activity", "usecase"])

/** Hình của kind nhiều chủ đều thuộc target của kind đó. */
const sameTarget = (d: Diagram, t: RenderTarget): boolean => d.kind === t.kind && (MULTI_OWNER_KINDS.has(t.kind) || (d.owner_id ?? null) === (t.owner_id ?? null))

/**
 * Id cho các phần của một target. Phần đầu **giữ nguyên id đang có**, dù id đó có hậu tố hay không;
 * các phần sau là `-2, -3`.
 *
 * Giữ id phần đầu là bắt buộc: baseline đã ký lưu tham chiếu `diagram-ref:<id>` trong snapshot và nạp
 * ảnh từ store **theo id, lúc đọc** (`assemble.service.rehydrateImages` — không tra `diagrams[]`). Id nào
 * biến mất thì `syncFiles` xoá file của nó và mọi baseline trỏ vào đó mất hình vĩnh viễn. Vì thế hình
 * một phần thành nhiều phần (`[D02]` ⇒ `[D02, D02-2]`) và hình đã tách sẵn theo lối cũ
 * (`[D02-1, D02-2]` ⇒ giữ nguyên) đều không gỡ id nào.
 */
const assignIds = (existing: Diagram[], count: number, nextId: () => string): string[] => {
  if (count === 0) return []
  const first = existing.find((d) => !PART_SUFFIX.test(d.id))?.id ?? existing[0]?.id ?? nextId()
  if (count === 1) return [first]
  const stem = first.replace(PART_SUFFIX, "")
  return [first, ...Array.from({ length: count - 1 }, (_, i) => `${stem}-${i + 2}`)]
}

/**
 * Id cho các phần của một target. `class` / `state_machine` / `sequence` có nhiều chủ (mỗi feature / entity / function một hình, class có thể tách phần): mỗi chủ một nhóm id riêng,
 * để thêm / xoá feature không đổi id hình của feature khác (baseline đã ký giữ ảnh theo id).
 */
const assignPartIds = (kind: DiagramKind, existing: Diagram[], parts: readonly { owner_id: string | null }[], nextId: () => string): string[] => {
  if (!MULTI_OWNER_KINDS.has(kind)) return assignIds(existing, parts.length, nextId)
  const ids: string[] = new Array<string>(parts.length)
  // FLF-511: lượt có phần theo chỗ hình gốc ⇒ hình use case cũ không chủ nhường id cho các chỗ mới theo thứ tự id, để baseline
  // đã ký (tham chiếu theo id) không mất hình. Hình phân cấp không chủ (không có chỗ phân cấp trong file) vẫn giữ id của nó.
  const slotMode = kind === "usecase" && parts.some((p) => p.owner_id !== null)
  const isHierarchy = (d: Diagram): boolean => d.section === ACTOR_HIERARCHY_SECTION
  const legacy = slotMode ? existing.filter((d) => (d.owner_id ?? null) === null && !isHierarchy(d)).map((d) => d.id) : []
  for (const owner of new Set(parts.map((p) => p.owner_id))) {
    const at = parts.flatMap((p, i) => (p.owner_id === owner ? [i] : []))
    const own = existing.filter((d) => (d.owner_id ?? null) === owner && (!slotMode || owner !== null || isHierarchy(d)))
    if (own.length === 0 && owner !== null && legacy.length > 0) {
      at.forEach((partIndex) => (ids[partIndex] = legacy.shift() ?? nextId()))
      continue
    }
    const given = assignIds(own, at.length, nextId)
    at.forEach((partIndex, k) => (ids[partIndex] = given[k]))
  }
  return ids
}

// ─── render ──────────────────────────────────────────────────────

export interface RenderOptions {
  /** Nhãn `changes[].by` của lô render (user id, hoặc mã CR khi ghi CR). */
  by: string
  /**
   * FLF-387: người gọi model khi `drawLayout` vẽ wireframe (giữ / trừ credit, log AI) — phải là user id thật. Thiếu ⇒ `by`
   * (đường gọi mà `by` đã là user id). Ghi CR có `by` = mã CR nên phải truyền trường này.
   */
  userId?: string
  step_id?: string | null
  /** Compile lại cả hình có `source_hash` không đổi. */
  force?: boolean
  /** `screen_layout`: chỉ vẽ lại từ spec đã lưu — màn chưa có spec giữ nguyên hình, không gọi model (đổi theme). */
  specOnly?: boolean
  /**
   * FLF-493: PlantUML tắt ⇒ chỉ ghi hình ra SVG. Target mà kết quả có phần PlantUML (vd. mockup rơi về bảng function khi model
   * không vẽ được) giữ nguyên hình cũ — vẽ bằng PlantUML sẽ ghi `render_error` (cờ đỏ chặn baseline) chỉ vì môi trường.
   */
  svgOnly?: boolean
  /**
   * Chỉ vẽ lại các hình có id trong tập này; hình khác của cùng target giữ nguyên (không compile, không gỡ). Có tập này
   * ⇒ KHÔNG chạy vòng gỡ hình cũ không còn id — dọn hình thừa chỉ làm ở lượt vẽ đủ bộ.
   */
  onlyIds?: ReadonlySet<string>
  /** Kết quả lượt model vẽ mockup của từng màn (ảnh màn hình, màu ảnh gốc). */
  onLayoutDrawn?: (screenId: string, envelope: ScreenEnvelope | null) => void
  deps?: Partial<DiagramServiceDeps>
  /** Gọi sau mỗi hình vẽ xong — lượt chạy dài (finalize import) báo còn tiến triển, không bị coi là treo (FLF-391). */
  onProgress?: () => void
}

export interface RenderResult {
  spine_version: number
  diagrams: Diagram[]
  /** Id hình đã compile lại trong lần gọi này. */
  rendered: string[]
  removed: string[]
  /**
   * Id hình PlantUML đang lệch dữ liệu nhưng chưa vẽ lại được vì PlantUML không phản hồi (chỉ các lượt `*IfAvailable`).
   * Thiếu / rỗng ⇒ không bỏ hình nào.
   */
  skipped?: string[]
}

const stripRecord = ({ projectId: _projectId, ...spine }: SpineRecord): Spine => spine

const loadSpine = async (projectId: string): Promise<SpineRecord> => {
  const record = await repository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", repository.SPINE_NOT_FOUND)
  return record
}

/**
 * So theo `source_hash`, không theo `source`: `source` lưu có thể là bản đã qua `deps.fix`, khác text renderer
 * sinh ra, nên so `source` làm hình sửa được bị render lại (và tăng version) ở mọi lần gọi.
 */
const unchanged = (previous: Diagram | undefined, part: RenderedDiagramPart, force: boolean): previous is Diagram =>
  !force && previous !== undefined && previous.render_status === "ok" && previous.source_hash === part.source_hash && sameSlotShape(previous, part)

/**
 * FLF-511: hash hình use case tính theo cả loại (không theo `members` của chỗ), nên cùng hash chưa chắc cùng hình — đổi
 * `members` / chú thích / chỗ của hình gốc vẫn ra hash cũ. Hình thuộc (hoặc vừa thuộc) một chỗ hình gốc ⇒ so thêm chủ, mục
 * và nguồn SVG; hình không chủ (đường cũ) giữ nguyên cách so chỉ bằng hash.
 */
const sameSlotShape = (previous: Diagram, part: RenderedDiagramPart): boolean =>
  (previous.owner_kind !== OWNER_KIND_ORIGINAL_SLOT && part.owner_kind !== OWNER_KIND_ORIGINAL_SLOT) ||
  (previous.owner_kind === part.owner_kind && (previous.owner_id ?? null) === (part.owner_id ?? null) && previous.section === part.section && (part.format !== "svg" || previous.source === part.source))

/** Tiêu đề hình: `<title>` của SVG hoặc dòng `title` của `.puml`; không có ⇒ null. */
const diagramTitle = (d: Diagram): string | null =>
  d.format === "svg" ? svgTitleOf(d.source) : (/^title\s+(.+)$/m.exec(d.source)?.[1]?.trim() ?? null)

/**
 * Hai bản ghi có phải CÙNG một hình không — cùng loại, mục, chủ và tiêu đề. Id không đủ: kind tách nhiều phần (use case
 * theo nhóm, class / ERD / luồng màn `(i/n)`) gán lại id theo thứ tự phần, nên khi cách chia đổi, cùng id đã là phần khác.
 * Tiêu đề mang tên nhóm kèm `(i/n)` nên phân biệt được phần.
 */
export const sameDiagramSubject = (a: Diagram, b: Diagram): boolean =>
  a.kind === b.kind &&
  a.section === b.section &&
  (a.owner_kind ?? null) === (b.owner_kind ?? null) &&
  (a.owner_id ?? null) === (b.owner_id ?? null) &&
  diagramTitle(a) === diagramTitle(b)

type OkCompiled = Extract<Compiled, { ok: true }>

/** Lần trước đã ghi đúng lỗi này cho đúng dữ liệu này ⇒ ghi lại chỉ làm rác lịch sử `changes`. */
const sameError = (previous: Diagram | undefined, part: RenderedDiagramPart, error: string): previous is Diagram =>
  previous !== undefined &&
  previous.render_status === "error" &&
  previous.format === part.format &&
  previous.source_hash === part.source_hash &&
  previous.error === error

const storeFiles = async (projectId: string, id: string, compiled: OkCompiled, deps: DiagramServiceDeps) => {
  await deps.store.save(projectId, id, "svg", { data: compiled.svg, contentType: CONTENT_TYPES.svg })
  try {
    await deps.store.save(projectId, id, "png", { data: compiled.png ?? (await deps.renderPng(compiled.source)), contentType: CONTENT_TYPES.png })
  } catch (err) {
    // PNG chỉ phục vụ export; SVG đã có thì hình vẫn hợp lệ
    console.warn(`[diagram] Không render được PNG cho ${id}: ${message(err)}`)
  }
}

/** Sau khi `diagrams[]` đã ghi: lỗi lưu file không làm hỏng dữ liệu đã commit, chỉ báo log. */
const syncFiles = async (
  projectId: string,
  stored: { id: string; compiled: OkCompiled }[],
  removedIds: string[],
  deps: DiagramServiceDeps
) => {
  for (const { id, compiled } of stored) {
    await storeFiles(projectId, id, compiled, deps).catch((err: unknown) =>
      console.error(`[diagram] Không lưu được file cho ${id}: ${message(err)}`)
    )
  }
  for (const id of removedIds) {
    await deps.store.remove(projectId, id).catch((err: unknown) =>
      console.warn(`[diagram] Không xoá được file cũ của ${id}: ${message(err)}`)
    )
  }
}

/** Render một lô target trong MỘT transaction. */
export const renderDiagrams = async (projectId: string, targets: RenderTarget[], options: RenderOptions): Promise<RenderResult> => {
  const deps: DiagramServiceDeps = { ...defaultDeps(), ...options.deps }
  const t0 = Date.now()
  const record = await loadSpine(projectId)
  const spine = stripRecord(record)
  const context = await deps.renderContext(projectId)
  const tLoaded = Date.now()
  const nextId = nextIdFactory(spine.diagrams)
  const byExistingId = new Map(spine.diagrams.map((d) => [d.id, d]))

  const ops: Op[] = []
  const produced: Diagram[] = []
  const rendered: string[] = []
  const removed: string[] = []
  const toStore: { id: string; compiled: OkCompiled }[] = []
  /** Hình vừa chuyển sang lỗi: file cũ không còn đúng. */
  const errored: string[] = []

  for (const target of targets) {
    options.onProgress?.()
    const existing = spine.diagrams.filter((d) => sameTarget(d, target)).sort((a, b) => (a.id < b.id ? -1 : 1))
    // FLF-441: loại sơ đồ dự án không cần ⇒ không vẽ; hình cũ (nếu có) bị gỡ như khi chia hình đổi
    const parts = excludedDiagramKind(context, target.kind)
      ? []
      : target.kind === "screen_layout" && target.owner_id
        ? await screenLayoutParts({
            projectId,
            userId: options.userId ?? options.by,
            spine,
            screenId: target.owner_id,
            context,
            existing,
            force: options.force ?? false,
            specOnly: options.specOnly ?? false,
            drawLayout: deps.drawLayout,
            loadOriginal: deps.loadOriginal,
            onDrawn: options.onLayoutDrawn
          })
        : renderKind(spine, target.kind, target.owner_id, context)
    if (parts === null) {
      produced.push(...existing)
      continue
    }
    if (options.svgOnly && parts.some((p) => p.format !== "svg")) {
      produced.push(...existing)
      continue
    }
    const ids = assignPartIds(target.kind, existing, parts, nextId)

    for (const [i, part] of parts.entries()) {
      const id = ids[i]
      const previous = byExistingId.get(id)
      if (options.onlyIds && !options.onlyIds.has(id)) {
        if (previous) produced.push(previous)
        continue
      }
      if (unchanged(previous, part, options.force ?? false)) {
        produced.push(previous)
        continue
      }

      let compiled: Compiled
      if (part.format === "svg") {
        compiled = await compileSvg(part, deps)
        if (!compiled.ok && sameError(previous, part, compiled.error)) {
          produced.push(previous)
          continue
        }
      } else compiled = await compileWithFix(part.kind, part.source, deps)
      const diagram: Diagram = {
        id,
        kind: part.kind,
        format: part.format,
        source: compiled.source,
        section: part.section,
        owner_kind: part.owner_kind,
        owner_id: part.owner_id,
        render_status: compiled.ok ? "ok" : "error",
        ...(compiled.ok ? {} : { error: compiled.error }),
        source_hash: part.source_hash,
        rendered_at: deps.now().toISOString()
      }
      if (compiled.ok) toStore.push({ id, compiled })
      // svg lỗi giữ file cũ: lỗi do dữ liệu, bản `ok` trước đó (step-runner khôi phục) vẫn cần ảnh
      else if (previous && part.format === "puml") errored.push(id)

      ops.push(previous ? { op: "set", path: `diagrams[id=${id}]`, value: diagram, reason: "render" } : { op: "add", path: "diagrams[]", value: diagram, reason: "render" })
      produced.push(diagram)
      rendered.push(id)
    }

    for (const old of existing) {
      if (ids.includes(old.id) || options.onlyIds) continue
      ops.push({ op: "remove", path: `diagrams[id=${old.id}]`, reason: "render: diagram split changed" })
      removed.push(old.id)
    }
  }

  if (ops.length === 0) return { spine_version: record.spine_version, diagrams: produced, rendered, removed }

  const tCompiled = Date.now()
  const result = await applyTransaction(projectId, {
    base_version: record.spine_version,
    ops,
    by: options.by,
    reason: "render",
    step_id: options.step_id ?? null
  })
  const tTxn = Date.now()
  await syncFiles(projectId, toStore, [...removed, ...errored], deps)
  // Đo thời gian từng pha: lượt vẽ cả bộ từng mất 79 giây mà không biết tốn ở đâu
  console.info(`[diagram] render ${rendered.length} hình (project ${projectId}, by ${options.by}): load ${tLoaded - t0}ms, compile ${tCompiled - tLoaded}ms, txn ${tTxn - tCompiled}ms, files ${Date.now() - tTxn}ms`)
  return { spine_version: result.spine_version, diagrams: produced, rendered, removed }
}

/**
 * Đổi theme mockup (FLF-410): vẽ lại mọi `screen_layout` đang có từ spec đã lưu — không gọi model, không credit. Màn chưa
 * có spec (bảng function, wireframe Salt cũ) giữ nguyên tới lượt vẽ kế tiếp.
 */
export const redrawScreenLayoutsFromSpec = async (projectId: string, options: Omit<RenderOptions, "specOnly" | "force">): Promise<RenderResult> => {
  const spine = stripRecord(await loadSpine(projectId))
  const owners = [...new Set(spine.diagrams.filter((d) => d.kind === "screen_layout" && d.owner_id).map((d) => d.owner_id as string))]
  return renderDiagrams(
    projectId,
    owners.map((id) => ({ kind: "screen_layout" as const, owner_id: id })),
    // force: vẽ lại cả hình chưa stale (renderer đổi khung / lề) — specOnly bảo đảm không gọi model
    { ...options, specOnly: true, force: true, deps: { ...options.deps, drawLayout: noAiLayout } }
  )
}

/**
 * Vẽ đúng các hình có id trong danh sách (nút "Vẽ lại tất cả" ở Kiểm & chốt gửi cả lô một lần). Hình khác cùng loại giữ
 * nguyên, không compile lại, không bị gỡ. Id lạ bị bỏ qua (nằm trong `skipped`). PlantUML không phản hồi ⇒ hình PlantUML
 * trong danh sách không vẽ (tránh ghi `render_error` chỉ vì môi trường), id của chúng nằm trong `skipped` kèm log.
 */
export const renderDiagramsByIds = async (projectId: string, ids: readonly string[], options: RenderOptions): Promise<RenderResult> => {
  const spine = stripRecord(await loadSpine(projectId))
  const known = spine.diagrams.filter((d) => ids.includes(d.id))
  const unknown = ids.filter((id) => !known.some((d) => d.id === id))
  const needsPlantUml = known.filter((d) => !isSvgTarget(targetOfDiagram(d)))
  const plantUmlUp = needsPlantUml.length === 0 || (await plantUmlAvailable())
  const skippedPuml = plantUmlUp ? [] : needsPlantUml.map((d) => d.id)
  if (skippedPuml.length) console.warn(`[diagram] PlantUML không phản hồi sau ${PLANTUML_PROBE.attempts} lần dò - bỏ ${skippedPuml.length} hình PlantUML (${skippedPuml.join(", ")}) (by ${options.by})`)
  const wanted = new Set(known.map((d) => d.id).filter((id) => !skippedPuml.includes(id)))
  const seen = new Set<string>()
  const targets = known
    .filter((d) => wanted.has(d.id))
    .map(targetOfDiagram)
    .filter((t) => {
      const key = `${t.kind}|${MULTI_OWNER_KINDS.has(t.kind) ? "" : (t.owner_id ?? "")}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  const result = targets.length
    ? await renderDiagrams(projectId, targets, { ...options, onlyIds: wanted })
    : { spine_version: spine.spine_version, diagrams: spine.diagrams, rendered: [], removed: [] }
  return { ...result, skipped: [...skippedPuml, ...unknown] }
}

export const renderDiagram = (projectId: string, kind: DiagramKind, ownerId: string | null, options: RenderOptions) =>
  renderDiagrams(projectId, [{ kind, owner_id: ownerId }], options)

/** 4 hình cố định + wireframe cho mọi màn `signed_off`. */
export const renderAll = async (projectId: string, options: RenderOptions): Promise<RenderResult> => {
  const record = await loadSpine(projectId)
  return renderDiagrams(projectId, allTargets(stripRecord(record)), options)
}

/**
 * Dò PlantUML trước lượt vẽ lại tự động. BE có thể đang bận (ghi CR 100 giây, request khác 15–23 giây) nên một lần dò
 * 1,5 giây hết giờ dù PlantUML vẫn chạy ⇒ dò lại vài lần, timeout dài hơn, trước khi coi là tắt.
 */
export const PLANTUML_PROBE = { attempts: 3, timeoutMs: 5000, gapMs: 1000 }

const plantUmlAvailable = async (): Promise<boolean> => {
  for (let attempt = 1; attempt <= PLANTUML_PROBE.attempts; attempt++) {
    if (await isPlantUmlReachable(PLANTUML_PROBE.timeoutMs)) return true
    if (attempt < PLANTUML_PROBE.attempts && PLANTUML_PROBE.gapMs > 0) await new Promise((resolve) => setTimeout(resolve, PLANTUML_PROBE.gapMs))
  }
  return false
}

/** Hình PlantUML đã vẽ mà dữ liệu nguồn lệch — đúng tập bị bỏ khi PlantUML tắt. Báo log để không bỏ lặng lẽ. */
const skippedPlantUml = (spine: Spine, context: RenderContext, by: string): string[] => {
  const ids = staleRenderedDiagrams(spine, context)
    .filter((d) => !isSvgTarget(targetOfDiagram(d)))
    .map((d) => d.id)
  console.warn(`[diagram] PlantUML không phản hồi sau ${PLANTUML_PROBE.attempts} lần dò - bỏ ${ids.length} hình PlantUML${ids.length ? ` (${ids.join(", ")})` : ""} (by ${by})`)
  return ids
}

/** FLF-493: kind vẽ bằng SVG tự dựng (không cần PlantUML). */
const isSvgTarget = (t: RenderTarget): boolean => DIAGRAM_ENGINES[t.kind].startsWith("svg@")

/**
 * Vẽ lại mọi diagram khi PlantUML có mặt. Không có (dev/test, sự cố) ⇒ chỉ vẽ target SVG (mockup, use case, ERD…), bỏ
 * target PlantUML (sequence, deployment) thay vì ghi hàng loạt `render_error`; không còn target nào ⇒ `null`.
 * Lỗi vẽ chỉ ghi log — không chặn việc gọi (finalize import, ghi CR). Hình vẫn lệch thì cờ `diagram_stale` báo.
 */
export const renderAllIfAvailable = async (projectId: string, options: RenderOptions): Promise<RenderResult | null> => {
  try {
    if (await plantUmlAvailable()) return await renderAll(projectId, options)
    const spine = stripRecord(await loadSpine(projectId))
    const skipped = skippedPlantUml(spine, await loadRenderContext(projectId), options.by)
    // Màn chưa từng có mockup: bỏ — vẽ mới cần một lượt model mỗi màn (chậm, tốn credit) và rơi về bảng PlantUML khi model lỗi.
    // Mockup đã có thì vẽ lại được (đúng ý FLF-493: mockup lệch dữ liệu); màn mới đã có `renderChangedIfAvailable`.
    const targets = allTargets(spine).filter((t) => isSvgTarget(t) && (t.kind !== "screen_layout" || spine.diagrams.some((d) => sameTarget(d, t))))
    if (targets.length === 0) return skipped.length ? { spine_version: spine.spine_version, diagrams: [], rendered: [], removed: [], skipped } : null
    return { ...(await renderDiagrams(projectId, targets, { ...options, svgOnly: true })), skipped }
  } catch (err) {
    console.warn(`[diagram] vẽ lại diagram lỗi (project ${projectId}, by ${options.by}): ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/**
 * FLF-311: sau lô sửa thêm use case / màn — vẽ lại các hình đã vẽ mà dữ liệu nguồn vừa đổi (use case, screen flow…, đúng
 * tập cờ `diagram_stale` bắt) cùng bố cục các màn mới. Không có PlantUML ⇒ chỉ vẽ target SVG (FLF-493); không còn gì để vẽ hoặc lỗi ⇒ `null`, lượt sửa vẫn thành công
 * (cờ `diagram_stale` còn đó, nút "Vẽ lại sơ đồ" như trước).
 */
export const renderChangedIfAvailable = async (projectId: string, newScreenIds: readonly string[], options: RenderOptions): Promise<RenderResult | null> => {
  try {
    const plantUmlUp = await plantUmlAvailable()
    const spine = stripRecord(await loadSpine(projectId))
    const context = await loadRenderContext(projectId)
    const skipped = plantUmlUp ? [] : skippedPlantUml(spine, context, options.by)
    const seen = new Set<string>()
    const targets: RenderTarget[] = [
      ...staleRenderedDiagrams(spine, context).map(targetOfDiagram),
      ...newScreenIds.map((id) => ({ kind: "screen_layout" as const, owner_id: id }))
    ].filter((t) => {
      const key = `${t.kind}|${t.owner_id ?? ""}`
      if (seen.has(key)) return false
      seen.add(key)
      if (plantUmlUp) return true
      // PlantUML tắt: chỉ target SVG; mockup màn chưa từng có hình thì bỏ (như renderAllIfAvailable) — vẽ mới cần một lượt
      // model mỗi màn (chậm, tốn credit), trước FLF-493 đường này không vẽ gì. Màn mới vẽ khi có PlantUML hoặc nút "Vẽ lại".
      return isSvgTarget(t) && (t.kind !== "screen_layout" || spine.diagrams.some((d) => sameTarget(d, t)))
    })
    if (targets.length === 0) return skipped.length ? { spine_version: spine.spine_version, diagrams: [], rendered: [], removed: [], skipped } : null
    const result = await renderDiagrams(projectId, targets, plantUmlUp ? options : { ...options, svgOnly: true })
    return skipped.length ? { ...result, skipped } : result
  } catch (err) {
    console.warn(`[diagram] vẽ lại sau lô sửa lỗi (project ${projectId}, by ${options.by}): ${err instanceof Error ? err.message : String(err)}`)
    return null
  }
}

/** Hình cần vẽ lại: hash chưa tính hoặc lệch `source_fields` hiện tại. */
export const staleDiagrams = (spine: Spine, context: RenderContext = {}): Diagram[] =>
  spine.diagrams.filter((d) => UNHASHED_SOURCE_HASHES.has(d.source_hash) || d.source_hash !== renderedDiagramHash(spine, d, undefined, context))

/**
 * Hình ĐÃ vẽ thành công nhưng dữ liệu nguồn đã đổi sau đó — đúng tập hợp mà luật cờ `diagram_stale` bắt.
 * Khác `staleDiagrams` ở chỗ bỏ qua hình chưa từng vẽ (hash rỗng/legacy): vẽ lại chúng tự động là đi làm
 * việc của step render, không phải sửa hậu quả của step vừa chạy (FLF-177 BUG-17).
 */
export const staleRenderedDiagrams = (spine: Spine, context: RenderContext = {}): Diagram[] =>
  spine.diagrams.filter((d) => d.render_status === "ok" && !UNHASHED_SOURCE_HASHES.has(d.source_hash) && d.source_hash !== renderedDiagramHash(spine, d, undefined, context))

export const loadDiagramFile = async (
  projectId: string,
  diagramId: string,
  format: DiagramFileFormat,
  store: DiagramFileStore = gridFsDiagramStore
): Promise<StoredDiagramFile> => {
  const file = await store.load(projectId, diagramId, format)
  if (!file) throw new ApiError(404, "Sơ đồ này chưa có file ảnh.", DIAGRAM_NOT_FOUND, { diagram_id: diagramId, format })
  return file
}
