import math

class EuclideanDistTracker:
    def __init__(self):
        self.center_points = {}
        self.object_life = {}
        self.id_count = 0

    def update(self, objects_rect):
        objects_bbs_ids = []
        new_center_points = {}
        new_object_life = {} 

        for rect in objects_rect:
            x, y, w, h = rect
            cx = int(x + w / 2)
            cy = int(y + h / 2)

            same_object_detected = False
            for obj_id, pt in self.center_points.items():
                dist = math.hypot(cx - pt[0], cy - pt[1])

                if dist < 50: 
                    new_center_points[obj_id] = (cx, cy)
                    current_life = self.object_life.get(obj_id, 0) + 1
                    new_object_life[obj_id] = current_life
                    objects_bbs_ids.append([x, y, w, h, obj_id])
                    same_object_detected = True
                    break

            if not same_object_detected:
                new_center_points[self.id_count] = (cx, cy)
                new_object_life[self.id_count] = 1
                objects_bbs_ids.append([x, y, w, h, self.id_count])
                self.id_count += 1

        self.center_points = new_center_points.copy()
        self.object_life = new_object_life.copy()
        return objects_bbs_ids