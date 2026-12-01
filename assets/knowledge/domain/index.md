---
source: FlintFlow BA checklist
topic: domain-checklist
description: Index of the per-domain checklists of functions a system of that kind usually needs
knowledge_index: false
---

# Domain checklists (FLF-509)

One file per business domain: the functions a system of that kind usually needs, written in FlintFlow's own words.
The BA analysis (business-flow principle 10, "Ai kiểm" Tier 3) compares the SRS against the checklist of the project's
domain and raises a yellow flag for a function that is usually needed but missing, with the reason it is usually needed.

Code picks the checklists whose `match` keywords appear in the project's domain, type, name or vision (case and
Vietnamese diacritics ignored). No checklist matches ⇒ no "missing domain function" flag: the analysis never falls back
to generic advice.

Each item reads `trigger ⇒ usually also needed`, so a missing function is only raised when its trigger is in the SRS.

| File | Domain |
| --- | --- |
| `ecommerce.md` | Online selling, shop, marketplace |
| `education.md` | Learning / training management, school, courses |
| `booking.md` | Appointments, reservations, scheduling a service |
| `library.md` | Library, lending, borrowing items |

Load into the knowledge store with
`npm run ingest:knowledge -- --dir assets/knowledge/domain --corpus domain`.
