/**
 * C-5 kiểm đề xuất (nút 3.7–3.9, UC-82). FLF-171, plan §6 2E; mode 1 v2 (FLF-186) theo phần tử Spine.
 * - Code (chặn): phần tử vẫn do CR giữ khoá; giá trị tại path **chưa đổi** kể từ lúc đề xuất (lệch ⇒
 *   `409 CR_VALUE_CHANGED`); `edit` có op và đổi thật; op chỉ chạm phần tử CR đang khoá (thêm phần tử mới thì được);
 *   `comment` có nội dung; toàn bộ op của CR qua `planTransaction` chạy khô + bất biến; Spine giả lập không thêm cờ đỏ
 *   (hồ sơ luật mode 1).
 * - AI `CR_CONSISTENCY`: nhận xét vàng trên phạm vi thay đổi (phần tử cùng section; FLF-367 thêm phần tử liên quan ở
 *   section khác + đoạn văn giữ nguyên), gắn theo `section_id`. FLF-367: `contradiction` chưa hỏi ⇒ quay lại hỏi người
 *   yêu cầu (`clarifying → awaiting_answers`), không đi tới `ready_to_submit`.
 *   FLF-307: chỉ chạy khi cả CR qua kiểm code và có vị trí đổi đề xuất từ lần trước; nhận xét cũ giữ lại và đưa AI xem
 *   để không nêu lại.
 * Trượt ⇒ AI làm lại vị trí đó (`redo_count` ≤ 2) ⇒ vẫn trượt / vị trí sửa tay trượt ⇒ `manual_fix` (3.9).
 * BF §3.2 C-5: lỗi luật ở vị trí BA đã "Vẫn làm" sau cảnh báo (`kept_intent`) ⇒ hỏi BA ngay, không để AI tự sửa; BA "giữ theo
 * ý mình" (`kept_violations`) ⇒ kiểm coi như qua, cờ đỏ thật hiện sau khi ghi. Mục ngoài phạm vi (`out-of-scope.ts`):
 * sửa chữ thì không kiểm luật Spine, mục trống chỉ nhận ghi chú.
 */

import { ActionType } from "../../shared/ai/ai-action.types.js"
import type { FindingsOutput } from "../../shared/ai/response-parser.js"
import { stripRecord } from "../import/check.service.js"
import { titleOfSection } from "../import/gap-report.service.js"
import { withMeteredAi } from "../import/metered-ai.js"
import { Mode1Error } from "../import/mode1.errors.js"
import { MODE1_RULE_PROFILE } from "../import/mode1-rule-profile.js"
import { flagKey, runDeterministicCheck } from "../spine/deterministic-check.js"
import { humanizeText, internalElementNames, nameElementIds, pathLabel, ruleLabel } from "../spine/human-labels.js"
import { TransactionRejectedError, planTransaction } from "../spine/op-engine.js"
import { userOpSchema, type Op } from "../spine/op.types.js"
import * as spineRepository from "../spine/spine.repository.js"
import { ApiError } from "../../shared/utils/api-error.js"
import type { Spine } from "../spine/spine.types.js"
import { roundReplies, type IChangeRequest } from "./change-request.model.js"
import { assertCrStatus, submitCr, transitionCr } from "./change-request.service.js"
import { recordAutoPass } from "../pipeline/auto-pass.service.js"
import { MAX_CLARIFY_ROUNDS, MAX_REDO_PER_LOCATION } from "./change-request.state.js"
import { ChangeLocation, type IChangeLocation, type VerifyViolation } from "./change-location.model.js"
import { askedQuestions, contradictionRounds, elementCodes, newContradictions, normalizeRefs, priorDecision, type NewContradiction } from "./clarify.service.js"
import { answersText, crHeader, glossaryText, plainValues, relatedElements, relatedPassages, truncate } from "./cr-context.js"
import { regroup } from "./group.service.js"
import { crDocumentLanguage, crReplyLanguage, crRequesterText, foreignTexts, isForeignText, wrongLanguageMessage } from "./cr-language.js"
import { accountLocaleOf } from "../user/account-locale.js"
import type { UserLocale } from "../../shared/i18n/locale.js"
import { refreshDiagramLocations } from "./diagram-location.js"
import { fixDuplicateIds, syncTableEdits } from "./propose.service.js"
import { elementPathOf, elementValue, isArrayPath, listElements, opElement, sectionOfElement, unchangedSince, valueText } from "./spine-location.js"
import { structuralRequest } from "./structural-intent.js"
import { isTableSyncOp } from "./message-table-sync.js"
import { emptiedUseCases, unlinkedNewFunctions } from "../spine/use-case-propagation.js"
import { elementText, hasRemoveOp } from "./location-display.js"
import { loadOutOfScopeSections, outOfScopeKind, type OutOfScopeKind } from "./out-of-scope.js"

/**
 * Lỗi "luật" BA được phép giữ theo ý mình (C-5): đề xuất vẫn ghi được, chỉ làm Spine có cờ đỏ mới. Lỗi chữ cũ không còn
 * khớp, op sai định dạng, bất biến gãy... không giữ được vì không ghi được.
 */
export const KEEPABLE_RULES: ReadonlySet<string> = new Set(["new_red_flag", "old_value_left"])

/** Mọi lỗi của vị trí đều là lỗi luật giữ được (và có ít nhất một lỗi). */
export const isKeepable = (violations: readonly Pick<VerifyViolation, "rule">[]): boolean => violations.length > 0 && violations.every((v) => KEEPABLE_RULES.has(v.rule))

/** Bỏ lỗi mà BA đã giữ theo ý mình. */
export const withoutKept = (violations: readonly VerifyViolation[], kept: readonly string[]): VerifyViolation[] => violations.filter((v) => !kept.includes(v.rule))

/** Vị trí AI cảnh báo mà BA chưa chọn "Vẫn làm" hay bỏ — chặn xác nhận. */
export const hasPendingWarning = (l: Pick<IChangeLocation, "warning" | "kept_intent" | "conclusion">): boolean => !!l.warning && !l.kept_intent && l.conclusion !== "not_related"
import { COUNT_COLLECTIONS, findCountMentionsInText, type CountCollection } from "./count-mentions.js"
import { removedItems } from "./content-removal.js"
import { ANSWER_NOT_APPLIED_RULE, answerListsEdits, elementPathsOf, leftUnedited, locationsOfPaths, requiredEdits } from "./answer-edits.js"
import { formatLocationId } from "./cr-impact.service.js"
import { OLD_VALUE_LEFT_RULE, checkOldValueLeft } from "./old-value-left.js"

export const valueChanged = (loc: Pick<IChangeLocation, "location_id" | "path">): Mode1Error =>
  new Mode1Error("CR_VALUE_CHANGED", `${pathLabel(loc.path)} đã bị sửa ở chỗ khác kể từ lúc đề xuất - tải lại rồi đề xuất lại`, { location_id: loc.location_id, path: loc.path })

type CheckLocation = Pick<IChangeLocation, "location_id" | "path" | "conclusion" | "proposal"> & Partial<Pick<IChangeLocation, "reason">>

const opPath = (raw: unknown): string => {
  const path = (raw as { path?: unknown } | null)?.path
  return typeof path === "string" ? path : ""
}

/** Phần tử mà các op của vị trí chạm tới (bỏ op thêm phần tử mới `arr[]`). */
export const opElements = (loc: Pick<IChangeLocation, "proposal">): string[] =>
  (loc.proposal?.spine_ops ?? []).map((o) => opElement(opPath(o))).filter((p): p is string => !!p)

/** Kiểm tất định từng vị trí (không gồm chạy khô op — xem `checkSpineOps`). `locks`: path ⇒ CR giữ khoá. */
/**
 * FLF-375: phần tử "thuộc" CR (thay bảng khoá đã bỏ) — mọi vị trí của CR + phần tử CR tự thêm bằng op `add` (lô use case
 * tạo use case / chức năng / màn mới rồi sửa tiếp chúng). Op chạm phần tử ngoài tập này ⇒ `op_path_not_locked`.
 */
export const ownedElements = (crId: string, locations: readonly Pick<IChangeLocation, "path" | "proposal">[]): Map<string, string> => {
  const owned = new Map<string, string>()
  for (const l of locations) {
    owned.set(l.path, crId)
    for (const raw of l.proposal?.spine_ops ?? []) {
      const o = raw as { op?: unknown; path?: unknown; value?: unknown }
      const array = typeof o.path === "string" ? /^(\w+)\[\]$/.exec(o.path)?.[1] : undefined
      const id = o.value && typeof o.value === "object" ? (o.value as { id?: unknown }).id : undefined
      if (o.op === "add" && array && typeof id === "string") owned.set(`${array}[id=${id}]`, crId)
    }
  }
  return owned
}

/** Chữ mới của đề xuất viết khác ngôn ngữ tài liệu (QLHS 11/11 bug #17) — `new_text` là JSON giá trị sau khi sửa. */
const languageViolation = (loc: CheckLocation, current: unknown, language: UserLocale): VerifyViolation[] => {
  let after: unknown = null
  try {
    after = JSON.parse(loc.proposal?.new_text ?? "null")
  } catch {
    after = null
  }
  const texts = after === null ? [] : foreignTexts(language, current, after)
  // FLF-480 (ChoViet #12b): ghi chú (thành comment trong file) phải cùng ngôn ngữ tài liệu. Lý do (`reason`) chỉ hiện ở màn CR
  // nên không chặn: chặn làm CR soạn lại nhiều vòng chỉ vì một câu giải thích
  const notes = [loc.proposal?.comment_text]
    .map((t) => (typeof t === "string" ? t.trim() : ""))
    .filter((t) => t && isForeignText(t, language))
  const all = [...texts, ...notes]
  return all.length ? [{ rule: "wrong_language", message: wrongLanguageMessage(pathLabel(loc.path), language, all) }] : []
}

/** `language`: ngôn ngữ chữ của tài liệu (`crDocumentLanguage`) — thiếu ⇒ không kiểm ngôn ngữ. */
export const checkLocation = (
  cr: Pick<IChangeRequest, "cr_id">,
  loc: CheckLocation,
  spine: Spine,
  locks: ReadonlyMap<string, string>,
  language?: UserLocale,
  scope: OutOfScopeKind | null = null
): VerifyViolation[] => {
  if (!loc.conclusion) return [{ rule: "unconcluded", message: "Vị trí chưa có kết luận" }]
  if (loc.conclusion === "not_related") return []
  const current = elementValue(spine, loc.path)
  if (current === undefined) return [{ rule: "element_missing", message: `${pathLabel(loc.path)} không còn trong tài liệu`, path: loc.path }]
  const out: VerifyViolation[] = []
  const p = loc.proposal
  if (!p) return [...out, { rule: "no_proposal", message: "Thiếu đề xuất" }]
  // FLF-375 (§3.2): trước khi xác nhận, đề xuất chưa có giá trị kiểm tra — chữ cũ đã đổi (người khác vừa ghi) ⇒ AI soạn
  // lại trên nội dung hiện tại như một lỗi kiểm thường; lúc xác nhận mới so 3 cột (`concurrent-edit.ts`)
  if (!unchangedSince(spine, loc.path, p)) return [...out, { rule: "value_changed", message: `${pathLabel(loc.path)} vừa được sửa ở chỗ khác - soạn lại trên nội dung hiện tại`, path: loc.path }]
  if (loc.conclusion === "edit") {
    if (scope === "comment") out.push({ rule: "out_of_scope_empty", message: `${pathLabel(loc.path)} nằm ngoài phạm vi và còn trống - chỉ ghi chú, không thêm nội dung`, path: loc.path })
    if (p.edit_error) out.push({ rule: "block_edit_invalid", message: `Chưa ghép được đề xuất vào ${pathLabel(loc.path)}: ${p.edit_error}`, path: loc.path })
    else if (!p.spine_ops.length) out.push({ rule: "edit_without_ops", message: "Kết luận là sửa nhưng chưa có nội dung sửa" })
    else if (p.new_text !== null && p.new_text === p.old_text) out.push({ rule: "edit_no_change", message: "Đề xuất không thay đổi gì ở phần tử này" })
    // Op `messages[]` do code suy từ bảng thông báo (FLF-552) đi cùng vị trí của bảng, không phải AI lấn sang chỗ khác
    const drafted = p.spine_ops.filter((o) => !isTableSyncOp(o))
    for (const el of opElements({ proposal: { ...p, spine_ops: drafted } })) {
      if (el !== loc.path && locks.get(el) !== cr.cr_id) out.push({ rule: "op_path_not_locked", message: `Đề xuất sửa cả ${pathLabel(el)} - phần này không thuộc các vị trí của change request`, path: el })
    }
    // Vị trí "mục trống" (`arr[]`): chỉ được thêm phần tử vào đúng mảng đó, không lấn sang mảng khác
    if (isArrayPath(loc.path)) {
      const array = loc.path.slice(0, -2)
      for (const raw of p.spine_ops) {
        const path = opPath(raw)
        if (!path.startsWith(array)) out.push({ rule: "op_outside_section", message: `Đề xuất sửa ${pathLabel(path)} - vị trí này chỉ được thêm mới vào ${pathLabel(loc.path)}`, path })
      }
    } else {
      // Phần tử mới chỉ thêm từ ô "thêm mới" của đúng mục (2026-09-24: AI chèn bảng phân quyền thành mục riêng mới từ vị
      // trí tác nhân A01 / màn SCR-06 — thêm phần tử không qua khoá nên trước đây lọt kiểm)
      for (const raw of drafted) {
        const path = opPath(raw)
        if (isArrayPath(path)) {
          out.push({ rule: "add_outside_slot", message: `Đề xuất thêm ${pathLabel(path)} từ ${pathLabel(loc.path)} - phần tử mới phải thêm ở ô “thêm mới” của đúng mục`, path })
        }
      }
    }
    if (language) out.push(...languageViolation(loc, current, language))
  }
  if (loc.conclusion === "comment" && !p.comment_text?.trim()) out.push({ rule: "comment_empty", message: "Kết luận là ghi chú nhưng chưa có nội dung ghi chú" })
  return out
}

/**
 * FLF-469 (A.2): phần tử mà một op chạm tới, để tìm vị trí sở hữu của vi phạm không mang `op_index` (lỗi schema / bất biến
 * tính trên cả Spine sau lô). `set` / `remove` ⇒ phần tử của path; `add` ⇒ phần tử mới theo `value.id` (`arr[id=X]`).
 */
const touchedElement = (op: Op): string | null => {
  const array = /^(\w+)\[\]$/.exec(op.path)?.[1]
  if (op.op === "add" && array) {
    const id = (op as { value?: unknown }).value && typeof (op as { value?: unknown }).value === "object" ? ((op as { value: { id?: unknown } }).value.id) : undefined
    return typeof id === "string" ? `${array}[id=${id}]` : null
  }
  return elementPathOf(op.path)
}

/**
 * Vị trí sở hữu của vi phạm có `path` (hoặc cờ đỏ có `target_id`): op `set` / `remove` cùng phần tử, hoặc op `add` có
 * `value.id` khớp. Cờ chỉ mang id (`FN045`) khớp phần tử `…[id=FN045]`. Không tìm được ⇒ rỗng (caller chọn cách dự phòng).
 */
export const ownersOfPath = (ops: readonly Op[], owner: readonly string[], violationPath: string): string[] => {
  const element = elementPathOf(violationPath)
  const byId = element ? null : (/^[\w.-]+$/.test(violationPath) ? `[id=${violationPath}]` : null)
  const hit = new Set<string>()
  ops.forEach((op, i) => {
    const touched = touchedElement(op)
    if (!touched) return
    if ((element && touched === element) || (byId && touched.endsWith(byId))) hit.add(owner[i])
  })
  return [...hit]
}

/**
 * FLF-469 (A.2): lỗi schema của lô sau khi áp (`schema_invalid`) có path dạng Zod `entities.0.attributes.0.kind` - chỉ số
 * trong mảng SAU lô. Đổi `arr.N...` thành `arr[id=X]` bằng cách mô phỏng thứ tự mảng: phần tử có sẵn rồi phần tử op `add`
 * thêm (theo thứ tự op), trừ phần tử op `remove` xoá. Không đổi được ⇒ trả nguyên path.
 */
export const indexPathToElement = (spine: Spine, ops: readonly Op[], violationPath: string): string => {
  const m = /^(\w+)\.(\d+)(?:\.|$)/.exec(violationPath)
  if (!m) return violationPath
  const ids = ((spine as unknown as Record<string, unknown>)[m[1]] as { id?: unknown }[] | undefined)?.map((e) => String(e.id)) ?? []
  for (const op of ops) {
    const touched = touchedElement(op)
    if (!touched?.startsWith(`${m[1]}[id=`)) continue
    const id = /\[id=([^\]]+)\]/.exec(touched)?.[1]
    if (!id) continue
    if (op.op === "add" && !ids.includes(id)) ids.push(id)
    else if (op.op === "remove") ids.splice(0, ids.length, ...ids.filter((x) => x !== id))
  }
  const id = ids[Number(m[2])]
  return id === undefined ? violationPath : `${m[1]}[id=${id}]`
}

/** Chạy khô toàn bộ op Spine của CR; vi phạm gắn về vị trí sinh ra op. */
/** `exempt`: vị trí không chịu kiểm luật (sửa chữ ở mục ngoài phạm vi) — lỗi đỏ mới không gắn vào chúng. */
export const checkSpineOps = (
  spine: Spine,
  cr: Pick<IChangeRequest, "cr_id">,
  locations: CheckLocation[],
  exempt: ReadonlySet<string> = new Set()
): Map<string, VerifyViolation[]> => {
  const out = new Map<string, VerifyViolation[]>()
  const push = (locId: string, v: VerifyViolation) => out.set(locId, [...(out.get(locId) ?? []), v])
  const ops: Op[] = []
  const owner: string[] = []
  for (const l of locations) {
    if (l.conclusion !== "edit") continue
    for (const raw of l.proposal?.spine_ops ?? []) {
      const parsed = userOpSchema.safeParse(raw)
      if (!parsed.success) {
        push(l.location_id, { rule: "op_invalid", message: "Nội dung sửa sai định dạng, không áp dụng được" })
        continue
      }
      ops.push(parsed.data)
      owner.push(l.location_id)
    }
  }
  if (!ops.length) return out
  // FLF-469 (A.1): vị trí có op mà C-4 chạy khô riêng đã hỏng (`new_text = null`) — khi cả lô trượt mà vi phạm không chỉ
  // được vào đâu, đó là nghi can duy nhất; vị trí khác không bị kéo theo (không soạn lại oan).
  const broken = [...new Set(locations.filter((l) => l.conclusion === "edit" && l.proposal && l.proposal.new_text === null && l.proposal.spine_ops.length > 0).map((l) => l.location_id))].filter((id) => owner.includes(id))
  try {
    const plan = planTransaction(spine, { base_version: spine.spine_version, ops, by: cr.cr_id }, { startSeq: 1 })
    const before = new Set(runDeterministicCheck(spine, [], { ruleProfile: MODE1_RULE_PROFILE }).filter((c) => c.level === "red").map(flagKey))
    // `diagram_stale` không tính: sửa dữ liệu hình thể hiện thì hình PlantUML cũ đi là đương nhiên — 3.14 vẽ lại ngay sau
    // khi ghi. Trước đây mọi CR đổi tên use case / actor / màn đều trượt kiểm vì "lỗi đỏ mới" này.
    const newRed = runDeterministicCheck(plan.spine, [], { ruleProfile: MODE1_RULE_PROFILE }).filter(
      (c) => c.level === "red" && c.rule_id !== "diagram_stale" && !before.has(flagKey(c))
    )
    for (const c of newRed) {
      // FLF-469 (A.3): cờ có đích phần tử ⇒ chỉ vị trí sinh ra phần tử đó; không khớp được mới gán cho mọi vị trí
      const mine = c.target_id ? ownersOfPath(ops, owner, c.target_id) : []
      const targets = mine.length ? mine : [...new Set(owner)]
      for (const locId of targets.filter((o) => !exempt.has(o))) push(locId, { rule: "new_red_flag", message: `Đề xuất làm phát sinh lỗi đỏ mới: ${ruleLabel(c.rule_id) ? `${ruleLabel(c.rule_id)} - ` : ""}${c.message}` })
    }
  } catch (err) {
    if (!(err instanceof TransactionRejectedError)) throw err
    for (const v of err.violations) {
      const byIndex = v.op_index !== undefined ? owner[v.op_index] : undefined
      // FLF-469 (A.2): không có op_index mà có path ⇒ vị trí sở hữu phần tử đó; rồi tới vị trí chạy khô riêng đã hỏng
      const byPath = byIndex || !v.path ? [] : ownersOfPath(ops, owner, indexPathToElement(spine, ops, v.path))
      const targets = byIndex ? [byIndex] : byPath.length ? byPath : broken.length ? broken : [...new Set(owner)]
      for (const id of targets) push(id, { rule: v.rule, message: humanizeText(v.message), ...(v.path ? { path: v.path } : {}) })
    }
  }
  return out
}

/**
 * C-6 (BF §3.2): kiểm lại toàn bộ op của CR trên nội dung **hiện tại** của Spine ngay trước khi ghi — chạy khô + bất biến +
 * lỗi đỏ mới (so trước / sau, như lúc kiểm C-5). Trả lỗi theo vị trí sau khi trừ lỗi BA đã giữ theo ý mình và vị trí ngoài
 * phạm vi; rỗng ⇒ ghi được. Không gọi AI.
 */
export const recheckBeforeWrite = async (cr: IChangeRequest, locations: IChangeLocation[], spine: Spine): Promise<Map<string, VerifyViolation[]>> => {
  const outOfScope = await loadOutOfScopeSections(String(cr.projectId))
  const exempt = new Set(locations.filter((l) => outOfScopeKind(spine, l, outOfScope) === "text").map((l) => l.location_id))
  const out = new Map<string, VerifyViolation[]>()
  for (const [locId, vs] of checkSpineOps(spine, cr, locations, exempt)) {
    const loc = locations.find((l) => l.location_id === locId)
    const left = withoutKept(vs, loc?.kept_violations ?? [])
    if (left.length) out.set(locId, left)
  }
  return out
}

/** FLF-473: Spine sau khi áp toàn bộ op `edit` của CR (như `checkSpineOps`) — op lỗi ⇒ `null` (bỏ qua câu đếm, lỗi thật đã bắt ở trên). */
const plannedAfterAll = (spine: Spine, locations: readonly CheckLocation[]): Spine | null => {
  const ops: Op[] = []
  for (const l of locations) {
    if (l.conclusion !== "edit") continue
    for (const raw of l.proposal?.spine_ops ?? []) {
      const parsed = userOpSchema.safeParse(raw)
      if (parsed.success) ops.push(parsed.data)
    }
  }
  if (!ops.length) return spine
  try {
    return planTransaction(spine, { base_version: spine.spine_version, ops, by: "cr-verify:count" }, { startSeq: 1 }).spine
  } catch (err) {
    if (err instanceof TransactionRejectedError) return null
    throw err
  }
}

type CountCheckLocation = CheckLocation & Pick<IChangeLocation, "found_by" | "entity_paths">

/**
 * FLF-473 (EduCampus B14): C-5 tất định cho câu đếm (`found_by: "count"`) — đề xuất vẫn ghi số cũ, hoặc AI tự tính sai
 * (vd "10 trừ 1 = 9" thay vì đếm lại trên Spine), là một lỗi code như mọi lỗi khác (AI làm lại), không chỉ cờ vàng.
 * `after`: Spine sau khi áp toàn bộ op `edit` của CR (`plannedAfterAll`).
 */
export const checkCountMentions = (after: Spine, locations: readonly CountCheckLocation[]): Map<string, VerifyViolation[]> => {
  const counts = new Map<CountCollection, number>(COUNT_COLLECTIONS.map((c) => [c, ((after as unknown as Record<string, unknown[]>)[c] ?? []).length]))
  const out = new Map<string, VerifyViolation[]>()
  for (const l of locations) {
    if (l.conclusion !== "edit" || !l.found_by.includes("count")) continue
    const collection = l.entity_paths.find((p): p is CountCollection => counts.has(p as CountCollection))
    if (!collection) continue
    const correct = counts.get(collection)!
    const wrong = [...new Set(findCountMentionsInText(l.proposal?.new_text ?? "").filter((m) => m.collection === collection && m.number !== correct).map((m) => m.number))]
    if (wrong.length) {
      out.set(l.location_id, [{ rule: "count_mismatch", message: `Câu đếm ở đây vẫn ghi ${wrong.join(", ")} - đúng phải là ${correct} theo dữ liệu sau khi ghi, không tự tính` }])
    }
  }
  return out
}

/** FLF-469 (C.1): Spine sau khi áp toàn bộ op `edit` của CR; op lỗi ⇒ `null` (lỗi thật đã báo ở `checkSpineOps`). */
export const afterAllOps = (spine: Spine, _cr: Pick<IChangeRequest, "cr_id">, locations: readonly CheckLocation[]): Spine | null =>
  plannedAfterAll(spine, locations)

type RequestCr = Pick<IChangeRequest, "title" | "description" | "amendments" | "clarifications" | "targets">

/** Đích C-2 của CR về phần tử của `collection` (`functions[id=FN1]`, hoặc mục `function:FN1`). */
const targetElementsOf = (cr: Pick<IChangeRequest, "targets">, collection: string): string[] =>
  [
    ...new Set(
      (cr.targets?.entity_paths ?? []).flatMap((t) => {
        const fn = /^function:(.+)$/.exec(t)?.[1]
        const el = fn ? `functions[id=${fn}]` : elementPathOf(t)
        return el && el.startsWith(`${collection}[`) ? [el] : []
      })
    )
  ]

/**
 * FLF-469 (C.1, ChoViet #2): kiểm "yêu cầu chính đã làm chưa" bằng code. CR có ý cấu trúc (`structural-intent.ts`):
 * - xoá mà phần tử đích (CR nêu mã hoặc tên) vẫn còn sau khi chạy khô cả lô ⇒ `request_not_done` ở vị trí của phần tử;
 * - thêm chức năng / màn mà không op nào `add` vào mảng đó ⇒ `request_not_done` ở ô thêm mới (hoặc vị trí đầu). Ý thêm suy
 *   từ "cho phép…" (yếu) chỉ chặn khi cả CR không có vị trí `edit` nào.
 * `after`: Spine sau cả lô (`afterAllOps`); `null` ⇒ bỏ qua (op lỗi đã bị báo riêng).
 */
export const checkRequestDone = (cr: RequestCr, spine: Spine, after: Spine | null, locations: readonly CheckLocation[]): Map<string, VerifyViolation[]> => {
  const out = new Map<string, VerifyViolation[]>()
  const request = structuralRequest(cr)
  if (!request || !after || !locations.length) return out
  const label = request.collection === "screens" ? "màn hình" : "chức năng"
  const text = [cr.title, cr.description, ...(cr.amendments ?? []).map((a) => a.text), ...cr.clarifications.flatMap(roundReplies)].join(" ").toLowerCase()
  const push = (locId: string, message: string) => out.set(locId, [...(out.get(locId) ?? []), { rule: "request_not_done", message }])
  if (request.intent === "remove") {
    for (const path of targetElementsOf(cr, request.collection)) {
      const before = elementValue(spine, path) as { id?: unknown; name?: unknown } | undefined
      if (!before || elementValue(after, path) === undefined) continue
      const id = String(before.id ?? "").toLowerCase()
      const name = typeof before.name === "string" ? before.name.trim().toLowerCase() : ""
      if (!(name.length >= 3 && text.includes(name)) && !(id && text.includes(id))) continue
      const holder = locations.find((l) => l.path === path) ?? locations[0]
      push(holder.location_id, `Yêu cầu chính chưa làm: ${label} “${typeof before.name === "string" ? before.name : String(before.id)}” vẫn còn trong tài liệu - cần xoá hẳn ${label} này (thao tác xoá), không chỉ ghi chú`)
    }
  } else {
    const slot = `${request.collection}[]`
    const edits = locations.filter((l) => l.conclusion === "edit")
    const added = edits.some((l) => (l.proposal?.spine_ops ?? []).some((raw) => (raw as { op?: unknown; path?: unknown }).op === "add" && opPath(raw) === slot))
    if (!added && (request.strong || !edits.length)) {
      const holder = locations.find((l) => l.path === slot) ?? locations[0]
      push(holder.location_id, `Yêu cầu chính chưa làm: chưa có ${label} nào được thêm - cần thêm ${label} mới đầy đủ (thao tác thêm), không chỉ ghi chú nhắc tự làm`)
    }
  }
  return out
}

/** FLF-469 (luật 3i / 3j): lệnh gắn / xoá chức năng mà use case không theo kịp - cờ vàng, không chặn. */
export const FUNCTION_LINK_FLAG_RULES: readonly string[] = ["function_no_use_case", "use_case_emptied"]

/**
 * FLF-469: CR thêm chức năng mà chức năng mới không thuộc use case nào, hoặc xoá chức năng làm use case hết chức năng ⇒ cờ
 * vàng ở ô `functions[]` (không có thì vị trí đầu). Không chặn: đề xuất theo từng vị trí không có vị trí use case thì AI
 * không sửa được, người duyệt thấy cờ là đủ. `after`: Spine sau cả lô (`afterAllOps`).
 */
export const structuralLinkFlags = (cr: RequestCr, spine: Spine, after: Spine | null, locations: readonly CheckLocation[]): Map<string, AiFlag[]> => {
  const out = new Map<string, AiFlag[]>()
  const request = structuralRequest(cr)
  if (!request || request.collection !== "functions" || !after || !locations.length) return out
  const holder = locations.find((l) => l.path === "functions[]") ?? locations.find((l) => l.conclusion === "edit") ?? locations[0]
  const flags: AiFlag[] =
    request.intent === "add"
      ? unlinkedNewFunctions(spine, after).map((f) => ({ rule: "function_no_use_case", message: `Chức năng mới “${f.name}” chưa thuộc use case nào` }))
      : emptiedUseCases(spine, after).map((u) => ({ rule: "use_case_emptied", message: `Use case “${u.name}” không còn chức năng nào sau CR` }))
  if (flags.length) out.set(holder.location_id, flags)
  return out
}

/** Phần phạm vi cùng section (giữ chỗ cho phần tử section khác + đoạn văn giữ nguyên, FLF-367). */
const NEIGHBOURS_CHARS = 5000

/**
 * Phạm vi đưa AI xem: phần tử khác cùng section với vị trí sửa (tối đa `limit` phần tử); FLF-367 thêm phần tử liên quan ở
 * section khác và đoạn văn giữ nguyên liên quan (theo cụm từ của CR + giá trị sau khi sửa).
 */
export const scopeText = (spine: Spine, changed: readonly Pick<IChangeLocation, "path" | "section_id" | "proposal">[], query: string, limit = 20): string => {
  const sections = new Set(changed.map((l) => l.section_id))
  const edited = new Set(changed.map((l) => l.path))
  const neighbours = listElements(spine)
    .filter((e) => !edited.has(e.path) && sections.has(sectionOfElement(spine, e.path)))
    .slice(0, limit)
  const shown = new Set([...edited, ...neighbours.map((e) => e.path)])
  // Giá trị sau khi sửa là JSON ⇒ chỉ lấy giá trị chữ (tên khoá như "business_rule_ids" kéo mọi phần tử vào)
  const text = `${query}\n${changed.map((l) => plainValues(l.proposal?.new_text ?? l.proposal?.comment_text ?? "")).join("\n")}`
  const others = relatedElements(spine, text, { exclude: [...shown] })
  const passages = relatedPassages(spine, text, { exclude: [...shown] })
  const lines = [
    truncate(neighbours.map((e) => `[${e.path}] (${sectionOfElement(spine, e.path)}) ${truncate(valueText(e.value), 600)}`).join("\n"), NEIGHBOURS_CHARS),
    ...others.map((e) => `[${e.path}] (${e.section_id}) ${e.text}`),
    ...(passages.length ? ["Passages kept verbatim:", ...passages] : [])
  ].filter(Boolean)
  return lines.join("\n") || "(none)"
}

/** FLF-519: vi phạm "AI chưa sửa theo câu trả lời đã chọn" của mâu thuẫn đã quyết (C-5 không hỏi lại). */
/** Trần chữ của danh sách thay đổi gửi AI kiểm cả CR — CR lớn vẫn phải đủ mọi chỗ, nếu không AI tưởng phần bị cắt "chưa làm". */
export const CONSISTENCY_EDITS_LIMIT = 30_000

/** Trần chữ trước / sau của một phần tử in nguyên; dài hơn ⇒ chỉ in dòng đã đổi. */
const EDIT_TEXT_LIMIT = 1500
const CHANGED_LINES_LIMIT = 12_000

/** Dòng chữ của giá trị đã lưu: mục riêng ⇒ một dòng mỗi dòng bảng / đoạn; phần tử khác ⇒ từng dòng JSON. */
const textLines = (json: string): string[] => {
  try {
    const value: unknown = JSON.parse(json)
    if (value && typeof value === "object" && Array.isArray((value as { blocks?: unknown }).blocks)) return elementText(value).split("\n")
  } catch {
    // Không phải JSON ⇒ so theo dòng chữ
  }
  return json.split("\n")
}

/** Dòng chỉ có ở một phía (tính cả số lần lặp), giữ thứ tự: `- ` bản cũ rồi `+ ` bản mới. */
export const changedLines = (before: string, after: string): string => {
  const only = (own: readonly string[], other: readonly string[]): string[] => {
    const left = new Map<string, number>()
    for (const line of other) left.set(line, (left.get(line) ?? 0) + 1)
    return own.filter((line) => {
      const n = left.get(line) ?? 0
      if (n > 0) left.set(line, n - 1)
      return n === 0
    })
  }
  const [b, a] = [textLines(before), textLines(after)]
  return [...only(b, a).map((l) => `  - ${l.trim()}`), ...only(a, b).map((l) => `  + ${l.trim()}`)].join("\n")
}

/** Chỗ sửa chỉ vẽ lại hình (`custom_sections[…].blocks` mang `diagram`) — nội dung là JSON khối hình, AI không cần đọc. */
const isFigureRedraw = (l: Pick<IChangeLocation, "proposal">): boolean =>
  (l.proposal?.spine_ops ?? []).some((o) => opPath(o).endsWith(".blocks") && JSON.stringify((o as { value?: unknown }).value ?? null).includes('"diagram"'))

/**
 * Danh sách thay đổi cho AI kiểm cả CR (`cr_consistency`). Hình vẽ lại chỉ ghi một dòng và xếp sau cùng: trước đây mỗi hình là
 * hai khối JSON ~1.500 chữ, cộng lại vượt trần 8.000 nên các chỗ sửa xếp sau (use case mới, UC01…) bị cắt mất và AI báo
 * `request_not_met` dù CR đã làm đủ.
 */
export const consistencyEditsText = (
  changed: readonly Pick<IChangeLocation, "location_id" | "path" | "section_id" | "conclusion" | "proposal">[],
  sectionTitle: (sectionId: string) => string,
  limit = CONSISTENCY_EDITS_LIMIT
): string => {
  const where = (l: Pick<IChangeLocation, "section_id">) => (l.section_id === "misc" ? "-" : `${l.section_id} ${sectionTitle(l.section_id)}`)
  const figure = (l: (typeof changed)[number]) => l.conclusion === "edit" && isFigureRedraw(l)
  const line = (l: (typeof changed)[number]): string => {
    if (l.conclusion !== "edit") return `[${l.location_id}][${l.path}] (comment) ${l.proposal?.comment_text}`
    if (isFigureRedraw(l)) return `[${l.location_id}][${l.path}] (${where(l)}) figure redrawn from the updated data (no text change)`
    const before = l.proposal?.old_text ?? ""
    const after = l.proposal?.new_text ?? ""
    // FLF-551: phần tử dài mà cắt đầu thì chỗ đổi nằm sau không tới được AI (sửa đúng vẫn bị báo chưa làm) ⇒ chỉ gửi dòng đã đổi
    if (l.proposal?.new_text && Math.max(before.length, after.length) > EDIT_TEXT_LIMIT) {
      return `[${l.location_id}][${l.path}] (${where(l)}) long element, only the changed lines are shown (- before, + after)\n${truncate(changedLines(before, after), CHANGED_LINES_LIMIT)}`
    }
    return `[${l.location_id}][${l.path}] (${where(l)})\n  before: ${truncate(before, EDIT_TEXT_LIMIT)}\n  after: ${truncate(after, EDIT_TEXT_LIMIT)}`
  }
  const ordered = [...changed.filter((l) => !figure(l)), ...changed.filter(figure)]
  return truncate(ordered.map(line).join("\n"), limit)
}

export const DECIDED_CONTRADICTION_RULE = "contradiction_decided"

export type ContradictionPlan = { kind: "ask"; question: NewContradiction } | { kind: "decided"; answer: string } | { kind: "flag" }

/**
 * FLF-519 (BF C-5 "mâu thuẫn chưa hỏi thì hỏi một lần; đã hỏi rồi thì thành cờ vàng"): xếp từng mâu thuẫn C-5 thấy.
 * - Cùng quyết định với câu đã hỏi kể từ lần gộp lệnh cuối (chung ≥ 1 mã: hệ quả của câu trả lời, vd use case khác còn ghi
 *   giá trị cũ; khoá = mã nhận xét nhắc, chỉ thêm path vị trí bị nhận xét khi nhận xét nhắc dưới 2 mã) và có câu trả lời
 *   ⇒ `decided` (AI sửa theo câu trả lời); bỏ trống (= giữ như cũ) ⇒ `flag`.
 * - Quyết định mới ⇒ `ask`, trừ khi CR đã có MAX_CLARIFY_ROUNDS vòng hỏi mâu thuẫn kể từ lần gộp lệnh cuối ⇒ `flag`.
 */
export const planContradictions = (
  cr: Pick<IChangeRequest, "clarifications" | "amendments" | "flag_ids">,
  /** `refs`: mã nhắc trong nhận xét (khoá lưu lại khi hỏi); `at`: path vị trí bị nhận xét (chỉ để nhận ra hệ quả của quyết định cũ). */
  found: readonly { question: string; refs: readonly string[]; at?: readonly string[]; suggestions?: readonly string[]; suggestion_edits?: readonly (readonly string[])[] }[],
  name: (text: string) => string = (t) => t,
  language: UserLocale = "vi"
): ContradictionPlan[] => {
  // Gộp lệnh mới (amend) có thể đổi ý ⇒ chỉ quyết định từ sau lần gộp lệnh cuối mới còn hiệu lực
  const after = cr.amendments?.length ? cr.amendments[cr.amendments.length - 1].after_round : 0
  const asked = askedQuestions({ clarifications: cr.clarifications.slice(after) })
  const capped = contradictionRounds(cr) >= MAX_CLARIFY_ROUNDS
  const fresh = new Set<number>()
  const plans: ContradictionPlan[] = found.map((f, i) => {
    const own = normalizeRefs(f.refs)
    const key = own.length >= 2 ? own : normalizeRefs([...own, ...(f.at ?? [])])
    const prior = priorDecision(asked, { named: name(f.question), refs: key }, 1)
    if (prior >= 0) return asked[prior].contradiction && asked[prior].answer ? { kind: "decided", answer: asked[prior].answer } : { kind: "flag" }
    if (capped) return { kind: "flag" }
    fresh.add(i)
    return { kind: "flag" }
  })
  // Câu mới: chống trùng giữa chính chúng (cùng luật C-2); câu bị gộp vào câu trước thì không hỏi lần nữa
  const freshList = [...fresh]
  const kept = newContradictions(cr, freshList.map((i) => ({ question: found[i].question, suggestions: found[i].suggestions ?? [], refs: found[i].refs, suggestion_edits: found[i].suggestion_edits })), language, { name, alwaysChoices: true })
  const byQuestion = new Map(kept.map((k) => [k.question, k]))
  for (const i of freshList) {
    const k = byQuestion.get(found[i].question.trim())
    if (k) {
      plans[i] = { kind: "ask", question: k }
      byQuestion.delete(found[i].question.trim())
    }
  }
  return plans
}

/**
 * FLF-367: mâu thuẫn C-5 thấy ⇒ hỏi người yêu cầu (`verifying → clarifying → awaiting_answers`) thay vì ghi chú vàng.
 * Câu hỏi = nhận xét (trích cả hai phía) + lựa chọn; câu đã hỏi ở vòng trước thì thôi. Vị trí không sửa tay bỏ kết luận
 * để C-4 đề xuất lại theo câu trả lời (khoá giữ nguyên như luồng gộp lệnh `amend`; C-3 tìm lại vị trí như thường).
 */
const askContradictions = async (cr: IChangeRequest, locations: IChangeLocation[], questions: NewContradiction[]): Promise<void> => {
  for (const l of locations) {
    if (l.manual) continue
    l.conclusion = null
    l.reason = null
    l.proposal = null
    l.verify = null
    l.redo_count = 0
    l.redo_reasons = []
  }
  await Promise.all(locations.map((l) => l.save()))
  await regroup(cr)
  await transitionCr(cr, "clarifying")
  cr.clarifications.push({
    round: cr.clarifications.length + 1,
    questions: questions.map((q) => q.question),
    answers: [],
    suggestions: questions.map((q) => q.suggestions),
    kinds: questions.map(() => "contradiction" as const),
    contradiction_refs: questions.map((q) => q.refs ?? []),
    suggestion_edits: questions.map((q) => q.suggestion_edits ?? [])
  })
  cr.markModified("clarifications")
  await transitionCr(cr, "awaiting_answers")
}

type AiFlag = { rule: string; message: string }

/** Nhận xét AI của lần kiểm trước, theo vị trí (vị trí vừa đề xuất lại có `verify = null` ⇒ không còn nhận xét). */
export const previousFlags = (locations: readonly Pick<IChangeLocation, "location_id" | "verify">[]): Map<string, AiFlag[]> =>
  new Map(locations.flatMap((l) => (l.verify?.ai_flags.length ? [[l.location_id, l.verify.ai_flags.map((f) => ({ rule: f.rule, message: f.message }))] as const] : [])))

export const previousFindingsText = (flags: ReadonlyMap<string, readonly AiFlag[]>): string => {
  const messages = [...new Set([...flags.values()].flat().map((f) => `- (${f.rule}) ${f.message}`))]
  return messages.length ? truncate(messages.join("\n"), 3000) : "(none)"
}

/** FLF-474: vị trí đang mang xung đột chưa được người dùng quyết (quyết xong thì `location.service` xoá `conflict`). */
export const hasOpenConflict = (l: Pick<IChangeLocation, "conflict" | "conclusion">): boolean => !!l.conflict && l.conclusion === "edit"

/** Vì sao CR đã qua kiểm mà vẫn dừng chờ BA ở mức "Chỉ ở mốc chốt" (`null` = được tự ghi). */
export type AutoSubmitHold = "content_removed" | "ai_flags" | "pending_warning" | "kept_violations"

/**
 * FLF-483 (M1-a): điều kiện chặn tự ghi, tách riêng để các ticket khác thêm lý do mà không viết lại khối `autoSubmit`
 * (FLF-469 C.3: `request_not_met`; FLF-448: `pending_warning`, `kept_violations`). Thứ tự xét: xoá nội dung, rồi nhận xét AI.
 * "Xoá nội dung" = có op `remove` **hoặc** mục con có id biến mất sau op `set` (`removedItems`). `after`: Spine sau khi áp
 * mọi op `edit` của CR (`plannedAfterAll`); `null` (op không chạy khô được) ⇒ chỉ còn dấu hiệu op `remove`.
 */
export const autoSubmitHold = (
  spine: Spine,
  locations: readonly (CheckLocation & Pick<IChangeLocation, "verify" | "warning" | "kept_intent" | "kept_violations">)[],
  after: Spine | null
): AutoSubmitHold | null => {
  const editing = locations.filter((l) => l.conclusion === "edit")
  if (editing.some((l) => hasRemoveOp(l.proposal))) return "content_removed"
  if (after && removedItems(spine, after, editing.flatMap(opElements)).length) return "content_removed"
  if (locations.some((l) => (l.verify?.ai_flags?.length ?? 0) > 0)) return "ai_flags"
  if (locations.some((l) => hasPendingWarning(l))) return "pending_warning"
  if (locations.some((l) => (l.kept_violations?.length ?? 0) > 0)) return "kept_violations"
  return null
}

/** FLF-555: thêm phần tử C-5 chỉ ra là còn thiếu vào CR (chưa kết luận ⇒ C-4 soạn ở lượt sau, các chỗ khác giữ nguyên). */
const addLocations = async (cr: IChangeRequest, spine: Spine, locations: readonly IChangeLocation[], paths: readonly string[]): Promise<IChangeLocation[]> => {
  const have = new Set(locations.map((l) => l.path))
  const fresh = [...new Set(paths)].filter((p) => !have.has(p))
  if (!fresh.length) return []
  const last = locations.reduce((n, l) => Math.max(n, Number(l.location_id.slice(1)) || 0), 0)
  return ChangeLocation.insertMany(
    locationsOfPaths(spine, fresh).map((f, i) => ({ projectId: cr.projectId, cr_id: cr.cr_id, location_id: formatLocationId(last + i + 1), ...f, ...(cr.proceed_after_warning ? { kept_intent: true } : {}) }))
  ) as unknown as Promise<IChangeLocation[]>
}

export const runVerify = async (cr: IChangeRequest, userId: string): Promise<void> => {
  assertCrStatus(cr, ["proposing", "manual_fix", "ready_to_submit", "verifying"], "verifying")
  await transitionCr(cr, "verifying")
  cr.paused = null
  await cr.save()
  const record = await spineRepository.get(String(cr.projectId))
  if (!record) throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", spineRepository.SPINE_NOT_FOUND)
  const spine = stripRecord(record)
  const locations: IChangeLocation[] = await ChangeLocation.find({ projectId: cr.projectId, cr_id: cr.cr_id }).sort({ location_id: 1 })
  // FLF-552: chỗ khác của CR có thể vừa đổi / bị bỏ ⇒ tính lại phần danh sách thông báo đi theo bảng
  await syncTableEdits(spine, locations, String(cr.projectId))
  // Sửa tay / "Sửa lại" cũng có thể mang id trùng ⇒ đổi trước khi chạy khô (FLF-307)
  await fixDuplicateIds(spine, locations, String(cr.projectId))
  // Đề xuất của vị trí khác có thể đã đổi (sửa tay, "Sửa lại") ⇒ kết luận vẽ lại sơ đồ gốc tính lại trước khi kiểm (§4.13)
  await refreshDiagramLocations(spine, locations)
  const locks = ownedElements(cr.cr_id, locations)

  // QLHS 11/11 bug #17: chữ mới phải cùng ngôn ngữ tài liệu — lệch ⇒ vi phạm, AI làm lại như mọi lỗi kiểm code
  const language = await crDocumentLanguage(String(cr.projectId), spine)
  const outOfScope = await loadOutOfScopeSections(String(cr.projectId))
  const scopeOf = (l: IChangeLocation) => outOfScopeKind(spine, l, outOfScope)
  // FLF-474 (7a): chỗ còn xung đột (người khác đã sửa, chờ người dùng quyết ở màn 3 cột) không kiểm như chỗ thường —
  // đề xuất của nó đã cũ, kiểm sẽ báo `value_changed` rồi AI tự soạn lại đè phần người khác vừa sửa (BF A5)
  const inConflict = (l: IChangeLocation) => hasOpenConflict(l)
  const checked = locations.filter((l) => !inConflict(l))
  const violations = new Map(locations.map((l) => [l.location_id, inConflict(l) ? [] : checkLocation(cr, l, spine, locks, language, scopeOf(l))]))
  const exempt = new Set(locations.filter((l) => scopeOf(l) === "text").map((l) => l.location_id))
  for (const [locId, vs] of checkSpineOps(spine, cr, checked, exempt)) violations.set(locId, [...(violations.get(locId) ?? []), ...vs])
  // FLF-469 (C.1): yêu cầu chính (xoá / thêm cả chức năng) phải thật sự được làm
  for (const [locId, vs] of checkRequestDone(cr, spine, afterAllOps(spine, cr, locations), locations)) violations.set(locId, [...(violations.get(locId) ?? []), ...vs])
  // FLF-555: đáp án người yêu cầu đã chọn phải được làm đủ - phần tử nó đòi sửa mà còn để nguyên thì chính phần tử đó trượt
  const required = new Map(requiredEdits(cr, spine).map((r) => [r.path, r.answer]))
  for (const l of checked) {
    const answer = required.get(l.path)
    if (!answer || l.conclusion === null || !leftUnedited(l)) continue
    violations.set(l.location_id, [...(violations.get(l.location_id) ?? []), { rule: ANSWER_NOT_APPLIED_RULE, message: `Bạn đã chọn "${humanizeText(answer)}" nhưng chỗ này chưa được sửa theo.` }])
  }
  // C-5 "giữ theo ý mình": lỗi luật BA đã giữ không tính (cờ đỏ thật hiện sau khi ghi)
  for (const l of locations) if (l.kept_violations.length) violations.set(l.location_id, withoutKept(violations.get(l.location_id) ?? [], l.kept_violations))
  // FLF-473 (B14): câu đếm phải khớp số đúng SAU khi ghi cả CR — op đã lỗi thì bỏ qua (checkSpineOps đã báo lỗi thật)
  const countAfter = plannedAfterAll(spine, locations)
  if (countAfter) for (const [locId, vs] of checkCountMentions(countAfter, locations)) violations.set(locId, [...(violations.get(locId) ?? []), ...vs])
  // FLF-483 (#32): CR đổi giá trị mà phần tử còn ghi giá trị cũ ở chỗ khác — chặn một vòng, sau đó hạ thành nhận xét vàng
  const oldValues = checkOldValueLeft(spine, checked)
  for (const [locId, vs] of oldValues.violations) violations.set(locId, [...(violations.get(locId) ?? []), ...vs])

  // AI consistency (FLF-307): chỉ khi cả CR đã qua kiểm code — vòng nào còn trượt thì AI làm lại, nhận xét lúc đó vô
  // ích. Không vị trí nào đổi đề xuất kể từ lần kiểm trước (`verify` còn nguyên) ⇒ giữ nhận xét cũ, không gọi lại: mỗi
  // lượt gọi ra một bộ nhận xét khác, người dùng tưởng sửa mãi không hết.
  const previous = previousFlags(locations)
  const codeOk = locations.every((l) => !violations.get(l.location_id)?.length)
  const changed = checked.filter((l) => l.conclusion === "edit" || l.conclusion === "comment")
  const aiFlags = new Map(previous)
  if (codeOk && changed.some((l) => l.verify === null)) {
    // Vị trí vừa đề xuất lại bỏ nhận xét cũ (có thể đã sửa đúng chỗ đó); AI thấy mọi nhận xét cũ để không nêu lại
    for (const l of changed) if (l.verify === null) aiFlags.delete(l.location_id)
    const replyLanguage = crReplyLanguage(crRequesterText(cr), await accountLocaleOf(userId))
    const result = await withMeteredAi<FindingsOutput>({ projectId: String(cr.projectId), userId, stepId: `C-5:${cr.cr_id}` }, ActionType.CR_CONSISTENCY, {
      ...crHeader(cr),
      answers: answersText(cr),
      previous_findings: previousFindingsText(previous),
      edits: consistencyEditsText(changed, (sectionId) => titleOfSection(spine, sectionId)),
      scope: scopeText(spine, changed, `${cr.title}\n${crHeader(cr).description}\n${answersText(cr)}`),
      glossary: glossaryText(spine)
    }, { replyLanguage })
    if (!result.ok) {
      cr.paused = { reason: result.reason, at: new Date() }
      await cr.save()
      return
    }
    // FLF-367 + FLF-519: mâu thuẫn mới (khác quyết định đã hỏi) ⇒ hỏi người yêu cầu một lần; đã quyết ⇒ AI sửa lại theo câu
    // trả lời (vi phạm chặn, tối đa MAX_REDO_PER_LOCATION lần), không hỏi lại; quá trần / bỏ trống ⇒ ghi chú vàng như cũ
    const hitsOf = (sectionId: string) => {
      const hit = changed.filter((c) => c.section_id === sectionId)
      return hit.length ? hit : changed.slice(0, 1)
    }
    const contradictionFindings = result.data.findings.filter((f) => f.rule === "contradiction")
    const plans = planContradictions(
      cr,
      contradictionFindings.map((f) => ({ question: humanizeText(f.message), refs: elementCodes(f.message), suggestions: (f.suggestions ?? []).map(humanizeText), suggestion_edits: f.suggestion_edits,
        at: hitsOf(f.section_id).flatMap((l) => (l.path.includes("[id=") ? [l.path] : []))
      })),
      // FLF-474: so với câu đã lưu (đã đổi mã sang tên) theo độ trùng từ, không nguyên văn
      (text) => nameElementIds(text, spine, internalElementNames(spine)),
      replyLanguage
    )
    const toAsk = plans.flatMap((p) => (p.kind === "ask" ? [p.question] : []))
    if (toAsk.length) {
      await askContradictions(cr, locations, toAsk)
      return
    }
    /**
     * FLF-555: phần tử còn phải đổi thì nhận xét mới hết: `fix_in` của model, không có thì phần tử nhắc trong câu mà CR chưa sửa,
     * rồi mới tới vị trí sửa cùng mục. Không bao giờ gắn sang một chỗ sửa khác: chỗ đó soạn lại mấy lần cũng không hết lỗi.
     * `here` = vị trí của CR, `missing` = phần tử chưa có trong CR.
     */
    const placesOf = (f: { section_id: string; message: string; fix_in?: string[] }): { here: IChangeLocation[]; missing: string[] } => {
      const byPath = new Map(locations.map((l) => [l.path, l]))
      const touched = new Set(changed.map((l) => l.path))
      const given = elementPathsOf(spine, f.fix_in ?? [])
      const mentioned = elementPathsOf(spine, elementCodes(f.message))
      const untouched = mentioned.filter((p) => !touched.has(p))
      const paths = given.length ? given : untouched.length ? untouched : mentioned
      if (!paths.length) return { here: changed.filter((c) => c.section_id === f.section_id), missing: [] }
      return { here: paths.flatMap((p) => byPath.get(p) ?? []), missing: paths.filter((p) => !byPath.has(p)) }
    }
    const pending: { path: string; violation: VerifyViolation }[] = []
    const redoFindings = new Set<(typeof contradictionFindings)[number]>()
    contradictionFindings.forEach((f, i) => {
      const p = plans[i]
      if (p.kind !== "decided") return
      const { here, missing } = placesOf(f)
      // Câu tự gõ / lựa chọn mặc định không kèm danh sách phần tử ⇒ chỗ bị sót được thêm vào CR cho AI xem (một lần)
      const added = answerListsEdits(cr, p.answer) ? [] : missing
      const targets = here.filter((l) => changed.includes(l) && !l.manual && l.redo_count < MAX_REDO_PER_LOCATION)
      if (!targets.length && !added.length) return
      redoFindings.add(f)
      const message = `Mâu thuẫn này đã được quyết: "${p.answer}". Sửa lại cho đúng câu trả lời đó: ${humanizeText(f.message)}`
      for (const l of targets) violations.set(l.location_id, [...(violations.get(l.location_id) ?? []), { rule: DECIDED_CONTRADICTION_RULE, message }])
      for (const path of added) pending.push({ path, violation: { rule: DECIDED_CONTRADICTION_RULE, message } })
    })
    // FLF-469 (C.2): `request_not_met` = yêu cầu chính chưa được làm ⇒ vi phạm chặn (quay về soạn lại, 2 lần rồi sửa tay),
    // không phải ghi chú vàng. Gắn vào vị trí ghi chú (chỗ đáng lẽ phải làm), không có thì vị trí sửa đầu tiên.
    const notMet = result.data.findings.filter((f) => f.rule === "request_not_met")
    // FLF-555: model chỉ ra phần tử còn thiếu ⇒ gắn đúng phần tử đó (chưa có trong CR thì thêm vào). Người dùng đã tự quyết chỗ
    // đó (bỏ / giữ nguyên) thì chỉ còn là ghi chú vàng.
    const settled = new Set<(typeof notMet)[number]>()
    for (const f of notMet) {
      const violation = { rule: "request_not_met", message: `Yêu cầu chính chưa làm: ${humanizeText(f.message)}` }
      const { here, missing } = f.fix_in?.length ? placesOf(f) : { here: [], missing: [] }
      const open = here.filter((l) => !l.manual)
      if (here.length && !open.length && !missing.length) {
        settled.add(f)
        continue
      }
      for (const path of missing) pending.push({ path, violation })
      const holders = open.length || missing.length ? open : [changed.find((l) => l.conclusion === "comment") ?? changed[0]]
      for (const l of holders) violations.set(l.location_id, [...(violations.get(l.location_id) ?? []), violation])
    }
    for (const l of await addLocations(cr, spine, locations, pending.map((x) => x.path))) {
      locations.push(l)
      violations.set(l.location_id, pending.filter((x) => x.path === l.path).map((x) => x.violation))
    }
    for (const f of result.data.findings.filter((x) => (x.rule !== "request_not_met" || settled.has(x)) && !redoFindings.has(x))) {
      // Nhận xét gắn vào vị trí sửa cùng section; không khớp section nào thì vị trí sửa đầu tiên (người duyệt vẫn thấy)
      const hit = changed.filter((c) => c.section_id === f.section_id)
      const flag = { rule: f.rule, message: humanizeText(f.message) }
      for (const l of hit.length ? hit : changed.slice(0, 1)) {
        const mine = aiFlags.get(l.location_id) ?? []
        if (!mine.some((x) => x.message === flag.message)) aiFlags.set(l.location_id, [...mine, flag])
      }
    }
  }

  // FLF-469: cờ vàng gắn / xoá use case theo chức năng - tính lại mỗi lần (Spine sau lô có thể đã đổi), chạy cả khi lượt AI không chạy
  for (const [locId, flags] of aiFlags) aiFlags.set(locId, flags.filter((f) => !FUNCTION_LINK_FLAG_RULES.includes(f.rule)))
  for (const [locId, flags] of structuralLinkFlags(cr, spine, countAfter, locations)) aiFlags.set(locId, [...(aiFlags.get(locId) ?? []), ...flags])

  // FLF-483: nhận xét "giá trị cũ còn sót" tính lại mỗi lần (đề xuất đổi thì nhận xét đổi theo)
  for (const [locId, flags] of aiFlags) aiFlags.set(locId, flags.filter((f) => f.rule !== OLD_VALUE_LEFT_RULE))
  for (const [locId, flags] of oldValues.flags) aiFlags.set(locId, [...(aiFlags.get(locId) ?? []), ...flags])

  const at = new Date()
  const failing: IChangeLocation[] = []
  for (const l of locations) {
    const vs = violations.get(l.location_id) ?? []
    l.verify = { code_ok: vs.length === 0, violations: vs, ai_flags: aiFlags.get(l.location_id) ?? [], at }
    if (vs.length) failing.push(l)
  }
  const stillConflicting = locations.some(inConflict)
  let next: "ready_to_submit" | "proposing" | "manual_fix" = "ready_to_submit"
  if (stillConflicting) {
    // Còn chỗ xung đột chưa quyết ⇒ dừng ở `manual_fix`, không để AI soạn lại (không tăng `redo_count`)
    next = "manual_fix"
  } else if (failing.length) {
    // Lỗi luật ở chỗ BA đã "Vẫn làm" ⇒ hỏi BA ngay (giữ theo ý mình hoặc đổi hướng), không tốn lượt AI làm lại
    const keptIntentFails = failing.some((l) => l.kept_intent && isKeepable(l.verify?.violations ?? []))
    next = keptIntentFails || failing.some((l) => l.manual || l.redo_count >= MAX_REDO_PER_LOCATION) ? "manual_fix" : "proposing"
    if (next === "proposing") for (const l of failing) l.redo_count += 1
  }
  // FLF-555: đề xuất soạn lại phải kèm lý do; đạt kiểm rồi thì thôi
  for (const l of locations) l.redo_reasons = next === "proposing" && failing.includes(l) ? (l.verify?.violations ?? []).map((v) => ({ rule: v.rule, message: v.message })) : failing.includes(l) ? (l.redo_reasons ?? []) : []
  await Promise.all(locations.map((l) => l.save()))
  await transitionCr(cr, next)
  // FLF-337: mức "Chỉ ở mốc chốt" sau baseline — CR qua C-5 (Code + AI không phàn nàn) tự xác nhận, ghi vào bản nháp (C-6 FLF-330).
  // Nguồn + người yêu cầu đã bắt buộc lúc tạo; Lead duyệt gói (C-7) vẫn là cổng cứng. AI có nhận xét ⇒ để BA xem.
  // BF §3.2 mức duyệt: CR có xoá nội dung, có cảnh báo AI chưa quyết hoặc có lỗi luật BA giữ theo ý mình luôn dừng chờ BA.
  if (next === "ready_to_submit" && spine.project.review_mode === "milestones" && autoSubmitHold(spine, locations, countAfter) === null) {
    await submitCr(cr, userId)
    // Kiểm lại lúc ghi thấy lỗi mới ⇒ CR quay về `manual_fix`, không ghi: không báo "tự ghi"
    if (cr.status !== "written") return
    await recordAutoPass(String(cr.projectId), `C-6:${cr.cr_id}`, "Chỉ ở mốc chốt: change request qua kiểm tự ghi vào bản nháp", `${cr.cr_id} ${cr.title}`)
  }
}
