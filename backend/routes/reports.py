# backend/routes/reports.py – Privacy-Preserving Community Reporting & Explainable Safe Route Analysis API
import datetime
import hashlib
import math
import re
import jwt
from flask import Blueprint, request, jsonify

from db import get_db
from logger import app_logger
from routes.alerts import is_valid_coord
from routes.auth import SECRET_KEY

reports_bp = Blueprint('reports', __name__)

# Structured categories with transparent relevance/expiry periods
VALID_REPORT_CATEGORIES = {
    'verbal_harassment': {
        'label': 'Verbal Harassment',
        'default_severity': 4,
        'ttl_days': 30,
        'ttl_reason': 'Situational harassment reports age after 30 days unless corroborated or reviewed.'
    },
    'unwanted_following': {
        'label': 'Unwanted Following / Stalking',
        'default_severity': 5,
        'ttl_days': 21,
        'ttl_reason': 'Situational following reports remain active for 21 days to reflect recent patterns.'
    },
    'suspicious_activity': {
        'label': 'Suspicious Activity / Loitering',
        'default_severity': 3,
        'ttl_days': 14,
        'ttl_reason': 'Transient gathering or loitering reports expire after 14 days.'
    },
    'poor_lighting': {
        'label': 'Unsafe or Poorly Lit Location',
        'default_severity': 3,
        'ttl_days': 60,
        'ttl_reason': 'Streetlight or deserted-stretch conditions persist longer and stay active for 60 days unless marked resolved.'
    },
    'public_transport': {
        'label': 'Public Transport Safety Concern',
        'default_severity': 4,
        'ttl_days': 30,
        'ttl_reason': 'Transit stop or auto/bus stand concerns remain active for 30 days.'
    },
    'physical_harassment': {
        'label': 'Physical Harassment',
        'default_severity': 5,
        'ttl_days': 45,
        'ttl_reason': 'Higher-severity incident alerts remain active for 45 days for corridor caution.'
    },
    'other': {
        'label': 'Other Safety Concern',
        'default_severity': 3,
        'ttl_days': 21,
        'ttl_reason': 'General safety concerns remain active for 21 days.'
    },
    'safe_hub': {
        'label': 'Active / Well-Lit Public Spot',
        'default_severity': 1,
        'ttl_days': 90,
        'ttl_reason': 'Community-noted active public spots remain active for 90 days.'
    }
}

# Backward-compatible category mapping for older submissions/clients
CATEGORY_ALIASES = {
    'harassment': 'verbal_harassment',
    'stalking': 'unwanted_following',
    'suspicious': 'suspicious_activity',
    'isolated': 'poor_lighting',
    'dark_street': 'poor_lighting',
    'unsafe_transport': 'public_transport',
    'poor_lighting': 'poor_lighting',
    'verbal_harassment': 'verbal_harassment',
    'unwanted_following': 'unwanted_following',
    'suspicious_activity': 'suspicious_activity',
    'public_transport': 'public_transport',
    'physical_harassment': 'physical_harassment',
    'other': 'other',
    'safe_hub': 'safe_hub',
}

ALLOWED_TIME_WINDOWS = {'morning', 'afternoon', 'evening', 'night', 'anytime'}
ALLOWED_PRECISIONS = {'approximate', 'intersection'}
ALLOWED_CONTEXT_TAGS = {
    'poor_lighting', 'low_foot_traffic', 'isolated_stretch',
    'poor_signage', 'transit_wait', 'cctv_absent'
}

MAX_REPORTS_PER_24H = 5
MIN_SECONDS_BETWEEN_REPORTS = 90
DUPLICATE_RADIUS_METERS = 150.0
DUPLICATE_WINDOW_HOURS = 48
ROUTE_CORRIDOR_MAX_METERS = 250.0


def normalize_category(raw_cat):
    """Map legacy or canonical category strings into VALID_REPORT_CATEGORIES keys."""
    key = str(raw_cat or 'verbal_harassment').strip().lower()
    return CATEGORY_ALIASES.get(key, 'other')


def _parse_utc_timestamp(ts_str):
    """Parse SQLite or ISO timestamps into naive UTC datetime safely."""
    if not ts_str:
        return None
    s = str(ts_str).strip()
    if not s:
        return None
    s = s.replace('Z', '')
    for fmt in ('%Y-%m-%d %H:%M:%S', '%Y-%m-%dT%H:%M:%S', '%Y-%m-%dT%H:%M', '%Y-%m-%d %H:%M', '%Y-%m-%d'):
        try:
            return datetime.datetime.strptime(s[:len(fmt) + 3 if 'T' in fmt else 19], fmt)
        except ValueError:
            pass
    try:
        dt = datetime.datetime.fromisoformat(s)
        if dt.tzinfo is not None:
            dt = dt.astimezone(datetime.timezone.utc).replace(tzinfo=None)
        return dt
    except Exception:
        return None


def _utc_now():
    return datetime.datetime.now(datetime.timezone.utc).replace(tzinfo=None)


def _format_age_label(dt_ref, now=None):
    """Return human-readable report age (e.g. '2h ago', '5d ago') without false precision."""
    if dt_ref is None:
        return 'Recent'
    now = now or _utc_now()
    delta = now - dt_ref
    secs = max(0, delta.total_seconds())
    if secs < 3600:
        mins = max(1, int(secs // 60))
        return f"{mins}m ago"
    if secs < 86400:
        hrs = int(secs // 3600)
        return f"{hrs}h ago"
    days = int(secs // 86400)
    return f"{days}d ago"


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


def _point_to_polyline_meters(lat, lng, points):
    """
    Calculate true minimum perpendicular distance (in meters) from (lat, lng)
    to any segment along a polyline [[lat0, lng0], [lat1, lng1], ...].
    Uses a local equirectangular tangent-plane projection centered on (lat, lng).
    """
    if not points:
        return float('inf')

    cos_lat = math.cos(math.radians(lat))
    meters_per_deg_lat = 111320.0
    meters_per_deg_lng = max(1000.0, 111320.0 * cos_lat)

    valid_pts = []
    for pt in points:
        if not isinstance(pt, (list, tuple)) or len(pt) < 2:
            continue
        try:
            plat = float(pt[0])
            plng = float(pt[1])
        except (TypeError, ValueError):
            continue
        x = (plng - lng) * meters_per_deg_lng
        y = (plat - lat) * meters_per_deg_lat
        valid_pts.append((x, y))

    if not valid_pts:
        return float('inf')
    if len(valid_pts) == 1:
        return math.hypot(valid_pts[0][0], valid_pts[0][1])

    min_d2 = float('inf')
    for i in range(len(valid_pts) - 1):
        ax, ay = valid_pts[i]
        bx, by = valid_pts[i + 1]
        dx = bx - ax
        dy = by - ay
        seg_len2 = dx * dx + dy * dy
        if seg_len2 <= 1e-9:
            d2 = ax * ax + ay * ay
        else:
            # Project origin (0,0) onto segment AB: t = dot(-A, AB) / |AB|^2
            t = max(0.0, min(1.0, (-(ax * dx + ay * dy)) / seg_len2))
            px = ax + t * dx
            py = ay + t * dy
            d2 = px * px + py * py
        if d2 < min_d2:
            min_d2 = d2

    return math.sqrt(min_d2)


def _get_optional_jwt_user():
    """Extract authenticated user strictly from a valid JWT Bearer token (no SOS fallback user)."""
    auth_header = request.headers.get('Authorization', '').strip()
    token = ''
    if auth_header.startswith('Bearer '):
        token = auth_header.split(' ', 1)[1].strip()
    if not token:
        return None
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=['HS256'])
        uid = payload.get('user_id')
        if not uid:
            return None
        conn = get_db()
        c = conn.cursor()
        c.execute('SELECT id, name FROM users WHERE id = ?;', (uid,))
        row = c.fetchone()
        conn.close()
        return dict(row) if row else None
    except Exception:
        return None


def _compute_actor_hash(user=None):
    """
    Create a one-way salted hash identifying the submitting actor strictly for
    duplicate detection, vote deduplication, and rate limiting.
    """
    if user and user.get('id'):
        raw_identity = f"user:{user['id']}"
    else:
        forwarded = (request.headers.get('X-Forwarded-For') or '').split(',')[0].strip()
        ip = forwarded or request.remote_addr or 'unknown'
        ua = (request.headers.get('User-Agent') or '')[:80]
        raw_identity = f"client:{ip}:{ua}"
    return hashlib.sha256(f"{SECRET_KEY}|{raw_identity}".encode('utf-8')).hexdigest()


def _fuzz_coordinates(lat, lng, precision):
    """
    Reduce coordinate precision publicly to avoid pinpointing homes or individuals:
    - 'approximate': quantizes to a ~150m neighborhood grid cell.
    - 'intersection': snaps to ~35m street-level precision.
    """
    if precision == 'intersection':
        # 0.0003 deg is ~33m latitude
        step = 0.0003
        pub_lat = round(round(lat / step) * step, 5)
        pub_lng = round(round(lng / step) * step, 5)
        return pub_lat, pub_lng

    # Default 'approximate': ~150m neighborhood cell (0.0014 deg ~ 155m)
    step = 0.0014
    pub_lat = round((math.floor(lat / step) + 0.5) * step, 5)
    pub_lng = round((math.floor(lng / step) + 0.5) * step, 5)
    return pub_lat, pub_lng


def _contains_sensitive_or_abusive_pii(text):
    """
    Reject phone numbers, emails, URLs, or personal ID numbers to prevent doxxing,
    false public accusations against identifiable people, and link spam.
    """
    if not text:
        return None
    if re.search(r'[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}', text):
        return 'email address'
    if re.search(r'(?:https?://|www\.)\S+', text, re.IGNORECASE):
        return 'web link or URL'
    # Match sequences containing 9+ digits (phone numbers, Aadhaar, etc.) allowing spaces/dashes
    if re.search(r'(?<!\d)(?:\+?\d[\d\s\-]{8,16}\d)(?!\d)', text):
        return 'phone or personal ID number'
    return None


def sync_expired_reports(conn):
    """Automatically transition expired active reports to status='expired'."""
    cursor = conn.cursor()
    cursor.execute('''
        UPDATE safety_reports
        SET status = 'expired'
        WHERE status = 'active'
          AND expires_at IS NOT NULL
          AND datetime(expires_at) <= datetime('now');
    ''')
    conn.commit()


def _serialize_report(row_dict, now=None):
    """Serialize a safety_reports row safely for public viewing (never exposes reporter PII)."""
    now = now or _utc_now()
    cat = normalize_category(row_dict.get('category'))
    meta = VALID_REPORT_CATEGORIES.get(cat, VALID_REPORT_CATEGORIES['other'])

    pub_lat = row_dict.get('public_lat')
    pub_lng = row_dict.get('public_lng')
    if pub_lat is None:
        pub_lat = row_dict.get('lat')
    if pub_lng is None:
        pub_lng = row_dict.get('lng')

    created_dt = _parse_utc_timestamp(row_dict.get('created_at'))
    incident_dt = _parse_utc_timestamp(row_dict.get('incident_at')) or created_dt
    expires_dt = _parse_utc_timestamp(row_dict.get('expires_at'))

    age_days = max(0, int((now - incident_dt).total_seconds() // 86400)) if incident_dt else 0
    expires_in_days = max(0, int((expires_dt - now).total_seconds() // 86400)) if expires_dt else meta['ttl_days']

    verification = row_dict.get('verification_status') or (
        'corroborated' if (row_dict.get('confirmations') or 1) >= 2 else 'unverified'
    )

    context_raw = row_dict.get('supporting_context') or ''
    context_tags = [t.strip() for t in context_raw.split(',') if t.strip() in ALLOWED_CONTEXT_TAGS]

    return {
        'id': row_dict['id'],
        'lat': round(float(pub_lat), 5),
        'lng': round(float(pub_lng), 5),
        'location_precision': row_dict.get('location_precision') or 'approximate',
        'area_name': row_dict.get('area_name') or 'Reported Area',
        'category': cat,
        'category_label': meta['label'],
        'severity': row_dict.get('severity') or meta['default_severity'],
        'description': row_dict.get('description') or '',
        'supporting_context': context_tags,
        'is_anonymous': bool(row_dict.get('is_anonymous', 1)),
        'time_of_day': row_dict.get('time_of_day') or 'night',
        'incident_at': row_dict.get('incident_at') or row_dict.get('created_at'),
        'expires_at': row_dict.get('expires_at'),
        'age_label': _format_age_label(incident_dt, now),
        'age_days': age_days,
        'expires_in_days': expires_in_days,
        'ttl_days': meta['ttl_days'],
        'ttl_reason': meta['ttl_reason'],
        'confirmations': int(row_dict.get('confirmations') or 1),
        'flags_count': int(row_dict.get('flags_count') or 0),
        'status': row_dict.get('status') or 'active',
        'verification_status': verification,
        'created_at': row_dict.get('created_at')
    }


@reports_bp.route('/api/safety-reports', methods=['GET'])
def list_safety_reports():
    """
    List privacy-preserved community safety reports.
    Query params: lat, lng, radius_km (default 15), include_expired (0/1), verification, category.
    """
    lat_q = request.args.get('lat', type=float)
    lng_q = request.args.get('lng', type=float)
    radius_km = request.args.get('radius_km', default=15.0, type=float)
    include_expired = request.args.get('include_expired', default='0') in ('1', 'true', 'yes')
    ver_filter = (request.args.get('verification') or 'all').strip().lower()
    cat_filter = (request.args.get('category') or '').strip().lower()

    conn = get_db()
    sync_expired_reports(conn)
    cursor = conn.cursor()

    allowed_statuses = ("'active'", "'expired'") if include_expired else ("'active'",)
    status_sql = ', '.join(allowed_statuses)

    cursor.execute(f'''
        SELECT id, lat, lng, public_lat, public_lng, location_precision,
               area_name, category, severity, description, supporting_context,
               is_anonymous, time_of_day, incident_at, expires_at,
               confirmations, flags_count, status, verification_status, created_at
        FROM safety_reports
        WHERE status IN ({status_sql})
        ORDER BY
            CASE verification_status
                WHEN 'reviewed' THEN 0
                WHEN 'corroborated' THEN 1
                WHEN 'unverified' THEN 2
                ELSE 3
            END,
            confirmations DESC,
            created_at DESC
        LIMIT 300;
    ''')
    raw_rows = [dict(r) for r in cursor.fetchall()]
    conn.close()

    now = _utc_now()
    serialized = []
    for raw in raw_rows:
        item = _serialize_report(raw, now)
        if ver_filter == 'verified_or_corroborated' and item['verification_status'] not in ('reviewed', 'corroborated'):
            continue
        if cat_filter and cat_filter != 'all' and item['category'] != normalize_category(cat_filter):
            continue
        if lat_q is not None and lng_q is not None and is_valid_coord(lat_q, lng_q):
            max_m = max(500.0, min(50000.0, float(radius_km) * 1000.0))
            dist_m = _haversine_meters(lat_q, lng_q, item['lat'], item['lng'])
            if dist_m > max_m:
                continue
            item['distance_m'] = round(dist_m)
        serialized.append(item)

    return jsonify({"ok": True, "data": serialized}), 200


@reports_bp.route('/api/safety-reports', methods=['POST'])
def create_safety_report():
    """
    Submit a structured, privacy-preserving community safety report.
    Enforces PII filtering, rate limiting, and duplicate clustering/corroboration.
    """
    user = _get_optional_jwt_user()
    actor_hash = _compute_actor_hash(user)
    data = request.get_json(silent=True) or {}

    lat = data.get('lat')
    lng = data.get('lng')
    if not is_valid_coord(lat, lng):
        return jsonify({"ok": False, "error": "Valid GPS coordinates (lat, lng) are required"}), 400
    lat = float(lat)
    lng = float(lng)

    category = normalize_category(data.get('category'))
    cat_meta = VALID_REPORT_CATEGORIES.get(category, VALID_REPORT_CATEGORIES['other'])

    try:
        severity = int(data.get('severity') or cat_meta['default_severity'])
    except (TypeError, ValueError):
        severity = cat_meta['default_severity']
    severity = max(1, min(5, severity))

    precision = str(data.get('location_precision') or 'approximate').strip().lower()
    if precision not in ALLOWED_PRECISIONS:
        precision = 'approximate'
    pub_lat, pub_lng = _fuzz_coordinates(lat, lng, precision)

    area_name = str(data.get('area_name') or '').strip()[:140]
    if not area_name:
        return jsonify({"ok": False, "error": "Please select or enter a street, landmark, or neighborhood"}), 400

    description = str(data.get('description') or '').strip()[:500]
    for label, text_val in (('location description', area_name), ('details', description)):
        bad_pii = _contains_sensitive_or_abusive_pii(text_val)
        if bad_pii:
            return jsonify({
                "ok": False,
                "error": f"Please remove {bad_pii} from {label}. Never post phone numbers, emails, links, or identifiable private information."
            }), 400

    ctx_raw = data.get('supporting_context') or []
    if isinstance(ctx_raw, str):
        ctx_raw = ctx_raw.split(',')
    ctx_clean = []
    if isinstance(ctx_raw, list):
        for tag in ctx_raw:
            t = str(tag).strip().lower()
            if t in ALLOWED_CONTEXT_TAGS and t not in ctx_clean:
                ctx_clean.append(t)
    supporting_context = ','.join(ctx_clean[:4])

    is_anonymous = 1 if data.get('is_anonymous', True) else 0
    time_of_day = str(data.get('time_of_day') or 'night').strip().lower()
    if time_of_day not in ALLOWED_TIME_WINDOWS:
        time_of_day = 'night'

    now = _utc_now()
    incident_dt = _parse_utc_timestamp(data.get('incident_at')) or now
    # Prevent future-dating or back-dating beyond 90 days
    if incident_dt > now:
        incident_dt = now
    min_allowed_dt = now - datetime.timedelta(days=90)
    if incident_dt < min_allowed_dt:
        return jsonify({
            "ok": False,
            "error": "Incidents older than 90 days cannot be added as active alerts."
        }), 400

    expires_dt = incident_dt + datetime.timedelta(days=cat_meta['ttl_days'])
    if expires_dt <= now:
        return jsonify({
            "ok": False,
            "error": f"Reports in category '{cat_meta['label']}' expire after {cat_meta['ttl_days']} days."
        }), 400

    incident_str = incident_dt.strftime('%Y-%m-%d %H:%M:%S')
    expires_str = expires_dt.strftime('%Y-%m-%d %H:%M:%S')

    conn = get_db()
    sync_expired_reports(conn)
    cursor = conn.cursor()

    # 1. Rate-limiting checks per reporter_hash
    since_24h = (now - datetime.timedelta(hours=24)).strftime('%Y-%m-%d %H:%M:%S')
    cursor.execute('''
        SELECT COUNT(*) AS cnt, MAX(created_at) AS last_ts
        FROM safety_reports
        WHERE reporter_hash = ? AND datetime(created_at) >= datetime(?);
    ''', (actor_hash, since_24h))
    rl_row = cursor.fetchone()
    if rl_row and rl_row['cnt'] >= MAX_REPORTS_PER_24H:
        conn.close()
        return jsonify({
            "ok": False,
            "error": "Daily submission limit reached (max 5 reports per 24 hours) to prevent spam."
        }), 429
    if rl_row and rl_row['last_ts']:
        last_dt = _parse_utc_timestamp(rl_row['last_ts'])
        if last_dt and (now - last_dt).total_seconds() < MIN_SECONDS_BETWEEN_REPORTS:
            conn.close()
            return jsonify({
                "ok": False,
                "error": "Please wait about 90 seconds before submitting another community report."
            }), 429

    # 2. Duplicate / clustering check within 150m & 48h for the same category
    dup_cutoff = (now - datetime.timedelta(hours=DUPLICATE_WINDOW_HOURS)).strftime('%Y-%m-%d %H:%M:%S')
    cursor.execute('''
        SELECT id, lat, lng, public_lat, public_lng, location_precision, area_name,
               category, severity, description, supporting_context, is_anonymous,
               time_of_day, incident_at, expires_at, confirmations, flags_count,
               status, verification_status, reporter_hash, created_at
        FROM safety_reports
        WHERE status = 'active'
          AND category = ?
          AND datetime(created_at) >= datetime(?);
    ''', (category, dup_cutoff))
    candidates = [dict(r) for r in cursor.fetchall()]

    for cand in candidates:
        c_lat = cand.get('public_lat') if cand.get('public_lat') is not None else cand['lat']
        c_lng = cand.get('public_lng') if cand.get('public_lng') is not None else cand['lng']
        if _haversine_meters(pub_lat, pub_lng, c_lat, c_lng) <= DUPLICATE_RADIUS_METERS:
            if cand.get('reporter_hash') == actor_hash:
                conn.close()
                return jsonify({
                    "ok": False,
                    "error": "You already submitted a similar report near this location recently."
                }), 409

            # Distinct reporter: add deduplicated corroboration instead of duplicate pin
            cursor.execute('''
                INSERT OR IGNORE INTO safety_report_votes (report_id, voter_hash, vote_type)
                VALUES (?, ?, 'confirm');
            ''', (cand['id'], actor_hash))
            if cursor.rowcount > 0:
                new_conf = int(cand.get('confirmations') or 1) + 1
                new_ver = cand.get('verification_status') or 'unverified'
                if new_ver == 'unverified' and new_conf >= 2:
                    new_ver = 'corroborated'
                cursor.execute('''
                    UPDATE safety_reports
                    SET confirmations = ?, verification_status = ?
                    WHERE id = ?;
                ''', (new_conf, new_ver, cand['id']))
                conn.commit()
            cursor.execute('''
                SELECT id, lat, lng, public_lat, public_lng, location_precision, area_name,
                       category, severity, description, supporting_context, is_anonymous,
                       time_of_day, incident_at, expires_at, confirmations, flags_count,
                       status, verification_status, created_at
                FROM safety_reports WHERE id = ?;
            ''', (cand['id'],))
            merged_row = dict(cursor.fetchone())
            conn.close()
            return jsonify({
                "ok": True,
                "deduplicated": True,
                "corroborated": True,
                "message": "A similar recent report already exists nearby—your corroboration was added instead of creating a duplicate pin.",
                "data": _serialize_report(merged_row, now)
            }), 200

    # If anonymous, minimize stored coordinate precision as well as omitting user_id
    stored_lat = pub_lat if is_anonymous else lat
    stored_lng = pub_lng if is_anonymous else lng
    stored_uid = None if is_anonymous else (user['id'] if user else None)

    cursor.execute('''
        INSERT INTO safety_reports (
            user_id, lat, lng, public_lat, public_lng, location_precision,
            area_name, category, severity, description, supporting_context,
            is_anonymous, time_of_day, incident_at, expires_at,
            confirmations, flags_count, status, verification_status, reporter_hash
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 'active', 'unverified', ?);
    ''', (
        stored_uid, stored_lat, stored_lng, pub_lat, pub_lng, precision,
        area_name, category, severity, description, supporting_context,
        is_anonymous, time_of_day, incident_str, expires_str, actor_hash
    ))
    report_id = cursor.lastrowid
    conn.commit()

    cursor.execute('''
        SELECT id, lat, lng, public_lat, public_lng, location_precision, area_name,
               category, severity, description, supporting_context, is_anonymous,
               time_of_day, incident_at, expires_at, confirmations, flags_count,
               status, verification_status, created_at
        FROM safety_reports WHERE id = ?;
    ''', (report_id,))
    created = _serialize_report(dict(cursor.fetchone()), now)
    conn.close()

    app_logger.info(f"[SAFETY REPORT CREATED] id={report_id}, category={category}, precision={precision}, anon={is_anonymous}")
    return jsonify({"ok": True, "data": created}), 201


@reports_bp.route('/api/safety-reports/<int:report_id>/confirm', methods=['POST'])
def confirm_safety_report(report_id):
    """Deduplicated community corroboration (prevents self-confirm and repeat clicking)."""
    user = _get_optional_jwt_user()
    voter_hash = _compute_actor_hash(user)

    conn = get_db()
    sync_expired_reports(conn)
    cursor = conn.cursor()
    cursor.execute('''
        SELECT id, confirmations, verification_status, reporter_hash
        FROM safety_reports
        WHERE id = ? AND status = 'active';
    ''', (report_id,))
    row = cursor.fetchone()
    if not row:
        conn.close()
        return jsonify({"ok": False, "error": "Active report not found"}), 404

    if row['reporter_hash'] and row['reporter_hash'] == voter_hash:
        conn.close()
        return jsonify({"ok": False, "error": "You cannot corroborate your own report"}), 403

    cursor.execute('''
        INSERT OR IGNORE INTO safety_report_votes (report_id, voter_hash, vote_type)
        VALUES (?, ?, 'confirm');
    ''', (report_id, voter_hash))
    if cursor.rowcount == 0:
        conn.close()
        return jsonify({"ok": False, "error": "You have already confirmed this report"}), 409

    new_confirmations = int(row['confirmations'] or 1) + 1
    new_ver = row['verification_status'] or 'unverified'
    if new_ver == 'unverified' and new_confirmations >= 2:
        new_ver = 'corroborated'

    cursor.execute('''
        UPDATE safety_reports
        SET confirmations = ?, verification_status = ?
        WHERE id = ?;
    ''', (new_confirmations, new_ver, report_id))
    conn.commit()
    conn.close()

    return jsonify({
        "ok": True,
        "data": {
            "id": report_id,
            "confirmations": new_confirmations,
            "verification_status": new_ver
        }
    }), 200


@reports_bp.route('/api/safety-reports/<int:report_id>/flag', methods=['POST'])
def flag_safety_report(report_id):
    """
    Allow community members to flag outdated, resolved, or abusive reports.
    Three independent community flags mark an unreviewed report as 'disputed'.
    """
    user = _get_optional_jwt_user()
    voter_hash = _compute_actor_hash(user)
    data = request.get_json(silent=True) or {}

    reason = str(data.get('reason') or 'outdated').strip().lower()
    if reason not in ('outdated', 'resolved', 'abuse'):
        reason = 'outdated'
    note = str(data.get('note') or '').strip()[:240]

    conn = get_db()
    cursor = conn.cursor()
    cursor.execute('''
        SELECT id, flags_count, verification_status, status
        FROM safety_reports
        WHERE id = ? AND status = 'active';
    ''', (report_id,))
    row = cursor.fetchone()
    if not row:
        conn.close()
        return jsonify({"ok": False, "error": "Active report not found"}), 404

    cursor.execute('''
        INSERT OR IGNORE INTO safety_report_votes (report_id, voter_hash, vote_type, note)
        VALUES (?, ?, ?, ?);
    ''', (report_id, voter_hash, reason, note))
    if cursor.rowcount == 0:
        conn.close()
        return jsonify({"ok": False, "error": "You already flagged this report for that reason"}), 409

    new_flags = int(row['flags_count'] or 0) + 1
    new_ver = row['verification_status'] or 'unverified'
    if new_flags >= 3 and new_ver != 'reviewed':
        new_ver = 'disputed'

    cursor.execute('''
        UPDATE safety_reports
        SET flags_count = ?, verification_status = ?
        WHERE id = ?;
    ''', (new_flags, new_ver, report_id))
    conn.commit()
    conn.close()

    return jsonify({
        "ok": True,
        "data": {
            "id": report_id,
            "flags_count": new_flags,
            "verification_status": new_ver,
            "message": "Feedback recorded. Reports flagged multiple times are reviewed or disputed."
        }
    }), 200


@reports_bp.route('/api/safety-reports/insights', methods=['GET'])
def safety_report_insights():
    """
    Return strictly factual community insights around a coordinate without inventing trends.
    Explicitly reports insufficient data when fewer than 3 active reports exist nearby.
    """
    lat_q = request.args.get('lat', type=float)
    lng_q = request.args.get('lng', type=float)
    radius_km = request.args.get('radius_km', default=3.0, type=float)
    if not is_valid_coord(lat_q, lng_q):
        return jsonify({"ok": False, "error": "Valid lat and lng query parameters are required"}), 400

    max_m = max(500.0, min(20000.0, float(radius_km) * 1000.0))
    now = _utc_now()

    conn = get_db()
    sync_expired_reports(conn)
    cursor = conn.cursor()
    cursor.execute('''
        SELECT id, lat, lng, public_lat, public_lng, location_precision,
               area_name, category, severity, time_of_day, incident_at,
               expires_at, confirmations, flags_count, status, verification_status, created_at
        FROM safety_reports
        WHERE status IN ('active', 'expired')
        ORDER BY created_at DESC
        LIMIT 500;
    ''')
    rows = [dict(r) for r in cursor.fetchall()]
    conn.close()

    nearby_active = []
    expired_recent_count = 0
    for r in rows:
        p_lat = r.get('public_lat') if r.get('public_lat') is not None else r['lat']
        p_lng = r.get('public_lng') if r.get('public_lng') is not None else r['lng']
        if _haversine_meters(lat_q, lng_q, p_lat, p_lng) <= max_m:
            if r['status'] == 'expired':
                expired_recent_count += 1
            else:
                nearby_active.append(_serialize_report(r, now))

    ver_counts = {'reviewed': 0, 'corroborated': 0, 'unverified': 0, 'disputed': 0}
    cat_counts = {}
    recent_7d = 0
    prev_7d = 0
    night_count = 0

    for item in nearby_active:
        vs = item['verification_status']
        ver_counts[vs] = ver_counts.get(vs, 0) + 1
        c = item['category']
        cat_counts[c] = cat_counts.get(c, 0) + 1
        if item['time_of_day'] in ('evening', 'night'):
            night_count += 1
        if item['age_days'] <= 7:
            recent_7d += 1
        elif item['age_days'] <= 14:
            prev_7d += 1

    active_total = len(nearby_active)
    insufficient_data = active_total < 3

    sorted_cats = sorted(cat_counts.items(), key=lambda kv: kv[1], reverse=True)
    top_categories = [
        {
            'category': k,
            'label': VALID_REPORT_CATEGORIES.get(k, VALID_REPORT_CATEGORIES['other'])['label'],
            'count': v
        }
        for k, v in sorted_cats[:3]
    ]

    if active_total == 0:
        notice = "No recent community reports available within this radius. This does not mean the area is confirmed safe."
        trend_summary = "No active report trend available."
    elif insufficient_data:
        notice = f"Only {active_total} active community report(s) recorded nearby—insufficient sample size for statistical trends."
        trend_summary = "Insufficient data for week-over-week comparison."
    else:
        notice = f"Based on {active_total} active community report(s) within {round(radius_km, 1)} km ({ver_counts['reviewed']} reviewed, {ver_counts['corroborated']} corroborated)."
        if recent_7d > prev_7d:
            trend_summary = f"{recent_7d} report(s) in past 7 days vs {prev_7d} in prior 7 days (higher recent activity)."
        elif recent_7d < prev_7d:
            trend_summary = f"{recent_7d} report(s) in past 7 days vs {prev_7d} in prior 7 days (fewer recent submissions)."
        else:
            trend_summary = f"{recent_7d} report(s) in past 7 days vs {prev_7d} in prior 7 days (steady submission count)."

    return jsonify({
        "ok": True,
        "data": {
            "radius_km": radius_km,
            "active_count": active_total,
            "expired_recent_count": expired_recent_count,
            "verification_breakdown": ver_counts,
            "top_categories": top_categories,
            "night_evening_count": night_count,
            "recent_7d_count": recent_7d,
            "prev_7d_count": prev_7d,
            "insufficient_data": insufficient_data,
            "notice": notice,
            "trend_summary": trend_summary
        }
    }), 200


@reports_bp.route('/api/safe-routes/score', methods=['POST'])
def score_routes():
    """
    Explainable Safe Route Analysis Engine.
    Replaces opaque crime-style scores with verifiable road metadata,
    true point-to-polyline proximity to unexpired reports (with freshness & status weights),
    OSM facility counts, and explicit missing-data disclosure.
    """
    data = request.get_json(silent=True) or {}
    routes = data.get('routes') or []
    if not isinstance(routes, list) or not routes:
        return jsonify({"ok": False, "error": "routes array is required"}), 400
    if len(routes) > 6:
        routes = routes[:6]

    hour = data.get('hour')
    time_mode = str(data.get('time_mode') or '').strip().lower()
    if time_mode not in ('day', 'night'):
        try:
            is_night = (hour is not None and (int(hour) >= 19 or int(hour) <= 5))
        except (TypeError, ValueError):
            is_night = False
        time_mode = 'night' if is_night else 'day'
    else:
        is_night = (time_mode == 'night')

    now = _utc_now()
    conn = get_db()
    sync_expired_reports(conn)
    cursor = conn.cursor()
    cursor.execute('''
        SELECT id, lat, lng, public_lat, public_lng, location_precision,
               area_name, category, severity, description, supporting_context,
               is_anonymous, time_of_day, incident_at, expires_at,
               confirmations, flags_count, status, verification_status, created_at
        FROM safety_reports
        WHERE status = 'active'
        ORDER BY created_at DESC
        LIMIT 400;
    ''')
    raw_reports = [dict(r) for r in cursor.fetchall()]
    conn.close()

    reports = [_serialize_report(r, now) for r in raw_reports]

    analyzed = []
    for idx, rt in enumerate(routes):
        pts = rt.get('points') or []
        distance_m = float(rt.get('distance_m') or 0)
        duration_s = float(rt.get('duration_s') or 0)
        profile = str(rt.get('profile') or 'foot')
        road_stats = rt.get('road_stats') or {}
        named_pct = int(road_stats.get('named_pct', 0))
        unnamed_pct = int(road_stats.get('unnamed_pct', 100 - named_pct))
        has_ref_roads = bool(road_stats.get('has_ref_roads', False))
        havens_count = int(rt.get('nearby_havens_count') or 0)
        havens_source = str(rt.get('havens_source') or 'unknown')
        osm_cov = rt.get('osm_coverage') or {}
        lit_mapped_pct = osm_cov.get('lit_mapped_pct')
        lit_yes_count = int(osm_cov.get('lit_yes_count') or 0)
        lit_no_count = int(osm_cov.get('lit_no_count') or 0)
        sidewalk_mapped_pct = osm_cov.get('sidewalk_mapped_pct')

        matched_hazards = []
        matched_safe_spots = []
        weighted_caution = 0.0

        for rep in reports:
            min_dist = _point_to_polyline_meters(rep['lat'], rep['lng'], pts)
            if min_dist > ROUTE_CORRIDOR_MAX_METERS:
                continue

            corridor_band = 'On corridor (<=100m)' if min_dist <= 100.0 else 'Nearby street (101–250m)'
            prox_mult = 1.0 if min_dist <= 100.0 else 0.55

            # Age decay: fresher reports carry higher relevance than older ones
            age_d = rep['age_days']
            freshness_mult = 1.0 if age_d <= 7 else (0.65 if age_d <= 21 else 0.35)

            # Verification weight
            vs = rep['verification_status']
            ver_mult = {
                'reviewed': 1.35,
                'corroborated': 1.15,
                'unverified': 0.75,
                'disputed': 0.25
            }.get(vs, 0.75)

            if rep['category'] == 'safe_hub':
                matched_safe_spots.append({
                    'id': rep['id'],
                    'area_name': rep['area_name'],
                    'distance_m': round(min_dist),
                    'verification_status': vs
                })
                continue

            time_mult = 1.0
            if is_night and (rep['category'] in ('poor_lighting', 'public_transport') or rep['time_of_day'] in ('evening', 'night')):
                time_mult = 1.25

            weighted_caution += float(rep['severity']) * prox_mult * freshness_mult * ver_mult * time_mult
            matched_hazards.append({
                'id': rep['id'],
                'category': rep['category'],
                'category_label': rep['category_label'],
                'area_name': rep['area_name'],
                'distance_m': round(min_dist),
                'corridor_band': corridor_band,
                'location_precision': rep['location_precision'],
                'verification_status': vs,
                'age_label': rep['age_label'],
                'age_days': age_d,
                'severity': rep['severity'],
                'confirmations': rep['confirmations']
            })

        matched_hazards.sort(key=lambda h: (h['distance_m'], -h['severity']))

        # Build transparent positive, caution, and missing-data lists from ACTUAL data only
        positive_factors = []
        caution_factors = []
        missing_data = []

        if has_ref_roads:
            positive_factors.append('Includes numbered highway / main arterial road segments (OSRM refs)')
        if named_pct >= 75:
            positive_factors.append(f'{named_pct}% of OSRM route steps carry mapped street names')
        elif named_pct > 0:
            caution_factors.append(f'{unnamed_pct}% of route segments lack street names in OSRM')
        else:
            missing_data.append('Street names missing on OSRM steps for this route')

        if havens_count > 0:
            src_note = 'OSM Overpass' if havens_source == 'overpass' else 'OSM Nominatim fallback'
            positive_factors.append(f'{havens_count} mapped public place(s) (police/hospital/pharmacy/fuel) within 300m ({src_note}; hours unverified)')
        elif havens_source == 'unavailable':
            missing_data.append('Nearby public facility lookup unavailable (OSM Overpass/Nominatim did not respond)')
        else:
            caution_factors.append('0 mapped police stations, hospitals, or pharmacies found within 300m in OSM')

        if lit_mapped_pct is not None and lit_mapped_pct >= 20:
            positive_factors.append(f'OSM lighting tags mapped on {lit_mapped_pct}% of nearby ways ({lit_yes_count} lit, {lit_no_count} unlit)')
            if is_night and lit_no_count > 0:
                caution_factors.append(f'{lit_no_count} nearby OSM road way(s) explicitly tagged unlit (lit=no)')
        elif lit_mapped_pct is not None:
            missing_data.append(f'OSM lighting coverage is low ({lit_mapped_pct}% of nearby ways tagged) — do not assume road is lit')
        else:
            missing_data.append('Street lighting tags unavailable in OpenStreetMap for this corridor')

        if sidewalk_mapped_pct is not None and sidewalk_mapped_pct >= 20:
            positive_factors.append(f'OSM sidewalk tags present on {sidewalk_mapped_pct}% of nearby ways')
        else:
            missing_data.append('Sidewalk presence largely unmapped in OpenStreetMap')

        if matched_safe_spots:
            positive_factors.append(f'{len(matched_safe_spots)} community-noted active/lit spot(s) nearby')

        for mh in matched_hazards[:4]:
            prec_txt = 'approx. zone' if mh['location_precision'] == 'approximate' else 'street intersection'
            caution_factors.append(
                f"{mh['category_label']} ({mh['verification_status']}, {mh['age_label']}) ~{mh['distance_m']}m from route ({prec_txt})"
            )

        if not matched_hazards:
            missing_data.append('0 active community reports along this corridor (lack of reports does not prove safety)')

        missing_data.append('Live crowd density, active police patrol, and working lamp status are unavailable')

        # Assess honest Data Coverage Level
        cov_points = 0
        if named_pct >= 70:
            cov_points += 1
        if havens_source in ('overpass', 'nominatim_fallback'):
            cov_points += 1
        if lit_mapped_pct is not None and lit_mapped_pct >= 25:
            cov_points += 1
        if len(matched_hazards) > 0:
            cov_points += 1
        data_coverage = 'High' if cov_points >= 3 else ('Moderate' if cov_points == 2 else 'Limited')

        # Qualitative Caution Level (no fake 0-100 crime percentage!)
        high_severity_or_reviewed = any(
            h['verification_status'] in ('reviewed', 'corroborated') or h['severity'] >= 4
            for h in matched_hazards
        )
        if weighted_caution >= 8.0 or (len(matched_hazards) >= 2 and high_severity_or_reviewed):
            caution_level = 'Higher Reported Caution'
        elif len(matched_hazards) >= 1 or (is_night and unnamed_pct >= 45) or (is_night and havens_count == 0):
            caution_level = 'Moderate Caution'
        elif data_coverage == 'Limited' and len(matched_hazards) == 0:
            caution_level = 'Limited Data (Unverified)'
        else:
            caution_level = 'Lower Reported Caution'

        # Internal deterministic ordering preference (used strictly for sorting alternatives, not shown as crime prediction)
        rank_preference = (
            (havens_count * 3.0)
            + (2.5 if has_ref_roads else 0.0)
            + (named_pct * 0.04)
            - (weighted_caution * 3.5)
            - (distance_m / 2500.0)
            - (3.0 if (is_night and unnamed_pct >= 45) else 0.0)
        )

        analyzed.append({
            'index': idx,
            'distance_m': round(distance_m),
            'duration_s': round(duration_s),
            'profile': profile,
            'caution_level': caution_level,
            'data_coverage': data_coverage,
            'hazards_count': len(matched_hazards),
            'hazards': matched_hazards[:6],
            'nearby_havens_count': havens_count,
            'weighted_caution': round(weighted_caution, 2),
            'positive_factors': positive_factors,
            'caution_factors': caution_factors,
            'missing_data': missing_data,
            'comparison_tags': [],
            '_named_pct': named_pct,
            '_unnamed_pct': unnamed_pct,
            '_has_ref': has_ref_roads,
            '_rank_preference': rank_preference
        })

    # Assign honest relative comparison tags across available real routes
    if analyzed:
        min_dist = min(r['distance_m'] for r in analyzed)
        min_haz = min(r['hazards_count'] for r in analyzed)
        max_haz = max(r['hazards_count'] for r in analyzed)
        max_havens = max(r['nearby_havens_count'] for r in analyzed)
        max_named = max(r['_named_pct'] for r in analyzed)

        for r in analyzed:
            tags = []
            if len(analyzed) > 1 and r['distance_m'] == min_dist:
                tags.append('Shorter Route')
            if r['_has_ref'] or (len(analyzed) > 1 and r['_named_pct'] == max_named and max_named >= 70):
                tags.append('More Main / Named Roads')
            if r['nearby_havens_count'] > 0 and (len(analyzed) == 1 or r['nearby_havens_count'] == max_havens):
                tags.append('Passes More Mapped Public Places')
            if len(analyzed) > 1 and max_haz > min_haz and r['hazards_count'] == min_haz:
                tags.append('Fewer Recent Reports Nearby')
            if r['hazards_count'] > 0:
                tags.append(f"{r['hazards_count']} Recent Report(s) <=250m")
            if r['_unnamed_pct'] >= 45:
                tags.append('Includes Unnamed / Narrow Segments')
            if r['data_coverage'] == 'Limited' and not tags:
                tags.append('Limited Safety & Map Info')
            r['comparison_tags'] = tags[:3]

            # Clean internal sorting fields before returning
            r.pop('_named_pct', None)
            r.pop('_unnamed_pct', None)
            r.pop('_has_ref', None)

    analyzed.sort(key=lambda x: x.pop('_rank_preference', 0.0), reverse=True)

    return jsonify({
        "ok": True,
        "methodology": {
            "corridor_radius_m": int(ROUTE_CORRIDOR_MAX_METERS),
            "distance_method": "Exact perpendicular point-to-polyline segment distance",
            "disclaimer": "Route comparisons reflect only mapped OpenStreetMap features and community submissions. They do not predict crime or guarantee safety."
        },
        "data": analyzed
    }), 200
