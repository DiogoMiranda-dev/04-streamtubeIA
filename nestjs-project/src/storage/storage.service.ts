import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { Readable } from 'stream';
import storageConfig from '../config/storage.config';

export interface CompletedPart {
  part_number: number;
  etag: string;
}

export interface StoredObjectInfo {
  size: number;
  contentType: string | undefined;
}

export interface ObjectStream {
  body: Readable;
  contentType: string | undefined;
  contentLength: number | undefined;
  // Preenchido pelo S3 quando a requisição tinha Range (ex.: "bytes 0-99/1000")
  contentRange: string | undefined;
  partial: boolean;
}

// Erro lançado quando o S3 recusa um Range inválido (HTTP 416 / InvalidRange)
export class StorageRangeError extends Error {}

/**
 * Adaptador do object storage (S3/MinIO). Concentra todo contato com o SDK da AWS,
 * de forma que o resto do sistema não conhece `@aws-sdk` (trocar MinIO por S3 = só config).
 *
 * Existem DOIS clients de propósito:
 *  - `client`: endpoint interno (rede Docker, ex.: http://minio:9000) — chamadas do servidor;
 *  - `signingClient`: endpoint público (o que o navegador enxerga) — usado só para assinar
 *    as URLs pré-assinadas de upload, pois o host entra na assinatura.
 */
@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  private readonly client: S3Client;
  private readonly signingClient: S3Client;

  constructor(
    @Inject(storageConfig.KEY)
    private readonly config: ConfigType<typeof storageConfig>,
  ) {
    const common = {
      region: config.region,
      forcePathStyle: config.forcePathStyle,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
      // O SDK novo adiciona checksums CRC32 por padrão, o que quebra URLs pré-assinadas
      // para MinIO/S3 de partes: só calcula quando o serviço exige.
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      responseChecksumValidation: 'WHEN_REQUIRED' as const,
    };
    this.client = new S3Client({ ...common, endpoint: config.endpoint });
    this.signingClient = new S3Client({
      ...common,
      endpoint: config.publicEndpoint,
    });
  }

  // Garante que o bucket existe ao subir (API e worker). Idempotente.
  async onModuleInit(): Promise<void> {
    await this.ensureBucket();
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(
        new HeadBucketCommand({ Bucket: this.config.bucket }),
      );
    } catch {
      this.logger.log(`Creating bucket "${this.config.bucket}"`);
      try {
        await this.client.send(
          new CreateBucketCommand({ Bucket: this.config.bucket }),
        );
      } catch (error) {
        // Corrida entre API e worker subindo juntos: o outro já criou
        const name = (error as { name?: string }).name;
        if (
          name !== 'BucketAlreadyOwnedByYou' &&
          name !== 'BucketAlreadyExists'
        ) {
          throw error;
        }
      }
    }
  }

  // --- Multipart upload -----------------------------------------------------

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    const result = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!result.UploadId) {
      throw new Error('Storage did not return an UploadId');
    }
    return result.UploadId;
  }

  // URL pré-assinada para o CLIENTE enviar uma parte direto ao storage (PUT).
  async presignUploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    expiresInSeconds: number,
  ): Promise<string> {
    return getSignedUrl(
      this.signingClient,
      new UploadPartCommand({
        Bucket: this.config.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPart[],
  ): Promise<void> {
    await this.client.send(
      new CompleteMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: {
          // O S3 exige as partes em ordem crescente
          Parts: [...parts]
            .sort((a, b) => a.part_number - b.part_number)
            .map((p) => ({ PartNumber: p.part_number, ETag: p.etag })),
        },
      }),
    );
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({
        Bucket: this.config.bucket,
        Key: key,
        UploadId: uploadId,
      }),
    );
  }

  // --- Objetos --------------------------------------------------------------

  async headObject(key: string): Promise<StoredObjectInfo> {
    const result = await this.client.send(
      new HeadObjectCommand({ Bucket: this.config.bucket, Key: key }),
    );
    return { size: result.ContentLength ?? 0, contentType: result.ContentType };
  }

  async putObject(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.config.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  // Lê um objeto (ou um intervalo dele) como stream — base do streaming/download.
  async getObjectStream(key: string, range?: string): Promise<ObjectStream> {
    try {
      const result = await this.client.send(
        new GetObjectCommand({
          Bucket: this.config.bucket,
          Key: key,
          Range: range,
        }),
      );
      return {
        body: result.Body as Readable,
        contentType: result.ContentType,
        contentLength: result.ContentLength,
        contentRange: result.ContentRange,
        partial: range !== undefined && result.ContentRange !== undefined,
      };
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === 'InvalidRange') {
        throw new StorageRangeError('Invalid range');
      }
      throw error;
    }
  }

  // URL pré-assinada de LEITURA no endpoint interno: usada só pelo worker para
  // o ffprobe/ffmpeg lerem o vídeo via HTTP (com Range) sem baixar até 10 GB.
  async presignGetUrl(key: string, expiresInSeconds: number): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.config.bucket, Key: key }),
      { expiresIn: expiresInSeconds },
    );
  }
}
