/**
 * Gemini 可达性探测 —— 回答「这个出口能不能用 Gemini」。
 *
 * 为什么需要单独一个指标：
 *   用户拿节点去连 Gemini，之前的流水线只看「隧道通不通」和「延迟」，而这两件事
 *   与「Google 是否放行」是三个独立维度。实测 60 个节点里有 21 个隧道本身就不稳，
 *   而「隧道通」的节点里也可能被 Google 按地区拒（403 ACCESS_DENIED）。
 *
 * 判据（实测校准，不要凭感觉改）：
 *   探 `generativelanguage.googleapis.com/v1beta/models?key=INVALIDKEY123`，
 *   这个请求**不需要真 key**，Google 会先做地区/策略检查，再看 key：
 *     - HTTP 400 + `API_KEY_INVALID` / `API key not valid`  → 可达（地区放行，只是 key 假）
 *     - HTTP 403 + `ACCESS_DENIED` / `Permission denied on the service` → 地区封禁
 *     - 其它 / 超时 / TLS 失败 → 不可用
 *   响应体只有 ~245 字节，比拉 gemini.google.com/app（约 940 KB）轻得多；
 *   后者在本机经隧道传输时经常被截断，拿 body 长度或完整性判断会误杀好节点
 *   （实测「机房-01」连测三次都是 200 但 body 分别 233 KB / 53 KB / 249 KB，全是截断）。
 *
 * 对照事实：本机 7897 代理的香港出口打同一个 URL 是 **403 ACCESS_DENIED**，
 * 而 ip-auto 的日/韩/新节点全是 **400**，说明「连不上 Gemini」通常不是节点国籍问题。
 */
import { socksHttpGet } from './socksprobe.mjs';

export const GEM_HOST = 'generativelanguage.googleapis.com';
export const GEM_PATH = '/v1beta/models?key=INVALIDKEY123';

/** 判定档位：ok 可用 / blocked 地区封 / fail 隧道或网络不可用 */
export const GEM_LEVELS = ['ok', 'blocked', 'fail'];

/**
 * 只看响应，给出结论。
 * @returns {{level:'ok'|'blocked'|'fail', why:string}}
 */
export function classifyGemini(status, body) {
  const text = String(body || '');
  if (status === 400 && /API_KEY_INVALID|API key not valid/i.test(text)) {
    return { level: 'ok', why: 'API 放行（key 校验到 400，说明地区未封）' };
  }
  if (status === 403 && /ACCESS_DENIED|Permission denied on the service/i.test(text)) {
    return { level: 'blocked', why: '地区封禁（403 ACCESS_DENIED）' };
  }
  if (status === 429) return { level: 'blocked', why: '限流（429，出口被大量共用）' };
  if (status === 200) return { level: 'ok', why: '200' };
  if (!status) return { level: 'fail', why: '无响应' };
  return { level: 'fail', why: `HTTP ${status} ${text.slice(0, 60).replace(/\s+/g, ' ')}` };
}

/**
 * 经一个已经在监听的 socks 端口探一次 Gemini。
 * 刻意不自己起 Xray —— 调用方（realmeas / 独立脚本）手里已有进程，复用同一条隧道更省。
 * @param {number} port 本地 socks5 端口
 * @param {{timeoutMs?:number, attempt?:number}} opt
 */
export async function probeGemini(port, { timeoutMs = 15000, attempt = 2 } = {}) {
  let last = null;
  for (let i = 0; i < attempt; i++) {
    const t0 = Date.now();
    try {
      const r = await socksHttpGet(port, GEM_HOST, GEM_PATH, { timeoutMs });
      const c = classifyGemini(r.status, r.body);
      if (c.level !== 'fail') return { ...c, ms: Math.round(r.ttfb_ms) };
      last = { ...c, ms: Math.round(r.ttfb_ms) };
    } catch (e) {
      last = { level: 'fail', why: String(e?.message || e).slice(0, 90), ms: Date.now() - t0 };
    }
  }
  return last || { level: 'fail', why: '未知', ms: null };
}

/**
 * 把探测结果写回节点（原地改）。
 * @param {Array} nodes 节点对象数组，按 `real`（真身 host:port）或 `name` 匹配
 * @param {Array<{name,real,gem,gem_why,gem_ms}>} flat
 * @returns {number} 命中数
 */
export function applyGemini(nodes, flat) {
  const byReal = new Map();
  const byName = new Map();
  for (const it of flat) {
    if (it.real) byReal.set(it.real, it);
    if (it.name) byName.set(it.name, it);
  }
  let hit = 0;
  for (const n of nodes) {
    const it = byReal.get(n.real) || byReal.get(`${n.host}:${n.port}`) || byName.get(n.name);
    if (!it) continue;
    n.gem = it.gem;
    n.gem_why = it.gem_why || '';
    if (Number.isFinite(it.gem_ms)) n.gem_ms = it.gem_ms;
    hit++;
  }
  return hit;
}

/** 汇总统计：给页面统计卡与 data.stats 用 */
export function geminiStats(nodes) {
  const list = nodes || [];
  const ok = list.filter((n) => n.gem === 'ok').length;
  const blocked = list.filter((n) => n.gem === 'blocked').length;
  const fail = list.filter((n) => n.gem === 'fail').length;
  const unknown = list.length - ok - blocked - fail;
  return { gem_measured: ok + blocked + fail, gem_ok: ok, gem_blocked: blocked, gem_fail: fail, gem_unknown: unknown };
}
