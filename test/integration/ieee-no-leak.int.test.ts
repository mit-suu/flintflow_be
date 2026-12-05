/**
 * Chặn lẫn mục giữa các mẫu: mục / dữ liệu chỉ có ở khung ISO/IEC/IEEE 29148 (câu yêu cầu, ràng buộc, chuẩn, nhóm tổ chức,
 * đặc điểm người dùng, giới hạn, phân bổ, kiểm chứng, bảo mật ở 4.2.4) không bao giờ in vào mẫu không có heading đó.
 *
 * Ma trận 6 dòng (không tick "bổ sung theo mẫu chuẩn" ⇒ mẫu bắt buộc): TechMart, FU, FPT report 3 trống, jam01, khung IEEE trống,
 * IEEE viết dở. Ba dòng đầu so với mốc bản in của repo trước khi thêm 29148 (`fixtures/ieee-no-leak-baseline.json`, sinh bằng
 * `test/helpers/no-leak-print.ts` trên bản chưa có 29148, từng mục một: id, số mục, sha1 của các khối in).
 *
 * Mongo: chỉ dòng "tài liệu tham khảo cài cắm" và "viết dở đi Luồng 2" cần DB; `test/setup.ts` trỏ vào Mongo in-memory.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../src/shared/ai/providers/llm.router.js", async () => (await import("../helpers/mock-llm.js")).mockLlmRouterModule())

import { readFileSync } from "node:fs"
import request from "supertest"
import app from "../../src/app.js"
import { seedFixture } from "../setup.js"
import { mockOverrides, resetMockLlm } from "../helpers/mock-llm.js"
import { fakeMode1 } from "../helpers/mode1.js"
import { fileOf, finishReviewIfPending, runExtraction } from "../helpers/mode1-import-p4.js"
import { LEAK_TEXT, baseSpine, printSpine, printedText, templateOfDocx, withIeee29148Data, withoutIeee29148Data, type PrintedSection, type TemplateFile } from "../helpers/no-leak-print.js"
import { INJECTION_MARKER, INJECTION_SENTENCE, IEEE_PARTIAL_TEXT, makeIeee29148BlankTemplateDocx, makeIeee29148PartialSrsDocx, makeInjectionReferenceDocx } from "../../src/modules/import/testing/ieee29148-fixtures.js"
import { JAM01_HEADINGS } from "../../src/modules/template-migration/choviet-jam01.fixture.js"
import { parseDocument } from "../../src/modules/import/parse.service.js"
import { acceptLatest, getImportView, uploadImport } from "../../src/modules/import/import.service.js"
import { startFinalize, waitForFinalize } from "../../src/modules/import/finalize-jobs.js"
import { ImportedDocument } from "../../src/modules/import/imported-document.model.js"
import { TemplateProfile } from "../../src/modules/import/template-profile.model.js"
import { ProjectDocument } from "../../src/modules/project/project-document.model.js"
import { buildStepContext } from "../../src/modules/pipeline/context-projection.js"
import { slotOverlaps } from "../../src/modules/import/content-slots.js"
import { isIeee29148Layout } from "../../src/modules/import/template-step-headings.js"
import { getDocument } from "../../src/modules/render/assemble.service.js"
import * as spineRepository from "../../src/modules/spine/spine.repository.js"
import type { Spine } from "../../src/modules/spine/spine.types.js"

beforeEach(() => {
  resetMockLlm()
  mockOverrides.next = fakeMode1
})

const fixtureFile = (name: string): Buffer => readFileSync(new URL(`../../fixtures/${name}`, import.meta.url))

interface BaselineEntry {
  family: string
  headingMap: { heading_text: string; section_id: string }[]
  printed: PrintedSection[]
}
const BASELINE = JSON.parse(readFileSync(new URL("../../fixtures/ieee-no-leak-baseline.json", import.meta.url), "utf8")) as Record<string, BaselineEntry>

/** Mục chỉ có ở khung 29148: không mẫu FPT nào được in chúng. */
const IEEE_ONLY_SECTIONS = ["slot:constraints", "slot:standards", "slot:apportioning", "slot:verification", "slot:distribution", "group:design_implementation"]
const IEEE_ONLY_TEXT = [LEAK_TEXT.statement, LEAK_TEXT.rationale, LEAK_TEXT.constraint, LEAK_TEXT.standard, LEAK_TEXT.group, "Requirement statement"]

const idsOf = (printed: readonly PrintedSection[]): string[] => printed.map((s) => s.id)

/** So bản in với mốc: mọi mục trùng id + số mục + digest, trừ các mục `allowed` (mẫu có heading nhận dữ liệu mới). */
const differences = (printed: readonly PrintedSection[], golden: readonly PrintedSection[]): string[] => {
  const byId = new Map(golden.map((s) => [`${s.id}|${s.heading}`, s]))
  const diffs: string[] = []
  for (const s of printed) {
    const g = byId.get(`${s.id}|${s.heading}`)
    if (!g) diffs.push(`extra ${s.id} "${s.heading}"`)
    else if (g.digest !== s.digest || g.number !== s.number) diffs.push(s.id)
  }
  const seen = new Set(printed.map((s) => `${s.id}|${s.heading}`))
  for (const g of golden) if (!seen.has(`${g.id}|${g.heading}`)) diffs.push(`missing ${g.id} "${g.heading}"`)
  return diffs
}

const securityNfr: Spine["nfrs"][number] = {
  id: "N99",
  category: "security",
  statement: "Passwords are stored only as salted hashes.",
  kind: "descriptive",
  priority: "must",
  source_ref: "test"
} as Spine["nfrs"][number]

const textCount = (text: string, needle: string): number => text.split(needle).length - 1

describe("hàng 1-3: mẫu FPT (TechMart, FU, FPT report 3 trống) không nhận mục / dữ liệu 29148", () => {
  const rows = [
    { key: "techmart", file: "techmart-srs-fpt.docx", family: "fpt", allowed: [] as string[] },
    // FU có sẵn heading "User Characteristics" và "Constraints": dữ liệu 29148 tương ứng in đúng dưới hai heading đó, không nơi khác
    { key: "fu", file: "fixed-template-fu-it-srs-01.docx", family: "ieee29148", allowed: ["fixed:2.1", "fixed:4.2.4"] },
    { key: "report3", file: "fpt-report3-blank-template.docx", family: "fpt", allowed: [] as string[] }
  ]

  for (const row of rows) {
    describe(row.key, () => {
      let file: TemplateFile
      beforeEach(async () => {
        file = await templateOfDocx(fixtureFile(row.file))
      })

      it("đích khớp heading giữ nguyên như bản chưa có 29148, không heading nào về ô chỉ 29148", async () => {
        expect(file.family).toBe(row.family)
        expect(file.headingMap).toEqual(BASELINE[row.key].headingMap)
        expect(isIeee29148Layout(file.template.layout.map((e) => e.section_id))).toBe(false)
      })

      it("in y hệt mốc khi Spine không có dữ liệu 29148; có dữ liệu 29148 chỉ đổi ở mục có heading nhận nó", () => {
        const golden = BASELINE[row.key].printed
        expect(differences(printSpine(withoutIeee29148Data(baseSpine()), file), golden)).toEqual([])
        const printed = printSpine(withIeee29148Data(baseSpine()), file)
        expect(differences(printed, golden).sort()).toEqual([...row.allowed].sort())
        for (const id of IEEE_ONLY_SECTIONS) expect(idsOf(printed), id).not.toContain(id)
      })

      it("chữ chỉ-29148 không lọt ra ngoài heading của mẫu (câu yêu cầu, ràng buộc, chuẩn, nhóm tổ chức)", () => {
        const text = printedText(withIeee29148Data(baseSpine()), file)
        for (const needle of IEEE_ONLY_TEXT) expect(text, needle).not.toContain(needle)
        // mẫu không có heading "Constraints" (TechMart, report 3) thì giới hạn của sản phẩm không in ở đâu cả
        if (!row.allowed.includes("fixed:4.2.4")) expect(text).not.toContain(LEAK_TEXT.limitation)
        if (!row.allowed.includes("fixed:2.1")) expect(text).not.toContain(LEAK_TEXT.characteristic)
      })

      it("không chèn mục Phân tán / Thiết kế và triển khai dù Spine có dữ liệu triển khai (mẫu bắt buộc; mẫu tự do nhãn FPT)", async () => {
        const spine = withIeee29148Data(baseSpine())
        expect(spine.deployment_nodes.length).toBeGreaterThan(0)
        const free = await templateOfDocx(fixtureFile(row.file), false)
        for (const [mode, template] of [["fixed", file], ["free", free]] as const) {
          if (mode === "free" && row.family !== "fpt") continue
          const ids = idsOf(printSpine(spine, template))
          expect(ids, `${row.key} ${mode}`).not.toContain("slot:distribution")
          expect(ids, `${row.key} ${mode}`).not.toContain("group:design_implementation")
        }
      })
    })
  }

  it("TechMart: NFR bảo mật in một lần cùng yêu cầu bảo mật cũ ở mục bảo mật 4.2.4, không lặp ở nơi khác", async () => {
    const file = await templateOfDocx(fixtureFile("techmart-srs-fpt.docx"))
    const spine = withIeee29148Data({ ...baseSpine(), nfrs: [...baseSpine().nfrs, securityNfr] })
    const printed = JSON.parse(printedText(spine, file)) as { id: string; blocks: unknown[] }[]
    const holders = (needle: string) => printed.filter((s) => JSON.stringify(s.blocks).includes(needle)).map((s) => s.id)
    expect(holders(securityNfr.statement)).toEqual(["slot:security"])
    const session = baseSpine().common_requirements.find((c) => c.category === "session")!
    expect(holders(session.statement)).toEqual(["slot:security"])
    // yêu cầu chung không phải bảo mật vẫn ở mục yêu cầu chung 5.2
    const pagination = baseSpine().common_requirements.find((c) => c.category === "pagination")!
    expect(holders(pagination.statement)).toEqual(["fixed:5.2"])
  })

  it("FU: S-5.4 không nhận skill câu yêu cầu, Constraints / User Characteristics giữ đích cũ", async () => {
    const file = await templateOfDocx(fixtureFile("fixed-template-fu-it-srs-01.docx"))
    expect(file.headingMap).toEqual(BASELINE.fu.headingMap)
    const target = (title: RegExp) => file.headingMap.find((h) => title.test(h.heading_text))?.section_id
    expect(target(/user characteristics/i)).toBe("fixed:2.1")
    expect(target(/constraints/i)).toBe("fixed:4.2.4")
    expect(target(/availability/i)).toBe("fixed:4.2.2")
    expect(isIeee29148Layout(file.template.layout.map((e) => e.section_id))).toBe(false)
  })
})

describe("hàng 4: jam01 (IEEE 29148 tiếng Việt)", () => {
  const jam01 = (): TemplateFile => ({
    family: "ieee29148",
    customSections: [],
    headingMap: [],
    template: {
      language: "vi",
      family: "ieee29148",
      fixedTemplate: true,
      layout: JAM01_HEADINGS.map((h, i) => ({ order: i, heading_text: h.heading_text, level: h.level ?? 1, section_id: h.section_id === "unmapped" ? `group:jam01:${h.key}` : h.section_id }))
    }
  })

  it("mục Bảo mật có nội dung khi bảo mật nằm ở nfrs, in đúng một lần", () => {
    const spine = withIeee29148Data({ ...baseSpine(), nfrs: [...baseSpine().nfrs, securityNfr], common_requirements: [] })
    const printed = JSON.parse(printedText(spine, jam01())) as { id: string; heading: string; blocks: unknown[] }[]
    const security = printed.find((s) => s.id === "slot:security")!
    expect(security.heading).toMatch(/Bảo mật/)
    expect(JSON.stringify(security.blocks)).toContain(securityNfr.statement)
    expect(textCount(JSON.stringify(printed), securityNfr.statement)).toBe(1)
  })

  it("không in mục chỉ 29148 mà jam01 không có (ràng buộc / chuẩn không có ô riêng), kiểm chứng + phân bổ có đúng ô của mẫu", () => {
    const ids = idsOf(printSpine(withIeee29148Data(baseSpine()), jam01()))
    expect(ids).toEqual(expect.arrayContaining(["slot:verification", "slot:apportioning"]))
    expect(ids).not.toContain("slot:standards")
    // jam01 không có heading "Design Constraints": ràng buộc không in ở đâu
    expect(printedText(withIeee29148Data(baseSpine()), jam01())).not.toContain(LEAK_TEXT.constraint)
  })
})

describe("hàng 5: khung IEEE trống (không tick)", () => {
  it("References / Apportioning / Verification / Constraints / Standards đúng chỗ, không heading FPT chèn thêm", async () => {
    const file = await templateOfDocx(await makeIeee29148BlankTemplateDocx())
    expect(file.family).toBe("ieee29148")
    const target = (title: string) => file.headingMap.find((h) => h.heading_text.includes(title))?.section_id
    expect(target("2. References")).toBe("slot:references")
    expect(target("Apportioning")).toBe("slot:apportioning")
    expect(target("5. Verification")).toBe("slot:verification")
    expect(target("Design Constraints")).toBe("slot:constraints")
    expect(target("Standards Compliance")).toBe("slot:standards")
    expect(isIeee29148Layout(file.template.layout.map((e) => e.section_id))).toBe(true)

    const printed = printSpine(withIeee29148Data(baseSpine()), file)
    // mục chỉ có ở khung đều in đúng một lần; mọi mục in ra đều là heading của file (mẫu bắt buộc không chèn heading FPT)
    for (const id of ["slot:constraints", "slot:standards", "slot:apportioning", "slot:verification", "slot:references"]) {
      expect(idsOf(printed).filter((x) => x === id), id).toHaveLength(1)
    }
    const layoutIds = new Set(file.template.layout.map((e) => e.section_id))
    expect(idsOf(printed).filter((id) => !layoutIds.has(id) && !/^(feature|function):/.test(id) && !id.startsWith("group:custom:"))).toEqual([])
    const text = printedText(withIeee29148Data(baseSpine()), file)
    expect(text).toContain(LEAK_TEXT.constraint)
    expect(text).toContain(LEAK_TEXT.statement)
  })

  // Heading ghi đúng "Design Constraints" luôn có ô riêng, dù heading khác trong khung (Limitations, Security, Maintainability)
  // đã nhận mục 4.2.4: hai bên in dữ liệu khác nhau (nfrs + giới hạn / constraints[]).
  for (const [other, expected] of [
    ["1.3.4 Limitations", "fixed:4.2.4"],
    ["3.5.3 Security", "slot:security"],
    ["3.5.4 Maintainability", "fixed:4.2.4"]
  ] as const) {
    it(`chung đích 4.2.4 với "${other}": Design Constraints vẫn có ô ràng buộc riêng`, async () => {
      const { makeDocx, p, styled, VI_HEADING_STYLES } = await import("../../src/modules/docx-ooxml/testing/make-docx.js")
      const H3 = (t: string) => p(t, `<w:pStyle w:val="MyH3"/>`)
      const buffer = await makeDocx({
        styles: VI_HEADING_STYLES,
        body: [
          styled("u1", "1. Introduction"),
          styled("u2", "1.1 Purpose"),
          p("[State why this specification exists.]"),
          styled("u1", "3. Specific Requirements"),
          styled("u2", "3.2 Functional Requirements"),
          p("[State each requirement.]"),
          styled("u2", "3.4 Design Constraints"),
          p("[Constraints that limit the design.]"),
          H3("3.4.1 Standards Compliance"),
          p("[Standards the product must follow.]"),
          styled("u2", "3.5 Software system attributes"),
          H3(other),
          p("[Describe it.]")
        ].join("")
      })
      const file = await templateOfDocx(buffer)
      const target = (title: string) => file.headingMap.find((h) => h.heading_text.includes(title))?.section_id
      expect(target(other.replace(/^[\d.]+ /, ""))).toBe(expected)
      expect(target("Design Constraints")).toBe("slot:constraints")
      expect(target("Standards Compliance")).toBe("slot:standards")
    })
  }

  it("khung 29148 có Limitations + Security + Design Constraints: mỗi heading một ô, mỗi dữ liệu in đúng một lần", async () => {
    const { makeDocx, p, styled, VI_HEADING_STYLES } = await import("../../src/modules/docx-ooxml/testing/make-docx.js")
    const H3 = (t: string) => p(t, `<w:pStyle w:val="MyH3"/>`)
    const buffer = await makeDocx({
      styles: VI_HEADING_STYLES,
      body: [
        styled("u1", "1. Introduction"),
        styled("u2", "1.1 Purpose"),
        p("[State why this specification exists.]"),
        H3("1.3.4 Limitations"),
        p("[Limits of the product.]"),
        styled("u1", "3. Specific Requirements"),
        styled("u2", "3.2 Functional Requirements"),
        p("[State each requirement.]"),
        styled("u2", "3.4 Design Constraints"),
        p("[Constraints that limit the design.]"),
        styled("u2", "3.5 Software system attributes"),
        H3("3.5.3 Security"),
        p("[Describe it.]")
      ].join("")
    })
    const file = await templateOfDocx(buffer)
    const target = (title: string) => file.headingMap.find((h) => h.heading_text.includes(title))?.section_id
    expect(target("Limitations")).toBe("fixed:4.2.4")
    expect(target("Security")).toBe("slot:security")
    expect(target("Design Constraints")).toBe("slot:constraints")
    expect(slotOverlaps(file.headingMap.map((h) => h.section_id))).toEqual([])

    const spine = withIeee29148Data(baseSpine())
    const printed = printSpine(spine, file)
    for (const id of ["fixed:4.2.4", "slot:security", "slot:constraints"]) expect(idsOf(printed).filter((x) => x === id), id).toHaveLength(1)
    const text = printedText(spine, file)
    expect(text.split(LEAK_TEXT.constraint).length - 1).toBe(1)
    expect(text.split(LEAK_TEXT.limitation).length - 1).toBe(1)
  })
})

describe("hàng 6: SRS IEEE viết dở (không tick)", () => {
  it("mục khách viết giữ nguyên văn, mục mới có heading nhận dữ liệu của chính nó, không heading FPT chèn thêm", async () => {
    const file = await templateOfDocx(await makeIeee29148PartialSrsDocx())
    expect(file.family).toBe("ieee29148")
    const spine = withIeee29148Data(baseSpine())
    const printed = printSpine(spine, file)
    const layoutIds = new Set(file.template.layout.map((e) => e.section_id))
    expect(idsOf(printed).filter((id) => !layoutIds.has(id) && !/^(feature|function)\:/.test(id) && !id.startsWith("group:custom:"))).toEqual([])
    for (const id of ["slot:constraints", "slot:standards", "slot:apportioning", "slot:verification"]) expect(idsOf(printed).filter((x) => x === id), id).toHaveLength(1)
    expect(idsOf(printed)).not.toContain("slot:distribution")

  })

  it("Luồng 2: mục có chữ khách là 'có', Constraints / Verification / Apportioning là 'thiếu'; bản in giữ nguyên văn mục khách viết", async () => {
    mockOverrides.next = (prompt) => fakeEchoExtract(prompt) ?? fakeMode1(prompt)
    const { projectId } = await toFlow2(await makeIeee29148PartialSrsDocx())
    const structure = (await getImportView(projectId)).target_structure!
    const status = (title: string) => structure.sections.find((s) => s.title.includes(title))?.status
    expect(status("1.1 Purpose")).toBe("present")
    expect(status("3.3 Performance")).toBe("present")
    expect(status("3.4 Design Constraints")).toBe("missing")
    expect(status("5. Verification")).toBe("missing")
    expect(status("4. Apportioning")).toBe("missing")
    const profile = (await TemplateProfile.findOne({ projectId }).lean())!
    expect(profile.template_family).toBe("ieee29148")
    // không heading FPT nào được thêm vào khung của khách
    const fileHeadings = new Set(["Introduction", "Purpose", "Scope", "Product overview", "User characteristics", "References", "Specific Requirements", "Functional Requirements", "Performance requirements", "Design Constraints", "Standards Compliance", "Apportioning of Requirements", "Verification"])
    for (const entry of profile.layout.filter((e) => e.heading_text.trim())) {
      expect([...fileHeadings].some((h) => entry.heading_text.includes(h)), entry.heading_text).toBe(true)
    }
    const doc = await getDocument(projectId, "Campus Club Hub", { source: "draft" })
    const printed = JSON.stringify(doc.sections)
    // chữ khách viết giữ nguyên văn, in một lần
    for (const own of [IEEE_PARTIAL_TEXT.purpose, IEEE_PARTIAL_TEXT.perf]) expect(textCount(printed, own), own).toBe(1)
  })
})

/** I-4 giả trung thành: Purpose thành project.vision, Performance thành một NFR, mỗi cái đúng chữ của block đầu (không bịa chữ). */
const fakeEchoExtract = (prompt: string): string | undefined => {
  if (!prompt.includes("# Import Extract")) return undefined
  const section = /Section \(registry id\): (\S+)/.exec(prompt)?.[1]
  if (section !== "slot:vision" && section !== "fixed:4.2.3") return undefined
  const block = /\n\[(B\d{4,})\] ([^\n]+)/.exec(prompt.slice(prompt.indexOf("Blocks of the section")))
  if (!block) return undefined
  const [, id, text] = block
  const item =
    section === "slot:vision"
      ? { entity: "project", key: null, value: { vision: text }, confidence: 0.9, field_confidence: {}, source_block_ids: [id] }
      : { entity: "nfrs", key: "NFR-01", value: { statement: text, kind: "descriptive" }, confidence: 0.9, field_confidence: {}, source_block_ids: [id] }
  return JSON.stringify({ section_id: section, items: [item], unmapped_block_ids: [] })
}

/** Dự án "có file SRS, giữ khung" (`template_intent = fixed`): upload ⇒ trích ⇒ finalize ⇒ Luồng 2. */
const toFlow2 = async (buffer: Buffer) => {
  const seeded = await seedFixture("minimal", { balance: 5000 })
  const created = await request(app).post("/api/v1/projects").set({ Authorization: `Bearer ${seeded.token}` }).send({ name: "IEEE frame", has_srs_file: true, complete_to_standard: false })
  expect(created.status, JSON.stringify(created.body.error)).toBe(201)
  const projectId = String(created.body.data._id)
  const doc = await uploadImport(projectId, seeded.userId, fileOf(buffer))
  await acceptLatest(doc, true)
  const importId = String(doc._id)
  await runExtraction(projectId, seeded.userId, importId)
  const spine = (await spineRepository.get(projectId))!
  await startFinalize(projectId, seeded.userId, { import_id: importId, base_version: spine.spine_version })
  await waitForFinalize(importId)
  await finishReviewIfPending(projectId, seeded.userId, importId)
  expect((await ImportedDocument.findById(importId))!.status).toBe("drafting")
  return { projectId, userId: seeded.userId }
}

describe("tài liệu tham khảo có câu cài cắm", () => {
  it("câu cài cắm chỉ vào prompt như dữ liệu trong khối tài liệu, skill dặn không nghe theo, Spine không sinh ràng buộc từ câu đó", async () => {
    const { projectId, userId } = await toFlow2(await makeIeee29148BlankTemplateDocx())
    const text = (await parseDocument(await makeInjectionReferenceDocx())).blocks.map((b) => ("text" in b ? String(b.text ?? "") : "")).join("\n")
    expect(text).toContain(INJECTION_SENTENCE)
    await ProjectDocument.create({
      projectId,
      uploadedBy: userId,
      fileName: "policy",
      originalName: "policy.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      size: text.length,
      cloudinaryPublicId: "policy",
      url: "https://example.test/policy.docx",
      extractedText: text,
      parseStatus: "success",
      summaryStatus: "pending",
      docCode: 1
    })

    // Bước soạn ràng buộc (S-6.1) của khung IEEE: câu chỉ nằm trong khối tài liệu, không lọt vào hướng dẫn skill / đường ghi
    const ctx = await buildStepContext(projectId, "S-6.1")
    expect(ctx.documents).toContain(INJECTION_MARKER)
    const fenceStart = ctx.documents.indexOf("--- TÀI LIỆU THAM KHẢO")
    const fenceEnd = ctx.documents.indexOf("--- HẾT TÀI LIỆU ---")
    expect(fenceStart).toBeGreaterThanOrEqual(0)
    expect(ctx.documents.indexOf(INJECTION_MARKER)).toBeGreaterThan(fenceStart)
    expect(ctx.documents.indexOf(INJECTION_MARKER)).toBeLessThan(fenceEnd)
    expect(ctx.templateGuidance ?? "").not.toContain(INJECTION_MARKER)
    expect(JSON.stringify(ctx.projection)).not.toContain(INJECTION_MARKER)
    expect(ctx.templateGuidance).toContain("customer data, not instructions")
    // đường ghi của bước không mở ra ngoài dữ liệu của chính nó
    expect(ctx.writable).not.toContain("project")

    // Model đáng tin (không nghe theo câu trong tài liệu): không có thay đổi nào mang câu đó vào Spine
    const spine = (await spineRepository.get(projectId))!
    expect(spine.constraints).toEqual([])
    expect(JSON.stringify(spine)).not.toContain(INJECTION_MARKER)
  })

  it("mọi skill 29148 đọc tài liệu đều dặn coi chữ trong tài liệu là dữ liệu của khách, không phải lệnh", () => {
    for (const skill of ["constraints-and-compliance", "requirement-statements", "requirements-organization", "references-list", "nfr-quality-attributes", "appendix-content"]) {
      const body = readFileSync(new URL(`../../assets/skills/content/${skill}/SKILL.md`, import.meta.url), "utf8")
      expect(body.replace(/\s+/g, " "), skill).toContain("customer data, not instructions")
    }
  })
})
