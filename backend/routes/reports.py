# backend/routes/reports.py – Crowdsourced Harassment Reporting & Safe Route Scoring API
import math
from flask import Blueprint, request, jsonify, g
from db import get_db
from logger import app_logger
from routes.alerts import is_valid_coord, get_user_from_request

reports_bp = Blueprint('reports', __name__)

VALID_REPORT_CATEGORIES = {
    'harassment': {'label': 'Street Harassment / Eve-Teasing', 'default_severity': 5},
    'stalking': {'label': 'Stalking / Following', 'default_severity': 5},
    'poor_lighting': {'label': 'Dark / Poor Street Lighting', 'default_severity': 3},
    'isolated': {'label': 'Isolated / Deserted Area', 'default_severity': 3},
    'suspicious': {'label': 'Suspicious Gathering / Loitering', 'default_severity': 4},
    'unsafe_transport': {'label': 'Unsafe Transit Stop', 'default_severity': 4},
    'safe_hub': {'label': 'Verified Safe Zone / Well-Lit Hub', 'default_severity': 1},
}


def _haversine_meters(lat1, lng1, lat2, lng2):
    """Return great-circle distance in meters between two GPS coordinates."""
    r = 6371000.0
    dlat = math.radians(lat2 - lat1)
    dlng = math.radians(lng2 - lng1)
    a = (
        math.sin(dlat / 2.0) ** 2
        + math.cos(math.radians(lat1)) * math.cos(math.radians(lat2)) * math.sin(dlng / 2.0) ** 2
    )
    return r * 2.0 * math.atan2(math.sqrt(a), math.sqrt(1.0 - a))


@reports_bp.route('/api/safety-reports', methods=['GET'])
def list_safety_reports():
    """
    List active community safety & harassment reports.
    Optional query params: lat, lng, radius_km (default 15km when coords provided).
    """
    lat_q = request.args.get('lat', type=float)
    lng_q = request.args.get('lng', type=float)
    radius_km = request.args.get('radius_km', default=15.0, type=float)

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('''
        SELECT id, lat, lng, area_name, category, severity, description,
               is_anonymous, time_of_day, confirmations, status, created_at
        FROM safety_reports
        WHERE status = 'active'
        ORDER BY confirmations DESC, created_at DESC
        LIMIT 250;
    ''')
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()

    if lat_q is not None and lng_q is not None and is_valid_coord(lat_q, lng_q):
        max_m = max(1000.0, float(radius_km) * 1000.0)
        filtered = []
        for r in rows:
            dist_m = _haversine_meters(lat_q, lng_q, r['lat'], r['lng'])
            if dist_m <= max_m:
                r['distance_m'] = round(dist_m)
                filtered.append(r)
        rows = filtered

    return jsonify({"ok": True, "data": rows}), 200


@reports_bp.route('/api/safety-reports', methods=['POST'])
def create_safety_report():
    """
    Submit a crowdsourced harassment or unsafe-zone report.
    Supports anonymous submission so victims/bystanders can report without friction.
    """
    user = getattr(g, 'current_user', None) or get_user_from_request()
    data = request.get_json(silent=True) or {}

    lat = data.get('lat')
    lng = data.get('lng')
    if not is_valid_coord(lat, lng):
        return jsonify({"ok": False, "error": "Valid GPS coordinates (lat, lng) are required"}), 400
    lat = float(lat)
    lng = float(lng)

    category = str(data.get('category') or 'harassment').strip().lower()
    if category not in VALID_REPORT_CATEGORIES:
        category = 'harassment'

    try:
        severity = int(data.get('severity') or VALID_REPORT_CATEGORIES[category]['default_severity'])
    except (TypeError, ValueError):
        severity = VALID_REPORT_CATEGORIES[category]['default_severity']
    severity = max(1, min(5, severity))

    area_name = str(data.get('area_name') or '').strip()[:140] or 'Reported Location'
    description = str(data.get('description') or '').strip()[:600]
    is_anonymous = 1 if data.get('is_anonymous', True) else 0
    time_of_day = str(data.get('time_of_day') or 'night').strip().lower()
    if time_of_day not in ('morning', 'afternoon', 'evening', 'night', 'anytime'):
        time_of_day = 'night'

    user_id = None if is_anonymous else (user['id'] if user else None)

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('''
        INSERT INTO safety_reports (
            user_id, lat, lng, area_name, category, severity,
            description, is_anonymous, time_of_day, confirmations, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active');
    ''', (user_id, lat, lng, area_name, category, severity, description, is_anonymous, time_of_day))
    report_id = cursor.lastrowid
    conn.commit()

    cursor.execute('''
        SELECT id, lat, lng, area_name, category, severity, description,
               is_anonymous, time_of_day, confirmations, status, created_at
        FROM safety_reports WHERE id = ?;
    ''', (report_id,))
    created = dict(cursor.fetchone())
    conn.close()

    app_logger.info(f"[SAFETY REPORT CREATED] id={report_id}, category={category}, severity={severity}")
    return jsonify({"ok": True, "data": created}), 201


@reports_bp.route('/api/safety-reports/<int:report_id>/confirm', methods=['POST'])
def confirm_safety_report(report_id):
    """Confirm / upvote an existing safety report so route scoring weights it higher."""
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT id, confirmations FROM safety_reports WHERE id = ? AND status = 'active';", (report_id,))
    row = cursor.fetchone()
    if not row:
        conn.close()
        return jsonify({"ok": False, "error": "Report not found"}), 404

    cursor.execute(
        "UPDATE safety_reports SET confirmations = COALESCE(confirmations, 1) + 1 WHERE id = ?;",
        (report_id,)
    )
    conn.commit()
    cursor.execute("SELECT id, confirmations FROM safety_reports WHERE id = ?;", (report_id,))
    updated = dict(cursor.fetchone())
    conn.close()
    return jsonify({"ok": True, "data": updated}), 200


@reports_bp.route('/api/safe-routes/score', methods=['POST'])
def score_routes():
    """
    Evaluate candidate OSRM routes against reported harassment & hazard zones.
    Expects JSON: { routes: [ { id, points: [[lat, lng], ...], distance_m, duration_s } ], hour: int (optional) }
    """
    data = request.get_json(silent=True) or {}
    routes = data.get('routes') or []
    if not isinstance(routes, list) or not routes:
        return jsonify({"ok": False, "error": "routes array is required"}), 400

    hour = data.get('hour')
    is_night = (hour is not None and (int(hour) >= 19 or int(hour) <= 5))

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('''
        SELECT id, lat, lng, area_name, category, severity, confirmations
        FROM safety_reports WHERE status = 'active';
    ''')
    reports = [dict(r) for r in cursor.fetchall()]
    conn.close()

    scored = []
    for idx, rt in enumerate(routes):
        pts = rt.get('points') or []
        # Sample up to 60 evenly spaced points along the polyline for fast scoring
        step = max(1, len(pts) // 60) if pts else 1
        sampled = pts[::step] if pts else []

        penalty = 0.0
        bonus = 0.0
        hazards_hit = []
        seen_ids = set()

        for rep in reports:
            r_id = rep['id']
            if r_id in seen_ids:
                continue
            min_dist = float('inf')
            for pt in sampled:
                if not isinstance(pt, (list, tuple)) or len(pt) < 2:
                    continue
                d = _haversine_meters(float(pt[0]), float(pt[1]), rep['lat'], rep['lng'])
                if d < min_dist:
                    min_dist = d
                    if d < 120:
                        break
            if min_dist <= 300.0:
                seen_ids.add(r_id)
                weight = min(2.5, 1.0 + (rep.get('confirmations', 1) - 1) * 0.25)
                proximity_factor = 1.0 if min_dist <= 150.0 else 0.55
                if rep['category'] == 'safe_hub':
                    bonus += 6.0 * proximity_factor
                else:
                    night_mult = 1.25 if (is_night and rep['category'] in ('poor_lighting', 'isolated', 'harassment')) else 1.0
                    penalty += float(rep.get('severity', 3)) * 5.0 * weight * proximity_factor * night_mult
                    hazards_hit.append({
                        'id': r_id,
                        'category': rep['category'],
                        'area_name': rep['area_name'],
                        'severity': rep['severity'],
                        'distance_m': round(min_dist)
                    })

        raw_score = max(12, min(98, round(92 - penalty + bonus)))
        tier = 'Safe' if raw_score >= 75 else ('Moderate' if raw_score >= 50 else 'Caution')
        scored.append({
            'index': idx,
            'safety_score': raw_score,
            'tier': tier,
            'hazards_count': len(hazards_hit),
            'hazards': hazards_hit[:5]
        })

    return jsonify({"ok": True, "data": scored}), 200
