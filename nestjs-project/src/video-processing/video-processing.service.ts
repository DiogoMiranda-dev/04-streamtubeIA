import { Injectable, Logger } from '@nestjs/common';
import { StorageService } from '../storage/storage.service';
import { VideoStatus } from '../videos/entities/video-status.enum';
import { VideosService } from '../videos/videos.service';
import { MediaProbeService } from './media-probe.service';

// A URL presigned só precisa durar o tempo do processamento
const INPUT_URL_TTL_SECONDS = 60 * 60;

/**
 * Orquestra o processamento de UM vídeo: ffprobe → thumbnail → upload da thumbnail → `ready`.
 * Não conhece fila nem HTTP: o consumidor BullMQ (VideoProcessor) apenas chama `process`.
 */
@Injectable()
export class VideoProcessingService {
  private readonly logger = new Logger(VideoProcessingService.name);

  constructor(
    private readonly videosService: VideosService,
    private readonly storageService: StorageService,
    private readonly mediaProbe: MediaProbeService,
  ) {}

  /**
   * Idempotente (a fila entrega "pelo menos uma vez"): se o vídeo não está em
   * `processing` — já ficou pronto, falhou ou foi apagado — o job é ignorado.
   * Erros PROPAGAM para o BullMQ decidir sobre retry/backoff.
   */
  async process(videoId: string): Promise<void> {
    const video = await this.videosService.findById(videoId);
    if (!video || video.status !== VideoStatus.PROCESSING) {
      this.logger.warn(`Skipping video ${videoId}: not in "processing" state`);
      return;
    }

    const inputUrl = await this.storageService.presignGetUrl(
      video.storage_key,
      INPUT_URL_TTL_SECONDS,
    );

    const { durationSeconds, metadata } = await this.mediaProbe.probe(inputUrl);

    const thumbnail = await this.mediaProbe.generateThumbnail(
      inputUrl,
      this.mediaProbe.thumbnailSecond(durationSeconds),
    );
    const thumbnailKey = `videos/${video.id}/thumbnail.jpg`;
    await this.storageService.putObject(thumbnailKey, thumbnail, 'image/jpeg');

    await this.videosService.markReady(video.id, {
      durationSeconds,
      metadata,
      thumbnailKey,
    });
    this.logger.log(`Video ${video.id} is ready (${durationSeconds}s)`);
  }
}
