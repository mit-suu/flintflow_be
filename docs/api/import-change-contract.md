# Import + Change Request API contract (mode 1)

> **Trạng thái:** FLF-171 (plan mode 1, P1 §5.6). **Đã đóng băng 2026-09-18** (nhóm chốt). Từ nay mọi thay đổi phải qua PR nhãn `contract-change` được 4/4 duyệt, và sửa các file zod bên dưới trong cùng PR.
> **Nguồn:** `claude_plan/plan-mode1-import-edit-srs.md` §1–§5, `doc/flintflow-business-flow (1).bpmn` (Flow 1, 3, 4, 5, 6), `doc/actors-and-use-cases.md`.
> **Schema zod:** `src/modules/import/import.dto.ts`, `src/modules/doc-version/doc-version.dto.ts`, `src/modules/change-request/change-request.dto.ts`, `src/modules/project/project.validation.ts`; mã lỗi `src/modules/import/mode1.errors.ts`; đầu ra AI `src/shared/ai/response-parser.ts` (`importExtract`, `findings`, `crClarify`, `crPropose`).
> **Hiện thực:** P2 (BE), P3 (FE). Trước khi P2 merge, FE mock bằng msw theo đúng hình ở đây (`flintflow_fe/mocks/mode1/handlers.ts`).

> **⚠ Mode 1 v2 (FLF-181/182, 2026-09-19):** hướng mode 1 đổi — Spine là nguồn sự thật, workspace như mode 2, step theo template người dùng, CR sau baseline v1. Phần thay đổi hợp đồng ở **§4** (contract-change, chờ 4/4). Các quy ước G2/G3/BR-03 bên dưới được thay theo §4 khi V1–V4 hiện thực xong.

## 0. Quy ước chung

- Giống `pipeline-contract.md` §0: base URL `/api/v1`, Bearer token, envelope `{ data, meta?, error }`. Project không thuộc user trả `404 PROJECT_NOT_FOUND`.
- Mọi endpoint ở đây chỉ dùng cho project `mode = "import"`. Gọi trên project mode khác trả `409 PROJECT_MODE_MISMATCH` `{ mode, expected: "import" }`.
- **Nguồn sự thật là file .docx + bảng block** (G2). Spine chỉ là chỉ mục: request nào ghi Spine (finalize, quyết định group cuối, release) thì mang `base_version` như pipeline.
- **Neo block** (G3): mỗi block có `block_id` ổn định (`B0001`…), neo bằng bookmark ẩn `_ff_<block_id>` trong file lưu, neo phụ `w14:paraId`, dự phòng `text_hash` + `heading_path`.
- **Version tài liệu** (G4): import `0.1` (project cũ: `0.0`); mỗi CR ghi xong lên minor (`0.2`, `0.3`…); release lên major (`1.0`, `2.0`…). Khác `v1.N` của mode 2.
- **BR-03:** khi đã có baseline v0 thì mọi sửa phải qua CR. Ở project mode 1, chat ra lệnh sửa, `POST /changes`, `POST /reconcile` và `POST /undo` đều trả `409 CHANGE_REQUIRES_CR` (G9). Mode 1 v3 (§4.8): không tự tạo CR, không chạy step, không ký baseline v1, không waive cờ.
- **Gọi AI** (Flow 4/5): giữ credit trước, quyết toán sau. Lỗi AI thì tự retry 2 lần; vẫn lỗi thì hoàn credit và đặt `paused: { reason: "resume_later" }`. Hết credit thì đặt `paused: { reason: "credits" }`. Người dùng bấm Dừng lúc đang đọc nội dung (#10b) ⇒ `paused: { reason: "user" }`. Resume qua endpoint `…/resume`. `step_id` trong usage (UC-79): `I-4:<section_id>`, `I-1.11:<n>` (lô thứ n của 1.11) và `I-1.11:cross` (lượt kiểm chéo giữa các section) — bản ghi cũ `I-1.11` là lượt đơn trước map-reduce, `C-2:<cr_id>`, `C-4:<cr_id>`, `C-5:<cr_id>`.

### 0.1 Máy trạng thái import (`import.state.ts`)

```
uploaded ─┬─ preflight_rejected
          └─ parsing ─► extracting ─► baselining ─┬─► checking ─► gap_review ─► delivered | change_requested
                                                  └─► incomplete            (FLF-336: chế độ 3/4, thiếu mục)
delivered ─► change_requested
incomplete ─► baselining | drafting ─► delivered      (FLF-278: chế độ 3 sang Luồng 2 — dự án chạy pipeline tạo mới; ký baseline 1.0 ⇒ delivered)
```

**FLF-343 — chế độ 1 chạy một mạch.** Upload (#2) ⇒ preflight ⇒ tách file + khớp mẫu ngay (tất định, không AI) ⇒ import ở
`extracting` **chưa chạy** = điểm dừng duy nhất: màn báo credit một lần (#4 `credit_estimate` gồm I-4 + kiểm tra AI) kèm câu hỏi
"đây là bản mới nhất" (file không stamp, không phải mẫu tổ chức — `confirmed_latest_at = null`). Nút Bắt đầu = #6 với
`confirm_latest: true` ⇒ I-4 ⇒ (job nối tiếp) finalize với `base_version` do server tính + Record of Changes đọc từ file ⇒ baseline
0.1 ⇒ 1.11–1.12 ⇒ `gap_review` — FE vào thẳng trang tạo CR (`?panel=cr`), gap report vẫn mở từ popup. Không dừng ở
`awaiting_latest_confirm` / `mapping_review` / `fields_review` / nút tạo baseline: mapping độ tin < 0.8 tự nhận (`auto_confirmed`,
giữ độ tin), field độ tin < 0.7 / đọc từ ảnh vào baseline — mỗi chỗ một cờ vàng **Cần xem** (`rule_id = import_needs_review`,
`target_id` = đường dẫn field `actors[id=A01].kind` hoặc block heading / bảng), đóng bằng CR như cờ vàng khác. Chế độ 3/4 vẫn dừng
ở `incomplete`. Re-upload file stamp của chính dự án sau baseline vẫn đi #11 (diff). Các trạng thái `awaiting_latest_confirm`,
`mapping_review`, `fields_review` chỉ còn ở bản ghi cũ: #6 đưa `awaiting_latest_confirm` (kèm `confirm_latest`) và `mapping_review`
(tự nhận) về luồng một mạch; #10 đưa `fields_review` và `baselining` chưa có mốc sang finalize một mạch.

`paused` chỉ đặt được ở `extracting` và `checking`, và ở `baselining` khi job finalize chạy nền lỗi / mất (chỉ `resume_later`, §4.16). Chuyển trạng thái sai trả `409 IMPORT_INVALID_STATE` `{ status, to, allowed }`.

### 0.2 Máy trạng thái change request (`change-request.state.ts`)

```
draft ─► clarifying ⇄ awaiting_answers
clarifying ─► impact_review ─► proposing ─► verifying ─┬─► ready_to_submit ─► in_review ─┬─► written
                                                      ├─► proposing (AI làm lại, ≤ 2)  ├─► proposing (revise)
                                                      └─► manual_fix ─► verifying      └─► rejected (close)
ready_to_submit ─► verifying (sửa đề xuất sau khi đã đạt)
written ─► released (FLF-466: bản phát hành liệt kê CR; không quay lại; `written` và `released` đều là đã xong, không tính CR mở)
mọi trạng thái chưa kết thúc ─► cancelled
```

- `paused` chỉ đặt được ở `clarifying`, `proposing`, `verifying`.
- CR giữ khoá block từ `impact_review` tới `in_review`. Group bị từ chối được mở khoá ngay; mọi khoá được mở khi CR `written`, `released`, `rejected` hoặc `cancelled`.
- Làm rõ tối đa 3 vòng. Chuyển trạng thái sai trả `409 CR_INVALID_TRANSITION`.

### 0.3 Lỗi riêng mode 1 (`mode1.errors.ts`)

| HTTP | `code` | Khi | `meta` |
| --- | --- | --- | --- |
| 400 | `CR_SOURCE_REQUIRED` | Tạo CR thiếu `source` hoặc `requester` | — |
| 404 | `IMPORT_NOT_FOUND` · `DOC_VERSION_NOT_FOUND` · `CR_NOT_FOUND` · `CR_LOCATION_NOT_FOUND` · `CR_GROUP_NOT_FOUND` | Không tồn tại / không thuộc project | — |
| 409 | `PROJECT_MODE_MISMATCH` | Gọi API mode 1 trên project mode khác | `{ mode, expected }` |
| 409 | `IMPORT_NEEDS_LATEST_CONFIRM` | Gọi bước sau khi file không có stamp mà user chưa xác nhận "bản mới nhất" (1.3) | `{ import_id }` |
| 409 | `IMPORT_INVALID_STATE` | Hành động không hợp lệ với trạng thái import hiện tại | `{ status, to, allowed[] }` |
| 409 | `CR_REQUIRES_BASELINE` | Tạo CR khi chưa có baseline v0 | — |
| 409 | `CR_INVALID_TRANSITION` | Hành động không hợp lệ với trạng thái CR | `{ status, to, allowed[] }` |
| 409 | `PATH_LOCKED` (FLF-186, thay `BLOCK_LOCKED`) | CR cần khoá phần tử Spine đang bị CR khác giữ (3.5), hoặc sửa tay vị trí không thuộc CR | `{ locked: [{ path, cr_id }] }` |
| 409 | `CR_NO_OWNER_STEP` | 3.9 sửa trong step sở hữu (§4.9) cho vị trí thuộc mục riêng (`custom:*`) | `{ location_id }` |
| 409 | `CR_LOCATION_UNCONCLUDED` | Nộp CR khi còn vị trí chưa có kết luận | `{ location_ids[] }` |
| 409 | `CR_VALUE_CHANGED` (FLF-186, thay `CR_OLD_TEXT_MISMATCH`) | Giá trị phần tử tại `path` đã đổi so với `proposal.old_text` (verify hoặc ghi) | `{ location_id, path }` |
| 409 | `CHANGE_REQUIRES_CR` | Chat sửa / `POST /changes` / `POST /reconcile` / `POST /undo` ở project mode 1 đã có baseline v0 (§4.8) | `{ prefill: { title, description, source?: { kind, ref } } }` — nội dung điền sẵn cho form 3.1; BE không tạo CR |
| 409 | `MODE1_NO_STEPS` · `MODE1_NO_SIGNOFF` · `MODE1_NO_WAIVE` | Project mode 1: chạy step / trả lời step / gate / resume pipeline / `PATCH step-plan` · `POST /baseline` · waive cờ (§4.8) | — |
| 422 | `IMPORT_FILE_REJECTED` | Preflight từ chối file (1.2); bản ghi import vẫn được tạo với `status = preflight_rejected` | `{ import_id, issues[] }` |
| 422 | `IMPORT_STAMP_FOREIGN_PROJECT` | File mang stamp của project khác | `{ stamp }` |
| 422 | `IMPORT_REUPLOAD_NO_STAMP` | Không còn trả từ FLF-457 (file không dấu version so theo nội dung, `no_stamp: true`); giữ mã cho client cũ | — |
| 422 | `RELEASE_RED_FLAGS_OPEN` | Release khi còn cờ đỏ (BR-04, mode 1 không waive) | `{ flags[] }` |

Mã chung vẫn dùng như pipeline: `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `402 INSUFFICIENT_CREDIT` (`{ required, balance }`), `404 PROJECT_NOT_FOUND`, `409 SPINE_VERSION_CONFLICT`, `501 NOT_IMPLEMENTED`.

`issues[]` của preflight là `{ code, message, location? }`, với `code` ∈ `NOT_DOCX`, `CORRUPT_ZIP`, `LEGACY_DOC`, `FILE_ENCRYPTED`, `FILE_TOO_LARGE`, `EMPTY_DOCUMENT`, `FOREIGN_TRACK_CHANGE`, `FOREIGN_COMMENT`, **`NOT_SRS`** (FLF-331: Code không thấy dấu hiệu SRS / mẫu SRS — CV, hoá đơn, test plan, biên bản họp…; `message` nêu lý do ngắn; 0 credit). `preflight.document_kind` (`{ kind: srs | srs_template | not_srs | unknown, confidence 0–1, signals[], reasons[] }`, `null` với bản ghi cũ hoặc file mang dấu version FlintFlow): `unknown` ⇒ vẫn nhận, FE cảnh báo ở bước xác nhận 1.5; mẫu SRS trống (chỉ heading + chữ hướng dẫn) là `srs_template`, vẫn nhận. Loại file nhận theo magic bytes, không theo đuôi (spike P0 §4.6). Track Changes/comment có author **bắt đầu bằng mã CR** (`CR_AUTHOR_PATTERN` = `^CR-\d{3,}` theo sau là hết chuỗi, khoảng trắng, `(` hoặc `:`) được chấp nhận: bản nháp CR mang tác giả `CR-012 (Tên BA)` (FLF-466); `CR-1`, `CR-0123abc`, `Lan (CR-012)` vẫn là tác giả lạ.

## 1. Endpoint

| # | Method + path | UC / nút | Request | Response `data` | Lỗi riêng |
| --- | --- | --- | --- | --- | --- |
| 1 | `POST /projects` | UC-13, UC-16 | `{ name, domain?, has_srs_file?, complete_to_standard?, source?, has_required_template?, mode?, folderId?, documentLanguage? }` — **Hộp Tạo dự án hai ô (FLF-388)**: client gửi `has_srs_file` (+ `complete_to_standard` khi có file — ô "Bổ sung các mục còn thiếu theo mẫu chuẩn FlintFlow"); có `has_srs_file` thì `source` / `has_required_template` / `mode` bị bỏ qua: không SRS ⇒ `fpt` (`start_kind = new`); có SRS ⇒ `import` + `start_kind = existing` + `template_intent = fixed` (giữ khung file), tick ⇒ `free` (đích = mẫu chuẩn FlintFlow). **FLF-335** (client trước FLF-388) (business-flow §1): client gửi `source` ∈ `new \| existing` (+ `has_required_template` khi `new`), **không gửi `mode`** — Code suy ra: mới · không mẫu ⇒ `fpt`; mới · có mẫu bắt buộc ⇒ `import` + `template_intent = fixed`; có sẵn ⇒ `import` (ý định hỏi ở #2). Client cũ gửi `mode` (mặc định `fpt`) vẫn chạy: `customer_template` quy về mới · có mẫu bắt buộc (không còn 501). `documentLanguage` ∈ `vi \| en` (FLF-265): thiếu ⇒ `User.locale` ⇒ `en`; dự án tải file lên bỏ qua (ngôn ngữ theo file) | `Project` (thêm `mode`, `start_kind`, `has_required_template`, `template_intent`, `import_state`, `documentLanguage?`; dự án cũ `start_kind: null`) | `VALIDATION_ERROR` |
| 1a | `PATCH /projects/:id/document-language` | UC-13 | `UpdateDocumentLanguageSchema` `{ documentLanguage: vi \| en }` (strict) — chỉ Lead/Analyst; không đổi Spine, nội dung đã có dịch qua `pipeline-contract.md` #26–#27 (FLF-265) | `Project` | `VALIDATION_ERROR`, `403 ORG_ROLE_FORBIDDEN` (Viewer), `409 DOCUMENT_LANGUAGE_LOCKED` (mode `import`: ngôn ngữ theo file) |
| 1b | `PATCH /projects/:id/erd-notation` | UC-13 | `UpdateErdNotationSchema` `{ erdNotation: chen \| crowsfoot \| idef1x }` (strict) — chỉ Lead/Analyst (cả dự án mode import); không đổi Spine. Đổi sang ký pháp khác ⇒ ERD đã vẽ (§3.1.5) được vẽ lại ngay bằng ký pháp mới (cùng `diagrams[]` id, `source_hash` mới); chọn lại ký pháp đang dùng ⇒ không vẽ lại. Vẽ lại đụng `SPINE_VERSION_CONFLICT` (bước pipeline đang ghi Spine xen giữa) thì tự thử lại tối đa 3 lần (FLF-477, `redrawWithRetry`); ký pháp vẫn được lưu dù vẽ lại thế nào | `Project` (có `erdNotation`); `meta.erdRedraw: "done" \| "skipped" \| "pending"` (FLF-477, thêm trường) — `pending` = vẫn chưa vẽ lại được sau khi thử lại, FE nên báo người dùng | `VALIDATION_ERROR`, `403 ORG_ROLE_FORBIDDEN` (Viewer), `404 PROJECT_NOT_FOUND` |
| 1b2 | `PATCH /projects/:id/sequence-level` | UC-13 | `UpdateSequenceLevelSchema` `{ sequenceLevel: system \| component }` (strict) — chỉ Lead/Analyst; không đổi Spine (FLF-418, cùng cách làm với #1b). Đổi sang mức khác ⇒ Sequence Diagram đã vẽ (§3.x.y) được vẽ lại ngay (cần PlantUML server); chọn lại mức đang dùng ⇒ không vẽ lại. Vẽ lại lỗi chỉ ghi log, mức vẫn được lưu | `Project` (có `sequenceLevel`) | `VALIDATION_ERROR`, `403 ORG_ROLE_FORBIDDEN` (Viewer), `404 PROJECT_NOT_FOUND` |
| 1c | `PATCH /projects/:id/screen-theme` | UC-13 | `UpdateScreenThemeSchema` `{ primaryColor?: #RRGGBB \| null, domain?: string \| null, platforms?: (web \| mobile)[] \| null }` (strict, ít nhất một field) - chỉ Lead/Analyst (cả dự án mode import); không đổi Spine. `domain` nhận hostname hoặc URL (chuẩn hoá thành hostname), rỗng ⇒ `null`; `platforms` ≥ 1, không trùng; `null` = về mặc định (màu `#3F5591`, thanh địa chỉ chỉ hiện đường dẫn, nền tảng suy từ `spine.project.form_factor`). Theme nằm trong hash hình Screen Layout ⇒ mockup đã vẽ được vẽ lại từ spec đã lưu trong `<metadata>` của SVG: **không gọi AI, không trừ credit** | `Project` (có `screenTheme`) | `VALIDATION_ERROR`, `403 ORG_ROLE_FORBIDDEN` (Viewer), `404 PROJECT_NOT_FOUND` |
| 1d | `GET /projects/:id/screen-mockups` · `POST` · `DELETE` · `GET …/run` · `POST …/run/cancel` · `GET …/:screenId/original` | §3.x.y Screen Layout (dự án import có ảnh gốc) | GET không `mode` ⇒ tóm tắt; GET `?mode=system\|original&scope=screen\|all&screen_id?` ⇒ ước tính (không gọi model). POST `RunScreenMockupsSchema` `{ mode, scope, screen_id? \| screen_ids? }` (strict; `scope = screen` cần một trong hai) - Lead/Analyst, kiểm credit **trước** khi chạy, chạy nền (một lượt mỗi dự án), màn đã đúng kiểu bỏ qua, màn đã vẽ đúng kiểu nhưng đang tắt ⇒ bật lại 0 credit. DELETE `DisableScreenMockupsSchema` `{ scope, screen_id? }` - dùng lại ảnh gốc, giữ hình đã vẽ. `…/run/cancel`: màn đang vẽ vẽ nốt, màn còn lại không vẽ, không trừ credit. `…/original`: ảnh PNG / JPEG của file import | Tóm tắt `{ with_original, using_mockup, screens[{ screen_id, mode, enabled, image_indexes }], originals[{ screen_id, section_id, name }] }`; ước tính `{ screens, ai_calls, credits, reenable, groups: { draw[], reenable[], skip[] } }`; POST `202` + tiến độ = GET `…/run` `{ run_id, status: running \| done \| cancelled \| interrupted, stopping, total, completed, done[], failed[{ screen_id, reason }], fell_back_to_system[], pending[], suggested_color }` (`null` khi chưa từng chạy); DELETE `{ disabled[] }` | `VALIDATION_ERROR`, `400 SCREEN_HAS_NO_ORIGINAL`, `402 INSUFFICIENT_CREDITS` (`meta: { required, available }`, không màn nào được vẽ), `409 SCREEN_MOCKUP_RUNNING`, `503 SCREEN_MOCKUP_QUEUE_UNAVAILABLE` (hàng đợi nền không phản hồi, lượt bị huỷ, không màn nào đổi), `403 ORG_ROLE_FORBIDDEN` (Viewer, các lệnh ghi), `404 PROJECT_NOT_FOUND` \| `SCREEN_NOT_FOUND`; `…/original` không có ảnh / ảnh EMF ⇒ `404 SCREEN_HAS_NO_ORIGINAL` |
| 2 | `POST /projects/:id/import` | UC-20, 1.1–1.2 | multipart, field `file` (.docx ≤ 40MB; quá cỡ ⇒ preflight `FILE_TOO_LARGE`, quá gấp đôi ⇒ `413 FILE_TOO_LARGE` `meta: { max_mb }`) — **FLF-388:** ý định luôn lấy từ `Project.template_intent` (chốt ở hộp Tạo dự án), ghi vào `import.intent`; field text `intent` của client cũ vẫn parse được nhưng **bị bỏ qua**. Dự án không có ý định (tạo trước FLF-335) ⇒ `free`, Project giữ trống ⇒ không qua bước so cấu trúc đích | `importStateResponseSchema` (`import.intent`) | `IMPORT_FILE_REJECTED`, `IMPORT_STAMP_FOREIGN_PROJECT`, `IMPORT_INVALID_STATE` (đã có baseline, hoặc FLF-457: bản DRAFT của chính dự án khi đã có nội dung đang soạn ⇒ dùng `/reupload`) |
| 2p | `POST /projects/precheck-docx` | §3.6 (D6) | multipart, field `file` (giới hạn như #2); Lead / Analyst; không cần dự án, **không lưu file**, không gọi AI | `{ looks_like_srs, srs_suggestion, stamp: { project_id } | null }` - **FLF-409:** `srs_suggestion` `strong` | `possible` | `none` (spec `uc-reference-misdetected-as-srs.md` §3.2: `strong` cần dấu version, tiêu đề SRS hoặc đủ hình thức SRS - chương lớn, heading nhiều cấp, lịch sử thay đổi, mục lục; có dấu hiệu loại tài liệu khác ⇒ `none`), `looks_like_srs` = `strong`. **FLF-388:** file ở ô Tài liệu tham khảo của hộp Tạo dự án có trông như SRS không (dấu version FlintFlow, hoặc `document_kind` của preflight I-1 là `srs` / `srs_template`); không phải .docx ⇒ `looks_like_srs: false`. Chỉ để FE gợi ý, không chặn. `POST /projects/:id/documents` trả thêm `precheck` cùng khuôn + `heading_overlap` (0–1, tỉ lệ heading của file trùng heading SRS đã tải của dự án - chỉ khi dự án đã có SRS; `null` nếu kiểm lỗi) | `FILE_REQUIRED`, `413 FILE_TOO_LARGE` |
| 3 | `POST /projects/:id/import/confirm-latest` | 1.3 | `confirmLatestRequestSchema` — **FLF-343: chỉ bản ghi cũ** ở `awaiting_latest_confirm`; file mới trả lời câu hỏi cùng #6 (`confirm_latest`) | `importStateResponseSchema` | `IMPORT_INVALID_STATE` |
| 4 | `GET /projects/:id/import` | UC-19 | — | `getImportResponseSchema` (FLF-336: `target_structure` — bản đồ mục ⇒ cấu trúc đích + `resolved_mode`). **FLF-388 — màn đọc khung:** `structure_preview` `{ summary: { present, missing, out_of_scope, kind: written | template }, sections[{ section_id, title, status, order }], resolved_mode, intent, computed_at }` — cấu trúc đích sơ bộ tính bằng Code ngay lúc upload (không gọi AI, không giữ credit), `sections` theo thứ tự heading trong file (mục của mẫu chuẩn mà file không có xếp cuối). `kind = template` khi dưới 20% mục của file có nội dung (khung mẫu): với `fixed` mọi mục của mẫu là `missing`, luôn chế độ 3, không trích nội dung (thay điều kiện "dự án mới + mẫu bắt buộc" của FLF-378). `import.structure_changes` `[{ section_id, title, from, to }]` (đọc được cả khi dự án đã sang Luồng 2 — `mode = fpt`, `import_state = drafting`; mode khác vẫn `PROJECT_MODE_MISMATCH`) — mục mà I-5 cuối khác bản sơ bộ (`absent` = không có ở một bên); rỗng ⇒ khớp, `null` ⇒ chưa finalize / import trước FLF-388 | — |
| 5 | `PATCH /projects/:id/import/mapping` | UC-21, 1.7 | `mappingPatchRequestSchema` — **FLF-343: chỉ bản ghi cũ** ở `mapping_review` | `importStateResponseSchema` | `IMPORT_INVALID_STATE`, `IMPORT_NEEDS_LATEST_CONFIRM` |
| 5b | `PATCH /projects/:id/import/drop-text` | 1.4 | `dropTextRequestSchema` `{ import_id, keys: string[] }` (FLF-412) — cả tập vùng heading (`text_sections[].key` của #4) chọn **Bỏ chữ** trước Bắt đầu; khoá lạ bị bỏ qua. Chỉ ghi lựa chọn + tính lại `structure_preview`, không đổi file. Bấm Bắt đầu (#6) ⇒ file được viết lại (vùng bỏ chữ chỉ còn heading, chữ hướng dẫn, hàng tiêu đề bảng + một hàng trống; heading phần tử bên trong bị bỏ; mục BA tự đặt ở dự án `free` bỏ cả heading) rồi tách lại. Dự án tạo từ mẫu tổ chức (#8c) mặc định bỏ chữ mọi vùng | `{ import }`; `409 IMPORT_INVALID_STATE` khi đã Bắt đầu |
| 6 | `POST /projects/:id/import/extract` | 1.8 | `extractRequestSchema` `{ import_id, confirm_latest? }` — FLF-343: nút Bắt đầu; `confirm_latest: true` bắt buộc khi file chưa xác nhận bản mới nhất | `extractResponseSchema` — **trả ngay** (`status = extracting`, `paused = null`), chạy nền một mạch I-4 ⇒ finalize ⇒ 1.11–1.12; FE poll #4 tới `gap_review` / `incomplete` hoặc có `paused` | `IMPORT_INVALID_STATE`, `IMPORT_NEEDS_LATEST_CONFIRM` (bỏ tick "bản mới nhất" — import không chạy) |
| 7 | ~~`PATCH /projects/:id/import/fields`~~ | - | **Đã bỏ (FLF-508)**: không còn bước xác nhận sau I-4 (BF §3.1); bản ghi cũ `fields_review` đi tiếp qua #10 | - | - |
| 8 | `POST /projects/:id/import/finalize` | 1.10–1.12 | `finalizeRequestSchema` (+ `complete?: boolean` — FLF-336). **FLF-343:** chế độ 1 không gọi #8 — job finalize nối tiếp I-4 tự lấy `base_version` = Spine hiện tại trên server (không có 409), Record of Changes đọc từ file; #8 chỉ còn cho `incomplete` ⇒ "Hoàn thiện" (`complete: true`) và bản ghi cũ ở `baselining`, khi đó `base_version` của client vẫn được kiểm | `finalizeResponseSchema` — **trả ngay** (`status = baselining`, `baseline: null`, `flags: null`), finalize + 1.11–1.12 chạy nền; FE poll #4 tới `gap_review` hoặc có `paused` (§4.16). **FLF-336 I-5**: trước khi chụp v0, Code so bố cục file với cấu trúc đích (`Project.template_intent` `free` ⇒ mẫu chuẩn FlintFlow tối thiểu, `fixed` ⇒ chính heading của mẫu); còn mục thiếu ⇒ dừng ở `incomplete` (**không có v0**), #4 trả `target_structure` (`resolved_mode` 3 / 4). Từ `incomplete` gọi lại #8 với `complete: true` ⇒ chạy lại từ mốc và tạo v0 như cũ (lát 1 — vòng rà soát + Luồng 2 cho phần thiếu là lát sau); thiếu `complete` ⇒ `IMPORT_INVALID_STATE` | `IMPORT_INVALID_STATE`; `SPINE_VERSION_CONFLICT` chỉ khi gọi tay (#8) với `base_version` cũ | **FLF-388 (D4):** từ `incomplete` **không còn "Hoàn thiện"** — mọi lần gọi #8 ở `incomplete` (kể cả `complete: true`) ⇒ `IMPORT_INVALID_STATE`; file thiếu cấu trúc đích không bao giờ thành bản gốc 0.1. Giữ khung (`fixed`) còn thiếu ⇒ finalize **tự** sang Luồng 2 (`incomplete → drafting`, `Project.mode = fpt`) ngay sau I-5: khung mẫu ⇒ mọi mục của mẫu chờ soạn; SRS đã viết ⇒ chỉ bước sở hữu mục thiếu chờ soạn, bước sở hữu mục khách đã viết giữ chốt (kể cả bước lúc import chưa trích được dữ liệu ⇒ chốt luôn), Spine lúc vào Luồng 2 lưu làm mốc để bản in giữ nguyên văn file gốc cho mục chưa đổi. Bổ sung theo mẫu chuẩn (`free`, chế độ 4) còn thiếu ⇒ dừng `incomplete` (gap report + DRAFT tải được).
| 9 | `GET /projects/:id/gap-report?format=json\|docx` | UC-23, 1.13 | `gapReportQuerySchema` | `gapReportSchema` (FLF-336: thêm `target_structure`); `docx` trả file, không bọc envelope. Có từ `incomplete` (FE tải ở workspace). **FLF-388:** ở `mapping_review` / `extracting` mà hồ sơ có `structure_preview` ⇒ báo cáo **sơ bộ** (`preliminary: true`, chưa có cờ, bản đồ mục từ màn đọc khung; `docx` có dòng "Báo cáo sơ bộ"); tải không đổi trạng thái import | `IMPORT_INVALID_STATE` (chưa tới `incomplete` / `gap_review` và không có bản sơ bộ) |
| 10 | `POST /projects/:id/import/resume` | UC-61, UC-75 | `importResumeRequestSchema` | `extractResponseSchema` — **trả ngay**, chạy nền: `extracting` như #6 (rồi nối tiếp tới `gap_review`); `baselining` (đã từng finalize, job lỗi / mất) ⇒ chạy lại finalize; `baselining` chưa có mốc / bản ghi cũ `fields_review` ⇒ áp phân loại chữ hướng dẫn của AI rồi finalize một mạch (FLF-343, FLF-508); `checking` ⇒ 1.11–1.12 (§4.16) | `IMPORT_INVALID_STATE`, `IMPORT_NEEDS_LATEST_CONFIRM` |
| 10b | `POST /projects/:id/import/pause` | FLF-388 | `importResumeRequestSchema` `{ import_id }` | `extractResponseSchema` — chỉ ở `extracting` đã bấm Bắt đầu (có `extract_cursor` hoặc job đang chạy): đặt `paused: { reason: "user" }`. Job I-4 dừng trước lượt AI kế tiếp (lượt đang gọi dở chạy xong, đã giữ credit) — không sang mục mới, không gọi thêm lượt; mục nhiều lượt giữ `partial` như dừng vì lỗi. Đã dừng (bất kỳ lý do) ⇒ trả nguyên trạng. Tiếp tục qua #10 (đi tiếp từ `extract_cursor`) | `IMPORT_INVALID_STATE` (không ở `extracting` / `checking`, hoặc `extracting` chưa bắt đầu). FLF-454: cũng nhận `checking` (bước kiểm tra AI 1.9): lô chưa mở không gọi AI, không trừ credit; lô đã trừ và ghi giữ nguyên (#10 không chạy lại) |
| 11 | `POST /projects/:id/reupload` | UC-24, 1.4 | multipart như #2 | `reuploadDiffDtoSchema` — **không** tạo version. **FLF-457:** nhận cả dự án đang soạn (`mode = fpt`, chưa baseline) ⇒ so với nội dung đang soạn (`against_version = "DRAFT"`, `before_baseline: true`) | `IMPORT_FILE_REJECTED`, `IMPORT_STAMP_FOREIGN_PROJECT`, `IMPORT_INVALID_STATE` (mode 1 chưa có bản gốc) |
| 12 | `GET /projects/:id/versions` | UC-54 | — | `DocVersion[]` (`project_code`, `system_change`, `tracked_unavailable_reason`, `other_language_available`), mới nhất trước; Viewer chỉ thấy bản ổn định (`imported` + `x.0`) | — |
| 13 | `GET /projects/:id/versions/:v/blocks` | UC-54 | — | `DocBlock[]` theo thứ tự tài liệu; bản draft có `revisions[]` | `DOC_VERSION_NOT_FOUND` (kể cả Viewer hỏi bản nháp) |
| 14 | `GET /projects/:id/versions/:v/download?variant=auto\|tracked&format=docx\|pdf&lang=vi\|en` | UC-57 | `downloadQuerySchema` | file `.docx`: release ⇒ bản sạch (`tracked` cho bản Track Changes so với bản ổn định trước); draft ⇒ Track Changes + watermark DRAFT. Tên file mang mã dự án (`<tên>_<mã>_v2.0.docx`, `<tên>_<mã>_v1.3.docx`, `<tên>_<mã>_v0.1.docx`, `…_tracked.docx`, `…_original.docx`); `format=pdf` (FLF-316) chuyển qua Gotenberg; `variant=original` chỉ có `.docx`; `lang` (FLF-334 B) | `DOC_VERSION_NOT_FOUND`, `403 ORG_ROLE_FORBIDDEN` (Viewer tải bản nháp), `503 PDF_EXPORT_UNAVAILABLE`, `409 TRANSLATION_INCOMPLETE`, `409 SNAPSHOT_UNAVAILABLE`, `409 DOCUMENT_LANGUAGE_UNAVAILABLE`, `400 VALIDATION_ERROR` (`variant` tracked/original + `lang` khác) |
| 15 | `GET /projects/:id/versions/compare?from=&to=` | UC-55 | `compareQuerySchema` | `compareResponseSchema` | `DOC_VERSION_NOT_FOUND`, `VALIDATION_ERROR` |
| 16 | `POST /projects/:id/change-requests` | UC-48, 3.1 | (FLF-338: `source.kind` thêm `reference_document`) `createChangeRequestSchema` (UC-49: `comment_id?` `CM-nnn` — tạo CR từ comment còn mở, cần `source.kind = viewer_comment`; tạo xong comment thành `converted` + `cr_id`, báo tác giả comment; FLF-445: `flag_ids?: string[]` 1-50 id cờ mở của project — CR sửa nhóm cờ đó, phần tử của từng cờ (không có thì mục của cờ) thành đích C-3 trong `seed.targets`, C-2 không thêm từ khoá; FLF-519: có `flag_ids` thì `description` được để trống / bỏ, server lấy nội dung các cờ làm mô tả, C-2 đọc cờ trong prompt) | `changeRequestDetailSchema` (`status = draft`) | `CR_SOURCE_REQUIRED`, `CR_REQUIRES_BASELINE`, `PACKAGE_PENDING`; với `comment_id`: `400 VALIDATION_ERROR` (nguồn khác `viewer_comment`), `404 COMMENT_NOT_FOUND`, `409 COMMENT_NOT_OPEN`; với `flag_ids`: `404 FLAG_NOT_FOUND` (id không có trong Spine của project), `400 FLAG_NOT_OPEN` (cờ đã đóng / giữ nguyên / bỏ qua, `meta.flag_ids`), `409 CR_OWN_OPEN` (người tạo đã có CR chưa xong ở dự án này, `meta { cr_id, title }`; kiểm sau `PACKAGE_PENDING` / `CR_REQUIRES_BASELINE`). Nhóm cờ không còn giới hạn 80 phần tử |
| 17 | `GET /projects/:id/change-requests?status=` | UC-48 | `listChangeRequestsQuerySchema` | `ChangeRequest[]`, mới nhất trước | — |
| 18 | `GET /projects/:id/change-requests/:crId` | UC-48 | — | `changeRequestDetailSchema` | `CR_NOT_FOUND` |
| 19 | `POST …/:crId/clarify` | UC-49, 3.2 | `{}` | `changeRequestDetailSchema` (`awaiting_answers` kèm `pending_questions`, hoặc `impact_review`) | `CR_INVALID_TRANSITION`, `INSUFFICIENT_CREDIT` |
| 20 | `POST …/:crId/answers` | UC-49, 3.3 | `answersRequestSchema` | `changeRequestDetailSchema` (chạy lại C-2) | `CR_INVALID_TRANSITION`, `VALIDATION_ERROR` (số câu trả lời ≠ số câu hỏi) |
| 21 | `POST …/:crId/impact` | UC-50, 3.4–3.5 | `{}` | `changeRequestDetailSchema` (`locations[]`, phần tử đã khoá) | `PATH_LOCKED`, `CR_INVALID_TRANSITION` |
| 22 | `POST …/:crId/propose` | UC-81, 3.6 | `{}` | `changeRequestDetailSchema` (`groups[]`) | `CR_INVALID_TRANSITION`, `INSUFFICIENT_CREDIT` |
| 23 | `PATCH …/:crId/locations/:locId` | UC-81, 3.9 | `patchLocationRequestSchema` (thêm `action?: "keep" \| "proceed"`, đi một mình: `proceed` = "Vẫn làm" sau cảnh báo AI ⇒ `kept_intent = true`, AI soạn lại theo yêu cầu; `keep` = "giữ theo ý mình" lỗi luật ở chỗ `manual_fix` ⇒ `kept_violations`, kiểm coi như qua, cờ đỏ thật hiện sau khi ghi) | `changeRequestDetailSchema` (vị trí `manual = true`) | `CR_LOCATION_NOT_FOUND`, `CR_INVALID_TRANSITION`, `409 CR_NO_WARNING` (`proceed` ở chỗ không có cảnh báo), `409 CR_CANNOT_KEEP` (`keep` ở chỗ không `manual_fix` hoặc còn lỗi không phải lỗi luật, vd chữ cũ không còn khớp), `402 INSUFFICIENT_CREDIT` |
| 23a | `GET …/:crId/locations/:locId/diagram-preview.png?kind=&owner=&part=&variant=` | §4.13, 3.6 | `diagramPreviewQuerySchema` — `kind` ∈ loại sơ đồ gốc, `owner` (chủ của `sequence` / `activity`), `part` (mặc định 0), `variant` ∈ `after` (mặc định) | `original` | `at_proposal` | `current` | `image/png` hoặc `image/jpeg` (không bọc envelope). `original`: ảnh gốc của file đang giữ ở khối đó. `at_proposal` / `current` (FLF-524, so sánh 3 cột khi hai người sửa cùng lúc): hình của chỗ đó lúc AI soạn (ảnh gốc theo bản chụp trong `conflict`; chỗ lúc đó đã là chỗ vẽ lại ⇒ `404`) / hình hiện tại (ảnh gốc nếu còn, chỗ vẽ lại ⇒ sơ đồ FlintFlow vẽ từ Spine hiện tại); `slot` đếm theo khối của chính bản đó. `after`: sơ đồ FlintFlow sẽ thay ảnh gốc ở vị trí `diagram`, vẽ từ Spine **sau** đề xuất của CR (chạy khô, không ghi Spine, không lưu file, không gọi AI, không tốn credit); header `X-Diagram-Parts` = số phần (use case tách theo feature). Ai xem được CR thì xem được | `404 CR_LOCATION_NOT_FOUND` (vị trí không giữ ảnh gốc loại đó), `404 DIAGRAM_PREVIEW_FAILED` (không có dữ liệu để vẽ), `422 DIAGRAM_PREVIEW_FAILED` (máy chủ vẽ hình chưa sẵn sàng / lỗi bố cục) |
| 23b | `GET …/:crId/document-diff` | §3.2, 4.13 | - | `{ cr_id, spine_version, change_count, sections[] }`. Mỗi mục có thay đổi: `{ id, number, heading, heading_before?, level, location_ids[], change: added | removed | modified, blocks[] }`; mỗi block `{ block, change: unchanged | added | removed | modified, before?, location_id?, rows?, items? }` - `block` là block của bản SAU CR (block bị xoá: block cũ, chèn đúng chỗ, không có `entity_path`), bảng vẽ theo `rows[] { cells, change, before?, cells_changed?, location_id? }` (+ `header_before?` khi hàng tiêu đề đổi), danh sách theo `items[] { runs, change, before?, location_id? }`. `location_id` = vị trí `edit` của CR chạm phần tử đó; không gắn được thì rơi về `location_ids` của mục. Dựng khô hai bản tài liệu theo layout file (Spine hiện tại / Spine sau đề xuất), không ghi Spine, không lưu file, không gọi AI, không vẽ hình (block ảnh bỏ). Cache theo spine_version + đề xuất + layout mẫu. Dự án không có layout file ⇒ `sections: []`. Ai xem được CR thì xem được | `404 SPINE_NOT_FOUND` |
| 24 | `POST …/:crId/verify` | UC-82, 3.7–3.8 | `{}` | `changeRequestDetailSchema` (`ready_to_submit`, `proposing` hoặc `manual_fix`). **FLF-337**: dự án ở mức duyệt `milestones` ("Chỉ ở mốc chốt") và kiểm đạt không kèm nhận xét AI ⇒ CR **tự xác nhận** như #25 ⇒ trả `written`, ghi sổ tự qua (`GET /auto-passed`, `C-6:<cr_id>`); Lead duyệt gói (C-7) vẫn là cổng cứng | `CR_INVALID_TRANSITION`, `CR_VALUE_CHANGED`, `INSUFFICIENT_CREDIT` |
| 25 | `POST …/:crId/submit` | UC-51, 3.11 | `{}` | `changeRequestDetailSchema` (`in_review`) | `CR_LOCATION_UNCONCLUDED`, `CR_INVALID_TRANSITION`, `409 CR_WARNING_PENDING` (còn chỗ AI cảnh báo mà BA chưa chọn "Vẫn làm" hay bỏ, `meta.location_ids`). C-6 kiểm lại trên nội dung hiện tại (chạy khô + cờ đỏ trước / sau): lỗi mới (trừ lỗi đã giữ theo ý mình) ⇒ trả `manual_fix` kèm `verify.violations`, không ghi |
| 26 | `POST …/:crId/groups/:gid/decision` | UC-52, 3.12–3.14 | `groupDecisionRequestSchema` | `changeRequestDetailSchema`; khi group cuối được quyết mà có group duyệt ⇒ `written` kèm `result_doc_version` | `CR_GROUP_NOT_FOUND`, `CR_INVALID_TRANSITION`, `CR_VALUE_CHANGED`, `SPINE_VERSION_CONFLICT` |
| 27 | `POST …/:crId/revise` | UC-52 | `{}` | `changeRequestDetailSchema` (khoá lại phần tử, về `proposing`) | `PATH_LOCKED`, `CR_INVALID_TRANSITION` |
| 28 | `POST …/:crId/close` | 3.13 | `closeRequestSchema` | `changeRequestDetailSchema` (`rejected`) | `CR_INVALID_TRANSITION` |
| 29 | `POST …/:crId/cancel` | UC-53, 3.10 | `closeRequestSchema` | `changeRequestDetailSchema` (`cancelled`, mở khoá) | `CR_INVALID_TRANSITION` |
| 30 | `POST …/:crId/resume` | UC-75 | `{}` | `changeRequestDetailSchema` | `CR_INVALID_TRANSITION`, `INSUFFICIENT_CREDIT` |
| 30b | `POST …/:crId/revert` | BF §3.2 hoàn tác | `{ requester }` | `changeRequestDetailSchema` (201): CR mới nguồn `revert` (`source.ref` = mã CR gốc), vị trí dựng từ giá trị trước của các Change của CR gốc, đã chạy kiểm C-5 (`ready_to_submit` / `manual_fix` / `proposing`) rồi BA xác nhận như CR thường | `409 CR_REVERT_NOT_WRITTEN`, `409 CR_REVERT_NOTHING` (`meta.skipped`), `409 CR_OWN_OPEN`, `PACKAGE_PENDING` |
| 31 | `POST /projects/:id/release` | Flow 6 | `releaseRequestSchema` | `releaseResponseSchema` | `RELEASE_RED_FLAGS_OPEN` (cờ đỏ chặn theo `flag-blocking.ts`: cờ đỏ do AI đã giữ nguyên kèm lý do không chặn), `SUSPECTED_FLAGS_UNACKNOWLEDGED` (422, `meta.flags` = cờ nghi sai nghiệp vụ Lead chưa xác nhận, FLF-528), `SPINE_VERSION_CONFLICT` |

Mọi endpoint còn có thể trả `401 UNAUTHORIZED`, `404 PROJECT_NOT_FOUND`, `400 VALIDATION_ERROR`, `409 PROJECT_MODE_MISMATCH`.

Endpoint pipeline bị ảnh hưởng ở project mode 1 (không đổi hình, chỉ thêm nhánh lỗi): `POST /changes`, `POST /changes/preview`, `POST /reconcile`, `POST /undo` và chat ra lệnh sửa đều trả `409 CHANGE_REQUIRES_CR`. `POST /baseline` (S-9.5) không dùng cho mode 1: baseline mode 1 do #8 và #31 tạo.

## 2. Ví dụ

### 2.1 Upload bị từ chối (#2)

```http
POST /api/v1/projects/66f0…02/import
Content-Type: multipart/form-data; boundary=…   (file = SRS_Lumen.docx)
```

```json
{
  "data": null,
  "meta": {
    "import_id": "66f0…01",
    "issues": [
      { "code": "FOREIGN_TRACK_CHANGE", "message": "Track Changes (ins) của \"Nguyen Van A\" chưa được Accept/Reject", "location": { "block_ord": 5, "text": "3.2.5 Create SRS project" } },
      { "code": "FOREIGN_COMMENT", "message": "Comment của \"Nguyen Van A\" chưa được xử lý", "location": { "block_ord": 6, "text": "3.2.6 View list of SRS projects" } }
    ]
  },
  "error": { "code": "IMPORT_FILE_REJECTED", "message": "File chưa nhập được: còn Track Changes/comment của người khác" }
}
```

### 2.2 Xác nhận mapping (#5)

```json
{
  "import_id": "66f0…01",
  "headings": [
    { "block_id": "B0012", "section_id": "fixed:2.1" },
    { "block_id": "B0040", "section_id": "unmapped" }
  ],
  "tables": [{ "block_id": "B0020", "column_index": 3, "field_path": null }],
  "confirm_all": true
}
```

→ `200 { "data": { "import": { "status": "extracting", … } } }`

### 2.3 Trích field bị dừng vì hết credit (#6)

```json
{
  "data": {
    "import": { "status": "extracting", "paused": { "reason": "credits", "at": "2026-09-18T08:10:00.000Z" }, "extract_cursor": "fixed:3.1.2", … },
    "sections": [
      { "section_id": "fixed:1", "status": "done", "fields_total": 6, "fields_needing_review": 1, "error": null },
      { "section_id": "fixed:2.1", "status": "done", "fields_total": 4, "fields_needing_review": 0, "error": null },
      { "section_id": "fixed:3.1.2", "status": "pending", "fields_total": 0, "fields_needing_review": 0, "error": null }
    ]
  },
  "error": null
}
```

Trạng thái trên là kết quả **poll #4** sau khi job nền dừng vì hết credit (#6 trả ngay `extracting` + `paused: null`). Nạp credit rồi gọi #10 để chạy tiếp từ `fixed:3.1.2`; section đã `done` không bị trích lại. Máy chủ khởi động lại giữa chừng ⇒ lần gọi #4 kế tiếp thấy import `extracting` không có job và đặt `paused: { reason: "resume_later" }` để FE hiện nút tiếp tục.

### 2.4 Finalize (#8)

Request `{ "import_id": "66f0…01", "base_version": 3 }` → trả ngay (job nền, §4.16):

```json
{
  "data": {
    "import": { "status": "baselining", "paused": null, … },
    "doc_version": "0.1",
    "baseline": null,
    "spine_version": 3,
    "flags": null
  },
  "error": null
}
```

Poll #4 tới `import.status = "gap_review"` (hoặc `paused`). Baseline đọc ở `GET /spine` (`baselines[]`) / #12 versions, số cờ ở
gap report (#9).

### 2.5 Tạo CR (#16) và khoá bị trùng (#21)

```json
{
  "title": "Đăng xuất mọi thiết bị",
  "description": "Logging out must sign the user out of all devices, not only the current browser.",
  "source": { "kind": "stakeholder_email", "ref": "Email PM 2026-09-17" },
  "requester": "PM Lan"
}
```

→ `201`, `change_request.cr_id = "CR-001"`, `status = "draft"`.

Nếu CR-002 cần block `B0005` mà CR-001 đang giữ:

```json
{ "data": null, "meta": { "locked": [{ "path": "nfrs[id=NFR-01]", "cr_id": "CR-001" }] }, "error": { "code": "PATH_LOCKED", "message": "nfrs[id=NFR-01] đang được CR-001 sửa" } }
```

### 2.6 Quyết định group (#26)

`{ "decision": "rejected", "reason": "Ngoài phạm vi bản 1.0", "base_version": 7 }` → group đó được mở khoá ngay. Khi group cuối được quyết, nếu có ít nhất một group được duyệt thì server ghi Track Changes + comment (author `CR-001`) lên bản sao của version mới nhất và tạo `0.1`. CR chuyển `written` với `result_doc_version: "0.1"`.

### 2.7 Chat ở project mode 1

```json
{ "data": null, "meta": { "prefill": { "title": "Đổi tên actor Learner thành Student", "description": "Rename actor Learner to Student in every section", "source": { "kind": "verbal", "ref": "chat:66f0c1…" } } }, "error": { "code": "CHANGE_REQUIRES_CR", "message": "Tài liệu đã import — mọi sửa phải qua change request" } }
```

## 4. Mode 1 v2 — contract-change (FLF-182)

Plan: `claude_plan/plan-mode1-v2-workspace.md` §1, §4. PR nhãn `contract-change`, cần 4/4 duyệt. V0 chỉ đổi **hình**; hành vi hiện thực ở V1–V4.

### 4.1 Spine (`spine.schema.ts`)
- `steps[].status` thêm `skipped` — step không áp dụng cho template của project (ẩn, không tính tiến độ).
- Thêm `custom_sections[]` `{ id, heading, level, blocks: [{ kind: paragraph|list_item|table|image, text, rows, image_ref }], source: import|manual }` — mục ngoài mẫu FPT và văn xuôi không trích được, render nguyên văn ở section `custom:<id>`, sửa qua `/changes`. Spine cũ đọc ra `[]`.
- Khoá section `custom:<id>` hợp lệ ở `flags[].section_id`, `addendum[].target_section`, `sections[].id`; `sectionsOfPath("custom_sections[id=X]…")` ⇒ `custom:X`.

### 4.2 RenderedDocument
- `RenderedSection.id` có thể là `custom:<id>` (mục riêng render nguyên văn). Hình không đổi.

### 4.3 Endpoint mới
| # | Method + path | Request | Response `data` | Lỗi riêng |
| --- | --- | --- | --- | --- |
| 31a | `POST /projects/:id/documents/:documentId/extract` | FLF-338, §3.6.1; FLF-449 | — (Lead, Analyst; dự án mode 1) | `extractionSchema` `{ document_id, document_name, doc_code, status, situation{ current[], desired[] }, items[{ id, text, label, para_id, quote, group, entity_paths[], entity_names[], speaker, sides[], inference, question, suggested_answers[], include, drop_reason, answer, chosen_option, cr_id }], batches, credits, approved_at }` — **FLF-449:** tài liệu chia lô theo đoạn (mỗi lô ≤ 60 000 ký tự, không cắt), mỗi lô **một** lượt `extract_requirements` (3 credit / lượt, FE báo trước bằng #31d; nhiều lô thì kiểm ví đủ cho cả lô trước khi gọi), Code gộp các lô: gộp trùng ý (chữ gập trùng, hoặc gần như trùng + cùng nhãn + cùng phần tử), mục nói rõ trước, `inferred` sau, id `R1…` theo thứ tự đó; không còn trần 40 mục (trần an toàn 500). Trước lượt AI Code tra SRS cho từng đoạn (nhắc tên / mã, từ khoá; gần nghĩa chỉ khi đã có bản gốc) và đưa ứng viên vào prompt. Mỗi mục trỏ về mã đoạn `D<n>-P<nn>` + trích dẫn (chỉ để tra / mở đoạn, UI không in), nhãn gợi ý `new \| modification \| duplicate \| contradiction \| ambiguous \| inferred`, `entity_names` = tên đọc được của từng `entity_paths` (cùng thứ tự, `""` khi không có), `speaker` (chỉ khi tên có trong tài liệu), `sides[{ speaker, para_id, quote }]` cho mâu thuẫn, `inference{ symptom, symptom_quote, symptom_para_id, root_cause, rationale, options[{ label, description, pros[], cons[], risks[] }] (đúng 2), recommended (chỉ số \| null), recommendation_reason, serves_goal }` cho `inferred` (câu trích triệu chứng phải nằm trong đoạn, không thì mục bị bỏ; khuyến nghị chỉ khi có lý do; `serves_goal` chép nguyên văn một mục tiêu dự án, không có mục tiêu ⇒ `null`); `situation` = hiện trạng / mong muốn, mỗi ý `{ text, para_id, quote }` đã kiểm trích. `group` = nhóm đề xuất gộp, `question` + `suggested_answers` với mục mâu thuẫn / mơ hồ. Rút lại thay bản chưa duyệt | `DOCUMENT_NOT_FOUND`, `EXTRACTION_DOCUMENT_UNREADABLE`, `EXTRACTION_ALREADY_APPROVED`, `EXTRACTION_INSUFFICIENT_CREDIT` (nhiều lô: `meta { batches, required, available }`), `EXTRACTION_FAILED` |
| 31b | `GET /projects/:id/documents/:documentId/extract` | FLF-338 | — | `extractionSchema` hoặc `null` | `DOCUMENT_NOT_FOUND` |
| 31c | `POST /projects/:id/documents/:documentId/extract/approve` | FLF-338, §3.6.1 bước 5; FLF-449 | `approveExtractionSchema` `{ requester, decisions[{ id, include, drop_reason?, answer?, group?, chosen_option? }] }` (≤ 500) — mọi mục phải có quyết định; bỏ ⇒ cần `drop_reason`; mục `contradiction` / `ambiguous` đưa vào ⇒ cần `answer`; mục `inferred` đưa vào ⇒ cần `chosen_option` (chỉ số trong `inference.options`); `group` để tách / gộp | `extractionSchema` (`approved`, `items[].chosen_option`): mỗi nhóm được tick ⇒ **một CR** `draft` (#16) nguồn `reference_document`, `ref` = tên tài liệu + số đoạn (`minutes.txt · đoạn 2, 4`, không mã đoạn), mô tả liệt kê nhãn + chữ phương án đã chọn (Suy ra) + nguồn + câu trả lời, trích dẫn là vật liệu (tên `minutes.txt · đoạn 2`). **FLF-449:** CR mang `seed.targets` = `entity_paths` ∪ chỗ Code đã tra (còn trong Spine, ≤ 20); câu hỏi đã trả lời thành `clarifications[0]` (round 1); có cả hai ⇒ #19 `clarify` không gọi AI, đi thẳng `impact_review` với đích đó (gộp thêm lệnh thì làm rõ như thường). Mục `duplicate` ⇒ không tạo CR, phần tử trong `entity_paths` thêm nguồn (`/sources`); `items[].cr_id` | `EXTRACTION_NOT_FOUND`, `EXTRACTION_DECISION_INVALID` (`meta.item_ids`), `EXTRACTION_ALREADY_APPROVED`, `CR_REQUIRES_BASELINE`, `PACKAGE_PENDING` |
| 31d | `GET /projects/:id/documents/:documentId/extract/estimate` | FLF-449 | — (Lead, Analyst; dự án mode 1) | `extractionEstimateSchema` `{ batches, credits, cost_per_batch }` — số lô tài liệu sẽ chia (cùng cách chia của #31a) × giá một lượt `extract_requirements`; tài liệu chưa đọc được chữ ⇒ `batches: 0`. Không gọi AI, không trừ credit | `DOCUMENT_NOT_FOUND` |
| 32 | `GET /projects/:id/step-plan` | — | `stepPlanResponseSchema` — mỗi step: `state` (`applied` có nội dung / bước luôn chạy · `hidden` file không có đầu mục hoặc Brief · `enabled` có đầu mục mà trống, hoặc người dùng bật), `section_ids`, `reason` — mẫu FPT không bắt buộc (FLF-312), không còn `missing` | `IMPORT_INVALID_STATE` (chưa finalize) |
| 33 | `PATCH /projects/:id/step-plan` | `stepPlanPatchRequestSchema` `{ step_id, enabled }` | `stepPlanResponseSchema` | `STEP_NOT_IN_PLAN` (404), `CORE_STEP_REQUIRED` (409 — tắt bước luôn chạy hoặc step đã có dữ liệu) |

### 4.4 Thay đổi khác
- `templateProfileDtoSchema` thêm `layout[]` `{ order, heading_text, level, section_id }` — thứ tự + tiêu đề mục của file upload (`section_id` = section FPT hoặc `custom:<id>`). Import cũ ⇒ `[]`.
- CR `source.kind` thêm `chat` — CR tạo từ lệnh sửa trong chat sau baseline v1.
- `CHANGE_REQUIRES_CR`: **chỉ** trả khi project đã có baseline v1 (sign-off) hoặc release — trước đó `/changes`, `/undo`, chat sửa chạy như mode 2 (D3). Hiện thực ở V1.
- **Chưa đổi ở V0** — đã làm ở V4 (§4.6): vị trí CR theo path Spine thay `block_id`, khoá theo path (`PATH_LOCKED`), so giá trị tại path (`CR_VALUE_CHANGED`), #13 blocks đọc từ file render của version.

### 4.5 V2 — render theo template người dùng (FLF-184, chỉ thêm field)
- `RenderedDocument` của project có layout (mode 1 sau finalize): `sections[]` theo **thứ tự + tiêu đề file upload** (bỏ số gõ tay, `number` đánh lại theo cấp; heading không gõ số trong file gõ số tay ⇒ `number: ""`). Section FPT file không có ⇒ chèn cạnh mục cùng nhóm, tiêu đề mẫu FPT theo `TemplateProfile.language`. `group:<id>` lấy theo `section_id` của layout (vd `group:4`), không còn là số hiệu. Văn xuôi không trích được nằm ở đầu `blocks` của section chủ. Hình `RenderedSection` không đổi. Project mode 2 không đổi.
- #14 `download?variant=` thêm `original` — file người dùng upload (chỉ bản `0.1` (project cũ: `0.0`); version khác ⇒ `DOC_VERSION_NOT_FOUND`), tên `…_v0.1_original.docx`. Bản gốc import mặc định giờ là **bản render từ Spine** (+ stamp, + DRAFT khi tải).
- `DocVersionDto` thêm `has_original_file: boolean`.
- `gapReportSchema` thêm `totals.missing_fpt_sections`, `missing_fpt_sections[]` `{ section_id, title, step_id, in_layout }` (đầu mục FPT thiếu — D6, đứng đầu báo cáo; `feature:*` = chức năng chương 3), `layout[]` `{ order, section_id, heading, level, kind: fpt|group|custom, red, yellow }`; `sections[]` xếp theo layout.
- **Tạm tới V4:** #13 blocks, re-upload diff và CR ghi file vẫn chạy trên **file gốc** (`original_ref`) của bản gốc import (`0.1`, project cũ `0.0`).

### 4.6 V4 — CR trên Spine, điều khiển bằng chat (FLF-186, contract-change — chờ 4/4)
- **Vị trí CR = phần tử Spine** (`project`, `actors[id=A01]`, `custom_sections[id=CS02]`…) thay block docx. `changeLocationDtoSchema`: bỏ `block_id`, `block`; thêm `path`, `section_id`, `section_title`, `current_text` (giá trị hiện tại — JSON khoá sắp xếp). `proposal.old_text` / `new_text` = giá trị phần tử trước / sau khi chạy khô op của vị trí; `edit` ⇒ `spine_ops` bắt buộc (output C-4 `crProposeSchema`).
- **Khoá theo path** (collection `SpineLock`, unique `(projectId, path)`): `BLOCK_LOCKED` ⇒ `PATH_LOCKED` `{ locked: [{ path, cr_id }] }`; op của vị trí chỉ được chạm phần tử CR đang khoá (thêm phần tử mới `arr[]` thì được).
- **C-5**: `CR_OLD_TEXT_MISMATCH` ⇒ `CR_VALUE_CHANGED` `{ location_id, path }` — giá trị tại path đổi kể từ lúc đề xuất. Nhận xét AI gắn theo `section_id`.
- **#28 PATCH vị trí**: bỏ `new_text`; `edit` cần `new_value` (giá trị mới của cả phần tử ⇒ op `set` tại `path`) hoặc `spine_ops`.
- **C-7 (D4)**: duyệt group cuối ⇒ op của CR vào Spine (`by = cr_id`) + version minor = **bản render** từ Spine (stamp `cr_revision`, §I có dòng CR), ghép lại bản làm việc. Vị trí `comment` không đổi Spine (ghi chú nằm ở CR). Bản tải "có đánh dấu" theo section: **để sau** (plan v2 §11 cắt giảm) — `variant=tracked` trả bản render — **đã làm ở §4.9**.
- **Release**: bản sạch = render snapshot Spine (`file_ref` = `clean_file_ref`).
- **#13 blocks, #15 compare, re-upload (#11)**: đọc block từ **file render** của version (id theo thứ tự đọc, không neo; `revisions` không còn); diff khớp theo text (trùng text ngoài thứ tự ⇒ `moved`, giống từ ≥ 50% giữa cùng hai khối đã khớp ⇒ `modified`), `block_id = null`.
- **3.1 từ chat**: sau baseline v1, lệnh sửa trong chat ⇒ BE tạo CR nguồn `chat` (requester = người gửi) rồi trả `409 CHANGE_REQUIRES_CR` kèm `meta.change_request { cr_id, status }` (+ `prefill` như cũ). `/changes`, `/undo` giữ 409 chỉ `prefill` — **đổi ở §4.7**.

### 4.7 Dọn nợ kỹ thuật sau V4 (chỉ thêm field / nới rộng, không phá tương thích)
- **`/changes`, `/reconcile`, `/undo` sau baseline v1** cũng tạo CR như lệnh sửa trong chat — nguồn `verbal`, `ref: null`, mô tả = `instruction` (không có ⇒ "Sửa tài liệu"; `/undo` ⇒ "Hoàn tác thay đổi gần nhất") — rồi trả `409 CHANGE_REQUIRES_CR` kèm `meta.change_request`. `/changes/preview` (chỉ xem trước) giữ nguyên: chỉ `prefill`. Dự án chưa có baseline v0 (dữ liệu cũ) ⇒ vẫn chỉ `prefill`.
- **`gapReportSchema`** thêm `totals.unrendered_diagrams` và `unrendered_diagrams[]` `{ diagram_id, kind, section_id, title, reason: not_rendered|error }` — hình dựng được từ Spine nhưng chưa có bản vẽ (lúc import PlantUML vắng mặt) hoặc vẽ lỗi. Chỉ để báo: không sinh cờ, không chặn ký v1.
- **`section_title` của vị trí CR và tiêu đề change group**: phần nối (mục riêng tiêu đề rỗng) hiện `Phần nối của "<mục chủ>"` thay cho mã `custom:<id>`. Hình DTO không đổi.
- **`found_by` của vị trí CR**: phần tử đã tham chiếu đích bằng field chỉ còn `spine_link`, không kèm `mention` cho cùng đích đó (nhắc một đích khác thì vẫn có `mention`).
- **C-3 nhận đích là mã section** (`targets.entity_paths` chứa `fixed:5.1`, `feature:F-01`, `custom:CS02`…): mọi phần tử section đó sở hữu thành vị trí `spine_link` (`entity_paths` của vị trí ghi mã section). Trước đây loại đích này bị bỏ im lặng.
- **Vị trí CR kiểu "mục trống"** (phương án B): đích là mã section mà Spine chưa có phần tử nào ⇒ `path` là **cả mảng** nuôi mục đó (`other_requirements[]`, `business_rules[]`… theo bảng `SECTION_FILL_ARRAYS`), `current_text` = JSON của mảng (thường `[]`). C-4 chỉ được kết luận `edit` bằng op `add` vào đúng mảng đó (vi phạm ⇒ `op_outside_section`), hoặc `not_related`. Khoá theo path mảng. Section không có mảng nào nuôi (vd `fixed:1`, `fixed:3.1.1`) vẫn ra `CR_NO_LOCATIONS` — **đổi ở §4.8** (`fixed:1` là phần tử `project`, `fixed:3.1.1` có vị trí).
- **Mã lỗi mới `409 CR_NOTHING_TO_APPROVE`** (#24 `/submit`): mọi vị trí kết luận `not_related` ⇒ `regroup` ra 0 group, nộp vào `in_review` thì không có gì để duyệt và CR kẹt vĩnh viễn. `meta { location_count }`. CR giữ `ready_to_submit`; đổi kết luận hoặc huỷ CR.
- **Mã lỗi mới `409 CR_NO_LOCATIONS`** (#19 `/impact`): C-3 ra 0 vị trí — thay vì đứng im ở `impact_review`. `meta { targets: { entity_paths, keywords }, empty_sections: [{ section_id, title, step_id | null }] }` — `empty_sections` là đích dạng section chưa có phần tử nào (mục còn trống ⇒ chạy `step_id` để soạn, không đi CR). CR giữ `impact_review`; sửa mô tả rồi `/clarify` lại được.

### 4.8 Mode 1 v3 — bám BPMN 2026-09-22 (contract-change — chờ 4/4)

Plan: `claude_plan/mode1-v3/` (`00-quyet-dinh.md` F1–F4, `phase-1-be-flow1.md`). BPMN Flow 1 kết thúc ở gap report (1.13) hoặc đi sang 3.1 — không có workspace sửa tự do, không có baseline v1.

- **Mốc CR đổi từ baseline v1 sang v0**: project mode 1 có baseline bất kỳ (kể cả `imported`) ⇒ `/changes`, `/reconcile`, `/undo`, chat lệnh sửa trả `409 CHANGE_REQUIRES_CR`.
- **Không tự tạo CR** (bỏ hành vi §4.6 "3.1 từ chat" và §4.7 "tạo CR nguồn verbal"): 3.1 là việc của BA (nguồn + người yêu cầu bắt buộc). `meta` chỉ còn `prefill { title, description, source? }` — **bỏ `change_request`**. `source` là gợi ý cho form: lệnh sửa trong chat ⇒ `{ kind: "verbal", ref: "chat:<chat_id>" }`; `/changes` · `/reconcile` · `/undo` ⇒ `{ kind: "verbal", ref: null }`. CR mới không dùng nguồn `chat` nữa (giữ trong enum để đọc CR cũ).
- **`POST /changes/preview` luôn chạy** (chỉ đọc) — mode 1 đã import thêm `meta.requires_cr: true` (bản xem trước dùng để soạn CR, không áp).
- **Mã lỗi mới** (409, không `meta`), áp cho mọi project mode 1 (đã import hay chưa):
  - `MODE1_NO_STEPS`: `POST /steps/:id/run`, `POST /steps/:id/answer`, `POST /steps/:id/gate`, `POST /resume`, `PATCH /step-plan` (#33). `GET /steps`, `GET /step-plan` vẫn đọc được (kế hoạch step còn dùng để biết step sở hữu field — C-4).
  - `MODE1_NO_SIGNOFF`: `POST /baseline`. Khoá duy nhất sau v0 là release (Flow 6).
  - `MODE1_NO_WAIVE`: `POST /flags/:id/waive` (G5). Cờ chỉ đóng bằng CR.
- **Mọi cờ đỏ mode 1 đóng được bằng CR** (chỉ nới rộng C-3):
  - "Mục trống" của C-3 dùng cùng tiêu chí với luật `section_empty` (`SECTION_HAS_DATA`): mục có phần tử mà cờ vẫn coi là chưa có dữ liệu (vd 5.1 chỉ có rule `tier=high`) cũng có vị trí thêm mới `arr[]`.
  - `fixed:3.1.1` (Screens Flow) và `fixed:2.2.1` (Use Case Diagram): mọi `screens[id=…]` / `use_cases[id=…]` là vị trí của mục đó (`section_id` = mục được nhắm, step sở hữu S-4.2 / S-3.6); mảng rỗng ⇒ `screens[]` / `use_cases[]`. Không còn `CR_NO_LOCATIONS` cho hai mục này.
  - `assumptions[id=…]` làm được vị trí (xác nhận giả định ⇒ đóng `unconfirmed_assumption`).
  - `CR_NO_LOCATIONS` giữ hình `meta`; `empty_sections[].step_id` chỉ còn để tham khảo (mode 1 không chạy step).
- **Tính cờ ở mode 1 bật luật S-9** (`atBaseline`) tại 1.12 (import check), 3.14 (ghi CR), 6.1 (release): `unconfirmed_assumption` hiện từ lúc import và đóng ngay khi CR xác nhận giả định.
- **Re-upload (#11) đòi stamp của project** (BPMN: "Has version stamp? Yes" mới đi 1.4): file không stamp ⇒ `422 IMPORT_REUPLOAD_NO_STAMP`, không lưu diff/file. Kiểm sau preflight (file bị từ chối vẫn ra `IMPORT_FILE_REJECTED` trước). Bỏ hành vi "bản gốc sửa ngoài vẫn so theo text".
- **3.14 vẽ lại hình**: ghi CR xong vẽ lại hình lệch dữ liệu (PlantUML có mặt); có hình đổi thì file của version minor được in lại để nhúng hình mới.

### 4.9 Mode 1 v3 — Flow 3 đủ từng nút (phase 2, contract-change — chờ 4/4, gom với §4.8)

Plan: `claude_plan/mode1-v3/phase-2-be-flow3.md`.

- **3.1 tạo CR (#16)**: `source.kind` chỉ nhận 6 nguồn BPMN — `stakeholder_email`, `meeting_minutes`, `gap_report`, `reupload`, `viewer_comment`, `verbal`. **`chat` ⇒ 400** (lệnh sửa trong chat là yêu cầu miệng, `ref: "chat:<id>"`); CR nguồn `chat` cũ vẫn đọc được. `requester` bắt buộc như cũ.
- **Đính kèm bản xem trước**: body #16 thêm `preview_id?` (từ `POST /changes/preview` — chỉ của chính người tạo, còn hạn 15 phút). CR lưu `seed { instruction | null, ops[], targets[] }` (`targets` = phần tử bị op chạm). Hết hạn / của người khác ⇒ CR vẫn tạo, `seed: null`, `meta.seed_dropped: true`. `changeRequestDtoSchema` thêm `seed`.
- **Seed chỉ là gợi ý, không bỏ nút nào**: C-2 (3.2) và C-4/C-5 thấy bản xem trước trong mô tả CR; C-3 (3.4) thêm `seed.targets` vào đích — vị trí đến từ đó có `found_by` chứa **`preview`** (giá trị mới của `LOCATION_FOUND_BY`); C-4 (3.6) thấy op gợi ý của đúng vị trí.
- **3.9 endpoint mới**: `POST /projects/:id/change-requests/:crId/locations/:locId/owner-step-draft` `{ instruction }` — chỉ khi CR `manual_fix`. Chạy skill của **step sở hữu** vị trí (như C-4, một vị trí, kèm hướng của BA); kết quả chỉ ghi vào đề xuất (`manual: true`, `verify: null`), không ghi Spine; CR giữ `manual_fix`, kiểm lại bằng #22 `/verify`. Lỗi: `CR_INVALID_TRANSITION` (không ở `manual_fix`), `CR_NO_OWNER_STEP` (409, mục riêng — dùng #28 PATCH), `CR_LOCATION_NOT_FOUND`, `PATH_LOCKED`, `402 INSUFFICIENT_CREDIT`, `502 AI_PROVIDER_ERROR` (`manual_fix` không pause được).
- **3.12 (#26)**: `reason` **bắt buộc cả khi duyệt** (≥ 10 ký tự) — BPMN "quyết định từng group, kèm lý do".
- **3.5 khi Revise (#25)**: giữ nguyên — revise đã khoá lại đúng các phần tử (3.5) rồi về `proposing` (3.6); giá trị gốc chụp lại khi đề xuất mới. Không đổi máy trạng thái.
- **3.14 bản có đánh dấu (T6/T7)**: CR ghi xong, version minor có thêm file **Track Changes** so với version trước (so theo đoạn; `w:ins`/`w:del` tác giả = CR id) + comment Word của vị trí `comment` ở tiêu đề mục. `DocVersionDto` thêm `has_tracked_file`. #14 `download?variant=tracked` trả file đó (bản nháp vẫn kèm DRAFT); version không có (bản gốc import, release, dựng lỗi) ⇒ bản render như cũ. Accept-all bản có đánh dấu ra đúng bản sạch. Release (6.2): file sạch + (FLF-466) `tracked_file_ref` so với lần ổn định trước, xem changelog phase 03.

### 4.10 Mode 1 v3 — đọc ảnh diagram + giữ ảnh gốc (phase 5, FLF-187 — contract-change, chờ 4/4)

Plan: `claude_plan/mode1-v3/phase-5-vision.md`.

- **Ảnh gốc (T3)**: block ảnh của file upload giữ `image_ref` (part `word/media/*`). Ảnh dưới mục FPT không được thay bằng diagram ⇒ phần nối nguyên văn của mục (`custom_sections[].blocks[].image_ref`); bản render (0.0, bản làm việc, version CR) nhúng lại **đúng ảnh gốc** (PNG/JPEG). EMF/WMF / file gốc không còn ⇒ chỗ giữ ảnh + chú thích `original image could not be embedded (<part>)`.
- **I-4 phần ảnh (1.8)**: `call_kind` **`import_extract_diagram`** (2 credit/ảnh, Anthropic `claude-haiku-5-5`) — chỉ cho ảnh ở mục diagram (`fixed:1`, `2.1`, `2.2.1`, `2.2.2`, `3.1.1`, `3.1.5`), sau bảng tất định, trước lô chữ; `step_id` usage vẫn `I-4:<section>`. Hết credit ⇒ `paused` như lô chữ. Lỗi AI khác sau mọi lượt thử ⇒ **không dừng** I-4: giữ ảnh gốc + cờ vàng `import_image_unread` ("AI đọc ảnh đang quá tải"). FLF-360: lỗi tạm thời ⇒ `kind: unavailable`, đọc lại sau khi chạy hết các mục (tối đa `IMPORT_AI_RETRY_BACKOFF_MS` lượt, giãn dần; #4 `reread`); vẫn chưa được ⇒ job nền đọc lại sau bản 0.1. Lỗi không tự khỏi ⇒ `kind: failed` (không đọc lại). Lô chữ lỗi tạm thời đọc lại cùng số lượt rồi mới `paused: resume_later`. Hai action đọc ảnh không dự phòng sang Gemini; embedding giữ nguyên cấu hình riêng.
  Môi trường không có vision (`ANTHROPIC_KEY_MISSING`, `GEMINI_KEY_MISSING`, `AI_PROVIDER_NO_VISION`) ⇒ không dừng: ảnh coi như định dạng không hỗ trợ (giữ ảnh + cờ vàng).
- **Field từ ảnh**: `ReviewField.origin` thêm **`vision`**. Độ tin ≤ 0.7 và **luôn** vào `review_fields` (1.9) kể cả bằng ngưỡng — chưa xác nhận thì finalize bỏ. Danh sách tham chiếu (`actor_ids`, `includes`, `extends`, `relations`, `flow_to`) từ nhiều nguồn gộp hợp. `screens.flow_to` được trích.
- **Finalize (1.10)** — **đổi ở §4.13** (giữ ảnh gốc): ảnh đọc được (use case / ERD / luồng màn / ngữ cảnh) ⇒ bỏ ảnh gốc, diagram PlantUML vẽ từ Spine thay; ảnh ở mục diagram không đọc được (`other` / định dạng không hỗ trợ) ⇒ giữ ảnh gốc + **cờ vàng `rule_id: import_image_unread`** (model-owned, recompute không đóng).

### 4.11 Mode 1 v3 — CR thiếu thông tin: hỏi dữ kiện, tài liệu bổ sung, giả định (phase 7 — contract-change, chờ 4/4)

Plan: `claude_plan/mode1-v3/phase-7-cr-thieu-thong-tin.md`. Không thêm cạnh BPMN — mở rộng vòng 3.2 ⇄ 3.3.

- **Tài liệu bổ sung** (`ChangeRequestDto.materials[]`): `{ material_id: "M01", kind: text | file | image, name, text, truncated, round, added_at }`. Chỉ lưu chữ (≤ 20 000 ký tự, dài hơn thì cắt + `truncated`); `round` 0 = đính kèm lúc tạo, `n` = khi trả lời vòng `n`. Tối đa 10/CR. Chữ đi vào prompt 3.2, 3.6, 3.9 (tổng ≤ 12 000 ký tự/prompt).
  - `POST /change-requests` thêm `materials?: [{ name, text }]` (≤ 5 đoạn dán).
  - **Mới** `POST /change-requests/:crId/materials` — JSON `{ name, text }` hoặc multipart `file` (.docx/.pdf/.txt/.md tách chữ tại chỗ; PNG/JPEG ⇒ `call_kind` mới **`cr_material_image`**, 1 credit, Anthropic `claude-haiku-5-5`, usage `step_id: C-1:<cr_id>`; hết credit ⇒ 402, lỗi AI ⇒ 502, không lưu). Chỉ ở `draft` / `awaiting_answers`, khác ⇒ 409 `CR_INVALID_TRANSITION`. Trả 201 + chi tiết CR. Lỗi mới: 409 `CR_MATERIAL_LIMIT`, 422 `CR_MATERIAL_UNSUPPORTED`, 422 `CR_MATERIAL_EMPTY`.
  - **Mới** `DELETE /change-requests/:crId/materials/:mid` — cùng điều kiện trạng thái; không có ⇒ 404 `CR_MATERIAL_NOT_FOUND`.
- **3.3**: `answers[]` nhận chuỗi **rỗng** (= "chưa biết"); vẫn phải đủ số câu, đúng thứ tự.
- **Đáp án gợi ý**: `ChangeRequestDto.clarifications[].suggestions: string[][]` — song song `questions`, 0–4 đáp án AI gợi ý mỗi câu (`[]` nếu không có; CR cũ ⇒ `[]`). Chỉ để FE điền nhanh; BE nhận câu trả lời là chữ như cũ.
- **Loại câu và nhãn vòng (FLF-474, contract-change)**: `ChangeRequestDto.clarifications[].kinds: ("contradiction" | "ambiguous")[]` song song `questions` (`[]` với CR cũ); câu `contradiction` là câu hỏi mâu thuẫn / cảnh báo hỏi cả khi hết vòng, FE bắt trả lời, bỏ trống (dữ liệu cũ) = giữ như cũ và được ghi vào `missing_info`. `ChangeRequestDto.clarify_round: { n, max, extra } | null` — vòng đang chờ trả lời, BE đếm từ lần gộp lệnh gần nhất như `runClarify`; `extra` = vòng thêm sau trần 3; `null` khi không chờ. Câu mâu thuẫn so với câu đã hỏi theo độ trùng từ (không nguyên văn) nên không hỏi lặp; mã nội bộ của mục riêng / quy tắc / thông báo trong câu hỏi được thay bằng tên. Cả hai field có mặc định, FE đọc có fallback.
- **3.2** (`cr-clarify` 1.1.0): ngoài "sửa ở đâu", kiểm thêm "đủ dữ kiện để viết nội dung mới chưa" ⇒ thiếu thì hỏi đúng dữ kiện. Output thêm `missing_info[]`; đi tiếp mà còn thiếu (vòng 3) ⇒ lưu **`ChangeRequestDto.missing_info[]`** (rỗng nếu đủ).
- **3.2 rút lại** (`cr-clarify` 1.9.0): C-2 đọc câu trả lời vòng vừa gửi là lời rút lại cả yêu cầu ⇒ **`ChangeRequestDto.withdraw_suggested: true`** (còn lại `false`). Chỉ là gợi ý cho FE hỏi "Huỷ change request?"; BE không tự huỷ, CR vẫn đi tiếp như thường.
- **Câu hỏi giữa chừng** (FLF-529): `POST …/message` trả `message.kind = "answer"` thì BE lưu cặp `{ question, reply, at }` vào **`ChangeRequestDto.side_messages[]`** (theo thứ tự, `[]` với CR cũ; vị trí trong luồng `after_round` / `while_asking` - mục 2026-12-21 cuối file). Chỉ để khung chat hiện lại sau khi tải trang; không vào prompt của các bước CR, không phải yêu cầu bổ sung.
- **3.6 / 3.9** (`cr-propose` 2.1.0): dữ kiện phải tự giả định ⇒ **`ChangeLocationDto.proposal.assumptions[]`** (rỗng nếu mọi dữ kiện có trong CR / câu trả lời / tài liệu). PATCH vị trí bằng `spine_ops` / `new_value` hoặc kết luận `not_related` ⇒ `assumptions: []`.

### 4.12 Mode 1 v3 — CR chạy trong khung chat (phase 8 — contract-change, chờ 4/4)

Plan: `claude_plan/mode1-v3/phase-8-cr-trong-chat.md`. Chat bên trái của workspace mode 1 dẫn người dùng đi từng nút Flow 3 bằng các endpoint sẵn có; thêm:

- **Mới** `POST /change-requests/:crId/amend { instruction }` — gộp thêm lệnh sửa vào CR chưa nộp. `draft` ⇒ chỉ ghi; `impact_review` / `proposing` / `verifying` / `manual_fix` / `ready_to_submit` ⇒ `clarifying` (**cạnh mới** `… → clarifying`) rồi chạy 3.2 ngay. Khác ⇒ 409 `CR_INVALID_TRANSITION`. `ChangeRequestDto.amendments[] { text, at }`. Vòng hỏi (tối đa 3) đếm lại từ lần gộp gần nhất.
- **3.4 cộng dồn**: CR đã có vị trí mang kết luận / đề xuất ⇒ giữ nguyên vị trí cũ (cả đề xuất / kết luận / khoá), chỉ thêm + khoá phần tử mới (`location_id` tiếp theo); không có gì mới ⇒ không lỗi.
- **Ô thêm mới cho mục đã có dữ liệu** (2026-09-24): vị trí `arr[]` (vd `entities[]`) không chỉ cho mục trống — mọi mục CR nhắm (`fixed:3.1.5`) và mọi đích dạng `arr[]` C-2 trả về (`cr-clarify` 1.3.0) đều có ô thêm mới; giá trị = các phần tử có sẵn. `cr-propose` 2.2.0: phần tử mới chỉ thêm từ ô này; sơ đồ đổi bằng thêm / sửa phần tử, không bằng comment.
- **Mục được gọi tên** (2026-09-24): mục người yêu cầu nêu trong tiêu đề / mô tả / lệnh gộp / câu trả lời (tên mục của tài liệu hoặc tên FPT EN/VI, đứng sau số mục hoặc "mục / phần / section"; có tên thì tin tên hơn số) luôn vào `targets.entity_paths`; khi đó bỏ từ khoá của model. Prompt C-4 thêm `{{target_sections}}` (mục đích + mọi ô thêm mới của CR, gửi cho mọi lô; `cr-propose` 2.3.0). **Luật kiểm mới** `add_outside_slot` (đỏ): op thêm phần tử (`arr[]`) từ vị trí không phải ô thêm mới.
- `POST …/locations/:locId/owner-step-draft` (3.9, nút "Sửa lại" trong chat): nhận ở `proposing`, `verifying`, `manual_fix`, `ready_to_submit` (⇒ `verifying`); vị trí mục riêng (không có step sở hữu) cũng được — **không còn trả `CR_NO_OWNER_STEP`** (mã giữ trong bảng cho client cũ).

### 4.13 Mode 1 v3 — giữ sơ đồ gốc của người dùng, vẽ lại qua CR (contract-change, chờ 4/4)

Thay hành vi finalize của §4.10. Nguyên tắc mode 1: file của người dùng chỉ đổi khi có CR được duyệt — kể cả hình.

- **Finalize (1.10)**: ảnh sơ đồ I-4 đọc được (use case / ERD / luồng màn / ngữ cảnh) **giữ y nguyên** trong bản render (phần nối của mục, như ảnh không đọc được); dữ liệu đọc từ ảnh vẫn vào Spine. Khối ảnh mang **`CustomBlock.diagram?: { kind: context|usecase|screen_flow|erd, source_hash }`** — `source_hash` = hash dữ liệu hình thể hiện lúc import (cùng hàm `diagram_stale`). Ảnh không đọc được giữ như cũ + cờ vàng `import_image_unread`.
- **Render**: loại sơ đồ còn ảnh gốc ⇒ **không in** hình PlantUML cùng loại (PlantUML vẫn vẽ sẵn trong `diagrams[]`). Loại không có ảnh gốc ⇒ in PlantUML như trước. `render_error` / `diagram_stale` không bắn cho hình PlantUML đang không in.
- **Cờ vàng mới `original_diagram_stale`**: ảnh gốc không còn khớp dữ liệu (hash lệch). `section_id` = mục FPT của loại hình (`fixed:1`, `fixed:2.2.1`, `fixed:3.1.1`, `fixed:3.1.5`), `target_id` = id phần nối. Không chặn release.
- **C-3**: CR có vị trí chạm dữ liệu hình thể hiện (use case / actor / project ⇒ use case & ngữ cảnh; màn / quyền / chức năng ⇒ luồng màn; entity ⇒ ERD), hoặc nhắm mục của hình / chính phần nối ⇒ thêm vị trí `custom_sections[id=…]` với **`found_by: "diagram"`** (giá trị mới của `LOCATION_FOUND_BY`), `owner_step: null`.
- **C-4 (code, không AI, không tốn credit)**: vị trí `diagram` không gửi `cr-propose`. Sau khi các vị trí khác có đề xuất, code chạy khô op của CR: hình gốc lệch dữ liệu sau CR ⇒ `edit`, op `remove custom_sections[id=…].blocks[image_ref=…]` (bỏ ảnh gốc ⇒ bản render in sơ đồ FlintFlow); không lệch ⇒ `not_related`. Tính lại ở `/verify` (đề xuất vị trí khác có thể đã đổi). `owner-step-draft` trên vị trí này ⇒ tính lại, không gọi AI. Muốn giữ hình ⇒ PATCH vị trí `not_related` (sửa tay, không bị tính đè).
- **3.12**: từ chối group chứa vị trí này ⇒ giữ ảnh gốc, cờ vàng `original_diagram_stale` sau khi ghi.
- **Cờ vàng `original_diagram_incomplete`** (bỏ qua được): còn ảnh use case gốc (khối có `diagram.members`) mà có use case của mô tả không nằm trong ảnh nào ⇒ một cờ ở `fixed:2.2.1`, `target_id` = phần nối của ảnh use case cuối, message gọi tên use case. FlintFlow không tự vẽ hình bổ sung (không còn hình "Use Cases - Other" cho use case của file); người dùng tạo CR nếu cần. Khác `original_diagram_stale` (ảnh lệch dữ liệu của chính nó).
- **C-5**: chạy khô không còn tính `diagram_stale` là "lỗi đỏ mới" — hình PlantUML được vẽ lại ở 3.14 (trước đây mọi CR đổi tên use case / actor / màn trượt kiểm vì cờ này).

### 4.13a Hình gốc theo từng chỗ (FLF-511 — chỉ thêm field, contract-change chờ 4/4)

§4.13 xử lý hình gốc theo **loại** sơ đồ. File có nhiều hình cùng loại (mỗi tính năng một sơ đồ use case, một hình phân cấp tác nhân) bị in lặp, mất cách chia của file và CR không bổ sung được vào đúng hình. Mục này làm mỗi hình gốc thành một **chỗ** riêng. Mọi field mới đều optional: khối ảnh cũ không có `members` giữ đúng hành vi §4.13.

- **`CustomBlock.diagram`** thêm `members?: string[]` (id use case và actor mà hình thể hiện), `role?: "usecase" | "actor_hierarchy"`, `caption?: string` (chú thích nguyên văn trong file, không chuẩn hoá). `source_hash` tính trên dữ liệu của `members` khi có (hình use case: tên hệ thống, use case trong `members`, actor chúng dùng, include/extend giữa chúng; hình phân cấp: actor trong `members` với `name`, `kind`, `parent_id`); không có `members` thì tính theo cả loại như cũ.
- **Import (I-4, finalize, đọc lại ảnh)**: danh sách phần tử của từng ảnh được giữ lại **trước** bước chỉ-giữ-phần-mới (FLF-252) và ghi vào `members` của khối ảnh; `caption` lấy từ chú thích gần ảnh; `role = actor_hierarchy` khi ảnh chỉ có actor và quan hệ `parent_id`. Khối không đọc được ảnh giữ như cũ, không có `members`.
- **`Diagram`**: hình vẽ thay một chỗ mang `owner_kind = "original_slot"`, `owner_id = "<custom_id>:<thứ tự chỗ>"`. Một chỗ vượt bố cục tách nhiều phần cùng chủ, in liền nhau tại chỗ. Tiêu đề hình = `caption` của chỗ.
- **Render**: khối giữ chỗ có `members` chỉ in hình có chủ trùng khoá chỗ. Khối cũ không có `members` in mỗi hình FlintFlow nhiều nhất một lần; chỗ có chú thích Actor Hierarchy chỉ in hình phân cấp.
- **C-3 / C-4**: vị trí `found_by: "diagram"` chỉ gồm chỗ có `members` giao với phần tử CR chạm và chỗ là hình đích của phần tử mới. Hình đích do hệ thống chọn theo cách chia của chính file (theo tính năng, theo tác nhân, hình tổng quát; không rõ thì theo điểm chung hoặc do AI chọn trong lượt `cr-propose`), phần tử mới cùng nhóm chung một hình mới. `ChangeLocation.diagram_targets?: { element_id, target, reason }[]`, **chỉ hệ thống ghi**, `target` là khoá chỗ hoặc `new:<khoá nhóm>`. Không thêm API chọn hình đích: người tạo CR chỉ Thay / Giữ từng hình, muốn đổi thì nói trong chat CR. Vị trí còn trả `diagram_slots?: { slot, is_new }[]` (chỉ đọc): khoá chỗ `<custom_id>:<thứ tự>` tính trên Spine SAU CR của từng hình bị thay (`is_new = false`) hoặc chèn mới (`is_new = true`) ở mục đó, dùng làm query `slot` của #23a.
- **`crProposeSchema`** thêm `diagram_targets?: { element_id, target, reason }[]` (chỉ khi cách chia của file không rõ).
- **Endpoint #23a** thêm query `slot` (khoá chỗ); không có `slot` giữ cách tìm khối đầu tiên khớp (loại, chủ).
- **Dự án đã import trước FLF-511** (khối không có `members`): chỉ hết lặp và Actor Hierarchy đúng chỗ. Đọc lại ảnh để điền `members` là việc để sau.

### 4.14 Import đọc bảng theo dữ liệu (FLF-252 — chỉ thêm field, contract-change chờ 4/4)

- **`tableMapEntrySchema`** thêm `role?` (vai trò cột theo dữ liệu dưới tiêu đề: `row_no` số thứ tự · `code` mã · `date` ·
  `version` · `change_type` · `mark` ô đánh dấu · `text` · `name`) và `samples?` (tối đa 3 giá trị đầu của cột). Bảng chỉ có hàng
  tiêu đề ⇒ không có hai field này.
- **`table_map` chỉ còn bảng ở section có trích** (FLF-251): bảng Record of Changes, bảng dưới heading nhóm / không khớp không
  còn xuất hiện ở #5. `field_path` có thêm giá trị: `actors[].kind`, `use_cases[].includes|extends`, `screens[].feature_id`,
  `functions[].id|name|feature_id|trigger|description` (bảng 3.1.4), `entities[].relations`, `nfrs[].priority`,
  `glossary[].term_native`, `messages[].function_ids`, `permissions[].screen_id|role_id` (ma trận phân quyền 3.1.3 — mọi cột
  vai trò cùng mang `permissions[].role_id`, tên vai trò = tiêu đề cột). Request #5 không đổi hình.
- **`templateProfileDtoSchema.record_of_changes`** (`recordRowSchema[]`: `date`, `version`, `change_type` A|M|D, `in_charge`,
  `description`): dòng Record of Changes đọc được từ file ngay lúc tách file (#3/#4), đọc lại khi #5 đổi mapping; rỗng = không
  tìm thấy bảng. Nhận bảng dưới heading Record of Changes, hoặc — không có heading đó — bảng có bộ cột đặc trưng (mô tả + ngày /
  phiên bản / loại thay đổi) trước mục nội dung đầu tiên.
- **#8 `finalizeRequestSchema.record_of_changes?`** (tối đa 500 dòng): dòng người dùng đã xem/sửa ở wizard, thay cho dòng đọc
  từ file khi in lên đầu bảng §I. Không gửi ⇒ như cũ (đọc lại từ file).
- **Mẫu IEEE** (FLF-363 thay danh mục riêng bằng ngân hàng phần chung — xem §FLF-363 cuối file): `templateProfileDtoSchema.template_family` (`fpt` · `ieee830` · `ieee_features`, mặc định `fpt`) và
  `headingMapEntrySchema.template_section?` (mã nội bộ của mục mẫu IEEE khớp được — `section_id = unmapped` kèm field này là
  mục chỉ có ở IEEE, giữ nguyên văn). Heading IEEE khớp theo danh mục IEEE (`template-catalog.ts`) rồi trích vào section FPT;
  nhiều heading có thể cùng `section_id` (Reliability + Availability ⇒ `fixed:4.2.2`). Request #5 không đổi hình.
- **Section tính năng có trích** (`feature:@B…` / `feature:<id>`): chữ / bảng ngay dưới một tính năng trích thành chức năng
  của tính năng đó (danh sách yêu cầu FR-… của mẫu IEEE); `table_map` nhận thêm `functions[].priority`.
- **`ReviewField.entity_name?`** (#4 `review_fields`, gap report `low_confidence_fields`): tên phần tử chứa field, tra trên mọi
  section của bản trích (`.name`, glossary `.term`; ưu tiên `edited_value`). Phần tử đọc từ ảnh trùng phần tử đã có chỉ giữ
  field mới (vd `actors[id=A01].kind` từ sơ đồ ngữ cảnh mục 1) nên tên nằm ở draft mục khác. Không có khi field chính là tên,
  path không có khoá, hoặc không tra được tên. FE ghép vào nhãn: "Tác nhân A01 (Learner) — Loại".

### 4.15 Ước tính credit I-4 trước khi trích (chỉ thêm field)

> **FLF-343:** ước tính của cả lượt một mạch, báo **một lần** ngay sau upload: thêm `check_calls` (lô 1.11 theo cách chia lô của
> lượt chạy + một lượt kiểm chéo, giá `import_semantic_check` / `import_cross_check`), đã gộp vào `ai_calls` và `credits`. Credit
> thực trừ ≤ con số đã báo (cận trên: sau finalize section tạm đổi sang id thật ngắn hơn nên số lô kiểm tra không tăng); thiếu
> giữa chừng ⇒ `paused: credits` như cũ, nạp rồi #10 chạy tiếp tới `gap_review`. FE khoá nút Bắt đầu khi `available_credits`
> (hoặc số dư header) nhỏ hơn `credits`.

- **#4 `getImportResponseSchema.credit_estimate?`** (`nullable`): `{ text_batches, diagram_images, ai_calls, credits,
  available_credits }`. Chỉ tính khi import ở `mapping_review`, hoặc `extracting` mà job nền chưa chạy / đang `paused`; trạng
  thái khác hoặc job đang chạy ⇒ `null`. Đếm từ **chính kế hoạch lượt của I-4** (`planPendingSections` — lô chữ còn lại sau
  phần đọc tất định + ảnh diagram qua `readsImage` mở được PNG/JPEG), bỏ section đã `done` và các lượt đã xong của section đang
  dở; `credits` = số lượt × giá hiện hành (`getActionCost` của `import_extract_fields` / `import_extract_diagram`, không hard-code).
  Là cận trên: retry trong một lượt chỉ trừ một lần, môi trường không có vision thì ảnh không gọi AI. Ở `mapping_review` con số
  theo mapping hiện tại — sửa mapping (#5) thì đọc lại.
- **`available_credits`**: credit khả dụng (`balance − reserved`) của ví org sở hữu project (cùng ví lượt gọi AI trừ). `null`
  với Viewer — cùng quyền xem như `GET /billing/balance` (Lead / Analyst).
- **Chạy tiếp theo từng lượt** (#10, hình API không đổi): I-4 lưu tiến độ sau mỗi lượt AI đã trừ credit; section nhiều lô dừng ở
  lô k (hết credit / AI lỗi) ⇒ chạy tiếp bắt đầu ở lô k, không gọi và không trừ lại lô 1…k−1.

### 4.16 Upload SRS lớn + finalize chạy nền (contract-change — chờ 4/4)

SRS thật ~200 trang có ảnh chụp màn hình vượt 10 MB; finalize của file đó (tách lại file, áp Spine, vẽ mọi diagram, render
0.0, baseline, 1.11 nhiều lượt AI) mất vài phút — reverse proxy 60–100 s cắt request trong khi BE vẫn chạy, bấm lại gặp
`IMPORT_INVALID_STATE`.

- **Giới hạn file #2 / #11: 40 MB** (trước 10 MB). Quá 40 MB ⇒ preflight `FILE_TOO_LARGE` (có bản ghi `preflight_rejected`);
  quá 80 MB ⇒ `413 FILE_TOO_LARGE` `meta: { max_mb: 40 }`. Câu báo nêu dung lượng + giới hạn theo MB và gợi ý nén ảnh trong
  Word (File → Compress Pictures). Trần giải nén 200 MB giữ nguyên.
- **#8 chạy nền** như #6: lỗi trạng thái / `base_version` vẫn trả ngay (`409 IMPORT_INVALID_STATE` /
  `SPINE_VERSION_CONFLICT`). Hợp lệ ⇒ trả ngay `finalizeResponseSchema` với `import.status = baselining`, `paused: null`,
  `spine_version` lúc bắt đầu, **`baseline: null`, `flags: null`** (giữ khoá cho client cũ; kết quả đọc sau khi job xong).
  Không còn trả `INSUFFICIENT_CREDIT` (1.11 hết credit vẫn là `checking` + `paused: credits` như trước, thấy qua #4).
- **Gọi #8 / #10 khi job đang chạy** ⇒ không làm gì, trả trạng thái hiện tại (200).
- **#10 ở `checking`** cũng trả ngay (`checking`, `paused: null`) rồi chạy 1.11–1.12 nền (trước: chạy xong mới trả).
- **`paused` ở `baselining`** (mới, chỉ `resume_later`): job finalize lỗi giữa chừng ⇒ BE hoàn về đúng trạng thái trước
  finalize (Spine + `changes[]` của lần chạy dở bị bỏ, xoá bản 0.0 / snapshot baseline dở, heading về section tạm) rồi đặt
  `paused`. #10 ở `baselining` chạy lại finalize (giữ `record_of_changes` đã gửi ở #8); chưa từng gọi #8 ⇒ `IMPORT_INVALID_STATE`.
- **Job mất** (máy chủ khởi động lại): #4 thấy `baselining` đã bắt đầu finalize hoặc `checking`, không `paused`, không có job
  ⇒ đặt `paused: { reason: "resume_later" }` (như I-4). #10 hoàn phần dở rồi chạy lại. Giả định một instance BE.
- FE: sau #8 / #10 poll #4 tới `gap_review` hoặc `paused`, hiện tiến trình "Đang tạo bản gốc và kiểm tra tài liệu…".

### 4.17 C-3 tìm vị trí theo nghĩa — hybrid retrieval (chỉ thêm field / giá trị enum)

- **`found_by` thêm giá trị `vector`** (`LOCATION_FOUND_BY`): phần tử gần nghĩa với CR (tiêu đề + mô tả + hỏi/đáp làm rõ +
  từ khoá C-2) theo Atlas Vector Search. Có ứng viên vector thì chúng **thay** nguồn `keyword`; không có (tính năng tắt,
  Mongo không phải Atlas, project chưa embed, không phần tử nào trên ngưỡng) ⇒ `keyword` như cũ. `spine_link` / `mention` /
  `preview` / `diagram` không đổi; một vị trí có thể vừa `spine_link` vừa `vector`.
- **`changeLocationDtoSchema.vector_score?`** (`number | null`, tuỳ chọn): điểm gần nghĩa 0..1 của vị trí có `vector`, còn lại
  `null`. FE cũ bỏ qua được.
- Trần 80 vị trí (`MAX_LOCATIONS`) khi có ứng viên vector: vị trí đồ thị luôn giữ, chỗ còn lại cho ứng viên điểm cao nhất;
  thứ tự trả về vẫn theo thứ tự tài liệu. Không có vector ⇒ cắt như cũ.
- Không có endpoint mới; embedding không trừ credit (chờ nhóm chốt — `docs/spec-gaps.md`). Vận hành: `docs/ops.md`.

## 3. Lịch sử thay đổi contract

- **FLF-388 (2026-11-08) — dừng lượt đọc nội dung, chỉ thêm endpoint / giá trị enum:** #10b `POST /import/pause`; `paused.reason` thêm `user` (người dùng bấm Dừng ở `extracting`). Tiếp tục vẫn qua #10. Nạp credit không tự chạy lại bước dừng vì `user` (chỉ `credits`).

- **FLF-343 (2026-10-30) — chế độ 1 một mạch, chỉ thêm field / giá trị enum:** #6 `confirm_latest?`; #4 `credit_estimate.check_calls?`
  (ước tính gồm kiểm tra AI); `heading_map[] / table_map[].auto_confirmed?`; `detected_by` thêm `toc` · `numbering` · `format`
  (I-3 dùng mục lục, đánh số tự động `numPr`, in đậm / cỡ chữ làm tín hiệu — mục lục không bao giờ thành block nội dung, kể cả
  mục lục gõ tay); cờ vàng mới `import_needs_review` ("Cần xem"). Không còn điểm dừng `awaiting_latest_confirm` / `mapping_review` /
  `fields_review` / nút tạo baseline cho file mới — #3, #5, #7 chỉ phục vụ bản ghi cũ; #8 còn cho `incomplete` (Hoàn thiện). Độ
  tin item AI ở I-4 = điểm AI × 0.6 + trung bình tín hiệu code × 0.4 (nguồn block hợp lệ, khoá / giá trị khớp chữ nguồn, độ tin
  khớp mục). §0.1, bảng #3–#10, §4.15.

| Ngày | PR | Thay đổi |
| --- | --- | --- |
| 2026-12-23 | contract-change FLF-555 (đáp án mâu thuẫn được làm đủ, lỗi kiểm gắn đúng chỗ) | Additive. `ChangeLocation.redo_reasons?: { rule, message }[]`: lỗi lần kiểm trước khiến AI soạn lại đề xuất đang hiện (rỗng khi chưa soạn lại hoặc đã đạt kiểm). Luật mới trong `verify.violations[].rule`: `answer_not_applied` (đáp án đã chọn đòi sửa phần tử này mà đề xuất để nguyên). Hành vi: phần tử mà lựa chọn đã bấm đòi sửa luôn là vị trí của CR (`clarifications[].suggestion_edits`, lưu nội bộ, không có trong DTO); `contradiction_decided` / `request_not_met` gắn vào phần tử còn phải đổi, không gắn sang vị trí khác; C-5 có thể thêm vị trí mới khi phần tử đó chưa có trong CR. |
| 2026-12-09 | Import giữ đúng file (danh mục hình/bảng, không tự thêm sơ đồ) | Additive. Cờ vàng mới `original_diagram_incomplete` (§4.13): ảnh use case gốc chưa vẽ đủ use case của mô tả ⇒ nhắc, không tự vẽ hình "Use Cases - Other". |
| 2026-12-03 | contract-change FLF-519 (CR không hỏi lặp mâu thuẫn, CR từ cờ) | Additive. #16 `description` không bắt buộc khi có `flag_ids` (rỗng ⇒ nội dung các cờ, mỗi cờ một dòng); không cờ thì vẫn `400 VALIDATION_ERROR` như cũ. Hành vi: một mâu thuẫn chỉ hỏi một lần mỗi CR, nhận ra theo mã phần tử hai bên (model trả `refs`, lưu nội bộ `clarifications[].contradiction_refs`, không có trong DTO) chứ không theo chữ; tối đa 3 vòng có câu mâu thuẫn mỗi lượt sửa CR. C-5 thấy lại mâu thuẫn đã quyết ⇒ không hỏi, vị trí nhận vi phạm `verify.violations[].rule = "contradiction_decided"` (AI soạn lại theo câu trả lời, tối đa 2 lần, sau đó chỉ còn ghi chú vàng `contradiction`); quyết định mới mà đã đủ trần ⇒ ghi chú vàng. CR từ cờ: gợi ý câu mâu thuẫn là hai bên thật, không còn "Đổi theo CR / Giữ như cũ" mặc định |
| 2026-12-03 | FLF-520 (đổi mẫu: màn Xem lại kéo thả, AI làm thật) | Additive, không thêm endpoint. `MigrationDto.to.heading_styles?`, `to.headings[].alternatives?`; `PATCH …/mapping` với `section_id` trùng giá trị hiện tại = duyệt (bỏ `auto_confirmed` + `alternatives`). `ai_resolve` của bảng đổi cột / mục bị tách chạy thật lúc áp dụng (`resolved_items[].column_map? / item_targets? / block_targets?`). Xem §FLF-520 |
| 2026-12-02 | contract-change FLF-512 (tên + email thay mã người dùng thô) | Additive. `reviewPackageSchema.change_requests[]` / `system_changes[]` thêm `created_by_name`, `created_by_email`; `ChangeRequest.created_by_email` (tuỳ chọn, cả chi tiết lẫn danh sách). Câu chữ BE ghi tên người (`changed_by`, `others_pending[].requester`, lý do "đã được X sửa", lỗi `CR_NOT_REQUESTER`) dạng "Tên (email)"; tài khoản không còn ⇒ "người khác" / người yêu cầu. |
| 2026-12-01 | contract-change FLF-508 (Import: bỏ bước xác nhận chữ hướng dẫn, BF §3.1 / §3.1.1 / §3.1.2 bản 01/12) | **Breaking có chủ đích, FE đổi cùng đợt (merge BE trước FE).** Bỏ #7 `PATCH /import/fields` và `GET /import` `extraction.review_fields` / `review_guidance` / `review_content_mismatch`; thêm `extraction.needs_review_count` (số chỗ sẽ thành cờ Cần xem). I-4 xong luôn sang `baselining` (không còn cạnh `extracting → fields_review`; bản ghi cũ đi tiếp qua #10 hoặc script `npm run migrate:advance-import-reviews`). Đoạn lớp 4 AI **chắc** là hướng dẫn (`is_guidance`, độ tin ≥ 0.7) ⇒ `guidance_layer: 3`, I-5 không tính là nội dung; **không chắc** ⇒ giữ là nội dung + cờ vàng `import_needs_review` với `target_id = guidance:<block>`. Field độ tin thấp / từ ảnh ⇒ cờ Cần xem, không chặn; mục tên đúng nội dung sai giữ cờ riêng `import_title_content_mismatch`. Endpoint mới: `POST /projects/:projectId/flags/:flagId/keep-guidance` (Giữ nguyên, không lý do, đóng cờ; cờ khác ⇒ `400 FLAG_NOT_GUIDANCE`), `POST /projects/:projectId/flags/:flagId/remove-guidance` (Xoá đoạn này: xoá hẳn khỏi tài liệu; sau bản gốc là thay đổi hệ thống `guidance_removal`, không CR, không dòng Record of Changes) và `POST /projects/:projectId/guidance-removals/:recordId/revert` (hoàn tác). Vòng rà soát (`import-review-existing`): lens mới `guidance_leftover` thành cùng loại cờ đoạn nghi hướng dẫn; lens `business_logic_suspicion` 2-4 phương án, `Khuyến nghị:` chỉ khi chắc (có thể thiếu, có thể có `Phương án C:` / `D:`). Hàng việc chờ quyết: mỗi cờ `guidance:<block>` một việc riêng (`flag_yellow_group:guidance:<block>`). |
| 2026-11-26 | contract-change FLF-494 (đổi mẫu: ghép đúng nghĩa, gộp nhiều mục cũ vào một mục mới) | **Additive**, DTO `PATCH …/decisions` không đổi (`{ id, choice }`, lựa chọn chỉ hợp lệ khi nằm trong `choices` của mục). Gợi ý chỗ đặt chấm theo nghĩa (tên + chữ hướng dẫn + loại dữ liệu + cùng id), không AI, 0 credit. `extra[]` / `conflict[]` thêm `targets?: { new_key, score, why[] }[]` (≤ 3) và `data_size?`; `extra[].choices` có `move_to:<k>` cho **mọi** mục của mẫu đích (mục đã có cặp ⇒ phần gộp nối sau nội dung đang có, heading cũ ở cấp đích + 1; heading nhóm ⇒ thành mục con cuối của nhóm). `ConflictKind` thêm `placement` (cặp theo id nhưng sai nghĩa; `choices = keep_pair, move_to:*, keep_custom`); `split_section` có thể có `distribute` + `item_targets?: { id, new_key }[]` (chia theo từng phần tử, dựng từ Spine qua `profile.section_slices`) và gợi ý theo nghĩa thay vì heading đầu. `SuggestReason` thêm `best_fit`, `same_data`, `kept_for_data`; mục có dữ liệu không bao giờ chọn sẵn `drop_from_print` độ tin `high`. `missing[].filled_from_spine?` (in từ Spine, không "Cần viết"). Record of Changes cũ ⇒ `map_by_header` vào bảng lịch sử đứng trước heading đầu của mẫu (`new_key: null`). `outline[]` đọc từ kế hoạch dựng file: thêm `from_spine?`, `parts?: { heading_text, kind: pair \| merged \| distributed }[]`, `receives` cho mọi mục nhận phần gộp, phần gộp là dòng riêng. Heading cũ có số trong mẫu đánh số bằng chữ được đánh số lại theo heading cha (ô bảng có chữ đúng bằng heading cũ đổi theo); mẫu Word tự đánh số ⇒ bỏ số chữ cũ. `TemplateProfile.print_suppressed?` (mục chọn "Không in ra" không còn in ngầm vào mục khác). Lần đổi mẫu đang mở trước bản sửa giữ gợi ý cũ; huỷ rồi đổi mẫu lại để có gợi ý mới |
| 2026-11-26 | contract-change FLF-495 (xem đề xuất của CR trên tài liệu) | Additive. Endpoint mới #23b `GET …/:crId/document-diff` (chỉ đọc): mục có thay đổi của tài liệu giữa Spine hiện tại và Spine sau đề xuất, block đầy đủ kèm `change` / `location_id`. Không đổi endpoint, DTO hay shape cũ |
| 2026-11-25 | contract-change FLF-466 phase 05 + 06 + 07 (tên file, Viewer chỉ thấy bản đã phát hành, tải ngôn ngữ còn lại theo snapshot) | **Hành vi**, không đổi shape trừ mã lỗi mới. Phase 05: tên file tải về #14 (và xuất mode 2) mang mã dự án `P` + 6 ký tự cuối `_id` viết hoa: phát hành `<Tên>_<mã>_v2.0.docx`, bản nháp `<Tên>_<mã>_v1.3.docx` (số phụ, không mã CR, không `_DRAFT`; watermark DRAFT nằm trong file), trước baseline `<Tên>_<mã>_DRAFT.docx`; `_tracked` / `_original` / hậu tố `_EN` `_VI` giữ; stamp `docProps/custom.xml` thêm `flintflow_project_code` (tuỳ chọn, file cũ đọc ra `null`). Phase 06: Viewer chỉ thấy bản gốc (`imported`) + bản phát hành (`x.0`): `GET /versions` lọc bỏ bản nháp (`cr_ids: []`, `based_on` trỏ về bản ổn định liền trước); `GET /versions/:v/blocks`, `/versions/compare` với bản nháp ⇒ `404 DOC_VERSION_NOT_FOUND`; `GET /versions/:v/download` bản nháp ⇒ `403 ORG_ROLE_FORBIDDEN` (tracked của chính bản phát hành thì được); `GET /comments` chỉ trả comment gắn bản phát hành (`version.baseline_id` khác null), tạo comment vào bản nháp ⇒ 403; truy vết / sơ đồ / ảnh đọc theo snapshot của bản ổn định mới nhất (chưa có ⇒ `404 VIEWER_NO_STABLE_VERSION`); `export/word|pdf` chỉ `source=baseline`. Phase 07: `DocVersionDto.other_language_available = true` khi version có `baseline_ref` hoặc `spine_snapshot` (không còn giới hạn `converted_from = "fpt"`; import thật cũng có); `GET …/versions/:v/download?lang=` in theo Spine của chính version (snapshot), không lấy Spine sống; bản nháp cũ không snapshot ⇒ mã lỗi mới `409 SNAPSHOT_UNAVAILABLE`; `409 TRANSLATION_INCOMPLETE` giữ; `409 DOCUMENT_LANGUAGE_UNAVAILABLE` còn cho `export/word|pdf` của dự án import thật với `source` khác `baseline`. |
| 2026-11-25 | contract-change FLF-466 phase 10 (mẫu lưu từ dự án) | Additive trừ hành vi AI. Endpoint mới `POST /projects/:id/template-proposal/chat` (Lead / Analyst, đề xuất `proposed` của chính người gọi, giữ credit trước mỗi lượt; 402 `INSUFFICIENT_CREDIT`, 503 `TEMPLATE_PROPOSAL_AI_UNAVAILABLE`). `ProposalView.replaced_names[]` thêm `kind` (`heading` | `guidance` | `column`). Tên mặc định đổi `<dự án> - khung` thành `<dự án> - mẫu`. AI quét thêm chữ hướng dẫn + tiêu đề cột, không bỏ heading (`generic: null` ⇒ giữ chữ gốc), đầu ra chỉ nhận khi qua kiểm diff. Dấu khung (`skeleton_hash`) tính thêm chữ hướng dẫn nên khung cũ có thể được đề xuất lại một lần. `notifyNewVersion` không còn bỏ qua họ lưu từ dự án. |
| 2026-11-25 | contract-change FLF-466 phase 03 + 09 (Track Changes của bản phát hành, đổi mẫu về mẫu chuẩn) | **Additive**, không đổi trường cũ. Phase 03: `DocVersionDto.tracked_unavailable_reason: "template_translated" \| "build_failed" \| null` (mới); bản phát hành có `has_tracked_file = true` + `download?variant=tracked` (Track Changes so với lần phát hành / bản gốc 0.1 / baseline 1.0 gần nhất; tác giả từng chỗ sửa `CR-014 (Tên)` = CR sửa chỗ đó sau cùng, chỗ không thuộc CR nào = tên người phát hành, ngày = lúc phát hành); gói có đổi mẫu kèm dịch ⇒ không có tracked, `tracked_unavailable_reason = template_translated` (lỗi dựng ⇒ `build_failed`, không chặn phát hành). `reviewPackageSchema.tracked_unavailable_reason: "template_translated" \| null` để báo trước khi duyệt. Viewer tải được tracked của bản phát hành, bản nháp vẫn 403. Phase 09: `POST …/template-migrations` nhận thêm `{ kind: "standard", language?: "vi" \| "en" }` (đích mẫu chuẩn FlintFlow, mặc định ngôn ngữ tài liệu); `MigrationDto.to` / `from` thêm `standard: boolean` (`to.template_id = null` khi `standard`), `MigrationDto.previous_standard: boolean` (quay về mẫu trước là mẫu chuẩn ⇒ bắt đầu với `{ kind: "standard" }`); `MigrationSummary.to` thêm `standard`, `previous_standard`. Nhóm Thừa không còn lựa chọn `delete` (còn `keep_custom`, `move_to:*`, `drop_from_print`); quyết định `delete` cũ đã lưu đọc thành `drop_from_print`; conflict bảng giữ `delete`. Dịch đè theo "có file nền" (import thật, tạo từ mẫu org, hoặc đã đổi mẫu không chỉ đổi ngôn ngữ), `Project.source_language` ghi khi dịch đè. |
| 2026-11-25 | contract-change FLF-466 phase 02 + 04 (thay đổi hệ thống thành bản nháp, Record of Changes theo flow) | **Additive** trừ hành vi §I. `DocVersionDto.kind` thêm `system_change` (đổi mẫu / hoàn tác đổi mẫu / vẽ lại bằng mockup / dùng ảnh gốc sau baseline; số phụ kế tiếp, `cr_ids: []`, không sinh dòng Record of Changes); `DocVersionDto.system_change: { type: template_migration | template_revert | screen_mockup, ref, summary } | null` (mới, luôn có trong response; `null` với version khác). `reviewPackageSchema.system_changes[]` (`{ version, type, ref, summary, created_by, created_at }`); `PACKAGE_EMPTY` chỉ khi không có cả CR lẫn thay đổi hệ thống. Mã lỗi mới `409 PACKAGE_CHANGED_AFTER_SUBMIT` (release khi nội dung Spine đã đổi sau lần gửi duyệt), `409 DOC_VERSION_BUSY` (cấp số version nguyên tử: lượt ghi khác giữ khoá quá 30 giây). Đổi mẫu không còn tạo CR giả (`source.kind = template_migration` chỉ còn ở dữ liệu cũ); Change của đổi mẫu mang `by = system_change:<migrationId>`. Vẽ lại màn / đổi mẫu bị chặn khi gói chờ duyệt (`DRAFT_LOCKED`). Tác giả Track Changes của bản nháp CR = `CR-012 (Tên)`; I-1 nhận tác giả bắt đầu bằng mã CR. **Record of Changes (§I)**: bỏ dòng 0.1 / mọi lô `by = import`; bỏ gửi duyệt / yêu cầu sửa gói, bật / tắt step, mở lại bước theo comment, đọc lại ảnh sơ đồ, sơ đồ tự vẽ lại; CR liền nhau cùng ngày (giờ `Asia/Ho_Chi_Minh`), cùng người, cùng lần phát hành gộp theo loại A / M / D, mô tả `CR-012, CR-013: <thay đổi gì>` dựng từ thay đổi (không chép tiêu đề CR); cột Version = số lần phát hành chứa dòng, chưa phát hành `-` (không còn `v0.2` / `v1.0.1`); dòng baseline mô tả `Baseline <số>` (không `v`). `spine_snapshot` luôn được lưu cho `cr_revision`. |
| 2026-11-25 | contract-change FLF-466 phase 01 (CR "đã phát hành") | Additive: `CrStatus` thêm `released` (cuối, sau `written`); chuyển trong `release()` theo `cr_ids` của bản phát hành; `written` và `released` đều không tính CR mở. Script bù: `npm run migrate:cr-released`. |
| 2026-11-25 | contract-change FLF-491 (đổi mẫu: mục chương 1 / 4.2.4 không còn chọn sẵn Không in ra) | Additive. `pairing.followers[].kind` thêm giá trị `"child"` (heading con cũ không có chỗ ở mẫu đích, đi theo mục cha đã ghép; client chỉ đếm follower nên không đổi hành vi). Heading riêng có tên đúng danh mục ("Tổng quan sản phẩm") hoặc chỉ số mục + chỗ điền ("4.2.4 …") ghép theo id mục khung, `by: "title"`, `score: 0.9`, `needs_review: true`. Lần đổi mẫu đang mở trước bản sửa giữ ghép cũ; huỷ rồi đổi mẫu lại để có ghép mới |
| 2026-12-01 | contract-change FLF-511 (hình gốc theo từng chỗ) | Additive, §4.13a. `CustomBlock.diagram` thêm `members?`, `role?`, `caption?`, `source_hash` theo `members` khi có; `Diagram.owner_kind = "original_slot"`; `ChangeLocation.diagram_targets?` (chỉ hệ thống ghi); `crProposeSchema.diagram_targets?`; endpoint #23a thêm query `slot`. Khối cũ không có `members` giữ hành vi §4.13 |
| 2026-12-04 | contract-change FLF-525 (đổi mẫu: trả mục về gợi ý ban đầu) | Additive. Endpoint mới `POST …/:migrationId/placements/revert` `{ old_keys[] }` (chỉ `mapping_review` / `decisions`; về `mapping_review`): cặp / mục bị tách của các mục cũ về như lúc chuẩn bị (mục mẫu mới ban đầu đã có mục khác thì không giành cặp mà gộp mục trả về vào đúng heading đó bằng quyết định `move_to:<heading>`, không tính là đổi chỗ), bỏ quyết định đặt chỗ (thừa + conflict không phải bảng). `MigrationDto.placement_changed[]` = old_key đã đổi chỗ so với gợi ý ban đầu (Duyệt gợi ý không tính). Bản ghi lưu thêm `pairing_initial`; bản ghi cũ không có ⇒ trả về chỉ bỏ quyết định. Mục thừa chữ tự do không có dữ liệu (`data_size` 0) không còn `ai_choices` (không có chữ để AI chuyển) |
| 2026-12-03 | contract-change FLF-523 (màn đọc khung dạng cây tài liệu) | Additive. #4 `GET /import`: `profile.heading_map[].alternatives?` `{ section_id, score, matched_title }[]` (heading đang đoán, tối đa 3, điểm giảm dần; cùng nghĩa với `headings[].alternatives` của bản mẫu org); `structure_preview.headings?` `[{ block_id, title, level, number_label?, section_id }]` (mọi heading của file theo thứ tự, dựng cây "Your document"); `structure_preview.sections[].after_block_id?` (mục chuẩn file không có: heading của file mà mục đứng ngay sau theo thứ tự mẫu chuẩn FlintFlow, `null` = đầu tài liệu; bản sơ bộ cũ không có). Không đổi endpoint. |
| 2026-12-04 | contract-change FLF-524 (hai người sửa cùng lúc ở hình gốc) | Additive. #23a thêm `variant=at_proposal` / `current` để màn so sánh 3 cột hiện ảnh thật của từng hình. Hành vi: "AI soạn lại trên nội dung hiện tại" ở vị trí hình gốc tính lại đề xuất trên nội dung hiện tại rồi xoá `conflict`; phần tử đã bị người khác xoá ⇒ lần gọi đầu chỉ đặt `conflict.question` (giữ bản nào, không gọi AI); gọi lại với câu trả lời ⇒ vị trí đổi `path` thành ô thêm mới của mảng (`nfrs[]`; CR đã có ô đó ⇒ soạn ở ô đó, vị trí này thành `not_related`) và AI soạn phần tử thêm lại (mã mới); phần tử lồng ⇒ `409 CR_LOCATION_DELETED`. Giữ việc xoá = PATCH `not_related` |
| 2026-12-06 | contract-change FLF-533 (truy nguồn comment trong gói duyệt) | Additive. `GET /review-package` `change_requests[].source_comment` `{ comment_id, author, excerpt } \| null` (comment chuyển thành CR, hoặc comment "Đã sửa" gắn CR đó). Phần comment còn lại xem changelog 2026-12-06 của `pipeline-contract.md` |
| 2026-11-25 | contract-change FLF-488 (hình gốc trong CR) | Additive. Endpoint mới #23a `GET …/locations/:locId/diagram-preview.png` (hình xem trước sơ đồ FlintFlow sau CR + ảnh gốc của khối, `variant`). Hành vi: C-3 CR mang sẵn op (bản xem trước) bỏ vị trí sơ đồ gốc mà dữ liệu hình không đổi hash; ghi CR (3.14) có vị trí sơ đồ gốc người dùng chọn giữ (`not_related`, `manual`) ⇒ một lô op riêng đóng dấu `source_hash` của khối ảnh theo dữ liệu sau CR (ảnh, chữ không đổi) ⇒ cờ `original_diagram_stale` chỉ bật lại khi dữ liệu đổi tiếp |
| 2026-11-24 | contract-change FLF-448 (CR khớp business-flow C-1…C-6) | Additive trừ một chỗ bỏ giới hạn. `ChangeLocation` DTO thêm `warning { text, reason }?`, `kept_intent?`, `kept_violations?`; `changeRequestDetailSchema.propose_estimate { locations, batches, credits }?` (CR ở xem phạm vi có hơn 80 vị trí); `source.kind` thêm `revert` (chỉ hệ thống tạo, client không gửi được); #23 thêm `action`; endpoint mới #30b `POST …/:crId/revert`; mã lỗi mới `409 CR_OWN_OPEN`, `CR_WARNING_PENDING`, `CR_NO_WARNING`, `CR_CANNOT_KEEP`, `CR_REVERT_NOT_WRITTEN`, `CR_REVERT_NOTHING`; C-3 liệt kê đủ vị trí - bỏ trần 80 phần tử và lỗi `CR_TOO_MANY_LOCATIONS` của #16 (mã còn trong enum, không còn trả); C-6 `submit` kiểm lại luật ⇒ có thể trả `manual_fix`; mức `milestones` không tự ghi CR có `remove` / cảnh báo chưa quyết / lỗi giữ theo ý mình. Hàng việc chờ quyết (#51 pipeline-contract) ở chế độ 1: `flag_red` gom nhóm như cờ vàng (`refs.flag_ids` nhiều cờ, `key` = `flag_red:<khoá nhóm>` khi ≥ 2 cờ). |

| 2026-11-23 | contract-change FLF-449 P6 (rút yêu cầu: nền) | Additive, bản rút cũ đọc được (field mới có mặc định). #31a: nhãn mới `inferred` + `inference`, `speaker`, `sides[]`, `entity_names[]`, `situation`, `batches`; tài liệu dài chia lô (credit = số lô × 3), bỏ trần 40 mục (trần an toàn 500), không cắt im lặng ở 60 000 ký tự. #31c: `chosen_option` (bắt buộc với `inferred` được tick), trần quyết định 500; CR mang `seed.targets` + `clarifications` và bỏ bước làm rõ khi đã trả lời; `source.ref` / tên vật liệu ghi "đoạn N" thay mã đoạn. Endpoint mới #31d `GET …/extract/estimate`. `CrSeed.skip_clarify` (nội bộ, không có trong DTO) |
| 2026-11-23 | contract-change FLF-447 (đổi mẫu 3 bước + so sánh version kiểu GitHub) | Additive, client cũ đọc được. Đổi mẫu: `extra[]` / `conflict[]` thêm `suggested`, `suggested_reason`, `confidence`; `pairing.children[]`; `MigrationDto.outline[]`; mục thừa chữ tự do thêm lựa chọn `drop_from_print`; **nới trạng thái**: `PATCH …/decisions` và `POST …/ready` nhận cả `mapping_review` (ready ghi gợi ý thành quyết định); `undecided` chỉ còn dòng đoán + bản ghi cũ. So sánh: #15 `compareResponseSchema` và #11 `reuploadDiffDtoSchema` thêm `sections[]` (bắt buộc ở response mới); `blockDiffEntrySchema` thêm `section?`, `section_key?`, `kind?`, `table?` (diff theo hàng); khối bị xoá chen đúng chỗ thay vì dồn cuối. Xem §FLF-395 "Chọn sẵn" và §FLF-447 cuối file |
| 2026-11-24 | contract-change FLF-471 (đổi mẫu: một lô dịch hỏng không còn làm 502 cả lượt áp dụng) | Additive. Áp dụng không còn trả `502 TEMPLATE_MIGRATION_TRANSLATION_FAILED` khi model trả lô dịch không hợp lệ (key lạ / lệch hình dạng / chép nguyên câu / lỗi parse 422) — phần chưa nhận được thử lại bằng chia đôi lô; đơn vị vẫn hỏng sau cùng giữ chữ gốc, không chặn áp dụng. Mã lỗi trên chỉ còn cho lỗi nhà cung cấp thật / hết credit / lượt bị huỷ. `TemplateMigration` thêm `untranslated_keys: string[]`; `MigrationDto` thêm `translation_summary: { translated, untranslated, sections: [{ section_id, title }] } | null`. Xem §Đổi mẫu (FLF-395 lát 5b) "Dịch (D9)" |
| 2026-11-26 | contract-change FLF-450 (khớp Business Flow mảng Import: sub-task 453, 455, 456, 460, 461, 462, 454) | Additive + đổi hành vi, client cũ bỏ qua field mới thì vẫn chạy. **Trạng thái mới `reviewing`** (FLF-453, `incomplete → reviewing → drafting`; dừng / tiếp tục được): `POST /import/review/run` chạy vòng rà soát phần có sẵn chế độ 3/4 sau khi người dùng xác nhận credit, `POST /import/review/stop` giữ tiến độ. **`fields_review` được dùng lại làm bước 1.6** (FLF-462): `PATCH /import/fields` nhận thêm `guidance[]`, `content_mismatch[]`, `confirm_all`; `GET /import` trả `extraction.review_guidance`, `review_content_mismatch`. **#`PATCH /import/mapping`** (FLF-460) nhận thêm `section_id` và `scope` (`out_of_scope`, `in_scope` hoặc `auto`), dùng được ở `extracting` chưa Bắt đầu và ở `fields_review`; sau baseline trả `409 IMPORT_INVALID_STATE`; `structure_preview.sections[]` thêm `uncertain`, `matched_title`, `block_id`. **`PATCH /import/document-language`** (FLF-456, mới): chỉ khi file chỉ còn khung và trước Bắt đầu, `409 IMPORT_INVALID_STATE` nếu không; `GET /import` thêm `skeleton_language { visible, file, selected }`; `credit_estimate` thêm `translate_batches`; `setDocumentLanguage` trả `409 DOCUMENT_LANGUAGE_LOCKED` khi dự án có file nền. **`GET /import/layout-preview` và `POST /import/layout-preview/confirm`** (FLF-461, mới, chế độ 4 bước 2.9a): xem trước bố cục mới, xác nhận mới áp (`TemplateProfile.layout_confirmed_at`); chế độ 3 trả `applicable: false`, POST trả 409. `ImportedDocument` thêm `foreign_project` (FLF-458). Phân loại Ngoài phạm vi theo loại nội dung 29148 (FLF-455) và chỉ rà mục cần ở bước 1.9 (FLF-454) không đổi endpoint. |
| 2026-11-26 | contract-change FLF-461 (nhóm D, additive + đổi hành vi) | `GET /import/layout-preview` thêm `ready` (mọi mục file còn thiếu đã soạn xong, `remaining === 0`) và `remaining`; `confirmed_at` là `null` khi bố cục đã đổi sau lần xác nhận (dấu bố cục `TemplateProfile.layout_confirmed_signature`). `POST /import/layout-preview/confirm` trả `409 LAYOUT_NOT_READY` khi chưa `ready`. Ký baseline chế độ 4 (`POST /projects/:id/baseline`, nộp duyệt) trả `409 LAYOUT_NOT_CONFIRMED` khi chưa xác nhận bố cục. Chưa xác nhận: xuất bản nháp vẫn dựng trên file khách, mục FlintFlow soạn thêm thành heading mới, mục Ngoài phạm vi chưa xuống cuối. |
| 2026-11-26 | contract-change FLF-456 (nhóm D, additive) | `GET /projects/:id` thêm `document_language_locked` (boolean): dự án có file nền (`hasBaseFile`) khoá ngôn ngữ, cùng điều kiện `PATCH /projects/:id/document-language` trả `409 DOCUMENT_LANGUAGE_LOCKED`; FE dùng cờ này thay vì tự suy từ `mode` / `converted_from`. |
| 2026-11-26 | contract-change FLF-453 (nút Rà soát bằng AI từng mục, additive) | Endpoint mới `POST /import/review/section` `{ import_id, section_id, confirm? }` ở `reviewing`: không `confirm` ⇒ chỉ báo credit riêng của mục (`{ section_id, calls, credits }`, không gọi AI, không trừ); `confirm: true` ⇒ chạy lô rà như vòng cụm (cờ vàng `import_review`), vẫn `reviewing`; hết credit / lỗi ⇒ `{ import }` đang `paused`. `409 IMPORT_INVALID_STATE` khi mục không thuộc nhóm chỉ-Code-kiểm có chữ để rà. `GET /import` `review` thêm `optional_sections[] { section_id, title, calls, credits }`. |
| 2026-11-26 | contract-change FLF-458 (nhóm D, additive + đổi hành vi) | `GET /import` `credit_estimate` thêm `reference_documents` và `reference_credits` (tài liệu tham khảo đang chờ đọc); `credits` / `ai_calls` đã cộng phần này. `POST /import/extract` (Bắt đầu) đọc luôn các tài liệu đó cùng lượt; hết credit ⇒ `402 INSUFFICIENT_CREDIT`, tài liệu giữ `pending`. `POST /documents/summarize` hết credit giữa chừng cũng giữ `pending` (không còn `failed`). |
| 2026-11-19 | contract-change FLF-445 (chế độ 1: nhóm cờ thành change request) | Additive. #16 `POST …/change-requests` nhận `flag_ids?` (1-50 id cờ mở); mã lỗi mới `400 FLAG_NOT_OPEN`, `400 CR_TOO_MANY_LOCATIONS`, dùng lại `404 FLAG_NOT_FOUND`. `ChangeRequest.flag_ids: string[]` ở #16, #17, #18 và mọi chi tiết CR (`[]` với CR cũ). Cờ thuộc CR chưa kết thúc không vào hàng việc chờ quyết (`pipeline-contract.md` #51) |
| 2026-11-12 | FLF-404 (danh sách dài tải theo trang) | Additive, client cũ không đổi: `GET /projects` có `?page` ⇒ một trang + `meta { page, limit, total, totalPages }`, nhận thêm `limit` (≤ 100, mặc định 24), `status`, `mode`, `q` (tên, không dấu), `sort` (`created` · `updated` · `opened`, chưa mở xếp cuối), `folder` (id hoặc `none`); không có `page` ⇒ mảng như cũ. `GET /admin/feedback` nhận `page`, `limit` (≤ 100, mặc định 20), `q` (nội dung / email / tên người gửi, không dấu), `meta` thêm `page`, `limit`, `totalPages`. `GET /admin/template-gaps` nhận `page` (mặc định 1; `limit` giữ ≤ 500, mặc định 50), `rows` là một trang sau khi gom, `meta` đếm toàn bộ. `GET /admin/ai-cost` nhận `page`, `limit` (≤ 100); không `limit` ⇒ trả mọi dòng như cũ; `totals` luôn trên toàn bộ nhóm |
| 2026-11-12 | FLF-405 (giới hạn token tài liệu tham khảo) | Additive. `POST /projects/:id/documents` thêm hai mã `413`, chưa lưu, chưa upload, không tốn credit — trần một lần tải kiểm ngay sau khi Code trích chữ; trần dự án kiểm **sau** bước kiểm trùng / hỏi bản mới (FLF-398), nên file sát trần vẫn được hỏi "Thay bản cũ" trước: `DOCUMENT_TOO_LONG` (`meta { file, token_count, limit }`, trần mỗi lần tải = env `REFERENCE_MAX_TOKENS_PER_UPLOAD`, mặc định 100 000) và `PROJECT_DOCUMENT_QUOTA_EXCEEDED` (`meta { file, token_count, used, limit }`, trần tổng dự án = `plan.config` `maxReferenceTokens` theo gói của org: Free 200 000, Pro 1 000 000). `used` = tổng `tokenCount` tài liệu còn hiệu lực (bỏ bản `supersededBy`, bỏ bản parse lỗi); `replace_document_id` ⇒ trừ token bản bị thay. Parse lỗi vẫn lưu `failed`. Tài liệu đã có không bị chặn / xoá. `GET /projects/:id/documents` trả thêm `meta { tokens_used, tokens_limit, tokens_per_upload_limit }`. Token ước lượng ký tự / 4. Không áp cho tài liệu bổ sung của CR |
| 2026-11-12 | FLF-412 (mẫu còn chữ cũ: Bỏ chữ theo vùng) | Additive: endpoint mới #5b `PATCH /import/drop-text`; #4 thêm `text_sections: { key, title, level, dropped }[] | null` (chỉ trước Bắt đầu). #8d lưu **khung** (luật mẫu khung tự lưu) thay vì nguyên file. `OrgTemplateHeading.has_text?` (file mẫu còn chữ thật dưới heading) ở chi tiết bản mẫu. Đổi mẫu: mục thiếu chỉ in chữ hướng dẫn + hàng tiêu đề bảng của mẫu đích |
| 2026-11-12 | contract-change FLF-410 (Screen Layout = mockup SVG theo theme dự án) | Additive. `Project` thêm `screenTheme` (`{ primaryColor, domain, platforms }`, mọi field mặc định `null`; trả ở mọi response `Project`) và `screenMockups[]` (nội bộ, đọc qua #1d). Endpoint mới #1c `PATCH /projects/:id/screen-theme` và nhóm #1d `screen-mockups` (tóm tắt / ước tính / chạy nền 202 / dừng / dùng ảnh gốc / ảnh gốc). Dự án import: ảnh gốc màn giữ nguyên tới khi người dùng chọn vẽ lại; mục có nhiều ảnh màn hình ⇒ thay hết. Không đổi `spine.schema.ts`, `renderFixSchema`, `ActionType` |
| 2026-11-12 | FLF-403 (thư viện mẫu tải dần) | Additive: `GET /orgs/:orgId/templates` nhận `?page`, `limit` (≤ 50, mặc định 20), `q`, `sort` (`uses` · `recent` · `name`); có `page` ⇒ trả một trang + `meta { page, limit, total, totalPages }`, `q` tìm không phân biệt dấu theo tên mẫu / tên file. Không có `page` ⇒ y như cũ (mảng, tối đa 100) cho ô chọn mẫu lúc tạo dự án |
| 2026-11-17 | FLF-437 (đề xuất mẫu từ dự án, UC-85 / UC-88) | **Breaking, bỏ endpoint**: `POST /projects/:id/import/save-to-org`, `GET /projects/:id/template-skeleton`, `POST …/template-skeleton/decisions`, `…/suggest`. **Hành vi**: sau baseline không còn tự đăng khung + gắn `template_ref`; tạo đề xuất (`template_proposals`) chờ tác giả / Lead. Additive: `GET/POST /projects/:id/template-proposal`, `POST …/send|save|decline`, `GET /orgs/:orgId/template-proposals[/:proposalId]`, `POST …/:proposalId/approve|reject`; `OrgTemplateSummary.skeleton_source_project_name`; thông báo `template_proposal_submitted|approved|rejected`. Xem §Đề xuất mẫu từ dự án |
| 2026-11-12 | contract-change FLF-403 (gỡ thư viện nội dung tổ chức) | **Breaking, bỏ endpoint**: `/orgs/:orgId/content-library` (GET/POST/PATCH/DELETE), #8e `GET /projects/:id/library-matches`, #8f `POST /projects/:id/library`; mã lỗi `ORG_CONTENT_DUPLICATE`, `ORG_CONTENT_NOT_FOUND`, `CUSTOM_SECTION_EMPTY`, `CUSTOM_SECTION_NOT_FOUND` không còn. Lý do: nội dung mục riêng (References, Document Conventions…) thuộc từng dự án, khớp theo tiêu đề giữa các dự án là sai giả định; phần dùng lại được là khung mẫu (`OrgTemplate`). Collection `org_content_entries` không còn được đọc / ghi |
| 2026-11-11 | FLF-395 (đổi mẫu, lát 5c: sửa sau review) | Additive: `PATCH …/mapping`, `POST …/restore`; `MigrationDto` thêm `broken_links`, `revertable`, `revert_blocked_reason`, `previous_template`, `language.switches_document_language`; trạng thái `reverting`, `apply_failed`; lựa chọn `drop_from_print` cho mục khung (đổi: `delete` chỉ còn cho mục riêng chữ tự do); `call_kind` mới `template_migration_resolve` (3 credit / lượt); rào `409 TEMPLATE_MIGRATION_APPLYING` cho ghi bản nháp khi đang đổi mẫu; dự án mode 2 / từ FPT chỉ đổi ngôn ngữ tài liệu. Xem §FLF-395 "lát 5c" |
| 2026-11-11 | FLF-395 (đổi mẫu, lát 5b: áp dụng) | Additive: endpoint mới `POST /projects/:id/template-migrations/:migrationId/apply` và `…/revert`; trạng thái migration mới `reverted`; CR nguồn `template_migration` (ngoài nguồn nhận khi tạo CR); job `system/recover-template-migrations`; mã lỗi mới `TEMPLATE_MIGRATION_{SPINE_REJECTED,LINKS_BROKEN,REVERT_BLOCKED,TARGET_UNAVAILABLE,BUILD_FAILED,TRANSLATION_FAILED,NO_SNAPSHOT}`; binding version thêm `strip_template_text`. Xem §FLF-395 "Đổi mẫu — áp dụng, hoàn tác" |
| 2026-11-10 | FLF-395 (đổi mẫu, lát 4: dựng file nền) | Additive: `TemplateVersionSummary.published_by` (`{ id, name | null }`, người tạo / đăng bản) và `OrgTemplateSummary.skeleton_source_project_id` (dự án nguồn của mẫu khung tự lưu) trong `GET /orgs/:orgId/templates`; không endpoint mới. Dựng file nền là nội bộ, chưa có API (áp dụng ở lát sau); mã lỗi mới `TEMPLATE_MIGRATION_FILE_TOO_LARGE` (422) |
| 2026-11-10 | FLF-395 (đổi mẫu, lát 3: chuẩn bị) | Additive: endpoint mới `POST/GET /projects/:id/template-migrations`, `GET …/:migrationId`, `PATCH …/:migrationId/pairs`, `POST …/:migrationId/confirm-mapping`, `PATCH …/:migrationId/decisions`, `POST …/:migrationId/ready`, `POST …/:migrationId/cancel`; collection `template_migrations`; xoá bản / họ mẫu bị chặn khi có lần đổi mẫu chưa kết thúc trỏ tới (`409 ORG_TEMPLATE_IN_USE_BY_MIGRATION`). Chưa dựng file nền / áp dụng / hoàn tác / dịch. Xem §FLF-395 "Đổi mẫu" |
| 2026-11-10 | FLF-395 (tự lưu khung mẫu, lát 2) | Additive: tự lưu khung mẫu tổ chức sau baseline cho dự án mẫu tự do; endpoint mới `GET /projects/:id/template-skeleton`, `POST …/template-skeleton/decisions`, `POST …/template-skeleton/suggest`; `call_kind` mới `skeleton_generic_names` (1 credit); thông báo `skeleton_headings_pending`; `OrgTemplateSummary.skeleton` + `pending_count`. Xem §FLF-395 "Tự lưu khung mẫu" |
| 2026-11-10 | FLF-395 (version mẫu tổ chức, lát 1) | Additive + siết quyền: `OrgTemplate` thành họ mẫu, mỗi bản một `OrgTemplateVersion`; endpoint mới `POST /orgs/:orgId/templates`, `POST …/:templateId/versions`, `GET …/versions/:version`, `POST …/versions/:version/publish`, `DELETE …/versions/:version`; #8c nhận `version?`; #8d nhận `template_id?` và **chỉ Lead** (Analyst ⇒ `403 ORG_ROLE_FORBIDDEN`); xoá mẫu / bản chỉ Lead; `OrgTemplateSummary` thêm `latest_version`, `project_count`, `versions[]`; `GET /projects/:id` thêm `template_update`; `Project.template_ref`; `ImportedDocument.org_template_version`; thông báo `template_version_published`; .docx bị chặn theo byte giải nén thật + số mục. Xem §FLF-395 cuối file |
| 2026-11-06 | FLF-360 (AI quá tải lúc import: tự đọc lại) | Additive: #4 trả thêm `reread: { kind: "images" \| "text", done, total, section_id } \| null` (đang đọc lại — FE hiện "Đang đọc lại ảnh N/M"). Hành vi §4.10: lô chữ lỗi tạm thời (quá tải, 503, 429 không phải hết tiền, timeout, mạng) đọc lại tối đa 3 lượt giãn dần rồi mới `paused: resume_later`; ảnh `unavailable` đọc lại sau khi chạy hết các mục; lỗi AI không tự khỏi ghi `diagram_images.kind = failed` (không đọc lại). Ảnh vẫn chưa đọc được sau bản 0.1 ⇒ job nền `import/reread-images` đọc lại theo lịch, ghi lô `by: import` (không version mới), đóng cờ `import_image_unread`. `credit_estimate` tính cả ảnh chờ đọc lại |
| 2026-11-06 | FLF-278 (dự án "Upload SRS có sẵn": tải về giống file upload) | Hành vi, không đổi shape: export / version của dự án có sẵn (mẫu công ty hoặc cấu trúc FlintFlow đủ mục) dùng file upload làm nền, mục chưa đổi in nguyên văn, bảng lịch sử không thêm dòng import; SRS có field không còn 422. Xem §FLF-278 "Dự án Upload SRS có sẵn" |
| 2026-11-05 | FLF-278 (kết quả đọc theo loại dự án; bảng mẫu trống) | Hành vi, không đổi shape: #8b chỉ cho dự án mới theo mẫu bắt buộc (dự án có sẵn ⇒ `409 IMPORT_INVALID_STATE`); #8 `complete: true` ở `incomplete` bị chặn với dự án mới theo mẫu bắt buộc (`409`, `meta.allowed = ["drafting"]`). Bảng mẫu chỉ có tiêu đề + hàng chỗ trống tính là trống ở I-5 / cờ `template_section_empty`, không sinh item ở I-4. Xem §FLF-278 "Luồng 2 cho phần thiếu" |
| 2026-11-04 | contract-change FLF-364 (chữ hướng dẫn `[ ]` / `{ }`) | Luật hướng dẫn chỉ `[ ]` / `{ }`; `guidance` nguyên văn ≤ 4 000 + `guidance_by?` + `guidance_blocks?`; `table_map[].guidance?`; prompt C-4 kèm hướng dẫn mẫu — xem §FLF-364 cuối file |
| 2026-11-04 | contract-change FLF-363 (ngân hàng phần chung FPT + IEEE 29148) | `template_family` enum mới `fpt` · `ieee29148` · `mixed` (nhãn báo cáo; giá trị cũ đọc ra `ieee29148`, script `migrate:template-family`); `template_section?` = id phần của ngân hàng; heading thêm `content_mismatch?` — xem §FLF-363 cuối file |
| 2026-10-29 | contract-change FLF-278 (mẫu bắt buộc: Luồng 2 cho phần thiếu, phần nhỏ `slot:*`, thư viện tổ chức) | Additive — xem §FLF-278 cuối file. Trạng thái import mới `drafting` (`incomplete → drafting → delivered`); endpoint mới #8b `POST /import/continue`, #8c `POST /import/from-org`, #8d `POST /import/save-to-org`, #8e `GET /library-matches`, #8f `POST /library`, `/orgs/:orgId/templates`, `/orgs/:orgId/content-library`, admin `GET /admin/template-gaps`; `heading_map[].guidance?`; `section_id` nhận thêm `slot:*`; cờ vàng `template_section_absent` / `template_section_empty` |
| 2026-10-27 | contract-change FLF-336 (I-5 so cấu trúc đích, lát 1) | Additive. Trạng thái import mới `incomplete` (`baselining → incomplete → baselining`), không có v0 ở trạng thái này; `TemplateProfile.target_structure` (`present / missing / out_of_scope`, `resolved_mode` 1 / 3 / 4) trả ở #4 và #9; #8 nhận `complete: true` để đi tiếp từ `incomplete`; #9 mở từ `incomplete`. Chưa làm: vòng rà soát phần có sẵn, Luồng 2 chỉ cho phần thiếu, xem trước bố cục, ghi vào file khách |
| 2026-10-27 | contract-change FLF-338 (rút yêu cầu từ tài liệu thô, lát 1 sau baseline) | Additive. Endpoint mới #31a–#31c (`/documents/:documentId/extract`, `/extract/approve`); `CR_SOURCE_KINDS` / `NEW_CR_SOURCE_KINDS` thêm `reference_document`; `call_kind` mới `extract_requirements` (3 credit); mã lỗi `EXTRACTION_*`. Collection mới `requirementextractions`. Chưa làm: trần token theo file / dự án, nhánh trước baseline, đi tiếp từ C-3 với vị trí có sẵn (CR tạo ở `draft`, đi C-2 như thường) |
| 2026-10-27 | contract-change FLF-337 (mức duyệt sau baseline) | Hành vi: #24 `verify` ở `review_mode = milestones` tự gọi #25 khi đạt ⇒ `written` (pipeline-contract 4f đổi mức duyệt dùng được ở mode 1) |
| 2026-10-27 | contract-change FLF-335 (chọn dự án mới / có sẵn, Code suy ra chế độ) | Additive + bỏ lỗi: #1 nhận `source` + `has_required_template`, BE suy ra `mode`; `customer_template` không còn `501` (quy về `import` + mẫu bắt buộc); `Project` thêm `start_kind`, `has_required_template`, `template_intent`. #2 nhận field text `intent` ∈ `fixed \| free`; `ImportedDocument` thêm `intent`. Chế độ thật 1 / 3 / 4 quyết định ở bước so cấu trúc đích (FLF-336) |
| 2026-10-23 | contract-change (quyền Lead/Viewer) | `POST /release` nay đòi **Lead** (403 `ORG_ROLE_FORBIDDEN`). Viewer: `GET /versions/:v/download` chỉ cho bản release (`x.0`) và v0, `variant=tracked` ⇒ 403; `GET /import`, `/gap-report`, `/step-plan`, `/change-requests*` ⇒ 403. |
| 2026-10-20 | FLF-312 — bỏ bắt buộc mẫu FPT | Gap report bỏ `missing_fpt_sections[]`, `missing_sections[]`, `unmapped_headings[]` và các `totals` tương ứng; `TemplateProfile` bỏ `required_sections`; #32 bỏ `missing` — đầu mục FPT file không có ⇒ `hidden`, có heading mà trống ⇒ `enabled`; #33 `CORE_STEP_REQUIRED` chỉ còn cho bước luôn chạy / step đã có dữ liệu — breaking (FE cập nhật cùng đợt) |
| 2026-10-31 | contract-change FLF-324 (ký pháp ERD theo dự án) | Additive. `Project` thêm `erdNotation` (`chen` \| `crowsfoot` \| `idef1x`, mặc định `chen`; dự án cũ thiếu field đọc là `chen`; trả ở `GET /projects`, `GET /projects/:id` và mọi response trả `Project`). Endpoint mới #1b `PATCH /projects/:id/erd-notation`. Ký pháp **không** nằm trong Spine; vào hash hình ERD (`renderedDiagramHash`) nên đổi ký pháp làm hình ERD cũ (`diagram_stale`). `POST /projects` không nhận `erdNotation` (luôn `chen`, đổi bằng #1b) |
| 2026-11-14 | contract-change FLF-418 (mức Sequence Diagram, ký pháp ERD chưa chọn) | Additive. `Project` thêm `sequenceLevel?` (`system` \| `component`, không default). `erdNotation` **bỏ default** `chen`: dự án chưa chọn không có field (`GET` không trả field; FE và renderer đọc là `chen`), bước S-4.5 hỏi ký pháp trong khung chat; S-5.4 lần đầu hỏi mức Sequence. Endpoint mới #1b2 `PATCH /projects/:id/sequence-level`. Dự án cũ: `npm run migrate:erd-notation-unset` gỡ `chen` ở dự án chưa có ERD và chưa trả lời câu hỏi ký pháp |
| 2026-10-08 | contract-change FLF-265 | #1 `POST /projects` thêm `documentLanguage?` (`vi \| en`); endpoint mới #1a `PATCH /projects/:id/document-language`, mã `409 DOCUMENT_LANGUAGE_LOCKED`. `Project` thêm `documentLanguage?` (dự án cũ không có field: mode 2 đọc `en`, mode 1 đọc theo `TemplateProfile.language`). Phần dịch / render ở `pipeline-contract.md` §3 cùng ngày |
| 2026-10-08 | ước tính credit I-4 | §4.15: #4 thêm `credit_estimate?` (số lượt AI + credit còn phải chạy + credit khả dụng của ví org); #10 chạy tiếp từ lô AI bị dừng, không gọi lại lô đã xong — chỉ thêm field |
| 2026-10-08 | upload lớn + finalize nền | §4.16: file #2/#11 tối đa 40 MB (`413` có `meta.max_mb`); #8 và #10 (`checking`/`baselining`) trả ngay, chạy nền, FE poll #4; `finalizeResponseSchema.baseline`/`flags` nullable (luôn `null`); `paused: resume_later` đặt được ở `baselining` (job finalize lỗi / mất ⇒ hoàn về trước finalize) — contract-change, chờ 4/4 |
| 2026-10-08 | hybrid retrieval C-3 | §4.17: `found_by` thêm `vector`, `changeLocationDtoSchema.vector_score?` — chỉ thêm field / giá trị enum, mặc định tắt (`EMBEDDING_PROVIDER=off`) |
| 2026-10-08 | UC-49 (comment) | #16 `createChangeRequestSchema` thêm `comment_id?` (tuỳ chọn, additive): "Create CR from comment" — xem `pipeline-contract.md` endpoint 28–31 |
| 2026-10-06 | mục FPT không bắt buộc | #32 / gap report: hồ sơ luật mode 1 loại `section_empty` — đầu mục FPT thiếu không còn cờ đỏ, không chặn release; cờ cũ đang mở tự đóng ở lần tính lại cờ kế tiếp. Hình API không đổi |
| 2026-10-06 | nhãn field 1.9 | §4.14: `ReviewField.entity_name?` — tên phần tử cho nhãn field cần xác nhận (field ảnh chỉ còn `kind` sau khử trùng FLF-252 không còn trơ "Tác nhân A01 — Loại") — chỉ thêm field |
| 2026-10-05 | FLF-251 / FLF-252 | §4.14: `table_map` thêm `role?` + `samples?`, chỉ còn bảng ở section có trích, thêm giá trị `field_path` (cột FlintFlow xuất ra, bảng 3.1.4, ma trận phân quyền); profile thêm `record_of_changes` + `template_family`, heading thêm `template_section?`, #8 thêm `record_of_changes?`, section tính năng có trích — chỉ thêm field, contract-change, chờ 4/4 |
| 2026-09-24 | Gemini quá tải | §4.10: đọc ảnh lỗi sau mọi lượt thử không còn `paused` — ảnh `unavailable` + cờ vàng. Skill Gemini thêm `fallbackModels` (`gemini-3.6-flash`, `gemini-3.5-flash-lite`); log AI ghi model thật sự trả lời. Hình API không đổi |
| 2026-09-24 | mode 1 v3 — sơ đồ gốc | §4.13: giữ ảnh sơ đồ gốc khi import (`CustomBlock.diagram`), không in PlantUML cùng loại, cờ vàng `original_diagram_stale`, `found_by: "diagram"` + đề xuất vẽ lại do code (C-4), C-5 bỏ `diagram_stale` khỏi "lỗi đỏ mới" — thay hành vi finalize §4.10, contract-change, chờ 4/4 |
| 2026-09-24 | mode 1 v3 — phase 8 | §4.12: `POST …/amend` + `amendments[]`, cạnh `… → clarifying`, 3.4 cộng dồn vị trí, `owner-step-draft` nới trạng thái + mục riêng — contract-change, chờ 4/4 |
| 2026-09-24 | mode 1 v3 — phase 7 | §4.11: `materials[]` + `missing_info[]` của CR, `proposal.assumptions[]`, `POST`/`DELETE …/materials`, câu trả lời 3.3 được trống, `clarifications[].suggestions` (đáp án gợi ý), `call_kind` `cr_material_image`, mã `CR_MATERIAL_LIMIT` · `CR_MATERIAL_UNSUPPORTED` · `CR_MATERIAL_EMPTY` · `CR_MATERIAL_NOT_FOUND` — contract-change, chờ 4/4 |
| 2026-09-22 | mode 1 v3 — phase 5 (FLF-187) | §4.10: `call_kind` `import_extract_diagram`, `ReviewField.origin` thêm `vision`, cờ `import_image_unread`, ảnh gốc giữ trong bản render (`image_ref`) — contract-change, chờ 4/4 |
| 2026-09-22 | mode 1 v3 — phase 2 | §4.9: tạo CR bỏ nguồn `chat`, `preview_id` + `seed`, `found_by: preview`, endpoint `owner-step-draft` (3.9), `CR_NO_OWNER_STEP`, lý do bắt buộc khi duyệt, bản có đánh dấu `variant=tracked` + `has_tracked_file` — contract-change, chờ 4/4 (gom với §4.8) |
| 2026-09-22 | mode 1 v3 — phase 1 | §4.8: `CHANGE_REQUIRES_CR` từ baseline v0, bỏ `meta.change_request` (không tự tạo CR), `prefill.source`, preview `meta.requires_cr`, `MODE1_NO_STEPS` · `MODE1_NO_SIGNOFF` · `MODE1_NO_WAIVE`, `IMPORT_REUPLOAD_NO_STAMP`, C-3 cho mọi mục FPT trống + `assumptions`, luật S-9 khi tính cờ mode 1 — contract-change, chờ 4/4 |
| 2026-09-20 | Dọn nợ sau V4 | §4.7: `/changes`, `/reconcile`, `/undo` sau v1 tạo CR nguồn `verbal` kèm `meta.change_request`; gap report `unrendered_diagrams`; `section_title` của phần nối; `found_by` bỏ `mention` trùng `spine_link` — chỉ thêm field / nới rộng |
| 2026-09-19 | FLF-186 (mode 1 v2, V4) | §4.6: vị trí CR theo path Spine (DTO location), `PATH_LOCKED`, `CR_VALUE_CHANGED`, PATCH vị trí `new_value`/`spine_ops`, version/release = render Spine, blocks/compare/re-upload từ file render, chat sau v1 tạo CR (`meta.change_request`) — contract-change, chờ 4/4 |
| 2026-09-19 | FLF-184 (mode 1 v2, V2) | §4.5: `RenderedDocument` theo layout file upload, #14 `variant=original`, `has_original_file`, gap report `missing_fpt_sections` + `layout[]` — chỉ thêm field, kèm lô contract-change V0 |
| 2026-09-19 | FLF-182 (mode 1 v2, V0) | §4: `steps[].status = skipped`, `custom_sections[]`, section `custom:<id>`, `layout[]`, #32–#33 step-plan, CR nguồn `chat`, `CORE_STEP_REQUIRED`, `STEP_NOT_IN_PLAN`, `CHANGE_REQUIRES_CR` chỉ sau baseline v1 — chờ 4/4 |
| 2026-09-19 | FLF-171 (việc A sau P2) | #6, #10: I-4 chạy nền, trả ngay `extracting`; FE poll #4. Hình request/response không đổi, chỉ đổi thời điểm trả — cần nhóm duyệt như contract-change |
| 2026-09-18 | FLF-171 (P1) | Bản đầu tiên, nhóm chốt và đóng băng cùng ngày. Đi kèm contract-change `Baseline.type` + `doc_version` trong `pipeline-contract.md` §3 (nhóm duyệt 4/4) |

- **FLF-331 (2026-10-26) — I-1 nhận diện SRS bằng Code**: preflight thêm mã `NOT_SRS` (từ chối CV / hoá đơn / test plan / biên bản họp / hợp đồng trước khi tốn credit, `IMPORT_FILE_REJECTED` như các mã khác) và `preflight.document_kind` (loại + độ tin + lý do, additive, bản ghi cũ `null`). File có dấu version FlintFlow không phân loại lại. Ngưỡng / danh sách tín hiệu ở `src/modules/import/srs-detect.ts` `SRS_DETECT_CONFIG`.

## FLF-330 (2026-10-26) — CR kiểu GitHub: xác nhận là ghi ngay, Lead duyệt cả gói một lần

Business-flow §3.2 (C-6, C-7), §2 "Bản nháp / Gói duyệt / Baseline". **Đổi luật + additive** ⇒ PR nhãn `contract-change`.

- **#25 `POST …/change-requests/:crId/submit`** nay là **C-6 BA xác nhận**: `ready_to_submit` ⇒ Code kiểm lại trên nội dung hiện tại (`CR_VALUE_CHANGED` nếu lệch) ⇒ ghi Track Changes vào bản nháp **ngay** ⇒ `written` (có `result_doc_version`), mọi group ghi nhận `approved` bởi chính người xác nhận. Không còn `in_review` cho CR mới; vị trí BA muốn bỏ thì đặt kết luận `not_related` trước khi xác nhận (#27). `in_review` + #26 `groups/:gid/decision` + `revise` / `close` chỉ còn cho CR tạo trước FLF-330 (script `npm run migrate:cr-package` đưa chúng về `ready_to_submit` để BA xác nhận lại).
- **Gói duyệt (C-7)** — không có model riêng: gói = mọi CR `written` **và thay đổi hệ thống** kể từ lần phát hành trước (suy từ `DocVersion.cr_revision` + `DocVersion.system_change`, FLF-466), trạng thái chờ nằm ở `Spine.baseline_submission` (cùng field với nộp baseline mode 2 ⇒ `DRAFT_LOCKED` / `PACKAGE_PENDING` khoá mọi đường sửa):
  - `GET /projects/:id/review-package` → `reviewPackageSchema` `{ status: drafting | pending | changes_requested, base_version ("v0" / "1.0"), latest_version, next_version, draft_label ("1.0 · 3 thay đổi chưa duyệt" — đếm cả CR lẫn thay đổi hệ thống), change_requests[] (FLF-512: kèm `created_by_name`, `created_by_email` của tài khoản tạo CR, `null` khi tài khoản không còn; FLF-533: `source_comment: { comment_id, author, excerpt } | null` — comment đã thành / đã sửa bằng CR đó), **system_changes[]** (FLF-466: `{ version, type, ref, summary, created_by, created_by_name, created_by_email, created_at }`, theo thứ tự ghi, mỗi thay đổi hệ thống một dòng; gói chỉ có mục này vẫn gửi / phát hành được), red_open, concise_record_credits (FLF-492), submission, spine_version }`. Mọi vai trò trong org.
  - `POST /projects/:id/review-package/submit` `{ base_version }` (Lead, Analyst): quét lại cờ (hồ sơ mode 1, `at_baseline`), cờ đỏ > 0 ⇒ `422 RELEASE_RED_FLAGS_OPEN` (`meta.flags[]`); chưa có CR **và** chưa có thay đổi hệ thống ⇒ `409 PACKAGE_EMPTY`; đã gửi ⇒ `409 PACKAGE_ALREADY_SUBMITTED`. Đặt `baseline_submission = pending`, báo in-app `review_package_submitted` cho mọi Lead khác.
  - `POST /projects/:id/review-package/request-changes` `{ base_version, reason ≥ 10 }` (Lead): `baseline_submission = rejected` + lý do, mở khoá, báo người gửi `review_package_changes_requested`; không có gói chờ ⇒ `422 NO_PENDING_SUBMISSION`.
  - **Lead duyệt cả gói = `POST /projects/:id/release`** (#31, không đổi body): phát hành số chính như cũ, rồi xoá `baseline_submission` và báo người gửi `review_package_released`. Lead tự làm thì gọi thẳng, không qua bước gửi.
- **Khoá bản nháp khi gói chờ duyệt**: `POST /change-requests` (#16) và `#25 submit` trả `409 PACKAGE_PENDING`; `/changes`, `/reconcile`, `/undo` trả `409 DRAFT_LOCKED` như FLF-293.
- **Đánh số**: bản nháp sau mỗi CR vẫn là một `DocVersion` minor (`0.2`, `1.1`…) để giữ file Track Changes theo từng CR cho Lead xem diff — nhưng người dùng thấy `draft_label` (chỉ số chính); tên file bản nháp theo FLF-334.
- Thông báo mới: `change_request_written`, `review_package_submitted`, `review_package_changes_requested`, `review_package_released`.

## FLF-278 (2026-10-29) — dự án mới có mẫu bắt buộc: Luồng 2 cho phần thiếu, phần nhỏ, thư viện tổ chức

Bám business-flow (`docs/FlintFlow-Business-Workflow-Overview.png`): dự án mới có mẫu bắt buộc đi **Luồng 1 → Luồng 2 tại 2.4**,
mẫu bắt buộc = "chỉ mẫu đó, không thêm phần, không đổi thứ tự", người dùng không gõ tay nội dung.

### Sửa I-5 (lát 1, không đổi shape)
- Mục riêng (heading không map, `custom:*`) có chữ thật ⇒ `present` (trước đây luôn `missing`).
- Chữ hướng dẫn của mẫu (`[…]`, "This section describes…", ô `[Name]`) không tính là nội dung (`shared/utils/instruction-text.ts`).
- Bản in dự án `template_intent = fixed`: `TemplateLayout.fixedTemplate` ⇒ không chèn mục FlintFlow ngoài mẫu (feature / function
  mới vẫn chèn dưới mục chức năng của mẫu).
- Cờ vàng mới (waive được, chỉ khi hồ sơ luật có layout mẫu): `template_section_absent` (mục FlintFlow có dữ liệu mà mẫu không có
  ⇒ không in), `template_section_empty` (mục riêng của mẫu chưa có chữ thật). Luật mục trống / cũ chỉ áp lên mục của mẫu.
- Heading bao của mẫu (mục riêng chỉ chứa mục con, vd "2 Overall Description" — `import/template-wrappers.ts`) mà không có chữ thật:
  không xếp `missing` ở I-5, không cờ `template_section_empty`, không vào `GET /admin/template-gaps`, FE không hiện "Nhờ AI soạn".
  Phần nối (mục riêng tiêu đề rỗng, FLF-184) không phải heading của mẫu ⇒ không thành dòng ở I-5.

### Luồng 2 cho phần thiếu (lát 3)
| # | Method + path | Body | Kết quả / lỗi |
|---|---|---|---|
| 8b | `POST /projects/:id/import/continue` | `{ import_id, base_version }` | `{ project_mode: "fpt", import_state: "drafting", current_step, spine_version }`. **FLF-388:** chỉ còn cho **bản ghi cũ** dừng ở `incomplete` (finalize mới tự sang Luồng 2). Điều kiện: `template_intent = fixed` và `target_structure.resolved_mode = 3` — áp dụng cả dự án có sẵn (bỏ điều kiện `start_kind = new`); chế độ 4 (cần 2.9a — chưa hỗ trợ) ⇒ `409 IMPORT_INVALID_STATE` (`meta.resolved_mode`). Cùng lõi với lần tự chuyển: khung mẫu ⇒ soạn đủ mục mẫu; SRS đã viết ⇒ chỉ soạn mục thiếu, mục đã viết giữ chốt + Spine mốc cho bản in nguyên văn |

Ràng buộc theo loại dự án (2026-11-05): ở `incomplete`, dự án **mới** theo mẫu bắt buộc chỉ đi #8b — #8 với `complete: true` trả
`409 IMPORT_INVALID_STATE` (`meta.allowed = ["drafting"]`), vì khoá mẫu còn trống thành bản gốc là vô nghĩa; FE chỉ hiện nút "Viết với
FlintFlow". Dự án **có sẵn** (người dùng upload để sửa tiếp SRS, 2026-11-06): một nút "Tiếp tục sửa với FlintFlow" = #8
`complete: true` (bản gốc 0.1 từ chính file rồi vào workspace); gap report (#9) tải ở workspace, không còn nút ở màn này. Heading
tính năng (`feature:*`) chỉ chứa chức năng con là heading bao (`template-wrappers.ts`), không thành mục "còn trống" ở I-5. Không đổi
shape.

I-5 / I-4 với bảng mẫu (2026-11-05, không đổi shape): bảng chỉ có hàng tiêu đề + hàng chỗ trống (`[FR-xxx]`, `[dd/mm/yyyy]`) là
**trống** (`missing`, cờ `template_section_empty`); bảng một hàng xét như nhãn | giá trị. Hàng chỗ trống không thành item tất định
ở I-4 (`deterministicTableItems`).

Hành vi: mở lại bước Brief B-1…S-1 (2.4–2.7; B-0 = 2.1–2.3 giữ bỏ qua), bước sở hữu mục thiếu giữ `pending`, `Project.mode = fpt` (luồng
tạo mới: chạy step, ký baseline), `import_state = drafting`, `documentLanguage` = ngôn ngữ file mẫu. Bản in theo layout mẫu. Ký
baseline 1.0 ⇒ FLF-318 đưa dự án về mode 1, lần import mẫu `drafting → delivered`; sửa sau đó qua CR (Luồng 3).

### Phần nhỏ `slot:*` + hướng dẫn soạn ở 1.5 (lát 2)
- `heading_map[].section_id` nhận thêm 13 phần nhỏ (`import/content-slots.ts`: `slot:vision`, `slot:scope`, `slot:assumptions`…). I-4
  trích chữ dưới heading vào collection của phần đó; bản in chỉ in phần đó dưới heading (`section-renderer#renderContentSlot`);
  mục FPT cha không chèn lại. Slot + mục FPT cha cùng có heading ⇒ #5 `409 IMPORT_INVALID_STATE` (`meta.overlaps`).
- Matcher gợi ý slot cho heading chưa khớp theo từ khoá (độ tin 0.7 ⇒ luôn qua 1.5).
- `heading_map[].guidance?: string` — chữ hướng dẫn của mẫu dưới heading (≤ 400 ký tự), chỉ để BA xem.

### Mẫu và thư viện cấp tổ chức (lát 5)
| Method + path | Quyền | Body | Kết quả |
|---|---|---|---|
| ~~`POST /projects/:id/import/save-to-org`~~ | - | - | **Bỏ ở FLF-437**: lưu cấu trúc dự án thành mẫu đi qua đề xuất UC-85 (§Đề xuất mẫu từ dự án) |
| `POST /projects/:id/import/from-org` | lead, analyst | `{ org_template_id, version?, intent? }` | 201 `{ import }` — import từ file đã lưu, không hỏi "bản mới nhất", mapping áp sẵn; `404 ORG_TEMPLATE_NOT_FOUND` (kể cả tổ chức khác) |
| `GET /orgs/:orgId/templates` · `DELETE …/:templateId` | thành viên · lead (FLF-395) | query `page?`, `limit?`, `q?`, `sort?` (FLF-403) | `OrgTemplateSummary[]` (+ `meta` khi có `page`) · `{ deleted, project_count }` |
| `GET /admin/template-gaps?limit=` | admin | — | `{ projects, rows[{ key, samples, projects, empty, suggested_destination }] }` |

Thư viện nội dung tổ chức (`content-library`, `library-matches`, `POST /library`) đã gỡ ở FLF-403 — xem nhật ký đầu file.

### Dự án "Upload SRS có sẵn": tải về giống file upload (2026-11-06, không đổi shape)

Dự án có sẵn (`start_kind ≠ new`, không chuyển từ mode 2) theo **mẫu cố định của công ty** hoặc **cấu trúc FlintFlow đủ mục**
(chế độ 1): `/export/word|pdf`, file version (#14) dùng **chính file upload** làm nền.

- **Mục chưa đổi** so với bản gốc 0.1 in nguyên văn: đoạn, bảng, ảnh, field, chú thích, bìa. Chưa có CR ⇒ bản tải về có chữ y
  hệt file upload, chỉ thêm stamp + watermark DRAFT.
- **Mục bị CR sửa** mới dựng lại từ Spine; bảng gốc dựng lại vẫn là bảng.
- **Bảng lịch sử** của file giữ nguyên. Không thêm dòng "Import SRS …" / "Baseline 0.1 signed"; mỗi CR thêm một dòng cuối bảng.
- **SRS có field** (chú thích hình SEQ, bookmark `_Ref`) không còn làm finalize lỗi `422 TEMPLATE_LAYOUT_UNAVAILABLE`.
- **Dự án có sẵn + mẫu cố định** vẫn chia đoạn nguyên văn (FLF-366). Chỉ mẫu bắt buộc của dự án mới không chia.
- **Mẫu công ty đã điền:**
  - tên chức năng / tính năng không bị gán phần nhỏ theo từ khoá;
  - "Functional Requirements" chứa heading từng chức năng là heading bao;
  - heading lặp có nội dung trích vào Spine không bị coi là trống (I-5, `template_section_empty`);
  - cờ sơ đồ của mục mẫu không có không chặn release;
  - CR nhắm được mục `slot:*`;
  - gap report gọi "Mục của mẫu", không đòi sơ đồ mẫu không có, `.docx` liệt kê mục còn trống.
- **Chế độ 4** (thiếu mục FlintFlow) vẫn in theo mẫu FPT.

### Bản xuất theo đúng file mẫu (2026-11-05, mở rộng D1)
Dự án `template_intent = fixed`: `GET /projects/:id/export/word|pdf` và file version điền nội dung vào **chính file mẫu đã
upload** (`render/template-docx-writer.ts`). Bìa, lề, styles, numbering, header/footer và heading của mẫu giữ nguyên;
FlintFlow không thêm bìa, mục lục, header/footer hay phụ lục cờ. Shape response không đổi (file `.docx` / `.pdf`).

Watermark DRAFT (2026-11-05): bản làm việc (`source=draft`) và tải version chưa phát hành (#14) **có** watermark chữ mờ "DRAFT"
như mẫu FPT — chỉ thêm shape vào header (mẫu không có header ⇒ một header chỉ chứa watermark, không chữ nào khác). Bản
`source=baseline`, file version lưu và bản release không có watermark.

Mapping lúc tách file (`matchProfile(…, { fixedTemplate: true })`) và lúc xuất dùng chung `bindFixedTemplateHeadings`:
- phần nhỏ theo tiêu đề;
- heading cha mà con cùng mục ⇒ heading bao.

Lỗi mới — cùng mã, hai nghĩa:

| HTTP | `code` | Khi nào |
|---|---|---|
| 409 | `TEMPLATE_LAYOUT_UNAVAILABLE` | Thiếu file mẫu / mapping / snapshot nguồn của version (không chứng minh được nguồn duy nhất) |
| 422 | `TEMPLATE_LAYOUT_UNAVAILABLE` | Có nguồn nhưng không điền an toàn được (`meta.reason`: chữ cùng đoạn với section break, field / object, cột bảng mơ hồ, ô gộp dọc…) |

Cả hai đều không tự chuyển sang mẫu chuẩn FlintFlow.

## FLF-334 (2026-10-29) — tên file tải về + stamp mang nhãn version

**Đổi tên file + additive stamp** ⇒ PR nhãn `contract-change`. Một quy tắc tên chung cho #14 (mode 1) và `export/word` / `export/pdf` (mode 2, `pipeline-contract.md` #18/#34), Word lẫn PDF (`versionFileName`, `doc-version/versioning.ts`). **(Đã đổi bởi FLF-466 phase 05: tên có mã dự án `<Tên>_<mã>_v2.0.docx`, bản nháp `<Tên>_<mã>_v1.3.docx`, xem changelog 2026-11-25; các ví dụ dưới là quy tắc cũ khi không có mã.)** Máy nhận dự án qua stamp (`flintflow_project_id`).

- `<tên>` = tên dự án, bỏ ký tự Windows cấm (`\ / : * ? " < > |` ⇒ `_`), giữ chữ Unicode; rỗng ⇒ `SRS`. Header luôn `Content-Disposition: attachment; filename*=UTF-8''<tên mã hoá>` (mode 2 trước đây là `filename="<slug ASCII>"`). `.pdf` = cùng tên, đổi đuôi.
- Release (`x.0`, x ≥ 1; mode 2: baseline): `<tên>_v2.0.docx`. Baseline `0.x` (bản import) không phải release nhưng bản xuất `source=baseline` không có watermark DRAFT ⇒ tên `<tên>_v0.1.docx` (FLF-356: giữ đúng số bản import, `_DRAFT` theo nội dung file), stamp vẫn `kind: draft`. Tải version `0.1` ở endpoint 14 có watermark ⇒ vẫn `<tên>_v0.1_DRAFT.docx`.
- Bản nháp mode 1 (**trước FLF-484**, nay thay bằng mục FLF-484 bên dưới): `<tên>_v<gốc>+<CR mới nhất>_DRAFT.docx` — gốc = version release (`x.0`) gần nhất trước nó (theo số, kể cả bản `1.0` chuyển đổi FLF-318), số bản import (`0.1`, dự án cũ `0.0`) khi chưa release (FLF-356); CR = mã CR cuối của version gần nhất (tính cả chính nó, sau gốc) có CR — bản nháp cũ trong lịch sử mang CR của chính nó. Không có CR (bản import `0.1`/`0.0`) ⇒ `<tên>_v0.1_DRAFT.docx`.
- Bản nháp mode 2: có baseline ⇒ `<tên>_v<baseline cuối>_DRAFT.docx`; chưa có ⇒ `<tên>_DRAFT.docx`.
- `variant=tracked` thêm `_tracked` trước `_DRAFT`; `variant=original` dùng `_original` thay `_DRAFT`.
- **Stamp** (`docProps/custom.xml`) thêm 3 property, chỉ ghi lên **file tải về / xuất ra** (file lưu trong GridFS không đổi; `variant=original` trả nguyên byte file upload):
  - `flintflow_base_version` — gốc như trên (`2.0`, `1.0`, `0`); mode 2 chưa baseline ⇒ không ghi.
  - `flintflow_latest_cr` — CR mới nhất của bản nháp mode 1; release / mode 2 ⇒ không ghi.
  - `flintflow_kind` — `release` | `draft`.
  - `flintflow_version` giữ nghĩa cũ (version nội bộ `1.2`, nhãn mode 2). File thiếu property mới (stamp cũ) ⇒ đọc ra `null`; preflight, import, re-upload chấp nhận y như trước.
- `ImportedDocumentDto.stamp` / `meta.stamp` của `IMPORT_STAMP_FOREIGN_PROJECT` (`docStampSchema`) thêm `base_version`, `latest_cr`, `kind` — đều `string | null`, mặc định `null`.

## FLF-484 (2026-11-25) — tên file bản nháp mang số phụ, nhãn đầu tài liệu, bản phát hành có Track Changes gộp

**Đổi tên file + nhãn + hành vi tải** ⇒ PR nhãn `contract-change`. Chốt theo business-flow (bản nháp mang số phụ, ví dụ `1.3` sau ba CR kể từ `1.0`); thay quy tắc `v<gốc>+<CR>` của FLF-334.

- **Tên file bản nháp mode 1** (`GET /projects/:id/versions/:v/download`): `<tên>_v<số bản nháp>_DRAFT.docx`: `Lumen_v0.4_DRAFT.docx`, `Lumen_v1.3_DRAFT.docx`; `variant=tracked` ⇒ `Lumen_v0.4_tracked_DRAFT.docx`. Không còn `+CR-xxx`. Bản phát hành (`x.0`) giữ `<tên>_v2.0.docx` / `<tên>_v1.0_tracked.docx`. Mode 2 (không truyền `version` vào `versionFileName`) giữ quy tắc cũ.
- **Stamp không đổi nghĩa**: `flintflow_base_version` vẫn là release gốc (`1.0`; chưa phát hành ⇒ `0.1`), `flintflow_latest_cr` vẫn là CR mới nhất. Bản xuất từ workspace (`POST /export/word`) nhận nhãn số bản nháp (`0.4`) nhưng stamp vẫn ghi release gốc (`0.1` / `1.0`), không ghi số bản nháp. Đọc lại upload (preflight, re-upload) chỉ dựa vào `flintflow_project_id`; không nhánh nào rẽ theo `base_version` / `kind`.
- **Nhãn đầu tài liệu**: `RenderedDocument.version` của `GET /document?source=draft` dự án mode 1 là số bản nháp (`0.4`) thay vì `0.1 + 3 changes`. Mode 2 giữ nhãn cũ (`v0`, `v1.0 + N changes`).
- **Bản phát hành có Track Changes gộp**: `GET /versions` trả `has_tracked_file: true` cho bản phát hành; `variant=tracked` là thay đổi gộp kể từ lần phát hành trước (không có nếu giữa hai lần phát hành có đổi mẫu kèm dịch).

## FLF-484 lát C, D (2026-11-25) — Record of Changes: cột Version, ngôn ngữ, tách dòng CR

**Đổi nội dung file xuất** (không đổi schema) ⇒ PR nhãn `contract-change`.

- Cột **Version** của Record of Changes là số lần phát hành chứa dòng: dòng CR / dòng soạn trước baseline mang số của baseline đầu tiên đứng sau (`1.0`, không tiền tố `v`), chưa phát hành ⇒ `-`. Dòng baseline ghi `Baseline <số>` cho cả tiếng Việt và tiếng Anh. Không còn số phụ của bản nháp trong bảng.
- Dòng CR tách theo loại thay đổi: một dòng mỗi loại có mặt (A, M, D), cùng mã CR, cùng version. Mô tả dựng từ chính các thay đổi theo **ngôn ngữ tài liệu** (dự án import lấy ngôn ngữ của file / mẫu), không còn chép tiêu đề CR.
- Không còn dòng cho bản gốc 0.1 (lô `by: import`) và cho việc tự vẽ lại sơ đồ (lý do `render`). Ngày ghi theo giờ Việt Nam.

## FLF-492 (2026-11-25) — tuỳ chọn "AI viết gọn" mô tả dòng CR khi phát hành (chỉ thêm field)

**Additive** ⇒ PR nhãn `contract-change`.

- #31 `POST /projects/:id/release`: body thêm `concise_record?: boolean` (mặc định `false`). Bật ⇒ trước khi dựng bản sạch, AI viết gọn mô tả các dòng CR của gói (một lượt mỗi 20 dòng, action `cr_record_summary`, 1 credit mỗi lượt); câu hợp lệ lưu vào `ChangeRequest.record_summaries` và bảng đọc lại từ đó. AI lỗi / hết credit / câu sai ngôn ngữ ⇒ dòng đó giữ câu dựng sẵn, phát hành vẫn thành công.
- #review-package `GET /projects/:id/review-package`: thêm `concise_record_credits: number` — credit ước tính cho tuỳ chọn trên (0 khi không có dòng CR nào cần viết).
- Không đổi response của #31.

## FLF-334 B (2026-10-29) — tải version theo ngôn ngữ còn lại

**Additive** ⇒ PR nhãn `contract-change` (cùng `pipeline-contract.md` #18/#34/#26/#27).

- #14 nhận `lang=vi|en` (`downloadQuerySchema`). Không truyền / = ngôn ngữ tài liệu ⇒ y như trước.
- (FLF-466 phase 07: không còn giới hạn dự án chuyển từ mode 2; mọi version có `baseline_ref` hoặc `spine_snapshot` đều tải được, xem changelog 2026-11-25.) `lang` khác cho version **có snapshot baseline** (`baseline_ref`: release, bản `1.0` chuyển đổi) hoặc `spine_snapshot` (bản nháp CR / thay đổi hệ thống): dựng lại từ `Baseline.snapshot` theo mẫu FPT bằng `lang` (qua lớp bản dịch khi `lang` ≠ `en`), rồi stamp / watermark / tên như phần A + hậu tố `_EN` / `_VI` (`<tên>_v2.0_VI.docx`). File dựng mỗi lần, **không** ghi GridFS; file lưu của version giữ ngôn ngữ tài liệu.
- Còn đơn vị chưa dịch ⇒ `409 TRANSLATION_INCOMPLETE` `meta { locale, missing, total }` (đếm trên snapshot của version). Dịch nốt qua `pipeline-contract.md` #26 `?locale=&version=` / #27 `{ locale, version }` — đếm / dịch đúng snapshot baseline của version đó.
- Bản nháp cũ không có snapshot ⇒ `409 SNAPSHOT_UNAVAILABLE` (FLF-466; trước đó `DOCUMENT_LANGUAGE_UNAVAILABLE` cho bản nháp CR của dự án import thật); `variant=tracked|original` + `lang` khác ⇒ `400 VALIDATION_ERROR`.
- `DocVersionDto` thêm `other_language_available: boolean` (#12, response release) — `false` ⇒ FE ẩn lựa chọn ngôn ngữ.

## FLF-362 (2026-11-04) — luồng upload giữ đúng số mục của file (chỉ thêm field)

- `headingMapEntrySchema.number_label?` và `layoutEntrySchema.number_label?` (string): nhãn số **Word tự đánh** của heading
  (`numPr`, không nằm trong chữ) đúng như Word hiển thị — "2.1.", "II.", "A)". `heading_text` giữ nguyên chữ như trước
  (mapping mẫu tổ chức, so sánh tải lại dựa vào nó); hiển thị = nhãn + tiêu đề. Heading gõ số tay / không đánh số ⇒ không có.
- `target_structure.sections[].title` (bước 3) và `GapReport.layout[].heading` nay **đã ghép** nhãn số Word ("1. Tổng quan").
- Bản xem / xuất Mode 1 (`RenderedSection.number`): số lấy theo **file** — file không đánh số ⇒ `number` rỗng (trước đây tự
  đánh 1, 1.1…); file đánh số đều ⇒ đúng số file, mục FlintFlow chèn thêm nhận số theo thứ tự và anh em đứng sau dịch số;
  file đánh số không đều (nhảy số, chữ cái, La Mã làm số chương) ⇒ giữ nguyên số của file. `number` luôn bỏ dấu kết ("1",
  không "1."). Mode 2 (dự án tạo mới theo mẫu FlintFlow) không đổi.

## FLF-363 (2026-11-04) — ngân hàng phần chung FPT + IEEE 29148, khớp theo tên + nội dung, không dùng số mục

**Đổi enum + chỉ thêm field** ⇒ PR nhãn `contract-change`.

- `templateProfileDtoSchema.template_family`: enum mới `fpt` · `ieee29148` · `mixed` (mặc định `fpt`) — **nhãn báo cáo** tính
  sau khi khớp (đếm heading khớp tên chỉ có ở FPT / chỉ có ở IEEE), không còn quyết định cách khớp. Bản ghi cũ `ieee830` /
  `ieee_features` đọc ra `ieee29148` (cả `OrgTemplateSummary.template_family`); script `npm run migrate:template-family` đổi
  dữ liệu trong DB (chạy lại an toàn).
- Khớp heading (#3/#4): mọi heading so với **một ngân hàng phần** gộp mục FPT, mẫu IEEE 29148 (jam01), IEEE 830, Wiegers,
  ReqView — theo tên (bỏ số gõ tay; số Word không tính) + mục cha (tên trùng ở hai chỗ: "Overview" trong Introduction là tổng
  quan tài liệu). File trộn FPT + IEEE khớp từng heading theo cả ngân hàng. `section_id` không có giá trị mới.
- `headingMapEntrySchema.template_section?`: nay là id phần của ngân hàng (`part:fixed:2.1`, `part:ieee:references`) cho mọi
  heading khớp theo tên (trước chỉ mẫu IEEE, `ieee830:1.4`). Vẫn là mã nội bộ, FE không hiện; `section_id = unmapped` kèm field
  này = phần chỉ có ở IEEE, giữ nguyên văn.
- `headingMapEntrySchema.content_mismatch?` `{ by_title, by_content }` (section id): nội dung ngay dưới heading (loại bảng có
  chỗ riêng — tác nhân, ERD, thuật ngữ, quy tắc, thông báo…; hoặc đa số đoạn mở đầu bằng mã BR / MSG) chỉ rõ mục khác mục theo
  tên, mà mục đó chưa có heading nào ⇒ heading đã đổi sang `by_content`, độ tin ≤ 0.75 (cờ "Cần xem"). Heading không khớp tên
  mà nội dung rõ ⇒ đổi như trên nhưng không có field này. Request #5 không đổi hình.
- Cờ vàng mới `import_title_content_mismatch` ("Tiêu đề và nội dung khác nhau", chỉ import đặt, recompute không đóng): mỗi
  heading có `content_mismatch` một cờ, `target_id` = block heading, câu nêu tên hai mục theo mẫu; heading đó không có thêm cờ
  `import_needs_review`.
- Mục ưu tiên phần nhỏ (plan §2.5): Purpose ⇒ `slot:vision`, Scope ⇒ `slot:scope`, Product Perspective ⇒ `slot:context`,
  Operating Environment ⇒ `slot:platforms`, Assumptions ⇒ `slot:assumptions`, TBD list ⇒ `slot:open_questions` — chỉ khi file
  không có heading nào khác nhận mục FPT cha (không thì về mục cha, như trước). C-4 (`cr-propose`): vị trí trong mục giữ nguyên
  văn (`custom:*`) có heading khớp ngân hàng ⇒ `owner_skill` là skill của phần đó (trước: "(none)").

## FLF-364 (2026-11-04) — chữ hướng dẫn của mẫu chỉ trong `[ ]` / `{ }` (chỉ thêm field + đổi luật)

**Additive** ⇒ PR nhãn `contract-change`.

- Luật chữ hướng dẫn (`isInstructionText`, BE + FE): chỉ đoạn / ô nằm trọn trong `[ ]` hoặc `{ }`; đoạn ngoặc trong câu có chữ
  thật cũng là hướng dẫn (`[…]` từ 3 từ, `{…}` luôn). `( )`, `< >`, câu "This section describes…" / "Mục này mô tả…" nay là nội
  dung (đo trên 2 mẫu jam01 + 7 SRS thật: chỉ đổi một giá trị NFR "<= 24 h (<= 6 h …)" vốn bị bỏ nhầm). Màu / nghiêng / tô
  nền chỉ là tín hiệu phụ.
- `headingMapEntrySchema.guidance?` giữ nguyên văn (trần 4 000 ký tự, trước 400), gồm cả đoạn ngoặc trong câu và ô bảng; thêm
  `guidance_by?` (`brackets` · `brackets+format`) và `guidance_blocks?` (block id).
- `tableMapEntrySchema.guidance?`: chữ hướng dẫn trong các ô của cột (`[Tên tác nhân]`), bỏ ngoặc.
- I-3: heading không khớp tên phần nào mà hướng dẫn nhắc đúng một phần ⇒ nhận phần đó (độ tin 0.7, `template_section` = phần).
- C-4 (`cr-propose`): `target_sections` kèm "Template guidance" của mục (ghép hướng dẫn heading cha) + "Expected content (ISO
  29148)"; vị trí trong mục giữ nguyên văn có heading không khớp ⇒ `owner_skill` theo phần mà hướng dẫn nhắc. Mode 2 không đổi.
- Bản xem / xuất Mode 1 (câu 10, chốt 2026-11-05): mục **chưa có dữ liệu** in nguyên văn chữ hướng dẫn của mẫu (giữ ngoặc) —
  mục FPT / phần nhỏ lấy từ `layout[].template_guidance` (mới, nội bộ: đoạn hướng dẫn trọn ngoặc dưới heading, lưu lúc
  finalize, không thành phần nối), mục riêng lấy từ khối của chính nó. Mục **có dữ liệu** (kể cả thêm qua CR) ⇒ không in
  hướng dẫn, đoạn ngoặc hướng dẫn trong câu bỏ, ô bảng chỉ có hướng dẫn để trống. Hướng dẫn vẫn giữ trong dữ liệu (ngữ cảnh
  khi soạn) — xoá hết dữ liệu thì in lại. Hướng dẫn không làm mục "có nội dung" (như trước). Dự án import trước thay đổi này:
  mục FPT không có `template_guidance` ⇒ không in hướng dẫn; mục riêng theo luật mới. Mode 2 không đổi.

## FLF-395 (2026-11-10) — version của mẫu tổ chức (lát 1: version, gắn mẫu vào project, thông báo)

`OrgTemplate` là **họ mẫu** (`orgId`, `name`, `latest_version`, `uses`). Mỗi bản là `OrgTemplateVersion` (`org_template_versions`):
`{ template_id, orgId, version, status: draft | published, visibility: org | project, project_id, source_file, file_ref,
template_family, language, headings[{ heading_text, section_id, auto_confirmed?, guidance? }], table_map[{ block_id, column_index,
header, field_path }], published_at }`, unique `(template_id, version)`. Bản cũ giữ tới khi người dùng xoá; xoá không ảnh hưởng dự
án (file nền của dự án là bản sao riêng). Bản `org` chỉ ra đời qua `publishVersion` — **chỉ Lead**.

| Method + path | Quyền | Body | Kết quả |
|---|---|---|---|
| `POST /orgs/:orgId/templates` | lead | multipart `file` + `name` | 201 `TemplateVersionDetail` — họ mới + bản 1 **nháp**, mapping tự nhận (`matchProfile` mẫu bắt buộc + tự nhận độ tin thấp, `auto_confirmed`); file lỗi ⇒ `422 IMPORT_FILE_REJECTED` `meta.issues` |
| `POST /orgs/:orgId/templates/:templateId/versions` | lead | multipart `file` | 201 `TemplateVersionDetail` — bản nháp kế tiếp |
| `GET /orgs/:orgId/templates/:templateId/versions/:version` | thành viên (nháp: lead) | — | `TemplateVersionDetail` |
| `POST /orgs/:orgId/templates/:templateId/versions/:version/publish` | lead | `{ headings?: [{ index, section_id }] }` | 200 `TemplateVersionDetail` — Lead rà mapping (sửa theo vị trí heading) rồi đăng; đã đăng ⇒ `409 ORG_TEMPLATE_VERSION_PUBLISHED`; `section_id` lạ ⇒ `400` |
| `DELETE /orgs/:orgId/templates/:templateId/versions/:version` | lead | — | `{ deleted, project_count, template_deleted }` — hết bản ⇒ xoá họ |

`TemplateVersionDetail` = `{ template_id, name, version, status, source_file_name, heading_count, custom_count, language,
template_family, project_count, created_at, headings[{ index, heading_text, section_id, auto_confirmed?, guidance? }] }`.
`OrgTemplateSummary` giữ field cũ (theo bản đã đăng mới nhất) + `latest_version` (0 = chưa đăng bản nào), `project_count`,
`versions[]` (mới nhất trước; bản nháp chỉ trả cho Lead). Mẫu / bản của org khác ⇒ `404 ORG_TEMPLATE_NOT_FOUND` /
`ORG_TEMPLATE_VERSION_NOT_FOUND`. Hai người tạo bản cùng lúc ⇒ thử lại số kế tiếp; quá 5 lần ⇒ `409 ORG_TEMPLATE_VERSION_CONFLICT`.

- **Gắn mẫu vào project**: `Project.template_ref = { template_id, version } | null` — ghi khi import từ mẫu org (#8c, mặc định
  bản đã đăng mới nhất, `version` chọn bản cụ thể) và khi lưu vào thư viện (#8d). `ImportedDocument.org_template_version` nhớ
  bản lúc import; mapping áp ở tách file đọc theo đúng bản đó (đăng bản mới giữa chừng không đổi).
- **Thông báo** `template_version_published`: đăng bản mới mà org còn dự án theo bản cũ hơn ⇒ báo mọi Lead + Analyst của org
  (trừ người đăng, không Viewer); `link` = dự án (1 dự án) hoặc `/home`; `meta = { template_id, version, project_ids }`.
- `GET /projects/:id` thêm `template_update: { template_id, name, current_version, latest_version } | null` — chỉ Lead /
  Analyst, chỉ khi bản org mới hơn bản dự án đang theo.
- `GET /projects/:id` thêm `template_current: { template_id, name, version, kind: "org" | "skeleton" | "project" } | null` (sửa sau test
  tay 11/11) — mẫu dự án đang theo cho thẻ "Mẫu tài liệu", mọi thành viên; `null` khi dự án theo file mẫu của chính nó.
- **Dữ liệu cũ**: họ mẫu trước FLF-395 (file + mapping trên họ) đọc như bản 1; lần đầu dùng / `npm run migrate:org-template-versions`
  (backup DB trước) tạo bản 1 thật (đọc lại file để có `table_map`, `language`), gắn `org_template_version = 1` cho import cũ và
  `template_ref` cho project theo lần import gần nhất.
- **.docx**: `DocxPackage` đếm byte giải nén thật khi đọc từng part (kích thước khai báo trong zip có thể bị ghi nhỏ) và chặn gói
  quá 5 000 mục ⇒ `FILE_TOO_LARGE` như trước.


### Tự lưu khung mẫu sau baseline (FLF-395 lát 2, D12–D13)

> **Thay bởi FLF-437 (17/11/2026)**: khung không còn tự đăng và tự gắn `template_ref`, không còn heading chờ duyệt / 3 endpoint `template-skeleton`. Cách dựng khung, dấu khung và luật trùng bên dưới vẫn dùng cho đề xuất - xem §Đề xuất mẫu từ dự án.

Dự án mẫu tự do (không phải `template_intent = fixed`) thuộc org, có file nền (`TemplateProfile.source_file_ref`), không theo mẫu do Lead đăng ⇒ ở mọi nơi tạo baseline (cuối
finalize 0.1, chuyển từ mode 2 — chỉ dự án chế độ 3 có file mẫu, phát hành) FlintFlow dựng **khung** từ **file của chính bản vừa
tạo** (khớp mẫu tất định, không AI), lưu thành mẫu tổ chức (`OrgTemplate.skeleton_of` = dự án, tên VI `<tên dự án> — khung` / EN
`<tên dự án> — template` theo ngôn ngữ tài liệu) và gắn `template_ref`. Lỗi không chặn baseline / phát hành; lưu dở thì dọn họ / bản nháp.

- **Khung** (allow-list): heading thuộc mẫu chuẩn (`fixed:*`, `group:*`, `slot:*`, hoặc khớp phần của ngân hàng) theo thứ tự + cấp;
  hàng tiêu đề của bảng Code nhận ra cột (theo mapping cột) và bảng Record of Changes (không bao giờ có dòng dữ liệu); chữ hướng dẫn
  chỉ khi mẫu đánh dấu bằng ngoặc **và** kiểu chữ hướng dẫn (`guidance_by = brackets+format`); styles / numbering / settings (bỏ mẫu
  gắn kèm, biến tài liệu, rsid, mã định danh tài liệu…) / theme / bảng font, khổ giấy + lề. Bỏ: trang bìa, header / footer, docProps,
  comment, customXml, ảnh, footnote, alt text của bảng, bảng khoá–giá trị, heading phần tử (`feature:*`, `function:*`) cùng nhánh.
  Tên dự án trong chữ giữ lại ⇒ `{Tên khách hàng}` / `{Customer name}`.
- **Heading chờ duyệt** (`pending_headings[{ key, heading_text, level, kind, standard_title, suggestion, suggestion_reason, decision:
  pending | keep | generic | drop, generic_text }]`):
  - `kind = custom` — mục BA tự đặt (`unmapped` / `custom:*`, kể cả lồng trong mục riêng khác): chưa duyệt thì không vào khung; được
    giữ thì **chỉ heading** (không kéo bảng / chữ bên dưới).
  - `kind = wording` — heading mẫu chuẩn nhưng chữ khác tên chuẩn ("1 Introduction to ACME"): chưa duyệt thì ghi tên chuẩn gần nhất
    (`standard_title`, giữ số mục); giữ / dạng chung ⇒ chữ đã duyệt; bỏ ⇒ bỏ cả mục.
  - Gợi ý không AI: tên dự án ⇒ chỗ trống. Có mục chờ ⇒ thông báo `skeleton_headings_pending` cho Lead + Analyst. Quyết định của bản
    trước mang sang bản sau theo heading chuẩn hoá.
- **Dấu khung** `skeleton_hash` = heading (cấp + chữ chuẩn hoá) + tiêu đề cột + heading còn chờ. Khung rỗng (không heading nào) ⇒
  không lưu. Trùng một bản đã đăng trong org ⇒ không lưu, gắn dự án vào bản đó. Dự án đang theo khung (của mình hay dùng chung) mà
  khung đổi ⇒ bản mới trong họ khung **của chính dự án** (chưa có thì tạo). Bản mới của khung tự lưu chỉ thuộc dự án nguồn: dự án khác
  dùng chung khung không nhận `template_version_published`, không có `template_update`.

| Method + path | Quyền | Body | Kết quả |
|---|---|---|---|
| `GET /projects/:id/template-skeleton` | thành viên | — | `{ template_id, name, version, pending_count, headings[], suggest_credit_cost } \| null` (null = dự án không có khung tự lưu của chính nó) |
| `POST /projects/:id/template-skeleton/decisions` | lead, analyst | `{ decisions: [{ key, decision: keep \| generic \| drop, generic_text? }] }` | dựng lại khung từ đúng file nguồn của bản (`skeleton_source_ref`), cập nhật bản đang dùng (không đổi số); mục lồng mới lộ ra được thêm vào danh sách chờ; `generic` thiếu chữ và không có gợi ý ⇒ `400`; hai người duyệt cùng lúc ⇒ `409 SKELETON_CONFLICT`; không có khung ⇒ `404 SKELETON_NOT_FOUND` |
| `POST /projects/:id/template-skeleton/suggest` | lead, analyst | — | nút "Gợi ý tên chung": **một** lượt AI cho mọi mục còn chờ (`call_kind` mới `skeleton_generic_names`, giá theo bảng giá — mặc định 1 credit, giữ credit trước), chỉ ghi gợi ý cho mục vẫn còn chờ lúc ghi; hết credit ⇒ `402 INSUFFICIENT_CREDIT`; AI lỗi ⇒ `502 SKELETON_SUGGEST_FAILED` |

`OrgTemplateSummary` thêm `skeleton` (mẫu khung tự lưu) + `pending_count`; `TemplateVersionSummary` thêm `pending_count`.

Thư viện mẫu (`GET /orgs/:orgId/templates`, org-scoped) thêm hai field để FE mở màn duyệt heading chờ từ thư viện: `OrgTemplateSummary.skeleton_source_project_id` (id dự án nguồn của mẫu khung tự lưu, `null` với mẫu thường; mở `GET /projects/:id/template-skeleton` của dự án đó) và `TemplateVersionSummary.published_by = { id, name } | null` (người tạo / đăng bản; `name` chỉ có khi người đó còn là thành viên của chính org, ngược lại `null` — không lộ tên người ngoài org). `TemplateVersionDetail` mang cùng `published_by`.


### Đề xuất mẫu từ dự án (FLF-437, UC-85 / UC-88)

Ở mọi nơi tạo baseline (finalize 0.1, chuyển từ mode 2, phát hành) của dự án thuộc org **có file nền** (`TemplateProfile.source_file_ref`,
gồm cả dự án theo mẫu bắt buộc), `proposeTemplateFromBaseline` dựng khung như trên rồi tạo **đề xuất** (`template_proposals`), không đăng.

- **Khoá cấu trúc** `structure_hash` = dấu khung gốc, trước mọi quyết định đổi tên. Không đề xuất khi: khung rỗng; trùng bản khung dự án
  đang theo; dự án theo mẫu Lead đăng mà heading trùng; trùng bản khung đã đăng trong org (gắn dự án vào bản đó); cấu trúc từng bị
  `declined` / `rejected`; thiếu credit hoặc AI lỗi (lần sau đề xuất lại). Đề xuất mới thay đề xuất mở cũ (`superseded`). Lỗi không chặn baseline.
- **Đổi tên riêng**: một lượt AI `skeleton_generic_names` (skill v1.1, giữ credit trước, `step_id = TEMPLATE_PROPOSAL:<projectId>`) cho
  heading BA tự đặt chưa có quyết định (quyết định của bản khung trước mang sang theo heading chuẩn hoá). `generic` khác chữ gốc ⇒ đổi,
  `null` ⇒ bỏ mục khỏi mẫu; cả hai ghi vào `replaced_names`.
  **FLF-466 phase 10 (thay đoạn trên)**: skill v2.0, một lượt AI quét heading + chữ hướng dẫn + tiêu đề cột; chữ khách đưa vào prompt giữa `BEGIN DATA` / `END DATA` dưới dạng chuỗi JSON (dữ liệu không tin cậy); đầu ra chỉ nhận khi bằng chuỗi vào với đoạn tên riêng thay bằng placeholder `{...}` (`skeleton-scrub.ts`), sai ⇒ giữ chữ gốc cho người xem lại; không bỏ heading (`null` coi như giữ). Mọi chỗ đổi ghi vào `replaced_names` (kèm `kind`). Chữ ký khung `skeleton-signature.ts` = heading + tiêu đề cột + chữ hướng dẫn chuẩn hoá, so với mẫu cùng org / `visibility: org` / `published` ⇒ trùng thì gắn dự án vào mẫu, không đề xuất.
- **Trạng thái**: `proposed` (chờ tác giả baseline) → `sent` (Analyst gửi) → `approved` (Lead lưu / duyệt: đăng bản kế tiếp trong họ khung
  của dự án, tên `<tên dự án> - mẫu` / `<tên dự án> - template`, dự án theo bản đó) hoặc `rejected`; `declined` khi tác giả không lưu.

| Method + path | Quyền | Body | Kết quả |
|---|---|---|---|
| `GET /projects/:id/template-proposal` | thành viên | - | `ProposalView | null` - đề xuất mở mà người gọi là tác giả |
| `POST /projects/:id/template-proposal` | lead | - | 201 `ProposalView` - Lead lưu cấu trúc bất cứ lúc nào (dựng từ `DocVersion` mới nhất); 409 `TEMPLATE_PROPOSAL_UNAVAILABLE` + `meta.reason` (`no_base_file`, `same_structure`, `declined_before`, `empty`, `ai_unavailable`, `pending`) |
| `POST /projects/:id/template-proposal/send` | analyst (tác giả) | - | `ProposalView` (`sent`); báo Lead `template_proposal_submitted` |
| `POST /projects/:id/template-proposal/save` | lead (tác giả) | - | `ProposalView` (`approved`, `template_id`, `version`) |
| `POST /projects/:id/template-proposal/decline` | tác giả | - | `ProposalView` (`declined`) |
| `POST /projects/:id/template-proposal/chat` | lead, analyst (tác giả, đề xuất `proposed`) | `{ message: string (1..500) }` | `ProposalView` đã sửa theo lời người dùng (một lượt AI, giữ credit trước; `step_id = TEMPLATE_PROPOSAL_CHAT:<projectId>`); Viewer ⇒ 403 `ORG_ROLE_FORBIDDEN`; không có đề xuất của mình ⇒ 404 `TEMPLATE_PROPOSAL_NOT_FOUND`; thiếu credit ⇒ 402 `INSUFFICIENT_CREDIT`; AI lỗi ⇒ 503 `TEMPLATE_PROPOSAL_AI_UNAVAILABLE` (đề xuất giữ nguyên) |
| `GET /orgs/:orgId/template-proposals` · `GET …/:proposalId` | lead | - | `ProposalView[]` (`sent`) · `ProposalView` |
| `POST /orgs/:orgId/template-proposals/:proposalId/approve` · `…/reject` | lead | - | `ProposalView`; báo người gửi `template_proposal_approved` / `_rejected`; đã xử lý ⇒ 409 `TEMPLATE_PROPOSAL_CONFLICT` |

`ProposalView = { id, project_id, project_name, status, headings: string[], replaced_names: [{ key, original, generic, reason, kind: heading | guidance | column }], created_by: { id, name }, created_at, template_id, version }`.
`OrgTemplateSummary` thêm `skeleton_source_project_name` (FE hiện "Lưu từ dự án <tên>").

### Đổi mẫu (FLF-395 lát 3, D5 / D8 / D9 / D14 / D15) — chuẩn bị

Dự án **đã có baseline** đổi sang mẫu khác (xuôi hoặc ngược). Lát này chỉ **chuẩn bị**: chọn mẫu đích → mapping → ghép mục → phân nhóm →
quyết định của BA → `ready`. Chưa đụng bản nháp, Spine, file nền, chưa dịch (dựng file nền / áp dụng / hoàn tác / dịch là bước sau). Phân nhóm
**không gọi AI**, không trừ credit. Collection `template_migrations`; mỗi dự án tối đa một lần đổi mẫu mở (index duy nhất từng phần).

| Method + path | Quyền | Body | Kết quả |
|---|---|---|---|
| `POST /projects/:id/template-migrations` | lead, analyst | JSON `{ template_id, version }` (mẫu org, **bất kỳ bản nào**, kể cả cũ hơn bản đang theo) **hoặc** `{ kind: "standard", language?: "vi" \| "en" }` (mẫu chuẩn FlintFlow, FLF-466) **hoặc** multipart `file` (+ `publish_to_org?: "true"`, `name?`, `template_id?`) | 201 `MigrationDto` ở `mapping_review` |
| `GET /projects/:id/template-migrations` | lead, analyst | — | `MigrationSummary[]` (20 lần gần nhất) |
| `GET /projects/:id/template-migrations/:migrationId` | lead, analyst | — | `MigrationDto` |
| `PATCH …/:migrationId/pairs` | lead, analyst | `{ pairs: [{ old_key, new_key \| null }] }` | sửa cặp (chỉ `mapping_review` / `decisions`; về `mapping_review`), phân nhóm lại, giữ quyết định còn hợp lệ |
| `POST …/:migrationId/placements/revert` | lead, analyst | `{ old_keys: string[] }` | FLF-525: trả mục cũ về chỗ gợi ý ban đầu (`pairing_initial`), bỏ quyết định đặt chỗ của chúng; trạng thái như `/pairs`. Mục mẫu mới ban đầu đã có mục khác ⇒ mục đó thành chưa ghép + quyết định `move_to:<heading ban đầu>` (vẫn hiện dưới heading đó), không còn trong `placement_changed` |
| `POST …/:migrationId/confirm-mapping` | lead, analyst | — | `mapping_review → decisions` |
| `PATCH …/:migrationId/decisions` | lead, analyst | `{ decisions?: [{ id, choice }], batch?: "keep_all" \| "discard_all" }` (≥ 1) | ở `mapping_review` hoặc `decisions` (FLF-447, không đổi trạng thái); `batch` chỉ khi đổi ngược |
| `POST …/:migrationId/ready` | lead, analyst | — | `mapping_review \| decisions → ready` (FLF-447: từ `mapping_review` coi như xác nhận ghép); ghi lựa chọn chọn sẵn của mục chưa chạm thành quyết định; ghim `prepared_spine_version` + `prepared_source_sha256` |
| `POST …/:migrationId/cancel` | lead, analyst | — | huỷ ở `mapping_review` / `decisions` / `ready`; `applying` ⇒ `409 TEMPLATE_MIGRATION_APPLYING` |

**Điều kiện bắt đầu** (theo thứ tự): dự án thuộc org của người gọi (`404 PROJECT_NOT_FOUND`); có baseline (`409 TEMPLATE_MIGRATION_NO_BASELINE`);
bản nháp không chờ Lead duyệt (`409 DRAFT_LOCKED`); không có lần đổi mẫu mở (`409 TEMPLATE_MIGRATION_OPEN`, `meta.migration_id`); mẫu thuộc
org của dự án (`404 ORG_TEMPLATE_NOT_FOUND` / `ORG_TEMPLATE_VERSION_NOT_FOUND` — chỉ bản đã đăng, hoặc bản riêng của chính dự án);
mẫu đích khác mẫu đang theo (`409 TEMPLATE_MIGRATION_SAME_TEMPLATE`). Viewer ⇒ `403 ORG_ROLE_FORBIDDEN`.

**File tải lên**: Analyst ⇒ bản riêng của dự án (`OrgTemplateVersion.visibility = project`, không hiện thư viện, không thông báo, không tính
`latest_version`; họ mẫu ẩn dùng lại cho các lần tải sau). Lead thêm `publish_to_org = "true"` ⇒ đi qua `publishVersion` (họ mới cần `name`,
hoặc `template_id` ⇒ bản mới của họ có sẵn); Analyst gửi `publish_to_org` ⇒ `403 ORG_ROLE_FORBIDDEN` trước khi lưu file. File hỏng ⇒ `422
IMPORT_FILE_REJECTED`. Mapping của file mới = `matchProfile` + tự nhận độ tin thấp (cặp hiện `needs_review`).

Dựng file nền (bước áp dụng, lát sau): gói vượt giới hạn dung lượng giải nén / số phần ⇒ `422 TEMPLATE_MIGRATION_FILE_TOO_LARGE` (không phải 500).

**`MigrationDto`** = `{ id, project_id, state, direction: forward | reverse, reverse_of, previous_standard, from { template_ref, language, template_family, standard, headings[] },
to { template_id, version, name, visibility, language, template_family, standard, headings[] }, pairing { pairs[], followers[], ignored_new[], split[] },
groups, decisions[{ id, choice }], undecided[], placement_changed[], language { source, target, needs_translation }, credit_estimate, warnings[],
prepared_spine_version, prepared_source_sha256, applied_at, created_by, created_at, updated_at }`. Trạng thái: `mapping_review → decisions →
ready → applying → applied | cancelled | failed`.

- **Ghép mục** (`pairing.pairs`, mỗi heading cũ không phải phần tử một dòng): mục khung theo `section_id` (`by = section_id`); mục FPT ↔ phần nhỏ
  `slot:*` chồng lấn (`overlap`); mục riêng theo `titleSimilarity` ≥ 0.6 (`title`, dưới 0.85 hoặc mẫu tự nhận ⇒ `needs_review`); dưới ngưỡng ⇒
  `new_key = null`; BA sửa tay (`manual`). Mẫu đích nhiều heading cùng `section_id` ⇒ ghép heading đầu, `split[]` ghi cả nhóm. Heading phần tử
  (`feature:*`, `function:*`, UC / màn / chức năng nhận qua tên hoặc mã trong Spine, mục riêng lồng dưới 2.2.2 / 3.1.2 / 3.1.4) và phần nối
  (heading rỗng) **đi theo mục khung cha** (`pairing.followers`) — không bao giờ vào 4 nhóm; heading phần tử của mẫu đích bỏ qua (`ignored_new`).
- **`groups`**: `matched` (khớp, chép nguyên khối) · `missing` (thêm trống + `guidance`; `needs_content`) · `extra` (`choices`: `keep_custom`,
  `drop_from_print`, `move_to:<new_key>` vào mục thiếu; `delete` cũ đọc thành `drop_from_print`; `ai_choices` = `move_to` vào mục trích được vào Spine, rỗng khi mục chữ tự do không có dữ liệu) · `conflict` (`kind`: `table_columns`,
  `split_section` — `to:<new_key>`, `record_of_changes` — bảng khác cột hoặc mẫu đích không có; `choices` + `ai_resolve`) · `edited_since` (chỉ
  đổi ngược) · `structure_only_dropped` (heading nhóm không có gì đi theo) · `restored_from_snapshot`. Bảng so theo bộ cột (đổi thứ tự cột
  không tính là đổi; cột Record of Changes theo cột lịch sử chuẩn). Mục có cặp nằm đúng một trong `matched` / `conflict`; mục đã sửa còn nằm thêm
  ở `edited_since`. Mục thừa + conflict **bắt buộc** có quyết định trước `ready` (`409 TEMPLATE_MIGRATION_UNDECIDED`, `meta.undecided`);
  từ FLF-447 lựa chọn chọn sẵn chắc chắn (`confidence = high`) tính là quyết định, xem "Chọn sẵn" bên dưới.
  Sửa sau test tay 11/11 (additive): heading nhóm của mẫu đích (heading ngay sau sâu hơn) ⇒ `missing[].needs_content = false`, không là đích
  `move_to`, không vào `migration_missing_sections` / cờ đỏ (profile cũ đã ghi cũng được lọc khi tính cờ); mục thiếu là đích của một
  `move_to` đã quyết ⇒ DTO trả `needs_content = false` + `moved_in: [id mục thừa]` (bước áp dụng tính theo quyết định đã giải). Bộ đọc
  heading của file mẫu bỏ đoạn style `Title`/`Subtitle`, tiêu đề ngay trên field mục lục, chữ to trên trang bìa và dòng gạch đầu dòng có số
  gõ tay — bản mẫu đã đăng từ file có các dòng này cần đăng lại (số heading đọc lại sẽ khác mapping đã lưu ⇒ `422 TEMPLATE_MIGRATION_BUILD_FAILED`).
- **Đổi ngược (D15)**: đích = mẫu trước (`from`) của lần đổi `applied` gần nhất (cùng bản mẫu hoặc cùng sha256 file) ⇒ `direction = reverse`,
  `edited_since` = mục có Change ghi sau `applied_at` (theo `section_id`; Change của phần tử tính cho mục cha; Change có `txn` bắt đầu
  bằng `template-migration:` không tính), `choices = [keep, discard]`, mặc định `keep`. Mục chưa sửa tự lấy lại từ snapshot, chỉ báo
  `restored_from_snapshot`. `ready` bị chặn (`409 TEMPLATE_MIGRATION_STALE`) nếu tài liệu có Change mới kể từ lúc chuẩn bị.
- **PATCH validate theo dữ liệu đã lưu**: `old_key` / `new_key` phải thuộc `pairing` / mẫu đích của chính lần này, một mục mới chỉ ghép một mục cũ;
  `decisions[].id` phải là mục nhận quyết định (`extra` / `conflict` / `edited_since`), `choice` phải thuộc `choices` của đúng mục đó — sai ⇒
  `400 VALIDATION_ERROR` (`meta.ids`), không ghi gì. Hai người sửa cùng lúc ⇒ `409 TEMPLATE_MIGRATION_CONFLICT`. Sai trạng thái ⇒ `409
  TEMPLATE_MIGRATION_INVALID_STATE` (`meta.state`, `meta.allowed`).
- **Chọn sẵn (FLF-447, additive)**: mỗi `extra[]` / `conflict[]` mang `suggested` (một giá trị của `choices`, luôn miễn phí, **không bao giờ**
  `ai_resolve` hay giá trị trong `ai_choices`), `suggested_reason` (`no_place` · `close_name` · `map_columns` · `no_table_in_new` ·
  `keep_history` · `first_heading`) và `confidence` (`high` | `guess`). Luật: thừa không chỗ hợp ⇒ `drop_from_print`; bảng khác cột ⇒
  `map_by_header`; mẫu đích không có bảng ⇒ `keep_old_table`; Record of Changes ⇒ `map_by_header` (mất ở mẫu đích ⇒ `drop_from_print`);
  tách ⇒ `to:<heading đầu>`; `guess` chỉ cho `move_to:<new_key>` khi đủ cả ba: tên gần giống (`titleSimilarity` ≥ 0.6), cùng nhóm cha (heading
  cha cũ ghép với heading cha mới, hoặc cùng id / chồng lấn), mục đích là mục thiếu cần viết; mỗi mục đích chỉ đoán một lần. `undecided[]` =
  dòng `guess` chưa có quyết định (xác nhận = `PATCH …/decisions` gửi đúng `suggested`) + mục của bản ghi trước FLF-447 (không có `suggested`,
  luồng cũ chạy tiếp như trước). `ready` ghi `suggested` của mục `high` chưa chạm vào `decisions[]`, nên bước áp dụng không đổi. Mục thừa chữ
  tự do có thêm `drop_from_print` trong `choices` (đứng trước `delete`).
- **Ghép mục (FLF-447)**: heading cũ và mới trùng y hệt tên (bỏ số mục, gập dấu) ghép trước mọi luật (`by = section_id` khi cùng id, không thì
  `title`; hai mục khung khác id vẫn không ghép theo chữ); heading mới có heading cha gần nhất cùng `section_id` khung là heading con của mục đó
  ⇒ `pairing.children[]` (không vào `split`, không là mục thiếu; bản ghi cũ không có field này). Bảng phân quyền màn hình (`fixed:3.1.3`) so bộ
  cột bỏ cột vai trò (`permissions[].role_id`); cột thừa của mẫu đích là vai trò ví dụ.
- **`outline[]` (FLF-447, additive)**: dàn tiêu đề của tài liệu sau khi đổi, theo thứ tự heading mẫu đích (bỏ heading phần tử ví dụ); mục cũ không
  có chỗ chen sau mục mới mà heading cũ đứng trước nó đã ghép tới: `{ heading_text, level, status: kept | receives | needs_content | dropped,
  from_heading?: string[], table_change?: map | keep | drop, dropped_items?: [{ id | null, text }] (tối đa 5), dropped_total? }`. Lựa chọn hiệu
  lực = quyết định, không có thì `suggested`.
- **Ngôn ngữ (D9)**: `language.needs_translation` khi ngôn ngữ mẫu đích ≠ ngôn ngữ gốc của chữ trong Spine; chưa dịch gì ở lát này.
- **`credit_estimate`** (không trừ, không giữ credit): `translation` (đổi xuôi: mọi đơn vị dịch của Spine; đổi ngược: chỉ mục `keep` đã sửa; chia lô
  `BATCH_MAX_CHARS`, giá `translate_document`/lô) + `structural_moves` + `ai_resolve` (mỗi mục một lượt, giá `cr_propose` — số ước tính, chốt khi áp dụng).
- **Dữ liệu đổi giữa chừng**: `ready` kiểm lại baseline + khoá bản nháp + mẫu / file nền của dự án không đổi so với `from` (`409 TEMPLATE_MIGRATION_STALE`);
  CR đang mở có vị trí ở mục sắp bị xoá / chuyển ⇒ `409 TEMPLATE_MIGRATION_OPEN_CR` (FLF-527, xem "Kiểm lại");
  `warnings[]` báo phần mẫu đích đọc được một phần (vd không đối chiếu được bảng). Xoá bản / họ mẫu là đích của lần đổi mẫu chưa kết thúc ⇒
  `409 ORG_TEMPLATE_IN_USE_BY_MIGRATION`.

### Đổi mẫu (FLF-395 lát 5b) — áp dụng, hoàn tác, đổi ngược, dịch

| Method path | Vai trò | Body | Phản hồi |
|---|---|---|---|
| `POST /projects/:id/template-migrations/:migrationId/apply` | lead, analyst | — | 200 `MigrationDto` ở `applied` (hoặc 409 / 422 / 402, xem dưới) |
| `POST /projects/:id/template-migrations/:migrationId/revert` | lead, analyst | — | 200 `MigrationDto` ở `reverted` |

- **Áp dụng** chỉ từ `ready`. Thứ tự: kiểm lại → chiếm `applying` → [dịch] → chạy khô Spine → snapshot → dựng + lưu file nền mới → ghi Spine →
  ghi `TemplateProfile` + `Project` → `applied`. Không có giao dịch Mongo cho Spine, nên bước ghi Spine là điểm không quay lại: lỗi **trước** nó
  ⇒ migration về `ready`, bản nháp còn nguyên (file nền mới / bản riêng vừa đăng ký bị xoá); lỗi **sau** nó ⇒ chạy tiếp tới `applied`. Tiến trình
  chết giữa chừng ⇒ job `system/recover-template-migrations` (5 phút / lần, chỉ động tới lần áp dụng im lặng quá 10 phút) làm đúng như trên.
- **Kiểm lại** (409 `TEMPLATE_MIGRATION_STALE`, migration quay về `decisions`): `spine_version` ≠ giá trị ghim lúc `ready`, file nền / mẫu của dự án
  đổi, hoặc đổi ngược mà có Change mới. CR đang mở (mọi trạng thái trừ `written | released | rejected | cancelled`) có vị trí ở mục sắp bị xoá /
  chuyển ⇒ `409 TEMPLATE_MIGRATION_OPEN_CR` (FLF-527; kiểm cả ở `ready`), migration **giữ nguyên trạng thái**, `meta.open_crs[]` =
  `{ cr_id, title, status, sections: { section_id, heading }[] }`. Bản nháp khoá ⇒ `409 DRAFT_LOCKED`. Đang áp dụng ⇒
  `409 TEMPLATE_MIGRATION_APPLYING`; sai trạng thái ⇒ `409 TEMPLATE_MIGRATION_INVALID_STATE`.
- **Ghi Spine (FLF-466)**: không còn tạo CR giả (`source.kind = template_migration` chỉ còn ở bản ghi cũ); mọi lô ghi mang `changes[].by = system_change:<migrationId>`, `txn` bắt đầu `template-migration:<migrationId>` (`:revert` = lô đảo của đổi ngược, `:undo` = lô hoàn tác), và tạo `DocVersion` `kind: "system_change"` (`system_change: { type: "template_migration" | "template_revert", ref, summary }`, hiện trong `reviewPackageSchema.system_changes[]`). Op: xoá mục riêng (`custom:*`) ở bản ghi cũ chọn `delete`, thêm mục riêng trống cho heading riêng của mẫu chưa có cặp, chữ đã dịch. Dữ liệu có cấu trúc của mục khung (use case, bảng…) chỉ bị bỏ khỏi file nền, không xoá khỏi Spine. Op sai / phá bất biến ⇒ `409 TEMPLATE_MIGRATION_SPINE_REJECTED` (`meta.violations[]`), chưa lưu gì.
- **Profile mới**: `source_file_ref` / `source_sha256` (file nền mới), `heading_map`, `table_map`, `layout`, `language`, `section_*` / `function_originals`
  (có dịch ⇒ để trống, bản in dùng Spine), `template_context` của các mục thiếu, `migration_missing_sections` (mục của mẫu có nội dung mà dự án chưa có gì —
  cờ đỏ chặn phát hành tới khi BA viết xong), `migrated_base_at` + `migrated_base_spine`. `Project.template_ref` = bản đích, `template_intent = fixed`,
  `documentLanguage` theo mẫu. `TemplateMigration` thêm `translated`, `applied_at`, `snapshot`, `missing_sections`.
- **Dịch (D9)**: khi `language.needs_translation` — dịch chữ Spine **đè vào Spine** (tên phần tử trước, thân sau), mỗi lô một lượt `translate_document` (giữ /
  trừ credit theo lô như dịch thường; hết credit ⇒ `402`, chưa ghi gì, `ready` giữ nguyên). Bản dịch lưu trên migration: áp dụng lại sau lỗi không dịch (không
  trừ credit) lần hai. `language` / `documentLanguage` chỉ đổi sau khi chữ dịch đã nằm trong Spine. Nhãn wireframe trong `diagrams[].source` không dịch ở đây.
  Version đã phát hành không đổi (snapshot + binding).
  - **FLF-471**: lô model trả sai hình dạng (key lạ / lệch hình dạng / chép nguyên câu gốc) hoặc lỗi parse (422) **không còn** làm ném cả lượt áp dụng —
    phần chưa nhận được thử lại bằng cách chia đôi lô hỏng (dừng khi lô còn ≤5 đơn vị hoặc hết ngân sách thử lại: tối đa thêm 50% số lô ban đầu, không quá
    10 lượt). Đơn vị vẫn hỏng sau cùng ⇒ giữ chữ gốc trong Spine, **không chặn áp dụng**. Lượt `success` mà lô bị loại hết vẫn bị trừ credit (giống chế độ
    tạo mới — chưa hoàn credit cho trường hợp này). `502 TEMPLATE_MIGRATION_TRANSLATION_FAILED` chỉ còn cho lỗi nhà cung cấp thật (sau khi `executeAiAction`
    đã tự thử lại), hết credit (`402`) hoặc lượt bị huỷ.
  - `TemplateMigration` thêm `untranslated_keys: string[]` (path Spine của đơn vị chưa dịch được). `MigrationDto` thêm `translation_summary: { translated,
    untranslated, sections: [{ section_id, title }] } | null` — `sections` là mục còn giữ chữ gốc, quy theo `section_id` của tài liệu cũ (dùng chung bảng
    mục §4). Chưa áp dụng / không cần dịch ⇒ `null`. (Additive — FE đọc field này ở FLF-447.)
- **Hoàn tác** (D14): chỉ `applied`, và chỉ khi **chưa có Change nào ghi sau lần đổi mẫu** ngoài của chính nó (cờ / tiến độ tính lại không tính). Có Change sau ⇒
  `409 TEMPLATE_MIGRATION_REVERT_BLOCKED` (`meta.use = "reverse_migration"`, `meta.changes_after`) — dùng đổi mẫu ngược. Hoàn tác đảo các Change của lần đổi
  mẫu (một lô `…:undo`), khôi phục profile + file nền + `template_ref` + `template_intent` + `documentLanguage` từ snapshot, xoá file nền mới → `reverted`.
  Chạy lại sau lỗi tiếp được từ bước dở. Không đảo được ⇒ `409 TEMPLATE_MIGRATION_REVERT_BLOCKED` (`meta.violations[]`).
- **Đổi ngược** (D15) là một migration `direction = reverse`: đích là **bản chụp file nền** của lần đổi mẫu trước (dự án từng theo mẫu tự do được đăng ký một bản riêng
  của dự án cho file nền cũ để có đích chọn). Áp dụng đảo Change do lần đổi mẫu trước ghi (trả chữ gốc của mục chưa sửa, khôi phục mục đã xoá) + Change của người
  dùng ở mục `discard` (lịch sử CR giữ nguyên, việc đảo là lô mới `…:revert`); mục `keep` không đụng, cần dịch lại nếu khác ngôn ngữ. Op engine kiểm bất biến /
  liên kết trên toàn bản nháp: gãy ⇒ `409 TEMPLATE_MIGRATION_LINKS_BROKEN` (`meta.violations[]`), chưa lưu gì.
- **Lỗi khác**: file mẫu đích không còn trên kho ⇒ `409 TEMPLATE_MIGRATION_TARGET_UNAVAILABLE`; file nền mới dựng ra không qua kiểm cấu trúc ⇒ `422
  TEMPLATE_MIGRATION_BUILD_FAILED`; gói quá lớn ⇒ `422 TEMPLATE_MIGRATION_FILE_TOO_LARGE`.
- **Bản đánh dấu (Track Changes)**: lần ghi CR đầu tiên sau đổi mẫu chỉ so nội dung (bỏ heading + chữ hướng dẫn); đổi mẫu có dịch ⇒ không tạo bản đánh dấu.
  Cờ "bỏ chữ của khung mẫu" khi in lại một version đã phát hành được chốt trong binding của version (`strip_template_text`).

### Đổi mẫu (FLF-395 lát 5c) — sửa sau review: độ bền, AI, báo trước

**Endpoint mới**
| Method path | Vai trò | Body | Phản hồi |
|---|---|---|---|
| `PATCH /projects/:id/template-migrations/:migrationId/mapping` | lead, analyst | `{ edits: [{ key: "n<i>", section_id }] }` | 200 `MigrationDto` đã ghép + phân nhóm lại. Chỉ `mapping_review`, chỉ lần đổi mẫu theo **file mẫu tải lên** (bản riêng của dự án); mẫu org ⇒ `409 TEMPLATE_MIGRATION_MAPPING_LOCKED`; `key` lạ / `section_id` ngoài danh mục (hoặc `unmapped`) ⇒ `400 VALIDATION_ERROR` (`meta.ids`). Mapping đã sửa được ghi lại cả vào bản riêng của dự án |
| `POST /projects/:id/template-migrations/:migrationId/restore` | lead, analyst | — | 200 `MigrationDto` ở `failed`. Chỉ từ `apply_failed` |

**`MigrationDto` / `MigrationSummary` thêm field**
- `broken_links: { rule, path, message }[]` — đổi ngược: liên kết sẽ gãy nếu áp dụng ngay (chạy khô đúng bước áp dụng); hiện ở `GET` khi `mapping_review | decisions | ready`. Rỗng = ổn. Bước áp dụng vẫn kiểm lại (`409 TEMPLATE_MIGRATION_LINKS_BROKEN`).
- `revertable: boolean | null`, `revert_blocked_reason: "not_latest" | "migration_open" | "running" | "has_later_changes" | null` — lần đổi mẫu đã áp dụng có hoàn tác được không (cùng luật với `revert`); `null` khi chưa áp dụng. Ở danh sách chỉ có giá trị cho lần đã áp dụng **mới nhất**.
- `previous_template: { template_id, version, name, visibility: "org" | "project" } | null` — mẫu trước của lần đổi mẫu đã áp dụng, để "Quay về mẫu trước": mẫu org dự án từng theo, hoặc bản **riêng của dự án** được đăng ký cho file nền cũ khi dự án từng theo mẫu tự do / FPT. `POST …/template-migrations` nhận nó như mọi mẫu (`{ template_id, version }`) ⇒ `direction = reverse`.
- `language.switches_document_language: boolean` — xem "Dịch" bên dưới.

**Trạng thái mới**: `reverting` (hoàn tác đang chạy; chiếm chỗ của dự án), `apply_failed` (áp dụng kẹt quá `5` lần phục hồi — giữ snapshot, báo người tạo bằng thông báo `template_migration_failed`, chờ `restore`). Cả hai là trạng thái mở. Hoàn tác (`applied → reverting → reverted`) yêu cầu không có lần đổi mẫu khác đang mở (`409 TEMPLATE_MIGRATION_OPEN`).

**Rào ghi**: khi một lần đổi mẫu ở `applying` / `reverting`, mọi lần ghi bản nháp của người dùng (xác nhận CR, phát hành, áp lệnh sửa trong chat) bị `409 TEMPLATE_MIGRATION_APPLYING` — tránh chụp version từ profile cũ + Spine mới.

**Quyết định cho mục thừa (D8)**
- Mục **riêng chữ tự do** (`custom:*`): `keep_custom | delete | move_to:<mục>` (+ `ai_resolve` không áp dụng). `delete` xoá thật khỏi Spine.
- Mục **khung** (có dữ liệu có cấu trúc: use case, bảng, yêu cầu…): `keep_custom | drop_from_print | move_to:<mục>`. **`drop_from_print`** (hằng số FE `DROP_FROM_PRINT_CHOICE`, nhãn "Bỏ khỏi bản in") chỉ bỏ mục khỏi bản in: dữ liệu + liên kết trong Spine giữ nguyên, không bắn cờ vàng `template_section_absent`, hoàn tác / đổi ngược đưa mục về. Gửi `delete` cho mục khung ⇒ `400 VALIDATION_ERROR`. Conflict Record of Changes: `keep_custom | drop_from_print | ai_resolve`.

**AI cho lựa chọn của BA (D8)** — chỉ chạy khi BA đã chọn và đã được báo credit (`credit_estimate`), một lượt `template_migration_resolve` (3 credit) mỗi mục; kết quả lưu trên migration nên áp dụng lại không trừ lần hai:
- `move_to:<mục có cấu trúc>` của mục riêng chữ tự do: AI đề xuất op `add` vào mảng Spine của mục đích; op hợp lệ (chạy khô qua op engine) ghi qua CR `template_migration` kèm xoá mục riêng cũ; AI không chuyển được / op sai ⇒ giữ thành mục riêng (cảnh báo trong `warnings`, không mất chữ). Mục khung chuyển chỗ in không gọi AI.
- `ai_resolve` của conflict: AI chọn một cách ghép cụ thể trong các lựa chọn hợp lệ; không chọn được ⇒ cách giữ nguyên chữ / bảng cũ.

**Dịch (D9) theo loại dự án (`hasBaseFile`, FLF-466)**: dự án **có file nền** (import thật trừ `converted_from = "fpt"`, dự án tạo từ mẫu org có `template_ref`, hoặc dự án đã từng đổi sang mẫu có file nền / `migrated_base_at`) khi đổi sang mẫu khác ngôn ngữ ⇒ dịch đè vào Spine (`language.needs_translation = true`) và ghi `Project.source_language`. Dự án tạo SRS chuẩn (mode 2 thuần) hoặc chuyển từ FPT chưa áp file nền ngoài (Spine luôn tiếng Anh) mà mẫu khác ngôn ngữ ⇒ `language.needs_translation = false`, `switches_document_language = true`: chỉ đổi `documentLanguage` (lớp bản dịch hiện có lo phần in), không dịch Spine, không credit, không đặt file nền mới làm nền nguyên văn.

**Độ bền**: lượt áp dụng giữ `apply_token`, mọi bước ghi kiểm token (lượt chậm bị phục hồi thay thế sẽ dừng); lô op ghi tiếp sau lỗi vẫn có khoá lạc quan (`SPINE_VERSION_CONFLICT` ⇒ phục hồi về `ready`); snapshot không chứa bản sao Spine (mốc nguyên vẹn nằm ở `TemplateMigration.anchor_spine`, binding version tham chiếu `{ kind: "migration", id }`); kế hoạch op lớn lưu ra file. Waiver / "giữ nguyên" cờ của BA là thay đổi của người dùng (chặn hoàn tác, không bị đảo); chỉ cờ / tiến độ do tính lại là suy diễn.

### Đổi mẫu (FLF-520) — màn Xem lại kéo thả hai cột (chỉ thêm field)

**`MigrationDto.to` thêm**
- `heading_styles?: { level: 1 | 2 | 3; font: string | null; size_pt: number | null; color: string | null; bold: boolean; italic: boolean;
  caps: boolean; indent_cm: number | null }[]` — style heading cấp 1–3 của file mẫu đích, đọc từ `word/styles.xml` lúc chuẩn bị (và lúc ghép lại sau
  `PATCH …/mapping`), lưu trên migration (`to.heading_styles`), GET không đọc lại file. Nhận heading qua `w:name` = `heading N` hoặc
  `w:outlineLvl` (styleId bản địa hoá vẫn nhận), giá trị kế thừa theo `w:basedOn` rồi `w:docDefaults`: font = `w:rFonts@w:ascii`, cỡ = `w:sz` / 2,
  màu = `w:color@w:val` (hex hoa không `#`, `auto` ⇒ `null`), `w:b` / `w:i` / `w:caps`, thụt lề = `w:ind@w:left` đổi twip sang cm. Giá trị không
  đặt ⇒ `null` (`false` cho cờ). Cấp file không khai báo thì không có phần tử; bản ghi cũ / file không đọc được ⇒ không có field.
- `headings[].alternatives?: { section_id; score; matched_title }[]` — tối đa 3 mục thay thế, điểm giảm dần, không gồm `section_id` hiện tại; chỉ có ở
  heading `auto_confirmed`. Lấy từ bảng điểm tên của bước khớp mẫu (`profile-match`, mọi phần đạt ngưỡng `MATCH_MIN` của heading đó), lưu trên
  `heading_map[]` / `OrgTemplateVersion.headings[]` lúc phân tích file mẫu. `matched_title` = tên chuẩn của mục khớp với chữ heading; BE không viết câu
  lý do. Bản mẫu phân tích trước FLF-520 không có field này.

**`PATCH …/mapping`**: mọi edit, kể cả `section_id` trùng giá trị hiện tại ("Duyệt" mục chưa chắc), bỏ `auto_confirmed` và `alternatives` của heading
đó (ghi cả vào bản riêng của dự án). Ràng buộc giữ nguyên: chỉ `mapping_review`, chỉ đổi xuôi, chỉ file mẫu tải lên (`visibility = project`).

**`ai_resolve` của conflict chạy thật lúc áp dụng** (`POST …/apply`, không đổi request / response, credit tính như cũ: một lượt mỗi mục):
- `table_columns` / `record_of_changes` có bảng đích: AI nhận tên cột cũ, tên cột mới và tối đa 5 dòng mẫu của bảng cũ (từ file nền), trả cột mới ⇒ cột cũ.
  Hợp lệ ⇒ bảng ghép theo map đó (cột mới không có nguồn để trống). Tên cột lạ / một cột cũ dùng hai lần ⇒ bỏ kết quả, ghép theo tên + cảnh báo.
  AI thấy bảng cũ không hợp ⇒ được chọn thẳng một lựa chọn cụ thể (vd `keep_old_table`).
- `split_section` nhiều heading đích: mục có phần tử Spine ⇒ AI chia từng phần tử (như `distribute`); mục chữ tự do ⇒ AI chia các khối của vùng mục
  trong file nền, mỗi heading đích chỉ nhận khối của nó (giữ thứ tự), heading phụ thành mục riêng. Không có gì để chia (không file nền) ⇒ không gọi AI,
  không trừ credit, đặt cả mục vào heading đầu + cảnh báo. Kết quả sai ⇒ đặt cả mục một chỗ + cảnh báo.
- Kết quả lưu ở `resolved_items[]` (thêm `column_map?`, `item_targets?`, `block_targets?`), kèm dấu vân tay gồm dòng mẫu / khối ⇒ áp dụng lại không gọi
  AI lần hai trừ khi nội dung đổi. Cảnh báo đi vào `report.warnings` như các cảnh báo AI khác.

## FLF-375 (2026-11-11) — change request mode 1 đi đúng business flow (đổi body PATCH location, thêm endpoint + field)

**Breaking** ở `PATCH …/change-requests/{crId}/locations/{locId}` ⇒ PR nhãn `contract-change`. Spec: `spec/FLF-375-change-request/`
(workspace).

- `PATCH …/locations/{locId}`: body chỉ còn `{ conclusion?, reason? }` — **bỏ** `new_value`, `spine_ops`, `comment_text`
  (BF nguyên tắc 6: người dùng không sửa tay nội dung; muốn khác thì gõ hướng sửa cho AI qua `owner-step-draft`). Gửi field cũ
  ⇒ 400 `VALIDATION_ERROR`. Chấp nhận `edit` / `comment` khi AI chưa soạn ⇒ 409 `CR_NO_PROPOSAL` (mã mới). `not_related` vẫn
  bắt buộc `reason`. `manual` giờ nghĩa là "người dùng đã tự quyết chỗ này" (giữ nguyên / bỏ / gõ hướng sửa), AI không đè.
- **Bỏ khoá chỗ đang sửa** (BF §3.2 "Hai người sửa cùng lúc"): không còn 409 `PATH_LOCKED` ở impact / PATCH / owner-step-draft /
  revise; C-5 không còn luật `path_not_locked`; giá trị đổi trước khi xác nhận ⇒ vi phạm thường `value_changed` (AI soạn lại
  trên nội dung hiện tại) thay vì 409 `CR_VALUE_CHANGED` ở `/verify`. Lúc **xác nhận** (`/submit`) Code kiểm lại từng chỗ trên
  nội dung hiện tại: giống đề xuất ⇒ chỗ đó `not_related` (lý do "Đã được <ai> sửa giống đề xuất của bạn"), mọi chỗ như vậy ⇒
  CR `cancelled`; sửa phần khác cùng chỗ ⇒ ghép rồi ghi; đụng đúng phần đề xuất đổi ⇒ **không ghi**, CR về `manual_fix` và vị
  trí mang `conflict` (dưới). Chuyển trạng thái mới `ready_to_submit → manual_fix`.
- `CrLocation` thêm (tuỳ chọn, client cũ bỏ qua):
  - `display { kind, label, change: edit|add|remove|comment|none, before, after }` — tên chỗ + nội dung trước / sau dạng câu,
    không mã nội bộ (`kind` = tên mảng Spine hoặc `paragraph` · `table` · `image`). FE hiện cái này thay vì ghép path / id.
    `after = null` ở `edit` = đề xuất chưa chạy thử được (không phải xoá).
  - `conflict { at_proposal, current, proposal, changed_by, changed_at, proposed_at, question } | null` — so sánh 3 cột khi xác
    nhận bị người khác sửa. `proposed_at` = lúc AI soạn ① (FE in "① Lúc AI soạn (9:00)" / "② Hiện tại (BA2, 9:15)" và tô màu
    ① so ② / ① so ③ như Track Changes). `question { text, suggestions } | null`: gọi `owner-step-draft` ("AI soạn lại trên nội
    dung hiện tại") mà yêu cầu gốc **đụng thẳng** phần người kia vừa sửa ⇒ BE **không gọi model**, đặt câu hỏi + 2 gợi ý
    (BF §3.2 "AI hỏi lại trong chat, không tự chọn"); client gọi lại `owner-step-draft` với `instruction` = câu trả lời ⇒ AI soạn,
    `conflict` về `null`. `LocationProposal.proposed_at` ghi ở mọi chỗ AI soạn đề xuất.
- (11/11 chiều, BF §3.2) `ChangeRequest.created_by_name` (tuỳ chọn) — tên BA giữ đề xuất; FLF-512 thêm `created_by_email` (tuỳ chọn), có cả ở danh sách CR. UI hiện tên kèm email, không hiện `created_by` (mã thô). `POST …/submit` của người **không
  phải** người tạo CR ⇒ **403 `CR_NOT_REQUESTER`** ("Đề xuất này đang treo ở <ai> — chỉ người đó xác nhận được"). Lúc ghi mà
  luật Spine gãy trên nội dung hiện tại (`TransactionRejectedError`) ⇒ không còn 422 thô: CR chạy lại kiểm (C-5), chỗ gãy mang
  cờ đỏ (`verify.violations`), trạng thái theo luật kiểm (`proposing` / `manual_fix`); người khác ghi đúng lúc (lệch
  `spine_version`) ⇒ BE tự kiểm lại trên bản mới một lần rồi ghi ("ai xác nhận trước thì ghi trước").
- (17/11, BF §3.2 / spec UC-45 A6, UC-48) **403 `CR_NOT_REQUESTER`** mở rộng sang mọi bước áp dụng CR, không chỉ `/submit`:
  `/amend`, `/messages`, `/materials` (thêm / xoá), `/clarify`, `/answers`, `/impact`, `/propose`, `PATCH …/locations/{locId}`,
  `…/owner-step-draft`, `/verify`, `/resume` — người không tạo CR chỉ xem (`GET`) và thấy "<ai> có bản sửa chưa xác nhận".
  `/cancel`: người tạo **hoặc Lead**; Analyst khác ⇒ 403 `CR_NOT_REQUESTER`. `/revise`, `/groups/{gid}/decision`, `/close`
  (giai đoạn `in_review`) giữ nguyên.
- Endpoint mới `GET …/change-requests/pending-sections` ⇒ `PendingSection[] { section_id, title, items[{ cr_id, who }] }`:
  mục đang có đề xuất (`edit` / `comment`) của CR chưa đóng, `who` = tên BA tạo CR (fallback `requester`). FE in dưới tiêu đề
  mục trong tài liệu: "<ai> (CR-003) có bản sửa chưa xác nhận ở mục này" (BF §3.2). `others_pending[].requester` trong chi
  tiết CR nay cũng là tên BA tạo CR.
  - `others_pending [{ cr_id, requester }]` — CR khác chưa đóng có đề xuất ở cùng phần tử.
  - `keyword_score?`, `recall_score?` (`FoundLocation` nội bộ) — C-3 xếp hạng từ khoá bằng BM25, trộn với vector bằng RRF;
    `found_by: keyword` nay giữ cả khi có vector.
- Endpoint mới `POST …/change-requests/{crId}/messages` `{ text, language? }` ⇒ `CrDetail & { message }`: lệnh sửa ⇒ gộp vào
  CR như `/amend` (`{ kind: "amended" }`); câu hỏi ⇒ AI trả lời từ SRS + trạng thái CR (`{ kind: "answer", reply }`), không thành
  `amendments` (BF nguyên tắc 9). Phân loại bằng cùng luật với chat thường (FLF-546: nay AI chat quyết, xem mục FLF-546 cuối file).
- `CR_STATUS_LABELS.manual_fix` = "Cần bạn quyết" (trước "Cần sửa tay"). C-4 với CR lô use case (FLF-318) không còn tự gán
  `not_related` "Không thuộc lô thay đổi use case" cho chỗ ngoài lô — AI xem và đề xuất như mọi CR.
- Render tài liệu upload (không đổi shape): phần tử thêm / sửa qua CR in **trong** bảng của file (cột theo tiêu đề cột của file,
  không thêm cột); đuôi "Nhãn: giá trị" của phần tử cập nhật tại chỗ; vẽ lại sơ đồ gốc bỏ cả chú thích ngay dưới ảnh; sơ đồ use
  case của tài liệu upload là một hình tổng quát, use case ≥ 2 actor nối actor `User` (chỉ trên hình); sơ đồ ngữ cảnh mỗi actor
  đủ hai chiều. Import **không** tự thêm actor `User` vào Spine nữa (FLF-390 đã thêm, nay bỏ — bản 0.1 giữ nguyên trạng file).
- Script `npm run cleanup:manual-crs [--apply] [--project <id>]`: xoá CR còn vị trí `manual = true` từ trước (CR đã ghi ⇒ hoàn
  tác thay đổi Spine + xoá bản nháp của nó).

## FLF-447 (2026-11-23) — so sánh version theo mục, bảng theo hàng (#11, #15)

Dùng chung cho `GET /projects/:id/versions/compare` (UC-50) và `POST /projects/:id/reupload` (UC-25). `summary` giữ nguyên nghĩa (một bảng
có hàng đổi tính một `modified`).

- **Entry** (`blockDiffEntrySchema`) thêm `section` (tiêu đề mục chứa block = phần tử cuối của `heading_path`, heading thì chính nó; `""` =
  trước heading đầu), `section_key` (khoá mục = cả đường heading nối bằng `" > "`; hai mục trùng tên ở hai chỗ khác nhau có khoá khác) và `kind` (`paragraph` | `table` | `image` | `heading`). Bản ghi tải lại cũ không có hai field này ⇒ FE gom vào nhóm "Khác".
- **Bảng**: hai bảng còn lẻ giữa cùng hai block đã khớp ghép theo vị trí (không cần đủ độ giống từ). Bảng khớp mà khác chữ ⇒ entry `modified`
  có `table: { header, header_before?, rows[] }`. Ghép hàng theo cột mã (cùng tiêu đề hai bảng, mọi ô thân dạng mã `UC-01` / `NFR-17`,
  không trùng) ⇒ đổi thứ tự **không** tính là thay đổi; các hàng còn lại cũng coi việc chỉ đổi thứ tự (không sửa ô) là không đổi (không có trạng thái `moved` ở cấp hàng — FLF-466 P11); hàng lẻ giữa hai
  hàng đã ghép ⇒ độ giống từ ≥ 0.5 ⇒ `modified` + `cells_changed` (chỉ số ô). `rows[]` theo thứ tự bảng mới, hàng xoá chen đúng chỗ, hàng
  không đổi liền nhau gộp `{ change: "unchanged", count, rows }`. Chỉ đổi thứ tự hàng ⇒ không có entry.
- **Thứ tự entry**: theo tài liệu mới; khối bị xoá chen ngay trước khối mới đầu tiên ghép với khối cũ đứng sau nó (trước đây dồn cuối danh sách).
- **`sections[]`** = `[{ title, key, unchanged }]` (`key` = `section_key`) theo thứ tự tài liệu mới: số block không đổi của từng mục (không trả chữ). Bản ghi tải lại cũ ⇒ `[]`.
- So sánh version che cột "In charge" / "Người thực hiện" của bảng Record of Changes cả trong `table.rows` (hàng chỉ đổi ở cột đó không còn
  là thay đổi).
- Diff chữ trong đoạn làm ở FE; BE trả `before` / `after` của đoạn sửa như cũ. Hình chỉ báo `kind: image`, chưa trả đường tải ảnh của version.

## FLF-457: upload lại SRS trước baseline, Track Changes người ngoài, bản mới nhất, file không dấu version

Additive cho #11 `reuploadDiffDtoSchema` (bản ghi cũ đọc ra giá trị mặc định):

- `before_baseline` (bool): dự án chưa có baseline (đang soạn, `mode = fpt`) ⇒ so với đúng file tải về bản DRAFT của nội dung
  đang soạn, `against_version = "DRAFT"`. Chỗ nhận thành bản sửa qua chat (nguyên tắc 6), không tạo CR. Mode 1 chưa có bản gốc
  vẫn `409 IMPORT_INVALID_STATE`.
- `no_stamp` (bool): file không có dấu version ⇒ **không** từ chối (bỏ `IMPORT_REUPLOAD_NO_STAMP`), so theo nội dung với bản
  nháp hiện tại. `heading_match` (0…1): phần heading của bản đang so tìm thấy trong file; `suggest_reference` = `no_stamp` và
  `heading_match < 0.5` ⇒ FE gợi ý Dùng làm tham khảo.
- `stale` (`{ file_version, current_version }` | `null`): dấu version của file cũ hơn version mới nhất (chỉ sau baseline). Vẫn so.
- `markup[]` (`{ kind: track_change | comment, author, change?: text | format, text, section, location }`): Track Changes /
  comment của người ngoài trong file, **không** bị từ chối khi upload lại, mỗi chỗ một dòng. Lần import đầu (#2) vẫn từ chối.
- #2: file mang dấu của chính dự án khi import đang `baselining` / `incomplete` / `drafting` ⇒ `409 IMPORT_INVALID_STATE`
  (dùng #11), không đọc lại từ đầu.

## FLF-451 (2026-11-23) — màn đọc file trực tiếp (chỉ thêm field + 1 endpoint)

- `GET /projects/:id/import` → `extraction.sections[]` (cùng shape trong `POST …/import/extract|resume|pause`) thêm `reading: boolean`
  (AI đang đọc mục này; nhiều mục cùng lúc; import dừng / lỗi / dấu quá 15 phút ⇒ `false`) và
  `found: [{ entity, count, names[≤3] }]` — số phần tử đã tìm thấy theo loại (`entity` là khoá loại như `use_cases`, `actors`;
  ảnh sơ đồ đọc được = `diagram`, `names` = loại sơ đồ). Mục đã ghép lấy từ `fields`, mục đã đọc chưa ghép lấy từ output thô
  `partial.raw_steps`. Không có `value` đầy đủ.
- `GET /projects/:id/import/source` (mode import, quyền như `GET /import`): `{ import_id, sections: [{ section_id, title, level,
  blocks: [{ block_id, kind, text }] }] }`, mục theo thứ tự xuất hiện trong file, block theo `anchor.ordinal`; bảng = các hàng
  `| ô | ô |`, ảnh = `text` rỗng, block chưa gắn mục không trả. Header `ETag` (bản import + số block + số mục tách); gửi lại
  `If-None-Match` ⇒ `304`. Chưa upload ⇒ `404 IMPORT_NOT_FOUND`.
- Env: `IMPORT_CHECK_CONCURRENCY` (1-8, mặc định 3 — số lô kiểm tra 1.11 gọi cùng lúc); `IMPORT_AI_RETRY_BACKOFF_MS` mặc định
  `5000,15000,30000`.

## FLF-473 (2026-11-24) — chat sửa đoạn văn nối + câu đếm theo số phần tử (chỉ thêm field / giá trị enum)

Plan: `bug/plan-fix-06-sua-chat-doan-van-noi.md`. BE only trong lượt này; luật 14 của skill `apply-change-op/SKILL.md`
(sửa cho phần nối) **chưa đổi** — hoãn tới sau khi FLF-449 merge (tránh xung đột trên cùng file), xem TODO trong
`change.service.ts`. FE không đổi (không có worktree FE của ticket này).

- **`POST /projects/:id/changes/preview`, dự án import sau baseline** (`meta.requires_cr: true`): model không ra được
  lô hợp lệ (schema sai 3 lượt, trước đây chỉ có câu "chưa xác định được cần đổi gì") ⇒ `meta.cr_prefill?: { title,
  description, source? }` (hình `CrPrefill` đã có ở `prefill`) — FE hiện thẻ "Mở change request" điền sẵn thay cho chỉ
  câu hỏi lại. Không ảnh hưởng ca khác (field chỉ xuất hiện đúng tình huống này).
- **`LOCATION_FOUND_BY`** thêm giá trị **`count`**: vị trí mang câu đếm số phần tử trong văn xuôi ("Hệ thống có 10 use
  case") mà CR làm đổi đúng số phần tử của loại đó (thêm/xoá use case/actor/màn/chức năng/quy tắc nghiệp vụ qua lô đã
  duyệt hoặc ops xem trước đính kèm CR). Với `found_by` chứa `count`, `entity_paths` của vị trí giữ **tên collection**
  (`"use_cases"`…) thay cho path phần tử như các nguồn khác — chỉ để C-4/C-5 biết đếm loại nào, không đổi hình DTO.
  Chỉ nhận số viết bằng **chữ số** ("10 use case"), không nhận số viết bằng chữ ("mười use case") — bản đầu.
- Không đổi endpoint, không đổi schema Spine, không đổi `changeLocationDtoSchema` (giá trị enum mới nằm trong tập đã
  khai kiểu `string`).

### FLF-469: C-5 kiểm đề xuất (không đổi endpoint)

- `verify.violations[].rule` có giá trị mới: `request_not_done` (code: CR xoá / thêm cả một chức năng hay màn hình mà phần tử đích
  còn nguyên / chưa có phần tử nào được thêm) và `request_not_met` (AI: yêu cầu chính chưa được làm, chỉ có ghi chú nhắc người
  duyệt tự làm). Cả hai là lỗi chặn như mọi vi phạm code: AI soạn lại tối đa 2 lần rồi sang sửa tay. FE hiện `message` sẵn có,
  không cần đổi kiểu.
- Lỗi schema / bất biến của cả lô giờ gắn về đúng vị trí sinh ra phần tử lỗi (trước đây gắn cho mọi vị trí có op), nên chỉ
  vị trí đó bị soạn lại.
- Vị trí mới `found_by: "mention"` cho đoạn văn còn nhắc phần tử CR xoá (tối đa 20); ô "thêm mới" `functions[]` / `screens[]`
  cho mục tính năng; `reason` mới của lô soạn gộp: "Thêm chức năng kèm màn, thông báo và phần liên quan" / "Xoá chức năng kèm
  màn, thông báo và phần chỉ thuộc nó".
- (FLF-469, gắn use case) Lô soạn gộp của CR chức năng bật luật 3i / 3j của `apply-change-op` (1.11.0): chức năng mới gắn vào use
  case có sẵn (`set use_cases[id=…].function_ids` = danh sách cũ + chức năng mới), xoá chức năng cuối cùng của use case thì xoá
  luôn use case trong lô và ghi giả định trên vị trí use case (không hỏi lại). Model sót thì code bù (`function-use-case-link.ts`,
  đoán theo màn rồi theo tính năng, đúng một use case mới chọn). Không đoán được ⇒ ghi chú "chưa gắn" trên vị trí use case /
  `functions[]` để Lead xác nhận khi duyệt. `verify.ai_flags[].rule` có thêm `function_no_use_case` và `use_case_emptied` (cờ vàng,
  không chặn; FE hiện `message` sẵn có). Prompt `cr-propose` 2.10.0 (luật 16, 17) cho đường dự phòng theo từng vị trí.

## FLF-468 (2026-11-25) — bản in chế độ giữ file gốc: mục CR thêm in đúng chỗ, đúng khuôn (không đổi API / Spine)

Chỉ đổi file Word xuất ra của dự án **Upload SRS có sẵn** (`start_kind ≠ new`), kể cả theo mẫu cố định. Mục không bị CR chạm vẫn giống
hệt bản trước (nguyên văn file).

- **Tính năng / chức năng CR thêm mà file không có mục cho nó** (lỗi E2E-1):
  - in thành **heading mới** cùng style heading của file (ưu tiên heading cùng loại tính năng / chức năng, cùng cấp), số mục gõ tay
    được ghép theo bản in ("3.6 Authentication", "3.6.1 Reset Password");
  - đặt đúng vị trí bản in, ngay **trước heading kế tiếp của file** (sau mục cuối của nhóm). Không còn gộp vào thân mục cha (trước "3.1")
    thành chữ đậm;
  - chức năng mới của tính năng **đã có** cũng là heading mới sau chức năng cuối của tính năng đó (3.5.2 sau 3.5.1), thân 3.5 giữ nguyên;
  - có heading mới ⇒ mục lục của file đánh dấu cập nhật khi mở (Word hỏi cập nhật field; heading mới vào mục lục).
- **Thân chức năng mới ở mẫu cố định** theo khuôn **chức năng anh em trong file** (cùng tính năng, gần nhất đứng trước; không có thì chức
  năng gần nhất trong layout): cùng nhãn đầu dòng ("Function trigger: …", "Function description: …"), cùng kiểu khối (đoạn / dòng danh
  sách), cùng thứ tự trường. Không in thẻ loại validation (`[required]`, `[format]`, `[business]`), không dòng "Screens: …". File
  không có chức năng nào làm khuôn được (không đoạn gắn phần tử, hoặc dùng tiêu đề con) ⇒ khung FPT (tiêu đề con Function trigger /
  Function description…), tính năng mới chỉ có heading.
- Không đổi quy tắc FLF-335 cho **mục của mẫu** (chỉ heading của mẫu vào mục lục); mục lặp CR thêm là ngoại lệ vì tính năng / chức năng
  là phần lặp của mẫu (như FLF-413, TechMart 11/11).
- Ghi chú còn lại của FLF-468 (lát A–D): chức năng bị CR xoá mất cả heading lẫn thân (heading `_Toc` mất ⇒ mục lục cập nhật khi mở);
  bảng của file (thông báo, quy tắc…) vá theo hàng thay vì dựng lại; mục `slot:*` của mẫu cố định không có bảng nguồn in bảng thật
  (≥ 3 cột) hoặc danh sách "<mã> – <nội dung>" (2 cột); mục chức năng dùng tiêu đề con khung FPT trong file vẫn dựng theo khung đó.

## FLF-454: Dừng ở bước kiểm tra AI (1.9) và báo lại credit 1.9

Additive:

- `paused.reason` thêm giá trị **`credit_notice`** (`IMPORT_PAUSE_REASONS`): import `checking` dừng vì credit 1.9 thực tế (cấu trúc đích cuối, sau I-4 và I-5) lớn hơn số đã báo ở màn đọc khung. Trước đây BE đặt `user` (trùng lý do người dùng tự bấm Dừng). Ở trạng thái này #4 `credit_estimate` trả số mới (chỉ phần kiểm); #10 = xác nhận đúng số đó, không báo lại lần nữa. Client cũ không biết giá trị mới nên coi như một lý do dừng khác.
- #10b `POST /import/pause` nhận cả `checking`: `check` đọc cờ Dừng trước mỗi lô và trước lượt kiểm chéo ⇒ lô chưa mở không gọi AI, không trừ credit; lượt đang gọi dở chạy xong như ở I-4.

## FLF-522 (2026-12-04) — màn đọc file: ảnh thật, kết quả đọc từng ảnh, tổng đã tìm thấy không đếm trùng (chỉ thêm field + 1 endpoint)

- `GET /projects/:id/import` → `extraction.found_total: [{ entity, count, names[≤3] }]`: tổng đã tìm thấy của **cả file**, mỗi phần tử
  một lần theo (loại, mã) dù được nhắc ở nhiều mục (actor ở bảng actor và ở cột Actors của bảng use case; màn hình ở bảng mô tả màn và ở
  mục chức năng). Cộng `found` của từng mục sẽ đếm trùng — FE hiện dòng "Đã tìm thấy" bằng field này.
- `extraction.sections[].images: [{ block_id, kind }]`: ảnh AI đã đọc trong mục. `kind` = loại sơ đồ (`usecase`, `erd`, …), `other`
  (không phải sơ đồ, bỏ qua) hoặc `unsupported` / `unavailable` / `failed` (không đọc được ⇒ nội dung trong hình không vào tài liệu).
  Ảnh chưa tới lượt không có mặt.
- `GET /projects/:id/import/source` → block ảnh thêm `image?: string` = part ảnh trong file gốc (`word/media/…`).
- **Mới** `GET /projects/:id/import/source/image?import_id=&part=` (quyền như `GET /import/source`): bytes PNG / JPEG của part đó,
  `Cache-Control: private, max-age=86400`. Chỉ part của một block ảnh thuộc **lần import đang có** (`import_id` khác lần mới nhất
  hoặc part lạ ⇒ `404 IMAGE_NOT_FOUND`); định dạng không nhúng được (EMF / WMF…) ⇒ `415 MEDIA_NOT_EMBEDDABLE`; không tải được file
  gốc ⇒ `503 IMAGE_UNAVAILABLE` (thử lại được); thiếu tham số ⇒ `400 VALIDATION_ERROR`.

## FLF-522 (2026-12-04) — tin nhắn trong CR nhắm phần đang chọn (chỉ thêm field)

- `POST …/change-requests/{crId}/messages` nhận thêm `location_id?` (mã vị trí, cùng dạng `locationIdSchema`): phần đề xuất người
  dùng đang chọn (chip "Đang trả lời" ở ô chat). Có `location_id` và câu không phải câu hỏi ⇒ AI soạn lại đúng phần đó như
  `POST …/locations/{locId}/owner-step-draft` ⇒ `message: { kind: "redrafted", location_id }`; câu hỏi vẫn ⇒ `{ kind: "answer", reply }`.
  Không có `location_id` ⇒ như cũ (`amended` / `answer`). Client cũ không gửi field này, không đổi gì.
- `CrLocation.proposal` thêm `explanation?: string | null`: câu AI giải thích đề xuất cho người yêu cầu, theo ngôn ngữ chat
  (tiếng Việt / Anh theo chữ người yêu cầu viết, không theo ngôn ngữ tài liệu). Có cả với `not_related` (vì sao giữ nguyên).
  `null` với đề xuất cũ, đề xuất tất định (đổi tên hệ thống, sơ đồ gốc), cảnh báo thay cho đề xuất, hoặc khi người dùng tự quyết
  chỗ đó. `reason` giữ nguyên (ngôn ngữ tài liệu, cho bước kiểm tra). Client cũ bỏ qua field này.
- `POST …/messages` (không đổi hình dạng): trong CR chỉ bước Làm rõ được hỏi. Tin không có động từ sửa mà AI trả lời muốn hỏi
  lại (vd. "job phải có ngưỡng") ⇒ coi là nội dung cần sửa, gộp vào CR (outcome `amended`, bước Làm rõ hỏi tiếp bằng thẻ của nó).
  CR không gộp được ⇒ outcome `answer`, câu hỏi in thành danh sách đánh số cuối `reply`.
- `PATCH …/locations/:locationId`: `action` thêm `restore` ("Đưa lại"). Bỏ (`not_related`) một chỗ AI đã soạn đề xuất ⇒ BE giữ
  bản đó riêng (không bước nào áp nó); `restore` chép về y nguyên (kể cả chữ cũ lúc soạn), không gọi AI, `manual = false`.
  Không có bản đã bỏ ⇒ `409 CR_NOTHING_TO_RESTORE`. Chi tiết vị trí thêm `can_restore: boolean`. AI soạn đề xuất mới cho chỗ đó
  ⇒ bản đã bỏ mất.
- Endpoint mới `GET /projects/:projectId/flags/:flagId/related` ⇒ `{ flag_id, target, locations[{ path, section_id, is_target }] }`:
  chỗ liên quan của một cờ **trước khi tạo CR**, cùng cách tìm của bước tìm vị trí (`findSpineLocations`, ý định "đổi tên",
  tất định, không credit): phần tử bị cờ (`is_target`) + phần tử câu cờ nhắc mã (vd "ATT-003 and ATT-010", mã phải có trong
  Spine) + chỗ nhắc tên / mã của chúng. `path` cùng dạng `entity_path` của tài liệu dựng ⇒ FE bôi các chỗ đó khi bấm cờ và
  ghi "nhắc ở N chỗ". Cờ trỏ mục / khối ảnh và câu cờ không nhắc mã nào ⇒ `target: null`, `locations: []`.
  Cờ không có ⇒ `404 FLAG_NOT_FOUND`. Chỉ dự án import.

## FLF-546 (2026-12-20) — tin gõ trong CR: AI đọc ý định thay luật từ khoá (thêm field + 1 giá trị `kind`)

- `POST …/change-requests/{crId}/messages`: không còn luật từ khoá (`isChangeInstruction` / `isQuestion`). Mọi tin qua một lượt
  AI chat (action `CHAT`, 2 credit) kèm tóm tắt CR và, khi CR `awaiting_answers`, các câu đang hỏi. AI trả cờ:
  - `clarify_reply` (hoặc `edit_request`) lúc `awaiting_answers` ⇒ chữ gõ lưu nguyên vào vòng đang chờ (`free_reply`, `answers: []`)
    rồi chạy lại C-2 như `/answers` (rõ ⇒ đi tiếp, mơ hồ ⇒ vòng hỏi mới trong trần 3 vòng, lời rút lại ⇒ `withdraw_suggested`)
    ⇒ `message: { kind: "clarified" }` (**mới**);
  - `edit_request` + `location_id` ⇒ `redrafted`; `edit_request` + CR nhận gộp ⇒ `amended`;
  - còn lại ⇒ `{ kind: "answer", reply }` (lưu `side_messages`); vòng hỏi và bộ đếm vòng không đổi. AI chat muốn hỏi lại ⇒ câu hỏi
    in thành danh sách đánh số cuối `reply`, **không** còn tự gộp vào CR.
  - AI lỗi / trả lời rỗng / thiếu credit ⇒ lỗi trả về (`502 AI_PROVIDER_ERROR` khi AI không trả lời được); không có đường dự
    phòng từ khoá.
- `ChangeRequestDto.clarifications[].free_reply?: string` (**mới**): câu người dùng gõ tự do thay cho trả lời từng câu. Vòng có
  `free_reply` là vòng đã trả lời (`pending_questions` rỗng). Client cũ bỏ qua field này.
- `/answers`, `/amend` không đổi (đáp án trên thẻ câu hỏi vẫn đi `/answers`; `/amend` lúc `awaiting_answers` vẫn 409).
- Schema output CHAT nhận `edit_request` / `clarify_reply` (trước đây zod lọc mất `edit_request`, cờ không tới code rẽ luồng).
- Chat thường (SSE): bấm Dừng / Esc lúc đang dựng bản sửa (lệnh bắt bằng từ khoá hoặc AI báo `edit_request`) ⇒ ngắt lượt AI
  dựng bản sửa, không tự ghi (kể cả khi mức duyệt cho phép), không lưu tin AI, không gửi `finish` (như dừng lời chat).

## 2026-12-21 — tin gõ trong CR: bỏ cả yêu cầu ngoài vòng hỏi, vị trí tin trong luồng (thêm field + 1 giá trị `kind`)

- `POST …/change-requests/{crId}/messages`: CR **không** `awaiting_answers` mà AI chat báo `withdraw` (người dùng muốn bỏ cả yêu
  cầu, `chat.md` mục 5f) ⇒ `message: { kind: "withdraw" }` (**mới**). BE không huỷ, không lưu cặp hỏi-đáp; FE hỏi "Huỷ CR?" (huỷ
  vẫn qua `/cancel`). Lúc `awaiting_answers` lời rút lại vẫn là câu trả lời tự do (`clarified` + `withdraw_suggested`).
- `ChangeRequestDto.side_messages[].after_round?: number`, `.while_asking?: boolean` (**mới**): số vòng làm rõ đã có lúc hỏi, và
  vòng cuối khi đó đang chờ trả lời hay không ⇒ FE xếp cặp hỏi-đáp đúng chỗ trong luồng tin (giữa câu hỏi và câu trả lời của
  vòng đang chờ, hoặc sau vòng đã qua). Cặp lưu trước bản này không có ⇒ FE để cuối luồng như trước.
- `ChangeRequestDto.amendments[].after_round: number` (**mới trong DTO**, BE đã lưu từ phase 8): số vòng làm rõ đã có lúc gộp lệnh.
- Schema output CHAT nhận thêm `withdraw`.

## 2026-12-21 — thẻ dự án biết import đang chờ Bắt đầu (thêm field)

- `Project.import_awaiting_start: boolean` (**mới**, mặc định `false`, có trong `GET /projects` và `GET /projects/:id`): `true` từ lúc
  đọc khung xong (`import_state` đã là `extracting`) tới lúc người dùng bấm Bắt đầu (`POST …/import/extract`). Danh sách dự án chỉ có
  `import_state` nên trước đây thẻ ghi "Đang đọc nội dung" dù chưa bấm Bắt đầu. Dự án cũ không có field ⇒ `false` (giữ nhãn cũ).
