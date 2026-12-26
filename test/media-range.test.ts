import { expect, it } from 'vitest';
import { mediaRange } from '../src/media-range.js';

it('calculates inclusive media byte ranges', () => {
  expect(mediaRange('bytes=0-1', 100)).toEqual({ start: 0, end: 1 });
  expect(mediaRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
  expect(mediaRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
  expect(mediaRange('bytes=50-200', 100)).toEqual({ start: 50, end: 99 });
});

it.each(['bytes=-', 'bytes=-0', 'bytes=100-', 'bytes=5-3', 'bytes=1-3,7-9', 'bytes=1e3-'])('rejects %s', header => {
  expect(mediaRange(header, 100)).toBeNull();
});
