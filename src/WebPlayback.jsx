import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import FerrofluidBlob from './FerrofluidBlob';
import { DEFAULT_FERRO_SETTINGS } from './ferroSettings';
import { useTabAudio } from './useTabAudio';
import './WebPlayback.css';

const DEFAULT_GLOW_RGB = '242, 128, 148';
const RESIZE_COOLDOWN_MS = 220;
const MARQUEE_GAP_PX = 48;

const FALLBACK_MIN_W = 72;
const FALLBACK_MIN_H = 44;

function isTauriRuntime() {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.__TAURI_INTERNALS__ || window.__TAURI__)
  );
}

function extractDominantRgb(img) {
  try {
    const canvas = document.createElement('canvas');
    const size = 16;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return DEFAULT_GLOW_RGB;

    ctx.drawImage(img, 0, 0, size, size);
    const { data } = ctx.getImageData(0, 0, size, size);

    let rSum = 0;
    let gSum = 0;
    let bSum = 0;
    let weightSum = 0;

    for (let i = 0; i < data.length; i += 4) {
      const a = data[i + 3];
      if (a < 32) continue;

      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];

      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const sat = max === 0 ? 0 : (max - min) / max;
      const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

      const weight = (0.2 + sat * 1.4) * (1 - Math.abs(lum - 0.5) * 0.7);
      rSum += r * weight;
      gSum += g * weight;
      bSum += b * weight;
      weightSum += weight;
    }

    if (weightSum <= 0) return DEFAULT_GLOW_RGB;

    const r = Math.round(rSum / weightSum);
    const g = Math.round(gSum / weightSum);
    const b = Math.round(bSum / weightSum);
    return `${r}, ${g}, ${b}`;
  } catch {
    return DEFAULT_GLOW_RGB;
  }
}

function getPillEdgeResizeDirection(clientX, clientY, rect) {
  const w = rect.width;
  const h = rect.height;
  if (w <= 0 || h <= 0) return null;

  const minDim = Math.min(w, h);
  const radius = minDim / 2;
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const rimBand = Math.max(8, Math.min(16, Math.round(minDim * 0.18)));

  if (x < radius) {
    const dx = radius - x;
    const dy = y - h / 2;
    const dist = Math.hypot(dx, dy);
    if (dist >= radius - rimBand && dist <= radius + 14) {
      if (dy > radius * 0.28) return 'SouthWest';
      if (dy < -radius * 0.28) return 'NorthWest';
      return 'West';
    }
    return null;
  }

  if (x > w - radius) {
    const dx = x - (w - radius);
    const dy = y - h / 2;
    const dist = Math.hypot(dx, dy);
    if (dist >= radius - rimBand && dist <= radius + 14) {
      if (dy > radius * 0.28) return 'SouthEast';
      if (dy < -radius * 0.28) return 'NorthEast';
      return 'East';
    }
    return null;
  }

  if (x <= rimBand) {
    if (y < rimBand * 2) return 'NorthWest';
    if (y > h - rimBand * 2) return 'SouthWest';
    return 'West';
  }
  if (x >= w - rimBand) {
    if (y < rimBand * 2) return 'NorthEast';
    if (y > h - rimBand * 2) return 'SouthEast';
    return 'East';
  }
  if (y <= rimBand) {
    if (x < w * 0.22) return 'NorthWest';
    if (x > w * 0.78) return 'NorthEast';
    return 'North';
  }
  if (y >= h - rimBand) {
    if (x < w * 0.22) return 'SouthWest';
    if (x > w * 0.78) return 'SouthEast';
    return 'South';
  }
  return null;
}

function MarqueeText({ text, className }) {
  const containerRef = useRef(null);
  const sizerRef = useRef(null);
  const overflowingRef = useRef(false);
  const rafRef = useRef(0);
  const [overflowing, setOverflowing] = useState(false);
  const [duration, setDuration] = useState(12);

  useLayoutEffect(() => {
    const container = containerRef.current;
    const sizer = sizerRef.current;
    if (!container || !sizer) return;

    const check = () => {
      const deck = container.closest('.silver-deck');
      const sizerWidth = sizer.getBoundingClientRect().width;
      if (sizerWidth <= 0) return;

      let availableWidth = container.clientWidth;
      if (deck) {
        const deckStyle = window.getComputedStyle(deck);
        const padL = parseFloat(deckStyle.paddingLeft) || 0;
        const padR = parseFloat(deckStyle.paddingRight) || 0;
        const gap = parseFloat(deckStyle.columnGap || deckStyle.gap) || 0;
        const leftEl = deck.querySelector('.pill-left');
        const centerEl = deck.querySelector('.pill-center');
        const leftW = leftEl ? leftEl.getBoundingClientRect().width : 0;
        const centerW = centerEl ? centerEl.getBoundingClientRect().width : 0;
        const itemsCount = (leftEl ? 1 : 0) + (centerEl ? 1 : 0) + 1;
        const totalGaps = gap * Math.max(0, itemsCount - 1);

        availableWidth = deck.clientWidth - padL - padR - leftW - centerW - totalGaps;
      }

      if (availableWidth <= 0) return;

      const wasOverflowing = overflowingRef.current;
      const nextOverflow = wasOverflowing
        ? sizerWidth > availableWidth + 0.5
        : sizerWidth > availableWidth + 2;

      if (nextOverflow !== wasOverflowing) {
        overflowingRef.current = nextOverflow;
        setOverflowing(nextOverflow);
      }

      if (nextOverflow) {
        const nextDuration = Math.max(8, (sizerWidth + MARQUEE_GAP_PX) / 45);
        setDuration((prev) => (Math.abs(prev - nextDuration) > 0.2 ? nextDuration : prev));
      }
    };

    const scheduleCheck = () => {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = window.requestAnimationFrame(check);
    };

    overflowingRef.current = false;
    setOverflowing(false);
    scheduleCheck();

    const ro = new ResizeObserver(scheduleCheck);
    ro.observe(container);
    const deckEl = container.closest('.silver-deck');
    if (deckEl) ro.observe(deckEl);

    let cancelled = false;
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!cancelled) scheduleCheck();
      });
    }

    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafRef.current);
      ro.disconnect();
    };
  }, [text]);

  return (
    <div
      ref={containerRef}
      className={`${className} pill-marquee ${overflowing ? 'is-scrolling' : ''}`}
      title={text}
      style={{ '--marquee-duration': `${duration.toFixed(1)}s` }}
    >
      <span ref={sizerRef} className="pill-marquee-sizer" aria-hidden={overflowing}>
        {text}
      </span>

      {overflowing && (
        <div className="pill-marquee-left-mask">
          <div className="pill-marquee-track">
            <span className="pill-marquee-text pill-marquee-copy">{text}</span>
            <span className="pill-marquee-text pill-marquee-copy" aria-hidden="true">
              {text}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

export default function WebPlayback() {
  const deckRef = useRef(null);
  const cardRef = useRef(null);
  const blobSlotRef = useRef(null);
  const autoConnectAttemptedRef = useRef(false);
  const isResizingRef = useRef(false);
  const isNearEdgeRef = useRef(false);
  const resizeCooldownTimerRef = useRef(0);
  const layoutRafRef = useRef(0);
  const lastLayoutRef = useRef({ mode: 'full', blobSize: 176 });
  const tauriWinRef = useRef(null);
  const dpiModRef = useRef(null);
  const minFloorRef = useRef({ w: FALLBACK_MIN_W, h: FALLBACK_MIN_H });

  const [currentTrack, setCurrentTrack] = useState(null);
  const [isPaused, setPaused] = useState(true);
  const [error, setError] = useState(null);
  const [layoutMode, setLayoutMode] = useState('full');
  const [blobSize, setBlobSize] = useState(176);
  const [promptDismissed, setPromptDismissed] = useState(false);
  const [isHovered, setIsHovered] = useState(false);
  const [bgTheme, setBgTheme] = useState('dark');

  const [widgetLayer, setWidgetLayer] = useState(() => {
    try {
      return window.localStorage.getItem('atmos_widget_layer') || 'desktop';
    } catch {
      return 'desktop';
    }
  });

  const {
    audioRef,
    isCapturing,
    audioError,
    startLoopbackAudio,
  } = useTabAudio();

  useEffect(() => {
    if (autoConnectAttemptedRef.current) return;
    autoConnectAttemptedRef.current = true;
    Promise.resolve(startLoopbackAudio?.()).catch(() => {});
  }, [startLoopbackAudio]);

  useEffect(() => {
    const applyTheme = (theme) => {
      setBgTheme(theme === 'light' ? 'light' : 'dark');
    };
    window.__setPillTheme = applyTheme;

    let unlisten = null;
    if (isTauriRuntime()) {
      import('@tauri-apps/api/event')
        .then(({ listen }) => listen('pill-theme', (e) => applyTheme(e.payload)))
        .then((off) => {
          unlisten = off;
        })
        .catch(() => {});
    }

    return () => {
      delete window.__setPillTheme;
      if (unlisten) unlisten();
    };
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return undefined;
    let unlisten = null;
    import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen('widget-layer-changed', (e) => {
          if (
            e.payload === 'float' ||
            e.payload === 'normal' ||
            e.payload === 'desktop'
          ) {
            setWidgetLayer(e.payload);
          }
        })
      )
      .then((off) => {
        unlisten = off;
      })
      .catch(() => {});
    return () => {
      if (unlisten) unlisten();
    };
  }, []);

  const syncHoverSuppressionAttr = useCallback(() => {
    const el = deckRef.current;
    if (!el) return;
    const suppressed = isResizingRef.current || isNearEdgeRef.current;
    if (suppressed) {
      el.setAttribute('data-hover-suppressed', 'true');
    } else {
      el.removeAttribute('data-hover-suppressed');
    }
  }, []);

  useEffect(() => {
    const applyHover = (hovered) => {
      const next = Boolean(hovered);
      if (next && !isResizingRef.current) {
        isNearEdgeRef.current = false;
        syncHoverSuppressionAttr();
      }
      setIsHovered(next);
    };

    window.__setPillHover = applyHover;

    let unlisten = null;
    if (isTauriRuntime()) {
      import('@tauri-apps/api/event')
        .then(({ listen }) => listen('pill-hover', (e) => applyHover(e.payload)))
        .then((off) => {
          unlisten = off;
        })
        .catch(() => {});
    }

    return () => {
      delete window.__setPillHover;
      if (unlisten) unlisten();
    };
  }, [syncHoverSuppressionAttr]);

  const startWindowDrag = useCallback(() => {
    if (!isTauriRuntime()) return;
    const win = tauriWinRef.current;
    if (win) {
      win.startDragging().catch(() => {});
    } else {
      import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => {
          const current = getCurrentWindow();
          tauriWinRef.current = current;
          return current.startDragging();
        })
        .catch(() => {});
    }
  }, []);

  const syncConfigMinSize = useCallback(async () => {
    if (!isTauriRuntime()) return;
    const [{ getCurrentWindow }, dpiMod, { invoke }] = await Promise.all([
      import('@tauri-apps/api/window'),
      import('@tauri-apps/api/dpi'),
      import('@tauri-apps/api/core'),
    ]);
    const win = tauriWinRef.current || getCurrentWindow();
    tauriWinRef.current = win;
    dpiModRef.current = dpiMod;

    let minW = minFloorRef.current.w;
    let minH = minFloorRef.current.h;

    try {
      const cfgMin = await invoke('get_window_min_size');
      if (Array.isArray(cfgMin) && cfgMin.length >= 2) {
        minW = Math.max(1, Number(cfgMin[0]) || FALLBACK_MIN_W);
        minH = Math.max(1, Number(cfgMin[1]) || FALLBACK_MIN_H);
        minFloorRef.current = { w: minW, h: minH };
      }
    } catch {
      return;
    }

    await win.setMinSize(new dpiMod.LogicalSize(minW, minH)).catch(() => {});

    try {
      const [size, scale] = await Promise.all([win.outerSize(), win.scaleFactor()]);
      const s = scale || window.devicePixelRatio || 1;
      const minPhysW = Math.round(minW * s);
      const minPhysH = Math.round(minH * s);
      if (size.width < minPhysW || size.height < minPhysH) {
        await win.setSize(
          new dpiMod.PhysicalSize(
            Math.max(size.width, minPhysW),
            Math.max(size.height, minPhysH)
          )
        );
      }
    } catch {
      // Ignore size sync errors
    }
  }, []);

  const setResizingAttr = useCallback((active) => {
    const el = deckRef.current;
    if (!el) return;
    if (active) {
      el.setAttribute('data-resizing', 'true');
    } else {
      el.removeAttribute('data-resizing');
    }
  }, []);

  const armResizeCooldown = useCallback(() => {
    window.clearTimeout(resizeCooldownTimerRef.current);
    resizeCooldownTimerRef.current = window.setTimeout(() => {
      isResizingRef.current = false;
      setResizingAttr(false);
      syncHoverSuppressionAttr();
    }, RESIZE_COOLDOWN_MS);
  }, [setResizingAttr, syncHoverSuppressionAttr]);

  const beginResizeState = useCallback(() => {
    window.clearTimeout(resizeCooldownTimerRef.current);
    isResizingRef.current = true;
    isNearEdgeRef.current = true;
    setIsHovered(false);
    setResizingAttr(true);
    syncHoverSuppressionAttr();
  }, [setResizingAttr, syncHoverSuppressionAttr]);

  useEffect(() => {
    if (!isTauriRuntime()) return undefined;
    syncConfigMinSize().catch(() => {});

    let unlisten = null;
    import('@tauri-apps/api/event')
      .then(({ listen }) =>
        listen('native-resize-ended', () => {
          armResizeCooldown();
        })
      )
      .then((off) => {
        unlisten = off;
      })
      .catch(() => {});

    return () => {
      if (unlisten) unlisten();
    };
  }, [armResizeCooldown, syncConfigMinSize]);

  useEffect(() => {
    return () => {
      window.clearTimeout(resizeCooldownTimerRef.current);
      window.cancelAnimationFrame(layoutRafRef.current);
    };
  }, []);

  useEffect(() => {
    const measureAndApply = () => {
      layoutRafRef.current = 0;
      const w = window.innerWidth;
      const h = Math.max(1, window.innerHeight);
      const ratio = w / h;

      let mode = 'full';
      if (w < 130 || h < 64 || ratio < 1.65) {
        mode = 'blob';
      } else if (w < 275 || ratio < 2.55) {
        mode = 'cover';
      }

      const heightBudget =
        mode === 'blob' ? h * 0.82 : mode === 'cover' ? h * 0.7 : h * 0.72;
      const widthBudget =
        mode === 'blob' ? w * 0.82 : mode === 'cover' ? w * 0.34 : w * 0.27;
      const nextBlob = Math.round(Math.max(28, Math.min(heightBudget, widthBudget, 272)));

      if (lastLayoutRef.current.mode !== mode) {
        lastLayoutRef.current.mode = mode;
        setLayoutMode(mode);
      }
      if (Math.abs(lastLayoutRef.current.blobSize - nextBlob) >= 2) {
        lastLayoutRef.current.blobSize = nextBlob;
        setBlobSize(nextBlob);
      }

      if (isResizingRef.current) {
        armResizeCooldown();
      }
    };

    const scheduleLayout = () => {
      if (!isResizingRef.current) {
        isResizingRef.current = true;
        setResizingAttr(true);
        syncHoverSuppressionAttr();
      }
      armResizeCooldown();
      if (!layoutRafRef.current) {
        layoutRafRef.current = window.requestAnimationFrame(measureAndApply);
      }
    };

    measureAndApply();
    window.addEventListener('resize', scheduleLayout, { passive: true });

    let unlisten = null;
    if (isTauriRuntime()) {
      import('@tauri-apps/api/window')
        .then(({ getCurrentWindow }) => getCurrentWindow().onResized(scheduleLayout))
        .then((off) => {
          unlisten = off;
        })
        .catch(() => {});
    }

    return () => {
      window.removeEventListener('resize', scheduleLayout);
      if (unlisten) unlisten();
    };
  }, [armResizeCooldown, setResizingAttr, syncHoverSuppressionAttr]);

  useEffect(() => {
    try {
      window.localStorage.setItem('atmos_widget_layer', widgetLayer);
    } catch {
      // Ignore storage quota errors
    }
    if (!isTauriRuntime()) return;

    import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('set_widget_layer', { mode: widgetLayer }))
      .then(() => syncConfigMinSize().catch(() => {}))
      .catch((err) => {
        setError(String(err?.message || err || 'Could not update widget layer'));
      });
  }, [syncConfigMinSize, widgetLayer]);

  const applyNowPlaying = useCallback((payload) => {
    if (!payload || !payload.active || !payload.id) {
      setPaused(true);
      return;
    }

    setPaused(!payload.is_playing);
    setCurrentTrack({
      id: payload.id,
      name: payload.title || 'Unknown Track',
      player: payload.player || '',
      artists: [{ name: payload.artist || payload.player || '' }],
      album: {
        name: payload.album || '',
        images: payload.artwork_url ? [{ url: payload.artwork_url }] : [],
      },
    });
  }, []);

  useEffect(() => {
    if (!isTauriRuntime()) return undefined;
    let unlisten = null;
    let cancelled = false;

    (async () => {
      try {
        const [{ invoke }, { listen }] = await Promise.all([
          import('@tauri-apps/api/core'),
          import('@tauri-apps/api/event'),
        ]);

        const initial = await invoke('get_now_playing');
        if (!cancelled && initial) applyNowPlaying(initial);

        const off = await listen('now-playing', (event) => {
          if (!cancelled) applyNowPlaying(event.payload);
        });
        if (cancelled) off();
        else unlisten = off;
      } catch (err) {
        if (!cancelled) {
          setError(String(err?.message || err || 'Now Playing bridge unavailable'));
        }
      }
    })();

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [applyNowPlaying]);

  useEffect(() => {
    let rafId = 0;
    let lastKick = '';
    const tick = () => {
      if (blobSlotRef.current) {
        const audioKick =
          !isResizingRef.current && isCapturing
            ? (audioRef.current?.transient || 0) * 5
            : 0;
        const transform = `translate3d(0px, ${(-audioKick).toFixed(1)}px, 0)`;
        if (transform !== lastKick) {
          lastKick = transform;
          blobSlotRef.current.style.transform = transform;
        }
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [audioRef, isCapturing]);

  const sendMediaCommand = useCallback(async (action) => {
    if (!isTauriRuntime()) return;
    try {
      if (action === 'toggle') setPaused((prev) => !prev);
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('media_control', { action });
      setError(null);
    } catch (err) {
      setError(String(err?.message || err || 'Media control failed'));
    }
  }, []);

  const triggerWindowResize = useCallback(
    async (direction) => {
      beginResizeState();
      if (!isTauriRuntime()) return;

      try {
        const { invoke } = await import('@tauri-apps/api/core');
        await invoke('start_native_resize', { direction });
      } catch (err) {
        armResizeCooldown();
        setError(String(err?.message || err || 'Resize failed'));
      }
    },
    [armResizeCooldown, beginResizeState]
  );

  const handleCoverLoad = useCallback((e) => {
    const card = cardRef.current;
    if (!card) return;
    const rgb = extractDominantRgb(e.currentTarget);
    card.style.setProperty('--cd-glow', rgb);
  }, []);

  const handleConnectAudio = useCallback(() => {
    setPromptDismissed(false);
    setError(null);
    Promise.resolve(startLoopbackAudio?.()).catch(() => {});
  }, [startLoopbackAudio]);

  const toastError = error || (promptDismissed ? audioError : null);
  const showAudioPrompt = !isCapturing && !promptDismissed && Boolean(audioError);
  const blobActive = isCapturing || !isPaused;
  const coverUrl = currentTrack?.album?.images?.[0]?.url;
  const isDataCover = typeof coverUrl === 'string' && coverUrl.startsWith('data:');
  const artistName = currentTrack?.artists?.map((a) => a.name).filter(Boolean).join(', ');
  const dimStyle = isHovered && !isResizingRef.current ? { opacity: 0.14 } : undefined;
  const overlayStyle =
    isHovered && !isResizingRef.current
      ? { opacity: 1, pointerEvents: 'auto' }
      : undefined;

  return (
    <div className="atmos-shell">
      <div
        ref={deckRef}
        className={`silver-deck silver-deck--row silver-deck--${layoutMode}`}
        data-hovered={isHovered ? 'true' : undefined}
        data-theme={bgTheme}
        onDragStart={(e) => e.preventDefault()}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!isTauriRuntime()) return;
          import('@tauri-apps/api/core')
            .then(({ invoke }) =>
              invoke('show_context_menu', { currentLayer: widgetLayer })
            )
            .catch(() => {});
        }}
        onPointerDown={(e) => {
          if (e.button !== 0 || isResizingRef.current) return;
          if (e.target.closest('button, .pill-audio-prompt')) return;

          const rect = e.currentTarget.getBoundingClientRect();
          const dir = getPillEdgeResizeDirection(e.clientX, e.clientY, rect);
          if (dir) {
            e.preventDefault();
            e.stopPropagation();
            triggerWindowResize(dir);
            return;
          }

          startWindowDrag();
        }}
        onPointerMove={(e) => {
          const el = e.currentTarget;
          const rect = el.getBoundingClientRect();
          const dir = getPillEdgeResizeDirection(e.clientX, e.clientY, rect);

          if (dir === 'East' || dir === 'West') el.style.cursor = 'ew-resize';
          else if (dir === 'North' || dir === 'South') el.style.cursor = 'ns-resize';
          else if (dir === 'SouthEast' || dir === 'NorthWest') el.style.cursor = 'nwse-resize';
          else if (dir === 'SouthWest' || dir === 'NorthEast') el.style.cursor = 'nesw-resize';
          else el.style.cursor = '';

          if (isResizingRef.current) return;
          const near = Boolean(dir);
          if (near !== isNearEdgeRef.current) {
            isNearEdgeRef.current = near;
            syncHoverSuppressionAttr();
          }
        }}
        onPointerLeave={(e) => {
          e.currentTarget.style.cursor = '';
          if (isResizingRef.current) return;
          if (isNearEdgeRef.current) {
            isNearEdgeRef.current = false;
            syncHoverSuppressionAttr();
          }
          setIsHovered(false);
        }}
        onMouseLeave={() => {
          if (!isResizingRef.current) {
            setIsHovered(false);
          }
        }}
        onPointerCancel={() => {
          if (!isResizingRef.current) {
            setIsHovered(false);
          }
        }}
      >
        {layoutMode !== 'blob' && (
          <div className="pill-left" style={dimStyle}>
            {currentTrack ? (
              <div
                ref={cardRef}
                className="pill-cover-card"
                title={`${currentTrack.name}${artistName ? ` — ${artistName}` : ''}`}
              >
                <div className="pill-cover-wrap">
                  {coverUrl && (
                    <img
                      className="cd-cover-img"
                      src={coverUrl}
                      alt={currentTrack.name}
                      crossOrigin={isDataCover ? undefined : 'anonymous'}
                      onLoad={handleCoverLoad}
                      onError={() => {
                        cardRef.current?.style.setProperty('--cd-glow', DEFAULT_GLOW_RGB);
                      }}
                      draggable={false}
                    />
                  )}
                </div>
              </div>
            ) : (
              <div className="pill-cover-placeholder" aria-hidden="true" />
            )}
          </div>
        )}

        <div className="pill-center" style={dimStyle}>
          <div ref={blobSlotRef} className="pill-blob-anchor">
            <FerrofluidBlob
              isPlaying={blobActive}
              audioRef={audioRef}
              settings={DEFAULT_FERRO_SETTINGS}
              size={blobSize}
            />
          </div>
        </div>

        {layoutMode === 'full' && (
          <div className="pill-meta" style={dimStyle}>
            <MarqueeText
              className="pill-title"
              text={currentTrack?.name || 'Waiting for audio'}
            />
            <MarqueeText
              className="pill-artist"
              text={artistName || (isCapturing ? 'System audio active' : 'Idle')}
            />
          </div>
        )}

        <div className="pill-hover-overlay" style={overlayStyle}>
          <div className="pill-glass-dock">
            <button
              type="button"
              className="pill-ctrl-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.currentTarget.blur();
                sendMediaCommand('previous');
              }}
              aria-label="Previous track"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M6.5 6.25a1 1 0 0 1 2 0v4.84l8.18-5.11A1.2 1.2 0 0 1 18.5 7v10a1.2 1.2 0 0 1-1.82 1.02L8.5 12.91v4.84a1 1 0 1 1-2 0V6.25Z" />
              </svg>
            </button>

            <button
              type="button"
              className="pill-ctrl-btn pill-ctrl-btn--primary"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.currentTarget.blur();
                sendMediaCommand('toggle');
              }}
              aria-label={isPaused ? 'Play' : 'Pause'}
            >
              {isPaused ? (
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <path d="M8.2 5.45a1.25 1.25 0 0 1 1.9-.12l9.1 5.6a1.25 1.25 0 0 1 0 2.14l-9.1 5.6a1.25 1.25 0 0 1-1.9-1.07V5.45Z" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="6.5" y="5" width="4" height="14" rx="1.4" />
                  <rect x="13.5" y="5" width="4" height="14" rx="1.4" />
                </svg>
              )}
            </button>

            <button
              type="button"
              className="pill-ctrl-btn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={(e) => {
                e.currentTarget.blur();
                sendMediaCommand('next');
              }}
              aria-label="Next track"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <path d="M17.5 6.25a1 1 0 1 0-2 0v4.84L7.32 5.98A1.2 1.2 0 0 0 5.5 7v10a1.2 1.2 0 0 0 1.82 1.02l8.18-5.11v4.84a1 1 0 1 0 2 0V6.25Z" />
              </svg>
            </button>
          </div>
        </div>

        {showAudioPrompt && (
          <div className="pill-audio-prompt">
            <span>Connect system audio?</span>
            <div className="pill-audio-prompt-actions">
              <button type="button" className="active" onClick={handleConnectAudio}>
                Connect
              </button>
              <button type="button" onClick={() => setPromptDismissed(true)}>
                Dismiss
              </button>
            </div>
          </div>
        )}
      </div>

      {toastError && <div className="playback-error-toast">{toastError}</div>}
    </div>
  );
}