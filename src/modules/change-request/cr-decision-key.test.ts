/**
 * FLF-519: một quyết định mâu thuẫn chỉ hỏi một lần trong CR — khoá quyết định là mã phần tử hai bên (`refs`), không phải
 * chữ của câu hỏi. Kịch bản lỗi: cờ "FR-3.7.5 chạy lại không giới hạn ↔ NFR-27/NFR-33 tối đa 3 lần" bị hỏi 3 lần, mỗi lần
 * diễn đạt khác (độ trùng từ ~0.55 < ngưỡng 0.7). Phần chạy trên DB ở `test/integration/mode1/clarify.int.test.ts`.
 */
import { describe, expect, it } from "vitest"
import { ActionType } from "../../shared/ai/ai-action.types.js"
import { parseResponse, type CrClarifyOutput } from "../../shared/ai/response-parser.js"
import { similarQuestion } from "../pipeline/decisions.service.js"
import { createEmptySpine } from "../spine/spine.repository.js"
import { MAX_CLARIFY_ROUNDS } from "./change-request.state.js"
import { CONTRADICTION_CHOICES, codesIn, contradictionRounds, forcedQuestions, newContradictions, sameDecision } from "./clarify.service.js"
import { crFlagsText, crHeader } from "./cr-context.js"
import { flagsDescription } from "./flag-seed.js"
import { planContradictions } from "./verify.service.js"
import { createChangeRequestSchema } from "./change-request.dto.js"

const FIRST = "FR-3.7.5 cho chạy lại không giới hạn số lần, nhưng NFR-27 và NFR-33 giới hạn tối đa 3 lần. Áp dụng bên nào?"
const REWORDED = "Yêu cầu chạy lại ở FR-3.7.5 không có giới hạn trong khi NFR-27, NFR-33 chỉ cho phép thử lại 3 lần - nên theo quy định nào?"
const REFS = ["FR-3.7.5", "NFR-27", "NFR-33"]

type Round = { round: number; questions: string[]; answers: string[]; suggestions: string[][]; kinds?: ("contradiction" | "ambiguous")[]; contradiction_refs?: string[][]; warning_questions?: number[] }
const asked = (answer: string, refs: string[] = REFS, round = 1): Round => ({
  round,
  questions: [FIRST],
  answers: [answer],
  suggestions: [[]],
  kinds: ["contradiction"],
  contradiction_refs: [refs]
})
const cr = (rounds: Round[], extra: Record<string, unknown> = {}) => ({ clarifications: rounds, amendments: [], flag_ids: [], ...extra }) as never

describe("FLF-519 khoá quyết định theo phần tử, không theo chữ", () => {
  it("câu diễn đạt lại dưới ngưỡng chữ 0.7 - luật chữ cũ không bắt được, khoá refs bắt được", () => {
    expect(similarQuestion(FIRST, REWORDED)).toBe(false)
    expect(newContradictions(cr([asked("Tối đa 3 lần")]), [{ question: REWORDED, suggestions: [], refs: ["nfrs[id=NFR-27]", "FR-3.7.5", "nfr-33"] }])).toEqual([])
  })

  it("model không trả refs ⇒ dự phòng mã trong câu (từ 2 mã), vẫn chặn", () => {
    expect(codesIn(REWORDED)).toEqual(REFS)
    expect(newContradictions(cr([asked("")]), [{ question: REWORDED, suggestions: [] }])).toEqual([])
  })

  it("thiếu cả refs lẫn mã ⇒ luật chữ cũ vẫn chạy (không hồi quy)", () => {
    const old = { round: 1, questions: ["CR đổi số lần khoá thành 3 nhưng phần Bảo mật ghi khoá sau 5 lần. Áp dụng con số nào?"], answers: [""], suggestions: [[]], kinds: ["contradiction" as const] }
    const again = "CR đổi số lần khoá thành 3, nhưng phần Bảo mật ghi là khoá sau 5 lần. Con số nào được áp dụng?"
    expect(newContradictions(cr([old]), [{ question: again, suggestions: [] }])).toEqual([])
  })

  it("mâu thuẫn khác phần tử ⇒ quyết định mới, hỏi (một lần) và mang refs để lưu", () => {
    const out = newContradictions(cr([asked("Tối đa 3 lần")]), [{ question: "FR-2.1 cho xoá đơn đã duyệt, nhưng BR-04 cấm. Áp dụng bên nào?", suggestions: [], refs: ["FR-2.1", "BR-04"] }])
    expect(out).toEqual([{ question: "FR-2.1 cho xoá đơn đã duyệt, nhưng BR-04 cấm. Áp dụng bên nào?", suggestions: [...CONTRADICTION_CHOICES.vi], refs: ["FR-2.1", "BR-04"] }])
  })

  it("sameDecision: tập con (khoá từ 2 mã) hoặc chung đủ số mã; khoá một mã không chặn rộng; rỗng không so", () => {
    expect(sameDecision(["NFR-27"], REFS)).toBe(false)
    expect(sameDecision(["NFR-27", "NFR-33"], REFS)).toBe(true)
    expect(sameDecision(REFS, ["BR-04"])).toBe(false)
    expect(sameDecision(["FR-3.7.5", "NFR-27", "UC-14"], REFS)).toBe(true)
    expect(sameDecision(["NFR-27", "UC-14"], REFS)).toBe(false)
    expect(sameDecision(["NFR-27", "UC-14"], REFS, 1)).toBe(true)
    expect(sameDecision([], REFS)).toBe(false)
  })

  it("CR từ cờ: model không gợi ý ⇒ không gắn 'Đổi theo CR / Giữ như cũ', để người dùng tự gõ", () => {
    const out = newContradictions(cr([]), [{ question: FIRST, suggestions: [], refs: REFS }], "vi", { fromFlag: true })
    expect(out[0].suggestions).toEqual([])
    const sides = ["Tối đa 3 lần (theo NFR-27, NFR-33)", "Không giới hạn (theo FR-3.7.5)"]
    expect(newContradictions(cr([]), [{ question: FIRST, suggestions: sides, refs: REFS }], "vi", { fromFlag: true })[0].suggestions).toEqual(sides)
  })

  it("schema C-2 nhận refs; output cũ không có refs / sai hình ⇒ bỏ qua, không hỏng cả lượt", () => {
    const base = { ambiguous: false, targets: { keywords: ["chạy lại"] } }
    const parse = (c: unknown) => (parseResponse(JSON.stringify({ ...base, contradictions: [c] }), ActionType.CR_CLARIFY) as CrClarifyOutput).contradictions[0]
    expect(parse({ question: FIRST, refs: REFS }).refs).toEqual(REFS)
    expect(parse({ question: FIRST }).refs).toBeUndefined()
    expect(parse({ question: FIRST, refs: "FR-3.7.5" }).refs).toBeUndefined()
  })
})

describe("FLF-519 trần hỏi mâu thuẫn mỗi lượt sửa CR", () => {
  const contradictionRound = (i: number): Round => ({ round: i + 1, questions: [`Mâu thuẫn ${i}?`], answers: ["a"], suggestions: [[]], kinds: ["contradiction"], contradiction_refs: [[`BR-${i}0`, `UC-${i}0`]] })
  const out = (question: string, refs: string[]) => ({ contradictions: [{ question, suggestions: [], refs }], warnings: [] })

  it("đếm vòng có câu mâu thuẫn từ lần gộp lệnh cuối; câu mơ hồ / cảnh báo không tính", () => {
    const rounds = [contradictionRound(0), { round: 2, questions: ["Q?"], answers: ["a"], suggestions: [[]], kinds: ["ambiguous" as const] }, contradictionRound(2)]
    expect(contradictionRounds({ clarifications: rounds, amendments: [] } as never)).toBe(2)
    expect(contradictionRounds({ clarifications: rounds, amendments: [{ text: "x", at: new Date(), after_round: 2 }] } as never)).toBe(1)
    const warning = { round: 1, questions: ["Vẫn làm?"], answers: ["Vẫn làm"], suggestions: [[]], kinds: ["contradiction" as const], warning_questions: [0] }
    expect(contradictionRounds({ clarifications: [warning], amendments: [] } as never)).toBe(0)
  })

  it(`đủ ${MAX_CLARIFY_ROUNDS} vòng mâu thuẫn ⇒ quyết định mới cũng không hỏi nữa (C-5 ra cờ vàng); chưa đủ ⇒ hỏi`, () => {
    const two = Array.from({ length: MAX_CLARIFY_ROUNDS - 1 }, (_, i) => contradictionRound(i))
    expect(forcedQuestions(cr(two), out("FR-9 ngược BR-9?", ["FR-9", "BR-9"]), two.length, "vi").contradictions).toHaveLength(1)
    const full = Array.from({ length: MAX_CLARIFY_ROUNDS }, (_, i) => contradictionRound(i))
    expect(forcedQuestions(cr(full), out("FR-9 ngược BR-9?", ["FR-9", "BR-9"]), 0, "vi").contradictions).toEqual([])
  })
})

describe("FLF-519 C-5 không hỏi lại điều đã quyết", () => {
  it("cùng quyết định đã trả lời ⇒ decided kèm câu trả lời (AI tự sửa), kể cả hệ quả chung một mã", () => {
    const c = cr([asked("Tối đa 3 lần (theo NFR-27, NFR-33)")])
    expect(planContradictions(c, [{ question: REWORDED, refs: ["FR-3.7.5", "NFR-27"] }])).toEqual([{ kind: "decided", answer: "Tối đa 3 lần (theo NFR-27, NFR-33)" }])
    // UC-14 còn ghi "retry until success" sau khi chọn tối đa 3 lần: hệ quả, không phải quyết định mới
    expect(planContradictions(c, [{ question: "UC-14 vẫn ghi thử lại tới khi thành công, trái NFR-27.", refs: ["UC-14", "NFR-27"] }])[0].kind).toBe("decided")
    // vị trí bị nhận xét là phần tử của quyết định ⇒ cũng là hệ quả
    expect(planContradictions(c, [{ question: "Bước 4 còn ghi lặp vô hạn.", refs: [], at: ["functions[id=FR-3.7.5]"] }])[0].kind).toBe("decided")
  })

  it("nhận xét nhắc từ 2 mã ⇒ không gộp path vị trí vào khoá (vị trí cùng mục không biến mâu thuẫn mới thành đã quyết)", () => {
    const c = cr([asked("Tối đa 3 lần")])
    expect(planContradictions(c, [{ question: "BR-09 chỉ cho DOCX, UC-20 lại xuất PDF.", refs: ["BR-09", "UC-20"], at: ["functions[id=FR-3.7.5]"] }])[0].kind).toBe("ask")
  })

  it("gộp lệnh mới sau câu trả lời ⇒ không ép AI theo câu trả lời cũ; câu đã hỏi không hỏi lại ⇒ cờ vàng", () => {
    const c = cr([asked("Tối đa 3 lần")], { amendments: [{ text: "Bỏ giới hạn số lần", at: new Date(), after_round: 1 }] })
    expect(planContradictions(c, [{ question: REWORDED, refs: REFS }])).toEqual([{ kind: "flag" }])
  })

  it("mã không phải phần tử (CR-001, SHA-256, ISO-9001) không thành khoá quyết định", () => {
    expect(codesIn("CR-001 dùng SHA-256 theo ISO-9001")).toEqual([])
    expect(codesIn("CR-001: FR-3.7.5 ngược NFR-27")).toEqual(["FR-3.7.5", "NFR-27"])
  })

  it("đã hỏi mà bỏ trống (giữ như cũ) ⇒ cờ vàng như trước", () => {
    expect(planContradictions(cr([asked("")]), [{ question: REWORDED, refs: REFS }])).toEqual([{ kind: "flag" }])
  })

  it("quyết định mới ⇒ hỏi một lần (hai nhận xét cùng một quyết định gộp thành một câu)", () => {
    const plans = planContradictions(cr([asked("Tối đa 3 lần")]), [
      { question: "FR-2.1 cho xoá đơn đã duyệt, nhưng BR-04 cấm.", refs: ["FR-2.1", "BR-04"] },
      { question: "BR-04 cấm xoá đơn đã duyệt mà FR-2.1 lại cho phép.", refs: ["BR-04", "FR-2.1"] }
    ])
    expect(plans[0]).toMatchObject({ kind: "ask", question: { question: "FR-2.1 cho xoá đơn đã duyệt, nhưng BR-04 cấm.", refs: ["FR-2.1", "BR-04"] } })
    expect(plans[1]).toEqual({ kind: "flag" })
  })

  it(`quyết định mới nhưng đã đủ ${MAX_CLARIFY_ROUNDS} vòng hỏi mâu thuẫn ⇒ cờ vàng`, () => {
    const rounds = Array.from({ length: MAX_CLARIFY_ROUNDS }, (_, i) => ({ ...asked("x", [`BR-${i}1`, `UC-${i}1`], i + 1), questions: [`Câu ${i}?`] }))
    expect(planContradictions(cr(rounds), [{ question: "FR-2.1 ngược BR-04.", refs: ["FR-2.1", "BR-04"] }])).toEqual([{ kind: "flag" }])
  })

  it("CR từ cờ ⇒ câu hỏi C-5 vẫn có lựa chọn mặc định (FLF-551: không để khung chỉ còn ô tự gõ)", () => {
    const [plan] = planContradictions(cr([], { flag_ids: ["F1"] }), [{ question: "FR-2.1 ngược BR-04.", refs: ["FR-2.1", "BR-04"] }])
    expect(plan).toMatchObject({ kind: "ask", question: { suggestions: ["Đổi theo CR và sửa cả chỗ cũ", "Giữ như cũ, không áp dụng phần này của CR"] } })
  })
})

describe("FLF-519 ngữ cảnh cờ cho C-2 và CR mô tả rỗng", () => {
  const spine = () => {
    const s = createEmptySpine({ name: "Lumen" })
    s.flags.push({
      id: "F7", level: "yellow", rule_id: "ai_review", lens: "consistency", section_id: "fixed:3.7", target_id: "FR-3.7.5",
      message: "FR-3.7.5 cho chạy lại không giới hạn, NFR-27/NFR-33 giới hạn 3 lần", remediation_step: "S-7", opened_at_version: 1,
      resolved_at: null, waived_by_user: false, waive_reason: null, waived_at_version: null, kept_reason: null, kept_by: null, kept_at: null
    })
    return s
  }
  const base = { cr_id: "CR-001", title: "Từ cờ", description: "", source: { kind: "gap_report", ref: null }, amendments: [], seed: null }

  it("CR có flag_ids ⇒ crHeader có flags (mã, lens, phần tử, mục, nội dung); không cờ ⇒ chuỗi rỗng (khối prompt bị bỏ)", () => {
    const header = crHeader({ ...base, flag_ids: ["F7"] } as never, spine())
    expect(header.flags).toBe("- F7 (consistency, element FR-3.7.5, section fixed:3.7): FR-3.7.5 cho chạy lại không giới hạn, NFR-27/NFR-33 giới hạn 3 lần")
    expect(crFlagsText({ flag_ids: [] } as never, spine())).toBe("")
    expect(crFlagsText({ flag_ids: ["GONE"] } as never, spine())).toBe("")
    expect("flags" in crHeader({ ...base, flag_ids: ["F7"] } as never)).toBe(false)
  })

  it("tạo CR: mô tả rỗng được khi có flag_ids; không cờ thì vẫn bắt buộc", () => {
    const body = { title: "Từ cờ", description: "", source: { kind: "gap_report" }, requester: "BA" }
    expect(createChangeRequestSchema.safeParse({ ...body, flag_ids: ["F7"] }).success).toBe(true)
    expect(createChangeRequestSchema.safeParse({ title: "Từ cờ", source: { kind: "gap_report" }, requester: "BA", flag_ids: ["F7"] }).success).toBe(true)
    expect(createChangeRequestSchema.safeParse(body).success).toBe(false)
    expect(createChangeRequestSchema.safeParse({ ...body, description: "   " }).success).toBe(false)
  })

  it("mô tả lấy từ cờ: nội dung từng cờ một dòng", () => {
    expect(flagsDescription([{ message: " Cờ một " }, { message: "Cờ hai" }])).toBe("Cờ một\nCờ hai")
  })
})
