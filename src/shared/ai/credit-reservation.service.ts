import mongoose, { ClientSession } from "mongoose"
import { CreditWallet } from "../../modules/credits/credit-wallet.model.js"
import { Project } from "../../modules/project/project.model.js"
import { Membership } from "../../modules/organization/membership.model.js"
import { CreditTransaction } from "../../modules/credits/credit-transaction.model.js"
import { planConfig } from "../../modules/billing/plan.config.js"
import { notify, notifyAdmins } from "../../modules/notification/notification.service.js"
import { User } from "../../modules/user/user.model.js"
import { env } from "../../config/env.js"
import { ActionType, AiActionError } from "./ai-action.types.js"

const DEFAULT_ACTION_COSTS: Record<string, number> = {
  // Giá theo lượt gọi model (Phases §4.2), T03
  [ActionType.ELICIT]: 1,
  [ActionType.DRAFT]: 4,
  [ActionType.REVIEW]: 2,
  [ActionType.REGENERATE]: 4,
  [ActionType.REVISION]: 3,
  [ActionType.RENDER_FIX]: 1,
  [ActionType.DISCOVERY_STEP]: 2,
  [ActionType.CONSISTENCY_PASS]: 3,
  [ActionType.REVIEW_CONFLICTS]: 2,
  [ActionType.GLOSSARY_SCAN]: 2,
  [ActionType.RECONCILE]: 4,
  [ActionType.CHANGE_INSTRUCTION]: 3,
  // Ngoài pipeline
  [ActionType.CHAT]: 2,
  [ActionType.SUMMARIZE_DOCUMENT]: 2, // Task 2b: tính phí như EXTRACT, 1 lần/document
  [ActionType.TRANSLATE]: 1, // FLF-221: một câu giả định, output ngắn
  [ActionType.TRANSLATE_DOCUMENT]: 2, // FLF-265: một lô ~40 đơn vị / ~6k ký tự
  // Mode 1 (FLF-171). Trích field tính theo LÔ section (gộp section nhỏ ~6k token in) để import một SRS
  // đầy đủ ≤ 100 credit gói free — đo ở spike P0 (claude_plan/reports/mode1-p0-report.md §4.8).
  [ActionType.IMPORT_EXTRACT_FIELDS]: 2,
  // Một ảnh / lượt (Gemini vision) — đo ở docs/measurements.md (mode 1 v3 phase 5)
  [ActionType.IMPORT_EXTRACT_DIAGRAM]: 2,
  // 1.11 theo lô (~12k token in / lô) + một lượt kiểm chéo trên Spine gọn
  [ActionType.IMPORT_SEMANTIC_CHECK]: 3,
  [ActionType.IMPORT_CROSS_CHECK]: 3,
  // FLF-453: vòng rà soát phần có sẵn chế độ 3/4 (business-flow §3.1.2) — theo lô như 1.11, scope nhỏ hơn (chỉ mục cần rà)
  [ActionType.IMPORT_REVIEW_EXISTING]: 3,
  [ActionType.CR_CLARIFY]: 1,
  [ActionType.CR_PROPOSE]: 3,
  [ActionType.CR_CONSISTENCY]: 2,
  // Một ảnh / lượt, output ngắn (chép chữ + mô tả) — rẻ hơn ảnh diagram của I-4
  [ActionType.CR_MATERIAL_IMAGE]: 1,
  // FLF-492: một lượt cho tối đa 20 dòng Record of Changes, output ngắn (một câu mỗi dòng)
  [ActionType.CR_RECORD_SUMMARY]: 1,
  // FLF-333 (business-flow nguyên tắc 9, UC-79): hỏi tri thức về SRS / 29148 KHÔNG tốn credit — chống lạm dụng bằng
  // giới hạn số câu mỗi ngày (`KNOWLEDGE_DAILY_LIMIT`), không chuyển sang trừ credit. Vẫn ghi `AiActionLog` cho admin.
  [ActionType.KNOWLEDGE_ANSWER]: 0,
  // FLF-338: đọc cả tài liệu thô một lượt + gán nhãn so với SRS
  [ActionType.EXTRACT_REQUIREMENTS]: 3,
  // FLF-395: một lượt ngắn cho cả danh sách heading chờ duyệt
  [ActionType.SKELETON_GENERIC_NAMES]: 1,
  // D8: một lượt mỗi mục BA chọn "chuyển vào mục có cấu trúc" / "AI giải quyết" khi đổi mẫu (đã báo credit trước ở `credit_estimate`)
  [ActionType.TEMPLATE_MIGRATION_RESOLVE]: 3,
  // Trợ lý Google Docs: giá cố định theo TIN NHẮN (không theo số bước gọi tool); Áp dụng / Bỏ qua đề xuất không tốn credit
  [ActionType.GOOGLE_DOCS_AGENT]: 2
}

/** Một lần giữ credit. Truyền nguyên object này cho deduct/release. */
export interface CreditReservation {
  reservationId: string
  /** Người thực hiện lượt gọi — ghi vào ledger để UC-79 biết ai tiêu. */
  userId: string
  /**
   * Ví bị trừ. Là org SỞ HỮU PROJECT (business-flow.md §2: "Gọi AI trừ vào ví của org sở hữu project"),
   * suy ra từ projectId; lượt gọi không gắn project ⇒ org đang chọn. Không còn ví cá nhân (FLF-310).
   */
  organizationId: string
  actionType: string
  cost: number
  projectId?: string
  /** UC-60: step pipeline của lượt gọi — ghi lên mọi dòng sổ của reservation này. */
  stepId?: string
  expiresAt: Date
}

/** UC-60: token của lượt gọi đã trả lời, ghi lên dòng `deduct`. */
export interface CreditUsageTokens {
  tokensIn: number
  tokensOut: number
}

export interface ExpireStaleReservationsResult {
  expiredCount: number
  releasedCredits: number
}

const sessionOptions = (session?: ClientSession) => (session ? { session } : {})

const toObjectIdOrNull = (id?: string) => (id ? new mongoose.Types.ObjectId(id) : null)

/** Khoá ví: mỗi org đúng một ví — credit chỉ nằm ở ví tổ chức (FLF-310 bỏ ví cá nhân). */
const walletKey = (organizationId: string) => ({ organizationId })

/**
 * Ví nào bị trừ cho lượt gọi này. Lấy theo ORG SỞ HỮU PROJECT chứ không theo người gọi — đúng
 * business-flow.md §2, và nhờ vậy không phải đổi chữ ký executeAiAction ở 10 chỗ gọi.
 */
export const resolveWalletOrg = async (projectId?: string, session?: ClientSession): Promise<string | null> => {
  if (!projectId || !mongoose.isValidObjectId(projectId)) return null
  const project = await Project.findById(projectId, { organizationId: 1 }, sessionOptions(session)).lean()
  return project?.organizationId ? String(project.organizationId) : null
}

/**
 * Ví của lượt gọi (FLF-310): có project ⇒ org sở hữu project; không có project ⇒ org đang chọn (`req.user.orgId`), chỉ
 * khi người gọi còn là thành viên — token có thể còn mang org họ vừa bị xoá khỏi. Không xác định được org ⇒ 409, không
 * còn lùi về ví cá nhân.
 */
export const walletOrgFor = async (
  userId: string,
  projectId: string | undefined,
  activeOrgId: string | null | undefined,
  session?: ClientSession
): Promise<string> => {
  if (projectId) {
    const orgId = await resolveWalletOrg(projectId, session)
    if (orgId) return orgId
    throw new AiActionError(409, "Dự án chưa thuộc tổ chức nào nên không có ví credit để trừ.", "NO_WALLET_ORG", { projectId })
  }
  if (activeOrgId && mongoose.isValidObjectId(activeOrgId)) {
    const member = await Membership.exists({ organizationId: activeOrgId, userId }).session(session ?? null)
    if (member) return activeOrgId
  }
  throw new AiActionError(409, "Chưa chọn tổ chức để làm việc", "NO_ACTIVE_ORG")
}

/**
 * Báo admin có người dùng mới — hiện tên/email thay cho `userId` (FLF-247); `userId` vẫn ở `meta` để mở trang quản trị.
 * Side effect: lỗi chỉ ghi log, không được chặn việc tạo ví.
 */
const notifyAdminsNewUser = async (userId: string): Promise<void> => {
  try {
    const user = (await User.findById(userId, { name: 1, email: 1 }).lean()) as { name?: string; email?: string } | null
    const name = user?.name?.trim()
    const who = name && user?.email ? `${name} (${user.email})` : (name ?? user?.email ?? null)
    await notifyAdmins({
      type: "admin_new_user",
      title: "Người dùng mới",
      body: who ? `${who} vừa bắt đầu sử dụng FlintFlow.` : "Một người dùng mới vừa bắt đầu sử dụng FlintFlow.",
      meta: { userId }
    })
  } catch (error) {
    console.warn("[CreditReservation] Không gửi được thông báo người dùng mới cho admin:", error)
  }
}

const ledgerInconsistent = (message: string, details: Record<string, unknown>) =>
  new AiActionError(500, message, "CREDIT_LEDGER_INCONSISTENT", details)

export const TOKEN_CREDIT_WEIGHTS = {
  inputPer1k: 0.25,
  outputPer1k: 1.0
} as const

/**
 * Quyết toán credit thực tế từ token của lượt gọi (BR-01):
 * - Action miễn phí (`reservedCost <= 0`) ⇒ `0`.
 * - Không có số đo token ⇒ giữ nguyên `reservedCost`.
 * - Có token ⇒ `min(reservedCost, max(1, ceil(in/1000 * 0.25 + out/1000 * 1.0)))`.
 */
export const calculateActualCreditCost = (reservedCost: number, tokens?: CreditUsageTokens): number => {
  if (!Number.isFinite(reservedCost) || reservedCost <= 0) return 0
  if (tokens === undefined) return reservedCost
  const tokensIn = Number.isFinite(tokens.tokensIn) ? Math.max(0, tokens.tokensIn) : 0
  const tokensOut = Number.isFinite(tokens.tokensOut) ? Math.max(0, tokens.tokensOut) : 0
  const weighted =
    (tokensIn / 1000) * TOKEN_CREDIT_WEIGHTS.inputPer1k +
    (tokensOut / 1000) * TOKEN_CREDIT_WEIGHTS.outputPer1k
  return Math.min(reservedCost, Math.max(1, Math.ceil(weighted)))
}

export const getActionCost = async (actionType: string): Promise<number> => DEFAULT_ACTION_COSTS[actionType] ?? 2

export const getOrCreateWallet = async (userId: string, session: ClientSession | undefined, organizationId: string) => {
  const options = sessionOptions(session)
  const filter = walletKey(organizationId)
  const wallet = await CreditWallet.findOne(filter, null, options)
  if (wallet) return wallet

  const initialCredits = planConfig.free.initialCredits
  try {
    const created = await CreditWallet.create(
      [
        {
          userId: new mongoose.Types.ObjectId(userId),
          organizationId: new mongoose.Types.ObjectId(organizationId),
          balance: initialCredits,
          reserved: 0
        }
      ],
      options
    )

    // Ví được tạo lần đầu = tài khoản bắt đầu dùng dịch vụ.
    // Không await: notification không được chặn request.
    void notify(userId, {
      type: "welcome",
      title: "Chào mừng bạn đến với FlintFlow",
      body: `Tài khoản của bạn đã sẵn sàng với ${initialCredits} credit miễn phí.`,
      link: "/home/billing"
    })
    void notifyAdminsNewUser(userId)

    return created[0]
  } catch (error: any) {
    // Hai request song song cùng tạo ví: unique index (organizationId, partial) chặn bản thứ hai
    if (error?.code === 11000) {
      const existing = await CreditWallet.findOne(filter, null, options)
      if (existing) return existing
    }
    throw error
  }
}

/** `activeOrgId`: org đang chọn của người gọi — ví dùng khi lượt gọi không gắn project (FLF-310). */
export const reserveCredit = async (
  userId: string,
  actionType: string,
  projectId?: string,
  session?: ClientSession,
  activeOrgId?: string | null,
  stepId?: string
): Promise<CreditReservation> => {
  const cost = await getActionCost(actionType)
  const options = sessionOptions(session)
  const organizationId = await walletOrgFor(userId, projectId, activeOrgId, session)
  // FLF-333: lượt 0 credit (hỏi tri thức) không đụng ví, không ghi sổ giữ / trừ — deduct / release là no-op
  if (cost === 0) {
    return { reservationId: new mongoose.Types.ObjectId().toString(), userId, organizationId, actionType, cost: 0, projectId, stepId, expiresAt: new Date(Date.now() + env.CREDIT_RESERVE_TTL_MS) }
  }
  const filter = walletKey(organizationId)
  await getOrCreateWallet(userId, session, organizationId)

  // Kiểm tra khả dụng và giữ credit trong MỘT lệnh atomic — tránh hai request
  // song song cùng đọc thấy đủ credit rồi cùng reserve.
  const wallet = await CreditWallet.findOneAndUpdate(
    {
      ...filter,
      $expr: { $gte: [{ $subtract: ["$balance", "$reserved"] }, cost] }
    },
    { $inc: { reserved: cost } },
    { ...options, returnDocument: "after" }
  )

  if (!wallet) {
    const current = await CreditWallet.findOne(filter, null, options)
    const balance = current?.balance ?? 0
    const reserved = current?.reserved ?? 0
    const available = balance - reserved
    throw new AiActionError(
      402,
      `Không đủ credit. Yêu cầu: ${cost} credit, Khả dụng: ${available} credit.`,
      "INSUFFICIENT_CREDIT",
      { cost, available, balance, reserved }
    )
  }

  const expiresAt = new Date(Date.now() + env.CREDIT_RESERVE_TTL_MS)

  const [reservation] = await CreditTransaction.create(
    [
      {
        userId: new mongoose.Types.ObjectId(userId),
        organizationId: new mongoose.Types.ObjectId(organizationId),
        projectId: toObjectIdOrNull(projectId),
        actionType,
        amount: cost,
        type: "reserve",
        state: "reserved",
        expires_at: expiresAt,
        balanceAfter: wallet.balance - wallet.reserved,
        stepId: stepId ?? null
      }
    ],
    options
  )

  return {
    reservationId: reservation._id.toString(),
    userId,
    organizationId,
    actionType,
    cost,
    projectId,
    stepId,
    expiresAt
  }
}

const maybeNotifyLowCredit = async (
  organizationId: string,
  fallbackUserId: string,
  balance: number,
  reserved: number,
  actualCost: number
): Promise<void> => {
  const threshold = planConfig.lowCreditThreshold
  const availableAfter = balance - reserved
  const availableBefore = balance + actualCost - reserved
  // Chỉ báo khi VỪA vượt ngưỡng, không báo lại mỗi lần trừ tiếp
  if (!(availableBefore >= threshold && availableAfter < threshold)) return

  try {
    const leads = await Membership.find({ organizationId, role: "lead" }).select("userId").lean()
    const leadIds = [...new Set(leads.map((m) => m.userId).filter(Boolean).map(String))]
    const recipients = leadIds.length > 0 ? leadIds : [fallbackUserId]
    const payload = {
      organizationId,
      type: "low_credit" as const,
      title: "Credit sắp hết",
      body: `Số dư khả dụng của tổ chức còn ${availableAfter} credit. Nạp thêm để tiếp tục sử dụng AI.`,
      link: "/home/billing",
      meta: { balance: availableAfter, available: availableAfter, reserved, threshold }
    }
    await Promise.all(recipients.map((leadId) => notify(leadId, payload)))
  } catch (error) {
    console.warn(`[CreditReservation] Không gửi được thông báo low_credit cho org ${organizationId}:`, error)
  }
}

const normalizeTokenCount = (n: number): number => (Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0)

/**
 * Trừ credit thực tế cho một reservation sau khi AI chạy VÀ parse thành công, hoàn phần hold dư về ví khả dụng.
 * Idempotent: gọi lại trên reservation đã deducted trả về số credit đã quyết toán trước đó.
 */
export const deductCredit = async (
  reservation: CreditReservation,
  session?: ClientSession,
  tokens?: CreditUsageTokens
): Promise<number> => {
  const { reservationId, userId, organizationId, actionType, cost, projectId, stepId } = reservation
  if (cost <= 0) return 0 // FLF-333: lượt miễn phí không có reservation trong sổ
  const options = sessionOptions(session)
  const key = walletKey(organizationId)
  const actualCost = calculateActualCreditCost(cost, tokens)
  const normalizedTokens = tokens
    ? { tokensIn: normalizeTokenCount(tokens.tokensIn), tokensOut: normalizeTokenCount(tokens.tokensOut) }
    : undefined

  // Claim reservation trước (chặn trừ hai lần). Cron có thể đã expire trước khi AI kịp
  // trả lời: vẫn tính phí, claim expired → deducted.
  let previousState: "reserved" | "expired" = "reserved"
  // UC-60: token cũng ghi lên dòng reserve — lịch sử hiện dòng này kèm trạng thái `deducted`
  const claimSet = {
    state: "deducted",
    ...(normalizedTokens ? { tokensIn: normalizedTokens.tokensIn, tokensOut: normalizedTokens.tokensOut } : {})
  }
  let claimed = await CreditTransaction.findOneAndUpdate(
    { _id: reservationId, type: "reserve", state: "reserved" },
    { $set: claimSet },
    { ...options, returnDocument: "after" }
  )
  if (!claimed) {
    previousState = "expired"
    claimed = await CreditTransaction.findOneAndUpdate(
      { _id: reservationId, type: "reserve", state: "expired" },
      { $set: claimSet },
      { ...options, returnDocument: "after" }
    )
  }

  if (!claimed) {
    const current = await CreditTransaction.findOne({ _id: reservationId }, null, options)
    if (current?.state === "deducted") {
      const existing = await CreditTransaction.findOne(
        { reservationId: new mongoose.Types.ObjectId(reservationId), type: "deduct" },
        null,
        options
      )
      return existing?.amount ?? actualCost
    }
    throw ledgerInconsistent("Không thể trừ credit cho reservation không hợp lệ", {
      reservationId,
      state: current?.state ?? null
    })
  }

  // reserved: trừ actualCost khỏi balance và nhả toàn bộ hold `cost` khỏi reserved (hoàn phần dư về available).
  // expired: phần giữ đã trả về ví ⇒ chỉ trừ actualCost trên số KHẢ DỤNG (balance - reserved),
  // không được đẩy khả dụng xuống âm khi reservation khác đang giữ credit.
  const walletFilter =
    previousState === "reserved"
      ? { ...key, balance: { $gte: actualCost }, reserved: { $gte: cost } }
      : { ...key, $expr: { $gte: [{ $subtract: ["$balance", "$reserved"] }, actualCost] } }
  const walletUpdate =
    previousState === "reserved" ? { $inc: { balance: -actualCost, reserved: -cost } } : { $inc: { balance: -actualCost } }

  const wallet = await CreditWallet.findOneAndUpdate(walletFilter, walletUpdate, {
    ...options,
    returnDocument: "after"
  })

  if (!wallet) {
    // Hoàn claim để release/cron còn xử lý reservation — không để `reserved` treo vĩnh viễn
    await CreditTransaction.findOneAndUpdate(
      { _id: reservationId, type: "reserve", state: "deducted" },
      { $set: { state: previousState } },
      options
    )
    throw ledgerInconsistent("Ví credit không khớp với reservation khi trừ credit", {
      reservationId,
      cost,
      actualCost,
      previousState
    })
  }

  await CreditTransaction.create(
    [
      {
        userId: new mongoose.Types.ObjectId(userId),
        organizationId: new mongoose.Types.ObjectId(organizationId),
        projectId: toObjectIdOrNull(projectId),
        actionType,
        amount: actualCost,
        type: "deduct",
        reservationId: new mongoose.Types.ObjectId(reservationId),
        // Cùng quy ước "khả dụng sau" với reserve/release/purchase
        balanceAfter: wallet.balance - wallet.reserved,
        stepId: stepId ?? null,
        tokensIn: normalizedTokens?.tokensIn ?? null,
        tokensOut: normalizedTokens?.tokensOut ?? null
      }
    ],
    options
  )

  await maybeNotifyLowCredit(organizationId, userId, wallet.balance, wallet.reserved, actualCost)
  return actualCost
}

/**
 * Trả credit đang giữ về ví khi action thất bại.
 * Trả về false nếu reservation không còn ở trạng thái `reserved`
 * (đã deducted / đã expired) — khi đó KHÔNG đụng vào ví.
 */
export const releaseCredit = async (
  reservation: CreditReservation,
  session?: ClientSession
): Promise<boolean> => {
  const { reservationId, userId, organizationId, actionType, cost, projectId, stepId } = reservation
  if (cost === 0) return true // FLF-333: lượt miễn phí — không có gì để hoàn
  const options = sessionOptions(session)

  const claimed = await CreditTransaction.findOneAndUpdate(
    { _id: reservationId, type: "reserve", state: "reserved" },
    { $set: { state: "refunded" } },
    { ...options, returnDocument: "after" }
  )
  if (!claimed) return false

  const wallet = await CreditWallet.findOneAndUpdate(
    { ...walletKey(organizationId), reserved: { $gte: cost } },
    { $inc: { reserved: -cost } },
    { ...options, returnDocument: "after" }
  )

  if (!wallet) {
    throw ledgerInconsistent("Ví credit không khớp với reservation khi hoàn credit", {
      reservationId,
      cost
    })
  }

  await CreditTransaction.create(
    [
      {
        userId: new mongoose.Types.ObjectId(userId),
        organizationId: new mongoose.Types.ObjectId(organizationId),
        projectId: toObjectIdOrNull(projectId),
        actionType,
        amount: cost,
        type: "release",
        reservationId: new mongoose.Types.ObjectId(reservationId),
        balanceAfter: wallet.balance - wallet.reserved,
        stepId: stepId ?? null
      }
    ],
    options
  )

  return true
}

export interface DeductedRefund {
  userId: string
  /** Ví bị hoàn — cùng quy ước với CreditReservation. Bỏ trống ⇒ org sở hữu `projectId`. */
  organizationId?: string | null
  actionType: string
  amount: number
  projectId?: string
}

/**
 * Hoàn một khoản ĐÃ deduct về ví (XREQ T13→T04): model đã trả lời và bị trừ credit nhưng kết quả không
 * dùng được vì lỗi phía hệ thống — vd `409 SPINE_VERSION_CONFLICT` khi ghi Spine (hai tab).
 * Không idempotent: bên gọi phải tự chặn hoàn hai lần (meter claim dòng `usage` `deducted → refunded` trước).
 */
export const refundDeductedCredit = async (refund: DeductedRefund, session?: ClientSession): Promise<void> => {
  const { userId, actionType, amount, projectId } = refund
  if (amount <= 0) return
  const options = sessionOptions(session)
  // Trước FLF-310 bỏ trống org ⇒ hoàn nhầm về ví cá nhân dù lượt gọi đã trừ ví org của project
  const organizationId = refund.organizationId ?? (await resolveWalletOrg(projectId, session))
  if (!organizationId) throw ledgerInconsistent("Không xác định được ví tổ chức để hoàn khoản đã trừ", { userId, amount, projectId: projectId ?? null })

  const wallet = await CreditWallet.findOneAndUpdate(
    walletKey(organizationId),
    { $inc: { balance: amount } },
    { ...options, returnDocument: "after" }
  )
  if (!wallet) throw ledgerInconsistent("Không tìm thấy ví credit khi hoàn khoản đã trừ", { userId, amount })

  await CreditTransaction.create(
    [
      {
        userId: new mongoose.Types.ObjectId(userId),
        organizationId: new mongoose.Types.ObjectId(organizationId),
        projectId: toObjectIdOrNull(projectId),
        actionType,
        amount,
        type: "refund",
        balanceAfter: wallet.balance - wallet.reserved
      }
    ],
    options
  )
}

/**
 * Dọn reservation treo quá `expires_at` (process chết giữa chừng, client ngắt
 * stream…). Gọi định kỳ từ server.ts.
 */
export const expireStaleReservations = async (
  now: Date = new Date(),
  batchSize = 500
): Promise<ExpireStaleReservationsResult> => {
  const stale = await CreditTransaction.find(
    { type: "reserve", state: "reserved", expires_at: { $lte: now } },
    null,
    { limit: batchSize, sort: { expires_at: 1 } }
  )

  const result: ExpireStaleReservationsResult = { expiredCount: 0, releasedCredits: 0 }

  for (const reservation of stale) {
    // Claim có điều kiện: deduct/release có thể vừa chạy xong giữa find và đây
    const claimed = await CreditTransaction.findOneAndUpdate(
      { _id: reservation._id, state: "reserved" },
      { $set: { state: "expired" } },
      { returnDocument: "after" }
    )
    if (!claimed) continue

    // Nhả về ĐÚNG ví đã giữ: reservation ghi sẵn organizationId lúc reserve. Dùng userId ở đây sẽ nhả
    // trượt ví org và để credit treo vĩnh viễn. Reservation ví cá nhân cũ (trước FLF-310) không còn ví để nhả.
    if (!reservation.organizationId) {
      console.error(`[CreditReservation] Reservation ${reservation._id} giữ trên ví cá nhân đã bỏ (FLF-310) - chỉ đánh dấu expired`)
      result.expiredCount += 1
      continue
    }
    const wallet = await CreditWallet.findOneAndUpdate(
      { ...walletKey(String(reservation.organizationId)), reserved: { $gte: reservation.amount } },
      { $inc: { reserved: -reservation.amount } },
      { returnDocument: "after" }
    )

    if (!wallet) {
      console.error(
        `[CreditReservation] Wallet reserved < reservation amount khi expire ${reservation._id} (user ${reservation.userId})`
      )
      continue
    }

    await CreditTransaction.create({
      userId: reservation.userId,
      organizationId: reservation.organizationId,
      projectId: reservation.projectId ?? null,
      actionType: reservation.actionType,
      amount: reservation.amount,
      type: "release",
      reservationId: reservation._id,
      balanceAfter: wallet.balance - wallet.reserved,
      stepId: reservation.stepId ?? null
    })

    result.expiredCount += 1
    result.releasedCredits += reservation.amount
  }

  return result
}
