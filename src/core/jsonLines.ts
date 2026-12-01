import { StringDecoder } from 'node:string_decoder';

/**
 * Turns chunks of a JSON-lines stream into objects. A line cut between two chunks, even in the
 * middle of a UTF-8 character, waits for the rest. Lines that are not JSON are skipped.
 */
export class JsonLinesDecoder<T = unknown> {
  private readonly decoder = new StringDecoder('utf8');
  private pending = '';

  push(chunk: Buffer | string): T[] {
    this.pending += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const lines = this.pending.split('\n');
    this.pending = lines.pop() ?? '';
    return parseLines(lines);
  }

  /** Whatever is left once the stream has ended (a last line without a newline). */
  end(): T[] {
    const rest = this.pending + this.decoder.end();
    this.pending = '';
    return parseLines([rest]);
  }
}

function parseLines<T>(lines: readonly string[]): T[] {
  const out: T[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line === '') continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // A torn write cannot happen (one write per line, flushed), so this is not ours: skip it.
    }
  }
  return out;
}
