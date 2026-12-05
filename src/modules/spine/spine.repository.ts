/**
 * spine.repository.ts
 * ─────────────────────────────────────────────────────────────────
 * Cửa ghi/đọc duy nhất vào collection `spines` và `changes`.
 *
 * Khoá lạc quan: `saveWithVersion` chỉ ghi khi `spine_version` trong DB còn
 * bằng `baseVersion` mà caller đã đọc. Lệch ⇒ 409 SPINE_VERSION_CONFLICT
 * (Phases §4.1 "Hai tab cùng ghi"). Điều kiện nằm trong chính filter của
 * `findOneAndUpdate` nên Mongo đảm bảo nguyên tử, không cần transaction.
 *
 * Mọi dữ liệu đọc ra đi qua zod: DB lưu Date/ObjectId, repository trả dạng
 * JSON (chuỗi ISO, id chuỗi) đúng `SpineRecord`.
 */

import { z } from "zod"
import type { ClientSession } from "mongoose"
import { Spine as SpineModel } from "./spine.model.js"
import { Change as ChangeModel } from "./change.model.js"
import { clearChangeLogs, createChangeLog } from "./change-log.js"
import { changeSchema, spineRecordSchema } from "./spine.schema.js"
import type { Change, Spine, SpineProject, SpineRecord } from "./spine.types.js"
import { ApiError } from "../../shared/utils/api-error.js"
import { validationIssues } from "../../shared/utils/validation-message.js"
import { TRANSACTION_UNAVAILABLE, runInTransaction, sessionOptions } from "../../shared/db/transaction.js"

export const SPINE_VERSION_CONFLICT = "SPINE_VERSION_CONFLICT"
export const SPINE_NOT_FOUND = "SPINE_NOT_FOUND"
export const SPINE_SCHEMA_INVALID = "SPINE_SCHEMA_INVALID"
export const CHANGE_SEQ_CONFLICT = "CHANGE_SEQ_CONFLICT"
export const CHANGE_INVALID = "CHANGE_INVALID"

/** Phase/step khởi đầu của project mới (srs-spine.md §2.2: progress reset về B-0). */
export const INITIAL_PHASE = "B-0"
export const INITIAL_STEP = "B-0.1"

export type SpineInit = Partial<Pick<SpineProject, "name" | "domain">>

export const createEmptySpine = (init: SpineInit = {}): Spine => ({
  project: {
    name: init.name ?? "",
    system_name: null,
    vision: null,
    goals: [],
    type: null,
    domain: init.domain ?? null,
    complexity: null,
    form_factor: [],
    stakes: null,
    working_mode: null,
    review_mode: "balanced",
    skip_confirm_sections: [],
    release_scope: { in: [], out: [] }
  },
  progress: {
    current_phase: INITIAL_PHASE,
    current_step: INITIAL_STEP,
    screen_cursor: null,
    screen_queue: [],
    elicit_turns_this_phase: 0
  },
  steps: [],
  features: [],
  actors: [],
  roles: [],
  use_cases: [],
  screens: [],
  permissions: [],
  entities: [],
  functions: [],
  nfrs: [],
  business_rules: [],
  common_requirements: [],
  messages: [],
  other_requirements: [],
  glossary: [],
  references: [],
  verifications: [],
  constraints: [],
  deployment_nodes: [],
  deployment_links: [],
  addendum: [],
  custom_sections: [],
  diagrams: [],
  assumptions: [],
  decisions: [],
  flags: [],
  sections: [],
  baselines: [],
  baseline_submission: null,
  spine_version: 1
})

// ─── helpers ─────────────────────────────────────────────────────

const DB_ONLY_KEYS = new Set(["_id", "__v", "createdAt", "updatedAt"])

/** Date → ISO, ObjectId → hex, bỏ undefined và key chỉ DB có (schema là strict). */
const toJson = (doc: unknown): unknown => {
  const json: unknown = JSON.parse(JSON.stringify(doc))
  if (typeof json !== "object" || json === null) return json
  return Object.fromEntries(Object.entries(json).filter(([key]) => !DB_ONLY_KEYS.has(key)))
}

const parseRecord = (doc: unknown): SpineRecord => spineRecordSchema.parse(toJson(doc))

const parseChange = (doc: unknown): Change => changeSchema.parse(toJson(doc))

const isDuplicateKeyError = (err: unknown): boolean =>
  typeof err === "object" && err !== null && "code" in err && err.code === 11000

const seqOnlySchema = z.object({ seq: z.number().int() })

// ─── Spine ───────────────────────────────────────────────────────

/**
 * Cache đọc Spine theo project (FLF-308). Spine một project vài trăm KB (dự án upload 125 use case ≈ 460 KB) và mọi
 * request CR / step đều đọc lại cả Spine: qua mạng tới Atlas chậm, một lượt đọc mất 2–40 s. Mỗi lượt `get` chỉ hỏi
 * `_id` + `spine_version` (vài trăm byte); khớp bản đã cache ⇒ trả bản sao, khỏi tải + parse lại.
 *
 * Đúng vì mọi lần ghi nội dung đi qua `saveWithVersion` và **luôn tăng** `spine_version` (khoá lạc quan) ⇒ một cặp
 * `(_id, spine_version)` chỉ ứng với đúng một nội dung đã commit. Nhiều instance BE vẫn đúng: version đọc từ DB mỗi lần.
 * Ghi trong transaction không nạp cache (transaction có thể bị huỷ, version đó sau này có thể là nội dung khác).
 * Trả `structuredClone` — caller được phép sửa bản ghi nhận về.
 */
const READ_CACHE_MAX = 32
const readCache = new Map<string, { key: string; record: SpineRecord }>()

const cacheKey = (doc: { _id?: unknown; spine_version?: unknown }): string => `${String(doc._id)}:${String(doc.spine_version)}`

const remember = (projectId: string, key: string, record: SpineRecord): void => {
  readCache.delete(projectId)
  readCache.set(projectId, { key, record: structuredClone(record) })
  if (readCache.size > READ_CACHE_MAX) readCache.delete(readCache.keys().next().value as string)
}

/** Xoá cache đọc — cho test ghi thẳng vào collection. */
export const clearReadCache = (): void => {
  readCache.clear()
  // Lịch sử `changes` đọc tăng dần (FLF-381) cũng là bản nhớ của dữ liệu test ghi thẳng
  clearChangeLogs()
}

export const get = async (projectId: string): Promise<SpineRecord | null> => (await getWithIdentity(projectId))?.record ?? null

/**
 * Như `get`, kèm danh tính của đúng bản trả về: `<_id>:<spine_version>` — một danh tính chỉ ứng với một nội dung đã commit
 * (cùng lý do read cache ở trên), kể cả khi Spine bị xoá rồi tạo lại (`_id` mới). Dùng làm khoá cache cho thứ dựng từ
 * Spine (vd bản xem đã dịch, FLF-381).
 */
export const getWithIdentity = async (projectId: string): Promise<{ record: SpineRecord; identity: string } | null> => {
  const key = String(projectId)
  const head = await SpineModel.findOne({ projectId }, { _id: 1, spine_version: 1 }, { lean: true })
  if (!head) {
    readCache.delete(key)
    return null
  }
  const hit = readCache.get(key)
  if (hit && hit.key === cacheKey(head)) {
    // LRU: dùng lại thì đưa về cuối
    readCache.delete(key)
    readCache.set(key, hit)
    return { record: structuredClone(hit.record), identity: hit.key }
  }
  const doc = await SpineModel.findOne({ projectId }, null, { lean: true })
  if (!doc) return null
  const record = parseRecord(doc)
  // Khoá theo chính bản vừa đọc — version có thể đã tăng giữa hai lượt đọc
  const identity = cacheKey(doc)
  remember(key, identity, record)
  return { record, identity }
}

const baselineRefsSchema = z.array(z.object({ id: z.string().min(1), snapshot_ref: z.string().min(1) }))

export type BaselineRef = z.infer<typeof baselineRefsSchema>[number]

/**
 * Chỉ `baselines[].{id, snapshot_ref}` — đủ để đổi mã `BLnnn` sang `Baseline._id` (render) mà không nạp
 * và validate cả Spine cho một lượt đọc baseline. Chưa có Spine, hoặc phần này sai schema ⇒ `[]`
 * (người gọi trả 404), không để ZodError lọt ra HTTP.
 */
export const listBaselineRefs = async (projectId: string): Promise<BaselineRef[]> => {
  const doc = await SpineModel.findOne({ projectId }, { "baselines.id": 1, "baselines.snapshot_ref": 1 }, { lean: true })
  const parsed = baselineRefsSchema.safeParse(doc?.baselines ?? [])
  return parsed.success ? parsed.data : []
}

/**
 * Trả Spine của project, tạo Spine rỗng nếu chưa có. Idempotent:
 * upsert với `$setOnInsert` nên gọi lại không ghi đè dữ liệu đã có.
 */
export const getOrCreate = async (projectId: string, init: SpineInit = {}): Promise<SpineRecord> => {
  try {
    const doc = await SpineModel.findOneAndUpdate(
      { projectId },
      { $setOnInsert: createEmptySpine(init) },
      { upsert: true, returnDocument: "after", lean: true }
    )
    return parseRecord(doc)
  } catch (err) {
    // Hai request cùng upsert lần đầu: một bên dính unique index — đọc lại bản đã tạo
    if (!isDuplicateKeyError(err)) throw err
    const existing = await get(projectId)
    if (!existing) throw err
    return existing
  }
}

/**
 * Ghi toàn bộ nội dung Spine nếu DB còn ở `baseVersion`; `spine_version` thành
 * `baseVersion + 1`. Nội dung được validate bằng `spineSchema` trước khi ghi.
 */
export const saveWithVersion = async (
  spine: SpineRecord,
  baseVersion: number,
  session?: ClientSession
): Promise<SpineRecord> => {
  const parsed = spineRecordSchema.safeParse({ ...spine, spine_version: baseVersion + 1 })
  if (!parsed.success) {
    throw new ApiError(422, "Dữ liệu tài liệu sau khi sửa không hợp lệ nên chưa lưu được.", SPINE_SCHEMA_INVALID, { issues: validationIssues(parsed.error).slice(0, 20) })
  }

  const { projectId, ...content } = parsed.data
  const updated = await SpineModel.findOneAndUpdate(
    { projectId, spine_version: baseVersion },
    { $set: content },
    { returnDocument: "after", runValidators: true, lean: true, ...sessionOptions(session) }
  )

  if (!updated) {
    const exists = await SpineModel.findOne({ projectId }, { _id: 1 }, { lean: true, ...sessionOptions(session) })
    if (!exists) {
      throw new ApiError(404, "Không tìm thấy dữ liệu tài liệu của dự án.", SPINE_NOT_FOUND)
    }
    throw new ApiError(
      409,
      "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.",
      SPINE_VERSION_CONFLICT
    )
  }

  const saved = parseRecord(updated)
  if (!session) remember(String(projectId), cacheKey(updated), saved)
  return saved
}

/**
 * Đưa Spine về đúng một nội dung đã lưu trước đó (`snapshot`) và bỏ mọi change ghi từ mốc (`seq ≥ fromSeq`) — rollback
 * một việc nhiều lô chưa xong (finalize import dở: `import/finalize-jobs.ts`), như thể lần chạy đó chưa từng có. Không
 * phải undo (undo ghi change nghịch đảo và chịu bất biến; Spine rỗng trước import không quay lại được bằng op). Lịch sử
 * sau mốc thuộc lần chạy bị huỷ — giữ lại thì `changes[]` không còn khớp Spine. `spine_version` vẫn tăng (khoá lạc quan).
 */
export const restoreSnapshot = async (
  projectId: string,
  snapshot: Spine,
  { baseVersion, fromSeq }: { baseVersion: number; fromSeq: number }
): Promise<SpineRecord> => {
  const transactional = await runInTransaction(async (session) => {
    await ChangeModel.deleteMany({ projectId, seq: { $gte: fromSeq } }, sessionOptions(session))
    return saveWithVersion({ ...snapshot, projectId }, baseVersion, session)
  })
  if (transactional !== TRANSACTION_UNAVAILABLE) return transactional
  // Không có transaction: khoá version quyết trước, rồi mới bỏ change (chết giữa chừng ⇒ gọi lại vẫn về đúng mốc)
  const saved = await saveWithVersion({ ...snapshot, projectId }, baseVersion)
  await ChangeModel.deleteMany({ projectId, seq: { $gte: fromSeq } })
  return saved
}

// ─── changes ─────────────────────────────────────────────────────

/** `seq` kế tiếp cho project, bắt đầu từ 1. */
export const nextSeq = async (projectId: string): Promise<number> => {
  const last = await ChangeModel.findOne({ projectId }, { seq: 1 }, { sort: { seq: -1 }, lean: true })
  return last ? seqOnlySchema.parse(last).seq + 1 : 1
}

export type NewChange = Omit<Change, "projectId">

/**
 * Ghi một lô change. `seq` trong lô phải liên tục tăng dần; trùng `seq` với
 * bản đã có (hai writer cùng lúc) ⇒ 409 CHANGE_SEQ_CONFLICT nhờ unique index.
 */
export const appendChanges = async (
  projectId: string,
  changes: NewChange[],
  session?: ClientSession
): Promise<Change[]> => {
  if (changes.length === 0) return []

  const docs: Change[] = []
  for (const [i, change] of changes.entries()) {
    const parsed = changeSchema.safeParse({ ...change, projectId })
    if (!parsed.success) {
      throw new ApiError(422, "Không ghi được lịch sử thay đổi của tài liệu. Vui lòng thử lại.", CHANGE_INVALID, { index: i, issues: validationIssues(parsed.error).slice(0, 20) })
    }
    if (i > 0 && parsed.data.seq !== docs[i - 1].seq + 1) {
      throw new ApiError(422, "Không ghi được lịch sử thay đổi của tài liệu. Vui lòng thử lại.", CHANGE_INVALID, { index: i })
    }
    docs.push(parsed.data)
  }

  try {
    // Không dùng lean: cần Mongoose cast projectId → ObjectId, at → Date và validate
    const inserted = await ChangeModel.insertMany(docs, { ordered: true, ...sessionOptions(session) })
    return inserted.map(parseChange)
  } catch (err) {
    if (!isDuplicateKeyError(err)) throw err
    throw new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", CHANGE_SEQ_CONFLICT)
  }
}

export interface ApplyAndSaveInput {
  spine: SpineRecord
  baseVersion: number
  /** Change của MỘT txn, seq liên tục bắt đầu từ `nextSeq`. */
  changes: NewChange[]
}

/** Số lần cấp lại dải seq khi ghi change không có transaction. */
const MAX_SEQ_RETRIES = 5

const versionConflict = () =>
  new ApiError(409, "Tài liệu vừa được thay đổi ở phiên khác. Vui lòng tải lại rồi thử lại.", SPINE_VERSION_CONFLICT)

const isSeqConflict = (err: unknown): boolean => err instanceof ApiError && err.code === CHANGE_SEQ_CONFLICT

/**
 * Ghi kết quả một transaction của op engine (T08): Spine (khoá lạc quan) + `changes[]` của txn.
 *
 * - Có Mongo transaction (replica set): ghi change rồi Spine trong cùng transaction — lỗi ở đâu cũng
 *   không để lại gì. Trùng seq ⇒ writer khác vừa ghi ⇒ 409 SPINE_VERSION_CONFLICT.
 * - Không có (Mongo standalone): `saveWithVersion` TRƯỚC — khoá version quyết người thắng, nên chỉ
 *   writer đã thắng mới ghi change. Trùng seq (hai writer nối tiếp cùng đọc `nextSeq`) ⇒ cấp lại dải
 *   seq rồi thử lại. Không còn bù trừ xoá theo txn, nên không có lỗ seq và không xoá nhầm change của
 *   txn khác. Giới hạn: process chết giữa hai bước làm mất change của lô đã ghi (Spine vẫn đúng).
 */
export const applyAndSave = async (
  projectId: string,
  { spine, baseVersion, changes }: ApplyAndSaveInput
): Promise<{ spine: SpineRecord; changes: Change[] }> => {
  const transactional = await runInTransaction(async (session) => {
    try {
      const written = await appendChanges(projectId, changes, session)
      const saved = await saveWithVersion({ ...spine, projectId }, baseVersion, session)
      return { spine: saved, changes: written }
    } catch (err) {
      if (isSeqConflict(err)) throw versionConflict()
      throw err
    }
  })
  if (transactional !== TRANSACTION_UNAVAILABLE) return transactional

  const saved = await saveWithVersion({ ...spine, projectId }, baseVersion)
  let batch = changes
  for (let attempt = 1; ; attempt++) {
    try {
      return { spine: saved, changes: await appendChanges(projectId, batch) }
    } catch (err) {
      if (!isSeqConflict(err) || attempt >= MAX_SEQ_RETRIES) throw err
      const start = await nextSeq(projectId)
      batch = batch.map((change, i) => ({ ...change, seq: start + i }))
    }
  }
}

export interface ChangeRange {
  fromSeq?: number
  toSeq?: number
}

/** Change theo `seq` tăng dần; `fromSeq`/`toSeq` bao gồm hai đầu. */
/**
 * Đầu Spine nhẹ cho `GET /projects/:id/version` (FLF-369): `spine_version` (projection, không tải cả Spine) + `seq` của
 * change gần nhất KHÔNG thuộc `flags[…]` — tính lại cờ / waive / giữ nguyên tăng `spine_version` nhưng không đổi nội dung
 * tài liệu nên không làm tab khác tải lại. Hai truy vấn theo index, không `listChanges`.
 */
export const versionHead = async (projectId: string): Promise<{ spine_version: number; content_seq: number; identity: string } | null> => {
  const head = await SpineModel.findOne({ projectId }, { _id: 1, spine_version: 1 }, { lean: true })
  if (!head) return null
  const latest = (await ChangeModel.findOne({ projectId, path: { $not: /^flags(\[|\.|$)/ } }, { seq: 1, _id: 0 }, { sort: { seq: -1 }, lean: true })) as {
    seq?: number
  } | null
  // `identity` (FLF-383): cùng dạng `getWithIdentity` — khoá bản đã dựng mà khỏi hỏi lại đầu Spine
  return { spine_version: head.spine_version, content_seq: latest?.seq ?? 0, identity: cacheKey(head) }
}

/** Cả lịch sử, đọc tăng dần (FLF-381, `change-log.ts`) — lượt đọc lại chỉ tải change mới. */
const fullChangeLog = createChangeLog<Change>(null, (doc) => parseChange(doc))

/**
 * Change ghi vào đúng một path (vd `baseline_submission`), theo `seq` tăng dần. Đọc thẳng các change đó thay vì cả lịch sử:
 * dự án import có vài nghìn change, tải hết chỉ để lọc vài dòng mất hàng chục giây qua Atlas.
 */
export const listChangesAt = async (projectId: string, path: string): Promise<Change[]> => {
  const docs = await ChangeModel.find({ projectId, path }, null, { sort: { seq: 1 }, lean: true })
  return docs.map(parseChange)
}

export const listChanges = async (projectId: string, range: ChangeRange = {}): Promise<Change[]> => {
  const seq: { $gte?: number; $lte?: number } = {}
  if (range.fromSeq !== undefined) seq.$gte = range.fromSeq
  if (range.toSeq !== undefined) seq.$lte = range.toSeq
  if (Object.keys(seq).length === 0) return fullChangeLog.list(projectId)

  const docs = await ChangeModel.find({ projectId, seq }, null, { sort: { seq: 1 }, lean: true })
  return docs.map(parseChange)
}

/** Op của một lượt thay đổi (`txn`), seq tăng dần — "Xem thay đổi" từ comment đã sửa. */
export const listChangesOfTxn = async (projectId: string, txn: string): Promise<Change[]> => {
  const docs = await ChangeModel.find({ projectId, txn }, null, { sort: { seq: 1 }, lean: true })
  return docs.map(parseChange)
}

/** Op ghi từ `since` (bao gồm), mới nhất trước, tối đa `limit` op — nguồn chọn lượt thay đổi đã sửa một comment. */
export const listChangesSince = async (projectId: string, since: Date, limit: number): Promise<Change[]> => {
  // `at` tăng theo `seq` ⇒ tìm op cuối cùng trước `since` (quét lùi theo index {projectId, seq}, dừng ngay ở ranh giới),
  // rồi đọc theo seq. Lọc thẳng theo `at` không có index: còn ít op hơn `limit` là quét lùi tới đầu lịch sử dự án.
  const before = await ChangeModel.findOne({ projectId, at: { $lt: since } }, { seq: 1 }, { sort: { seq: -1 }, lean: true })
  const docs = await ChangeModel.find({ projectId, ...(before ? { seq: { $gt: before.seq } } : {}) }, null, { sort: { seq: -1 }, limit, lean: true })
  return docs.map(parseChange)
}
