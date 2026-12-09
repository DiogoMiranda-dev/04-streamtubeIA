import { StorageService } from '../storage/storage.service';
import { VideoStatus } from '../videos/entities/video-status.enum';
import { VideosService } from '../videos/videos.service';
import { MediaProbeService } from './media-probe.service';
import { VideoProcessingService } from './video-processing.service';

describe('VideoProcessingService (orchestration)', () => {
  let videos: { findById: jest.Mock; markReady: jest.Mock };
  let storage: { presignGetUrl: jest.Mock; putObject: jest.Mock };
  let probe: {
    probe: jest.Mock;
    generateThumbnail: jest.Mock;
    thumbnailSecond: jest.Mock;
  };
  let service: VideoProcessingService;

  beforeEach(() => {
    videos = { findById: jest.fn(), markReady: jest.fn() };
    storage = {
      presignGetUrl: jest.fn().mockResolvedValue('http://minio/signed'),
      putObject: jest.fn(),
    };
    probe = {
      probe: jest
        .fn()
        .mockResolvedValue({ durationSeconds: 20, metadata: { width: 1 } }),
      generateThumbnail: jest.fn().mockResolvedValue(Buffer.from('jpg')),
      thumbnailSecond: jest.fn().mockReturnValue(2),
    };
    service = new VideoProcessingService(
      videos as unknown as VideosService,
      storage as unknown as StorageService,
      probe as unknown as MediaProbeService,
    );
  });

  it.each([VideoStatus.DRAFT, VideoStatus.READY, VideoStatus.FAILED])(
    'should skip (idempotency) a video in status %s',
    async (status) => {
      videos.findById.mockResolvedValue({ id: 'v', status });
      await service.process('v');
      expect(probe.probe).not.toHaveBeenCalled();
      expect(videos.markReady).not.toHaveBeenCalled();
    },
  );

  it('should skip a video that no longer exists', async () => {
    videos.findById.mockResolvedValue(null);
    await service.process('v');
    expect(probe.probe).not.toHaveBeenCalled();
  });

  it('should probe, upload the thumbnail and mark the video ready', async () => {
    videos.findById.mockResolvedValue({
      id: 'v',
      status: VideoStatus.PROCESSING,
      storage_key: 'videos/v/original',
    });

    await service.process('v');

    expect(probe.probe).toHaveBeenCalledWith('http://minio/signed');
    expect(probe.generateThumbnail).toHaveBeenCalledWith(
      'http://minio/signed',
      2,
    );
    expect(storage.putObject).toHaveBeenCalledWith(
      'videos/v/thumbnail.jpg',
      Buffer.from('jpg'),
      'image/jpeg',
    );
    expect(videos.markReady).toHaveBeenCalledWith('v', {
      durationSeconds: 20,
      metadata: { width: 1 },
      thumbnailKey: 'videos/v/thumbnail.jpg',
    });
  });

  it('should propagate probe errors without marking ready', async () => {
    videos.findById.mockResolvedValue({
      id: 'v',
      status: VideoStatus.PROCESSING,
      storage_key: 'k',
    });
    probe.probe.mockRejectedValue(new Error('not a video'));
    await expect(service.process('v')).rejects.toThrow('not a video');
    expect(videos.markReady).not.toHaveBeenCalled();
  });
});
