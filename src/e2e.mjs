/**
 * 真实客户端验证：起一个 Xray 进程，用订阅里那条 vless 链接实际去连 Gemini。
 *
 * ## 为什么非要真的起进程
 * 前面有三层「间接证明」都能过，但都不等于用户能用：
 *   1. `worker_ms`    —— Worker 到节点，完全不含浏览器到 CF colo 那一段
 *   2. `probeGemini`  —— 经隧道打 245 字节的 API，验的是「隧道 + 地区放行」
 *   3. 入口体检       —— 固定探针节点只换入口，验的是入口，不是节点
 * 而用户实际做的是：客户端读 vless 链接 → 建 TLS → 走 ws → 到 Worker → 链式到节点
 * → 再打 Google。这条链上有任何一环不对，前三个指标都发现不了。
 *
 * ## 判据
 * `generativelanguage.googleapis.com/v1beta/models?key=INVALIDKEY123`：
 *   400 API_KEY_INVALID → 通（地区放行）
 *   403 ACCESS_DENIED   → 地区被封（重试无意义）
 *   其它/超时/TLS 失败  → 不通
 *
 * ## 为什么必须重试
 * 单次失败不能判死：同一条隧道连测三次可以是 200 / 0 / ERR。但也不能无脑重试 ——
 * 实测里「三次才通」的节点一个都没有，稳定失败的就是真不可用。所以默认 attempts=2，
 * 两次都挂才算挂。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { httpRequest } from './http.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..');
export const XRAY_BIN = path.join(ROOT, 'tools', 'xray.exe');

export const GEM_URL = 'https://generativelanguage.googleapis.com/v1beta/models?key=INVALIDKEY123';

/** vless 链接 → 单 outbound 的 Xray 配置（只支持本项目生成的 vless+ws+tls 形态） */
export function buildXrayConfig(vless, port) {
  const u = new URL(vless);
  const q = u.searchParams;
  return {
    log: { loglevel: 'warning' },
    inbounds: [{ listen: '127.0.0.1', port, protocol: 'socks', settings: { udp: false } }],
    outbounds: [
      {
        protocol: 'vless',
        settings: {
          vnext: [
            {
              address: u.hostname,
              port: Number(u.port || 443),
              users: [{ id: u.username, encryption: 'none' }],
            },
          ],
        },
        streamSettings: {
          network: q.get('type') || 'ws',
          security: q.get('security') || 'tls',
          tlsSettings: {
            serverName: q.get('sni') || q.get('host') || u.hostname,
            allowInsecure: false,
          },
          wsSettings: { path: q.get('path') || '/', headers: { Host: q.get('host') || u.hostname } },
        },
      },
      { protocol: 'freedom', tag: 'direct' },
    ],
  };
}

function waitPort(port, ms = 8000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const s = net.connect(port, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(Date.now() - t0); });
      s.once('error', () => {
        s.destroy();
        if (Date.now() - t0 > ms) reject(new Error(`socks ${port} 未就绪`));
        else setTimeout(tick, 80);
      });
    };
    tick();
  });
}

/**
 * 起一个 Xray，用它打一次 Gemini。
 * @returns {Promise<{ok:boolean, blocked?:boolean, note:string, ms:number|null}>}
 */
export async function probeVless(vless, { port, timeoutMs = 30000, configDir = null } = {}) {
  const cfgDir = configDir || path.join(ROOT, 'logs');
  const cfgPath = path.join(cfgDir, `e2e-${port}.json`);
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(buildXrayConfig(vless, port), null, 1), 'utf8');
  const child = spawn(XRAY_BIN, ['run', '-c', cfgPath], { stdio: 'ignore', windowsHide: true });
  try {
    await waitPort(port);
    const t0 = Date.now();
    const r = await httpRequest(GEM_URL, { proxy: { host: '127.0.0.1', port }, timeoutMs });
    const ms = Date.now() - t0;
    const body = r.body || '';
    if (r.status === 400 && /API_KEY_INVALID|API key not valid/i.test(body)) {
      return { ok: true, note: `400 API_KEY_INVALID ${ms}ms`, ms };
    }
    if (r.status === 403 && /ACCESS_DENIED|Permission denied/i.test(body)) {
      return { ok: false, blocked: true, note: `403 ACCESS_DENIED ${ms}ms`, ms };
    }
    return { ok: false, note: `HTTP ${r.status} ${body.slice(0, 60).replace(/\s+/g, ' ')} ${ms}ms`, ms };
  } catch (e) {
    return { ok: false, note: `ERR ${String(e?.message || e).slice(0, 70)}`, ms: null };
  } finally {
    child.kill();
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * 带重试的探测。地区封禁不重试（403 是确定的）。
 *
 * ## 判据是「多数表决」，不是「过一次就放行」
 * 最早写的是「attempts 次里成功一次就算过」，理由是「单次失败不能判死」。
 * 但 2026-12-03 复测打脸：`新加坡-机房-02` 0/5、`日本-住宅-03` 2/5 都过了那一关，
 * 然后用户拿到的订阅里它们连不上。一次成败没有信息量，通过率才有。
 *
 * 所以：打到 `attempts` 次为止，只要 `ok` 的次数过半就提前放行；
 * 打满后按 `ok > attempts/2` 判定。默认 `attempts=3`（2/3 通 = 稳定可用，
 * 1/3 通 = 有一半以上概率连不上，不值得放进订阅）。
 *
 * @param {string} vless
 * @param {{port:number, attempts?:number, timeoutMs?:number, log?:Function}} opt
 * @returns {{ok:boolean, blocked?:boolean, note:string, ms:number|null, pass:number, total:number}}
 */
export async function probeVlessRetry(vless, { port, attempts = 3, timeoutMs = 30000, log = null } = {}) {
  const total = Math.max(1, attempts);
  const need = Math.floor(total / 2) + 1; // 过半
  let pass = 0;
  let last = null;
  const times = [];
  for (let a = 1; a <= total; a++) {
    const r = await probeVless(vless, { port, timeoutMs });
    last = r;
    if (r.ok) {
      pass++;
      if (r.ms) times.push(r.ms);
      // 已经过半，剩下的次数不用打了
      if (pass >= need) break;
    } else if (r.blocked) {
      // 地区封禁是确定结论，再打也是 403
      break;
    }
    // 剩下的次数打满也过不了半 → 提前收工
    const left = total - a;
    if (pass + left < need) break;
  }
  const ok = pass >= need;
  times.sort((x, y) => x - y);
  const med = times.length ? times[Math.floor(times.length / 2)] : null;
  const note = ok
    ? `${pass}/${total} 通（中位 ${med}ms）`
    : `${pass}/${total} 通${last?.blocked ? ' · 地区封禁' : ''}${last?.note ? ' · ' + last.note : ''}`;
  if (log && pass > 0 && pass < need) log(`  （${pass}/${total} 通，不足半数）`);
  return { ok, blocked: !!last?.blocked, note, ms: med, pass, total };
}
