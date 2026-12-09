/**
 * Lượt thay đổi trước baseline (business-flow mục 2 "Xem thay đổi trước baseline", UC-93).
 *
 * Gom log `changes` thành các **lượt** người đọc được, tính lúc đọc (không lưu gì mới):
 *
 * | Lượt          | Nguồn                                                                                     |
 * | `step`        | mọi txn liên tiếp cùng `step_id` (kể cả txn revert của resume / regenerate cùng step)      |
 * | `edit`        | một txn `step_id = null` do người dùng ghi (`actorOfChanges` ⇒ `edit`)                     |
 * | `undo`        | một txn hoàn tác (`op: revert`, `step_id = null`); lượt bị nó đảo đánh `undone`            |
 * | `system`      | txn của máy có thay đổi nội dung ròng; txn import sau txn seed ⇒ `import_review` (AI rà soát) |
 * | `cr`          | txn của change request (hiếm trước baseline)                                              |
 *
 * Txn seed của import (txn `by: "import"` đầu tiên có nội dung) là **mốc so với file tải lên**, không phải một lượt.
 * Mỗi lượt chỉ giữ **hiệu lực ròng**: mỗi path so `before` đầu với `value` cuối, bằng nhau thì bỏ; lượt không còn gì thì
 * không trả. Gốc sổ sách (`steps`, `flags`, `diagrams`…) không phải nội dung tài liệu nên bị lọc.
 */

import { isDeepStrictEqual } from "node:util"
import type { Change, Spine } from "./spine.types.js"
import type { SpineWriteSource } from "../../shared/realtime/project-events.js"
import type { ChangeSummary } from "../pipeline/pipeline.dto.js"
import { actorOfChanges, sectionsOfChanges } from "./spine-written-event.js"
import { NFR_SECTION_BY_CATEGORY } from "./section-registry.js"
import { parsePath } from "./path-resolver.js"
import { BOOKKEEPING_ROOTS, summarizeChanges } from "../pipeline/change-summary.js"
import { SYSTEM_ONLY_ROOTS } from "./undo.service.js"
import { parseStepId, phaseOf } from "../pipeline/step-registry.js"

export const IMPORT_ACTOR = "import"

/** `Revert seq 42` — reason `op-engine.invertChange` ghi cho mỗi change nghịch đảo. */
const REVERT_REASON_RE = /^Revert seq (\d+)$/

export interface NetChange {
  seq: number
  op: string
  path: string
  before: unknown
  value: unknown
  at: string
}

export interface ChangeTurn {
  turn_id: string
  kind: SpineWriteSource
  /** `system` của import sau txn seed: AI rà soát / đọc lại lúc nhập file. */
  import_review: boolean
  step_id: string | null
  /** Giai đoạn của step; lượt không thuộc step mang giai đoạn của step gần nhất trước nó. */
  phase: string | null
  /** Màn của vòng S-5 (`S-5.x@S07` ⇒ `S07`). */
  loop_key: string | null
  started_at: string
  at: string
  /** User id; `null` với lượt của máy / CR. */
  by: string | null
  cr_id: string | null
  txns: string[]
  sections: string[]
  counts: { added: number; changed: number; removed: number }
  summary: ChangeSummary[]
  undone: boolean
}

export interface ChangeTurnsResult {
  turns: ChangeTurn[]
  /** Lúc đọc xong file (txn seed của import); `null` khi dự án không nhập file. */
  import_seed_at: string | null
  /** Mọi mục đã đổi sau txn seed (lượt hoàn tác và lượt đã bị hoàn tác không tính). */
  sections_since_import: string[]
}

interface Built extends ChangeTurn {
  raw: Change[]
}

/** Gốc không phải nội dung tài liệu: sổ sách của runner hợp gốc do máy ghi (vẽ sơ đồ, cờ, baseline). */
const NON_CONTENT_ROOTS: ReadonlySet<string> = new Set([...BOOKKEEPING_ROOTS, ...SYSTEM_ONLY_ROOTS])

const rootOf = (path: string): string | null => {
  try {
    return parsePath(path)[0].key
  } catch {
    return null
  }
}

const isContent = (c: Pick<Change, "path">): boolean => {
  const root = rootOf(c.path)
  return root !== null && !NON_CONTENT_ROOTS.has(root)
}

/** Hiệu lực ròng theo path, giữ thứ tự xuất hiện đầu tiên. */
export const netChanges = (changes: readonly Change[]): NetChange[] => {
  const byPath = new Map<string, { first: Change; last: Change }>()
  for (const c of changes) {
    const hit = byPath.get(c.path)
    if (hit) hit.last = c
    else byPath.set(c.path, { first: c, last: c })
  }
  const out: NetChange[] = []
  for (const { first, last } of byPath.values()) {
    if (first !== last && isDeepStrictEqual(first.before ?? null, last.value ?? null)) continue
    const op = first.op === "add" ? "add" : last.op === "remove" ? "remove" : first.op === "revert" ? "set" : first.op
    out.push({ seq: first.seq, op, path: first.path, before: first.before, value: last.value, at: last.at })
  }
  return out
}

/**
 * Field chỉ in thành một cột (bảng §4 cố ý không gắn mục để không làm mục `stale`): priority (MoSCoW S-9.4),
 * `project.form_factor`. Bảng này **chỉ để tô / liệt kê** trong danh sách thay đổi, không đi vào staleness / cờ / CR.
 */
const displaySections = (spine: Spine, path: string): string[] => {
  let segments
  try {
    segments = parsePath(path)
  } catch {
    return []
  }
  const [root, second] = segments
  const id = root.selector?.kind === "match" ? (root.selector.pairs.find(([k]) => k === "id")?.[1] ?? null) : null
  const field = second?.key ?? null
  if (root.key === "functions" && id && field === "priority") return [`function:${id}`]
  if (root.key === "nfrs" && id && field === "priority") {
    const nfr = spine.nfrs.find((n) => n.id === id)
    return nfr ? [NFR_SECTION_BY_CATEGORY[nfr.category]] : []
  }
  if (root.key === "project" && field === "form_factor") return ["slot:platforms"]
  return []
}

const sectionsOf = (spine: Spine, net: readonly NetChange[]): string[] => {
  const out = new Set(sectionsOfChanges(spine, [...net]))
  for (const c of net) for (const id of displaySections(spine, c.path)) out.add(id)
  return [...out]
}

const phaseOfStep = (stepId: string): string | null => {
  try {
    return phaseOf(stepId)
  } catch {
    return null
  }
}

const groupByTxn = (changes: readonly Change[]): Change[][] => {
  const groups: Change[][] = []
  for (const c of changes) {
    const last = groups[groups.length - 1]
    if (last && last[0].txn === c.txn) last.push(c)
    else groups.push([c])
  }
  return groups
}

/** Mốc baseline đầu tiên: lượt chỉ tính trước nó. */
const firstBaselineAt = (spine: Spine): string | null =>
  spine.baselines.map((b) => b.at).sort()[0] ?? null

/** Hàm thuần: `changes` theo seq tăng dần, `spine` hiện tại. */
export const buildChangeTurns = (changes: readonly Change[], spine: Spine): ChangeTurnsResult => {
  const cutoff = firstBaselineAt(spine)
  const before = cutoff ? changes.filter((c) => c.at < cutoff) : changes
  const built: Built[] = []
  let seedAt: string | null = null
  let lastPhase: string | null = null

  for (const group of groupByTxn(before)) {
    const content = group.filter(isContent)
    if (!content.length) continue
    const actor = actorOfChanges(group)
    const by = group[0].by
    const stepId = group.find((c) => c.step_id)?.step_id ?? null

    if (by === IMPORT_ACTOR && seedAt === null) {
      seedAt = group[group.length - 1].at
      continue
    }

    // Txn revert cùng step (resume / regenerate) thuộc lượt step, không phải "Hoàn tác"
    const kind: SpineWriteSource = stepId && actor.user_id ? "step" : actor.source
    const prev = built[built.length - 1]
    if (kind === "step" && prev?.kind === "step" && prev.step_id === stepId && prev.by === actor.user_id) {
      prev.txns.push(group[0].txn)
      prev.at = group[group.length - 1].at
      prev.raw.push(...content)
      continue
    }

    if (stepId) lastPhase = phaseOfStep(stepId) ?? lastPhase
    built.push({
      turn_id: `t${group[0].seq}`,
      kind,
      import_review: by === IMPORT_ACTOR,
      step_id: stepId,
      phase: stepId ? phaseOfStep(stepId) : lastPhase,
      loop_key: stepId ? parseStepId(stepId).loop : null,
      started_at: group[0].at,
      at: group[group.length - 1].at,
      by: actor.user_id,
      cr_id: actor.cr_id,
      txns: [group[0].txn],
      sections: [],
      counts: { added: 0, changed: 0, removed: 0 },
      summary: [],
      undone: false,
      raw: content
    })
  }

  const turns: Built[] = []
  for (const turn of built) {
    const net = netChanges(turn.raw)
    if (!net.length) continue
    const summary = summarizeChanges(net, spine)
    turns.push({
      ...turn,
      sections: sectionsOf(spine, net),
      summary,
      counts: {
        added: summary.filter((s) => s.kind === "add").length,
        changed: summary.filter((s) => s.kind === "update").length,
        removed: summary.filter((s) => s.kind === "remove").length
      }
    })
  }

  // Hoàn tác đảo cả một txn (`Revert seq N`). Lượt gộp nhiều txn của một step chỉ là "đã hoàn tác" khi bỏ các txn bị đảo
  // đi thì lượt không còn đổi ròng gì; hoàn tác một phần ⇒ lượt vẫn hiện, mục còn đổi tính theo phần còn lại.
  const txnOfSeq = new Map(before.map((c) => [c.seq, c.txn]))
  const revertedTxns = new Set<string>()
  for (const turn of built.filter((t) => t.kind === "undo")) {
    for (const c of turn.raw) {
      const txn = txnOfSeq.get(Number(REVERT_REASON_RE.exec(c.reason ?? "")?.[1]))
      if (txn && !turn.txns.includes(txn)) revertedTxns.add(txn)
    }
  }
  const sinceImport = new Set<string>()
  for (const t of turns) {
    if (t.kind === "undo") continue
    const remaining = t.txns.some((txn) => revertedTxns.has(txn)) ? netChanges(t.raw.filter((c) => !revertedTxns.has(c.txn))) : null
    if (remaining !== null && remaining.length === 0) t.undone = true
    if (seedAt && !t.undone) for (const id of remaining ? sectionsOf(spine, remaining) : t.sections) sinceImport.add(id)
  }

  return {
    turns: turns.map(({ raw: _raw, ...t }) => t),
    import_seed_at: seedAt,
    sections_since_import: [...sinceImport]
  }
}

/** Change ròng của một lượt (`null` khi không có lượt đó). */
export const changesOfTurn = (changes: readonly Change[], spine: Spine, turnId: string): NetChange[] | null => {
  const turns = buildChangeTurns(changes, spine).turns
  const turn = turns.find((t) => t.turn_id === turnId)
  if (!turn) return null
  const txns = new Set(turn.txns)
  return netChanges(changes.filter((c) => txns.has(c.txn) && isContent(c)))
}

