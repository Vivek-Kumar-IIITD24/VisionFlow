import cv2

# Global State: 0=Ready, 1=Running, 2=Paused, 3=Stop
_app_state = 0
_btn_areas = {}

def get_app_state():
    return _app_state

def set_app_state(val):
    global _app_state
    _app_state = val

def handle_mouse_click(event, x, y, flags, param):
    global _app_state
    if event == cv2.EVENT_LBUTTONDOWN:
        # Check Button 1
        b1 = _btn_areas.get('btn1')
        if b1 and b1[0] < x < b1[2] and b1[1] < y < b1[3]:
            if _app_state == 0: _app_state = 1
            elif _app_state == 1: _app_state = 2
            elif _app_state == 2: _app_state = 1
            
        # Check Button 2
        b2 = _btn_areas.get('btn2')
        if b2 and b2[0] < x < b2[2] and b2[1] < y < b2[3]:
            _app_state = 3

def draw_ui_layout(img, mode, count, density, state, line_y, ry1, ry2):
    h, w = img.shape[:2]
    
    # Overlay Graphics
    cv2.line(img, (0, line_y), (w, line_y), (0, 0, 255), 2)
    cv2.rectangle(img, (0, ry1), (w, ry2), (255, 255, 0), 1)

    # Info Panel
    cv2.rectangle(img, (0, 0), (450, 150), (0, 0, 0), -1)
    cv2.putText(img, f"MODE: {mode}", (20, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (255, 255, 255), 1)
    cv2.putText(img, f"Count: {count}", (20, 80), cv2.FONT_HERSHEY_SIMPLEX, 1.2, (0, 255, 0), 2)
    cv2.putText(img, f"Density: {density:.4f}", (20, 130), cv2.FONT_HERSHEY_SIMPLEX, 0.8, (0, 255, 255), 2)

    # Draw Buttons
    btn_h, btn_w, margin = 50, 200, 20
    y_pos = h - btn_h - margin
    
    # Button 1 Logic
    if state == 0: txt, col = "START", (0, 200, 0)
    elif state == 1: txt, col = "PAUSE", (0, 165, 255)
    elif state == 2: txt, col = "RESUME", (0, 200, 0)
    
    # Render Button 1
    cv2.rectangle(img, (margin, y_pos), (margin + btn_w, y_pos + btn_h), col, -1)
    cv2.putText(img, txt, (margin + 40, y_pos + 35), cv2.FONT_HERSHEY_SIMPLEX, 1, (255,255,255), 2)
    _btn_areas['btn1'] = (margin, y_pos, margin + btn_w, y_pos + btn_h)

    # Render Button 2
    x2 = w - btn_w - margin
    cv2.rectangle(img, (x2, y_pos), (x2 + btn_w, y_pos + btn_h), (0, 0, 200), -1)
    cv2.putText(img, "EXIT", (x2 + 60, y_pos + 35), cv2.FONT_HERSHEY_SIMPLEX, 1, (255,255,255), 2)
    _btn_areas['btn2'] = (x2, y_pos, x2 + btn_w, y_pos + btn_h)