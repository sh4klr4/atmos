import { useState } from 'react';
import { DEFAULT_FERRO_SETTINGS } from './ferroSettings';

function formatLabel(key) {
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, (c) => c.toUpperCase());
}

function getSliderBounds(key, defaultValue) {
  const val = Number.isFinite(defaultValue) ? defaultValue : 1;
  if (val >= 0 && val <= 1) return { min: 0, max: 1, step: 0.01 };
  if (val > 1 && val <= 5) return { min: 0, max: 6, step: 0.05 };
  if (val > 5 && val <= 20) return { min: 0, max: 30, step: 0.5 };
  return { min: 0, max: Math.max(100, Math.ceil(val * 2)), step: 1 };
}

export default function FerroSettingsPanel({
  settings,
  onChange,
  onReset,
  isCapturing,
  captureMode,
  onSyncTabAudio,
  onSyncLoopbackAudio,
  onStopAudio,
  widgetLayer = 'desktop',
  onWidgetLayerChange,
}) {
  const [open, setOpen] = useState(false);

  const entries = Object.entries(settings || {});
  const numericEntries = entries.filter(([, value]) => typeof value === 'number');
  const booleanEntries = entries.filter(([, value]) => typeof value === 'boolean');

  const updateKey = (key, value) => {
    onChange?.((prev) => ({ ...prev, [key]: value }));
  };

  if (!open) {
    return (
      <button
        type="button"
        className="ferro-toggle-chip"
        onClick={() => setOpen(true)}
      >
        <span className={`ferro-chip-dot ${isCapturing ? 'live' : ''}`} />
        <span>Ferro</span>
      </button>
    );
  }

  return (
    <div className="ferro-settings-panel">
      <div className="ferro-panel-header">
        <strong>Atmos Controls</strong>
        <div className="ferro-panel-actions">
          <button type="button" onClick={onReset}>
            Reset
          </button>
          <button type="button" onClick={() => setOpen(false)}>
            Close
          </button>
        </div>
      </div>

      {onWidgetLayerChange && (
        <div className="ferro-group">
          <div className="ferro-group-title">Widget Mode</div>
          <div className="ferro-session-row">
            <button
              type="button"
              className={widgetLayer === 'desktop' ? 'active' : ''}
              onClick={() => onWidgetLayerChange('desktop')}
            >
              Desktop
            </button>
            <button
              type="button"
              className={widgetLayer === 'float' ? 'active' : ''}
              onClick={() => onWidgetLayerChange('float')}
            >
              Float on Top
            </button>
          </div>
        </div>
      )}

      <div className="ferro-group">
        <div className="ferro-group-title">Audio Source</div>
        <div className="ferro-session-row">
          <button
            type="button"
            className={isCapturing && captureMode === 'loopback' ? 'active' : ''}
            onClick={onSyncLoopbackAudio}
          >
            System
          </button>
          <button
            type="button"
            className={isCapturing && captureMode === 'tab' ? 'active' : ''}
            onClick={onSyncTabAudio}
          >
            Tab
          </button>
          {isCapturing && (
            <button type="button" onClick={onStopAudio}>
              Stop
            </button>
          )}
        </div>
      </div>

      {numericEntries.length > 0 && (
        <div className="ferro-group">
          <div className="ferro-group-title">Ferrofluid</div>
          {numericEntries.map(([key, value]) => {
            const { min, max, step } = getSliderBounds(
              key,
              DEFAULT_FERRO_SETTINGS?.[key] ?? value
            );
            return (
              <label key={key} className="ferro-slider-row">
                <div className="ferro-slider-meta">
                  <span>{formatLabel(key)}</span>
                  <span>{Number(value).toFixed(step < 1 ? 2 : 0)}</span>
                </div>
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={step}
                  value={value}
                  onChange={(e) => updateKey(key, parseFloat(e.target.value))}
                />
              </label>
            );
          })}
        </div>
      )}

      {booleanEntries.length > 0 && (
        <div className="ferro-group">
          <div className="ferro-group-title">Options</div>
          <div className="ferro-checks">
            {booleanEntries.map(([key, value]) => (
              <label key={key}>
                <input
                  type="checkbox"
                  checked={value}
                  onChange={(e) => updateKey(key, e.target.checked)}
                />{' '}
                {formatLabel(key)}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}