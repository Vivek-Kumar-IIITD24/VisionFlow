import { PROCESS_HEIGHT, PROCESS_WIDTH } from './config';

export type SyntheticScenario = 'night_highway' | 'day_highway' | 'rush_hour';

interface SimulatedVehicle {
  id: number;
  lane: number; // 0..3
  y: number; // 0..PROCESS_HEIGHT (progress down the perspective road)
  speed: number; // px per frame (30fps)
  kind: 'sedan' | 'suv' | 'truck';
  bodyColor: string;
  roofColor: string;
  widthBase: number;
  lengthBase: number;
}

// Deterministic LCG PRNG so demo streams are reproducible for testing & verification
class SeededRng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (1664525 * this.state + 1013904223) >>> 0;
    return this.state / 0xffffffff;
  }
}

const DAY_PALETTE: Array<[string, string]> = [
  ['#E2E8F0', '#CBD5E1'],
  ['#DC2626', '#991B1B'],
  ['#2563EB', '#1D4ED8'],
  ['#F59E0B', '#B45309'],
  ['#1E293B', '#0F172A'],
  ['#0F766E', '#115E59'],
  ['#F8FAFC', '#E2E8F0'],
];

const NIGHT_PALETTE: Array<[string, string]> = [
  ['#94A3B8', '#64748B'],
  ['#CBD5E1', '#94A3B8'],
  ['#B91C1C', '#7F1D1D'],
  ['#60A5FA', '#3B82F6'],
  ['#E2E8F0', '#94A3B8'],
  ['#F59E0B', '#D97706'],
];

/**
 * Generates realistic multi-lane highway traffic frames (Night, Day, Rush Hour)
 * onto a 2D canvas so VisionFlow's real pixel-level computer vision pipeline
 * can analyze, segment, track, and count vehicles out of the box.
 */
export class HighwayTrafficSimulator {
  private scenario: SyntheticScenario;
  private rng: SeededRng;
  private vehicles: SimulatedVehicle[] = [];
  private nextId = 1;
  private frameIndex = 0;
  private laneCooldown: number[] = [0, 0, 0, 0];

  constructor(scenario: SyntheticScenario = 'night_highway') {
    this.scenario = scenario;
    this.rng = new SeededRng(this.seedForScenario(scenario));
    this.seedInitialVehicles();
  }

  private seedForScenario(s: SyntheticScenario): number {
    if (s === 'night_highway') return 42019;
    if (s === 'day_highway') return 77321;
    return 91827;
  }

  public setScenario(scenario: SyntheticScenario): void {
    this.scenario = scenario;
    this.reset();
  }

  public reset(): void {
    this.rng = new SeededRng(this.seedForScenario(this.scenario));
    this.vehicles = [];
    this.nextId = 1;
    this.frameIndex = 0;
    this.laneCooldown = [0, 0, 0, 0];
    this.seedInitialVehicles();
  }

  /**
   * Pre-stages vehicles just above the ROI entry zone so frame 0 gives the
   * background subtractor a clean road reference and vehicles cross into the
   * ROI immediately once playback starts.
   */
  private seedInitialVehicles(): void {
    const startSlots: Array<{ lane: number; y: number }> =
      this.scenario === 'rush_hour'
        ? [
            { lane: 0, y: 120 },
            { lane: 1, y: 65 },
            { lane: 2, y: 145 },
            { lane: 3, y: 90 },
          ]
        : [
            { lane: 0, y: 140 },
            { lane: 2, y: 95 },
            { lane: 3, y: 40 },
          ];

    for (const slot of startSlots) {
      this.vehicles.push(this.createVehicle(slot.lane, slot.y));
      this.laneCooldown[slot.lane] = 28;
    }
  }

  private createVehicle(lane: number, y: number): SimulatedVehicle {
    const isNight = this.scenario === 'night_highway';
    const palette = isNight ? NIGHT_PALETTE : DAY_PALETTE;
    const [bodyColor, roofColor] =
      palette[Math.floor(this.rng.next() * palette.length)];

    const kindRoll = this.rng.next();
    const kind: SimulatedVehicle['kind'] =
      kindRoll > 0.8 ? 'truck' : kindRoll > 0.48 ? 'suv' : 'sedan';

    const baseSpeed =
      this.scenario === 'rush_hour'
        ? 4.4 + lane * 0.45
        : isNight
          ? 5.6 + lane * 0.5
          : 5.2 + lane * 0.55;

    const speed = baseSpeed + this.rng.next() * 1.4;
    const widthBase = kind === 'truck' ? 68 : kind === 'suv' ? 58 : 52;
    const lengthBase = kind === 'truck' ? 128 : kind === 'suv' ? 88 : 76;

    return {
      id: this.nextId++,
      lane,
      y,
      speed,
      kind,
      bodyColor,
      roofColor,
      widthBase,
      lengthBase,
    };
  }

  public step(): void {
    this.frameIndex += 1;

    for (let lane = 0; lane < 4; lane++) {
      if (this.laneCooldown[lane] > 0) this.laneCooldown[lane] -= 1;
    }

    for (const v of this.vehicles) {
      // Slight perspective acceleration as vehicle approaches camera
      const perspectiveFactor = 0.72 + (v.y / PROCESS_HEIGHT) * 0.65;
      v.y += v.speed * perspectiveFactor;
    }

    this.vehicles = this.vehicles.filter((v) => v.y < PROCESS_HEIGHT + 130);

    const spawnProb =
      this.scenario === 'rush_hour'
        ? 0.075
        : this.scenario === 'day_highway'
          ? 0.048
          : 0.042;
    const minCooldown = this.scenario === 'rush_hour' ? 24 : 36;

    for (let lane = 0; lane < 4; lane++) {
      if (this.laneCooldown[lane] === 0 && this.rng.next() < spawnProb) {
        const laneClear = !this.vehicles.some(
          (v) => v.lane === lane && v.y < 165,
        );
        if (laneClear) {
          this.vehicles.push(this.createVehicle(lane, -35));
          this.laneCooldown[lane] =
            minCooldown + Math.floor(this.rng.next() * 24);
        }
      }
    }
  }

  /**
   * Computes lane X position with mild perspective convergence toward horizon.
   */
  private getLaneCenterX(lane: number, y: number): number {
    const t = Math.max(0, Math.min(1, y / PROCESS_HEIGHT));
    const topLeft = PROCESS_WIDTH * 0.25;
    const topRight = PROCESS_WIDTH * 0.75;
    const botLeft = PROCESS_WIDTH * 0.08;
    const botRight = PROCESS_WIDTH * 0.92;

    const roadLeft = topLeft + (botLeft - topLeft) * t;
    const roadRight = topRight + (botRight - topRight) * t;
    const laneFrac = (lane + 0.5) / 4;
    return roadLeft + (roadRight - roadLeft) * laneFrac;
  }

  public render(ctx: CanvasRenderingContext2D): void {
    const w = PROCESS_WIDTH;
    const h = PROCESS_HEIGHT;
    const isNight = this.scenario === 'night_highway';

    // 1. Sky / surrounding shoulder backdrop (calibrated luminance for Day vs Night)
    if (isNight) {
      const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
      bgGrad.addColorStop(0, '#070B12');
      bgGrad.addColorStop(0.25, '#0C121D');
      bgGrad.addColorStop(1, '#111824');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, w, h);
    } else {
      const bgGrad = ctx.createLinearGradient(0, 0, 0, h);
      bgGrad.addColorStop(0, '#93B4CC');
      bgGrad.addColorStop(0.18, '#A5B9A0');
      bgGrad.addColorStop(1, '#7F917A');
      ctx.fillStyle = bgGrad;
      ctx.fillRect(0, 0, w, h);
    }

    // 2. Perspective asphalt highway surface
    ctx.beginPath();
    ctx.moveTo(w * 0.24, 0);
    ctx.lineTo(w * 0.76, 0);
    ctx.lineTo(w * 0.94, h);
    ctx.lineTo(w * 0.06, h);
    ctx.closePath();
    ctx.fillStyle = isNight ? '#171E29' : '#646D78';
    ctx.fill();

    // Subtle shoulder edges
    ctx.strokeStyle = isNight ? '#2B3544' : '#CBD5E1';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(w * 0.25, 0);
    ctx.lineTo(w * 0.08, h);
    ctx.moveTo(w * 0.75, 0);
    ctx.lineTo(w * 0.92, h);
    ctx.stroke();

    // 3. Static dashed lane markings (static so background subtractor ignores them)
    ctx.save();
    ctx.strokeStyle = isNight
      ? 'rgba(148, 163, 184, 0.24)'
      : 'rgba(241, 245, 249, 0.65)';
    ctx.lineWidth = 3;
    ctx.setLineDash([28, 34]);
    for (let divider = 1; divider <= 3; divider++) {
      const frac = divider / 4;
      const topX = w * (0.25 + 0.5 * frac);
      const botX = w * (0.08 + 0.84 * frac);
      ctx.beginPath();
      ctx.moveTo(topX, 0);
      ctx.lineTo(botX, h);
      ctx.stroke();
    }
    ctx.restore();

    // Static roadside light pools for night realism (stationary so not flagged as motion)
    if (isNight) {
      const lampYs = [120, 320, 560];
      for (const ly of lampYs) {
        for (const side of [0.16, 0.84]) {
          const lx = w * side;
          const glow = ctx.createRadialGradient(lx, ly, 4, lx, ly, 95);
          glow.addColorStop(0, 'rgba(251, 191, 36, 0.16)');
          glow.addColorStop(1, 'rgba(251, 191, 36, 0)');
          ctx.fillStyle = glow;
          ctx.beginPath();
          ctx.arc(lx, ly, 95, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // 4. Draw vehicles sorted back-to-front by Y
    const sorted = [...this.vehicles].sort((a, b) => a.y - b.y);
    for (const v of sorted) {
      this.drawVehicle(ctx, v, isNight);
    }
  }

  private drawVehicle(
    ctx: CanvasRenderingContext2D,
    v: SimulatedVehicle,
    isNight: boolean,
  ): void {
    const t = Math.max(0, Math.min(1.15, v.y / PROCESS_HEIGHT));
    const scale = 0.62 + t * 0.62;
    const vw = v.widthBase * scale;
    const vh = v.lengthBase * scale;
    const cx = this.getLaneCenterX(v.lane, v.y);
    const x = cx - vw / 2;
    const y = v.y - vh / 2;

    // Ground shadow
    ctx.fillStyle = isNight ? 'rgba(0,0,0,0.45)' : 'rgba(15,23,42,0.28)';
    ctx.beginPath();
    ctx.roundRect(x + 4, y + 6, vw, vh, 8 * scale);
    ctx.fill();

    // Night headlight cones (forward / downward direction)
    if (isNight) {
      const beamGrad = ctx.createLinearGradient(cx, y + vh, cx, y + vh + 58 * scale);
      beamGrad.addColorStop(0, 'rgba(254, 249, 195, 0.65)');
      beamGrad.addColorStop(1, 'rgba(254, 249, 195, 0)');
      ctx.fillStyle = beamGrad;
      ctx.beginPath();
      ctx.moveTo(x + vw * 0.14, y + vh - 2);
      ctx.lineTo(x - vw * 0.18, y + vh + 56 * scale);
      ctx.lineTo(x + vw * 1.18, y + vh + 56 * scale);
      ctx.lineTo(x + vw * 0.86, y + vh - 2);
      ctx.closePath();
      ctx.fill();
    }

    // Main vehicle body
    ctx.fillStyle = v.bodyColor;
    ctx.beginPath();
    ctx.roundRect(x, y, vw, vh, 9 * scale);
    ctx.fill();

    // Windshield & cabin roof
    ctx.fillStyle = isNight ? '#1E293B' : '#334155';
    const cabMarginX = vw * 0.14;
    const cabTop = v.kind === 'truck' ? y + vh * 0.62 : y + vh * 0.24;
    const cabHeight = v.kind === 'truck' ? vh * 0.26 : vh * 0.5;
    ctx.beginPath();
    ctx.roundRect(x + cabMarginX, cabTop, vw - cabMarginX * 2, cabHeight, 5 * scale);
    ctx.fill();

    // Roof highlight
    ctx.fillStyle = v.roofColor;
    const roofMarginX = vw * 0.18;
    const roofTop = v.kind === 'truck' ? y + vh * 0.08 : y + vh * 0.3;
    const roofHeight = v.kind === 'truck' ? vh * 0.52 : vh * 0.34;
    ctx.beginPath();
    ctx.roundRect(x + roofMarginX, roofTop, vw - roofMarginX * 2, roofHeight, 4 * scale);
    ctx.fill();

    // Headlights (front = bottom edge) & taillights (rear = top edge)
    const lampW = vw * 0.2;
    const lampH = Math.max(3, 5 * scale);
    ctx.fillStyle = isNight ? '#FEF08A' : '#F8FAFC';
    ctx.fillRect(x + vw * 0.12, y + vh - lampH - 1, lampW, lampH);
    ctx.fillRect(x + vw * 0.68, y + vh - lampH - 1, lampW, lampH);

    ctx.fillStyle = isNight ? '#FB7185' : '#DC2626';
    ctx.fillRect(x + vw * 0.14, y + 1, lampW * 0.9, lampH * 0.85);
    ctx.fillRect(x + vw * 0.68, y + 1, lampW * 0.9, lampH * 0.85);
  }
}
