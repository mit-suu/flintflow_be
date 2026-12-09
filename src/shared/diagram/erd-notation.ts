/**
 * Ký pháp ERD của một dự án (§3.1.5). Mỗi tài liệu dùng đúng một ký pháp; lựa chọn nằm ở `Project.erdNotation`, KHÔNG
 * nằm trong Spine — renderer là hàm thuần của Spine nên nhận ký pháp qua `RenderContext`, và hash sơ đồ (`erd`) gồm
 * ký pháp để đổi ký pháp ⇒ `diagram_stale` ⇒ vẽ lại.
 */

import type { ScreenMockupState, ScreenTheme } from "./screen-theme.js"
import type { SequenceLevel } from "./sequence-level.js"

export const ERD_NOTATIONS = ["chen", "crowsfoot", "idef1x"] as const
export type ErdNotation = (typeof ERD_NOTATIONS)[number]

/** Dùng khi vẽ lúc dự án chưa chọn (FLF-418: field thiếu = chưa chọn, S-4.5 hỏi trong khung chat). */
export const DEFAULT_ERD_NOTATION: ErdNotation = "chen"

/** Dữ liệu ngoài Spine mà renderer / hash sơ đồ cần thêm. Thiếu field ⇒ mặc định. */
export interface RenderContext {
  erdNotation?: ErdNotation
  /** Mức Sequence Diagram (FLF-418) — thiếu ⇒ `system`. */
  sequenceLevel?: SequenceLevel
  /** Theme mockup màn (FLF-410) — thiếu ⇒ `DEFAULT_SCREEN_THEME`. */
  screenTheme?: ScreenTheme
  /** Màn import đã chọn vẽ lại ảnh gốc bằng mockup (FLF-410) — thiếu ⇒ không màn nào. */
  screenMockups?: ScreenMockupState[]
  /** FLF-441: `false` ⇒ dự án không cần Class Diagram — không vẽ. Thiếu ⇒ vẽ. */
  classDiagram?: boolean
  /** FLF-441: `false` ⇒ dự án không cần Sequence Diagram — không vẽ. Thiếu ⇒ vẽ. */
  sequenceDiagram?: boolean
  /** FLF-441: `false` ⇒ mẫu của dự án không phải IEEE ⇒ không vẽ State Machine Diagram. Thiếu ⇒ vẽ. */
  stateMachine?: boolean
  /**
   * Use case có sẵn trong file upload (Spine của baseline `imported`; đang import thì mọi use case hiện có). Có ⇒ hình use case
   * "Other" (use case ngoài mọi ảnh gốc) không gồm chúng: ảnh gốc của file không vẽ thì FlintFlow không vẽ thêm, bản 0.1 giữ đúng
   * file (FLF-511, FLF-361). Chỉ use case thêm sau import (CR) mà chưa có hình mới vào "Other". Thiếu ⇒ như cũ.
   */
  fileUseCaseIds?: readonly string[]
  /**
   * Entity có sẵn trong file upload (cùng nguồn với `fileUseCaseIds`). Có ⇒ class diagram chỉ vẽ cho feature có entity thêm sau
   * import (CR): file không có class diagram thì bản 0.1 không in thêm hình FlintFlow. Thiếu ⇒ như cũ.
   */
  fileEntityIds?: readonly string[]
  /** Function có sẵn trong file upload (cùng nguồn với `fileUseCaseIds`): sequence diagram chỉ vẽ cho function thêm sau import. */
  fileFunctionIds?: readonly string[]
  /**
   * Loại sơ đồ mỗi chủ một hình (class, sequence, activity) mà file upload đã có — theo ảnh gốc nhận diện lúc import
   * (`original-diagram.ts#fileDiagramKinds`).
   * Loại có trong file ⇒ vẽ, sửa như dự án thường; chỉ loại file không có mới không tự thêm cho phần tử của file.
   */
  fileDiagramKinds?: readonly string[]
}

/**
 * Hình mỗi chủ một hình (FLF-511): sequence (function), activity (use case), state machine (entity). Dự án upload mà file KHÔNG
 * có loại đó ⇒ id chủ có sẵn trong file — chủ đó không được vẽ, bản 0.1 không in thêm hình FlintFlow; CR thêm chủ mới thì có
 * hình. File có loại đó (`fileDiagramKinds`) hoặc dự án không upload ⇒ `undefined` (vẽ như cũ).
 */
export const fileOwnerIds = (kind: string, context: RenderContext): readonly string[] | undefined => {
  if (context.fileDiagramKinds?.includes(kind)) return undefined
  return kind === "sequence" ? context.fileFunctionIds : kind === "activity" ? context.fileUseCaseIds : kind === "state_machine" ? context.fileEntityIds : undefined
}

/** Class diagram (mỗi feature một hình): entity của file không sinh hình khi file không có class diagram. */
export const fileClassEntityIds = (context: RenderContext): readonly string[] | undefined =>
  context.fileDiagramKinds?.includes("class") ? undefined : context.fileEntityIds

/** Lọc chủ của hình theo `fileOwnerIds`: bỏ chủ có sẵn trong file. */
export const notFromFile = (kind: string, context: RenderContext): ((ownerId: string) => boolean) => {
  const ids = fileOwnerIds(kind, context)
  if (!ids) return () => true
  const fromFile = new Set(ids)
  return (ownerId) => !fromFile.has(ownerId)
}

export const toErdNotation = (value: unknown): ErdNotation | null =>
  typeof value === "string" && (ERD_NOTATIONS as readonly string[]).includes(value) ? (value as ErdNotation) : null

/** Ký pháp hiệu lực của dự án — field thiếu / lạ ⇒ `chen`. */
export const erdNotationOf = (project: { erdNotation?: unknown } | null | undefined): ErdNotation =>
  toErdNotation(project?.erdNotation) ?? DEFAULT_ERD_NOTATION

/** Người dùng đã chọn ký pháp chưa (chat, cài đặt dự án, hoặc import đọc được từ file). Chưa ⇒ S-4.5 hỏi. */
export const erdNotationChosen = (project: { erdNotation?: unknown } | null | undefined): boolean =>
  toErdNotation(project?.erdNotation) !== null
