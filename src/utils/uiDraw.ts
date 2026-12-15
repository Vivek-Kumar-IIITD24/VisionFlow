import {
  AppState,
  PROCESS_HEIGHT,
  PROCESS_WIDTH,
  type SceneMode,
  type SceneSettings,
} from '../core/config';
import type { CrossingDirectionLabel, TrackedBox } from '../core/tracker';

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
  avgRoadOccupancyPct: number;
  avgMotionIndex: number;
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
let maskImageData: ImageData | null = null;

function ensureMaskCanvas(
  w: number,
  h: number,
): { ctx: CanvasRenderingContext2D; imgData: ImageData } | null {
  if (typeof document === 'undefined') return null;
  if (!maskOffscreen) {
    maskOffscreen = document.createElement('canvas');
  }
  if (maskOffscreen.width !== w || maskOffscreen.height !== h || !maskCtx || !maskImageData) {
    maskOffscreen.width = w;
    maskOffscreen.height = h;
    maskCtx = maskOffscreen.getContext('2d');
    maskImageData = maskCtx ? maskCtx.createImageData(w, h) : null;
  }
  if (!maskCtx || !maskImageData) return null;
  return { ctx: maskCtx, imgData: maskImageData };
}

function directionArrow(dir?: CrossingDirectionLabel): string {
  switch (dir) {
    case 'down':
      return ' ↓';
    case 'up':
      return ' ↑';
    case 'right':
      return ' →';
    case 'left':
      return ' ←';
    default:
      return '';
  }
}

/**
 * Renders VisionFlow computer vision overlays onto the 1280x720 display canvas.
 */
export function drawVisionOverlays({
  ctx,
  settings,
  mode,
  vehicleCount,
  avgRoadOccupancyPct,
  avgMotionIndex,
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
  const isHorizontal = settings.lineOrientation === 'horizontal';
  const linePos = isHorizontal
    ? Math.round(h * settings.lineRatio)
    : Math.round(w * settings.lineRatio);

  // 1. Optional live adaptive single-Gaussian foreground mask visualization inside ROI
  if (options.showFgMask && roiMask && maskWidth > 0 && maskHeight > 0) {
    const maskSurface = ensureMaskCanvas(maskWidth, maskHeight);
    if (maskSurface && maskOffscreen) {
      const { ctx: mCtx, imgData } = maskSurface;
      const data = imgData.data;
      const len = Math.min(roiMask.length, maskWidth * maskHeight);
      for (let i = 0; i < len; i++) {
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

  // 2. ROI Zone & Horizontal/Vertical Counting Line
  if (options.showRoiAndLine) {
    ctx.save();
    ctx.fillStyle = 'rgba(11, 15, 23, 0.28)';
    ctx.fillRect(0, 0, w, roiY1);
    ctx.fillRect(0, roiY2, w, h - roiY2);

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

    ctx.font = '600 13px "IBM Plex Mono", monospace';
    ctx.fillStyle = 'rgba(11, 15, 23, 0.8)';
    ctx.fillRect(14, roiY1 + 8, 178, 24);
    ctx.fillStyle = '#38BDF8';
    ctx.fillText(
      `ROI ${Math.round(settings.roiStart * 100)}%-${Math.round(settings.roiEnd * 100)}%`,
      22,
      roiY1 + 24,
    );

    const isFlashing = lineFlashFrames > 0;
    ctx.strokeStyle = isFlashing ? '#10B981' : '#EF4444';
    ctx.lineWidth = isFlashing ? 5 : 3;
    ctx.beginPath();
    if (isHorizontal) {
      ctx.moveTo(0, linePos);
      ctx.lineTo(w, linePos);
    } else {
      ctx.moveTo(linePos, roiY1);
      ctx.lineTo(linePos, roiY2);
    }
    ctx.stroke();

    const lineLabel = isHorizontal
      ? `COUNT LINE Y ${Math.round(settings.lineRatio * 100)}%`
      : `COUNT LINE X ${Math.round(settings.lineRatio * 100)}%`;
    const labelW = ctx.measureText(lineLabel).width + 18;
    ctx.fillStyle = isFlashing ? 'rgba(16, 185, 129, 0.92)' : 'rgba(239, 68, 68, 0.88)';
    if (isHorizontal) {
      ctx.fillRect(w - labelW - 14, linePos - 26, labelW, 22);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(lineLabel, w - labelW - 5, linePos - 11);
    } else {
      const boxX = Math.max(14, Math.min(w - labelW - 14, linePos + 10));
      const boxY = roiY1 + 8;
      ctx.fillRect(boxX, boxY, labelW, 22);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillText(lineLabel, boxX + 9, boxY + 15);
    }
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
        : box.confirmed
          ? 'rgba(239, 68, 68, 0.65)'
          : 'rgba(245, 158, 11, 0.55)';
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

  // 4. Tracked Bounding Boxes + Persistent IDs & Crossing Direction
  if (options.showBoxes) {
    ctx.save();
    ctx.font = '600 14px "IBM Plex Mono", monospace';
    for (const box of boxes) {
      const drawY = box.y + roiY1;
      const color = box.counted
        ? '#10B981'
        : box.confirmed
          ? '#EF4444'
          : '#F59E0B';

      ctx.strokeStyle = color;
      ctx.lineWidth = box.confirmed ? 2.5 : 1.75;
      if (!box.confirmed) {
        ctx.setLineDash([5, 4]);
      } else {
        ctx.setLineDash([]);
      }
      ctx.strokeRect(box.x, drawY, box.w, box.h);
      ctx.setLineDash([]);

      // Centroid marker
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(box.cx, box.cy, 3.5, 0, Math.PI * 2);
      ctx.fill();

      // ID + optional crossing direction arrow
      const label = `#${box.id}${directionArrow(box.crossingDirection)}`;
      const textWidth = ctx.measureText(label).width;
      const tagY = Math.max(4, drawY - 22);
      ctx.fillStyle = color;
      ctx.fillRect(box.x, tagY, textWidth + 12, 20);
      ctx.fillStyle = '#0B0F17';
      ctx.fillText(label, box.x + 6, tagY + 14);
    }
    ctx.restore();
  }

  // 5. Optional Canvas HUD Overlay
  if (options.showCanvasHud) {
    ctx.save();
    ctx.fillStyle = 'rgba(11, 15, 23, 0.86)';
    ctx.fillRect(16, 16, 268, 126);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
    ctx.lineWidth = 1;
    ctx.strokeRect(16, 16, 268, 126);

    const stateLabel =
      appState === AppState.Running
        ? 'RUNNING'
        : appState === AppState.Paused
          ? 'PAUSED'
          : 'READY';

    ctx.font = '500 13px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#94A3B8';
    ctx.fillText(`MODE: ${mode}  ·  ${stateLabel}`, 28, 39);

    ctx.font = '600 25px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#10B981';
    ctx.fillText(`Count: ${vehicleCount}`, 28, 72);

    ctx.font = '500 13px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#38BDF8';
    ctx.fillText(`Occupancy: ${avgRoadOccupancyPct.toFixed(1)}% ROI`, 28, 99);

    ctx.fillStyle = '#CBD5E1';
    ctx.fillText(`Motion Idx: ${avgMotionIndex.toFixed(3)}`, 28, 123);
    ctx.restore();
  }
}
