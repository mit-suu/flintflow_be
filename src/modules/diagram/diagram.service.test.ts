import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect, vi, beforeEach } from "vitest"

/** Store trong bộ nhớ thay model Mongoose (cùng ngữ nghĩa op-engine.test.ts). */
const db = vi.hoisted(() => {
  type Doc = Record<string, unknown>
  type Filter = Record<string, unknown>
  const spines: Doc[] = []
  const changes: Doc[] = []
  const copy = <X>(x: X): X => structuredClone(x)
  const matches = (doc: Doc, filter: Filter): boolean =>
    Object.entries(filter).every(([key, expected]) => {
      const actual = doc[key]
      if (typeof expected === "object" && expected !== null) {
        const e = expected as { $gte?: number; $lte?: number; $in?: unknown[] }
        if (e.$in) return e.$in.map(String).includes(String(actual))
        const n = Number(actual)
        return (e.$gte === undefined || n >= e.$gte) && (e.$lte === undefined || n <= e.$lte)
      }
      return String(actual) === String(expected)
    })
  const bySeq = (a: Doc, b: Doc) => Number(a.seq) - Number(b.seq)
  const Spine = {
    findOne: async (filter: Filter) => copy(spines.find((s) => matches(s, filter)) ?? null),
    exists: async (filter: Filter) => (spines.some((s) => matches(s, filter)) ? { _id: "x" } : null),
    findOneAndUpdate: async (filter: Filter, update: { $set?: Doc; $setOnInsert?: Doc }, options: { upsert?: boolean } = {}) => {
      const doc = spines.find((s) => matches(s, filter))
      if (doc) {
        Object.assign(doc, copy(update.$set ?? {}))
        return copy(doc)
      }
      if (!options.upsert) return null
      const created = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, ...filter, ...copy(update.$setOnInsert ?? {}) }
      spines.push(created)
      return copy(created)
    }
  }
  const Change = {
    findOne: async (filter: Filter, _p: unknown, options: { sort?: { seq?: number } } = {}) => {
      const rows = changes.filter((c) => matches(c, filter)).sort(bySeq)
      return copy((options.sort?.seq === -1 ? rows[rows.length - 1] : rows[0]) ?? null)
    },
    find: async (filter: Filter) => changes.filter((c) => matches(c, filter)).sort(bySeq).map(copy),
    insertMany: async (docs: Doc[]) => {
      changes.push(...docs.map(copy))
      return docs.map(copy)
    },
    deleteMany: async () => ({})
  }
  const reset = () => {
    spines.length = 0
    changes.length = 0
  }
  return { Spine, Change, spines, reset }
})

vi.mock("../spine/spine.model.js", () => ({ Spine: db.Spine }))
vi.mock("../spine/change.model.js", () => ({ Change: db.Change }))
// FLF-311: renderChangedIfAvailable hỏi PlantUML có chạy không — test bật / tắt
const plantuml = vi.hoisted(() => ({ reachable: true, calls: 0, failFirst: 0 }))
vi.mock("../../shared/diagram/plantuml.client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/diagram/plantuml.client.js")>()),
  isPlantUmlReachable: async () => {
    plantuml.calls += 1
    return plantuml.calls <= plantuml.failFirst ? false : plantuml.reachable
  }
}))

// FLF-339: thay renderer của một kind bằng part svg dựng sẵn (chưa kind nào dùng svg thật)
const svgOverride = vi.hoisted(() => ({ parts: null as null | ((kind: string) => unknown[] | null) }))
vi.mock("./renderers/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./renderers/index.js")>()
  return {
    ...actual,
    renderKind: (...args: Parameters<typeof actual.renderKind>) => (svgOverride.parts?.(args[1]) as ReturnType<typeof actual.renderKind> | null) ?? actual.renderKind(...args)
  }
})

import { spineSchema } from "../spine/spine.schema.js"
import { Scene } from "../../shared/diagram/svg-scene.js"
import { svgPart } from "./renderers/common.js"
import { DIAGRAM_ENGINES, renderedDiagramHash } from "../spine/source-hash.js"
import type { Spine } from "../spine/spine.types.js"
import * as repo from "../spine/spine.repository.js"
import { runDeterministicCheck } from "../spine/deterministic-check.js"
import type { CompileCheckResult } from "../../shared/diagram/compile-check.js"
import { createMemoryDiagramStore } from "./diagram-file.store.js"
import { renderKind } from "./renderers/index.js"
import { compileWithFix, defaultDeps, loadDiagramFile, noAutoFix, redrawScreenLayoutsFromSpec, renderAll, PLANTUML_PROBE, renderAllIfAvailable, renderChangedIfAvailable, renderDiagram, renderDiagrams, renderDiagramsByIds, sameDiagramSubject, staleDiagrams, staleRenderedDiagrams, type DiagramServiceDeps } from "./diagram.service.js"
import type { RenderContext } from "../../shared/diagram/erd-notation.js"
import { svgTitleOf } from "./renderers/common.js"
import { screenSpecOf } from "./renderers/screen-mockup.js"
import type { ScreenEnvelope, ScreenSpec } from "./screen-spec.js"
import { SIGNUP_SPEC } from "./screen-spec.samples.js"
import { applyTransaction } from "../spine/op-engine.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE: Spine = spineSchema.parse(
  JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../fixtures/spine-fixture-19-screens.json"), "utf8"))
)
const PROJECT = "650000000000000000000001"
const USER = "650000000000000000000010"

const render = (ok: boolean, extra: Partial<CompileCheckResult> = {}): CompileCheckResult =>
  ({
    ok,
    method: ok ? "svg-scan" : "header",
    ...(ok ? {} : { error: "Syntax Error?" }),
    render: { format: "svg", data: Buffer.from("<svg/>"), contentType: "image/svg+xml", transport: "post", status: ok ? 200 : 400, diagnostics: {} },
    ...extra
  }) as CompileCheckResult

const makeDeps = (check: DiagramServiceDeps["check"] = async () => render(true)) => {
  const store = createMemoryDiagramStore()
  const deps: Partial<DiagramServiceDeps> = {
    check: vi.fn(check),
    renderPng: async () => Buffer.from("png"),
    store,
    now: () => new Date("2026-09-14T09:00:00.000Z")
  }
  return { deps, store }
}

const seed = async (spine: Spine = FIXTURE) => {
  await repo.getOrCreate(PROJECT)
  db.spines[0] = { _id: crypto.randomUUID() /* mỗi lần seed một Spine mới, như Mongo — cache đọc khoá theo (_id, version) */, projectId: PROJECT, ...structuredClone(spine) }
}

describe("compileWithFix", () => {
  it("fix trả bản sửa ⇒ compile lại bản đó", async () => {
    const check = vi.fn(async (source: string) => (source.includes("BAD") ? render(false, { line: "2" } as Partial<CompileCheckResult>) : render(true)))
    const fix = vi.fn(async ({ puml }: { puml: string }) => puml.replace("BAD LINE\n", ""))
    const result = await compileWithFix("erd", "@startuml\nBAD LINE\nentity A\n@enduml\n", { ...makeDeps(check).deps, check, fix } as DiagramServiceDeps)
    expect(result).toMatchObject({ ok: true, source: "@startuml\nentity A\n@enduml\n" })
    expect(check).toHaveBeenCalledTimes(2)
  })

  it("hết 2 lần sửa vẫn lỗi ⇒ trả error, giữ text gốc; server chết ⇒ error, không ném", async () => {
    const fix = vi.fn(async ({ puml }: { puml: string }) => `${puml}%`)
    const failing = await compileWithFix("erd", "@startuml\n@enduml\n", { ...makeDeps(async () => render(false)).deps, fix } as DiagramServiceDeps)
    expect(failing).toMatchObject({ ok: false, source: "@startuml\n@enduml\n", error: "Syntax Error?" })
    expect(fix).toHaveBeenCalledTimes(2)

    const down = await compileWithFix("erd", "x", { ...makeDeps(async () => { throw new Error("ECONNREFUSED") }).deps, fix } as DiagramServiceDeps)
    expect(down).toMatchObject({ ok: false })
    expect(down.ok === false && down.error).toContain("ECONNREFUSED")
  })
})

describe("renderAll / renderDiagram qua op engine", () => {
  beforeEach(() => db.reset())

  it("render cả bộ fixture: 30 hình ok (usecase và class mỗi feature một hình - 6 phần; screen_flow một hình cho cả hệ thống; state_machine mỗi entity có vòng đời một hình; sequence mỗi function đủ tiêu chí một hình; activity mỗi use case có nút một hình; deployment một hình cho hệ thống), giữ id D01–D05, một transaction, file SVG+PNG trong store", async () => {
    await seed()
    const { deps, store } = makeDeps()
    const result = await renderAll(PROJECT, { by: USER, deps })

    expect(result.spine_version).toBe(2)
    expect(result.diagrams).toHaveLength(30)
    expect(result.diagrams.every((d) => d.render_status === "ok" && d.source_hash.length === 64)).toBe(true)
    const byKind = Object.fromEntries(
      result.diagrams.filter((d) => !["screen_layout", "screen_flow", "usecase", "class", "state_machine", "sequence", "activity", "deployment"].includes(d.kind)).map((d) => [d.kind, d.id])
    )
    expect(byKind).toEqual({ context: "D01", erd: "D04" })
    // Sơ đồ use case mỗi feature một hình (6 feature của fixture); phần đầu GIỮ id cũ để baseline đã ký không mất ảnh §2.2.1
    expect(result.diagrams.filter((d) => d.kind === "usecase").map((d) => d.id)).toEqual(["D02", "D02-2", "D02-3", "D02-4", "D02-5", "D02-6"])
    // Một sơ đồ luồng màn cho cả hệ thống, giữ id cũ
    expect(result.diagrams.filter((d) => d.kind === "screen_flow").map((d) => d.id)).toEqual(["D03"])
    // Class diagram mỗi feature một hình, chủ là feature; mỗi feature một nhóm id riêng
    expect(result.diagrams.filter((d) => d.kind === "class").map((d) => [d.owner_kind, d.owner_id, d.section])).toEqual(["F1", "F2", "F3", "F4", "F5", "F6"].map((f) => ["feature", f, `feature:${f}`]))
    expect(result.diagrams.filter((d) => d.kind === "class").map((d) => d.id)).toEqual(["D06", "D07", "D08", "D09", "D10", "D11"])
    // State machine mỗi entity có vòng đời một hình (User, Baseline), chủ là entity, đặt ở §3.1.5
    expect(result.diagrams.filter((d) => d.kind === "state_machine").map((d) => [d.id, d.owner_kind, d.owner_id, d.section])).toEqual([
      ["D12", "entity", "E01", "fixed:3.1.5"],
      ["D13", "entity", "E08", "fixed:3.1.5"]
    ])
    // Sequence mỗi function đủ tiêu chí một hình (puml), chủ là function, đặt ở mục của function; mỗi function một nhóm id riêng
    expect(result.diagrams.filter((d) => d.kind === "sequence").map((d) => [d.format, d.owner_kind, d.owner_id, d.section])).toEqual(
      ["FN001", "FN010", "FN024", "FN028", "FN084", "FN086"].map((f) => ["puml", "function", f, `function:${f}`])
    )
    // Activity mỗi use case có nút một hình (svg), chủ là use case, đặt ở tính năng chứa use case — phần chức năng (FLF-390)
    expect(result.diagrams.filter((d) => d.kind === "activity").map((d) => [d.format, d.owner_kind, d.owner_id, d.section.startsWith("feature:")])).toEqual([["svg", "use_case", "UC02", true]])
    expect(result.diagrams.find((d) => d.owner_id === "S07")?.id).toBe("D05")
    expect(result.diagrams.filter((d) => d.kind === "screen_layout").map((d) => d.id).sort()).toEqual(["D05", "D20", "D21", "D22", "D23"])

    const spine = (await repo.get(PROJECT))!
    expect(spine.diagrams).toHaveLength(30)
    expect(staleDiagrams(spine)).toEqual([])
    expect(runDeterministicCheck(spine).filter((f) => f.level === "red")).toEqual([])
    expect(store.files.size).toBe(60)
    expect((await loadDiagramFile(PROJECT, "D05", "svg", store)).contentType).toBe("image/svg+xml")

    // lần hai: không đổi gì ⇒ không compile, không ghi
    const again = await renderAll(PROJECT, { by: USER, deps })
    expect(again).toMatchObject({ spine_version: 2, rendered: [], removed: [] })
  })

  it(".puml không compile ⇒ render_status=error, không ném, cờ đỏ render_error", async () => {
    await seed()
    const { deps, store } = makeDeps(async () => render(false))
    const result = await renderDiagram(PROJECT, "screen_layout", "S07", { by: USER, deps })
    expect(result.diagrams[0]).toMatchObject({ id: "D05", render_status: "error", error: "Syntax Error?" })
    expect(store.files.size).toBe(0)
    await expect(loadDiagramFile(PROJECT, "D05", "svg", store)).rejects.toMatchObject({ statusCode: 404, code: "DIAGRAM_NOT_FOUND" })

    const flags = runDeterministicCheck((await repo.get(PROJECT))!)
    expect(flags.filter((f) => f.rule_id === "render_error")).toMatchObject([{ target_id: "D05", remediation_step: "S-5.3@S07" }])
  })

  it("đổi tên actor ⇒ hình context, usecase, luồng màn (actor của màn nằm trong dữ liệu nguồn), sơ đồ tuần tự và sơ đồ activity có actor đó stale ⇒ render lại chỉ các hình đó", async () => {
    await seed()
    const { deps } = makeDeps()
    await renderAll(PROJECT, { by: USER, deps })

    const spine = (await repo.get(PROJECT))!
    const actor = spine.actors.find((a) => a.kind === "human")!
    const { applyTransaction } = await import("../spine/op-engine.js")
    await applyTransaction(PROJECT, { base_version: spine.spine_version, ops: [{ op: "set", path: `actors[id=${actor.id}].name`, value: "Renamed" }], by: USER })

    const stale = staleDiagrams((await repo.get(PROJECT))!).map((d) => d.kind)
    expect([...new Set(stale)].sort()).toEqual(["activity", "context", "screen_flow", "sequence", "usecase"])
    const result = await renderAll(PROJECT, { by: USER, deps })
    const activityId = result.diagrams.find((d) => d.kind === "activity")!.id
    expect([...result.rendered].sort()).toEqual(["D01", "D02", "D02-2", "D02-3", "D02-4", "D02-5", "D02-6", "D03", "D14", "D15", "D16", "D17", activityId].sort())
  })

  it("hình use case vẽ theo engine cũ (svg@1) ⇒ stale; render không ép vẽ lại mọi phần, không mất use case nào", async () => {
    await seed()
    const { deps } = makeDeps()
    await renderAll(PROJECT, { by: USER, deps })
    const current = (await repo.get(PROJECT))!
    const oldEngine = { ...DIAGRAM_ENGINES, usecase: "svg@1" }
    // giả lập dữ liệu đã vẽ trước khi tăng engine: source_hash tính theo svg@1
    const legacy = structuredClone(current)
    for (const d of legacy.diagrams.filter((x) => x.kind === "usecase")) d.source_hash = renderedDiagramHash(legacy, d, oldEngine)
    await seed(legacy)

    const ucIds = legacy.diagrams.filter((d) => d.kind === "usecase").map((d) => d.id)
    expect(staleDiagrams((await repo.get(PROJECT))!).filter((d) => d.kind === "usecase").map((d) => d.id).sort()).toEqual([...ucIds].sort())
    const result = await renderAll(PROJECT, { by: USER, deps })
    expect(result.rendered.filter((id) => ucIds.includes(id)).sort()).toEqual([...ucIds].sort())
    const after = (await repo.get(PROJECT))!
    expect(staleDiagrams(after)).toEqual([])
    const drawn = after.diagrams.filter((d) => d.kind === "usecase" && d.section === "fixed:2.2.1").map((d) => d.source).join("\n")
    for (const u of after.use_cases) expect(drawn, u.id).toContain(u.name.split(" ")[0])
  })

  it("40 use case chưa có feature của 4 actor ⇒ nhóm theo actor chính, mỗi nhóm một hình D02, D02-2…, phần đầu giữ id cũ", async () => {
    const spine = structuredClone(FIXTURE)
    const human = spine.actors.filter((a) => a.kind === "human").map((a) => a.id)
    spine.use_cases = Array.from({ length: 40 }, (_, i) => ({
      id: `UC${String(i + 1).padStart(3, "0")}`,
      name: `Use Case ${i + 1}`,
      actor_ids: [human[i % human.length]],
      function_ids: [],
      description: "",
      includes: [],
      extends: []
    }))
    await seed(spine)
    const { deps } = makeDeps()
    const result = await renderDiagram(PROJECT, "usecase", null, { by: USER, deps })
    expect(result.removed).toEqual([])
    expect(result.diagrams.map((d) => d.id)).toEqual(["D02", "D02-2", "D02-3", "D02-4"])
    expect((await repo.get(PROJECT))!.diagrams.filter((d) => d.kind === "usecase").map((d) => d.id)).toEqual(["D02", "D02-2", "D02-3", "D02-4"])
  })

  it("dự án đã tách theo id cũ (D02-1, D02-2): không gỡ id nào, `force` mới làm sạch cả hai phần", async () => {
    const spine = structuredClone(FIXTURE)
    const human = spine.actors.filter((a) => a.kind === "human").map((a) => a.id)
    spine.use_cases = Array.from({ length: 40 }, (_, i) => ({
      id: `UC${String(i + 1).padStart(3, "0")}`,
      name: `Use Case ${i + 1}`,
      actor_ids: [human[i % human.length]],
      function_ids: [],
      description: "",
      includes: [],
      extends: []
    }))
    // Hình đã vẽ bằng bản cũ: id `-1`/`-2`, `source_hash` đúng với `actors[]` + `use_cases[]` hiện tại
    const stale = { format: "puml" as const, source: "@startuml\nA01 --> UC001\n@enduml\n", source_hash: renderKind(spine, "usecase")[0].source_hash }
    const base = { kind: "usecase" as const, section: "fixed:2.2.1", owner_kind: null, owner_id: null, render_status: "ok" as const, rendered_at: "2026-09-01T09:10:00.000Z" }
    spine.diagrams = [
      { id: "D02-1", ...base, ...stale },
      { id: "D02-2", ...base, ...stale }
    ]
    await seed(spine)
    const { deps } = makeDeps()

    const result = await renderDiagram(PROJECT, "usecase", null, { by: USER, deps })
    // Phần đầu giữ NGUYÊN id đang có (`D02-1`), không gỡ id nào ⇒ baseline đã ký trỏ `diagram-ref:D02-1`
    // vẫn nạp được ảnh từ store
    expect(result.diagrams.map((d) => d.id)).toEqual(["D02-1", "D02-2", "D02-3", "D02-4"])
    expect(result.removed).toEqual([])
    // `source_hash` tính theo TARGET nên mọi phần chung một giá trị và không phủ code vẽ ⇒ `unchanged()`
    // giữ nguyên cả hai bản cũ: không có tín hiệu tự động nào báo `.puml` đã sai chuẩn
    // Hai phần mới (mỗi actor một hình) được vẽ; hai phần cũ cùng hash nên giữ nguyên bản cũ
    expect(result.rendered).toEqual(["D02-3", "D02-4"])
    for (const d of result.diagrams.slice(0, 2)) expect(d.source).toBe(stale.source)

    // `force: true` (`npm run rerender:usecase`) là đường duy nhất làm cả hai phần đúng chuẩn mới
    const forced = await renderDiagram(PROJECT, "usecase", null, { by: USER, deps, force: true })
    expect(forced.rendered).toEqual(["D02-1", "D02-2", "D02-3", "D02-4"])
    for (const d of forced.diagrams) expect(d.source).not.toMatch(/^A\d+ -->/m)
  })

  it("mặc định không tự sửa: bỏ dòng lỗi làm mất phần tử hình mà vẫn báo ok", async () => {
    expect(defaultDeps().fix).toBe(noAutoFix)
    expect(await noAutoFix({ kind: "erd", puml: "@startuml\nBAD\n@enduml", error: "x", line: "2", attempt: 1 })).toBeNull()
  })

  it("class: mỗi feature một nhóm id riêng - bỏ entity của một feature chỉ xoá hình feature đó, id các feature khác giữ nguyên", async () => {
    await seed()
    const { deps } = makeDeps()
    const first = await renderAll(PROJECT, { by: USER, deps })
    const before = Object.fromEntries(first.diagrams.filter((d) => d.kind === "class").map((d) => [d.owner_id, d.id]))
    expect(Object.keys(before)).toEqual(["F1", "F2", "F3", "F4", "F5", "F6"])

    // F4 hết entity: gỡ F4 khỏi feature_ids của mọi entity
    const record = (await repo.get(PROJECT))!
    const ops = record.entities.flatMap((e) => ((e.feature_ids ?? []).includes("F4") ? [{ op: "remove" as const, path: `entities[id=${e.id}].feature_ids[=F4]`, reason: "test" }] : []))
    await applyTransaction(PROJECT, { base_version: record.spine_version, ops, by: USER, reason: "test" })
    const second = await renderDiagram(PROJECT, "class", null, { by: USER, deps })
    const after = Object.fromEntries(second.diagrams.filter((d) => d.kind === "class").map((d) => [d.owner_id, d.id]))
    expect(second.removed).toEqual([before.F4])
    expect(after).toEqual({ F1: before.F1, F2: before.F2, F3: before.F3, F5: before.F5, F6: before.F6 })
  })

  it("FLF-441: dự án không cần Class / Sequence Diagram, mẫu không phải IEEE (State Machine) ⇒ không vẽ, hình đã có bị gỡ; loại khác giữ nguyên", async () => {
    await seed()
    const { deps } = makeDeps()
    const first = await renderAll(PROJECT, { by: USER, deps })
    const classIds = first.diagrams.filter((d) => d.kind === "class").map((d) => d.id)
    const sequenceIds = first.diagrams.filter((d) => d.kind === "sequence").map((d) => d.id)
    const stateIds = first.diagrams.filter((d) => d.kind === "state_machine").map((d) => d.id)
    expect(classIds.length).toBeGreaterThan(0)
    expect(stateIds.length).toBeGreaterThan(0)

    // State Machine chỉ thuộc mẫu IEEE — dự án mẫu FPT ⇒ stateMachine: false
    const offContext = { classDiagram: false, sequenceDiagram: false, stateMachine: false }
    const before = (await repo.get(PROJECT))!
    // Hình loại đã tắt bị coi là cũ (cờ diagram_stale, nút vẽ lại gỡ được)
    expect(staleRenderedDiagrams(before, offContext).map((d) => d.id).sort()).toEqual([...classIds, ...sequenceIds, ...stateIds].sort())
    const off = { ...deps, renderContext: async () => offContext }
    const second = await renderAll(PROJECT, { by: USER, deps: off })
    const gone = (d: { kind: string }) => d.kind === "class" || d.kind === "sequence" || d.kind === "state_machine"
    expect(second.diagrams.some(gone)).toBe(false)
    expect(second.removed.sort()).toEqual([...classIds, ...sequenceIds, ...stateIds].sort())
    const stored = (await repo.get(PROJECT))!.diagrams
    expect(stored.some(gone)).toBe(false)
    expect(stored.some((d) => d.kind === "erd")).toBe(true)
  })

  it("force compile lại hình không đổi; nội dung trùng ⇒ không tăng version", async () => {
    await seed()
    const { deps } = makeDeps()
    await renderAll(PROJECT, { by: USER, deps })
    const forced = await renderAll(PROJECT, { by: USER, deps, force: true })
    expect(forced.rendered).toHaveLength(30)
    expect(forced.spine_version).toBe(2)
  })

  it("ký pháp ERD của dự án (ngoài Spine): đổi ký pháp ⇒ hình ERD stale ⇒ vẽ lại ra hình mới, hash khớp, các hình khác giữ nguyên", async () => {
    await seed()
    const { deps } = makeDeps()
    let notation: "chen" | "crowsfoot" | "idef1x" = "chen"
    const withNotation = { ...deps, renderContext: async () => ({ erdNotation: notation }) }
    await renderAll(PROJECT, { by: USER, deps: withNotation })
    const first = (await repo.get(PROJECT))!.diagrams.find((d) => d.kind === "erd")!
    expect(first.source).toContain("<polygon") // hình thoi Chen

    notation = "crowsfoot"
    const spine = (await repo.get(PROJECT))!
    expect(staleDiagrams(spine, { erdNotation: "crowsfoot" }).map((d) => d.kind)).toEqual(["erd"])
    expect(staleRenderedDiagrams(spine, { erdNotation: "crowsfoot" }).map((d) => d.kind)).toEqual(["erd"])
    expect(staleDiagrams(spine, { erdNotation: "chen" })).toEqual([])
    // cờ đỏ diagram_stale theo ký pháp hiện tại của dự án
    expect(runDeterministicCheck(spine, [], { erdNotation: "crowsfoot" }).filter((f) => f.rule_id === "diagram_stale").map((f) => f.target_id)).toEqual([first.id])
    expect(runDeterministicCheck(spine).filter((f) => f.rule_id === "diagram_stale")).toEqual([])

    const again = await renderDiagram(PROJECT, "erd", null, { by: USER, deps: withNotation })
    expect(again.rendered).toEqual([first.id])
    const redrawn = (await repo.get(PROJECT))!.diagrams.find((d) => d.kind === "erd")!
    expect(redrawn.id).toBe(first.id)
    expect(redrawn.source).not.toContain("<polygon")
    expect(redrawn.source_hash).toBe(renderedDiagramHash(FIXTURE, { kind: "erd", owner_id: null }, undefined, { erdNotation: "crowsfoot" }))
    expect(staleDiagrams((await repo.get(PROJECT))!, { erdNotation: "crowsfoot" })).toEqual([])

    // không đổi ký pháp ⇒ lần vẽ kế tiếp không làm gì
    expect((await renderDiagram(PROJECT, "erd", null, { by: USER, deps: withNotation })).rendered).toEqual([])
  })

  it("hình chuyển sang lỗi ⇒ xoá file cũ; 409 khi ghi ⇒ không lưu file của lô thua", async () => {
    await seed()
    const { deps, store } = makeDeps()
    await renderDiagram(PROJECT, "screen_layout", "S07", { by: USER, deps })
    expect(store.files.size).toBe(2)

    const spine = (await repo.get(PROJECT))!
    const failing = { ...deps, check: vi.fn(async () => render(false)) }
    await renderDiagram(PROJECT, "screen_layout", "S07", { by: USER, deps: failing, force: true })
    expect(store.files.size).toBe(0)

    // lô thua khoá lạc quan: dữ liệu nguồn đổi giữa lúc đọc và lúc ghi
    const loser = makeDeps(async () => {
      const current = db.spines[0] as { spine_version: number }
      current.spine_version = spine.spine_version + 10
      return render(true)
    })
    await expect(renderDiagram(PROJECT, "screen_layout", "S07", { by: USER, deps: loser.deps, force: true })).rejects.toMatchObject({ statusCode: 409 })
    expect(loser.store.files.size).toBe(0)
  })
})

describe("screen_layout: mockup SVG theo theme dự án (FLF-410)", () => {
  const BOTH: RenderContext = { screenTheme: { primaryColor: "#3F5591", domain: "flintflow.io", platforms: ["web", "mobile"] } }
  const envelope = (spec: ScreenSpec = { ...SIGNUP_SPEC, platforms: ["web", "mobile"] }): ScreenEnvelope => ({ spec, screenImages: null, primaryColor: null })
  const withContext = (deps: Partial<DiagramServiceDeps>, context: RenderContext): Partial<DiagramServiceDeps> => ({
    ...deps,
    renderContext: async () => context,
    renderSvgPng: async () => Buffer.from("png")
  })

  it("model trả spec ⇒ một hình mỗi nền tảng (Web / Mobile), cùng mục; spec lưu trong SVG", async () => {
    await seed()
    const { deps } = makeDeps()
    const drawLayout = vi.fn(async () => envelope())
    const drawn = await renderDiagram(PROJECT, "screen_layout", "S01", { by: USER, deps: { ...withContext(deps, BOTH), drawLayout } })
    expect(drawLayout).toHaveBeenCalledTimes(1)
    expect(drawLayout).toHaveBeenCalledWith(expect.objectContaining({ projectId: PROJECT, userId: USER, screenId: "S01", platforms: ["web", "mobile"] }))
    expect(drawn.diagrams).toHaveLength(2)
    const [web, mobile] = drawn.diagrams
    expect(mobile.id).toBe(`${web.id}-2`)
    expect(web).toMatchObject({ format: "svg", render_status: "ok", section: mobile.section, owner_id: "S01" })
    expect(svgTitleOf(web.source)).toBe("Screen Layout - Login (Web)")
    expect(svgTitleOf(mobile.source)).toBe("Screen Layout - Login (Mobile)")
    expect(web.source).toContain("https://flintflow.io/signup")
    expect(screenSpecOf(web.source)?.spec.title).toBe(SIGNUP_SPEC.title)
  })

  it("màn chỉ web (spec thu hẹp) ⇒ một hình, chú thích không hậu tố", async () => {
    await seed()
    const { deps } = makeDeps()
    const drawn = await renderDiagram(PROJECT, "screen_layout", "S01", { by: USER, deps: { ...withContext(deps, BOTH), drawLayout: async () => envelope({ ...SIGNUP_SPEC, platforms: ["web"] }) } })
    expect(drawn.diagrams).toHaveLength(1)
    expect(svgTitleOf(drawn.diagrams[0].source)).toBe("Screen Layout - Login")
  })

  it("đổi màu / domain / nền tảng ⇒ hình stale, vẽ lại từ spec đã lưu, 0 lượt model", async () => {
    await seed()
    const { deps } = makeDeps()
    const drawLayout = vi.fn(async () => envelope())
    await renderDiagram(PROJECT, "screen_layout", "S01", { by: USER, deps: { ...withContext(deps, BOTH), drawLayout } })
    // vẽ lại cùng theme, force ⇒ vẫn không gọi model (contentHash khớp)
    await renderDiagram(PROJECT, "screen_layout", "S01", { by: USER, force: true, deps: { ...withContext(deps, BOTH), drawLayout } })
    const orange: RenderContext = { screenTheme: { primaryColor: "#E4572E", domain: null, platforms: ["web"] } }
    const record = await repo.get(PROJECT)
    expect(staleDiagrams(record!, orange).map((d) => d.owner_id)).toContain("S01")
    const redrawn = await renderDiagram(PROJECT, "screen_layout", "S01", { by: USER, deps: { ...withContext(deps, orange), drawLayout } })
    expect(drawLayout).toHaveBeenCalledTimes(1)
    expect(redrawn.diagrams).toHaveLength(1)
    expect(redrawn.removed).toHaveLength(1)
    expect(redrawn.diagrams[0].source).toContain("#E4572E")
    expect(redrawn.diagrams[0].source).not.toContain("https://")
  })

  it("sửa validation của một function ⇒ chỉ màn đó gọi model lại", async () => {
    await seed()
    const { deps } = makeDeps()
    const drawLayout = vi.fn(async () => envelope())
    const targets = [
      { kind: "screen_layout" as const, owner_id: "S01" },
      { kind: "screen_layout" as const, owner_id: "S05" }
    ]
    const first = await renderDiagrams(PROJECT, targets, { by: USER, deps: { ...withContext(deps, BOTH), drawLayout } })
    expect(drawLayout).toHaveBeenCalledTimes(2)
    const fn = FIXTURE.functions.find((f) => f.screen_id === "S01" && f.validations.length > 0)!
    await applyTransaction(PROJECT, {
      base_version: first.spine_version,
      ops: [{ op: "set", path: `functions[id=${fn.id}].validations[id=${fn.validations[0].id}].statement`, value: "Email must be at most 120 characters." }],
      by: USER,
      reason: "test"
    })
    await renderDiagrams(PROJECT, targets, { by: USER, force: true, deps: { ...withContext(deps, BOTH), drawLayout } })
    expect(drawLayout).toHaveBeenCalledTimes(3)
    expect(drawLayout).toHaveBeenLastCalledWith(expect.objectContaining({ screenId: "S01" }))
  })

  it("redrawScreenLayoutsFromSpec: màn chưa có spec giữ nguyên hình, không gọi model", async () => {
    await seed()
    const { deps } = makeDeps()
    // S01 có spec, S05 rơi về bảng function
    await renderDiagram(PROJECT, "screen_layout", "S01", { by: USER, deps: { ...withContext(deps, BOTH), drawLayout: async () => envelope() } })
    await renderDiagram(PROJECT, "screen_layout", "S05", { by: USER, deps: { ...withContext(deps, BOTH), drawLayout: async () => null } })
    const before = (await repo.get(PROJECT))!.diagrams.find((d) => d.owner_id === "S05")!
    const drawLayout = vi.fn(async () => envelope())
    const red: RenderContext = { screenTheme: { primaryColor: "#B00020", domain: null, platforms: ["web", "mobile"] } }
    const result = await redrawScreenLayoutsFromSpec(PROJECT, { by: USER, deps: { ...withContext(deps, red), drawLayout } })
    expect(drawLayout).not.toHaveBeenCalled()
    expect(result.diagrams.filter((d) => d.owner_id === "S01").every((d) => d.source.includes("#B00020"))).toBe(true)
    expect(result.diagrams.find((d) => d.owner_id === "S05")).toEqual(before)
  })

  it("FLF-387: `by` là mã CR, có `userId` ⇒ model gọi bằng userId, change vẫn ghi mã CR", async () => {
    await seed()
    const { deps } = makeDeps()
    const drawLayout = vi.fn(async () => envelope())
    await renderDiagram(PROJECT, "screen_layout", "S01", { by: "CR-002", userId: USER, deps: { ...withContext(deps, BOTH), drawLayout } })
    expect(drawLayout).toHaveBeenCalledWith(expect.objectContaining({ userId: USER, screenId: "S01" }))
    const changes = await db.Change.find({})
    expect(changes[changes.length - 1]).toMatchObject({ by: "CR-002" })
  })

  it("model trả null / ném; không cắm model ⇒ bảng function (puml), vẫn ok, không render_error", async () => {
    await seed()
    const table = renderKind(FIXTURE, "screen_layout", "S01")[0].source
    const { deps } = makeDeps()
    for (const drawLayout of [async () => null, async () => Promise.reject(new Error("no credit"))]) {
      const result = await renderDiagram(PROJECT, "screen_layout", "S01", { by: USER, deps: { ...withContext(deps, BOTH), drawLayout }, force: true })
      expect(result.diagrams).toHaveLength(1)
      expect(result.diagrams[0]).toMatchObject({ render_status: "ok", format: "puml", source: table })
    }
    const plain = await renderDiagram(PROJECT, "screen_layout", "S01", { by: USER, deps: withContext(deps, BOTH), force: true })
    expect(plain.diagrams[0].source).toBe(table)
    // Hình khác không gọi model
    const drawLayout = vi.fn(async () => envelope())
    await renderDiagram(PROJECT, "erd", null, { by: USER, deps: { ...withContext(deps, BOTH), drawLayout } })
    expect(drawLayout).not.toHaveBeenCalled()
  })
})

describe("renderChangedIfAvailable - FLF-311 vẽ lại sau lô thêm use case / màn", () => {
  beforeEach(() => {
    db.reset()
    plantuml.reachable = true
    plantuml.calls = 0
    plantuml.failFirst = 0
    PLANTUML_PROBE.gapMs = 0
  })

  const renderedThenRenamed = async (deps: Partial<DiagramServiceDeps>) => {
    await seed()
    const rendered = await renderAll(PROJECT, { by: USER, deps })
    // Đổi tên actor ⇒ các hình đã vẽ của actor đó cũ đi (đúng tập cờ diagram_stale)
    await applyTransaction(PROJECT, { base_version: rendered.spine_version, by: USER, ops: [{ op: "set", path: "actors[id=A02].name", value: "Lead Analyst" }] })
    const spine = (await repo.get(PROJECT))!
    expect(staleRenderedDiagrams(spine).length).toBeGreaterThan(0)
    return spine
  }

  it("vẽ lại hình đã cũ + bố cục màn mới trong một lượt; không còn hình cũ", async () => {
    const { deps } = makeDeps()
    const before = await renderedThenRenamed(deps)
    const newScreen = before.screens.find((s) => !before.diagrams.some((d) => d.kind === "screen_layout" && d.owner_id === s.id))!.id

    const result = await renderChangedIfAvailable(PROJECT, [newScreen], { by: USER, deps })

    expect(result).not.toBeNull()
    const after = (await repo.get(PROJECT))!
    expect(staleRenderedDiagrams(after)).toEqual([])
    expect(after.diagrams.some((d) => d.kind === "screen_layout" && d.owner_id === newScreen && d.render_status === "ok")).toBe(true)
  })

  // FLF-493: PlantUML tắt ⇒ vẫn vẽ lại target SVG (mockup, use case…), bỏ target PlantUML, không ghi render_error mới
  it("PlantUML không chạy ⇒ chỉ vẽ lại hình SVG, hình PlantUML giữ nguyên, không có render_error mới", async () => {
    const { deps } = makeDeps()
    await renderedThenRenamed(deps)
    // Một hình PlantUML đã vẽ mà hash lệch (không phụ thuộc fixture có sẵn hình PlantUML nào)
    const base = (await repo.get(PROJECT))!
    await applyTransaction(PROJECT, {
      base_version: base.spine_version,
      by: USER,
      ops: [
        {
          op: "add",
          path: "diagrams[]",
          value: { id: "D99", kind: "deployment", format: "puml", source: "@startuml", section: "fixed:4.1", owner_kind: null, owner_id: null, render_status: "ok", source_hash: "stale-fixture-hash", rendered_at: "2026-09-14T09:00:00.000Z" }
        }
      ]
    })
    const before = (await repo.get(PROJECT))!
    const staleBefore = staleRenderedDiagrams(before)
    const staleSvg = staleBefore.filter((d) => DIAGRAM_ENGINES[d.kind].startsWith("svg@"))
    const stalePuml = staleBefore.filter((d) => !DIAGRAM_ENGINES[d.kind].startsWith("svg@"))
    expect(staleSvg.length).toBeGreaterThan(0)
    expect(stalePuml.length).toBeGreaterThan(0)
    plantuml.reachable = false

    const result = await renderChangedIfAvailable(PROJECT, [], { by: USER, deps })

    expect(result).not.toBeNull()
    // FLF-493: hình PlantUML bị bỏ thì báo lại id, không bỏ lặng lẽ
    expect([...(result?.skipped ?? [])].sort()).toEqual(stalePuml.map((d) => d.id).sort())
    const after = (await repo.get(PROJECT))!
    expect(staleRenderedDiagrams(after).map((d) => d.id).sort()).toEqual(stalePuml.map((d) => d.id).sort())
    expect(after.diagrams.filter((d) => d.render_status === "error")).toEqual(before.diagrams.filter((d) => d.render_status === "error"))
    for (const d of stalePuml) expect(after.diagrams.find((a) => a.id === d.id)).toEqual(before.diagrams.find((b) => b.id === d.id))
  })

  it("PlantUML không chạy, chỉ còn hình PlantUML cũ ⇒ null, không ghi gì, không ném", async () => {
    const { deps } = makeDeps()
    await renderedThenRenamed(deps)
    plantuml.reachable = true
    await renderChangedIfAvailable(PROJECT, [], { by: USER, deps })
    const settled = (await repo.get(PROJECT))!
    plantuml.reachable = false
    await expect(renderChangedIfAvailable(PROJECT, [], { by: USER, deps })).resolves.toBeNull()
    expect((await repo.get(PROJECT))?.spine_version).toBe(settled.spine_version)
  })

  it("lần dò đầu hết giờ nhưng lần sau PlantUML trả lời ⇒ vẫn vẽ lại hình PlantUML, không bỏ", async () => {
    const { deps } = makeDeps()
    await renderedThenRenamed(deps)
    plantuml.calls = 0
    plantuml.failFirst = 2
    const result = await renderChangedIfAvailable(PROJECT, [], { by: USER, deps })
    expect(plantuml.calls).toBe(3)
    expect(result?.skipped).toBeUndefined()
    expect(staleRenderedDiagrams((await repo.get(PROJECT))!)).toEqual([])
  })
})

describe("renderDiagramsByIds - vẽ theo danh sách id (FLF-493)", () => {
  beforeEach(() => {
    db.reset()
    plantuml.reachable = true
    plantuml.calls = 0
    plantuml.failFirst = 0
    PLANTUML_PROBE.gapMs = 0
  })

  it("chỉ compile hình trong danh sách, không gỡ và không đụng hình sequence khác", async () => {
    const { deps } = makeDeps()
    await seed()
    const first = await renderAll(PROJECT, { by: USER, deps })
    const sequences = first.diagrams.filter((d) => d.kind === "sequence")
    expect(sequences.length).toBeGreaterThan(2)
    const checks = (deps.check as ReturnType<typeof vi.fn>).mock.calls.length

    const result = await renderDiagramsByIds(PROJECT, [sequences[0].id], { by: USER, force: true, deps })

    expect(result.rendered).toEqual([sequences[0].id])
    expect(result.removed).toEqual([])
    expect((deps.check as ReturnType<typeof vi.fn>).mock.calls.length - checks).toBe(1)
    const after = (await repo.get(PROJECT))!
    expect(after.diagrams.filter((d) => d.kind === "sequence").map((d) => d.id)).toEqual(sequences.map((d) => d.id))
    expect(after.diagrams).toHaveLength(first.diagrams.length)
  })

  it("id lạ bị bỏ qua và nằm trong skipped, không ném", async () => {
    const { deps } = makeDeps()
    await seed()
    const result = await renderDiagramsByIds(PROJECT, ["D9999"], { by: USER, deps })
    expect(result).toMatchObject({ rendered: [], skipped: ["D9999"] })
  })

  it("PlantUML không phản hồi ⇒ hình sequence trong danh sách không vẽ, nằm trong skipped, có log", async () => {
    const { deps } = makeDeps()
    await seed()
    const first = await renderAll(PROJECT, { by: USER, deps })
    const seq = first.diagrams.find((d) => d.kind === "sequence")!
    plantuml.reachable = false
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const result = await renderDiagramsByIds(PROJECT, [seq.id], { by: USER, force: true, deps })
    expect(result).toMatchObject({ rendered: [], skipped: [seq.id] })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("PlantUML không phản hồi"))
    warn.mockRestore()
  })
})

describe("renderAllIfAvailable - FLF-493 mockup lệch vẫn được vẽ lại khi PlantUML tắt", () => {
  beforeEach(() => {
    db.reset()
    plantuml.reachable = true
    plantuml.calls = 0
    plantuml.failFirst = 0
    PLANTUML_PROBE.gapMs = 0
  })

  it("PlantUML tắt ⇒ mockup (svg) vẽ lại, sequence giữ nguyên", async () => {
    const { deps: baseDeps } = makeDeps()
    // Mockup SVG thật (model trả spec) — noAiLayout chỉ ra bảng PlantUML, loại hình đó không vẽ lại được khi PlantUML tắt
    const context: RenderContext = { screenTheme: { primaryColor: "#3F5591", domain: "flintflow.io", platforms: ["web"] } }
    const deps: Partial<DiagramServiceDeps> = {
      ...baseDeps,
      renderContext: async () => context,
      renderSvgPng: async () => Buffer.from("png"),
      drawLayout: async () => ({ spec: { ...SIGNUP_SPEC, platforms: ["web"] }, screenImages: null, primaryColor: null })
    }
    await seed()
    const first = await renderAll(PROJECT, { by: USER, deps })
    const sc = first.diagrams.find((d) => d.kind === "screen_layout")!
    const screenId = sc.owner_id!
    await applyTransaction(PROJECT, { base_version: first.spine_version, by: USER, ops: [{ op: "set", path: `screens[id=${screenId}].name`, value: "Man doi ten" }] })
    const stale = staleRenderedDiagrams((await repo.get(PROJECT))!, context)
    expect(stale.some((d) => d.id === sc.id)).toBe(true)
    plantuml.reachable = false

    const result = await renderAllIfAvailable(PROJECT, { by: USER, deps })

    expect(result).not.toBeNull()
    const after = (await repo.get(PROJECT))!
    expect(staleRenderedDiagrams(after, context).some((d) => DIAGRAM_ENGINES[d.kind].startsWith("svg@"))).toBe(false)
    expect(after.diagrams.some((d) => d.render_status === "error")).toBe(false)
  })
})

describe("đường vẽ svg (FLF-339)", () => {
  const contextScene = (overlap: boolean): Scene => {
    const scene = new Scene()
    scene.rect("A", 0, 0, 150, 54, { name: "Analyst" })
    scene.text("A.name", 75, 32, "Analyst", { owner: "A", bold: true })
    scene.circle("P", 400, 27, 60, { name: "FlintFlow" })
    scene.line("F", [150, 27], [340, 27], { name: "Requirement List" })
    scene.arrow("F", "classic")
    scene.label("F", "Requirement List")
    if (overlap) scene.text("X", 245, 30, "Overlapping text")
    return scene
  }
  const svgParts = (overlap: boolean) => () => {
    const part = svgPart(contextScene(overlap), { allowBends: false }, { kind: "context", section: "fixed:1", owner_kind: null, owner_id: null })
    return [{ ...part, source_hash: renderedDiagramHash(FIXTURE, { kind: "context", owner_id: null }) }]
  }

  beforeEach(() => {
    db.reset()
    repo.clearReadCache()
    svgOverride.parts = null
  })

  it("svg sạch ⇒ ok, format svg, không gọi check / fix, lưu svg = source và png của resvg", async () => {
    await seed()
    const { deps, store } = makeDeps()
    const fix = vi.fn(async () => null)
    const renderSvgPng = vi.fn(async () => Buffer.from("svg-png"))
    svgOverride.parts = (kind) => (kind === "context" ? svgParts(false)() : null)
    const result = await renderDiagram(PROJECT, "context", null, { by: USER, deps: { ...deps, fix, renderSvgPng } })
    const d = result.diagrams[0]
    expect(d).toMatchObject({ format: "svg", render_status: "ok" })
    expect(d.source).toMatch(/^<\?xml[\s\S]*<svg /)
    expect(deps.check).not.toHaveBeenCalled()
    expect(fix).not.toHaveBeenCalled()
    expect((await store.load(PROJECT, d.id, "svg"))?.data.toString("utf8")).toBe(d.source)
    expect((await store.load(PROJECT, d.id, "png"))?.data.toString()).toBe("svg-png")
  })

  it("svg vi phạm bố cục ⇒ error nêu tên phần tử, không lưu file, file cũ còn nguyên; lỗi lặp y hệt ⇒ không ghi", async () => {
    await seed()
    const { deps, store } = makeDeps()
    const first = await renderDiagram(PROJECT, "context", null, { by: USER, deps })
    const id = first.diagrams[0].id
    const oldSvg = (await store.load(PROJECT, id, "svg"))?.data.toString()
    expect(oldSvg).toBeDefined()

    const renderSvgPng = vi.fn(async () => Buffer.from("never"))
    svgOverride.parts = (kind) => (kind === "context" ? svgParts(true)() : null)
    // cùng hash dữ liệu với hình puml đang `ok` ⇒ phải `force` (thật ra đổi engine làm đổi hash — xem source-hash.test)
    const broken = await renderDiagram(PROJECT, "context", null, { by: USER, deps: { ...deps, renderSvgPng }, force: true })
    expect(broken.diagrams[0]).toMatchObject({ format: "svg", render_status: "error" })
    expect(broken.diagrams[0].error).toMatch(/^Sơ đồ vi phạm bố cục: .*"Overlapping text"/)
    expect(renderSvgPng).not.toHaveBeenCalled()
    expect((await store.load(PROJECT, id, "svg"))?.data.toString()).toBe(oldSvg)

    const again = await renderDiagram(PROJECT, "context", null, { by: USER, deps: { ...deps, renderSvgPng }, force: true })
    expect(again.rendered).toEqual([])
    expect(again.spine_version).toBe(broken.spine_version)
  })

  it("resvg ném ⇒ error `svg: …`, không lưu file", async () => {
    await seed()
    const { deps, store } = makeDeps()
    svgOverride.parts = (kind) => (kind === "context" ? svgParts(false)() : null)
    const renderSvgPng = vi.fn(async () => Promise.reject(new Error("svg too large")))
    const result = await renderDiagram(PROJECT, "context", null, { by: USER, deps: { ...deps, renderSvgPng } })
    expect(result.diagrams[0]).toMatchObject({ render_status: "error", error: "svg: svg too large" })
    expect(await store.load(PROJECT, result.diagrams[0].id, "svg")).toBeNull()
  })
})

describe("sameDiagramSubject - hình cũ có còn là cùng hình để trả về khi vẽ lại lỗi", () => {
  type D = Spine["diagrams"][number]
  const svg = (title: string) => `<svg xmlns="http://www.w3.org/2000/svg"><title>${title}</title></svg>`
  const base: D = { id: "D02-2", kind: "usecase", format: "svg", source: svg("Use Cases - Authentication (2/3)"), section: "fixed:2.2.1", owner_kind: null, owner_id: null, render_status: "ok", source_hash: "h1", rendered_at: "2026-10-31T00:00:00.000Z" }

  it("cùng phần (cùng tiêu đề), dữ liệu đổi ⇒ cùng hình", () => {
    expect(sameDiagramSubject(base, { ...base, source_hash: "h2", render_status: "error", error: "lỗi bố cục" })).toBe(true)
  })

  it("cùng id nhưng cách chia đổi (theo actor → theo feature) ⇒ khác hình", () => {
    expect(sameDiagramSubject({ ...base, source: svg("Use Cases - Patient (2/4)") }, base)).toBe(false)
  })

  it("khác chủ, khác loại hoặc khác mục ⇒ khác hình", () => {
    expect(sameDiagramSubject({ ...base, owner_kind: "feature", owner_id: "F1" }, { ...base, owner_kind: "feature", owner_id: "F2" })).toBe(false)
    expect(sameDiagramSubject(base, { ...base, kind: "class" })).toBe(false)
    expect(sameDiagramSubject(base, { ...base, section: "fixed:2.1" })).toBe(false)
  })

  it(".puml: so dòng title; không có title (wireframe) ⇒ so theo chủ", () => {
    const layout: D = { ...base, kind: "screen_layout", format: "puml", source: "@startsalt\n{ Login }\n@endsalt\n", section: "screen:S01", owner_kind: "screen", owner_id: "S01" }
    expect(sameDiagramSubject(layout, { ...layout, source: "@startsalt\n{ Login form }\n@endsalt\n" })).toBe(true)
    const seq = (title: string): D => ({ ...base, kind: "sequence", format: "puml", source: `@startuml\ntitle ${title}\n@enduml\n`, owner_kind: "function", owner_id: "FN001" })
    expect(sameDiagramSubject(seq("Log In"), seq("Log In"))).toBe(true)
    expect(sameDiagramSubject(seq("Log In"), seq("Sign In"))).toBe(false)
  })
})

describe("FLF-511: sơ đồ use case theo từng chỗ hình gốc", () => {
  beforeEach(() => db.reset())
  type Block = Spine["custom_sections"][number]["blocks"][number]
  const slot = (members: string[]): Block => ({ kind: "image", text: "", rows: null, image_ref: null, diagram: { kind: "usecase", source_hash: "x", members, role: "usecase" } })
  const withSlots = (groups: string[][], base: Spine = FIXTURE): Spine => ({
    ...structuredClone(base),
    custom_sections: [{ id: "CS04", heading: "2.2.1", level: 3, source: "import", blocks: groups.flatMap((g, i) => [slot(g), { kind: "paragraph", text: `Use Cases - ${i + 1}`, rows: null, image_ref: null } as Block]) }]
  })
  const all = FIXTURE.use_cases.map((u) => u.id)

  it("vẫn MỘT target usecase: mỗi chủ một nhóm id, hình không stale; bỏ một chỗ không đổi id hình của chỗ khác", async () => {
    await seed(withSlots([all.slice(0, 2), all.slice(2, 4), all.slice(4)]))
    const { deps } = makeDeps()
    const first = await renderDiagram(PROJECT, "usecase", null, { by: USER, deps })
    const parts = first.diagrams.filter((d) => d.kind === "usecase" && d.owner_kind === "original_slot")
    expect(parts.map((d) => [d.owner_kind, d.owner_id])).toEqual([0, 1, 2].map((i) => ["original_slot", `CS04:${i}`]))
    const idOf = (owner: string) => parts.find((d) => d.owner_id === owner)!.id
    expect(new Set(parts.map((d) => d.id)).size).toBe(parts.length)
    expect(staleDiagrams((await repo.get(PROJECT))!).filter((d) => d.kind === "usecase")).toEqual([])

    // Chỗ giữa bị xoá: chỗ 0 và chỗ cuối (đánh số lại thành CS04:1) — chỗ 0 giữ id, không bị gỡ nhầm
    await seed({ ...(await repo.get(PROJECT))!, custom_sections: withSlots([all.slice(0, 2), all.slice(4)]).custom_sections } as Spine)
    const second = await renderDiagram(PROJECT, "usecase", null, { by: USER, deps })
    expect(second.diagrams.find((d) => d.owner_id === "CS04:0")!.id).toBe(idOf("CS04:0"))
  })

  it("hình use case cũ không chủ nhường id cho các chỗ mới (baseline đã ký không mất hình)", async () => {
    await seed()
    const { deps } = makeDeps()
    const legacy = await renderDiagram(PROJECT, "usecase", null, { by: USER, deps })
    const legacyIds = legacy.diagrams.filter((d) => d.kind === "usecase" && d.section === "fixed:2.2.1").map((d) => d.id)
    expect(legacyIds.length).toBeGreaterThan(0)
    await seed({ ...(await repo.get(PROJECT))!, custom_sections: withSlots([all.slice(0, 2), all.slice(2)]).custom_sections } as Spine)
    const after = await renderDiagram(PROJECT, "usecase", null, { by: USER, deps })
    const slotted = after.diagrams.filter((d) => d.owner_kind === "original_slot")
    expect(slotted.length).toBeGreaterThanOrEqual(2)
    expect(slotted[0].id).toBe(legacyIds[0])
  })
})
