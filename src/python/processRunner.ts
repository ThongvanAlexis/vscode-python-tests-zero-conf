import { spawn } from 'node:child_process';

/** The interpreter could not be started at all (missing file, wrong path). */
export class InterpreterNotFoundError extends Error {
  constructor(readonly executable: string) {
    super(`Python could not be started: ${executable}`);
  }
}

export interface ProcessOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** Standard output and standard error, decoded as UTF-8, as they come. */
  readonly onOutput?: (text: string) => void;
  readonly signal?: AbortSignal;
}

export interface ProcessResult {
  /** null when the process was killed. */
  readonly code: number | null;
  readonly cancelled: boolean;
  /** The last OUTPUT_TAIL characters of standard output and standard error. */
  readonly outputTail: string;
}

const OUTPUT_TAIL = 16_000;

/** Kills a process and every process it started (pytest-xdist workers, programs under test). */
export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, shell: false, stdio: 'ignore' });
    killer.on('error', () => undefined);
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
}

/**
 * Runs a program with an argument array, never through a shell: paths with spaces, quotes or
 * brackets need no escaping. Resolves when the process has exited; rejects only when it could not
 * start.
 */
export function runProcess(executable: string, args: readonly string[], options: ProcessOptions): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      resolve({ code: null, cancelled: true, outputTail: '' });
      return;
    }
    const child = spawn(executable, [...args], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let tail = '';
    let cancelled = false;
    const decoderOut = new TextDecoder('utf-8');
    const decoderErr = new TextDecoder('utf-8');
    const take = (text: string): void => {
      if (text === '') return;
      tail = (tail + text).slice(-OUTPUT_TAIL);
      options.onOutput?.(text);
    };
    child.stdout.on('data', (chunk: Buffer) => take(decoderOut.decode(chunk, { stream: true })));
    child.stderr.on('data', (chunk: Buffer) => take(decoderErr.decode(chunk, { stream: true })));
    const onAbort = (): void => {
      cancelled = true;
      if (child.pid !== undefined) killTree(child.pid);
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (error: NodeJS.ErrnoException) => {
      options.signal?.removeEventListener('abort', onAbort);
      reject(error.code === 'ENOENT' ? new InterpreterNotFoundError(executable) : error);
    });
    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', onAbort);
      take(decoderOut.decode());
      take(decoderErr.decode());
      resolve({ code, cancelled, outputTail: tail });
    });
  });
}
