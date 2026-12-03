import fs from 'node:fs';
import path from 'node:path';
import { httpRequest } from '../src/http.mjs';

const SITE = 'https://jhz1053962051-sketch.github.io/ip-auto';
const EDGE = '104.26.1.10';

function log(...a) { console.log(...a); }

async function get(url, extra = {}) {
  const r = await httpRequest(url, {
    connectIp: extra.connectIp || undefined,
    headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache', ...(extra.headers || {}) },
    timeoutMs: 30000,
  });
  return r;
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  log(`${ok ? '✓' : '✗'} ${name} — ${detail}`);
}

const idx = await get(`${SITE}/`);
check('index.html 200', idx.status === 200, `${idx.status} ${idx.body.length}B`);
check('有 Gemini 列', idx.body.includes('Gemini'), '表头/说明条');
check('有「可连 Gemini」统计', idx.body.includes('可连 Gemini'), '统计卡');
check('有欺诈分列', idx.body.includes('欺诈分'), '表头');

const dj = JSON.parse((await get(`${SITE}/data.json`)).body);
log('stats:', JSON.stringify({
  nodes: dj.stats.success,
  gem_ok: dj.stats.gem_ok,
  gem_blocked: dj.stats.gem_blocked,
  gem_scan_measured: dj.stats.gem_scan_measured,
  fraud_median: dj.stats.fraud_median,
  fraud_dirty: dj.stats.fraud_dirty,
  fraud_cut: dj.stats.fraud_cut,
  real_median: dj.stats.real_ms_median,
  real_min: dj.stats.real_ms_min,
}));
check('节点全部 gem=ok', dj.available.every((n) => n.gem === 'ok'), `${dj.available.length} 个`);
check('节点欺诈分全 ≤49', dj.available.every((n) => !Number.isFinite(n.fraud) ? false : n.fraud <= 49), '硬门槛生效');
check('vless_nodes 数量一致', dj.vless_nodes.length === dj.available.length, `${dj.vless_nodes.length} vs ${dj.available.length}`);

const sub = await get(`${SITE}/sub`, { connectIp: EDGE, headers: { 'User-Agent': 'v2rayN/6.31' } });
let body = sub.body.trim();
if (!body.includes('vless://')) {
  try { body = Buffer.from(body, 'base64').toString('utf8'); } catch {}
}
const lines = body.split('\n').filter((l) => l.includes('vless://'));
check('/sub 条数与页面一致', lines.length === dj.available.length, `${lines.length} vs ${dj.available.length}`);
check('/sub 是合法 vless', lines.every((l) => l.startsWith('vless://')), `首条 ${lines[0]?.slice(0, 40)}`);

const bad = results.filter((r) => !r.ok);
log(`\n${results.length - bad.length}/${results.length} 通过`);
if (bad.length) process.exitCode = 1;
