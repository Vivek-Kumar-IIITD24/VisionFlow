import {
  AppState,
  PROCESS_HEIGHT,
  PROCESS_WIDTH,
  type SceneMode,
  type SceneSettings,
} from '../core/config';
import type { TrackedBox } from '../core/tracker';

export interface OverlayOptions {
  showBoxes: boolean;
  showRoiAndLine: boolean;
  showFgMask: boolean;
  showTrails: boolean;
  showCanvasHud: boolean;
}

export interface RenderOverlayParams {
  ctx: CanvasRenderingContext2D;
  settings: SceneSettings;
  mode: SceneMode;
  vehicleCount: number;
  avgDensity: number;
  appState: AppState;
  boxes: TrackedBox[];
  trails: Map<number, Array<[number, number]>>;
  lineFlashFrames: number;
  roiMask: Uint8Array | null;
  maskWidth: number;
  maskHeight: number;
  options: OverlayOptions;
}

let maskOffscreen: HTMLCanvasElement | null = null;
let maskCtx: CanvasRenderingContext2D | null = null;

function ensureMaskCanvas(w: number, h: number): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null;
  if (!maskOffscreen) {
    maskOffscreen = document.createElement('canvas');
  }
  if (maskOffscreen.width !== w || maskOffscreen.height !== h) {
    maskOffscreen.width = w;
    maskOffscreen.height = h;
    maskCtx = maskOffscreen.getContext('2d');
  }
  return maskCtx;
}

/**
 * Renders VisionFlow computer vision overlays onto the 1280x720 display canvas,
 * faithfully porting utils/ui_draw.py & main.py visual annotations.
 */
export function drawVisionOverlays({
  ctx,
  settings,
  mode,
  vehicleCount,
  avgDensity,
  appState,
  boxes,
  trails,
  lineFlashFrames,
  roiMask,
  maskWidth,
  maskHeight,
  options,
}: RenderOverlayParams): void {
  const w = PROCESS_WIDTH;
  const h = PROCESS_HEIGHT;
  const roiY1 = Math.round(h * settings.roiStart);
  const roiY2 = Math.round(h * settings.roiEnd);
  const lineY = Math.round(h * settings.lineRatio);

  // 1. Optional live MOG2 foreground mask visualization inside ROI
  if (options.showFgMask && roiMask && maskWidth > 0 && maskHeight > 0) {
    const mCtx = ensureMaskCanvas(maskWidth, maskHeight);
    if (mCtx && maskOffscreen) {
      const imgData = mCtx.createImageData(maskWidth, maskHeight);
      const data = imgData.data;
      for (let i = 0; i < roiMask.length; i++) {
        const p = i * 4;
        if (roiMask[i] > 0) {
          data[p] = 16;
          data[p + 1] = 185;
          data[p + 2] = 129;
          data[p + 3] = 185;
        } else {
          data[p] = 11;
          data[p + 1] = 15;
          data[p + 2] = 23;
          data[p + 3] = 110;
        }
      }
      mCtx.putImageData(imgData, 0, 0);
      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(maskOffscreen, 0, roiY1, w, roiY2 - roiY1);
      ctx.restore();
    }
  }

  // 2. ROI Zone & Counting Line
  if (options.showRoiAndLine) {
    // Subtle shading outside ROI to emphasize active detection zone
    ctx.save();
    ctx.fillStyle = 'rgba(11, 15, 23, 0.28)';
    ctx.fillRect(0, 0, w, roiY1);
    ctx.fillRect(0, roiY2, w, h - roiY2);

    // ROI bounding borders (cyan/amber technical line matching OpenCV (255,255,0) BGR -> Cyan)
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.72)';
    ctx.lineWidth = 2;
    ctx.setLineDash([10, 6]);
    ctx.beginPath();
    ctx.moveTo(0, roiY1);
    ctx.lineTo(w, roiY1);
    ctx.moveTo(0, roiY2);
    ctx.lineTo(w, roiY2);
    ctx.stroke();
    ctx.setLineDash([]);

    // ROI label tag
    ctx.font = '600 13px "IBM Plex Mono", monospace';
    ctx.fillStyle = 'rgba(11, 15, 23, 0.8)';
    ctx.fillRect(14, roiY1 + 8, 178, 24);
    ctx.fillStyle = '#38BDF8';
    ctx.fillText(
      `ROI ${Math.round(settings.roiStart * 100)}%-${Math.round(settings.roiEnd * 100)}%`,
      22,
      roiY1 + 24,
    );

    // Horizontal Counting Line (flashes bright green on crossing as in main.py line 97)
    const isFlashing = lineFlashFrames > 0;
    ctx.strokeStyle = isFlashing ? '#10B981' : '#EF4444';
    ctx.lineWidth = isFlashing ? 5 : 3;
    ctx.beginPath();
    ctx.moveTo(0, lineY);
    ctx.lineTo(w, lineY);
    ctx.stroke();

    ctx.fillStyle = isFlashing ? 'rgba(16, 185, 129, 0.92)' : 'rgba(239, 68, 68, 0.88)';
    ctx.fillRect(w - 156, lineY - 26, 142, 22);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(`COUNT LINE ${Math.round(settings.lineRatio * 100)}%`, w - 148, lineY - 11);
    ctx.restore();
  }

  // 3. Trajectory trails
  if (options.showTrails && options.showBoxes) {
    ctx.save();
    for (const box of boxes) {
      const trail = trails.get(box.id);
      if (!trail || trail.length < 2) continue;
      ctx.strokeStyle = box.counted
        ? 'rgba(16, 185, 129, 0.65)'
        : 'rgba(239, 68, 68, 0.65)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < trail.length; i++) {
        const [tx, ty] = trail[i];
        const drawY = ty + roiY1;
        if (i === 0) ctx.moveTo(tx, drawY);
        else ctx.lineTo(tx, drawY);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  // 4. Tracked Bounding Boxes + Persistent IDs
  if (options.showBoxes) {
    ctx.save();
    ctx.font = '600 14px "IBM Plex Mono", monospace';
    for (const box of boxes) {
      const drawY = box.y + roiY1;
      const color = box.counted ? '#10B981' : '#EF4444';

      ctx.strokeStyle = color;
      ctx.lineWidth = 2.5;
      ctx.strokeRect(box.x, drawY, box.w, box.h);

      // Centroid crosshair
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(box.cx, box.cy, 3.5, 0, Math.PI * 2);
      ctx.fill();

      // ID tag directly above box
      const label = `#${box.id}`;
      const textWidth = ctx.measureText(label).width;
      const tagY = Math.max(4, drawY - 22);
      ctx.fillStyle = color;
      ctx.fillRect(box.x, tagY, textWidth + 12, 20);
      ctx.fillStyle = '#0B0F17';
      ctx.fillText(label, box.x + 6, tagY + 14);
    }
    ctx.restore();
  }

  // 5. Optional classic OpenCV-style HUD Overlay (ported from utils/ui_draw.py)
  if (options.showCanvasHud) {
    ctx.save();
    ctx.fillStyle = 'rgba(11, 15, 23, 0.84)';
    ctx.fillRect(16, 16, 252, 108);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
    ctx.lineWidth = 1;
    ctx.strokeRect(16, 16, 252, 108);

    const stateLabel =
      appState === AppState.Running
        ? 'RUNNING'
        : appState === AppState.Paused
          ? 'PAUSED'
          : 'READY';

    ctx.font = '500 13px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#94A3B8';
    ctx.fillText(`MODE: ${mode}  ·  ${stateLabel}`, 28, 40);

    ctx.font = '600 26px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#10B981';
    ctx.fillText(`Count: ${vehicleCount}`, 28, 76);

    ctx.font = '500 14px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#38BDF8';
    ctx.fillText(`Density: ${avgDensity.toFixed(4)}`, 28, 104);
    ctx.restore();
  }
}
