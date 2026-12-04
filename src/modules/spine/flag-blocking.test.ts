import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { blockingFlags, isBlockingFlag, isKeptAiRedFlag, isSuspectedBusinessFlag, keptAiRedFlags } from "./flag-blocking.js"

interface State {
  name: string
  flag: { level: "red" | "yellow"; rule_id: string; lens: string | null; resolved_at: string | null; kept_reason: string | null }
  blocking: boolean
  kept_ai_red: boolean
  suspected: boolean
}

const { states } = JSON.parse(readFileSync(new URL("../../../fixtures/flag-blocking-states.json", import.meta.url), "utf8")) as { states: State[] }

describe("flag-blocking (bảng trạng thái dùng chung BE/FE)", () => {
  it.each(states.map((s) => [s.name, s] as const))("%s", (_name, s) => {
    expect(isBlockingFlag(s.flag)).toBe(s.blocking)
    expect(isKeptAiRedFlag(s.flag)).toBe(s.kept_ai_red)
    expect(isSuspectedBusinessFlag(s.flag)).toBe(s.suspected)
  })

  it("lọc danh sách giữ đúng thứ tự", () => {
    const flags = states.map((s) => s.flag)
    expect(blockingFlags(flags).length).toBe(states.filter((s) => s.blocking).length)
    expect(keptAiRedFlags(flags)).toEqual(states.filter((s) => s.kept_ai_red).map((s) => s.flag))
  })

  it("vàng lens mâu thuẫn bị hạ là nghi sai; vàng do Code thì không", () => {
    expect(isSuspectedBusinessFlag({ level: "yellow", rule_id: "ai_review", lens: "fr_nfr_conflict", resolved_at: null, kept_reason: null })).toBe(true)
    expect(isSuspectedBusinessFlag({ level: "yellow", rule_id: "nfr_no_metric", lens: null, resolved_at: null, kept_reason: null })).toBe(false)
  })
})
