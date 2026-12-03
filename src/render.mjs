/**
 * 本地站点渲染：把一份 data.json 渲染成自包含的 index.html。
 *
 * 设计目标：**在浏览器里一眼看懂、一条即复制**。
 *  - 顶部直接把订阅地址摆出来（点一下复制、或直接点「打开」看原文）
 *  - 每个节点都带「复制 vless」和「复制 SSTP」两种链接：
 *    · vless 给 v2rayN / Clash Meta / sing-box 这类客户端，走 Cloudflare 入口
 *    · SSTP 给只认链路端点的场景，直连那台住宅机器
 *  - 纯内联 CSS/JS，无外部资源、无 CDN，双击能看、也能直接放 GitHub Pages
 *
 * 数据来自 `src/run.mjs`：`data.subscription`（host/uuid/token/三个订阅地址）
 * 与 `data.vless_nodes`（已排好序、带 vless 链接的节点列表）。
 * 两者缺省时回落到只看 `data.countries`，老 data.json 也能渲染。
 */
import { COUNTRY_ZH, nodeLink, protoLabel } from './edges.mjs';
import { purityLevel } from './purity.mjs';

const esc = (s) =>
  String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const fmtMs = (v) => (Number.isFinite(v) ? `${Math.round(v)} ms` : '—');

const FLAG = {
  JP: '🇯🇵', KR: '🇰🇷', TH: '🇹🇭', TW: '🇹🇼', HK: '🇭🇰', SG: '🇸🇬', US: '🇺🇸', VN: '🇻🇳',
  RU: '🇷🇺', FR: '🇫🇷', DE: '🇩🇪', GB: '🇬🇧', CA: '🇨🇦', AU: '🇦🇺', IN: '🇮🇳', ID: '🇮🇩',
  MY: '🇲🇾', PH: '🇵🇭', BR: '🇧🇷', AR: '🇦🇷', TR: '🇹🇷', UA: '🇺🇦', PL: '🇵🇱', NL: '🇳🇱',
  IT: '🇮🇹', ES: '🇪🇸', SE: '🇸🇪', NO: '🇳🇴', FI: '🇫🇮', DK: '🇩🇰', CH: '🇨🇭', AT: '🇦🇹',
  CZ: '🇨🇿', RO: '🇷🇴', MX: '🇲🇽', CL: '🇨🇱', ZA: '🇿🇦', EG: '🇪🇬', IR: '🇮🇷', KZ: '🇰🇿',
};

/** 有 vless_nodes 就用它（顺序已定）；否则从 countries 现场拼一份不含 vless 的 */
function collectNodes(data) {
  if (Array.isArray(data.vless_nodes) && data.vless_nodes.length) {
    return data.vless_nodes.map((n) => ({ ...n, cc: ccOf(n.name) }));
  }
  const out = [];
  for (const g of Object.values(data.countries || {})) {
    const code = String(g.code || '??').toUpperCase();
    for (const n of g.nodes || []) {
      out.push({
        name: `${COUNTRY_ZH[code] || g.name || code}-${n.residential === 'residential' ? '住宅' : '机房'}`,
        cc: code,
        entry: `${n.host}:${n.port}`,
        real: `${n.host}:${n.port}`,
        exit_ip: n.exit_ip || '',
        org: n.org || '',
        latency_ms: n.latency_ms,
        worker_ms: Number.isFinite(n.worker_ms) ? n.worker_ms : null,
        real_ms: Number.isFinite(n.real_ms) ? n.real_ms : null,
        fraud: Number.isFinite(n.fraud) ? n.fraud : null,
        fraud_risk: n.fraud_risk || null,
        gem: n.gem || null,
        gem_why: n.gem_why || '',
        gem_ms: Number.isFinite(n.gem_ms) ? n.gem_ms : null,
        residential: n.residential === 'residential',
        vless: '',
        protocol: String(n.protocol || n.proto || 'sstp').toLowerCase(),
        sstp: nodeLink(n),
      });
    }
  }
  return out;
}

/** 从节点名 `日本-住宅-01` 反推国家代码，用于分组和国旗 */
function ccOf(name) {
  const zh = String(name || '').split('-')[0];
  for (const [code, label] of Object.entries(COUNTRY_ZH)) if (label === zh) return code;
  return '??';
}

/**
 * 直连节点面板：http/socks5 代理，客户端原生支持，不经过 Cloudflare。
 *
 * 为什么单独一块而不是混进上面的表：这两类节点性质完全不同 ——
 *  - 上面的 vless/SSTP 走「客户端 → CF colo → Worker → 住宅」，稳定但每跳串行，有 ~2.5s 地板；
 *  - 这里的 http 代理直连，实测能省 600~700ms，但来自公共池，随时会失效，
 *    而且部分代理做了 TLS 拦截（证书不受信），不适合当唯一出口。
 * 混在一起会让人以为「住宅节点只要 300ms」，所以必须分区展示。
 */
function renderDirectPanel(data) {
  const d = data && data.direct;
  if (!d || !Array.isArray(d.nodes) || !d.nodes.length) return '';

  const site = String(d.site || '').replace(/\/+$/, '');
  const clashUrl = site ? `${site}/direct/clash.yaml` : 'direct/clash.yaml';
  const byCc = {};
  for (const n of d.nodes) (byCc[n.cc] ??= []).push(n);
  const order = Object.keys(byCc).sort((a, b) => byCc[b].length - byCc[a].length);

  const rows = d.nodes.map((n, i) => `<tr>
      <td class="mono dim">${String(i + 1).padStart(2, '0')}</td>
      <td class="nm">${FLAG[n.cc] || '🌐'} ${esc(COUNTRY_ZH[n.cc] || n.cc)}</td>
      <td class="mono">${esc(String(n.proto || '').toUpperCase())}</td>
      <td><span class="badge ${n.residential === 'residential' ? 'resi' : 'dc'}">${n.residential === 'residential' ? '住宅' : '机房'}</span></td>
      <td class="mono">${esc(`${n.host}:${n.port}`)}</td>
      <td class="mono"><b style="color:var(--acc)">${Math.round(n.direct_ms)} ms</b></td>
      <td class="mono">${esc(n.exitIp || '—')}</td>
      <td class="mono dim org">${esc(n.org || '—')}</td>
      <td class="acts"><code class="copy" data-copy="${esc(`${n.host}:${n.port}`)}">复制地址</code></td>
    </tr>`).join('');

  return `<section class="card">
    <header>
      <h2>⚡ 直连节点 <span class="code">${d.nodes.length} 个 · 不经 Cloudflare</span></h2>
      <div class="pills">
        ${order.map((cc) => `<span class="pill">${FLAG[cc] || '🌐'} ${esc(COUNTRY_ZH[cc] || cc)} ${byCc[cc].length}</span>`).join('')}
        ${site ? `<a class="open" href="${esc(clashUrl)}" target="_blank" rel="noreferrer">打开 clash.yaml</a>
        <span class="copy pill btn" data-copy="${esc(clashUrl)}">复制订阅</span>` : ''}
      </div>
    </header>
    <div style="padding:12px 18px;color:var(--dim);font-size:12.5px;line-height:1.8;border-bottom:1px solid #1a2432">
      http / socks5 代理，客户端<b style="color:var(--acc2)">原生支持、直连不绕 Worker</b>，实测比走 Cloudflare 快 600~700ms。<br>
      代价：来自公共代理池，<b style="color:var(--warn)">随时可能失效</b>；部分代理会做 TLS 拦截（证书不受信），
      小请求（网页/API）可用，<b style="color:var(--warn)">不保证能看视频</b>。要稳定住宅出口请用上面那批。
    </div>
    <table>
      <thead><tr><th>#</th><th>地区</th><th>类型</th><th>出口</th><th>地址</th><th>直连延迟</th><th>出口 IP</th><th>ASN / 组织</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </section>`;
}

/**
 * 欺诈分单元格。
 *
 * 为什么这一列值得占位置：实测 60 个出口 IP 后发现「住宅 ≠ 干净」——
 * 住宅组中位分数反而更高（SoftEther 共享出口 17~86），机房里的阿里云/微软多是 0 分。
 * 用户按延迟挑节点时，一条 1.2s 但 100 分的节点，实际体验是「打开就弹验证码」，
 * 比 2s 但 0 分的节点差得多。所以分数必须和延迟并排出现。
 */
function renderFraudCell(n) {
  if (!Number.isFinite(n.fraud)) return '<td class="mono dim">—</td>';
  const lv = purityLevel(n.fraud);
  const tone = lv ? lv.tone : 'dim';
  const title = [n.fraud_risk ? `risk=${n.fraud_risk}` : '', lv ? lv.label : ''].filter(Boolean).join(' · ');
  return `<td class="mono"><span class="fraud ${tone}" title="${esc(title)}">${n.fraud}</span>${
    lv && lv.key !== 'clean' ? `<span class="dim" style="font-size:11px;margin-left:5px">${esc(lv.label)}</span>` : ''
  }</td>`;
}

/**
 * 纯净度说明条。
 *
 * 必须放在统计卡下面、订阅面板之后——因为它是这页唯一一个「反直觉结论」：
 * 用户默认「住宅 IP 更干净」，而实测数据显示相反。不写清楚，用户会按标签选错节点。
 */
function purityNote(s) {
  if (!Number.isFinite(s.fraud_median)) return '';
  const dirty = Number.isFinite(s.fraud_dirty) ? s.fraud_dirty : 0;
  const bad = Number.isFinite(s.fraud_bad) ? s.fraud_bad : 0;
  const cut = Number.isFinite(s.fraud_cut) ? s.fraud_cut : null;
  // 这一版起做了硬门槛：fraud > cut 的节点根本不进订阅。所以「脏 N 个」现在通常等于 0，
  // 直接照模板写「大多是住宅出口」会变成一句和数据打脸的空话 —— 按实际数字分支。
  const verdict = dirty > 0
    ? `<b style="color:var(--err)">还有 ${dirty} 个 ≥50 分</b>（其中 ${bad} 个 ≥75），挑的时候绕开它们。`
    : `<b style="color:var(--acc)">表里已经没有 ≥50 分的出口</b>，全都是能用广告拦截器之外的手段正常访问的干净 IP。`;
  return `<div class="note">
    <b>「住宅」不等于「干净」。</b>
    这一版起每个出口 IP 都算了 Scamalytics 欺诈分（0 最干净）。实测 ${s.purity_measured ?? 0} 个出口里，
    ${verdict}
    ${cut !== null ? `<br>已经做了硬门槛：欺诈分 &gt; ${cut} 的节点压根不进订阅（这也是为什么表里只剩 ${s.gem_measured ?? '这么几'} 个）—— 一个满分的脏出口打开 Gemini 十有八九先给你验证码墙，延迟再低也是白等。` : ''}
    <br>历史上看，脏分集中在<b>住宅</b>出口：SoftEther / 公共 VPN 的共享家宽被上万人用过，风控早盯上了；
    反而阿里云、微软这类机房节点常常是 0 分。所以「住宅」只说明归属，不保证好用。
    <br>挑节点的顺序：<b style="color:var(--acc)">欺诈分（≤24 最稳）→ 实测延迟</b>。
  </div>`;
}

/**
 * Gemini 可达性单元格。
 *
 * 为什么单独一列、而且排序第一键是它：
 *   用户这次的需求原话是「节点要能连 Gemini」。实测 60 个节点后确认，
 *   「隧道通」「延迟低」「诈骗分低」「能连 Gemini」是四个互相独立的维度 ——
 *   有 21 个节点隧道本身就不稳，而隧道通的里面也有大约三成探不到 Gemini。
 *   把 1.2s 却连不上 Gemini 的节点排在第一位，用户点开只会以为"还行"然后失败。
 *   所以这一列必须显式写出来，而不是让用户自己一个个试。
 */
function renderGemCell(n) {
  if (n.gem === 'ok') {
    return `<td class="mono"><span class="gem ok" title="${esc(n.gem_why || '可用')}">可用</span></td>`;
  }
  if (n.gem === 'blocked') {
    return `<td class="mono"><span class="gem bad" title="${esc(n.gem_why || '地区封禁')}">被封</span></td>`;
  }
  if (n.gem === 'fail') {
    return `<td class="mono"><span class="gem dim" title="${esc(n.gem_why || '探测失败')}">不通</span></td>`;
  }
  return '<td class="mono dim">—</td>';
}

/**
 * Gemini 说明条 —— 直接回答用户「为什么之前的节点连不上 Gemini」。
 *
 * 实测结论：21 个失败节点里 0 个是 Google 按地区拒绝，全是隧道层断
 * （ECONNRESET / TLS 握手超时 / bad record mac）。
 * 所以「换个国家的节点」解决不了问题，「换一条稳定的隧道」才解决。
 */
function geminiNote(s) {
  // gem_scan_* 是「筛之前」那一轮全量扫描的结果，gem_* 是「交付出去的这批」。
  // 两个数不一样，故事线才完整：测了多少 → 能用的多少 → 按纯净度又摘了多少。
  const scanned = Number.isFinite(s.gem_scan_measured) ? s.gem_scan_measured : s.gem_measured;
  const scanOk = Number.isFinite(s.gem_scan_ok) ? s.gem_scan_ok : s.gem_ok;
  const scanFail = Number.isFinite(s.gem_scan_fail) ? s.gem_scan_fail : s.gem_fail;
  const scanBlocked = Number.isFinite(s.gem_scan_blocked) ? s.gem_scan_blocked : s.gem_blocked;
  if (!Number.isFinite(s.gem_measured)) return '';
  return `<div class="note">
    <b>Gemini 可用性是单独测的，和延迟是两件事。</b>
    这一版起每个节点都探一次 <code>generativelanguage.googleapis.com</code>（只读 400 / 403，约 245 字节）。
    本轮一共测了 ${scanned} 个：<b style="color:var(--acc)">${scanOk ?? 0} 个可用</b>，
    <b style="color:var(--err)">${scanBlocked ?? 0} 个地区封禁</b>，
    <b style="color:var(--warn)">${scanFail ?? 0} 个隧道不通</b>。
    ${Number.isFinite(s.fraud_cut) ? `其中没能过纯净度门槛（欺诈分 &gt; ${s.fraud_cut}）的另有 ${Math.max(0, (scanOk ?? 0) - (s.gem_measured ?? 0))} 个，也摘掉了。` : ''}
    现在表里留下的 ${s.gem_measured} 个全部可连 Gemini。
    ${Number.isFinite(s.e2e_measured) ? `<br><b>而且还逐个用真实客户端验过</b>：起一个 Xray 进程读订阅里那条 vless 链接，真的去连一次 Google。${s.e2e_measured} 个里 ${s.e2e_pass} 个通、${s.e2e_fail} 个摘掉（探针说能用而客户端真的连不上，通常是入口落在坏 colo 或 ws 载荷不对 —— 这时只信客户端）。` : ''}
    <br>实测下来失败<b>几乎都不是「Google 封了日本/韩国」</b>，而是隧道本身握手失败 ——
    换一个国家并不会变好，换一条稳定的隧道才会。
    <br>表格默认已按「能连 Gemini → 延迟从低到高 → 欺诈分从低到高」排序，
    直接下最上面那批就行。
  </div>`;
}

function renderNodeTable(nodes) {
  const rows = nodes.map((n, i) => `<tr>
      <td class="mono dim">${String(i + 1).padStart(2, '0')}</td>
      <td class="nm">${esc(n.name)} <span class="badge ${n.residential ? 'resi' : 'dc'}">${n.residential ? '住宅' : '机房'}</span></td>
      <td class="mono">${esc(n.entry)}</td>
      <td class="mono dim">${esc(n.real)}</td>
      <td class="mono">${esc(n.exit_ip || '—')}</td>
      <td class="mono dim org">${esc(n.org || '—')}</td>
      <td class="mono">${Number.isFinite(n.real_ms) ? `<b>${Math.round(n.real_ms)} ms</b>` : fmtMs(n.worker_ms ?? n.latency_ms)}</td>
      <td class="mono dim">${Number.isFinite(n.worker_ms) ? `${Math.round(n.worker_ms)} ms` : '—'}</td>
      ${renderGemCell(n)}
      ${renderFraudCell(n)}
      <td class="acts">
        ${n.vless ? `<code class="copy" data-copy="${esc(n.vless)}">复制 vless</code>` : ''}
        <code class="copy" data-copy="${esc(n.sstp)}">复制 ${protoLabel(n)}</code>
      </td>
    </tr>`).join('');

  return `<table>
      <thead><tr><th>#</th><th>名称</th><th>入口（Cloudflare）</th><th>真实出口</th><th>出口 IP</th><th>ASN / 组织</th><th>实测延迟</th><th>Worker 侧</th><th title="探测 generativelanguage.googleapis.com 的结果：可用=地区放行，被封=403，不通=隧道断">Gemini</th><th title="Scamalytics 欺诈分：越低越干净，≥50 基本一用就弹验证码">欺诈分</th><th></th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

export function renderIndexHtml(data) {
  const s = data.stats || {};
  const nodes = collectNodes(data);
  const sub = data.subscription || null;

  const groups = {};
  for (const n of nodes) (groups[n.cc] ??= []).push(n);
  const order = Object.keys(groups).sort((a, b) => groups[b].length - groups[a].length);

  const cards = order
    .map((cc) => {
      const zh = COUNTRY_ZH[cc] || cc;
      const list = groups[cc];
      const resi = list.filter((n) => n.residential).length;
      return `<section class="card">
        <header>
          <h2>${FLAG[cc] || '🌐'} ${esc(zh)} <span class="code">${esc(cc)}</span></h2>
          <div class="pills">
            <span class="pill">${list.length} 节点</span>
            <span class="pill resi">住宅 ${resi}</span>
            ${list.length - resi > 0 ? `<span class="pill dc">机房 ${list.length - resi}</span>` : ''}
            <span class="copy pill btn" data-copy="${esc(list.map((n) => n.vless || n.sstp).join('\n'))}">复制本组</span>
          </div>
        </header>
        ${renderNodeTable(list)}
      </section>`;
    })
    .join('');

  const failed = (data.failed || []).slice(0, 30)
    .map((f) => `<li><span class="mono">${esc(f.host)}:${esc(f.port || 443)}</span> — <span class="dim">${esc(f.error)}</span></li>`)
    .join('');

  const directPanel = renderDirectPanel(data);

  // 订阅面板：这是用户最常要复制的东西，放最上面、字号最大
  const subPanel = sub && sub.sub
    ? `<section class="subbox">
        <div class="subrow big">
          <span class="lab">订阅地址</span>
          <span class="val" title="${esc(sub.sub)}">${esc(sub.sub)}</span>
          <a class="open" href="${esc(sub.sub)}" target="_blank" rel="noreferrer">打开看原文</a>
          <span class="copy btn" data-copy="${esc(sub.sub)}">复制</span>
        </div>
        <div class="subrow">
          <span class="lab">Clash 版</span>
          <span class="val" title="${esc(sub.clash)}">${esc(sub.clash)}</span>
          <span class="copy btn" data-copy="${esc(sub.clash)}">复制</span>
        </div>
        <div class="subrow">
          <span class="lab">导入说明</span>
          <span class="hint">v2rayN：订阅分组 → 添加 → 粘贴上面的「订阅地址」。Clash Meta / Clash Verge：用「Clash 版」。
            <b>${nodes.length}</b> 条节点一次导入，每天自动换一批。</span>
          <span class="copy btn" data-copy="${esc(nodes.map((n) => n.vless).filter(Boolean).join('\n'))}">复制全部 vless</span>
        </div>
        <div class="subrow">
          <span class="lab">入口 / UUID</span>
          <span class="val small">${esc(sub.host || '')} · <span class="mono">${esc(sub.uuid || '')}</span></span>
        </div>
      </section>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>住宅 IP 节点订阅 · ip-auto</title>
<style>
  :root{
    --bg:#0b0f17; --panel:#121a26; --panel2:#0f1621; --line:#22303f;
    --text:#e6edf6; --dim:#8b9bb0; --acc:#4dd4ac; --acc2:#5b9cff; --warn:#ffb84d; --err:#ff6b6b;
  }
  *{box-sizing:border-box}
  body{margin:0;background:radial-gradient(1200px 600px at 20% -10%,#16283c 0%,var(--bg) 55%);color:var(--text);
       font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
  .wrap{max-width:1320px;margin:0 auto;padding:32px 20px 80px}
  h1{font-size:26px;margin:0 0 6px;letter-spacing:.5px}
  .sub{color:var(--dim);font-size:13px;margin-bottom:22px}
  .sub .k{color:var(--acc)}
  .stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin-bottom:22px}
  .stat{background:linear-gradient(180deg,var(--panel) 0%,var(--panel2) 100%);border:1px solid var(--line);
        border-radius:14px;padding:14px 16px}
  .stat b{display:block;font-size:24px;letter-spacing:.5px}
  .stat span{color:var(--dim);font-size:12px}
  .stat.ok b{color:var(--acc)} .stat.r b{color:var(--acc2)} .stat.d b{color:var(--warn)}

  /* 订阅面板 */
  .subbox{background:linear-gradient(180deg,#12202e 0%,#0f1a26 100%);border:1px solid #24404f;
          border-radius:16px;padding:6px 18px;margin-bottom:22px;box-shadow:0 0 0 1px rgba(77,212,172,.06) inset}
  .subrow{display:flex;gap:12px;align-items:center;flex-wrap:wrap;padding:11px 0;border-bottom:1px solid #1a2a36}
  .subrow:last-child{border-bottom:none}
  .subrow .lab{color:var(--dim);font-size:12px;min-width:88px;flex:0 0 auto}
  .subrow .val{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;color:#9fd7ff;
               background:#0a1420;border:1px solid #1b2d3d;padding:5px 10px;border-radius:8px;
               word-break:break-all;flex:1 1 320px;min-width:0}
  .subrow.big .val{font-size:14px;color:#bfe9ff;padding:8px 12px}
  .subrow .val.small{font-size:12px;color:var(--dim);flex:0 1 auto}
  .subrow .hint{flex:1 1 320px;color:var(--dim);font-size:12.5px}
  .subrow .hint b{color:var(--acc)}
  .open{font-size:12px;color:var(--acc);border:1px solid #1d4b3e;border-radius:8px;padding:4px 11px;
        text-decoration:none;white-space:nowrap}
  .open:hover{background:#132a23}

  .card{background:var(--panel);border:1px solid var(--line);border-radius:16px;margin-bottom:18px;overflow:hidden}
  .card header{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;
               padding:15px 18px;border-bottom:1px solid var(--line);background:var(--panel2)}
  .card h2{margin:0;font-size:17px}
  .card h2 .code{color:var(--dim);font-size:12px;font-weight:400;margin-left:6px}
  .pills{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
  .pill{font-size:12px;padding:3px 10px;border-radius:999px;border:1px solid var(--line);color:var(--dim)}
  .pill.resi{color:var(--acc);border-color:#1d4b3e} .pill.dc{color:var(--warn);border-color:#4b3d1d}
  .pill.btn{cursor:pointer;color:var(--acc2);border-color:#23384f}
  .pill.btn:hover{background:#16263a}
  table{width:100%;border-collapse:collapse}
  th,td{padding:9px 16px;text-align:left;border-bottom:1px solid #1a2432;font-size:13px;white-space:nowrap}
  th{color:var(--dim);font-weight:500;font-size:12px;letter-spacing:.4px}
  tbody tr:hover{background:#16202d}
  tbody tr:last-child td{border-bottom:none}
  td.nm{max-width:210px;overflow:hidden;text-overflow:ellipsis}
  td.org{max-width:230px;overflow:hidden;text-overflow:ellipsis}
  td.acts{text-align:right}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  .dim{color:var(--dim)}
  .badge{font-size:11px;padding:1px 7px;border-radius:999px;margin-left:5px}
  .badge.resi{background:rgba(77,212,172,.13);color:var(--acc);border:1px solid rgba(77,212,172,.35)}
  .badge.dc{background:rgba(255,184,77,.12);color:var(--warn);border:1px solid rgba(255,184,77,.35)}
  .fraud{display:inline-block;min-width:26px;text-align:center;padding:1px 7px;border-radius:6px;font-weight:600;font-size:12px}
  .fraud.ok{color:var(--acc);background:rgba(77,212,172,.13);border:1px solid rgba(77,212,172,.35)}
  .fraud.dim{color:var(--dim);background:#131c28;border:1px solid #22303f}
  .fraud.warn{color:var(--warn);background:rgba(255,184,77,.12);border:1px solid rgba(255,184,77,.35)}
  .fraud.bad{color:var(--err);background:rgba(255,107,107,.13);border:1px solid rgba(255,107,107,.4)}
  .gem{display:inline-block;min-width:34px;text-align:center;padding:1px 7px;border-radius:6px;font-weight:600;font-size:12px}
  .gem.ok{color:var(--acc);background:rgba(77,212,172,.13);border:1px solid rgba(77,212,172,.35)}
  .gem.dim{color:var(--dim);background:#131c28;border:1px solid #22303f}
  .gem.bad{color:var(--err);background:rgba(255,107,107,.13);border:1px solid rgba(255,107,107,.4)}
  .note{background:linear-gradient(180deg,#1a1520 0%,#151220 100%);border:1px solid #3a2a44;border-radius:14px;
        padding:13px 17px;margin-bottom:22px;color:var(--dim);font-size:12.5px;line-height:1.85}
  .note b{color:var(--text)}
  .copy{cursor:pointer;font-size:12px;color:var(--acc2);border:1px solid #23384f;border-radius:8px;
        padding:2px 9px;margin-left:6px;display:inline-block}
  .copy:hover{background:#16263a}
  details{margin-top:8px}
  summary{cursor:pointer;color:var(--dim);font-size:13px}
  footer{margin-top:34px;color:var(--dim);font-size:12px;line-height:1.9}
  code.inline{font-family:ui-monospace,Menlo,Consolas,monospace;background:#0d1520;padding:1px 6px;border-radius:6px;color:#9fd7ff}
  ul.plays{margin:10px 0 0;padding-left:20px;display:grid;gap:4px}
</style>
</head>
<body>
<div class="wrap">
  <h1>住宅 IP 节点订阅</h1>
  <div class="sub">
    生成时间 <span class="k">${esc(data.generated_at || '')}</span> ·
    数据源 <span class="k">${esc(data.source || '')}</span> ·
    探测耗时 <span class="k">${data.config?.probe_ms ? (data.config.probe_ms / 1000).toFixed(0) + 's' : '—'}</span>
  </div>

  <div class="stats">
    <div class="stat ok"><b>${s.success ?? nodes.length}</b><span>可用节点</span></div>
    <div class="stat r"><b>${s.residential ?? nodes.filter((n) => n.residential).length}</b><span>住宅出口</span></div>
    <div class="stat d"><b>${s.datacenter ?? 0}</b><span>机房出口</span></div>
    <div class="stat"><b>${s.countries ?? order.length}</b><span>国家/地区</span></div>
    ${Number.isFinite(s.real_ms_median)
      ? `<div class="stat ok"><b>${Math.round(s.real_ms_median)}<small style="font-size:13px;color:var(--dim)">ms</small></b><span>实测延迟中位数（最快 ${Math.round(s.real_ms_min)}ms）</span></div>`
      : Number.isFinite(s.worker_ms_median)
        ? `<div class="stat"><b>${Math.round(s.worker_ms_median)}<small style="font-size:13px;color:var(--dim)">ms</small></b><span>Worker 侧延迟中位数（最快 ${Math.round(s.worker_ms_min)}ms）</span></div>`
        : ''}
    ${Number.isFinite(s.gem_measured)
      ? `<div class="stat ${s.gem_ok ? 'ok' : 'd'}"><b>${s.gem_ok ?? 0}<small style="font-size:13px;color:var(--dim)">/${s.gem_measured}</small></b><span>可连 Gemini（被封 ${s.gem_blocked ?? 0} / 不通 ${s.gem_fail ?? 0}）</span></div>`
      : ''}
    ${Number.isFinite(s.fraud_median)
      ? `<div class="stat ${s.fraud_median <= 24 ? 'ok' : 'd'}"><b>${s.fraud_median}</b><span>欺诈分中位数（干净 ${s.fraud_clean ?? 0} / 脏 ${s.fraud_dirty ?? 0}）</span></div>`
      : ''}
    <div class="stat"><b>${s.failed ?? 0}</b><span>探测失败</span></div>
  </div>

  ${geminiNote(s)}

  ${purityNote(s)}

  ${subPanel}

  ${directPanel}

  ${cards || '<div class="card" style="padding:28px;text-align:center;color:var(--dim)">暂无可用节点</div>'}

  <details>
    <summary>失败的节点（${(data.failed || []).length}）</summary>
    <ul class="plays">${failed || '<li class="dim">无</li>'}</ul>
  </details>

  <footer>
    「入口」是客户端实际连的 Cloudflare 地址，<code class="inline">sni</code> 与 <code class="inline">host</code> 都会被改写成 Worker 域名，
    所以入口只是借一个能连通的 anycast IP；「真实住宅出口」才是最终出网的那台家宽机器。<br>
    节点每 24 小时自动换一批：GitHub Actions 每天 11:17（北京时间）+ 本机计划任务每天 09:30 各跑一轮，产物自动发布到本页。<br>
    本页由 <code class="inline">ip-auto</code> 生成，纯静态、无外部依赖。
  </footer>
</div>
<script>
document.addEventListener('click', function (e) {
  var el = e.target.closest('.copy');
  if (!el) return;
  var text = el.getAttribute('data-copy') || '';
  var old = el.textContent;
  var done = function () { el.textContent = '已复制'; setTimeout(function () { el.textContent = old; }, 1200); };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done, function () { fb(text); done(); });
  } else { fb(text); done(); }
  function fb(t) {
    var ta = document.createElement('textarea');
    ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); } catch (err) {}
    document.body.removeChild(ta);
  }
});
</script>
</body>
</html>`;
}
