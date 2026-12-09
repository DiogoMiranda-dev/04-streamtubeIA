---
libs:
  "@nestjs/bullmq":
    version: "^11.0.5"
    installed: "11.0.5"
    source: "installed package typings + package metadata (npm view); behavior verified by integration/e2e tests"
    fetched_at: "2026-12-09T19:00:00-03:00"
  bullmq:
    version: "^6.7.13"
    installed: "6.7.13"
    source: "installed package typings + package metadata (npm view); behavior verified by integration/e2e tests"
    fetched_at: "2026-12-09T19:00:00-03:00"
  ioredis:
    version: "^5.11.1"
    installed: "5.11.1"
    source: "BullMQ peerDependencies (npm view bullmq@6)"
    fetched_at: "2026-12-09T19:00:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.1187.0"
    installed: "3.1187.0"
    source: "installed package typings; behavior verified against a real MinIO in integration tests"
    fetched_at: "2026-12-09T19:00:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.1187.0"
    installed: "3.1187.0"
    source: "installed package typings; behavior verified against a real MinIO in integration tests"
    fetched_at: "2026-12-09T19:00:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-09T15:23:40-03:00"
---

# phase-03-videos — Library References

Distilled notes for the libraries decided in this phase.

> **Provenance note (honest disclosure).** `CLAUDE.md` mandates Context7 for library docs, but the Context7 MCP server was **not available** in the session that authored this phase, so **nothing here was fetched from Context7**. The `source` field of each lib states what was actually used: the typings/metadata of the **installed** versions (the authoritative contract for the version the project runs) and the behavior **verified by running the code** against real MinIO, Redis, PostgreSQL and FFmpeg (see `progress.md`). Re-fetch through Context7 when it is available, especially before upgrading majors.

## @nestjs/bullmq (+ bullmq, ioredis)

**Pinned to `^11.0.5` on purpose.** `@nestjs/bullmq@12.x` is published as native ESM (`"type": "module"`); this project is CommonJS (`module: nodenext`, no `"type": "module"`) and Jest cannot load it (`SyntaxError: Unexpected token 'export'`). The 11.x line is CommonJS, supports `@nestjs/core ^10 || ^11` and `bullmq ^3…^6`.

**`ioredis` is required explicitly.** `bullmq@6` declares `ioredis` as an *optional* peer dependency; without it the worker fails at connection time with "BullMQ could not load the optional 'ioredis' package".

### Core API used

```typescript
// Connection (once): QueueModule
BullModule.forRootAsync({
  inject: [queueConfig.KEY],
  useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
    connection: { host: cfg.host, port: cfg.port }, // host = Compose service name ("redis")
  }),
});

// Producer side (API): VideosModule
BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE });
@InjectQueue(VIDEO_PROCESSING_QUEUE) private readonly queue: Queue<ProcessVideoJobData>;
await this.queue.add('process-video', { videoId }, {
  jobId: `process-video-${videoId}`,          // custom ids must not contain ':'
  attempts: 3,
  backoff: { type: 'exponential', delay: 5000 },
  removeOnComplete: true,
  removeOnFail: true,                          // frees the jobId so reprocess can re-add it
});

// Consumer side (worker): VideoProcessingModule
@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  async process(job: Job<ProcessVideoJobData>): Promise<void> { /* throw → retry */ }

  @OnWorkerEvent('failed')
  async onFailed(job: Job | undefined, error: Error) {
    // job.attemptsMade === job.opts.attempts  ⇒ retries exhausted
  }
}
```

### Gotchas

- Throwing inside `process()` triggers BullMQ's retry/backoff; **only** after `job.attemptsMade >= job.opts.attempts` is the failure final.
- In the `failed` event, `job` can be `undefined` (type reflects it).
- A retained failed job with the same `jobId` blocks `queue.add` with that id → `removeOnFail: true` (the failure is recorded in `videos.failure_reason`).
- Delivery is at-least-once → the processing service is idempotent (skips videos not in `processing`).
- Integration tests must **not** register `VideoProcessor` (the `video-worker` container is a competing consumer on the same queue).

## @aws-sdk/client-s3 + @aws-sdk/s3-request-presigner

### Clients

Two `S3Client` instances in `StorageService`, same credentials/region, different `endpoint`:

```typescript
const common = {
  region, forcePathStyle: true,               // required for MinIO (path-style URLs)
  credentials: { accessKeyId, secretAccessKey },
  requestChecksumCalculation: 'WHEN_REQUIRED', // avoid default CRC32 headers that break presigned part uploads
  responseChecksumValidation: 'WHEN_REQUIRED',
};
const client = new S3Client({ ...common, endpoint: S3_ENDPOINT });         // server → minio:9000
const signingClient = new S3Client({ ...common, endpoint: S3_PUBLIC_ENDPOINT }); // host is part of the signature
```

### Multipart upload flow

```typescript
const { UploadId } = await client.send(new CreateMultipartUploadCommand({ Bucket, Key, ContentType }));

// client uploads each part directly with PUT <presigned url>; ETag header is in the response
const url = await getSignedUrl(signingClient,
  new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn: 3600 });

await client.send(new CompleteMultipartUploadCommand({
  Bucket, Key, UploadId,
  MultipartUpload: { Parts: [{ PartNumber, ETag }, /* ascending order */] },
}));
await client.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }));
```

- Limits: part 5 MiB–5 GiB (last part may be smaller), ≤ 10,000 parts, object ≤ 5 TiB. With 64 MiB parts, 10 GiB = 160 parts.
- Part ETags must be passed back exactly as returned (quotes included). Wrong ETag → `InvalidPart`; wrong order → `InvalidPartOrder`; too-small non-last part → `EntityTooSmall` (all mapped to `INVALID_UPLOAD_PARTS`).

### Reading

```typescript
const r = await client.send(new GetObjectCommand({ Bucket, Key, Range: 'bytes=0-99' }));
// r.Body (Node Readable), r.ContentLength, r.ContentRange = 'bytes 0-99/<total>'
```

- A Range beyond the object → error `name === 'InvalidRange'` (HTTP 416) → `RANGE_NOT_SATISFIABLE`.
- `getSignedUrl(client, new GetObjectCommand(...), { expiresIn })` gives an HTTP URL that `ffprobe`/`ffmpeg` read with Range requests (no 10 GB download).
- Bucket bootstrap: `HeadBucketCommand` → on failure `CreateBucketCommand`; tolerate `BucketAlreadyOwnedByYou` (API and worker boot concurrently).

## System: FFmpeg / ffprobe

Installed in `Dockerfile.dev` (`apt install ffmpeg`, 5.1.x in the Node 25 slim image). Invoked with `execFile` (argument array, no shell):

```
ffprobe -v error -print_format json -show_format -show_streams <url>
ffmpeg -v error -ss <t> -i <url> -frames:v 1 -vf scale=640:-2 -f image2pipe -c:v mjpeg -q:v 3 pipe:1
```

`-ss` **before** `-i` seeks via HTTP Range instead of decoding from the start. Error output may contain the presigned URL; it is scrubbed before being persisted in `failure_reason`.

## Docker images

- `redis:7-alpine` with `--appendonly yes`.
- MinIO: `bitnamilegacy/minio:latest`. The official `minio/minio` image is gone from Docker Hub and `quay.io/minio/minio` answered `401 Unauthorized` on 2026-12-09; the S3 API is identical. Healthcheck: `curl -f http://localhost:9000/minio/health/live`; root credentials via `MINIO_ROOT_USER` / `MINIO_ROOT_PASSWORD`.
