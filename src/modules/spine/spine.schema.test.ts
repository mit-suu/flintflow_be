import fs from "node:fs"
import path from "node:path"
import { describe, it, expect } from "vitest"
import {
  actorSchema,
  baselineSchema,
  baselineSnapshotSchema,
  changeSchema,
  serializeJsonSchema,
  spineSchema,
  toJsonSchema,
  usageSchema
} from "./spine.schema.js"
import { createEmptySpine } from "./spine.repository.js"
import { getAssetsRoot } from "../../config/paths.js"
import type { Change, Spine, Usage } from "./spine.types.js"

const AT = "2026-09-14T08:00:00.000Z"

/** Spine nhỏ chạm mọi mảng — không phải fixture T02, chỉ để phủ schema. */
const sampleSpine = (): Spine => {
  const s = createEmptySpine({ name: "Lumen", domain: "E-learning" })
  s.project.vision = "Help small teachers sell courses online"
  s.project.goals = ["Launch MVP"]
  s.project.working_mode = "coaching"
  s.project.release_scope = { in: ["Course catalog"], out: ["Mobile app"] }
  s.progress = {
    current_phase: "S-5",
    current_step: "S-5.1",
    screen_cursor: "S1",
    screen_queue: ["S1"],
    elicit_turns_this_phase: 2
  }
  s.steps = [{ id: "S-5.1@S1", status: "accepted", first_seq: 1, last_seq: 3, accepted_at: AT }]
  s.features = [{ id: "F1", name: "Course management", order: 0 }]
  s.actors = [
    { id: "A01", name: "Student", kind: "human", description: "Learner" },
    { id: "A02", name: "Payment gateway", kind: "system", description: "" }
  ]
  s.roles = [{ id: "R1", name: "Student", actor_id: "A01" }]
  s.use_cases = [
    {
      id: "UC1",
      name: "Browse courses",
      actor_ids: ["A01"],
      function_ids: ["FN1"],
      description: "",
      includes: [],
      extends: []
    }
  ]
  s.screens = [
    {
      id: "S1",
      feature_id: "F1",
      name: "Course list",
      description: "",
      flow_to: [],
      is_popup: false,
      tabs: [],
      primary_function_id: "FN1",
      queue_order: 0,
      detail_status: "in_progress"
    }
  ]
  s.permissions = [{ id: "P1", screen_id: "S1", role_id: "R1", action: "read" }]
  s.entities = [{ id: "E1", name: "Course", description: "", relations: [] }]
  s.functions = [
    {
      id: "FN1",
      screen_id: "S1",
      feature_id: "F1",
      order: 0,
      name: "View courses",
      trigger: "User opens the screen",
      description: "",
      normal: ["System lists published courses"],
      abnormal: [],
      validations: [{ id: "V1", kind: "required", statement: "Keyword is required" }],
      business_rule_ids: ["BR1"],
      priority: null
    }
  ]
  s.nfrs = [
    {
      id: "N1",
      category: "performance",
      statement: "Course list loads quickly",
      kind: "quantitative",
      metric: "p95 page load",
      threshold: "2s",
      priority: "must"
    }
  ]
  s.business_rules = [{ id: "BR1", tier: "detail", statement: "Only published", source_validation_ids: ["V1"] }]
  s.common_requirements = [{ id: "CR1", category: "logging", statement: "Log every login" }]
  s.messages = [{ id: "M1", code: "MSG01", text: "Not found", function_ids: ["FN1"] }]
  s.other_requirements = [{ id: "O1", kind: "risk", statement: "Payment provider downtime" }]
  s.glossary = [{ id: "G1", term: "Course", term_native: "Khoá học", definition: "A sellable unit" }]
  s.addendum = [
    { id: "AD1", topic: "Refund", content: "Hoàn tiền", content_en: "Refund", target_section: "fixed:5.4", captured_at: AT }
  ]
  s.diagrams = [
    {
      id: "D1",
      kind: "usecase",
      format: "puml", source: "@startuml\n@enduml",
      section: "fixed:2.2.1",
      owner_kind: null,
      owner_id: null,
      render_status: "ok",
      source_hash: "abc",
      rendered_at: AT
    }
  ]
  s.assumptions = [
    {
      id: "AS1",
      path: "nfrs[id=N1].threshold",
      statement: "2s is acceptable",
      rationale: "Typical",
      origin_step_id: "S-6.3",
      status: "unconfirmed",
      confirmed_at: null
    }
  ]
  s.flags = [
    {
      id: "FL1",
      level: "red",
      rule_id: "section_empty",
      section_id: "fixed:5.2",
      target_id: null,
      message: "Section is empty",
      remediation_step: "S-7.2",
      opened_at_version: 1,
      resolved_at: null,
      waived_by_user: true,
      waive_reason: "Out of scope for the first release",
      waived_at_version: 1,
      kept_reason: null,
      kept_by: null,
      kept_at: null
    }
  ]
  s.sections = [{ id: "fixed:1", asset_version: "1.0.0" }]
  s.baselines = [
    { id: "B1", version: "v1.0-conditional", type: "generated", doc_version: null, at: AT, snapshot_ref: "650000000000000000000009", checked_at_version: 4, waived_count: 1 }
  ]
  s.spine_version = 5
  return s
}

describe.each([
  ["thiếu cả hai chiều", undefined, undefined],
  ["chỉ chiều vào", ["payment result"], undefined],
  ["cả hai chiều", ["payment result"], ["payment request"]]
])("actorSchema - flows: %s", (_label, flowsIn, flowsOut) => {
  it("parse được, giữ nguyên giá trị", () => {
    const actor = {
      id: "A01",
      name: "Payment Gateway",
      kind: "system" as const,
      description: "",
      ...(flowsIn ? { flows_in: flowsIn } : {}),
      ...(flowsOut ? { flows_out: flowsOut } : {})
    }
    const parsed = actorSchema.parse(actor)
    expect(parsed.flows_in).toEqual(flowsIn)
    expect(parsed.flows_out).toEqual(flowsOut)
  })
})

describe("dữ liệu 29148 trong Spine", () => {
  it("Spine cũ không có constraints => đọc ra []; field mới đều tuỳ chọn", () => {
    const { constraints: _omit, ...old } = createEmptySpine()
    const parsed = spineSchema.parse(old)
    expect(parsed.constraints).toEqual([])
  })

  it("giá trị mới hợp lệ: 4 category NFR, constraints, statements, characteristics, org_groups", () => {
    const s = sampleSpine()
    s.nfrs = (["security", "availability", "maintainability", "portability"] as const).map((category, i) => ({
      id: `NFR${i + 1}`, category, statement: "x", kind: "descriptive" as const, priority: null, rationale: "why", risk: "high" as const, stability: "volatile" as const
    }))
    s.constraints = [{ id: "CON-01", kind: "regulatory", statement: "Comply with decree 13", source_ref: "ND13" }]
    s.functions[0].statements = [{ id: `${s.functions[0].id}-S1`, text: "The system shall log in.", condition: "when valid", constraint: "within 2 s" }]
    s.actors[0].characteristics = { expertise: "novice", frequency: "daily" }
    s.project.req_organization = "mode"
    s.project.limitations = ["offline"]
    s.project.org_groups = [{ key: "g1", label: "Mode A", function_ids: [s.functions[0].id] }]
    const result = spineSchema.safeParse(s)
    expect(result.success, result.error?.message).toBe(true)
  })

  it.each<[string, (s: Spine) => void]>([
    ["constraints[].kind", (s) => (s.constraints = [{ id: "CON-01", kind: "legal" as never, statement: "x" }])],
    ["functions[].risk", (s) => (s.functions[0].risk = "extreme" as never)],
    ["project.req_organization", (s) => (s.project.req_organization = "alphabet" as never)]
  ])("từ chối enum sai: %s", (_label, mutate) => {
    const s = sampleSpine()
    mutate(s)
    expect(spineSchema.safeParse(s).success).toBe(false)
  })
})

describe("spineSchema", () => {
  it("Spine rỗng hợp lệ", () => {
    const result = spineSchema.safeParse(createEmptySpine())
    expect(result.success, result.error?.message).toBe(true)
  })

  it("Spine đủ mọi mảng hợp lệ", () => {
    const result = spineSchema.safeParse(sampleSpine())
    expect(result.success, result.error?.message).toBe(true)
  })

  it.each<[string, (s: Spine) => void]>([
    ["actors[].kind", (s) => (s.actors[0].kind = "robot" as never)],
    ["screens[].detail_status", (s) => (s.screens[0].detail_status = "done" as never)],
    ["steps[].status", (s) => (s.steps[0].status = "regenerated" as never)],
    ["project.working_mode", (s) => (s.project.working_mode = "slow" as never)],
    ["flags[].level", (s) => (s.flags[0].level = "orange" as never)],
    ["nfrs[].category", (s) => (s.nfrs[0].category = "scalability" as never)],
    ["functions[].priority", (s) => (s.functions[0].priority = "high" as never)],
    ["diagrams[].kind", (s) => (s.diagrams[0].kind = "timing" as never)],
    ["assumptions[].status", (s) => (s.assumptions[0].status = "maybe" as never)]
  ])("từ chối enum sai: %s", (_label, mutate) => {
    const s = sampleSpine()
    mutate(s)
    expect(spineSchema.safeParse(s).success).toBe(false)
  })

  it("từ chối status lưu trong sections[] (A7 - status là hàm tính)", () => {
    const s = sampleSpine()
    Object.assign(s.sections[0], { status: "accepted" })
    expect(spineSchema.safeParse(s).success).toBe(false)
  })

  it("từ chối key lạ ở gốc (ví dụ progressPercent)", () => {
    expect(spineSchema.safeParse({ ...createEmptySpine(), progressPercent: 40 }).success).toBe(false)
  })

  it("từ chối waive_reason ngắn hơn 20 ký tự", () => {
    const s = sampleSpine()
    s.flags[0].waive_reason = "too short"
    expect(spineSchema.safeParse(s).success).toBe(false)
  })

  it("FLF-449: cờ có lens hợp lệ; cờ cũ không có lens vẫn hợp lệ; lens rỗng bị từ chối", () => {
    const s = sampleSpine()
    expect(spineSchema.safeParse(s).success, "cờ cũ không có lens").toBe(true)
    s.flags[0] = { ...s.flags[0], level: "yellow", rule_id: "ai_review", lens: "decision_conflict" }
    const parsed = spineSchema.parse(s)
    expect(parsed.flags[0].lens).toBe("decision_conflict")
    s.flags[0] = { ...s.flags[0], lens: null }
    expect(spineSchema.safeParse(s).success).toBe(true)
    s.flags[0] = { ...s.flags[0], lens: "" }
    expect(spineSchema.safeParse(s).success).toBe(false)
  })

  it("từ chối spine_version < 1 và thời điểm không phải ISO", () => {
    expect(spineSchema.safeParse({ ...createEmptySpine(), spine_version: 0 }).success).toBe(false)

    const s = sampleSpine()
    s.steps[0].accepted_at = "hôm qua"
    expect(spineSchema.safeParse(s).success).toBe(false)
  })
})

describe("project.system_name (FLF-177)", () => {
  it("Spine cũ không có system_name ⇒ đọc ra null; có tên ⇒ giữ nguyên", () => {
    const legacy = createEmptySpine({ name: "Old" }) as unknown as { project: Record<string, unknown> }
    delete legacy.project.system_name
    expect(spineSchema.parse(legacy).project.system_name).toBeNull()

    const named = createEmptySpine({ name: "Old" })
    named.project.system_name = "ShipFast"
    expect(spineSchema.parse(named).project.system_name).toBe("ShipFast")
  })

  it("snapshot baseline cũ thiếu system_name vẫn parse được", () => {
    const snapshot = createEmptySpine({ name: "Old" }) as unknown as { project: Record<string, unknown> }
    delete snapshot.project.system_name
    const parsed = baselineSnapshotSchema.parse({ projectId: "650000000000000000000001", version: "v1.0", at: AT, checked_at_version: 1, waived_count: 0, snapshot })
    expect(parsed.snapshot.project.system_name).toBeNull()
  })
})

describe("project.form_factor là mảng nền tảng (FLF-237)", () => {
  it("Spine cũ lưu chuỗi ⇒ đọc thành mảng một phần tử; null ⇒ []; mảng giữ nguyên thứ tự", () => {
    const legacy = createEmptySpine({ name: "Old" })
    const asString = { ...legacy, project: { ...legacy.project, form_factor: "web_app" } }
    expect(spineSchema.parse(JSON.parse(JSON.stringify(asString))).project.form_factor).toEqual(["web_app"])
    const asNull = { ...legacy, project: { ...legacy.project, form_factor: null } }
    expect(spineSchema.parse(JSON.parse(JSON.stringify(asNull))).project.form_factor).toEqual([])
    legacy.project.form_factor = ["web_app", "mobile_app"]
    expect(spineSchema.parse(JSON.parse(JSON.stringify(legacy))).project.form_factor).toEqual(["web_app", "mobile_app"])
    expect(createEmptySpine({ name: "New" }).project.form_factor).toEqual([])
  })
})

describe("other_requirements[].statement_vi (FLF-237)", () => {
  it("dữ liệu cũ không có statement_vi vẫn hợp lệ; có thì giữ nguyên", () => {
    const spine = createEmptySpine({ name: "OR" })
    spine.other_requirements = [
      { id: "OR01", kind: "risk", statement: "Payment gateway may be down." },
      { id: "OR02", kind: "open_question", statement: "Who suspends accounts?", statement_vi: "Ai khoá tài khoản?" }
    ]
    const parsed = spineSchema.parse(JSON.parse(JSON.stringify(spine)))
    expect(parsed.other_requirements[0].statement_vi).toBeUndefined()
    expect(parsed.other_requirements[1].statement_vi).toBe("Ai khoá tài khoản?")
  })
})

describe("messages[].type / context (P07)", () => {
  it("Spine cũ không có type / context vẫn hợp lệ; có thì giữ; loại lạ bị từ chối", () => {
    const spine = createEmptySpine({ name: "MSG" })
    spine.messages = [
      { id: "M01", code: "AUTH-001", text: "The code is incorrect.", function_ids: [] },
      { id: "M02", code: "BOOK-001", text: "Your booking is confirmed.", function_ids: [], type: "success", context: "After a booking is saved" }
    ]
    const parsed = spineSchema.parse(JSON.parse(JSON.stringify(spine)))
    expect(parsed.messages[0].type).toBeUndefined()
    expect(parsed.messages[1]).toMatchObject({ type: "success", context: "After a booking is saved" })
    const bad = JSON.parse(JSON.stringify(spine))
    bad.messages[0].type = "toast"
    expect(spineSchema.safeParse(bad).success).toBe(false)
  })
})

describe("assumptions[].statement_vi (FLF-221)", () => {
  const assumption = {
    id: "AS1",
    path: "project.stakes",
    statement: "Internal tool only",
    rationale: "User said it is for the team",
    origin_step_id: "B-0.1",
    status: "unconfirmed" as const,
    confirmed_at: null
  }

  it("Spine cũ không có statement_vi vẫn hợp lệ; có thì giữ nguyên qua round-trip", () => {
    const legacy = createEmptySpine({ name: "Old" })
    legacy.assumptions = [assumption]
    expect(spineSchema.parse(legacy).assumptions[0].statement_vi).toBeUndefined()

    const bilingual = createEmptySpine({ name: "New" })
    bilingual.assumptions = [{ ...assumption, statement_vi: "Chỉ dùng nội bộ" }]
    const parsed = spineSchema.parse(JSON.parse(JSON.stringify(bilingual)))
    expect(parsed.assumptions[0]).toMatchObject({ statement: "Internal tool only", statement_vi: "Chỉ dùng nội bộ" })
  })

  it("statement_vi rỗng bị từ chối", () => {
    const spine = createEmptySpine({ name: "X" })
    spine.assumptions = [{ ...assumption, statement_vi: "" }]
    expect(spineSchema.safeParse(spine).success).toBe(false)
  })

  it("rationale_vi: Spine cũ không có vẫn hợp lệ; có thì giữ nguyên; rỗng bị từ chối", () => {
    const legacy = createEmptySpine({ name: "Old" })
    legacy.assumptions = [assumption]
    expect(spineSchema.parse(legacy).assumptions[0].rationale_vi).toBeUndefined()

    const bilingual = createEmptySpine({ name: "New" })
    bilingual.assumptions = [{ ...assumption, rationale_vi: "User nói công cụ dành cho nhóm" }]
    expect(spineSchema.parse(JSON.parse(JSON.stringify(bilingual))).assumptions[0]).toMatchObject({
      rationale: "User said it is for the team",
      rationale_vi: "User nói công cụ dành cho nhóm"
    })

    const empty = createEmptySpine({ name: "X" })
    empty.assumptions = [{ ...assumption, rationale_vi: "" }]
    expect(spineSchema.safeParse(empty).success).toBe(false)
  })
})

describe("baselineSchema - type / doc_version (FLF-171, contract-change mode 1)", () => {
  const legacy = { id: "B1", version: "v1.0", at: AT, snapshot_ref: "650000000000000000000009", checked_at_version: 4, waived_count: 0 }

  it("baseline cũ (trước FLF-171) không có type/doc_version ⇒ đọc ra generated / null", () => {
    const parsed = baselineSchema.parse(legacy)
    expect(parsed.type).toBe("generated")
    expect(parsed.doc_version).toBeNull()
  })

  it("Spine cũ có baselines thiếu field mới vẫn hợp lệ", () => {
    const s = createEmptySpine({ name: "Old" }) as unknown as Record<string, unknown>
    s.baselines = [legacy]
    const result = spineSchema.safeParse(s)
    expect(result.success, result.error?.message).toBe(true)
    expect(result.data?.baselines[0].type).toBe("generated")
  })

  it.each(["imported", "release"] as const)("mode 1: type %s kèm doc_version", (type) => {
    const parsed = baselineSchema.parse({ ...legacy, version: type === "imported" ? "0.0" : "1.0", type, doc_version: type === "imported" ? "0.0" : "1.0" })
    expect(parsed.type).toBe(type)
    expect(parsed.doc_version).toBe(type === "imported" ? "0.0" : "1.0")
  })

  it.each<[string, Record<string, unknown>]>([
    ["type lạ", { type: "draft" }],
    ["doc_version rỗng", { doc_version: "" }]
  ])("từ chối %s", (_label, patch) => {
    expect(baselineSchema.safeParse({ ...legacy, ...patch }).success).toBe(false)
  })

  it("snapshot baseline cũ trong collection baselines vẫn parse được", () => {
    const parsed = baselineSnapshotSchema.parse({ projectId: "650000000000000000000001", version: "v1.0", at: AT, checked_at_version: 1, waived_count: 0, snapshot: createEmptySpine({ name: "Old" }) })
    expect(parsed.type).toBe("generated")
    expect(parsed.doc_version).toBeNull()
  })
})

describe("mode 1 v2 - steps skipped + custom_sections (FLF-182, contract-change)", () => {
  const custom = {
    id: "CS01",
    heading: "Phụ lục A - Biên bản họp",
    level: 1,
    source: "import" as const,
    blocks: [
      { kind: "paragraph" as const, text: "Họp ngày 12/09", rows: null, image_ref: null },
      { kind: "table" as const, text: "", rows: [["Ngày", "Nội dung"], ["12/09", "Chốt phạm vi"]], image_ref: null },
      { kind: "image" as const, text: "Sequence diagram", rows: null, image_ref: "media/image3.png" }
    ]
  }

  it("Spine cũ không có custom_sections ⇒ đọc ra []", () => {
    const s = createEmptySpine({ name: "Old" }) as unknown as Record<string, unknown>
    delete s.custom_sections
    expect(spineSchema.parse(s).custom_sections).toEqual([])
  })

  it("nhận step skipped và mục riêng đủ loại khối", () => {
    const s = createEmptySpine({ name: "Lumen" })
    s.steps = [{ id: "B-0.1", status: "skipped", first_seq: null, last_seq: null, accepted_at: null }]
    s.custom_sections = [custom]
    const result = spineSchema.safeParse(s)
    expect(result.success, result.error?.message).toBe(true)
  })

  it.each<[string, Record<string, unknown>]>([
    ["kind khối lạ", { blocks: [{ kind: "chart", text: "", rows: null, image_ref: null }] }],
    ["level ngoài 1–9", { level: 0 }],
    ["source lạ", { source: "ai" }],
    ["khối thiếu image_ref (strict)", { blocks: [{ kind: "paragraph", text: "x", rows: null }] }]
  ])("từ chối mục riêng: %s", (_label, patch) => {
    const s = createEmptySpine({ name: "Lumen" })
    s.custom_sections = [{ ...custom, ...patch } as never]
    expect(spineSchema.safeParse(s).success).toBe(false)
  })

  it("từ chối step status lạ", () => {
    const s = createEmptySpine({ name: "Lumen" })
    s.steps = [{ id: "B-0.1", status: "hidden" as never, first_seq: null, last_seq: null, accepted_at: null }]
    expect(spineSchema.safeParse(s).success).toBe(false)
  })
})

describe("changeSchema / usageSchema", () => {
  const change: Change = {
    projectId: "650000000000000000000001",
    seq: 1,
    txn: "txn-1",
    op: "set",
    path: "actors[id=A01].name",
    before: null,
    value: "Student",
    reason: null,
    at: AT,
    by: "650000000000000000000002",
    step_id: "S-2.1"
  }
  const usage: Usage = {
    projectId: "650000000000000000000001",
    userId: "650000000000000000000002",
    step_id: "S-2.1",
    call_kind: "draft",
    attempt: 1,
    tokens_in: 1200,
    tokens_out: 300,
    cost: 2,
    state: "reserved",
    expires_at: AT,
    logId: null
  }

  it("change và usage hợp lệ", () => {
    expect(changeSchema.safeParse(change).success).toBe(true)
    expect(usageSchema.safeParse(usage).success).toBe(true)
  })

  it("từ chối change seq < 1 và usage state sai", () => {
    expect(changeSchema.safeParse({ ...change, seq: 0 }).success).toBe(false)
    expect(usageSchema.safeParse({ ...usage, state: "pending" }).success).toBe(false)
  })
})

describe("fixture Spine của T02", () => {
  const fixturesDir = path.join(path.dirname(getAssetsRoot()), "fixtures")
  const fixtureFiles = fs.existsSync(fixturesDir)
    ? fs
        .readdirSync(fixturesDir, { recursive: true, encoding: "utf8" })
        .filter((file) => /spine.*\.json$/i.test(path.basename(file)))
    : []

  // T02 chưa merge thì bỏ qua; khi có fixture, mọi file spine*.json phải parse được
  it.skipIf(fixtureFiles.length === 0)("mọi fixtures/**/spine*.json parse qua spineSchema", () => {
    for (const file of fixtureFiles) {
      const raw: unknown = JSON.parse(fs.readFileSync(path.join(fixturesDir, file), "utf8"))
      const result = spineSchema.safeParse(raw)
      expect(result.success, `${file}: ${result.error?.message}`).toBe(true)
    }
  })
})

describe("JSON Schema", () => {
  it("có đủ field gốc và cấm key lạ", () => {
    const schema = toJsonSchema()
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema")
    expect(schema.additionalProperties).toBe(false)
    expect(Object.keys(schema.properties as object)).toEqual(Object.keys(spineSchema.shape))
  })

  it("assets/schema/srs-spine.schema.json khớp schema hiện tại (chạy npm run schema:export)", () => {
    const file = path.join(getAssetsRoot(), "schema", "srs-spine.schema.json")
    expect(fs.existsSync(file), `Thiếu ${file}`).toBe(true)
    const onDisk = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n")
    expect(onDisk).toBe(serializeJsonSchema())
  })
})

describe("FLF-365 - Spine thêm references / verifications / release (chỉ thêm)", () => {
  it("Spine cũ không có field mới ⇒ parse được, mảng mới = []; giá trị mới hợp lệ được nhận", () => {
    const old = createEmptySpine({ name: "Lumen", domain: "E-learning" }) as Partial<Spine>
    delete old.references
    delete old.verifications
    const parsed = spineSchema.parse(old)
    expect(parsed.references).toEqual([])
    expect(parsed.verifications).toEqual([])
    const withNew = spineSchema.parse({
      ...createEmptySpine({ name: "Lumen", domain: "E-learning" }),
      references: [{ id: "REF-01", title: "ISO/IEC/IEEE 29148:2018", kind: "normative" }],
      verifications: [{ id: "VER-01", requirement_id: "NFR-01", method: "test", artifact: "TC-NFR-01", status: "not run" }]
    })
    expect(withNew.references[0].kind).toBe("normative")
    expect(() => spineSchema.parse({ ...createEmptySpine({ name: "x", domain: "y" }), verifications: [{ id: "VER-01", requirement_id: "F-01", method: "guess" }] })).toThrow()
  })
})
