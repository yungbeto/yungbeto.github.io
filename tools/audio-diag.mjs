// Audio diagnostic for the homepage's sound engine (index.html).
//
// Renders the audio graph offline in headless Chromium, in quarter-second slices, and reports:
//   CPU         how long each slice took to compute (as a share of real time), around chord changes vs elsewhere
//   levels      peaks going into the tape saturation (it hard-clips at 1.0), into the limiter, and at the output
//   clicks      sudden discontinuities in the output (second-difference spikes)
//   scheduling  the JavaScript run and audio nodes created per slice (what lands on the main thread live)
// and writes the render to a WAV to listen to. Math.random is fixed, so runs of two versions compare fairly.
//
// What it can't show: anything that only happens live, e.g. a browser's own resampling (the Firefox pops of
// Dec 2026 were Firefox converting a 24 kHz context to the device rate; offline renders were clean).
//
// Usage (from the repo root; needs Playwright with Chromium, e.g. `npx playwright install chromium`):
//   node tools/audio-diag.mjs [--ref <git-ref>] [--seconds 180] [--rate 24000] [--out /tmp/audio-diag]
//   --ref      measure a committed version instead of the working copy (e.g. --ref HEAD~1)
//   --rate     sample rate to render at: 24000 as most browsers run it, 48000 as Firefox on a Mac does
//   --out      path prefix for <out>.json and <out>.wav (keep them out of the repo; the site is public)
// It hooks into a few lines of index.html by text (below); if those lines change, update the hooks.
import { createRequire } from 'module';
import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';

const arg = (name, dflt) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : dflt; };
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const ref = arg('ref', null), secsArg = arg('seconds', '180'), rate = +arg('rate', '24000');
const outPrefix = arg('out', path.join(os.tmpdir(), 'audio-diag'));
const out = outPrefix + '.json';

// Playwright: a normal install, or one cached by `npx playwright`
async function loadPlaywright() {
  try { return await import('playwright'); } catch (_) { /* fall through */ }
  const npx = path.join(os.homedir(), '.npm', '_npx');
  for (const d of fs.existsSync(npx) ? fs.readdirSync(npx) : []) {
    const p = path.join(npx, d, 'node_modules', 'playwright');
    if (fs.existsSync(p)) return createRequire(path.join(npx, d, 'node_modules', '/'))('playwright');
  }
  throw new Error('Playwright not found: run `npm i -D playwright` or `npx playwright install chromium` first');
}
const { chromium } = await loadPlaywright();

let html = (ref ? execFileSync('git', ['-C', ROOT, 'show', `${ref}:index.html`], { encoding: 'utf8', maxBuffer: 1 << 26 })
  : fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8'))
  .replace(/<script[^>]*cloud\.umami\.is[^>]*><\/script>/, '');   // no analytics visits from test runs
const inject = (find, add, after = true) => {
  if (!html.includes(find)) throw new Error('hook not found in index.html: ' + find);
  html = html.replace(find, after ? find + add : add + find);
};
inject('function transportSeconds() {', 'window.__bench = { buildAudio, A };\n      ', false);
inject('const satDrive = mkGain(0.92);', ' A.satDrive = satDrive;');
inject('const clips = [];', ' A.clips = clips;');

// a tiny static server for the media files; the page itself is the hooked copy above
const TYPES = { '.js': 'text/javascript', '.json': 'application/json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  const p = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  if (!p.startsWith(ROOT) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(p)] || 'application/octet-stream' });
  fs.createReadStream(p).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/`;
console.log(`measuring ${ref ? 'index.html at ' + ref : 'working-copy index.html'}, ${secsArg} s at ${rate} Hz`);

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('pageerror', e => console.log('[pageerror]', e.message));
// errors, and the engine's own warnings ([drift] …); not the headless browser's WebGL and autoplay chatter
page.on('console', m => { if (m.type() === 'error' || (m.type() === 'warning' && m.text().includes('[drift]'))) console.log('[page ' + m.type() + ']', m.text()); });
await page.route(base, r => r.fulfill({ body: html, contentType: 'text/html' }));
await page.goto(base);
await page.waitForFunction(() => window.Tone && window.__bench);

const res = await page.evaluate(async ({ secs, SR }) => {
  let a = 42;                                            // fixed Math.random, so versions compare fairly
  Math.random = () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const SLICE = 0.25, N = Math.round(SLICE * SR);
  // a native OfflineAudioContext (Tone's default wrapper has no suspend(), which the slicing needs)
  const off = new Tone.OfflineContext(new OfflineAudioContext(2, secs * SR, SR));
  Tone.setContext(off);
  const raw = off.rawContext;
  if (typeof raw.suspend !== 'function') throw new Error('no suspend() on ' + raw.constructor.name);
  const { A } = window.__bench;
  await window.__bench.buildAudio({ n: 0x1234abcd, speed: 400, density: 4, label: 'bench' });
  const want = (await (await fetch('media/manifest.json')).json()).length;
  for (let i = 0; i < 60 && A.clips.length < want; i++) await new Promise(r => setTimeout(r, 500));
  await new Promise(r => setTimeout(r, 4000));         // lazy reverbs (built 1.8 s / 3.4 s after start)

  const tap = node => {                                  // stereo peak probe
    const sp = raw.createChannelSplitter(2), an = [raw.createAnalyser(), raw.createAnalyser()];
    an.forEach((x, i) => { x.fftSize = 32768; sp.connect(x, i); });
    if (node.connect && !(node instanceof AudioNode)) node.connect(sp); else node.connect(sp);
    const buf = new Float32Array(32768);
    return () => { let pk = 0, over = 0; for (const x of an) { x.getFloatTimeDomainData(buf); for (let i = 32768 - N; i < 32768; i++) { const v = Math.abs(buf[i]); if (v > pk) pk = v; if (v >= 1) over++; } } return [pk, over]; };
  };
  const satIn = tap(A.satDrive), limIn = tap(A.master);

  // count every audio node created (all create* methods on the context)
  let made = 0;
  for (const k of Object.getOwnPropertyNames(BaseAudioContext.prototype)) {
    if (!k.startsWith('create') || k === 'createBuffer' || k === 'createPeriodicWave') continue;
    const f = BaseAudioContext.prototype[k];
    if (typeof f === 'function') BaseAudioContext.prototype[k] = function (...a) { made++; return f.apply(this, a); };
  }
  const rows = [];
  let tMark = 0, jsMs = 0, madeHere = 0;
  for (let k = 1; k * SLICE < secs - 1e-9; k++) {
    const at = k * SLICE;
    raw.suspend(at).then(() => {
      const ms = performance.now() - tMark;
      const [sp, so] = satIn(), [lp] = limIn();
      rows.push({ t: +(at - SLICE).toFixed(2), ms: +ms.toFixed(2), satPeak: +sp.toFixed(3), satOver: so, limPeak: +lp.toFixed(3), jsMs: +jsMs.toFixed(2), nodes: madeHere });
      // the scheduling JavaScript for the next slice (what runs on the main thread live), timed
      const j0 = performance.now(), m0 = made;
      while (off._currentTime < at + SLICE && off._currentTime <= secs) { off.emit('tick'); off._currentTime += 128 / SR; }
      tMark = performance.now();
      jsMs = tMark - j0; madeHere = made - m0;
      raw.resume();
    });
  }
  while (off._currentTime < SLICE) { off.emit('tick'); off._currentTime += 128 / SR; }
  tMark = performance.now();
  const buf = await raw.startRendering();
  // final output peaks per slice
  for (let s = 0; s < rows.length; s++) {
    let pk = 0;
    for (let c = 0; c < 2; c++) { const d = buf.getChannelData(c); for (let i = s * N; i < (s + 1) * N && i < d.length; i++) { const v = Math.abs(d[i]); if (v > pk) pk = v; } }
    rows[s].outPeak = +pk.toFixed(3);
  }
  // Click scan: the second difference (x[n] − 2x[n−1] + x[n−2]) is tiny for smooth audio and jumps at a
  // discontinuity. Compare each 5 ms window's max against the median of its surrounding ~2 s.
  const W = 120, L = buf.getChannelData(0), R = buf.getChannelData(1), win = [];
  for (let s = 0; s + W <= L.length; s += W) {
    let m = 0;
    for (let i = Math.max(2, s); i < s + W; i++) {
      const dl = Math.abs(L[i] - 2 * L[i - 1] + L[i - 2]), dr = Math.abs(R[i] - 2 * R[i - 1] + R[i - 2]);
      if (dl > m) m = dl; if (dr > m) m = dr;
    }
    win.push(m);
  }
  const clicks = [];
  for (let j = 0; j < win.length; j++) {
    const nb = win.slice(Math.max(0, j - 200), j + 200).sort((a, b) => a - b), med = nb[nb.length >> 1] || 1e-9;
    if (win[j] > med * 6 && win[j] > 1e-4) clicks.push({ t: +((j * W) / SR).toFixed(3), ratio: +(win[j] / med).toFixed(1) });
  }
  // 16-bit WAV of the render, to listen to
  const n = buf.length, bytes = new Uint8Array(44 + n * 4), dv = new DataView(bytes.buffer);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) bytes[o + i] = s.charCodeAt(i); };
  str(0, 'RIFF'); dv.setUint32(4, 36 + n * 4, true); str(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, 2, true); dv.setUint32(24, SR, true); dv.setUint32(28, SR * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 16, true);
  str(36, 'data'); dv.setUint32(40, n * 4, true);
  for (let i = 0; i < n; i++) {
    dv.setInt16(44 + i * 4, Math.max(-1, Math.min(1, L[i])) * 32767, true);
    dv.setInt16(46 + i * 4, Math.max(-1, Math.min(1, R[i])) * 32767, true);
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return { rows, clips: A.clips.length, want, clicks, wav: btoa(bin) };
}, { secs: +secsArg, SR: rate });

const wavPath = outPrefix + '.wav';
fs.writeFileSync(wavPath, Buffer.from(res.wav, 'base64'));
delete res.wav;
fs.writeFileSync(out, JSON.stringify(res));
const rows = res.rows;
console.log('audio written to', fs.realpathSync(wavPath));
const sinceChange = t => ((t - 0.3) % 28 + 28) % 28;               // chord changes at 0.3 s + 28 s·k
const fmtClick = c => { const d = sinceChange(c.t), rel = d > 14 ? d - 28 : d; return `${c.t}s (${rel >= 0 ? '+' : ''}${rel.toFixed(2)}s from change, ×${c.ratio})`; };
const atChange = res.clicks.filter(c => { const d = sinceChange(c.t); return d < 0.6 || d > 27.4; });
console.log(`click candidates: ${res.clicks.length} total, ${atChange.length} within ±0.6 s of a chord change`);
console.log('  at changes:', atChange.map(fmtClick).join('\n              ') || 'none');
console.log('  strongest overall:', [...res.clicks].sort((a, b) => b.ratio - a.ratio).slice(0, 10).map(fmtClick).join('\n                    '));
console.log(`clips decoded: ${res.clips}/${res.want}`);
const mean = rows.reduce((s, r) => s + r.ms, 0) / rows.length;
console.log(`mean slice ${mean.toFixed(1)} ms per 250 ms of audio (${(mean / 2.5).toFixed(1)}% of realtime)`);
const near = r => { const x = (r.t - 0.3) % 28; return x > 25 || x < 1.5; };   // ~3 s before → 1.5 s after a change
const avg = f => { const s = rows.filter(f); return s.reduce((q, r) => q + r.ms, 0) / s.length; };
console.log(`around chord changes: ${avg(near).toFixed(1)} ms   elsewhere: ${avg(r => !near(r)).toFixed(1)} ms`);
console.log('slowest slices:', [...rows].sort((a, b) => b.ms - a.ms).slice(0, 8).map(r => `${r.t}s:${r.ms}ms`).join('  '));
console.log('loudest at saturation input:', [...rows].sort((a, b) => b.satPeak - a.satPeak).slice(0, 8).map(r => `${r.t}s:${r.satPeak}${r.satOver ? '(' + r.satOver + ' clipped)' : ''}`).join('  '));
console.log('loudest at limiter input:', [...rows].sort((a, b) => b.limPeak - a.limPeak).slice(0, 8).map(r => `${r.t}s:${r.limPeak}`).join('  '));
console.log('max output peak:', Math.max(...rows.map(r => r.outPeak)));
const ch = r => { const d = sinceChange(r.t); return d < 0.5 || d > 27.5; };
const avgOf = (f, k) => { const s = rows.filter(f); return s.reduce((q, r) => q + r[k], 0) / s.length; };
console.log(`scheduling JS per slice: around changes ${avgOf(ch, 'jsMs').toFixed(1)} ms, elsewhere ${avgOf(r => !ch(r), 'jsMs').toFixed(2)} ms`);
console.log(`nodes created per slice: around changes ${avgOf(ch, 'nodes').toFixed(0)}, elsewhere ${avgOf(r => !ch(r), 'nodes').toFixed(1)}`);
console.log('heaviest scheduling slices:', [...rows].sort((a, b) => b.jsMs - a.jsMs).slice(0, 10).map(r => `${r.t}s: ${r.jsMs}ms, ${r.nodes} nodes`).join('\n                            '));
await browser.close();
server.close();
