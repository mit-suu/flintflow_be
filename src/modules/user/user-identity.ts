import mongoose from "mongoose"

/**
 * Danh tính hiển thị của một tài khoản: tên kèm email để phân biệt người trùng tên.
 * Dùng cho mọi chỗ UI hiện "ai đã làm" thay cho mã tài khoản thô (ObjectId).
 */
export interface UserIdentity {
  name: string | null
  email: string | null
}

type UserDoc = { _id: unknown; name?: string; email?: string }

const users = () => mongoose.connection.db?.collection("users")

const toIdentity = (u: UserDoc): UserIdentity => ({ name: u.name?.trim() || null, email: u.email?.trim() || null })

/** Tài khoản theo mã; mã không hợp lệ hoặc tài khoản không còn ⇒ `null`. */
export const userIdentity = async (id: string): Promise<UserIdentity | null> => {
  if (!mongoose.isValidObjectId(id)) return null
  const user = (await users()?.findOne({ _id: new mongoose.Types.ObjectId(id) }, { projection: { name: 1, email: 1 } })) as UserDoc | null | undefined
  return user ? toIdentity(user) : null
}

/** Tra nhiều tài khoản một lần; key là mã dạng chuỗi, mã không tìm thấy thì không có trong map. */
export const userIdentities = async (ids: readonly string[]): Promise<Map<string, UserIdentity>> => {
  const valid = [...new Set(ids)].filter((id) => mongoose.isValidObjectId(id))
  if (!valid.length) return new Map()
  const rows = ((await users()
    ?.find({ _id: { $in: valid.map((id) => new mongoose.Types.ObjectId(id)) } }, { projection: { name: 1, email: 1 } })
    .toArray()) ?? []) as UserDoc[]
  return new Map(rows.map((u) => [String(u._id), toIdentity(u)]))
}

/** Nhãn một dòng cho câu chữ trên UI: "Tên (email)"; thiếu tên ⇒ email; thiếu cả hai ⇒ `null`. */
export const personLabel = (who: UserIdentity | null | undefined): string | null => {
  if (!who) return null
  if (who.name && who.email && who.name !== who.email) return `${who.name} (${who.email})`
  return who.name || who.email || null
}

/** `personLabel` của tài khoản theo mã. */
export const userLabel = async (id: string): Promise<string | null> => personLabel(await userIdentity(id))
