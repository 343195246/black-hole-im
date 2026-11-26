import {
  DeleteObjectCommand, GetObjectCommand, ListObjectVersionsCommand, PutObjectCommand, S3Client, S3ServiceException,
} from '@aws-sdk/client-s3';
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { fail, unavailable } from './core.js';
import type { Settings } from './service-probes.js';

export class MediaStore {
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(settings: Settings, credential: string) {
    const endpoint = URL.parse(settings.endpoint);
    const allowed = (process.env.IM_SERVICE_CONFIG_TEST_DESTINATIONS || '').toLowerCase().split(',').map(item => item.trim());
    const port = endpoint?.port || (endpoint?.protocol === 'https:' ? '443' : '80');
    if (!endpoint || !['https:', 'http:'].includes(endpoint.protocol) ||
        !allowed.includes(endpoint.hostname.toLowerCase() + ':' + port) || !credential) throw unavailable();
    this.bucket = settings.bucket;
    this.client = new S3Client({
      endpoint: endpoint.origin, region: settings.region, forcePathStyle: true, maxAttempts: 1,
      credentials: { accessKeyId: settings.access_key_id, secretAccessKey: credential },
      requestChecksumCalculation: 'WHEN_REQUIRED',
    });
  }

  async upload(key: string, path: string, size: number) {
    const body = createReadStream(path);
    try {
      const { VersionId } = await this.client.send(new PutObjectCommand({
        Bucket: this.bucket, Key: key, Body: body, ContentLength: size, ContentType: 'application/octet-stream',
      }), { abortSignal: AbortSignal.timeout(90_000) });
      if (!VersionId || VersionId === 'null') throw unavailable();
      return VersionId;
    } catch {
      throw unavailable();
    } finally {
      body.destroy();
      this.client.destroy();
    }
  }

  async read(key: string, version: string, contentRange?: string) {
    try {
      const result = await this.client.send(new GetObjectCommand({
        Bucket: this.bucket, Key: key, VersionId: version,
        ...(contentRange ? { Range: 'bytes=' + contentRange.slice(6).split('/')[0] } : {}),
      }), { abortSignal: AbortSignal.timeout(90_000) });
      const body = result.Body;
      if (!(body instanceof Readable) || result.VersionId !== version ||
          (contentRange && result.ContentRange !== contentRange)) {
        if (body instanceof Readable) body.destroy();
        throw unavailable();
      }
      body.once('close', () => this.client.destroy());
      return { body, length: result.ContentLength };
    } catch (error) {
      this.client.destroy();
      if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) {
        throw fail(404, 'RESOURCE_NOT_FOUND', 'The object version is unavailable.');
      }
      throw unavailable();
    }
  }

  async removeUnbound(key: string) {
    const signal = AbortSignal.timeout(30_000);
    try {
      const versions = await this.client.send(new ListObjectVersionsCommand({
        Bucket: this.bucket, Prefix: key, MaxKeys: 100,
      }), { abortSignal: signal });
      for (const entry of [...(versions.Versions ?? []), ...(versions.DeleteMarkers ?? [])]) {
        if (entry.Key === key && entry.VersionId) {
          await this.client.send(new DeleteObjectCommand({
            Bucket: this.bucket, Key: key, VersionId: entry.VersionId,
          }), { abortSignal: signal });
        }
      }
      return !versions.IsTruncated;
    } finally {
      this.client.destroy();
    }
  }
}
