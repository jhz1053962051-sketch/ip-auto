#!/usr/bin/env node
/**
 * 只对现有 public/data.json 重新跑一遍质量门槛，不动采集、不重新实测。
 *
 * 存在的理由：`src/run.mjs` 的 7.6 / 7.8 / 7.9 三段门槛是「跑完才知道结果」的，
 * 想调一个阈值（比如把纯净度门槛从 49 收紧到 24）不该重跑 15 分钟的采集 +
 * 40 分钟的逐节点实测。实测数据和 fraud 分都已经在 data.json 里了，
 * 门槛本身是纯函数，单独跑一次 3 秒。
 *
 * ⚠️ 三条门槛的顺序是有讲究的，改这里之前先读 src/run.mjs 的注释：
 *   1) Gemini 可用 + 隧道可用（决定「能不能用」）
 *   2) 纯净度（决定「干净不干净」）—— 未知分数不能当免死金牌，见下面 unknownAllowed
 *   3) 延迟尾部（决定「顺不顺手」）—— 必须放最后，否则先把慢的砍掉会让 1、2 没得选
 *
 *   node scripts/apply-filters.mjs                  # 用默认阈值
 *   node scripts/apply-filters.mjs --max-fraud 24    # 收紧
 *   node scripts/apply-filters.mjs --dry-run         # 只看会砍谁，不写盘
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { sortLatency, COUNTRY_ZH, EDGE_HOSTS } from '../src/edges.mjs';
import { buildVlessNodes } from '../src/sub.mjs';
import { findUuid } from '../src/secret.mjs';
import { purityStats } from '../src/purity.mjs';
import { geminiStats } from '../src/gemini.mjs';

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

const n = (v, d) => (v === undefined ? d : Number(v));
const MAX_FRAUD = n(args['max-fraud'], 49);
const MAX_REAL_MS = n(args['max-real-ms'], 0);
const DROP_DEAD = n(args['drop-dead'], 1);
const GEM_ONLY = n(args['gem-only'], 1);
const MIN_KEEP = n(args['min-keep'], 8);

const data = JSON.parse(fs.readFileSync(DATA, 'utf8'));
const available = Array.isArray(data.available) ? data.available : [];
const before = available.length;

const show = (arr, title) => {
  if (!arr.length) return;
  console.log(`  ${title}（${arr.length}）:`);
  for (const x of arr.slice(0, 20)) {
    console.log(
      `    ${String(x.real_ms ?? '—').padStart(6)}ms  fraud=${String(x.fraud ?? '?').padStart(3)}  ` +
        `gem=${x.gem || '?'}  ${x.real_ip || x.exit_ip || '—'}  ${x.real || `${x.host}:${x.port}`}`
    );
  }
};

// 1) 能用吗
let keep = available;
const dropDead = keep.filter((x) => !Number.isFinite(x.real_ms));
if (DROP_DEAD) keep = keep.filter((x) => Number.isFinite(x.real_ms));
const dropGem = keep.filter((x) => x.gem !== 'ok');
if (GEM_ONLY) keep = keep.filter((x) => x.gem === 'ok');
if (keep.length) {
  console.log(`[1/3] 能用吗：${before} → ${keep.length}`);
  if (DROP_DEAD) show(dropDead, '隧道不通');
  if (GEM_ONLY) show(dropGem, 'Gemini 不可用');
}

// 2) 干净吗 —— 未知分数不放行（见 src/run.mjs 7.8 的注释）
if (MAX_FRAUD > 0) {
  const bands = [MAX_FRAUD, 74, 100];
  let chosen = null;
  let next = null;
  for (const cap of bands) {
    const cand = keep.filter((x) => (Number.isFinite(x.fraud) ? x.fraud <= cap : cap >= 74));
    if (cand.length >= Math.min(MIN_KEEP, keep.length)) { chosen = cap; next = cand; break; }
  }
  if (chosen !== null && next) {
    const dropFraud = keep.filter((x) => !next.includes(x));
    console.log(`[2/3] 干净吗：门槛 ≤${chosen} 分，${keep.length} → ${next.length}`);
    show(dropFraud, '脏出口被摘');
    keep = next;
  } else {
    console.log(`[2/3] 干净吗：任何一档都留不到 ${MIN_KEEP} 个，本轮不筛`);
  }
}

// 3) 顺手吗
if (MAX_REAL_MS > 0) {
  const fast = keep.filter((x) => !Number.isFinite(x.real_ms) || x.real_ms <= MAX_REAL_MS);
  if (fast.length >= MIN_KEEP && fast.length < keep.length) {
    show(keep.filter((x) => !fast.includes(x)), `慢于 ${MAX_REAL_MS}ms 被摘`);
    console.log(`[3/3] 顺手吗：${keep.length} → ${fast.length}`);
    keep = fast;
  } else {
    console.log(`[3/3] 顺手吗：${MAX_REAL_MS}ms 门槛会砍到 ${fast.length} 个（<${MIN_KEEP}），不砍尾巴`);
  }
}

if (DRY) {
  console.log(`\n[dry-run] 最终会留下 ${keep.length} 个（磁盘上仍是 ${before} 个，未改动）`);
  process.exit(0);
}

if (keep.length === 0) {
  console.log(`\n[abort] 筛完一个不剩，磁盘不动 —— 交空订阅比保留全部更糟`);
  process.exit(1);
}

// 落盘：**从 available 重建 countries，而不是过滤旧的**。
//   原因：JSON.parse 之后 available 与 countries[].nodes 是两份互不相等的对象，
//   用 Set.has(对象) 去筛会把 countries 全筛空 —— 第一版就这么把 nodes.txt 写成 0 行。
//   （run.mjs 里没这个问题，那里是同一批对象引用；本脚本是跨进程序列化过的。）
//   字段照抄 run.mjs 建 countries 的那段，别漏 worker_ms_median，页面国家卡片要读它。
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

// vless_nodes 是从 countries 派生的投影，筛完必须重建 —— 否则页面表格还挂着被摘掉的节点
// （rebuild-artifacts.mjs 只投影 index/nodes/sub，它把 vless_nodes 当输入，不会帮你重算）。
data.vless_nodes = buildVlessNodes(data, {
  host: process.env.IP_AUTO_SUB_HOST || 'ipauto-edge.pages.dev',
  uuid: process.env.IP_AUTO_UUID || findUuid(),
  edgeHosts: EDGE_HOSTS,
});
data.stats = data.stats || {};
Object.assign(data.stats, {
  success: keep.length,
  countries: Object.keys(data.countries).length,
  residential: keep.filter((x) => x.residential === 'residential').length,
  datacenter: keep.filter((x) => x.residential === 'datacenter').length,
  fraud_cut: MAX_FRAUD || null,
  real_ms_cut: MAX_REAL_MS || null,
});
Object.assign(data.stats, purityStats(keep));
Object.assign(data.stats, geminiStats(keep));

fs.writeFileSync(DATA, JSON.stringify(data, null, 1), 'utf8');

// 派生产物一律交给单一真源脚本，避免「页面 N 个、订阅 M 个」
try {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'rebuild-artifacts.mjs')], { cwd: ROOT, stdio: 'inherit' });
} catch (e) {
  console.log(`[warn] 派生产物重建失败：${e?.message || e}`);
}

console.log(`\n[done] ${before} → ${keep.length} 个；可连 Gemini ${data.stats.gem_ok}/${data.stats.gem_measured}，` +
  `欺诈分中位 ${data.stats.fraud_median ?? '—'}，实测延迟中位 ${data.stats.real_ms_median ?? '—'}ms`);
