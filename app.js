import {
  Landmarker, startCamera, startFile, stopSource, initAudio, beep, siren, downloadCSV,
  clamp, median, fmtTime, signed, clock,
} from './core.js';

const $ = (id) => document.getElementById(id);
const video = $('video'), canvas = $('view'), ctx = canvas.getContext('2d');
const spark = $('spark'), sctx = spark.getContext('2d');
const CY = '#3bf0c4', OK = '#35ff8a', WARN = '#ffb21a', BAD = '#ff3b4e';
const MONO = 'Consolas,"Courier New",monospace';

// MediaPipe face-mesh landmark groups
const R_EYE = [33, 246, 161, 160, 159, 158, 157, 173, 133, 155, 154, 153, 145, 144, 163, 7];
const L_EYE = [362, 398, 384, 385, 386, 387, 388, 466, 263, 249, 390, 373, 374, 380, 381, 382];
const LIPS = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185];

const S = {
  running: false, mirror: true, startedAt: 0, frames: 0, fpsAt: 0, lastT: -1, lastFrame: 0,
  base: null, calib: [], hasFace: false, lm: null, W: 1280, H: 720,
  ear: 0, closure: 0, jaw: 0, yaw: 0, pitch: 0,
  closed: false, closedSince: 0, closedLogged: false,
  samples: [], blinks: [], yawns: [], yawnSince: 0, yawnLogged: false, yawning: false,
  nodSince: 0, nodLogged: false, awaySince: 0, awayLogged: false, noFaceSince: 0, noFaceLogged: false,
  score: 0, level: 'ok', lastSiren: 0, flashUntil: 0, hist: [], histAt: 0,
  log: [], status: { kind: 'idle', text: 'STATUS: IDLE' }, reason: '',
};
window.__S = S;
let landmarker;

const sens = () => parseFloat($('sens').value) || 1;

// ---------- geometry ----------
const pt = (i) => ({ x: S.lm[i].x * S.W, y: S.lm[i].y * S.H });
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
function eyeEAR(i) { // [p1 outer, p2, p3, p4 inner, p5, p6]
  const [a, b, c, d, e, f] = i.map(pt);
  return (dist(b, f) + dist(c, e)) / (2 * dist(a, d) || 1e-6);
}
const blendScore = (res, name) => res?.categories?.find((c) => c.categoryName === name)?.score;

// ---------- events ----------
function addEvent(label, bad, extra = {}) {
  const now = performance.now();
  S.log.unshift({ t: new Date(), elapsed: (now - S.startedAt) / 1000, label, bad, score: Math.round(S.score), ...extra });
  if (S.log.length > 300) S.log.pop();
  if (bad) { S.flashUntil = now + 900; if ($('sound').checked) beep(); }
  renderLog();
}

// ---------- analysis ----------
function update(now, dt, res) {
  const lms = res?.faceLandmarks;
  S.hasFace = !!(lms && lms.length);
  if (!S.hasFace) {
    S.lm = null; S.closed = false; S.closedSince = 0; S.closedLogged = false;
    S.noFaceSince ||= now;
  } else {
    S.noFaceSince = 0; S.noFaceLogged = false;
    S.lm = lms[0];
    const bl = res.faceBlendshapes?.[0];
    const earR = eyeEAR([33, 160, 158, 133, 153, 144]), earL = eyeEAR([362, 385, 387, 263, 373, 380]);
    S.ear = (earR + earL) / 2;
    const bR = blendScore(bl, 'eyeBlinkRight'), bL = blendScore(bl, 'eyeBlinkLeft');
    S.closure = bR != null && bL != null ? (bR + bL) / 2 : null;
    S.jaw = blendScore(bl, 'jawOpen') ?? 0;
    const lm = S.lm;
    const w = (lm[454].x - lm[234].x) || 1e-6, h = (lm[152].y - lm[10].y) || 1e-6;
    const rawYaw = (lm[1].x - (lm[234].x + lm[454].x) / 2) / w;
    const rawPitch = (lm[1].y - lm[10].y) / h;

    if (!S.base) {
      S.calib.push({ ear: S.ear, closed: S.closure != null ? S.closure > 0.3 : false, yaw: rawYaw, pitch: rawPitch });
      if (S.calib.length >= 40) {
        const open = S.calib.filter((c) => !c.closed);
        S.base = {
          ear: median((open.length > 10 ? open : S.calib).map((c) => c.ear)),
          yaw: median(S.calib.map((c) => c.yaw)), pitch: median(S.calib.map((c) => c.pitch)),
        };
        S.calib = [];
      }
    }
    const b = S.base || { ear: 0.28, yaw: 0, pitch: 0 };
    S.yaw = rawYaw - b.yaw; S.pitch = rawPitch - b.pitch;
    const earClosed = S.ear < b.ear * 0.62;
    const closed = S.closure != null ? (S.closure > 0.5 || (S.closure > 0.35 && earClosed)) : earClosed;
    trackEyes(now, closed);
    S.yawningNow = S.jaw > 0.5;
  }
  if (!S.base) { S.status = { kind: 'calib', text: `CALIBRATING… ${Math.round((S.calib.length / 40) * 100)}%` }; return; }

  const k = sens();
  // sample for PERCLOS
  S.samples.push({ t: now, c: S.closed ? 1 : 0, dt });
  while (S.samples.length && now - S.samples[0].t > 60000) S.samples.shift();
  const tot = S.samples.reduce((a, s) => a + s.dt, 0) || 1;
  S.perclos = S.samples.reduce((a, s) => a + s.c * s.dt, 0) / tot;
  S.blinks = S.blinks.filter((t) => now - t < 60000);
  const span = Math.min(60, (now - S.startedAt) / 1000) || 1;
  S.blinkRate = S.blinks.length * (60 / Math.max(span, 10));

  // yawning (sustained wide-open mouth)
  if (S.hasFace && S.yawningNow) {
    S.yawnSince ||= now;
    if (!S.yawnLogged && now - S.yawnSince > 1000) { S.yawnLogged = true; S.yawns.push(now); addEvent('YAWN DETECTED', true); }
  } else { S.yawnSince = 0; S.yawnLogged = false; }
  S.yawning = S.yawnLogged && S.yawnSince;

  // head nodding / drooping
  if (S.hasFace && S.pitch > 0.08 * k) {
    S.nodSince ||= now;
    if (!S.nodLogged && now - S.nodSince > 1200) { S.nodLogged = true; addEvent('HEAD NODDING / DROOPING', true); }
  } else { S.nodSince = 0; S.nodLogged = false; }
  const nodDur = S.nodSince ? (now - S.nodSince) / 1000 : 0;

  // eyes off road / driver missing
  if (S.hasFace && Math.abs(S.yaw) > 0.2 * k) {
    S.awaySince ||= now;
    if (!S.awayLogged && now - S.awaySince > 2000) { S.awayLogged = true; addEvent('EYES OFF ROAD', true); }
  } else { S.awaySince = 0; S.awayLogged = false; }
  const noFaceDur = S.noFaceSince ? (now - S.noFaceSince) / 1000 : 0;
  if (noFaceDur > 2 && !S.noFaceLogged) { S.noFaceLogged = true; addEvent('DRIVER NOT DETECTED', true); }

  // score
  const closedDur = S.closed ? (now - S.closedSince) / 1000 : 0;
  S.closedDur = closedDur;
  const yawnRecent = S.yawns.filter((t) => now - t < 180000).length;
  let inst = 100 * clamp(
    0.5 * Math.min(1, (S.perclos * k) / 0.2) + 0.3 * Math.min(1, closedDur / 1.5) +
    0.1 * Math.min(1, yawnRecent / 2) + 0.1 * Math.min(1, nodDur / 1.5), 0, 1);
  if (closedDur >= 2 / k) inst = Math.max(inst, 85);
  else if (closedDur >= 1.2 / k) inst = Math.max(inst, 65);
  const tau = inst > S.score ? 0.4 : 6;
  S.score += (inst - S.score) * (1 - Math.exp(-dt / tau));
  S.score = clamp(S.score, 0, 100);

  const prev = S.level;
  S.level = S.score >= 60 ? 'bad' : S.score >= 30 ? 'warn' : 'ok';
  if (S.level === 'bad' && prev !== 'bad') addEvent('DROWSY: TAKE A BREAK', true, { score: Math.round(S.score) });
  else if (S.level === 'warn' && prev === 'ok') addEvent('Caution: signs of fatigue', false);
  else if (S.level === 'ok' && prev !== 'ok') addEvent('Back to alert', false);
  if (S.level === 'bad' && now - S.lastSiren > 1700) { S.lastSiren = now; if ($('sound').checked) siren(); }
  if (S.level === 'bad') S.flashUntil = Math.max(S.flashUntil, now + 300);

  // status text
  let reason = '';
  if (noFaceDur > 2) reason = 'DRIVER NOT DETECTED';
  else if (closedDur > 0.7) reason = `EYES CLOSED ${closedDur.toFixed(1)}s`;
  else if (S.yawnLogged && S.yawnSince) reason = 'YAWNING';
  else if (nodDur > 0.8) reason = 'HEAD NODDING';
  else if (S.awaySince && now - S.awaySince > 1200) reason = 'EYES OFF ROAD';
  else if (S.perclos * k > 0.15) reason = 'HEAVY EYELIDS';
  S.reason = reason;
  if (S.level === 'bad') S.status = { kind: 'alert', text: `!! DROWSINESS ALERT${reason ? ': ' + reason : ''} !!` };
  else if (S.level === 'warn' || reason) S.status = { kind: 'warn', text: `CAUTION${reason ? ': ' + reason : ': FATIGUE SIGNS'}` };
  else S.status = { kind: 'ok', text: 'STATUS: ALERT & FOCUSED' };

  if (now - S.histAt > 1000) { S.histAt = now; S.hist.push(S.score); if (S.hist.length > 300) S.hist.shift(); drawSpark(); }
}

function trackEyes(now, closed) {
  if (closed && !S.closed) { S.closed = true; S.closedSince = now; S.closedLogged = false; }
  else if (!closed && S.closed) {
    const d = (now - S.closedSince) / 1000;
    S.closed = false;
    if (d > 0.06 && d < 0.7) S.blinks.push(now);
    S.closedSince = 0;
  }
  if (S.closed && !S.closedLogged && (now - S.closedSince) > 1000) {
    S.closedLogged = true; addEvent('EYES CLOSED > 1s', true);
  }
}

// ---------- drawing ----------
function poly(idx, color, lw, fill) {
  const mx = (x) => (S.mirror ? 1 - x : x);
  ctx.beginPath();
  idx.forEach((i, n) => { const p = S.lm[i]; const x = mx(p.x) * S.W, y = p.y * S.H; n ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.closePath();
  if (fill) { ctx.fillStyle = fill; ctx.fill(); }
  ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.stroke();
}

function drawFrame(now) {
  const W = S.W, H = S.H, s = W / 960;
  ctx.save();
  if (S.mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
  ctx.drawImage(video, 0, 0, W, H);
  ctx.restore();

  const kind = S.status.kind;
  if (now < S.flashUntil || kind === 'alert') {
    ctx.fillStyle = `rgba(255,30,50,${0.2 + 0.14 * Math.sin(now / 80)})`; ctx.fillRect(0, 0, W, H);
  }
  if (S.lm) {
    const ec = S.closed ? BAD : OK;
    poly(R_EYE, ec, 2 * s, S.closed ? 'rgba(255,59,78,.25)' : null);
    poly(L_EYE, ec, 2 * s, S.closed ? 'rgba(255,59,78,.25)' : null);
    poly(LIPS, S.yawnLogged && S.yawnSince ? BAD : 'rgba(59,240,196,.6)', 1.5 * s);
  }

  ctx.fillStyle = 'rgba(2,10,16,.78)'; ctx.fillRect(0, 0, W, 34 * s);
  ctx.textBaseline = 'middle'; ctx.font = `bold ${15 * s}px ${MONO}`;
  ctx.fillStyle = CY; ctx.textAlign = 'left'; ctx.fillText('AI DRIVER DROWSINESS DETECTOR', 14 * s, 17 * s);
  ctx.textAlign = 'right'; ctx.fillStyle = '#9ff';
  ctx.fillText(`SCORE: ${Math.round(S.score)}   EVENTS: ${S.log.filter((l) => l.bad).length}`, W - 14 * s, 17 * s);
  ctx.textAlign = 'left';

  // score bar
  const bh = H * 0.55, bx = W - 22 * s, by = H * 0.2, f = S.score / 100;
  ctx.fillStyle = 'rgba(255,255,255,.12)'; ctx.fillRect(bx, by, 8 * s, bh);
  ctx.fillStyle = S.score >= 60 ? BAD : S.score >= 30 ? WARN : OK;
  ctx.fillRect(bx, by + bh * (1 - f), 8 * s, bh * f);

  const ph = 62 * s, py = H - ph - 12 * s, px = 12 * s, pw = W - 24 * s;
  const col = { ok: OK, warn: WARN, alert: BAD, calib: CY, idle: CY }[kind];
  ctx.fillStyle = 'rgba(2,10,16,.78)'; ctx.fillRect(px, py, pw, ph);
  ctx.strokeStyle = col; ctx.lineWidth = 1.5 * s; ctx.strokeRect(px, py, pw, ph);
  ctx.fillStyle = col; ctx.font = `bold ${20 * s}px ${MONO}`;
  ctx.fillText(S.status.text + (kind === 'alert' ? '  PULL OVER SAFELY' : ''), px + 14 * s, py + 24 * s);
  ctx.fillStyle = '#7aa'; ctx.font = `${12 * s}px ${MONO}`;
  ctx.fillText(S.hasFace
    ? `ear ${S.ear.toFixed(2)}  perclos ${Math.round((S.perclos || 0) * 100)}%  blinks ${Math.round(S.blinkRate || 0)}/min  pitch ${signed(S.pitch)}  yaw ${signed(S.yaw)}`
    : 'no face detected: keep your face in view of the camera', px + 14 * s, py + 46 * s);
}

function drawSpark() {
  const W = spark.width, H = spark.height;
  sctx.clearRect(0, 0, W, H);
  for (const [v, c] of [[30, 'rgba(255,178,26,.35)'], [60, 'rgba(255,59,78,.35)']]) {
    sctx.strokeStyle = c; sctx.setLineDash([6, 6]); sctx.beginPath();
    const y = H - (v / 100) * (H - 8) - 4; sctx.moveTo(0, y); sctx.lineTo(W, y); sctx.stroke();
  }
  sctx.setLineDash([]);
  if (S.hist.length < 2) return;
  sctx.strokeStyle = S.score >= 60 ? BAD : S.score >= 30 ? WARN : OK; sctx.lineWidth = 3; sctx.beginPath();
  S.hist.forEach((v, i) => {
    const x = (i / 299) * W;
    const y = H - (v / 100) * (H - 8) - 4; i ? sctx.lineTo(x, y) : sctx.moveTo(x, y);
  });
  sctx.stroke();
}

// ---------- loop ----------
function loop() {
  if (!S.running) return;
  requestAnimationFrame(loop);
  if (video.readyState < 2 || !video.videoWidth) return;
  if (canvas.width !== video.videoWidth) { canvas.width = S.W = video.videoWidth; canvas.height = S.H = video.videoHeight; }
  const now = performance.now();
  if (video.currentTime !== S.lastT || !video.paused) {
    S.lastT = video.currentTime;
    const res = landmarker.detect(video);
    if (res) {
      const dt = Math.min(0.25, (now - (S.lastFrame || now)) / 1000) || 0.033;
      S.lastFrame = now;
      update(now, dt, res);
    }
  }
  drawFrame(now);
  S.frames++;
  if (now - S.fpsAt > 1000) { $('sFps').textContent = S.frames; S.frames = 0; S.fpsAt = now; }
  renderStats(now);
}

function renderStats(now) {
  $('sTime').textContent = fmtTime((now - S.startedAt) / 1000);
  $('sScore').textContent = Math.round(S.score);
  const lv = { ok: ['ALERT', OK], warn: ['CAUTION', WARN], bad: ['DROWSY', BAD] }[S.level];
  const el = $('sLevel'); el.textContent = lv[0]; el.style.color = lv[1];
  $('sPerclos').textContent = Math.round((S.perclos || 0) * 100) + '%';
  $('sBlinks').textContent = Math.round(S.blinkRate || 0);
  $('sYawns').textContent = S.yawns.length;
  $('sEar').textContent = S.ear.toFixed(2);
}

// ---------- UI ----------
function renderLog() {
  const el = $('log');
  el.replaceChildren(...S.log.slice(0, 60).map((e) => {
    const d = document.createElement('div'); d.className = 'entry' + (e.bad ? '' : ' info');
    const w = document.createElement('div');
    const t = document.createElement('div'); t.className = 't'; t.textContent = `${clock(e.t)}  (+${fmtTime(e.elapsed)})  score ${e.score}`;
    const m = document.createElement('div'); m.className = 'm'; m.textContent = e.label;
    w.append(t, m); d.append(w); return d;
  }));
  $('csv').disabled = $('clear').disabled = S.log.length === 0;
}
function setPill(text, cls) { const p = $('pill'); p.textContent = text; p.className = 'pill ' + (cls || ''); }
function showErr(msg) { $('err').textContent = msg || ''; }

function resetState() {
  Object.assign(S, {
    base: null, calib: [], samples: [], blinks: [], yawns: [], yawnSince: 0, yawnLogged: false, nodSince: 0, nodLogged: false,
    awaySince: 0, awayLogged: false, noFaceSince: 0, noFaceLogged: false, closed: false, closedSince: 0, closedLogged: false,
    score: 0, level: 'ok', hist: [], perclos: 0, blinkRate: 0, lastFrame: 0, flashUntil: 0, hasFace: false, lm: null,
  });
}

async function boot(sourceFn) {
  showErr(''); initAudio();
  $('startCam').disabled = true; setPill('LOADING MODEL…');
  try {
    if (!landmarker) { landmarker = new Landmarker(1); await landmarker.init(); }
    await sourceFn();
  } catch (e) {
    console.error(e);
    const name = e?.name;
    showErr(name === 'NotAllowedError' ? 'Camera permission was denied. Allow camera access and try again.'
      : name === 'NotFoundError' ? 'No camera found on this device.' : 'Could not start: ' + (e?.message || e));
    setPill('ERROR', 'err'); $('startCam').disabled = false; return;
  }
  resetState(); S.log = []; renderLog(); drawSpark();
  S.running = true; S.startedAt = performance.now(); S.fpsAt = S.startedAt;
  $('splash').classList.add('hide'); $('stop').disabled = false; setPill('● LIVE', 'live');
  loop();
}

$('startCam').addEventListener('click', () => { S.mirror = true; boot(() => startCamera(video)); });
$('file').addEventListener('change', (e) => {
  const f = e.target.files[0]; if (!f) return;
  S.mirror = false; boot(() => startFile(video, URL.createObjectURL(f)));
});
$('stop').addEventListener('click', () => {
  S.running = false; stopSource(video);
  $('splash').classList.remove('hide'); $('startCam').disabled = false; $('stop').disabled = true; setPill('STOPPED');
});
const recal = () => { resetState(); };
$('recal').addEventListener('click', () => { if (S.running) recal(); });
window.addEventListener('keydown', (e) => { if ((e.key === 'c' || e.key === 'C') && S.running && !/INPUT|SELECT/.test(e.target.tagName)) recal(); });
$('clear').addEventListener('click', () => { S.log = []; renderLog(); });
$('csv').addEventListener('click', () => {
  downloadCSV(`drowsiness-events-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`,
    ['timestamp', 'elapsed_seconds', 'event', 'severity', 'drowsiness_score'],
    [...S.log].reverse().map((e) => [e.t.toISOString(), e.elapsed.toFixed(1), e.label, e.bad ? 'alert' : 'info', e.score]));
});

const qv = new URLSearchParams(location.search).get('video');
if (qv) { S.mirror = false; boot(() => startFile(video, qv)); }
