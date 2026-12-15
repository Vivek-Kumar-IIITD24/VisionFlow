/**
 * Verified 80-class COCO label table matching
 * Heliosoph/yolox-onnx@9206d80cbad9ed54986edeff8d7457eb5333882a/coco-classes.json
 * (upstream: Megvii-BaseDetection/YOLOX).
 */

export const COCO_CLASSES: readonly string[] = [
  'person',
  'bicycle',
  'car',
  'motorcycle',
  'airplane',
  'bus',
  'train',
  'truck',
  'boat',
  'traffic light',
  'fire hydrant',
  'stop sign',
  'parking meter',
  'bench',
  'bird',
  'cat',
  'dog',
  'horse',
  'sheep',
  'cow',
  'elephant',
  'bear',
  'zebra',
  'giraffe',
  'backpack',
  'umbrella',
  'handbag',
  'tie',
  'suitcase',
  'frisbee',
  'skis',
  'snowboard',
  'sports ball',
  'kite',
  'baseball bat',
  'baseball glove',
  'skateboard',
  'surfboard',
  'tennis racket',
  'bottle',
  'wine glass',
  'cup',
  'fork',
  'knife',
  'spoon',
  'bowl',
  'banana',
  'apple',
  'sandwich',
  'orange',
  'broccoli',
  'carrot',
  'hot dog',
  'pizza',
  'donut',
  'cake',
  'chair',
  'couch',
  'potted plant',
  'bed',
  'dining table',
  'toilet',
  'tv',
  'laptop',
  'mouse',
  'remote',
  'keyboard',
  'cell phone',
  'microwave',
  'oven',
  'toaster',
  'sink',
  'refrigerator',
  'book',
  'clock',
  'vase',
  'scissors',
  'teddy bear',
  'hair drier',
  'toothbrush',
] as const;

export type SemanticVehicleClass =
  | 'Car'
  | 'Bus'
  | 'Truck'
  | 'Motorcycle'
  | 'Bicycle';

export type VehicleClassName = SemanticVehicleClass | 'Moving Object';

export const UNKNOWN_VEHICLE_CLASS: VehicleClassName = 'Moving Object';

export const VEHICLE_CLASS_ORDER: readonly VehicleClassName[] = [
  'Car',
  'Truck',
  'Bus',
  'Motorcycle',
  'Bicycle',
  'Moving Object',
] as const;

export const VEHICLE_COCO_ID_MAP: Readonly<Record<number, SemanticVehicleClass>> =
  {
    1: 'Bicycle',
    2: 'Car',
    3: 'Motorcycle',
    5: 'Bus',
    7: 'Truck',
  };

export const DEFAULT_ALLOWED_VEHICLE_CLASS_IDS: readonly number[] = [
  1, 2, 3, 5, 7,
];

export const VEHICLE_CLASS_COLORS: Readonly<Record<VehicleClassName, string>> = {
  Car: '#10B981', // Emerald
  Truck: '#38BDF8', // Sky blue
  Bus: '#A855F7', // Purple
  Motorcycle: '#F59E0B', // Amber
  Bicycle: '#22D3EE', // Cyan
  'Moving Object': '#EF4444', // Red (Classical CV uncounted default)
};

export function getCocoClassName(classId: number): string | null {
  if (!Number.isInteger(classId) || classId < 0 || classId >= COCO_CLASSES.length) {
    return null;
  }
  return COCO_CLASSES[classId];
}

export function getVehicleClassLabel(classId: number): SemanticVehicleClass | null {
  return VEHICLE_COCO_ID_MAP[classId] ?? null;
}

export function isAllowedVehicleClass(
  classId: number,
  allowedClassIds: readonly number[],
): boolean {
  return classId in VEHICLE_COCO_ID_MAP && allowedClassIds.includes(classId);
}

export function getVehicleClassColor(className: VehicleClassName): string {
  return VEHICLE_CLASS_COLORS[className] ?? '#38BDF8';
}

export function createEmptyClassCounts(): Record<VehicleClassName, number> {
  return {
    Car: 0,
    Truck: 0,
    Bus: 0,
    Motorcycle: 0,
    Bicycle: 0,
    'Moving Object': 0,
  };
}
