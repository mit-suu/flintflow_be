import { assertNoMigrationRunning } from "../template-migration/migration-guard.js"
import mongoose from "mongoose"
import { Comment, CommentCounter, formatCommentId, type CommentResolution, type CommentStatus, type IComment } from "./comment.model.js"
import { resolveAnchor } from "./comment.anchor.js"
import type { CreateCommentDTO } from "../pipeline/pipeline.dto.js"
import { getDocument, NoWorkingDraftError } from "../render/assemble.service.js"
import * as spineRepository from "../spine/spine.repository.js"
import { applyTransaction } from "../spine/op-engine.js"
import { assertProjectUnlocked } from "../spine/draft-lock.js"
import { stepsOf } from "../spine/section-registry.js"
import type { Op } from "../spine/op.types.js"
import type { Change } from "../spine/spine.types.js"
import { isUserVisiblePath, SYSTEM_MANAGED_ROOTS } from "../spine/change.service.js"
import { Membership, type OrgRole } from "../organization/membership.model.js"
import { User } from "../user/user.model.js"
import { notify } from "../notification/notification.service.js"
import { accountLocaleOf } from "../user/account-locale.js"
import { ApiError } from "../../shared/utils/api-error.js"
import type { UserLocale } from "../../shared/i18n/locale.js"

type NoticeKind = "posted" | "replied" | "resolved" | "converted" | "assigned" | "mentioned"

interface NoticeParams {
  project: string
  commentId: string
  label: string
  versionLabel?: string
  text?: string
  crId?: string
}

/** Tiêu đề + nội dung thông báo comment theo ngôn ngữ giao diện của **người nhận** (chưa chọn ⇒ tiếng Việt). */
const NOTICES: Readonly<Record<UserLocale, Readonly<Record<NoticeKind, (p: NoticeParams) => { title: string; body: string }>>>> = {
  vi: {
    posted: (p) => ({ title: `Comment mới ở ${p.project}`, body: `${p.commentId} trên "${p.label}" (${p.versionLabel}): ${p.text}` }),
    replied: (p) => ({ title: `Trả lời mới ở ${p.commentId}`, body: `Trên "${p.label}" (${p.project}): ${p.text}` }),
    resolved: (p) => ({ title: `Comment ${p.commentId} đã được xử lý`, body: `Góp ý của bạn trên "${p.label}" (${p.project}) đã được đánh dấu đã xử lý.` }),
    converted: (p) => ({
      title: `Comment ${p.commentId} đã thành ${p.crId}`,
      body: `Góp ý của bạn trên "${p.label}" đã được ghi nhận thành change request ${p.crId}.`
    }),
    assigned: (p) => ({ title: `Bạn được giao ${p.commentId} ở ${p.project}`, body: `Trên "${p.label}": ${p.text}` }),
    mentioned: (p) => ({ title: `Bạn được nhắc tới ở ${p.commentId}`, body: `Trên "${p.label}" (${p.project}): ${p.text}` })
  },
  en: {
    posted: (p) => ({ title: `New comment in ${p.project}`, body: `${p.commentId} on "${p.label}" (${p.versionLabel}): ${p.text}` }),
    replied: (p) => ({ title: `New reply on ${p.commentId}`, body: `On "${p.label}" (${p.project}): ${p.text}` }),
    resolved: (p) => ({ title: `Comment ${p.commentId} was resolved`, body: `Your comment on "${p.label}" (${p.project}) was marked as resolved.` }),
    converted: (p) => ({ title: `Comment ${p.commentId} became ${p.crId}`, body: `Your comment on "${p.label}" was turned into change request ${p.crId}.` }),
    assigned: (p) => ({ title: `You were assigned ${p.commentId} in ${p.project}`, body: `On "${p.label}": ${p.text}` }),
    mentioned: (p) => ({ title: `You were mentioned in ${p.commentId}`, body: `On "${p.label}" (${p.project}): ${p.text}` })
  }
}

export const commentNotice = async (recipientId: string, kind: NoticeKind, params: NoticeParams): Promise<{ title: string; body: string }> =>
  NOTICES[(await accountLocaleOf(recipientId)) ?? "vi"][kind](params)

/** Người đang thao tác: project đã qua kiểm quyền org, vai trò lấy từ `orgContext`. */
export interface CommentActor {
  projectId: string
  projectName: string
  orgId: string
  userId: string
  role: OrgRole
}

export interface CommentPerson {
  _id: string
  name: string | null
  email: string | null
}

export interface CommentReplyDto {
  author: CommentPerson
  author_role: OrgRole
  text: string
  mentions: CommentPerson[]
  at: string
}

/** `CommentResolution` gửi cho client: người sửa đã đổi thành tên, ngày thành ISO. */
export interface CommentResolutionDto {
  kind: CommentResolution["kind"]
  reason: string | null
  txn: string | null
  spine_version: number | null
  cr_id: string | null
  changed_by: CommentPerson | null
  changed_at: string | null
}

export interface CommentDto {
  comment_id: string
  version: { source: "draft" | "baseline"; baseline_id: string | null; label: string }
  anchor: { section_id: string; block_index: number | null; label: string; excerpt: string | null }
  author: CommentPerson
  author_role: OrgRole
  text: string
  /** Người Lead giao xử lý; `null` = chưa giao. */
  assignee: CommentPerson | null
  /** Người được tag `@`; FE tô sáng "@Tên" theo danh sách này. */
  mentions: CommentPerson[]
  status: CommentStatus
  cr_id: string | null
  handled_by: CommentPerson | null
  handled_at: string | null
  /** Kết luận lượt xử lý (§3.5): `fixed` gắn lượt thay đổi đã sửa, `kept` giữ nguyên kèm lý do. */
  resolution: CommentResolutionDto | null
  /** FLF-271: bước sở hữu mục được ghim (`stepsOf`); mục nhóm / ngoài mẫu ⇒ `[]`. */
  step_ids: string[]
  replies: CommentReplyDto[]
  created_at: string
}

const notFound = (): ApiError => new ApiError(404, "Không tìm thấy comment.", "COMMENT_NOT_FOUND")

// ─── phiên bản đang đọc ─────────────────────────────────────────

interface ResolvedVersion {
  source: "draft" | "baseline"
  baseline_id: string | null
  label: string
}

/** Baseline theo `id` (`BLnnn`) hoặc `snapshot_ref`; bỏ trống ⇒ mới nhất. Lưu `snapshot_ref` để đọc lại đúng bản. */
const resolveVersion = async (projectId: string, input: CreateCommentDTO["version"]): Promise<ResolvedVersion> => {
  if (input.source === "draft") return { source: "draft", baseline_id: null, label: "draft" }
  const record = await spineRepository.get(projectId)
  const baselines = record?.baselines ?? []
  const baseline = input.baseline_id
    ? baselines.find((b) => b.id === input.baseline_id || b.snapshot_ref === input.baseline_id)
    : baselines[baselines.length - 1]
  if (!baseline) throw new ApiError(404, "Không tìm thấy bản baseline này.", "BASELINE_NOT_FOUND")
  return { source: "baseline", baseline_id: baseline.snapshot_ref, label: baseline.version }
}

// ─── đọc ────────────────────────────────────────────────────────

const toPerson = (id: mongoose.Types.ObjectId | null, people: Map<string, CommentPerson>): CommentPerson | null => {
  if (!id) return null
  return people.get(String(id)) ?? { _id: String(id), name: null, email: null }
}

/** Nạp tên người viết của cả lô một lần — tránh populate từng reply. */
const loadPeople = async (comments: readonly IComment[]): Promise<Map<string, CommentPerson>> => {
  const ids = new Set<string>()
  for (const c of comments) {
    ids.add(String(c.author_id))
    if (c.handled_by) ids.add(String(c.handled_by))
    if (c.resolution?.changed_by && mongoose.isValidObjectId(c.resolution.changed_by)) ids.add(c.resolution.changed_by)
    if (c.assignee_id) ids.add(String(c.assignee_id))
    for (const id of c.mentions ?? []) ids.add(String(id))
    for (const r of c.replies) {
      ids.add(String(r.author_id))
      for (const id of r.mentions ?? []) ids.add(String(id))
    }
  }
  const users = await User.find({ _id: { $in: [...ids] } }).select("name email").lean()
  return new Map(users.map((u) => [String(u._id), { _id: String(u._id), name: u.name ?? null, email: u.email ?? null }]))
}

/** Người sửa là `Change.by`: userId ⇒ tên; tác nhân hệ thống ("system"…) ⇒ `null`. */
const toResolutionDto = (r: CommentResolution | null, people: Map<string, CommentPerson>): CommentResolutionDto | null => {
  if (!r) return null
  const by = r.changed_by && mongoose.isValidObjectId(r.changed_by) ? toPerson(new mongoose.Types.ObjectId(r.changed_by), people) : null
  return {
    kind: r.kind,
    reason: r.reason ?? null,
    txn: r.txn ?? null,
    spine_version: r.spine_version ?? null,
    cr_id: r.cr_id ?? null,
    changed_by: by,
    changed_at: r.changed_at ? r.changed_at.toISOString() : null
  }
}

const toDto = (c: IComment, people: Map<string, CommentPerson>): CommentDto => ({
  comment_id: c.comment_id,
  version: { source: c.version.source, baseline_id: c.version.baseline_id ?? null, label: c.version.label },
  anchor: {
    section_id: c.anchor.section_id,
    block_index: c.anchor.block_index ?? null,
    label: c.anchor.label,
    excerpt: c.anchor.excerpt ?? null
  },
  author: toPerson(c.author_id, people) as CommentPerson,
  author_role: c.author_role,
  text: c.text,
  assignee: toPerson(c.assignee_id ?? null, people),
  mentions: (c.mentions ?? []).map((id) => toPerson(id, people) as CommentPerson),
  status: c.status,
  cr_id: c.cr_id ?? null,
  handled_by: toPerson(c.handled_by ?? null, people),
  handled_at: c.handled_at ? c.handled_at.toISOString() : null,
  resolution: toResolutionDto(c.resolution ?? null, people),
  step_ids: stepsOf(c.anchor.section_id),
  replies: c.replies.map((r) => ({
    author: toPerson(r.author_id, people) as CommentPerson,
    author_role: r.author_role,
    text: r.text,
    mentions: (r.mentions ?? []).map((id) => toPerson(id, people) as CommentPerson),
    at: r.at.toISOString()
  })),
  created_at: c.createdAt.toISOString()
})

export const toDtos = async (comments: readonly IComment[]): Promise<CommentDto[]> => {
  const people = await loadPeople(comments)
  return comments.map((c) => toDto(c, people))
}

/** Cũ trước — đọc như một luồng thảo luận. `open` (mặc định) ẩn comment đã xử lý / đã chuyển CR. */
export const listComments = async (projectId: string, status: "open" | "all", options: { viewer?: boolean } = {}): Promise<CommentDto[]> => {
  const filter = status === "open" ? { projectId, status: "open" as const } : { projectId }
  // FLF-466 (BF §2, §3.6): Viewer không thấy comment gắn bản nháp; luồng trên bản ổn định (kể cả trả lời của Analyst / Lead) hiện đủ
  const comments = await Comment.find(options.viewer ? { ...filter, "version.baseline_id": { $ne: null } } : filter).sort({ createdAt: 1 })
  return toDtos(comments)
}

export const requireComment = async (projectId: string, commentId: string): Promise<IComment> => {
  const comment = await Comment.findOne({ projectId, comment_id: commentId })
  if (!comment) throw notFound()
  return comment
}

// ─── ghi ────────────────────────────────────────────────────────

/** Báo in-app cho Analyst/Lead của org (BR-31: chỉ in-app), trừ chính người viết. Lỗi không làm hỏng luồng chính. */
const notifyHandlers = async (actor: CommentActor, comment: IComment): Promise<void> => {
  const handlers = await Membership.find({
    organizationId: actor.orgId,
    role: { $in: ["lead", "analyst"] },
    userId: { $ne: actor.userId }
  })
    .select("userId")
    .lean()
  await Promise.all(
    handlers.map(async (m) =>
      notify(String(m.userId), {
        type: "comment_posted",
        ...(await commentNotice(String(m.userId), "posted", {
          project: actor.projectName,
          commentId: comment.comment_id,
          label: comment.anchor.label,
          versionLabel: comment.version.label,
          text: comment.text.slice(0, 200)
        })),
        link: `/projects/${actor.projectId}/view?comment=${comment.comment_id}`,
        organizationId: actor.orgId,
        meta: {
          projectId: actor.projectId,
          projectName: actor.projectName,
          comment_id: comment.comment_id,
          anchor_label: comment.anchor.label,
          version_label: comment.version.label,
          preview: comment.text.slice(0, 200)
        }
      })
    )
  )
}

/**
 * Người tham gia comment phải thuộc org đang mở: người được tag là thành viên bất kỳ, người được giao phải là Lead/Analyst
 * (người kết luận được comment). Comment trên bản nháp (`draft`) chỉ tag được Lead/Analyst: Viewer không đọc được comment
 * bản nháp (FLF-466), tag họ là gửi nội dung qua thông báo. Sai ⇒ 400, không lưu gì.
 */
const assertParticipants = async (
  orgId: string,
  input: { assigneeId?: string | null; mentionIds?: readonly string[]; draft?: boolean }
): Promise<void> => {
  const mentionIds = input.mentionIds ?? []
  const ids = [...new Set([...mentionIds, ...(input.assigneeId ? [input.assigneeId] : [])])]
  if (ids.length === 0) return
  const members = await Membership.find({ organizationId: orgId, userId: { $in: ids } }).select("userId role").lean()
  const roleOf = new Map(members.map((m) => [String(m.userId), m.role as OrgRole]))
  if (mentionIds.some((id) => !roleOf.has(id))) {
    throw new ApiError(400, "Người được nhắc tới không thuộc tổ chức này.", "COMMENT_MENTION_INVALID")
  }
  if (input.draft && mentionIds.some((id) => roleOf.get(id) === "viewer")) {
    throw new ApiError(400, "Comment trên bản nháp chỉ nhắc tới được Lead hoặc Analyst.", "COMMENT_MENTION_INVALID")
  }
  if (input.assigneeId) {
    const role = roleOf.get(input.assigneeId)
    if (role !== "lead" && role !== "analyst") throw new ApiError(400, "Chỉ giao comment được cho Lead hoặc Analyst của tổ chức.", "COMMENT_ASSIGNEE_INVALID")
  }
}

const assignForbidden = (): ApiError => new ApiError(403, "Chỉ Lead giao comment được.", "COMMENT_ASSIGN_FORBIDDEN")

/**
 * Comment đã giao ⇒ chỉ người được giao hoặc Lead kết luận / chuyển CR được (FE ẩn nút với người khác). Chưa giao ⇒ mọi
 * Lead/Analyst (role kiểm ở route).
 */
export const assertCanHandle = (actor: { userId: string; role: OrgRole }, comment: IComment): void => {
  if (comment.assignee_id && String(comment.assignee_id) !== actor.userId && actor.role !== "lead") throw notAssignee()
}

const notAssignee = (): ApiError =>
  new ApiError(403, "Comment này đã giao cho người khác: chỉ người được giao hoặc Lead kết luận được.", "COMMENT_NOT_ASSIGNEE")

/**
 * Điều kiện người xử lý đặt thẳng vào lệnh ghi có điều kiện: kiểm `assertCanHandle` trên bản đọc trước chưa đủ khi Lead
 * vừa giao lại cho người khác giữa lúc đọc và lúc ghi. Lead không bị giới hạn.
 */
const handlerFilter = (actor: { userId: string; role: OrgRole }): Record<string, unknown> =>
  actor.role === "lead" ? {} : { $or: [{ assignee_id: null }, { assignee_id: new mongoose.Types.ObjectId(actor.userId) }] }

/** Lệnh ghi có điều kiện không khớp: đã đóng ⇒ 409; còn mở mà vừa giao cho người khác ⇒ 403. */
const lostRace = (actor: { userId: string; role: OrgRole }, comment: IComment): ApiError => {
  if (comment.status !== "open") return notOpen(comment)
  return notAssignee()
}

/** Báo một nhóm người về comment (BR-31: chỉ in-app), mỗi người theo ngôn ngữ của họ. Lỗi một người không chặn người khác. */
const notifyPeople = async (
  actor: CommentActor,
  comment: IComment,
  userIds: readonly string[],
  type: "comment_assigned" | "comment_mentioned",
  text: string
): Promise<void> => {
  const kind = type === "comment_assigned" ? "assigned" : "mentioned"
  await Promise.all(
    [...new Set(userIds)].map(async (userId) =>
      notify(userId, {
        type,
        ...(await commentNotice(userId, kind, { project: actor.projectName, commentId: comment.comment_id, label: comment.anchor.label, text: text.slice(0, 200) })),
        link: `/projects/${actor.projectId}/view?comment=${comment.comment_id}`,
        organizationId: actor.orgId,
        meta: {
          projectId: actor.projectId,
          projectName: actor.projectName,
          comment_id: comment.comment_id,
          anchor_label: comment.anchor.label,
          preview: text.slice(0, 200)
        }
      })
    )
  )
}

/**
 * Viết comment. Lead giao được ngay cho một Lead/Analyst; mọi vai trò tag `@` được thành viên org. Thông báo chỉ tới người
 * được giao (`comment_assigned`) và người được tag (`comment_mentioned`), trừ chính người viết. Không giao ai, không tag ai ⇒
 * giữ cách cũ: báo mọi Lead/Analyst (comment của Viewer vẫn đến tay BA).
 */
export const createComment = async (actor: CommentActor, input: CreateCommentDTO): Promise<CommentDto> => {
  const assigneeId = input.assignee_id ?? null
  if (assigneeId && actor.role !== "lead") throw assignForbidden()
  // BR-27: Viewer chỉ comment trên bản đã phát hành — chặn trước khi tốn công dựng tài liệu.
  if (actor.role === "viewer" && input.version.source !== "baseline") {
    throw new ApiError(403, "Viewer chỉ comment được trên phiên bản đã phát hành.", "COMMENT_VERSION_FORBIDDEN")
  }
  await assertParticipants(actor.orgId, { assigneeId, mentionIds: input.mention_ids, draft: input.version.source !== "baseline" })
  const version = await resolveVersion(actor.projectId, input.version)
  // Project chưa có Spine ⇒ không có nội dung nào để ghim (cùng thông báo với chỗ ghim không tồn tại).
  const doc = await getDocument(actor.projectId, actor.projectName, {
    source: version.source,
    ...(version.baseline_id ? { baseline_id: version.baseline_id } : {})
  }).catch((err: unknown) => {
    if (err instanceof NoWorkingDraftError) return null
    throw err
  })
  const anchor = doc ? resolveAnchor(doc, input.anchor.section_id, input.anchor.block_index) : null
  if (!anchor) throw new ApiError(422, "Nội dung được ghim không tồn tại trong phiên bản này.", "COMMENT_ANCHOR_NOT_FOUND")

  const counter = await CommentCounter.findOneAndUpdate(
    { projectId: actor.projectId },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" }
  )
  const comment = await Comment.create({
    projectId: actor.projectId,
    organizationId: actor.orgId,
    comment_id: formatCommentId(counter.seq),
    version,
    anchor,
    author_id: actor.userId,
    author_role: actor.role,
    text: input.text,
    assignee_id: assigneeId,
    mentions: input.mention_ids,
    status: "open"
  })
  const assigned = assigneeId && assigneeId !== actor.userId ? [assigneeId] : []
  // Người được giao đã nhận "được giao" ⇒ không báo thêm "được nhắc tới"
  const mentioned = input.mention_ids.filter((id) => id !== actor.userId && id !== assigneeId)
  if (assigned.length === 0 && mentioned.length === 0) {
    // Không còn ai để báo (không giao, không tag, hay chỉ tự tag / tự giao cho mình) ⇒ như cũ: mọi Lead/Analyst
    await notifyHandlers(actor, comment)
  } else {
    await notifyPeople(actor, comment, assigned, "comment_assigned", comment.text)
    await notifyPeople(actor, comment, mentioned, "comment_mentioned", comment.text)
  }
  const [dto] = await toDtos([comment])
  return dto
}

/** Người đang theo một comment: tác giả, người được giao, ai đã trả lời — trừ chính người vừa thao tác. */
const commentFollowers = (comment: IComment, actorId: string): string[] =>
  [
    ...new Set([String(comment.author_id), ...(comment.assignee_id ? [String(comment.assignee_id)] : []), ...comment.replies.map((r) => String(r.author_id))])
  ].filter((id) => id !== actorId)

/** Trả lời: báo người đang theo comment (`comment_replied`) + người được tag mà chưa theo (`comment_mentioned`). */
export const replyComment = async (actor: CommentActor, commentId: string, text: string, mentionIds: readonly string[] = []): Promise<CommentDto> => {
  const comment = await requireComment(actor.projectId, commentId)
  // FLF-466 (BF §2): Viewer chỉ xem/trả lời comment trên bản ổn định, không trả lời hay đọc được comment gắn bản nháp
  if (actor.role === "viewer" && comment.version.baseline_id === null) {
    throw new ApiError(404, `Không tìm thấy comment ${commentId}.`, "COMMENT_NOT_FOUND")
  }
  // Lấy người theo dõi TRƯỚC khi thêm trả lời mới — người vừa trả lời không tự báo cho mình
  await assertParticipants(actor.orgId, { mentionIds, draft: comment.version.baseline_id === null })
  const followers = commentFollowers(comment, actor.userId)
  comment.replies.push({
    author_id: new mongoose.Types.ObjectId(actor.userId),
    author_role: actor.role,
    text,
    mentions: mentionIds.map((id) => new mongoose.Types.ObjectId(id)),
    at: new Date()
  })
  await comment.save()
  await notifyPeople(
    actor,
    comment,
    mentionIds.filter((id) => id !== actor.userId && !followers.includes(id)),
    "comment_mentioned",
    text
  )
  await Promise.all(
    followers.map(async (userId) =>
      notify(userId, {
        type: "comment_replied",
        ...(await commentNotice(userId, "replied", { project: actor.projectName, commentId: comment.comment_id, label: comment.anchor.label, text: text.slice(0, 200) })),
        link: `/projects/${actor.projectId}/view?comment=${comment.comment_id}`,
        organizationId: actor.orgId,
        meta: {
          projectId: actor.projectId,
          projectName: actor.projectName,
          comment_id: comment.comment_id,
          anchor_label: comment.anchor.label,
          preview: text.slice(0, 200)
        }
      })
    )
  )
  const [dto] = await toDtos([comment])
  return dto
}

const notOpen = (comment: IComment): ApiError =>
  new ApiError(
    409,
    comment.status === "converted" ? `Comment đã được chuyển thành ${comment.cr_id}.` : "Comment đã được xử lý.",
    "COMMENT_NOT_OPEN"
  )

/**
 * Mở lại step sở hữu section được ghim (UC-41, UC-47): đánh dấu một comment đã xử lý trên nội dung đã accepted
 * nghĩa là nội dung đó phải chạy lại vòng gate. Không đổi nội dung — giữ BR-05.
 *
 * Section không có step sở hữu, hoặc step chưa accepted ⇒ không ghi gì. Lệch `base_version` vì có lô
 * khác chen vào ⇒ đọc lại và thử một lần nữa; vẫn lệch thì ném 409 (comment đã resolved, client tải lại).
 */
const reopenOwnerSteps = async (projectId: string, sectionId: string, userId: string): Promise<void> => {
  for (let attempt = 0; attempt < 2; attempt++) {
    const record = await spineRepository.get(projectId)
    if (!record) return
    const owners = stepsOf(sectionId, record)
    const ops: Op[] = owners
      .filter((stepId) => record.steps.find((s) => s.id === stepId)?.status === "accepted")
      .map((stepId) => ({ op: "set" as const, path: `steps[id=${stepId}].status`, value: "revision_requested" }))
    if (ops.length === 0) return

    try {
      await applyTransaction(projectId, {
        base_version: record.spine_version,
        ops,
        by: userId,
        step_id: null,
        reason: "Mở lại bước theo comment đã xử lý"
      })
      return
    } catch (err) {
      const conflict = err instanceof ApiError && err.code === spineRepository.SPINE_VERSION_CONFLICT
      if (!conflict || attempt === 1) throw err
    }
  }
}

/** Đầu vào kết luận: `txn` chỉ có nghĩa với `fixed` (lượt thay đổi đã sửa theo comment). */
export interface ResolveInput {
  kind: CommentResolution["kind"]
  reason: string | null
  txn?: string | null
}

/**
 * Lượt thay đổi gắn được vào comment `fixed`: thuộc project và ghi **sau** lúc viết comment (sửa trước khi có góp ý thì
 * không thể là lượt sửa theo góp ý). Trả op cuối của lượt đó để lấy người sửa + giờ sửa.
 */
const fixChangeOf = async (projectId: string, comment: IComment, txn: string): Promise<Change> => {
  // Chỉ op đổi nội dung: lượt chỉ mở lại bước / tính lại cờ / vẽ lại sơ đồ không phải lượt "sửa"
  const ops = (await spineRepository.listChangesOfTxn(projectId, txn)).filter((op) => isContentChange(op.path))
  const last = ops[ops.length - 1]
  if (!last || new Date(last.at).getTime() < comment.createdAt.getTime()) {
    throw new ApiError(400, "Lượt thay đổi này không đổi nội dung của dự án hoặc có trước khi viết comment.", "COMMENT_FIX_CHANGE_INVALID")
  }
  return last
}

/**
 * Kết luận một comment theo `business-flow.md §3.5`: **đã sửa** hoặc **giữ nguyên kèm lý do**. Hai nhánh, không phải
 * một cú tick — Lead duyệt lại phải đọc được vì sao comment được đóng.
 *
 * "Đã sửa" bắt buộc gắn một lượt thay đổi thật (`txn`): lượt sửa qua chat từ chính comment tự gắn (nơi gọi truyền thêm
 * `spine_version`, `cr_id`), bấm tay thì người dùng chọn một lượt trong `listFixCandidates`. Không có lượt nào ⇒ chỉ còn
 * "Giữ nguyên". Nhờ vậy Lead truy được hai chiều: từ comment thấy ai sửa, lúc nào, sửa gì; từ thay đổi thấy nguồn là comment.
 *
 * Chỉ "đã sửa" mới mở lại step sở hữu (§3.5: "giữ nguyên" không đổi gì). Lượt sửa qua chat từ chính comment đó đã đổi
 * nội dung rồi ⇒ nơi gọi truyền `reopenSteps: false`. Mở lại step là ghi Spine ⇒ chờ Lead duyệt thì khoá (§2, C-7).
 * Role kiểm ở route; báo tác giả comment.
 */
export const resolveComment = async (
  actor: CommentActor,
  commentId: string,
  input: ResolveInput,
  options: { reopenSteps?: boolean; spine_version?: number | null; cr_id?: string | null } = {}
): Promise<CommentDto> => {
  const resolution: CommentResolution = {
    kind: input.kind,
    reason: input.kind === "kept" ? input.reason : null,
    txn: null,
    spine_version: null,
    cr_id: null,
    changed_by: null,
    changed_at: null
  }
  const comment = await requireComment(actor.projectId, commentId)
  if (comment.status !== "open") throw notOpen(comment)
  assertCanHandle(actor, comment)
  if (input.kind === "fixed") {
    if (!input.txn) throw new ApiError(400, "Đánh dấu đã sửa thì phải chọn lượt thay đổi đã sửa theo comment này.", "COMMENT_FIX_CHANGE_REQUIRED")
    const change = await fixChangeOf(actor.projectId, comment, input.txn)
    Object.assign(resolution, {
      txn: input.txn,
      spine_version: options.spine_version ?? null,
      cr_id: options.cr_id ?? null,
      changed_by: change.by,
      changed_at: new Date(change.at)
    })
  }
  const reopen = resolution.kind === "fixed" && options.reopenSteps !== false
  if (reopen) await assertProjectUnlocked(actor.projectId)
  const updated = await Comment.findOneAndUpdate(
    { projectId: actor.projectId, comment_id: commentId, status: "open", ...handlerFilter(actor) },
    { $set: { status: "resolved", handled_by: actor.userId, handled_at: new Date(), resolution } },
    { returnDocument: "after" }
  )
  if (!updated) throw lostRace(actor, await requireComment(actor.projectId, commentId))
  if (reopen) await reopenOwnerSteps(actor.projectId, updated.anchor.section_id, actor.userId)
  if (String(updated.author_id) !== actor.userId) {
    await notify(String(updated.author_id), {
      type: "comment_resolved",
      ...(await commentNotice(String(updated.author_id), "resolved", { project: actor.projectName, commentId: updated.comment_id, label: updated.anchor.label })),
      link: `/projects/${actor.projectId}/view?comment=${updated.comment_id}`,
      organizationId: actor.orgId,
      meta: {
        projectId: actor.projectId,
        projectName: actor.projectName,
        comment_id: updated.comment_id,
        anchor_label: updated.anchor.label
      }
    })
  }
  const [dto] = await toDtos([updated])
  return dto
}

// ─── chuyển thành change request (UC-49 → UC-41) ────────────────

/**
 * Gọi TRƯỚC khi tạo CR: comment phải còn mở — comment đã xử lý / đã chuyển không chuyển lại được. Comment đã giao ⇒ chỉ
 * người được giao hoặc Lead chuyển được.
 */
export const assertConvertible = async (projectId: string, commentId: string, actor: { userId: string; role: OrgRole }): Promise<IComment> => {
  await assertNoMigrationRunning(projectId)
  const comment = await requireComment(projectId, commentId)
  if (comment.status !== "open") throw notOpen(comment)
  assertCanHandle(actor, comment)
  return comment
}

/** Lead giao / đổi / bỏ giao (`null`) một comment còn mở; người mới được báo (trừ khi Lead tự giao cho mình). */
export const assignComment = async (actor: CommentActor, commentId: string, assigneeId: string | null): Promise<CommentDto> => {
  if (actor.role !== "lead") throw assignForbidden()
  const current = await requireComment(actor.projectId, commentId)
  if (current.status !== "open") throw notOpen(current)
  await assertParticipants(actor.orgId, { assigneeId })
  const updated = await Comment.findOneAndUpdate(
    { projectId: actor.projectId, comment_id: commentId, status: "open" },
    { $set: { assignee_id: assigneeId } },
    { returnDocument: "after" }
  )
  if (!updated) throw notOpen(await requireComment(actor.projectId, commentId))
  const previous = current.assignee_id ? String(current.assignee_id) : null
  if (assigneeId && assigneeId !== previous && assigneeId !== actor.userId) {
    await notifyPeople(actor, updated, [assigneeId], "comment_assigned", updated.text)
  }
  const [dto] = await toDtos([updated])
  return dto
}

/**
 * Gọi SAU khi CR đã tạo: comment thành `converted` kèm mã CR và báo tác giả comment. Hai người cùng chuyển một
 * comment ⇒ chỉ lượt đầu đổi được status; lượt sau trả `false` (CR của lượt sau vẫn còn, không xoá).
 */
export const markConverted = async (
  projectId: string,
  commentId: string,
  crId: string,
  actor: { userId: string; role: OrgRole },
  orgId: string
): Promise<boolean> => {
  const userId = actor.userId
  // Cùng điều kiện người xử lý như lúc kiểm (Lead vừa giao lại cho người khác ⇒ không đổi status, CR vẫn còn)
  const updated = await Comment.findOneAndUpdate(
    { projectId, comment_id: commentId, status: "open", ...handlerFilter(actor) },
    { $set: { status: "converted", cr_id: crId, handled_by: userId, handled_at: new Date() } },
    { returnDocument: "after" }
  )
  if (!updated) return false
  if (String(updated.author_id) !== userId) {
    await notify(String(updated.author_id), {
      type: "comment_converted",
      ...(await commentNotice(String(updated.author_id), "converted", { project: "", commentId: updated.comment_id, label: updated.anchor.label, crId })),
      link: `/projects/${projectId}/view?comment=${updated.comment_id}`,
      organizationId: orgId,
      meta: { projectId, comment_id: updated.comment_id, anchor_label: updated.anchor.label, cr_id: crId }
    })
  }
  return true
}

// ─── truy nguồn: comment ⇄ lượt thay đổi ───────────────────────

/** Một lượt thay đổi để chọn khi bấm "Đã sửa" tay: ai sửa, lúc nào, bao nhiêu thay đổi, vài op đầu để FE viết thành câu. */
export interface FixCandidateDto {
  txn: string
  /** Người sửa; tác nhân hệ thống ⇒ `null`. */
  by: CommentPerson | null
  at: string
  /** Số op nội dung người dùng thấy được trong lượt. */
  count: number
  /** Tối đa `FIX_CANDIDATE_SAMPLE` op đầu của lượt (seq tăng dần). */
  changes: Change[]
}

const FIX_CANDIDATE_MAX = 20
const FIX_CANDIDATE_SAMPLE = 3
/** Trần op đọc một lần: đủ cho ~20 lượt gần nhất kể cả lượt lớn, không quét cả lịch sử dự án. */
const FIX_CANDIDATE_SCAN = 1000

const rootOf = (path: string): string => path.split(/[.[]/, 1)[0]

/** Op đổi nội dung: bỏ tiến độ, giả định và phần hệ thống tự ghi (bước, cờ, mục, sơ đồ…) — mở lại bước không phải "sửa". */
const isContentChange = (path: string): boolean => isUserVisiblePath(path) && !SYSTEM_MANAGED_ROOTS.has(rootOf(path))

/**
 * Các lượt thay đổi ghi sau lúc viết comment, mới trước, tối đa `FIX_CANDIDATE_MAX` lượt — chỉ lượt có đổi nội dung.
 * Rỗng ⇒ comment này chưa có gì để gắn "Đã sửa"; FE chỉ còn "Giữ nguyên" hoặc sửa qua chat.
 */
export const listFixCandidates = async (projectId: string, commentId: string): Promise<FixCandidateDto[]> => {
  const comment = await requireComment(projectId, commentId)
  const ops = await spineRepository.listChangesSince(projectId, comment.createdAt, FIX_CANDIDATE_SCAN)
  const groups = new Map<string, Change[]>()
  for (const op of ops) {
    if (!isContentChange(op.path)) continue
    const group = groups.get(op.txn)
    if (group) group.push(op)
    else if (groups.size < FIX_CANDIDATE_MAX) groups.set(op.txn, [op])
  }
  const byIds = [...groups.values()].map((g) => g[0].by).filter((id) => mongoose.isValidObjectId(id))
  const users = byIds.length ? await User.find({ _id: { $in: byIds } }).select("name email").lean() : []
  const people = new Map(users.map((u) => [String(u._id), { _id: String(u._id), name: u.name ?? null, email: u.email ?? null }]))
  return [...groups.entries()].map(([txn, group]) => {
    // `ops` đọc mới trước ⇒ đảo lại cho đúng thứ tự trong lượt
    const ordered = [...group].reverse()
    return {
      txn,
      by: people.get(group[0].by) ?? null,
      at: group[0].at,
      count: group.length,
      changes: ordered.slice(0, FIX_CANDIDATE_SAMPLE)
    }
  })
}

/** Comment là nguồn của một thay đổi: Lead thấy "Nguồn: CM-012 của <tên>: <trích>". */
export interface SourceCommentDto {
  comment_id: string
  author: CommentPerson
  excerpt: string
}

const SOURCE_EXCERPT_MAX = 120

const toSourceDtos = async (comments: readonly IComment[]): Promise<Map<IComment, SourceCommentDto>> => {
  const ids = [...new Set(comments.map((c) => String(c.author_id)))]
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select("name email").lean() : []
  const people = new Map(users.map((u) => [String(u._id), { _id: String(u._id), name: u.name ?? null, email: u.email ?? null }]))
  return new Map(
    comments.map((c) => [c, { comment_id: c.comment_id, author: toPerson(c.author_id, people) as CommentPerson, excerpt: c.text.slice(0, SOURCE_EXCERPT_MAX) }])
  )
}

/** Chiều ngược theo lượt thay đổi: `txn` ⇒ comment đã được lượt đó sửa (`resolution.txn`). Liên kết chỉ lưu trên comment. */
export const sourceCommentsByTxn = async (projectId: string, txns: readonly string[]): Promise<Map<string, SourceCommentDto>> => {
  if (txns.length === 0) return new Map()
  // Một lượt có thể được gắn cho nhiều comment ⇒ nguồn là comment viết trước nhất (ổn định giữa các lần đọc)
  const comments = await Comment.find({ projectId, "resolution.txn": { $in: [...new Set(txns)] } }).sort({ createdAt: 1 })
  const dtos = await toSourceDtos(comments)
  const out = new Map<string, SourceCommentDto>()
  for (const c of comments) {
    const txn = c.resolution?.txn
    if (txn && !out.has(txn)) out.set(txn, dtos.get(c) as SourceCommentDto)
  }
  return out
}

/**
 * Chiều ngược theo change request (gói duyệt của Lead): CR ghi lượt sửa một comment (`resolution.cr_id`), hoặc CR được
 * chuyển từ comment (`cr_id`, status `converted`).
 */
export const sourceCommentsByCr = async (projectId: string, crIds: readonly string[]): Promise<Map<string, SourceCommentDto>> => {
  if (crIds.length === 0) return new Map()
  const ids = [...new Set(crIds)]
  const comments = await Comment.find({ projectId, $or: [{ "resolution.cr_id": { $in: ids } }, { cr_id: { $in: ids } }] })
  const dtos = await toSourceDtos(comments)
  const out = new Map<string, SourceCommentDto>()
  for (const c of comments) {
    const crId = c.resolution?.cr_id ?? c.cr_id
    if (crId && !out.has(crId)) out.set(crId, dtos.get(c) as SourceCommentDto)
  }
  return out
}
