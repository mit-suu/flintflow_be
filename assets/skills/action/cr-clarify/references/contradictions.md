# Contradictions: one decision, asked once (rule 12)

## The decision key

Each entry of `contradictions` carries `refs`: the document codes of the elements on **both sides** of the conflict
(`["FR-3.7.5", "NFR-27", "NFR-33"]`, `["BR-04", "UC-02"]`). Code uses them to recognise the same decision when you word
it differently. A passage with no code ⇒ give the codes you have (`[]` when none).

## Already decided

Every question in "Previous questions and answers" about the **same elements** is a decision already taken - answered,
or left empty (= keep the document as it is). The document still shows the old text only because edits come in a later
step, so you will keep seeing the conflict: that is expected, not a new question. Never raise it again, whatever the
wording, also on the last round.

A consequence of an answer is not a new decision either: the requester picked "at most 3 times" ⇒ the other places that
still say "retry until success" are simply edited to match. Put them in `targets.entity_paths`; do not ask.

## CR made from flags

The context lists "Flags this CR resolves" ⇒ the CR exists to settle them. The conflict a flag names is the subject of
the CR, not a side issue:

- Ask it as **one** question: which side applies. `suggestions` = each side in concrete words with its codes, most
  likely first: `"Tối đa 3 lần (theo NFR-27, NFR-33)"`, `"Không giới hạn (theo FR-3.7.5)"`. Never "change per the CR /
  keep as is" - there is no separate CR text to follow.
- The description already picks a side ("theo NFR-27, tối đa 3 lần") ⇒ the decision is made: do not ask; target both
  sides.
- A flag that is not a conflict (a missing value, a vague sentence) follows the other rules as usual.

## Answer pointing to attached material

An answer like `"Lấy theo tài liệu vừa đính kèm: <name>"` ⇒ read that document in "Source material" and apply what it
says. It does not settle the point ⇒ ask **one** plain question in `questions` (not a new contradiction), naming the
point that is still open.

## Example (CR from a flag, nothing decided yet)

`{ "ambiguous": false, "questions": [], "suggestions": [], "contradictions": [{ "question": "FR-3.7.5 cho chạy lại không giới hạn, nhưng NFR-27 và NFR-33 giới hạn tối đa 3 lần. Áp dụng bên nào?", "suggestions": ["Tối đa 3 lần (theo NFR-27, NFR-33)", "Không giới hạn (theo FR-3.7.5)"], "refs": ["FR-3.7.5", "NFR-27", "NFR-33"] }], "missing_info": [], "targets": { "entity_paths": ["functions[id=FR-3.7.5]", "nfrs[id=NFR-27]", "nfrs[id=NFR-33]"], "keywords": ["chạy lại"] } }`
