// Local filesystem blob store for Docker / Node.js deployments.
// Keeps full raw .eml messages and draft attachment uploads on disk under DATA_DIR/blobs.
import { mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import type { BlobStore } from './index';

const MAX_LOCAL_BYTES = 50 * 1024 * 1024; // 50 MB per message/attachment

export class LocalBlobStore implements BlobStore {
  readonly kind = 'r2' as const;
  readonly maxBytes = MAX_LOCAL_BYTES;
  private readonly root: string;

  constructor(rootDir: string) {
    this.root = resolve(rootDir);
  }

  private pathFor(key: string): string {
    const clean = key.replace(/^\/+/, '').replace(/\.\.+/g, '_');
    const full = resolve(this.root, clean);
    if (full !== this.root && !full.startsWith(this.root + sep)) {
      throw new Error(`Invalid blob key: ${key}`);
    }
    return full;
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    if (data.byteLength > this.maxBytes) {
      throw new Error(`Blob exceeds local store limit (${data.byteLength} bytes)`);
    }
    const target = this.pathFor(key);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }

  async get(key: string): Promise<Uint8Array | null> {
    try {
      const buf = await readFile(this.pathFor(key));
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw e;
    }
  }

  async getRange(key: string, offset: number, length: number): Promise<Uint8Array | null> {
    if (length <= 0) return new Uint8Array(0);
    let fh;
    try {
      fh = await open(this.pathFor(key), 'r');
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, offset);
      return new Uint8Array(buf.buffer, buf.byteOffset, bytesRead);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw e;
    } finally {
      await fh?.close().catch(() => undefined);
    }
  }

  async delete(keys: string[]): Promise<void> {
    for (const k of keys) {
      try {
        await unlink(this.pathFor(k));
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw e;
      }
    }
  }
}
