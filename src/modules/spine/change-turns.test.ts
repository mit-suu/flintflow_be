import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect } from "vitest"
import { spineSchema } from "./spine.schema.js"
import type { Change, Spine } from "./spine.types.js"
import { buildChangeTurns, changesOfTurn, netChanges } from "./change-turns.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SPINE: Spine = spineSchema.parse(JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../fixtures/spine-fixture-19-screens.json"), "utf8")))

const USER = "64b000000000000000000001"
const OTHER = "64b000000000000000000002"

let seq = 0
const ch = (txn: string, p: Partial<Change> & Pick<Change, "path">): Change => {
  seq++
  return {
    projectId: "p",
    seq,
    txn,
    op: "set",
    before: null,
    value: null,
    reason: null,
    at: new Date(Date.UTC(2026, 11, 1, 0, 0, seq)).toISOString(),
    by: USER,
    step_id: null,
    ...p
  }
}

const reset = (): void => {
  seq = 0
}

describe("netChanges", () => {
  it("cùng path đổi rồi đổi lại ⇒ bỏ; add rồi sửa ⇒ giữ add với giá trị cuối", () => {
    reset()
    const rows = netChanges([
      ch("t1", { path: "actors[id=A01].name", before: "Founder", value: "Owner" }),
      ch("t1", { path: "actors[id=A01].name", before: "Owner", value: "Founder" }),
      ch("t1", { op: "add", path: "glossary[id=G9]", before: null, value: { id: "G9", term: "A" } }),
      ch("t1", { path: "glossary[id=G9]", before: { id: "G9", term: "A" }, value: { id: "G9", term: "B" } })
    ])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ op: "add", path: "glossary[id=G9]", value: { id: "G9", term: "B" } })
  })
})

describe("buildChangeTurns", () => {
  it("gộp txn liên tiếp cùng step (kể cả txn revert của regenerate), lượt không đổi ròng thì không trả", () => {
    reset()
    const changes = [
      ch("a1", { step_id: "S-3.1", path: "actors[id=A01].name", before: "Founder", value: "Owner" }),
      ch("a2", { step_id: "S-3.1", op: "revert", reason: "Revert seq 1", path: "actors[id=A01].name", before: "Owner", value: "Founder" }),
      ch("a3", { step_id: "S-3.1", path: "actors[id=A01].name", before: "Founder", value: "Shop Owner" }),
      ch("a4", { step_id: "S-3.1", path: "steps[id=S-3.1].status", before: "running", value: "accepted" }),
      // Step khác mà cuối cùng không đổi gì
      ch("b1", { step_id: "S-3.2", path: "actors[id=A02].name", before: "Business Analyst", value: "BA" }),
      ch("b2", { step_id: "S-3.2", op: "revert", reason: "Revert seq 5", path: "actors[id=A02].name", before: "BA", value: "Business Analyst" })
    ]
    const { turns } = buildChangeTurns(changes, SPINE)
    expect(turns).toHaveLength(1)
    expect(turns[0]).toMatchObject({ kind: "step", step_id: "S-3.1", phase: "S-3", txns: ["a1", "a2", "a3"], undone: false, by: USER })
    expect(turns[0].counts.changed).toBe(1)
    expect(turns[0].sections.length).toBeGreaterThan(0)
    expect(changesOfTurn(changes, SPINE, turns[0].turn_id)).toEqual([expect.objectContaining({ path: "actors[id=A01].name", before: "Founder", value: "Shop Owner" })])
  })

  it("sửa trực tiếp là lượt riêng; hoàn tác là lượt Hoàn tác và đánh dấu lượt bị đảo", () => {
    reset()
    const changes = [
      ch("e1", { path: "actors[id=A01].name", before: "Founder", value: "Owner" }),
      ch("e2", { by: OTHER, path: "actors[id=A02].name", before: "Business Analyst", value: "BA" }),
      ch("u1", { op: "revert", reason: "Revert seq 2", path: "actors[id=A02].name", before: "BA", value: "Business Analyst" })
    ]
    const { turns } = buildChangeTurns(changes, SPINE)
    expect(turns.map((t) => [t.kind, t.by, t.undone])).toEqual([
      ["edit", USER, false],
      ["edit", OTHER, true],
      ["undo", USER, false]
    ])
  })

  it("hoàn tác một txn trong lượt step gộp ⇒ lượt chưa phải đã hoàn tác, mục tính theo phần còn lại; đảo hết ⇒ đã hoàn tác", () => {
    reset()
    const write = [
      ch("a1", { step_id: "S-3.1", path: "actors[id=A01].name", before: "Founder", value: "Owner" }),
      ch("a2", { step_id: "S-3.1", path: "functions[id=FN001].name", before: "Submit Credentials", value: "Sign In" })
    ]
    const undoA2 = ch("u1", { op: "revert", reason: "Revert seq 2", path: "functions[id=FN001].name", before: "Sign In", value: "Submit Credentials" })
    const partial = buildChangeTurns([...write, undoA2], SPINE).turns
    expect(partial.map((t) => [t.kind, t.undone])).toEqual([
      ["step", false],
      ["undo", false]
    ])
    const undoA1 = ch("u2", { op: "revert", reason: "Revert seq 1", path: "actors[id=A01].name", before: "Owner", value: "Founder" })
    const full = buildChangeTurns([...write, undoA2, undoA1], SPINE).turns
    expect(full[0]).toMatchObject({ kind: "step", undone: true })
  })

  it("lượt của máy chỉ chạm sơ đồ / cờ / con trỏ step ⇒ không trả", () => {
    reset()
    const changes = [
      ch("s1", { by: "system", path: "diagrams[id=D1].png_ref", before: "a", value: "b" }),
      ch("s2", { by: "system", path: "flags[id=F1].status", before: "open", value: "resolved" }),
      ch("s3", { path: "progress.current_step", before: "S-3.1", value: "S-3.2" })
    ]
    expect(buildChangeTurns(changes, SPINE).turns).toEqual([])
  })

  it("priority MoSCoW và form_factor ra mục in chúng (chỉ để hiển thị)", () => {
    reset()
    const changes = [
      ch("p1", { step_id: "S-9.4", path: "functions[id=FN001].priority", before: null, value: "must" }),
      ch("p1", { step_id: "S-9.4", path: "nfrs[id=N01].priority", before: null, value: "should" }),
      ch("f1", { path: "project.form_factor", before: ["responsive_web"], value: ["mobile_app"] })
    ]
    const { turns } = buildChangeTurns(changes, SPINE)
    expect(turns[0].sections).toEqual(expect.arrayContaining(["function:FN001", "fixed:4.1"]))
    expect(turns[1].sections).toContain("slot:platforms")
  })

  it("import: txn seed là mốc, txn import sau đó là AI rà soát lúc nhập file và vào sections_since_import", () => {
    reset()
    const changes = [
      ch("i1", { by: "import", path: "actors[id=A01].name", before: null, value: "Founder" }),
      ch("i2", { by: "import", path: "actors[id=A02].name", before: "Business Analyst", value: "Analyst" }),
      ch("e1", { path: "functions[id=FN001].name", before: "Submit Credentials", value: "Sign In" })
    ]
    const result = buildChangeTurns(changes, SPINE)
    expect(result.import_seed_at).toBe(changes[0].at)
    expect(result.turns.map((t) => [t.kind, t.import_review])).toEqual([
      ["system", true],
      ["edit", false]
    ])
    expect(result.sections_since_import).toEqual(expect.arrayContaining([...result.turns[0].sections, ...result.turns[1].sections]))
  })

  it("chỉ tính lượt trước baseline đầu tiên", () => {
    reset()
    const changes = [
      ch("e1", { path: "actors[id=A01].name", before: "Founder", value: "Owner" }),
      ch("e2", { path: "actors[id=A02].name", before: "Business Analyst", value: "BA" })
    ]
    const spine: Spine = {
      ...SPINE,
      baselines: [{ id: "B1", version: "v1.0", type: "release", doc_version: null, at: changes[1].at, snapshot_ref: "x", checked_at_version: 1, waived_count: 0 }]
    } as Spine
    expect(buildChangeTurns(changes, spine).turns.map((t) => t.txns[0])).toEqual(["e1"])
  })
})
