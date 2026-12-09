/**
 * Sơ đồ gốc của người dùng (mode 1 v3 §4.13). Hàm thuần.
 * Người dùng upload SRS có sẵn hình (vẽ tay bằng draw.io…): I-4 đọc hình lấy dữ liệu vào Spine, còn **hình giữ y nguyên**
 * trong tài liệu (khối ảnh của phần nối, `custom_sections[].blocks[].diagram`). PlantUML cùng loại không in ra cho tới khi
 * một CR được duyệt bỏ ảnh gốc — lúc đó bản render tự hiện sơ đồ FlintFlow vẽ từ Spine.
 *
 * FLF-390: `sequence` (của một function) và `activity` (của một use case) là sơ đồ **của một phần tử** (`owner_id`): mỗi chủ
 * một hình, nên hình gốc chỉ ẩn hình FlintFlow cùng loại CỦA chủ đó (khoá `<kind>@<owner>`), dữ liệu của hình là của chủ đó.
 */

import { createHash } from "node:crypto"
import { computeSourceHash, stableStringify } from "./source-hash.js"
import type { CustomBlock, Diagram, OriginalDiagram, OriginalDiagramKind, OriginalDiagramRole, Spine } from "./spine.types.js"

export const ORIGINAL_DIAGRAM_KINDS: readonly OriginalDiagramKind[] = ["context", "usecase", "screen_flow", "erd", "sequence", "activity", "deployment"]

/** Loại sơ đồ gốc gắn với một phần tử (mỗi chủ một hình): `sequence` ↔ function, `activity` ↔ use case. */
export const OWNER_DIAGRAM_KINDS: ReadonlySet<OriginalDiagramKind> = new Set<OriginalDiagramKind>(["sequence", "activity"])

export const isOriginalDiagramKind = (kind: string): kind is OriginalDiagramKind => (ORIGINAL_DIAGRAM_KINDS as readonly string[]).includes(kind)

/** Section FPT in sơ đồ loại đó (`section-renderer.ts`). `sequence` ⇒ `function:` + id function (xem `originalSectionOf`). */
export const ORIGINAL_DIAGRAM_SECTION: Readonly<Record<OriginalDiagramKind, string>> = {
  context: "fixed:1",
  usecase: "fixed:2.2.1",
  screen_flow: "fixed:3.1.1",
  erd: "fixed:3.1.5",
  sequence: "function:",
  activity: "fixed:2.2.2",
  deployment: "fixed:4.1"
}

/** Section của sơ đồ gốc (cờ, vị trí CR): `sequence` ⇒ mục của function chủ; `activity` ⇒ đặc tả use case; còn lại theo loại. */
export const originalSectionOf = (d: Pick<OriginalDiagram, "kind" | "owner_id">): string =>
  d.kind === "sequence" ? `function:${d.owner_id ?? ""}` : ORIGINAL_DIAGRAM_SECTION[d.kind]

/** Mảng Spine chứa chủ của sơ đồ gắn phần tử. */
export const OWNER_COLLECTION: Readonly<Partial<Record<OriginalDiagramKind, "functions" | "use_cases">>> = { sequence: "functions", activity: "use_cases" }

/**
 * Phần Spine mà sơ đồ loại đó vẽ ra (nới hơn `sourceProjection` một chút — chỉ dùng để **gợi** vị trí CR; quyết định vẽ
 * lại hay không vẫn theo hash). `project` = phần tử `project` (tên hệ thống trên hình).
 */
export const ORIGINAL_DIAGRAM_DATA: Readonly<Record<OriginalDiagramKind, readonly string[]>> = {
  context: ["project", "actors", "use_cases"],
  usecase: ["project", "actors", "use_cases"],
  screen_flow: ["screens", "actors", "roles", "permissions", "functions", "use_cases"],
  erd: ["entities"],
  sequence: ["functions", "actors"],
  activity: ["use_cases", "actors"],
  deployment: ["deployment_nodes", "deployment_links"]
}

export const ORIGINAL_DIAGRAM_LABELS: Readonly<Record<OriginalDiagramKind, string>> = {
  context: "Sơ đồ ngữ cảnh",
  usecase: "Sơ đồ use case",
  screen_flow: "Sơ đồ luồng màn hình",
  erd: "Sơ đồ quan hệ thực thể",
  sequence: "Sơ đồ tuần tự",
  activity: "Sơ đồ hoạt động",
  deployment: "Sơ đồ triển khai"
}

/** Khoá ẩn / giữ của một sơ đồ gốc: loại gắn function ⇒ `<kind>@<owner>`, loại còn lại ⇒ `<kind>`. */
export const originalKey = (kind: string, ownerId: string | null | undefined): string => (OWNER_DIAGRAM_KINDS.has(kind as OriginalDiagramKind) ? `${kind}@${ownerId ?? ""}` : kind)

/** Khoá của một hình FlintFlow trong `diagrams[]` (so với `keptOriginalKinds`). */
export const diagramKey = (d: Pick<Diagram, "kind" | "owner_id">): string => originalKey(d.kind, d.owner_id)

/**
 * FLF-511: phạm vi của MỘT chỗ hình gốc — chỉ các phần tử trong `members`. Không có `members` (hình import trước FLF-511,
 * hoặc ảnh chưa đọc được) ⇒ không có phạm vi, hash theo cả loại như §4.13.
 */
export interface DiagramScope {
  members: readonly string[]
  role?: OriginalDiagramRole
}

const byId = <T extends { id: string }>(items: readonly T[]): T[] => [...items].sort((a, b) => a.id.localeCompare(b.id))

/**
 * Dữ liệu vẽ lên MỘT hình use case / phân cấp tác nhân:
 * - `usecase`: tên hệ thống, use case trong `members`, actor mà chúng dùng (và actor nằm sẵn trong `members`), include /
 *   extend giữa các use case trong `members`;
 * - `actor_hierarchy`: actor trong `members` với `name`, `kind`, `parent_id`.
 */
const scopedProjection = (spine: Spine, scope: DiagramScope): unknown => {
  const members = new Set(scope.members)
  if (scope.role === "actor_hierarchy") {
    return {
      role: "actor_hierarchy",
      actors: byId(spine.actors.filter((a) => members.has(a.id))).map(({ id, name, kind, parent_id }) => ({ id, name, kind, parent_id: parent_id ?? undefined }))
    }
  }
  const useCases = byId(spine.use_cases.filter((u) => members.has(u.id)))
  const actorIds = new Set([...spine.actors.filter((a) => members.has(a.id)).map((a) => a.id), ...useCases.flatMap((u) => u.actor_ids)])
  const inScope = (ids: readonly string[]): string[] => ids.filter((x) => members.has(x))
  return {
    role: "usecase",
    system_name: spine.project.system_name?.trim() || undefined,
    actors: byId(spine.actors.filter((a) => actorIds.has(a.id))).map(({ id, name, kind, parent_id }) => ({ id, name, kind, parent_id: parent_id ?? undefined })),
    use_cases: useCases.map(({ id, name, actor_ids, includes, extends: ext }) => ({ id, name, actor_ids, includes: inScope(includes), extends: inScope(ext) }))
  }
}

/**
 * Hash dữ liệu mà sơ đồ loại đó thể hiện — cùng hàm `diagram_stale` dùng cho hình PlantUML. FLF-511: có `scope.members` thì
 * chỉ tính trên phần tử của chỗ đó, nên đổi use case của chỗ khác không làm hình này lệch.
 */
export const originalDiagramHash = (spine: Spine, kind: OriginalDiagramKind, ownerId: string | null = null, scope?: DiagramScope): string =>
  scope && scope.members.length > 0 && kind === "usecase"
    ? createHash("sha256").update(stableStringify(scopedProjection(spine, scope))).digest("hex")
    : computeSourceHash(spine, { kind, owner_id: OWNER_DIAGRAM_KINDS.has(kind) ? ownerId : null })

/** Phạm vi của một khối ảnh gốc (`null` ⇒ hash theo cả loại). */
export const scopeOf = (diagram: Pick<OriginalDiagram, "kind" | "members" | "role">): DiagramScope | undefined =>
  diagram.members && diagram.members.length > 0 ? { members: diagram.members, ...(diagram.role ? { role: diagram.role } : {}) } : undefined

/** Chữ ký thêm (FLF-511) khi ghi `diagram` lên khối ảnh gốc. */
export interface DiagramExtras {
  members?: readonly string[]
  role?: OriginalDiagramRole
  caption?: string
}

/** Giá trị `diagram` ghi lên khối ảnh gốc. `extras.members` có ⇒ hash theo phạm vi của chỗ. */
export const originalDiagramValue = (spine: Spine, kind: OriginalDiagramKind, ownerId: string | null = null, extras: DiagramExtras = {}): OriginalDiagram => {
  const members = extras.members && extras.members.length > 0 ? [...extras.members] : undefined
  const scope = members ? { members, ...(extras.role ? { role: extras.role } : {}) } : undefined
  return {
    kind,
    ...(OWNER_DIAGRAM_KINDS.has(kind) ? { owner_id: ownerId } : {}),
    source_hash: originalDiagramHash(spine, kind, ownerId, scope),
    ...(members ? { members } : {}),
    ...(extras.role ? { role: extras.role } : {}),
    ...(extras.caption ? { caption: extras.caption } : {})
  }
}

export const originalDiagramOf = (block: CustomBlock): OriginalDiagram | null => (block.kind === "image" && block.image_ref && block.diagram ? block.diagram : null)

export interface KeptOriginalDiagram {
  custom_id: string
  block_index: number
  diagram: OriginalDiagram
  caption: string
}

/** Mọi sơ đồ gốc còn nằm trong tài liệu. */
export const keptOriginalDiagrams = (spine: Pick<Spine, "custom_sections">): KeptOriginalDiagram[] =>
  spine.custom_sections.flatMap((c) =>
    c.blocks.flatMap((b, block_index) => {
      const diagram = originalDiagramOf(b)
      return diagram ? [{ custom_id: c.id, block_index, diagram, caption: b.text.trim() }] : []
    })
  )

/**
 * Khoá (`originalKey`) của sơ đồ còn hình gốc ⇒ bản render không in hình FlintFlow cùng khoá (tránh hai hình cho một sơ đồ).
 * So hình trong `diagrams[]` bằng `diagramKey`.
 */
export const keptOriginalKinds = (spine: Pick<Spine, "custom_sections">): Set<string> =>
  new Set(keptOriginalDiagrams(spine).map((k) => originalKey(k.diagram.kind, k.diagram.owner_id)))

/** Hình gốc không còn khớp dữ liệu hiện tại (dữ liệu đổi mà hình vẫn là ảnh của người dùng). Có `members` ⇒ chỉ xét chỗ này. */
export const isOriginalStale = (spine: Spine, diagram: OriginalDiagram): boolean =>
  originalDiagramHash(spine, diagram.kind, diagram.owner_id ?? null, scopeOf(diagram)) !== diagram.source_hash

// ─── FLF-511: chỗ hình gốc ────────────────────────────────────────────

/** Chú thích khớp hình phân cấp tác nhân (cho khối cũ chưa có `role`). */
export const ACTOR_HIERARCHY_CAPTION = /actor hierarchy|phân cấp (tác nhân|actor)/i

/** Một chỗ hình gốc trong tài liệu (hình use case hoặc hình phân cấp tác nhân). */
export interface OriginalSlot {
  /** Khoá chỗ `<custom_id>:<thứ tự>` — dùng làm `Diagram.owner_id` của hình vẽ thay chỗ này (`owner_kind = original_slot`). */
  key: string
  customId: string
  /** Thứ tự (từ 0) của khối ảnh có `diagram` trong mục riêng đó — không đổi khi CR bỏ chú thích. */
  ordinal: number
  /** Vị trí khối trong `custom_sections[].blocks`. */
  blockIndex: number
  kind: OriginalDiagramKind
  role: OriginalDiagramRole
  caption: string
  /** `null` ⇒ khối import trước FLF-511, không biết hình chứa phần tử nào. */
  members: string[] | null
  /** Ảnh gốc còn trong khối (`image_ref`); `null` ⇒ khối chỉ còn là chỗ đặt hình vẽ lại. */
  imageRef: string | null
}

export const OWNER_KIND_ORIGINAL_SLOT = "original_slot"

/** Khoá chỗ: `<custom_id>:<thứ tự>`. */
export const slotKey = (customId: string, ordinal: number): string => `${customId}:${ordinal}`

/** Chú thích của khối: `diagram.caption` nếu có, không thì đoạn ngắn ngay sau khối ảnh (cách file đặt chú thích). */
const captionOfBlock = (blocks: readonly CustomBlock[], index: number): string => {
  const own = blocks[index].diagram?.caption?.trim()
  if (own) return own
  const next = blocks[index + 1]
  return next && next.kind === "paragraph" && next.text.trim().length > 0 && next.text.trim().length <= 200 ? next.text.trim() : ""
}

/**
 * Mọi chỗ hình gốc loại `usecase` (kể cả khối đã bị CR bỏ ảnh và chỉ còn là chỗ đặt hình), theo thứ tự xuất hiện trong
 * `custom_sections`. Hàm thuần — renderer, render tài liệu và CR dùng chung.
 */
export const originalSlots = (spine: Pick<Spine, "custom_sections">, kind: OriginalDiagramKind = "usecase"): OriginalSlot[] =>
  spine.custom_sections.flatMap((c) => {
    let ordinal = -1
    return c.blocks.flatMap((b, blockIndex): OriginalSlot[] => {
      if (b.kind !== "image" || !b.diagram) return []
      ordinal += 1
      if (b.diagram.kind !== kind) return []
      const caption = captionOfBlock(c.blocks, blockIndex)
      const role: OriginalDiagramRole = b.diagram.role ?? (ACTOR_HIERARCHY_CAPTION.test(caption) ? "actor_hierarchy" : "usecase")
      return [
        {
          key: slotKey(c.id, ordinal),
          customId: c.id,
          ordinal,
          blockIndex,
          kind,
          role,
          caption,
          members: b.diagram.members && b.diagram.members.length > 0 ? [...b.diagram.members] : null,
          imageRef: b.image_ref ?? null
        }
      ]
    })
  })

/** Caption chỉ loại sơ đồ (FLF-361) — thứ tự quan trọng: "Use Cases — Screen flow" vẫn là use case. */
const KIND_CAPTION: readonly (readonly [OriginalDiagramKind, RegExp])[] = [
  ["sequence", /sequence|tuần tự/i],
  ["activity", /activity|hoạt động|luồng xử lý/i],
  ["deployment", /deployment|triển khai/i],
  ["usecase", /use[\s-]?cases?/i],
  ["screen_flow", /screens?[\s-]?flow|navigation|luồng màn/i],
  ["erd", /\berd\b|entity[\s-]?relationship|class diagram|data model|quan hệ thực thể/i],
  ["context", /context|ngữ cảnh/i]
]

/** Caption nói là hình khác (ảnh màn hình, state machine…) ⇒ không suy loại theo mục. */
const OTHER_CAPTION = /(layout|screenshot|screen shot|mock-?up|wireframe|prototype|giao diện|state machine|component)/i

/**
 * FLF-361: loại sơ đồ của ảnh gốc **chưa đọc được** (EMF / AI quá tải) — theo caption, không có thì theo mục FPT thường
 * in sơ đồ đó (`ORIGINAL_DIAGRAM_SECTION`). Không suy được ⇒ null. Dùng để vẫn ẩn PlantUML cùng loại (tránh hai hình).
 * `sequence` chỉ suy được trong mục của một function (người gọi lấy chủ từ mục); `activity` không suy (không biết use case chủ).
 */
export const inferDiagramKind = (sectionId: string | null, caption: string): OriginalDiagramKind | null => {
  const byCaption = KIND_CAPTION.find(([, re]) => re.test(caption))
  if (byCaption) {
    if (byCaption[0] === "activity") return null
    return byCaption[0] === "sequence" && !sectionId?.startsWith("function:") ? null : byCaption[0]
  }
  if (OTHER_CAPTION.test(caption) || !sectionId) return null
  return ORIGINAL_DIAGRAM_KINDS.find((k) => !OWNER_DIAGRAM_KINDS.has(k) && ORIGINAL_DIAGRAM_SECTION[k] === sectionId) ?? null
}

/** Chủ (function) của sơ đồ gốc loại gắn function nằm trong mục `sectionId` (`function:<id>`), không có ⇒ null. */
export const ownerOfSection = (sectionId: string | null | undefined): string | null => (sectionId?.startsWith("function:") ? sectionId.slice("function:".length) : null)

/** Chú thích ảnh gốc loại ERD là class diagram — import xếp "class diagram / class model" chung loại `erd` (`KIND_CAPTION`). */
const CLASS_CAPTION = /class\s*(diagram|model)|sơ đồ lớp|biểu đồ lớp|lược đồ lớp/i

/**
 * FLF-511: loại sơ đồ mỗi chủ một hình mà file upload đã có, theo nhận diện ảnh gốc lúc import: ảnh gốc `sequence` / `activity`;
 * `class` khi ảnh gốc loại ERD có chú thích là class diagram. Loại có ⇒ FlintFlow vẽ, sửa như thường; không có ⇒ không tự thêm
 * hình cho phần tử của file (`RenderContext.fileDiagramKinds`).
 */
export const fileDiagramKinds = (spine: Pick<Spine, "custom_sections">): string[] => {
  const kinds = new Set<string>()
  for (const kind of ["sequence", "activity"] as const) if (originalSlots(spine, kind).length > 0) kinds.add(kind)
  if (originalSlots(spine, "erd").some((s) => CLASS_CAPTION.test(s.caption))) kinds.add("class")
  return [...kinds].sort()
}
