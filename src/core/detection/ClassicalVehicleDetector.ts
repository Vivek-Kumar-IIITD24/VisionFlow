import type { SceneSettings } from '../config';
import {
  AdaptiveGaussianBackgroundSubtractor,
  type DetectorOutput,
} from '../detector';
import { UNKNOWN_VEHICLE_CLASS } from './cocoClasses';
import type {
  DetectorCapabilities,
  DetectorResult,
  VehicleDetection,
  VehicleDetector,
} from './VehicleDetector';

export interface ClassicalDetectInput {
  rgba: Uint8ClampedArray;
  analysisWidth: number;
  analysisHeight: number;
  outputWidth: number;
  outputHeight: number;
  settings: SceneSettings;
}

export interface ClassicalDetectorResult extends DetectorResult {
  rawOutput: DetectorOutput;
  roiY1Output: number;
}

/**
 * VehicleDetector adapter for VisionFlow's Phase 1 Adaptive Single-Gaussian
 * background subtraction detector.
 *
 * Explicitly labels detections as 'Moving Object' with no fake confidence
 * score, because background subtraction performs motion segmentation rather
 * than semantic vehicle classification.
 */
export class ClassicalVehicleDetector
  implements VehicleDetector<ClassicalDetectInput, SceneSettings>
{
  private readonly subtractor = new AdaptiveGaussianBackgroundSubtractor();
  private latestSettings: SceneSettings | null = null;

  public async initialize(): Promise<void> {
    // Synchronous JS/TypedArray algorithm — no external model download required.
  }

  public detect(input: ClassicalDetectInput): ClassicalDetectorResult {
    const activeSettings = input.settings ?? this.latestSettings;
    if (!activeSettings) {
      throw new Error('ClassicalVehicleDetector requires SceneSettings.');
    }
    this.latestSettings = activeSettings;

    const rawOutput = this.subtractor.detect(
      input.rgba,
      input.analysisWidth,
      input.analysisHeight,
      activeSettings,
      input.outputWidth,
      input.outputHeight,
    );

    const roiY1Output = Math.round(input.outputHeight * activeSettings.roiStart);

    const detections: VehicleDetection[] = rawOutput.detections.map((box) => ({
      x: box.x,
      y: box.y + roiY1Output,
      width: box.w,
      height: box.h,
      area: box.area,
      className: UNKNOWN_VEHICLE_CLASS,
      source: 'classical' as const,
    }));

    return {
      detections,
      rawOutput,
      roiY1Output,
    };
  }

  public reset(): void {
    this.subtractor.reset();
  }

  public updateConfig(config: Partial<SceneSettings>): void {
    if (this.latestSettings) {
      this.latestSettings = { ...this.latestSettings, ...config };
    }
  }

  public dispose(): void {
    this.subtractor.reset();
  }

  public getCapabilities(): DetectorCapabilities {
    return {
      method: 'classical',
      supportsSemanticClassification: false,
      supportsConfidenceScores: false,
      supportsForegroundMask: true,
      requiresAsyncModelInit: false,
    };
  }
}
