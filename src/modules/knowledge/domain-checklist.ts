/**
 * FLF-509 (business-flow nguyên tắc 10, bảng "Ai kiểm" Tầng 3 phân tích kiểu BA): checklist chức năng thường có theo
 * domain, ở `assets/knowledge/domain/*.md`. Code chọn checklist có từ khoá `match` xuất hiện trong domain / loại / tên /
 * tầm nhìn của dự án (bỏ hoa thường, bỏ dấu, khớp trọn từ). Không khớp checklist nào ⇒ rỗng: phân tích không đoán domain,
 * không khuyên chung chung (luật chất lượng d).
 */

import fs from "node:fs"
import path from "node:path"
import matter from "gray-matter"
import { getAssetsRoot } from "../../config/paths.js"
import type { Spine } from "../spine/spine.types.js"

export const DOMAIN_CHECKLIST_DIR = "domain"

export interface DomainChecklist {
  /** Tên file không đuôi (`ecommerce`). */
  id: string
  /** Tiêu đề của checklist (`Domain checklist - E-commerce`). */
  title: string
  match: string[]
  body: string
}

const fold = (text: string): string =>
  text.toLowerCase().normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/[^a-z0-9]+/g, " ").trim()

let cache: DomainChecklist[] | null = null

/** Mọi checklist domain (bỏ `index.md`), thứ tự theo tên file. */
export const loadDomainChecklists = (): DomainChecklist[] => {
  if (cache) return cache
  const dir = path.join(getAssetsRoot(), "knowledge", DOMAIN_CHECKLIST_DIR)
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "index.md").sort() : []
  cache = files.map((file) => {
    const parsed = matter(fs.readFileSync(path.join(dir, file), "utf-8").replace(/\r\n?/g, "\n"))
    const fm = parsed.data as Record<string, unknown>
    const match = Array.isArray(fm.match) ? fm.match.filter((m): m is string => typeof m === "string" && m.trim() !== "") : []
    return { id: file.replace(/\.md$/, ""), title: typeof fm.section === "string" ? fm.section : file, match, body: parsed.content.trim() }
  })
  return cache
}

/** Chữ dùng để đoán domain: domain, loại, tên, tầm nhìn của dự án. */
const projectText = (project: Pick<Spine["project"], "domain" | "type" | "name" | "vision">): string =>
  ` ${fold([project.domain, project.type, project.name, project.vision].filter(Boolean).join(" "))} `

/** Checklist khớp dự án: có ít nhất một từ khoá `match` xuất hiện như một cụm từ trọn vẹn. */
export const domainChecklistsFor = (
  project: Pick<Spine["project"], "domain" | "type" | "name" | "vision">,
  checklists: readonly DomainChecklist[] = loadDomainChecklists()
): DomainChecklist[] => {
  const text = projectText(project)
  return checklists.filter((c) => c.match.some((m) => fold(m) !== "" && text.includes(` ${fold(m)} `)))
}

/** Khối chữ đưa vào prompt; không khớp ⇒ chuỗi rỗng (skill hiểu là không có checklist, không ra cờ thiếu chức năng). */
export const domainChecklistText = (project: Pick<Spine["project"], "domain" | "type" | "name" | "vision">): string =>
  domainChecklistsFor(project)
    .map((c) => `## ${c.title}\n\n${c.body.replace(/^# .*\n+/, "")}`)
    .join("\n\n")
