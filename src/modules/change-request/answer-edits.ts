/**
 * Đáp án của câu hỏi mâu thuẫn quyết phần tử nào phải sửa (FLF-555).
 *
 * Mỗi lựa chọn mang danh sách phần tử sẽ sửa nếu được chọn (`suggestion_edits`, model trả cùng lúc với lựa chọn). Người dùng
 * bấm chọn ⇒ code biết chắc phần tử nào phải vào CR và phải được sửa, không để model tự quyết lại ở từng bước: trước đây
 * model lúc sửa đủ, lúc chỉ sửa một chỗ rồi C-5 bắt soạn lại nhầm chỗ đó.
 * Không suy phần tử từ chữ của lựa chọn: "giữ riêng FR-3.7.7 như cũ" cũng nhắc mã nhưng không phải sửa.
 */

import { ownerStepOf } from "../spine/section-registry.js"
import type { Spine } from "../spine/spine.types.js"
import type { IChangeRequest } from "./change-request.model.js"
import type { IChangeLocation } from "./change-location.model.js"
import { elementPathOf, listElements, sectionOfElement, type FoundLocation } from "./spine-location.js"

export const ANSWER_NOT_APPLIED_RULE = "answer_not_applied"

const key = (text: string): string => text.replace(/\s+/g, " ").trim().toLowerCase()
const codeOf = (ref: string): string => (/\[id=([^\]]+)\]/.exec(ref)?.[1] ?? ref).replace(/\s+/g, "").toUpperCase()

/** Mã (`FR-3.7.5`) hoặc path (`functions[id=FR-3.7.5].abnormal`) ⇒ path phần tử có thật trong Spine; mã lạ bị bỏ. */
export const elementPathsOf = (spine: Spine, refs: readonly string[]): string[] => {
  if (!refs.length) return []
  const paths = listElements(spine).map((e) => e.path)
  const byCode = new Map<string, string>()
  for (const p of paths) if (!byCode.has(codeOf(p))) byCode.set(codeOf(p), p)
  const known = new Set(paths)
  return [
    ...new Set(
      refs.flatMap((r) => {
        const exact = elementPathOf(r.trim())
        const found = exact && known.has(exact) ? exact : byCode.get(codeOf(r))
        return found ? [found] : []
      })
    )
  ]
}

export interface RequiredEdit {
  path: string
  /** Câu trả lời đòi sửa phần tử này. */
  answer: string
}

/**
 * Phần tử mà các đáp án đã chọn đòi sửa. Chỉ tính vòng hỏi từ lần gộp lệnh cuối (lệnh mới có thể đổi ý). Vòng sau thắng: cùng
 * phần tử mà đáp án sau không sửa nữa ⇒ bỏ khỏi danh sách. Câu tự gõ không có danh sách ⇒ model đọc như trước.
 */
export const requiredEdits = (cr: Pick<IChangeRequest, "clarifications" | "amendments">, spine: Spine): RequiredEdit[] => {
  const after = cr.amendments?.length ? cr.amendments[cr.amendments.length - 1].after_round : 0
  const out = new Map<string, string>()
  for (const round of (cr.clarifications ?? []).slice(after)) {
    round.questions.forEach((_, i) => {
      const answer = round.answers[i]?.trim()
      const options = round.suggestion_edits?.[i]
      if (!answer || !options?.length) return
      const picked = (round.suggestions?.[i] ?? []).findIndex((s) => key(s) === key(answer))
      if (picked < 0) return
      for (const path of elementPathsOf(spine, options.flat())) out.delete(path)
      for (const path of elementPathsOf(spine, options[picked] ?? [])) out.set(path, answer)
    })
  }
  return [...out].map(([path, answer]) => ({ path, answer }))
}

/** Câu trả lời này là một lựa chọn có sẵn danh sách phần tử phải sửa (khác với câu tự gõ / lựa chọn mặc định). */
export const answerListsEdits = (cr: Pick<IChangeRequest, "clarifications">, answer: string): boolean =>
  (cr.clarifications ?? []).some((round) =>
    round.questions.some((_, i) => key(round.answers[i] ?? "") === key(answer) && (round.suggestions?.[i] ?? []).some((s, j) => key(s) === key(answer) && !!round.suggestion_edits?.[i]?.[j]?.length))
  )

/** Vị trí C-3 cho đúng các phần tử này (không tìm lan sang chỗ nhắc tên chúng). */
export const locationsOfPaths = (spine: Spine, paths: readonly string[]): FoundLocation[] =>
  paths.map((path) => {
    const section_id = sectionOfElement(spine, path)
    return {
      path,
      section_id,
      found_by: ["spine_link"],
      entity_paths: [path],
      owner_step: section_id === "misc" || section_id.startsWith("custom:") ? null : ownerStepOf(section_id, spine)
    }
  })

/**
 * Đáp án đòi sửa mà vị trí chưa là bản sửa. Người dùng tự quyết chỗ đó (`manual`, vd bấm Bỏ) hoặc AI đang cảnh báo chờ người dùng
 * chọn thì không tính.
 */
export const leftUnedited = (l: Pick<IChangeLocation, "conclusion" | "manual" | "warning" | "kept_intent">): boolean =>
  !l.manual && l.conclusion !== "edit" && !(l.warning && !l.kept_intent)
