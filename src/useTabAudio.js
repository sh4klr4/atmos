import { useCallback, useEffect, useRef, useState } from 'react';
export { deleteCookie, getCookie, setCookie } from './cookies';

const EMPTY_LEVELS = {
  active: false,
  sub: 0,
  kick: 0,
  mid: 0,
  snare: 0,
  air: 0,
  energy: 0,
  rms: 0,
  bass: 0,
  treble: 0,
  transient: 0,
  source: 'idle',
};

function isTauriRuntime() {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__)
  );
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function snapZero(v) {
  return v < 0.002 ? 0 : v;
}

export function useTabAudio() {
  const audioRef = useRef({ ...EMPTY_LEVELS });

  const streamRef = useRef(null);
  const ctxRef = useRef(null);
  const analyserRef = useRef(null);
  const dataRef = useRef(null);
  const rafRef = useRef(0);

  const prevKickRawRef = useRef(0);
  const prevSnareRawRef = useRef(0);
  const unlistenRef = useRef(null);

  const [isCapturing, setIsCapturing] = useState(false);
  const [captureMode, setCaptureMode] = useState('none');
  const [audioError, setAudioError] = useState(null);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.__ATMOS_AUDIO__ = audioRef;
    }
    return () => {
      if (typeof window !== 'undefined' && window.__ATMOS_AUDIO__ === audioRef) {
        delete window.__ATMOS_AUDIO__;
      }
    };
  }, []);

  const stopTabAudio = useCallback(async () => {
    if (rafRef.current) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }

    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }

    if (ctxRef.current) {
      ctxRef.current.close().catch(() => {});
      ctxRef.current = null;
    }

    if (unlistenRef.current) {
      try {
        await unlistenRef.current();
      } catch {
        // Ignore cleanup errors
      }
      unlistenRef.current = null;
    }

    if (isTauriRuntime()) {
      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('stop_system_audio_tap');
      } catch {
        // Ignore if command isn't active
      }
    }

    analyserRef.current = null;
    dataRef.current = null;
    prevKickRawRef.current = 0;
    prevSnareRawRef.current = 0;
    audioRef.current = { ...EMPTY_LEVELS };

    setIsCapturing(false);
    setCaptureMode('none');
  }, []);

  const attachStream = useCallback(
    async (stream, mode) => {
      await stopTabAudio();

      const audioTracks = stream.getAudioTracks();
      if (!audioTracks.length) {
        for (const t of stream.getTracks()) t.stop();
        setAudioError('No audio track found in selected source.');
        return;
      }

      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.42;
      source.connect(analyser);

      const bins = new Uint8Array(analyser.frequencyBinCount);
      streamRef.current = stream;
      ctxRef.current = ctx;
      analyserRef.current = analyser;
      dataRef.current = bins;

      audioTracks[0].addEventListener(
        'ended',
        () => {
          stopTabAudio();
        },
        { once: true }
      );

      setAudioError(null);
      setIsCapturing(true);
      setCaptureMode(mode);

      const pump = () => {
        const an = analyserRef.current;
        const buf = dataRef.current;
        const audioCtx = ctxRef.current;
        if (!an || !buf || !audioCtx) return;

        an.getByteFrequencyData(buf);
        const nyquist = audioCtx.sampleRate / 2;
        const binHz = nyquist / buf.length;

        const bandAvg = (minHz, maxHz) => {
          const start = Math.max(1, Math.floor(minHz / binHz));
          const end = Math.min(buf.length, Math.ceil(maxHz / binHz));
          if (end <= start) return 0;
          let sum = 0;
          for (let i = start; i < end; i += 1) {
            sum += buf[i] / 255;
          }
          return sum / (end - start);
        };

        const subRaw = Math.pow(bandAvg(24, 75), 1.15) * 1.15;
        const kickBand = Math.pow(bandAvg(65, 165), 1.1) * 1.2;
        const midRaw = bandAvg(200, 1400) * 1.15;
        const snareBand = bandAvg(1400, 4800) * 1.35;
        const airRaw = bandAvg(5000, 14000) * 1.5;

        const kickDelta = Math.max(0, kickBand - prevKickRawRef.current);
        const snareDelta = Math.max(0, snareBand - prevSnareRawRef.current);
        prevKickRawRef.current = prevKickRawRef.current * 0.62 + kickBand * 0.38;
        prevSnareRawRef.current = prevSnareRawRef.current * 0.58 + snareBand * 0.42;

        const cur = audioRef.current;

        const targetKick = clamp01(kickBand * 0.65 + kickDelta * 2.6);
        const targetSnare = clamp01(snareBand * 0.5 + snareDelta * 3.0);

        const nextSub = snapZero(cur.sub + (clamp01(subRaw) - cur.sub) * 0.38);
        const nextKick = snapZero(
          targetKick > cur.kick
            ? cur.kick + (targetKick - cur.kick) * 0.78
            : cur.kick * 0.78
        );
        const nextMid = snapZero(cur.mid + (clamp01(midRaw) - cur.mid) * 0.36);
        const nextSnare = snapZero(
          targetSnare > cur.snare
            ? cur.snare + (targetSnare - cur.snare) * 0.82
            : cur.snare * 0.74
        );
        const nextAir = snapZero(cur.air + (clamp01(airRaw) - cur.air) * 0.35);

        const rawEnergy = clamp01(
          nextSub * 0.34 + nextKick * 0.28 + nextMid * 0.22 + nextSnare * 0.1 + nextAir * 0.06
        );
        const nextEnergy = snapZero(cur.energy + (rawEnergy - cur.energy) * 0.3);

        audioRef.current = {
          active: true,
          sub: nextSub,
          kick: nextKick,
          mid: nextMid,
          snare: nextSnare,
          air: nextAir,
          energy: nextEnergy,
          rms: nextEnergy,
          bass: Math.max(nextSub, nextKick),
          treble: nextAir,
          transient: Math.max(nextKick, nextSnare),
          source: mode,
        };

        rafRef.current = requestAnimationFrame(pump);
      };

      rafRef.current = requestAnimationFrame(pump);
    },
    [stopTabAudio]
  );

  const startTabAudio = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      });
      await attachStream(stream, 'tab');
    } catch (err) {
      setAudioError(err?.message || 'Tab/system audio capture cancelled.');
    }
  }, [attachStream]);

  const startLoopbackAudio = useCallback(async () => {
    if (isTauriRuntime()) {
      try {
        await stopTabAudio();
        const [{ invoke }, { listen }] = await Promise.all([
          import('@tauri-apps/api/core'),
          import('@tauri-apps/api/event'),
        ]);

        // Flip active immediately so the 3 indicator bars switch from red to dark charcoal on connect
        audioRef.current = {
          ...EMPTY_LEVELS,
          active: true,
          source: 'screencapturekit',
        };

        unlistenRef.current = await listen('audio-levels', (event) => {
          const p = event.payload || {};
          const cur = audioRef.current;

          const subIn = clamp01(p.sub ?? p.bass ?? 0);
          const kickBase = clamp01(p.kick ?? (p.bass ?? 0) * 0.85 + (p.transient ?? 0) * 0.6);
          const midIn = clamp01(p.mid ?? 0);
          const snareBase = clamp01(p.snare ?? (p.treble ?? 0) * 0.55 + (p.transient ?? 0) * 0.75);
          const airIn = clamp01(p.air ?? p.treble ?? 0);

          const kickDelta = Math.max(0, kickBase - prevKickRawRef.current);
          const snareDelta = Math.max(0, snareBase - prevSnareRawRef.current);
          prevKickRawRef.current = prevKickRawRef.current * 0.6 + kickBase * 0.4;
          prevSnareRawRef.current = prevSnareRawRef.current * 0.6 + snareBase * 0.4;

          const targetKick = clamp01(kickBase * 0.7 + kickDelta * 2.2);
          const targetSnare = clamp01(snareBase * 0.55 + snareDelta * 2.4);

          const nextSub = snapZero(cur.sub + (subIn - cur.sub) * 0.45);
          const nextKick = snapZero(
            targetKick > cur.kick ? targetKick : cur.kick * 0.76
          );
          const nextMid = snapZero(cur.mid + (midIn - cur.mid) * 0.4);
          const nextSnare = snapZero(
            targetSnare > cur.snare ? targetSnare : cur.snare * 0.72
          );
          const nextAir = snapZero(cur.air + (airIn - cur.air) * 0.4);
          const rawEnergy = clamp01(
            p.energy ?? p.rms ?? (nextSub * 0.35 + nextKick * 0.25 + nextMid * 0.25 + nextAir * 0.15)
          );
          const nextEnergy = snapZero(cur.energy + (rawEnergy - cur.energy) * 0.35);

          audioRef.current = {
            active: true,
            sub: nextSub,
            kick: nextKick,
            mid: nextMid,
            snare: nextSnare,
            air: nextAir,
            energy: nextEnergy,
            rms: nextEnergy,
            bass: Math.max(nextSub, nextKick),
            treble: nextAir,
            transient: Math.max(nextKick, nextSnare),
            source: p.source || 'screencapturekit',
          };
        });

        await invoke('start_system_audio_tap');
        setAudioError(null);
        setIsCapturing(true);
        setCaptureMode('loopback');
        return;
      } catch (err) {
        audioRef.current = { ...EMPTY_LEVELS };
        setAudioError(String(err?.message || err || 'Tauri audio tap failed.'));
        return;
      }
    }

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 1 },
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          suppressLocalAudioPlayback: false,
        },
      });
      await attachStream(stream, 'loopback');
    } catch (err) {
      setAudioError(err?.message || 'System loopback capture failed.');
    }
  }, [attachStream, stopTabAudio]);

  useEffect(() => {
    let cancelled = false;
    if (isTauriRuntime()) {
      // Auto-connect to macOS system audio as soon as Atmos opens
      Promise.resolve().then(() => {
        if (!cancelled) startLoopbackAudio();
      });
    }
    return () => {
      cancelled = true;
      stopTabAudio();
    };
  }, [startLoopbackAudio, stopTabAudio]);

  return {
    audioRef,
    isCapturing,
    captureMode,
    audioError,
    startTabAudio,
    startLoopbackAudio,
    stopTabAudio,
  };
}