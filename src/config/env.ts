/**
 * env.ts
 * ─────────────────────────────────────────────────────────────────
 * Đọc + VALIDATE biến môi trường một lần, fail-fast lúc khởi động.
 *
 * Vì sao validate: bản trước là một object hand-rolled với default hardcode,
 * nghĩa là thiếu secret cũng chạy — JWT_ACCESS_SECRET âm thầm thành
 * "access-secret". Một service ký token bằng secret ai cũng đoán được thì
 * không phải là service có auth.
 *
 * Nguyên tắc:
 *   - Mọi field giữ ĐÚNG kiểu như trước (chủ yếu string) để không phải sửa
 *     28 chỗ đang đọc `env.*`.
 *   - Ở production, những secret có default không an toàn trở thành BẮT BUỘC.
 *   - Ở development, default vẫn còn để `npm run dev` chạy được ngay.
 */

import dotenv from "dotenv"
import { fileURLToPath } from "url"
import path from "path"
import { z } from "zod"
import { isValidSecretBoxKey } from "../shared/crypto/secret-box.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
dotenv.config({ path: path.resolve(__dirname, "../../.env") })

const isProd = process.env.NODE_ENV === "production"

/** Secret không được dùng giá trị placeholder ở production. */
const INSECURE_DEFAULTS = new Set([
  "access-secret",
  "refresh-secret",
  "your_access_secret_here",
  "your_refresh_secret_here"
])

const secret = (devDefault: string) =>
  z
    .string()
    .default(devDefault)
    .refine((v) => !isProd || (v.length >= 32 && !INSECURE_DEFAULTS.has(v)), {
      message: "ở production phải được set tường minh và dài ≥ 32 ký tự"
    })

const envSchema = z.object({
  PORT: z.string().default("5000"),
  NODE_ENV: z.string().default("development"),

  MONGO_URI: z
    .string()
    .default("mongodb://localhost:27017/flintflow")
    .refine((v) => !isProd || !v.includes("localhost"), {
      message: "ở production không được trỏ localhost"
    }),

  CLIENT_URL: z.string().default("http://localhost:3000"),
  APP_URL: z.string().default("http://localhost:3000"),

  JWT_ACCESS_SECRET: secret("access-secret"),
  JWT_REFRESH_SECRET: secret("refresh-secret"),
  ACCESS_TOKEN_EXPIRES: z.string().default("15m"),
  REFRESH_TOKEN_EXPIRES: z.string().default("3d"),
  // Cookie auth (FLF-137, `shared/auth/auth-cookie.ts`). FE và BE khác site ⇒ `none`;
  // cùng site (BE ở subdomain) ⇒ giữ `lax` và đặt COOKIE_DOMAIN=.flintflow.io.vn
  COOKIE_SAME_SITE: z.enum(["lax", "strict", "none"]).default("lax"),
  COOKIE_DOMAIN: z.string().default(""),
  /**
   * FLF-475: khoảng ân hạn (ms) sau khi một refresh token bị XOAY mà vẫn còn bị gửi lại (phản hồi bị mất
   * giữa đường, F5 liên tục, request song song) — `session.service.ts` xoay tiếp trong CÙNG họ phiên thay
   * vì coi là đánh cắp. Vượt khoảng này mới tính là reuse thật (thu hồi cả họ phiên).
   */
  REFRESH_REUSE_GRACE_MS: z.coerce.number().int().nonnegative().default(30000),

  SMTP_HOST: z.string().default("smtp.gmail.com"),
  SMTP_PORT: z.string().default("465"),
  SMTP_USER: z.string().default(""),
  SMTP_PASS: z.string().default(""),
  EMAIL_FROM: z.string().default("FlintFlow <no-reply@flintflow.io.vn>"),

  GOOGLE_CLIENT_ID: z.string().default(""),
  // Kết nối Google Drive/Docs (luồng auth-code, khác luồng đăng nhập). Một trong hai rỗng ⇒ tắt tính năng,
  // mọi endpoint `/integrations/google` trả 503 GOOGLE_INTEGRATION_DISABLED (`modules/google/google-auth.service.ts`).
  GOOGLE_CLIENT_SECRET: z.string().default(""),
  /** Khoá AES-256-GCM mã hoá refresh token Google: 32 byte base64 (`openssl rand -base64 32`). Đổi khoá ⇒ mọi người nối lại. */
  GOOGLE_TOKEN_ENC_KEY: z
    .string()
    .default("")
    .refine((v) => v === "" || isValidSecretBoxKey(v), { message: "phải là 32 byte mã hoá base64 (openssl rand -base64 32)" }),

  // Trợ lý Google Docs (chat sửa thẳng file Google Docs) + endpoint MCP `/mcp/google-docs`. Mặc định tắt: chỗ sửa trên
  // Google Docs không quay về FlintFlow (business-flow §4) nên tài liệu trong app lệch với file trên Drive. Tắt ⇒ 503
  // GOOGLE_DOCS_AGENT_DISABLED (`modules/google/docs-agent/docs-agent.guard.ts`); nhập / xuất Google Docs không bị ảnh hưởng.
  GOOGLE_DOCS_AGENT_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  CLOUDINARY_CLOUD_NAME: z.string().default(""),
  CLOUDINARY_API_KEY: z.string().default(""),
  CLOUDINARY_API_SECRET: z.string().default(""),

  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),

  ANTHROPIC_API_KEY: z.string().default(""),
  GEMINI_API_KEY: z.string().default(""),
  // TypeSafe AI (model Jev) — trả quyết định có kiểu + xác suất. Tên trùng biến SDK đọc mặc định.
  TYPESAFE_API_KEY: z.string().default(""),

  // Không có default: một URL endpoint cá nhân nằm trong code nghĩa là quên cấu hình cũng không báo
  // lỗi, chỉ lặng lẽ gọi sang máy của người khác (T24). Thiếu ⇒ `AI_PROVIDER_NOT_CONFIGURED` ngay ở
  // lượt gọi đầu (`shared/ai/providers/modal.config.ts`).
  MODAL_BASE_URL: z.string().default(""),
  MODAL_PROXY_TOKEN_ID: z.string().default(""),
  MODAL_PROXY_TOKEN_SECRET: z.string().default(""),
  MODAL_API_KEY: z.string().default(""),

  // Ghi đè provider cho MỌI lượt gọi, bỏ qua frontmatter của skill. Chỉ dùng cho CI / smoke test —
  // để trống ở mọi môi trường thật. `mock` không gọi mạng và trả output hợp schema theo ActionType.
  AI_PROVIDER_OVERRIDE: z.string().default(""),

  // ─── Embedding cho C-3 tìm vị trí CR theo nghĩa (`shared/ai/embedding/`) ───────────
  // `off` (mặc định) ⇒ C-3 tìm theo từ khoá như cũ, không gọi mạng. `gemini` cần GEMINI_API_KEY + Atlas Vector Search
  // (index `spine_embeddings_vector`, tạo bằng `npm run migrate:spine-embeddings`). `mock` = vector băm tất định (test).
  // AI_PROVIDER_OVERRIDE=mock ép `mock` trừ khi đang `off`.
  EMBEDDING_PROVIDER: z.enum(["off", "gemini", "mock"]).default("off"),
  EMBEDDING_MODEL: z.string().default("gemini-embedding-001"),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().positive().default(768),
  EMBEDDING_API_BASE_URL: z.string().default("https://generativelanguage.googleapis.com/v1beta"),
  EMBEDDING_TIMEOUT_MS: z.coerce.number().int().positive().default(20000),
  /** Số ứng viên vector tối đa C-3 lấy thêm, và điểm tối thiểu (`vectorSearchScore` cosine của Atlas, 0..1). */
  CR_VECTOR_TOP_K: z.coerce.number().int().min(1).max(200).default(20),
  /** FLF-487: luồng SSE `GET /projects/:id/events` — nhịp ping giữ kết nối qua proxy, và thời gian sống tối đa (hết ⇒ FE nối lại với token mới). */
  PROJECT_EVENTS_PING_MS: z.coerce.number().int().min(1000).default(25000),
  PROJECT_EVENTS_MAX_MS: z.coerce.number().int().min(10000).default(600000),
  CR_VECTOR_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.82),

  // ─── Knowledge RAG (FLF-267, `modules/knowledge/`, docs/ops.md "Knowledge RAG") ───────────
  // Tắt ⇒ chat gửi `knowledge: true` nhận 409 KNOWLEDGE_DISABLED. Cần embedding (EMBEDDING_PROVIDER) + đã ingest corpus;
  // thiếu embedding thì chỉ tìm theo từ khoá ($text).
  KNOWLEDGE_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  /** Số chunk đưa vào prompt trả lời. */
  KNOWLEDGE_TOP_K: z.coerce.number().int().min(1).max(20).default(5),
  // FLF-333: hỏi tri thức không tốn credit ⇒ chặn lạm dụng bằng số câu mỗi user mỗi ngày (đếm AiActionLog), vượt ⇒ 429
  KNOWLEDGE_DAILY_LIMIT: z.coerce.number().int().min(1).default(60),
  /** Ngưỡng cosine của chunk gần nhất; thấp hơn ⇒ "không đủ căn cứ", không gọi model. Hiệu chỉnh bằng `npm run eval:knowledge`. */
  KNOWLEDGE_MIN_SCORE: z.coerce.number().min(-1).max(1).default(0.66),
  /** Trọng số danh sách từ khoá trong RRF (1 = RRF chuẩn, 0 = chỉ xếp theo vector). Chọn bằng `eval:knowledge --retrieval-only`. */
  KNOWLEDGE_LEXICAL_WEIGHT: z.coerce.number().min(0).max(1).default(0),
  /** Thư mục corpus mặc định của `npm run ingest:knowledge` (tương đối thư mục chạy). */
  KNOWLEDGE_CORPUS_DIR: z.string().default("assets/skills"),
  /** `atlas` = `$vectorSearch` (Mongo không hỗ trợ ⇒ tự lùi về `memory`); `memory` = cosine vét cạn trong process. */
  KNOWLEDGE_VECTOR_BACKEND: z.enum(["atlas", "memory"]).default("atlas"),

  // ─── Tài liệu upload trong prompt (FLF-393, `shared/ai/document-context.service.ts`) ───────────
  // Trần token CỨNG của phần tài liệu mỗi lượt gọi (ước lượng ký tự / 3). Tổng tài liệu ≤ trần ⇒ gửi nguyên văn như trước;
  // vượt ⇒ chỉ gửi các đoạn liên quan (cây section + BM25). Không còn lấy context window của model làm ngân sách.
  /** Lượt chat tự do. */
  DOC_CONTEXT_CHAT_TOKENS: z.coerce.number().int().min(1000).default(12000),
  /** Lượt hỏi / soạn của step pipeline (Elicit, Draft, Revision, Regenerate, phỏng vấn đầu giai đoạn). */
  DOC_CONTEXT_DRAFT_TOKENS: z.coerce.number().int().min(1000).default(16000),
  /** Số đoạn BM25 tối đa mỗi lượt chat (không tính đoạn ghim). */
  DOC_CONTEXT_TOP_K: z.coerce.number().int().min(1).max(50).default(10),
  /** Như trên cho lượt của step: step cần đủ ngữ cảnh để không hỏi lại điều tài liệu đã nói ⇒ lấy nhiều hơn, vẫn dưới trần token. */
  DOC_CONTEXT_DRAFT_TOP_K: z.coerce.number().int().min(1).max(100).default(30),
  /**
   * FLF-405: trần token phần chữ của **một** tài liệu tham khảo mỗi lần tải (business-flow §3.6, theo sức đọc của model
   * tóm tắt — `summarize_document` đọc cả file trong một lượt). Vượt ⇒ `413 DOCUMENT_TOO_LONG`, chưa lưu / chưa tốn credit.
   * Trần tổng mỗi dự án theo gói: `plan.config` `maxReferenceTokens`.
   */
  REFERENCE_MAX_TOKENS_PER_UPLOAD: z.coerce.number().int().min(1000).default(100000),

  // FLF-466 P08: dải số màn ước tính sau Approve Brief = hệ số × số đầu vào có ở S-1 (goals, other_requirements, mục tính năng).
  RUN_ESTIMATE_SCREENS_PER_INPUT_MIN: z.coerce.number().positive().default(1.5),
  RUN_ESTIMATE_SCREENS_PER_INPUT_MAX: z.coerce.number().positive().default(2.5),

  // FLF-449 việc 5, 6: kiểm AI là một phần luồng (business-flow 71, 131-138) ⇒ BẬT mặc định; cờ chỉ để tắt khẩn.
  // Tắt ⇒ bước trả `skipped`, ước tính credit tính 0.
  /** S-9.2 Soát chất lượng bằng AI. */
  QUALITY_LENS_ENABLED: z
    .string()
    .default("true")
    .transform((v) => !(v === "false" || v === "0")),
  /** Số lượt gọi model chạy cùng lúc trong một lượt S-9.2 / S-8.4 (các lô và hai lần gọi mỗi lô). 429 nhiều ⇒ hạ xuống. */
  AI_REVIEW_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
  /** S-8.4 Rà nhất quán bằng AI (trùng nghĩa, thuật ngữ lệch, thiếu chỗ liệt kê). */
  CONSISTENCY_LLM_ENABLED: z
    .string()
    .default("true")
    .transform((v) => !(v === "false" || v === "0")),

  // ─── PlantUML (render diagram phía server, Phases §7.1) ───────────
  // Self-host: `docker compose up -d plantuml`. Ở production PlantUML là một
  // service RIÊNG, không phải sidecar trong image này.
  PLANTUML_BASE_URL: z.string().default("http://localhost:8080"),
  PLANTUML_TIMEOUT_MS: z.coerce.number().int().positive().default(15000),
  // Chờ (ms) trước mỗi lần thử lại khi không kết nối được PlantUML, phân cách bằng dấu phẩy; rỗng ⇒ không thử lại
  // (test tích hợp: PlantUML cố ý ở cổng đóng, mỗi lần thử lại làm một lượt vẽ chậm thêm vài giây)
  PLANTUML_RETRY_DELAYS_MS: z
    .string()
    .default("500,1500")
    .transform((value) => value.split(",").map((part) => part.trim()).filter(Boolean).map(Number))
    .pipe(z.array(z.number().int().nonnegative()).max(5)),

  // ─── Gotenberg (xuất PDF từ .docx, FLF-316) ───────────────────────
  // Self-host: `docker compose up -d gotenberg`. Ở production là Web App riêng `flintflow-gotenberg`
  // (docs/ops.md §5). Không chạy ⇒ xuất PDF trả 503 PDF_EXPORT_UNAVAILABLE, xuất Word không ảnh hưởng.
  GOTENBERG_URL: z.string().default("http://localhost:3001"),
  GOTENBERG_TIMEOUT_MS: z.coerce.number().int().positive().default(60000),

  // ─── Billing: payment_service dùng chung (VietQR/SePay) ───────────
  // Để trống ⇒ checkout trả 503 PAYMENT_SERVICE_NOT_CONFIGURED.
  PAYMENT_SERVICE_URL: z.string().default(""),
  PAYMENT_CLIENT_ID: z.string().default(""),
  PAYMENT_API_KEY: z.string().default(""),
  PAYMENT_SERVICE_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
  // Domain public của BE này: payment service POST về
  // <APP_PUBLIC_URL>/api/v1/billing/payment-callback. Production không được là localhost.
  APP_PUBLIC_URL: z
    .string()
    .default("http://localhost:5000")
    .refine((v) => !isProd || !v.includes("localhost"), {
      message: "ở production phải là domain public, không được trỏ localhost"
    }),
  // ─── Job nền (`shared/queue/`, docs/background-jobs.md) ───────────
  // `inline` (mặc định) ⇒ job chạy trong chính tiến trình API như trước, không cần Redis (dev, test, CI).
  // `bullmq` ⇒ job đi qua Redis; tiến trình `npm run worker` (hoặc WORKERS_IN_PROCESS=true) xử lý.
  JOB_DRIVER: z.enum(["inline", "bullmq"]).default("inline"),
  REDIS_URL: z.string().default(""),
  /**
   * Tiền tố key Redis. Hai môi trường dùng CHUNG một Redis (máy dev + production cùng Redis Cloud) phải khác tiền tố —
   * nếu không worker trên máy dev nhận job của production rồi chạy với Mongo của máy dev.
   */
  QUEUE_PREFIX: z.string().regex(/^[\w-]+$/).default("flintflow"),
  /** Chạy worker ngay trong tiến trình API (dev một terminal). Production: để `false` và chạy service `worker` riêng. */
  WORKERS_IN_PROCESS: z
    .string()
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  /**
   * FLF-360: chờ trước mỗi lượt đọc lại (ms, cách nhau dấu phẩy) khi AI quá tải trong lúc import — số phần tử = số lượt đọc
   * lại tối đa của một lô chữ / của các ảnh chưa đọc được. Test đặt `0,0,0`.
   */
  IMPORT_AI_RETRY_BACKOFF_MS: z
    .string()
    .default("5000,15000,30000")
    .transform((v) => v.split(",").map((x) => x.trim()).filter(Boolean).map(Number))
    .refine((v) => v.every((n) => Number.isFinite(n) && n >= 0), { message: "danh sách số ms ≥ 0, cách nhau dấu phẩy" }),
  /**
   * FLF-360: job nền đọc lại ảnh sơ đồ sau khi đã có bản 0.1 — chờ trước từng lượt (ms, cách nhau dấu phẩy); hết danh sách
   * thì dừng, giữ cờ vàng. Rỗng ⇒ tắt job (test).
   */
  IMPORT_REREAD_JOB_DELAYS_MS: z
    .string()
    .default("120000,600000,1800000,3600000,10800000")
    .transform((v) => v.split(",").map((x) => x.trim()).filter(Boolean).map(Number))
    .refine((v) => v.every((n) => Number.isFinite(n) && n >= 0), { message: "danh sách số ms ≥ 0, cách nhau dấu phẩy" }),
  /**
   * FLF-392: số section I-4 gọi AI cùng lúc trong một import (1 = mỗi lúc một section; known_keys vẫn là bản chụp chung lúc
   * bắt đầu, không phải bản tuần tự trước FLF-392). Đồng thời thật: driver `inline` = số import đang
   * trích × giá trị này; driver `bullmq` = `JOB_IMPORT_CONCURRENCY` × giá trị này.
   */
  IMPORT_EXTRACT_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(4),
  /** Số lô kiểm tra AI (1.11) gọi cùng lúc trong một lượt kiểm tra sau baseline 0.1 (1 = nối tiếp từng lô). */
  IMPORT_CHECK_CONCURRENCY: z.coerce.number().int().min(1).max(8).default(3),
  /** Số job import (I-4 / finalize, mỗi job vài phút gọi AI) một worker chạy song song. */
  JOB_IMPORT_CONCURRENCY: z.coerce.number().int().min(1).max(20).default(2),
  /**
   * FLF-391: job finalize / kiểm tra quá bao lâu (ms) không tiến thêm (bước finalize, lượt AI kiểm tra, diagram vẽ xong) ⇒
   * coi là treo: lỗi tạm thời (retry, rồi `paused`). Tính theo lúc đứng im, không theo tổng — SRS lớn vẽ hàng trăm diagram
   * chạy vài chục phút vẫn xong.
   */
  FINALIZE_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(15 * 60 * 1000),
  /** FLF-391: chu kỳ job finalize ghi nhịp tim lên import (ms). */
  FINALIZE_HEARTBEAT_MS: z.coerce.number().int().positive().default(30_000),
  /** FLF-391: job đang chạy mà nhịp tim cũ hơn mức này (ms) ⇒ coi là mất: `GET /import` gắn `paused`, resume chạy lại được. */
  FINALIZE_STALE_MS: z.coerce.number().int().positive().default(5 * 60 * 1000),

  // Reservation credit quá TTL sẽ bị cron dọn (expireStaleReservations).
  CREDIT_RESERVE_TTL_MS: z.coerce.number().int().positive().default(10 * 60 * 1000),
  /** Hạn của mã mời vào tổ chức (UC-08). */
  INVITE_TTL_DAYS: z.coerce.number().int().positive().default(7),
  /** Độ dài mã mời. Mã để người dùng GÕ TAY nên giữ ngắn; bảng chữ 31 ký tự ⇒ 10 ký tự ≈ 49 bit. */
  INVITE_CODE_LENGTH: z.coerce.number().int().min(8).max(24).default(10),

  /**
   * Số ngày giữ prompt/response của lượt gọi model (`aiactionpayloads`). Prompt mang nguyên văn điều người
   * dùng nhập nên có hạn; `0` = không lưu gì. Số liệu token/chi phí trong `aiactionlogs` không bị hạn này.
   */
  AI_PAYLOAD_RETENTION_DAYS: z.coerce.number().int().min(0).max(365).default(30),
  /** Trần ký tự cho mỗi bên prompt/response trước khi cắt giữa; độ dài thật vẫn được ghi lại. */
  AI_PAYLOAD_MAX_CHARS: z.coerce.number().int().positive().default(40000)
}).refine((v) => v.JOB_DRIVER !== "bullmq" || v.REDIS_URL !== "", {
  message: "JOB_DRIVER=bullmq cần REDIS_URL (vd. redis://localhost:6379)",
  path: ["REDIS_URL"]
})

const parsed = envSchema.safeParse(process.env)

if (!parsed.success) {
  const issues = parsed.error.issues
    .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
    .join("\n")
  console.error(`\n❌ Cấu hình môi trường không hợp lệ (NODE_ENV=${process.env.NODE_ENV}):\n${issues}\n`)
  process.exit(1)
}

export const env = parsed.data
