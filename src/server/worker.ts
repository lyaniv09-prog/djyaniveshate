// Inference worker: runs at low OS priority so the main server stays
// responsive (Render health checks) while the 0.1-CPU free instance
// is saturated by ONNX inference. Same model, same settings.
import { setPriority } from "node:os";
import { join } from "node:path";
import { DIM_F, DIM_T } from "./dsp";

try {
  setPriority(0, 19);
} catch {
  /* priority is best-effort */
}

type OrtSession = {
  inputNames: string[];
  run: (feeds: Record<string, unknown>) => Promise<Record<string, { data: Float32Array }>>;
};
let sessionPromise: Promise<{
  session: OrtSession;
  Tensor: new (t: string, d: Float32Array, dims: number[]) => unknown;
}> | null = null;
function getSession() {
  if (!sessionPromise) {
    sessionPromise = (async () => {
      const ort = (await import("onnxruntime-node")) as unknown as {
        InferenceSession: { create: (b: Uint8Array, o: Record<string, unknown>) => Promise<OrtSession> };
        Tensor: new (t: string, d: Float32Array, dims: number[]) => unknown;
      };
      const { readFileSync } = await import("node:fs");
      const modelPath = process.env.MODEL_PATH || join(process.cwd(), "model", "kim-vocal-2.fp16.onnx");
      const session = await ort.InferenceSession.create(readFileSync(modelPath), {
        executionProviders: ["cpu"],
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
        graphOptimizationLevel: "disabled",
        enableCpuMemArena: true,
        enableMemPattern: false,
      });
      return { session, Tensor: ort.Tensor };
    })();
  }
  return sessionPromise;
}

process.on("message", async (msg: { id: number; spec: Float32Array }) => {
  try {
    const { session, Tensor } = await getSession();
    const tensor = new Tensor("float32", msg.spec, [1, 4, DIM_F, DIM_T]);
    const output = await session.run({ [session.inputNames[0] as string]: tensor });
    const data = (Object.values(output)[0] as { data: Float32Array }).data;
    process.send?.({ id: msg.id, ok: true, data });
  } catch (e) {
    process.send?.({ id: msg.id, ok: false, error: String(e).slice(0, 200) });
  }
});

/* Finalize (overlap-add + studio clean + MP3 encode) also runs here,
   in a fresh low-priority worker with no model loaded, so the main
   server stays responsive and peak memory stays under the cap. */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  CHUNK_SAMPLES, SR, STEP_SAMPLES, applyEffect, applyTuning, DRY_TUNING,
  peakNormalize, shapeBeat, studioClean,
  type EffectPreset, type Tuning,
} from "./dsp";

function readChunkFile(dir: string, kind: string, idx: number) {
  const p = join(dir, `${kind}-${idx}.pcm`);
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
function overlapAddDisk(dir: string, kind: string, count: number, totalSamples: number) {
  const L = new Float32Array(totalSamples);
  const R = new Float32Array(totalSamples);
  const overlap = CHUNK_SAMPLES - STEP_SAMPLES;
  for (let ci = 0; ci < count; ci++) {
    const chunk = readChunkFile(dir, kind, ci);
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

export interface FinalizeMsg {
  type: "finalize";
  id: number;
  dir: string;
  stem: string;
  effect: EffectPreset;
  tuning?: Tuning & { normalize: boolean };
  contiguous: number;
  totalSamples: number;
  partial: boolean;
}
async function finalize(msg: FinalizeMsg) {
  const { dir, stem, effect, tuning, contiguous, totalSamples, partial } = msg;
  const vocal = overlapAddDisk(dir, "vocal", contiguous, totalSamples);
  let L: Float32Array, R: Float32Array;
  if (stem === "acapella") {
    const mix = overlapAddDisk(dir, "mix", contiguous, totalSamples);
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
    const mix = overlapAddDisk(dir, "mix", contiguous, totalSamples);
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
  (globalThis as { gc?: () => void }).gc?.();
  const mp3 = await encodeMp3_320(L, R);
  const tuningKey = tuning
    ? `t${tuning.strength}-${tuning.clean}-${tuning.basscut}-${tuning.presence}-${tuning.width}-${tuning.normalize ? 1 : 0}`
    : effect;
  const file = `${stem}${stem === "acapella" ? "-studio" : ""}-${tuningKey}-${contiguous}.mp3`;
  writeFileSync(join(dir, file), mp3);
  return {
    file,
    seconds: Math.round(totalSamples / SR),
    partial, peak, rms, sizeBytes: mp3.length, peaks,
  };
}
process.on("message", async (msg: FinalizeMsg) => {
  if (msg?.type !== "finalize") return;
  try {
    const result = await finalize(msg);
    process.send?.({ id: msg.id, ok: true, result });
  } catch (e) {
    process.send?.({ id: msg.id, ok: false, error: String(e).slice(0, 200) });
  }
});
