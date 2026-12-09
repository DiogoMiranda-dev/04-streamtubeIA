import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { Channel } from '../src/channels/entities/channel.entity';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { generateTestVideo } from '../src/test/video-fixtures';
import { User } from '../src/users/entities/user.entity';

// As configs (registerAs) só são lidas quando o módulo compila, depois destas linhas.
// Tamanho mínimo de parte do S3 (exceto a última) — usado para forçar multipart real.
process.env.VIDEO_UPLOAD_PART_SIZE_BYTES = String(5 * 1024 * 1024);
// Backoff curto para o cenário de falha não levar minutos (a API é quem define o job).
process.env.VIDEO_PROCESSING_BACKOFF_MS = '300';
// O "cliente" deste teste roda dentro do container: precisa alcançar o MinIO pelo nome do serviço.
process.env.S3_PUBLIC_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://minio:9000';

jest.setTimeout(180_000);

interface Session {
  token: string;
  channelId: string;
}

// Parser que devolve o corpo binário como Buffer.
function binary(
  res: request.Response,
  cb: (err: Error | null, body: Buffer) => void,
) {
  const chunks: Buffer[] = [];
  res.on('data', (c: Buffer) => chunks.push(c));
  res.on('end', () => cb(null, Buffer.concat(chunks)));
}

describe('Videos (e2e) — API + MinIO + Redis + video-worker reais', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let jwtService: JwtService;
  let throttlerStorage: ThrottlerStorageService;
  let owner: Session;
  let stranger: Session;
  let sample: Buffer; // ~10 s, ruidoso → maior que 5 MiB → mais de uma parte

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    jwtService = moduleFixture.get(JwtService);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);

    sample = await generateTestVideo({
      seconds: 10,
      width: 640,
      height: 360,
      noisy: true,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    owner = await createSession('owner');
    stranger = await createSession('stranger');
  });

  async function createSession(name: string): Promise<Session> {
    const user = await dataSource.getRepository(User).save({
      email: `${name}@example.com`,
      password: 'hashed',
      is_confirmed: true,
    });
    const channel = await dataSource
      .getRepository(Channel)
      .save({ name, nickname: name, user_id: user.id });
    const token = jwtService.sign({ sub: user.id, email: user.email });
    return { token, channelId: channel.id };
  }

  const auth = (s: Session) => ({ Authorization: `Bearer ${s.token}` });

  // Não é async de propósito: devolve o Test do supertest para encadear .expect()
  function initiate(
    s: Session,
    body: { size: number; name?: string; type?: string },
  ) {
    return request(app.getHttpServer())
      .post('/videos/uploads')
      .set(auth(s))
      .send({
        file_name: body.name ?? 'holiday.mp4',
        content_type: body.type ?? 'video/mp4',
        file_size_bytes: body.size,
      });
  }

  // Envia as partes DIRETO ao storage pelas URLs pré-assinadas (a API não vê os bytes).
  async function uploadParts(
    s: Session,
    videoId: string,
    file: Buffer,
    partSize: number,
    partCount: number,
  ) {
    const numbers = Array.from({ length: partCount }, (_, i) => i + 1);
    const signed = await request(app.getHttpServer())
      .post(`/videos/${videoId}/uploads/parts`)
      .set(auth(s))
      .send({ part_numbers: numbers })
      .expect(200);

    const parts: { part_number: number; etag: string }[] = [];
    for (const p of signed.body.parts as {
      part_number: number;
      url: string;
    }[]) {
      const slice = file.subarray(
        (p.part_number - 1) * partSize,
        p.part_number * partSize,
      );
      const res = await fetch(p.url, {
        method: 'PUT',
        body: new Uint8Array(slice),
      });
      expect(res.status).toBe(200);
      parts.push({
        part_number: p.part_number,
        etag: res.headers.get('etag') as string,
      });
    }
    return parts;
  }

  async function fullUpload(s: Session, file: Buffer, name = 'holiday.mp4') {
    const started = await initiate(s, { size: file.length, name }).expect(201);
    const { video_id, public_id, part_size_bytes, part_count } = started.body;
    const parts = await uploadParts(
      s,
      video_id,
      file,
      part_size_bytes,
      part_count,
    );
    const completed = await request(app.getHttpServer())
      .post(`/videos/${video_id}/uploads/complete`)
      .set(auth(s))
      .send({ parts });
    return {
      videoId: video_id as string,
      publicId: public_id as string,
      completed,
    };
  }

  async function waitForStatus(
    s: Session,
    videoId: string,
    expected: string,
    timeoutMs = 90_000,
  ) {
    const deadline = Date.now() + timeoutMs;
    let last: { status: string } & Record<string, any> = { status: '?' };
    while (Date.now() < deadline) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${videoId}`)
        .set(auth(s))
        .expect(200);
      last = res.body;
      if (last.status === expected) return last;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(
      `Video did not reach "${expected}" in ${timeoutMs}ms (last: ${last.status})`,
    );
  }

  describe('authentication and validation', () => {
    it('should reject unauthenticated upload start (401)', async () => {
      await request(app.getHttpServer())
        .post('/videos/uploads')
        .send({
          file_name: 'a.mp4',
          content_type: 'video/mp4',
          file_size_bytes: 1,
        })
        .expect(401);
    });

    it('should reject a non-video content type (400 VALIDATION_ERROR)', async () => {
      const res = await initiate(owner, { size: 10, type: 'application/pdf' });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('VALIDATION_ERROR');
    });

    it('should reject a zero size and unknown properties (400)', async () => {
      await initiate(owner, { size: 0 }).expect(400);
      await request(app.getHttpServer())
        .post('/videos/uploads')
        .set(auth(owner))
        .send({
          file_name: 'a.mp4',
          content_type: 'video/mp4',
          file_size_bytes: 10,
          status: 'ready',
        })
        .expect(400);
    });

    it('should reject files above 10GiB without touching the storage (413)', async () => {
      const res = await initiate(owner, { size: 10 * 1024 ** 3 + 1 });
      expect(res.status).toBe(413);
      expect(res.body.error).toBe('VIDEO_TOO_LARGE');
      const count = await dataSource.query(
        'SELECT count(*)::int AS n FROM videos',
      );
      expect(count[0].n).toBe(0);
    });

    it('should accept a declared size of exactly 10GiB (no bytes uploaded: only the draft + multipart are created)', async () => {
      const res = await initiate(owner, { size: 10 * 1024 ** 3 });
      expect(res.status).toBe(201);
      expect(res.body.part_count).toBe(2048); // 10GiB / 5MiB (parte mínima usada neste teste; em produção 64MiB = 160 partes)
      await request(app.getHttpServer())
        .delete(`/videos/${res.body.video_id}/uploads`)
        .set(auth(owner))
        .expect(204);
    });
  });

  describe('draft pre-registration and URL uniqueness', () => {
    it('should pre-register a draft with a unique 11-char public_id on start', async () => {
      const a = await initiate(owner, { size: sample.length }).expect(201);
      const b = await initiate(owner, { size: sample.length }).expect(201);

      expect(a.body.status).toBe('draft');
      expect(a.body.public_id).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(a.body.public_id).not.toBe(b.body.public_id);

      const rows = await dataSource.query(
        'SELECT status, channel_id, title, upload_id FROM videos WHERE id = $1',
        [a.body.video_id],
      );
      expect(rows[0]).toEqual(
        expect.objectContaining({
          status: 'draft',
          channel_id: owner.channelId,
          title: 'holiday',
        }),
      );
      expect(rows[0].upload_id).toBeTruthy();
    });

    it('should not serve a draft publicly (409 VIDEO_NOT_READY)', async () => {
      const started = await initiate(owner, { size: sample.length }).expect(
        201,
      );
      const res = await request(app.getHttpServer()).get(
        `/videos/${started.body.public_id}/stream`,
      );
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('VIDEO_NOT_READY');
    });

    it('should answer 404 for an unknown public id', async () => {
      const res = await request(app.getHttpServer()).get(
        '/videos/doesnotexist/stream',
      );
      expect(res.status).toBe(404);
      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });
  });

  describe('ownership', () => {
    it('should forbid another user from reading, signing, completing, aborting or reprocessing', async () => {
      const started = await initiate(owner, { size: sample.length }).expect(
        201,
      );
      const id = started.body.video_id;
      const http = () => request(app.getHttpServer());

      for (const res of [
        await http().get(`/videos/${id}`).set(auth(stranger)),
        await http()
          .post(`/videos/${id}/uploads/parts`)
          .set(auth(stranger))
          .send({ part_numbers: [1] }),
        await http()
          .post(`/videos/${id}/uploads/complete`)
          .set(auth(stranger))
          .send({ parts: [{ part_number: 1, etag: 'x' }] }),
        await http().delete(`/videos/${id}/uploads`).set(auth(stranger)),
        await http().post(`/videos/${id}/reprocess`).set(auth(stranger)),
      ]) {
        expect(res.status).toBe(403);
        expect(res.body.error).toBe('VIDEO_ACCESS_DENIED');
      }
    });

    it('should answer 400 for a malformed video id', async () => {
      await request(app.getHttpServer())
        .get('/videos/not-a-uuid')
        .set(auth(owner))
        .expect(400);
    });
  });

  describe('upload validation at completion', () => {
    it('should reject completing with missing parts (400 INVALID_UPLOAD_PARTS)', async () => {
      const started = await initiate(owner, { size: sample.length }).expect(
        201,
      );
      expect(started.body.part_count).toBeGreaterThan(1);
      const res = await request(app.getHttpServer())
        .post(`/videos/${started.body.video_id}/uploads/complete`)
        .set(auth(owner))
        .send({ parts: [{ part_number: 1, etag: '"abc"' }] });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('INVALID_UPLOAD_PARTS');
    });

    it('should reject completing with wrong ETags (400 INVALID_UPLOAD_PARTS)', async () => {
      const started = await initiate(owner, { size: 1000 }).expect(201);
      await uploadParts(owner, started.body.video_id, sample, 1000, 1);
      const res = await request(app.getHttpServer())
        .post(`/videos/${started.body.video_id}/uploads/complete`)
        .set(auth(owner))
        .send({ parts: [{ part_number: 1, etag: '"deadbeef"' }] });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('INVALID_UPLOAD_PARTS');
    });

    it('should reject a part number outside the range when signing (400)', async () => {
      const started = await initiate(owner, { size: 1000 }).expect(201);
      const res = await request(app.getHttpServer())
        .post(`/videos/${started.body.video_id}/uploads/parts`)
        .set(auth(owner))
        .send({ part_numbers: [2] });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('INVALID_UPLOAD_PARTS');
    });

    it('should abort an upload and discard the draft', async () => {
      const started = await initiate(owner, { size: sample.length }).expect(
        201,
      );
      await request(app.getHttpServer())
        .delete(`/videos/${started.body.video_id}/uploads`)
        .set(auth(owner))
        .expect(204);
      await request(app.getHttpServer())
        .get(`/videos/${started.body.video_id}`)
        .set(auth(owner))
        .expect(404);
    });

    it('should not allow reprocessing a draft (409 VIDEO_INVALID_STATE)', async () => {
      const started = await initiate(owner, { size: sample.length }).expect(
        201,
      );
      const res = await request(app.getHttpServer())
        .post(`/videos/${started.body.video_id}/reprocess`)
        .set(auth(owner));
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('VIDEO_INVALID_STATE');
    });
  });

  describe('happy path: multipart upload → queue → worker → ready → streaming', () => {
    it('should process the uploaded video end to end', async () => {
      expect(sample.length).toBeGreaterThan(5 * 1024 * 1024); // garante multipart real

      const { videoId, publicId, completed } = await fullUpload(owner, sample);

      // 202 Accepted: o processamento é assíncrono (API não esperou o worker)
      expect(completed.status).toBe(202);
      expect(completed.body.status).toBe('processing');
      expect(completed.body.stream_url).toBeNull();

      // Concluir duas vezes não é permitido
      const again = await request(app.getHttpServer())
        .post(`/videos/${videoId}/uploads/complete`)
        .set(auth(owner))
        .send({ parts: [{ part_number: 1, etag: 'x' }] });
      expect(again.status).toBe(409);

      // O worker (container separado) consome a fila e deixa o vídeo pronto
      const ready = await waitForStatus(owner, videoId, 'ready');
      expect(ready.duration_seconds).toBeGreaterThan(9);
      expect(ready.duration_seconds).toBeLessThan(11);
      expect(ready.metadata).toEqual(
        expect.objectContaining({
          video_codec: 'h264',
          audio_codec: 'aac',
          width: 640,
          height: 360,
        }),
      );
      expect(ready.stream_url).toBe(`/videos/${publicId}/stream`);
      expect(ready.download_url).toBe(`/videos/${publicId}/download`);
      expect(ready.thumbnail_url).toBe(`/videos/${publicId}/thumbnail`);
      expect(ready.file_size_bytes).toBe(sample.length);

      // Thumbnail gerada a partir de um frame (acesso anônimo)
      const thumb = await request(app.getHttpServer())
        .get(`/videos/${publicId}/thumbnail`)
        .buffer(true)
        .parse(binary)
        .expect(200);
      expect(thumb.headers['content-type']).toContain('image/jpeg');
      expect((thumb.body as Buffer).subarray(0, 2).toString('hex')).toBe(
        'ffd8',
      );

      // Streaming SEM Range → 200 com o arquivo completo e Accept-Ranges
      const full = await request(app.getHttpServer())
        .get(`/videos/${publicId}/stream`)
        .buffer(true)
        .parse(binary)
        .expect(200);
      expect(full.headers['accept-ranges']).toBe('bytes');
      expect(full.headers['content-type']).toContain('video/mp4');
      expect((full.body as Buffer).equals(sample)).toBe(true);

      // Streaming COM Range → 206 Partial Content (sem baixar o arquivo todo)
      const partial = await request(app.getHttpServer())
        .get(`/videos/${publicId}/stream`)
        .set('Range', 'bytes=0-99')
        .buffer(true)
        .parse(binary)
        .expect(206);
      expect(partial.headers['content-range']).toBe(
        `bytes 0-99/${sample.length}`,
      );
      expect(partial.headers['content-length']).toBe('100');
      expect((partial.body as Buffer).equals(sample.subarray(0, 100))).toBe(
        true,
      );

      // Range aberto no fim do arquivo (seek do player)
      const tail = await request(app.getHttpServer())
        .get(`/videos/${publicId}/stream`)
        .set('Range', `bytes=${sample.length - 50}-`)
        .buffer(true)
        .parse(binary)
        .expect(206);
      expect(
        (tail.body as Buffer).equals(sample.subarray(sample.length - 50)),
      ).toBe(true);

      // Range inválido (além do fim) → 416
      const invalid = await request(app.getHttpServer())
        .get(`/videos/${publicId}/stream`)
        .set('Range', `bytes=${sample.length + 1000}-`);
      expect(invalid.status).toBe(416);
      expect(invalid.body.error).toBe('RANGE_NOT_SATISFIABLE');

      // Download: anexo com o nome original, conteúdo idêntico
      const download = await request(app.getHttpServer())
        .get(`/videos/${publicId}/download`)
        .buffer(true)
        .parse(binary)
        .expect(200);
      expect(download.headers['content-disposition']).toContain(
        'attachment; filename="holiday.mp4"',
      );
      expect((download.body as Buffer).equals(sample)).toBe(true);

      // Status refletido no banco
      const [row] = await dataSource.query(
        'SELECT status, upload_id, thumbnail_key, failure_reason FROM videos WHERE id = $1',
        [videoId],
      );
      expect(row.status).toBe('ready');
      expect(row.upload_id).toBeNull();
      expect(row.thumbnail_key).toBe(`videos/${videoId}/thumbnail.jpg`);
      expect(row.failure_reason).toBeNull();
    });

    it('should not make the API busy: the worker finishes after the API already answered', async () => {
      const { videoId, completed } = await fullUpload(
        owner,
        sample,
        'async.mp4',
      );
      expect(completed.body.status).toBe('processing');
      const row = await dataSource.query(
        'SELECT status FROM videos WHERE id = $1',
        [videoId],
      );
      // A resposta 202 saiu antes (ou no máximo junto) do `ready`; nunca bloqueou nele
      expect(['processing', 'ready']).toContain(row[0].status);
      await waitForStatus(owner, videoId, 'ready');
    });
  });

  describe('failure path: retries, failed status and reprocess', () => {
    it('should mark a corrupt file as failed after the retries and allow reprocess', async () => {
      const garbage = Buffer.from('this is definitely not a video file');
      const { videoId, completed } = await fullUpload(
        owner,
        garbage,
        'broken.mp4',
      );
      expect(completed.status).toBe(202);

      const failed = await waitForStatus(owner, videoId, 'failed');
      expect(failed.failure_reason).toMatch(/ffprobe failed|no video stream/i);
      expect(failed.failure_reason).not.toMatch(/X-Amz-Signature/);
      expect(failed.stream_url).toBeNull();

      // Falhou: não é servido publicamente
      const blocked = await request(app.getHttpServer()).get(
        `/videos/${failed.public_id}/stream`,
      );
      expect(blocked.status).toBe(409);

      // Dono reenfileira → volta a processing
      const re = await request(app.getHttpServer())
        .post(`/videos/${videoId}/reprocess`)
        .set(auth(owner));
      expect(re.status).toBe(202);
      expect(re.body.status).toBe('processing');
      expect(re.body.failure_reason).toBeNull();

      // Continua inválido → falha de novo (o ciclo é consistente)
      await waitForStatus(owner, videoId, 'failed');
    });
  });
});
