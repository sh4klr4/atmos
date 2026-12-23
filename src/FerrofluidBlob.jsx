import { useEffect, useRef } from 'react';
import { DEFAULT_FERRO_SETTINGS } from './ferroSettings';

const PARTICLE_COUNT = 44;

const VERTEX_SHADER = `
  attribute vec2 a_position;
  void main() {
    gl_Position = vec4(a_position, 0.0, 1.0);
  }
`;

const FRAGMENT_SHADER = `#ifdef GL_OES_standard_derivatives
#extension GL_OES_standard_derivatives : enable
#endif
  precision highp float;

  uniform vec2 u_resolution;
  uniform float u_time;
  uniform float u_gloss;
  uniform float u_led;
  uniform float u_haze;
  uniform float u_grain;
  uniform float u_ripple;
  uniform float u_spike;
  uniform float u_spike_scale;
  uniform float u_ambient_ripple;
  uniform float u_show_shadow;
  uniform vec2 u_flow;
  uniform vec2 u_impact_pos_0;
  uniform float u_impact_age_0;
  uniform float u_impact_amp_0;
  uniform float u_impact_kind_0;
  uniform vec2 u_impact_pos_1;
  uniform float u_impact_age_1;
  uniform float u_impact_amp_1;
  uniform float u_impact_kind_1;
  uniform vec3 u_particles[${PARTICLE_COUNT}];

  float hash(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }

  float noise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash(i + vec2(0.0, 0.0)), hash(i + vec2(1.0, 0.0)), u.x),
      mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  float evalField(vec2 pos) {
    float field = 0.0;
    for (int i = 0; i < ${PARTICLE_COUNT}; i++) {
      vec3 p = u_particles[i];
      if (p.z <= 0.0001) continue;
      vec2 d = pos - p.xy;
      float r2 = p.z * p.z * 1.62;
      field += exp(-dot(d, d) / max(r2, 0.00008));
    }
    return field;
  }

  float singleRing(vec2 pos, vec2 origin, float age, float amp, float kind, float field) {
    if (amp <= 0.001 || age > 1.35) return 0.0;
    float dist = length(pos - origin);
    float speed = mix(1.15, 1.85, kind);
    float freq = mix(20.0, 32.0, kind) / max(0.5, u_spike_scale);
    float front = age * speed;

    float originMask = smoothstep(0.05, 0.22, dist);
    float birthFade = smoothstep(0.0, 0.14, age);

    float band = exp(-pow((dist - front) * 4.2, 2.0));
    float wave = sin((dist - front) * freq) * band * exp(-age * 2.6);
    float edgeMask = smoothstep(0.75, 1.45, field);
    return wave * 0.11 * edgeMask * originMask * birthFade * amp;
  }

  float impactRings(vec2 pos, float field) {
    return
      singleRing(pos, u_impact_pos_0, u_impact_age_0, u_impact_amp_0, u_impact_kind_0, field) +
      singleRing(pos, u_impact_pos_1, u_impact_age_1, u_impact_amp_1, u_impact_kind_1, field);
  }

  float evalHeight(vec2 pos) {
    float f = evalField(pos);
    float inside = max(0.0, f - 0.86);
    // Flacher skalierte Kuppel verhindert die breite, senkrechte Außenwand
    float dome = (1.0 - exp(-inside * 1.45)) * 0.32;

    float ambientRipple =
      (noise(pos * 6.5 - u_flow * 0.3 + vec2(u_time * 0.3, -u_time * 0.25)) - 0.5)
      * 0.018
      * smoothstep(0.82, 1.5, f)
      * (0.2 + u_spike * 0.45 + u_ripple * 0.35)
      * u_ambient_ripple;

    return dome + impactRings(pos, f) + ambientRipple;
  }

  void main() {
    vec2 uv = (gl_FragCoord.xy - 0.5 * u_resolution.xy) / min(u_resolution.x, u_resolution.y);
    uv *= 2.0;

    vec3 envTint = mix(vec3(0.71, 0.77, 0.79), vec3(0.89, 0.93, 0.95), smoothstep(-1.0, 1.0, uv.y));
    float ledDist = length((uv - vec2(0.0, 0.95)) * vec2(0.85, 1.15));
    envTint += vec3(0.32, 0.35, 0.34) * exp(-ledDist * 2.6) * u_led;

    float shadowAlpha = 0.0;
    if (u_show_shadow > 0.5) {
      float shadowField = 0.0;
      vec2 shadowOffset = vec2(0.0, 0.055);
      for (int i = 0; i < ${PARTICLE_COUNT}; i++) {
        vec3 p = u_particles[i];
        if (p.z <= 0.0001) continue;
        vec2 ds = (uv + shadowOffset) - p.xy;
        float s = p.z * p.z * 1.7;
        shadowField += exp(-dot(ds, ds) / max(s * 2.4, 0.0001));
      }
      shadowAlpha = smoothstep(0.28, 2.1, shadowField) * 0.06;
    }

    float fCenter = evalField(uv);
    float threshold = 0.92;
    #ifdef GL_OES_standard_derivatives
      float fw = clamp(fwidth(fCenter), 0.006, 0.045);
      float edge = smoothstep(threshold - fw * 0.65, threshold + fw * 0.65, fCenter);
    #else
      float edge = smoothstep(threshold - 0.018, threshold + 0.018, fCenter);
    #endif

    vec3 fluidCol = vec3(0.0);
    if (edge > 0.001) {
      float eps = 0.016;
      float hR = evalHeight(uv + vec2(eps, 0.0));
      float hL = evalHeight(uv - vec2(eps, 0.0));
      float hU = evalHeight(uv + vec2(0.0, eps));
      float hD = evalHeight(uv - vec2(0.0, eps));

      vec3 n = normalize(vec3((hL - hR) / (2.0 * eps), (hD - hU) / (2.0 * eps), 0.86));
      vec3 v = vec3(0.0, 0.0, 1.0);
      vec3 r = reflect(-v, n);

      vec3 base = vec3(0.012, 0.014, 0.018);

      vec3 lightTop = normalize(vec3(0.04, 0.80, 0.60));
      vec3 halfTop = normalize(lightTop + v);
      float specCrisp = pow(max(dot(n, halfTop), 0.0), 145.0) * 1.3 * u_gloss;
      float specSoft  = pow(max(dot(n, halfTop), 0.0), 22.0) * 0.2 * u_gloss;

      vec3 lightSide = normalize(vec3(-0.58, 0.45, 0.68));
      float specSide = pow(max(dot(n, normalize(lightSide + v)), 0.0), 58.0) * 0.18 * u_gloss;

      vec3 lightBottom = normalize(vec3(0.08, -0.82, 0.56));
      float bounce = pow(max(dot(n, normalize(lightBottom + v)), 0.0), 12.0) * 0.05;

      // Dunkelt die äußerste 1-2px-Silhouette tiefschwarz ab statt grau auszubluten
      float rimMask = smoothstep(threshold, threshold + 0.55, fCenter);
      // Richtungsabhängiges Rim-Light (oben/links dezent, unten/rechts fast null)
      float rimDir = clamp(0.30 + 0.70 * (n.y * 0.65 - n.x * 0.35), 0.0, 1.0);

      float envRim = smoothstep(0.28, 0.92, r.y) * 0.25 * u_gloss * rimMask;
      float fresnel = pow(1.0 - max(dot(n, v), 0.0), 5.0) * 0.055 * rimDir * rimMask;

      fluidCol = base
        + vec3(0.96, 0.99, 1.0) * specCrisp
        + vec3(0.68, 0.77, 0.82) * specSoft
        + vec3(0.80, 0.88, 0.92) * specSide
        + vec3(0.50, 0.59, 0.64) * bounce * rimMask
        + vec3(0.76, 0.85, 0.89) * envRim
        + envTint * fresnel;

      fluidCol = mix(fluidCol, envTint, u_haze * 0.35 * rimMask);

      float grain = (hash(gl_FragCoord.xy + fract(u_time)) - 0.5) * u_grain;
      fluidCol += grain;
    }

    // Sauberes Alpha-Compositing von schwarzem Schatten + Blob ohne Graumischung
    float outAlpha = edge + shadowAlpha * (1.0 - edge);
    vec3 outCol = outAlpha > 0.0001 ? (fluidCol * edge) / outAlpha : vec3(0.0);

    gl_FragColor = vec4(clamp(outCol, 0.0, 1.0), clamp(outAlpha, 0.0, 1.0));
  }
`;

export default function FerrofluidBlob({
  isPlaying = false,
  audioRef = null,
  settings = DEFAULT_FERRO_SETTINGS,
  size = 260,
}) {
  const canvasRef = useRef(null);
  const playingRef = useRef(isPlaying);
  const settingsRef = useRef(settings);
  const pointerRef = useRef({ active: false, x: 0, y: 0 });

  useEffect(() => {
    playingRef.current = isPlaying;
  }, [isPlaying]);

  useEffect(() => {
    settingsRef.current = { ...DEFAULT_FERRO_SETTINGS, ...settings };
  }, [settings]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const gl = canvas.getContext('webgl', {
      antialias: true,
      alpha: true,
      premultipliedAlpha: false,
    });
    if (!gl) return;

    gl.getExtension('OES_standard_derivatives');
    gl.disable(gl.BLEND);

    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };

    const program = gl.createProgram();
    gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX_SHADER));
    gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
    gl.linkProgram(program);
    gl.useProgram(program);

    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW
    );

    const posLoc = gl.getAttribLocation(program, 'a_position');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);

    const uRes = gl.getUniformLocation(program, 'u_resolution');
    const uTime = gl.getUniformLocation(program, 'u_time');
    const uGloss = gl.getUniformLocation(program, 'u_gloss');
    const uLed = gl.getUniformLocation(program, 'u_led');
    const uHaze = gl.getUniformLocation(program, 'u_haze');
    const uGrain = gl.getUniformLocation(program, 'u_grain');
    const uRipple = gl.getUniformLocation(program, 'u_ripple');
    const uSpike = gl.getUniformLocation(program, 'u_spike');
    const uSpikeScale = gl.getUniformLocation(program, 'u_spike_scale');
    const uAmbientRipple = gl.getUniformLocation(program, 'u_ambient_ripple');
    const uShowShadow = gl.getUniformLocation(program, 'u_show_shadow');
    const uFlow = gl.getUniformLocation(program, 'u_flow');
    const uImpactPos0 = gl.getUniformLocation(program, 'u_impact_pos_0');
    const uImpactAge0 = gl.getUniformLocation(program, 'u_impact_age_0');
    const uImpactAmp0 = gl.getUniformLocation(program, 'u_impact_amp_0');
    const uImpactKind0 = gl.getUniformLocation(program, 'u_impact_kind_0');
    const uImpactPos1 = gl.getUniformLocation(program, 'u_impact_pos_1');
    const uImpactAge1 = gl.getUniformLocation(program, 'u_impact_age_1');
    const uImpactAmp1 = gl.getUniformLocation(program, 'u_impact_amp_1');
    const uImpactKind1 = gl.getUniformLocation(program, 'u_impact_kind_1');
    const uParticles = gl.getUniformLocation(program, 'u_particles');

    const particles = Array.from({ length: PARTICLE_COUNT }, (_, i) => {
      const role = i < 10 ? 'core' : i < 32 ? 'lobe' : 'tip';
      const angle = (i / PARTICLE_COUNT) * Math.PI * 2;
      const rad = role === 'core' ? 0.03 : role === 'lobe' ? 0.07 : 0.11;
      const baseR =
        role === 'core'
          ? 0.092 + (i % 3) * 0.008
          : role === 'lobe'
          ? 0.064 + (i % 4) * 0.006
          : 0.038 + (i % 3) * 0.005;
      const homeAngle =
        role === 'core'
          ? (i / 10) * Math.PI * 2
          : role === 'lobe'
          ? ((i - 10) / 22) * Math.PI * 2
          : ((i - 32) / 12) * Math.PI * 2 + 0.13;

      return {
        x: Math.cos(angle) * rad,
        y: Math.sin(angle) * rad,
        vx: 0,
        vy: 0,
        role,
        baseR,
        homeAngle,
        dirX: Math.cos(homeAngle),
        dirY: Math.sin(homeAngle),
        detached: 0,
        cooldown: 0,
      };
    });

    const particleData = new Float32Array(PARTICLE_COUNT * 3);
    let prevKick = 0;
    let prevSnare = 0;
    let modePhaseA = 0.4;
    let modePhaseB = 1.9;
    let kickBurst = 0;
    let snareBurst = 0;
    let rippleEnv = 0;
    let waveSlot = 0;
    const waves = [
      { x: 0, y: 0, age: 99, amp: 0, kind: 0 },
      { x: 0, y: 0, age: 99, amp: 0, kind: 0 },
    ];
    let flowX = 0;
    let flowY = 0;
    let animId;
    const start = performance.now();
    let lastNow = start;

    const render = (now) => {
      const dt = Math.min(0.018, (now - lastNow) * 0.001);
      lastNow = now;
      const t = (now - start) * 0.001;
      const cfg = settingsRef.current;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.floor(size * dpr);
      const h = Math.floor(size * dpr);
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        gl.viewport(0, 0, w, h);
      }

      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);

      const live = audioRef?.current;
      const hasLiveSignal =
        Boolean(live?.active) &&
        ((live.energy || 0) > 0.004 || (live.kick || 0) > 0.004 || (live.sub || 0) > 0.004);

      let sub = 0;
      let kick = 0;
      let mid = 0;
      let snare = 0;
      let air = 0;
      let energy = 0;

      if (hasLiveSignal) {
        sub = live.sub || 0;
        kick = (live.kick || 0) * cfg.kickSensitivity;
        mid = live.mid || 0;
        snare = (live.snare || 0) * cfg.snareShiver;
        air = live.air || 0;
        energy = live.energy || 0;
      } else if (playingRef.current) {
        const pulseA = Math.max(0, Math.sin(t * 4.2));
        const pulseB = Math.max(0, Math.sin(t * 2.7 + 1.3));
        sub = 0.22 + 0.16 * Math.sin(t * 1.9);
        kick = Math.pow(pulseA, 6.0) * 0.48 * cfg.kickSensitivity;
        mid = 0.24 + 0.18 * Math.sin(t * 2.3 + 0.7);
        snare = Math.pow(pulseB, 8.0) * 0.36 * cfg.snareShiver;
        air = 0.15 + 0.1 * Math.sin(t * 5.1);
        energy = 0.42;
      }

      const kickEdge = kick > 0.16 && kick > prevKick + 0.035;
      const snareEdge = snare > 0.16 && snare > prevSnare + 0.035;
      prevKick = kick;
      prevSnare = snare;

      let comX = 0;
      let comY = 0;
      let coreCount = 0;
      let detachedCount = 0;
      let peakDistSq = -1;
      let peakX = 0;
      let peakY = 0;

      for (let i = 0; i < PARTICLE_COUNT; i++) {
        const p = particles[i];
        if (p.detached > 0) {
          detachedCount += 1;
        } else {
          comX += p.x;
          comY += p.y;
          coreCount += 1;
          const dSq = p.x * p.x + p.y * p.y;
          if (dSq > peakDistSq) {
            peakDistSq = dSq;
            peakX = p.x;
            peakY = p.y;
          }
        }
      }
      comX = coreCount > 0 ? comX / coreCount : 0;
      comY = coreCount > 0 ? comY / coreCount : 0;

      const decayRate = 2.6 * cfg.rippleDecay;
      waves[0].age += dt;
      waves[1].age += dt;
      waves[0].amp *= Math.exp(-decayRate * dt);
      waves[1].amp *= Math.exp(-decayRate * dt);

      const followRate = 2.2 * cfg.originFollow;
      waves[0].x += (comX - waves[0].x) * Math.min(1, dt * followRate);
      waves[0].y += (comY - waves[0].y) * Math.min(1, dt * followRate);
      waves[1].x += (comX - waves[1].x) * Math.min(1, dt * followRate * 0.82);
      waves[1].y += (comY - waves[1].y) * Math.min(1, dt * followRate * 0.82);

      if (kickEdge || snareEdge) {
        const slot = waves[waveSlot];
        waveSlot = (waveSlot + 1) % 2;

        const desiredX = pointerRef.current.active
          ? pointerRef.current.x
          : comX + (peakX - comX) * 0.35;
        const desiredY = pointerRef.current.active
          ? pointerRef.current.y
          : comY + (peakY - comY) * 0.35;

        const dx = desiredX - slot.x;
        const dy = desiredY - slot.y;
        const dist = Math.hypot(dx, dy) || 1;
        const maxStep = cfg.originMaxStep;
        slot.x += dist > maxStep ? (dx / dist) * maxStep : dx;
        slot.y += dist > maxStep ? (dy / dist) * maxStep : dy;

        slot.age = 0;
        slot.amp =
          Math.min(1.2, (kickEdge ? kick * 0.85 : 0) + (snareEdge ? snare * 0.65 : 0)) *
          cfg.rippleStrength;
        slot.kind = snareEdge && (!kickEdge || snare > kick) ? 1.0 : 0.0;
      }

      if (kickEdge) {
        kickBurst = Math.min(1.4, Math.max(kickBurst, kick));
        rippleEnv = Math.min(1.4, rippleEnv + kick * 0.9 * cfg.rippleStrength);
        if (kick > 0.35) modePhaseA += 0.85;
      }
      if (snareEdge) {
        snareBurst = Math.min(1.3, Math.max(snareBurst, snare));
        rippleEnv = Math.min(1.4, rippleEnv + snare * 0.72 * cfg.rippleStrength);
        modePhaseB -= 0.7;
      }

      kickBurst *= Math.exp(-5.2 * dt);
      snareBurst *= Math.exp(-6.0 * dt);
      rippleEnv *= Math.exp(-3.6 * cfg.rippleDecay * dt);

      const chillScale = Math.min(1.25, Math.max(0, (energy - 0.06) / 0.65));
      const maxDrops = Math.round(cfg.droplets * Math.min(1, chillScale * 1.2));

      const calcRadialReach = (p) => {
        if (p.role === 'core') return 0.03 + sub * 0.06 * chillScale;
        const a = p.homeAngle;
        const m2 = Math.cos(2.0 * a + modePhaseA);
        const m3 = Math.cos(3.0 * a + modePhaseB);
        const m5 = Math.cos(5.0 * a - modePhaseA * 0.7);

        const bassWave = Math.max(0, m2) * (kickBurst * 0.52 + sub * 0.24) * cfg.bassGain;
        const midWave = Math.max(0, m3) * (mid * 0.34 + kickBurst * 0.22) * cfg.bendiness;
        const spikeWave =
          p.role === 'tip'
            ? Math.max(0, m5) * (snareBurst * 0.42 + kickBurst * 0.28 + air * 0.14) * cfg.spikiness
            : Math.max(0, m5) * snareBurst * 0.16;

        const baseRest = p.role === 'lobe' ? 0.08 : 0.11;
        return baseRest + (bassWave + midWave + spikeWave) * (0.35 + chillScale * 0.85);
      };

      if (kickEdge || snareEdge) {
        const activeWave = waves[(waveSlot + 1) % 2];
        const impulseStrength = (kickEdge ? kick * 2.1 : 0) + (snareEdge ? snare * 1.6 : 0);
        for (let i = 0; i < PARTICLE_COUNT; i++) {
          const p = particles[i];
          if (p.detached > 0 || p.role === 'core') continue;

          const targetR = calcRadialReach(p);
          p.vx += (p.dirX * targetR - p.x) * impulseStrength * cfg.bassGain * 1.35;
          p.vy += (p.dirY * targetR - p.y) * impulseStrength * cfg.bassGain * 1.35;

          const dxImp = p.x - activeWave.x;
          const dyImp = p.y - activeWave.y;
          const dImp = Math.hypot(dxImp, dyImp);
          if (dImp < 0.42) {
            const push = (1.0 - dImp / 0.42) * impulseStrength * 0.42;
            p.vx += (dxImp / Math.max(0.05, dImp)) * push;
            p.vy += (dyImp / Math.max(0.05, dImp)) * push;
          }

          if (
            p.role === 'tip' &&
            targetR > 0.34 &&
            (kick > 0.45 || snare > 0.48) &&
            p.cooldown <= 0 &&
            detachedCount < maxDrops &&
            cfg.pinchSensitivity > 0.2
          ) {
            p.detached = 0.9 + (i % 4) * 0.35;
            const eject = (0.75 + impulseStrength * 0.3) * cfg.dropletDrift * cfg.pinchSensitivity;
            p.vx += p.dirX * eject;
            p.vy += p.dirY * eject;
            detachedCount += 1;
          }
        }
      }

      const subSteps = 2;
      const subDt = dt / subSteps;
      let sumVx = 0;
      let sumVy = 0;

      for (let step = 0; step < subSteps; step++) {
        const interactR = 0.24 * cfg.blobSize;
        const tension = cfg.surfaceTension * (1.35 - Math.min(0.75, kickBurst * 0.65));

        for (let i = 0; i < PARTICLE_COUNT; i++) {
          const pi = particles[i];
          const ri = (pi.detached > 0 ? 0.026 : pi.baseR) * cfg.blobSize;

          for (let j = i + 1; j < PARTICLE_COUNT; j++) {
            const pj = particles[j];
            const rj = (pj.detached > 0 ? 0.026 : pj.baseR) * cfg.blobSize;

            const dx = pj.x - pi.x;
            const dy = pj.y - pi.y;
            const dSq = dx * dx + dy * dy;

            if (dSq > 0.00001 && dSq < interactR * interactR) {
              const dist = Math.sqrt(dSq);
              const nx = dx / dist;
              const ny = dy / dist;
              const rest = (ri + rj) * 0.86;

              let f = 0;
              if (dist < rest) {
                f = -((rest - dist) / rest) * 18.0;
              } else if (pi.detached <= 0 && pj.detached <= 0) {
                const q = (dist - rest) / Math.max(0.01, interactR - rest);
                f = Math.sin(q * Math.PI) * tension;
              } else if (dist < interactR * 0.75) {
                f = cfg.mergeRadius * 1.6;
              }

              pi.vx += nx * f * subDt;
              pi.vy += ny * f * subDt;
              pj.vx -= nx * f * subDt;
              pj.vy -= ny * f * subDt;

              const visc = 0.038 * cfg.viscosity * (1.0 - dist / interactR);
              const rvx = pj.vx - pi.vx;
              const rvy = pj.vy - pi.vy;
              pi.vx += rvx * visc;
              pi.vy += rvy * visc;
              pj.vx -= rvx * visc;
              pj.vy -= rvy * visc;
            }
          }
        }

        const springPull = (2.4 + (kickBurst + snareBurst + sub) * 7.5) * cfg.bassGain;
        const centerGrav = cfg.gravity * (2.0 - Math.min(1.1, (kickBurst + sub) * 0.85));
        const drag = Math.exp(-1.75 * cfg.viscosity * subDt);
        const dropDrag = Math.exp(-3.1 * Math.max(0.7, cfg.viscosity * 0.75) * subDt);

        for (let i = 0; i < PARTICLE_COUNT; i++) {
          const p = particles[i];
          const isDrop = p.detached > 0;
          const r = (isDrop ? 0.026 : p.baseR) * cfg.blobSize;

          if (isDrop) {
            p.detached = Math.max(0, p.detached - subDt * 1.3);
            const toCoreX = comX - p.x;
            const toCoreY = comY - p.y;
            const distToCore = Math.hypot(toCoreX, toCoreY);
            const speed = Math.hypot(p.vx, p.vy);

            const mergePull = (p.detached < 0.4 || speed < 0.18 ? 5.8 : 0.75) * cfg.mergeRadius;
            p.vx += toCoreX * mergePull * subDt;
            p.vy += toCoreY * mergePull * subDt;

            if (p.detached === 0 || (p.detached < 0.55 && distToCore < 0.22)) {
              p.detached = 0;
              p.cooldown = 1.1;
            }
          } else {
            p.cooldown = Math.max(0, p.cooldown - subDt);

            const distC = Math.hypot(p.x, p.y) || 1;
            p.vx += (-p.x / distC) * centerGrav * distC * 1.35 * subDt;
            p.vy += (-p.y / distC) * centerGrav * distC * 1.35 * subDt;

            const targetR = calcRadialReach(p);
            p.vx += (p.dirX * targetR - p.x) * springPull * subDt;
            p.vy += (p.dirY * targetR - p.y) * springPull * subDt;
          }

          if (pointerRef.current.active) {
            const dx = pointerRef.current.x - p.x;
            const dy = pointerRef.current.y - p.y;
            const d2 = dx * dx + dy * dy + 0.14;
            const f = ((7.0 * cfg.bassGain) / d2) * subDt;
            p.vx += dx * f;
            p.vy += dy * f;
          }

          const dFactor = isDrop ? dropDrag : drag;
          p.vx *= dFactor;
          p.vy *= dFactor;

          p.x += p.vx * subDt;
          p.y += p.vy * subDt;

          const distNow = Math.hypot(p.x, p.y);
          const cushion = isDrop ? 0.72 : 0.58;
          if (distNow > cushion) {
            const nx = p.x / distNow;
            const ny = p.y / distNow;
            p.vx -= nx * (distNow - cushion) * 20.0 * subDt;
            p.vy -= ny * (distNow - cushion) * 20.0 * subDt;
          }

          const wallR = (isDrop ? 0.83 : 0.74) - r * 0.5;
          if (distNow > wallR) {
            const nx = p.x / distNow;
            const ny = p.y / distNow;
            p.x = nx * wallR;
            p.y = ny * wallR;
            const vn = p.vx * nx + p.vy * ny;
            if (vn > 0) {
              p.vx -= nx * vn * 1.25;
              p.vy -= ny * vn * 1.25;
            }
          }
        }
      }

      const breath = 1.0 + Math.min(0.22, sub * 0.14 + kickBurst * 0.12);
      for (let i = 0; i < PARTICLE_COUNT; i++) {
        const p = particles[i];
        sumVx += p.vx;
        sumVy += p.vy;
        const r = (p.detached > 0 ? 0.025 : p.baseR * breath) * cfg.blobSize;
        particleData[i * 3 + 0] = p.x;
        particleData[i * 3 + 1] = p.y;
        particleData[i * 3 + 2] = r;
      }

      flowX += (sumVx / PARTICLE_COUNT) * dt * 0.6;
      flowY += (sumVy / PARTICLE_COUNT) * dt * 0.6;

      gl.uniform2f(uRes, w, h);
      gl.uniform1f(uTime, t);
      gl.uniform1f(uGloss, cfg.glossiness);
      gl.uniform1f(uLed, cfg.ledHotspot);
      gl.uniform1f(uHaze, cfg.chamberHaze);
      gl.uniform1f(uGrain, cfg.grainAmount);
      gl.uniform1f(uRipple, rippleEnv);
      gl.uniform1f(uSpike, cfg.spikiness * (sub * 0.6 + snareBurst * 0.7));
      gl.uniform1f(uSpikeScale, cfg.spikeScale);
      gl.uniform1f(uAmbientRipple, cfg.ambientRipple);
      gl.uniform1f(uShowShadow, cfg.showShadow ? 1.0 : 0.0);
      gl.uniform2f(uFlow, flowX, flowY);
      gl.uniform2f(uImpactPos0, waves[0].x, waves[0].y);
      gl.uniform1f(uImpactAge0, waves[0].age);
      gl.uniform1f(uImpactAmp0, waves[0].amp);
      gl.uniform1f(uImpactKind0, waves[0].kind);
      gl.uniform2f(uImpactPos1, waves[1].x, waves[1].y);
      gl.uniform1f(uImpactAge1, waves[1].age);
      gl.uniform1f(uImpactAmp1, waves[1].amp);
      gl.uniform1f(uImpactKind1, waves[1].kind);
      gl.uniform3fv(uParticles, particleData);

      gl.drawArrays(gl.TRIANGLES, 0, 6);
      animId = requestAnimationFrame(render);
    };

    animId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(animId);
  }, [size, audioRef]);

  const handlePointerMove = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const y = -(((e.clientY - rect.top) / rect.height) * 2 - 1);
    pointerRef.current = { active: true, x, y };
  };

  return (
    <div
      onPointerMove={handlePointerMove}
      onPointerLeave={() => {
        pointerRef.current.active = false;
      }}
      style={{
        width: size,
        height: size,
        position: 'relative',
        background: 'transparent',
        cursor: 'grab',
      }}
    >
      <canvas
        ref={canvasRef}
        style={{ width: '100%', height: '100%', display: 'block', background: 'transparent' }}
      />
    </div>
  );
}