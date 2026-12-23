/**
 * FLF-555: đáp án của câu hỏi mâu thuẫn phải được làm đủ, lỗi kiểm gắn đúng phần tử còn thiếu, phần đã đồng ý không bị soạn lại.
 * Mongo thật, provider AI giả.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import { PERF_TARGETS, crToImpact, detail, importedProject, promptsOf, resetCrMock, routeCr } from "../../helpers/mode1-cr-p4.js"
import { fakeCrClarify, fakeCrPropose, promptLocations } from "../../helpers/mode1.js"
import { Spine } from "../../../src/modules/spine/spine.model.js"

const NFR = "nfrs[id=NFR-01]"
const PICK = "Giữ 1 giây và sửa cả use case"
const OTHER = "Giữ như cũ"
const clarifyPerf = fakeCrClarify(PERF_TARGETS)
type Finding = Record<string, unknown>

/** `findings(n)`: kết quả lượt kiểm AI thứ n; `editsTarget(n)`: lượt soạn thứ n của `target` có sửa không. */
const route = (target: () => string, findings: (n: number) => Finding[], editsTarget: (n: number) => boolean) => {
  let checks = 0
  let drafts = 0
  routeCr((p) => {
    if (clarifyPerf(p)) return clarifyPerf(p)
    if (p.includes("# CR Consistency")) return JSON.stringify({ findings: findings(++checks) })
    if (!p.includes("# CR Propose")) return undefined
    const out = JSON.parse(fakeCrPropose(p)!)
    for (const l of promptLocations(p)) {
      if (l.path !== target() || !editsTarget(++drafts)) continue
      const mine = out.locations.find((x: { location_id: string }) => x.location_id === l.location_id)
      Object.assign(mine, { conclusion: "edit", spine_ops: [{ op: "set", path: `${l.path}.name`, value: "Respond within 1 second" }] })
    }
    return JSON.stringify(out)
  })
}

const start = async () => {
  const ctx = await importedProject()
  const { cr, impact } = await crToImpact(ctx.c)
  const inCr = new Set(impact.locations.map((l) => l.path))
  const spine = (await Spine.findOne({ projectId: ctx.projectId }).lean()) as unknown as { use_cases: { id: string }[] }
  const id = spine.use_cases.map((u) => u.id).find((x) => !inCr.has(`use_cases[id=${x}]`))!
  expect(id).toBeTruthy()
  return { ...ctx, cr, id, path: `use_cases[id=${id}]` }
}

beforeEach(() => resetCrMock())

describe("đáp án đã chọn", () => {
  const ask = (id: string): Finding[] => [
    { rule: "contradiction", section_id: "fixed:4.2.3", message: `NFR-01 khác ${id}`, block_ids: [], suggestions: [PICK, OTHER], suggestion_edits: [[id], []], fix_in: [id] }
  ]
  const answered = async (editsTarget: (n: number) => boolean, findings: (id: string, n: number) => Finding[] = () => []) => {
    const s = await start()
    route(() => s.path, (n) => (n === 1 ? ask(s.id) : findings(s.id, n)), editsTarget)
    detail(await s.c.post(`${s.cr}/propose`))
    expect(detail(await s.c.post(`${s.cr}/verify`)).change_request.status).toBe("awaiting_answers")
    detail(await s.c.post(`${s.cr}/answers`, { answers: [PICK] }))
    const impact = detail(await s.c.post(`${s.cr}/impact`))
    return { ...s, impact }
  }

  it("phần tử chưa có trong CR ⇒ được thêm; AI để nguyên lượt đầu ⇒ bị hỏi lại ngay, người dùng chỉ thấy bản đã sửa", async () => {
    const { c, cr, path, impact } = await answered((n) => n >= 2)
    expect(impact.locations.map((l) => l.path)).toContain(path)
    const proposed = detail(await c.post(`${cr}/propose`))
    expect(proposed.locations.find((l) => l.path === path)).toMatchObject({ conclusion: "edit" })
    expect(promptsOf("# CR Propose").some((p) => p.includes("REQUIRED EDIT") && p.includes(PICK))).toBe(true)
    expect(detail(await c.post(`${cr}/verify`)).change_request.status).toBe("ready_to_submit")
  })

  it("AI vẫn để nguyên ⇒ chính phần tử đó trượt, NFR đã đúng không bị soạn lại; hết lượt thì thẻ cần sửa nằm ở đúng phần tử; bỏ nó ⇒ đi tiếp", async () => {
    const { c, cr, path } = await answered(() => false)
    let d = detail(await c.post(`${cr}/propose`))
    const nfr = d.locations.find((l) => l.path === NFR)!.proposal
    for (const status of ["proposing", "proposing", "manual_fix"]) {
      d = detail(await c.post(`${cr}/verify`))
      expect(d.change_request.status).toBe(status)
      expect(d.locations.filter((l) => l.verify && !l.verify.code_ok).map((l) => l.path)).toEqual([path])
      if (status === "proposing") d = detail(await c.post(`${cr}/propose`))
    }
    const mine = d.locations.find((l) => l.path === path)!
    expect(mine.verify!.violations.map((v) => v.rule)).toEqual(["answer_not_applied"])
    expect(mine.redo_reasons!.map((v) => v.rule)).toEqual(["answer_not_applied"])
    expect(d.locations.find((l) => l.path === NFR)).toMatchObject({ redo_count: 0, redo_reasons: [], proposal: nfr })
    detail(await c.patch(`${cr}/locations/${mine.location_id}`, { conclusion: "not_related", reason: "Không cần" }))
    expect(detail(await c.post(`${cr}/verify`)).change_request.status).toBe("ready_to_submit")
  })

  it("AI nêu phần tử ngoài đáp án ⇒ chỉ lưu ý, không bắt soạn lại chỗ khác", async () => {
    const { c, cr } = await answered(
      () => true,
      (id) => [{ rule: "contradiction", section_id: "fixed:5.1", message: `BR-01 chưa khớp ${id}`, block_ids: [], fix_in: ["BR-99", "A01"] }]
    )
    detail(await c.post(`${cr}/propose`))
    const d = detail(await c.post(`${cr}/verify`))
    expect(d.change_request.status).toBe("ready_to_submit")
    expect(d.locations.flatMap((l) => l.verify!.ai_flags.map((f) => f.rule))).toContain("contradiction")
  })
})

describe("yêu cầu chính chưa làm", () => {
  it("phần tử thiếu chưa có trong CR ⇒ thêm vào và soạn đúng nó, NFR không bị đụng", async () => {
    const s = await start()
    route(
      () => s.path,
      (n) => (n === 1 ? [{ rule: "request_not_met", section_id: "fixed:4.2.3", message: `${s.id} chưa sửa`, block_ids: [], fix_in: [s.id] }] : []),
      () => true
    )
    const before = detail(await s.c.post(`${s.cr}/propose`))
    const failed = detail(await s.c.post(`${s.cr}/verify`))
    expect(failed.change_request.status).toBe("proposing")
    expect(failed.locations.filter((l) => l.verify && !l.verify.code_ok).map((l) => l.path)).toEqual([s.path])
    const redone = detail(await s.c.post(`${s.cr}/propose`))
    expect(redone.locations.find((l) => l.path === s.path)).toMatchObject({ conclusion: "edit", redo_reasons: [{ rule: "request_not_met" }] })
    expect(redone.locations.find((l) => l.path === NFR)!.proposal).toEqual(before.locations.find((l) => l.path === NFR)!.proposal)
    const done = detail(await s.c.post(`${s.cr}/verify`))
    expect(done.change_request.status).toBe("ready_to_submit")
    expect(done.locations.every((l) => l.redo_reasons!.length === 0)).toBe(true)
  })
})
