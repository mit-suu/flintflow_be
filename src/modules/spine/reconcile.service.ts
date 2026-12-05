/**
 * reconcile.service.ts
 * ─────────────────────────────────────────────────────────────────
 * Hoà giải **một lượt, thủ công** (UC 6.10, Phases §9.1): user bấm "Hoà giải" một lần cho tất cả section
 * đang `stale`, xem một diff gộp, rồi quyết áp hay không. KHÔNG tự lan toả — đó là điều srs-spine §9
 * cấm; stale chỉ được gỡ khi user đồng ý.
 *
 * Một lượt gồm:
 *   1. Liệt kê section `stale` (hàm tính của T09, không lưu DB).
 *   2. Mỗi section gọi skill của **step sở hữu** nó, với projection đúng field step đó đọc + đúng các
 *      change đã làm nó stale (không nạp cả Spine, không nạp change không liên quan).
 *   3. Gom ops, trả preview diff gộp (`preview_id`).
 *   4. User xác nhận ⇒ áp một transaction, vẽ lại diagram có `source_hash` lệch, đặt section về
 *      `awaiting_reaccept` (step sở hữu → `revision_requested`, gate Accept của T13 xoá cờ này).
 *
 * User từ chối diff ⇒ không gọi lại gì, section vẫn `stale`. Đó là trạng thái hợp lệ.
 *
 * FLF-177 BUG-16: khi model **không đề xuất thay đổi nào** (nội dung vẫn đúng, chỉ là dữ liệu nguồn đã
 * đổi ở chỗ khác), lượt hoà giải cũ trả "Không có thay đổi nào" với nút Xác nhận bị khoá — cờ đỏ
 * `section_stale_at_baseline` ở lại vĩnh viễn và user phải waive. Nay lượt đó vẫn có `preview_id`: user
 * bấm **"Xác nhận không đổi"** để chấp nhận lại section nguyên trạng (step sở hữu được đánh dấu accepted
 * tới seq hiện tại), cờ tự đóng ở lượt quét kế tiếp.
 */

import { randomUUID } from "node:crypto"
import { layoutRenderDeps, renderDiagrams, staleDiagrams } from "../diagram/diagram.service.js"
import { loadRenderContext } from "../diagram/render-context.js"
import type { RenderTarget } from "../diagram/renderers/index.js"
import { projectStep } from "../pipeline/context-projection.js"
import { ActionType, type AiActionInput, type AiActionResult } from "../../shared/ai/ai-action.types.js"
import { executeAiAction } from "../../shared/ai/ai-action.service.js"
import type { LocalizedEntry, OpTransaction } from "../../shared/ai/response-parser.js"
import { documentLanguageForTurn, documentLanguageInput, languagePairOf, type TurnDocumentLanguage } from "../translation/turn-language.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { assertDraftUnlocked } from "./draft-lock.js"
import { expandIndexSelectors } from "./index-selector-fix.js"
import type { ReplyLanguage } from "../../shared/i18n/reply-language.js"
import { accountLocaleOf } from "../user/account-locale.js"
import { TransactionRejectedError, applyTransaction, planTransaction } from "./op-engine.js"
import { labelOf, removedItems } from "../change-request/content-removal.js"
import { elementPathOf, elementValue } from "../change-request/spine-location.js"
import * as repository from "./spine.repository.js"
import { acceptSeqByStep, computeSectionStates, isCancelledAfter, isRerenderOnly, revertPairs } from "./section-status.js"
import { sectionsOfPath, stepsOf } from "./section-registry.js"
import {
  apply as applyChange,
  defaultChangeDeps,
  preview as previewChange,
  type ChangeApplyResult,
  type ChangeDeps,
  type ChangePreviewResult,
  type PlaceConflict
} from "./change.service.js"
import type { Op } from "./op.types.js"
import type { Change, Spine, SpineRecord } from "./spine.types.js"
import { stampAddendum } from "./addendum-stamp.js"

/**
 * Trần an toàn số section hoà giải trong một lượt — mỗi section là một lượt gọi model. FLF-431 (UC-36 AC-36.1, S05-08): một
 * lượt bấm phải ra **một** bản xem trước gộp cho mọi section stale; trần cũ 12 bắt bấm "Viết lại" 3 lần (28 → 13 → 1). Trần
 * này chỉ chặn trường hợp bất thường (dự án rất lớn), không phải số lô.
 */
export const MAX_RECONCILE_SECTIONS = 60

const stripRecord = ({ projectId: _projectId, ...spine }: SpineRecord): Spine => spine

export type ReconcileExecutor = (
  actionType: ActionType,
  input: AiActionInput,
  projectId: string,
  userId: string
) => Promise<AiActionResult<OpTransaction>>

export interface ReconcileDeps extends ChangeDeps {
  reconcileExecutor: ReconcileExecutor
  /** Vẽ lại diagram sau khi áp; test cắm hàm giả để không gọi PlantUML. */
  rerender: (projectId: string, targets: RenderTarget[], userId: string) => Promise<unknown>
}

/**
 * Đủ mọi dep (kể cả `recomputeFlags` của ChangeDeps): nhánh "xác nhận không đổi" gọi thẳng `recomputeFlags`,
 * không đi qua `change.service` — thiếu dep ở đây là lỗi runtime `deps.recomputeFlags is not a function`.
 */
export const defaultReconcileDeps = (): ReconcileDeps => ({
  ...defaultChangeDeps(),
  reconcileExecutor: (actionType, input, projectId, userId) => executeAiAction<OpTransaction>(actionType, input, projectId, userId),
  rerender: (projectId, targets, userId) => renderDiagrams(projectId, targets, { by: userId, step_id: null, deps: layoutRenderDeps() })
})

// ─── section stale và change gây ra nó ───────────────────────────

/**
 * Change đã làm `sectionId` stale: nuôi section đó (3 cột bảng §4) và có `seq` lớn hơn mốc accept của
 * step sở hữu. Cùng định nghĩa với `section-status.ts` — không có luật thứ hai.
 */
export const changesMakingStale = (spine: Spine, changes: readonly Change[], sectionId: string): Change[] => {
  const own = new Set(stepsOf(sectionId, spine))
  const steps = new Map(spine.steps.map((s) => [s.id, s]))
  const accepted = [...own].map((id) => steps.get(id)).filter((s) => s?.status === "accepted")
  if (accepted.length === 0) return []
  // Cùng mốc với `computeSectionStates`: `last_seq` hoặc lượt ghi `accepted_at` gần nhất (FLF-431 — trước chỉ `last_seq`,
  // brief hoà giải kê cả change đã duyệt lại)
  const acceptedAt = acceptSeqByStep(changes)
  const threshold = Math.max(...accepted.map((s) => Math.max(s?.last_seq ?? 0, acceptedAt.get(s?.id ?? "") ?? 0)))

  const pairs = revertPairs(changes)
  const revertedBy = new Set(pairs.values())
  return changes.filter((change) => {
    if (change.seq <= threshold || isCancelledAfter(change.seq, threshold, pairs, revertedBy)) return false
    if (change.step_id !== null && own.has(change.step_id)) return false
    if (isRerenderOnly(change)) return false
    const impact = sectionsOfPath(spine, change.path, change)
    return [...impact.owner, ...impact.reads, ...impact.derived].includes(sectionId)
  })
}

export interface StaleSectionBrief {
  section_id: string
  owner_step: string
  changes: { path: string; before: unknown; value: unknown; reason: string | null }[]
}

/** Section `stale` kèm step sở hữu và các change gây ra — đầu vào của một lượt hoà giải. */
export const staleSections = (spine: Spine, changes: readonly Change[]): StaleSectionBrief[] =>
  computeSectionStates(spine, changes as Change[])
    .filter((s) => s.status === "stale")
    .slice(0, MAX_RECONCILE_SECTIONS)
    .map((section) => ({
      section_id: section.id,
      owner_step: stepsOf(section.id, spine)[0] ?? "",
      changes: changesMakingStale(spine, changes, section.id).map(({ path, before, value, reason }) => ({ path, before, value, reason }))
    }))
    .filter((brief) => brief.owner_step !== "")

// ─── lô ops đề xuất ──────────────────────────────────────────────

/** `preview_id` → section đã gộp vào lô, để sau khi áp đặt đúng những section đó `awaiting_reaccept`. */
const reconciledSections = new Map<string, string[]>()

/** `preview_id` của lượt "không có gì cần đổi" → section user sắp xác nhận nguyên trạng (BUG-16). */
const noChangePreviews = new Map<string, string[]>()

export const clearReconcileState = (): void => {
  reconciledSections.clear()
  noChangePreviews.clear()
}

/**
 * Gọi skill của step sở hữu cho từng section stale, gom ops lại. Step tất định/render (skill null)
 * không gọi model — diagram của nó được vẽ lại bằng code sau khi áp.
 */
const proposeOps = async (
  projectId: string,
  userId: string,
  spine: Spine,
  briefs: readonly StaleSectionBrief[],
  deps: ReconcileDeps,
  replyLanguage?: ReplyLanguage
): Promise<{ ops: Op[]; sections: string[]; localized: LocalizedEntry[]; language: TurnDocumentLanguage | null }> => {
  const ops: Op[] = []
  const sections: string[] = []
  // FLF-265 D16: chữ theo ngôn ngữ tài liệu model trả kèm từng section — gom cùng lô, đi theo preview tới lượt áp
  const localized: LocalizedEntry[] = []
  let language: TurnDocumentLanguage | null | undefined

  for (const brief of briefs) {
    let projection: ReturnType<typeof projectStep>
    try {
      projection = projectStep(spine, brief.owner_step)
    } catch {
      // Step không có trong registry (section của feature/function chưa tới vòng) — bỏ qua, vẫn stale
      continue
    }
    sections.push(brief.section_id)
    if (projection.skill === null) continue
    // Một lần mỗi lượt hoà giải, chỉ khi có section cần gọi model
    if (language === undefined) language = await (deps.documentLanguage ?? documentLanguageForTurn)(projectId)

    const result = await deps.reconcileExecutor(
      ActionType.RECONCILE,
      {
        promptVariables: {
          call_kind: "reconcile",
          user_message: "(reconcile)",
          chat_history: "(none)",
          is_pipeline: false,
          has_baseline: spine.baselines.length > 0,
          step_id: brief.owner_step,
          step_name: projection.label_en,
          writable_paths: projection.writable.join(", "),
          projection: projection.projection,
          glossary: spine.glossary.map(({ id, term, definition }) => ({ id, term, definition })),
          stale_sections: [brief]
        },
        ...(replyLanguage ? { replyLanguage } : {}),
        ...documentLanguageInput(language)
      },
      projectId,
      userId
    )
    ops.push(...stampAddendum((result.data.ops ?? []) as Op[]))
    if (result.data.localized?.length) localized.push(...result.data.localized)
  }

  // Model sửa một dòng mảng chuỗi bằng chỉ số (`normal[2]`) ⇒ viết lại thành set cả mảng; không thì một op như vậy
  // làm chết cả bản xem trước gộp của mọi section
  return { ops: expandIndexSelectors(spine, ops), sections, localized, language: language ?? null }
}

/**
 * FLF-493: mục (phần tử, hoặc mục con có id như quy tắc / validation) mà lô op hoà giải sẽ xoá. Chạy khô lô; không chạy
 * khô được ⇒ chỉ đếm op `remove` cả phần tử (không nhận ra mục con bị bỏ khỏi một op `set` cả mảng).
 */
export const droppedByOps = (spine: Spine, ops: readonly Op[]): { path: string; label: string }[] => {
  try {
    const plan = planTransaction(spine, { base_version: spine.spine_version, ops: [...ops], by: "reconcile:removed" }, { startSeq: 1 })
    const elements = ops.map((op) => elementPathOf(op.path)).filter((p): p is string => !!p)
    return removedItems(spine, plan.spine, elements)
  } catch (err) {
    if (!(err instanceof TransactionRejectedError)) throw err
    return ops.flatMap((op) => {
      if (op.op !== "remove" || elementPathOf(op.path) !== op.path) return []
      const was = elementValue(spine, op.path)
      return was === undefined ? [] : [{ path: op.path, label: labelOf(was) }]
    })
  }
}

// ─── điểm vào ────────────────────────────────────────────────────

export interface ReconcileBody {
  base_version: number
  preview_id?: string
}

/** Lượt áp hoà giải: mục bị người khác sửa đúng chữ giữa hai lượt — chưa ghi, bên gọi cho AI soạn lại (chốt câu 9). */
export type ReconcileApplied = ChangeApplyResult & { redraft_sections?: string[] }

export type ReconcileResult = ChangePreviewResult | ReconcileApplied

/** Mục sở hữu các chỗ bị bỏ qua — không đặt chờ chấp nhận lại, vẫn `stale` để lượt "Viết lại" kế tiếp soạn lại. */
const skippedSections = (spine: Spine, skipped: readonly PlaceConflict[]): string[] => {
  const out = new Set<string>()
  for (const place of skipped) {
    if (place.section_id) out.add(place.section_id)
    try {
      for (const id of sectionsOfPath(spine, place.path).owner) out.add(id)
    } catch {
      // path lạ: chỉ giữ section_id đã tính
    }
  }
  return [...out]
}

export const isReconcileApplied = (result: ReconcileResult): result is ReconcileApplied => "spine_version" in result

/**
 * Lượt 1 (không `preview_id`): trả preview diff gộp.
 * Lượt 2 (có `preview_id`): áp, vẽ lại diagram lệch hash, đặt `awaiting_reaccept`.
 */
export const reconcile = async (
  projectId: string,
  userId: string,
  body: ReconcileBody,
  init: repository.SpineInit = {},
  deps: Partial<ReconcileDeps> = {}
): Promise<ReconcileResult> => {
  const d: ReconcileDeps = { ...defaultReconcileDeps(), ...deps }

  if (body.preview_id !== undefined && noChangePreviews.has(body.preview_id)) {
    const sections = noChangePreviews.get(body.preview_id) ?? []
    noChangePreviews.delete(body.preview_id)
    return await confirmNoChange(projectId, userId, body.base_version, sections, d)
  }

  if (body.preview_id !== undefined) {
    const sections = reconciledSections.get(body.preview_id) ?? []
    reconciledSections.delete(body.preview_id)
    // FLF-294: hoà giải kéo theo một CR đã ghi — không đòi người yêu cầu / nguồn lần nữa
    // P12 (chốt câu 9): người khác / bước khác vừa ghi ⇒ ghi các mục không bị đổi, bỏ chỗ bị sửa đúng chữ để AI soạn lại
    const applied = await applyChange(
      projectId,
      userId,
      { base_version: body.base_version, preview_id: body.preview_id, cr_exempt: true, on_conflict: "skip" },
      init,
      d
    )
    const redraft = skippedSections(stripRecord(applied.spine), applied.skipped ?? [])
    if (redraft.length > 0) sections.splice(0, sections.length, ...sections.filter((id) => !redraft.includes(id)))
    const rendered = await rerenderStale(projectId, userId, applied.spine, d, sections)
    // Sau baseline (BR-03): bản xem trước hoà giải user vừa duyệt CHÍNH LÀ lượt duyệt — ghi thẳng vào bản nháp như
    // một CR, không mở lại bước soạn (trước đây đòi chạy lại + duyệt lại 13 bước mới gỡ được cờ đỏ để chốt baseline).
    // Trước baseline giữ luồng cũ: section chờ user chấp nhận lại ở pipeline.
    // FLF-452: section chỉ vì hình vẽ lại trong chính lượt này mà stale ⇒ chấp nhận luôn (một lượt không để lại stale).
    const staledByRender = rendered.staledByRender.filter((id) => !sections.includes(id))
    const version =
      applied.spine.baselines.length > 0
        ? await acceptSections(projectId, userId, rendered.version, [...sections, ...staledByRender], "Hoà giải sau baseline: user đã duyệt nội dung cập nhật")
        : await acceptSections(
            projectId,
            userId,
            await markAwaitingReaccept(projectId, userId, rendered.version, sections),
            staledByRender,
            "Hoà giải: chấp nhận section chỉ đổi do vẽ lại sơ đồ"
          )
    if (applied.spine.baselines.length > 0) await d.recomputeFlags(projectId, userId)
    const record = await repository.get(projectId)
    return {
      ...applied,
      ...(record ? { spine: record, spine_version: record.spine_version } : { spine_version: version }),
      ...(redraft.length > 0 ? { redraft_sections: redraft } : {})
    }
  }

  const record = await repository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", repository.SPINE_NOT_FOUND)
  if (record.spine_version !== body.base_version) {
    throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", repository.SPINE_VERSION_CONFLICT)
  }
  assertDraftUnlocked(record)

  const spine = stripRecord(record)
  const changes = await repository.listChanges(projectId)
  const briefs = staleSections(spine, changes)
  // FLF-260: hoà giải không đi qua phiên chat (DTO đóng băng không có session_id) ⇒ `reason` theo ngôn ngữ tài
  // khoản; tài khoản chưa chọn thì skill tự dùng tiếng Việt.
  const replyLanguage = (await accountLocaleOf(userId)) ?? undefined
  const proposed = await proposeOps(projectId, userId, spine, briefs, d, replyLanguage)

  // BUG-16: còn section stale mà không có gì cần sửa ⇒ vẫn cấp `preview_id` để user xác nhận nguyên trạng
  const noChange = (): ChangePreviewResult => {
    const previewId = randomUUID()
    if (briefs.length > 0) noChangePreviews.set(previewId, proposed.sections.length > 0 ? proposed.sections : briefs.map((b) => b.section_id))
    return {
      ok: true,
      txn: `reconcile-${body.base_version}`,
      base_version: body.base_version,
      ops: [],
      changes: [],
      violations: [],
      referrers: [],
      branch: "silent",
      ...(briefs.length > 0 ? { preview_id: previewId, no_change: true } : {}),
      notes:
        briefs.length === 0
          ? "Không có section nào đang stale."
          : `${briefs.length} section vẫn đúng nội dung - xác nhận không đổi để gỡ cờ, hoặc sửa tay qua chat.`
    }
  }

  if (proposed.ops.length === 0) return noChange()

  const preview = await previewChange(
    projectId,
    userId,
    {
      base_version: body.base_version,
      ops: proposed.ops,
      reason: "Hoà giải section stale",
      ...(proposed.localized.length > 0 ? { localized: proposed.localized, document_language: languagePairOf(proposed.language) } : {})
    },
    init,
    d
  )
  // Model ghi lại đúng giá trị đang có: op engine bỏ hết op trùng ⇒ preview rỗng mà không `no_change`, FE không
  // có nút xác nhận và cờ không bao giờ gỡ được (E2E FAP: "Viết lại" → "Không có thay đổi nào").
  if (preview.ok && preview.changes.length === 0) return noChange()
  if (preview.preview_id !== undefined) reconciledSections.set(preview.preview_id, proposed.sections)
  // FLF-493: hoà giải không có cổng xoá như CR ⇒ báo mục sẽ bị xoá để FE nêu rõ trước khi áp (không tự bỏ op)
  const removed = preview.ok ? droppedByOps(spine, proposed.ops) : []
  return removed.length > 0 ? { ...preview, removed_items: removed } : preview
}

/**
 * "Xác nhận không đổi" (BUG-16): user đọc các thay đổi ở nơi khác và thấy section vẫn đúng ⇒ chấp nhận lại
 * nguyên trạng. Step sở hữu được đánh dấu accepted tới seq hiện tại, nên `stale` (hàm tính từ seq) tắt và
 * cờ `section_stale_at_baseline` đóng ở lượt quét kế tiếp. Không ghi nội dung nào — đây là một quyết định
 * của người, và nó được ghi lại như mọi quyết định khác trong `changes[]`.
 */
/** Mốc chấp nhận của step sở hữu các section dời tới change mới nhất ⇒ section hết `stale` mà step không mở lại. */
const acceptOps = async (projectId: string, spine: Spine, sectionIds: readonly string[]): Promise<Op[]> => {
  const latestSeq = (await repository.nextSeq(projectId)) - 1
  const at = new Date().toISOString()
  const ops: Op[] = []
  const seen = new Set<string>()
  for (const sectionId of sectionIds) {
    for (const stepId of stepsOf(sectionId, spine)) {
      const step = spine.steps.find((s) => s.id === stepId)
      if (!step || step.status !== "accepted" || seen.has(stepId)) continue
      seen.add(stepId)
      if (step.last_seq !== latestSeq) ops.push({ op: "set", path: `steps[id=${stepId}].last_seq`, value: latestSeq })
      ops.push({ op: "set", path: `steps[id=${stepId}].accepted_at`, value: at })
    }
  }
  return ops
}

/** Sau baseline: user đã duyệt bản xem trước hoà giải ⇒ chấp nhận luôn các section đó (không mở lại step). */
const acceptSections = async (projectId: string, userId: string, baseVersion: number, sectionIds: readonly string[], reason: string): Promise<number> => {
  const record = await repository.get(projectId)
  if (!record) return baseVersion
  const ops = await acceptOps(projectId, stripRecord(record), sectionIds)
  if (ops.length === 0) return record.spine_version
  return (await applyTransaction(projectId, { base_version: record.spine_version, ops, by: userId, step_id: null, reason })).spine_version
}

const confirmNoChange = async (
  projectId: string,
  userId: string,
  baseVersion: number,
  sectionIds: readonly string[],
  deps: ReconcileDeps
): Promise<ChangeApplyResult> => {
  const record = await repository.get(projectId)
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", repository.SPINE_NOT_FOUND)
  if (record.spine_version !== baseVersion) {
    throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", repository.SPINE_VERSION_CONFLICT)
  }
  // FLF-452: vẽ lại hình lệch hash TRƯỚC, rồi mới dời mốc chấp nhận tới seq mới nhất (gồm cả change của hình) — làm ngược
  // lại thì change `diagrams[]` của lượt vẽ mới hơn mốc vừa dời ⇒ section vừa xem (và section nuôi bởi hình) lại stale ngay.
  const rendered = await rerenderStale(projectId, userId, record, deps, sectionIds)
  const current = rendered.record
  const ops = await acceptOps(projectId, stripRecord(current), [...sectionIds, ...rendered.staledByRender.filter((id) => !sectionIds.includes(id))])
  const applied =
    ops.length > 0
      ? await applyTransaction(projectId, { base_version: current.spine_version, ops, by: userId, step_id: null, reason: "Hoà giải: user xác nhận nội dung không đổi" })
      : { spine: current, changes: [], txn: null, spine_version: current.spine_version }

  await deps.recomputeFlags(projectId, userId)
  const after = await repository.get(projectId)

  return {
    spine: after ?? applied.spine,
    changes: applied.changes,
    txn: applied.txn,
    spine_version: after?.spine_version ?? applied.spine_version,
    branch: "silent",
    impact: { fields: [], sections: sectionIds.map((id) => ({ id, relation: "owner" as const })), diagrams: [], referrers: [] }
  }
}

/** Section đang `stale` (hàm tính) của một bản Spine. */
const staleIdsOf = async (projectId: string, spine: SpineRecord): Promise<Set<string>> =>
  new Set(
    computeSectionStates(stripRecord(spine), await repository.listChanges(projectId))
      .filter((s) => s.status === "stale")
      .map((s) => s.id)
  )

interface RerenderOutcome {
  record: SpineRecord
  version: number
  /**
   * Section trước lượt vẽ chưa stale, sau lượt vẽ thành stale — tức chỉ do change `diagrams[]` của lượt này (hình mới, bố cục
   * màn). Bỏ section có step sở hữu chung với một section đã stale từ trước mà lượt này không xử lý: dời mốc của step đó sẽ
   * gỡ luôn stale có lý do khác.
   */
  staledByRender: string[]
}

/** Vẽ lại đúng những hình `source_hash` lệch sau khi áp lô hoà giải. `handled`: section lượt hoà giải này sẽ xử lý. */
const rerenderStale = async (
  projectId: string,
  userId: string,
  spine: SpineRecord,
  deps: ReconcileDeps,
  handled: readonly string[]
): Promise<RerenderOutcome> => {
  const targets = staleDiagrams(stripRecord(spine), await loadRenderContext(projectId)).map((d) => ({ kind: d.kind, owner_id: d.owner_id }))
  const unchanged: RerenderOutcome = { record: spine, version: spine.spine_version, staledByRender: [] }
  if (targets.length === 0) return unchanged
  const before = await staleIdsOf(projectId, spine)
  await deps.rerender(projectId, targets, userId)
  const record = await repository.get(projectId)
  if (!record) return unchanged
  if (record.spine_version === spine.spine_version) return { ...unchanged, record }

  const after = stripRecord(record)
  const blocked = new Set([...before].filter((id) => !handled.includes(id)).flatMap((id) => stepsOf(id, after)))
  const staledByRender = [...(await staleIdsOf(projectId, record))].filter(
    (id) => !before.has(id) && !stepsOf(id, after).some((stepId) => blocked.has(stepId))
  )
  return { record, version: record.spine_version, staledByRender }
}

/**
 * Section vừa hoà giải chờ user chấp nhận lại: đặt step sở hữu về `revision_requested`
 * (`section-status.awaitingReaccept` đọc đúng cờ này). Step chưa từng accepted thì để nguyên.
 */
const markAwaitingReaccept = async (projectId: string, userId: string, baseVersion: number, sectionIds: readonly string[]): Promise<number> => {
  if (sectionIds.length === 0) return baseVersion
  const record = await repository.get(projectId)
  if (!record) return baseVersion
  const spine = stripRecord(record)

  const stepIds = new Set<string>()
  for (const sectionId of sectionIds) {
    for (const stepId of stepsOf(sectionId, spine)) {
      if (spine.steps.find((s) => s.id === stepId)?.status === "accepted") stepIds.add(stepId)
    }
  }
  if (stepIds.size === 0) return record.spine_version

  const ops: Op[] = [...stepIds].map((id) => ({ op: "set", path: `steps[id=${id}].status`, value: "revision_requested" }))
  const applied = await applyTransaction(projectId, {
    base_version: record.spine_version,
    ops,
    by: userId,
    step_id: null,
    reason: "Hoà giải: chờ chấp nhận lại"
  })
  return applied.spine_version
}
