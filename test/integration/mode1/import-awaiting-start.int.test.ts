/**
 * Cờ "chờ Bắt đầu" của dự án import: đọc khung xong `import_state` đã là `extracting` nhưng chưa đọc nội dung, nên danh sách
 * dự án cần `import_awaiting_start` để thẻ ghi "Chờ bắt đầu"; bấm Bắt đầu thì hết cờ. Mongo thật + provider AI giả.
 */
import { describe, it, expect, vi } from "vitest"

vi.mock("../../../src/shared/ai/providers/llm.router.js", async () => (await import("../../helpers/mock-llm.js")).mockLlmRouterModule())

import { importAtExtracting } from "../../helpers/mode1-import-p4.js"
import { startExtraction, waitForExtraction } from "../../../src/modules/import/extract-jobs.js"
import { Project } from "../../../src/modules/project/project.model.js"

const projectOf = async (projectId: string) => (await Project.findById(projectId).select("import_state import_awaiting_start").lean())!

describe("Project.import_awaiting_start", () => {
  it("đọc khung xong ⇒ extracting + chờ Bắt đầu; bấm Bắt đầu ⇒ hết chờ", async () => {
    const ctx = await importAtExtracting()
    expect(await projectOf(ctx.projectId)).toMatchObject({ import_state: "extracting", import_awaiting_start: true })

    await startExtraction(ctx.projectId, ctx.userId, ctx.importId)
    expect((await projectOf(ctx.projectId)).import_awaiting_start).toBe(false)
    await waitForExtraction(ctx.importId)
  })
})
