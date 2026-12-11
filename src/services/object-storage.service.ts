import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import env from '../config/env';
import logger from '../lib/logger';

export interface StoredObjectRef {
  bucket: string;
  key: string;
  sizeBytes: number;
  sha256: string;
  mimeType: string;
}

/**
 * Private R2/S3-compatible Object Storage service with AWS Signature V4
 * and local filesystem fallback for development/test environments.
 * Never exposes public URLs.
 */
export class ObjectStorageService {
  private readonly bucket: string;
  private readonly localDir: string;
  private readonly memoryStore = new Map<string, { buffer: Buffer; mimeType: string }>();

  constructor() {
    this.bucket = env.S3_BUCKET || 'kms-documents';
    this.localDir = path.resolve(process.cwd(), env.LOCAL_OBJECT_STORAGE_DIR || '.kms-storage');
  }

  private isS3Configured(): boolean {
    return Boolean(
      (env.OBJECT_STORAGE_PROVIDER === 's3' || env.OBJECT_STORAGE_PROVIDER === 'r2') &&
        env.S3_ENDPOINT &&
        env.S3_ACCESS_KEY_ID &&
        env.S3_SECRET_ACCESS_KEY
    );
  }

  buildObjectKey(
    workspaceId: string | null,
    knowledgeBaseId: string,
    documentId: string,
    versionNumber: number,
    fileName: string
  ): string {
    const tenantPrefix = workspaceId ? `workspaces/${workspaceId}` : 'platform';
    const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
    return `${tenantPrefix}/kb/${knowledgeBaseId}/docs/${documentId}/v${versionNumber}/${safeName}`;
  }

  async putObject(
    key: string,
    buffer: Buffer,
    mimeType = 'application/octet-stream'
  ): Promise<StoredObjectRef> {
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');

    if (this.isS3Configured()) {
      await this.s3Request('PUT', key, buffer, mimeType);
    } else if (env.NODE_ENV === 'test') {
      this.memoryStore.set(key, { buffer, mimeType });
    } else {
      const fullPath = path.resolve(this.localDir, key);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, buffer);
    }

    return {
      bucket: this.bucket,
      key,
      sizeBytes: buffer.length,
      sha256,
      mimeType,
    };
  }

  async getObject(key: string): Promise<Buffer> {
    if (this.isS3Configured()) {
      const res = await this.s3Request('GET', key);
      const arr = await res.arrayBuffer();
      return Buffer.from(arr);
    }

    if (env.NODE_ENV === 'test') {
      const entry = this.memoryStore.get(key);
      if (!entry) {
        throw new Error(`Object not found in test storage: ${key}`);
      }
      return entry.buffer;
    }

    const fullPath = path.resolve(this.localDir, key);
    return fs.readFile(fullPath);
  }

  async deleteObject(key: string): Promise<void> {
    if (this.isS3Configured()) {
      await this.s3Request('DELETE', key);
      return;
    }

    if (env.NODE_ENV === 'test') {
      this.memoryStore.delete(key);
      return;
    }

    const fullPath = path.resolve(this.localDir, key);
    try {
      await fs.unlink(fullPath);
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        logger.warn(`Failed to delete local object '${key}': ${err.message}`);
      }
    }
  }

  async exists(key: string): Promise<boolean> {
    if (this.isS3Configured()) {
      try {
        await this.s3Request('HEAD', key);
        return true;
      } catch {
        return false;
      }
    }

    if (env.NODE_ENV === 'test') {
      return this.memoryStore.has(key);
    }

    const fullPath = path.resolve(this.localDir, key);
    try {
      await fs.access(fullPath);
      return true;
    } catch {
      return false;
    }
  }

  private async s3Request(
    method: 'PUT' | 'GET' | 'DELETE' | 'HEAD',
    key: string,
    body?: Buffer,
    contentType?: string
  ): Promise<Response> {
    const endpoint = env.S3_ENDPOINT.replace(/\/$/, '');
    const url = new URL(`${endpoint}/${this.bucket}/${key}`);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const region = env.S3_REGION || 'auto';
    const service = 's3';

    const payloadHash = crypto
      .createHash('sha256')
      .update(body || Buffer.alloc(0))
      .digest('hex');

    const headers: Record<string, string> = {
      host: url.host,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
    };
    if (contentType) {
      headers['content-type'] = contentType;
    }

    const sortedHeaderKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedHeaderKeys.map((k) => `${k}:${headers[k]}\n`).join('');
    const signedHeaders = sortedHeaderKeys.join(';');

    const canonicalRequest = [
      method,
      url.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
    ].join('\n');

    const hmac = (k: Buffer | string, data: string) =>
      crypto.createHmac('sha256', k).update(data).digest();

    const kDate = hmac(`AWS4${env.S3_SECRET_ACCESS_KEY}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, service);
    const kSigning = hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    headers.Authorization = `AWS4-HMAC-SHA256 Credential=${env.S3_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const res = await fetch(url.toString(), {
      method,
      headers,
      body: body ? new Uint8Array(body) : undefined,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`S3/R2 ${method} ${key} failed (${res.status}): ${errText}`);
    }

    return res;
  }
}

export const objectStorageService = new ObjectStorageService();
export default objectStorageService;
