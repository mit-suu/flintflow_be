/** FLF-555: đáp án của câu hỏi mâu thuẫn ⇒ phần tử phải sửa. */
import { describe, expect, it } from "vitest"
import { answerListsEdits, elementPathsOf, leftUnedited, requiredEdits } from "./answer-edits.js"
import { newContradictions } from "./clarify.service.js"
import type { CrClarification } from "./change-request.model.js"
import type { Spine } from "../spine/spine.types.js"

const spine = {
  project: {},
  functions: [{ id: "FR-3.7.5" }, { id: "FR-3.6.4" }, { id: "FR-3.7.7" }],
  nfrs: [{ id: "NFR-27" }]
} as unknown as Spine

const ALL = "Giữ NFR-27: sửa FR-3.7.5, FR-3.6.4 và FR-3.7.7"
const DROP = "Bỏ giới hạn ở NFR-27"
const EXCEPT = "Giữ giới hạn 3 lần, giữ riêng FR-3.7.7 như cũ"
const round = (answer: string, over: Partial<CrClarification> = {}): CrClarification => ({
  round: 1,
  questions: ["Chạy lại mấy lần?"],
  answers: [answer],
  suggestions: [[ALL, DROP, EXCEPT]],
  suggestion_edits: [[["FR-3.7.5", "FR-3.6.4", "FR-3.7.7"], ["NFR-27"], ["FR-3.7.5", "FR-3.6.4"]]],
  kinds: ["contradiction"],
  ...over
})
const cr = (clarifications: CrClarification[], after_round?: number) => ({ clarifications, amendments: after_round === undefined ? [] : [{ text: "x", at: new Date(), after_round }] })
const paths = (c: ReturnType<typeof cr>) => requiredEdits(c, spine).map((r) => r.path)

describe("requiredEdits", () => {
  it("chọn đáp án nào thì đúng các phần tử của đáp án đó; mã chỉ được nhắc để giữ nguyên thì không", () => {
    expect(paths(cr([round(ALL)]))).toEqual(["functions[id=FR-3.7.5]", "functions[id=FR-3.6.4]", "functions[id=FR-3.7.7]"])
    expect(paths(cr([round(DROP)]))).toEqual(["nfrs[id=NFR-27]"])
    expect(paths(cr([round(EXCEPT)]))).not.toContain("functions[id=FR-3.7.7]")
  })

  it("câu tự gõ, bỏ trống, CR cũ không có danh sách ⇒ rỗng", () => {
    expect(paths(cr([round("3 lần thôi")]))).toEqual([])
    expect(paths(cr([round("")]))).toEqual([])
    expect(paths(cr([round(ALL, { suggestion_edits: undefined })]))).toEqual([])
  })

  it("vòng sau thắng vòng trước; đáp án trước lần gộp lệnh cuối không còn hiệu lực", () => {
    expect(paths(cr([round(ALL), round(DROP, { round: 2 })]))).toEqual(["nfrs[id=NFR-27]"])
    expect(paths(cr([round(ALL)], 1))).toEqual([])
  })

  it("answerListsEdits phân biệt lựa chọn có danh sách với câu tự gõ", () => {
    expect(answerListsEdits(cr([round(ALL)]), ALL)).toBe(true)
    expect(answerListsEdits(cr([round("3 lần thôi")]), "3 lần thôi")).toBe(false)
  })
})

it("elementPathsOf nhận mã lẫn path, bỏ mã không có thật", () => {
  expect(elementPathsOf(spine, ["fr-3.7.5", "functions[id=FR-3.7.5].abnormal", "FR-9.9"])).toEqual(["functions[id=FR-3.7.5]"])
})

it("leftUnedited: người dùng đã tự quyết hoặc AI đang cảnh báo thì không tính", () => {
  const l = { conclusion: "not_related", manual: false, warning: null, kept_intent: false } as const
  expect(leftUnedited(l)).toBe(true)
  expect(leftUnedited({ ...l, conclusion: "edit" })).toBe(false)
  expect(leftUnedited({ ...l, manual: true })).toBe(false)
  expect(leftUnedited({ ...l, conclusion: "comment", warning: { text: "a", reason: "b" } })).toBe(false)
})

it("newContradictions giữ danh sách phần tử khớp lựa chọn khi bỏ lựa chọn trùng; lệch số lượng ⇒ bỏ", () => {
  const found = { question: "FR-3.7.5 khác NFR-27?", suggestions: [ALL, ALL, DROP] }
  expect(newContradictions({ clarifications: [] }, [{ ...found, suggestion_edits: [["FR-3.7.5"], ["FR-3.7.5"], ["NFR-27"]] }])[0].suggestion_edits).toEqual([["FR-3.7.5"], ["NFR-27"]])
  expect(newContradictions({ clarifications: [] }, [{ ...found, suggestion_edits: [["FR-3.7.5"]] }])[0].suggestion_edits).toBeUndefined()
})
