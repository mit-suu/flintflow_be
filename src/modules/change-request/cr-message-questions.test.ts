import { describe, expect, it } from "vitest"
import { chatQuestions } from "./cr-message.service.js"

describe("chatQuestions - câu hỏi AI đặt kèm lời trả lời trong khung CR", () => {
  it("nhận chuỗi và { question, options[{label}] }, bỏ mục hỏng", () => {
    expect(
      chatQuestions([
        { question: " Ngưỡng thời gian là bao nhiêu? ", options: [{ label: "60 giây" }, { label: " " }, "5 phút"] },
        "Báo lỗi cho ai?",
        { question: "" },
        42
      ])
    ).toEqual([
      { question: "Ngưỡng thời gian là bao nhiêu?", options: ["60 giây", "5 phút"] },
      { question: "Báo lỗi cho ai?", options: [] }
    ])
  })
  it("không phải mảng ⇒ không có câu hỏi; tối đa 4 câu", () => {
    expect(chatQuestions(undefined)).toEqual([])
    expect(chatQuestions(["a", "b", "c", "d", "e"])).toHaveLength(4)
  })
})
