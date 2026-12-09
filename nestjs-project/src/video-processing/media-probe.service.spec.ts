import { MediaProbeService } from './media-probe.service';

describe('MediaProbeService (pure logic)', () => {
  const service = new MediaProbeService();

  describe('thumbnailSecond', () => {
    it('should use 0 for clips of 1 second or less', () => {
      expect(service.thumbnailSecond(0.5)).toBe(0);
      expect(service.thumbnailSecond(1)).toBe(0);
    });

    it('should use at least 1 second for short clips', () => {
      expect(service.thumbnailSecond(5)).toBe(1);
    });

    it('should use 10% of the duration for long videos', () => {
      expect(service.thumbnailSecond(100)).toBeCloseTo(10);
      expect(service.thumbnailSecond(3600)).toBeCloseTo(360);
    });

    it('should never seek past the end of the video', () => {
      expect(service.thumbnailSecond(1.05)).toBeLessThan(1.05);
    });
  });
});
