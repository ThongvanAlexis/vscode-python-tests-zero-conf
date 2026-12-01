import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { JsonLinesDecoder } from '../core/jsonLines';

/**
 * A file the Python helpers append events to, one JSON object per line, read while they run.
 * Lives in the extension's storage folder, never in the project.
 */
export class ReportFile<T> {
  private offset = 0;
  private readonly decoder = new JsonLinesDecoder<T>();
  private reading: Promise<T[]> = Promise.resolve([]);

  private constructor(readonly path: string) {}

  /** Creates an empty report file in `dir` (created if needed). */
  static async create<T>(dir: string, prefix: string): Promise<ReportFile<T>> {
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${prefix}-${process.pid}-${randomBytes(6).toString('hex')}.jsonl`);
    await fs.writeFile(file, '');
    return new ReportFile<T>(file);
  }

  /** The events appended since the last call. Calls are queued, so no event is read twice. */
  readNew(): Promise<T[]> {
    this.reading = this.reading.then(() => this.read());
    return this.reading;
  }

  /** The events left, the last line included even without its newline. Call once the writer has exited. */
  async readEnd(): Promise<T[]> {
    const events = await this.readNew();
    return [...events, ...this.decoder.end()];
  }

  private async read(): Promise<T[]> {
    let handle: fs.FileHandle | undefined;
    try {
      handle = await fs.open(this.path, 'r');
      const { size } = await handle.stat();
      if (size <= this.offset) return [];
      const buffer = Buffer.alloc(size - this.offset);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, this.offset);
      this.offset += bytesRead;
      return this.decoder.push(buffer.subarray(0, bytesRead));
    } catch {
      return [];
    } finally {
      await handle?.close();
    }
  }

  async dispose(): Promise<void> {
    await this.reading.catch(() => undefined);
    await fs.rm(this.path, { force: true }).catch(() => undefined);
  }
}

/** Writes a JSON file for a helper to read (a selection), returns its path. */
export async function writeJsonFile(dir: string, prefix: string, value: unknown): Promise<string> {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${prefix}-${process.pid}-${randomBytes(6).toString('hex')}.json`);
  await fs.writeFile(file, JSON.stringify(value), 'utf8');
  return file;
}

/** Removes report and selection files left by an earlier session (a crash, a killed window). */
export async function removeStaleFiles(dir: string, olderThanMs: number): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  const limit = Date.now() - olderThanMs;
  await Promise.all(
    names
      .filter((name) => name.endsWith('.jsonl') || name.endsWith('.json'))
      .map(async (name) => {
        const file = path.join(dir, name);
        try {
          if ((await fs.stat(file)).mtimeMs < limit) await fs.rm(file, { force: true });
        } catch {
          // gone, or in use
        }
      }),
  );
}
