// Shared helpers: MediaPipe loading, video sources, audio, CSV, maths.
import { FilesetResolver, FaceLandmarker, ObjectDetector } from './vendor/vision_bundle.mjs';

export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
export const fmtTime = (sec) => {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h ? String(h).padStart(2, '0') + ':' : '') + String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
};
export const signed = (v) => (v >= 0 ? '+' : '-') + Math.abs(v).toFixed(2);
export const clock = (d = new Date()) => d.toTimeString().slice(0, 8);

let fileset;
async function getFileset() {
  fileset ||= await FilesetResolver.forVisionTasks('./vendor/wasm');
  return fileset;
}

/** Face landmarker with automatic GPU -> CPU fallback. */
export class Landmarker {
  constructor(numFaces) { this.numFaces = numFaces; this.ready = false; this.delegate = 'GPU'; }
  async init() { await this._make('GPU'); }
  async _make(delegate) {
    const fs = await getFileset();
    try { this.lm?.close(); } catch { /* ignore */ }
    try {
      this.lm = await FaceLandmarker.createFromOptions(fs, {
        baseOptions: { modelAssetPath: './models/face_landmarker.task', delegate },
        runningMode: 'VIDEO',
        numFaces: this.numFaces,
        outputFaceBlendshapes: true,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      this.delegate = delegate;
      this.ready = true;
    } catch (e) {
      if (delegate === 'GPU') return this._make('CPU');
      throw e;
    }
  }
  detect(video) {
    if (!this.ready) return null;
    try {
      return this.lm.detectForVideo(video, performance.now());
    } catch (e) {
      console.error('detect failed', e);
      if (this.delegate === 'GPU') { this.ready = false; this._make('CPU').catch(console.error); }
      return null;
    }
  }
}

/** Optional object detector (phones, books, laptops). */
export class ObjectSpotter {
  constructor(allow) { this.allow = allow; this.ready = false; }
  async init() {
    const fs = await getFileset();
    const mk = (delegate) => ObjectDetector.createFromOptions(fs, {
      baseOptions: { modelAssetPath: './models/efficientdet_lite0.tflite', delegate },
      runningMode: 'VIDEO',
      scoreThreshold: 0.4,
      maxResults: 6,
      categoryAllowlist: this.allow,
    });
    try { this.od = await mk('GPU'); } catch { this.od = await mk('CPU'); }
    this.ready = true;
  }
  detect(video) {
    if (!this.ready) return [];
    try { return this.od.detectForVideo(video, performance.now()).detections || []; } catch { return []; }
  }
}

export async function startCamera(video) {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Camera API unavailable. Use HTTPS or localhost.');
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
    audio: false,
  });
  video.srcObject = stream;
  await video.play();
  return stream;
}
export async function startFile(video, url) {
  video.srcObject = null;
  video.src = url;
  video.loop = true;
  video.muted = true;
  await video.play();
}
export function stopSource(video) {
  const s = video.srcObject;
  if (s) s.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
  video.removeAttribute('src');
  video.load();
}

// ---- audio ----
let actx;
export function initAudio() {
  try {
    actx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (actx.state === 'suspended') actx.resume();
  } catch { /* no audio */ }
}
function tone(freq, dur, type = 'square', vol = 0.15, when = 0) {
  if (!actx) return;
  const t0 = actx.currentTime + when;
  const o = actx.createOscillator(), g = actx.createGain();
  o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t0);
  g.gain.exponentialRampToValueAtTime(vol, t0 + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(actx.destination);
  o.start(t0); o.stop(t0 + dur + 0.05);
}
export const beep = () => { tone(880, 0.16); tone(660, 0.16, 'square', 0.15, 0.2); };
export const siren = () => { for (let i = 0; i < 4; i++) tone(i % 2 ? 700 : 1050, 0.28, 'sawtooth', 0.22, i * 0.3); };

// ---- csv ----
export function downloadCSV(filename, header, rows) {
  const esc = (v) => {
    v = String(v ?? '');
    if (/^[=+\-@]/.test(v)) v = "'" + v; // neutralise spreadsheet formulas
    return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  };
  const text = [header, ...rows].map((r) => r.map(esc).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

export function drawBrackets(ctx, x0, y0, x1, y1, color, lw) {
  const L = Math.min(x1 - x0, y1 - y0) * 0.22;
  ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.lineCap = 'square';
  ctx.beginPath();
  ctx.moveTo(x0, y0 + L); ctx.lineTo(x0, y0); ctx.lineTo(x0 + L, y0);
  ctx.moveTo(x1 - L, y0); ctx.lineTo(x1, y0); ctx.lineTo(x1, y0 + L);
  ctx.moveTo(x0, y1 - L); ctx.lineTo(x0, y1); ctx.lineTo(x0 + L, y1);
  ctx.moveTo(x1 - L, y1); ctx.lineTo(x1, y1); ctx.lineTo(x1, y1 - L);
  ctx.stroke();
}
