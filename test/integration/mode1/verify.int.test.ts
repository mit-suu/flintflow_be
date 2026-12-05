/**
 * C-5 kiểm đề xuất (`verify.service.ts`, nút 3.7–3.9, UC-82) trên Mongo thật, provider AI giả.
 * Mode 1 v2 (FLF-186): vị trí là phần tử Spine. Ca chính: giá trị tại path đổi sau khi đề xuất ⇒ 409 CR_VALUE_CHANGED
 * (chặn); op phá bất biến ⇒ đỏ; AI chỉ vàng (gắn theo section); redo ≤ 2 rồi manual_fix. Thêm: vị trí sửa tay trượt ⇒
 * manual_fix ngay, mất khoá ⇒ đỏ, không có thay đổi ⇒ không gọi AI, hết credit ở C-5 ⇒ paused.
 * Hàm thuần `checkLocation` / `checkSpineOps` có test riêng ở `src/modules/change-request/verify.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import { PERF_TARGETS, crDoc, crToImpact, detail, importedProject, promptsOf, resetCrMock, routeCr } from "../../helpers/mode1-cr-p4.js"
import { fakeCrClarify, fakeCrPropose, fakeCrProposeNoChange, promptLocations } from "../../helpers/mode1.js"
import { ChangeLocation } from "../../../src/modules/change-request/change-location.model.js"
import { SpineLock } from "../../../src/modules/change-request/spine-lock.model.js"
import { runVerify } from "../../../src/modules/change-request/verify.service.js"
import { CONTRADICTION_CHOICES } from "../../../src/modules/change-request/clarify.service.js"
import { MAX_REDO_PER_LOCATION } from "../../../src/modules/change-request/change-request.state.js"
import { Spine } from "../../../src/modules/spine/spine.model.js"

const NFR = "nfrs[id=NFR-01]"
const BR = "business_rules[id=BR-01]"
const clarifyPerf = fakeCrClarify(PERF_TARGETS)

/** C-4 chuẩn nhưng op của NFR làm Spine sai schema (category lạ). */
const proposeBadOp = (p: string) => {
  if (!p.includes("# CR Propose")) return undefined
  const out = JSON.parse(fakeCrPropose(p)!)
  for (const l of out.locations) if (l.conclusion === "edit") l.spine_ops = [{ op: "set", path: `${NFR}.category`, value: "bogus" }]
  return JSON.stringify(out)
}

beforeEach(() => resetCrMock())

const toProposed = async () => {
  const ctx = await importedProject()
  const { crId, cr } = await crToImpact(ctx.c)
  const proposed = detail(await ctx.c.post(`${cr}/propose`))
  return { ...ctx, crId, cr, proposed }
}

describe("C-5 kiểm code (đỏ)", () => {
  it("FLF-375: giá trị tại path đổi sau khi đề xuất (chưa xác nhận) ⇒ value_changed ở đúng vị trí, AI soạn lại trên nội dung hiện tại", async () => {
    const { c, projectId, cr } = await toProposed()
    await Spine.updateOne({ projectId, "nfrs.id": "NFR-01" }, { $set: { "nfrs.$.threshold": "3 s" }, $inc: { spine_version: 1 } })
    const d = detail(await c.post(`${cr}/verify`))
    expect(d.change_request.status).toBe("proposing")
    expect(d.locations.find((l) => l.path === NFR)!.verify!.violations.map((v) => v.rule)).toEqual(["value_changed"])
    expect(promptsOf("# CR Consistency")).toHaveLength(0)
  })

  it("FLF-474 (7a): chỗ còn xung đột (người khác đã sửa) ⇒ kiểm không đụng, dừng manual_fix, không AI soạn lại; chỗ khác không bị đè", async () => {
    const { c, projectId, cr, crId } = await toProposed()
    await Spine.updateOne({ projectId, "nfrs.id": "NFR-01" }, { $set: { "nfrs.$.threshold": "3 s" }, $inc: { spine_version: 1 } })
    const conflict = { at_proposal_text: "a", current_text: "b", proposal_text: "c", changed_by: "BA2", changed_at: null, proposed_at: null }
    await ChangeLocation.updateOne({ projectId, cr_id: crId, path: NFR }, { $set: { conflict } })
    const before = detail(await c.get(cr)).locations.find((l) => l.path === NFR)!
    const proposeCalls = promptsOf("# CR Propose").length
    const d = detail(await c.post(`${cr}/verify`))
    expect(d.change_request.status).toBe("manual_fix")
    const nfr = d.locations.find((l) => l.path === NFR)!
    expect(nfr.conflict).not.toBeNull()
    expect(nfr.verify!.violations).toEqual([])
    expect(nfr.redo_count).toBe(before.redo_count)
    expect(nfr.proposal).toEqual(before.proposal)
    expect(promptsOf("# CR Propose")).toHaveLength(proposeCalls)
  })

  it("op Spine làm hỏng Spine ⇒ vị trí đó đỏ, vị trí khác đạt; AI làm lại (proposing, redo_count 1)", async () => {
    routeCr((p) => clarifyPerf(p) ?? proposeBadOp(p))
    const { c, cr } = await toProposed()
    const d = detail(await c.post(`${cr}/verify`))
    expect(d.change_request.status).toBe("proposing")
    const nfr = d.locations.find((l) => l.path === NFR)!
    expect(nfr.verify).toMatchObject({ code_ok: false })
    expect(nfr.verify!.violations.length).toBeGreaterThan(0) // đổi category làm hỏng bất biến / schema
    expect(nfr.redo_count).toBe(1)
    expect(d.locations.find((l) => l.path === BR)).toMatchObject({ verify: { code_ok: true, violations: [] }, redo_count: 0 })
    // FLF-307: CR còn vị trí trượt kiểm code ⇒ AI làm lại, chưa chạy AI consistency
    expect(promptsOf("# CR Consistency")).toHaveLength(0)
  })

  it("FLF-375: CR khác cùng chạm phần tử (kể cả dòng khoá cũ) không làm trượt kiểm", async () => {
    const { c, projectId, cr } = await toProposed()
    await SpineLock.deleteMany({ projectId, path: BR })
    await SpineLock.create({ projectId, path: BR, cr_id: "CR-777" })
    const d = detail(await c.post(`${cr}/verify`))
    expect(d.locations.find((l) => l.path === BR)!.verify!.violations).toEqual([])
  })
})

describe("C-5 AI consistency: nhận xét khác mâu thuẫn chỉ vàng", () => {
  it("nhận xét AI gắn vào vị trí sửa cùng section (không khớp section ⇒ vị trí đầu), không chặn ⇒ ready_to_submit", async () => {
    routeCr((p) => {
      if (clarifyPerf(p)) return clarifyPerf(p)
      if (p.includes("# CR Consistency"))
        return JSON.stringify({
          findings: [
            { rule: "incomplete_edit", section_id: "fixed:4.2.3", message: "1 second is not applied to the SLA table", block_ids: [] },
            { rule: "dangling_reference", section_id: "fixed:5.1", message: "Rule still assumes 2 seconds", block_ids: [] },
            { rule: "term_drift", section_id: "fixed:9.9", message: "Somewhere else", block_ids: [] }
          ]
        })
      return fakeCrPropose(p)
    })
    const { c, cr } = await toProposed()
    const d = detail(await c.post(`${cr}/verify`))
    expect(d.change_request.status).toBe("ready_to_submit")
    expect(d.locations.every((l) => l.verify?.code_ok)).toBe(true)
    const by = (path: string) => d.locations.find((l) => l.path === path)!.verify!.ai_flags.map((f) => f.rule)
    expect(by(NFR)).toEqual(["incomplete_edit", "term_drift"])
    expect(by(BR)).toEqual(["dangling_reference"])
    // prompt: giá trị trước/sau của phần tử sửa, section
    const [prompt] = promptsOf("# CR Consistency")
    expect(prompt).toContain(`[L001][${NFR}] (fixed:4.2.3 Performance)`)
    expect(prompt).toMatch(/before: [\s\S]*"threshold": "2 s"/)
    expect(prompt).toMatch(/after: [\s\S]*"threshold": "1 s"/)
    expect(prompt).toContain("Notes already shown to the reviewer on an earlier check of this CR:\n(none)")

    // FLF-307: kiểm lại mà không vị trí nào đổi đề xuất ⇒ không gọi AI lần nữa, giữ nguyên nhận xét
    const again = detail(await c.post(`${cr}/verify`))
    expect(promptsOf("# CR Consistency")).toHaveLength(1)
    expect(again.locations.find((l) => l.path === NFR)!.verify!.ai_flags.map((f) => f.rule)).toEqual(["incomplete_edit", "term_drift"])
  })

  it("mọi vị trí not_related ⇒ không gọi AI consistency, đạt", async () => {
    routeCr((p) =>
      clarifyPerf(p) ??
      (p.includes("# CR Propose")
        ? JSON.stringify({ locations: promptLocations(p).map((l) => ({ location_id: l.location_id, conclusion: "not_related", reason: "Không liên quan", spine_ops: [] })) })
        : undefined)
    )
    const { c, cr } = await toProposed()
    const d = detail(await c.post(`${cr}/verify`))
    expect(d.change_request.status).toBe("ready_to_submit")
    expect(promptsOf("# CR Consistency")).toHaveLength(0)
    expect(d.groups).toEqual([])
  })

  it("hết credit ở C-5 ⇒ paused credits ở verifying, chưa lưu kết quả; nạp rồi resume ⇒ ready_to_submit", async () => {
    const { c, cr, seeded, projectId } = await toProposed()
    const { CreditWallet } = await import("../../../src/modules/credits/credit-wallet.model.js")
    await CreditWallet.updateOne({ userId: seeded.userId }, { $set: { balance: 0 } })
    const paused = detail(await c.post(`${cr}/verify`))
    expect(paused.change_request).toMatchObject({ status: "verifying", paused: { reason: "credits" } })
    expect(await ChangeLocation.countDocuments({ projectId, verify: { $ne: null } })).toBe(0)
    await CreditWallet.updateOne({ userId: seeded.userId }, { $set: { balance: 100 } })
    const resumed = detail(await c.post(`${cr}/resume`))
    expect(resumed.change_request).toMatchObject({ status: "ready_to_submit", paused: null })
  })
})

describe("QLHS 11/11 bug #17: chữ mới phải cùng ngôn ngữ tài liệu", () => {
  const VI_STATEMENT = "Hệ thống phải phản hồi trong vòng 1 giây cho 95% yêu cầu."
  /** C-4 chuẩn nhưng viết lại câu NFR bằng tiếng Việt (lượt làm lại sau khi C-5 báo sai ngôn ngữ). */
  const proposeVietnamese = (p: string) => {
    if (!p.includes("# CR Propose")) return undefined
    const out = JSON.parse(fakeCrPropose(p)!)
    for (const l of out.locations)
      if (l.conclusion === "edit") l.spine_ops = l.spine_ops.map((o: { path: string }) => (o.path.endsWith(".statement") ? { ...o, value: VI_STATEMENT } : o))
    return JSON.stringify(out)
  }

  it("tài liệu tiếng Việt: C-4 nêu ngôn ngữ; câu mới tiếng Anh ⇒ wrong_language (câu tiếng Việt cho người dùng), AI làm lại bằng tiếng Việt ⇒ đạt", async () => {
    const { TemplateProfile } = await import("../../../src/modules/import/template-profile.model.js")
    const ctx = await importedProject()
    await TemplateProfile.updateOne({ projectId: ctx.projectId }, { $set: { language: "vi" } })
    await Spine.updateOne(
      { projectId: ctx.projectId, "nfrs.id": "NFR-01" },
      { $set: { "nfrs.$.statement": "Hệ thống phải phản hồi trong vòng 2 seconds cho 95% yêu cầu.", "nfrs.$.metric": "thời gian phản hồi" }, $inc: { spine_version: 1 } }
    )
    const { cr } = await crToImpact(ctx.c)
    detail(await ctx.c.post(`${cr}/propose`))
    expect(promptsOf("# CR Propose")[0]).toContain("- Document language: Vietnamese (tiếng Việt).")

    // fakeCrPropose viết câu NFR mới bằng tiếng Anh
    const failed = detail(await ctx.c.post(`${cr}/verify`))
    expect(failed.change_request.status).toBe("proposing")
    const nfr = failed.locations.find((l) => l.path === NFR)!
    expect(nfr.verify!.violations.map((v) => v.rule)).toEqual(["wrong_language"])
    expect(nfr.verify!.violations[0].message).toMatch(/^Nội dung mới ở .+ viết bằng tiếng Anh trong khi tài liệu viết bằng tiếng Việt: “The system shall respond/)
    expect(nfr.verify!.violations[0].message).not.toContain("nfrs[")
    expect(nfr.redo_count).toBe(1)

    // Lượt làm lại: C-4 thấy lỗi kiểm, viết bằng tiếng Việt ⇒ đạt
    routeCr((p) => clarifyPerf(p) ?? proposeVietnamese(p))
    detail(await ctx.c.post(`${cr}/propose`))
    expect(promptsOf("# CR Propose").at(-1)).toContain("Previous proposal failed checks: Nội dung mới ở")
    const ok = detail(await ctx.c.post(`${cr}/verify`))
    expect(ok.change_request.status).toBe("ready_to_submit")
    expect(ok.locations.find((l) => l.path === NFR)!.verify).toMatchObject({ code_ok: true, violations: [] })
  })

  it("tài liệu tiếng Anh: câu mới tiếng Anh ⇒ không vi phạm ngôn ngữ", async () => {
    const { c, cr } = await toProposed()
    expect(promptsOf("# CR Propose")[0]).toContain("- Document language: English.")
    const d = detail(await c.post(`${cr}/verify`))
    expect(d.locations.flatMap((l) => l.verify!.violations.map((v) => v.rule))).not.toContain("wrong_language")
  })
})

describe("C-5 redo ≤ 2 rồi manual_fix", () => {
  it("AI đề xuất trượt 3 lần ⇒ proposing, proposing, manual_fix; redo_count dừng ở 2", async () => {
    routeCr((p) => clarifyPerf(p) ?? fakeCrProposeNoChange(p))
    const { c, cr } = await toProposed()
    const statuses: string[] = []
    const redo: number[] = []
    for (let i = 0; i < 3; i++) {
      if (i > 0) detail(await c.post(`${cr}/propose`))
      const d = detail(await c.post(`${cr}/verify`))
      statuses.push(d.change_request.status)
      redo.push(d.locations.find((l) => l.path === NFR)!.redo_count)
    }
    expect(statuses).toEqual(["proposing", "proposing", "manual_fix"])
    expect(redo).toEqual([1, 2, 2])
    // manual_fix: không cho AI đề xuất nữa, chỉ sửa tay rồi verify
    expect((await c.post(`${cr}/propose`)).body.error.code).toBe("CR_INVALID_TRANSITION")
  })

  it("FLF-375 (nguyên tắc 6): không sửa tay - PATCH kèm nội dung ⇒ 400; giữ nguyên + lý do ⇒ chỗ đó không ghi, AI không đè", async () => {
    const { c, cr } = await toProposed()
    const nfr = detail(await c.get(cr)).locations.find((l) => l.path === NFR)!
    const same = JSON.parse(nfr.current_text)
    expect((await c.patch(`${cr}/locations/${nfr.location_id}`, { conclusion: "edit", new_value: same })).status).toBe(400)
    expect((await c.patch(`${cr}/locations/${nfr.location_id}`, { conclusion: "comment", comment_text: "tự gõ" })).status).toBe(400)
    const kept = detail(await c.patch(`${cr}/locations/${nfr.location_id}`, { conclusion: "not_related", reason: "Khách giữ ngưỡng cũ" }))
    expect(kept.locations.find((l) => l.location_id === nfr.location_id)).toMatchObject({ conclusion: "not_related", reason: "Khách giữ ngưỡng cũ", manual: true })
  })

  it("BPMN 3.9 (mode 1 v3): manual_fix ⇒ sửa trong step sở hữu - skill step + hướng của BA, chỉ ghi đề xuất; kiểm lại (3.7) ⇒ đạt", async () => {
    routeCr((p) => clarifyPerf(p) ?? fakeCrProposeNoChange(p))
    const { c, cr, projectId } = await toProposed()
    const nfr = detail(await c.get(cr)).locations.find((l) => l.path === NFR)!
    for (let i = 0; i < 3; i++) {
      if (i > 0) detail(await c.post(`${cr}/propose`))
      detail(await c.post(`${cr}/verify`))
    }
    expect(detail(await c.get(cr)).change_request.status).toBe("manual_fix")

    routeCr((p) => clarifyPerf(p) ?? fakeCrPropose(p))
    const before = (await Spine.findOne({ projectId }).lean())!.spine_version
    const drafted = detail(await c.post(`${cr}/locations/${nfr.location_id}/owner-step-draft`, { instruction: "Đặt ngưỡng 1 giây cho 95% request" }))
    expect(drafted.change_request.status).toBe("manual_fix")
    expect(drafted.locations.find((l) => l.location_id === nfr.location_id)).toMatchObject({ conclusion: "edit", manual: true, verify: null })
    expect((await Spine.findOne({ projectId }).lean())!.spine_version, "chỉ ghi đề xuất, không ghi Spine").toBe(before)
    const prompt = promptsOf("# CR Propose").at(-1)!
    expect(prompt).toContain("Analyst's instruction for")
    expect(prompt).toContain("Đặt ngưỡng 1 giây cho 95% request")
    // vị trí trượt còn lại (BR-01) cũng sửa trong step của nó rồi mới kiểm lại được cả CR
    const br = drafted.locations.find((l) => l.path === BR)!
    detail(await c.post(`${cr}/locations/${br.location_id}/owner-step-draft`, { instruction: "Giữ luật mật khẩu, không đổi gì khác" }))
    expect(detail(await c.post(`${cr}/verify`)).change_request.status).toBe("ready_to_submit")
  })

  it("BPMN 3.9 ⇒ huỷ ⇒ 3.10: CR ở manual_fix bị huỷ ⇒ cancelled + lý do, mở hết khoá, Spine không đổi", async () => {
    routeCr((p) => clarifyPerf(p) ?? fakeCrProposeNoChange(p))
    const { c, cr, crId, projectId } = await toProposed()
    for (let i = 0; i < 3; i++) {
      if (i > 0) detail(await c.post(`${cr}/propose`))
      detail(await c.post(`${cr}/verify`))
    }
    expect(detail(await c.get(cr)).change_request.status).toBe("manual_fix")
    expect(await SpineLock.countDocuments({ projectId, cr_id: crId }), "FLF-375: không khoá").toBe(0)
    const before = (await Spine.findOne({ projectId }).lean())!.spine_version
    const cancelled = detail(await c.post(`${cr}/cancel`, { reason: "BA không sửa được, khách rút yêu cầu" }))
    expect(cancelled.change_request).toMatchObject({ status: "cancelled", closed_reason: "BA không sửa được, khách rút yêu cầu" })
    expect(await SpineLock.countDocuments({ projectId, cr_id: crId })).toBe(0)
    expect((await Spine.findOne({ projectId }).lean())!.spine_version).toBe(before)
  })

  it("verify sai trạng thái ⇒ 409; service thiếu Spine ⇒ ném", async () => {
    const { c, projectId } = await importedProject()
    const { crId, cr } = await crToImpact(c)
    expect((await c.post(`${cr}/verify`)).body.error.code).toBe("CR_INVALID_TRANSITION")
    detail(await c.post(`${cr}/propose`))
    await Spine.deleteOne({ projectId })
    await expect(runVerify(await crDoc(projectId, crId), "000000000000000000000000")).rejects.toThrow(/Không tìm thấy dữ liệu tài liệu/)
  })
})

describe("FLF-367 C-5 thấy mâu thuẫn ⇒ hỏi người yêu cầu", () => {
  const CONFLICT = "CR đặt thời gian phản hồi 1 giây, nhưng quy tắc mật khẩu ở mục Business Rules vẫn giả định 2 giây"

  it("contradiction ⇒ awaiting_answers (không tới ready_to_submit), khoá giữ nguyên; trả lời ⇒ đề xuất lại; mâu thuẫn đã quyết không hỏi lại", async () => {
    routeCr((p) => {
      if (clarifyPerf(p)) return clarifyPerf(p)
      if (p.includes("# CR Consistency"))
        return JSON.stringify({
          findings: [
            { rule: "contradiction", section_id: "fixed:5.1", message: CONFLICT, block_ids: [] },
            { rule: "dangling_reference", section_id: "fixed:5.1", message: "Rule still assumes 2 seconds", block_ids: [] }
          ]
        })
      return fakeCrPropose(p)
    })
    const { c, cr, projectId, crId } = await toProposed()
    // FLF-375: không khoá chỗ đang sửa — vị trí của CR giữ nguyên qua vòng hỏi
    const pathsBefore = (await ChangeLocation.find({ projectId, cr_id: crId }).distinct("path")) as string[]
    expect(pathsBefore.length).toBeGreaterThan(0)

    const asked = detail(await c.post(`${cr}/verify`))
    expect(asked.change_request.status).toBe("awaiting_answers")
    expect(asked.pending_questions).toEqual([CONFLICT])
    expect(asked.change_request.clarifications.at(-1)!.suggestions).toEqual([[...CONTRADICTION_CHOICES.vi]])
    // vị trí bỏ kết luận để C-4 đề xuất lại theo câu trả lời; vị trí giữ như luồng gộp lệnh
    expect(asked.locations.every((l) => l.conclusion === null && l.proposal === null && l.verify === null)).toBe(true)
    expect(((await ChangeLocation.find({ projectId, cr_id: crId }).distinct("path")) as string[]).sort()).toEqual([...pathsBefore].sort())

    // trả lời "đổi theo CR" ⇒ C-2 chạy lại với câu trả lời ⇒ C-3 / C-4 / C-5
    const answered = detail(await c.post(`${cr}/answers`, { answers: [CONTRADICTION_CHOICES.vi[0]] }))
    expect(answered.change_request.status).toBe("impact_review")
    expect(promptsOf("# CR Clarify").at(-1)).toContain(`Q1.1: ${CONFLICT}\nA: ${CONTRADICTION_CHOICES.vi[0]}`)
    detail(await c.post(`${cr}/impact`))
    detail(await c.post(`${cr}/propose`))
    expect(promptsOf("# CR Propose").at(-1)).toContain(CONTRADICTION_CHOICES.vi[0])
    // FLF-519: model nêu lại đúng mâu thuẫn đã quyết ⇒ không hỏi lần nữa; AI sửa lại theo câu trả lời đã chọn (tối đa
    // MAX_REDO_PER_LOCATION lần), hết lượt tự sửa thì chỉ còn ghi chú vàng
    let done = detail(await c.post(`${cr}/verify`))
    expect(done.change_request.status).toBe("proposing")
    expect(done.change_request.clarifications).toHaveLength(1)
    const decided = done.locations.flatMap((l) => l.verify?.violations ?? []).filter((v) => v.rule === "contradiction_decided")
    expect(decided.length).toBeGreaterThan(0)
    expect(decided[0].message).toContain(CONTRADICTION_CHOICES.vi[0])
    for (let i = 0; i < MAX_REDO_PER_LOCATION && done.change_request.status === "proposing"; i++) {
      detail(await c.post(`${cr}/propose`))
      done = detail(await c.post(`${cr}/verify`))
      expect(done.change_request.clarifications).toHaveLength(1)
    }
    expect(done.change_request.status).toBe("ready_to_submit")
    expect(done.locations.flatMap((l) => l.verify?.ai_flags.map((f) => f.rule) ?? [])).toContain("contradiction")
  })

  it("prompt C-5 có phần tử liên quan ở section khác và đoạn văn giữ nguyên liên quan", async () => {
    const { c, cr, projectId } = await toProposed()
    await Spine.updateOne(
      { projectId },
      {
        $push: {
          custom_sections: {
            id: "CS90",
            heading: "Service levels",
            level: 1,
            source: "import",
            blocks: [{ kind: "paragraph", text: "Every response time of the platform is measured monthly against 2 seconds.", rows: null, image_ref: null }]
          }
        },
        $inc: { spine_version: 1 }
      }
    )
    detail(await c.post(`${cr}/verify`))
    const [prompt] = promptsOf("# CR Consistency")
    // tài liệu vừa ngân sách ⇒ mọi đoạn văn giữ nguyên đều có, đoạn CS90 không nhất thiết đứng đầu
    expect(prompt).toContain("Passages kept verbatim:\n")
    expect(prompt).toContain('custom_sections[id=CS90] "Service levels" (custom:CS90):')
    expect(prompt).toContain("measured monthly against 2 seconds")
  })
})
