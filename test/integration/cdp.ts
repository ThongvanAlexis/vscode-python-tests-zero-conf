/**
 * A small Chrome DevTools Protocol client for the VS Code window under test (started with
 * --remote-debugging-port). It sends real mouse and key events to that window only: the mouse
 * pointer of the machine does not move and other applications receive nothing. Used to check what
 * unit tests cannot: the explorer's context menu.
 */
import * as fs from 'node:fs';

interface Target {
  readonly type: string;
  readonly url: string;
  readonly title: string;
  readonly webSocketDebuggerUrl: string;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

export class Cdp {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message: string } };
      if (message.id === undefined) return;
      const pending = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) pending?.reject(new Error(message.error.message));
      else pending?.resolve(message.result);
    });
  }

  /** Connects to the workbench page whose window title contains `titlePart`. */
  static async connect(port: number, titlePart: string): Promise<Cdp> {
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Target[];
    const page =
      targets.find((t) => t.type === 'page' && t.url.includes('workbench') && t.title.includes(titlePart)) ??
      targets.find((t) => t.type === 'page' && t.url.includes('workbench'));
    if (!page) throw new Error(`no VS Code window on port ${port}`);
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve());
      socket.addEventListener('error', () => reject(new Error('cannot connect to the DevTools port')));
    });
    return new Cdp(socket);
  }

  send<T>(method: string, params: object = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  /** Evaluates `expression` in the workbench page and returns its JSON value. */
  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.send<{ result: { value: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
    });
    if (result.exceptionDetails) throw new Error(`page error: ${JSON.stringify(result.exceptionDetails)}`);
    return result.result.value;
  }

  async move(p: Point): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'none' });
  }

  /** Presses and releases a mouse button `count` times, as a single, double or triple click. */
  async click(p: Point, count = 1, button: 'left' | 'right' = 'left'): Promise<void> {
    await this.move(p);
    for (let clickCount = 1; clickCount <= count; clickCount++) {
      const base = { x: p.x, y: p.y, button, clickCount, buttons: button === 'left' ? 1 : 2 };
      await this.send('Input.dispatchMouseEvent', { ...base, type: 'mousePressed' });
      await this.send('Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', buttons: 0 });
    }
  }

  async key(key: 'Escape' | 'Enter'): Promise<void> {
    const code = { Escape: 27, Enter: 13 }[key];
    const base = { key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code };
    await this.send('Input.dispatchKeyEvent', { ...base, type: 'rawKeyDown' });
    await this.send('Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
  }

  async screenshot(file: string): Promise<void> {
    const shot = await this.send<{ data: string }>('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
  }

  close(): void {
    this.socket.close();
  }
}
