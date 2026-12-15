import {
  AppState,
  PROCESS_HEIGHT,
  PROCESS_WIDTH,
  type SceneMode,
  type SceneSettings,
} from '../core/config';
import { getVehicleClassColor } from '../core/detection/cocoClasses';
import type { DetectionMethod } from '../core/detection/VehicleDetector';
import type { CrossingDirectionLabel, TrackedBox } from '../core/tracker';

export interface OverlayOptions {
  showBoxes: boolean;
  showClassLabels: boolean;
  showConfidence: boolean;
  showTrackIds: boolean;
  showRoiAndLine: boolean;
  showFgMask: boolean;
  showTrails: boolean;
  showCanvasHud: boolean;
}

export interface RenderOverlayParams {
  ctx: CanvasRenderingContext2D;
  settings: SceneSettings;
  detectionMethod: DetectionMethod;
  mode: SceneMode;
  vehicleCount: number;
  avgRoadOccupancyPct: number | null;
  avgMotionIndex: number | null;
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
  if (
    maskOffscreen.width !== w ||
    maskOffscreen.height !== h ||
    !maskCtx ||
    !maskImageData
  ) {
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

function getBoxStrokeColor(box: TrackedBox): string {
  if (box.source === 'yolox') {
    return getVehicleClassColor(box.className);
  }
  if (box.counted) return '#10B981';
  return box.confirmed ? '#EF4444' : '#F59E0B';
}

/**
 * Renders VisionFlow computer vision overlays onto the 1280x720 display canvas.
 * Boxes and trails are expected in full-frame display coordinates (0..1280, 0..720).
 */
export function drawVisionOverlays({
  ctx,
  settings,
  detectionMethod,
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

  // 1. Optional adaptive single-Gaussian foreground mask (Classical CV only)
  if (
    detectionMethod === 'classical' &&
    options.showFgMask &&
    roiMask &&
    maskWidth > 0 &&
    maskHeight > 0
  ) {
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
    ctx.fillStyle = 'rgba(11, 15, 23, 0.25)';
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
    ctx.fillStyle = isFlashing
      ? 'rgba(16, 185, 129, 0.92)'
      : 'rgba(239, 68, 68, 0.88)';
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

  // 3. Trajectory trails (full-frame coordinates)
  if (options.showTrails && options.showBoxes) {
    ctx.save();
    for (const box of boxes) {
      const trail = trails.get(box.id);
      if (!trail || trail.length < 2) continue;
      ctx.strokeStyle = getBoxStrokeColor(box);
      ctx.globalAlpha = 0.68;
      ctx.lineWidth = 2;
      ctx.beginPath();
      for (let i = 0; i < trail.length; i++) {
        const [tx, ty] = trail[i];
        if (i === 0) ctx.moveTo(tx, ty);
        else ctx.lineTo(tx, ty);
      }
      ctx.stroke();
    }
    ctx.restore();
  }

  // 4. Tracked Bounding Boxes (distinct YOLOX corner-accented class boxes vs Classical boxes)
  if (options.showBoxes) {
    ctx.save();
    ctx.font = '600 13px "IBM Plex Mono", monospace';
    for (const box of boxes) {
      const color = getBoxStrokeColor(box);
      const isYolox = box.source === 'yolox';

      ctx.strokeStyle = color;
      ctx.lineWidth = box.confirmed ? (isYolox ? 2.5 : 2.25) : 1.75;
      if (!box.confirmed) {
        ctx.setLineDash([5, 4]);
      } else {
        ctx.setLineDash([]);
      }
      ctx.strokeRect(box.x, box.y, box.w, box.h);
      ctx.setLineDash([]);

      // Subtle translucent class tint + corner ticks for YOLOX boxes so they look visually distinct
      if (isYolox && box.confirmed) {
        ctx.fillStyle = `${color}18`;
        ctx.fillRect(box.x, box.y, box.w, box.h);
        const corner = Math.min(12, Math.floor(Math.min(box.w, box.h) * 0.25));
        ctx.strokeStyle = '#F8FAFC';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(box.x, box.y + corner);
        ctx.lineTo(box.x, box.y);
        ctx.lineTo(box.x + corner, box.y);
        ctx.moveTo(box.x + box.w - corner, box.y);
        ctx.lineTo(box.x + box.w, box.y);
        ctx.lineTo(box.x + box.w, box.y + corner);
        ctx.stroke();
      }

      // Centroid marker
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(box.cx, box.cy, 3.5, 0, Math.PI * 2);
      ctx.fill();

      // Build configurable label parts
      const parts: string[] = [];
      if (options.showTrackIds) {
        parts.push(`#${box.id}`);
      }
      if (options.showClassLabels && (isYolox || box.className !== 'Moving Object')) {
        parts.push(box.className);
      }
      if (
        options.showConfidence &&
        isYolox &&
        typeof box.confidence === 'number'
      ) {
        parts.push(`${Math.round(box.confidence * 100)}%`);
      }

      const dirSuffix = directionArrow(box.crossingDirection);
      const label = `${parts.join(' ')}${dirSuffix}`.trim();

      if (label.length > 0) {
        const textWidth = ctx.measureText(label).width;
        const tagY = Math.max(4, box.y - 22);
        const tagX = Math.max(2, Math.min(w - textWidth - 14, box.x));
        ctx.fillStyle = color;
        ctx.fillRect(tagX, tagY, textWidth + 12, 20);
        ctx.fillStyle = '#0B0F17';
        ctx.fillText(label, tagX + 6, tagY + 14);
      }
    }
    ctx.restore();
  }

  // 5. Optional Canvas HUD Overlay
  if (options.showCanvasHud) {
    ctx.save();
    ctx.fillStyle = 'rgba(11, 15, 23, 0.86)';
    ctx.fillRect(16, 16, 286, 126);
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
    ctx.lineWidth = 1;
    ctx.strokeRect(16, 16, 286, 126);

    const stateLabel =
      appState === AppState.Running
        ? 'RUNNING'
        : appState === AppState.Paused
          ? 'PAUSED'
          : 'READY';
    const engineLabel = detectionMethod === 'yolox' ? 'YOLOX AI' : 'CLASSICAL CV';

    ctx.font = '500 12px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#94A3B8';
    ctx.fillText(`${engineLabel} · ${mode} · ${stateLabel}`, 28, 39);

    ctx.font = '600 25px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#10B981';
    ctx.fillText(`Count: ${vehicleCount}`, 28, 72);

    ctx.font = '500 13px "IBM Plex Mono", monospace';
    ctx.fillStyle = '#38BDF8';
    ctx.fillText(
      `Occupancy: ${avgRoadOccupancyPct !== null ? `${avgRoadOccupancyPct.toFixed(1)}% ROI` : 'N/A (YOLOX)'}`,
      28,
      99,
    );

    ctx.fillStyle = '#CBD5E1';
    ctx.fillText(
      `Motion Idx: ${avgMotionIndex !== null ? avgMotionIndex.toFixed(3) : 'N/A'}`,
      28,
      123,
    );
    ctx.restore();
  }
}
