import { sanitizeRangeHeader } from './range.util';

describe('sanitizeRangeHeader', () => {
  it.each([
    ['bytes=0-99', 'bytes=0-99'],
    ['bytes=100-', 'bytes=100-'],
    ['bytes=-500', 'bytes=-500'],
    ['  bytes=0-1  ', 'bytes=0-1'],
  ])('should accept the single range %p', (input, expected) => {
    expect(sanitizeRangeHeader(input)).toBe(expected);
  });

  it.each([
    undefined,
    '',
    'bytes=',
    'bytes=-',
    'bytes=0-1,5-9', // multi-range não suportado → resposta completa
    'items=0-1',
    'bytes=a-b',
    'bytes=0-1; rm -rf /',
  ])('should ignore the invalid header %p', (input) => {
    expect(sanitizeRangeHeader(input)).toBeUndefined();
  });
});
