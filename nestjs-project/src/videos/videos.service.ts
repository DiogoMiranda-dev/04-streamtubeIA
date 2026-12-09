import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import { Readable } from 'stream';
import { QueryFailedError, Repository } from 'typeorm';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { ChannelsService } from '../channels/channels.service';
import {
  ChannelNotFoundException,
  InvalidUploadPartsException,
  RangeNotSatisfiableException,
  VideoAccessDeniedException,
  VideoInvalidStateException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import videoConfig from '../config/video.config';
import {
  type ObjectStream,
  StorageRangeError,
  StorageService,
} from '../storage/storage.service';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { InitiateUploadDto } from './dto/initiate-upload.dto';
import {
  InitiateUploadResponseDto,
  SignPartsResponseDto,
  VideoResponseDto,
} from './dto/video-responses.dto';
import { Video, VideoMetadata } from './entities/video.entity';
import { ALLOWED_TRANSITIONS, VideoStatus } from './entities/video-status.enum';
import { generatePublicId } from './public-id.util';
import { sanitizeRangeHeader } from './range.util';
import {
  PROCESS_VIDEO_JOB,
  ProcessVideoJobData,
  processVideoJobId,
  VIDEO_PROCESSING_QUEUE,
} from './video-processing.queue';

const PG_UNIQUE_VIOLATION = '23505';
const PUBLIC_ID_COLUMN = 'public_id';
const MAX_PUBLIC_ID_ATTEMPTS = 5;
// Validade das URLs pré-assinadas de upload de parte (1 h)
const PRESIGNED_PART_TTL_SECONDS = 3600;

export interface VideoDelivery {
  status: 200 | 206;
  body: Readable;
  headers: Record<string, string>;
}

function isPublicIdCollision(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const e = err as QueryFailedError & { code?: string; detail?: string };
  return (
    e.code === PG_UNIQUE_VIOLATION &&
    typeof e.detail === 'string' &&
    e.detail.includes(PUBLIC_ID_COLUMN)
  );
}

/**
 * Regras de negócio de vídeos: pré-cadastro (rascunho), orquestração do upload multipart
 * direto ao storage, máquina de estados, enfileiramento do processamento e entrega
 * (streaming com Range / download / thumbnail).
 */
@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly processingQueue: Queue<ProcessVideoJobData>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
  ) {}

  // ---------------------------------------------------------------------------
  // Upload (lado do usuário dono do vídeo)
  // ---------------------------------------------------------------------------

  /**
   * Inicia o upload: cria o vídeo como RASCUNHO e abre o multipart no storage.
   * Nenhum byte do arquivo passa pela API — o cliente envia as partes direto ao storage.
   */
  async initiateUpload(
    userId: string,
    dto: InitiateUploadDto,
  ): Promise<InitiateUploadResponseDto> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) throw new ChannelNotFoundException();

    if (dto.file_size_bytes > this.config.maxSizeBytes) {
      throw new VideoTooLargeException(this.config.maxSizeBytes);
    }

    const id = randomUUID();
    const video = await this.insertDraft({
      id,
      channel_id: channel.id,
      title: dto.title ?? this.titleFromFileName(dto.file_name),
      original_file_name: dto.file_name,
      content_type: dto.content_type,
      file_size_bytes: dto.file_size_bytes,
      status: VideoStatus.DRAFT,
      // A chave deriva do UUID interno — nunca de dado digitado pelo usuário
      storage_key: `videos/${id}/original`,
    });

    try {
      const uploadId = await this.storageService.createMultipartUpload(
        video.storage_key,
        video.content_type,
      );
      await this.videoRepository.update({ id }, { upload_id: uploadId });
    } catch (error) {
      // Sem multipart não há upload: não deixa rascunho órfão
      await this.videoRepository.delete({ id });
      throw error;
    }

    return {
      video_id: video.id,
      public_id: video.public_id,
      status: video.status,
      part_size_bytes: this.config.uploadPartSizeBytes,
      part_count: this.partCount(video),
    };
  }

  // Gera URLs pré-assinadas (PUT) para o cliente enviar as partes ao storage.
  async signParts(
    userId: string,
    videoId: string,
    partNumbers: number[],
  ): Promise<SignPartsResponseDto> {
    const video = await this.getOwnedVideo(userId, videoId);
    const uploadId = this.requireOpenUpload(video, 'sign upload parts for');

    const totalParts = this.partCount(video);
    const outOfRange = partNumbers.find((n) => n < 1 || n > totalParts);
    if (outOfRange !== undefined) {
      throw new InvalidUploadPartsException(
        `part_number ${outOfRange} is out of range (1..${totalParts})`,
      );
    }

    const parts = await Promise.all(
      partNumbers.map(async (partNumber) => ({
        part_number: partNumber,
        url: await this.storageService.presignUploadPart(
          video.storage_key,
          uploadId,
          partNumber,
          PRESIGNED_PART_TTL_SECONDS,
        ),
      })),
    );

    return { expires_in_seconds: PRESIGNED_PART_TTL_SECONDS, parts };
  }

  /**
   * Conclui o upload: junta as partes no storage, confere o tamanho real,
   * move o vídeo para `processing` e publica o job na fila.
   */
  async completeUpload(
    userId: string,
    videoId: string,
    dto: CompleteUploadDto,
  ): Promise<VideoResponseDto> {
    const video = await this.getOwnedVideo(userId, videoId);
    const uploadId = this.requireOpenUpload(video, 'complete the upload of');
    this.assertAllPartsPresent(video, dto);

    try {
      await this.storageService.completeMultipartUpload(
        video.storage_key,
        uploadId,
        dto.parts,
      );
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (
        ['InvalidPart', 'InvalidPartOrder', 'EntityTooSmall'].includes(
          name ?? '',
        )
      ) {
        throw new InvalidUploadPartsException(
          'The uploaded parts do not match the ones provided (check ETags and part sizes)',
        );
      }
      throw error;
    }

    // O tamanho real é a verdade: a declaração do cliente no início pode mentir.
    const stored = await this.storageService.headObject(video.storage_key);
    if (stored.size > this.config.maxSizeBytes) {
      await this.transition(video.id, VideoStatus.DRAFT, VideoStatus.FAILED, {
        upload_id: null,
        failure_reason: 'Uploaded file exceeds the maximum allowed size',
      });
      throw new VideoTooLargeException(this.config.maxSizeBytes);
    }

    const processing = await this.transition(
      video.id,
      VideoStatus.DRAFT,
      VideoStatus.PROCESSING,
      { upload_id: null, file_size_bytes: stored.size, failure_reason: null },
    );
    await this.enqueueProcessing(processing);
    return this.toResponse(processing);
  }

  // Cancela um upload em andamento: aborta o multipart e remove o rascunho.
  async abortUpload(userId: string, videoId: string): Promise<void> {
    const video = await this.getOwnedVideo(userId, videoId);
    const uploadId = this.requireOpenUpload(video, 'abort the upload of');
    await this.storageService.abortMultipartUpload(video.storage_key, uploadId);
    await this.videoRepository.delete({ id: video.id });
  }

  // Dono reenfileira um vídeo que falhou.
  async reprocess(userId: string, videoId: string): Promise<VideoResponseDto> {
    const video = await this.getOwnedVideo(userId, videoId);
    const processing = await this.transition(
      video.id,
      VideoStatus.FAILED,
      VideoStatus.PROCESSING,
      { failure_reason: null },
    );
    await this.enqueueProcessing(processing);
    return this.toResponse(processing);
  }

  async getOwned(userId: string, videoId: string): Promise<VideoResponseDto> {
    return this.toResponse(await this.getOwnedVideo(userId, videoId));
  }

  // ---------------------------------------------------------------------------
  // Transições chamadas pelo worker
  // ---------------------------------------------------------------------------

  async findById(videoId: string): Promise<Video | null> {
    return this.videoRepository.findOneBy({ id: videoId });
  }

  async markReady(
    videoId: string,
    result: {
      durationSeconds: number;
      metadata: VideoMetadata;
      thumbnailKey: string;
    },
  ): Promise<void> {
    await this.transition(videoId, VideoStatus.PROCESSING, VideoStatus.READY, {
      duration_seconds: result.durationSeconds,
      metadata: result.metadata,
      thumbnail_key: result.thumbnailKey,
      failure_reason: null,
    });
  }

  async markFailed(videoId: string, reason: string): Promise<void> {
    await this.transition(videoId, VideoStatus.PROCESSING, VideoStatus.FAILED, {
      failure_reason: reason.slice(0, 2000),
    });
  }

  // ---------------------------------------------------------------------------
  // Entrega pública (streaming / download / thumbnail)
  // ---------------------------------------------------------------------------

  // Streaming: repassa o header Range ao storage e devolve 206 Partial Content.
  async streamVideo(
    publicId: string,
    rangeHeader: string | undefined,
  ): Promise<VideoDelivery> {
    const video = await this.getReadyByPublicId(publicId);
    return this.deliver(video.storage_key, video.content_type, rangeHeader);
  }

  // Download: mesma entrega, mas com Content-Disposition: attachment.
  async downloadVideo(
    publicId: string,
    rangeHeader: string | undefined,
  ): Promise<VideoDelivery> {
    const video = await this.getReadyByPublicId(publicId);
    const delivery = await this.deliver(
      video.storage_key,
      video.content_type,
      rangeHeader,
    );
    delivery.headers['Content-Disposition'] = this.attachmentHeader(
      video.original_file_name,
    );
    return delivery;
  }

  async getThumbnail(publicId: string): Promise<VideoDelivery> {
    const video = await this.getReadyByPublicId(publicId);
    if (!video.thumbnail_key) throw new VideoNotFoundException();
    return this.deliver(video.thumbnail_key, 'image/jpeg', undefined);
  }

  // ---------------------------------------------------------------------------
  // Internos
  // ---------------------------------------------------------------------------

  private async deliver(
    key: string,
    contentType: string,
    rangeHeader: string | undefined,
  ): Promise<VideoDelivery> {
    const range = sanitizeRangeHeader(rangeHeader);
    let object: ObjectStream;
    try {
      object = await this.storageService.getObjectStream(key, range);
    } catch (error) {
      if (error instanceof StorageRangeError) {
        throw new RangeNotSatisfiableException();
      }
      throw error;
    }

    const headers: Record<string, string> = {
      'Content-Type': object.contentType ?? contentType,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'public, max-age=3600',
    };
    if (object.contentLength !== undefined) {
      headers['Content-Length'] = String(object.contentLength);
    }
    if (object.contentRange) headers['Content-Range'] = object.contentRange;

    return {
      status: object.partial ? 206 : 200,
      body: object.body,
      headers,
    };
  }

  private async getReadyByPublicId(publicId: string): Promise<Video> {
    const video = await this.videoRepository.findOneBy({ public_id: publicId });
    if (!video) throw new VideoNotFoundException();
    if (video.status !== VideoStatus.READY) throw new VideoNotReadyException();
    return video;
  }

  private async getOwnedVideo(userId: string, videoId: string): Promise<Video> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video) throw new VideoNotFoundException();
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel || channel.id !== video.channel_id) {
      throw new VideoAccessDeniedException();
    }
    return video;
  }

  // Só é possível mexer no upload enquanto é rascunho COM multipart aberto.
  private requireOpenUpload(video: Video, action: string): string {
    if (video.status !== VideoStatus.DRAFT || !video.upload_id) {
      throw new VideoInvalidStateException(action, video.status);
    }
    return video.upload_id;
  }

  private assertAllPartsPresent(video: Video, dto: CompleteUploadDto): void {
    const total = this.partCount(video);
    const numbers = dto.parts.map((p) => p.part_number);
    if (new Set(numbers).size !== numbers.length) {
      throw new InvalidUploadPartsException('Duplicate part_number in parts');
    }
    if (numbers.some((n) => n < 1 || n > total) || numbers.length !== total) {
      throw new InvalidUploadPartsException(
        `Expected exactly ${total} parts numbered 1..${total}`,
      );
    }
  }

  private partCount(video: Video): number {
    return Math.max(
      1,
      Math.ceil(video.file_size_bytes / this.config.uploadPartSizeBytes),
    );
  }

  /**
   * Única porta para mudar `status`. O UPDATE condicional (`WHERE status = from`)
   * torna a transição atômica: duas chamadas concorrentes não passam as duas.
   */
  private async transition(
    videoId: string,
    from: VideoStatus,
    to: VideoStatus,
    extra: QueryDeepPartialEntity<Video> = {},
  ): Promise<Video> {
    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      throw new VideoInvalidStateException(`move to "${to}"`, from);
    }
    const result = await this.videoRepository.update(
      { id: videoId, status: from },
      { ...extra, status: to },
    );
    if (result.affected !== 1) {
      const current = await this.videoRepository.findOneBy({ id: videoId });
      if (!current) throw new VideoNotFoundException();
      throw new VideoInvalidStateException(`move to "${to}"`, current.status);
    }
    return this.videoRepository.findOneByOrFail({ id: videoId });
  }

  // Publica o job. Se a fila estiver fora, o vídeo vira `failed` (e pode ser reprocessado).
  private async enqueueProcessing(video: Video): Promise<void> {
    try {
      await this.processingQueue.add(
        PROCESS_VIDEO_JOB,
        { videoId: video.id },
        {
          jobId: processVideoJobId(video.id),
          attempts: this.config.processingAttempts,
          backoff: {
            type: 'exponential',
            delay: this.config.processingBackoffMs,
          },
          removeOnComplete: true,
          // Sem reter o job que falhou, `reprocess` consegue reutilizar o mesmo jobId
          removeOnFail: true,
        },
      );
    } catch (error) {
      this.logger.error(`Failed to enqueue video ${video.id}`, error);
      await this.markFailed(video.id, 'Could not enqueue the processing job');
      throw error;
    }
  }

  private async insertDraft(data: Partial<Video>): Promise<Video> {
    for (let attempt = 0; attempt < MAX_PUBLIC_ID_ATTEMPTS; attempt++) {
      try {
        return await this.videoRepository.save(
          this.videoRepository.create({
            ...data,
            public_id: generatePublicId(),
          }),
        );
      } catch (error) {
        // Colisão de public_id (praticamente impossível): sorteia outro
        if (!isPublicIdCollision(error)) throw error;
      }
    }
    throw new Error('Could not generate a unique public_id');
  }

  private titleFromFileName(fileName: string): string {
    const withoutExtension = fileName.replace(/\.[^.]+$/, '');
    return (withoutExtension || fileName).slice(0, 255);
  }

  // Content-Disposition seguro: ASCII no filename + UTF-8 em filename* (RFC 6266)
  private attachmentHeader(fileName: string): string {
    const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
  }

  toResponse(video: Video): VideoResponseDto {
    const ready = video.status === VideoStatus.READY;
    return {
      id: video.id,
      public_id: video.public_id,
      title: video.title,
      status: video.status,
      original_file_name: video.original_file_name,
      content_type: video.content_type,
      file_size_bytes: video.file_size_bytes,
      duration_seconds: video.duration_seconds,
      metadata: video.metadata,
      failure_reason: video.failure_reason,
      stream_url: ready ? `/videos/${video.public_id}/stream` : null,
      download_url: ready ? `/videos/${video.public_id}/download` : null,
      thumbnail_url:
        ready && video.thumbnail_key
          ? `/videos/${video.public_id}/thumbnail`
          : null,
      created_at: video.created_at,
      updated_at: video.updated_at,
    };
  }
}
