import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { spineSchema } from "../../spine/spine.schema.js"
import { usecaseActorNoPermission } from "../../spine/deterministic-check.js"
import type { Flag } from "../../spine/spine.types.js"
import { buildBenchSpine, scoreBenchRun, type BenchFile } from "./ai-review-bench.js"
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
})
