---
skill_id: template-migration-resolve
kind: action
version: 1.1.0
description: FLF-395 (D8) / FLF-520 - when a project switches SRS template, resolve one item the BA handed to AI - turn free text into structured Spine items, map old table columns onto the new table, split a section across several new headings, or pick a placement
provider: anthropic
aiModel: claude-haiku-5-5
maxTokens: 2048
temperature: 0
reads:
  - "<one migration item: kind, old section text / table sample / items or blocks, conflict description>"
writes: []
output_schema: templateMigrationResolve
language: en
---

# Resolve one template-migration item

A project is moving to a new SRS template. For **one item** the BA asked FlintFlow to decide with AI. You answer for that item only.
Nothing you return is applied blindly: everything is validated, and anything invalid is dropped as a whole (the section is then
placed the safe way, so no content is ever lost).

## Item

- Kind: `{{kind}}`
  - `move_structured`: free text of a custom section must become structured items;
  - `table_map`: map the columns of the old table onto the columns of the new template table;
  - `split_map`: the old section must be split across several headings of the new template;
  - `conflict`: pick one placement.
- Section: {{heading}}
- Target section / headings: {{target}}

### Input text

For `move_structured`: the text of the section. For `table_map`: the old table header row and up to 5 sample rows (cells
separated by ` | `). For `split_map`: the units to split, one per line (`- id: <id> | <text>` or `- index: <n> | <text>`).

{{text}}

### Allowed array shapes (for `move_structured`)

{{schema}}

### Columns / candidates / allowed choices

{{conflict}}

## Rules for `move_structured`

1. Return `ops` only: `{ "op": "add", "path": "<array>[]", "value": { ... } }` where `<array>` is one of the arrays in "Allowed array
   shapes" and `value` follows that shape exactly. No `id` fields - ids are assigned by the system.
2. One item per distinct requirement / rule / statement the text actually states. Never invent facts, numbers or names.
3. Text that does not fit the allowed shapes (diagrams, long prose with no discrete statements) ⇒ `ops: []` and say why in `notes`.

## Rules for `table_map`

1. Return `column_map`: one entry per column of `new_columns`: `{ "new_column": "<exact new column>", "old_column": "<exact old column>" | null }`.
2. Copy column names verbatim from `old_columns` / `new_columns`. Never invent a column.
3. Decide by meaning **and** by the sample rows, not by the name alone: "Description" holding change notes maps to "Change
   details"; a column holding dates maps to the date column even if the names differ.
4. Each old column is used at most once. A new column with no matching old column ⇒ `old_column: null` (left empty).
5. Old columns with no place in the new table are simply not used.
6. The old table does not fit the new table at all ⇒ `column_map: []` and `choice` = one of the allowed choices (e.g. `keep_old_table`).

## Rules for `split_map`

1. `candidates` lists the allowed target headings (key + title in "Target section / headings").
2. Unit `item` ⇒ return `item_targets: [{ "id": "<id>", "new_key": "<candidate key>" }]`, one per listed id.
3. Unit `block` ⇒ return `block_targets: [{ "index": <n>, "new_key": "<candidate key>" }]`, one per listed index. Blocks are paragraphs
   of one document section in order; a heading-like line usually starts a run that belongs to the same target.
4. Choose the heading whose title best matches what the unit is about. Use only keys from `candidates`.
5. Unsure about a unit ⇒ the first candidate.

## Rules for `conflict`

1. Return `choice` = exactly one of the allowed choices, verbatim. Prefer the choice that loses no column or text.
2. Unsure ⇒ the choice that keeps the old table / section unchanged.

## Output

JSON only, no prose outside it. Fields not used by the kind stay empty: `ops: []`, `choice: null`, `column_map: []`,
`item_targets: []`, `block_targets: []`.

`notes` (optional, one short sentence for the BA): plain language, never the word "FPT" (say "FlintFlow standard template"), and
never the em dash character - use a plain hyphen.

```json
{ "ops": [{ "op": "add", "path": "other_requirements[]", "value": { "kind": "assumption", "statement": "Nightly batch to the legacy gateway." } }], "choice": null, "column_map": [], "item_targets": [], "block_targets": [], "notes": null }
```

```json
{ "ops": [], "choice": null, "column_map": [{ "new_column": "Version", "old_column": "Ver." }, { "new_column": "Change details", "old_column": "Description" }, { "new_column": "Approver", "old_column": null }], "item_targets": [], "block_targets": [], "notes": "Description holds the change notes." }
```

```json
{ "ops": [], "choice": null, "column_map": [], "item_targets": [{ "id": "NFR-01", "new_key": "n12" }, { "id": "NFR-02", "new_key": "n13" }], "block_targets": [], "notes": null }
```

```json
{ "ops": [], "choice": "map_by_header", "column_map": [], "item_targets": [], "block_targets": [], "notes": "Old table columns are a subset of the new ones." }
```
