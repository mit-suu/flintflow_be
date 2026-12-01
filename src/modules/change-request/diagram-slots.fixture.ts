/**
 * Dữ liệu dùng chung cho test FLF-511: fixture 19 màn + các chỗ hình use case chia theo tính năng (kiểu file FAP) và một hình
 * phân cấp tác nhân. Chỉ dùng trong test.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { originalDiagramValue } from "../spine/original-diagram.js"
import { spineSchema } from "../spine/spine.schema.js"
import type { CustomBlock, OriginalDiagramRole, Spine } from "../spine/spine.types.js"

const dir = path.dirname(fileURLToPath(import.meta.url))
export const FULL: Spine = spineSchema.parse(JSON.parse(fs.readFileSync(path.resolve(dir, "../../../fixtures/spine-fixture-19-screens.json"), "utf8")))

/** Khối ảnh gốc của một chỗ + đoạn chú thích ngay sau (cách file đặt chú thích). */
export const slotBlocks = (s: Spine, members: string[], caption: string, role: OriginalDiagramRole = "usecase", withMembers = true): CustomBlock[] => [
  {
    kind: "image",
    text: "",
    rows: null,
    image_ref: `word/media/${caption.replace(/\W+/g, "") || "img"}.png`,
    diagram: withMembers ? originalDiagramValue(s, "usecase", null, { members, role }) : { kind: "usecase", source_hash: originalDiagramValue(s, "usecase", null).source_hash }
  },
  ...(caption ? [{ kind: "paragraph" as const, text: caption, rows: null, image_ref: null }] : [])
]

/**
 * CS09 (mục 2.1): hình phân cấp [A01..A04]; CS10 (mục 2.2.1): 4 hình use case theo tính năng —
 * Auth (F1, 4 use case), Dashboard (F2, 4), Workspace (F3, 4), Verification (F4, 6 = hình lớn nhất của file).
 */
export const slotted = (): Spine => {
  const s = structuredClone(FULL)
  s.custom_sections.push(
    { id: "CS09", heading: "2.1", level: 3, blocks: slotBlocks(s, ["A01", "A02", "A03", "A04"], "Actor Hierarchy", "actor_hierarchy"), source: "import" },
    {
      id: "CS10",
      heading: "2.2.1",
      level: 3,
      blocks: [
        ...slotBlocks(s, ["UC01", "UC02", "UC03", "UC04"], "Use Cases - Authentication"),
        ...slotBlocks(s, ["UC05", "UC24", "UC06", "UC07"], "Use Cases - Dashboard"),
        ...slotBlocks(s, ["UC08", "UC09", "UC10", "UC12"], "Use Cases - Workspace"),
        ...slotBlocks(s, ["UC11", "UC23", "UC13", "UC14", "UC15", "UC16"], "Use Cases - Verification")
      ],
      source: "import"
    }
  )
  return s
}

/** Use case mới của một tính năng (qua function `fn` đã có), dùng tác nhân A01. */
export const newUseCase = (id: string, fn: string, extra: Partial<Spine["use_cases"][number]> = {}): Spine["use_cases"][number] => ({
  id,
  name: `New ${id}`,
  actor_ids: ["A01"],
  function_ids: [fn],
  description: "",
  includes: [],
  extends: [],
  ...extra
})

/** Op `add` một use case. */
export const addUc = (uc: Spine["use_cases"][number]) => ({ op: "add", path: "use_cases[]", value: uc })
