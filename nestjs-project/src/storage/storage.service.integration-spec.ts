import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import storageConfig from '../config/storage.config';
import { StorageRangeError, StorageService } from './storage.service';

// Dentro do container o endpoint "público" também é o serviço do Compose (minio),
// senão o próprio teste não conseguiria fazer PUT nas URLs pré-assinadas.
process.env.S3_PUBLIC_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://minio:9000';

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks);
}

describe('StorageService (integration, real MinIO)', () => {
  let storage: StorageService;
  const prefix = `it-${randomUUID()}`;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
      ],
      providers: [StorageService],
    }).compile();
    await module.init(); // dispara onModuleInit → ensureBucket
    storage = module.get(StorageService);
  });

  it('should create the bucket on init (idempotent)', async () => {
    await expect(storage.ensureBucket()).resolves.toBeUndefined();
  });

  it('should put and head an object', async () => {
    const key = `${prefix}/hello.txt`;
    await storage.putObject(key, Buffer.from('hello world'), 'text/plain');
    const info = await storage.headObject(key);
    expect(info.size).toBe(11);
    expect(info.contentType).toBe('text/plain');
  });

  describe('range reads (streaming)', () => {
    const key = `${prefix}/range.bin`;
    const content = Buffer.from('0123456789'.repeat(10)); // 100 bytes

    beforeAll(async () => {
      await storage.putObject(key, content, 'application/octet-stream');
    });

    it('should return the whole object without Range', async () => {
      const result = await storage.getObjectStream(key);
      expect(result.partial).toBe(false);
      expect((await readAll(result.body)).equals(content)).toBe(true);
    });

    it('should return only the requested bytes with Content-Range', async () => {
      const result = await storage.getObjectStream(key, 'bytes=10-19');
      expect(result.partial).toBe(true);
      expect(result.contentRange).toBe('bytes 10-19/100');
      expect(result.contentLength).toBe(10);
      expect((await readAll(result.body)).toString()).toBe('0123456789');
    });

    it('should support open-ended and suffix ranges', async () => {
      const open = await storage.getObjectStream(key, 'bytes=95-');
      expect((await readAll(open.body)).length).toBe(5);
      const suffix = await storage.getObjectStream(key, 'bytes=-4');
      expect((await readAll(suffix.body)).toString()).toBe('6789');
    });

    it('should raise StorageRangeError for an unsatisfiable range', async () => {
      await expect(
        storage.getObjectStream(key, 'bytes=500-600'),
      ).rejects.toThrow(StorageRangeError);
    });
  });

  describe('multipart upload via presigned URLs (the client never goes through the API)', () => {
    const MIN_PART = 5 * 1024 * 1024; // mínimo do S3 para partes que não são a última

    async function putPart(url: string, body: Buffer): Promise<string> {
      const res = await fetch(url, {
        method: 'PUT',
        body: new Uint8Array(body),
      });
      expect(res.status).toBe(200);
      const etag = res.headers.get('etag');
      expect(etag).toBeTruthy();
      return etag as string;
    }

    it('should assemble 2 presigned parts into one object', async () => {
      const key = `${prefix}/multipart.bin`;
      const part1 = Buffer.alloc(MIN_PART, 1);
      const part2 = Buffer.alloc(1024, 2);

      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
      const url1 = await storage.presignUploadPart(key, uploadId, 1, 600);
      const url2 = await storage.presignUploadPart(key, uploadId, 2, 600);
      const etag1 = await putPart(url1, part1);
      const etag2 = await putPart(url2, part2);

      await storage.completeMultipartUpload(key, uploadId, [
        // fora de ordem de propósito: o adaptador ordena
        { part_number: 2, etag: etag2 },
        { part_number: 1, etag: etag1 },
      ]);

      const info = await storage.headObject(key);
      expect(info.size).toBe(MIN_PART + 1024);
      expect(info.contentType).toBe('video/mp4');
    });

    it('should abort an in-progress multipart upload', async () => {
      const key = `${prefix}/aborted.bin`;
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
      await storage.abortMultipartUpload(key, uploadId);

      const url = await storage.presignUploadPart(key, uploadId, 1, 600);
      const res = await fetch(url, { method: 'PUT', body: Buffer.alloc(10) });
      expect(res.status).toBe(404); // NoSuchUpload
    });

    it('should refuse an expired presigned URL', async () => {
      const key = `${prefix}/expired.bin`;
      const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
      const url = await storage.presignUploadPart(key, uploadId, 1, 1);
      await new Promise((r) => setTimeout(r, 2500));
      const res = await fetch(url, { method: 'PUT', body: Buffer.alloc(10) });
      expect(res.status).toBe(403);
      await storage.abortMultipartUpload(key, uploadId);
    });
  });

  it('should produce a presigned GET URL readable over HTTP with Range', async () => {
    const key = `${prefix}/presigned-get.bin`;
    await storage.putObject(key, Buffer.from('abcdefghij'), 'text/plain');
    const url = await storage.presignGetUrl(key, 600);
    const res = await fetch(url, { headers: { Range: 'bytes=2-4' } });
    expect(res.status).toBe(206);
    expect(await res.text()).toBe('cde');
  });
});
