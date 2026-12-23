import { Storage, type StorageOptions } from '@google-cloud/storage';

let cached: { bucketName: string; storage: Storage } | null = null;

export function getGoogleStorage() {
  const bucketName = process.env.GOOGLE_CLOUD_STORAGE_BUCKET?.trim();
  if (!bucketName) return null;
  if (cached?.bucketName === bucketName) return { bucketName, storage: cached.storage, bucket: cached.storage.bucket(bucketName) };
  let options: StorageOptions = {};
  const projectId = process.env.GOOGLE_CLOUD_PROJECT_ID?.trim();
  if (projectId) options.projectId = projectId;
  const credentialsJson = process.env.GOOGLE_CLOUD_CREDENTIALS_JSON?.trim();
  if (credentialsJson) {
    try {
      options.credentials = JSON.parse(credentialsJson) as StorageOptions['credentials'];
    } catch {
      throw new Error('GOOGLE_CLOUD_CREDENTIALS_JSON must contain valid service account JSON.');
    }
  }
  const storage = new Storage(options);
  cached = { bucketName, storage };
  return { bucketName, storage, bucket: storage.bucket(bucketName) };
}
