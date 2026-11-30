import fs from 'fs';
import path from 'path';
import os from 'os';
import http from 'http';
import { spawn } from 'child_process';

/** Drop only synthetic readyState responses; pass the real BiDi protocol through. */
export async function stalledReadinessProxy(endpoint: string, options: { stallReadiness?: boolean, stallSubscription?: boolean, rejectDownloadConfiguration?: boolean, downloadEnd?: 'missing-path' | 'canceled' } = {}) {
  const { ws, wsServer } = require('playwright-core/lib/utilsBundle');
  type Socket = { on(event: string, listener: (data: Buffer) => void): void; send(data: Buffer | string): void; terminate(): void };
  const sockets = new Set<Socket>();
  const server = new wsServer({ host: '127.0.0.1', port: 0 });
  let stalled = 0;
  let activations = 0;
  let sessionEnds = 0;
  let downloadConfigurations = 0;
  server.on('connection', (client: Socket) => {
    const upstream: Socket = new ws(endpoint);
    sockets.add(client); sockets.add(upstream);
    const blocked = new Set<number>(), queued: Buffer[] = [];
    let ready = false;
    upstream.on('open', () => { ready = true; for (const data of queued) upstream.send(data.toString()); });
    client.on('message', data => {
      const message = JSON.parse(data.toString());
      if (message.method === 'browsingContext.activate') activations++;
      if (message.method === 'session.end') sessionEnds++;
      if (message.method === 'browser.setDownloadBehavior') {
        downloadConfigurations++;
        if (options.rejectDownloadConfiguration) {
          client.send(JSON.stringify({ id: message.id, type: 'error', error: 'unknown error', message: "TypeError: can't access property originAttributes, bc is null" }));
          return;
        }
      }
      if (options.stallSubscription && message.method === 'session.subscribe') { stalled++; return; }
      if (options.stallReadiness !== false && message.method === 'script.evaluate' && message.params.expression === 'document.readyState') { blocked.add(message.id); stalled++; }
      if (ready) upstream.send(data.toString()); else queued.push(data);
    });
    upstream.on('message', data => {
      const message = JSON.parse(data.toString());
      if (blocked.has(message.id)) return;
      if (message.method === 'browsingContext.downloadEnd' && options.downloadEnd) {
        delete message.params.filepath;
        if (options.downloadEnd === 'canceled') message.params.status = 'canceled';
        client.send(JSON.stringify(message));
      } else client.send(data.toString());
    });
    client.on('close', () => upstream.terminate());
    upstream.on('error', () => client.terminate());
  });
  await new Promise<void>(resolve => server.once('listening', resolve));
  return {
    endpoint: `ws://127.0.0.1:${server.address().port}/session`, stalled: () => stalled, activations: () => activations, sessionEnds: () => sessionEnds, downloadConfigurations: () => downloadConfigurations,
    stop: async () => { for (const socket of sockets) socket.terminate(); await new Promise<void>(resolve => server.close(resolve)); },
  };
}

/** Launch only a disposable stock Firefox; hide the user's browser directories. */
export async function firefoxFixture(root: string, options: { headed?: boolean } = {}) {
  fs.mkdirSync(path.join(root, 'profile'), { recursive: true });
  const defaultDownloads = path.join(root, 'default-downloads');
  fs.mkdirSync(defaultDownloads, { recursive: true });
  fs.writeFileSync(path.join(root, 'profile', 'user.js'), `user_pref("browser.aboutwelcome.enabled", false);\nuser_pref("browser.startup.homepage_override.mstone", "ignore");\nuser_pref("browser.shell.checkDefaultBrowser", false);\nuser_pref("browser.download.dir", ${JSON.stringify(defaultDownloads)});\nuser_pref("browser.download.folderList", 2);\nuser_pref("browser.download.useDownloadDir", true);\nuser_pref("browser.helperApps.neverAsk.saveToDisk", "application/octet-stream");\n`);
  let loads = 0;
  const server = http.createServer((request, response) => {
    if (request.url === '/attachment') {
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="fixture.txt"' });
      response.end('synthetic attachment\n');
      return;
    }
    if (request.url === '/') loads++;
    response.setHeader('content-type', 'text/html');
    response.end(request.url === '/frame' ? '<button onclick="this.textContent=event.isTrusted">Frame click</button>' : `<!doctype html><title>Existing fixture</title>
      <script>window.sentinel=Math.random()</script>
      <button onclick="document.querySelector('output').textContent=event.isTrusted">Trusted click</button><output>unset</output>
      <iframe src="/frame"></iframe><input type="file" aria-label="Upload">
      <button onclick="alert('fixture dialog')">Dialog</button>
      <a href="/popup" target="_blank">Popup</a><a href="/attachment" download>Download</a>`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Fixture address unavailable');
  const url = `http://127.0.0.1:${address.port}/`;
  const command = ['bwrap', '--die-with-parent', '--ro-bind', '/', '/', '--bind', path.dirname(root), path.dirname(root), '--bind', '/tmp', '/tmp', '--proc', '/proc', '--dev-bind', '/dev', '/dev', '--tmpfs', path.join(os.homedir(), '.cache'), '--tmpfs', path.join(os.homedir(), '.config'), '--tmpfs', path.join(os.homedir(), '.mozilla'), '/usr/bin/firefox', ...(options.headed ? [] : ['--headless']), '--no-remote', '--remote-debugging-port=0', '--profile', path.join(root, 'profile'), url];
  if (options.headed) command.unshift('xvfb-run', '-a');
  const child = spawn(command[0], command.slice(1), { detached: !!options.headed, env: { ...process.env, ...(options.headed ? { MOZ_ENABLE_WAYLAND: '0', GDK_BACKEND: 'x11' } : {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = async () => {
    if (options.headed && child.pid && child.exitCode === null) process.kill(-child.pid, 'SIGTERM');
    else child.kill('SIGTERM');
    if (child.exitCode === null) await new Promise<void>(resolve => child.once('exit', () => resolve()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  try {
    const endpoint = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Disposable Firefox startup timed out')), 20000);
      let logs = '';
      const collect = (data: Buffer) => {
        logs += data.toString();
        const match = logs.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
        if (match) { clearTimeout(timer); resolve(`${match[1]}/session`); }
      };
      child.stdout?.on('data', collect);
      child.stderr?.on('data', collect);
      child.once('error', reject);
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Firefox exited ${code}: ${logs}`)); });
    });
    while (!loads) await new Promise(resolve => setTimeout(resolve, 50));
    return { endpoint, url, stop, defaultDownloads, loads: () => loads, running: () => child.exitCode === null };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** Native BiDi check without Playwright's download configuration. Synthetic only. */
export async function downloadWithBrowserDefaults(endpoint: string, url: string) {
  const socket = new WebSocket(endpoint);
  let sequence = 0;
  const pending = new Map<number, {resolve: (value: Record<string, unknown>) => void, reject: (error: Error) => void}>();
  let completed: (value: unknown) => void = () => {};
  const download = new Promise(resolve => { completed = resolve; });
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'browsingContext.downloadEnd') completed(message.params);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.type === 'error') waiter.reject(new Error(message.message));
    else waiter.resolve(message.result);
  });
  const command = (method: string, params: Record<string, unknown> = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    socket.send(JSON.stringify({ id, method, params }));
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('Native fixture socket failed')), { once: true });
    });
    await command('session.new', { capabilities: {} });
    await command('session.subscribe', { events: ['browsingContext.downloadEnd'] });
    const tree = await command('browsingContext.getTree');
    const contexts = tree.contexts as Array<{context: string, url: string}>;
    const context = contexts.find(item => item.url === url);
    if (!context) throw new Error('Preexisting fixture context missing');
    await command('script.evaluate', { expression: 'document.querySelector("a[download]").click()', target: { context: context.context }, awaitPromise: false });
    return await Promise.race([download, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Native default download timed out')), 10000); })]);
  } finally {
    clearTimeout(timer);
    if (socket.readyState === WebSocket.OPEN) await command('session.end');
    socket.close();
  }
}
