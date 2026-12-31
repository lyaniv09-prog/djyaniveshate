// Shared DSP core: MDX-Net chunk STFT/iSTFT, WAV parsing, resampling,
// BPM detection, overlap-add, beat shaping and acapella effect presets.
// Used by both server actions (finalize) and the privileged handler
// (decode + inference), so preview and download always match.

export const SR = 44100;
export const N_FFT = 7680;
export const HOP = 1024;
export const DIM_F = 3072;
export const DIM_T = 96; // Render Free 512MB: 256-frame inference peaked ~700MB RSS; 96 frames peaks ~390MB
export const CHUNK_SAMPLES = HOP * (DIM_T - 1); // 97280 = 2.21s
export const STEP_SAMPLES = HOP * 80; // 1.86s step, 0.35s crossfade
export const COMPENSATE = 1.009;
export const MAX_SECONDS = 480;

export function chunkCountFor(samples: number): number {
  if (samples <= CHUNK_SAMPLES) return 1;
  return Math.ceil((samples - CHUNK_SAMPLES) / STEP_SAMPLES) + 1;
}

/* ---------------- FFT (mixed radix for 7680 = 2^9*3*5, radix-2) -------- */

function makeMixedFFT(n: number) {
  const factors: number[] = [];
  let m = n;
  for (const q of [2, 3, 5]) {
    while (m % q === 0) {
      factors.push(q);
      m /= q;
    }
  }
  if (m > 1) factors.push(m);
  const twCache = new Map<string, { cos: Float32Array; sin: Float32Array }>();
  const scratch: { tr: Float32Array; ti: Float32Array }[] = [];
  function twiddles(nn: number, pp: number, sub: number, inverse: boolean) {
    const key = nn + (inverse ? "i" : "f");
    const hit = twCache.get(key);
    if (hit) return hit;
    const cos = new Float32Array(pp * pp * sub);
    const sin = new Float32Array(pp * pp * sub);
    for (let r = 0; r < pp; r++)
      for (let r2 = 0; r2 < pp; r2++)
        for (let k = 0; k < sub; k++) {
          const ang = (inverse ? 2 : -2) * Math.PI * ((r * k) / nn + (r * r2) / pp);
          const idx = (r * pp + r2) * sub + k;
          cos[idx] = Math.cos(ang);
          sin[idx] = Math.sin(ang);
        }
    const tw = { cos, sin };
    twCache.set(key, tw);
    return tw;
  }
  function rec(
    re: Float32Array, im: Float32Array, off: number, stride: number,
    nn: number, fi: number, inverse: boolean, depth: number,
  ) {
    if (nn === 1) return;
    const pp = factors[fi] as number;
    const sub = nn / pp;
    for (let r = 0; r < pp; r++) rec(re, im, off + r * stride, stride * pp, sub, fi + 1, inverse, depth + 1);
    let sc = scratch[depth];
    if (!sc || sc.tr.length < nn) {
      sc = { tr: new Float32Array(nn), ti: new Float32Array(nn) };
      scratch[depth] = sc;
    }
    const { tr, ti } = sc;
    const tw = twiddles(nn, pp, sub, inverse);
    if (pp === 2) {
      for (let k = 0; k < sub; k++) {
        const i0 = off + k * 2 * stride;
        const i1 = off + (1 + k * 2) * stride;
        const a = 2 * sub + k;
        const b = 3 * sub + k;
        const xr = (re[i1] as number) * (tw.cos[a] as number) - (im[i1] as number) * (tw.sin[a] as number);
        const xi = (re[i1] as number) * (tw.sin[a] as number) + (im[i1] as number) * (tw.cos[a] as number);
        const yr = (re[i1] as number) * (tw.cos[b] as number) - (im[i1] as number) * (tw.sin[b] as number);
        const yi = (re[i1] as number) * (tw.sin[b] as number) + (im[i1] as number) * (tw.cos[b] as number);
        tr[k] = (re[i0] as number) + xr;
        ti[k] = (im[i0] as number) + xi;
        tr[sub + k] = (re[i0] as number) + yr;
        ti[sub + k] = (im[i0] as number) + yi;
      }
    } else {
      for (let k = 0; k < sub; k++) {
        for (let r2 = 0; r2 < pp; r2++) {
          let sr = 0;
          let si = 0;
          for (let r = 0; r < pp; r++) {
            const idx = off + (r + k * pp) * stride;
            const t = (r * pp + r2) * sub + k;
            const c = tw.cos[t] as number;
            const s = tw.sin[t] as number;
            sr += (re[idx] as number) * c - (im[idx] as number) * s;
            si += (re[idx] as number) * s + (im[idx] as number) * c;
          }
          tr[r2 * sub + k] = sr;
          ti[r2 * sub + k] = si;
        }
      }
    }
    for (let k = 0; k < nn; k++) {
      re[off + k * stride] = tr[k] as number;
      im[off + k * stride] = ti[k] as number;
    }
  }
  return (re: Float32Array, im: Float32Array, inverse: boolean) => {
    rec(re, im, 0, 1, n, 0, inverse, 0);
    if (inverse) {
      for (let i = 0; i < n; i++) {
        re[i] = (re[i] as number) / n;
        im[i] = (im[i] as number) / n;
      }
    }
  };
}

const fft7680 = makeMixedFFT(N_FFT);

export function makeFFT2(n: number) {
  const rev = new Uint32Array(n);
  const bits = Math.log2(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let j = 0; j < bits; j++) r = (r << 1) | ((i >> j) & 1);
    rev[i] = r;
  }
  const cos = new Float32Array(n / 2);
  const sin = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((-2 * Math.PI * i) / n);
    sin[i] = Math.sin((-2 * Math.PI * i) / n);
  }
  return (re: Float32Array, im: Float32Array, inverse: boolean) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i] as number;
      if (j > i) {
        let t = re[i] as number; re[i] = re[j] as number; re[j] = t;
        t = im[i] as number; im[i] = im[j] as number; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let j = 0; j < half; j++) {
          const tw = j * step;
          const wr = cos[tw] as number;
          const wi = inverse ? -(sin[tw] as number) : (sin[tw] as number);
          const a = i + j;
          const b = a + half;
          const xr = (re[b] as number) * wr - (im[b] as number) * wi;
          const xi = (re[b] as number) * wi + (im[b] as number) * wr;
          re[b] = (re[a] as number) - xr;
          im[b] = (im[a] as number) - xi;
          re[a] = (re[a] as number) + xr;
          im[a] = (im[a] as number) + xi;
        }
      }
    }
    if (inverse) {
      for (let i = 0; i < n; i++) {
        re[i] = (re[i] as number) / n;
        im[i] = (im[i] as number) / n;
      }
    }
  };
}

/* ---------------- MDX chunk STFT / iSTFT ----------------
   Contract (Kim Vocal 2): 44.1kHz stereo, periodic Hann, centred
   reflect-padded STFT, first 3 bins zeroed, tensor [1,4,3072,256]
   = [L_re, L_im, R_re, R_im]. */

const hann = new Float32Array(N_FFT);
for (let i = 0; i < N_FFT; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N_FFT);

function reflectIndex(i: number, len: number): number {
  if (len <= 1) return 0;
  const period = 2 * (len - 1);
  let x = i % period;
  if (x < 0) x += period;
  return x < len ? x : period - x;
}

export function stftChunk(L: Float32Array, R: Float32Array): Float32Array {
  const out = new Float32Array(4 * DIM_F * DIM_T);
  const re = new Float32Array(N_FFT);
  const im = new Float32Array(N_FFT);
  const len = L.length;
  for (let ch = 0; ch < 2; ch++) {
    const src = ch === 0 ? L : R;
    for (let f = 0; f < DIM_T; f++) {
      const base = f * HOP - N_FFT / 2;
      for (let i = 0; i < N_FFT; i++) {
        const idx = base + i;
        const v = idx >= 0 && idx < len ? (src[idx] as number) : (src[reflectIndex(idx, len)] as number);
        re[i] = v * (hann[i] as number);
        im[i] = 0;
      }
      fft7680(re, im, false);
      const reOff = (ch * 2) * DIM_F * DIM_T + f;
      const imOff = (ch * 2 + 1) * DIM_F * DIM_T + f;
      for (let b = 0; b < DIM_F; b++) {
        out[reOff + b * DIM_T] = b < 3 ? 0 : (re[b] as number);
        out[imOff + b * DIM_T] = b < 3 ? 0 : (im[b] as number);
      }
    }
  }
  return out;
}

export function istftChunk(spec: Float32Array, outLen: number): { L: Float32Array; R: Float32Array } {
  const total = HOP * (DIM_T - 1) + N_FFT;
  const result: Float32Array[] = [];
  const re = new Float32Array(N_FFT);
  const im = new Float32Array(N_FFT);
  for (let ch = 0; ch < 2; ch++) {
    const acc = new Float32Array(total);
    const wsum = new Float32Array(total);
    const reOff = ch * 2 * DIM_F * DIM_T;
    const imOff = (ch * 2 + 1) * DIM_F * DIM_T;
    for (let f = 0; f < DIM_T; f++) {
      re.fill(0);
      im.fill(0);
      for (let b = 0; b < DIM_F; b++) {
        re[b] = spec[reOff + b * DIM_T + f] as number;
        im[b] = spec[imOff + b * DIM_T + f] as number;
      }
      // conjugate symmetry for bins above DIM_F
      for (let b = DIM_F; b < N_FFT; b++) {
        const src = N_FFT - b;
        if (src < DIM_F) {
          re[b] = re[src] as number;
          im[b] = -(im[src] as number);
        }
      }
      fft7680(re, im, true);
      const base = f * HOP;
      for (let i = 0; i < N_FFT; i++) {
        const w = hann[i] as number;
        acc[base + i] = (acc[base + i] as number) + (re[i] as number) * w * COMPENSATE;
        wsum[base + i] = (wsum[base + i] as number) + w * w;
      }
    }
    const out = new Float32Array(outLen);
    const shift = N_FFT / 2;
    for (let i = 0; i < outLen; i++) {
      const idx = i + shift;
      const w = wsum[idx] as number;
      out[i] = w > 1e-8 ? (acc[idx] as number) / w : 0;
    }
    result.push(out);
  }
  return { L: result[0] as Float32Array, R: result[1] as Float32Array };
}

/* ---------------- PCM16 helpers ---------------- */

export function floatToPcm16Base64(L: Float32Array, R: Float32Array): string {
  const n = L.length;
  const bytes = new Uint8Array(n * 4);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < n; i++) {
    view.setInt16(i * 4, clamp16(L[i] as number), true);
    view.setInt16(i * 4 + 2, clamp16(R[i] as number), true);
  }
  return bytesToBase64(bytes);
}

export function pcm16Base64ToFloat(b64: string): { L: Float32Array; R: Float32Array } {
  const bytes = base64ToBytes(b64);
  const n = Math.floor(bytes.length / 4);
  const L = new Float32Array(n);
  const R = new Float32Array(n);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let i = 0; i < n; i++) {
    L[i] = view.getInt16(i * 4, true) / 32768;
    R[i] = view.getInt16(i * 4 + 2, true) / 32768;
  }
  return { L, R };
}

function clamp16(v: number): number {
  const x = Math.round(v * 32767);
  return x > 32767 ? 32767 : x < -32768 ? -32768 : x;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  const CH = 32768;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

export function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/* ---------------- Resample to 44.1kHz stereo ---------------- */

export function toStereo44100(
  channels: Float32Array[], sampleRate: number,
): { L: Float32Array; R: Float32Array } {
  const inL = channels[0] ?? new Float32Array(0);
  const inR = channels[1] ?? inL;
  if (sampleRate === SR) return { L: inL, R: inR === inL ? new Float32Array(inL) : inR };
  const ratio = SR / sampleRate;
  const outLen = Math.floor(inL.length * ratio);
  const L = new Float32Array(outLen);
  const R = new Float32Array(outLen);
  // windowed-sinc-lite: linear interpolation with a short averaging kernel
  // when downsampling, plain linear when upsampling.
  const step = 1 / ratio;
  const radius = step > 1 ? Math.min(8, Math.ceil(step)) : 1;
  for (let i = 0; i < outLen; i++) {
    const center = i * step;
    let sumL = 0;
    let sumR = 0;
    let wsum = 0;
    const c0 = Math.floor(center);
    for (let k = c0 - radius + 1; k <= c0 + radius; k++) {
      if (k < 0 || k >= inL.length) continue;
      const d = Math.abs(center - k);
      const w = Math.max(0, 1 - d / (radius + 0.5));
      sumL += (inL[k] as number) * w;
      sumR += (inR[k] as number) * w;
      wsum += w;
    }
    L[i] = wsum > 0 ? sumL / wsum : 0;
    R[i] = wsum > 0 ? sumR / wsum : 0;
  }
  return { L, R };
}

/* ---------------- WAV parser (16/24/32-bit, float, extensible, RF64) --- */

export interface DecodedAudio {
  channels: Float32Array[];
  sampleRate: number;
}

export function wavInfo(bytes: Uint8Array): { frames: number; sampleRate: number; channels: number } {
  const full = parseWavHeader(bytes);
  return { frames: full.frames, sampleRate: full.sampleRate, channels: full.channels };
}

function parseWavHeader(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (off: number) =>
    String.fromCharCode(bytes[off] ?? 0, bytes[off + 1] ?? 0, bytes[off + 2] ?? 0, bytes[off + 3] ?? 0);
  const riff = tag(0);
  if ((riff !== "RIFF" && riff !== "RF64" && riff !== "RIFX") || tag(8) !== "WAVE") {
    throw new Error("not-wav");
  }
  const bigEndian = riff === "RIFX";
  let format = 1;
  let channels = 2;
  let sampleRate = 44100;
  let bitsPerSample = 16;
  let dataOff = -1;
  let dataSize = 0;
  let ds64DataSize = -1;
  let off = 12;
  while (off + 8 <= bytes.length) {
    const id = tag(off);
    let size = view.getUint32(off + 4, !bigEndian);
    const body = off + 8;
    if (id === "ds64" && size >= 28) {
      ds64DataSize = Number(view.getBigUint64(body + 8, true));
    } else if (id === "fmt ") {
      format = view.getUint16(body, !bigEndian);
      channels = view.getUint16(body + 2, !bigEndian);
      sampleRate = view.getUint32(body + 4, !bigEndian);
      bitsPerSample = view.getUint16(body + 14, !bigEndian);
      if (format === 0xfffe && size >= 40) {
        format = view.getUint16(body + 24, !bigEndian);
        const validBits = view.getUint16(body + 18, !bigEndian);
        if (validBits > 0) bitsPerSample = validBits;
      }
    } else if (id === "data") {
      dataOff = body;
      dataSize = size === 0xffffffff && ds64DataSize > 0 ? ds64DataSize : size;
      if (dataOff + dataSize > bytes.length) dataSize = bytes.length - dataOff;
      break;
    }
    if (size === 0xffffffff) break;
    off = body + size + (size % 2);
  }
  if (dataOff < 0 || channels < 1 || sampleRate < 4000) throw new Error("bad-wav");
  const bytesPerSample = Math.ceil(bitsPerSample / 8);
  const frameSize = bytesPerSample * channels;
  const frames = Math.floor(dataSize / frameSize);
  return { view, bigEndian, format, channels, sampleRate, bitsPerSample, dataOff, bytesPerSample, frameSize, frames };
}

export function parseWav(
  bytes: Uint8Array,
  fromFrame = 0,
  toFrame = Number.POSITIVE_INFINITY,
): DecodedAudio {
  const h = parseWavHeader(bytes);
  const { view, bigEndian, format, channels, sampleRate, bitsPerSample, dataOff, bytesPerSample, frameSize, frames } = h;
  const start = Math.max(0, Math.min(frames, Math.floor(fromFrame)));
  const count = Math.max(0, Math.min(frames, Math.floor(toFrame)) - start);
  const out: Float32Array[] = [];
  for (let c = 0; c < Math.min(channels, 2); c++) out.push(new Float32Array(count));
  for (let i = 0; i < count; i++) {
    for (let c = 0; c < Math.min(channels, 2); c++) {
      const p = dataOff + (start + i) * frameSize + c * bytesPerSample;
      let v = 0;
      if (format === 3) {
        v = bitsPerSample === 64
          ? view.getFloat64(p, !bigEndian)
          : view.getFloat32(p, !bigEndian);
      } else if (bitsPerSample === 8) {
        v = ((bytes[p] ?? 128) - 128) / 128;
      } else if (bitsPerSample === 16) {
        v = view.getInt16(p, !bigEndian) / 32768;
      } else if (bitsPerSample === 24) {
        let x = bigEndian
          ? ((bytes[p] ?? 0) << 16) | ((bytes[p + 1] ?? 0) << 8) | (bytes[p + 2] ?? 0)
          : (bytes[p] ?? 0) | ((bytes[p + 1] ?? 0) << 8) | ((bytes[p + 2] ?? 0) << 16);
        if (x & 0x800000) x -= 0x1000000;
        v = x / 8388608;
      } else if (bitsPerSample === 32) {
        v = view.getInt32(p, !bigEndian) / 2147483648;
      } else {
        throw new Error("bad-wav-bits");
      }
      (out[c] as Float32Array)[i] = v;
    }
  }
  return { channels: out, sampleRate };
}

export function sniffFormat(bytes: Uint8Array, ext: string): string {
  const head = String.fromCharCode(...bytes.subarray(0, 12));
  if (head.startsWith("RIFF") || head.startsWith("RF64") || head.startsWith("RIFX")) return "wav";
  if (head.startsWith("fLaC")) return "flac";
  if (head.startsWith("OggS")) return "ogg";
  if (head.startsWith("ID3") || (bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)) return "mp3";
  if (head.slice(4, 8) === "ftyp") return "m4a";
  const e = ext.toLowerCase().replace(".", "");
  if (["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "aiff", "aif"].includes(e)) return e;
  return "unknown";
}

/* ---------------- BPM detection (consensus, DJ range 55-190) ---------- */

export function detectBpmWindow(
  L: Float32Array, R: Float32Array, startSec: number, maxSec: number,
): { bpm: number; score: number; conf: number; combBpm: number; combScore: number } | null {
  const sr = SR;
  const start = Math.floor(startSec * sr);
  if (start >= L.length) return null;
  const count = Math.min(L.length - start, Math.floor(maxSec * sr));
  if (count < sr * 4) return null;
  const hop = 512;
  const win = 1024;
  const frames = Math.floor((count - win) / hop);
  if (frames < 200) return null;
  const env = new Float32Array(frames);
  const a = 1 - Math.exp((-2 * Math.PI * 180) / sr);
  let lowState = 0;
  const lowBuf = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const mono = ((L[start + i] as number) + (R[start + i] as number)) * 0.5;
    lowState += a * (mono - lowState);
    lowBuf[i] = lowState;
  }
  let prevLow = 0;
  let prevFull = 0;
  for (let f = 0; f < frames; f++) {
    let eLow = 0;
    let eFull = 0;
    const base = f * hop;
    for (let j = 0; j < win; j++) {
      const lv = lowBuf[base + j] as number;
      eLow += lv * lv;
      const mv = ((L[start + base + j] as number) + (R[start + base + j] as number)) * 0.5;
      eFull += mv * mv;
    }
    const logLow = Math.log(eLow / win + 1e-9);
    const logFull = Math.log(eFull / win + 1e-9);
    env[f] = Math.max(0, logLow - prevLow) + 0.6 * Math.max(0, logFull - prevFull);
    prevLow = logLow;
    prevFull = logFull;
  }
  let mean = 0;
  for (let i = 0; i < frames; i++) mean += env[i] as number;
  mean /= frames;
  let variance = 0;
  for (let i = 0; i < frames; i++) {
    env[i] = (env[i] as number) - mean;
    variance += (env[i] as number) * (env[i] as number);
  }
  variance /= frames;
  if (variance < 1e-12) return null;
  const fps = sr / hop;
  const acInt = (k: number): number => {
    if (k >= frames - 1) return 0;
    let sum = 0;
    for (let i = 0; i < frames - k; i++) sum += (env[i] as number) * (env[i + k] as number);
    return sum / (frames - k) / variance;
  };
  const acAt = (lag: number): number => {
    const lo = Math.floor(lag);
    const frac = lag - lo;
    return acInt(lo) * (1 - frac) + acInt(lo + 1) * frac;
  };
  const scoreAt = (bpm: number): number => {
    const lag = (fps * 60) / bpm;
    // anti-subharmonic: a strong correlation at half the lag means
    // the true beat is twice as fast, so penalise the half reading
    const sub = bpm * 2 <= 205 ? 0.26 * Math.max(0, acAt(lag / 2)) : 0;
    const val = acAt(lag) + 0.6 * acAt(lag * 2) + 0.4 * acAt(lag * 3) + 0.3 * acAt(lag * 4) - sub;
    const prior = Math.exp(-0.5 * Math.pow(Math.log(bpm / 105) / Math.LN2 / 0.85, 2));
    return val * (0.5 + 0.5 * prior);
  };
  let bestBpm = 0;
  let bestScore = -1;
  const scores: [number, number][] = [];
  for (let bpm = 55; bpm <= 190; bpm += 0.5) {
    const sc = scoreAt(bpm);
    scores.push([bpm, sc]);
    if (sc > bestScore) {
      bestScore = sc;
      bestBpm = bpm;
    }
  }
  for (let rb = bestBpm - 0.4; rb <= bestBpm + 0.41; rb += 0.1) {
    const rsc = scoreAt(rb);
    if (rsc > bestScore) {
      bestScore = rsc;
      bestBpm = rb;
    }
  }
  let second = 0;
  for (const [bpm, sc] of scores) {
    if (Math.abs(bpm - bestBpm) > 6 && sc > second) second = sc;
  }
  const ratio = second > 0 ? bestScore / second : 2;
  const conf = bestScore >= 0.35 && ratio >= 1.2 ? 2 : bestScore >= 0.22 ? 1 : 0;
  /* Second method: comb-filter tempogram. The onset envelope's
     spectrum peaks at the beat frequency and its harmonics; a
     half-tempo reading misses the odd harmonics, so this method
     disagrees with autocorrelation exactly where octave errors
     happen. Both vote in the consensus. */
  const N = 16384;
  const re = new Float32Array(N);
  const im = new Float32Array(N);
  const use = Math.min(frames, N);
  for (let i = 0; i < use; i++) {
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / use);
    re[i] = (env[i] as number) * w;
  }
  makeFFT2(N)(re, im, false);
  const mag = new Float32Array(N / 2);
  for (let i = 0; i < N / 2; i++) {
    mag[i] = Math.hypot(re[i] as number, im[i] as number);
  }
  const magAt = (bin: number): number => {
    const lo = Math.floor(bin);
    if (lo < 1 || lo >= N / 2 - 1) return 0;
    const frac = bin - lo;
    return (mag[lo] as number) * (1 - frac) + (mag[lo + 1] as number) * frac;
  };
  const combAt = (bpm: number): number => {
    const f0 = bpm / 60 / fps; // cycles per frame
    let sum = 0;
    for (let k = 1; k <= 8; k++) sum += magAt(f0 * k * N) / Math.sqrt(k);
    const prior = Math.exp(-0.5 * Math.pow(Math.log(bpm / 105) / Math.LN2 / 0.85, 2));
    return sum * (0.5 + 0.5 * prior);
  };
  let combBpm = 0;
  let combBest = -1;
  const combScores: [number, number][] = [];
  for (let bpm = 55; bpm <= 190; bpm += 0.5) {
    const sc = combAt(bpm);
    combScores.push([bpm, sc]);
    if (sc > combBest) {
      combBest = sc;
      combBpm = bpm;
    }
  }
  for (let rb = combBpm - 0.4; rb <= combBpm + 0.41; rb += 0.1) {
    const sc = combAt(rb);
    if (sc > combBest) {
      combBest = sc;
      combBpm = rb;
    }
  }
  let combSecond = 0;
  for (const [bpm, sc] of combScores) {
    if (Math.abs(bpm - combBpm) > 6 && sc > combSecond) combSecond = sc;
  }
  const combRatio = combSecond > 0 ? combBest / combSecond : 1;
  // vote weight from how clearly the comb peak beats its runner-up;
  // a flat tempogram barely votes
  const combScore = Math.max(0.05, Math.min(0.6, 1.3 * (combRatio - 1)));
  return { bpm: bestBpm, score: bestScore, conf, combBpm, combScore };
}

export function detectBpm(L: Float32Array, R: Float32Array, hintBpm = 0): BpmResult {
  const dur = L.length / SR;
  const windows: { startSec: number; maxSec: number }[] = [];
  if (dur < 35) {
    windows.push({ startSec: dur > 20 ? 5 : 0, maxSec: 90 });
  } else {
    const winLen = 40;
    const maxStart = Math.max(0, dur - winLen);
    for (const s of [5, dur * 0.18, dur * 0.35, dur * 0.52, dur * 0.68, dur * 0.85]) {
      const startSec = Math.min(Math.max(0, s), maxStart);
      if (!windows.some((w) => Math.abs(w.startSec - startSec) < 8)) {
        windows.push({ startSec, maxSec: winLen });
      }
    }
  }
  const perWindow = windows
    .map((w) => detectBpmWindow(L, R, w.startSec, w.maxSec))
    .filter((r): r is NonNullable<typeof r> => r !== null);
  const results: { bpm: number; score: number; conf: number }[] = [];
  for (const r of perWindow) {
    results.push({ bpm: r.bpm, score: r.score, conf: r.conf });
    if (r.combBpm) results.push({ bpm: r.combBpm, score: r.combScore, conf: 1 });
  }
  return consensusBpm(results, hintBpm);
}


/* BPM tag in the file itself (ID3 TBPM, FLAC/Ogg Vorbis BPM,
   MP4 tmpo) — the original BPM the DJ software wrote. Returns 0
   when absent or implausible. */
export function parseBpmTag(bytes: Uint8Array): number {
  const plausible = (v: number) => (v >= 40 && v <= 220 ? Math.round(v) : 0);
  const text = (from: number, to: number) => {
    let out = "";
    for (let i = from; i < Math.min(to, bytes.length); i++) {
      const c = bytes[i] as number;
      if (c === 0) continue;
      out += String.fromCharCode(c);
    }
    return out;
  };
  // ID3v2
  if (bytes.length > 10 && text(0, 3) === "ID3") {
    const major = bytes[3] as number;
    const size =
      ((bytes[6] as number) & 0x7f) * 0x200000 +
      ((bytes[7] as number) & 0x7f) * 0x4000 +
      ((bytes[8] as number) & 0x7f) * 0x80 +
      ((bytes[9] as number) & 0x7f);
    let pos = 10;
    const end = Math.min(bytes.length, 10 + size);
    while (pos + 10 <= end) {
      const id = text(pos, pos + 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      let frameSize: number;
      if (major === 4) {
        frameSize =
          ((bytes[pos + 4] as number) & 0x7f) * 0x200000 +
          ((bytes[pos + 5] as number) & 0x7f) * 0x4000 +
          ((bytes[pos + 6] as number) & 0x7f) * 0x80 +
          ((bytes[pos + 7] as number) & 0x7f);
      } else {
        frameSize =
          (bytes[pos + 4] as number) * 0x1000000 +
          (bytes[pos + 5] as number) * 0x10000 +
          (bytes[pos + 6] as number) * 0x100 +
          (bytes[pos + 7] as number);
      }
      if (frameSize <= 0 || pos + 10 + frameSize > end + 10) break;
      if (id === "TBPM") {
        const raw = text(pos + 10, pos + 10 + frameSize);
        const v = parseFloat(raw.replace(/[^0-9.]/g, ""));
        if (plausible(v)) return plausible(v);
      }
      if (id === "TXXX") {
        // Serato/Rekordbox-style custom frame: description\0value
        const raw = text(pos + 10, pos + 10 + frameSize);
        const m = raw.match(/bpm[^0-9]{0,4}([0-9]+(?:\.[0-9]+)?)/i);
        if (m) {
          const v = plausible(parseFloat(m[1] as string));
          if (v) return v;
        }
      }
      pos += 10 + frameSize;
    }
  }
  // FLAC / Ogg Vorbis comment + MP4 tmpo: bounded scan of the head
  const head = text(0, Math.min(bytes.length, 512 * 1024));
  // WAV LIST/INFO IBPM chunk
  const ibpm = head.indexOf("IBPM");
  if (ibpm >= 0) {
    const m = head.slice(ibpm + 4, ibpm + 24).match(/([0-9]+(?:\.[0-9]+)?)/);
    if (m) {
      const v = plausible(parseFloat(m[1] as string));
      if (v) return v;
    }
  }
  const vorbis = head.match(/(?:^|[^A-Z])BPM=([0-9]+(?:\.[0-9]+)?)/i);
  if (vorbis) {
    const v = plausible(parseFloat(vorbis[1] as string));
    if (v) return v;
  }
  const tmpo = head.indexOf("tmpo");
  if (tmpo >= 0 && tmpo + 10 < bytes.length) {
    // data atom after tmpo: size(4) 'data'(4) type(4) locale(4) value(2)
    const dataAt = head.indexOf("data", tmpo);
    if (dataAt >= 0 && dataAt + 14 < bytes.length) {
      const v = (bytes[dataAt + 12] as number) * 256 + (bytes[dataAt + 13] as number);
      if (plausible(v)) return plausible(v);
    }
  }
  return 0;
}

/* Explicit BPM written in the file name, e.g. "95Bpm" / "128 BPM".
   Used only to disambiguate half/double, never invented. */
export function bpmFromFilename(name: string): number {
  const ok = (v: number) => (v >= 55 && v <= 200 ? Math.round(v) : 0);
  const m = name.match(/(\d{2,3}(?:\.\d+)?)\s*bpm/i);
  if (m) return ok(parseFloat(m[1] as string));
  return 0;
}

export interface BpmResult {
  bpm: number;
  conf: number; // 0 low, 1 medium, 2 high
}

/* Multi-window consensus with half/double disambiguation: octave
   clusters support each other, then the octave is chosen by the
   hint (tag/filename) when present, else by support and a gentle
   DJ-range prior. */
export function consensusBpm(
  results: { bpm: number; score: number; conf: number }[],
  hintBpm = 0,
): BpmResult {
  const valid = results.filter((r) => r.bpm >= 40 && r.bpm <= 220);
  if (!valid.length) return { bpm: 0, conf: 0 };
  const clusters: { bpm: number; items: typeof valid; support: number }[] = [];
  for (const res of [...valid].sort((x, y) => x.bpm - y.bpm)) {
    let placed = clusters.find((c) => Math.abs(res.bpm - c.bpm) <= 2.5);
    if (!placed) {
      placed = { bpm: res.bpm, items: [], support: 0 };
      clusters.push(placed);
    }
    placed.items.push(res);
    placed.support += (0.35 + Math.max(0, res.score)) * (1 + res.conf * 0.35) + 0.25;
    let wSum = 0;
    let bSum = 0;
    for (const it of placed.items) {
      const w = 0.2 + Math.max(0, it.score);
      wSum += w;
      bSum += it.bpm * w;
    }
    placed.bpm = bSum / wSum;
  }
  const totalSupport = clusters.reduce((s, c) => s + c.support, 0);
  // fold octave-related clusters into families
  const families: { members: typeof clusters; support: number }[] = [];
  for (const c of clusters) {
    const fam = families.find((f) =>
      f.members.some((m) => {
        const ratio = c.bpm / m.bpm;
        return (
          Math.abs(ratio - 2) < 0.06 ||
          Math.abs(ratio - 0.5) < 0.03 ||
          Math.abs(ratio - 1.5) < 0.045 ||
          Math.abs(ratio - 2 / 3) < 0.02 ||
          Math.abs(ratio - 1) < 0.03
        );
      }),
    );
    if (fam) {
      fam.members.push(c);
      fam.support += c.support;
    } else {
      families.push({ members: [c], support: c.support });
    }
  }
  families.sort((x, y) => y.support - x.support);
  const family = families[0] as (typeof families)[number];
  const prior = (bpm: number) =>
    Math.exp(-0.5 * Math.pow(Math.log(bpm / 105) / Math.LN2 / 0.85, 2));
  let best = family.members[0] as (typeof clusters)[number];
  let bestKey = -1;
  for (const m of family.members) {
    let key = m.support * (0.55 + 0.45 * prior(m.bpm));
    if (hintBpm) {
      if (Math.abs(m.bpm - hintBpm) <= 2.5) key *= 3;
      else if (Math.abs(m.bpm * 2 - hintBpm) <= 5 || Math.abs(m.bpm / 2 - hintBpm) <= 2.5) key *= 0.4;
    }
    if (key > bestKey) {
      bestKey = key;
      best = m;
    }
  }
  const share = totalSupport > 0 ? family.support / totalSupport : 0;
  const avgConf =
    best.items.reduce((s, i) => s + i.conf, 0) / Math.max(1, best.items.length);
  let conf = share >= 0.6 && avgConf >= 1 ? 2 : share >= 0.4 ? 1 : 0;
  // Outside the core DJ range the half/double octave is genuinely
  // ambiguous from audio alone — never label it high confidence
  // without a tag/filename hint.
  if (!hintBpm && (best.bpm < 95 || best.bpm > 135)) conf = Math.min(conf, 1);
  return { bpm: Math.round(best.bpm), conf };
}

/* ---------------- Overlap-add of chunks ---------------- */

export function overlapAdd(
  chunks: { L: Float32Array; R: Float32Array }[],
  totalSamples: number,
): { L: Float32Array; R: Float32Array } {
  const L = new Float32Array(totalSamples);
  const R = new Float32Array(totalSamples);
  const wsum = new Float32Array(totalSamples);
  const overlap = CHUNK_SAMPLES - STEP_SAMPLES;
  chunks.forEach((chunk, ci) => {
    const start = ci * STEP_SAMPLES;
    const n = Math.min(chunk.L.length, totalSamples - start);
    for (let i = 0; i < n; i++) {
      let w = 1;
      if (ci > 0 && i < overlap) {
        const t = i / overlap;
        w = 0.5 - 0.5 * Math.cos(Math.PI * t);
      }
      if (ci < chunks.length - 1 && i >= chunk.L.length - overlap) {
        const t = (i - (chunk.L.length - overlap)) / overlap;
        w = Math.min(w, 0.5 + 0.5 * Math.cos(Math.PI * t));
      }
      const idx = start + i;
      L[idx] = (L[idx] as number) + (chunk.L[i] as number) * w;
      R[idx] = (R[idx] as number) + (chunk.R[i] as number) * w;
      wsum[idx] = (wsum[idx] as number) + w;
    }
  });
  for (let i = 0; i < totalSamples; i++) {
    const w = wsum[i] as number;
    if (w > 1e-6) {
      L[i] = (L[i] as number) / w;
      R[i] = (R[i] as number) / w;
    }
  }
  return { L, R };
}

/* ---------------- Beat shaping (drums/kick/bass from instrumental) ---- */

export function shapeBeat(L: Float32Array, R: Float32Array): { L: Float32Array; R: Float32Array } {
  const N = 2048;
  const hop = 1024;
  const bins = N / 2 + 1;
  const fft = makeFFT2(N);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sin((Math.PI * i) / N);
  const anchors: [number, number][] = [
    [20, 1], [100, 1], [180, 0.85], [300, 0.4], [800, 0.28], [1800, 0.34],
    [3200, 0.55], [6000, 0.75], [10000, 0.9], [16000, 0.85], [24000, 0.8],
  ];
  const beatWeight = new Float32Array(bins);
  for (let k = 0; k < bins; k++) {
    const f = (k * SR) / N;
    let bw = (anchors[anchors.length - 1] as [number, number])[1];
    if (f <= (anchors[0] as [number, number])[0]) bw = (anchors[0] as [number, number])[1];
    else {
      for (let a = 1; a < anchors.length; a++) {
        const [f1, w1] = anchors[a] as [number, number];
        if (f <= f1) {
          const [f0, w0] = anchors[a - 1] as [number, number];
          const t = (Math.log(f) - Math.log(f0)) / (Math.log(f1) - Math.log(f0));
          bw = w0 + (w1 - w0) * t;
          break;
        }
      }
    }
    beatWeight[k] = bw;
  }
  const len = L.length;
  const frames = Math.ceil(len / hop) + 1;
  const TW = 8;
  const RING = 2 * TW + 1;
  const ring = <T,>(make: () => T): T[] => Array.from({ length: RING }, make);
  const mReR = ring(() => new Float32Array(N));
  const mImR = ring(() => new Float32Array(N));
  const sReR = ring(() => new Float32Array(N));
  const sImR = ring(() => new Float32Array(N));
  const powR = ring(() => new Float32Array(bins));
  const timeSum = new Float64Array(bins);
  const outL = new Float32Array(len);
  const outR = new Float32Array(len);
  const oRe = new Float32Array(N);
  const oIm = new Float32Array(N);
  const pRe = new Float32Array(N);
  const pIm = new Float32Array(N);

  const loadFrame = (f: number) => {
    const slot = f % RING;
    const mRe = mReR[slot] as Float32Array;
    const mIm = mImR[slot] as Float32Array;
    const sRe = sReR[slot] as Float32Array;
    const sIm = sImR[slot] as Float32Array;
    const start = (f - 1) * hop;
    for (let i = 0; i < N; i++) {
      const idx = start + i;
      const lv = idx >= 0 && idx < len ? (L[idx] as number) : 0;
      const rv = idx >= 0 && idx < len ? (R[idx] as number) : 0;
      mRe[i] = ((lv + rv) * 0.5) * (win[i] as number);
      mIm[i] = 0;
      sRe[i] = ((lv - rv) * 0.5) * (win[i] as number);
      sIm[i] = 0;
    }
    fft(mRe, mIm, false);
    fft(sRe, sIm, false);
    const pow = powR[slot] as Float32Array;
    for (let b = 0; b < bins; b++) {
      pow[b] = (mRe[b] as number) ** 2 + (mIm[b] as number) ** 2;
      timeSum[b] = (timeSum[b] as number) + (pow[b] as number);
    }
  };
  const dropFrame = (f: number) => {
    const pow = powR[f % RING] as Float32Array;
    for (let b = 0; b < bins; b++) timeSum[b] = (timeSum[b] as number) - (pow[b] as number);
  };
  const emitFrame = (f: number, count: number) => {
    const slot = f % RING;
    const mRe = mReR[slot] as Float32Array;
    const mIm = mImR[slot] as Float32Array;
    const sRe = sReR[slot] as Float32Array;
    const sIm = sImR[slot] as Float32Array;
    const pow = powR[slot] as Float32Array;
    for (let b = 0; b < N; b++) {
      const bin = b < bins ? b : N - b;
      const sustained = Math.max(0, (timeSum[bin] as number) / count);
      const mag2 = pow[bin] as number;
      // transient ratio: drums spike above their sustained level,
      // sustained melody does not
      const ratio = mag2 / (sustained + 1e-12);
      const transient = Math.min(1, Math.max(0.06, (ratio - 0.55) / 1.6));
      const mask = (beatWeight[bin] as number) * (0.25 + 0.75 * transient);
      oRe[b] = (mRe[b] as number) * mask;
      oIm[b] = (mIm[b] as number) * mask;
      pRe[b] = (sRe[b] as number) * mask;
      pIm[b] = (sIm[b] as number) * mask;
    }
    fft(oRe, oIm, true);
    fft(pRe, pIm, true);
    const start = (f - 1) * hop;
    for (let i = 0; i < N; i++) {
      const idx = start + i;
      if (idx < 0 || idx >= len) continue;
      const w = win[i] as number;
      outL[idx] = (outL[idx] as number) + ((oRe[i] as number) + (pRe[i] as number)) * w;
      outR[idx] = (outR[idx] as number) + ((oRe[i] as number) - (pRe[i] as number)) * w;
    }
  };

  let loaded = 0;
  for (let f = 0; f < frames; f++) {
    while (loaded <= Math.min(frames - 1, f + TW)) {
      loadFrame(loaded);
      loaded++;
    }
    const count = Math.min(loaded, f + TW + 1) - Math.max(0, f - TW);
    emitFrame(f, Math.max(1, count));
    if (f - TW >= 0) dropFrame(f - TW);
  }
  return { L: outL, R: outR };
}

/* ---------------- Acapella effect presets (optional, off by default) -- */

export type EffectPreset = "dry" | "balanced" | "clean" | "natural" | "bold";

interface Biquad { b0: number; b1: number; b2: number; a1: number; a2: number }
function biquadCoeffs(type: "highpass" | "peaking" | "lowshelf", freq: number, q: number, gainDb: number): Biquad {
  const w0 = (2 * Math.PI * freq) / SR;
  const alpha = Math.sin(w0) / (2 * q);
  const cos = Math.cos(w0);
  if (type === "highpass") {
    const b0 = (1 + cos) / 2;
    const b1 = -(1 + cos);
    const b2 = (1 + cos) / 2;
    const a0 = 1 + alpha;
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: (-2 * cos) / a0, a2: (1 - alpha) / a0 };
  }
  const A = Math.pow(10, gainDb / 40);
  if (type === "peaking") {
    const b0 = 1 + alpha * A;
    const b1 = -2 * cos;
    const b2 = 1 - alpha * A;
    const a0 = 1 + alpha / A;
    return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: (-2 * cos) / a0, a2: (1 - alpha / A) / a0 };
  }
  const sq = 2 * Math.sqrt(A) * alpha;
  const b0 = A * (A + 1 - (A - 1) * cos + sq);
  const b1 = 2 * A * (A - 1 - (A + 1) * cos);
  const b2 = A * (A + 1 - (A - 1) * cos - sq);
  const a0 = A + 1 + (A - 1) * cos + sq;
  const a1 = -2 * (A - 1 + (A + 1) * cos);
  const a2 = A + 1 + (A - 1) * cos - sq;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function applyBiquad(x: Float32Array, c: Biquad): Float32Array {
  const out = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i] as number;
    const y = c.b0 * v + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    out[i] = y;
    x2 = x1; x1 = v; y2 = y1; y1 = y;
  }
  return out;
}

export function applyEffect(
  L: Float32Array, R: Float32Array, preset: EffectPreset,
): { L: Float32Array; R: Float32Array } {
  if (preset === "dry") return { L, R };
  const params = {
    balanced: { hp: 70, presence: 2, gateDb: -42, width: 0.9 },
    clean: { hp: 110, presence: 3, gateDb: -36, width: 0.75 },
    natural: { hp: 50, presence: 1, gateDb: -48, width: 1 },
    bold: { hp: 80, presence: 5, gateDb: -40, width: 0.85 },
  }[preset];
  let outL = applyBiquad(L, biquadCoeffs("highpass", params.hp, 0.707, 0));
  let outR = applyBiquad(R, biquadCoeffs("highpass", params.hp, 0.707, 0));
  outL = applyBiquad(outL, biquadCoeffs("peaking", 3800, 0.9, params.presence));
  outR = applyBiquad(outR, biquadCoeffs("peaking", 3800, 0.9, params.presence));
  // phrase gate: push down residual between phrases
  const thr = Math.pow(10, params.gateDb / 20);
  const attack = 1 - Math.exp(-1 / (0.004 * SR));
  const release = 1 - Math.exp(-1 / (0.09 * SR));
  let env = 0;
  let gain = 1;
  for (let i = 0; i < outL.length; i++) {
    const level = Math.max(Math.abs(outL[i] as number), Math.abs(outR[i] as number));
    env += (level > env ? attack : release) * (level - env);
    const target = env > thr ? 1 : Math.max(0.12, env / thr);
    gain += 0.002 * (target - gain);
    const mid = ((outL[i] as number) + (outR[i] as number)) * 0.5;
    const side = ((outL[i] as number) - (outR[i] as number)) * 0.5 * params.width;
    outL[i] = (mid + side) * gain;
    outR[i] = (mid - side) * gain;
  }
  return { L: outL, R: outR };
}

export function peakNormalize(L: Float32Array, R: Float32Array, ceiling = 0.98): void {
  let peak = 0;
  for (let i = 0; i < L.length; i++) {
    peak = Math.max(peak, Math.abs(L[i] as number), Math.abs(R[i] as number));
  }
  if (peak > ceiling) {
    const g = ceiling / peak;
    for (let i = 0; i < L.length; i++) {
      L[i] = (L[i] as number) * g;
      R[i] = (R[i] as number) * g;
    }
  }
}

/* ---------------- MP3 frame map (for sliced server decoding) ---------- */

export interface Mp3FrameMap {
  sampleRate: number;
  totalSamples: number;
  frames: { offset: number; length: number; samplePos: number }[];
}

const MP3_BITRATES_V1 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MP3_BITRATES_V2 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

export function parseMp3Frames(bytes: Uint8Array): Mp3FrameMap | null {
  let off = 0;
  // skip ID3v2
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes.length > 10) {
    const size =
      ((bytes[6] ?? 0) & 0x7f) * 2097152 +
      ((bytes[7] ?? 0) & 0x7f) * 16384 +
      ((bytes[8] ?? 0) & 0x7f) * 128 +
      ((bytes[9] ?? 0) & 0x7f);
    off = 10 + size;
  }
  const frames: Mp3FrameMap["frames"] = [];
  let sampleRate = 44100;
  let samplePos = 0;
  while (off + 4 <= bytes.length) {
    const b0 = bytes[off] ?? 0;
    const b1 = bytes[off + 1] ?? 0;
    const b2 = bytes[off + 2] ?? 0;
    if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
      off++;
      continue;
    }
    const versionBits = (b1 >> 3) & 0x3;
    const layerBits = (b1 >> 1) & 0x3;
    if (versionBits === 1 || layerBits === 0) {
      off++;
      continue;
    }
    const bitrateIdx = (b2 >> 4) & 0xf;
    const srIdx = (b2 >> 2) & 0x3;
    const padding = (b2 >> 1) & 0x1;
    if (bitrateIdx === 0 || bitrateIdx === 15 || srIdx === 3) {
      off++;
      continue;
    }
    const version = versionBits === 3 ? 1 : versionBits === 2 ? 2 : 2.5;
    const layer = 4 - layerBits; // 1,2,3
    const srBase = [44100, 48000, 32000][srIdx] as number;
    const sr = version === 1 ? srBase : version === 2 ? srBase / 2 : srBase / 4;
    let bitrate: number;
    let frameLength: number;
    let samplesPerFrame: number;
    if (layer === 3) {
      bitrate = (version === 1 ? MP3_BITRATES_V1[bitrateIdx] : MP3_BITRATES_V2[bitrateIdx]) as number;
      const coef = version === 1 ? 144 : 72;
      frameLength = Math.floor((coef * bitrate * 1000) / sr) + padding;
      samplesPerFrame = version === 1 ? 1152 : 576;
    } else if (layer === 2) {
      bitrate = (version === 1 ? MP3_BITRATES_V1[bitrateIdx] : MP3_BITRATES_V2[bitrateIdx]) as number;
      frameLength = Math.floor((144 * bitrate * 1000) / sr) + padding;
      samplesPerFrame = 1152;
    } else {
      bitrate = (version === 1 ? MP3_BITRATES_V1[bitrateIdx] : MP3_BITRATES_V2[bitrateIdx]) as number;
      frameLength = Math.floor((12 * bitrate * 1000) / sr + padding) * 4;
      samplesPerFrame = 384;
    }
    if (frameLength < 4 || off + frameLength > bytes.length + 4) {
      off++;
      continue;
    }
    sampleRate = sr;
    frames.push({ offset: off, length: frameLength, samplePos });
    // samples counted at file sample rate; convert later if needed
    samplePos += samplesPerFrame;
    off += frameLength;
  }
  if (frames.length < 10) return null;
  return { sampleRate, totalSamples: samplePos, frames };
}

export function mp3SliceForSamples(
  bytes: Uint8Array,
  map: Mp3FrameMap,
  fromSample44k: number,
  toSample44k: number,
): { slice: Uint8Array; sliceStartSample44k: number } {
  const ratio = map.sampleRate / SR;
  const fromSrc = Math.max(0, Math.floor(fromSample44k * ratio));
  const toSrc = Math.ceil(toSample44k * ratio);
  let startFrame = map.frames[0] as Mp3FrameMap["frames"][number];
  let endFrame = map.frames[map.frames.length - 1] as Mp3FrameMap["frames"][number];
  for (const f of map.frames) {
    if (f.samplePos <= fromSrc) startFrame = f;
    if (f.samplePos <= toSrc) endFrame = f;
    else break;
  }
  const slice = bytes.subarray(startFrame.offset, endFrame.offset + endFrame.length);
  return { slice, sliceStartSample44k: Math.round(startFrame.samplePos / ratio) };
}

/* ---------------- Manual tuning (old-site sliders, off by default) ----- */

export interface Tuning {
  strength: number; // 0..100 residue cleanup
  clean: number; // 0..100 phrase gate
  basscut: number; // 0..160 Hz
  presence: number; // 0..100
  width: number; // 0..60 (60 = full)
  normalize: boolean;
}

export const DRY_TUNING: Tuning = {
  strength: 0,
  clean: 0,
  basscut: 0,
  presence: 0,
  width: 60,
  normalize: false,
};

/* ---------------- Studio-clean acapella (default separation cleanup) --
   Yaniv asked for studio-level cleanliness. This is part of the
   separation itself (like the old site's built-in residue cleanup),
   not an effect: a Wiener-style spectral mask compares the separated
   vocal against the instrumental (mix - vocal) in every time/frequency
   bin and suppresses bins where the instruments dominate — beat,
   kick, bass and melody bleed — while bins where the voice dominates
   pass at unity, so the voice stays dry and natural. A gentle
   lookahead phrase gate then pushes down what is left between
   phrases. Optional tuning/effects still apply on top, off by
   default. Preview and download use the same cleaned file. */

export function studioClean(
  vL: Float32Array,
  vR: Float32Array,
  mL: Float32Array,
  mR: Float32Array,
): { L: Float32Array; R: Float32Array } {
  const N = 2048;
  const hop = 1024;
  const bins = N / 2 + 1;
  const fft = makeFFT2(N);
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sin((Math.PI * i) / N);
  const len = vL.length;
  const frames = Math.ceil(len / hop) + 1;
  const TW = 6; // lookahead frames (~140ms) so suppression starts
  // before a beat transient and release anticipates voice onsets
  const RING = 2 * TW + 1;
  const ring = <T,>(make: () => T): T[] => Array.from({ length: RING }, make);
  const vmReR = ring(() => new Float32Array(N));
  const vmImR = ring(() => new Float32Array(N));
  const vsReR = ring(() => new Float32Array(N));
  const vsImR = ring(() => new Float32Array(N));

  // low-frequency weight: kick/rumble bleed lives below the voice
  const freqWeight = new Float32Array(bins);
  for (let k = 0; k < bins; k++) {
    const f = (k * SR) / N;
    if (f <= 45) freqWeight[k] = 0.08;
    else if (f >= 120) freqWeight[k] = 1;
    else {
      const t = (Math.log(f) - Math.log(45)) / (Math.log(120) - Math.log(45));
      freqWeight[k] = 0.08 + 0.92 * t;
    }
  }

  const ALPHA = 2.2; // instrumental dominance needed to suppress
  const FLOOR = 0.035; // max extra suppression ~ -29dB, no holes
  const gainSmooth = new Float32Array(bins).fill(1);
  const gainTarget = new Float32Array(bins);
  const gainFreq = new Float32Array(bins);

  const mmRe = new Float32Array(N);
  const mmIm = new Float32Array(N);
  const msRe = new Float32Array(N);
  const msIm = new Float32Array(N);
  const oRe = new Float32Array(N);
  const oIm = new Float32Array(N);
  const pRe = new Float32Array(N);
  const pIm = new Float32Array(N);
  const outL = new Float32Array(len);
  const outR = new Float32Array(len);

  const loadFrame = (f: number) => {
    const slot = f % RING;
    const vmRe = vmReR[slot] as Float32Array;
    const vmIm = vmImR[slot] as Float32Array;
    const vsRe = vsReR[slot] as Float32Array;
    const vsIm = vsImR[slot] as Float32Array;
    const start = (f - 1) * hop;
    for (let i = 0; i < N; i++) {
      const idx = start + i;
      const w = win[i] as number;
      const vl = idx >= 0 && idx < len ? (vL[idx] as number) : 0;
      const vr = idx >= 0 && idx < len ? (vR[idx] as number) : 0;
      const ml = idx >= 0 && idx < len ? (mL[idx] as number) : 0;
      const mr = idx >= 0 && idx < len ? (mR[idx] as number) : 0;
      vmRe[i] = ((vl + vr) * 0.5) * w;
      vmIm[i] = 0;
      vsRe[i] = ((vl - vr) * 0.5) * w;
      vsIm[i] = 0;
      mmRe[i] = ((ml + mr) * 0.5) * w;
      mmIm[i] = 0;
      msRe[i] = ((ml - mr) * 0.5) * w;
      msIm[i] = 0;
    }
    fft(vmRe, vmIm, false);
    fft(vsRe, vsIm, false);
    fft(mmRe, mmIm, false);
    fft(msRe, msIm, false);
    for (let b = 0; b < bins; b++) {
      const powV =
        (vmRe[b] as number) ** 2 + (vmIm[b] as number) ** 2 +
        (vsRe[b] as number) ** 2 + (vsIm[b] as number) ** 2;
      const imRe = (mmRe[b] as number) - (vmRe[b] as number);
      const imIm = (mmIm[b] as number) - (vmIm[b] as number);
      const isRe = (msRe[b] as number) - (vsRe[b] as number);
      const isIm = (msIm[b] as number) - (vsIm[b] as number);
      const powI = imRe ** 2 + imIm ** 2 + isRe ** 2 + isIm ** 2;
      const wiener = powV / (powV + ALPHA * powI + 1e-12);
      gainTarget[b] =
        (FLOOR + (1 - FLOOR) * Math.pow(wiener, 1.15)) * (freqWeight[b] as number);
    }
    // frequency smoothing (3-tap) against musical noise
    for (let b = 0; b < bins; b++) {
      const a = gainTarget[Math.max(0, b - 1)] as number;
      const c = gainTarget[b] as number;
      const d = gainTarget[Math.min(bins - 1, b + 1)] as number;
      gainFreq[b] = 0.25 * a + 0.5 * c + 0.25 * d;
    }
    // time smoothing: fast closing (bleed onset), slower opening
    // (voice onset) — with the lookahead delay both land in time
    for (let b = 0; b < bins; b++) {
      const target = gainFreq[b] as number;
      const prev = gainSmooth[b] as number;
      const coeff = target < prev ? 0.55 : 0.22;
      gainSmooth[b] = prev + coeff * (target - prev);
    }
  };

  const emitFrame = (f: number) => {
    const slot = f % RING;
    const vmRe = vmReR[slot] as Float32Array;
    const vmIm = vmImR[slot] as Float32Array;
    const vsRe = vsReR[slot] as Float32Array;
    const vsIm = vsImR[slot] as Float32Array;
    for (let b = 0; b < N; b++) {
      const bin = b < bins ? b : N - b;
      const g = gainSmooth[bin] as number;
      oRe[b] = (vmRe[b] as number) * g;
      oIm[b] = (vmIm[b] as number) * g;
      pRe[b] = (vsRe[b] as number) * g;
      pIm[b] = (vsIm[b] as number) * g;
    }
    fft(oRe, oIm, true);
    fft(pRe, pIm, true);
    const start = (f - 1) * hop;
    for (let i = 0; i < N; i++) {
      const idx = start + i;
      if (idx < 0 || idx >= len) continue;
      const w = win[i] as number;
      outL[idx] = (outL[idx] as number) + ((oRe[i] as number) + (pRe[i] as number)) * w;
      outR[idx] = (outR[idx] as number) + ((oRe[i] as number) - (pRe[i] as number)) * w;
    }
  };

  let loaded = 0;
  for (let f = 0; f < frames; f++) {
    while (loaded <= Math.min(frames - 1, f + TW)) {
      loadFrame(loaded);
      loaded++;
    }
    emitFrame(f);
  }

  /* Gentle phrase gate (offline, lookahead both ways): between
     phrases the cleaned residue is pushed down; quiet singing and
     breath above -36dBFS pass untouched. */
  const gateHop = 512;
  const gateFrames = Math.ceil(len / gateHop) + 1;
  const gateGain = new Float32Array(gateFrames);
  const thrLow = Math.pow(10, -46 / 20);
  const thrHigh = Math.pow(10, -36 / 20);
  const gateFloor = 0.08;
  for (let f = 0; f < gateFrames; f++) {
    const start = f * gateHop;
    const end = Math.min(len, start + gateHop * 2);
    let sum = 0;
    let count = 0;
    for (let i = start; i < end; i += 2) {
      const l = outL[i] as number;
      const r = outR[i] as number;
      sum += l * l + r * r;
      count += 2;
    }
    const rms = count ? Math.sqrt(sum / count) : 0;
    let t = (rms - thrLow) / (thrHigh - thrLow);
    t = Math.max(0, Math.min(1, t));
    const smooth = t * t * (3 - 2 * t);
    gateGain[f] = gateFloor + (1 - gateFloor) * smooth;
  }
  // smooth the gain curve forward and backward (no pumping, no clicks)
  for (let f = 1; f < gateFrames; f++) {
    const prev = gateGain[f - 1] as number;
    const cur = gateGain[f] as number;
    const coeff = cur < prev ? 0.35 : 0.5;
    gateGain[f] = prev + coeff * (cur - prev);
  }
  for (let f = gateFrames - 2; f >= 0; f--) {
    const next = gateGain[f + 1] as number;
    const cur = gateGain[f] as number;
    const coeff = cur < next ? 0.35 : 0.5;
    gateGain[f] = next + coeff * (cur - next);
  }
  for (let i = 0; i < len; i++) {
    const pos = i / gateHop;
    const f0 = Math.min(gateFrames - 1, Math.floor(pos));
    const f1 = Math.min(gateFrames - 1, f0 + 1);
    const frac = pos - f0;
    const g = (gateGain[f0] as number) * (1 - frac) + (gateGain[f1] as number) * frac;
    outL[i] = (outL[i] as number) * g;
    outR[i] = (outR[i] as number) * g;
  }

  return { L: outL, R: outR };
}

export function applyTuning(
  L: Float32Array,
  R: Float32Array,
  t: Tuning,
): { L: Float32Array; R: Float32Array } {
  let outL = L;
  let outR = R;
  if (t.basscut > 0) {
    const c = biquadCoeffs("highpass", t.basscut, 0.707, 0);
    outL = applyBiquad(outL, c);
    outR = applyBiquad(outR, c);
  }
  if (t.presence > 0) {
    const c = biquadCoeffs("peaking", 3800, 0.9, (t.presence / 100) * 6);
    outL = applyBiquad(outL, c);
    outR = applyBiquad(outR, c);
  }
  const widthAmt = t.width / 60;
  const gateAmt = Math.max(t.clean, t.strength * 0.7) / 100;
  if (widthAmt < 0.999 || gateAmt > 0) {
    if (outL === L) {
      outL = new Float32Array(L);
      outR = new Float32Array(R);
    }
    const thr = Math.pow(10, (-48 + gateAmt * 14) / 20);
    const floor = 0.22 * (1 - gateAmt) + 0.03;
    const attack = 1 - Math.exp(-1 / (0.004 * SR));
    const release = 1 - Math.exp(-1 / (0.09 * SR));
    let env = 0;
    let gain = 1;
    for (let i = 0; i < outL.length; i++) {
      const level = Math.max(Math.abs(outL[i] as number), Math.abs(outR[i] as number));
      env += (level > env ? attack : release) * (level - env);
      let target = 1;
      if (gateAmt > 0) {
        target = env > thr ? 1 : Math.max(floor, env / thr);
        target = 1 - gateAmt * (1 - target);
      }
      gain += 0.002 * (target - gain);
      const mid = ((outL[i] as number) + (outR[i] as number)) * 0.5;
      const side = ((outL[i] as number) - (outR[i] as number)) * 0.5 * widthAmt;
      outL[i] = (mid + side) * gain;
      outR[i] = (mid - side) * gain;
    }
  }
  if (t.normalize) {
    let peak = 0;
    for (let i = 0; i < outL.length; i++) {
      peak = Math.max(peak, Math.abs(outL[i] as number), Math.abs(outR[i] as number));
    }
    if (peak > 0.001) {
      const g = Math.pow(10, -1 / 20) / peak;
      if (outL === L) {
        outL = new Float32Array(L);
        outR = new Float32Array(R);
      }
      for (let i = 0; i < outL.length; i++) {
        outL[i] = (outL[i] as number) * g;
        outR[i] = (outR[i] as number) * g;
      }
    }
  }
  return { L: outL, R: outR };
}
