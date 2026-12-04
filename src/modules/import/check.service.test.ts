/**
 * Check sau baseline v0 (nút 1.11–1.12) — phần hàm thuần (plan §8.2 `check.service.test.ts`). FLF-172 P4.
 * - Hồ sơ luật mode 1 (`mode1-rule-profile.ts`): luật loại trừ không bắn cờ, luật hạ mức ra vàng.
 * - AI semantic check chỉ ra cờ vàng.
 * Luồng thật (AI giả + recompute trên Mongo) ở `test/integration/mode1/check.service.int.test.ts`.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { RULES, applyRuleProfile, runDeterministicCheck, type FlagCandidate } from "../spine/deterministic-check.js"
import { spineSchema } from "../spine/spine.schema.js"
import { listSections } from "../spine/section-registry.js"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Flag, Spine } from "../spine/spine.types.js"
import {
  CROSS_CHECK_STEP,
  countOpenFlags,
  crossProjection,
  elementSections,
  excludedCheckSections,
  findingOps,
  hasGoalSection,
  runLimited,
  semanticBatchStep,
  semanticBatches,
  semanticProjection,
  type CheckBlock
} from "./check.service.js"
import { IMPORT_SEMANTIC_RULE, MODE1_RULE_PROFILE } from "./mode1-rule-profile.js"
import { getPromptTemplate, interpolatePrompt } from "../../shared/ai/prompt-registry.service.js"
import { ActionType } from "../../shared/ai/ai-action.types.js"
import { aiFindingLabel } from "../spine/human-labels.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FULL: Spine = spineSchema.parse(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../fixtures/spine-fixture-19-screens.json"), "utf8")))

const EXCLUDED = ["array_empty", "section_empty", "section_stale_at_baseline", "section_awaiting_reaccept", "screen_pending_at_baseline", "orphan_screen_at_baseline", "orphan_entity_at_baseline", "non_english_content", "usecase_no_function", "usecase_name_style", "system_name_missing", "source_missing"]
// Theo flow 18/11: NFR thiếu số đo là tầng 3 theo luật ⇒ đỏ cả ở chế độ 1, không hạ vàng nữa
const DOWNGRADED = ["usecase_relation_invalid"]

const rulesOf = (c: FlagCandidate[]) => new Set(c.map((f) => f.rule_id))

describe("hồ sơ luật mode 1", () => {
  it("cấu hình một chỗ: 12 luật loại trừ, 1 luật hạ mức, đều là luật có thật", () => {
    expect([...MODE1_RULE_PROFILE.exclude].sort()).toEqual([...EXCLUDED].sort())
    expect([...MODE1_RULE_PROFILE.downgrade].sort()).toEqual([...DOWNGRADED].sort())
    const known = new Set(RULES.map((r) => r.rule_id))
    for (const r of [...EXCLUDED, ...DOWNGRADED]) expect(known.has(r), r).toBe(true)
    expect(Object.isFrozen(MODE1_RULE_PROFILE)).toBe(true)
  })

  it("mỗi luật: loại trừ ⇒ biến mất, hạ mức ⇒ vàng, còn lại giữ nguyên mức", () => {
    const candidates: FlagCandidate[] = RULES.map((r) => ({
      level: r.level,
      rule_id: r.rule_id,
      section_id: "fixed:1",
      // NFR cụ thể thiếu số đo (target_id có) - khác với "chưa có NFR nào" (target_id null, xem test riêng)
      target_id: r.rule_id === "nfr_missing_number" ? "N01" : null,
      message: r.rule_id,
      remediation_step: "S-1"
    }))
    const out = applyRuleProfile(candidates, MODE1_RULE_PROFILE)
    for (const r of RULES) {
      const hit = out.find((c) => c.rule_id === r.rule_id)
      if (EXCLUDED.includes(r.rule_id)) expect(hit, r.rule_id).toBeUndefined()
      else if (DOWNGRADED.includes(r.rule_id)) expect(hit?.level, r.rule_id).toBe("yellow")
      else expect(hit?.level, r.rule_id).toBe(r.level)
    }
    // giữ đỏ: dead_reference, render_error, diagram_stale, unconfirmed_assumption, duplicate_name, vague_wording, nfr_missing_number
    // (luật chất lượng chạy cả chế độ 1), original_text_mentions_changed, template_section_empty (gồm mục thiếu sau đổi mẫu, chỉ sinh khi hồ sơ mang mẫu),
    // usecase_actor_no_permission (FLF-528: chế độ 1 giữ luật chất lượng)
    expect(out.filter((c) => c.level === "red").map((c) => c.rule_id).sort()).toEqual([
      "dead_reference",
      "diagram_stale",
      "duplicate_name",
      "nfr_missing_number",
      "original_text_mentions_changed",
      "render_error",
      "template_section_empty",
      "unconfirmed_assumption",
      "usecase_actor_no_permission",
      "vague_wording"
    ])
  })

  it("NFR có mà thiếu số đo ⇒ đỏ ở chế độ 1; 'chưa có NFR nào' là mảng rỗng ⇒ vàng (cùng lý do loại array_empty)", () => {
    const spine = createEmptySpine({ name: "Lumen" })
    spine.nfrs = [{ id: "N01", category: "performance", statement: "Pages load in a time", kind: "quantitative", priority: null }]
    const flags = runDeterministicCheck(spine, [], { atBaseline: true, ruleProfile: MODE1_RULE_PROFILE }).filter((f) => f.rule_id === "nfr_missing_number")
    expect(flags.find((f) => f.target_id === "N01")?.level).toBe("red")
    expect(flags.find((f) => f.target_id === null && f.message.includes("độ tin cậy"))?.level).toBe("yellow")
  })

  it("Spine rỗng (import chưa trích được gì): mode 1 không có cờ đỏ - mục FPT thiếu không bắt buộc, chỉ vào gap report", () => {
    const empty = createEmptySpine({ name: "Lumen" })
    const mode2 = runDeterministicCheck(empty, [], { atBaseline: true })
    expect(mode2.some((f) => f.rule_id === "array_empty" && f.level === "red")).toBe(true)
    const mode1 = runDeterministicCheck(empty, [], { atBaseline: true, ruleProfile: MODE1_RULE_PROFILE })
    expect(mode1.filter((f) => f.level === "red")).toEqual([])
    expect(rulesOf(mode1).has("array_empty")).toBe(false)
    expect(rulesOf(mode1).has("section_empty")).toBe(false)
    // thiếu số đo NFR vẫn chỉ báo vàng để vào gap report
    expect(mode1.some((f) => f.rule_id === "nfr_missing_number" && f.level === "yellow")).toBe(true)
  })

  it("Spine import thật: tiếng Việt, UC chưa gắn function, màn pending, mảng rỗng ⇒ không cờ loại trừ; dead reference vẫn đỏ", () => {
    const s = structuredClone(FULL)
    s.actors[0].description = "Người học đăng ký khoá học"
    s.use_cases[0].function_ids = []
    s.screens[0].detail_status = "pending"
    s.common_requirements = []
    const mode2 = rulesOf(runDeterministicCheck(s, [], { atBaseline: true }))
    for (const r of ["non_english_content", "usecase_no_function", "screen_pending_at_baseline", "array_empty"]) expect(mode2.has(r), r).toBe(true)

    const mode1 = runDeterministicCheck(s, [], { atBaseline: true, ruleProfile: MODE1_RULE_PROFILE })
    for (const r of EXCLUDED) expect(rulesOf(mode1).has(r), r).toBe(false)

    const broken = structuredClone(s)
    broken.use_cases[0].actor_ids = ["A99"]
    const dead = runDeterministicCheck(broken, [], { ruleProfile: MODE1_RULE_PROFILE }).filter((f) => f.rule_id === "dead_reference")
    expect(dead.length).toBeGreaterThan(0)
    expect(dead.every((f) => f.level === "red")).toBe(true)
  })
})

describe("findingOps - AI semantic check chỉ ra vàng", () => {
  const spine = (flags: Flag[] = []): Spine => ({ ...structuredClone(FULL), flags, spine_version: 7 })

  it("mọi finding ⇒ op thêm cờ vàng rule import_semantic, remediation C-1, id tiếp theo id lớn nhất", () => {
    const existing: Flag = {
      id: "FL009",
      level: "red",
      rule_id: "dead_reference",
      section_id: "fixed:1",
      target_id: null,
      message: "x",
      remediation_step: "S-1",
      opened_at_version: 1,
      resolved_at: null,
      waived_by_user: false,
      waive_reason: null,
      waived_at_version: null,
      kept_reason: null,
      kept_by: null,
      kept_at: null
    }
    // finding lạc thêm `level: "red"` (model tự bịa) cũng không làm cờ đỏ
    const findings = [
      { rule: "ambiguity", section_id: "fixed:4.2.3", message: "95% cần tải", block_ids: ["B0010"], level: "red" },
      { rule: "conflict", section_id: "fixed:5.1", message: "BR mâu thuẫn", block_ids: [] }
    ] as never
    const ops = findingOps(spine([existing]), findings, IMPORT_SEMANTIC_RULE)
    expect(ops).toHaveLength(2)
    for (const op of ops) {
      expect(op).toMatchObject({ op: "add", path: "flags[]" })
      expect((op as { value: Flag }).value).toMatchObject({ level: "yellow", rule_id: "import_semantic", remediation_step: "C-1", resolved_at: null, opened_at_version: 8 })
    }
    const flags = ops.map((o) => (o as { value: Flag }).value)
    expect(flags.map((f) => f.id)).toEqual(["FL010", "FL011"])
    expect(flags[0]).toMatchObject({ section_id: "fixed:4.2.3", target_id: "B0010", message: "Diễn đạt mơ hồ: 95% cần tải" })
    // mã luật thô không lọt vào câu cho người đọc
    expect(flags[1].message).toBe("BR mâu thuẫn")
    expect(flags[1].target_id).toBeNull()
  })

  it("section model bịa ⇒ fixed:I; finding trùng cờ đang mở hoặc trùng nhau ⇒ bỏ", () => {
    const open = findingOps(spine(), [{ rule: "r", section_id: "fixed:4.2.3", message: "m", block_ids: [] }], IMPORT_SEMANTIC_RULE).map((o) => (o as { value: Flag }).value)
    const ops = findingOps(
      spine(open),
      [
        { rule: "r", section_id: "fixed:4.2.3", message: "m", block_ids: [] },
        { rule: "x", section_id: "fixed:99", message: "lạ", block_ids: [] },
        { rule: "x", section_id: "fixed:99", message: "lạ", block_ids: [] }
      ],
      IMPORT_SEMANTIC_RULE
    )
    expect(ops.map((o) => (o as { value: Flag }).value.section_id)).toEqual(["fixed:I"])
  })

  it("phần nhỏ slot:* của mẫu (FLF-278) không phải mục Spine ⇒ cờ trỏ về mục FPT cha; không có cha ⇒ mục giữ loại dữ liệu đó, không có ⇒ fixed:I", () => {
    const ops = findingOps(
      spine(),
      [
        { rule: "r", section_id: "slot:vision", message: "xem tầm nhìn", block_ids: ["B0003"] },
        { rule: "r", section_id: "slot:features", message: "xem chức năng", block_ids: ["B0004"] },
        { rule: "r", section_id: "slot:platforms", message: "xem nền tảng", block_ids: ["B0005"] },
        { rule: "r", section_id: "slot:references", message: "xem tham khảo", block_ids: ["B0006"] }
      ],
      IMPORT_SEMANTIC_RULE
    )
    const firstFunction = listSections(spine()).find((sec) => sec.id.startsWith("function:"))!.id
    expect(ops.map((o) => (o as { value: Flag }).value.section_id)).toEqual(["fixed:1", firstFunction, "fixed:1", "fixed:I"])
  })

  it("không finding ⇒ không op", () => {
    expect(findingOps(spine(), [], IMPORT_SEMANTIC_RULE)).toEqual([])
  })
})

describe("tiện ích check", () => {
  it("countOpenFlags chỉ đếm cờ chưa đóng", () => {
    const f = (level: "red" | "yellow", resolved_at: string | null) => ({ level, resolved_at }) as Flag
    expect(countOpenFlags([f("red", null), f("yellow", null), f("yellow", null), f("red", "2026-01-01T00:00:00.000Z")])).toEqual({ red: 1, yellow: 2 })
  })

  it("semanticProjection có phạm vi: lọc use case / function / NFR / BR, actor luôn giữ đủ", () => {
    const proj = JSON.parse(semanticProjection(FULL, (array, id) => (array === "use_cases" && id === "UC01") || (array === "nfrs" && id === "N02")))
    expect(proj.use_cases.map((u: { id: string }) => u.id)).toEqual(["UC01"])
    expect(proj.nfrs.map((n: { id: string }) => n.id)).toEqual(["N02"])
    expect(proj.functions).toEqual([])
    expect(proj.business_rules).toEqual([])
    expect(proj.actors).toHaveLength(FULL.actors.length)
  })

  it("semanticProjection là phép chiếu gọn (chỉ vài mảng, cắt ở 12k ký tự)", () => {
    const proj = semanticProjection(FULL)
    expect(proj.length).toBeLessThanOrEqual(12_000 + "\n…(truncated)".length)
    const small = semanticProjection(createEmptySpine())
    expect(Object.keys(JSON.parse(small))).toEqual(["actors", "use_cases", "functions", "nfrs", "business_rules"])
  })

  it("FLF-509: có mục tiêu ⇒ phép chiếu mang `goals` (bỏ mục rỗng) ở mọi lô, kể cả lô không có function nào", () => {
    const empty = createEmptySpine()
    const spine = { ...empty, project: { ...empty.project, goals: ["Giảm tải CS", "  "] } }
    expect(JSON.parse(semanticProjection(spine, () => false, true)).goals).toEqual(["Giảm tải CS"])
    expect(JSON.parse(semanticProjection(spine)).goals).toBeUndefined()
  })

  it("FLF-509: cờ mục tiêu thiếu KPI trỏ section lạ ⇒ về mục Tổng quan; luật khác vẫn về fixed:I", () => {
    const spine = createEmptySpine()
    const ops = findingOps(spine, [
      { rule: "goal_no_kpi", section_id: "1.1 Business Goals", message: "Mục tiêu \"G1\" chưa có số đo.", block_ids: ["B0001"] },
      { rule: "ambiguity", section_id: "nope", message: "x", block_ids: ["B0002"] }
    ], IMPORT_SEMANTIC_RULE)
    expect(ops.map((o) => (o.value as Flag).section_id)).toEqual(["fixed:1", "fixed:I"])
  })

  it("FLF-509: skill 1.9 chỉ có hai lens mục tiêu / KPI khi goal_analyses bật", async () => {
    const { template } = await getPromptTemplate(ActionType.IMPORT_SEMANTIC_CHECK)
    const vars = { section_ids: "fixed:1", projection: "{}", blocks: "", glossary: "[]" }
    const on = interpolatePrompt(template, { ...vars, goal_analyses: true })
    const off = interpolatePrompt(template, { ...vars, goal_analyses: false })
    for (const rule of ["feature_no_goal", "goal_no_kpi"]) {
      expect(on).toContain(`\`${rule}\``)
      expect(off).not.toContain(rule)
    }
    expect(on).not.toContain("{{")
    expect(off).not.toContain("{{")
    expect(aiFindingLabel("feature_no_goal")).not.toBe("")
    expect(aiFindingLabel("goal_no_kpi")).not.toBe("")
  })
})

describe("1.11 map-reduce - chia lô, phạm vi, kiểm chéo", () => {
  const block = (n: number, section: string | null, text: string, mentions: CheckBlock["mentions"] = []): CheckBlock => ({
    block_id: `B${String(n).padStart(4, "0")}`,
    section_id: section,
    text,
    mentions
  })

  it("chia hết tài liệu theo thứ tự (không còn cắt ở 16k ký tự đầu), mỗi lô một step I-1.11:<n>, bỏ block rỗng", () => {
    const blocks = Array.from({ length: 30 }, (_, i) => block(i + 1, i < 15 ? "fixed:3.1" : "fixed:4.2.3", "x".repeat(1_000)))
    blocks.splice(3, 0, block(99, "fixed:3.1", "   "))
    const batches = semanticBatches(blocks, 10_000)
    expect(batches.map((b) => b.step_id)).toEqual([1, 2, 3, 4].map(semanticBatchStep))
    const lines = batches.flatMap((b) => b.lines.split("\n"))
    // đủ 30 block có chữ, đúng thứ tự, mỗi dòng mang block id + section
    expect(lines.map((l) => /^\[(B\d+)\]/.exec(l)?.[1])).toEqual(blocks.filter((b) => b.text.trim()).map((b) => b.block_id))
    expect(lines[0]).toMatch(/^\[B0001\] \(fixed:3\.1\) x+$/)
    expect(batches[1].section_ids).toEqual(["fixed:3.1", "fixed:4.2.3"])
    expect(semanticBatchStep(2)).toBe("I-1.11:2")
    expect(CROSS_CHECK_STEP).toBe("I-1.11:cross")
  })

  it("block quá dài bị cắt để một block không chiếm hết lô", () => {
    const [batch] = semanticBatches([block(1, "fixed:3.1", "y".repeat(20_000))])
    expect(batch.lines.length).toBeLessThan(7_000)
    expect(batch.lines).toContain("…(truncated)")
  })

  it("phạm vi lô: phần tử có anchor trong section của lô hoặc được nhắc mã trong lô (so mã theo idKey)", () => {
    const blockSection = new Map<string, string | null>([
      ["B0001", "fixed:3.1"],
      ["B0002", "fixed:4.2.3"],
      ["B0003", "fixed:5.1"]
    ])
    const scope = elementSections(
      [
        { entity_path: "use_cases[id=UC01]", block_ids: ["B0001"] },
        { entity_path: "nfrs[id=N02]", block_ids: ["B0002"] },
        { entity_path: "business_rules[id=BR01]", block_ids: ["B0003"] },
        { entity_path: "project", block_ids: ["B0001"] }
      ],
      blockSection
    )
    const [batch] = semanticBatches([block(1, "fixed:3.1", "Register account, see BR-1", [{ entity: "business_rule", id: "BR-1" }])])
    const keep = scope.scopeOf(batch)
    expect(keep("use_cases", "UC01")).toBe(true) // anchor ở 3.1
    expect(keep("business_rules", "BR01")).toBe(true) // nhắc "BR-1" = BR01
    expect(keep("nfrs", "N02")).toBe(false) // section khác, không nhắc
    expect(keep("functions", "FN001")).toBe(false) // không anchor
    expect(scope.sectionOf("nfrs", "N02")).toBe("fixed:4.2.3")
    expect(scope.sectionOf("functions", "FN001")).toBeNull()
  })

  it("crossProjection: cả tài liệu, câu rút gọn, mỗi phần tử kèm section; NFR / BR đứng trước use case", () => {
    const s = structuredClone(FULL)
    s.nfrs[0].statement = "z".repeat(500)
    const proj = crossProjection(s, (array, id) => (array === "nfrs" && id === s.nfrs[0].id ? "fixed:4.2.3" : null))
    const parsed = JSON.parse(proj)
    expect(Object.keys(parsed)).toEqual(["actors", "nfrs", "business_rules", "functions", "use_cases"])
    expect(parsed.nfrs[0]).toMatchObject({ id: s.nfrs[0].id, section_id: "fixed:4.2.3" })
    expect(parsed.nfrs[0].statement.length).toBeLessThanOrEqual(201)
    expect(parsed.functions).toHaveLength(FULL.functions.length)
    expect(parsed.use_cases[0]).toEqual({ id: "UC01", name: FULL.use_cases[0].name, actor_ids: FULL.use_cases[0].actor_ids, section_id: null })
  })

  it("runLimited: không vượt số lượt song song, giữ thứ tự kết quả", async () => {
    let running = 0
    let peak = 0
    const out = await runLimited([30, 10, 20, 5, 15], 2, async (ms) => {
      running++
      peak = Math.max(peak, running)
      await new Promise((r) => setTimeout(r, ms))
      running--
      return { ok: true, ms }
    })
    expect(peak).toBe(2)
    expect(out.map((r) => r?.ms)).toEqual([30, 10, 20, 5, 15])
  })

  it("runLimited: một lượt lỗi ⇒ không mở lượt mới, lượt đang chạy vẫn xong; phần chưa chạy là undefined", async () => {
    const started: number[] = []
    const out = await runLimited([1, 2, 3, 4, 5], 2, async (n) => {
      started.push(n)
      await new Promise((r) => setTimeout(r, n === 2 ? 5 : 20))
      return { ok: n !== 2 }
    })
    expect(started).toEqual([1, 2])
    expect(out.map((r) => r?.ok)).toEqual([true, false, undefined, undefined, undefined])
  })
})

describe("FLF-454 - phạm vi AI rà ở bước 1.9", () => {
  const blk = (n: number, section: string | null, text: string, extra: Partial<CheckBlock> = {}): CheckBlock => ({
    block_id: `B${String(n).padStart(4, "0")}`,
    section_id: section,
    text,
    ...extra
  })
  const ids = (blocks: CheckBlock[], scope = {}) => semanticBatches(blocks, 48_000, scope).flatMap((b) => b.lines.split("\n").map((l) => /^\[(B\d+)\]/.exec(l)![1]))

  it("section Ngoài phạm vi (và mục còn trống theo cấu trúc đích) không có trong lô gửi AI", () => {
    const blocks = [blk(1, "fixed:3.1", "Real"), blk(2, "custom:CS01", "Out of scope text"), blk(3, "fixed:4.2.3", "Real too")]
    const excluded = excludedCheckSections({
      sections: [
        { section_id: "fixed:3.1", status: "present" },
        { section_id: "custom:CS01", status: "out_of_scope" },
        { section_id: "fixed:4.2.3", status: "present" }
      ]
    })
    expect(ids(blocks, { excluded_sections: excluded })).toEqual(["B0001", "B0003"])
    expect(semanticBatches(blocks, 48_000, { excluded_sections: excluded })[0].section_ids).toEqual(["fixed:3.1", "fixed:4.2.3"])
    // Không truyền phạm vi ⇒ giữ hết
    expect(ids(blocks)).toEqual(["B0001", "B0002", "B0003"])
  })

  it("mục còn trống: chỉ heading (không block), chữ trắng, hoặc chỉ chữ hướng dẫn lớp 1-3 ⇒ không vào lô; lớp 4 chưa chắc vẫn rà", () => {
    const blocks = [
      blk(1, "fixed:3.1", "Real"),
      blk(2, "fixed:3.2", "   "),
      blk(3, "fixed:3.3", "[Describe the scope here]", { guidance_layer: 2 }),
      blk(4, "fixed:3.4", "Maybe guidance", { guidance_layer: 4 })
    ]
    expect(ids(blocks)).toEqual(["B0001", "B0004"])
    // mục thiếu theo cấu trúc đích cũng bị loại
    const excluded = excludedCheckSections({ sections: [{ section_id: "fixed:3.4", status: "missing" }] })
    expect(ids(blocks, { excluded_sections: excluded })).toEqual(["B0001"])
  })

  it("mục tự sinh: Record of Changes, mục lục, bìa không vào lô", () => {
    const blocks = [blk(1, "fixed:I", "v0.1 initial"), blk(2, "custom:CS01", "1. Intro ..... 3"), blk(3, "custom:CS02", "Project X"), blk(4, "fixed:3.1", "Real")]
    const excluded = excludedCheckSections(null, [
      { section_id: "custom:CS01", heading_text: "Mục lục" },
      { section_id: "custom:CS02", heading_text: "Cover Page" },
      { section_id: "fixed:3.1", heading_text: "3.1 Functional Requirements" }
    ])
    expect([...excluded].sort()).toEqual(["custom:CS01", "custom:CS02"])
    // fixed:I tự sinh luôn bị loại, kể cả khi không có bảng heading
    expect(ids(blocks, { excluded_sections: excluded })).toEqual(["B0004"])
    expect(ids(blocks)).toEqual(["B0002", "B0003", "B0004"])
  })

  it("số lô giảm khi loại section (credit báo theo đúng phần còn lại)", () => {
    const blocks = Array.from({ length: 20 }, (_, i) => blk(i + 1, i < 10 ? "custom:CS01" : "fixed:3.1", "x".repeat(1_000)))
    const excluded = excludedCheckSections({ sections: [{ section_id: "custom:CS01", status: "out_of_scope" }] })
    expect(semanticBatches(blocks, 20_000)).toHaveLength(2)
    expect(semanticBatches(blocks, 20_000, { excluded_sections: excluded })).toHaveLength(1)
  })

  it("hai phân tích mục tiêu / KPI chỉ chạy khi tài liệu có mục tiêu", () => {
    const spine = createEmptySpine()
    expect(hasGoalSection(spine)).toBe(false)
    expect(hasGoalSection({ project: { ...spine.project, goals: ["  "] } })).toBe(false)
    expect(hasGoalSection({ project: { ...spine.project, goals: ["Cut checkout time"] } })).toBe(true)
  })
})
