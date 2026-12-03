import { describe, expect, it } from "vitest"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { spineSchema } from "./spine.schema.js"
import type { Spine } from "./spine.types.js"
import { allocateId, allocatesIds, formatFor, isPlaceholderId, nextIdIn, substituteDeep, substitutePlaceholders } from "./id-allocator.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FIXTURE: Spine = spineSchema.parse(
  JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../../fixtures/spine-fixture-19-screens.json"), "utf8"))
)

describe("nextIdIn", () => {
  it("nối tiếp số lớn nhất, giữ độ rộng lớn nhất đang dùng", () => {
    expect(nextIdIn(["A01", "A02", "A09"], { prefix: "A", width: 2 })).toBe("A10")
    expect(nextIdIn([], { prefix: "UC", width: 2 })).toBe("UC01")
    expect(nextIdIn(["F1", "F2"], { prefix: "F", width: 1 })).toBe("F3")
  })

  it("BUG-35: FN01..FN04 cũ và FN001.. mới cùng tồn tại ⇒ id mới vẫn là FN<3 chữ số>", () => {
    expect(nextIdIn(["FN01", "FN02", "FN003"], { prefix: "FN", width: 3 })).toBe("FN004")
  })

  it("bỏ qua id không đúng khuôn và không cấp trùng", () => {
    expect(nextIdIn(["UC-REMIND", "UC01"], { prefix: "UC", width: 2 })).toBe("UC02")
  })

  it("FLF-474: mã đã xoá (retired) cũng tính là đã dùng, không cấp lại", () => {
    const existing = Array.from({ length: 33 }, (_, i) => `UC${String(i + 1).padStart(2, "0")}`)
    expect(nextIdIn(existing, { prefix: "UC", width: 2 }, ["UC34"])).toBe("UC35")
    expect(nextIdIn([], { prefix: "UC", width: 2 }, ["UC34"])).toBe("UC35")
  })

  it("FLF-474: retired khác khuôn (UC-34 khi tài liệu dùng UC34) không ảnh hưởng", () => {
    expect(nextIdIn(["UC33"], { prefix: "UC", width: 2 }, ["UC-34"])).toBe("UC34")
  })
})

describe("allocateId", () => {
  it("cấp id kế tiếp theo collection của Spine thật", () => {
    expect(allocateId(FIXTURE, "use_cases")).toBe(`UC${String(FIXTURE.use_cases.length + 1).padStart(2, "0")}`)
    expect(allocateId(FIXTURE, "functions")).toMatch(/^FN\d{3}$/)
    expect(FIXTURE.functions.some((f) => f.id === allocateId(FIXTURE, "functions"))).toBe(false)
  })

  it("validations lấy id theo function cha và duy nhất toàn Spine", () => {
    const fn = FIXTURE.functions.find((f) => f.validations.length > 0)!
    const id = allocateId(FIXTURE, "validations", fn.id)!
    expect(id.startsWith(`${fn.id}-V`)).toBe(true)
    expect(FIXTURE.functions.flatMap((f) => f.validations.map((v) => v.id))).not.toContain(id)
  })

  it("statements lấy id <function>-S<n> duy nhất toàn Spine; constraints cấp CON-nn", () => {
    const s = structuredClone(FIXTURE)
    const fn = s.functions[0]
    fn.statements = [{ id: `${fn.id}-S1`, text: "a" }]
    expect(allocateId(s, "statements", fn.id)).toBe(`${fn.id}-S2`)
    expect(allocateId(s, "statements", null)).toBeNull()
    expect(allocateId(s, "constraints")).toBe("CON-01")
    s.constraints = [{ id: "CON-01", kind: "design", statement: "x" }]
    expect(allocateId(s, "constraints")).toBe("CON-02")
    expect(allocatesIds("statements")).toBe(true)
  })

  it("FLF-307: tài liệu upload đánh id khác khuôn mặc định ⇒ nối tiếp khuôn của tài liệu", () => {
    const s = structuredClone(FIXTURE)
    s.use_cases = ["UC-78", "UC-125", "UC-1", "UC-14"].map((id) => ({ ...FIXTURE.use_cases[0], id }))
    s.screens = ["SCR-01", "SCR-84"].map((id) => ({ ...FIXTURE.screens[0], id }))
    expect(allocateId(s, "use_cases")).toBe("UC-126")
    expect(allocateId(s, "screens")).toBe("SCR-85")
    expect(formatFor(["UC01", "UC-7"], { prefix: "UC", width: 2 })).toEqual({ prefix: "UC", width: 2 })
    expect(formatFor([], { prefix: "UC", width: 2 })).toEqual({ prefix: "UC", width: 2 })
  })

  it("FLF-474: allocateId cũng né mã use_cases đã xoá (retired theo collection)", () => {
    const retired = new Map([["use_cases", ["UC34"]]])
    const s = structuredClone(FIXTURE)
    s.use_cases = Array.from({ length: 33 }, (_, i) => ({ ...FIXTURE.use_cases[0], id: `UC${String(i + 1).padStart(2, "0")}` }))
    expect(allocateId(s, "use_cases", null, retired)).toBe("UC35")
  })

  it("collection không đánh số (steps, sections) ⇒ null", () => {
    expect(allocatesIds("steps")).toBe(false)
    expect(allocateId(FIXTURE, "steps")).toBeNull()
    expect(allocateId(FIXTURE, "validations", null)).toBeNull()
  })
})

describe("id tạm", () => {
  it("nhận đúng dạng $new…, không nhận tiền tệ", () => {
    expect(isPlaceholderId("$new1")).toBe(true)
    expect(isPlaceholderId("$newReminder")).toBe(true)
    expect(isPlaceholderId("$50")).toBe(false)
    expect(isPlaceholderId("UC18")).toBe(false)
  })

  it("thay id tạm trong path và trong giá trị lồng nhau", () => {
    const map = new Map([["$new1", "UC18"]])
    expect(substitutePlaceholders("use_cases[id=$new1].name", map)).toBe("use_cases[id=UC18].name")
    expect(substituteDeep({ path: "use_cases[id=$new1]", ids: ["$new1", "$unknown"] }, map)).toEqual({
      path: "use_cases[id=UC18]",
      ids: ["UC18", "$unknown"]
    })
  })
})
