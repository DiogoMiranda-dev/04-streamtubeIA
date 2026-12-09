import { ALLOWED_TRANSITIONS, VideoStatus } from './video-status.enum';

describe('Video status lifecycle', () => {
  it('should allow draft → processing and draft → failed only', () => {
    expect(ALLOWED_TRANSITIONS[VideoStatus.DRAFT]).toEqual([
      VideoStatus.PROCESSING,
      VideoStatus.FAILED,
    ]);
  });

  it('should allow processing → ready | failed only', () => {
    expect(ALLOWED_TRANSITIONS[VideoStatus.PROCESSING]).toEqual([
      VideoStatus.READY,
      VideoStatus.FAILED,
    ]);
  });

  it('should make ready terminal', () => {
    expect(ALLOWED_TRANSITIONS[VideoStatus.READY]).toEqual([]);
  });

  it('should allow failed → processing (reprocess) only', () => {
    expect(ALLOWED_TRANSITIONS[VideoStatus.FAILED]).toEqual([
      VideoStatus.PROCESSING,
    ]);
  });

  it('should define transitions for every status', () => {
    for (const status of Object.values(VideoStatus)) {
      expect(ALLOWED_TRANSITIONS[status]).toBeDefined();
    }
  });
});
