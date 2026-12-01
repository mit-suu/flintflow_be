/**
 * FLF-511 — hệ thống chọn hình đích cho phần tử mới của CR (spec mục 5.3). Khung chữ ký do bước nền chốt; thân hàm do
 * bước CR (agent C) viết. Người tạo CR chỉ duyệt Thay / Giữ, không chọn hình đích.
 *
 * Cách chia của file suy từ `members` của các chỗ hình gốc, không đoán theo chữ trong chú thích.
 */

import type { OriginalSlot } from "../spine/original-diagram.js"
import type { Spine } from "../spine/spine.types.js"

/** Cách file chia hình use case. `unknown` ⇒ cần điểm chung hoặc AI chọn. */
export type FileGrouping = "feature" | "actor" | "overview" | "unknown"

/** Khoá hình đích mới: `new:<khoá nhóm>`. Phần tử mới cùng nhóm dùng chung một khoá. */
export const NEW_TARGET_PREFIX = "new:"

export const isNewTarget = (target: string): boolean => target.startsWith(NEW_TARGET_PREFIX)

/** Hình đích của một phần tử mới. `target` là khoá chỗ (`OriginalSlot.key`) hoặc `new:<khoá nhóm>`; `reason` cho người duyệt. */
export interface DiagramTarget {
  element_id: string
  target: string
  reason: string
}

/** Phần tử CR thêm cần có chỗ trên sơ đồ. */
export interface NewDiagramElement {
  id: string
  entity: "use_cases" | "actors"
}

/** Suy cách file chia hình từ `members` của các chỗ `role = usecase` (spec 5.2). */
export const fileGrouping = (_slots: readonly OriginalSlot[], _spine: Spine): FileGrouping => {
  throw new Error("FLF-511: fileGrouping chưa cài đặt")
}

/**
 * Hình đích cho từng phần tử mới. Cách chia `unknown` mà không chọn được theo điểm chung ⇒ giá trị `null` (để AI chọn trong
 * lượt `cr-propose`). Ngưỡng "đầy" = số `members` của hình lớn nhất trong file.
 */
export const chooseTargets = (
  _elements: readonly NewDiagramElement[],
  _slots: readonly OriginalSlot[],
  _grouping: FileGrouping,
  _spine: Spine
): Map<string, DiagramTarget | null> => {
  throw new Error("FLF-511: chooseTargets chưa cài đặt")
}

/** Chú thích cho hình mới, bắt chước mẫu chú thích của file (vd "Use Cases - <tên>"); file không có chú thích ⇒ "". */
export const captionLike = (_slots: readonly OriginalSlot[], _name: string): string => {
  throw new Error("FLF-511: captionLike chưa cài đặt")
}
