import { describe, expect, it, vi } from "vitest"
import { createEmptySpine } from "../spine/spine.repository.js"
import type { Spine } from "../spine/spine.types.js"
import type { MigrationGroups } from "./classify.js"
import { resolveAiChoices, safeConflictChoice, type ResolveExecutor } from "./resolve-step.js"
import type { ITemplateMigration } from "./template-migration.model.js"

const spine = (): Spine => {
  const s = createEmptySpine({ name: "Lumen" })
  s.custom_sections.push({ id: "CS01", heading: "Legacy Gateway", level: 2, blocks: [{ kind: "paragraph", text: "Nightly batch to the legacy gateway.", rows: null, image_ref: null }], source: "import" })
  return s
}

const groups: MigrationGroups = {
  matched: [],
  missing: [],
  extra: [
    { id: "e:custom:CS01", old_key: "custom:CS01", heading_text: "Legacy Gateway", section_id: "custom:CS01", follower_keys: [], choices: ["keep_custom", "delete", "move_to:n7", "move_to:n9"], ai_choices: ["move_to:n7", "move_to:n9"], decision_required: true },
    // Mục khung chuyển chỗ in: không cần AI
    { id: "e:fixed:2.1", old_key: "fixed:2.1", heading_text: "2.1 Actors", section_id: "fixed:2.1", follower_keys: [], choices: ["keep_custom", "drop_from_print", "move_to:n7"], ai_choices: ["move_to:n7"], decision_required: true }
  ],
  conflict: [{ id: "c:table_columns:fixed:5.1", kind: "table_columns", old_key: "fixed:5.1", new_key: "n9", candidate_keys: [], old_columns: [["a", "b"]], new_columns: [["a", "c"]], choices: ["map_by_header", "keep_old_table", "ai_resolve"], ai_choices: ["ai_resolve"], decision_required: true }],
  edited_since: [],
  structure_only_dropped: [],
  restored_from_snapshot: null
}

const doc = (decisions: { id: string; choice: string }[], resolved: ITemplateMigration["resolved_items"] = []): ITemplateMigration =>
  ({
    groups,
    decisions,
    resolved_items: resolved,
    from: { headings: [{ key: "custom:CS01", heading_text: "Legacy Gateway", level: 2, section_id: "custom:CS01" }, { key: "fixed:2.1", heading_text: "2.1 Actors", level: 2, section_id: "fixed:2.1" }, { key: "fixed:5.1", heading_text: "5.1", level: 2, section_id: "fixed:5.1" }] },
    to: { headings: [{ key: "n7", heading_text: "7 Other Requirements", section_id: "fixed:5.4" }, { key: "n9", heading_text: "9 Rules", section_id: "fixed:5.1" }] }
  }) as unknown as ITemplateMigration

const ok = (data: object): Awaited<ReturnType<ResolveExecutor>> => ({ data, cost: 3 }) as never
const base = { projectId: "p1", userId: "u1", spine: spine() }

describe("resolveAiChoices", () => {
  const moveDecision = { id: "e:custom:CS01", choice: "move_to:n7" }

  it("move_to vào mục có cấu trúc: AI sinh op add hợp lệ ⇒ giữ move_to, xoá mục riêng cũ; chỉ lượt cho mục riêng chữ tự do", async () => {
    const executor = vi.fn<ResolveExecutor>(async () => ok({ ops: [{ op: "add", path: "other_requirements[]", value: { kind: "assumption", statement: "Nightly batch to the legacy gateway." } }], choice: null, notes: null }))
    const r = await resolveAiChoices({ ...base, doc: doc([moveDecision, { id: "e:fixed:2.1", choice: "move_to:n7" }]), executor })
    expect(executor).toHaveBeenCalledTimes(1)
    expect(executor.mock.calls[0][0].promptVariables).toMatchObject({ kind: "move_structured", text: "Nightly batch to the legacy gateway." })
    expect(r.decisions).toContainEqual({ id: "e:custom:CS01", choice: "move_to:n7" })
    expect(r.ops.map((o) => `${o.op}:${o.path}`)).toEqual(["add:other_requirements[]", "remove:custom_sections[id=CS01]"])
  })

  it("AI không chuyển được / trả op sai mảng / sai hình / không qua chạy khô ⇒ vẫn chuyển vào chỗ BA chọn (nguyên văn), có cảnh báo, không đổi ngầm lựa chọn", async () => {
    const bad: object[] = [
      { ops: [], choice: null, notes: "Prose only" },
      { ops: [{ op: "add", path: "actors[]", value: { name: "X" } }], choice: null, notes: null },
      { ops: [{ op: "add", path: "other_requirements[]", value: "not an object" }], choice: null, notes: null },
      { ops: [{ op: "add", path: "other_requirements[]", value: { nonsense: true } }], choice: null, notes: null }
    ]
    for (const output of bad) {
      const r = await resolveAiChoices({ ...base, doc: doc([moveDecision]), executor: async () => ok(output) })
      expect(r.decisions).toContainEqual({ id: "e:custom:CS01", choice: "move_to:n7" })
      expect(r.ops).toEqual([])
      expect(r.warnings.join("\n")).toContain("chuyển nguyên văn")
    }
  })

  it("ai_resolve của conflict: nhận lựa chọn hợp lệ; lựa chọn lạ / không chọn ⇒ cách an toàn (giữ chữ / bảng cũ)", async () => {
    const decision = { id: "c:table_columns:fixed:5.1", choice: "ai_resolve" }
    const picked = await resolveAiChoices({ ...base, doc: doc([decision]), executor: async () => ok({ ops: [], choice: "keep_old_table", notes: null }) })
    expect(picked.decisions).toEqual([{ id: decision.id, choice: "keep_old_table" }])
    for (const choice of ["delete_everything", null]) {
      const r = await resolveAiChoices({ ...base, doc: doc([decision]), executor: async () => ok({ ops: [], choice, notes: null }) })
      expect(r.decisions).toEqual([{ id: decision.id, choice: "map_by_header" }])
      expect(r.warnings.length).toBe(1)
    }
    expect(safeConflictChoice({ kind: "record_of_changes", choices: ["keep_custom", "drop_from_print", "ai_resolve"] })).toBe("keep_custom")
    expect(safeConflictChoice({ kind: "split_section", choices: ["to:n1", "to:n2", "ai_resolve"] })).toBe("to:n1")
  })

  it("kết quả đã lưu chỉ dùng lại khi quyết định gốc + chữ của mục còn khớp: BA đổi quyết định hoặc chữ mục đổi ⇒ gọi AI lại, không áp op sai đích", async () => {
    const out = ok({ ops: [{ op: "add", path: "other_requirements[]", value: { kind: "assumption", statement: "Nightly batch to the legacy gateway." } }], choice: null, notes: null })
    const first = await resolveAiChoices({ ...base, doc: doc([moveDecision]), executor: async () => out })
    const executor = vi.fn<ResolveExecutor>(async () => out)
    // BA đổi sang mục đích khác (move_to:n9) ⇒ kết quả cũ (đích n7) không dùng
    await resolveAiChoices({ ...base, doc: doc([{ id: "e:custom:CS01", choice: "move_to:n9" }], first.items), executor })
    expect(executor).toHaveBeenCalledTimes(1)
    // Chữ của mục bị sửa (CR) ⇒ gọi lại, không xoá chữ mới bằng op cũ
    const edited = spine()
    edited.custom_sections[0].blocks[0].text = "Nightly batch, now also weekly."
    await resolveAiChoices({ ...base, spine: edited, doc: doc([moveDecision], first.items), executor })
    expect(executor).toHaveBeenCalledTimes(2)
  })

  it("kết quả đã lưu ⇒ không gọi AI lần hai (không trừ credit); mục không phải lựa chọn AI ⇒ không gọi; lỗi AI ⇒ ném, kết quả đã xong được lưu qua onItem", async () => {
    const out = ok({ ops: [{ op: "add", path: "other_requirements[]", value: { kind: "assumption", statement: "Nightly batch to the legacy gateway." } }], choice: null, notes: null })
    const first = await resolveAiChoices({ ...base, doc: doc([moveDecision]), executor: async () => out })
    const stored = first.items
    const executor = vi.fn<ResolveExecutor>()
    const again = await resolveAiChoices({ ...base, doc: doc([moveDecision], stored), executor })
    expect(executor).not.toHaveBeenCalled()
    expect(again.items).toHaveLength(1)
    const none = await resolveAiChoices({ ...base, doc: doc([{ id: "e:custom:CS01", choice: "keep_custom" }]), executor })
    expect(none.items).toEqual([])

    const saved: unknown[] = []
    const failing = vi.fn<ResolveExecutor>().mockResolvedValueOnce(ok({ ops: [], choice: "keep_old_table", notes: null })).mockRejectedValueOnce(new Error("hết credit"))
    await expect(
      resolveAiChoices({ ...base, doc: doc([{ id: "c:table_columns:fixed:5.1", choice: "ai_resolve" }, moveDecision]), executor: failing, onItem: async (items) => void saved.push(items) })
    ).rejects.toThrow("hết credit")
    expect(saved).toHaveLength(1)
  })
})

describe("resolveAiChoices — AI xếp cột theo nội dung, AI chia mục bị tách", () => {
  const tableDoc = (decisions: { id: string; choice: string }[], resolved: ITemplateMigration["resolved_items"] = []): ITemplateMigration =>
    ({
      ...doc(decisions, resolved),
      groups: {
        ...groups,
        conflict: [
          {
            id: "c:record_of_changes:fixed:I",
            kind: "record_of_changes",
            old_key: "fixed:I",
            new_key: "n4",
            candidate_keys: [],
            old_columns: [["Ver.", "Date", "Description"]],
            new_columns: [["Version", "Date", "Author", "Change details"]],
            choices: ["map_by_header", "keep_old_table", "ai_resolve"],
            ai_choices: ["ai_resolve"],
            decision_required: true
          }
        ]
      }
    }) as unknown as ITemplateMigration
  const region = async () => ({ blocks: [], tables: [[["Ver.", "Date", "Description"], ["1.0", "2026-01-01", "Initial"], ["1.1", "2026-02-01", "Second"]]] })
  const decision = { id: "c:record_of_changes:fixed:I", choice: "ai_resolve" }

  it("cột đổi tên: AI nhận tên cột + dòng mẫu, trả column_map ⇒ map_by_header kèm map; cột mới AI bỏ sót ⇒ để trống", async () => {
    const executor = vi.fn<ResolveExecutor>(async () =>
      ok({ ops: [], choice: null, notes: null, column_map: [{ new_column: "Version", old_column: "Ver." }, { new_column: "date", old_column: "Date" }, { new_column: "Change details", old_column: "Description" }] })
    )
    const r = await resolveAiChoices({ ...base, doc: tableDoc([decision]), executor, sourceRegion: region })
    const vars = executor.mock.calls[0][0].promptVariables!
    expect(vars).toMatchObject({ kind: "table_map" })
    expect(vars.text).toContain("1.0 | 2026-01-01 | Initial")
    expect(r.decisions).toEqual([{ id: decision.id, choice: "map_by_header" }])
    expect(r.details.get(decision.id)?.column_map).toEqual([
      { new_column: "Version", old_column: "Ver." },
      { new_column: "Date", old_column: "Date" },
      { new_column: "Change details", old_column: "Description" },
      { new_column: "Author", old_column: null }
    ])
  })

  it("AI trả tên cột không có / dùng một cột cũ hai lần ⇒ bỏ cả kết quả, ghép theo tên + cảnh báo; chạy lại không gọi AI lần hai", async () => {
    const wrong = [[{ new_column: "Version", old_column: "Revision" }], [{ new_column: "Version", old_column: "Ver." }, { new_column: "Author", old_column: "Ver." }]]
    for (const column_map of wrong) {
      const r = await resolveAiChoices({ ...base, doc: tableDoc([decision]), executor: async () => ok({ ops: [], choice: null, notes: null, column_map }), sourceRegion: region })
      expect(r.decisions).toEqual([{ id: decision.id, choice: "map_by_header" }])
      expect(r.details.size).toBe(0)
      expect(r.warnings.join("\n")).toContain("không xếp được cột")
    }
    const first = await resolveAiChoices({
      ...base,
      doc: tableDoc([decision]),
      executor: async () => ok({ ops: [], choice: null, notes: null, column_map: [{ new_column: "Version", old_column: "Ver." }] }),
      sourceRegion: region
    })
    const executor = vi.fn<ResolveExecutor>()
    const again = await resolveAiChoices({ ...base, doc: tableDoc([decision], first.items), executor, sourceRegion: region })
    expect(executor).not.toHaveBeenCalled()
    expect(again.details.get(decision.id)?.column_map?.[0]).toEqual({ new_column: "Version", old_column: "Ver." })
  })

  const splitDoc = (sectionId: string, decisions: { id: string; choice: string }[]): ITemplateMigration =>
    ({
      ...doc(decisions),
      from: { headings: [{ key: "o1", heading_text: "4 Non-functional", level: 1, section_id: sectionId }] },
      to: { headings: [{ key: "n12", heading_text: "4.1 Performance", section_id: "fixed:4.1" }, { key: "n13", heading_text: "4.2 Security", section_id: "unmapped" }] },
      groups: {
        ...groups,
        extra: [],
        conflict: [
          {
            id: "c:split_section:o1",
            kind: "split_section",
            old_key: "o1",
            new_key: "n12",
            candidate_keys: ["n12", "n13"],
            old_columns: [],
            new_columns: [],
            choices: ["to:n12", "to:n13", "distribute", "ai_resolve"],
            ai_choices: ["ai_resolve"],
            decision_required: true
          }
        ]
      }
    }) as unknown as ITemplateMigration
  const splitDecision = { id: "c:split_section:o1", choice: "ai_resolve" }

  it("mục bị tách có phần tử Spine: AI chia từng phần tử ⇒ distribute + item_targets; phần tử AI bỏ sót ⇒ heading đầu", async () => {
    const s = spine()
    const executor = vi.fn<ResolveExecutor>(async () => ok({ ops: [], choice: null, notes: null, item_targets: [{ id: "NFR-01", new_key: "n12" }, { id: "NFR-02", new_key: "n13" }] }))
    s.nfrs.push(...(["NFR-01", "NFR-02", "NFR-03"].map((id) => ({ id, category: "performance", statement: `Statement ${id}` })) as never[]))
    const r = await resolveAiChoices({ ...base, spine: s, doc: splitDoc("fixed:4.2.3", [splitDecision]), executor })
    expect(executor.mock.calls[0][0].promptVariables).toMatchObject({ kind: "split_map" })
    expect(executor.mock.calls[0][0].promptVariables!.text).toContain("- id: NFR-03 |")
    expect(r.decisions).toEqual([{ id: splitDecision.id, choice: "distribute" }])
    expect(r.details.get(splitDecision.id)?.item_targets).toEqual([
      { id: "NFR-01", new_key: "n12" },
      { id: "NFR-02", new_key: "n13" },
      { id: "NFR-03", new_key: "n12" }
    ])
  })

  it("mục chữ tự do: AI chia khối ⇒ block_targets cho mọi khối (khối không gửi đi theo khối trước); khóa lạ ⇒ đặt cả mục một chỗ", async () => {
    const blocks = ["Performance", "Pages load fast.", "", "Security", "Passwords are hashed."]
    const sourceRegion = async () => ({ blocks, tables: [] })
    const executor = vi.fn<ResolveExecutor>(async () => ok({ ops: [], choice: null, notes: null, block_targets: [{ index: 0, new_key: "n12" }, { index: 3, new_key: "n13" }] }))
    const r = await resolveAiChoices({ ...base, doc: splitDoc("custom:NF", [splitDecision]), executor, sourceRegion })
    expect(executor.mock.calls[0][0].promptVariables!.text).toContain("- index: 3 | Security")
    expect(executor.mock.calls[0][0].promptVariables!.text).not.toContain("- index: 2")
    expect(r.decisions).toEqual([{ id: splitDecision.id, choice: "distribute" }])
    expect(r.details.get(splitDecision.id)?.block_targets?.map((b) => b.new_key)).toEqual(["n12", "n12", "n12", "n13", "n13"])

    const bad = await resolveAiChoices({
      ...base,
      doc: splitDoc("custom:NF", [splitDecision]),
      executor: async () => ok({ ops: [], choice: null, notes: null, block_targets: [{ index: 0, new_key: "n99" }] }),
      sourceRegion
    })
    expect(bad.decisions).toEqual([{ id: splitDecision.id, choice: "to:n12" }])
    expect(bad.warnings.join("\n")).toContain("không chia được")
  })

  it("mục chữ tự do không có file nền ⇒ không gọi AI (không tốn credit), đặt cả mục một chỗ + cảnh báo", async () => {
    const executor = vi.fn<ResolveExecutor>()
    const r = await resolveAiChoices({ ...base, doc: splitDoc("custom:NF", [splitDecision]), executor })
    expect(executor).not.toHaveBeenCalled()
    expect(r.decisions).toEqual([{ id: splitDecision.id, choice: "to:n12" }])
    expect(r.warnings.join("\n")).toContain("Không có nội dung để chia")
  })
})
