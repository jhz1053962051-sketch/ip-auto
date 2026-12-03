/**
 * 入口体检：固定一个已知能用的节点，只换入口，看哪个入口当前是好的。
 *
 * 背景：订阅里每个节点会被轮流分配一个入口（EDGE_HOSTS 轮转），而入口决定请求落到
 * 哪个 Cloudflare colo。入口池里的域名备份组（cdn.ctn32.us.kg 等）实测落 LAX，
 * 端到端比 HKG 慢 0.5~1.5 倍且抖动大 —— 一旦轮到它们，节点就时通时不通。
 *
 * 所以「节点能连 Gemini」这件事，其实有两个变量：节点本身 + 轮到哪个入口。
 * 之前 e2e 里 21 个节点挂了 5 个，挂的全是分配到了域名入口或 104.26.0.x 的。
 *
 * 用法：node test/entry-health.mjs [--rounds 2]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpRequest } from '../src/http.mjs';
import { EDGE_HOSTS_ALL as EDGE_HOSTS } from '../src/edges.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'tools', 'xray.exe');
const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const ROUNDS = Number(arg('rounds', 2));
const PORT = 13850;

const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data.json'), 'utf8'));
// 用最快的那个节点当「探针节点」，它的真身不换，只换入口
const probe = data.vless_nodes[0];
const u0 = new URL(probe.vless);
const WORKER_HOST = u0.searchParams.get('host');

function waitPort(port, ms = 6000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(Date.now() - t0); });
      s.once('error', () => {
        s.destroy();
        if (Date.now() - t0 > ms) reject(new Error('port not ready'));
        else setTimeout(tick, 80);
      });
    };
    tick();
  });
}

function configFor(entry, port) {
  const [host, portStr] = entry.split(':');
  return {
    log: { loglevel: 'warning' },
    inbounds: [{ listen: '127.0.0.1', port, protocol: 'socks', settings: { udp: false } }],
    outbounds: [
      {
        protocol: 'vless',
        settings: { vnext: [{ address: host, port: Number(portStr || 443), users: [{ id: u0.username, encryption: 'none' }] }] },
        streamSettings: {
          network: 'ws',
          security: 'tls',
          tlsSettings: { serverName: WORKER_HOST, allowInsecure: false },
          wsSettings: { path: u0.searchParams.get('path'), headers: { Host: WORKER_HOST } },
        },
      },
      { protocol: 'freedom', tag: 'direct' },
    ],
  };
}

console.log(`探针节点：${probe.name}（真身 ${probe.real}），Worker=${WORKER_HOST}，入口 ${EDGE_HOSTS.length} 个\n`);

const rows = [];
for (const entry of EDGE_HOSTS) {
  const cfgPath = path.join(ROOT, 'logs', `entry-${entry.replace(/[.:]/g, '_')}.json`);
  fs.writeFileSync(cfgPath, JSON.stringify(configFor(entry, PORT), null, 1), 'utf8');
  let ok = 0;
  let sum = 0;
  let lastErr = '';
  for (let r = 0; r < ROUNDS; r++) {
    const child = spawn(BIN, ['run', '-c', cfgPath], { stdio: 'ignore', windowsHide: true });
    try {
      await waitPort(PORT, 7000);
      const t0 = Date.now();
      const res = await httpRequest('https://generativelanguage.googleapis.com/v1beta/models?key=INVALIDKEY123', {
        proxy: { host: '127.0.0.1', port: PORT },
        timeoutMs: 25000,
      });
      const ms = Date.now() - t0;
      if (res.status === 400 && /API_KEY_INVALID/i.test(res.body || '')) { ok++; sum += ms; }
      else lastErr = `HTTP ${res.status}`;
    } catch (e) {
      lastErr = String(e.message).slice(0, 40);
    } finally {
      child.kill();
      await new Promise((r2) => setTimeout(r2, 200));
    }
  }
  const avg = ok ? Math.round(sum / ok) : null;
  rows.push({ entry, ok, avg, lastErr });
  console.log(`${ok === ROUNDS ? '✓' : ok ? '~' : '✗'} ${entry.padEnd(22)} ${ok}/${ROUNDS} ${avg ? avg + 'ms' : lastErr}`);
}

const good = rows.filter((r) => r.ok === ROUNDS).map((r) => r.entry);
console.log(`\n完全健康 ${good.length}/${rows.length}：${good.join(' ')}`);
fs.writeFileSync(path.join(ROOT, 'logs', 'entry-health.json'), JSON.stringify(rows, null, 1), 'utf8');
