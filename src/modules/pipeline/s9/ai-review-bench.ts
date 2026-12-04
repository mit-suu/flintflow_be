/**
 * Bộ đo cài lỗi cho S-9.2 (FLF-528, plan phase 9): áp lỗi mâu thuẫn cài sẵn và câu đối chứng vào một Spine mẫu, rồi chấm cờ
 * mà lượt kiểm AI trả về. Hàm thuần (không DB, không model): harness `test/e2e-ai/ai-review-bench.e2e.test.ts` gọi provider thật.
 *
 * Bắt được = có cờ `ai_review` mở, `target_id` thuộc `expect_ids` (hoặc `section_id` kết thúc bằng `:<id>`). Cờ đỏ đúng
 * (precision) = cờ đỏ trúng một lỗi cài sẵn / mọi cờ đỏ lượt đó. Cờ đỏ trúng câu đối chứng = báo nhầm.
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

const hits = (flag: Pick<Flag, "target_id" | "section_id">, ids: readonly string[]): boolean =>
  ids.some((id) => flag.target_id === id || flag.section_id.endsWith(`:${id}`))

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
  const caughtRed = bench.seeds.filter((s) => red.some((f) => hits(f, s.expect_ids))).map((s) => s.id)
  const caughtYellowOnly = bench.seeds.filter((s) => !caughtRed.includes(s.id) && yellow.some((f) => hits(f, s.expect_ids))).map((s) => s.id)
  const cross = bench.seeds.filter((s) => s.cross_batch)
  const redCorrect = red.filter((f) => bench.seeds.some((s) => hits(f, s.expect_ids))).length
  return {
    caught_red: caughtRed,
    caught_yellow_only: caughtYellowOnly,
    missed: bench.seeds.filter((s) => !caughtRed.includes(s.id) && !caughtYellowOnly.includes(s.id)).map((s) => s.id),
    recall_red: ratio(caughtRed.length, bench.seeds.length),
    recall_red_cross_batch: ratio(cross.filter((s) => caughtRed.includes(s.id)).length, cross.length),
    red_total: red.length,
    red_correct: redCorrect,
    precision_red: ratio(redCorrect, red.length),
    decoy_red: bench.decoys.filter((d) => red.some((f) => hits(f, d.ids))).map((d) => d.id),
    suspected_total: yellow.filter((f) => f.lens && ["decision_conflict", "assumption_conflict", "requirement_conflict", "fr_nfr_conflict", "source_conflict", "security_risk"].includes(f.lens)).length
  }
}
