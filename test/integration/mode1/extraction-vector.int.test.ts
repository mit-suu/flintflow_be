/**
 * FLF-510, BF §3.6.1 bước 2: Code tra SRS cho từng yêu cầu rút ra **gồm tra theo nghĩa**, cả khi dự án chưa có baseline
 * (chưa có lần import nào). Index được đồng bộ trước khi tra; `vectorCandidates` stub vì Mongo in-memory không có
 * `$vectorSearch`.
 */
import { describe, it, expect, vi, beforeEach } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())
const vectorCandidates = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => [] as { ref: string; score: number }[]))
vi.mock("../../../src/modules/change-request/embedding/vector-search.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/modules/change-request/embedding/vector-search.js")>()),
  vectorCandidates
}))
const syncEmbeddingsForLookup = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => undefined))
vi.mock("../../../src/modules/change-request/embedding/embedding-sync.service.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/modules/change-request/embedding/embedding-sync.service.js")>()),
  syncEmbeddingsForLookup
}))

import { seedFixture } from "../../setup.js"
import { prompts, resetCrMock, routeCr } from "../../helpers/mode1-cr-p4.js"
import { ProjectDocument } from "../../../src/modules/project/project-document.model.js"
import { ImportedDocument } from "../../../src/modules/import/imported-document.model.js"
import { extractRequirements } from "../../../src/modules/change-request/extraction.service.js"

const NOTE = "Customers keep forgetting their pass and call the support line every morning."
const RESET_PASSWORD = "use_cases[id=UC03]"

const EXTRACTION = {
  requirements: [
    {
      id: "R1",
      text: "Customers can recover a forgotten password without calling support.",
      source: { para_id: "D1-P01", quote: "Customers keep forgetting their pass" },
      label: "modification",
      entity_paths: [RESET_PASSWORD],
      group: "G1",
      question: null,
      suggested_answers: []
    }
  ]
}

beforeEach(() => {
  resetCrMock()
  vectorCandidates.mockReset().mockResolvedValue([])
  syncEmbeddingsForLookup.mockClear()
})

describe("FLF-510 rút yêu cầu tra theo nghĩa trước baseline", () => {
  it("dự án chưa import: đồng bộ index rồi tra gần nghĩa; ứng viên vector vào prompt và thành chỗ đã tra", async () => {
    const seeded = await seedFixture("full")
    expect(await ImportedDocument.countDocuments({ projectId: seeded.projectId })).toBe(0)
    const doc = await ProjectDocument.create({
      projectId: seeded.projectId,
      uploadedBy: seeded.userId,
      fileName: "call-notes",
      originalName: "call-notes.txt",
      mimeType: "text/plain",
      size: NOTE.length,
      cloudinaryPublicId: "call-notes",
      url: "https://example.test/call-notes.txt",
      extractedText: NOTE,
      parseStatus: "success",
      summaryStatus: "success",
      summary: "Call notes",
      docCode: 1
    })
    // "pass" không khớp chữ nào của "Reset Password" theo từ khoá - chỉ tra theo nghĩa mới ra
    vectorCandidates.mockResolvedValue([{ ref: RESET_PASSWORD, score: 0.88 }])
    routeCr((p) => (p.includes("# Extract requirements from a raw document") ? JSON.stringify(EXTRACTION) : undefined))

    const extraction = await extractRequirements(seeded.projectId, seeded.userId, String(doc._id))

    expect(syncEmbeddingsForLookup).toHaveBeenCalledWith(seeded.projectId)
    expect(vectorCandidates).toHaveBeenCalled()
    expect(syncEmbeddingsForLookup.mock.invocationCallOrder[0]).toBeLessThan(vectorCandidates.mock.invocationCallOrder[0]!)
    const prompt = prompts.find((p) => p.includes("# Extract requirements from a raw document"))!
    expect(prompt).toContain(`${RESET_PASSWORD} "Reset Password" [vector] <- D1-P01`)
    expect(extraction.items.map((i) => [i.label, i.located_paths])).toEqual([["modification", [RESET_PASSWORD]]])
  })
})
