import { useCallback, useEffect, useRef, useState } from "react";
import { SafeAreaTopScrim, bytesToBase64 } from "./shims";
import { api } from "./api";
const FIELDS = { prepareFromLink: { url: { type: "url" as const, required: true, maxLength: 2000 } } };

/* DJ YANIV ESHATE — VOCAL REMOVER.
   Same site as the old in-browser version: same layout, order, texts and
   options. The only change is the backend — separation runs on the server
   (actions in server/src/actions.ts), so phone/computer only upload and
   download and there are no crashes. */

type Choice = "acap" | "inst" | "beat";
type Stem = "acapella" | "instrumental" | "beat";
type EffectKey = "balanced" | "clean" | "natural" | "bold";
type Phase =
  | "idle"
  | "uploading"
  | "preparing"
  | "decoding-local"
  | "processing"
  | "done"
  | "error";

const STEM_OF: Record<Choice, Stem> = {
  acap: "acapella",
  inst: "instrumental",
  beat: "beat",
};

const CHOICES: Record<
  Choice,
  { label: string; title: string; process: string; hint: string; suffix: string; ready: string; shareReady: string }
> = {
  acap: {
    label: "אקפלה",
    title: "האקפלה שבחרת מוכנה",
    process: "הכנה מחדש ל־MP3 320kbps — אקפלה",
    hint: "נבחרה: אקפלה — רק קול הזמר, נקי, בהפרדת AI. תתכונן לבד מיד אחרי ההעלאה, גם באייפון וגם במחשב.",
    suffix: "Acapella",
    ready: "הורדת האקפלה (MP3 320kbps)",
    shareReady: "שמירת האקפלה לקבצים (MP3 320kbps)",
  },
  inst: {
    label: "אינסטרומנטל",
    title: "האינסטרומנטל שבחרת מוכן",
    process: "הכנה מחדש ל־MP3 320kbps — אינסטרומנטל",
    hint: "נבחר: אינסטרומנטל — מנגינה וביט בלי קול, בהפרדת AI. יתכונן לבד מיד אחרי ההעלאה, גם באייפון וגם במחשב.",
    suffix: "Instrumental",
    ready: "הורדת האינסטרומנטל (MP3 320kbps)",
    shareReady: "שמירת האינסטרומנטל לקבצים (MP3 320kbps)",
  },
  beat: {
    label: "ביט",
    title: "הביט שבחרת מוכן",
    process: "הכנה מחדש ל־MP3 320kbps — ביט",
    hint: "נבחר: ביט — רק תופים, קיק ובאס, מהאינסטרומנטל של ה־AI. יתכונן לבד מיד אחרי ההעלאה, גם באייפון וגם במחשב.",
    suffix: "Beat",
    ready: "הורדת הביט (MP3 320kbps)",
    shareReady: "שמירת הביט לקבצים (MP3 320kbps)",
  },
};

interface Tuning {
  strength: number;
  clean: number;
  basscut: number;
  presence: number;
  width: number;
}
/* DRY is the default: every tuning control off, full stereo width,
   normalize off — the separated stem exactly as the AI produced it.
   The other presets are strictly opt-in (same values as the old site). */
const PRESETS: Record<"dry" | EffectKey, Tuning> = {
  dry: { strength: 0, clean: 0, basscut: 0, presence: 0, width: 60 },
  balanced: { strength: 35, clean: 40, basscut: 80, presence: 25, width: 60 },
  clean: { strength: 75, clean: 80, basscut: 110, presence: 35, width: 45 },
  natural: { strength: 10, clean: 15, basscut: 55, presence: 10, width: 60 },
  bold: { strength: 45, clean: 50, basscut: 90, presence: 75, width: 55 },
};
const EFFECT_NAMES: Record<EffectKey, string> = {
  balanced: "מאוזן",
  clean: "נקי מרבי",
  natural: "טבעי ועדין",
  bold: "קול בולט",
};
const EFFECT_DESCS: Record<EffectKey, string> = {
  balanced: "ניקוי עדין מעל ההפרדה — עם יבש ונקי או בלעדיו",
  clean: "מינימום כלים ברקע — עם יבש ונקי או בלעדיו",
  natural: "שומר על אופי הקול — עם יבש ונקי או בלעדיו",
  bold: "נוכחות חזקה קדימה — עם יבש ונקי או בלעדיו",
};

const CHUNK_SAMPLES = 64512;
const STEP_SAMPLES = 49152;
const SR = 44100;

function isIOS(): boolean {
  const ua = navigator.userAgent;
  return (
    /iPhone|iPad|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}
function canShareFiles(): boolean {
  try {
    const nav = navigator as unknown as Record<string, unknown>;
    const canShare = nav.canShare as
      | ((data: { files: File[] }) => boolean)
      | undefined;
    return !!(
      typeof nav.share === "function" &&
      canShare &&
      canShare.call(navigator, { files: [new File(["x"], "test.mp3", { type: "audio/mpeg" })] })
    );
  } catch {
    return false;
  }
}
function fmtTime(s: number): string {
  if (!isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec < 10 ? "0" : ""}${sec}`;
}
function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function fmtDb(v: number): string {
  return `${v <= -60 ? "−∞" : v.toFixed(1)} dB`;
}

interface StemFile {
  url: string;
  seconds: number;
  partial: boolean;
  peak: number;
  rms: number;
  sizeBytes: number;
  peaks: number[];
  tuningKey: string;
  uptoChunks: number;
}
function tuningKeyOf(t: Tuning, normalize: boolean): string {
  return [t.strength, t.clean, t.basscut, t.presence, t.width, normalize ? 1 : 0].join("|");
}

const ICONS = {
  acap: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 3a3 3 0 0 1 3 3v5a3 3 0 0 1-6 0V6a3 3 0 0 1 3-3z" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" /></svg>
  ),
  inst: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 18V6l10-2v11" /><circle cx="6.5" cy="18" r="2.5" /><circle cx="16.5" cy="15" r="2.5" /></svg>
  ),
  beat: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><ellipse cx="12" cy="6" rx="8" ry="3" /><path d="M4 6v7c0 1.7 3.6 3 8 3s8-1.3 8-3V6" /><path d="M4 13v5c0 1.7 3.6 3 8 3s8-1.3 8-3v-5" /></svg>
  ),
  check: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 13 4 4L19 7" /></svg>
  ),
  download: (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 4v12m0 0 4-4m-4 4-4-4" /><path d="M4 17v2a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-2" /></svg>
  ),
  play: (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" /></svg>
  ),
  pause: (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1" /><rect x="14" y="5" width="4" height="14" rx="1" /></svg>
  ),
};

export function App() {
  const [theme, setTheme] = useState<string>(() => {
    try {
      const t = localStorage.getItem("dj-yaniv-theme");
      return t === "teal" || t === "violet" || t === "magenta" ? t : "gold";
    } catch {
      return "gold";
    }
  });
  const [choice, setChoice] = useState<Choice>("acap");
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState("");
  const [songName, setSongName] = useState("");
  const [fileSize, setFileSize] = useState(0);
  const [fileExt, setFileExt] = useState("");
  const [metaChannels, setMetaChannels] = useState(0);
  const [metaRate, setMetaRate] = useState(0);
  const [originalUrl, setOriginalUrl] = useState("");
  const [link, setLink] = useState("");
  const [bpm, setBpm] = useState(0);
  const [bpmConf, setBpmConf] = useState(0);
  const [bpmSource, setBpmSource] = useState("");
  const [bpmManual, setBpmManual] = useState("");
  const [durationSec, setDurationSec] = useState(0);
  const [chunkCount, setChunkCount] = useState(0);
  const [doneChunks, setDoneChunks] = useState(0);
  const [uploadPct, setUploadPct] = useState(0);
  const [stemFiles, setStemFiles] = useState<Partial<Record<Choice, StemFile>>>({});
  // The file the comparison player is actually playing. While a
  // partial preview is playing, a longer file is queued and swapped
  // in only near the frontier (preloaded), so playback never stalls
  // on a reload mid-song.
  const [playFile, setPlayFile] = useState<StemFile | null>(null);
  const [waitingFrontier, setWaitingFrontier] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const [peaks, setPeaks] = useState<number[]>([]);
  const [source, setSource] = useState<"orig" | Choice>("orig");
  const [playing, setPlaying] = useState(false);
  const [playTime, setPlayTime] = useState(0);
  const [miniPlaying, setMiniPlaying] = useState(false);
  const [miniTime, setMiniTime] = useState(0);
  const [dryBase, setDryBase] = useState(true);
  const [activeEffect, setActiveEffect] = useState<EffectKey | null>(null);
  const [customTuning, setCustomTuning] = useState(false);
  const [tuning, setTuning] = useState<Tuning>(PRESETS.dry);
  const [normalize, setNormalize] = useState(false);
  const [stale, setStale] = useState(false);
  const [statusMsg, setStatusMsg] = useState("");
  const [cancelled, setCancelled] = useState(false);
  // Bumped for every new song: audio elements are keyed by it, so a
  // new song always gets brand-new <audio> elements instead of
  // reusing the previous song's (possibly ended/stuck) ones.
  const [songSeq, setSongSeq] = useState(0);
  const [shareSave] = useState<boolean>(() => isIOS() && canShareFiles());

  const jobRef = useRef("");
  const runRef = useRef(0);
  const startRef = useRef(0);
  const choiceRef = useRef<Choice>("acap");
  const tuningRef = useRef<Tuning>(PRESETS.dry);
  const normalizeRef = useRef(false);
  const sourceRef = useRef<"orig" | Choice>("orig");
  const phaseRef = useRef<Phase>("idle");
  const doneSetRef = useRef<Set<number>>(new Set());
  const doneCountRef = useRef(0);
  const totalRef = useRef(0);
  const pendingStemPlayRef = useRef(false);
  const playFileRef = useRef<StemFile | null>(null);
  const stemFilesRef = useRef<Partial<Record<Choice, StemFile>>>({});
  const playChoiceRef = useRef<Choice>("acap");
  const nextFileRef = useRef<StemFile | null>(null);
  const waitingRef = useRef(false);
  const resumePosRef = useRef<number | null>(null);
  const preloadRef = useRef<HTMLAudioElement | null>(null);
  const finalizeBusyRef = useRef<Map<Choice, string>>(new Map());
  const waveCacheRef = useRef<{
    key: string;
    heights: number[];
    base: string;
    played: string;
  }>({ key: "", heights: [], base: "", played: "" });
  const lastDrawRef = useRef(new WeakMap<HTMLCanvasElement, string>());
  const preparedToRef = useRef(0);
  const preloadStartedRef = useRef("");
  const playingRef = useRef(false);
  const playTimeRef = useRef(0);
  const reprepareTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wakeLockRef = useRef<{ release: () => Promise<void> } | null>(null);
  const origAudioRef = useRef<HTMLAudioElement>(null);
  const stemAudioRef = useRef<HTMLAudioElement>(null);
  const miniAudioRef = useRef<HTMLAudioElement>(null);
  const waveRef = useRef<HTMLCanvasElement>(null);
  const miniWaveRefs = useRef<Partial<Record<Choice, HTMLCanvasElement | null>>>({});

  choiceRef.current = choice;
  tuningRef.current = tuning;
  normalizeRef.current = normalize;
  sourceRef.current = source;
  phaseRef.current = phase;
  playingRef.current = playing;
  stemFilesRef.current = stemFiles;
  playTimeRef.current = playTime;

  const busy =
    phase === "uploading" || phase === "preparing" || phase === "decoding-local" || phase === "processing";
  const hasSong = !!songName;
  const currentFile = stemFiles[choice];
  const hasResult = (Object.values(stemFiles) as StemFile[]).some((f) => f && !f.partial);
  const effectiveBpm = bpmManual.trim() ? Number(bpmManual) || bpm : bpm;
  const progressPct =
    phase === "uploading"
      ? Math.round(uploadPct * 0.15)
      : chunkCount > 0 && (phase === "processing" || phase === "done")
        ? Math.min(100, 15 + Math.round((doneChunks / chunkCount) * 85))
        : phase === "preparing" || phase === "decoding-local"
          ? 15
          : 0;
  const etaSec =
    phase === "processing" && doneChunks > 0 && chunkCount > doneChunks
      ? Math.round((elapsed / Math.max(1, doneChunks)) * (chunkCount - doneChunks))
      : 0;

  /* design themes: instant CSS-variable swap, remembered on this device */
  useEffect(() => {
    if (theme === "gold") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", theme);
    try {
      localStorage.setItem("dj-yaniv-theme", theme);
    } catch {
      /* ignore */
    }
  }, [theme]);

  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - startRef.current) / 1000)), 1000);
    return () => clearInterval(t);
  }, [busy]);

  const acquireWakeLock = useCallback(async () => {
    try {
      const nav = navigator as Navigator & {
        wakeLock?: { request: (type: string) => Promise<{ release: () => Promise<void> }> };
      };
      if (nav.wakeLock && !wakeLockRef.current) {
        wakeLockRef.current = await nav.wakeLock.request("screen");
      }
    } catch {
      /* wake lock is best-effort */
    }
  }, []);
  const releaseWakeLock = useCallback(() => {
    void wakeLockRef.current?.release().catch(() => {});
    wakeLockRef.current = null;
  }, []);

  const finalize = useCallback(
    async (jobId: string, which: Choice, upto?: number): Promise<StemFile | null> => {
      if (finalizeBusyRef.current.get(which) === jobId && upto !== undefined) return null;
      finalizeBusyRef.current.set(which, jobId);
      try {
        const res = await api.finalizeStem({
          jobId,
          stem: STEM_OF[which],
          effect: "dry",
          tuning:
            which === "acap"
              ? { ...tuningRef.current, normalize: normalizeRef.current }
              : undefined,
          uptoChunk: upto,
        });
        const file: StemFile = {
          url: res.url,
          seconds: res.seconds,
          partial: res.partial,
          peak: res.peak,
          rms: res.rms,
          sizeBytes: res.sizeBytes,
          peaks: res.peaks,
          tuningKey: tuningKeyOf(tuningRef.current, normalizeRef.current),
          uptoChunks: upto ?? totalRef.current,
        };
        // A finalize from the previous song may resolve after a new
        // song started: never let its file into the new song's state
        // (it would block the new partial previews and play/download
        // the wrong song).
        if (jobRef.current !== jobId) return null;
        setStemFiles((prev) => {
          const existing = prev[which];
          if (existing && !existing.partial && file.partial) return prev;
          return { ...prev, [which]: file };
        });
        if (which === "acap" && !file.partial) setStale(false);
        return file;
      } catch {
        return null;
      } finally {
        if (finalizeBusyRef.current.get(which) === jobId) {
          finalizeBusyRef.current.delete(which);
        }
      }
    },
    [],
  );

  const processAll = useCallback(
    async (jobId: string, total: number, run: number) => {
      setPhase("processing");
      totalRef.current = total;
      let next = 0;
      let previewAt = doneCountRef.current + 12;
      const worker = async () => {
        while (next < total) {
          if (runRef.current !== run) return;
          const idx = next++;
          if (doneSetRef.current.has(idx)) continue;
          // preparation runs in parallel; wait until this chunk exists
          while (idx >= preparedToRef.current && runRef.current === run) {
            await new Promise((r) => setTimeout(r, 400));
          }
          if (runRef.current !== run) return;
          let ok = false;
          for (let attempt = 0; attempt < 6 && !ok; attempt++) {
            try {
              await api.processChunk({ jobId, idx });
              ok = true;
            } catch {
              await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
            }
          }
          if (!ok) throw new Error("chunk-failed");
          doneSetRef.current.add(idx);
          doneCountRef.current = doneSetRef.current.size;
          if (runRef.current !== run) return;
          setDoneChunks(doneCountRef.current);
          const done = doneCountRef.current;
          if (done >= previewAt && done < total - 1 && choiceRef.current !== "beat") {
            const listening =
              sourceRef.current !== "orig" || pendingStemPlayRef.current || waitingRef.current;
            const havePreview = !!playFileRef.current;
            if (listening || !havePreview) {
              previewAt = done + 36;
              void finalize(jobId, choiceRef.current, done);
              void api
                .getPeaks({ jobId })
                .then((r) => {
                  if (runRef.current === run && r.peaks.length) setPeaks(r.peaks);
                })
                .catch(() => {});
            } else {
              previewAt = done + 18;
            }
          }
        }
      };
      await Promise.all([worker(), worker()]);
      if (runRef.current !== run) return;
      setPhase("done");
      setFinalizing(true);
      await finalize(jobId, choiceRef.current);
      setFinalizing(false);
      releaseWakeLock();
      void api
        .getPeaks({ jobId })
        .then((r) => {
          if (runRef.current === run && r.peaks.length) setPeaks(r.peaks);
        })
        .catch(() => {});
    },
    [finalize, releaseWakeLock],
  );

  const decodeLocallyAndUpload = useCallback(
    async (jobId: string, file: File, run: number) => {
      setPhase("decoding-local");
      const buf = await file.arrayBuffer();
      const Ctx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      let audio: AudioBuffer;
      try {
        audio = await ctx.decodeAudioData(buf.slice(0));
      } finally {
        void ctx.close();
      }
      setMetaChannels(audio.numberOfChannels);
      setMetaRate(audio.sampleRate);
      const srcL = audio.getChannelData(0);
      const srcR = audio.numberOfChannels > 1 ? audio.getChannelData(1) : srcL;
      const ratio = SR / audio.sampleRate;
      const samples = Math.min(Math.floor(srcL.length * ratio), SR * 480);
      const L = new Float32Array(samples);
      const R = new Float32Array(samples);
      for (let i = 0; i < samples; i++) {
        const pos = i / ratio;
        const i0 = Math.floor(pos);
        const frac = pos - i0;
        const aL = srcL[i0] ?? 0;
        const bL = srcL[i0 + 1] ?? aL;
        const aR = srcR[i0] ?? 0;
        const bR = srcR[i0 + 1] ?? aR;
        L[i] = aL + (bL - aL) * frac;
        R[i] = aR + (bR - aR) * frac;
      }
      const total = samples <= CHUNK_SAMPLES ? 1 : Math.ceil((samples - CHUNK_SAMPLES) / STEP_SAMPLES) + 1;
      setChunkCount(total);
      setDurationSec(Math.round(samples / SR));
      for (let ci = 0; ci < total; ci++) {
        if (runRef.current !== run) return;
        const start = ci * STEP_SAMPLES;
        const bytes = new Uint8Array(CHUNK_SAMPLES * 4);
        const view = new DataView(bytes.buffer);
        for (let i = 0; i < CHUNK_SAMPLES; i++) {
          const idx = start + i;
          const lv = idx < samples ? (L[idx] as number) : 0;
          const rv = idx < samples ? (R[idx] as number) : 0;
          view.setInt16(i * 4, Math.max(-32768, Math.min(32767, Math.round(lv * 32767))), true);
          view.setInt16(i * 4 + 2, Math.max(-32768, Math.min(32767, Math.round(rv * 32767))), true);
        }
        await api.uploadPcmChunk({
          jobId,
          idx: ci,
          pcmBase64: bytesToBase64(bytes),
          totalChunks: total,
          samples,
          bpm: 0,
        });
        setUploadPct(Math.round(((ci + 1) / total) * 100));
      }
      void api
        .getPeaks({ jobId })
        .then((r) => {
          if (runRef.current === run) setPeaks(r.peaks);
        })
        .catch(() => {});
      void api
        .detectBpmFromPcm({
          jobId,
          headBase64: bytesToBase64(new Uint8Array(buf.slice(0, 512 * 1024))),
        })
        .then((r) => {
          if (runRef.current === run && r.bpm) {
            setBpm(r.bpm);
            setBpmConf(r.bpmConf);
            setBpmSource(r.bpmSource);
          }
        })
        .catch(() => {});
      preparedToRef.current = total;
      await processAll(jobId, total, run);
    },
    [processAll],
  );

  const prepareRest = useCallback(async (jobId: string, total: number, run: number) => {
    let from = Math.min(24, total);
    preparedToRef.current = Math.max(preparedToRef.current, from);
    while (from < total) {
      if (runRef.current !== run) return;
      let res: Awaited<ReturnType<typeof api.prepareMore>> | null = null;
      for (let attempt = 0; attempt < 6 && !res; attempt++) {
        try {
          res = await api.prepareMore({ jobId, from });
        } catch (e) {
          if (attempt === 5) throw e;
          await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
          if (runRef.current !== run) return;
        }
      }
      if (!res) return;
      from = res.storedTo;
      preparedToRef.current = Math.max(preparedToRef.current, from);
      if (res.done) break;
    }
    preparedToRef.current = total;
  }, []);

  /* Full reset between songs: every piece of state, ref and audio
     element from the previous song is cleared, so loading a second
     (third, fourth…) song works exactly like the first — preview,
     original and download — with no page refresh. Anything left
     over (old job id, old duration, an ended <audio> element, a
     pending reprepare timer, waveform caches) previously made the
     next song's acapella silent or stale. */
  const resetForNewSong = useCallback((name: string) => {
    startRef.current = Date.now();
    setElapsed(0);
    setNotice("");
    setStatusMsg("");
    setSongSeq((s) => s + 1);
    jobRef.current = "";
    totalRef.current = 0;
    setPhase("preparing");
    phaseRef.current = "preparing";
    setFinalizing(false);
    finalizeBusyRef.current.clear();
    if (reprepareTimer.current) {
      clearTimeout(reprepareTimer.current);
      reprepareTimer.current = null;
    }
    setStemFiles({});
    stemFilesRef.current = {};
    setPlayFile(null);
    playFileRef.current = null;
    playChoiceRef.current = choiceRef.current;
    nextFileRef.current = null;
    waitingRef.current = false;
    setWaitingFrontier(false);
    resumePosRef.current = null;
    preparedToRef.current = 0;
    preloadStartedRef.current = "";
    if (preloadRef.current) {
      preloadRef.current.pause();
      preloadRef.current.removeAttribute("src");
      preloadRef.current.load();
      preloadRef.current = null;
    }
    setDoneChunks(0);
    doneSetRef.current = new Set();
    doneCountRef.current = 0;
    setChunkCount(0);
    setUploadPct(0);
    setDurationSec(0);
    setFileSize(0);
    setFileExt("");
    setMetaChannels(0);
    setMetaRate(0);
    setBpm(0);
    setBpmConf(0);
    setBpmSource("");
    setBpmManual("");
    setSongName(name);
    setPeaks([]);
    waveCacheRef.current = { key: "", heights: [], base: "", played: "" };
    lastDrawRef.current = new WeakMap();
    setSource("orig");
    sourceRef.current = "orig";
    setPlaying(false);
    playingRef.current = false;
    setPlayTime(0);
    playTimeRef.current = 0;
    setMiniPlaying(false);
    setMiniTime(0);
    setStale(false);
    setCancelled(false);
    pendingStemPlayRef.current = false;
    for (const audio of [origAudioRef.current, stemAudioRef.current, miniAudioRef.current]) {
      if (!audio) continue;
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
  }, []);

  const startWithFile = useCallback(
    async (file: File) => {
      const run = ++runRef.current;
      resetForNewSong(file.name);
      setFileSize(file.size);
      const ext = (file.name.split(".").pop() ?? "").toLowerCase();
      setFileExt(ext);
      setMetaChannels(0);
      setMetaRate(0);
      setOriginalUrl((prev) => {
        if (prev.startsWith("blob:")) URL.revokeObjectURL(prev);
        return URL.createObjectURL(file);
      });
      void acquireWakeLock();
      try {
        const { jobId } = await api.createJob({ name: file.name, ext });
        jobRef.current = jobId;
        const needsLocal = ["m4a", "aac", "ogg", "opus", "aiff", "aif", "wma"].includes(ext);
        if (needsLocal) {
          await decodeLocallyAndUpload(jobId, file, run);
          return;
        }
        setPhase("uploading");
        const bytes = new Uint8Array(await file.arrayBuffer());
        const PIECE = 768 * 1024;
        const pieces = Math.ceil(bytes.length / PIECE);
        let nextPiece = 0;
        let uploaded = 0;
        const uploadWorker = async () => {
          while (nextPiece < pieces) {
            if (runRef.current !== run) return;
            const i = nextPiece++;
            let ok = false;
            for (let attempt = 0; attempt < 4 && !ok; attempt++) {
              try {
                await api.uploadChunk({
                  jobId,
                  idx: i,
                  dataBase64: bytesToBase64(bytes.subarray(i * PIECE, (i + 1) * PIECE)),
                });
                ok = true;
              } catch {
                await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
              }
            }
            if (!ok) throw new Error("upload-failed");
            uploaded++;
            setUploadPct(Math.round((uploaded / pieces) * 100));
          }
        };
        await Promise.all([uploadWorker(), uploadWorker()]);
        setPhase("preparing");
        const prepared = await api.prepareJob({ jobId });
        if (runRef.current !== run) return;
        if (!prepared.ok) {
          if (prepared.unsupported) {
            await decodeLocallyAndUpload(jobId, file, run);
            return;
          }
          throw new Error(prepared.error || "prepare-failed");
        }
        setBpm(prepared.bpm);
      setBpmConf(prepared.bpmConf);
      setBpmSource(prepared.bpmSource);
        setBpmConf(prepared.bpmConf);
        setBpmSource(prepared.bpmSource);
        setDurationSec(prepared.durationSec);
        setChunkCount(prepared.chunkCount);
        void api
          .getPeaks({ jobId })
          .then((r) => {
            if (runRef.current === run) setPeaks(r.peaks);
          })
          .catch(() => {});
        preparedToRef.current = Math.min(24, prepared.chunkCount);
        await Promise.all([
          prepareRest(jobId, prepared.chunkCount, run),
          processAll(jobId, prepared.chunkCount, run),
        ]);
      } catch (e) {
        if (runRef.current !== run) return;
        setPhase("error");
        releaseWakeLock();
        setNotice(
          "משהו השתבש בעיבוד. נסה שוב — אם זה חוזר, נסה קובץ אחר או פורמט MP3/WAV.",
        );
      }
    },
    [acquireWakeLock, decodeLocallyAndUpload, prepareRest, processAll, releaseWakeLock, resetForNewSong],
  );

  const startWithLink = useCallback(async () => {
    const url = link.trim();
    if (!url) return;
    if (/youtube\.com|youtu\.be/i.test(url)) {
      setNotice("קישור יוטיוב לא נתמך. הדבק קישור ישיר לקובץ שמע (MP3/WAV/M4A/FLAC/OGG), או העלה את הקובץ מהמכשיר.");
      return;
    }
    const run = ++runRef.current;
    const name = decodeURIComponent(url.split("/").pop() ?? "שיר מהקישור");
    resetForNewSong(name);
    setFileSize(0);
    setFileExt((name.split(".").pop() ?? "").toLowerCase());
    setMetaChannels(0);
    setMetaRate(0);
    setOriginalUrl((prev) => {
      if (prev.startsWith("blob:")) URL.revokeObjectURL(prev);
      return url;
    });
    setPhase("preparing");
    void acquireWakeLock();
    try {
      const prepared = await api.prepareFromLink({ url, name: "" });
      if (runRef.current !== run) return;
      jobRef.current = prepared.jobId;
      if (!prepared.ok) {
        throw new Error(
          prepared.unsupported
            ? "הפורמט בקישור לא נתמך בשרת. הורד את הקובץ למכשיר והעלה אותו כאן."
            : "לא הצלחתי להוריד את הקובץ מהקישור. בדוק שהקישור ישיר לקובץ שמע ונסה שוב.",
        );
      }
      setBpm(prepared.bpm);
      setBpmConf(prepared.bpmConf);
      setBpmSource(prepared.bpmSource);
      setDurationSec(prepared.durationSec);
      setChunkCount(prepared.chunkCount);
      void api
        .getPeaks({ jobId: prepared.jobId })
        .then((r) => {
          if (runRef.current === run) setPeaks(r.peaks);
        })
        .catch(() => {});
      preparedToRef.current = Math.min(24, prepared.chunkCount);
      await Promise.all([
        prepareRest(prepared.jobId, prepared.chunkCount, run),
        processAll(prepared.jobId, prepared.chunkCount, run),
      ]);
    } catch (e) {
      if (runRef.current !== run) return;
      setPhase("error");
      releaseWakeLock();
      setNotice("משהו השתבש בעיבוד הקישור. נסה שוב, או העלה את הקובץ מהמכשיר.");
    }
  }, [acquireWakeLock, link, prepareRest, processAll, releaseWakeLock, resetForNewSong]);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const file = e.clipboardData?.files?.[0];
      if (file) {
        e.preventDefault();
        void startWithFile(file);
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [startWithFile]);

  const cancelPreparation = useCallback(() => {
    runRef.current++;
    setCancelled(true);
    setPhase("idle");
    setFinalizing(false);
    pendingStemPlayRef.current = false;
    waitingRef.current = false;
    setWaitingFrontier(false);
    setPlaying(false);
    releaseWakeLock();
  }, [releaseWakeLock]);

  const resumePreparation = useCallback(() => {
    const jobId = jobRef.current;
    const total = totalRef.current || chunkCount;
    if (!jobId || !total) return;
    setCancelled(false);
    startRef.current = Date.now() - elapsed * 1000;
    void acquireWakeLock();
    const run = ++runRef.current;
    preparedToRef.current = total;
    void processAll(jobId, total, run).catch(() => {
      if (runRef.current === run) {
        setPhase("error");
        setNotice("משהו השתבש בעיבוד. נסה שוב — אם זה חוזר, נסה קובץ אחר או פורמט MP3/WAV.");
      }
    });
  }, [acquireWakeLock, chunkCount, elapsed, processAll]);

  const pickChoice = useCallback(
    async (which: Choice) => {
      setChoice(which);
      choiceRef.current = which;
      const jobId = jobRef.current;
      if (sourceRef.current !== "orig" && sourceRef.current !== which) {
        stemAudioRef.current?.pause();
        setSource("orig");
        sourceRef.current = "orig";
        setPlaying(false);
      }
      miniAudioRef.current?.pause();
      setMiniPlaying(false);
      if (!jobId || !hasSong) return;
      if (cancelled) {
        resumePreparation();
        return;
      }
      const existing = stemFiles[which];
      const tuningStale =
        which === "acap" &&
        existing &&
        existing.tuningKey !== tuningKeyOf(tuningRef.current, normalizeRef.current);
      if (phaseRef.current === "done" && (!existing || existing.partial || tuningStale)) {
        setFinalizing(true);
        await finalize(jobId, which);
        setFinalizing(false);
      } else if (
        phaseRef.current === "processing" &&
        doneCountRef.current >= 3 &&
        !existing &&
        which !== "beat"
      ) {
        void finalize(jobId, which, doneCountRef.current);
      }
    },
    [cancelled, finalize, hasSong, resumePreparation, stemFiles],
  );

  /* ---- tuning / presets: three toggleable modes, same as the old site ---- */
  const scheduleReprepare = useCallback(() => {
    if (reprepareTimer.current) clearTimeout(reprepareTimer.current);
    reprepareTimer.current = setTimeout(() => {
      const jobId = jobRef.current;
      if (!jobId) return;
      if (phaseRef.current === "done") {
        setFinalizing(true);
        void finalize(jobId, "acap").then(() => setFinalizing(false));
      } else if (phaseRef.current === "processing" && doneCountRef.current >= 3) {
        void finalize(jobId, "acap", doneCountRef.current);
      }
    }, 700);
  }, [finalize]);

  const modeValues = useCallback(
    (dry: boolean, effect: EffectKey | null): Tuning => {
      if (!effect) return PRESETS.dry;
      const e = PRESETS[effect];
      if (!dry) return e;
      return {
        strength: Math.round(e.strength / 2),
        clean: Math.round(e.clean / 2),
        basscut: Math.round(e.basscut / 2 / 5) * 5,
        presence: Math.round(e.presence / 2),
        width: Math.round((PRESETS.dry.width + e.width) / 2),
      };
    },
    [],
  );

  const applyMode = useCallback(
    (dry: boolean, effect: EffectKey | null) => {
      setCustomTuning(false);
      const v = modeValues(dry, effect);
      setTuning(v);
      tuningRef.current = v;
      if (hasResult) setStale(true);
      scheduleReprepare();
    },
    [hasResult, modeValues, scheduleReprepare],
  );

  const clickPreset = (key: "dry" | EffectKey) => {
    if (key === "dry") {
      const dry = customTuning ? true : !dryBase;
      setDryBase(dry);
      applyMode(dry, activeEffect);
    } else {
      const effect = activeEffect === key && !customTuning ? null : key;
      setActiveEffect(effect);
      applyMode(dryBase, effect);
    }
  };

  const clickEffectOff = () => {
    setDryBase(true);
    setActiveEffect(null);
    setNormalize(false);
    normalizeRef.current = false;
    applyMode(true, null);
  };

  const onSlider = (key: keyof Tuning, value: number) => {
    const next = { ...tuningRef.current, [key]: value };
    setTuning(next);
    tuningRef.current = next;
    setCustomTuning(true);
    if (hasResult) setStale(true);
    scheduleReprepare();
  };

  const onNormalize = (checked: boolean) => {
    setNormalize(checked);
    normalizeRef.current = checked;
    if (hasResult) setStale(true);
    scheduleReprepare();
  };

  const clickProcess = async () => {
    if (!hasSong) return;
    if (cancelled) {
      resumePreparation();
      return;
    }
    const jobId = jobRef.current;
    if (!jobId || phaseRef.current !== "done") return;
    setFinalizing(true);
    await finalize(jobId, choiceRef.current);
    setFinalizing(false);
    setStatusMsg("ההכנה מחדש הסתיימה — ההאזנה וההורדה זהות.");
  };

  /* ---- smooth partial-preview playback ----
     While a partial file is playing, a longer file is preloaded in
     the background and swapped in only near the frontier (or when
     waiting at it), preserving position — no mid-song reload stall,
     no freeze at the end of the partial. */
  const swapToNextFile = useCallback((resumeAt?: number) => {
    const next = nextFileRef.current;
    if (!next) return;
    nextFileRef.current = null;
    resumePosRef.current = resumeAt ?? stemAudioRef.current?.currentTime ?? playTimeRef.current;
    waitingRef.current = false;
    setWaitingFrontier(false);
    pendingStemPlayRef.current = true;
    playFileRef.current = next;
    playChoiceRef.current = choiceRef.current;
    setPlayFile(next);
  }, []);

  useEffect(() => {
    const file = stemFiles[choice];
    if (!file) return;
    const pf = playFileRef.current;
    if (!pf || pf.url === file.url || playChoiceRef.current !== choice) {
      nextFileRef.current = null;
      playFileRef.current = file;
      playChoiceRef.current = choice;
      setPlayFile(file);
      return;
    }
    const listening =
      sourceRef.current !== "orig" &&
      (playingRef.current || waitingRef.current || pendingStemPlayRef.current);
    if (!listening) {
      nextFileRef.current = null;
      playFileRef.current = file;
      playChoiceRef.current = choice;
      setPlayFile(file);
      return;
    }
    if (file.seconds > pf.seconds || !file.partial) {
      nextFileRef.current = file;
      const pre = new Audio();
      if (!pf.partial && !file.partial) {
        pre.preload = "auto";
        pre.src = file.url;
        preloadRef.current = pre;
      }
      if (waitingRef.current) {
        const target = resumePosRef.current ?? pf.seconds;
        if (!file.partial || target < file.seconds - 0.3) swapToNextFile(target);
      } else if (!pf.partial && !file.partial) {
        // tuning update of the full file: swap once preloaded
        pre.addEventListener("canplaythrough", () => {
          if (nextFileRef.current === file) swapToNextFile();
        }, { once: true });
      }
    }
  }, [stemFiles, choice, swapToNextFile]);

  /* ---- comparison player ---- */
  const activeAudio = () =>
    sourceRef.current === "orig" ? origAudioRef.current : stemAudioRef.current;

  const switchSource = useCallback((next: "orig" | Choice, autoplay: boolean) => {
    const from = sourceRef.current === "orig" ? origAudioRef.current : stemAudioRef.current;
    const wasPlaying = from ? !from.paused && !from.ended : false;
    // The UI position, not the element's: an element whose new src
    // has not loaded yet can still report the previous song's end
    // position, which would seek the new stem to its end = silence.
    const t = Math.max(0, playTimeRef.current);
    from?.pause();
    miniAudioRef.current?.pause();
    setMiniPlaying(false);
    setSource(next);
    sourceRef.current = next;
    if (next !== "orig") {
      const file = stemFilesRef.current[next];
      if (
        file?.partial &&
        phaseRef.current === "processing" &&
        doneCountRef.current > file.uptoChunks + 4 &&
        jobRef.current
      ) {
        void finalize(jobRef.current, next, doneCountRef.current);
      }
    }
    const to = next === "orig" ? origAudioRef.current : stemAudioRef.current;
    if (!to) {
      pendingStemPlayRef.current = next !== "orig" && autoplay;
      setPlaying(false);
      return;
    }
    const wantPlay = autoplay || wasPlaying;
    const targetFile = next === "orig" ? null : stemFilesRef.current[next];
    const seek = () => {
      try {
        const d = to.duration;
        if (isFinite(d) && d > 0) {
          // At/past the end of a complete file: restart from 0
          // instead of playing the last instant and stopping.
          // A partial preview keeps the frontier behaviour: seek
          // to its end so onEnded waits for the next part.
          const atEnd = t >= d - 0.3 && !(targetFile?.partial);
          to.currentTime = atEnd ? 0 : Math.min(t, Math.max(0, d - 0.05));
          if (atEnd) {
            setPlayTime(0);
            playTimeRef.current = 0;
          }
        } else if (t > 0) {
          to.currentTime = t;
        }
      } catch {
        /* not ready yet */
      }
    };
    if (to.readyState >= 1) seek();
    else {
      to.addEventListener(
        "loadedmetadata",
        () => {
          seek();
          if (wantPlay && to.paused && sourceRef.current === next) {
            void to.play().catch(() => {});
          }
        },
        { once: true },
      );
    }
    if (wantPlay) {
      // Play synchronously inside the tap: iOS only honours play()
      // from a user gesture, and calling it also forces the load
      // when preload was deferred. Waiting for loadedmetadata
      // first left the second song's acapella silent.
      if (to.error) to.load();
      void to.play().catch(() => {
        if (next !== "orig") pendingStemPlayRef.current = true;
      });
    }
  }, [finalize]);

  const togglePlay = () => {
    if (waitingRef.current && sourceRef.current !== "orig") {
      waitingRef.current = false;
      setWaitingFrontier(false);
      pendingStemPlayRef.current = false;
      setPlaying(false);
      return;
    }
    const audio = activeAudio();
    if (!audio) {
      if (sourceRef.current !== "orig") pendingStemPlayRef.current = true;
      return;
    }
    if (audio.paused) {
      miniAudioRef.current?.pause();
      setMiniPlaying(false);
      if (audio.ended || (isFinite(audio.duration) && audio.duration > 0 && audio.currentTime >= audio.duration - 0.05)) {
        try {
          audio.currentTime = 0;
        } catch {
          /* ignore */
        }
        setPlayTime(0);
        playTimeRef.current = 0;
      }
      if (audio.error) audio.load();
      void audio.play().catch(() => {
        // One reload-and-retry inside the same tap for a stuck element.
        audio.load();
        void audio.play().catch(() => {});
      });
    } else {
      audio.pause();
    }
  };

  const seekTo = useCallback((t: number) => {
    const dur = durationSec || origAudioRef.current?.duration || 0;
    if (!dur) return;
    const clamped = Math.max(0, Math.min(dur - 0.05, t));
    const orig = origAudioRef.current;
    if (orig && orig.readyState >= 1) {
      try {
        orig.currentTime = Math.min(clamped, Math.max(0, (orig.duration || clamped) - 0.05));
      } catch {
        /* ignore */
      }
    }
    const pf = playFileRef.current;
    const stem = stemAudioRef.current;
    if (pf && clamped > pf.seconds - 0.3 && pf.partial) {
      const next = nextFileRef.current;
      if (next && clamped < next.seconds - 0.3) {
        swapToNextFile(clamped);
      } else {
        // beyond what is separated: wait there, resume when ready
        stem?.pause();
        resumePosRef.current = clamped;
        waitingRef.current = sourceRef.current !== "orig";
        setWaitingFrontier(waitingRef.current);
        pendingStemPlayRef.current = waitingRef.current;
        if (phaseRef.current === "processing" && jobRef.current) {
          void finalize(jobRef.current, choiceRef.current, doneCountRef.current);
        }
      }
    } else if (stem && stem.readyState >= 1) {
      try {
        stem.currentTime = Math.min(clamped, Math.max(0, (stem.duration || clamped) - 0.05));
      } catch {
        /* ignore */
      }
    }
    setPlayTime(clamped);
  }, [durationSec, finalize, swapToNextFile]);

  const toggleMini = () => {
    const audio = miniAudioRef.current;
    if (!audio) return;
    if (audio.paused) {
      origAudioRef.current?.pause();
      stemAudioRef.current?.pause();
      setPlaying(false);
      if (audio.ended || (isFinite(audio.duration) && audio.duration > 0 && audio.currentTime >= audio.duration - 0.05)) {
        try {
          audio.currentTime = 0;
        } catch {
          /* ignore */
        }
        setMiniTime(0);
      }
      if (audio.error) audio.load();
      void audio.play().catch(() => {
        audio.load();
        void audio.play().catch(() => {});
      });
    } else {
      audio.pause();
    }
  };

  const seekMini = (t: number) => {
    const audio = miniAudioRef.current;
    const dur = durationSec || audio?.duration || 0;
    if (!audio || !dur) return;
    const clamped = Math.max(0, Math.min(dur - 0.05, t));
    if (audio.readyState >= 1) {
      try {
        audio.currentTime = Math.min(clamped, Math.max(0, (audio.duration || clamped) - 0.05));
      } catch {
        /* ignore */
      }
    }
    setMiniTime(clamped);
  };

  /* ---- download: iOS share-to-Files, desktop/Android direct ---- */
  const mp3FileName = (which: Choice) => {
    const base = (songName || "song").replace(/\.[^.]+$/, "").replace(/[\\/:*?"<>|]/g, "_");
    return (
      `${base} - ${CHOICES[which].suffix}` +
      (effectiveBpm ? ` - ${Math.round(effectiveBpm)} BPM` : "") +
      " (320kbps).mp3"
    );
  };

  const download = async (which: Choice) => {
    const file = stemFiles[which];
    if (!file || file.partial) return;
    const name = mp3FileName(which);
    try {
      if (!shareSave) {
        const a = document.createElement("a");
        a.href = file.url;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
        return;
      }
      const res = await fetch(file.url);
      const blob = await res.blob();
      const f = new File([blob], name, { type: "audio/mpeg" });
      if (navigator.canShare({ files: [f] })) {
        await navigator.share({ files: [f], title: name });
        return;
      }
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (e) {
      if ((e as Error)?.name !== "AbortError") {
        setNotice("ההורדה לא הצליחה. נסה שוב.");
      }
    }
  };

  /* ---- waveform drawing (same look as the old site) ----
     Cheap on iPhone: canvas is only resized when its box changes,
     colors/bar heights are cached, bars are batched into two paths,
     and a redraw is skipped unless the played-bar count, data,
     theme or size actually changed. */
  const drawBars = useCallback(
    (canvas: HTMLCanvasElement | null, data: number[], progress: number, playedVar: string) => {
      if (!canvas) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (!w || !h) return;
      const barW = 3;
      const gap = 1.6;
      const count = Math.floor(w / (barW + gap));
      const playedBars = Math.floor(count * Math.max(0, Math.min(1, progress)));
      const dataKey = data.length ? `${data.length}:${data[0]}:${data[data.length >> 1]}` : "empty";
      const drawKey = `${w}x${h}@${dpr}|${dataKey}|${playedVar}|${playedBars}`;
      if (lastDrawRef.current.get(canvas) === drawKey) return;
      lastDrawRef.current.set(canvas, drawKey);
      const targetW = Math.round(w * dpr);
      const targetH = Math.round(h * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      const g = canvas.getContext("2d");
      if (!g) return;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      const cacheKey = `${dataKey}|${w}x${h}|${playedVar}|${document.documentElement.getAttribute("data-theme") ?? ""}`;
      let cache = waveCacheRef.current;
      if (cache.key !== cacheKey) {
        const styles = getComputedStyle(document.documentElement);
        const base = styles.getPropertyValue("--wave").trim() || "#c3c8d2";
        const played = styles.getPropertyValue(playedVar).trim() || base;
        const heights: number[] = [];
        for (let i = 0; i < count; i++) {
          const idx = Math.floor((i / count) * data.length);
          const v = Math.max(0.015, Math.min(1, data[idx] ?? 0));
          heights.push(Math.max(2, v * (h - 18)));
        }
        cache = { key: cacheKey, heights, base, played };
        waveCacheRef.current = cache;
      }
      const mid = h / 2;
      if (!data.length) {
        g.strokeStyle = cache.base;
        g.lineWidth = 2;
        g.beginPath();
        g.moveTo(10, mid);
        g.lineTo(w - 10, mid);
        g.stroke();
        return;
      }
      for (const [from, to, color] of [
        [0, playedBars, cache.played],
        [playedBars, count, cache.base],
      ] as const) {
        if (from >= to) continue;
        g.fillStyle = color;
        g.beginPath();
        for (let i = from; i < to; i++) {
          const bh = cache.heights[i] ?? 2;
          const x = i * (barW + gap) + 1;
          if (g.roundRect) g.roundRect(x, mid - bh / 2, barW, bh, 1.5);
          else g.rect(x, mid - bh / 2, barW, bh);
        }
        g.fill();
      }
    },
    [],
  );

  const wavePeaks =
    source === "orig" ? peaks : stemFiles[source]?.peaks?.length ? stemFiles[source]!.peaks : peaks;
  const wavePlayedVar =
    source === "acap"
      ? "--wave-result"
      : source === "inst"
        ? "--wave-inst"
        : source === "beat"
          ? "--wave-beat"
          : "--wave-played";

  useEffect(() => {
    drawBars(waveRef.current, wavePeaks, durationSec ? playTime / durationSec : 0, wavePlayedVar);
  }, [drawBars, wavePeaks, playTime, durationSec, wavePlayedVar, theme, songName]);

  useEffect(() => {
    const canvas = miniWaveRefs.current[choice] ?? null;
    const data = currentFile?.peaks?.length ? currentFile.peaks : peaks;
    const varName = choice === "acap" ? "--wave-result" : choice === "inst" ? "--wave-inst" : "--wave-beat";
    drawBars(canvas, data, durationSec ? miniTime / durationSec : 0, varName);
  }, [choice, currentFile, drawBars, durationSec, miniTime, peaks, theme]);

  useEffect(() => {
    const onResize = () => {
      drawBars(waveRef.current, wavePeaks, durationSec ? playTimeRef.current / durationSec : 0, wavePlayedVar);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [drawBars, durationSec, wavePeaks, wavePlayedVar]);

  /* ---- derived texts (same wording as the old site) ---- */
  const effectName = activeEffect ? EFFECT_NAMES[activeEffect] : null;
  const pureDry = dryBase && !activeEffect && !customTuning && !normalize;
  let tuningStatus: string;
  if (customTuning) {
    tuningStatus =
      "מצב נוכחי: כוונון ידני — הזזת את המחוונים בעצמך, והכוונון חל גם על ההאזנה וגם על ההורדה. לבחירת מצב מוכן לחץ ״יבש ונקי״ או אחד האפקטים, ולחזרה ליבש ונקי בלבד לחץ ״כיבוי אפקט״.";
  } else if (dryBase && activeEffect) {
    tuningStatus =
      `מצב נוכחי: יבש ונקי + ${effectName} — האפקט פעיל בעוצמה עדינה מעל הבסיס היבש, גם בהאזנה וגם בהורדה. לחיצה על ״יבש ונקי״ תשאיר את ״${effectName}״ בלבד בעוצמה מלאה; לחיצה נוספת על ״${effectName}״ או על ״כיבוי אפקט״ תחזיר ליבש ונקי בלבד.`;
  } else if (activeEffect) {
    tuningStatus =
      `מצב נוכחי: ${effectName} בלבד — בלי יבש ונקי, האפקט בעוצמה מלאה, גם בהאזנה וגם בהורדה. לחיצה על ״יבש ונקי״ תוסיף אותו כבסיס מתחת לאפקט, ולחיצה נוספת על ״${effectName}״ תכבה את האפקט.`;
  } else if (dryBase) {
    tuningStatus = normalize
      ? "מצב נוכחי: יבש ונקי + נרמול — בלי שום אפקט מעל ההפרדה, רק עוצמה סופית מנורמלת. מה ששומעים בנגן הוא בדיוק מה שיורד בקובץ."
      : "מצב נוכחי: יבש ונקי בלבד — בלי שום אפקט. מה ששומעים בנגן הוא בדיוק מה שיורד בקובץ. אפשר להוסיף אפקט אחד מעליו, או לכבות אותו ולבחור אפקט בלעדיו.";
  } else {
    tuningStatus =
      "מצב נוכחי: שום מצב לא נבחר — ״יבש ונקי״ כבוי וגם אין אפקט פעיל. בחר ״יבש ונקי״ או אחד האפקטים שלמטה; עד לבחירה הצליל בהאזנה ובהורדה נשאר יבש ונקי, בלי שום אפקט.";
  }
  if (normalize && !customTuning && activeEffect) tuningStatus += " בנוסף פעיל נרמול עוצמה.";
  const showEffectOff = !!activeEffect || customTuning || normalize || !dryBase;

  const bpmConfText = bpmConf >= 2 ? "ביטחון גבוה" : bpmConf === 1 ? "ביטחון בינוני" : "ביטחון נמוך — כדאי לבדוק";
  const bpmSourceText =
    bpmSource === "tag"
      ? "מהתגית בקובץ"
      : bpmSource === "filename"
        ? "משם הקובץ"
        : "זוהה מהשיר המקורי";
  const bpmNote = !effectiveBpm
    ? "מזהה BPM מקורי מהשיר…"
    : bpmManual.trim()
      ? `תוקן ידנית · יופיע בשם הקובץ: … - ${Math.round(effectiveBpm)} BPM`
      : `${bpmSourceText} · ${bpmConfText} · יופיע בשם הקובץ: … - ${Math.round(effectiveBpm)} BPM`;

  const label = CHOICES[choice].label;
  const partialSec = currentFile?.partial ? currentFile.seconds : 0;
  let liveNote: string;
  if (!hasSong) {
    liveNote = `אחרי העלאת שיר ה${label} תתכונן לבד — בלי חילוץ קודם ובלי שום כפתור נוסף. ההפרדה רצה על שרת מהיר, אז הטלפון והמחשב רק מעלים ומורידים ואין קריסות. המקור מתנגן בכל רגע, גם באמצע ההפרדה. כפתור ״${label}״ כאן לחיץ מהרגע הראשון: לחיצה עליו מנגנת את החלק שכבר הופרד, בלי לחכות לסוף, ובסיום ההורדה מוכנה למטה. עד 8 דקות לשיר.`;
  } else if (cancelled) {
    liveNote =
      "ההכנה האוטומטית נעצרה, יניב. השיר נשאר כאן להאזנה למקור — לחץ על האופציה שבחרת למעלה או על כפתור ההכנה מחדש כדי להתחיל את ההפרדה שוב.";
  } else if (busy && choice === "beat") {
    liveNote = "מכין את הביט בהפרדת AI בשרת… הביט ייפתח להאזנה בסיום ההפרדה. בינתיים אפשר לשמוע את המקור.";
  } else if (waitingFrontier && busy) {
    liveNote = `ה${label} מוכנה עד ${fmtTime(partialSec)} — מחכה לחלק הבא, וההאזנה תמשיך אוטומטית. אפשר גם לחזור למקור בכל רגע.`;
  } else if (busy && partialSec > 1) {
    liveNote = `ה${label} מוכנה עד ${fmtTime(partialSec)} — אפשר כבר לשמוע אותה בלחיצה על ״${label}״, וההפרדה ממשיכה בשרת. אפשר גם לחזור למקור בכל רגע.`;
  } else if (busy) {
    liveNote = `מכין את ה${label} בהפרדת AI בשרת… לחץ ״${label}״ כבר עכשיו — היא תתחיל להתנגן אוטומטית ברגע שהחלק הראשון מוכן, בלי לחכות לסוף. בינתיים אפשר לשמוע את המקור.`;
  } else if (source !== "orig" && currentFile && !currentFile.partial) {
    liveNote = `אתה שומע עכשיו את ה${label} מהפרדת ה־AI — בדיוק מה שיירד בקובץ ה־MP3 320kbps. שינוי כוונון מתעדכן מיד, בלי להריץ את המודל מחדש.`;
  } else if (phase === "done" && currentFile && !currentFile.partial) {
    liveNote = `ה${label}${choice === "acap" ? " מוכנה" : " מוכן"}, יניב: לחץ ״${label}״ כדי לשמוע רק אותה, באותה נקודה בשיר. להורדת MP3 320kbps לחץ על כפתור ההורדה למטה.`;
  } else if (stale) {
    liveNote = `הכוונון השתנה — ה${label} מתעדכנת מיד על הפרדת ה־AI הקיימת.`;
  } else {
    liveNote = `ה${label} תתכונן לבד מיד אחרי ההעלאה — המקור מתנגן בכל רגע, גם באמצע ההפרדה.`;
  }

  const autoStage =
    phase === "uploading"
      ? `מעלה לשרת… ${uploadPct}%`
      : phase === "preparing"
        ? "השרת מפענח את השיר ומודד BPM…"
        : phase === "decoding-local"
          ? "מפענח את הפורמט הזה במכשיר ושולח לשרת…"
          : phase === "processing"
            ? `השרת מפריד… ${doneChunks}/${chunkCount} חלקים · עברו ${fmtTime(elapsed)}${etaSec ? ` · נשארו בערך ${fmtTime(etaSec)}` : ""}`
            : finalizing
              ? "מקודד ל־MP3 320kbps…"
              : "מתחיל…";
  const autoStatus =
    phase === "processing" && partialSec > 1
      ? `כבר אפשר לשמוע את ה${label} עד ${fmtTime(partialSec)} בנגן ההשוואה — ההפרדה ממשיכה בשרת.`
      : phase === "done"
        ? `ההפרדה הסתיימה בשרת תוך ${fmtTime(elapsed)}.`
        : "";
  const showAuto = hasSong && (busy || finalizing);

  const choiceButton = (which: Choice, compact: boolean) => (
    <button
      key={which}
      type="button"
      className={`choice-btn${choice === which ? " selected" : ""}`}
      data-choice={which}
      role="radio"
      aria-checked={choice === which}
      onClick={() => void pickChoice(which)}
    >
      <span className="c-check">{ICONS.check}נבחר</span>
      {ICONS[which]}
      <span className="c-title">{CHOICES[which].label}</span>
      {!compact && (
        <span className="c-desc">
          {which === "acap"
            ? "רק הקול, נקי — בלי מנגינה ובלי ביט"
            : which === "inst"
              ? "המנגינה והביט — בלי הקול"
              : "רק תופים, קיק ובאס — בלי מנגינה ובלי קול"}
        </span>
      )}
    </button>
  );

  const outputCard = (which: Choice) => {
    const file = stemFiles[which];
    const ready = !!file && !file.partial;
    const isSelected = choice === which;
    return (
      <div key={which} className={`output ${which}${isSelected ? " selected" : ""}`}>
        <div className="output-head">
          <h3>
            {ICONS[which]}
            {which === "acap" ? "אקפלה נקייה" : CHOICES[which].label}
          </h3>
          <span className="opt-badge">האופציה שנבחרה</span>
        </div>
        <p className="odesc">
          {which === "acap"
            ? "רק קול הזמר, נקי — הופרד במודל AI (MDX-Net) ועבר ניקוי נוסף של שאריות מנגינה וביט מהרקע, בלי לדלל את הקול. יבש לגמרי כברירת מחדל: בלי שום אפקט נוסף מעל ההפרדה."
            : which === "inst"
              ? "המנגינה והביט בלי הקול — השיר המקורי פחות קול הזמר שה־AI הפריד, עם הבאס ותמונת הסטריאו מלאים, ובלי שום כוונון נוסף כברירת מחדל."
              : "רק הביט — נבנה מהאינסטרומנטל שה־AI הפריד: תופים, קיק ובאס קדימה, המנגינה מודחקת חזק וקול אין בכלל, ובלי שום כוונון נוסף כברירת מחדל. נפרד מהאינסטרומנטל."}
        </p>
        <div className="miniplayer">
          <button
            className="mini-play"
            type="button"
            disabled={!ready}
            aria-label={`נגן או השהה את ה${CHOICES[which].label}`}
            onClick={toggleMini}
          >
            {isSelected && miniPlaying ? ICONS.pause : ICONS.play}
          </button>
          <div
            className="mini-wave"
            tabIndex={0}
            role="slider"
            aria-label={`מיקום ב${CHOICES[which].label}`}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={durationSec ? Math.round(((isSelected ? miniTime : 0) / durationSec) * 100) : 0}
            onClick={(e) => {
              if (!isSelected || !ready) return;
              const rect = e.currentTarget.getBoundingClientRect();
              seekMini(((e.clientX - rect.left) / rect.width) * (durationSec || 0));
            }}
            onKeyDown={(e) => {
              if (!isSelected) return;
              if (e.key === "ArrowRight") { e.preventDefault(); seekMini(miniTime + 5); }
              else if (e.key === "ArrowLeft") { e.preventDefault(); seekMini(miniTime - 5); }
            }}
          >
            <canvas ref={(el) => { miniWaveRefs.current[which] = el; }} />
            <div
              className="mini-head"
              style={{ left: `${durationSec ? ((isSelected ? miniTime : 0) / durationSec) * 100 : 0}%` }}
            />
          </div>
          <div className="mini-time">
            <span>{fmtTime(isSelected ? miniTime : 0)}</span> / <span>{fmtTime(durationSec)}</span>
          </div>
        </div>
        <div className="stats">
          <div className="stat">
            <b>{ready && file ? fmtDb(20 * Math.log10(file.peak + 1e-9)) : "—"}</b>
            <span>שיא עוצמה</span>
          </div>
          <div className="stat">
            <b>{ready && file ? fmtDb(20 * Math.log10(file.rms + 1e-9)) : "—"}</b>
            <span>עוצמה ממוצעת</span>
          </div>
          <div className="stat">
            <b>{ready && file ? fmtSize(file.sizeBytes) : "—"}</b>
            <span>גודל קובץ</span>
          </div>
        </div>
        <a
          className={`btn ${which === "acap" ? "teal" : which === "inst" ? "violet" : "beat"} big${ready ? "" : " disabled"}`}
          href="#"
          download={ready ? mp3FileName(which) : undefined}
          aria-disabled={!ready}
          onClick={(e) => {
            e.preventDefault();
            if (ready) void download(which);
          }}
        >
          {ICONS.download}
          <span>{shareSave ? CHOICES[which].shareReady : CHOICES[which].ready}</span>
        </a>
      </div>
    );
  };

  const sliderRow = (
    key: keyof Tuning,
    labelText: string,
    desc: string,
    min: number,
    max: number,
    step: number,
    valText: string,
  ) => (
    <div className="ctl" key={key}>
      <div className="head">
        <label htmlFor={key}>{labelText}</label>
        <span className="val">{valText}</span>
      </div>
      <div className="desc">{desc}</div>
      <input
        type="range"
        id={key}
        min={min}
        max={max}
        step={step}
        value={tuning[key]}
        aria-label={labelText}
        onChange={(e) => onSlider(key, Number(e.target.value))}
      />
    </div>
  );

  const stemBtnDisabled =
    !hasSong ||
    (choice === "beat" && !currentFile) ||
    (!currentFile && !busy && phase !== "done");
  const playheadPct = durationSec ? (playTime / durationSec) * 100 : 0;

  return (
    <div>
      <SafeAreaTopScrim backgroundColor="var(--bg)" />
      <div className="wrap">
        <header className="hero">
          <div className="logo" aria-label="DJ YANIV ESHATE — VOCAL REMOVER">
            <div className="mark" aria-hidden="true">
              <span className="eq"><span></span><span></span><span></span><span></span><span></span></span>
            </div>
            <div>
              <div className="name"><span className="dj">DJ</span> YANIV ESHATE</div>
              <div className="sub">VOCAL REMOVER</div>
            </div>
          </div>
          <p className="greet">אהלן <span className="hl">יניב</span> — זה האולפן הפרטי שלך.</p>
          <h1>בחר אקפלה, אינסטרומנטל או ביט —<br /><span className="hl">אופציה אחת בכל פעם</span></h1>
          <p>
            קודם בוחר מה אתה רוצה — <b>אקפלה</b> (רק הקול, נקי), <b>אינסטרומנטל</b> (המנגינה והביט בלי הקול) או <b>ביט</b> (רק תופים, קיק ובאס) — ואז מעלה שיר. מודל <b>AI אמיתי (MDX-Net)</b> מפריד את הקול מהשיר על שרת מהיר — אקפלה רק קול נקי, בלי ביט ובלי מנגינה. ההפרדה מתחילה <b>לבד מיד אחרי ההעלאה</b>, גם באייפון, גם באנדרואיד וגם במחשב — בלי לחלץ קודם ובלי שום כפתור נוסף: תראה התקדמות וזמן משוער, וכפתור ״אקפלה״ בנגן לחיץ מהרגע הראשון ומנגן את החלק שכבר הופרד וממשיכה להתארך תוך כדי. הטלפון והמחשב רק מעלים ומורידים, אז אין קריסות. <b>המקור תמיד ניתן להאזנה</b> — לחיצה על ״המקור״ מנגנת את השיר הרגיל מיד, גם באמצע ההפרדה. עד 8 דקות לשיר, והמסך נשאר דולק לבד בזמן ההפרדה. ביושר: בשרת הזה הפרדה מלאה של שיר של שתי דקות וחצי לוקחת בערך שלוש דקות, אבל האקפלה מתחילה להתנגן תוך פחות מדקה. רק האופציה שבחרת תוצג, עם נגן והורדת <span dir="ltr">MP3 320kbps</span> משלה.
          </p>
          <div className="steps">
            <div className="step"><b>1</b> בוחר אופציה <small>אחת בכל פעם</small></div>
            <div className="step"><b>2</b> מעלה שיר <small>סטריאו</small></div>
            <div className="step"><b>3</b> שומע ומוריד <small>מתכונן לבד · <span dir="ltr">MP3 320kbps</span></small></div>
          </div>
          <div className="theme-row" role="group" aria-label="בחירת עיצוב לאתר">
            <span className="theme-label">עיצוב האתר:</span>
            {(
              [
                ["gold", "זהב"],
                ["teal", "טורקיז"],
                ["violet", "סגול"],
                ["magenta", "מגנטה"],
              ] as const
            ).map(([name, text]) => (
              <button
                key={name}
                type="button"
                className="theme-btn"
                data-theme={name}
                aria-pressed={theme === name}
                onClick={() => setTheme(name)}
              >
                <span className="dot" aria-hidden="true"></span>
                {text}
              </button>
            ))}
          </div>
        </header>

        <div className="grid">
          <div className="col">
            <section className="card" aria-labelledby="choice-h">
              <h2 id="choice-h">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 11 3 3 8-8" /><path d="M20 12v6a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h9" /></svg>
                מה אתה רוצה להפיק? בחר אופציה אחת
              </h2>
              <p className="sub">
                בחר כאן, עוד לפני ההעלאה. מודל ה־AI מפריד את השיר בשרת מיד אחרי ההעלאה, ותוכל לשמוע רק את האופציה שבחרת בנגן ההשוואה — גם את החלק שכבר הופרד. גם באייפון וגם באנדרואיד, כמו במחשב, האופציה שבחרת מתכוננת לבד מיד אחרי ההעלאה — בלי חילוץ קודם ובלי שום כפתור נוסף: ההפרדה רצה על שרת מהיר, וכפתור האופציה בנגן לחיץ מיד ומנגן את החלק שכבר הופרד — וגם המקור מתנגן בכל רגע בלחיצה על ״המקור״. רק היא תוצג למטה עם הנגן והורדת ה־<span dir="ltr">MP3 320kbps</span> שלה. אפשר להחליף בחירה בכל רגע, גם אחרי העיבוד.
              </p>
              <div className="choice-grid" role="radiogroup" aria-label="בחירת פלט: אקפלה, אינסטרומנטל או ביט">
                {choiceButton("acap", false)}
                {choiceButton("inst", false)}
                {choiceButton("beat", false)}
              </div>
              <p className="choice-hint">{CHOICES[choice].hint}</p>
            </section>

            <section className="card" aria-labelledby="up-h">
              <h2 id="up-h">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 16V4m0 0 4 4m-4-4L8 8" /><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></svg>
                העלאת שיר
              </h2>
              <p className="sub">
                אפשר להעלות מכל מקום: מאפליקציית ״קבצים״ באייפון, מ־iCloud, מהורדות, <b>מקובץ שנמצא על המחשב שלך</b> (כפתור ״העלאה מהמחשב״ או גרירה עם העכבר), בהדבקה, או מקישור ישיר. לתוצאה טובה כדאי קובץ סטריאו מקורי באיכות גבוהה. אחרי ההעלאה יוצג בגדול ה־<b>BPM המקורי</b> של השיר עם רמת ביטחון — מהקובץ עצמו אם יש בו תגית BPM, אחרת מזיהוי מהשיר בכמה קטעים — והוא יתווסף אוטומטית לשם הקובץ שתוריד, למשל <span dir="ltr">Song - Acapella - 95 BPM (320kbps).mp3</span>. אם הזיהוי לא מדויק, אפשר לתקן אותו ידנית ליד פרטי השיר.
              </p>
              <div
                className={`drop${dragOver ? " over" : ""}${busy ? " busy" : ""}`}
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file) void startWithFile(file);
                }}
              >
                <div className="icon">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 18V6l10-2v11" /><circle cx="6.5" cy="18" r="2.5" /><circle cx="16.5" cy="15" r="2.5" /></svg>
                </div>
                <strong>שחרר את השיר כאן</strong>
                <p>או בחר אחת משלוש אפשרויות ההעלאה — מהאייפון או מהמחשב:</p>
                {/* Three unfiltered native label+input pickers, deliberately
                    with NO accept attribute: on Yaniv's iPhone an audio
                    filter made iOS grey out his iCloud audio files. */}
                <div className="pickrow">
                  <label className="btn primary pick-option pick-label">
                    <span className="opt-num">אפשרות 1</span>
                    <span className="opt-title">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 16V4m0 0 4 4m-4-4L8 8" /><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></svg>
                      בחירת שיר מהקבצים
                    </span>
                    <span className="opt-sub">מהקבצים או מ־iCloud Drive, בלי שום סינון — שום שיר לא מופיע באפור</span>
                    <input
                      type="file"
                      className="file-input-hidden"
                      aria-label="אפשרות 1: בחירת קובץ שיר מהקבצים או מ-iCloud Drive"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (file) void startWithFile(file);
                      }}
                    />
                  </label>
                  <label className="btn dark pick-option pick-label">
                    <span className="opt-num">אפשרות 2</span>
                    <span className="opt-title">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 18V6l10-2v11" /><circle cx="6.5" cy="18" r="2.5" /><circle cx="16.5" cy="15" r="2.5" /></svg>
                      העלאת כל קובץ שמע
                    </span>
                    <span className="opt-sub">כל פורמט שמע שיש לך, מכל מקור: <span className="ltr">MP3 · WAV · M4A · AAC · OGG · FLAC</span></span>
                    <input
                      type="file"
                      className="file-input-hidden"
                      aria-label="אפשרות 2: העלאת כל קובץ שמע, בכל פורמט ומכל מקור"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (file) void startWithFile(file);
                      }}
                    />
                  </label>
                  <label className="btn pick-option pick-label">
                    <span className="opt-num">אפשרות 3 · מחשב</span>
                    <span className="opt-title">
                      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M8 20h8M12 16v4" /></svg>
                      העלאה מהמחשב
                    </span>
                    <span className="opt-sub">בחירת קובץ שיר שנמצא על המחשב שלך — או פשוט גרור אותו לכאן עם העכבר</span>
                    <input
                      type="file"
                      className="file-input-hidden"
                      aria-label="אפשרות 3: העלאת קובץ שיר מהמחשב"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (file) void startWithFile(file);
                      }}
                    />
                  </label>
                </div>
                <div className="formats">בשלוש האפשרויות כל הקבצים ניתנים לבחירה — שום שיר לא מופיע באפור. אם בחרת בטעות קובץ שאינו שמע, האתר יגיד לך מיד מה הבעיה. קבצי WAV נקראים ישירות באתר — כולל 24־ביט, float וקבצים מתוכנות עריכה — גם אם הדפדפן באייפון מסרב לפתוח אותם בעצמו.</div>
                <div className="linkrow">
                  <input
                    {...FIELDS.prepareFromLink.url}
                    type="url"
                    dir="ltr"
                    inputMode="url"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    placeholder="הדבק כאן קישור ישיר לקובץ שמע — או הדבק קובץ שהעתקת"
                    aria-label="קישור ישיר לקובץ שמע, או הדבקת קובץ"
                    value={link}
                    onChange={(e) => setLink(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void startWithLink();
                    }}
                  />
                  <button className="btn" type="button" onClick={() => void startWithLink()}>
                    טעינה מהקישור
                  </button>
                </div>
                <div className="formats">אפשר גם להעתיק קובץ שיר באפליקציית ״קבצים״ (לחיצה ארוכה ← העתק), לחזור לכאן ולהדביק אותו בתיבה למעלה (לחיצה ארוכה ← הדבק).</div>
                <div className="privacy">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>
                  השיר עולה לשרת רק כדי להפריד אותו — הטלפון והמחשב רק מעלים ומורידים, בלי קריסות. חלקי השיר בשרת נמחקים אוטומטית אחרי יום.
                </div>
              </div>

              <div className={`fileinfo${hasSong ? " show" : ""}`}>
                <div className="name">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 18V6l10-2v11" /><circle cx="6.5" cy="18" r="2.5" /><circle cx="16.5" cy="15" r="2.5" /></svg>
                  <span>{songName}</span>
                </div>
                <div className="meta">
                  {durationSec > 0 && <span>אורך: <b>{fmtTime(durationSec)}</b></span>}
                  {metaChannels > 0 && (
                    <span>ערוצים: <b>{metaChannels === 1 ? "מונו" : metaChannels === 2 ? "סטריאו" : metaChannels}</b></span>
                  )}
                  {metaRate > 0 && <span>דגימה: <b>{(metaRate / 1000).toFixed(1)} kHz</b></span>}
                  {fileExt && <span>פורמט: <b dir="ltr">{fileExt.toUpperCase()}</b></span>}
                  {fileSize > 0 && <span>גודל: <b>{fmtSize(fileSize)}</b></span>}
                </div>
                <div className="bpm-row">
                  <span className="bpm-label">BPM מקורי:</span>
                  <span className="bpm-value" dir="ltr">
                    <input
                      type="number"
                      min={35}
                      max={240}
                      step={1}
                      inputMode="numeric"
                      aria-label="BPM מקורי של השיר — אפשר לתקן ידנית"
                      value={bpmManual !== "" ? bpmManual : bpm || ""}
                      onChange={(e) => setBpmManual(e.target.value)}
                    />{" "}
                    BPM
                  </span>
                  <span className="bpm-note">{bpmNote}</span>
                </div>
              </div>

              <div className={`auto-prepare${choice === "inst" ? " inst" : choice === "beat" ? " beat" : ""}${showAuto ? " show" : ""}`}>
                <div className="auto-head">
                  <strong>
                    {finalizing && phase === "done"
                      ? `מקודד את ה${label} ל־MP3 320kbps…`
                      : `מכין את ה${label} אוטומטית…`}
                  </strong>
                  <span>MP3 320kbps</span>
                </div>
                <div className={`progress auto-progress${showAuto ? " show" : ""}`}>
                  <div
                    className="bar"
                    role="progressbar"
                    aria-label="התקדמות ההכנה האוטומטית"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={progressPct}
                  >
                    <div className="fill" style={{ width: `${progressPct}%` }} />
                  </div>
                  <div className="prow">
                    <span>{autoStage}</span>
                    <b>{progressPct}%</b>
                    {busy && (
                      <button className="cancelbtn" type="button" onClick={cancelPreparation}>
                        ביטול
                      </button>
                    )}
                  </div>
                </div>
                <div className="auto-status" aria-live="polite">{autoStatus}</div>
              </div>
              <div className={`notice${notice ? " show" : ""}`} role="alert">{notice}</div>
            </section>

            <section className="card" aria-labelledby="pl-h">
              <h2 id="pl-h">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10v4" /></svg>
                האזנה והשוואה
              </h2>
              <p className="sub">
                כאן שומעים את השיר ומשווים בין המקור לאופציה שבחרת, באותה נקודה בשיר. ההפרדה מתחילה מיד אחרי ההעלאה ואפשר לשמוע את החלק שכבר הופרד, <b>בלי לחכות לסוף</b>. גם באייפון וגם באנדרואיד ההפרדה מתחילה לבד מיד אחרי ההעלאה, עם התקדמות וזמן משוער — וכפתור האופציה שבחרת (״אקפלה״ למשל) לחיץ כאן מהרגע הראשון: לחיצה עליו מנגנת מיד את החלק שכבר הופרד, והוא ממשיך להתארך תוך כדי האזנה. באקפלה תשמע רק את קול הזמר, נקי — בלי ביט ובלי מנגינה, והשמירה היא <span dir="ltr">MP3 320kbps</span>. <b>המקור מתנגן תמיד</b>: לחיצה על ״המקור״ מנגנת את השיר הרגיל מיד, גם באמצע ההפרדה, בלי לעצור אותה.
              </p>
              <div
                className={`wavewrap${hasSong ? " has-audio" : ""}`}
                tabIndex={0}
                role="slider"
                aria-label="מיקום בשיר"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(playheadPct)}
                onClick={(e) => {
                  if (!hasSong) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  seekTo(((e.clientX - rect.left) / rect.width) * (durationSec || 0));
                }}
                onKeyDown={(e) => {
                  if (!hasSong) return;
                  if (e.key === "ArrowRight") { e.preventDefault(); seekTo(playTime + 5); }
                  else if (e.key === "ArrowLeft") { e.preventDefault(); seekTo(playTime - 5); }
                  else if (e.key === " ") { e.preventDefault(); togglePlay(); }
                }}
              >
                <canvas ref={waveRef} />
                <div className="playhead" style={{ left: `${playheadPct}%` }} />
                <div className="wave-empty">העלה שיר כדי לראות את גל הקול ולהאזין</div>
              </div>
              <div className="player-row">
                <button className="playbtn" type="button" disabled={!hasSong} aria-label="נגן או השהה" onClick={togglePlay}>
                  {playing ? ICONS.pause : ICONS.play}
                </button>
                <div className="time"><span>{fmtTime(playTime)}</span> / <span>{fmtTime(durationSec)}</span></div>
                <div className="ab" role="group" aria-label="בחירת מקור האזנה">
                  <button
                    type="button"
                    className={source === "orig" ? "active" : ""}
                    disabled={!hasSong}
                    onClick={() => switchSource("orig", true)}
                  >
                    המקור
                  </button>
                  <button
                    type="button"
                    className={`result${source === "acap" ? " active" : ""}`}
                    style={{ display: choice === "acap" ? "" : "none" }}
                    disabled={stemBtnDisabled}
                    onClick={() => switchSource("acap", true)}
                  >
                    אקפלה
                  </button>
                  <button
                    type="button"
                    className={`inst${source === "inst" ? " active" : ""}`}
                    style={{ display: choice === "inst" ? "" : "none" }}
                    disabled={stemBtnDisabled}
                    onClick={() => switchSource("inst", true)}
                  >
                    אינסטרומנטל
                  </button>
                  <button
                    type="button"
                    className={`beat${source === "beat" ? " active" : ""}`}
                    style={{ display: choice === "beat" ? "" : "none" }}
                    disabled={stemBtnDisabled}
                    onClick={() => switchSource("beat", true)}
                  >
                    ביט
                  </button>
                </div>
              </div>
              <div className="seek-hint">לחיצה על גל הקול קופצת לנקודה בשיר. במקלדת: חצים ימינה/שמאלה לדילוג של 5 שניות.</div>
              <div className="live-note" aria-live="polite">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M11 5 6 9H3v6h3l5 4z" /><path d="M15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9.4 9.4 0 0 1 0 13" /></svg>
                <div>{liveNote}</div>
              </div>
            </section>

            <section className={`card result${hasResult ? " show" : ""}`} aria-labelledby="res-h">
              <h2 id="res-h">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="m8.5 12.5 2.5 2.5 4.5-5.5" /></svg>
                <span>{hasResult ? CHOICES[choice].title : "האופציה שבחרת מוכנה"}</span>
              </h2>
              <p className="sub">
                רק האופציה שבחרת מוצגת כאן, עם הנגן והורדת ה־<span dir="ltr">MP3 320kbps</span> שלה. כדי לראות אופציה אחרת, פשוט בחר אותה — לא צריך לעבד מחדש.
              </p>
              <div className="choice-grid compact" role="radiogroup" aria-label="החלפת אופציה: אקפלה, אינסטרומנטל או ביט">
                {choiceButton("acap", true)}
                {choiceButton("inst", true)}
                {choiceButton("beat", true)}
              </div>
              <div className="unavailable" />
              <div className="outputs">
                {outputCard("acap")}
                {outputCard("inst")}
                {outputCard("beat")}
              </div>
              <div className="seek-hint" style={{ display: shareSave ? "block" : "none" }}>
                באייפון: לחיצה על כפתור השמירה פותחת את מסך השיתוף — בחר שם <b>״שמירה בקבצים״</b> והקובץ יישמר באפליקציית קבצים.
              </div>
              <div className={`stale${stale && hasResult ? " show" : ""}`}>
                שינית את ההגדרות — הניקוי הנוסף מתעדכן מיד על ההפרדה הקיימת (בלי להריץ את ה־AI מחדש), והשמירה תתעדכן כשתהיה מוכנה.
              </div>
            </section>
          </div>

          <aside>
            <section className="card" aria-labelledby="ctl-h">
              <h2 id="ctl-h">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M5 7h9M18 7h1M5 12h3M12 12h7M5 17h11M20 17h-1" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="17" r="2" /></svg>
                כוונון אופציונלי אחרי ה־AI
              </h2>
              <p className="sub">
                שלושה מצבים, לבחירתך: <b>(1) יבש ונקי בלבד</b> — בדיוק כמו שה־AI הפריד, בלי שער, בלי EQ ובלי נרמול (ברירת המחדל); <b>(2) יבש ונקי + אפקט אחד מעליו</b> בעוצמה עדינה; או <b>(3) אפקט אחד בלבד, בלי היבש ונקי</b>, בעוצמה מלאה. כל כפתור הוא מתג: לחיצה מפעילה, <b>לחיצה נוספת מכבה</b> — ויש גם כפתור ״כיבוי אפקט״ ברור. שום אפקט לא פעיל כברירת מחדל, וכל שינוי חל גם על ההאזנה וגם על ההורדה.
              </p>

              <div className="presets">
                <button
                  type="button"
                  data-preset="dry"
                  className={`dry-preset${dryBase && !customTuning ? " active" : ""}`}
                  aria-pressed={dryBase && !customTuning}
                  onClick={() => clickPreset("dry")}
                >
                  יבש ונקי
                  <small>הבסיס היבש, בדיוק כמו שהופרד. אפשר לבד, עם אפקט מעליו, או לכבות אותו ולבחור אפקט בלעדיו.</small>
                  <span className="preset-state">
                    {customTuning
                      ? "לחץ לחזרה לבסיס היבש"
                      : !dryBase
                        ? "כבוי — לחץ להפעלה"
                        : activeEffect
                          ? "פעיל כבסיס — לחץ לכיבוי"
                          : "פעיל — יבש ונקי בלבד"}
                  </span>
                </button>
                {(Object.keys(EFFECT_NAMES) as EffectKey[]).map((key) => {
                  const on = !customTuning && activeEffect === key;
                  return (
                    <button
                      key={key}
                      type="button"
                      data-preset={key}
                      className={on ? "active" : ""}
                      aria-pressed={on}
                      onClick={() => clickPreset(key)}
                    >
                      {EFFECT_NAMES[key]}
                      <small>{EFFECT_DESCS[key]}</small>
                      <span className="preset-state">
                        {on
                          ? dryBase
                            ? "פעיל מעל היבש ונקי — לחץ לכיבוי"
                            : "פעיל בלבד, בלי יבש ונקי — לחץ לכיבוי"
                          : "כבוי — לחץ להפעלה"}
                      </span>
                    </button>
                  );
                })}
              </div>
              <button
                type="button"
                className={`effect-off${showEffectOff ? " show" : ""}`}
                onClick={clickEffectOff}
              >
                {activeEffect
                  ? `כיבוי אפקט ״${effectName}״ — חזרה ליבש ונקי בלבד`
                  : "כיבוי אפקט — חזרה ליבש ונקי בלבד"}
              </button>
              <p className={`tuning-status${pureDry ? "" : " active"}`} aria-live="polite">
                {tuningStatus}
              </p>

              {sliderRow(
                "strength",
                "ניקוי שאריות",
                "כבוי כברירת מחדל. אם תפעיל: כמה חזק להשתיק שאריות חלשות שנשארו אחרי ה־AI. גבוה = נקי יותר בין משפטים, אבל עלול לקצר הדהוד של הקול.",
                0, 100, 1,
                tuning.strength ? `${tuning.strength}%` : "כבוי",
              )}
              {sliderRow(
                "clean",
                "שער בין משפטים",
                "כבוי כברירת מחדל. אם תפעיל: משתיק את הרקע כשהזמר לא שר — זה יכול להישמע כמו אפקט על הקול. אם הקול נקטע בסופי משפטים, הורד את הערך.",
                0, 100, 1,
                tuning.clean ? `${tuning.clean}%` : "כבוי",
              )}
              {sliderRow(
                "basscut",
                "חיתוך תדרים נמוכים",
                "כבוי כברירת מחדל. אם תפעיל: מסיר רעידות ובאס מתחת לקול באקפלה. לקול גברי עמוק כדאי ערך נמוך יותר.",
                0, 160, 5,
                tuning.basscut ? `${tuning.basscut} Hz` : "כבוי",
              )}
              {sliderRow(
                "presence",
                "נוכחות קולית",
                "כבוי כברירת מחדל. אם תפעיל: הדגשת EQ של תחום הבהירות של הקול (סביב 3–5 קילו־הרץ).",
                0, 100, 1,
                tuning.presence ? `${tuning.presence}%` : "כבוי",
              )}
              {sliderRow(
                "width",
                "רוחב סטריאו",
                "כמה מהמרחב הסטריאופוני של הקול להשאיר באקפלה. מלא = כמו שה־AI הפריד.",
                0, 60, 1,
                `${Math.round((tuning.width / 60) * 100)}%`,
              )}

              <div className="row2">
                <div className="field">
                  <label>איכות הורדה</label>
                  <div className="quality-badge" dir="ltr">MP3 · 320 kbps</div>
                </div>
                <div className="field">
                  <label>עוצמה סופית (אופציונלי)</label>
                  <label className="check">
                    <input
                      type="checkbox"
                      checked={normalize}
                      aria-label="נרמול עוצמה למינוס 1 דציבל"
                      onChange={(e) => onNormalize(e.target.checked)}
                    />{" "}
                    נרמול ל־<span dir="ltr">-1 dB</span>
                  </label>
                </div>
              </div>

              <button
                className="btn primary big"
                type="button"
                disabled={!hasSong || busy || finalizing}
                onClick={() => void clickProcess()}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m15 4 5 5L8 21H3v-5z" /><path d="m13 6 5 5" /></svg>
                <span>{CHOICES[choice].process}</span>
              </button>

              <div className={`progress${finalizing ? " show" : ""}`}>
                <div
                  className="bar"
                  role="progressbar"
                  aria-label="התקדמות עיבוד"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={progressPct}
                >
                  <div className="fill" style={{ width: `${progressPct}%` }} />
                </div>
                <div className="prow">
                  <span>{autoStage}</span>
                  <b>{progressPct}%</b>
                  {busy && (
                    <button className="cancelbtn" type="button" onClick={cancelPreparation}>
                      ביטול
                    </button>
                  )}
                </div>
              </div>
              <div className="status" aria-live="polite">{statusMsg}</div>
            </section>
          </aside>
        </div>

        <div className="tips">
          <div className="tip">
            <h3>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16.5v.5" /></svg>
              מתחילים מהמקור הכי טוב
            </h3>
            <p>קובץ מקורי באיכות גבוהה (WAV או MP3 320kbps) ייתן אקפלה נקייה בהרבה מהקלטה דחוסה. ה־AI עובד גם על מונו, אבל סטריאו תמיד עדיף.</p>
          </div>
          <div className="tip">
            <h3>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
              למה זה לוקח זמן
            </h3>
            <p>ההפרדה רצה על שרת עם מודל AI — האייפון, האנדרואיד והמחשב רק מעלים ומורידים, אז אין קריסות ואין מצב בטוח. ביושר: בשרת הזה הפרדה מלאה של שיר של שתי דקות וחצי לוקחת בערך שלוש דקות, אבל אפשר לשמוע את החלק שכבר הופרד תוך כדי, בלחיצה על ״אקפלה״ — היא מתחילה להתנגן תוך פחות מדקה. המקור מתנגן כל הזמן, ההתקדמות מראה כמה חלקים הופרדו וכמה זמן נשאר בערך, ובסיום ההורדה מוכנה למטה. המסך נשאר דולק לבד בזמן ההפרדה; לא כדאי לסגור את הדף באמצע.</p>
          </div>
          <div className="tip">
            <h3>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M5 7h9M18 7h1M5 12h3M12 12h7M5 17h11M20 17h-1" /><circle cx="16" cy="7" r="2" /><circle cx="10" cy="12" r="2" /><circle cx="18" cy="17" r="2" /></svg>
              מכווננים לפי האוזן
            </h3>
            <p>ברירת המחדל היא יבש ונקי בלבד: בלי שום אפקט מעל הפרדת ה־AI. אפשר להוסיף עליו אפקט אחד בעוצמה עדינה, או לכבות את היבש ונקי ולבחור אפקט לבדו בעוצמה מלאה — כל כפתור נדלק ונכבה בלחיצה, ויש כפתור ״כיבוי אפקט״ לחזרה ליבש ונקי בלבד. כל שינוי חל גם על ההאזנה וגם על ההורדה.</p>
          </div>
        </div>

        <div className="honest">
          <b>בכנות על האיכות:</b> ההפרדה נעשית במודל AI אמיתי ממשפחת MDX-Net של פרויקט Ultimate Vocal Remover — <span dir="ltr">Kim Vocal 2</span> בגרסה קלה (כ־33MB), על שרת מהיר, לאייפון, לאנדרואיד ולמחשב. הטלפון והמחשב רק מעלים ומורידים, אז אין קריסות ואין מצב בטוח — אותו מודל ואותה איכות בכל מכשיר, עם התקדמות וזמן משוער אמיתי, עד 8 דקות לשיר. ביושר על הזמן: הפרדה מלאה של שיר של שתי דקות וחצי לוקחת בשרת בערך שלוש דקות, אבל האקפלה מתחילה להתנגן תוך פחות מדקה והמקור מתנגן כל הזמן. הפלט עצמו באיכות גבוהה: סטריאו 44.1kHz (קצב הדגימה של המודל), קול יבש ונקי בלי שום אפקט, והורדה ב־MP3 320kbps. זה לא טריק של ״מרכז המיקס״: המודל למד לזהות קול אנושי, ולכן באקפלה נשאר רק קול הזמר, בלי הביט ובלי המנגינה — גם כשהם במרכז. האינסטרומנטל הוא השיר המקורי פחות הקול שהופרד, והביט נבנה מהאינסטרומנטל עם הדגשת תופים, קיק ובאס והדחקת המנגינה. מה ששומעים בנגן הוא בדיוק מה שיורד בקובץ ה־<span dir="ltr">MP3 320kbps</span>. אחרי ההפרדה האקפלה עוברת ניקוי נוסף שמדכא שאריות מנגינה וביט בדיוק במקומות שבהם הכלים חזקים מהקול, ומשאיר את הקול עצמו מלא. ברירת המחדל יבשה ונקייה לגמרי — בלי שער, בלי EQ, בלי חיתוך באס ובלי נרמול מעל ההפרדה — כדי לא לפגוע באיכות הקול; הכוונון בצד אופציונלי בלבד וכבוי עד שתפעיל אותו בעצמך, וכפתור ״יבש ונקי״ מחזיר אליו בלחיצה אחת. כמו כל הפרדת AI, במיקס צפוף מאוד או עם הרבה הדהוד עלולים להישאר שרידים קלים מאוד מתחת לקול — אבל לא ביט ומנגינה ברורים כמו קודם. אם ההפרדה בשרת נכשלת, האתר יגיד לך את זה במפורש — לא תוצג הפרדה חלשה כנקייה.
          <details>
            <summary>אפשר לשמוע את האקפלה בלי לחלוץ אותה?</summary>
            <p>כן: ההפרדה מתחילה לבד מיד אחרי ההעלאה, גם באייפון, גם באנדרואיד וגם במחשב — בלי חילוץ קודם ובלי שום כפתור נוסף. לוחצים ״אקפלה״ בנגן ההשוואה ושומעים מיד את החלק שכבר הופרד, עוד לפני הסיום — הוא ממשיך להתארך תוך כדי האזנה, ובסיום האקפלה המלאה נפתחת עם ההורדה.</p>
          </details>
          <details>
            <summary>מה ההבדל בין אינסטרומנטל לביט?</summary>
            <p>האינסטרומנטל הוא כל השיר בלי הקול — מנגינה, הרמוניה וביט יחד, כמו ליווי מלא לשירה. הביט הוא גרסה נפרדת ומצומצמת: רק התופים, הקיק והבאס מהאינסטרומנטל, כשהמנגינה מודחקת חזק. בוחרים אחד מהם בבורר למעלה, ורק הוא מוצג עם הנגן והורדת ה־MP3 320kbps שלו.</p>
          </details>
          <details>
            <summary>למה ההפרדה לוקחת כמה דקות?</summary>
            <p>כי מודל AI רציני מפריד את השיר חלק־חלק. ההפרדה רצה על שרת מהיר — הטלפון והמחשב רק מעלים ומורידים, אז אין קריסות — אבל בשרת הזה היא עדיין לוקחת זמן: שיר של שתי דקות וחצי לוקח בערך שלוש דקות להפרדה מלאה. לכן ההתקדמות מראה כמה חלקים הופרדו, כמה זמן עבר וכמה נשאר בערך, וכפתור האקפלה לחיץ מיד להאזנה לחלק שכבר הופרד, בלי לחכות לסוף. המקור מתנגן כל הזמן, ואפשר לבטל בכל רגע. המסך נשאר דולק לבד בזמן ההפרדה; כדאי להשאיר את הדף פתוח. אפשר להפריד שירים עד 8 דקות, באייפון, באנדרואיד ובמחשב.</p>
          </details>
          <details>
            <summary>מה קורה עם קובץ מונו?</summary>
            <p>גם מונו עובד: ה־AI מפריד את הקול גם בלי סטריאו, אז גם אקפלה, גם אינסטרומנטל וגם ביט זמינים. עדיין, גרסת סטריאו של השיר תיתן בדרך כלל תוצאה נקייה יותר.</p>
          </details>
          <details>
            <summary>מאיפה אפשר להעלות שיר?</summary>
            <p>מכל מקום שבו השיר נמצא כקובץ ממש: אפליקציית ״קבצים״ באייפון (כולל iCloud והורדות), קובץ שנמצא על המחשב שלך (כפתור ״העלאה מהמחשב״ או גרירה עם העכבר), קובץ שהעתקת והדבקת כאן, או קישור ישיר לקובץ שמע. שיר שהגיע ב־WhatsApp צריך קודם לשמור לקבצים. שירים בתוך Apple Music או Spotify אי אפשר להעלות ישירות — צריך עותק של השיר כקובץ (MP3, WAV או M4A).</p>
          </details>
          <details>
            <summary>השיר שלי נשלח לאנשהו?</summary>
            <p>כן — השיר עולה לשרת רק כדי להפריד אותו, כי שם רץ מודל ה־AI; הטלפון והמחשב רק מעלים ומורידים, אז אין קריסות. חלקי השיר בשרת נמחקים אוטומטית אחרי יום.</p>
          </details>
        </div>

        <footer>
          <span dir="ltr"><b>DJ YANIV ESHATE — VOCAL REMOVER</b></span>
          <br />
          האולפן הפרטי של יניב · ההפרדה רצה בשרת מהיר — הטלפון והמחשב רק מעלים ומורידים, בלי קריסות.
        </footer>
      </div>

      {originalUrl && (
        <audio
          key={`orig-${songSeq}`}
          ref={origAudioRef}
          src={originalUrl}
          preload="auto"
          className="hidden-audio"
          aria-label="נגן המקור"
          onPlay={() => {
            if (sourceRef.current === "orig") setPlaying(true);
          }}
          onPause={() => {
            if (sourceRef.current === "orig") setPlaying(false);
          }}
          onTimeUpdate={(e) => {
            if (sourceRef.current === "orig") {
              const t = e.currentTarget.currentTime;
              if (Math.abs(t - playTimeRef.current) >= 0.25) setPlayTime(t);
            }
          }}
          onLoadedMetadata={(e) => {
            if (!durationSec && isFinite(e.currentTarget.duration)) {
              setDurationSec(Math.round(e.currentTarget.duration));
            }
          }}
        />
      )}
      {playFile && (
        <audio
          key={`stem-${songSeq}`}
          ref={stemAudioRef}
          src={playFile.url}
          preload="auto"
          className="hidden-audio"
          aria-label={`נגן ${label}`}
          onPlay={() => {
            if (sourceRef.current !== "orig") setPlaying(true);
          }}
          onPause={() => {
            if (sourceRef.current !== "orig" && !waitingRef.current) setPlaying(false);
          }}
          onEnded={() => {
            const pf = playFileRef.current;
            if (pf?.partial && sourceRef.current !== "orig") {
              if (nextFileRef.current) {
                swapToNextFile(pf.seconds - 0.05);
              } else if (phaseRef.current === "processing") {
                resumePosRef.current = pf.seconds - 0.05;
                waitingRef.current = true;
                setWaitingFrontier(true);
                pendingStemPlayRef.current = true;
                setPlaying(true);
                if (jobRef.current) {
                  void finalize(jobRef.current, choiceRef.current, doneCountRef.current);
                }
              }
            }
          }}
          onTimeUpdate={(e) => {
            if (sourceRef.current !== "orig") {
              const t = e.currentTarget.currentTime;
              if (Math.abs(t - playTimeRef.current) >= 0.25) setPlayTime(t);
              const pf = playFileRef.current;
              const next = nextFileRef.current;
              if (pf?.partial && next) {
                // start downloading the longer file only near the
                // frontier, so it never competes with separation
                if (t >= pf.seconds - 15 && preloadStartedRef.current !== next.url) {
                  preloadStartedRef.current = next.url;
                  const pre = new Audio();
                  pre.preload = "auto";
                  pre.src = next.url;
                  preloadRef.current = pre;
                }
                if (t >= pf.seconds - 4) swapToNextFile(t);
              }
            }
          }}
          onLoadedMetadata={(e) => {
            const audio = e.currentTarget;
            if (sourceRef.current !== "orig") {
              const t = resumePosRef.current ?? playTimeRef.current;
              resumePosRef.current = null;
              if (t > 0 && Math.abs(audio.currentTime - t) > 0.5) {
                try {
                  audio.currentTime = Math.min(t, Math.max(0, (audio.duration || t) - 0.05));
                } catch {
                  /* ignore */
                }
              }
              if (playingRef.current || pendingStemPlayRef.current) {
                void audio
                  .play()
                  .then(() => {
                    pendingStemPlayRef.current = false;
                  })
                  .catch(() => {
                    /* keep pending: next file swap / user tap retries */
                  });
              }
            }
          }}
        />
      )}
      {currentFile && !currentFile.partial && (
        <audio
          key={`mini-${songSeq}-${currentFile.url}`}
          ref={miniAudioRef}
          src={currentFile.url}
          preload="auto"
          className="hidden-audio"
          aria-label={`נגן תצוגה מקדימה ${label}`}
          onPlay={() => setMiniPlaying(true)}
          onPause={() => setMiniPlaying(false)}
          onTimeUpdate={(e) => {
            const t = e.currentTarget.currentTime;
            setMiniTime((prev) => (Math.abs(t - prev) >= 0.25 ? t : prev));
          }}
          onEnded={() => setMiniPlaying(false)}
        />
      )}
    </div>
  );
}
