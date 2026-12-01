/**
 * Giữ index embedding (`spine_embeddings`) khớp Spine hiện tại của project: chỉ embed phần tử đổi `text_hash`, xoá dòng
 * của phần tử đã bị xoá, nâng `spine_version` cho dòng không đổi. Gọi sau finalize import (baseline v0) và sau khi C-7
 * ghi CR (`scheduleEmbeddingSync`), và ngay trước lượt rút yêu cầu từ tài liệu (`syncEmbeddingsForLookup`, cả trước
 * baseline); backfill bằng `src/scripts/migrate-spine-embeddings.ts`.
 *
 * **Không bao giờ chặn hay làm hỏng luồng chính** — chạy nền (fire-and-forget), không await trong request:
 *   - embed vài trăm phần tử mất vài giây gọi mạng; finalize / duyệt CR đã dài, không cộng thêm độ trễ đó;
 *   - lỗi chỉ ghi log: index là dữ liệu suy diễn, lần đồng bộ sau (hoặc script) dựng lại; C-3 thiếu vector thì
 *     tự rơi về từ khoá;
 *   - mỗi project tối đa **một** lượt đang chạy (queue `embedding`, `shared/queue/`): gọi thêm lúc đang chạy ⇒ chạy lại
 *     một lần sau khi xong (gộp lượt), tránh hai lượt upsert cùng phần tử đè nhau; lỗi mạng ⇒ retry có backoff.
 * Embedding tắt / thiếu key ⇒ bỏ qua ngay, không đụng DB; Mongo không có `$vectorSearch` ⇒ bỏ qua (không có index để
 * dùng thì embed chỉ tốn tiền).
 */

import mongoose from "mongoose"
import { defineJob, enqueueJob, waitForJob } from "../../../shared/queue/job-runner.js"
import { embeddingAvailable, embeddingModelId, embedTexts } from "../../../shared/ai/embedding/embedding.provider.js"
import * as spineRepository from "../../spine/spine.repository.js"
import { elementDocs, planSync } from "./element-text.js"
import { SpineEmbedding } from "./spine-embedding.model.js"
import { isVectorSearchSupported } from "./vector-search.js"

export interface EmbeddingSyncResult {
  embedded: number
  removed: number
  kept: number
}

/** Đồng bộ một project, chờ xong. `null` = bỏ qua (embedding không dùng được / không có Spine). Lỗi ném ra người gọi. */
export const syncProjectEmbeddings = async (projectId: string): Promise<EmbeddingSyncResult | null> => {
  if (!embeddingAvailable() || !(await isVectorSearchSupported())) return null
  const spine = await spineRepository.get(projectId)
  if (!spine) return null
  const pid = new mongoose.Types.ObjectId(projectId)
  const current = elementDocs(spine, embeddingModelId())
  const indexed = await SpineEmbedding.find({ projectId: pid, kind: "element" }).select("ref text_hash").lean()
  const plan = planSync(current, indexed)

  if (plan.embed.length) {
    const vectors = await embedTexts(
      plan.embed.map((d) => d.text),
      { taskType: "RETRIEVAL_DOCUMENT" }
    )
    await SpineEmbedding.bulkWrite(
      plan.embed.map((d, i) => ({
        updateOne: {
          filter: { projectId: pid, kind: "element", ref: d.ref },
          update: { $set: { entity: d.entity, section_id: d.section_id, spine_version: spine.spine_version, text: d.text, text_hash: d.text_hash, embedding: vectors[i]! } },
          upsert: true
        }
      }))
    )
  }
  if (plan.remove.length) await SpineEmbedding.deleteMany({ projectId: pid, kind: "element", ref: { $in: plan.remove } })
  if (plan.keep.length) await SpineEmbedding.updateMany({ projectId: pid, kind: "element", ref: { $in: plan.keep } }, { $set: { spine_version: spine.spine_version } })
  return { embedded: plan.embed.length, removed: plan.remove.length, kept: plan.keep.length }
}

const syncKey = (projectId: string) => `embed-${projectId}`

/**
 * Job đồng bộ (queue `embedding`, worker chạy một lượt một lần). Lỗi mạng ⇒ retry có backoff; hết lượt ⇒ chỉ ghi log
 * (index là dữ liệu suy diễn, lượt sau dựng lại).
 */
const embeddingSyncJob = defineJob<{ projectId: string }>({
  queue: "embedding",
  name: "sync",
  options: { attempts: 3, backoff: { type: "exponential", delay: 10_000 } },
  process: async ({ projectId }) => {
    const res = await syncProjectEmbeddings(projectId)
    if (res && (res.embedded || res.removed)) console.log(`[embedding] project ${projectId}: embed ${res.embedded}, xoá ${res.removed}, giữ ${res.kept}`)
  },
  onFinalFailure: async ({ projectId }, err) => {
    console.warn(`[embedding] đồng bộ index embedding lỗi (project ${projectId}) - index giữ bản cũ tới lượt sau: ${err instanceof Error ? err.message : String(err)}`)
  }
})

/** Lượt đồng bộ nền đang chạy của project (test / script chờ được); không có ⇒ resolve ngay. */
export const pendingEmbeddingSync = (projectId: string): Promise<void> => waitForJob(embeddingSyncJob, syncKey(projectId))

/**
 * Đồng bộ nền, không chờ, không ném. Embedding không dùng được ⇒ không làm gì. Gọi dồn khi đang chạy ⇒ gộp thành
 * một lượt chạy lại sau khi lượt hiện tại xong (`keepLastIfActive`); đang chờ chưa chạy ⇒ bỏ (lượt chờ đọc Spine mới nhất).
 */
export const scheduleEmbeddingSync = (projectId: string): void => {
  if (!embeddingAvailable()) return
  enqueueJob(embeddingSyncJob, { projectId }, { key: syncKey(projectId), keepLastIfActive: true }).catch((err: unknown) =>
    console.warn(`[embedding] không đưa được lượt đồng bộ vào hàng đợi (project ${projectId}): ${err instanceof Error ? err.message : String(err)}`)
  )
}

/** Thời gian tối đa chờ index khớp Spine trước một lượt tra theo nghĩa (lần đầu embed vài trăm phần tử mất vài giây). */
export const EMBEDDING_LOOKUP_WAIT_MS = 20_000

/**
 * Đưa index về khớp Spine hiện tại rồi mới tra theo nghĩa — dùng khi Spine có thể đã đổi mà chưa ai đồng bộ (trước baseline,
 * step và chat ghi Spine không gọi `scheduleEmbeddingSync`). Đi qua cùng queue `embedding` nên vẫn một lượt mỗi project;
 * chỉ embed phần tử đổi chữ nên lần sau gần như tức thì. Chờ tối đa `timeoutMs`; hết giờ / lỗi ⇒ trả về, người gọi tra trên
 * index đang có (có thể rỗng ⇒ chỉ nhắc tên + từ khoá). Không bao giờ ném.
 */
export const syncEmbeddingsForLookup = async (projectId: string, timeoutMs = EMBEDDING_LOOKUP_WAIT_MS): Promise<void> => {
  if (!embeddingAvailable()) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await enqueueJob(embeddingSyncJob, { projectId }, { key: syncKey(projectId), keepLastIfActive: true })
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs)
      timer.unref?.()
    })
    if ((await Promise.race([pendingEmbeddingSync(projectId), timedOut])) === "timeout") {
      console.warn(`[embedding] đồng bộ index chưa xong sau ${timeoutMs} ms (project ${projectId}) - tra trên index đang có`)
    }
  } catch (err) {
    console.warn(`[embedding] không đồng bộ được index trước khi tra (project ${projectId}): ${err instanceof Error ? err.message : String(err)}`)
  } finally {
    if (timer) clearTimeout(timer)
  }
}
