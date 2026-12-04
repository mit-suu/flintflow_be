import { describe, expect, it } from "vitest"
import { createEmptySpine } from "./spine.repository.js"
import type { Flag, Spine } from "./spine.types.js"
import { conflictQuoteSources, conflictSideChanged, coversQuotes, ruleDigestLines, sameQuote } from "./conflict-quotes.js"

const spineOf = (): Spine => {
  const spine = createEmptySpine({ name: "Booking" })
  spine.roles = [{ id: "R1", name: "Guest", actor_id: "A01" } as never]
  spine.screens = [{ id: "S1", name: "Booking List", feature_id: "F1", description: "", tabs: [] } as never]
  spine.permissions = [{ screen_id: "S1", role_id: "R1", action: "view" } as never, { screen_id: "S1", role_id: "R1", action: "delete" } as never]
  spine.business_rules = [{ id: "BR03", tier: "high", statement: "Free cancellation up to 4 hours before check-in.", source_validation_ids: [] }]
  spine.decisions = [{ id: "D1", topic_key: "k", question: "Q?", answer: "Expired profiles are anonymised, not deleted.", step_id: "S-2", at: "2026-11-25T00:00:00.000Z", superseded_by: null }]
  return spine
}

const flag = (quotes: string[] | undefined): Flag =>
  ({ id: "FL1", level: "red", rule_id: "ai_review", lens: "requirement_conflict", section_id: "fixed:1", message: "m", quotes } as Flag)

describe("conflict-quotes", () => {
  it("nguồn gồm nội dung SRS + dòng bản luật do code ghép, không gồm chữ của cờ", () => {
    const spine = spineOf()
    spine.flags = [{ ...flag(undefined), message: "Only inside a flag message." }]
    const sources = conflictQuoteSources(spine)
    expect(ruleDigestLines(spine)).toContain("- [Permission] role Guest => screen Booking List => view, delete")
    expect(sources.some((s) => s.includes("role Guest => screen Booking List => view, delete"))).toBe(true)
    expect(sources).toContain("Expired profiles are anonymised, not deleted.")
    expect(sources).not.toContain("Only inside a flag message.")
  })

  it("conflictSideChanged: còn ⇒ false, mất một phía ⇒ true, không lưu câu trích ⇒ null", () => {
    const spine = spineOf()
    const f = flag(["Free cancellation up to 4 hours", "anonymised, not deleted"])
    expect(conflictSideChanged(f, conflictQuoteSources(spine))).toBe(false)
    spine.business_rules[0]!.statement = "Free cancellation up to 24 hours before check-in."
    expect(conflictSideChanged(f, conflictQuoteSources(spine))).toBe(true)
    expect(conflictSideChanged(flag(undefined), conflictQuoteSources(spine))).toBeNull()
  })

  it("sameQuote / coversQuotes: trích rộng hẹp khác nhau vẫn là một đoạn; phải phủ đủ mọi phía", () => {
    expect(sameQuote("Free cancellation up to 4 hours.", "“free cancellation up to 4 hours before check-in”")).toBe(true)
    expect(sameQuote("Free cancellation", "Paid cancellation")).toBe(false)
    const f = flag(["Free cancellation up to 4 hours", "anonymised, not deleted"])
    expect(coversQuotes(f, ["free cancellation up to 4 hours before check-in", "Expired profiles are anonymised, not deleted."])).toBe(true)
    expect(coversQuotes(f, ["free cancellation up to 4 hours before check-in"])).toBe(false)
    expect(coversQuotes(flag(undefined), ["x"])).toBe(false)
  })
})
