# Vận hành FlintFlow

Chạy hệ thống trên máy, chạy bằng docker compose, biến môi trường, seed dữ liệu, sao lưu, xoay secret.
Kiến trúc code ở `docs/architecture.md` và `flintflow_fe/docs/fe-architecture.md`.

Hệ thống có **năm** tiến trình: Mongo · PlantUML · Gotenberg · backend (:5000) · frontend (:3000). Ba cái
đầu là phụ thuộc của backend — thiếu PlantUML thì diagram trả `render_status: "error"`, thiếu Gotenberg thì
xuất PDF trả `503 PDF_EXPORT_UNAVAILABLE` (xuất Word vẫn chạy), cả hai đều không làm sập app; thiếu Mongo
thì không làm gì được.

---

## 1. Chạy trên máy (dev)

```bash
# 1. hạ tầng
cd flintflow_be
cp .env.example .env            # điền secret thật
docker compose up -d mongo mongo-init plantuml gotenberg

# 2. backend
npm ci
npm run seed:e2e-user           # tài khoản đăng nhập được ngay (đã verified + có credit)
npm run dev                     # :5000

# 3. frontend
cd ../flintflow_fe
cp .env.example .env.local
npm ci
npm run dev                     # :3000
```

Kiểm nhanh: `curl http://localhost:5000/health` phải trả `mongo: "ok"`, `plantuml: "ok"`, `gotenberg: "ok"`.

Gotenberg (xuất PDF, FLF-316) chỉ cần `docker compose up -d gotenberg` **một lần**: `restart: unless-stopped`
nên container tự lên lại cùng Docker. Lần kéo đầu ~1,5 GB. BE chạy trên máy gọi nó ở `GOTENBERG_URL`
(mặc định `http://localhost:3001`).

Mongo của compose chạy **replica set `rs0`**, nên từ máy phải nối bằng `directConnection=true`:

```
MONGO_URI=mongodb://localhost:27017/flintflow?directConnection=true
```

Không có `directConnection`, driver sẽ đọc cấu hình replica set và cố nối tới `mongo:27017` — tên
service chỉ phân giải được bên trong mạng docker.

---

## 2. Chạy tất cả bằng docker compose

```bash
cd flintflow_be
cp .env.example .env
docker compose up -d            # mongo + mongo-init + plantuml + gotenberg + backend + frontend
docker compose ps
curl http://localhost:5000/health
open http://localhost:3000
```

| Service | Ảnh | Cổng | Ghi chú |
| --- | --- | --- | --- |
| `mongo` | `mongo:7` | 27017 | `--replSet rs0`; dữ liệu ở volume `mongo-data` |
| `mongo-init` | `mongo:7` | — | chạy `scripts/mongo-init-rs.sh` rồi thoát; chạy lại được |
| `plantuml` | `plantuml/plantuml-server:jetty-v1.2025.4` | 8080 | tag **được ghim** |
| `gotenberg` | `gotenberg/gotenberg:8.38.1` | 3001 → 3000 | `.docx` → PDF (LibreOffice + font Noto); tag **được ghim**; `--api-timeout=90s` |
| `backend` | build từ `./Dockerfile` | 5000 | đợi `mongo-init` xong mới khởi động |
| `frontend` | build từ `../flintflow_fe/Dockerfile` | 3000 | đợi `backend` healthy |

Biến điều chỉnh: `BACKEND_PORT` · `FRONTEND_PORT` · `MONGO_PORT` · `PLANTUML_PORT` · `PLANTUML_TAG` ·
`GOTENBERG_PORT` · `GOTENBERG_TAG` ·
`MONGO_DB` · `PUBLIC_API_URL` · `GOOGLE_CLIENT_ID` · `AI_PROVIDER_OVERRIDE` · `FRONTEND_CONTEXT`.
Đặt cổng khác là cách chạy compose song song với stack dev đang mở trên máy.

`/health` trả:

```json
{"status":"ok","mongo":"ok","plantuml":"ok","gotenberg":"ok","redis":"off","version":"1.0.0","assets":{"prompts":2,"skills":32,"steps":56}}
```

`mongo: "error"` ⇒ `status: "error"` + HTTP 503 (load balancer rút instance ra). `plantuml: "error"` hay
`gotenberg: "error"` chỉ là `degraded` + HTTP 200 — diagram hỏng nhưng phần còn lại phục vụ được, chặn deploy vì nó là phản ứng
thái quá.

**Vì sao replica set dù chỉ một node.** Mongo chỉ cho phép transaction đa document trên replica set.
`src/shared/db/transaction.ts` có đường dự phòng khi không có transaction, nhưng đường đó ghi theo thứ
tự khác và không nguyên tử. Dev nên chạy đúng cấu hình production; nếu replica set làm máy chậm, bỏ
`--replSet` khỏi `command` của service `mongo` — code vẫn chạy, chỉ là kém an toàn hơn khi ghi.

**Vì sao tag PlantUML được ghim.** Tag nổi `jetty` từng đổi hành vi báo lỗi giữa hai lượt
`docker compose pull`, làm `src/shared/diagram/plantuml.test.ts` đỏ mà không có commit nào đổi code.

**`NEXT_PUBLIC_API_URL` là địa chỉ của trình duyệt, không phải của docker.** Next nhúng mọi biến
`NEXT_PUBLIC_*` vào bundle lúc **build**, và bundle đó chạy trong trình duyệt của người dùng —
`http://backend:5000` chỉ phân giải được bên trong mạng compose. Đổi giá trị này phải **build lại**
image FE, không phải restart container.

Lệnh hay dùng:

```bash
docker compose logs -f backend
docker compose up -d --build backend     # build lại sau khi sửa code
docker compose down                      # giữ dữ liệu
docker compose down -v                   # XOÁ luôn volume Mongo
```

---

## 3. Biến môi trường

`src/config/env.ts` validate bằng zod và **thoát ngay** nếu sai — thiếu secret không được phép chạy
tiếp. `.env.example` là danh sách đầy đủ kèm giải thích; dưới đây chỉ là những chỗ dễ sai.

| Biến | Bắt buộc | Ghi chú |
| --- | --- | --- |
| `NODE_ENV` | production | phải là `production`. Để `development` trên môi trường thật thì `app.ts:76` **cho qua mọi origin** dù `credentials: true`, và toàn bộ refine `isProd` của `env.ts` (secret ≥ 32, `MONGO_URI`/`APP_PUBLIC_URL` không localhost) đều tắt — hỏng im lặng, không có log nào báo |
| `MONGO_URI` | có | production **không được** chứa `localhost` |
| `JWT_ACCESS_SECRET` `JWT_REFRESH_SECRET` | có | production: ≥ 32 ký tự, không phải placeholder. `openssl rand -base64 48` |
| `COOKIE_SAME_SITE` `COOKIE_DOMAIN` | production | FE và BE **khác site** (FE `flintflow.io.vn`, BE `*.azurewebsites.net`) ⇒ `COOKIE_SAME_SITE=none`, nếu để `lax` trình duyệt không gửi cookie `refreshToken` ⇒ `/auth/refresh` trả `MISSING_REFRESH_TOKEN`, user bị đăng xuất sau khi access token hết hạn (FLF-137). BE ở subdomain cùng site (`api.flintflow.io.vn`) ⇒ giữ `lax`, `COOKIE_DOMAIN=.flintflow.io.vn`. Local không lộ lỗi vì `localhost:3000`/`:5000` cùng site. App setting production đặt `none` + `COOKIE_DOMAIN` trống; có tác dụng từ lần merge develop → main ngày 2026-11-28 (trước đó `main` hardcode `sameSite: "lax"`) |
| `MODAL_BASE_URL` | khi dùng skill `provider: glm` | **không còn default trong code**; để trống ⇒ `AI_PROVIDER_NOT_CONFIGURED` |
| `APP_PUBLIC_URL` | khi bật billing | domain public của **BE này** để payment service POST callback (`payment-service.client.ts:48`); production không được là localhost |
| `PLANTUML_BASE_URL` | production | thiếu ⇒ default `localhost:8080` ⇒ **mọi** diagram `render_status: "error"` trong khi `/health` vẫn trả HTTP 200. Production: `https://flintflow-plantuml.azurewebsites.net` (§5) |
| `PLANTUML_TIMEOUT_MS` | không | default 15000. Production đặt **30000**: use-case ~70 UC mất 13 s ở lượt đầu sau khi PlantUML restart (JVM chưa JIT-warm), warm còn ~4 s |
| `GOTENBERG_URL` | production | thiếu ⇒ default `localhost:3001` ⇒ xuất PDF luôn `503 PDF_EXPORT_UNAVAILABLE` trong khi `/health` vẫn HTTP 200 (`gotenberg: "error"`). Production: Container App `flintflow-gotenberg` (§5) |
| `GOTENBERG_TIMEOUT_MS` | không | default 60000. Production đặt **90000**, khớp `--api-timeout=90s` của Gotenberg: tài liệu lớn ở lượt đầu sau khi container khởi động lâu hơn nhiều so với lúc warm |
| `AI_PROVIDER_OVERRIDE` | không | ghi đè provider của mọi skill; chỉ dùng cho CI / smoke (`mock`) |
| `QUALITY_LENS_ENABLED` `CONSISTENCY_LLM_ENABLED` | không | FLF-449: S-9.2 Soát chất lượng và S-8.4 Rà nhất quán bằng AI, mặc định **bật** (tốn credit theo lô). `false` để tắt khẩn: bước trả `skipped`, ước tính credit tính 0 |
| `EMBEDDING_PROVIDER` | không | `off` (mặc định) · `gemini` · `mock`. C-3 tìm vị trí CR theo nghĩa (§2 "Bật tìm vị trí CR theo nghĩa"). `gemini` dùng `GEMINI_API_KEY`; kèm `EMBEDDING_MODEL` (`gemini-embedding-001`), `EMBEDDING_DIMENSIONS` (768 — phải bằng số chiều của Atlas index), `EMBEDDING_API_BASE_URL`, `EMBEDDING_TIMEOUT_MS`, `CR_VECTOR_TOP_K` (20), `CR_VECTOR_MIN_SCORE` (0.82) |
| `KNOWLEDGE_ENABLED` `KNOWLEDGE_*` | không | Knowledge RAG trong chat, mặc định tắt — xem §4 "Knowledge RAG" |
| `AI_PAYLOAD_RETENTION_DAYS` | không | default 30. Số ngày giữ prompt/response của lượt gọi model (`aiactionpayloads`, TTL index). Prompt mang nguyên văn điều người dùng nhập ⇒ đây là **hạn giữ dữ liệu người dùng**, đổi thì phải đổi cả cam kết với người dùng. `0` = không lưu gì. Đổi giá trị chỉ có tác dụng với document mới: TTL index đã tạo thì phải `collMod` hoặc drop index để Mongo nhận hạn mới |
| `AI_PAYLOAD_MAX_CHARS` | không | default 40000 ký tự mỗi bên. Quá trần thì cắt giữa, giữ đầu (luật của skill) và cuối (projection + câu trả lời của user); `promptChars`/`responseChars` vẫn là độ dài thật |
| `FLINTFLOW_ASSETS_DIR` | không | ghi đè thư mục `assets/`; image production đã có `/app/assets` |
| `NEXT_PUBLIC_GOOGLE_CLIENT_ID` (FE) | không | thiếu ⇒ **không có nút đăng nhập Google**, phần còn lại chạy bình thường (`lib/google-auth.ts`). Nhúng lúc build ⇒ đổi phải build lại image FE |
| `GOOGLE_CLIENT_SECRET` `GOOGLE_TOKEN_ENC_KEY` | khi bật tích hợp Google Docs | thiếu một trong hai (hoặc thiếu `GOOGLE_CLIENT_ID`) ⇒ `/api/v1/integrations/google` trả `503 GOOGLE_INTEGRATION_DISABLED`, FE ẩn thẻ "Tích hợp". Secret của **cùng** OAuth client với đăng nhập; OAuth consent screen phải có scope `drive.file`. Khoá là 32 byte base64 (`openssl rand -base64 32`), sai độ dài ⇒ BE không khởi động. Ở chế độ `Testing` của Google, refresh token hết hạn sau 7 ngày ⇒ user thấy "Cần kết nối lại" |
| `NEXT_PUBLIC_GOOGLE_API_KEY` `NEXT_PUBLIC_GOOGLE_APP_ID` (FE) | khi cho chọn Google Doc để import | thiếu một trong hai ⇒ không có nút "Chọn từ Google Drive" ở bước tải SRS. API key giới hạn API = Google Picker API, referrer = domain FE; App ID là **project number** (không phải project id) — thiếu thì Picker chọn được file nhưng BE không đọc được (`403 GOOGLE_FILE_FORBIDDEN`). Nhúng lúc build |

**Thử MCP server Google Docs** (`POST /api/v1/mcp/google-docs`): `npx @modelcontextprotocol/inspector`, transport
*Streamable HTTP*, URL `http://localhost:5000/api/v1/mcp/google-docs`, header `Authorization: Bearer <access token FlintFlow>`
(tài khoản đã nối Google ở trang Hồ sơ). Tool ghi chỉ ghi khi `dryRun: false` + `expectedRevisionId` lấy từ `get_outline`.

**Trợ lý Google Docs** (panel trong workspace): provider / model lấy từ frontmatter `assets/prompts/google_docs_agent.md`
(mặc định `anthropic` ⇒ cần `ANTHROPIC_API_KEY`); provider phải gọi tool ổn định — GLM qua Modal không nên dùng ở đây.
2 credit mỗi tin nhắn (`google_docs_agent`), Áp dụng / Bỏ qua đề xuất miễn phí. Agent nối MCP server trong bộ nhớ, không gọi
HTTP vòng về BE. `AI_PROVIDER_OVERRIDE=mock` ⇒ trợ lý trả một câu cố định, không gọi tool.

Vài quyết định hay bị hỏi lại:

- **Không có `PAYMENT_WEBHOOK_SECRET`.** `handlePaymentCallback` kiểm `client_id` rồi **đọc lại đơn
  hàng từ payment service** (`getPaymentOrder`) thay vì tin payload gửi tới. Chữ ký webhook sẽ là một
  secret nữa phải xoay mà không thêm được gì so với việc không tin payload.
- **Prompt/response không nằm cùng `aiactionlogs`.** Hai thứ có vòng đời khác nhau: số liệu chi phí giữ
  lâu dài, còn prompt chứa dữ liệu người dùng nên có hạn. TTL của Mongo xoá cả document chứ không xoá
  được một field, nên để chung thì đặt hạn giữ là mất luôn số liệu chi phí.
- **Không có `DIAGRAM_STORAGE`.** Ảnh diagram đã render luôn nằm trong GridFS (bucket `diagram-files`),
  không có lựa chọn thứ hai để cấu hình.
- **Không có biến chọn provider cho từng skill.** Provider nằm ở frontmatter `SKILL.md` — nó là một
  phần của prompt, không phải một phần của môi trường. `AI_PROVIDER_OVERRIDE` là cửa thoát hiểm cho CI,
  không phải cách cấu hình thường ngày.

### Secret không bao giờ được commit

`.env`, `.env.local` nằm trong `.gitignore` của cả hai repo và **chưa từng** có trong lịch sử git
(kiểm bằng `git log --all -- .env.local` và `git log --all -S "<client id>"`). Chỉ `.env.example` được
theo dõi, và nó chỉ chứa placeholder.

```bash
git ls-files | grep -E '^\.env' | grep -v example    # phải rỗng ở cả hai repo
grep -rn "modal.direct" src/                          # phải rỗng
```

---

## 4. Seed dữ liệu

```bash
npm run seed:e2e-user -- --email fixture@flintflow.io --password fixture-password-123 --credits 1000
npm run seed:e2e-user -- --email admin@flintflow.io --role admin --credits 5000
npm run seed:fixture -- --user fixture@flintflow.io --fixture full   # Spine 19 màn
npm run migrate:sections -- --dry-run                                # project mô hình cũ → Spine
npm run migrate:mode1-v2 -- --dry-run                                # xem trước
npm run migrate:mode1-v2                                             # xoá index chết của CR-theo-block (an toàn)
npm run migrate:mode1-v2 -- --clean-data                             # + xoá vị trí CR bản cũ, bỏ field chết (một chiều)
npm run migrate:cr-released -- --dry-run                             # FLF-466 P01: backfill CR written → released (theo release cr_ids)
npm run migrate:cr-released
npm run migrate:s1-order -- --dry-run                                # FLF-466 P08: đồng bộ tiến độ S-1 trước B-2 cho Spine cũ
npm run migrate:s1-order
```

**`migrate:mode1-v2` bắt buộc với DB đã chạy P2–P4 trước mode 1 v2 (FLF-186).** Vị trí CR giờ theo `path` phần tử
Spine, nhưng mongoose **không bao giờ xoá index cũ** nên `changelocations` còn `projectId_1_cr_id_1_block_id_1`
UNIQUE — vị trí V4 không có `block_id` ⇒ C-3 chết từ vị trí thứ hai với `E11000 … dup key: { …, block_id: null }`.
Lần chạy mặc định chỉ đụng index (tạo lại được); xoá dữ liệu phải tự gọi `--clean-data`. Unique index
`(projectId, cr_id, path)` chỉ tạo được sau khi hết vị trí bản cũ (chúng không có `path`).

**Chat session bỏ `isActive` (FLF-244) — không bắt buộc.** Field và index `{projectId, isActive}` đã gỡ khỏi model;
document cũ còn field thì vô hại. Index `projectId_1_isActive_1` mongoose không tự xoá — muốn dọn thì chạy tay
`db.chatsessions.dropIndex("projectId_1_isActive_1")`.

**Mode 1 v3 (bám BPMN, 2026-09-22) — không cần migration.** Dữ liệu project mode 1 tạo trước v3 vẫn đọc được
nguyên trạng: baseline v1 đã ký, CR nguồn `chat` (enum giữ để đọc), cờ đã waive, version 0.x/1.0 cũ. Chỉ hành vi
**từ nay** đổi: sau import mọi sửa qua CR (`CHANGE_REQUIRES_CR`), không chạy step / ký v1 / waive (`MODE1_NO_*`),
CR mới không nhận nguồn `chat`. Version cũ không có bản có đánh dấu (`has_tracked_file: false` ⇒ tải `tracked` trả
bản thường); import cũ không có `image_ref` nên bản render cũ vẫn thiếu ảnh — muốn có ảnh thì import lại file.
Đọc ảnh diagram khi import và ảnh tài liệu bổ sung của CR dùng Anthropic `claude-haiku-5-5`, cần
`ANTHROPIC_API_KEY` (cấu hình tại hai skill [import-extract-diagram](../assets/skills/action/import-extract-diagram/SKILL.md)
và [cr-material-image](../assets/skills/action/cr-material-image/SKILL.md)).
Thiếu key ⇒ I-4 **không dừng**, ảnh được giữ nguyên + cờ vàng `import_image_unread` (không trích được thực thể từ ảnh).
Credit, schema kết quả và cơ chế thử lại không đổi; không dự phòng sang Gemini khi đọc ảnh. Các action chữ giữ
provider/model hiện hành; embedding C-3 và knowledge vẫn dùng `EMBEDDING_PROVIDER` / `GEMINI_API_KEY` riêng.

Trong docker compose, image production không có `tsx` nhưng có bản đã biên dịch:

```bash
docker compose exec backend node dist/scripts/seed-e2e-user.js --email fixture@flintflow.io --credits 1000
```

`seed:e2e-user` đặt `emailVerified: true` và nạp ví. **Không** dùng `POST /auth/register` cho môi
trường tự động: `login` từ chối tài khoản chưa xác thực email (`403 EMAIL_NOT_VERIFIED`) và trong CI
không có hộp thư nào để bấm link.

Tài khoản admin đầu tiên cũng được tạo tự động từ `ADMIN_EMAIL` / `ADMIN_PASSWORD` lúc khởi động.

---

### Render lại sơ đồ use case của dự án cũ

```bash
npm run rerender:usecase -- --dry-run   # liệt kê project và số hình, không ghi
npm run rerender:usecase                # render lại thật
```

Chạy **một lần** cho **mọi** dự án sau khi deploy bản sửa ký pháp sơ đồ use case — không bỏ qua nhóm
nào. `source_hash` chỉ hash `actors[]` + `use_cases[]`, không hash code vẽ, nên không dự án nào tự vẽ
lại và `diagram_stale` cũng không bắn; `.puml` đang lưu giữ nguyên bản sai chuẩn cũ (mũi tên trên cạnh
actor, actor nối thẳng vào use case mở rộng) mà không có tín hiệu nào báo.

Điều đó đúng với **cả** dự án một hình (`D02`) lẫn dự án đã tách sẵn (`D02-1`, `D02-2`): id phần đầu
luôn được giữ nguyên nên mọi phần đều trùng id cũ và trùng `source_hash` ⇒ `unchanged()` short-circuit.
`force: true` của script là đường duy nhất làm mới.

Script **không gỡ id nào** khi số phần không đổi, nên baseline đã ký trỏ `diagram-ref:D02` hay
`diagram-ref:D02-1` vẫn nạp được ảnh §2.2.1 từ store. Số phần giảm (dự án rút bớt use case) thì phần
dư mới bị gỡ — đó là hành vi có sẵn, không phải do bản sửa này.

**Sao lưu Mongo trước** (mục 6): script ghi hàng loạt vào `diagrams[]` và file store.

Không dùng `POST /:projectId/diagrams/usecase/render {"force": true}` thay cho script: route đó không
truyền `step_id`, nên change ghi `step_id: null` và `fixed:2.2.1` bị đánh `stale` ⇒ cờ đỏ ở S-9.5.
Script truyền `step_id: "S-3.6"` đúng bước sở hữu section.

---

### Đổi `diagrams[].puml` → `source` + `format` (FLF-339)

Bản có FLF-339 đọc được cả Spine cũ (`puml`) lẫn mới (`source` + `format`), nên migration chỉ là **dọn dẹp** —
không bắt buộc chạy trước khi bật bản mới. Nhưng bản **cũ** không đọc được dạng mới, nên thứ tự deploy / rollback cố định:

```bash
# deploy
mongodump --uri "$MONGO_URI" --collection spines --gzip --archive=spines-$(date +%F).gz   # 1. backup (mục 6)
# 2. deploy image mới
npm run migrate:diagram-source -- --dry-run   # 3. đếm Spine + diagram sẽ đổi
npm run migrate:diagram-source -- --apply     # 4. ghi; báo "bỏ qua" ⇒ chạy lại cho tới khi 0

# rollback về image chưa có FLF-339
# 1. dừng ghi: tắt backend + worker (lượt ghi xen vào sẽ lại mang dạng mới)
npm run migrate:diagram-source -- --revert    # 2. bằng image MỚI (script chỉ có ở bản này): trả diagrams[] về dạng puml
# 3. lùi image rồi bật lại; Spine nào vẫn lỗi đọc ⇒ khôi phục từ backup của bước deploy
```

- Script ghi **thô** (pipeline update CAS theo `spine_version`), không qua op engine, không tăng `spine_version`,
  không tạo change — nội dung Spine không đổi, chỉ đổi tên field.
- Baseline snapshot và lịch sử `changes` không bị viết lại: dạng cũ ở đó được chuyển lúc đọc, vĩnh viễn.
- `--revert` báo số hình `format = svg`: code cũ không vẽ được chúng (thành cờ `render_error` tới khi vẽ lại).

---

### Chạy step pipeline mà không gọi model

`AI_PROVIDER_OVERRIDE=mock` ghi đè provider của **mọi** skill; `mock.provider.ts` trả output hợp schema
theo `ActionType` (lô op **rỗng**). Đủ để một step đi trọn `Intake → Elicit → Draft → Render → Review →
gate_ready` trong ~0,3 s mà không ra mạng và không tốn credit thật:

```bash
AI_PROVIDER_OVERRIDE=mock docker compose up -d --wait backend
npm run run:pipeline -- --api http://localhost:5000/api/v1 --until B-0.2 --name "Smoke mock"
```

Nó chứng minh **đường đi**, không chứng minh nội dung — mock không đọc được Spine nên không sinh op nào.
Kiểm nội dung thì dùng fixture op-case (`fixtures/op-cases/`) hoặc provider thật (`E2E_AI=1`).

---

### Bật tìm vị trí CR theo nghĩa (hybrid retrieval C-3)

C-3 (`cr-impact.service.ts`) tìm vị trí bằng đồ thị Spine (đích C-2, phần tử tham chiếu, phần tử nhắc mã/tên) — phần
này **không đổi**. Nguồn bổ sung trước đây là khớp chuỗi từ khoá: trượt từ đồng nghĩa / câu Việt–Anh ("tự đăng xuất khi
không thao tác" ↔ "session timeout") và bắt quá rộng (FLF-171 P2 chạm trần 80 vị trí, phần lớn `not_related`). Khi bật,
nguồn đó được thay bằng top-K phần tử gần nghĩa nhất theo Atlas Vector Search (`found_by: vector`, `vector_score`); trần 80
ưu tiên vị trí đồ thị rồi điểm vector. Không có ứng viên vector (tắt, Mongo không phải Atlas, project chưa embed, không
phần tử nào trên ngưỡng) ⇒ từ khoá như cũ.

```bash
# .env (dev, DB Atlas): bật provider; GEMINI_API_KEY đã có
EMBEDDING_PROVIDER=gemini
# tạo collection + index nếu thiếu (index dev `spine_embeddings_vector` đã tạo tay — script chỉ kiểm định nghĩa)
npm run migrate:spine-embeddings -- --dry-run
npm run migrate:spine-embeddings -- --index-only
# embed mọi project mode import (chạy lại an toàn: chỉ embed phần tử đổi chữ)
npm run migrate:spine-embeddings
```

- Index tự cập nhật **chạy nền** sau finalize import (baseline 0.0) và sau khi C-7 ghi CR có op
  (`embedding-sync.service.ts`): chỉ embed phần tử đổi `text_hash`, xoá dòng của phần tử đã xoá. Lỗi chỉ ghi log
  `[embedding] …`, không chặn luồng; mỗi project một lượt đang chạy, gọi dồn ⇒ chạy lại một lần.
- Rút yêu cầu từ tài liệu tham khảo (BF §3.6.1, `extraction.service.ts`) tra theo nghĩa như C-3, **cả trước baseline**
  (FLF-510): ngay trước lượt tra, server đồng bộ index rồi **chờ tối đa 20 giây** (`syncEmbeddingsForLookup`, cùng queue
  `embedding`) vì step và chat trước baseline không tự đồng bộ index. Lần đầu của một project embed toàn bộ phần tử (vài giây),
  các lần sau chỉ phần đổi chữ. Quá hạn thì log `[embedding] đồng bộ index chưa xong sau … ms` và lượt đó tra trên index đang
  có; lượt đồng bộ vẫn chạy tiếp ở nền.
- Kiểm C-3 đang tìm theo nghĩa chưa (FLF-483): khởi động server rồi tạo một CR có bước "Phần liên quan". Thấy log
  `[C-3] EMBEDDING_PROVIDER=off - không tìm theo nghĩa` (một lần) hoặc `[C-3] Mongo không có $vectorSearch` ⇒ C-3 chỉ tìm
  theo liên kết, mã / tên và từ khoá (giá trị cụ thể như "5 triệu" vẫn tìm ra, nhưng không có chỗ chỉ gần nghĩa). Không có dòng
  nào trong hai dòng này ⇒ đang tìm theo nghĩa. Máy E2E / staging nên đặt `EMBEDDING_PROVIDER=gemini` (kèm `GEMINI_API_KEY`) và
  chạy `npm run migrate:spine-embeddings`; dev cá nhân giữ `off`.
- Chỉ số liên quan: log `[C-3] Mongo không có $vectorSearch` (không phải Atlas, nhớ cho cả process), `[C-3] tìm vị trí theo
  vector lỗi …` (rơi về từ khoá lượt đó).
- Embedding **không trừ credit** (chi phí một lượt embed vài trăm phần tử ≈ vài nghìn token đầu vào) — chờ nhóm chốt
  (`docs/spec-gaps.md`).
- Đổi `EMBEDDING_MODEL` / `EMBEDDING_DIMENSIONS` ⇒ mọi dòng bị coi là lệch hash và embed lại ở lượt đồng bộ sau; số chiều
  phải khớp `numDimensions` của Atlas index (script báo lệch, không tự sửa index).
- Ngưỡng `CR_VECTOR_MIN_SCORE` (0.82 ≈ cosine 0.64, vì Atlas đổi cosine về `(1 + cos) / 2`) chọn theo một mẫu nhỏ đo bằng
  Gemini thật (`docs/measurements.md`, "C-3 hybrid retrieval") — vẫn phải hiệu chỉnh trên dữ liệu dev trước khi bật ở production.

### Knowledge RAG

Hỏi đáp có trích dẫn trong chat (FLF-267, thiết kế ở `docs/knowledge-rag.md`). Mặc định **tắt**: client gửi
`knowledge: true` khi tắt nhận `409 KNOWLEDGE_DISABLED`.

| Biến | Mặc định | Ghi chú |
| --- | --- | --- |
| `KNOWLEDGE_ENABLED` | `false` | bật cờ `knowledge` của `POST /chats/:chatId/messages(/stream)` |
| `KNOWLEDGE_TOP_K` | `5` | số chunk đưa vào prompt trả lời |
| `KNOWLEDGE_MIN_SCORE` | `0.66` | **cosine** của chunk gần nhất; dưới ngưỡng ⇒ "không đủ căn cứ", không gọi model. Chọn theo F1 tốt nhất ở `eval:knowledge --retrieval-only` (bảng "Ngưỡng từ chối", đo 2026-10-09) — đổi corpus thì đo lại |
| `KNOWLEDGE_LEXICAL_WEIGHT` | `0` | trọng số danh sách từ khoá trong RRF. 0 = xếp theo vector, từ khoá chỉ thêm ứng viên ở cuối (và là đường dự phòng khi không có vector). Eval 2026-10-09: mọi trọng số > 0 đều làm R@5 giảm (100% → 87,5% ở trọng số 1) |
| `KNOWLEDGE_CORPUS_DIR` | `assets/skills` | thư mục mặc định của `ingest:knowledge` |
| `KNOWLEDGE_VECTOR_BACKEND` | `atlas` | `atlas` = `$vectorSearch` (Mongo không hỗ trợ ⇒ tự lùi về `memory`); `memory` = cosine vét cạn trong process |

Cần embedding (`EMBEDDING_PROVIDER=gemini` + `GEMINI_API_KEY`, cùng biến với C-3). Embedding tắt ⇒ chỉ tìm theo từ
khoá (`$text`). Bật lần đầu trên một DB:

```bash
npm run migrate:knowledge-index -- --dry-run      # xem sẽ tạo gì
npm run migrate:knowledge-index                   # collection knowledge_chunks + text index + vector index knowledge_chunks_vector (Atlas)
npm run ingest:knowledge -- --dir assets/skills --corpus skills --dry-run   # thống kê chunk, không embed, không nối DB
npm run ingest:knowledge -- --dir assets/skills --corpus skills             # embed chunk mới/đổi, xoá chunk đã mất
npm run ingest:knowledge -- --dir assets/knowledge/iso-29148 --corpus iso-29148   # FLF-465: điều khoản ISO/IEC/IEEE 29148 (chat tra cả hai corpus)
```

Script migrate idempotent, **không bao giờ sửa / xoá index đang có** — lệch định nghĩa (đổi `EMBEDDING_DIMENSIONS`,
trọng số text index) chỉ được báo, sửa tay trên Atlas. Atlas dựng vector index vài phút; trong lúc đó truy hồi chỉ có từ
khoá. Sửa skill thì chạy lại `ingest:knowledge` sau deploy (chỉ chunk đổi `text_hash` mới được embed lại; đổi model hoặc
số chiều ⇒ embed lại toàn bộ). Embedding không trừ credit; một câu trả lời `knowledge_answer` trừ 2 credit, câu bị từ
chối không trừ.

Đo chất lượng bằng provider thật (không nối Mongo, gọi thẳng provider, không trừ credit; script in ước lượng số lượt gọi
trước khi chạy):

```bash
EMBEDDING_PROVIDER=gemini GEMINI_API_KEY=… npm run eval:knowledge -- --retrieval-only --label baseline --cache --seed-cache-from-db
EMBEDDING_PROVIDER=gemini GEMINI_API_KEY=… MODAL_BASE_URL=… npm run eval:knowledge -- --answers --mode both --label baseline --min-score <ngưỡng chọn> --cache
```

Gemini free tier: 1 000 text embed / ngày (mỗi text trong lô tính một lượt) và trần token / phút. `--cache` lưu vector ra
`test/e2e-ai/results/.knowledge-embedding-cache.jsonl` (ghi theo nhóm 50 — quota hết giữa chừng vẫn giữ phần đã embed),
`--seed-cache-from-db` nạp vector đã ingest ở `knowledge_chunks` (cần `MONGO_URI`) ⇒ bộ chunk chính không embed lại.

## 5. Production trên Azure

Subscription `Azure for Students`, region Southeast Asia.

| Thành phần | Tài nguyên | App Service Plan |
| --- | --- | --- |
| Backend | Web App `flintflow-be` (RG `flintflow-be_group`), image từ ACR `flintflowacr` | `ASP-mitsu-b404` (B1) — dùng chung với `payment-service` và 2 app khác |
| PlantUML | Web App `flintflow-plantuml` (RG `flintflow-be_group`), image `plantuml/plantuml-server:jetty-v1.2025.4` kéo thẳng từ Docker Hub, **không qua ACR** | `ASP-mitsu-b404` (B1) — **chung** với BE (xem dưới) |
| Gotenberg | Container App `flintflow-gotenberg` trong environment `flintflow-aca-env` (RG `flintflow-be_group`, Consumption), image `flintflowacr.azurecr.io/gotenberg:8.38.1` | không dùng App Service Plan — scale về 0 |
| Frontend | không nằm trên Azure | — |

**PlantUML đang chung plan với BE.** Thiết kế ban đầu tách PlantUML ra plan riêng: nó là JVM, bật Always On
nên giữ RAM thường trú, mà plan B1 thiếu RAM thì App Service restart cả plan, kéo theo `payment-service`.
Thực tế plan riêng chưa được tạo; `ASP-mitsu-b404` đang gánh 5 app, RAM trung bình ~74%, đỉnh 97% (đo
2026-11-28). Vì vậy Gotenberg không đặt lên plan này.

**Vì sao Always On.** ~10-20 lượt generate/ngày nên container idle gần như cả ngày. Không bật thì App
Service unload sau ~20 phút, và lượt render kế tiếp lãnh cold start JVM 10-30 s — vượt
`PLANTUML_TIMEOUT_MS`. Đây là lý do phải trả tiền cho plan B1 thay vì dùng Free.

App setting của `flintflow-plantuml`: `WEBSITES_PORT=8080` · `PLANTUML_LIMIT_SIZE=8192` · Always On ·
HTTPS only. Thiếu `WEBSITES_PORT` thì app trả 503 vĩnh viễn và log chỉ nói "container didn't respond to
HTTP pings", không nói gì về cổng.

**Mạng.** `.puml` chứa dữ liệu khách hàng, nên `flintflow-plantuml` chỉ nhận request từ outbound IP của
`flintflow-be` (26 rule Allow + Deny all mặc định). Hệ quả: curl thẳng từ máy vào PlantUML trả **403** —
đó là đúng, đường kiểm còn lại là `/health` của BE. Đổi plan của BE làm đổi outbound IP ⇒ phải thêm rule
cho dải mới:

```bash
az webapp show -g flintflow-be_group -n flintflow-be --query possibleOutboundIpAddresses -o tsv
az webapp config access-restriction add -g flintflow-be_group -n flintflow-plantuml --rule-name allow-be-<n> --action Allow --ip-address <ip>/32 --priority <n>
```

`deploy.yml` **không phải đổi**: PlantUML là app độc lập, không nằm trong pipeline.

### Gotenberg (xuất PDF, FLF-316)

**Mô hình.** Azure Container Apps (Consumption), `minReplicas 0`, `maxReplicas 1`, 1 vCPU / 2 GiB. Không
chiếm RAM của `ASP-mitsu-b404`; lưu lượng demo nằm trong hạn mức miễn phí hằng tháng của Consumption.
Đánh đổi: lượt xuất PDF đầu tiên sau một lúc không dùng chịu cold start ~10-20 s (nằm trong
`GOTENBERG_TIMEOUT_MS=90000`).

Environment `flintflow-aca-env` là loại **express**: không nhận `revisionSuffix`, và từ ~20 rule IP trở lên
revision báo `InvalidRequest: The upstream request was rejected` ⇒ rule IP gộp theo CIDR (3 rule, xem bước 3).
Máy dùng Azure CLI 32-bit không cài được extension `containerapp` (pip lỗi) ⇒ mọi thao tác dùng `az rest` /
`az deployment`, không cần extension.

```bash
RG=flintflow-be_group
APP=flintflow-gotenberg
TAG=8.38.1   # GHIM, cùng tag với docker-compose.yml
URL="/subscriptions/<sub>/resourceGroups/$RG/providers/Microsoft.App/containerApps/$APP?api-version=2024-03-01"

# 1. Image qua ACR: kéo ẩn danh từ Docker Hub bị chặn rate limit trên IP dùng chung của Azure
az acr import -n flintflowacr --source docker.io/gotenberg/gotenberg:$TAG --image gotenberg:$TAG

# 2. Container: image ACR (registry dùng admin user của ACR, secret `acr-password`), cổng 3000, ingress external,
#    command ["gotenberg"] + args tắt route không dùng (chromium, webhook, downloadFrom — tránh bị dùng để tải URL
#    tuỳ ý) và --api-timeout=90s, liveness probe GET /health
#    Sửa: GET $URL ⇒ đổi properties.template ⇒ PUT lại (PATCH template không tạo revision mới)

# 3. Mạng: .docx chứa dữ liệu khách ⇒ chỉ nhận request từ outbound IP của flintflow-be, gộp CIDR:
#    20.44.216.0/21 · 20.43.151.0/24 · 20.212.64.12/32 (phủ đủ 25 IP của possibleOutboundIpAddresses)
az webapp show -g $RG -n flintflow-be --query possibleOutboundIpAddresses -o tsv

# 4. Trỏ BE sang Gotenberg
az webapp config appsettings set -g $RG -n flintflow-be --settings GOTENBERG_URL=https://<fqdn> GOTENBERG_TIMEOUT_MS=90000
```

FQDN hiện tại: `flintflow-gotenberg.ambitioussky-a0b192c0.southeastasia.azurecontainerapps.io`.

Kiểm sau deploy:

```bash
az rest --method get --url "$URL" --query "properties.{prov:provisioningState, image:template.containers[0].image}"
curl -s -o /dev/null -w "%{http_code}\n" https://<fqdn>/health    # từ máy cá nhân: 403 (đúng)
curl -s https://<api>/health | jq                                  # "gotenberg": "ok"
```

Rồi xuất PDF một tài liệu lớn (fixture 19 màn) trên production.

Đổi plan của BE làm đổi outbound IP ⇒ cập nhật rule IP cho **cả** `flintflow-plantuml` và `flintflow-gotenberg`.
Gỡ: `az rest --method delete --url "$URL"` (+ environment `flintflow-aca-env` nếu không còn app) + xoá
`GOTENBERG_URL` trên `flintflow-be`.

### Smoke test sau khi deploy

`/health` trả **HTTP 200 cả khi PlantUML hỏng** (`degraded`, `health.ts:10-11`), nên `curl -sf` một mình
không phát hiện được — phải kiểm từng thành phần, nếu không PlantUML chết sẽ âm thầm làm mọi diagram
`render_status: "error"` mà không ai biết:

```bash
body=$(curl -sf https://<api>/health) || { echo "BE không trả lời"; exit 1; }
echo "$body" | jq
echo "$body" | grep -q '"mongo":"ok"'    || { echo "Mongo hỏng"; exit 1; }
echo "$body" | grep -q '"plantuml":"ok"' || { echo "PlantUML hỏng ⇒ diagram sẽ render_status: error"; exit 1; }
echo "$body" | grep -q '"gotenberg":"ok"' || { echo "Gotenberg hỏng ⇒ xuất PDF sẽ trả 503"; exit 1; }

# đi vài step đầu của pipeline bằng provider thật, không đụng dữ liệu người dùng
npm run run:pipeline -- --api https://<api>/api/v1 --until S-1.4 --name "Smoke $(date -I)"
```

`src/scripts/run-full-pipeline.ts` tự đăng nhập, tạo project, chạy `run` → trả lời Elicit → `gate accept`
cho từng step, rồi ghi báo cáo markdown. Bỏ `--until` thì nó đi trọn `B-0.1 → S-9.5 → assemble → Word →
baseline` — đó là lượt chạy của mốc **M4** (số liệu ở `docs/measurements.md`). Một lượt trọn tốn vài
trăm credit và 30–60 phút, nên smoke test thường ngày hãy dùng `--until`.

---

## 6. Sao lưu và phục hồi Mongo

```bash
# sao lưu (từ máy, Mongo của compose)
docker compose exec -T mongo mongodump --archive --gzip --db flintflow > backup-$(date +%F).gz

# phục hồi
docker compose exec -T mongo mongorestore --archive --gzip --drop < backup-2026-09-16.gz
```

Ảnh diagram nằm trong GridFS **cùng database**, nên `mongodump` đã bao gồm chúng; không có thư mục file
nào phải sao lưu riêng. Tài liệu người dùng upload nằm ở Cloudinary — sao lưu theo chính sách của
Cloudinary, không nằm trong `mongodump`.

Trước khi phục hồi lên môi trường đang chạy: dừng backend (`docker compose stop backend`) để không có
lượt ghi nào xen vào giữa, phục hồi xong mới bật lại.

---

## 7. Xoay secret

Thứ tự đúng để không làm rơi request nào:

1. **JWT.** Đổi `JWT_ACCESS_SECRET` làm mọi access token đang lưu hành hết hiệu lực ngay — người dùng
   phải đăng nhập lại. Làm vào giờ thấp điểm; refresh token cũng phải đổi (`JWT_REFRESH_SECRET`) nếu
   nghi ngờ lộ, và khi đó xoá luôn collection refresh token.
2. **Khoá provider AI** (`MODAL_*`, `ANTHROPIC_API_KEY`…): tạo khoá mới ở nhà cung cấp → cập nhật biến →
   restart backend → thu hồi khoá cũ. Không thu hồi trước khi restart: mọi step đang chạy sẽ hỏng giữa
   chừng và credit đã reserve phải đợi TTL mới hoàn.
3. **`PAYMENT_API_KEY`**: phối hợp với payment service; `client_id` đổi thì callback cũ bị từ chối
   (`INVALID_CLIENT_ID`), nên đổi cả hai phía trong cùng một cửa sổ.
4. **Google client id**: giá trị public theo thiết kế, nhưng vẫn phải đổi ở cả `GOOGLE_CLIENT_ID` (BE)
   và `NEXT_PUBLIC_GOOGLE_CLIENT_ID` (FE, cần **build lại** image FE).
5. **`GOOGLE_TOKEN_ENC_KEY`**: đổi khoá thì mọi refresh token Google đã lưu không giải mã được nữa — lượt dùng kế
   tiếp tự đánh dấu "Cần kết nối lại", user bấm Kết nối lại là xong. Quyền cũ phía Google không bị thu hồi;
   nghi lộ khoá thì xoá luôn collection `googleconnections` sau khi đổi.

Sau mỗi lần xoay: `curl /health` và một lượt đăng nhập thật.

---

## 8. CI/CD

| Workflow | Repo | Chạy khi | Làm gì |
| --- | --- | --- | --- |
| `backend-ci` | be | push/PR main·master·develop | typecheck (cả test) · unit + integration + coverage · build |
| `docker` | be | push/PR main·master·develop | build image BE và FE · `docker compose up` thật rồi kiểm `/health` và transaction |
| `deploy` | be | push `main` | build → ACR → Azure Web App |
| `frontend-ci` | fe | push/PR main·master·develop | typecheck · lint · unit · build · **e2e Playwright** trên BE thật |
| `docker` | fe | push/PR main·master·develop | build image FE, chạy thử container |

Ba lỗi đã sửa vì sẽ hỏng ngay lượt chạy đầu (T24):

1. **`npm ci` hỏng trên Linux ở cả hai repo.** Lockfile sinh trên Windows thiếu optional dependency chỉ
   có ở nền tảng khác (`@emnapi/runtime`, `@emnapi/core` ở FE; `yaml` ở BE) ⇒
   `EUSAGE ... lock file is not in sync`. Nghĩa là **mọi** workflow và mọi image Docker đều chết ở bước
   cài. Sinh lại bằng `npm install --package-lock-only` trong container Linux (chỉ thêm entry thiếu,
   không đổi version). Lần sau chạm dependency nên làm y vậy.
2. job `e2e` của `frontend-ci` đặt `MONGODB_URI` và `JWT_SECRET` — **tên biến không tồn tại** trong
   `env.ts` (phải là `MONGO_URI`, `JWT_ACCESS_SECRET`), nên BE nối vào nhầm database;
3. job đó seed tài khoản bằng `POST /auth/register`, tạo ra tài khoản `emailVerified: false` mà kịch bản
   e2e **không đăng nhập được**. Giờ dùng `npm run seed:e2e-user`.

Mongo trong job `e2e` là **standalone** — `services:` của GitHub Actions không đổi được `command` của
container nên không bật được replica set. Đường có transaction được kiểm ở job `compose-health` của
workflow `docker`.
