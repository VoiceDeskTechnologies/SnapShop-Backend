import { Readable } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { StorageClient } from '@supabase/storage-js';
import { getGoogleStorage } from './google-storage.js';

const supabasePrefix = 'supabase/';
type ByteRange = { start: number; end: number };
type ObjectMetadata = { size: number | string | undefined; contentType: string | undefined };
type WriteOptions = { contentType: string; cacheControl?: string };

interface StoredObject {
  metadata(): Promise<ObjectMetadata>;
  signDownload(seconds: number, asAttachment?: boolean): Promise<string>;
  openRead(range?: ByteRange): Promise<Readable>;
  replace(bytes: Buffer, options: WriteOptions): Promise<void>;
  remove(): Promise<void>;
}

let cached: { url: string; key: string; bucketName: string; storage: ReturnType<typeof createSupabaseStorage> } | undefined;

export function createSupabaseStorage(url: string, key: string, bucketName: string) {
  const endpoint = url.replace(/\/+$/, '') + '/storage/v1';
  const headers: Record<string, string> = { apikey: key };
  if (!key.startsWith('sb_')) headers.Authorization = `Bearer ${key}`;
  const client = new StorageClient(endpoint, headers);
  const bucket = client.from(bucketName);
  let check: Promise<void> | undefined;

  function requirePrivateBucket() {
    check ??= client.getBucket(bucketName).then(({ data, error }) => {
      if (error) throw error;
      if (data.public) throw new Error('KwikPages Storage requires a private Supabase bucket.');
    }).catch((error: unknown) => {
      check = undefined;
      throw error;
    });
    return check;
  }

  return {
    client, bucket, bucketName, requirePrivateBucket,
    async signUpload(objectKey: string) {
      await requirePrivateBucket();
      const { data, error } = await bucket.createSignedUploadUrl(objectKey);
      if (error) throw error;
      return data.signedUrl;
    },
    file(objectKey: string): StoredObject {
      return {
        async metadata() {
          await requirePrivateBucket();
          const { data, error } = await bucket.info(objectKey);
          if (error) throw error;
          return { size: data.size, contentType: data.contentType };
        },
        async signDownload(seconds, asAttachment) {
          await requirePrivateBucket();
          const { data, error } = await bucket.createSignedUrl(objectKey, seconds, { download: asAttachment });
          if (error) throw error;
          return data.signedUrl;
        },
        async openRead(range) {
          await requirePrivateBucket();
          const path = [bucketName, ...objectKey.split('/')].map(encodeURIComponent).join('/');
          const response = await fetch(`${endpoint}/object/authenticated/${path}`, {
            headers: { ...headers, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) },
            redirect: 'error',
          });
          if (!response.body || response.status !== (range ? 206 : 200) ||
            (range && !response.headers.get('content-range')?.startsWith(`bytes ${range.start}-${range.end}/`))) {
            await response.body?.cancel();
            throw Object.assign(new Error('Supabase Storage could not read the requested object.'), {
              statusCode: response.status === 404 ? 404 : 502,
            });
          }
          // Node's fetch returns a native web stream. The DOM and Node declarations differ.
          return Readable.fromWeb(response.body as unknown as NodeReadableStream<Uint8Array>);
        },
        async replace(bytes, options) {
          await requirePrivateBucket();
          const { error } = await bucket.update(objectKey, bytes, options);
          if (error) throw error;
        },
        async remove() {
          await requirePrivateBucket();
          const { error } = await bucket.remove([objectKey]);
          if (error) throw error;
        },
      };
    },
  };
}

export function getSupabaseStorage() {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_STORAGE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const bucketName = process.env.SUPABASE_STORAGE_BUCKET?.trim() || 'snapshop-assets';
  if (!url || !key) return null;
  if (cached?.url === url && cached.key === key && cached.bucketName === bucketName) return cached.storage;
  const storage = createSupabaseStorage(url, key, bucketName);
  cached = { url, key, bucketName, storage };
  return storage;
}

export function newStorageObjectKey(path: string) {
  return supabasePrefix + path;
}

export function getStoredObject(objectKey: string): StoredObject | null {
  // Legacy rows keep their original keys. After copying them, removing the Google
  // bucket configuration makes those same keys resolve in Supabase.
  const google = objectKey.startsWith(supabasePrefix) ? null : getGoogleStorage();
  if (!google) return getSupabaseStorage()?.file(objectKey) ?? null;
  const file = google.bucket.file(objectKey);
  return {
    async metadata() {
      const [metadata] = await file.getMetadata();
      return { size: metadata.size, contentType: metadata.contentType };
    },
    async signDownload(seconds, asAttachment) {
      const [url] = await file.getSignedUrl({
        action: 'read', version: 'v4', expires: Date.now() + seconds * 1000,
        ...(asAttachment ? { responseDisposition: 'attachment', responseType: 'application/octet-stream' } : {}),
      });
      return url;
    },
    async openRead(range) {
      return file.createReadStream(range);
    },
    async replace(bytes, { contentType, cacheControl }) {
      await file.save(bytes, { resumable: false, metadata: {
        contentType, ...(cacheControl ? { cacheControl: `max-age=${cacheControl}` } : {}),
      } });
    },
    async remove() {
      await file.delete({ ignoreNotFound: true });
    },
  };
}
