import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { env } from '../config/env.js';

/** Where photo files are kept. The bucket stays private: files are only ever read through the API, after a login check. */
interface Storage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  get(key: string): Promise<Readable>;
}

function s3Storage(bucket: string): Storage {
  const client = new S3Client({
    region: env.AWS_REGION,
    credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID!, secretAccessKey: env.AWS_SECRET_ACCESS_KEY! },
  });
  return {
    async put(Key, Body, ContentType) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key, Body, ContentType }));
    },
    async get(Key) {
      const res = await client.send(new GetObjectCommand({ Bucket: bucket, Key }));
      return res.Body as Readable;
    },
  };
}

/** Development and tests only: production requires S3 (see env.ts), because a server's own disk is wiped on every deploy. */
function diskStorage(dir: string): Storage {
  const root = path.resolve(dir);
  return {
    async put(key, body) {
      const file = path.join(root, key);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, body);
    },
    async get(key) {
      const stream = createReadStream(path.join(root, key));
      await new Promise<void>((resolve, reject) => stream.once('open', () => resolve()).once('error', reject));
      return stream;
    },
  };
}

export const storage: Storage = env.S3_BUCKET ? s3Storage(env.S3_BUCKET) : diskStorage(env.PHOTO_DIR);
