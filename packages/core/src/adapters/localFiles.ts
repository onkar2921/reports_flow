/**
 * Local-disk file store for development. Its "signed" download links mimic S3 presigned URLs:
 * an HMAC-signed token that carries the file key and an expiry time, served by the API.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { dirname, join, normalize, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { FileStore } from '../ports.js';

export class LocalFileStore implements FileStore {
  private readonly root: string;

  constructor(
    root: string,
    private readonly publicBaseUrl: string,
    private readonly secret: string,
    private readonly clock: () => Date = () => new Date(),
  ) {
    this.root = resolve(root);
  }

  private path(key: string) {
    const full = resolve(this.root, normalize(key));
    if (!full.startsWith(this.root)) throw new Error('Invalid file key');
    return full;
  }

  async putStream(key: string, body: Readable, _contentType?: string) {
    const target = this.path(key);
    await mkdir(dirname(target), { recursive: true });
    await pipeline(body, createWriteStream(target));
  }

  async *readLines(key: string): AsyncIterable<string> {
    const lines = createInterface({ input: createReadStream(this.path(key)), crlfDelay: Infinity });
    for await (const line of lines) yield line;
  }

  async exists(key: string) {
    try {
      await access(this.path(key));
      return true;
    } catch {
      return false;
    }
  }

  private sign(payload: string) {
    return createHmac('sha256', this.secret).update(payload).digest('base64url');
  }

  async signedDownloadUrl(key: string, ttlSeconds: number, downloadName: string) {
    const expires = Math.floor(this.clock().getTime() / 1000) + ttlSeconds;
    const payload = Buffer.from(JSON.stringify({ key, expires, name: downloadName })).toString('base64url');
    return `${this.publicBaseUrl}/local-files/${payload}.${this.sign(payload)}`;
  }

  /** Check a token from a download link. Returns the file to send, or undefined if forged or expired. */
  verify(token: string): { path: string; name: string } | undefined {
    const [payload, signature] = token.split('.');
    if (!payload || !signature) return undefined;
    const expected = Buffer.from(this.sign(payload));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
    const { key, expires, name } = JSON.parse(Buffer.from(payload, 'base64url').toString()) as { key: string; expires: number; name: string };
    if (expires < Math.floor(this.clock().getTime() / 1000)) return undefined;
    return { path: this.path(key), name };
  }

  get rootDir() {
    return join(this.root);
  }
}
