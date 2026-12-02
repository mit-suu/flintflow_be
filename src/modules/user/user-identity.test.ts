import mongoose from "mongoose"
import { afterEach, describe, expect, it, vi } from "vitest"
import { personLabel, userIdentities, userIdentity, userLabel } from "./user-identity.js"

const ALICE = "650000000000000000000010"
const BOB = "650000000000000000000011"
const rows = [
  { _id: new mongoose.Types.ObjectId(ALICE), name: " Alice ", email: "alice@example.com" },
  { _id: new mongoose.Types.ObjectId(BOB), email: "bob@example.com" }
]

/** Collection `users` giả: findOne / find theo `_id`, đủ cho helper (project unit không nối Mongo). */
const stubUsers = () => {
  const byId = (id: unknown) => rows.find((r) => String(r._id) === String(id)) ?? null
  const collection = {
    findOne: vi.fn(async (q: { _id: unknown }) => byId(q._id)),
    find: vi.fn((q: { _id: { $in: unknown[] } }) => ({ toArray: async () => q._id.$in.map(byId).filter(Boolean) }))
  }
  Object.defineProperty(mongoose.connection, "db", { value: { collection: () => collection }, configurable: true, writable: true })
  return collection
}

const realDb = Object.getOwnPropertyDescriptor(mongoose.connection, "db")
afterEach(() => {
  if (realDb) Object.defineProperty(mongoose.connection, "db", realDb)
  else delete (mongoose.connection as { db?: unknown }).db
})

describe("personLabel", () => {
  it("tên kèm email để phân biệt người trùng tên; thiếu tên ⇒ email; không có gì ⇒ null", () => {
    expect(personLabel({ name: "Lan", email: "lan@acme.vn" })).toBe("Lan (lan@acme.vn)")
    expect(personLabel({ name: null, email: "lan@acme.vn" })).toBe("lan@acme.vn")
    expect(personLabel({ name: "lan@acme.vn", email: "lan@acme.vn" })).toBe("lan@acme.vn")
    expect(personLabel(null)).toBeNull()
  })
})

describe("userIdentity / userLabel / userIdentities", () => {
  it("tra theo mã: cắt khoảng trắng tên, thiếu tên ⇒ null; mã không hợp lệ hoặc không còn ⇒ null, không truy vấn mã rác", async () => {
    const users = stubUsers()
    expect(await userIdentity(ALICE)).toEqual({ name: "Alice", email: "alice@example.com" })
    expect(await userLabel(BOB)).toBe("bob@example.com")
    expect(await userIdentity("650000000000000000000099")).toBeNull()
    expect(await userIdentity("system")).toBeNull()
    expect(users.findOne).toHaveBeenCalledTimes(3)
  })

  it("tra nhiều mã một lần, bỏ trùng và bỏ mã không hợp lệ", async () => {
    const users = stubUsers()
    const map = await userIdentities([ALICE, ALICE, BOB, "import"])
    expect(users.find).toHaveBeenCalledTimes(1)
    expect(map.get(ALICE)).toEqual({ name: "Alice", email: "alice@example.com" })
    expect(map.get(BOB)).toEqual({ name: null, email: "bob@example.com" })
    expect(map.has("import")).toBe(false)
  })
})
