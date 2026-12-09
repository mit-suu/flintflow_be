import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { spineSchema } from "../../spine/spine.schema.js"
import { usecaseActorNoPermission } from "../../spine/deterministic-check.js"
import type { Flag } from "../../spine/spine.types.js"
import { buildBenchSpine, checkBenchThresholds, DEFAULT_BENCH_THRESHOLDS, scoreBenchRun, type BenchFile } from "./ai-review-bench.js"
import { buildReviewBatches } from "./ai-review.js"

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../../fixtures")
const bench = JSON.parse(fs.readFileSync(path.join(FIX, "ai-review-bench/fixture-19-seeded.json"), "utf8")) as BenchFile
const base = JSON.parse(fs.readFileSync(path.join(FIX, bench.base), "utf8")) as Record<string, unknown>

const flag = (over: Partial<Flag>): Flag => ({
  id: "FL1", level: "red", rule_id: "ai_review", lens: "requirement_conflict", section_id: "fixed:1", target_id: null, message: "m", remediation_step: "S-9.2",
  opened_at_version: 1, resolved_at: null, waived_by_user: false, waive_reason: null, waived_at_version: null, kept_reason: null, kept_by: null, kept_at: null, ...over
})

describe("bộ đo cài lỗi S-9.2", () => {
  it("áp được mọi lỗi + câu đối chứng, Spine vẫn hợp schema; ≥ 40% lỗi khác lô; mọi id đáp án tồn tại", () => {
    const spine = spineSchema.parse(buildBenchSpine(base, bench))
    expect(bench.seeds.length).toBeGreaterThanOrEqual(15)
    expect(bench.decoys).toHaveLength(10)
    expect(bench.seeds.filter((s) => s.cross_batch).length / bench.seeds.length).toBeGreaterThanOrEqual(0.4)
    const ids = new Set(Object.values(spine).flatMap((v) => (Array.isArray(v) ? v.map((x: { id?: string }) => x?.id).filter(Boolean) : [])))
    for (const s of bench.seeds) for (const id of s.expect_ids) expect(ids.has(id), `${s.id}: ${id}`).toBe(true)
    expect(buildReviewBatches(spine, "quality").length).toBeGreaterThan(1)
  })

  it("lỗi luật Code cài sẵn bị luật usecase_actor_no_permission bắt", () => {
    const spine = spineSchema.parse(buildBenchSpine(base, bench))
    const targets = usecaseActorNoPermission(spine).map((c) => c.target_id)
    for (const s of bench.code_seeds ?? []) expect(targets).toContain(s.expect_target)
  })

  it("chấm: đỏ trúng đáp án, vàng-chỉ, trượt, đối chứng, precision", () => {
    const score = scoreBenchRun(
      [
        flag({ id: "A", target_id: "FN001" }),
        flag({ id: "B", section_id: "function:FN029" }),
        flag({ id: "C", level: "yellow", target_id: "FN024", lens: "decision_conflict" }),
        flag({ id: "D", target_id: "N13" }),
        flag({ id: "E", target_id: "FN045", resolved_at: "2026-12-04T00:00:00.000Z" })
      ],
      bench
    )
    expect(score.caught_red).toEqual(["S01", "S02"])
    expect(score.caught_yellow_only).toEqual(["S03"])
    expect(score.missed).toContain("S07")
    expect(score.red_total).toBe(3)
    expect(score.red_correct).toBe(2)
    expect(score.decoy_red).toEqual(["X01"])
    expect(score.suspected_total).toBe(1)
  })

  it("chấm theo câu trích khi cờ không có target_id: lỗi quyết định / giả định", () => {
    const score = scoreBenchRun(
      [
        flag({ id: "A", lens: "decision_conflict", section_id: "fixed:I", quotes: ["Retention period is not yet decided.", "Uploaded source documents and addendum content are kept for 12 months after the project is deleted."] }),
        flag({ id: "B", lens: "assumption_conflict", section_id: "fixed:5.1", quotes: ["Three workspace tabs cover the working modes.", "Release 1.0 gives approvers a separate Review screen next to the workspace."] })
      ],
      bench
    )
    expect(score.caught_red).toEqual(["S04", "S06"])
    expect(score.red_correct).toBe(2)
  })

  it("cờ đỏ trúng cả lỗi cài sẵn lẫn phần tử của câu đối chứng là cờ đúng, không phải báo nhầm", () => {
    const shared: BenchFile = {
      ...bench,
      seeds: [{ id: "S1", kind: "requirement_conflict", cross_batch: false, edits: [], expect_ids: ["FN044"] }],
      decoys: [
        { id: "X1", edits: [], ids: ["FN043", "FN044"] },
        { id: "X2", edits: [], ids: ["FN007"] }
      ]
    }
    const score = scoreBenchRun([flag({ id: "A", target_id: "FN044" }), flag({ id: "B", target_id: "FN007" })], shared)
    expect(score.caught_red).toEqual(["S1"])
    expect(score.red_correct).toBe(1)
    expect(score.decoy_red).toEqual(["X2"])
  })

  it("fixture không còn câu đối chứng trùng đích của lỗi cài sẵn", () => {
    const overlap = bench.decoys.filter((d) => d.ids.some((id) => bench.seeds.some((s) => s.expect_ids.includes(id))))
    expect(overlap.map((d) => d.id)).toEqual([])
  })

  it("ngưỡng: đạt khi số đo trong giới hạn, báo đúng từng ngưỡng bị vượt", () => {
    const ok = { recall_red_avg: 0.978, recall_red_cross_batch_avg: 1, precision_red_avg: 0.921, decoy_red_max: 0, ms_avg: 29_389 }
    expect(checkBenchThresholds(ok)).toEqual([])
    const bad = checkBenchThresholds({ recall_red_avg: 0.5, recall_red_cross_batch_avg: 0.5, precision_red_avg: 0.5, decoy_red_max: 3, ms_avg: DEFAULT_BENCH_THRESHOLDS.ms_max_avg + 1 })
    expect(bad).toHaveLength(5)
    expect(checkBenchThresholds({ ...ok, ms_avg: 120_000 }, { ...DEFAULT_BENCH_THRESHOLDS, ms_max_avg: 150_000 })).toEqual([])
  })
})
