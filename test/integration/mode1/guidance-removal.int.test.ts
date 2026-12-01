/**
 * "Xoá đoạn này" trên cờ Cần xem của đoạn nghi là chữ hướng dẫn của mẫu (BF §3.1.1) và hoàn tác: xoá thật khỏi bản làm việc, file Word và
 * file version mới; sau baseline là thay đổi hệ thống (một version, không CR, không dòng Record of Changes); idempotent; hoàn tác đúng chỗ.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

// recordSystemChange giữ nguyên hành vi thật, chỉ để test ép lỗi một lần
vi.mock("../../../src/modules/doc-version/system-change.service.js", async (orig) => {
  const real = await orig<typeof import("../../../src/modules/doc-version/system-change.service.js")>()
  return { ...real, recordSystemChange: vi.fn(real.recordSystemChange) }
})

// applyTransaction giữ nguyên hành vi thật, chỉ để test ép lỗi / chen một lượt tải tài liệu giữa các bước ghi
vi.mock("../../../src/modules/spine/op-engine.js", async (orig) => {
  const real = await orig<typeof import("../../../src/modules/spine/op-engine.js")>()
  return { ...real, applyTransaction: vi.fn(real.applyTransaction) }
})

import request from "supertest"
import { recordSystemChange } from "../../../src/modules/doc-version/system-change.service.js"
import app from "../../../src/app.js"
import { ChangeRequest } from "../../../src/modules/change-request/change-request.model.js"
import { DocVersion } from "../../../src/modules/doc-version/doc-version.model.js"
import { createMemoryDocFileStore, docFileStore, setDocFileStore } from "../../../src/modules/doc-version/doc-file.store.js"
import { reviewPackageSchema } from "../../../src/modules/doc-version/doc-version.dto.js"
import { DocBlock } from "../../../src/modules/import/doc-block.model.js"
import { TemplateProfile } from "../../../src/modules/import/template-profile.model.js"
import { parseDocument } from "../../../src/modules/import/parse.service.js"
import { makeSrsDocx, SRS_FIXTURE_TEXT } from "../../../src/modules/import/testing/srs-fixture.js"
import { getDocument, listChangesForRecord } from "../../../src/modules/render/assemble.service.js"
import { applyTransaction } from "../../../src/modules/spine/op-engine.js"
import { Spine } from "../../../src/modules/spine/spine.model.js"
import * as spineRepository from "../../../src/modules/spine/spine.repository.js"
import type { Flag } from "../../../src/modules/spine/spine.types.js"
import { mockOverrides, resetMockLlm } from "../../helpers/mock-llm.js"
import { createMode1Project, fakeMode1, mode1Api } from "../../helpers/mode1.js"
import { binary, documentXml } from "../../helpers/mode1-release-p4.js"
import { seedFixture } from "../../setup.js"

const A = "Describe the product vision here in two lines."
const B = "Explain the intended audience of this document."

beforeEach(() => {
  vi.restoreAllMocks()
  resetMockLlm()
  setDocFileStore(createMemoryDocFileStore())
})

/** Project mode 1 import xong (baseline 0.1) với các đoạn thêm ở mục 1 mà AI không chắc là chữ hướng dẫn ⇒ mỗi đoạn một cờ Cần xem. */
const setup = async (texts: string[] = [A]) => {
  const seeded = await seedFixture("minimal", { balance: 1000 })
  const projectId = await createMode1Project(seeded)
  const c = mode1Api(seeded, projectId)
  const uploaded = await c.upload(await makeSrsDocx({ overviewParagraphs: texts }))
  expect(uploaded.status, JSON.stringify(uploaded.body.error)).toBe(201)
  const importId = uploaded.body.data.import.id as string
  const targets = await DocBlock.find({ projectId, text: { $in: texts }, kind: "paragraph" }).sort({ "anchor.ordinal": 1 }).lean()
  await DocBlock.updateMany({ _id: { $in: targets.map((t) => t._id) } }, { $set: { guidance_layer: 4 } })
  mockOverrides.next = (prompt) => {
    const out = fakeMode1(prompt)
    if (!out || !prompt.includes(`Section (registry id): ${targets[0].section_id}`)) return out
    const json = JSON.parse(out) as { guidance_blocks?: unknown[] }
    json.guidance_blocks = targets.map((t) => ({ block_id: t.block_id, is_guidance: true, confidence: 0.4 }))
    return JSON.stringify(json)
  }
  const run = await c.extractAndWait(importId)
  expect(run.res.status, JSON.stringify(run.res.body.error)).toBe(200)
  const flags = (await spineRepository.get(projectId))!.flags
  const flagOf = (blockId: string) => flags.find((f) => f.rule_id === "import_needs_review" && f.target_id === `guidance:${blockId}`)!
  return { seeded, projectId, c, flagA: flagOf(targets[0].block_id), flagB: targets[1] ? flagOf(targets[1].block_id) : null, blocks: targets }
}

type Ctx = Awaited<ReturnType<typeof setup>>

const remove = (c: Ctx["c"], flagId: string) => c.post(`/flags/${flagId}/remove-guidance`)
const revert = (c: Ctx["c"], recordId: string) => c.post(`/guidance-removals/${recordId}/revert`)
const removedRecords = async (projectId: string) => ((await TemplateProfile.findOne({ projectId }).lean())!.removed_blocks ?? [])

/** Đúng payload panel tài liệu của FE dùng: `GET /projects/:id/document?source=draft` (useDocument). */
const paneText = async ({ c }: Pick<Ctx, "c">): Promise<string> => {
  const res = await c.get("/document?source=draft")
  expect(res.status, JSON.stringify(res.body.error)).toBe(200)
  return JSON.stringify(res.body.data.sections)
}
const draftText = async (projectId: string): Promise<string> => JSON.stringify((await getDocument(projectId, "Lumen", { source: "draft" })).sections)
const versionText = async (projectId: string, version: string): Promise<string> =>
  documentXml(await docFileStore().load((await DocVersion.findOne({ projectId, version }).lean())!.file_ref))
const exportedText = async ({ c, seeded }: Pick<Ctx, "c" | "seeded">): Promise<string> => {
  const res = await binary(request(app).get(`${c.base}/export/word?source=draft`).set({ Authorization: `Bearer ${seeded.token}` }))
  return res.status === 200 ? documentXml(res.body as Buffer) : `HTTP ${res.status}`
}

describe("Xoá đoạn này - sau baseline là thay đổi hệ thống", () => {
  it("một version system_change 0.2, không CR, không dòng Record of Changes; đoạn mất khỏi bản làm việc, Word, file 0.2 và còn trong 0.1; gọi lại không sinh version thứ hai", async () => {
    const ctx = await setup()
    const { projectId, c, flagA } = ctx
    expect((await DocVersion.find({ projectId }).lean()).map((v) => v.version)).toEqual(["0.1"])
    expect(await draftText(projectId)).toContain(A)
    expect(await paneText(ctx)).toContain(A)
    const record0 = (await TemplateProfile.findOne({ projectId }).lean())!

    const res = await remove(c, flagA.id)
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.version).toBe("0.2")
    expect(res.body.data.flag.resolved_at).not.toBeNull()
    expect(res.body.data.record_id).toBe((await removedRecords(projectId))[0].id)

    const versions = await DocVersion.find({ projectId }).sort({ version: 1 }).lean()
    expect(versions.map((v) => [v.version, v.kind])).toEqual([["0.1", "imported"], ["0.2", "system_change"]])
    expect(versions[1]).toMatchObject({ based_on: "0.1", cr_ids: [], system_change: { type: "guidance_removal" } })
    expect(versions[1].system_change?.summary).toBe(`Xoá đoạn chữ hướng dẫn của mẫu: "${A}"`)
    expect(await ChangeRequest.countDocuments({ projectId })).toBe(0)
    const document = await getDocument(projectId, "Lumen", { source: "draft" })
    expect(JSON.stringify(document.recordOfChanges)).not.toMatch(/hướng dẫn/)
    expect((await listChangesForRecord(projectId)).filter((r) => r.by.startsWith("system_change:"))).toEqual([])
    const pkg = reviewPackageSchema.parse((await c.get("/review-package")).body.data)
    expect(pkg.change_requests).toEqual([])
    expect(pkg.system_changes.map((s) => [s.version, s.type])).toEqual([["0.2", "guidance_removal"]])

    expect(await draftText(projectId)).not.toContain(A)
    expect(await paneText(ctx)).not.toContain(A)
    expect(await versionText(projectId, "0.2")).not.toContain(A)
    expect(await versionText(projectId, "0.1")).toContain(A)
    expect(await exportedText(ctx)).not.toContain(A)

    // Phần còn lại của file nền nguyên vẹn; id heading / bảng của profile vẫn đúng trên file nền mới (bookmark neo)
    const exported = await exportedText(ctx)
    expect(exported).toContain(SRS_FIXTURE_TEXT.purpose)
    expect(exported).toContain("Internal notes that do not belong to the template.")
    const profile = (await TemplateProfile.findOne({ projectId }).lean())!
    expect(profile.source_file_ref).not.toBe(record0.source_file_ref)
    expect(profile.source_sha256).not.toBe(record0.source_sha256)
    expect(await docFileStore().load(record0.source_file_ref!)).toBeTruthy()
    const parsed = (await parseDocument(await docFileStore().load(profile.source_file_ref!))).blocks
    for (const h of profile.heading_map) expect(parsed.find((b) => b.block_id === h.block_id)?.text.trim(), h.heading_text).toBe(h.heading_text.trim())
    for (const t of profile.table_map) expect(parsed.find((b) => b.block_id === t.block_id)?.kind, t.block_id).toBe("table")

    const again = await remove(c, flagA.id)
    expect(again.status, JSON.stringify(again.body.error)).toBe(200)
    expect(again.body.data.version).toBe("0.2")
    expect(again.body.data.record_id).toBe(res.body.data.record_id)
    expect(await DocVersion.countDocuments({ projectId })).toBe(2)
    expect((await removedRecords(projectId)).filter((r) => r.active)).toHaveLength(1)
  })

  it("hoàn tác: đoạn trở lại đúng chỗ ở version mới, cờ mở lại; gọi lại không sinh version thứ hai", async () => {
    const { projectId, c, flagA } = await setup()
    await remove(c, flagA.id)
    const [record] = await removedRecords(projectId)
    expect(record).toMatchObject({ active: true, container: "segment" })

    const res = await revert(c, record.id)
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.version).toBe("0.3")
    expect(await draftText(projectId)).toContain(A)
    expect(await versionText(projectId, "0.3")).toContain(A)
    expect(await versionText(projectId, "0.2")).not.toContain(A)
    expect((await spineRepository.get(projectId))!.flags.find((f) => f.id === flagA.id)!.resolved_at).toBeNull()
    expect((await revert(c, record.id)).body.data.version).toBe("0.3")
    expect(await DocVersion.countDocuments({ projectId })).toBe(3)
    // Xoá lại sau hoàn tác: bản ghi mới, version kế tiếp
    const redo = await remove(c, flagA.id)
    expect(redo.body.data.version).toBe("0.4")
    expect(await draftText(projectId)).not.toContain(A)
  })

  it("xoá A rồi B rồi hoàn tác A: B vẫn bị xoá, A về đúng chỗ (trước B)", async () => {
    const { projectId, c, flagA, flagB } = await setup([A, B])
    await remove(c, flagA.id)
    await remove(c, flagB!.id)
    const records = await removedRecords(projectId)
    expect(records.map((r) => r.active)).toEqual([true, true])
    expect(await draftText(projectId)).not.toMatch(new RegExp(`${A}|${B}`))

    expect((await revert(c, records[0].id)).status).toBe(200)
    const text = await draftText(projectId)
    expect(text).toContain(A)
    expect(text).not.toContain(B)
    expect(await versionText(projectId, "0.4")).toContain(A)
    expect(await versionText(projectId, "0.4")).not.toContain(B)
    // Hoàn tác nốt B: cả hai về, A trước B như file gốc
    expect((await revert(c, records[1].id)).status).toBe(200)
    const order = (await draftText(projectId))
    expect(order.indexOf(A)).toBeGreaterThan(0)
    expect(order.indexOf(A)).toBeLessThan(order.indexOf(B))
  })

  it("xoá B trước rồi A, hoàn tác A rồi B: thứ tự gốc được giữ", async () => {
    const { projectId, c, flagA, flagB } = await setup([A, B])
    await remove(c, flagB!.id)
    await remove(c, flagA.id)
    const records = await removedRecords(projectId)
    await revert(c, records[0].id)
    expect(await draftText(projectId)).not.toContain(A)
    await revert(c, records[1].id)
    const text = await draftText(projectId)
    expect(text.indexOf(A)).toBeLessThan(text.indexOf(B))
  })
})

describe("Xoá đoạn này - trước baseline và các từ chối", () => {
  it("chưa có baseline: ghi thẳng vào nội dung làm việc, không có DocVersion", async () => {
    const ctx = await setup()
    const { projectId, c, flagA } = ctx
    await DocVersion.deleteMany({ projectId })
    const res = await remove(c, flagA.id)
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.version).toBeNull()
    expect(await DocVersion.countDocuments({ projectId })).toBe(0)
    expect(await draftText(projectId)).not.toContain(A)
    expect(await exportedText(ctx)).not.toContain(A)
  })

  it("cờ không phải đoạn nghi chữ hướng dẫn ⇒ 400 FLAG_NOT_GUIDANCE; cờ không có ⇒ 404", async () => {
    const { projectId, c } = await setup()
    const other = (await spineRepository.get(projectId))!.flags.find((f) => !f.target_id?.startsWith("guidance:"))!
    const res = await remove(c, other.id)
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe("FLAG_NOT_GUIDANCE")
    expect((await remove(c, "FLAG-NOPE")).status).toBe(404)
  })

  it("đoạn trong ô bảng ⇒ 409 GUIDANCE_NOT_REMOVABLE; đã Giữ nguyên ⇒ 409; không version, không đổi file nền", async () => {
    const { projectId, c, flagA } = await setup()
    const profileBefore = (await TemplateProfile.findOne({ projectId }).lean())!
    const cell = (await DocBlock.findOne({ projectId, kind: "table_cell" }).lean())!
    const record = (await spineRepository.get(projectId))!
    const cellFlag: Flag = { ...flagA, id: "FLAG-CELL", target_id: `guidance:${cell.block_id}` }
    await applyTransaction(projectId, { base_version: record.spine_version, ops: [{ op: "add", path: "flags[]", value: cellFlag }], by: "test", step_id: null })
    const res = await remove(c, "FLAG-CELL")
    expect(res.status, JSON.stringify(res.body)).toBe(409)
    expect(res.body.error.code).toBe("GUIDANCE_NOT_REMOVABLE")

    expect((await c.post(`/flags/${flagA.id}/keep-guidance`)).status).toBe(200)
    const kept = await remove(c, flagA.id)
    expect(kept.status).toBe(409)
    expect(kept.body.error.code).toBe("GUIDANCE_NOT_REMOVABLE")
    expect(await DocVersion.countDocuments({ projectId })).toBe(1)
    expect((await TemplateProfile.findOne({ projectId }).lean())!.source_file_ref).toBe(profileBefore.source_file_ref)
  })

  it("đoạn là nguồn duy nhất của phần tử đã đọc (đoạn NFR) ⇒ 409 GUIDANCE_NOT_REMOVABLE", async () => {
    const { projectId, c, flagA } = await setup()
    const nfrBlock = (await DocBlock.findOne({ projectId, section_id: "fixed:4.2.3", kind: "paragraph" }).lean())!
    const record = (await spineRepository.get(projectId))!
    await applyTransaction(projectId, { base_version: record.spine_version, ops: [{ op: "add", path: "flags[]", value: { ...flagA, id: "FLAG-NFR", target_id: `guidance:${nfrBlock.block_id}` } satisfies Flag }], by: "test", step_id: null })
    const res = await remove(c, "FLAG-NFR")
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe("GUIDANCE_NOT_REMOVABLE")
  })

  it("bản nháp đang khoá chờ Lead ⇒ 409 DRAFT_LOCKED, không đổi gì", async () => {
    const { projectId, seeded, c, flagA } = await setup()
    const head = (await spineRepository.get(projectId))!
    await Spine.updateOne({ projectId }, { $set: { baseline_submission: { status: "pending", submitted_by: seeded.userId, submitted_at: new Date().toISOString(), spine_version: head.spine_version, decided_by: null, decided_at: null, reason: null, rejection_comment_ids: [] } } })
    spineRepository.clearReadCache()
    const res = await remove(c, flagA.id)
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe("DRAFT_LOCKED")
    expect(await DocVersion.countDocuments({ projectId })).toBe(1)
    expect(await removedRecords(projectId)).toEqual([])
  })

  it("file nền đã đổi sau lần xoá (đổi mẫu) ⇒ hoàn tác 409 GUIDANCE_REMOVAL_STALE; bản ghi lạ ⇒ 404", async () => {
    const { projectId, c, flagA } = await setup()
    await remove(c, flagA.id)
    const [record] = await removedRecords(projectId)
    await TemplateProfile.updateOne({ projectId }, { $set: { source_sha256: "0".repeat(64) } })
    const res = await revert(c, record.id)
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe("GUIDANCE_REMOVAL_STALE")
    expect((await revert(c, "nope-1")).status).toBe(404)
  })
})

describe("Xoá đoạn này - đoạn nằm ở mục riêng của Spine / nguyên văn chức năng", () => {
  const injectFlag = async (ctx: Ctx, blockId: string, id: string) => {
    const record = (await spineRepository.get(ctx.projectId))!
    await applyTransaction(ctx.projectId, { base_version: record.spine_version, ops: [{ op: "add", path: "flags[]", value: { ...ctx.flagA, id, target_id: `guidance:${blockId}` } satisfies Flag }], by: "test", step_id: null })
  }

  it("mục riêng: khối bỏ khỏi custom_sections, bản in không còn, hoàn tác đặt lại đúng chỗ", async () => {
    const ctx = await setup()
    const note = (await DocBlock.findOne({ projectId: ctx.projectId, text: /^Internal notes/ }).lean())!
    await injectFlag(ctx, note.block_id, "FLAG-NOTE")
    const before = (await spineRepository.get(ctx.projectId))!.custom_sections.find((s) => s.blocks.some((b) => b.text.startsWith("Internal notes")))!
    const res = await remove(ctx.c, "FLAG-NOTE")
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    expect(res.body.data.version).toBe("0.2")
    const after = (await spineRepository.get(ctx.projectId))!.custom_sections.find((s) => s.id === before.id)!
    expect(after.blocks.some((b) => b.text.startsWith("Internal notes"))).toBe(false)
    expect(await draftText(ctx.projectId)).not.toContain("Internal notes that do not belong")
    expect(await versionText(ctx.projectId, "0.2")).not.toContain("Internal notes that do not belong")
    expect((await removedRecords(ctx.projectId))[0]).toMatchObject({ container: "custom", custom_id: before.id })

    const [record] = await removedRecords(ctx.projectId)
    expect((await revert(ctx.c, record.id)).status).toBe(200)
    const restored = (await spineRepository.get(ctx.projectId))!.custom_sections.find((s) => s.id === before.id)!
    expect(restored.blocks).toEqual(before.blocks)
    expect(await draftText(ctx.projectId)).toContain("Internal notes that do not belong")
  })

  it("nguyên văn chức năng: khối bỏ khỏi function_originals, hoàn tác đặt lại đúng chỗ", async () => {
    const ctx = await setup()
    const para = (await DocBlock.findOne({ projectId: ctx.projectId, text: /^The learner enters email/ }).lean())!
    await injectFlag(ctx, para.block_id, "FLAG-FN")
    const before = (await TemplateProfile.findOne({ projectId: ctx.projectId }).lean())!.function_originals.map((f) => f.blocks.map((b) => b.text))
    const res = await remove(ctx.c, "FLAG-FN")
    expect(res.status, JSON.stringify(res.body.error)).toBe(200)
    const during = (await TemplateProfile.findOne({ projectId: ctx.projectId }).lean())!.function_originals.map((f) => f.blocks.map((b) => b.text))
    expect(during.flat()).not.toContain(para.text)
    expect(during.flat().length).toBe(before.flat().length - 1)
    expect(await draftText(ctx.projectId)).not.toContain(para.text)

    const [record] = await removedRecords(ctx.projectId)
    expect(record.container).toBe("function")
    await revert(ctx.c, record.id)
    expect((await TemplateProfile.findOne({ projectId: ctx.projectId }).lean())!.function_originals.map((f) => f.blocks.map((b) => b.text))).toEqual(before)
  })
})

describe("Xoá đoạn này - phục hồi, ghi bù version, Giữ nguyên sau khi xoá", () => {
  const injectNote = async (ctx: Ctx) => {
    const note = (await DocBlock.findOne({ projectId: ctx.projectId, text: /^Internal notes/ }).lean())!
    const record = (await spineRepository.get(ctx.projectId))!
    await applyTransaction(ctx.projectId, { base_version: record.spine_version, ops: [{ op: "add", path: "flags[]", value: { ...ctx.flagA, id: "FLAG-NOTE", target_id: `guidance:${note.block_id}` } satisfies Flag }], by: "test", step_id: null })
  }

  it("tải tài liệu chen vào giữa ghi profile và ghi Spine: panel tài liệu (GET /document) vẫn không còn đoạn sau khi xoá xong", async () => {
    const ctx = await setup()
    const { projectId, c, flagA } = ctx
    const real = (await vi.importActual<typeof import("../../../src/modules/spine/op-engine.js")>("../../../src/modules/spine/op-engine.js")).applyTransaction
    let mid = ""
    vi.mocked(applyTransaction).mockImplementationOnce(async (...args) => {
      // FE nhận thông báo Spine ghi và tải lại tài liệu ngay lúc này
      mid = await paneText(ctx)
      return real(...args)
    })
    expect((await remove(c, flagA.id)).status).toBe(200)
    expect(mid).not.toBe("")
    expect(await paneText(ctx)).not.toContain(A)
    expect(await draftText(projectId)).not.toContain(A)
    // Hoàn tác cũng không để bản dựng cũ nằm lại
    const [record] = await removedRecords(projectId)
    vi.mocked(applyTransaction).mockImplementationOnce(async (...args) => {
      await paneText(ctx)
      return real(...args)
    })
    expect((await revert(c, record.id)).status).toBe(200)
    expect(await paneText(ctx)).toContain(A)
  })

  it("ghi Spine lỗi khi chưa ghi gì: gỡ bản ghi profile + file vừa dựng, tài liệu nguyên vẹn; bấm lại xoá bình thường", async () => {
    const ctx = await setup()
    const { projectId, c, flagA } = ctx
    const before = (await TemplateProfile.findOne({ projectId }).lean())!
    vi.mocked(applyTransaction).mockRejectedValueOnce(new Error("Spine lỗi"))
    expect((await remove(c, flagA.id)).status).toBe(500)
    const after = (await TemplateProfile.findOne({ projectId }).lean())!
    expect(after.removed_blocks ?? []).toEqual([])
    expect(after.source_file_ref).toBe(before.source_file_ref)
    expect(after.source_sha256).toBe(before.source_sha256)
    expect(await paneText(ctx)).toContain(A)
    expect((await remove(c, flagA.id)).status).toBe(200)
    expect(await paneText(ctx)).not.toContain(A)
  })

  it("sập giữa profile và Spine (không kịp gỡ): bấm lại hoàn tất phần Spine còn thiếu, hoàn tác trả đủ khối", async () => {
    const ctx = await setup()
    await injectNote(ctx)
    const before = (await spineRepository.get(ctx.projectId))!.custom_sections.find((s) => s.blocks.some((b) => b.text.startsWith("Internal notes")))!
    vi.mocked(applyTransaction).mockRejectedValueOnce(new Error("sập"))
    const real = TemplateProfile.updateOne.bind(TemplateProfile)
    // Lần ghi profile đầu chạy thật, lần gỡ khi lỗi (rollback) cũng sập như tiến trình chết
    vi.spyOn(TemplateProfile, "updateOne").mockImplementationOnce(real as never).mockRejectedValueOnce(new Error("sập nốt"))
    expect((await remove(ctx.c, "FLAG-NOTE")).status).toBe(500)
    const mid = (await spineRepository.get(ctx.projectId))!
    expect(mid.custom_sections.find((s) => s.id === before.id)!.blocks.some((b) => b.text.startsWith("Internal notes"))).toBe(true)
    expect(mid.flags.find((f) => f.id === "FLAG-NOTE")!.resolved_at).toBeNull()
    expect((await removedRecords(ctx.projectId)).map((r) => r.active)).toEqual([true])

    const retry = await remove(ctx.c, "FLAG-NOTE")
    expect(retry.status, JSON.stringify(retry.body.error)).toBe(200)
    const [record] = await removedRecords(ctx.projectId)
    expect(await removedRecords(ctx.projectId)).toHaveLength(1)
    expect(record).toMatchObject({ container: "custom", custom_id: before.id, active: true })
    expect(retry.body.data.record_id).toBe(record.id)
    expect(retry.body.data.version).toBe("0.2")
    expect((await spineRepository.get(ctx.projectId))!.custom_sections.find((s) => s.id === before.id)!.blocks.some((b) => b.text.startsWith("Internal notes"))).toBe(false)
    expect((await revert(ctx.c, record.id)).status).toBe(200)
    expect((await spineRepository.get(ctx.projectId))!.custom_sections.find((s) => s.id === before.id)!.blocks).toEqual(before.blocks)
  })

  it("ghi version lỗi sau khi đã xoá: lỗi trả về người gọi; bấm lại (cờ đã đóng) ghi bù đúng một version", async () => {
    const { projectId, c, flagA } = await setup()
    vi.mocked(recordSystemChange).mockRejectedValueOnce(new Error("ghi version lỗi"))
    expect((await remove(c, flagA.id)).status).toBe(500)
    expect((await spineRepository.get(projectId))!.flags.find((f) => f.id === flagA.id)!.resolved_at).not.toBeNull()
    expect(await DocVersion.countDocuments({ projectId })).toBe(1)

    const retry = await remove(c, flagA.id)
    expect(retry.status, JSON.stringify(retry.body.error)).toBe(200)
    expect(retry.body.data.version).toBe("0.2")
    expect(await DocVersion.countDocuments({ projectId })).toBe(2)
    expect((await remove(c, flagA.id)).body.data.version).toBe("0.2")
    expect(await DocVersion.countDocuments({ projectId })).toBe(2)
  })

  it("Giữ nguyên trên cờ đã bị xoá ⇒ 409 FLAG_ALREADY_DECIDED, đoạn không bị đánh dấu user-kept; sau hoàn tác Giữ nguyên dùng được", async () => {
    const { projectId, c, flagA, blocks } = await setup()
    await remove(c, flagA.id)
    const kept = await c.post(`/flags/${flagA.id}/keep-guidance`)
    expect(kept.status).toBe(409)
    expect(kept.body.error.code).toBe("FLAG_ALREADY_DECIDED")
    expect((await DocBlock.findOne({ projectId, block_id: blocks[0].block_id }).lean())?.guidance_by ?? []).not.toContain("user-kept")
    const [record] = await removedRecords(projectId)
    await revert(c, record.id)
    expect((await c.post(`/flags/${flagA.id}/keep-guidance`)).status).toBe(200)
  })

  it("Giữ nguyên khi bản nháp đang khoá chờ Lead ⇒ 409 DRAFT_LOCKED", async () => {
    const { projectId, seeded, c, flagA } = await setup()
    const head = (await spineRepository.get(projectId))!
    await Spine.updateOne({ projectId }, { $set: { baseline_submission: { status: "pending", submitted_by: seeded.userId, submitted_at: new Date().toISOString(), spine_version: head.spine_version, decided_by: null, decided_at: null, reason: null, rejection_comment_ids: [] } } })
    spineRepository.clearReadCache()
    const res = await c.post(`/flags/${flagA.id}/keep-guidance`)
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe("DRAFT_LOCKED")
  })
})
