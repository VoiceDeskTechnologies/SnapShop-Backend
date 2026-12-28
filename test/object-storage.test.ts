import { buffer } from 'node:stream/consumers';
import { afterEach, expect, it, vi } from 'vitest';
import { createSupabaseStorage, getStoredObject, newStorageObjectKey } from '../src/object-storage.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('signs new uploads for the private Supabase bucket even with legacy Google configured', async () => {
  const key = newStorageObjectKey('stores/shop/image.jpg');
  vi.stubEnv('GOOGLE_CLOUD_STORAGE_BUCKET', 'legacy-media');
  vi.stubEnv('GOOGLE_CLOUD_CREDENTIALS_JSON', 'invalid if read');
  vi.stubEnv('SUPABASE_URL', 'https://project.example.test');
  vi.stubEnv('SUPABASE_STORAGE_SECRET_KEY', 'sb_secret_test');
  vi.stubEnv('SUPABASE_STORAGE_BUCKET', 'assets');
  const fetchStorage = vi.fn(async (input: string | URL, options?: RequestInit) => {
    expect(new Headers(options?.headers).get('apikey')).toBe('sb_secret_test');
    expect(new Headers(options?.headers).has('authorization')).toBe(false);
    const { pathname } = new URL(input);
    if (pathname === '/storage/v1/bucket/assets') return Response.json({ id: 'assets', public: false });
    if (pathname === `/storage/v1/object/info/assets/${key}`) return Response.json({ size: 12, content_type: 'image/jpeg' });
    expect(pathname).toBe(`/storage/v1/object/upload/sign/assets/${key}`);
    expect(new Headers(options?.headers).get('x-upsert')).not.toBe('true');
    return Response.json({ url: `/object/upload/sign/assets/${key}?token=upload-token` });
  });
  vi.stubGlobal('fetch', fetchStorage);

  const { getSupabaseStorage } = await import('../src/object-storage.js');
  const storage = getSupabaseStorage()!;
  expect(await storage.signUpload(key)).toBe(`https://project.example.test/storage/v1/object/upload/sign/assets/${key}?token=upload-token`);
  expect(await getStoredObject(key)?.metadata()).toEqual({ size: 12, contentType: 'image/jpeg' });
  expect(fetchStorage).toHaveBeenCalledTimes(3);
});

it('streams requested bytes and signs private attachments as downloads', async () => {
  const fetchStorage = vi.fn(async (input: string | URL, options?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === '/storage/v1/bucket/assets') return Response.json({ id: 'assets', public: false });
    if (url.pathname.startsWith('/storage/v1/object/sign/')) return Response.json({
      signedURL: '/object/sign/assets/support/file?token=download-token',
    });
    expect(url.pathname).toBe('/storage/v1/object/authenticated/assets/support/file');
    expect(new Headers(options?.headers).get('range')).toBe('bytes=2-4');
    return new Response('234', { status: 206, headers: { 'Content-Range': 'bytes 2-4/10' } });
  });
  vi.stubGlobal('fetch', fetchStorage);
  const file = createSupabaseStorage('https://project.example.test', 'sb_secret_test', 'assets').file('support/file');
  expect(new URL(await file.signDownload(300, true)).searchParams.has('download')).toBe(true);
  expect((await buffer(await file.openRead({ start: 2, end: 4 }))).toString()).toBe('234');
});

it('refuses to sign uploads for a public bucket', async () => {
  const fetchStorage = vi.fn(async () => Response.json({ id: 'assets', public: true }));
  vi.stubGlobal('fetch', fetchStorage);
  const storage = createSupabaseStorage('https://project.example.test', 'sb_secret_test', 'assets');
  await expect(storage.signUpload('supabase/support/file')).rejects.toThrow('private Supabase bucket');
  expect(fetchStorage).toHaveBeenCalledTimes(1);
});
