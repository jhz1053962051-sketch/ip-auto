#!/usr/bin/env node
/**
 * 用真实客户端（Xray + 订阅里那条 vless 链接）逐节点验一遍 Gemini，把验不过的摘掉。
 *
 * ## 为什么要有这一步，而不是信 data.json 里的 gem 字段
 * `gem` 是 `src/gemini.mjs` 经**本机 socks 直连探针**得出的，它证明的是「隧道 + 地区放行」。
 * 但用户实际走的是另一条链：客户端读 vless → TLS（SNI=Worker 域名）→ ws → CF colo
 * → Worker → 链式代理 → 节点 → Google。这条链上多出来的每一环（入口 IP 落在哪个 colo、
 * ws path 里的 XOR 载荷、Worker 侧的链式支持）都不在探针的覆盖范围内。
 *
 * 实测证据：21 个节点 `gem` 全 ok，真实起 Xray 跑 e2e 却有 2 个稳定挂
 * （`日本-住宅-01` TLS 握手超时、`日本-住宅-05` tls13 校验失败）。
 * 所以**真实客户端的结果才是最终裁决**。
 *
 * 用法：
 *   node scripts/apply-e2e.mjs                 # 验全部，摘掉不过的
 *   node scripts/apply-e2e.mjs --dry-run       # 只报告，不改产物
 *   node scripts/apply-e2e.mjs --attempts 5    # 更严（5 次里要 3 次通）
 *   node scripts/apply-e2e.mjs --min-keep 6    # 摘完少于 6 个就整体放弃（说明网络整体坏了）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { sortLatency, COUNTRY_ZH, EDGE_HOSTS } from '../src/edges.mjs';
import { buildVlessNodes } from '../src/sub.mjs';
import { findUuid } from '../src/secret.mjs';
import { probeVlessRetry } from '../src/e2e.mjs';
import { geminiStats } from '../src/gemini.mjs';
import { purityStats } from '../src/purity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function argsOf(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    const v = argv[i + 1];
    if (v && !v.startsWith('--')) { out[k] = v; i++; } else out[k] = true;
  }
  return out;
}
const args = argsOf(process.argv.slice(2));
const DATA = path.resolve(ROOT, args.data || 'public/data.json');
const DRY = !!args['dry-run'];
const ATTEMPTS = Number(args.attempts || 3);
const MIN_KEEP = Number(args['min-keep'] || 6);
const BASE_PORT = Number(args['base-port'] || 13900);

const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
const vnodes = Array.isArray(data.vless_nodes) ? data.vless_nodes : [];
if (!vnodes.length) {
  console.log('[abort] data.json 里没有 vless_nodes');
  process.exit(1);
}

console.log(`[e2e] 用真实 Xray 逐节点验 Gemini：${vnodes.length} 个（每节点打 ${ATTEMPTS} 次、过半才算通）\n`);

const results = [];
for (let i = 0; i < vnodes.length; i++) {
  const v = vnodes[i];
  const r = await probeVlessRetry(v.vless, { port: BASE_PORT + i, attempts: ATTEMPTS });
  results.push({ v, r });
  const tag = r.ok ? '✓' : r.blocked ? '⊘' : '✗';
  const extra = r.ok && r.attempt > 1 ? `（第 ${r.attempt} 次才通）` : '';
  console.log(`${tag} ${String(v.name).padEnd(16)} ${String(v.real || '').padEnd(34)} ${r.note}${extra}`);
}

const pass = results.filter((x) => x.r.ok);
const fail = results.filter((x) => !x.r.ok);
const blocked = fail.filter((x) => x.r.blocked);

console.log(`\n[e2e] 通过 ${pass.length}/${results.length}；失败 ${fail.length}（其中地区封禁 ${blocked.length}）`);

if (!fail.length) {
  console.log('[e2e] 全部通过，产物不动');
  process.exit(0);
}

if (DRY) {
  console.log('\n[dry-run] 会把下面这些摘掉：');
  for (const x of fail) console.log(`  - ${x.v.name}  ${x.v.real}  ${x.r.note}`);
  process.exit(0);
}

if (pass.length < MIN_KEEP) {
  console.log(`\n[abort] 只剩 ${pass.length} 个能过（< ${MIN_KEEP}），说明这轮整体网络不好，产物不动`);
  process.exit(1);
}

// 用「通过的真实节点」重建 available / countries。
// 按 `real`（真身 host:port）对齐 —— vless_nodes 与 countries[].nodes 是两份对象，
// 但 real 字段是稳定的业务主键（同一条隧道就那一个地址）。
const okReal = new Set(pass.map((x) => x.v.real));
const keep = (data.available || []).filter((n) => okReal.has(n.real || `${n.host}:${n.port}`));
if (!keep.length) {
  console.log('[abort] 按 real 对齐后一个都没匹配上，产物不动');
  process.exit(1);
}

for (const n of keep) {
  n.gem = 'ok';
  n.gem_why = '真实客户端验证通过';
  const hit = pass.find((x) => x.v.real === (n.real || `${n.host}:${n.port}`));
  if (hit && Number.isFinite(hit.r.ms)) n.gem_ms = hit.r.ms;
}

keep.sort(sortLatency);
data.available = keep;
const countries = {};
for (const x of keep) {
  const code = x.country_code || '??';
  countries[code] ??= {
    code,
    name: x.country || code,
    name_zh: COUNTRY_ZH[code] || x.country || code,
    nodes: [],
  };
  countries[code].nodes.push(x);
}
for (const g of Object.values(countries)) {
  g.nodes.sort(sortLatency);
  g.count = g.nodes.length;
  g.residential = g.nodes.filter((x) => x.residential === 'residential').length;
  g.datacenter = g.nodes.filter((x) => x.residential === 'datacenter').length;
  const wl = g.nodes.map((x) => x.worker_ms).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  g.worker_ms_median = wl.length ? wl[Math.floor((wl.length - 1) / 2)] : null;
  g.worker_ms_min = wl.length ? wl[0] : null;
}
data.countries = countries;

data.vless_nodes = buildVlessNodes(data, {
  host: process.env.IP_AUTO_SUB_HOST || 'ipauto-edge.pages.dev',
  uuid: process.env.IP_AUTO_UUID || findUuid(),
  edgeHosts: EDGE_HOSTS,
});

data.stats = data.stats || {};
Object.assign(data.stats, {
  success: keep.length,
  countries: Object.keys(countries).length,
  residential: keep.filter((x) => x.residential === 'residential').length,
  datacenter: keep.filter((x) => x.residential === 'datacenter').length,
  e2e_measured: results.length,
  e2e_pass: pass.length,
  e2e_fail: fail.length,
  e2e_blocked: blocked.length,
});
Object.assign(data.stats, geminiStats(keep));
Object.assign(data.stats, purityStats(keep));

fs.writeFileSync(DATA, JSON.stringify(data, null, 1), 'utf8');

try {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'rebuild-artifacts.mjs')], { cwd: ROOT, stdio: 'inherit' });
} catch (e) {
  console.log(`[warn] 派生产物重建失败：${e?.message || e}`);
}

console.log(`\n[done] ${results.length} → ${keep.length} 个（全部经真实客户端验证可连 Gemini）`);
console.log('摘掉的：');
for (const x of fail) console.log(`  - ${x.v.name}  ${x.v.real}  ${x.r.note}`);
