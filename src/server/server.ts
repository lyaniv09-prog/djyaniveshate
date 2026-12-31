// DJ YANIV ESHATE — VOCAL REMOVER, standalone Render server.
// Same site, same options, same action shapes as the Muse Space version.
// Render Free = 512MB RAM / 0.1 CPU, so: chunk PCM lives on ephemeral disk
// (not RAM), heavy work runs one job-chunk at a time through a FIFO queue,
// the ONNX session is created once and reused, and songs are capped.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import {
  CHUNK_SAMPLES,
  DIM_F,
  DIM_T,
  SR,
  STEP_SAMPLES,
  applyEffect,
  applyTuning,
  base64ToBytes,
  bpmFromFilename,
  chunkCountFor,
  consensusBpm,
  detectBpm,
  detectBpmWindow,
  DRY_TUNING,
  istftChunk,
  mp3SliceForSamples,
  parseBpmTag,
  parseMp3Frames,
  parseWav,
  peakNormalize,
  shapeBeat,
  sniffFormat,
  stftChunk,
  studioClean,
  toStereo44100,
  wavInfo,
  type EffectPreset,
  type Tuning,
} from "./dsp";

const PORT = Number(process.env.PORT || 10000);
const MAX_SECONDS = Number(process.env.MAX_SONG_SECONDS || 360); // 6 min on Free
const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 60) * 1024 * 1024;
const JOB_TTL_MS = 2 * 3600 * 1000;
const ROOT = process.cwd();
const JOBS_DIR = join(tmpdir(), "djyaniv-jobs");
mkdirSync(JOBS_DIR, { recursive: true });

const TOO_LONG_HE = `השיר ארוך מדי לשרת החינמי (עד ${Math.round(MAX_SECONDS / 60)} דקות). נסה שיר קצר יותר.`;

interface Job {
  id: string;
  name: string;
  ext: string;
  dir: string;
  samples: number;
  chunkCount: number;
  bpm: number;
  durationSec: number;
  createdAt: number;
  uploadBytes: number;
  vocalDone: Set<number>;
}
const jobs = new Map<string, Job>();

function pruneJobs(keepId = "") {
  const now = Date.now();
  const sorted = [...jobs.values()].sort((a, b) => b.createdAt - a.createdAt);
  sorted.forEach((job, i) => {
    if (job.id === keepId) return;
    if (i >= 2 || now - job.createdAt > JOB_TTL_MS) {
      jobs.delete(job.id);
      rmSync(job.dir, { recursive: true, force: true });
    }
  });
}
setInterval(() => pruneJobs(), 10 * 60 * 1000).unref();

/* FIFO queue: one heavy operation at a time (512MB cap). */
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}
function gc() {
  (globalThis as { gc?: () => void }).gc?.();
}

/* ---------------- PCM chunk files (Int16 interleaved on disk) ---------- */
function chunkPath(job: Job, kind: string, idx: number) {
  return join(job.dir, `${kind}-${idx}.pcm`);
}
function writeChunk(job: Job, kind: string, idx: number, L: Float32Array, R: Float32Array) {
  const buf = Buffer.alloc(CHUNK_SAMPLES * 4);
  for (let i = 0; i < CHUNK_SAMPLES; i++) {
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((L[i] ?? 0) * 32767))), i * 4);
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round((R[i] ?? 0) * 32767))), i * 4 + 2);
  }
  writeFileSync(chunkPath(job, kind, idx), buf);
}
function readChunk(job: Job, kind: string, idx: number): { L: Float32Array; R: Float32Array } | null {
  const p = chunkPath(job, kind, idx);
  if (!existsSync(p)) return null;
  const buf = readFileSync(p);
  const L = new Float32Array(CHUNK_SAMPLES);
  const R = new Float32Array(CHUNK_SAMPLES);
  const n = Math.min(CHUNK_SAMPLES, Math.floor(buf.length / 4));
  for (let i = 0; i < n; i++) {
    L[i] = buf.readInt16LE(i * 4) / 32768;
    R[i] = buf.readInt16LE(i * 4 + 2) / 32768;
  }
  return { L, R };
}
/* Overlap-add straight from disk: only the output + weights in RAM. */
function overlapAddDisk(job: Job, kind: string, count: number, totalSamples: number) {
  const L = new Float32Array(totalSamples);
  const R = new Float32Array(totalSamples);
  const overlap = CHUNK_SAMPLES - STEP_SAMPLES;
  for (let ci = 0; ci < count; ci++) {
    const chunk = readChunk(job, kind, ci);
    if (!chunk) break;
    const start = ci * STEP_SAMPLES;
    const n = Math.min(CHUNK_SAMPLES, totalSamples - start);
    for (let i = 0; i < n; i++) {
      let w = 1;
      if (ci > 0 && i < overlap) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / overlap);
      if (ci < count - 1 && i >= CHUNK_SAMPLES - overlap) {
        w = Math.min(w, 0.5 + 0.5 * Math.cos((Math.PI * (i - (CHUNK_SAMPLES - overlap))) / overlap));
      }
      const idx = start + i;
      L[idx] = (L[idx] as number) + (chunk.L[i] as number) * w;
      R[idx] = (R[idx] as number) + (chunk.R[i] as number) * w;
    }
  }
  return { L, R };
}

/* ---------------- MP3 encode / decode, ONNX session -------------------- */
async function encodeMp3_320(L: Float32Array, R: Float32Array): Promise<Buffer> {
  const mod = (await import("@breezystack/lamejs")) as unknown as {
    default?: { Mp3Encoder: new (ch: number, sr: number, br: number) => {
      encodeBuffer: (l: Int16Array, r: Int16Array) => Uint8Array;
      flush: () => Uint8Array;
    } };
    Mp3Encoder?: new (ch: number, sr: number, br: number) => {
      encodeBuffer: (l: Int16Array, r: Int16Array) => Uint8Array;
      flush: () => Uint8Array;
    };
  };
  const Mp3Encoder = mod.Mp3Encoder ?? mod.default?.Mp3Encoder;
  if (!Mp3Encoder) throw new Error("lamejs-unavailable");
  const enc = new Mp3Encoder(2, SR, 320);
  const parts: Buffer[] = [];
  const left = new Int16Array(1152);
  const right = new Int16Array(1152);
  for (let off = 0; off < L.length; off += 1152) {
    const n = Math.min(1152, L.length - off);
    for (let i = 0; i < 1152; i++) {
      left[i] = Math.max(-32768, Math.min(32767, Math.round((i < n ? (L[off + i] as number) : 0) * 32767)));
      right[i] = Math.max(-32768, Math.min(32767, Math.round((i < n ? (R[off + i] as number) : 0) * 32767)));
    }
    const out = enc.encodeBuffer(left, right);
    if (out.length) parts.push(Buffer.from(out));
  }
  const tail = enc.flush();
  if (tail.length) parts.push(Buffer.from(tail));
  return Buffer.concat(parts);
}

async function decodeMp3Slice(bytes: Uint8Array): Promise<{ L: Float32Array; R: Float32Array }> {
  const mod = (await import("mpg123-decoder")) as unknown as {
    MPEGDecoder?: new (opts?: { enableGapless?: boolean }) => {
      ready: Promise<void>;
      decode: (b: Uint8Array) => { channelData: Float32Array[]; sampleRate: number };
      free: () => void;
    };
  };
  if (!mod.MPEGDecoder) throw new Error("mpg123-unavailable");
  const decoder = new mod.MPEGDecoder({ enableGapless: false });
  await decoder.ready;
  try {
    const decoded = decoder.decode(bytes);
    if (!decoded.channelData[0]?.length) throw new Error("mp3-empty");
    return toStereo44100(decoded.channelData, decoded.sampleRate);
  } finally {
    decoder.free();
  }
}

type OrtSession = {
  inputNames: string[];
  run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: Float32Array }>>;
};
let sessionPromise: Promise<{ session: OrtSession; Tensor: new (t: string, d: Float32Array, dims: number[]) => unknown }> | null = null;
function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ort = (await import("onnxruntime-node")) as unknown as {
        InferenceSession: { create: (b: Uint8Array, o: Record<string, unknown>) => Promise<OrtSession> };
        Tensor: new (t: string, d: Float32Array, dims: number[]) => unknown;
      };
      const modelPath = process.env.MODEL_PATH || join(ROOT, "model", "kim-vocal-2.fp16.onnx");
      const modelBytes = readFileSync(modelPath); // Buffer is a Uint8Array; avoid a 32MB copy
      const session = await ort.InferenceSession.create(modelBytes, {
        executionProviders: ["cpu"],
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
        graphOptimizationLevel: "disabled", // lower peak RSS on Render Free
        enableCpuMemArena: true, // reuses activation buffers: lower peak + faster on Render Free
        enableMemPattern: false,
      });
      return { session, Tensor: ort.Tensor };
    })();
  }
  return sessionPromise;
}

/* ---------------- BPM resolution (same rules as the Space) ------------- */
function resolveBpm(tagBpm: number, audio: { bpm: number; conf: number }, filenameBpm: number) {
  if (tagBpm) {
    const agrees =
      !audio.bpm ||
      Math.abs(audio.bpm - tagBpm) <= 2.5 ||
      Math.abs(audio.bpm * 2 - tagBpm) <= 5 ||
      Math.abs(audio.bpm / 2 - tagBpm) <= 2.5;
    return { bpm: tagBpm, bpmConf: agrees ? 2 : 1, bpmSource: "tag" };
  }
  if (audio.bpm) return { bpm: audio.bpm, bpmConf: audio.conf, bpmSource: "audio" };
  if (filenameBpm) return { bpm: filenameBpm, bpmConf: 1, bpmSource: "filename" };
  return { bpm: 0, bpmConf: 0, bpmSource: "" };
}
function bpmStarts(dur: number): number[] {
  const starts: number[] = [];
  if (dur < 35) starts.push(dur > 20 ? 5 : 0);
  else {
    const maxStart = Math.max(0, dur - 40);
    for (const st of [5, dur * 0.18, dur * 0.35, dur * 0.52, dur * 0.68, dur * 0.85]) {
      const s = Math.min(Math.max(0, st), maxStart);
      if (!starts.some((w) => Math.abs(w - s) < 8)) starts.push(s);
    }
  }
  return starts;
}

/* ---------------- Prepare (decode + BPM + chunk to disk) --------------- */
const RANGE = 24; // smaller chunks: keep ~27s of audio prepared ahead
interface Prepared {
  ok: boolean;
  unsupported: boolean;
  error: string;
  bpm: number;
  bpmConf: number;
  bpmSource: string;
  durationSec: number;
  samples: number;
  chunkCount: number;
  storedTo: number;
}
const failPrep = (error: string, unsupported = false): Prepared => ({
  ok: false, unsupported, error, bpm: 0, bpmConf: 0, bpmSource: "",
  durationSec: 0, samples: 0, chunkCount: 0, storedTo: 0,
});

async function prepareRange(
  job: Job, bytes: Uint8Array, from: number, to: number, skipBpm: boolean,
): Promise<Prepared> {
  const format = sniffFormat(bytes, job.ext);
  if (format === "mp3") return prepareMp3Range(job, bytes, from, to, skipBpm);
  if (format !== "wav") return failPrep("unsupported-format", true);
  try {
    const info = wavInfo(bytes);
    const samples = Math.round((info.frames * SR) / info.sampleRate);
    if (samples < SR * 2) return failPrep("too-short");
    if (samples > SR * MAX_SECONDS) return failPrep(TOO_LONG_HE);
    const decode44k = (fromSample: number, toSample: number) => {
      const margin = SR;
      const f0 = Math.max(0, Math.floor(((fromSample - margin) * info.sampleRate) / SR));
      const f1 = Math.min(info.frames, Math.ceil(((toSample + margin) * info.sampleRate) / SR));
      const decoded = parseWav(bytes, f0, f1);
      const { L, R } = toStereo44100(decoded.channels, decoded.sampleRate);
      return { L, R, offset: Math.round((f0 * SR) / info.sampleRate) };
    };
    let bpm = 0, bpmConf = 0, bpmSource = "";
    if (!skipBpm) {
      const tagBpm = parseBpmTag(bytes);
      const filenameBpm = bpmFromFilename(job.name);
      const results: { bpm: number; score: number; conf: number }[] = [];
      for (const startSec of bpmStarts(samples / SR)) {
        const fromSample = Math.floor(startSec * SR);
        const { L, R, offset } = decode44k(fromSample, fromSample + 42 * SR);
        const local = Math.max(0, fromSample - offset);
        const r = detectBpmWindow(L.subarray(local), R.subarray(local), 0, 40);
        if (r) {
          results.push({ bpm: r.bpm, score: r.score, conf: r.conf });
          if (r.combBpm) results.push({ bpm: r.combBpm, score: r.combScore, conf: 1 });
        }
      }
      ({ bpm, bpmConf, bpmSource } = resolveBpm(
        tagBpm, consensusBpm(results, tagBpm || filenameBpm), filenameBpm,
      ));
    }
    const chunkCount = chunkCountFor(samples);
    const endCi = Math.min(to, chunkCount);
    if (endCi > from) {
      const rangeFrom = from * STEP_SAMPLES;
      const rangeTo = Math.min(samples, (endCi - 1) * STEP_SAMPLES + CHUNK_SAMPLES);
      const { L, R, offset } = decode44k(rangeFrom, rangeTo);
      for (let ci = from; ci < endCi; ci++) {
        const start = ci * STEP_SAMPLES - offset;
        const cL = new Float32Array(CHUNK_SAMPLES);
        const cR = new Float32Array(CHUNK_SAMPLES);
        const n = Math.max(0, Math.min(CHUNK_SAMPLES, samples - ci * STEP_SAMPLES, L.length - start));
        if (n > 0 && start >= 0) {
          cL.set(L.subarray(start, start + n));
          cR.set(R.subarray(start, start + n));
        }
        writeChunk(job, "mix", ci, cL, cR);
      }
    }
    return {
      ok: true, unsupported: false, error: "", bpm, bpmConf, bpmSource,
      durationSec: Math.round(samples / SR), samples, chunkCount, storedTo: endCi,
    };
  } catch (e) {
    return failPrep(String(e).slice(0, 160));
  }
}

async function prepareMp3Range(
  job: Job, bytes: Uint8Array, from: number, to: number, skipBpm: boolean,
): Promise<Prepared> {
  const map = parseMp3Frames(bytes);
  if (!map) return failPrep("mp3-parse-failed", true);
  const totalSamples = Math.round((map.totalSamples * SR) / map.sampleRate);
  if (totalSamples < SR * 2) return failPrep("too-short");
  if (totalSamples > SR * MAX_SECONDS) return failPrep(TOO_LONG_HE);
  const chunkCount = chunkCountFor(totalSamples);
  const endCi = Math.min(to, chunkCount);
  const fromSample = Math.max(0, from * STEP_SAMPLES - SR);
  const toSample = Math.min(totalSamples, (endCi - 1) * STEP_SAMPLES + CHUNK_SAMPLES + SR);
  const { slice, sliceStartSample44k } = mp3SliceForSamples(bytes, map, fromSample, toSample);
  const { L, R } = await decodeMp3Slice(slice);
  for (let ci = from; ci < endCi; ci++) {
    const start = ci * STEP_SAMPLES - sliceStartSample44k;
    const cL = new Float32Array(CHUNK_SAMPLES);
    const cR = new Float32Array(CHUNK_SAMPLES);
    const n = Math.min(CHUNK_SAMPLES, totalSamples - ci * STEP_SAMPLES, L.length - start);
    if (start < 0 || n <= 0) return failPrep(`slice-misaligned chunk ${ci}`);
    cL.set(L.subarray(start, start + n));
    cR.set(R.subarray(start, start + n));
    writeChunk(job, "mix", ci, cL, cR);
  }
  let bpm = 0, bpmConf = 0, bpmSource = "";
  if (!skipBpm && from === 0) {
    const tagBpm = parseBpmTag(bytes);
    const filenameBpm = bpmFromFilename(job.name);
    const dur = totalSamples / SR;
    const starts: number[] = [];
    if (dur < 35) starts.push(dur > 20 ? 5 : 0);
    else {
      const maxStart = Math.max(0, dur - 45);
      for (const s of [5, dur * 0.3, dur * 0.55, dur * 0.8]) {
        const startSec = Math.min(Math.max(0, s), maxStart);
        if (!starts.some((w) => Math.abs(w - startSec) < 8)) starts.push(startSec);
      }
    }
    const results: { bpm: number; score: number; conf: number }[] = [];
    for (const startSec of starts) {
      const fs = Math.floor(startSec * SR);
      const ts = Math.min(totalSamples, fs + 47 * SR);
      const { slice: bpmSlice } = mp3SliceForSamples(bytes, map, fs, ts);
      try {
        const dec = await decodeMp3Slice(bpmSlice);
        const r = detectBpmWindow(dec.L, dec.R, dec.L.length / SR > 20 ? 2 : 0, 45);
        if (r && r.bpm >= 40 && r.bpm <= 220) {
          results.push({ bpm: r.bpm, score: r.score, conf: r.conf });
          if (r.combBpm) results.push({ bpm: r.combBpm, score: r.combScore, conf: 1 });
        }
      } catch { /* window skipped */ }
    }
    ({ bpm, bpmConf, bpmSource } = resolveBpm(
      tagBpm, consensusBpm(results, tagBpm || filenameBpm), filenameBpm,
    ));
  }
  return {
    ok: true, unsupported: false, error: "", bpm, bpmConf, bpmSource,
    durationSec: Math.round(totalSamples / SR), samples: totalSamples,
    chunkCount, storedTo: endCi,
  };
}

function loadUpload(job: Job): Uint8Array {
  const parts = readdirSync(job.dir)
    .filter((f) => f.startsWith("upload-"))
    .sort((a, b) => Number(a.slice(7)) - Number(b.slice(7)));
  return Buffer.concat(parts.map((f) => readFileSync(join(job.dir, f))));
}
function clearUpload(job: Job) {
  for (const f of readdirSync(job.dir)) {
    if (f.startsWith("upload-")) rmSync(join(job.dir, f), { force: true });
  }
}
function applyPrepared(job: Job, p: Prepared) {
  job.bpm = p.bpm;
  job.durationSec = p.durationSec;
  job.samples = p.samples;
  job.chunkCount = p.chunkCount;
}

/* ---------------- Actions (same names/shapes as the Space) ------------- */
type Args = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && isFinite(v) ? v : 0);

function newJob(name: string, ext: string): Job {
  const id = randomUUID();
  const dir = join(JOBS_DIR, id);
  mkdirSync(dir, { recursive: true });
  const job: Job = {
    id, name: name.slice(0, 300), ext: ext.slice(0, 12), dir,
    samples: 0, chunkCount: 0, bpm: 0, durationSec: 0,
    createdAt: Date.now(), uploadBytes: 0, vocalDone: new Set(),
  };
  jobs.set(id, job);
  pruneJobs(id);
  return job;
}
function getJobOrThrow(id: string): Job {
  const job = jobs.get(id);
  if (!job) throw new Error("job-not-found");
  return job;
}

const actions: Record<string, (args: Args) => Promise<unknown>> = {
  async createJob(args) {
    const job = newJob(str(args.name) || "song", str(args.ext));
    return { jobId: job.id };
  },

  async uploadChunk(args) {
    const job = getJobOrThrow(str(args.jobId));
    const bytes = base64ToBytes(str(args.dataBase64));
    job.uploadBytes += bytes.length;
    if (job.uploadBytes > MAX_UPLOAD_BYTES) {
      throw new Error(`הקובץ גדול מדי (עד ${Math.round(MAX_UPLOAD_BYTES / 1048576)}MB).`);
    }
    writeFileSync(join(job.dir, `upload-${num(args.idx)}`), bytes);
    return { ok: true };
  },

  async prepareJob(args) {
    const job = getJobOrThrow(str(args.jobId));
    return enqueue(async () => {
      const bytes = loadUpload(job);
      const p = await prepareRange(job, bytes, 0, RANGE, false);
      gc();
      if (!p.ok) {
        return { ok: false, unsupported: p.unsupported, error: p.error, jobId: job.id, bpm: 0, bpmConf: 0, bpmSource: "", durationSec: 0, chunkCount: 0 };
      }
      applyPrepared(job, p);
      if (p.storedTo >= p.chunkCount) clearUpload(job);
      return { ok: true, unsupported: false, error: "", jobId: job.id, bpm: p.bpm, bpmConf: p.bpmConf, bpmSource: p.bpmSource, durationSec: p.durationSec, chunkCount: p.chunkCount };
    });
  },

  async prepareMore(args) {
    const job = getJobOrThrow(str(args.jobId));
    const from = num(args.from);
    return enqueue(async () => {
      if (from >= job.chunkCount) {
        clearUpload(job);
        return { storedTo: job.chunkCount, chunkCount: job.chunkCount, done: true };
      }
      const bytes = loadUpload(job);
      const p = await prepareRange(job, bytes, from, from + RANGE, true);
      gc();
      if (!p.ok) throw new Error(p.error || "prepare-range-failed");
      const done = p.storedTo >= job.chunkCount;
      if (done) clearUpload(job);
      return { storedTo: p.storedTo, chunkCount: job.chunkCount, done };
    });
  },

  async prepareFromLink(args) {
    const url = str(args.url);
    const urlName = (() => {
      try { return decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "song"); }
      catch { return "song"; }
    })();
    const name = str(args.name) || urlName;
    const ext = (name.split(".").pop() ?? "").toLowerCase();
    const job = newJob(name, ext);
    return enqueue(async () => {
      let bytes: Uint8Array;
      try {
        const res = await fetch(url, { redirect: "follow" });
        if (!res.ok) throw new Error(`http-${res.status}`);
        bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.length > MAX_UPLOAD_BYTES) throw new Error("too-big");
      } catch (e) {
        return { ok: false, unsupported: false, error: String(e).slice(0, 120), jobId: job.id, bpm: 0, bpmConf: 0, bpmSource: "", durationSec: 0, chunkCount: 0 };
      }
      writeFileSync(join(job.dir, "upload-0"), bytes);
      const p = await prepareRange(job, bytes, 0, RANGE, false);
      gc();
      if (!p.ok) {
        return { ok: false, unsupported: p.unsupported, error: p.error, jobId: job.id, bpm: 0, bpmConf: 0, bpmSource: "", durationSec: 0, chunkCount: 0 };
      }
      applyPrepared(job, p);
      if (p.storedTo >= p.chunkCount) clearUpload(job);
      return { ok: true, unsupported: false, error: "", jobId: job.id, bpm: p.bpm, bpmConf: p.bpmConf, bpmSource: p.bpmSource, durationSec: p.durationSec, chunkCount: p.chunkCount };
    });
  },

  async uploadPcmChunk(args) {
    const job = getJobOrThrow(str(args.jobId));
    const samples = num(args.samples);
    if (samples > SR * MAX_SECONDS) throw new Error(TOO_LONG_HE);
    const bytes = base64ToBytes(str(args.pcmBase64));
    writeFileSync(chunkPath(job, "mix", num(args.idx)), bytes);
    job.samples = samples;
    job.durationSec = Math.round(samples / SR);
    job.chunkCount = num(args.totalChunks);
    if (num(args.bpm)) job.bpm = num(args.bpm);
    return { ok: true };
  },

  async detectBpmFromPcm(args) {
    const job = jobs.get(str(args.jobId));
    if (!job || !job.chunkCount) return { bpm: 0, bpmConf: 0, bpmSource: "" };
    return enqueue(async () => {
      const total = Math.min(job.samples || job.chunkCount * STEP_SAMPLES, SR * 240);
      const { L, R } = overlapAddDisk(job, "mix", job.chunkCount, total);
      const head = str(args.headBase64);
      const tagBpm = head ? parseBpmTag(base64ToBytes(head)) : 0;
      const filenameBpm = bpmFromFilename(job.name);
      const audioBpm = detectBpm(L, R, tagBpm || filenameBpm);
      const resolved = resolveBpm(tagBpm, audioBpm, filenameBpm);
      job.bpm = resolved.bpm;
      gc();
      return resolved;
    });
  },

  async processChunk(args) {
    const job = getJobOrThrow(str(args.jobId));
    const idx = num(args.idx);
    return enqueue(async () => {
      const t0 = Date.now();
      if (existsSync(chunkPath(job, "vocal", idx))) {
        job.vocalDone.add(idx);
        return { ok: true, idx, ms: 0 };
      }
      const mix = readChunk(job, "mix", idx);
      if (!mix) throw new Error("chunk-not-found");
      let peak = 0;
      for (let i = 0; i < CHUNK_SAMPLES; i += 16) {
        peak = Math.max(peak, Math.abs(mix.L[i] as number), Math.abs(mix.R[i] as number));
      }
      if (peak < 0.0005) {
        const silent = new Float32Array(CHUNK_SAMPLES);
        writeChunk(job, "vocal", idx, silent, silent);
      } else {
        const { session, Tensor } = await getSession();
        const spec = stftChunk(mix.L, mix.R);
        const tensor = new Tensor("float32", spec, [1, 4, DIM_F, DIM_T]);
        const inputName = session.inputNames[0] as string;
        const output = await session.run({ [inputName]: tensor });
        const vocalSpec = (Object.values(output)[0] as { data: Float32Array }).data;
        const vocal = istftChunk(vocalSpec, CHUNK_SAMPLES);
        writeChunk(job, "vocal", idx, vocal.L, vocal.R);
      }
      job.vocalDone.add(idx);
      gc();
      return { ok: true, idx, ms: Date.now() - t0 };
    });
  },

  async finalizeStem(args) {
    const job = getJobOrThrow(str(args.jobId));
    const stem = str(args.stem);
    const effect = (str(args.effect) || "dry") as EffectPreset;
    const tuning = (args.tuning as Tuning & { normalize: boolean } | undefined) ?? undefined;
    const upto = args.uptoChunk ? num(args.uptoChunk) : job.chunkCount;
    return enqueue(async () => {
      let contiguous = 0;
      while (contiguous < upto && existsSync(chunkPath(job, "vocal", contiguous))) contiguous++;
      if (!contiguous) throw new Error("no-vocal-yet");
      const partial = contiguous < job.chunkCount;
      const totalSamples = partial
        ? Math.min(job.samples, (contiguous - 1) * STEP_SAMPLES + CHUNK_SAMPLES)
        : job.samples;
      const vocal = overlapAddDisk(job, "vocal", contiguous, totalSamples);
      let L: Float32Array, R: Float32Array;
      if (stem === "acapella") {
        const mix = overlapAddDisk(job, "mix", contiguous, totalSamples);
        const cleaned = studioClean(vocal.L, vocal.R, mix.L, mix.R);
        let rawPeak = 0, cleanPeak = 0;
        for (let i = 0; i < totalSamples; i++) {
          rawPeak = Math.max(rawPeak, Math.abs(vocal.L[i] as number), Math.abs(vocal.R[i] as number));
          cleanPeak = Math.max(cleanPeak, Math.abs(cleaned.L[i] as number), Math.abs(cleaned.R[i] as number));
        }
        if (cleanPeak > 0.01 && rawPeak > cleanPeak) {
          const gain = Math.min(1.26, rawPeak / cleanPeak);
          for (let i = 0; i < totalSamples; i++) {
            cleaned.L[i] = (cleaned.L[i] as number) * gain;
            cleaned.R[i] = (cleaned.R[i] as number) * gain;
          }
        }
        const t = tuning ?? { ...DRY_TUNING, normalize: false };
        const isDry =
          t.strength === 0 && t.clean === 0 && t.basscut === 0 &&
          t.presence === 0 && t.width === 60 && !t.normalize;
        const effected = isDry && effect !== "dry"
          ? applyEffect(cleaned.L, cleaned.R, effect)
          : applyTuning(cleaned.L, cleaned.R, t);
        L = effected.L; R = effected.R;
      } else {
        const mix = overlapAddDisk(job, "mix", contiguous, totalSamples);
        // in-place: instrumental reuses the mix buffers (512MB cap)
        const instL = mix.L;
        const instR = mix.R;
        for (let i = 0; i < totalSamples; i++) {
          instL[i] = (instL[i] as number) - (vocal.L[i] as number);
          instR[i] = (instR[i] as number) - (vocal.R[i] as number);
        }
        if (stem === "instrumental") { L = instL; R = instR; }
        else { const beat = shapeBeat(instL, instR); L = beat.L; R = beat.R; }
      }
      peakNormalize(L, R);
      let peak = 0, sumSq = 0;
      const peaks: number[] = [];
      const per = Math.max(1, Math.floor(totalSamples / 240));
      for (let b = 0; b < 240; b++) {
        let p = 0;
        const start = b * per;
        const end = Math.min(totalSamples, start + per);
        for (let i = start; i < end; i++) {
          const a = Math.abs(L[i] as number), c = Math.abs(R[i] as number);
          if (a > p) p = a;
          if (c > p) p = c;
          sumSq += (L[i] as number) ** 2 + (R[i] as number) ** 2;
        }
        if (p > peak) peak = p;
        peaks.push(Math.round(Math.min(1, p) * 1000) / 1000);
      }
      const rms = totalSamples > 0 ? Math.sqrt(sumSq / (2 * totalSamples)) : 0;
      gc(); // drop vocal/mix buffers before encode (512MB cap)
      const mp3 = await encodeMp3_320(L, R);
      const tuningKey = tuning
        ? `t${tuning.strength}-${tuning.clean}-${tuning.basscut}-${tuning.presence}-${tuning.width}-${tuning.normalize ? 1 : 0}`
        : effect;
      const file = `${stem}${stem === "acapella" ? "-studio" : ""}-${tuningKey}-${contiguous}.mp3`;
      writeFileSync(join(job.dir, file), mp3);
      gc();
      return {
        url: `/stems/${job.id}/${file}`,
        seconds: Math.round(totalSamples / SR),
        partial, peak, rms, sizeBytes: mp3.length, peaks,
      };
    });
  },

  async getPeaks(args) {
    const job = jobs.get(str(args.jobId));
    if (!job || !job.samples) return { peaks: [] };
    const cacheFile = join(job.dir, "peaks.json");
    if (existsSync(cacheFile)) {
      try { return { peaks: JSON.parse(readFileSync(cacheFile, "utf8")) as number[] }; }
      catch { /* recompute */ }
    }
    const BARS = 240;
    const peaks = new Array<number>(BARS).fill(0);
    const per = Math.max(1, Math.floor(job.samples / BARS));
    let present = 0;
    for (let ci = 0; ci < job.chunkCount; ci++) {
      const chunk = readChunk(job, "mix", ci);
      if (!chunk) continue;
      present++;
      const base = ci * STEP_SAMPLES;
      for (let i = 0; i < CHUNK_SAMPLES; i += 64) {
        const pos = base + i;
        if (pos >= job.samples) break;
        const b = Math.min(BARS - 1, Math.floor(pos / per));
        const v = Math.max(Math.abs(chunk.L[i] as number), Math.abs(chunk.R[i] as number));
        if (v > (peaks[b] as number)) peaks[b] = v;
      }
    }
    const rounded = peaks.map((p) => Math.round(Math.min(1, p) * 1000) / 1000);
    if (present >= job.chunkCount && job.chunkCount > 0) {
      writeFileSync(cacheFile, JSON.stringify(rounded));
    }
    return { peaks: rounded };
  },

  async getJob(args) {
    const job = jobs.get(str(args.jobId));
    if (!job) return { found: false, name: "", bpm: 0, durationSec: 0, chunkCount: 0, vocalChunks: 0, status: "" };
    return {
      found: true, name: job.name, bpm: job.bpm, durationSec: job.durationSec,
      chunkCount: job.chunkCount, vocalChunks: job.vocalDone.size,
      status: job.vocalDone.size >= job.chunkCount && job.chunkCount > 0 ? "done" : "processing",
    };
  },
};

/* ---------------- HTTP -------------------------------------------------- */
function sendJson(res: ServerResponse, code: number, obj: unknown) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(body);
}
function readBody(req: IncomingMessage, limit = 4 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) { reject(new Error("body-too-big")); req.destroy(); return; }
      parts.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};
function serveFile(res: ServerResponse, path: string, req: IncomingMessage) {
  const ext = path.slice(path.lastIndexOf("."));
  const size = statSync(path).size;
  const range = req.headers.range;
  if (range && ext === ".mp3") {
    const m = /bytes=(\d+)-(\d*)/.exec(range);
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
      res.writeHead(206, {
        "content-type": MIME[ext], "accept-ranges": "bytes",
        "content-range": `bytes ${start}-${end}/${size}`,
        "content-length": end - start + 1, "cache-control": "no-store",
      });
      createReadStream(path, { start, end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, {
    "content-type": MIME[ext] ?? "application/octet-stream",
    "content-length": size,
    "accept-ranges": "bytes",
    "cache-control": ext === ".html" ? "no-store" : "public, max-age=3600",
  });
  createReadStream(path).pipe(res);
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = decodeURIComponent(url.pathname);
    if (path === "/health") {
      return sendJson(res, 200, { ok: true, rssMB: Math.round(process.memoryUsage().rss / 1048576) });
    }
    if (path === "/actions" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)).toString("utf8")) as {
        action?: string; args?: Args;
      };
      const fn = body.action ? actions[body.action] : undefined;
      if (!fn) return sendJson(res, 404, { error: "unknown-action" });
      const result = await fn(body.args ?? {});
      return sendJson(res, 200, { result });
    }
    if (path.startsWith("/stems/")) {
      const [, , jobId, file] = path.split("/");
      const job = jobId ? jobs.get(jobId) : undefined;
      if (!job || !file || file.includes("..")) return sendJson(res, 404, { error: "not-found" });
      const p = join(job.dir, normalize(file));
      if (!existsSync(p)) return sendJson(res, 404, { error: "not-found" });
      return serveFile(res, p, req);
    }
    const publicDir = join(ROOT, "public");
    const rel = path === "/" ? "index.html" : path.slice(1);
    const p = join(publicDir, normalize(rel));
    if (p.startsWith(publicDir) && existsSync(p) && statSync(p).isFile()) {
      return serveFile(res, p, req);
    }
    return serveFile(res, join(publicDir, "index.html"), req);
  } catch (e) {
    return sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});
server.listen(PORT, "0.0.0.0", () => {
  console.log(`DJ YANIV ESHATE vocal remover listening on 0.0.0.0:${PORT}`);
});
