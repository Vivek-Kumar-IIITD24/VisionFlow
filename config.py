# System Settings
PROCESS_WIDTH = 1280
WINDOW_NAME = "VisionFlow - Traffic Analytics"

# Day Mode Parameters
DAY_SETTINGS = {
    "mode": "DAY",
    "history": 500,
    "varThreshold": 25,
    "roi_start": 0.25,
    "roi_end": 0.80,
    "min_area_ratio": 0.001,
    "ar_max": 3.0
}

# Night Mode Parameters
NIGHT_SETTINGS = {
    "mode": "NIGHT",
    "history": 200,
    "varThreshold": 80,
    "roi_start": 0.35,
    "roi_end": 0.85,
    "min_area_ratio": 0.002,
    "ar_max": 2.5
}