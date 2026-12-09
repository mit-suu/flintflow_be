/**
 * ai-review-bench.e2e (FLF-528) — bộ đo cài lỗi S-9.2 với PROVIDER THẬT. Chỉ chạy khi `E2E_AI=1`:
 *   E2E_AI=1 BENCH_RUNS=3 npm run test:e2e-ai -- test/e2e-ai/ai-review-bench.e2e.test.ts
 *
 * Mỗi lượt dựng lại từ trạng thái sạch (dự án mới, fixture 19 màn + lỗi cài sẵn + câu đối chứng ở
 * `fixtures/ai-review-bench/fixture-19-seeded.json`), chạy một lượt S-9.2 thật, chấm bằng `scoreBenchRun`.
 * Ghi `test/e2e-ai/results/ai-review-bench-<ISO>.{md,json}`: recall đỏ, recall khác lô, precision, đối chứng, số cờ nghi sai,
 * thời gian, credit. Cuối cùng so với `DEFAULT_BENCH_THRESHOLDS` (recall, precision, câu đối chứng, thời gian): vượt ngưỡng thì test đỏ.
 * Đổi ngưỡng tạm bằng env `BENCH_MIN_RECALL`, `BENCH_MIN_RECALL_CROSS`, `BENCH_MIN_PRECISION`, `BENCH_MAX_DECOY`, `BENCH_MAX_MS`.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it, expect } from "vitest"
import { readFixtureJson, seedFixture } from "../setup.js"

const enabled = process.env.E2E_AI === "1"
const RUNS = Math.max(1, Number(process.env.BENCH_RUNS ?? 3))
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const OUT_DIR = path.resolve(__dirname, "results")

describe.skipIf(!enabled)("bộ đo cài lỗi S-9.2 - provider thật (E2E_AI=1)", () => {
  it(`${RUNS} lượt từ trạng thái sạch`, { timeout: RUNS * 20 * 60_000 }, async () => {
    const { runAiReview } = await import("../../src/modules/pipeline/s9/ai-review.js")
    const { buildBenchSpine, scoreBenchRun, checkBenchThresholds, DEFAULT_BENCH_THRESHOLDS } = await import("../../src/modules/pipeline/s9/ai-review-bench.js")
    const repo = await import("../../src/modules/spine/spine.repository.js")
    const { CreditWallet } = await import("../../src/modules/credits/credit-wallet.model.js")
    type BenchFile = import("../../src/modules/pipeline/s9/ai-review-bench.js").BenchFile

    const bench = readFixtureJson<BenchFile>("ai-review-bench", "fixture-19-seeded.json")
    const runs: Record<string, unknown>[] = []
    for (let i = 0; i < RUNS; i++) {
      const seeded = await seedFixture("full", { balance: 5000, mutate: (raw) => void Object.assign(raw, buildBenchSpine(raw, bench)) })
      const started = Date.now()
      const result = await runAiReview(seeded.projectId, seeded.userId, "quality")
      const ms = Date.now() - started
      const wallet = await CreditWallet.findOne({ organizationId: seeded.orgId }).lean()
      const flags = (await repo.get(seeded.projectId))!.flags
      const score = scoreBenchRun(flags, bench)
      runs.push({ run: i + 1, ms, credits: 5000 - (wallet?.balance ?? 5000), batches: result.batches, opened: result.opened.length, opened_red: result.opened_red.length, downgraded_red: result.downgraded_red, dropped_unquoted: result.dropped_unquoted, ...score })
    }

    const avg = (k: string) => Math.round((runs.reduce((a, r) => a + Number(r[k]), 0) / runs.length) * 1000) / 1000
    const caughtCount = new Map<string, number>()
    for (const r of runs) for (const id of r.caught_red as string[]) caughtCount.set(id, (caughtCount.get(id) ?? 0) + 1)
    const stable = bench.seeds.filter((s) => (caughtCount.get(s.id) ?? 0) * 3 >= runs.length * 2).map((s) => s.id)
    const summary = {
      runs: runs.length,
      recall_red_avg: avg("recall_red"),
      recall_red_min: Math.min(...runs.map((r) => Number(r.recall_red))),
      recall_red_cross_batch_avg: avg("recall_red_cross_batch"),
      precision_red_avg: avg("precision_red"),
      decoy_red_max: Math.max(...runs.map((r) => (r.decoy_red as string[]).length)),
      suspected_avg: avg("suspected_total"),
      ms_avg: avg("ms"),
      credits_avg: avg("credits"),
      seeds_caught_in_2_of_3: stable
    }

    fs.mkdirSync(OUT_DIR, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, "-")
    fs.writeFileSync(path.join(OUT_DIR, `ai-review-bench-${stamp}.json`), JSON.stringify({ summary, runs }, null, 2))
    const lines = [
      `# Bộ đo cài lỗi S-9.2 (${new Date().toISOString()})`,
      "",
      "| Lượt | Recall đỏ | Recall khác lô | Cờ đỏ đúng | Đối chứng báo đỏ | Hạ vàng | Nghi sai | Thời gian (s) | Credit |",
      "|---|---|---|---|---|---|---|---|---|",
      ...runs.map((r) => `| ${r.run} | ${r.recall_red} | ${r.recall_red_cross_batch} | ${r.red_correct}/${r.red_total} | ${(r.decoy_red as string[]).join(", ") || "-"} | ${r.downgraded_red} | ${r.suspected_total} | ${Math.round(Number(r.ms) / 1000)} | ${r.credits} |`),
      "",
      "```json",
      JSON.stringify(summary, null, 2),
      "```"
    ]
    fs.writeFileSync(path.join(OUT_DIR, `ai-review-bench-${stamp}.md`), lines.join("\n"))
    expect(runs).toHaveLength(RUNS)
    const num = (name: string, fallback: number): number => (process.env[name] === undefined ? fallback : Number(process.env[name]))
    const t = DEFAULT_BENCH_THRESHOLDS
    const failed = checkBenchThresholds(summary, {
      recall_red_min_avg: num("BENCH_MIN_RECALL", t.recall_red_min_avg),
      recall_red_cross_batch_min_avg: num("BENCH_MIN_RECALL_CROSS", t.recall_red_cross_batch_min_avg),
      precision_red_min_avg: num("BENCH_MIN_PRECISION", t.precision_red_min_avg),
      decoy_red_max: num("BENCH_MAX_DECOY", t.decoy_red_max),
      ms_max_avg: num("BENCH_MAX_MS", t.ms_max_avg)
    })
    expect(failed, `vượt ngưỡng: ${failed.join("; ")}`).toEqual([])
  })
})
