import { Job } from 'bullmq';
import type { ProcessVideoJobData } from '../videos/video-processing.queue';
import { VideosService } from '../videos/videos.service';
import { VideoProcessingService } from './video-processing.service';
import { VideoProcessor } from './video.processor';

function makeJob(attemptsMade: number, attempts = 3): Job<ProcessVideoJobData> {
  return {
    data: { videoId: 'video-1' },
    attemptsMade,
    opts: { attempts },
  } as unknown as Job<ProcessVideoJobData>;
}

describe('VideoProcessor', () => {
  let processing: { process: jest.Mock };
  let videos: { markFailed: jest.Mock };
  let processor: VideoProcessor;

  beforeEach(() => {
    processing = { process: jest.fn().mockResolvedValue(undefined) };
    videos = { markFailed: jest.fn().mockResolvedValue(undefined) };
    processor = new VideoProcessor(
      processing as unknown as VideoProcessingService,
      videos as unknown as VideosService,
    );
  });

  it('should delegate the job to the processing service', async () => {
    await processor.process(makeJob(0));
    expect(processing.process).toHaveBeenCalledWith('video-1');
  });

  it('should let the error propagate so BullMQ can retry', async () => {
    processing.process.mockRejectedValue(new Error('boom'));
    await expect(processor.process(makeJob(0))).rejects.toThrow('boom');
  });

  it('should NOT mark failed while retries remain', async () => {
    await processor.onFailed(makeJob(1), new Error('boom'));
    await processor.onFailed(makeJob(2), new Error('boom'));
    expect(videos.markFailed).not.toHaveBeenCalled();
  });

  it('should mark failed after the last attempt', async () => {
    await processor.onFailed(makeJob(3), new Error('ffprobe failed'));
    expect(videos.markFailed).toHaveBeenCalledWith('video-1', 'ffprobe failed');
  });

  it('should not throw if marking failed itself fails (background context)', async () => {
    videos.markFailed.mockRejectedValue(new Error('db down'));
    await expect(
      processor.onFailed(makeJob(3), new Error('boom')),
    ).resolves.toBeUndefined();
  });

  it('should ignore failed events without a job', async () => {
    await processor.onFailed(undefined, new Error('x'));
    expect(videos.markFailed).not.toHaveBeenCalled();
  });
});
