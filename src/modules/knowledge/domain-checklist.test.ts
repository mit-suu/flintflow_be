import { describe, expect, it } from "vitest"
import { domainChecklistsFor, domainChecklistText, loadDomainChecklists } from "./domain-checklist.js"
import { chunkCorpus } from "./chunker.js"
import { loadCorpus } from "./corpus.js"

const project = (over: Partial<{ domain: string | null; type: string | null; name: string; vision: string | null }>) => ({
  domain: null,
  type: null,
  name: "Demo",
  vision: null,
  ...over
})

describe("FLF-509 checklist chức năng theo domain", () => {
  it("nạp đủ 4 checklist, mỗi cái có từ khoá và nội dung, bỏ index.md", () => {
    const all = loadDomainChecklists()
    expect(all.map((c) => c.id)).toEqual(["booking", "ecommerce", "education", "library"])
    for (const c of all) {
      expect(c.match.length).toBeGreaterThan(0)
      expect(c.body).toContain("⇒")
    }
  })

  it("khớp theo domain / tên / tầm nhìn, bỏ dấu tiếng Việt, khớp trọn từ", () => {
    expect(domainChecklistsFor(project({ domain: "Thương mại điện tử / bán hàng online" })).map((c) => c.id)).toEqual(["ecommerce"])
    expect(domainChecklistsFor(project({ name: "Hệ thống đặt lịch phòng khám" })).map((c) => c.id)).toEqual(["booking"])
    expect(domainChecklistsFor(project({ vision: "Students track attendance and grades for each course" })).map((c) => c.id)).toEqual(["education"])
    // "workshop" không được khớp "shop"
    expect(domainChecklistsFor(project({ domain: "Workshop planning tool" }))).toEqual([])
  })

  it("không khớp domain nào ⇒ chuỗi rỗng (không ra cờ thiếu chức năng domain)", () => {
    expect(domainChecklistText(project({ domain: "Requirements engineering / AI-assisted documentation" }))).toBe("")
    expect(domainChecklistText(project({ domain: "Library lending" }))).toContain("Borrow ⇒ Renew")
  })

  it("corpus tri thức đọc được thư mục domain (index.md không vào corpus)", () => {
    const chunks = chunkCorpus(loadCorpus("assets/knowledge/domain", { corpus: "domain" })).chunks
    expect(new Set(chunks.map((c) => c.chunk_id.split("#")[0]))).toEqual(new Set(["booking", "ecommerce", "education", "library"]))
  })
})
