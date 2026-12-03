import fs from 'node:fs';
import { httpRequest } from '../src/http.mjs';

const TOK = fs.readFileSync('logs/gh-token', 'utf8').trim();
const REPO = 'jhz1053962051-sketch/ip-auto';
// 直连。2026-12-03 起 7897 对 api.github.com 已不通（连上就 502 / 超时），
// 而 api.github.com 直连是 200 —— 别再加 proxy。
const proxy = null;

async function api(path, opts = {}) {
  const r = await httpRequest(`https://api.github.com${path}`, {
    proxy,
    timeoutMs: 30000,
    headers: {
      Authorization: `Bearer ${TOK}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ip-auto-ops',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
    },
    method: opts.method || 'GET',
    body: opts.body || null,
  });
  if (r.status >= 300) throw new Error(`HTTP ${r.status} ${r.body.slice(0, 200)}`);
  return r.body ? JSON.parse(r.body) : null;
}

const cmd = process.argv[2] || 'runs';

if (cmd === 'runs') {
  const j = await api(`/repos/${REPO}/actions/runs?per_page=3`);
  for (const r of j.workflow_runs) {
    console.log(r.id, r.name, r.status, r.conclusion || '-', (r.head_sha || '').slice(0, 7), r.created_at);
  }
} else if (cmd === 'dispatch') {
  await api(`/repos/${REPO}/actions/workflows/deploy-pages.yml/dispatches`, {
    method: 'POST',
    body: JSON.stringify({ ref: 'main' }),
  });
  console.log('dispatched');
} else if (cmd === 'jobs') {
  const id = process.argv[3];
  const j = await api(`/repos/${REPO}/actions/runs/${id}/jobs`);
  for (const job of j.jobs) {
    console.log('JOB', job.name, job.status, job.conclusion);
    for (const s of job.steps) console.log('  ', s.number, s.name, s.conclusion);
  }
}
