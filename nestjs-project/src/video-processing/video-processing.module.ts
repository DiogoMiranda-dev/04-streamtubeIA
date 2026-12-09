import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { VIDEO_PROCESSING_QUEUE } from '../videos/video-processing.queue';
import { VideosModule } from '../videos/videos.module';
import { MediaProbeService } from './media-probe.service';
import { VideoProcessingService } from './video-processing.service';
import { VideoProcessor } from './video.processor';

// Lado CONSUMIDOR da fila. Só é importado pelo WorkerModule (nunca pela API).
@Module({
  imports: [
    VideosModule,
    StorageModule,
    QueueModule,
    BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
  ],
  providers: [MediaProbeService, VideoProcessingService, VideoProcessor],
  exports: [VideoProcessingService, MediaProbeService],
})
export class VideoProcessingModule {}
