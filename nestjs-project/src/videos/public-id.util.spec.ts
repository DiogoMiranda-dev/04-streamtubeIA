import { generatePublicId } from './public-id.util';

describe('generatePublicId', () => {
  it('should return 11 URL-safe base64url characters', () => {
    for (let i = 0; i < 50; i++) {
      expect(generatePublicId()).toMatch(/^[A-Za-z0-9_-]{11}$/);
    }
  });

  it('should not collide in a large sample', () => {
    const ids = new Set(Array.from({ length: 20000 }, generatePublicId));
    expect(ids.size).toBe(20000);
  });
});
