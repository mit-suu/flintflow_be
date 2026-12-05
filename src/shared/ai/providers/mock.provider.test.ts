/**
 * Provider mock phải trả output **hợp schema** của từng ActionType (T24).
 *
 * Trước T24 nó luôn trả `{status, message, promptSnippet}`, nên bật mock thì step chết ở bước parse
 * chứ không đi được tới gate — chính là lý do e2e của T23 không phủ được bước AI. Test này khoá lại
 * điều đó bằng cách parse đầu ra bằng đúng schema mà `response-parser.ts` dùng.
 */
import { describe, expect, it } from "vitest"
import { callMockLLM, mockOutputFor, mockMigrationResolve, mockTranslateItems } from "./mock.provider.js"
import { ActionType } from "../ai-action.types.js"
import {
  changeInstructionSchema,
  crRecordSummarySchema,
  discoveryStepSchema,
  elicitSchema,
  findingsSchema,
  importExtractDiagramSchema,
  importExtractSchema,
  opTransactionSchema,
  renderFixSchema,
  reviewSchema,
  translateDocumentSchema
} from "../response-parser.js"

/** Bóc khối ```json ... ``` giống đường parse thật. */
const json = (text: string): unknown => JSON.parse(text.replace(/^```json\n/, "").replace(/\n```$/, ""))

const outputOf = (actionType: string): unknown => {
  const text = mockOutputFor(actionType, "prompt bất kỳ")
  expect(text, `${actionType} phải có output riêng`).not.toBeNull()
  return json(text as string)
}

describe("mockOutputFor - đúng schema theo ActionType", () => {
  it.each([ActionType.DRAFT, ActionType.REGENERATE, ActionType.REVISION, ActionType.GLOSSARY_SCAN, ActionType.RECONCILE])(
    "%s trả opTransaction với lô op rỗng",
    (actionType) => {
      const parsed = opTransactionSchema.parse(outputOf(actionType))
      expect(parsed.ops).toEqual([])
      expect(parsed.notes).toContain("MOCK AI")
    }
  )

  it.each([ActionType.ELICIT, ActionType.DISCOVERY_STEP])("%s trả elicit không câu hỏi", (actionType) => {
    const parsed = elicitSchema.parse(outputOf(actionType))
    expect(parsed.questions).toEqual([])
    expect(parsed.reply).toContain("MOCK AI")
    // discovery_step dùng schema mở rộng — cùng payload phải qua được cả hai
    expect(() => discoveryStepSchema.parse(outputOf(actionType))).not.toThrow()
  })

  it.each([ActionType.REVIEW, ActionType.CONSISTENCY_PASS])("%s trả danh sách cờ rỗng", (actionType) => {
    expect(reviewSchema.parse(outputOf(actionType)).flags).toEqual([])
  })

  it("change_instruction trả clarification_needed (lô op rỗng bị schema từ chối)", () => {
    const parsed = changeInstructionSchema.parse(outputOf(ActionType.CHANGE_INSTRUCTION))
    expect(parsed.clarification_needed).toBeTruthy()
    // Chứng minh vì sao không dùng `ops: []` ở đây
    expect(() => changeInstructionSchema.parse({ ops: [] })).toThrow()
  })

  it("import (mode 1 I-4, 1.11) trả output hợp schema - chạy được luồng import với mock", () => {
    expect(importExtractSchema.parse(outputOf(ActionType.IMPORT_EXTRACT_FIELDS)).items).toEqual([])
    expect(importExtractDiagramSchema.parse(outputOf(ActionType.IMPORT_EXTRACT_DIAGRAM)).diagram_kind).toBe("other")
    expect(findingsSchema.parse(outputOf(ActionType.IMPORT_SEMANTIC_CHECK)).findings).toEqual([])
    expect(findingsSchema.parse(outputOf(ActionType.IMPORT_CROSS_CHECK)).findings).toEqual([])
  })

  it("render_fix trả puml biên dịch được về mặt hình dạng", () => {
    const parsed = renderFixSchema.parse(outputOf(ActionType.RENDER_FIX))
    expect(parsed.puml.startsWith("@startuml")).toBe(true)
    expect(parsed.puml.trimEnd().endsWith("@enduml")).toBe(true)
  })

  it("translate_document (FLF-265 §2.5): 'dịch' giả từng item của lô bằng tiền tố [vi], mảng giữ độ dài; hợp schema", () => {
    const items = [
      { key: "actors[id=A01].name", text: "Librarian" },
      { key: "functions[id=FN1].normal", text: ["Open the form.", "", "Save."] },
      { key: "messages[id=M1].text", text: 'Text with "Items:" inside' }
    ]
    const prompt = [
      "You translate a batch of texts from a Software Requirements Specification from English into Vietnamese.",
      "",
      "Glossary (English → Vietnamese):",
      "(none)",
      "",
      "Items:",
      JSON.stringify(items, null, 2)
    ].join("\r\n")
    const parsed = translateDocumentSchema.parse(json(mockOutputFor(ActionType.TRANSLATE_DOCUMENT, prompt) as string))
    expect(parsed.items).toEqual([
      { key: "actors[id=A01].name", text: "[vi] Librarian" },
      { key: "functions[id=FN1].normal", text: ["[vi] Open the form.", "", "[vi] Save."] },
      { key: "messages[id=M1].text", text: '[vi] Text with "Items:" inside' }
    ])
    // Không đọc được lô ⇒ không có item (service dừng vì lô không tiến)
    expect(translateDocumentSchema.parse(json(mockOutputFor(ActionType.TRANSLATE_DOCUMENT, "prompt bất kỳ") as string)).items).toEqual([])
    expect(mockTranslateItems("Items:\nkhông phải JSON")).toEqual([])
  })

  it("ActionType ngoài pipeline (chat) không có output riêng - rơi về văn bản tự do", () => {
    expect(mockOutputFor(ActionType.CHAT, "xin chào")).toBeNull()
    expect(mockOutputFor(undefined, "xin chào")).toBeNull()
  })
})

describe("callMockLLM", () => {
  it("dùng actionType của providerConfig và đếm token theo độ dài thật", async () => {
    const res = await callMockLLM("một prompt draft", { provider: "mock", model: "mock", actionType: ActionType.DRAFT })
    expect(opTransactionSchema.parse(json(res.text)).ops).toEqual([])
    expect(res.promptTokens).toBeGreaterThan(0)
    expect(res.completionTokens).toBeGreaterThan(0)
    expect(res.raw).toMatchObject({ mock: true, actionType: ActionType.DRAFT })
  })

  it("không có actionType thì vẫn trả JSON hợp lệ (đường chat cũ)", async () => {
    const res = await callMockLLM("Tóm tắt tài liệu này", { provider: "mock", model: "mock" })
    expect(json(res.text)).toHaveProperty("summary")
  })
})

describe("mockOutputFor - cr_record_summary (FLF-492)", () => {
  it("trả mỗi dòng của khối Rows với câu dựng sẵn rút gọn, đúng schema; không đọc được ⇒ rows rỗng", () => {
    const rows = [
      { cr_id: "CR-001", kind: "A", built: "Add use case UC-05", changes: [] },
      { cr_id: "CR-001", kind: "D", built: "Delete message MSG-63", changes: [] }
    ]
    const prompt = ["Document language: English", "", "Rows:", JSON.stringify(rows)].join("\n")
    const parsed = crRecordSummarySchema.parse(json(mockOutputFor(ActionType.CR_RECORD_SUMMARY, prompt) as string))
    expect(parsed.rows).toEqual([
      { cr_id: "CR-001", kind: "A", text: "[MOCK AI] Add use case UC-05" },
      { cr_id: "CR-001", kind: "D", text: "[MOCK AI] Delete message MSG-63" }
    ])
    expect(crRecordSummarySchema.parse(json(mockOutputFor(ActionType.CR_RECORD_SUMMARY, "prompt bất kỳ") as string)).rows).toEqual([])
  })
})

describe("mockMigrationResolve (đổi mẫu)", () => {
  it("table_map ghép cột cùng tên; split_map đưa mọi phần vào heading đầu; kind khác không giải quyết", () => {
    const table = mockMigrationResolve('- Kind: `table_map`\nold_columns: ["Version","Note"]\nnew_columns: ["version","Author"]\nallowed choices: map_by_header')
    expect(table.column_map).toEqual([
      { new_column: "version", old_column: "Version" },
      { new_column: "Author", old_column: null }
    ])
    const split = mockMigrationResolve('- Kind: `split_map`\n- index: 0 | A\n- index: 2 | B\nunit: block\ncandidates: ["n1","n2"]')
    expect(split.block_targets).toEqual([
      { index: 0, new_key: "n1" },
      { index: 2, new_key: "n1" }
    ])
    expect(mockMigrationResolve("- Kind: `conflict`").choice).toBeNull()
  })
})
