import {
  BRIGHTNESS_DAY_THRESHOLD,
  DAY_SETTINGS,
  NIGHT_SETTINGS,
  type SceneMode,
  type SceneModeOverride,
  type SceneSettings,
} from './config';

export interface SceneAnalysisResult {
  brightness: number;
  detectedMode: SceneMode;
  effectiveMode: SceneMode;
  settings: SceneSettings;
}

/**
 * Computes mean grayscale luminance from an RGBA pixel buffer using BT.601
 * coefficients matching OpenCV's COLOR_BGR2GRAY conversion.
 */
export function computeMeanBrightness(rgba: Uint8ClampedArray): number {
  if (rgba.length < 4) return 0;
  let sum = 0;
  const pixelCount = Math.floor(rgba.length / 4);
  for (let i = 0; i < rgba.length; i += 4) {
    sum += 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
  }
  return sum / pixelCount;
}

/**
 * Classifies frame brightness (> 60 => DAY, <= 60 => NIGHT) and returns
 * the corresponding VisionFlow scene configuration.
 */
export function analyzeScene(
  rgba: Uint8ClampedArray,
  override: SceneModeOverride = 'AUTO',
): SceneAnalysisResult {
  const brightness = computeMeanBrightness(rgba);
  const detectedMode: SceneMode =
    brightness > BRIGHTNESS_DAY_THRESHOLD ? 'DAY' : 'NIGHT';
  const effectiveMode: SceneMode =
    override === 'AUTO' ? detectedMode : override;
  const settings: SceneSettings =
    effectiveMode === 'DAY' ? { ...DAY_SETTINGS } : { ...NIGHT_SETTINGS };

  return {
    brightness,
    detectedMode,
    effectiveMode,
    settings,
  };
}
