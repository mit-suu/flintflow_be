import { describe, it, expect, vi } from "vitest"
import { ActionType, AiActionError } from "./ai-action.types.js"
import { crProposeSchema, parseResponse, type OpTransaction, type ChangeInstructionOutput, type ReviewOutput } from "./response-parser.js"

const expectAiError = (fn: () => unknown, code: string) => {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(AiActionError)
    expect((err as AiActionError).code).toBe(code)
    return
  }
  throw new Error(`Expected AiActionError ${code}`)
}

describe("parseResponse - schema pipeline (T03)", () => {
  it("DRAFT nhận opTransaction hợp lệ, kể cả bọc code fence", () => {
    const raw = '```json\n{"ops":[{"op":"set","path":"actors[id=A03].name","value":"Administrator","reason":"typo"},{"op":"renumber","path":"features[]"}]}\n```'
    const out = parseResponse<OpTransaction>(raw, ActionType.DRAFT)

    expect(out.ops).toHaveLength(2)
    expect(out.ops[0].path).toBe("actors[id=A03].name")
  })

  it("DRAFT từ chối op lạ - không trả raw text", () => {
    expectAiError(
      () => parseResponse('{"ops":[{"op":"replace","path":"actors[]"}]}', ActionType.DRAFT),
      "SCHEMA_MISMATCH"
    )
  })

  it("DRAFT không phải JSON → PARSE_FAILED", () => {
    expectAiError(() => parseResponse("Here is the section text...", ActionType.DRAFT), "PARSE_FAILED")
  })

  it("ELICIT chuẩn hoá question dạng chuỗi", () => {
    const out = parseResponse<{ reply: string; questions: Array<{ question: string }> }>(
      '{"reply":"Ok","questions":["Ai duyệt yêu cầu?"]}',
      ActionType.ELICIT
    )

    expect(out.questions[0].question).toBe("Ai duyệt yêu cầu?")
  })

  it("CHAT hỏng JSON vẫn cứu được câu hỏi có option object", () => {
    const raw = '{"reply":"Ok","questions":[{"question":"Nền tảng?","options":[{"label":"Web","description":"Trình duyệt"},{"label":"Mobile"}],"multiple":false},{"question":"Kể thêm?"'
    const out = parseResponse<{ questions: Array<{ question: string; options: Array<{ label: string }> }> }>(raw, ActionType.CHAT)
    expect(out.questions[0]).toMatchObject({ question: "Nền tảng?", options: [{ label: "Web" }, { label: "Mobile" }] })
    expect(out.questions[1]).toMatchObject({ question: "Kể thêm?", options: [] })
  })

  it("REVIEW đòi section_id và message", () => {
    const ok = parseResponse<ReviewOutput>(
      '{"flags":[{"level":"yellow","rule_id":"ambiguity","section_id":"function:FN07","message":"mơ hồ"}]}',
      ActionType.REVIEW
    )
    expect(ok.flags).toHaveLength(1)

    expectAiError(
      () => parseResponse('{"flags":[{"level":"yellow","message":"x"}]}', ActionType.REVIEW),
      "SCHEMA_MISMATCH"
    )
  })

  it("CHANGE_INSTRUCTION cần clarification_needed hoặc ops", () => {
    const ask = parseResponse<ChangeInstructionOutput>(
      '{"clarification_needed":"Đổi actor nào?"}',
      ActionType.CHANGE_INSTRUCTION
    )
    expect(ask.clarification_needed).toBeTruthy()

    expectAiError(() => parseResponse("{}", ActionType.CHANGE_INSTRUCTION), "SCHEMA_MISMATCH")
  })

  it("RENDER_FIX đòi puml", () => {
    const out = parseResponse<{ puml: string }>('{"puml":"@startuml\\n@enduml"}', ActionType.RENDER_FIX)
    expect(out.puml).toContain("@startuml")
  })
})

describe("parseResponse - mode 1 (FLF-171)", () => {
  const json = (v: unknown) => JSON.stringify(v)

  it("IMPORT_EXTRACT_FIELDS: theo thực thể, bắt buộc block nguồn, field_confidence mặc định {}", () => {
    const out = parseResponse(
      json({
        section_id: "fixed:2.1",
        items: [{ entity: "actors", key: null, value: { name: "Student" }, confidence: 0.9, source_block_ids: ["B0031"] }]
      }),
      ActionType.IMPORT_EXTRACT_FIELDS
    ) as { items: { field_confidence: Record<string, number> }[]; unmapped_block_ids: string[] }
    expect(out.items[0].field_confidence).toEqual({})
    expect(out.unmapped_block_ids).toEqual([])

    const base = { entity: "actors", key: null, value: { name: "x" }, confidence: 0.9, source_block_ids: ["B0031"] }
    expectAiError(() => parseResponse(json({ section_id: "s", items: [{ ...base, source_block_ids: [] }] }), ActionType.IMPORT_EXTRACT_FIELDS), "SCHEMA_MISMATCH")
    expectAiError(() => parseResponse(json({ section_id: "s", items: [{ ...base, entity: "flags" }] }), ActionType.IMPORT_EXTRACT_FIELDS), "SCHEMA_MISMATCH")
    expectAiError(() => parseResponse(json({ section_id: "s", items: [{ ...base, confidence: 1.2 }] }), ActionType.IMPORT_EXTRACT_FIELDS), "SCHEMA_MISMATCH")
  })

  it("IMPORT_SEMANTIC_CHECK / CR_CONSISTENCY: findings không có level (chỉ vàng)", () => {
    for (const at of [ActionType.IMPORT_SEMANTIC_CHECK, ActionType.CR_CONSISTENCY]) {
      const out = parseResponse(json({ findings: [{ rule: "ambiguity", section_id: "fixed:4.2.3", message: "\"quickly\" không đo được" }] }), at) as {
        findings: { block_ids: string[] }[]
      }
      expect(out.findings[0].block_ids).toEqual([])
    }
    expectAiError(() => parseResponse(json({ findings: [{ rule: "x", section_id: "s" }] }), ActionType.CR_CONSISTENCY), "SCHEMA_MISMATCH")
  })

  it("CR_CLARIFY: mơ hồ cần câu hỏi; rõ cần đích", () => {
    expect(parseResponse(json({ ambiguous: true, questions: ["Có tính mobile?"], targets: {} }), ActionType.CR_CLARIFY)).toMatchObject({ ambiguous: true })
    expect(parseResponse(json({ ambiguous: false, targets: { keywords: ["log out"] } }), ActionType.CR_CLARIFY)).toMatchObject({
      targets: { entity_paths: [], keywords: ["log out"] }
    })
    expectAiError(() => parseResponse(json({ ambiguous: true, questions: [], targets: {} }), ActionType.CR_CLARIFY), "SCHEMA_MISMATCH")
    expectAiError(() => parseResponse(json({ ambiguous: false, targets: {} }), ActionType.CR_CLARIFY), "SCHEMA_MISMATCH")
  })

  it("CR_PROPOSE: edit cần spine_ops (FLF-186), comment cần comment_text, not_related không kèm op", () => {
    const ok = parseResponse(
      json({
        locations: [
          { location_id: "L001", conclusion: "edit", reason: "r", spine_ops: [{ op: "set", path: "functions[id=FN04].name", value: "Sign out of all devices" }] },
          { location_id: "L002", conclusion: "not_related", reason: "chỉ nói về đăng nhập" }
        ]
      }),
      ActionType.CR_PROPOSE
    ) as { locations: { spine_ops: unknown[] }[] }
    expect(ok.locations[1].spine_ops).toEqual([])
    const bad = (loc: Record<string, unknown>) => expectAiError(() => parseResponse(json({ locations: [loc] }), ActionType.CR_PROPOSE), "SCHEMA_MISMATCH")
    bad({ location_id: "L001", conclusion: "edit", reason: "r" })
    bad({ location_id: "L001", conclusion: "edit", reason: "r", new_text: "chỉ có text, không op" })
    bad({ location_id: "L001", conclusion: "comment", reason: "r" })
    bad({ location_id: "L001", conclusion: "not_related", reason: "r", spine_ops: [{ op: "set", path: "actors[id=A1].name", value: "x" }] })
    bad({ location_id: "1", conclusion: "comment", reason: "r", comment_text: "c" })
  })

  it("CR_PROPOSE: explanation (câu nói với người yêu cầu) nhận khi có, sai kiểu thì bỏ - không làm hỏng cả lô", () => {
    const out = parseResponse(
      json({
        locations: [
          { location_id: "L001", conclusion: "not_related", reason: "r", explanation: "  Chỗ này nói chuyện khác nên mình giữ nguyên.  " },
          { location_id: "L002", conclusion: "not_related", reason: "r", explanation: 42 },
          { location_id: "L003", conclusion: "not_related", reason: "r" }
        ]
      }),
      ActionType.CR_PROPOSE
    ) as { locations: { explanation?: string }[] }
    expect(out.locations.map((l) => l.explanation)).toEqual(["Chỗ này nói chuyện khác nên mình giữ nguyên.", undefined, undefined])
  })
})

describe("parseResponse - translate_document (FLF-265)", () => {
  it("nhận lô có chuỗi và mảng chuỗi", () => {
    const raw =
      '```json\n{"items":[{"key":"actors[id=A01].name","text":"Quản trị viên"},{"key":"functions[id=FN3].normal","text":["Bước 1","Bước 2"]}]}\n```'
    const out = parseResponse<{ items: { key: string; text: string | string[] }[] }>(raw, ActionType.TRANSLATE_DOCUMENT)

    expect(out.items).toHaveLength(2)
    expect(out.items[1].text).toEqual(["Bước 1", "Bước 2"])
  })

  it("nhận lô rỗng; items không phải mảng / thiếu ⇒ SCHEMA_MISMATCH", () => {
    expect(parseResponse<{ items: unknown[] }>('{"items":[]}', ActionType.TRANSLATE_DOCUMENT).items).toEqual([])
    expectAiError(() => parseResponse('{"items":{"key":"a","text":"x"}}', ActionType.TRANSLATE_DOCUMENT), "SCHEMA_MISMATCH")
    expectAiError(() => parseResponse('{"result":[]}', ActionType.TRANSLATE_DOCUMENT), "SCHEMA_MISMATCH")
  })

  it("mục sai khuôn (key rỗng, text null / số / object) ⇒ bỏ đúng mục đó, giữ phần còn lại của lô", () => {
    const raw = JSON.stringify({
      items: [
        { key: "a", text: "Một" },
        { key: "", text: "x" },
        { key: "b", text: null },
        { key: "c", text: 3 },
        { key: "d", text: { vi: "x" } },
        "rác",
        { key: "e", text: ["Bước 1", "Bước 2"] }
      ]
    })
    const out = parseResponse<{ items: { key: string; text: string | string[] }[] }>(raw, ActionType.TRANSLATE_DOCUMENT)
    expect(out.items).toEqual([
      { key: "a", text: "Một" },
      { key: "e", text: ["Bước 1", "Bước 2"] }
    ])
  })

  it("chữ rỗng không làm hỏng cả lô - service bỏ đơn vị đó sau (fitTranslation)", () => {
    const raw = '{"items":[{"key":"a","text":"Một"},{"key":"b","text":"  "}]}'
    const out = parseResponse<{ items: { key: string; text: string }[] }>(raw, ActionType.TRANSLATE_DOCUMENT)
    expect(out.items.map((i) => i.key)).toEqual(["a", "b"])
  })
})

describe("parseResponse - localized cạnh ops (FLF-265 D16)", () => {
  const localized = [{ path: "actors[id=A03].name", value: "Quản trị viên" }]
  const op = { op: "set", path: "actors[id=A03].name", value: "Administrator" }

  it("opTransaction / discoveryStep / changeInstruction nhận localized tuỳ chọn; thiếu vẫn qua", () => {
    expect(parseResponse<OpTransaction>(JSON.stringify({ ops: [op], localized }), ActionType.DRAFT).localized).toEqual(localized)
    expect(parseResponse<OpTransaction>(JSON.stringify({ ops: [op], localized }), ActionType.RECONCILE).localized).toEqual(localized)
    expect(parseResponse<ChangeInstructionOutput>(JSON.stringify({ ops: [op], localized }), ActionType.CHANGE_INSTRUCTION).localized).toEqual(localized)
    expect(parseResponse<{ localized?: unknown }>(JSON.stringify({ reply: "ok", ops: [op], localized }), ActionType.DISCOVERY_STEP).localized).toEqual(localized)

    const plain = parseResponse<OpTransaction>(JSON.stringify({ ops: [op] }), ActionType.DRAFT)
    expect(plain).toEqual({ ops: [op] })
    expect(plain).not.toHaveProperty("localized")
    expect(parseResponse<ChangeInstructionOutput>(JSON.stringify({ clarification_needed: "Which actor?" }), ActionType.CHANGE_INSTRUCTION)).not.toHaveProperty("localized")
  })

  it("localized sai khuôn không bao giờ làm hỏng lượt ghi: mục hỏng bị bỏ, không phải mảng ⇒ coi như không có", () => {
    const messy = { ops: [op], localized: [{ path: "", value: "x" }, { value: "x" }, "x", null, ...localized] }
    expect(parseResponse<OpTransaction>(JSON.stringify(messy), ActionType.DRAFT).localized).toEqual(localized)
    expect(parseResponse<OpTransaction>(JSON.stringify({ ops: [op], localized: "Quản trị viên" }), ActionType.DRAFT).localized).toBeUndefined()
    expect(parseResponse<OpTransaction>(JSON.stringify({ ops: [op], localized: null }), ActionType.REVISION).ops).toEqual([op])
  })

  it("op vẫn theo opSchema đóng băng - localized nằm cạnh ops, không phải field của op", () => {
    expectAiError(() => parseResponse(JSON.stringify({ ops: [{ op: "move", path: "actors[]" }], localized }), ActionType.DRAFT), "SCHEMA_MISMATCH")
    const out = parseResponse<OpTransaction>(JSON.stringify({ ops: [{ ...op, localized: "x" }] }), ActionType.DRAFT)
    expect(out.ops[0]).not.toHaveProperty("localized")
  })
})

describe("parseResponse - sources cạnh ops (FLF-292)", () => {
  const op = { op: "set", path: "nfrs[id=N03].threshold", value: "3 s" }
  const sources = [{ path: "nfrs[id=N03]", paras: ["D1-P07"] }]

  it("opTransaction nhận sources tuỳ chọn; thiếu vẫn qua và không có key", () => {
    expect(parseResponse<OpTransaction>(JSON.stringify({ ops: [op], sources }), ActionType.DRAFT).sources).toEqual(sources)
    expect(parseResponse<OpTransaction>(JSON.stringify({ ops: [op] }), ActionType.DRAFT)).not.toHaveProperty("sources")
  })

  it("mục sai khuôn bị bỏ, không phải mảng ⇒ coi như không có - không bao giờ làm hỏng lượt ghi", () => {
    const messy = { ops: [op], sources: [{ path: "nfrs[id=N03]", paras: [] }, { paras: ["D1-P01"] }, { path: "x", paras: "D1-P01" }, null, ...sources] }
    expect(parseResponse<OpTransaction>(JSON.stringify(messy), ActionType.DRAFT).sources).toEqual(sources)
    expect(parseResponse<OpTransaction>(JSON.stringify({ ops: [op], sources: "D1-P07" }), ActionType.REVISION).sources).toBeUndefined()
  })
})

describe("IMPORT_EXTRACT_DIAGRAM - sơ đồ triển khai (FLF-390, QLHS 11/11 bug #11)", () => {
  it("item deployment_nodes đọc từ ảnh qua được schema (trước đây trượt ⇒ ảnh H6 'failed', Spine không có nút triển khai)", () => {
    const out = {
      section_id: "slot:distribution",
      diagram_kind: "deployment",
      items: [
        { entity: "deployment_nodes", key: null, value: { name: "Máy chủ ứng dụng", kind: "device", parent: null, artifacts: [], components: ["QLHS API"], links: [{ to: "CSDL", protocol: "TCP" }] }, confidence: 0.9, source_block_ids: ["B0537"] }
      ],
      unmapped_block_ids: []
    }
    const parsed = parseResponse<{ items: { entity: string }[] }>(JSON.stringify(out), ActionType.IMPORT_EXTRACT_DIAGRAM)
    expect(parsed.items.map((i) => i.entity)).toEqual(["deployment_nodes"])
  })
})

describe("FLF-449: review nhận quote và target_id (S-9.2, S-8.4)", () => {
  const review = (flags: unknown[]) => parseResponse<ReviewOutput>(JSON.stringify({ flags }), ActionType.REVIEW).flags

  it("parse được quote và target_id", () => {
    const [flag] = review([{ level: "yellow", rule_id: "requirement_conflict", section_id: "function:FN12", target_id: "FN12", quote: "up to 24 hours", message: "Conflict." }])
    expect(flag).toMatchObject({ quote: "up to 24 hours", target_id: "FN12" })
    expect(review([{ level: "yellow", section_id: "fixed:1", target_id: null, message: "m" }])[0].target_id).toBeNull()
  })

  it("output cũ không có hai trường vẫn parse (S-9.3)", () => {
    const [flag] = review([{ level: "yellow", rule_id: "goal_not_covered", section_id: "fixed:1", message: "Goal 2 is not covered." }])
    expect(flag.quote).toBeUndefined()
    expect(flag.target_id).toBeUndefined()
  })
})

describe("FLF-449: thẻ phương án ELICIT (ưu / nhược / rủi ro, luật khuyến nghị 03 #3)", () => {
  type Q = { question: string; options: Array<Record<string, unknown>>; recommendation_reason?: string }
  const elicit = (questions: unknown[]) =>
    parseResponse<{ questions: Q[] }>(JSON.stringify({ reply: "Ok", questions }), ActionType.ELICIT).questions

  it("giữ pros / cons / risks / recommended / recommendation_reason (trước đây bị cắt)", () => {
    const [q] = elicit([
      {
        question: "Ai duyệt đơn nghỉ?",
        topic_key: "leave_approval",
        recommendation_reason: "Bạn nói trưởng khoa đang ký giấy hằng ngày",
        options: [
          { label: "Trưởng khoa (Khuyến nghị)", pros: ["Nhanh"], cons: ["Dồn việc cho trưởng khoa"], risks: ["Giả định trưởng khoa luôn có mặt"] },
          { label: "Phòng nhân sự", pros: ["Thống nhất"] }
        ]
      }
    ])
    expect(q.recommendation_reason).toBe("Bạn nói trưởng khoa đang ký giấy hằng ngày")
    expect(q.options).toEqual([
      { label: "Trưởng khoa (Khuyến nghị)", pros: ["Nhanh"], cons: ["Dồn việc cho trưởng khoa"], risks: ["Giả định trưởng khoa luôn có mặt"], recommended: true },
      { label: "Phòng nhân sự", pros: ["Thống nhất"] }
    ])
  })

  it("khuyến nghị thiếu lý do ⇒ bỏ cờ + đuôi, giữ thẻ, ghi log", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {})
    const [q] = elicit([{ question: "Uptime?", topic_key: "uptime", options: [{ label: "99.9% (Khuyến nghị)", description: "Chuẩn SaaS" }, "99%"] }])
    expect(q.options).toEqual([{ label: "99.9%", description: "Chuẩn SaaS" }, { label: "99%" }])
    expect(q.recommendation_reason).toBeUndefined()
    expect(info).toHaveBeenCalledWith(expect.stringContaining("recommendation_dropped scope=elicit reason=missing_reason count=1 topics=uptime"))
    info.mockRestore()
  })

  it("model chỉ trả recommended: true ⇒ vẫn gắn đuôi cho client / script cũ đọc", () => {
    const [q] = elicit([
      { question: "Kênh nhắc lịch nào?", recommendation_reason: "Bạn nói bệnh nhân lớn tuổi ít dùng ứng dụng", options: [{ label: "SMS", recommended: true }, { label: "Zalo" }] }
    ])
    expect(q.options[0]).toEqual({ label: "SMS (Khuyến nghị)", recommended: true })
  })

  it("không khuyến nghị ⇒ các phương án ngang nhau, lý do lạc bị bỏ", () => {
    const [q] = elicit([{ question: "Bố cục?", recommendation_reason: "r", options: [{ label: "Lưới" }, { label: "Danh sách" }] }])
    expect(q.options).toEqual([{ label: "Lưới" }, { label: "Danh sách" }])
    expect(q.recommendation_reason).toBeUndefined()
  })

  it("CHAT (lát 2 chưa đòi lý do) giữ trường mới, không bỏ khuyến nghị", () => {
    const out = parseResponse<{ questions: Q[] }>(
      JSON.stringify({ reply: "Ok", questions: [{ question: "Nền tảng?", options: [{ label: "Web (Khuyến nghị)", cons: ["Cần mạng"] }, "Mobile"] }] }),
      ActionType.CHAT
    )
    expect(out.questions[0].options[0]).toEqual({ label: "Web (Khuyến nghị)", cons: ["Cần mạng"], recommended: true })
  })
})

describe("parseResponse - answered_questions (FLF-472)", () => {
  it("REVISION nhận answered_questions; mục thiếu answer bị bỏ, không làm hỏng lô; id rỗng ⇒ null", () => {
    const raw = JSON.stringify({
      ops: [],
      answered_questions: [{ id: "OR10", answer: "10 năm" }, { id: "OR11" }, { id: "", question: "Còn ai khác dùng?", topic_key: "roles", answer: "Đủ rồi" }]
    })
    const out = parseResponse<OpTransaction>(raw, ActionType.REVISION)
    expect(out.answered_questions).toEqual([
      { id: "OR10", answer: "10 năm", question: undefined, topic_key: undefined },
      { id: null, answer: "Đủ rồi", question: "Còn ai khác dùng?", topic_key: "roles" }
    ])
  })

  it("không phải mảng ⇒ coi như không có", () => {
    expect(parseResponse<OpTransaction>('{"ops":[],"answered_questions":"x"}', ActionType.REVISION).answered_questions).toBeUndefined()
  })
})

describe("FLF-511: crProposeSchema.diagram_targets", () => {
  const base = { locations: [{ location_id: "L001", conclusion: "not_related", reason: "x", spine_ops: [] }] }
  it("nhận diagram_targets đúng hình; thiếu ⇒ không có", () => {
    const ok = crProposeSchema.parse({ ...base, diagram_targets: [{ element_id: "UC31", target: "CS04:2", reason: "cùng tác nhân" }] })
    expect(ok.diagram_targets).toEqual([{ element_id: "UC31", target: "CS04:2", reason: "cùng tác nhân" }])
    expect(crProposeSchema.parse(base).diagram_targets).toBeUndefined()
  })
  it("diagram_targets sai hình ⇒ bỏ qua, không làm hỏng đề xuất", () => {
    const out = crProposeSchema.parse({ ...base, diagram_targets: "CS04:2" })
    expect(out.diagram_targets).toBeUndefined()
    expect(out.locations).toHaveLength(1)
  })
})

describe("CHAT giữ cờ rẽ luồng (FLF-546)", () => {
  it("edit_request / clarify_reply không bị zod lọc mất", () => {
    const out = parseResponse<{ edit_request?: boolean; clarify_reply?: boolean }>(JSON.stringify({ reply: "ok", questions: [], edit_request: true, clarify_reply: true }), ActionType.CHAT)
    expect(out.edit_request).toBe(true)
    expect(out.clarify_reply).toBe(true)
  })

  it("withdraw (bỏ cả yêu cầu thay đổi) không bị zod lọc mất", () => {
    const out = parseResponse<{ withdraw?: boolean }>(JSON.stringify({ reply: "Chắc chưa?", questions: [], withdraw: true }), ActionType.CHAT)
    expect(out.withdraw).toBe(true)
  })
})
