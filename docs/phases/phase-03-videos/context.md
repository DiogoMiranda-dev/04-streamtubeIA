---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-12-09T15:03:57-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-09T15:23:40-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-12-09T15:04:15-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-12-09T15:04:15-03:00"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-12-09T15:04:15-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Edição de título/descrição/categoria/thumbnail customizada, visibilidade público/unlisted e fluxo de publicação (Fase 04); player e página de visualização, contagem de views (Fase 05); likes/comentários/inscrições (Fase 06); qualquer interface de vídeo no `next-frontend/`.

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/` (API, worker e infraestrutura Docker)

**Deferred subprojects:** `next-frontend/` — a interface de vídeo não faz parte do escopo desta fase (enunciado do desafio e Fases 04–05 do plano).

**Sequencing notes:** Depends on Fase 01 (config base) and Fase 02 (auth, usuários e canais — todo vídeo pertence a um canal).

**Neighbors (for boundary detection only):** Fase 02 (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Message Queue Technology | decided | A (BullMQ on Redis) | @nestjs/bullmq, bullmq |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Backend | Upload Strategy for Files up to 10GB | decided | C (S3 Multipart Upload + presigned part URLs) | @aws-sdk/client-s3, @aws-sdk/s3-request-presigner |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Backend | Video Worker Topology and Media Extraction | decided | A (separate container, same codebase, FFmpeg via execFile + presigned GET) | — |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Backend | Unique Video URL and Streaming/Download Delivery | decided | A + D (base64url `public_id`; API-proxied range streaming) | — |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Backend | Video Status Lifecycle and Failure Handling | decided | A (draft/processing/ready/failed, 3 attempts, reprocess) | — |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-02 (bucket/key layout, S3 adapter) |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-03 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-02, phase-03-videos/TD-05 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-01, phase-03-videos/TD-03, phase-03-videos/TD-05 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-03 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-04 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-04 |
| Download do vídeo pelo usuário | phase-03-videos/TD-04 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** Option A (BullMQ + Redis) — first-class NestJS support, retries with exponential back-off out of the box, tiny Docker footprint. At-least-once delivery handled by an idempotent worker.

**Libraries:** `@nestjs/bullmq`, `bullmq`; image `redis:7-alpine`

### phase-03-videos/TD-02

**Recommendation:** Option C (S3 multipart upload with presigned part URLs) — API only issues small JSON control requests; file goes client → storage in parallel, retryable parts. Contract: `POST /videos/uploads` → `POST /videos/:id/uploads/parts` → `POST /videos/:id/uploads/complete` (+ `DELETE /videos/:id/uploads`). Part size 64MiB (160 parts for 10GiB). Keys: `videos/<video_id>/original`, `videos/<video_id>/thumbnail.jpg`. Two endpoints: `S3_ENDPOINT` (internal, Compose service name) vs `S3_PUBLIC_ENDPOINT` (signing).

**Libraries:** `@aws-sdk/client-s3`, `@aws-sdk/s3-request-presigner`; image `minio/minio`

### phase-03-videos/TD-03

**Recommendation:** Option A — `NestFactory.createApplicationContext` entry point in the same codebase/image (with `ffmpeg`), own Compose service. `ffprobe` JSON for duration/metadata; one JPEG frame at 10% of the duration (min 1s) as thumbnail; read through a presigned GET URL (no 10GB download); `execFile` with argument array.

**Libraries:** — (system package `ffmpeg`)

### phase-03-videos/TD-04

**Recommendation:** Option A (11-char base64url `public_id`, unique index + retry) with Option D (API proxies `Range` to storage → 206; download = same proxy with `attachment`). Delivery endpoints are `@Public()` and serve only `ready` videos; visibility rules arrive in Phase 04.

**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** Option A — states `draft → processing → ready | failed` (+ `failed → processing`, + `draft → failed` on oversize rejection), BullMQ `attempts: 3` with exponential back-off, `failure_reason`, owner-triggered `POST /videos/:id/reprocess`, enqueue failure ⇒ `failed`.

**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01

**Recommendation:** Option A (@nestjs/config) — `registerAs()` factory pattern solves the TypeORM CLI sharing problem.

**Libraries:** `@nestjs/config@^4.x`

### phase-01-configuracao-base/TD-02

**Recommendation:** Option A (Joi) — first-class integration with `@nestjs/config` via `validationSchema`.

**Libraries:** `joi`

### phase-02-auth/TD-07

**Recommendation:** Option A (Custom Domain Exception Filter) — `{ statusCode, error, message }` with machine-readable domain codes.

**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** Option A (@nestjs/throttler) — registered as a global `APP_GUARD` (10 req/min per IP) in `AuthModule`; `@SkipThrottle()` for exemptions.

**Libraries:** `@nestjs/throttler@^6.x`

## Inherited Conventions

- Backend config uses `@nestjs/config` with namespaced `registerAs(name, () => ({...}))` factories — one file per domain in `src/config/`; env validated by Joi in `src/config/env.validation.ts`. _(from phase 01)_
- Config is injected via `@Inject(xxxConfig.KEY)` / `ConfigType<typeof xxxConfig>`. _(from phase 01)_
- All HTTP errors use `{ statusCode, error, message }` produced by `DomainExceptionFilter` from `DomainException` subclasses; services throw domain exceptions, never HTTP exceptions. _(from phase 02)_
- The global `JwtAuthGuard` protects every route; public routes opt out with `@Public()`; the current user is read with `@CurrentUser()` (`JwtPayload { sub, email }`). _(from phase 02)_
- Global `ThrottlerGuard` (10 req/min per IP) applies to every route unless `@SkipThrottle()`. _(from phase 02)_
- Each user owns exactly one channel (`channels.user_id` unique); `ChannelsService` owns channel logic. _(from phase 02)_
- Entities use explicit table names, UUID PKs and `created_at`/`updated_at`; schema changes only via TypeORM migrations; both sides of a relation are declared. _(from `.claude/rules/nestjs-entities.md`)_
- Test suffixes: `*.spec.ts` (unit, no I/O), `*.integration-spec.ts` (real DB/services), `*.e2e-spec.ts` (HTTP via supertest, in `test/`); suites share one DB and run with `--runInBand`. _(from `nestjs-project/CLAUDE.md`)_
- Everything runs in Docker and uses Compose service names as hosts (`db`, `minio`, `redis`). _(from `CLAUDE.md`)_
- Non-TypeScript runtime assets must be declared in `nest-cli.json`. _(from `nestjs-project/CLAUDE.md`)_

## Inherited Deferred Capabilities

_No inherited deferred capabilities._

## Non-UI / Deferred Capabilities

| Capability | Status | Rationale | TD refs |
|------------|--------|-----------|---------|
| Interface de upload/player/painel de vídeos | deferred | Escopo do desafio é backend; telas de vídeo pertencem às Fases 04–05. | — |
| Expiração de multiparts abandonados (lifecycle do bucket) | deferred | Regra de infraestrutura do storage em produção; registrada como follow-up em TD-02. | phase-03-videos/TD-02 |

## Testing Requirements

Refer to the `testing-guide-nestjs-project` Skill. Phase 03 adds: entity + migration (integration), storage adapter (integration against real MinIO), `VideosService` (unit with mocked collaborators + integration with real DB/MinIO/Redis), media probe and processing service (integration with real FFmpeg/MinIO), controller (e2e via supertest), and a full upload→queue→worker→ready e2e that exercises the real `video-worker` container. Specific layer coverage by SI is recorded in `progress.md`.
