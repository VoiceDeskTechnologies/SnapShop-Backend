import { createHash } from 'node:crypto';
import type { Readable } from 'node:stream';
import { sql } from 'kysely';
import { createDb } from './db/index.js';
import { getGoogleStorage } from './google-storage.js';
import { getSupabaseStorage, newStorageObjectKey } from './object-storage.js';

function notFound(error: unknown) {
  return typeof error === 'object' && error !== null &&
    (('statusCode' in error && String(error.statusCode) === '404') ||
      ('status' in error && Number(error.status) === 404));
}

async function checksum(stream: Readable) {
  const hash = createHash('sha256');
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

async function run() {
  const mode = process.argv[2];
  if (mode !== 'setup' && mode !== 'migrate') throw new Error('Choose storage:setup or storage:migrate.');
  const destination = getSupabaseStorage();
  if (!destination) throw new Error('Set SUPABASE_URL and SUPABASE_STORAGE_SECRET_KEY first.');

  if (mode === 'setup') {
    const { error } = await destination.client.getBucket(destination.bucketName);
    if (error) {
      if (!notFound(error)) throw error;
      const { error: createError } = await destination.client.createBucket(destination.bucketName, { public: false });
      if (createError) throw createError;
    }
    await destination.requirePrivateBucket();
    process.stdout.write(`Private bucket ready: ${destination.bucketName}\n`);
    return;
  }

  const google = getGoogleStorage();
  if (!google || !process.env.DATABASE_URL) {
    throw new Error('Set GOOGLE_CLOUD_STORAGE_BUCKET, Google credentials and DATABASE_URL before copying legacy objects.');
  }
  await destination.requirePrivateBucket();
  const db = createDb(process.env.DATABASE_URL);
  try {
    const { rows } = await sql<{ object_key: string }>`
      select object_key from product_images where object_key is not null and status = 'ready'
      union select object_key from product_variant_images where object_key is not null
      union select object_key from product_assets where status = 'ready'
      union select object_key from storefront_media_assets where status = 'ready'
      union select object_key from platform_support_attachments where status = 'ready'
    `.execute(db);
    let verified = 0;
    let failures = 0;
    for (const { object_key: key } of rows) {
      if (key.startsWith(newStorageObjectKey(''))) continue;
      try {
        const source = google.bucket.file(key);
        const [metadata] = await source.getMetadata();
        const contentType = metadata.contentType ?? 'application/octet-stream';
        const { data: existing, error } = await destination.bucket.info(key);
        if (error && !notFound(error)) throw error;
        if (!existing) {
          const stream = source.createReadStream({ decompress: false });
          try {
            const { error: uploadError } = await destination.bucket.upload(key, stream, {
              upsert: false,
              duplex: 'half',
              contentType,
              contentEncoding: metadata.contentEncoding,
              cacheControl: metadata.cacheControl?.match(/(?:^|,\s*)max-age=(\d+)/)?.[1],
              headers: metadata.size === undefined ? undefined : { 'content-length': String(metadata.size) },
            });
            if (uploadError) throw uploadError;
          } finally {
            stream.destroy();
          }
        }

        const target = destination.file(key);
        const copied = await target.metadata();
        if (Number(copied.size) !== Number(metadata.size) || copied.contentType !== contentType) {
          throw new Error('Object metadata differs between storage providers.');
        }
        const sourceHash = await checksum(source.createReadStream());
        const destinationHash = await checksum(await target.openRead());
        if (sourceHash !== destinationHash) throw new Error('Object contents differ between storage providers.');
        verified += 1;
      } catch (error) {
        failures += 1;
        const message = error instanceof Error ? error.message : 'Storage operation failed.';
        process.stderr.write(`Could not verify ${key}: ${message}\n`);
      }
    }
    process.stdout.write(`Verified ${verified} legacy objects in Supabase Storage. ${failures} failed.\n`);
    if (failures) process.exitCode = 1;
  } finally {
    await db.destroy();
  }
}

void run().catch((error: unknown) => {
  process.stderr.write((error instanceof Error ? error.message : 'Storage maintenance failed.') + '\n');
  process.exitCode = 1;
});
