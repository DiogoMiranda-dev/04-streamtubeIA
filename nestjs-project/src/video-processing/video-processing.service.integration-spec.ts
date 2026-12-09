import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import databaseConfig from '../config/database.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videoConfig from '../config/video.config';
import { DatabaseModule } from '../database/database.module';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { cleanAllTables } from '../test/create-test-data-source';
import { generateTestVideo } from '../test/video-fixtures';
import { User } from '../users/entities/user.entity';
import { Video } from '../videos/entities/video.entity';
import { VideoStatus } from '../videos/entities/video-status.enum';
import { VideosModule } from '../videos/videos.module';
import { InvalidMediaError, MediaProbeService } from './media-probe.service';
import { VideoProcessingService } from './video-processing.service';

describe('Video processing (integration: real Postgres + MinIO + FFmpeg)', () => {
  let module: TestingModule;
  let dataSource: DataSource;
  let storage: StorageService;
  let probe: MediaProbeService;
  let processing: VideoProcessingService;
  let channelId: string;
  let sample: Buffer;

  beforeAll(async () => {
    // Monta só o LADO DE PROCESSAMENTO sem o consumidor BullMQ (VideoProcessor):
    // o container video-worker já consome a fila e disputaria os jobs.
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [databaseConfig, storageConfig, queueConfig, videoConfig],
        }),
        DatabaseModule,
        TypeOrmModule.forFeature([User, Channel]),
        StorageModule,
        VideosModule,
      ],
      providers: [MediaProbeService, VideoProcessingService],
    }).compile();
    await module.init();

    dataSource = module.get(DataSource);
    storage = module.get(StorageService);
    probe = module.get(MediaProbeService);
    processing = module.get(VideoProcessingService);
    sample = await generateTestVideo({ seconds: 6, width: 320, height: 240 });
  }, 60000);

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource.getRepository(User).save({
      email: 'processing@example.com',
      password: 'hashed',
    });
    const channel = await dataSource
      .getRepository(Channel)
      .save({ name: 'p', nickname: 'p', user_id: user.id });
    channelId = channel.id;
  });

  async function createVideo(
    body: Buffer,
    status = VideoStatus.PROCESSING,
  ): Promise<Video> {
    const id = randomUUID();
    const key = `videos/${id}/original`;
    await storage.putObject(key, body, 'video/mp4');
    return dataSource.getRepository(Video).save({
      id,
      public_id: id.replace(/-/g, '').slice(0, 11),
      channel_id: channelId,
      title: 't',
      original_file_name: 't.mp4',
      content_type: 'video/mp4',
      file_size_bytes: body.length,
      status,
      storage_key: key,
    });
  }

  describe('MediaProbeService', () => {
    it('should extract duration and technical metadata with ffprobe', async () => {
      const video = await createVideo(sample);
      const url = await storage.presignGetUrl(video.storage_key, 600);

      const result = await probe.probe(url);

      expect(result.durationSeconds).toBeGreaterThan(5.5);
      expect(result.durationSeconds).toBeLessThan(6.6);
      expect(result.metadata).toEqual(
        expect.objectContaining({
          video_codec: 'h264',
          audio_codec: 'aac',
          width: 320,
          height: 240,
          frame_rate: 25,
        }),
      );
      expect(result.metadata.container).toContain('mp4');
    });

    it('should generate a JPEG thumbnail from a frame', async () => {
      const video = await createVideo(sample);
      const url = await storage.presignGetUrl(video.storage_key, 600);

      const jpeg = await probe.generateThumbnail(url, 1);

      expect(jpeg.subarray(0, 2).toString('hex')).toBe('ffd8'); // SOI
      expect(jpeg.length).toBeGreaterThan(500);
    });

    it('should reject a file that is not a video', async () => {
      const video = await createVideo(
        Buffer.from('this is not a video at all'),
      );
      const url = await storage.presignGetUrl(video.storage_key, 600);
      await expect(probe.probe(url)).rejects.toThrow(InvalidMediaError);
    });

    it('should not leak the presigned URL in error messages', async () => {
      const video = await createVideo(Buffer.from('garbage'));
      const url = await storage.presignGetUrl(video.storage_key, 600);
      await expect(probe.probe(url)).rejects.not.toThrow(/X-Amz-Signature/);
    });
  });

  describe('VideoProcessingService.process', () => {
    it('should turn a processing video into ready with duration, metadata and thumbnail', async () => {
      const video = await createVideo(sample);

      await processing.process(video.id);

      const saved = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: video.id });
      expect(saved.status).toBe(VideoStatus.READY);
      expect(saved.duration_seconds).toBeGreaterThan(5.5);
      expect(saved.metadata?.video_codec).toBe('h264');
      expect(saved.thumbnail_key).toBe(`videos/${video.id}/thumbnail.jpg`);

      const thumb = await storage.headObject(saved.thumbnail_key as string);
      expect(thumb.contentType).toBe('image/jpeg');
      expect(thumb.size).toBeGreaterThan(500);
    });

    it('should propagate the error and keep the video in processing for a retry', async () => {
      const video = await createVideo(Buffer.from('not a video'));

      await expect(processing.process(video.id)).rejects.toThrow(
        InvalidMediaError,
      );

      const saved = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: video.id });
      expect(saved.status).toBe(VideoStatus.PROCESSING);
      expect(saved.thumbnail_key).toBeNull();
    });

    it('should be idempotent: a video already ready is not reprocessed', async () => {
      const video = await createVideo(sample);
      await processing.process(video.id);
      const first = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: video.id });

      await expect(processing.process(video.id)).resolves.toBeUndefined();

      const second = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: video.id });
      expect(second.updated_at).toEqual(first.updated_at);
    });

    it('should ignore drafts (upload not completed yet)', async () => {
      const video = await createVideo(sample, VideoStatus.DRAFT);
      await processing.process(video.id);
      const saved = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: video.id });
      expect(saved.status).toBe(VideoStatus.DRAFT);
    });
  });
});
