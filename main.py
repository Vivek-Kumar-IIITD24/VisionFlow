import cv2
import numpy as np
from config import PROCESS_WIDTH, WINDOW_NAME, DAY_SETTINGS, NIGHT_SETTINGS
from core.tracker import EuclideanDistTracker
from utils.ui_draw import draw_ui_layout, handle_mouse_click, get_app_state, set_app_state

# ================= INPUT =================

VIDEO_PATH = "istockphoto-2192369379-640_adpp_is.mp4" # night Video
# VIDEO_PATH = "2103099-uhd_3840_2160_30fps.mp4"   # DAY VIDEO
# =========================================

def analyze_scene(frame):
    gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
    brightness = np.mean(gray)
    print(f"[SYSTEM] Scene Brightness: {brightness:.2f}")
    return DAY_SETTINGS if brightness > 60 else NIGHT_SETTINGS

def resize_frame(frame, width):
    h, w = frame.shape[:2]
    scale = width / w
    return cv2.resize(frame, (width, int(h * scale)))

# Initialize
cap = cv2.VideoCapture(VIDEO_PATH)
tracker = EuclideanDistTracker()

# Auto-Configure
ret, first_frame = cap.read()
if not ret: exit()
cfg = analyze_scene(first_frame)

fgbg = cv2.createBackgroundSubtractorMOG2(
    history=cfg['history'], 
    varThreshold=cfg['varThreshold'], 
    detectShadows=True
)

# Setup Window
cv2.namedWindow(WINDOW_NAME, cv2.WINDOW_NORMAL)
cv2.setMouseCallback(WINDOW_NAME, handle_mouse_click)

proc_frame = resize_frame(first_frame, PROCESS_WIDTH)
h, w = proc_frame.shape[:2]
roi_y1 = int(h * cfg['roi_start'])
roi_y2 = int(h * cfg['roi_end'])
roi_area = (roi_y2 - roi_y1) * w
line_y = int(h * 0.6)

counted_ids = set()
vehicle_count = 0
prev_gray = None
density_history = []
cap.set(cv2.CAP_PROP_POS_FRAMES, 0)

while True:
    state = get_app_state()
    
    if state == 3: break # EXIT

    if state == 1: # RUNNING
        ret, frame = cap.read()
        if not ret: 
            set_app_state(2) # Auto-pause at end
            continue
        
        proc_frame = resize_frame(frame, PROCESS_WIDTH)
        roi = proc_frame[roi_y1:roi_y2, :]
        
        # --- CORE LOGIC ---
        fgmask = fgbg.apply(roi)
        _, fgmask = cv2.threshold(fgmask, 200, 255, cv2.THRESH_BINARY)
        fgmask = cv2.morphologyEx(fgmask, cv2.MORPH_OPEN, (5,5))
        
        contours, _ = cv2.findContours(fgmask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        detections = []
        
        for cnt in contours:
            area = cv2.contourArea(cnt)
            if area < cfg['min_area_ratio'] * roi_area: continue
            if area > 0.4 * roi_area: continue
            x, y, fw, fh = cv2.boundingRect(cnt)
            ar = fw / float(fh)
            if ar < 0.2 or ar > cfg['ar_max']: continue
            detections.append([x, y, fw, fh])

        boxes = tracker.update(detections)
        
        for box in boxes:
            x, y, bw, bh, id = box
            cy = y + bh // 2 + roi_y1
            
            if id not in counted_ids and tracker.object_life.get(id,0) >= 3:
                if cy > line_y:
                    vehicle_count += 1
                    counted_ids.add(id)
                    cv2.line(proc_frame, (0, line_y), (w, line_y), (0, 255, 0), 4)
            
            # Draw Box
            color = (0, 255, 0) if id in counted_ids else (0, 0, 255)
            cv2.rectangle(proc_frame, (x, y+roi_y1), (x+bw, y+bh+roi_y1), color, 2)
            cv2.putText(proc_frame, str(id), (x, y+roi_y1-5), cv2.FONT_HERSHEY_SIMPLEX, 0.5, color, 2)

        # Density Logic
        roi_g = cv2.cvtColor(roi, cv2.COLOR_BGR2GRAY)
        if prev_gray is not None and prev_gray.shape == roi_g.shape:
            flow = cv2.calcOpticalFlowFarneback(prev_gray, roi_g, None, 0.5, 3, 15, 3, 5, 1.2, 0)
            mag, _ = cv2.cartToPolar(flow[..., 0], flow[..., 1])
            density_history.append(np.mean(mag))
            if len(density_history) > 10: density_history.pop(0)
        prev_gray = roi_g

    # --- DRAW UI ---
    avg_dens = sum(density_history)/len(density_history) if density_history else 0
    draw_ui_layout(proc_frame, cfg['mode'], vehicle_count, avg_dens, state, line_y, roi_y1, roi_y2)
    
    cv2.imshow(WINDOW_NAME, proc_frame)
    if cv2.waitKey(30) == 27: break

cap.release()
cv2.destroyAllWindows()