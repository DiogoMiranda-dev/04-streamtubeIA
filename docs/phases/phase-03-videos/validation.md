---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-09T15:40:00-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-09T15:23:40-03:00"
issues: []
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._

### UI Coverage Gaps

_None — the frontend is deferred (see context.md → Non-UI / Deferred Capabilities)._

## Resolved Issues

These issues were found while checking the decisions and context against the existing Phase 01–02 code and rules, and were resolved (in the decisions doc, `context.md` or the plan) before the `clean` verdict. The pipeline skills were executed manually by the author (same stages and artifacts, no skill invocation).

| # | Category | Issue  | Resolution |
|---|----------|-----------------|------------|
| 1 | Missing Decisions | Capability "Download do vídeo pelo usuário" had no decision: it was unclear whether download reuses the streaming path. | TD-04 now states download reuses the API proxy with `Content-Disposition: attachment` (Range supported, so downloads can resume). |
| 2 | Inherited Constraint Conflicts | phase-02/TD-08 registers `ThrottlerGuard` globally (10 req/min/IP) via `APP_GUARD`; it would throttle video streaming (many `Range` requests) and part signing (up to 160 parts). | Plan SI-03.7 requires `@SkipThrottle()` on `/stream`, `/download`, `/thumbnail` and `/uploads/parts`. Inherited convention recorded in context.md. |
| 3 | Dependency Gaps | The status lifecycle did not say what happens when the job cannot be enqueued after the multipart upload was already assembled. | TD-05: video becomes `failed` (`failure_reason`) and is recoverable by `POST /videos/:id/reprocess`. |
| 4 | Inconsistencies | The declared `file_size_bytes` is client-provided; TD-02 only validated it up front. | TD-02/TD-05: the real size is re-checked with `HeadObject` on completion; oversize ⇒ `draft → failed` + `VIDEO_TOO_LARGE`. |
| 5 | Dependency Gaps | Worker process loads neither `AuthModule` nor `UsersModule`, but `Video → Channel → User` relations need entity metadata. | Plan SI-03.9: `WorkerModule` registers `User` and `Channel` explicitly; a shared `DatabaseModule` removes the duplicated TypeORM config. |
| 6 | Dependency Gaps | Adding the inverse side `Channel.videos` (required by `nestjs-entities.md`) breaks every test that builds a DataSource from a hard-coded entity list. | Plan SI-03.2 lists the existing specs whose `ALL_ENTITIES` must include `Video`, and `cleanAllTables` must delete `videos` first (FK order). |
| 7 | Ambiguities | BullMQ job id reuse: a retained failed job would block `reprocess` with the same `jobId`. | Plan SI-03.5: deterministic `jobId = process-video-<videoId>` with `removeOnComplete`/`removeOnFail: true`. |
| 8 | Missing Decisions | Context7 MCP (mandatory by CLAUDE.md for library docs) was not available in the authoring session. | `library-refs.md` records the real source used for each library (installed package typings + official documentation) so nothing is attributed to Context7 that was not fetched from it. |
