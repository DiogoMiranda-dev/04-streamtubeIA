import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Readable } from 'stream';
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
import { StorageRangeError, StorageService } from '../storage/storage.service';
import { Video } from './entities/video.entity';
import { VideoStatus } from './entities/video-status.enum';
import { VIDEO_PROCESSING_QUEUE } from './video-processing.queue';
import { VideosService } from './videos.service';

const MAX = 10 * 1024 ** 3;
const PART = 64 * 1024 ** 2;

function makeVideo(overrides: Partial<Video> = {}): Video {
  return {
    id: 'video-1',
    public_id: 'AbCdEfGhIjK',
    channel_id: 'channel-1',
    title: 'My video',
    original_file_name: 'my video.mp4',
    content_type: 'video/mp4',
    file_size_bytes: 3 * PART,
    status: VideoStatus.DRAFT,
    storage_key: 'videos/video-1/original',
    thumbnail_key: null,
    upload_id: 'upload-1',
    duration_seconds: null,
    metadata: null,
    failure_reason: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  } as Video;
}

describe('VideosService', () => {
  let service: VideosService;
  let repo: Record<string, jest.Mock>;
  let queue: { add: jest.Mock };
  let channels: { findByUserId: jest.Mock };
  let storage: Record<string, jest.Mock>;

  beforeEach(async () => {
    repo = {
      findOneBy: jest.fn(),
      findOneByOrFail: jest.fn(),
      save: jest.fn((v: unknown) => Promise.resolve(v)),
      create: jest.fn((v: unknown) => v),
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn(),
    };
    queue = { add: jest.fn().mockResolvedValue({}) };
    channels = {
      findByUserId: jest.fn().mockResolvedValue({ id: 'channel-1' }),
    };
    storage = {
      createMultipartUpload: jest.fn().mockResolvedValue('upload-1'),
      presignUploadPart: jest.fn((_k: string, _u: string, n: number) =>
        Promise.resolve(`https://s3/part/${n}`),
      ),
      completeMultipartUpload: jest.fn(),
      abortMultipartUpload: jest.fn(),
      headObject: jest.fn().mockResolvedValue({ size: 3 * PART }),
      getObjectStream: jest.fn(),
    };

    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: repo },
        { provide: getQueueToken(VIDEO_PROCESSING_QUEUE), useValue: queue },
        { provide: ChannelsService, useValue: channels },
        { provide: StorageService, useValue: storage },
        {
          provide: videoConfig.KEY,
          useValue: {
            maxSizeBytes: MAX,
            uploadPartSizeBytes: PART,
            processingAttempts: 3,
            processingBackoffMs: 5000,
          },
        },
      ],
    }).compile();
    service = module.get(VideosService);
  });

  describe('initiateUpload', () => {
    const dto = {
      file_name: 'holiday.final.mp4',
      content_type: 'video/mp4',
      file_size_bytes: 3 * PART - 1,
    };

    it('should pre-register a draft and open the multipart upload', async () => {
      const result = await service.initiateUpload('user-1', dto);

      expect(repo.save).toHaveBeenCalledWith(
        expect.objectContaining({
          channel_id: 'channel-1',
          status: VideoStatus.DRAFT,
          title: 'holiday.final',
          storage_key: expect.stringMatching(
            /^videos\/[0-9a-f-]{36}\/original$/,
          ) as string,
          public_id: expect.stringMatching(/^[A-Za-z0-9_-]{11}$/) as string,
        }),
      );
      expect(storage.createMultipartUpload).toHaveBeenCalled();
      expect(repo.update).toHaveBeenCalledWith(
        { id: result.video_id },
        { upload_id: 'upload-1' },
      );
      expect(result).toEqual(
        expect.objectContaining({
          status: VideoStatus.DRAFT,
          part_size_bytes: PART,
          part_count: 3,
        }),
      );
    });

    it('should reject a user without a channel', async () => {
      channels.findByUserId.mockResolvedValue(null);
      await expect(service.initiateUpload('user-1', dto)).rejects.toThrow(
        ChannelNotFoundException,
      );
    });

    it('should reject files above the 10GiB limit before touching storage', async () => {
      await expect(
        service.initiateUpload('user-1', { ...dto, file_size_bytes: MAX + 1 }),
      ).rejects.toThrow(VideoTooLargeException);
      expect(repo.save).not.toHaveBeenCalled();
      expect(storage.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('should accept exactly 10GiB (160 parts of 64MiB)', async () => {
      const result = await service.initiateUpload('user-1', {
        ...dto,
        file_size_bytes: MAX,
      });
      expect(result.part_count).toBe(160);
    });

    it('should remove the draft when the storage refuses the multipart upload', async () => {
      storage.createMultipartUpload.mockRejectedValue(
        new Error('storage down'),
      );
      await expect(service.initiateUpload('user-1', dto)).rejects.toThrow(
        'storage down',
      );
      expect(repo.delete).toHaveBeenCalledWith({
        id: expect.any(String) as string,
      });
    });
  });

  describe('ownership', () => {
    it('should answer 404 for an unknown video', async () => {
      repo.findOneBy.mockResolvedValue(null);
      await expect(service.getOwned('user-1', 'x')).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it('should deny a user that does not own the video', async () => {
      repo.findOneBy.mockResolvedValue(makeVideo({ channel_id: 'other' }));
      await expect(service.getOwned('user-1', 'video-1')).rejects.toThrow(
        VideoAccessDeniedException,
      );
    });
  });

  describe('signParts', () => {
    it('should presign each requested part', async () => {
      repo.findOneBy.mockResolvedValue(makeVideo());
      const result = await service.signParts('user-1', 'video-1', [1, 3]);
      expect(result.parts).toEqual([
        { part_number: 1, url: 'https://s3/part/1' },
        { part_number: 3, url: 'https://s3/part/3' },
      ]);
    });

    it('should reject a part number beyond the part count', async () => {
      repo.findOneBy.mockResolvedValue(makeVideo());
      await expect(service.signParts('user-1', 'video-1', [4])).rejects.toThrow(
        InvalidUploadPartsException,
      );
    });

    it('should reject when the video is no longer a draft', async () => {
      repo.findOneBy.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSING, upload_id: null }),
      );
      await expect(service.signParts('user-1', 'video-1', [1])).rejects.toThrow(
        VideoInvalidStateException,
      );
    });
  });

  describe('completeUpload', () => {
    const parts = [1, 2, 3].map((n) => ({ part_number: n, etag: `"e${n}"` }));

    beforeEach(() => {
      repo.findOneBy.mockResolvedValue(makeVideo());
      repo.findOneByOrFail.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSING, upload_id: null }),
      );
    });

    it('should assemble the parts, move to processing and enqueue the job', async () => {
      const result = await service.completeUpload('user-1', 'video-1', {
        parts,
      });

      expect(storage.completeMultipartUpload).toHaveBeenCalledWith(
        'videos/video-1/original',
        'upload-1',
        parts,
      );
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'video-1', status: VideoStatus.DRAFT },
        expect.objectContaining({
          status: VideoStatus.PROCESSING,
          upload_id: null,
        }),
      );
      expect(queue.add).toHaveBeenCalledWith(
        'process-video',
        { videoId: 'video-1' },
        expect.objectContaining({
          jobId: 'process-video-video-1',
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
        }),
      );
      expect(result.status).toBe(VideoStatus.PROCESSING);
    });

    it('should require every part exactly once', async () => {
      await expect(
        service.completeUpload('user-1', 'video-1', {
          parts: parts.slice(0, 2),
        }),
      ).rejects.toThrow(InvalidUploadPartsException);
      await expect(
        service.completeUpload('user-1', 'video-1', {
          parts: [parts[0], parts[0], parts[2]],
        }),
      ).rejects.toThrow(InvalidUploadPartsException);
      expect(storage.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('should translate storage part errors into a domain error', async () => {
      storage.completeMultipartUpload.mockRejectedValue(
        Object.assign(new Error('bad etag'), { name: 'InvalidPart' }),
      );
      await expect(
        service.completeUpload('user-1', 'video-1', { parts }),
      ).rejects.toThrow(InvalidUploadPartsException);
    });

    it('should reject (and mark failed) when the real object exceeds the limit', async () => {
      storage.headObject.mockResolvedValue({ size: MAX + 1 });
      await expect(
        service.completeUpload('user-1', 'video-1', { parts }),
      ).rejects.toThrow(VideoTooLargeException);
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'video-1', status: VideoStatus.DRAFT },
        expect.objectContaining({ status: VideoStatus.FAILED }),
      );
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('should mark the video failed when the job cannot be enqueued', async () => {
      queue.add.mockRejectedValue(new Error('redis down'));
      await expect(
        service.completeUpload('user-1', 'video-1', { parts }),
      ).rejects.toThrow('redis down');
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'video-1', status: VideoStatus.PROCESSING },
        expect.objectContaining({ status: VideoStatus.FAILED }),
      );
    });

    it('should not complete twice (atomic transition lost the race)', async () => {
      repo.update.mockResolvedValue({ affected: 0 });
      repo.findOneBy
        .mockResolvedValueOnce(makeVideo())
        .mockResolvedValueOnce(makeVideo({ status: VideoStatus.PROCESSING }));
      await expect(
        service.completeUpload('user-1', 'video-1', { parts }),
      ).rejects.toThrow(VideoInvalidStateException);
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('abortUpload', () => {
    it('should abort the multipart and delete the draft', async () => {
      repo.findOneBy.mockResolvedValue(makeVideo());
      await service.abortUpload('user-1', 'video-1');
      expect(storage.abortMultipartUpload).toHaveBeenCalledWith(
        'videos/video-1/original',
        'upload-1',
      );
      expect(repo.delete).toHaveBeenCalledWith({ id: 'video-1' });
    });
  });

  describe('reprocess', () => {
    it('should re-enqueue a failed video', async () => {
      repo.findOneBy.mockResolvedValue(
        makeVideo({ status: VideoStatus.FAILED, upload_id: null }),
      );
      repo.findOneByOrFail.mockResolvedValue(
        makeVideo({ status: VideoStatus.PROCESSING, upload_id: null }),
      );
      await service.reprocess('user-1', 'video-1');
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'video-1', status: VideoStatus.FAILED },
        expect.objectContaining({ status: VideoStatus.PROCESSING }),
      );
      expect(queue.add).toHaveBeenCalled();
    });

    it('should refuse to reprocess a video that is not failed', async () => {
      repo.findOneBy.mockResolvedValue(
        makeVideo({ status: VideoStatus.READY }),
      );
      repo.update.mockResolvedValue({ affected: 0 });
      await expect(service.reprocess('user-1', 'video-1')).rejects.toThrow(
        VideoInvalidStateException,
      );
    });
  });

  describe('worker transitions', () => {
    it('markReady should store duration, metadata and thumbnail', async () => {
      repo.findOneByOrFail.mockResolvedValue(makeVideo());
      const metadata = { container: 'mov' } as never;
      await service.markReady('video-1', {
        durationSeconds: 12.5,
        metadata,
        thumbnailKey: 'videos/video-1/thumbnail.jpg',
      });
      expect(repo.update).toHaveBeenCalledWith(
        { id: 'video-1', status: VideoStatus.PROCESSING },
        expect.objectContaining({
          status: VideoStatus.READY,
          duration_seconds: 12.5,
          thumbnail_key: 'videos/video-1/thumbnail.jpg',
        }),
      );
    });

    it('markFailed should store a truncated reason', async () => {
      repo.findOneByOrFail.mockResolvedValue(makeVideo());
      await service.markFailed('video-1', 'x'.repeat(5000));
      const [, patch] = repo.update.mock.calls[0] as [
        unknown,
        { failure_reason: string },
      ];
      expect(patch.failure_reason).toHaveLength(2000);
    });
  });

  describe('delivery', () => {
    const ready = makeVideo({
      status: VideoStatus.READY,
      thumbnail_key: 'videos/video-1/thumbnail.jpg',
      upload_id: null,
    });

    function streamOf(extra: object = {}) {
      return {
        body: Readable.from(['abc']),
        contentType: 'video/mp4',
        contentLength: 3,
        contentRange: undefined,
        partial: false,
        ...extra,
      };
    }

    it('should answer 404 for an unknown public id', async () => {
      repo.findOneBy.mockResolvedValue(null);
      await expect(service.streamVideo('nope', undefined)).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it('should not serve a video that is not ready', async () => {
      repo.findOneBy.mockResolvedValue(makeVideo());
      await expect(
        service.streamVideo('AbCdEfGhIjK', undefined),
      ).rejects.toThrow(VideoNotReadyException);
    });

    it('should stream the whole file with 200 when no Range is sent', async () => {
      repo.findOneBy.mockResolvedValue(ready);
      storage.getObjectStream.mockResolvedValue(streamOf());
      const result = await service.streamVideo('AbCdEfGhIjK', undefined);
      expect(storage.getObjectStream).toHaveBeenCalledWith(
        'videos/video-1/original',
        undefined,
      );
      expect(result.status).toBe(200);
      expect(result.headers['Accept-Ranges']).toBe('bytes');
    });

    it('should answer 206 with Content-Range for a valid Range', async () => {
      repo.findOneBy.mockResolvedValue(ready);
      storage.getObjectStream.mockResolvedValue(
        streamOf({ contentRange: 'bytes 0-2/100', partial: true }),
      );
      const result = await service.streamVideo('AbCdEfGhIjK', 'bytes=0-2');
      expect(storage.getObjectStream).toHaveBeenCalledWith(
        'videos/video-1/original',
        'bytes=0-2',
      );
      expect(result.status).toBe(206);
      expect(result.headers['Content-Range']).toBe('bytes 0-2/100');
    });

    it('should ignore a malformed Range and serve the full file', async () => {
      repo.findOneBy.mockResolvedValue(ready);
      storage.getObjectStream.mockResolvedValue(streamOf());
      await service.streamVideo('AbCdEfGhIjK', 'bytes=0-1,5-9');
      expect(storage.getObjectStream).toHaveBeenCalledWith(
        'videos/video-1/original',
        undefined,
      );
    });

    it('should map an unsatisfiable range to 416', async () => {
      repo.findOneBy.mockResolvedValue(ready);
      storage.getObjectStream.mockRejectedValue(new StorageRangeError('x'));
      await expect(
        service.streamVideo('AbCdEfGhIjK', 'bytes=999999-'),
      ).rejects.toThrow(RangeNotSatisfiableException);
    });

    it('should add a safe attachment header on download', async () => {
      repo.findOneBy.mockResolvedValue(
        makeVideo({ ...ready, original_file_name: 'férias "2026".mp4' }),
      );
      storage.getObjectStream.mockResolvedValue(streamOf());
      const result = await service.downloadVideo('AbCdEfGhIjK', undefined);
      expect(result.headers['Content-Disposition']).toBe(
        `attachment; filename="f_rias _2026_.mp4"; filename*=UTF-8''${encodeURIComponent('férias "2026".mp4')}`,
      );
    });

    it('should serve the thumbnail as JPEG', async () => {
      repo.findOneBy.mockResolvedValue(ready);
      storage.getObjectStream.mockResolvedValue(
        streamOf({ contentType: undefined }),
      );
      const result = await service.getThumbnail('AbCdEfGhIjK');
      expect(storage.getObjectStream).toHaveBeenCalledWith(
        'videos/video-1/thumbnail.jpg',
        undefined,
      );
      expect(result.headers['Content-Type']).toBe('image/jpeg');
    });

    it('should answer 404 when a ready video has no thumbnail', async () => {
      repo.findOneBy.mockResolvedValue({ ...ready, thumbnail_key: null });
      await expect(service.getThumbnail('AbCdEfGhIjK')).rejects.toThrow(
        VideoNotFoundException,
      );
    });
  });

  describe('toResponse', () => {
    it('should expose delivery URLs only for ready videos', () => {
      expect(service.toResponse(makeVideo()).stream_url).toBeNull();
      const ready = service.toResponse(
        makeVideo({ status: VideoStatus.READY, thumbnail_key: 'k' }),
      );
      expect(ready.stream_url).toBe('/videos/AbCdEfGhIjK/stream');
      expect(ready.download_url).toBe('/videos/AbCdEfGhIjK/download');
      expect(ready.thumbnail_url).toBe('/videos/AbCdEfGhIjK/thumbnail');
    });
  });
});
