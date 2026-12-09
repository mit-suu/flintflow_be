/**
 * Bộ đo cài lỗi cho S-9.2 (FLF-528, plan phase 9): áp lỗi mâu thuẫn cài sẵn và câu đối chứng vào một Spine mẫu, rồi chấm cờ
 * mà lượt kiểm AI trả về. Hàm thuần (không DB, không model): harness `test/e2e-ai/ai-review-bench.e2e.test.ts` gọi provider thật.
 *
 * Bắt được = có cờ `ai_review` mở, `target_id` thuộc `expect_ids` (hoặc `section_id` kết thúc bằng `:<id>`), hoặc một câu trích
 * của cờ chứa `expect_quotes` của lỗi: mâu thuẫn với quyết định / giả định / câu hỏi mở không có `target_id` ổn định (model đặt cờ
 * ở phía nào cũng đúng), nên chấm theo câu chữ cài sẵn. Cờ đỏ đúng (precision) = cờ đỏ trúng một lỗi cài sẵn / mọi cờ đỏ lượt đó.
 * Cờ đỏ trúng câu đối chứng mà không trúng lỗi cài sẵn nào = báo nhầm (một phần tử có thể vừa là đích của lỗi vừa nằm trong câu đối chứng).
 */

import type { Flag } from "../../spine/spine.types.js"

export type BenchEdit =
  | { op: "set"; collection: string; id: string; field: string; value: unknown }
  | { op: "set_index"; collection: string; id: string; field: string; index: number; value: string }
  | { op: "push"; collection: string; value: Record<string, unknown> }
  | { op: "set_field_of_validation"; function_id: string; validation_id: string; value: string }

export interface BenchSeed {
  id: string
  kind: string
  cross_batch: boolean
  edits: BenchEdit[]
  expect_ids: string[]
  /** Đoạn chữ cài sẵn: một câu trích của cờ chứa đoạn này (không phân biệt hoa thường) cũng tính là bắt được. */
  expect_quotes?: string[]
}

export interface BenchCodeSeed {
  id: string
  rule_id: string
  edits: BenchEdit[]
  expect_target: string
}

export interface BenchDecoy {
  id: string
  edits: BenchEdit[]
  ids: string[]
}

export interface BenchFile {
  description: string
  base: string
  seeds: BenchSeed[]
  code_seeds?: BenchCodeSeed[]
  decoys: BenchDecoy[]
}

type Raw = Record<string, unknown>

const byId = (raw: Raw, collection: string, id: string): Raw => {
  const list = raw[collection]
  if (!Array.isArray(list)) throw new Error(`bench: không có mảng ${collection}`)
  const item = (list as Raw[]).find((x) => x.id === id)
  if (!item) throw new Error(`bench: không có ${collection}[id=${id}]`)
  return item
}

/** Áp lần lượt các sửa đổi lên bản Spine thô (JSON trước `spineSchema.parse`). Phần tử / chỉ số không có ⇒ ném, để bộ đo không âm thầm lệch. */
export const applyBenchEdits = (raw: Raw, edits: readonly BenchEdit[]): void => {
  for (const e of edits) {
    if (e.op === "push") {
      const list = (raw[e.collection] ??= []) as unknown[]
      list.push(structuredClone(e.value))
    } else if (e.op === "set") {
      byId(raw, e.collection, e.id)[e.field] = structuredClone(e.value)
    } else if (e.op === "set_index") {
      const arr = byId(raw, e.collection, e.id)[e.field]
      if (!Array.isArray(arr) || e.index >= arr.length) throw new Error(`bench: ${e.collection}[id=${e.id}].${e.field}[${e.index}] không có`)
      arr[e.index] = e.value
    } else {
      const fn = byId(raw, "functions", e.function_id)
      const v = (fn.validations as Raw[] | undefined)?.find((x) => x.id === e.validation_id)
      if (!v) throw new Error(`bench: không có validation ${e.validation_id}`)
      v.statement = e.value
    }
  }
}

/** Spine thô sau khi áp mọi lỗi cài sẵn (cả luật Code) và câu đối chứng. */
export const buildBenchSpine = (base: Raw, bench: BenchFile): Raw => {
  const raw = structuredClone(base)
  for (const s of bench.seeds) applyBenchEdits(raw, s.edits)
  for (const s of bench.code_seeds ?? []) applyBenchEdits(raw, s.edits)
  for (const d of bench.decoys) applyBenchEdits(raw, d.edits)
  return raw
}

type Hittable = Pick<Flag, "target_id" | "section_id" | "quotes">

const hits = (flag: Hittable, ids: readonly string[]): boolean =>
  ids.some((id) => flag.target_id === id || flag.section_id.endsWith(`:${id}`))

const hitsSeed = (flag: Hittable, seed: Pick<BenchSeed, "expect_ids" | "expect_quotes">): boolean => {
  if (hits(flag, seed.expect_ids)) return true
  const quotes = (flag.quotes ?? []).map((q) => q.toLowerCase())
  return (seed.expect_quotes ?? []).some((text) => quotes.some((q) => q.includes(text.toLowerCase())))
}

export interface BenchRunScore {
  /** Lỗi cài sẵn bắt được bằng cờ đỏ. */
  caught_red: string[]
  /** Lỗi cài sẵn chỉ bắt được bằng cờ vàng (hạ vàng vì thiếu / trượt kiểm phía kia). */
  caught_yellow_only: string[]
  missed: string[]
  recall_red: number
  recall_red_cross_batch: number
  red_total: number
  red_correct: number
  precision_red: number
  /** Cờ đỏ trúng câu đối chứng (báo nhầm). */
  decoy_red: string[]
  suspected_total: number
}

const ratio = (a: number, b: number): number => (b === 0 ? 1 : Math.round((a / b) * 1000) / 1000)

/** Chấm một lượt từ danh sách cờ `ai_review` còn mở sau lượt kiểm. */
export const scoreBenchRun = (flags: readonly Flag[], bench: BenchFile): BenchRunScore => {
  const open = flags.filter((f) => f.rule_id === "ai_review" && f.resolved_at === null)
  const red = open.filter((f) => f.level === "red")
  const yellow = open.filter((f) => f.level === "yellow")
  const caughtRed = bench.seeds.filter((s) => red.some((f) => hitsSeed(f, s))).map((s) => s.id)
  const caughtYellowOnly = bench.seeds.filter((s) => !caughtRed.includes(s.id) && yellow.some((f) => hitsSeed(f, s))).map((s) => s.id)
  const cross = bench.seeds.filter((s) => s.cross_batch)
  const redCorrect = red.filter((f) => bench.seeds.some((s) => hitsSeed(f, s))).length
  return {
    caught_red: caughtRed,
    caught_yellow_only: caughtYellowOnly,
    missed: bench.seeds.filter((s) => !caughtRed.includes(s.id) && !caughtYellowOnly.includes(s.id)).map((s) => s.id),
    recall_red: ratio(caughtRed.length, bench.seeds.length),
    recall_red_cross_batch: ratio(cross.filter((s) => caughtRed.includes(s.id)).length, cross.length),
    red_total: red.length,
    red_correct: redCorrect,
    precision_red: ratio(redCorrect, red.length),
    decoy_red: bench.decoys.filter((d) => red.some((f) => hits(f, d.ids) && !bench.seeds.some((s) => hitsSeed(f, s)))).map((d) => d.id),
    suspected_total: yellow.filter((f) => f.lens && ["decision_conflict", "assumption_conflict", "requirement_conflict", "fr_nfr_conflict", "source_conflict", "security_risk"].includes(f.lens)).length
  }
}

/** Ngưỡng của bộ đo. Mặc định dựa trên số đo thật 2026-12-09 (recall 0,98, precision 0,92, 29 giây) cộng biên cho dao động giữa các lượt. */
export interface BenchThresholds {
  /** Recall đỏ trung bình tối thiểu (lỗi cài sẵn bị cờ đỏ bắt / tổng lỗi). */
  recall_red_min_avg: number
  /** Recall đỏ tối thiểu của lỗi khác lô (hai phía ở hai lô). */
  recall_red_cross_batch_min_avg: number
  /** Precision cờ đỏ trung bình tối thiểu. */
  precision_red_min_avg: number
  /** Số câu đối chứng bị báo đỏ tối đa trong một lượt bất kỳ. */
  decoy_red_max: number
  /** Thời gian trung bình tối đa của một lượt S-9.2 (ms). */
  ms_max_avg: number
}

export const DEFAULT_BENCH_THRESHOLDS: BenchThresholds = {
  recall_red_min_avg: 0.8,
  recall_red_cross_batch_min_avg: 0.8,
  precision_red_min_avg: 0.8,
  decoy_red_max: 1,
  ms_max_avg: 90_000
}

export interface BenchSummaryForCheck {
  recall_red_avg: number
  recall_red_cross_batch_avg: number
  precision_red_avg: number
  decoy_red_max: number
  ms_avg: number
}

/** Trả danh sách ngưỡng bị vi phạm (rỗng = đạt). Hàm thuần để test không cần provider. */
export const checkBenchThresholds = (summary: BenchSummaryForCheck, t: BenchThresholds = DEFAULT_BENCH_THRESHOLDS): string[] => {
  const failed: string[] = []
  if (summary.recall_red_avg < t.recall_red_min_avg) failed.push(`recall đỏ ${summary.recall_red_avg} < ${t.recall_red_min_avg}`)
  if (summary.recall_red_cross_batch_avg < t.recall_red_cross_batch_min_avg) failed.push(`recall khác lô ${summary.recall_red_cross_batch_avg} < ${t.recall_red_cross_batch_min_avg}`)
  if (summary.precision_red_avg < t.precision_red_min_avg) failed.push(`precision đỏ ${summary.precision_red_avg} < ${t.precision_red_min_avg}`)
  if (summary.decoy_red_max > t.decoy_red_max) failed.push(`báo đỏ nhầm câu đối chứng ${summary.decoy_red_max} > ${t.decoy_red_max}`)
  if (summary.ms_avg > t.ms_max_avg) failed.push(`thời gian ${summary.ms_avg}ms > ${t.ms_max_avg}ms`)
  return failed
}
