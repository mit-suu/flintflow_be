/**
 * mock.provider.ts
 * ─────────────────────────────────────────────────────────────────
 * Provider không gọi mạng. Dùng cho CI, smoke test và phát triển UI khi không muốn tốn credit.
 *
 * **T24 — output phải hợp schema.** Bản trước luôn trả `{status, message, promptSnippet}`, không khớp
 * `opTransactionSchema` / `elicitSchema` / `reviewSchema`, nên bật mock thì step chết ở bước parse chứ
 * không đi được tới gate (ghi trong `docs/spec-gaps.md`, chặn e2e phủ bước AI — T23). Giờ mỗi
 * `ActionType` nhận đúng hình đầu ra mà `response-parser.ts` chờ đợi:
 *
 * | ActionType | Trả về |
 * | --- | --- |
 * | `draft` `regenerate` `revision` `glossary_scan` `reconcile` | `{ ops: [], notes }` |
 * | `change_instruction` | `{ clarification_needed }` — lô op rỗng bị schema từ chối |
 * | `elicit` `discovery_step` | `{ reply, questions: [] }` |
 * | `review` `consistency_pass` | `{ flags: [] }` |
 * | `render_fix` | `{ puml }` |
 * | `import_extract_fields` `import_extract_diagram` | `{ section_id, items: [] }` (+ `diagram_kind: "other"`) — mode 1 chạy được I-4 |
 * | `import_semantic_check` `import_cross_check` | `{ findings: [] }` |
 * | `cr_record_summary` | `{ rows }` — mỗi dòng của khối `Rows:` (một dòng JSON) với câu dựng sẵn rút gọn, tiền tố `[MOCK AI] ` |
 * | `translate` | `{ statement }` |
 * | `translate_document` | `{ items }` — mỗi item của lô trong prompt, chữ thêm tiền tố `[vi] ` |
 * | `knowledge_answer` | `{ grounded, answer, claims }` — trích chunk `K1` nếu prompt có chunk, không có ⇒ `grounded: false` |
 * | `knowledge_judge` `knowledge_norag` (chỉ eval FLF-267, không phải ActionType) | điểm chấm / câu trả lời mẫu |
 * | còn lại (`chat`, `summarize_document`) | văn bản tự do như cũ |
 *
 * **Lô op rỗng là cố ý.** Mock không biết gì về Spine nên không thể sinh op hợp bất biến; `ops: []`
 * hợp lệ (`draft-to-ops` coi là "Spine đã đủ cho step này"), đi qua đúng op engine và cho step chạy
 * tới gate. Nó chứng minh **đường đi**, không chứng minh nội dung — muốn kiểm nội dung thì dùng
 * fixture op-case (`fixtures/op-cases/`) hoặc provider thật với `E2E_AI=1`.
 */
import { AiProviderConfig, AiActionError } from "../ai-action.types.js"
import { LLMResponse, LlmCallOptions } from "./provider.types.js"

const OP_TRANSACTION_ACTIONS = new Set(["draft", "regenerate", "revision", "glossary_scan", "reconcile"])
const ELICIT_ACTIONS = new Set(["elicit", "discovery_step"])
const REVIEW_ACTIONS = new Set(["review", "consistency_pass"])
const IMPORT_EXTRACT_ACTIONS = new Set(["import_extract_fields", "import_extract_diagram"])
const FINDINGS_ACTIONS = new Set(["import_semantic_check", "import_cross_check"])

const MOCK_PUML = "@startuml\ntitle Mock diagram\nactor User\n@enduml"

const fenced = (value: unknown): string => "```json\n" + JSON.stringify(value, null, 2) + "\n```"

/** Mã ngôn ngữ đích theo tên trong prompt `translate_document` ("… into Vietnamese."). */
const TARGET_CODES: Record<string, string> = { Vietnamese: "vi", English: "en" }

/**
 * FLF-265 §2.5: "dịch" giả một lô `translate_document` — đọc khối `Items:` (JSON, cuối prompt) và trả mỗi key với tiền tố
 * `[vi] ` (mảng thì tiền tố từng phần tử, giữ độ dài). Cho FE / dev / E2E chạy thử vòng dịch theo lô tới `remaining = 0`
 * mà không gọi model. Không đọc được lô ⇒ `[]` (service dừng vì lô không tiến).
 */
export const mockTranslateItems = (prompt: string): { key: string; text: string | string[] }[] => {
  // Dòng `Items:` đứng riêng — trong JSON của lô xuống dòng đã được escape nên chữ của user không giả được dòng này
  const markers = [...prompt.matchAll(/(?:^|\n)Items:\r?\n/g)]
  const last = markers[markers.length - 1]
  if (!last || last.index === undefined) return []
  let items: unknown
  try {
    items = JSON.parse(prompt.slice(last.index + last[0].length).trim())
  } catch {
    return []
  }
  if (!Array.isArray(items)) return []
  const target = /into (\w+)/.exec(prompt)?.[1]
  const tag = `[${TARGET_CODES[target ?? ""] ?? "vi"}] `
  return items.flatMap((item): { key: string; text: string | string[] }[] => {
    if (typeof item !== "object" || item === null) return []
    const { key, text } = item as { key?: unknown; text?: unknown }
    if (typeof key !== "string") return []
    if (typeof text === "string") return [{ key, text: tag + text }]
    if (Array.isArray(text) && text.every((t) => typeof t === "string")) return [{ key, text: text.map((t) => (t.trim() ? tag + t : t)) }]
    return []
  })
}

/**
 * FLF-492: "viết gọn" giả — đọc khối `Rows:` (một dòng JSON ngay sau nhãn) và trả mỗi dòng với câu dựng sẵn cắt còn 60 ký tự. Cho
 * FE / dev / E2E chạy thử tuỳ chọn "AI viết gọn" mà không gọi model. Không đọc được ⇒ `[]`.
 */
/**
 * Đổi mẫu (TEMPLATE_MIGRATION_RESOLVE) không gọi mạng: `table_map` ⇒ cột mới ghép cột cũ cùng tên (không phân biệt hoa thường), còn lại
 * để trống; `split_map` ⇒ mọi phần vào heading đầu; kind khác ⇒ không giải quyết được (bước áp dụng dùng cách an toàn).
 */
export const mockMigrationResolve = (prompt: string): Record<string, unknown> => {
  const empty = { ops: [], choice: null, column_map: [], item_targets: [], block_targets: [] }
  const kind = /- Kind: `(\w+)`/.exec(prompt)?.[1]
  const list = (name: string): string[] => {
    try {
      const raw = new RegExp(`^${name}: (\\[.*\\])$`, "m").exec(prompt)?.[1]
      return raw ? (JSON.parse(raw) as string[]) : []
    } catch {
      return []
    }
  }
  if (kind === "table_map") {
    const old = list("old_columns")
    const column_map = list("new_columns").map((c) => ({ new_column: c, old_column: old.find((o) => o.trim().toLowerCase() === c.trim().toLowerCase()) ?? null }))
    return { ...empty, column_map, notes: "[MOCK AI] Xếp cột theo tên." }
  }
  if (kind === "split_map") {
    const first = list("candidates")[0]
    if (!first) return { ...empty, notes: "[MOCK AI] Không chia được." }
    const ids = [...prompt.matchAll(/^- id: (\S+) \|/gm)].map((m) => ({ id: m[1], new_key: first }))
    const blocks = [...prompt.matchAll(/^- index: (\d+) \|/gm)].map((m) => ({ index: Number(m[1]), new_key: first }))
    return { ...empty, item_targets: ids, block_targets: blocks, notes: "[MOCK AI] Chia vào heading đầu." }
  }
  return { ...empty, notes: "[MOCK AI] Không giải quyết được." }
}

export const mockRecordSummaryRows =(prompt: string): { cr_id: string; kind: string; text: string }[] => {
  const markers = [...prompt.matchAll(/(?:^|\n)Rows:\r?\n/g)]
  const last = markers[markers.length - 1]
  if (!last || last.index === undefined) return []
  let rows: unknown
  try {
    rows = JSON.parse(prompt.slice(last.index + last[0].length).split(/\r?\n/, 1)[0].trim())
  } catch {
    return []
  }
  if (!Array.isArray(rows)) return []
  return rows.flatMap((row) => {
    const { cr_id, kind, built } = (row ?? {}) as { cr_id?: unknown; kind?: unknown; built?: unknown }
    if (typeof cr_id !== "string" || typeof kind !== "string" || typeof built !== "string") return []
    return [{ cr_id, kind, text: `[MOCK AI] ${built.slice(0, 60)}` }]
  })
}

/** Đầu ra hợp schema của `response-parser.ts` cho từng `call_kind`; `null` ⇒ dùng nhánh văn bản tự do. */
export const mockOutputFor = (actionType: string | undefined, prompt: string): string | null => {
  if (!actionType) return null
  if (OP_TRANSACTION_ACTIONS.has(actionType)) {
    return fenced({ ops: [], notes: "[MOCK AI] Không sinh op: provider mock không đọc được Spine." })
  }
  if (actionType === "change_instruction") {
    // `changeInstructionSchema` đòi `clarification_needed` HOẶC ít nhất một op — mock chỉ có vế đầu.
    return fenced({ clarification_needed: "[MOCK AI] Provider mock không diễn giải được yêu cầu sửa." })
  }
  if (ELICIT_ACTIONS.has(actionType)) {
    return fenced({ reply: "[MOCK AI] Đã ghi nhận, không có câu hỏi thêm.", questions: [] })
  }
  if (REVIEW_ACTIONS.has(actionType)) {
    return fenced({ flags: [] })
  }
  if (actionType === "translate") {
    return fenced({ statement: "[MOCK AI] Translated assumption." })
  }
  if (actionType === "cr_record_summary") {
    return fenced({ rows: mockRecordSummaryRows(prompt) })
  }
  if (actionType === "template_migration_resolve") {
    return fenced(mockMigrationResolve(prompt))
  }
  if (actionType === "translate_document") {
    return fenced({ items: mockTranslateItems(prompt) })
  }
  if (actionType === "knowledge_answer") {
    // Nhãn chunk thật nằm đầu dòng `[K1] source: …` — ví dụ trong SKILL.md cũng có chữ `[K1]` nên không dò chữ trơn
    const label = /^\[(K\d+)\] source:/m.exec(prompt)?.[1]
    return fenced(
      label
        ? { grounded: true, answer: `[MOCK AI] Câu trả lời mẫu theo ${label}.`, claims: [{ text: "[MOCK AI] Ý mẫu.", refs: [label] }] }
        : { grounded: false, answer: "[MOCK AI] Không có chunk.", claims: [] }
    )
  }
  if (actionType === "knowledge_judge") {
    return fenced({ correct: 0.5, faithful: true, abstained: false, notes: "[MOCK AI] judge" })
  }
  if (actionType === "knowledge_norag") {
    return fenced({ answer: "[MOCK AI] Câu trả lời không dùng tri thức." })
  }
  if (actionType === "render_fix") {
    return fenced({ puml: MOCK_PUML, notes: `[MOCK AI] ${prompt.slice(0, 40).replace(/\s+/g, " ")}` })
  }
  if (IMPORT_EXTRACT_ACTIONS.has(actionType)) {
    // Không trích gì: văn xuôi giữ nguyên văn ở finalize. Code dùng `section_id` của chính nó, không đọc lại từ đây.
    return fenced({ section_id: "mock", items: [], unmapped_block_ids: [], ...(actionType === "import_extract_diagram" ? { diagram_kind: "other" } : {}) })
  }
  if (FINDINGS_ACTIONS.has(actionType)) {
    return fenced({ findings: [] })
  }
  return null
}

const freeText = (prompt: string): string => {
  if (prompt.includes("Tóm tắt") || prompt.includes("summarize")) {
    return fenced({
      summary: "[MOCK AI] Bản tóm tắt mẫu hệ thống FlintFlow. Phân tích yêu cầu và quy trình thực thi ngắn gọn.",
      keyPoints: [
        "Khởi tạo hệ thống quản lý Prompt Template (UC83)",
        "Hỗ trợ Multi-provider: GLM, Gemini, Anthropic & Mock AI",
        "Kiểm tra và thử nghiệm biến template real-time"
      ]
    })
  }
  if (prompt.includes("Trích xuất") || prompt.includes("extract")) {
    return fenced({
      entities: [
        { name: "User", type: "Actor", description: "Người dùng hệ thống" },
        { name: "PromptTemplate", type: "Entity", description: "Cấu hình mẫu prompt và model AI" }
      ],
      requirements: ["Đăng nhập qua Email/Mật khẩu hoặc Google", "Quản lý phiên bản template và rollback"]
    })
  }
  return fenced({
    status: "success",
    message: "[MOCK AI] Phản hồi thử nghiệm thành công cho Prompt Template.",
    promptSnippet: `${prompt.slice(0, 80).replace(/"/g, "'").replace(/\n/g, " ")}...`
  })
}

export const callMockLLM = async (prompt: string, providerConfig: AiProviderConfig, options: LlmCallOptions = {}): Promise<LLMResponse> => {
  // Giữ một chút độ trễ: code gọi model đều là bất đồng bộ, mock trả ngay dễ giấu lỗi thứ tự.
  await new Promise((resolve) => setTimeout(resolve, 50))
  if (options.signal?.aborted) throw new AiActionError(499, "Lượt gọi model bị huỷ (client đã đóng kết nối)", "AI_CALL_ABORTED")

  const text = mockOutputFor(providerConfig.actionType, prompt) ?? freeText(prompt)

  return {
    text,
    promptTokens: Math.ceil(prompt.length / 4),
    completionTokens: Math.ceil(text.length / 4),
    raw: { mock: true, actionType: providerConfig.actionType ?? null, timestamp: new Date().toISOString() }
  }
}
