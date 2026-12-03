/**
 * 端到端验收：拿线上订阅里的真实节点，起一个 Xray 进程，
 * 然后按用户实际用法去打 Gemini 接口 —— 证明「订阅里的节点确实能连 Gemini」，
 * 而不是只证明了「探测脚本说它们能」。
 *
 * 用 fake key 探 generativelanguage：400 API_KEY_INVALID = 地区放行，
 * 403 ACCESS_DENIED = 被墙，两者都不需要真 key。
 *
 * 用法：node test/e2e-gemini.mjs [--limit 5]
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpRequest } from '../src/http.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const BIN = path.join(ROOT, 'tools', 'xray.exe');
const arg = (k, d) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : d;
};
const LIMIT = Number(arg('limit', 5));
const BASE = 13700;

function log(...a) { console.log(...a); }

function waitPort(port, ms = 6000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(Date.now() - t0); });
      s.once('error', () => {
        s.destroy();
        if (Date.now() - t0 > ms) reject(new Error(`port ${port} 未就绪`));
        else setTimeout(tick, 80);
      });
    };
    tick();
  });
}

function configFor(vless, port) {
  const u = new URL(vless);
  const q = u.searchParams;
  const outbound = {
    protocol: 'vless',
    settings: { vnext: [{ address: u.hostname, port: Number(u.port || 443), users: [{ id: u.username, encryption: 'none' }] }] },
    streamSettings: {
      network: q.get('type') || 'ws',
      security: q.get('security') || 'tls',
      tlsSettings: { serverName: q.get('sni') || q.get('host') || u.hostname, allowInsecure: false },
      wsSettings: { path: q.get('path') || '/', headers: { Host: q.get('host') || u.hostname } },
    },
  };
  return {
    log: { loglevel: 'warning' },
    inbounds: [{ listen: '127.0.0.1', port, protocol: 'socks', settings: { udp: false } }],
    outbounds: [outbound, { protocol: 'freedom', tag: 'direct' }],
  };
}

const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'data.json'), 'utf8'));
const nodes = data.vless_nodes.slice(0, LIMIT);
const ATTEMPTS = Number(arg('attempts', 3));

// 单次失败不能判死：同一节点连测三次结果可以是 200 / 0 / ERR（隧道抖动是常态，
// 之前 60 节点扫描里就有 10 个「API 通但大页面抓不完」的）。所以每次新建一个 Xray
// 进程重试，任意一次成功就算通过，并把第几次成功记下来 —— 那条信息有用：
// 三次才成的节点，用户实际用起来也会时不时断一下。
async function probeOnce(n, port, cfgPath) {
  fs.writeFileSync(cfgPath, JSON.stringify(configFor(n.vless, port), null, 1), 'utf8');
  const child = spawn(BIN, ['run', '-c', cfgPath], { stdio: 'ignore', windowsHide: true });
  try {
    await waitPort(port, 8000);
    const t0 = Date.now();
    const r = await httpRequest(
      'https://generativelanguage.googleapis.com/v1beta/models?key=INVALIDKEY123',
      { proxy: { host: '127.0.0.1', port }, timeoutMs: 30000 }
    );
    const ms = Date.now() - t0;
    const body = r.body || '';
    if (r.status === 400 && /API_KEY_INVALID|API key not valid/i.test(body)) {
      return { ok: true, note: `400 API_KEY_INVALID → 地区放行 ${ms}ms` };
    }
    if (r.status === 403 && /ACCESS_DENIED|Permission denied/i.test(body)) {
      return { ok: false, blocked: true, note: `403 ACCESS_DENIED → 地区被封 ${ms}ms` };
    }
    return { ok: false, note: `${r.status} ${body.slice(0, 70)} ${ms}ms` };
  } catch (e) {
    return { ok: false, note: `ERR ${String(e.message).slice(0, 60)}` };
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 200));
  }
}

const results = [];
for (let i = 0; i < nodes.length; i++) {
  const n = nodes[i];
  const port = BASE + i;
  const cfgPath = path.join(ROOT, 'logs', `e2e-${i}.json`);
  let best = null;
  for (let a = 1; a <= ATTEMPTS; a++) {
    const r = await probeOnce(n, port, cfgPath);
    if (r.ok) { best = { ...r, attempt: a }; break; }
    best = { ...r, attempt: a };
    if (r.blocked) break; // 地区封禁是确定的，重试没意义
  }
  const suffix = best.ok && best.attempt > 1 ? `（第 ${best.attempt} 次才通）` : '';
  results.push({ name: n.name, ok: best.ok, note: best.note });
  log(`${best.ok ? '✓' : '✗'} ${String(n.name).padEnd(16)} ${best.note}${suffix}`);
}

const good = results.filter((r) => r.ok).length;
log(`\n${good}/${results.length} 个节点用真实订阅连上了 Gemini`);
if (good !== results.length) process.exitCode = 1;
