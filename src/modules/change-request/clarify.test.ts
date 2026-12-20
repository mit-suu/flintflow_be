/**
 * C-2 làm rõ CR — phần hàm thuần: ngữ cảnh gửi model (`cr-context`) + giới hạn vòng hỏi. FLF-172, plan §8.3.
 * Luồng trên DB (mơ hồ ⇒ câu hỏi, trả lời ⇒ gọi lại, quá 3 vòng đi tiếp, pause) ở
 * `test/integration/mode1/clarify.int.test.ts`.
 */
import { describe, expect, it } from "vitest"
import { forcedQuestions, sourceRefSections, unansweredContradictions } from "./clarify.service.js"
import { pendingQuestions } from "./change-request.service.js"
import { crRequesterText } from "./cr-language.js"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Spine } from "../spine/spine.types.js"
import { roundAnswered, type IChangeRequest } from "./change-request.model.js"
import { MAX_CLARIFY_ROUNDS, canAskMore } from "./change-request.state.js"
import { CR_MATERIAL_MAX_CHARS, clipMaterialText } from "./change-request.constants.js"
import { MATERIALS_PROMPT_CHARS, answersText, crHeader, crQuery, crProjection, glossaryText, materialsText,
  relevantMaterialsText, missingInfoText, namedEntities, truncate } from "./cr-context.js"

const spine = (): Spine => {
  const s = createEmptySpine({ name: "Lumen" })
  s.actors.push({ id: "A01", name: "Learner", kind: "human", description: "" } as Spine["actors"][number])
  s.use_cases.push({ id: "UC-02", name: "Log in", actor_ids: ["A01"] } as unknown as Spine["use_cases"][number])
  s.nfrs.push({ id: "NFR-01", statement: "The system shall respond within 2 seconds.", category: "performance" } as unknown as Spine["nfrs"][number])
  return s
}

const cr = (over: Partial<IChangeRequest> = {}): IChangeRequest =>
  ({ cr_id: "CR-001", title: "Faster login", description: "Log in must be faster", source: { kind: "verbal", ref: null, note: null }, clarifications: [], ...over }) as IChangeRequest

describe("C-2 giới hạn vòng hỏi", () => {
  it(`hỏi được khi mới qua < ${MAX_CLARIFY_ROUNDS} vòng; đủ ${MAX_CLARIFY_ROUNDS} vòng ⇒ bắt buộc đi tiếp`, () => {
    expect([0, 1, 2, 3, 4].map(canAskMore)).toEqual([true, true, true, false, false])
  })
})

describe("C-2 ngữ cảnh gửi model", () => {
  it("câu hỏi – trả lời trước theo vòng; câu chưa / không trả lời (trống) ghi (no answer - unknown); chưa có ⇒ (none)", () => {
    expect(answersText(cr())).toBe("(none)")
    const text = answersText(
      cr({
        clarifications: [
          { round: 1, questions: ["Which screen?", "Which actor?"], answers: ["Login screen", "Learner"] },
          { round: 2, questions: ["How fast?", "Which devices?"], answers: ["  ", "all"] }
        ]
      })
    )
    expect(text).toBe("Later rounds refine earlier ones: where two answers disagree, the answer from the later round wins and the earlier one no longer applies (round 2 is final).\nQ1.1: Which screen?\nA: Login screen\nQ1.2: Which actor?\nA: Learner\nQ2.1: How fast?\nA: (no answer - unknown)\nQ2.2: Which devices?\nA: all")
  })

  it("FLF-307: một vòng ⇒ không kèm câu dặn vòng sau thắng", () => {
    const text = answersText(cr({ clarifications: [{ round: 1, questions: ["Which actor?"], answers: ["All"] }] }))
    expect(text).toBe("Q1.1: Which actor?\nA: All")
  })

  it("phase 7: tài liệu bổ sung ⇒ [id] tên (lúc đính kèm) + nội dung; không có ⇒ (none)", () => {
    const at = new Date()
    expect(materialsText(cr({ materials: [] }))).toBe("(none)")
    const text = materialsText(
      cr({
        materials: [
          { material_id: "M01", kind: "text", name: "Email PM", text: "Response ≤ 2 s", truncated: false, round: 0, added_at: at },
          { material_id: "M02", kind: "image", name: "notes.png", text: "Peak 500 users", truncated: true, round: 2, added_at: at }
        ]
      })
    )
    expect(text).toBe("[M01] Email PM (attached when the CR was logged)\nResponse ≤ 2 s\n\n[M02] notes.png (attached with the answers of round 2; cut at upload)\nPeak 500 users")
  })

  it("FLF-375: tài liệu dài - Tree-sitter + BM25 lấy đúng đoạn liên quan, kể cả đoạn ở CUỐI tài liệu; in theo thứ tự tài liệu", async () => {
    const at = new Date()
    const filler = Array.from({ length: 60 }, (_, i) => `## Mục ${i}\n\nNội dung họp về lịch thi và phòng học số ${i}, không liên quan.`).join("\n\n")
    const tail = "## Kết luận\n\nThầy Hùng: trường bỏ chức năng nhập xuất Excel, không cần file mẫu nữa."
    const text = await relevantMaterialsText(
      cr({ materials: [{ material_id: "M01", kind: "file", name: "bien-ban.md", text: `${filler}\n\n${tail}`, truncated: false, round: 0, added_at: at }] }),
      "bỏ chức năng nhập xuất excel"
    )
    expect(text).toContain("trường bỏ chức năng nhập xuất Excel")
    expect(text).toContain("## Kết luận")
    expect(text.length).toBeLessThan(MATERIALS_PROMPT_CHARS + 400)
    // tài liệu ngắn ⇒ y như materialsText
    const short = cr({ materials: [{ material_id: "M02", kind: "text", name: "Email", text: "Response ≤ 2 s", truncated: false, round: 0, added_at: at }] })
    expect(await relevantMaterialsText(short, "response")).toBe(materialsText(short))
  })

  it("phase 7: tổng chữ tài liệu ≤ ngân sách prompt - tài liệu ngắn giữ nguyên, tài liệu dài chia phần còn lại", () => {
    const at = new Date()
    const long = "a".repeat(CR_MATERIAL_MAX_CHARS)
    const text = materialsText(
      cr({
        materials: [
          { material_id: "M01", kind: "file", name: "long-1", text: long, truncated: false, round: 0, added_at: at },
          { material_id: "M02", kind: "text", name: "short", text: "keep me whole", truncated: false, round: 0, added_at: at },
          { material_id: "M03", kind: "file", name: "long-2", text: long, truncated: false, round: 0, added_at: at }
        ]
      })
    )
    expect(text).toContain("keep me whole")
    expect(text.split("…(truncated)").length).toBe(3)
    expect(text.length).toBeLessThan(MATERIALS_PROMPT_CHARS + 400)
    expect(text.indexOf("[M01]")).toBeLessThan(text.indexOf("[M02]"))
  })

  it("phase 7: dữ kiện còn thiếu ⇒ gạch đầu dòng; rỗng ⇒ (none)", () => {
    expect(missingInfoText(cr({ missing_info: [] }))).toBe("(none)")
    expect(missingInfoText(cr({ missing_info: ["Ngưỡng thời gian phản hồi", "Số người dùng đồng thời"] }))).toBe("- Ngưỡng thời gian phản hồi\n- Số người dùng đồng thời")
  })

  it("phase 7: chuẩn hoá chữ tài liệu - xuống dòng Windows, dòng trống thừa, cắt ở giới hạn", () => {
    expect(clipMaterialText("  a\r\nb\n\n\n\nc  ")).toEqual({ text: "a\nb\n\nc", truncated: false })
    const clipped = clipMaterialText("x".repeat(CR_MATERIAL_MAX_CHARS + 5))
    expect(clipped.truncated).toBe(true)
    expect(clipped.text.length).toBe(CR_MATERIAL_MAX_CHARS)
  })

  it("header CR: nguồn kèm ref nếu có", () => {
    expect(crHeader(cr()).source).toBe("verbal")
    expect(crHeader(cr({ source: { kind: "stakeholder_email", ref: "Email PM", note: null } })).source).toBe("stakeholder_email - Email PM")
  })

  it("projection: chỉ mục id + tên theo mảng, chi tiết phần tử được CR nhắc tới (mã hoặc tên)", () => {
    const p = crProjection(spine(), "Log in (UC-02) of the Learner must be faster; NFR-01 too")
    expect(p).toContain("actors: A01 Learner")
    expect(p).toContain("use_cases: UC-02 Log in")
    expect(p).toContain("nfrs: NFR-01 The system shall respond within 2 se")
    expect(p).toContain('use_cases[id=UC-02] = {"id":"UC-02"')
    expect(p).toContain("actors[id=A01] =")
    expect(p).toContain("nfrs[id=NFR-01] =")
    expect(crProjection(spine(), "nothing relevant")).toContain("Mentioned in the CR:\n(none)")
  })

  it("namedEntities gồm actor/entity/feature/screen/use case/function; glossary rỗng ⇒ (empty)", () => {
    expect(namedEntities(spine()).map((e) => `${e.entity}:${e.id}`)).toEqual(["actor:A01", "use_case:UC-02"])
    expect(glossaryText(spine())).toBe("(empty)")
  })

  it("truncate cắt và đánh dấu khi quá dài", () => {
    expect(truncate("abc", 5)).toBe("abc")
    expect(truncate("abcdefgh", 5)).toBe("abcde\n…(truncated)")
  })
})

describe("sourceRefSections — nút Viết của mục thiếu", () => {
  const headings = [{ text: "8 Data Retention", section_id: "fixed:5.4" }, { text: "2 User Requirements", section_id: "group:2" }]
  it("ref là section_id của một heading hiện tại ⇒ là đích ghi", () => {
    expect(sourceRefSections("fixed:5.4", headings)).toEqual(["fixed:5.4"])
  })
  it("ref là chữ tự do, section lạ hoặc heading nhóm ⇒ bỏ qua", () => {
    expect(sourceRefSections("8 Data Retention", headings)).toEqual([])
    expect(sourceRefSections("fixed:9.9", headings)).toEqual([])
    expect(sourceRefSections("group:2", headings)).toEqual([])
    expect(sourceRefSections(null, headings)).toEqual([])
  })
})

describe("C-2 câu hỏi bắt buộc (mâu thuẫn / cảnh báo) không lặp vô tận", () => {
  const round = (questions: string[], warning_questions: number[] = []) => ({ round: 1, questions, answers: [], suggestions: [], warning_questions })
  const out = (contradiction: string, warning: string) => ({
    contradictions: [{ question: contradiction, suggestions: [] }],
    warnings: [{ question: warning, suggestions: [] }]
  })

  it("lần đầu: hỏi cả mâu thuẫn lẫn cảnh báo, cảnh báo có lựa chọn mặc định", () => {
    const got = forcedQuestions({ clarifications: [] } as unknown as Pick<IChangeRequest, "clarifications">, out("A mâu thuẫn B?", "100 giờ là quá lâu?"), 0, "vi")
    expect(got.contradictions.map((c) => c.question)).toEqual(["A mâu thuẫn B?", "100 giờ là quá lâu?"])
    expect(got.contradictions[1]?.suggestions).toEqual(["Vẫn làm", "Bỏ yêu cầu này"])
    expect(got.warningKeys.size).toBe(1)
  })

  it("đã cảnh báo ở vòng trước: cảnh báo diễn đạt lại không hỏi nữa; mâu thuẫn mới vẫn hỏi", () => {
    const cr = { clarifications: [round(["100 giờ là quá lâu?"], [0])] } as unknown as Pick<IChangeRequest, "clarifications">
    const got = forcedQuestions(cr, out("C mâu thuẫn D?", "Thời gian 100 giờ có hợp lý không?"), 1, "vi")
    expect(got.contradictions.map((c) => c.question)).toEqual(["C mâu thuẫn D?"])
    expect(got.warningKeys.size).toBe(0)
  })

  it(`quá ${MAX_CLARIFY_ROUNDS} vòng: không hỏi thêm gì, đi tiếp`, () => {
    const cr = { clarifications: Array.from({ length: MAX_CLARIFY_ROUNDS + 1 }, (_, i) => round([`Q${i}`])) } as unknown as Pick<IChangeRequest, "clarifications">
    const got = forcedQuestions(cr, out("Lại mâu thuẫn, diễn đạt khác?", "Cảnh báo mới?"), MAX_CLARIFY_ROUNDS + 1, "vi")
    expect(got.contradictions).toEqual([])
  })
})

describe("FLF-546: câu trả lời tự do của vòng hỏi (free_reply)", () => {
  const freeRound = { round: 1, questions: ["Đổi phần nào?", "Mức nào?"], answers: [], kinds: ["contradiction" as const, "ambiguous" as const], free_reply: "vẽ lại sơ đồ thôi" }

  it("answersText in câu hỏi rồi chữ gõ một lần, không in từng câu là chưa biết", () => {
    const text = answersText(cr({ clarifications: [freeRound] }))
    expect(text).toContain("Q1.1: Đổi phần nào?")
    expect(text).toContain("Q1.2: Mức nào?")
    expect(text).toContain('Free reply (the user answered in their own words instead of per question): "vẽ lại sơ đồ thôi"')
    expect(text).not.toContain("(no answer")
  })

  it("vòng trả lời tự do là đã trả lời: không còn câu chờ, câu mâu thuẫn không đổ vào dữ kiện thiếu, chữ gõ vào lời người yêu cầu", () => {
    const c = cr({ status: "awaiting_answers", clarifications: [freeRound] } as Partial<IChangeRequest>)
    expect(pendingQuestions(c)).toEqual([])
    expect(unansweredContradictions(c)).toEqual([])
    expect(roundAnswered(freeRound)).toBe(true)
    expect(crRequesterText(c)).toContain("vẽ lại sơ đồ thôi")
    expect(crQuery(c)).toContain("vẽ lại sơ đồ thôi")
  })
})
