import { describe, expect, it } from "vitest"
import { makeDocx, p, styled, VI_HEADING_STYLES } from "../docx-ooxml/testing/make-docx.js"
import type { PlannedLayoutEntry } from "./build-base-file.js"
import { composeProfile } from "./compose-profile.js"

const entry = (heading_text: string, level: number, section_id: string): PlannedLayoutEntry => ({
  heading_text,
  level,
  section_id,
  kind: "target",
  new_key: null,
  old_key: null,
  missing: false,
  guidance: null
})

describe("composeProfile — heading con không có trong layout (FLF-514)", () => {
  it("heading con của mục (khung chức năng, Trong phạm vi) đi theo mục đứng trước: mọi heading của file đều có trong heading_map", async () => {
    const buffer = await makeDocx({
      styles: VI_HEADING_STYLES,
      body:
        styled("u1", "1.2 Product Scope") +
        styled("u2", "In scope") +
        p("Scope text") +
        styled("u1", "3.2 Functions") +
        styled("u2", "3.2.1 Login") +
        styled("MyH3", "Function trigger") +
        p("Trigger text") +
        styled("MyH3", "Function description") +
        p("Description text") +
        styled("u2", "3.2.2 Logout") +
        styled("MyH3", "Function trigger") +
        p("Trigger text 2")
    })
    const plan = [entry("1.2 Product Scope", 1, "slot:scope"), entry("3.2 Functions", 1, "group:3"), entry("3.2.1 Login", 2, "function:FN1"), entry("3.2.2 Logout", 2, "function:FN2")]
    const out = await composeProfile({ buffer, plan, needsContent: new Set(), knownColumns: [] })
    expect(out.heading_map.map((h) => [h.heading_text, h.section_id])).toEqual([
      ["1.2 Product Scope", "slot:scope"],
      ["In scope", "slot:scope"],
      ["3.2 Functions", "group:3"],
      ["3.2.1 Login", "function:FN1"],
      ["Function trigger", "function:FN1"],
      ["Function description", "function:FN1"],
      ["3.2.2 Logout", "function:FN2"],
      ["Function trigger", "function:FN2"]
    ])
    // Mọi mục của layout đã gắn được vào file ⇒ không cảnh báo lệch số heading
    expect(out.warnings).toEqual([])
    // Layout chỉ gồm các mục dự kiến, không thêm heading con
    expect(out.layout.map((l) => l.section_id)).toEqual(["slot:scope", "group:3", "function:FN1", "function:FN2"])
  })

  it("mục của layout không gắn được vào file vẫn cảnh báo", async () => {
    const buffer = await makeDocx({ styles: VI_HEADING_STYLES, body: styled("u1", "1 Intro") + p("x") })
    const out = await composeProfile({ buffer, plan: [entry("1 Intro", 1, "fixed:1"), entry("2 Missing", 1, "fixed:2")], needsContent: new Set(), knownColumns: [] })
    expect(out.warnings).toHaveLength(1)
  })
})
