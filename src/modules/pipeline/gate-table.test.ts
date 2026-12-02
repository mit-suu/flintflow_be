import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { spineSchema } from "../spine/spine.schema.js"
import type { Spine } from "../spine/spine.types.js"
import { gateTableOf, MAX_TABLE_ROWS } from "./gate-table.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE: Spine = spineSchema.parse(
  JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../fixtures/spine-fixture-19-screens.json"), "utf8"))
)

describe("gateTableOf", () => {
  it("BUG-20: S-9.4 hiện bảng MoSCoW, xếp Must trước và nói rõ mục chưa được xếp hạng", () => {
    const spine: Spine = {
      ...FIXTURE,
      functions: FIXTURE.functions.slice(0, 3).map((f, i) => ({ ...f, priority: i === 0 ? null : i === 1 ? "could" : "must" })),
      nfrs: FIXTURE.nfrs.slice(0, 1).map((n) => ({ ...n, priority: "should" as const }))
    }
    const table = gateTableOf(spine, "S-9.4")!
    expect(table.title_vi).toContain("MoSCoW")
    expect(table.columns).toEqual(["Mã", "Loại", "Tên", "Ưu tiên"])
    expect(table.rows.map((r) => r[3])).toEqual(["Must", "Should", "Could", "- chưa xếp"])
    expect(table.truncated).toBe(0)
  })

  it("bảng ở gate là bản thu gọn: cắt bớt và nói còn bao nhiêu dòng", () => {
    const table = gateTableOf(FIXTURE, "S-9.4")!
    expect(table.rows.length).toBe(MAX_TABLE_ROWS)
    expect(table.truncated).toBe(FIXTURE.functions.length + FIXTURE.nfrs.length - MAX_TABLE_ROWS)
  })

  it("S-4.3 hiện ma trận quyền: mỗi màn một dòng, mỗi vai trò một cột", () => {
    const table = gateTableOf(FIXTURE, "S-4.3")!
    expect(table.columns.slice(0, 2)).toEqual(["Mã màn", "Màn hình"])
    expect(table.columns).toHaveLength(2 + FIXTURE.roles.length)
    const first = table.rows[0]
    expect(first).toHaveLength(table.columns.length)
    expect(first.slice(2).every((cell) => typeof cell === "string")).toBe(true)
  })

  it("step không sinh bảng thì không có bảng", () => {
    expect(gateTableOf(FIXTURE, "S-3.1")).toBeNull()
  })
})

describe("gateTableOf - S-1.1 bảng Brief của bạn | Bản đưa vào SRS", () => {
  const entry = (id: string, topic: string, content: string) => ({
    id,
    topic,
    content,
    content_en: content,
    target_section: "fixed:1",
    captured_at: "2026-09-30T00:00:00.000Z"
  })

  it("ghép tầm nhìn và từng mục tiêu theo thứ tự; thiếu bên nào ⇒ dấu gạch", () => {
    const spine: Spine = {
      ...FIXTURE,
      addendum: [entry("AD1", "vision", "Giúp bệnh nhân đặt lịch online"), entry("AD2", "goals", "Giảm cuộc gọi"), entry("AD3", "goals", "Rút thời gian đặt lịch")],
      project: { ...FIXTURE.project, vision: "Patients book visits online.", goals: ["Reduce phone calls"] }
    }
    const table = gateTableOf(spine, "S-1.1")!
    expect(table.columns).toEqual(["Mục", "Brief của bạn", "Bản đưa vào SRS"])
    expect(table.rows).toEqual([
      ["Tầm nhìn", "Giúp bệnh nhân đặt lịch online", "Patients book visits online."],
      ["Mục tiêu 1", "Giảm cuộc gọi", "Reduce phone calls"],
      ["Mục tiêu 2", "Rút thời gian đặt lịch", "-"]
    ])
    expect(table.truncated).toBe(0)
  })

  it("FLF-509: KPI hiện ngay dưới mục tiêu của nó, ghi rõ AI đề xuất hay người dùng nêu; KPI mồ côi không hiện", () => {
    const spine: Spine = {
      ...FIXTURE,
      addendum: [],
      project: {
        ...FIXTURE.project,
        vision: "V.",
        goals: ["Reduce calls", "Faster booking"],
        goal_kpis: [
          { goal: "Faster booking", statement: "Booking under 2 minutes by Q2", source: "user" },
          { goal: "Reduce calls", statement: "Calls drop 50% within 3 months", source: "ai" },
          { goal: "Gone", statement: "x", source: "ai" }
        ]
      }
    }
    expect(gateTableOf(spine, "S-1.1")!.rows).toEqual([
      ["Tầm nhìn", "-", "V."],
      ["Mục tiêu 1", "-", "Reduce calls"],
      ["Mục tiêu 2", "-", "Faster booking"],
      ["KPI của mục tiêu 1", "AI đề xuất", "Calls drop 50% within 3 months"],
      ["KPI của mục tiêu 2", "Bạn đã nêu", "Booking under 2 minutes by Q2"]
    ])
  })

  it("dự án cũ không có addendum lõi ⇒ cột Brief là dấu gạch, cột SRS vẫn hiện", () => {
    const spine: Spine = { ...FIXTURE, addendum: [], project: { ...FIXTURE.project, vision: "Old vision.", goals: ["Old goal"] } }
    expect(gateTableOf(spine, "S-1.1")!.rows).toEqual([
      ["Tầm nhìn", "-", "Old vision."],
      ["Mục tiêu 1", "-", "Old goal"]
    ])
  })
})
