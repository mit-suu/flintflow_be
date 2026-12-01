/**
 * FLF-511 — hình gốc theo từng chỗ, trên Mongo + GridFS thật, AI giả.
 * File upload có HAI ảnh use case, mỗi ảnh một nhóm (chú thích "Use Cases - Account" / "Use Cases - Login") ⇒ mỗi ảnh là một
 * chỗ riêng mang `members`. CR chỉ đổi use case của một nhóm ⇒ chỉ chỗ đó vào CR, hình kia giữ ảnh gốc và không bị cờ "lệch".
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import { seedFixture } from "../../setup.js"
import { mockOverrides } from "../../helpers/mock-llm.js"
import { CR_BODY, detail, prompts, resetCrMock } from "../../helpers/mode1-cr-p4.js"
import { createMode1Project, fakeCrClarify, fakeMode1, mode1Api, promptLocations } from "../../helpers/mode1.js"
import { makeSrsDocx } from "../../../src/modules/import/testing/srs-fixture.js"
import { DocxPackage } from "../../../src/modules/docx-ooxml/index.js"
import { docFileStore } from "../../../src/modules/doc-version/doc-file.store.js"
import { DocVersion } from "../../../src/modules/doc-version/doc-version.model.js"
import { buildPlaceholderPng } from "../../../src/modules/render/diagram-placeholder.js"
import { clearImportMediaCache } from "../../../src/modules/render/import-media.js"
import * as spineRepository from "../../../src/modules/spine/spine.repository.js"
import { originalSlots } from "../../../src/modules/spine/original-diagram.js"

const PNG_ACCOUNT = buildPlaceholderPng(12, 7, 0x40)
const PNG_LOGIN = buildPlaceholderPng(14, 9, 0x90)
const CAPTION_ACCOUNT = "Use Cases - Account"
const CAPTION_LOGIN = "Use Cases - Login"
const NEW_NAME = "Sign In"

/** Ảnh đọc được: mỗi ảnh một use case của bảng (khoá `UC-01` / `UC-02`). */
const diagramRoute = (prompt: string): string | undefined => {
  if (!prompt.includes("# Read Diagram Image")) return undefined
  const section = /Section \(registry id\): (\S+)/.exec(prompt)?.[1] ?? "fixed:2.2.1"
  const block = /Image block: \[(B\d{4,})\]/.exec(prompt)?.[1] ?? "B0001"
  const useCase = (key: string, name: string) => ({ entity: "use_cases", key, value: { name, actor_ids: ["Learner"] }, confidence: 0.6, field_confidence: {}, source_block_ids: [block] })
  const items = prompt.includes(CAPTION_ACCOUNT) ? [useCase("UC-01", "Register account")] : prompt.includes(CAPTION_LOGIN) ? [useCase("UC-02", "Log in")] : []
  return JSON.stringify({ section_id: section, diagram_kind: items.length ? "usecase" : "other", items, unmapped_block_ids: [] })
}

/** C-2 ⇒ đích UC-02; C-4 đổi tên UC-02, còn lại không liên quan. Vị trí sơ đồ gốc không gửi AI. */
const crRoute = (p: string) => {
  if (p.includes("# CR Clarify")) return fakeCrClarify({ entity_paths: ["use_cases[id=UC-02]"], keywords: [] })(p)
  if (p.includes("# CR Propose"))
    return JSON.stringify({
      locations: promptLocations(p).map((l) =>
        l.path === "use_cases[id=UC-02]"
          ? { location_id: l.location_id, conclusion: "edit", reason: "Rename", spine_ops: [{ op: "set", path: `${l.path}.name`, value: NEW_NAME }] }
          : { location_id: l.location_id, conclusion: "not_related", reason: "Other", spine_ops: [] }
      )
    })
  return undefined
}

beforeEach(() => {
  resetCrMock(crRoute)
  clearImportMediaCache()
  // Đọc ảnh theo chú thích trước, phần còn lại như helper chung
  mockOverrides.next = (p: string) => {
    prompts.push(p)
    return diagramRoute(p) ?? fakeMode1(p) ?? crRoute(p)
  }
})

const importTwoSlots = async () => {
  const seeded = await seedFixture("minimal")
  const projectId = await createMode1Project(seeded)
  const c = mode1Api(seeded, projectId)
  const docx = await makeSrsDocx({
    images: [
      { name: "image1.png", data: PNG_ACCOUNT, caption: CAPTION_ACCOUNT },
      { name: "image2.png", data: PNG_LOGIN, caption: CAPTION_LOGIN }
    ]
  })
  const id = (await c.upload(docx)).body.data.import.id as string
  const fin = await c.extractAndWait(id)
  expect(fin.res.status, JSON.stringify(fin.res.body.error)).toBe(200)
  expect(fin.run?.import.status).toBe("gap_review")
  return { projectId, c }
}

const mediaOf = async (projectId: string, version: string): Promise<Buffer[]> => {
  const v = (await DocVersion.findOne({ projectId, version }).lean())!
  const pkg = await DocxPackage.load(await docFileStore().load(v.file_ref))
  return Promise.all(pkg.partNames().filter((n) => n.startsWith("word/media/")).map(async (n) => (await pkg.binary(n))!))
}

describe("FLF-511 hình gốc theo từng chỗ", () => {
  it("import: mỗi ảnh là một chỗ, mang danh sách use case, chú thích nguyên văn; 0.1 giữ cả hai ảnh gốc", async () => {
    const { projectId } = await importTwoSlots()
    const spine = (await spineRepository.get(projectId))!
    const slots = originalSlots(spine)
    expect(slots.map((s) => s.caption)).toEqual([CAPTION_ACCOUNT, CAPTION_LOGIN])
    expect(slots.map((s) => s.members)).toEqual([["UC-01"], ["UC-02"]])
    expect(slots.map((s) => s.role)).toEqual(["usecase", "usecase"])
    expect(slots.every((s) => s.imageRef !== null)).toBe(true)
    const media = await mediaOf(projectId, "0.1")
    expect(media.some((m) => m.equals(PNG_ACCOUNT))).toBe(true)
    expect(media.some((m) => m.equals(PNG_LOGIN))).toBe(true)
  })

  it("CR đổi tên một use case ⇒ chỉ chỗ của nó vào CR; xem trước theo chỗ; ghi CR ⇒ chỉ hình đó vẽ lại, hình kia giữ ảnh gốc và không lệch", async () => {
    const { projectId, c } = await importTwoSlots()
    const created = await c.post("/change-requests", { title: "Rename login", description: `Rename use case UC-02 to "${NEW_NAME}".`, ...CR_BODY })
    expect(created.status, JSON.stringify(created.body.error)).toBe(201)
    const cr = `/change-requests/${created.body.data.change_request.cr_id as string}`
    detail(await c.post(`${cr}/clarify`))
    const impact = detail(await c.post(`${cr}/impact`))
    // Mỗi ảnh nằm trong một mục riêng (CS01 Account, CS02 Login): chỉ mục của use case bị đổi vào CR, mục kia không vào
    const diagramLocations = impact.locations.filter((l) => l.found_by.includes("diagram"))
    expect(diagramLocations, "chỉ chỗ của use case bị đổi vào CR").toHaveLength(1)
    const diagram = diagramLocations[0]
    expect(diagram.current_text).toContain("image2.png")
    expect(diagram.current_text).not.toContain("image1.png")
    const customId = /\[id=([^\]]+)\]/.exec(diagram.path)![1]

    const proposed = detail(await c.post(`${cr}/propose`))
    const redraw = proposed.locations.find((l) => l.location_id === diagram.location_id)!
    expect(redraw.conclusion).toBe("edit")
    const blocks = (JSON.parse(redraw.proposal!.new_text!) as { blocks: { kind: string; image_ref: string | null }[] }).blocks
    const refs = blocks.filter((b) => b.kind === "image").map((b) => b.image_ref)
    // chỗ Login (UC-02) bị bỏ ảnh gốc, thành chỗ đặt hình vẽ lại
    expect(refs).toEqual([null])
    expect(detail(await c.post(`${cr}/verify`)).change_request.status).toBe("ready_to_submit")

    // Xem trước theo chỗ (#23a, `slot`): ảnh gốc của đúng chỗ Login, và hình sau CR
    const slot = `${customId}:0`
    const original = await c.get(`${cr}/locations/${diagram.location_id}/diagram-preview.png?kind=usecase&variant=original&slot=${encodeURIComponent(slot)}`).buffer(true).parse((res, cb) => {
      const chunks: Buffer[] = []
      res.on("data", (d: Buffer) => chunks.push(d))
      res.on("end", () => cb(null, Buffer.concat(chunks)))
    })
    expect(original.status).toBe(200)
    expect((original.body as Buffer).equals(PNG_LOGIN)).toBe(true)
    const after = await c.get(`${cr}/locations/${diagram.location_id}/diagram-preview.png?kind=usecase&variant=after&slot=${encodeURIComponent(slot)}`)
    expect(after.status, JSON.stringify(after.body)).toBe(200)

    const submitted = detail(await c.post(`${cr}/submit`))
    expect(submitted.change_request.status).toBe("written")

    const spine = (await spineRepository.get(projectId))!
    expect(spine.use_cases.find((u) => u.id === "UC-02")?.name).toBe(NEW_NAME)
    const slots = originalSlots(spine)
    expect(slots.map((s) => s.imageRef)).toEqual(["word/media/image1.png", null])
    expect(slots.map((s) => s.members)).toEqual([["UC-01"], ["UC-02"]])
    // Hình giữ ảnh gốc không bị coi là lệch chỉ vì use case của hình kia đổi tên
    expect(spine.flags.filter((f) => f.rule_id === "original_diagram_stale" && !f.resolved_at)).toEqual([])

    // Hình FlintFlow mang khoá chỗ; tài liệu 0.2 vẫn còn ảnh gốc Account, ảnh gốc Login đã được thay
    expect(spine.diagrams.filter((d) => d.kind === "usecase" && d.owner_kind === "original_slot").map((d) => d.owner_id)).toContain(slot)
    const media = await mediaOf(projectId, "0.2")
    expect(media.some((m) => m.equals(PNG_ACCOUNT))).toBe(true)
    expect(media.some((m) => m.equals(PNG_LOGIN))).toBe(false)
  })
})
