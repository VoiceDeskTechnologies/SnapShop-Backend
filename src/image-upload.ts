import sharp from 'sharp';
import { z } from 'zod';

const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_IMAGE_BASE64 = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);
export const imageUploadSchema = z.object({
  data: z.string().min(1).max(MAX_IMAGE_BASE64).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/),
  alt: z.string().trim().max(160),
});

export class InvalidImageError extends Error {
  constructor(cause?: unknown) {
    super('Invalid image', { cause });
  }
}

export async function processImage(data: string): Promise<Buffer> {
  const original = Buffer.from(data, 'base64');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const valid = original.subarray(0, 8).equals(png)
    || (original.length >= 3 && original[0] === 0xff && original[1] === 0xd8 && original[2] === 0xff)
    || (original.length >= 12 && original.toString('ascii', 0, 4) === 'RIFF' && original.toString('ascii', 8, 12) === 'WEBP');
  if (original.length > MAX_IMAGE_BYTES || !valid) throw new InvalidImageError();
  try {
    return await sharp(original, { failOn: 'error', limitInputPixels: 16_000_000 })
      .rotate().resize({ width: 1600, height: 1600, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 86 }).toBuffer();
  } catch (error) {
    throw new InvalidImageError(error);
  }
}
