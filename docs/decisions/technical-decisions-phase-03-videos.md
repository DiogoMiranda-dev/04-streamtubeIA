---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-09
scope_description: "Backend for large-video upload and processing: object storage usage (S3/MinIO), background job queue, 10GB upload strategy, video worker (FFmpeg/ffprobe), unique video URL, HTTP streaming/download and the video status lifecycle."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that delivers the videos module (upload orchestration, status lifecycle, streaming/download), the storage adapter, the queue producer and the video worker (same codebase, separate container).
- `next-frontend/` — **No open decision.** The video UI is explicitly out of scope for this phase (challenge statement: "a entrega é a API, o worker, a infraestrutura e os artefatos do processo"). Player, upload screen and management panel arrive in Phases 04–05.

_Inherited constraints (not reopened):_ NestJS 11 + TypeORM + PostgreSQL 17 (phase-01); global JWT guard with `@Public()` opt-out, domain-exception filter `{ statusCode, error, message }`, `ValidationPipe` whitelist, throttling, one channel per user (phase-02); everything runs in Docker and uses Compose service names as hosts (`CLAUDE.md`); object storage is **S3-compatible, MinIO locally** (`docs/diagrams/software-arch.mermaid`, `CLAUDE.md`) — only *how* to use it is decided here.

---

## TD-01: Message Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `CLAUDE.md` and `docs/project-plan.md` leave the queue as "TBD". The API must publish a "process this video" job and a separate worker must consume it with retries, back-off and visibility into failures. Load is low-to-moderate (video uploads, not clickstream). The stack already owns PostgreSQL; the team is a single developer, so operational weight matters.

**Options:**

### Option A: BullMQ on Redis (`@nestjs/bullmq`)
- Redis-backed job queue with an official NestJS integration (`@nestjs/bullmq`). Built-in attempts, exponential back-off, job ids (idempotency), concurrency, delayed jobs, events, graceful shutdown.
- **Pros:** Official NestJS module and documented patterns; retries/back-off are one option away; very small Docker footprint (`redis:7-alpine`); jobs and their failure reasons are inspectable; same Redis can later serve caching/rate-limit storage.
- **Cons:** Adds Redis as a new stateful dependency; durability depends on Redis persistence config (AOF); at-least-once delivery means handlers must be idempotent.

### Option B: RabbitMQ (AMQP)
- Broker with exchanges, routing, acks, dead-letter exchanges. Needs `amqplib` or a Nest microservice transport.
- **Pros:** Strong delivery guarantees, DLX, fan-out/routing for future consumers (notifications, analytics), language-agnostic.
- **Cons:** Heavier container and concepts (exchanges/bindings/DLX) for a single job type; retry with back-off requires hand-built DLX + TTL topology; NestJS integration is lower-level than BullMQ.

### Option C: pg-boss (queue on PostgreSQL)
- Uses PostgreSQL `SKIP LOCKED` as a queue. No new infrastructure.
- **Pros:** Zero new services; transactional enqueue with business writes is possible; one backup story.
- **Cons:** No official Nest module; competes with the API for the same DB connections/IO during heavy processing; less tooling for observing jobs; ties background load to the primary database.

### Option D: Amazon SQS (ElasticMQ locally)
- Managed queue; needs an emulator locally.
- **Pros:** Fully managed in production; matches the S3 story.
- **Cons:** Needs an emulator in Docker and diverges from prod semantics (visibility timeout, DLQ config); no built-in back-off per job; cloud lock-in decided too early for a greenfield project.

**Recommendation:** **Option A (BullMQ + Redis)** — best fit/cost ratio: first-class NestJS support, retries with exponential back-off out of the box and a tiny Docker footprint. The at-least-once caveat is handled by making the worker idempotent (it only processes videos in `processing` and uses `jobId = video id`).

**Decision:** A (BullMQ on Redis)

**Libraries:** `@nestjs/bullmq`, `bullmq`; Docker image `redis:7-alpine`.

---

## TD-02: Upload Strategy for Files up to 10GB

**Scope:** Backend

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance; Pré-cadastro automático do vídeo como rascunho ao iniciar o upload

**Context:** A 10GB body must never pass through the NestJS process (memory, event-loop, timeouts, a single connection holding an API worker for minutes/hours). The draft video row must exist as soon as the upload starts. S3's single `PUT` object limit is 5GB and a single connection is fragile at that size.

**Options:**

### Option A: Proxy the file through the API (multer / stream to S3)
- Client `POST`s multipart/form-data to the API, which streams to S3.
- **Pros:** Simplest client; API can validate content while receiving.
- **Cons:** Violates the phase's core requirement — API holds the connection and bandwidth for the whole transfer; no resume; proxy/timeouts; scales badly. **Automatic reprove criterion in the challenge.**

### Option B: Presigned single-part `PUT`
- API returns one presigned URL; client uploads directly to the storage.
- **Pros:** API out of the data path; trivial.
- **Cons:** S3 caps one `PUT` at 5GB — cannot reach 10GB; no resume after a dropped connection.

### Option C: S3 Multipart Upload with presigned part URLs
- API calls `CreateMultipartUpload`, hands the client presigned `UploadPart` URLs (one per part), and calls `CompleteMultipartUpload` with the part list. Part size 64MiB → a 10GB file needs 160 parts (S3 limits: 5MiB–5GiB per part, ≤10,000 parts).
- **Pros:** API only issues small JSON control requests; file goes browser → storage directly; parts upload in parallel and can be retried individually (resume); works identically on MinIO and S3.
- **Cons:** More endpoints/state (initiate / sign parts / complete / abort); client must collect part ETags; abandoned multipart uploads need a lifecycle rule to expire.

### Option D: tus resumable upload protocol (tusd server)
- Standard resumable protocol with its own server.
- **Pros:** Great client ecosystem and resume semantics.
- **Cons:** Another service in the path (tusd) plus hooks to reach S3; protocol on top of S3 multipart anyway; larger infra than the phase needs.

**Recommendation:** **Option C** — meets the 10GB limit with the API out of the data path and gives per-part retry. Contract: `POST /videos/uploads` (creates the `draft` row **and** the multipart upload, returns `video_id`, `public_id`, `part_size`, `part_count`) → `POST /videos/:id/uploads/parts` (batch of presigned URLs) → `POST /videos/:id/uploads/complete` (`parts: [{part_number, etag}]`) → `DELETE /videos/:id/uploads` (abort). The declared `file_size_bytes` is validated against `VIDEO_MAX_SIZE_BYTES` (10GiB) up front, and `HeadObject` re-checks the real size on completion.

**Decision:** C (S3 Multipart Upload with presigned part URLs)

**Notes:**
- Presigned URLs are signed against `S3_PUBLIC_ENDPOINT` (the address the *client* reaches, e.g. `http://localhost:9000`), while server-side calls use `S3_ENDPOINT` (`http://minio:9000`, Compose service name). In tests both point at `minio`.
- Bucket/key layout: one bucket (`S3_BUCKET`, default `streamtube`); `videos/<video_id>/original` for the file and `videos/<video_id>/thumbnail.jpg` for the thumbnail. Keys are derived from the immutable video UUID — never from user input.
- Expiry of abandoned multipart uploads is an infrastructure lifecycle rule (storage side) and is **out of scope** for this phase; recorded as a follow-up.

**Libraries:** `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`; Docker image `bitnamilegacy/minio` (MinIO; the official `minio/minio` image is no longer pullable from Docker Hub and `quay.io/minio/minio` requires authentication — verified 2026-12-09).

---

## TD-03: Video Worker Topology and Media Extraction

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano; Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** Processing is CPU/IO heavy and must not compete with the HTTP API. It needs FFmpeg/ffprobe binaries. The architecture diagram already models a separate "Video Worker (FFmpeg)" container that consumes the queue and updates DB and storage.

**Options:**

### Option A: Separate container, same codebase (Nest standalone application context)
- A second entry point (`src/worker/main.ts`) boots `WorkerModule` via `NestFactory.createApplicationContext` — no HTTP server — and registers the BullMQ `@Processor`. Same image (with `ffmpeg` installed), different command, own Compose service.
- **Pros:** Process isolation and independent scaling; reuses entities, config, TypeORM and storage adapter; one language/toolchain and one test setup.
- **Cons:** The API image also contains FFmpeg unless split into targets; shared code means a shared release cycle.

### Option B: Run the processor inside the API process
- **Pros:** No extra service.
- **Cons:** FFmpeg competes with request handling; a crash/oom kills the API; contradicts the target architecture.

### Option C: Standalone worker in another stack (Go/Python)
- **Pros:** Lean image.
- **Cons:** Duplicates the data model and storage code; second toolchain; poor fit for a single-developer course project.

**Recommendation:** **Option A.** Media extraction: the worker never downloads the (up to 10GB) file. It asks the storage adapter for a short-lived presigned **GET** URL (internal endpoint) and gives it to `ffprobe`/`ffmpeg`, which read via HTTP range requests. `ffprobe -print_format json -show_format -show_streams` yields duration, size, container, codec, resolution and bitrate; the thumbnail is a single JPEG frame (`ffmpeg -ss <t> -frames:v 1`) taken at 10% of the duration (min 1s, 0s for sub-second clips), uploaded to `videos/<id>/thumbnail.jpg`. The FFmpeg binaries are invoked with `child_process.execFile` (no shell, argument array — no command injection).

**Decision:** A (separate worker container, same codebase, FFmpeg via `execFile`, reading through presigned URL)

**Libraries:** none new (system packages `ffmpeg` in the Docker image; `child_process` from Node).

---

## TD-04: Unique Video URL and Streaming/Download Delivery

**Scope:** Backend

**Capability:** URL única por vídeo, sem conflito com outros vídeos; Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Each video needs a public, URL-safe, non-enumerable identifier. Playback must start without downloading the whole file, so HTTP range requests (`206 Partial Content`) are mandatory. Phase 04 will add visibility (public/unlisted) and publication; Phase 05 builds the player.

**Options (identifier):**

### Option A: Random 11-char base64url id (`crypto.randomBytes`) + unique index
- 64 bits of entropy, YouTube-like (`/watch/Xk3n9QpA1bC`). Generated server-side; DB unique constraint is the arbiter; on the (astronomically rare) collision the insert is retried.
- **Pros:** No dependency; non-enumerable; short; uniqueness enforced by the DB, not by hope.
- **Cons:** Requires a retry loop on unique violation.

### Option B: UUID v4 as public id
- **Pros:** No retry logic.
- **Cons:** 36-char URLs; exposes the primary key.

### Option C: Slug from title
- **Pros:** SEO-friendly.
- **Cons:** Title does not exist at upload time (draft) and changes later; collisions common.

**Options (delivery):**

### Option D: API proxies range requests to storage (`GET /videos/:publicId/stream`)
- The API forwards the `Range` header to `GetObject` and pipes the body, answering `206` + `Content-Range`/`Accept-Ranges`.
- **Pros:** Storage stays private (no public bucket/presigned leakage); one stable URL per video; status/visibility checks live in one place; works with any `<video>` tag.
- **Cons:** Playback bandwidth flows through the API (a CDN or presigned redirect can replace it later without changing the public URL).

### Option E: Redirect (302) to a presigned GET URL
- **Pros:** Offloads bandwidth to storage.
- **Cons:** Presigned URL leaks the internal object key, expires mid-playback, and needs the storage endpoint publicly reachable.

**Recommendation:** **Option A + Option D.** Download reuses the same proxy with `Content-Disposition: attachment`. Both endpoints are public (`@Public()`, anonymous viewing is a product rule) but only serve videos in `ready` status; any other status returns `VIDEO_NOT_READY`/`VIDEO_NOT_FOUND`. Visibility rules (unlisted/draft-not-published) are Phase 04's responsibility and will tighten this check.

**Decision:** A + D (random base64url `public_id`; API-proxied range streaming and download)

**Libraries:** none new (`@aws-sdk/client-s3` from TD-02, `crypto` from Node).

---

## TD-05: Video Status Lifecycle and Failure Handling

**Scope:** Backend

**Capability:** Pré-cadastro automático do vídeo como rascunho; Processamento automático do vídeo após upload

**Context:** The challenge requires the lifecycle "rascunho → processando → pronto/erro" reflected in the database. Jobs are delivered at-least-once; FFmpeg can fail on corrupt files; the queue can be briefly unavailable.

**Options:**

### Option A: Four states + queue retries + explicit failure record
- States: `draft` (row pre-registered; upload in progress or aborted) → `processing` (upload completed, job enqueued) → `ready` | `failed`. BullMQ `attempts: 3`, exponential back-off (5s). Only after the **last** attempt the worker sets `failed` and stores `failure_reason`. `POST /videos/:id/reprocess` lets the owner re-enqueue a `failed` video.
- **Pros:** Maps 1:1 to the required lifecycle; transient errors self-heal; permanent errors are visible and recoverable.
- **Cons:** One extra endpoint and a guarded transition table.

### Option B: Extra `uploading` state
- **Pros:** Distinguishes "never finished uploading".
- **Cons:** Contradicts the required set of states; the multipart upload id already says whether an upload is in flight.

### Option C: No retry — fail on first error
- **Pros:** Simple.
- **Cons:** Transient network errors to storage become permanent failures.

**Recommendation:** **Option A.** Transitions are centralised in `VideosService` and are the only way to change `status` (`draft→processing`, `processing→ready`, `processing→failed`, `failed→processing`, plus `draft→failed` when the upload is rejected at completion because the real object exceeds the size limit). Each transition is an atomic conditional `UPDATE ... WHERE status = <from>`; an invalid transition raises `VIDEO_INVALID_STATE`. The worker is idempotent: a job for a video that is not `processing` is acknowledged and skipped. If publishing the job fails after the upload was assembled, the video is set to `failed` (`failure_reason` = could not enqueue) and the owner recovers it with `POST /videos/:id/reprocess` — no lost videos, no silent state.

**Decision:** A (4 states, 3 attempts with exponential back-off, `failed` + `failure_reason`, owner-triggered reprocess)

**Libraries:** —

---

## Decisions Summary

| ID | Decision | Recommendation | Choice |
|----|----------|---------------|--------|
| TD-01 | Message Queue Technology | BullMQ on Redis | A (BullMQ on Redis) |
| TD-02 | Upload Strategy for Files up to 10GB | S3 multipart with presigned part URLs | C (S3 Multipart + presigned parts) |
| TD-03 | Video Worker Topology and Media Extraction | Separate container, same codebase | A (standalone Nest context + FFmpeg via presigned GET) |
| TD-04 | Unique Video URL and Streaming/Download | Random id + API-proxied range streaming | A + D (base64url `public_id`; API range proxy) |
| TD-05 | Video Status Lifecycle and Failure Handling | 4 states + retries + reprocess | A (draft/processing/ready/failed) |
