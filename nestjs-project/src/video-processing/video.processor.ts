import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import {
  ProcessVideoJobData,
  VIDEO_PROCESSING_QUEUE,
} from '../videos/video-processing.queue';
import { VideosService } from '../videos/videos.service';
import { VideoProcessingService } from './video-processing.service';

/**
 * Consumidor BullMQ da fila de processamento (roda só no container `video-worker`).
 * A falha só vira `failed` no banco na ÚLTIMA tentativa; antes disso o BullMQ
 * reexecuta com backoff exponencial.
 */
@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(
    private readonly processingService: VideoProcessingService,
    private readonly videosService: VideosService,
  ) {
    super();
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    await this.processingService.process(job.data.videoId);
  }

  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) return;
    const maxAttempts = job.opts.attempts ?? 1;
    const exhausted = job.attemptsMade >= maxAttempts;
    this.logger.error(
      `Video ${job.data.videoId} failed (attempt ${job.attemptsMade}/${maxAttempts}): ${error.message}`,
    );
    if (!exhausted) return;

    // Contexto de background: registrar a falha em vez de relançar (regra de services)
    try {
      await this.videosService.markFailed(job.data.videoId, error.message);
    } catch (markError) {
      this.logger.error(
        `Could not mark video ${job.data.videoId} as failed`,
        markError,
      );
    }
  }
}
