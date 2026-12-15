import type { CountingLineOrientation } from './vehicleCounter';

export const PROCESS_WIDTH = 1280;
export const PROCESS_HEIGHT = 720;

// Analysis grid runs at 1/4 scale (320x180) so adaptive single-Gaussian
// background subtraction, morphology, connected components, and gradient
// Motion Index computation stay well within a 30 FPS browser frame budget.
export const ANALYSIS_WIDTH = 320;
export const ANALYSIS_HEIGHT = 180;

export const WINDOW_NAME = 'VisionFlow - Traffic Analytics';
export const BRIGHTNESS_DAY_THRESHOLD = 60;

export type SceneMode = 'DAY' | 'NIGHT';
export type SceneModeOverride = 'AUTO' | SceneMode;

export enum AppState {
  Ready = 0,
  Running = 1,
  Paused = 2,
  Stopped = 3,
}

export type VideoSourceId =
  | 'night_highway'
  | 'day_highway'
  | 'rush_hour'
  | 'upload'
  | 'webcam';

export interface SceneSettings {
  mode: SceneMode;
  history: number;
  varThreshold: number;
  roiStart: number;
  roiEnd: number;
  minAreaRatio: number;
  arMax: number;
  lineOrientation: CountingLineOrientation;
  lineRatio: number;
  maxTrackDistance: number;
  detectShadows: boolean;
}

export const DAY_SETTINGS: SceneSettings = {
  mode: 'DAY',
  history: 500,
  varThreshold: 25,
  roiStart: 0.25,
  roiEnd: 0.8,
  minAreaRatio: 0.001,
  arMax: 3.0,
  lineOrientation: 'horizontal',
  lineRatio: 0.6,
  maxTrackDistance: 60,
  detectShadows: true,
};

export const NIGHT_SETTINGS: SceneSettings = {
  mode: 'NIGHT',
  history: 200,
  varThreshold: 80,
  roiStart: 0.35,
  roiEnd: 0.85,
  minAreaRatio: 0.002,
  arMax: 2.5,
  lineOrientation: 'horizontal',
  lineRatio: 0.6,
  maxTrackDistance: 60,
  detectShadows: true,
};

export function getPresetSettings(mode: SceneMode): SceneSettings {
  return mode === 'DAY' ? { ...DAY_SETTINGS } : { ...NIGHT_SETTINGS };
}
