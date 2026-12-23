import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import type { Spine } from "../spine/spine.types.js"
import { spineSchema } from "../spine/spine.schema.js"
import { listSections } from "../spine/section-registry.js"
import { translationUnits, type UnitValue } from "../translation/translation-units.js"
import { localizeSpine, renderView } from "./localized-spine.js"
import type { Block } from "./rendered-document.types.js"
import { buildRecordOfChanges, crRecordUnits, goalLines, renderContentSlot, renderSection, sectionHeadingOf, type SectionRenderContext } from "./section-renderer.js"
import { recordChangesHash } from "./cr-record.js"
import { CONTENT_SLOTS } from "../import/content-slots.js"
import type { CrRecordSummary } from "../change-request/change-request.model.js"

const emptySpine = (): Spine => ({
  project: {
    name: "Demo",
    system_name: null,
    vision: null,
    goals: [],
    type: null,
    domain: null,
    complexity: null,
    form_factor: [],
    stakes: null,
    working_mode: null,
    review_mode: "balanced", skip_confirm_sections: [] as const,
    release_scope: { in: [], out: [] }
  },
  progress: { current_phase: null, current_step: null, screen_cursor: null, screen_queue: [], elicit_turns_this_phase: 0 },
  steps: [],
  features: [],
  actors: [],
  roles: [],
  use_cases: [],
  screens: [],
  permissions: [],
  entities: [],
  functions: [],
  nfrs: [],
  business_rules: [],
  common_requirements: [],
  messages: [],
  other_requirements: [],
  glossary: [],
  addendum: [],
  custom_sections: [],
  references: [],
  verifications: [],
  constraints: [],
  deployment_nodes: [],
  deployment_links: [],
  diagrams: [],
  assumptions: [],
  decisions: [],
  flags: [],
  sections: [],
  baselines: [],
  baseline_submission: null,
  spine_version: 1
})

const spine = (): Spine => ({
  ...emptySpine(),
  project: {
    ...emptySpine().project,
    vision: "Turn a raw idea into an SRS.",
    goals: ["Ship a baseline-quality SRS in one day"],
    release_scope: { in: ["Guided pipeline"], out: ["PDF export"] }
  },
  features: [
    { id: "F1", name: "Authentication", order: 0 },
    { id: "F2", name: "Dashboard", order: 1 }
  ],
  actors: [
    { id: "A01", name: "Founder", kind: "human", description: "Owns the SRS." },
    { id: "A05", name: "Payment Gateway", kind: "system", description: "Processes payments." }
  ],
  roles: [{ id: "R1", name: "Registered User", actor_id: "A01" }],
  use_cases: [
    { id: "UC01", name: "Log In", actor_ids: ["A01"], function_ids: ["FN01"], description: "Authenticate.", includes: [], extends: [] },
    { id: "UC02", name: "Open Dashboard", actor_ids: ["A01"], function_ids: [], description: "Land on the dashboard.", includes: ["UC01"], extends: [] }
  ],
  screens: [
    {
      id: "S01",
      feature_id: "F1",
      name: "Login",
      description: "Entry screen.",
      flow_to: [{ to: "S02", trigger: "Submit credentials" }],
      is_popup: false,
      tabs: [],
      primary_function_id: "FN01",
      queue_order: 1,
      detail_status: "signed_off"
    },
    {
      id: "S02",
      feature_id: "F2",
      name: "Dashboard",
      description: "Project list.",
      flow_to: [],
      is_popup: false,
      tabs: [],
      primary_function_id: null,
      queue_order: 2,
      detail_status: "signed_off"
    }
  ],
  permissions: [{ id: "P1", screen_id: "S01", role_id: "R1", action: "view" }],
  entities: [{ id: "E01", name: "User", description: "An account.", relations: ["E02"] }, { id: "E02", name: "Project", description: "A project.", relations: [] }],
  functions: [
    {
      id: "FN01",
      screen_id: "S01",
      feature_id: "F1",
      order: 0,
      name: "Submit Credentials",
      trigger: "User clicks Log in.",
      description: "Authenticates the user.",
      normal: ["Enter credentials.", "System verifies."],
      abnormal: ["Wrong password: show an error."],
      validations: [{ id: "FN01-V1", kind: "required", statement: "Password must not be empty." }],
      business_rule_ids: ["BR02"],
      priority: "must"
    },
    {
      id: "FN02",
      screen_id: null,
      feature_id: "F2",
      order: 0,
      name: "Nightly Aggregate",
      trigger: "Cron 00:00 UTC.",
      description: "Aggregates usage metrics.",
      normal: ["Scheduler fires.", "System writes aggregates."],
      abnormal: [],
      validations: [],
      business_rule_ids: [],
      priority: "should"
    }
  ],
  nfrs: [
    { id: "N01", category: "interface", statement: "HTTPS only.", kind: "descriptive", priority: "must" },
    { id: "N02", category: "usability", statement: "Onboarding under 15 min.", kind: "descriptive", priority: "should" },
    { id: "N03", category: "reliability", statement: "Uptime.", kind: "quantitative", metric: "availability", threshold: ">= 99.5%", priority: "must" }
  ],
  business_rules: [
    { id: "BR01", tier: "high", statement: "Every statement must be traceable.", source_validation_ids: [] },
    { id: "BR02", tier: "detail", statement: "Password must be hashed.", source_validation_ids: ["FN01-V1"] }
  ],
  common_requirements: [{ id: "CR01", category: "pagination", statement: "Lists paginate at 20." }],
  messages: [{ id: "MSG01", code: "E-AUTH-001", text: "Invalid credentials.", function_ids: ["FN01"] }],
  other_requirements: [{ id: "OR01", kind: "risk", statement: "Provider pricing may change." }],
  glossary: [{ id: "G01", term: "SRS", definition: "Software Requirement Specification." }],
  diagrams: [
    { id: "D01", kind: "context", section: "fixed:1", owner_kind: null, owner_id: null, format: "puml", source: "@startuml\n@enduml", render_status: "ok", source_hash: "h1", rendered_at: "2026-09-01T00:00:00.000Z" },
    { id: "D02", kind: "usecase", section: "fixed:2.2.1", owner_kind: null, owner_id: null, format: "puml", source: "@startuml\n@enduml", render_status: "ok", source_hash: "h2", rendered_at: "2026-09-01T00:00:00.000Z" },
    { id: "D03", kind: "screen_flow", section: "fixed:3.1.1", owner_kind: null, owner_id: null, format: "puml", source: "@startuml\n@enduml", render_status: "ok", source_hash: "h3", rendered_at: "2026-09-01T00:00:00.000Z" },
    { id: "D04", kind: "erd", section: "fixed:3.1.5", owner_kind: null, owner_id: null, format: "puml", source: "@startuml\n@enduml", render_status: "ok", source_hash: "h4", rendered_at: "2026-09-01T00:00:00.000Z" },
    { id: "D05", kind: "screen_layout", section: "function:FN01", owner_kind: "screen", owner_id: "S01", format: "puml", source: "@startuml\n@enduml", render_status: "ok", source_hash: "h5", rendered_at: "2026-09-01T00:00:00.000Z" }
  ]
})

const PNG_BY_ID: Record<string, string> = { D01: "png-d01", D02: "png-d02", D03: "png-d03", D04: "png-d04", D05: "png-d05" }

const ctx = (overrides: Partial<SectionRenderContext> = {}): SectionRenderContext => ({
  number: "0",
  diagramPng: (id) => PNG_BY_ID[id],
  numberOf: (id) => (id === "feature:F1" ? "3.2" : id === "feature:F2" ? "3.3" : undefined),
  ...overrides
})

describe("renderSection - fixed sections", () => {
  it("fixed:1 - vision, goals, release scope, high business rules, external systems, context diagram", () => {
    const section = renderSection(spine(), "fixed:1", ctx({ number: "1" }))
    expect(section).toMatchSnapshot()
    expect(section.heading).toBe("Product Overview")
    expect(section.level).toBe(1)
    expect(section.blocks[0]).toEqual({ type: "paragraph", runs: [{ text: "Turn a raw idea into an SRS." }] })
    expect(section.blocks.some((b) => b.type === "image" && b.png === "png-d01")).toBe(true)
    // BR01 (tier high) rendered here, BR02 (tier detail) must NOT be
    const text = JSON.stringify(section.blocks)
    expect(text).toContain("Every statement must be traceable")
    expect(text).not.toContain("Password must be hashed")
    expect(text).toContain("Payment Gateway")
  })

  it("FLF-509: fixed:1 in KPI cạnh đúng mục tiêu của nó; bản dịch vẫn nối đúng mục tiêu và dịch câu KPI", () => {
    const base = spine()
    const s: Spine = {
      ...base,
      project: {
        ...base.project,
        goal_kpis: [
          { goal: "Ship a baseline-quality SRS in one day", statement: "First SRS in under 8 hours by month 3", source: "ai" },
          { goal: "A goal that was reworded", statement: "Orphan KPI", source: "user" }
        ]
      }
    }
    const text = JSON.stringify(renderSection(s, "fixed:1", ctx({ number: "1" })).blocks)
    expect(text).toContain("Ship a baseline-quality SRS in one day (KPI: First SRS in under 8 hours by month 3)")
    expect(text).not.toContain("Orphan KPI")
    expect(goalLines({ goals: ["G"], goal_kpis: undefined })).toEqual(["G"])

    const units = translationUnits(s)
    expect(units.find((u) => u.key === "project.goal_kpis.statement")?.value).toEqual(["First SRS in under 8 hours by month 3", "Orphan KPI"])
    const vi = renderView(localizeSpine(s, units, new Map(units.map((u) => [u.key, Array.isArray(u.value) ? u.value.map((v) => `vi:${v}`) : `vi:${u.value}`]))))
    expect(JSON.stringify(renderSection(vi, "fixed:1", ctx({ number: "1" })).blocks)).toContain(
      "vi:Ship a baseline-quality SRS in one day (KPI: vi:First SRS in under 8 hours by month 3)"
    )
  })

  it("fixed:2.1 - actors table (mọi actor, mọi kind)", () => {
    const section = renderSection(spine(), "fixed:2.1", ctx({ number: "2.1" }))
    const table = section.blocks[0]
    expect(table).toMatchObject({ type: "table", header: [[{ text: "ID" }], [{ text: "Name" }], [{ text: "Kind" }], [{ text: "Description" }]] })
    expect(table.type === "table" && table.rows).toHaveLength(2)
  })

  it("fixed:2.2.1 - use case diagram image only", () => {
    const section = renderSection(spine(), "fixed:2.2.1", ctx({ number: "2.2.1" }))
    expect(section.blocks).toEqual([{ type: "image", png: "png-d02", caption: "Use Case Diagram" }])
  })

  it("FLF-479 (12a): fixed:5.4 tài liệu tiếng Anh - cột Kind ghi nhãn 'Risk', không ghi 'risk' thô", () => {
    const section = renderSection(spine(), "fixed:5.4", ctx({ number: "5.4" }))
    const table = section.blocks[0]
    expect(table).toMatchObject({ type: "table", header: [[{ text: "Kind" }], [{ text: "Statement" }]] })
    expect(table.type === "table" && table.rows).toEqual([[[{ text: "Risk" }], [{ text: "Provider pricing may change." }]]])
  })

  it("fixed:2.2.1 / fixed:2.1 - hình use case theo feature lấy chú thích từ <title> của SVG; hình phân cấp actor nằm ở §2.1 sau bảng actor", () => {
    const s = spine()
    const base = s.diagrams.find((d) => d.id === "D02")!
    const svg = (title: string) => `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><title>${title}</title></svg>\n`
    s.diagrams = [
      ...s.diagrams.filter((d) => d.id !== "D02"),
      { ...base, id: "D02", format: "svg", source: svg("Use Cases - Account &amp; Access") },
      { ...base, id: "D02-2", format: "svg", source: svg("Use Cases - Billing (2/2)") },
      { ...base, id: "D02-3", format: "svg", section: "fixed:2.1", source: svg("Actor Hierarchy") }
    ]
    const withPng = ctx({ diagramPng: (id) => `png-${id}` })
    expect(renderSection(s, "fixed:2.2.1", withPng).blocks).toEqual([
      { type: "image", png: "png-D02", caption: "Use Case Diagram - Account & Access" },
      { type: "image", png: "png-D02-2", caption: "Use Case Diagram - Billing (2/2)" }
    ])
    const actors = renderSection(s, "fixed:2.1", withPng).blocks
    expect(actors[0].type).toBe("table")
    expect(actors[1]).toEqual({ type: "image", png: "png-D02-3", caption: "Actor Hierarchy" })
    // Không có hình phân cấp ⇒ §2.1 chỉ có bảng
    expect(renderSection(spine(), "fixed:2.1", ctx()).blocks).toHaveLength(1)
  })

  it("fixed:3.1.1 - mỗi hình luồng màn có chú thích lấy từ <title> của SVG và một đoạn chú giải ký pháp", () => {
    const s = spine()
    const base = s.diagrams.find((d) => d.id === "D03")!
    const svg = (title: string) => `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><title>${title}</title></svg>
`
    s.diagrams = [
      ...s.diagrams.filter((d) => d.id !== "D03"),
      { ...base, id: "D03", format: "svg", source: svg("Screens flow (1/2)") },
      { ...base, id: "D03-2", format: "svg", source: svg("Screens flow (2/2)") }
    ]
    const section = renderSection(s, "fixed:3.1.1", ctx({ number: "3.1.1", diagramPng: (id) => `png-${id}` }))
    const note = { type: "paragraph", runs: [{ text: "Rectangles are screens, ovals are pop-ups and a framed box lists the tabs of a screen; arrows show navigation. Blue screens are used by every kind of user." }] }
    expect(section.blocks).toEqual([
      { type: "image", png: "png-D03", caption: "Screens flow (1/2)" },
      note,
      { type: "image", png: "png-D03-2", caption: "Screens flow (2/2)" },
      note
    ])
    const vi = renderSection(s, "fixed:3.1.1", ctx({ number: "3.1.1", language: "vi", diagramPng: (id) => `png-${id}` })).blocks[1]
    expect(vi).toMatchObject({ type: "paragraph", runs: [{ text: expect.stringContaining("hình ô-van là pop-up") }] })
    // Hình không có title giữ chú thích mặc định
    expect(renderSection(spine(), "fixed:3.1.1", ctx()).blocks[0]).toEqual({ type: "image", png: "png-d03", caption: "Screen Flow Diagram" })
  })

  it("fixed:2.2.2 - bảng 6 cột, in tên actor và tên use case", () => {
    const section = renderSection(spine(), "fixed:2.2.2", ctx({ number: "2.2.2" }))
    const table = section.blocks[0]
    expect(table).toMatchObject({ type: "table" })
    expect(table.type === "table" && table.header.flat().map((r) => r.text)).toEqual(["ID", "Use Case", "Actors", "Use Case Description", "Includes", "Extends"])
    expect(table.type === "table" && table.rows[0]).toEqual([[{ text: "UC01" }], [{ text: "Log In" }], [{ text: "Founder" }], [{ text: "Authenticate." }], [{ text: "" }], [{ text: "" }]])
    // Cột quan hệ in TÊN use case, không phải id thô
    expect(table.type === "table" && table.rows[1][4]).toEqual([{ text: "Log In" }])
    expect(table.type === "table" && table.rows[1][5]).toEqual([{ text: "" }])
  })

  it("fixed:3.1.2 - bảng Feature | Screen dùng số hiệu feature tính lúc assemble (numberOf)", () => {
    const section = renderSection(spine(), "fixed:3.1.2", ctx({ number: "3.1.2" }))
    const table = section.blocks[0]
    expect(table.type === "table" && table.rows[0][0]).toEqual([{ text: "3.2 Authentication" }])
    expect(table.type === "table" && table.rows[1][0]).toEqual([{ text: "3.3 Dashboard" }])
  })

  it("fixed:3.1.3 - ma trận màn × vai trò (T15 review T9: cột = role, hàng = screen, ô = action gộp)", () => {
    const section = renderSection(spine(), "fixed:3.1.3", ctx({ number: "3.1.3" }))
    expect(section.blocks).toEqual([
      {
        type: "table",
        header: [[{ text: "Screen" }], [{ text: "Registered User" }]],
        rows: [
          [[{ text: "Login" }], [{ text: "view" }]],
          [[{ text: "Dashboard" }], [{ text: "-" }]]
        ],
        row_entity_paths: ["screens[id=S01]", "screens[id=S02]"]
      }
    ])
  })

  it("fixed:3.1.3 - có vai trò mà chưa phân quyền ⇒ bảng vai trò (kèm tác nhân), không để mục trống; chưa có gì ⇒ không khối", () => {
    const base = spine()
    const rolesOnly = { ...base, permissions: [] }
    const section = renderSection(rolesOnly, "fixed:3.1.3", ctx({ number: "3.1.3" }))
    const table = section.blocks[0]
    expect(table.type === "table" && table.header).toEqual([[{ text: "Role" }], [{ text: "Actor" }]])
    expect(table.type === "table" && table.rows).toHaveLength(base.roles.length)
    expect(renderSection({ ...base, permissions: [], roles: [] }, "fixed:3.1.3", ctx({ number: "3.1.3" })).blocks).toEqual([])
  })

  it("fixed:3.1.4 - chỉ function non-screen", () => {
    const section = renderSection(spine(), "fixed:3.1.4", ctx({ number: "3.1.4" }))
    const table = section.blocks[0]
    expect(table.type === "table" && table.rows).toHaveLength(1)
    expect(table.type === "table" && table.rows[0][0]).toEqual([{ text: "Nightly Aggregate" }])
  })

  it("Spine nhập trước đây còn trigger \"N/A; …\" ⇒ bảng 3.1.4 và mục chức năng in không có \"N/A; \"", () => {
    const s = spine()
    s.functions.find((f) => f.id === "FN02")!.trigger = "N/A; Every night."
    const listed = { nonScreenFunctionIds: new Set(["FN02"]), nonScreenHeader: ["Name", "Trigger", "Description"] }
    const printed = [
      renderSection(s, "fixed:3.1.4", ctx({ number: "3.1.4" })),
      renderSection(s, "fixed:3.1.4", ctx({ number: "3.1.4", ...listed })),
      renderSection(s, "function:FN02", ctx({ number: "3.3.1" })),
      renderSection(s, "function:FN02", ctx({ number: "3.3.1", functionLayout: "fpt" }))
    ].map((section) => JSON.stringify(section.blocks))
    for (const text of printed) {
      expect(text).toContain('"Every night."')
      expect(text).not.toContain("N/A; ")
    }
  })

  it("FLF-411: chức năng khung của mẫu (<<Function Name 1>>) không in ở bảng 3.1.4", () => {
    const s = spine()
    const slot = { ...s.functions.find((f) => f.screen_id === null)!, id: "FR-3.2.1", name: "<<Function Name 1>>" }
    const section = renderSection({ ...s, functions: [...s.functions, slot] }, "fixed:3.1.4", ctx({ number: "3.1.4" }))
    const table = section.blocks[0]
    expect(table.type === "table" && table.rows.map((r) => r[0][0])).toEqual([{ text: "Nightly Aggregate" }])
  })

  it("fixed:3.1.5 - erd image + bảng entity", () => {
    const section = renderSection(spine(), "fixed:3.1.5", ctx({ number: "3.1.5" }))
    expect(section.blocks[0]).toEqual({ type: "image", png: "png-d04", caption: "Entity Relationship Diagram" })
    expect(section.blocks[1]).toMatchObject({ type: "table" })
  })

  it("fixed:3.1.5 - state machine của entity có vòng đời đứng sau bảng entity: hình + chú thích từ <title> + đoạn mô tả (EN / VI)", () => {
    const base = spine()
    const svg = (entity: string) => `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><title>State Machine Diagram - ${entity}</title></svg>`
    const first = base.entities[0]
    first.states = [
      { id: "ST1", name: "Pending", initial: true },
      { id: "ST2", name: "Approved" },
      { id: "ST3", name: "Closed", final: true }
    ]
    first.transitions = [
      { from: "ST1", to: "ST2", event: "approve" },
      { from: "ST2", to: "ST3", event: "close" },
      { from: "ST2", to: "ST2", event: "touch" }
    ]
    const withMachine: Spine = {
      ...base,
      diagrams: [
        ...base.diagrams,
        { id: "D20", kind: "state_machine", section: "fixed:3.1.5", owner_kind: "entity", owner_id: first.id, format: "svg", source: svg(first.name), render_status: "ok", source_hash: "h20", rendered_at: "2026-09-01T00:00:00.000Z" },
        { id: "D21", kind: "state_machine", section: "fixed:3.1.5", owner_kind: "entity", owner_id: base.entities[1].id, format: "svg", source: svg("Broken"), render_status: "error", source_hash: "h21", rendered_at: "2026-09-01T00:00:00.000Z" }
      ]
    }
    const png = (id: string) => `png-${id}`
    const blocks = renderSection(withMachine, "fixed:3.1.5", ctx({ number: "3.1.5", diagramPng: png })).blocks
    expect(blocks[0]).toMatchObject({ type: "image", caption: "Entity Relationship Diagram" })
    expect(blocks[1]).toMatchObject({ type: "table" })
    expect(blocks[2]).toEqual({ type: "image", png: "png-D20", caption: `State Machine Diagram - ${first.name}` })
    expect(blocks[3]).toMatchObject({ type: "paragraph" })
    expect(JSON.stringify(blocks[3])).toContain(`starts in \\"Pending\\" and ends in \\"Closed\\"; it has 3 states and 3 transitions`)
    // hình lỗi giữ chỗ bằng marker `diagram-error:<id>`, chú thích nói chưa vẽ được
    expect(blocks[4]).toEqual({ type: "image", png: "diagram-error:D21", caption: "State Machine Diagram - Broken - diagram could not be drawn yet" })
    expect(blocks).toHaveLength(6)
    const vi = renderSection(withMachine, "fixed:3.1.5", ctx({ number: "3.1.5", language: "vi", diagramPng: png })).blocks
    expect(JSON.stringify(vi[3])).toContain("bắt đầu ở trạng thái")
  })

  it("function:<id> - sơ đồ tuần tự của function đứng cuối mục: hình + chú thích theo ngôn ngữ + đoạn mô tả; hình lỗi giữ chỗ", () => {
    const base = spine()
    base.actors.push({ id: "A77", name: "Reviewer", kind: "human" } as Spine["actors"][number])
    const fn = base.functions.find((f) => f.id === "FN01")!
    fn.interactions = [
      { from: "A77", to: "system", message: "Submit review", kind: "request", flow: "normal" },
      { from: "system", to: "A77", message: "Show error", kind: "response", flow: "abnormal", guard: "review is empty" },
      { from: "system", to: "A77", message: "Show saved", kind: "response", flow: "normal" }
    ]
    const entry = (id: string, owner: string, status: "ok" | "error") =>
      ({ id, kind: "sequence", section: `function:${owner}`, owner_kind: "function", owner_id: owner, format: "puml", source: "@startuml\n@enduml", render_status: status, source_hash: "h", rendered_at: "2026-09-01T00:00:00.000Z" }) as Spine["diagrams"][number]
    const withDiagram: Spine = { ...base, diagrams: [...base.diagrams, entry("D30", "FN01", "ok"), entry("D31", "FN02", "error")] }
    const png = (id: string) => `png-${id}`
    for (const layout of [undefined, "fpt" as const]) {
      const blocks = renderSection(withDiagram, "function:FN01", ctx({ number: "3.2.1", functionLayout: layout, diagramPng: png })).blocks
      const at = blocks.findIndex((b) => b.type === "image" && b.png === "png-D30")
      expect(blocks[at]).toEqual({ type: "image", png: "png-D30", caption: `System Sequence Diagram - ${fn.name}` })
      expect(JSON.stringify(blocks[at + 1])).toContain("The diagram shows 3 messages between Reviewer and the system")
      expect(JSON.stringify(blocks[at + 1])).toContain("1 messages of the error branches")
      expect(at + 2).toBe(blocks.length)
    }
    const vi = renderSection(withDiagram, "function:FN01", ctx({ number: "3.2.1", language: "vi", diagramPng: png })).blocks
    expect(vi.some((b) => b.type === "image" && b.caption === `Sơ đồ tuần tự hệ thống - ${fn.name}`)).toBe(true)
    expect(JSON.stringify(vi[vi.length - 1])).toContain("Sơ đồ mô tả 3 message giữa Reviewer và hệ thống")
    const failed = renderSection(withDiagram, "function:FN02", ctx({ number: "3.3.1", diagramPng: png })).blocks.filter((b) => b.type === "image")
    expect(failed).toEqual([{ type: "image", png: "diagram-error:D31", caption: expect.stringMatching(/ - diagram could not be drawn yet$/) }])
  })

  it("FLF-418 function:<id> - sơ đồ đã vẽ mức thành phần: chú thích \"Sequence Diagram\" + mô tả màn / bộ điều khiển / entity", () => {
    const base = spine()
    base.actors.push({ id: "A77", name: "Reviewer", kind: "human" } as Spine["actors"][number])
    const fn = base.functions.find((f) => f.id === "FN01")!
    fn.component_interactions = [
      { from: "A77", to: "control", message: "Submit review", kind: "request", flow: "normal" },
      { from: "control", to: "A77", message: "Show error", kind: "response", flow: "abnormal", guard: "review is empty" }
    ]
    const source = ["@startuml", 'actor ":Reviewer" as A77', 'control ":ReviewController" as SD_CONTROL', "@enduml"].join("\n")
    const entry = { id: "D30", kind: "sequence", section: "function:FN01", owner_kind: "function", owner_id: "FN01", format: "puml", source, render_status: "ok", source_hash: "h", rendered_at: "2026-09-01T00:00:00.000Z" } as Spine["diagrams"][number]
    const withDiagram: Spine = { ...base, diagrams: [...base.diagrams, entry] }
    const png = (id: string) => `png-${id}`
    const blocks = renderSection(withDiagram, "function:FN01", ctx({ number: "3.2.1", diagramPng: png })).blocks
    const at = blocks.findIndex((b) => b.type === "image" && b.png === "png-D30")
    expect(blocks[at]).toEqual({ type: "image", png: "png-D30", caption: `Sequence Diagram - ${fn.name}` })
    expect(JSON.stringify(blocks[at + 1])).toContain("The diagram shows 2 messages between Reviewer, the controller")
    const vi = renderSection(withDiagram, "function:FN01", ctx({ number: "3.2.1", language: "vi", diagramPng: png })).blocks
    expect(vi.some((b) => b.type === "image" && b.caption === `Sơ đồ tuần tự - ${fn.name}`)).toBe(true)
    expect(JSON.stringify(vi[vi.length - 1])).toContain("bộ điều khiển")
  })

  it("feature:<id> - class diagram của feature đứng đầu mục (cả mẫu FPT), chú thích lấy từ <title>", () => {
    const base = spine()
    const svg = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><title>Class Diagram - Authentication</title></svg>'
    const withClass: Spine = {
      ...base,
      diagrams: [
        ...base.diagrams,
        { id: "D06", kind: "class", section: "feature:F1", owner_kind: "feature", owner_id: "F1", format: "svg", source: svg, render_status: "ok", source_hash: "h6", rendered_at: "2026-09-01T00:00:00.000Z" },
        { id: "D07", kind: "class", section: "feature:F2", owner_kind: "feature", owner_id: "F2", format: "svg", source: svg, render_status: "error", source_hash: "h7", rendered_at: "2026-09-01T00:00:00.000Z" }
      ]
    }
    const png = (id: string) => `png-${id}`
    const fpt = renderSection(withClass, "feature:F1", ctx({ number: "3.2", functionLayout: "fpt", diagramPng: png }))
    expect(fpt.blocks).toEqual([{ type: "image", png: "png-D06", caption: "Class Diagram - Authentication" }])
    const mode1 = renderSection(withClass, "feature:F1", ctx({ number: "3.2", diagramPng: png }))
    expect(mode1.blocks[0]).toMatchObject({ type: "image", png: "png-D06" })
    expect(mode1.blocks.length).toBeGreaterThan(1)
    // hình lỗi giữ chỗ (không tải PNG cũ theo id); feature khác không lấy hình của feature này
    expect(renderSection(withClass, "feature:F2", ctx({ number: "3.3", functionLayout: "fpt", diagramPng: png })).blocks).toEqual([
      { type: "image", png: "diagram-error:D07", caption: "Class Diagram - Authentication - diagram could not be drawn yet" }
    ])
    expect(renderSection(withClass, "feature:F2", ctx({ number: "3.3", functionLayout: "fpt", language: "vi", diagramPng: png })).blocks).toEqual([
      { type: "image", png: "diagram-error:D07", caption: "Sơ đồ lớp - Authentication - sơ đồ chưa vẽ được" }
    ])
    const vi = renderSection(withClass, "feature:F1", ctx({ number: "3.2", functionLayout: "fpt", language: "vi", diagramPng: png }))
    expect(vi.blocks[0]).toMatchObject({ caption: "Sơ đồ lớp - Authentication" })
  })

  it("fixed:4.2.2 - bảng nfr có metric/threshold", () => {
    const section = renderSection(spine(), "fixed:4.2.2", ctx({ number: "4.2.2" }))
    expect(section.blocks).toEqual([
      {
        type: "table",
        header: [[{ text: "Statement" }], [{ text: "Metric" }], [{ text: "Threshold" }], [{ text: "Priority" }]],
        rows: [[[{ text: "Uptime." }], [{ text: "availability" }], [{ text: ">= 99.5%" }], [{ text: "must" }]]],
        row_entity_paths: ["nfrs[id=N03]"]
      }
    ])
  })

  it("fixed:5.1 - chỉ business_rules tier=detail", () => {
    const section = renderSection(spine(), "fixed:5.1", ctx({ number: "5.1" }))
    expect(section.blocks).toEqual([{ type: "bullet_list", items: [[{ text: "Password must be hashed." }]], item_entity_paths: ["business_rules[id=BR02]"] }])
  })

  it("fixed:5.5 - glossary luôn render (derived)", () => {
    const section = renderSection(spine(), "fixed:5.5", ctx({ number: "5.5", status: "derived" }))
    expect(section.status).toBe("derived")
    expect(section.blocks[0]).toMatchObject({ type: "table" })
  })

  it("section rỗng trả blocks: [] (partial ở assemble.service dựa vào đây)", () => {
    const empty = renderSection(emptySpine(), "fixed:5.4", ctx({ number: "5.4" }))
    expect(empty.blocks).toEqual([])
  })
})

describe("renderSection - feature/function", () => {
  it("feature:<id> - liệt kê screens của feature, heading = tên feature", () => {
    const section = renderSection(spine(), "feature:F1", ctx({ number: "3.2" }))
    expect(section.heading).toBe("Authentication")
    expect(section.level).toBe(2)
    expect(section.blocks).toEqual([{ type: "paragraph", runs: [{ text: "Screens: Login" }] }])
  })

  it("FLF-480: mẫu cố định (mode 1) ⇒ feature không thêm dòng \"Screens: …\"", () => {
    const section = renderSection(spine(), "feature:F1", ctx({ number: "3.2", fixedTemplate: true }))
    expect(section.blocks).toEqual([])
  })

  it("function:<id> - trigger/description/normal/abnormal/validations/business rules + ảnh screen_layout khi là primary_function_id", () => {
    const section = renderSection(spine(), "function:FN01", ctx({ number: "3.2.1" }))
    expect(section.heading).toBe("Submit Credentials")
    expect(section.level).toBe(3)
    const text = JSON.stringify(section.blocks)
    expect(text).toContain("User clicks Log in.")
    expect(text).toContain("Wrong password")
    expect(text).toContain("Password must not be empty")
    expect(text).toContain("Password must be hashed.") // business rule BR02 referenced by FN01
    expect(section.blocks.some((b) => b.type === "image" && b.png === "png-d05")).toBe(true)
  })

  it("function:<id> không bật functionLayout (mode 1 import) ⇒ giữ khung cũ Trigger · Description · Normal Flow", () => {
    const blocks = renderSection(spine(), "function:FN01", ctx({ number: "3.2.1" })).blocks
    expect(blocks[0]).toEqual({ type: "paragraph", runs: [{ text: "Trigger: ", bold: true }, { text: "User clicks Log in." }] })
    expect(blocks).toContainEqual({ type: "heading", level: 4, text: "Normal Flow" })
    expect(JSON.stringify(blocks)).not.toContain("Function trigger")
  })

  it("function:<id> - mẫu FPT: 4 nhóm heading 4, mục con là danh sách gạch đầu dòng, mục trống ghi N/A", () => {
    const item = (label: string, text?: string) => (text === undefined ? [{ text: `${label}: `, bold: true }] : [{ text: `${label}: `, bold: true }, { text }])
    const bullets = (...items: ReturnType<typeof item>[]) => ({ type: "bullet_list", items })
    const h = (text: string) => ({ type: "heading", level: 4, text })
    const onScreen = renderSection(spine(), "function:FN01", ctx({ number: "3.2.1", functionLayout: "fpt" })).blocks
    expect(onScreen).toEqual([
      h("Function trigger"),
      bullets(item("Navigation path", "Login"), item("Timing frequency", "User clicks Log in.")),
      h("Function description"),
      bullets(
        item("Actors / Roles", "Founder"),
        item("Purpose", "Authenticates the user."),
        // Hình D05 không phải wireframe salt ⇒ Interface dùng mô tả màn
        item("Interface", "Login screen: Entry screen."),
        item("Data processing", "System verifies.")
      ),
      h("Screen layout"),
      { type: "image", png: "png-d05", caption: "Login screen layout" },
      h("Function details"),
      bullets(
        item("Data", "User"),
        item("Validation", "Password must not be empty."),
        item("Business rules", "Password must be hashed."),
        item("Normal case")
      ),
      { type: "numbered_list", items: [[{ text: "Enter credentials." }], [{ text: "System verifies." }]] },
      bullets(item("Abnormal case", "Wrong password: show an error."))
    ])

    // Function không thuộc màn, không use case: đủ khung, mục không có dữ liệu ghi N/A
    const nonScreen = renderSection(spine(), "function:FN02", ctx({ number: "3.3.1", functionLayout: "fpt" })).blocks
    const items = nonScreen.flatMap((b) => (b.type === "bullet_list" ? b.items : []))
    const value = (label: string) => items.find((i) => i[0].text === `${label}: `)?.[1]?.text
    expect([value("Navigation path"), value("Actors / Roles"), value("Interface"), value("Validation"), value("Abnormal case")]).toEqual(["N/A", "N/A", "N/A", "N/A", "N/A"])
    expect(nonScreen[nonScreen.findIndex((b) => b.type === "heading" && b.text === "Screen layout") + 1]).toEqual({ type: "paragraph", runs: [{ text: "N/A" }] })
  })

  it("feature:<id> - mẫu FPT chỉ có tiêu đề, không nội dung; mode 1 giữ dòng liệt kê màn", () => {
    expect(renderSection(spine(), "feature:F1", ctx({ number: "3.2", functionLayout: "fpt" })).blocks).toEqual([])
    expect(renderSection(spine(), "feature:F1", ctx({ number: "3.2" })).blocks).not.toEqual([])
  })

  it("function:<id> - mẫu FPT: Navigation path theo Screens Flow, Actors chỉ actor người, Interface đọc từ wireframe", () => {
    const s = spine()
    s.actors.push({ id: "A02", name: "Buyer", kind: "human", description: "" })
    s.roles.push({ id: "R2", name: "Buyer role", actor_id: "A02" }, { id: "R3", name: "Gateway role", actor_id: "A05" })
    s.permissions.push({ id: "P2", screen_id: "S03", role_id: "R2", action: "view" }, { id: "P3", screen_id: "S03", role_id: "R3", action: "view" })
    s.screens.push({ id: "S03", feature_id: "F2", name: "Settings", description: "", flow_to: [], is_popup: true, tabs: [], primary_function_id: "FN03", queue_order: 3, detail_status: "signed_off" })
    s.screens[1].flow_to = [{ to: "S03" }]
    s.diagrams.push({
      id: "D06",
      kind: "screen_layout",
      section: "function:FN03",
      owner_kind: "screen",
      owner_id: "S03",
      format: "puml", source: ["@startsalt", "{^\"Settings\"", "  Project name", "  \"Sunrise Villa        \"", "  [ ] Archived", "  { [ Cancel ] | [   Save   ] }", "}", "@endsalt", ""].join("\n"),
      render_status: "ok",
      source_hash: "h6",
      rendered_at: "2026-09-01T00:00:00.000Z"
    })
    s.functions.push({
      id: "FN03",
      screen_id: "S03",
      feature_id: "F2",
      order: 0,
      name: "Rename Project",
      trigger: "User clicks Save.",
      description: "Renames a project.",
      normal: ["User types a name.", "The system stores the new name."],
      abnormal: [],
      validations: [{ id: "FN03-V1", kind: "business", statement: "Password must be hashed." }],
      business_rule_ids: ["BR02"],
      priority: null
    })
    const items = renderSection(s, "function:FN03", ctx({ number: "3.3.2", functionLayout: "fpt" })).blocks.flatMap((b) => (b.type === "bullet_list" ? b.items : []))
    const value = (label: string) => items.find((i) => i[0].text === `${label}: `)?.[1]?.text
    expect(value("Navigation path")).toBe("Login > Dashboard > Settings")
    // Không use case nào chứa FN03 ⇒ actor người của vai trò có quyền trên màn; actor system (Payment Gateway) bị bỏ
    expect(value("Actors / Roles")).toBe("Buyer")
    expect(value("Interface")).toBe("Settings pop-up: Project name input, Archived checkbox, Cancel button, Save button.")
    expect(value("Data processing")).toBe("The system stores the new name.")
    // Validation business + rule đã liên kết trùng nội dung ⇒ một dòng
    expect(value("Business rules")).toBe("Password must be hashed.")
  })

  it("function:<id> không phải primary_function_id của màn - không nhúng ảnh screen_layout", () => {
    const withSecondFn: Spine = { ...spine(), functions: [...spine().functions, { id: "FN03", screen_id: "S01", feature_id: "F1", order: 1, name: "Toggle", trigger: "t", description: "d", normal: [], abnormal: [], validations: [], business_rule_ids: [], priority: null }] }
    const section = renderSection(withSecondFn, "function:FN03", ctx({ number: "3.2.2" }))
    expect(section.blocks.some((b) => b.type === "image")).toBe(false)
  })
})

describe("sectionHeadingOf", () => {
  it("trả tiêu đề fixed/feature/function", () => {
    expect(sectionHeadingOf(spine(), "fixed:5.1")).toBe("Business Rules")
    expect(sectionHeadingOf(spine(), "feature:F1")).toBe("Authentication")
    expect(sectionHeadingOf(spine(), "function:FN01")).toBe("Submit Credentials")
  })
})

describe("buildRecordOfChanges", () => {
  const change = (over: Partial<Parameters<typeof buildRecordOfChanges>[0][number]>) => ({
    txn: "t1",
    op: "set",
    reason: null,
    at: "2026-09-01T09:00:00.000Z",
    by: "u1",
    step_id: "S-2.1",
    path: "actors[id=A01].name",
    ...over
  })

  it("gộp theo txn, suy change_type từ tập op, gộp reason không trùng; chưa baseline ⇒ Version '-'", () => {
    const rows = buildRecordOfChanges([
      change({ txn: "t1", op: "add", reason: "seed actor" }),
      change({ txn: "t1", op: "add", reason: "seed actor" }),
      change({ txn: "t2", op: "set", reason: "typo fix", at: "2026-09-02T09:00:00.000Z", by: "u2" })
    ])
    expect(rows).toEqual([
      { date: "2026-09-01", version: "-", change_type: "A", in_charge: "u1", description: "Create Product Overview" },
      { date: "2026-09-02", version: "-", change_type: "M", in_charge: "u2", description: "Update Product Overview" }
    ])
  })

  it("lô liền nhau cùng ngày + cùng giai đoạn ⇒ một dòng: gộp người sửa, change_type; không in reason của op", () => {
    const rows = buildRecordOfChanges(
      Array.from({ length: 6 }, (_, i) => change({ txn: `t${i}`, op: i === 0 ? "add" : "set", by: i < 3 ? "u1" : "u2", reason: `sửa ${i}` }))
    )
    expect(rows).toEqual([
      {
        date: "2026-09-01",
        version: "-",
        change_type: "M",
        in_charge: "u1, u2",
        description: "Create Product Overview"
      }
    ])
  })

  it("cùng ngày nhưng khác giai đoạn ⇒ tách dòng; vòng S-5 theo màn vẫn chung một giai đoạn", () => {
    const rows = buildRecordOfChanges([
      change({ txn: "t1", step_id: "S-3.1", reason: "thêm actor" }),
      change({ txn: "t2", step_id: "S-3.2", reason: "thêm use case" }),
      change({ txn: "t3", step_id: "S-5.1@S1", reason: "màn đăng nhập" }),
      change({ txn: "t4", step_id: "S-5.2@S2", reason: "màn danh sách" })
    ])
    expect(rows.map((r) => [r.version, r.description])).toEqual([
      ["-", "Create User Requirements"],
      ["-", "Create Feature & Function Details"]
    ])
  })

  it("lô không gắn step (xác nhận giả định ở cổng) nhập vào dòng giai đoạn liền trước, không cắt nhóm", () => {
    const rows = buildRecordOfChanges([
      change({ txn: "t1", step_id: "B-1.1", reason: "vision" }),
      change({ txn: "t2", step_id: null, reason: "User xác nhận giả định ở cổng chốt" }),
      change({ txn: "t3", step_id: "B-1.2", reason: "persona" })
    ])
    expect(rows.map((r) => r.description)).toEqual(["Create Product Brief"])
  })

  it("FLF-466 / FLF-484 chế độ 2: dòng soạn trước baseline '-' lúc soạn, thành '1.0' khi ký baseline; có dòng 'Baseline 1.0'; sửa sau đó chưa phát hành '-'", () => {
    const draft = [
      change({ txn: "t1", reason: "sửa trước ký" }),
      change({ txn: "t1b", step_id: "S-3.1", reason: "thêm actor", at: "2026-09-02T09:00:00.000Z" })
    ]
    expect(buildRecordOfChanges(draft).map((r) => r.version)).toEqual(["-", "-"])
    const rows = buildRecordOfChanges([
      ...draft,
      change({ txn: "t2", op: "add", path: "baselines[]", step_id: "S-9.5", reason: "Ký baseline v1.0", at: "2026-09-03T09:00:00.000Z" }),
      change({ txn: "t3", step_id: null, reason: "sửa sau ký", at: "2026-09-04T09:00:00.000Z" }),
      change({ txn: "t4", step_id: null, reason: "sửa ngày sau", at: "2026-09-05T09:00:00.000Z" })
    ])
    expect(rows.map((r) => [r.date, r.version, r.description])).toEqual([
      ["2026-09-01", "1.0", "Create Product Overview"],
      ["2026-09-02", "1.0", "Create User Requirements"],
      ["2026-09-03", "1.0", "Baseline 1.0"],
      ["2026-09-04", "-", "sửa sau ký"],
      ["2026-09-05", "-", "sửa ngày sau"]
    ])
  })

  it("FLF-466: mọi CR trong một gói cùng Version của lần phát hành chứa chúng (2.0), CR chưa phát hành '-'; không in số phụ 1.1 / 1.2", () => {
    const rows = buildRecordOfChanges(
      [
        change({ txn: "t1", op: "add", path: "baselines[]", step_id: "S-9.5", reason: "Ký baseline v1.0" }),
        change({ txn: "t2", step_id: null, by: "CR-001", reason: "CR-001: Thêm use case gửi cảnh báo", path: "use_cases[id=UC-01].name" }),
        change({ txn: "t3", step_id: null, by: "CR-002", reason: "CR-002: Sửa tên màn", path: "screens[id=S1].name", at: "2026-09-02T09:00:00.000Z" }),
        change({ txn: "t4", op: "add", path: "baselines[]", step_id: null, reason: "Baseline 2.0", at: "2026-09-03T09:00:00.000Z" }),
        change({ txn: "t5", step_id: null, by: "CR-003", reason: "CR-003: Bổ sung NFR", path: "nfrs[id=NFR-01].threshold", at: "2026-09-04T09:00:00.000Z" })
      ],
      undefined,
      "vi"
    )
    expect(rows.map((r) => [r.version, r.change_type, r.description])).toEqual([
      ["1.0", "A", "Baseline 1.0"],
      ["2.0", "M", "CR-001: Cập nhật use case UC-01"],
      ["2.0", "M", "CR-002: Cập nhật màn hình"],
      ["2.0", "A", "Baseline 2.0"],
      ["-", "M", "CR-003: Cập nhật yêu cầu phi chức năng NFR-01"]
    ])
  })

  it("FLF-466: bản gốc 0.1 không sinh dòng - mọi lô `by = import` (nạp file, ký Baseline 0.1, đọc lại ảnh sơ đồ) bị bỏ; CR sau đó '-'", () => {
    const rows = buildRecordOfChanges(
      [
        change({ txn: "t1", step_id: null, by: "import", reason: "Import SRS FAP_SRS_v1.0_fixed.docx" }),
        change({ txn: "t2", step_id: null, by: "import", reason: "Import: kế hoạch step theo template" }),
        change({ txn: "t2b", step_id: null, by: "import", reason: "render" }),
        change({ txn: "t3", op: "add", path: "baselines[]", step_id: null, by: "import", reason: "Baseline 0.1" }),
        change({ txn: "t4", step_id: null, by: "import", reason: "Import: đọc lại ảnh sơ đồ IMG1" }),
        change({ txn: "t5", step_id: null, by: "CR-001", path: "use_cases[id=UC-01].name", reason: "CR-001: Khoá tài khoản sau 3 lần đăng nhập sai liên tiếp." })
      ],
      undefined,
      "vi"
    )
    expect(rows.map((r) => [r.version, r.description])).toEqual([["-", "CR-001: Cập nhật use case UC-01"]])
  })

  it("FLF-484: lô vẽ lại sơ đồ (reason render) sau CR không thành dòng riêng", () => {
    const rows = buildRecordOfChanges([
      change({ txn: "t1", step_id: null, by: "CR-001", path: "project.vision", reason: "CR-001: Sửa mô tả" }),
      change({ txn: "t2", step_id: null, by: "CR-001", path: "diagrams[id=D01]", reason: "render" })
    ])
    expect(rows.map((r) => r.description)).toEqual(["CR-001: Update product vision"])
  })

  it("FLF-484: ngày ghi theo giờ Việt Nam (18:30 UTC ngày 24 = 01:30 ngày 25)", () => {
    const rows = buildRecordOfChanges([change({ txn: "t1", step_id: null, by: "CR-001", path: "project.vision", reason: "x", at: "2026-11-24T18:30:00.000Z" })])
    expect(rows[0].date).toBe("2026-11-25")
  })

  it("FLF-484 lát D: CR vừa thêm, vừa xoá, vừa sửa ⇒ ba dòng A / M / D cùng mã CR, cùng Version, mô tả từng nhóm", () => {
    const spine = { use_cases: [{ id: "UC-09", name: "Remind" }], screens: [{ id: "S01", name: "Home" }] } as unknown as Spine
    const cr = (over: Partial<Parameters<typeof buildRecordOfChanges>[0][number]>) =>
      change({ txn: "t1", step_id: null, by: "CR-004", reason: "CR-004: Đổi nhiều thứ", ...over })
    const rows = buildRecordOfChanges(
      [
        cr({ op: "remove", path: "messages[id=MSG-63]" }),
        cr({ op: "set", path: "screens[id=S01].name" }),
        cr({ op: "add", path: "use_cases[id=UC-09]" }),
        change({ txn: "r", op: "add", path: "baselines[]", step_id: null, reason: "Baseline 1.0" })
      ],
      undefined,
      "en",
      spine
    )
    expect(rows.map((r) => [r.change_type, r.version, r.description])).toEqual([
      ["A", "1.0", 'CR-004: Add use case "Remind"'],
      ["M", "1.0", 'CR-004: Update screen "Home"'],
      ["D", "1.0", "CR-004: Delete message MSG-63"],
      ["A", "1.0", "Baseline 1.0"]
    ])
  })

  it("FLF-466 / FLF-411 (U2-6): mô tả dòng CR dựng từ thay đổi theo ngôn ngữ tài liệu, không chép tiêu đề / câu chat; In charge do resolver trả", () => {
    const spine = { use_cases: [{ id: "UC-05", name: "Checkout" }] } as unknown as Spine
    const rows = buildRecordOfChanges(
      [
        change({ txn: "t2", step_id: null, by: "CR-001", path: "project.system_name", reason: "CR-001: Đổi tên hệ thống thành TechMart Store nhé" }),
        change({ txn: "t2", step_id: null, by: "CR-001", op: "add", path: "use_cases[id=UC-05]", reason: "CR-001: Đổi tên hệ thống thành TechMart Store nhé" }),
        change({ txn: "t3", step_id: null, by: "CR-002", path: "nfrs[id=NFR-01].threshold", reason: "CR-002: Faster response time", at: "2026-09-02T09:00:00.000Z" })
      ],
      (by) => (by === "CR-001" ? "Tuan Anh" : by),
      "en",
      spine
    )
    // FLF-484: tiêu đề CR không còn được chép; mô tả luôn dựng từ thay đổi, tách theo A / M / D
    expect(rows.map((r) => [r.version, r.change_type, r.in_charge, r.description])).toEqual([
      ["-", "A", "Tuan Anh", 'CR-001: Add use case "Checkout"'],
      ["-", "M", "Tuan Anh", "CR-001: Update system name"],
      ["-", "M", "CR-002", "CR-002: Update non-functional requirement NFR-01"]
    ])
  })

  describe("FLF-466: dòng CR theo BF §3.2", () => {
    const cr = (id: string, over: Partial<Parameters<typeof buildRecordOfChanges>[0][number]> = {}) =>
      change({ txn: id, step_id: null, by: id, reason: `${id}: x`, path: "use_cases[id=UC-01].name", ...over })
    const actors: Record<string, string> = { "CR-012": "lan", "CR-013": "lan", "CR-014": "lan", "CR-015": "minh", "CR-016": "lan" }
    const options = { actorOf: (by: string) => actors[by] ?? by }

    it("CR liền nhau, cùng ngày, cùng người, cùng loại ⇒ một dòng 'CR-012, CR-013: ...'", () => {
      const rows = buildRecordOfChanges([cr("CR-012", { at: "2026-09-01T02:00:00.000Z" }), cr("CR-013", { at: "2026-09-01T02:30:00.000Z" })], undefined, "en", undefined, options)
      expect(rows).toHaveLength(1)
      expect(rows[0]).toMatchObject({ change_type: "M", description: "CR-012, CR-013: Update use case UC-01", date: "2026-09-01" })
    })

    it("Lan 9:00, Minh 10:00, Lan 11:00 ⇒ ba dòng theo đúng giờ (người khác chen giữa thì tách)", () => {
      const rows = buildRecordOfChanges(
        [cr("CR-012", { at: "2026-09-01T02:00:00.000Z" }), cr("CR-015", { at: "2026-09-01T03:00:00.000Z" }), cr("CR-016", { at: "2026-09-01T04:00:00.000Z" })],
        undefined,
        "en",
        undefined,
        options
      )
      expect(rows.map((r) => r.description.split(":")[0])).toEqual(["CR-012", "CR-015", "CR-016"])
    })

    it("CR cùng người nhưng khác ngày theo giờ Việt Nam ⇒ tách dòng; 23:30 UTC thuộc ngày VN hôm sau", () => {
      const rows = buildRecordOfChanges([cr("CR-012", { at: "2026-09-01T16:59:00.000Z" }), cr("CR-013", { at: "2026-09-01T17:30:00.000Z" })], undefined, "en", undefined, options)
      expect(rows.map((r) => [r.date, r.description.split(":")[0]])).toEqual([
        ["2026-09-01", "CR-012"],
        ["2026-09-02", "CR-013"]
      ])
    })

    it("một CR vừa thêm, vừa sửa, vừa xoá ⇒ ba dòng theo thứ tự A, M, D", () => {
      const rows = buildRecordOfChanges(
        [
          cr("CR-012", { txn: "t1", op: "remove", path: "screens[id=S1]" }),
          cr("CR-012", { txn: "t1", op: "set", path: "project.system_name" }),
          cr("CR-012", { txn: "t1", op: "add", path: "actors[id=A9]" })
        ],
        undefined,
        "en",
        undefined,
        options
      )
      expect(rows.map((r) => [r.change_type, r.description])).toEqual([
        ["A", "CR-012: Add actor"],
        ["M", "CR-012: Update system name"],
        ["D", "CR-012: Delete screen"]
      ])
    })

    it("mỗi loại gộp riêng: CR-012 chỉ sửa, CR-013 thêm + sửa ⇒ A: CR-013; M: CR-012, CR-013", () => {
      const rows = buildRecordOfChanges(
        [
          cr("CR-012", { path: "project.system_name", at: "2026-09-01T02:00:00.000Z" }),
          cr("CR-013", { txn: "t13", op: "add", path: "actors[id=A9]", at: "2026-09-01T03:00:00.000Z" }),
          cr("CR-013", { txn: "t13", op: "set", path: "project.system_name", at: "2026-09-01T03:00:00.000Z" })
        ],
        undefined,
        "en",
        undefined,
        options
      )
      expect(rows.map((r) => [r.change_type, r.description.split(":")[0]])).toEqual([
        ["A", "CR-013"],
        ["M", "CR-012, CR-013"]
      ])
    })

    it("file đang phát hành: releasingVersion in vào CR của gói dù chưa có dòng baseline; CR ngoài gói '-'", () => {
      const log = [cr("CR-012", { at: "2026-09-01T02:00:00.000Z" }), cr("CR-015", { at: "2026-09-02T02:00:00.000Z", path: "screens[id=S1].name" })]
      expect(buildRecordOfChanges(log, undefined, "en", undefined, { ...options, releasingVersion: "2.0", releasingCrIds: ["CR-012", "CR-015"] }).map((r) => r.version)).toEqual(["2.0", "2.0"])
      expect(buildRecordOfChanges(log, undefined, "en", undefined, { ...options, releasingVersion: "2.0", releasingCrIds: ["CR-012"] }).map((r) => r.version)).toEqual(["2.0", "-"])
      expect(buildRecordOfChanges(log, undefined, "en", undefined, options).map((r) => r.version)).toEqual(["-", "-"])
    })

    it("không sinh dòng: thay đổi hệ thống, gửi duyệt / yêu cầu sửa gói, bật / tắt step, mở lại bước theo comment, đọc lại ảnh sơ đồ, sơ đồ tự vẽ lại, cờ tự tính", () => {
      const rows = buildRecordOfChanges([
        change({ txn: "s1", step_id: null, by: "system_change:6500000000000000000000aa", reason: "Đổi mẫu sang Sở XD v3", path: "custom_sections[id=X].name" }),
        change({ txn: "s2", step_id: null, by: "u1", op: "set", path: "baseline_submission", reason: "Gửi Lead duyệt gói CR-012" }),
        change({ txn: "s3", step_id: null, by: "u2", op: "set", path: "baseline_submission", reason: "Lead yêu cầu sửa gói thay đổi" }),
        change({ txn: "s4", step_id: null, by: "u1", path: "steps[id=S-3.1].enabled", reason: "Kế hoạch step: tắt S-3.1" }),
        change({ txn: "s5", step_id: null, by: "u1", path: "steps[id=S-3.1].status", reason: "Mở lại bước theo comment đã xử lý" }),
        change({ txn: "s6", step_id: null, by: "u1", path: "diagrams[id=D1]", reason: "render" }),
        change({ txn: "s7", step_id: null, by: "u1", path: "flags[id=F1].resolved_at", reason: "Giữ nguyên rule1 kèm lý do" }),
        change({ txn: "s8", step_id: null, by: "import", path: "diagrams[id=D2]", reason: "Đọc lại ảnh sơ đồ" })
      ])
      expect(rows).toEqual([])
    })
  })

  it("FLF-204 (BUG-15): sổ sách của runner không vào §I", () => {
    const rows = buildRecordOfChanges([
      change({ txn: "t1", reason: "step-runner: elicit turn" }),
      change({ txn: "t2", reason: "gate: accept", at: "2026-09-02T09:00:00.000Z" }),
      change({ txn: "t3", reason: null, at: "2026-09-03T09:00:00.000Z" }),
      change({ txn: "t4", reason: "Đổi tên actor theo yêu cầu của khách", at: "2026-09-04T09:00:00.000Z" })
    ])
    expect(rows.map((r) => r.description)).toEqual(["Create Product Overview"])
  })

  it("FLF-204: mốc baseline luôn có một dòng, mô tả bằng tiếng Anh", () => {
    const rows = buildRecordOfChanges([
      change({ txn: "t1", op: "add", path: "baselines[id=BL001]", reason: "Ký baseline v1.0" }),
      change({ txn: "t1", op: "set", path: "steps[id=S-9.5].status", reason: "step-runner: init step" })
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0].description).toBe("Baseline 1.0")
  })

  it("sau baseline: mô tả là lời user (tối đa 3), bỏ lý do cascade", () => {
    const rows = buildRecordOfChanges([
      change({ txn: "t1", op: "add", path: "baselines[]", step_id: "S-9.5", reason: "Ký baseline v1.0" }),
      ...["CR 1", "CR 2", "CR 3", "CR 4"].map((reason, i) => change({ txn: `c${i}`, step_id: null, reason })),
      change({ txn: "c0", step_id: null, reason: "Cascade: permissions[id=P01].role_id removed" })
    ])
    expect(rows[1].description).toBe("CR 1; CR 2; CR 3; and 1 more change")
  })

  it("changes rỗng ⇒ mảng rỗng", () => {
    expect(buildRecordOfChanges([])).toEqual([])
  })

  it("không truyền resolveInCharge ⇒ giữ nguyên by thô (mặc định identity)", () => {
    const rows = buildRecordOfChanges([change({ by: "650000000000000000000010", reason: "khách yêu cầu" })])
    expect(rows[0].in_charge).toBe("650000000000000000000010")
  })

  it("review T7: resolveInCharge được gọi với by của change đầu lô để tra tên hiển thị", () => {
    const rows = buildRecordOfChanges(
      [
        change({ txn: "t1", by: "650000000000000000000010", reason: "khách yêu cầu" }),
        change({ txn: "t2", by: "system", at: "2026-09-02T09:00:00.000Z", reason: "waive vì ngoài phạm vi bản này" })
      ],
      (by) => (by === "system" ? "System" : `Resolved:${by}`)
    )
    expect(rows[0].in_charge).toBe("Resolved:650000000000000000000010")
    expect(rows[1].in_charge).toBe("System")
  })
})

// ─── FLF-265: nhãn tiếng Việt của mẫu FPT (mode 2) ─────────────────

describe("renderSection - mẫu FPT tiếng Việt (FLF-265)", () => {
  const vi = (overrides: Partial<SectionRenderContext> = {}) => ctx({ functionLayout: "fpt", language: "vi", ...overrides })
  const bulletItems = (blocks: ReturnType<typeof renderSection>["blocks"]) => blocks.flatMap((b) => (b.type === "bullet_list" ? b.items : []))
  const tableOf = (blocks: ReturnType<typeof renderSection>["blocks"]) => {
    const t = blocks.find((b) => b.type === "table")
    return t?.type === "table" ? t : undefined
  }
  const texts = (cells: { text: string }[][]) => cells.map((c) => c.map((r) => r.text).join(""))

  it("khung §3.x.y: heading 4, nhãn đậm mục con trong item danh sách, N/A, chú thích bố cục đều tiếng Việt; giá trị Spine giữ nguyên", () => {
    const blocks = renderSection(spine(), "function:FN01", vi({ number: "3.2.1" })).blocks
    expect(blocks.flatMap((b) => (b.type === "heading" ? [b.text] : []))).toEqual([
      "Kích hoạt chức năng",
      "Mô tả chức năng",
      "Bố cục màn hình",
      "Chi tiết chức năng"
    ])
    const labels = bulletItems(blocks).map((i) => i[0])
    expect(labels.every((r) => r.bold === true)).toBe(true)
    expect(labels.map((r) => r.text)).toEqual([
      "Đường dẫn điều hướng: ",
      "Thời điểm / tần suất: ",
      "Tác nhân / Vai trò: ",
      "Mục đích: ",
      "Giao diện: ",
      "Xử lý dữ liệu: ",
      "Dữ liệu: ",
      "Kiểm tra dữ liệu: ",
      "Quy tắc nghiệp vụ: ",
      "Trường hợp thông thường: ",
      "Trường hợp ngoại lệ: "
    ])
    const value = (label: string) => bulletItems(blocks).find((i) => i[0].text === `${label}: `)?.[1]?.text
    expect(value("Thời điểm / tần suất")).toBe("User clicks Log in.")
    expect(value("Giao diện")).toBe("Màn hình Login: Entry screen.")
    // "System verifies." vẫn được chọn vào Xử lý dữ liệu (lọc trên chữ Anh của Spine)
    expect(value("Xử lý dữ liệu")).toBe("System verifies.")
    expect(blocks).toContainEqual({ type: "image", png: "png-d05", caption: "Bố cục màn hình Login" })

    const nonScreen = renderSection(spine(), "function:FN02", vi({ number: "3.3.1" })).blocks
    const nsValue = (label: string) => bulletItems(nonScreen).find((i) => i[0].text === `${label}: `)?.[1]?.text
    expect([nsValue("Đường dẫn điều hướng"), nsValue("Giao diện"), nsValue("Trường hợp ngoại lệ")]).toEqual(["Không có", "Không có", "Không có"])
    expect(nonScreen).toContainEqual({ type: "paragraph", runs: [{ text: "Không có" }] })
    expect(JSON.stringify(nonScreen)).not.toContain("N/A")
  })

  it("tiêu đề mục cố định theo VI_SECTION_TITLES; feature/function giữ tên Spine; không truyền ngôn ngữ ⇒ tiếng Anh", () => {
    expect(renderSection(spine(), "fixed:2.1", vi({ number: "2.1" })).heading).toBe("Tác nhân")
    expect(renderSection(spine(), "fixed:5.5", vi({ number: "5.5" })).heading).toBe("Thuật ngữ")
    expect(renderSection(spine(), "function:FN01", vi({ number: "3.2.1" })).heading).toBe("Submit Credentials")
    expect(renderSection(spine(), "fixed:2.1", ctx({ number: "2.1", functionLayout: "fpt" })).heading).toBe("Actors")
  })

  it("nhãn enum trong ô bảng: actor kind, quyền, ưu tiên, nhóm yêu cầu chung, loại yêu cầu khác; giá trị lạ giữ nguyên", () => {
    const rows = (id: string, s: Spine = spine()) => (tableOf(renderSection(s, id, vi()).blocks)?.rows ?? []).map(texts)
    expect(rows("fixed:2.1").map((r) => r[2])).toEqual(["người dùng", "hệ thống"])
    expect(rows("fixed:3.1.3")).toEqual([["Login", "xem"], ["Dashboard", "-"]])
    expect(rows("fixed:4.2.2")[0][3]).toBe("Phải có")
    expect(rows("fixed:5.2")).toEqual([["Phân trang", "Lists paginate at 20."]])
    expect(rows("fixed:5.4")).toEqual([["Rủi ro", "Provider pricing may change."]])
    const s = spine()
    s.permissions[0].action = "impersonate"
    expect(rows("fixed:3.1.3", s)[0][1]).toBe("impersonate")
  })

  it("tiêu đề cột mới (Use Case, Includes, Role, Actor) và câu ghép (hệ thống ngoài, quan hệ ERD) tiếng Việt", () => {
    expect(texts(tableOf(renderSection(spine(), "fixed:2.2.2", vi()).blocks)?.header ?? [])).toEqual([
      "Mã",
      "Use case",
      "Tác nhân",
      "Mô tả use case",
      "Bao gồm",
      "Mở rộng"
    ])
    expect(texts(tableOf(renderSection({ ...spine(), permissions: [] }, "fixed:3.1.3", vi()).blocks)?.header ?? [])).toEqual(["Vai trò", "Tác nhân"])
    expect(JSON.stringify(renderSection(spine(), "fixed:1", vi({ number: "1" })).blocks)).toContain("Payment Gateway (hệ thống) - Processes payments.")

    const s = spine()
    s.entities[0].relation_optional = ["E02"]
    s.entities[1].relations = ["E01"]
    s.entities[1].relation_verbs = { E01: "belongs to" }
    // Động từ mặc định `has` dịch; động từ người viết đặt là nội dung Spine — giữ nguyên
    expect((tableOf(renderSection(s, "fixed:3.1.5", vi()).blocks)?.rows ?? []).map((r) => texts(r)[2])).toEqual([
      "có Project (không bắt buộc)",
      "belongs to User"
    ])
  })

  it("câu NFR §4.1 giữ nguyên chỉ số / ngưỡng", () => {
    const s = spine()
    s.nfrs[0] = { ...s.nfrs[0], kind: "quantitative", metric: "TLS", threshold: "1.2+" }
    expect(JSON.stringify(renderSection(s, "fixed:4.1", vi()).blocks)).toContain("HTTPS only. (TLS: 1.2+)")
  })

  it("vi nhưng không phải mẫu FPT (đường layout mode 1) ⇒ như bản mode 1 cũ: không dịch enum, không đổi tiêu đề, không dịch nhãn mới", () => {
    const actors = renderSection(spine(), "fixed:2.1", ctx({ language: "vi" }))
    expect(actors.heading).toBe("Actors")
    expect((tableOf(actors.blocks)?.rows ?? []).map((r) => texts(r)[2])).toEqual(["human", "system"])
    expect(texts(tableOf(renderSection({ ...spine(), permissions: [] }, "fixed:3.1.3", ctx({ language: "vi" })).blocks)?.header ?? [])).toEqual([
      "Role",
      "Actor"
    ])
  })
})

describe("buildRecordOfChanges - tiếng Việt (FLF-265)", () => {
  const change = (over: Partial<Parameters<typeof buildRecordOfChanges>[0][number]>) => ({
    txn: "t1",
    op: "set",
    reason: null,
    at: "2026-09-01T09:00:00.000Z",
    by: "u1",
    step_id: "S-2.1",
    path: "actors[id=A01].name",
    ...over
  })

  it("Tạo/Cập nhật <giai đoạn> theo bảng nhãn phase vi; baseline + câu máy dịch; lời user giữ nguyên; 'và N thay đổi khác'", () => {
    const rows = buildRecordOfChanges(
      [
        change({ txn: "t1", op: "add", reason: "seed" }),
        change({ txn: "t2", reason: "sửa", at: "2026-09-02T09:00:00.000Z" }),
        change({ txn: "b1", op: "add", path: "baselines[]", step_id: "S-9.5", reason: "Ký baseline v1.0", at: "2026-09-03T09:00:00.000Z" }),
        ...["CR 1", "CR 2", "sửa sau baseline", "CR 4", "CR 5"].map((reason, i) => change({ txn: `c${i}`, step_id: null, reason, at: "2026-09-04T09:00:00.000Z" }))
      ],
      undefined,
      "vi"
    )
    expect(rows.map((r) => r.description)).toEqual([
      "Tạo Tổng quan sản phẩm",
      "Cập nhật Tổng quan sản phẩm",
      "Baseline 1.0",
      "CR 1; CR 2; Sửa sau baseline; và 2 thay đổi khác"
    ])
  })

  it("baseline không lý do / sửa ngoài quy trình chỉ có lý do máy ⇒ câu máy tiếng Việt", () => {
    const rows = buildRecordOfChanges(
      [
        change({ txn: "b1", op: "add", path: "baselines[]", step_id: null, reason: null }),
        change({ txn: "c1", step_id: null, reason: "Cascade: permissions[id=P01] removed", at: "2026-09-02T09:00:00.000Z" })
      ],
      undefined,
      "vi"
    )
    expect(rows.map((r) => r.description)).toEqual(["Baseline", "Cập nhật tài liệu"])
  })

  it("không truyền ngôn ngữ ⇒ tiếng Anh như cũ", () => {
    expect(buildRecordOfChanges([change({ reason: "seed" })])[0].description).toBe("Create Product Overview")
  })
})

// ─── FLF-265 D11: bản xem đã dịch — logic dựa chữ Anh quyết trên Spine gốc (`ctx.canonical`) ─────

describe("renderSection - bản xem đã dịch + ctx.canonical (FLF-265 D11)", () => {
  const fixture = (): Spine =>
    spineSchema.parse(JSON.parse(readFileSync(new URL("../../../fixtures/spine-fixture-19-screens.json", import.meta.url), "utf8")))

  /** Spine gốc: wireframe salt có dòng tên màn, sơ đồ luồng màn theo actor, hai actor / hai câu quy tắc khác chữ. */
  const canonical = (): Spine => {
    const s = spine()
    s.actors.push({ id: "A03", name: "Co-Founder", kind: "human", description: "Helps the founder." })
    s.use_cases[0].actor_ids = ["A01", "A03"]
    s.functions[0].validations.push({ id: "FN01-V2", kind: "business", statement: "Passwords are stored hashed." })
    s.diagrams = s.diagrams.map((d) => {
      if (d.id === "D05") return { ...d, format: "puml", source: ["@startsalt", "{", "  Login", "  Email", '  "john@example.com"', "  [ Log in ]", "}", "@endsalt", ""].join("\n") }
      return d
    })
    return s
  }

  /** Bản dịch giả: vài câu có bản dịch thật (hai tên / hai câu Anh khác nhau dịch TRÙNG nhau), còn lại tiền tố `vi:`. */
  const VI: Readonly<Record<string, string>> = {
    Founder: "Nhà sáng lập",
    "Co-Founder": "Nhà sáng lập",
    Login: "Đăng nhập",
    User: "Người dùng",
    "Enter credentials.": "Nhập thông tin đăng nhập.",
    "System verifies.": "Hệ thống xác minh.",
    "Password must be hashed.": "Mật khẩu phải được băm.",
    "Passwords are stored hashed.": "Mật khẩu phải được băm."
  }
  const toVi = (text: string): string => VI[text] ?? `vi:${text}`
  const translate = (value: UnitValue): UnitValue => (typeof value === "string" ? toVi(value) : value.map(toVi))
  const translatedView = (s: Spine): Spine => {
    const units = translationUnits(s)
    return renderView(localizeSpine(s, units, new Map(units.map((u) => [u.key, translate(u.value)]))))
  }

  /** Mục con §3.x.y ⇒ giá trị: một dòng ⇒ chuỗi, nhiều dòng ⇒ mảng (danh sách đánh số ngay sau nhãn). */
  const subItemValues = (blocks: Block[]): Record<string, string | string[]> => {
    const out: Record<string, string | string[]> = {}
    blocks.forEach((b, i) => {
      if (b.type !== "bullet_list") return
      for (const item of b.items) {
        const next = blocks[i + 1]
        out[item[0].text.replace(/: $/, "")] = item.length > 1 ? item[1].text : next?.type === "numbered_list" ? next.items.map((it) => it[0].text) : []
      }
    })
    return out
  }
  const fpt = (overrides: Partial<SectionRenderContext> = {}) => ctx({ number: "3.2.1", functionLayout: "fpt", ...overrides })

  it("Xử lý dữ liệu / Dữ liệu / Giao diện / Tác nhân / Quy tắc: chọn trên bản gốc, in chữ dịch cùng vị trí", () => {
    const s = canonical()
    const en = subItemValues(renderSection(s, "function:FN01", fpt()).blocks)
    expect(en).toMatchObject({
      "Actors / Roles": "Founder, Co-Founder",
      Interface: "Login screen: Email input, Log in button.",
      "Data processing": "System verifies.",
      Data: "User",
      "Business rules": ["Passwords are stored hashed.", "Password must be hashed."]
    })

    const vi = subItemValues(renderSection(translatedView(s), "function:FN01", fpt({ language: "vi", canonical: s })).blocks)
    expect(vi).toMatchObject({
      // Gộp trùng theo tên / câu gốc: hai tên Anh khác nhau vẫn là hai mục như bản tiếng Anh
      "Tác nhân / Vai trò": "Nhà sáng lập, Nhà sáng lập",
      // Dòng "Login" đầu wireframe so với tên màn gốc ⇒ không thành chữ trên màn; câu in tên màn đã dịch
      "Giao diện": "Màn hình Đăng nhập: ô nhập Email, nút Log in.",
      "Xử lý dữ liệu": "Hệ thống xác minh.",
      "Dữ liệu": "Người dùng",
      "Quy tắc nghiệp vụ": ["Mật khẩu phải được băm.", "Mật khẩu phải được băm."],
      "Trường hợp thông thường": ["Nhập thông tin đăng nhập.", "Hệ thống xác minh."]
    })

    // Không có bản gốc: regex chữ Anh / so tên trượt trên chữ dịch — lý do phải có `canonical`
    const blind = subItemValues(renderSection(translatedView(s), "function:FN01", fpt({ language: "vi" })).blocks)
    expect(blind).toMatchObject({ "Xử lý dữ liệu": "Không có", "Dữ liệu": "Không có", "Tác nhân / Vai trò": "Nhà sáng lập" })
    expect(blind["Giao diện"]).toContain('chữ "Login"')
  })

  it("fixture 19 màn: mọi function - Xử lý dữ liệu / Dữ liệu / Tác nhân cùng dòng như bản tiếng Anh", () => {
    const f = fixture()
    const view = translatedView(f)
    const asVi = (value: string | string[] | undefined, split = false): string | string[] | undefined => {
      if (value === "N/A") return "Không có"
      if (Array.isArray(value)) return value.map(toVi)
      return value === undefined ? undefined : split ? value.split(", ").map(toVi).join(", ") : toVi(value)
    }
    let picked = 0
    for (const fn of f.functions) {
      const en = subItemValues(renderSection(f, `function:${fn.id}`, fpt()).blocks)
      const vi = subItemValues(renderSection(view, `function:${fn.id}`, fpt({ language: "vi", canonical: f })).blocks)
      expect(vi["Xử lý dữ liệu"], fn.id).toEqual(asVi(en["Data processing"]))
      expect(vi["Dữ liệu"], fn.id).toEqual(asVi(en.Data, true))
      expect(vi["Tác nhân / Vai trò"], fn.id).toEqual(asVi(en["Actors / Roles"], true))
      if (en["Data processing"] !== "N/A" && en.Data !== "N/A") picked += 1
    }
    // Fixture thật sự có dòng để chọn — nếu không, test này không kiểm gì
    expect(picked).toBeGreaterThan(20)
  })

  it("ctx.canonical là chính Spine đang dựng ⇒ y hệt không có canonical (mọi mục, tiếng Anh và tiếng Việt)", () => {
    for (const s of [fixture(), canonical()]) {
      for (const def of listSections(s).filter((d) => d.id !== "fixed:I")) {
        for (const language of [undefined, "vi"]) {
          const base = ctx({ number: "x", functionLayout: "fpt", ...(language ? { language } : {}) })
          expect(renderSection(s, def.id, { ...base, canonical: s }), def.id).toEqual(renderSection(s, def.id, base))
        }
      }
    }
  })
})

describe("FLF-365 - phần nhỏ tham khảo / phân bổ / kiểm chứng (Mode 1)", () => {
  const tableOf = (blocks: Block[]) => blocks.find((b): b is Extract<Block, { type: "table" }> => b.type === "table")!
  const cells = (row: Extract<Block, { type: "table" }>["header"]) => row.map((c) => c.map((r) => r.text).join(""))

  it("bảng tài liệu tham khảo, bảng yêu cầu × bản phát hành (cột Hoãn riêng), ma trận kiểm chứng; rỗng ⇒ không in", () => {
    const spine: Spine = {
      ...emptySpine(),
      references: [{ id: "REF-01", title: "ISO/IEC/IEEE 29148:2018", version: "2018", kind: "normative" }],
      functions: [
        { id: "FN001", screen_id: null, feature_id: "F1", order: 0, name: "Đăng ký", trigger: "", description: "", normal: [], abnormal: [], validations: [], business_rule_ids: [], priority: "must", release: "1.0" },
        { id: "FN002", screen_id: null, feature_id: "F1", order: 1, name: "Xuất báo cáo", trigger: "", description: "", normal: [], abnormal: [], validations: [], business_rule_ids: [], priority: "could", release: "deferred" }
      ],
      verifications: [{ id: "VER-01", requirement_id: "FN001", method: "test", artifact: "TC-FN001", status: "not run" }]
    }
    const refs = tableOf(renderContentSlot(spine, "slot:references", ctx({ language: "vi" })))
    expect(cells(refs.header)).toEqual(["Mã", "Tên tài liệu", "Đơn vị", "Phiên bản", "Ngày", "Nơi lưu", "Loại"])
    expect(cells(refs.rows[0])).toEqual(["REF-01", "ISO/IEC/IEEE 29148:2018", "", "2018", "", "", "Bắt buộc"])
    const app = tableOf(renderContentSlot(spine, "slot:apportioning", ctx({ language: "en" })))
    expect(cells(app.header)).toEqual(["Requirement", "1.0", "Deferred"])
    expect(app.rows.map(cells)).toEqual([
      ["FN001 Đăng ký", "✓", ""],
      ["FN002 Xuất báo cáo", "", "✓"]
    ])
    const ver = tableOf(renderContentSlot(spine, "slot:verification", ctx({ language: "en" })))
    expect(cells(ver.rows[0])).toEqual(["FN001", "Test", "TC-FN001", "not run", ""])
    expect(renderContentSlot(emptySpine(), "slot:references", ctx())).toEqual([])
    expect(renderContentSlot(emptySpine(), "slot:apportioning", ctx())).toEqual([])
  })
})

describe("câu yêu cầu (29148) ở ô chức năng", () => {
  const withStatements = (): Spine => {
    const s = spine()
    s.functions[0].statements = [
      { id: "FN01-S1", text: "When the user logs in, the system shall verify the credentials.", rationale: "Goal G1" },
      { id: "FN01-S2", text: "The system shall show an error after a wrong password." }
    ]
    s.functions[0].rationale = "Only account holders may enter."
    s.functions[0].risk = "high"
    s.functions[0].stability = "stable"
    return s
  }
  const tables = (blocks: Block[]) =>
    blocks.filter((b): b is Extract<Block, { type: "table" }> => b.type === "table").map((t) => ({ header: t.header.map((c) => c.map((x) => x.text).join("")), rows: t.rows.map((r) => r.map((c) => c.map((x) => x.text).join(""))) }))

  it("khung 29148 in bảng câu yêu cầu: mã, câu, lý do (lý do chung của chức năng ở câu đầu), rủi ro, độ ổn định", () => {
    const [, statements] = tables(renderContentSlot(withStatements(), "slot:functional_requirements", ctx({ ieee29148: true })))
    expect(statements.header).toEqual(["ID", "Requirement statement", "Rationale", "Risk", "Stability"])
    expect(statements.rows).toEqual([
      ["FN01-S1", "When the user logs in, the system shall verify the credentials.", "Goal G1", "High", "Stable"],
      ["FN01-S2", "The system shall show an error after a wrong password.", "", "", ""]
    ])
  })

  it("tiếng Việt: nhãn cột theo ngôn ngữ tài liệu", () => {
    const [, statements] = tables(renderContentSlot(withStatements(), "slot:functional_requirements", ctx({ ieee29148: true, language: "vi" })))
    expect(statements.header).toEqual(["Mã", "Câu yêu cầu", "Lý do", "Rủi ro", "Độ ổn định"])
    expect(statements.rows[0].slice(3)).toEqual(["Cao", "Ổn định"])
  })

  it("mẫu không phải 29148 (không đặt cờ) hoặc chưa có câu: ô chức năng in như cũ", () => {
    expect(tables(renderContentSlot(withStatements(), "slot:functional_requirements", ctx()))).toHaveLength(1)
    expect(tables(renderContentSlot(spine(), "slot:functional_requirements", ctx({ ieee29148: true })))).toHaveLength(1)
  })
})

describe("ràng buộc thiết kế / chuẩn (29148)", () => {
  const withConstraints = (): Spine => ({
    ...emptySpine(),
    constraints: [
      { id: "CON-01", kind: "design", statement: "Must run on PostgreSQL" },
      { id: "CON-02", kind: "standard", statement: "Follow ISO 27001", source_ref: "ISO 27001" },
      { id: "CON-03", kind: "regulatory", statement: "Comply with decree 13" }
    ]
  })
  const rowsOf = (blocks: Block[]) => blocks.filter((b): b is Extract<Block, { type: "table" }> => b.type === "table").flatMap((t) => t.rows.map((r) => r.map((c) => c.map((x) => x.text).join(""))))

  it("slot:constraints in ràng buộc thiết kế, slot:standards in chuẩn + pháp lý; rỗng => không in", () => {
    const spine = withConstraints()
    expect(rowsOf(renderContentSlot(spine, "slot:constraints", ctx())).map((r) => r[0])).toEqual(["CON-01"])
    expect(rowsOf(renderContentSlot(spine, "slot:standards", ctx())).map((r) => r[0])).toEqual(["CON-02", "CON-03"])
    expect(renderContentSlot(emptySpine(), "slot:constraints", ctx())).toEqual([])
    expect(renderContentSlot(emptySpine(), "slot:standards", ctx())).toEqual([])
  })

  it("mọi phần nhỏ trong CONTENT_SLOTS dựng được mà không throw (Spine rỗng và Spine có dữ liệu)", () => {
    for (const slot of CONTENT_SLOTS) {
      expect(() => renderContentSlot(emptySpine(), slot.id, ctx()), slot.id).not.toThrow()
      expect(() => renderContentSlot(withConstraints(), slot.id, ctx({ language: "vi" })), slot.id).not.toThrow()
    }
  })

  it("NFR theo từng mục 4.x: security / maintainability / portability vào 4.2.4, availability vào 4.2.2", () => {
    const spine: Spine = {
      ...emptySpine(),
      nfrs: (["security", "availability", "maintainability", "portability"] as const).map((category, i) => ({
        id: `NFR${i + 1}`, category, statement: `stmt-${category}`, kind: "descriptive" as const, priority: null
      }))
    }
    const text = (id: string) => JSON.stringify(renderSection(spine, id, ctx()))
    expect(text("fixed:4.2.2")).toContain("stmt-availability")
    for (const c of ["security", "maintainability", "portability"]) {
      expect(text("fixed:4.2.4")).toContain(`stmt-${c}`)
      expect(text("fixed:4.2.2")).not.toContain(`stmt-${c}`)
    }
  })
})

describe("renderSection - đường dẫn phần tử cho chip Nguồn (FLF-443)", () => {
  const tablePaths = (sectionId: string): unknown => {
    const table = renderSection(spine(), sectionId, ctx({ number: "0" })).blocks.find((b) => b.type === "table")
    return table?.type === "table" ? table.row_entity_paths : undefined
  }
  const listPaths = (sectionId: string, type: "bullet_list" | "numbered_list" = "bullet_list"): unknown => {
    const list = renderSection(spine(), sectionId, ctx({ number: "0" })).blocks.find((b) => b.type === type)
    return list && (list.type === "bullet_list" || list.type === "numbered_list") ? list.item_entity_paths : undefined
  }

  it("bảng: mỗi dòng mang path của đúng phần tử, cùng thứ tự với rows", () => {
    expect(tablePaths("fixed:2.1")).toEqual(["actors[id=A01]", "actors[id=A05]"])
    expect(tablePaths("fixed:2.2.2")).toEqual(["use_cases[id=UC01]", "use_cases[id=UC02]"])
    expect(tablePaths("fixed:3.1.2")).toEqual(["screens[id=S01]", "screens[id=S02]"])
    expect(tablePaths("fixed:3.1.4")).toEqual(["functions[id=FN02]"])
    expect(tablePaths("fixed:3.1.5")).toEqual(["entities[id=E01]", "entities[id=E02]"])
    expect(tablePaths("fixed:4.2.1")).toEqual(["nfrs[id=N02]"])
    expect(tablePaths("fixed:5.2")).toEqual(["common_requirements[id=CR01]"])
    expect(tablePaths("fixed:5.3")).toEqual(["messages[id=MSG01]"])
    expect(tablePaths("fixed:5.4")).toEqual(["other_requirements[id=OR01]"])
    expect(tablePaths("fixed:5.5")).toEqual(["glossary[id=G01]"])
  })

  it("bảng vai trò (chưa phân quyền) mang path roles[id=…]; bảng business rules khi dựng lại thành bảng mang path business_rules", () => {
    const rolesOnly = renderSection({ ...spine(), permissions: [] }, "fixed:3.1.3", ctx())
    expect(rolesOnly.blocks[0]).toMatchObject({ row_entity_paths: ["roles[id=R1]"] })
    const asTable = renderSection(spine(), "fixed:5.1", ctx({ preferTable: true }))
    expect(asTable.blocks[0]).toMatchObject({ type: "table", row_entity_paths: ["business_rules[id=BR02]"] })
  })

  it("danh sách: mục mang path (nfr giao diện, business rule mức cao, hệ thống ngoài ở fixed:1)", () => {
    expect(listPaths("fixed:4.1")).toEqual(["nfrs[id=N01]"])
    const overview = renderSection(spine(), "fixed:1", ctx()).blocks.filter((b) => b.type === "bullet_list")
    const withPaths = overview.flatMap((b) => (b.type === "bullet_list" && b.item_entity_paths ? [b.item_entity_paths] : []))
    expect(withPaths).toEqual([["business_rules[id=BR01]"], ["actors[id=A05]"]])
  })

  it("danh sách / bảng không có phần tử gắn được (mục goals, bước của function) ⇒ không ghi field", () => {
    const blocks = [
      ...renderSection(spine(), "fixed:1", ctx()).blocks,
      ...renderSection(spine(), "function:FN01", ctx({ functionLayout: "fpt" })).blocks,
      ...renderSection(spine(), "function:FN01", ctx()).blocks
    ]
    const goals = blocks.find((b) => b.type === "bullet_list" && JSON.stringify(b.items).includes("Ship a baseline"))
    expect(goals).toBeDefined()
    expect(goals).not.toHaveProperty("item_entity_paths")
    expect(JSON.stringify(blocks.filter((b) => b.type === "numbered_list"))).not.toContain("entity_paths")
  })

  it("section function / feature dùng id của section, block bên trong không mang path", () => {
    const section = renderSection(spine(), "function:FN01", ctx({ functionLayout: "fpt" }))
    expect(section.id).toBe("function:FN01")
    expect(JSON.stringify(section.blocks)).not.toContain("entity_path")
  })

  it("giữ path khi dịch nhãn sang tiếng Việt (localizeBlocks không làm rơi field)", () => {
    const vi = renderSection(spine(), "fixed:2.1", ctx({ language: "vi" }))
    expect(vi.blocks[0]).toMatchObject({ row_entity_paths: ["actors[id=A01]", "actors[id=A05]"] })
  })
})

describe("bug #1 / #3 FLF-447 - bảng NFR và yêu cầu chung", () => {
  const tableOf = (blocks: Block[]) => blocks.find((b): b is Extract<Block, { type: "table" }> => b.type === "table")!
  const cells = (row: Extract<Block, { type: "table" }>["header"]) => row.map((c) => c.map((r) => r.text).join(""))
  const nfrSpine = (): Spine => ({
    ...emptySpine(),
    nfrs: [{ id: "NFR-06", category: "performance", statement: "Tìm kiếm dưới 1 giây", kind: "quantitative", priority: "must" }]
  })

  it("mẫu cố định / đoạn file là bảng ⇒ bảng NFR có cột ID, ưu tiên theo ngôn ngữ tài liệu", () => {
    for (const extra of [{ fixedTemplate: true }, { preferTable: true }]) {
      const t = tableOf(renderSection(nfrSpine(), "fixed:4.2.3", ctx({ language: "vi", ...extra })).blocks)
      expect(t.rows.map(cells)).toEqual([["NFR-06", "Tìm kiếm dưới 1 giây", "", "", "Phải có"]])
      expect(t.header).toHaveLength(5)
    }
  })

  it("mẫu FPT / mode 2 (functionLayout fpt) giữ 4 cột như cũ, kể cả khi preferTable", () => {
    const fpt = tableOf(renderSection(nfrSpine(), "fixed:4.2.3", ctx({ language: "vi", functionLayout: "fpt", preferTable: true })).blocks)
    expect(fpt.header).toHaveLength(4)
    expect(cells(fpt.rows[0])).toEqual(["Tìm kiếm dưới 1 giây", "", "", "Phải có"])
    const plain = tableOf(renderSection(nfrSpine(), "fixed:4.2.3", ctx({ language: "en" })).blocks)
    expect(plain.header).toHaveLength(4)
    expect(cells(plain.rows[0])).toEqual(["Tìm kiếm dưới 1 giây", "", "", "must"])
  })

  it("loại ghi tự do 'Bảo mật' (dữ liệu cũ) vẫn vào phần nhỏ bảo mật và không in trùng ở 5.2", () => {
    const spine: Spine = {
      ...emptySpine(),
      common_requirements: [
        { id: "COM-01", category: "Bảo mật", statement: "Mật khẩu băm bằng Argon2." },
        { id: "COM-02", category: "security", statement: "Thanh toán qua TLS 1.3." },
        { id: "COM-03", category: "pagination", statement: "Danh sách 20 dòng / trang." }
      ]
    }
    const slot = tableOf(renderContentSlot(spine, "slot:security", ctx({ language: "vi", fixedTemplate: true })))
    expect(slot.rows.map(cells)).toEqual([["Bảo mật", "Mật khẩu băm bằng Argon2."], ["Bảo mật", "Thanh toán qua TLS 1.3."]])
    const rest = tableOf(renderSection(spine, "fixed:5.2", ctx({ language: "vi", fixedTemplate: true, representedSlots: new Set(["slot:security"]) })).blocks)
    expect(rest.rows.map(cells)).toEqual([["Phân trang", "Danh sách 20 dòng / trang."]])
  })

  it("nhãn loại tiếng Anh của layout file: khoá ⇒ chữ hoa đầu, chữ tự do in nguyên", () => {
    const spine: Spine = { ...emptySpine(), common_requirements: [{ id: "C1", category: "date_format", statement: "ISO 8601." }, { id: "C2", category: "Custom", statement: "x" }] }
    const t = tableOf(renderSection(spine, "fixed:5.2", ctx({ language: "en" })).blocks)
    expect(t.rows.map(cells).map((r) => r[0])).toEqual(["Date format", "Custom"])
  })
})

// ─── FLF-492: mô tả dòng CR do AI viết gọn ─────────────────────────

describe("buildRecordOfChanges - mô tả AI viết gọn (FLF-492)", () => {
  const cr = (over: Partial<Parameters<typeof buildRecordOfChanges>[0][number]>) => ({
    txn: "t1",
    op: "set",
    reason: "CR-003: x",
    at: "2026-09-01T09:00:00.000Z",
    by: "CR-003",
    step_id: null,
    path: "project.vision",
    ...over
  })
  const changes = [cr({}), cr({ txn: "t2", by: "CR-004", path: "project.goals", reason: "CR-004: y" })]
  const hashOf = (rows: typeof changes) => recordChangesHash(rows)

  it("không truyền summaries ⇒ câu dựng sẵn", () => {
    expect(buildRecordOfChanges(changes, undefined, "en").map((r) => r.description)).toEqual(["CR-003: Update product vision", "CR-004: Update business goals"])
  })

  it("mô tả khớp loại, ngôn ngữ và dấu vân tay ⇒ CR-xxx: <câu viết gọn>; lệch hash hoặc lệch ngôn ngữ ⇒ câu dựng sẵn", () => {
    const summaries = new Map<string, readonly CrRecordSummary[]>([
      ["CR-003", [{ kind: "M", text: "Reword the product vision", language: "en", changes_hash: hashOf([changes[0]]) }]],
      ["CR-004", [{ kind: "M", text: "Reword the goals", language: "en", changes_hash: "stale" }]]
    ])
    expect(buildRecordOfChanges(changes, undefined, "en", undefined, summaries).map((r) => r.description)).toEqual(["CR-003: Reword the product vision", "CR-004: Update business goals"])
    // Tài liệu tiếng Việt: mô tả tiếng Anh không dùng
    expect(buildRecordOfChanges(changes, undefined, "vi", undefined, summaries).map((r) => r.description)).toEqual(["CR-003: Cập nhật tầm nhìn sản phẩm", "CR-004: Cập nhật mục tiêu"])
  })

  it("crRecordUnits trả đúng các dòng CR sẽ in, kèm câu dựng sẵn", () => {
    const units = crRecordUnits([...changes, cr({ txn: "t3", by: "CR-004", op: "add", path: "use_cases[id=UC-01]", reason: "CR-004: y" })], "en")
    expect(units.map((u) => [u.cr_id, u.kind, u.built])).toEqual([
      ["CR-003", "M", "Update product vision"],
      ["CR-004", "M", "Update business goals"],
      ["CR-004", "A", "Add use case UC-01"]
    ])
  })
})
